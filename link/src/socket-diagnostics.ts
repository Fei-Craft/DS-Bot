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
  [/\b(Bearer|Basic)((?:[ \t\u00A0]|%20)+)(?!\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi, '$1$2[hidden]'],
  [/\b(Bearer|Basic)(\++)(?!\[hidden\])(?=(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4})(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~/=*-])+(?:\++(?![A-Za-z][A-Za-z0-9_.-]{0,40}(?:[:=](?:["'][^"'\s,;:})\]&#]|%2[27]|[A-Za-z0-9_])|:(?:[ \t]|%20|\+))|%(?:22|27)|\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~/=*-])+)*/gi, '$1$2[hidden]'],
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
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?))((?:\\{0,3}["'])?)([A-Za-z][A-Za-z0-9_-]{1,40})\1[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)/g
const KEY_VALUE_BREAK = /[\s"',}]/
const COOKIE_PAIR_START_RE = /^[A-Za-z0-9_!#$%&'*+.^`|~-]+=/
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
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+\[hidden\])$/i
// Exclude `[` from dynamic `secret:`/`redacted:` labels so nested unclosed brackets
// (e.g. `[secret:[secret:...`) scan disjoint spans in strictly O(n) linear time.
const ATOMIC_PLACEHOLDER_RE = /\[(?:private Bot|private group|bot workspace|group workspace|extra folder|private archive|dsh-home|bot-home|dsh-profile|workspace|plugin|cwd|path|hidden|custom-relay|secret:[^\s\[\]"'=\r\n]+|redacted:[^\s\[\]"'=\r\n]+)\]/g

function startsWithNextHeader(slice: string): boolean {
  const match = HEADER_NAME_START_RE.exec(slice)
  if (match === null) return false
  const lower = match[1]!.toLowerCase()
  return KNOWN_HTTP_HEADER_NAMES.has(lower)
    || lower.startsWith('x-')
    || lower.startsWith('sec-websocket-')
    || lower.startsWith('accept-')
    || SHARED_SENSITIVE_KEYS.has(normalizeSensitiveKey(lower))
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

interface QuoteFrame {
  quote: '"' | "'"
  bsLen: 0 | 1 | 2 | 3
}

interface QuoteTracker {
  cursor: number
  stack: QuoteFrame[]
}

const CLOSING_QUOTE_FOLLOW_RE = /[\s,;:})\]>.!?+/—–-]/
const OPENING_QUOTE_PRECEDE_RE = /[\s,;:={([<>+/—–-]/
const PYTHON_OPEN_PRECEDE_RE = /(?:^|[\s,;:={([<>+/—–-])(?:[rbfu]|rb|br|rf|fr)$/i
const STRUCTURAL_GAP_CHAR_RE = /[,;:{})[\]]/
const HARD_CLOSER_RE = /[})\];>.!?+/—–-]/
const OUTER_FIELD_START_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/
const ENCODED_OUTER_FIELD_START_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}(?:[ \t\u00A0]|%20|%09)*(?:[:=]|%3[AaDd])/i
const JSON_LITERAL_PREFIX_RE = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:$|[\s,;:})\]>])/
const ENCODED_JSON_LITERAL_PREFIX_RE = /^(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)(?:$|[\s,;:})\]>]|%(?:20|09|0[AaDd]|2[Cc]|3[BbAaEe]|7[Dd]|29|5[Dd]|26|23))/i
const CONTRACTION_SUFFIX_RE = /^(?:s|re|ve|ll|d|t|m)(?:$|[^A-Za-z0-9_'])/i
// Strictly disjoint separator/literal alternation (zero catastrophic backtracking):
// catches left-truncated JSON array/object gaps like `,502,` or `], [` without matching secrets.
const JSON_GAP_RE = /^[\s,;:})\]][\s,;:})[\]{}]*(?:(?:true|false|null|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[\s,;:})[\]{}]+)*$/
const TRAILING_ASSIGNMENT_IN_GAP_RE = /[\s,;]["']?([A-Za-z][A-Za-z0-9_.-]{0,40})["']?[ \t\u00A0]*[:=][ \t\u00A0]*$/
const PYTHON_STR_PREFIX_2_RE = /^(?:rb|br|rf|fr)$/i
const PURE_GAP_PUNCT_RE = /^[,;:{})[\]>+.!?/—–-]+$/
const PURE_GAP_PREFIX_RE = /^[\s,;:})[\]>.!?/-]*$/
const ENCODED_CLOSING_HEX = new Set(['20', '09', '0a', '0d', '2c', '3b', '3a', '7d', '29', '5d', '3e', '2e', '21', '3f', '2b', '2f', '2d'])
const ENCODED_QUERY_CLOSING_HEX = new Set(['20', '09', '0a', '0d', '26', '23', '2c', '3b', '7d', '29', '5d'])
const ENCODED_HARD_CLOSER_HEX = new Set(['7d', '29', '5d', '3b', '3e', '2e', '21', '3f', '2b', '2f', '2d'])
const ENCODED_NON_NEXT_HEX = new Set(['20', '09', '0a', '0d', '2c', '3b', '3a', '7d', '29', '5d', '3e', '26', '23', '5c', '22', '27'])
const UNQUOTED_NON_AUTH_KEYS = new Set([
  'status',
  'statuscode',
  'httpstatus',
  'code',
  'closecode',
  'errno',
  'ok',
  'reason',
  'error',
  'msg',
  'message',
  'detail',
  'level',
  'retry',
  'retries',
  'attempt',
  'attempts',
])

function createQuoteTracker(): QuoteTracker {
  return { cursor: 0, stack: [] }
}

function closesQuoteDepth(bs: number, bsLen: 0 | 1 | 2 | 3): boolean {
  if (bsLen === 0) return bs % 2 === 0
  if (bsLen === 1) return bs % 4 === 1
  if (bsLen === 2) return bs >= 2 && bs % 2 === 0 && bs % 8 !== 6
  return bs % 8 === 3
}

function openingQuoteDepth(bs: number): 0 | 1 | 2 | 3 | -1 {
  if (bs === 0) return 0
  if (bs === 2) return 2
  if (bs % 2 === 0) return 0
  if (bs % 4 === 1) return 1
  if (bs % 8 === 3) return 3
  return -1
}

function isLikelyApostrophe(text: string, tokenStart: number, quoteIdx: number, bs: number): boolean {
  if (tokenStart === 0) return false
  const prev = text[tokenStart - 1]!
  if (!/[A-Za-z0-9]/.test(prev)) return false
  // Allow 1- and 2-letter Python string literal prefixes (`b'...'`, `r'...'`, `u'...'`, `f'...'`,
  // `rb'...'`, `br'...'`, `rf'...'`, `fr'...'`) at a word boundary, excluding English contractions
  // and possessives like `b's`, `r's`, `f's`, `u're`, `u've`, `u'll`, `u'd`.
  if (
    bs === 0
    && quoteIdx + 1 < text.length
    && !/\s/.test(text[quoteIdx + 1]!)
    && !CONTRACTION_SUFFIX_RE.test(text.slice(quoteIdx + 1, quoteIdx + 5))
  ) {
    if (/[rbfuRBFU]/.test(prev) && (tokenStart === 1 || !/[A-Za-z0-9_]/.test(text[tokenStart - 2]!))) {
      return false
    }
    if (
      tokenStart >= 2
      && PYTHON_STR_PREFIX_2_RE.test(text.slice(tokenStart - 2, tokenStart))
      && (tokenStart === 2 || !/[A-Za-z0-9_]/.test(text[tokenStart - 3]!))
    ) {
      return false
    }
  }
  return true
}

function applyQuoteToken(
  stack: QuoteFrame[],
  text: string,
  tokenStart: number,
  quoteIdx: number,
  bs: number,
  quoteChar: '"' | "'",
): void {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]!
    if (frame.quote === quoteChar && closesQuoteDepth(bs, frame.bsLen)) {
      stack.length = idx
      return
    }
  }
  if (quoteChar === "'" && isLikelyApostrophe(text, tokenStart, quoteIdx, bs)) return
  const bsLen = openingQuoteDepth(bs)
  if (bsLen !== -1) stack.push({ quote: quoteChar, bsLen })
}

function advanceQuoteTracker(tracker: QuoteTracker, text: string, target: number): void {
  let i = tracker.cursor
  const limit = Math.min(target, text.length)
  const stack = tracker.stack
  while (i < limit) {
    const ch = text[i]!
    if (ch === '\r' || ch === '\n') {
      stack.length = 0
      i += 1
      continue
    }
    if (ch === '\\') {
      let bs = 1
      while (i + bs < limit && text[i + bs] === '\\') bs += 1
      const quoteIdx = i + bs
      if (quoteIdx < limit && (text[quoteIdx] === '"' || text[quoteIdx] === "'")) {
        applyQuoteToken(stack, text, i, quoteIdx, bs, text[quoteIdx] as '"' | "'")
        i = quoteIdx + 1
        continue
      }
      i += bs
      continue
    }
    if (ch === '"' || ch === "'") {
      applyQuoteToken(stack, text, i, i, 0, ch)
    }
    i += 1
  }
  tracker.cursor = i
}

function enclosingDelimiterBackslashes(
  text: string,
  pos: number,
  bs: number,
  quoteChar: '"' | "'",
  tracker?: QuoteTracker,
  advanceTo = pos,
): number {
  if (tracker !== undefined) {
    let local: QuoteTracker
    if (tracker.cursor <= pos) {
      const safeAdvance = Math.min(advanceTo, pos)
      if (tracker.cursor < safeAdvance) advanceQuoteTracker(tracker, text, safeAdvance)
      local = { cursor: tracker.cursor, stack: tracker.stack.slice() }
    } else {
      local = createQuoteTracker()
    }
    advanceQuoteTracker(local, text, pos)
    for (let idx = local.stack.length - 1; idx >= 0; idx -= 1) {
      const frame = local.stack[idx]!
      if (frame.quote === quoteChar && closesQuoteDepth(bs, frame.bsLen)) {
        return frame.bsLen
      }
    }
  }
  if (bs % 2 === 0) return 0
  if (bs % 8 === 3) return 3
  return 1
}

