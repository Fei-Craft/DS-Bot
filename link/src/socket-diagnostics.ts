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

export interface SanitizeDiagnosticOptions {
  /** Optional transform (e.g. custom relay host redaction) applied after credential redaction and before length truncation. */
  beforeTruncate?: (text: string) => string
}

const DEFAULT_MAX_DIAGNOSTIC_LENGTH = 320
const MAX_CAUSE_DEPTH = 6
const MAX_AGGREGATE_ERRORS = 3
const MAX_AGGREGATE_SCAN = 16
const MAX_VISIT_NODES = 64

const PEM_BLOCK_RE = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY-----|$)/g
// Greedy up to the last `@` before URL/delimiter boundaries so passwords with unencoded `@` are fully redacted.
const URL_USERINFO_RE = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/?#"'`<>]+@/gi
const ENCODED_SCHEME_SEP_RE = /%3[Aa]%2[Ff]%2[Ff]/g

const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[hidden]'],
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
  [/(?:(?<![A-Za-z0-9_])|(?<=%(?:20|09|0[AaDd]|3[AaBbFfDd]|2[2678CcFf]|5[Bb]|7[Bb])))(Bearer|Basic)((?:[ \t\u00A0]|%20|\+)+)(?!\[hidden\])(?:%(?!20|0[9AaDd]|2[2367])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi, '$1$2[hidden]'],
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

const QUERY_KEY_BREAK = /[\s=&?#;:,/"'`()<>\]{}[]/
const QUERY_VALUE_BREAK = /[\s&#"'`<>{}]/
// Single-token URL query key (no composite punctuation or percent escapes) eligible to
// suppress `redactKeyValueCredentials` for non-sensitive dotted keys like `my.password`.
const WELL_FORMED_QUERY_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/

// Matches candidate key=value / "key": "value" / \"key\":\"value\" / --flag=value / Header: value
// prefixes without consuming the value, so non-sensitive outer fields (e.g. `detail="auth_token=..."`)
// still scan nested secrets while hyphenated non-flag keys (e.g. `non-secret=ok`) stay intact.
// Percent-encoded whitespace and delimiter escapes (`%20`, `%09`, `%0A`, `%0D`, `%3F`, `%26`,
// `%23`, `%3B`, `%2C`, `%22`, `%27`, `%3A`) are also valid left boundaries.
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?)|(?<=["'][_-]))([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)|(["'])([A-Za-z][A-Za-z0-9_-]{1,40})(\\{0,1023})\3[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)/g
const PERCENT_KEY_BOUNDARY_RE = /%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?$/
function isAllowedQuotedKeyLeftBoundary(text: string, pos: number): boolean {
  if (pos === 0) return true
  const prev = text[pos - 1]!
  if (!/[A-Za-z0-9_?&#]/.test(prev) && !(prev === '-' && pos >= 2 && /[A-Za-z0-9_]/.test(text[pos - 2]!))) {
    return true
  }
  if ((prev === '_' || prev === '-') && pos >= 2 && (text[pos - 2] === '"' || text[pos - 2] === "'")) {
    return true
  }
  return pos >= 3 && PERCENT_KEY_BOUNDARY_RE.test(text.slice(Math.max(0, pos - 4), pos))
}
const KEY_VALUE_BREAK = /[\s"',}]/
const COOKIE_BARE_PAIR_START_RE = /^[A-Za-z0-9_!#$%&'*+.^`|~-]+=/
const COOKIE_FLAG_RE = /^(?:httponly|secure|partitioned)(?=\s*;)/i
const COOKIE_ATTR_KEY_RE = /^(?:path|domain|expires|max-age|samesite|priority)=/i
const COOKIE_EXPIRES_RE = /^expires=/i
function matchCookieQuotedName(text: string, pos: number): number {
  const q = readQuoteDelimiter(text, pos)
  if (q === '') return 0
  const quoteChar = q[q.length - 1]
  const nameStart = pos + q.length
  let j = nameStart
  while (j < text.length && j - nameStart < 128) {
    const ch = text[j]!
    if (ch === quoteChar || ch === '\\' || !/[A-Za-z0-9_!#$%&'*+.^`|~-]/.test(ch)) break
    j += 1
  }
  if (j === nameStart || !text.startsWith(q, j)) return 0
  const afterClose = j + q.length
  return text[afterClose] === '=' ? afterClose + 1 - pos : 0
}
function startsWithCookiePair(text: string, pos: number): boolean {
  return matchCookieQuotedName(text, pos) > 0
    || COOKIE_BARE_PAIR_START_RE.test(text.slice(pos, pos + 128))
}
function indexOfSemiOnLine(text: string, pos: number, resetOnTab = false): { semi: number; stopPos: number; firstSkippedQuoteWithSemi: number } {
  const isExpires = COOKIE_EXPIRES_RE.test(text.slice(pos, pos + 16))
  let j = pos
  let seenEq = false
  let seenSpace = false
  let firstSkippedQuoteWithSemi = -1
  const failAt = (stop: number) => ({ semi: -1, stopPos: firstSkippedQuoteWithSemi !== -1 ? firstSkippedQuoteWithSemi : stop, firstSkippedQuoteWithSemi })
  while (j < text.length) {
    const ch = text[j]!
    if (ch === ';') return { semi: j, stopPos: j, firstSkippedQuoteWithSemi }
    if (ch === '=') {
      const canQuoteVal = !seenEq && !seenSpace
      seenEq = true
      if (canQuoteVal) {
        const q = readQuoteDelimiter(text, j + 1)
        if (q !== '') {
          const qEnd = scanQuotedEnd(text, j + 1 + q.length, q)
          if (qEnd !== undefined && !qEnd.partial) {
            const semiInQuote = text.indexOf(';', j + 1)
            if (semiInQuote !== -1 && semiInQuote < qEnd.closeEnd && firstSkippedQuoteWithSemi === -1) {
              firstSkippedQuoteWithSemi = j
            }
            j = qEnd.closeEnd
            continue
          }
          return failAt(j)
        }
      }
      j += 1
      continue
    }
    if (ch === '\r' || ch === '\n' || (resetOnTab && ch === '\t')) {
      let afterBreak = j + 1
      while (afterBreak < text.length && (text[afterBreak] === '\r' || text[afterBreak] === '\n' || isHorizontalSpace(text[afterBreak]))) {
        afterBreak += 1
      }
      if (text[afterBreak] === ';') return { semi: afterBreak, stopPos: afterBreak, firstSkippedQuoteWithSemi }
      if (
        isExpires
        && afterBreak < text.length
        && !isAuthListLineStop(text, afterBreak)
        && !startsWithSensitiveKeyAssignment(text, afterBreak)
        && !/^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*=/.test(text.slice(afterBreak, afterBreak + 48))
      ) {
        seenSpace = true
        j = afterBreak
        continue
      }
      return failAt(j)
    }
    if (ch === '"' || ch === "'" || ch === '\\' || ch === '}') return failAt(j)
    if (ch === ' ' && startsWithNextHeader(text.slice(j + 1, j + 49))) return failAt(j)
    if (isHorizontalSpace(ch)) seenSpace = true
    j += 1
  }
  return failAt(j)
}
function skipCookieSpaces(text: string, pos: number, resetOnTab = false): number {
  let next = pos
  while (next < text.length) {
    const ch = text[next]
    if (ch === ' ' || ch === '\u00a0') {
      next += 1
      continue
    }
    if (ch === '\t') {
      if (!resetOnTab) {
        next += 1
        continue
      }
      let afterBreak = next
      while (isHorizontalSpace(text[afterBreak])) afterBreak += 1
      if (!isAuthListLineStop(text, afterBreak)) {
        const metaMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*=/.exec(text.slice(afterBreak, afterBreak + 48))
        if (metaMatch === null || !OUTER_META_KEYS.has(metaMatch[1]!.toLowerCase())) return afterBreak
      }
      return next
    }
    break
  }
  return next
}
function mergeFailRange(
  existing: { start: number; end: number } | undefined,
  start: number,
  end: number,
): { start: number; end: number } {
  return existing !== undefined && end >= existing.start && start <= existing.end
    ? { start: Math.min(existing.start, start), end: Math.max(existing.end, end) }
    : { start, end }
}
function findCookiePairAfterFlags(text: string, pos: number, tracker?: QuoteTracker): number {
  const resetOnTab = tracker?.resetOnTab === true
  const startsExpires = COOKIE_EXPIRES_RE.test(text.slice(pos, pos + 16))
  const cached = startsExpires ? tracker?.cookieExpiresFailRange : tracker?.cookieFailRange
  if (cached !== undefined && pos >= cached.start && pos <= cached.end) return -1
  let cur = pos
  let safeStart = pos
  let hadSkippedQuoteWithSemi = false
  let failedStop = pos
  let failedExpires = startsExpires
  while (cur < text.length) {
    const slice = text.slice(cur, cur + 128)
    if (COOKIE_FLAG_RE.test(slice)) {
      const flagCached = tracker?.cookieFailRange
      if (flagCached !== undefined && cur >= flagCached.start && cur <= flagCached.end) {
        failedStop = Math.max(cur, flagCached.end)
        failedExpires = false
        break
      }
      const res = indexOfSemiOnLine(text, cur, resetOnTab)
      if (res.firstSkippedQuoteWithSemi !== -1) hadSkippedQuoteWithSemi = true
      if (res.semi === -1) {
        failedStop = res.stopPos
        failedExpires = false
        break
      }
      cur = skipCookieSpaces(text, res.semi + 1, resetOnTab)
      if (res.firstSkippedQuoteWithSemi !== -1) safeStart = cur
      continue
    }
    if (!startsWithCookiePair(text, cur)) break
    if (!COOKIE_ATTR_KEY_RE.test(slice)) return cur
    const isCurExpires = COOKIE_EXPIRES_RE.test(slice)
    const curCached = isCurExpires ? tracker?.cookieExpiresFailRange : tracker?.cookieFailRange
    if (curCached !== undefined && cur >= curCached.start && cur <= curCached.end) {
      failedStop = Math.max(cur, curCached.end)
      failedExpires = isCurExpires
      break
    }
    const res = indexOfSemiOnLine(text, cur, resetOnTab)
    if (res.firstSkippedQuoteWithSemi !== -1) hadSkippedQuoteWithSemi = true
    if (res.semi === -1) {
      failedStop = res.stopPos
      failedExpires = isCurExpires
      break
    }
    cur = skipCookieSpaces(text, res.semi + 1, resetOnTab)
    if (res.firstSkippedQuoteWithSemi !== -1) safeStart = cur
  }
  const cacheStart = hadSkippedQuoteWithSemi ? safeStart : pos
  const end = Math.max(cur, failedStop)
  if (tracker !== undefined && cacheStart < text.length && end >= cacheStart) {
    const cacheStartsExpires = hadSkippedQuoteWithSemi
      ? COOKIE_EXPIRES_RE.test(text.slice(cacheStart, cacheStart + 16))
      : startsExpires
    if (cacheStartsExpires) {
      tracker.cookieExpiresFailRange = mergeFailRange(tracker.cookieExpiresFailRange, cacheStart, failedExpires ? end : cur)
      if (!failedExpires && failedStop > cur) {
        tracker.cookieFailRange = mergeFailRange(tracker.cookieFailRange, cur, failedStop)
      }
    } else {
      tracker.cookieFailRange = mergeFailRange(tracker.cookieFailRange, cacheStart, failedExpires ? cur : end)
      if (failedExpires && failedStop > cur) {
        tracker.cookieExpiresFailRange = mergeFailRange(tracker.cookieExpiresFailRange, cur, failedStop)
      }
    }
  }
  return -1
}
function nextCookieContinuePos(text: string, pos: number, tracker?: QuoteTracker): number {
  const slice = text.slice(pos, pos + 16)
  if (COOKIE_EXPIRES_RE.test(slice)) return findCookiePairAfterFlags(text, pos, tracker)
  if (startsWithCookiePair(text, pos)) return pos
  return findCookiePairAfterFlags(text, pos, tracker)
}
// Standard RFC 9110 / proxy / cloud HTTP authentication schemes whose prefix may be preserved
// on `Authorization` / `Proxy-Authorization` headers while redacting the full credential payload.
const KNOWN_AUTH_SCHEMES = new Set([
  'bearer',
  'basic',
  'token',
  'apikey',
  'api-key',
  'negotiate',
  'ntlm',
  'digest',
  'hoba',
  'mutual',
  'hmac',
  'hawk',
  'dpop',
  'oauth',
  'aws4-hmac-sha256',
  'aws',
  'scram-sha-256',
  'scram-sha-1',
  'vapid',
  'gnap',
  'concealed',
  'bot',
  'ssws',
  'sharedkey',
  'sharedkeylite',
  'private-token',
  'mac',
])
const AUTH_SCHEME_TOKEN_RE = /^[A-Za-z][A-Za-z0-9._-]{1,31}$/
const QUOTED_AUTH_SCHEME_RE = /^([A-Za-z][A-Za-z0-9._-]{1,31})[ \t\u00A0]+/
const AUTH_PARAM_NAME_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}/
const AUTH_PARAM_KEY_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*=[ \t\u00A0]*/
const HEADER_NAME_START_RE = /^([A-Za-z][A-Za-z0-9_-]{0,40}):[ \t\u00A0]/
const COLON_PREFIX_TOKEN_RE = /^[A-Za-z][A-Za-z0-9_-]{0,40}:$/
const KNOWN_HTTP_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'proxy-authenticate',
  'www-authenticate',
  'cookie',
  'set-cookie',
  'host',
  'user-agent',
  'content-type',
  'content-length',
  'origin',
  'accept',
  'upgrade',
  'connection',
  'referer',
  'server',
  'via',
  'forwarded',
  'date',
  'location',
  'cache-control',
  'pragma',
  'transfer-encoding',
])
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:%20|%09|\+)*(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+\[hidden\])$/i
// Exclude `[` from dynamic `secret:`/`redacted:` labels so nested unclosed brackets
// (e.g. `[secret:[secret:...`) scan disjoint spans in strictly O(n) linear time.
const ATOMIC_PLACEHOLDER_RE = /\[(?:private Bot|private group|bot workspace|group workspace|extra folder|private archive|dsh-home|bot-home|dsh-profile|workspace|plugin|cwd|path|hidden|custom-relay|secret:[^\s\[\]"'=\r\n]+|redacted:[^\s\[\]"'=\r\n]+)\]/g
const ENCODED_HEADER_NAME_START_RE = /^([A-Za-z][A-Za-z0-9_-]{0,40})(?::|%3[Aa])(?:[ \t\u00A0+]|%(?:20|09)|\[hidden\])/

function isKnownHeaderName(name: string): boolean {
  const lower = name.toLowerCase()
  return KNOWN_HTTP_HEADER_NAMES.has(lower)
    || lower.startsWith('x-')
    || lower.startsWith('sec-websocket-')
    || lower.startsWith('accept-')
    || SHARED_SENSITIVE_KEYS.has(normalizeSensitiveKey(lower))
}

function startsWithNextHeader(slice: string): boolean {
  const match = HEADER_NAME_START_RE.exec(slice)
  return match !== null && isKnownHeaderName(match[1]!)
}

function startsWithNextEncodedHeader(slice: string): boolean {
  const match = ENCODED_HEADER_NAME_START_RE.exec(slice)
  return match !== null && isKnownHeaderName(match[1]!)
}

function isHexCharCode(code: number): boolean {
  return (code >= 0x30 && code <= 0x39)
    || (code >= 0x41 && code <= 0x46)
    || (code >= 0x61 && code <= 0x66)
}

function hexPairAt(text: string, pos: number): string | undefined {
  if (pos + 1 >= text.length) return undefined
  if (!isHexCharCode(text.charCodeAt(pos)) || !isHexCharCode(text.charCodeAt(pos + 1))) return undefined
  return text.slice(pos, pos + 2).toLowerCase()
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch !== undefined && /\s/.test(ch)
}

function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\u00a0'
}

function skipWhitespace(text: string, pos: number): number {
  let next = pos
  while (next < text.length && isWhitespaceChar(text[next])) next += 1
  return next
}

function skipEncodedWhitespace(text: string, pos: number): number {
  let next = pos
  while (next < text.length) {
    if (isWhitespaceChar(text[next])) {
      next += 1
      continue
    }
    if (text[next] === '%') {
      const hex = hexPairAt(text, next + 1)
      if (hex === '20' || hex === '09' || hex === '0a' || hex === '0d') {
        next += 3
        continue
      }
    }
    break
  }
  return next
}

function stripControlChars(raw: string, preserveLineBreakMarker = false): string {
  let out = ''
  let pendingSpace = false
  let pendingNewline = false
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x0a || code === 0x0d) {
      pendingSpace = true
      pendingNewline = true
    } else if (code === 0x20 || code === 0x09 || code === 0x0b || code === 0x0c || (code > 0x7f && /\s/.test(raw[i]!))) {
      pendingSpace = true
    } else if (code > 0x20 && code !== 0x7f) {
      if (pendingSpace && out.length > 0) {
        out += preserveLineBreakMarker && pendingNewline ? '\t' : ' '
      }
      pendingSpace = false
      pendingNewline = false
      out += raw[i]
    }
  }
  return out
}

function redactEncodedUrlUserinfo(text: string): string {
  if (!text.includes('%')) return text
  ENCODED_SCHEME_SEP_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = ENCODED_SCHEME_SEP_RE.exec(text)) !== null) {
    const sepIdx = match.index
    let schemeStart = sepIdx
    while (schemeStart > 0 && sepIdx - schemeStart < 31 && /[A-Za-z0-9.-]/.test(text[schemeStart - 1]!)) {
      if (schemeStart >= 3 && text[schemeStart - 3] === '%' && hexPairAt(text, schemeStart - 2) !== undefined) break
      schemeStart -= 1
    }
    while (schemeStart < sepIdx && !/[A-Za-z]/.test(text[schemeStart]!)) {
      schemeStart += 1
    }
    const schemeLen = sepIdx - schemeStart
    if (schemeLen < 2) continue
    const precededByPercentEscape = schemeStart >= 3
      && text[schemeStart - 3] === '%'
      && hexPairAt(text, schemeStart - 2) !== undefined
    if (schemeStart > 0 && !precededByPercentEscape && /[A-Za-z0-9_]/.test(text[schemeStart - 1]!)) continue

    const authStart = sepIdx + 9
    let lastAt = -1
    let j = authStart
    while (j < text.length) {
      const ch = text[j]!
      if (/[\s/?#"'`<>]/.test(ch)) break
      if (ch === '@') {
        lastAt = j
        j += 1
        continue
      }
      if (ch === '%') {
        const hex = hexPairAt(text, j + 1)
        if (hex !== undefined) {
          if (hex === '40') {
            lastAt = j
            j += 3
            continue
          }
          if (
            hex === '2f' || hex === '3f' || hex === '23'
            || hex === '20' || hex === '09' || hex === '0a' || hex === '0d'
            || hex === '22' || hex === '27' || hex === '3c' || hex === '3e'
          ) {
            break
          }
          j += 3
          continue
        }
      }
      j += 1
    }
    if (lastAt > authStart) {
      out += text.slice(copied, authStart) + '[hidden]'
      copied = lastAt
    }
    ENCODED_SCHEME_SEP_RE.lastIndex = j
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function scanQueryValueEnd(text: string, valueStart: number): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '+' || ch === '%') {
      let sepEnd = valueEnd
      while (sepEnd < text.length) {
        if (text[sepEnd] === '+') {
          sepEnd += 1
          continue
        }
        if (text[sepEnd] === '%') {
          const hex = hexPairAt(text, sepEnd + 1)
          if (hex === '20' || hex === '09' || hex === '0a' || hex === '0d') {
            sepEnd += 3
            continue
          }
        }
        break
      }
      if (sepEnd > valueEnd) {
        if (startsWithNextEncodedHeader(text.slice(sepEnd, sepEnd + 48))) break
        valueEnd = sepEnd
        continue
      }
    }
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

function scanEncodedQueryValueEnd(text: string, valueStart: number): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '+') {
      let plusEnd = valueEnd
      while (plusEnd < text.length && text[plusEnd] === '+') plusEnd += 1
      let sepEnd = plusEnd
      while (sepEnd < text.length) {
        if (text[sepEnd] === '+') {
          sepEnd += 1
          continue
        }
        if (text[sepEnd] === '%') {
          const hex = hexPairAt(text, sepEnd + 1)
          if (hex === '20' || hex === '09' || hex === '0a' || hex === '0d') {
            sepEnd += 3
            continue
          }
        }
        break
      }
      if (startsWithNextEncodedHeader(text.slice(sepEnd, sepEnd + 48))) break
      valueEnd = plusEnd
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === undefined) break
      if (hex === '26' || hex === '23' || hex === '20' || hex === '09' || hex === '0a' || hex === '0d') break
      valueEnd += 3
      continue
    }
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

function isPowerOfTwo(n: number): boolean {
  return n > 0 && (n & (n - 1)) === 0
}
function isValidQuoteBs(bs: number): boolean {
  return bs >= 0 && bs <= 1023 && (
    isPowerOfTwo(bs + 1)
    || ((bs + 1) % 3 === 0 && isPowerOfTwo((bs + 1) / 3))
  )
}
function closesQuoteDepth(bs: number, bsLen: number): boolean {
  if ((bsLen + 1) % 3 === 0) {
    const unit = (bsLen + 1) / 3
    if ((bs + 1) % unit !== 0) return false
    const bs0 = (bs + 1) / unit - 1
    return bs0 >= 2 && bs0 % 2 === 0 && bs0 % 8 !== 6
  }
  const period = (bsLen + 1) * 2
  return bs % period === bsLen
}
function isInnerEscapedQuoteDepth(bs: number, bsLen: number): boolean {
  if ((bsLen + 1) % 3 === 0) {
    const unit = (bsLen + 1) / 3
    if ((bs + 1) % unit !== 0) return false
    const bs0 = (bs + 1) / unit - 1
    return bs0 >= 2 && (bs0 % 2 === 1 || bs0 % 8 === 6)
  }
  const period = (bsLen + 1) * 2
  return bs % period === period - 1
}
function readQuoteDelimiter(text: string, pos: number): string {
  if (pos >= text.length) return ''
  const first = text[pos]
  if (first === '"' || first === "'") return first
  if (first !== '\\' || (pos > 0 && text[pos - 1] === '\\')) return ''
  let bs = 0
  while (pos + bs < text.length && text[pos + bs] === '\\') bs += 1
  const ch = text[pos + bs]
  if ((ch === '"' || ch === "'") && isValidQuoteBs(bs)) return text.slice(pos, pos + bs + 1)
  return ''
}
function readAnyQuoteDelimiter(text: string, pos: number): string {
  const std = readQuoteDelimiter(text, pos)
  if (std !== '') return std
  if (pos >= text.length || text[pos] !== '\\' || (pos > 0 && text[pos - 1] === '\\')) return ''
  let bs = 0
  while (pos + bs < text.length && text[pos + bs] === '\\') bs += 1
  const ch = text[pos + bs]
  if ((ch === '"' || ch === "'") && bs <= 1023) return text.slice(pos, pos + bs + 1)
  return ''
}
function matchQuotedKeyPrefixAt(text: string, pos: number, allowColon = false): { key: string; valStart: number } | undefined {
  const q = readAnyQuoteDelimiter(text, pos)
  if (q === '') return undefined
  const keyStart = pos + q.length
  const keyMatch = /^[A-Za-z][A-Za-z0-9_.-]{0,40}/.exec(text.slice(keyStart, keyStart + 44))
  if (keyMatch === null) return undefined
  let p = keyStart + keyMatch[0].length
  if (!text.startsWith(q, p)) return undefined
  p += q.length
  while (isHorizontalSpace(text[p])) p += 1
  if (text[p] !== '=' && (!allowColon || text[p] !== ':')) return undefined
  p += 1
  while (isHorizontalSpace(text[p])) p += 1
  return { key: keyMatch[0], valStart: p }
}
function matchKeyPrefixAt(text: string, pos: number): string | undefined {
  const quoted = matchQuotedKeyPrefixAt(text, pos, true)
  if (quoted !== undefined) return quoted.key
  const bare = /^([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=]/.exec(text.slice(pos, pos + 48))
  return bare !== null ? bare[1]! : undefined
}
function startsWithSensitiveKeyAssignment(text: string, pos: number): boolean {
  if (pos >= text.length) return false
  const q = readQuoteDelimiter(text, pos)
  const keyStart = pos + q.length
  const keyMatch = /^[A-Za-z][A-Za-z0-9_-]{1,40}/.exec(text.slice(keyStart, keyStart + 44))
  if (keyMatch === null || !isSensitiveCredentialKey(keyMatch[0], 'keyValue')) return false
  let afterKey = keyStart + keyMatch[0].length
  if (q !== '') {
    if (!text.startsWith(q, afterKey)) return false
    afterKey += q.length
  }
  while (isHorizontalSpace(text[afterKey])) afterKey += 1
  if (text[afterKey] !== ':' && text[afterKey] !== '=') return false
  afterKey += 1
  while (isHorizontalSpace(text[afterKey])) afterKey += 1
  const valCh = text[afterKey]
  return valCh !== undefined && !/[\s,;})\]]/.test(valCh)
}

function multilineQuoteCollisionCut(
  text: string,
  valueStart: number,
  valueEnd: number,
  openQuote: string,
  lastSafeEnd: number,
): number {
  const keyInnerStart = valueEnd + openQuote.length
  const keyEnd = scanQuotedEnd(text, keyInnerStart, openQuote, undefined, false)
  if (keyEnd !== undefined && !keyEnd.partial && isQuotedJsonKey(text, keyInnerStart, keyEnd)) {
    let cut = valueEnd
    while (cut > valueStart && /[\s,;:{[(]/.test(text[cut - 1]!)) cut -= 1
    return cut > lastSafeEnd ? cut : lastSafeEnd
  }
  const sliceStart = Math.max(valueStart, valueEnd - 48)
  const slice = text.slice(sliceStart, valueEnd)
  const trail = TRAILING_ASSIGNMENT_RE.exec(slice)
  if (
    trail !== null
    && (
      isSensitiveCredentialKey(trail[2]!, 'keyValue')
      || (keyEnd !== undefined && !keyEnd.partial && !text.startsWith(openQuote, keyEnd.closeEnd))
    )
  ) {
    let cut = sliceStart + trail.index
    while (cut > valueStart && (isHorizontalSpace(text[cut - 1]) || text[cut - 1] === ',' || text[cut - 1] === ';')) {
      cut -= 1
    }
    return cut > lastSafeEnd ? cut : lastSafeEnd
  }
  return -1
}

function scanQuotedEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  queryDelim?: 'raw' | 'encoded',
  allowTabBreak = true,
): { valueEnd: number; closeEnd: number; partial?: true } | undefined {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  let j = valueStart
  let crossedLineBreak = false
  let firstLineHasToken = false
  let firstLineHasSpace = false
  let proseAfterBlankFirstLine = false
  let lastSafeEnd = -1
  const partialAt = (pos: number): { valueEnd: number; closeEnd: number; partial: true } | undefined => (
    !proseAfterBlankFirstLine && pos > valueStart ? { valueEnd: pos, closeEnd: pos, partial: true } : undefined
  )
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\r' || ch === '\n') return undefined
    if (ch === '\t') {
      if (!allowTabBreak) return undefined
      if (isNonContinuationLineStart(text, j + 1)) return partialAt(j)
      if (!firstLineHasToken) {
        const nextSlice = text.slice(j + 1, j + 65)
        if (UNCLOSED_LOWERCASE_PROSE_RE.test(nextSlice) || SENTENCE_PROSE_RE.test(nextSlice)) {
          proseAfterBlankFirstLine = true
        }
      }
      crossedLineBreak = true
      lastSafeEnd = j
      j += 1
      continue
    }
    if (!crossedLineBreak) {
      if (isHorizontalSpace(ch)) {
        if (firstLineHasToken) firstLineHasSpace = true
      } else {
        firstLineHasToken = true
      }
    }
    if (queryDelim !== undefined) {
      if (ch === '&' || ch === '#') return crossedLineBreak ? partialAt(j) : undefined
      if (queryDelim === 'encoded' && ch === '%') {
        const hex = hexPairAt(text, j + 1)
        if (hex === '26' || hex === '23') return crossedLineBreak ? partialAt(j) : undefined
      }
    }
    if (ch === '\\') {
      let bs = 1
      while (j + bs < text.length && text[j + bs] === '\\') bs += 1
      const quotePos = j + bs
      if (text[quotePos] !== quoteChar) {
        j = quotePos
        continue
      }
      if (closesQuoteDepth(bs, bsLen)) {
        const valEnd = quotePos - bsLen
        const cut = crossedLineBreak ? multilineQuoteCollisionCut(text, valueStart, valEnd, openQuote, lastSafeEnd) : -1
        return cut !== -1
          ? partialAt(cut)
          : { valueEnd: valEnd, closeEnd: quotePos + 1 }
      }
      if (isInnerEscapedQuoteDepth(bs, bsLen)) {
        j = quotePos + 1
        continue
      }
      return crossedLineBreak ? partialAt(j) : undefined
    }
    if (ch === quoteChar) {
      if (bsLen === 0) {
        const cut = crossedLineBreak ? multilineQuoteCollisionCut(text, valueStart, j, openQuote, lastSafeEnd) : -1
        return cut !== -1
          ? partialAt(cut)
          : { valueEnd: j, closeEnd: j + 1 }
      }
      return crossedLineBreak ? partialAt(j) : undefined
    }
    j += 1
  }
  return crossedLineBreak && !firstLineHasSpace ? partialAt(text.length) : undefined
}

function skipQueryAuthSpaces(text: string, pos: number, resetOnTab = false, allowLineBreak = false): number {
  let next = pos
  while (next < text.length) {
    const ch = text[next]
    if (ch === ' ' || ch === '\u00a0' || ch === '+') {
      next += 1
      continue
    }
    if (allowLineBreak && (ch === '\r' || ch === '\n')) {
      next += 1
      continue
    }
    if (ch === '\t') {
      if (resetOnTab && !allowLineBreak) break
      next += 1
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, next + 1)
      if (hex === '20' || hex === '09' || (allowLineBreak && (hex === '0a' || hex === '0d'))) {
        next += 3
        continue
      }
    }
    break
  }
  return next
}

function scanEncodedQuotedEnd(text: string, valueStart: number, quoteHex: '22' | '27', encoded: boolean, resetOnTab = false): number | undefined {
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '&' || ch === '#') return undefined
    if (ch === '\r' || ch === '\n' || (resetOnTab && ch === '\t')) {
      const next = skipEncodedWhitespace(text, j + 1)
      if (next >= text.length || text[next] === '&' || text[next] === '#' || isNonContinuationLineStart(text, next)) return undefined
      if (encoded && text[next] === '%' && (hexPairAt(text, next + 1) === '26' || hexPairAt(text, next + 1) === '23')) return undefined
      j = next
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, j + 1)
      if (hex === undefined) {
        j += 1
        continue
      }
      if (encoded && (hex === '26' || hex === '23')) return undefined
      if (hex === '0a' || hex === '0d') {
        const next = skipEncodedWhitespace(text, j + 3)
        if (next >= text.length || text[next] === '&' || text[next] === '#' || isNonContinuationLineStart(text, next)) return undefined
        if (encoded && text[next] === '%' && (hexPairAt(text, next + 1) === '26' || hexPairAt(text, next + 1) === '23')) return undefined
        j = next
        continue
      }
      if (hex === '5c') {
        let bs = 1
        while (text[j + bs * 3] === '%' && hexPairAt(text, j + bs * 3 + 1) === '5c') bs += 1
        const afterPos = j + bs * 3
        if (text[afterPos] === '%' && hexPairAt(text, afterPos + 1) === quoteHex) {
          if (bs % 2 === 0) return afterPos + 3
          j = afterPos + 3
          continue
        }
        j = afterPos
        continue
      }
      if (hex === quoteHex) return j + 3
      j += 3
      continue
    }
    if (ch === '\\') {
      let bs = 1
      while (j + bs < text.length && text[j + bs] === '\\') bs += 1
      const afterPos = j + bs
      if (text[afterPos] === '%' && hexPairAt(text, afterPos + 1) === quoteHex) {
        if (bs % 2 === 0) return afterPos + 3
        j = afterPos + 3
        continue
      }
      j = afterPos
      continue
    }
    j += 1
  }
  return undefined
}

