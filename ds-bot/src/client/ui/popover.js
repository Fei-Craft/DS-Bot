// Canonical anchored popover / menu carrier (`PopoverMenu`, `CursorMenu`, `useAnchoredMenu`,
// `useInlineMenu`, `Collapse`), re-exporting lightweight hover & scroll-fade
// primitives from `ui/hover.js` and `ui/scroll-fade.js`.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { SPRING_SLIDE, stepMenuFocus, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { registerPopupOwner } from '../popup-ownership.js'
import { measureScrollFade, useScrollFade } from './scroll-fade.js'

export { HOVER_TIMING, HoverTip, TIP_EXIT_MS, createHoverGroup, measureTipPlace, useHoverIntent } from './hover.js'
export { measureScrollFade, useScrollFade }

export const MENU_EXIT_MS = 120

// A menu that opens under its trigger, or above when the window has no room below.
// A click outside, Escape, or scrolling the page or a trigger ancestor closes it.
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
  const close = () => { setAnchor(null); setPlace(null) }
  const dismiss = (reason) => {
    close()
    dismissRef.current?.(reason)
  }
  useEffect(() => {
    if (place === null) return undefined
    const onDown = (event) => {
      if (menu.current?.contains(event.target) || button.current?.contains(event.target)) return
      dismiss('outside')
    }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    const onScroll = ({ target }) => {
      if (target !== document && !(target instanceof Element)) return
      if (menu.current?.contains(target)) return
      if (target === document || target === document.scrollingElement || target.contains(button.current)) dismiss('scroll')
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [place])
  useEscape(() => { dismiss('escape'); button.current?.focus() }, place !== null, { priority: ESCAPE_PRIORITY.MENU })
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
  return { isOpen: place !== null, shownPlace, leaving, button, menu, open, close }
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
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
    }
  }, [isOpen])
  useEscape(() => { close(); button.current?.focus() }, isOpen, { priority: ESCAPE_PRIORITY.MENU })
  return { isOpen, root, button, menu, open: () => setOpen(true), close }
}

// Content that grows from nothing and shrinks back to nothing in the flow on SPRING_SLIDE (zero overshoot).
export function Collapse({ open, children }) {
  const [shown] = useLinger(open, SPRING_SLIDE.duration)
  const [expanded, setExpanded] = useState(open)
  const box = useRef(null)
  const last = useRef(children)
  if (open) last.current = children
  useLayoutEffect(() => {
    if (open) void box.current?.offsetHeight
    setExpanded(open)
  }, [open])
  if (!shown) return null
  return h('div', { ref: box, className: 'bt-collapse', 'data-open': expanded || undefined },
    h('div', { className: 'bt-collapse-in' }, open ? children : last.current))
}

function isFocusableElement(node) {
  if (!node || node.isConnected === false || typeof node.focus !== 'function' || node.disabled === true) return false
  const tag = typeof node.tagName === 'string' ? node.tagName.toUpperCase() : ''
  if (tag === 'BODY' || tag === 'HTML') return false
  if (typeof node.tabIndex === 'number' && node.tabIndex >= 0) return true
  if (typeof node.matches === 'function') {
    try {
      if (node.matches('button:not(:disabled),a[href],input:not(:disabled),select:not(:disabled),textarea:not(:disabled),[tabindex]:not([tabindex="-1"])')) return true
    } catch {
      // fall through
    }
  }
  return tag === 'BUTTON' || tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA'
}

function findFirstMenuItem(menuNode) {
  if (!menuNode || typeof menuNode.querySelector !== 'function') return null
  return menuNode.querySelector('button[role^="menuitem"]:not(:disabled), a[role^="menuitem"]:not([aria-disabled="true"]), button[role="switch"]:not(:disabled)')
}

function fallbackCursorPlace(target) {
  const rawX = Number.isFinite(target?.x) ? target.x : 0
  const rawY = Number.isFinite(target?.y) ? target.y : 0
  return { left: Math.max(8, rawX), top: Math.max(8, rawY) }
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
  tabIndex = undefined,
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
    tabIndex,
    style: style ? { ...place, ...style } : place,
  }, h('div', { ref: scrollRef, className: 'bt-menu-scroll', role: 'none' }, children)), document.body)
}