function isEnclosingQuoteAt(
  text: string,
  quotePos: number,
  openQuote: string,
  tracker?: QuoteTracker,
  advanceTo = quotePos,
): boolean {
  let local: QuoteTracker
  if (tracker !== undefined && tracker.cursor <= quotePos) {
    const safeAdvance = Math.min(advanceTo, quotePos)
    if (tracker.cursor < safeAdvance) advanceQuoteTracker(tracker, text, safeAdvance)
    local = { cursor: tracker.cursor, stack: tracker.stack.slice() }
  } else {
    local = createQuoteTracker()
  }
  advanceQuoteTracker(local, text, quotePos)
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  for (let idx = local.stack.length - 1; idx >= 0; idx -= 1) {
    const frame = local.stack[idx]!
    if (frame.quote === quoteChar && closesQuoteDepth(bsLen, frame.bsLen)) return true
  }
  return false
}

function isEncodedClosingFollow(text: string, pos: number): boolean {
  if (pos >= text.length) return true
  if (CLOSING_QUOTE_FOLLOW_RE.test(text[pos]!)) return true
  if (text[pos] === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_CLOSING_HEX.has(hex)) return true
  }
  return false
}

function isEncodedQueryClosingFollow(text: string, pos: number): boolean {
  if (pos >= text.length) return true
  const ch = text[pos]!
  if (/[\s,;:})\]&#]/.test(ch)) return true
  if (ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_QUERY_CLOSING_HEX.has(hex)) return true
  }
  return false
}

function encodedOpensNextToken(text: string, pos: number): boolean {
  if (pos >= text.length) return false
  const ch = text[pos]!
  if (/[\s,;:})\]"'\\&#]/.test(ch)) return false
  if (ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_NON_NEXT_HEX.has(hex)) return false
  }
  return true
}

function decodePercentGap(raw: string): string {
  if (!raw.includes('%')) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw.replace(/%(?:20|09|0[AaDd]|2[Cc]|3[BbAaDdEe]|7[BbDd]|5[BbDd]|2[8927])/gi, m => decodeURIComponent(m))
  }
}

function scanQueryValueEnd(
  text: string,
  valueStart: number,
  tracker?: QuoteTracker,
  advanceTo = valueStart,
): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let queryTracker: QuoteTracker | undefined
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, 'raw')
        if (quotedEnd !== undefined) {
          const inner = text.slice(innerStart, quotedEnd.valueEnd)
          let enclosingOpen: boolean | undefined
          const getEnclosingOpen = (): boolean => {
            if (enclosingOpen === undefined) {
              if (tracker !== undefined && queryTracker === undefined) {
                if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
                queryTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
              }
              enclosingOpen = isEnclosingQuoteAt(text, valueEnd, openQuote, queryTracker, valueEnd)
            }
            return enclosingOpen
          }
          if (isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen, 'raw') === 'value') {
            valueEnd = quotedEnd.closeEnd
            continue
          }
        } else {
          let enclosingOpen: boolean | undefined
          const getEnclosingOpen = (): boolean => {
            if (enclosingOpen === undefined) {
              if (tracker !== undefined && queryTracker === undefined) {
                if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
                queryTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
              }
              enclosingOpen = isEnclosingQuoteAt(text, valueEnd, openQuote, queryTracker, valueEnd)
            }
            return enclosingOpen
          }
          const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, getEnclosingOpen, false)
          if (fallbackStart !== -1 && !QUERY_VALUE_BREAK.test(text[fallbackStart]!)) {
            valueEnd = fallbackStart
            continue
          }
        }
      }
    }
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        // Preserve the enclosing string's exact escaped quote delimiter (`\"`, `\'`, `\\\"`, etc.).
        const preserveBs = enclosingDelimiterBackslashes(
          text,
          valueEnd,
          bs,
          afterBs,
          queryTracker ?? tracker,
          queryTracker !== undefined ? valueEnd : advanceTo,
        )
        valueEnd += bs - preserveBs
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
        if (after === undefined || /[\s"'`<>{}.,;:]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanEncodedQueryValueEnd(
  text: string,
  valueStart: number,
  tracker?: QuoteTracker,
  advanceTo = valueStart,
): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let queryTracker: QuoteTracker | undefined
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, 'encoded')
        if (quotedEnd !== undefined) {
          const inner = text.slice(innerStart, quotedEnd.valueEnd)
          let enclosingOpen: boolean | undefined
          const getEnclosingOpen = (): boolean => {
            if (enclosingOpen === undefined) {
              if (tracker !== undefined && queryTracker === undefined) {
                if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
                queryTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
              }
              enclosingOpen = isEnclosingQuoteAt(text, valueEnd, openQuote, queryTracker, valueEnd)
            }
            return enclosingOpen
          }
          if (isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen, 'encoded') === 'value') {
            valueEnd = quotedEnd.closeEnd
            continue
          }
        } else {
          let enclosingOpen: boolean | undefined
          const getEnclosingOpen = (): boolean => {
            if (enclosingOpen === undefined) {
              if (tracker !== undefined && queryTracker === undefined) {
                if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
                queryTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
              }
              enclosingOpen = isEnclosingQuoteAt(text, valueEnd, openQuote, queryTracker, valueEnd)
            }
            return enclosingOpen
          }
          const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, getEnclosingOpen, false)
          if (fallbackStart !== -1 && !QUERY_VALUE_BREAK.test(text[fallbackStart]!)) {
            valueEnd = fallbackStart
            continue
          }
        }
      }
    }
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        const preserveBs = enclosingDelimiterBackslashes(
          text,
          valueEnd,
          bs,
          afterBs,
          queryTracker ?? tracker,
          queryTracker !== undefined ? valueEnd : advanceTo,
        )
        valueEnd += bs - preserveBs
        break
      }
      valueEnd += bs
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === undefined) break
      if (
        hex === '26' || hex === '23' || hex === '20' || hex === '09' || hex === '0a' || hex === '0d'
        || ((hex === '22' || hex === '27') && isEncodedQueryClosingFollow(text, valueEnd + 3))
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

function readQuoteDelimiter(text: string, pos: number): string {
  let bs = 0
  while (bs < 3 && text[pos + bs] === '\\') bs += 1
  const ch = text[pos + bs]
  if (ch === '"' || ch === "'") return text.slice(pos, pos + bs + 1)
  return ''
}

function scanQuotedEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  queryDelim?: 'raw' | 'encoded',
): { valueEnd: number; closeEnd: number } | undefined {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\r' || ch === '\n') return undefined
    if (queryDelim !== undefined) {
      if (ch === '&' || ch === '#') return undefined
      if (queryDelim === 'encoded' && ch === '%') {
        const hex = hexPairAt(text, j + 1)
        if (hex === '26' || hex === '23') return undefined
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
      if (bsLen === 0) {
        if (bs % 2 === 0) return { valueEnd: quotePos, closeEnd: quotePos + 1 }
        j = quotePos + 1
        continue
      }
      if (bsLen === 1) {
        // Single-escaped JSON (`\"`): closing quotes carry 1, 5, 9, ... backslashes (`\\\\\"`),
        // inner escaped quotes carry 3, 7, ... (`\\\"`), and even counts terminate the outer string.
        if (bs % 4 === 1) return { valueEnd: quotePos - 1, closeEnd: quotePos + 1 }
        if (bs % 4 === 3) {
          j = quotePos + 1
          continue
        }
        return undefined
      }
      if (bsLen === 2) {
        if (bs < 2) return undefined
        if (bs % 2 === 1 || bs % 8 === 6) {
          j = quotePos + 1
          continue
        }
        return { valueEnd: quotePos - 2, closeEnd: quotePos + 1 }
      }
      // Double-escaped JSON (`\\\"`): closing quotes carry 3, 11, ... backslashes,
      // inner escaped quotes carry 7, 15, ..., and lower-depth quotes terminate an outer string.
      if (bs % 8 === 3) return { valueEnd: quotePos - 3, closeEnd: quotePos + 1 }
      if (bs % 8 === 7) {
        j = quotePos + 1
        continue
      }
      return undefined
    }
    if (ch === quoteChar) {
      if (bsLen === 0) return { valueEnd: j, closeEnd: j + 1 }
      return undefined
    }
    j += 1
  }
  return undefined
}

function skipQueryAuthSpaces(text: string, pos: number): number {
  let next = pos
  while (next < text.length) {
    const ch = text[next]
    if (ch === ' ' || ch === '\t' || ch === '\u00a0' || ch === '+') {
      next += 1
      continue
    }
    if (ch === '%') {
      const hex = hexPairAt(text, next + 1)
      if (hex === '20' || hex === '09') {
        next += 3
        continue
      }
    }
    break
  }
  return next
}

function scanEncodedQuotedEnd(text: string, valueStart: number, quoteHex: '22' | '27', encoded: boolean): number | undefined {
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]!
    if (ch === '\r' || ch === '\n' || ch === '&' || ch === '#') return undefined
    if (ch === '%') {
      const hex = hexPairAt(text, j + 1)
      if (hex === undefined) {
        j += 1
        continue
      }
      if (hex === '0a' || hex === '0d' || (encoded && (hex === '26' || hex === '23'))) return undefined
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

function isAfterClosedString(text: string, pos: number, queryDelim?: 'raw' | 'encoded'): boolean {
  if (pos >= text.length) return true
  const ch = text[pos]!
  if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '"' || ch === "'" || ch === '\\') return true
  if (queryDelim === 'encoded' && ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_CLOSING_HEX.has(hex)) return true
  }
  return false
}

