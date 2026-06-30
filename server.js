import express from "express";
const app = express();
app.use(express.json({ limit: "2mb" }));

const VAPI_PRIVATE_KEY = process.env.VAPI_PRIVATE_KEY || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || ""; // optional but recommended
const PORT = process.env.PORT || 3000;

// Zapier used to receive status-update / end-of-call-report / session.created /
// transcript[final] directly from Vapi's assistant-level Server URL. Now that
// Server URL points here instead (so tool-calls and the timer logic work), we
// relay everything except tool-calls on to Zapier so its zap keeps working
// exactly as before.
const ZAPIER_WEBHOOK_URL = process.env.ZAPIER_WEBHOOK_URL || "";
if (!ZAPIER_WEBHOOK_URL) console.warn("ZAPIER_WEBHOOK_URL is not set - transcripts will not be forwarded to Zapier.");

// --- Cal.com config ---
const CALCOM_API_BASE = "https://api.cal.com/v2";
const CALCOM_API_KEY = process.env.CALCOM_API_KEY || "";
// These are fallbacks only - the Vapi tool schema sends "username" and "eventSlug"
// on every call, so whatever the assistant passes takes priority. Defaults here
// just protect against an empty/missing value from the LLM.
const CALCOM_USERNAME = process.env.CALCOM_USERNAME || "";
const CALCOM_EVENT_SLUG = process.env.CALCOM_EVENT_SLUG || "";
const CALCOM_DEFAULT_TIMEZONE = process.env.CALCOM_DEFAULT_TIMEZONE || "Europe/London";

if (!CALCOM_API_KEY) console.warn("CALCOM_API_KEY is not set - calcom tool calls will fail.");
if (!CALCOM_USERNAME) console.warn("CALCOM_USERNAME is not set - this is the fallback used if the assistant doesn't pass one.");
if (!CALCOM_EVENT_SLUG) console.warn("CALCOM_EVENT_SLUG is not set - this is the fallback used if the assistant doesn't pass one.");

// Checkpoint timing (seconds from call start = status-update "in-progress").
// Overridable via env vars for testing without waiting 21+ minutes per call.
const T1 = Number(process.env.CHECKPOINT_1_SECONDS || 21 * 60); // 21:00 - "4 min left" + wrap-up mode
const T2 = Number(process.env.CHECKPOINT_2_SECONDS || 23 * 60); // 23:00 - "2 min left" + recap mode
const T3 = Number(process.env.CHECKPOINT_3_SECONDS || 24 * 60 + 15); // 24:15 - final recap, agent-led
const CHECKPOINTS = [
  {
    label: "4-min-warning",
    atSeconds: T1,
    systemNote:
      "You are now approximately 4 minutes from this call's hard time limit. Begin transitioning to wrap-up: stop opening new topics and start steering the conversation toward a close.",
    say: "Just a heads up - we've got about 4 minutes left, so let's start wrapping up.",
    triggerResponse: false,
  },
  {
    label: "2-min-warning",
    atSeconds: T2,
    systemNote:
      "You are now approximately 2 minutes from this call's hard time limit. Move into recap mode: summarize the key points discussed so far and confirm next steps with the caller.",
    say: "We're at about 2 minutes left - let's go over next steps.",
    triggerResponse: false,
  },
  {
    label: "final-recap",
    atSeconds: T3,
    systemNote:
      "You are in the final stretch before this call is cut off automatically. Immediately deliver a concise closing recap of what was discussed and any next steps, then end the call gracefully. Do not start any new topic.",
    say: null, // no scripted line here - let the model generate the recap itself
    triggerResponse: true,
  },
];

// callId -> { controlUrl, timers: NodeJS.Timeout[] }
const activeCalls = new Map();

function clearCallTimers(callId) {
  const entry = activeCalls.get(callId);
  if (entry) {
    entry.timers.forEach(clearTimeout);
    activeCalls.delete(callId);
    console.log(`[${callId}] timers cleared`);
  }
}

async function postControl(controlUrl, payload) {
  try {
    const res = await fetch(controlUrl, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      console.error(`Control POST failed (${res.status}): ${await res.text()}`);
    }
  } catch (err) {
    console.error("Control POST error:", err.message);
  }
}

const ZAPIER_MAX_ATTEMPTS = 3;
const ZAPIER_RETRY_DELAY_MS = 1500; // fixed delay between retries - call has already ended, no rush

