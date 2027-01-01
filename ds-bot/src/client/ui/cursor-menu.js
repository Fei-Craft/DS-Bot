// Declarative portal context menu anchored at cursor coordinates (CursorMenu).
// Lives apart from popover.js and the ui/index.js barrel so right-click-only consumers
// do not pull anchored-menu / inline-menu carriers into the first-screen closure.
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { stepMenuFocus, useLinger, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'
import { registerPopupOwner } from '../popup-ownership.js'
import { useScrollFade } from './scroll-fade.js'

const CURSOR_MENU_EXIT_MS = 120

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

// Reuses the canonical `.bt-menu` / `.bt-menu-scroll` surface and exit linger, registers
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
  const [shownMenu, leaving] = useLinger(menu, CURSOR_MENU_EXIT_MS)
  const menuRef = useRef(null)
  const scrollRef = useRef(null)
  const ownerRef = useRef(null)
  const restoreRef = useRef(null)
  const lastTriggerRef = useRef(null)
  const dismissRef = useRef(onClose)
  dismissRef.current = onClose
  if (menu) ownerRef.current = menu.trigger ?? null
  useLayoutEffect(() => registerPopupOwner(ownerRef, menuRef), [])
  useScrollFade(scrollRef, { axis: 'y', active: Boolean(shownMenu) && !leaving })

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
      const target = event.target
      if (!target || menuRef.current?.contains?.(target)) return
      const owner = ownerRef.current
      const isRootScroll = typeof document !== 'undefined' && (target === document || target === document.scrollingElement)
      const isOwnerAncestor = Boolean(owner && typeof target.contains === 'function' && target.contains(owner))
      if (isRootScroll || isOwnerAncestor) closeMenu()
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
    if (!menu) {
      lastTriggerRef.current = null
      return
    }
    if (typeof document === 'undefined') return
    const triggerChanged = menu.trigger !== lastTriggerRef.current
    lastTriggerRef.current = menu.trigger ?? null
    const active = document.activeElement
    const insideMenu = Boolean(menuRef.current?.contains?.(active))
    if (triggerChanged || !insideMenu) {
      restoreRef.current = !insideMenu && isFocusableElement(active)
        ? active
        : (isFocusableElement(menu.trigger) ? menu.trigger : null)
    }
    const first = findFirstMenuItem(menuRef.current)
    if (first && typeof first.focus === 'function') first.focus()
    else if (menuRef.current && typeof menuRef.current.focus === 'function') menuRef.current.focus()
  }, [menu])

  if (!shownMenu || typeof document === 'undefined') return null
  const activePlace = place ?? fallbackCursorPlace(shownMenu)
  const classes = ['bt-menu', activePlace.bottom !== undefined ? 'bt-menu-up' : '', className].filter(Boolean).join(' ')
  const content = typeof children === 'function'
    ? children(shownMenu, { leaving, close: closeMenu })
    : children
  return createPortal(h('div', {
    ref: menuRef,
    className: classes,
    role,
    'aria-label': label ?? shownMenu.name,
    'data-leaving': leaving ? '' : undefined,
    tabIndex: -1,
    style: activePlace,
  }, h('div', { ref: scrollRef, className: 'bt-menu-scroll', role: 'none' }, content)), document.body)
}

export function DeliverableContextMenu({ menu, onClose }) {
  const activeMenu = menu && Array.isArray(menu.items) && menu.items.length > 0 ? menu : null
  return h(CursorMenu, {
    menu: activeMenu,
    onClose,
    className: 'dsb-deliverable-menu',
    measureKey: activeMenu?.items?.length,
  }, (shown, { leaving, close }) => shown.items.map((item, idx) => (item.sep
    ? h('div', { key: `sep:${idx}`, className: 'bt-menu-sep', role: 'separator' })
    : h(Fragment, { key: item.key ?? idx },
      h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'bt-menu-item',
        'data-deliverable-menu-action': item.key,
        onClick: () => {
          if (leaving) return
          close()
          item.onClick?.()
        },
      },
      item.icon ? (typeof item.icon === 'function' ? h(item.icon) : item.icon) : null,
      h('span', { className: 'bt-menu-label' }, item.label))))))
}
