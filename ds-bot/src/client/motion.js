import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { effectsTier, PAGE_LOADING, reducedEffects, reducedMotion } from './effects.js'
import { SPRING_SHAPE, SPRING_SLIDE } from './springs.js'

export { effectsTier, PAGE_LOADING, reducedEffects, reducedMotion }
export * from './springs.js'
export { Segmented, fitSegmented, useFlip, useGlide } from './motion-controls.js'

// Touch devices never hover: controls revealed on hover need a tap path instead.
export const noHover = () => window.matchMedia?.('(hover: none)').matches === true

// The bottom edge of what the user can see: window.innerHeight, or the visible
// region the visual viewport reports while the on-screen keyboard is open —
// innerHeight does not shrink for it.
export const viewBottom = () => (window.visualViewport ? window.visualViewport.height + window.visualViewport.offsetTop : window.innerHeight)

// Re-renders whenever the visual viewport moves or resizes (keyboard opens, the
// URL bar collapses), so anchored layers can re-read their anchor's rect.
// `enabled` false listens to nothing, for a layer that is not open.
export function useViewport(enabled = true) {
  const [tick, setTick] = useState(0)
  useEffect(() => {
    const viewport = window.visualViewport
    if (!enabled || !viewport) return undefined
    const bump = () => setTick(value => value + 1)
    viewport.addEventListener('resize', bump)
    viewport.addEventListener('scroll', bump)
    return () => { viewport.removeEventListener('resize', bump); viewport.removeEventListener('scroll', bump) }
  }, [enabled])
  return tick
}

const VERTICAL_SCROLL_OVERFLOW = new Set(['auto', 'scroll', 'overlay'])
const scrollTrackers = new WeakMap()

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

