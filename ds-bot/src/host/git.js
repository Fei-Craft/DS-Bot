// A read-only view of the Git repository behind a Session's working folder, for a
// side-panel commit tree. Every invocation goes through runGit, which runs only the
// subcommands in READ_ONLY_SUBCOMMANDS and always passes --no-optional-locks, so no
// call can refresh the index, lock a ref or write anything to the repository.
import { execFile } from 'node:child_process'
import { lstat, open, readdir, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, parse, relative, resolve, win32 as win32Path } from 'node:path'
import { promisify } from 'node:util'
import { within } from './folders.js'

const execFileAsync = promisify(execFile)

export const READ_ONLY_SUBCOMMANDS = new Set([
  'rev-parse', 'symbolic-ref', 'log', 'rev-list', 'for-each-ref', 'tag', 'status', 'show',
])

const WEIGHTS = {
  quick: { timeout: 10_000, maxBuffer: 4 * 1024 * 1024 },
  medium: { timeout: 15_000, maxBuffer: 8 * 1024 * 1024 },
  heavy: { timeout: 30_000, maxBuffer: 32 * 1024 * 1024 },
}

const STATUS_ENTRY_MAX = 60
const FILTER_MAX = 120
const LIMIT_DEFAULT = 200
const LIMIT_MAX = 400
const SYMLINK_MAX_HOPS = 40
const SYMREF_MAX_HOPS = 10
const GIT_STORE_MAX_DEPTH = 32
const GIT_STORE_MAX_DIRS = 10_000
const GIT_STORE_MAX_SYMLINKS = 256
const GIT_STORE_MAX_REF_READS = 10_000
const GIT_STORE_SCAN_TIMEOUT_MS = 10_000
const GIT_ALTERNATES_MAX_DEPTH = 8
const GIT_CONFIG_INCLUDE_MAX_DEPTH = 10
const GIT_CONFIG_INCLUDE_MAX_FILES = 64
const GIT_CONFIG_MAX_BYTES = 2 * 1024 * 1024
const GIT_POINTER_MAX_BYTES = 64 * 1024
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null'
const STORE_OUTSIDE = 'That repository keeps its objects outside the working folder'
const GIT_INTERNAL_FILES = ['HEAD', 'config', 'config.worktree', 'commondir', 'gitdir', 'packed-refs', 'index', 'shallow']
// Subdirectories read-only git commands never traverse unconditionally (`modules` is
// ignored via `--ignore-submodules=all`; `hooks` never execute; `worktrees` belong to
// sibling worktrees; `logs` hold reflogs; `lfs` holds LFS object fan-out while
// `filter.lfs.*` is neutralized). Any top-level symlink or symref in `HEAD`, `refs/**`,
// or a requested `ref` targeting these directories is still validated pre-spawn.
const GIT_SKIP_CRAWL_DIRS = new Set(['modules', 'logs', 'hooks', 'worktrees', 'lfs'])
const GIT_NON_REF_FILES = new Set([
  'index', 'config', 'config.worktree', 'description', 'packed-refs',
  'shallow', 'commondir', 'gitdir', 'commit_editmsg', 'merge_msg',
  'squash_msg', 'edit_description', 'auto_merge', 'bisect_log',
])
// Commit/merge prose files whose natural first line may start with `ref:` (e.g. a
// commit subject `ref: update deps`). Skip them during the unconditional top-level
// scan; explicit ref requests or symref chains targeting them still validate them.
const GIT_PROSE_FILES = new Set(['commit_editmsg', 'merge_msg', 'squash_msg', 'edit_description'])
const REF_FORBIDDEN_RE = /[~^:?*[\\]/
const SHA_RE = /^[0-9a-fA-F]{4,64}$/
// Git commit objects cannot contain NUL bytes, so NUL-delimited fields (`%x00` + `log -z`)
// cannot be forged by commit subjects/messages carrying ASCII control chars (0x1e/0x1f).
const LOG_FIELD_COUNT = 7
const LOG_FORMAT = '%H%x00%h%x00%P%x00%an%x00%ae%x00%aI%x00%s'
// %b is the body git itself separates from the subject, so a subject that spans several
// lines cannot come back inside it.
const COMMIT_FORMAT = '%H%x00%h%x00%P%x00%an%x00%ae%x00%aI%x00%cn%x00%ce%x00%cI%x00%s%x00%b'
// for-each-ref has no %x1f atom, so these records are tab/NUL separated; a ref name holds neither.
const BRANCH_FORMAT = '%(refname)\t%(upstream:short)\t%(HEAD)'
const REMOTE_FORMAT = '%(refname)\t%(refname:short)'
const REF_MAP_FORMAT = '%(objectname)%00%(*objectname)%00%(refname)'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const gitUnavailable = () => Object.assign(new Error('Git is not installed or not on PATH'), { code: 'bot/unavailable' })
const normalizeWin32Path = (value) => {
  const slashed = value.replace(/\//g, '\\').toLowerCase()
  if (/^[a-z]:\\+$/.test(slashed)) return `${slashed.slice(0, 2)}\\`
  return slashed.replace(/\\+$/, '')
}
const foldKey = (path, platform = process.platform) => (
  platform === 'win32' ? normalizeWin32Path(path) : path
)

export const withinRoot = (inner, outer, platform = process.platform) => {
  if (platform === 'win32') {
    const a = normalizeWin32Path(inner)
    const b = normalizeWin32Path(outer)
    if (b === '') return false
    return a === b || a.startsWith(b.endsWith('\\') ? b : `${b}\\`)
  }
  if (platform === process.platform) return within(inner, outer)
  return inner === outer || inner.startsWith(outer.endsWith('/') ? outer : `${outer}/`)
}

// Matches workspace-panel.js: reject Windows device namespaces unconditionally and guard
// UNC paths before `realpath` so outbound SMB probing cannot happen outside allowed roots.
const isWindowsDeviceNamespace = (value, platform = process.platform) => typeof value === 'string' && (
  /^[\\/]{2,}[?.](?:[\\/]|$)/.test(value)
  || /^\\\?\?(?:[\\/]|$)/.test(value)
  || (platform === 'win32' && /^[\\/]\?\?(?:[\\/]|$)/.test(value))
)

const isUncLike = (value, platform = process.platform) => typeof value === 'string' && (
  platform === 'win32' ? /^[\\/]{2}/.test(value) : value.startsWith('\\\\')
)

// When simulating `platform: 'win32'` on a POSIX host (tests), keep native POSIX
// separators for host-filesystem paths like `/tmp/...` while still applying win32
// path mechanics to real Windows hosts and Windows-formatted inputs (drive letters / `\`).
const useWin32FsPath = (platform, ...values) => platform === 'win32' && (
  process.platform === 'win32'
  || values.some(v => typeof v === 'string' && (/^[a-z]:/i.test(v) || v.includes('\\')))
)

const resolvePathFor = (base, target, platform = process.platform) => (
  useWin32FsPath(platform, base, target) ? win32Path.resolve(base, target) : resolve(base, target)
)

const dirnameFor = (target, platform = process.platform) => (
  useWin32FsPath(platform, target) ? win32Path.dirname(target) : dirname(target)
)

const joinFor = (base, segment, platform = process.platform) => (
  useWin32FsPath(platform, base, segment) ? win32Path.join(base, segment) : join(base, segment)
)

const parseRootFor = (target, platform = process.platform) => (
  useWin32FsPath(platform, target) ? win32Path.parse(target).root : parse(target).root
)

const splitRelativeSegments = (anchor, target, platform = process.platform) => {
  const win32Fs = useWin32FsPath(platform, anchor, target)
  const rel = win32Fs ? win32Path.relative(anchor, target) : relative(anchor, target)
  if (rel === '') return []
  return rel.split(win32Fs ? /[\\/]+/ : /\/+/).filter(Boolean)
}

const deepestContainingRoot = (target, roots, platform = process.platform) => {
  let best
  for (const root of roots) {
    if (!withinRoot(target, root, platform)) continue
    if (best === undefined || root.length > best.length) best = root
  }
  return best
}

// Collapses nested authorized roots (e.g. `['/ws/monorepo/sub', '/ws/monorepo']`) to
// their outermost maximal ancestors so upward `.git` lookup never stops inside an
// authorized parent root.
const maximalRootsOf = (roots, platform = process.platform) => {
  const maximal = []
  for (let index = 0; index < roots.length; index += 1) {
    const candidate = roots[index]
    const coveredByOuter = roots.some((other, otherIndex) => (
      otherIndex !== index
      && foldKey(other, platform) !== foldKey(candidate, platform)
      && withinRoot(candidate, other, platform)
    ))
    if (!coveredByOuter) maximal.push(candidate)
  }
  return maximal
}

// Windows answers a stat on an unreachable UNC share with `UNKNOWN` (errno -4094)
// instead of ENOENT/ENOTDIR. Inside an authorized root that is still a missing entry:
// the fence already proved where the path points, so the answer is "no such folder",
// not "outside the allowed working folders".
const isMissingEntryError = (error, platform = process.platform) => error?.code === 'ENOENT'
  || error?.code === 'ENOTDIR'
  || (platform === 'win32' && (error?.code === 'UNKNOWN' || error?.errno === -4094))

const isAbortError = (error, signal) => signal?.aborted === true
  || error?.name === 'AbortError'
  || error?.code === 'ABORT_ERR'

const assertSafeCandidateBeforeRealpath = (candidate, roots, platform, outside) => {
  if (typeof candidate !== 'string' || candidate.includes('\0')) throw refused(outside)
  if (isWindowsDeviceNamespace(candidate, platform)) throw refused(outside)
  if (isUncLike(candidate, platform)) {
    const normalized = win32Path.resolve(candidate)
    if (!roots.some(root => withinRoot(normalized, root, 'win32'))) throw refused(outside)
  }
}

// Only these Git variables may reach the child: the host's own pointers at the global and
// system config, and the overrides this runner explicitly sets. The rest of the GIT_* family
// can point git at another directory, another object store or another program (GIT_DIR,
// GIT_WORK_TREE, GIT_OBJECT_DIRECTORY, GIT_EXTERNAL_DIFF, ...), which would defeat the
// folder fence, and the half-injected GIT_CONFIG_* group makes git exit 128 (see
// git-config-env.js). Host secrets and harness variables are stripped to match
// workspace-panel.js.
const GIT_ENV_ALLOWLIST = new Set(['GIT_CONFIG_GLOBAL', 'GIT_CONFIG_SYSTEM'])
const SENSITIVE_ENV_RE = /KEY|PASSWORD|SECRET|TOKEN/i
const STRIPPED_ENV_RE = /^(DS_BOT_|DSBOT_|DSH_|ELECTRON_RUN_AS_NODE$|ACP_BACKEND$|DEEPSEEK_|ANTIGRAVITY_|AGY_)/i

// Static overrides passed to every git invocation so repository-local config cannot
// execute hooks/programs, recurse into submodules, verify signatures or mangle paths.
const SAFE_GIT_ARGS = [
  '--no-pager',
  '--no-optional-locks',
  '-c', 'column.ui=never',
  '-c', 'column.tag=never',
  '-c', 'core.fsmonitor=false',
  '-c', 'core.quotepath=false',
  '-c', 'core.attributesFile=',
  '-c', 'core.excludesFile=',
  '-c', 'core.pager=cat',
  '-c', 'core.sshCommand=false',
  '-c', 'core.askPass=',
  '-c', 'core.alternateRefsCommand=',
  '-c', 'credential.helper=',
  '-c', 'diff.external=',
  '-c', `diff.orderFile=${NULL_DEVICE}`,
  '-c', 'diff.submodule=short',
  '-c', 'log.mailmap=false',
  '-c', 'mailmap.file=',
  '-c', 'log.showSignature=false',
  '-c', 'gpg.program=false',
  '-c', 'gpg.openpgp.program=false',
  '-c', 'gpg.x509.program=false',
  '-c', 'gpg.ssh.program=false',
  '-c', 'submodule.recurse=false',
  '-c', 'status.branch=false',
  '-c', 'status.submoduleSummary=false',
  '-c', 'safe.bareRepository=explicit',
  '-c', 'gc.auto=0',
  '-c', 'protocol.http.allow=never',
  '-c', 'protocol.https.allow=never',
  '-c', 'protocol.git.allow=never',
]

// Dynamic config keys (local, worktree, or included) that can invoke external commands
// during status/log/show. Matched via `git config --includes -z --name-only --get-regexp`.
const EXEC_CONFIG_RE = '^(filter\\..*\\.(clean|smudge|process|required)|diff\\..*\\.(textconv|command|cachetextconv)|gpg\\..*\\.program|credential\\..*\\.helper|pager\\..*)$'

const overrideValueFor = (key) => {
  const lower = key.toLowerCase()
  if (
    lower.endsWith('.required')
    || lower.endsWith('.cachetextconv')
    || lower.startsWith('pager.')
    || (lower.startsWith('gpg.') && lower.endsWith('.program'))
  ) return 'false'
  return ''
}

export const gitEnv = (configOverrides = [], { ceilingDirs = [] } = {}) => {
  const env = {}
  for (const [key, value] of Object.entries(process.env)) {
    if (typeof value !== 'string') continue
    if (SENSITIVE_ENV_RE.test(key) || STRIPPED_ENV_RE.test(key)) continue
    if (/^GIT_/i.test(key) && !GIT_ENV_ALLOWLIST.has(key.toUpperCase())) continue
    env[key] = value
  }
  env.GIT_TERMINAL_PROMPT = '0'
  env.GIT_NO_LAZY_FETCH = '1'
  // Force English git diagnostics for structured error classification while keeping
  // `LC_CTYPE` intact for UTF-8 paths, subjects, and ref names.
  if (env.LC_ALL !== undefined) {
    if (env.LC_CTYPE === undefined) env.LC_CTYPE = env.LC_ALL
    delete env.LC_ALL
  }
  env.LC_MESSAGES = 'C'
  env.LANGUAGE = 'C'
  if (ceilingDirs.length > 0) env.GIT_CEILING_DIRECTORIES = ceilingDirs.join(delimiter)
  if (configOverrides.length > 0) {
    env.GIT_CONFIG_COUNT = String(configOverrides.length)
    for (let index = 0; index < configOverrides.length; index += 1) {
      env[`GIT_CONFIG_KEY_${index}`] = configOverrides[index].key
      env[`GIT_CONFIG_VALUE_${index}`] = configOverrides[index].value
    }
  }
  return env
}

const repoArgs = ({ gitDir, workTree }) => [
  `--git-dir=${gitDir}`,
  ...(workTree === undefined ? [] : [`--work-tree=${workTree}`]),
]

const repoEnv = (configOverrides, { commonDir }) => ({
  ...gitEnv(configOverrides),
  ...(commonDir === undefined ? {} : { GIT_COMMON_DIR: commonDir }),
})

const neutralizedConfigOverrides = async (dir, options) => {
  const { signal } = options
  signal?.throwIfAborted?.()
  const { timeout, maxBuffer } = WEIGHTS.quick
  try {
    const { stdout } = await execFileAsync('git', [
      ...SAFE_GIT_ARGS,
      '-C', dir,
      ...repoArgs(options),
      'config', '--includes', '-z', '--name-only', '--get-regexp', EXEC_CONFIG_RE,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer,
      env: repoEnv([], options),
      ...(signal ? { signal } : {}),
    })
    const overrides = new Map()
    for (const rawKey of stdout.split('\0')) {
      if (rawKey === '') continue
      if (/[\r\n\0]/.test(rawKey)) throw refused('That repository contains an unsafe Git config key')
      overrides.set(rawKey, overrideValueFor(rawKey))
    }
    return [...overrides].map(([key, value]) => ({ key, value }))
  } catch (error) {
    if (isAbortError(error, signal)) {
      signal?.throwIfAborted?.()
      throw error
    }
    if (error?.code === 'bot/refused') throw error
    if (error?.code === 'ENOENT') throw gitUnavailable()
    // `git config --get-regexp` exits 1 with empty stderr when no keys match.
    if (error?.code === 1 && error?.killed !== true && String(error?.stderr ?? '') === '') return []
    const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'
    throw Object.assign(new Error(`git config ${timedOut ? 'timed out' : 'failed'}`), {
      code: 'bot/refused',
      gitTimedOut: timedOut,
    })
  }
}

const runGit = async (dir, subcommand, args, weight, options) => {
  const { configOverrides = [], signal } = options
  if (!READ_ONLY_SUBCOMMANDS.has(subcommand)) throw refused(`git ${subcommand} is not a read-only command`)
  signal?.throwIfAborted?.()
  const { timeout, maxBuffer } = WEIGHTS[weight]
  const cliOverrides = []
  for (const { key, value } of configOverrides) {
    // `-c` splits on the first `=`, so keys whose subsection contains `=` rely on
    // GIT_CONFIG_COUNT/KEY/VALUE in gitEnv() rather than `-c`.
    if (!key.includes('=')) cliOverrides.push('-c', `${key}=${value}`)
  }
  try {
    const { stdout } = await execFileAsync('git', [
      ...SAFE_GIT_ARGS,
      ...cliOverrides,
      '-C', dir, ...repoArgs(options), subcommand, ...args,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer,
      env: repoEnv(configOverrides, options),
      ...(signal ? { signal } : {}),
    })
    return stdout
  } catch (error) {
    if (isAbortError(error, signal)) {
      signal?.throwIfAborted?.()
      throw error
    }
    if (error?.code === 'ENOENT') throw gitUnavailable()
    // stderr can name paths outside the allowed roots and remotes that carry credentials.
    const stderr = String(error?.stderr ?? '')
    const exitCode = typeof error?.code === 'number' ? error.code : undefined
    const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'
    throw Object.assign(new Error(`git ${subcommand} ${timedOut ? 'timed out' : 'failed'}`), {
      code: 'bot/refused',
      gitTimedOut: timedOut,
      gitExitCode: exitCode,
      gitStderrEmpty: stderr.trim() === '',
      gitNotRepo: /not a git repository/i.test(stderr),
      gitNotCommit: exitCode === 1 && /expected commit type/i.test(stderr),
      gitUnbornCandidate: /does not have any commits yet|bad revision/i.test(stderr),
    })
  }
}

// A quiet lookup that legitimately found nothing (unborn HEAD, detached HEAD, or an
// unknown/non-commit SHA): Git exits 1 with empty stderr (or reports a non-commit type).
// Real repository, permission, or safe.directory failures (exit 128 or non-empty stderr)
// propagate as `bot/refused`.
const tryGit = async (dir, subcommand, args, weight, options, { allowNonCommit = false } = {}) => {
  try {
    return await runGit(dir, subcommand, args, weight, options)
  } catch (error) {
    if (
      error?.code === 'bot/refused'
      && error.gitTimedOut !== true
      && !isAbortError(error, options?.signal)
      && (
        (error.gitExitCode === 1 && error.gitStderrEmpty === true)
        || (allowNonCommit && error.gitNotCommit === true)
      )
    ) return undefined
    throw error
  }
}

// Run parallel git calls with a shared AbortController linked to the caller's signal so
// any sibling failure immediately cancels the remaining git subprocesses.
const runParallel = async (signal, task) => {
  signal?.throwIfAborted?.()
  const controller = new AbortController()
  const forwardAbort = () => controller.abort(signal.reason)
  if (signal) {
    if (signal.aborted) controller.abort(signal.reason)
    else signal.addEventListener('abort', forwardAbort, { once: true })
  }
  try {
    return await task(controller.signal)
  } catch (error) {
    if (!controller.signal.aborted) controller.abort(error)
    throw error
  } finally {
    signal?.removeEventListener('abort', forwardAbort)
  }
}

const stripLineEndings = text => text.replace(/(?:\r?\n)+$/, '')

// A repository whose branch has no commit yet makes `git log` exit 128 when asked for
// `--all`, `HEAD`, or the unborn symbolic branch name; that is an empty history, not a
// failure. An explicit unknown/misspelled ref or any other failure stays a failure.
const logText = async (root, args, ref, options) => {
  try {
    return await runGit(root, 'log', args, 'medium', options)
  } catch (error) {
    if (
      error?.code !== 'bot/refused'
      || error.gitTimedOut === true
      || error.gitUnbornCandidate !== true
      || isAbortError(error, options?.signal)
    ) throw error
    const head = await tryGit(root, 'rev-parse', ['--verify', '--quiet', 'HEAD'], 'quick', options)
    if (stripLineEndings(head ?? '') !== '') throw error
    if (ref === undefined || ref === 'HEAD') return ''
    const unbornBranch = stripLineEndings((await tryGit(root, 'symbolic-ref', ['--quiet', '--short', 'HEAD'], 'quick', options)) ?? '')
    if (unbornBranch !== '' && (ref === unbornBranch || ref === `refs/heads/${unbornBranch}`)) return ''
    throw error
  }
}

const realPathOf = async (rt, path, platform = process.platform) => {
  for (const resolveReal of [rt.realBeyond, rt.real]) {
    try {
      const found = await resolveReal?.call(rt, path)
      if (typeof found === 'string' && found !== '') return found
    } catch { /* the next resolver, then the path as written */ }
  }
  return useWin32FsPath(platform, path) ? win32Path.resolve(path) : resolve(path)
}

const canonicalDir = async (rt, folder, platform = process.platform) => {
  if (typeof folder !== 'string' || folder === '') return undefined
  return await realPathOf(rt, folder, platform)
}

// The Bot whose folder this request may read. Group chats have no single owner, so a
// private Bot's folder stays closed there (workspace-panel's verifiedSelfFor).
const selfOf = (rt, sessionId) => {
  if (typeof sessionId !== 'string' || sessionId === '') return undefined
  if (rt.roomOf?.(sessionId) !== undefined) return undefined
  const owner = rt.groupOwners?.get(sessionId) ?? rt.taskOwners?.get(sessionId) ?? rt.pastOwners?.get(sessionId)
  if (owner?.roomId !== undefined) return undefined
  return owner?.botId ?? rt.selfOf?.(sessionId) ?? rt.botOf?.(sessionId)?.id
}

const extractObservedCwd = (observation) => {
  const values = observation?.projections?.values
  if (values !== null && typeof values === 'object' && Object.hasOwn(values, 'workingDirectory')) {
    if (typeof values.workingDirectory === 'string' && values.workingDirectory !== '') {
      return values.workingDirectory
    }
  }
  if (typeof observation?.header?.cwd === 'string' && observation.header.cwd !== '') {
    return observation.header.cwd
  }
  return undefined
}

const passiveSessionCwd = async (rt, sessionId, signal) => {
  const ctx = rt?.ctx
  // Resolve the saved workingDirectory projection cold before falling back to
  // creation-time header.cwd, mirroring `session-pool.js`'s `readSessionFolder`
  // without falling back to the team workspace when no directory is recorded.
  if (typeof rt?.observeSession === 'function') {
    try {
      const observed = await rt.observeSession(sessionId, extractObservedCwd, { projectionMode: 'all' })
      if (typeof observed === 'string' && observed !== '') return observed
    } catch { /* fall through */ }
  } else {
    const query = ctx?.get?.('sessionQuery') ?? ctx?.sessionQuery
    if (typeof query?.observeSession === 'function') {
      let observation
      try {
        observation = await query.observeSession(sessionId, { projectionMode: 'all' })
        const observed = extractObservedCwd(observation)
        if (typeof observed === 'string' && observed !== '') return observed
      } catch { /* fall through */ } finally {
        try { observation?.[Symbol.dispose]?.() } catch {}
      }
    }
  }
  if (typeof rt?.inspectSession === 'function') {
    try {
      const inspected = await rt.inspectSession(sessionId, (session) => {
        const projected = ctx?.get?.('workingDirectory')?.get?.(session)
        if (typeof projected === 'string' && projected !== '') return projected
        if (typeof session?.header?.cwd === 'string' && session.header.cwd !== '') return session.header.cwd
        if (typeof session?.cwd === 'string' && session.cwd !== '') return session.cwd
        return undefined
      }, signal)
      if (inspected?.ok && typeof inspected.value === 'string' && inspected.value !== '') {
        return inspected.value
      }
    } catch { /* fall through */ }
  }
  if (typeof ctx?.sessionController?.list === 'function') {
    try {
      const listed = await ctx.sessionController.list({}, signal)
      const items = Array.isArray(listed?.items) ? listed.items : (Array.isArray(listed) ? listed : [])
      for (const item of items) {
        const id = item?.sessionId ?? item?.id
        if (id === sessionId && typeof item?.cwd === 'string' && item.cwd !== '') {
          return item.cwd
        }
      }
    } catch { /* fall back to persistence list */ }
  }
  const persistence = ctx?.get?.('sessionPersistence')
  if (typeof persistence?.list === 'function') {
    try {
      const snaps = await persistence.list({ signal })
      for (const snap of snaps ?? []) {
        if (snap?.header?.id === sessionId && typeof snap?.header?.cwd === 'string' && snap.header.cwd !== '') {
          return snap.header.cwd
        }
      }
    } catch { /* ignore */ }
  }
  return undefined
}

// Every folder this request may read from: the Session's working root first, then its
// extra project folders. The host's own resolver answers this without waking a cold
// agent, and it understands group chats, parts and live Classic sessions.
const rootsOf = async (rt, sessionId, signal, platform = process.platform) => {
  if (typeof rt.resolveWorkspaceRoots !== 'function') throw refused('This build cannot resolve a working folder')
  // An id no Session, Bot, room, Classic Agent or task owns is not a Session: the host's
  // resolver would quietly answer with the team folder for it.
  const hasDirectScope = sessionId === undefined || sessionId === ''
    || rt.selfOf?.(sessionId) !== undefined
    || rt.botOf?.(sessionId) !== undefined
    || rt.roomOf?.(sessionId) !== undefined
    || rt.ctx?.sessions?.get?.(sessionId) !== undefined
    || rt.groupOwners?.has?.(sessionId) === true
    || rt.taskOwners?.has?.(sessionId) === true
    || rt.pastOwners?.has?.(sessionId) === true
  if (!hasDirectScope) {
    if (rt.agentOf?.(sessionId) === undefined) throw notFound('Unknown session')
    // A persisted Classic Agent session that is not loaded in `ctx.sessions` would fall
    // back to the team workspace in `rt.resolveWorkspaceRoots`; recover its own cwd
    // passively instead (mirroring `session-controls.js`).
    const liveAgent = rt.ctx?.get?.('agents')?.get?.(sessionId)
    const liveSession = liveAgent?.session
    let raw = liveSession !== undefined
      ? (rt.sessionFolder?.(liveSession) ?? (typeof liveSession.cwd === 'string' ? liveSession.cwd : undefined))
      : undefined
    if (typeof raw !== 'string' || raw === '') {
      raw = await passiveSessionCwd(rt, sessionId, signal)
    }
    const dir = await canonicalDir(rt, raw, platform)
    if (dir === undefined) throw notFound('Workspace folder does not exist')
    return { primary: dir, roots: [dir], self: undefined }
  }
  const entries = await rt.resolveWorkspaceRoots(sessionId, { allowMissingPrimary: true })
  const roots = []
  const seen = new Set()
  let primary = null
  for (const entry of entries ?? []) {
    const dir = await canonicalDir(rt, entry?.path, platform)
    if (dir === undefined) continue
    if (entry?.primary === true && primary === null) primary = dir
    if (seen.has(foldKey(dir, platform))) continue
    seen.add(foldKey(dir, platform))
    roots.push(dir)
  }
  return { primary, roots, self: selfOf(rt, sessionId) }
}

const realBeyondForFence = async (rt, dir, platform) => {
  const realFn = typeof rt.realBeyond === 'function'
    ? path => rt.realBeyond(path)
    : typeof rt.real === 'function'
      ? path => rt.real(path)
      : undefined
  if (realFn !== undefined) {
    try {
      const resolved = await realFn(dir)
      if (typeof resolved === 'string' && resolved !== '') return resolved
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') throw err
    }
  }
  const rest = []
  for (let at = resolvePathFor(dir, '.', platform); ; ) {
    const found = await realpath(at).catch(() => undefined)
    if (found !== undefined) return rest.reduce((acc, seg) => joinFor(acc, seg, platform), found)
    const parent = dirnameFor(at, platform)
    if (parent === at) return resolvePathFor(dir, '.', platform)
    const base = useWin32FsPath(platform, at) ? win32Path.basename(at) : basename(at)
    rest.unshift(base)
    at = parent
  }
}

// Rejects any repository root that equals or encloses a protected Harness/team data root
// (e.g. a dotfiles repo at `~` containing `~/.dsh` or `~/.ds-bot`). Paths strictly inside
// protected data are checked first by `rt.isProtectedData` / `rt.inData`, which handles
// both registered and unregistered default team-workspace exemptions on the read path.
const enclosesProtectedData = async (rt, target, platform = process.platform, env = process.env) => {
  const rawDirs = [
    rt.dshHome,
    rt.home,
    env?.DS_BOT_USER_DSH_HOME?.trim(),
    env?.DS_BOT_APP_USER_DATA?.trim(),
    env?.DS_BOT_SHELL_DATA?.trim(),
  ].filter(Boolean)
  const home = homedir()
  if (typeof home === 'string' && home !== '') {
    rawDirs.push(joinFor(home, '.dsh', platform), joinFor(home, '.ds-bot', platform))
  }
  for (const dir of rawDirs) {
    const resolvedDir = resolvePathFor(dir, '.', platform)
    if (withinRoot(resolvedDir, target, platform)) return true
    const realDir = await realBeyondForFence(rt, dir, platform)
    if (typeof realDir === 'string' && realDir !== '' && withinRoot(realDir, target, platform)) return true
  }
  return false
}

// One fence for every path a read touches: inside an authorised root, out of the host's
// own data, and not a private Bot's folder. Recursive repository roots additionally pass
// `{ search: true }` to `privateOwnerOf` and reject ancestors enclosing protected data
// because native `git status` / `git log` walk every subdirectory without per-entry JS filtering.
const assertReadable = async (rt, roots, self, target, outside, platform = process.platform, { recursive = false, env = process.env } = {}) => {
  if (typeof target !== 'string' || target === '') throw refused(outside)
  if (!roots.some(root => withinRoot(target, root, platform))) throw refused(outside)
  const protectedData = typeof rt.isProtectedData === 'function'
    ? await rt.isProtectedData(target)
    : await rt.inData?.(target)
  if (protectedData === true) throw refused('That path is inside DeepSeek Harness or team data, which cannot be read here')
  if (recursive && await enclosesProtectedData(rt, target, platform, env)) {
    throw refused('That path holds DeepSeek Harness or team data, which cannot be read here')
  }
  if (typeof rt.privateOwnerOf === 'function' && await rt.privateOwnerOf(target, recursive ? { self, search: true } : { self }) !== undefined) {
    throw refused('That path belongs to a private Bot and cannot be read here')
  }
}

const resolveInRoot = async (rt, root, self, raw, platform = process.platform) => {
  const input = typeof raw === 'string' ? raw : String(raw ?? '')
  if (input === '') throw invalid('No folder named')
  if (input.includes('\0')) throw invalid('Invalid folder path')
  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z]:[\\/]/i.test(input)) throw invalid('Give a workspace folder path, not a URL')
  const outside = 'That path leaves the working folder'
  if (isWindowsDeviceNamespace(input, platform)) throw refused(outside)
  let candidate
  if (isUncLike(input, platform)) {
    candidate = win32Path.resolve(root, input)
    if (!withinRoot(candidate, root, 'win32')) throw refused(outside)
  } else {
    candidate = resolvePathFor(root, input, platform)
    if (platform === 'win32' && !withinRoot(candidate, root, 'win32')) throw refused(outside)
  }
  const checked = await assertEntryReadable(rt, [root], self, candidate, outside, {
    requireInsideEvenIfMissing: true,
    platform,
  })
  return checked?.real ?? candidate
}

