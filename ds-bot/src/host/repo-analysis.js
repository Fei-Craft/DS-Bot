// Repository x-ray: read-only analysis endpoints for the `/api/bot` channel. A sidebar
// plugin cannot run git or reach the network, so the host reads the repositories a
// conversation is already allowed to work in and answers with the aggregated views.
// The analysis code under ./repo-analysis/ is adapted from repo-xray (MIT, see NOTICE).
import { createHash } from 'node:crypto'
import { constants, readFileSync } from 'node:fs'
import { lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import { homedir, userInfo } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { within } from './folders.js'
import { threadCurrentOfPart, threadOfPart } from './threads.js'
import { buildModel, buildReport, fileDetail, personDetail, search } from './repo-analysis/analyze.js'
import { buildDescs, mapView, pickDescFiles } from './repo-analysis/codemap.js'
import { buildTechStack, pickManifests } from './repo-analysis/techstack.js'
import { abortedError, createGitRunner, hostError, probeGit } from './repo-analysis/git.js'
import { createFlights } from './repo-analysis/flights.js'

// Building a model is the expensive step; the six read views share it.
const MODEL_TTL_MS = 10 * 60_000
const MAX_MODELS = 4
const GIT_PROBE_TTL_MS = 60_000
// Discovery bounds: one level of subdirectories under each authorized root.
const MAX_REPOS = 20
const MAX_SUBDIRS = 200
const SKIP_DIR = /^(node_modules|vendor|third_party|3rdparty|dist|build|out|target|coverage|__pycache__|Pods|bower_components)$/i
// Manifest and README blobs read for directory descriptions and the tech stack.
const BLOB_FILES_MAX = 400
const SEARCH_LIMIT_MAX = 50
// Bounds for inspecting internal `.git` metadata and transitive `objects/info/alternates`.
const GIT_META_ENTRIES = ['HEAD', 'refs', 'packed-refs', 'reftable', 'objects', 'config', 'config.worktree', 'commondir', 'shallow', 'info']
const GIT_WALK_DEPTH_MAX = 16
const GIT_WALK_ENTRIES_MAX = 16_384
const GIT_OBJECTS_TOP_MAX = 2048
const GIT_OBJECTS_SUB_ENTRIES_MAX = 4096
const GIT_LOOSE_OBJECTS_MAX = 65_536
const GIT_FANOUT_DIR = /^[0-9a-f]{2}$/i
const GIT_ALTERNATES_BYTES_MAX = 256 * 1024
const GIT_ALTERNATES_DEPTH_MAX = 8
const GIT_ALTERNATES_COUNT_MAX = 64
const GIT_POINTER_BYTES_MAX = 64 * 1024
const GIT_CONFIG_BYTES_MAX = 256 * 1024
const GIT_PACKED_REFS_BYTES_MAX = 1024 * 1024
const GIT_CONFIG_INCLUDE_DEPTH_MAX = 10
const GIT_CONFIG_INCLUDE_COUNT_MAX = 64
const SELF_UID = typeof process.getuid === 'function' ? process.getuid() : null
const SELF_GID = typeof process.getgid === 'function' ? process.getgid() : null
const ALLOWED_NSS_SOURCES = new Set(['files', 'systemd'])
const GIT_C_ESCAPES = Object.freeze({
  a: 0x07, b: 0x08, f: 0x0c, n: 0x0a, r: 0x0d, t: 0x09, v: 0x0b, '\\': 0x5c, '"': 0x22,
})

// Verify whether `(username, uid, gid)` is a standard single-member User Private Group (UPG),
// matching OpenSSH / `pam_umask` rules: local NSS sources only (no ldap/sss/nis/compat),
// `/etc/group` defines `gid` with group name === `username` and no other members, and
// `/etc/passwd` assigns primary `gid` solely to `uid` (`username`). Fails closed on any error.
export function isSingleMemberPrivateGroup({ username, uid, gid, etcGroup, etcPasswd, nsswitch } = {}) {
  if (typeof username !== 'string' || username === '' || /[:\s]/.test(username)) return false
  if (!Number.isInteger(uid) || uid < 0 || !Number.isInteger(gid) || gid < 0) return false
  if (typeof etcGroup !== 'string' || etcGroup === '' || typeof etcPasswd !== 'string' || etcPasswd === '') return false

  if (nsswitch !== undefined && nsswitch !== null) {
    if (typeof nsswitch !== 'string') return false
    const seenDb = new Set()
    for (const rawLine of nsswitch.split('\n')) {
      const line = rawLine.replace(/#.*$/, '').trim()
      if (line === '') continue
      const colon = line.indexOf(':')
      if (colon < 0) continue
      const db = line.slice(0, colon).trim().toLowerCase()
      if (db !== 'passwd' && db !== 'group') continue
      seenDb.add(db)
      const rest = line.slice(colon + 1)
      // Reject unclosed NSS action brackets (`[...]`), strip well-formed action blocks.
      let depth = 0
      let cleaned = ''
      for (let i = 0; i < rest.length; i++) {
        const ch = rest[i]
        if (ch === '[') { depth++; continue }
        if (ch === ']') {
          if (depth === 0) return false
          depth--
          cleaned += ' '
          continue
        }
        if (depth === 0) cleaned += ch
      }
      if (depth !== 0) return false
      const sources = cleaned.trim().split(/\s+/).filter(Boolean).map(s => s.toLowerCase())
      if (sources.length === 0 || !sources.includes('files')) return false
      if (sources.some(src => !ALLOWED_NSS_SOURCES.has(src))) return false
    }
    if (!seenDb.has('passwd') || !seenDb.has('group')) return false
  }

  let matchedGroup = false
  for (const rawLine of etcGroup.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('+') || line.startsWith('-')) return false
    const parts = line.split(':')
    if (parts.length < 4) return false
    if (!/^-?\d+$/.test(parts[2])) return false
    if (Number(parts[2]) !== gid) continue
    matchedGroup = true
    if (parts[0] !== username) return false
    const members = parts[3].split(',').map(m => m.trim()).filter(Boolean)
    if (members.some(m => m !== username)) return false
  }
  if (!matchedGroup) return false

  let matchedSelf = false
  for (const rawLine of etcPasswd.split('\n')) {
    const line = rawLine.replace(/\r$/, '').trim()
    if (line === '' || line.startsWith('#')) continue
    if (line.startsWith('+') || line.startsWith('-')) return false
    const parts = line.split(':')
    if (parts.length < 4) return false
    if (!/^-?\d+$/.test(parts[2]) || !/^-?\d+$/.test(parts[3])) return false
    const entryUid = Number(parts[2])
    const entryGid = Number(parts[3])
    if (entryUid === uid && parts[0] !== username) return false
    if (entryGid === gid) {
      if (entryUid !== uid || parts[0] !== username) return false
      matchedSelf = true
    }
  }
  return matchedSelf
}

let cachedPrivateUserGroup
function detectPrivateUserGroup() {
  if (cachedPrivateUserGroup !== undefined) return cachedPrivateUserGroup
  if (SELF_UID === null || SELF_GID === null) {
    cachedPrivateUserGroup = false
    return false
  }
  try {
    const username = userInfo().username
    const etcGroup = readFileSync('/etc/group', 'utf8')
    const etcPasswd = readFileSync('/etc/passwd', 'utf8')
    let nsswitch
    try {
      nsswitch = readFileSync('/etc/nsswitch.conf', 'utf8')
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        cachedPrivateUserGroup = false
        return false
      }
    }
    cachedPrivateUserGroup = isSingleMemberPrivateGroup({
      username,
      uid: SELF_UID,
      gid: SELF_GID,
      etcGroup,
      etcPasswd,
      nsswitch,
    })
  } catch {
    cachedPrivateUserGroup = false
  }
  return cachedPrivateUserGroup
}

