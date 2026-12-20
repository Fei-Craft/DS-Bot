# Write confirmed items into DS Bot

Use only the tools and settings pages below. Check each tool's result. A pending approval card is not success. Do not edit `bot/state.json`, `bot/secrets.json`, or DSH files.

## Memory, profile facts, rules, projects

UI: **Settings → Bots**, select the Bot, **Memory → Manage**.

- `bot_remember` saves one fact. One line, at most 300 characters, in the user's language. Separate facts (a name and a city) are separate entries.
- Default `scope` is `"own"` in your own chat (your memory across conversations) and `"group"` in a group you speak in. `"team"` is for facts every Bot may read; only Main Bots and group admins can write it. Ask before a team-wide preference. Set `always: true` on team writes only when the user wants every Bot to always load that fact; otherwise it waits in the shared topic for `bot_recall`.
- Use `topic` for details not every conversation needs (for example a project name). Omit it for standing facts that belong in always-read `MEMORY.md`.
- `pin: true` only when the user says to always keep it. `until` is `YYYY-MM-DD` for a temporary fact.
- `replace` updates an existing entry when the fact changed. `bot_forget` removes a whole entry that is wrong.
- Ordinary Bots manage their own memory. A Main Bot may change another public Bot's memory when the user asks. Private Bot memory stays with that Bot.
- Never save keys. If `bot_remember` refuses a secret-looking line, drop the value and put the credential name on the reconnect list.

## Bot persona and duties

UI: **Settings → Bots** → **Profile** (**Name**, **Label**) and **Instructions**.

- `list_bots` first. Do not create a duplicate.
- A Main Bot calls `create_bot` with `name`, `role` (short **Label**, at most 24 characters), and `instructions`. Pass `model` or `effort` only when the user names them. `work_dir` only when they ask for a folder (absolute path; a change can need approval).
- `update_bot` without `bot` changes you. Only a Main Bot may pass `bot` to change someone else. `instructions` replace the old text: keep rules the user still wants.
- A role named “Main” is not Main Bot rights. Only the user changes Main Bot status or deletes a Bot.
- If you are not a Main Bot and the plan needs a new Bot, ask a Main Bot with `delegate_work` instead of claiming you created it.

## Reusable workflows → Skills

UI: **Settings → Tools → Capabilities**, or a Bot's **Capabilities**.

- `list_capabilities` first (pass `name` to read existing skill text).
- `save_capability` with `kind: 'skill'`, a kebab-case `name` (lowercase letters, digits, single hyphens, max 32 characters; ids such as `github` and `mail` are reserved), `description`, and `content` (the skill instructions). Changes apply from the next message.
- `attach_capability` with `mode: 'always'` (default) or `mode: 'catalog'` (`use_pack` / `drop_pack` later). Only a Main Bot may pass `bot` to attach to someone else.
- Keep credentials out of skill text. Shared capability edits can affect other Bots: say so before saving.
- Do not import MCP servers from the export beyond a name and purpose. A local-command MCP needs `save_capability` with `kind: 'mcp'`, `transport: 'stdio'`, and `$DSH_SECRET_<NAME>` in `env` or `headers`; it starts unapproved until the user **Allow**s it in **Settings → Tools → Capabilities**. HTTP MCP uses `transport: 'streamable-http'`. Prefer reconnecting a catalog connector (next section) over inventing an MCP.

## Recurring tasks and reminders

UI: **Settings → Scheduled tasks**. Scheduling needs DSH's optional schedule service.

- Use these tools only if they appear in your actual catalog. If they are missing, say so; do not pretend a reminder was saved, and do not use a shell timer instead.
- Own chat: DSH `schedule_create` with `target` `"this_session"`, plus `title`, `prompt`, and `rrule` (RFC 5545: a `DTSTART` line and an `RRULE` line; `TZID` with an IANA zone, or `Z` for UTC). One-shot: `FREQ=DAILY;COUNT=1`. First delivery must be in the future.
- Current group only: `group_schedule_create` with `title`, `prompt`, and the same `rrule` shape. No `target`. It posts to that group as a user message.
- Confirm title, prompt, timing, and time zone with the user **before** creating. Leave a row unscheduled when they asked to import memory first.
- The user can review, pause, or delete tasks on the Scheduled tasks page. A due reminder still needs a running host and a usable model.

## Connectors, MCP, and secrets

UI: **Settings → Extensions → Connectors**, **Settings → Tools → Secrets**, **Settings → Tools → Capabilities**.

- `list_connectors` shows the catalog (GitHub, Notion, Linear, mail, X, and the rest), connection status, and per-Bot availability.
- `request_connector` opens a sign-in card in your own chat. Wait for the user's result. Do not retry in a loop. User sign-in and per-Bot access are not bypassed by Main Bot rights.
- `list_secrets` lists metadata, not values. `request_secret` opens a secure card (`name` like `GITHUB_TOKEN`, plus `purpose`). Default `delivery` `"vault"` stores it for the shell as `$DSH_SECRET_<NAME>` (PowerShell: `$env:DSH_SECRET_<NAME>`). Never ask them to paste a key into ordinary chat. Never put a key in memory or instructions.
- Mail, GitHub, and other catalog services reconnect through Connectors, not by copying old tokens into a skill.

## After writing

Give a short checklist: remembered N facts (own / team / topics), created or updated which Bots, saved and attached which skills, created which schedules (or left them pending), and which connector or secret **names** still need the user. Ask them to open the matching Settings pages and send one small test request.
