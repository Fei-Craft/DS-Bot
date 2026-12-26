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
  [/\b(Bearer|Basic)((?:[ \t\u00A0]|%20)+)(?!\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4,}/gi, '$1$2[hidden]'],
  [/\b(Bearer|Basic)(\++)(?!\[hidden\])(?=(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~+/=*-]){4})(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~/=*-])+(?:\++(?![A-Za-z][A-Za-z0-9_.-]{0,40}(?:[:=](?:["'][^"'\s,;:})\]&#]|%2[27]|[A-Za-z0-9_])|:(?:[ \t]|%20|\+))|%(?:22|27)|\[hidden\])(?:%(?!20|0[9AaDd])[0-9A-Fa-f]{2}|[A-Za-z0-9._~/=*-])+)*/gi, '$1$2[hidden]'],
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
const KEY_VALUE_CANDIDATE_RE = /(?:(?<![A-Za-z0-9_?&#])(?<![A-Za-z0-9_]-)|(?<=%(?:20|09|0[AaDd]|3[FfBbAa]|2[63Cc27])-?))((?:\\{0,3}["'])?)([A-Za-z][A-Za-z0-9_-]{1,40})\1[ \t\u00A0]*[:=][ \t\u00A0]*((?:\\{0,3}["'])?)/g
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
const ALREADY_REDACTED_VALUE_RE = /^(?:\[hidden\]|(?:Bearer|Basic)(?:[ \t\u00A0]|%20|\+)+\[hidden\])$/i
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
const createQuoteTracker = () => ({ cursor: 0, stack: [] })
const closesQuoteDepth = (bs, bsLen) => {
  if (bsLen === 0) return bs % 2 === 0
  if (bsLen === 1) return bs % 4 === 1
  if (bsLen === 2) return bs >= 2 && bs % 2 === 0 && bs % 8 !== 6
  return bs % 8 === 3
}
const openingQuoteDepth = (bs) => {
  if (bs === 0) return 0
  if (bs === 2) return 2
  if (bs % 2 === 0) return 0
  if (bs % 4 === 1) return 1
  if (bs % 8 === 3) return 3
  return -1
}
const isLikelyApostrophe = (text, tokenStart, quoteIdx, bs) => {
  if (tokenStart === 0) return false
  const prev = text[tokenStart - 1]
  if (!/[A-Za-z0-9]/.test(prev)) return false
  // Allow 1- and 2-letter Python string literal prefixes (`b'...'`, `r'...'`, `u'...'`, `f'...'`,
  // `rb'...'`, `br'...'`, `rf'...'`, `fr'...'`) at a word boundary, excluding English contractions
  // and possessives like `b's`, `r's`, `f's`, `u're`, `u've`, `u'll`, `u'd`.
  if (
    bs === 0
    && quoteIdx + 1 < text.length
    && !/\s/.test(text[quoteIdx + 1])
    && !CONTRACTION_SUFFIX_RE.test(text.slice(quoteIdx + 1, quoteIdx + 5))
  ) {
    if (/[rbfuRBFU]/.test(prev) && (tokenStart === 1 || !/[A-Za-z0-9_]/.test(text[tokenStart - 2]))) {
      return false
    }
    if (
      tokenStart >= 2
      && PYTHON_STR_PREFIX_2_RE.test(text.slice(tokenStart - 2, tokenStart))
      && (tokenStart === 2 || !/[A-Za-z0-9_]/.test(text[tokenStart - 3]))
    ) {
      return false
    }
  }
  return true
}
const applyQuoteToken = (stack, text, tokenStart, quoteIdx, bs, quoteChar) => {
  for (let idx = stack.length - 1; idx >= 0; idx -= 1) {
    const frame = stack[idx]
    if (frame.quote === quoteChar && closesQuoteDepth(bs, frame.bsLen)) {
      stack.length = idx
      return
    }
  }
  if (quoteChar === "'" && isLikelyApostrophe(text, tokenStart, quoteIdx, bs)) return
  const bsLen = openingQuoteDepth(bs)
  if (bsLen !== -1) stack.push({ quote: quoteChar, bsLen })
}
const advanceQuoteTracker = (tracker, text, target) => {
  let i = tracker.cursor
  const limit = Math.min(target, text.length)
  const stack = tracker.stack
  while (i < limit) {
    const ch = text[i]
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
        applyQuoteToken(stack, text, i, quoteIdx, bs, text[quoteIdx])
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
const enclosingDelimiterBackslashes = (text, pos, bs, quoteChar, tracker, advanceTo = pos) => {
  if (tracker !== undefined) {
    let local
    if (tracker.cursor <= pos) {
      const safeAdvance = Math.min(advanceTo, pos)
      if (tracker.cursor < safeAdvance) advanceQuoteTracker(tracker, text, safeAdvance)
      local = { cursor: tracker.cursor, stack: tracker.stack.slice() }
    } else {
      local = createQuoteTracker()
    }
    advanceQuoteTracker(local, text, pos)
    for (let idx = local.stack.length - 1; idx >= 0; idx -= 1) {
      const frame = local.stack[idx]
      if (frame.quote === quoteChar && closesQuoteDepth(bs, frame.bsLen)) {
        return frame.bsLen
      }
    }
  }
  if (bs % 2 === 0) return 0
  if (bs % 8 === 3) return 3
  return 1
}
const isEnclosingQuoteAt = (text, quotePos, openQuote, tracker, advanceTo = quotePos) => {
  let local
  if (tracker !== undefined && tracker.cursor <= quotePos) {
    const safeAdvance = Math.min(advanceTo, quotePos)
    if (tracker.cursor < safeAdvance) advanceQuoteTracker(tracker, text, safeAdvance)
    local = { cursor: tracker.cursor, stack: tracker.stack.slice() }
  } else {
    local = createQuoteTracker()
  }
  advanceQuoteTracker(local, text, quotePos)
  const bsLen = openQuote.length - 1
  const quoteChar = openQuote[bsLen]
  for (let idx = local.stack.length - 1; idx >= 0; idx -= 1) {
    const frame = local.stack[idx]
    if (frame.quote === quoteChar && closesQuoteDepth(bsLen, frame.bsLen)) return true
  }
  return false
}
const isEncodedClosingFollow = (text, pos) => {
  if (pos >= text.length) return true
  if (CLOSING_QUOTE_FOLLOW_RE.test(text[pos])) return true
  if (text[pos] === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_CLOSING_HEX.has(hex)) return true
  }
  return false
}
const isEncodedQueryClosingFollow = (text, pos) => {
  if (pos >= text.length) return true
  const ch = text[pos]
  if (/[\s,;:})\]&#]/.test(ch)) return true
  if (ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_QUERY_CLOSING_HEX.has(hex)) return true
  }
  return false
}
const encodedOpensNextToken = (text, pos) => {
  if (pos >= text.length) return false
  const ch = text[pos]
  if (/[\s,;:})\]"'\\&#]/.test(ch)) return false
  if (ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_NON_NEXT_HEX.has(hex)) return false
  }
  return true
}
const decodePercentGap = (raw) => {
  if (!raw.includes('%')) return raw
  try {
    return decodeURIComponent(raw)
  } catch {
    return raw.replace(/%(?:20|09|0[AaDd]|2[Cc]|3[BbAaDdEe]|7[BbDd]|5[BbDd]|2[8927])/gi, m => decodeURIComponent(m))
  }
}
const scanQueryValueEnd = (text, valueStart, tracker, advanceTo = valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  let queryTracker
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
    if (valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, 'raw')
        if (quotedEnd !== undefined) {
          const inner = text.slice(innerStart, quotedEnd.valueEnd)
          let enclosingOpen
          const getEnclosingOpen = () => {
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
          let enclosingOpen
          const getEnclosingOpen = () => {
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
          if (fallbackStart !== -1 && !QUERY_VALUE_BREAK.test(text[fallbackStart])) {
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
const scanEncodedQueryValueEnd = (text, valueStart, tracker, advanceTo = valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  let queryTracker
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
    if (valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        const quotedEnd = scanQuotedEnd(text, innerStart, openQuote, 'encoded')
        if (quotedEnd !== undefined) {
          const inner = text.slice(innerStart, quotedEnd.valueEnd)
          let enclosingOpen
          const getEnclosingOpen = () => {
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
          let enclosingOpen
          const getEnclosingOpen = () => {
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
          if (fallbackStart !== -1 && !QUERY_VALUE_BREAK.test(text[fallbackStart])) {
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
const readQuoteDelimiter = (text, pos) => {
  let bs = 0
  while (bs < 3 && text[pos + bs] === '\\') bs += 1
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
const isAfterClosedString = (text, pos, queryDelim) => {
  if (pos >= text.length) return true
  const ch = text[pos]
  if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '"' || ch === "'" || ch === '\\') return true
  if (queryDelim === 'encoded' && ch === '%') {
    const hex = hexPairAt(text, pos + 1)
    if (hex !== undefined && ENCODED_CLOSING_HEX.has(hex)) return true
  }
  return false
}
const startsWithQuotedKey = (text, pos, openQuote, allowEquals = true) => {
  let i = pos
  const limit = Math.min(text.length, pos + 64)
  let hasWordChar = false
  while (i < limit) {
    const ch = text[i]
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
const isKnownOuterFieldKey = key => isSensitiveCredentialKey(key, 'keyValue') || UNQUOTED_NON_AUTH_KEYS.has(normalizeSensitiveKey(key))
const isValidOuterGapInner = (inner, enclosingOpen, startsKey) => {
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
const q2OpensFollowingString = (text, inner, q2Close, openQuote, getEnclosingOpen, queryDelim) => {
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
  const nextCh = text[q2Close]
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
const isClosedOuterQuoteGap = (text, inner, q2Close, openQuote, getEnclosingOpen, queryDelim) => {
  if (inner.length === 0) return 'value'
  const startsClosing = CLOSING_QUOTE_FOLLOW_RE.test(inner[0])
  const lastCh = inner[inner.length - 1]
  const endsOpening = OPENING_QUOTE_PRECEDE_RE.test(lastCh)
    || (openQuote === "'" && PYTHON_OPEN_PRECEDE_RE.test(inner))
  const trailingMatch = TRAILING_ASSIGNMENT_IN_GAP_RE.exec(inner)
  const hasTrailingAssignment = trailingMatch !== null
  if (!(startsClosing && endsOpening) && !hasTrailingAssignment) return 'value'
  const q2 = q2OpensFollowingString(text, inner, q2Close, openQuote, getEnclosingOpen, queryDelim)
  if (hasTrailingAssignment && !q2.startsKey && (q2.opensString || (q2.opensToken && getEnclosingOpen()))) {
    const trailingKey = trailingMatch[1]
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
const isAfterEncodedClosedString = (text, pos, encoded) => {
  if (pos >= text.length) return true
  const ch = text[pos]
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
const startsWithEncodedQuotedKey = (text, pos, quoteHex) => {
  let i = pos
  const limit = Math.min(text.length, pos + 64)
  let hasWordChar = false
  while (i < limit) {
    const ch = text[i]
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
const isEncodedClosedOuterQuoteGap = (text, inner, q2Close, quoteHex, encoded) => {
  if (inner.length === 0) return 'value'
  const startsClosing = CLOSING_QUOTE_FOLLOW_RE.test(inner[0])
  const lastCh = inner[inner.length - 1]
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
    const knownOuterKey = isKnownOuterFieldKey(trailingMatch[1])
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
const unclosedQuotedFallbackStart = (text, innerStart, getEnclosingOpen, encoded = false) => {
  if (innerStart >= text.length) return -1
  const first = text[innerStart]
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
    if (afterPunct >= text.length || CLOSING_QUOTE_FOLLOW_RE.test(text[afterPunct])) return -1
    return innerStart
  }
  if (first === ',' || first === ':') {
    const afterSep = innerStart + 1
    if (afterSep >= text.length || CLOSING_QUOTE_FOLLOW_RE.test(text[afterSep])) return -1
    if (text[afterSep] === '&' || text[afterSep] === '#' || text[afterSep] === '"' || text[afterSep] === "'") return -1
    if (first === ',' && JSON_LITERAL_PREFIX_RE.test(text.slice(afterSep, afterSep + 32))) return -1
    if (OUTER_FIELD_START_RE.test(text.slice(afterSep, afterSep + 64))) return -1
    return afterSep
  }
  let tokStart = innerStart
  while (isHorizontalSpace(text[tokStart])) tokStart += 1
  if (tokStart >= text.length) return -1
  if (tokStart > innerStart) {
    const ch = text[tokStart]
    if (CLOSING_QUOTE_FOLLOW_RE.test(ch) || ch === '&' || ch === '#' || ch === '"' || ch === "'") return -1
    if (OUTER_FIELD_START_RE.test(text.slice(tokStart, tokStart + 64))) return -1
  }
  return tokStart
}
const hasGluedRawTail = (text, pos, queryDelim) => {
  if (pos >= text.length) return false
  const ch = text[pos]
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
const hasGluedEncodedTail = (text, pos) => {
  if (pos >= text.length) return false
  const ch = text[pos]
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
const extendGluedRawTail = (text, start, openQuote, queryDelim, getEnclosingOpen, tracker, advanceTo, scanTail) => {
  let end = start
  let enclosingOpen
  let tailTracker
  const getTailTracker = () => {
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
        || CLOSING_QUOTE_FOLLOW_RE.test(text[afterQ])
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
const extendGluedEncodedTail = (text, start, quoteHex, scanTail) => {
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
const isAlreadyRedactedQueryValue = (text, valueStart, encoded) => {
  if (!text.startsWith('[hidden]', valueStart)) return false
  const after = valueStart + 8
  if (after >= text.length) return true
  const ch = text[after]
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
const scanQueryAuthParamValueEnd = (text, valueStart, encoded, tracker, advanceTo = valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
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
const scanSingleQueryAuthParam = (text, pos, encoded, getTracker) => {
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
  const hasSpaceAfterEq = valStart > afterEq
  const openQuote = readQuoteDelimiter(text, valStart)
  if (openQuote !== '') {
    const innerStart = valStart + openQuote.length
    if (startsWithQuotedKey(text, innerStart, openQuote, hasSpaceAfterEq)) return -1
    const queryDelim = encoded ? 'encoded' : 'raw'
    let enclosingOpen
    const getEnclosingOpen = () => {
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
  const ch = text[valStart]
  if (ch === '=' || ch === ',' || ch === ';' || ch === ')' || ch === ']' || QUERY_VALUE_BREAK.test(ch)) return -1
  const end = scanQueryAuthParamValueEnd(text, valStart, encoded, getTracker?.(), pos)
  if (end <= valStart || text[end - 1] === ':') return -1
  return end
}
const scanQueryAuthParamListEnd = (text, start, encoded, tracker, advanceTo = start) => {
  let paramTracker
  const getParamTracker = () => {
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
const scanQueryQuotedValueEnd = (text, start, encoded, tracker, advanceTo = start) => {
  const openQuote = readQuoteDelimiter(text, start)
  if (openQuote !== '') {
    const innerStart = start + openQuote.length
    const queryDelim = encoded ? 'encoded' : 'raw'
    let enclosingOpen
    const getEnclosingOpen = () => {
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
const scanQueryAuthPayloadEnd = (text, start, isAuthKey, encoded, tracker, advanceTo = start) => {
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
const scanQueryAuthValueEnd = (text, valueStart, isAuthKey, encoded, tracker) => {
  const quotedEnd = scanQueryQuotedValueEnd(text, valueStart, encoded, tracker, valueStart)
  if (quotedEnd > valueStart) return quotedEnd
  const baseEnd = encoded
    ? scanEncodedQueryValueEnd(text, valueStart, tracker, valueStart)
    : scanQueryValueEnd(text, valueStart, tracker, valueStart)
  let schemeEnd = valueStart
  while (schemeEnd < text.length && schemeEnd - valueStart < 32 && /[A-Za-z0-9._-]/.test(text[schemeEnd])) {
    schemeEnd += 1
  }
  if (schemeEnd > valueStart && /[A-Za-z]/.test(text[valueStart])) {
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
const redactEncodedQueryCredentials = (text) => {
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
          : QUERY_VALUE_BREAK.test(text[valueStart]))
      ) {
        keySpans.push([outPos(keyStart), outPos(eqPos + 1)])
      }
    }
    i = valueEnd
  }
  return { text: copied === 0 ? text : out + text.slice(copied), keySpans }
}
const scanUnquotedKeyValueEnd = (text, valueStart, isCookie, tracker, advanceTo = valueStart) => {
  let valueEnd = valueStart
  let parenDepth = 0
  let bracketDepth = 0
  let cookieTracker
  while (valueEnd < text.length) {
    const ch = text[valueEnd]
    if (isCookie && valueEnd > valueStart && text[valueEnd - 1] === '=') {
      const openQuote = readQuoteDelimiter(text, valueEnd)
      if (openQuote !== '') {
        const innerStart = valueEnd + openQuote.length
        let enclosingOpen
        const getEnclosingOpen = () => {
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
        if (fallbackStart === -1 || KEY_VALUE_BREAK.test(text[fallbackStart])) break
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
const scanNestedQuotedValueEnd = (text, quotePos, openQuote, tracker, advanceTo = quotePos, queryDelim) => {
  const innerStart = quotePos + openQuote.length
  let enclosingOpen
  const getEnclosingOpen = () => {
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
const scanSingleAuthParam = (text, pos, getTracker) => {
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
  const ch = text[valStart]
  if (ch === '=' || KEY_VALUE_BREAK.test(ch) || ch === ';' || ch === ')' || ch === ']') return -1
  const end = scanUnquotedKeyValueEnd(text, valStart, false, getTracker?.(), pos)
  if (end <= valStart || text[end - 1] === ':') return -1
  return end
}
const scanAuthParamListEnd = (text, start, tracker, advanceTo = start) => {
  let paramTracker
  const getParamTracker = () => {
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
const scanAuthPayloadEnd = (text, start, tracker, advanceTo = start) => {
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
const scanKeyValueEnd = (text, valueStart, openQuote, normalizedKey, tracker) => {
  const isCookie = normalizedKey === 'cookie' || normalizedKey === 'setcookie'
  if (openQuote !== '') {
    const quotePos = valueStart - openQuote.length
    let enclosingOpen
    const getEnclosingOpen = () => {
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
const scanNestedQuotedAssignmentEnd = (text, start, tracker, advanceTo = start, queryDelim) => {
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
const scanSingleEncodedQuotedAuthParam = (text, pos, getTracker) => {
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
  const hasRawQuote = readQuoteDelimiter(text, valStart) !== ''
  const hasEncodedQuote = text[valStart] === '%' && (hexPairAt(text, valStart + 1) === '22' || hexPairAt(text, valStart + 1) === '27')
  if (!hasRawQuote && !hasEncodedQuote) return -1
  return scanSingleQueryAuthParam(text, pos, true, getTracker)
}
const scanBearerQuotedAssignmentListEnd = (text, start, querySep, tracker, encoded = false) => {
  const queryDelim = querySep ? (encoded ? 'encoded' : 'raw') : undefined
  let listTracker
  const getListTracker = () => {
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
const redactBearerNestedAssignments = (text) => {
  BEARER_PREFIX_RE.lastIndex = 0
  const tracker = createQuoteTracker()
  let out = ''
  let copied = 0
  for (let match = BEARER_PREFIX_RE.exec(text); match !== null; match = BEARER_PREFIX_RE.exec(text)) {
    const start = match.index + match[0].length
    const leftSlice = text.slice(Math.max(0, match.index - 80), match.index)
    const hasPercentSep = match[0].includes('%')
    const querySep = match[0].includes('+') || hasPercentSep
    let end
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
const redactKeyValueCredentials = (text, keySpans) => {
  const protectedSpans = text.includes('[') ? placeholderSpans(text, { includeFileUri: false }) : []
  const tracker = createQuoteTracker()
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
    if (protectedSpans.length > 0 && containingSpan(protectedSpans, keyStart) !== undefined) continue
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
        const schemeLower = schemeMatch[1].toLowerCase()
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
          let nextEnd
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
        if (
          valueEnd === valueStart + firstWordRaw.length
          && !nextIsHeader
          && (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord)))
        ) {
          KEY_VALUE_CANDIDATE_RE.lastIndex = afterSpace
          continue
        }
      }
      if (authSchemePrefix === '' && hasSpaceAfter && firstWord !== '[hidden]') {
        const isNextHeader = startsWithNextHeader(text.slice(afterSpace, afterSpace + 48))
        if (!isNextHeader) {
          if (firstWord === 'bearer' || firstWord === 'basic' || (isAuthHeader && KNOWN_AUTH_SCHEMES.has(firstWord))) {
            let nextEnd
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
            let nextEnd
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

export function cleanText(text, { redact = value => value, home = homedir(), maxLength = TEXT_MAX, paths = [], replacements = [], strictNames = false, redactPaths = true } = {}) {
  let out = redactSecretsForLog(redact(String(text ?? '')))
  out = out.replace(URL_USERINFO, '$1[hidden]@')
  out = redactEncodedUrlUserinfo(out)
  out = redactBearerNestedAssignments(out)
  for (const [pattern, replacement] of CREDENTIALS) out = out.replace(pattern, replacement)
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