function startsWithQuotedKey(text: string, pos: number, openQuote: string, allowEquals = true): boolean {
  let i = pos
  const limit = Math.min(text.length, pos + 64)
  let hasWordChar = false
  while (i < limit) {
    const ch = text[i]!
    if (ch === '\\' || ch === '"' || ch === "'" || ch === '\r' || ch === '\n') break
    if (/[A-Za-z0-9_.-]/.test(ch)) {
      if (/[A-Za-z0-9_]/.test(ch)) hasWordChar = true
      i += 1
      continue
    }
    break
  }
  if (!hasWordChar || i === pos) return false
  if (!text.startsWith(openQuote, i)) return false
  let after = i + openQuote.length
  while (isHorizontalSpace(text[after])) after += 1
  return text[after] === ':' || (allowEquals && text[after] === '=')
}

function isKnownOuterFieldKey(key: string): boolean {
  return isSensitiveCredentialKey(key, 'keyValue') || UNQUOTED_NON_AUTH_KEYS.has(normalizeSensitiveKey(key))
}

function isValidOuterGapInner(
  inner: string,
  enclosingOpen: boolean,
  startsKey: boolean,
): boolean {
  if (!/\s/.test(inner)) {
    if (JSON_GAP_RE.test(inner) && STRUCTURAL_GAP_CHAR_RE.test(inner)) return true
    return PURE_GAP_PUNCT_RE.test(inner) && (enclosingOpen || startsKey || STRUCTURAL_GAP_CHAR_RE.test(inner))
  }
  if (startsKey || enclosingOpen) return true
  if (JSON_GAP_RE.test(inner) && STRUCTURAL_GAP_CHAR_RE.test(inner)) return true
  if (/[{}[\]]/.test(inner)) return true
  if (STRUCTURAL_GAP_CHAR_RE.test(inner) && /^[.!?;:]/.test(inner)) return true
  return false
}

function q2OpensFollowingString(
  text: string,
  inner: string,
  q2Close: number,
  openQuote: string,
  getEnclosingOpen: () => boolean,
  queryDelim?: 'raw' | 'encoded',
): { startsKey: boolean; opensString: boolean; opensToken: boolean } {
  if (startsWithQuotedKey(text, q2Close, openQuote)) {
    return { startsKey: true, opensString: true, opensToken: true }
  }
  if (q2Close >= text.length) {
    return { startsKey: false, opensString: false, opensToken: false }
  }
  if (text.startsWith(openQuote, q2Close)) {
    const afterEmpty = q2Close + openQuote.length
    const isEmptyString = getEnclosingOpen()
      && ((STRUCTURAL_GAP_CHAR_RE.test(inner) && JSON_GAP_RE.test(inner)) || TRAILING_ASSIGNMENT_IN_GAP_RE.test(inner))
      && isAfterClosedString(text, afterEmpty, queryDelim)
    return { startsKey: false, opensString: isEmptyString, opensToken: isEmptyString }
  }
  const nextCh = text[q2Close]!
  const nonNextRe = queryDelim !== undefined ? /[\s,;:})\]"'\\&#]/ : /[\s,;:})\]"'\\]/
  if (nonNextRe.test(nextCh)) {
    // Allow space-padded following string literals in structured containers (e.g. `["Basic x=", 502, " Bad Gateway"]`).
    if (isHorizontalSpace(nextCh) && STRUCTURAL_GAP_CHAR_RE.test(inner) && getEnclosingOpen()) {
      const q3 = scanQuotedEnd(text, q2Close, openQuote, queryDelim)
      if (q3 !== undefined) {
        const q3Inner = text.slice(q2Close, q3.valueEnd)
        if (
          q3Inner.trim() !== ''
          && !TRAILING_ASSIGNMENT_IN_GAP_RE.test(q3Inner)
          && isAfterClosedString(text, q3.closeEnd, queryDelim)
        ) {
          return { startsKey: false, opensString: true, opensToken: true }
        }
      }
    }
    return { startsKey: false, opensString: false, opensToken: false }
  }
  const q3 = scanQuotedEnd(text, q2Close, openQuote, queryDelim)
  if (q3 !== undefined) {
    const q3Inner = text.slice(q2Close, q3.valueEnd)
    const opensString = !TRAILING_ASSIGNMENT_IN_GAP_RE.test(q3Inner)
      && isAfterClosedString(text, q3.closeEnd, queryDelim)
    return { startsKey: false, opensString, opensToken: true }
  }
  return { startsKey: false, opensString: false, opensToken: true }
}

function isClosedOuterQuoteGap(
  text: string,
  inner: string,
  q2Close: number,
  openQuote: string,
  getEnclosingOpen: () => boolean,
  queryDelim?: 'raw' | 'encoded',
): 'gap' | 'opened-neighbor' | 'value' {
  if (inner.length === 0) return 'value'
  const startsClosing = CLOSING_QUOTE_FOLLOW_RE.test(inner[0]!)
  const lastCh = inner[inner.length - 1]!
  const endsOpening = OPENING_QUOTE_PRECEDE_RE.test(lastCh)
    || (openQuote === "'" && PYTHON_OPEN_PRECEDE_RE.test(inner))
  const trailingMatch = TRAILING_ASSIGNMENT_IN_GAP_RE.exec(inner)
  const hasTrailingAssignment = trailingMatch !== null
  if (!(startsClosing && endsOpening) && !hasTrailingAssignment) return 'value'
  const q2 = q2OpensFollowingString(text, inner, q2Close, openQuote, getEnclosingOpen, queryDelim)
  if (hasTrailingAssignment && !q2.startsKey && (q2.opensString || (q2.opensToken && getEnclosingOpen()))) {
    const trailingKey = trailingMatch[1]!
    const enclosingOpen = getEnclosingOpen()
    const knownOuterKey = isKnownOuterFieldKey(trailingKey)
    const gapPrefix = inner.slice(0, trailingMatch.index)
    const isPureGapPrefix = PURE_GAP_PREFIX_RE.test(gapPrefix)
    if (!startsClosing) {
      return (enclosingOpen || knownOuterKey) ? 'opened-neighbor' : 'value'
    }
    if (!isPureGapPrefix) {
      if (enclosingOpen) return 'gap'
      return knownOuterKey ? 'opened-neighbor' : 'value'
    }
    if (enclosingOpen || knownOuterKey || isValidOuterGapInner(inner, enclosingOpen, false)) {
      return 'gap'
    }
    return 'value'
  }
  if (startsClosing && endsOpening && q2.opensString) {
    const enclosingOpen = q2.startsKey ? false : getEnclosingOpen()
    if (isValidOuterGapInner(inner, enclosingOpen, q2.startsKey)) return 'gap'
    if (q2.startsKey && getEnclosingOpen()) return 'gap'
  }
  if (
    startsClosing
    && endsOpening
    && q2.opensToken
    && ((STRUCTURAL_GAP_CHAR_RE.test(inner) && JSON_GAP_RE.test(inner)) || /[{}[\]]/.test(inner))
    && getEnclosingOpen()
  ) {
    return 'gap'
  }
  return 'value'
}

function isAfterEncodedClosedString(text: string, pos: number, encoded: boolean): boolean {
  if (pos >= text.length) return true
  const ch = text[pos]!
  if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '"' || ch === "'" || ch === '\\') {
    return true
  }
  if (ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (
      hex !== undefined
      && (hex === '22' || hex === '27' || hex === '5c' || ENCODED_CLOSING_HEX.has(hex))
    ) {
      return true
    }
  }
  return !encoded && ch === '+'
}

function startsWithEncodedQuotedKey(text: string, pos: number, quoteHex: '22' | '27'): boolean {
  let i = pos
  const limit = Math.min(text.length, pos + 64)
  let hasWordChar = false
  while (i < limit) {
    const ch = text[i]!
    if (/[A-Za-z0-9_.-]/.test(ch)) {
      if (/[A-Za-z0-9_]/.test(ch)) hasWordChar = true
      i += 1
      continue
    }
    break
  }
  if (!hasWordChar || i === pos) return false
  if (text[i] !== '%' || hexPairAt(text, i + 1) !== quoteHex) return false
  let after = i + 3
  while (after < text.length) {
    if (isHorizontalSpace(text[after])) {
      after += 1
      continue
    }
    if (text[after] === '%') {
      const hex = hexPairAt(text, after + 1)
      if (hex === '20' || hex === '09') {
        after += 3
        continue
      }
    }
    break
  }
  if (text[after] === ':' || text[after] === '=') return true
  if (text[after] === '%') {
    const hex = hexPairAt(text, after + 1)
    return hex === '3a' || hex === '3d'
  }
  return false
}

function isEncodedClosedOuterQuoteGap(
  text: string,
  inner: string,
  q2Close: number,
  quoteHex: '22' | '27',
  encoded: boolean,
): 'gap' | 'opened-neighbor' | 'value' {
  if (inner.length === 0) return 'value'
  const startsClosing = CLOSING_QUOTE_FOLLOW_RE.test(inner[0]!)
  const lastCh = inner[inner.length - 1]!
  const endsOpening = OPENING_QUOTE_PRECEDE_RE.test(lastCh)
    || (quoteHex === '27' && PYTHON_OPEN_PRECEDE_RE.test(inner))
  const trailingMatch = TRAILING_ASSIGNMENT_IN_GAP_RE.exec(inner)
  const hasTrailingAssignment = trailingMatch !== null
  if (!(startsClosing && endsOpening) && !hasTrailingAssignment) return 'value'
  let startsKey = false
  let opensString = false
  if (startsWithEncodedQuotedKey(text, q2Close, quoteHex)) {
    startsKey = true
    opensString = true
  } else if (encodedOpensNextToken(text, q2Close)) {
    const q3 = scanEncodedQuotedEnd(text, q2Close, quoteHex, encoded)
    if (q3 !== undefined) {
      const q3Inner = decodePercentGap(text.slice(q2Close, q3 - 3))
      opensString = q3Inner !== ''
        && !TRAILING_ASSIGNMENT_IN_GAP_RE.test(q3Inner)
        && isAfterEncodedClosedString(text, q3, encoded)
    }
  }
  if (hasTrailingAssignment && !startsKey && opensString) {
    const knownOuterKey = isKnownOuterFieldKey(trailingMatch[1]!)
    const gapPrefix = inner.slice(0, trailingMatch.index)
    const isPureGapPrefix = PURE_GAP_PREFIX_RE.test(gapPrefix)
    if (!startsClosing || !isPureGapPrefix) return knownOuterKey ? 'opened-neighbor' : 'value'
    return (knownOuterKey || isValidOuterGapInner(inner, false, false)) ? 'gap' : 'value'
  }
  if (startsClosing && endsOpening && opensString && isValidOuterGapInner(inner, false, startsKey)) {
    return 'gap'
  }
  return 'value'
}

