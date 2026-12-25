// Pure secret-redaction helpers shared between the live host (secrets.js) and
// offline CLI tools (ds-bot-cli.mjs) without pulling in DSH runtime dependencies.
import { SECRET_FILE_ENV_PREFIX } from './constants.js'

const ENV_PREFIX = 'DSH_SECRET_'
const MIN_VALUE = 4
const WHOLE_VALUE = 8

const envName = name => `${ENV_PREFIX}${name}`
const envFileName = name => `${SECRET_FILE_ENV_PREFIX}${name}`

// encodeURIComponent leaves ' as is, but new URL() turns it into %27 in a query, so the
// URL sent out would hold a form the redactor does not know. Encoding these characters
// too keeps the sent URL equal to the text the redactor looks for.
export const encodeUrlComponent = value => encodeURIComponent(value).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase())

const WORD_CHAR = /^[\p{L}\p{N}]$/u
const prevCodePoint = (text, index) => {
  if (index <= 0) return ''
  const code = text.codePointAt(index - 1)
  if (code >= 0xDC00 && code <= 0xDFFF && index >= 2) {
    const pair = text.codePointAt(index - 2)
    if (pair >= 0x10000) return String.fromCodePoint(pair)
  }
  return String.fromCodePoint(code)
}
const nextCodePoint = (text, index) => (index >= text.length ? '' : String.fromCodePoint(text.codePointAt(index)))
const isWordChar = char => char !== '' && WORD_CHAR.test(char)

const findNextMatch = (text, [needle, , short], from) => {
  let at = from
  while (at <= text.length - needle.length) {
    const pos = text.indexOf(needle, at)
    if (pos === -1) return -1
    const before = prevCodePoint(text, pos)
    const after = nextCodePoint(text, pos + needle.length)
    if (!short || (!isWordChar(before) && !isWordChar(after) && (short !== 'name' || (before !== '_' && after !== '_')))) {
      return pos
    }
    at = pos + 1
  }
  return -1
}

