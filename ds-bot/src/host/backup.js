// Manifest-driven backup and workspace-safe atomic restore service for DS Bot.
// Reads STORAGE_MANIFEST to include portable entries (moveWithData && !rebuildable)
// while skipping state.lock, temporary files, rebuildable caches/SQLite indexes,
// and secrets.json (unless explicitly opted in with an archive encryption passphrase).
// Uses SQLite VACUUM INTO for consistent WAL-safe snapshots and streaming file-backed ZIP I/O.
import { randomBytes } from 'node:crypto'
import { createWriteStream, existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { chmod, copyFile, cp, mkdir, mkdtemp, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { STORAGE_MANIFEST, SQLITE_SIDECAR_SUFFIXES } from './storage-manifest.js'
import { homeLock, pidAlive, processStartDefault } from './home-lock.js'
import { expandHome, within } from './folders.js'
import { cleanPassphrase, decryptSecrets, encryptSecrets, isEncryptedSecretsFile } from './secrets-crypto.js'
import { replaceFile, writeFileFlushed } from './files.js'
import { bookFile } from './ledger.js'
import { segmentNoteFile } from './store.js'
import { resolvedViewsFile } from './resolved-views.js'
import { sanitizeLogSegment } from './code-mode/output.js'
import { isTailTruncationIssue, parseSessionLogBuffer } from './session-log-repair.js'
import { createZipFile, normalizeZipPath, readZipFile, verifyZipFile } from './zip.js'

export const BACKUP_MANIFEST_VERSION = 1
export const BACKUP_ARCHIVE_PREFIX = 'ds-bot-'
const RESTORE_STAGE_MARK = '.ds-bot-restoring'
const LOCK_STALE_MS = 60_000
const MAX_STATE_ENTRY_BYTES = 64 * 1024 * 1024
const MAX_METADATA_ENTRY_BYTES = 16 * 1024 * 1024
const activeRestoreQueues = new Map()

const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))

const TEMP_NAME_PATTERNS = [
  /\.tmp$/i,
  /\.tmp\./i,
  /\.partial$/i,
  /\.replaced-/i,
  /\.broken-/i,
  /\.import\.lock$/i,
  /^\.ds-bot-/,
]

function isTempFilename(name) {
  return TEMP_NAME_PATTERNS.some(pattern => pattern.test(name))
}

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
}

function realBeyondSync(targetPath) {
  const resolved = resolve(expandHome(targetPath.trim()))
  const rest = []
  for (let at = resolved; ; at = dirname(at)) {
    try {
      const found = realpathSync(at)
      return rest.length > 0 ? join(found, ...rest) : found
    } catch {
      const parent = dirname(at)
      if (parent === at) return resolved
      rest.unshift(basename(at))
    }
  }
}

function foldOverlapPath(p) {
  return process.platform === 'linux' ? p : p.toLowerCase()
}

function pathsOverlap(a, b) {
  if (typeof a !== 'string' || a.trim() === '' || typeof b !== 'string' || b.trim() === '') return false
  const ra = foldOverlapPath(realBeyondSync(a))
  const rb = foldOverlapPath(realBeyondSync(b))
  return within(ra, rb) || within(rb, ra)
}

const SENSITIVE_UNENCRYPTED_BOT_ENTRIES = Object.freeze(new Set([
  '.env',
  'api-tokens.json',
  'mcp.json',
  'phone.json',
  'dsh-remote-auth.json',
  'connectors',
  'secret-refs',
  'secret-files',
]))

const SENSITIVE_UNENCRYPTED_SUBPATHS = Object.freeze([
  'browser-profiles/*/cookies.json',
  'browser-profiles/*/cookies.json.*',
  'browser-profiles/*/Default/Cookies*',
  'browser-profiles/*/Default/Network/Cookies*',
  'browser-profiles/*/Default/Login Data*',
  'memory/pending.json',
])

const OS_JUNK_NAMES = Object.freeze(new Set(['.ds_store', 'thumbs.db']))

const CANONICAL_SESSION_LOG_RE = /^session(?:\.v([1-9]\d*))?\.jsonl(\.zstd)?$/

function parseCanonicalSessionRelPath(relPath) {
  const parts = relPath.split('/')
  if (parts.length !== 4 || parts[0] !== 'sessions') return null
  const [, groupDir, sessionDirName, fileName] = parts
  if (!groupDir || !sessionDirName || !fileName) return null
  if (OS_JUNK_NAMES.has(groupDir.toLowerCase()) || OS_JUNK_NAMES.has(sessionDirName.toLowerCase())) return null
  if (isTempFilename(groupDir) || isTempFilename(sessionDirName)) return null
  const fileMatch = CANONICAL_SESSION_LOG_RE.exec(fileName)
  if (!fileMatch) return null
  return {
    groupDir,
    sessionDirName,
    fileName,
    expectedVersion: fileMatch[1] ? Number(fileMatch[1]) : 0,
    isZstd: Boolean(fileMatch[2]),
  }
}

export function encodeDshSegment(raw) {
  if (typeof raw !== 'string' || raw.length === 0) {
    throw new Error('Session ID cannot be empty')
  }
  if (raw === '.') return '~002E'
  if (raw === '..') return '~002E~002E'
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      out += ch
    } else {
      out += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
    }
  }
  return out
}

function dshProjectKey(cwd) {
  if (typeof cwd !== 'string' || cwd.length === 0) {
    throw new Error('Session header cwd cannot be empty')
  }
  let readable = ''
  let separatorRun = false
  for (let i = 0; i < cwd.length; i += 1) {
    const code = cwd.charCodeAt(i)
    const ch = String.fromCharCode(code)
    if (ch === '/' || ch === '\\' || ch === ':') {
      if (!separatorRun) readable += '-'
      separatorRun = true
    } else if (ch !== '~' && /^[A-Za-z0-9._-]$/.test(ch)) {
      readable += ch
      separatorRun = false
    } else {
      readable += `~${code.toString(16).toUpperCase().padStart(4, '0')}`
      separatorRun = false
    }
  }
  const slug = readable.replace(/^-+/, '') || 'root'
  return `--${slug.slice(0, 251)}--`
}

async function validateStagedSessionFile(filePath, { groupDir, sessionDirName, fileName, expectedVersion, isZstd, archivePath }) {
  let rawBytes
  try {
    rawBytes = await readFile(filePath)
  } catch (err) {
    throw new Error(`Invalid session log "${archivePath}": cannot read staged file (${err?.message ?? err})`)
  }
  let parsed
  try {
    parsed = parseSessionLogBuffer(rawBytes, { compressed: isZstd })
  } catch (err) {
    throw new Error(`Invalid session log "${archivePath}": ${err?.message ?? err}`)
  }
  const rawIssues = Array.isArray(parsed.frameIssues) ? parsed.frameIssues : []
  const fatalIssues = rawIssues.filter(issue => !isTailTruncationIssue(issue))
  if (fatalIssues.length > 0) {
    const first = fatalIssues[0]
    throw new Error(`Invalid session log "${archivePath}": ${first?.message ?? first?.code ?? 'corrupt frames or event records'}`)
  }
  const warnings = rawIssues
    .filter(isTailTruncationIssue)
    .map(issue => `Session log "${archivePath}" has a recoverable truncated tail (${issue.code}): ${issue.message}`)
  const { header } = parsed
  if (!isPlainObject(header) || header.type !== 'session') {
    throw new Error(`Invalid session log "${archivePath}": first line must be a session header with type "session"`)
  }
  if (Object.hasOwn(header, 'sandboxMode') || Object.hasOwn(header, 'approvalPolicy')) {
    throw new Error(`Invalid session log "${archivePath}": session header uses retired policy baseline fields`)
  }
  if (typeof header.id !== 'string' || header.id.length === 0) {
    throw new Error(`Invalid session log "${archivePath}": session header missing non-empty id`)
  }
  const expectedSessionDir = encodeDshSegment(header.id)
  if (expectedSessionDir !== sessionDirName) {
    throw new Error(`Invalid session log "${archivePath}": header id "${header.id}" does not match directory "${sessionDirName}"`)
  }
  const expectedGroupDir = header.cwd === undefined ? '_no-cwd' : dshProjectKey(header.cwd)
  if (expectedGroupDir !== groupDir) {
    throw new Error(`Invalid session log "${archivePath}": header cwd "${String(header.cwd)}" does not match project directory "${groupDir}"`)
  }
  const headerVersion = header.version === undefined ? 0 : header.version
  if (headerVersion !== expectedVersion) {
    throw new Error(`Invalid session log "${archivePath}": header version ${String(headerVersion)} does not match filename "${fileName}"`)
  }
  return { sessionId: header.id, groupDir, sessionDirName, warnings }
}

/**
 * Derive portable backup entries from STORAGE_MANIFEST.
 * Includes entries where `moveWithData === true && rebuildable === false`, excluding
 * `kind === 'prefix'` guards, `secrets.json` (unless opted in with encryption),
 * and plaintext credential/token/cookie stores that are never encrypted in the archive.
 */
export function selectPortableManifestEntries({ includeSessions = true, includeSecrets = false } = {}) {
  const excludedSubpaths = new Set([
    ...SENSITIVE_UNENCRYPTED_BOT_ENTRIES,
    ...SENSITIVE_UNENCRYPTED_SUBPATHS,
  ])
  for (const item of STORAGE_MANIFEST) {
    if (item.rebuildable === true || item.moveWithData === false) {
      if (item.scope === 'bot-home') {
        excludedSubpaths.add(item.name)
        if (item.sqliteSidecars) {
          for (const suffix of SQLITE_SIDECAR_SUFFIXES) {
            excludedSubpaths.add(`${item.name}${suffix}`)
          }
        }
      }
    }
  }

  const portable = []
  for (const item of STORAGE_MANIFEST) {
    if (item.kind === 'prefix') continue
    if (item.moveWithData !== true || item.rebuildable !== false) continue
    // Nested sub-entries (like memory/journal.jsonl or browser-profiles/*/cookies.json)
    // are covered by their parent directory entry unless explicitly excluded.
    if (item.name.includes('/')) continue
    if (item.scope === 'bot-home' && SENSITIVE_UNENCRYPTED_BOT_ENTRIES.has(item.name)) continue
    if (item.scope === 'bot-home' && item.name === 'secrets.json' && !includeSecrets) continue
    if (item.scope === 'dsh-home' && item.name === 'sessions' && !includeSessions) continue
    portable.push(item)
  }

  if (includeSessions) {
    portable.push({
      name: 'attachments',
      scope: 'dsh-home',
      kind: 'dir',
      moveWithData: true,
      rebuildable: false,
    })
  }

  return { portable, excludedSubpaths }
}

/**
 * Check whether another live host holds `<home>/state.lock` (active writer).
 * Mirrors `home-lock.js` liveness semantics: respects `released: true`, uses a 60s
 * heartbeat staleness window, verifies same-host `pidStart` when heartbeat is stale,
 * and conservatively defers on unreadable/half-written fresh lock files.
 */
export function checkBackupDeferral({
  home,
  ownLockToken = null,
  readOnly = false,
  now = Date.now(),
  staleMs = LOCK_STALE_MS,
  processStart = processStartDefault,
  isAlive = pidAlive,
  localHost = hostname(),
  platform = process.platform,
} = {}) {
  if (readOnly === true) {
    return { deferred: true, reason: 'active-writer', detail: 'Host is in read-only mode; another host holds state.lock.' }
  }
  if (home) {
    const lockPath = join(home, 'state.lock')
    let raw
    let st
    try {
      st = statSync(lockPath)
      raw = readFileSync(lockPath, 'utf8')
    } catch (error) {
      if (error?.code === 'ENOENT') return { deferred: false }
      return {
        deferred: true,
        reason: 'active-writer',
        detail: `Unable to read state.lock (${error?.code ?? error?.message ?? 'unknown error'}).`,
      }
    }

    let parsed = null
    try {
      parsed = JSON.parse(raw)
    } catch {
      parsed = null
    }

    const ageMs = now - st.mtimeMs
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      if (ageMs < staleMs) {
        return {
          deferred: true,
          reason: 'active-writer',
          detail: 'state.lock is unreadable or being written; deferring backup.',
        }
      }
      return { deferred: false }
    }

    if (parsed.released === true) {
      return { deferred: false }
    }

    const isOwn = (ownLockToken && parsed.token === ownLockToken)
      || (parsed.host === localHost && parsed.pid === process.pid)
    if (isOwn) {
      return { deferred: false }
    }

    const sameHost = parsed.host === localHost
    let alive = false
    if (!sameHost) {
      alive = ageMs < staleMs
    } else if (isAlive(parsed.pid)) {
      if (ageMs < staleMs) {
        alive = true
      } else if (typeof parsed.pidStart === 'string' && parsed.pidStart !== '') {
        let currentStart
        try {
          const probe = processStart(platform, parsed.pid)
          currentStart = probe === null ? null : (typeof probe === 'string' && probe !== '' ? probe : undefined)
        } catch {
          currentStart = undefined
        }
        if (currentStart === null) alive = false
        else if (currentStart === undefined) alive = isAlive(parsed.pid)
        else alive = currentStart === parsed.pidStart
      }
    }

    if (alive) {
      return {
        deferred: true,
        reason: 'active-writer',
        detail: `Another DS Bot host (pid ${parsed.pid ?? 'unknown'}) holds state.lock.`,
      }
    }
  }
  return { deferred: false }
}

/**
 * Strip machine-local `workspaceId` from a `state.json` snapshot before export.
 */
export function sanitizeStateForBackup(rawState) {
  if (rawState === null || typeof rawState !== 'object' || Array.isArray(rawState)) {
    throw new Error('state.json must be a JSON object')
  }
  const cloned = structuredClone(rawState)
  const hadWorkspaceId = Object.hasOwn(cloned, 'workspaceId')
  delete cloned.workspaceId
  return { state: cloned, hadWorkspaceId }
}

function compileExclusionMatcher(excludedSubpaths, { caseInsensitive = false } = {}) {
  const exact = new Set()
  const patterns = []
  const flags = caseInsensitive ? 'iu' : 'u'
  for (const entry of excludedSubpaths) {
    if (entry.includes('*')) {
      const regexStr = entry
        .split('/')
        .map(seg => (seg === '*'
          ? '[^/]+'
          : seg.split('*').map(part => escapeRegExp(part)).join('[^/]*')))
        .join('/')
      patterns.push(new RegExp(`^${regexStr}$`, flags))
    } else {
      exact.add(caseInsensitive ? entry.toLowerCase() : entry)
    }
  }
  return (relPath) => {
    const candidate = caseInsensitive ? relPath.toLowerCase() : relPath
    return exact.has(candidate) || patterns.some(re => re.test(relPath))
  }
}

