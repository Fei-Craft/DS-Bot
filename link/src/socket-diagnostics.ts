// Sanitized WebSocket error and close diagnostics for relay control connections.
// Pure ES module with zero Node built-ins so browser and mobile bundles import it cleanly.

export interface HostLinkDiagnostic {
  kind: 'error' | 'close' | 'protocol' | 'watchdog'
  /** Human-readable sanitized summary (also mirrored by `HostLink.error`). */
  message: string
  /** Underlying error code (e.g. ECONNREFUSED, CERT_HAS_EXPIRED, WS_CLOSE_1006). */
  code?: string
  /** Sanitized underlying error / cause detail when available. */
  detail?: string
  /** WebSocket CloseEvent.code when available. */
  closeCode?: number
  /** Sanitized WebSocket CloseEvent.reason when non-empty. */
  closeReason?: string
  /** WebSocket CloseEvent.wasClean when available. */
  wasClean?: boolean
  /** Whether the control hello handshake had already succeeded before this failure/close. */
  accepted: boolean
  /** Sanitized relay URL (scheme + host + pathname only; userinfo/query/hash stripped). */
  url: string
  /** Timestamp (ms since epoch) when the diagnostic was recorded. */
  at: number
}

export interface ExtractedSocketError {
  code?: string
  detail?: string
}

export interface ExtractedSocketClose {
  closeCode?: number
  closeReason?: string
  wasClean?: boolean
}

const DEFAULT_MAX_DIAGNOSTIC_LENGTH = 320
const MAX_CAUSE_DEPTH = 6
const MAX_AGGREGATE_ERRORS = 3

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g
// Greedy up to the last `@` before URL/delimiter boundaries so passwords with unencoded `@` are fully redacted.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/?#"'`<>]+@/gi