// Declarative portal context menu anchored at cursor coordinates `(menu.x, menu.y)`.
// Reuses `PopoverMenu` (`.bt-menu-scroll`, scroll fades, `data-leaving` exit), registers
// popup ownership, moves initial focus to the first enabled item so arrow keys work
// immediately after right-click, and restores focus only to a focusable connected trigger.
export function CursorMenu({
  menu,
  onClose,
  label,
  role = 'menu',
  className = '',
  measureKey = undefined,
  children,
}) {
  const [shownMenu, leaving] = useLinger(menu, MENU_EXIT_MS)
  const menuRef = useRef(null)
  const ownerRef = useRef(null)
  const restoreRef = useRef(null)
  const dismissRef = useRef(onClose)
  dismissRef.current = onClose
  if (menu) ownerRef.current = menu.trigger ?? null
  useLayoutEffect(() => registerPopupOwner(ownerRef, menuRef), [])

  const [place, setPlace] = useState(null)
  const tick = useViewport(Boolean(menu || shownMenu))

  const closeMenu = useCallback(() => {
    dismissRef.current?.()
  }, [])

  const closeWithFocus = useCallback(() => {
    const prev = restoreRef.current
    dismissRef.current?.()
    if (isFocusableElement(prev)) prev.focus()
  }, [])

  useEscape(closeWithFocus, Boolean(menu), { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!menu || typeof window === 'undefined') return undefined
    const onDown = (event) => {
      if (event.target?.nodeType && menuRef.current?.contains?.(event.target)) return
      closeMenu()
    }
    const onKey = (event) => {
      stepMenuFocus(menuRef.current, event, ownerRef.current)
    }
    const onScroll = (event) => {
      if (event.target?.nodeType && menuRef.current?.contains?.(event.target)) return
      closeMenu()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu, closeMenu])

  useLayoutEffect(() => {
    if (!shownMenu) {
      setPlace(null)
      ownerRef.current = null
      restoreRef.current = null
      return
    }
    if (!menu) return
    const rawX = Number.isFinite(menu.x) ? menu.x : 0
    const rawY = Number.isFinite(menu.y) ? menu.y : 0
    const box = menuRef.current?.getBoundingClientRect?.()
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 0
    const vh = Number.isFinite(viewBottom()) ? viewBottom() : 0
    const bw = box && Number.isFinite(box.width) ? box.width : 0
    const bh = box && Number.isFinite(box.height) ? box.height : 0
    setPlace({
      left: vw > 0 ? Math.max(8, Math.min(rawX, vw - bw - 8)) : Math.max(8, rawX),
      top: vh > 0 ? Math.max(8, Math.min(rawY, vh - bh - 8)) : Math.max(8, rawY),
      ...(vh > 16 ? { maxHeight: vh - 16 } : {}),
    })
  }, [menu, menu?.x, menu?.y, shownMenu, tick, measureKey])

  useLayoutEffect(() => {
    if (!menu || typeof document === 'undefined') return
    const active = document.activeElement
    if (!menuRef.current?.contains?.(active)) {
      restoreRef.current = isFocusableElement(active)
        ? active
        : (isFocusableElement(menu.trigger) ? menu.trigger : null)
    }
    const first = findFirstMenuItem(menuRef.current)
    if (first && typeof first.focus === 'function') first.focus()
    else if (menuRef.current && typeof menuRef.current.focus === 'function') menuRef.current.focus()
  }, [menu])

  if (!shownMenu) return null
  const activePlace = place ?? fallbackCursorPlace(shownMenu)
  const content = typeof children === 'function'
    ? children(shownMenu, { leaving, close: closeMenu })
    : children
  return h(PopoverMenu, {
    menuRef,
    place: activePlace,
    leaving,
    label: label ?? shownMenu.name,
    role,
    className,
    tabIndex: -1,
  }, content)
}
