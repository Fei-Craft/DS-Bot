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
]
const BEARER_BASIC_TOKEN_RE = /\b(Bearer|Basic)((?:[ \t\u00A0]|%20|\+)+)(?!\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi
const BEARER_PREFIX_RE = /\b(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+/gi
const BEARER_PROSE_KEYS = new Set(['error', 'msg', 'message', 'reason', 'detail', 'header', 'status'])
const REDACTED_NESTED_BEARER_RE = /^[A-Za-z_$][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=][ \t\u00A0]*(?:\\{0,3}["'])?(?:sk-)?\[hidden\](?:\\{0,3}["'])?(?:$|[\s,;:})[\]&?#"'`.!?])/
const KEY_BEFORE_BEARER_RE = /(?:^|([\s"'({[,;?&#]))([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*([:=])[ \t\u00A0]*$/
const ASSIGN_EQ_KEY_RE = /^[A-Za-z_$][A-Za-z0-9_.-]{0,40}=$/
const ASSIGN_KEY_ONLY_RE = /^[A-Za-z_$][A-Za-z0-9_.-]{0,40}$/
const NESTED_ASSIGNMENT_PREFIX_RE = /[ \t\u00A0]*([A-Za-z_$][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=][ \t\u00A0]*/y
const STRUCTURAL_DELIM_GAP_RE = /^[\s,;:})[\]{}(]+$/
const PLUS_CONCAT_GAP_RE = /^[\s,;:})[\]]*\+[\s,;:([]*$/
const PROSE_GAP_RE = /^[\s,;:})[\]]+[a-z]{1,16}(?:[ \t\u00A0]+[a-z]{1,16}){0,4}[\s,;:({[]+$/
const SHORT_PREP_GAP_RE = /^[\s,;:})[\]]+(?:on|in|at|for|of|to|by|from|with|or|and|as)[\s,;:({[]+$/
const ATTR_ASSIGN_START_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}=["']/
const GLUED_ATTR_ASSIGN_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[:=]$/
const GLUED_SENS_TAIL_RE = /(?:^|[^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_-]{1,40})[:=]$/
const GLUED_UNDER_SENS_RE = /^(?:_+|[A-Za-z0-9_.-]+_)([A-Za-z][A-Za-z0-9_-]{1,40})[:=]$/
const GLUED_SYMBOL_ASSIGN_RE = /^[_+./:~!?&#-][A-Za-z0-9_.-]{0,40}[:=]$/
const TRAILING_ASSIGN_KEY_RE = /(?:^|[\s,;({[.<>+"'-])([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=][ \t\u00A0]*$/
const SINGLE_PREFIX_ASSIGN_RE = /^[\s,;+.'-][A-Za-z_$][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=][ \t\u00A0]*$/
const BASE64_LIKE_ASSIGN_RE = /^[A-Za-z0-9+/_.-]+[:=][ \t\u00A0]*$/
const QUOTED_KEY_IDENT_RE = /^([A-Za-z_$-][A-Za-z0-9_.-]{0,63})/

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
const AUTH_PARAM_NAME_RE = /^[A-Za-z_$][A-Za-z0-9_.-]{0,40}/
const AUTH_PARAM_KEY_RE = /^([A-Za-z_$][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*=[ \t\u00A0]*/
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

function startsWithHttpHeader(slice: string): boolean {
  const match = HEADER_NAME_START_RE.exec(slice)
  if (match === null) return false
  const lower = match[1]!.toLowerCase()
  return KNOWN_HTTP_HEADER_NAMES.has(lower)
    || lower.startsWith('x-')
    || lower.startsWith('sec-websocket-')
    || lower.startsWith('accept-')
}

function startsWithNextHeader(slice: string): boolean {
  if (startsWithHttpHeader(slice)) return true
  const match = HEADER_NAME_START_RE.exec(slice)
  return match !== null && SHARED_SENSITIVE_KEYS.has(normalizeSensitiveKey(match[1]!))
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

function scanQueryValueEnd(text: string, valueStart: number, stopAt = text.length): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length && valueEnd < stopAt) {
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

function scanEncodedQueryValueEnd(text: string, valueStart: number, stopAt = text.length): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length && valueEnd < stopAt) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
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
    if (ch === '"' || ch === "'") {
      const after = text[j + 1]
      if (after === undefined || /[\s,;:})[\]]/.test(after)) return undefined
      j += 1
      continue
    }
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
      if ((text[afterPos] === '"' || text[afterPos] === "'") && bs % 2 === 1) {
        j = afterPos + 1
        continue
      }
      j = afterPos
      continue
    }
    j += 1
  }
  return undefined
}

function isEmptyOrDelimQuoted(inner: string, isEncoded: boolean): boolean {
  if (inner === '') return true
  const normalized = isEncoded
    ? inner.replace(/%(?:20|09|2[Cc]|3[Bb]|7[BbDd]|2[89]|5[BbDd])/g, ' ')
    : inner
  return STRUCTURAL_DELIM_GAP_RE.test(normalized)
}

function extendAfterEmptyQueryQuote(text: string, end: number, encoded: boolean, stopAt = text.length): number {
  if (end >= text.length || end >= stopAt) return end
  let sepEnd = end
  if (encoded) {
    const ch = text[end]!
    const hex = ch === '%' ? hexPairAt(text, end + 1) : undefined
    if (ch === '+' || hex === '20' || hex === '09' || hex === '2c') {
      const afterSep = skipQueryAuthSpaces(text, end)
      sepEnd = afterSep === end && hex === '2c' ? skipQueryAuthSpaces(text, end + 3) : afterSep
    }
  } else if (isHorizontalSpace(text[end]) || text[end] === '+' || (text[end] === '%' && (hexPairAt(text, end + 1) === '20' || hexPairAt(text, end + 1) === '09'))) {
    sepEnd = skipQueryAuthSpaces(text, end)
  }
  if (sepEnd >= text.length) return end
  const ch = text[sepEnd]!
  if (/[\s"'`&?#})\].,;]/.test(ch)) return end
  if (encoded && ch === '%') {
    const hex = hexPairAt(text, sepEnd + 1)
    if (hex === '26' || hex === '23' || hex === '0a' || hex === '0d') return end
  }
  const tailSlice = text.slice(sepEnd, sepEnd + 64)
  if (startsWithNextHeader(tailSlice)) return end
  if (!encoded && isHorizontalSpace(text[end]) && /^[A-Za-z_$][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/.test(tailSlice)) return end
  const tailEnd = encoded ? scanEncodedQueryValueEnd(text, sepEnd, stopAt) : scanQueryValueEnd(text, sepEnd, stopAt)
  return tailEnd > sepEnd ? tailEnd : end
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

function scanSingleQueryAuthParam(text: string, pos: number, encoded: boolean, stopAt = text.length): number {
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
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) {
      const inner = text.slice(innerStart, quotedEnd.valueEnd)
      const isEmptyOrDelim = isEmptyOrDelimQuoted(inner, false)
      const gap = isNestedQuoteGap(text, innerStart, quotedEnd, openQuote, isSensitiveCredentialKey(nameMatch[0]!, 'query'))
      if (gap === true) {
        const afterSlice = text.slice(quotedEnd.closeEnd, quotedEnd.closeEnd + 64)
        if (
          !isEmptyOrDelim
          || quotedKeyStartsAt(text, quotedEnd.closeEnd, openQuote)
          || isSensitiveAssignStart(afterSlice)
          || startsWithNextHeader(afterSlice)
          || (/^[,;})[\]]/.test(inner) && scanQuotedEnd(text, quotedEnd.closeEnd, openQuote) !== undefined)
        ) {
          return -1
        }
      }
      if (gap === false || isEmptyOrDelim) {
        return isEmptyOrDelim
          ? extendAfterEmptyQueryQuote(text, quotedEnd.closeEnd, encoded, stopAt)
          : quotedEnd.closeEnd
      }
    } else if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) {
      return -1
    }
    const unquotedEnd = scanQueryAuthParamValueEnd(text, innerStart, encoded)
    return unquotedEnd > innerStart ? unquotedEnd : -1
  }
  if (text[valStart] === '%') {
    const quoteHex = hexPairAt(text, valStart + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = valStart + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) {
        const encInner = text.slice(innerStart, quotedEnd - 3)
        if (STRUCTURAL_DELIM_GAP_RE.test(encInner) && quotedEnd < text.length && /[A-Za-z0-9_$"']/.test(text[quotedEnd]!)) {
          const afterSlice = text.slice(quotedEnd, quotedEnd + 64)
          if (isSensitiveAssignStart(afterSlice) || startsWithNextHeader(afterSlice) || quotedKeyStartsAt(text, quotedEnd, quoteHex === '22' ? '"' : "'")) {
            return -1
          }
        }
        return isEmptyOrDelimQuoted(encInner, true)
          ? extendAfterEmptyQueryQuote(text, quotedEnd, encoded, stopAt)
          : quotedEnd
      }
      if (innerStart >= text.length || /^[\s,;:})[\]"']/.test(text[innerStart]!)) return -1
      const unquotedEnd = scanQueryAuthParamValueEnd(text, innerStart, encoded)
      return unquotedEnd > innerStart ? unquotedEnd : -1
    }
  }
  const ch = text[valStart]!
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded)
  return end > valStart ? end : -1
}