const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\beyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[hidden]'],
  [/\bsk-[A-Za-z0-9_*.-]{6,}/g, '[hidden]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[hidden]'],
  [/\bglpat-[A-Za-z0-9_-]{12,}/g, '[hidden]'],
  [/\bnpm_[A-Za-z0-9]{20,}/g, '[hidden]'],
  [/\bhf_[A-Za-z0-9]{20,}/g, '[hidden]'],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, '[hidden]'],
  [/\bLTAI[A-Za-z0-9]{12,20}\b/g, '[hidden]'],
  [/\bAKID[A-Za-z0-9]{28,36}\b/g, '[hidden]'],
  [/\bxox[abprs]-[A-Za-z0-9-]{8,}/g, '[hidden]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[hidden]'],
  [/\b(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{12,}/g, '[hidden]'],
  [/\bwhsec_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\b(Bearer|Basic)((?:[ \t]|%20|\+)+)(?!\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi, '$1$2[hidden]'],
]

// Normalized (lowercase, `_` and `-` stripped) sensitive credential keys shared by URL query,
// percent-encoded query, and standalone key=value / header / JSON redaction.
const SHARED_SENSITIVE_KEYS = new Set([
  'token',
  'authtoken',
  'accesstoken',
  'refreshtoken',
  'idtoken',
  'sessiontoken',
  'accounttoken',
  'apitoken',
  'bearertoken',
  'xauthtoken',
  'apikey',
  'xapikey',
  'secret',
  'clientsecret',
  'privatekey',
  'authorization',
  'proxyauthorization',
  'password',
  'passwd',
  'pwd',
  'cookie',
  'setcookie',
  'pairingcode',
  'jwt',
  'credential',
  'xamzsignature',
  'xamzsecuritytoken',
  'xamzcredential',
])

// Short/generic keys that commonly carry secrets inside URL queries/fragments (`?key=`, `?code=`),
// but appear as benign diagnostic metadata in free text (e.g. `code=1006`).
const QUERY_ONLY_SENSITIVE_KEYS = new Set([
  'key',
  'auth',
  'sig',
  'signature',
  'code',
  'session',
  'sid',
])

function normalizeSensitiveKey(raw: string): string {
  return raw.toLowerCase().replace(/[_-]/g, '')
}

function isSensitiveCredentialKey(rawKey: string, mode: 'query' | 'keyValue'): boolean {
  const normalized = normalizeSensitiveKey(rawKey)
  if (SHARED_SENSITIVE_KEYS.has(normalized)) return true
  return mode === 'query' && QUERY_ONLY_SENSITIVE_KEYS.has(normalized)
}

const QUERY_KEY_BREAK = /[\s=&?#"'`()<>\]{}[]/
const QUERY_VALUE_BREAK = /[\s&#"'`<>{}]/
const ENCODED_QUERY_CREDENTIAL_RE = /((?:%3[Ff]|%26|%23)((?:%(?!3[DdFf]|26|23|20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9_.-]){1,64})%3[Dd])((?:(?:Bearer|Basic)(?:%20|\+))?(?:%(?!26|23|20|0[9AaDd])[0-9A-Fa-f]{2}|[^\s&#"'`<>{}%])+)/gi

// Matches candidate key=value / "key": "value" / Header: value prefixes without consuming
// the value, so non-sensitive outer fields (e.g. `detail="auth_token=..."`) still scan nested secrets.
const KEY_VALUE_CANDIDATE_RE = /(?<![A-Za-z0-9_?&#[-])(["']?)([A-Za-z][A-Za-z0-9_-]{1,40})\1[ \t]*[:=][ \t]*["']?/g
const KEY_VALUE_BREAK = /[\s"',;})]/
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:Bearer|Basic)(?:[ \t]|%20|\+)+\[hidden\])$/i

function stripControlChars(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x0a || code === 0x0d || code === 0x09) {
      out += ' '
    } else if (code >= 0x20 && code !== 0x7f) {
      out += raw[i]
    }
  }
  return out.replace(/\s+/g, ' ').trim()
}

function scanQueryValueEnd(text: string, valueStart: number): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      if (parenDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function redactEncodedQueryCredentials(text: string): string {
  if (!text.includes('%')) return text
  return text.replace(ENCODED_QUERY_CREDENTIAL_RE, (match, prefix: string, rawKey: string) => {
    let key = rawKey
    try {
      key = decodeURIComponent(rawKey)
    } catch {}
    return isSensitiveCredentialKey(key, 'query') ? `${prefix}[hidden]` : match
  })
}

function redactQueryCredentials(text: string): { text: string; keySpans: Array<readonly [number, number]> } {
  let out = ''
  let copied = 0
  let i = 0
  const keySpans: Array<readonly [number, number]> = []
  const outPos = (index: number) => out.length + (index - copied)

  while (i < text.length) {
    const boundary = text[i]
    if (boundary !== '?' && boundary !== '&' && boundary !== '#') {
      i += 1
      continue
    }
    let keyEnd = i + 1
    while (keyEnd < text.length && !QUERY_KEY_BREAK.test(text[keyEnd]!)) keyEnd += 1
    if (keyEnd === i + 1 || text[keyEnd] !== '=') {
      i += 1
      continue
    }
    keySpans.push([outPos(i), outPos(keyEnd + 1)])
    const rawKey = text.slice(i + 1, keyEnd)
    let key = rawKey
    try {
      key = decodeURIComponent(rawKey)
    } catch {}
    if (!isSensitiveCredentialKey(key, 'query')) {
      i = keyEnd + 1
      continue
    }
    const valueStart = keyEnd + 1
    let valueEnd = scanQueryValueEnd(text, valueStart)
    const firstWord = text.slice(valueStart, valueEnd).toLowerCase()
    if ((firstWord === 'bearer' || firstWord === 'basic') && (text[valueEnd] === ' ' || text[valueEnd] === '\t')) {
      let afterSpace = valueEnd
      while (text[afterSpace] === ' ' || text[afterSpace] === '\t') afterSpace += 1
      const nextEnd = scanQueryValueEnd(text, afterSpace)
      if (nextEnd > afterSpace) valueEnd = nextEnd
    }
    if (valueEnd > valueStart) {
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
    }
    i = valueEnd
  }

  return { text: copied === 0 ? text : out + text.slice(copied), keySpans }
}

function insideAnySpan(spans: ReadonlyArray<readonly [number, number]>, offset: number): boolean {
  for (const [start, end] of spans) {
    if (offset >= start && offset < end) return true
  }
  return false
}

function redactKeyValueCredentials(text: string, keySpans: ReadonlyArray<readonly [number, number]>): string {
  KEY_VALUE_CANDIDATE_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = KEY_VALUE_CANDIDATE_RE.exec(text)) !== null) {
    const keyStart = match.index + match[1]!.length
    const rawKey = match[2]!
    if (!isSensitiveCredentialKey(rawKey, 'keyValue')) continue
    if (keySpans.length > 0 && insideAnySpan(keySpans, keyStart)) continue
    const valueStart = match.index + match[0].length
    let valueEnd = valueStart
    while (valueEnd < text.length && !KEY_VALUE_BREAK.test(text[valueEnd]!)) valueEnd += 1
    if (valueEnd === valueStart) continue
    let authSchemePrefix = ''
    const firstWord = text.slice(valueStart, valueEnd).toLowerCase()
    if ((firstWord === 'bearer' || firstWord === 'basic') && (text[valueEnd] === ' ' || text[valueEnd] === '\t')) {
      let afterSpace = valueEnd
      while (text[afterSpace] === ' ' || text[afterSpace] === '\t') afterSpace += 1
      let nextEnd = afterSpace
      while (nextEnd < text.length && !KEY_VALUE_BREAK.test(text[nextEnd]!)) nextEnd += 1
      if (nextEnd > afterSpace) {
        authSchemePrefix = text.slice(valueStart, afterSpace)
        valueEnd = nextEnd
      }
    }
    const rawValue = text.slice(valueStart, valueEnd)
    if (ALREADY_REDACTED_VALUE_RE.test(rawValue)) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueEnd
      continue
    }
    out += text.slice(copied, valueStart) + authSchemePrefix + '[hidden]'
    copied = valueEnd
    KEY_VALUE_CANDIDATE_RE.lastIndex = valueEnd
  }
  return copied === 0 ? text : out + text.slice(copied)
}

/**
 * Strips control characters, redacts credentials (URL userinfo, query/fragment tokens,
 * Bearer/Basic headers, JWTs, API keys, PEM blocks, and key=value secrets), and bounds length.
 */
export function sanitizeSocketDiagnosticText(input: unknown, maxLength = DEFAULT_MAX_DIAGNOSTIC_LENGTH): string {
  if (typeof input !== 'string') return ''
  let out = stripControlChars(input)
  if (out === '') return ''
  out = out.replace(PEM_BLOCK_RE, '[hidden]')
  out = out.replace(URL_USERINFO_RE, '$1[hidden]@')
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  out = redactEncodedQueryCredentials(out)
  const queryCleaned = redactQueryCredentials(out)
  out = redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans)
  if (Number.isFinite(maxLength) && out.length > maxLength) {
    return `${out.slice(0, Math.max(1, maxLength - 1))}…`
  }
  return out
}

/**
 * Keeps only scheme, host, and pathname of a relay URL so userinfo, query tokens,
 * and fragments never appear in diagnostics.
 */
export function sanitizeRelayUrl(rawUrl: string): string {
  const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
  if (trimmed === '') return ''
  try {
    const parsed = new URL(trimmed)
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
  } catch {
    return sanitizeSocketDiagnosticText(trimmed)
  }
}

function normalizeErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = stripControlChars(raw)
  if (clean === '' || clean.length > 64) return undefined
  if (!/^[A-Za-z0-9_.:-]+$/.test(clean)) return undefined
  return clean
}

function normalizeHttpStatus(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined
  if (raw < 100 || raw > 599) return undefined
  return raw
}

function addDistinctMessage(messages: string[], raw: unknown): void {
  const clean = sanitizeSocketDiagnosticText(raw)
  if (clean === '') return
  const lower = clean.toLowerCase()
  for (let i = 0; i < messages.length; i += 1) {
    const existingLower = messages[i]!.toLowerCase()
    if (existingLower === lower || existingLower.includes(lower)) return
    if (lower.includes(existingLower)) {
      messages[i] = clean
      return
    }
  }
  messages.push(clean)
}

/**
 * Extracts sanitized underlying `error`, `message`, `code`, `statusCode`, and `cause` /
 * `AggregateError.errors` details from a WebSocket `onerror` event across Node undici,
 * `ws`, browsers, and custom sockets.
 */
export function extractSocketErrorDetails(event: unknown): ExtractedSocketError {
  if (event === null || event === undefined) return {}
  if (typeof event === 'string') {
    const detail = sanitizeSocketDiagnosticText(event)
    return detail ? { detail } : {}
  }
  if (typeof event !== 'object') return {}

  const messages: string[] = []
  const codes: string[] = []
  let statusCode: number | undefined
  let fallbackSyscall: string | undefined
  let fallbackErrno: number | string | undefined
  const seen = new WeakSet<object>()

  const pushCode = (raw: unknown): void => {
    const code = normalizeErrorCode(raw)
    if (code !== undefined && !codes.includes(code)) codes.push(code)
  }

  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_CAUSE_DEPTH || value === null || value === undefined) return
    if (typeof value === 'string') {
      addDistinctMessage(messages, value)
      return
    }
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)

    const record = value as Record<string, unknown>
    // Visit nested error/cause/aggregate children too; capture outer text first for readability.
    if (typeof record.message === 'string') addDistinctMessage(messages, record.message)
    pushCode(record.code)

    if (statusCode === undefined) {
      statusCode = normalizeHttpStatus(record.statusCode)
        ?? normalizeHttpStatus(record.status)
        ?? (record.response && typeof record.response === 'object'
          ? normalizeHttpStatus((record.response as Record<string, unknown>).statusCode ?? (record.response as Record<string, unknown>).status)
          : undefined)
    }
    if (fallbackSyscall === undefined && typeof record.syscall === 'string') {
      const syscall = normalizeErrorCode(record.syscall)
      if (syscall !== undefined) fallbackSyscall = syscall
    }
    if (fallbackErrno === undefined && (typeof record.errno === 'number' || typeof record.errno === 'string')) {
      fallbackErrno = record.errno
    }

    if (record.error !== undefined) visit(record.error, depth + 1)
    if (record.cause !== undefined) visit(record.cause, depth + 1)
    if (Array.isArray(record.errors)) {
      let taken = 0
      for (const child of record.errors) {
        if (taken >= MAX_AGGREGATE_ERRORS) break
        const beforeCount = messages.length + codes.length
        visit(child, depth + 1)
        if (messages.length + codes.length > beforeCount) taken += 1
      }
    }
  }

  visit(event, 0)

  // Prefer the deepest/most specific underlying error code (e.g. cause.code over generic wrapper).
  const code = codes.length > 0 ? codes[codes.length - 1] : undefined
  let detail = messages.join('; ')

  if (statusCode !== undefined && !detail.includes(String(statusCode))) {
    detail = detail ? `${detail} (HTTP ${statusCode})` : `HTTP ${statusCode}`
  }

  if (code !== undefined) {
    if (detail === '') {
      detail = code
    } else if (!detail.toLowerCase().includes(code.toLowerCase())) {
      detail = `${code}: ${detail}`
    }
  } else if (detail === '' && fallbackSyscall !== undefined) {
    detail = fallbackErrno !== undefined ? `${fallbackSyscall} (errno ${fallbackErrno})` : fallbackSyscall
  }

  const sanitizedDetail = detail ? sanitizeSocketDiagnosticText(detail) : ''
  return {
    ...(code !== undefined ? { code } : {}),
    ...(sanitizedDetail !== '' ? { detail: sanitizedDetail } : {}),
  }
}

