const VERTICAL_SCROLL_OVERFLOW = new Set(['auto', 'scroll', 'overlay'])
export const scrollTrackers = new WeakMap()

// Nearest ancestor that actually scrolls vertically (falling back to the first
// vertical-scroll container when none overflows yet), used to keep height-shrinking
// morphs from permanently clamping scrollTop during pre-animation measurement.
export function findScrollParent(node) {
  let el = node?.parentElement ?? null
  let fallback = null
  while (el && el.nodeType === 1) {
    const oy = typeof getComputedStyle === 'function' ? getComputedStyle(el).overflowY : el.style?.overflowY
    if (VERTICAL_SCROLL_OVERFLOW.has(oy)) {
      if ((el.scrollHeight ?? 0) > (el.clientHeight ?? 0) + 1 || (el.scrollTop ?? 0) > 0) return el
      if (fallback === null) fallback = el
    }
    el = el.parentElement
  }
  return fallback
}

// Records the current scrollTop for a scroller (or the enclosing scroller of `node`),
// covering programmatic `.click()` or `scrollTop = ...` calls before async `scroll` fires.
export function noteScrollTop(node) {
  if (!node) return
  const direct = scrollTrackers.get(node)
  if (direct) { direct.top = node.scrollTop ?? 0; return }
  const scroller = findScrollParent(node)
  const entry = scroller ? scrollTrackers.get(scroller) : null
  if (entry) entry.top = scroller.scrollTop ?? 0
}
