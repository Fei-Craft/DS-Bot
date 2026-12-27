// Diagnostics: what went wrong on this host, kept where the user can see it and report it.
// DSH mounts no exporter for ctx.logger once it has started, so warnings would otherwise
// reach only stderr. Entries are kept in memory and in <home>/logs/diagnostics.jsonl, so
// a report written after a restart still has them. Every text is cleaned of saved keys,
// credential-like strings and the home folder before it is kept and again before it is
// shown, because the report is meant for a public issue.
import { readFileSync } from 'node:fs'
import { appendFile, mkdir, readFile, rename, stat, writeFile } from 'node:fs/promises'
import { arch, homedir, platform, release } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { format } from 'node:util'
import { redactSecretsForLog } from '../shared/secret-mask.js'

export const KEEP = 200
const LOG_MAX_BYTES = 1 << 20
const STACK_LINES = 8
const TEXT_MAX = 2000
export const REPORT_ENTRIES = 20
export const DS_BOT_REPO = 'Fei-Craft/DS-Bot'
export const ISSUES_URL = `https://github.com/${DS_BOT_REPO}/issues/new`

// Shapes of credentials that are not saved keys: provider keys, bearer/basic tokens,
// and structured key or password fields. Bearer/Basic runs before URL query parsing
// so decoded `?auth=Bearer secret` never loses its scheme prefix, and URL query
// parsing tracks query key spans so standalone key/value matching never swallows
// unrelated neighboring query parameters.
const STANDALONE_CREDENTIAL_QUICK_RE = /sk-|gh[pousr]_|github_pat_|AKIA|xox|AIza|eyJ/
const CREDENTIALS = [
  [/\bsk-[A-Za-z0-9_*.-]{6,}/g, 'sk-[hidden]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[hidden]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[hidden]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[hidden]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[hidden]'],
  // JSON web tokens: three base64url parts, the first always starting eyJ.
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[hidden]'],
  [/\b(Bearer|Basic)((?:[ \t\u00A0]|%20|%0[9AaDd]|\+)+)(?!\[hidden\](?![A-Za-z0-9_~+/=*-]|\.(?![\s]|$)|%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2})|[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]{0,4}[:=][ \t\u00A0]{0,4}(?:(\\{0,15}["'])(?:sk-)?\[hidden\]\3(?=$|[\s,})[\]]|[:;](?:\s|$))|(?:sk-)?\[hidden\](?![A-Za-z0-9_~+/=*-]|\.(?![\s]|$)|%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2})))(?:(?:sk-)?\[hidden\](?:%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2}|[A-Za-z0-9_~+/=*-]|\.(?![\s]|$))(?:%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2}|\[hidden\]|[A-Za-z0-9._~+/=*-])*|(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|\[hidden\](?=[A-Za-z0-9_~+/=*-]|\.(?![\s]|$)|%(?!20|0[9AaDd]|2[36Cc]|3[Bb])[0-9A-Fa-f]{2})|[A-Za-z0-9._~+/=*-]){4,})/gi, (match, scheme, sep, _q, offset, full) => {
    const valStart = offset + scheme.length + sep.length
    const matchEnd = offset + match.length
    if (startsWithNextHeader(full.slice(valStart, valStart + 48))) return match
    const val = full.slice(valStart, matchEnd)
    const gluedHiddenMatch = /^(?:sk-)?\[hidden\];?([A-Za-z][A-Za-z0-9_.-]{0,40})[:=]$/.exec(val)
    if (gluedHiddenMatch !== null && isSensitiveCredentialKey(gluedHiddenMatch[1], 'keyValue')) {
      const q = readQuoteDelimiter(full, matchEnd)
      if (q !== '' && matchEnd + q.length < full.length && !/[\s,;:})[\]]/.test(full[matchEnd + q.length])) return match
    }
    const isAuthHeaderPrefix = AUTH_HEADER_BEFORE_RE.test(full.slice(Math.max(0, offset - 64), offset))
    if (isBenignBearerMetaProse(full, val, matchEnd, isAuthHeaderPrefix)) return match
    if (isAuthHeaderPrefix && BEARER_NUMERIC_STATUS_RE.test(full.slice(valStart, valStart + 24))) return match
    return `${scheme}${sep}[hidden]`
  }],
]
// Normalized (lowercase, `_` and `-` stripped) credential keys shared by URL query,
// percent-encoded query, and standalone key=value / header / JSON redaction (kept aligned
// with `link/src/socket-diagnostics.ts`).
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
const QUERY_ONLY_SENSITIVE_KEYS = new Set([
  'key',
  'auth',
  'sig',
  'signature',
  'code',
  'session',
  'sid',
])
const normalizeSensitiveKey = raw => raw.toLowerCase().replace(/[_-]/g, '')
const isSensitiveCredentialKey = (rawKey, mode) => {
  const normalized = normalizeSensitiveKey(rawKey)
  if (SHARED_SENSITIVE_KEYS.has(normalized)) return true
  if (/^x[-_]/i.test(rawKey) && SHARED_SENSITIVE_KEYS.has(normalized.slice(1))) return true
  return mode === 'query' && QUERY_ONLY_SENSITIVE_KEYS.has(normalized)
}