function unclosedQuotedFallbackStart(
  text: string,
  innerStart: number,
  getEnclosingOpen: () => boolean,
  encoded = false,
): number {
  if (innerStart >= text.length) return -1
  const first = text[innerStart]!
  if (first === '\r' || first === '\n' || first === '&' || first === '#') return -1
  if (encoded) {
    if (isEncodedClosingFollow(text, innerStart) && getEnclosingOpen()) return -1
    if (HARD_CLOSER_RE.test(first)) return -1
    if (first === '%') {
      const hex = hexPairAt(text, innerStart + 1)
      if (hex === undefined) return -1
      if (ENCODED_HARD_CLOSER_HEX.has(hex) || hex === '0a' || hex === '0d' || hex === '26' || hex === '23') {
        return -1
      }
      if (hex === '2c' || hex === '3a') {
        const afterSep = innerStart + 3
        if (afterSep >= text.length || isEncodedClosingFollow(text, afterSep)) return -1
        if (text[afterSep] === '&' || text[afterSep] === '#') return -1
        if (text[afterSep] === '%') {
          const nextHex = hexPairAt(text, afterSep + 1)
          if (nextHex === '26' || nextHex === '23') return -1
        }
        if (hex === '2c' && ENCODED_JSON_LITERAL_PREFIX_RE.test(text.slice(afterSep, afterSep + 32))) return -1
        if (ENCODED_OUTER_FIELD_START_RE.test(text.slice(afterSep, afterSep + 64))) return -1
        return afterSep
      }
    } else if (first === ',' || first === ':') {
      const afterSep = innerStart + 1
      if (afterSep >= text.length || isEncodedClosingFollow(text, afterSep)) return -1
      if (text[afterSep] === '&' || text[afterSep] === '#') return -1
      if (first === ',' && ENCODED_JSON_LITERAL_PREFIX_RE.test(text.slice(afterSep, afterSep + 32))) return -1
      if (ENCODED_OUTER_FIELD_START_RE.test(text.slice(afterSep, afterSep + 64))) return -1
      return afterSep
    }
    let tokStart = innerStart
    while (tokStart < text.length) {
      if (isHorizontalSpace(text[tokStart])) {
        tokStart += 1
        continue
      }
      if (text[tokStart] === '%') {
        const hex = hexPairAt(text, tokStart + 1)
        if (hex === '20' || hex === '09') {
          tokStart += 3
          continue
        }
      }
      break
    }
    if (tokStart >= text.length || isEncodedClosingFollow(text, tokStart)) return -1
    if (text[tokStart] === '&' || text[tokStart] === '#' || text[tokStart] === '"' || text[tokStart] === "'") return -1
    if (text[tokStart] === '%') {
      const hex = hexPairAt(text, tokStart + 1)
      if (hex === '26' || hex === '23' || hex === '22' || hex === '27') return -1
    }
    if (tokStart > innerStart && ENCODED_OUTER_FIELD_START_RE.test(text.slice(tokStart, tokStart + 64))) return -1
    return tokStart
  }
  if (CLOSING_QUOTE_FOLLOW_RE.test(first) && getEnclosingOpen()) return -1
  if (/[})\];>]/.test(first)) return -1
  if (/[.!?+/—–-]/.test(first)) {
    const afterPunct = innerStart + 1
    if (afterPunct >= text.length || CLOSING_QUOTE_FOLLOW_RE.test(text[afterPunct]!)) return -1
    return innerStart
  }
  if (first === ',' || first === ':') {
    const afterSep = innerStart + 1
    if (afterSep >= text.length || CLOSING_QUOTE_FOLLOW_RE.test(text[afterSep]!)) return -1
    if (text[afterSep] === '&' || text[afterSep] === '#' || text[afterSep] === '"' || text[afterSep] === "'") return -1
    if (first === ',' && JSON_LITERAL_PREFIX_RE.test(text.slice(afterSep, afterSep + 32))) return -1
    if (OUTER_FIELD_START_RE.test(text.slice(afterSep, afterSep + 64))) return -1
    return afterSep
  }
  let tokStart = innerStart
  while (isHorizontalSpace(text[tokStart])) tokStart += 1
  if (tokStart >= text.length) return -1
  if (tokStart > innerStart) {
    const ch = text[tokStart]!
    if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '&' || ch === '#' || ch === '"' || ch === "'") return -1
    if (OUTER_FIELD_START_RE.test(text.slice(tokStart, tokStart + 64))) return -1
  }
  return tokStart
}

function hasGluedRawTail(text: string, pos: number, queryDelim?: 'raw' | 'encoded'): boolean {
  if (pos >= text.length) return false
  const ch = text[pos]!
  if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '"' || ch === "'" || ch === '\\' || ch === '&' || ch === '#') {
    return false
  }
  if (queryDelim !== undefined && ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (
      hex === undefined
      || hex === '26' || hex === '23' || hex === '22' || hex === '27'
      || ENCODED_CLOSING_HEX.has(hex)
    ) {
      return false
    }
  }
  return true
}

function hasGluedEncodedTail(text: string, pos: number): boolean {
  if (pos >= text.length) return false
  const ch = text[pos]!
  if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '"' || ch === "'" || ch === '\\' || ch === '&' || ch === '#') {
    return false
  }
  if (ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (
      hex === undefined
      || hex === '26' || hex === '23' || hex === '22' || hex === '27'
      || ENCODED_CLOSING_HEX.has(hex)
    ) {
      return false
    }
  }
  return true
}

function extendGluedRawTail(
  text: string,
  start: number,
  openQuote: string,
  queryDelim: 'raw' | 'encoded' | undefined,
  getEnclosingOpen: () => boolean,
  tracker: QuoteTracker | undefined,
  advanceTo: number,
  scanTail: (pos: number, tailTracker: QuoteTracker | undefined) => number,
): number {
  let end = start
  let enclosingOpen: boolean | undefined
  let tailTracker: QuoteTracker | undefined
  const getTailTracker = (): QuoteTracker | undefined => {
    if (tracker === undefined) return undefined
    if (tailTracker === undefined) {
      const safeAdvance = Math.min(advanceTo, start)
      if (tracker.cursor < safeAdvance) advanceQuoteTracker(tracker, text, safeAdvance)
      tailTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
    }
    return tailTracker
  }
  while (end < text.length) {
    if (hasGluedRawTail(text, end, queryDelim)) {
      const nextEnd = scanTail(end, getTailTracker())
      if (nextEnd <= end) break
      end = nextEnd
      continue
    }
    if (text.startsWith(openQuote, end)) {
      const afterQ = end + openQuote.length
      if (enclosingOpen === undefined) enclosingOpen = getEnclosingOpen()
      if (enclosingOpen) {
        if (
          queryDelim !== undefined
          && (
            text[afterQ] === '&' || text[afterQ] === '#'
            || (queryDelim === 'encoded' && text[afterQ] === '%' && (hexPairAt(text, afterQ + 1) === '26' || hexPairAt(text, afterQ + 1) === '23'))
            || hasGluedRawTail(text, afterQ, queryDelim)
          )
        ) {
          end = afterQ
          continue
        }
        break
      }
      if (
        afterQ >= text.length
        || CLOSING_QUOTE_FOLLOW_RE.test(text[afterQ]!)
        || text[afterQ] === '&' || text[afterQ] === '#'
        || (openQuote.length > 1 && (text[afterQ] === '"' || text[afterQ] === "'"))
        || text.startsWith(openQuote, afterQ)
        || hasGluedRawTail(text, afterQ, queryDelim)
      ) {
        end = afterQ
        continue
      }
    }
    break
  }
  return end
}

function extendGluedEncodedTail(
  text: string,
  start: number,
  quoteHex: '22' | '27',
  scanTail: (pos: number) => number,
): number {
  let end = start
  while (end < text.length) {
    if (hasGluedEncodedTail(text, end)) {
      const nextEnd = scanTail(end)
      if (nextEnd <= end) break
      end = nextEnd
      continue
    }
    if (text[end] === '%' && hexPairAt(text, end + 1) === quoteHex) {
      const afterQ = end + 3
      const nextCh = text[afterQ]
      const nextHex = nextCh === '%' ? hexPairAt(text, afterQ + 1) : undefined
      if (
        afterQ >= text.length
        || nextCh === '&' || nextCh === '#'
        || nextHex === '26' || nextHex === '23' || nextHex === quoteHex
        || hasGluedEncodedTail(text, afterQ)
      ) {
        end = afterQ
        continue
      }
    }
    break
  }
  return end
}

function isAlreadyRedactedQueryValue(text: string, valueStart: number, encoded: boolean): boolean {
  if (!text.startsWith('[hidden]', valueStart)) return false
  const after = valueStart + 8
  if (after >= text.length) return true
  const ch = text[after]!
  if (QUERY_VALUE_BREAK.test(ch) || ch === ')') return true
  if (ch === ',' && isHorizontalSpace(text[after + 1])) return true
  if (encoded && ch === '%') {
    const hex = hexPairAt(text, after + 1)
    if (
      hex === '26' || hex === '23' || hex === '20' || hex === '09' || hex === '0a' || hex === '0d'
      || ((hex === '22' || hex === '27') && isEncodedQueryClosingFollow(text, after + 3))
    ) {
      return true
    }
    if (hex === '2c') {
      const afterComma = after + 3
      if (isHorizontalSpace(text[afterComma])) return true
      if (text[afterComma] === '%') {
        const nextHex = hexPairAt(text, afterComma + 1)
        if (nextHex === '20' || nextHex === '09') return true
      }
    }
  }
  return false
}