function scanQueryAuthParamValueEnd(text: string, valueStart: number, encoded: boolean): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch) || ch === ',' || ch === '+') break
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === undefined) {
        if (encoded) break
        valueEnd += 1
        continue
      }
      if (
        hex === '26' || hex === '23' || hex === '20' || hex === '09'
        || hex === '0a' || hex === '0d' || hex === '2c'
        || (encoded && (hex === '22' || hex === '27'))
      ) {
        break
      }
      valueEnd += 3
      continue
    }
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

function scanSingleQueryAuthParam(text: string, pos: number, encoded: boolean, resetOnTab = false): number {
  let nameEnd = -1
  const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(pos, pos + 48))
  if (nameMatch !== null) {
    nameEnd = pos + nameMatch[0].length
  } else {
    const encQuotedName = /^%(22|27)([A-Za-z][A-Za-z0-9_.-]{0,40})%\1/.exec(text.slice(pos, pos + 56))
    if (encQuotedName !== null) {
      nameEnd = pos + encQuotedName[0].length
    } else {
      const q = readQuoteDelimiter(text, pos)
      if (q !== '') {
        const keyMatch = /^[A-Za-z][A-Za-z0-9_.-]{0,40}/.exec(text.slice(pos + q.length, pos + q.length + 44))
        if (keyMatch !== null && text.startsWith(q, pos + q.length + keyMatch[0].length)) {
          nameEnd = pos + q.length * 2 + keyMatch[0].length
        }
      }
    }
  }
  if (nameEnd <= pos) return -1
  const eqPos = skipQueryAuthSpaces(text, nameEnd, resetOnTab)
  let afterEq: number
  if (text[eqPos] === '=') {
    afterEq = eqPos + 1
  } else if (text[eqPos] === '%' && hexPairAt(text, eqPos + 1) === '3d') {
    afterEq = eqPos + 3
  } else {
    return -1
  }
  const valStart = skipQueryAuthSpaces(text, afterEq, resetOnTab)
  if (valStart >= text.length) return -1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    let uStart = innerStart
    while (text[uStart] === ' ' || text[uStart] === '\u00a0' || (!resetOnTab && text[uStart] === '\t')) uStart += 1
    if (uStart > innerStart && (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]!) || startsWithNextHeader(text.slice(uStart, uStart + 48)))) {
      return -1
    }
    const unquotedEnd = scanQueryAuthParamValueEnd(text, uStart, encoded)
    return unquotedEnd > uStart ? unquotedEnd : -1
  }
  if (text[valStart] === '%') {
    const quoteHex = hexPairAt(text, valStart + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = valStart + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded, resetOnTab)
      if (quotedEnd !== undefined) return quotedEnd
      let uStart = innerStart
      while (uStart < text.length) {
        if (text[uStart] === ' ' || text[uStart] === '\u00a0' || (!resetOnTab && text[uStart] === '\t')) {
          uStart += 1
          continue
        }
        if (encoded && text[uStart] === '%') {
          const hex = hexPairAt(text, uStart + 1)
          if (hex === '20' || hex === '09') {
            uStart += 3
            continue
          }
        }
        break
      }
      if (uStart > innerStart && (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]!) || startsWithNextHeader(text.slice(uStart, uStart + 48)))) {
        return -1
      }
      const unquotedEnd = scanQueryAuthParamValueEnd(text, uStart, encoded)
      return unquotedEnd > uStart ? unquotedEnd : -1
    }
  }
  if (text[valStart] === '\\') {
    let bs = 1
    while (valStart + bs < text.length && text[valStart + bs] === '\\') bs += 1
    const q = text[valStart + bs]
    if (q === '"' || q === "'") {
      const arb = scanArbitraryEscapedQuoteEnd(text, valStart, bs, q, false, undefined, encoded ? 'encoded' : 'raw')
      if (arb !== undefined) return arb.closeEnd
    }
  }
  const ch = text[valStart]!
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded)
  return end > valStart ? end : -1
}

function skipEncodedAuthBreak(text: string, pos: number, resetOnTab = false): number {
  let next = pos
  let sawBreak = false
  let sawComma = false
  while (next < text.length) {
    const ch = text[next]
    if (ch === '\r' || ch === '\n' || (resetOnTab && ch === '\t')) {
      sawBreak = true
      next += 1
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, next + 1)
      if (hex === '09' || hex === '0a' || hex === '0d') {
        sawBreak = true
        next += 3
        continue
      }
      if (sawBreak && !sawComma && hex === '2c') {
        sawComma = true
        next += 3
        continue
      }
      if (sawBreak && hex === '20') {
        next += 3
        continue
      }
    } else if (sawBreak && !sawComma && ch === ',') {
      sawComma = true
      next += 1
      continue
    } else if (sawBreak && (ch === ' ' || (!resetOnTab && ch === '\t') || ch === '+')) {
      next += 1
      continue
    }
    break
  }
  return sawBreak && !isAuthListLineStop(text, next) ? next : pos
}

