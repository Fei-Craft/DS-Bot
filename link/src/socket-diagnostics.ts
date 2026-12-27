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

type CredentialReplacement = string | ((match: string, scheme: string, sep: string, _q: string, offset: number, full: string) => string)

const STANDALONE_CREDENTIAL_QUICK_RE = /eyJ|sk-|gh[pousr]_|github_pat_|glpat-|npm_|hf_|A(?:KIA|SIA|KID|Iza)|LTAI|xox|[sr]k_(?:live|test)_|whsec_/
const CREDENTIAL_PATTERNS: ReadonlyArray<readonly [RegExp, CredentialReplacement]> = [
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
  [/\b(Bearer|Basic)((?:[ \t\u00A0]|%20|%0[9AaDd]|\+)+)(?!\[hidden\](?![A-Za-z0-9_~+/=*-]|\.(?![\s]|$)|%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2})|[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]{0,4}[:=][ \t\u00A0]{0,4}(?:(\\{0,15}["'])(?:sk-)?\[hidden\]\3(?=$|[\s,})[\]]|[:;](?:\s|$))|(?:sk-)?\[hidden\](?![A-Za-z0-9_~+/=*-]|\.(?![\s]|$)|%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2})))(?:(?:sk-)?\[hidden\](?:%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2}|[A-Za-z0-9_~+/=*-]|\.(?![\s]|$))(?:%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2}|\[hidden\]|[A-Za-z0-9._~+/=*-])*|(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|\[hidden\](?=[A-Za-z0-9_~+/=*-]|\.(?![\s]|$)|%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2})|[A-Za-z0-9._~+/=*-]){4,})/gi, (match, scheme, sep, _q, offset, full) => {
    const valStart = offset + scheme.length + sep.length
    const matchEnd = offset + match.length
    if (startsWithNextHeader(full.slice(valStart, valStart + 48))) return match
    const val = full.slice(valStart, matchEnd)
    const gluedHiddenMatch = /^(?:sk-)?\[hidden\];?([A-Za-z][A-Za-z0-9_.-]{0,40})[:=]$/.exec(val)
    if (gluedHiddenMatch !== null && isSensitiveCredentialKey(gluedHiddenMatch[1]!, 'keyValue')) {
      const q = readQuoteDelimiter(full, matchEnd)
      if (q !== '' && matchEnd + q.length < full.length && !/[\s,;:})[\]]/.test(full[matchEnd + q.length]!)) return match
    }
    const isAuthHeaderPrefix = AUTH_HEADER_BEFORE_RE.test(full.slice(Math.max(0, offset - 64), offset))
    if (isBenignBearerMetaProse(full, val, matchEnd, isAuthHeaderPrefix)) return match
    if (isAuthHeaderPrefix && BEARER_NUMERIC_STATUS_RE.test(full.slice(valStart, valStart + 24))) return match
    return `${scheme}${sep}[hidden]`
  }],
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
  if (/^x[-_]/i.test(rawKey) && SHARED_SENSITIVE_KEYS.has(normalized.slice(1))) return true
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
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?))((?:\\{0,15}["'])?)([A-Za-z][A-Za-z0-9_-]{1,40})\1[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,15}["'])?)/g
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
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:Bearer|Basic)(?:[ \t\u00A0]|%20|%0[9AaDd]|\+)+\[hidden\])$/i
const ALREADY_REDACTED_PUNCT_RE = /^\[hidden\][.!?:]+$/
const ALREADY_REDACTED_NESTED_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]{0,4}[:=][ \t\u00A0]{0,4}(?:(\\{0,15}["'])(?:sk-)?\[hidden\]\1|(?:sk-)?\[hidden\])$/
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

function scanQueryValueEnd(text: string, valueStart: number): number {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]!
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === '26' || hex === '23') {
        const afterPct = text.slice(valueEnd + 3, valueEnd + 51)
        const keyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})=/.exec(afterPct)
        if ((keyMatch !== null && isSensitiveCredentialKey(keyMatch[1]!, 'keyValue')) || startsWithNextHeader(afterPct)) break
      }
    }
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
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
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === undefined) break
      if (hex === '26' || hex === '23' || hex === '20' || hex === '09' || hex === '0a' || hex === '0d') break
      valueEnd += 3
      continue
    }
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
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
  while (bs < 15 && text[pos + bs] === '\\') bs += 1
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
      if ((bsLen & (bsLen + 1)) === 0) {
        // Raw (`bsLen = 0`) and 1..4× JSON-escaped (`bsLen = 1, 3, 7, 15`) strings:
        // closing quotes carry `bs ≡ bsLen (mod 2*(bsLen+1))`, inner escaped quotes carry
        // `2*bsLen + 1`, and lower-depth quotes terminate an enclosing string.
        const period = (bsLen + 1) * 2
        const rem = bs % period
        if (rem === bsLen) return { valueEnd: quotePos - bsLen, closeEnd: quotePos + 1 }
        if (rem === period - 1) {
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
      if (bs === bsLen) return { valueEnd: quotePos - bsLen, closeEnd: quotePos + 1 }
      if (bs > bsLen) {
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
    if (ch === '\\') {
      let bs = 1
      while (valueEnd + bs < text.length && text[valueEnd + bs] === '\\') bs += 1
      const afterBs = text[valueEnd + bs]
      if (afterBs === '"' || afterBs === "'") {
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
        if (after === undefined || /[\s"'`<>{}.,;:]/.test(after)) break
      } else {
        parenDepth -= 1
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanSingleQueryAuthParam(text: string, pos: number, encoded: boolean): number {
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
    if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!) || (openQuote.length > 1 && (text[innerStart] === '"' || text[innerStart] === "'"))) return -1
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    const unquotedEnd = scanQueryAuthParamValueEnd(text, innerStart, encoded)
    return unquotedEnd > innerStart ? unquotedEnd : -1
  }
  if (text[valStart] === '%') {
    const quoteHex = hexPairAt(text, valStart + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = valStart + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) return quotedEnd
      const unquotedEnd = scanQueryAuthParamValueEnd(text, innerStart, encoded)
      return unquotedEnd > innerStart ? unquotedEnd : -1
    }
  }
  const ch = text[valStart]!
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded)
  return end > valStart ? end : -1
}

function scanQueryAuthParamListEnd(text: string, start: number, encoded: boolean): number {
  let firstEnd = scanSingleQueryAuthParam(text, start, encoded)
  let startsWithHidden = false
  if (firstEnd <= start && text.startsWith('[hidden]', start)) {
    firstEnd = start + 8
    startsWithHidden = true
  }
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  let sawUnredacted = !startsWithHidden
  let committed = sawUnredacted ? firstEnd : -1
  while (cursor < text.length) {
    let next = skipQueryAuthSpaces(text, cursor)
    let nextEnd = -1
    let isComma = false
    if (text[next] === ',') {
      isComma = true
      next = skipQueryAuthSpaces(text, next + 1)
      nextEnd = scanSingleQueryAuthParam(text, next, encoded)
    } else if (text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      isComma = true
      next = skipQueryAuthSpaces(text, next + 3)
      nextEnd = scanSingleQueryAuthParam(text, next, encoded)
    } else if (next > cursor) {
      const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(next, next + 48))
      if (nameMatch !== null && !OUTER_META_KEYS.has(nameMatch[0].toLowerCase())) {
        nextEnd = scanSingleQueryAuthParam(text, next, encoded)
      }
    }
    if (nextEnd <= next) {
      if (isComma) {
        const emptyName = AUTH_PARAM_NAME_RE.exec(text.slice(next, next + 48))
        if (emptyName !== null) {
          const eqPos = skipQueryAuthSpaces(text, next + emptyName[0].length)
          let afterEq = -1
          if (text[eqPos] === '=') afterEq = eqPos + 1
          else if (text[eqPos] === '%' && hexPairAt(text, eqPos + 1) === '3d') afterEq = eqPos + 3
          if (afterEq !== -1) {
            const valStart = skipQueryAuthSpaces(text, afterEq)
            const q = readQuoteDelimiter(text, valStart)
            if (q !== '' && (valStart + q.length >= text.length || /[\s,})\];]/.test(text[valStart + q.length]!) || (q.length > 1 && (text[valStart + q.length] === '"' || text[valStart + q.length] === "'")))) {
              cursor = afterEq
              committed = cursor
            }
          }
        }
      }
      break
    }
    cursor = nextEnd
    const paramRedacted = ALREADY_REDACTED_NESTED_RE.test(text.slice(next, nextEnd)) && isSafeNestedRedactedBoundary(text, nextEnd)
    if (!paramRedacted) sawUnredacted = true
    if (sawUnredacted && (isComma || !paramRedacted)) {
      committed = cursor
    }
  }
  if (startsWithHidden && !sawUnredacted) return -1
  return committed !== -1 ? committed : cursor
}

function scanQueryQuotedValueEnd(text: string, start: number, encoded: boolean): number {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    // Avoid swallowing the closing quote of an outer JSON/log string (e.g. `{"url": "...?token=", "ok": 1}`).
    if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!) || (openQuote.length > 1 && (text[innerStart] === '"' || text[innerStart] === "'"))) {
      return start
    }
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw')
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, innerStart) : scanQueryValueEnd(text, innerStart)
    return fallbackEnd > innerStart ? fallbackEnd : start
  }
  if (text[start] === '%') {
    const quoteHex = hexPairAt(text, start + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = start + 3
      if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]!)) return start
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) return quotedEnd
      const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, innerStart) : scanQueryValueEnd(text, innerStart)
      return fallbackEnd > innerStart ? fallbackEnd : start
    }
  }
  return start
}

