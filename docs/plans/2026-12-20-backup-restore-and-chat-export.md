# Backup, Restore & Chat Export Design Plan

Date: 2026-12-20
Status: Implemented (PR #4332)

## 1. Goals & Architecture

Provide a portable, integrity-verified backup & restore pipeline and multi-format conversation export across both the DS Bot host UI (`Settings → Backup`) and offline CLI (`ds-bot backup`, `ds-bot restore`, `ds-bot export`), aligned with DS Bot's storage manifest and security boundaries.

### Runtime Layering
- All Node-only archive, OOXML, and transcript formatting modules live under `ds-bot/src/host/` (`zip.js`, `docx.js`, `chat-export-format.js`, `backup.js`, `backup-targets.js`, `backup-scheduler.js`, `chat-export.js`), keeping `ds-bot/src/shared/` strictly browser-safe.
- `ds-bot/src/client/backup-page.js` communicates with the host via `/api/backup/*` and `/api/export/*` routes and uses DS Bot semantic CSS tokens (no raw hex values).

## 2. Portable Data & `dsh.dataDirs` Contract

- `STORAGE_MANIFEST` (`ds-bot/src/host/storage-manifest.js`) is the single source of truth for which files under `bot-home` (`<dshHome>/bot`) and `dsh-home` are portable, rebuildable, or local-only.
- `ds-bot/package.json` declares `dsh.dataDirsVersion: 1` and `dsh.dataDirs` aligned with `STORAGE_MANIFEST`:
  - Excludes transient lock/temp files (`state.lock`, `*.tmp`), logs, rebuildable SQLite caches (`usage.sqlite*`, `chat-index.sqlite*`, `learning/memory.sqlite*`), and local credentials (`secrets.json`, `.env`, `api-tokens.json`, browser cookies).
  - Strips machine-bound `workspaceId` from archived `state.json` via `sanitizeStateForBackup()`, and rebinds on restore via `ensureWorkspace()`.

## 3. SQLite WAL-Safe Snapshots & Streaming Zip64 Archives

- Any portable SQLite database with `sqliteSidecars: true` (such as `coordination.sqlite`) is snapshotted using `node:sqlite` `DatabaseSync` `VACUUM INTO '<temp-path>'` before archiving. Raw `-wal` / `-shm` sidecar files are never copied directly.
- `ds-bot/src/host/zip.js` implements streaming file-backed `createZipFile`, `verifyZipFile`, and `readZipFile` with incremental CRC-32 and Zip64 support, avoiding in-memory buffer caps for large archives while still enforcing ZIP-bomb and duplicate-entry guards on extraction.

## 4. Restore Safety, Live vs. Offline Boundaries & Privacy Invariants

- **Live Host vs. Offline Replace**:
  - `mode: 'merge'` is supported on a live host and reloads in-memory state via `rt.reloadStateFromDisk()` (serialized behind `store.js` `adopting`/`writing`, clearing stale queued writes, adopting disk state, and notifying clients).
  - `mode: 'replace'` is offline-only (`liveHost: true` throws `bot/replace-requires-offline`). Offline `replace` also checks `state.lock` to refuse overwriting an active writer.
  - `preserveLocalFilesForReplace` preserves unbacked-up local/protected files (`.env`, `secrets.json`, `api-tokens.json`, `secret-refs/`, `secret-files/`, browser cookies) without swallowing I/O errors or copying live lock files.
  - `copyStagedMerge` records newly created and overwritten files and rolls back on failure.
- **Privacy Merge Invariants**:
  - `mergeStates()` merges `privateArchives` and `deletedBots` alongside `bots`, `rooms`, and `schedules`.
  - Before writing merged state, `assertNoPrivacyOverlaps()` validates that no private Bot or private archive folder overlaps another Bot's folder or private archive (`within()` from `src/host/folders.js`).
- **Encryption Scope**:
  - Backup encryption encrypts `secrets.json` only (AES-256-GCM envelope via `secrets-crypto.js`); conversations and Bot memory are stored unencrypted inside the archive.
  - Enabling `includeSecrets: true` requires a passphrase: manual runs reject when missing; scheduled runs warn and skip `secrets.json`.
  - Restoring an archive containing an encrypted `secrets.json` fails loudly if no passphrase is provided.

## 5. Targets, Scheduler & Security Hardening

- **Targets (`backup-targets.js`)**:
  - Local target validates strict `ds-bot-*.zip` filenames and rejects path traversal.
  - WebDAV and S3 targets apply `AbortSignal.timeout(30_000)` to all HTTP requests and decode XML entities (`decodeXmlEntities`).
  - S3 target uses AWS SigV4 with RFC 3986 encoding, paginates `ListObjectsV2` via `IsTruncated` / `NextContinuationToken`, and disables blind 3xx redirects on signed requests.
- **Scheduler (`backup-scheduler.js`)**:
  - Checks `rt.readOnly()` as a function (returning a reason string or `undefined`) and enforces `teamWriteLease` / `assertWriteLease` on write operations.
  - Restricts `backup-restore` `archivePath` to `config.local.dir` or `<home>/backups` with strict `ds-bot-*.zip` filename validation.
  - Records `lastBackup.status` accurately as `'verified'` or `'unverified'` based on post-write archive verification.

## 6. Conversation Export Contracts

- **Host Export (`src/host/chat-export.js`)**:
  - Direct Bot chats paginate backwards through `rt.chatPage(botId, cursor, false)` using `page.cursor` and normalize `displayItems` (`kind: 'user' | 'bot' | 'post'`, skipping `divider`, `event`, `view`, `closed`, `deliverables`, `relay`).
  - Group chats paginate backwards through `rt.mobileEndpoint('room-chat', { roomId, cursor })` using `page.cursor` and normalize `roomItems` (`kind: 'user' | 'bot'`, skipping `kind: 'event'`).
- **Offline CLI Export (`bin/ds-bot-cli.mjs`)**:
  - Group chats read real ledger books via `bookFile('group-' + roomId)` and `parseBook()` from `src/host/ledger.js`, skipping round events.
  - Bot chats read real DSH session logs under `<dshHome>/sessions/<sessionId>/` (`.v4.jsonl.zstd` or `.jsonl`) using `decompressZstdFrames` / `parseSessionLogBuffer` from `src/host/session-log-repair.js`, failing loudly on single-Bot export if no readable session logs exist.