function collectDirectoryFiles(rootDir, relBase, zipPrefix, isExcluded, outEntries, warnings = null) {
  if (!existsSync(rootDir)) return
  const entries = readdirSync(rootDir, { withFileTypes: true })
  const inDshSessions = zipPrefix === 'dsh-home' && (relBase === 'sessions' || relBase.startsWith('sessions/'))
  const inDshAttachments = zipPrefix === 'dsh-home' && (relBase === 'attachments' || relBase.startsWith('attachments/'))
  for (const dirent of entries) {
    if (OS_JUNK_NAMES.has(dirent.name.toLowerCase())) continue
    if (isTempFilename(dirent.name)) continue
    const fullPath = join(rootDir, dirent.name)
    const relPath = relBase ? `${relBase}/${dirent.name}` : dirent.name
    if (isExcluded(relPath)) continue
    if (!inDshAttachments && /\.(?:sqlite(?:-wal|-shm|-journal)?|lock)$/i.test(dirent.name)) {
      if (Array.isArray(warnings) && /\.(?:sqlite|lock)$/i.test(dirent.name)) {
        warnings.push(`Skipped SQLite/lock file "${zipPrefix}/${relPath}" during backup.`)
      }
      continue
    }
    if (dirent.isSymbolicLink()) continue
    if (dirent.isDirectory()) {
      collectDirectoryFiles(fullPath, relPath, zipPrefix, isExcluded, outEntries, warnings)
    } else if (dirent.isFile()) {
      if (inDshSessions && parseCanonicalSessionRelPath(relPath) === null) continue
      const st = statSync(fullPath)
      outEntries.push({
        name: `${zipPrefix}/${relPath}`,
        filePath: fullPath,
        size: st.size,
        mtime: st.mtime,
      })
    }
  }
}

/**
 * Create a transactionally consistent standalone snapshot of a SQLite database
 * using `VACUUM INTO`, safe even when the source database is open in WAL mode.
 * Sets a 5s busy_timeout so concurrent live writes/checkpoints do not abort
 * backups with SQLITE_BUSY, and falls back to read-write WAL recovery when
 * `allowRecovery` is true (offline backup with no live writer).
 */
function isSqliteReadonlyError(err) {
  const errcode = err?.errcode
  if (errcode === 8 || errcode === 264 || errcode === 520 || errcode === 776 || errcode === 1032) return true
  const msg = `${err?.errstr ?? ''} ${err?.message ?? ''}`.toLowerCase()
  return msg.includes('readonly') || msg.includes('read-only')
}

function snapshotSqliteDatabase(srcDbPath, snapshotPath, { allowRecovery = false } = {}) {
  const escaped = snapshotPath.replace(/'/g, '\'\'')
  const runVacuum = (readOnly) => {
    const db = new DatabaseSync(srcDbPath, readOnly ? { readOnly: true } : undefined)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      db.exec(`VACUUM INTO '${escaped}'`)
    } finally {
      db.close()
    }
  }
  try {
    runVacuum(true)
  } catch (err) {
    if (!allowRecovery || !isSqliteReadonlyError(err)) throw err
    try { rmSync(snapshotPath, { force: true }) } catch {}
    runVacuum(false)
  }
}

let lastFilenameStamp = ''
let sameStampSeq = 0

export function formatBackupFilename(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const pad = (n, width = 2) => String(n).padStart(width, '0')
  const stamp = `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}-${pad(d.getUTCMilliseconds(), 3)}`
  const nonce = randomBytes(3).toString('hex')
  if (stamp === lastFilenameStamp) {
    sameStampSeq += 1
    return `${BACKUP_ARCHIVE_PREFIX}${stamp}-${sameStampSeq}-${nonce}.zip`
  }
  lastFilenameStamp = stamp
  sameStampSeq = 0
  return `${BACKUP_ARCHIVE_PREFIX}${stamp}-${nonce}.zip`
}

/**
 * Create a verified `.zip` backup archive from `<home>` (bot-home) and `<dshHome>` (dsh-home).
 * Streams files directly to disk via `createZipFile` and verifies via `verifyZipFile`
 * so large workspaces never load all session/memory files into memory at once.
 */
export async function createBackupArchive({
  home,
  dshHome = dirname(resolve(home)),
  includeSessions = true,
  includeSecrets = false,
  passphrase = '',
  vaultPassphrase = '',
  readDecryptedSecrets = null,
  ownLockToken = null,
  readOnly = false,
  skipDeferralCheck = false,
  outputPath = '',
  keepTempFile = false,
  now = new Date(),
} = {}) {
  if (!home) throw new Error('home directory is required for backup')

  if (!skipDeferralCheck) {
    const deferral = checkBackupDeferral({
      home,
      ownLockToken,
      readOnly,
      now: now instanceof Date ? now.getTime() : Number(now),
    })
    if (deferral.deferred) {
      return { deferred: true, reason: deferral.reason, detail: deferral.detail }
    }
  }

  if (includeSecrets) {
    if (typeof passphrase !== 'string' || passphrase.trim().length === 0) {
      throw new Error('Archive passphrase cannot be empty or whitespace-only when including secrets.')
    }
    cleanPassphrase(passphrase)
  }

  const stateFilePath = join(home, 'state.json')
  if (!existsSync(stateFilePath)) {
    throw new Error(`Cannot create backup: state.json is missing in ${home}`)
  }
  const stateFileStat = lstatSync(stateFilePath)
  if (stateFileStat.isSymbolicLink() || !stateFileStat.isFile()) {
    throw new Error(`Cannot create backup: state.json is not a regular file in ${home}`)
  }

  const { portable, excludedSubpaths } = selectPortableManifestEntries({
    includeSessions,
    includeSecrets,
  })
  const isExcluded = compileExclusionMatcher(excludedSubpaths, { caseInsensitive: true })

  const tempWorkDir = await mkdtemp(join(tmpdir(), 'ds-bot-backup-'))
  await chmod(tempWorkDir, 0o700).catch(() => {})

  const zipEntries = []
  let botCount = 0
  let roomCount = 0
  let includedSecrets = false
  let includedSessions = false
  const strippedFields = ['workspaceId']
  const tempFilesToClean = []
  const backupWarnings = []
  let sessionValidationFailed = false
  const backedUpSessionGroups = new Map() // sessionId -> groupDir
  let sessionSnapSeq = 0

  try {
    for (const item of portable) {
      const baseDir = item.scope === 'dsh-home' ? dshHome : home
      const zipPrefix = item.scope === 'dsh-home' ? 'dsh-home' : 'bot-home'
      const fullPath = join(baseDir, item.name)
      if (!existsSync(fullPath)) continue
      const st = lstatSync(fullPath)
      if (st.isSymbolicLink()) continue

      if (item.scope === 'bot-home' && item.name === 'state.json' && st.isFile()) {
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
        const { state: sanitized } = sanitizeStateForBackup(parsed)
        botCount = Object.keys(sanitized.bots ?? {}).length
        roomCount = Object.keys(sanitized.rooms ?? {}).length
        const data = Buffer.from(`${JSON.stringify(sanitized, null, 2)}\n`, 'utf8')
        zipEntries.push({
          name: 'bot-home/state.json',
          data,
          size: data.length,
          mtime: st.mtime,
        })
        continue
      }

      if (item.scope === 'bot-home' && item.name === 'secrets.json' && st.isFile()) {
        if (!includeSecrets) continue
        const parsed = JSON.parse(readFileSync(fullPath, 'utf8'))
        let plaintextPayload
        if (isEncryptedSecretsFile(parsed)) {
          if (typeof vaultPassphrase === 'string' && vaultPassphrase.trim() !== '') {
            plaintextPayload = decryptSecrets(parsed, vaultPassphrase)
          } else if (typeof readDecryptedSecrets === 'function') {
            const supplied = await readDecryptedSecrets()
            if (supplied && typeof supplied === 'object' && !Array.isArray(supplied)) {
              plaintextPayload = supplied
            } else {
              try {
                plaintextPayload = decryptSecrets(parsed, passphrase)
              } catch (err) {
                throw Object.assign(
                  new Error('Cannot decrypt at-rest secrets.json for backup while the secrets vault is locked. Unlock Secrets first (or provide the vault passphrase) to use a separate archive passphrase.'),
                  { code: 'bot/secrets-locked', cause: err },
                )
              }
            }
          } else {
            plaintextPayload = decryptSecrets(parsed, passphrase)
          }
        } else {
          plaintextPayload = parsed
        }
        const archivePayload = encryptSecrets(plaintextPayload, passphrase)
        const data = Buffer.from(`${JSON.stringify(archivePayload, null, 2)}\n`, 'utf8')
        zipEntries.push({
          name: 'bot-home/secrets.json',
          data,
          size: data.length,
          mtime: st.mtime,
        })
        includedSecrets = true
        continue
      }

      if (item.sqliteSidecars === true && st.isFile()) {
        const snapPath = join(tempWorkDir, `${basename(item.name)}.snapshot`)
        snapshotSqliteDatabase(fullPath, snapPath, {
          allowRecovery: ownLockToken === null && !readOnly && !skipDeferralCheck,
        })
        await chmod(snapPath, 0o600).catch(() => {})
        tempFilesToClean.push(snapPath)
        const snapStat = statSync(snapPath)
        zipEntries.push({
          name: `${zipPrefix}/${item.name}`,
          filePath: snapPath,
          size: snapStat.size,
          mtime: st.mtime,
          cleanup: () => rm(snapPath, { force: true }).catch(() => {}),
        })
        continue
      }

      if (item.kind === 'dir' && st.isDirectory()) {
        const before = zipEntries.length
        collectDirectoryFiles(fullPath, item.name, zipPrefix, isExcluded, zipEntries, backupWarnings)
        if (item.scope === 'dsh-home' && item.name === 'sessions' && zipEntries.length > before) {
          includedSessions = true
          // Mark canonical session logs for per-file snapshot, validation, streaming
          // into the ZIP, and immediate temp deletion so large workspaces never
          // duplicate all session logs into os.tmpdir() simultaneously.
          for (let i = before; i < zipEntries.length; i += 1) {
            const entry = zipEntries[i]
            const rel = entry.name.slice('dsh-home/'.length)
            const parsedSession = parseCanonicalSessionRelPath(rel)
            if (parsedSession && entry.filePath) {
              entry.parsedSession = parsedSession
            }
          }
        }
        continue
      }

      if (item.kind === 'file' && st.isFile()) {
        zipEntries.push({
          name: `${zipPrefix}/${item.name}`,
          filePath: fullPath,
          size: st.size,
          mtime: st.mtime,
        })
      }
    }

    const createdAt = (now instanceof Date ? now : new Date(now)).toISOString()
    const manifestEntries = []
    let manifest = null

    async function* streamBackupEntries() {
      for (const entry of zipEntries) {
        if (entry.parsedSession && entry.filePath) {
          sessionSnapSeq += 1
          const snapPath = join(tempWorkDir, `session-snap-${sessionSnapSeq}-${entry.parsedSession.fileName}`)
          let snapStat
          try {
            await copyFile(entry.filePath, snapPath)
            await chmod(snapPath, 0o600).catch(() => {})
            snapStat = statSync(snapPath)
            try {
              const validated = await validateStagedSessionFile(snapPath, {
                ...entry.parsedSession,
                archivePath: entry.name,
              })
              if (validated.warnings.length > 0) {
                backupWarnings.push(...validated.warnings)
              }
              const prevGroup = backedUpSessionGroups.get(validated.sessionId)
              if (prevGroup !== undefined && prevGroup !== validated.groupDir) {
                throw new Error(`Duplicate session ID "${validated.sessionId}" appears in multiple project directories ("${prevGroup}" and "${validated.groupDir}")`)
              }
              backedUpSessionGroups.set(validated.sessionId, validated.groupDir)
            } catch (err) {
              sessionValidationFailed = true
              backupWarnings.push(err?.message ?? String(err))
            }
          } catch (err) {
            await rm(snapPath, { force: true }).catch(() => {})
            throw err
          }
          manifestEntries.push({ path: entry.name, bytes: snapStat.size })
          yield {
            name: entry.name,
            filePath: snapPath,
            mtime: entry.mtime,
            cleanup: () => rm(snapPath, { force: true }).catch(() => {}),
          }
          continue
        }

        const bytes = entry.size ?? (Buffer.isBuffer(entry.data) ? entry.data.length : Buffer.byteLength(entry.data ?? ''))
        manifestEntries.push({ path: entry.name, bytes })
        yield entry
      }

      manifest = {
        version: BACKUP_MANIFEST_VERSION,
        format: 'ds-bot-backup-v1',
        appVersion: PKG.version,
        createdAt,
        botCount,
        roomCount,
        includesSessions: includedSessions,
        includesSecrets: includedSecrets,
        encryptionScope: includedSecrets ? 'secrets-only' : 'none',
        strippedFields,
        entries: manifestEntries,
      }
      yield {
        name: 'manifest.json',
        data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8'),
        mtime: now,
      }
    }

    const filename = formatBackupFilename(now)
    const finalZipPath = outputPath ? resolve(outputPath) : ''
    const tempSuffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
    let stagingZipPath = ''
    let tempArchiveDir = ''
    let deliveredZipPath = ''

    try {
      if (finalZipPath) {
        await mkdir(dirname(finalZipPath), { recursive: true })
        stagingZipPath = join(dirname(finalZipPath), `.${basename(finalZipPath)}.${tempSuffix}.tmp`)
      } else if (keepTempFile) {
        tempArchiveDir = await mkdtemp(join(tmpdir(), 'ds-bot-archive-'))
        await chmod(tempArchiveDir, 0o700).catch(() => {})
        stagingZipPath = join(tempArchiveDir, filename)
      } else {
        stagingZipPath = join(tempWorkDir, filename)
      }

      const { sizeBytes } = await createZipFile(stagingZipPath, streamBackupEntries(), { mode: 0o600 })
      await chmod(stagingZipPath, 0o600).catch(() => {})
      const verification = await verifyZipFile(stagingZipPath)
      if (!verification.ok) {
        throw new Error(`Backup archive self-verification failed: ${verification.error}`)
      }

      const verified = !sessionValidationFailed
      const warningsField = backupWarnings.length > 0 ? { warnings: backupWarnings } : {}

      if (finalZipPath) {
        await replaceFile(stagingZipPath, finalZipPath)
        deliveredZipPath = finalZipPath
        stagingZipPath = ''
        return {
          deferred: false,
          filename,
          archivePath: finalZipPath,
          sizeBytes,
          verified,
          ...warningsField,
          manifest,
        }
      }

      if (keepTempFile) {
        deliveredZipPath = stagingZipPath
        return {
          deferred: false,
          filename,
          archivePath: stagingZipPath,
          tempDir: tempArchiveDir,
          sizeBytes,
          verified,
          ...warningsField,
          manifest,
        }
      }

      const buffer = await readFile(stagingZipPath)
      return {
        deferred: false,
        filename,
        buffer,
        sizeBytes: buffer.length,
        verified,
        ...warningsField,
        manifest,
      }
    } finally {
      if (stagingZipPath && stagingZipPath !== deliveredZipPath) {
        await rm(stagingZipPath, { force: true }).catch(() => {})
      }
      if (tempArchiveDir && stagingZipPath !== deliveredZipPath) {
        await rm(tempArchiveDir, { recursive: true, force: true }).catch(() => {})
      }
    }
  } finally {
    for (const tmp of tempFilesToClean) {
      await rm(tmp, { force: true }).catch(() => {})
    }
    await rm(tempWorkDir, { recursive: true, force: true }).catch(() => {})
  }
}

