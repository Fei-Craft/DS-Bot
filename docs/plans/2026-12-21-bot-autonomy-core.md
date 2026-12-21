# Built-in Bot Autonomy (`controlled` / `proactive` / `autonomous`)

- Date: 2026-12-21
- Target release: `v0.5.0`

## Why

Earlier drafts framed Bot proactivity either as a narrow turn-level style toggle (`confirm` vs `action`) or as an optional external plugin. From first principles, autonomous initiative is a **core default capability** of every DS Bot — across every kind of work (writing, research, analysis, operations, design, and software/Git engineering), not just Git pull requests:

1. **Direct idea-to-deliverable execution**: By default (`proactive`), when the user shares a brief idea or open clue, a Bot completes reasonable locally-reversible assumptions and delivers a verifiable draft outcome (document, brief, report, analysis, script, or isolated branch/draft PR) instead of stalling on unnecessary round-trip questions.
2. **Unprompted discovery with strict boundaries**: When idle and unprompted, a Bot discovers genuinely actionable work strictly from verifiable clues (unresolved user-aligned memory commitments, stalled open handoff threads, or host-registered objective signals) while staying completely silent on clean, healthy workspaces (`0` edits, `0` wakes, `0` LLM calls).
3. **One understandable control**: A single three-tier autonomy setting (`controlled` / `proactive` / `autonomous`) at team default (`state.prefs.defaultAutonomy`) and per-Bot override (`bot.autonomy`), keeping legacy `workStyle` (`confirm` / `action`) inputs accepted as aliases so users never face competing toggles.

## Three Built-In Tiers

| Value | English UI | Chinese UI | Interactive Request | Unprompted Discovery |
| :--- | :--- | :--- | :--- | :--- |
| `controlled` | `More controlled` | `更可控` | Align first with read-only evidence & recommendation; deliver after confirmation | Zero-token scan surfaces evidence-backed `DeepView` proposal card inside `DynamicIsland`; `0` edits / `0` wakes until approved |
| `proactive` (default) | `More proactive` | `更主动` | Go straight from brief idea to a verifiable reversible draft deliverable with explicit assumptions & `Not tried` | Executes clear L1 clues within controllable daily budget as reversible draft work; L2 trade-offs always pause as decision cards |
| `autonomous` | `Very proactive` | `非常主动` | Full L1 end-to-end delivery and self-healing verification | Executes clear L1 clues to ready deliverables within controllable daily budget; L2 trade-offs still hard-pause |

## Eight Hard Boundaries (Code-Enforced, Not Prompt-Only)

1. **Anti-busywork silence**: No verified clue or aligned unresolved commitment → `0` actions, `0` wakes, `0` LLM calls.
2. **Hard 3-tier enforcement**: `controlled` never wakes/mutates before approval; L2 high-impact/ambiguous choices pause in every tier including `autonomous`.
3. **Human presence & workspace non-interference**: Yields visibly whenever the user has an active turn, recent chat activity, pending user card, or uncommitted dirty workspace files — never overwrites human work in progress.
4. **Persistent dismissal memory**: Dismissing a proposal persists its fingerprint in `autonomy.sqlite` across ticks, restarts, and tier upgrades (zero re-nagging).
5. **Ownership & collision fence**: Skips items already assigned to others, marked `maintainer`, or already in flight/delivered.
6. **Zero-token idle heartbeat & controllable budget**: Adaptive idle cadence (`60s → 600s`), clean-scan caching, quiet hours, and controllable daily unprompted quota (`maxUnpromptedPerDay`) with visible pause reasons and one-click resume/adjust. Human-approved proposals (`approve`) are never blocked by the unprompted quota.
7. **Constitutional L3 redlines & injection firewall**: Permanently blocks sending unapproved external/public messages or comments, deleting/clobbering user data, spending money, escaping workspace paths (with realpath check), pushing protected Git branches (`main`/`master`/`dev`), or auto-merging into `main`/`master` across all tiers. Zero-width & multilingual prompt injections are quarantined before reaching any LLM.
8. **Verifiable delivery & tamper-evident receipts**: Records canonical-JSON `HMAC-SHA256` receipts signed by a local `0600` key (`autonomy-receipt.key`) verifiable in constant time, supports transparent reversible preference demotion after repeated dismissals, and offers stepped non-auto trust suggestions (never auto-upgrades).

## Architecture & UI Surfaces

- **Shared contract**: `ds-bot/src/shared/autonomy.js` (tiers, aliases, policy normalization, prompt contracts, L0–L3 boundary evaluator, prompt-injection firewall).
- **Host engine**: `ds-bot/src/host/autonomy.js` + `ds-bot/src/host/autonomy-scanner.js`, persisting durable state in `autonomy.sqlite` (Node 24 `node:sqlite`, WAL on Unix / DELETE on Windows) and `autonomy-receipt.key` (`0600`), both registered in `storage-manifest.js` and fenced from Bots by `privacy.js`.
- **Prompt & prefix cache**: Behavior contract injects inside `bot-identity` (`order: 10300`) after shared static sections, preserving cross-Bot prompt prefix caching.
- **Canonical UI carriers only**:
  - `Settings → General → New Bots`: `Autonomy` `Segmented` control (`More controlled` / `More proactive` / `Very proactive`), searchable via `⌘K` Settings Intent, plus controllable daily limit & quiet hours under `Advanced`.
  - `Bot Settings`, `Create Bot`, `Details Drawer`: `AutonomySelect` (`SelectMenu`: `Default ({level})` / 3 tiers).
  - `DynamicIsland`: `AutonomyIslandPod` (`IslandPod` + `IslandPanel` + `DeepView` cards) — completely invisible when idle; surfaces pending proposals, visible pause controls, reversible preference demotions, and stepped trust suggestions.
  - `Inbox`: Pending autonomy proposals and L2 decisions flow into `inbox.js` (`suggest` / `decide`).
