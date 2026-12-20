// A read-only view of the Git repository behind a Session's working folder, for a
// side-panel commit tree. Every invocation goes through runGit, which runs only the
// subcommands in READ_ONLY_SUBCOMMANDS and always passes --no-optional-locks, so no
// call can refresh the index, lock a ref or write anything to the repository.
import { execFile } from 'node:child_process'
import { lstat, readdir, readFile, readlink, stat } from 'node:fs/promises'
import { homedir } from 'node:os'
import { delimiter, dirname, join, parse, relative, resolve, win32 as win32Path } from 'node:path'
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
const GIT_STORE_MAX_ENTRIES = 20_000
const GIT_ALTERNATES_MAX_DEPTH = 8
const GIT_CONFIG_INCLUDE_MAX_DEPTH = 10
const GIT_CONFIG_INCLUDE_MAX_FILES = 64
const GIT_CONFIG_MAX_BYTES = 2 * 1024 * 1024
const GIT_POINTER_MAX_BYTES = 64 * 1024
const STORE_OUTSIDE = 'That repository keeps its objects outside the working folder'
const GIT_INTERNAL_FILES = ['HEAD', 'config', 'config.worktree', 'commondir', 'gitdir', 'packed-refs', 'index', 'shallow']
const GIT_INTERNAL_DIRS = ['refs', 'reftable', 'info']
const REF_FORBIDDEN_RE = /[\s~^:?*[\\]/
const SHA_RE = /^[0-9a-fA-F]{4,64}$/
const LOG_FORMAT = '%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%D%x1e'
// %b is the body git itself separates from the subject, so a subject that spans several
// lines cannot come back inside it.
const COMMIT_FORMAT = '%H%x1f%h%x1f%P%x1f%an%x1f%ae%x1f%aI%x1f%cn%x1f%ce%x1f%cI%x1f%s%x1f%b'
// for-each-ref has no %x1f atom, so these records are tab separated; a ref name holds no tab.
const BRANCH_FORMAT = '%(refname)\t%(upstream:short)\t%(HEAD)'
const REMOTE_FORMAT = '%(refname)\t%(refname:short)'

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const platformOf = rt => (typeof rt?.platform === 'string' ? rt.platform : process.platform)
const foldKey = (path, platform = process.platform) => (platform === 'win32' ? path.toLowerCase() : path)

const withinRoot = (inner, outer, platform = process.platform) => {
  if (platform === process.platform) return within(inner, outer)
  if (platform === 'win32') {
    const a = inner.toLowerCase()
    const b = outer.toLowerCase()
    return a === b || a.startsWith(b.endsWith('\\') ? b : `${b}\\`)
  }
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

const resolvePathFor = (base, target, platform = process.platform) => (
  platform === 'win32' ? win32Path.resolve(base, target) : resolve(base, target)
)

const dirnameFor = (target, platform = process.platform) => (
  platform === 'win32' ? win32Path.dirname(target) : dirname(target)
)

const joinFor = (base, segment, platform = process.platform) => (
  platform === 'win32' ? win32Path.join(base, segment) : join(base, segment)
)

const parseRootFor = (target, platform = process.platform) => (
  platform === 'win32' ? win32Path.parse(target).root : parse(target).root
)

const splitRelativeSegments = (anchor, target, platform = process.platform) => {
  const rel = platform === 'win32' ? win32Path.relative(anchor, target) : relative(anchor, target)
  if (rel === '') return []
  return rel.split(/[\\/]+/).filter(Boolean)
}

const deepestContainingRoot = (target, roots, platform = process.platform) => {
  let best
  for (const root of roots) {
    if (!withinRoot(target, root, platform)) continue
    if (best === undefined || root.length > best.length) best = root
  }
  return best
}

const ceilingDirsOf = (roots, platform = process.platform) => {
  const seen = new Set()
  const ceilings = []
  for (const root of roots) {
    const parent = dirnameFor(root, platform)
    if (parent === root) continue
    const key = foldKey(parent, platform)
    if (seen.has(key)) continue
    seen.add(key)
    ceilings.push(parent)
  }
  return ceilings
}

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
  '-c', 'core.pager=cat',
  '-c', 'core.sshCommand=false',
  '-c', 'core.askPass=',
  '-c', 'core.alternateRefsCommand=',
  '-c', 'credential.helper=',
  '-c', 'diff.external=',
  '-c', 'diff.submodule=short',
  '-c', 'log.showSignature=false',
  '-c', 'gpg.program=false',
  '-c', 'gpg.openpgp.program=false',
  '-c', 'gpg.x509.program=false',
  '-c', 'gpg.ssh.program=false',
  '-c', 'submodule.recurse=false',
  '-c', 'status.submoduleSummary=false',
  '-c', 'gc.auto=0',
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

const neutralizedConfigOverrides = async (dir, { ceilingDirs = [], signal } = {}) => {
  signal?.throwIfAborted?.()
  const { timeout, maxBuffer } = WEIGHTS.quick
  try {
    const { stdout } = await execFileAsync('git', [
      ...SAFE_GIT_ARGS,
      '-C', dir,
      'config', '--includes', '-z', '--name-only', '--get-regexp', EXEC_CONFIG_RE,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer,
      env: gitEnv([], { ceilingDirs }),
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
    // `git config --get-regexp` exits 1 with empty stderr when no keys match.
    if (error?.code === 1 && error?.killed !== true && String(error?.stderr ?? '') === '') return []
    const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'
    throw Object.assign(new Error(`git config ${timedOut ? 'timed out' : 'failed'}`), {
      code: 'bot/refused',
      gitTimedOut: timedOut,
    })
  }
}

const runGit = async (dir, subcommand, args, weight = 'quick', { configOverrides = [], ceilingDirs = [], signal } = {}) => {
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
      '-C', dir, subcommand, ...args,
    ], {
      encoding: 'utf8',
      windowsHide: true,
      timeout,
      maxBuffer,
      env: gitEnv(configOverrides, { ceilingDirs }),
      ...(signal ? { signal } : {}),
    })
    return stdout
  } catch (error) {
    if (isAbortError(error, signal)) {
      signal?.throwIfAborted?.()
      throw error
    }
    // stderr can name paths outside the allowed roots and remotes that carry credentials.
    const timedOut = error?.killed === true || error?.code === 'ETIMEDOUT'
    throw Object.assign(new Error(`git ${subcommand} ${timedOut ? 'timed out' : 'failed'}`), {
      code: 'bot/refused',
      gitTimedOut: timedOut,
    })
  }
}

// A read that fails without timing out: an unborn HEAD, an unknown object, a folder that
// is no repository. The caller decides what that failure means.
const tryGit = async (dir, subcommand, args, weight, options) => {
  try {
    return await runGit(dir, subcommand, args, weight, options)
  } catch (error) {
    if (error?.gitTimedOut === true || isAbortError(error, options?.signal)) throw error
    return undefined
  }
}

// A repository whose branch has no commit yet makes log exit 128 whatever ref is asked
// for; that is an empty history, not a failure. Any other failure stays a failure.
const logText = async (root, args, options) => {
  try {
    return await runGit(root, 'log', args, 'medium', options)
  } catch (error) {
    if (error?.gitTimedOut === true || isAbortError(error, options?.signal)) throw error
    const head = await tryGit(root, 'rev-parse', ['--verify', '--quiet', 'HEAD'], 'quick', options)
    if ((head?.trim() ?? '') === '') return ''
    throw error
  }
}

const realPathOf = async (rt, path) => {
  for (const resolveReal of [rt.realBeyond, rt.real]) {
    try {
      const found = await resolveReal?.call(rt, path)
      if (typeof found === 'string' && found !== '') return found
    } catch { /* the next resolver, then the path as written */ }
  }
  return platformOf(rt) === 'win32' ? win32Path.resolve(path) : resolve(path)
}

const canonicalDir = async (rt, folder) => {
  if (typeof folder !== 'string' || folder === '') return undefined
  return await realPathOf(rt, folder)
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

// Every folder this request may read from: the Session's working root first, then its
// extra project folders. The host's own resolver answers this without waking a cold
// agent, and it understands group chats, parts and Classic sessions.
const rootsOf = async (rt, sessionId) => {
  if (typeof rt.resolveWorkspaceRoots !== 'function') throw refused('This build cannot resolve a working folder')
  // An id no Session, Bot, room, Classic Agent or task owns is not a Session: the host's
  // resolver would quietly answer with the team folder for it.
  const owned = sessionId === undefined || sessionId === ''
    || rt.selfOf?.(sessionId) !== undefined
    || rt.botOf?.(sessionId) !== undefined
    || rt.roomOf?.(sessionId) !== undefined
    || rt.agentOf?.(sessionId) !== undefined
    || rt.ctx?.sessions?.get?.(sessionId) !== undefined
    || rt.groupOwners?.has?.(sessionId) === true
    || rt.taskOwners?.has?.(sessionId) === true
    || rt.pastOwners?.has?.(sessionId) === true
  if (!owned) throw notFound('Unknown session')
  const entries = await rt.resolveWorkspaceRoots(sessionId, { allowMissingPrimary: true })
  const platform = platformOf(rt)
  const roots = []
  const seen = new Set()
  for (const entry of entries ?? []) {
    const dir = await canonicalDir(rt, entry?.path)
    if (dir === undefined || seen.has(foldKey(dir, platform))) continue
    seen.add(foldKey(dir, platform))
    roots.push(dir)
  }
  return { roots, self: selfOf(rt, sessionId) }
}

// One fence for every path a read touches: inside an authorised root, out of the host's
// own data, and not a private Bot's folder.
const assertReadable = async (rt, roots, self, target, outside) => {
  const platform = platformOf(rt)
  if (typeof target !== 'string' || target === '') throw refused(outside)
  if (!roots.some(root => withinRoot(target, root, platform))) throw refused(outside)
  const protectedData = typeof rt.isProtectedData === 'function'
    ? await rt.isProtectedData(target)
    : await rt.inData?.(target)
  if (protectedData === true) throw refused('That path is inside DeepSeek Harness or team data, which cannot be read here')
  if (typeof rt.privateOwnerOf === 'function' && await rt.privateOwnerOf(target, { self }) !== undefined) {
    throw refused('That path belongs to a private Bot and cannot be read here')
  }
}

const resolveInRoot = async (rt, root, self, raw) => {
  const input = String(raw ?? '').trim()
  if (input === '') throw invalid('No folder named')
  if (input.includes('\0')) throw invalid('Invalid folder path')
  if (/^[a-z][a-z0-9+.-]*:/i.test(input) && !/^[a-z]:[\\/]/i.test(input)) throw invalid('Give a workspace folder path, not a URL')
  const platform = platformOf(rt)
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
  const checked = await assertEntryReadable(rt, [root], self, candidate, outside, { requireInsideEvenIfMissing: true })
  return checked?.real ?? candidate
}

const resolveInAllowedRoots = async (rt, roots, self, raw) => {
  let lastError
  for (const root of roots) {
    try {
      return await resolveInRoot(rt, root, self, raw)
    } catch (error) {
      // The root that actually holds the path gives the most specific reason.
      lastError = error
    }
  }
  throw lastError ?? refused('That path leaves the working folder')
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

const assertEntryReadable = async (rt, roots, self, candidate, outside = STORE_OUTSIDE, { requireInsideEvenIfMissing = false } = {}) => {
  const platform = platformOf(rt)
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
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
          if (hops > 0 || requireInsideEvenIfMissing || anchor === undefined) {
            await assertReadable(rt, roots, self, cur, outside)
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
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
            const remaining = segments.slice(index + 1)
            const missingTarget = remaining.length === 0
              ? next
              : joinFor(next, remaining.join(platform === 'win32' ? '\\' : '/'), platform)
            if (hops > 0 || requireInsideEvenIfMissing || anchor === undefined) {
              await assertReadable(rt, roots, self, missingTarget, outside)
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
          const tail = remaining.join(platform === 'win32' ? '\\' : '/')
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
    const real = await realPathOf(rt, cur)
    await assertReadable(rt, roots, self, real, outside)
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
          pendingSpace += c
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

    if ((section === 'include' || section === 'includeif') && key === 'path') {
      entries.push({ kind: 'include', value })
    } else if (section === 'core' && !hasSubsection && key === 'worktree') {
      entries.push({ kind: 'worktree', value })
    } else if (section === 'core' && !hasSubsection && (key === 'attributesfile' || key === 'excludesfile')) {
      entries.push({ kind: 'path', value })
    } else if (section === 'mailmap' && !hasSubsection && key === 'file') {
      entries.push({ kind: 'path', value })
    }
  }
  return entries
}

const expandGitConfigPath = (raw, baseDir, platform) => {
  if (typeof raw !== 'string' || raw === '' || raw.includes('\0')) throw refused(STORE_OUTSIDE)
  if (raw === '~') return homedir()
  if (raw.startsWith('~/') || raw.startsWith('~\\')) {
    return resolvePathFor(homedir(), raw.slice(2), platform)
  }
  if (raw.startsWith('~')) throw refused(STORE_OUTSIDE)
  if (isWindowsDeviceNamespace(raw, platform)) throw refused(STORE_OUTSIDE)
  if (isUncLike(raw, platform)) return win32Path.resolve(baseDir, raw)
  return resolvePathFor(baseDir, raw, platform)
}

const assertGitConfigFileReadable = async (rt, roots, self, configPath, state) => {
  const { gitDir, foundTop, depth, seenFiles, fileBudget, signal } = state
  signal?.throwIfAborted?.()
  if (depth > GIT_CONFIG_INCLUDE_MAX_DEPTH) throw refused(STORE_OUTSIDE)
  const platform = platformOf(rt)
  const checked = await assertEntryReadable(rt, roots, self, configPath, STORE_OUTSIDE, { requireInsideEvenIfMissing: depth > 0 })
  if (checked === null) return
  if (!checked.isFile || checked.size > GIT_CONFIG_MAX_BYTES) throw refused(STORE_OUTSIDE)
  const key = foldKey(checked.real, platform)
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
      const resolved = expandGitConfigPath(entry.value, dirnameFor(checked.real, platform), platform)
      assertSafeCandidateBeforeRealpath(resolved, roots, platform, STORE_OUTSIDE)
      await assertGitConfigFileReadable(rt, roots, self, resolved, {
        ...state,
        depth: depth + 1,
      })
    } else if (entry.kind === 'worktree') {
      if (typeof entry.value !== 'string' || entry.value === '') throw refused(STORE_OUTSIDE)
      const resolved = expandGitConfigPath(entry.value, gitDir, platform)
      const wtChecked = await assertEntryReadable(rt, roots, self, resolved, 'That repository reaches outside the working folder', { requireInsideEvenIfMissing: true })
      if (wtChecked === null || !wtChecked.isDir) throw refused('That repository reaches outside the working folder')
    } else if (entry.kind === 'path') {
      if (entry.value === '') continue
      if (typeof entry.value !== 'string') throw refused(STORE_OUTSIDE)
      const resolved = expandGitConfigPath(entry.value, foundTop ?? gitDir, platform)
      await assertEntryReadable(rt, roots, self, resolved, STORE_OUTSIDE, { requireInsideEvenIfMissing: true })
    }
  }
}

const assertDirTreeReadable = async (rt, roots, self, rootDir, visitedDirs, budget, signal) => {
  const platform = platformOf(rt)
  const stack = [{ dir: rootDir, depth: 0 }]
  while (stack.length > 0) {
    signal?.throwIfAborted?.()
    const { dir, depth } = stack.pop()
    if (depth > GIT_STORE_MAX_DEPTH) throw refused(STORE_OUTSIDE)
    const key = foldKey(dir, platform)
    if (visitedDirs.has(key)) continue
    visitedDirs.add(key)
    let entries
    try {
      entries = await readdir(dir, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
      throw refused(STORE_OUTSIDE)
    }
    for (const entry of entries) {
      budget.entries += 1
      if (budget.entries > GIT_STORE_MAX_ENTRIES) throw refused(STORE_OUTSIDE)
      const full = joinFor(dir, entry.name, platform)
      if (entry.isSymbolicLink()) {
        // Symlinks inside `.git/{refs,reftable,info,objects}` must stay strictly inside
        // the validated internal subtree and never redirect directory traversal out into
        // the workspace or outside allowed roots.
        const checked = await assertEntryReadable(rt, roots, self, full, STORE_OUTSIDE, { requireInsideEvenIfMissing: true })
        if (checked === null || checked.isDir || !withinRoot(checked.real, rootDir, platform)) {
          throw refused(STORE_OUTSIDE)
        }
      } else if (entry.isDirectory()) {
        if (depth + 1 > GIT_STORE_MAX_DEPTH) throw refused(STORE_OUTSIDE)
        stack.push({ dir: full, depth: depth + 1 })
      }
    }
  }
}

const assertObjectStoreReadable = async (rt, roots, self, objectDir, state) => {
  const { visitedStores, visitedDirs, budget, depth, storeDir, foundTop, signal } = state
  signal?.throwIfAborted?.()
  if (depth > GIT_ALTERNATES_MAX_DEPTH) throw refused(STORE_OUTSIDE)
  const platform = platformOf(rt)
  assertSafeCandidateBeforeRealpath(objectDir, roots, platform, STORE_OUTSIDE)
  const checked = await assertEntryReadable(rt, roots, self, objectDir, STORE_OUTSIDE, { requireInsideEvenIfMissing: depth > 0 })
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
    await assertDirTreeReadable(rt, roots, self, realObjects, visitedDirs, budget, signal)
  }
  const alternatesPath = joinFor(realObjects, join('info', 'alternates'), platform)
  const altEntry = await assertEntryReadable(rt, roots, self, alternatesPath, STORE_OUTSIDE)
  if (altEntry === null) return
  if (!altEntry.isFile) throw refused(STORE_OUTSIDE)
  const rawAlternates = await readBoundedText(altEntry.real, GIT_CONFIG_MAX_BYTES)
  for (const rawLine of rawAlternates.split('\n')) {
    signal?.throwIfAborted?.()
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

const hasControlChar = (text) => {
  for (let index = 0; index < text.length; index += 1) {
    const code = text.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const assertRefPathReadable = async (rt, roots, self, storeDirs, ref, signal) => {
  if (ref === undefined || ref === 'all') return
  const platform = platformOf(rt)
  for (const storeDir of storeDirs) {
    let curRef = ref
    for (let hops = 0; hops < SYMREF_MAX_HOPS; hops += 1) {
      signal?.throwIfAborted?.()
      const candidate = joinFor(storeDir, curRef, platform)
      const checked = await assertEntryReadable(rt, roots, self, candidate, STORE_OUTSIDE)
      if (checked === null) break
      if (checked.isDir || !withinRoot(checked.real, storeDir, platform)) {
        throw refused(STORE_OUTSIDE)
      }
      if (!checked.isFile) throw refused(STORE_OUTSIDE)
      const raw = await readBoundedText(checked.real, GIT_POINTER_MAX_BYTES)
      if (!raw.startsWith('ref:')) break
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
        || hasControlChar(nextRef)
        || REF_FORBIDDEN_RE.test(nextRef)
      ) {
        throw refused(STORE_OUTSIDE)
      }
      curRef = nextRef
      if (hops === SYMREF_MAX_HOPS - 1) throw refused(STORE_OUTSIDE)
    }
  }
}

const assertGitStoreReadable = async (rt, roots, self, storeDirs, { foundTop, ref, signal } = {}) => {
  const platform = platformOf(rt)
  const seenStoreDirs = new Set()
  const uniqueStoreDirs = []
  const visitedStores = new Set()
  const visitedDirs = new Set()
  const budget = { entries: 0 }
  const seenConfigFiles = new Set()
  const configBudget = { count: 0 }
  for (const storeDir of storeDirs) {
    signal?.throwIfAborted?.()
    const key = foldKey(storeDir, platform)
    if (seenStoreDirs.has(key)) continue
    seenStoreDirs.add(key)
    uniqueStoreDirs.push(storeDir)

    // Enumerate all top-level entries of `$GIT_DIR` so arbitrary symlinks (such as
    // `.git/EVIL`, `.git/evil_dir`, or split-index `.git/sharedindex.<oid>`) are
    // refused before spawning `git`.
    let topEntries
    try {
      topEntries = await readdir(storeDir, { withFileTypes: true })
    } catch {
      throw refused(STORE_OUTSIDE)
    }
    for (const entry of topEntries) {
      signal?.throwIfAborted?.()
      budget.entries += 1
      if (budget.entries > GIT_STORE_MAX_ENTRIES) throw refused(STORE_OUTSIDE)
      if (!entry.isSymbolicLink() || entry.name === 'objects') continue
      const full = joinFor(storeDir, entry.name, platform)
      const checked = await assertEntryReadable(rt, roots, self, full, STORE_OUTSIDE, { requireInsideEvenIfMissing: true })
      if (checked === null || checked.isDir || !withinRoot(checked.real, storeDir, platform)) {
        throw refused(STORE_OUTSIDE)
      }
    }

    for (const file of GIT_INTERNAL_FILES) {
      await assertEntryReadable(rt, roots, self, joinFor(storeDir, file, platform), STORE_OUTSIDE)
    }
    for (const configName of ['config', 'config.worktree']) {
      await assertGitConfigFileReadable(rt, roots, self, joinFor(storeDir, configName, platform), {
        gitDir: storeDir,
        foundTop,
        depth: 0,
        seenFiles: seenConfigFiles,
        fileBudget: configBudget,
        signal,
      })
    }
    for (const dirName of GIT_INTERNAL_DIRS) {
      const checked = await assertEntryReadable(rt, roots, self, joinFor(storeDir, dirName, platform), STORE_OUTSIDE)
      if (checked === null) continue
      // Internal directories (`refs`, `reftable`, `info`) must stay inside `storeDir`
      // so a symlink like `.git/info -> ../..` cannot crawl the workspace.
      if (!withinRoot(checked.real, storeDir, platform)) throw refused(STORE_OUTSIDE)
      if (checked.isDir) await assertDirTreeReadable(rt, roots, self, checked.real, visitedDirs, budget, signal)
    }
    await assertObjectStoreReadable(rt, roots, self, joinFor(storeDir, 'objects', platform), {
      visitedStores,
      visitedDirs,
      budget,
      depth: 0,
      storeDir,
      foundTop,
      signal,
    })
  }
  await assertRefPathReadable(rt, roots, self, uniqueStoreDirs, ref, signal)
}

// Locate and fence `.git`, `gitdir:` pointers, `commondir`, internals, alternates, and
// config `[include]` / `[includeIf]` targets strictly within the allowed root BEFORE
// spawning any `git` subprocess.
const preFenceGitRepo = async (rt, roots, self, dir, signal, { ref } = {}) => {
  const platform = platformOf(rt)
  const matchedRoot = deepestContainingRoot(dir, roots, platform)
  if (matchedRoot === undefined) throw refused('That path leaves the working folder')

  let foundTop
  let dotGitPath
  for (let cur = dir; ; ) {
    signal?.throwIfAborted?.()
    const candidate = joinFor(cur, '.git', platform)
    let info
    try {
      info = await lstat(candidate)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw refused(STORE_OUTSIDE)
      info = null
    }
    if (info !== null) {
      foundTop = cur
      dotGitPath = candidate
      break
    }
    const parent = dirnameFor(cur, platform)
    if (parent === cur || !withinRoot(parent, matchedRoot, platform)) break
    cur = parent
  }

  if (foundTop === undefined) {
    // Check via `lstat` alone (never reading the entry or spawning `git`) whether an
    // enclosing repository exists above the allowed root.
    for (let cur = dirnameFor(matchedRoot, platform); ; ) {
      signal?.throwIfAborted?.()
      if (cur === matchedRoot) break
      const hasParentGit = await lstat(joinFor(cur, '.git', platform)).then(() => true, () => false)
      if (hasParentGit) throw refused('That repository reaches outside the working folder')
      const parent = dirnameFor(cur, platform)
      if (parent === cur) break
      cur = parent
    }
    throw notFound('That folder is not a Git repository')
  }

  const dotGitChecked = await assertEntryReadable(rt, roots, self, dotGitPath, STORE_OUTSIDE, { requireInsideEvenIfMissing: true })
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
      ? win32Path.resolve(foundTop, rawTarget)
      : resolvePathFor(foundTop, rawTarget, platform)
    const targetChecked = await assertEntryReadable(rt, roots, self, resolvedTarget, STORE_OUTSIDE, { requireInsideEvenIfMissing: true })
    if (targetChecked === null || !targetChecked.isDir) throw refused(STORE_OUTSIDE)
    gitDir = targetChecked.real
  } else {
    throw refused(STORE_OUTSIDE)
  }

  const storeDirs = [gitDir]
  const commondirChecked = await assertEntryReadable(rt, roots, self, joinFor(gitDir, 'commondir', platform), STORE_OUTSIDE)
  if (commondirChecked !== null) {
    if (!commondirChecked.isFile) throw refused(STORE_OUTSIDE)
    const rawCommon = (await readBoundedText(commondirChecked.real, GIT_POINTER_MAX_BYTES)).replace(/(?:\r?\n)+$/, '')
    if (rawCommon === '' || rawCommon.includes('\n') || rawCommon.includes('\r') || rawCommon.includes('\0') || isWindowsDeviceNamespace(rawCommon, platform)) {
      throw refused(STORE_OUTSIDE)
    }
    const resolvedCommon = isUncLike(rawCommon, platform)
      ? win32Path.resolve(gitDir, rawCommon)
      : resolvePathFor(gitDir, rawCommon, platform)
    const commonChecked = await assertEntryReadable(rt, roots, self, resolvedCommon, STORE_OUTSIDE, { requireInsideEvenIfMissing: true })
    if (commonChecked === null || !commonChecked.isDir) throw refused(STORE_OUTSIDE)
    storeDirs.push(commonChecked.real)
  }

  await assertGitStoreReadable(rt, roots, self, storeDirs, { foundTop, ref, signal })
  return { foundTop, storeDirs }
}

// The repository behind a request. Without a path it is the session's primary folder. A
// repository whose top level sits above an allowed root would expose history from outside
// it, and a .git symlink, a gitdir: pointer, a linked worktree, internal .git symlinks,
// config [include] directives or objects/info/alternates keep the top level inside while
// reading objects/refs/config outside, so every layer is fenced BEFORE spawning `git`.
const repoOf = async (rt, body, signal, { ref } = {}) => {
  signal?.throwIfAborted?.()
  const sessionId = body?.sessionId
  if (sessionId !== undefined && sessionId !== null && typeof sessionId !== 'string') {
    throw invalid('sessionId must be a string')
  }
  const { roots, self } = await rootsOf(rt, sessionId ?? undefined)
  if (roots.length === 0) throw invalid('This conversation has no working folder here')
  const raw = typeof body?.path === 'string' ? body.path.trim() : ''
  const dir = raw === '' ? roots[0] : await resolveInAllowedRoots(rt, roots, self, raw)
  await assertReadable(rt, roots, self, dir, 'That path leaves the working folder')
  if (!(await stat(dir).then(info => info.isDirectory(), () => false))) throw invalid('That path is not a folder')
  const platform = platformOf(rt)
  const preFenced = await preFenceGitRepo(rt, roots, self, dir, signal, { ref })
  const ceilingDirs = ceilingDirsOf(roots, platform)
  const gitOpts = { ceilingDirs, signal }
  const top = (await tryGit(dir, 'rev-parse', ['--show-toplevel'], 'quick', gitOpts))?.trim()
  if (top === undefined || top === '') throw notFound('That folder is not a Git repository')
  assertSafeCandidateBeforeRealpath(top, roots, platform, 'That repository reaches outside the working folder')
  const realTop = await canonicalDir(rt, top)
  await assertReadable(rt, roots, self, realTop, 'That repository reaches outside the working folder')
  const [gitDir, commonDir] = await Promise.all([
    tryGit(dir, 'rev-parse', ['--git-dir'], 'quick', gitOpts),
    tryGit(dir, 'rev-parse', ['--git-common-dir'], 'quick', gitOpts),
  ])
  const storeDirs = []
  for (const store of [gitDir, commonDir]) {
    const value = store?.trim()
    if (value === undefined || value === '') throw refused(STORE_OUTSIDE)
    const candidate = isUncLike(value, platform)
      ? win32Path.resolve(dir, value)
      : resolvePathFor(dir, value, platform)
    assertSafeCandidateBeforeRealpath(candidate, roots, platform, STORE_OUTSIDE)
    const real = await canonicalDir(rt, candidate)
    await assertReadable(rt, roots, self, real, STORE_OUTSIDE)
    storeDirs.push(real)
  }
  const preValidated = new Set(preFenced.storeDirs.map(item => foldKey(item, platform)))
  const extraStores = storeDirs.filter(item => !preValidated.has(foldKey(item, platform)))
  if (extraStores.length > 0) {
    await assertGitStoreReadable(rt, roots, self, extraStores, { foundTop: realTop, ref, signal })
  }
  const configOverrides = await neutralizedConfigOverrides(realTop, gitOpts)
  return { root: realTop, configOverrides, ceilingDirs }
}

const headOf = async (root, options = {}) => {
  const [sha, short, abbrev, symbolic] = await Promise.all([
    tryGit(root, 'rev-parse', ['--verify', '--quiet', 'HEAD'], 'quick', options),
    tryGit(root, 'rev-parse', ['--short', 'HEAD'], 'quick', options),
    tryGit(root, 'rev-parse', ['--abbrev-ref', 'HEAD'], 'quick', options),
    tryGit(root, 'symbolic-ref', ['--quiet', '--short', 'HEAD'], 'quick', options),
  ])
  const head = sha?.trim() ?? ''
  // An unborn HEAD has no commit yet, but it does have a branch name, and that is the
  // only thing the panel can show for it.
  const branch = symbolic?.trim() || abbrev?.trim() || ''
  if (head === '') return { sha: '', short: '', branch }
  return { sha: head, short: short?.trim() ?? '', branch }
}

const lines = text => text.split('\n').filter(line => line !== '')
const names = text => lines(text).map(line => line.trim()).sort()

// `status --porcelain=v1 -z` separates fields with NUL and never quotes a path, so a
// file name may hold anything. A rename or a copy prints its origin path as the next field.
const parseStatus = (text) => {
  const entries = []
  const fields = text.split('\0')
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index]
    if (field.length < 4) continue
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

// `--decorate=full` prints whole ref names, so a local branch is never confused with a
// remote-tracking ref that happens to share its short name.
const parseRefs = (decoration) => {
  // git prints decorations in an order that differs between platforms and versions, so
  // each list is sorted: the panel and its tests can then rely on the answer.
  const refs = { head: false, branches: [], remotes: [], tags: [] }
  for (const entry of decoration.split(', ')) {
    if (entry === '') continue
    if (entry === 'HEAD') {
      refs.head = true
      continue
    }
    const pointsAtHead = entry.startsWith('HEAD -> ')
    const name = pointsAtHead ? entry.slice('HEAD -> '.length) : entry
    if (pointsAtHead) refs.head = true
    if (name.startsWith('refs/heads/')) refs.branches.push(name.slice('refs/heads/'.length))
    else if (name.startsWith('refs/remotes/')) refs.remotes.push(name.slice('refs/remotes/'.length))
    else if (name.startsWith('tag: ')) refs.tags.push(name.slice('tag: '.length).replace(/^refs\/tags\//, ''))
  }
  refs.branches.sort()
  refs.remotes.sort()
  refs.tags.sort()
  return refs
}

const parseCommits = (text) => {
  const commits = []
  for (const record of text.split('\x1e')) {
    const row = record.replace(/^\n+/, '')
    if (row === '') continue
    const [sha, short, parents, authorName, authorEmail, date, subject, decoration = ''] = row.split('\x1f')
    commits.push({
      sha,
      short,
      parents: parents === '' ? [] : parents.split(' '),
      authorName,
      authorEmail,
      date,
      subject,
      refs: parseRefs(decoration),
    })
  }
  return commits
}

const parseNumstat = (text) => {
  const files = []
  for (const line of lines(text)) {
    const [added, deleted, ...rest] = line.split('\t')
    const filePath = rest.join('\t')
    if (filePath === '') continue
    const binary = added === '-' || deleted === '-'
    files.push({ path: filePath, added: binary ? null : Number(added), deleted: binary ? null : Number(deleted), binary })
  }
  return files
}

// Valid Git ref name (git-check-ref-format): allows non-ASCII and `@` (e.g. `feat/中文`,
// `user@host/topic`), while forbidding leading `-`, whitespace, ASCII control chars,
// NUL, `..`, `@{`, `//`, `/.`, `~`, `^`, `:`, `?`, `*`, `[`, and `\`.
const checkRef = (value) => {
  if (value === undefined || value === null || value === '') return 'all'
  if (typeof value !== 'string') throw invalid('ref must be a string')
  const ref = value.trim()
  if (
    ref === ''
    || ref.length > 200
    || ref === '@'
    || ref.startsWith('-')
    || ref.startsWith('/')
    || ref.startsWith('.')
    || ref.endsWith('/')
    || ref.endsWith('.')
    || ref.includes('..')
    || ref.includes('@{')
    || ref.includes('//')
    || ref.includes('/.')
    || hasControlChar(ref)
    || REF_FORBIDDEN_RE.test(ref)
  ) throw invalid('That ref name is not allowed')
  return ref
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
  return value.slice(0, FILTER_MAX)
}

const checkSha = (value) => {
  if (typeof value !== 'string' || !SHA_RE.test(value)) throw invalid('sha must be 4 to 64 hexadecimal characters')
  return value
}

async function gitRepo(rt, body, signal) {
  const { root, configOverrides, ceilingDirs } = await repoOf(rt, body, signal)
  const opts = { configOverrides, ceilingDirs, signal }
  const [head, count, branchText, remoteText, tagText, statusText] = await Promise.all([
    headOf(root, opts),
    runGit(root, 'rev-list', ['--all', '--count'], 'medium', opts),
    runGit(root, 'for-each-ref', [`--format=${BRANCH_FORMAT}`, 'refs/heads'], 'quick', opts),
    runGit(root, 'for-each-ref', [`--format=${REMOTE_FORMAT}`, 'refs/remotes'], 'quick', opts),
    runGit(root, 'tag', ['--list', '--no-column'], 'quick', opts),
    runGit(root, 'status', ['--porcelain=v1', '-z', '--ignore-submodules=all'], 'quick', opts),
  ])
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

async function gitLog(rt, body, signal) {
  const ref = checkRef(body?.ref)
  const limit = checkLimit(body?.limit)
  const offset = checkOffset(body?.offset)
  const q = checkFilter(body?.q, 'q')
  const author = checkFilter(body?.author, 'author')
  const { root, configOverrides, ceilingDirs } = await repoOf(rt, body, signal, { ref })
  const args = ['--topo-order', '--decorate=full', `--max-count=${limit + 1}`, `--skip=${offset}`, `--format=${LOG_FORMAT}`]
  if (q !== undefined || author !== undefined) args.push('--fixed-strings')
  if (q !== undefined) args.push('-i', `--grep=${q}`)
  if (author !== undefined) args.push(`--author=${author}`)
  args.push(ref === 'all' ? '--all' : ref, '--')
  const rows = parseCommits(await logText(root, args, { configOverrides, ceilingDirs, signal }))
  const hasMore = rows.length > limit
  return { root, ref, limit, offset, hasMore, commits: hasMore ? rows.slice(0, limit) : rows }
}

async function gitCommit(rt, body, signal) {
  const sha = checkSha(body?.sha)
  const { root, configOverrides, ceilingDirs } = await repoOf(rt, body, signal)
  const opts = { configOverrides, ceilingDirs, signal }
  const verified = (await tryGit(root, 'rev-parse', ['--verify', '--quiet', `${sha}^{commit}`], 'quick', opts))?.trim()
  if (verified === undefined || verified === '') throw notFound('Unknown commit')
  const [meta, numstat, branchText, tagText] = await Promise.all([
    runGit(root, 'show', ['-s', `--format=${COMMIT_FORMAT}`, verified, '--'], 'heavy', opts),
    // A merge prints a combined diff, which has no numstat rows at all; the first parent
    // is the diff the panel means to show.
    runGit(root, 'show', ['--numstat', '--format=', '--first-parent', '--no-ext-diff', '--no-textconv', verified, '--'], 'heavy', opts),
    runGit(root, 'for-each-ref', ['--format=%(refname:short)', `--contains=${verified}`, 'refs/heads'], 'quick', opts),
    runGit(root, 'tag', ['--contains', verified, '--no-column'], 'quick', opts),
  ])
  const [
    fullSha, short, parents, authorName, authorEmail, authorDate,
    committerName, committerEmail, committerDate, subject, ...bodyParts
  ] = meta.split('\x1f')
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
    body: bodyParts.join('\x1f').replace(/^\s+/, '').replace(/\s+$/, ''),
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

export function gitRoutes(rt) {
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
    'git-repo': route((body, signal) => gitRepo(rt, body, signal)),
    'git-log': route((body, signal) => gitLog(rt, body, signal)),
    'git-commit': route((body, signal) => gitCommit(rt, body, signal)),
  }
}
