// Copy-time TeX serialization for rendered KaTeX math expressions.
// Loaded on demand alongside KaTeX by `math-render.js` so cold start does not ship
// DOM range-cloning and table/block plain-text walk helpers until math is rendered.
const BLOCK_COPY_TAGS = new Set(['ADDRESS', 'ARTICLE', 'ASIDE', 'BLOCKQUOTE', 'CAPTION', 'DD', 'DIV', 'DL', 'DT', 'FIGCAPTION', 'FIGURE', 'FOOTER', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'HEADER', 'HR', 'LI', 'MAIN', 'NAV', 'OL', 'P', 'PRE', 'SECTION', 'TABLE', 'UL'])
const TABLE_SECTION_TAGS = new Set(['TABLE', 'THEAD', 'TBODY', 'TFOOT'])
const TABLE_ROW_OR_SECTION_TAGS = new Set(['THEAD', 'TBODY', 'TFOOT', 'TR'])
const COPY_SKIP_TAGS = new Set(['BUTTON', 'SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE'])

function isCopyIgnoredElement(el) {
  if (!el || el.nodeType !== 1) return false
  if (COPY_SKIP_TAGS.has(el.tagName)) return true
  if (typeof el.getAttribute === 'function') {
    if (el.getAttribute('aria-hidden') === 'true') return true
    if (el.hasAttribute?.('data-copy-ignore')) return true
    const cls = el.getAttribute('class') ?? ''
    if (/(?:^|\s)(?:md-code-bar|md-code-actions|md-copy|md-wrap|md-code-lang|bt-tools|bt-tool)(?:\s|$)/.test(cls)) return true
  }
  if (el.style?.userSelect === 'none') return true
  return false
}

function closestMathElement(node, boundary) {
  let cur = node
  while (cur && cur !== boundary) {
    if (cur.nodeType === 1 && typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-tex')) {
      return cur
    }
    cur = cur.parentNode
  }
  if (cur === boundary && cur?.nodeType === 1 && typeof cur.hasAttribute === 'function' && cur.hasAttribute('data-tex')) {
    return cur
  }
  return null
}

function formatCopiedMath(el) {
  const tex = el.getAttribute('data-tex') ?? ''
  return el.hasAttribute('data-math-display') ? `$$${tex}$$` : `$${tex}$`
}

function hasTrailingNewline(parts) {
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const chunk = parts[i]
    if (chunk !== '') return chunk.endsWith('\n')
  }
  return false
}

function ensureLineBreak(ctx) {
  if (ctx.parts.length > 0 && !hasTrailingNewline(ctx.parts)) {
    ctx.parts.push('\n')
  }
  ctx.needBreak = false
}

function appendText(ctx, text) {
  if (text === '') return
  if (ctx.needBreak) {
    if (ctx.parts.length > 0 && !hasTrailingNewline(ctx.parts) && !text.startsWith('\n')) {
      ctx.parts.push('\n')
    }
    ctx.needBreak = false
  }
  ctx.parts.push(text)
}

function extractTableRowCells(node, state) {
  const cells = []
  const children = node.childNodes ?? []
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (child.nodeType === 1 && (child.tagName === 'TD' || child.tagName === 'TH')) {
      cells.push(extractPlainText(child, state).replace(/\n+/g, ' '))
    }
  }
  return cells
}

function fragmentHasTableChildren(node) {
  const children = node.childNodes ?? []
  for (let i = 0; i < children.length; i += 1) {
    const child = children[i]
    if (child.nodeType === 1 && TABLE_ROW_OR_SECTION_TAGS.has(child.tagName)) return true
  }
  return false
}

function collectPlainText(node, state, ctx, inTableSection) {
  if (!node) return
  if (node.nodeType === 3) {
    const value = node.nodeValue ?? ''
    if (value === '') return
    if (inTableSection && /^[ \t\r\n]+$/.test(value)) return
    appendText(ctx, value)
    return
  }
  if (node.nodeType !== 1 && node.nodeType !== 11) return
  if (node.nodeType === 1 && typeof node.hasAttribute === 'function' && node.hasAttribute('data-tex')) {
    if (state) state.touchedMath = true
    const formatted = formatCopiedMath(node)
    if (node.hasAttribute('data-math-display')) {
      ensureLineBreak(ctx)
      ctx.parts.push(formatted)
      ctx.needBreak = true
    } else {
      appendText(ctx, formatted)
    }
    return
  }
  if (node.nodeType === 1 && isCopyIgnoredElement(node)) return
  if (node.nodeType === 1 && node.tagName === 'BR') {
    ctx.needBreak = false
    ctx.parts.push('\n')
    return
  }
  if (node.nodeType === 1 && node.tagName === 'TR') {
    const cells = extractTableRowCells(node, state)
    if (cells.length > 0) {
      ensureLineBreak(ctx)
      ctx.parts.push(cells.join('\t'))
      ctx.needBreak = true
      return
    }
  }
  if (node.nodeType === 11) {
    const cells = extractTableRowCells(node, state)
    if (cells.length > 0) {
      ensureLineBreak(ctx)
      ctx.parts.push(cells.join('\t'))
      ctx.needBreak = true
      return
    }
  }
  const tag = node.nodeType === 1 ? node.tagName : ''
  const isBlock = tag !== '' && BLOCK_COPY_TAGS.has(tag)
  const childInTableSection = (tag !== '' && TABLE_SECTION_TAGS.has(tag))
    || (node.nodeType === 11 && fragmentHasTableChildren(node))
  const beforeLen = ctx.parts.length
  if (isBlock) ensureLineBreak(ctx)
  const children = node.childNodes ?? []
  for (let i = 0; i < children.length; i += 1) {
    collectPlainText(children[i], state, ctx, childInTableSection)
  }
  if (isBlock && ctx.parts.length > beforeLen) {
    ctx.needBreak = true
  }
}

function extractPlainText(node, state) {
  const ctx = { parts: [], needBreak: false }
  collectPlainText(node, state, ctx, false)
  return ctx.parts.join('')
}

/**
 * Serializes the active selection inside `container` with rendered KaTeX nodes restored
 * to `$...$` (inline) or `$$...$$` (display) TeX delimiters. Returns `null` when the
 * selection does not intersect any math element so native copy stays untouched.
 */
export function serializeMathCopySelection(selection, container) {
  if (!selection || selection.isCollapsed || !Number.isInteger(selection.rangeCount) || selection.rangeCount <= 0) {
    return null
  }
  const ownerDoc = container?.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
  if (!ownerDoc) return null
  const state = { touchedMath: false }
  const rangeTexts = []
  for (let r = 0; r < selection.rangeCount; r += 1) {
    const range = selection.getRangeAt(r)
    if (!range) continue
    const commonMath = closestMathElement(range.commonAncestorContainer, container)
    if (commonMath) {
      state.touchedMath = true
      rangeTexts.push(formatCopiedMath(commonMath))
      continue
    }
    const startMath = closestMathElement(range.startContainer, container)
    const endMath = closestMathElement(range.endContainer, container)
    let workRange = range
    if ((startMath || endMath) && typeof range.cloneRange === 'function') {
      workRange = range.cloneRange()
      if (startMath && typeof workRange.setStartBefore === 'function') workRange.setStartBefore(startMath)
      if (endMath && typeof workRange.setEndAfter === 'function') workRange.setEndAfter(endMath)
    }
    const fragment = typeof workRange.cloneContents === 'function' ? workRange.cloneContents() : null
    if (!fragment) continue
    rangeTexts.push(extractPlainText(fragment, state))
  }
  if (!state.touchedMath) return null
  return rangeTexts.join('\n')
}