const isGitConfigIdentChar = (c) => (
  (c >= 'a' && c <= 'z')
  || (c >= 'A' && c <= 'Z')
  || (c >= '0' && c <= '9')
  || c === '-'
)

// Parse Git config text and extract all `include.path` and `includeIf.*.path` values.
// Returns an array of path strings, or null on malformed syntax or ambiguous control chars
// (such as bare `\r` not followed by `\n`), failing closed.
export function parseGitConfigIncludes(text) {
  const includes = []
  let inInclude = false
  let i = text.charCodeAt(0) === 0xfeff ? 1 : 0
  const n = text.length

  const skipHorizontal = () => {
    while (i < n && (text[i] === ' ' || text[i] === '\t')) i++
  }
  const skipComment = () => {
    while (i < n && text[i] !== '\n') i++
  }

  while (i < n) {
    skipHorizontal()
    if (i >= n) break
    const ch = text[i]
    if (ch === '\n') { i++; continue }
    if (ch === '\r') {
      if (i + 1 < n && text[i + 1] === '\n') { i += 2; continue }
      return null
    }
    if (ch === '#' || ch === ';') { skipComment(); continue }

    if (ch === '[') {
      i++
      let sec = ''
      while (i < n && isGitConfigIdentChar(text[i])) sec += text[i++]
      if (sec === '') return null
      if (i < n && text[i] === '.') {
        i++
        while (i < n && text[i] !== ']' && text[i] !== '\n' && text[i] !== '\r') i++
      } else {
        skipHorizontal()
        if (i < n && text[i] === '"') {
          i++
          let closed = false
          while (i < n && text[i] !== '\n') {
            if (text[i] === '\r') return null
            if (text[i] === '\\') {
              i += 2
              if (i > n) return null
              continue
            }
            if (text[i] === '"') { i++; closed = true; break }
            i++
          }
          if (!closed) return null
          skipHorizontal()
        }
      }
      if (i >= n || text[i] !== ']') return null
      i++
      const lower = sec.toLowerCase()
      inInclude = lower === 'include' || lower === 'includeif'
      continue
    }

    let key = ''
    while (i < n && isGitConfigIdentChar(text[i])) key += text[i++]
    if (key === '') return null
    skipHorizontal()
    const isIncludePath = inInclude && key.toLowerCase() === 'path'
    if (
      i >= n
      || text[i] === '\n'
      || (text[i] === '\r' && i + 1 < n && text[i + 1] === '\n')
      || text[i] === '#'
      || text[i] === ';'
    ) {
      if (isIncludePath) return null
      if (i < n && (text[i] === '#' || text[i] === ';')) skipComment()
      if (i < n && text[i] === '\r') i++
      if (i < n && text[i] === '\n') i++
      continue
    }
    if (text[i] !== '=') return null
    i++
    skipHorizontal()

    let val = ''
    let pendingWs = ''
    let inQuote = false
    while (i < n) {
      const c = text[i]
      if (!inQuote) {
        if (c === '\n') { i++; break }
        if (c === '\r') {
          if (i + 1 < n && text[i + 1] === '\n') { i += 2; break }
          return null
        }
        if (c === '\v' || c === '\f') return null
        if (c === '#' || c === ';') { skipComment(); break }
        if (c === '"') {
          if (pendingWs !== '') { val += pendingWs; pendingWs = '' }
          inQuote = true
          i++
          continue
        }
        if (c === '\\') {
          if (i + 1 < n && text[i + 1] === '\n') { i += 2; continue }
          if (i + 2 < n && text[i + 1] === '\r' && text[i + 2] === '\n') { i += 3; continue }
          if (i + 1 >= n) return null
          if (pendingWs !== '') { val += pendingWs; pendingWs = '' }
          const esc = text[i + 1]
          i += 2
          if (esc === 'n') val += '\n'
          else if (esc === 't') val += '\t'
          else if (esc === 'b') val += '\b'
          else if (esc === '\\' || esc === '"') val += esc
          else if (isIncludePath) return null
          else val += esc
          continue
        }
        if (c === ' ' || c === '\t') {
          if (val !== '' || pendingWs !== '') pendingWs += c
          i++
          continue
        }
        if (pendingWs !== '') { val += pendingWs; pendingWs = '' }
        val += c
        i++
      } else {
        if (c === '\n' || (c === '\r' && i + 1 < n && text[i + 1] === '\n')) return null
        if (c === '"') { inQuote = false; i++; continue }
        if (c === '\\') {
          if (i + 1 < n && text[i + 1] === '\n') { i += 2; continue }
          if (i + 2 < n && text[i + 1] === '\r' && text[i + 2] === '\n') { i += 3; continue }
          if (i + 1 >= n) return null
          const esc = text[i + 1]
          i += 2
          if (esc === 'n') val += '\n'
          else if (esc === 't') val += '\t'
          else if (esc === 'b') val += '\b'
          else if (esc === '\\' || esc === '"') val += esc
          else if (isIncludePath) return null
          else val += esc
          continue
        }
        val += c
        i++
      }
    }
    if (inQuote) return null
    if (isIncludePath) {
      if (val === '' || val.includes('\0')) return null
      includes.push(val)
    }
  }
  return includes
}

async function realBeyondLocal(path) {
  const rest = []
  for (let at = path; ; at = dirname(at)) {
    const found = await realpath(at).catch(() => undefined)
    if (found !== undefined) return { resolved: join(found, ...rest), existing: found }
    if (dirname(at) === at) return { resolved: path, existing: undefined }
    rest.unshift(basename(at))
  }
}

// Unquote a Git C-quoted path line (used in `objects/info/alternates` when a line starts with `"`).
// Returns undefined if the quoting is malformed or contains a NUL byte.
function unquoteGitPath(line) {
  if (!line.startsWith('"')) return line
  if (line.length < 2 || !line.endsWith('"')) return undefined
  const parts = []
  let start = 1
  const end = line.length - 1
  for (let i = 1; i < end; i++) {
    if (line[i] !== '\\') continue
    if (i > start) parts.push(Buffer.from(line.slice(start, i), 'utf8'))
    i++
    if (i >= end) return undefined
    const next = line[i]
    if (Object.hasOwn(GIT_C_ESCAPES, next)) {
      parts.push(Buffer.from([GIT_C_ESCAPES[next]]))
    } else if (next >= '0' && next <= '7') {
      const oct = line.slice(i, i + 3)
      if (!/^[0-7]{3}$/.test(oct)) return undefined
      const val = Number.parseInt(oct, 8)
      if (val > 255) return undefined
      parts.push(Buffer.from([val]))
      i += 2
    } else {
      return undefined
    }
    start = i + 1
  }
  if (end > start) parts.push(Buffer.from(line.slice(start, end), 'utf8'))
  const decoded = Buffer.concat(parts).toString('utf8')
  if (decoded === '' || decoded.includes('\0')) return undefined
  return decoded
}