function scanQueryAuthParamListEnd(text: string, start: number, encoded: boolean, stopAt = text.length): number {
  const firstEnd = scanSingleQueryAuthParam(text, start, encoded, stopAt)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length && cursor < stopAt) {
    let next = skipQueryAuthSpaces(text, cursor)
    if (text[next] === ',') {
      next += 1
    } else if (text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      next += 3
    } else {
      break
    }
    next = skipQueryAuthSpaces(text, next)
    const nextEnd = scanSingleQueryAuthParam(text, next, encoded, stopAt)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function extendQueryAfterQuotePercentSpace(text: string, end: number, encoded: boolean): number {
  let cur = end
  while (cur < text.length) {
    const ch = text[cur]!
    const hex = ch === '%' ? hexPairAt(text, cur + 1) : undefined
    if (ch !== '+' && hex !== '20' && hex !== '09') break
    const afterSep = skipQueryAuthSpaces(text, cur)
    if (afterSep <= cur || afterSep >= text.length) break
    const nextCh = text[afterSep]!
    if (nextCh === '&' || nextCh === '#' || nextCh === ')' || QUERY_VALUE_BREAK.test(nextCh)) {
      const q = readQuoteDelimiter(text, afterSep)
      if (q === '' || afterSep + q.length >= text.length || /^[\s,;:})[\]]/.test(text[afterSep + q.length]!)) break
      const qEnd = scanQuotedEnd(text, afterSep + q.length, q, encoded ? 'encoded' : 'raw')
      if (qEnd === undefined || isNestedQuoteGap(text, afterSep + q.length, qEnd, q, false) !== false) break
      cur = qEnd.closeEnd
      continue
    }
    if (nextCh === '%') {
      const nextHex = hexPairAt(text, afterSep + 1)
      if (nextHex === '26' || nextHex === '23' || nextHex === '0a' || nextHex === '0d') break
      if (nextHex === '22' || nextHex === '27') {
        const qEnd = scanEncodedQuotedEnd(text, afterSep + 3, nextHex, encoded)
        if (qEnd === undefined) break
        cur = qEnd
        continue
      }
    }
    break
  }
  return cur
}

function scanQueryQuotedValueEnd(text: string, start: number, encoded: boolean): number {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) {
      const inner = text.slice(innerStart, quotedEnd.valueEnd)
      const isEmptyOrDelim = isEmptyOrDelimQuoted(inner, false)
      const gap = isNestedQuoteGap(text, innerStart, quotedEnd, openQuote, false)
      if (gap !== false) {
        const afterSlice = text.slice(quotedEnd.closeEnd, quotedEnd.closeEnd + 64)
        if (
          !isEmptyOrDelim
          || quotedKeyStartsAt(text, quotedEnd.closeEnd, openQuote)
          || isSensitiveAssignStart(afterSlice)
          || startsWithNextHeader(afterSlice)
          || (/^[,;})[\]]/.test(inner) && scanQuotedEnd(text, quotedEnd.closeEnd, openQuote) !== undefined)
        ) {
          return -1
        }
      }
      const ext = isEmptyOrDelim
        ? extendAfterEmptyQueryQuote(text, quotedEnd.closeEnd, encoded)
        : quotedEnd.closeEnd
      return extendQueryAfterQuotePercentSpace(text, ext, encoded)
    }
    if (
      innerStart >= text.length
      || /^[\s})[\];]/.test(text[innerStart]!)
      || (text[innerStart] === ',' && /^,\s*["'\\]/.test(text.slice(innerStart, innerStart + 8)))
    ) {
      return -1
    }
    const leadInnerQ = readQuoteDelimiter(text, innerStart)
    if (leadInnerQ !== '' && (innerStart + leadInnerQ.length >= text.length || /^[\s,;:})[\]]/.test(text[innerStart + leadInnerQ.length]!))) {
      return -1
    }
    const fallbackStart = leadInnerQ !== '' ? innerStart + leadInnerQ.length : innerStart
    const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, fallbackStart) : scanQueryValueEnd(text, fallbackStart)
    return fallbackEnd > fallbackStart ? fallbackEnd : start
  }
  if (text[start] === '%') {
    const quoteHex = hexPairAt(text, start + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = start + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) {
        const encInner = text.slice(innerStart, quotedEnd - 3)
        const ext = isEmptyOrDelimQuoted(encInner, true)
          ? extendAfterEmptyQueryQuote(text, quotedEnd, encoded)
          : quotedEnd
        return extendQueryAfterQuotePercentSpace(text, ext, encoded)
      }
      if (innerStart >= text.length || /[\s,})\];"']/.test(text[innerStart]!)) return start
      const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, innerStart) : scanQueryValueEnd(text, innerStart)
      return fallbackEnd > innerStart ? fallbackEnd : start
    }
  }
  return start
}

function quotedKeyStartsAt(text: string, pos: number, openQuote: string, sensitiveOnly = false): boolean {
  const m = QUOTED_KEY_IDENT_RE.exec(text.slice(pos, pos + 64))
  if (m === null || !text.startsWith(openQuote, pos + m[1]!.length)) return false
  if (sensitiveOnly && !isSensitiveCredentialKey(m[1]!, 'keyValue')) return false
  let after = pos + m[1]!.length + openQuote.length
  while (isHorizontalSpace(text[after])) after += 1
  return text[after] === ':' || text[after] === '='
}

