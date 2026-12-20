// Canonical anchored popover / menu carrier (`PopoverMenu`, `useAnchoredMenu`,
// `useInlineMenu`, `Collapse`), re-exporting lightweight hover & scroll-fade
// primitives from `ui/hover.js` and `ui/scroll-fade.js`.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { MENU_ITEM_SELECTOR, SPRING_SLIDE, focusFirstMenuItem, restoreFocus, stepMenuFocus, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, acquireInert, collectFocusableControls, releaseInert, syncModalFocusTraps, useEscape } from '../overlay-hooks.js'
import { registerPopupOwner } from '../popup-ownership.js'
import { measureScrollFade, useScrollFade } from './scroll-fade.js'

export { HOVER_TIMING, HoverTip, TIP_EXIT_MS, createHoverGroup, measureTipPlace, useHoverIntent } from './hover.js'
export { measureScrollFade, useScrollFade }
export { registerPopupOwner }

export const MENU_EXIT_MS = 120

const MENU_FORM_CONTROL_SELECTOR = [
  'button:not([disabled]):not([aria-disabled="true"]):not([tabindex="-1"])',
  'input:not([disabled]):not([type="hidden"]):not([tabindex="-1"])',
  'textarea:not([disabled]):not([tabindex="-1"])',
  'select:not([disabled]):not([tabindex="-1"])',
  'a[href]:not([aria-disabled="true"]):not([tabindex="-1"])',
  '[tabindex]:not([tabindex="-1"]):not([disabled]):not([aria-disabled="true"])',
].join(', ')

// Handles Tab inside an open menu: form subviews with no menu items traverse their
// focusable controls in DOM order before dismissing at the boundary; embedded filter
// inputs move forward to the first enabled menu item; otherwise dismisses the menu
// and restores trigger focus without preventDefault so tabbing continues in DOM order.
function handleMenuTab(menuEl, triggerEl, event, onDismiss, onLockMenu) {
  if (event.key !== 'Tab' || event.defaultPrevented || event.isComposing || event.keyCode === 229 || event.ctrlKey || event.metaKey || event.altKey) return false
  const active = typeof document === 'undefined' ? null : document.activeElement
  const inMenu = Boolean(active && menuEl && (active === menuEl || menuEl.contains?.(active)))
  const inTrigger = Boolean(active && triggerEl && (active === triggerEl || triggerEl.contains?.(active)))
  if (inMenu) {
    const items = Array.from(menuEl.querySelectorAll?.(MENU_ITEM_SELECTOR) ?? [])
    if (items.length === 0) {
      const controls = Array.from(menuEl.querySelectorAll?.(MENU_FORM_CONTROL_SELECTOR) ?? [])
        .filter(el => el.getAttribute?.('aria-hidden') !== 'true' && !el.closest?.('[hidden],[inert],[aria-hidden="true"]'))
      const idx = controls.indexOf(active)
      const next = idx < 0
        ? (event.shiftKey ? controls.length - 1 : 0)
        : idx + (event.shiftKey ? -1 : 1)
      if (next >= 0 && next < controls.length) {
        event.preventDefault()
        event.stopPropagation()
        controls[next].focus?.({ preventScroll: true })
        return true
      }
    } else {
      const inlineForm = active.closest?.('.bt-folder-mkdir')
      if (inlineForm) {
        const formControls = Array.from(inlineForm.querySelectorAll?.(MENU_FORM_CONTROL_SELECTOR) ?? [])
          .filter(el => el.getAttribute?.('aria-hidden') !== 'true' && !el.closest?.('[hidden],[inert],[aria-hidden="true"]'))
        const idx = formControls.indexOf(active)
        const next = idx < 0
          ? (event.shiftKey ? formControls.length - 1 : 0)
          : idx + (event.shiftKey ? -1 : 1)
        if (next >= 0 && next < formControls.length) {
          event.preventDefault()
          event.stopPropagation()
          formControls[next].focus?.({ preventScroll: true })
          return true
        }
      }
      if (!event.shiftKey && (active.tagName === 'INPUT' || active.tagName === 'TEXTAREA' || active.classList?.contains?.('bt-folder-mode-done'))) {
        const target = active.classList?.contains?.('bt-folder-mode-done')
          ? items.find(el => typeof active.compareDocumentPosition === 'function' && (active.compareDocumentPosition(el) & 4))
          : items[0]
        if (target) {
          event.preventDefault()
          event.stopPropagation()
          target.focus?.({ preventScroll: true })
          return true
        }
      }
    }
  }
  if (inMenu || inTrigger) {
    // Acquire a ref-counted inert lock synchronously before restoring trigger focus so
    // native Tab navigation cannot jump back into a leaving portal lingering in body,
    // while coordinating cleanly with `useModalFocusTrap` and rapid reopens.
    if (menuEl) onLockMenu?.(menuEl)
    const modal = triggerEl?.closest?.('[aria-modal="true"]:not([data-leaving]), [role="alertdialog"]:not([data-leaving])') ?? null
    if (modal && typeof document !== 'undefined') {
      const controls = collectFocusableControls([modal], document).filter(el => !menuEl?.contains?.(el))
      const idx = controls.indexOf(triggerEl)
      if (controls.length > 0 && idx >= 0) {
        const atBoundary = event.shiftKey ? idx === 0 : idx === controls.length - 1
        if (atBoundary) {
          event.preventDefault()
          event.stopPropagation()
          const wrapped = controls[event.shiftKey ? controls.length - 1 : 0]
          onDismiss()
          wrapped?.focus?.({ preventScroll: true })
          return true
        }
      }
    }
    restoreFocus(triggerEl)
  }
  onDismiss()
  return true
}