function scanQueryAuthParamListEnd(text: string, start: number, encoded: boolean, resetOnTab = false): number {
  const firstEnd = scanSingleQueryAuthParam(text, start, encoded, resetOnTab)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length) {
    let next = skipQueryAuthSpaces(text, cursor, resetOnTab)
    if (text[next] === ',') {
      const commaStart = next + 1
      next = skipQueryAuthSpaces(text, commaStart, resetOnTab, true)
      const sep = text.slice(commaStart, next)
      if ((/[\r\n]|%0[AaDd]/i.test(sep) || (resetOnTab && sep.includes('\t'))) && isAuthListLineStop(text, next)) break
    } else if (text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      const commaStart = next + 3
      next = skipQueryAuthSpaces(text, commaStart, resetOnTab, true)
      const sep = text.slice(commaStart, next)
      if ((/[\r\n]|%0[AaDd]/i.test(sep) || (resetOnTab && sep.includes('\t'))) && isAuthListLineStop(text, next)) break
    } else {
      const encBreak = skipEncodedAuthBreak(text, cursor, resetOnTab)
      if (encBreak <= cursor) break
      next = encBreak
    }
    const nextEnd = scanSingleQueryAuthParam(text, next, encoded, resetOnTab)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function scanQueryQuotedValueEnd(text: string, start: number, encoded: boolean, tracker?: QuoteTracker): number {
  const resetOnTab = tracker?.resetOnTab === true
  const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\u00a0' || (!resetOnTab && ch === '\t')
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    // Avoid swallowing the closing quote of an outer JSON/log string (e.g. `{"url": "...?token=", "ok": 1}`).
    if (openQuote.length === 1 && (innerStart >= text.length || /[,})\];\r\n]/.test(text[innerStart]!) || (resetOnTab && text[innerStart] === '\t'))) {
      return start
    }
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) {
      if (openQuote.length === 1 && !quotedEnd.partial && isEnclosingQuoteAt(text, start, openQuote, tracker)) {
        const inner = text.slice(innerStart, quotedEnd.valueEnd)
        const opensKey = quoteOpensJsonKey(text, quotedEnd.valueEnd, openQuote, tracker)
        const nextStr = nextOpenedString(text, quotedEnd, openQuote, tracker)
        const isRealProseNext = nextStr !== undefined
          && (nextStr.length >= 3 || /[:=/\s]/.test(nextStr))
          && !/,\s*[A-Za-z][A-Za-z0-9_.-]{0,40}\s*[:=]/.test(nextStr)
        if (
          (inner !== '' && PURE_STRUCTURAL_GAP_RE.test(inner))
          || (opensKey && (isJsonLiteralGap(inner, openQuote) || LOWERCASE_PROSE_GAP_RE.test(inner)))
          || (inner !== '' && isSpace(inner[0]) && LOWERCASE_PROSE_GAP_RE.test(inner) && /[([{\s]$/.test(inner) && isRealProseNext)
        ) {
          return start
        }
      }
      return quotedEnd.closeEnd
    }
    const uStart = resolveUnclosedQuotedStart(text, start, openQuote, false, tracker)
    if (uStart === -1) return start
    const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, uStart) : scanQueryValueEnd(text, uStart)
    if (fallbackEnd <= uStart) return start
    if (uStart > innerStart && isEnclosingQuoteAt(text, start, openQuote, tracker)) {
      const chAtEnd = text[fallbackEnd]
      const hexAtEnd = chAtEnd === '%' ? hexPairAt(text, fallbackEnd + 1) : undefined
      const stoppedAtQueryDelim = chAtEnd === '&' || chAtEnd === '#' || (encoded && (hexAtEnd === '26' || hexAtEnd === '23'))
      if (!stoppedAtQueryDelim) return start
    }
    return fallbackEnd
  }
  if (text[start] === '\\') {
    let bs = 1
    while (start + bs < text.length && text[start + bs] === '\\') bs += 1
    const q = text[start + bs]
    if (q === '"' || q === "'") {
      const arb = scanArbitraryEscapedQuoteEnd(text, start, bs, q, false, tracker, encoded ? 'encoded' : 'raw')
      if (arb !== undefined) return arb.closeEnd
    }
  }
  if (text[start] === '%') {
    const quoteHex = hexPairAt(text, start + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = start + 3
      if (innerStart >= text.length || /[,})\];\r\n]/.test(text[innerStart]!) || (resetOnTab && text[innerStart] === '\t')) return start
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded, resetOnTab)
      if (quotedEnd !== undefined) {
        const inner = text.slice(innerStart, quotedEnd - 3)
        if (inner !== '' && PURE_STRUCTURAL_GAP_RE.test(inner)) return start
        return quotedEnd
      }
      let uStart = innerStart
      while (uStart < text.length) {
        if (isSpace(text[uStart])) {
          uStart += 1
          continue
        }
        if (encoded && text[uStart] === '%') {
          const hex = hexPairAt(text, uStart + 1)
          if (hex === '20' || hex === '09') {
            uStart += 3
            continue
          }
        }
        break
      }
      if (uStart > innerStart) {
        if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]!)) return start
        if (startsWithNextHeader(text.slice(uStart, uStart + 48))) return start
      }
      const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, uStart) : scanQueryValueEnd(text, uStart)
      return fallbackEnd > uStart ? fallbackEnd : start
    }
  }
  return start
}

function scanQueryAuthPayloadEnd(text: string, start: number, isAuthKey: boolean, encoded: boolean, resetOnTab = false, tracker?: QuoteTracker): number {
  if (start >= text.length) return start
  if (isAuthKey) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded, resetOnTab)
    if (paramEnd > start) return paramEnd
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded, tracker)
  if (quotedEnd > start) return quotedEnd
  return encoded ? scanEncodedQueryValueEnd(text, start) : scanQueryValueEnd(text, start)
}

function scanQueryAuthValueEnd(text: string, valueStart: number, isAuthKey: boolean, encoded: boolean, resetOnTab = false, tracker?: QuoteTracker): number {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded, tracker)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded ? scanEncodedQueryValueEnd(text, valueStart) : scanQueryValueEnd(text, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd]!)) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart]!)) {
    const schemeLower = text.slice(valueStart, schemeEnd).toLowerCase()
    if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthKey && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
      const afterSep = skipQueryAuthSpaces(text, schemeEnd, resetOnTab, true)
      if (afterSep > schemeEnd) {
        const sepSlice = text.slice(schemeEnd, afterSep)
        const crossedBreak = /[\r\n]|%0[AaDd]/i.test(sepSlice) || (resetOnTab && sepSlice.includes('\t'))
        const afterSlice = text.slice(afterSep, afterSep + 64)
        const isProseContinuation = crossedBreak
          && readQuoteDelimiter(text, afterSep) === ''
          && !(text[afterSep] === '%' && (hexPairAt(text, afterSep + 1) === '22' || hexPairAt(text, afterSep + 1) === '27'))
          && scanQueryAuthParamListEnd(text, afterSep, encoded, resetOnTab) <= afterSep
          && (UNCLOSED_LOWERCASE_PROSE_RE.test(afterSlice) || SENTENCE_PROSE_RE.test(afterSlice))
        if (
          startsWithNextHeader(afterSlice)
          || (crossedBreak && (isNonContinuationLineStart(text, afterSep) || isProseContinuation))
        ) {
          return baseEnd <= afterSep ? baseEnd : schemeEnd
        }
        const payloadEnd = scanQueryAuthPayloadEnd(text, afterSep, isAuthKey, encoded, resetOnTab, tracker)
        if (payloadEnd > afterSep) return Math.max(baseEnd, payloadEnd)
      }
    }
  }
  return baseEnd
}

function redactEncodedQueryCredentials(text: string, resetOnTab = false): string {
  if (!text.includes('%')) return text
  const tracker = createQuoteTracker(resetOnTab)
  let out = ''
  let copied = 0
  let i = 0
  while (i < text.length) {
    const ch = text[i]
    let keyStart = -1
    let isAmp = false
    if (ch === '%') {
      const boundaryHex = hexPairAt(text, i + 1)
      if (boundaryHex === '3f' || boundaryHex === '26' || boundaryHex === '23') {
        keyStart = i + 3
        isAmp = boundaryHex === '26'
      }
    } else if (ch === '?' || ch === '&' || ch === '#') {
      keyStart = i + 1
      isAmp = ch === '&'
    }
    if (keyStart === -1) {
      i += 1
      continue
    }
    if (isAmp && text.slice(keyStart, keyStart + 3).toLowerCase() === 'amp') {
      if (text[keyStart + 3] === '%' && hexPairAt(text, keyStart + 4) === '3b') {
        keyStart += 6
      } else if (text[keyStart + 3] === ';') {
        keyStart += 4
      }
    }
    let keyEnd = keyStart
    let keyUnits = 0
    while (keyEnd < text.length && keyUnits < 64) {
      const ch = text[keyEnd]!
      if (ch === '%') {
        const hex = hexPairAt(text, keyEnd + 1)
        if (
          hex === undefined || hex === '3d' || hex === '3f' || hex === '26' || hex === '23'
          || hex === '20' || hex === '09' || hex === '0a' || hex === '0d'
          || hex === '3b' || hex === '3a' || hex === '2c' || hex === '2f'
        ) {
          break
        }
        keyEnd += 3
        keyUnits += 1
        continue
      }
      if (/[A-Za-z0-9_.-]/.test(ch)) {
        keyEnd += 1
        keyUnits += 1
        continue
      }
      break
    }
    if (keyUnits === 0) {
      i = keyStart
      continue
    }
    const eqPos = skipEncodedWhitespace(text, keyEnd)
    if (text[eqPos] !== '%' || hexPairAt(text, eqPos + 1) !== '3d') {
      i = keyEnd
      continue
    }
    const rawKey = text.slice(keyStart, keyEnd)
    const afterEq = eqPos + 3
    let key = rawKey
    try {
      key = decodeURIComponent(rawKey)
    } catch {}
    if (!isSensitiveCredentialKey(key, 'query')) {
      // Advance only past `%3D` so nested percent-encoded sensitive params inside this value are still inspected.
      i = afterEq
      continue
    }
    let valueStart = skipEncodedWhitespace(text, afterEq)
    if (valueStart > afterEq) {
      const sepSlice = text.slice(afterEq, valueStart)
      const crossedBreak = /[\r\n]|%0[AaDd]/i.test(sepSlice) || (resetOnTab && sepSlice.includes('\t'))
      if (
        startsWithNextHeader(text.slice(valueStart, valueStart + 48))
        || (crossedBreak && isNonContinuationLineStart(text, valueStart))
      ) {
        valueStart = afterEq
      }
    }
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, true, resetOnTab, tracker)
    if (valueEnd > valueStart) {
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
      i = valueEnd
    } else {
      i = valueStart
    }
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function redactQueryCredentials(text: string, resetOnTab = false): { text: string; keySpans: Array<readonly [number, number]> } {
  const tracker = createQuoteTracker(resetOnTab)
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
    const keyStart = boundary === '&' && text.slice(i, i + 5).toLowerCase() === '&amp;'
      ? i + 5
      : i + 1
    let keyEnd = keyStart
    while (keyEnd < text.length && !QUERY_KEY_BREAK.test(text[keyEnd]!)) keyEnd += 1
    if (keyEnd === keyStart) {
      i = keyStart
      continue
    }
    const eqPos = skipWhitespace(text, keyEnd)
    if (text[eqPos] !== '=') {
      i = keyEnd
      continue
    }
    const rawKey = text.slice(keyStart, keyEnd)
    let key = rawKey
    try {
      key = decodeURIComponent(rawKey)
    } catch {}
    const sensitive = isSensitiveCredentialKey(key, 'query')
    if (!sensitive) {
      if (boundary !== '#' && rawKey.length <= 64 && WELL_FORMED_QUERY_KEY_RE.test(rawKey)) {
        keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      }
      i = eqPos + 1
      continue
    }
    let valueStart = skipWhitespace(text, eqPos + 1)
    if (
      valueStart > eqPos + 1
      && (
        startsWithNextHeader(text.slice(valueStart, valueStart + 48))
        || ((resetOnTab ? text.slice(eqPos + 1, valueStart).includes('\t') : /[\r\n]/.test(text.slice(eqPos + 1, valueStart))) && isNonContinuationLineStart(text, valueStart))
      )
    ) {
      valueStart = eqPos + 1
    }
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, false, resetOnTab, tracker)
    if (valueEnd > valueStart) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
    } else if (
      valueStart >= text.length
      || (
        (QUERY_VALUE_BREAK.test(text[valueStart]!) || text[valueStart] === ')')
        && text[valueStart] !== '"'
        && text[valueStart] !== "'"
      )
    ) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
    }
    i = valueEnd
  }

  return { text: copied === 0 ? text : out + text.slice(copied), keySpans }
}

function atomicPlaceholderSpans(text: string): Array<readonly [number, number]> {
  if (!text.includes('[')) return []
  const spans: Array<readonly [number, number]> = []
  ATOMIC_PLACEHOLDER_RE.lastIndex = 0
  let match: RegExpExecArray | null
  while ((match = ATOMIC_PLACEHOLDER_RE.exec(text)) !== null) {
    spans.push([match.index, match.index + match[0].length])
  }
  return spans
}

function insideAnySpan(spans: ReadonlyArray<readonly [number, number]>, offset: number): boolean {
  let lo = 0
  let hi = spans.length - 1
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1
    const [start, end] = spans[mid]!
    if (offset < start) hi = mid - 1
    else if (offset >= end) lo = mid + 1
    else return true
  }
  return false
}

function findCookieQuoteCloseAfterPartial(
  text: string,
  startPos: number,
  openQuote: string,
  tracker?: QuoteTracker,
): number {
  const cached = tracker?.cookiePartialFailRanges.get(openQuote)
  if (cached !== undefined && startPos >= cached.start && startPos < cached.end) return -1
  const resetOnTab = tracker?.resetOnTab === true
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  const recordFail = (stopPos: number): number => {
    if (tracker !== undefined && stopPos > startPos) {
      const start = cached !== undefined && cached.end === stopPos ? Math.min(cached.start, startPos) : startPos
      tracker.cookiePartialFailRanges.set(openQuote, { start, end: stopPos })
    }
    return -1
  }
  let linePos = startPos
  while (linePos < text.length) {
    if (resetOnTab) {
      while (linePos < text.length && text[linePos] === '\t') linePos += 1
    } else {
      while (linePos < text.length && (text[linePos] === '\r' || text[linePos] === '\n')) linePos += 1
    }
    if (linePos >= text.length) return recordFail(linePos)
    let trimPos = linePos
    while (isHorizontalSpace(text[trimPos])) trimPos += 1
    const hdrMatch = HEADER_NAME_START_RE.exec(text.slice(trimPos, trimPos + 48))
    if (hdrMatch !== null && isSensitiveCredentialKey(hdrMatch[1]!, 'keyValue')) return recordFail(linePos)
    const closeOnLine = scanQuotedEnd(text, linePos, openQuote, undefined, false)
    if (closeOnLine !== undefined && !closeOnLine.partial) {
      let afterClose = closeOnLine.closeEnd
      while (isHorizontalSpace(text[afterClose])) afterClose += 1
      if (text[afterClose] === ';') {
        const nextPair = skipCookieSpaces(text, afterClose + 1, resetOnTab)
        const contPos = nextCookieContinuePos(text, nextPair, tracker)
        if (contPos !== -1) return contPos
      }
      return recordFail(linePos)
    }
    let nl = linePos
    let sawOuterUnescapedQuote = false
    while (nl < text.length && text[nl] !== '\r' && text[nl] !== '\n' && (!resetOnTab || text[nl] !== '\t')) {
      if (bsLen > 0) {
        if (text[nl] === '\\') {
          let bs = 1
          while (nl + bs < text.length && text[nl + bs] === '\\') bs += 1
          if (text[nl + bs] === quoteChar) {
            if (!closesQuoteDepth(bs, bsLen) && !isInnerEscapedQuoteDepth(bs, bsLen)) sawOuterUnescapedQuote = true
            nl += bs + 1
            continue
          }
          nl += bs
          continue
        }
        if (text[nl] === quoteChar) sawOuterUnescapedQuote = true
      }
      nl += 1
    }
    if (sawOuterUnescapedQuote) return recordFail(nl)
    if (nl === linePos) break
    linePos = nl
  }
  return recordFail(linePos)
}