/** Extracts sanitized WebSocket close code, reason, and clean flag from a CloseEvent. */
export function extractSocketCloseDetails(event: unknown): ExtractedSocketClose {
  if (event === null || event === undefined || typeof event !== 'object') return {}
  const record = event as Record<string, unknown>
  const closeCode = typeof record.code === 'number' && Number.isInteger(record.code) && record.code >= 0 && record.code <= 65535
    ? record.code
    : undefined
  const rawReason = typeof record.reason === 'string' ? sanitizeSocketDiagnosticText(record.reason) : ''
  const closeReason = rawReason !== '' ? rawReason : undefined
  const wasClean = typeof record.wasClean === 'boolean' ? record.wasClean : undefined
  return {
    ...(closeCode !== undefined ? { closeCode } : {}),
    ...(closeReason !== undefined ? { closeReason } : {}),
    ...(wasClean !== undefined ? { wasClean } : {}),
  }
}

export function formatSocketErrorMessage(info: ExtractedSocketError, closeInfo?: ExtractedSocketClose): string {
  const parts: string[] = []
  if (info.detail) parts.push(info.detail)
  if (closeInfo?.closeCode !== undefined && closeInfo.closeReason !== undefined) {
    parts.push(`code ${closeInfo.closeCode}: ${closeInfo.closeReason}`)
  } else if (closeInfo?.closeCode !== undefined) {
    parts.push(`code ${closeInfo.closeCode}`)
  } else if (closeInfo?.closeReason !== undefined) {
    parts.push(closeInfo.closeReason)
  }
  return parts.length > 0
    ? `The Server did not answer the connection (${parts.join('; ')}).`
    : 'The Server did not answer the connection.'
}

export function formatSocketCloseMessage(info: ExtractedSocketClose): string {
  if (info.closeCode !== undefined && info.closeReason !== undefined) {
    return `The Server closed the connection (code ${info.closeCode}: ${info.closeReason}).`
  }
  if (info.closeCode !== undefined) {
    return `The Server closed the connection (code ${info.closeCode}).`
  }
  if (info.closeReason !== undefined) {
    return `The Server closed the connection (${info.closeReason}).`
  }
  return 'The Server closed the connection.'
}

/**
 * A close after the control hello succeeded is considered normal only for a clean
 * RFC 6455 Normal Closure (1000) or an unannotated clean mock close. Any close before
 * hello.ack, any non-1000 close code, or any unclean close is treated as abnormal.
 */
export function isNormalSocketClose(accepted: boolean, info: ExtractedSocketClose): boolean {
  if (!accepted) return false
  if (info.closeCode === 1000 && info.wasClean !== false) return true
  if (info.closeCode === undefined && info.closeReason === undefined && info.wasClean !== false) return true
  return false
}