function scanQueryAuthParamValueEnd(
  text: string,
  valueStart: number,
  encoded: boolean,
  tracker?: QuoteTracker,
  advanceTo = valueStart,
): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch) || ch === ',' || ch === '+') break
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        const preserveBs = enclosingDelimiterBackslashes(text, valueEnd, bs, afterBs, tracker, advanceTo)
        valueEnd += bs - preserveBs
        break
      }
      valueEnd += bs
      continue
    }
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

function scanSingleQueryAuthParam(
  text: string,
  pos: number,
  encoded: boolean,
  getTracker?: () => QuoteTracker | undefined,
): number {
  const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(pos, pos + 48))
  if (nameMatch === null) return -1
  const eqPos = skipQueryAuthSpaces(text, pos + nameMatch[0].length)
  let afterEq: number
  if (text[eqPos] === '=') {
    afterEq = eqPos + 1
  } else if (text[eqPos] === '%' && hexPairAt(text, eqPos + 1) === '3d') {
    afterEq = eqPos + 3
  } else {
    return -1
  }
  const valStart = skipQueryAuthSpaces(text, afterEq)
  if (valStart >= text.length) return -1
  const hasSpaceAfterEq = valStart > afterEq
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    if (startsWithQuotedKey(text, innerStart, openQuote, hasSpaceAfterEq)) return -1
    const queryDelim = encoded ? 'encoded' : 'raw'
    let enclosingOpen: boolean | undefined
    const getEnclosingOpen = (): boolean => {
      if (enclosingOpen === undefined) {
        enclosingOpen = isEnclosingQuoteAt(text, valStart, openQuote, getTracker?.(), pos)
      }
      return enclosingOpen
    }
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, queryDelim)
    if (quotedEnd !== undefined) {
      const inner = text.slice(innerStart, quotedEnd.valueEnd)
      const verdict = isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen, queryDelim)
      if (verdict === 'gap') return valStart
      if (verdict === 'value') {
        return extendGluedRawTail(
          text,
          quotedEnd.closeEnd,
          openQuote,
          queryDelim,
          getEnclosingOpen,
          getTracker?.(),
          pos,
          (tailPos, tailTracker) => scanQueryAuthParamValueEnd(text, tailPos, encoded, tailTracker, tailPos),
        )
      }
    }
    const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, getEnclosingOpen, false)
    if (fallbackStart === -1) return valStart
    const unquotedEnd = scanQueryAuthParamValueEnd(text, fallbackStart, encoded, getTracker?.(), pos)
    return unquotedEnd > fallbackStart ? unquotedEnd : valStart
  }
  if (text[valStart] === '%') {
    const quoteHex = hexPairAt(text, valStart + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = valStart + 3
      if (startsWithEncodedQuotedKey(text, innerStart, quoteHex)) return -1
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) {
        const inner = decodePercentGap(text.slice(innerStart, quotedEnd - 3))
        const verdict = isEncodedClosedOuterQuoteGap(text, inner, quotedEnd, quoteHex, encoded)
        if (verdict === 'gap') return valStart
        if (verdict === 'value') {
          return extendGluedEncodedTail(
            text,
            quotedEnd,
            quoteHex,
            tailPos => scanQueryAuthParamValueEnd(text, tailPos, encoded, getTracker?.(), pos),
          )
        }
      }
      const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, () => false, true)
      if (fallbackStart === -1) return valStart
      const unquotedEnd = scanQueryAuthParamValueEnd(text, fallbackStart, encoded, getTracker?.(), pos)
      return unquotedEnd > fallbackStart ? unquotedEnd : valStart
    }
  }
  if (hasSpaceAfterEq) return -1
  if (startsWithNextHeader(text.slice(valStart, valStart + 48))) return -1
  const ch = text[valStart]!
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded, getTracker?.(), pos)
  if (end <= valStart || text[end - 1] === ':') return -1
  return end
}

function scanQueryAuthParamListEnd(
  text: string,
  start: number,
  encoded: boolean,
  tracker?: QuoteTracker,
  advanceTo = start,
): number {
  let paramTracker: QuoteTracker | undefined
  const getParamTracker = (): QuoteTracker | undefined => {
    if (tracker === undefined) return undefined
    if (paramTracker === undefined) {
      if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
      paramTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
    }
    return paramTracker
  }
  const firstEnd = scanSingleQueryAuthParam(text, start, encoded, getParamTracker)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length) {
    let next = skipQueryAuthSpaces(text, cursor)
    if (text[next] === ',') {
      next += 1
    } else if (text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      next += 3
    } else {
      break
    }
    next = skipQueryAuthSpaces(text, next)
    const nextEnd = scanSingleQueryAuthParam(text, next, encoded, getParamTracker)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function scanQueryQuotedValueEnd(
  text: string,
  start: number,
  encoded: boolean,
  tracker?: QuoteTracker,
  advanceTo = start,
): number {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    const queryDelim = encoded ? 'encoded' : 'raw'
    let enclosingOpen: boolean | undefined
    const getEnclosingOpen = (): boolean => {
      if (enclosingOpen === undefined) {
        enclosingOpen = isEnclosingQuoteAt(text, start, openQuote, tracker, advanceTo)
      }
      return enclosingOpen
    }
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, queryDelim)
    if (quotedEnd !== undefined) {
      const inner = text.slice(innerStart, quotedEnd.valueEnd)
      const verdict = isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen, queryDelim)
      if (verdict === 'gap') return start
      if (verdict === 'value') {
        return extendGluedRawTail(
          text,
          quotedEnd.closeEnd,
          openQuote,
          queryDelim,
          getEnclosingOpen,
          tracker,
          advanceTo,
          (tailPos, tailTracker) => (encoded
            ? scanEncodedQueryValueEnd(text, tailPos, tailTracker, tailPos)
            : scanQueryValueEnd(text, tailPos, tailTracker, tailPos)),
        )
      }
    }
    const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, getEnclosingOpen, false)
    if (fallbackStart === -1) return start
    const fallbackEnd = encoded
      ? scanEncodedQueryValueEnd(text, fallbackStart, tracker, advanceTo)
      : scanQueryValueEnd(text, fallbackStart, tracker, advanceTo)
    return fallbackEnd > fallbackStart ? fallbackEnd : start
  }
  if (text[start] === '%') {
    const quoteHex = hexPairAt(text, start + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = start + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) {
        const inner = decodePercentGap(text.slice(innerStart, quotedEnd - 3))
        const verdict = isEncodedClosedOuterQuoteGap(text, inner, quotedEnd, quoteHex, encoded)
        if (verdict === 'gap') return start
        if (verdict === 'value') {
          return extendGluedEncodedTail(
            text,
            quotedEnd,
            quoteHex,
            tailPos => (encoded
              ? scanEncodedQueryValueEnd(text, tailPos, tracker, advanceTo)
              : scanQueryValueEnd(text, tailPos, tracker, advanceTo)),
          )
        }
      }
      const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, () => false, true)
      if (fallbackStart === -1) return start
      const fallbackEnd = encoded
        ? scanEncodedQueryValueEnd(text, fallbackStart, tracker, advanceTo)
        : scanQueryValueEnd(text, fallbackStart, tracker, advanceTo)
      return fallbackEnd > fallbackStart ? fallbackEnd : start
    }
  }
  return start
}

function scanQueryAuthPayloadEnd(
  text: string,
  start: number,
  isAuthKey: boolean,
  encoded: boolean,
  tracker?: QuoteTracker,
  advanceTo = start,
): number {
  if (start >= text.length) return start
  if (isAuthKey) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded, tracker, advanceTo)
    if (paramEnd > start) return paramEnd
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded, tracker, advanceTo)
  if (quotedEnd > start) return quotedEnd
  return encoded
    ? scanEncodedQueryValueEnd(text, start, tracker, advanceTo)
    : scanQueryValueEnd(text, start, tracker, advanceTo)
}

function scanQueryAuthValueEnd(
  text: string,
  valueStart: number,
  isAuthKey: boolean,
  encoded: boolean,
  tracker?: QuoteTracker,
): number {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded, tracker, valueStart)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded
    ? scanEncodedQueryValueEnd(text, valueStart, tracker, valueStart)
    : scanQueryValueEnd(text, valueStart, tracker, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd]!)) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart]!)) {
    const schemeLower = text.slice(valueStart, schemeEnd).toLowerCase()
    if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthKey && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
      const afterSep = skipQueryAuthSpaces(text, schemeEnd)
      if (afterSep > schemeEnd) {
        const allowParamList = isAuthKey || schemeLower === 'bearer' || schemeLower === 'basic'
        const payloadEnd = scanQueryAuthPayloadEnd(text, afterSep, allowParamList, encoded, tracker, valueStart)
        if (payloadEnd > afterSep) return Math.max(baseEnd, payloadEnd)
      }
    }
  }
  return baseEnd
}