const isAbsoluteInput = (input, platform) => (
  isWindowsDeviceNamespace(input, platform)
  || isUncLike(input, platform)
  || (platform === 'win32' ? win32Path.isAbsolute(input) : isAbsolute(input))
)

const resolveInAllowedRoots = async (rt, primary, roots, self, raw, platform = process.platform) => {
  const input = typeof raw === 'string' ? raw : String(raw ?? '')
  if (input === '') throw invalid('No folder named')
  // Resolve relative paths strictly against the primary root, matching
  // `workspace-panel.js`'s `resolveSelectedRoot`, so extra roots never mask `bot/refused`
  // or silently accept relative lookups when the primary folder is missing.
  if (!isAbsoluteInput(input, platform)) {
    if (primary === null) throw notFound('Workspace folder does not exist')
    return await resolveInRoot(rt, primary, self, input, platform)
  }
  const outside = 'That path is outside the allowed working folders'
  if (input.includes('\0')) throw invalid('Invalid folder path')
  if (isWindowsDeviceNamespace(input, platform)) throw refused(outside)
  const base = primary ?? roots[0]
  const candidate = isUncLike(input, platform)
    ? win32Path.resolve(base, input)
    : resolvePathFor(base, input, platform)
  if ((platform === 'win32' || isUncLike(input, platform)) && !roots.some(root => withinRoot(candidate, root, platform))) {
    throw refused(outside)
  }
  const checked = await assertEntryReadable(rt, roots, self, candidate, outside, {
    requireInsideEvenIfMissing: true,
    platform,
  })
  return checked?.real ?? candidate
}

