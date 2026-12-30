// Shared scroll-position tracking for height-shrinking morph animations.
// Kept separate from motion.js so on-demand motion-controls.js can share it without cycles.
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

export function retainScrollTracker(scroller) {
  if (!scroller || typeof scroller.addEventListener !== 'function') return () => {}
  let entry = scrollTrackers.get(scroller)
  if (!entry) {
    const record = () => { entry.top = scroller.scrollTop ?? 0 }
    entry = { top: scroller.scrollTop ?? 0, refs: 0, record }
    scroller.addEventListener('scroll', record, { passive: true })
    scroller.addEventListener('pointerdown', record, { passive: true, capture: true })
    scroller.addEventListener('keydown', record, { passive: true, capture: true })
    scrollTrackers.set(scroller, entry)
  }
  entry.refs += 1
  let released = false
  return () => {
    if (released) return
    released = true
    entry.refs -= 1
    if (entry.refs <= 0) {
      scroller.removeEventListener('scroll', entry.record)
      scroller.removeEventListener('pointerdown', entry.record, true)
      scroller.removeEventListener('keydown', entry.record, true)
      scrollTrackers.delete(scroller)
    }
  }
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

// Where a tracked scroller stood before this commit changed the page. Reading it now would
// lay the page out first, and a card that has already gone would have pulled it down.
export const scrollTopBefore = scroller => scrollTrackers.get(scroller)?.top ?? scroller.scrollTop ?? 0

// Restores scrollTop after `node.animate` puts a shrinking card back at `fromH` so a
// temporary clamp during synchronous `offsetHeight` measurement never causes a frame-1 jump.
// When `shrunkMax` is provided, only restores if `scrollTop` actually hit that shrunk ceiling
// (preventing a stale cached `savedTop` from undoing a same-frame programmatic scroll-up).
export function restoreClampedScrollTop(scroller, savedTop, shrunkMax = null) {
  if (!scroller || !Number.isFinite(savedTop)) return
  const current = scroller.scrollTop ?? 0
  const entry = scrollTrackers.get(scroller)
  if (shrunkMax !== null && Number.isFinite(shrunkMax) && current < shrunkMax - 1.5) {
    if (entry) entry.top = current
    return
  }
  if (savedTop <= current + 0.5) return
  const max = Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0))
  const next = Math.min(savedTop, max)
  if (next > current + 0.5) {
    scroller.scrollTop = next
    if (entry) entry.top = scroller.scrollTop ?? next
  }
}