function isSensitiveAssignStart(slice: string): boolean {
  const m = /^([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=]/.exec(slice)
  return m !== null && isSensitiveCredentialKey(m[1]!, 'keyValue')
}

function isNestedQuoteGap(
  text: string,
  innerStart: number,
  quotedEnd: { valueEnd: number; closeEnd: number },
  openQuote: string,
  isSensitiveKey = false,
): boolean | 'unclosed' {
  const inner = text.slice(innerStart, quotedEnd.valueEnd)
  const afterClose = text[quotedEnd.closeEnd]
  const isEmptyOrSpace = inner === '' || /^[ \t\u00A0]+$/.test(inner)
  if (isEmptyOrSpace) {
    if (
      afterClose !== undefined
      && (quotedKeyStartsAt(text, quotedEnd.closeEnd, openQuote) || isSensitiveAssignStart(text.slice(quotedEnd.closeEnd, quotedEnd.closeEnd + 64)))
    ) {
      return true
    }
  } else if (
    STRUCTURAL_DELIM_GAP_RE.test(inner)
    && afterClose !== undefined
    && (/[A-Za-z0-9_$"']/.test(afterClose) || afterClose === openQuote[0])
    && !(openQuote.length > 1 && (afterClose === '"' || afterClose === "'"))
  ) {
    return true
  }
  const leadQ = readQuoteDelimiter(text, innerStart)
  if (
    leadQ !== ''
    && leadQ !== openQuote
    && inner.length > leadQ.length
    && /[,;})[\]]/.test(inner[leadQ.length]!)
  ) {
    const afterLead = inner.slice(leadQ.length)
    const leadTail = afterLead.length > 64 ? afterLead.slice(-64) : afterLead
    if (
      STRUCTURAL_DELIM_GAP_RE.test(afterLead)
      || TRAILING_ASSIGN_KEY_RE.test(leadTail)
      || /[A-Za-z0-9_.-]+\\{0,3}["'][ \t\u00A0]*:/.test(afterLead)
    ) {
      return true
    }
  }
  const trailing = TRAILING_ASSIGN_KEY_RE.exec(inner.length > 64 ? inner.slice(-64) : inner)
  if (trailing !== null && afterClose !== undefined && !/[\r\n,;:})[\]&]/.test(afterClose)) {
    const outerQuoteClose = openQuote.length > 1 && (afterClose === '"' || afterClose === "'")
    const trailingSensitive = isSensitiveCredentialKey(trailing[1]!, 'keyValue')
    if (/^[\s,;:})[\].<>+"']/.test(inner)) {
      const isBase64Like = BASE64_LIKE_ASSIGN_RE.test(inner)
      if (
        !outerQuoteClose
        && afterClose !== '"'
        && afterClose !== "'"
        && (!SINGLE_PREFIX_ASSIGN_RE.test(inner) || trailingSensitive)
        && (!isBase64Like || (trailingSensitive && !/[&;,)[\]}]/.test(afterClose)))
      ) {
        if (!isHorizontalSpace(afterClose)) return true
        if (trailingSensitive && (SINGLE_PREFIX_ASSIGN_RE.test(inner) || /^[,;})[\]>]/.test(inner))) {
          const follow = scanQuotedEnd(text, quotedEnd.closeEnd, openQuote)
          if (follow !== undefined) {
            const followInner = text.slice(quotedEnd.closeEnd, follow.valueEnd)
            const followIsAttrGap = /[A-Za-z0-9_.-][ \t\u00A0]*[:=][ \t\u00A0]*$/.test(followInner)
              && follow.closeEnd < text.length
              && !/[\r\n,;:})[\]&?#]/.test(text[follow.closeEnd]!)
            if (!followIsAttrGap) return true
          }
        }
      }
    } else if (!outerQuoteClose && !/["'.!?]/.test(afterClose) && !isHorizontalSpace(afterClose) && trailingSensitive) {
      return trailing.index > 0 || inner.length > 64 ? 'unclosed' : true
    }
  }
  if (/^[\s,;:})[\]]/.test(inner) && quotedKeyStartsAt(text, quotedEnd.closeEnd, openQuote)) return true
  if (PROSE_GAP_RE.test(inner) && afterClose !== undefined) {
    if (!/[\s,;:})[\]&?#"'`.!?]/.test(afterClose)) {
      const afterSlice = text.slice(quotedEnd.closeEnd, quotedEnd.closeEnd + 64)
      if (
        !ATTR_ASSIGN_START_RE.test(afterSlice)
        && (startsWithNextHeader(afterSlice) || quotedKeyStartsAt(text, quotedEnd.closeEnd, openQuote) || isSensitiveAssignStart(afterSlice))
      ) {
        return true
      }
    }
    if (!isSensitiveKey && SHORT_PREP_GAP_RE.test(inner) && isHorizontalSpace(afterClose)) {
      const follow = scanQuotedEnd(text, quotedEnd.closeEnd, openQuote)
      if (follow !== undefined && (follow.closeEnd >= text.length || /[\s,;:})[\]]/.test(text[follow.closeEnd]!))) return true
    }
  }
  if (PLUS_CONCAT_GAP_RE.test(inner) && afterClose !== undefined && /[A-Za-z0-9_$]/.test(afterClose)) {
    const nextSlice = text.slice(quotedEnd.closeEnd, quotedEnd.closeEnd + 64)
    if (startsWithNextHeader(nextSlice) || quotedKeyStartsAt(text, quotedEnd.closeEnd, openQuote) || isSensitiveAssignStart(nextSlice)) {
      return true
    }
  }
  return false
}

function consumeGluedQuotedAt(text: string, quotePos: number, q: string, queryDelim?: 'raw' | 'encoded'): number {
  const innerStart = quotePos + q.length
  const qEnd = scanQuotedEnd(text, innerStart, q, queryDelim)
  if (qEnd !== undefined) {
    const gap = isNestedQuoteGap(text, innerStart, qEnd, q, false)
    if (gap === false) return scanGluedTailEnd(text, qEnd.closeEnd, queryDelim)
    if (gap === true) return -1
  } else if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) {
    return -1
  }
  const uEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
  return uEnd > innerStart ? uEnd : -1
}

