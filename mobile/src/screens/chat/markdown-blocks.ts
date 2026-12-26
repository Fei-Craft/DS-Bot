import { lexer, type Token } from 'marked'
import { splitParagraphImages } from './markdown-model.ts'

// Splits Markdown source into closed blocks for incremental streaming renders.
//
// While a reply streams, closed leading blocks are already final: splitting only at
// blank-line boundaries where CommonMark block structure closes the prior block — and
// bailing cleanly on document-wide constructs (link reference definitions, footnotes,
// raw HTML blocks, container directives, Setext underlines) — lets the mobile renderer
// lex each closed block once, keep its Token object references stable for React.memo,
// and re-lex only the mutable trailing block without evicting settled history from `lexed`.

const LIST_MARKER = /^ {0,3}(?:[-+*]|\d{1,9}[.)])(?=[ \t]|$)/
const ORDERED_DIGIT_PREFIX = /^ {0,3}\d{1,9}$/
const FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})/
const INDENTED_FENCE_CLOSE = /^ {4,}(`+|~+)[ \t]*$/
const THEMATIC_BREAK = /^ {0,3}(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/
const FOOTNOTE_REFERENCE = /\[\^[^\]\n]+\]/
const CONTAINER_PREFIX = /^(?:>+[ \t]*|\d{1,9}[.)][ \t]+|[-+*][ \t]+|[ \t]*)/
const HTML_BLOCK_START = /^ {0,3}<[A-Za-z/!?]/
const CONTAINER_DIRECTIVE = /^ {0,3}:::/
const MATH_FENCE_OPEN = /^ {0,3}(\${2,})(.*)$/
const INDENTED_MATH_CLOSE = /^ {4,}(\${2,})[ \t]*$/
const ATX_HEADING = /^ {0,3}(#{1,6})(?:[ \t]+|$)/
const SETEXT_DASHES = /^ {0,3}-+[ \t]*$/
const SETEXT_EQUALS = /^ {0,3}=+[ \t]*$/
const BLANK = /^[ \t]*$/

interface FenceState {
  char: string
  length: number
  indent: number
}

interface MathFenceState {
  length: number
  indent: number
  inlineCandidate: boolean
}

function stripContainerPrefixes(line: string): string {
  if (line === '') return ''
  const first = line.charCodeAt(0)
  if (
    first !== 32 /* ' ' */
    && first !== 9 /* '\t' */
    && first !== 62 /* '>' */
    && first !== 45 /* '-' */
    && first !== 43 /* '+' */
    && first !== 42 /* '*' */
    && (first < 48 || first > 57) /* '0'-'9' */
  ) {
    return line
  }
  let rest = line
  for (;;) {
    const next = rest.replace(CONTAINER_PREFIX, '')
    if (next === rest) return rest
    rest = next
  }
}

function opensLinkDefinitionStripped(rest: string): boolean {
  if (!rest.startsWith('[')) return false
  for (let index = 1; index < rest.length; index += 1) {
    const ch = rest[index]
    if (ch === '\\') {
      index += 1
      continue
    }
    if (ch === ']') return rest[index + 1] === ':'
  }
  return true
}

function hasExplicitLinkDefColon(rest: string): boolean {
  if (!rest.startsWith('[')) return false
  for (let index = 1; index < rest.length; index += 1) {
    const ch = rest[index]
    if (ch === '\\') {
      index += 1
      continue
    }
    if (ch === ']') return rest[index + 1] === ':'
  }
  return false
}

function leadingSpaces(line: string): number {
  let count = 0
  while (count < line.length && line[count] === ' ') count += 1
  return count
}

function fenceOpen(line: string): FenceState | null {
  const match = FENCE_OPEN.exec(line)
  if (match === null) return null
  const marker = match[1]
  if (marker[0] === '`' && line.includes('`', match[0].length)) return null
  return { char: marker[0], length: marker.length, indent: leadingSpaces(line) }
}

function fenceClose(line: string, fence: FenceState): boolean {
  const match = /^ {0,3}(`+|~+)[ \t]*$/.exec(line)
  if (match === null) return false
  return match[1][0] === fence.char && match[1].length >= fence.length
}