// Git parses quoted lines in `objects/info/alternates` using C-style escapes
// (quote.c `unquote_c_style`), including 3-digit octal UTF-8 byte sequences.
// Any malformed quoted line or NUL byte fails closed.
const parseAlternateEntry = (line) => {
  if (!line.startsWith('"')) {
    if (line.includes('\0')) throw refused(STORE_OUTSIDE)
    return line
  }
  const bytes = []
  let index = 1
  let closed = false
  while (index < line.length) {
    const cp = line.codePointAt(index)
    const ch = String.fromCodePoint(cp)
    if (ch === '"') {
      closed = true
      index += 1
      break
    }
    if (ch === '\\') {
      index += 1
      if (index >= line.length) throw refused(STORE_OUTSIDE)
      const esc = line[index]
      if (esc >= '0' && esc <= '7') {
        const oct = line.slice(index, index + 3)
        if (!/^[0-7]{3}$/.test(oct)) throw refused(STORE_OUTSIDE)
        const byte = Number.parseInt(oct, 8)
        if (byte === 0 || byte > 255) throw refused(STORE_OUTSIDE)
        bytes.push(byte)
        index += 3
        continue
      }
      const simple = {
        a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '\\': 0x5c, '"': 0x22,
      }[esc]
      if (simple === undefined) throw refused(STORE_OUTSIDE)
      bytes.push(simple)
      index += 1
      continue
    }
    if (ch === '\0') throw refused(STORE_OUTSIDE)
    for (const byte of Buffer.from(ch, 'utf8')) bytes.push(byte)
    index += cp > 0xffff ? 2 : 1
  }
  if (!closed || index !== line.length) throw refused(STORE_OUTSIDE)
  const decoded = Buffer.from(bytes).toString('utf8')
  if (decoded === '' || decoded.includes('\0')) throw refused(STORE_OUTSIDE)
  return decoded
}

const readBoundedText = async (filePath, maxBytes, outside = STORE_OUTSIDE) => {
  let info
  try {
    info = await stat(filePath)
  } catch {
    throw refused(outside)
  }
  if (!info.isFile() || info.size > maxBytes) throw refused(outside)
  try {
    return await readFile(filePath, 'utf8')
  } catch {
    throw refused(outside)
  }
}

const readFilePrefix = async (filePath, maxBytes, outside = STORE_OUTSIDE) => {
  let handle
  try {
    handle = await open(filePath, 'r')
    const buf = Buffer.allocUnsafe(maxBytes)
    const { bytesRead } = await handle.read(buf, 0, maxBytes, 0)
    return buf.subarray(0, bytesRead).toString('utf8')
  } catch {
    throw refused(outside)
  } finally {
    await handle?.close().catch(() => {})
  }
}

