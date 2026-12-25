// Shared corruption detection and offline repair command helpers for host, CLI, and client.
// Kept dependency-free so both Node host/CLI modules and browser bundles can import it.

export const OFFLINE_REPAIR_DOCS_URL = 'https://github.com/Fei-Craft/DS-Bot/blob/main/docs/known-issues.md#a-bot-session-will-not-open-toolresult-is-outside-an-open-turn-or-out-of-step-orphan-toolresult'
export const OFFLINE_REPAIR_DSH_VERSION = '0.2.2-rc.5'
export const OFFLINE_REPAIR_CORDIS_VERSION = '4.1.0'
export const REMOTE_CORRUPT_SESSION_MESSAGE = 'This session log is corrupt and quarantined read-only on your computer. Open DS Bot on your computer to view offline recovery instructions.'

const CATALOG_PACKAGE = '@deepseek-ai/dsh-session-format-catalog'
const DSH_REPAIR_PACKAGES = Object.freeze([
  '@deepseek-ai/dsh-error',
  '@deepseek-ai/dsh-scope',
  '@deepseek-ai/dsh-session',
  CATALOG_PACKAGE,
])

export const OFFLINE_REPAIR_PACKAGES = Object.freeze([
  'ds-bot',
  `@deepseek-ai/cordis@${OFFLINE_REPAIR_CORDIS_VERSION}`,
  ...DSH_REPAIR_PACKAGES.map(name => `${name}@${OFFLINE_REPAIR_DSH_VERSION}`),
])

const CORRUPT_MESSAGE_RE = /\b(?:stored|session)\s+log\s+is\s+corrupt\b|\b(?:stored\s+)?session(?:\s+"[^"]+"|\s+log(?:\s+[^.\n]{0,60})?)?\s+is\s+corrupt\b|\bcorrupt session log\b|\bcorrupt Zstandard session log\b|\bSessionFormatError\b|\btool\/result is outside an open turn\b|\btool\/result does not match an open turn and step\b|\bleaves unresolved tool call\b|\bhas seq gap\b/i
const CONTROL_CHAR_RE = /[\p{Cc}\p{Cf}]/u
const SESSION_ID_RE = /^[\w-]{1,128}$/
const PERSISTENCE_FAILED_CODE = 'SESSION_QUERY_PERSISTENCE_FAILED'
const ABORT_OR_TIMEOUT_CODES = new Set([
  'ABORT_ERR',
  'SESSION_QUERY_ABORTED',
  'gateway/cancelled',
  'ETIMEDOUT',
])
const EXPLICIT_CORRUPT_ERROR_NAMES = new Set([
  'SessionPersistenceCorruptionError',
  'SessionFormatError',
])
const GATEWAY_WRAPPED_ERROR_CODES = new Set([
  'gateway/internal',
  'INTERNAL_ERROR',
  'UNKNOWN',
  'ERR_INTERNAL',
])
const MESSAGE_MATCHABLE_ERROR_CODES = new Set([
  ...GATEWAY_WRAPPED_ERROR_CODES,
  'SESSION_QUERY_CORRUPT_SESSION',
])

const PERSISTENCE_CORRUPT_ERROR_CODES = new Set([
  'session/log_unreadable',
  'SESSION_DATA_CORRUPT',
  'bot/session-corrupt',
])

const EXPLICIT_CORRUPT_ERROR_CODES = new Set([
  'SESSION_QUERY_CORRUPT_SESSION',
  ...PERSISTENCE_CORRUPT_ERROR_CODES,
])