function scanGluedTailEnd(text: string, end: number, queryDelim?: 'raw' | 'encoded'): number {
  let cur = end
  while (
    cur < text.length
    && (
      /[A-Za-z0-9_/~+-]/.test(text[cur]!)
      || ((text[cur] === '.' || text[cur] === ':' || text[cur] === '!') && cur + 1 < text.length && /[A-Za-z0-9_-]/.test(text[cur + 1]!))
      || (queryDelim === undefined && (text[cur] === '&' || text[cur] === '#' || (text[cur] === '?' && cur + 1 < text.length && !/[\s"'`.,;})\]]/.test(text[cur + 1]!))))
    )
  ) {
    const nextEnd = queryDelim !== undefined
      ? (queryDelim === 'encoded' ? scanEncodedQueryValueEnd(text, cur) : scanQueryValueEnd(text, cur))
      : scanUnquotedKeyValueEnd(text, cur, false)
    if (nextEnd <= cur) break
    const tail = text.slice(cur, nextEnd)
    const q = readQuoteDelimiter(text, nextEnd)
    if (q !== '' && quotedKeyStartsAt(text, cur, q)) break
    if (q === '' && tail.endsWith(':') && isHorizontalSpace(text[nextEnd])) {
      let sp = nextEnd
      while (isHorizontalSpace(text[sp])) sp += 1
      const spQ = readQuoteDelimiter(text, sp)
      const cm = /^([./!_~+:?&#-]*)([A-Za-z][A-Za-z0-9_.-]{0,40}):$/.exec(tail)
      if (spQ !== '' && cm !== null && sp + spQ.length < text.length && !/^[,})\];]/.test(text[sp + spQ.length]!)) {
        if (!/[_?&#]-?$/.test(cm[1]!) && isSensitiveCredentialKey(cm[2]!, 'keyValue')) break
        const innerStart = sp + spQ.length
        const qEnd = scanQuotedEnd(text, innerStart, spQ)
        const underMatch = GLUED_UNDER_SENS_RE.exec(tail)
        const mustConsume = cm[1] !== ''
          || isSensitiveCredentialKey(cm[2]!, 'query')
          || (underMatch !== null && isSensitiveCredentialKey(underMatch[1]!, 'keyValue'))
        if (mustConsume) {
          if (qEnd !== undefined) {
            const gap = isNestedQuoteGap(text, innerStart, qEnd, spQ, true)
            if (gap === false) { cur = qEnd.closeEnd; continue }
            if (gap === true) { cur = nextEnd; break }
          } else if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) {
            cur = nextEnd
            break
          }
          const uEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
          if (uEnd > innerStart) { cur = uEnd; continue }
        }
        if (qEnd !== undefined && isNestedQuoteGap(text, innerStart, qEnd, spQ, false) === false) break
      }
    }
    if (q !== '' && nextEnd + q.length < text.length && !/^[,})\];]/.test(text[nextEnd + q.length]!)) {
      const am = /^([./!_~+:?&#-]*)([A-Za-z][A-Za-z0-9_.-]{0,40})[:=]$/.exec(tail)
      const queryGluedAssign = am === null && queryDelim === undefined && /^[?&#]/.test(tail) && /[?&#][A-Za-z][A-Za-z0-9_.-]{0,40}[:=]$/.test(tail)
      if (am !== null || queryGluedAssign) {
        if (am !== null && !/[_?&#]-?$/.test(am[1]!) && isSensitiveCredentialKey(am[2]!, 'keyValue')) break
        const underMatch = GLUED_UNDER_SENS_RE.exec(tail)
        const mustConsume = queryGluedAssign
          || (am !== null && (am[1] !== '' || isSensitiveCredentialKey(am[2]!, 'query')))
          || (underMatch !== null && isSensitiveCredentialKey(underMatch[1]!, 'keyValue'))
        if (mustConsume) {
          const innerStart = nextEnd + q.length
          const qEnd = scanQuotedEnd(text, innerStart, q, queryDelim)
          if (qEnd !== undefined) {
            const gap = isNestedQuoteGap(text, innerStart, qEnd, q, true)
            if (gap === false) { cur = qEnd.closeEnd; continue }
            if (gap === true) { cur = nextEnd; break }
          } else if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) {
            cur = nextEnd
            break
          }
          const uEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
          if (uEnd > innerStart) { cur = uEnd; continue }
        }
        if (!/^\s/.test(text[nextEnd + q.length]!) && scanQuotedEnd(text, nextEnd + q.length, q, queryDelim) !== undefined) break
      }
    }
    cur = nextEnd
    break
  }
  return cur
}

function scanNestedQuotedAssignmentEnd(text: string, start: number, allowColonSpace: boolean | 'nonProse' = true, queryDelim?: 'raw' | 'encoded', stopAt = text.length): number {
  let keyName: string
  let isColon = false
  let afterSep = -1
  let quotePos = -1
  if (queryDelim !== undefined) {
    const keyMatch = AUTH_PARAM_NAME_RE.exec(text.slice(start, start + 48))
    if (keyMatch === null) return -1
    keyName = keyMatch[0]!
    const sepPos = skipQueryAuthSpaces(text, start + keyName.length)
    if (text[sepPos] === '=' || text[sepPos] === ':') {
      isColon = text[sepPos] === ':'
      afterSep = sepPos + 1
    } else if (text[sepPos] === '%') {
      const hex = hexPairAt(text, sepPos + 1)
      if (hex !== '3d' && hex !== '3a') return -1
      isColon = hex === '3a'
      afterSep = sepPos + 3
    } else {
      return -1
    }
    quotePos = skipQueryAuthSpaces(text, afterSep)
  } else {
    NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = start
    const prefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
    if (prefix === null) return -1
    keyName = prefix[1]!
    quotePos = start + prefix[0].length
    let sepPos = quotePos - 1
    while (sepPos >= start && text[sepPos] !== '=' && text[sepPos] !== ':') sepPos -= 1
    if (sepPos < start) return -1
    isColon = text[sepPos] === ':'
    afterSep = sepPos + 1
  }
  if (isColon && quotePos > afterSep) {
    if (allowColonSpace === false || (allowColonSpace === 'nonProse' && BEARER_PROSE_KEYS.has(keyName.toLowerCase()))) return -1
  }
  const openQuote = readQuoteDelimiter(text, quotePos)
  if (openQuote === '') {
    if (queryDelim !== undefined) {
      const isEncoded = queryDelim === 'encoded'
      const quoteHex = text[quotePos] === '%' ? hexPairAt(text, quotePos + 1) : undefined
      if (quoteHex === '22' || quoteHex === '27') {
        const innerStart = quotePos + 3
        const qEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, isEncoded)
        if (qEnd !== undefined) {
          const encInner = text.slice(innerStart, qEnd - 3)
          if (STRUCTURAL_DELIM_GAP_RE.test(encInner) && qEnd < text.length && /[A-Za-z0-9_$"']/.test(text[qEnd]!)) return -1
          return isEmptyOrDelimQuoted(encInner, true)
            ? extendAfterEmptyQueryQuote(text, qEnd, isEncoded, stopAt)
            : qEnd
        }
        if (innerStart >= text.length || /^[\s,;:})[\]"']/.test(text[innerStart]!)) return -1
        const uStop = stopAt < text.length ? Math.max(stopAt, innerStart + 1) : text.length
        const uEnd = isEncoded ? scanEncodedQueryValueEnd(text, innerStart, uStop) : scanQueryValueEnd(text, innerStart, uStop)
        return uEnd > innerStart ? uEnd : -1
      }
      if (isColon && isSensitiveCredentialKey(keyName, 'keyValue')) {
        const uStop = stopAt < text.length ? Math.max(stopAt, quotePos + 1) : text.length
        const uEnd = isEncoded ? scanEncodedQueryValueEnd(text, quotePos, uStop) : scanQueryValueEnd(text, quotePos, uStop)
        return uEnd > quotePos ? uEnd : -1
      }
    }
    return -1
  }
  const innerStart = quotePos + openQuote.length
  const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, queryDelim)
  const fallbackUnclosed = () => {
    if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) return -1
    const uStop = stopAt < text.length ? Math.max(stopAt, innerStart + 1) : text.length
    const uEnd = queryDelim !== undefined
      ? (queryDelim === 'encoded' ? scanEncodedQueryValueEnd(text, innerStart, uStop) : scanQueryValueEnd(text, innerStart, uStop))
      : scanUnquotedKeyValueEnd(text, innerStart, false)
    return uEnd > innerStart ? uEnd : -1
  }
  if (quotedEnd !== undefined) {
    const gap = isNestedQuoteGap(text, innerStart, quotedEnd, openQuote, isSensitiveCredentialKey(keyName, 'query'))
    if (gap === true) return -1
    if (gap === 'unclosed') return fallbackUnclosed()
    if (quotePos > afterSep && quotedKeyStartsAt(text, innerStart, openQuote, true) && (queryDelim === undefined || (quotedEnd.closeEnd < text.length && !/^[+%]/.test(text[quotedEnd.closeEnd]!)))) {
      return -1
    }
    if (queryDelim !== undefined && isEmptyOrDelimQuoted(text.slice(innerStart, quotedEnd.valueEnd), false)) {
      return extendAfterEmptyQueryQuote(text, quotedEnd.closeEnd, queryDelim === 'encoded', stopAt)
    }
    return scanGluedTailEnd(text, quotedEnd.closeEnd, queryDelim)
  }
  return fallbackUnclosed()
}

function extendQueryPayloadTail(text: string, end: number, encoded: boolean, stopAt = text.length): number {
  let cursor = end
  while (cursor < text.length && cursor < stopAt) {
    const ch = text[cursor]!
    if (ch === '&' || ch === '#' || ch === ')' || QUERY_VALUE_BREAK.test(ch)) break
    const hex = encoded && ch === '%' ? hexPairAt(text, cursor + 1) : undefined
    if (hex === '26' || hex === '23' || hex === '0a' || hex === '0d') break
    const afterSep = skipQueryAuthSpaces(text, cursor)
    if (afterSep > cursor) {
      const nextEnd = Math.max(scanQueryAuthParamListEnd(text, afterSep, encoded, stopAt), scanQueryQuotedValueEnd(text, afterSep, encoded))
      if (nextEnd > afterSep) { cursor = nextEnd; continue }
      if (hex === '20' || hex === '09') break
    }
    const tailEnd = encoded ? scanEncodedQueryValueEnd(text, cursor) : scanQueryValueEnd(text, cursor)
    if (tailEnd <= cursor) break
    cursor = tailEnd
    const q = readQuoteDelimiter(text, cursor)
    if (q !== '' && cursor + q.length < text.length && !/^[\s,})\];]/.test(text[cursor + q.length]!)) {
      const qEnd = scanQueryQuotedValueEnd(text, cursor, encoded)
      if (qEnd > cursor) cursor = qEnd
    }
  }
  return cursor
}

function scanQueryAuthPayloadEnd(text: string, start: number, allowParamList: boolean, encoded: boolean): number {
  if (start >= text.length) return start
  if (allowParamList) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded)
    if (paramEnd > start) return extendQueryPayloadTail(text, paramEnd, encoded)
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded)
  if (quotedEnd === -1) return start
  if (quotedEnd > start) return extendQueryPayloadTail(text, quotedEnd, encoded)
  if (allowParamList) {
    const nestedEnd = scanNestedQuotedAssignmentEnd(text, start, true, encoded ? 'encoded' : 'raw')
    if (nestedEnd > start) return extendQueryPayloadTail(text, nestedEnd, encoded)
  }
  return encoded ? scanEncodedQueryValueEnd(text, start) : scanQueryValueEnd(text, start)
}

