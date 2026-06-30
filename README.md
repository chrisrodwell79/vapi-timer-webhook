# Vapi Timer Webhook

Receives Vapi `server.url` events. When a call connects (`status-update` →
`in-progress`), it schedules three in-call checkpoints using **Live Call
Control** (not a generic background-messages endpoint — see note below):

| Time from call start | Action |
|---|---|
| 21:00 | Silent system note pushing the model into wrap-up mode, plus a spoken "~4 minutes left" nudge |
| 23:00 | Silent system note pushing into recap mode, plus a spoken "~2 minutes left" nudge |
| 24:15 | Silent system note instructing an immediate closing recap, with `triggerResponseEnabled: true` so the model speaks the recap itself (no canned line — it summarizes what was actually discussed) |

Timers are cleared on `end-of-call-report` or `status-update: ended`, so
nothing fires after a call wraps.

## One correction to the original plan

There is no `POST /call/{id}/background-messages` endpoint in Vapi's current
API. The actual mechanism is **Live Call Control**: every `status-update`
webhook includes the call object, and that object carries
`call.monitor.controlUrl` — a unique, pre-authenticated URL for that one
call. You POST control actions there directly:

```json
{ "type": "say", "content": "...", "endCallAfterSpoken": false }
{ "type": "add-message", "message": { "role": "system", "content": "..." }, "triggerResponseEnabled": true }
```

No `Authorization` header is needed on `controlUrl` itself — it's already
scoped to that call. `VAPI_PRIVATE_KEY` is kept as a fallback: if a
`status-update` payload ever arrives without `monitor.controlUrl` (shouldn't
normally happen, but worth guarding), the service calls
`GET https://api.vapi.ai/call/{id}` with that key to fetch it.

## 1. Deploy to Render

```bash
cd vapi-timer-webhook
git init
git add .
git commit -m "Vapi timer webhook"
gh repo create vapi-timer-webhook --private --source=. --push
# or: create the repo on github.com, then
#   git remote add origin git@github.com:<you>/vapi-timer-webhook.git
#   git push -u origin main
```

In Render:

1. **New +** → **Web Service** → connect the `vapi-timer-webhook` repo.
2. Build command: `npm install`. Start command: `npm start`.
3. **Instance type: Starter ($7/mo), not Free.** Free-tier services spin
   down after ~15 minutes idle and cold-start on the next request — if that
   happens mid-call, the in-memory timers for any call in flight are lost.
   Starter keeps the process warm for the life of the call.
4. Environment variables:
   - `VAPI_PRIVATE_KEY` — from Vapi dashboard → API Keys (server/private key, not the public one).
   - `WEBHOOK_SECRET` — generate any random string (e.g. `openssl rand -hex 32`); used to verify inbound requests are really from Vapi.
5. Deploy. Note the resulting URL, e.g. `https://vapi-timer-webhook.onrender.com`.

## 2. Update the Vapi assistant

**server.url** — change from the Zapier hook to:
```
https://vapi-timer-webhook.onrender.com/webhook
```
(note the `/webhook` path — the bare Render domain isn't the endpoint).

**Webhook auth (recommended)** — in the Vapi dashboard, create a Custom
Credential: type Bearer Token, header name `X-Vapi-Secret`, Bearer prefix
off, value = the same string you put in `WEBHOOK_SECRET` on Render. Attach
its `credentialId` to the assistant's `server` config. The service checks
this header and rejects anything else with 401.

**serverMessages** — already includes `status-update` and
`end-of-call-report`, which is all this service needs. No change required.

**Bump the hard limit 25:00 → 26:00** so the 24:15 recap has room to land
before Vapi force-ends the call:

```bash
curl -X PATCH https://api.vapi.ai/assistant/<assistantId> \
  -H "Authorization: Bearer $VAPI_PRIVATE_KEY" \
  -H "Content-Type: application/json" \
  -d '{ "maxDurationSeconds": 1560 }'
```

Or in the dashboard: Assistant → Advanced → Max Call Duration → `26:00`.

## 3. Test before going live

Two options, cheapest first:

**A. Synthetic webhook, no real call needed** — confirms the service parses
events and would schedule timers (it'll fail to find a real `controlUrl`,
which is expected and logged):
```bash
curl -X POST https://vapi-timer-webhook.onrender.com/webhook \
  -H "Content-Type: application/json" \
  -H "X-Vapi-Secret: $WEBHOOK_SECRET" \
  -d '{"message":{"type":"status-update","status":"in-progress","call":{"id":"test-123"}}}'
```
Check Render logs for `no controlUrl available - timers NOT scheduled` (since
`test-123` isn't a real call) — that confirms the endpoint, auth, and parsing
are all working.

**B. Real test call with compressed timers** — set
`CHECKPOINT_1_SECONDS=20`, `CHECKPOINT_2_SECONDS=40`,
`CHECKPOINT_3_SECONDS=60` as env vars on a one-off deploy, place a real test
call, and confirm you hear the nudges and recap at 20s/40s/60s instead of
waiting 24+ minutes. Remove the overrides before going back to production.

## Known limitation

Timers live in memory, per Render instance. A Render restart (deploy, crash,
manual restart) while calls are in flight drops their timers silently — the
call will just run to the normal 26:00 hard limit with no wrap-up nudges. For
the current scale (one webhook service, no need for cross-instance state)
this is an acceptable tradeoff, but if Christian moves to multiple Render
instances or wants timers to survive restarts, the fix is moving
`activeCalls` into Redis (Render offers a managed Redis add-on) keyed by
`callId`, with a lightweight polling worker instead of `setTimeout`.
