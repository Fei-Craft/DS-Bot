function cutHeadTailUtf8Local(text, budgetBytes, pointer) {
  const buf = Buffer.from(text, 'utf8')
  const total = buf.length
  if (total <= budgetBytes) return text
  const pointerSuffix = pointer ? `; full output: ${pointer}` : ''
  let omitted = total
  let marker = ''
  let kept = 0
  let prev
  do {
    prev = omitted
    marker = `\n[... ${omitted} bytes cut from the middle of ${total} bytes${pointerSuffix}]\n`
    kept = Math.max(0, budgetBytes - Buffer.byteLength(marker, 'utf8'))
    omitted = Math.max(0, total - kept)
  } while (omitted !== prev)
  if (kept === 0) {
    const markerBuf = Buffer.from(marker, 'utf8')
    return markerBuf.subarray(0, clampUtf8Head(markerBuf, budgetBytes)).toString('utf8')
  }
  const headTarget = Math.ceil(kept * 0.7)
  const tailTarget = kept - headTarget
  const headEnd = clampUtf8Head(buf, headTarget)
  const tailStart = tailTarget > 0 ? clampUtf8Tail(buf, total - tailTarget) : total
  const headText = buf.subarray(0, headEnd).toString('utf8')
  const tailText = tailStart < total ? buf.subarray(tailStart).toString('utf8') : ''
  return `${headText}${marker}${tailText}`
}

const DEFAULT_PRESERVE_STRING_LENGTH = 160
const DEFAULT_HEAD_ARRAY_ITEMS = 5
const DEFAULT_TAIL_ARRAY_ITEMS = 5
const DEFAULT_HEAD_OBJECT_KEYS = 6
const DEFAULT_TAIL_OBJECT_KEYS = 4
const DEFAULT_MAX_DEPTH = 3
const DEFAULT_DISPLAY_HEAD_BYTES = 24 * 1024
const DEFAULT_DISPLAY_TAIL_BYTES = 8 * 1024

