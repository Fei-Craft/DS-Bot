// Pure helpers for viewport-gated bubble rendering. The viewport hook itself lives in
// cells.js, which already imports React, so this module adds no React import to the
// client bundle.

const LAZY_WIDE_CHAR = /[\u1100-\u115F\u2E80-\uA4CF\uAC00-\uD7A3\uF900-\uFAFF\uFE30-\uFE4F\uFF00-\uFF60\uFFE0-\uFFE6]/
const LAZY_LINE_UNITS = 78
const LAZY_LINE_HEIGHT = 24
const LAZY_BUBBLE_PADDING = 14
const LAZY_FOLD_CONTROL = 30
const LAZY_CODE_LINE_HEIGHT = 20
const LAZY_CODE_PADDING = 20
const LAZY_CODE_GAP = 6

const lazyTexts = new WeakMap()

export function rememberLazyText(node, text) {
  if (node && typeof text === 'string') lazyTexts.set(node, text)
}

export function rowSearchText(row) {
  const bubbles = row?.querySelectorAll?.('.bt-bubble, .bt-ububble')
  if (!bubbles || bubbles.length === 0) return row?.textContent ?? ''
  const parts = []
  for (const bubble of bubbles) parts.push(lazyTexts.get(bubble) ?? bubble.textContent ?? '')
  return parts.join('\u0000')
}

// Markdown-free text for snippet matching against lazy rows: strip fence markers,
// emphasis markers, link targets, heading/list markers and inline code ticks.
// Intraword underscores (identifiers/URLs) are kept; only boundary `_`/`__` emphasis is removed.
export function plainSearchText(text) {
  return String(text ?? '')
    .replace(/^[ \t]{0,3}(`{3,}|~{3,})[^\n]*$/gm, '')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}(?:[-*+]|\d+[.)])[ \t]+/gm, '')
    .replace(/^[ \t]{0,3}>[ \t]?/gm, '')
    .replace(/\*\*([^\n]+?)\*\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}_])__([^_\n]+?)__(?![\p{L}\p{N}_])/gu, '$1$2')
    .replace(/\*([^*\n]+?)\*/g, '$1')
    .replace(/(^|[^\p{L}\p{N}_])_([^_\n]+?)_(?![\p{L}\p{N}_])/gu, '$1$2')
    .replace(/~~(.*?)~~/g, '$1')
    .replace(/`/g, '')
}

// Lossless plain text for a lazy placeholder: what the user selects/copies and assistive
// tech reads. Fence lines are dropped, code lines stay verbatim, and outside fences only
// link/image targets and heading/quote prefixes are stripped (never `*`, `_`, list
// numbers or backticks).
const LAZY_FENCE_OPEN = /^[ \t]{0,3}(`{3,}|~{3,})/
const LAZY_FENCE_CLOSE = /^[ \t]{0,3}(`{3,}|~{3,})[ \t]*$/

export function lazyFallbackText(text) {
  const out = []
  let fence = null
  for (const line of String(text ?? '').split('\n')) {
    if (fence === null) {
      const open = LAZY_FENCE_OPEN.exec(line)
      if (open !== null) { fence = open[1]; continue }
      out.push(line
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/^[ \t]{0,3}(?:>[ \t]?)+/, '')
        .replace(/^[ \t]{0,3}#{1,6}[ \t]+/, ''))
    } else {
      const close = LAZY_FENCE_CLOSE.exec(line)
      if (close !== null && close[1][0] === fence[0] && close[1].length >= fence.length) { fence = null; continue }
      out.push(line)
    }
  }
  return out.join('\n')
}

export function estimateBubbleSize(text, { folded = false, codeHead = '' } = {}) {
  const value = typeof text === 'string' ? text : ''
  let lines = 0
  let longest = 0
  let units = 0
  for (const char of value) {
    if (char === '\n') {
      lines += Math.max(1, Math.ceil(units / LAZY_LINE_UNITS))
      if (units > longest) longest = units
      units = 0
    } else {
      units += LAZY_WIDE_CHAR.test(char) ? 2 : 1
    }
  }
  lines += Math.max(1, Math.ceil(units / LAZY_LINE_UNITS))
  if (units > longest) longest = units
  let height = Math.max(38, lines * LAZY_LINE_HEIGHT + LAZY_BUBBLE_PADDING + (folded ? LAZY_FOLD_CONTROL : 0))
  if (typeof codeHead === 'string' && codeHead !== '') {
    height += codeHead.split('\n').length * LAZY_CODE_LINE_HEIGHT + LAZY_CODE_PADDING
      + (value !== '' ? LAZY_CODE_GAP : 0)
  }
  height = Math.min(12000, height)
  const width = Math.min(600, Math.max(72, 24 + longest * 7))
  return { height, width }
}