function hasUnescapedClosingDollars(rest: string, markerLen: number): boolean {
  let i = 0
  while (i < rest.length) {
    const ch = rest[i]
    if (ch === '\\') {
      i += 2
      continue
    }
    if (ch === '$') {
      let run = 1
      while (i + run < rest.length && rest[i + run] === '$') run += 1
      if (run >= markerLen && i > 0) return true
      i += run
      continue
    }
    i += 1
  }
  return false
}

function mathFenceOpen(line: string): MathFenceState | null {
  const match = MATH_FENCE_OPEN.exec(line)
  if (match === null) return null
  const marker = match[1]
  const rest = match[2]
  if (BLANK.test(rest)) {
    return { length: marker.length, indent: leadingSpaces(line), inlineCandidate: false }
  }
  if (hasUnescapedClosingDollars(rest, marker.length)) return null
  return { length: marker.length, indent: leadingSpaces(line), inlineCandidate: true }
}

function mathFenceClose(line: string, mathFence: MathFenceState): boolean {
  const match = /^ {0,3}(\${2,})[ \t]*$/.exec(line)
  if (match === null) return false
  return match[1].length >= mathFence.length
}

function scanLatexDisplayLine(line: string, currentlyOpen: boolean, initialCodeTicks = 0): { open: boolean; codeTicks: number } {
  let open = currentlyOpen
  let codeTicks = initialCodeTicks
  let i = 0
  while (i < line.length) {
    const ch = line[i]
    if (!open && ch === '`') {
      let ticks = 0
      while (i + ticks < line.length && line[i + ticks] === '`') ticks += 1
      if (codeTicks === 0) codeTicks = ticks
      else if (codeTicks === ticks) codeTicks = 0
      i += ticks
      continue
    }
    if (codeTicks > 0) {
      i += 1
      continue
    }
    if (ch === '\\' && i + 1 < line.length) {
      const next = line[i + 1]
      if (!open && next === '[') open = true
      else if (open && next === ']') open = false
      i += 2
      continue
    }
    i += 1
  }
  return { open, codeTicks }
}

