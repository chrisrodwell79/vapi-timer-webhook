import express from "express";

const app = express();
app.use(express.json({ limit: "2mb" }));

const VAPI_PRIVATE_KEY = process.env.VAPI_PRIVATE_KEY || "";
const WEBHOOK_SECRET = process.env.WEBHOOK_SECRET || ""; // optional but recommended
const PORT = process.env.PORT || 3000;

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

  res.status(200).json({ ok: true });
}

// Mounted at both paths so it doesn't matter which one ends up configured
// as the assistant's server.url.
app.post("/webhook", handleWebhook);
app.post("/vapi", handleWebhook);

app.listen(PORT, () => {
  console.log(`Vapi timer webhook listening on port ${PORT}`);
});
