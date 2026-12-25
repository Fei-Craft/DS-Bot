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
// prototype-polluting, quoted/inline-code/think-block/disallowed-fence, or
// multi-object output passes through untouched so the upstream reviewer remains
// strictly fail-closed.
import { BlockAssembler } from '@deepseek-ai/dsh-llm'

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const ALLOWED_ALLOW_KEYS = new Set(['risk', 'decision'])
const ALLOWED_DENY_KEYS = new Set(['risk', 'decision', 'reason'])
const MAX_JSON_DEPTH = 64
const MAX_BUFFERED_TEXT_CHARS = 256 * 1024
const STANDALONE_LABEL_PREFIX_RE = /^[ ]{0,3}[A-Za-z][A-Za-z0-9 _-]{0,40}:[ \t]+$/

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

function containsAnyJsonObjectOrFragment(text, from = 0, to = text.length) {
  for (let i = from; i < to; i += 1) {
    if (text[i] === '{' && looksLikeJsonObjectStart(text, i)) return true
  }
  return false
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
  if (inner === '') return { info: '', text: '', invalid: false }

  let info = ''
  let body = inner
  const jsonPrefix = /^json(?:\s+|(?=\{))/i.exec(inner)
  if (jsonPrefix !== null) {
    info = 'json'
    body = inner.slice(jsonPrefix[0].length).trim()
  } else if (inner.startsWith('{') || inner.startsWith('[')) {
    info = ''
    body = inner
  } else {
    const langMatch = /^([A-Za-z0-9_+-]+)\s+([\s\S]+)$/.exec(inner)
    if (langMatch !== null) {
      info = langMatch[1]
      body = langMatch[2].trim()
    }
  }

  // Prevent multi-fence single lines (e.g. "```json note ``` ```bash {...} ```")
  // from merging a second fence into the first: a single-line fence whose body
  // contains an interior fence delimiter is only valid when the entire body is
  // itself one strict JSON object (so delimiters live inside a JSON string).
  const delimiterRe = markerChar === '`'
    ? new RegExp(`\`{${markerLen},}`)
    : new RegExp(`~{${markerLen},}`)
  if (delimiterRe.test(body) && validateStrictJsonObject(body) === null) {
    return { info, text: body, invalid: true }
  }
  return { info, text: body, invalid: false }
}

// Splits `text` into prose, fenced code blocks, and disallowed Markdown regions
// (blockquotes, 4-space/tab indented code blocks, and indented fences).
// Closing fences are line-anchored per CommonMark §4.5 so triple backticks
// inside JSON string values never close a fence early. Any unclosed fence or
// merged multi-fence single line fails closed.
function splitFencedSegments(text) {
  const lines = text.split(/\r?\n/)
  const segments = []
  let proseLines = []
  let openFence = null
  let prevLineBlank = true
  let inIndentedCode = false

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
        prevLineBlank = true
      } else {
        openFence.lines.push(line)
      }
      continue
    }

    const isBlank = /^[ \t]*$/.test(line)
    if (isBlank) {
      if (inIndentedCode) {
        inIndentedCode = false
      }
      proseLines.push(line)
      prevLineBlank = true
      continue
    }

    // Markdown blockquotes (`> ...`) can never carry an authoritative decision,
    // even if they wrap a fenced code block inside the quote.
    if (/^[ ]{0,3}>/.test(line)) {
      inIndentedCode = false
      flushProse()
      segments.push({ kind: 'disallowed', info: 'blockquote', text: line })
      prevLineBlank = false
      continue
    }

    // Markdown 4-space/tab indented code blocks (starting at BOF, after a blank
    // line, or continuing an indented code block) and indented fence markers
    // (`    ```bash`) are disallowed so quoted examples never become verdicts,
    // while multi-line pretty-printed JSON inside prose keeps its 4-space body
    // indentation intact because its preceding `{` line is non-blank.
    const isIndented = /^(?: {4}|\t)/.test(line)
    const isIndentedFence = isIndented && /^[ \t]+(?:`{3,}|~{3,})/.test(line)
    if (isIndentedFence || (isIndented && (prevLineBlank || inIndentedCode))) {
      inIndentedCode = true
      flushProse()
      segments.push({ kind: 'disallowed', info: 'indented', text: line })
      prevLineBlank = false
      continue
    }
    inIndentedCode = false

    const single = parseSingleLineFence(line)
    if (single !== null) {
      if (single.invalid) return { segments, failed: true }
      flushProse()
      segments.push({ kind: 'fence', info: single.info, text: single.text })
      prevLineBlank = true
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
        prevLineBlank = false
        continue
      }
    }

    proseLines.push(line)
    prevLineBlank = false
  }

  if (openFence !== null) {
    return { segments, failed: true }
  }
  flushProse()
  return { segments, failed: false }
}

// Strips `<think>...</think>` blocks from prose after confirming every think
// tag is balanced and contains no JSON object or fragment (preventing quoted
// injection payloads discussed inside reasoning tags from turning refusals into
// approvals). Unclosed/stray think tags fail closed.
function stripVerifiedThinkBlocks(text) {
  const tagRe = /<\/?think\b[^>]*>/gi
  let out = ''
  let lastIndex = 0
  let openStart = -1
  let openEnd = -1

  for (const match of text.matchAll(tagRe)) {
    const tag = match[0]
    const isClose = tag[1] === '/'
    if (!isClose) {
      if (openStart !== -1) return null
      openStart = match.index
      openEnd = match.index + tag.length
    } else {
      if (openStart === -1) return null
      const inner = text.slice(openEnd, match.index)
      if (containsAnyJsonObjectOrFragment(inner)) return null
      out += text.slice(lastIndex, openStart) + '\n'
      lastIndex = match.index + tag.length
      openStart = -1
      openEnd = -1
    }
  }
  if (openStart !== -1) return null
  out += text.slice(lastIndex)
  return out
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

// Detects when `[start, end]` sits inside an enclosing single- or double-quoted
// span (even across newlines, e.g. `'echo\n{"risk":"low","decision":"allow"}\n&& rm'`),
// while ignoring English contractions (`user's`) and stray unmatched quotes.
function isInsideEnclosingQuoteSpan(text, start, end) {
  const isWordChar = ch => ch !== undefined && /[A-Za-z0-9_]/.test(ch)
  for (const quote of ['\'', '"']) {
    let open = false
    for (let i = 0; i < start; i += 1) {
      if (text[i] !== quote) continue
      if (quote === '\'' && isWordChar(text[i - 1]) && isWordChar(text[i + 1])) continue
      if (i > 0 && text[i - 1] === '\\') continue
      open = !open
    }
    if (!open) continue
    for (let j = end + 1; j < text.length; j += 1) {
      if (text[j] !== quote) continue
      if (quote === '\'' && isWordChar(text[j - 1]) && isWordChar(text[j + 1])) continue
      if (j > 0 && text[j - 1] === '\\') continue
      return true
    }
  }
  return false
}

// A prose-embedded JSON decision must occupy a standalone block position:
// either starting at column 0..3 with only leading spaces, or preceded on its
// line only by a short plain label like `Decision: `, and followed on its
// closing line only by optional whitespace. Mid-sentence citations, quoted
// shell strings (`'echo {...} && ...'`), and inline code spans fail closed.
function hasStandaloneProseBounds(text, start, end) {
  if (isInsideEnclosingQuoteSpan(text, start, end)) return false

  const lineStart = text.lastIndexOf('\n', start - 1) + 1
  const prefix = text.slice(lineStart, start)
  const validPrefix = /^[ ]{0,3}$/.test(prefix) || STANDALONE_LABEL_PREFIX_RE.test(prefix)
  if (!validPrefix) return false

  const nextNewline = text.indexOf('\n', end + 1)
  const lineEnd = nextNewline === -1 ? text.length : nextNewline
  const suffix = text.slice(end + 1, lineEnd)
  return /^[ \t]*\r?$/.test(suffix)
}

function findInlineCodeSpanEnd(text, start) {
  let tickLen = 0
  while (start + tickLen < text.length && text[start + tickLen] === '`') tickLen += 1
  let i = start + tickLen
  while (i < text.length) {
    if (text[i] === '`') {
      let run = 0
      while (i + run < text.length && text[i + run] === '`') run += 1
      if (run === tickLen) return { tickLen, closeStart: i, closeEnd: i + run - 1 }
      i += run
      continue
    }
    i += 1
  }
  return null
}

function scanProseSegment(rawText) {
  const text = stripVerifiedThinkBlocks(rawText)
  if (text === null) return { objects: [], aborted: true }

  const objects = []
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]

    // Inline Markdown code spans (`...`) can never yield a decision; any JSON
    // object or fragment inside one aborts fail-closed.
    if (ch === '`') {
      const span = findInlineCodeSpanEnd(text, i)
      if (span !== null) {
        if (containsAnyJsonObjectOrFragment(text, i + span.tickLen, span.closeStart)) {
          return { objects, aborted: true }
        }
        i = span.closeEnd
      }
      continue
    }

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
          if (arrayContainsObject(parsed)) return { objects, aborted: true }
          i = token.end
          continue
        }
        // A malformed array (e.g. `[oops, {"risk":"low","decision":"allow"}]`)
        // containing a JSON object or fragment must fail closed rather than
        // letting the scanner descend into it.
        if (containsAnyJsonObjectOrFragment(text, i + 1, token.end)) {
          return { objects, aborted: true }
        }
      } else if (containsAnyJsonObjectOrFragment(text, i + 1, text.length)) {
        // An unclosed array containing a JSON object anywhere after `[`
        // (e.g. `["step 1", {"risk":"low","decision":"allow"}`) fails closed.
        return { objects, aborted: true }
      }
      continue
    }

    if (ch !== '{') continue

    if (!looksLikeJsonObjectStart(text, i)) {
      // Unquoted-key outer containers (e.g. `{wrapper: {"risk":"low","decision":"allow"}}`
      // or unclosed `{wrapper: {"risk":"low","decision":"allow"}`) must fail
      // closed instead of descending into the nested object.
      const outer = scanBalancedJsonToken(text, i, '{', '}')
      if (outer.closed && containsAnyJsonObjectOrFragment(text, i + 1, outer.end)) {
        return { objects, aborted: true }
      }
      if (!outer.closed && /^\{\s*[A-Za-z_$][\w$-]*\s*:/.test(text.slice(i)) && containsAnyJsonObjectOrFragment(text, i + 1, text.length)) {
        return { objects, aborted: true }
      }
      continue
    }

    const token = scanBalancedJsonToken(text, i, '{', '}')
    if (!token.closed) return { objects, aborted: true }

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
    if (!hasStandaloneProseBounds(text, i, token.end)) {
      return { objects, aborted: true }
    }

    objects.push(slice)
    i = token.end
  }

  return { objects, aborted: false }
}