async function forwardToZapier(rawBody, attempt = 1) {
  if (!ZAPIER_WEBHOOK_URL) return;
  try {
    const res = await fetch(ZAPIER_WEBHOOK_URL, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(rawBody),
    });
    if (!res.ok) {
      throw new Error(`status ${res.status}: ${await res.text()}`);
    }
    if (attempt > 1) console.log(`Zapier forward succeeded on attempt ${attempt}`);
  } catch (err) {
    console.error(`Zapier forward attempt ${attempt}/${ZAPIER_MAX_ATTEMPTS} failed:`, err.message);
    if (attempt < ZAPIER_MAX_ATTEMPTS) {
      await new Promise((r) => setTimeout(r, ZAPIER_RETRY_DELAY_MS));
      return forwardToZapier(rawBody, attempt + 1);
    }
    console.error(`Zapier forward gave up after ${ZAPIER_MAX_ATTEMPTS} attempts - transcript for this event was not delivered.`);
  }
}

// Fallback for when the status-update payload doesn't carry monitor.controlUrl.
async function fetchControlUrl(callId) {
  if (!VAPI_PRIVATE_KEY) return null;
  try {
    const res = await fetch(`https://api.vapi.ai/call/${callId}`, {
      headers: { authorization: `Bearer ${VAPI_PRIVATE_KEY}` },
    });
    if (!res.ok) {
      console.error(`GET /call/${callId} failed (${res.status})`);
      return null;
    }
    const data = await res.json();
    return data?.monitor?.controlUrl || null;
  } catch (err) {
    console.error("GET /call error:", err.message);
    return null;
  }
}

function scheduleCheckpoints(callId, controlUrl) {
  const timers = CHECKPOINTS.map((cp) =>
    setTimeout(async () => {
      console.log(`[${callId}] firing checkpoint: ${cp.label}`);
      if (cp.systemNote) {
        await postControl(controlUrl, {
          type: "add-message",
          message: { role: "system", content: cp.systemNote },
          triggerResponseEnabled: cp.triggerResponse,
        });
      }
      if (cp.say) {
        await postControl(controlUrl, {
          type: "say",
          content: cp.say,
          endCallAfterSpoken: false,
        });
      }
    }, cp.atSeconds * 1000)
  );
  activeCalls.set(callId, { controlUrl, timers });
  console.log(`[${callId}] timers scheduled: ${CHECKPOINTS.map((c) => c.label).join(", ")}`);
}

// --- Cal.com helpers ---

async function calcomFetch(path, { method = "GET", body, apiVersion } = {}) {
  const res = await fetch(`${CALCOM_API_BASE}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${CALCOM_API_KEY}`,
      "content-type": "application/json",
      "cal-api-version": apiVersion,
    },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) {
    const message = json?.error?.message || json?.message || res.statusText;
    throw new Error(`Cal.com ${method} ${path} failed (${res.status}): ${message}`);
  }
  return json;
}

// Matches the Vapi tool "calcom_get_available_slots" params exactly:
// startIso, endIso, timezone, username, eventSlug (all required in the Vapi schema).
async function getAvailableSlots(args = {}) {
  if (!args.startIso) throw new Error("startIso is required");
  if (!args.endIso) throw new Error("endIso is required");

  const timeZone = args.timezone || CALCOM_DEFAULT_TIMEZONE;
  const username = args.username || CALCOM_USERNAME;
  const eventSlug = args.eventSlug || CALCOM_EVENT_SLUG;

  const qs = new URLSearchParams({
    eventTypeSlug: eventSlug,
    username,
    start: args.startIso,
    end: args.endIso,
    timeZone,
  });

  const data = await calcomFetch(`/slots?${qs.toString()}`, { apiVersion: "2024-09-04" });
  const flat = Object.values(data.data || {}).flat().map((s) => s.start);

  if (flat.length === 0) {
    return {
      available: false,
      message: `No availability found between ${args.startIso} and ${args.endIso}.`,
    };
  }

  // Cap how many options we hand back - don't read out 40 times on a call.
  return { available: true, timeZone, slots: flat.slice(0, 6) };
}

