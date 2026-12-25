// Shared lightweight context menu and file-action helpers for deliverable file cards
// (`PresentedFiles` in `user-message.js` and `DeliverablesRow` in `app/ui/src/session-rare-rows.js`).
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { t } from '../i18n.js'
import { stepMenuFocus, useViewport, viewBottom } from '../motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../overlay-hooks.js'

export const OpenExternalFileIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

export function isRemoteBrowser() {
  if (typeof window === 'undefined' || !window.location) return false
  const { protocol, hostname } = window.location
  if ((protocol !== 'http:' && protocol !== 'https:') || !hostname) return false
  const lower = hostname.toLowerCase()
  return lower !== '127.0.0.1' && lower !== 'localhost' && lower !== '[::1]' && lower !== '::1'
}

export function copyDeliverablePath(path, actions) {
  if (typeof path !== 'string' || path === '') return
  const write = typeof navigator !== 'undefined' && typeof navigator.clipboard?.writeText === 'function'
    ? navigator.clipboard.writeText(path)
    : Promise.reject(new Error('clipboard unavailable'))
  void Promise.resolve(write).then(
    () => { actions?.notice?.(t('Copied')) },
    () => { actions?.notice?.(t('Copy failed')) },
  )
}

export function DeliverableContextMenu({ menu, onClose }) {
  const ref = useRef(null)
  const triggerRef = useRef(menu?.trigger ?? (typeof document === 'undefined' ? null : document.activeElement))
  triggerRef.current = menu?.trigger ?? triggerRef.current
  const [place, setPlace] = useState(() => ({ left: menu?.x ?? 0, top: menu?.y ?? 0 }))
  const tick = useViewport()

  const closeWithFocus = useCallback(() => {
    const prev = triggerRef.current
    onClose?.()
    if (prev && prev.isConnected !== false && typeof prev.focus === 'function') {
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => prev.focus())
      else prev.focus()
    }
  }, [onClose])

  useEscape(closeWithFocus, Boolean(menu), { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!menu || typeof window === 'undefined') return undefined
    const onDown = (event) => {
      if (!(event.target instanceof Element) || !event.target.closest('.dsb-deliverable-menu')) onClose?.()
    }
    const onKey = (event) => {
      stepMenuFocus(ref.current, event, triggerRef.current)
    }
    const onScroll = (event) => {
      if (ref.current?.contains?.(event.target)) return
      onClose?.()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey, true)
    window.addEventListener('scroll', onScroll, true)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey, true)
      window.removeEventListener('scroll', onScroll, true)
    }
  }, [menu, onClose])

  useLayoutEffect(() => {
    if (!menu) return
    const rawX = Number.isFinite(menu.x) ? menu.x : 0
    const rawY = Number.isFinite(menu.y) ? menu.y : 0
    const box = ref.current?.getBoundingClientRect?.()
    if (!box) {
      setPlace({ left: rawX, top: rawY })
      return
    }
    const vw = typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : 0
    const vh = Number.isFinite(viewBottom()) ? viewBottom() : 0
    const bw = Number.isFinite(box.width) ? box.width : 0
    const bh = Number.isFinite(box.height) ? box.height : 0
    setPlace({
      left: vw > 0 ? Math.max(8, Math.min(rawX, vw - bw - 8)) : Math.max(8, rawX),
      top: vh > 0 ? Math.max(8, Math.min(rawY, vh - bh - 8)) : Math.max(8, rawY),
    })
  }, [menu?.x, menu?.y, tick])

  if (!menu || !Array.isArray(menu.items) || menu.items.length === 0) return null
  const node = h('div', {
    ref,
    className: 'bt-menu dsb-deliverable-menu',
    role: 'menu',
    'aria-label': menu.name,
    style: place,
  },
  menu.items.map((item, idx) => (item.sep
    ? h('div', { key: `sep:${idx}`, className: 'bt-menu-sep', role: 'separator' })
    : h(Fragment, { key: item.key ?? idx },
      h('button', {
        type: 'button',
        role: 'menuitem',
        className: 'bt-menu-item',
        'data-deliverable-menu-action': item.key,
        onClick: () => {
          onClose?.()
          item.onClick?.()
        },
      },
      item.icon ? h(item.icon) : null,
      h('span', { className: 'bt-menu-label' }, item.label))))))

  return typeof document !== 'undefined' && document.body
    ? createPortal(node, document.body)
    : node
}