// One function that replaces every known value in a string, longest first so a value
// that contains another is replaced whole. JSON-escaped, URL-encoded, CRLF/LF, and
// space-folded multiline forms are covered too. Pure literal scanning avoids V8's
// 32 KiB RegExp atom limit and keeps secret text out of SyntaxError messages.
export function redactor(entries, { anonymous = false, metadata = [] } = {}) {
  const pairs = []
  const minLength = anonymous ? 1 : MIN_VALUE
  const add = (seen, variant, label, short, priority) => {
    if (variant.length < minLength || seen.has(variant)) return
    seen.add(variant)
    pairs.push([variant, label, !anonymous && short, priority])
  }
  const addEncoded = (seen, raw, label, short, priority) => {
    add(seen, raw, label, short, priority)
    const escaped = JSON.stringify(raw).slice(1, -1)
    if (escaped !== raw) add(seen, escaped, label, short, priority)
    // encodeURIComponent throws on a lone surrogate; such a value cannot sit in a URL anyway.
    const encoded = raw.isWellFormed() ? encodeUrlComponent(raw) : raw
    if (encoded !== raw && encoded !== escaped) add(seen, encoded, label, short, priority)
  }
  for (const { name, value } of entries) {
    if (typeof value !== 'string' || value.length < minLength) continue
    const label = anonymous ? '[secret]' : `[secret:${name}]`
    const multiline = /[\r\n]/.test(value)
    const lf = multiline ? value.replace(/\r\n?/g, '\n') : value
    const short = lf.length < WHOLE_VALUE
    const seen = new Set()
    addEncoded(seen, value, label, short, 0)
    const withoutTrailingNewlines = lf.replace(/\n+$/, '')
    if (withoutTrailingNewlines !== lf && withoutTrailingNewlines.length >= MIN_VALUE) {
      addEncoded(seen, withoutTrailingNewlines, label, withoutTrailingNewlines.length < WHOLE_VALUE, 0)
    }
    const trimmed = lf.trim()
    if (trimmed !== lf && trimmed.length >= MIN_VALUE) {
      addEncoded(seen, trimmed, label, trimmed.length < WHOLE_VALUE, 0)
    }
    if (multiline) {
      const crlf = lf.replace(/\n/g, '\r\n')
      addEncoded(seen, lf, label, short, 0)
      addEncoded(seen, crlf, label, short, 0)
      if (withoutTrailingNewlines !== lf && withoutTrailingNewlines.includes('\n') && withoutTrailingNewlines.length >= MIN_VALUE) {
        addEncoded(seen, withoutTrailingNewlines.replace(/\n/g, '\r\n'), label, withoutTrailingNewlines.length < WHOLE_VALUE, 0)
      }
      const spaced = lf.replace(/\n/g, ' ')
      if (spaced.length >= WHOLE_VALUE) addEncoded(seen, spaced, label, false, 1)
      const collapsed = lf.replace(/\s+/g, ' ').trim()
      if (collapsed.length >= WHOLE_VALUE) addEncoded(seen, collapsed, label, false, 1)
    }
  }
  for (const { name, purpose } of metadata) {
    if (name) {
      for (const token of [name, envName(name), envFileName(name)]) {
        pairs.push([token, '[secret]', 'name', 0])
      }
    }
    if (purpose) addEncoded(new Set(), purpose, '[secret]', false, 0)
  }
  pairs.sort((a, b) => b[0].length - a[0].length || a[3] - b[3])
  if (pairs.length === 0) return Object.assign(text => text, { pendingAt: text => text.length })
  const seenNeedles = new Set()
  const unique = []
  const byFirstChar = new Map()
  let minNeedleLen = Infinity
  let maxNeedleLen = 0
  for (const [needle, label, short] of pairs) {
    if (seenNeedles.has(needle)) continue
    seenNeedles.add(needle)
    const entry = [needle, label, short]
    unique.push(entry)
    const len = needle.length
    if (len < minNeedleLen) minNeedleLen = len
    if (len > maxNeedleLen) maxNeedleLen = len
    const code = needle.charCodeAt(0)
    let bucket = byFirstChar.get(code)
    if (bucket === undefined) {
      bucket = []
      byFirstChar.set(code, bucket)
    }
    bucket.push(needle)
  }
  const mask = (text) => {
    if (typeof text !== 'string') return text
    const textLen = text.length
    if (textLen < minNeedleLen) return text
    const hits = []
    for (let i = 0; i < unique.length; i += 1) {
      const entry = unique[i]
      if (entry[0].length <= textLen && text.includes(entry[0])) hits.push(entry)
    }
    if (hits.length === 0) return text
    const positions = hits.map(entry => findNextMatch(text, entry, 0))
    let out = ''
    let cursor = 0
    while (true) {
      let bestIndex = -1
      let bestPos = Infinity
      for (let i = 0; i < hits.length; i += 1) {
        const pos = positions[i]
        if (pos !== -1 && pos < bestPos) {
          bestPos = pos
          bestIndex = i
        }
      }
      if (bestIndex === -1) break
      const [needle, label] = hits[bestIndex]
      out += text.slice(cursor, bestPos) + label
      cursor = bestPos + needle.length
      for (let i = 0; i < hits.length; i += 1) {
        if (positions[i] !== -1 && positions[i] < cursor) {
          positions[i] = findNextMatch(text, hits[i], cursor)
        }
      }
    }
    return cursor === 0 ? text : out + text.slice(cursor)
  }
  const suffixMatchesPrefix = (needle, text, start, rem) => {
    for (let k = 1; k < rem; k += 1) {
      if (needle.charCodeAt(k) !== text.charCodeAt(start + k)) return false
    }
    return true
  }
  mask.pendingAt = text => {
    const textLen = text.length
    let hold = textLen
    const start = Math.max(0, textLen - maxNeedleLen)
    outer: for (let i = start; i < textLen; i += 1) {
      const bucket = byFirstChar.get(text.charCodeAt(i))
      if (bucket === undefined) continue
      const rem = textLen - i
      for (let b = 0; b < bucket.length; b += 1) {
        const needle = bucket[b]
        if (needle.length >= rem && suffixMatchesPrefix(needle, text, i, rem)) {
          hold = i
          break outer
        }
      }
    }
    if (hold === textLen) return hold
    while (hold > 0) {
      const scanStart = Math.max(0, hold - maxNeedleLen + 1)
      let nextHold = hold
      overlap: for (let i = scanStart; i < hold; i += 1) {
        const bucket = byFirstChar.get(text.charCodeAt(i))
        if (bucket === undefined) continue
        const minSpan = hold - i
        for (let b = 0; b < bucket.length; b += 1) {
          const needle = bucket[b]
          if (needle.length > minSpan && text.startsWith(needle, i)) {
            nextHold = i
            break overlap
          }
        }
      }
      if (nextHold === hold) break
      hold = nextHold
    }
    return hold
  }
  return mask
}

// Returns the same reference when nothing changed, so callers can tell cheaply.
export function redactDeep(value, redact) {
  if (typeof value === 'string') return redact(value)
  if (Array.isArray(value)) {
    let next = null
    for (let i = 0; i < value.length; i += 1) {
      if (!(i in value)) continue
      const item = value[i]
      const replaced = redactDeep(item, redact)
      if (next !== null) {
        next[i] = replaced
      } else if (replaced !== item) {
        next = []
        next.length = value.length
        for (let j = 0; j < i; j += 1) {
          if (j in value) next[j] = value[j]
        }
        next[i] = replaced
      }
    }
    return next ?? value
  }
  if (value !== null && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype) {
    let next = null
    for (const key in value) {
      if (!Object.hasOwn(value, key)) continue
      const item = value[key]
      const replaced = redactDeep(item, redact)
      if (next !== null) {
        Object.defineProperty(next, key, { value: replaced, enumerable: true, configurable: true, writable: true })
      } else if (replaced !== item) {
        next = {}
        for (const prev in value) {
          if (prev === key) break
          if (Object.hasOwn(value, prev)) Object.defineProperty(next, prev, { value: value[prev], enumerable: true, configurable: true, writable: true })
        }
        Object.defineProperty(next, key, { value: replaced, enumerable: true, configurable: true, writable: true })
      }
    }
    return next ?? value
  }
  return value
}
