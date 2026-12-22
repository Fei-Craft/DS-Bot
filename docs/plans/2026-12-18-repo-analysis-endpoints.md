# Repository analysis endpoints (`repo-analysis-*`)

- Date: 2026-12-18
- Related: the sidebar "repository x-ray" plugin, built in another repository

## Why

A sidebar plugin cannot run git and cannot reach the network, so the host reads the
repositories a conversation already works in and answers with the aggregated views:
hotspots, bug magnets, contributor concentration, commit cadence, firefighting ratio, a
drill-down code map, per-file and per-person detail, search, and the tech stack. The
plugin sends a `tag` it received from the host; it never learns a filesystem path.

The analysis code is adapted from repo-xray (MIT, see `NOTICE`). Only the analysis and
the git runner are ported: the upstream server, its cloning, its access tokens, its SSE
stream and its directory scanning are not.

## Decided behavior

### Endpoints

Every route is registered as one domain table in `ds-bot/src/host/channel.js`
(`registerChannelRoutes('repo-analysis', repoAnalysisRoutes(rt))`) and is `readOnly: true`.
Requests are `POST /api/bot` with `{ endpoint, payload }`.

| Endpoint | Payload | Answer |
|---|---|---|
| `repo-analysis-repos` | `{ sessionId }` | `{ gitAvailable, repos: [{ tag, name, head, branch, branches, commits }] }` |
| `repo-analysis-report` | `{ sessionId, tag }` | `buildReport` shape (`algo, identity, bots, head, branch, vitals, hotspots, bugMagnets, highRisk, recentlyAdded, contributors, busFactor, momentum, firefighting, problems, recommendations, activity, codemap, generatedAt`) |
| `repo-analysis-map` | `{ sessionId, tag, focus?, size?, range?, maxBlocks? }` | `mapView` shape; `size` is `files` or `churn`, `range` is `all`, `3`, `6` or `12`, `focus` is a repository-relative directory (empty for the root) |
| `repo-analysis-file` | `{ sessionId, tag, path }` | `fileDetail` shape |
| `repo-analysis-person` | `{ sessionId, tag, name }` | `personDetail` shape without `emails` |
| `repo-analysis-search` | `{ sessionId, tag, q, limit? }` | `search` shape (`{ files, people }`) |
| `repo-analysis-tech` | `{ sessionId, tag }` | `buildTechStack` shape |

Field names, value shapes and machine-readable values follow the upstream modules,
because the plugin is written against them. Every string the plugin renders is English:
the report's problem titles and details, the recommendation notes, the folded code-map
block name (`Other N items`), the root directory label (`(root)`), the `(token)` suffix on
a bot identity that shares a human's name, and the tech-stack categories, item labels and
evidence. Only the regexes that read a repository's own text (the README punctuation and
sentence clipping in `codemap.js`) still match Chinese punctuation.

### Discovery and authorization

- A `tag` is `ra-` plus the first 16 hex digits of a SHA-256 of the repository root. It is
  opaque and stable for a root; it is never a path.
- The roots are the conversation's own authorized roots, exactly as `side-app.js` builds
  them in `allowedRootsOf`: the Session's primary working root first, then its authorized
  extra project folders. An unknown session answers `bot/not-found`; a session with no
  working folder answers `bot/invalid`.
- For each root, the root itself is taken when it holds a `.git` entry, and one level of
  subdirectories is scanned for one. Dot directories and dependency folders
  (`node_modules`, `vendor`, `dist`, `build`, `out`, `target`, `coverage`, `__pycache__`,
  `Pods`, `bower_components`, `third_party`, `3rdparty`) are skipped.
- Every candidate is resolved with `realpath` and re-checked with `within()` against the
  authorized roots, so a symlinked directory cannot widen what a conversation may read.
- The `.git` entry itself is resolved with `realpath` and must stay inside the authorized
  roots, and so must the git dir and the common dir that `git rev-parse --git-dir
  --git-common-dir` reports for the candidate. A symlinked `.git`, a `gitdir:` file or a
  `commondir` that names a directory outside the roots therefore never becomes a repository
  here.
- A candidate directory, its `.git` entry and the git directories git resolves from it must
  also pass the host's own checks: outside DeepSeek Harness and team data (`rt.inData`) and
  not another Bot's private folder (`rt.privateOwnerOf(real, { self: ownerBot, search: true })`),
  the same checks the Side App endpoints make. A shared parent workspace therefore never
  exposes a private Bot's repository or a data directory to a conversation that may not read it.