const assertEntryReadable = async (rt, roots, self, candidate, outside = STORE_OUTSIDE, {
  requireInsideEvenIfMissing = false,
  platform = process.platform,
} = {}) => {
  let currentTarget = candidate
  let hops = 0
  for (;;) {
    assertSafeCandidateBeforeRealpath(currentTarget, roots, platform, outside)
    const anchor = deepestContainingRoot(currentTarget, roots, platform)
    const walkBase = anchor ?? parseRootFor(currentTarget, platform)
    if (walkBase === '') throw refused(outside)
    const segments = splitRelativeSegments(walkBase, currentTarget, platform)

    // Walk every path segment with `lstat` BEFORE calling `realPathOf` (`realpath`) so
    // multi-hop symlinks and intermediate symlinked directories can never trigger
    // `realpath` onto a Windows UNC share or device namespace.
    let cur = walkBase
    let redirected = false
    let finalInfo = null

    if (segments.length === 0) {
      try {
        finalInfo = await lstat(cur)
      } catch (error) {
        if (isMissingEntryError(error, platform)) {
          if (hops > 0 || requireInsideEvenIfMissing || anchor === undefined) {
            await assertReadable(rt, roots, self, cur, outside, platform)
          }
          return hops > 0 ? { real: cur, isDir: false, isFile: false, size: 0 } : null
        }
        throw refused(outside)
      }
      if (finalInfo.isSymbolicLink()) {
        hops += 1
        if (hops > SYMLINK_MAX_HOPS) throw refused(outside)
        let linkTarget
        try {
          linkTarget = await readlink(cur)
        } catch {
          throw refused(outside)
        }
        if (isWindowsDeviceNamespace(linkTarget, platform)) throw refused(outside)
        const parentDir = dirnameFor(cur, platform)
        if (isUncLike(linkTarget, platform)) {
          const uncNext = win32Path.resolve(parentDir, linkTarget)
          if (!roots.some(root => withinRoot(uncNext, root, 'win32'))) throw refused(outside)
          currentTarget = uncNext
        } else {
          currentTarget = resolvePathFor(parentDir, linkTarget, platform)
        }
        continue
      }
    } else {
      for (let index = 0; index < segments.length; index += 1) {
        const next = joinFor(cur, segments[index], platform)
        let info
        try {
          info = await lstat(next)
        } catch (error) {
          if (isMissingEntryError(error, platform)) {
            const remaining = segments.slice(index + 1)
            const missingTarget = remaining.length === 0
              ? next
              : joinFor(next, remaining.join(useWin32FsPath(platform, next) ? '\\' : '/'), platform)
            if (hops > 0 || requireInsideEvenIfMissing || anchor === undefined) {
              await assertReadable(rt, roots, self, missingTarget, outside, platform)
            }
            return hops > 0 ? { real: missingTarget, isDir: false, isFile: false, size: 0 } : null
          }
          throw refused(outside)
        }
        if (info.isSymbolicLink()) {
          hops += 1
          if (hops > SYMLINK_MAX_HOPS) throw refused(outside)
          let linkTarget
          try {
            linkTarget = await readlink(next)
          } catch {
            throw refused(outside)
          }
          if (isWindowsDeviceNamespace(linkTarget, platform)) throw refused(outside)
          let resolvedLink
          if (isUncLike(linkTarget, platform)) {
            resolvedLink = win32Path.resolve(cur, linkTarget)
            if (!roots.some(root => withinRoot(resolvedLink, root, 'win32'))) throw refused(outside)
          } else {
            resolvedLink = resolvePathFor(cur, linkTarget, platform)
          }
          const remaining = segments.slice(index + 1)
          const tail = remaining.join(useWin32FsPath(platform, resolvedLink) ? '\\' : '/')
          currentTarget = remaining.length === 0
            ? resolvedLink
            : (isUncLike(resolvedLink, platform)
              ? win32Path.resolve(resolvedLink, tail)
              : resolvePathFor(resolvedLink, tail, platform))
          redirected = true
          break
        }
        cur = next
        finalInfo = info
      }
      if (redirected) continue
    }

    // Every component from `walkBase` to `cur` is verified not to be a symlink.
    if (!roots.some(root => withinRoot(cur, root, platform))) throw refused(outside)
    const real = await realPathOf(rt, cur, platform)
    await assertReadable(rt, roots, self, real, outside, platform)
    return {
      real,
      isDir: finalInfo?.isDirectory() === true,
      isFile: finalInfo?.isFile() === true,
      size: finalInfo?.size ?? 0,
    }
  }
}

// Strict parser for repository-local Git config files (`config`, `config.worktree`, and
// included files) matching Git's `config.c` rules: `#`/`;` comments, `\<newline>` line
// continuations, inline `[section] key = value`, quoted/unquoted concatenation, and
// `\\`/`\"`/`\n`/`\t`/`\b` escapes. Extracts path-bearing directives so every include
// and worktree target is validated BEFORE spawning `git`. Fails closed on syntax errors.
const parseGitConfigPathEntries = (rawText) => {
  if (rawText.includes('\0')) throw refused(STORE_OUTSIDE)
  const text = rawText.startsWith('\uFEFF') ? rawText.slice(1) : rawText
  const entries = []
  let index = 0
  let section = ''
  let hasSubsection = false

  const skipHorizontal = () => {
    while (index < text.length && (text[index] === ' ' || text[index] === '\t')) index += 1
  }
  const skipComment = () => {
    while (index < text.length && text[index] !== '\n') index += 1
  }

  while (index < text.length) {
    const ch = text[index]
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      index += 1
      continue
    }
    if (ch === '#' || ch === ';') {
      skipComment()
      continue
    }
    if (ch === '[') {
      index += 1
      const nameStart = index
      while (index < text.length && /[A-Za-z0-9-]/.test(text[index])) index += 1
      if (index === nameStart) throw refused(STORE_OUTSIDE)
      section = text.slice(nameStart, index).toLowerCase()
      hasSubsection = false
      if (text[index] === '.') {
        hasSubsection = true
        index += 1
        while (index < text.length && text[index] !== ']') {
          if (text[index] === '\n' || text[index] === '\r') throw refused(STORE_OUTSIDE)
          index += 1
        }
      } else {
        skipHorizontal()
        if (text[index] === '"') {
          hasSubsection = true
          index += 1
          let closed = false
          while (index < text.length) {
            const sub = text[index]
            if (sub === '\n' || sub === '\r') throw refused(STORE_OUTSIDE)
            if (sub === '"') {
              closed = true
              index += 1
              break
            }
            if (sub === '\\') {
              index += 1
              if (index >= text.length || text[index] === '\n' || text[index] === '\r') throw refused(STORE_OUTSIDE)
            }
            index += 1
          }
          if (!closed) throw refused(STORE_OUTSIDE)
          skipHorizontal()
        }
      }
      if (text[index] !== ']') throw refused(STORE_OUTSIDE)
      index += 1
      continue
    }
    if (section === '' || !/[A-Za-z]/.test(ch)) throw refused(STORE_OUTSIDE)
    const keyStart = index
    while (index < text.length && /[A-Za-z0-9-]/.test(text[index])) index += 1
    const key = text.slice(keyStart, index).toLowerCase()
    skipHorizontal()

    let value = null
    if (text[index] === '=') {
      index += 1
      skipHorizontal()
      let inQuote = false
      let out = ''
      let pendingSpace = ''
      while (index < text.length) {
        const c = text[index]
        if (!inQuote && (c === '\n' || c === '#' || c === ';')) {
          if (c === '#' || c === ';') skipComment()
          break
        }
        if (!inQuote && c === '\r' && text[index + 1] === '\n') {
          index += 1
          break
        }
        if (inQuote && c === '\n') throw refused(STORE_OUTSIDE)
        if (c === '"') {
          if (pendingSpace !== '') {
            out += pendingSpace
            pendingSpace = ''
          }
          inQuote = !inQuote
          index += 1
          continue
        }
        if (c === '\\') {
          index += 1
          if (index >= text.length) throw refused(STORE_OUTSIDE)
          if (text[index] === '\n') {
            index += 1
            continue
          }
          if (text[index] === '\r' && text[index + 1] === '\n') {
            index += 2
            continue
          }
          const esc = { '\\': '\\', '"': '"', n: '\n', t: '\t', b: '\b' }[text[index]]
          if (esc === undefined) throw refused(STORE_OUTSIDE)
          if (pendingSpace !== '') {
            out += pendingSpace
            pendingSpace = ''
          }
          out += esc
          index += 1
          continue
        }
        if (!inQuote && (c === ' ' || c === '\t')) {
          if (out !== '') pendingSpace += c
          index += 1
          continue
        }
        if (!inQuote && c === '\r') {
          index += 1
          continue
        }
        if (pendingSpace !== '') {
          out += pendingSpace
          pendingSpace = ''
        }
        out += c
        index += 1
      }
      if (inQuote) throw refused(STORE_OUTSIDE)
      value = out
    } else if (index < text.length && text[index] !== '\n' && text[index] !== '\r' && text[index] !== '#' && text[index] !== ';') {
      throw refused(STORE_OUTSIDE)
    }

    // `core.attributesFile`, `core.excludesFile`, `diff.orderFile`, and `mailmap.file` are
    // unconditionally neutralized via `SAFE_GIT_ARGS`, so repo-local values pointing outside
    // the workspace are harmless and must not reject legitimate repositories.
    if ((section === 'include' || section === 'includeif') && key === 'path') {
      entries.push({ kind: 'include', value })
    } else if (section === 'core' && !hasSubsection && key === 'worktree') {
      entries.push({ kind: 'worktree', value })
    }
  }
  return entries
}

const readEnvCaseInsensitive = (env, name, platform) => {
  if (env == null) return undefined
  if (platform !== 'win32') return typeof env[name] === 'string' ? env[name] : undefined
  if (typeof env[name] === 'string') return env[name]
  const upper = name.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === upper && typeof value === 'string') return value
  }
  return undefined
}

// Match Git's `interpolate_path()` `~/` resolution so pre-fencing checks the exact home
// directory the spawned `git` process will open. On Windows, `os.homedir()` reads
// `USERPROFILE`, whereas Git for Windows prioritizes `HOME` over `HOMEDRIVE`+`HOMEPATH`
// and `USERPROFILE`. Fail closed on non-Windows-absolute `HOME` (e.g. MSYS2 POSIX paths)
// or Windows device namespaces.
const gitHomeDir = (platform = process.platform, env = process.env) => {
  if (platform === 'win32') {
    const envHome = readEnvCaseInsensitive(env, 'HOME', platform)
    if (envHome !== undefined && envHome !== '') {
      if (isWindowsDeviceNamespace(envHome, platform)) throw refused(STORE_OUTSIDE)
      if (!/^[a-z]:[\\/]/i.test(envHome) && !isUncLike(envHome, platform)) throw refused(STORE_OUTSIDE)
      return envHome
    }
    const homeDrive = readEnvCaseInsensitive(env, 'HOMEDRIVE', platform)
    const homePath = readEnvCaseInsensitive(env, 'HOMEPATH', platform)
    if (homeDrive && homePath) {
      const combined = `${homeDrive}${homePath}`
      if (isWindowsDeviceNamespace(combined, platform)) throw refused(STORE_OUTSIDE)
      if (!/^[a-z]:[\\/]/i.test(combined) && !isUncLike(combined, platform)) throw refused(STORE_OUTSIDE)
      return combined
    }
    const userProfile = readEnvCaseInsensitive(env, 'USERPROFILE', platform)
    if (userProfile !== undefined && userProfile !== '') {
      if (isWindowsDeviceNamespace(userProfile, platform)) throw refused(STORE_OUTSIDE)
      return userProfile
    }
    const fallback = homedir()
    if (isWindowsDeviceNamespace(fallback, platform)) throw refused(STORE_OUTSIDE)
    return fallback
  }
  const envHome = readEnvCaseInsensitive(env, 'HOME', platform)
  return envHome !== undefined && envHome !== '' ? envHome : homedir()
}

export const expandGitConfigPath = (raw, baseDir, platform = process.platform, env = process.env) => {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) throw refused(STORE_OUTSIDE)
  // Git's `interpolate_path()` expands `%(prefix)/...` (runtime install prefix) and
  // `~user/...` (arbitrary home dirs) outside the workspace; fail closed on both.
  if (raw.startsWith('%(') || raw.includes('%(prefix)')) throw refused(STORE_OUTSIDE)
  if (raw === '~') return gitHomeDir(platform, env)
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    const home = gitHomeDir(platform, env)
    if (isUncLike(home, platform)) return win32Path.resolve(home, raw.slice(2))
    return resolvePathFor(home, raw.slice(2), platform)
  }
  if (/^~[^/\\]/.test(raw)) throw refused(STORE_OUTSIDE)
  if (isWindowsDeviceNamespace(raw, platform)) throw refused(STORE_OUTSIDE)
  if (isUncLike(raw, platform)) return win32Path.resolve(baseDir, raw)
  return resolvePathFor(baseDir, raw, platform)
}