// A menu that opens under its trigger, or above when the window has no room below.
// A click outside, Escape, Tab, or scrolling the page or a trigger ancestor closes it.
export function useAnchoredMenu(minWidth = 240, align = 'right', onDismiss) {
  const [anchor, setAnchor] = useState(null)
  const [place, setPlace] = useState(null)
  const [shownPlace, leaving] = useLinger(place, MENU_EXIT_MS)
  const button = useRef(null)
  const menu = useRef(null)
  const tabInertElRef = useRef(null)
  const dismissRef = useRef(onDismiss)
  dismissRef.current = onDismiss
  const lockClosingMenu = useCallback((el) => {
    if (!el || tabInertElRef.current === el) return
    if (tabInertElRef.current) releaseInert(tabInertElRef.current)
    tabInertElRef.current = el
    acquireInert(el)
  }, [])
  const unlockClosingMenu = useCallback(() => {
    const prev = tabInertElRef.current
    if (!prev) return
    tabInertElRef.current = null
    releaseInert(prev)
  }, [])
  useLayoutEffect(() => registerPopupOwner(button, menu), [button, menu])
  const tick = useViewport(anchor !== null || Boolean(shownPlace))
  const isOpen = place !== null
  useLayoutEffect(() => {
    if (isOpen || !shownPlace) unlockClosingMenu()
  }, [isOpen, shownPlace, unlockClosingMenu])
  useLayoutEffect(() => () => unlockClosingMenu(), [unlockClosingMenu])
  const close = () => { setAnchor(null); setPlace(null) }
  const dismiss = (reason) => {
    close()
    dismissRef.current?.(reason)
  }
  useEffect(() => {
    if (!isOpen) return undefined
    syncModalFocusTraps()
    focusFirstMenuItem(menu.current)
    const onDown = (event) => {
      if (menu.current?.contains(event.target) || button.current?.contains(event.target)) return
      dismiss('outside')
    }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    const onTab = (event) => {
      handleMenuTab(menu.current, button.current, event, () => dismiss('tab'), lockClosingMenu)
    }
    const onScroll = ({ target }) => {
      if (target !== document && !(target instanceof Element)) return
      if (menu.current?.contains(target)) return
      if (target === document || target === document.scrollingElement || target.contains(button.current)) dismiss('scroll')
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keydown', onTab)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keydown', onTab)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [isOpen, lockClosingMenu])
  useEscape(() => { dismiss('escape'); restoreFocus(button.current) }, isOpen, { priority: ESCAPE_PRIORITY.MENU })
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
  const tabInertElRef = useRef(null)
  const lockClosingMenu = useCallback((el) => {
    if (!el || tabInertElRef.current === el) return
    if (tabInertElRef.current) releaseInert(tabInertElRef.current)
    tabInertElRef.current = el
    acquireInert(el)
  }, [])
  const unlockClosingMenu = useCallback(() => {
    const prev = tabInertElRef.current
    if (!prev) return
    tabInertElRef.current = null
    releaseInert(prev)
  }, [])
  useLayoutEffect(() => {
    if (isOpen) unlockClosingMenu()
  }, [isOpen, unlockClosingMenu])
  useLayoutEffect(() => () => unlockClosingMenu(), [unlockClosingMenu])
  const close = () => setOpen(false)
  useEffect(() => {
    if (!isOpen) return undefined
    syncModalFocusTraps()
    focusFirstMenuItem(menu.current)
    const onDown = (event) => { if (!root.current?.contains(event.target)) close() }
    const onKey = (event) => {
      stepMenuFocus(menu.current, event, button.current)
    }
    const onTab = (event) => {
      handleMenuTab(menu.current, button.current, event, close, lockClosingMenu)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('keydown', onTab)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('keydown', onTab)
    }
  }, [isOpen, lockClosingMenu])
  useEscape(() => { close(); restoreFocus(button.current) }, isOpen, { priority: ESCAPE_PRIORITY.MENU })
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
  const nodeRef = useRef(null)
  const setRef = useCallback((node) => {
    nodeRef.current = node
    if (typeof menuRef === 'function') menuRef(node)
    else if (menuRef && typeof menuRef === 'object') menuRef.current = node
  }, [menuRef])
  const hasPlace = Boolean(place)
  useLayoutEffect(() => {
    const node = nodeRef.current
    if (!leaving || !node) return undefined
    acquireInert(node)
    return () => releaseInert(node)
  }, [leaving, hasPlace])
  useScrollFade(scrollRef, { axis: 'y', active: hasPlace && !leaving })
  if (!place || typeof document === 'undefined') return null
  const up = place.bottom !== undefined
  const classes = ['bt-menu', up ? 'bt-menu-up' : '', className].filter(Boolean).join(' ')
  return createPortal(h('div', {
    ref: setRef,
    className: classes,
    role,
    'aria-label': label,
    'aria-hidden': leaving || undefined,
    'data-leaving': leaving ? '' : undefined,
    style: style ? { ...place, ...style } : place,
  }, h('div', { ref: scrollRef, className: 'bt-menu-scroll', role: 'none' }, children)), document.body)
}