function scanUnquotedKeyValueEnd(
  text: string,
  valueStart: number,
  isCookie: boolean,
  tracker?: QuoteTracker,
  cookieOuterStack?: readonly QuoteFrame[],
): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  const resetOnTab = tracker?.resetOnTab === true
  const outerStack = cookieOuterStack ?? (isCookie && tracker !== undefined ? (advanceQuoteTracker(text, tracker, valueStart), tracker.stack.slice()) : undefined)
  const cookieEnclosedDouble = outerStack !== undefined && stackEnclosesQuote(outerStack, '"')
  const cookieEnclosedSingle = outerStack !== undefined && stackEnclosesQuote(outerStack, "'")
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (
      isCookie
      && (valueEnd === valueStart || text[valueEnd - 1] === ' ' || text[valueEnd - 1] === '\t' || text[valueEnd - 1] === ';')
      && COOKIE_EXPIRES_RE.test(text.slice(valueEnd, valueEnd + 16))
    ) {
      const nextPair = findCookiePairAfterFlags(text, valueEnd, tracker)
      if (nextPair !== -1) {
        valueEnd = nextPair
        continue
      }
    }
    if (isCookie && valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        if (openQuote.length === 1 && (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!))) {
          const nestedEnd = tracker !== undefined ? scanNestedQuotedValueAt(text, valueEnd, tracker, true, false) : -1
          if (nestedEnd > valueEnd) {
            valueEnd = nestedEnd
            continue
          }
          break
        }
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
        if (quotedEnd !== undefined) {
          if (quotedEnd.partial) {
            const nextPair = findCookieQuoteCloseAfterPartial(text, quotedEnd.closeEnd, openQuote, tracker)
            if (nextPair !== -1) {
              valueEnd = nextPair
              continue
            }
            return quotedEnd.closeEnd
          }
          valueEnd = quotedEnd.closeEnd
          continue
        }
        valueEnd = innerStart
        continue
      }
    }
    if (isCookie && (ch === '"' || ch === "'" || ch === '\\')) {
      const qNameLen = matchCookieQuotedName(text, valueEnd)
      if (qNameLen > 0) {
        valueEnd += qNameLen
        continue
      }
    }
    if (isCookie && (ch === '\r' || ch === '\n' || (resetOnTab && ch === '\t'))) {
      let afterBreak = valueEnd + 1
      while (afterBreak < text.length && (text[afterBreak] === '\r' || text[afterBreak] === '\n' || isHorizontalSpace(text[afterBreak]))) {
        afterBreak += 1
      }
      if (text[afterBreak] === ';') {
        const next = skipCookieSpaces(text, afterBreak + 1, resetOnTab)
        const contPos = nextCookieContinuePos(text, next, tracker)
        if (contPos !== -1) {
          valueEnd = contPos
          continue
        }
      }
      break
    }
    if (!isCookie && valueEnd > valueStart && !/[A-Za-z0-9_?&#\-\\()[\]'"\s]/.test(ch) && startsWithSensitiveKeyAssignment(text, valueEnd + 1)) {
      break
    }
    if (KEY_VALUE_BREAK.test(ch)) {
      if (
        isCookie
        && ((ch === '"' && !cookieEnclosedDouble) || (ch === "'" && !cookieEnclosedSingle))
        && text[valueEnd + 1] !== undefined
        && !/[\s,;}]/.test(text[valueEnd + 1]!)
      ) {
        valueEnd += 1
        continue
      }
      break
    }
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        // Preserve a trailing escaped quote delimiter (`\"` / `\'`) belonging to an enclosing escaped string.
        if (valueEnd === valueStart + 8 && text.startsWith('[hidden]', valueStart) && bs >= 3 && isValidQuoteBs(bs)) break
        if (valueEnd > valueStart && (text[valueEnd - 1] === '=' || text[valueEnd - 1] === ':') && !isValidQuoteBs(bs)) {
          const arb = scanArbitraryEscapedQuoteEnd(text, valueEnd, bs, afterBs, isCookie, tracker)
          if (arb !== undefined) {
            valueEnd = arb.closeEnd
            continue
          }
        }
        if (
          isCookie
          && isValidQuoteBs(bs)
          && text[valueEnd + bs + 1] !== undefined
          && !/[\s,;}]/.test(text[valueEnd + bs + 1]!)
          && !(outerStack !== undefined && stackEnclosesQuote(outerStack, text.slice(valueEnd, valueEnd + bs + 1)))
        ) {
          valueEnd += bs + 1
          continue
        }
        valueEnd += bs % 2 === 1 ? bs - 1 : bs
        break
      }
      valueEnd += bs
      continue
    }
    if (ch === '(') {
      parenDepth += 1
    } else if (ch === ')') {
      if (parenDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:)\]]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    } else if (ch === '[') {
      bracketDepth += 1
    } else if (ch === ']') {
      if (bracketDepth === 0) {
        const after = text[valueEnd + 1]
        if (after === undefined || /[\s"'`<>{}.,;:)\]]/.test(after)) break
      } else {
        bracketDepth -= 1
      }
    } else if (ch === ';') {
      const after = text[valueEnd + 1]
      if (after === undefined || /[\s"'`<>{}]/.test(after)) {
        if (isCookie) {
          const next = skipCookieSpaces(text, valueEnd + 1, resetOnTab)
          const contPos = nextCookieContinuePos(text, next, tracker)
          if (contPos !== -1) {
            valueEnd = contPos
            continue
          }
        }
        break
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanSingleAuthParamWithKey(text: string, pos: number, tracker?: QuoteTracker): { end: number; key: string } | undefined {
  let valStart = -1
  let key = ''
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch !== null) {
    key = keyMatch[1]!
    valStart = pos + keyMatch[0].length
  } else {
    const quotedKeyMatch = matchQuotedKeyPrefixAt(text, pos, false)
    if (quotedKeyMatch !== undefined) {
      key = quotedKeyMatch.key
      valStart = quotedKeyMatch.valStart
    }
  }
  if (valStart <= pos || valStart >= text.length) return undefined
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (quotedEnd !== undefined) return { end: quotedEnd.closeEnd, key }
    const uStart = resolveUnclosedQuotedStart(text, valStart, openQuote, false, tracker)
    if (uStart === -1) return undefined
    const unquotedEnd = scanUnquotedKeyValueEnd(text, uStart, false)
    return unquotedEnd > uStart ? { end: unquotedEnd, key } : undefined
  }
  if (text[valStart] === '\\') {
    let bs = 1
    while (valStart + bs < text.length && text[valStart + bs] === '\\') bs += 1
    const q = text[valStart + bs]
    if (q === '"' || q === "'") {
      const arb = scanArbitraryEscapedQuoteEnd(text, valStart, bs, q, false, tracker)
      if (arb !== undefined) return { end: arb.closeEnd, key }
    }
  }
  const ch = text[valStart]!
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return undefined
  const end = scanUnquotedKeyValueEnd(text, valStart, false)
  return end > valStart ? { end, key } : undefined
}

function scanSingleAuthParam(text: string, pos: number, tracker?: QuoteTracker): number {
  return scanSingleAuthParamWithKey(text, pos, tracker)?.end ?? -1
}

function scanAuthParamListEnd(text: string, start: number, resetOnTab = false, allowFirstMeta = true, tracker?: QuoteTracker): number {
  const first = scanSingleAuthParamWithKey(text, start, tracker)
  if (first === undefined || first.end <= start) return -1
  let cursor = first.end
  let committed = !allowFirstMeta && OUTER_META_KEYS.has(first.key.toLowerCase()) ? start : first.end
  while (cursor < text.length) {
    let next = cursor
    while (text[next] === ' ' || text[next] === '\u00a0' || (!resetOnTab && text[next] === '\t')) next += 1
    let crossedNewlineWithoutComma = false
    if (text[next] === ',') {
      next = skipAuthListSpaces(text, next + 1, resetOnTab)
    } else if (resetOnTab && text[next] === '\t') {
      const folded = skipAuthListSpaces(text, next, true)
      if (folded === next) break
      if (text[folded] === ',') {
        next = skipAuthListSpaces(text, folded + 1, true)
      } else {
        next = folded
        crossedNewlineWithoutComma = true
      }
    } else {
      break
    }
    const nextParam = scanSingleAuthParamWithKey(text, next, tracker)
    if (nextParam === undefined || nextParam.end <= next) break
    cursor = nextParam.end
    const keyLower = nextParam.key.toLowerCase()
    if (!OUTER_META_KEYS.has(keyLower) && !(crossedNewlineWithoutComma && isSensitiveCredentialKey(nextParam.key, 'keyValue'))) {
      committed = nextParam.end
    }
  }
  return committed > start ? committed : -1
}

function scanAuthParamContinuationFrom(
  text: string,
  cursorStart: number,
  tracker?: QuoteTracker,
): { end: number; count: number } {
  let cursor = cursorStart
  let committed = cursorStart
  let committedCount = 0
  let pendingCount = 0
  const resetOnTab = tracker?.resetOnTab === true
  while (cursor < text.length) {
    let next = cursor
    let sawTab = false
    while (isHorizontalSpace(text[next])) {
      if (text[next] === '\t') sawTab = true
      next += 1
    }
    let crossedNewlineWithoutComma = false
    if (text[next] === ',') {
      next = skipAuthListSpaces(text, next + 1, resetOnTab)
    } else if (sawTab && resetOnTab && !isAuthListLineStop(text, next)) {
      crossedNewlineWithoutComma = true
    } else {
      break
    }
    const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(next, next + 64))
    let nextEnd = -1
    let paramKey = ''
    if (keyMatch !== null) {
      paramKey = keyMatch[1]!
      const valStart = next + keyMatch[0].length
      const openQuote = readQuoteDelimiter(text, valStart)
      if (openQuote !== '') {
        const cand = scanNestedQuotedValueAt(text, valStart, tracker)
        if (cand > valStart) nextEnd = cand
      } else {
        const cand = scanSingleAuthParam(text, next, tracker)
        if (cand > next) nextEnd = cand
      }
    } else {
      const quotedKeyMatch = matchQuotedKeyPrefixAt(text, next, false)
      if (quotedKeyMatch !== undefined) {
        paramKey = quotedKeyMatch.key
        const valStart = quotedKeyMatch.valStart
        let cand = -1
        if (readQuoteDelimiter(text, valStart) !== '') {
          cand = scanNestedQuotedValueAt(text, valStart, tracker)
        } else if (text[valStart] === '\\') {
          let bs = 1
          while (valStart + bs < text.length && text[valStart + bs] === '\\') bs += 1
          const q = text[valStart + bs]
          const arb = (q === '"' || q === "'") ? scanArbitraryEscapedQuoteEnd(text, valStart, bs, q, false, tracker) : undefined
          cand = arb !== undefined ? arb.closeEnd : scanUnquotedKeyValueEnd(text, valStart, false)
        } else {
          cand = scanUnquotedKeyValueEnd(text, valStart, false)
        }
        if (cand > valStart) nextEnd = cand
      }
    }
    if (nextEnd <= next) break
    cursor = nextEnd
    const keyLower = paramKey.toLowerCase()
    const isMeta = OUTER_META_KEYS.has(keyLower)
    if (isMeta || (crossedNewlineWithoutComma && isSensitiveCredentialKey(paramKey, 'keyValue'))) {
      if (!isMeta) pendingCount += 1
    } else {
      committed = nextEnd
      committedCount += pendingCount + 1
      pendingCount = 0
    }
  }
  return { end: committed, count: committedCount }
}

function scanAuthPayloadEnd(
  text: string,
  start: number,
  tracker?: QuoteTracker,
  allowFirstMeta = true,
): { end: number; maskedParamCount: number } {
  if (start >= text.length) return { end: start, maskedParamCount: 0 }
  let cursor = start
  while (cursor < text.length) {
    const nestedScheme = /^(?:bearer|basic)[ \t\u00A0]+/i.exec(text.slice(cursor, cursor + 16))
    if (nestedScheme === null || cursor + nestedScheme[0].length >= text.length) break
    cursor += nestedScheme[0].length
  }
  const paramEnd = scanAuthParamListEnd(text, cursor, tracker?.resetOnTab === true, allowFirstMeta, tracker)
  if (paramEnd > cursor) {
    const cont = scanAuthParamContinuationFrom(text, paramEnd, tracker)
    return { end: cont.end > paramEnd ? cont.end : paramEnd, maskedParamCount: 0 }
  }
  if (text[cursor] === ',') {
    const afterComma = skipAuthListSpaces(text, cursor + 1, tracker?.resetOnTab === true)
    const commaParamEnd = scanAuthParamListEnd(text, afterComma, tracker?.resetOnTab === true, false, tracker)
    if (commaParamEnd > afterComma) {
      const cont = scanAuthParamContinuationFrom(text, commaParamEnd, tracker)
      return { end: cont.end > commaParamEnd ? cont.end : commaParamEnd, maskedParamCount: 0 }
    }
  }
  const isPlainHidden = text.startsWith('[hidden]', cursor)
  let firstEnd = cursor
  let allowContinuation = true
  if (isPlainHidden) {
    firstEnd = cursor + 8
  } else {
    const openQuote = readQuoteDelimiter(text, cursor)
    if (openQuote !== '') {
      const innerStart = cursor + openQuote.length
      if (openQuote.length === 1 && (innerStart >= text.length || /[,})\];]/.test(text[innerStart]!))) {
        return { end: start, maskedParamCount: 0 }
      }
      const resetOnTab = tracker?.resetOnTab === true
      const leadingSameLineSpace = text[innerStart] === ' ' || text[innerStart] === '\u00a0' || (!resetOnTab && text[innerStart] === '\t')
      if (openQuote.length === 1 && leadingSameLineSpace && isEnclosingQuoteAt(text, cursor, openQuote, tracker)) {
        const nestedEnd = scanNestedQuotedValueAt(text, cursor, tracker, false, true)
        if (nestedEnd <= cursor) return { end: start, maskedParamCount: 0 }
        firstEnd = nestedEnd
      } else {
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
        if (quotedEnd !== undefined) {
          if (
            !quotedEnd.partial
            && isSensitiveCredentialKey(text.slice(innerStart, quotedEnd.valueEnd), 'keyValue')
            && isQuotedJsonKey(text, innerStart, quotedEnd)
          ) {
            return { end: start, maskedParamCount: 0 }
          }
          if (quotedEnd.partial) {
            allowContinuation = false
            firstEnd = quotedEnd.closeEnd
          } else {
            const gluedAfter = extendGluedQuotedAssignment(text, quotedEnd.closeEnd, tracker, false)
            firstEnd = gluedAfter > quotedEnd.closeEnd ? gluedAfter : quotedEnd.closeEnd
          }
        } else {
          const uStart = resolveUnclosedQuotedStart(text, cursor, openQuote, false, tracker)
          const unquotedEnd = uStart !== -1 ? scanUnquotedKeyValueEnd(text, uStart, false) : -1
          firstEnd = uStart !== -1 && unquotedEnd > uStart ? unquotedEnd : start
        }
      }
    } else if (text[cursor] === '\\') {
      let bs = 1
      while (cursor + bs < text.length && text[cursor + bs] === '\\') bs += 1
      const q = text[cursor + bs]
      const arb = (q === '"' || q === "'") ? scanArbitraryEscapedQuoteEnd(text, cursor, bs, q, false, tracker) : undefined
      firstEnd = arb !== undefined
        ? (arb.closeEnd > cursor ? arb.closeEnd : start)
        : Math.max(scanUnquotedKeyValueEnd(text, cursor, false), scanNestedQuotedAssignmentEnd(text, cursor, tracker))
    } else {
      firstEnd = Math.max(scanUnquotedKeyValueEnd(text, cursor, false), scanNestedQuotedAssignmentEnd(text, cursor, tracker))
    }
  }
  if (firstEnd <= cursor) return { end: start, maskedParamCount: 0 }
  if (allowContinuation) {
    const cont = scanAuthParamContinuationFrom(text, firstEnd, tracker)
    if (cont.end > firstEnd) {
      return { end: cont.end, maskedParamCount: isPlainHidden ? cont.count : cont.count + 1 }
    }
  }
  if (isPlainHidden) {
    const tail = Math.max(scanUnquotedKeyValueEnd(text, cursor, false), scanNestedQuotedAssignmentEnd(text, cursor, tracker))
    return { end: tail > cursor ? tail : start, maskedParamCount: 0 }
  }
  return { end: firstEnd, maskedParamCount: 0 }
}

function scanKeyValueEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  normalizedKey: string,
  tracker?: QuoteTracker,
  cookieOuterStack?: readonly QuoteFrame[],
): { valueEnd: number; closeEnd: number; quoted: boolean; partial: boolean; replaceStart?: number } {
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  if (openQuote !== '') {
    if (isCookie && matchCookieQuotedName(text, valueStart - openQuote.length) > 0) {
      const startAtQuote = valueStart - openQuote.length
      const valueEnd = scanUnquotedKeyValueEnd(text, startAtQuote, true, tracker, cookieOuterStack)
      return { valueEnd, closeEnd: valueEnd, quoted: false, partial: false, replaceStart: startAtQuote }
    }
    const quotedEnd = scanQuotedEnd(text, valueStart, openQuote)
    if (quotedEnd !== undefined) {
      if (
        isCookie
        && !quotedEnd.partial
        && quotedEnd.valueEnd === valueStart
        && (
          matchCookieQuotedName(text, valueStart) > 0
          || (text[quotedEnd.closeEnd] !== undefined && !/[\s,;})\]]/.test(text[quotedEnd.closeEnd]!))
        )
      ) {
        const valueEnd = scanUnquotedKeyValueEnd(text, valueStart, true, tracker, cookieOuterStack)
        if (valueEnd > valueStart) {
          return { valueEnd, closeEnd: valueEnd, quoted: false, partial: false }
        }
      }
      if (quotedEnd.partial) {
        return { valueEnd: quotedEnd.valueEnd, closeEnd: quotedEnd.closeEnd, quoted: false, partial: true }
      }
      return { valueEnd: quotedEnd.valueEnd, closeEnd: quotedEnd.closeEnd, quoted: true, partial: false }
    }
    const uStart = resolveUnclosedQuotedStart(text, valueStart - openQuote.length, openQuote, isCookie, tracker)
    if (uStart === -1) return { valueEnd: valueStart, closeEnd: valueStart, quoted: false, partial: false }
    const unquotedEnd = scanUnquotedKeyValueEnd(text, uStart, isCookie, tracker, cookieOuterStack)
    const valueEnd = unquotedEnd > uStart ? unquotedEnd : valueStart
    return { valueEnd, closeEnd: valueEnd, quoted: false, partial: false }
  }
  if (text[valueStart] === '\\') {
    let bs = 1
    while (valueStart + bs < text.length && text[valueStart + bs] === '\\') bs += 1
    const q = text[valueStart + bs]
    if (q === '"' || q === "'") {
      const arb = scanArbitraryEscapedQuoteEnd(text, valueStart, bs, q, isCookie, tracker)
      if (arb !== undefined) return arb
    }
  }
  const valueEnd = scanUnquotedKeyValueEnd(text, valueStart, isCookie, tracker, cookieOuterStack)
  return { valueEnd, closeEnd: valueEnd, quoted: false, partial: false }
}