function scanQueryAuthValueEnd(text: string, valueStart: number, isAuthKey: boolean, encoded: boolean): number {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded)
  if (quotedEnd === -1) return valueStart
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded ? scanEncodedQueryValueEnd(text, valueStart) : scanQueryValueEnd(text, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd]!)) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart]!)) {
    const schemeLower = text.slice(valueStart, schemeEnd).toLowerCase()
    const isBearerOrBasic = schemeLower === 'bearer' || schemeLower === 'basic'
    if (isBearerOrBasic || (isAuthKey && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
      const afterSep = skipQueryAuthSpaces(text, schemeEnd)
      if (afterSep > schemeEnd) {
        const payloadEnd = scanQueryAuthPayloadEnd(text, afterSep, isAuthKey || isBearerOrBasic, encoded)
        if (payloadEnd > afterSep) return Math.max(baseEnd, payloadEnd)
      }
    }
  }
  return baseEnd
}

function redactEncodedQueryCredentials(text: string): string {
  if (!text.includes('%')) return text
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
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, true)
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
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, false)
    if (valueEnd > valueStart) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
    } else if (
      readQuoteDelimiter(text, valueStart) === ''
      && (valueStart >= text.length || QUERY_VALUE_BREAK.test(text[valueStart]!) || text[valueStart] === ')')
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
    const mid = (lo + hi) >> 1
    const [start, end] = spans[mid]!
    if (offset < start) {
      hi = mid - 1
    } else if (offset >= end) {
      lo = mid + 1
    } else {
      return true
    }
  }
  return false
}

function scanUnquotedKeyValueEnd(text: string, valueStart: number, isCookie: boolean): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (isCookie && valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        if (openQuote.length === 1 && (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!))) {
          break
        }
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
        if (quotedEnd !== undefined) {
          valueEnd = quotedEnd.closeEnd
          continue
        }
        valueEnd = innerStart
        continue
      }
    }
    if (KEY_VALUE_BREAK.test(ch)) break
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
        // Preserve a trailing escaped quote delimiter (`\"` / `\'`) belonging to an enclosing escaped string.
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

function extendAfterEmptyAuthQuote(text: string, end: number): number {
  if (!isHorizontalSpace(text[end])) return end
  let sp = end
  while (isHorizontalSpace(text[sp])) sp += 1
  if (sp >= text.length || /[\r\n,;:})[\]&?#"'`(]/.test(text[sp]!)) return end
  const slice = text.slice(sp, sp + 64)
  if (startsWithNextHeader(slice) || /^[A-Za-z_$][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/.test(slice)) return end
  const uEnd = scanUnquotedKeyValueEnd(text, sp, false)
  return uEnd > sp ? uEnd : end
}

function scanSingleAuthParam(text: string, pos: number): number {
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch === null) return -1
  const valStart = pos + keyMatch[0].length
  if (valStart >= text.length) return -1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (quotedEnd !== undefined) {
      const gap = isNestedQuoteGap(text, innerStart, quotedEnd, openQuote, isSensitiveCredentialKey(keyMatch[1]!, 'query'))
      if (gap === true) return -1
      if (gap === false) {
        const inner = text.slice(innerStart, quotedEnd.valueEnd)
        const gluedEnd = scanGluedTailEnd(text, quotedEnd.closeEnd)
        if (gluedEnd === quotedEnd.closeEnd && (inner === '' || /^[ \t\u00A0]+$/.test(inner))) {
          return extendAfterEmptyAuthQuote(text, gluedEnd)
        }
        return gluedEnd
      }
    } else if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) {
      return -1
    }
    const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
    return unquotedEnd > innerStart ? unquotedEnd : -1
  }
  const ch = text[valStart]!
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return -1
  const end = scanUnquotedKeyValueEnd(text, valStart, false)
  return end > valStart ? end : -1
}

function scanAuthParamListEnd(text: string, start: number, stopAt = text.length): number {
  const firstEnd = scanSingleAuthParam(text, start)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length && cursor < stopAt) {
    let next = cursor
    while (text[next] === ' ' || text[next] === '\t') next += 1
    if (text[next] !== ',') break
    next += 1
    while (text[next] === ' ' || text[next] === '\t') next += 1
    const nextEnd = scanSingleAuthParam(text, next)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}

function scanAuthPayloadEnd(text: string, start: number): number {
  if (start >= text.length) return start
  const paramEnd = scanAuthParamListEnd(text, start)
  if (paramEnd > start) return scanGluedTailEnd(text, paramEnd)
  if (text[start] === '+') {
    const afterPlus = skipQueryAuthSpaces(text, start)
    const plusEnd = Math.max(scanQueryAuthParamListEnd(text, afterPlus, false), scanNestedQuotedAssignmentEnd(text, afterPlus, true, 'raw'))
    if (plusEnd > afterPlus) return scanGluedTailEnd(text, plusEnd)
  }
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (quotedEnd !== undefined) {
      if (quotedKeyStartsAt(text, innerStart, openQuote, true) || isNestedQuoteGap(text, innerStart, quotedEnd, openQuote, false) !== false) return start
      const inner = text.slice(innerStart, quotedEnd.valueEnd)
      return (inner === '' || /^[ \t\u00A0]+$/.test(inner))
        ? extendAfterEmptyAuthQuote(text, quotedEnd.closeEnd)
        : quotedEnd.closeEnd
    }
    if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) return start
    const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
    return unquotedEnd > innerStart ? unquotedEnd : start
  }
  return Math.max(scanUnquotedKeyValueEnd(text, start, false), scanNestedQuotedAssignmentEnd(text, start))
}