- A repository without commits is listed with `head: ''` and `commits: 0`, so the panel can
  say so. A repository git refuses to read (another user's directory, for one) is left out.
- A `tag` is resolved again on every call, inside the caller's own roots: a tag from
  another conversation is not a key into a repository this one cannot see.

### Git

- `spawn('git', args)` with an argument array, never a shell, always with
  `--no-optional-locks` so a read never writes a lock or an index file into the user's
  repository.
- Every call also carries `-c log.showSignature=false -c color.ui=false -c
  log.diffMerges=off`, and the two `git log` calls add `--no-show-signature --no-color`. A
  repository's own `.git/config` and the user's global config can therefore neither start
  `gpg.program` nor colour or expand what the analysis parses.
- The runner belongs to the runtime that created the route table: it owns the git processes
  it starts, and `ctx.effect` kills them, with their process groups, when the runtime
  disposes.
- Only these subcommands may run, and the runner refuses anything else before the process
  starts: `rev-parse`, `symbolic-ref`, `for-each-ref`, `log`, `ls-tree`, `cat-file`,
  `rev-list`. There is no `fetch`, `clone`, `remote` or `config`.
- The environment drops the variables that would point git at another repository or inject
  config (`GIT_DIR` and the rest of `git rev-parse --local-env-vars`, the
  `GIT_CONFIG_COUNT` / `GIT_CONFIG_KEY_n` / `GIT_CONFIG_VALUE_n` group via
  `git-config-env.js`, and `GIT_TRACE*`), and sets `GIT_TERMINAL_PROMPT=0`,
  `GIT_ASKPASS=''`, `GIT_NO_LAZY_FETCH=1` and `LC_ALL=C`. Names are compared upper-cased,
  because Windows environment names are case-insensitive, and a name the runner sets is
  dropped from the inherited environment first, so no two spellings of one name reach the
  child. `GIT_CONFIG_GLOBAL` and `GIT_CONFIG_SYSTEM` keep working, to honor `safe.directory`.
  Git overrides disable mailmap files and blobs, and history uses `--no-use-mailmap`.
- The only network-free probe is `git --version`, used once a minute for `gitAvailable`. It
  takes the request signal: an already cancelled request never starts it and a running one is
  killed, and `repo-analysis-repos` checks the signal again after the probe and before any
  answer, so a cancelled request is refused even when no Git is on `PATH`.

### Caps

| What | Cap |
|---|---|
| Commits read by one model | 200 000 (`rev-list --count` first; the streaming pass aborts past it) |
| Paths in one model | 100 000 (the streaming pass aborts past it) |
| File changes in one model | 500,000 (the streaming pass aborts past it) |
| Git output | 32 MiB by default, 64 MiB for streaming history and `ls-tree`, 8 MiB for the fix-commit list |
| Loose objects checked during discovery | 65,536 per object directory, including each alternate |
| Git timeout | 20 s for rev-parse and symbolic-ref, 30 s for listing refs and counts, 60 s for model refs, model counts and `--batch-check`, 120 s for `ls-tree`, the fix-commit list and `--batch`, 180 s for the history pass |
| Blob text read for descriptions and manifests | 512 KiB per blob, 16 MiB per read (planned from the `cat-file --batch-check` sizes), 400 blobs per view |
| Repositories listed | 20, scanning at most 200 subdirectories per root |
| Search | query 200 characters, at most 50 results |

A repository exceeding the loose-object inspection cap is omitted from discovery.
A repository over a model cap is refused with `bot/too-large` and a message that names the cap;
it is never read without bound. Git output past a cap answers `bot/too-large`, a git timeout
answers `bot/timeout`, and a cancelled request answers `bot/aborted`: inside the analysis a
git failure keeps its own code, and the route boundary maps it to the `bot/` code
(`hostError` in `repo-analysis/git.js`). Every git call aborts when the request is aborted,
and a cancelled request stops at once instead of going on to the remaining repositories. A
blob read that reaches its budget is cut off at a whole object: the object list is planned
from the sizes git reports, and an object whose bytes are not all there ends the parse.

### Cache

The built model is kept in memory, keyed by repository root: at most 4 models, each valid
while `HEAD`, Git directory, and shallow boundary are unchanged, for up to 10 minutes. The six read views share it, so only the
first call pays for the history pass.

Every command of a build reads the one commit resolved at its start: `buildModel` pins that
hash and passes it to `rev-list`, to both `log` calls and to `ls-tree`, so a repository that
is being committed to cannot tear one model across two commits. The cache entry is written
with the head the model was built from and the time it finished. Views that open a cold
repository at the same head and shallow boundary share one build; a caller that is cancelled leaves at once, and
the build is stopped only when nobody is left waiting for it. When the last waiter leaves,
the build is stopped and unbound in the same tick, so a request that arrives while its git
processes are still closing starts a fresh build instead of joining a flight whose signal is
already aborted. Directory descriptions are
cached on the model and built once as well.

### Security fence

- Responses carry analysis only. Nothing is written to disk, logged or printed from a
  repository.
- Author email addresses are used inside identity merging only; `repo-analysis-person`
  does not return them, and no other view contains them.
- Git remotes, credentials and absolute paths never leave the host. Error text from git is
  truncated and has any `https://user@`-style prefix stripped.
- `repo-analysis-file` and the map `focus` accept a plain repository-relative path only:
  an absolute path, a drive letter, a `..` segment or a NUL byte is `bot/invalid`, checked
  before any git work.

## Not doing

- No remote repositories: no clone, no fetch, no access tokens, no proxy settings.
- No server, no SSE, no scan of arbitrary directories, no persistence of reports.
- No write path of any kind; there is no endpoint that changes a repository.

## Known limits

- A repository git refuses to read (for example one owned by another user) is left out of
  `repo-analysis-repos` rather than reported as an error.
- `repo-analysis-repos` runs five short git commands per repository (one to prove where its
  git directories are, four to describe it), so a workspace with many repositories takes a
  few seconds to list.
- A linked worktree whose git directory lies outside the authorized roots is not listed; the
  same repository is read when its git directory is inside one of them.
- Directory descriptions and commit subjects come from the repository's own files and
  commits, so they are whatever language that repository uses.
- The upstream `server.mjs` was not ported, so `diffReports` and the raw/merged identity
  switch are not exposed: every view answers in the merged identity mode.

## Changes

- 2026-12-18: review fixes. The `.git` entry, the git dir and the common dir are fenced;
  repository config cannot start a program or change what is parsed; the runner belongs to
  its runtime; the request signal reaches every git call; caps, timeouts and cancellation
  answer their own codes; a blob read is planned inside its budget and never half-read; a
  model is built from one commit, and cold builds are shared.
- 2026-12-18: first version.