function parseAlternates(text) {
  const paths = []
  for (const raw of text.split('\n')) {
    const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
    if (line === '' || line.startsWith('#')) continue
    const unquoted = unquoteGitPath(line)
    if (unquoted === undefined || unquoted.includes('\0')) return null
    paths.push(unquoted)
  }
  return paths
}

async function lstatIfPresent(path) {
  try {
    return { present: true, info: await lstat(path) }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { present: false, info: undefined }
    return { present: true, info: undefined }
  }
}

const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const notFound = message => Object.assign(new Error(message), { code: 'bot/not-found' })
const refused = message => Object.assign(new Error(message), { code: 'bot/refused' })

// A stable opaque id for a repository root: the client sends it back, and never learns the path.
const tagOf = root => `ra-${createHash('sha256').update(root).digest('hex').slice(0, 16)}`

// Internals the tests probe without going through a window.
const internals = new WeakMap()
export const repoAnalysisInternalsOf = rt => internals.get(rt)

export function repoAnalysisRoutes(rt, { spawn, findGit, isPrivateUserGroup, listRoot = readdir } = {}) {
  const runner = createGitRunner({ spawn, findGit })
  const privateGroupAllowed = typeof isPrivateUserGroup === 'function' ? isPrivateUserGroup : detectPrivateUserGroup
  // On POSIX, fail closed on directories/files owned by another OS user or world-writable
  // (0o002), and reject group-writable (0o020) entries unless owned by the current user's
  // verified single-member User Private Group (matching OpenSSH / pam_umask). Symlinks
  // themselves always report mode 0o777 on Linux, so mode bits are checked on non-symlinks.
  function isTrustedPosixStat(st) {
    if (st === undefined) return false
    if (SELF_UID === null) return true
    if (Number(st.uid) !== SELF_UID) return false
    if (st.isSymbolicLink()) return true
    const mode = Number(st.mode)
    if ((mode & 0o002) !== 0) return false
    if ((mode & 0o020) !== 0) {
      if (SELF_GID === null || Number(st.gid) !== SELF_GID) return false
      if (!privateGroupAllowed()) return false
    }
    return true
  }
  // The runner owns the git processes it starts; the runtime takes them down with it.
  rt.ctx?.effect?.(() => () => runner.dispose(), 'ds-bot: repo analysis git')
  const models = new Map()
  const modelFlights = createFlights()
  const descsFlights = createFlights()
  const techFlights = createFlights()
  let builds = 0
  let gitProbe
  internals.set(rt, {
    builds: () => builds,
    models: () => models.size,
    flights: () => modelFlights.size() + descsFlights.size() + techFlights.size(),
    running: () => runner.running,
  })

  // ---- the conversation's authorized roots (mirrors side-app.js) ------------

  async function canonicalDir(folder) {
    if (typeof folder !== 'string' || folder === '') return undefined
    return (await rt.realBeyond?.(folder).catch(() => undefined)) ?? (await rt.real?.(folder).catch(() => undefined)) ?? resolve(folder)
  }

  async function workRootOf(session) {
    // A Session's own immutable cwd is authoritative; the session folder wins when the
    // runtime can read it, which can throw where services are missing.
    let folder
    try {
      folder = rt.sessionFolder?.(session)
    } catch {
      folder = undefined
    }
    if (typeof folder !== 'string' || folder === '') folder = session?.header?.cwd
    return canonicalDir(folder)
  }

  async function allowedRootsOf(session, sessionId) {
    const roots = []
    const seen = new Set()
    const add = async (rawDir) => {
      const dir = await canonicalDir(rawDir)
      if (dir === undefined) return
      if (seen.has(dir)) return
      seen.add(dir)
      roots.push(dir)
    }
    const primary = await workRootOf(session)
    if (primary !== undefined) {
      seen.add(primary)
      roots.push(primary)
    }
    const extras = typeof sessionId === 'string' && sessionId !== '' ? (rt.extraDirsOfSession?.(sessionId) ?? []) : []
    for (const dir of extras) await add(dir)
    return roots
  }

  // Every endpoint re-proves the session is a team Bot conversation, exactly as the Side
  // App endpoints do: an unknown session is bot/not-found, a session with no folder bot/invalid.
  async function authorizeSession(rawSessionId) {
    const sessionId = String(rawSessionId ?? '')
    if (sessionId === '') throw invalid('A Session id is needed')
    const past = rt.pastOwners?.get(sessionId)
    const ownerBot = rt.chatOwners?.get(sessionId) ?? past?.botId
    if (
      rt.roomOf?.(sessionId) !== undefined || rt.groupOwners?.has(sessionId) || past?.roomId !== undefined
      || rt.taskOwners?.has(sessionId) || ownerBot === undefined
    ) throw notFound('Unknown session')
    let authorizingSession = sessionId
    if (past !== undefined) {
      const bot = rt.botOf?.(past.botId)
      if (threadOfPart(bot, sessionId)?.thread === 'task') throw notFound('Unknown session')
      authorizingSession = threadCurrentOfPart(bot, sessionId) ?? rt.chatOf?.(past.botId)
    }
    if (authorizingSession === undefined) throw notFound('Unknown session')
    const agent = await rt.resolveAgent?.(authorizingSession).catch(() => undefined)
    if (agent?.session === undefined) throw notFound('Unknown session')
    const roots = await allowedRootsOf(agent.session, authorizingSession)
    if (roots.length === 0) throw invalid('This conversation has no working folder here')
    return { roots, ownerBot }
  }

  // ---- discovery -------------------------------------------------------------

  // A directory this conversation may read: inside an authorized root, outside DeepSeek
  // Harness and team data, and not another Bot's private folder. The last two are the checks
  // the Side App endpoints make, with the directory-traversal meaning of `search`.
  async function readable(real, scope) {
    if (!scope.roots.some(root => within(real, root))) return false
    if (await rt.inData?.(real)) return false
    if ((await rt.privateOwnerOf?.(real, { self: scope.ownerBot, search: true })) !== undefined) return false
    return true
  }

  // Verify `real` and every ancestor directory inside the matching authorized root pass
  // POSIX ownership/non-world-writable checks (stopping at the authorized root so shared
  // system parents like `/tmp` with sticky bit are not rejected).
  async function trustedAncestorsInScope(real, scope) {
    const matchingRoots = scope.roots.filter(root => within(real, root))
    if (matchingRoots.length === 0) return false
    const stopRoot = matchingRoots.sort((a, b) => b.length - a.length)[0]
    let cur = real
    for (let steps = 0; steps < 256; steps++) {
      const st = await lstat(cur).catch(() => undefined)
      if (!isTrustedPosixStat(st)) return false
      if (cur === stopRoot) return true
      const parent = dirname(cur)
      if (parent === cur || !within(parent, stopRoot)) return true
      cur = parent
    }
    return false
  }

  async function observeEntry(path, scope, identities, options) {
    const entry = await capturePathIdentity(path, { ...options, scope })
    if (entry === undefined) return undefined
    const { bytes, ...identity } = entry
    const previous = identities.get(path)
    if (previous && !sameIdentity(previous, { ...previous, ...identity })) return undefined
    identities.set(path, { ...previous, ...identity })
    return entry
  }

  // Recursively verify every symlink (and subdirectory) inside a `.git` metadata tree
  // (`refs/`, `reftable/`, `info/`, `objects/info/`, `objects/pack/`) stays inside `scope`.
  async function walkGitMetaDir(dirReal, scope, signal, identities, { maxDepth = GIT_WALK_DEPTH_MAX, maxEntries = GIT_WALK_ENTRIES_MAX } = {}) {
    const visited = new Set([dirReal])
    const stack = [{ dir: dirReal, depth: 0 }]
    let seen = 0
    while (stack.length > 0) {
      if (signal?.aborted) throw abortedError()
      const { dir, depth } = stack.pop()
      const dirStat = await lstat(dir).catch(() => undefined)
      if (!isTrustedPosixStat(dirStat)) return false
      let entries
      try {
        entries = await readdir(dir, { withFileTypes: true })
      } catch (error) {
        if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') continue
        return false
      }
      for (const entry of entries) {
        if (signal?.aborted) throw abortedError()
        seen++
        if (seen > maxEntries) return false
        const full = join(dir, entry.name)
        let isSymlink = entry.isSymbolicLink()
        let isDir = entry.isDirectory()
        if (!isSymlink && !isDir && !entry.isFile()) {
          const info = await lstat(full).catch(() => undefined)
          if (info === undefined) return false
          isSymlink = info.isSymbolicLink()
          isDir = info.isDirectory()
        }
        if (isSymlink) {
          const targetReal = (await observeEntry(full, scope, identities, { required: true }))?.real
          if (targetReal === undefined) return false
          const targetStat = await stat(targetReal).catch(() => undefined)
          if (!isTrustedPosixStat(targetStat)) return false
          if (targetStat.isDirectory()) {
            const key = targetReal
            if (!visited.has(key)) {
              if (depth + 1 > maxDepth) return false
              visited.add(key)
              stack.push({ dir: targetReal, depth: depth + 1 })
            }
          }
        } else if (isDir) {
          const key = full
          if (!visited.has(key)) {
            if (depth + 1 > maxDepth) return false
            visited.add(key)
            stack.push({ dir: full, depth: depth + 1 })
          }
        } else if (SELF_UID !== null) {
          const fileStat = await lstat(full).catch(() => undefined)
          if (!isTrustedPosixStat(fileStat)) return false
        }
      }
    }
    return true
  }

  // Verify `.git/config` and `config.worktree` `[include]` / `[includeIf]` targets transitively
  // BEFORE spawning any git process. Rejects symlinks on config / included files (and symlinked
  // intermediate dirs on relative includes) so Git's logical `cf->path` resolution cannot diverge
  // from realpath, and validates relative includes against both logical and canonical base dirs.
  async function configIncludesInside(configPath, configReal, scope, signal, cfgState) {
    if (signal?.aborted) throw abortedError()
    const key = `${resolve(configPath)}\0${configReal}`
    if (cfgState.visited.has(key)) return true
    if (cfgState.depth > GIT_CONFIG_INCLUDE_DEPTH_MAX || cfgState.count >= GIT_CONFIG_INCLUDE_COUNT_MAX) return false
    const entry = await observeEntry(configPath, scope, cfgState.identities, {
      required: true, hashContent: true, includeBytes: true, noSymlink: true,
    })
    if (entry?.bytes === undefined || entry.real !== configReal) return false
    cfgState.visited.add(key)
    cfgState.count++

    const includes = parseGitConfigIncludes(entry.bytes.toString('utf8'))
    if (includes === null) return false
    const logicalBase = dirname(configPath)
    const realBase = dirname(configReal)
    const bases = logicalBase === realBase ? [realBase] : [logicalBase, realBase]

    for (const rawTarget of includes) {
      if (signal?.aborted) throw abortedError()
      // Fail closed on Git `%(prefix)/` (and any future `%(...)` path interpolation token)
      // as well as `~user/` home-directory expansion.
      if (rawTarget.startsWith('%(')) return false
      let expanded = rawTarget
      if (rawTarget.startsWith('~')) {
        if (rawTarget !== '~' && !rawTarget.startsWith('~/') && !rawTarget.startsWith('~\\')) return false
        expanded = rawTarget === '~' ? homedir() : `${homedir()}/${rawTarget.slice(2)}`
      }
      const absTarget = isAbsolute(expanded)
      for (const base of absTarget ? [''] : bases) {
        if (signal?.aborted) throw abortedError()
        const resolvedPath = absTarget ? expanded : `${base}/${expanded}`
        if (!absTarget && !(await relativeIncludeParentsInside(base, expanded, scope, cfgState.identities))) return false
        const target = await observeEntry(resolvedPath, scope, cfgState.identities, { noSymlink: true })
        if (target === undefined) return false
        if (target.absent) {
          const { resolved, existing } = await realBeyondLocal(resolvedPath)
          if (existing === undefined || !(await readable(resolved, scope))) return false
          if (!(await trustedAncestorsInScope(existing, scope))) return false
          continue
        }
        const targetReal = target.real
        if (!absTarget && resolve(resolvedPath) !== targetReal) return false
        const nextState = {
          visited: cfgState.visited,
          depth: cfgState.depth + 1,
          count: cfgState.count,
          identities: cfgState.identities,
        }
        if (!(await configIncludesInside(resolvedPath, targetReal, scope, signal, nextState))) return false
        cfgState.count = nextState.count
      }
    }
    return true
  }

  async function relativeIncludeParentsInside(base, target, scope, identities) {
    const separators = process.platform === 'win32' ? /[\\/]/ : /\//
    let candidate = base
    for (const part of target.split(separators).slice(0, -1)) {
      if (part === '') continue
      candidate += `/${part}`
      const check = await lstatIfPresent(candidate)
      if (!check.present) return true
      if (check.info === undefined) return false
      if (check.info.isSymbolicLink() && !(await observeEntry(candidate, scope, identities, { required: true }))) return false
    }
    return true
  }

  // Verify an object directory (the repo's own `objects/` or a transitive alternate):
  // - the directory itself is readable inside `scope` and passes POSIX trust checks
  // - top-level entries (`pack`, `info`, fan-out `00`-`ff`, etc.) have no escaping symlinks
  // - loose-object fan-out dirs (`[0-9a-f]{2}`) contain only regular files within the entry cap
  // - `info/` and `pack/` subtrees have no escaping symlinks
  // - `info/alternates` (if present) only names existing directories inside `scope`, followed transitively
  async function objectsDirInside(objectsReal, scope, signal, altState) {
    if (signal?.aborted) throw abortedError()
    const key = objectsReal
    if (altState.visited.has(key)) return true
    if (altState.depth > GIT_ALTERNATES_DEPTH_MAX || altState.count >= GIT_ALTERNATES_COUNT_MAX) return false
    const info = await stat(objectsReal).catch(() => undefined)
    if (!isTrustedPosixStat(info) || !info.isDirectory()) return false
    if (!(await readable(objectsReal, scope))) return false
    if (!(await trustedAncestorsInScope(objectsReal, scope))) return false
    altState.visited.add(key)
    altState.count++

    let topEntries
    try {
      topEntries = await readdir(objectsReal, { withFileTypes: true })
    } catch {
      return false
    }
    if (topEntries.length > GIT_OBJECTS_TOP_MAX) return false
    let looseSeen = 0
    for (const entry of topEntries) {
      if (signal?.aborted) throw abortedError()
      const full = join(objectsReal, entry.name)
      let isSymlink = entry.isSymbolicLink()
      let isDir = entry.isDirectory()
      if (!isSymlink && !isDir && !entry.isFile()) {
        const st = await lstat(full).catch(() => undefined)
        if (st === undefined) return false
        isSymlink = st.isSymbolicLink()
        isDir = st.isDirectory()
      }
      let fanoutDir
      if (isSymlink) {
        const targetReal = (await observeEntry(full, scope, altState.identities, { required: true }))?.real
        if (targetReal === undefined) return false
        if (GIT_FANOUT_DIR.test(entry.name)) {
          const targetStat = await stat(targetReal).catch(() => undefined)
          if (!isTrustedPosixStat(targetStat)) return false
          if (targetStat.isDirectory()) fanoutDir = targetReal
        }
      } else if (isDir && GIT_FANOUT_DIR.test(entry.name)) {
        const fanoutStat = await lstat(full).catch(() => undefined)
        if (!isTrustedPosixStat(fanoutStat)) return false
        fanoutDir = full
      }
      if (fanoutDir !== undefined) {
        let looseEntries
        try {
          looseEntries = await readdir(fanoutDir, { withFileTypes: true })
        } catch {
          return false
        }
        for (const item of looseEntries) {
          if (signal?.aborted) throw abortedError()
          looseSeen++
          if (looseSeen > GIT_LOOSE_OBJECTS_MAX) return false
          let isRegular = item.isFile()
          if (SELF_UID !== null || (!isRegular && !item.isSymbolicLink() && !item.isDirectory())) {
            const st = await lstat(join(fanoutDir, item.name)).catch(() => undefined)
            isRegular = st !== undefined && isTrustedPosixStat(st) && st.isFile()
          }
          if (!isRegular) return false
        }
      }
    }

    for (const sub of ['info', 'pack']) {
      const subPath = join(objectsReal, sub)
      const subEntry = await observeEntry(subPath, scope, altState.identities)
      if (subEntry === undefined) return false
      if (subEntry.absent) continue
      const subReal = subEntry.real
      const subStat = await stat(subReal).catch(() => undefined)
      if (!isTrustedPosixStat(subStat)) return false
      if (subStat.isDirectory() && !(await walkGitMetaDir(subReal, scope, signal, altState.identities, { maxDepth: 8, maxEntries: GIT_OBJECTS_SUB_ENTRIES_MAX }))) {
        return false
      }
    }

    const altPath = join(objectsReal, 'info', 'alternates')
    const altEntry = await observeEntry(altPath, scope, altState.identities, {
      hashContent: true, includeBytes: true, contentLimit: GIT_ALTERNATES_BYTES_MAX,
    })
    if (altEntry?.absent) return true
    if (altEntry?.bytes === undefined) return false
    const altEntries = parseAlternates(altEntry.bytes.toString('utf8'))
    if (altEntries === null) return false
    for (const rawAlt of altEntries) {
      if (signal?.aborted) throw abortedError()
      const resolvedAlt = isAbsolute(rawAlt) ? rawAlt : resolve(objectsReal, rawAlt)
      const altDirReal = (await observeEntry(resolvedAlt, scope, altState.identities, { required: true }))?.real
      if (altDirReal === undefined) return false
      const nextState = { ...altState, depth: altState.depth + 1 }
      if (!(await objectsDirInside(altDirReal, scope, signal, nextState))) return false
      altState.count = nextState.count
    }
    return true
  }

  async function gitDirInside(dirReal, scope, signal, checkedDirs, identities) {
    const key = dirReal
    if (checkedDirs.has(key)) return true
    const dirStat = await stat(dirReal).catch(() => undefined)
    if (!isTrustedPosixStat(dirStat) || !dirStat.isDirectory()) return false
    if (!(await readable(dirReal, scope))) return false
    if (!(await trustedAncestorsInScope(dirReal, scope))) return false
    checkedDirs.add(key)

    const resolved = new Map()
    for (const name of GIT_META_ENTRIES) {
      if (signal?.aborted) throw abortedError()
      const entryPath = join(dirReal, name)
      const entry = await observeEntry(entryPath, scope, identities, { hashContent: name === 'HEAD', versioned: name === 'shallow' })
      if (entry === undefined) return false
      if (!entry.absent) resolved.set(name, entry.real)
    }

    for (const cfgName of ['config', 'config.worktree']) {
      const cfgReal = resolved.get(cfgName)
      if (cfgReal === undefined) continue
      const cfgPath = join(dirReal, cfgName)
      const cfgState = { visited: new Set(), depth: 0, count: 0, identities }
      if (!(await configIncludesInside(cfgPath, cfgReal, scope, signal, cfgState))) return false
    }

    for (const dirName of ['refs', 'reftable', 'info']) {
      const subReal = resolved.get(dirName)
      if (subReal === undefined) continue
      const subStat = await stat(subReal).catch(() => undefined)
      if (!isTrustedPosixStat(subStat)) return false
      if (subStat.isDirectory() && !(await walkGitMetaDir(subReal, scope, signal, identities))) return false
    }

    const objectsReal = resolved.get('objects')
    if (objectsReal !== undefined) {
      const altState = { visited: new Set(), depth: 0, count: 0, identities }
      if (!(await objectsDirInside(objectsReal, scope, signal, altState))) return false
    }
    return true
  }

  // Resolve `.git` (directory or `gitdir:` file) and `commondir` purely in JS before any
  // git binary is ever spawned, rejecting untrusted owners, world-writable directories,
  // and out-of-scope targets up front.
  async function resolveGitDirsInJs(real, scope, identities) {
    if (!(await observeEntry(real, scope, identities, { required: true }))) return null
    const dotGitPath = join(real, '.git')
    const entry = await observeEntry(dotGitPath, scope, identities, {
      required: true, hashContent: true, includeBytes: true, contentLimit: GIT_POINTER_BYTES_MAX,
    })
    if (entry === undefined) return null

    let gitDirReal
    if (entry.directory) {
      gitDirReal = entry.real
    } else if (entry.bytes !== undefined) {
      const firstLine = entry.bytes.toString('utf8').split('\n')[0].replace(/\r$/, '')
      const match = /^gitdir:[ \t]+(.+)$/.exec(firstLine)
      if (!match) return null
      const rawTarget = match[1]
      if (rawTarget === '' || rawTarget.includes('\0')) return null
      const resolvedGitDir = isAbsolute(rawTarget) ? rawTarget : resolve(real, rawTarget)
      const target = await observeEntry(resolvedGitDir, scope, identities, { required: true })
      if (!target?.directory) return null
      gitDirReal = target.real
    } else {
      return null
    }

    let commonDirReal = gitDirReal
    const commondirPath = join(gitDirReal, 'commondir')
    const cdEntry = await observeEntry(commondirPath, scope, identities, {
      hashContent: true, includeBytes: true, contentLimit: GIT_POINTER_BYTES_MAX,
    })
    if (cdEntry === undefined) return null
    if (!cdEntry.absent) {
      if (cdEntry.bytes === undefined) return null
      const rawCommon = cdEntry.bytes.toString('utf8').replace(/[\r\n]+$/, '')
      if (rawCommon === '' || rawCommon.includes('\0')) return null
      const resolvedCommon = isAbsolute(rawCommon) ? rawCommon : resolve(gitDirReal, rawCommon)
      const target = await observeEntry(resolvedCommon, scope, identities, { required: true })
      if (!target?.directory) return null
      commonDirReal = target.real
    }
    return { gitDirReal, commonDirReal }
  }

  async function capturePathIdentity(path, {
    required = false, hashContent = false, includeBytes = false, noSymlink = false,
    contentLimit = GIT_CONFIG_BYTES_MAX, versioned = false, scope,
  } = {}) {
    let lst
    try {
      lst = await lstat(path, { bigint: true })
    } catch (error) {
      if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
        return required ? undefined : { path, absent: true }
      }
      return undefined
    }
    if (!isTrustedPosixStat(lst) || (noSymlink && lst.isSymbolicLink())) return undefined
    const real = await realpath(path).catch(() => undefined)
    if (real === undefined) return undefined
    const st = await stat(real, { bigint: true }).catch(() => undefined)
    if (st === undefined || !isTrustedPosixStat(st)) return undefined
    if (lst.ino === 0n || st.ino === 0n) return undefined
    if (!lst.isSymbolicLink() && (lst.dev !== st.dev || lst.ino !== st.ino)) return undefined
    if (scope && (!(await readable(real, scope)) || !(await trustedAncestorsInScope(real, scope)))) return undefined
    const identity = { path, absent: false, real, ldev: lst.dev, lino: lst.ino, rdev: st.dev, rino: st.ino, directory: st.isDirectory() }
    if (versioned) identity.version = `${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}:${st.ctimeNs}`
    if (hashContent && st.isFile()) {
      if (st.size > BigInt(contentLimit)) return undefined
      let fd
      try {
        fd = await open(real, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0))
        const opened = await fd.stat({ bigint: true })
        if (!opened.isFile() || !isTrustedPosixStat(opened) || opened.dev !== st.dev || opened.ino !== st.ino) return undefined
        const buffer = Buffer.allocUnsafe(contentLimit + 1)
        let length = 0
        while (length < buffer.length) {
          const { bytesRead } = await fd.read(buffer, length, buffer.length - length, length)
          if (!bytesRead) break
          length += bytesRead
        }
        if (length > contentLimit) return undefined
        const bytes = buffer.subarray(0, length)
        identity.hash = createHash('sha256').update(bytes).digest('hex')
        if (includeBytes) identity.bytes = bytes
      } catch {
        return undefined
      } finally {
        await fd?.close().catch(() => {})
      }
    }
    return identity
  }

  function sameIdentity(expected, current) {
    return current !== undefined && current.absent === expected.absent
      && current.real === expected.real
      && current.ldev === expected.ldev && current.lino === expected.lino
      && current.rdev === expected.rdev && current.rino === expected.rino
      && (expected.hash === undefined || current.hash === expected.hash)
      && (expected.version === undefined || current.version === expected.version)
  }

  async function verifyRepoIdentity(snapshot, scope) {
    for (const expected of snapshot) {
      const current = await capturePathIdentity(expected.path, {
        hashContent: expected.hash !== undefined, versioned: expected.version !== undefined, scope,
      })
      if (!sameIdentity(expected, current)) return false
    }
    return true
  }

  // Pre-fence every directory, metadata entry, config include, and alternate object store in
  // JS before spawning git, capture `(dev, ino)` identity, verify git agrees on `--git-dir`
  // and `--git-common-dir`, and re-verify identity before accepting the repository.
  async function inspectRepo(real, scope, signal) {
    const identities = new Map()
    const pre = await resolveGitDirsInJs(real, scope, identities)
    if (pre === null) return null
    const checkedDirs = new Set()
    if (!(await gitDirInside(pre.gitDirReal, scope, signal, checkedDirs, identities))) return null
    if (!(await gitDirInside(pre.commonDirReal, scope, signal, checkedDirs, identities))) return null
    const snapshot = [...identities.values()]
    if (!(await verifyRepoIdentity(snapshot, scope))) return null

    let out
    try {
      out = await runner.git(['--git-dir', pre.gitDirReal, 'rev-parse', '--git-dir', '--git-common-dir'], { signal, timeout: 20_000 })
    } catch (error) {
      if (error?.code === 'aborted') throw error
      return null
    }
    const dirs = out.split('\n').map(line => line.trim()).filter(Boolean)
    if (dirs.length < 2) return null
    const resolvedGit = await realpath(resolve(dirs[0])).catch(() => undefined)
    const resolvedCommon = await realpath(resolve(dirs[1])).catch(() => undefined)
    if (resolvedGit === undefined || resolvedCommon === undefined) return null
    if (resolvedGit !== pre.gitDirReal || resolvedCommon !== pre.commonDirReal) return null
    if (!(await verifyRepoIdentity(snapshot, scope))) return null
    const shallow = identities.get(join(pre.commonDirReal, 'shallow'))?.version ?? ''
    return { root: real, gitDir: pre.gitDirReal, commonDir: pre.commonDirReal, shallow, snapshot }
  }

  // Only serve materialized views here. Any Git or blob read still requires full inspection.
  // Symbolic and reftable refs fall back to Git when loose and packed-refs cannot prove HEAD.
  async function readPackedRef(packedPath, ref, scope) {
    const entry = await capturePathIdentity(packedPath, {
      scope, noSymlink: true, hashContent: true, includeBytes: true, contentLimit: GIT_PACKED_REFS_BYTES_MAX,
    })
    if (!entry || entry.absent || entry.bytes === undefined) return undefined
    const lines = entry.bytes.toString('utf8').split('\n')
    for (const raw of lines) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (line === '' || line.startsWith('#') || line.startsWith('^')) continue
      const sp = line.indexOf(' ')
      if (sp <= 0) continue
      if (line.slice(sp + 1) !== ref) continue
      const oid = line.slice(0, sp)
      return /^[0-9a-f]{40}([0-9a-f]{24})?$/i.test(oid) ? oid : undefined
    }
    return undefined
  }

  async function cachedView(real, scope, ready) {
    const cached = models.get(real)
    if (!cached || Date.now() - cached.at >= MODEL_TTL_MS || !ready(cached.model)) return
    const { repo, head } = cached
    if (!(await verifyRepoIdentity(repo.snapshot, scope))) return
    const headEntry = await capturePathIdentity(join(repo.gitDir, 'HEAD'), {
      scope, noSymlink: true, hashContent: true, includeBytes: true, contentLimit: 1024,
    })
    let tip = headEntry && !headEntry.absent ? headEntry.bytes?.toString('utf8').trim() : undefined
    if (tip?.startsWith('ref: refs/heads/')) {
      const ref = tip.slice(5)
      if (!/^refs\/heads\/[\w./-]+$/.test(ref) || ref.includes('..')) return
      const looseEntry = await capturePathIdentity(join(repo.commonDir, ref), {
        scope, noSymlink: true, hashContent: true, includeBytes: true, contentLimit: 1024,
      })
      if (looseEntry === undefined) return
      if (!looseEntry.absent) {
        tip = looseEntry.bytes?.toString('utf8').trim()
      } else {
        tip = await readPackedRef(join(repo.commonDir, 'packed-refs'), ref, scope)
      }
    }
    if (tip !== head || models.get(real) !== cached) return
    models.delete(real)
    models.set(real, cached)
    return { ...repo, cachedModel: cached.model }
  }

  // A root that is itself a repository, plus one level of subdirectories that hold one.
  // Every candidate is resolved and re-checked against the authorized roots, so a symlinked
  // directory cannot widen what a conversation may read. When `targetTag` is supplied, only
  // the candidate whose canonical path matches `targetTag` is inspected and discovery stops
  // as soon as it is found.
  async function discover(scope, signal, { targetTag, ready } = {}) {
    const found = []
    const seen = new Set()
    const done = () => found.length >= MAX_REPOS || (targetTag !== undefined && found.length > 0)
    const add = async (dir) => {
      if (done()) return
      const real = await realpath(dir).catch(() => undefined)
      if (real === undefined) return
      if (seen.has(real)) return
      if (!(await readable(real, scope))) return
      if (targetTag !== undefined && tagOf(real) !== targetTag) return
      const hit = ready && await cachedView(real, scope, ready)
      const repo = hit ?? await inspectRepo(real, scope, signal)
      if (repo === null) return
      seen.add(real)
      found.push(repo)
    }
    for (const root of scope.roots) {
      if (signal?.aborted) throw abortedError()
      if (done()) break
      await add(root)
      if (done()) break
      let entries = []
      try {
        entries = await listRoot(root, { withFileTypes: true })
      } catch {
        continue
      }
      let scanned = 0
      for (const entry of entries) {
        if (signal?.aborted) throw abortedError()
        if (done() || scanned >= MAX_SUBDIRS) break
        if (entry.name.startsWith('.') || SKIP_DIR.test(entry.name) || entry.isFile()) continue
        const candidate = join(root, entry.name)
        if (!entry.isDirectory() && !entry.isSymbolicLink()) {
          const info = await lstat(candidate).catch(() => undefined)
          if (!info?.isDirectory() && !info?.isSymbolicLink()) continue
        }
        scanned++
        await add(candidate)
      }
    }
    return found
  }

  async function repoOfTag(tag, scope, signal, ready) {
    if (typeof tag !== 'string' || tag === '') throw invalid('A repository id is needed')
    const repos = await discover(scope, signal, { targetTag: tag, ready })
    const repo = repos[0]
    if (repo === undefined) throw notFound('That repository is not available in this conversation')
    return repo
  }

  // ---- the model cache -------------------------------------------------------

  async function modelOf(repo, scope, signal) {
    const head = (await runner.git(['--git-dir', repo.gitDir, 'rev-parse', 'HEAD'], { signal, timeout: 20_000 })).trim()
    if (head === '') throw refused('This repository has no commits yet')
    if (!(await verifyRepoIdentity(repo.snapshot, scope))) {
      models.delete(repo.root)
      throw refused('The repository changed while it was being analyzed; try again')
    }
    const now = Date.now()
    const cached = models.get(repo.root)
    if (cached !== undefined && cached.head === head && cached.gitDir === repo.gitDir && cached.shallow === repo.shallow && now - cached.at < MODEL_TTL_MS) {
      models.delete(repo.root)
      models.set(repo.root, cached)
      return cached.model
    }
    // Cold cache: every view that asks for this root at this head shares one build.
    const key = `${repo.root}\0${repo.gitDir}\0${head}\0${repo.shallow}`
    let flight = modelFlights.get(key)
    if (flight === undefined) {
      flight = modelFlights.start(key, async (flightSignal) => {
        builds += 1
        const model = await buildModel(repo.root, { signal: flightSignal, run: runner.git, head, gitDir: repo.gitDir })
        // Re-verify the repository identity before caching or returning any data.
        if (!(await verifyRepoIdentity(repo.snapshot, scope))) {
          throw refused('The repository changed while it was being analyzed; try again')
        }
        // Cached with the head the model was built from, and with the time it finished.
        models.delete(repo.root)
        models.set(repo.root, { repo, head: model.head, gitDir: repo.gitDir, shallow: repo.shallow, at: Date.now(), model })
        while (models.size > MAX_MODELS) models.delete(models.keys().next().value)
        return model
      })
    }
    const model = await modelFlights.join(flight, signal)
    if (!(await verifyRepoIdentity(repo.snapshot, scope))) {
      models.delete(repo.root)
      throw refused('The repository changed while it was being analyzed; try again')
    }
    return model
  }

  async function blobsOf(repo, scope, files, signal, { missing } = {}) {
    const oids = [...new Set(files.map(file => file.oid))].slice(0, BLOB_FILES_MAX)
    const blobs = await runner.readBlobs(repo.root, oids, { signal, gitDir: repo.gitDir, missing })
    if (!(await verifyRepoIdentity(repo.snapshot, scope))) {
      models.delete(repo.root)
      throw refused('The repository changed while it was being analyzed; try again')
    }
    return blobs
  }

  async function descsOf(repo, scope, model, signal) {
    if (model.descs !== undefined) return model.descs
    // Descriptions are read once per model; a cancelled caller leaves, and a failed read
    // leaves nothing behind, so the next view tries again.
    const key = `${repo.root}\0${repo.gitDir}\0${model.head}\0${repo.shallow}\0descs`
    let flight = descsFlights.get(key)
    if (flight === undefined) {
      flight = descsFlights.start(key, async (flightSignal) => {
        const files = pickDescFiles(model.tree, { limit: 200 })
        const descs = buildDescs(files, await blobsOf(repo, scope, files, flightSignal))
        model.descs = descs
        return descs
      })
    }
    return descsFlights.join(flight, signal)
  }

  async function techOf(repo, scope, model, signal) {
    if (model.tech !== undefined) return model.tech
    const key = `${repo.root}\0${repo.gitDir}\0${model.head}\0${repo.shallow}\0tech`
    let flight = techFlights.get(key)
    if (flight === undefined) {
      flight = techFlights.start(key, async (flightSignal) => {
        const manifests = pickManifests(model.tree)
        const missing = new Set()
        const blobs = await blobsOf(repo, scope, manifests, flightSignal, { missing })
        const tech = buildTechStack(model.tree, blobs, manifests)
        // In partial clones, a missing manifest blob may become local later without
        // moving HEAD (e.g. sparse-checkout expansion); return the partial view now
        // and only memoize once every selected manifest blob is present.
        if (missing.size === 0) model.tech = tech
        return tech
      })
    }
    return techFlights.join(flight, signal)
  }

  // A plain repository-relative path, or nothing: no absolute path, no `..`, no NUL byte.
  function repoRelative(raw, { empty = false } = {}) {
    const value = typeof raw === 'string' ? raw : ''
    if (value === '') {
      if (empty) return ''
      throw invalid('A file path is needed')
    }
    const bad = () => invalid('That path is not inside the repository')
    if (value.includes('\0') || isAbsolute(value) || /^[A-Za-z]:/.test(value)) throw bad()
    const parts = value.split(process.platform === 'win32' ? /[\\/]/ : '/').filter(part => part !== '' && part !== '.')
    if (parts.length === 0 || parts.some(part => part === '..')) throw bad()
    return parts.join('/')
  }

  // ---- the endpoints ---------------------------------------------------------

  async function repos(body, signal) {
    const scope = await authorizeSession(body.sessionId)
    if (signal?.aborted) throw abortedError()
    const now = Date.now()
    if (gitProbe === undefined || now - gitProbe.at > GIT_PROBE_TTL_MS) gitProbe = { at: now, ok: await probeGit({ signal, findGit }) }
    // The probe can take seconds, and a cached answer skips it: a request cancelled while it
    // ran, or before it started, is refused before any answer, whatever the probe said.
    if (signal?.aborted) throw abortedError()
    if (!gitProbe.ok) return { gitAvailable: false, repos: [] }
    const found = await discover(scope, signal)
    const list = []
    for (const repo of found) {
      if (signal?.aborted) throw abortedError()
      try {
        let head = ''
        try {
          head = (await runner.git(['--git-dir', repo.gitDir, 'rev-parse', 'HEAD'], { signal, timeout: 20_000 })).trim()
        } catch (error) {
          // A repository without commits is still a repository: list it, so the panel can say so.
          if (error?.code !== 'empty') throw error
        }
        let branch = ''
        try {
          branch = (await runner.git(['--git-dir', repo.gitDir, 'symbolic-ref', '--short', '-q', 'HEAD'], { signal, timeout: 20_000 })).trim()
        } catch (error) {
          if (error?.code === 'aborted') throw error
        }
        const refs = await runner.git(['--git-dir', repo.gitDir, 'for-each-ref', '--format=%(refname)', 'refs/heads', 'refs/remotes'], { signal, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 })
        const branches = refs.split('\n').filter(ref => ref && !ref.endsWith('/HEAD')).length
        const commits = head === '' ? 0 : Number((await runner.git(['--git-dir', repo.gitDir, 'rev-list', '--count', head], { signal, timeout: 30_000 })).trim())
        if (!(await verifyRepoIdentity(repo.snapshot, scope))) continue
        list.push({ tag: tagOf(repo.root), name: basename(repo.root), head, branch, branches, commits: Number.isFinite(commits) ? commits : 0 })
      } catch (error) {
        // A cancelled request stops here. Anything else is a repository git refuses to read
        // (another user's directory, for one), which is left out of the list.
        if (error?.code === 'aborted' || signal?.aborted) throw error
      }
    }
    if (signal?.aborted) throw abortedError()
    return { gitAvailable: true, repos: list }
  }

  async function withModel(body, signal, read, ready = () => true) {
    const scope = await authorizeSession(body.sessionId)
    const repo = await repoOfTag(body.tag, scope, signal, ready)
    if (signal?.aborted) throw abortedError()
    return read(repo, scope, repo.cachedModel ?? await modelOf(repo, scope, signal))
  }

  // A git failure carries its own code inside the analysis; the channel answers with the
  // `bot/` code the contract promises.
  const route = read => ({
    readOnly: true,
    handler: async ({ body, signal }) => {
      await rt.load()
      try {
        return await read(body ?? {}, signal)
      } catch (error) {
        throw hostError(error)
      }
    },
  })

  return {
    'repo-analysis-repos': route((body, signal) => repos(body, signal)),
    'repo-analysis-report': route((body, signal) => withModel(body, signal, (repo, scope, model) => buildReport(model))),
    'repo-analysis-map': route(async (body, signal) => {
      // Checked before any git work: a bad request never costs a repository read.
      const focus = repoRelative(body.focus, { empty: true })
      const size = body.size === 'churn' ? 'churn' : 'files'
      const range = ['all', '3', '6', '12'].includes(String(body.range)) ? String(body.range) : 'all'
      const maxBlocks = Number.isInteger(body.maxBlocks) ? Math.max(4, Math.min(80, body.maxBlocks)) : undefined
      return withModel(body, signal, async (repo, scope, model) => {
        const view = mapView(model, { focus, size, range, maxBlocks, descs: await descsOf(repo, scope, model, signal) })
        if (view === null) throw notFound('That folder is not in this repository')
        return view
      }, model => model.descs !== undefined)
    }),
    'repo-analysis-file': route((body, signal) => {
      const path = repoRelative(body.path)
      return withModel(body, signal, (repo, scope, model) => {
        const detail = fileDetail(model, path)
        if (detail === null) throw notFound('That file is not in this repository\'s history')
        return detail
      })
    }),
    'repo-analysis-person': route((body, signal) => {
      const name = typeof body.name === 'string' ? body.name : ''
      if (name === '') throw invalid('A contributor name is needed')
      return withModel(body, signal, (repo, scope, model) => {
        const detail = personDetail(model, name)
        if (detail === null) throw notFound('That contributor is not in this repository')
        return detail
      })
    }),
    'repo-analysis-search': route((body, signal) => {
      const q = typeof body.q === 'string' ? body.q.slice(0, 200) : ''
      const limit = Number.isInteger(body.limit) ? Math.max(1, Math.min(SEARCH_LIMIT_MAX, body.limit)) : 12
      return withModel(body, signal, (repo, scope, model) => search(model, q, { limit }))
    }),
    'repo-analysis-tech': route((body, signal) => withModel(
      body,
      signal,
      (repo, scope, model) => techOf(repo, scope, model, signal),
      model => model.tech !== undefined,
    )),
  }
}