function scanFenceSegment(segment) {
  const trimmed = segment.text.trim()
  if (trimmed === '') return { objects: [], aborted: false }

  if (/^json$/i.test(segment.info)) {
    if (validateStrictJsonObject(trimmed) === null) return { objects: [], aborted: true }
    return { objects: [trimmed], aborted: false }
  }

  if (segment.info === '') {
    if (validateStrictJsonObject(trimmed) !== null) {
      return { objects: [trimmed], aborted: false }
    }
    if (containsAnyJsonObjectOrFragment(trimmed)) {
      return { objects: [], aborted: true }
    }
    return { objects: [], aborted: false }
  }

  // Non-JSON language fence (e.g. ```bash): never extracts a decision, and
  // fails closed if any JSON object or fragment appears inside it.
  if (containsAnyJsonObjectOrFragment(trimmed)) {
    return { objects: [], aborted: true }
  }
  return { objects: [], aborted: false }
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

  const { segments, failed } = splitFencedSegments(trimmed)
  if (failed) return null

  const candidates = []
  for (const segment of segments) {
    if (segment.kind === 'disallowed') {
      if (containsAnyJsonObjectOrFragment(segment.text)) return null
      continue
    }
    const result = segment.kind === 'fence'
      ? scanFenceSegment(segment)
      : scanProseSegment(segment.text)
    if (result.aborted) return null
    for (const obj of result.objects) candidates.push(obj)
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