const URL_RE = /^https?:\/\/[^\s"'<>]+$/i
const ABS_OR_WIN_PATH_RE = /^(?:~\/|\.\.?\/|\/|[A-Za-z]:[\\/])[^\r\n]+$/
const REL_PATH_RE = /^[\w.-]+(?:\/[\w.-]+)+(?::\d+(?::\d+)?)?$/
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const HEX_ID_RE = /^(?:0x)?[0-9a-f]{16,128}$/i
const PREFIXED_ID_RE = /^(?:sha(?:1|256|384|512):[0-9a-f]{16,128}|(?:req|res|msg|call|tool|run|ses|session|job|task|bot|grp|group|usr|user|org|doc|file|id|pk|sk|ghp|tok|trace|span)[_-][A-Za-z0-9._-]{8,220})$/i

function clampUtf8Head(buf, maxBytes) {
  let i = Math.min(Math.max(0, Math.floor(maxBytes)), buf.length)
  if (i >= buf.length) return buf.length
  while (i > 0 && (buf[i] & 0xc0) === 0x80) i -= 1
  return i
}

function clampUtf8Tail(buf, minIndex) {
  let j = Math.max(0, Math.min(buf.length, Math.floor(minIndex)))
  while (j < buf.length && (buf[j] & 0xc0) === 0x80) j += 1
  return j
}

function utf8Bytes(text) {
  return Buffer.byteLength(text, 'utf8')
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const proto = Object.getPrototypeOf(value)
  return proto === Object.prototype || proto === null
}

function isOmissionMarkerObject(value) {
  return isPlainObject(value)
    && Object.keys(value).length === 1
    && Object.hasOwn(value, '__omittedItems')
}

function safeJsonEncode(value, pretty = false) {
  const seen = new WeakSet()
  try {
    const encoded = JSON.stringify(
      value,
      (_key, item) => {
        if (typeof item === 'bigint') return item.toString()
        if (item instanceof Error) {
          return { name: item.name, message: item.message }
        }
        if (item && typeof item === 'object') {
          if (seen.has(item)) return '[Circular]'
          seen.add(item)
        }
        return item
      },
      pretty ? 2 : undefined,
    )
    return encoded ?? String(value)
  } catch {
    return String(value)
  }
}

function serializeValue(value, pretty = false, forceJson = false) {
  if (!forceJson && typeof value === 'string') return value
  return safeJsonEncode(value, pretty)
}

function normalizeClone(value, seen = new Set()) {
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) return { name: value.name, message: value.message }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => normalizeClone(item, seen))
    }
    const out = {}
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = normalizeClone(item, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

const DEFAULT_MAX_PRESERVED_URI_CHARS = 2048

function isPreservedString(str, maxShort = DEFAULT_PRESERVE_STRING_LENGTH, maxPreservedChars = DEFAULT_MAX_PRESERVED_URI_CHARS) {
  if (str.length <= maxShort) return true
  if (str.length > maxPreservedChars) return false
  const trimmed = str.trim()
  if (trimmed.length === 0 || /[\r\n]/.test(trimmed)) return false
  if (URL_RE.test(trimmed)) return true
  if (UUID_RE.test(trimmed) || HEX_ID_RE.test(trimmed) || PREFIXED_ID_RE.test(trimmed)) return true
  if (trimmed.split(/\s+/).length <= 3) {
    if (ABS_OR_WIN_PATH_RE.test(trimmed) && !/[.!?]$/.test(trimmed)) return true
    if (REL_PATH_RE.test(trimmed)) return true
  }
  return false
}

function shortenLeafString(str, { maxShort, maxPreservedChars, headChars, tailChars }) {
  if (isPreservedString(str, maxShort, maxPreservedChars)) return str
  const chars = Array.from(str)
  if (chars.length <= headChars + tailChars + 18) return str
  const head = chars.slice(0, headChars).join('')
  const tail = chars.slice(chars.length - tailChars).join('')
  const omitted = chars.length - headChars - tailChars
  return `${head}…[+${omitted} chars]…${tail}`
}

function applyStage1(value, opts, seen = new Set()) {
  if (typeof value === 'string') return shortenLeafString(value, opts)
  if (typeof value === 'bigint') return value.toString()
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Error) {
    return {
      name: value.name,
      message: shortenLeafString(String(value.message ?? ''), opts),
    }
  }
  if (seen.has(value)) return '[Circular]'
  seen.add(value)
  try {
    if (Array.isArray(value)) {
      return value.map(item => applyStage1(item, opts, seen))
    }
    const out = {}
    for (const key of Object.keys(value)) {
      const item = value[key]
      if (item === undefined || typeof item === 'function' || typeof item === 'symbol') continue
      out[key] = applyStage1(item, opts, seen)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

function applyStage2(value, headItems, tailItems) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    const mapped = value.map(item => applyStage2(item, headItems, tailItems))
    if (mapped.length <= headItems + tailItems) return mapped
    const omitted = mapped.length - headItems - tailItems
    const head = mapped.slice(0, headItems)
    const tail = tailItems > 0 ? mapped.slice(mapped.length - tailItems) : []
    const allStrings = mapped.every(item => typeof item === 'string')
    const marker = allStrings
      ? `[... ${omitted} omitted items]`
      : { __omittedItems: omitted }
    return [...head, marker, ...tail]
  }
  if (isOmissionMarkerObject(value)) return value
  const out = {}
  for (const key of Object.keys(value)) {
    out[key] = applyStage2(value[key], headItems, tailItems)
  }
  return out
}

function applyStage3(value, headKeys, tailKeys) {
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) {
    return value.map(item => applyStage3(item, headKeys, tailKeys))
  }
  if (isOmissionMarkerObject(value)) return value
  const keys = Object.keys(value)
  if (keys.length <= headKeys + tailKeys) {
    const out = {}
    for (const key of keys) {
      out[key] = applyStage3(value[key], headKeys, tailKeys)
    }
    return out
  }
  const omitted = keys.length - headKeys - tailKeys
  const out = {}
  for (const key of keys.slice(0, headKeys)) {
    out[key] = applyStage3(value[key], headKeys, tailKeys)
  }
  out.__omittedKeys = omitted
  const tailStart = tailKeys > 0 ? keys.length - tailKeys : keys.length
  for (const key of keys.slice(tailStart)) {
    if (key === '__omittedKeys') continue
    out[key] = applyStage3(value[key], headKeys, tailKeys)
  }
  return out
}