// Permanent on-disk header/identity corruption messages that DSH 0.2.2-rc.5
// `dsh-session-persistence-jsonl` throws as plain `Error` (no errno/code),
// which `dsh-session-query` wraps in `SESSION_QUERY_PERSISTENCE_FAILED`.
const PERMANENT_PERSISTENCE_CAUSE_RE = /^(?:corrupt session log\b|corrupt Zstandard session log\b|session generation filename identifies v\d+, but its header identifies v\d+|session header uses retired policy baseline fields\b)/i
const DUPLICATE_SESSION_ID_RE = /^duplicate JSONL session id "([\s\S]+)" appears in multiple project directories$/
// Serialized `SESSION_QUERY_PERSISTENCE_FAILED` payloads over RPC/IPC omit `.cause`;
// only match DSH's exact query wrapper prefix immediately followed by an anchored
// permanent persistence corruption message (never an OS error whose path mentions it).
const SERIALIZED_PERSISTENCE_CORRUPT_RE = /^(?:failed to (?:observe|read stored) session "[^"\r\n]+": |session persistence listing failed: )(?:corrupt session log\b|corrupt Zstandard session log\b|session generation filename identifies v\d+, but its header identifies v\d+|session header uses retired policy baseline fields\b|duplicate JSONL session id "[\s\S]+" appears in multiple project directories$)/i
const LEGACY_FLAT_LAYOUT_RE = /^session artifact "(?:\\.|[^"\\])+" uses the unsupported flat-file layout\b/
const ENCODING_MISMATCH_RE = /^session artifact "(?:\\.|[^"\\])+" uses \.jsonl(?:\.zstd)?, but this backend is configured for compression\b/
const RETIRED_POLICY_BASELINE_RE = /^session header uses retired policy baseline fields\b/i
const GENERATION_VERSION_MISMATCH_RE = /^session generation filename identifies v\d+, but its header identifies v\d+/i
const UNSUPPORTED_MIGRATION_RE = /(?:;\s*source v\d+ artifact remains unchanged\b|conflicts with its parent catalog\b)/i
const CORRUPT_LOG_PATH_RE = /^corrupt session log "([\s\S]+?)": /
const RAW_LOG_CAPTURE_RE = /\(raw log: ([\s\S]+?\.jsonl(?:\.zstd)?)\)$/
const GEN_VERSION_SUFFIX_RE = /\.v(\d+)\.jsonl(?:\.zstd)?$/
const SQLITE_TRANSIENT_OR_IO_CODE_RE = /^SQLITE_(?:BUSY|LOCKED|IOERR|NOMEM|FULL|PROTOCOL|INTERRUPT|ABORT|CANTOPEN|READONLY|PERM|NOLFS|AUTH)/

function isHistoricalRawLog(rawPath) {
  const match = GEN_VERSION_SUFFIX_RE.exec(rawPath)
  if (match === null) return /\.jsonl(?:\.zstd)?$/.test(rawPath)
  return Number(match[1]) < 4
}

function collectErrorChain(error) {
  const nodes = []
  const seen = new Set()
  const stack = [error]
  while (stack.length > 0) {
    const current = stack.pop()
    if (current === undefined || current === null || typeof current !== 'object') continue
    if (seen.has(current)) continue
    seen.add(current)
    nodes.push(current)
    if (Array.isArray(current.errors)) {
      for (let i = current.errors.length - 1; i >= 0; i -= 1) stack.push(current.errors[i])
    }
    if (current.cause !== undefined && current.cause !== null) stack.push(current.cause)
  }
  return nodes
}

function hasLiveCause(node) {
  return (node?.cause !== undefined && node.cause !== null)
    || (Array.isArray(node?.errors) && node.errors.length > 0)
}

function isCompressionDecodeError(node) {
  return typeof node?.code === 'string' && (
    node.code.startsWith('ZSTD_')
    || node.code.startsWith('ERR_ZSTD')
    || node.code.startsWith('Z_')
  )
}

function isAbortOrTimeoutNode(node) {
  if (node?.name === 'AbortError' || node?.name === 'TimeoutError') return true
  return typeof node?.code === 'string' && ABORT_OR_TIMEOUT_CODES.has(node.code)
}

function isSystemOrSqliteError(node) {
  if (node === undefined || node === null || typeof node !== 'object') return false
  if (isCompressionDecodeError(node)) return false
  if (typeof node.syscall === 'string') return true
  if (typeof node.errcode === 'number') return true
  if (typeof node.code === 'string') {
    if (node.code === 'ERR_SQLITE_ERROR' || SQLITE_TRANSIENT_OR_IO_CODE_RE.test(node.code)) return true
    if (/^E(?!RR_)[A-Z0-9_]+$/.test(node.code)) return true
  }
  return typeof node.errno === 'number'
}