const assertGitConfigFileReadable = async (rt, roots, self, configPath, state) => {
  const {
    gitDir,
    activeGitDir = gitDir,
    configMeta,
    depth,
    seenFiles,
    fileBudget,
    signal,
    platform = process.platform,
    env = process.env,
  } = state
  signal?.throwIfAborted?.()
  if (depth > GIT_CONFIG_INCLUDE_MAX_DEPTH) throw refused(STORE_OUTSIDE)
  const checked = await assertEntryReadable(rt, roots, self, configPath, STORE_OUTSIDE, {
    requireInsideEvenIfMissing: depth > 0,
    platform,
  })
  if (checked === null) return
  if (!checked.isFile || checked.size > GIT_CONFIG_MAX_BYTES) throw refused(STORE_OUTSIDE)
  // Git resolves includes beside the path it opened, not beside the symlink target.
  const key = foldKey(configPath, platform)
  if (seenFiles.has(key)) return
  seenFiles.add(key)
  fileBudget.count += 1
  if (fileBudget.count > GIT_CONFIG_INCLUDE_MAX_FILES) throw refused(STORE_OUTSIDE)
  const rawText = await readBoundedText(checked.real, GIT_CONFIG_MAX_BYTES)
  const pathEntries = parseGitConfigPathEntries(rawText)
  for (const entry of pathEntries) {
    signal?.throwIfAborted?.()
    if (entry.kind === 'include') {
      if (typeof entry.value !== 'string' || entry.value === '') throw refused(STORE_OUTSIDE)
      const resolved = expandGitConfigPath(entry.value, dirnameFor(configPath, platform), platform, env)
      assertSafeCandidateBeforeRealpath(resolved, roots, platform, STORE_OUTSIDE)
      await assertGitConfigFileReadable(rt, roots, self, resolved, {
        ...state,
        depth: depth + 1,
      })
    } else if (entry.kind === 'worktree') {
      if (typeof entry.value !== 'string' || entry.value === '') throw refused(STORE_OUTSIDE)
      if (configMeta !== undefined) configMeta.hasCoreWorktree = true
      // For a linked worktree reading `commonDir/config`, validate relative `core.worktree`
      // against BOTH `activeGitDir` and `commonDir` so neither interpretation can escape
      // the authorized roots pre-spawn, while allowing valid configs whose directory exists
      // relative to either base.
      const baseDirs = foldKey(activeGitDir, platform) !== foldKey(gitDir, platform)
        ? [activeGitDir, gitDir]
        : [gitDir]
      let matchedDir = false
      for (const baseDir of baseDirs) {
        const resolved = expandGitConfigPath(entry.value, baseDir, platform, env)
        const wtChecked = await assertEntryReadable(rt, roots, self, resolved, 'That repository reaches outside the working folder', {
          requireInsideEvenIfMissing: true,
          platform,
        })
        if (wtChecked?.isDir) matchedDir = true
      }
      if (!matchedDir) throw refused('That repository reaches outside the working folder')
    }
  }
}

const hasControlOrAsciiSpace = (text) => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= 0x20 || code === 0x7f) return true
  }
  return false
}

const WORKTREE_REF_RE = /^worktrees\/([^/]+)\/(.+)$/

const followSymrefChain = async (rt, roots, self, storeDirs, startRef, signal, {
  allowDirCollision = false,
  allowMetadataCollision = false,
  platform = process.platform,
} = {}) => {
  // Validate every symref hop against ALL store dirs in `[gitDir, commonDir]`: in a
  // linked worktree, `gitDir/HEAD` can point to a ref resolved under `commonDir`.
  // Also handle Git's virtual `main-worktree/<ref>` and `worktrees/<name>/<ref>`
  // prefixes (`refs.c:parse_worktree_ref()`), which resolve pseudorefs and per-worktree
  // refs inside the main or sibling worktree git dir.
  const queue = [{ refName: startRef, hops: 0, searchDirs: storeDirs }]
  while (queue.length > 0) {
    const { refName, hops, searchDirs } = queue.pop()
    signal?.throwIfAborted?.()
    const probes = []
    const pushWorktreeProbes = (targetRef) => {
      const wtMatch = WORKTREE_REF_RE.exec(targetRef)
      if (wtMatch === null) return
      const [, wtName] = wtMatch
      for (const storeDir of storeDirs) {
        const wtDir = joinFor(storeDir, joinFor('worktrees', wtName, platform), platform)
        const wtSearchDirs = storeDirs.some(d => foldKey(d, platform) === foldKey(wtDir, platform))
          ? storeDirs
          : [wtDir, ...storeDirs]
        probes.push({ baseDir: storeDir, allowedRoot: storeDir, relRef: targetRef, nextSearchDirs: wtSearchDirs })
      }
    }
    pushWorktreeProbes(refName)
    for (const storeDir of searchDirs) {
      probes.push({ baseDir: storeDir, allowedRoot: storeDir, relRef: refName, nextSearchDirs: searchDirs })
    }
    if (refName.startsWith('main-worktree/')) {
      const inner = refName.slice('main-worktree/'.length)
      if (inner !== '') {
        pushWorktreeProbes(inner)
        for (const storeDir of storeDirs) {
          probes.push({ baseDir: storeDir, allowedRoot: storeDir, relRef: inner, nextSearchDirs: storeDirs })
        }
      }
    }
    const seenProbes = new Set()
    for (const { baseDir, allowedRoot, relRef, nextSearchDirs } of probes) {
      const candidate = joinFor(baseDir, relRef, platform)
      const probeKey = `${foldKey(allowedRoot, platform)}\0${foldKey(candidate, platform)}`
      if (seenProbes.has(probeKey)) continue
      seenProbes.add(probeKey)
      const checked = await assertEntryReadable(rt, roots, self, candidate, STORE_OUTSIDE, { platform })
      if (checked === null) continue
      if (!withinRoot(checked.real, allowedRoot, platform)) throw refused(STORE_OUTSIDE)
      if (checked.isDir) {
        // A top-level or namespace probe colliding with a real subdirectory (e.g. a
        // branch named `logs`/`info`/`hooks`/`refs`, or a tag `feature` alongside a
        // branch `feature/x`) is not a loose ref file. A symref pointing to a dir is invalid.
        if (hops === 0 && allowDirCollision) continue
        throw refused(STORE_OUTSIDE)
      }
      if (!checked.isFile) throw refused(STORE_OUTSIDE)
      const inspectPrefix = hops === 0 && allowMetadataCollision && (
        GIT_NON_REF_FILES.has(relRef.toLowerCase()) || checked.size > GIT_POINTER_MAX_BYTES
      )
      if (inspectPrefix && !(await readFilePrefix(checked.real, 'ref:'.length)).startsWith('ref:')) continue
      const raw = await readBoundedText(checked.real, GIT_POINTER_MAX_BYTES)
      if (!raw.startsWith('ref:')) continue
      const nextRef = raw.slice('ref:'.length).trim()
      if (
        nextRef === ''
        || nextRef.length > 200
        || nextRef.startsWith('-')
        || nextRef.startsWith('/')
        || nextRef.startsWith('.')
        || nextRef.includes('..')
        || nextRef.includes('\0')
        || isWindowsDeviceNamespace(nextRef, platform)
        || isUncLike(nextRef, platform)
        || hasControlOrAsciiSpace(nextRef)
        || REF_FORBIDDEN_RE.test(nextRef)
      ) {
        throw refused(STORE_OUTSIDE)
      }
      if (hops + 1 >= SYMREF_MAX_HOPS) throw refused(STORE_OUTSIDE)
      queue.push({ refName: nextRef, hops: hops + 1, searchDirs: nextSearchDirs })
    }
  }
}

const checkScanDeadline = (budget, signal) => {
  signal?.throwIfAborted?.()
  if (budget.deadline !== undefined && Date.now() > budget.deadline) {
    throw refused('That repository took too long to inspect')
  }
}

// On filesystems where `readdir`/`getdents` returns `DT_UNKNOWN` (e.g. FUSE, NFSv3,
// older XFS `ftype=0`, some container/VM mounts), Node's `Dirent` reports `false` for
// `isSymbolicLink()`, `isDirectory()`, and `isFile()`. Fall back to `lstat()` so store
// scanning never fails open; any unexpected `lstat()` error fails closed as `STORE_OUTSIDE`.
const resolveDirentKind = async (entry, full, lstatFn = lstat) => {
  if (entry.isSymbolicLink()) return 'symlink'
  if (entry.isDirectory()) return 'dir'
  if (entry.isFile()) return 'file'
  if (
    entry.isBlockDevice?.()
    || entry.isCharacterDevice?.()
    || entry.isFIFO?.()
    || entry.isSocket?.()
  ) return 'other'
  let info
  try {
    info = await lstatFn(full)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return 'missing'
    throw refused(STORE_OUTSIDE)
  }
  if (info.isSymbolicLink()) return 'symlink'
  if (info.isDirectory()) return 'dir'
  if (info.isFile()) return 'file'
  return 'other'
}

const assertDirTreeReadable = async (rt, roots, self, rootDir, visitedDirs, budget, signal, {
  allowedRoot = rootDir,
  storeDir = rootDir,
  storeDirs = [storeDir],
  checkLooseSymrefs = false,
  platform = process.platform,
  readdirFn = readdir,
  lstatFn = lstat,
} = {}) => {
  const stack = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0) {
    checkScanDeadline(budget, signal)
    const { dir, depth } = stack.pop()
    if (depth > GIT_STORE_MAX_DEPTH) throw refused(STORE_OUTSIDE)
    const pathKey = foldKey(dir, platform)
    if (visitedDirs.has(pathKey)) continue
    let dirInfo
    try {
      dirInfo = await lstatFn(dir)
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw refused(STORE_OUTSIDE)
    }
    if (dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) throw refused(STORE_OUTSIDE)
    const inodeKey = dirInfo.ino ? `ino:${dirInfo.dev}:${dirInfo.ino}` : null
    if (inodeKey !== null && visitedDirs.has(inodeKey)) continue
    visitedDirs.add(pathKey)
    if (inodeKey !== null) visitedDirs.add(inodeKey)
    budget.dirs += 1
    if (budget.dirs > GIT_STORE_MAX_DIRS) throw refused(STORE_OUTSIDE)
    let entries
    try {
      entries = await readdirFn(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw refused(STORE_OUTSIDE)
    }
    let seenInDir = 0
    for (const entry of entries) {
      seenInDir += 1
      if ((seenInDir & 0xff) === 0) checkScanDeadline(budget, signal)
      const full = joinFor(dir, entry.name, platform)
      const kind = await resolveDirentKind(entry, full, lstatFn)
      if (kind === 'missing') continue
      if (kind === 'symlink') {
        // Git never creates OS symlinks inside `.git/refs/`; refusing them outright
        // prevents symlinked loose refs from bridging into skipped `$GIT_DIR` subdirs.
        if (checkLooseSymrefs) throw refused(STORE_OUTSIDE)
        budget.symlinks += 1
        if (budget.symlinks > GIT_STORE_MAX_SYMLINKS) throw refused(STORE_OUTSIDE)
        // Symlinks inside `$GIT_DIR` subdirectories must stay strictly inside
        // `allowedRoot` (and inside authorized non-private roots) and never
        // redirect directory traversal out into the workspace or outside roots.
        const checked = await assertEntryReadable(rt, roots, self, full, STORE_OUTSIDE, {
          requireInsideEvenIfMissing: true,
          platform,
        })
        if (checked === null || checked.isDir || !withinRoot(checked.real, allowedRoot, platform)) {
          throw refused(STORE_OUTSIDE)
        }
      } else if (kind === 'dir') {
        if (depth + 1 > GIT_STORE_MAX_DEPTH) throw refused(STORE_OUTSIDE)
        stack.push({ dir: full, depth: depth + 1 })
      } else if (checkLooseSymrefs && kind === 'file') {
        checkScanDeadline(budget, signal)
        budget.refReads += 1
        if (budget.refReads > GIT_STORE_MAX_REF_READS) throw refused('That repository took too long to inspect')
        // Validate any loose symref under `.git/refs/` even when it points into a
        // skipped directory like `.git/logs/escape` or `.git/hooks/escape`.
        const prefix = await readFilePrefix(full, 512)
        if (prefix.startsWith('ref:')) {
          const relRef = (useWin32FsPath(platform, storeDir, full) ? win32Path.relative(storeDir, full) : relative(storeDir, full)).replace(/\\/g, '/')
          await followSymrefChain(rt, roots, self, storeDirs, relRef, signal, { platform })
        }
      }
    }
  }
}