export function splitMarkdownBlocks(text: string): string[] | null {
  if (text === '') return null
  if (text.includes('\r') || text.includes('\ufeff')) return null

  const lines = text.split('\n')
  const starts: number[] = [0]
  for (const line of lines) starts.push(starts[starts.length - 1] + line.length + 1)
  const ends: number[] = []
  let fence: FenceState | null = null
  let mathFence: MathFenceState | null = null
  let latexMathOpen = false
  let sawUnsafeInLatex = false
  let inlineCodeTicks = 0
  let previousBlank = true
  let inList = false
  let previousLineIndented = false

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (fence !== null) {
      const blankInside = BLANK.test(line)
      if (!blankInside && fence.indent > 0 && leadingSpaces(line) < fence.indent) return null
      if (fence.indent > 0) {
        const deepClose = INDENTED_FENCE_CLOSE.exec(line)
        if (deepClose !== null && deepClose[1][0] === fence.char && deepClose[1].length >= fence.length) return null
      }
      if (fenceClose(line, fence)) {
        const wasIndented = fence.indent > 0
        fence = null
        inlineCodeTicks = 0
        previousBlank = false
        if (!wasIndented) inList = false
        previousLineIndented = wasIndented
      }
      continue
    }
    if (mathFence !== null) {
      const blankInside = BLANK.test(line)
      if (mathFence.inlineCandidate && blankInside) return null
      if (!blankInside && mathFence.indent > 0 && leadingSpaces(line) < mathFence.indent) return null
      if (mathFence.indent > 0) {
        const deepClose = INDENTED_MATH_CLOSE.exec(line)
        if (deepClose !== null && deepClose[1].length >= mathFence.length) return null
      }
      if (mathFenceClose(line, mathFence)) {
        const wasIndented = mathFence.indent > 0
        mathFence = null
        inlineCodeTicks = 0
        previousBlank = false
        if (!wasIndented) inList = false
        previousLineIndented = wasIndented
      }
      continue
    }
    if (latexMathOpen) {
      const blankInside = BLANK.test(line)
      if (!blankInside) {
        const stripped = stripContainerPrefixes(line)
        if (fenceOpen(line) !== null || (stripped !== line && fenceOpen(stripped) !== null)) return null
        if (
          hasExplicitLinkDefColon(stripped)
          || (line.includes('[^') && FOOTNOTE_REFERENCE.test(line))
          || (line.includes('<') && HTML_BLOCK_START.test(line))
          || (line.includes(':::') && CONTAINER_DIRECTIVE.test(line))
        ) {
          return null
        }
        if (
          opensLinkDefinitionStripped(stripped)
          || (!previousBlank && (SETEXT_EQUALS.test(line) || SETEXT_DASHES.test(line)))
        ) {
          sawUnsafeInLatex = true
        }
      }
      const scanned = scanLatexDisplayLine(line, true, 0)
      if (!scanned.open) {
        latexMathOpen = false
        sawUnsafeInLatex = false
        inlineCodeTicks = scanned.codeTicks
        previousBlank = false
        inList = false
        previousLineIndented = false
      } else {
        previousBlank = blankInside
      }
      continue
    }

    const blank = BLANK.test(line)
    if (!blank) {
      const stripped = stripContainerPrefixes(line)
      const opening = fenceOpen(line)
      if (opening !== null) {
        fence = opening
        inlineCodeTicks = 0
        if (opening.indent === 0) inList = false
      } else {
        const mathOpening = mathFenceOpen(line)
        if (mathOpening !== null) {
          mathFence = mathOpening
          inlineCodeTicks = 0
          if (mathOpening.indent === 0) inList = false
        } else {
          if (stripped !== line && (fenceOpen(stripped) !== null || MATH_FENCE_OPEN.test(stripped))) return null
          const needsLatexScan = inlineCodeTicks > 0 || line.includes('`') || line.includes('\\[')
          if (needsLatexScan) {
            const scanned = scanLatexDisplayLine(line, false, inlineCodeTicks)
            inlineCodeTicks = scanned.codeTicks
            if (scanned.open) {
              if (stripped !== line) return null
              latexMathOpen = true
              sawUnsafeInLatex = false
              inList = false
              previousBlank = false
              previousLineIndented = false
              continue
            }
          }
        }
      }
      if (opensLinkDefinitionStripped(stripped)) return null
      if (line.includes('[^') && FOOTNOTE_REFERENCE.test(line)) return null
      if (line.includes('<') && HTML_BLOCK_START.test(line)) return null
      if (line.includes(':::') && CONTAINER_DIRECTIVE.test(line)) return null
      const isListMarker = LIST_MARKER.test(line)
      const isUnindentedListDash = leadingSpaces(line) === 0 && inList && isListMarker
      if (!previousBlank && (SETEXT_EQUALS.test(line) || (SETEXT_DASHES.test(line) && !isUnindentedListDash))) return null
      previousBlank = false
      if (isListMarker) inList = true
      else if (ATX_HEADING.test(line) || THEMATIC_BREAK.test(line)) {
        inList = false
        inlineCodeTicks = 0
      }
      previousLineIndented = line.startsWith(' ') || line.startsWith('\t')
      continue
    }

    inlineCodeTicks = 0
    if (index + 1 < lines.length && !BLANK.test(lines[index + 1])) {
      const next = lines[index + 1]
      const indented = next.startsWith(' ') || next.startsWith('\t')
      const isFinalLine = index + 1 === lines.length - 1
      const pendingOrderedMarker = isFinalLine && ORDERED_DIGIT_PREFIX.test(next)
      const continuesList = (LIST_MARKER.test(next) || pendingOrderedMarker) && (inList || previousLineIndented)
      if (!indented && !continuesList) {
        ends.push(starts[index + 1])
        inList = false
      }
    }
    previousBlank = true
  }

  if (latexMathOpen && sawUnsafeInLatex) return null
  if (ends.length === 0) return [text]
  const blocks: string[] = []
  let from = 0
  for (const end of ends) {
    blocks.push(text.slice(from, end))
    from = end
  }
  const rest = text.slice(from)
  if (rest !== '') blocks.push(rest)
  return blocks.length > 0 ? blocks : [text]
}