interface QuoteFrame {
  quote: '"' | "'"
  bsLen: number
}
interface QuoteTracker {
  pos: number
  stack: QuoteFrame[]
  resetOnTab: boolean
  unclosedQuotes: Map<string, { start: number; end: number; lineBreakStart?: number }>
  cookieFailRange?: { start: number; end: number }
  cookieExpiresFailRange?: { start: number; end: number }
  cookiePartialFailRanges: Map<string, { start: number; end: number }>
}
const PYTHON_STR_PREFIX_RE = /(?:^|[^A-Za-z0-9_])(?:[rbuf]|rb|br|rf|fr)$/i
const ENGLISH_CONTRACTION_RE = /^(?:s|re|ve|ll|d|t|m)(?:$|[^A-Za-z0-9_])/i
function isLikelyApostrophe(text: string, quotePos: number, bs: number, insideSingleQuote: boolean): boolean {
  const beforePos = quotePos - bs - 1
  const prev = beforePos >= 0 ? text[beforePos] : undefined
  const next = text[quotePos + 1]
  if (insideSingleQuote) {
    return prev !== undefined && next !== undefined && /[A-Za-z]/.test(prev) && /[A-Za-z]/.test(next)
  }
  if (prev === undefined || !/[A-Za-z0-9_]/.test(prev)) return false
  if (PYTHON_STR_PREFIX_RE.test(text.slice(Math.max(0, beforePos - 2), beforePos + 1))) {
    return next !== undefined && ENGLISH_CONTRACTION_RE.test(text.slice(quotePos + 1, quotePos + 4))
  }
  return true
}
function createQuoteTracker(resetOnTab = false): QuoteTracker {
  return { pos: 0, stack: [], resetOnTab, unclosedQuotes: new Map(), cookiePartialFailRanges: new Map() }
}
function updateQuoteStack(text: string, stack: QuoteFrame[], quotePos: number, quote: '"' | "'", bs: number): void {
  const top = stack[stack.length - 1]
  if (quote === "'" && isLikelyApostrophe(text, quotePos, bs, top !== undefined && top.quote === "'")) return
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    if (stack[k]!.quote === quote && closesQuoteDepth(bs, stack[k]!.bsLen)) {
      stack.length = k
      return
    }
  }
  if (isValidQuoteBs(bs)) stack.push({ quote, bsLen: bs })
}
function advanceQuoteTracker(text: string, tracker: QuoteTracker, target: number): void {
  const limit = Math.min(target, text.length)
  let i = tracker.pos
  const stack = tracker.stack
  while (i < limit) {
    const ch = text[i]!
    if (ch === '\n' || ch === '\r' || (tracker.resetOnTab && ch === '\t')) {
      stack.length = 0
      i += 1
    } else if (ch === '\\') {
      let bs = 1
      while (i + bs < text.length && text[i + bs] === '\\') bs += 1
      const q = text[i + bs]
      if (q === '"' || q === "'") {
        if (i + bs >= limit) break
        updateQuoteStack(text, stack, i + bs, q, bs)
        i += bs + 1
      } else {
        i += bs
      }
    } else if (ch === '"' || ch === "'") {
      updateQuoteStack(text, stack, i, ch, 0)
      i += 1
    } else {
      i += 1
    }
  }
  tracker.pos = i
}
function stackEnclosesQuote(stack: readonly QuoteFrame[], openQuote: string): boolean {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    if (stack[k]!.quote === quoteChar && closesQuoteDepth(bsLen, stack[k]!.bsLen)) return true
  }
  return false
}
function isEnclosingQuoteAt(text: string, quotePos: number, openQuote: string, tracker?: QuoteTracker): boolean {
  if (tracker === undefined) return false
  advanceQuoteTracker(text, tracker, quotePos)
  return stackEnclosesQuote(tracker.stack, openQuote)
}
const NESTED_ASSIGNMENT_PREFIX_RE = /[ \t\u00A0]*([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=][ \t\u00A0]*/y
const PURE_STRUCTURAL_GAP_RE = /^\s*[,;:})[\]][\s,;:})[\]]*$/
const JSON_LITERAL_GAP_RE = /^[\s,;:})[\]]*(?:-?\d+(?:\.\d+)?|true|false|null)(?:[\s,;:})[\]]+(?:-?\d+(?:\.\d+)?|true|false|null))*[\s,;:})[\]]*$/
const CLOSING_PUNCT_GAP_RE = /^[,;})[\].!?](?:[\s,;:})[\]]|$)/
const LOWERCASE_PROSE_GAP_RE = /^[ \t\u00A0]*(?:[a-z]+(?:[ \t\u00A0]+[a-z]+)*[([{,;:. \t\u00A0]*|[([{,;:.][([{,;:. \t\u00A0]*)?$/
const TRAILING_ASSIGNMENT_RE = /(^|[\s,;])["']?([A-Za-z][A-Za-z0-9_.-]{0,40})["']?[ \t\u00A0]*[:=][ \t\u00A0]*$/
const PURE_GAP_PREFIX_RE = /^[\s,;:})[\]>.!?/-]*$/
const GLUED_TOKEN_CHAR_RE = /^[A-Za-z0-9._~+/-]/
const GLUED_NEXT_ASSIGNMENT_RE = /([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=][ \t\u00A0]*(?=[^\s,;})[\]])/y
const UNCLOSED_LOWERCASE_PROSE_RE = /^[a-z]+(?:[ \t\u00A0]+[a-z0-9_.-]+)+(?:$|[\s,;.)\]])/
const SENTENCE_PROSE_RE = /^[A-Z][a-z]+[ \t\u00A0]+[a-z]+/
function resolveUnclosedQuotedStart(
  text: string,
  quotePos: number,
  openQuote: string,
  isCookie: boolean,
  tracker?: QuoteTracker,
): number {
  const innerStart = quotePos + openQuote.length
  if (innerStart >= text.length || /[,;})\]]/.test(text[innerStart]!)) return -1
  if (/^[,;:})[\].!?]/.test(text[innerStart]!) && isEnclosingQuoteAt(text, quotePos, openQuote, tracker)) return -1
  const resetOnTab = tracker?.resetOnTab === true
  const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\u00a0' || (!resetOnTab && ch === '\t')
  let uStart = innerStart
  if (isSpace(text[uStart])) {
    const enclosingOpen = isEnclosingQuoteAt(text, quotePos, openQuote, tracker)
    while (isSpace(text[uStart])) uStart += 1
    if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]!)) return -1
    const restSlice = text.slice(uStart, uStart + 48)
    if (startsWithNextHeader(restSlice)) return -1
    if (enclosingOpen && !isCookie) {
      const outerKeyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(restSlice)
      if (
        outerKeyMatch !== null
        && (OUTER_META_KEYS.has(outerKeyMatch[1]!.toLowerCase()) || isSensitiveCredentialKey(outerKeyMatch[1]!, 'keyValue'))
      ) {
        return -1
      }
      if (UNCLOSED_LOWERCASE_PROSE_RE.test(restSlice) || SENTENCE_PROSE_RE.test(restSlice)) return -1
    }
  }
  return uStart
}
function scanArbitraryEscapedQuoteEnd(
  text: string,
  quotePos: number,
  bs: number,
  quoteChar: '"' | "'",
  isCookie: boolean,
  tracker?: QuoteTracker,
  queryDelim?: 'raw' | 'encoded',
): { valueEnd: number; closeEnd: number; quoted: boolean; partial: boolean; replaceStart: number } | undefined {
  const innerStart = quotePos + bs + 1
  if (innerStart >= text.length || /[,;})\]]/.test(text[innerStart]!)) return undefined
  const resetOnTab = tracker?.resetOnTab === true
  const cacheKey = `${bs}:${quoteChar}${queryDelim !== undefined ? `:${queryDelim}` : ''}`
  const cached = tracker?.unclosedQuotes.get(cacheKey)
  const skipScan = cached !== undefined && innerStart >= cached.start && innerStart < cached.end
  let matchedEnd: { valueEnd: number; closeEnd: number } | undefined
  if (!skipScan) {
    let j = innerStart
    let stopPos = text.length
    while (j < text.length) {
      const ch = text[j]!
      if (ch === '\r' || ch === '\n' || (resetOnTab && ch === '\t')) {
        stopPos = j
        break
      }
      if (queryDelim !== undefined) {
        if (ch === '&' || ch === '#') {
          stopPos = j
          break
        }
        if (queryDelim === 'encoded' && ch === '%') {
          const hex = hexPairAt(text, j + 1)
          if (hex === '26' || hex === '23') {
            stopPos = j
            break
          }
        }
      }
      if (ch === quoteChar) {
        stopPos = j
        break
      }
      if (ch === '\\') {
        let run = 1
        while (j + run < text.length && text[j + run] === '\\') run += 1
        if (text[j + run] === quoteChar) {
          if (run === bs) {
            matchedEnd = { valueEnd: j, closeEnd: j + run + 1 }
            break
          }
          if (run < bs) {
            stopPos = j
            break
          }
          j += run + 1
          continue
        }
        j += run
        continue
      }
      j += 1
    }
    if (matchedEnd === undefined && tracker !== undefined && stopPos > innerStart) {
      const start = cached !== undefined && cached.end === stopPos ? Math.min(cached.start, innerStart) : innerStart
      tracker.unclosedQuotes.set(cacheKey, { start, end: stopPos })
    }
  }
  if (matchedEnd !== undefined) {
    const matchedInner = text.slice(innerStart, matchedEnd.valueEnd)
    if (
      isQuotedJsonKey(text, innerStart, matchedEnd)
      && (
        isSensitiveCredentialKey(matchedInner, 'keyValue')
        || (
          OUTER_META_KEYS.has(matchedInner.toLowerCase())
          && text.slice(matchedEnd.closeEnd, matchedEnd.closeEnd + 16).trimStart().startsWith(':')
        )
      )
    ) {
      return { valueEnd: quotePos, closeEnd: quotePos, quoted: false, partial: false, replaceStart: quotePos }
    }
    return { valueEnd: matchedEnd.valueEnd, closeEnd: matchedEnd.closeEnd, quoted: true, partial: false, replaceStart: innerStart }
  }
  let enclosingOpen = false
  if (tracker !== undefined) {
    advanceQuoteTracker(text, tracker, quotePos)
    for (let k = tracker.stack.length - 1; k >= 0; k -= 1) {
      if (tracker.stack[k]!.quote === quoteChar && closesQuoteDepth(bs, tracker.stack[k]!.bsLen)) {
        enclosingOpen = true
        break
      }
    }
  }
  if (enclosingOpen && /^[,;:})[\].!?]/.test(text[innerStart]!)) return undefined
  const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\u00a0' || (!resetOnTab && ch === '\t')
  let uStart = innerStart
  if (isSpace(text[uStart])) {
    while (isSpace(text[uStart])) uStart += 1
    if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]!)) return undefined
    const restSlice = text.slice(uStart, uStart + 48)
    if (startsWithNextHeader(restSlice)) return undefined
    if (enclosingOpen && !isCookie) {
      const outerKeyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(restSlice)
      if (
        outerKeyMatch !== null
        && (OUTER_META_KEYS.has(outerKeyMatch[1]!.toLowerCase()) || isSensitiveCredentialKey(outerKeyMatch[1]!, 'keyValue'))
      ) {
        return undefined
      }
      if (UNCLOSED_LOWERCASE_PROSE_RE.test(restSlice) || SENTENCE_PROSE_RE.test(restSlice)) return undefined
    }
  }
  const valueEnd = queryDelim === 'encoded'
    ? scanEncodedQueryValueEnd(text, uStart)
    : queryDelim === 'raw'
      ? scanQueryValueEnd(text, uStart)
      : scanUnquotedKeyValueEnd(text, uStart, isCookie, tracker)
  if (valueEnd <= uStart) return undefined
  if (queryDelim !== undefined && enclosingOpen && uStart > innerStart) {
    const chAtEnd = text[valueEnd]
    const hexAtEnd = chAtEnd === '%' ? hexPairAt(text, valueEnd + 1) : undefined
    const stoppedAtQueryDelim = chAtEnd === '&' || chAtEnd === '#' || (queryDelim === 'encoded' && (hexAtEnd === '26' || hexAtEnd === '23'))
    if (!stoppedAtQueryDelim) return undefined
  }
  return { valueEnd, closeEnd: valueEnd, quoted: false, partial: false, replaceStart: innerStart }
}
const GENERIC_HEADER_LINE_RE = /^[A-Za-z][A-Za-z0-9-]{1,30}:(?:[ \t\u00A0]|$)/
const URL_SCHEME_START_RE = /^[a-z][a-z0-9+.-]{1,15}:\/\//i
const STACK_FRAME_LINE_RE = /^at[ \t]+(?:async[ \t]+)?(?:[^\s(]+[ \t]+\(|[^\s:]+:\d+|\(<anonymous>\)|<anonymous>)/
const OUTER_META_KEYS = new Set([
  'detail', 'status', 'code', 'error', 'reason', 'msg', 'message', 'ok', 'retry', 'attempt', 'level', 'host',
])
function isAuthListLineStop(text: string, pos: number): boolean {
  if (pos >= text.length) return true
  const slice = text.slice(pos, pos + 48)
  if (startsWithNextHeader(slice) || GENERIC_HEADER_LINE_RE.test(slice) || URL_SCHEME_START_RE.test(slice) || STACK_FRAME_LINE_RE.test(slice)) {
    return true
  }
  const openQuote = readQuoteDelimiter(text, pos)
  if (openQuote !== '') {
    const innerStart = pos + openQuote.length
    const keyEnd = scanQuotedEnd(text, innerStart, openQuote, undefined, false)
    if (keyEnd !== undefined && isQuotedJsonKey(text, innerStart, keyEnd)) {
      let p = keyEnd.closeEnd
      while (isHorizontalSpace(text[p])) p += 1
      if (text[p] === ':') return true
    }
  }
  return false
}
function isNonContinuationLineStart(text: string, pos: number): boolean {
  if (pos >= text.length) return true
  const slice = text.slice(pos, pos + 48)
  if (startsWithNextHeader(slice) || GENERIC_HEADER_LINE_RE.test(slice) || URL_SCHEME_START_RE.test(slice) || STACK_FRAME_LINE_RE.test(slice)) {
    return true
  }
  const keyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(slice)
  if (keyMatch !== null && (OUTER_META_KEYS.has(keyMatch[1]!.toLowerCase()) || isSensitiveCredentialKey(keyMatch[1]!, 'keyValue'))) {
    return true
  }
  const openQuote = readQuoteDelimiter(text, pos)
  if (openQuote !== '') {
    const innerStart = pos + openQuote.length
    const keyEnd = scanQuotedEnd(text, innerStart, openQuote, undefined, false)
    if (keyEnd !== undefined && isQuotedJsonKey(text, innerStart, keyEnd)) return true
  }
  return false
}
function skipAuthListSpaces(text: string, pos: number, resetOnTab = false): number {
  let next = pos
  while (next < text.length) {
    const ch = text[next]
    if (ch === ' ' || ch === '\u00a0') {
      next += 1
      continue
    }
    if (ch === '\t') {
      if (!resetOnTab) {
        next += 1
        continue
      }
      let afterBreak = next
      while (isHorizontalSpace(text[afterBreak])) afterBreak += 1
      return !isAuthListLineStop(text, afterBreak) ? afterBreak : next
    }
    break
  }
  return next
}
function scanNestedQuotedEnd(
  text: string,
  valueStart: number,
  openQuote: string,
): { valueEnd: number; closeEnd: number } | { stopPos: number; crossedLineBreak: boolean } {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  let j = valueStart
  let crossedLineBreak = false
  let firstLineHasToken = false
  let firstLineHasSpace = false
  let proseAfterBlankFirstLine = false
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\r' || ch === '\n') return { stopPos: j, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak }
    if (ch === '\t') {
      if (isNonContinuationLineStart(text, j + 1)) return { stopPos: j, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak }
      if (!firstLineHasToken) {
        const nextSlice = text.slice(j + 1, j + 65)
        if (UNCLOSED_LOWERCASE_PROSE_RE.test(nextSlice) || SENTENCE_PROSE_RE.test(nextSlice)) {
          proseAfterBlankFirstLine = true
        }
      }
      crossedLineBreak = true
      j += 1
      continue
    }
    if (!crossedLineBreak) {
      if (isHorizontalSpace(ch)) {
        if (firstLineHasToken) firstLineHasSpace = true
      } else {
        firstLineHasToken = true
      }
    }
    if (ch === '\\') {
      let bs = 1
      while (j + bs < text.length && text[j + bs] === '\\') bs += 1
      const quotePos = j + bs
      if (text[quotePos] !== quoteChar) {
        j = quotePos
        continue
      }
      if (closesQuoteDepth(bs, bsLen)) return { valueEnd: quotePos - bsLen, closeEnd: quotePos + 1 }
      if (isInnerEscapedQuoteDepth(bs, bsLen)) {
        j = quotePos + 1
        continue
      }
      return { stopPos: j, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak }
    }
    if (ch === quoteChar) {
      if (bsLen === 0) return { valueEnd: j, closeEnd: j + 1 }
      return { stopPos: j, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak }
    }
    j += 1
  }
  return { stopPos: text.length, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak && !firstLineHasSpace }
}
function scanQuotedEndMemo(
  text: string,
  innerStart: number,
  openQuote: string,
  tracker?: QuoteTracker,
): { valueEnd: number; closeEnd: number } | undefined {
  const cached = tracker?.unclosedQuotes.get(openQuote)
  if (cached !== undefined && innerStart >= cached.start && innerStart < cached.end && text[innerStart - 1] !== '\\') {
    return undefined
  }
  const result = scanNestedQuotedEnd(text, innerStart, openQuote)
  if ('valueEnd' in result) return result
  if (tracker !== undefined && result.stopPos > innerStart) {
    const sameStop = cached !== undefined && cached.end === result.stopPos
    const start = sameStop ? Math.min(cached.start, innerStart) : innerStart
    const lineBreakStart = result.crossedLineBreak
      ? innerStart
      : (sameStop ? (cached.lineBreakStart ?? -1) : -1)
    tracker.unclosedQuotes.set(openQuote, { start, end: result.stopPos, lineBreakStart })
  }
  return undefined
}
function isQuotedJsonKey(text: string, innerStart: number, quotedEnd: { valueEnd: number; closeEnd: number }): boolean {
  const inner = text.slice(innerStart, quotedEnd.valueEnd)
  if (inner === '' || inner.length > 64 || !/^[A-Za-z_$][A-Za-z0-9_.-]*$/.test(inner)) return false
  let p = quotedEnd.closeEnd
  while (isHorizontalSpace(text[p])) p += 1
  if (text[p] !== ':' && text[p] !== '=') return false
  p += 1
  while (isHorizontalSpace(text[p])) p += 1
  const next = text[p]
  return next !== undefined && (
    readAnyQuoteDelimiter(text, p) !== ''
    || next === '{'
    || next === '['
    || /^(?:-?\d|true\b|false\b|null\b)/.test(text.slice(p, p + 8))
    || (isSensitiveCredentialKey(inner, 'keyValue') && !/[\s,;})\]]/.test(next))
  )
}
function quoteOpensJsonKey(text: string, quoteStart: number, openQuote: string, tracker?: QuoteTracker): boolean {
  const innerStart = quoteStart + openQuote.length
  const keyEnd = scanQuotedEndMemo(text, innerStart, openQuote, tracker)
  return keyEnd !== undefined && isQuotedJsonKey(text, innerStart, keyEnd)
}
function nextOpenedString(
  text: string,
  quotedEnd: { valueEnd: number; closeEnd: number },
  openQuote: string,
  tracker?: QuoteTracker,
): string | undefined {
  const nextChar = text[quotedEnd.closeEnd]
  if (nextChar === undefined || /[\s,;:})[\]]/.test(nextChar) || text.startsWith(openQuote, quotedEnd.closeEnd)) return undefined
  const nextEnd = scanQuotedEndMemo(text, quotedEnd.closeEnd, openQuote, tracker)
  if (nextEnd === undefined || nextEnd.valueEnd <= quotedEnd.closeEnd) return undefined
  return text.slice(quotedEnd.closeEnd, nextEnd.valueEnd)
}
function isJsonLiteralGap(inner: string, openQuote: string): boolean {
  if (!/^\s*[,;:})[\]]/.test(inner)) return false
  const stripped = openQuote.length === 1
    ? inner.replace(/(?:^|[\s,;:})[\]])(?:[rbuf]|rb|br|rf|fr)$/i, m => m.length > 1 && /[\s,;:})[\]]/.test(m[0]!) ? m[0]! : '')
    : inner
  return stripped !== '' && JSON_LITERAL_GAP_RE.test(stripped)
}
function extendGluedQuotedAssignment(
  text: string,
  startPos: number,
  tracker?: QuoteTracker,
  isCookie = false,
  consumePlainChars = false,
): number {
  const scanGluedValueEnd = (valStart: number): number => {
    const gluedQuote = readQuoteDelimiter(text, valStart)
    if (gluedQuote !== '') return scanNestedQuotedValueAt(text, valStart, tracker, isCookie, false)
    let gluedEnd = scanUnquotedKeyValueEnd(text, valStart, isCookie, tracker)
    if (gluedEnd > valStart && text[gluedEnd - 1] === '=' && readQuoteDelimiter(text, gluedEnd) !== '') {
      const nestedAfterEq = scanNestedQuotedValueAt(text, gluedEnd, tracker, isCookie, false)
      if (nestedAfterEq > gluedEnd) gluedEnd = nestedAfterEq
    }
    return gluedEnd
  }
  let endPos = startPos
  while (endPos < text.length && GLUED_TOKEN_CHAR_RE.test(text[endPos]!)) {
    const ch = text[endPos]!
    if (/[A-Za-z0-9_]/.test(ch)) {
      const gluedQuoted = matchQuotedKeyPrefixAt(text, endPos + 1, true)
      if (gluedQuoted !== undefined) {
        const gluedValStart = gluedQuoted.valStart
        const gluedEnd = scanGluedValueEnd(gluedValStart)
        if (gluedEnd > gluedValStart) {
          endPos = gluedEnd
          continue
        }
        break
      }
    }
    if (/[._~+/-]/.test(ch)) {
      const gluedQuoted = matchQuotedKeyPrefixAt(text, endPos + 1, true)
      if (gluedQuoted !== undefined) {
        const qKeyLower = gluedQuoted.key.toLowerCase()
        if (ch === '_' || (!OUTER_META_KEYS.has(qKeyLower) && !isSensitiveCredentialKey(gluedQuoted.key, 'keyValue'))) {
          const gluedEnd = scanGluedValueEnd(gluedQuoted.valStart)
          if (gluedEnd > gluedQuoted.valStart) {
            endPos = gluedEnd
            continue
          }
        }
        break
      }
      GLUED_NEXT_ASSIGNMENT_RE.lastIndex = endPos + 1
      const gluedAssign = GLUED_NEXT_ASSIGNMENT_RE.exec(text)
      if (gluedAssign !== null) {
        const key = gluedAssign[1]!
        const keyLower = key.toLowerCase()
        const blockedByHyphen = ch === '-' && endPos > 0 && /[A-Za-z0-9_]/.test(text[endPos - 1]!)
        const notKeyValueMatched = !OUTER_META_KEYS.has(keyLower) && !isSensitiveCredentialKey(key, 'keyValue')
        if (ch === '_' || blockedByHyphen || notKeyValueMatched) {
          const gluedValStart = endPos + 1 + gluedAssign[0].length
          const gluedEnd = scanGluedValueEnd(gluedValStart)
          if (gluedEnd > gluedValStart) {
            endPos = gluedEnd
            continue
          }
        }
        break
      }
    }
    if (!consumePlainChars && startPos === endPos) break
    endPos += 1
  }
  return endPos
}
function scanNestedQuotedValueAt(
  text: string,
  quotePos: number,
  tracker?: QuoteTracker,
  isCookie = false,
  allowGlued = true,
): number {
  const openQuote = readQuoteDelimiter(text, quotePos)
  if (openQuote === '') return -1
  const innerStart = quotePos + openQuote.length
  const enclosingOpen = isEnclosingQuoteAt(text, quotePos, openQuote, tracker)
  const quotedEnd = scanQuotedEndMemo(text, innerStart, openQuote, tracker)
  if (quotedEnd !== undefined) {
    const inner = text.slice(innerStart, quotedEnd.valueEnd)
    if (
      (isHorizontalSpace(text[quotePos - 1]) || enclosingOpen || text[quotePos - 1] === ':')
      && isSensitiveCredentialKey(inner, 'keyValue')
      && isQuotedJsonKey(text, innerStart, quotedEnd)
    ) {
      return -1
    }
    const opensKey = quoteOpensJsonKey(text, quotedEnd.valueEnd, openQuote, tracker)
    const nextStr = nextOpenedString(text, quotedEnd, openQuote, tracker)
    const opensStr = nextStr !== undefined
    const hasOuterEvidence = enclosingOpen || opensKey || opensStr
    const nextAfterClose = text[quotedEnd.closeEnd]
    const adjacentCloseQuote = text.startsWith(openQuote, quotedEnd.closeEnd)
    const isRealProseNextString = nextStr !== undefined
      && (nextStr.length >= 3 || /[:=/\s]/.test(nextStr))
      && !/,\s*[A-Za-z][A-Za-z0-9_.-]{0,40}\s*[:=]/.test(nextStr)
    if (
      inner !== ''
      && hasOuterEvidence
      && PURE_STRUCTURAL_GAP_RE.test(inner)
      && (enclosingOpen || opensKey || /[,;})[\]]/.test(inner))
    ) {
      return -1
    }
    const jsonLiteralGap = isJsonLiteralGap(inner, openQuote)
    const isClosingPunct = inner !== '' && !adjacentCloseQuote && (CLOSING_PUNCT_GAP_RE.test(inner) || jsonLiteralGap)
    if (isClosingPunct && hasOuterEvidence) {
      if (
        opensKey || jsonLiteralGap
        || (/[{}]/.test(inner) && (opensStr || /[\s{]$/.test(inner)))
        || ((enclosingOpen || opensStr) && (isRealProseNextString || (opensStr && /\s$/.test(inner) && (inner[0] !== '.' || /^\.\s/.test(inner)))))
      ) {
        return -1
      }
    }
    if (inner !== '' && isHorizontalSpace(inner[0])) {
      if (opensKey && (LOWERCASE_PROSE_GAP_RE.test(inner) || jsonLiteralGap)) return -1
      if (
        enclosingOpen
        && LOWERCASE_PROSE_GAP_RE.test(inner)
        && /[([{\s]$/.test(inner)
        && (isRealProseNextString || (/\s$/.test(inner) && startsWithNextHeader(text.slice(quotedEnd.closeEnd, quotedEnd.closeEnd + 48))))
      ) {
        return -1
      }
    }
    if (opensKey) {
      let trimEnd = inner.length
      while (trimEnd > 0 && /[\s,;:{[(]/.test(inner[trimEnd - 1]!)) trimEnd -= 1
      return trimEnd > 0 ? innerStart + trimEnd : -1
    }
    if (isCookie && isHorizontalSpace(nextAfterClose) && TRAILING_ASSIGNMENT_RE.test(inner)) {
      const nextCookieQuote = scanQuotedEndMemo(text, quotedEnd.closeEnd, openQuote, tracker)
      if (nextCookieQuote !== undefined && !quoteOpensJsonKey(text, nextCookieQuote.valueEnd, openQuote, tracker)) {
        return nextCookieQuote.closeEnd
      }
      let uStart = quotedEnd.closeEnd
      while (isHorizontalSpace(text[uStart])) uStart += 1
      if (uStart < text.length && !/[,;})\]]/.test(text[uStart]!)) {
        const cookieRest = scanUnquotedKeyValueEnd(text, uStart, true)
        if (cookieRest > uStart) return cookieRest
      }
    }
    const opensValue = nextAfterClose !== undefined && !/[\s,;})[\]]/.test(nextAfterClose) && !adjacentCloseQuote
    const innerPairEnd = opensValue ? scanQuotedEndMemo(text, quotedEnd.closeEnd, openQuote, tracker) : undefined
    const innerPairText = innerPairEnd !== undefined ? text.slice(quotedEnd.closeEnd, innerPairEnd.valueEnd) : ''
    const innerPairValid = innerPairEnd !== undefined
      && !quoteOpensJsonKey(text, innerPairEnd.valueEnd, openQuote, tracker)
      && !TRAILING_ASSIGNMENT_RE.test(innerPairText)
    const rawTrailingMatch = nextAfterClose !== undefined && !adjacentCloseQuote ? TRAILING_ASSIGNMENT_RE.exec(inner) : null
    const hasOuterCloseAfterInner = innerPairValid
      && text.startsWith(openQuote, innerPairEnd.closeEnd)
      && (rawTrailingMatch !== null || !/\s/.test(innerPairText))
    const trailingMatch = rawTrailingMatch !== null && (
      opensValue
      || (
        rawTrailingMatch[1]! !== ''
        && isSensitiveCredentialKey(rawTrailingMatch[2]!, 'keyValue')
        && !PURE_GAP_PREFIX_RE.test(inner.slice(0, rawTrailingMatch.index))
      )
    )
      ? rawTrailingMatch
      : null
    if (trailingMatch !== null) {
      const isSensitive = isSensitiveCredentialKey(trailingMatch[2]!, 'keyValue')
      const isMeta = OUTER_META_KEYS.has(trailingMatch[2]!.toLowerCase())
      const isLineBreakTrailing = trailingMatch[1] === '\n' || trailingMatch[1] === '\r' || (tracker?.resetOnTab === true && trailingMatch[1] === '\t')
      const beforeTrailing = inner.slice(0, trailingMatch.index)
      const isPureGap = PURE_GAP_PREFIX_RE.test(beforeTrailing)
      if (opensValue && isHorizontalSpace(inner[0]) && beforeTrailing === '' && !hasOuterCloseAfterInner) return -1
      if (isSensitive || isLineBreakTrailing || (enclosingOpen && trailingMatch[1]! !== '' && isPureGap && !hasOuterCloseAfterInner) || (isMeta && trailingMatch[1]! !== '' && !hasOuterCloseAfterInner)) {
        if (isPureGap) return -1
        let trimEnd = beforeTrailing.length
        while (trimEnd > 0 && (isHorizontalSpace(beforeTrailing[trimEnd - 1]) || beforeTrailing[trimEnd - 1] === ',' || beforeTrailing[trimEnd - 1] === ';')) {
          trimEnd -= 1
        }
        return innerStart + trimEnd
      }
    }
    let endPos = quotedEnd.closeEnd
    if (hasOuterCloseAfterInner) {
      endPos = enclosingOpen ? innerPairEnd.closeEnd : innerPairEnd.closeEnd + openQuote.length
    } else if (!enclosingOpen && opensValue && trailingMatch !== null && innerPairValid) {
      endPos = innerPairEnd.closeEnd
    }
    if (allowGlued) {
      endPos = extendGluedQuotedAssignment(text, endPos, tracker, isCookie, true)
    }
    return endPos
  }
  if (innerStart >= text.length || /[,;})\]]/.test(text[innerStart]!)) return -1
  if (enclosingOpen && /^[,;:})[\].!?]/.test(text[innerStart]!)) return -1
  const resetOnTab = tracker?.resetOnTab === true
  const isSpace = (ch: string | undefined): boolean => ch === ' ' || ch === '\u00a0' || (!resetOnTab && ch === '\t')
  let uStart = innerStart
  if (isSpace(text[uStart])) {
    while (isSpace(text[uStart])) uStart += 1
    if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]!)) return -1
    const restSlice = text.slice(uStart, uStart + 48)
    if (startsWithNextHeader(restSlice)) return -1
    if (enclosingOpen && !isCookie) {
      const outerKeyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(restSlice)
      if (
        outerKeyMatch !== null
        && (OUTER_META_KEYS.has(outerKeyMatch[1]!.toLowerCase()) || isSensitiveCredentialKey(outerKeyMatch[1]!, 'keyValue'))
      ) {
        return -1
      }
      if (UNCLOSED_LOWERCASE_PROSE_RE.test(restSlice)) return -1
    }
  }
  const unquotedEnd = scanUnquotedKeyValueEnd(text, uStart, isCookie)
  const unclosedEntry = tracker?.unclosedQuotes.get(openQuote)
  if (
    !enclosingOpen
    && unclosedEntry !== undefined
    && unclosedEntry.lineBreakStart === innerStart
    && unclosedEntry.end > unquotedEnd
    && (text[unquotedEnd] === '\r' || text[unquotedEnd] === '\n' || text[unquotedEnd] === '\t')
  ) {
    return unclosedEntry.end
  }
  return unquotedEnd > uStart ? unquotedEnd : -1
}
function scanNestedQuotedAssignmentEnd(text: string, start: number, tracker?: QuoteTracker, isCookie = false): number {
  NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = start
  const prefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
  if (prefix === null) return -1
  const quotePos = start + prefix[0].length
  if (tracker?.resetOnTab === true && prefix[0].includes('\t') && isNonContinuationLineStart(text, quotePos)) return -1
  return scanNestedQuotedValueAt(text, quotePos, tracker, isCookie)
}
const BEARER_PREFIX_RE = /(?:\b|(?<=%(?:3[DdFfBbAa]|2[02678CcFf]|5[Bb]|7[Bb]|0[9AaDd])))(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+/gi
const BEARER_BOUNDARY_RE = /(?:\b|(?<=%(?:3[DdFfBbAa]|2[02678CcFf]|5[Bb]|7[Bb]|0[9AaDd])))(?:bearer|basic)\b/i
const BEARER_UNQUOTED_PARAM_RE = /([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*(?:=|%3[Dd])[ \t\u00A0]*/y
const BEARER_UNQUOTED_FIRST_PARAM_RE = /([A-Za-z][A-Za-z0-9_.-]{0,40})(?:[ \t\u00A0]*=[ \t\u00A0]*|%3[Dd])/y
function isLikelyBase64Padded(key: string): boolean {
  if (key.length < 7 || (key.length + 1) % 4 !== 0 || !/^[A-Za-z0-9]+$/.test(key)) return false
  if (!/[A-Z]/.test(key) || !/[a-z]/.test(key)) return false
  return /[0-9]/.test(key) || (key.match(/[A-Z]/g)?.length ?? 0) >= 3
}
function isValidSpacedParamVal(text: string, valPos: number): boolean {
  if (valPos >= text.length) return false
  const ch = text[valPos]
  if (ch === '\r' || ch === '\n' || ch === '\t' || ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || ch === '}') return false
  const vSlice = text.slice(valPos, valPos + 48)
  if (startsWithNextHeader(vSlice) || GENERIC_HEADER_LINE_RE.test(vSlice) || vSlice.startsWith('[hidden]')) return false
  if (/^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/.test(vSlice)) return false
  const q = readQuoteDelimiter(text, valPos)
  if (q !== '') {
    const qEnd = scanQuotedEnd(text, valPos + q.length, q, undefined, false)
    if (qEnd !== undefined && isQuotedJsonKey(text, valPos + q.length, qEnd)) return false
  }
  return true
}
const ENCODED_NESTED_ASSIGNMENT_RE = /(?:%(?:22|27)([A-Za-z][A-Za-z0-9_.-]{0,40})%(?:22|27)|([A-Za-z][A-Za-z0-9_.-]{0,40}))(?:[ \t\u00A0+]|%20|%09)*(?:=|%3[Dd])(?:[ \t\u00A0+]|%20|%09)*%(?:22|27)/y
const AUTH_HEADER_PREFIX_RE = /(?:^|[^A-Za-z0-9_-])(?:proxy-)?authorization[ \t\u00A0]*:[ \t\u00A0]*$/i
const AUTH_QUERY_PREFIX_RE = /(?:[?&#]|&amp;|%(?:3[Ff]|2[63]))(?:proxy[_-]?)?authorization(?:[ \t\u00A0+]|%20|%09)*(?:=|%3[Dd])(?:[ \t\u00A0+]|%20|%09)*$/i
function scanEncodedBearerParam(text: string, pos: number): { end: number; key: string } | undefined {
  ENCODED_NESTED_ASSIGNMENT_RE.lastIndex = pos
  const encPrefix = ENCODED_NESTED_ASSIGNMENT_RE.exec(text)
  if (encPrefix === null) return undefined
  const nextCh = text[pos + encPrefix[0].length]
  const nextHex = nextCh === '%' ? hexPairAt(text, pos + encPrefix[0].length + 1) : undefined
  if (
    nextCh === undefined || /[,;})\]]/.test(nextCh)
    || nextHex === '2c' || nextHex === '3b' || nextHex === '7d' || nextHex === '29' || nextHex === '5d'
    || nextHex === '26' || nextHex === '23' || nextHex === '0a' || nextHex === '0d'
  ) {
    return undefined
  }
  const paramEnd = scanSingleQueryAuthParam(text, pos, true)
  return paramEnd > pos ? { end: paramEnd, key: (encPrefix[1] ?? encPrefix[2])! } : undefined
}
function redactBearerNestedAssignments(text: string, resetOnTab = false): string {
  BEARER_PREFIX_RE.lastIndex = 0
  const tracker = createQuoteTracker(resetOnTab)
  const failedMetaPositions = new Set<number>()
  let out = ''
  let copied = 0
  for (let match = BEARER_PREFIX_RE.exec(text); match !== null; match = BEARER_PREFIX_RE.exec(text)) {
    const start = match.index + match[0].length
    if (failedMetaPositions.has(start)) continue
    if (resetOnTab && match[0].includes('\t') && isNonContinuationLineStart(text, start)) continue
    const isEncodedSep = /%20/i.test(match[0])
    const isQuerySep = isEncodedSep || match[0].includes('+')
    let firstEnd = -1
    let firstKey = ''
    let lookaheadTracker: QuoteTracker | undefined
    NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = start
    const firstPrefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
    if (firstPrefix !== null && readQuoteDelimiter(text, start + firstPrefix[0].length) !== '') {
      if (OUTER_META_KEYS.has(firstPrefix[1]!.toLowerCase())) {
        advanceQuoteTracker(text, tracker, start)
        lookaheadTracker = {
          pos: tracker.pos,
          stack: tracker.stack.slice(),
          resetOnTab: tracker.resetOnTab,
          unclosedQuotes: new Map(tracker.unclosedQuotes),
          cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges),
        }
      }
      const cand = scanNestedQuotedValueAt(text, start + firstPrefix[0].length, lookaheadTracker ?? tracker)
      if (cand > start) {
        firstEnd = cand
        firstKey = firstPrefix[1]!
      }
    }
    if (firstEnd <= start) {
      const quotedFirst = matchQuotedKeyPrefixAt(text, start, false)
      if (quotedFirst !== undefined) {
        const valStart = quotedFirst.valStart
        if (OUTER_META_KEYS.has(quotedFirst.key.toLowerCase())) {
          advanceQuoteTracker(text, tracker, start)
          lookaheadTracker = {
            pos: tracker.pos,
            stack: tracker.stack.slice(),
            resetOnTab: tracker.resetOnTab,
            unclosedQuotes: new Map(tracker.unclosedQuotes),
            cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges),
          }
        }
        const cand = readQuoteDelimiter(text, valStart) !== ''
          ? scanNestedQuotedValueAt(text, valStart, lookaheadTracker ?? tracker)
          : scanUnquotedKeyValueEnd(text, valStart, false)
        if (cand > valStart) {
          firstEnd = cand
          firstKey = quotedFirst.key
        }
      }
    }
    let isEncodedParam = false
    let firstRequiresFollowup = false
    if (firstEnd <= start && (isQuerySep || text.slice(start, start + 64).includes('%'))) {
      const encodedFirst = scanEncodedBearerParam(text, start)
      if (encodedFirst !== undefined) {
        firstEnd = encodedFirst.end
        firstKey = encodedFirst.key
        isEncodedParam = true
      }
    }
    if (firstEnd <= start) {
      BEARER_UNQUOTED_FIRST_PARAM_RE.lastIndex = start
      const unqFirst = BEARER_UNQUOTED_FIRST_PARAM_RE.exec(text)
      if (unqFirst !== null && (unqFirst[0].includes('=') || isEncodedSep)) {
        const valStart = start + unqFirst[0].length
        const valCh = text[valStart]
        const eqIdx = unqFirst[0].indexOf('=')
        const rightOnlySpaced = eqIdx !== -1 && eqIdx === unqFirst[1]!.length && eqIdx + 1 < unqFirst[0].length
        const allowedRightSpaced = !rightOnlySpaced || (!isLikelyBase64Padded(unqFirst[1]!) && isValidSpacedParamVal(text, valStart))
        if (
          allowedRightSpaced
          && valCh !== undefined && valCh !== '=' && valCh !== ';' && valCh !== ')' && valCh !== ']' && valCh !== '&' && valCh !== '#'
          && !KEY_VALUE_BREAK.test(valCh) && !startsWithNextHeader(text.slice(valStart, valStart + 48))
        ) {
          const rawEnd = scanUnquotedKeyValueEnd(text, valStart, false)
          const cand = isQuerySep ? Math.min(rawEnd, scanQueryAuthParamValueEnd(text, valStart, isEncodedSep)) : rawEnd
          if (cand > valStart) {
            firstEnd = cand
            firstKey = unqFirst[1]!
            firstRequiresFollowup = true
          }
        }
      }
    }
    if (firstEnd <= start) continue
    const firstIsMeta = OUTER_META_KEYS.has(firstKey.toLowerCase())
    let end = (firstIsMeta || firstRequiresFollowup) ? start : firstEnd
    const useQuerySpaces = isQuerySep || isEncodedParam
    let cursor = firstEnd
    let metaBearerResume = -1
    const pendingMetaPositions: number[] = (firstIsMeta || firstRequiresFollowup) ? [start] : []
    while (cursor < text.length) {
      let next = useQuerySpaces ? skipQueryAuthSpaces(text, cursor, resetOnTab) : cursor
      if (!useQuerySpaces) {
        while (text[next] === ' ' || text[next] === '\u00a0' || (!resetOnTab && text[next] === '\t')) next += 1
      }
      if (text[next] === ',') {
        const commaStart = next + 1
        if (useQuerySpaces) {
          next = skipQueryAuthSpaces(text, commaStart, resetOnTab, true)
          const sep = text.slice(commaStart, next)
          if ((/[\r\n]|%0[AaDd]/i.test(sep) || (resetOnTab && sep.includes('\t'))) && isAuthListLineStop(text, next)) break
        } else {
          next = skipAuthListSpaces(text, commaStart, resetOnTab)
        }
      } else if (useQuerySpaces && text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
        const commaStart = next + 3
        next = skipQueryAuthSpaces(text, commaStart, resetOnTab, true)
        const sep = text.slice(commaStart, next)
        if ((/[\r\n]|%0[AaDd]/i.test(sep) || (resetOnTab && sep.includes('\t'))) && isAuthListLineStop(text, next)) break
      } else if (useQuerySpaces) {
        const encBreak = skipEncodedAuthBreak(text, cursor, resetOnTab)
        if (encBreak <= cursor) break
        next = encBreak
      } else if (resetOnTab && text[next] === '\t') {
        const folded = skipAuthListSpaces(text, next, true)
        if (folded === next) break
        if (text[folded] === ',') {
          next = skipAuthListSpaces(text, folded + 1, true)
        } else if (pendingMetaPositions.length > 0) {
          next = folded
        } else {
          break
        }
      } else {
        break
      }
      if (failedMetaPositions.has(next)) {
        if (metaBearerResume === -1) metaBearerResume = cursor
        break
      }
      const activeTracker = lookaheadTracker ?? tracker
      let nextEnd = -1
      let paramKey = ''
      NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = next
      const quotedPrefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
      if (quotedPrefix !== null && readQuoteDelimiter(text, next + quotedPrefix[0].length) !== '') {
        if (lookaheadTracker === undefined && OUTER_META_KEYS.has(quotedPrefix[1]!.toLowerCase())) {
          advanceQuoteTracker(text, tracker, cursor)
          lookaheadTracker = {
            pos: tracker.pos,
            stack: tracker.stack.slice(),
            resetOnTab: tracker.resetOnTab,
            unclosedQuotes: new Map(tracker.unclosedQuotes),
            cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges),
          }
        }
        const candidateEnd = scanNestedQuotedValueAt(text, next + quotedPrefix[0].length, lookaheadTracker ?? activeTracker)
        if (candidateEnd > next) {
          nextEnd = candidateEnd
          paramKey = quotedPrefix[1]!
        }
      }
      if (nextEnd <= next) {
        const quotedKeyPrefix = matchQuotedKeyPrefixAt(text, next, false)
        if (quotedKeyPrefix !== undefined) {
          const valStart = quotedKeyPrefix.valStart
          const candidateEnd = readQuoteDelimiter(text, valStart) !== ''
            ? scanNestedQuotedValueAt(text, valStart, lookaheadTracker ?? activeTracker)
            : scanUnquotedKeyValueEnd(text, valStart, false)
          if (candidateEnd > valStart) {
            nextEnd = candidateEnd
            paramKey = quotedKeyPrefix.key
          }
        }
      }
      if (nextEnd <= next && (useQuerySpaces || text.slice(next, next + 64).includes('%'))) {
        const encNext = scanEncodedBearerParam(text, next)
        if (encNext !== undefined) {
          nextEnd = encNext.end
          paramKey = encNext.key
          isEncodedParam = true
        }
      }
      if (nextEnd <= next) {
        BEARER_UNQUOTED_PARAM_RE.lastIndex = next
        const unqPrefix = BEARER_UNQUOTED_PARAM_RE.exec(text)
        if (unqPrefix !== null && (unqPrefix[0].includes('=') || isEncodedParam || isEncodedSep)) {
          let valStart = next + unqPrefix[0].length
          if (useQuerySpaces || isEncodedParam) valStart = skipQueryAuthSpaces(text, valStart)
          const valCh = text[valStart]
          if (
            valCh !== undefined && valCh !== '=' && valCh !== ';' && valCh !== ')' && valCh !== ']' && valCh !== '&' && valCh !== '#'
            && !KEY_VALUE_BREAK.test(valCh) && !startsWithNextHeader(text.slice(valStart, valStart + 48))
          ) {
            const rawEnd = scanUnquotedKeyValueEnd(text, valStart, false)
            const candidateEnd = (useQuerySpaces || isEncodedParam)
              ? Math.min(rawEnd, scanQueryAuthParamValueEnd(text, valStart, isEncodedParam || isEncodedSep))
              : rawEnd
            if (candidateEnd > valStart) {
              nextEnd = candidateEnd
              paramKey = unqPrefix[1]!
            }
          }
        }
      }
      if (nextEnd <= next) break
      if (OUTER_META_KEYS.has(paramKey.toLowerCase())) {
        if (lookaheadTracker === undefined) {
          advanceQuoteTracker(text, tracker, cursor)
          lookaheadTracker = {
            pos: tracker.pos,
            stack: tracker.stack.slice(),
            resetOnTab: tracker.resetOnTab,
            unclosedQuotes: new Map(tracker.unclosedQuotes),
            cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges),
          }
        }
        pendingMetaPositions.push(next)
        if (metaBearerResume === -1 && BEARER_BOUNDARY_RE.test(text.slice(cursor, nextEnd))) {
          metaBearerResume = cursor
        }
        cursor = nextEnd
      } else {
        end = nextEnd
        cursor = nextEnd
        metaBearerResume = -1
        pendingMetaPositions.length = 0
        if (lookaheadTracker !== undefined) {
          tracker.pos = lookaheadTracker.pos
          tracker.stack = lookaheadTracker.stack
          lookaheadTracker = undefined
        }
      }
    }
    if (end <= start) {
      for (const pos of pendingMetaPositions) failedMetaPositions.add(pos)
      continue
    }
    if (metaBearerResume !== -1) {
      for (const pos of pendingMetaPositions) failedMetaPositions.add(pos)
    }
    const leftSlice = text.slice(Math.max(0, match.index - 40), match.index)
    if (AUTH_HEADER_PREFIX_RE.test(leftSlice)) {
      const authEnd = scanAuthParamListEnd(text, start, resetOnTab)
      if (authEnd > cursor) {
        end = authEnd
        cursor = authEnd
        metaBearerResume = -1
      }
    } else if (AUTH_QUERY_PREFIX_RE.test(leftSlice)) {
      const authEnd = scanQueryAuthParamListEnd(text, start, isEncodedParam || isEncodedSep, resetOnTab)
      if (authEnd > cursor) {
        end = authEnd
        cursor = authEnd
        metaBearerResume = -1
      }
    }
    out += text.slice(copied, match.index) + match[0] + '[hidden]'
    copied = end
    BEARER_PREFIX_RE.lastIndex = metaBearerResume !== -1 ? metaBearerResume : Math.max(end, cursor)
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function isBenignAfterMaskedGap(gap: string): boolean {
  if (gap === '') return true
  let pos = 0
  while (pos < gap.length) {
    while (isHorizontalSpace(gap[pos])) pos += 1
    if (pos >= gap.length) return true
    if (!/[;|:!@,/]/.test(gap[pos]!)) return false
    pos += 1
    while (isHorizontalSpace(gap[pos])) pos += 1
    if (pos >= gap.length) return true
    const kv = /^([A-Za-z][A-Za-z0-9_-]{0,40})=[A-Za-z0-9._~+-]{0,40}/.exec(gap.slice(pos, pos + 96))
    if (kv === null || !OUTER_META_KEYS.has(kv[1]!.toLowerCase())) return false
    pos += kv[0].length
  }
  return true
}