const UNSAFE_OBJECT_KEYS = Object.freeze(new Set(['__proto__', 'constructor', 'prototype']))

function isUnsafeObjectKey(key) {
  return UNSAFE_OBJECT_KEYS.has(key)
}

function normalizeTaskList(tasks) {
  return Array.isArray(tasks)
    ? tasks
    : (isPlainObject(tasks) ? Object.values(tasks) : [])
}

function collectTaskDirs(tasks) {
  const list = normalizeTaskList(tasks)
  const out = []
  for (const task of list) {
    if (!task || typeof task !== 'object') continue
    if (typeof task.workDir === 'string' && task.workDir.trim() !== '') {
      out.push(task.workDir)
    }
    if (Array.isArray(task.extraDirs)) {
      for (const dir of task.extraDirs) {
        if (typeof dir === 'string' && dir.trim() !== '') out.push(dir)
      }
    }
  }
  return out
}

/**
 * Validate that no private Bot or privateArchive folder (`workDir`, `archivePath`, or task dirs)
 * overlaps any other Bot, room, member folder, task folder, or another private Bot/privateArchive in `state`.
 * Throws on privacy overlap conflict.
 */
function assertNoPrivacyOverlaps(state, { teamWorkspace = null } = {}) {
  const bots = state.bots ?? {}
  const rooms = state.rooms ?? {}
  const archives = Array.isArray(state.privateArchives) ? state.privateArchives : []
  const resolvedTeamWorkspace = typeof teamWorkspace === 'string' && teamWorkspace.trim() !== ''
    ? teamWorkspace.trim()
    : null

  const protectedByKey = new Map()
  const addProtected = (kind, id, name, dirs) => {
    if (!id) return
    const valid = dirs.filter(d => typeof d === 'string' && d.trim() !== '')
    if (valid.length === 0) return
    const key = `${kind}:${id}`
    const existing = protectedByKey.get(key)
    if (existing) {
      for (const d of valid) {
        if (!existing.dirs.includes(d)) existing.dirs.push(d)
      }
    } else {
      protectedByKey.set(key, { kind, id, name: name || id, dirs: [...valid] })
    }
  }

  for (const archive of archives) {
    if (archive?.id && Object.hasOwn(bots, archive.id)) {
      throw new Error(`Privacy conflict: privateArchive "${archive.name || archive.id}" collides with Bot ID "${archive.id}"`)
    }
    addProtected('archive', archive?.id, archive?.name, [archive?.workDir, archive?.archivePath])
  }
  for (const [botKey, bot] of Object.entries(bots)) {
    if (bot?.private === true) {
      if (typeof bot.workDir !== 'string' || bot.workDir.trim() === '') {
        throw new Error(`Privacy conflict: private Bot "${bot.name || botKey}" must specify a non-empty workDir`)
      }
      addProtected('bot', botKey, bot.name, [
        bot.workDir,
        bot.archivePath,
        ...(Array.isArray(bot.extraDirs) ? bot.extraDirs : []),
        ...collectTaskDirs(bot.tasks),
      ])
    }
  }

  // Ensure no room references a private Bot in members or admin.
  for (const room of Object.values(rooms)) {
    if (!room) continue
    if (Array.isArray(room.members)) {
      for (const memberId of room.members) {
        if (Object.hasOwn(bots, memberId) && bots[memberId]?.private === true) {
          throw new Error(`Privacy conflict: private Bot "${bots[memberId].name || memberId}" cannot be a member of group "${room.name || room.id}"`)
        }
      }
    }
    if (typeof room.admin === 'string' && Object.hasOwn(bots, room.admin) && bots[room.admin]?.private === true) {
      throw new Error(`Privacy conflict: private Bot "${bots[room.admin].name || room.admin}" cannot be admin of group "${room.name || room.id}"`)
    }
    for (const [fieldName, map] of [
      ['sessions', room.sessions],
      ['segments', room.segments],
      ['memberDirs', room.memberDirs],
    ]) {
      if (!map || typeof map !== 'object' || Array.isArray(map)) continue
      for (const botId of Object.keys(map)) {
        if (Object.hasOwn(bots, botId) && bots[botId]?.private === true) {
          throw new Error(`Privacy conflict: private Bot "${bots[botId].name || botId}" cannot be referenced in ${fieldName} of group "${room.name || room.id}"`)
        }
      }
    }
  }

  const protectedList = [...protectedByKey.values()]
  if (protectedList.length === 0) return

  // Check pairwise overlaps between protected private Bots and privateArchives.
  for (let i = 0; i < protectedList.length; i += 1) {
    const a = protectedList[i]
    for (let j = i + 1; j < protectedList.length; j += 1) {
      const b = protectedList[j]
      for (const dirA of a.dirs) {
        for (const dirB of b.dirs) {
          if (pathsOverlap(dirA, dirB)) {
            throw new Error(`Privacy conflict while merging backup: protected folder "${dirA}" of "${a.name}" overlaps protected folder "${dirB}" of "${b.name}"`)
          }
        }
      }
    }
  }

  // Check every bot's workDir, archivePath, extraDirs & task dirs against all other protected folders.
  // Non-private Bots without an explicit workDir inherit the team workspace (folders.js).
  for (const [botKey, bot] of Object.entries(bots)) {
    if (!bot) continue
    const effectiveWorkDir = (typeof bot.workDir === 'string' && bot.workDir.trim() !== '')
      ? bot.workDir
      : (bot.private !== true ? resolvedTeamWorkspace : null)
    const dirs = [
      effectiveWorkDir,
      bot.archivePath,
      ...(Array.isArray(bot.extraDirs) ? bot.extraDirs : []),
      ...collectTaskDirs(bot.tasks),
    ].filter(Boolean)
    for (const dir of dirs) {
      for (const priv of protectedList) {
        if (priv.kind === 'bot' && priv.id === botKey) continue
        for (const privDir of priv.dirs) {
          if (pathsOverlap(dir, privDir)) {
            throw new Error(`Privacy conflict while merging backup: folder "${dir}" of Bot "${bot.name || botKey}" overlaps private folder of "${priv.name}"`)
          }
        }
      }
    }
  }

  // Check every room's workDir, extraDirs, memberDirs & task dirs against all protected folders.
  // Rooms without an explicit workDir (or with a null memberDir) inherit the team workspace.
  for (const room of Object.values(rooms)) {
    if (!room) continue
    const hasExplicitRoomWorkDir = typeof room.workDir === 'string' && room.workDir.trim() !== ''
    const hasNullMemberDir = room.memberDirs && typeof room.memberDirs === 'object'
      && Object.values(room.memberDirs).some(v => v === null)
    const roomDirs = [
      hasExplicitRoomWorkDir ? room.workDir : resolvedTeamWorkspace,
      ...(hasNullMemberDir && resolvedTeamWorkspace ? [resolvedTeamWorkspace] : []),
      ...(Array.isArray(room.extraDirs) ? room.extraDirs : []),
      ...Object.values(room.memberDirs ?? {}).filter(Boolean),
      ...collectTaskDirs(room.tasks),
    ].filter(Boolean)
    for (const dir of roomDirs) {
      for (const priv of protectedList) {
        for (const privDir of priv.dirs) {
          if (pathsOverlap(dir, privDir)) {
            throw new Error(`Privacy conflict while merging backup: folder "${dir}" of group "${room.name || room.id}" overlaps private folder of "${priv.name}"`)
          }
        }
      }
    }
  }
}

function collectEntitySessionIds(bots, rooms, botIds, roomIds) {
  const sessionIds = new Set()
  const addSid = (sid) => {
    if (typeof sid === 'string' && sid !== '') sessionIds.add(sid)
  }
  const addSegments = (segments) => {
    if (!Array.isArray(segments)) return
    for (const seg of segments) addSid(seg?.sessionId)
  }
  for (const botId of botIds) {
    const bot = bots?.[botId]
    if (!bot || typeof bot !== 'object') continue
    addSid(botId)
    addSid(bot.id)
    addSid(bot.sessionId)
    addSegments(bot.segments)
    for (const task of normalizeTaskList(bot.tasks)) {
      addSid(task?.sessionId)
      addSegments(task?.inheritedSegments)
      addSegments(task?.segments)
    }
  }
  for (const roomId of roomIds) {
    const room = rooms?.[roomId]
    if (!room || typeof room !== 'object') continue
    addSid(roomId)
    addSid(room.id)
    addSid(room.sessionId)
    addSegments(room.parts)
    if (room.sessions && typeof room.sessions === 'object' && !Array.isArray(room.sessions)) {
      for (const sid of Object.values(room.sessions)) addSid(sid)
    }
    if (room.segments && typeof room.segments === 'object' && !Array.isArray(room.segments)) {
      for (const segs of Object.values(room.segments)) addSegments(segs)
    }
  }
  return sessionIds
}

/**
 * Merge an incoming sanitized `state.json` into an existing local `state.json`.
 * Preserves machine-local `workspaceId`, `mainBotIds`, `prefs`, and any local Bots/rooms
 * whose IDs already exist; merges `privateArchives` and `deletedBots`; validates private
 * folder overlap invariants; and reconciles `rooms.members` and `mainBotIds` references.
 */
export function mergeStates(localState, incomingState, { teamWorkspace = null } = {}) {
  const base = localState && typeof localState === 'object' ? structuredClone(localState) : {
    version: 1,
    mainBotIds: [],
    bots: {},
    privateArchives: [],
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    contextParts: {},
    prefs: {},
    revision: 0,
  }
  const src = incomingState && typeof incomingState === 'object' ? incomingState : {}

  const preservedFields = []
  if (typeof base.workspaceId === 'string' && base.workspaceId !== '') preservedFields.push('workspaceId')
  if (Array.isArray(base.mainBotIds) && base.mainBotIds.length > 0) preservedFields.push('mainBotIds')
  if (base.prefs && Object.keys(base.prefs).length > 0) preservedFields.push('prefs')

  base.bots = base.bots && typeof base.bots === 'object' ? base.bots : {}
  base.rooms = base.rooms && typeof base.rooms === 'object' ? base.rooms : {}

  // Merge privateArchives (preserve all local archives, add non-colliding incoming archives).
  base.privateArchives = Array.isArray(base.privateArchives) ? base.privateArchives : []
  if (Array.isArray(src.privateArchives)) {
    const existingArchiveIds = new Set(base.privateArchives.map(a => a?.id).filter(Boolean))
    for (const archive of src.privateArchives) {
      if (archive?.id && !existingArchiveIds.has(archive.id)) {
        base.privateArchives.push(structuredClone(archive))
        existingArchiveIds.add(archive.id)
      }
    }
  }

  // Merge deletedBots if present (compatible with soft-delete tombstones, preserving
  // local container shape when local and incoming deletedBots shapes differ).
  if (Array.isArray(src.deletedBots) || isPlainObject(src.deletedBots)) {
    const incomingEntries = []
    if (Array.isArray(src.deletedBots)) {
      for (const entry of src.deletedBots) {
        const key = typeof entry === 'string' ? entry : entry?.id
        if (typeof key === 'string' && key !== '' && !isUnsafeObjectKey(key)) {
          incomingEntries.push([key, entry])
        }
      }
    } else {
      for (const [id, entry] of Object.entries(src.deletedBots)) {
        if (!id || isUnsafeObjectKey(id)) continue
        incomingEntries.push([id, entry])
      }
    }

    if (Array.isArray(base.deletedBots)) {
      const existingDeleted = new Set(base.deletedBots.map(d => (typeof d === 'string' ? d : d?.id)).filter(Boolean))
      for (const [key, entry] of incomingEntries) {
        if (existingDeleted.has(key)) continue
        const normalized = Array.isArray(src.deletedBots)
          ? structuredClone(entry)
          : (isPlainObject(entry) ? { id: key, ...structuredClone(entry) } : key)
        base.deletedBots.push(normalized)
        existingDeleted.add(key)
      }
    } else if (isPlainObject(base.deletedBots)) {
      for (const [key, entry] of incomingEntries) {
        if (Object.hasOwn(base.deletedBots, key)) continue
        const normalized = isPlainObject(src.deletedBots)
          ? structuredClone(entry)
          : (typeof entry === 'string' ? { id: key } : structuredClone(entry))
        base.deletedBots[key] = normalized
      }
    } else if (Array.isArray(src.deletedBots)) {
      const out = []
      const seen = new Set()
      for (const [key, entry] of incomingEntries) {
        if (seen.has(key)) continue
        out.push(structuredClone(entry))
        seen.add(key)
      }
      base.deletedBots = out
    } else {
      const out = {}
      for (const [key, entry] of incomingEntries) {
        if (!Object.hasOwn(out, key)) out[key] = structuredClone(entry)
      }
      base.deletedBots = out
    }
  }

  const addedBots = []
  const skippedBots = []
  for (const [id, bot] of Object.entries(src.bots ?? {})) {
    if (isUnsafeObjectKey(id)) continue
    if (Object.hasOwn(base.bots, id)) {
      const localPrivate = base.bots[id]?.private === true
      const incomingPrivate = bot?.private === true
      if (!localPrivate && incomingPrivate) {
        throw new Error(
          `Privacy conflict while merging backup: Bot "${bot?.name || id}" (${id}) is marked private in backup but collides with a non-private local Bot`,
        )
      }
      skippedBots.push(id)
    } else {
      base.bots[id] = structuredClone(bot)
      addedBots.push(id)
    }
  }

  const addedRooms = []
  const skippedRooms = []
  for (const [id, room] of Object.entries(src.rooms ?? {})) {
    if (isUnsafeObjectKey(id)) continue
    if (Object.hasOwn(base.rooms, id)) {
      skippedRooms.push(id)
    } else {
      const clonedRoom = structuredClone(room)
      if (Array.isArray(clonedRoom.members)) {
        clonedRoom.members = clonedRoom.members.filter(
          memberId => Object.hasOwn(base.bots, memberId) && base.bots[memberId]?.private !== true,
        )
      }
      const allowedMembers = new Set(Array.isArray(clonedRoom.members) ? clonedRoom.members : [])
      for (const mapKey of ['sessions', 'segments', 'memberDirs', 'cleanFloor', 'cleanFloorGaps', 'seen', 'seenGaps']) {
        const map = clonedRoom[mapKey]
        if (!map || typeof map !== 'object' || Array.isArray(map)) continue
        for (const botId of Object.keys(map)) {
          if (!allowedMembers.has(botId)) {
            delete map[botId]
          }
        }
      }
      if (typeof clonedRoom.admin === 'string'
        && (!Object.hasOwn(base.bots, clonedRoom.admin) || base.bots[clonedRoom.admin]?.private === true)) {
        delete clonedRoom.admin
      }
      base.rooms[id] = clonedRoom
      addedRooms.push(id)
    }
  }

  // Validate privacy folder overlap invariants across merged bots, rooms, and privateArchives.
  assertNoPrivacyOverlaps(base, { teamWorkspace })

  // Copy per-session state maps (exchangeTurns, contextParts, closedCards, closedCardSeqs)
  // for sessions belonging to newly merged Bots and rooms (after private/missing member pruning).
  const addedSessionIds = collectEntitySessionIds(base.bots, base.rooms, addedBots, addedRooms)
  if (addedSessionIds.size > 0) {
    for (const mapKey of ['exchangeTurns', 'contextParts', 'closedCards', 'closedCardSeqs']) {
      const srcMap = src[mapKey]
      if (!srcMap || typeof srcMap !== 'object' || Array.isArray(srcMap)) continue
      base[mapKey] = base[mapKey] && typeof base[mapKey] === 'object' && !Array.isArray(base[mapKey])
        ? base[mapKey]
        : {}
      for (const sid of addedSessionIds) {
        if (isUnsafeObjectKey(sid)) continue
        if (Object.hasOwn(srcMap, sid) && !Object.hasOwn(base[mapKey], sid)) {
          base[mapKey][sid] = structuredClone(srcMap[sid])
        }
      }
    }
  }

  // Merge capabilities items without overwriting existing IDs.
  if (src.capabilities?.items && typeof src.capabilities.items === 'object') {
    base.capabilities = base.capabilities && typeof base.capabilities === 'object' ? base.capabilities : { items: {} }
    base.capabilities.items = base.capabilities.items && typeof base.capabilities.items === 'object' ? base.capabilities.items : {}
    for (const [id, cap] of Object.entries(src.capabilities.items)) {
      if (isUnsafeObjectKey(id)) continue
      if (!Object.hasOwn(base.capabilities.items, id)) {
        base.capabilities.items[id] = structuredClone(cap)
      }
    }
  }

  // Merge sections by id.
  if (Array.isArray(src.sections)) {
    base.sections = Array.isArray(base.sections) ? base.sections : []
    const existingSectionIds = new Set(base.sections.map(s => s?.id).filter(Boolean))
    for (const section of src.sections) {
      if (section?.id && !existingSectionIds.has(section.id)) {
        base.sections.push(structuredClone(section))
        existingSectionIds.add(section.id)
      }
    }
  }

  // Ensure mainBotIds only reference valid Bots; adopt incoming mainBotIds only if local had none.
  const localMain = Array.isArray(base.mainBotIds) ? base.mainBotIds.filter(id => Object.hasOwn(base.bots, id)) : []
  if (localMain.length > 0) {
    base.mainBotIds = localMain
  } else if (Array.isArray(src.mainBotIds)) {
    base.mainBotIds = src.mainBotIds.filter(id => Object.hasOwn(base.bots, id))
  } else {
    base.mainBotIds = []
  }

  base.revision = (Number.isInteger(base.revision) ? base.revision : 0) + 1

  return {
    state: base,
    report: {
      addedBots,
      skippedBots,
      addedRooms,
      skippedRooms,
      preservedFields,
    },
  }
}