function applyStage4(value, maxDepth, depth = 0) {
  if (value === null || typeof value !== 'object') return value
  if (isOmissionMarkerObject(value)) return value
  if (Array.isArray(value)) {
    if (depth >= maxDepth) {
      return `[Array (${value.length} items)]`
    }
    return value.map(item => applyStage4(item, maxDepth, depth + 1))
  }
  const keys = Object.keys(value)
  if (depth >= maxDepth) {
    return `[Object (${keys.length} keys)]`
  }
  const out = {}
  for (const key of keys) {
    out[key] = applyStage4(value[key], maxDepth, depth + 1)
  }
  return out
}

function buildResult(value, text, stage, originalBytes) {
  return {
    value,
    text,
    compacted: stage > 0,
    stage,
    originalBytes,
    finalBytes: utf8Bytes(text),
  }
}

function dedupePairs(pairs) {
  const seen = new Set()
  const out = []
  for (const pair of pairs) {
    const key = `${pair[0]}:${pair[1]}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push(pair)
  }
  return out
}

export function compactStructuredValue(value, maxBytes, options = {}) {
  const budget = Math.max(0, Math.floor(Number.isFinite(maxBytes) ? maxBytes : 0))
  const pretty = options.pretty === true
  const preserveStringLength = Math.max(24, Math.floor(options.preserveStringLength ?? DEFAULT_PRESERVE_STRING_LENGTH))
  const headArrayItems = Math.max(1, Math.floor(options.headArrayItems ?? DEFAULT_HEAD_ARRAY_ITEMS))
  const tailArrayItems = Math.max(1, Math.floor(options.tailArrayItems ?? DEFAULT_TAIL_ARRAY_ITEMS))
  const headObjectKeys = Math.max(1, Math.floor(options.headObjectKeys ?? DEFAULT_HEAD_OBJECT_KEYS))
  const tailObjectKeys = Math.max(1, Math.floor(options.tailObjectKeys ?? DEFAULT_TAIL_OBJECT_KEYS))
  const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? DEFAULT_MAX_DEPTH))

  const rawText = serializeValue(value, pretty)
  const originalBytes = utf8Bytes(rawText)

  // Stage 0: Already fits within budget.
  if (originalBytes <= budget) {
    return buildResult(value, rawText, 0, originalBytes)
  }

  // Stage 1: Shorten long leaf strings while preserving short strings, bounded URLs/paths, and IDs.
  const headChars = Math.max(16, Math.floor(options.headStringChars ?? preserveStringLength * 0.4))
  const tailChars = Math.max(12, Math.floor(options.tailStringChars ?? preserveStringLength * 0.25))
  const maxPreservedChars = Math.min(
    DEFAULT_MAX_PRESERVED_URI_CHARS,
    Math.max(preserveStringLength, Math.floor(budget * 0.25)),
  )
  const stage1Value = applyStage1(value, { maxShort: preserveStringLength, maxPreservedChars, headChars, tailChars })
  const stage1Text = serializeValue(stage1Value, pretty)
  if (utf8Bytes(stage1Text) <= budget) {
    return buildResult(stage1Value, stage1Text, 1, originalBytes)
  }

  // Stage 2: Trim middle elements of arrays, preserving head + tail (e.g. Promise.all results).
  const arrayWindows = dedupePairs([
    [headArrayItems, tailArrayItems],
    [3, 3],
    [2, 2],
    [1, 1],
  ])
  let stage2Value = stage1Value
  for (const [h, t] of arrayWindows) {
    const candidate = applyStage2(stage1Value, h, t)
    const candidateText = serializeValue(candidate, pretty)
    stage2Value = candidate
    if (utf8Bytes(candidateText) <= budget) {
      return buildResult(candidate, candidateText, 2, originalBytes)
    }
  }

  // Stage 3: Trim middle keys of wide objects, preserving first + last keys.
  const keyWindows = dedupePairs([
    [headObjectKeys, tailObjectKeys],
    [4, 2],
    [3, 2],
    [2, 1],
    [1, 1],
  ])
  let stage3Value = stage2Value
  for (const [h, t] of keyWindows) {
    const candidate = applyStage3(stage2Value, h, t)
    const candidateText = serializeValue(candidate, pretty)
    stage3Value = candidate
    if (utf8Bytes(candidateText) <= budget) {
      return buildResult(candidate, candidateText, 3, originalBytes)
    }
  }

  // Stage 4: Collapse deeply nested structures (depth > maxDepth), then fall back to UTF-8 head/tail cap.
  const isStructured = value !== null && typeof value === 'object'
  const depths = []
  for (let d = maxDepth; d >= 0; d -= 1) depths.push(d)
  let stage4Value = stage3Value
  let stage4Text = serializeValue(stage3Value, pretty, isStructured)
  for (const depth of depths) {
    const candidate = applyStage4(stage3Value, depth)
    const candidateText = serializeValue(candidate, pretty, isStructured)
    stage4Value = candidate
    stage4Text = candidateText
    if (utf8Bytes(candidateText) <= budget) {
      return buildResult(candidate, candidateText, 4, originalBytes)
    }
  }

  // Also try compact non-pretty serialization before string slicing.
  if (pretty) {
    const compactText = serializeValue(stage4Value, false, isStructured)
    if (utf8Bytes(compactText) <= budget) {
      return buildResult(stage4Value, compactText, 4, originalBytes)
    }
    stage4Text = compactText
  }

  // Guarantee UTF-8 byte ceiling strictly when maxBytes > 0.
  const fallbackSource = stage4Text.length > 0 ? stage4Text : normalizeClone(value)
  const fallbackText = cutHeadTailUtf8Local(
    typeof fallbackSource === 'string' ? fallbackSource : serializeValue(fallbackSource, false),
    budget,
    'truncated',
  )
  return buildResult(fallbackText, fallbackText, 4, originalBytes)
}

export function capDisplayOutput(text, {
  headBytes = DEFAULT_DISPLAY_HEAD_BYTES,
  tailBytes = DEFAULT_DISPLAY_TAIL_BYTES,
} = {}) {
  const str = String(text ?? '')
  const buf = Buffer.from(str, 'utf8')
  const totalBytes = buf.length
  const safeHead = Math.max(0, Math.floor(headBytes))
  const safeTail = Math.max(0, Math.floor(tailBytes))
  if (totalBytes <= safeHead + safeTail) return str

  const headEnd = clampUtf8Head(buf, safeHead)
  let tailStart = clampUtf8Tail(buf, totalBytes - safeTail)
  if (headEnd > tailStart) tailStart = headEnd
  const omittedBytes = tailStart - headEnd
  const notice = `[... ${omittedBytes} bytes omitted from display (${totalBytes} bytes total) ...]`
  const head = headEnd > 0 ? buf.subarray(0, headEnd).toString('utf8') : ''
  const tail = tailStart < totalBytes ? buf.subarray(tailStart).toString('utf8') : ''

  if (head && tail) return `${head}\n\n${notice}\n\n${tail}`
  if (head) return `${head}\n\n${notice}`
  if (tail) return `${notice}\n\n${tail}`
  return notice
}
