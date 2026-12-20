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
 * Extract the sessionId targeted by a DSH error or RemoteError (checking top-level,
 * `details`, `cause`, and `cause.details`).
 */
export function errorSessionId(error) {
  if (error === undefined || error === null || typeof error !== 'object') return undefined
  const candidates = [
    error.sessionId,
    error.details?.sessionId,
    error.cause?.sessionId,
    error.cause?.details?.sessionId,
  ]
  for (const candidate of candidates) {
    if (typeof candidate === 'string' && candidate !== '') return candidate
  }
  return undefined
}

/**
 * Extract a quoted `session "<id>"` identifier from an error message (or its cause).
 */
export function quotedSessionIdFromError(error) {
  if (error === undefined || error === null) return undefined
  const direct = /\bsession\s+"([^"]+)"/i.exec(String(error?.message ?? error))?.[1]
  if (direct !== undefined) return direct
  if (typeof error === 'object' && error.cause !== undefined && error.cause !== null) {
    return /\bsession\s+"([^"]+)"/i.exec(String(error.cause?.message ?? error.cause))?.[1]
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
  if (file === sessionId || stem === sessionId || (stem === 'session' && parent === sessionId) || normalized.includes(`/${sessionId}/`)) {
    return false
  }
  if (stem === 'session') return parent !== '' && SESSION_ID_RE.test(parent)
  return stem !== '' && SESSION_ID_RE.test(stem)
}

/**
 * True when an error identifies a different session than `sessionId` via structured
 * `sessionId`/`details.sessionId`/`cause`, a quoted `session "<other>"` message, or an
 * unquoted foreign `(raw log: ...)` path.
 */
export function isForeignSessionError(error, sessionId) {
  if (error === undefined || error === null || typeof sessionId !== 'string' || sessionId === '') return false
  const sid = errorSessionId(error)
  if (sid !== undefined && sid !== sessionId) return true
  const quoted = quotedSessionIdFromError(error)
  if (quoted !== undefined && quoted !== sessionId) return true
  if (quoted !== sessionId) {
    const rawPath = extractRawLogPath(error) ?? (typeof error === 'object' ? extractRawLogPath(error.cause) : undefined)
    if (rawPath !== undefined && isForeignRawLogPath(sessionId, rawPath)) return true
  }
  return false
}

/**
 * True when a passive DSH RPC/gateway probe error carries a gateway-wrapped code
 * (e.g. `gateway/internal`) whose message matches a DSH corruption error.
 */
export function isGatewayWrappedCorruptSessionError(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  return typeof error.code === 'string'
    && GATEWAY_WRAPPED_ERROR_CODES.has(error.code)
    && isCorruptSessionError(error)
}

/**
 * True only when the error carries an explicit DSH session corruption error code
 * (never a bare `error.name` or loose message match).
 */
export function hasExplicitCorruptSessionCode(error) {
  if (error === undefined || error === null || typeof error !== 'object') return false
  return typeof error.code === 'string' && EXPLICIT_CORRUPT_ERROR_CODES.has(error.code)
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
  return error.name === 'SessionPersistenceCorruptionError' || error.name === 'SessionFormatError'
}

/**
 * Detect DSH persistence / format corruption errors across live Error instances
 * and serialized RemoteError / OpenError payloads.
 * Query-layer `SESSION_QUERY_CORRUPT_SESSION` without a corruption message stays
 * distinct so IM redelivery admission scans fail closed; callers verifying live
 * DSH corruption directly should check `hasExplicitCorruptSessionCode` or
 * `isExplicitCorruptSessionError`.
 * Message matching is skipped when the error already carries an unrelated explicit code.
 */
export function isCorruptSessionError(error) {
  if (error === undefined || error === null) return false
  if (typeof error === 'object') {
    if (error.name === 'SessionPersistenceCorruptionError' || error.name === 'SessionFormatError') return true
    if (typeof error.code === 'string' && PERSISTENCE_CORRUPT_ERROR_CODES.has(error.code)) return true
    if (error.code !== undefined && error.code !== null && error.code !== '') {
      if (!MESSAGE_MATCHABLE_ERROR_CODES.has(String(error.code))) return false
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