// Runs after `redactQueryCredentials`, skipping matches whose key starts inside a
// parsed URL query key span or atomic placeholder while standalone key/password fields
// (including CLI `--flag=`, backslash-escaped JSON/quoted forms, and keys after
// percent-encoded whitespace/delimiter escapes) still consume `&` and `#` inside the
// credential value instead of leaking suffixes, keeping hyphenated non-flag keys
// (e.g. `non-secret=ok`) intact.
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?))((?:\\{0,15}["'])?)([A-Za-z][A-Za-z0-9_-]{1,40})\1[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,15}["'])?)/g
const KEY_VALUE_BREAK = /[\s"',}]/
const COOKIE_PAIR_START_RE = /^[A-Za-z0-9_!#$%&'*+.^`|~-]+=/
// Standard RFC 9110 / proxy / cloud HTTP authentication schemes (kept aligned with
// `link/src/socket-diagnostics.ts`).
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
const startsWithNextHeader = (slice) => {
  const match = HEADER_NAME_START_RE.exec(slice)
  if (match === null) return false
  const lower = match[1].toLowerCase()
  return KNOWN_HTTP_HEADER_NAMES.has(lower)
    || lower.startsWith('x-')
    || lower.startsWith('sec-websocket-')
    || lower.startsWith('accept-')
    || SHARED_SENSITIVE_KEYS.has(normalizeSensitiveKey(lower))
}
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:Bearer|Basic)(?:[ \t\u00A0]|%20|%0[9AaDd]|\+)+\[hidden\])$/i
const ALREADY_REDACTED_PUNCT_RE = /^\[hidden\][.!?:]+$/
const ALREADY_REDACTED_NESTED_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]{0,4}[:=][ \t\u00A0]{0,4}(?:(\\{0,15}["'])(?:sk-)?\[hidden\]\1|(?:sk-)?\[hidden\])$/
const ENCODED_SCHEME_SEP_RE = /%3[Aa]%2[Ff]%2[Ff]/g

const QUERY_KEY_BREAK = /[\s=&?#;:,/"'`()<>\]{}[]/
// Brackets and balanced parentheses stay inside query values: RFC 3986 allows
// `(` and `)` in query values (`?token=demo(tail)&v=1`), while an unmatched outer
// `)` closing a parenthesized URL `(https://example.test?token=abc)` ends the value.
const QUERY_VALUE_BREAK = /[\s&#"'`<>{}]/
const WELL_FORMED_QUERY_KEY_RE = /^[A-Za-z][A-Za-z0-9_-]*(?:\.[A-Za-z0-9_-]+)*$/
const isHexCharCode = code => (code >= 0x30 && code <= 0x39)
  || (code >= 0x41 && code <= 0x46)
  || (code >= 0x61 && code <= 0x66)
const hexPairAt = (text, pos) => (pos + 1 < text.length && isHexCharCode(text.charCodeAt(pos)) && isHexCharCode(text.charCodeAt(pos + 1))
  ? text.slice(pos, pos + 2).toLowerCase()
  : undefined)
const isWhitespaceChar = ch => ch !== undefined && /\s/.test(ch)
const isHorizontalSpace = ch => ch === ' ' || ch === '\t' || ch === '\u00a0'
const skipWhitespace = (text, pos) => {
  let next = pos
  while (next < text.length && isWhitespaceChar(text[next])) next += 1
  return next
}
const skipEncodedWhitespace = (text, pos) => {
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
const redactEncodedUrlUserinfo = (text) => {
  if (!text.includes('%')) return text
  ENCODED_SCHEME_SEP_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match
  while ((match = ENCODED_SCHEME_SEP_RE.exec(text)) !== null) {
    const sepIdx = match.index
    let schemeStart = sepIdx
    while (schemeStart > 0 && sepIdx - schemeStart < 31 && /[A-Za-z0-9.-]/.test(text[schemeStart - 1])) {
      if (schemeStart >= 3 && text[schemeStart - 3] === '%' && hexPairAt(text, schemeStart - 2) !== undefined) break
      schemeStart -= 1
    }
    while (schemeStart < sepIdx && !/[A-Za-z]/.test(text[schemeStart])) {
      schemeStart += 1
    }
    const schemeLen = sepIdx - schemeStart
    if (schemeLen < 2) continue
    const precededByPercentEscape = schemeStart >= 3
      && text[schemeStart - 3] === '%'
      && hexPairAt(text, schemeStart - 2) !== undefined
    if (schemeStart > 0 && !precededByPercentEscape && /[A-Za-z0-9_]/.test(text[schemeStart - 1])) continue

    const authStart = sepIdx + 9
    let lastAt = -1
    let j = authStart
    while (j < text.length) {
      const ch = text[j]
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
const scanQueryValueEnd = (text, valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
    if (QUERY_VALUE_BREAK.test(ch)) break
    if (ch === '%') {
      const hex = hexPairAt(text, valueEnd + 1)
      if (hex === '26' || hex === '23') {
        const afterPct = text.slice(valueEnd + 3, valueEnd + 51)
        const keyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})=/.exec(afterPct)
        if ((keyMatch !== null && isSensitiveCredentialKey(keyMatch[1], 'keyValue')) || startsWithNextHeader(afterPct)) break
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
const scanEncodedQueryValueEnd = (text, valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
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
const readQuoteDelimiter = (text, pos) => {
  let bs = 0
  while (bs < 15 && text[pos + bs] === '\\') bs += 1
  const ch = text[pos + bs]
  if (ch === '"' || ch === "'") return text.slice(pos, pos + bs + 1)
  return ''
}
const scanQuotedEnd = (text, valueStart, openQuote, queryDelim) => {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]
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
const skipQueryAuthSpaces = (text, pos) => {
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
const scanEncodedQuotedEnd = (text, valueStart, quoteHex, encoded) => {
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]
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
const scanQueryAuthParamValueEnd = (text, valueStart, encoded) => {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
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
const scanSingleQueryAuthParam = (text, pos, encoded) => {
  const nameMatch = AUTH_PARAM_NAME_RE.exec(text.slice(pos, pos + 48))
  if (nameMatch === null) return -1
  const eqPos = skipQueryAuthSpaces(text, pos + nameMatch[0].length)
  let afterEq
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
    if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]) || (openQuote.length > 1 && (text[innerStart] === '"' || text[innerStart] === "'"))) return -1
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
  const ch = text[valStart]
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded)
  return end > valStart ? end : -1
}
const scanQueryAuthParamListEnd = (text, start, encoded) => {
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
            if (q !== '' && (valStart + q.length >= text.length || /[\s,})\];]/.test(text[valStart + q.length]) || (q.length > 1 && (text[valStart + q.length] === '"' || text[valStart + q.length] === "'")))) {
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
const scanQueryQuotedValueEnd = (text, start, encoded) => {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    // Avoid swallowing the closing quote of an outer JSON/log string (e.g. `{"url": "...?token=", "ok": 1}`).
    if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]) || (openQuote.length > 1 && (text[innerStart] === '"' || text[innerStart] === "'"))) {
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
      if (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart])) return start
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) return quotedEnd
      const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, innerStart) : scanQueryValueEnd(text, innerStart)
      return fallbackEnd > innerStart ? fallbackEnd : start
    }
  }
  return start
}
const scanQueryAuthPayloadEnd = (text, start, isAuthKey, encoded) => {
  if (start >= text.length) return start
  if (isAuthKey) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded)
    if (paramEnd > start) return paramEnd
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded)
  if (quotedEnd > start) return quotedEnd
  return encoded ? scanEncodedQueryValueEnd(text, start) : scanQueryValueEnd(text, start)
}
const scanQueryAuthValueEnd = (text, valueStart, isAuthKey, encoded) => {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded ? scanEncodedQueryValueEnd(text, valueStart) : scanQueryValueEnd(text, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd])) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart])) {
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
const redactEncodedQueryCredentials = (text) => {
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
      const ch = text[keyEnd]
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
const redactQueryCredentials = (text) => {
  let out = ''
  let copied = 0
  let i = 0
  const keySpans = []
  const outPos = index => out.length + (index - copied)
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
    while (keyEnd < text.length && !QUERY_KEY_BREAK.test(text[keyEnd])) keyEnd += 1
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
    } else if (valueStart >= text.length || QUERY_VALUE_BREAK.test(text[valueStart]) || text[valueStart] === ')') {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
    }
    i = valueEnd
  }
  return { text: copied === 0 ? text : out + text.slice(copied), keySpans }
}
const scanUnquotedKeyValueEnd = (text, valueStart, isCookie) => {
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
    const ch = text[valueEnd]
    if (isCookie && valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        if (openQuote.length === 1 && (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]))) {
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
const scanGuardedQuotedPayloadEnd = (text, quotePos, openQuote, tracker, fallbackStart) => {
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
  if ((enclosing && isUnclosedEnclosingRejection(text, innerStart)) || innerStart >= text.length || /[\s,;:})[\]]/.test(text[innerStart])) return fallbackStart
  const unquotedEnd = scanUnquotedKeyValueEnd(text, innerStart, false)
  return unquotedEnd > innerStart ? unquotedEnd : fallbackStart
}
const scanSingleAuthParam = (text, pos, tracker) => {
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch === null) return -1
  const valStart = pos + keyMatch[0].length
  if (valStart >= text.length) return -1
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') return scanGuardedQuotedPayloadEnd(text, valStart, openQuote, tracker, -1)
  const ch = text[valStart]
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return -1
  const end = scanUnquotedKeyValueEnd(text, valStart, false)
  return end > valStart ? end : -1
}
const scanAuthParamListEnd = (text, start, tracker) => {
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
    if (text[next] === ',' || (next === cursor && text[next] === ';' && next + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[next + 1]))) {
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
        if (isQuotedVal || ((isSensitiveCredentialKey(km[1], 'query') || AUTH_CONTINUATION_KEYS.has(km[1].toLowerCase())) && !OUTER_META_KEYS.has(km[1].toLowerCase()))) {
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
const scanAuthPayloadEnd = (text, start, tracker) => {
  if (start >= text.length) return start
  const paramEnd = scanAuthParamListEnd(text, start, tracker)
  if (paramEnd > start) return paramEnd
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') return scanGuardedQuotedPayloadEnd(text, start, openQuote, tracker, start)
  const unquoted = scanUnquotedKeyValueEnd(text, start, false)
  return tracker !== undefined ? Math.max(unquoted, scanNestedQuotedAssignmentEnd(text, start, tracker)) : unquoted
}
const scanKeyValueEnd = (text, valueStart, openQuote, normalizedKey, tracker) => {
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
const PYTHON_STR_PREFIX_RE = /(?:^|[^A-Za-z0-9_])([rbuf]|rb|br|rf|fr)$/i
const PYTHON_STR_LITERAL_PREFIX_RE = /^(?:rb|br|rf|fr|[rbuf])(?=['"\\])/i
const ENGLISH_CONTRACTION_RE = /^(?:t|s|re|ve|ll|d|m)(?![A-Za-z0-9_])/i
const isLikelyApostrophe = (text, quotePos, bs, insideSingleQuote) => {
  if (bs !== 0 || insideSingleQuote) return false
  const beforePos = quotePos - 1
  if (beforePos < 0 || !/[A-Za-z0-9_]/.test(text[beforePos])) return false
  const pyMatch = PYTHON_STR_PREFIX_RE.exec(text.slice(Math.max(0, beforePos - 2), beforePos + 1))
  if (pyMatch !== null) {
    const charBeforePrefix = beforePos - pyMatch[1].length
    if (charBeforePrefix >= 0 && /[=:([,{ \t]/.test(text[charBeforePrefix])) return false
    return text[quotePos + 1] !== undefined && ENGLISH_CONTRACTION_RE.test(text.slice(quotePos + 1, quotePos + 4))
  }
  return true
}
const closesQuoteDepth = (bs, bsLen) => {
  if ((bsLen & (bsLen + 1)) === 0) return bs % ((bsLen + 1) * 2) === bsLen
  if (bsLen === 2) return bs >= 2 && bs % 2 === 0 && bs % 8 !== 6
  return bs === bsLen
}
const createQuoteTracker = () => ({
  pos: 0,
  stack: [],
  unclosedQuotes: new Map(),
  nextChar: new Map(),
  frameClose: new Map(),
})
const saveTrackerState = tracker => (tracker === undefined ? undefined : { pos: tracker.pos, stack: tracker.stack.slice() })
const restoreTrackerState = (tracker, saved) => {
  if (tracker === undefined || saved === undefined) return
  tracker.pos = saved.pos
  tracker.stack = saved.stack
}
const nextCharPos = (text, from, tracker, needle) => {
  const cached = tracker?.nextChar.get(needle)
  if (cached !== undefined && from >= cached.from && from <= cached.pos) return cached.pos
  const idx = text.indexOf(needle, from)
  const pos = idx === -1 ? text.length : idx
  tracker?.nextChar.set(needle, { from, pos })
  return pos
}
const updateQuoteStack = (text, stack, quotePos, quote, bs) => {
  if (quote === "'" && isLikelyApostrophe(text, quotePos, bs, stack.some(frame => frame.quote === "'" && closesQuoteDepth(bs, frame.bsLen)))) return
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    if (stack[k].quote === quote && closesQuoteDepth(bs, stack[k].bsLen)) {
      stack.length = k
      return
    }
  }
  if (bs <= 15) stack.push({ quote, bsLen: bs })
}
const advanceQuoteTracker = (text, tracker, target) => {
  const limit = Math.min(target, text.length)
  if (limit < tracker.pos) {
    tracker.pos = 0
    tracker.stack.length = 0
  }
  let i = tracker.pos
  const stack = tracker.stack
  while (i < limit) {
    const ch = text[i]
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
const isEnclosingQuoteAt = (text, quotePos, openQuote, tracker) => {
  if (tracker === undefined) return false
  advanceQuoteTracker(text, tracker, quotePos)
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  for (let k = tracker.stack.length - 1; k >= 0; k -= 1) {
    if (tracker.stack[k].quote === quoteChar && closesQuoteDepth(bsLen, tracker.stack[k].bsLen)) return true
  }
  return false
}
const nextFrameClose = (text, from, frame, tracker) => {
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
const findEnclosingFrameClose = (text, from, limit, stack, excludeQuote, excludeBsLen, tracker) => {
  let earliest = limit
  for (let f = stack.length - 1; f >= 0; f -= 1) {
    const frame = stack[f]
    if (frame.quote === excludeQuote && frame.bsLen === excludeBsLen) continue
    const pos = nextFrameClose(text, from, frame, tracker)
    if (pos < earliest) earliest = pos
  }
  return earliest < limit ? earliest : -1
}
const NESTED_ASSIGNMENT_PREFIX_RE = /[ \t\u00A0]*[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=][ \t\u00A0]*/y
const NESTED_ASSIGNMENT_PREFIX_ENCODED_RE = /[ \t\u00A0]*[A-Za-z][A-Za-z0-9_.-]{0,40}(?:[ \t\u00A0]|%20|%09|\+){0,4}(?:[:=]|%3[Dd])(?:[ \t\u00A0]|%20|%09|\+){0,4}/y
const GLUED_ASSIGNMENT_START_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/
const EMPTY_DELIM_GAP_RE = /^[\s,;:})[\]]+$/
const TRAILING_ASSIGNMENT_TAIL_RE = /(?:[\s,;({[|&?#]|--|%20)(?:\\{0,15}["'])?([A-Za-z][A-Za-z0-9_.-]{0,40})(?:\\{0,15}["'])?[ \t\u00A0]*[:=]$/
const TRAILING_SINGLE_ASSIGNMENT_RE = /^(?:\\{0,15}["'])?([A-Za-z][A-Za-z0-9_.-]{0,40})(?:\\{0,15}["'])?[ \t\u00A0]*[:=]$/
const OPENED_QUOTED_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}/
const BEARER_COLON_PARAM_KEY_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*:[ \t\u00A0]*/
const isUnclosedEnclosingRejection = (text, innerStart) => (
  innerStart >= text.length
  || /^[\s,;:})[\]]/.test(text[innerStart])
  || GLUED_ASSIGNMENT_START_RE.test(text.slice(innerStart, innerStart + 48))
)
const isEnclosingQuoteClosure = (text, inner, closeEnd, openQuote) => {
  if (!(/^[,;})\]]/.test(inner) || (/^[\s:.[!?]/.test(inner) && /\s/.test(inner)))) return false
  if (closeEnd >= text.length) return false
  const afterClose = text[closeEnd]
  return (
    afterClose !== openQuote[openQuote.length - 1]
    && !/[\s,;:})[\].!?&#/({<]/.test(afterClose)
    && !(openQuote.length > 1 && !openQuote.startsWith('%') && (afterClose === '"' || afterClose === "'"))
  )
}
const isSafeNestedRedactedBoundary = (text, pos) => (
  pos >= text.length
  || /[\s,})[\]]/.test(text[pos])
  || ((text[pos] === ':' || text[pos] === ';') && (pos + 1 >= text.length || /\s/.test(text[pos + 1])))
)
const scanQuotedEndMemoized = (text, innerStart, openQuote, tracker, queryDelim) => {
  const cacheKey = `${openQuote}:${queryDelim ?? ''}`
  const cached = tracker?.unclosedQuotes.get(cacheKey)
  if (cached !== undefined && innerStart >= cached.from && innerStart < cached.stop) return undefined
  const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, queryDelim)
  if (quotedEnd === undefined && tracker !== undefined) {
    let stop = Math.min(nextCharPos(text, innerStart, tracker, '\n'), nextCharPos(text, innerStart, tracker, '\r'))
    const quoteChar = openQuote[openQuote.length - 1]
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
const hasSubsequentQuotedClose = (text, closeEnd, openQuote, tracker, queryDelim) => {
  let followValueEnd
  let followCloseEnd
  if (openQuote.startsWith('%')) {
    followCloseEnd = scanEncodedQuotedEnd(text, closeEnd, openQuote.slice(1).toLowerCase(), true)
    if (followCloseEnd !== undefined) followValueEnd = followCloseEnd - 3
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
    && !/[\s,;})\]]/.test(text[followCloseEnd])
    && !(openQuote.length > 1 && !openQuote.startsWith('%') && (text[followCloseEnd] === '"' || text[followCloseEnd] === "'"))
  ) {
    return false
  }
  return true
}
const classifyBridgingQuotedGap = (text, innerStart, valueEnd, closeEnd, openQuote, enclosing, tracker, queryDelim) => {
  const inner = text.slice(innerStart, valueEnd)
  if (inner !== '' && EMPTY_DELIM_GAP_RE.test(inner)) return 'reject'
  const afterClose = text[closeEnd]
  if (
    inner !== ''
    && closeEnd < text.length
    && !/[\r\n,;})\].!?]/.test(afterClose)
    && !(afterClose === ':' && (closeEnd + 1 >= text.length || /\s/.test(text[closeEnd + 1])))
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
            && isSensitiveCredentialKey(tailMatch[1], 'keyValue')
            && isHorizontalSpace(afterClose)
          ) {
            let afterSp = closeEnd
            while (isHorizontalSpace(text[afterSp])) afterSp += 1
            if (
              afterSp < text.length
              && !/[,;})[\]]/.test(text[afterSp])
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
          && (isSensitiveCredentialKey(singleMatch[1], 'keyValue') || (enclosing && singleMatch[1].length <= 16 && /^[a-z][a-z0-9_.-]*$/.test(singleMatch[1])))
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
const scanNestedQuotedAssignmentEnd = (text, start, tracker, queryDelim) => {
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
        const scanEncUnclosed = (limit) => {
          if (innerStart >= limit || /[\s,;})\]]/.test(text[innerStart])) return -1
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
      && !/[\s,;})[\](=]/.test(text[quotePos])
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
  const quoteChar = openQuote[bsLen]
  const hasOtherEnclosingFrames = tracker !== undefined
    && tracker.stack.some(frame => frame.quote !== quoteChar || frame.bsLen !== bsLen)
  const quotedEnd = scanQuotedEndMemoized(text, innerStart, openQuote, tracker, queryDelim)
  const scanUnclosedTail = (limit) => {
    if ((enclosing && isUnclosedEnclosingRejection(text, innerStart)) || innerStart >= limit || /[\s,;})\]]/.test(text[innerStart])) return -1
    let end = queryDelim !== undefined
      ? scanQueryAuthParamValueEnd(text, innerStart, queryDelim === 'encoded')
      : scanUnquotedKeyValueEnd(text, innerStart, false)
    if (end > limit) end = limit
    if (hasOtherEnclosingFrames && end > innerStart) {
      const encStop = findEnclosingFrameClose(text, innerStart, end, tracker.stack, quoteChar, bsLen, tracker)
      if (encStop !== -1) end = Math.min(end, encStop)
    }
    return end > innerStart ? end : -1
  }
  if (quotedEnd !== undefined) {
    if (hasOtherEnclosingFrames) {
      const encStop = findEnclosingFrameClose(text, innerStart, quotedEnd.valueEnd, tracker.stack, quoteChar, bsLen, tracker)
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
      && !/[\s,})[\]"'\\]/.test(text[end])
      && !((text[end] === ':' || text[end] === ';') && (end + 1 >= text.length || /[\s"'`<>{}),\]]/.test(text[end + 1])))
      && !(semiAssignMatch !== null && readQuoteDelimiter(text, end + 1 + semiAssignMatch[0].length) !== '')
      && !(extHex === '2c' || extHex === '20' || extHex === '09' || extHex === '26' || extHex === '23')
      && !(queryDelim !== undefined && (text[end] === '&' || text[end] === '#' || text[end] === '+' || text[end] === '%'))
      && !GLUED_ASSIGNMENT_START_RE.test(text.slice(end, end + 48))
    ) {
      let extEnd = queryDelim !== undefined
        ? scanQueryAuthParamValueEnd(text, end, queryDelim === 'encoded')
        : scanUnquotedKeyValueEnd(text, end, false)
      if (hasOtherEnclosingFrames && extEnd > end) {
        const encStop = findEnclosingFrameClose(text, end, extEnd, tracker.stack, quoteChar, bsLen, tracker)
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
const skipBearerSpaces = (text, pos, allowQuerySpaces) => {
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
const hasRawQueryContextBefore = (text, index) => {
  const minPos = Math.max(0, index - 64)
  for (let p = index - 1; p >= minPos; p -= 1) {
    const ch = text[p]
    if (/[\s"'`<>]/.test(ch)) return false
    if (ch === '?' || ch === '&' || ch === '#') return true
  }
  return false
}
const BEARER_NUMERIC_STATUS_RE = /^(?:status|code)[ \t\u00A0]*:[ \t\u00A0]*\d{1,5}(?=$|[\s,;})\]])$/i
const isBenignBearerMetaProse = (text, key, sepPos, isAuthHeaderPrefix) => {
  if (isAuthHeaderPrefix) return false
  const lower = key.toLowerCase()
  if (!OUTER_META_KEYS.has(lower) && lower !== 'header') return false
  if (isSensitiveCredentialKey(key, 'keyValue')) return false
  return text[sepPos] === ':' && isHorizontalSpace(text[sepPos + 1])
}
const isAllowedSpaceAuthParam = (key, quotedVal, isAuthHeaderPrefix) => {
  const lower = key.toLowerCase()
  if (isSensitiveCredentialKey(key, 'query') || AUTH_CONTINUATION_KEYS.has(lower)) {
    return quotedVal || !OUTER_META_KEYS.has(lower)
  }
  return quotedVal && (isAuthHeaderPrefix || !OUTER_META_KEYS.has(lower))
}
const hasAuthHeaderBefore = (text, index) => {
  if (index < 14) return false
  const start = Math.max(0, index - 64)
  let hasZ = false
  for (let p = index - 1; p >= start; p -= 1) {
    const ch = text[p]
    if (ch === 'z' || ch === 'Z') { hasZ = true; break }
  }
  return hasZ && AUTH_HEADER_BEFORE_RE.test(text.slice(start, index))
}
const redactBearerNestedAssignments = (text) => {
  if (!BEARER_QUICK_RE.test(text)) return text
  const hasQuotes = text.includes('"') || text.includes("'")
  BEARER_PREFIX_RE.lastIndex = 0
  let tracker
  const getTracker = () => (tracker ??= createQuoteTracker())
  let out = ''
  let copied = 0
  for (let match = BEARER_PREFIX_RE.exec(text); match !== null; match = BEARER_PREFIX_RE.exec(text)) {
    const valueStart = match.index + match[0].length
    const allowQuerySpaces = /%(?:20|0[9ad])/i.test(match[0]) || match[0].includes('+')
    const queryDelim = allowQuerySpaces ? 'encoded' : (hasRawQueryContextBefore(text, match.index) ? 'raw' : undefined)
    const isAuthHeaderPrefix = hasAuthHeaderBefore(text, match.index)
    let matchSaved
    const getMatchTracker = () => {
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
        if (isBenignBearerMetaProse(text, firstQuotedKey[1], sepPos, isAuthHeaderPrefix)) {
          firstWasUnquoted = true
        }
      }
    }
    if (end <= valueStart) {
      const hiddenLen = text.startsWith('[hidden]', valueStart) ? 8 : (text.startsWith('sk-[hidden]', valueStart) ? 11 : 0)
      if (hiddenLen > 0) {
        let gluedStart = valueStart + hiddenLen
        if (text[gluedStart] === ';' && gluedStart + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[gluedStart + 1])) {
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
          while (p < text.length && !/[\s"'\\,})[\]]/.test(text[p])) p += 1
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
      if (isBenignBearerMetaProse(text, firstKey[1], sepPos, isAuthHeaderPrefix)) {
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
        if (firstValPos < text.length && !/[\s"'=;,})\]]/.test(text[firstValPos])) {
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
        && (isSensitiveCredentialKey(firstKey[1], 'keyValue')
          || (isAuthHeaderPrefix && !BEARER_NUMERIC_STATUS_RE.test(text.slice(valueStart, valueStart + 24))))
      const commitSingleUnquoted = hasUnredactedSemi || isUnspacedColon || isSensitiveColon
      const afterFirst = skipBearerSpaces(text, uEnd, allowQuerySpaces)
      const isSemiAfter = afterFirst === uEnd && text[afterFirst] === ';' && afterFirst + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[afterFirst + 1])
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
        if (!isAllowedSpaceAuthParam(nextKey[1], nextValQuoted, isAuthHeaderPrefix)) {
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
      if (text[commaPos] === ',' || (commaPos === scanEnd && text[commaPos] === ';' && commaPos + 1 < text.length && !/[\s"'`<>{}),\]]/.test(text[commaPos + 1]))) {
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
        if (!isAuthHeaderPrefix && keyPeek !== null && OUTER_META_KEYS.has(keyPeek[1].toLowerCase()) && !peekValQuoted) break
      } else {
        if (keyPeek === null || !isAllowedSpaceAuthParam(keyPeek[1], peekValQuoted, isAuthHeaderPrefix)) break
      }
      const paramQueryDelim = paramQuerySpaces ? 'encoded' : queryDelim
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
              if (readQuoteDelimiter(text, valStart) === '' && valStart < text.length && !/[\s"'=;,})\]]/.test(text[valStart])) {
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
const redactKeyValueCredentials = (text, keySpans) => {
  if (!text.includes(':') && !text.includes('=')) return text
  let protectedSpans
  const getProtectedSpans = () => (protectedSpans ??= text.includes('[') ? placeholderSpans(text, { includeFileUri: false }) : [])
  const hasQuotes = text.includes('"') || text.includes("'")
  let tracker
  const getTracker = () => (hasQuotes ? (tracker ??= createQuoteTracker()) : undefined)
  KEY_VALUE_CANDIDATE_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match
  while ((match = KEY_VALUE_CANDIDATE_RE.exec(text)) !== null) {
    const keyStart = match.index + match[1].length
    const rawKey = match[2]
    const openQuote = match[3] ?? ''
    if (!isSensitiveCredentialKey(rawKey, 'keyValue')) continue
    if (keySpans.length > 0 && containingSpan(keySpans, keyStart) !== undefined) continue
    const pSpans = getProtectedSpans()
    if (pSpans.length > 0 && containingSpan(pSpans, keyStart) !== undefined) continue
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
      if (afterSp < text.length && !/[,;})[\]]/.test(text[afterSp]) && !startsWithNextHeader(text.slice(afterSp, afterSp + 48))) {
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
            && !KEY_VALUE_BREAK.test(text[rhsPos])
            && !/[({[\]};,.]/.test(text[rhsPos])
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
                const isMetaAssign = metaPeek !== null && OUTER_META_KEYS.has(metaPeek[1].toLowerCase())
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
        const schemeLower = schemeMatch[1].toLowerCase()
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
            let nextEnd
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
            let nextEnd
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
      } else if (
        isAuthHeader
        && KNOWN_AUTH_SCHEMES.has(firstWord)
        && (text[valueEnd] === '\r' || text[valueEnd] === '\n')
      ) {
        let afterFold = valueEnd
        if (text[afterFold] === '\r' && text[afterFold + 1] === '\n') afterFold += 2
        else afterFold += 1
        while (isHorizontalSpace(text[afterFold])) afterFold += 1
        if (afterFold < text.length && text[afterFold] !== '\r' && text[afterFold] !== '\n') {
          const foldSlice = text.slice(afterFold, afterFold + 48)
          if (startsWithNextHeader(foldSlice)) {
            KEY_VALUE_CANDIDATE_RE.lastIndex = afterFold
            continue
          }
          const lineKv = /^([A-Za-z][A-Za-z0-9_-]{0,40})[ \t\u00A0]*[:=]/.exec(foldSlice)
          const isLineKeyStart = lineKv !== null && (isSensitiveCredentialKey(lineKv[1], 'keyValue') || OUTER_META_KEYS.has(lineKv[1].toLowerCase()))
          if (!isLineKeyStart) {
            const nextEnd = scanAuthPayloadEnd(text, afterFold, getTracker())
            if (nextEnd > afterFold) {
              authSchemePrefix = text.slice(actualValueStart, afterFold)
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

const escapeRegExp = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
const ASCII_WORD = /^[A-Za-z0-9_]+$/
// Brackets stay inside a path token: a redaction placeholder such as `[hidden]`
// inside a quoted or unquoted path must not cut the scan short and exempt the
// remainder of the path from redaction.
const PATH_BREAK = (char) => char === undefined || /[\s"'`()<>{}]/.test(char)
// Exclude `[` from dynamic `secret:`/`redacted:` labels so nested unclosed brackets
// (e.g. `[secret:[secret:...`) scan disjoint spans in strictly O(n) linear time.
const PLACEHOLDER_RE = /\[(?:private Bot|private group|bot workspace|group workspace|extra folder|private archive|dsh-home|bot-home|dsh-profile|workspace|plugin|cwd|path|hidden|custom-relay|secret:[^\s\[\]"'=\r\n]+|redacted:[^\s\[\]"'=\r\n]+)\]/g
const HTTP_ROUTE_RE = /\b(?:GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)[ \t]+\/[^\s"'`()<>\]{}[]+/g
const API_ROUTE_SPAN_RE = /(?<![A-Za-z0-9_])\/(?:api|v\d+)(?=\/|$|[\s"'`()<>\]{}[])(?:\/[^\s"'`()<>\]{}[]+)?/g
const REDACTED_QUERY_RE = /(?:[?&#]|&[Aa][Mm][Pp];)[^\s=&?#;:,/"'`()<>\]{}[]+\s*=\s*\[hidden\]/g

const mergeSpans = (spans) => {
  const sorted = spans.filter(([start, end]) => end > start).sort((a, b) => a[0] - b[0] || a[1] - b[1])
  const merged = []
  for (const [start, end] of sorted) {
    const last = merged[merged.length - 1]
    if (last !== undefined && start <= last[1]) last[1] = Math.max(last[1], end)
    else merged.push([start, end])
  }
  return merged
}

// Labels produced by this scrubber are atomic tokens. Routes are protected only
// from the path pass: a private identifier inside a route still has to be scrubbed.
const placeholderSpans = (text, { includeFileUri = true } = {}) => {
  const spans = []
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    let start = match.index
    let end = start + match[0].length
    if (includeFileUri && start >= 7 && text.slice(start - 7, start).toLowerCase() === 'file://') {
      start -= 7
      while (end < text.length && !PATH_BREAK(text[end])) end += 1
    }
    spans.push([start, end])
  }
  return mergeSpans(spans)
}
const atomicSpans = (text, { routes = true } = {}) => {
  const spans = placeholderSpans(text)
  if (routes) {
    for (const match of text.matchAll(HTTP_ROUTE_RE)) spans.push([match.index, match.index + match[0].length])
    for (const match of text.matchAll(API_ROUTE_SPAN_RE)) spans.push([match.index, match.index + match[0].length])
  }
  for (const match of text.matchAll(REDACTED_QUERY_RE)) spans.push([match.index, match.index + match[0].length])
  return mergeSpans(spans)
}

const firstSpanAfter = (spans, index) => {
  let low = 0
  let high = spans.length
  while (low < high) {
    const mid = (low + high) >> 1
    if (spans[mid][1] <= index) low = mid + 1
    else high = mid
  }
  return low
}
const overlapsSpan = (spans, start, end) => {
  const index = firstSpanAfter(spans, start)
  return index < spans.length && spans[index][0] < end
}
const containingSpan = (spans, index) => {
  const at = firstSpanAfter(spans, index)
  const span = spans[at]
  return span !== undefined && span[0] <= index && index < span[1] ? span : undefined
}

// A redacted query parameter stays atomic for the name pass: a private name such as
// `api` must not rewrite the fixed credential key x-api-key around the placeholder.
// Routes are intentionally NOT atomic here, because a private identifier inside a
// route segment still has to be scrubbed.
const nameProtectedSpans = (text) => {
  const spans = placeholderSpans(text)
  for (const match of text.matchAll(REDACTED_QUERY_RE)) spans.push([match.index, match.index + match[0].length])
  return mergeSpans(spans)
}

const HTTP_METHODS = new Set(['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD', 'OPTIONS'])
const structuralRouteToken = (text, start, end) => {
  const word = text.slice(start, end)
  if (HTTP_METHODS.has(word)) {
    let next = end
    while (text[next] === ' ' || text[next] === '\t') next += 1
    if (text[next] === '/') return true
  }
  if ((word === 'api' || /^v\d+$/.test(word)) && text[start - 1] === '/') {
    const beforeSlash = text[start - 2]
    if (beforeSlash === undefined || /[\s"'`()<>\]{}[]/.test(beforeSlash)) return true
  }
  return false
}

// A 1–2 character private name matches only where it cannot be prose: a delimited
// route segment or an @mention. `\p{...}` is a real Unicode property escape because
// the pattern is compiled with the `u` flag below.
const contextualName = value => `(?<=[/@])${escapeRegExp(value)}(?!` + '[\\p{L}\\p{N}_])'
const encodedHexPattern = encoded => escapeRegExp(encoded).replace(/%[0-9A-Fa-f]{2}/g, hex => {
  const digits = hex.slice(1)
  return '%' + [...digits].map(ch => /[A-Za-z]/.test(ch) ? `[${ch.toLowerCase()}${ch.toUpperCase()}]` : ch).join('')
})
const encodedBoundaryPattern = (value, encoded) => {
  const left = /^[A-Za-z0-9_]/.test(value) ? '(?:(?<![A-Za-z0-9_%])|(?<=%[0-9A-Fa-f]{2}))' : ''
  const right = /[A-Za-z0-9_]$/.test(value) ? '(?![A-Za-z0-9_])' : ''
  return `${left}${encodedHexPattern(encoded)}${right}`
}
const contextualEncodedName = encoded => `(?<=[/@=?&#])${encodedHexPattern(encoded)}(?=[/?#&\\s"'` + '`' + `()<>\\]{}]|$)`
const contextualPlusEncodedName = encoded => `(?<=[=?&#])${encodedHexPattern(encoded)}(?=[/?#&\\s"'` + '`' + `()<>\\]{}]|$)`
const encodedVariants = (value) => {
  const variants = []
  const seen = new Set()
  const add = (candidate) => {
    if (typeof candidate !== 'string' || candidate === value || !candidate.includes('%') || seen.has(candidate)) return
    seen.add(candidate)
    variants.push(candidate)
  }
  try { add(encodeURIComponent(value)) } catch {}
  try { add(encodeURI(value)) } catch {}
  return variants
}
const isShortAsciiWords = value => /^[A-Za-z0-9_]+(?:[ \t]+[A-Za-z0-9_]+)+$/.test(value)
  && value.split(/[ \t]+/).every(word => word.length <= 2)
const GENERIC_MODEL_WORDS = new Set([
  'chat', 'default', 'model', 'models', 'auto', 'base', 'main', 'pro', 'mini',
  'fast', 'lite', 'plus', 'max', 'code', 'text', 'test', 'dev', 'local', 'custom',
  'error', 'failed', 'host', 'turn', 'group', 'own', 'bot', 'api', 'key', 'token',
])
const isGenericOrShortModelPart = (value) => {
  if (ASCII_WORD.test(value)) return value.length <= 2 || GENERIC_MODEL_WORDS.has(value.toLowerCase())
  if (/^[A-Za-z0-9_ ]+$/.test(value)) {
    const words = value.trim().split(/\s+/).filter(Boolean)
    return words.length > 0 && words.every(word => word.length <= 2 || GENERIC_MODEL_WORDS.has(word.toLowerCase()))
  }
  return [...value].length < 2
}
const MODEL_CONTEXT_PREFIX = '(?<=\\b(?:provider|model|appliedModel|modelRef)["\']?[ \\t]{0,4}[:=][ \\t]{0,4}["\']?)'
const contextualModelPart = value => `${MODEL_CONTEXT_PREFIX}${escapeRegExp(value)}(?![A-Za-z0-9_-]|\\/\\[hidden\\])`
const contextualEncodedModelPart = encoded => `${MODEL_CONTEXT_PREFIX}${encodedHexPattern(encoded)}(?!%[0-9A-Fa-f]{2}|[A-Za-z0-9_-]|\\/\\[hidden\\])`
const replaceNamed = (text, named, { strictNames = false } = {}) => {
  if (named.length === 0) return text
  const labels = new Map()
  const foldedLabels = new Map()
  const alternatives = []
  const addFolded = (encoded, label) => {
    const lower = encoded.toLowerCase()
    if (!foldedLabels.has(lower)) foldedLabels.set(lower, label)
  }
  for (const [value, label, kind] of named) {
    if (!labels.has(value)) labels.set(value, label)
    const isModelPart = kind === 'model-part' || (kind === 'model' && !value.includes('/'))
    const always = kind === 'id' || kind === 'model-ref' || (kind === 'model' && value.includes('/')) || strictNames
    const variants = encodedVariants(value)
    if (isModelPart) {
      // Split custom provider/model fragments that are very short (`gw`, `ai`, `in`)
      // or generic words (`chat`, `default`, `pro`, `own chat`) must never
      // blanket-scrub normal prose or `own chat`; match them only beside explicit
      // provider/model labels.
      const restricted = isGenericOrShortModelPart(value)
      for (const encoded of variants) {
        addFolded(encoded, label)
        if (!restricted) {
          alternatives.push(encodedBoundaryPattern(value, encoded))
        } else {
          alternatives.push(contextualEncodedModelPart(encoded))
          if ([...value].length === 1) alternatives.push(contextualEncodedName(encoded))
        }
        if (encoded.includes('%20')) {
          const plusEncoded = encoded.replace(/%20/g, '+')
          addFolded(plusEncoded, label)
          alternatives.push(restricted ? contextualEncodedModelPart(plusEncoded) : encodedBoundaryPattern(value, plusEncoded))
        }
      }
      if (restricted) {
        alternatives.push(contextualModelPart(value))
      } else if (ASCII_WORD.test(value)) {
        alternatives.push(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`)
      } else {
        alternatives.push(escapeRegExp(value))
      }
      continue
    }
    const broadEncoded = [...value].length >= 2 || always
    for (const encoded of variants) {
      addFolded(encoded, label)
      alternatives.push(broadEncoded ? encodedBoundaryPattern(value, encoded) : contextualEncodedName(encoded))
      if (encoded.includes('%20')) {
        const plusEncoded = encoded.replace(/%20/g, '+')
        addFolded(plusEncoded, label)
        const broadPlus = always || ([...value].length >= 2 && !isShortAsciiWords(value))
        alternatives.push(broadPlus ? encodedBoundaryPattern(value, plusEncoded) : contextualPlusEncodedName(plusEncoded))
      }
    }
    if (ASCII_WORD.test(value)) {
      // One or two ASCII letters are ordinary prose far too often. Private-source
      // entries opt into strict scrubbing, while identifiers are scrubbed at any length.
      if (value.length <= 2 && !always) {
        // One or two ASCII letters are ordinary prose far too often for a blanket
        // scrub. They are still redacted as a delimited route segment or @mention,
        // where the `/` or `@` boundary means the match is exactly the private name
        // and never a substring of an ordinary word.
        alternatives.push(contextualName(value))
        continue
      }
      alternatives.push(`(?<![A-Za-z0-9_])${escapeRegExp(value)}(?![A-Za-z0-9_])`)
    } else if ([...value].length >= 2 || always) {
      alternatives.push(escapeRegExp(value))
    } else {
      // A single non-ASCII letter (a one-character private name) is ordinary text
      // far too often in prose. It is still scrubbed as a delimited route segment
      // or @mention, where a match cannot be a substring of a longer word.
      alternatives.push(contextualName(value))
    }
  }
  if (alternatives.length === 0) return text
  const pattern = new RegExp(alternatives.join('|'), 'gu')
  const spans = nameProtectedSpans(text)
  let out = ''
  let copied = 0
  let changed = false
  for (const match of text.matchAll(pattern)) {
    const start = match.index
    const end = start + match[0].length
    if (overlapsSpan(spans, start, end) || structuralRouteToken(text, start, end)) continue
    out += text.slice(copied, start) + (labels.get(match[0]) ?? foldedLabels.get(match[0].toLowerCase()) ?? match[0])
    copied = end
    changed = true
  }
  return changed ? out + text.slice(copied) : text
}

const URL_USERINFO = /\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/?#"'`<>]+@/gi
const POSIX_PATH_ROOT = /^\/(?:Users|home|var|tmp|opt|etc|Volumes|mnt|media|srv|private|root|data|workspace|Applications)(?:\/|$)/
const API_ROUTE = /^\/(?:api(?:\/|$)|v\d+(?:\/|$))/
const trimPathToken = (token) => {
  let end = token.length
  while (end > 0 && /[.,;!?]/.test(token[end - 1])) end -= 1
  if (end > 0 && token[end - 1] === ':' && !/:\d+(?::\d+)?$/.test(token.slice(0, end))) end -= 1
  return [token.slice(0, end), token.slice(end)]
}
const nodeModulesSuffix = (token) => {
  const index = token.replace(/\\/g, '/').indexOf('/node_modules/@deepseek-ai/')
  return index > 0 ? token.slice(index) : ''
}
const redactablePosix = (token) => {
  if (POSIX_PATH_ROOT.test(token)) return true
  if (API_ROUTE.test(token)) return false
  return token.split('/').filter(Boolean).length >= 2
}
const candidateBoundary = (text, index) => {
  if (index === 0) return true
  const before = text[index - 1]
  if (!/[\s"'`([=:,;]/.test(before)) return false
  // A scheme colon in https:// (or another URI) is not a path boundary.
  return !(before === ':' && text.startsWith('//', index) && /[A-Za-z][A-Za-z0-9+.-]*:$/.test(text.slice(Math.max(0, index - 40), index)))
}
const scanPathToken = (text, start) => {
  const quote = text[start - 1]
  const quoted = quote === '"' || quote === "'" || quote === '`'
  let end = start
  if (quoted) {
    while (end < text.length && text[end] !== quote && text[end] !== '\n' && text[end] !== '\r') end += 1
    return { raw: text.slice(start, end), trailing: '', end }
  }
  while (end < text.length && !PATH_BREAK(text[end])) end += 1
  const [raw, trailing] = trimPathToken(text.slice(start, end))
  return { raw, trailing, end }
}

const splitPathSuffix = (raw) => {
  let cut = raw.length
  for (const mark of ['?', '#']) {
    const index = raw.indexOf(mark)
    if (index !== -1 && index < cut) cut = index
  }
  return [raw.slice(0, cut), raw.slice(cut)]
}

// File URIs are neither POSIX routes nor HTTP routes. Redact their authority and path
// in one dedicated pass, including file://host/path and file:///api/... forms. A query
// or fragment suffix is already credential-scrubbed and stays attached to the redacted URI.
const redactFileUris = (text, pathLabels = new Set()) => {
  if (!/file:\/\//i.test(text)) return text
  const spans = atomicSpans(text, { routes: false })
  let out = ''
  let copied = 0
  let i = 0
  while (i < text.length) {
    const atomic = containingSpan(spans, i)
    if (atomic !== undefined) {
      i = atomic[1]
      continue
    }
    if (candidateBoundary(text, i) && text.slice(i, i + 7).toLowerCase() === 'file://') {
      const token = scanPathToken(text, i)
      const { raw, trailing, end } = token
      const [pathRaw, uriSuffix] = splitPathSuffix(raw)
      const rest = pathRaw.slice(7)
      const hostSlash = rest.indexOf('/')
      // Only a known or caller-configured redaction label at the URI's first segment
      // (`file://[workspace]/x`, `file://[home-base]/x`) is already maximally redacted.
      // Bracketed IPv6 hosts like `file://[::1]/Users/Shared/secret.txt` (or
      // `file://[::1][workspace]` after a known root absorbed the leading slash) are
      // real authorities and MUST be collapsed into `file://[path]`.
      const firstSeg = hostSlash === -1 ? rest : rest.slice(0, hostSlash)
      const rootedInPlaceholder = pathLabels.has(firstSeg)
        || /^\[(?:private Bot|private group|bot workspace|group workspace|extra folder|private archive|dsh-home|bot-home|dsh-profile|workspace|plugin|cwd|path|hidden|secret:[^\]\r\n]+|redacted:[^\]\r\n]+)\]$/.test(firstSeg)
      const ipv6WithAbsorbedRoot = !rootedInPlaceholder && rest.startsWith('[') && rest.includes('][')
      const hasPath = rest.startsWith('/') ? rest.length > 1 : (hostSlash > 0 && hostSlash < rest.length - 1) || ipv6WithAbsorbedRoot
      if (hasPath && !rootedInPlaceholder) {
        const suffix = nodeModulesSuffix(pathRaw)
        out += text.slice(copied, i) + 'file://[path]' + suffix + uriSuffix + trailing
        copied = end
        i = end
        continue
      }
      i = Math.max(end, i + 1)
      continue
    }
    i += 1
  }
  return copied === 0 ? text : out + text.slice(copied)
}

// One forward scan. Candidates are consumed once, HTTP/API routes are read from the
// precomputed atomic spans, and quoted paths may contain spaces.
const redactAbsolutePaths = (text) => {
  if (!text.includes('/') && !text.includes('\\')) return text
  const spans = atomicSpans(text)
  let out = ''
  let copied = 0
  let i = 0
  while (i < text.length) {
    const atomic = containingSpan(spans, i)
    if (atomic !== undefined) {
      i = atomic[1]
      continue
    }
    const bounded = candidateBoundary(text, i)
    let kind
    if (bounded && text[i] === '/') kind = 'posix'
    else if (bounded && text.startsWith('\\\\', i)) kind = 'unc'
    else if (bounded && /[A-Za-z]/.test(text[i]) && text[i + 1] === ':' && (text[i + 2] === '/' || text[i + 2] === '\\')) kind = 'windows'
    if (kind !== undefined) {
      const { raw, trailing, end } = scanPathToken(text, i)
      // `?` and `#` are valid filename characters in a plain POSIX or Windows path;
      // only `file://` URIs carry a query or fragment, and those split in
      // redactFileUris. The whole token (bracketed redaction placeholders included)
      // is one path candidate: a placeholder inside it must not exempt the rest.
      const pathRaw = raw
      if (pathRaw.length > 1) {
        const redact = kind === 'windows'
          || (kind === 'unc' && /^\\\\[^\\/\s]+\\[^\\/\s]+/.test(pathRaw))
          || (kind === 'posix' && redactablePosix(pathRaw))
        if (redact) {
          const suffix = nodeModulesSuffix(pathRaw)
          const scrubbedLength = pathRaw.length - suffix.length
          if (scrubbedLength > 1) {
            out += text.slice(copied, i) + '[path]' + suffix + trailing
            copied = end
            i = end
            continue
          }
        }
      }
      i = Math.max(end, i + 1)
      continue
    }
    i += 1
  }
  return copied === 0 ? text : out + text.slice(copied)
}

const cleanRoot = (value) => {
  if (typeof value !== 'string') return ''
  let root = value.trim()
  if (root === '') return ''
  if (root !== '/' && !/^[A-Za-z]:[\\/]?$/.test(root)) root = root.replace(/[\\/]+$/, '')
  return root === '/' || /^[A-Za-z]:$/.test(root) ? '' : root
}

const pathSpellings = (root) => {
  const spellings = new Set([root])
  const slashes = root.replace(/\\/g, '/')
  if (slashes !== root) spellings.add(slashes)
  const doubled = root.replace(/\\/g, '\\\\')
  if (doubled !== root) spellings.add(doubled)
  for (const spelling of [root, slashes, doubled]) {
    try {
      const encoded = encodeURI(spelling)
      if (encoded !== spelling) spellings.add(encoded)
    } catch {}
  }
  return [...spellings].sort((a, b) => b.length - a.length)
}

// Plain POSIX/Windows filenames may legally contain `?` and `#`; only `file://`
// URIs split query/fragment suffixes at `?` or `#`, so known root replacement must
// not stop at `?`/`#` on plain paths and leave a trailing filename suffix exposed.
const pathEnd = (text, pos, index) => {
  if (index === text.length) return true
  const ch = text[index]
  if (ch === '/' || ch === '\\') return true
  if (ch === '?' || ch === '#') return pos >= 7 && text.slice(pos - 7, pos).toLowerCase() === 'file://'
  return /[\s"'`()\]{},;:.<>|[]/.test(ch)
}
const windowsPath = value => /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\')
// Allow an IPv6 literal authority right after `://` (`file://[::1]/...`), but stop
// at `[` or `]` elsewhere so bracket-delimited logs like `[https://example.test],/project`
// do not swallow a following local path into the URI span.
const AUTHORITY_URI_RE = /\b([a-z][a-z0-9+.-]{1,30}):\/\/((?:\[[0-9A-Fa-f:.%]+\])?[^\s"'`()<>{}[\]]*)/gi
const authorityUriSpans = (text) => {
  const spans = []
  AUTHORITY_URI_RE.lastIndex = 0
  for (const match of text.matchAll(AUTHORITY_URI_RE)) {
    const scheme = match[1].toLowerCase()
    const rest = match[2]
    // Direct local file URIs (`file:///path`) have an empty authority and ARE eligible
    // for known-root labeling (`file://[home-base]/x`); all other URIs (HTTP/HTTPS,
    // host-qualified `file://host/path`, `file://[::1]/path`) carry an authority and
    // must never have path segments rewritten inside them by known-root substitution.
    if (scheme === 'file' && rest.startsWith('/')) continue
    spans.push([match.index, match.index + match[0].length])
  }
  return spans
}

const replacePathSpelling = (text, needle, label) => {
  const foldCase = windowsPath(needle) || process.platform !== 'linux'
  const haystack = foldCase ? text.toLowerCase() : text
  const sought = foldCase ? needle.toLowerCase() : needle
  const uriSpans = text.includes('://') ? authorityUriSpans(text) : []
  let out = ''
  let at = 0
  while (at <= text.length - needle.length) {
    const pos = haystack.indexOf(sought, at)
    if (pos === -1) break
    const end = pos + needle.length
    const nextChar = text[end]
    const isDirectFileUri = pos >= 7 && text.slice(pos - 7, pos).toLowerCase() === 'file://'
    if (uriSpans.length > 0 && overlapsSpan(uriSpans, pos, end)) {
      out += text.slice(at, end)
      at = end
      continue
    }
    if (!isDirectFileUri && (nextChar === '?' || nextChar === '#')) {
      // A plain filesystem path with `?` or `#` after a known root (e.g.
      // `/workspace?private-note#draft`) is a single filename token, not a URI
      // query: consume the whole token so no suffix leaks even on single-segment roots.
      const token = scanPathToken(text, pos)
      out += text.slice(at, pos) + '[path]' + token.trailing
      at = token.end
      continue
    }
    if (!pathEnd(text, pos, end)) {
      out += text.slice(at, end)
      at = end
      continue
    }
    out += text.slice(at, pos) + label
    at = end
  }
  return at === 0 ? text : out + text.slice(at)
}

const replacePathRoot = (text, root, label) => {
  let out = text
  for (const spelling of pathSpellings(root)) {
    if (spelling.length > 1) out = replacePathSpelling(out, spelling, label)
  }
  return out
}

export function cleanText(text, { redact = value => value, home = homedir(), maxLength = TEXT_MAX, paths = [], replacements = [], strictNames = false, redactPaths = true } = {}) {
  let out = redactSecretsForLog(redact(String(text ?? '')))
  out = out.replace(URL_USERINFO, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  if (STANDALONE_CREDENTIAL_QUICK_RE.test(out)) {
    for (let i = 0; i < CREDENTIALS.length - 1; i += 1) out = out.replace(CREDENTIALS[i][0], CREDENTIALS[i][1])
  }
  out = redactBearerNestedAssignments(out)
  if (BEARER_QUICK_RE.test(out)) {
    out = out.replace(CREDENTIALS[CREDENTIALS.length - 1][0], CREDENTIALS[CREDENTIALS.length - 1][1])
  }
  out = redactEncodedQueryCredentials(out)
  const queryCleaned = redactQueryCredentials(out)
  out = redactKeyValueCredentials(queryCleaned.text, queryCleaned.keySpans)
  const named = [...replacements]
    .map(item => Array.isArray(item) ? item : [item?.value, item?.label, item?.kind])
    .filter(([value, label]) => typeof value === 'string' && value !== '' && typeof label === 'string' && label !== '')
    .sort((a, b) => b[0].length - a[0].length)
  const roots = []
  const addRoot = (value, label) => {
    const root = cleanRoot(value)
    if (root !== '') roots.push([root, label])
  }
  addRoot(home, '~')
  for (const item of paths) {
    if (typeof item === 'string') addRoot(item, '[path]')
    else if (Array.isArray(item)) addRoot(item[0], item[1] ?? '[path]')
    else if (item && typeof item === 'object') addRoot(item.path, item.label ?? '[path]')
  }
  roots.sort((a, b) => b[0].length - a[0].length)
  // Paths go first: a private name inside a directory must not break exact root
  // matching, and the placeholders produced here are atomic for the name pass below.
  for (const [root, label] of roots) out = replacePathRoot(out, root, label)
  if (redactPaths) {
    const pathLabels = new Set(roots.map(([, label]) => label).filter(label => label.startsWith('[') && label.endsWith(']')))
    out = redactFileUris(out, pathLabels)
    out = redactAbsolutePaths(out)
  }
  out = replaceNamed(out, named, { strictNames })
  return Number.isFinite(maxLength) && out.length > maxLength ? `${out.slice(0, maxLength)}…` : out
}

const errorText = error => `${error.name && error.name !== 'Error' ? `${error.name}: ` : ''}${error.message}`

const isAuthLikeTurnEntry = entry => entry?.source === 'turn' && (
  entry.code === 'AUTH' || entry.code === 'HTTP_401' || entry.code === 'HTTP_403'
  || (entry.code !== 'CONTENT_POLICY' && entry.code !== 'CONTENT_REFUSED' && (Number(entry.status) === 401 || Number(entry.status) === 403))
)

// One log line, as the downloaded log and the report show it.
export function entryLine(entry) {
  const where = [entry.bot, entry.where].filter(Boolean).join(' · ')
  const code = entry.code ? ` [${entry.code}${entry.status ? ` ${entry.status}` : ''}]` : ''
  const text = isAuthLikeTurnEntry(entry) ? 'the model call failed' : entry.text
  return `${new Date(entry.time).toISOString()} ${entry.level.toUpperCase()} ${entry.source}${where ? ` (${where})` : ''}${code} ${text}`
}

// The Markdown block for an issue. `facts` come from this host, `client` from the
// browser that asked; `entries` are already cleaned.
export function reportMarkdown({ facts, client = {}, entries = [], clientEntries = [] }) {
  const row = (label, value) => (value === undefined || value === null || value === '' ? null : `| ${label} | ${String(value).replace(/\|/g, '\\|')} |`)
  const lines = [
    '| | |',
    '|---|---|',
    row('DS Bot', facts.botVersion),
    row('DSH', facts.dshVersion),
    row('Surface', client.surface),
    row('OS', facts.os),
    row('Node', facts.node),
    row('Browser', client.userAgent),
    row('Language', client.language),
    row('Team', facts.team),
    row('Models', facts.models),
    row('Read-only', facts.readOnly),
  ].filter(Boolean)
  const recent = entries.slice(-REPORT_ENTRIES)
  const out = [...lines, '']
  out.push(recent.length === 0 ? 'No host errors recorded.' : `Recent host errors (${recent.length} of ${entries.length}, oldest first):`)
  if (recent.length > 0) out.push('```', ...recent.map(entryLine), '```')
  const stacks = recent.filter(entry => entry.stack).slice(-3)
  for (const entry of stacks) out.push('', `<details><summary>Stack: ${entry.text.slice(0, 80).replace(/</g, '&lt;')}</summary>`, '', '```', entry.stack, '```', '</details>')
  if (clientEntries.length > 0) {
    out.push('', `Recent browser errors (${Math.min(clientEntries.length, 10)}):`, '```', ...clientEntries.slice(-10).map(entryLine), '```')
  }
  return out.join('\n')
}

const ownVersion = () => {
  try {
    return JSON.parse(readFileSync(fileURLToPath(new URL('../../package.json', import.meta.url)), 'utf8')).version
  } catch {
    return undefined
  }
}

// DSH packages share one version; the LLM package is always beside the plugin.
export const dshVersion = () => {
  try {
    let dir = dirname(fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm')))
    for (let depth = 0; depth < 5; depth += 1, dir = dirname(dir)) {
      try {
        const manifest = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'))
        if (manifest.name === '@deepseek-ai/dsh-llm') return manifest.version
      } catch {}
    }
  } catch {}
  return undefined
}

const KNOWN_MODEL_PROVIDERS = new Set([
  'deepseek', 'deepseek-official', 'deepseek-account', 'openai', 'openai-chatgpt', 'anthropic', 'google',
  'openrouter', 'modelgo', 'xai', 'xai-plan', 'mistral', 'groq', 'ollama', 'lmstudio', 'chatgpt',
  'stepfun', 'stepfun-cn', 'stepfun-plan', 'stepfun-plan-cn',
  'xiaomi', 'xiaomi-token-plan-cn', 'xiaomi-token-plan-sgp', 'xiaomi-token-plan-ams',
  'minimax', 'minimax-cn', 'minimax-token-plan', 'minimax-token-plan-cn',
  'moonshotai', 'moonshotai-cn', 'kimi-coding', 'kimi-coding-global',
  'zai', 'zai-coding-cn', 'zai-api', 'zai-api-cn',
  'qwen', 'qwen-cn', 'qwen-token-plan', 'qwen-token-plan-cn', 'qwen-token-plan-individual', 'qwen-token-plan-individual-cn',
  'volcengine-cn', 'volcengine-coding-cn', 'byteplus', 'byteplus-coding',
  'siliconflow', 'siliconflow-cn', 'opencode-go', 'ant-ling',
  'azure', 'bedrock', 'vertex', 'claude-code', 'codex', 'gemini', 'antigravity',
  'opencode', 'cursor', 'devin', 'qoder',
])
const diagnosticModel = (ref) => {
  const provider = String(ref ?? '').split('/')[0].trim().toLowerCase()
  return KNOWN_MODEL_PROVIDERS.has(provider) ? ref : 'custom/[hidden]'
}

export function install(rt) {
  const { ctx, home, config } = rt
  const logPath = join(home, 'logs', 'diagnostics.jsonl')
  const toFile = config.diagnosticsFile !== false
  let fresh = []
  let writing = Promise.resolve()
  let fileFailed = false
  let stopped = false

  // The log is written in the background. A stop waits for what is queued and writes
  // nothing after it, so nothing changes in `home` once the plugin has stopped.
  ctx.effect(() => () => {
    stopped = true
    return writing
  }, 'ds-bot: diagnostics log')

  const privateInfo = () => {
    const bots = Object.values(rt.state?.bots ?? {})
    const botIds = new Set()
    const botNames = new Set()
    const rooms = new Map()
    const sessionIds = new Set()
    const sessionLabels = new Map()
    const addSession = (value, label) => {
      if (typeof value !== 'string' || value === '') return
      sessionIds.add(value)
      if (!sessionLabels.has(value)) sessionLabels.set(value, label)
    }
    const addObjectSessions = (value, label, seen = new Set()) => {
      if (typeof value === 'string') {
        addSession(value, label)
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) addObjectSessions(item, label, seen)
        return
      }
      if (value === null || typeof value !== 'object' || seen.has(value)) return
      seen.add(value)
      addSession(value.sessionId, label)
      for (const key of ['segments', 'openParts', 'parts', 'tasks', 'retiredTasks']) {
        addObjectSessions(value[key], label, seen)
      }
    }
    const addOwnedSessions = (owner) => {
      addSession(owner?.id, '[private Bot]')
      addSession(owner?.sessionId, '[private Bot]')
      try { addSession(rt.chatOf?.(owner?.id), '[private Bot]') } catch {}
      for (const key of ['segments', 'openParts', 'tasks', 'retiredTasks']) addObjectSessions(owner?.[key], '[private Bot]')
      try {
        for (const sessionId of rt.groupSessionsOf?.(owner?.id) ?? []) addSession(sessionId, '[private Bot]')
      } catch {}
    }
    for (const bot of bots) {
      if (bot?.private !== true && !(typeof bot?.id === 'string' && rt.isPrivate?.(bot.id) === true)) continue
      if (typeof bot.id === 'string') botIds.add(bot.id)
      if (typeof bot.name === 'string') botNames.add(bot.name)
      addOwnedSessions(bot)
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      if (typeof archive?.id === 'string') {
        botIds.add(archive.id)
        addSession(archive.id, '[private archive]')
      }
      if (typeof archive?.name === 'string') botNames.add(archive.name)
      addObjectSessions(archive?.sessionIds, '[private archive]')
    }
    for (const [key, room] of Object.entries(rt.state?.rooms ?? {})) {
      const members = Array.isArray(room?.members) ? room.members : []
      const roomId = typeof room?.id === 'string' && room.id !== '' ? room.id : key
      const privateRoom = members.some(id => botIds.has(id) || rt.isPrivate?.(id) === true)
        || (typeof roomId === 'string' && rt.isPrivate?.(roomId) === true)
      if (!privateRoom || room === null || typeof room !== 'object') continue
      rooms.set(roomId, room)
      // A group with any private member is private as a whole: its relay Session,
      // earlier parts, and every member Session can identify the private member.
      addSession(roomId, '[private group]')
      addSession(room.sessionId, '[private group]')
      addObjectSessions(room.parts, '[private group]')
      for (const sessionId of Object.values(room.sessions ?? {})) addSession(sessionId, '[private group]')
      for (const segments of Object.values(room.segments ?? {})) addObjectSessions(segments, '[private group]')
    }
    return { botIds, botNames, rooms, sessionIds, sessionLabels }
  }

  const privateReplacements = () => {
    const info = privateInfo()
    const pairs = []
    const seen = new Set()
    const add = (value, label, kind = 'name') => {
      if (typeof value !== 'string' || value === '' || seen.has(value)) return
      seen.add(value)
      pairs.push([value, label, kind])
    }
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      if (!info.botIds.has(bot?.id)) continue
      add(bot.name, '[private Bot]', 'name')
      add(bot.id, '[private Bot]', 'id')
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      add(archive?.name, '[private Bot]', 'name')
      add(archive?.id, '[private archive]', 'id')
    }
    for (const [key, room] of info.rooms) {
      add(room.name, '[private group]', 'name')
      add(room.id ?? key, '[private group]', 'id')
    }
    for (const [sessionId, label] of info.sessionLabels) add(sessionId, label, 'id')
    return pairs.sort((a, b) => b[0].length - a[0].length)
  }

  const customModelFacts = () => {
    const refs = new Set()
    const providers = new Set()
    const models = new Set()
    const addProvider = (provider) => {
      if (typeof provider !== 'string' || provider.trim() === '') return
      const key = provider.trim().toLowerCase()
      if (!KNOWN_MODEL_PROVIDERS.has(key)) providers.add(provider.trim())
    }
    const addRef = (ref) => {
      if (typeof ref !== 'string' || ref.trim() === '' || diagnosticModel(ref) !== 'custom/[hidden]') return
      const cleanRef = ref.trim()
      refs.add(cleanRef)
      const slash = cleanRef.indexOf('/')
      if (slash > 0) {
        providers.add(cleanRef.slice(0, slash))
        if (slash < cleanRef.length - 1) models.add(cleanRef.slice(slash + 1))
      }
    }
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      addRef(bot?.model)
      addRef(bot?.appliedModel)
      addProvider(bot?.blocked?.provider)
      for (const failure of Object.values(bot?.failures ?? {})) addProvider(failure?.provider)
    }
    return { refs, providers, models }
  }

  const customModelReplacements = () => {
    const facts = customModelFacts()
    const pairs = []
    const seen = new Set()
    const add = (value, kind) => {
      if (typeof value !== 'string' || value === '' || seen.has(value)) return
      seen.add(value)
      pairs.push([value, 'custom/[hidden]', kind])
    }
    for (const value of facts.refs) add(value, 'model-ref')
    for (const value of facts.providers) add(value, 'model-part')
    for (const value of facts.models) add(value, 'model-part')
    return pairs
  }

  const sensitivePaths = () => {
    const paths = []
    const add = (value, label) => { if (typeof value === 'string' && value.trim() !== '') paths.push([value, label]) }
    const call = fn => { try { return fn() } catch { return undefined } }
    add(process.env.DSH_HOME, '[dsh-home]')
    add(rt.dshHome, '[dsh-home]')
    add(home, '[bot-home]')
    add(process.cwd(), '[cwd]')
    add(fileURLToPath(new URL('../..', import.meta.url)), '[plugin]')
    add(call(() => rt.teamFolder?.()), '[workspace]')
    add(call(() => rt.defaultTeamFolder?.()), '[workspace]')
    add(rt.config?.workspace, '[workspace]')
    add(process.env.DS_BOT_WORKSPACE, '[workspace]')
    add(call(() => ctx.get?.('profileContext')?.dir), '[dsh-profile]')
    for (const bot of Object.values(rt.state?.bots ?? {})) {
      add(bot?.workDir, '[bot workspace]')
      for (const dir of bot?.extraDirs ?? []) add(dir, '[extra folder]')
      for (const task of [...(bot?.tasks ?? []), ...(bot?.retiredTasks ?? [])]) add(task?.workDir, '[bot workspace]')
      for (const part of bot?.openParts ?? []) {
        add(part?.workDir, '[bot workspace]')
        for (const segment of part?.segments ?? []) add(segment?.workDir, '[bot workspace]')
      }
      for (const segment of bot?.segments ?? []) add(segment?.workDir, '[bot workspace]')
    }
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      add(room?.workDir, '[group workspace]')
      for (const dir of Object.values(room?.memberDirs ?? {})) add(dir, '[bot workspace]')
    }
    for (const archive of rt.state?.privateArchives ?? []) add(archive?.archivePath, '[private archive]')
    return paths
  }

  const cleanStrict = (text, strictNames = false) => cleanText(text, {
    redact: rt.redactSecrets,
    replacements: [...privateReplacements(), ...customModelReplacements()],
    paths: sensitivePaths(),
    strictNames,
  })
  const clean = text => cleanStrict(text, false)
  const cleanTechnical = text => cleanText(text, {
    redact: rt.redactSecrets,
    replacements: [],
    paths: sensitivePaths(),
  })

  const privateBotRef = (info, value) => typeof value === 'string' && value !== ''
    && (info.botIds.has(value) || info.botNames.has(value) || rt.isPrivate?.(value) === true)
  const privateSession = (info, value) => {
    if (typeof value !== 'string' || value === '') return false
    if (info.sessionIds.has(value)) return true
    try {
      if (privateBotRef(info, rt.selfOf?.(value))) return true
      const room = rt.roomOf?.(value)
      if (room !== undefined && [...info.rooms.values()].includes(room)) return true
    } catch {}
    return false
  }
  const KNOWN_ENTRY_KEYS = new Set([
    'time', 'level', 'source', 'text', 'stack',
    'code', 'status', 'requestId',
    'provider', 'model', 'appliedModel', 'modelRef',
    'bot', 'where', 'sessionId', 'botId',
  ])
  const sanitizeExtraValue = (value, cleanBody, stack = new WeakSet()) => {
    if (typeof value === 'string') return cleanBody(value)
    if (value === null || typeof value !== 'object') return value
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString()
    if (value instanceof URL) return cleanBody(value.href)
    if (value instanceof Error) return cleanBody(errorText(value))
    if (stack.has(value)) return '[circular]'
    stack.add(value)
    try {
      if (Array.isArray(value)) return value.map(item => sanitizeExtraValue(item, cleanBody, stack))
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null && typeof value.toJSON === 'function') {
        return sanitizeExtraValue(value.toJSON(), cleanBody, stack)
      }
      const out = {}
      for (const [key, item] of Object.entries(value)) {
        out[cleanBody(key)] = sanitizeExtraValue(item, cleanBody, stack)
      }
      return out
    } finally {
      stack.delete(value)
    }
  }
  const privateWhere = (info, value) => {
    if (typeof value !== 'string' || value === '') return false
    for (const [key, room] of info.rooms) {
      for (const term of [key, room.id, room.name]) {
        if (typeof term !== 'string' || term === '') continue
        if (value === term || value.includes(`"${term}"`)) return true
      }
    }
    for (const archive of rt.state?.privateArchives ?? []) {
      for (const term of [archive?.id, archive?.name]) {
        if (typeof term !== 'string' || term === '') continue
        if (value === term || value.includes(`"${term}"`)) return true
      }
      if (typeof archive?.archivePath === 'string' && archive.archivePath !== '' && value.includes(archive.archivePath)) {
        return true
      }
    }
    for (const term of [...info.botIds, ...info.botNames]) {
      if (typeof term !== 'string' || term === '') continue
      if (value === term || value.includes(`"${term}"`)) return true
    }
    return false
  }
  const cleanWhere = (value, info, strictNames) => {
    let out = cleanStrict(value, strictNames)
    for (const [key, room] of info.rooms) {
      for (const term of [key, room.id, room.name]) {
        if (typeof term !== 'string' || term === '') continue
        if (out === term) return '[private group]'
        out = out.replaceAll(`"${term}"`, '"[private group]"')
      }
    }
    return out
  }
  const sanitizeEntryWithMeta = (entry) => {
    const info = privateInfo()
    // Ownership is decided from the raw structured identifiers before any cleaning.
    // Only then is free text scrubbed, with short private names included for a
    // private-source entry where missing them would disclose the owner.
    const sessionIsPrivate = privateSession(info, entry.sessionId)
    const botIdIsPrivate = privateBotRef(info, entry.botId)
    const botIsPrivate = privateBotRef(info, entry.bot) || botIdIsPrivate || sessionIsPrivate
    const whereIsPrivate = privateWhere(info, entry.where)
    const roomIdIsPrivate = typeof entry.roomId === 'string' && info.rooms.has(entry.roomId)
    const archiveIdIsPrivate = typeof entry.archiveId === 'string' && info.botIds.has(entry.archiveId)
    const privateSource = botIsPrivate || sessionIsPrivate || whereIsPrivate || roomIdIsPrivate || archiveIdIsPrivate
    const cleanBody = value => cleanStrict(value, privateSource)
    const out = {
      ...entry,
      text: isAuthLikeTurnEntry(entry) ? 'the model call failed' : cleanBody(entry.text),
      ...(entry.stack ? { stack: cleanBody(entry.stack) } : {}),
    }
    for (const key of ['code', 'status', 'requestId']) {
      if (typeof out[key] === 'string') out[key] = cleanTechnical(out[key])
      else if (out[key] !== null && typeof out[key] === 'object') out[key] = sanitizeExtraValue(out[key], cleanBody)
    }
    const modelFacts = customModelFacts()
    let providerIsCustom = false
    if (typeof out.provider === 'string') {
      const provider = cleanTechnical(out.provider)
      out.provider = KNOWN_MODEL_PROVIDERS.has(provider.trim().toLowerCase()) ? provider : 'custom/[hidden]'
      providerIsCustom = out.provider === 'custom/[hidden]'
    }
    for (const key of ['model', 'appliedModel', 'modelRef']) {
      if (typeof out[key] !== 'string') continue
      const model = cleanTechnical(out[key])
      // An entry already attributed to a custom provider never keeps its model
      // string, even when that string starts with a known provider prefix: an
      // `openai/internal-v1`-shaped name behind a custom gateway still identifies
      // the private deployment.
      if (providerIsCustom) {
        out[key] = 'custom/[hidden]'
        continue
      }
      out[key] = model.includes('/') ? diagnosticModel(model) : (modelFacts.models.has(model) ? 'custom/[hidden]' : model)
    }
    if (typeof out.bot === 'string') out.bot = botIsPrivate ? '[private Bot]' : cleanBody(out.bot)
    if (typeof out.where === 'string') out.where = cleanWhere(out.where, info, privateSource)
    if (botIsPrivate || sessionIsPrivate) delete out.sessionId
    else if (typeof out.sessionId === 'string') out.sessionId = cleanTechnical(out.sessionId)
    if (botIsPrivate || botIdIsPrivate) delete out.botId
    else if (typeof out.botId === 'string') out.botId = cleanTechnical(out.botId)
    for (const key of Object.keys(out)) {
      if (!KNOWN_ENTRY_KEYS.has(key)) out[key] = sanitizeExtraValue(out[key], cleanBody)
    }
    return { entry: out, privateSource }
  }
  const sanitizeEntry = entry => sanitizeEntryWithMeta(entry).entry

  // Entries from earlier runs, read once; new ones are kept apart until then.
  const earlier = toFile
    ? readFile(logPath, 'utf8').then(text => text.split('\n').filter(Boolean).slice(-KEEP).flatMap((line) => {
        try {
          const entry = JSON.parse(line)
          return typeof entry?.time === 'number' && typeof entry.text === 'string' ? [entry] : []
        } catch {
          return []
        }
      }), () => [])
    : Promise.resolve([])
  let cleared = 0

  const append = (entry) => {
    if (!toFile || stopped) return
    writing = writing.then(async () => {
      await mkdir(dirname(logPath), { recursive: true })
      const size = await stat(logPath).then(info => info.size, () => 0)
      if (size > LOG_MAX_BYTES) await rename(logPath, `${logPath}.1`)
      await appendFile(logPath, `${JSON.stringify(entry)}\n`, 'utf8')
    }).catch((error) => {
      if (fileFailed) return
      fileFailed = true
      console.error('[ds-bot] diagnostics log not written:', error?.code ?? clean(error?.message ?? String(error)))
    })
  }

  // `fields`: source ('host', 'turn', 'api'), level, code, status, bot, where, sessionId, stack.
  const note = ({ level = 'error', source = 'host', text, stack, errorName, ...fields }) => {
    // Keep the raw structured identifiers until sanitizeEntry: private ownership is
    // decided before any replacement can rewrite or delete those identifiers.
    const entry = { time: Date.now(), level, source, text: String(text ?? '') }
    for (const [key, value] of Object.entries(fields)) {
      if (value !== undefined && value !== null && value !== '') entry[key] = value
    }
    // Frames only: the first line repeats the message, which is already the text.
    const frames = typeof stack === 'string' ? stack.split('\n').filter(line => /^\s+at /.test(line)).slice(0, STACK_LINES).map(line => line.trim()) : []
    if (frames.length > 0) entry.stack = frames.join('\n')
    const { entry: stored, privateSource } = sanitizeEntryWithMeta(entry)
    fresh.push(stored)
    if (fresh.length > KEEP) fresh = fresh.slice(-KEEP)
    append(stored)
    if (!privateSource && (level === 'error' || (level === 'warn' && typeof stack === 'string' && stack !== ''))) {
      const errName = errorName ?? /^([A-Za-z][A-Za-z0-9_]*Error)\b/.exec(String(text ?? ''))?.[1]
      void rt.telemetry?.noteError({
        source: source === 'api' ? 'host' : source,
        errorName: errName ?? 'Error',
        code: fields.code,
        where: fields.where,
        stack,
        bot: fields.bot,
        botId: fields.botId,
        sessionId: fields.sessionId,
      })
    }
    return stored
  }

  const warn = (template, ...args) => {
    const error = args.find(arg => arg instanceof Error)
    const line = clean(format(template, ...args.map(arg => (arg instanceof Error ? errorText(arg) : arg))))
    const frames = typeof error?.stack === 'string' ? error.stack.split('\n').filter(item => /^\s+at /.test(item)).slice(0, STACK_LINES).map(item => item.trim()) : []
    ctx.logger.warn('%s', line)
    console.error(`[ds-bot] ${line}${frames.length > 0 ? `\n${clean(frames.join('\n'))}` : ''}`)
    note({
      level: 'warn',
      source: 'host',
      text: line.replace(/^ds-bot: /, ''),
      errorName: typeof error?.name === 'string' && error.name !== '' ? error.name : undefined,
      code: typeof error?.code === 'string' ? error.code : undefined,
      stack: error?.stack,
    })
  }

  const entries = async () => {
    const old = (await earlier).filter(entry => entry.time > cleared)
    return [...old, ...fresh].slice(-KEEP).map(sanitizeEntry)
  }

  const facts = () => {
    const bots = Object.values(rt.state.bots)
    const models = [...new Set(bots.map(bot => bot.model ?? bot.appliedModel).filter(Boolean).map(diagnosticModel))]
    const count = (n, one, many) => `${n} ${n === 1 ? one : many}`
    const groups = Object.keys(rt.state.rooms).length
    return {
      botVersion: ownVersion(),
      dshVersion: dshVersion(),
      os: `${platform()} ${release()} ${arch()}`,
      node: process.version,
      team: `${count(bots.length, 'Bot', 'Bots')}, ${rt.state.mainBotIds.length} Main, ${count(groups, 'group chat', 'group chats')}`,
      models: models.length > 0 ? models.join(', ') : undefined,
      readOnly: rt.readOnly?.() ? 'yes, another dsh holds the team' : undefined,
    }
  }

  const sanitizeClient = (client) => {
    const pick = (value, max) => (typeof value === 'string' ? clean(value.slice(0, max)) : undefined)
    return {
      surface: pick(client?.surface, 40),
      language: pick(client?.language, 20),
      userAgent: pick(client?.userAgent, 200),
    }
  }
  const sanitizeClientEntries = list => (Array.isArray(list) ? list : []).slice(-20).flatMap((item) => {
    if (typeof item?.text !== 'string' || typeof item.time !== 'number') return []
    return [{ time: item.time, level: item.level === 'warn' ? 'warn' : 'error', source: 'browser', text: clean(item.text.slice(0, 500)), ...(typeof item.code === 'string' ? { code: clean(item.code.slice(0, 40)) } : {}) }]
  })

  async function report(body = {}) {
    await rt.loadSecrets?.().catch(() => {})
    const list = await entries()
    const client = sanitizeClient(body.client)
    const clientEntries = sanitizeClientEntries(body.clientErrors)
    const hostFacts = facts()
    return {
      facts: hostFacts,
      entries: list.slice(-50).reverse(),
      total: list.length,
      markdown: reportMarkdown({ facts: hostFacts, client, entries: list, clientEntries }),
      issuesUrl: ISSUES_URL,
    }
  }

  async function logText() {
    await rt.loadSecrets?.().catch(() => {})
    const list = await entries()
    return list.map(entry => (entry.stack ? `${entryLine(entry)}\n${entry.stack.replace(/^/gm, '    ')}` : entryLine(entry))).join('\n')
  }

  async function clear() {
    cleared = Date.now()
    fresh = []
    if (!toFile || stopped) return
    writing = writing.then(() => writeFile(logPath, '', 'utf8')).catch(() => {})
    await writing
  }

  const issueFacts = () => {
    const { botVersion, dshVersion, os } = facts()
    return [botVersion && `DS Bot: ${botVersion}`, dshVersion && `DSH: ${dshVersion}`, `OS: ${os}`].filter(Boolean).join('\n')
  }
  Object.assign(rt, { warn, noteFailure: note, diagnostics: { report, logText, clear, entries, issueFacts } })
}

export function diagnosticsRoutes(rt) {
  return {
    diagnostics: {
      readOnly: true,
      handler: async ({ body }) => {
        await rt.load()
        return await rt.diagnostics.report(body)
      },
    },
    'diagnostics-log': {
      readOnly: true,
      handler: async () => await rt.diagnostics.logText(),
    },
    'diagnostics-clear': {
      readOnly: true,
      handler: async () => {
        await rt.diagnostics.clear()
        return true
      },
    },
  }
}