// Excludes transient, abort/timeout, OS errno, SQLite, whole-root misconfiguration,
// and cross-session historical v3->v4 migration scan failures anywhere in `chain`.
function hasExcludedCause(chain) {
  for (const node of chain) {
    if (isAbortOrTimeoutNode(node) || isSystemOrSqliteError(node)) return true
  }
  let historicalRawLogPath
  let historicalIndex = -1
  for (let i = 0; i < chain.length; i += 1) {
    const node = chain[i]
    const msg = String(node.message ?? '')
    const rawMatch = RAW_LOG_CAPTURE_RE.exec(msg)
    if (ENCODING_MISMATCH_RE.test(msg) || LEGACY_FLAT_LAYOUT_RE.test(msg)) return true
    if (node.name === 'SessionFormatUnsupportedError' || node.name === 'SessionFormatUnsupportedMigrationError') {
      const msgWithoutRawLog = rawMatch !== null ? msg.slice(0, rawMatch.index).trimEnd() : msg
      if (UNSUPPORTED_MIGRATION_RE.test(msgWithoutRawLog)) return true
      if (rawMatch !== null && isHistoricalRawLog(rawMatch[1])) return true
    }
    if (historicalRawLogPath === undefined
      && node.name === 'SessionPersistenceCorruptionError'
      && rawMatch !== null
      && isHistoricalRawLog(rawMatch[1])) {
      historicalRawLogPath = rawMatch[1]
      historicalIndex = i
    }
  }
  if (historicalRawLogPath !== undefined) {
    for (let i = historicalIndex + 1; i < chain.length; i += 1) {
      const msg = String(chain[i].message ?? '')
      if (RETIRED_POLICY_BASELINE_RE.test(msg) || GENERATION_VERSION_MISMATCH_RE.test(msg)) {
        return true
      }
      const pathMatch = CORRUPT_LOG_PATH_RE.exec(msg)
      if (pathMatch !== null && pathMatch[1] !== historicalRawLogPath) {
        return true
      }
    }
  }
  return false
}

function hasPersistenceCorruptCause(chain) {
  for (let i = 1; i < chain.length; i += 1) {
    const node = chain[i]
    if (typeof node.name === 'string' && EXPLICIT_CORRUPT_ERROR_NAMES.has(node.name)) return true
    if (typeof node.code === 'string' && PERSISTENCE_CORRUPT_ERROR_CODES.has(node.code)) return true
    if (node.code === 'SESSION_QUERY_CORRUPT_SESSION' && CORRUPT_MESSAGE_RE.test(String(node.message ?? ''))) {
      return true
    }
    if (node.code === PERSISTENCE_FAILED_CODE) {
      if (!hasLiveCause(node) && SERIALIZED_PERSISTENCE_CORRUPT_RE.test(String(node.message ?? ''))) {
        return true
      }
      continue
    }
    if (node.code === undefined || node.code === null || node.code === '') {
      const msg = String(node.message ?? '')
      if (PERMANENT_PERSISTENCE_CAUSE_RE.test(msg) || DUPLICATE_SESSION_ID_RE.test(msg)) return true
    }
  }
  return false
}

/**
 * Extract the `(raw log: <path>)` annotation DSH includes on persistence corruption errors.
 */
export function extractRawLogPath(error) {
  if (error === undefined || error === null) return undefined
  const message = String(error?.message ?? error ?? '')
  const match = /\(raw log:\s*([^)\r\n]+)\)/.exec(message)
  const path = match?.[1]?.trim()
  return path && path.length > 0 ? path : undefined
}

/**
 * Extract the sessionId targeted by a DSH error or RemoteError (walking `cause` chains
 * and checking both top-level `sessionId` and `details.sessionId`).
 */
export function errorSessionId(error) {
  if (error === undefined || error === null || typeof error !== 'object') return undefined
  for (const node of collectErrorChain(error)) {
    if (typeof node.sessionId === 'string' && node.sessionId !== '') return node.sessionId
    if (typeof node.details?.sessionId === 'string' && node.details.sessionId !== '') return node.details.sessionId
  }
  return undefined
}

/**
 * Extract a quoted `session "<id>"` identifier from an error message (or its cause chain).
 */
export function quotedSessionIdFromError(error) {
  if (error === undefined || error === null) return undefined
  if (typeof error !== 'object') {
    return /\bsession\s+"([^"]+)"/i.exec(String(error))?.[1]
  }
  for (const node of collectErrorChain(error)) {
    const match = /\bsession\s+"([^"]+)"/i.exec(String(node?.message ?? node))?.[1]
    if (match !== undefined) return match
  }
  return undefined
}

/**
 * Extract the duplicated session id from DSH's `duplicate JSONL session id "<id>"` error.
 */
export function duplicateSessionIdFromError(error) {
  if (error === undefined || error === null) return undefined
  if (typeof error !== 'object') return DUPLICATE_SESSION_ID_RE.exec(String(error))?.[1]
  for (const node of collectErrorChain(error)) {
    const match = DUPLICATE_SESSION_ID_RE.exec(String(node?.message ?? node))
    if (match !== null) return match[1]
  }
  return undefined
}

/**
 * True when a raw log path identifies a different session than `sessionId`
 * (covering both `<other>.v4.jsonl.zstd` and canonical `<other>/session.v4.jsonl.zstd`).
 */