const assertObjectStoreReadable = async (rt, roots, self, objectDir, state) => {
  const {
    visitedStores,
    visitedDirs,
    budget,
    depth,
    storeDir,
    foundTop,
    signal,
    platform = process.platform,
    readdirFn = readdir,
    lstatFn = lstat,
  } = state
  checkScanDeadline(budget, signal)
  if (depth > GIT_ALTERNATES_MAX_DEPTH) throw refused(STORE_OUTSIDE)
  assertSafeCandidateBeforeRealpath(objectDir, roots, platform, STORE_OUTSIDE)
  const checked = await assertEntryReadable(rt, roots, self, objectDir, STORE_OUTSIDE, {
    requireInsideEvenIfMissing: depth > 0,
    platform,
  })
  if (checked === null) return
  const realObjects = checked.real
  // An object store or alternate can never point back to an enclosing repo/workspace root.
  if (
    (storeDir !== undefined && withinRoot(storeDir, realObjects, platform))
    || (foundTop !== undefined && withinRoot(foundTop, realObjects, platform))
  ) {
    throw refused(STORE_OUTSIDE)
  }
  const storeKey = foldKey(realObjects, platform)
  if (visitedStores.has(storeKey)) return
  visitedStores.add(storeKey)
  if (checked.isDir) {
    await assertDirTreeReadable(rt, roots, self, realObjects, visitedDirs, budget, signal, {
      allowedRoot: realObjects,
      storeDir: realObjects,
      storeDirs: [realObjects],
      platform,
      readdirFn,
      lstatFn,
    })
  }
  const alternatesPath = joinFor(realObjects, join('info', 'alternates'), platform)
  const altEntry = await assertEntryReadable(rt, roots, self, alternatesPath, STORE_OUTSIDE, { platform })
  const httpAlternatesPath = joinFor(realObjects, join('info', 'http-alternates'), platform)
  const httpAltEntry = await assertEntryReadable(rt, roots, self, httpAlternatesPath, STORE_OUTSIDE, { platform })
  if (httpAltEntry !== null) throw refused(STORE_OUTSIDE)
  if (altEntry === null) return
  if (!altEntry.isFile) throw refused(STORE_OUTSIDE)
  const rawAlternates = await readBoundedText(altEntry.real, GIT_CONFIG_MAX_BYTES)
  for (const rawLine of rawAlternates.split('\n')) {
    checkScanDeadline(budget, signal)
    const line = rawLine.replace(/\r$/, '')
    if (line === '' || line.startsWith('#')) continue
    const altRaw = parseAlternateEntry(line)
    if (isWindowsDeviceNamespace(altRaw, platform)) throw refused(STORE_OUTSIDE)
    let resolvedAlt
    if (isUncLike(altRaw, platform)) {
      resolvedAlt = win32Path.resolve(realObjects, altRaw)
      if (!roots.some(root => withinRoot(resolvedAlt, root, 'win32'))) throw refused(STORE_OUTSIDE)
    } else {
      resolvedAlt = resolvePathFor(realObjects, altRaw, platform)
    }
    await assertObjectStoreReadable(rt, roots, self, resolvedAlt, {
      ...state,
      depth: depth + 1,
    })
  }
}

const assertRefPathReadable = async (rt, roots, self, storeDirs, ref, signal, platform = process.platform) => {
  // Always validate `HEAD` symref chains across the full `[gitDir, commonDir]` pair.
  await followSymrefChain(rt, roots, self, storeDirs, 'HEAD', signal, { platform })
  if (ref === undefined || ref === 'HEAD') return
  // Follow Git's `gitrevisions(7)` ref lookup order across `[gitDir, commonDir]` (and
  // stripped `main-worktree/` virtual refs), ignoring non-symlink directory and non-ref
  // metadata collisions at `$GIT_DIR/<ref>`.
  const refsToProbe = [ref]
  if (ref.startsWith('main-worktree/')) {
    const inner = ref.slice('main-worktree/'.length)
    if (inner !== '') refsToProbe.push(inner)
  }
  for (const target of refsToProbe) {
    await followSymrefChain(rt, roots, self, storeDirs, target, signal, {
      allowDirCollision: true,
      allowMetadataCollision: !target.startsWith('refs/'),
      platform,
    })
    if (!target.startsWith('refs/')) {
      for (const prefix of ['refs/', 'refs/tags/', 'refs/heads/', 'refs/remotes/']) {
        await followSymrefChain(rt, roots, self, storeDirs, `${prefix}${target}`, signal, {
          allowDirCollision: true,
          platform,
        })
      }
      await followSymrefChain(rt, roots, self, storeDirs, `refs/remotes/${target}/HEAD`, signal, {
        allowDirCollision: true,
        platform,
      })
    }
  }
}

const assertGitStoreReadable = async (rt, roots, self, storeDirs, {
  foundTop,
  ref,
  signal,
  platform = process.platform,
  readdirFn = readdir,
  lstatFn = lstat,
  env = process.env,
} = {}) => {
  const seenStoreDirs = new Set()
  const uniqueStoreDirs = []
  for (const storeDir of storeDirs) {
    const key = foldKey(storeDir, platform)
    if (seenStoreDirs.has(key)) continue
    seenStoreDirs.add(key)
    uniqueStoreDirs.push(storeDir)
  }
  const activeGitDir = uniqueStoreDirs[0]
  const visitedStores = new Set()
  const visitedDirs = new Set()
  const budget = { dirs: 0, symlinks: 0, refReads: 0, deadline: Date.now() + GIT_STORE_SCAN_TIMEOUT_MS }
  const seenConfigFiles = new Set()
  const configBudget = { count: 0 }
  const configMeta = { hasCoreWorktree: false }
  let hasGitdirFile = false
  for (const storeDir of uniqueStoreDirs) {
    checkScanDeadline(budget, signal)

    // Enumerate all top-level entries of `$GIT_DIR` so arbitrary symlinks (`.git/EVIL`,
    // `.git/sharedindex.<oid>`, `.git/logs` symlink, etc.) are refused pre-spawn, and
    // recursively scan active subdirectories (skipping `modules`, `logs`, `hooks`,
    // `worktrees`, which read-only commands never walk unless referenced via a symref
    // that `followSymrefChain` validates explicitly across `[gitDir, commonDir]`).
    let topEntries
    try {
      topEntries = await readdirFn(storeDir, { withFileTypes: true })
    } catch {
      throw refused(STORE_OUTSIDE)
    }
    const objectEntries = []
    for (const entry of topEntries) {
      signal?.throwIfAborted?.()
      const entryLower = entry.name.toLowerCase()
      if (entryLower === 'objects') {
        objectEntries.push(entry.name)
        continue
      }
      const full = joinFor(storeDir, entry.name, platform)
      const kind = await resolveDirentKind(entry, full, lstatFn)
      if (kind === 'missing') continue
      if (kind === 'symlink') {
        budget.symlinks += 1
        if (budget.symlinks > GIT_STORE_MAX_SYMLINKS) throw refused(STORE_OUTSIDE)
        const checked = await assertEntryReadable(rt, roots, self, full, STORE_OUTSIDE, {
          requireInsideEvenIfMissing: true,
          platform,
        })
        if (checked === null || checked.isDir || !withinRoot(checked.real, storeDir, platform)) {
          throw refused(STORE_OUTSIDE)
        }
        if (checked.isFile && !GIT_PROSE_FILES.has(entryLower)) {
          checkScanDeadline(budget, signal)
          budget.refReads += 1
          if (budget.refReads > GIT_STORE_MAX_REF_READS) throw refused('That repository took too long to inspect')
          const prefix = await readFilePrefix(checked.real, 'ref:'.length)
          if (prefix.startsWith('ref:')) {
            await followSymrefChain(rt, roots, self, uniqueStoreDirs, entry.name, signal, {
              allowDirCollision: true,
              allowMetadataCollision: true,
              platform,
            })
          }
        }
      } else if (kind === 'dir') {
        if (GIT_SKIP_CRAWL_DIRS.has(entryLower)) continue
        await assertDirTreeReadable(rt, roots, self, full, visitedDirs, budget, signal, {
          allowedRoot: storeDir,
          storeDir,
          storeDirs: uniqueStoreDirs,
          checkLooseSymrefs: entryLower === 'refs',
          platform,
          readdirFn,
          lstatFn,
        })
      } else if (kind === 'file') {
        if (GIT_PROSE_FILES.has(entryLower)) continue
        checkScanDeadline(budget, signal)
        budget.refReads += 1
        if (budget.refReads > GIT_STORE_MAX_REF_READS) throw refused('That repository took too long to inspect')
        // Guard every top-level non-prose file (including pseudoref names like AUTO_MERGE)
        // via a cheap 4-byte `ref:` check before git resolves bare or `main-worktree/<ref>`
        // symrefs into skipped `$GIT_DIR` subdirs.
        const prefix = await readFilePrefix(full, 'ref:'.length)
        if (prefix.startsWith('ref:')) {
          await followSymrefChain(rt, roots, self, uniqueStoreDirs, entry.name, signal, {
            allowDirCollision: true,
            allowMetadataCollision: true,
            platform,
          })
        }
      }
    }

    for (const file of GIT_INTERNAL_FILES) {
      const internal = await assertEntryReadable(rt, roots, self, joinFor(storeDir, file, platform), STORE_OUTSIDE, { platform })
      if (file === 'gitdir' && storeDir === activeGitDir && internal?.isFile === true) {
        hasGitdirFile = true
      }
    }
    for (const configName of ['config', 'config.worktree']) {
      await assertGitConfigFileReadable(rt, roots, self, joinFor(storeDir, configName, platform), {
        gitDir: storeDir,
        activeGitDir,
        configMeta,
        foundTop,
        depth: 0,
        seenFiles: seenConfigFiles,
        fileBudget: configBudget,
        signal,
        platform,
        env,
      })
    }
    const objectNames = objectEntries.length > 0 ? objectEntries : ['objects']
    for (const objectName of objectNames) {
      await assertObjectStoreReadable(rt, roots, self, joinFor(storeDir, objectName, platform), {
        visitedStores,
        visitedDirs,
        budget,
        depth: 0,
        storeDir,
        foundTop,
        signal,
        platform,
        readdirFn,
        lstatFn,
      })
    }
  }
  await assertRefPathReadable(rt, roots, self, uniqueStoreDirs, ref, signal, platform)
  return { hasCoreWorktree: configMeta.hasCoreWorktree, hasGitdirFile }
}

// Detects directories carrying Git's bare-repository discovery markers (`HEAD` plus
// `objects`/`commondir` plus `refs`/`reftable`/`packed-refs`/`commondir`) so an
// embedded bare repository inside a workspace can never bypass `preFenceGitRepo`.
const hasBareGitMarkers = async (dirPath, platform) => {
  const hasHead = await lstat(joinFor(dirPath, 'HEAD', platform)).then(() => true, () => false)
  if (!hasHead) return false
  const hasObjectsOrCommon = await lstat(joinFor(dirPath, 'objects', platform)).then(() => true, () => false)
    || await lstat(joinFor(dirPath, 'commondir', platform)).then(() => true, () => false)
  if (!hasObjectsOrCommon) return false
  return await lstat(joinFor(dirPath, 'refs', platform)).then(() => true, () => false)
    || await lstat(joinFor(dirPath, 'reftable', platform)).then(() => true, () => false)
    || await lstat(joinFor(dirPath, 'packed-refs', platform)).then(() => true, () => false)
    || await lstat(joinFor(dirPath, 'commondir', platform)).then(() => true, () => false)
}

// Mirrors Git's `is_git_directory()` check so an empty decoy `sub/.git` directory cannot
// fool `preFenceGitRepo` into skipping validation of an enclosing ancestor `.git`.
const isCompleteGitDir = async (gitDir, commonDir, platform) => {
  const headPath = joinFor(gitDir, 'HEAD', platform)
  const headOk = await stat(headPath).then(info => info.isFile(), () => false)
  if (!headOk) return false
  const headText = (await readFilePrefix(headPath, 256).catch(() => '')).trim()
  if (!headText.startsWith('ref:') && !/^[0-9a-fA-F]{40}(?:[0-9a-fA-F]{24})?$/.test(headText)) return false
  const hasObjects = await stat(joinFor(commonDir, 'objects', platform)).then(i => i.isDirectory(), () => false)
    || await stat(joinFor(gitDir, 'objects', platform)).then(i => i.isDirectory(), () => false)
  if (!hasObjects) return false
  const hasRefs = await stat(joinFor(commonDir, 'refs', platform)).then(i => i.isDirectory(), () => false)
    || await stat(joinFor(commonDir, 'reftable', platform)).then(i => i.isDirectory(), () => false)
    || await stat(joinFor(commonDir, 'packed-refs', platform)).then(i => i.isFile(), () => false)
    || await stat(joinFor(gitDir, 'refs', platform)).then(i => i.isDirectory(), () => false)
  return hasRefs
}

