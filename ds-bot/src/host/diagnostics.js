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
const CREDENTIALS = [
  [/\bsk-[A-Za-z0-9_*.-]{6,}/g, 'sk-[hidden]'],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{16,}/g, '[hidden]'],
  [/\bgithub_pat_[A-Za-z0-9_]{16,}/g, '[hidden]'],
  [/\bAKIA[0-9A-Z]{16}\b/g, '[hidden]'],
  [/\bxox[baprs]-[A-Za-z0-9-]{8,}/g, '[hidden]'],
  [/\bAIza[A-Za-z0-9_-]{20,}/g, '[hidden]'],
  // JSON web tokens: three base64url parts, the first always starting eyJ.
  [/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]{4,}/g, '[hidden]'],
  [/(?:(?<![A-Za-z0-9_])|(?<=%(?:20|09|0[AaDd]|3[AaBbFfDd]|2[2678CcFf]|5[Bb]|7[Bb])))(Bearer|Basic)((?:[ \t\u00A0]|%20|\+)+)(?!\[hidden\])(?:%(?!20|0[9AaDd]|2[2367])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi, '$1$2[hidden]'],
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
  return mode === 'query' && QUERY_ONLY_SENSITIVE_KEYS.has(normalized)
}

// Runs after `redactQueryCredentials`, skipping matches whose key starts inside a
// parsed URL query key span or atomic placeholder while standalone key/password fields
// (including CLI `--flag=`, backslash-escaped JSON/quoted forms, and keys after
// percent-encoded whitespace/delimiter escapes) still consume `&` and `#` inside the
// credential value instead of leaking suffixes, keeping hyphenated non-flag keys
// (e.g. `non-secret=ok`) intact.
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?)|(?<=["'][_-]))([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)|(["'])([A-Za-z][A-Za-z0-9_-]{1,40})(\\{0,1023})\3[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)/g
const PERCENT_KEY_BOUNDARY_RE = /%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?$/
const isAllowedQuotedKeyLeftBoundary = (text, pos) => {
  if (pos === 0) return true
  const prev = text[pos - 1]
  if (!/[A-Za-z0-9_?&#]/.test(prev) && !(prev === '-' && pos >= 2 && /[A-Za-z0-9_]/.test(text[pos - 2]))) {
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
const matchCookieQuotedName = (text, pos) => {
  const q = readQuoteDelimiter(text, pos)
  if (q === '') return 0
  const quoteChar = q[q.length - 1]
  const nameStart = pos + q.length
  let j = nameStart
  while (j < text.length && j - nameStart < 128) {
    const ch = text[j]
    if (ch === quoteChar || ch === '\\' || !/[A-Za-z0-9_!#$%&'*+.^`|~-]/.test(ch)) break
    j += 1
  }
  if (j === nameStart || !text.startsWith(q, j)) return 0
  const afterClose = j + q.length
  return text[afterClose] === '=' ? afterClose + 1 - pos : 0
}
const startsWithCookiePair = (text, pos) => (
  matchCookieQuotedName(text, pos) > 0
  || COOKIE_BARE_PAIR_START_RE.test(text.slice(pos, pos + 128))
)
const indexOfSemiOnLine = (text, pos) => {
  const isExpires = COOKIE_EXPIRES_RE.test(text.slice(pos, pos + 16))
  let j = pos
  let seenEq = false
  let seenSpace = false
  let firstSkippedQuoteWithSemi = -1
  const failAt = stop => ({ semi: -1, stopPos: firstSkippedQuoteWithSemi !== -1 ? firstSkippedQuoteWithSemi : stop, firstSkippedQuoteWithSemi })
  while (j < text.length) {
    const ch = text[j]
    if (ch === ';') return { semi: j, stopPos: j, firstSkippedQuoteWithSemi }
    if (ch === '=') {
      const canQuoteVal = !seenEq && !seenSpace
      seenEq = true
      if (canQuoteVal) {
        const q = readQuoteDelimiter(text, j + 1)
        if (q !== '') {
          const qEnd = scanQuotedEnd(text, j + 1 + q.length, q, undefined, true)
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
    if (ch === '\r' || ch === '\n') {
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
const skipCookieSpaces = (text, pos) => {
  let next = pos
  while (isHorizontalSpace(text[next])) next += 1
  if (text[next] === '\r' || text[next] === '\n') {
    let afterBreak = next
    while (afterBreak < text.length && (text[afterBreak] === '\r' || text[afterBreak] === '\n' || isHorizontalSpace(text[afterBreak]))) {
      afterBreak += 1
    }
    if (!isAuthListLineStop(text, afterBreak)) {
      const metaMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*=/.exec(text.slice(afterBreak, afterBreak + 48))
      if (metaMatch === null || !OUTER_META_KEYS.has(metaMatch[1].toLowerCase())) return afterBreak
    }
  }
  return next
}
const mergeFailRange = (existing, start, end) => (
  existing !== undefined && end >= existing.start && start <= existing.end
    ? { start: Math.min(existing.start, start), end: Math.max(existing.end, end) }
    : { start, end }
)
const findCookiePairAfterFlags = (text, pos, tracker) => {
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
      const res = indexOfSemiOnLine(text, cur)
      if (res.firstSkippedQuoteWithSemi !== -1) hadSkippedQuoteWithSemi = true
      if (res.semi === -1) {
        failedStop = res.stopPos
        failedExpires = false
        break
      }
      cur = skipCookieSpaces(text, res.semi + 1)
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
    const res = indexOfSemiOnLine(text, cur)
    if (res.firstSkippedQuoteWithSemi !== -1) hadSkippedQuoteWithSemi = true
    if (res.semi === -1) {
      failedStop = res.stopPos
      failedExpires = isCurExpires
      break
    }
    cur = skipCookieSpaces(text, res.semi + 1)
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
const nextCookieContinuePos = (text, pos, tracker) => {
  const slice = text.slice(pos, pos + 16)
  if (COOKIE_EXPIRES_RE.test(slice)) return findCookiePairAfterFlags(text, pos, tracker)
  if (startsWithCookiePair(text, pos)) return pos
  return findCookiePairAfterFlags(text, pos, tracker)
}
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
const ENCODED_HEADER_NAME_START_RE = /^([A-Za-z][A-Za-z0-9_-]{0,40})(?::|%3[Aa])(?:[ \t\u00A0+]|%(?:20|09)|\[hidden\])/
const isKnownHeaderName = (name) => {
  const lower = name.toLowerCase()
  return KNOWN_HTTP_HEADER_NAMES.has(lower)
    || lower.startsWith('x-')
    || lower.startsWith('sec-websocket-')
    || lower.startsWith('accept-')
    || SHARED_SENSITIVE_KEYS.has(normalizeSensitiveKey(lower))
}
const startsWithNextHeader = (slice) => {
  const match = HEADER_NAME_START_RE.exec(slice)
  return match !== null && isKnownHeaderName(match[1])
}
const startsWithNextEncodedHeader = (slice) => {
  const match = ENCODED_HEADER_NAME_START_RE.exec(slice)
  return match !== null && isKnownHeaderName(match[1])
}
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:%20|%09|\+)*(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+\[hidden\])$/i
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
const scanEncodedQueryValueEnd = (text, valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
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
const isPowerOfTwo = n => n > 0 && (n & (n - 1)) === 0
const isValidQuoteBs = bs => bs >= 0 && bs <= 1023 && (
  isPowerOfTwo(bs + 1)
  || ((bs + 1) % 3 === 0 && isPowerOfTwo((bs + 1) / 3))
)
const closesQuoteDepth = (bs, bsLen) => {
  if ((bsLen + 1) % 3 === 0) {
    const unit = (bsLen + 1) / 3
    if ((bs + 1) % unit !== 0) return false
    const bs0 = (bs + 1) / unit - 1
    return bs0 >= 2 && bs0 % 2 === 0 && bs0 % 8 !== 6
  }
  const period = (bsLen + 1) * 2
  return bs % period === bsLen
}
const isInnerEscapedQuoteDepth = (bs, bsLen) => {
  if ((bsLen + 1) % 3 === 0) {
    const unit = (bsLen + 1) / 3
    if ((bs + 1) % unit !== 0) return false
    const bs0 = (bs + 1) / unit - 1
    return bs0 >= 2 && (bs0 % 2 === 1 || bs0 % 8 === 6)
  }
  const period = (bsLen + 1) * 2
  return bs % period === period - 1
}
const readQuoteDelimiter = (text, pos) => {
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
const readAnyQuoteDelimiter = (text, pos) => {
  const std = readQuoteDelimiter(text, pos)
  if (std !== '') return std
  if (pos >= text.length || text[pos] !== '\\' || (pos > 0 && text[pos - 1] === '\\')) return ''
  let bs = 0
  while (pos + bs < text.length && text[pos + bs] === '\\') bs += 1
  const ch = text[pos + bs]
  if ((ch === '"' || ch === "'") && bs <= 1023) return text.slice(pos, pos + bs + 1)
  return ''
}
const matchQuotedKeyPrefixAt = (text, pos, allowColon = false) => {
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
  return { key: keyMatch[0], valStart: p, end: p }
}
const matchKeyPrefixAt = (text, pos) => {
  const quoted = matchQuotedKeyPrefixAt(text, pos, true)
  if (quoted !== undefined) return quoted.key
  const bare = /^([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=]/.exec(text.slice(pos, pos + 48))
  return bare !== null ? bare[1] : undefined
}
const startsWithSensitiveKeyAssignment = (text, pos) => {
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
const multilineQuoteCollisionCut = (text, valueStart, valueEnd, openQuote, lastSafeEnd) => {
  const keyInnerStart = valueEnd + openQuote.length
  const keyEnd = scanQuotedEnd(text, keyInnerStart, openQuote)
  if (keyEnd !== undefined && !keyEnd.partial && isQuotedJsonKey(text, keyInnerStart, keyEnd)) {
    let cut = valueEnd
    while (cut > valueStart && /[\s,;:{[(]/.test(text[cut - 1])) cut -= 1
    return cut > lastSafeEnd ? cut : lastSafeEnd
  }
  const sliceStart = Math.max(valueStart, valueEnd - 48)
  const slice = text.slice(sliceStart, valueEnd)
  const trail = TRAILING_ASSIGNMENT_RE.exec(slice)
  if (
    trail !== null
    && (
      isSensitiveCredentialKey(trail[2], 'keyValue')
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
const scanQuotedEnd = (text, valueStart, openQuote, queryDelim, allowMultiline = false) => {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  let j = valueStart
  let crossedLineBreak = false
  let firstLineHasToken = false
  let firstLineHasSpace = false
  let proseAfterBlankFirstLine = false
  let lastSafeEnd = -1
  const partialAt = pos => (!proseAfterBlankFirstLine && pos > valueStart ? { valueEnd: pos, closeEnd: pos, partial: true } : undefined)
  while (j < text.length) {
    const ch = text[j]
    if (ch === '\r' || ch === '\n') {
      if (!allowMultiline) return undefined
      let next = j + 1
      while (next < text.length && (text[next] === '\r' || text[next] === '\n' || isHorizontalSpace(text[next]))) next += 1
      if (isNonContinuationLineStart(text, next)) return partialAt(j)
      if (!firstLineHasToken) {
        const nextSlice = text.slice(next, next + 64)
        if (UNCLOSED_LOWERCASE_PROSE_RE.test(nextSlice) || SENTENCE_PROSE_RE.test(nextSlice)) {
          proseAfterBlankFirstLine = true
        }
      }
      crossedLineBreak = true
      lastSafeEnd = j
      j = next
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
const skipQueryAuthSpaces = (text, pos, allowLineBreak = false) => {
  let next = pos
  while (next < text.length) {
    const ch = text[next]
    if (ch === ' ' || ch === '\t' || ch === '\u00a0' || ch === '+') {
      next += 1
      continue
    }
    if (allowLineBreak && (ch === '\r' || ch === '\n')) {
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
const scanEncodedQuotedEnd = (text, valueStart, quoteHex, encoded) => {
  let j = valueStart
  while (j < text.length) {
    const ch = text[j]
    if (ch === '&' || ch === '#') return undefined
    if (ch === '\r' || ch === '\n') {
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
  const eqPos = skipQueryAuthSpaces(text, nameEnd)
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
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw', true)
    if (quotedEnd !== undefined) return quotedEnd.closeEnd
    let uStart = innerStart
    while (isHorizontalSpace(text[uStart])) uStart += 1
    if (uStart > innerStart && (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]) || startsWithNextHeader(text.slice(uStart, uStart + 48)))) {
      return -1
    }
    const unquotedEnd = scanQueryAuthParamValueEnd(text, uStart, encoded)
    return unquotedEnd > uStart ? unquotedEnd : -1
  }
  if (text[valStart] === '%') {
    const quoteHex = hexPairAt(text, valStart + 1)
    if (quoteHex === '22' || quoteHex === '27') {
      const innerStart = valStart + 3
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) return quotedEnd
      let uStart = innerStart
      while (uStart < text.length) {
        if (isHorizontalSpace(text[uStart])) {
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
      if (uStart > innerStart && (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart]) || startsWithNextHeader(text.slice(uStart, uStart + 48)))) {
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
  const ch = text[valStart]
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded)
  return end > valStart ? end : -1
}
const skipEncodedAuthBreak = (text, pos) => {
  let next = pos
  let sawBreak = false
  let sawComma = false
  while (next < text.length) {
    const ch = text[next]
    if (ch === '\r' || ch === '\n') {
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
    } else if (sawBreak && (ch === ' ' || ch === '\t' || ch === '+')) {
      next += 1
      continue
    }
    break
  }
  return sawBreak && !isAuthListLineStop(text, next) ? next : pos
}
const scanQueryAuthParamListEnd = (text, start, encoded) => {
  const firstEnd = scanSingleQueryAuthParam(text, start, encoded)
  if (firstEnd <= start) return -1
  let cursor = firstEnd
  while (cursor < text.length) {
    let next = skipQueryAuthSpaces(text, cursor)
    if (text[next] === ',') {
      const commaStart = next + 1
      next = skipQueryAuthSpaces(text, commaStart, true)
      if (/[\r\n]|%0[AaDd]/i.test(text.slice(commaStart, next)) && isAuthListLineStop(text, next)) break
    } else if (text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
      const commaStart = next + 3
      next = skipQueryAuthSpaces(text, commaStart, true)
      if (/[\r\n]|%0[AaDd]/i.test(text.slice(commaStart, next)) && isAuthListLineStop(text, next)) break
    } else {
      const encBreak = skipEncodedAuthBreak(text, cursor)
      if (encBreak <= cursor) break
      next = encBreak
    }
    const nextEnd = scanSingleQueryAuthParam(text, next, encoded)
    if (nextEnd <= next) break
    cursor = nextEnd
  }
  return cursor
}
const scanQueryQuotedValueEnd = (text, start, encoded, tracker) => {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    // Avoid swallowing the closing quote of an outer JSON/log string (e.g. `{"url": "...?token=", "ok": 1}`).
    if (openQuote.length === 1 && (innerStart >= text.length || /[,})\];\r\n]/.test(text[innerStart]))) {
      return start
    }
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, encoded ? 'encoded' : 'raw', true)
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
          || (inner !== '' && isHorizontalSpace(inner[0]) && LOWERCASE_PROSE_GAP_RE.test(inner) && /[([{\s]$/.test(inner) && isRealProseNext)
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
      if (innerStart >= text.length || /[,})\];\r\n]/.test(text[innerStart])) return start
      const quotedEnd = scanEncodedQuotedEnd(text, innerStart, quoteHex, encoded)
      if (quotedEnd !== undefined) {
        const inner = text.slice(innerStart, quotedEnd - 3)
        if (inner !== '' && PURE_STRUCTURAL_GAP_RE.test(inner)) return start
        return quotedEnd
      }
      let uStart = innerStart
      while (uStart < text.length) {
        if (isHorizontalSpace(text[uStart])) {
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
        if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart])) return start
        if (startsWithNextHeader(text.slice(uStart, uStart + 48))) return start
      }
      const fallbackEnd = encoded ? scanEncodedQueryValueEnd(text, uStart) : scanQueryValueEnd(text, uStart)
      return fallbackEnd > uStart ? fallbackEnd : start
    }
  }
  return start
}
const scanQueryAuthPayloadEnd = (text, start, isAuthKey, encoded, tracker) => {
  if (start >= text.length) return start
  if (isAuthKey) {
    const paramEnd = scanQueryAuthParamListEnd(text, start, encoded)
    if (paramEnd > start) return paramEnd
  }
  const quotedEnd = scanQueryQuotedValueEnd(text, start, encoded, tracker)
  if (quotedEnd > start) return quotedEnd
  return encoded ? scanEncodedQueryValueEnd(text, start) : scanQueryValueEnd(text, start)
}
const scanQueryAuthValueEnd = (text, valueStart, isAuthKey, encoded, tracker) => {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded, tracker)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded ? scanEncodedQueryValueEnd(text, valueStart) : scanQueryValueEnd(text, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd])) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart])) {
    const schemeLower = text.slice(valueStart, schemeEnd).toLowerCase()
    if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthKey && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
      const afterSep = skipQueryAuthSpaces(text, schemeEnd, true)
      if (afterSep > schemeEnd) {
        const sepSlice = text.slice(schemeEnd, afterSep)
        const crossedBreak = /[\r\n]|%0[AaDd]/i.test(sepSlice)
        const afterSlice = text.slice(afterSep, afterSep + 64)
        const isProseContinuation = crossedBreak
          && readQuoteDelimiter(text, afterSep) === ''
          && !(text[afterSep] === '%' && (hexPairAt(text, afterSep + 1) === '22' || hexPairAt(text, afterSep + 1) === '27'))
          && scanQueryAuthParamListEnd(text, afterSep, encoded) <= afterSep
          && (UNCLOSED_LOWERCASE_PROSE_RE.test(afterSlice) || SENTENCE_PROSE_RE.test(afterSlice))
        if (
          startsWithNextHeader(afterSlice)
          || (crossedBreak && (isNonContinuationLineStart(text, afterSep) || isProseContinuation))
        ) {
          return baseEnd <= afterSep ? baseEnd : schemeEnd
        }
        const payloadEnd = scanQueryAuthPayloadEnd(text, afterSep, isAuthKey, encoded, tracker)
        if (payloadEnd > afterSep) return Math.max(baseEnd, payloadEnd)
      }
    }
  }
  return baseEnd
}
const redactEncodedQueryCredentials = (text) => {
  if (!text.includes('%')) return text
  const tracker = createQuoteTracker()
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
    let valueStart = skipEncodedWhitespace(text, afterEq)
    if (valueStart > afterEq) {
      const sepSlice = text.slice(afterEq, valueStart)
      const crossedBreak = /[\r\n]|%0[AaDd]/i.test(sepSlice)
      if (
        startsWithNextHeader(text.slice(valueStart, valueStart + 48))
        || (crossedBreak && isNonContinuationLineStart(text, valueStart))
      ) {
        valueStart = afterEq
      }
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
const redactQueryCredentials = (text) => {
  const tracker = createQuoteTracker()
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
    let valueStart = skipWhitespace(text, eqPos + 1)
    if (
      valueStart > eqPos + 1
      && (
        startsWithNextHeader(text.slice(valueStart, valueStart + 48))
        || (/[\r\n]/.test(text.slice(eqPos + 1, valueStart)) && isNonContinuationLineStart(text, valueStart))
      )
    ) {
      valueStart = eqPos + 1
    }
    const normalizedKey = normalizeSensitiveKey(key)
    const isAuthKey = normalizedKey === 'authorization' || normalizedKey === 'proxyauthorization'
    const valueEnd = scanQueryAuthValueEnd(text, valueStart, isAuthKey, false, tracker)
    if (valueEnd > valueStart) {
      keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      out += text.slice(copied, valueStart) + '[hidden]'
      copied = valueEnd
    } else if (
      valueStart >= text.length
      || (
        (QUERY_VALUE_BREAK.test(text[valueStart]) || text[valueStart] === ')')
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
const findCookieQuoteCloseAfterPartial = (text, startPos, openQuote, tracker) => {
  const cached = tracker?.cookiePartialFailRanges.get(openQuote)
  if (cached !== undefined && startPos >= cached.start && startPos < cached.end) return -1
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  const recordFail = (stopPos) => {
    if (tracker !== undefined && stopPos > startPos) {
      const start = cached !== undefined && cached.end === stopPos ? Math.min(cached.start, startPos) : startPos
      tracker.cookiePartialFailRanges.set(openQuote, { start, end: stopPos })
    }
    return -1
  }
  let linePos = startPos
  while (linePos < text.length) {
    while (linePos < text.length && (text[linePos] === '\r' || text[linePos] === '\n')) linePos += 1
    if (linePos >= text.length) return recordFail(linePos)
    let trimPos = linePos
    while (isHorizontalSpace(text[trimPos])) trimPos += 1
    const hdrMatch = HEADER_NAME_START_RE.exec(text.slice(trimPos, trimPos + 48))
    if (hdrMatch !== null && isSensitiveCredentialKey(hdrMatch[1], 'keyValue')) return recordFail(linePos)
    const closeOnLine = scanQuotedEnd(text, linePos, openQuote, undefined, false)
    if (closeOnLine !== undefined && !closeOnLine.partial) {
      let afterClose = closeOnLine.closeEnd
      while (isHorizontalSpace(text[afterClose])) afterClose += 1
      if (text[afterClose] === ';') {
        const nextPair = skipCookieSpaces(text, afterClose + 1)
        const contPos = nextCookieContinuePos(text, nextPair, tracker)
        if (contPos !== -1) return contPos
      }
      return recordFail(linePos)
    }
    let nl = linePos
    let sawOuterUnescapedQuote = false
    while (nl < text.length && text[nl] !== '\r' && text[nl] !== '\n') {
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
const scanUnquotedKeyValueEnd = (text, valueStart, isCookie, tracker, cookieOuterStack) => {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  const outerStack = cookieOuterStack ?? (isCookie && tracker !== undefined ? (advanceQuoteTracker(text, tracker, valueStart), tracker.stack.slice()) : undefined)
  const cookieEnclosedDouble = outerStack !== undefined && stackEnclosesQuote(outerStack, '"')
  const cookieEnclosedSingle = outerStack !== undefined && stackEnclosesQuote(outerStack, "'")
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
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
        if (openQuote.length === 1 && (innerStart >= text.length || /[\s,})\];]/.test(text[innerStart]))) {
          const nestedEnd = tracker !== undefined ? scanNestedQuotedValueAt(text, valueEnd, tracker, true, false) : -1
          if (nestedEnd > valueEnd) {
            valueEnd = nestedEnd
            continue
          }
          break
        }
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, undefined, true)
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
    if (isCookie && (ch === '\r' || ch === '\n')) {
      let afterBreak = valueEnd + 1
      while (afterBreak < text.length && (text[afterBreak] === '\r' || text[afterBreak] === '\n' || isHorizontalSpace(text[afterBreak]))) {
        afterBreak += 1
      }
      if (text[afterBreak] === ';') {
        const next = skipCookieSpaces(text, afterBreak + 1)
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
        && !/[\s,;}]/.test(text[valueEnd + 1])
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
          && !/[\s,;}]/.test(text[valueEnd + bs + 1])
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
          const next = skipCookieSpaces(text, valueEnd + 1)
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
const scanSingleAuthParamWithKey = (text, pos, tracker) => {
  let valStart = -1
  let key = ''
  const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(pos, pos + 64))
  if (keyMatch !== null) {
    key = keyMatch[1]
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
    const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, undefined, true)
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
  const ch = text[valStart]
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return undefined
  const end = scanUnquotedKeyValueEnd(text, valStart, false)
  return end > valStart ? { end, key } : undefined
}
const scanSingleAuthParam = (text, pos, tracker) => scanSingleAuthParamWithKey(text, pos, tracker)?.end ?? -1
const scanAuthParamListEnd = (text, start, allowFirstMeta = true, tracker) => {
  const first = scanSingleAuthParamWithKey(text, start, tracker)
  if (first === undefined || first.end <= start) return -1
  let cursor = first.end
  let committed = !allowFirstMeta && OUTER_META_KEYS.has(first.key.toLowerCase()) ? start : first.end
  while (cursor < text.length) {
    let next = cursor
    while (text[next] === ' ' || text[next] === '\t') next += 1
    let crossedNewlineWithoutComma = false
    if (text[next] === ',') {
      next = skipAuthListSpaces(text, next + 1)
    } else if (text[next] === '\r' || text[next] === '\n') {
      const folded = skipAuthListSpaces(text, next)
      if (folded === next) break
      if (text[folded] === ',') {
        next = skipAuthListSpaces(text, folded + 1)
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
const scanAuthParamContinuationFrom = (text, cursorStart, tracker) => {
  let cursor = cursorStart
  let committed = cursorStart
  let committedCount = 0
  let pendingCount = 0
  while (cursor < text.length) {
    let next = cursor
    while (isHorizontalSpace(text[next])) next += 1
    let crossedNewlineWithoutComma = false
    if (text[next] === ',') {
      next = skipAuthListSpaces(text, next + 1)
    } else if (text[next] === '\r' || text[next] === '\n') {
      const folded = skipAuthListSpaces(text, next)
      if (folded === next) break
      if (text[folded] === ',') {
        next = skipAuthListSpaces(text, folded + 1)
      } else {
        next = folded
        crossedNewlineWithoutComma = true
      }
    } else {
      break
    }
    const keyMatch = AUTH_PARAM_KEY_RE.exec(text.slice(next, next + 64))
    let nextEnd = -1
    let paramKey = ''
    if (keyMatch !== null) {
      paramKey = keyMatch[1]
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
const scanAuthPayloadEnd = (text, start, tracker, allowFirstMeta = true) => {
  if (start >= text.length) return { end: start, maskedParamCount: 0 }
  let cursor = start
  while (cursor < text.length) {
    const nestedScheme = /^(?:bearer|basic)[ \t\u00A0]+/i.exec(text.slice(cursor, cursor + 16))
    if (nestedScheme === null || cursor + nestedScheme[0].length >= text.length) break
    cursor += nestedScheme[0].length
  }
  const paramEnd = scanAuthParamListEnd(text, cursor, allowFirstMeta, tracker)
  if (paramEnd > cursor) {
    const cont = scanAuthParamContinuationFrom(text, paramEnd, tracker)
    return { end: cont.end > paramEnd ? cont.end : paramEnd, maskedParamCount: 0 }
  }
  if (text[cursor] === ',') {
    const afterComma = skipAuthListSpaces(text, cursor + 1)
    const commaParamEnd = scanAuthParamListEnd(text, afterComma, false, tracker)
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
      if (openQuote.length === 1 && (innerStart >= text.length || /[,})\];]/.test(text[innerStart]))) {
        return { end: start, maskedParamCount: 0 }
      }
      if (openQuote.length === 1 && isHorizontalSpace(text[innerStart]) && isEnclosingQuoteAt(text, cursor, openQuote, tracker)) {
        const nestedEnd = scanNestedQuotedValueAt(text, cursor, tracker, false, true)
        if (nestedEnd <= cursor) return { end: start, maskedParamCount: 0 }
        firstEnd = nestedEnd
      } else {
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, undefined, true)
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
const scanKeyValueEnd = (text, valueStart, openQuote, normalizedKey, tracker, cookieOuterStack) => {
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  if (openQuote !== '') {
    if (isCookie && matchCookieQuotedName(text, valueStart - openQuote.length) > 0) {
      const startAtQuote = valueStart - openQuote.length
      const valueEnd = scanUnquotedKeyValueEnd(text, startAtQuote, true, tracker, cookieOuterStack)
      return { valueEnd, closeEnd: valueEnd, quoted: false, partial: false, replaceStart: startAtQuote }
    }
    const quotedEnd = scanQuotedEnd(text, valueStart, openQuote, undefined, true)
    if (quotedEnd !== undefined) {
      if (
        isCookie
        && !quotedEnd.partial
        && quotedEnd.valueEnd === valueStart
        && (
          matchCookieQuotedName(text, valueStart) > 0
          || (text[quotedEnd.closeEnd] !== undefined && !/[\s,;})\]]/.test(text[quotedEnd.closeEnd]))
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
const PYTHON_STR_PREFIX_RE = /(?:^|[^A-Za-z0-9_])(?:[rbuf]|rb|br|rf|fr)$/i
const ENGLISH_CONTRACTION_RE = /^(?:s|re|ve|ll|d|t|m)(?:$|[^A-Za-z0-9_])/i
const isLikelyApostrophe = (text, quotePos, bs, insideSingleQuote) => {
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
const createQuoteTracker = () => ({ pos: 0, stack: [], unclosedQuotes: new Map(), cookieFailRange: undefined, cookieExpiresFailRange: undefined, cookiePartialFailRanges: new Map() })
const updateQuoteStack = (text, stack, quotePos, quote, bs) => {
  const top = stack[stack.length - 1]
  if (quote === "'" && isLikelyApostrophe(text, quotePos, bs, top !== undefined && top.quote === "'")) return
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    if (stack[k].quote === quote && closesQuoteDepth(bs, stack[k].bsLen)) {
      stack.length = k
      return
    }
  }
  if (isValidQuoteBs(bs)) stack.push({ quote, bsLen: bs })
}
const advanceQuoteTracker = (text, tracker, target) => {
  const limit = Math.min(target, text.length)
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
const stackEnclosesQuote = (stack, openQuote) => {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  for (let k = stack.length - 1; k >= 0; k -= 1) {
    if (stack[k].quote === quoteChar && closesQuoteDepth(bsLen, stack[k].bsLen)) return true
  }
  return false
}
const isEnclosingQuoteAt = (text, quotePos, openQuote, tracker) => {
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
const resolveUnclosedQuotedStart = (text, quotePos, openQuote, isCookie, tracker) => {
  const innerStart = quotePos + openQuote.length
  if (innerStart >= text.length || /[,;})\]]/.test(text[innerStart])) return -1
  if (/^[,;:})[\].!?]/.test(text[innerStart]) && isEnclosingQuoteAt(text, quotePos, openQuote, tracker)) return -1
  let uStart = innerStart
  if (isHorizontalSpace(text[uStart])) {
    const enclosingOpen = isEnclosingQuoteAt(text, quotePos, openQuote, tracker)
    while (isHorizontalSpace(text[uStart])) uStart += 1
    if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart])) return -1
    const restSlice = text.slice(uStart, uStart + 48)
    if (startsWithNextHeader(restSlice)) return -1
    if (enclosingOpen && !isCookie) {
      const outerKeyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(restSlice)
      if (
        outerKeyMatch !== null
        && (OUTER_META_KEYS.has(outerKeyMatch[1].toLowerCase()) || isSensitiveCredentialKey(outerKeyMatch[1], 'keyValue'))
      ) {
        return -1
      }
      if (UNCLOSED_LOWERCASE_PROSE_RE.test(restSlice) || SENTENCE_PROSE_RE.test(restSlice)) return -1
    }
  }
  return uStart
}
const scanArbitraryEscapedQuoteEnd = (text, quotePos, bs, quoteChar, isCookie, tracker, queryDelim) => {
  const innerStart = quotePos + bs + 1
  if (innerStart >= text.length || /[,;})\]]/.test(text[innerStart])) return undefined
  const cacheKey = `${bs}:${quoteChar}${queryDelim !== undefined ? `:${queryDelim}` : ''}`
  const cached = tracker?.unclosedQuotes.get(cacheKey)
  const skipScan = cached !== undefined && innerStart >= cached.start && innerStart < cached.end
  let matchedEnd
  if (!skipScan) {
    let j = innerStart
    let stopPos = text.length
    while (j < text.length) {
      const ch = text[j]
      if (ch === '\r' || ch === '\n') {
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
      if (tracker.stack[k].quote === quoteChar && closesQuoteDepth(bs, tracker.stack[k].bsLen)) {
        enclosingOpen = true
        break
      }
    }
  }
  if (enclosingOpen && /^[,;:})[\].!?]/.test(text[innerStart])) return undefined
  let uStart = innerStart
  if (isHorizontalSpace(text[uStart])) {
    while (isHorizontalSpace(text[uStart])) uStart += 1
    if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart])) return undefined
    const restSlice = text.slice(uStart, uStart + 48)
    if (startsWithNextHeader(restSlice)) return undefined
    if (enclosingOpen && !isCookie) {
      const outerKeyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(restSlice)
      if (
        outerKeyMatch !== null
        && (OUTER_META_KEYS.has(outerKeyMatch[1].toLowerCase()) || isSensitiveCredentialKey(outerKeyMatch[1], 'keyValue'))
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
const isAuthListLineStop = (text, pos) => {
  if (pos >= text.length) return true
  const slice = text.slice(pos, pos + 48)
  if (startsWithNextHeader(slice) || GENERIC_HEADER_LINE_RE.test(slice) || URL_SCHEME_START_RE.test(slice) || STACK_FRAME_LINE_RE.test(slice)) {
    return true
  }
  const openQuote = readQuoteDelimiter(text, pos)
  if (openQuote !== '') {
    const innerStart = pos + openQuote.length
    const keyEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (keyEnd !== undefined && isQuotedJsonKey(text, innerStart, keyEnd)) {
      let p = keyEnd.closeEnd
      while (isHorizontalSpace(text[p])) p += 1
      if (text[p] === ':') return true
    }
  }
  return false
}
const isNonContinuationLineStart = (text, pos) => {
  if (pos >= text.length) return true
  const slice = text.slice(pos, pos + 48)
  if (startsWithNextHeader(slice) || GENERIC_HEADER_LINE_RE.test(slice) || URL_SCHEME_START_RE.test(slice) || STACK_FRAME_LINE_RE.test(slice)) {
    return true
  }
  const keyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(slice)
  if (keyMatch !== null && (OUTER_META_KEYS.has(keyMatch[1].toLowerCase()) || isSensitiveCredentialKey(keyMatch[1], 'keyValue'))) {
    return true
  }
  const openQuote = readQuoteDelimiter(text, pos)
  if (openQuote !== '') {
    const innerStart = pos + openQuote.length
    const keyEnd = scanQuotedEnd(text, innerStart, openQuote)
    if (keyEnd !== undefined && isQuotedJsonKey(text, innerStart, keyEnd)) return true
  }
  return false
}
const skipAuthListSpaces = (text, pos) => {
  let next = pos
  while (isHorizontalSpace(text[next])) next += 1
  if (text[next] === '\r' || text[next] === '\n') {
    let afterBreak = next
    while (afterBreak < text.length && (text[afterBreak] === '\r' || text[afterBreak] === '\n' || isHorizontalSpace(text[afterBreak]))) {
      afterBreak += 1
    }
    if (!isAuthListLineStop(text, afterBreak)) return afterBreak
  }
  return next
}
const scanNestedQuotedEnd = (text, valueStart, openQuote, allowMultiline = true) => {
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  let j = valueStart
  let crossedLineBreak = false
  let firstLineHasToken = false
  let firstLineHasSpace = false
  let proseAfterBlankFirstLine = false
  while (j < text.length) {
    const ch = text[j]
    if (ch === '\r' || ch === '\n') {
      if (!allowMultiline) return { stopPos: j, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak }
      let next = j + 1
      while (next < text.length && (text[next] === '\r' || text[next] === '\n' || isHorizontalSpace(text[next]))) next += 1
      if (isNonContinuationLineStart(text, next)) return { stopPos: j, crossedLineBreak: !proseAfterBlankFirstLine && crossedLineBreak }
      if (!firstLineHasToken) {
        const nextSlice = text.slice(next, next + 64)
        if (UNCLOSED_LOWERCASE_PROSE_RE.test(nextSlice) || SENTENCE_PROSE_RE.test(nextSlice)) {
          proseAfterBlankFirstLine = true
        }
      }
      crossedLineBreak = true
      j = next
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
const scanQuotedEndMemo = (text, innerStart, openQuote, tracker) => {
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
      : (sameStop ? cached.lineBreakStart : -1)
    tracker.unclosedQuotes.set(openQuote, { start, end: result.stopPos, lineBreakStart })
  }
  return undefined
}
const isQuotedJsonKey = (text, innerStart, quotedEnd) => {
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
const quoteOpensJsonKey = (text, quoteStart, openQuote, tracker) => {
  const innerStart = quoteStart + openQuote.length
  const keyEnd = scanQuotedEndMemo(text, innerStart, openQuote, tracker)
  return keyEnd !== undefined && isQuotedJsonKey(text, innerStart, keyEnd)
}
const nextOpenedString = (text, quotedEnd, openQuote, tracker) => {
  const nextChar = text[quotedEnd.closeEnd]
  if (nextChar === undefined || /[\s,;:})[\]]/.test(nextChar) || text.startsWith(openQuote, quotedEnd.closeEnd)) return undefined
  const nextEnd = scanQuotedEndMemo(text, quotedEnd.closeEnd, openQuote, tracker)
  if (nextEnd === undefined || nextEnd.valueEnd <= quotedEnd.closeEnd) return undefined
  return text.slice(quotedEnd.closeEnd, nextEnd.valueEnd)
}
const isJsonLiteralGap = (inner, openQuote) => {
  if (!/^\s*[,;:})[\]]/.test(inner)) return false
  const stripped = openQuote.length === 1
    ? inner.replace(/(?:^|[\s,;:})[\]])(?:[rbuf]|rb|br|rf|fr)$/i, m => m.length > 1 && /[\s,;:})[\]]/.test(m[0]) ? m[0] : '')
    : inner
  return stripped !== '' && JSON_LITERAL_GAP_RE.test(stripped)
}
const extendGluedQuotedAssignment = (text, startPos, tracker, isCookie, consumePlainChars = false) => {
  const scanGluedValueEnd = (valStart) => {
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
  while (endPos < text.length && GLUED_TOKEN_CHAR_RE.test(text[endPos])) {
    const ch = text[endPos]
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
        const key = gluedAssign[1]
        const keyLower = key.toLowerCase()
        const blockedByHyphen = ch === '-' && endPos > 0 && /[A-Za-z0-9_]/.test(text[endPos - 1])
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
const scanNestedQuotedValueAt = (text, quotePos, tracker, isCookie = false, allowGlued = true) => {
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
      while (trimEnd > 0 && /[\s,;:{[(]/.test(inner[trimEnd - 1])) trimEnd -= 1
      return trimEnd > 0 ? innerStart + trimEnd : -1
    }
    if (isCookie && isHorizontalSpace(nextAfterClose) && TRAILING_ASSIGNMENT_RE.test(inner)) {
      const nextCookieQuote = scanQuotedEndMemo(text, quotedEnd.closeEnd, openQuote, tracker)
      if (nextCookieQuote !== undefined && !quoteOpensJsonKey(text, nextCookieQuote.valueEnd, openQuote, tracker)) {
        return nextCookieQuote.closeEnd
      }
      let uStart = quotedEnd.closeEnd
      while (isHorizontalSpace(text[uStart])) uStart += 1
      if (uStart < text.length && !/[,;})\]]/.test(text[uStart])) {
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
        rawTrailingMatch[1] !== ''
        && isSensitiveCredentialKey(rawTrailingMatch[2], 'keyValue')
        && !PURE_GAP_PREFIX_RE.test(inner.slice(0, rawTrailingMatch.index))
      )
    )
      ? rawTrailingMatch
      : null
    if (trailingMatch !== null) {
      const isSensitive = isSensitiveCredentialKey(trailingMatch[2], 'keyValue')
      const isMeta = OUTER_META_KEYS.has(trailingMatch[2].toLowerCase())
      const isLineBreakTrailing = trailingMatch[1] === '\n' || trailingMatch[1] === '\r'
      const beforeTrailing = inner.slice(0, trailingMatch.index)
      const isPureGap = PURE_GAP_PREFIX_RE.test(beforeTrailing)
      if (opensValue && isHorizontalSpace(inner[0]) && beforeTrailing === '' && !hasOuterCloseAfterInner) return -1
      if (isSensitive || isLineBreakTrailing || (enclosingOpen && trailingMatch[1] !== '' && isPureGap && !hasOuterCloseAfterInner) || (isMeta && trailingMatch[1] !== '' && !hasOuterCloseAfterInner)) {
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
  if (innerStart >= text.length || /[,;})\]]/.test(text[innerStart])) return -1
  if (enclosingOpen && /^[,;:})[\].!?]/.test(text[innerStart])) return -1
  let uStart = innerStart
  if (isHorizontalSpace(text[uStart])) {
    while (isHorizontalSpace(text[uStart])) uStart += 1
    if (uStart >= text.length || text[uStart] === '[' || /[,;})\]{]/.test(text[uStart])) return -1
    const restSlice = text.slice(uStart, uStart + 48)
    if (startsWithNextHeader(restSlice)) return -1
    if (enclosingOpen && !isCookie) {
      const outerKeyMatch = /^([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*[:=]/.exec(restSlice)
      if (
        outerKeyMatch !== null
        && (OUTER_META_KEYS.has(outerKeyMatch[1].toLowerCase()) || isSensitiveCredentialKey(outerKeyMatch[1], 'keyValue'))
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
    && (text[unquotedEnd] === '\r' || text[unquotedEnd] === '\n')
  ) {
    return unclosedEntry.end
  }
  return unquotedEnd > uStart ? unquotedEnd : -1
}
const scanNestedQuotedAssignmentEnd = (text, start, tracker, isCookie = false) => {
  NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = start
  const prefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
  if (prefix === null) return -1
  let quotePos = start + prefix[0].length
  if (text[quotePos] === '\r' || text[quotePos] === '\n') {
    let folded = quotePos
    while (folded < text.length && (text[folded] === '\r' || text[folded] === '\n' || isHorizontalSpace(text[folded]))) folded += 1
    if (folded < text.length && !isNonContinuationLineStart(text, folded) && readQuoteDelimiter(text, folded) !== '') {
      quotePos = folded
    }
  }
  return scanNestedQuotedValueAt(text, quotePos, tracker, isCookie)
}
const BEARER_PREFIX_RE = /(?:\b|(?<=%(?:3[DdFfBbAa]|2[02678CcFf]|5[Bb]|7[Bb]|0[9AaDd])))(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+/gi
const BEARER_BOUNDARY_RE = /(?:\b|(?<=%(?:3[DdFfBbAa]|2[02678CcFf]|5[Bb]|7[Bb]|0[9AaDd])))(?:bearer|basic)\b/i
const BEARER_UNQUOTED_PARAM_RE = /([A-Za-z][A-Za-z0-9_.-]{0,40})[ \t\u00A0]*(?:=|%3[Dd])[ \t\u00A0]*/y
const BEARER_UNQUOTED_FIRST_PARAM_RE = /([A-Za-z][A-Za-z0-9_.-]{0,40})(?:[ \t\u00A0]*=[ \t\u00A0]*|%3[Dd])/y
const isLikelyBase64Padded = (key) => {
  if (key.length < 7 || (key.length + 1) % 4 !== 0 || !/^[A-Za-z0-9]+$/.test(key)) return false
  if (!/[A-Z]/.test(key) || !/[a-z]/.test(key)) return false
  return /[0-9]/.test(key) || (key.match(/[A-Z]/g)?.length ?? 0) >= 3
}
const isValidSpacedParamVal = (text, valPos) => {
  if (valPos >= text.length) return false
  const ch = text[valPos]
  if (ch === '\r' || ch === '\n' || ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || ch === '}') return false
  const vSlice = text.slice(valPos, valPos + 48)
  if (startsWithNextHeader(vSlice) || GENERIC_HEADER_LINE_RE.test(vSlice) || vSlice.startsWith('[hidden]')) return false
  if (/^[A-Za-z][A-Za-z0-9_.-]{0,40}[ \t\u00A0]*[:=]/.test(vSlice)) return false
  const q = readQuoteDelimiter(text, valPos)
  if (q !== '') {
    const qEnd = scanQuotedEnd(text, valPos + q.length, q)
    if (qEnd !== undefined && isQuotedJsonKey(text, valPos + q.length, qEnd)) return false
  }
  return true
}
const ENCODED_NESTED_ASSIGNMENT_RE = /(?:%(?:22|27)([A-Za-z][A-Za-z0-9_.-]{0,40})%(?:22|27)|([A-Za-z][A-Za-z0-9_.-]{0,40}))(?:[ \t\u00A0+]|%20|%09)*(?:=|%3[Dd])(?:[ \t\u00A0+]|%20|%09)*%(?:22|27)/y
const AUTH_HEADER_PREFIX_RE = /(?:^|[^A-Za-z0-9_-])(?:proxy-)?authorization[ \t\u00A0]*:[ \t\u00A0]*$/i
const AUTH_QUERY_PREFIX_RE = /(?:[?&#]|&amp;|%(?:3[Ff]|2[63]))(?:proxy[_-]?)?authorization(?:[ \t\u00A0+]|%20|%09)*(?:=|%3[Dd])(?:[ \t\u00A0+]|%20|%09)*$/i
const scanEncodedBearerParam = (text, pos) => {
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
  return paramEnd > pos ? { end: paramEnd, key: encPrefix[1] ?? encPrefix[2] } : undefined
}
const redactBearerNestedAssignments = (text) => {
  BEARER_PREFIX_RE.lastIndex = 0
  const tracker = createQuoteTracker()
  const failedMetaPositions = new Set()
  let out = ''
  let copied = 0
  for (let match = BEARER_PREFIX_RE.exec(text); match !== null; match = BEARER_PREFIX_RE.exec(text)) {
    const start = match.index + match[0].length
    if (failedMetaPositions.has(start)) continue
    const isEncodedSep = /%20/i.test(match[0])
    const isQuerySep = isEncodedSep || match[0].includes('+')
    let firstEnd = -1
    let firstKey = ''
    let lookaheadTracker
    NESTED_ASSIGNMENT_PREFIX_RE.lastIndex = start
    const firstPrefix = NESTED_ASSIGNMENT_PREFIX_RE.exec(text)
    if (firstPrefix !== null && readQuoteDelimiter(text, start + firstPrefix[0].length) !== '') {
      if (OUTER_META_KEYS.has(firstPrefix[1].toLowerCase())) {
        advanceQuoteTracker(text, tracker, start)
        lookaheadTracker = { pos: tracker.pos, stack: tracker.stack.slice(), unclosedQuotes: new Map(tracker.unclosedQuotes), cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges) }
      }
      const cand = scanNestedQuotedValueAt(text, start + firstPrefix[0].length, lookaheadTracker ?? tracker)
      if (cand > start) {
        firstEnd = cand
        firstKey = firstPrefix[1]
      }
    }
    if (firstEnd <= start) {
      const quotedFirst = matchQuotedKeyPrefixAt(text, start, false)
      if (quotedFirst !== undefined) {
        const valStart = quotedFirst.valStart
        if (OUTER_META_KEYS.has(quotedFirst.key.toLowerCase())) {
          advanceQuoteTracker(text, tracker, start)
          lookaheadTracker = { pos: tracker.pos, stack: tracker.stack.slice(), unclosedQuotes: new Map(tracker.unclosedQuotes), cookieFailRange: undefined, cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges) }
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
        const rightOnlySpaced = eqIdx !== -1 && eqIdx === unqFirst[1].length && eqIdx + 1 < unqFirst[0].length
        const allowedRightSpaced = !rightOnlySpaced || (!isLikelyBase64Padded(unqFirst[1]) && isValidSpacedParamVal(text, valStart))
        if (
          allowedRightSpaced
          && valCh !== undefined && valCh !== '=' && valCh !== ';' && valCh !== ')' && valCh !== ']' && valCh !== '&' && valCh !== '#'
          && !KEY_VALUE_BREAK.test(valCh) && !startsWithNextHeader(text.slice(valStart, valStart + 48))
        ) {
          const rawEnd = scanUnquotedKeyValueEnd(text, valStart, false)
          const cand = isQuerySep ? Math.min(rawEnd, scanQueryAuthParamValueEnd(text, valStart, isEncodedSep)) : rawEnd
          if (cand > valStart) {
            firstEnd = cand
            firstKey = unqFirst[1]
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
    const pendingMetaPositions = (firstIsMeta || firstRequiresFollowup) ? [start] : []
    while (cursor < text.length) {
      let next = useQuerySpaces ? skipQueryAuthSpaces(text, cursor) : cursor
      if (!useQuerySpaces) while (isHorizontalSpace(text[next])) next += 1
      if (text[next] === ',') {
        const commaStart = next + 1
        if (useQuerySpaces) {
          next = skipQueryAuthSpaces(text, commaStart, true)
          if (/[\r\n]|%0[AaDd]/i.test(text.slice(commaStart, next)) && isAuthListLineStop(text, next)) break
        } else {
          next = skipAuthListSpaces(text, commaStart)
        }
      } else if (useQuerySpaces && text[next] === '%' && hexPairAt(text, next + 1) === '2c') {
        const commaStart = next + 3
        next = skipQueryAuthSpaces(text, commaStart, true)
        if (/[\r\n]|%0[AaDd]/i.test(text.slice(commaStart, next)) && isAuthListLineStop(text, next)) break
      } else if (useQuerySpaces) {
        const encBreak = skipEncodedAuthBreak(text, cursor)
        if (encBreak <= cursor) break
        next = encBreak
      } else if (text[next] === '\r' || text[next] === '\n') {
        const folded = skipAuthListSpaces(text, next)
        if (folded === next) break
        if (text[folded] === ',') {
          next = skipAuthListSpaces(text, folded + 1)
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
        if (lookaheadTracker === undefined && OUTER_META_KEYS.has(quotedPrefix[1].toLowerCase())) {
          advanceQuoteTracker(text, tracker, cursor)
          lookaheadTracker = { pos: tracker.pos, stack: tracker.stack.slice(), unclosedQuotes: new Map(tracker.unclosedQuotes), cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges) }
        }
        const candidateEnd = scanNestedQuotedValueAt(text, next + quotedPrefix[0].length, lookaheadTracker ?? activeTracker)
        if (candidateEnd > next) {
          nextEnd = candidateEnd
          paramKey = quotedPrefix[1]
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
              paramKey = unqPrefix[1]
            }
          }
        }
      }
      if (nextEnd <= next) break
      if (OUTER_META_KEYS.has(paramKey.toLowerCase())) {
        if (lookaheadTracker === undefined) {
          advanceQuoteTracker(text, tracker, cursor)
          lookaheadTracker = { pos: tracker.pos, stack: tracker.stack.slice(), unclosedQuotes: new Map(tracker.unclosedQuotes), cookiePartialFailRanges: new Map(tracker.cookiePartialFailRanges) }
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
      const authEnd = scanAuthParamListEnd(text, start)
      if (authEnd > cursor) {
        end = authEnd
        cursor = authEnd
        metaBearerResume = -1
      }
    } else if (AUTH_QUERY_PREFIX_RE.test(leftSlice)) {
      const authEnd = scanQueryAuthParamListEnd(text, start, isEncodedParam || isEncodedSep)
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
const extendTrailingGluedAssignment = (text, valBodyStart, tokenEnd, tracker, isAuthHeader = false) => {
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
    && OUTER_META_KEYS.has(tailMeta[2].toLowerCase())
    && !(tailMeta[1] === '-' && tailMeta.index > 0 && /[A-Za-z0-9_]/.test(keyChunk[tailMeta.index - 1]))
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
      && isSensitiveCredentialKey(gluedKeyMatch[1], 'keyValue')
      && !KEY_VALUE_BREAK.test(text[qPos])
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
const isBenignAfterMaskedGap = (gap) => {
  if (gap === '') return true
  let pos = 0
  while (pos < gap.length) {
    while (isHorizontalSpace(gap[pos])) pos += 1
    if (pos >= gap.length) return true
    if (!/[;|:!@,/]/.test(gap[pos])) return false
    pos += 1
    while (isHorizontalSpace(gap[pos])) pos += 1
    if (pos >= gap.length) return true
    const kv = /^([A-Za-z][A-Za-z0-9_-]{0,40})=[A-Za-z0-9._~+-]{0,40}/.exec(gap.slice(pos, pos + 96))
    if (kv === null || !OUTER_META_KEYS.has(kv[1].toLowerCase())) return false
    pos += kv[0].length
  }
  return true
}
const redactKeyValueCredentials = (text, keySpans) => {
  const protectedSpans = text.includes('[') ? placeholderSpans(text, { includeFileUri: false }) : []
  const tracker = createQuoteTracker()
  KEY_VALUE_CANDIDATE_RE.lastIndex = 0
  let out = ''
  let copied = 0
  let match
  while ((match = KEY_VALUE_CANDIDATE_RE.exec(text)) !== null) {
    let keyStart
    let rawKey
    let openQuote
    if (match[3] !== undefined) {
      const closingBs = match[5].length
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
      rawKey = match[4]
      openQuote = match[6] ?? ''
    } else {
      keyStart = match.index
      rawKey = match[1]
      openQuote = match[2] ?? ''
    }
    if (
      !isSensitiveCredentialKey(rawKey, 'keyValue')
      || (keySpans.length > 0 && containingSpan(keySpans, keyStart) !== undefined)
      || (protectedSpans.length > 0 && containingSpan(protectedSpans, keyStart) !== undefined)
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
    let foldedAuthLine = false
    if (openQuote === '' && (text[valueStart] === '\r' || text[valueStart] === '\n')) {
      let foldedStart = valueStart
      while (foldedStart < text.length && (text[foldedStart] === '\r' || text[foldedStart] === '\n')) foldedStart += 1
      const indentStart = foldedStart
      while (isHorizontalSpace(text[foldedStart])) foldedStart += 1
      const hasIndent = foldedStart > indentStart
      const canFoldLine = foldedStart < text.length && (
        !isNonContinuationLineStart(text, foldedStart)
        || (isAuthHeader && !isAuthListLineStop(text, foldedStart) && scanAuthParamListEnd(text, foldedStart, false, tracker) > foldedStart)
      )
      if (canFoldLine) {
        const foldWord = /^([A-Za-z][A-Za-z0-9._-]{1,31})(?=[\s"'=:]|$)/.exec(text.slice(foldedStart, foldedStart + 36))
        const foldLower = foldWord !== null ? foldWord[1].toLowerCase() : ''
        const foldedSlice = text.slice(foldedStart, foldedStart + 64)
        const isFoldedQuote = readQuoteDelimiter(text, foldedStart) !== ''
        const isFoldedProse = !isFoldedQuote && (UNCLOSED_LOWERCASE_PROSE_RE.test(foldedSlice) || SENTENCE_PROSE_RE.test(foldedSlice))
        if (
          (isAuthHeader && (hasIndent || isFoldedQuote || (foldWord !== null && KNOWN_AUTH_SCHEMES.has(foldLower)) || !isFoldedProse))
          || (!isAuthHeader && (isFoldedQuote || (foldWord !== null && (foldLower === 'bearer' || foldLower === 'basic')) || !isFoldedProse))
        ) {
          valueStart = foldedStart
          foldedAuthLine = isAuthHeader
        }
      }
    }
    if (openQuote === '') {
      const detectedQuote = readQuoteDelimiter(text, valueStart)
      if (detectedQuote !== '') {
        openQuote = detectedQuote
        valueStart += detectedQuote.length
      }
    }
    if (openQuote === '' && startsWithNextHeader(text.slice(valueStart, valueStart + 48))) {
      KEY_VALUE_CANDIDATE_RE.lastIndex = valueStart
      continue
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
        if (trailingMatch !== null && isSensitiveCredentialKey(trailingMatch[2], 'keyValue')) {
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
          const schemeLower = schemeMatch[1].toLowerCase()
          if (schemeLower === 'bearer' || schemeLower === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(schemeLower))) {
            authSchemePrefix = schemeMatch[0]
          }
        }
      }
    } else if (!partial) {
      const firstWordRaw = text.slice(valueStart, valueEnd)
      const firstWord = firstWordRaw.toLowerCase()
      const hasSpaceAfter = isHorizontalSpace(text[valueEnd])
      const hasFoldAfter = isAuthHeader && (text[valueEnd] === '\r' || text[valueEnd] === '\n')
      if ((hasSpaceAfter || hasFoldAfter) && firstWord !== '[hidden]') {
        let afterSpace = valueEnd
        while (isHorizontalSpace(text[afterSpace])) afterSpace += 1
        let crossedNewline = false
        if (isAuthHeader && (text[afterSpace] === '\r' || text[afterSpace] === '\n')) {
          const lineBreakStart = afterSpace
          while (afterSpace < text.length && (text[afterSpace] === '\r' || text[afterSpace] === '\n' || isHorizontalSpace(text[afterSpace]))) {
            afterSpace += 1
          }
          if (
            isNonContinuationLineStart(text, afterSpace)
            && (isAuthListLineStop(text, afterSpace) || scanAuthParamListEnd(text, afterSpace, false, tracker) <= afterSpace)
          ) {
            afterSpace = lineBreakStart
          } else {
            crossedNewline = true
          }
        }
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            let nextEnd
            if (isAuthHeader) {
              if (text.startsWith('[hidden]', afterSpace)) {
                advanceQuoteTracker(text, tracker, afterSpace + 8)
                trackerPosBefore = tracker.pos
                trackerStackBefore = tracker.stack.slice()
              }
              const payload = scanAuthPayloadEnd(text, afterSpace, tracker, !crossedNewline)
              nextEnd = payload.end
              maskedParamCount = payload.maskedParamCount
            } else {
              const afterQuote = readQuoteDelimiter(text, afterSpace)
              if (afterQuote !== '') {
                const innerStart = afterSpace + afterQuote.length
                if (afterQuote.length === 1 && (innerStart >= text.length || /[,})\];]/.test(text[innerStart]))) {
                  nextEnd = afterSpace
                } else if (afterQuote.length === 1 && isHorizontalSpace(text[innerStart]) && isEnclosingQuoteAt(text, afterSpace, afterQuote, tracker)) {
                  const nestedEnd = scanNestedQuotedValueAt(text, afterSpace, tracker, false, true)
                  nextEnd = nestedEnd > afterSpace ? nestedEnd : afterSpace
                } else {
                  const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote, undefined, true)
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
            const allowFoldedScheme = !crossedNewline
              || readQuoteDelimiter(text, afterSpace) !== ''
              || scanAuthParamListEnd(text, afterSpace, false, tracker) > afterSpace
              || (!UNCLOSED_LOWERCASE_PROSE_RE.test(afterSlice) && !SENTENCE_PROSE_RE.test(afterSlice))
            if (allowFoldedScheme) {
              const payload = scanAuthPayloadEnd(text, afterSpace, tracker, !crossedNewline)
              if (payload.end > afterSpace) {
                valueEnd = payload.end
                maskedParamCount = payload.maskedParamCount
              }
            }
          } else if (!crossedNewline && COLON_PREFIX_TOKEN_RE.test(firstWordRaw) && text[afterSpace] !== '(') {
            const afterQuote = readQuoteDelimiter(text, afterSpace)
            let nextEnd
            if (afterQuote !== '') {
              const innerStart = afterSpace + afterQuote.length
              if (afterQuote.length === 1 && (innerStart >= text.length || /[,})\];]/.test(text[innerStart]))) {
                nextEnd = afterSpace
              } else if (afterQuote.length === 1 && isHorizontalSpace(text[innerStart]) && isEnclosingQuoteAt(text, afterSpace, afterQuote, tracker)) {
                const nestedEnd = scanNestedQuotedValueAt(text, afterSpace, tracker, false, true)
                nextEnd = nestedEnd > afterSpace ? nestedEnd : afterSpace
              } else {
                const quotedEnd = scanQuotedEnd(text, innerStart, afterQuote, undefined, true)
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
        const authListEnd = scanAuthParamListEnd(text, valueStart, !foldedAuthLine, tracker)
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
          while (isHorizontalSpace(text[semi]) || text[semi] === '\r' || text[semi] === '\n') semi += 1
          const strayQ = readQuoteDelimiter(text, semi)
          if (strayQ !== '' && !(cookieOuterStack !== undefined && stackEnclosesQuote(cookieOuterStack, strayQ))) {
            let afterStray = semi + strayQ.length
            while (isHorizontalSpace(text[afterStray])) afterStray += 1
            if (text[afterStray] === ';') semi = afterStray
          }
          if (text[semi] !== ';') break
          const next = skipCookieSpaces(text, semi + 1)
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
        && !/[A-Za-z0-9_?&#\-\\()[\]'"\s]/.test(text[valueEnd])
        && startsWithSensitiveKeyAssignment(text, valueEnd + 1)
      const tailStr = valueEnd > maskedStart + 8 && readQuoteDelimiter(text, valueEnd) !== ''
        ? text.slice(maskedStart + 8, valueEnd)
        : ''
      const tailBeforeQuote = tailStr !== ''
        ? /([^A-Za-z0-9_])([A-Za-z][A-Za-z0-9_-]{1,40})[ \t\u00A0]*[:=]$/.exec(tailStr)
        : null
      const hasSensitiveTailQuote = tailBeforeQuote !== null && isSensitiveCredentialKey(tailBeforeQuote[2], 'keyValue')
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

const redactBearerBasicTokens = (text, pattern) => {
  pattern.lastIndex = 0
  let tracker
  let out = ''
  let copied = 0
  let match
  while ((match = pattern.exec(text)) !== null) {
    const scheme = match[1]
    const sep = match[2]
    const tokenStart = match.index + scheme.length + sep.length
    let matchEnd = match.index + match[0].length
    const slice = text.slice(tokenStart, tokenStart + 48)
    if (startsWithNextEncodedHeader(slice)) {
      pattern.lastIndex = tokenStart
      continue
    }
    if (!sep.includes('+') && !/%20/i.test(sep)) {
      if (/^(?:bearer|basic)(?:[ \t\u00A0]|%20|\+)/i.test(slice)) {
        pattern.lastIndex = tokenStart
        continue
      }
      if (/^[A-Z][a-z]+(?:-[A-Z][a-z]+)+:[ \t\u00A0]/.test(slice)) {
        pattern.lastIndex = tokenStart
        continue
      }
      const keyMatch = /^([A-Za-z][A-Za-z0-9_-]{1,40})([ \t\u00A0]*)([:=])/.exec(slice)
      if (keyMatch !== null) {
        const keyLower = keyMatch[1].toLowerCase()
        const hasSpaceBeforeOp = keyMatch[2].length > 0
        const op = keyMatch[3]
        const afterOp = slice[keyMatch[0].length]
        let valPos = tokenStart + keyMatch[0].length
        while (valPos < text.length && isHorizontalSpace(text[valPos])) valPos += 1
        const rightSpaced = !hasSpaceBeforeOp && isHorizontalSpace(afterOp)
        const isQuotedMeta = OUTER_META_KEYS.has(keyLower) && (afterOp === '"' || afterOp === "'" || afterOp === '\\')
        const isSensitiveKey = isSensitiveCredentialKey(keyMatch[1], 'keyValue')
          && (op === ':' || (op === '=' && (hasSpaceBeforeOp || isHorizontalSpace(afterOp))))
        const isSpacedAuthParam = op === '=' && afterOp !== '=' && (
          hasSpaceBeforeOp
          || (rightSpaced && !isLikelyBase64Padded(keyMatch[1]) && isValidSpacedParamVal(text, valPos))
        )
        if (
          isQuotedMeta || isSensitiveKey
          || (isSpacedAuthParam && (OUTER_META_KEYS.has(keyLower) || AUTH_HEADER_PREFIX_RE.test(text.slice(Math.max(0, match.index - 40), match.index))))
        ) {
          pattern.lastIndex = tokenStart
          continue
        }
        if (isSpacedAuthParam) {
          const paramEnd = scanAuthParamListEnd(text, tokenStart)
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
      && !KEY_VALUE_BREAK.test(text[matchEnd + 1])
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
        tracker ??= createQuoteTracker()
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

export function cleanText(text, { redact = value => value, home = homedir(), maxLength = TEXT_MAX, paths = [], replacements = [], strictNames = false, redactPaths = true } = {}) {
  let out = redactSecretsForLog(redact(String(text ?? '')))
  out = out.replace(URL_USERINFO, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  out = redactBearerNestedAssignments(out)
  for (const [pattern, replacement] of CREDENTIALS) {
    out = replacement === '$1$2[hidden]'
      ? redactBearerBasicTokens(out, pattern)
      : out.replace(pattern, replacement)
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
