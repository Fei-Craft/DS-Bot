# Built-in Grok Bot Connector (with Bidirectional Callbacks)

## Goal

Add `grok-bot` as a built-in DS Bot connector (alongside `mail` and `x`) so any DS Bot — model Bot or local CLI Agent Bot — can trigger Grok Bot Webhook Routines and optionally receive asynchronous or synchronous callback replies back into DS Bot sessions.

## Real Grok Bot Webhook Contract

Verified directly against Grok Bot desktop (`runWebhook` / `CreateAutomationWebhookApiKey`):

- **Endpoint**: `POST <backendUrl>/automations/webhook/<automationId>`
- **Outbound Auth (default)**: `Authorization: Bearer <apiKey>` + `Content-Type: application/json`
- **Outbound Payload**: JSON containing `context` (formatted instruction + optional extra context + reachable callback instructions when enabled) plus structured `request_id`, `message`, `sender`, and `callback` metadata.
- **Outbound Response**: JSON containing `{ runUuid }`, persisted on the request record and surfaced in tool/test feedback.
- **Optional Relay Auth**: Explicit `standard-webhooks` mode (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<hmac_sha256>`) for custom webhook relays.
- **Privacy**: Never reads `~/.grok/auth.json` or private Grok desktop credentials.

## Callback Modes & Reachability

- **One-way trigger mode (default)**: `callback.enabled` defaults to `false`. Outbound requests never embed unreachable `http://127.0.0.1` callback URLs.
- **Public HTTPS bidirectional mode**: When `callback.enabled = true` and a public `https://` `publicBaseUrl` (e.g. Cloudflare Tunnel / Tailscale Funnel / reverse proxy) is configured, DS Bot listens locally (`127.0.0.1:17842` by default), embeds the public callback URL and a short-lived (1h) per-request `reply_token` (or enforces Standard Webhooks HMAC when `requireSignature = true`), and routes inbound replies to waiting `wait=true` callers or asynchronously via `rt.deliver`.
- **Unreachable guard**: If `callback.enabled = true` without a public `https://` URL for cloud Grok Bot targets (and not in explicit `allowLoopback` local-dev mode), DS Bot flags `mode: 'unreachable'`, withholds `127.0.0.1` from outbound cloud payloads, and fails fast if a caller requests `wait=true`.

## Architecture (`ds-bot/src/host/connectors/grok-bot/`)

- `protocol.js`: Bearer / Standard Webhooks dispatch, three-state classification (`accepted` / `rejected` / `unknown`), SSRF literal & DNS IP blocking (loopback, RFC1918, link-local/metadata, CGNAT, ULA, IPv4-mapped IPv6), global secret redaction, UTF-8 safe truncation, and callback mode resolution.
- `callback-server.js`: Bounded `node:http` receiver (512 KiB body cap, 15s timeout), in-flight + persisted `webhook-id` replay protection, reply-token expiry enforcement, and read-only `503` rejection.
- `store.js`: Atomic lease-fenced persistence (`<bot-home>/connectors/grok-bot/requests.json`), per-request serialization (`serializeForRequest`), caller `idempotency_key` deduplication/conflict detection, persisted replay IDs, and active (`pending`/`unknown`) state retention.
- `delivery.js`: Untrusted external content boundary wrapping (`<<<UNTRUSTED_EXTERNAL_CONTENT ...>>>`) with marker escaping and UTF-8 safe truncation, plus bounded async delivery retries transitioning to terminal `deliveryState: 'failed'` on exhaustion.
- `tools.js`: Strict argument validation for `grok_bot_list`, `grok_bot_send`, `grok_bot_status`, and `grok_bot_cancel` (Bot ownership isolation, serialized cancel).
- `index.js`: Connector lifecycle, target CRUD (`add-target`, `update-target`, `removeTargetId`, `test-target`), secret rotation, and `rowFor()` view projection.

## Relationship to PR #3929

PR #3929 proposes an external MCP plugin (`plugins/grok-bot-bridge`). This PR implements the built-in DS Bot connector (`grok-bot`) with native Settings UI and bidirectional callbacks per maintainer direction; both PRs remain open for final product consolidation.