function redactEncodedQueryCredentials(text: string): string {
  if (!text.includes('%')) return text
  const tracker = createQuoteTracker()
  let out = ''
  let copied = 0
  let i = 0
  while (i < text.length) {
    if (text[i] !== '%') {
      i += 1
      continue
    }
    const boundaryHex = hexPairAt(text, i + 1)
    if (boundaryHex !== '3f' && boundaryHex !== '26' && boundaryHex !== '23') {
      i += 1
      continue
    }
    let keyStart = i + 3
    if (boundaryHex === '26' && text.slice(keyStart, keyStart + 3).toLowerCase() === 'amp') {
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
    const valueStart = skipEncodedWhitespace(text, afterEq)
    if (isAlreadyRedactedQueryValue(text, valueStart, true)) {
      i = valueStart + 8
      continue
    }
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, true, tracker)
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

function redactQueryCredentials(text: string): { text: string; keySpans: Array<readonly [number, number]> } {
  const tracker = createQuoteTracker()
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
    const valueStart = skipWhitespace(text, eqPos + 1)
    if (isAlreadyRedactedQueryValue(text, valueStart, false)) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      i = valueStart + 8
      continue
    }
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, false, tracker)
    if (valueEnd > valueStart) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
    } else {
      const openQuote = readQuoteDelimiter(text, valueStart)
      if (
        valueStart >= text.length
        || text[valueStart] === ')'
        || (openQuote !== ''
          ? isEnclosingQuoteAt(text, valueStart, openQuote, tracker, valueStart)
          : QUERY_VALUE_BREAK.test(text[valueStart]!))
      ) {
        keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      }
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
  for (const [start, end] of spans) {
    if (offset >= start && offset < end) return true
  }
  return false
}

function scanUnquotedKeyValueEnd(
  text: string,
  valueStart: number,
  isCookie: boolean,
  tracker?: QuoteTracker,
  advanceTo = valueStart,
): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  let cookieTracker: QuoteTracker | undefined
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (isCookie && valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        let enclosingOpen: boolean | undefined
        const getEnclosingOpen = (): boolean => {
          if (enclosingOpen === undefined) {
            if (tracker !== undefined && cookieTracker === undefined) {
              if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
              cookieTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
            }
            enclosingOpen = isEnclosingQuoteAt(text, valueEnd, openQuote, cookieTracker, valueEnd)
          }
          return enclosingOpen
        }
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
        if (quotedEnd !== undefined) {
          const inner = text.slice(innerStart, quotedEnd.valueEnd)
          const verdict = isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen)
          if (verdict === 'gap') break
          if (verdict === 'value') {
            valueEnd = extendGluedRawTail(
              text,
              quotedEnd.closeEnd,
              openQuote,
              undefined,
              getEnclosingOpen,
              cookieTracker ?? tracker,
              cookieTracker !== undefined ? valueEnd : advanceTo,
              (tailPos, tailTracker) => scanUnquotedKeyValueEnd(text, tailPos, false, tailTracker, tailPos),
            )
            continue
          }
          const trailingMatch = TRAILING_ASSIGNMENT_IN_GAP_RE.exec(inner)
          if (trailingMatch !== null && trailingMatch.index > 0) {
            let prefixEnd = trailingMatch.index
            while (prefixEnd > 0 && (inner[prefixEnd - 1] === ',' || inner[prefixEnd - 1] === ';' || isHorizontalSpace(inner[prefixEnd - 1]))) {
              prefixEnd -= 1
            }
            if (prefixEnd > 0) {
              valueEnd = innerStart + prefixEnd
              break
            }
          }
        }
        const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, getEnclosingOpen, false)
        if (fallbackStart === -1 || KEY_VALUE_BREAK.test(text[fallbackStart]!)) break
        valueEnd = fallbackStart
        continue
      }
    }
    if (KEY_VALUE_BREAK.test(ch)) break
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        // Preserve the enclosing string's exact escaped quote delimiter (`\"`, `\'`, `\\\"`, etc.).
        const preserveBs = enclosingDelimiterBackslashes(
          text,
          valueEnd,
          bs,
          afterBs,
          cookieTracker ?? tracker,
          cookieTracker !== undefined ? valueEnd : advanceTo,
        )
        valueEnd += bs - preserveBs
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
          let next = valueEnd + 1
          while (text[next] === ' ' || text[next] === '\t') next += 1
          if (COOKIE_PAIR_START_RE.test(text.slice(next, next + 128))) {
            valueEnd = next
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

function scanNestedQuotedValueEnd(
  text: string,
  quotePos: number,
  openQuote: string,
  tracker?: QuoteTracker,
  advanceTo = quotePos,
  queryDelim?: 'raw' | 'encoded',
): number {
  const innerStart = quotePos + openQuote.length
  let enclosingOpen: boolean | undefined
  const getEnclosingOpen = (): boolean => {
    if (enclosingOpen === undefined) {
      enclosingOpen = isEnclosingQuoteAt(text, quotePos, openQuote, tracker, advanceTo)
    }
    return enclosingOpen
  }
  const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, queryDelim)
  if (quotedEnd !== undefined) {
    const inner = text.slice(innerStart, quotedEnd.valueEnd)
    const verdict = isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen, queryDelim)
    if (verdict === 'gap') return -1
    if (verdict === 'value') {
      return extendGluedRawTail(
        text,
        quotedEnd.closeEnd,
        openQuote,
        queryDelim,
        getEnclosingOpen,
        tracker,
        advanceTo,
        (tailPos, tailTracker) => (queryDelim !== undefined
          ? scanQueryAuthParamValueEnd(text, tailPos, queryDelim === 'encoded', tailTracker, tailPos)
          : scanUnquotedKeyValueEnd(text, tailPos, false, tailTracker, tailPos)),
      )
    }
    const trailingMatch = TRAILING_ASSIGNMENT_IN_GAP_RE.exec(inner)
    if (trailingMatch !== null && trailingMatch.index > 0) {
      let prefixEnd = trailingMatch.index
      while (prefixEnd > 0 && (inner[prefixEnd - 1] === ',' || inner[prefixEnd - 1] === ';' || isHorizontalSpace(inner[prefixEnd - 1]))) {
        prefixEnd -= 1
      }
      if (prefixEnd > 0) return innerStart + prefixEnd
    }
  }
  const fallbackStart = unclosedQuotedFallbackStart(text, innerStart, getEnclosingOpen, false)
  if (fallbackStart === -1) return -1
  const unquotedEnd = queryDelim !== undefined
    ? scanQueryAuthParamValueEnd(text, fallbackStart, queryDelim === 'encoded', tracker, advanceTo)
    : scanUnquotedKeyValueEnd(text, fallbackStart, false, tracker, advanceTo)
  return unquotedEnd > fallbackStart ? unquotedEnd : -1
}

function scanSingleAuthParam(
  text: string,
  pos: number,
  getTracker?: () => QuoteTracker | undefined,
): number {
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch === null) return -1
  const eqIdx = keyMatch[0].indexOf('=')
  const valStart = pos + keyMatch[0].length
  if (valStart >= text.length) return -1
  const hasSpaceAfterEq = keyMatch[0].length > eqIdx + 1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    if (startsWithQuotedKey(text, valStart + openQuote.length, openQuote, hasSpaceAfterEq)) return -1
    return scanNestedQuotedValueEnd(text, valStart, openQuote, getTracker?.(), pos)
  }
  if (hasSpaceAfterEq) return -1
  if (startsWithNextHeader(text.slice(valStart, valStart + 48))) return -1
  const ch = text[valStart]!
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return -1
  const end = scanUnquotedKeyValueEnd(text, valStart, false, getTracker?.(), pos)
  if (end <= valStart || text[end - 1] === ':') return -1
  return end
}

function scanAuthParamListEnd(
  text: string,
  start: number,
  tracker?: QuoteTracker,
  advanceTo = start,
): number {
  let paramTracker: QuoteTracker | undefined
  const getParamTracker = (): QuoteTracker | undefined => {
    if (tracker === undefined) return undefined
    if (paramTracker === undefined) {
      if (tracker.cursor < advanceTo) advanceQuoteTracker(tracker, text, advanceTo)
      paramTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
    }
    return paramTracker
  }
  const firstEnd = scanSingleAuthParam(text, start, getParamTracker)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length) {
    let next = cursor
    while (text[next] === ' ' || text[next] === '\t') next += 1
    if (text[next] !== ',') break
    next += 1
    while (text[next] === ' ' || text[next] === '\t') next += 1
    const nextEnd = scanSingleAuthParam(text, next, getParamTracker)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function scanAuthPayloadEnd(
  text: string,
  start: number,
  tracker?: QuoteTracker,
  advanceTo = start,
): number {
  if (start >= text.length) return start
  const paramEnd = scanAuthParamListEnd(text, start, tracker, advanceTo)
  if (paramEnd > start) return paramEnd
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const nestedEnd = scanNestedQuotedValueEnd(text, start, openQuote, tracker, advanceTo)
    return nestedEnd > start ? nestedEnd : start
  }
  return Math.max(
    scanUnquotedKeyValueEnd(text, start, false, tracker, advanceTo),
    scanNestedQuotedAssignmentEnd(text, start, tracker, advanceTo),
  )
}

function scanKeyValueEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  normalizedKey: string,
  tracker?: QuoteTracker,
): { valueEnd: number; closeEnd: number; quoted: boolean } {
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  if (openQuote !== '') {
    const quotePos = valueStart - openQuote.length
    let enclosingOpen: boolean | undefined
    const getEnclosingOpen = (): boolean => {
      if (enclosingOpen === undefined) {
        enclosingOpen = isEnclosingQuoteAt(text, quotePos, openQuote, tracker, quotePos)
      }
      return enclosingOpen
    }
    const quotedEnd = scanQuotedEnd(text, valueStart, openQuote)
    if (quotedEnd !== undefined) {
      const inner = text.slice(valueStart, quotedEnd.valueEnd)
      const verdict = isClosedOuterQuoteGap(text, inner, quotedEnd.closeEnd, openQuote, getEnclosingOpen)
      if (verdict === 'gap') {
        return { valueEnd: valueStart, closeEnd: valueStart, quoted: false }
      }
      if (verdict === 'value') {
        const hasAdjacentQuote = text.startsWith(openQuote, quotedEnd.closeEnd) && !getEnclosingOpen()
        if (hasGluedRawTail(text, quotedEnd.closeEnd) || hasAdjacentQuote) {
          const tailEnd = extendGluedRawTail(
            text,
            quotedEnd.closeEnd,
            openQuote,
            undefined,
            getEnclosingOpen,
            tracker,
            quotePos,
            (tailPos, tailTracker) => scanUnquotedKeyValueEnd(text, tailPos, false, tailTracker, tailPos),
          )
          if (tailEnd >= quotedEnd.closeEnd + openQuote.length && text.slice(tailEnd - openQuote.length, tailEnd) === openQuote) {
            return { valueEnd: tailEnd - openQuote.length, closeEnd: tailEnd, quoted: true }
          }
          return { valueEnd: tailEnd, closeEnd: tailEnd, quoted: false }
        }
        return { valueEnd: quotedEnd.valueEnd, closeEnd: quotedEnd.closeEnd, quoted: true }
      }
      const trailingMatch = TRAILING_ASSIGNMENT_IN_GAP_RE.exec(inner)
      if (trailingMatch !== null && trailingMatch.index > 0) {
        let prefixLen = trailingMatch.index
        while (prefixLen > 0 && (inner[prefixLen - 1] === ',' || inner[prefixLen - 1] === ';' || isHorizontalSpace(inner[prefixLen - 1]))) {
          prefixLen -= 1
        }
        if (prefixLen > 0) {
          const prefixEnd = valueStart + prefixLen
          return { valueEnd: prefixEnd, closeEnd: prefixEnd, quoted: false }
        }
      }
    } else {
      const fallbackStart = unclosedQuotedFallbackStart(text, valueStart, getEnclosingOpen, false)
      if (fallbackStart === -1) {
        return { valueEnd: valueStart, closeEnd: valueStart, quoted: false }
      }
      const valueEnd = scanUnquotedKeyValueEnd(text, fallbackStart, isCookie, tracker, valueStart)
      return valueEnd > fallbackStart
        ? { valueEnd, closeEnd: valueEnd, quoted: false }
        : { valueEnd: valueStart, closeEnd: valueStart, quoted: false }
    }
  }
  const valueEnd = scanUnquotedKeyValueEnd(text, valueStart, isCookie, tracker, valueStart)
  return { valueEnd, closeEnd: valueEnd, quoted: false }
}

