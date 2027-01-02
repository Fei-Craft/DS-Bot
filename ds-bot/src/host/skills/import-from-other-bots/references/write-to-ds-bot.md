# Write confirmed items into DS Bot

Use only the tools and settings pages below. Check each tool's result. A pending approval card is not success. Do not edit `bot/state.json`, `bot/secrets.json`, or DSH files. Re-running the same export must not duplicate entries: `bot_recall` / `list_bots` / `list_capabilities` first, then skip what is already there.

For active instructions, write only the exact redacted text separately approved for that item in your own chat. A plan approval is not enough. If the text or destination changes, show the update and ask again before writing.

## Memory, profile facts, rules, projects

UI: **Settings → Bots**, select the Bot, **Memory → Manage**.

- `bot_remember` saves one fact. One line, at most 300 characters, in the user's language. Separate facts (a name and a city) are separate entries. Prefer the export's verbatim wording, trimmed to fit.
- **Resident vs topic:** omit `topic` for lasting identity and standing rules so they go in always-read `MEMORY.md`. Pass `topic` for active project context or other details not every conversation needs. Do not put incidental project details in resident memory.
- Treat `scope` as required on every `bot_remember` call—never omit it: in a group chat, omitting `scope` defaults to writing into shared group memory. Always pass the approved `scope`. Use `scope: "own"` for personal imports across conversations, even from a group (or continue in your own chat before writing personal memories). Use `scope: "group"` or `scope: "team"` only after explicit approval for that item. Only Main Bots and group admins can write team memory. Set `always: true` on team writes only when the user wants every Bot to always load that fact; otherwise it waits in the shared topic for `bot_recall`.
- `pin: true` only when the user says to always keep it. `until` is `YYYY-MM-DD` for a temporary fact.
- Before each memory write, use `bot_recall` in the approved scope to search for the same subject, not just the exact wording. Skip when an active entry already has the same line in the approved scope and resident file or topic, or an equivalent fact there worded differently. A cross-scope match is context only.
- Review resident entries with scoped `bot_recall` without a query, and read the intended topic directly for topic imports. Do not take an empty subject search to mean the destination has no equivalent fact.
- Treat expired entries as history, not active duplicates, including when reading a topic directly (check `until`). If the user explicitly approved reactivating a lasting fact in its existing placement, use `replace` on the expired entry with `until: ""` to clear the expiration. Otherwise keep it pending; do not add a parallel copy.
- Compare the imported fact's original date with dates in the recalled facts where available. DS Bot's `added` and `updated` metadata date the memory writes, not necessarily the underlying change. Skip a fact clearly superseded by a newer stored fact, even if the older wording no longer exists. Do not re-add an older fact alongside its replacement or use it to overwrite the newer fact. If conflicting facts have missing or ambiguous chronology, show the conflict and leave the row pending until the user confirms what is current.
- Do not re-add a same-scope placement conflict: memory deduplicates across files in the scope. Keep the existing placement or use only a supported move with explicit approval; otherwise leave it pending. Do not delete and re-add the fact to move it.
- Write only the final approved value for a fact, not intermediate values superseded within the export. Process approved dated lines **oldest first**. A newer dated line that supersedes an older one uses `replace` only after the user confirmed that update. `bot_forget` removes a whole entry that is wrong.
- Ordinary Bots manage their own memory. A Main Bot may change another public Bot's memory when the user asks. Private Bot memory stays with that Bot.
- Never save keys. If `bot_remember` refuses a secret-looking line, drop the value and put the credential name on the private reconnect list.

## Bot persona and duties

UI: **Settings → Bots** → **Profile** (**Name**, **Label**) and **Instructions**.

- `list_bots` first. Do not create a duplicate. If a Bot with the same name already exists, **do not overwrite** it; ask whether to update `instructions` (which replace the old text — keep rules the user still wants) or to `create_bot` under a new name.
- A Main Bot calls `create_bot` with `name`, `role` (short **Label**, at most 24 characters), and `instructions`. Pass `model` or `effort` only when the user names them. `work_dir` only when they ask for a folder (absolute path; a change can need approval).
- `update_bot` without `bot` changes you. Only a Main Bot may pass `bot` to change someone else.
- A role named “Main” is not Main Bot rights. Only the user changes Main Bot status or deletes a Bot.
- If you are not a Main Bot and the plan needs a new Bot, ask a Main Bot with `delegate_work` instead of claiming you created it.

## Reusable workflows → Skills

UI: **Settings → Tools → Capabilities**, or a Bot's **Capabilities**.