function redactKeyValueCredentials(
  text: string,
  keySpans: ReadonlyArray<readonly [number, number]>,
  resetOnTab = false,
): string {
  const placeholderSpans = atomicPlaceholderSpans(text)
  const tracker = createQuoteTracker(resetOnTab)
  KEY_VALUE_CANDIDATE_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = KEY_VALUE_CANDIDATE_RE.exec(text)) !== null) {
    let keyStart: number
    let rawKey: string
    let openQuote: string
    if (match[3] !== undefined) {
      const closingBs = match[5]!.length
      let leadingBs = 0
      while (match.index - leadingBs > 0 && text[match.index - leadingBs - 1] === '\\') leadingBs += 1
      const keyQuoteStart = match.index - closingBs
      if (
        leadingBs < closingBs
        || ((leadingBs - closingBs) & 1) !== 0
        || !isAllowedQuotedKeyLeftBoundary(text, keyQuoteStart)
      ) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = match.index + 1
        continue
      }
      keyStart = match.index + 1
      rawKey = match[4]!
      openQuote = match[6] ?? ''
    } else {
      keyStart = match.index
      rawKey = match[1]!
      openQuote = match[2] ?? ''
    }
    if (
      !isSensitiveCredentialKey(rawKey, 'keyValue')
      || (keySpans.length > 0 && insideAnySpan(keySpans, keyStart))
      || (placeholderSpans.length > 0 && insideAnySpan(placeholderSpans, keyStart))
    ) {
      if (openQuote !== '') {
        KEY_VALUE_CANDIDATE_RE.lastIndex = match.index + match[0].length - openQuote.length
      }
      continue
    }
    const normalizedKey = normalizeSensitiveKey(rawKey)
    const isAuthHeader = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
    let valueStart = match.index + match[0].length
    const foldedTab = resetOnTab && match[0].includes('\t')
    const foldedTokenStart = openQuote !== '' ? valueStart - openQuote.length : valueStart
    const foldedSlice = foldedTab ? text.slice(foldedTokenStart, foldedTokenStart + 64) : ''
    const foldedWord = foldedTab ? /^([A-Za-z][A-Za-z0-9._-]{1,31})(?=[\s"'=:]|$)/.exec(foldedSlice) : null
    const foldedLower = foldedWord !== null ? foldedWord[1]!.toLowerCase() : ''
    const foldedKnownScheme = foldedWord !== null && (
      isAuthHeader ? KNOWN_AUTH_SCHEMES.has(foldedLower) : (foldedLower === 'bearer' || foldedLower === 'basic')
    )
    if (
      (openQuote === '' && startsWithNextHeader(text.slice(valueStart, valueStart + 48)))
      || (
        foldedTab
        && (
          isNonContinuationLineStart(text, foldedTokenStart)
          || (openQuote === '' && !foldedKnownScheme && (UNCLOSED_LOWERCASE_PROSE_RE.test(foldedSlice) || SENTENCE_PROSE_RE.test(foldedSlice)))
        )
        && !(isAuthHeader && !isAuthListLineStop(text, foldedTokenStart) && scanAuthParamListEnd(text, foldedTokenStart, true, false, tracker) > foldedTokenStart)
      )
    ) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = foldedTokenStart
      continue
    }
    if (openQuote === '') {
      const detectedQuote = readQuoteDelimiter(text, valueStart)
      if (detectedQuote !== '') {
        openQuote = detectedQuote
        valueStart += detectedQuote.length
      }
    }
    const cookieOuterStack = isCookie
      ? (advanceQuoteTracker(text, tracker, openQuote !== '' ? valueStart - openQuote.length : valueStart), tracker.stack.slice())
      : undefined
    const scanned = scanKeyValueEnd(text, valueStart, openQuote, normalizedKey, tracker, cookieOuterStack)
    let valueEnd = scanned.valueEnd
    let quoted = scanned.quoted
    let partial = scanned.partial
    const effectiveValueStart = scanned.replaceStart ?? valueStart
    if (valueEnd === effectiveValueStart) {
      if (quoted) KEY_VALUE_CANDIDATE_RE.lastIndex = scanned.closeEnd
      continue
    }
    let authSchemePrefix = ''
    let maskedParamCount = 0
    let trackerPosBefore = tracker.pos
    let trackerStackBefore = tracker.stack
    if (quoted) {
      const quotedRaw = text.slice(effectiveValueStart, valueEnd)
      const quotedJsonKey = isQuotedJsonKey(text, effectiveValueStart, { valueEnd, closeEnd: scanned.closeEnd })
      if (
        quotedJsonKey
        && (
          isSensitiveCredentialKey(quotedRaw, 'keyValue')
          || (
            OUTER_META_KEYS.has(quotedRaw.toLowerCase())
            && text.slice(scanned.closeEnd, scanned.closeEnd + 16).trimStart().startsWith(':')
          )
        )
      ) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = openQuote !== '' ? valueStart - openQuote.length : valueStart
        continue
      }
      if (openQuote !== '') {
        const quotePos = valueStart - openQuote.length
        const enclosingOpen = isEnclosingQuoteAt(text, quotePos, openQuote, tracker)
        const opensKey = quoteOpensJsonKey(text, valueEnd, openQuote, tracker)
        if (
          (enclosingOpen || opensKey)
          && (
            PURE_STRUCTURAL_GAP_RE.test(quotedRaw)
            || (opensKey && (isJsonLiteralGap(quotedRaw, openQuote) || LOWERCASE_PROSE_GAP_RE.test(quotedRaw)))
          )
        ) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
          continue
        }
        const nextAfterClose = text[scanned.closeEnd]
        const opensValue = nextAfterClose !== undefined && !/[\s,;})\]]/.test(nextAfterClose) && !text.startsWith(openQuote, scanned.closeEnd)
        const trailingMatch = opensValue ? TRAILING_ASSIGNMENT_RE.exec(quotedRaw) : null
        if (trailingMatch !== null && isSensitiveCredentialKey(trailingMatch[2]!, 'keyValue')) {
          const beforeTrailing = quotedRaw.slice(0, trailingMatch.index)
          if (PURE_GAP_PREFIX_RE.test(beforeTrailing)) {
            KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
            continue
          }
          let trimEnd = beforeTrailing.length
          while (trimEnd > 0 && (isHorizontalSpace(beforeTrailing[trimEnd - 1]) || beforeTrailing[trimEnd - 1] === ',' || beforeTrailing[trimEnd - 1] === ';')) {
            trimEnd -= 1
          }
          valueEnd = effectiveValueStart + trimEnd
          quoted = false
          partial = true
        }
      }
      if (quoted) {
        const schemeMatch = QUOTED_AUTH_SCHEME_RE.exec(quotedRaw)
        if (schemeMatch !== null && schemeMatch[0].length < quotedRaw.length) {
          const schemeLower = schemeMatch[1]!.toLowerCase()
          if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
            authSchemePrefix = schemeMatch[0]
          }
        }
      }
    } else if (!partial) {
      const firstWordRaw = text.slice(valueStart, valueEnd)
      const firstWord = firstWordRaw.toLowerCase()
      const hasSpaceAfter = isHorizontalSpace(text[valueEnd])
      if (hasSpaceAfter && firstWord !== '[hidden]') {
        let afterSpace = valueEnd
        while (isHorizontalSpace(text[afterSpace])) afterSpace += 1
        const crossedLineBreak = resetOnTab && text.slice(valueEnd, afterSpace).includes('\t')
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
          || (
            crossedLineBreak
            && isNonContinuationLineStart(text, afterSpace)
            && !(isAuthHeader && !isAuthListLineStop(text, afterSpace) && scanAuthParamListEnd(text, afterSpace, true, false, tracker) > afterSpace)
          )
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            let nextEnd: number
            if (isAuthHeader) {
              if (text.startsWith('[hidden]', afterSpace)) {
                advanceQuoteTracker(text, tracker, afterSpace + 8)
                trackerPosBefore = tracker.pos
                trackerStackBefore = tracker.stack.slice()
              }
              const payload = scanAuthPayloadEnd(text, afterSpace, tracker, !crossedLineBreak)
              nextEnd = payload.end
              maskedParamCount = payload.maskedParamCount
            } else {
              const afterQuote = readQuoteDelimiter(text, afterSpace)
              if (afterQuote !== '') {
                const innerStart = afterSpace + afterQuote.length
                const leadingSameLineSpace = text[innerStart] === ' ' || text[innerStart] === '\u00a0' || (!resetOnTab && text[innerStart] === '\t')
                if (afterQuote.length === 1 && (innerStart >= text.length || /[,})\];]/.test(text[innerStart]!))) {
                  nextEnd = afterSpace
                } else if (afterQuote.length === 1 && leadingSameLineSpace && isEnclosingQuoteAt(text, afterSpace, afterQuote, tracker)) {
                  const nestedEnd = scanNestedQuotedValueAt(text, afterSpace, tracker, false, true)
                  nextEnd = nestedEnd > afterSpace ? nestedEnd : afterSpace
                } else {
                  const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote)
                  if (quotedEnd !== undefined) {
                    nextEnd = !quotedEnd.partial
                      && isSensitiveCredentialKey(text.slice(innerStart, quotedEnd.valueEnd), 'keyValue')
                      && isQuotedJsonKey(text, innerStart, quotedEnd)
                      ? afterSpace
                      : quotedEnd.closeEnd
                  } else {
                    const uStart = resolveUnclosedQuotedStart(text, afterSpace, afterQuote, false, tracker)
                    const unquotedEnd = uStart !== -1 ? scanUnquotedKeyValueEnd(text, uStart, false) : -1
                    nextEnd = uStart !== -1 && unquotedEnd > uStart ? unquotedEnd : afterSpace
                  }
                }
              } else {
                nextEnd = Math.max(scanUnquotedKeyValueEnd(text, afterSpace, false), scanNestedQuotedAssignmentEnd(text, afterSpace, tracker))
              }
            }
            if (nextEnd > afterSpace) {
              authSchemePrefix = text.slice(valueStart, afterSpace)
              valueEnd = nextEnd
            }
          } else if (isAuthHeader && AUTH_SCHEME_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterSlice = text.slice(afterSpace, afterSpace + 48)
            const allowFoldedScheme = !crossedLineBreak
              || readQuoteDelimiter(text, afterSpace) !== ''
              || scanAuthParamListEnd(text, afterSpace, resetOnTab, false, tracker) > afterSpace
              || (!UNCLOSED_LOWERCASE_PROSE_RE.test(afterSlice) && !SENTENCE_PROSE_RE.test(afterSlice))
            if (allowFoldedScheme) {
              const payload = scanAuthPayloadEnd(text, afterSpace, tracker, !crossedLineBreak)
              if (payload.end > afterSpace) {
                valueEnd = payload.end
                maskedParamCount = payload.maskedParamCount
              }
            }
          } else if (!crossedLineBreak && COLON_PREFIX_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterQuote = readQuoteDelimiter(text, afterSpace)
            let nextEnd: number
            if (afterQuote !== '') {
              const innerStart = afterSpace + afterQuote.length
              const leadingSameLineSpace = text[innerStart] === ' ' || text[innerStart] === '\u00a0' || (!resetOnTab && text[innerStart] === '\t')
              if (afterQuote.length === 1 && (innerStart >= text.length || /[,})\];]/.test(text[innerStart]!))) {
                nextEnd = afterSpace
              } else if (afterQuote.length === 1 && leadingSameLineSpace && isEnclosingQuoteAt(text, afterSpace, afterQuote, tracker)) {
                const nestedEnd = scanNestedQuotedValueAt(text, afterSpace, tracker, false, true)
                nextEnd = nestedEnd > afterSpace ? nestedEnd : afterSpace
              } else {
                const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote)
                if (quotedEnd !== undefined) {
                  nextEnd = !quotedEnd.partial
                    && isSensitiveCredentialKey(text.slice(innerStart, quotedEnd.valueEnd), 'keyValue')
                    && isQuotedJsonKey(text, innerStart, quotedEnd)
                    ? afterSpace
                    : quotedEnd.closeEnd
                } else {
                  const uStart = resolveUnclosedQuotedStart(text, afterSpace, afterQuote, false, tracker)
                  const unquotedEnd = uStart !== -1 ? scanUnquotedKeyValueEnd(text, uStart, false) : -1
                  nextEnd = uStart !== -1 && unquotedEnd > uStart ? unquotedEnd : afterSpace
                }
              }
            } else {
              nextEnd = Math.max(scanUnquotedKeyValueEnd(text, afterSpace, false), scanNestedQuotedAssignmentEnd(text, afterSpace, tracker))
            }
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          }
        }
      }
    }
    if (!quoted && !partial && valueEnd === scanned.valueEnd) {
      if (text.startsWith('[hidden]', valueStart)) {
        advanceQuoteTracker(text, tracker, valueStart + 8)
        trackerPosBefore = tracker.pos
        trackerStackBefore = tracker.stack.slice()
      }
      if (isAuthHeader) {
        const authListEnd = scanAuthParamListEnd(text, valueStart, resetOnTab, !foldedTab, tracker)
        if (authListEnd > valueEnd) valueEnd = authListEnd
      }
      const nestedEnd = scanNestedQuotedAssignmentEnd(text, valueStart, tracker, isCookie)
      if (nestedEnd > valueEnd) valueEnd = nestedEnd
      if (isCookie) {
        while (valueEnd < text.length) {
          if (valueEnd > valueStart && text[valueEnd - 1] === '=' && readQuoteDelimiter(text, valueEnd) !== '') {
            const pairEnd = scanNestedQuotedValueAt(text, valueEnd, tracker, true)
            if (pairEnd > valueEnd) {
              valueEnd = pairEnd
              continue
            }
          }
          let semi = valueEnd
          while (isHorizontalSpace(text[semi])) semi += 1
          const strayQ = readQuoteDelimiter(text, semi)
          if (strayQ !== '' && !(cookieOuterStack !== undefined && stackEnclosesQuote(cookieOuterStack, strayQ))) {
            let afterStray = semi + strayQ.length
            while (isHorizontalSpace(text[afterStray])) afterStray += 1
            if (text[afterStray] === ';') semi = afterStray
          }
          if (text[semi] !== ';') break
          const next = skipCookieSpaces(text, semi + 1, resetOnTab)
          const contPos = nextCookieContinuePos(text, next, tracker)
          if (contPos === -1) break
          const rest = Math.max(scanUnquotedKeyValueEnd(text, contPos, true, tracker, cookieOuterStack), scanNestedQuotedAssignmentEnd(text, contPos, tracker, true))
          if (rest <= contPos) break
          valueEnd = rest
        }
      }
    }
    if (!quoted && !partial && !isCookie) {
      valueEnd = extendTrailingGluedAssignment(text, effectiveValueStart + authSchemePrefix.length, valueEnd, tracker, isAuthHeader)
    }
    const maskedStart = effectiveValueStart + authSchemePrefix.length
    const afterMasked = !quoted && !isCookie && text.startsWith('[hidden]', maskedStart) ? text[maskedStart + 8] : undefined
    if (afterMasked !== undefined && !/[A-Za-z0-9_\s]/.test(afterMasked)) {
      let nextPos = maskedStart + 9
      while (isHorizontalSpace(text[nextPos])) nextPos += 1
      const nextMaskedKey = matchKeyPrefixAt(text, nextPos)
      const stoppedBeforeSensitiveKey = valueEnd > maskedStart + 8
        && valueEnd < text.length
        && !/[A-Za-z0-9_?&#\-\\()[\]'"\s]/.test(text[valueEnd]!)
        && startsWithSensitiveKeyAssignment(text, valueEnd + 1)
      const tailStr = valueEnd > maskedStart + 8 && readQuoteDelimiter(text, valueEnd) !== ''
        ? text.slice(maskedStart + 8, valueEnd)
        : ''
      const tailBeforeQuote = tailStr !== ''
        ? /([^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=]$/.exec(tailStr)
        : null
      const hasSensitiveTailQuote = tailBeforeQuote !== null && isSensitiveCredentialKey(tailBeforeQuote[2]!, 'keyValue')
      if (hasSensitiveTailQuote && !isBenignAfterMaskedGap(tailStr.slice(0, tailBeforeQuote.index))) {
        valueEnd = maskedStart + 8 + tailBeforeQuote.index
      } else {
        const rewindForNextKey = (afterMasked === ':' && (text[maskedStart + 9] === undefined || isWhitespaceChar(text[maskedStart + 9])))
          || (nextMaskedKey !== undefined && isSensitiveCredentialKey(nextMaskedKey, 'keyValue') && !(isAuthHeader && afterMasked === ',' && maskedParamCount > 1))
          || (stoppedBeforeSensitiveKey && isBenignAfterMaskedGap(text.slice(maskedStart + 8, valueEnd)))
        if (rewindForNextKey || hasSensitiveTailQuote) {
          if (tracker.pos > maskedStart + 8 && trackerPosBefore <= maskedStart + 8) {
            tracker.pos = trackerPosBefore
            tracker.stack = trackerStackBefore.slice()
          }
          KEY_VALUE_CANDIDATE_RE.lastIndex = maskedStart + 8
          continue
        }
      }
    }
    const rawValue = text.slice(effectiveValueStart, valueEnd)
    const nextIndex = quoted ? scanned.closeEnd : valueEnd
    if (
      !partial
      && (
        ALREADY_REDACTED_VALUE_RE.test(rawValue)
        || (authSchemePrefix !== '' && rawValue.slice(authSchemePrefix.length) === '[hidden]')
      )
    ) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
      continue
    }
    const replaceStart = scanned.replaceStart ?? (partial && openQuote !== '' ? valueStart - openQuote.length : valueStart)
    out += text.slice(copied, replaceStart) + authSchemePrefix + '[hidden]'
    copied = valueEnd
    KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function extendTrailingGluedAssignment(
  text: string,
  valBodyStart: number,
  tokenEnd: number,
  tracker: QuoteTracker,
  isAuthHeader = false,
): number {
  if (tokenEnd <= valBodyStart) return tokenEnd
  const tailChunk = text.slice(valBodyStart, tokenEnd)
  let opPos = -1
  let keyChunk = ''
  let qPos = -1
  let spacedAfterOp = false
  if ((text[tokenEnd - 1] === '=' || text[tokenEnd - 1] === ':') && text[tokenEnd - 2] !== '=') {
    opPos = tokenEnd - 1
    keyChunk = tailChunk.slice(0, -1)
    qPos = tokenEnd
    while (isHorizontalSpace(text[qPos])) qPos += 1
    spacedAfterOp = qPos > tokenEnd
  } else if (!tailChunk.endsWith('[hidden]') && !tailChunk.endsWith('=')) {
    let p = tokenEnd
    while (isHorizontalSpace(text[p])) p += 1
    if (p < text.length && ((text[p] === '=' && text[p + 1] !== '=') || text[p] === ':')) {
      opPos = p
      keyChunk = tailChunk
      qPos = p + 1
      while (isHorizontalSpace(text[qPos])) qPos += 1
      spacedAfterOp = qPos > p + 1 || p > tokenEnd
    }
  }
  if (opPos === -1 || qPos >= text.length) return tokenEnd
  const tailMeta = /([^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*$/.exec(keyChunk)
  if (
    tailMeta !== null
    && OUTER_META_KEYS.has(tailMeta[2]!.toLowerCase())
    && !(tailMeta[1] === '-' && tailMeta.index > 0 && /[A-Za-z0-9_]/.test(keyChunk[tailMeta.index - 1]!))
  ) {
    const trimmedEnd = valBodyStart + tailMeta.index
    if (trimmedEnd > valBodyStart) return trimmedEnd
    return tokenEnd
  }
  if (text[opPos] === '=' && isLikelyBase64Padded(keyChunk)) return tokenEnd
  let newEnd = tokenEnd
  if (readQuoteDelimiter(text, qPos) !== '') {
    if (!spacedAfterOp || isValidSpacedParamVal(text, qPos)) {
      const gluedValEnd = scanNestedQuotedValueAt(text, qPos, tracker, false, true)
      if (gluedValEnd > qPos) newEnd = gluedValEnd
    }
  } else if (spacedAfterOp) {
    const gluedKeyMatch = /(?:_|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_-]{1,40})$/.exec(keyChunk)
    if (
      gluedKeyMatch !== null
      && isSensitiveCredentialKey(gluedKeyMatch[1]!, 'keyValue')
      && !KEY_VALUE_BREAK.test(text[qPos]!)
      && isValidSpacedParamVal(text, qPos)
    ) {
      const unqEnd = scanUnquotedKeyValueEnd(text, qPos, false, tracker)
      if (unqEnd > qPos) newEnd = unqEnd
    }
  }
  if (newEnd > tokenEnd && isAuthHeader) {
    const cont = scanAuthParamContinuationFrom(text, newEnd, tracker)
    if (cont.end > newEnd) newEnd = cont.end
  }
  return newEnd
}

function truncateDiagnosticText(out: string, maxLength: number): string {
  const keep = Math.max(1, maxLength - 1)
  let cut = keep
  // Avoid slicing an atomic redaction placeholder like `[hidden]` or `[custom-relay]` in half.
  const openBracket = out.lastIndexOf('[', cut - 1)
  if (openBracket > 0) {
    const closeBracket = out.indexOf(']', openBracket)
    if (closeBracket >= cut && closeBracket - openBracket <= 24) {
      cut = openBracket
    }
  }
  return `${out.slice(0, cut)}…`
}

function redactBearerBasicTokens(text: string, pattern: RegExp): string {
  pattern.lastIndex = 0
  let tracker: QuoteTracker | undefined
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = pattern.exec(text)) !== null) {
    const scheme = match[1]!
    const sep = match[2]!
    const tokenStart = match.index + scheme.length + sep.length
    let matchEnd = match.index + match[0].length
    const slice = text.slice(tokenStart, tokenStart + 48)
    if (
      startsWithNextEncodedHeader(slice)
      || (sep.includes('\t') && (GENERIC_HEADER_LINE_RE.test(slice) || UNCLOSED_LOWERCASE_PROSE_RE.test(slice) || SENTENCE_PROSE_RE.test(slice)))
    ) {
      pattern.lastIndex = tokenStart
      continue
    }
    if (!sep.includes('+') && !/%20/i.test(sep)) {
      if (/^(?:bearer|basic)(?:[ \t\u00A0]|%20|\+)/i.test(slice)) {
        pattern.lastIndex = tokenStart
        continue
      }
      if (GENERIC_HEADER_LINE_RE.test(slice) && (sep.includes('\t') || /^[A-Z][a-z]+(?:-[A-Z][a-z]+)+:[ \t\u00A0]/.test(slice))) {
        pattern.lastIndex = tokenStart
        continue
      }
      const keyMatch = /^([A-Za-z][A-Za-z0-9_-]{1,40})([ \t\u00A0]*)([:=])/.exec(slice)
      if (keyMatch !== null) {
        const keyLower = keyMatch[1]!.toLowerCase()
        const hasSpaceBeforeOp = keyMatch[2]!.length > 0
        const op = keyMatch[3]!
        const afterOp = slice[keyMatch[0].length]
        let valPos = tokenStart + keyMatch[0].length
        while (valPos < text.length && (text[valPos] === ' ' || text[valPos] === '\u00a0')) valPos += 1
        const rightSpaced = !hasSpaceBeforeOp && (afterOp === ' ' || afterOp === '\u00a0')
        const isQuotedMeta = OUTER_META_KEYS.has(keyLower) && (afterOp === '"' || afterOp === "'" || afterOp === '\\')
        const isLineBreakMeta = sep.includes('\t') && OUTER_META_KEYS.has(keyLower) && afterOp !== '='
        const isSensitiveKey = isSensitiveCredentialKey(keyMatch[1]!, 'keyValue')
          && (op === ':' || sep.includes('\t') || (op === '=' && (hasSpaceBeforeOp || isHorizontalSpace(afterOp))))
        const isSpacedAuthParam = op === '=' && afterOp !== '=' && (
          hasSpaceBeforeOp
          || (rightSpaced && !isLikelyBase64Padded(keyMatch[1]!) && isValidSpacedParamVal(text, valPos))
        )
        if (
          isQuotedMeta || isLineBreakMeta || isSensitiveKey
          || (isSpacedAuthParam && (OUTER_META_KEYS.has(keyLower) || AUTH_HEADER_PREFIX_RE.test(text.slice(Math.max(0, match.index - 40), match.index))))
        ) {
          pattern.lastIndex = tokenStart
          continue
        }
        if (isSpacedAuthParam) {
          const paramEnd = scanAuthParamListEnd(text, tokenStart, true)
          if (paramEnd > matchEnd) {
            out += text.slice(copied, tokenStart) + '[hidden]'
            copied = paramEnd
            pattern.lastIndex = paramEnd
            continue
          }
        }
      }
    }
    if (
      !sep.includes('+') && !/%20/i.test(sep)
      && text[matchEnd] === ':'
      && text[matchEnd + 1] !== undefined
      && !KEY_VALUE_BREAK.test(text[matchEnd + 1]!)
    ) {
      const afterColonKey = matchKeyPrefixAt(text, matchEnd + 1)
      if (afterColonKey === undefined || !isSensitiveCredentialKey(afterColonKey, 'keyValue')) {
        matchEnd = scanUnquotedKeyValueEnd(text, matchEnd + 1, false)
        pattern.lastIndex = matchEnd
      }
    }
    if (!sep.includes('+') && !/%20/i.test(sep) && matchEnd > tokenStart) {
      const nextCh = text[matchEnd]
      const tailCh = text[matchEnd - 1]
      if (tailCh === '=' || tailCh === ':' || isHorizontalSpace(nextCh) || nextCh === ':') {
        tracker ??= createQuoteTracker(true)
        const gluedEnd = extendTrailingGluedAssignment(text, tokenStart, matchEnd, tracker, false)
        if (gluedEnd !== matchEnd) {
          matchEnd = gluedEnd
          pattern.lastIndex = matchEnd
        }
      }
    }
    out += text.slice(copied, tokenStart) + '[hidden]'
    copied = matchEnd
  }
  return copied === 0 ? text : out + text.slice(copied)
}