const NESTED_ASSIGNMENT_PREFIX_RE = /[ \t\u00A0]*([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=][ \t\u00A0]*/y
function scanNestedQuotedAssignmentEnd(
  text: string,
  start: number,
  tracker?: QuoteTracker,
  advanceTo = start,
  queryDelim?: 'raw' | 'encoded',
): number {
  NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = start
  const prefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
  if (prefix === null) return -1
  const quotePos = start + prefix[0].length
  const openQuote = readQuoteDelimiter(text, quotePos)
  if (openQuote === '') return -1
  const sepIdx = Math.max(prefix[0].indexOf('='), prefix[0].indexOf(':'))
  const hasSpaceAfterSep = prefix[0].length > sepIdx + 1
  if (startsWithQuotedKey(text, quotePos + openQuote.length, openQuote, hasSpaceAfterSep)) return -1
  return scanNestedQuotedValueEnd(text, quotePos, openQuote, tracker, advanceTo, queryDelim)
}
const BEARER_PREFIX_RE = /(?:(?<![A-Za-z0-9_])|(?<=%(?:3[DdAa]|20|09|0[AaDd]|22|27)))(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+/gi
const RAW_AUTH_QUERY_PREFIX_RE = /(?:[?&#]|&amp;)(?:proxy[-_]?)?authorization[ \t\u00A0]*=[ \t\u00A0]*$/i
const ENCODED_AUTH_QUERY_PREFIX_RE = /%(?:3[Ff]|26|23)(?:amp(?:%3[Bb]|;))?(?:proxy(?:[-_]|%5[Ff]|%2[Dd])?)?authorization(?:[ \t\u00A0]|%20|%09|%0[AaDd])*%3[Dd](?:[ \t\u00A0]|%20|%09|%0[AaDd])*$/i
const AUTH_HEADER_PREFIX_RE = /(?:^|[\s,{(["'])((?:\\{0,3}["'])?)(?:proxy[-_]?)?authorization\1[ \t\u00A0]*[:=][ \t\u00A0]*(?:\\{0,3}["'])?$/i
function scanSingleEncodedQuotedAuthParam(
  text: string,
  pos: number,
  getTracker: () => QuoteTracker | undefined,
): number {
  const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(pos, pos + 48))
  if (nameMatch === null) return -1
  const eqPos = skipQueryAuthSpaces(text, pos + nameMatch[0].length)
  let afterEq: number
  if (text[eqPos] === '=') {
    afterEq = eqPos + 1
  } else if (text[eqPos] === '%' && hexPairAt(text, eqPos + 1) === '3d') {
    afterEq = eqPos + 3
  } else {
    return -1
  }
  const valStart = skipQueryAuthSpaces(text, afterEq)
  if (valStart >= text.length) return -1
  const hasRawQuote = readQuoteDelimiter(text, valStart) !== ''
  const hasEncodedQuote = text[valStart] === '%' && (hexPairAt(text, valStart + 1) === '22' || hexPairAt(text, valStart + 1) === '27')
  if (!hasRawQuote && !hasEncodedQuote) return -1
  return scanSingleQueryAuthParam(text, pos, true, getTracker)
}
function scanBearerQuotedAssignmentListEnd(
  text: string,
  start: number,
  querySep: boolean,
  tracker: QuoteTracker,
  encoded = false,
): number {
  const queryDelim = querySep ? (encoded ? 'encoded' : 'raw') : undefined
  let listTracker: QuoteTracker | undefined
  const getListTracker = (): QuoteTracker => {
    if (listTracker === undefined) {
      if (tracker.cursor < start) advanceQuoteTracker(tracker, text, start)
      listTracker = { cursor: tracker.cursor, stack: tracker.stack.slice() }
    }
    return listTracker
  }
  let end = scanNestedQuotedAssignmentEnd(text, start, tracker, start, queryDelim)
  if (end <= start && encoded) {
    end = scanSingleEncodedQuotedAuthParam(text, start, getListTracker)
  }
  if (end <= start) return -1
  let committedEnd = end
  let cursor = end
  while (cursor < text.length) {
    let next = cursor
    if (querySep) {
      next = skipQueryAuthSpaces(text, next)
    } else {
      while (isHorizontalSpace(text[next])) next += 1
    }
    if (text[next] === ',') {
      next += 1
    } else if (querySep && text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      next += 3
    } else {
      break
    }
    if (querySep) {
      next = skipQueryAuthSpaces(text, next)
    } else {
      while (isHorizontalSpace(text[next])) next += 1
    }
    const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(next, next + 48))
    const keyName = nameMatch?.[0]
    let nextEnd = scanNestedQuotedAssignmentEnd(text, next, getListTracker(), next, queryDelim)
    if (nextEnd <= next) {
      nextEnd = querySep
        ? scanSingleQueryAuthParam(text, next, encoded, getListTracker)
        : scanSingleAuthParam(text, next, getListTracker)
    }
    if (nextEnd <= next) break
    cursor = nextEnd
    if (keyName !== undefined && UNQUOTED_NON_AUTH_KEYS.has(normalizeSensitiveKey(keyName))) {
      const skippedSlice = text.slice(next, nextEnd)
      if (/\b(?:bearer|basic)\b/i.test(skippedSlice)) break
      continue
    }
    committedEnd = cursor
  }
  return committedEnd
}
function redactBearerNestedAssignments(text: string): string {
  BEARER_PREFIX_RE.lastIndex = 0
  const tracker = createQuoteTracker()
  let out = ''
  let copied = 0
  for (let match = BEARER_PREFIX_RE.exec(text); match !== null; match = BEARER_PREFIX_RE.exec(text)) {
    const start = match.index + match[0].length
    const leftSlice = text.slice(Math.max(0, match.index - 80), match.index)
    const hasPercentSep = match[0].includes('%')
    const querySep = match[0].includes('+') || hasPercentSep
    let end: number
    if (RAW_AUTH_QUERY_PREFIX_RE.test(leftSlice)) {
      end = Math.max(
        scanQueryAuthParamListEnd(text, start, false, tracker, start),
        scanBearerQuotedAssignmentListEnd(text, start, true, tracker, hasPercentSep),
      )
    } else if (ENCODED_AUTH_QUERY_PREFIX_RE.test(leftSlice)) {
      end = Math.max(
        scanQueryAuthParamListEnd(text, start, true, tracker, start),
        scanBearerQuotedAssignmentListEnd(text, start, true, tracker, true),
      )
    } else if (AUTH_HEADER_PREFIX_RE.test(leftSlice)) {
      end = Math.max(
        scanAuthParamListEnd(text, start, tracker, start),
        scanBearerQuotedAssignmentListEnd(text, start, querySep, tracker, hasPercentSep),
      )
    } else {
      end = scanBearerQuotedAssignmentListEnd(text, start, querySep, tracker, hasPercentSep)
    }
    if (end <= start) continue
    out += text.slice(copied, match.index) + match[0] + '[hidden]'
    copied = end
    BEARER_PREFIX_RE.lastIndex = end
  }
  return copied === 0 ? text : out + text.slice(copied)
}
function redactKeyValueCredentials(
  text: string,
  keySpans: ReadonlyArray<readonly [number, number]>,
  preserveSchemeBeforeNewline = false,
): string {
  const placeholderSpans = atomicPlaceholderSpans(text)
  const tracker = createQuoteTracker()
  KEY_VALUE_CANDIDATE_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = KEY_VALUE_CANDIDATE_RE.exec(text)) !== null) {
    const keyStart = match.index + match[1]!.length
    const rawKey = match[2]!
    const openQuote = match[3] ?? ''
    if (!isSensitiveCredentialKey(rawKey, 'keyValue')) continue
    if (keySpans.length > 0 && insideAnySpan(keySpans, keyStart)) continue
    if (placeholderSpans.length > 0 && insideAnySpan(placeholderSpans, keyStart)) continue
    const normalizedKey = normalizeSensitiveKey(rawKey)
    const isAuthHeader = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueStart = match.index + match[0].length
    if (openQuote === '' && startsWithNextHeader(text.slice(valueStart, valueStart + 48))) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
    }
    let authSchemePrefix = ''
    let valueEnd = valueStart
    let quoted = false
    let scannedCloseEnd = valueStart
    if (openQuote === '' && isAuthHeader && (text[valueStart] === '\n' || text[valueStart] === '\r')) {
      const afterNl = text[valueStart] === '\r' && text[valueStart + 1] === '\n' ? valueStart + 2 : valueStart + 1
      let foldStart = afterNl
      while (isHorizontalSpace(text[foldStart])) foldStart += 1
      const hasIndent = foldStart > afterNl
      if (
        foldStart < text.length
        && text[foldStart] !== '\n'
        && text[foldStart] !== '\r'
        && !startsWithNextHeader(text.slice(foldStart, foldStart + 48))
      ) {
        const foldWordEnd = scanUnquotedKeyValueEnd(text, foldStart, false, tracker, foldStart)
        const foldWordRaw = text.slice(foldStart, foldWordEnd)
        const foldWord = foldWordRaw.toLowerCase()
        if (foldWordEnd > foldStart && foldWord !== '[hidden]') {
          if (KNOWN_AUTH_SCHEMES.has(foldWord) || (hasIndent && AUTH_SCHEME_TOKEN_RE.test(foldWordRaw))) {
            let afterFoldSpace = foldWordEnd
            while (isHorizontalSpace(text[afterFoldSpace])) afterFoldSpace += 1
            if (afterFoldSpace > foldWordEnd && !startsWithNextHeader(text.slice(afterFoldSpace, afterFoldSpace + 48))) {
              const nextEnd = scanAuthPayloadEnd(text, afterFoldSpace, tracker, foldStart)
              if (nextEnd > afterFoldSpace) {
                authSchemePrefix = KNOWN_AUTH_SCHEMES.has(foldWord) ? text.slice(valueStart, afterFoldSpace) : text.slice(valueStart, foldStart)
                valueEnd = nextEnd
                scannedCloseEnd = nextEnd
              }
            }
          }
          if (valueEnd === valueStart && hasIndent && !KNOWN_AUTH_SCHEMES.has(foldWord)) {
            authSchemePrefix = text.slice(valueStart, foldStart)
            valueEnd = foldWordEnd
            scannedCloseEnd = foldWordEnd
          }
        }
      }
      if (valueEnd === valueStart) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
        continue
      }
    } else {
      const scanned = scanKeyValueEnd(text, valueStart, openQuote, normalizedKey, tracker)
      valueEnd = scanned.valueEnd
      quoted = scanned.quoted
      scannedCloseEnd = scanned.closeEnd
      if (valueEnd === valueStart) {
        if (quoted) KEY_VALUE_CANDIDATE_RE.lastIndex = scannedCloseEnd
        continue
      }
    }
    if (quoted) {
      const quotedRaw = text.slice(valueStart, valueEnd)
      const schemeMatch = QUOTED_AUTH_SCHEME_RE.exec(quotedRaw)
      if (schemeMatch !== null && schemeMatch[0].length < quotedRaw.length) {
        const schemeLower = schemeMatch[1]!.toLowerCase()
        if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
          authSchemePrefix = schemeMatch[0]
        }
      }
    } else if (authSchemePrefix === '') {
      const firstWordRaw = text.slice(valueStart, valueEnd)
      const firstWord = firstWordRaw.toLowerCase()
      const hasSpaceAfter = isHorizontalSpace(text[valueEnd])
      let afterSpace = valueEnd
      while (isHorizontalSpace(text[afterSpace])) afterSpace += 1
      const isAuthSchemeWord = firstWord === 'bearer'
        || firstWord === 'basic'
        || (isAuthHeader && (KNOWN_AUTH_SCHEMES.has(firstWord) || AUTH_SCHEME_TOKEN_RE.test(firstWordRaw)))
      if (
        firstWord !== '[hidden]'
        && isAuthSchemeWord
        && (text[afterSpace] === '\n' || text[afterSpace] === '\r')
      ) {
        const afterNl = text[afterSpace] === '\r' && text[afterSpace + 1] === '\n' ? afterSpace + 2 : afterSpace + 1
        let contStart = afterNl
        while (isHorizontalSpace(text[contStart])) contStart += 1
        const nextIsHeader = startsWithNextHeader(text.slice(contStart, contStart + 48))
        if (
          contStart > afterNl
          && contStart < text.length
          && text[contStart] !== '\n'
          && text[contStart] !== '\r'
          && !nextIsHeader
        ) {
          let nextEnd: number
          if (isAuthHeader) {
            nextEnd = scanAuthPayloadEnd(text, contStart, tracker, contStart)
          } else {
            const contQuote = readQuoteDelimiter(text, contStart)
            if (contQuote !== '') {
              const nestedEnd = scanNestedQuotedValueEnd(text, contStart, contQuote, tracker, contStart)
              nextEnd = nestedEnd > contStart ? nestedEnd : contStart
            } else {
              nextEnd = Math.max(
                scanUnquotedKeyValueEnd(text, contStart, false, tracker, contStart),
                scanNestedQuotedAssignmentEnd(text, contStart, tracker, contStart),
              )
            }
          }
          if (nextEnd > contStart) {
            if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
              authSchemePrefix = text.slice(valueStart, contStart)
            }
            valueEnd = nextEnd
          }
        }
        if (valueEnd === valueStart + firstWordRaw.length && preserveSchemeBeforeNewline && !nextIsHeader) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = afterSpace
          continue
        }
      }
      if (authSchemePrefix === '' && hasSpaceAfter && firstWord !== '[hidden]') {
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            let nextEnd: number
            if (isAuthHeader) {
              nextEnd = scanAuthPayloadEnd(text, afterSpace, tracker, valueStart)
            } else {
              const afterQuote = readQuoteDelimiter(text, afterSpace)
              if (afterQuote !== '') {
                const nestedEnd = scanNestedQuotedValueEnd(text, afterSpace, afterQuote, tracker, valueStart)
                nextEnd = nestedEnd > afterSpace ? nestedEnd : afterSpace
              } else {
                nextEnd = Math.max(
                  scanUnquotedKeyValueEnd(text, afterSpace, false, tracker, valueStart),
                  scanNestedQuotedAssignmentEnd(text, afterSpace, tracker, valueStart),
                )
              }
            }
            if (nextEnd > afterSpace) {
              authSchemePrefix = text.slice(valueStart, afterSpace)
              valueEnd = nextEnd
            }
          } else if (isAuthHeader && AUTH_SCHEME_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const nextEnd = scanAuthPayloadEnd(text, afterSpace, tracker, valueStart)
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          } else if (COLON_PREFIX_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterQuote = readQuoteDelimiter(text, afterSpace)
            let nextEnd: number
            if (afterQuote !== '') {
              const nestedEnd = scanNestedQuotedValueEnd(text, afterSpace, afterQuote, tracker, valueStart)
              nextEnd = nestedEnd > afterSpace ? nestedEnd : afterSpace
            } else {
              nextEnd = Math.max(
                scanUnquotedKeyValueEnd(text, afterSpace, false, tracker, valueStart),
                scanNestedQuotedAssignmentEnd(text, afterSpace, tracker, valueStart),
              )
            }
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          }
        }
      }
    }
    if (!quoted) {
      const nestedEnd = scanNestedQuotedAssignmentEnd(text, valueStart, tracker, valueStart)
      if (nestedEnd > valueEnd) {
        valueEnd = nestedEnd
        if ((normalizedKey === 'cookie' || normalizedKey === 'setcookie') && text[valueEnd] === ';') {
          valueEnd = scanUnquotedKeyValueEnd(text, valueEnd, true, tracker, valueStart)
        }
      }
    }
    const rawValue = text.slice(valueStart, valueEnd)
    const nextIndex = quoted ? scannedCloseEnd : valueEnd
    if (
      ALREADY_REDACTED_VALUE_RE.test(rawValue)
      || (authSchemePrefix !== '' && rawValue.slice(authSchemePrefix.length) === '[hidden]')
    ) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
      continue
    }
    out += text.slice(copied, valueStart) + authSchemePrefix + '[hidden]'
    copied = valueEnd
    KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
  }
  return copied === 0 ? text : out + text.slice(copied)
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

function stripControlCharsKeepNewlines(raw: string): string {
  let out = ''
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i)
    if (code === 0x0a || code === 0x0d) {
      out += '\n'
    } else if (code === 0x09) {
      out += ' '
    } else if (code >= 0x20 && code !== 0x7f) {
      out += raw[i]
    }
  }
  return out
}

function redactSocketDiagnosticCredentials(text: string, preserveSchemeBeforeNewline = false): string {
  let out = text
  out = out.replace(PEM_BLOCK_RE, '[hidden]')
  out = out.replace(URL_USERINFO_RE, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  out = redactBearerNestedAssignments(out)
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  out = redactEncodedQueryCredentials(out)
  const queryCleaned = redactQueryCredentials(out)
  return redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans, preserveSchemeBeforeNewline)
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
  let out: string
  if (input.includes('\n') || input.includes('\r')) {
    const preserved = stripControlCharsKeepNewlines(input)
    if (preserved.trim() === '') return ''
    // Redact before flattening newlines so QuoteTracker resets on line boundaries (preventing
    // a stray quote on an earlier line from poisoning later lines), then collapse control chars
    // and re-run once to catch split-line `key:\n value` / `{"token":\n "secret"}` forms.
    out = stripControlChars(redactSocketDiagnosticCredentials(preserved, true))
    if (out === '') return ''
    out = redactSocketDiagnosticCredentials(out, false)
  } else {
    out = stripControlChars(input)
    if (out === '') return ''
    out = redactSocketDiagnosticCredentials(out, false)
  }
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