export const LEXED_KEPT = 400
export const STREAMING_BLOCKS_KEPT = 256
const lexed = new Map<string, Token[]>()
// Separate bounded LRU for closed leading blocks during streaming so streaming never
// writes to `lexed` and never evicts any of the 400 settled history entries.
const streamingBlocks = new Map<string, Token[]>()
// 1-slot memo for the live streaming document & trailing tail so `hasBlockContent()`
// and `<Markdown streaming />` in the same render share one parse without touching `lexed`.
let lastStreamingDoc: { text: string; tokens: Token[] } | null = null
let lastStreamingTail: { text: string; tokens: Token[] } | null = null

function lexNonSpace(text: string): Token[] {
  return lexer(text).filter(token => token.type !== 'space')
}

function lruGet(cache: Map<string, Token[]>, key: string): Token[] | undefined {
  const kept = cache.get(key)
  if (kept === undefined) return undefined
  cache.delete(key)
  cache.set(key, kept)
  return kept
}

function lruSet(cache: Map<string, Token[]>, key: string, value: Token[], limit: number): void {
  cache.delete(key)
  cache.set(key, value)
  if (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest !== undefined) cache.delete(oldest)
  }
}

function lexCached(text: string): Token[] {
  const kept = lruGet(lexed, text)
  if (kept !== undefined) return kept
  const tokens = lexNonSpace(text)
  lruSet(lexed, text, tokens, LEXED_KEPT)
  return tokens
}

function lexStreamingCommittedBlock(block: string): Token[] {
  const kept = lruGet(streamingBlocks, block)
  if (kept !== undefined) return kept
  const existing = lexed.get(block)
  if (existing !== undefined) return existing
  const tokens = lexNonSpace(block)
  lruSet(streamingBlocks, block, tokens, STREAMING_BLOCKS_KEPT)
  return tokens
}

function lexEphemeralTail(tail: string): Token[] {
  const existing = lexed.get(tail) ?? streamingBlocks.get(tail)
  if (existing !== undefined) return existing
  if (lastStreamingTail !== null && lastStreamingTail.text === tail) return lastStreamingTail.tokens
  const tokens = lexNonSpace(tail)
  lastStreamingTail = { text: tail, tokens }
  return tokens
}

// Parse Markdown into non-space block tokens.
// Settled text uses the bounded LRU `lexed` cache. Streaming text splits closed leading
// blocks (cached in `streamingBlocks` so committed blocks keep stable Token references
// and never re-lex) from the mutable trailing tail, bypassing `lexed.set(...)` completely
// so streaming never evicts settled chat history from `lexed`.
export function blockTokensOf(text: string, streaming = false): Token[] {
  if (text === '') return []
  if (!streaming) {
    const tokens = lexCached(text)
    if (lastStreamingDoc !== null && lastStreamingDoc.text === text) {
      lastStreamingDoc = null
      lastStreamingTail = null
    }
    return tokens
  }
  if (lastStreamingDoc !== null && lastStreamingDoc.text === text) {
    return lastStreamingDoc.tokens
  }
  const pieces = splitMarkdownBlocks(text)
  let tokens: Token[]
  if (pieces === null || pieces.length <= 1) {
    tokens = lexEphemeralTail(text)
  } else {
    tokens = []
    for (let i = 0; i < pieces.length - 1; i += 1) {
      const settled = lexStreamingCommittedBlock(pieces[i])
      for (const token of settled) tokens.push(token)
    }
    const tailTokens = lexEphemeralTail(pieces[pieces.length - 1])
    for (const token of tailTokens) tokens.push(token)
  }
  lastStreamingDoc = { text, tokens }
  return tokens
}

// A message that has any block that lays out wider than its text (list, code,
// table, heading, rule, quote, image) needs the bubble's full width to wrap inside it.
export function hasBlockContent(text: string, streaming = false): boolean {
  return text !== '' && blockTokensOf(text, streaming).some(token => {
    if (token.type === 'space') return false
    if (token.type !== 'paragraph' && token.type !== 'text') return true
    const inlines = (token as { tokens?: Token[] }).tokens ?? []
    return splitParagraphImages(inlines).some(seg => seg.kind === 'image')
  })
}

export function lexedCacheSize(): number {
  return lexed.size
}

export function lexedCacheHas(text: string): boolean {
  return lexed.has(text)
}

export function streamingBlocksCacheSize(): number {
  return streamingBlocks.size
}

export function clearLexedCache(): void {
  lexed.clear()
  streamingBlocks.clear()
  lastStreamingDoc = null
  lastStreamingTail = null
}
