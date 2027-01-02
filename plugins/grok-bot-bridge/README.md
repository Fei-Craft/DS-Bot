# grok-bot-bridge-mcp

Minimal MCP bridge: **delegate** work to a Grok Bot routine through its official
webhook, **collect** the answer back through a local one-shot answer CLI.
Zero dependencies, Node ≥ 22. No arbitrary command execution, no `run`,
no remote `cancel` — this bridge can only submit and collect.

This is not the upstream `anup-a/grok-bot-bridge` package. It re-implements
only the webhook submit + local answer path, because upstream is broken on
Windows (spawn without shell, process-tree cleanup, heredoc answers, plaintext
key storage, empty `allowedRoots` default) and we deliberately do not inherit
its agent-execution surface.

## Tool surface (exactly four tools)

| tool | purpose |
|---|---|
| `delegate(requestId, target, prompt, timeoutMs?)` | Submit one task to the routine webhook. Idempotent by `requestId`; never retried, never re-POSTed. Returns `jobId` and the answer instructions. |
| `status(jobId)` | Read the job state. |
| `wait(jobId, timeoutMs?)` | Bounded wait (≤ 15 min) for a terminal state. |
| `result(jobId)` | Fetch the answer, capped at 64 KiB for the model (full text stays on disk). Wrapped as **untrusted external content**. |

## Idempotency contract

`delegate` requires a caller-chosen `requestId` (8–128 chars of letters,
digits, dot, underscore, hyphen; starts alphanumeric). Before any network
traffic, the bridge atomically persists `requestId → jobId` plus a SHA-256
digest of `(target, prompt, timeoutMs)` under `requests/`, inside a
cross-process mutex:

- Same `requestId`, same content → the original job is returned
  (`deduplicated: true`), **zero** new POSTs — whatever state the job is in,
  including `unknown`. Resubmitting an ambiguous job could duplicate the run.
- Same `requestId`, different content → `conflict` error; nothing is sent.
- The record is written **before** the one and only POST, so even a crash
  mid-POST cannot lead to a second submission: any later retry finds the
  record and deduplicates.
- This covers concurrent calls in one server, concurrent server processes
  sharing a state dir, and restarts (the record is on disk).

The caller generates one `requestId` per logical delegation and reuses it for
retries. Two genuinely different tasks must never share one.

## State machine

```
                POST verdict
   submitted ── accepted ──────────────► waiting ─┐
       │            │ rejected                    │ answer CLI (valid token, once)
       │ 30s        ▼                             ▼
       │ silent   failed (terminal)          completed / failed (terminal)
       ▼
   unknown ── valid answer may still resolve it ──► completed/failed

   submitted/waiting/unknown + deadline passed ──► timed_out (terminal)
```

- `completed` / `failed` / `timed_out` are **terminal**: nothing can overwrite
  them. Late answers are archived under `archive/`, never delivered.
- `unknown` means the submission outcome is genuinely ambiguous (5xx/429,
  network error, timeout, or an interrupted submit). Since the one-time reply
  token cryptographically proves the routine saw this exact job, a valid
  answer may still resolve it.
- `needs_input` is intentionally **not** implemented: the local answer CLI
  cannot report it; it only activates when a real bridge channel can.

## Security boundaries

- **Secrets**: only ever read from `$DSH_SECRET_GROKBOT_WEBHOOK_URL` and
  `$DSH_SECRET_GROKBOT_WEBHOOK_KEY` (environment, injected by the DS Bot
  capability secret mechanism). Never written to any file, never logged —
  all stderr logging, ledger fields and every error message (tool result or
  JSON-RPC) pass through exact-match redaction that covers any non-empty
  secret regardless of length.
- **Production webhook URL**: must be `https`, no userinfo, multi-label public
  hostname or public IP literal. Loopback/private/link-local/CGNAT/reserved
  IPs are rejected, IPv4 in any non-canonical notation, IPv6 transition
  mechanisms (NAT64/6to4/Teredo), `localhost` (incl. trailing-dot FQDN form),
  `.local` and known DNS-rebinding suffixes (nip.io, sslip.io, …) are
  rejected. **Honest scope note**: this is static string validation of a fixed,
  user-trusted configuration value — the endpoint is something the operator
  chose and pasted once; no tool can change it and redirects are never
  followed. A precise host allowlist gets added once the real official webhook
  hostname is known.
- **Test mode is explicit and isolated**: harness testing requires
  `GROKBOT_BRIDGE_TEST_MODE=1` **plus** `GROKBOT_BRIDGE_TEST_HARNESS_URL`
  (loopback only: `127.0.0.1`, `localhost`, `[::1]`) **plus**
  `GROKBOT_BRIDGE_TEST_KEY` — a separate key that must be explicitly fake
  (starts with `test-` or `fake-`, ≥ 12 chars). Test mode **fails closed** if
  any production secret variable is present at the same time, so the real key
  can never ride a harness POST. Without test mode, the harness URL variable
  is ignored entirely (warning logged) and only the production secrets apply.
- **No redirects**: submissions use `redirect: 'manual'`; a 3xx counts as a
  rejection, so a redirect can never bounce a submission at an internal host.
- **jobId**: 128-bit random (`job_` + 32 hex chars). **replyToken**: 256-bit
  random per job; the ledger stores only its SHA-256. Comparison is
  timing-safe.
- **Error details stay off the model surface**: the webhook's raw response
  body is remote-controlled content. It is kept, redacted, in the on-disk
  ledger only — never in tool results or protocol errors.
