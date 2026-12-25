// Fail-closed JSON decision extractor and `llm/stream` normalizer for DSH
// `purpose: 'auto-review'` responses.
//
// `@deepseek-ai/dsh-experimental-auto-review` parses the reviewer's final text
// block with bare `JSON.parse`, so harmless Markdown code fences or brief
// surrounding prose fail closed and block routine tool calls (#4529). This
// module intercepts only `purpose === 'auto-review'` streams through DSH's
// public `llm/stream` waterfall and normalizes the final text block to clean
// JSON ONLY when a single unambiguous, protocol-conforming decision object can
// be verified with zero ambiguity. Any malformed, truncated, duplicate-key,
// prototype-polluting, or multi-object output passes through untouched so the
// upstream reviewer remains strictly fail-closed.
import { BlockAssembler } from '@deepseek-ai/dsh-llm'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_ALLOW_KEYS = new Set(['risk', 'decision'])
const ALLOWED_DENY_KEYS = new Set(['risk', 'decision', 'reason'])
const MAX_JSON_DEPTH = 64
const MAX_BUFFERED_TEXT_CHARS = 256 * 1024

const isJsonWhitespace = code => code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d

// Validates that `jsonText` is one syntactically valid JSON object with no
// duplicate keys (including Unicode-escaped aliases) and no prototype-polluting
// keys anywhere in its object tree. Returns the parsed object or `null`.
export function validateStrictJsonObject(jsonText) {
  if (typeof jsonText !== 'string') return null
  const s = jsonText.trim()
  if (s.length < 2 || s[0] !== '{' || s[s.length - 1] !== '}') return null

  let parsed
  try {
    parsed = JSON.parse(s)
  } catch {
    return null
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null

  let pos = 0
  const len = s.length
  const skipWs = () => {
    while (pos < len && isJsonWhitespace(s.charCodeAt(pos))) pos += 1
  }
  const readRawString = () => {
    if (s[pos] !== '"') return null
    const start = pos
    pos += 1
    while (pos < len) {
      const ch = s[pos]
      if (ch === '\\') {
        pos += 2
        continue
      }
      if (ch === '"') {
        pos += 1
        return s.slice(start, pos)
      }
      pos += 1
    }
    return null
  }
  const parseValue = (depth) => {
    if (depth > MAX_JSON_DEPTH) return false
    skipWs()
    if (pos >= len) return false
    const ch = s[pos]
    if (ch === '{') return parseObject(depth + 1)
    if (ch === '[') return parseArray(depth + 1)
    if (ch === '"') return readRawString() !== null
    // Primitive already validated by `JSON.parse`: advance to the next delimiter.
    const start = pos
    while (pos < len) {
      const c = s[pos]
      if (c === ',' || c === '}' || c === ']' || isJsonWhitespace(s.charCodeAt(pos))) break
      pos += 1
    }
    return pos > start
  }
  const parseArray = (depth) => {
    if (depth > MAX_JSON_DEPTH) return false
    pos += 1 // '['
    skipWs()
    if (s[pos] === ']') {
      pos += 1
      return true
    }
    while (pos < len) {
      if (!parseValue(depth)) return false
      skipWs()
      if (s[pos] === ',') {
        pos += 1
        continue
      }
      if (s[pos] === ']') {
        pos += 1
        return true
      }
      return false
    }
    return false
  }
  const parseObject = (depth) => {
    if (depth > MAX_JSON_DEPTH) return false
    pos += 1 // '{'
    skipWs()
    if (s[pos] === '}') {
      pos += 1
      return true
    }
    const seen = new Set()
    while (pos < len) {
      skipWs()
      const rawKey = readRawString()
      if (rawKey === null) return false
      let key
      try {
        key = JSON.parse(rawKey)
      } catch {
        return false
      }
      if (typeof key !== 'string' || FORBIDDEN_KEYS.has(key) || seen.has(key)) return false
      seen.add(key)
      skipWs()
      if (s[pos] !== ':') return false
      pos += 1
      if (!parseValue(depth)) return false
      skipWs()
      if (s[pos] === ',') {
        pos += 1
        continue
      }
      if (s[pos] === '}') {
        pos += 1
        return true
      }
      return false
    }
    return false
  }

  if (!parseObject(1)) return null
  skipWs()
  if (pos !== len) return null
  return parsed
}

function validateAutoReviewDecision(record) {
  if (record === null || typeof record !== 'object' || Array.isArray(record)) return null
  const keys = Object.keys(record)
  const risk = Object.hasOwn(record, 'risk') ? record.risk : undefined
  const decision = Object.hasOwn(record, 'decision') ? record.decision : undefined
  if (keys.length === 2 && keys.every(key => ALLOWED_ALLOW_KEYS.has(key))) {
    if (decision === 'allow' && (risk === 'low' || risk === 'medium')) {
      return { risk, decision }
    }
    if (decision === 'deny' && (risk === 'medium' || risk === 'high')) {
      return { risk, decision }
    }
    return null
  }
  if (keys.length === 3
    && keys.every(key => ALLOWED_DENY_KEYS.has(key))
    && decision === 'deny'
    && (risk === 'medium' || risk === 'high')
    && Object.hasOwn(record, 'reason')
    && typeof record.reason === 'string') {
    return { risk, decision, reason: record.reason }
  }
  return null
}

function parseStrictAutoReviewBareJson(text) {
  const record = validateStrictJsonObject(text)
  if (record === null) return null
  return validateAutoReviewDecision(record)
}

function isRawBareDecisionSafeForUpstream(rawText) {
  if (typeof rawText !== 'string') return false
  try {
    JSON.parse(rawText)
  } catch {
    return false
  }
  return parseStrictAutoReviewBareJson(rawText) !== null
}

function parseSingleLineFence(line) {
  const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
  if (open === null) return null
  const markerChar = open[1][0]
  const markerLen = open[1].length
  const rest = open[2]
  const closePattern = markerChar === '`'
    ? new RegExp(`\`{${markerLen},}[ \\t]*$`)
    : new RegExp(`~{${markerLen},}[ \\t]*$`)
  const close = closePattern.exec(rest)
  if (close === null) return null
  const inner = rest.slice(0, close.index).trim()
  if (inner === '') return { info: '', text: '' }
  const jsonPrefix = /^json(?:\s+|(?=\{))/i.exec(inner)
  if (jsonPrefix !== null) {
    return { info: 'json', text: inner.slice(jsonPrefix[0].length).trim() }
  }
  if (inner.startsWith('{') || inner.startsWith('[')) {
    return { info: '', text: inner }
  }
  const langMatch = /^([A-Za-z0-9_+-]+)\s+([\s\S]+)$/.exec(inner)
  if (langMatch !== null) {
    return { info: langMatch[1], text: langMatch[2].trim() }
  }
  return { info: '', text: inner }
}

// Splits `text` into prose and fenced code block segments following CommonMark
// line-anchored closing fences so triple backticks inside a JSON string value
// (e.g. `reason`) never prematurely close a fence. Any unclosed fence fails closed.
function splitFencedSegments(text) {
  const lines = text.split(/\r?\n/)
  const segments = []
  let proseLines = []
  let openFence = null

  const flushProse = () => {
    if (proseLines.length > 0) {
      segments.push({ kind: 'prose', info: '', text: proseLines.join('\n') })
      proseLines = []
    }
  }

  for (const line of lines) {
    if (openFence !== null) {
      const close = /^[ ]{0,3}(`{3,}|~{3,})[ \t]*$/.exec(line)
      if (close !== null && close[1][0] === openFence.markerChar && close[1].length >= openFence.markerLen) {
        segments.push({ kind: 'fence', info: openFence.info, text: openFence.lines.join('\n') })
        openFence = null
      } else {
        openFence.lines.push(line)
      }
      continue
    }

    const single = parseSingleLineFence(line)
    if (single !== null) {
      flushProse()
      segments.push({ kind: 'fence', info: single.info, text: single.text })
      continue
    }

    const open = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (open !== null) {
      const markerChar = open[1][0]
      const markerLen = open[1].length
      const rest = open[2]
      // CommonMark §4.5: backtick fence info strings may not contain backticks.
      if (markerChar === '~' || !rest.includes('`')) {
        flushProse()
        const info = rest.trim().split(/\s+/)[0] ?? ''
        openFence = { markerChar, markerLen, info, lines: [] }
        continue
      }
    }

    proseLines.push(line)
  }

  if (openFence !== null) {
    return { segments, unclosedFence: true }
  }
  flushProse()
  return { segments, unclosedFence: false }
}

function nextNonWsIndex(text, from) {
  let i = from
  while (i < text.length && isJsonWhitespace(text.charCodeAt(i))) i += 1
  return i
}

function looksLikeJsonObjectStart(text, braceIndex) {
  const next = nextNonWsIndex(text, braceIndex + 1)
  if (next >= text.length) return false
  const ch = text[next]
  return ch === '"' || ch === '}'
}

function scanBalancedJsonToken(text, start, openChar, closeChar) {
  let depth = 0
  let inString = false
  let escaped = false
  for (let i = start; i < text.length; i += 1) {
    const ch = text[i]
    if (inString) {
      if (escaped) {
        escaped = false
      } else if (ch === '\\') {
        escaped = true
      } else if (ch === '"') {
        inString = false
      } else if (ch.charCodeAt(0) < 0x20) {
        return { closed: false, invalidString: true }
      }
      continue
    }
    if (ch === '"') {
      inString = true
      continue
    }
    if (ch === openChar) {
      depth += 1
    } else if (ch === closeChar) {
      depth -= 1
      if (depth === 0) return { closed: true, end: i }
    }
  }
  return { closed: false, invalidString: inString }
}

function arrayContainsObject(value, depth = 0) {
  if (depth > MAX_JSON_DEPTH) return true
  if (!Array.isArray(value)) return value !== null && typeof value === 'object'
  for (const item of value) {
    if (item !== null && typeof item === 'object') {
      if (!Array.isArray(item) || arrayContainsObject(item, depth + 1)) return true
    }
  }
  return false
}

function isQuotedLiteral(text, start, end) {
  let left = start - 1
  while (left >= 0 && (text[left] === ' ' || text[left] === '\t')) left -= 1
  let right = end + 1
  while (right < text.length && (text[right] === ' ' || text[right] === '\t')) right += 1
  if (left < 0 || right >= text.length) return false
  const prev = text[left]
  const next = text[right]
  return (prev === '\'' && next === '\'') || (prev === '"' && next === '"')
}

function isJsonEligibleFence(info) {
  return info === '' || /^json$/i.test(info)
}

function scanSegmentForJson(segment) {
  const text = segment.text
  const allowDecision = segment.kind === 'prose' || isJsonEligibleFence(segment.info)
  const objects = []

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    if (ch === '[') {
      const token = scanBalancedJsonToken(text, i, '[', ']')
      if (token.closed) {
        const slice = text.slice(i, token.end + 1)
        let parsed
        let ok = false
        try {
          parsed = JSON.parse(slice)
          ok = Array.isArray(parsed)
        } catch {
          ok = false
        }
        if (ok) {
          if (arrayContainsObject(parsed) || (segment.kind === 'fence' && isJsonEligibleFence(segment.info))) {
            return { objects, aborted: true }
          }
          i = token.end
          continue
        }
      } else {
        const next = nextNonWsIndex(text, i + 1)
        if (next < text.length && text[next] === '{' && looksLikeJsonObjectStart(text, next)) {
          return { objects, aborted: true }
        }
      }
      continue
    }

    if (ch !== '{') continue
    if (!looksLikeJsonObjectStart(text, i)) continue

    const token = scanBalancedJsonToken(text, i, '{', '}')
    if (!token.closed) {
      return { objects, aborted: true }
    }

    const slice = text.slice(i, token.end + 1)
    let parsed
    try {
      parsed = JSON.parse(slice)
    } catch {
      return { objects, aborted: true }
    }
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { objects, aborted: true }
    }

    // A JSON object quoted inside `'...'` or `"..."` (e.g. a shell command echo
    // quoted in prose) or inside a non-JSON code fence (e.g. ```bash) can never
    // be trusted as the reviewer's verdict.
    if (!allowDecision || isQuotedLiteral(text, i, token.end)) {
      return { objects, aborted: true }
    }

    objects.push(slice)
    i = token.end
  }

  return { objects, aborted: false }
}

