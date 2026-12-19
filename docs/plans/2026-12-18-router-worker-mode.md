# Router + Worker Session Mode

- Date: 2026-12-18
- Status: Decided (v2 transactional runtime)
- Related: [Bot Async Work](2026-11-16-async-work.md), [Local Agent CLIs](2026-11-04-local-agents.md), [SessionPool](2026-12-01-session-pool.md), [Unified UI Carriers](2026-11-28-unified-ui-carriers.md)

## Why

In the default Bot mode (`direct`), one Session holds both the human conversation (decisions, memory, clarification) and heavy task execution (large file reads, command output, multi-step debugging). Long execution turns inflate context, trigger frequent compaction or part switches, and force users to split one role into multiple Bots manually.

The `router` work mode separates conversation from execution cleanly:

- The Bot keeps **one clean primary thread** (the Router) that handles communication, long-term memory, task decomposition, approvals/questions, and final synthesis.
- Whenever concrete work, investigation, editing, or command execution is needed, the Router spawns an isolated **Worker Session (WS)** and receives a **precise, bounded, structured result** upon completion.
- A Worker Session can run on either:
  1. **DS Bot-specialized DSH Session** (full DSH tool stack, MCP, skills, browser, computer use, approvals), or
  2. **Local Agent CLI Session** (Claude Code, Codex CLI, Devin CLI, Cursor CLI, Antigravity, Gemini CLI, OpenCode, custom ACP, etc., served through DS Bot's existing `local-*` `LlmAdapter`).

Because local agent CLIs already run behind DS Bot's `LlmAdapter`, both Worker forms are managed DSH Sessions under one unified host runtime (`SessionPool`, approvals, usage, cold-read inspection, and cleanup). No DSH core files are patched.

## Decided behavior

### 1. Strict Pure Router Primary Thread (`workMode: 'router'`)

- `workMode` is a Bot property: `'direct'` (default, existing behavior unchanged) or `'router'`.
- Changing a Bot's `workMode` after creation requires user confirmation and starts a clean fresh part while preserving earlier history (`read_own_chat`) and long-term memory.
- A `router` Bot's primary thread (and its group member Session when operating in a group) is a **strict pure router**:
  - **Allowed tools**: Worker orchestration (`worker_start`, `worker_send`, `worker_inspect`, `worker_stop`, `worker_list`), user UI carriers (`ask_user`, `show_view`, `request_secret`, `list_secrets`), memory & own-chat retrieval (`bot_remember`, `bot_forget`, `bot_recall`, `read_own_chat`, `read_group_chat`), and team coordination (`list_bots`, `delegate_work`, `ask_back`, `answer_work`, `cancel_work`, `note_bot`, `stop_bot`, `create_bot`, `update_bot`, `list_bot_models`, `create_group`, `update_group`, `delete_group`, `post_to_group`, `group_todo`, `group_relay`, `list_capabilities`).
  - **Hidden & blocked on primary thread**: Direct execution tools (file read/write/edit, shell/bash, browser, computer use, code mode, MCP execution tools, etc.). This prevents context bloat and keeps the primary thread's prompt small and predictable.
- Unlike the retired `#2808` foreground-to-background handoff (`fg-handoff`), the Router primary thread never executes heavy tools and never forks itself mid-turn; every Worker Session starts clean from a structured Task Brief.

### 2. Team-Wide Unified Worker Configuration (`prefs.workerConfig`)

Worker execution targets are configured **once at the team level** (`state.prefs.workerConfig`) and shared by all Router Bots:

- `defaultModel`: Default executor model ref — either a DS Bot model route (`provider/model`) or a local agent CLI route (`local-<cli>/<model>`). When unset, falls back to the team's usable default model.
- `defaultEffort`: Optional default thinking effort for Workers.
- `defaultPreset`: Optional default DSH agent preset for DSH Workers (defaults to `standard`).
- `profiles[]`: Optional named Worker routing profiles (`id`, `name`, `description`, `model`, `effort`, `agentPreset`), allowing one Router Bot to mix DSH Workers (e.g., browser/MCP/general tasks) and Local CLI Workers (e.g., coding tasks) seamlessly.

### 3. Worker Session Lifecycle (Warm Follow-up & Cold Eviction)

- Each Worker Session gets a stable `workerId` (`ws_<id>`) mapped to a managed DSH Session (`sessionId`) indexed in `rt.workerOwners`.
- **Flat two-layer invariant**: Worker Sessions cannot spawn nested Workers (`worker_*` orchestration tools are hidden and refused inside Workers) and cannot directly open user cards (`ask_user`, `show_view`, `request_secret` are hidden inside Workers; Workers call `worker_ask_router` instead so the Router mediates user interaction).
- **Warm reuse & follow-up**: After completing, blocking, or stopping, a Worker Session stays addressable by `workerId`. Calling `worker_send(workerId, message)` transparently resumes the Worker's exact Session (including idle-evicted DSH Sessions via `SessionPool` and local CLI sessions via native resume) for low-cost follow-ups and revisions.
- **Transactional SQLite ledger & recovery**: Worker state lives in `worker_sessions` + `worker_actions` tables inside `coordination-db.js` with CAS revision transitions, action idempotency, atomic receipt publication, and startup reconciliation (`recoverWorkers`: queued/starting jobs re-enter the queue; uncertain `running` jobs pause as `needs_verification` without blind auto-retry).
- **Real DSH execution & cancellation**: Dispatches via `agent.followup(message, { idempotencyKey })` + `ctx.sessions.flush()`, stops via `agent.cancel({ kind: 'user' })` + `rt.stopSessionJobs()`, applies Bot/group permission presets to every Worker Session, and isolates Workers strictly by `(botId, roomId)`.
- **No silent hard drops**: DS Bot does not silently cap concurrent Workers or drop unfinished work. Tool approvals bubble up via the existing approval pipeline tagged with `workerId` / `workerTitle`.
- **Clean cascade**: Deleting a Bot, deleting a group, or removing a member from a group stops and archives its associated Worker Sessions.
- **Memory isolation**: Worker Sessions do not run automatic memory review or inject noisy full chat memory; long-term memory remains owned by the Router primary thread.

### 4. Precise, Concise Result Contract

To guarantee that the primary thread never gets flooded with raw logs:

1. **Structured dispatch (`worker_start`)**: Carries `title`, `goal`, `deliverable`, optional concise `context`, optional `profile` / `model` / `work_dir`, and `include_attachments`. Returns `{ worker_id, status }` immediately without blocking the primary thread.
2. **Structured reporting (`worker_report` / `worker_ask_router`)**: Injected into every DSH Worker and bridged over Loopback MCP into every Local CLI Worker. Both tools only record a `candidate` on the running Worker; terminal state is settled exclusively upon verified `turn/end` (`reason.kind`) combined with real `assistant/message` and real `tool/call`/`tool/result` error counts (per-field UTF-8 byte-bounded envelope ≤ 2048 bytes, preserving questions and errors).
3. **Deterministic fallback & objective verification**: If a Worker finishes its turn without calling `worker_report`, the host deterministically distills a bounded receipt from the real turn events. If tool errors occurred while the model claimed `completed`, status is downgraded to `partial` with objective tool/error counts attached.
4. **On-demand inspection (`worker_inspect`)**: When the Router needs extra evidence from a Worker's log, it explicitly fetches bounded details without polluting the primary thread by default.

### 5. User Interface (Canonical Carriers Only)

- **Settings (`controls.js`)**: Unified "Worker routing" section under Settings → General to configure default Worker executor (DSH model or Local CLI) and named Worker profiles.
- **Create Bot / Bot Settings (`controls.js`)**: Work mode selector (`Direct` vs `Router`, built-in engine Bots only) with confirmation when switching an existing Bot.
- **Dynamic Island (`ui/island.js`)**: `WorkerIslandPod` (lazy-loaded on Desktop) displays active/recent Workers for the current Router Bot (or room) with `worker.id`-bound selection and per-worker follow-up drafts (immune to concurrent reordering), engine badge, status, objective evidence counts, Stop button, and "Inspect" action.
- **Turn-anchored DeepView (`ui/deep-view.js`)**: `WorkerTurnTail` (lazy-loaded on Desktop) shows settled expandable Worker result cards anchored to the Router turn that spawned them.
- **Right-side read-only Worker Inspector**: Opens inside the existing Details drawer (`Workers` tab) to view a Worker's goal, structured report, and read-only step log without mixing into the primary transcript.
- **Zero composer-dock additions**: No new cards, status bars, or mounts above the composer.