- **Answer CLI**: the jobId and the reply token never travel in argv — the
  process list and shell history stay clean. Everything arrives on stdin as a
  UTF-8 frame: line 1 is the jobId, line 2 the one-time token, everything
  after is the verbatim answer body. One-shot, body capped at 1 MiB, atomic
  writes. Wrong token → archived forensic metadata, exit 3. Late → archived,
  exit 5. Unknown job → archived as orphan, exit 5. Nothing of the above can
  mutate a terminal job or cross jobs.
- **stdout purity**: the MCP server writes only JSON-RPC on stdout; logs go to
  stderr, redacted. `delegate` never logs the prompt body or token.
- Ledger prompt previews (200 chars) and error details are redacted before
  persistence.

## Result delivery cap

`result` returns at most 64 KiB (64 × 1024 bytes, truncated at a UTF-8
codepoint boundary) to the model, with `truncated: true`, `contentBytes` and
`fullContentPath` pointing at the complete answer file under `answers/`. The
on-disk copy is always the full, untruncated body.

## State directory

Set `GROKBOT_BRIDGE_STATE_DIR` to a private directory dedicated to this Bot
and its routine. Never share a state directory across Bots or webhook
credentials: the directory is the ownership boundary for every job and
answer. As defense-in-depth, each job and idempotency record also binds a
SHA-256 ownership scope derived from the stable operator-configured
`GROKBOT_BRIDGE_OWNER_ID` (when set, surviving both webhook bearer-key and
URL rotations) or, by default, the normalized webhook endpoint URL (excluding
the rotatable bearer key so key rotation never strands existing jobs or breaks
idempotent replays); mismatched callers receive `conflict` / `not_found`. When
adopting `GROKBOT_BRIDGE_OWNER_ID` on an existing state directory before
rotating a webhook URL, first stop the old bridge MCP server and let any
in-flight delegations drain, then migrate existing URL-scoped job and request
records by running `node cli/migrate-owner.js --state-dir "/abs/path/to/state" --owner-id "<id>"`
(passing the server's **absolute** state directory — `migrate-owner` requires
an existing initialized ledger and refuses to run while an old-scope bridge
server is active — with the current webhook URL in env) or by restarting once
with `GROKBOT_BRIDGE_ADOPT_URL_SCOPE=1` while still pointing at the current
webhook URL. The MCP tools require `GROKBOT_BRIDGE_STATE_DIR`. Relative paths are resolved from
the MCP server's working directory; provide the same absolute path to the
routine setup command. Use a filesystem that supports hard links for atomic
publication. Layout:

```
jobs/<jobId>.json                 canonical record, atomically replaced
jobs/<jobId>.lock/                cross-process mkdir mutex
requests/<requestId>.json         idempotency record, written before the POST
answers/<jobId>.txt               the one accepted answer (complete)
archive/<jobId>-late-N.txt        late answers (never delivered)
archive/<jobId>-invalid-N.json    forensic metadata of token mismatches
archive/<jobId>-orphan.txt        answers for unknown job ids
```

Bounded retention: the first 50 late or invalid specimens per job are kept;
further attempts are still counted in the job record but write no new archive
file. Orphan answers (unknown job ids) have no owning job record, so a per-job
limit cannot bound them — a forged well-formed id flood — so they carry a
GLOBAL cap of 200 files / 8 MiB across the whole state dir, enforced under one
lock; overflow bodies are dropped and never written. Either way, a forgery
flood cannot grow the state dir without bound.

## Mounting as a DS Bot capability

```json
{
  "kind": "mcp",
  "transport": "stdio",
  "command": "node",
  "args": ["/path/to/plugins/grok-bot-bridge/server.js"],
  "env": {
    "GROKBOT_BRIDGE_STATE_DIR": "/path/to/private/bot-specific-state",
    "DSH_SECRET_GROKBOT_WEBHOOK_URL": "$DSH_SECRET_GROKBOT_WEBHOOK_URL",
    "DSH_SECRET_GROKBOT_WEBHOOK_KEY": "$DSH_SECRET_GROKBOT_WEBHOOK_KEY"
  }
}
```

The Bot using this capability must have the two secrets granted. Until a
real Grok Bot routine is configured, do not attach this capability
for production use — offline tests run with the explicit test-mode trio
(`GROKBOT_BRIDGE_TEST_MODE`, `GROKBOT_BRIDGE_TEST_HARNESS_URL`,
`GROKBOT_BRIDGE_TEST_KEY`) pointed at a local fake.

## Routine setup

`node cli/setup-template.js --state-dir "/path/to/private/bot-specific-state"` prints the reviewable draft for the Grok Bot
routine prompt: payload contract, stdin answer frame, one-shot rules. It
contains no real URL, key or token. The operator reviews it before saving
anything into Grok Bot. The routine writes the stdin frame to a private
temporary UTF-8 file using a file-writing tool, submits it, and deletes the
file afterward; it never interpolates the answer into shell source.

## What real webhook delivery looks like

Outbound: one `POST` to the routine webhook URL with
`Authorization: Bearer <key>` and a JSON body carrying
`jobId`, `target`, `prompt`, `replyToken`, `deadlineAt`, `reply`.
HTTP 200 with JSON `{"success":true}` → `waiting`; 3xx/4xx or HTTP 200
`{"success":false}` → `failed` (rejected); other 2xx/5xx/429/network/timeout →
`unknown`. The POST happens exactly once per job. There is no inbound network
listener: answers come back only through the local answer CLI, executed by the
routine on this machine with the one-time token from its trigger payload.