// Extracts the unique, closed-protocol auto-review decision from `text`.
// Returns `{ risk, decision, reason? }` only when the reply contains exactly
// one unambiguous, syntactically valid, duplicate-free, prototype-safe
// decision JSON object; returns `null` otherwise (fail-closed).
export function extractAutoReviewDecision(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  if (trimmed === '') return null

  const bare = parseStrictAutoReviewBareJson(trimmed)
  if (bare !== null) return bare

  const { segments, unclosedFence } = splitFencedSegments(trimmed)
  if (unclosedFence) return null

  const candidates = []
  for (const segment of segments) {
    const { objects, aborted } = scanSegmentForJson(segment)
    if (aborted) return null
    for (const obj of objects) candidates.push(obj)
  }

  if (candidates.length !== 1) return null
  return parseStrictAutoReviewBareJson(candidates[0])
}

// Returns the canonical bare JSON representation of the extracted decision, or
// `null` when the reply cannot be safely resolved to one unique decision.
export function normalizeAutoReviewDecisionText(text) {
  const decision = extractAutoReviewDecision(text)
  return decision === null ? null : JSON.stringify(decision)
}

// Wraps an `llm/stream` chunk stream for `purpose: 'auto-review'`. Streams
// reasoning/usage chunks live, buffers the single final text block until a
// `stop` finish, and replaces it with canonical bare JSON only when
// normalization succeeds on a wrapped/prefixed reply. Already-bare valid JSON
// and every error/ambiguous/malformed stream pass through verbatim.
export async function* wrapAutoReviewStream(stream) {
  const assembler = new BlockAssembler()
  const tailChunks = []
  let buffering = false
  let passthrough = false
  let finished = false
  let textBlockIndex
  let bufferedChars = 0

  const flushRawAndPassthrough = function* () {
    if (tailChunks.length > 0) {
      yield* tailChunks
      tailChunks.length = 0
    }
    passthrough = true
  }

  for await (const chunk of stream) {
    if (passthrough) {
      yield chunk
      continue
    }
    if (finished || chunk === null || typeof chunk !== 'object') {
      yield* flushRawAndPassthrough()
      yield chunk
      continue
    }

    try {
      assembler.push(chunk)
    } catch {
      yield* flushRawAndPassthrough()
      yield chunk
      continue
    }

    const isTextChunk = chunk.type === 'text-delta'
      || (chunk.type === 'block-start' && chunk.blockType === 'text')
      || (chunk.type === 'block-end' && chunk.block?.type === 'text')
    const isUnexpectedBlock = chunk.type === 'tool-call-delta'
      || (chunk.type === 'block-start' && chunk.blockType !== 'reasoning' && chunk.blockType !== 'text')
      || (chunk.type === 'block-end' && chunk.block?.type !== 'reasoning' && chunk.block?.type !== 'text')

    if (isUnexpectedBlock) {
      yield* flushRawAndPassthrough()
      yield chunk
      continue
    }

    if (isTextChunk) {
      if (textBlockIndex === undefined) {
        textBlockIndex = chunk.index
      } else if (chunk.index !== textBlockIndex) {
        yield* flushRawAndPassthrough()
        yield chunk
        continue
      }
      buffering = true
      if (chunk.type === 'text-delta' && typeof chunk.text === 'string') {
        bufferedChars += chunk.text.length
      } else if (chunk.type === 'block-end' && typeof chunk.block?.text === 'string') {
        bufferedChars += chunk.block.text.length
      }
      if (bufferedChars > MAX_BUFFERED_TEXT_CHARS) {
        yield* flushRawAndPassthrough()
        yield chunk
        continue
      }
    }

    if (!buffering) {
      if (chunk.type === 'finish') {
        finished = true
        passthrough = true
      }
      yield chunk
      continue
    }

    if (chunk.type !== 'finish') {
      tailChunks.push(chunk)
      continue
    }

    finished = true
    passthrough = true

    if (chunk.reason?.kind !== 'stop') {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    let blocks
    try {
      blocks = assembler.blocks()
    } catch {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    const finalBlock = blocks.at(-1)
    if (finalBlock?.type !== 'text' || blocks.slice(0, -1).some(block => block.type !== 'reasoning')) {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    const rawText = finalBlock.text
    // Leave already-valid bare JSON untouched so streams that need no rescue
    // incur zero chunk mutation (BOM-prefixed JSON fails raw `JSON.parse` and
    // still normalizes below).
    if (isRawBareDecisionSafeForUpstream(rawText)) {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    const normalized = normalizeAutoReviewDecisionText(rawText)
    if (normalized === null) {
      yield* tailChunks
      tailChunks.length = 0
      yield chunk
      continue
    }

    let emittedNormalized = false
    for (const buffered of tailChunks) {
      const belongsToText = (buffered.type === 'text-delta'
        || buffered.type === 'block-start'
        || buffered.type === 'block-end') && buffered.index === textBlockIndex
      if (belongsToText) {
        if (!emittedNormalized) {
          emittedNormalized = true
          yield { type: 'block-start', index: textBlockIndex, blockType: 'text' }
          yield { type: 'text-delta', index: textBlockIndex, text: normalized }
          yield { type: 'block-end', index: textBlockIndex, block: { type: 'text', text: normalized } }
        }
      } else {
        yield buffered
      }
    }
    tailChunks.length = 0
    yield chunk
  }

  if (tailChunks.length > 0) {
    yield* tailChunks
    tailChunks.length = 0
  }
}

export function installAutoReviewNormalizer(ctx) {
  ctx?.on?.('llm/stream', function normalizeAutoReviewStream(options, next) {
    if (options?.purpose !== 'auto-review') return next()
    return wrapAutoReviewStream(next())
  })
}