export function isForeignRawLogPath(sessionId, rawPath) {
  if (typeof rawPath !== 'string' || rawPath === '') return false
  const normalized = rawPath.replaceAll('\\', '/')
  const parts = normalized.split('/').filter(Boolean)
  const file = parts.at(-1) ?? ''
  const parent = parts.at(-2) ?? ''
  const stem = file.replace(/\.v\d+\.jsonl(?:\.zstd)?$|\.jsonl(?:\.zstd)?$/i, '')
  if (file === sessionId || stem === sessionId || parent === sessionId) {
    return false
  }
  if (stem === 'session') return parent !== '' && SESSION_ID_RE.test(parent)
  return stem !== '' && SESSION_ID_RE.test(stem)
}

/**
 * True when an error identifies a different session than `sessionId` via structured
 * `sessionId`/`details.sessionId`/`cause`, a quoted `session "<other>"` or duplicate-id
 * message, or an unquoted foreign `(raw log: ...)` path.
 */
export function isForeignSessionError(error, sessionId) {
  if (error === undefined || error === null || typeof sessionId !== 'string' || sessionId === '') return false
  const sid = errorSessionId(error)
  if (sid !== undefined && sid !== sessionId) return true
  const dupSid = duplicateSessionIdFromError(error)
  if (dupSid !== undefined && dupSid !== sessionId) return true
  const quoted = quotedSessionIdFromError(error)
  if (quoted !== undefined && quoted !== sessionId) return true
  if (quoted !== sessionId) {
    const rawPath = extractRawLogPath(error) ?? (typeof error === 'object' ? extractRawLogPath(error.cause) : undefined)
    if (rawPath !== undefined && isForeignRawLogPath(sessionId, rawPath)) return true
  }
  return false
}

/**
 * True when a DSH `SESSION_QUERY_PERSISTENCE_FAILED` error wraps a permanent
 * session-log corruption cause (walking `cause` chains and excluding aborts,
 * timeouts, OS errno, SQLite, whole-root misconfiguration, and cross-session
 * migration failures).
 */
export function isPersistenceWrappedCorruptSessionError(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  if (error.code !== PERSISTENCE_FAILED_CODE) return false
  const chain = collectErrorChain(error)
  if (hasExcludedCause(chain)) return false
  if (hasPersistenceCorruptCause(chain)) return true
  if (!hasLiveCause(error)) {
    return SERIALIZED_PERSISTENCE_CORRUPT_RE.test(String(error.message ?? ''))
  }
  return false
}

/**
 * True when a passive DSH RPC/gateway probe error carries a gateway-wrapped code
 * (e.g. `gateway/internal`) whose message or cause matches a DSH corruption error.
 */
export function isGatewayWrappedCorruptSessionError(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  return typeof error.code === 'string'
    && GATEWAY_WRAPPED_ERROR_CODES.has(error.code)
    && isCorruptSessionError(error)
}

/**
 * True only when the error carries an explicit DSH session corruption error code
 * (never a bare `error.name` or loose message match, and never wrapping an excluded
 * transient/abort/OS/SQLite/cross-session migration cause).
 */
export function hasExplicitCorruptSessionCode(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  if (typeof error.code !== 'string' || !EXPLICIT_CORRUPT_ERROR_CODES.has(error.code)) return false
  return !hasExcludedCause(collectErrorChain(error))
}

/**
 * True when the error explicitly identifies DSH session persistence or format
 * corruption by its error name or code (never a loose text match). Callers that
 * must exclude bare `error.name` spoofing from startup/preset hooks should use
 * `hasExplicitCorruptSessionCode` instead and verify passively.
 */
export function isExplicitCorruptSessionError(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  if (hasExplicitCorruptSessionCode(error)) return true
  if (typeof error.name === 'string' && EXPLICIT_CORRUPT_ERROR_NAMES.has(error.name)) {
    return !hasExcludedCause(collectErrorChain(error))
  }
  return false
}

/**
 * Detect DSH persistence / format corruption errors across live Error instances
 * and serialized RemoteError / OpenError payloads.
 * Query-layer `SESSION_QUERY_CORRUPT_SESSION` without a corruption message stays
 * distinct so IM redelivery admission scans fail closed; callers verifying live
 * DSH corruption directly should check `hasExplicitCorruptSessionCode` or
 * `isExplicitCorruptSessionError`.
 * `SESSION_QUERY_PERSISTENCE_FAILED` inspects `cause` chains (or DSH's anchored
 * serialized wrapper format) while excluding aborts, timeouts, OS errno, SQLite,
 * whole-root misconfiguration, and cross-session migration scan failures.
 * Message matching is skipped when the error already carries an unrelated explicit code.
 */