/**
 * Strips control characters, redacts credentials (URL userinfo, query/fragment tokens,
 * Bearer/Basic headers, JWTs, API keys, PEM blocks, and key=value secrets), and bounds length.
 */
export function sanitizeSocketDiagnosticText(
  input: unknown,
  maxLength = DEFAULT_MAX_DIAGNOSTIC_LENGTH,
  beforeTruncate?: (text: string) => string,
): string {
  if (typeof input !== 'string') return ''
  let out = stripControlChars(input, true)
  if (out === '') return ''
  out = out.replace(PEM_BLOCK_RE, '[hidden]')
  out = out.replace(URL_USERINFO_RE, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  out = redactBearerNestedAssignments(out, true)
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    out = replacement === '$1$2[hidden]'
      ? redactBearerBasicTokens(out, pattern)
      : out.replace(pattern, replacement)
  }
  out = redactEncodedQueryCredentials(out, true)
  const queryCleaned = redactQueryCredentials(out, true)
  out = redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans, true)
  if (out.includes('\t')) out = out.replace(/\t/g, ' ')
  if (typeof beforeTruncate === 'function') {
    try {
      const transformed = beforeTruncate(out)
      if (typeof transformed === 'string') out = transformed
    } catch {}
  }
  if (Number.isFinite(maxLength) && out.length > maxLength) {
    return truncateDiagnosticText(out, maxLength)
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

function safeGet(obj: unknown, key: string | number): unknown {
  if (obj === null || obj === undefined || (typeof obj !== 'object' && typeof obj !== 'function')) return undefined
  try {
    return (obj as Record<string | number, unknown>)[key]
  } catch {
    return undefined
  }
}

function safeIsArray(value: unknown): value is readonly unknown[] {
  try {
    return Array.isArray(value)
  } catch {
    return false
  }
}

function normalizeErrorCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const clean = stripControlChars(raw)
  if (clean === '' || clean.length > 64) return undefined
  if (!/^[A-Za-z0-9_.:-]+$/.test(clean)) return undefined
  // Reject credential-shaped error codes (e.g. `sk-live-...`, JWTs, access keys) so secrets never leak via `code`.
  if (sanitizeSocketDiagnosticText(clean, 64) !== clean) return undefined
  return clean
}