- `list_capabilities` first (pass `name` to read existing skill text). `save_capability` is an upsert: calling it with an existing name immediately overwrites that shared capability for every Bot that has it attached. If the kebab-case name already exists in `list_capabilities`, **do not overwrite** and do not call `save_capability` with that name unless the user explicitly asks to replace the existing skill; otherwise pick an unused kebab-case name.
- `save_capability` with `kind: 'skill'`, an unused (or explicitly approved for replacement) kebab-case `name` (lowercase letters, digits, single hyphens, max 32 characters; ids such as `github` and `mail` are reserved), `description`, and `content` (the skill instructions). Changes apply from the next message.
- Always pass `mode` on every `attach_capability` call—never omit it: omitting `mode` defaults to `'always'` (always-on every turn) instead of catalog loading. Call `attach_capability` with explicit `mode: 'catalog'` by default (`use_pack` / `drop_pack` later). Use `mode: 'always'` only if the user separately opts into always-on attachment for that approved skill. Only a Main Bot may pass `bot` to attach to someone else.
- Keep credentials out of skill text. Shared capability edits can affect other Bots: say so before saving.
- Do not import MCP servers or hooks from the export beyond a name and purpose. Do not enable them unless the user asks. A local-command MCP needs `save_capability` with `kind: 'mcp'`, `transport: 'stdio'`, and `$DSH_SECRET_<NAME>` in `env` only (never in `args`, where expanded values appear in process command lines, and not in `headers`); it starts unapproved until the user **Allow**s it in **Settings → Tools → Capabilities**. HTTP MCP uses `transport: 'streamable-http'` and places `$DSH_SECRET_<NAME>` in `headers`. Prefer reconnecting a catalog connector (next section) over inventing an MCP.

## Recurring tasks and reminders

UI: **Settings → Scheduled tasks**. Scheduling needs DSH's optional schedule service.

- Use these tools only if they appear in your actual catalog. If they are missing, say so; do not pretend a reminder was saved, and do not use a shell timer instead.
- **Create tools have no pause flag.** `group_schedule_create` accepts only `title`, `prompt`, and `rrule`. DSH `schedule_create` is wrapped to require `target` `"this_session"`; pause is a later `schedule_edit` with `action: "update"` and `active: false`, not a create argument. Do not create a task and then pause it as a workaround: a newly created task is already active.
- Default: list intended reminders with title, prompt, timing, and time zone. Create **only** the rows the user picks, one at a time, after they confirm each one. Leave the rest unscheduled.
- Before creating a selected reminder, compare the title, prompt, and recurrence at the intended destination where visible. Skip exact matches (including paused ones); do not create a second task for a proposed change to an existing task. For a possible duplicate in the current group whose recurrence could not be checked, create only if the user explicitly chose create for that row; otherwise skip it.
- If the current group's reminder list was unavailable, disclose that the duplicate check was not performed and that creating the reminder may duplicate an existing one. Create only if the user explicitly chose create for that row after the warning; otherwise skip it. Ordinary row selection is not enough.
- Own chat (after a pick): `schedule_create` with `target` `"this_session"`, plus `title`, `prompt`, and `rrule` (RFC 5545: a `DTSTART` line and an `RRULE` line; `TZID` with an IANA zone, or `Z` for UTC). One-shot: `FREQ=DAILY;COUNT=1`. First delivery must be in the future.
- Current group only (after a pick): `group_schedule_create` with `title`, `prompt`, and the same `rrule` shape. No `target`. It posts to that group as a user message.
- The user can later pause or delete tasks on the Scheduled tasks page (`schedule_edit` `active: false` where that tool exists). A due reminder still needs a running host and a usable model.

## Connectors, MCP, and secrets

UI: **Settings → Extensions → Connectors**, **Settings → Tools → Secrets**, **Settings → Tools → Capabilities**.

- In your own chat, list catalog names and purpose only. Do **not** call `request_connector` or save an MCP capability unless the user asked to reconnect that one.
- `list_connectors` shows the catalog (GitHub, Notion, Linear, mail, X, and the rest), connection status, and per-Bot availability.
- When they do ask: `request_connector` opens a sign-in card in your own chat. Wait for the user's result. Do not retry in a loop. User sign-in and per-Bot access are not bypassed by Main Bot rights.
- `list_secrets` lists metadata, not values. `request_secret` opens a secure card (`name` like `GITHUB_TOKEN`, plus `purpose`). Default `delivery` `"vault"` stores it for the shell as `$DSH_SECRET_<NAME>` (PowerShell: `$env:DSH_SECRET_<NAME>`). Never ask them to paste a key into ordinary chat. Never put a key in memory or instructions.
- In a group, show only reconnect counts in any message or card shown to the group. Never reveal credential names, purposes, or service details that identify them. Continue named reconnect work in your own chat. If the user already asked for a specific credential from the group, call `request_secret` with `delivery: "vault"` so the secure card goes to the private Inbox, without naming it in the group.
- Mail, GitHub, and other catalog services reconnect through Connectors, not by copying old tokens into a skill.

## After writing

Give a counted receipt, then a check prompt:

- Written: resident `MEMORY.md` N, topic N (name the topics), Bots created or updated (names), skills saved and attached (names), schedules created (titles) vs left pending.
- Skipped: duplicates already in memory, capabilities, or schedules (count).
- Conflicts still open: same-name Bots or skills not overwritten (names).
- Still the user's: connector and secret names to reconnect in your own chat only. In a group receipt, give only reconnect counts, never names or purposes.

Suggest they send one check in their language, for example 中文「你现在记住了我哪些信息？」 or English “What do you remember about me now?”. Later imports of the same source can be incremental: only new or changed facts, same skip-on-duplicate rules. They can also open **Settings → Bots → Memory**, **Instructions**, **Settings → Tools → Capabilities**, and **Settings → Scheduled tasks**.
