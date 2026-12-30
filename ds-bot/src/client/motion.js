import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { effectsTier, PAGE_LOADING, reducedEffects, reducedMotion } from './effects.js'
import { SPRING_SLIDE } from './springs.js'

export { effectsTier, PAGE_LOADING, reducedEffects, reducedMotion }
export * from './springs.js'
export { findScrollParent, noteScrollTop, restoreClampedScrollTop, scrollTopBefore } from './motion-scroll.js'
export { Segmented, fitSegmented, useFlip, useGlide, useMorph } from './motion-controls.js'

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

// Content that grows from nothing and shrinks back to nothing in the flow on
// SPRING_SLIDE (zero overshoot), fading gently without layout bounce.
// Closing lingers stay aria-hidden + inert so Tab/screen readers never reach stale controls,
// and settled open panels release overflow clipping for shadows and sticky descendants.
export function Collapse({ open, className = '', innerClassName = '', children }) {
  const [shown] = useLinger(open, SPRING_SLIDE.duration)
  const [expanded, setExpanded] = useState(open)
  const [settled, setSettled] = useState(open)
  const box = useRef(null)
  const last = useRef(children)
  if (open) last.current = children
  useLayoutEffect(() => {
    if (open) void box.current?.offsetHeight
    setExpanded(open)
    if (!open) setSettled(false)
  }, [open])
  useEffect(() => {
    if (!open) return undefined
    const ms = reducedMotion() ? 0 : SPRING_SLIDE.duration
    if (ms === 0) { setSettled(true); return undefined }
    const timer = setTimeout(() => setSettled(true), ms)
    return () => clearTimeout(timer)
  }, [open])
  if (!shown) {
    last.current = null
    return null
  }
  const closing = !open
  return h('div', {
    ref: (node) => {
      box.current = node
      if (node && 'inert' in node) node.inert = closing
    },
    className: className ? `bt-collapse ${className}` : 'bt-collapse',
    'data-open': expanded || undefined,
    'data-settled': settled && open ? '' : undefined,
    'aria-hidden': closing || undefined,
  }, h('div', {
    className: innerClassName ? `bt-collapse-in ${innerClassName}` : 'bt-collapse-in',
  }, open ? children : last.current))
}

const MENU_ITEMS = 'button[role^="menuitem"]:not(:disabled), a[role^="menuitem"]:not([aria-disabled="true"]), button[role="switch"]:not(:disabled)'

// Moves keyboard focus through enabled menu items, or the rows `rows` selects, on ArrowDown, ArrowUp, Home and End.
export function stepMenuFocus(menu, event, trigger, rows = MENU_ITEMS) {
  if (!menu || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return false
  const items = Array.from(menu.querySelectorAll(rows))
  if (items.length === 0) return false
  const target = document.activeElement
  const current = items.indexOf(target)
  if (current === -1 && target !== menu && target !== trigger) return false
  event.preventDefault()
  event.stopPropagation()
  const next = event.key === 'Home' ? 0
    : event.key === 'End' ? items.length - 1
      : event.key === 'ArrowDown' ? (current + 1) % items.length
        : (current <= 0 ? items.length - 1 : current - 1)
  items[next]?.focus()
  return true
}