// Locate and fence EVERY `.git` entry along the entire upward chain from `dir` to
// `matchedRoot` (including `gitdir:` pointers, `commondir`, internals, alternates, and
// config `[include]` / `[includeIf]` targets) BEFORE spawning any `git` subprocess.
const preFenceGitRepo = async (rt, roots, self, dir, signal, {
  ref,
  platform = process.platform,
  readdirFn = readdir,
  lstatFn = lstat,
  env = process.env,
} = {}) => {
  const boundaryRoots = maximalRootsOf(roots, platform)
  const matchedRoot = deepestContainingRoot(dir, boundaryRoots, platform)
  if (matchedRoot === undefined) throw refused('That path leaves the working folder')

  const discovered = []
  for (let cur = dir; ; ) {
    signal?.throwIfAborted?.()
    if (await hasBareGitMarkers(cur, platform)) {
      throw refused(STORE_OUTSIDE)
    }
    const candidate = joinFor(cur, '.git', platform)
    let info
    try {
      info = await lstat(candidate)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw refused(STORE_OUTSIDE)
      info = null
    }
    if (info !== null) discovered.push({ top: cur, dotGitPath: candidate })
    const parent = dirnameFor(cur, platform)
    if (parent === cur || !withinRoot(parent, matchedRoot, platform)) break
    cur = parent
  }

  let repository

  for (const { top, dotGitPath } of discovered) {
    const dotGitChecked = await assertEntryReadable(rt, roots, self, dotGitPath, STORE_OUTSIDE, {
      requireInsideEvenIfMissing: true,
      platform,
    })
    if (dotGitChecked === null) throw refused(STORE_OUTSIDE)
    let gitDir
    if (dotGitChecked.isDir) {
      gitDir = dotGitChecked.real
    } else if (dotGitChecked.isFile) {
      const rawPointer = await readBoundedText(dotGitChecked.real, GIT_POINTER_MAX_BYTES)
      const trimmed = rawPointer.replace(/(?:\r?\n)+$/, '')
      if (!trimmed.startsWith('gitdir:') || trimmed.includes('\n') || trimmed.includes('\r') || trimmed.includes('\0')) {
        throw refused(STORE_OUTSIDE)
      }
      const rawTarget = trimmed.slice('gitdir:'.length).replace(/^[ \t]+/, '')
      if (rawTarget === '' || isWindowsDeviceNamespace(rawTarget, platform)) throw refused(STORE_OUTSIDE)
      const resolvedTarget = isUncLike(rawTarget, platform)
        ? win32Path.resolve(top, rawTarget)
        : resolvePathFor(top, rawTarget, platform)
      const targetChecked = await assertEntryReadable(rt, roots, self, resolvedTarget, STORE_OUTSIDE, {
        requireInsideEvenIfMissing: true,
        platform,
      })
      if (targetChecked === null || !targetChecked.isDir) throw refused(STORE_OUTSIDE)
      gitDir = targetChecked.real
    } else {
      throw refused(STORE_OUTSIDE)
    }

    const storeDirs = [gitDir]
    let commonDir = gitDir
    const commondirChecked = await assertEntryReadable(rt, roots, self, joinFor(gitDir, 'commondir', platform), STORE_OUTSIDE, { platform })
    if (commondirChecked !== null) {
      if (!commondirChecked.isFile) throw refused(STORE_OUTSIDE)
      const rawCommon = (await readBoundedText(commondirChecked.real, GIT_POINTER_MAX_BYTES)).replace(/(?:\r?\n)+$/, '')
      if (rawCommon === '' || rawCommon.includes('\n') || rawCommon.includes('\r') || rawCommon.includes('\0') || isWindowsDeviceNamespace(rawCommon, platform)) {
        throw refused(STORE_OUTSIDE)
      }
      const resolvedCommon = isUncLike(rawCommon, platform)
        ? win32Path.resolve(gitDir, rawCommon)
        : resolvePathFor(gitDir, rawCommon, platform)
      const commonChecked = await assertEntryReadable(rt, roots, self, resolvedCommon, STORE_OUTSIDE, {
        requireInsideEvenIfMissing: true,
        platform,
      })
      if (commonChecked === null || !commonChecked.isDir) throw refused(STORE_OUTSIDE)
      commonDir = commonChecked.real
      storeDirs.push(commonDir)
    }

    const storeMeta = await assertGitStoreReadable(rt, roots, self, storeDirs, {
      foundTop: top,
      ref,
      signal,
      platform,
      readdirFn,
      lstatFn,
      env,
    })
    if (repository === undefined && await isCompleteGitDir(gitDir, commonDir, platform)) {
      const isLinkedWorktree = dotGitChecked.isFile
        && foldKey(gitDir, platform) !== foldKey(commonDir, platform)
        && storeMeta.hasGitdirFile === true
      repository = {
        foundTop: top,
        gitDir,
        commonDir,
        isLinkedWorktree,
        hasCoreWorktree: storeMeta.hasCoreWorktree === true,
      }
      // Once the innermost repository is validated and complete, outer ancestor
      // .git directories cannot be reached because repoOf pins this gitDir.
      break
    }
  }

  if (repository === undefined) {
    // Check via `lstat` alone (never reading the entry or spawning `git`) whether an
    // enclosing repository exists above the allowed root.
    for (let cur = dirnameFor(matchedRoot, platform); ; ) {
      signal?.throwIfAborted?.()
      if (cur === matchedRoot) break
      const hasParentGit = await lstat(joinFor(cur, '.git', platform)).then(() => true, () => false)
        || await hasBareGitMarkers(cur, platform)
      if (hasParentGit) throw refused('That repository reaches outside the working folder')
      const parent = dirnameFor(cur, platform)
      if (parent === cur) break
      cur = parent
    }
    throw notFound('That folder is not a Git repository')
  }

  return repository
}

// The repository behind a request. Without a path it is the session's primary folder. A
// repository whose top level sits above an allowed root would expose history from outside
// it, and a .git symlink, a gitdir: pointer, a linked worktree, internal .git symlinks,
// config [include] directives or objects/info/alternates keep the top level inside while
// reading objects/refs/config outside, so every layer is fenced BEFORE spawning `git`.
const repoOf = async (rt, body, signal, {
  ref,
  platform = process.platform,
  readdirFn = readdir,
  lstatFn = lstat,
  env = process.env,
} = {}) => {
  signal?.throwIfAborted?.()
  const sessionId = body?.sessionId
  if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') {
    throw invalid('sessionId must be a string')
  }
  const { primary, roots, self } = await rootsOf(rt, sessionId ?? undefined, signal, platform)
  if (roots.length === 0) throw invalid('This conversation has no working folder here')
  if (body?.path !== undefined && body?.path !== null && typeof body.path !== 'string') {
    throw invalid('path must be a string')
  }
  const raw = typeof body?.path === 'string' ? body.path : ''
  let dir
  if (raw === '') {
    if (primary === null) throw notFound('Workspace folder does not exist')
    dir = primary
  } else {
    dir = await resolveInAllowedRoots(rt, primary, roots, self, raw, platform)
  }
  await assertReadable(rt, roots, self, dir, 'That path leaves the working folder', platform)
  if (!(await stat(dir).then(info => info.isDirectory(), () => false))) throw invalid('That path is not a folder')
  const { foundTop, gitDir, commonDir, isLinkedWorktree, hasCoreWorktree } = await preFenceGitRepo(rt, roots, self, dir, signal, {
    ref,
    platform,
    readdirFn,
    lstatFn,
    env,
  })
  const outside = 'That repository reaches outside the working folder'
  await assertReadable(rt, roots, self, foundTop, outside, platform, { recursive: true, env })
  // For a linked worktree without explicit `core.worktree` (notably one attached to a
  // bare repository whose common config sets `core.bare = true`), pass `--work-tree=foundTop`
  // so `rev-parse --show-toplevel` aligns with native `.git` file discovery across Git versions.
  const gitOpts = {
    gitDir,
    ...(isLinkedWorktree && !hasCoreWorktree ? { workTree: foundTop } : {}),
    signal,
  }
  let rawTop
  try {
    rawTop = await runGit(foundTop, 'rev-parse', ['--show-toplevel'], 'quick', gitOpts)
  } catch (error) {
    if (error?.gitNotRepo === true) throw notFound('That folder is not a Git repository')
    throw error
  }
  const top = stripLineEndings(rawTop)
  if (top === '') throw notFound('That folder is not a Git repository')
  if (isWindowsDeviceNamespace(top, platform)) throw refused(outside)
  const normalizedTop = isUncLike(top, platform)
    ? win32Path.resolve(foundTop, top)
    : resolvePathFor(foundTop, top, platform)
  const workTree = await assertEntryReadable(rt, roots, self, normalizedTop, outside, { platform })
  if (!workTree?.isDir) throw refused(outside)
  await assertReadable(rt, roots, self, workTree.real, outside, platform, { recursive: true, env })
  const options = { ...gitOpts, commonDir, workTree: workTree.real }
  const configOverrides = await neutralizedConfigOverrides(workTree.real, options)
  return { root: workTree.real, options: { ...options, configOverrides } }
}

const headOf = async (root, options = {}) => {
  const [shaRaw, symbolicRaw] = await runParallel(options.signal, (parallelSignal) => {
    const parallelOpts = { ...options, signal: parallelSignal }
    return Promise.all([
      tryGit(root, 'rev-parse', ['--verify', '--quiet', 'HEAD'], 'quick', parallelOpts),
      tryGit(root, 'symbolic-ref', ['--quiet', '--short', 'HEAD'], 'quick', parallelOpts),
    ])
  })
  const head = stripLineEndings(shaRaw ?? '')
  // An unborn HEAD has no commit yet, but it does have a branch name, and that is the
  // only thing the panel can show for it.
  const symbolic = stripLineEndings(symbolicRaw ?? '')
  if (head === '') return { sha: '', short: '', branch: symbolic }
  const [shortRaw, abbrevRaw] = await runParallel(options.signal, (parallelSignal) => {
    const parallelOpts = { ...options, signal: parallelSignal }
    return Promise.all([
      runGit(root, 'rev-parse', ['--short', 'HEAD'], 'quick', parallelOpts),
      symbolic === ''
        ? runGit(root, 'rev-parse', ['--abbrev-ref', 'HEAD'], 'quick', parallelOpts)
        : Promise.resolve(undefined),
    ])
  })
  return {
    sha: head,
    short: stripLineEndings(shortRaw ?? ''),
    branch: symbolic || stripLineEndings(abbrevRaw ?? ''),
  }
}

const lines = text => text.split('\n').map(line => line.replace(/\r$/, '')).filter(line => line !== '')
const names = text => lines(text).sort()

// `status --porcelain=v1 -z` separates fields with NUL and never quotes a path, so a
// file name may hold anything. A rename or a copy prints its origin path as the next field.
const parseStatus = (text) => {
  const entries = []
  const fields = text.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field.length < 4 || field.startsWith('## ')) continue
    const code = field.slice(0, 2)
    if (code.includes('R') || code.includes('C')) index += 1
    entries.push({ code, path: field.slice(3) })
  }
  return entries
}

