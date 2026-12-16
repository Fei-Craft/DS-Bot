# Built-in Grok Bot connector (Webhook Routines + Bidirectional Callbacks)

Date: 2026-12-16. Code: `ds-bot/src/host/connectors/grok-bot/` (`protocol.js`, `callback-server.js`, `index.js`), wired through `ds-bot/src/host/connectors/catalog.js` and `index.js`, surfaced in `ds-bot/src/client/connectors.js`, `connectors-page.js`, `connector-marks.js`, and `bot-connectors.js`.

## Architecture

Grok Bot does not publish a synchronous external chat API; its official automation trigger is **Webhook Routines** using the Standard Webhooks specification. The built-in `grok-bot` connector pairs signed outbound webhook triggers with an inbound HTTP callback receiver so DS Bot agents can message Grok Bots and receive progress updates and final replies back automatically.

### Outbound triggers (DS Bot → Grok Bot)

- Users add one or more Grok Bot webhook targets (name, optional description, webhook URL, and `whsec_...` signing secret) in Settings → Connectors → Grok Bot.
- Every signing secret is stored exclusively in DS Bot's encrypted Secrets vault (`CONNECTOR_GROK_BOT_TARGET_<ID>_SECRET`, `scope: []`), never in `state.json` or Bot shell environments.
- Outbound POST requests follow the Standard Webhooks spec:
  - Headers: `content-type: application/json`, `webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64(HMAC-SHA256(key, "{id}.{ts}.{rawBody}"))>` (where `whsec_` secrets are base64-decoded per spec).
  - Redirects are disabled (`redirect: 'error'`) and non-HTTPS URLs (except loopback for local testing) are rejected.

### Inbound callbacks (Grok Bot → DS Bot)

- When enabled on the lock-holding host (never on read-only hosts), the connector runs a bounded `node:http` callback receiver (default `127.0.0.1:17842`, configurable port and optional `https://` public base URL for reverse proxies, Cloudflare Tunnel, or Tailscale Funnel).
- Routes:
  - `GET /v1/grok-bot/health` — liveness probe (`200 { ok: true }`).
  - `POST /v1/grok-bot/callback/:requestId` (or `POST /v1/grok-bot/callback` with `request_id` in body) — receives `progress`, `completed`, `failed`, or `canceled` callbacks.
- Authentication:
  - **Standard Webhooks HMAC-SHA256** verified against `CONNECTOR_GROK_BOT_CALLBACK_SECRET` (`scope: []`) with ±5-minute timestamp window, constant-time comparison, and `webhook-id` replay cache;
  - Or a **per-request one-time `reply_token`** (`X-DSBot-Callback-Token` / `Authorization: Bearer`) whose SHA-256 hash is stored per pending request and wiped upon terminal status (disabled when `Require HMAC signature` is enabled).
- Delivery modes:
  - **Synchronous wait (`wait: true`)**: `grok_bot_send` awaits the callback up to `timeout_seconds` (1–300s) and returns the reply directly as the tool output without duplicating a chat delivery.
  - **Asynchronous push (`wait: false` default, or after wait timeout)**: when the terminal callback arrives, the host delivers the formatted reply directly back to the originating Bot/session/room via `rt.deliver` with an idempotent key (`grok-bot:cb:<requestId>`).
- Pending request metadata (never raw secrets or raw reply tokens) is persisted atomically under `<bot-home>/connectors/grok-bot/requests.json`, which is fenced from every Bot by `storage-manifest.js` (`connectors`, `privacyTier: 'host'`).

## Bridged team tools

While enabled with at least one target, the connector registers 4 native bridged team tools usable by both model Bots and local CLI Agent Bots, subject to per-Bot `offFor` toggles:

- `grok_bot_list` — list configured Grok Bot targets and callback receiver status.
- `grok_bot_send` — trigger a target Grok Bot webhook routine with optional `context`, `wait`, and `timeout_seconds`.
- `grok_bot_status` — inspect a specific `request_id` (including progress updates and callback reply) or list recent requests.
- `grok_bot_cancel` — cancel a pending request so late callbacks are ignored.