function hasRawQueryContextBefore(text: string, offset: number): boolean {
  const start = Math.max(0, offset - 64)
  for (let i = offset - 1; i >= start; i -= 1) {
    const ch = text[i]!
    if (ch === '?' || ch === '&' || ch === '#') return true
    if (/[\s"'`]/.test(ch)) return false
  }
  return false
}

function isBearerProseColonQuote(text: string, key: string, keyEnd: number): boolean {
  if (!BEARER_PROSE_KEYS.has(key.toLowerCase())) return false
  let colonPos = keyEnd
  while (isHorizontalSpace(text[colonPos])) colonPos += 1
  if (text[colonPos] !== ':') return false
  if (colonPos === keyEnd && !isHorizontalSpace(text[colonPos + 1])) return false
  let qPos = colonPos + 1
  while (isHorizontalSpace(text[qPos])) qPos += 1
  return readQuoteDelimiter(text, qPos) !== ''
}

function redactBearerBasicTokens(text: string): string {
  if (!/\b(?:bearer|basic)(?:[ \t\u00A0]|%20|\+)/i.test(text)) return text
  return text.replace(BEARER_BASIC_TOKEN_RE, (match, scheme: string, sep: string, offset: number, full: string) => {
    const valStart = offset + scheme.length + sep.length
    const matchEnd = offset + match.length
    const val = full.slice(valStart, matchEnd)
    if (startsWithHttpHeader(full.slice(valStart, valStart + 48))) return match
    const querySep = /%20|\+/i.test(sep)
    const rawQueryCtx = !querySep && hasRawQueryContextBefore(full, offset)
    const queryDelim = querySep ? 'encoded' : (rawQueryCtx ? 'raw' : undefined)
    if (val.endsWith('=') && ASSIGN_EQ_KEY_RE.test(val)) {
      if (
        isSensitiveCredentialKey(val.slice(0, -1), 'keyValue')
        && (full.startsWith('[hidden]', matchEnd) || full.startsWith('sk-[hidden]', matchEnd))
      ) {
        return match
      }
      const closeQ = readQuoteDelimiter(full, matchEnd)
      const afterCloseQ = closeQ !== '' ? full[matchEnd + closeQ.length] : undefined
      let openedAtQuote = false
      if (
        closeQ !== ''
        && (afterCloseQ === undefined || /^[\s,;:})[\].!?]/.test(afterCloseQ))
        && !isSensitiveCredentialKey(val.slice(0, -1), 'keyValue')
      ) {
        if (offset >= closeQ.length && full.slice(offset - closeQ.length, offset) === closeQ) {
          openedAtQuote = true
        } else {
          const authPrefix = /(?:proxy-)?authorization[ \t\u00A0]*[:=][ \t\u00A0]*$/i.exec(full.slice(Math.max(0, offset - 32), offset))
          if (authPrefix !== null) {
            const qEnd = offset - authPrefix[0].length
            if (qEnd >= closeQ.length && full.slice(qEnd - closeQ.length, qEnd) === closeQ) openedAtQuote = true
          }
        }
      }
      if (!openedAtQuote) {
        const e = scanNestedQuotedAssignmentEnd(full, valStart, true, queryDelim, matchEnd)
        if (e > valStart) return match
      }
    }
    if (ASSIGN_KEY_ONLY_RE.test(val)) {
      let afterVal = querySep ? skipQueryAuthSpaces(full, matchEnd) : matchEnd
      if (!querySep) while (isHorizontalSpace(full[afterVal])) afterVal += 1
      if (full[afterVal] === '=' || (querySep && full[afterVal] === '%' && hexPairAt(full, afterVal + 1) === '3d')) {
        if (querySep || rawQueryCtx) {
          const pe = scanQueryAuthParamListEnd(full, valStart, querySep, matchEnd)
          if (pe >= matchEnd) return match
        }
        const e = scanNestedQuotedAssignmentEnd(full, valStart, true, queryDelim, matchEnd)
        if (e > valStart) return match
      } else if (full[afterVal] === ':' || (querySep && full[afterVal] === '%' && hexPairAt(full, afterVal + 1) === '3a')) {
        if (!querySep && isSensitiveCredentialKey(val, 'keyValue')) return match
        const hasSpace = afterVal > matchEnd || isHorizontalSpace(full[afterVal + 1])
        const prev = KEY_BEFORE_BEARER_RE.exec(full.slice(Math.max(0, offset - 64), offset))
        const prevIsQuery = prev !== null && (prev[1] === '?' || prev[1] === '&' || prev[1] === '#')
        const prevSensitive = prev !== null && (
          prev[3] === '='
            ? isSensitiveCredentialKey(prev[2]!, prevIsQuery ? 'query' : 'keyValue')
            : (!prevIsQuery && isSensitiveCredentialKey(prev[2]!, 'keyValue'))
        )
        if (!querySep && !prevSensitive && hasSpace && isBearerProseColonQuote(full, val, matchEnd)) return match
        if (querySep || !hasSpace || !BEARER_PROSE_KEYS.has(val.toLowerCase()) || prevSensitive) {
          const e = scanNestedQuotedAssignmentEnd(full, valStart, true, queryDelim, matchEnd)
          if (e > valStart) return match
        }
      }
    }
    if (querySep && val.toLowerCase().includes('%3a')) {
      const e = scanNestedQuotedAssignmentEnd(full, valStart, true, 'encoded', matchEnd)
      if (e >= matchEnd) return match
    }
    if (querySep && (val.includes('=') || val.toLowerCase().includes('%3d'))) {
      const pe = scanQueryAuthParamListEnd(full, valStart, true, matchEnd)
      if (pe >= matchEnd) return match
      if (pe > valStart) {
        const ext = extendQueryPayloadTail(full, pe, true, matchEnd)
        if (ext >= matchEnd) return match
      }
    }
    if (!querySep && val.includes('=') && !val.endsWith('=')) {
      const pe = rawQueryCtx ? scanQueryAuthParamListEnd(full, valStart, false, matchEnd + 1) : scanAuthParamListEnd(full, valStart, matchEnd + 1)
      if (pe > matchEnd) return match
    }
    return `${scheme}${sep}[hidden]`
  })
}