// Matches the Vapi tool "calcom_create_booking" params exactly:
// name, email, notes, phone, startIso, timezone, username, eventSlug.
async function createBooking(args = {}) {
  if (!args.startIso) throw new Error("startIso is required - use a value returned by calcom_get_available_slots");
  if (!args.name) throw new Error("name is required");

  const timeZone = args.timezone || CALCOM_DEFAULT_TIMEZONE;
  const username = args.username || CALCOM_USERNAME;
  const eventTypeSlug = args.eventSlug || CALCOM_EVENT_SLUG;

  const body = {
    eventTypeSlug,
    username,
    start: args.startIso,
    attendee: {
      name: args.name,
      email: args.email || undefined,
      timeZone,
      phoneNumber: args.phone || undefined,
      language: "en",
    },
    // Cal.com's default "Additional notes" booking field - confirm this lands
    // correctly on a real test booking; if not, check the field name your
    // event type actually uses under its booking form customization.
    ...(args.notes ? { bookingFieldsResponses: { notes: args.notes } } : {}),
  };

  const data = await calcomFetch("/bookings", { method: "POST", body, apiVersion: "2024-08-13" });
  const booking = data.data;

  return {
    confirmed: true,
    bookingId: booking.uid,
    start: booking.start,
    end: booking.end,
    joinLink: booking.location || null,
  };
}

async function handleToolCalls(toolCallList) {
  const results = [];
  for (const call of toolCallList) {
    // Vapi nests the actual function name/arguments under call.function, not
    // at the top level - this is the part that didn't match the docs example
    // and caused every call to fall through to "Unknown tool: undefined".
    // Reading both shapes defensively in case Vapi ever changes this again.
    const name = call.function?.name || call.name;
    let args = call.function?.arguments ?? call.arguments;
    if (typeof args === "string") {
      try {
        args = JSON.parse(args);
      } catch {
        args = {};
      }
    }

    try {
      let result;
      if (name === "calcom_get_available_slots") {
        result = await getAvailableSlots(args);
      } else if (name === "calcom_create_booking") {
        result = await createBooking(args);
      } else {
        result = { error: `Unknown tool: ${name}` };
      }
      results.push({ toolCallId: call.id, result: JSON.stringify(result) });
    } catch (err) {
      console.error(`[calcom] tool ${name} failed:`, err.message);
      results.push({ toolCallId: call.id, result: JSON.stringify({ error: err.message }) });
    }
  }
  return results;
}

app.get("/", (req, res) => {
  res.json({ ok: true, activeCalls: activeCalls.size });
});

app.get("/health", (req, res) => {
  res.json({ ok: true });
});

async function handleWebhook(req, res) {
  // Accept the secret as either a header (x-vapi-secret) or a query string
  // (?secret=...) - some Vapi dashboard plans don't expose Custom Credentials
  // for setting custom headers, so the query string is the fallback.
  if (WEBHOOK_SECRET) {
    const provided = req.header("x-vapi-secret") || req.query.secret;
    if (provided !== WEBHOOK_SECRET) {
      return res.status(401).json({ error: "unauthorized" });
    }
  }

  const message = req.body?.message;
  if (!message) return res.status(200).json({ ok: true });

  // --- Cal.com tool calls (availability + booking) ---
  if (message.type === "tool-calls") {
    const results = await handleToolCalls(message.toolCallList || []);
    return res.status(200).json({ results });
  }

  const callId = message.call?.id;

  try {
    if (message.type === "status-update") {
      if (message.status === "in-progress" && callId) {
        let controlUrl = message.call?.monitor?.controlUrl;
        if (!controlUrl) controlUrl = await fetchControlUrl(callId);

        if (controlUrl) {
          clearCallTimers(callId); // guard against duplicate in-progress events
          scheduleCheckpoints(callId, controlUrl);
        } else {
          console.warn(`[${callId}] no controlUrl available - timers NOT scheduled`);
        }
      } else if (message.status === "ended" && callId) {
        clearCallTimers(callId);
      }
    }

    if (message.type === "end-of-call-report" && callId) {
      clearCallTimers(callId);
    }
  } catch (err) {
    console.error("Webhook handling error:", err);
  }

  // Relay everything that isn't a tool-call on to Zapier, so the transcript ->
  // assessment-report zap keeps receiving status-update / end-of-call-report /
  // session.created / transcript[final] exactly as it did before this service
  // became the assistant's Server URL.
  await forwardToZapier(req.body);

  res.status(200).json({ ok: true });
}

// Mounted at both paths so it doesn't matter which one ends up configured
// as the assistant's server.url.
app.post("/webhook", handleWebhook);
app.post("/vapi", handleWebhook);

app.listen(PORT, () => {
  console.log(`Vapi timer webhook listening on port ${PORT}`);
});