const parseBranches = (text) => lines(text).map((line) => {
  const [refname, upstream = '', head = ''] = line.split('\t')
  return {
    name: refname.replace(/^refs\/heads\//, ''),
    upstream: upstream === '' ? null : upstream,
    current: head === '*',
  }
})

const parseRemotes = (text) => lines(text).map((line) => {
  const [name, short = ''] = line.split('\t')
  return { name, short }
})

// Machine-readable commit-to-ref decoration map built from NUL-delimited `for-each-ref`
// output (peeling annotated tags via `%(*objectname)`), avoiding ambiguous `%D` splitting
// when ref names contain commas.
const buildRefMap = (text) => {
  const bySha = new Map()
  for (const line of lines(text)) {
    const [objectname, peeled, refname] = line.split('\0')
    const sha = peeled || objectname
    if (!sha || !refname) continue
    let entry = bySha.get(sha)
    if (entry === undefined) {
      entry = { branches: [], remotes: [], tags: [] }
      bySha.set(sha, entry)
    }
    if (refname.startsWith('refs/heads/')) entry.branches.push(refname.slice('refs/heads/'.length))
    else if (refname.startsWith('refs/remotes/')) entry.remotes.push(refname.slice('refs/remotes/'.length))
    else if (refname.startsWith('refs/tags/')) entry.tags.push(refname.slice('refs/tags/'.length))
  }
  for (const entry of bySha.values()) {
    entry.branches.sort()
    entry.remotes.sort()
    entry.tags.sort()
  }
  return bySha
}

const parseCommits = (text, refMap, headSha) => {
  if (text === '') return []
  const trimmed = text.endsWith('\0') ? text.slice(0, -1) : text
  if (trimmed === '') return []
  const fields = trimmed.split('\0')
  if (fields.length % LOG_FIELD_COUNT !== 0) throw refused('git log returned malformed commit records')
  const commits = []
  for (let index = 0; index < fields.length; index += LOG_FIELD_COUNT) {
    const sha = fields[index]
    const short = fields[index + 1]
    const parents = fields[index + 2]
    const authorName = fields[index + 3]
    const authorEmail = fields[index + 4]
    const date = fields[index + 5]
    const subject = fields[index + 6]
    const mapped = refMap.get(sha)
    commits.push({
      sha,
      short,
      parents: parents === '' ? [] : parents.split(' '),
      authorName,
      authorEmail,
      date,
      subject,
      refs: {
        head: headSha !== '' && sha === headSha,
        branches: mapped ? [...mapped.branches] : [],
        remotes: mapped ? [...mapped.remotes] : [],
        tags: mapped ? [...mapped.tags] : [],
      },
    })
  }
  return commits
}

// `show --numstat -z` emits NUL-terminated records without C-quoting:
//   normal:      `<added>\t<deleted>\t<path>\0`
//   rename/copy: `<added>\t<deleted>\t\0<oldPath>\0<newPath>\0`
const parseNumstat = (text) => {
  const files = []
  const tokens = text.split('\0')
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token === '') continue
    const firstTab = token.indexOf('\t')
    if (firstTab === -1) continue
    const secondTab = token.indexOf('\t', firstTab + 1)
    if (secondTab === -1) continue
    const added = token.slice(0, firstTab).replace(/^\n+/, '')
    const deleted = token.slice(firstTab + 1, secondTab)
    let filePath = token.slice(secondTab + 1)
    let oldPath
    if (filePath === '') {
      oldPath = tokens[index + 1]
      filePath = tokens[index + 2] ?? ''
      index += 2
    }
    if (filePath === '') continue
    const binary = added === '-' || deleted === '-'
    const row = {
      path: filePath,
      added: binary ? null : Number(added),
      deleted: binary ? null : Number(deleted),
      binary,
    }
    if (oldPath !== undefined && oldPath !== '') row.oldPath = oldPath
    files.push(row)
  }
  return files
}

// Valid Git ref name (git-check-ref-format): allows non-ASCII, `@`, and `,` (e.g.
// `feat/中文`, `user@host/topic`, `feat/a,b`), while forbidding leading `-`/`/`/`.`,
// trailing `/`/`.`, bare `@`, ASCII control chars/space, NUL, `..`, `@{`, `//`, `/.`,
// `~`, `^`, `:`, `?`, `*`, `[`, and `\`.
const checkRef = (value) => {
  if (value === undefined || value === null || value === '') return undefined
  if (typeof value !== 'string') throw invalid('ref must be a string')
  if (
    value.length > 200
    || value === '@'
    || value.startsWith('-')
    || value.startsWith('/')
    || value.startsWith('.')
    || value.endsWith('/')
    || value.endsWith('.')
    || value.includes('..')
    || value.includes('@{')
    || value.includes('//')
    || value.includes('/.')
    || hasControlOrAsciiSpace(value)
    || REF_FORBIDDEN_RE.test(value)
  ) throw invalid('That ref name is not allowed')
  return value
}

const checkLimit = (value) => {
  if (value === undefined || value === null) return LIMIT_DEFAULT
  if (typeof value !== 'number' || !Number.isFinite(value)) throw invalid('limit must be a number')
  return Math.max(1, Math.min(LIMIT_MAX, Math.trunc(value)))
}

const checkOffset = (value) => {
  if (value === undefined || value === null) return 0
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) throw invalid('offset must be 0 or more')
  return Math.trunc(value)
}

const checkFilter = (value, name) => {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') throw invalid(`${name} must be a string`)
  if (value.includes('\0')) throw invalid(`${name} contains invalid characters`)
  return value.slice(0, FILTER_MAX)
}

const checkSha = (value) => {
  if (typeof value !== 'string' || !SHA_RE.test(value)) throw invalid('sha must be 4 to 64 hexadecimal characters')
  return value
}

async function gitRepo(rt, body, signal, routeOpts) {
  const { root, options: opts } = await repoOf(rt, body, signal, routeOpts)
  const [head, count, branchText, remoteText, tagText, statusText] = await runParallel(signal, (parallelSignal) => {
    const parallelOpts = { ...opts, signal: parallelSignal }
    return Promise.all([
      headOf(root, parallelOpts),
      runGit(root, 'rev-list', ['--all', '--count'], 'medium', parallelOpts),
      runGit(root, 'for-each-ref', [`--format=${BRANCH_FORMAT}`, 'refs/heads'], 'quick', parallelOpts),
      runGit(root, 'for-each-ref', [`--format=${REMOTE_FORMAT}`, 'refs/remotes'], 'quick', parallelOpts),
      runGit(root, 'tag', ['--list', '--no-column'], 'quick', parallelOpts),
      runGit(root, 'status', ['--porcelain=v1', '-z', '--ignore-submodules=all'], 'quick', parallelOpts),
    ])
  })
  const branches = parseBranches(branchText)
  const remotes = parseRemotes(remoteText)
  const tags = names(tagText)
  const changed = parseStatus(statusText)
  return {
    root,
    head,
    counts: {
      commits: Number(count.trim()) || 0,
      branches: branches.length,
      remotes: remotes.length,
      tags: tags.length,
      changed: changed.length,
    },
    branches,
    remotes,
    tags,
    status: { clean: changed.length === 0, entries: changed.slice(0, STATUS_ENTRY_MAX) },
  }
}

async function gitLog(rt, body, signal, routeOpts) {
  const ref = checkRef(body?.ref)
  const all = ref === undefined
  const limit = checkLimit(body?.limit)
  const offset = checkOffset(body?.offset)
  const q = checkFilter(body?.q, 'q')
  const author = checkFilter(body?.author, 'author')
  const { root, options: opts } = await repoOf(rt, body, signal, { ...routeOpts, ref })
  const args = ['-z', '--topo-order', `--max-count=${limit + 1}`, `--skip=${offset}`, `--format=${LOG_FORMAT}`]
  if (q !== undefined || author !== undefined) args.push('--fixed-strings', '-i')
  // `--grep` searches the full commit message (subject and body), case-insensitively.
  if (q !== undefined) args.push(`--grep=${q}`)
  if (author !== undefined) args.push(`--author=${author}`)
  const isShortRef = !all && ref !== 'HEAD' && !ref.startsWith('refs/')
  const refScopes = ['refs/heads', 'refs/remotes', 'refs/tags']
  if (
    isShortRef
    && ref !== 'heads' && ref !== 'remotes' && ref !== 'tags'
    && !ref.startsWith('heads/') && !ref.startsWith('remotes/') && !ref.startsWith('tags/')
  ) {
    refScopes.push(`refs/${ref}`)
  }
  const [refMapText, headRaw] = await runParallel(signal, (parallelSignal) => {
    const parallelOpts = { ...opts, signal: parallelSignal }
    return Promise.all([
      runGit(root, 'for-each-ref', [`--format=${REF_MAP_FORMAT}`, ...refScopes], 'quick', parallelOpts),
      tryGit(root, 'rev-parse', ['--verify', '--quiet', 'HEAD'], 'quick', parallelOpts),
    ])
  })
  let revision = ref
  if (isShortRef) {
    const candidates = new Set([`refs/${ref}`, `refs/heads/${ref}`, `refs/tags/${ref}`, `refs/remotes/${ref}`, `refs/remotes/${ref}/HEAD`])
    const matches = [...new Set(lines(refMapText).map(line => line.split('\0')[2]).filter(name => candidates.has(name)))]
    if (matches.length > 1) throw invalid('That ref name is ambiguous; use its full name (for example refs/heads/main)')
    revision = matches[0] ?? ref
  }
  args.push(all ? '--all' : revision, '--')
  const logOut = await logText(root, args, ref, opts)
  const rows = parseCommits(logOut, buildRefMap(refMapText), stripLineEndings(headRaw ?? ''))
  const hasMore = rows.length > limit
  return { root, ref: all ? 'all' : ref, limit, offset, hasMore, commits: hasMore ? rows.slice(0, limit) : rows }
}

async function gitCommit(rt, body, signal, routeOpts) {
  const sha = checkSha(body?.sha)
  const { root, options: opts } = await repoOf(rt, body, signal, { ...routeOpts, ref: sha })
  const verified = stripLineEndings((await tryGit(root, 'rev-parse', ['--verify', '--quiet', `${sha}^{commit}`], 'quick', opts, { allowNonCommit: true })) ?? '')
  if (verified === '') throw notFound('Unknown commit')
  const [meta, numstat, branchText, tagText] = await runParallel(signal, (parallelSignal) => {
    const parallelOpts = { ...opts, signal: parallelSignal }
    return Promise.all([
      runGit(root, 'show', ['-s', `--format=${COMMIT_FORMAT}`, verified, '--'], 'heavy', parallelOpts),
      // A merge prints a combined diff, which has no numstat rows at all; the first parent
      // is the diff the panel means to show. `-z` avoids C-quoting and preserves tabs/newlines/renames.
      runGit(root, 'show', ['--numstat', '-z', '--format=', '--root', '--first-parent', '--no-ext-diff', '--no-textconv', verified, '--'], 'heavy', parallelOpts),
      runGit(root, 'for-each-ref', ['--format=%(refname:lstrip=2)', `--contains=${verified}`, 'refs/heads'], 'quick', parallelOpts),
      runGit(root, 'tag', ['--contains', verified, '--no-column'], 'quick', parallelOpts),
    ])
  })
  const [
    fullSha, short, parents, authorName, authorEmail, authorDate,
    committerName, committerEmail, committerDate, subject, ...bodyParts
  ] = meta.split('\0')
  const files = parseNumstat(numstat)
  return {
    sha: fullSha,
    short,
    parents: parents === '' ? [] : parents.split(' '),
    authorName,
    authorEmail,
    authorDate,
    committerName,
    committerEmail,
    committerDate,
    subject,
    body: bodyParts.join('\0').replace(/^(?:\r?\n)+/, '').replace(/(?:\r?\n)+$/, ''),
    files,
    stats: {
      files: files.length,
      insertions: files.reduce((sum, file) => sum + (file.added ?? 0), 0),
      deletions: files.reduce((sum, file) => sum + (file.deleted ?? 0), 0),
    },
    branches: names(branchText),
    tags: names(tagText),
  }
}

export function gitRoutes(rt, options = {}) {
  const routeOpts = {
    platform: typeof options?.platform === 'string' ? options.platform : process.platform,
    ...(typeof options?.readdir === 'function' ? { readdirFn: options.readdir } : {}),
    ...(typeof options?.lstat === 'function' ? { lstatFn: options.lstat } : {}),
    ...(options?.env !== undefined ? { env: options.env } : {}),
  }
  const route = handler => ({
    readOnly: true,
    handler: async ({ body, signal, remote }) => {
      // The transport already refuses these endpoints from a phone or a remote window;
      // an in-process call that claims to be remote must fail the same way.
      if (remote) throw refused('Git history is only available on this computer')
      signal?.throwIfAborted?.()
      await rt.load?.()
      signal?.throwIfAborted?.()
      return await handler(body ?? {}, signal)
    },
  })
  return {
    'git-repo': route((body, signal) => gitRepo(rt, body, signal, routeOpts)),
    'git-log': route((body, signal) => gitLog(rt, body, signal, routeOpts)),
    'git-commit': route((body, signal) => gitCommit(rt, body, signal, routeOpts)),
  }
}
