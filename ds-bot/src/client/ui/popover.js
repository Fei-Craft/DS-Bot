// Canonical anchored popover / menu carrier (`PopoverMenu`, `useAnchoredMenu`,
// `useInlineMenu`, `Collapse`), re-exporting lightweight hover & scroll-fade
// primitives from `ui/hover.js` and `ui/scroll-fade.js`.
import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MENU_ITEM_SELECTOR, focusFirstMenuItem, restoreFocus, stepMenuFocus, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, acquireInert, collectFocusableControls, isTabKey, releaseInert, useEscape, useMenuTab } from '../overlay-hooks.js'
import { registerPopupOwner } from '../popup-ownership.js'
import { Collapse } from './collapse.js'
import { measureScrollFade, useScrollFade } from './scroll-fade.js'

export { Collapse }
export { HOVER_TIMING, HoverTip, TIP_EXIT_MS, createHoverGroup, measureTipPlace, useHoverIntent } from './hover.js'
export { measureScrollFade, useScrollFade }

export const MENU_EXIT_MS = 120

export function handleMenuTab(menuEl, triggerEl, event, onDismiss) {
  if (!isTabKey(event)) return false
  const doc = menuEl?.ownerDocument ?? (typeof document === 'undefined' ? null : document)
  const active = doc?.activeElement ?? null
  const inMenu = Boolean(active && menuEl && (active === menuEl || menuEl.contains?.(active)))
  const inTrigger = Boolean(active && triggerEl && (active === triggerEl || triggerEl.contains?.(active)))
  const role = menuEl?.getAttribute?.('role') ?? menuEl?.role ?? ''
  const isMenu = role === 'menu' || role === 'menubar' || Boolean(menuEl?.querySelector?.(MENU_ITEM_SELECTOR))
  if (inMenu) {
    const isItem = (el) => Boolean(el && (typeof el.matches === 'function' ? el.matches(MENU_ITEM_SELECTOR) : Array.from(menuEl.querySelectorAll?.(MENU_ITEM_SELECTOR) ?? []).includes(el)))
    const controls = collectFocusableControls([menuEl], doc).filter(el => el !== menuEl)
    const idx = controls.indexOf(active)
    const neighbor = idx !== -1
      ? controls[idx + (event.shiftKey ? -1 : 1)]
      : (!event.shiftKey && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA') ? menuEl.querySelector?.(MENU_ITEM_SELECTOR) : null)
    if (neighbor && (idx === -1 || !isItem(active) || !isItem(neighbor))) {
      event.preventDefault()
      event.stopPropagation()
      neighbor.focus?.({ preventScroll: true })
      return true
    }
    if (!isMenu && event.shiftKey && idx === 0 && triggerEl && triggerEl.isConnected !== false) {
      event.preventDefault()
      event.stopPropagation()
      restoreFocus(triggerEl)
      return true
    }
  } else if (inTrigger && !isMenu && !event.shiftKey && menuEl) {
    const first = collectFocusableControls([menuEl], doc).find(el => el !== menuEl)
    if (first) {
      event.preventDefault()
      event.stopPropagation()
      first.focus?.({ preventScroll: true })
      return true
    }
  }
  if (inMenu || inTrigger) restoreFocus(triggerEl)
  onDismiss()
  if (menuEl && typeof menuEl === 'object' && !menuEl.inert) menuEl.inert = true
  return { dismissed: menuEl ? [menuEl] : [] }
}

function useMenuKeyboard(isOpen, menu, button, onTabDismiss, onEscDismiss) {
  const inertEl = useRef(null)
  const markInert = (el) => {
    if (!el || inertEl.current === el) return
    if (inertEl.current) releaseInert(inertEl.current)
    inertEl.current = el
    acquireInert(el)
  }
  const clearInert = () => {
    if (!inertEl.current) return
    releaseInert(inertEl.current)
    inertEl.current = null
  }
  useLayoutEffect(() => {
    if (isOpen) clearInert()
    else markInert(menu.current)
  }, [isOpen, menu])
  useEffect(() => clearInert, [])
  useEffect(() => {
    if (!isOpen) return undefined
    focusFirstMenuItem(menu.current)
    const onKey = (event) => { stepMenuFocus(menu.current, event, button.current) }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [isOpen, menu, button])
  useMenuTab((event) => handleMenuTab(menu.current, button.current, event, () => {
    markInert(menu.current)
    onTabDismiss()
  }), isOpen)
  useEscape(() => {
    markInert(menu.current)
    onEscDismiss()
    restoreFocus(button.current)
  }, isOpen, { priority: ESCAPE_PRIORITY.MENU })
}

// A menu that opens under its trigger, or above when the window has no room below.
// A click outside, Escape, Tab, or scrolling the page or a trigger ancestor closes it.
export function useAnchoredMenu(minWidth = 240, align = 'right', onDismiss) {
  const [anchor, setAnchor] = useState(null)
  const [place, setPlace] = useState(null)
  const [shownPlace, leaving] = useLinger(place, MENU_EXIT_MS)
  const button = useRef(null)
  const menu = useRef(null)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  useLayoutEffect(() => registerPopupOwner(button, menu), [button, menu])
  const tick = useViewport(anchor !== null || Boolean(shownPlace))
  const isOpen = place !== null
  const close = () => { setAnchor(null); setPlace(null) }
  const dismiss = (reason) => {
    close()
    dismissRef.current?.(reason)
  }
  useEffect(() => {
    if (!isOpen) return undefined
    const onDown = (event) => {
      if (menu.current?.contains(event.target) || button.current?.contains(event.target)) return
      dismiss('outside')
    }
    const onScroll = ({ target }) => {
      if (target !== document && !(target instanceof Element)) return
      if (menu.current?.contains(target)) return
      if (target === document || target === document.scrollingElement || target.contains(button.current)) dismiss('scroll')
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [isOpen])
  useMenuKeyboard(isOpen, menu, button, () => dismiss('tab'), () => dismiss('escape'))
  const open = () => setAnchor({})
  useLayoutEffect(() => {
    if (anchor === null || !button.current) return
    const rect = button.current.getBoundingClientRect()
    const width = Math.min(Math.max(minWidth, rect.width), window.innerWidth - 16)
    const rawLeft = align === 'left' ? rect.left : rect.right - width
    const left = Math.max(8, Math.min(rawLeft, window.innerWidth - width - 8))
    const below = viewBottom() - rect.bottom
    const originX = align === 'left' ? 'left' : 'right'
    setPlace(below >= 260 || below >= rect.top
      ? { left, width, top: rect.bottom + 4, maxHeight: below - 16, '--bt-origin': `top ${originX}` }
      : { left, width, bottom: viewBottom() - rect.top + 4, maxHeight: rect.top - 16, '--bt-origin': `bottom ${originX}` })
  }, [anchor, tick, minWidth, align])
  return { isOpen, shownPlace, leaving, button, menu, open, close }
}

// The same menu opened in the flow under its trigger, so what follows it moves with it.
export function useInlineMenu() {
  const [isOpen, setOpen] = useState(false)
  const root = useRef(null)
  const button = useRef(null)
  const menu = useRef(null)
  const close = () => setOpen(false)
  useEffect(() => {
    if (!isOpen) return undefined
    const onDown = (event) => { if (!root.current?.contains(event.target)) close() }
    window.addEventListener('mousedown', onDown)
    return () => window.removeEventListener('mousedown', onDown)
  }, [isOpen])
  useMenuKeyboard(isOpen, menu, button, close, close)
  return { isOpen, root, button, menu, open: () => setOpen(true), close }
}

// Declarative portal popover menu backed by `useAnchoredMenu`, with scroll-edge fades
// when capped height clips overflow items.
export function PopoverMenu({
  menuRef,
  place,
  leaving = false,
  label,
  role = 'menu',
  className = '',
  style = null,
  children,
}) {
  const scrollRef = useRef(null)
  useScrollFade(scrollRef, { axis: 'y', active: Boolean(place) && !leaving })
  if (!place || typeof document === 'undefined') return null
  const up = place.bottom !== undefined
  const classes = ['bt-menu', up ? 'bt-menu-up' : '', className].filter(Boolean).join(' ')
  return createPortal(h('div', {
    ref: menuRef,
    className: classes,
    role,
    'aria-label': label,
    'data-leaving': leaving ? '' : undefined,
    style: style ? { ...place, ...style } : place,
  }, h('div', { ref: scrollRef, className: 'bt-menu-scroll', role: 'none' }, children)), document.body)
}
