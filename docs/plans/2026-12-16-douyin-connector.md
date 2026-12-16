# Built-in Douyin connector (Doubao CLI)

Date: 2026-12-16. Code: `ds-bot/src/host/connectors/douyin/` (`runner.js`, `installer.js`, `index.js`), wired through `ds-bot/src/host/connectors/catalog.js` and `index.js`, surfaced in `ds-bot/src/client/connectors.js`, `connectors-page.js`, `connector-marks.js`, and `bot-connectors.js`.

## Connection flow

The Douyin connector uses headless Doubao CLI (`@bytedance/doubao-cli`, `doubao -p`) to query public Douyin (抖音) videos, creators, and comments without requiring a Douyin Open Platform API key:

1. Clicking **Connect** in Settings → Connectors → Douyin checks for an existing Doubao CLI executable (custom CLI path if configured, otherwise DS Bot's managed install under `<bot-home>/connectors/douyin/cli/current/`, the official `@bytedance/doubao-cli` runtime path, or `doubao` on `PATH`).
2. If Doubao CLI is missing, DS Bot resolves `artifacts.json` from the official `@bytedance/doubao-cli` npm package metadata, streams the signed platform archive directly from `https://lf-flow-web-cdn.doubao.com/obj/flow-doubao/doubao_cli/...` with live SHA-256 verification, extracts the intact runtime bundle into `<bot-home>/connectors/douyin/cli/current/`, and verifies `doubao --version`.
3. If `doubao auth status` reports not signed in, DS Bot runs `doubao login --qr=png`, validates and encodes the emitted QR PNG as a data URL, and displays it inline in Settings → Connectors (`QrPanel`). Once scanned and confirmed in the Doubao mobile app, DS Bot re-probes auth status and transitions the connector to `ready`.
4. **Disconnect** disables the connector, unmounts its tools, and aborts active queries without forcibly signing out a user's personal terminal Doubao CLI session; **Switch account** explicitly runs `doubao logout` during disconnect.

## Isolation and execution contract

Every Douyin connector query invokes the discovered `doubao` binary directly (`execFile`/`spawn`, no shell interpolation) inside a freshly created empty temp directory passed via `-C <tmpDir>` and removed in `finally`, with a strict minimal environment allowlist (`buildMinimalDoubaoEnv` — strips unrelated host/user credentials such as `GH_TOKEN`, `AWS_*`, `OPENAI_*`, `DEEPSEEK_*`, `DS_BOT_*`, `DSH_*`), `--permission-mode ask_always` (in non-interactive `-p` mode, Doubao CLI automatically rejects approval-gated local actions while allowing server-side search), and `--output-format json`.

Extracted runtime archives are recursively validated to reject symlinks or out-of-tree members before atomic swap, and host write-lease ownership (`assertWritable`) is verified right before committing `<bot-home>/connectors/douyin/cli/current`. QR login images are constrained to system temp directories and read bounded bytes from a single `O_NOFOLLOW` file handle.

All untrusted query, creator, and video inputs are validated (rejecting control characters, oversized inputs, and non-Douyin URLs on video/creator URL inputs) and wrapped in XML data tags (`<query>`, `<author>`, `<creator>`, `<video>`) with prompt-injection hardening. Concurrency is capped at 3 parallel runs per host, every tool execution enforces team Bot ownership and per-Bot `offFor` (preserved across disconnect/reconnect), and all active child processes abort cleanly on disconnect or plugin disposal. If a user already configured a custom MCP connector with id `douyin` before upgrading, DS Bot preserves that custom connector rather than shadowing or deleting it.

## Tools and permissions

Only while Douyin is enabled and ready (Doubao CLI installed and signed in), the connector registers three read-only bridged team tools (available to both model Bots and local-agent Bots):

- `douyin_search` — search public Douyin videos, topics, and hashtags with optional creator filter, sort (`relevance` / `latest` / `popular`), time range, and limit (1–30).
- `douyin_get_creator` — look up a public Douyin creator profile (nickname, Douyin ID, bio, followers/likes) and optional recent videos.
- `douyin_get_video` — fetch details, summary, and public comments for a Douyin video URL (`douyin.com`, `v.douyin.com`, `iesdouyin.com`) or numeric video ID.

Per-Bot connector switches (`state.connectors.douyin.offFor`) hide `DOUYIN_TOOL_NAMES`.

## Known limits

- Official `@bytedance/doubao-cli` signed runtime archives currently support macOS ARM64 (`darwin-arm64`), Linux x64 (`linux-x64`), and Windows x64 (`win32-x64`).
- Doubao CLI stores its OS-user sign-in session in system storage (`~/Library/Application Support/doubao_cli`, `%LOCALAPPDATA%\doubao_cli`, or `$XDG_DATA_HOME/doubao_cli`) and does not currently expose a per-process home override; therefore standard Disconnect preserves the OS-user CLI login unless **Switch account** is clicked.
- Results are model-synthesized structured summaries and citations returned by Doubao CLI's backend search rather than raw Douyin private API payloads.