function normalizeHttpStatus(raw: unknown): number | undefined {
  if (typeof raw !== 'number' || !Number.isInteger(raw)) return undefined
  if (raw < 100 || raw > 599) return undefined
  return raw
}

function addDistinctMessage(messages: string[], raw: unknown, beforeTruncate?: (text: string) => string): void {
  const clean = sanitizeSocketDiagnosticText(raw, DEFAULT_MAX_DIAGNOSTIC_LENGTH, beforeTruncate)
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
export function extractSocketErrorDetails(event: unknown, options?: SanitizeDiagnosticOptions): ExtractedSocketError {
  if (event === null || event === undefined) return {}
  const beforeTruncate = options?.beforeTruncate
  if (typeof event === 'string') {
    const detail = sanitizeSocketDiagnosticText(event, DEFAULT_MAX_DIAGNOSTIC_LENGTH, beforeTruncate)
    return detail ? { detail } : {}
  }
  if (typeof event !== 'object') return {}

  const messages: string[] = []
  const codes: string[] = []
  let statusCode: number | undefined
  let fallbackSyscall: string | undefined
  let fallbackErrno: number | string | undefined
  let visitedNodes = 0
  const seen = new WeakSet<object>()

  const pushCode = (raw: unknown): void => {
    const code = normalizeErrorCode(raw)
    if (code !== undefined && !codes.includes(code)) codes.push(code)
  }

  const visit = (value: unknown, depth: number): void => {
    if (depth > MAX_CAUSE_DEPTH || visitedNodes >= MAX_VISIT_NODES || value === null || value === undefined) return
    if (typeof value === 'string') {
      addDistinctMessage(messages, value, beforeTruncate)
      return
    }
    if (typeof value !== 'object') return
    if (seen.has(value)) return
    seen.add(value)
    visitedNodes += 1

    // Read each property once via safeGet so hostile/exotic objects with throwing getters cannot crash the host.
    const messageVal = safeGet(value, 'message')
    if (typeof messageVal === 'string') addDistinctMessage(messages, messageVal, beforeTruncate)
    pushCode(safeGet(value, 'code'))

    if (statusCode === undefined) {
      statusCode = normalizeHttpStatus(safeGet(value, 'statusCode'))
        ?? normalizeHttpStatus(safeGet(value, 'status'))
      if (statusCode === undefined) {
        const responseVal = safeGet(value, 'response')
        if (responseVal !== null && responseVal !== undefined && typeof responseVal === 'object') {
          statusCode = normalizeHttpStatus(safeGet(responseVal, 'statusCode'))
            ?? normalizeHttpStatus(safeGet(responseVal, 'status'))
        }
      }
    }
    if (fallbackSyscall === undefined) {
      const syscallVal = safeGet(value, 'syscall')
      if (typeof syscallVal === 'string') {
        const syscall = normalizeErrorCode(syscallVal)
        if (syscall !== undefined) fallbackSyscall = syscall
      }
    }
    if (fallbackErrno === undefined) {
      const errnoVal = safeGet(value, 'errno')
      if (typeof errnoVal === 'number' || typeof errnoVal === 'string') {
        fallbackErrno = errnoVal
      }
    }

    const nestedError = safeGet(value, 'error')
    if (nestedError !== undefined) visit(nestedError, depth + 1)
    const nestedCause = safeGet(value, 'cause')
    if (nestedCause !== undefined) visit(nestedCause, depth + 1)
    const errorsVal = safeGet(value, 'errors')
    if (safeIsArray(errorsVal)) {
      const rawLength = safeGet(errorsVal, 'length')
      const len = typeof rawLength === 'number' && Number.isFinite(rawLength) && rawLength > 0
        ? Math.min(Math.floor(rawLength), MAX_AGGREGATE_SCAN)
        : 0
      let taken = 0
      for (let idx = 0; idx < len; idx += 1) {
        if (taken >= MAX_AGGREGATE_ERRORS || visitedNodes >= MAX_VISIT_NODES) break
        const beforeCount = messages.length + codes.length
        visit(safeGet(errorsVal, idx), depth + 1)
        if (messages.length + codes.length > beforeCount) taken += 1
      }
    }
  }

  visit(event, 0)

  // Prefer the deepest/most specific underlying error code (e.g. cause.code over generic wrapper).
  const rawCode = codes.length > 0 ? codes[codes.length - 1] : undefined
  const code = rawCode !== undefined && typeof beforeTruncate === 'function'
    ? (sanitizeSocketDiagnosticText(rawCode, 64, beforeTruncate) || undefined)
    : rawCode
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

  const sanitizedDetail = detail ? sanitizeSocketDiagnosticText(detail, DEFAULT_MAX_DIAGNOSTIC_LENGTH, beforeTruncate) : ''
  return {
    ...(code !== undefined ? { code } : {}),
    ...(sanitizedDetail !== '' ? { detail: sanitizedDetail } : {}),
  }
}

/** Extracts sanitized WebSocket close code, reason, and clean flag from a CloseEvent. */
export function extractSocketCloseDetails(event: unknown, options?: SanitizeDiagnosticOptions): ExtractedSocketClose {
  if (event === null || event === undefined || typeof event !== 'object') return {}
  const rawCode = safeGet(event, 'code')
  const closeCode = typeof rawCode === 'number' && Number.isInteger(rawCode) && rawCode >= 0 && rawCode <= 65535
    ? rawCode
    : undefined
  const rawReasonVal = safeGet(event, 'reason')
  const rawReason = typeof rawReasonVal === 'string'
    ? sanitizeSocketDiagnosticText(rawReasonVal, DEFAULT_MAX_DIAGNOSTIC_LENGTH, options?.beforeTruncate)
    : ''
  const closeReason = rawReason !== '' ? rawReason : undefined
  const rawWasClean = safeGet(event, 'wasClean')
  const wasClean = typeof rawWasClean === 'boolean' ? rawWasClean : undefined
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