function scanQueryAuthPayloadEnd(text: string, start: number, isAuthKey: boolean, encoded: boolean): number {
  if (start >= text.length) return start
  if (isAuthKey) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded)
    if (paramEnd > start) return paramEnd
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded)
  if (quotedEnd > start) return quotedEnd
  return encoded ? scanEncodedQueryValueEnd(text, start) : scanQueryValueEnd(text, start)
}

function scanQueryAuthValueEnd(text: string, valueStart: number, isAuthKey: boolean, encoded: boolean): number {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded ? scanEncodedQueryValueEnd(text, valueStart) : scanQueryValueEnd(text, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd]!)) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart]!)) {
    const schemeLower = text.slice(valueStart, schemeEnd).toLowerCase()
    if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthKey && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
      const afterSep = skipQueryAuthSpaces(text, schemeEnd)
      if (afterSep > schemeEnd) {
        const payloadEnd = scanQueryAuthPayloadEnd(text, afterSep, isAuthKey, encoded)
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
    } else if (valueStart >= text.length || QUERY_VALUE_BREAK.test(text[valueStart]!) || text[valueStart] === ')') {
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
  let low = 0
  let high = spans.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (spans[mid]![1] <= offset) low = mid + 1
    else high = mid
  }
  return low < spans.length && spans[low]![0] <= offset && offset < spans[low]![1]
}

function scanUnquotedKeyValueEnd(text: string, valueStart: number, isCookie: boolean): number {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  while (valueEnd < text.length) {
    const isAtHiddenEnd = (valueEnd === valueStart + 8 && text.startsWith('[hidden]', valueStart))
      || (valueEnd === valueStart + 11 && text.startsWith('sk-[hidden]', valueStart))
    if (
      isAtHiddenEnd
      && (text[valueEnd] === '('
        || GLUED_ASSIGNMENT_START_RE.test(text.slice(valueEnd, valueEnd + 48))
        || (text[valueEnd] === ';' && GLUED_ASSIGNMENT_START_RE.test(text.slice(valueEnd + 1, valueEnd + 49))))
    ) {
      break
    }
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
        if (isAtHiddenEnd) break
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
          if (!startsWithNextHeader(text.slice(next, next + 48)) && COOKIE_PAIR_START_RE.test(text.slice(next, next + 128))) {
            valueEnd = next
            continue
          }
        }
        break
      }
      const semiAssign = GLUED_ASSIGNMENT_START_RE.exec(text.slice(valueEnd + 1, valueEnd + 49))
      if (semiAssign !== null && readQuoteDelimiter(text, valueEnd + 1 + semiAssign[0].length) !== '') {
        break
      }
    }
    valueEnd += 1
  }
  return valueEnd
}

function scanGuardedQuotedPayloadEnd(
  text: string,
  quotePos: number,
  openQuote: string,
  tracker: QuoteTracker | undefined,
  fallbackStart: number,
): number {
  const innerStart = quotePos + openQuote.length
  const enclosing = isEnclosingQuoteAt(text, quotePos, openQuote, tracker)
  if (enclosing && innerStart >= text.length) return fallbackStart
  const quotedEnd = scanQuotedEndMemoized(text, innerStart, openQuote, tracker)
  if (quotedEnd !== undefined) {
    if (enclosing && isEnclosingQuoteClosure(text, text.slice(innerStart, quotedEnd.valueEnd), quotedEnd.closeEnd, openQuote)) {
      return fallbackStart
    }
    const gap = classifyBridgingQuotedGap(text, innerStart, quotedEnd.valueEnd, quotedEnd.closeEnd, openQuote, enclosing, tracker)
    if (gap === 'reject' || (enclosing && gap === 'unclosed')) return fallbackStart
    if (gap === 'ok') return quotedEnd.closeEnd
  }
  if ((enclosing && isUnclosedEnclosingRejection(text, innerStart)) || innerStart >= text.length || /[\s,;:})[\]]/.test(text[innerStart]!)) return fallbackStart
  const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
  return unquotedEnd > innerStart ? unquotedEnd : fallbackStart
}

function scanSingleAuthParam(text: string, pos: number, tracker?: QuoteTracker): number {
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch === null) return -1
  const valStart = pos + keyMatch[0].length
  if (valStart >= text.length) return -1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') return scanGuardedQuotedPayloadEnd(text, valStart, openQuote, tracker, -1)
  const ch = text[valStart]!
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return -1
  const end = scanUnquotedKeyValueEnd(text, valStart, false)
  return end > valStart ? end : -1
}

function scanAuthParamListEnd(text: string, start: number, tracker?: QuoteTracker): number {
  if (tracker !== undefined) advanceQuoteTracker(text, tracker, start)
  const saved = saveTrackerState(tracker)
  let firstEnd = scanSingleAuthParam(text, start, tracker)
  let startsWithHidden = false
  if (firstEnd <= start) {
    restoreTrackerState(tracker, saved)
    if (text.startsWith('[hidden]', start)) {
      firstEnd = start + 8
      startsWithHidden = true
    } else if (text.startsWith('sk-[hidden]', start)) {
      firstEnd = start + 11
      startsWithHidden = true
    }
  }
  if (firstEnd <= start) {
    restoreTrackerState(tracker, saved)
    return -1
  }
  let cursor = firstEnd
  let sawUnredacted = !startsWithHidden
  let committed = sawUnredacted ? firstEnd : -1
  while (cursor < text.length) {
    let next = cursor
    while (text[next] === ' ' || text[next] === '\t') next += 1
    let nextEnd = -1
    let isComma = false
    if (tracker !== undefined) advanceQuoteTracker(text, tracker, next)
    const stepSaved = saveTrackerState(tracker)
    if (text[next] === ',' || (next === cursor && text[next] === ';' && next + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[next + 1]!))) {
      isComma = true
      next += 1
      while (text[next] === ' ' || text[next] === '\t') next += 1
      if (!startsWithNextHeader(text.slice(next, next + 48))) {
        nextEnd = scanSingleAuthParam(text, next, tracker)
      }
    } else if (next === cursor && GLUED_ASSIGNMENT_START_RE.test(text.slice(next, next + 48))) {
      isComma = true
      nextEnd = scanSingleAuthParam(text, next, tracker)
    } else if (next > cursor) {
      const km = AUTH_PARAM_KEY_RE.exec(text.slice(next, next + 64))
      if (km !== null) {
        const isQuotedVal = readQuoteDelimiter(text, next + km[0].length) !== ''
        if (isQuotedVal || ((isSensitiveCredentialKey(km[1]!, 'query') || AUTH_CONTINUATION_KEYS.has(km[1]!.toLowerCase())) && !OUTER_META_KEYS.has(km[1]!.toLowerCase()))) {
          nextEnd = scanSingleAuthParam(text, next, tracker)
        }
      }
    }
    if (nextEnd <= next) {
      restoreTrackerState(tracker, stepSaved)
      break
    }
    cursor = nextEnd
    const paramRedacted = ALREADY_REDACTED_NESTED_RE.test(text.slice(next, nextEnd)) && isSafeNestedRedactedBoundary(text, nextEnd)
    if (!paramRedacted) sawUnredacted = true
    if (sawUnredacted && (isComma || !paramRedacted)) {
      committed = cursor
    }
  }
  if (startsWithHidden && !sawUnredacted) {
    restoreTrackerState(tracker, saved)
    return -1
  }
  return committed !== -1 ? committed : cursor
}

function scanAuthPayloadEnd(text: string, start: number, tracker?: QuoteTracker): number {
  if (start >= text.length) return start
  const paramEnd = scanAuthParamListEnd(text, start, tracker)
  if (paramEnd > start) return paramEnd
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') return scanGuardedQuotedPayloadEnd(text, start, openQuote, tracker, start)
  const unquoted = scanUnquotedKeyValueEnd(text, start, false)
  return tracker !== undefined ? Math.max(unquoted, scanNestedQuotedAssignmentEnd(text, start, tracker)) : unquoted
}

function scanKeyValueEnd(
  text: string,
  valueStart: number,
  openQuote: string,
  normalizedKey: string,
  tracker?: QuoteTracker,
): { valueEnd: number; closeEnd: number; quoted: boolean } {
  if (openQuote !== '') {
    const quotedEnd = scanQuotedEndMemoized(text, valueStart, openQuote, tracker)
    if (quotedEnd !== undefined) {
      return { valueEnd: quotedEnd.valueEnd, closeEnd: quotedEnd.closeEnd, quoted: true }
    }
  }
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  const valueEnd = scanUnquotedKeyValueEnd(text, valueStart, isCookie)
  return { valueEnd, closeEnd: valueEnd, quoted: false }
}