async function cleanupOrphanedRestoreStages(parentDir, baseName, { now = Date.now(), graceMs = LOCK_STALE_MS } = {}) {
  if (!existsSync(parentDir)) return
  const pattern = new RegExp(`^\\.${escapeRegExp(baseName)}\\.restore-\\d+(?:-[a-z0-9]+)*$`, 'u')
  const entries = await readdir(parentDir).catch(() => [])
  const localHost = hostname()
  for (const name of entries) {
    if (!pattern.test(name)) continue
    const stagePath = join(parentDir, name)
    const markPath = join(stagePath, RESTORE_STAGE_MARK)
    if (!existsSync(markPath)) continue
    let st
    try {
      st = await stat(markPath)
    } catch {
      continue
    }
    let keepActive = false
    try {
      const raw = await readFile(markPath, 'utf8')
      const meta = raw.trim() ? JSON.parse(raw) : null
      if (meta && typeof meta === 'object') {
        const rawStartedAt = meta.startedAt
        const parsedStartedAt = (
          typeof rawStartedAt === 'number'
          || (typeof rawStartedAt === 'string' && rawStartedAt.trim() !== '')
        ) ? Number(rawStartedAt) : Number.NaN
        const startedAt = Number.isFinite(parsedStartedAt) ? parsedStartedAt : st.mtimeMs
        if (meta.host === localHost && Number.isInteger(meta.pid) && meta.pid > 0) {
          if (pidAlive(meta.pid)) keepActive = true
        } else if (now - startedAt < graceMs) {
          keepActive = true
        }
      } else if (now - st.mtimeMs < graceMs) {
        keepActive = true
      }
    } catch {
      if (now - st.mtimeMs < graceMs) keepActive = true
    }
    if (keepActive) continue
    await rm(stagePath, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
  }
}

function resolveWithinRoot(rootDir, relPath, label = 'restore') {
  const resolvedRoot = resolve(rootDir)
  const dest = resolve(resolvedRoot, relPath)
  if (!within(dest, resolvedRoot) || dest === resolvedRoot) {
    throw new Error(`Unsafe ${label} path escapes staging root: ${relPath}`)
  }
  return dest
}

function getAllowedDshHomeEntries() {
  const allowed = new Set(['attachments'])
  for (const item of STORAGE_MANIFEST) {
    if (item.scope !== 'dsh-home') continue
    if (item.kind === 'prefix') continue
    if (item.moveWithData !== true || item.rebuildable !== false) continue
    if (item.name.includes('/')) continue
    allowed.add(item.name)
  }
  return allowed
}

async function streamChunksToFile(destPath, chunks, { mode } = {}) {
  await mkdir(dirname(destPath), mode !== undefined ? { recursive: true, mode: 0o700 } : { recursive: true })
  const ws = createWriteStream(destPath, mode !== undefined ? { mode } : undefined)
  let wsError = null
  const onWsError = (err) => {
    wsError = err
  }
  ws.on('error', onWsError)
  try {
    for await (const chunk of chunks) {
      if (wsError) throw wsError
      if (!ws.write(chunk)) {
        await new Promise((resolve, reject) => {
          if (wsError) return reject(wsError)
          const cleanup = () => {
            ws.off('drain', onDrain)
            ws.off('error', onErr)
            ws.off('close', onClose)
          }
          const onDrain = () => {
            cleanup()
            resolve()
          }
          const onErr = (err) => {
            cleanup()
            reject(err)
          }
          const onClose = () => {
            cleanup()
            reject(wsError ?? new Error('Write stream closed before draining'))
          }
          ws.once('drain', onDrain)
          ws.once('error', onErr)
          ws.once('close', onClose)
        })
      }
    }
    if (wsError) throw wsError
    await new Promise((resolve, reject) => {
      if (wsError) return reject(wsError)
      const cleanup = () => {
        ws.off('error', onErr)
        ws.off('finish', onFinish)
        ws.off('close', onClose)
      }
      const onErr = (err) => {
        cleanup()
        reject(err)
      }
      const onFinish = () => {
        cleanup()
        if (wsError) reject(wsError)
        else resolve()
      }
      const onClose = () => {
        cleanup()
        if (wsError) reject(wsError)
        else reject(new Error('Write stream closed before finishing'))
      }
      ws.once('error', onErr)
      ws.once('finish', onFinish)
      ws.once('close', onClose)
      ws.end()
    })
  } catch (err) {
    ws.destroy()
    throw err
  } finally {
    ws.off('error', onWsError)
  }
}

async function collectChunksToBuffer(chunks, { maxBytes = MAX_METADATA_ENTRY_BYTES, label = 'ZIP entry' } = {}) {
  const parts = []
  let total = 0
  for await (const chunk of chunks) {
    total += chunk.length
    if (total > maxBytes) {
      throw new Error(`${label} exceeds maximum allowed size (${maxBytes} bytes)`)
    }
    parts.push(chunk)
  }
  return Buffer.concat(parts, total)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Validate structural invariants of an archive's `bot-home/state.json` before staging/merging.
 */
function validateIncomingState(state) {
  if (!isPlainObject(state)) {
    throw new Error('Invalid backup archive: bot-home/state.json must be a JSON object')
  }
  if (state.version !== 1) {
    throw new Error(`Invalid backup archive: unsupported state.json version "${String(state.version)}" (expected 1)`)
  }
  if (!isPlainObject(state.bots)) {
    throw new Error('Invalid backup archive: bot-home/state.json "bots" must be an object')
  }
  if (state.rooms !== undefined && !isPlainObject(state.rooms)) {
    throw new Error('Invalid backup archive: bot-home/state.json "rooms" must be an object')
  }
  for (const arrayField of ['mainBotIds', 'sections', 'privateArchives']) {
    if (state[arrayField] !== undefined && !Array.isArray(state[arrayField])) {
      throw new Error(`Invalid backup archive: bot-home/state.json "${arrayField}" must be an array`)
    }
  }
  for (const [label, map] of [
    ['bots', state.bots],
    ['rooms', state.rooms],
    ['capabilities.items', state.capabilities?.items],
    ['deletedBots', state.deletedBots],
  ]) {
    if (!isPlainObject(map)) continue
    for (const key of Object.keys(map)) {
      if (isUnsafeObjectKey(key)) {
        throw new Error(`Invalid backup archive: bot-home/state.json "${label}" contains forbidden key "${key}"`)
      }
    }
  }
  for (const [key, bot] of Object.entries(state.bots)) {
    if (!isPlainObject(bot)) {
      throw new Error(`Invalid backup archive: bot-home/state.json "bots.${key}" must be an object`)
    }
    if (typeof bot.id !== 'string' || bot.id !== key) {
      throw new Error(`Invalid backup archive: bot-home/state.json "bots.${key}" has mismatched id "${String(bot.id)}" (expected "${key}")`)
    }
    if (bot.private === true && (typeof bot.workDir !== 'string' || bot.workDir.trim() === '')) {
      throw new Error(`Invalid backup archive: private Bot "${bot.name || key}" must specify a non-empty workDir`)
    }
  }
  if (state.rooms !== undefined) {
    for (const [key, room] of Object.entries(state.rooms)) {
      if (!isPlainObject(room)) {
        throw new Error(`Invalid backup archive: bot-home/state.json "rooms.${key}" must be an object`)
      }
      if (typeof room.id !== 'string' || room.id !== key) {
        throw new Error(`Invalid backup archive: bot-home/state.json "rooms.${key}" has mismatched id "${String(room.id)}" (expected "${key}")`)
      }
    }
  }
}

/**
 * Merge decrypted archive secrets into existing local secrets without overwriting existing keys.
 */
function mergeSecretsPayloads(localPayload, incomingPayload) {
  const localList = Array.isArray(localPayload?.secrets) ? localPayload.secrets : []
  const incomingList = Array.isArray(incomingPayload?.secrets) ? incomingPayload.secrets : []
  const mergedSecrets = localList.map(entry => structuredClone(entry))
  const existingNames = new Set(mergedSecrets.map(entry => entry?.name).filter(Boolean))
  const addedSecrets = []
  const skippedSecrets = []
  for (const entry of incomingList) {
    if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || entry.name === '') continue
    if (existingNames.has(entry.name)) {
      skippedSecrets.push(entry.name)
    } else {
      mergedSecrets.push(structuredClone(entry))
      existingNames.add(entry.name)
      addedSecrets.push(entry.name)
    }
  }

  const localTombstones = Array.isArray(localPayload?.groupTombstones) ? localPayload.groupTombstones : []
  const incomingTombstones = Array.isArray(incomingPayload?.groupTombstones) ? incomingPayload.groupTombstones : []
  const mergedTombstones = localTombstones.map(entry => structuredClone(entry))
  const seenTombstones = new Set(mergedTombstones.map(entry => JSON.stringify(entry)))
  for (const entry of incomingTombstones) {
    const key = JSON.stringify(entry)
    if (!seenTombstones.has(key)) {
      mergedTombstones.push(structuredClone(entry))
      seenTombstones.add(key)
    }
  }

  const payload = {
    version: Number.isInteger(localPayload?.version) ? localPayload.version : 1,
    secrets: mergedSecrets,
    ...(mergedTombstones.length > 0 ? { groupTombstones: mergedTombstones } : {}),
  }
  return { payload, addedSecrets, skippedSecrets }
}

/**
 * Atomically restore a `.zip` backup archive into `<home>` and `<dshHome>`.
 * Streams entries directly from disk into a sibling staging directory (`.<basename>.restore-<ts>`),
 * validates manifest/state/secrets/privacy before swapping, refuses live `replace` mode
 * while DS Bot holds open DB/lock handles, and rolls back on any error.
 */
export async function restoreBackupArchive({
  archiveBuffer = null,
  archivePath = '',
  home,
  dshHome = dirname(resolve(home)),
  mode = 'merge',
  passphrase = '',
  vaultPassphrase = '',
  readDecryptedSecrets = null,
  encryptVaultSecrets = null,
  liveHost = false,
  ownLockToken = null,
  teamWorkspace = null,
  ensureWorkspace = null,
  reloadHost = null,
  withSecretsLock = null,
  withStateLock = null,
  beforeSwapHook = null,
  afterBackupOldHomeHook = null,
} = {}) {
  if (!home) throw new Error('home directory is required for restore')
  if (mode !== 'replace' && mode !== 'merge') {
    throw new Error(`Invalid restore mode "${mode}". Expected "replace" or "merge".`)
  }
  if (mode === 'replace' && liveHost === true) {
    throw Object.assign(
      new Error('Full replace restore cannot run while DS Bot is active because live database and lock handles are open. Use "Merge" mode while running, or quit DS Bot and run "ds-bot restore <archive.zip> --mode replace" offline.'),
      { code: 'bot/replace-requires-offline' },
    )
  }

  const resolvedHome = resolve(home)
  const prev = activeRestoreQueues.get(resolvedHome) ?? Promise.resolve()
  let releaseQueue
  const current = new Promise((r) => { releaseQueue = r })
  const tail = prev.catch(() => {}).then(() => current)
  activeRestoreQueues.set(resolvedHome, tail)

  await prev.catch(() => {})
  try {
    return await restoreBackupArchiveUnlocked({
      archiveBuffer,
      archivePath,
      home: resolvedHome,
      dshHome,
      mode,
      passphrase,
      vaultPassphrase,
      readDecryptedSecrets,
      encryptVaultSecrets,
      liveHost,
      ownLockToken,
      teamWorkspace,
      ensureWorkspace,
      reloadHost,
      withSecretsLock,
      withStateLock,
      beforeSwapHook,
      afterBackupOldHomeHook,
    })
  } finally {
    releaseQueue()
    if (activeRestoreQueues.get(resolvedHome) === tail) {
      activeRestoreQueues.delete(resolvedHome)
    }
  }
}

function sanitizeRestoredBackupConfig(raw, resolvedHome) {
  if (!isPlainObject(raw)) {
    throw new Error('Invalid backup archive: bot-home/backup-config.json must be a JSON object')
  }
  const schedule = isPlainObject(raw.schedule) ? raw.schedule : {}
  const interval = ['daily', '12h', 'weekly'].includes(schedule.interval) ? schedule.interval : 'daily'
  const retentionRaw = Number(schedule.retention)
  const retention = Number.isInteger(retentionRaw) && retentionRaw >= 0 && retentionRaw <= 365 ? retentionRaw : 10
  return {
    version: 1,
    target: 'local',
    local: {
      dir: join(resolvedHome, 'backups'),
    },
    webdav: {
      url: '',
      username: '',
    },
    s3: {
      endpoint: '',
      bucket: '',
      region: 'us-east-1',
      prefix: 'ds-bot/',
    },
    includeSessions: raw.includeSessions !== false,
    includeSecrets: raw.includeSecrets === true,
    schedule: {
      enabled: false,
      interval,
      anchorHour: Number.isInteger(schedule.anchorHour) ? Math.min(23, Math.max(0, schedule.anchorHour)) : 2,
      anchorMinute: Number.isInteger(schedule.anchorMinute) ? Math.min(59, Math.max(0, schedule.anchorMinute)) : 0,
      anchorDayOfWeek: Number.isInteger(schedule.anchorDayOfWeek) ? Math.min(6, Math.max(0, schedule.anchorDayOfWeek)) : 0,
      retention,
    },
    lastBackup: null,
    history: [],
  }
}

async function restoreBackupArchiveUnlocked({
  archiveBuffer = null,
  archivePath = '',
  home,
  dshHome = dirname(resolve(home)),
  mode = 'merge',
  passphrase = '',
  vaultPassphrase = '',
  readDecryptedSecrets = null,
  encryptVaultSecrets = null,
  liveHost = false,
  ownLockToken = null,
  teamWorkspace = null,
  ensureWorkspace = null,
  reloadHost = null,
  withSecretsLock = null,
  withStateLock = null,
  beforeSwapHook = null,
  afterBackupOldHomeHook = null,
}) {
  const resolvedHome = resolve(home)
  const resolvedDshHome = resolve(dshHome)
  const hadExistingHome = existsSync(resolvedHome)

  let offlineLock = null
  if (!liveHost && !ownLockToken) {
    const deferral = checkBackupDeferral({ home: resolvedHome, ownLockToken: null })
    if (deferral.deferred) {
      throw Object.assign(
        new Error(`Cannot run ${mode} restore while another DS Bot host is running (${deferral.detail}). Quit DS Bot first.`),
        { code: 'bot/active-writer' },
      )
    }
    await mkdir(resolvedHome, { recursive: true })
    offlineLock = homeLock(join(resolvedHome, 'state.lock'))
    const holder = offlineLock.claim()
    if (holder !== undefined) {
      throw Object.assign(
        new Error(`Cannot run ${mode} restore while another DS Bot host is running (pid ${holder.pid ?? 'unknown'} on ${holder.host ?? 'unknown'}). Quit DS Bot first.`),
        { code: 'bot/active-writer' },
      )
    }
  } else {
    const deferral = checkBackupDeferral({ home: resolvedHome, ownLockToken })
    if (deferral.deferred) {
      throw Object.assign(
        new Error(`Cannot run ${mode} restore while another DS Bot host is running (${deferral.detail}). Quit DS Bot first.`),
        { code: 'bot/active-writer' },
      )
    }
  }

  const parentDir = dirname(resolvedHome)
  const homeBase = basename(resolvedHome)
  await mkdir(parentDir, { recursive: true })
  await cleanupOrphanedRestoreStages(parentDir, homeBase)

  const stageId = `${Date.now()}-${process.pid}-${Math.random().toString(36).slice(2, 8)}`
  const stageDir = join(parentDir, `.${homeBase}.restore-${stageId}`)
  const stageBotDir = join(stageDir, 'bot-home')
  const stageDshDir = join(stageDir, 'dsh-home')
  await mkdir(stageBotDir, { recursive: true, mode: 0o700 })
  await mkdir(stageDshDir, { recursive: true })

  let tempZipPath = ''
  let sourceZipPath = archivePath ? resolve(archivePath) : ''
  if (!sourceZipPath) {
    if (!archiveBuffer) {
      if (offlineLock) offlineLock.release()
      await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      throw new Error('Provide archivePath or archiveBuffer to restore')
    }
    tempZipPath = join(stageDir, 'incoming.zip')
    await writeFile(tempZipPath, archiveBuffer)
    sourceZipPath = tempZipPath
  }

  let manifest = null
  let incomingState = null
  let restoredSecretsBuf = null
  let restoredBackupConfigBuf = null
  let committed = false
  let preserveStageForRecovery = false
  let concurrentHomeConflict = false
  let backupOldDir = null
  const stagedSessionGroups = new Map() // sessionId -> groupDir

  let report = {
    mode,
    addedBots: [],
    skippedBots: [],
    addedRooms: [],
    skippedRooms: [],
    preservedFields: [],
    restoredFiles: 0,
    secretsRestored: false,
    workspaceId: null,
    warnings: [],
  }

  try {
    await writeFile(
      join(stageDir, RESTORE_STAGE_MARK),
      `${JSON.stringify({ pid: process.pid, host: hostname(), startedAt: Date.now() })}\n`,
    )

    const { portable, excludedSubpaths } = selectPortableManifestEntries({
      includeSessions: true,
      includeSecrets: false,
    })
    const allowedBotFiles = new Set()
    const allowedBotDirs = new Set()
    for (const item of portable) {
      if (item.scope !== 'bot-home') continue
      if (item.kind === 'dir') allowedBotDirs.add(item.name)
      else if (item.kind === 'file') allowedBotFiles.add(item.name)
    }
    const isExcludedBotSubpath = compileExclusionMatcher(excludedSubpaths, { caseInsensitive: true })
    const allowedDshEntries = getAllowedDshHomeEntries()
    const seenLowerPaths = new Set()

    // Stream-extract and verify every entry directly into the sibling staging directory.
    await readZipFile(sourceZipPath, async ({ name, chunks }) => {
      const safePath = normalizeZipPath(name, { strictWindows: process.platform === 'win32' })
      const lowerPath = safePath.toLowerCase()
      if (seenLowerPaths.has(lowerPath)) {
        throw new Error(`Duplicate or case-colliding entry in backup archive: ${safePath}`)
      }
      seenLowerPaths.add(lowerPath)

      if (lowerPath === 'manifest.json') {
        if (safePath !== 'manifest.json') {
          throw new Error(`Invalid case alias in backup archive: ${safePath}`)
        }
        const buf = await collectChunksToBuffer(chunks, { maxBytes: MAX_METADATA_ENTRY_BYTES, label: 'manifest.json' })
        try {
          manifest = JSON.parse(buf.toString('utf8'))
        } catch {
          throw new Error('Invalid backup archive: manifest.json is not valid JSON')
        }
        return
      }
      if (lowerPath === 'bot-home/state.json') {
        if (safePath !== 'bot-home/state.json') {
          throw new Error(`Invalid case alias in backup archive: ${safePath}`)
        }
        const buf = await collectChunksToBuffer(chunks, { maxBytes: MAX_STATE_ENTRY_BYTES, label: 'bot-home/state.json' })
        try {
          incomingState = JSON.parse(buf.toString('utf8'))
        } catch {
          throw new Error('Invalid backup archive: bot-home/state.json is not valid JSON')
        }
        return
      }
      if (lowerPath === 'bot-home/secrets.json') {
        if (safePath !== 'bot-home/secrets.json') {
          throw new Error(`Invalid case alias in backup archive: ${safePath}`)
        }
        restoredSecretsBuf = await collectChunksToBuffer(chunks, { maxBytes: MAX_METADATA_ENTRY_BYTES, label: 'bot-home/secrets.json' })
        return
      }
      if (lowerPath === 'bot-home/backup-config.json') {
        if (safePath !== 'bot-home/backup-config.json') {
          throw new Error(`Invalid case alias in backup archive: ${safePath}`)
        }
        restoredBackupConfigBuf = await collectChunksToBuffer(chunks, { maxBytes: MAX_METADATA_ENTRY_BYTES, label: 'bot-home/backup-config.json' })
        return
      }
      if (lowerPath.startsWith('bot-home/')) {
        if (!safePath.startsWith('bot-home/')) {
          throw new Error(`Invalid case alias in backup archive: ${safePath}`)
        }
        const rel = safePath.slice('bot-home/'.length)
        const relLower = rel.toLowerCase()
        if (relLower === 'state.lock' || relLower === 'secrets.lock' || relLower === 'backups' || relLower.startsWith('backups/')) {
          for await (const chunk of chunks) { void chunk }
          return
        }
        const parts = rel.split('/')
        const topSeg = parts[0]
        const allowed = parts.length === 1
          ? allowedBotFiles.has(topSeg)
          : allowedBotDirs.has(topSeg)
        if (!allowed || isExcludedBotSubpath(rel) || parts.some(seg => isTempFilename(seg) || /\.(?:sqlite-(?:wal|shm|journal)|lock)$/i.test(seg))) {
          throw new Error(`Disallowed bot-home entry in backup archive: ${safePath}`)
        }
        const dest = resolveWithinRoot(stageBotDir, rel, 'bot-home')
        await streamChunksToFile(dest, chunks, { mode: 0o600 })
        report.restoredFiles += 1
        return
      }
      if (lowerPath.startsWith('dsh-home/')) {
        if (!safePath.startsWith('dsh-home/')) {
          throw new Error(`Invalid case alias in backup archive: ${safePath}`)
        }
        const rel = safePath.slice('dsh-home/'.length)
        const relParts = rel.split('/')
        const topSeg = relParts[0]
        if (!allowedDshEntries.has(topSeg)) {
          throw new Error(`Disallowed dsh-home entry in backup archive: ${safePath}`)
        }
        const liveDshDest = resolve(resolvedDshHome, rel)
        if (within(liveDshDest, resolvedHome) || topSeg.toLowerCase() === homeBase.toLowerCase()) {
          throw new Error(`Disallowed dsh-home entry overlaps bot-home: ${safePath}`)
        }
        if (topSeg === 'sessions') {
          if (relParts.length !== 4) {
            throw new Error(`Invalid dsh-home/sessions layout in backup archive: ${safePath} (expected sessions/<group>/<sessionId>/session[.vN].jsonl[.zstd])`)
          }
          const parsedSession = parseCanonicalSessionRelPath(rel)
          if (!parsedSession) {
            throw new Error(`Unsupported session log filename in backup archive: ${safePath}`)
          }
          const { groupDir, sessionDirName, fileName, expectedVersion, isZstd } = parsedSession
          const dest = resolveWithinRoot(stageDshDir, rel, 'dsh-home')
          await streamChunksToFile(dest, chunks)
          const validated = await validateStagedSessionFile(dest, {
            groupDir,
            sessionDirName,
            fileName,
            expectedVersion,
            isZstd,
            archivePath: safePath,
          })
          if (validated.warnings.length > 0) {
            report.warnings.push(...validated.warnings)
          }
          const prevGroup = stagedSessionGroups.get(validated.sessionId)
          if (prevGroup !== undefined && prevGroup !== validated.groupDir) {
            throw new Error(`Duplicate session ID "${validated.sessionId}" appears in multiple project directories ("${prevGroup}" and "${validated.groupDir}")`)
          }
          stagedSessionGroups.set(validated.sessionId, validated.groupDir)
          report.restoredFiles += 1
          return
        }
        const dest = resolveWithinRoot(stageDshDir, rel, 'dsh-home')
        await streamChunksToFile(dest, chunks)
        report.restoredFiles += 1
        return
      }
      for await (const chunk of chunks) { void chunk }
    })

    if (!manifest) {
      throw new Error('Invalid backup archive: missing manifest.json')
    }
    if (manifest?.format !== 'ds-bot-backup-v1' || manifest?.version !== BACKUP_MANIFEST_VERSION) {
      throw new Error('Unsupported backup archive format')
    }
    if (!incomingState) {
      throw new Error('Invalid backup archive: missing bot-home/state.json')
    }
    validateIncomingState(incomingState)
    // Always strip any machine-local workspaceId from the archive snapshot.
    delete incomingState.workspaceId

    // Stage sanitized backup-config.json if present (never activate untrusted remote targets,
    // custom local.dir paths, or auto-backup schedules imported from an archive).
    if (restoredBackupConfigBuf) {
      let parsedBackupConfig
      try {
        parsedBackupConfig = JSON.parse(restoredBackupConfigBuf.toString('utf8'))
      } catch {
        throw new Error('Invalid backup archive: bot-home/backup-config.json is not valid JSON')
      }
      const sanitizedConfig = sanitizeRestoredBackupConfig(parsedBackupConfig, resolvedHome)
      await writeFileFlushed(
        join(stageBotDir, 'backup-config.json'),
        `${JSON.stringify(sanitizedConfig, null, 2)}\n`,
        { encoding: 'utf8', mode: 0o600 },
      )
      report.restoredFiles += 1
    }

    // Validate and stage secrets.json if present in the archive, then commit staged files.
    // When running inside a live host with `withSecretsLock`, serialize the secrets read,
    // merge, disk commit, and post-commit secrets reload through `secrets.js`'s mutate/write
    // queue so concurrent secret writes cannot race with or overwrite the restored file.
    const mergeOverwriteFiles = new Set(['state.json'])
    let reloadSecretsPassphrase = passphrase
    const runSecretsAndCommit = async () => {
      if (restoredSecretsBuf) {
        if (manifest.includesSecrets !== true) {
          throw new Error('Invalid backup archive: bot-home/secrets.json is present while manifest.includesSecrets is not true')
        }
        let parsedSecrets
        try {
          parsedSecrets = JSON.parse(restoredSecretsBuf.toString('utf8'))
        } catch {
          throw new Error('Invalid backup archive: bot-home/secrets.json is not valid JSON')
        }
        let archiveSecretsPayload
        const archiveEncrypted = isEncryptedSecretsFile(parsedSecrets)
        if (manifest.encryptionScope === 'secrets-only' && !archiveEncrypted) {
          throw new Error('Invalid backup archive: bot-home/secrets.json is plaintext while manifest.encryptionScope is "secrets-only"')
        }
        if (archiveEncrypted) {
          if (typeof passphrase !== 'string' || passphrase.trim().length === 0) {
            throw new Error('This backup archive contains encrypted secrets.json. Provide the archive passphrase to verify and restore it.')
          }
          // Verify passphrase unlocks the archive secrets before staging anything.
          archiveSecretsPayload = decryptSecrets(parsedSecrets, passphrase)
        } else {
          if (!isPlainObject(parsedSecrets) || !Array.isArray(parsedSecrets.secrets)) {
            throw new Error('Invalid backup archive: bot-home/secrets.json has an unsupported format')
          }
          archiveSecretsPayload = parsedSecrets
        }

        const secretsDest = join(stageBotDir, 'secrets.json')
        const existingSecretsPath = join(resolvedHome, 'secrets.json')
        if (mode === 'merge' && existsSync(existingSecretsPath)) {
          let existingSecretsParsed
          try {
            existingSecretsParsed = JSON.parse(await readFile(existingSecretsPath, 'utf8'))
          } catch (err) {
            throw new Error(`Cannot merge secrets because existing secrets.json could not be read or parsed: ${err?.message ?? err}`)
          }
          const existingEncrypted = isEncryptedSecretsFile(existingSecretsParsed)
          let existingSecretsPayload
          let encryptMergedSecrets = null
          if (existingEncrypted) {
            if (typeof vaultPassphrase === 'string' && vaultPassphrase.trim().length > 0) {
              try {
                existingSecretsPayload = decryptSecrets(existingSecretsParsed, vaultPassphrase)
              } catch (err) {
                throw Object.assign(
                  new Error('Cannot merge archive secrets into encrypted local secrets.json because the provided vault passphrase did not unlock the local vault.'),
                  { code: 'bot/secrets-locked', cause: err },
                )
              }
              encryptMergedSecrets = payload => encryptSecrets(payload, vaultPassphrase)
              reloadSecretsPassphrase = vaultPassphrase
            } else if (typeof readDecryptedSecrets === 'function' && typeof encryptVaultSecrets === 'function') {
              const supplied = await readDecryptedSecrets()
              if (isPlainObject(supplied) && Array.isArray(supplied.secrets)) {
                existingSecretsPayload = supplied
                encryptMergedSecrets = async (payload) => {
                  const encrypted = await encryptVaultSecrets(payload)
                  if (!isEncryptedSecretsFile(encrypted)) {
                    throw Object.assign(
                      new Error('Cannot re-encrypt merged secrets.json while the local secrets vault is locked. Unlock Secrets first and retry.'),
                      { code: 'bot/secrets-locked' },
                    )
                  }
                  return encrypted
                }
                reloadSecretsPassphrase = ''
              } else if (typeof passphrase === 'string' && passphrase.trim().length > 0) {
                try {
                  existingSecretsPayload = decryptSecrets(existingSecretsParsed, passphrase)
                } catch (err) {
                  throw Object.assign(
                    new Error('Cannot merge archive secrets into encrypted local secrets.json while the local secrets vault is locked and the archive passphrase does not unlock it. Unlock Secrets first or provide the matching vault passphrase.'),
                    { code: 'bot/secrets-locked', cause: err },
                  )
                }
                encryptMergedSecrets = payload => encryptSecrets(payload, passphrase)
              } else {
                throw Object.assign(
                  new Error('Cannot merge archive secrets into encrypted local secrets.json while the local secrets vault is locked. Unlock Secrets first or provide the matching vault passphrase.'),
                  { code: 'bot/secrets-locked' },
                )
              }
            } else {
              if (typeof passphrase !== 'string' || passphrase.trim().length === 0) {
                throw new Error('Cannot merge archive secrets into encrypted local secrets.json without the matching vault passphrase.')
              }
              try {
                existingSecretsPayload = decryptSecrets(existingSecretsParsed, passphrase)
              } catch (err) {
                throw Object.assign(
                  new Error('Cannot merge archive secrets into encrypted local secrets.json because the archive passphrase did not unlock the local vault. Provide the local vault passphrase (e.g. via DS_BOT_SECRETS_PASSPHRASE) or unlock the local vault first.'),
                  { code: 'bot/secrets-locked', cause: err },
                )
              }
              encryptMergedSecrets = payload => encryptSecrets(payload, passphrase)
            }
          } else {
            if (!isPlainObject(existingSecretsParsed) || !Array.isArray(existingSecretsParsed.secrets)) {
              throw new Error('Cannot merge secrets because existing secrets.json has an unsupported format')
            }
            existingSecretsPayload = existingSecretsParsed
          }

          const { payload: mergedSecrets } = mergeSecretsPayloads(existingSecretsPayload, archiveSecretsPayload)
          const serializedSecrets = existingEncrypted
            ? await encryptMergedSecrets(mergedSecrets)
            : mergedSecrets
          if (archiveEncrypted && !existingEncrypted) {
            report.warnings.push('Encrypted secrets.json from the backup archive was merged into an unencrypted local secrets.json vault and written as plaintext. Enable secrets encryption if you want secrets encrypted at rest.')
          }
          await writeFileFlushed(secretsDest, `${JSON.stringify(serializedSecrets, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
          mergeOverwriteFiles.add('secrets.json')
        } else {
          if (mode === 'replace' && !archiveEncrypted && existsSync(existingSecretsPath)) {
            let existingEncrypted = false
            try {
              const existingSecretsParsed = JSON.parse(await readFile(existingSecretsPath, 'utf8'))
              existingEncrypted = isEncryptedSecretsFile(existingSecretsParsed)
            } catch {}
            if (existingEncrypted) {
              report.warnings.push('Plaintext secrets.json from the backup archive replaced an encrypted local secrets.json vault. Enable secrets encryption if you want secrets encrypted at rest.')
            }
          }
          await writeFileFlushed(secretsDest, restoredSecretsBuf, { mode: 0o600 })
        }
        report.restoredFiles += 1
        report.secretsRestored = true
      }

      // Prepare final state.json inside staging directory.
      const existingStatePath = join(resolvedHome, 'state.json')
      let existingState = null
      if (existsSync(existingStatePath)) {
        try {
          existingState = JSON.parse(await readFile(existingStatePath, 'utf8'))
        } catch (err) {
          if (mode === 'merge') {
            throw new Error(`Cannot merge restore because existing state.json could not be read or parsed: ${err?.message ?? err}`)
          }
          existingState = null
        }
        if (mode === 'merge' && (existingState === null || typeof existingState !== 'object' || Array.isArray(existingState))) {
          throw new Error('Cannot merge restore because existing state.json is not a valid JSON object')
        }
      }

      const resolvedTeamWorkspace = (typeof teamWorkspace === 'function' ? teamWorkspace() : teamWorkspace)?.trim?.()
        || process.env.DS_BOT_WORKSPACE?.trim()
        || join(resolvedHome, 'workspace')

      let finalState
      if (mode === 'merge' && existingState !== null) {
        const merged = mergeStates(existingState, incomingState, { teamWorkspace: resolvedTeamWorkspace })
        finalState = merged.state
        report.addedBots = merged.report.addedBots
        report.skippedBots = merged.report.skippedBots
        report.addedRooms = merged.report.addedRooms
        report.skippedRooms = merged.report.skippedRooms
        report.preservedFields = merged.report.preservedFields
      } else {
        finalState = structuredClone(incomingState)
        if (typeof existingState?.workspaceId === 'string' && existingState.workspaceId !== '') {
          finalState.workspaceId = existingState.workspaceId
          report.preservedFields.push('workspaceId')
        } else {
          delete finalState.workspaceId
        }
        report.addedBots = Object.keys(finalState.bots ?? {})
        report.addedRooms = Object.keys(finalState.rooms ?? {})
      }

      // Enforce unified privacy invariants across ALL restore modes (merge, fresh merge, and replace).
      assertNoPrivacyOverlaps(finalState, { teamWorkspace: resolvedTeamWorkspace })

      await writeFileFlushed(join(stageBotDir, 'state.json'), `${JSON.stringify(finalState, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
      report.restoredFiles += 1

      if (offlineLock && !offlineLock.owns()) {
        throw Object.assign(
          new Error(`Cannot commit ${mode} restore because state.lock was lost to another DS Bot host`),
          { code: 'bot/active-writer' },
        )
      }

      if (typeof beforeSwapHook === 'function') {
        await beforeSwapHook({ stageDir, stageBotDir, stageDshDir })
      }

      // Commit staged files into target directories.
      backupOldDir = null
      let backupOldSessionsDir = null
      let hadExistingSessionsDir = false
      let attemptedReplaceSessionsMove = false
      let movedSessionsIntoTarget = false
      const movedByRenameDirs = []
      const rollbackLog = []
      const rollbackBackupDir = join(stageDir, 'merge-rollback')

      const handleRollbackResult = async (rb, originalError) => {
        if (rb.failures.length === 0) return
        preserveStageForRecovery = true
        await rm(join(stageDir, RESTORE_STAGE_MARK), { force: true }).catch(() => {})
        const summary = rb.failures.map(f => `${f.dstPath}: ${f.message}`).join('; ')
        throw Object.assign(
          new Error(`Restore failed (${originalError?.message ?? originalError}) and rollback encountered ${rb.failures.length} error(s) (${summary}). Rollback backups were preserved at ${rollbackBackupDir}.`),
          {
            cause: originalError,
            rollbackFailures: rb.failures,
            rollbackBackupDir,
            ...(report.warnings.length > 0 ? { warnings: [...report.warnings] } : {}),
          },
        )
      }

      const mergeSkipFilter = mode === 'merge' && existingState !== null
        ? buildMergeSkipFilter(incomingState, finalState, {
          skippedBots: report.skippedBots,
          skippedRooms: report.skippedRooms,
          addedBots: report.addedBots,
          addedRooms: report.addedRooms,
        })
        : null

      if (mode === 'replace') {
        if (hadExistingHome) {
          await preserveLocalFilesForReplace(resolvedHome, stageBotDir)
        }
        // Keep offlineLock's state.lock continuously present across the directory swap.
        // Abort immediately if ownership is lost or copying state.lock fails so we never
        // swap in an unlocked home directory.
        if (offlineLock) {
          if (!offlineLock.owns()) {
            throw Object.assign(
              new Error('Cannot commit replace restore because state.lock was lost to another DS Bot host'),
              { code: 'bot/active-writer' },
            )
          }
          const existingLockPath = join(resolvedHome, 'state.lock')
          try {
            await copyFile(existingLockPath, join(stageBotDir, 'state.lock'))
          } catch (lockCopyErr) {
            throw Object.assign(
              new Error(`Cannot commit replace restore because state.lock could not be copied into staging directory: ${lockCopyErr?.message ?? lockCopyErr}`),
              { code: 'bot/lock-copy-failed', cause: lockCopyErr },
            )
          }
        }
        backupOldDir = join(parentDir, `.${homeBase}.pre-restore-${stageId}`)
        if (existsSync(resolvedHome)) {
          await rename(resolvedHome, backupOldDir)
        }
        try {
          // Move existing unbacked-up <home>/backups and <home>/workspace into stageBotDir
          // via same-filesystem rename (falling back to cp only on EXDEV) so replace restore
          // preserves both historical backups and the default team workspace without duplicating
          // multi-GB directories before swap.
          for (const dirName of REPLACE_SWAP_PRESERVE_DIRS) {
            const oldDir = join(backupOldDir, dirName)
            const stageDirEntry = join(stageBotDir, dirName)
            if (existsSync(oldDir) && !existsSync(stageDirEntry)) {
              const moveRes = await moveDirWithExdevFallback(oldDir, stageDirEntry)
              if (!moveRes.fallbackUsed) {
                movedByRenameDirs.push(dirName)
              }
            }
          }
          if (typeof afterBackupOldHomeHook === 'function') {
            await afterBackupOldHomeHook({ stageDir, stageBotDir, stageDshDir, backupOldDir })
          }
          await rename(stageBotDir, resolvedHome)
        } catch (swapError) {
          if (existsSync(backupOldDir)) {
            while (movedByRenameDirs.length > 0) {
              const dirName = movedByRenameDirs[movedByRenameDirs.length - 1]
              const oldDir = join(backupOldDir, dirName)
              const stageDirEntry = join(stageBotDir, dirName)
              if (existsSync(stageDirEntry) && !existsSync(oldDir)) {
                try {
                  await moveDirWithExdevFallback(stageDirEntry, oldDir, { removeSrc: true })
                } catch (dirRbErr) {
                  preserveStageForRecovery = true
                  await rm(join(stageDir, RESTORE_STAGE_MARK), { force: true }).catch(() => {})
                  throw Object.assign(
                    new Error(`Replace restore swap failed (${swapError?.message ?? swapError}) and restoring ${dirName} directory failed (${dirRbErr?.message ?? dirRbErr}). Original data is preserved at ${backupOldDir} and ${dirName} at ${stageDirEntry}.`),
                    {
                      cause: swapError,
                      rollbackError: dirRbErr,
                      rollbackBackupDir: backupOldDir,
                    },
                  )
                }
              }
              movedByRenameDirs.pop()
            }
            if (!existsSync(resolvedHome)) {
              try {
                await rename(backupOldDir, resolvedHome)
              } catch (rollbackError) {
                throw Object.assign(
                  new Error(`Replace restore swap failed (${swapError?.message ?? swapError}) and restoring original home directory failed (${rollbackError?.message ?? rollbackError}). Original data is preserved at ${backupOldDir}.`),
                  {
                    cause: swapError,
                    rollbackError,
                    rollbackBackupDir: backupOldDir,
                  },
                )
              }
            } else {
              // Another process recreated resolvedHome in the brief window between renames.
              // Do not clobber the concurrent directory; preserve backupOldDir and surface its path.
              concurrentHomeConflict = true
              throw Object.assign(
                new Error(`Replace restore swap failed (${swapError?.message ?? swapError}) because "${resolvedHome}" was concurrently recreated before rollback. Original data is preserved at ${backupOldDir}.`),
                {
                  code: 'bot/swap-conflict',
                  cause: swapError,
                  rollbackBackupDir: backupOldDir,
                },
              )
            }
          }
          throw swapError
        }
      } else {
        await mkdir(resolvedHome, { recursive: true })
        await mkdir(rollbackBackupDir, { recursive: true })
        try {
          await copyStagedMerge(stageBotDir, resolvedHome, {
            overwriteFiles: mergeOverwriteFiles,
            shouldSkip: mergeSkipFilter?.shouldSkipBotHome ?? null,
            rollbackLog,
            rollbackBackupDir,
            fileMode: 0o600,
          })
        } catch (mergeErr) {
          const rb = await rollbackMergeFiles(rollbackLog, { warnings: report.warnings })
          await handleRollbackResult(rb, mergeErr)
          if (!hadExistingHome && existsSync(resolvedHome)) {
            await rm(resolvedHome, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
          }
          if (report.warnings.length > 0 && mergeErr && typeof mergeErr === 'object' && !Array.isArray(mergeErr.warnings)) {
            mergeErr.warnings = [...report.warnings]
          }
          throw mergeErr
        }
      }

      // Commit staged dsh-home entries (sessions/ handled separately from attachments/ and ui-plugins/).
      try {
        if (existsSync(stageDshDir)) {
          const dshEntries = await readdir(stageDshDir).catch(() => [])
          if (dshEntries.length > 0) {
            await mkdir(resolvedDshHome, { recursive: true })
            await mkdir(rollbackBackupDir, { recursive: true })

            const stageSessionsDir = join(stageDshDir, 'sessions')
            const hasStagedSessions = dshEntries.includes('sessions') && existsSync(stageSessionsDir)
            if (hasStagedSessions) {
              const targetSessionsDir = join(resolvedDshHome, 'sessions')
              if (mode === 'replace') {
                backupOldSessionsDir = join(resolvedDshHome, `.sessions.pre-restore-${stageId}`)
                if (existsSync(targetSessionsDir)) {
                  if (!lstatSync(targetSessionsDir).isDirectory()) {
                    throw new Error(`Cannot restore dsh-home/sessions: ${targetSessionsDir} exists and is not a directory`)
                  }
                  hadExistingSessionsDir = true
                  await rename(targetSessionsDir, backupOldSessionsDir)
                }
                attemptedReplaceSessionsMove = true
                await moveDirWithExdevFallback(stageSessionsDir, targetSessionsDir)
                movedSessionsIntoTarget = true
              } else {
                const adoptFullArchiveState = existingState === null
                await commitMergedSessions(stageSessionsDir, targetSessionsDir, {
                  adoptFullArchiveState,
                  excludeSessionIds: mergeSkipFilter?.excludedSessionIds ?? null,
                  rollbackLog,
                  rollbackBackupDir,
                  warnings: report.warnings,
                })
              }
            }

            for (const entryName of dshEntries) {
              if (entryName === 'sessions') continue
              const srcEntry = join(stageDshDir, entryName)
              const dstEntry = join(resolvedDshHome, entryName)
              const st = await stat(srcEntry)
              if (st.isDirectory()) {
                await mkdir(dstEntry, { recursive: true })
                await copyStagedMerge(srcEntry, dstEntry, {
                  overwriteAll: mode === 'replace',
                  rollbackLog,
                  rollbackBackupDir,
                })
              }
            }
          }
        }
      } catch (dshError) {
        const rb = await rollbackMergeFiles(rollbackLog, { warnings: report.warnings })
        await handleRollbackResult(rb, dshError)
        if (mode === 'replace') {
          const replaceRollbackFailures = []
          if (hadExistingSessionsDir && backupOldSessionsDir && existsSync(backupOldSessionsDir)) {
            const targetSessionsDir = join(resolvedDshHome, 'sessions')
            const failedSessionsDir = join(resolvedDshHome, `.sessions.failed-restore-${stageId}`)
            try {
              if (existsSync(targetSessionsDir)) {
                await rename(targetSessionsDir, failedSessionsDir)
              }
              await rename(backupOldSessionsDir, targetSessionsDir)
              await rm(failedSessionsDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
            } catch (rbErr) {
              replaceRollbackFailures.push({
                dstPath: targetSessionsDir,
                backupCopy: backupOldSessionsDir,
                message: rbErr?.message ?? String(rbErr),
              })
            }
          } else if ((movedSessionsIntoTarget || attemptedReplaceSessionsMove) && !hadExistingSessionsDir) {
            const targetSessionsDir = join(resolvedDshHome, 'sessions')
            if (existsSync(targetSessionsDir)) {
              try {
                await rm(targetSessionsDir, { recursive: true, force: true, maxRetries: 5 })
              } catch (rbErr) {
                replaceRollbackFailures.push({
                  dstPath: targetSessionsDir,
                  backupCopy: null,
                  message: rbErr?.message ?? String(rbErr),
                })
              }
            }
          }
          if (hadExistingHome && backupOldDir && existsSync(backupOldDir)) {
            const failedSwapDir = join(parentDir, `.${homeBase}.failed-restore-${stageId}`)
            try {
              if (existsSync(resolvedHome)) {
                await rename(resolvedHome, failedSwapDir)
              }
              while (movedByRenameDirs.length > 0) {
                const dirName = movedByRenameDirs[movedByRenameDirs.length - 1]
                const failedDir = join(failedSwapDir, dirName)
                const oldDir = join(backupOldDir, dirName)
                if (existsSync(failedDir) && !existsSync(oldDir)) {
                  await moveDirWithExdevFallback(failedDir, oldDir, { removeSrc: true })
                }
                movedByRenameDirs.pop()
              }
              await rename(backupOldDir, resolvedHome)
              await rm(failedSwapDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
            } catch (rbErr) {
              replaceRollbackFailures.push({
                dstPath: resolvedHome,
                backupCopy: backupOldDir,
                message: rbErr?.message ?? String(rbErr),
              })
            }
          } else if (!hadExistingHome) {
            if (existsSync(resolvedHome)) {
              await rm(resolvedHome, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
            }
            if (backupOldDir && existsSync(backupOldDir)) {
              await rm(backupOldDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
            }
          }
          if (replaceRollbackFailures.length > 0) {
            const summary = replaceRollbackFailures.map(f => `${f.dstPath}: ${f.message}`).join('; ')
            const preservedPaths = replaceRollbackFailures.map(f => f.backupCopy).filter(Boolean)
            const preservedDetail = preservedPaths.length > 0 ? ` Original data is preserved at ${preservedPaths.join(', ')}.` : ''
            throw Object.assign(
              new Error(`Restore failed (${dshError?.message ?? dshError}) and rollback encountered ${replaceRollbackFailures.length} error(s) (${summary}).${preservedDetail}`),
              {
                cause: dshError,
                rollbackFailures: replaceRollbackFailures,
                rollbackBackupDir: preservedPaths[0] ?? backupOldDir ?? backupOldSessionsDir,
                ...(report.warnings.length > 0 ? { warnings: [...report.warnings] } : {}),
              },
            )
          }
        } else if (!hadExistingHome && existsSync(resolvedHome)) {
          await rm(resolvedHome, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
        }
        if (report.warnings.length > 0 && dshError && typeof dshError === 'object' && !Array.isArray(dshError.warnings)) {
          dshError.warnings = [...report.warnings]
        }
        throw dshError
      }

      committed = true
      if (mode === 'replace' && backupOldDir && existsSync(backupOldDir)) {
        await rm(backupOldDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
      if (mode === 'replace' && backupOldSessionsDir && existsSync(backupOldSessionsDir)) {
        await rm(backupOldSessionsDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
    }

    // Serialize state.json read, merge, disk commit, and host reload under `withStateLock`
    // (and `withSecretsLock` when secrets.json is restored) so concurrent store.save() or
    // secrets writes cannot race with or be clobbered by a stale snapshot during copyStagedMerge.
    // Lock ordering: secrets lock (outer) -> state write lock (inner) matches secrets.js
    // (which calls rt.save() inside its mutate queue) to avoid deadlock.
    const runCommitAndReload = async () => {
      await runSecretsAndCommit()
      if (typeof reloadHost === 'function') {
        try {
          await reloadHost({ secretsRestored: report.secretsRestored, passphrase: reloadSecretsPassphrase })
        } catch (err) {
          report.warnings.push(`Restore committed on disk, but host reload failed: ${err?.message ?? err}`)
        }
      }
    }
    const withStateGuard = typeof withStateLock === 'function'
      ? fn => withStateLock(fn)
      : fn => fn()
    const withSecretsGuard = typeof withSecretsLock === 'function' && restoredSecretsBuf !== null
      ? fn => withSecretsLock(fn)
      : fn => fn()
    await withSecretsGuard(() => withStateGuard(runCommitAndReload))
  } finally {
    if (offlineLock) {
      offlineLock.release()
    }
    if (!hadExistingHome && !committed && !concurrentHomeConflict) {
      if (existsSync(resolvedHome)) {
        await rm(resolvedHome, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
      if (backupOldDir && existsSync(backupOldDir)) {
        await rm(backupOldDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
      }
    }
    if (!preserveStageForRecovery) {
      await rm(stageDir, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    }
  }

  // Re-bind workspaceId via ensureWorkspace().
  // Disk commit has already succeeded; report any post-commit workspace error as a warning
  // instead of misreporting the committed restore as failed.
  if (typeof ensureWorkspace === 'function') {
    try {
      const boundWorkspaceId = await ensureWorkspace()
      report.workspaceId = boundWorkspaceId
      if (typeof boundWorkspaceId === 'string' && boundWorkspaceId !== '') {
        const rebindWorkspaceOnDisk = async () => {
          const liveStatePath = join(resolvedHome, 'state.json')
          if (!existsSync(liveStatePath)) return
          let tmp = ''
          try {
            if (typeof beforeSwapHook === 'function') await beforeSwapHook()
            const liveState = JSON.parse(await readFile(liveStatePath, 'utf8'))
            if (liveState && liveState.workspaceId !== boundWorkspaceId && !liveState.workspaceId) {
              liveState.workspaceId = boundWorkspaceId
              tmp = `${liveStatePath}.ws-${process.pid}-${Date.now()}.tmp`
              await writeFileFlushed(tmp, `${JSON.stringify(liveState, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
              let syncSwapGuard
              if (typeof beforeSwapHook === 'function') {
                const preCheck = beforeSwapHook()
                if (preCheck && typeof preCheck.then === 'function') {
                  await preCheck
                } else {
                  syncSwapGuard = () => {
                    const res = beforeSwapHook()
                    if (res && typeof res.then === 'function') {
                      res.catch(() => {})
                      throw new Error('beforeSwapHook must remain synchronous during atomic replace')
                    }
                  }
                }
              }
              await replaceFile(tmp, liveStatePath, syncSwapGuard)
              tmp = ''
              if (typeof reloadHost === 'function') await reloadHost({ secretsRestored: false })
            }
          } catch (err) {
            if (tmp) {
              await rm(tmp, { force: true }).catch(() => {})
            }
            report.warnings.push(`Restore committed on disk, but persisting rebound workspaceId failed: ${err?.message ?? err}`)
          }
        }
        if (typeof withStateLock === 'function') {
          await withStateLock(rebindWorkspaceOnDisk)
        } else {
          await rebindWorkspaceOnDisk()
        }
      }
    } catch (err) {
      report.warnings.push(`Restore committed on disk, but workspace rebinding failed: ${err?.message ?? err}`)
    }
  }

  return {
    ok: true,
    committed: true,
    manifest,
    report,
    ...(report.warnings.length > 0 ? { warnings: report.warnings } : {}),
  }
}

// Explicit allowlist of local-only credential/identity/config entries preserved across
// `--mode replace` restores when absent from the archive. Rebuildable caches, transient
// files (`api-endpoint.json`, `inflight.json`, `update.json`), lockfiles (`state.lock`,
// `secrets.lock`), and unbacked-up `coordination.sqlite*` are intentionally excluded.
const REPLACE_PRESERVE_BOT_ENTRIES = Object.freeze([
  ...SENSITIVE_UNENCRYPTED_BOT_ENTRIES,
  'secrets.json',
  'backup-config.json',
])

// Local-only entries that take precedence over any staged archive copy during replace:
// `backup-config.json` is sanitized/disabled when staged from an archive, so an existing
// local `backup-config.json` (with the user's remote target and schedule) must be preserved
// rather than reset to defaults; the sanitized archive copy is only used when none exists locally.
const REPLACE_PREFER_LOCAL_BOT_ENTRIES = new Set(['backup-config.json'])

const REPLACE_SWAP_PRESERVE_DIRS = Object.freeze([
  'backups',
  'workspace',
])

async function preserveLocalFilesForReplace(existingHome, stageBotDir) {
  // Never copy live lock files (state.lock, secrets.lock); offline replace runs without live locks.
  // Skip `backups` and `workspace` here — they are moved via same-filesystem rename during the replace swap window.
  // Strictly propagate any copy failure BEFORE swapping directories so local secrets/.env/config are never lost.
  for (const name of REPLACE_PRESERVE_BOT_ENTRIES) {
    const src = join(existingHome, name)
    const dst = join(stageBotDir, name)
    if (!existsSync(src)) continue
    if (existsSync(dst) && !REPLACE_PREFER_LOCAL_BOT_ENTRIES.has(name)) continue
    await cp(src, dst, { recursive: true, force: true, preserveTimestamps: true })
  }

  const existingProfiles = join(existingHome, 'browser-profiles')
  if (existsSync(existingProfiles)) {
    const profileEntries = await readdir(existingProfiles, { withFileTypes: true })
    for (const dirent of profileEntries) {
      if (!dirent.isDirectory()) continue
      const srcProfileDir = join(existingProfiles, dirent.name)
      const dstProfileDir = join(stageBotDir, 'browser-profiles', dirent.name)
      const srcCookies = join(srcProfileDir, 'cookies.json')
      const dstCookies = join(dstProfileDir, 'cookies.json')
      if (existsSync(srcCookies) && !existsSync(dstCookies)) {
        await mkdir(dirname(dstCookies), { recursive: true, mode: 0o700 })
        await cp(srcCookies, dstCookies, { preserveTimestamps: true })
      }
      // Preserve Chromium Default/Cookies*, Default/Login Data*, and Default/Network/Cookies*
      for (const [subRel, prefixRe] of [
        ['Default', /^(?:Cookies|Login Data)/i],
        [join('Default', 'Network'), /^Cookies/i],
      ]) {
        const srcSub = join(srcProfileDir, subRel)
        if (!existsSync(srcSub)) continue
        let subEntries
        try {
          subEntries = await readdir(srcSub, { withFileTypes: true })
        } catch (err) {
          if (err?.code === 'ENOENT') continue
          throw err
        }
        for (const sub of subEntries) {
          if (!sub.isFile() || !prefixRe.test(sub.name)) continue
          const srcFile = join(srcSub, sub.name)
          const dstFile = join(dstProfileDir, subRel, sub.name)
          if (existsSync(dstFile)) continue
          await mkdir(dirname(dstFile), { recursive: true, mode: 0o700 })
          await cp(srcFile, dstFile, { preserveTimestamps: true })
        }
      }
    }
  }
}

function sanitizeScriptStoreKey(raw) {
  return String(raw ?? 'default').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 120) || 'default'
}

/**
 * Build a filter for `merge` mode (when `existingState !== null`) that excludes
 * bot-, room-, and session-scoped staged files belonging exclusively to
 * `skippedBots` / `skippedRooms` so colliding local entities are never polluted
 * by unmerged archive files.
 */
function buildMergeSkipFilter(incomingState, finalState, {
  skippedBots = [],
  skippedRooms = [],
  addedBots = [],
  addedRooms = [],
} = {}) {
  const skippedBotSet = new Set(skippedBots.filter(Boolean))
  const skippedRoomSet = new Set(skippedRooms.filter(Boolean))
  const excludedDirs = new Set()
  const excludedFiles = new Set()
  const excludedPrefixes = []
  const keptScriptStoreFiles = new Set()
  const keptRoomStorePrefixes = []

  for (const botId of addedBots) {
    if (typeof botId === 'string' && botId !== '') {
      keptScriptStoreFiles.add(`script-stores/${sanitizeScriptStoreKey(`bot-${botId}`).toLowerCase()}.json`)
    }
  }

  for (const roomId of addedRooms) {
    if (typeof roomId !== 'string' || roomId === '') continue
    keptRoomStorePrefixes.push(`script-stores/${sanitizeScriptStoreKey(`group-${roomId}`).toLowerCase()}-`)
    const finalRoom = finalState?.rooms?.[roomId]
    if (!finalRoom || typeof finalRoom !== 'object') continue
    const memberIds = new Set()
    if (Array.isArray(finalRoom.members)) {
      for (const m of finalRoom.members) {
        if (typeof m === 'string' && m !== '') memberIds.add(m)
      }
    }
    for (const mapName of ['sessions', 'segments', 'memberDirs']) {
      if (finalRoom[mapName] && typeof finalRoom[mapName] === 'object') {
        for (const m of Object.keys(finalRoom[mapName])) {
          if (m !== '') memberIds.add(m)
        }
      }
    }
    for (const memberId of memberIds) {
      keptScriptStoreFiles.add(`script-stores/${sanitizeScriptStoreKey(`group-${roomId}-${memberId}`).toLowerCase()}.json`)
    }
  }

  for (const botId of skippedBotSet) {
    const lowerId = botId.toLowerCase()
    excludedDirs.add(`memory/bots/${lowerId}`)
    excludedDirs.add(`browser-profiles/${lowerId}`)
    excludedDirs.add(`browser-downloads/${lowerId}`)
    excludedDirs.add(`btw/${lowerId}`)
    excludedFiles.add(`side/${lowerId}.json`)
    excludedFiles.add(`script-stores/${sanitizeScriptStoreKey(`bot-${botId}`).toLowerCase()}.json`)
  }

  for (const roomId of skippedRoomSet) {
    const lowerRoom = roomId.toLowerCase()
    excludedDirs.add(`memory/groups/${lowerRoom}`)
    excludedFiles.add(`ledger/${bookFile(`group-${roomId}`).toLowerCase()}`)
    excludedPrefixes.push(`script-stores/${sanitizeScriptStoreKey(`group-${roomId}`).toLowerCase()}-`)
    const incomingRoom = incomingState?.rooms?.[roomId]
    if (Array.isArray(incomingRoom?.members)) {
      for (const memberId of incomingRoom.members) {
        if (typeof memberId === 'string' && memberId !== '') {
          excludedFiles.add(`script-stores/${sanitizeScriptStoreKey(`group-${roomId}-${memberId}`).toLowerCase()}.json`)
        }
      }
    }
  }

  const skippedSessions = collectEntitySessionIds(incomingState?.bots, incomingState?.rooms, skippedBots, skippedRooms)
  const keptSessions = collectEntitySessionIds(finalState?.bots, finalState?.rooms, addedBots, addedRooms)
  const excludedSessionIds = new Set()
  for (const sid of skippedSessions) {
    if (keptSessions.has(sid)) continue
    excludedSessionIds.add(sid)
    try {
      const encodedSid = encodeDshSegment(sid)
      if (encodedSid) excludedSessionIds.add(encodedSid)
    } catch { /* ignore empty */ }
    excludedFiles.add(`segment-notes/${segmentNoteFile(sid).toLowerCase()}`)
    excludedFiles.add(`segment-notes/${segmentNoteFile(`${sid}~rest`).toLowerCase()}`)
    excludedFiles.add(`resolved-views/${resolvedViewsFile(sid).toLowerCase()}`)
    const logDir = sanitizeLogSegment(sid, 'session')
    if (logDir && logDir !== 'session') {
      excludedDirs.add(`script-logs/${logDir.toLowerCase()}`)
    }
  }

  const shouldSkipBotHome = (relPath, isDir) => {
    const lower = String(relPath).toLowerCase()
    if (isDir) {
      return excludedDirs.has(lower)
    }
    if (keptScriptStoreFiles.has(lower)) return false
    if (excludedFiles.has(lower)) return true
    for (const dir of excludedDirs) {
      if (lower.startsWith(`${dir}/`)) return true
    }
    let longestExcludedPrefix = 0
    for (const prefix of excludedPrefixes) {
      if (lower.startsWith(prefix) && prefix.length > longestExcludedPrefix) {
        longestExcludedPrefix = prefix.length
      }
    }
    if (longestExcludedPrefix > 0) {
      let longestKeptPrefix = 0
      for (const prefix of keptRoomStorePrefixes) {
        if (lower.startsWith(prefix) && prefix.length > longestKeptPrefix) {
          longestKeptPrefix = prefix.length
        }
      }
      if (longestExcludedPrefix > longestKeptPrefix) return true
    }
    return false
  }

  return { shouldSkipBotHome, excludedSessionIds }
}

async function commitMergedSessions(stageSessionsDir, targetSessionsDir, {
  adoptFullArchiveState = false,
  excludeSessionIds = null,
  rollbackLog = [],
  rollbackBackupDir = '',
  warnings = [],
} = {}) {
  await mkdir(targetSessionsDir, { recursive: true })
  // Index existing local session directories by sessionDirName -> { groupDir, fullPath }.
  const existingBySession = new Map()
  const existingGroups = await readdir(targetSessionsDir, { withFileTypes: true }).catch(() => [])
  for (const grp of existingGroups) {
    if (!grp.isDirectory()) continue
    const grpPath = join(targetSessionsDir, grp.name)
    const sessDirs = await readdir(grpPath, { withFileTypes: true }).catch(() => [])
    for (const sess of sessDirs) {
      if (!sess.isDirectory()) continue
      existingBySession.set(sess.name, { groupDir: grp.name, fullPath: join(grpPath, sess.name) })
    }
  }

  const stagedGroups = await readdir(stageSessionsDir, { withFileTypes: true })
  for (const grp of stagedGroups) {
    if (!grp.isDirectory()) continue
    const srcGrpPath = join(stageSessionsDir, grp.name)
    const stagedSessDirs = await readdir(srcGrpPath, { withFileTypes: true })
    for (const sess of stagedSessDirs) {
      if (!sess.isDirectory()) continue
      if (excludeSessionIds && excludeSessionIds.has(sess.name)) {
        continue
      }
      const existing = existingBySession.get(sess.name)
      const srcSessPath = join(srcGrpPath, sess.name)
      const dstSessPath = join(targetSessionsDir, grp.name, sess.name)
      if (!adoptFullArchiveState && existing !== undefined) {
        // Local session already exists (in same or another group dir): skip to avoid overwriting or creating cross-group duplicates.
        continue
      }
      if (adoptFullArchiveState && existing !== undefined && existing.groupDir !== grp.name) {
        // Relocate conflicting local directory to rollbackBackupDir so no cross-group duplicate remains.
        const movedBackup = join(rollbackBackupDir, `sess-dir-${rollbackLog.length}`)
        await moveDirWithExdevFallback(existing.fullPath, movedBackup, {
          removeSrc: true,
          onSrcRemoveError: (rmErr) => {
            const detail = `Failed to remove relocated cross-group session directory "${existing.fullPath}" after cross-device move: ${rmErr?.message ?? rmErr}`
            warnings.push(detail)
            console.warn(`[backup] ${detail}`)
          },
        })
        rollbackLog.push({ isDirMove: true, dstPath: existing.fullPath, backupCopy: movedBackup })
      }
      await mkdir(dstSessPath, { recursive: true })
      await copyStagedMerge(srcSessPath, dstSessPath, {
        overwriteAll: adoptFullArchiveState,
        rollbackLog,
        rollbackBackupDir,
      })
    }
  }
}

async function copyStagedMerge(srcDir, dstDir, {
  overwriteAll = false,
  overwriteFiles = new Set(),
  shouldSkip = null,
  rollbackLog = [],
  rollbackBackupDir = '',
  relBase = '',
  fileMode = null,
} = {}) {
  const entries = await readdir(srcDir, { withFileTypes: true })
  for (const dirent of entries) {
    const srcPath = join(srcDir, dirent.name)
    const dstPath = join(dstDir, dirent.name)
    const relPath = relBase ? `${relBase}/${dirent.name}` : dirent.name
    if (typeof shouldSkip === 'function' && shouldSkip(relPath, dirent.isDirectory())) {
      continue
    }
    if (dirent.isDirectory()) {
      await mkdir(dstPath, fileMode !== null ? { recursive: true, mode: 0o700 } : { recursive: true })
      await copyStagedMerge(srcPath, dstPath, { overwriteAll, overwriteFiles, shouldSkip, rollbackLog, rollbackBackupDir, relBase: relPath, fileMode })
    } else if (dirent.isFile()) {
      const existed = existsSync(dstPath)
      const shouldOverwrite = overwriteAll || overwriteFiles.has(relPath) || !existed
      if (!shouldOverwrite) continue
      let backupCopy = null
      if (existed && rollbackBackupDir) {
        backupCopy = join(rollbackBackupDir, `bak-${rollbackLog.length}`)
        await copyFile(dstPath, backupCopy)
      }
      const st = await stat(srcPath)
      const tempPath = `${dstPath}.restore-${process.pid}-${Date.now()}.tmp`
      try {
        await copyFile(srcPath, tempPath)
        if (relPath === 'secrets.json' || fileMode !== null) {
          await chmod(tempPath, relPath === 'secrets.json' ? 0o600 : fileMode).catch(() => {})
        }
        await replaceFile(tempPath, dstPath)
      } catch (err) {
        await rm(tempPath, { force: true }).catch(() => {})
        throw err
      }
      rollbackLog.push({ dstPath, existed, backupCopy, mode: st.mode & 0o777 })
    }
  }
}

export async function moveDirWithExdevFallback(srcDir, dstDir, {
  removeSrc = false,
  renameImpl = rename,
  rmImpl = rm,
  onSrcRemoveError = null,
} = {}) {
  try {
    await renameImpl(srcDir, dstDir)
    return { fallbackUsed: false, srcRemoved: true }
  } catch (err) {
    if (err?.code !== 'EXDEV') throw err
  }
  const dstParent = dirname(dstDir)
  const crossDevTmp = join(dstParent, `.${basename(dstDir)}.exdev-${process.pid}-${Date.now()}-${randomBytes(3).toString('hex')}`)
  try {
    await cp(srcDir, crossDevTmp, { recursive: true, preserveTimestamps: true })
    await rename(crossDevTmp, dstDir)
  } catch (copyErr) {
    await rm(crossDevTmp, { recursive: true, force: true, maxRetries: 5 }).catch(() => {})
    throw copyErr
  }
  if (!removeSrc) {
    return { fallbackUsed: true, srcRemoved: false }
  }
  try {
    await rmImpl(srcDir, { recursive: true, force: true, maxRetries: 5 })
    return { fallbackUsed: true, srcRemoved: true }
  } catch (rmErr) {
    if (typeof onSrcRemoveError === 'function') {
      onSrcRemoveError(rmErr, srcDir)
    } else {
      console.warn(`[backup] Failed to remove source directory "${srcDir}" after EXDEV fallback copy to "${dstDir}": ${rmErr?.message ?? rmErr}`)
    }
    return { fallbackUsed: true, srcRemoved: false, srcRemoveError: rmErr }
  }
}

export async function rollbackMergeFiles(rollbackLog, { warnings = [], moveDirImpl = moveDirWithExdevFallback } = {}) {
  const failures = []
  for (let i = rollbackLog.length - 1; i >= 0; i -= 1) {
    const entry = rollbackLog[i]
    try {
      if (entry.isDirMove && entry.backupCopy && existsSync(entry.backupCopy)) {
        await mkdir(dirname(entry.dstPath), { recursive: true })
        await moveDirImpl(entry.backupCopy, entry.dstPath, {
          removeSrc: true,
          onSrcRemoveError: (rmErr) => {
            const detail = `Failed to remove rollback backup directory "${entry.backupCopy}" after cross-device restore to "${entry.dstPath}": ${rmErr?.message ?? rmErr}`
            warnings.push(detail)
            console.warn(`[backup] ${detail}`)
          },
        })
      } else if (entry.existed && entry.backupCopy && existsSync(entry.backupCopy)) {
        const tmp = `${entry.dstPath}.rb-${process.pid}-${Date.now()}.tmp`
        try {
          await copyFile(entry.backupCopy, tmp)
          await replaceFile(tmp, entry.dstPath)
        } catch (err) {
          await rm(tmp, { force: true }).catch(() => {})
          throw err
        }
      } else if (!entry.existed) {
        await rm(entry.dstPath, { force: true })
      }
    } catch (err) {
      failures.push({
        dstPath: entry.dstPath,
        backupCopy: entry.backupCopy ?? null,
        message: err?.message ?? String(err),
      })
    }
  }
  return { ok: failures.length === 0, failures }
}