function redactStandaloneBearerNestedAssignments(text: string): string {
  if (!/\b(?:bearer|basic)(?:[ \t\u00A0]|%20|\+)/i.test(text)) return text
  BEARER_PREFIX_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match: RegExpExecArray | null
  while ((match = BEARER_PREFIX_RE.exec(text)) !== null) {
    const valueStart = match.index + match[0].length
    if (text.startsWith('[hidden]', valueStart)) continue
    if (startsWithHttpHeader(text.slice(valueStart, valueStart + 48))) continue
    const querySep = /%20|\+/i.test(match[0])
    const rawQueryCtx = !querySep && hasRawQueryContextBefore(text, match.index)
    let end = (querySep || rawQueryCtx) ? scanQueryAuthParamListEnd(text, valueStart, querySep) : scanAuthParamListEnd(text, valueStart)
    if (end <= valueStart) end = scanNestedQuotedAssignmentEnd(text, valueStart, (querySep || rawQueryCtx) ? true : 'nonProse', querySep ? 'encoded' : (rawQueryCtx ? 'raw' : undefined))
    if (end <= valueStart) continue
    end = (querySep || rawQueryCtx) ? extendQueryPayloadTail(text, end, querySep) : scanGluedTailEnd(text, end)
    out += text.slice(copied, match.index) + match[0] + '[hidden]'
    copied = end
    BEARER_PREFIX_RE.lastIndex = end
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function redactRemainingBearerBasicTokens(text: string): string {
  if (!/\b(?:bearer|basic)(?:[ \t\u00A0]|%20|\+)/i.test(text)) return text
  return text.replace(BEARER_BASIC_TOKEN_RE, (match, scheme: string, sep: string, offset: number, full: string) => {
    const valStart = offset + scheme.length + sep.length
    const matchEnd = offset + match.length
    const val = full.slice(valStart, matchEnd)
    if (startsWithHttpHeader(full.slice(valStart, valStart + 48))) return match
    if (REDACTED_NESTED_BEARER_RE.test(full.slice(valStart, valStart + 64))) return match
    if (!/%20|\+/i.test(sep) && ASSIGN_KEY_ONLY_RE.test(val) && isBearerProseColonQuote(full, val, matchEnd)) return match
    return `${scheme}${sep}[hidden]`
  })
}

function scanKeyValueEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  normalizedKey: string,
): { valueEnd: number; closeEnd: number; quoted: boolean } {
  if (openQuote !== '') {
    const quotedEnd = scanQuotedEnd(text, valueStart, openQuote)
    if (quotedEnd !== undefined) {
      return { valueEnd: quotedEnd.valueEnd, closeEnd: quotedEnd.closeEnd, quoted: true }
    }
  }
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  const valueEnd = scanUnquotedKeyValueEnd(text, valueStart, isCookie)
  return { valueEnd, closeEnd: valueEnd, quoted: false }
}

function redactKeyValueCredentials(text: string, keySpans: ReadonlyArray<readonly [number, number]>): string {
  const placeholderSpans = atomicPlaceholderSpans(text)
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
    const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
    const valueStart = match.index + match[0].length
    if (openQuote === '' && startsWithNextHeader(text.slice(valueStart, valueStart + 48))) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
    }
    const scanned = scanKeyValueEnd(text, valueStart, openQuote, normalizedKey)
    let valueEnd = scanned.valueEnd
    const quoted = scanned.quoted
    let nextIndex = quoted ? scanned.closeEnd : valueEnd
    if (quoted) {
      const gap = isNestedQuoteGap(text, valueStart, { valueEnd, closeEnd: scanned.closeEnd }, openQuote, true)
      const quotedInner = text.slice(valueStart, valueEnd)
      const quotedTrailing = TRAILING_ASSIGN_KEY_RE.exec(quotedInner.length > 64 ? quotedInner.slice(-64) : quotedInner)
      const afterSlice = scanned.closeEnd < text.length ? text.slice(scanned.closeEnd, scanned.closeEnd + 64) : ''
      const embeddedTrailing = !isCookie && (
        gap === 'unclosed'
        || (
          quotedTrailing !== null
          && !/^[\s,;:})[\]]/.test(quotedInner)
          && scanned.closeEnd < text.length
          && !/[\s,;:})[\]"'`.!?&]/.test(text[scanned.closeEnd]!)
          && (
            (gap === true && isSensitiveCredentialKey(quotedTrailing[1]!, 'keyValue'))
            || (
              (quotedTrailing.index > 0 || quotedInner.length > 64)
              && !ATTR_ASSIGN_START_RE.test(afterSlice)
              && !quotedKeyStartsAt(text, scanned.closeEnd, openQuote)
            )
          )
        )
      )
      if (embeddedTrailing) {
        const innerQEnd = scanQuotedEnd(text, scanned.closeEnd, openQuote)
        if (innerQEnd !== undefined) {
          let extEnd = innerQEnd.valueEnd
          let nextPos = innerQEnd.closeEnd
          while (text.startsWith(openQuote, nextPos) && !quotedKeyStartsAt(text, nextPos + openQuote.length, openQuote)) {
            extEnd = nextPos
            nextPos += openQuote.length
          }
          valueEnd = extEnd
          nextIndex = nextPos
        } else {
          const uEnd = scanUnquotedKeyValueEnd(text, scanned.closeEnd, false)
          if (uEnd > scanned.closeEnd) {
            valueEnd = uEnd
            nextIndex = text.startsWith(openQuote, uEnd) ? uEnd + openQuote.length : uEnd
          }
        }
      } else if (match[1] === '' && gap === true) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
        continue
      }
    }
    if (valueEnd === valueStart) {
      if (quoted) KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
      continue
    }
    let authSchemePrefix = ''
    if (quoted) {
      const quotedRaw = text.slice(valueStart, valueEnd)
      if (
        !isCookie
        && /^(?:bearer|basic)[ \t\u00A0]+$/i.test(quotedRaw)
        && scanned.closeEnd < text.length
        && !/[\s,;:})[\]&?#"'`.!?]/.test(text[scanned.closeEnd]!)
      ) {
        const tailEnd = scanUnquotedKeyValueEnd(text, scanned.closeEnd, false)
        if (tailEnd > scanned.closeEnd) {
          authSchemePrefix = quotedRaw
          valueEnd = text.startsWith(openQuote, tailEnd) ? tailEnd + openQuote.length : tailEnd
          nextIndex = valueEnd
        }
      } else {
        const schemeMatch = QUOTED_AUTH_SCHEME_RE.exec(quotedRaw)
        if (schemeMatch !== null && schemeMatch[0].length < quotedRaw.length) {
          const schemeLower = schemeMatch[1]!.toLowerCase()
          if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
            authSchemePrefix = schemeMatch[0]
          }
        }
      }
    } else {
      const firstWordRaw = text.slice(valueStart, valueEnd)
      const firstWord = firstWordRaw.toLowerCase()
      const hasSpaceAfter = isHorizontalSpace(text[valueEnd])
      if (hasSpaceAfter && firstWord !== '[hidden]') {
        let afterSpace = valueEnd
        while (isHorizontalSpace(text[afterSpace])) afterSpace += 1
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            const nextEnd = scanAuthPayloadEnd(text, afterSpace)
            if (nextEnd > afterSpace) {
              authSchemePrefix = text.slice(valueStart, afterSpace)
              valueEnd = nextEnd
            }
          } else if (isAuthHeader && AUTH_SCHEME_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const nextEnd = scanAuthPayloadEnd(text, afterSpace)
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          } else if (COLON_PREFIX_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterQuote = readQuoteDelimiter(text, afterSpace)
            let nextEnd: number
            if (afterQuote !== '') {
              const innerStart = afterSpace + afterQuote.length
              const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote)
              if (quotedEnd !== undefined) {
                nextEnd = (quotedKeyStartsAt(text, innerStart, afterQuote, true) || isNestedQuoteGap(text, innerStart, quotedEnd, afterQuote, false) !== false)
                  ? afterSpace
                  : quotedEnd.closeEnd
              } else if (innerStart >= text.length || /^[\s,;:})[\]]/.test(text[innerStart]!)) {
                nextEnd = afterSpace
              } else {
                const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
                nextEnd = unquotedEnd > innerStart ? unquotedEnd : afterSpace
              }
            } else {
              nextEnd = Math.max(scanUnquotedKeyValueEnd(text, afterSpace, false), scanNestedQuotedAssignmentEnd(text, afterSpace))
            }
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          }
        }
      }
      if (!hasSpaceAfter && /^(?:bearer|basic)(?:%20|\+)/i.test(firstWordRaw) && !ALREADY_REDACTED_VALUE_RE.test(firstWordRaw)) {
        const qEnd = scanQueryAuthValueEnd(text, valueStart, isAuthHeader, true)
        if (qEnd > valueEnd) valueEnd = qEnd
      }
    }
    if (!quoted && !isCookie) {
      valueEnd = Math.max(valueEnd, scanNestedQuotedAssignmentEnd(text, valueStart))
      if (valueEnd > valueStart && readQuoteDelimiter(text, valueEnd) !== '') {
        let colonTailPos = -1
        for (let k = valueEnd - 1; k >= valueStart; k -= 1) {
          if (text[k] === ':') {
            colonTailPos = k
            break
          }
        }
        if (colonTailPos >= valueStart) {
          const subEnd = scanNestedQuotedAssignmentEnd(text, colonTailPos + 1)
          if (subEnd > valueEnd) valueEnd = subEnd
        }
      }
    }
    if (!quoted && (text[valueStart] === '%' || (text[valueStart] === '+' && (match[0].endsWith(':') || match[0].endsWith('='))))) {
      const encStart = skipQueryAuthSpaces(text, valueStart)
      const encQ = readQuoteDelimiter(text, encStart)
      if (encQ !== '') {
        const innerStart = encStart + encQ.length
        const qEnd = scanQuotedEnd(text, innerStart, encQ)
        if (qEnd !== undefined) {
          if (isNestedQuoteGap(text, innerStart, qEnd, encQ, true) === false) valueEnd = Math.max(valueEnd, qEnd.closeEnd)
        } else if (innerStart < text.length && !/^[\s,;:})[\]]/.test(text[innerStart]!)) {
          const uEnd = scanQueryValueEnd(text, innerStart)
          if (uEnd > innerStart) valueEnd = Math.max(valueEnd, uEnd)
        }
      } else if (text[encStart] === '%' && encStart + 3 < text.length && !/^[\s,})\];"']/.test(text[encStart + 3]!)) {
        const qHex = hexPairAt(text, encStart + 1)
        if (qHex === '22' || qHex === '27') {
          const encEnd = scanEncodedQuotedEnd(text, encStart + 3, qHex, false)
          if (encEnd !== undefined) valueEnd = Math.max(valueEnd, encEnd)
        }
      }
    }
    const rawValue = text.slice(valueStart, valueEnd)
    if (!quoted) nextIndex = valueEnd
    const valueCore = authSchemePrefix !== '' ? rawValue.slice(authSchemePrefix.length) : rawValue
    const hiddenPrefixLen = valueCore.startsWith('[hidden]') ? 8 : (valueCore.startsWith('sk-[hidden]') ? 11 : 0)
    if (!quoted && hiddenPrefixLen > 0 && valueCore.length > hiddenPrefixLen) {
      const rest = valueCore.slice(hiddenPrefixLen)
      const q = readQuoteDelimiter(text, valueEnd)
      const hasValidQuote = q !== '' && valueEnd + q.length < text.length && !/^[,})\];]/.test(text[valueEnd + q.length]!)
      let sp = valueEnd
      let hasSpacedVal = false
      if (q === '' && isHorizontalSpace(text[valueEnd])) {
        while (isHorizontalSpace(text[sp])) sp += 1
        hasSpacedVal = sp < text.length && !/^[\r\n,})\];]/.test(text[sp]!)
      }
      const underSens = GLUED_UNDER_SENS_RE.exec(rest)
      const sensTail = GLUED_SENS_TAIL_RE.exec(rest)
      const hyphenGluedToWord = sensTail !== null && rest[sensTail.index] === '-' && sensTail.index > 0 && /[A-Za-z0-9_]/.test(rest[sensTail.index - 1]!)
      if (underSens !== null && isSensitiveCredentialKey(underSens[1]!, 'keyValue') && (hasValidQuote || hasSpacedVal)) {
        const keyOffsetInRest = rest.length - underSens[1]!.length - 1
        const consumedEnd = hasValidQuote
          ? consumeGluedQuotedAt(text, valueEnd, q)
          : scanNestedQuotedAssignmentEnd(text, valueStart + authSchemePrefix.length + hiddenPrefixLen + keyOffsetInRest, true)
        if (consumedEnd > valueEnd) {
          valueEnd = consumedEnd
          nextIndex = consumedEnd
        } else if (hasSpacedVal) {
          const uEnd = scanUnquotedKeyValueEnd(text, sp, false)
          if (uEnd > sp) {
            valueEnd = uEnd
            nextIndex = uEnd
          }
        }
      } else if (sensTail !== null && !hyphenGluedToWord && isSensitiveCredentialKey(sensTail[1]!, 'keyValue') && (hasValidQuote || hasSpacedVal)) {
        const keyOffsetInRest = sensTail.index + (sensTail[0].length - sensTail[1]!.length - 1)
        const cutPos = valueStart + authSchemePrefix.length + hiddenPrefixLen + keyOffsetInRest
        const prevCh = cutPos > 0 ? text[cutPos - 1] : ''
        if (prevCh === '?' || prevCh === '&' || prevCh === '#') {
          const nestedEnd = scanNestedQuotedAssignmentEnd(text, cutPos, true)
          if (nestedEnd > valueEnd) {
            valueEnd = nestedEnd
            nextIndex = nestedEnd
          } else if (hasSpacedVal) {
            const uEnd = scanUnquotedKeyValueEnd(text, sp, false)
            if (uEnd > sp) {
              valueEnd = uEnd
              nextIndex = uEnd
            }
          }
        } else if (keyOffsetInRest <= 1 && !/[A-Za-z0-9]/.test(rest.slice(0, keyOffsetInRest))) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = cutPos
          continue
        } else {
          valueEnd = cutPos
          nextIndex = cutPos
        }
      } else if (
        rest === '='
        || GLUED_SYMBOL_ASSIGN_RE.test(rest)
        || (/^[?&#]/.test(rest) && /[?&#][A-Za-z][A-Za-z0-9_.-]{0,40}[:=]$/.test(rest))
      ) {
        if (hasValidQuote) {
          const consumedEnd = consumeGluedQuotedAt(text, valueEnd, q)
          if (consumedEnd > valueEnd) {
            valueEnd = consumedEnd
            nextIndex = consumedEnd
          }
        } else if (q === '' && rest.endsWith(':') && hasSpacedVal) {
          const spQ = readQuoteDelimiter(text, sp)
          if (spQ !== '' && sp + spQ.length < text.length && !/^[,})\];]/.test(text[sp + spQ.length]!)) {
            const consumedEnd = consumeGluedQuotedAt(text, sp, spQ)
            if (consumedEnd > valueEnd) {
              valueEnd = consumedEnd
              nextIndex = consumedEnd
            }
          }
        }
      } else if (hiddenPrefixLen === 8 && GLUED_ATTR_ASSIGN_RE.test(rest)) {
        if (hasValidQuote && !/^\s/.test(text[valueEnd + q.length]!) && scanQuotedEnd(text, valueEnd + q.length, q) !== undefined) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart + authSchemePrefix.length + 8
          continue
        }
        if (q === '' && rest.endsWith(':') && hasSpacedVal) {
          const spQ = readQuoteDelimiter(text, sp)
          if (spQ !== '' && sp + spQ.length < text.length && !/^[,})\];]/.test(text[sp + spQ.length]!)) {
            const spEnd = scanQuotedEnd(text, sp + spQ.length, spQ)
            if (spEnd !== undefined && isNestedQuoteGap(text, sp + spQ.length, spEnd, spQ, false) === false) {
              KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart + authSchemePrefix.length + 8
              continue
            }
          }
        }
      }
    }
    if (ALREADY_REDACTED_VALUE_RE.test(rawValue) || valueCore === '[hidden]' || (!quoted && valueCore.length === 9 && valueCore.startsWith('[hidden]') && /[:.!?]/.test(valueCore[8]!))) {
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
  let out = stripControlChars(input)
  if (out === '') return ''
  out = out.replace(PEM_BLOCK_RE, '[hidden]')
  out = out.replace(URL_USERINFO_RE, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  for (const [pattern, replacement] of CREDENTIAL_PATTERNS) {
    out = out.replace(pattern, replacement)
  }
  out = redactBearerBasicTokens(out)
  out = redactEncodedQueryCredentials(out)
  const queryCleaned = redactQueryCredentials(out)
  out = redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans)
  out = redactStandaloneBearerNestedAssignments(out)
  out = redactRemainingBearerBasicTokens(out)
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
