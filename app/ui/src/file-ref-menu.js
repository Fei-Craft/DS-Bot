// Pointer-anchored context menu for a chat file-reference chip (`button.dsb-file-ref`).
// Presentation only: the owner freezes `target`, performs the reveal call, and closes the
// menu by clearing it. Reuses the canonical `PopoverMenu` carrier and its `.bt-menu` chrome,
// which is themed entirely through `--bt-*` variables, so light and dark match the app.
import { createElement as h, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { FolderIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { stepMenuFocus } from '../../../ds-bot/src/client/motion.js'
import { ESCAPE_PRIORITY, useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { PopoverMenu } from '../../../ds-bot/src/client/ui/popover.js'

const EDGE = 8
const FALLBACK_SIZE = { width: 200, height: 48 }
const ACTIVATION_KEYS = new Set(['Enter', ' ', 'Spacebar'])
const MENU_ITEM = '[role="menuitem"]'

// The visible viewport, mirroring `viewBottom()` (an on-screen keyboard shrinks the visual
// viewport, not `innerHeight`), paired with `layoutHeight` because `position: fixed` `bottom`
// is measured from the layout viewport bottom (`window.innerHeight`) rather than `visualViewport`.
function viewportSize() {
  if (typeof window === 'undefined') return { width: 1280, height: 800, layoutHeight: 800 }
  const visual = window.visualViewport
  const rawLayoutHeight = Number.isFinite(window.innerHeight) && window.innerHeight > 0 ? window.innerHeight : null
  const width = Number.isFinite(visual?.width) && visual.width > 0 ? visual.width : window.innerWidth
  const rawHeight = Number.isFinite(visual?.height) && visual.height > 0
    ? visual.height + (Number.isFinite(visual.offsetTop) ? visual.offsetTop : 0)
    : rawLayoutHeight
  const height = Number.isFinite(rawHeight) && rawHeight > 0 ? rawHeight : 800
  return {
    width: Number.isFinite(width) && width > 0 ? width : 1280,
    height,
    layoutHeight: rawLayoutHeight ?? height,
  }
}

// Reads the menu's unscaled layout size. Prefers transform-invariant offsetWidth / offsetHeight so
// the `.bt-menu` open animation (`scale(.96)`) never under-measures it and eats the edge margin;
// falls back to getBoundingClientRect() only when a host reports no offset metrics.
function measuredSize(node) {
  const width = node?.offsetWidth
  const height = node?.offsetHeight
  if (width > 0 && height > 0) return { width, height }
  const rect = typeof node?.getBoundingClientRect === 'function' ? node.getBoundingClientRect() : null
  return {
    width: width || rect?.width || FALLBACK_SIZE.width,
    height: height || rect?.height || FALLBACK_SIZE.height,
  }
}

// Top-left at the pointer, clamped inside the window. A menu pushed back past the pointer
// anchors to the opposite corner and lifts, so the open animation still grows from the click.
function placeAt(x, y, size) {
  const { width: viewWidth, height: viewHeight, layoutHeight } = viewportSize()
  const pointerX = Number.isFinite(x) ? x : EDGE
  const pointerY = Number.isFinite(y) ? y : EDGE
  const left = Math.round(Math.min(Math.max(EDGE, pointerX), Math.max(EDGE, viewWidth - size.width - EDGE)))
  const top = Math.round(Math.min(Math.max(EDGE, pointerY), Math.max(EDGE, viewHeight - size.height - EDGE)))
  const origin = `${top < pointerY ? 'bottom' : 'top'} ${left < pointerX ? 'right' : 'left'}`
  return top < pointerY
    ? { left, bottom: Math.max(EDGE, Math.round(layoutHeight - top - size.height)), '--bt-origin': origin }
    : { left, top, '--bt-origin': origin }
}

// Escape hands focus back to the chip it came from, but only while that chip is still mounted.
function restoreFocus(trigger) {
  if (typeof trigger?.focus !== 'function') return
  const attached = trigger.isConnected ?? (typeof document !== 'undefined' && document.contains?.(trigger) === true)
  if (attached !== true) return
  trigger.focus({ preventScroll: true })
}

function revealFileRef(target, notice) {
  if (!target || typeof target.path !== 'string' || target.path === '' || typeof target.sessionId !== 'string' || target.sessionId === '') {
    return
  }
  const notifyFail = () => { notice?.(t('Could not reveal this file')) }
  const payload = {
    sessionId: target.sessionId,
    path: target.path,
    action: 'reveal',
    ...(target.botId ? { botId: target.botId } : {}),
  }
  let pending
  try {
    pending = Promise.resolve(call('workspace-open', payload))
  } catch {
    notifyFail()
    return
  }
  void pending.then((res) => {
    if (!res || res.ok !== true) notifyFail()
  }, notifyFail)
}

/**
 * `FileRefMenu({ target, onReveal, onNotice, onClose })` — the one-item "Show in folder" menu opened by
 * right-clicking a file chip. `target` is `null` (nothing rendered) or the frozen
 * `{ x, y, path, sessionId, botId?, trigger? }` the pointer opened it at. Activating the item
 * calls `onReveal(target)` (or the default `workspace-open` reveal when omitted) and then `onClose()`.
 */
export function FileRefMenu({ target, onReveal, onNotice, onClose }) {
  const menuRef = useRef(null)
  const itemRef = useRef(null)
  const firedRef = useRef(false)
  const [size, setSize] = useState(null)
  const targetRef = useRef(target)
  targetRef.current = target
  const revealRef = useRef(onReveal)
  revealRef.current = onReveal
  const noticeRef = useRef(onNotice)
  noticeRef.current = onNotice
  const closeRef = useRef(onClose)
  closeRef.current = onClose

  const open = Boolean(target)

  const close = useCallback(() => { closeRef.current?.() }, [])

  // One reveal per opened menu: a keyboard activation and the native click it may also
  // produce must never fire twice.
  const activate = useCallback(() => {
    if (firedRef.current) return
    firedRef.current = true
    try {
      if (typeof revealRef.current === 'function') revealRef.current(targetRef.current)
      else revealFileRef(targetRef.current, noticeRef.current)
    } finally {
      closeRef.current?.()
    }
  }, [])

  const place = useMemo(
    () => (target ? placeAt(target.x, target.y, size ?? FALLBACK_SIZE) : null),
    [target, size],
  )

  // Focus the item as soon as the menu commits, and re-arm the one-shot guard per target.
  useLayoutEffect(() => {
    if (!target) return
    firedRef.current = false
    const item = itemRef.current ?? menuRef.current?.querySelector?.(MENU_ITEM)
    item?.focus?.({ preventScroll: true })
  }, [target])

  // Measure the committed menu once so the clamp uses its real size instead of the estimate.
  useLayoutEffect(() => {
    if (!target) return
    const next = measuredSize(menuRef.current)
    setSize(current => (current && current.width === next.width && current.height === next.height ? current : next))
  }, [target, place])

  useEscape(() => {
    const trigger = targetRef.current?.trigger
    close()
    restoreFocus(trigger)
  }, open, { priority: ESCAPE_PRIORITY.MENU })

  useEffect(() => {
    if (!open || typeof window === 'undefined') return undefined
    const inside = node => Boolean(node) && menuRef.current?.contains?.(node) === true
    const onPointerDown = (event) => { if (!inside(event?.target)) close() }
    const onScroll = (event) => { if (!inside(event?.target)) close() }
    const onKeyDown = (event) => {
      if (stepMenuFocus(menuRef.current, event)) return
      if (!ACTIVATION_KEYS.has(event?.key)) return
      const active = typeof document === 'undefined' ? null : document.activeElement
      if (!inside(active)) return
      event.preventDefault?.()
      event.stopPropagation?.()
      activate()
    }
    window.addEventListener('pointerdown', onPointerDown, true)
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', close)
    window.addEventListener('blur', close)
    window.addEventListener('keydown', onKeyDown, true)
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true)
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', close)
      window.removeEventListener('blur', close)
      window.removeEventListener('keydown', onKeyDown, true)
    }
  }, [open, close, activate])

  if (!target) return null

  return h(PopoverMenu, {
    menuRef,
    place,
    label: t('Show in folder'),
    className: 'dsb-file-ref-menu',
  }, h('button', {
    ref: itemRef,
    type: 'button',
    role: 'menuitem',
    className: 'bt-menu-item',
    'data-file-ref-action': 'reveal',
    onClick: activate,
  }, h(FolderIcon), h('span', { className: 'bt-menu-label' }, t('Show in folder'))))
}