interface QuoteFrame { quote: '"' | "'"; bsLen: number }
interface CachedPos { from: number; pos: number }
interface UnclosedQuoteRange { from: number; stop: number }
interface TrackerSnapshot { pos: number; stack: QuoteFrame[] }
interface QuoteTracker {
  pos: number
  stack: QuoteFrame[]
  unclosedQuotes: Map<string, UnclosedQuoteRange>
  nextChar: Map<string, CachedPos>
  frameClose: Map<string, CachedPos>
}
const PYTHON_STR_PREFIX_RE = /(?:^|[^A-Za-z0-9_])([rbuf]|rb|br|rf|fr)$/i
const PYTHON_STR_LITERAL_PREFIX_RE = /^(?:rb|br|rf|fr|[rbuf])(?=['"\\])/i
const ENGLISH_CONTRACTION_RE = /^(?:t|s|re|ve|ll|d|m)(?![A-Za-z0-9_])/i
function isLikelyApostrophe(text: string, quotePos: number, bs: number, insideSingleQuote: boolean): boolean {
  if (bs !== 0 || insideSingleQuote) return false
  const beforePos = quotePos - 1
  if (beforePos < 0 || !/[A-Za-z0-9_]/.test(text[beforePos]!)) return false
  const pyMatch = PYTHON_STR_PREFIX_RE.exec(text.slice(Math.max(0, beforePos - 2), beforePos + 1))
  if (pyMatch !== null) {
    const charBeforePrefix = beforePos - pyMatch[1]!.length
    if (charBeforePrefix >= 0 && /[=:([,{ \t]/.test(text[charBeforePrefix]!)) return false
    return text[quotePos + 1] !== undefined && ENGLISH_CONTRACTION_RE.test(text.slice(quotePos + 1, quotePos + 4))
  }
  return true
}
function closesQuoteDepth(bs: number, bsLen: number): boolean {
  if ((bsLen & (bsLen + 1)) === 0) return bs % ((bsLen + 1) * 2) === bsLen
  if (bsLen === 2) return bs >= 2 && bs % 2 === 0 && bs % 8 !== 6
  return bs === bsLen
}
function createQuoteTracker(): QuoteTracker {
  return { pos: 0, stack: [], unclosedQuotes: new Map(), nextChar: new Map(), frameClose: new Map() }
}
function saveTrackerState(tracker?: QuoteTracker): TrackerSnapshot | undefined {
  return tracker === undefined ? undefined : { pos: tracker.pos, stack: tracker.stack.slice() }
}
function restoreTrackerState(tracker: QuoteTracker | undefined, saved: TrackerSnapshot | undefined): void {
  if (tracker === undefined || saved === undefined) return
  tracker.pos = saved.pos
  tracker.stack = saved.stack
}
function nextCharPos(text: string, from: number, tracker: QuoteTracker | undefined, needle: string): number {
  const cached = tracker?.nextChar.get(needle)
  if (cached !== undefined && from >= cached.from && from <= cached.pos) return cached.pos
  const idx = text.indexOf(needle, from)
  const pos = idx === -1 ? text.length : idx
  tracker?.nextChar.set(needle, { from, pos })
  return pos
}
function updateQuoteStack(text: string, stack: QuoteFrame[], quotePos: number, quote: '"' | "'", bs: number): void {
  if (quote === "'" && isLikelyApostrophe(text, quotePos, bs, stack.some(frame => frame.quote === "'" && closesQuoteDepth(bs, frame.bsLen)))) return
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    if (stack[k]!.quote === quote && closesQuoteDepth(bs, stack[k]!.bsLen)) {
      stack.length = k
      return
    }
  }
  if (bs <= 15) stack.push({ quote, bsLen: bs })
}
function advanceQuoteTracker(text: string, tracker: QuoteTracker, target: number): void {
  const limit = Math.min(target, text.length)
  if (limit < tracker.pos) {
    tracker.pos = 0
    tracker.stack.length = 0
  }
  let i = tracker.pos
  const stack = tracker.stack
  while (i < limit) {
    const ch = text[i]!
    if (ch === '\n' || ch === '\r') {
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
      } else i += bs
    } else {
      if (ch === '"' || ch === "'") updateQuoteStack(text, stack, i, ch, 0)
      i += 1
    }
  }
  tracker.pos = i
}
function isEnclosingQuoteAt(text: string, quotePos: number, openQuote: string, tracker?: QuoteTracker): boolean {
  if (tracker === undefined) return false
  advanceQuoteTracker(text, tracker, quotePos)
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  for (let k = tracker.stack.length - 1; k >= 0; k -= 1) {
    if (tracker.stack[k]!.quote === quoteChar && closesQuoteDepth(bsLen, tracker.stack[k]!.bsLen)) return true
  }
  return false
}
function nextFrameClose(text: string, from: number, frame: QuoteFrame, tracker?: QuoteTracker): number {
  const key = `${frame.quote}${frame.bsLen}`
  const cached = tracker?.frameClose.get(key)
  if (cached !== undefined && from >= cached.from && from <= cached.pos) return cached.pos
  let k = from
  let found = text.length
  while (k < text.length) {
    const qPos = text.indexOf(frame.quote, k)
    if (qPos === -1) break
    let bs = 0
    while (qPos - 1 - bs >= 0 && text[qPos - 1 - bs] === '\\') bs += 1
    if (qPos - frame.bsLen >= from && closesQuoteDepth(bs, frame.bsLen)) {
      found = qPos - frame.bsLen
      break
    }
    k = qPos + 1
  }
  tracker?.frameClose.set(key, { from, pos: found })
  return found
}
function findEnclosingFrameClose(
  text: string,
  from: number,
  limit: number,
  stack: readonly QuoteFrame[],
  excludeQuote: string,
  excludeBsLen: number,
  tracker?: QuoteTracker,
): number {
  let earliest = limit
  for (let f = stack.length - 1; f >= 0; f -= 1) {
    const frame = stack[f]!
    if (frame.quote === excludeQuote && frame.bsLen === excludeBsLen) continue
    const pos = nextFrameClose(text, from, frame, tracker)
    if (pos < earliest) earliest = pos
  }
  return earliest < limit ? earliest : -1
}
function isHorizontalSpace(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\u00a0'
}
const NESTED_ASSIGNMENT_PREFIX_RE = /[ \t\u00A0]*[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=][ \t\u00A0]*/y
const NESTED_ASSIGNMENT_PREFIX_ENCODED_RE = /[ \t\u00A0]*[A-Za-z][A-Za-z0-9_.-]{0,40}(?:[ \t\u00A0]|%20|%09|\+){0,4}(?:[:=]|%3[Dd])(?:[ \t\u00A0]|%20|%09|\+){0,4}/y
const GLUED_ASSIGNMENT_START_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/
const EMPTY_DELIM_GAP_RE = /^[\s,;:})[\]]+$/
const TRAILING_ASSIGNMENT_TAIL_RE = /(?:[\s,;({[|&?#]|--|%20)(?:\\{0,15}["'])?([A-Za-z][A-Za-z0-9_.-]{0,40})(?:\\{0,15}["'])?[ \t\u00A0]*[:=]$/
const TRAILING_SINGLE_ASSIGNMENT_RE = /^(?:\\{0,15}["'])?([A-Za-z][A-Za-z0-9_.-]{0,40})(?:\\{0,15}["'])?[ \t\u00A0]*[:=]$/
const OPENED_QUOTED_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}/
const BEARER_COLON_PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*:[ \t\u00A0]*/
function isUnclosedEnclosingRejection(text: string, innerStart: number): boolean {
  return (
    innerStart >= text.length
    || /^[\s,;:})[\]]/.test(text[innerStart]!)
    || GLUED_ASSIGNMENT_START_RE.test(text.slice(innerStart, innerStart + 48))
  )
}
function isEnclosingQuoteClosure(text: string, inner: string, closeEnd: number, openQuote: string): boolean {
  if (!(/^[,;})\]]/.test(inner) || (/^[\s:.[!?]/.test(inner) && /\s/.test(inner)))) return false
  if (closeEnd >= text.length) return false
  const afterClose = text[closeEnd]!
  return (
    afterClose !== openQuote[openQuote.length - 1]
    && !/[\s,;:})[\].!?&#/({<]/.test(afterClose)
    && !(openQuote.length > 1 && !openQuote.startsWith('%') && (afterClose === '"' || afterClose === "'"))
  )
}
function isSafeNestedRedactedBoundary(text: string, pos: number): boolean {
  return (
    pos >= text.length
    || /[\s,})[\]]/.test(text[pos]!)
    || ((text[pos] === ':' || text[pos] === ';') && (pos + 1 >= text.length || /\s/.test(text[pos + 1]!)))
  )
}
function scanQuotedEndMemoized(
  text: string,
  innerStart: number,
  openQuote: string,
  tracker?: QuoteTracker,
  queryDelim?: 'raw' | 'encoded',
): { valueEnd: number; closeEnd: number } | undefined {
  const cacheKey = `${openQuote}:${queryDelim ?? ''}`
  const cached = tracker?.unclosedQuotes.get(cacheKey)
  if (cached !== undefined && innerStart >= cached.from && innerStart < cached.stop) return undefined
  const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, queryDelim)
  if (quotedEnd === undefined && tracker !== undefined) {
    let stop = Math.min(nextCharPos(text, innerStart, tracker, '\n'), nextCharPos(text, innerStart, tracker, '\r'))
    const quoteChar = openQuote[openQuote.length - 1]!
    if (openQuote.length > 1) stop = Math.min(stop, nextCharPos(text, innerStart, tracker, quoteChar))
    if (queryDelim !== undefined) {
      stop = Math.min(stop, nextCharPos(text, innerStart, tracker, '&'), nextCharPos(text, innerStart, tracker, '#'))
      if (queryDelim === 'encoded') {
        stop = Math.min(stop, nextCharPos(text, innerStart, tracker, '%26'), nextCharPos(text, innerStart, tracker, '%23'))
      }
    }
    tracker.unclosedQuotes.set(cacheKey, { from: innerStart, stop })
  }
  return quotedEnd
}
function hasSubsequentQuotedClose(
  text: string,
  closeEnd: number,
  openQuote: string,
  tracker?: QuoteTracker,
  queryDelim?: 'raw' | 'encoded',
): boolean {
  let followValueEnd: number | undefined
  let followCloseEnd: number | undefined
  if (openQuote.startsWith('%')) {
    const qHex = openQuote.slice(1).toLowerCase()
    if (qHex === '22' || qHex === '27') {
      followCloseEnd = scanEncodedQuotedEnd(text, closeEnd, qHex, true)
      if (followCloseEnd !== undefined) followValueEnd = followCloseEnd - 3
    }
  } else {
    const followQuoted = scanQuotedEndMemoized(text, closeEnd, openQuote, tracker, queryDelim)
    if (followQuoted !== undefined) {
      followValueEnd = followQuoted.valueEnd
      followCloseEnd = followQuoted.closeEnd
    }
  }
  if (followCloseEnd === undefined || followValueEnd === undefined) return false
  let ftEnd = followValueEnd
  while (ftEnd > closeEnd && isHorizontalSpace(text[ftEnd - 1])) ftEnd -= 1
  if (ftEnd > closeEnd && (text[ftEnd - 1] === '=' || text[ftEnd - 1] === ':')) return false
  if (
    isHorizontalSpace(text[closeEnd])
    && followCloseEnd < text.length
    && !/[\s,;})\]]/.test(text[followCloseEnd]!)
    && !(openQuote.length > 1 && !openQuote.startsWith('%') && (text[followCloseEnd] === '"' || text[followCloseEnd] === "'"))
  ) {
    return false
  }
  return true
}
function classifyBridgingQuotedGap(
  text: string,
  innerStart: number,
  valueEnd: number,
  closeEnd: number,
  openQuote: string,
  enclosing: boolean,
  tracker?: QuoteTracker,
  queryDelim?: 'raw' | 'encoded',
): 'ok' | 'reject' | 'unclosed' {
  const inner = text.slice(innerStart, valueEnd)
  if (inner !== '' && EMPTY_DELIM_GAP_RE.test(inner)) return 'reject'
  const afterClose = text[closeEnd]
  if (
    inner !== ''
    && closeEnd < text.length
    && !/[\r\n,;})\].!?]/.test(afterClose!)
    && !(afterClose === ':' && (closeEnd + 1 >= text.length || /\s/.test(text[closeEnd + 1]!)))
    && !(openQuote.length > 1 && !openQuote.startsWith('%') && (afterClose === '"' || afterClose === "'"))
  ) {
    let tEnd = valueEnd
    while (tEnd > innerStart && isHorizontalSpace(text[tEnd - 1])) tEnd -= 1
    if (tEnd > innerStart && (text[tEnd - 1] === '=' || text[tEnd - 1] === ':')) {
      const tail = text.slice(Math.max(innerStart, tEnd - 64), tEnd)
      const tailMatch = TRAILING_ASSIGNMENT_TAIL_RE.exec(tail)
      if (tailMatch !== null) {
        if (!(enclosing && !/^[\s,;:})[\]]/.test(inner) && isHorizontalSpace(afterClose))) {
          if (hasSubsequentQuotedClose(text, closeEnd, openQuote, tracker, queryDelim)) {
            return enclosing || /^[\s,;:})[\]]/.test(inner) ? 'reject' : 'unclosed'
          }
          if (
            !enclosing
            && isSensitiveCredentialKey(tailMatch[1]!, 'keyValue')
            && isHorizontalSpace(afterClose)
          ) {
            let afterSp = closeEnd
            while (isHorizontalSpace(text[afterSp])) afterSp += 1
            if (
              afterSp < text.length
              && !/[,;})[\]]/.test(text[afterSp]!)
              && !GLUED_ASSIGNMENT_START_RE.test(text.slice(afterSp, afterSp + 48))
            ) {
              return 'unclosed'
            }
          }
        }
      } else if (tEnd - innerStart <= 64 && !isHorizontalSpace(afterClose)) {
        const singleMatch = TRAILING_SINGLE_ASSIGNMENT_RE.exec(tail)
        if (
          singleMatch !== null
          && (isSensitiveCredentialKey(singleMatch[1]!, 'keyValue') || (enclosing && singleMatch[1]!.length <= 16 && /^[a-z][a-z0-9_.-]*$/.test(singleMatch[1]!)))
          && hasSubsequentQuotedClose(text, closeEnd, openQuote, tracker, queryDelim)
        ) {
          return 'reject'
        }
      }
    }
  }
  if (inner !== '' && /^[\s,;:})[\]{(]|[\s,;:})[\]{(]$/.test(inner)) {
    const keyMatch = OPENED_QUOTED_KEY_RE.exec(text.slice(closeEnd, closeEnd + 44))
    if (keyMatch !== null && text.startsWith(openQuote, closeEnd + keyMatch[0].length)) {
      let p = closeEnd + keyMatch[0].length + openQuote.length
      while (isHorizontalSpace(text[p])) p += 1
      if (text[p] === ':' || text[p] === '=') {
        return enclosing || /^[\s,;:})[\]{(]/.test(inner) ? 'reject' : 'unclosed'
      }
    }
  }
  return 'ok'
}
function scanNestedQuotedAssignmentEnd(
  text: string,
  start: number,
  tracker?: QuoteTracker,
  queryDelim?: 'raw' | 'encoded',
): number {
  const firstCh = text[start]
  if (firstCh === undefined || !((firstCh >= 'A' && firstCh <= 'Z') || (firstCh >= 'a' && firstCh <= 'z') || firstCh === ' ' || firstCh === '\t' || firstCh === '\u00a0' || firstCh === '"' || firstCh === "'" || firstCh === '\\')) return -1
  let quotePos = -1
  let quotedKey = false
  if (firstCh !== '"' && firstCh !== "'" && firstCh !== '\\') {
    const prefixRe = queryDelim === 'encoded' ? NESTED_ASSIGNMENT_PREFIX_ENCODED_RE : NESTED_ASSIGNMENT_PREFIX_RE
    prefixRe.lastIndex = start
    const prefix = prefixRe.exec(text)
    if (prefix !== null) quotePos = start + prefix[0].length
  }
  if (quotePos === -1) {
    let keyQuotePos = start
    while (isHorizontalSpace(text[keyQuotePos])) keyQuotePos += 1
    const keyOpenQuote = readQuoteDelimiter(text, keyQuotePos)
    if (keyOpenQuote === '') return -1
    const keyInnerStart = keyQuotePos + keyOpenQuote.length
    const keyMatch = OPENED_QUOTED_KEY_RE.exec(text.slice(keyInnerStart, keyInnerStart + 44))
    if (keyMatch === null || !text.startsWith(keyOpenQuote, keyInnerStart + keyMatch[0].length)) return -1
    let p = skipBearerSpaces(text, keyInnerStart + keyMatch[0].length + keyOpenQuote.length, queryDelim === 'encoded')
    if (text[p] === ':' || text[p] === '=') p += 1
    else if (queryDelim === 'encoded' && text[p] === '%' && hexPairAt(text, p + 1) === '3d') p += 3
    else return -1
    if (isEnclosingQuoteAt(text, keyQuotePos, keyOpenQuote, tracker)) return -1
    quotePos = skipBearerSpaces(text, p, queryDelim === 'encoded')
    quotedKey = true
  }
  const pyStrMatch = PYTHON_STR_LITERAL_PREFIX_RE.exec(text.slice(quotePos, quotePos + 3))
  if (pyStrMatch !== null && readQuoteDelimiter(text, quotePos + pyStrMatch[0].length) !== '') {
    quotePos += pyStrMatch[0].length
  }
  const openQuote = readQuoteDelimiter(text, quotePos)
  if (openQuote === '') {
    if (queryDelim === 'encoded' && text[quotePos] === '%') {
      const quoteHex = hexPairAt(text, quotePos + 1)
      if (quoteHex === '22' || quoteHex === '27') {
        if (tracker !== undefined) advanceQuoteTracker(text, tracker, quotePos)
        const innerStart = quotePos + 3
        const encQuotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, true)
        const scanEncUnclosed = (limit: number): number => {
          if (innerStart >= limit || /[\s,;})\]]/.test(text[innerStart]!)) return -1
          let end = Math.min(scanQueryAuthParamValueEnd(text, innerStart, true), limit)
          if (tracker !== undefined && tracker.stack.length > 0 && end > innerStart) {
            const encStop = findEnclosingFrameClose(text, innerStart, end, tracker.stack, '', -1, tracker)
            if (encStop !== -1) end = Math.min(end, encStop)
          }
          return end > innerStart ? end : -1
        }
        if (encQuotedEnd !== undefined) {
          if (tracker !== undefined && tracker.stack.length > 0) {
            const encStop = findEnclosingFrameClose(text, innerStart, encQuotedEnd, tracker.stack, '', -1, tracker)
            if (encStop !== -1) return scanEncUnclosed(encStop)
          }
          const gap = classifyBridgingQuotedGap(text, innerStart, encQuotedEnd - 3, encQuotedEnd, text.slice(quotePos, quotePos + 3), false, tracker, 'encoded')
          if (gap === 'reject') return -1
          if (gap === 'unclosed') return scanEncUnclosed(text.length)
          return encQuotedEnd
        }
        return scanEncUnclosed(text.length)
      }
    }
    if (
      quotedKey
      && quotePos < text.length
      && !/[\s,;})[\](=]/.test(text[quotePos]!)
      && !startsWithNextHeader(text.slice(quotePos, quotePos + 48))
    ) {
      if (tracker !== undefined) advanceQuoteTracker(text, tracker, quotePos)
      let uEnd = queryDelim !== undefined
        ? scanQueryAuthParamValueEnd(text, quotePos, queryDelim === 'encoded')
        : scanUnquotedKeyValueEnd(text, quotePos, false)
      if (tracker !== undefined && tracker.stack.length > 0 && uEnd > quotePos) {
        const encStop = findEnclosingFrameClose(text, quotePos, uEnd, tracker.stack, '', -1, tracker)
        if (encStop !== -1) uEnd = Math.min(uEnd, encStop)
      }
      if (uEnd > quotePos) return uEnd
    }
    return -1
  }
  const enclosing = isEnclosingQuoteAt(text, quotePos, openQuote, tracker)
  const innerStart = quotePos + openQuote.length
  if (enclosing && innerStart >= text.length) return -1
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]!
  const hasOtherEnclosingFrames = tracker !== undefined
    && tracker.stack.some(frame => frame.quote !== quoteChar || frame.bsLen !== bsLen)
  const quotedEnd = scanQuotedEndMemoized(text, innerStart, openQuote, tracker, queryDelim)
  const scanUnclosedTail = (limit: number): number => {
    if ((enclosing && isUnclosedEnclosingRejection(text, innerStart)) || innerStart >= limit || /[\s,;})\]]/.test(text[innerStart]!)) return -1
    let end = queryDelim !== undefined
      ? scanQueryAuthParamValueEnd(text, innerStart, queryDelim === 'encoded')
      : scanUnquotedKeyValueEnd(text, innerStart, false)
    if (end > limit) end = limit
    if (hasOtherEnclosingFrames && end > innerStart) {
      const encStop = findEnclosingFrameClose(text, innerStart, end, tracker!.stack, quoteChar, bsLen, tracker)
      if (encStop !== -1) end = Math.min(end, encStop)
    }
    return end > innerStart ? end : -1
  }
  if (quotedEnd !== undefined) {
    if (hasOtherEnclosingFrames) {
      const encStop = findEnclosingFrameClose(text, innerStart, quotedEnd.valueEnd, tracker!.stack, quoteChar, bsLen, tracker)
      if (encStop !== -1) return scanUnclosedTail(encStop)
    }
    if (enclosing && isEnclosingQuoteClosure(text, text.slice(innerStart, quotedEnd.valueEnd), quotedEnd.closeEnd, openQuote)) {
      return -1
    }
    const gap = classifyBridgingQuotedGap(text, innerStart, quotedEnd.valueEnd, quotedEnd.closeEnd, openQuote, enclosing, tracker, queryDelim)
    if (gap === 'reject' || (enclosing && gap === 'unclosed')) return -1
    if (gap === 'unclosed') return scanUnclosedTail(text.length)
    let end = quotedEnd.closeEnd
    const extHex = text[end] === '%' ? hexPairAt(text, end + 1) : undefined
    const semiAssignMatch = text[end] === ';' ? GLUED_ASSIGNMENT_START_RE.exec(text.slice(end + 1, end + 49)) : null
    if (
      end < text.length
      && !/[\s,})[\]"'\\]/.test(text[end]!)
      && !((text[end] === ':' || text[end] === ';') && (end + 1 >= text.length || /[\s"'`<>{}),\]]/.test(text[end + 1]!)))
      && !(semiAssignMatch !== null && readQuoteDelimiter(text, end + 1 + semiAssignMatch[0].length) !== '')
      && !(extHex === '2c' || extHex === '20' || extHex === '09' || extHex === '26' || extHex === '23')
      && !(queryDelim !== undefined && (text[end] === '&' || text[end] === '#' || text[end] === '+' || text[end] === '%'))
      && !GLUED_ASSIGNMENT_START_RE.test(text.slice(end, end + 48))
    ) {
      let extEnd = queryDelim !== undefined
        ? scanQueryAuthParamValueEnd(text, end, queryDelim === 'encoded')
        : scanUnquotedKeyValueEnd(text, end, false)
      if (hasOtherEnclosingFrames && extEnd > end) {
        const encStop = findEnclosingFrameClose(text, end, extEnd, tracker!.stack, quoteChar, bsLen, tracker)
        if (encStop !== -1) extEnd = Math.min(extEnd, encStop)
      }
      if (extEnd > end) end = extEnd
    }
    return end
  }
  return scanUnclosedTail(text.length)
}
const BEARER_PREFIX_RE = /\b(?:Bearer|Basic)(?:[ \t\u00A0]|%20|%0[9AaDd]|\+)+/gi
const BEARER_QUICK_RE = /\b(?:bearer|basic)/i
const OUTER_META_KEYS = new Set([
  'status', 'code', 'ok', 'error', 'message', 'reason', 'detail', 'line', 'col',
  'count', 'retry', 'timeout', 'duration', 'elapsed', 'pid', 'port', 'host', 'path', 'url', 'method',
])
const AUTH_CONTINUATION_KEYS = new Set([
  'mac', 'response', 'digest', 'oauth_token', 'oauth_signature', 'oauth_consumer_key', 'oauth_verifier',
])
const BEARER_KEY_PEEK_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*(?:[:=]|%3[Dd])/
const BEARER_KEY_PEEK_ENCODED_RE = /^([A-Za-z][A-Za-z0-9_.-]{0,40})(?:[ \t\u00A0]|%20|%09|\+){0,4}(?:[:=]|%3[Dd])/
const AUTH_HEADER_BEFORE_RE = /(?:^|[\s"'({[,;?&#]|%3[Ff]|%2[63])(?:\\{0,15}["'])?(?:proxy-)?authorization(?:\\{0,15}["'])?(?:[ \t\u00A0]|%20|%09|\+){0,4}(?:[:=]|%3[Dd])(?:[ \t\u00A0]|%20|%09|\+){0,4}(?:\\{0,15}["'])?$/i
function skipBearerSpaces(text: string, pos: number, allowQuerySpaces: boolean): number {
  let p = pos
  while (p < text.length) {
    if (isHorizontalSpace(text[p]) || (allowQuerySpaces && text[p] === '+')) p += 1
    else if (allowQuerySpaces && text[p] === '%') {
      const h = hexPairAt(text, p + 1)
      if (h === '20' || h === '09') p += 3
      else break
    } else break
  }
  return p
}
function hasRawQueryContextBefore(text: string, index: number): boolean {
  const minPos = Math.max(0, index - 64)
  for (let p = index - 1; p >= minPos; p -= 1) {
    const ch = text[p]!
    if (/[\s"'`<>]/.test(ch)) return false
    if (ch === '?' || ch === '&' || ch === '#') return true
  }
  return false
}
const BEARER_NUMERIC_STATUS_RE = /^(?:status|code)[ \t\u00A0]*:[ \t\u00A0]*\d{1,5}(?=$|[\s,;})\]])$/i
function isBenignBearerMetaProse(text: string, key: string, sepPos: number, isAuthHeaderPrefix: boolean): boolean {
  if (isAuthHeaderPrefix) return false
  const lower = key.toLowerCase()
  if (!OUTER_META_KEYS.has(lower) && lower !== 'header') return false
  if (isSensitiveCredentialKey(key, 'keyValue')) return false
  return text[sepPos] === ':' && isHorizontalSpace(text[sepPos + 1])
}
function isAllowedSpaceAuthParam(key: string, quotedVal: boolean, isAuthHeaderPrefix: boolean): boolean {
  const lower = key.toLowerCase()
  if (isSensitiveCredentialKey(key, 'query') || AUTH_CONTINUATION_KEYS.has(lower)) {
    return quotedVal || !OUTER_META_KEYS.has(lower)
  }
  return quotedVal && (isAuthHeaderPrefix || !OUTER_META_KEYS.has(lower))
}
function hasAuthHeaderBefore(text: string, index: number): boolean {
  if (index < 14) return false
  const start = Math.max(0, index - 64)
  let hasZ = false
  for (let p = index - 1; p >= start; p -= 1) {
    const ch = text[p]!
    if (ch === 'z' || ch === 'Z') { hasZ = true; break }
  }
  return hasZ && AUTH_HEADER_BEFORE_RE.test(text.slice(start, index))
}
function redactBearerNestedAssignments(text: string): string {
  if (!BEARER_QUICK_RE.test(text)) return text
  const hasQuotes = text.includes('"') || text.includes("'")
  BEARER_PREFIX_RE.lastIndex = 0
  let tracker: QuoteTracker | undefined
  const getTracker = (): QuoteTracker => (tracker ??= createQuoteTracker())
  let out = ''
  let copied = 0
  for (let match = BEARER_PREFIX_RE.exec(text); match !== null; match = BEARER_PREFIX_RE.exec(text)) {
    const valueStart = match.index + match[0].length
    const allowQuerySpaces = /%(?:20|0[9ad])/i.test(match[0]) || match[0].includes('+')
    const queryDelim: 'raw' | 'encoded' | undefined = allowQuerySpaces ? 'encoded' : (hasRawQueryContextBefore(text, match.index) ? 'raw' : undefined)
    const isAuthHeaderPrefix = hasAuthHeaderBefore(text, match.index)
    let matchSaved: TrackerSnapshot | undefined
    const getMatchTracker = (): QuoteTracker | undefined => {
      if (!hasQuotes) return undefined
      const trk = getTracker()
      if (matchSaved === undefined) {
        advanceQuoteTracker(text, trk, valueStart)
        matchSaved = saveTrackerState(trk)
      }
      return trk
    }
    const firstValCh = text[valueStart]
    const mayStartNested = (hasQuotes || allowQuerySpaces)
      && firstValCh !== undefined
      && ((firstValCh >= 'A' && firstValCh <= 'Z') || (firstValCh >= 'a' && firstValCh <= 'z') || firstValCh === ' ' || firstValCh === '\t' || firstValCh === '\u00a0'
        || ((firstValCh === '"' || firstValCh === "'" || firstValCh === '\\') && /^\\{0,15}["'][A-Za-z][A-Za-z0-9_.-]{0,40}\\{0,15}["'][ \t\u00A0]*(?:[:=]|%3[Dd])/.test(text.slice(valueStart, valueStart + 64))))
    let end = mayStartNested ? scanNestedQuotedAssignmentEnd(text, valueStart, getMatchTracker(), queryDelim) : -1
    let firstWasUnquoted = false
    if (end > valueStart && !isAuthHeaderPrefix) {
      const firstQuotedKey = (allowQuerySpaces ? BEARER_KEY_PEEK_ENCODED_RE : BEARER_KEY_PEEK_RE).exec(text.slice(valueStart, valueStart + 64))
      if (firstQuotedKey !== null) {
        const sepPos = valueStart + firstQuotedKey[0].length - (firstQuotedKey[0].endsWith('=') || firstQuotedKey[0].endsWith(':') ? 1 : 3)
        if (isBenignBearerMetaProse(text, firstQuotedKey[1]!, sepPos, isAuthHeaderPrefix)) {
          firstWasUnquoted = true
        }
      }
    }
    if (end <= valueStart) {
      const hiddenLen = text.startsWith('[hidden]', valueStart) ? 8 : (text.startsWith('sk-[hidden]', valueStart) ? 11 : 0)
      if (hiddenLen > 0) {
        let gluedStart = valueStart + hiddenLen
        if (text[gluedStart] === ';' && gluedStart + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[gluedStart + 1]!)) {
          gluedStart += 1
        }
        if (GLUED_ASSIGNMENT_START_RE.test(text.slice(gluedStart, gluedStart + 48))) {
          const gluedEnd = Math.max(
            scanNestedQuotedAssignmentEnd(text, gluedStart, getMatchTracker(), queryDelim),
            scanSingleAuthParam(text, gluedStart, getMatchTracker()),
          )
          if (gluedEnd > gluedStart) end = gluedEnd
        }
        if (end <= valueStart) {
          let p = valueStart + hiddenLen
          while (p < text.length && !/[\s"'\\,})[\]]/.test(text[p]!)) p += 1
          if (p > valueStart + hiddenLen && (text[p - 1] === '=' || text[p - 1] === ':')) {
            const q = readQuoteDelimiter(text, p)
            if (q !== '' && !isEnclosingQuoteAt(text, p, q, getMatchTracker())) {
              const qEnd = scanGuardedQuotedPayloadEnd(text, p, q, getMatchTracker(), -1)
              if (qEnd > p) end = qEnd
            }
          }
        }
      }
    }
    if (end <= valueStart) {
      const firstKey = (allowQuerySpaces ? BEARER_KEY_PEEK_ENCODED_RE : BEARER_KEY_PEEK_RE).exec(text.slice(valueStart, valueStart + 64))
      if (firstKey === null) {
        restoreTrackerState(tracker, matchSaved)
        continue
      }
      const sepPos = valueStart + firstKey[0].length - (firstKey[0].endsWith('=') || firstKey[0].endsWith(':') ? 1 : 3)
      if (isBenignBearerMetaProse(text, firstKey[1]!, sepPos, isAuthHeaderPrefix)) {
        restoreTrackerState(tracker, matchSaved)
        continue
      }
      const firstValPos = skipBearerSpaces(text, valueStart + firstKey[0].length, allowQuerySpaces)
      if (readQuoteDelimiter(text, firstValPos) !== '') {
        restoreTrackerState(tracker, matchSaved)
        continue
      }
      let uEnd = -1
      if (allowQuerySpaces) {
        uEnd = scanSingleQueryAuthParam(text, valueStart, true)
      } else if (text[sepPos] === ':') {
        if (firstValPos < text.length && !/[\s"'=;,})\]]/.test(text[firstValPos]!)) {
          uEnd = scanUnquotedKeyValueEnd(text, firstValPos, false)
        }
      } else {
        uEnd = scanSingleAuthParam(text, valueStart, getMatchTracker())
      }
      if (uEnd <= firstValPos) {
        restoreTrackerState(tracker, matchSaved)
        continue
      }
      const trk = getMatchTracker()
      if (trk !== undefined) {
        advanceQuoteTracker(text, trk, firstValPos)
        if (trk.stack.length > 0) {
          const encStop = findEnclosingFrameClose(text, firstValPos, uEnd, trk.stack, '', -1, trk)
          if (encStop !== -1) uEnd = encStop
        }
      }
      if (uEnd <= firstValPos) {
        restoreTrackerState(tracker, matchSaved)
        continue
      }
      const hasUnredactedSemi = text.slice(firstValPos, uEnd).includes(';')
        && !(ALREADY_REDACTED_NESTED_RE.test(text.slice(valueStart, uEnd)) && isSafeNestedRedactedBoundary(text, uEnd))
      const isUnspacedColon = text[sepPos] === ':' && firstValPos === sepPos + 1
      const isSensitiveColon = text[sepPos] === ':'
        && !startsWithNextHeader(text.slice(valueStart, valueStart + 48))
        && (isSensitiveCredentialKey(firstKey[1]!, 'keyValue')
          || (isAuthHeaderPrefix && !BEARER_NUMERIC_STATUS_RE.test(text.slice(valueStart, valueStart + 24))))
      const commitSingleUnquoted = hasUnredactedSemi || isUnspacedColon || isSensitiveColon
      const afterFirst = skipBearerSpaces(text, uEnd, allowQuerySpaces)
      const isSemiAfter = afterFirst === uEnd && text[afterFirst] === ';' && afterFirst + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[afterFirst + 1]!)
      if (!commitSingleUnquoted && !isSemiAfter && text[afterFirst] !== ',' && !(text[afterFirst] === '%' && hexPairAt(text, afterFirst + 1) === '2c')) {
        let sepQuerySpaces = allowQuerySpaces
        let nextCand = afterFirst
        if (!allowQuerySpaces && text[afterFirst] === '%' && (hexPairAt(text, afterFirst + 1) === '20' || hexPairAt(text, afterFirst + 1) === '09')) {
          sepQuerySpaces = true
          nextCand = skipBearerSpaces(text, afterFirst, true)
        }
        if (nextCand <= uEnd) {
          restoreTrackerState(tracker, matchSaved)
          continue
        }
        const nextKey = (sepQuerySpaces ? BEARER_KEY_PEEK_ENCODED_RE : BEARER_KEY_PEEK_RE).exec(text.slice(nextCand, nextCand + 64))
        if (nextKey === null) {
          restoreTrackerState(tracker, matchSaved)
          continue
        }
        const nextValPos = skipBearerSpaces(text, nextCand + nextKey[0].length, sepQuerySpaces)
        const nextValQuoted = readQuoteDelimiter(text, nextValPos) !== ''
          || (sepQuerySpaces && text[nextValPos] === '%' && (hexPairAt(text, nextValPos + 1) === '22' || hexPairAt(text, nextValPos + 1) === '27'))
        if (!isAllowedSpaceAuthParam(nextKey[1]!, nextValQuoted, isAuthHeaderPrefix)) {
          restoreTrackerState(tracker, matchSaved)
          continue
        }
      }
      end = uEnd
      firstWasUnquoted = !commitSingleUnquoted
    }
    let scanEnd = end
    let sawUnredacted = !(ALREADY_REDACTED_NESTED_RE.test(text.slice(valueStart, end)) && isSafeNestedRedactedBoundary(text, end))
    let committedEnd = !firstWasUnquoted && sawUnredacted ? end : -1
    let paramCount = 1
    while (scanEnd < text.length) {
      let commaPos = skipBearerSpaces(text, scanEnd, allowQuerySpaces)
      let afterComma = -1
      let isComma = false
      let paramQuerySpaces = allowQuerySpaces
      if (text[commaPos] === ',' || (commaPos === scanEnd && text[commaPos] === ';' && commaPos + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[commaPos + 1]!))) {
        isComma = true
        afterComma = commaPos + 1
      } else if (commaPos === scanEnd && GLUED_ASSIGNMENT_START_RE.test(text.slice(commaPos, commaPos + 48))) {
        isComma = true
        afterComma = commaPos
      } else if (text[commaPos] === '%' && hexPairAt(text, commaPos + 1) === '2c') {
        isComma = true
        paramQuerySpaces = true
        afterComma = commaPos + 3
      } else if (!allowQuerySpaces && text[commaPos] === '%') {
        const spHex = hexPairAt(text, commaPos + 1)
        if (spHex === '20' || spHex === '09') {
          paramQuerySpaces = true
          commaPos = skipBearerSpaces(text, commaPos, true)
          if (text[commaPos] === ',') {
            isComma = true
            afterComma = commaPos + 1
          } else if (text[commaPos] === '%' && hexPairAt(text, commaPos + 1) === '2c') {
            isComma = true
            afterComma = commaPos + 3
          }
        }
      }
      const nextStart = isComma ? skipBearerSpaces(text, afterComma, paramQuerySpaces) : commaPos
      if (nextStart >= text.length || (!isComma && nextStart <= scanEnd)) break
      const keyPeek = (paramQuerySpaces ? BEARER_KEY_PEEK_ENCODED_RE : BEARER_KEY_PEEK_RE).exec(text.slice(nextStart, nextStart + 64))
      let peekValQuoted = false
      if (keyPeek !== null) {
        const peekValPos = skipBearerSpaces(text, nextStart + keyPeek[0].length, paramQuerySpaces)
        peekValQuoted = readQuoteDelimiter(text, peekValPos) !== ''
          || (paramQuerySpaces && text[peekValPos] === '%' && (hexPairAt(text, peekValPos + 1) === '22' || hexPairAt(text, peekValPos + 1) === '27'))
      }
      if (isComma) {
        if (!isAuthHeaderPrefix && keyPeek !== null && OUTER_META_KEYS.has(keyPeek[1]!.toLowerCase()) && !peekValQuoted) break
      } else {
        if (keyPeek === null || !isAllowedSpaceAuthParam(keyPeek[1]!, peekValQuoted, isAuthHeaderPrefix)) break
      }
      const paramQueryDelim: 'raw' | 'encoded' | undefined = paramQuerySpaces ? 'encoded' : queryDelim
      let nextEnd = scanNestedQuotedAssignmentEnd(text, nextStart, getMatchTracker(), paramQueryDelim)
      if (nextEnd <= nextStart) {
        if (paramQuerySpaces) {
          const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(nextStart, nextStart + 48))
          if (nameMatch !== null) {
            const eqPos = skipBearerSpaces(text, nextStart + nameMatch[0].length, true)
            let afterEq = -1
            if (text[eqPos] === '=') afterEq = eqPos + 1
            else if (text[eqPos] === '%' && hexPairAt(text, eqPos + 1) === '3d') afterEq = eqPos + 3
            if (afterEq !== -1) {
              const valPos = skipBearerSpaces(text, afterEq, true)
              const q = readQuoteDelimiter(text, valPos)
              const trk = getMatchTracker()
              if (trk !== undefined) advanceQuoteTracker(text, trk, valPos)
              if (q === '' || (text[eqPos] === '%' && !isEnclosingQuoteAt(text, valPos, q, trk))) {
                nextEnd = scanSingleQueryAuthParam(text, nextStart, true)
                if (nextEnd > valPos && q !== '' && text.endsWith(q, nextEnd) && nextEnd >= valPos + q.length * 2) {
                  const gap = classifyBridgingQuotedGap(text, valPos + q.length, nextEnd - q.length, nextEnd, q, false, trk, 'encoded')
                  if (gap === 'reject') nextEnd = -1
                  else if (gap === 'unclosed') {
                    const uEnd = scanQueryAuthParamValueEnd(text, valPos + q.length, true)
                    nextEnd = uEnd > valPos + q.length ? uEnd : -1
                  }
                }
                if (nextEnd > valPos && trk !== undefined && trk.stack.length > 0) {
                  const encStop = findEnclosingFrameClose(text, valPos, nextEnd, trk.stack, '', -1, trk)
                  if (encStop !== -1) nextEnd = encStop > valPos ? encStop : -1
                }
              }
            }
          }
        } else {
          const paramKey = AUTH_PARAM_KEY_RE.exec(text.slice(nextStart, nextStart + 64))
          if (paramKey !== null && readQuoteDelimiter(text, nextStart + paramKey[0].length) === '') {
            nextEnd = scanSingleAuthParam(text, nextStart, getMatchTracker())
          } else {
            const colonParam = BEARER_COLON_PARAM_KEY_RE.exec(text.slice(nextStart, nextStart + 64))
            if (colonParam !== null) {
              const valStart = nextStart + colonParam[0].length
              if (readQuoteDelimiter(text, valStart) === '' && valStart < text.length && !/[\s"'=;,})\]]/.test(text[valStart]!)) {
                let uEnd = scanUnquotedKeyValueEnd(text, valStart, false)
                const trk = getMatchTracker()
                if (trk !== undefined) {
                  advanceQuoteTracker(text, trk, valStart)
                  if (uEnd > valStart && trk.stack.length > 0) {
                    const encStop = findEnclosingFrameClose(text, valStart, uEnd, trk.stack, '', -1, trk)
                    if (encStop !== -1) uEnd = encStop
                  }
                }
                if (uEnd > valStart) nextEnd = uEnd
              }
            }
          }
        }
      }
      if (nextEnd <= nextStart) break
      scanEnd = nextEnd
      paramCount += 1
      const paramRedacted = ALREADY_REDACTED_NESTED_RE.test(text.slice(nextStart, nextEnd)) && isSafeNestedRedactedBoundary(text, nextEnd)
      if (!paramRedacted) sawUnredacted = true
      if (sawUnredacted && (!firstWasUnquoted || paramCount >= 2) && (isComma || !paramRedacted)) {
        committedEnd = scanEnd
      }
    }
    if (committedEnd === -1) {
      restoreTrackerState(tracker, matchSaved)
      BEARER_PREFIX_RE.lastIndex = valueStart
      continue
    }
    end = committedEnd
    out += text.slice(copied, match.index) + match[0] + '[hidden]'
    copied = end
    BEARER_PREFIX_RE.lastIndex = end
  }
  return copied === 0 ? text : out + text.slice(copied)
}

function redactKeyValueCredentials(
  text: string,
  keySpans: ReadonlyArray<readonly [number, number]>,
): string {
  if (!text.includes(':') && !text.includes('=')) return text
  let placeholderSpans: ReadonlyArray<readonly [number, number]> | undefined
  const getPlaceholderSpans = (): ReadonlyArray<readonly [number, number]> => (placeholderSpans ??= atomicPlaceholderSpans(text))
  const hasQuotes = text.includes('"') || text.includes("'")
  let tracker: QuoteTracker | undefined
  const getTracker = (): QuoteTracker | undefined => (hasQuotes ? (tracker ??= createQuoteTracker()) : undefined)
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
    const pSpans = getPlaceholderSpans()
    if (pSpans.length > 0 && insideAnySpan(pSpans, keyStart)) continue
    const normalizedKey = normalizeSensitiveKey(rawKey)
    const isAuthHeader = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueStart = match.index + match[0].length
    if (openQuote === '' && startsWithNextHeader(text.slice(valueStart, valueStart + 48))) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
    }
    const openEnclosing = openQuote !== '' && isEnclosingQuoteAt(text, valueStart - openQuote.length, openQuote, getTracker())
    if (openEnclosing && valueStart >= text.length) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
    }
    const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
    const scanned = scanKeyValueEnd(text, valueStart, openQuote, normalizedKey, getTracker())
    let actualValueStart = valueStart
    let valueEnd = scanned.valueEnd
    let quoted = scanned.quoted
    if (openEnclosing && !quoted && isUnclosedEnclosingRejection(text, valueStart)) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
    }
    if (!quoted && openQuote === '' && hasQuotes) {
      const pyMatch = PYTHON_STR_LITERAL_PREFIX_RE.exec(text.slice(valueStart, valueStart + 3))
      if (pyMatch !== null) {
        const pyQuotePos = valueStart + pyMatch[0].length
        const pyQuote = readQuoteDelimiter(text, pyQuotePos)
        if (pyQuote !== '') {
          const pyEnd = scanGuardedQuotedPayloadEnd(text, pyQuotePos, pyQuote, getTracker(), -1)
          if (pyEnd > valueEnd) valueEnd = pyEnd
        }
      }
    }
    if (!quoted && openQuote !== '' && !openEnclosing && valueEnd === valueStart && isHorizontalSpace(text[valueStart])) {
      let afterSp = valueStart
      while (isHorizontalSpace(text[afterSp])) afterSp += 1
      if (afterSp < text.length && !/[,;})[\]]/.test(text[afterSp]!) && !startsWithNextHeader(text.slice(afterSp, afterSp + 48))) {
        const spEnd = scanUnquotedKeyValueEnd(text, afterSp, isCookie)
        if (spEnd > afterSp) {
          actualValueStart = afterSp
          valueEnd = spEnd
        }
      }
    }
    if (valueEnd === actualValueStart) {
      if (quoted) KEY_VALUE_CANDIDATE_RE.lastIndex = scanned.closeEnd
      continue
    }
    if (quoted) {
      const quotedRaw = text.slice(valueStart, valueEnd)
      const afterQuotedSlice = text.slice(scanned.closeEnd, scanned.closeEnd + 24)
      if (!isAuthHeader && !isCookie && isSensitiveCredentialKey(quotedRaw, 'keyValue') && /^[ \t\u00A0]*[:=]/.test(afterQuotedSlice)) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart - openQuote.length
        continue
      }
      if (openEnclosing && isEnclosingQuoteClosure(text, quotedRaw, scanned.closeEnd, openQuote)) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
        continue
      }
      const gap = classifyBridgingQuotedGap(text, valueStart, valueEnd, scanned.closeEnd, openQuote, openEnclosing, getTracker())
      if (gap === 'reject' || (openEnclosing && gap === 'unclosed')) {
        KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
        continue
      }
      if (gap === 'unclosed') {
        quoted = false
        valueEnd = scanUnquotedKeyValueEnd(text, valueStart, isCookie)
        if (valueEnd === valueStart) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
          continue
        }
      } else if (!match[0].includes('=') && quotedRaw !== '[hidden]' && quotedRaw !== 'sk-[hidden]') {
        let sepPos = scanned.closeEnd
        while (isHorizontalSpace(text[sepPos])) sepPos += 1
        if (text[sepPos] === ':' || text[sepPos] === '=') {
          let rhsPos = sepPos + 1
          while (isHorizontalSpace(text[rhsPos])) rhsPos += 1
          const rhsQuote = readQuoteDelimiter(text, rhsPos)
          let rhsEnd = -1
          if (rhsQuote !== '') {
            rhsEnd = scanGuardedQuotedPayloadEnd(text, rhsPos, rhsQuote, getTracker(), -1)
          } else if (
            rhsPos < text.length
            && !KEY_VALUE_BREAK.test(text[rhsPos]!)
            && !/[({[\]};,.]/.test(text[rhsPos]!)
            && !startsWithNextHeader(text.slice(rhsPos, rhsPos + 48))
          ) {
            rhsEnd = scanUnquotedKeyValueEnd(text, rhsPos, isCookie)
            if (hasQuotes) rhsEnd = Math.max(rhsEnd, scanNestedQuotedAssignmentEnd(text, rhsPos, getTracker()))
            if (rhsEnd > rhsPos) {
              const rhsFirstWord = text.slice(rhsPos, rhsEnd)
              if (
                isHorizontalSpace(text[rhsEnd])
                && (AUTH_SCHEME_TOKEN_RE.test(rhsFirstWord) || COLON_PREFIX_TOKEN_RE.test(rhsFirstWord))
              ) {
                let afterRhs = rhsEnd
                while (isHorizontalSpace(text[afterRhs])) afterRhs += 1
                const afterRhsSlice = text.slice(afterRhs, afterRhs + 48)
                const metaPeek = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(afterRhsSlice)
                const isMetaAssign = metaPeek !== null && OUTER_META_KEYS.has(metaPeek[1]!.toLowerCase())
                if (afterRhs < text.length && text[afterRhs] !== '(' && !startsWithNextHeader(afterRhsSlice) && !isMetaAssign) {
                  const afterRhsQuote = readQuoteDelimiter(text, afterRhs)
                  const secondEnd = afterRhsQuote !== ''
                    ? scanGuardedQuotedPayloadEnd(text, afterRhs, afterRhsQuote, getTracker(), afterRhs)
                    : Math.max(scanUnquotedKeyValueEnd(text, afterRhs, false), hasQuotes ? scanNestedQuotedAssignmentEnd(text, afterRhs, getTracker()) : -1)
                  if (secondEnd > afterRhs) rhsEnd = secondEnd
                }
              }
            }
          }
          if (rhsEnd > rhsPos) {
            if (isAuthHeader) {
              while (rhsEnd < text.length) {
                let next = rhsEnd
                while (isHorizontalSpace(text[next])) next += 1
                if (text[next] !== ',') break
                next += 1
                while (isHorizontalSpace(text[next])) next += 1
                if (next >= text.length || startsWithNextHeader(text.slice(next, next + 48))) break
                const nextEnd = Math.max(
                  scanSingleAuthParam(text, next, getTracker()),
                  hasQuotes ? scanNestedQuotedAssignmentEnd(text, next, getTracker()) : -1,
                )
                if (nextEnd <= next) break
                rhsEnd = nextEnd
              }
            } else if (isCookie) {
              while (rhsEnd < text.length) {
                let semi = rhsEnd
                while (isHorizontalSpace(text[semi])) semi += 1
                if (text[semi] !== ';') break
                let next = semi + 1
                while (isHorizontalSpace(text[next])) next += 1
                if (next >= text.length || startsWithNextHeader(text.slice(next, next + 48))) break
                const nextEnd = Math.max(
                  COOKIE_PAIR_START_RE.test(text.slice(next, next + 128)) ? scanUnquotedKeyValueEnd(text, next, true) : -1,
                  hasQuotes ? scanNestedQuotedAssignmentEnd(text, next, getTracker()) : -1,
                )
                if (nextEnd <= next) break
                rhsEnd = nextEnd
              }
            }
            out += text.slice(copied, valueStart - openQuote.length) + '[hidden]'
            copied = rhsEnd
            KEY_VALUE_CANDIDATE_RE.lastIndex = rhsEnd
            continue
          }
        }
      }
    }
    let authSchemePrefix = ''
    if (quoted) {
      const quotedRaw = text.slice(valueStart, valueEnd)
      const schemeMatch = QUOTED_AUTH_SCHEME_RE.exec(quotedRaw)
      if (schemeMatch !== null && schemeMatch[0].length < quotedRaw.length) {
        const schemeLower = schemeMatch[1]!.toLowerCase()
        if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
          authSchemePrefix = schemeMatch[0]
        }
      }
    } else {
      const firstWordRaw = text.slice(actualValueStart, valueEnd)
      const firstWord = firstWordRaw.toLowerCase()
      const hasSpaceAfter = isHorizontalSpace(text[valueEnd])
      if (hasSpaceAfter && firstWord !== '[hidden]') {
        let afterSpace = valueEnd
        while (isHorizontalSpace(text[afterSpace])) afterSpace += 1
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
        if (isNextHeader && isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord)) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = afterSpace
          continue
        }
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            let nextEnd: number
            if (isAuthHeader) {
              nextEnd = BEARER_NUMERIC_STATUS_RE.test(text.slice(afterSpace, afterSpace + 24))
                ? afterSpace
                : scanAuthPayloadEnd(text, afterSpace, getTracker())
            } else {
              const afterQuote = readQuoteDelimiter(text, afterSpace)
              if (afterQuote !== '') {
                nextEnd = scanGuardedQuotedPayloadEnd(text, afterSpace, afterQuote, getTracker(), afterSpace)
              } else {
                const unq = scanUnquotedKeyValueEnd(text, afterSpace, false)
                nextEnd = hasQuotes ? Math.max(unq, scanNestedQuotedAssignmentEnd(text, afterSpace, getTracker())) : unq
              }
            }
            if (nextEnd > afterSpace) {
              authSchemePrefix = text.slice(actualValueStart, afterSpace)
              valueEnd = nextEnd
            }
          } else if (isAuthHeader && AUTH_SCHEME_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const nextEnd = scanAuthPayloadEnd(text, afterSpace, getTracker())
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          } else if (COLON_PREFIX_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterQuote = readQuoteDelimiter(text, afterSpace)
            let nextEnd: number
            if (afterQuote !== '') {
              nextEnd = scanGuardedQuotedPayloadEnd(text, afterSpace, afterQuote, getTracker(), afterSpace)
            } else {
              const unq = scanUnquotedKeyValueEnd(text, afterSpace, false)
              nextEnd = hasQuotes ? Math.max(unq, scanNestedQuotedAssignmentEnd(text, afterSpace, getTracker())) : unq
            }
            if (nextEnd > afterSpace) {
              valueEnd = nextEnd
            }
          }
        }
      }
    }
    if (!quoted && hasQuotes) {
      const nestedEnd = scanNestedQuotedAssignmentEnd(text, actualValueStart, getTracker())
      if (nestedEnd > valueEnd) {
        valueEnd = nestedEnd
        if (isCookie) {
          while (valueEnd < text.length) {
            let semi = valueEnd
            while (isHorizontalSpace(text[semi])) semi += 1
            if (text[semi] !== ';') break
            let next = semi + 1
            while (isHorizontalSpace(text[next])) next += 1
            if (next >= text.length || startsWithNextHeader(text.slice(next, next + 48))) break
            const nextEnd = Math.max(
              COOKIE_PAIR_START_RE.test(text.slice(next, next + 128)) ? scanUnquotedKeyValueEnd(text, next, true) : -1,
              scanNestedQuotedAssignmentEnd(text, next, getTracker()),
            )
            if (nextEnd <= next) break
            valueEnd = nextEnd
          }
        }
      }
    }
    const rawValue = text.slice(actualValueStart, valueEnd)
    const nextIndex = quoted ? scanned.closeEnd : valueEnd
    if (
      ALREADY_REDACTED_VALUE_RE.test(rawValue)
      || (ALREADY_REDACTED_NESTED_RE.test(rawValue) && isSafeNestedRedactedBoundary(text, nextIndex))
      || (authSchemePrefix !== '' && (rawValue.slice(authSchemePrefix.length) === '[hidden]' || ALREADY_REDACTED_PUNCT_RE.test(rawValue.slice(authSchemePrefix.length))))
      || ALREADY_REDACTED_PUNCT_RE.test(rawValue)
    ) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = nextIndex
      continue
    }
    out += text.slice(copied, actualValueStart) + authSchemePrefix + '[hidden]'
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
  if (STANDALONE_CREDENTIAL_QUICK_RE.test(out)) {
    for (let i = 0; i < CREDENTIAL_PATTERNS.length - 1; i += 1) {
      const [pattern, replacement] = CREDENTIAL_PATTERNS[i]!
      out = typeof replacement === 'function' ? out.replace(pattern, replacement) : out.replace(pattern, replacement)
    }
  }
  out = redactBearerNestedAssignments(out)
  if (BEARER_QUICK_RE.test(out)) {
    const [bearerPattern, bearerReplacement] = CREDENTIAL_PATTERNS[CREDENTIAL_PATTERNS.length - 1]!
    out = typeof bearerReplacement === 'function' ? out.replace(bearerPattern, bearerReplacement) : out.replace(bearerPattern, bearerReplacement)
  }
  out = redactEncodedQueryCredentials(out)
  const queryCleaned = redactQueryCredentials(out)
  out = redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans)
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