export function isCorruptSessionError(error) {
  if (error === undefined || error === null) return false
  if (typeof error === 'object') {
    const chain = collectErrorChain(error)
    if (hasExcludedCause(chain)) return false
    if (typeof error.name === 'string' && EXPLICIT_CORRUPT_ERROR_NAMES.has(error.name)) return true
    if (typeof error.code === 'string' && PERSISTENCE_CORRUPT_ERROR_CODES.has(error.code)) return true
    if (error.code === PERSISTENCE_FAILED_CODE) {
      if (hasPersistenceCorruptCause(chain)) return true
      return !hasLiveCause(error) && SERIALIZED_PERSISTENCE_CORRUPT_RE.test(String(error.message ?? ''))
    }
    if (error.code !== undefined && error.code !== null && error.code !== '') {
      const code = String(error.code)
      if (!MESSAGE_MATCHABLE_ERROR_CODES.has(code)) return false
      if (GATEWAY_WRAPPED_ERROR_CODES.has(code) && hasPersistenceCorruptCause(chain)) return true
    }
  }
  const message = String(error?.message ?? error)
  return CORRUPT_MESSAGE_RE.test(message)
}

export function hasUnsafeControlChars(value) {
  return typeof value !== 'string' || CONTROL_CHAR_RE.test(value)
}

export function shellForPlatform(platform) {
  return platform === 'win32' ? 'powershell' : 'posix'
}

// PowerShell treats ASCII apostrophe and Unicode curly/low single quotes as
// interchangeable single-quote delimiters inside single-quoted literals.
const POWERSHELL_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g

export function quoteShellArg(value, shell = 'posix') {
  const text = String(value)
  if (shell === 'powershell') return `'${text.replace(POWERSHELL_SINGLE_QUOTE_RE, '$&$&')}'`
  return `'${text.replaceAll("'", "'\\''")}'`
}

/**
 * Build a directly runnable offline `npm exec` command for `ds-bot repair-session`,
 * properly quoted for POSIX shells (`darwin`/`linux`) or PowerShell (`win32`).
 * Returns `null` if any path contains unsafe Unicode control/format characters.
 */
export function buildOfflineRepairCommand({ args = [], paths = [], platform = 'posix' } = {}) {
  const shell = platform === 'powershell' || platform === 'win32' ? 'powershell' : 'posix'
  const cleanPaths = paths.map(value => String(value))
  if (cleanPaths.some(path => path.length === 0 || hasUnsafeControlChars(path))) return null
  const quotedPaths = cleanPaths.map(path => quoteShellArg(path, shell))
  const command = [
    'npm exec --legacy-peer-deps',
    ...OFFLINE_REPAIR_PACKAGES.map(name => `--package=${name}`),
    '-- ds-bot repair-session',
    ...args,
    ...quotedPaths,
  ].join(' ')
  return { shell, command }
}

/**
 * Build offline check, in-place repair (with verified backup), and copy repair commands
 * for a quarantined session log path.
 */
export function buildSessionRecoveryCommands(logPath, { platform = 'posix' } = {}) {
  const shell = shellForPlatform(platform)
  const hasUsablePath = typeof logPath === 'string' && logPath.length > 0 && !hasUnsafeControlChars(logPath)
  if (!hasUsablePath) {
    const checkFallback = buildOfflineRepairCommand({ args: ['--check'], paths: ['<session.v4.jsonl.zstd>'], platform })
    const repairFallback = buildOfflineRepairCommand({ args: ['--in-place'], paths: ['<session.v4.jsonl.zstd>'], platform })
    const copyFallback = buildOfflineRepairCommand({ paths: ['<session.v4.jsonl.zstd>', '<session.v4.jsonl.zstd>.repaired'], platform })
    return {
      shell,
      hasPath: false,
      checkCommand: checkFallback?.command ?? 'ds-bot repair-session --check <session.v4.jsonl.zstd>',
      repairCommand: repairFallback?.command ?? 'ds-bot repair-session --in-place <session.v4.jsonl.zstd>',
      recoveryCommand: copyFallback?.command ?? 'ds-bot repair-session <session.v4.jsonl.zstd> <session.v4.jsonl.zstd>.repaired',
      docsUrl: OFFLINE_REPAIR_DOCS_URL,
    }
  }
  const check = buildOfflineRepairCommand({ args: ['--check'], paths: [logPath], platform })
  const repair = buildOfflineRepairCommand({ args: ['--in-place'], paths: [logPath], platform })
  const copy = buildOfflineRepairCommand({ paths: [logPath, `${logPath}.repaired`], platform })
  return {
    shell,
    hasPath: true,
    checkCommand: check.command,
    repairCommand: repair.command,
    recoveryCommand: copy.command,
    docsUrl: OFFLINE_REPAIR_DOCS_URL,
  }
}