function retainScrollTracker(scroller) {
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

// `box` changes height smoothly when a change of `key` changes its content, so a surface
// reshapes around what it holds instead of jumping. Vertical in-flow morphs default to the
// critically damped SPRING_SLIDE (zero overshoot, so bottom-anchored scrollers never bounce);
// 2D capsule morphs (`width: true`) keep SPRING_SHAPE. A change that comes mid-morph starts
// from the height on screen. The box clips its content meanwhile. The resting height comes
// from a ResizeObserver: reading it on every render would lay out the page once per render.
export function useMorph(box, key, { width: morphWidth = false, curve = morphWidth ? SPRING_SHAPE : SPRING_SLIDE } = {}) {
  const last = useRef({ key, height: null, width: null, node: null, observer: null, scroller: null, scrollerChecked: false, releaseScroll: null })
  useLayoutEffect(() => {
    const node = box.current
    const state = last.current
    if (node !== state.node) {
      state.observer?.disconnect()
      state.releaseScroll?.()
      const scroller = node && !morphWidth ? findScrollParent(node) : null
      Object.assign(state, {
        key,
        height: node ? node.offsetHeight : null,
        width: node ? node.offsetWidth : null,
        node,
        observer: null,
        scroller,
        scrollerChecked: Boolean(node),
        releaseScroll: scroller ? retainScrollTracker(scroller) : null,
      })
      if (!node || typeof ResizeObserver !== 'function') return
      state.observer = new ResizeObserver(([entry]) => {
        if (node.dataset.morph === undefined) {
          state.height = entry.borderBoxSize?.[0]?.blockSize ?? node.offsetHeight
          state.width = entry.borderBoxSize?.[0]?.inlineSize ?? node.offsetWidth
        }
      })
      state.observer.observe(node)
      return
    }
    if (!node || key === state.key) return
    if (!morphWidth && (!state.scrollerChecked || (state.scroller !== null && !state.scroller.isConnected))) {
      state.releaseScroll?.()
      state.scroller = findScrollParent(node)
      state.scrollerChecked = true
      state.releaseScroll = state.scroller ? retainScrollTracker(state.scroller) : null
    }
    const scroller = morphWidth ? null : state.scroller
    const running = node.getAnimations().filter(animation => animation.id === 'bt-morph')
    // When mid-morph, the live animation still holds `node`'s height, so `scroller.scrollTop`
    // is unclamped; otherwise read the cached pre-mutation offset without forcing a flush.
    const savedTop = scroller
      ? (running.length > 0 ? (scroller.scrollTop ?? 0) : (scrollTrackers.get(scroller)?.top ?? null))
      : null
    const fromH = running.length ? node.offsetHeight : state.height
    const fromW = running.length ? node.offsetWidth : state.width
    for (const animation of running) animation.cancel()
    delete node.dataset.morph
    const toH = node.offsetHeight
    const toW = node.offsetWidth
    const dh = fromH !== null && Math.abs(fromH - toH) >= 1
    const dw = morphWidth && fromW !== null && Math.abs(fromW - toW) >= 1
    const shrunkMax = dh && toH < fromH && scroller
      ? Math.max(0, (scroller.scrollHeight ?? 0) - (scroller.clientHeight ?? 0))
      : null
    Object.assign(state, { key, height: toH, width: toW })
    if ((!dh && !dw) || reducedEffects()) return
    const start = {}
    const end = {}
    if (dh) { start.height = `${fromH}px`; end.height = `${toH}px` }
    if (dw) { start.width = `${fromW}px`; end.width = `${toW}px` }
    node.dataset.morph = ''
    const animation = node.animate([start, end], { duration: curve.duration, easing: curve.easing, id: 'bt-morph' })
    if (dh && toH < fromH && savedTop !== null) restoreClampedScrollTop(scroller, savedTop, shrunkMax)
    animation.onfinish = () => { delete node.dataset.morph }
    animation.oncancel = () => { if (!node.getAnimations().some(other => other.id === 'bt-morph' && other !== animation)) delete node.dataset.morph }
  })
  useEffect(() => () => {
    const state = last.current
    state.observer?.disconnect()
    state.releaseScroll?.()
    state.observer = null
    state.releaseScroll = null
    state.scroller = null
    state.scrollerChecked = false
    state.node = null
  }, [])
}

// The last truthy `value` for `ms` after it turns falsy, so a closing layer can play its
// exit; `leaving` is true meanwhile.
export function useLinger(value, ms) {
  const [kept, setKept] = useState(value)
  useEffect(() => {
    if (value) { setKept(value); return undefined }
    const timer = setTimeout(() => setKept(value), reducedMotion() ? 0 : ms)
    return () => clearTimeout(timer)
  }, [value])
  return [value || kept, !value && Boolean(kept)]
}

// Marks a scrollable container with `data-scrolling` only while it is actively scrolling,
// then clears the attribute after `delayMs` of rest so custom scrollbars auto-hide
// cleanly across platforms without triggering React re-renders.
export function useAutoHideScrollbar(delayMs = 900) {
  const stateRef = useRef({ node: null, top: 0, left: 0, timer: 0 })
  useEffect(() => () => {
    const state = stateRef.current
    clearTimeout(state.timer)
    state.timer = 0
    if (state.node?.dataset) delete state.node.dataset.scrolling
    state.node = null
  }, [])
  return useCallback((event) => {
    const el = event?.currentTarget
    if (!el || !el.dataset) return
    const state = stateRef.current
    const top = el.scrollTop || 0
    const left = el.scrollLeft || 0
    const overflows = (el.scrollHeight || 0) > (el.clientHeight || 0) || (el.scrollWidth || 0) > (el.clientWidth || 0)
    if (state.node !== el) {
      clearTimeout(state.timer)
      state.timer = 0
      if (state.node?.dataset) delete state.node.dataset.scrolling
      state.node = el
      state.top = top
      state.left = left
      if (!overflows || (top === 0 && left === 0)) return
    } else {
      if (top === state.top && left === state.left) return
      state.top = top
      state.left = left
      if (!overflows) return
    }
    el.dataset.scrolling = ''
    clearTimeout(state.timer)
    state.timer = setTimeout(() => {
      state.timer = 0
      if (state.node === el && el.dataset) delete el.dataset.scrolling
    }, delayMs)
  }, [delayMs])
}

const MENU_ITEM_ONLY_SELECTOR = 'button[role^="menuitem"]:not(:disabled), a[role^="menuitem"]:not([aria-disabled="true"])'
const MENU_INITIAL_INPUT_SELECTOR = 'input:not(:disabled):not([type="hidden"]):not([type="checkbox"]):not([type="radio"]):not([type="range"]), textarea:not(:disabled)'
export const MENU_ITEM_SELECTOR = `${MENU_ITEM_ONLY_SELECTOR}, button[role="switch"]:not(:disabled)`

// Moves initial focus to an embedded search/text input or the first enabled menu item
// unless focus is already inside the menu.
export function focusFirstMenuItem(menu) {
  if (!menu || typeof document === 'undefined') return false
  const active = document.activeElement
  if (active && menu.contains?.(active)) return false
  const first = menu.querySelector?.(MENU_INITIAL_INPUT_SELECTOR)
    ?? menu.querySelector?.(MENU_ITEM_ONLY_SELECTOR)
    ?? menu.querySelector?.(MENU_ITEM_SELECTOR)
  if (!first) return false
  first.focus?.({ preventScroll: true })
  return true
}

// Restores focus to a trigger element only if it is still connected in the DOM.
export function restoreFocus(el) {
  if (el && el.isConnected !== false) el.focus?.({ preventScroll: true })
}

// Moves keyboard focus through enabled menu items on ArrowDown, ArrowUp, Home and End.
export function stepMenuFocus(menu, event, trigger) {
  if (!menu || event.isComposing || event.keyCode === 229 || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return false
  const items = Array.from(menu.querySelectorAll(MENU_ITEM_SELECTOR))
  if (items.length === 0) return false
  const target = document.activeElement
  const current = items.indexOf(target)
  if (current === -1 && target !== menu && trigger != null && target !== trigger) return false
  event.preventDefault()
  event.stopPropagation()
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % items.length
        : (current <= 0 ? items.length - 1 : current - 1)
  items[next]?.focus()
  return true
}
