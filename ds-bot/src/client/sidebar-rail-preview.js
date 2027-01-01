import * as React from 'react'
import * as ReactDOM from 'react-dom'
import { AgentBadge } from './agent-badge.js'
import { noHover, useLinger, viewBottom } from './motion.js'
import { ESCAPE_PRIORITY, settingsOwnsKeyboard, topEscapePriority } from './overlay-hooks.js'
import { createHoverGroup, HOVER_TIMING, TIP_EXIT_MS, useHoverIntent } from './ui/hover.js'

const FADE_MS = TIP_EXIT_MS
const EDGE = 8
const CARD_WIDTH = 250
export function SidebarRailPreview({ columnRef }) {
  const [active, setActive] = React.useState(null)
  const [shown, leaving] = useLinger(active, FADE_MS)
  const id = React.useId()
  const card = React.useRef(null)
  const handlers = React.useRef(null)
  const [group] = React.useState(() => createHoverGroup())
  const hover = useHoverIntent({
    group,
    openDelay: HOVER_TIMING.CARD_OPEN_MS,
    onOpen: () => handlers.current?.open(),
    onClose: reason => { if (reason === 'leave') handlers.current?.hide() },
  })
  React.useEffect(() => {
    const column = columnRef.current
    if (!column) return undefined
    let anchor = null
    let input = null
    const view = column.ownerDocument.defaultView
    let visible = null
    const rowAt = eventTarget => {
      const row = eventTarget instanceof Element ? eventTarget.closest('[data-rail-preview]') : null
      return row && column.contains(row) ? row : null
    }
    const restoreTitle = () => {
      observer.disconnect()
      const data = visible?.getAttribute('data-rail-preview')
      if (data) {
        const { name, title } = JSON.parse(data)
        visible.title = title ?? name
      }
    }
    const hide = () => {
      restoreTitle()
      overlayObserver.disconnect()
      anchor = null
      input = null
      if (visible) setActive(null)
      visible = null
    }
    const close = () => {
      hover.closeNow('dismiss')
      hide()
    }
    const overlayOpen = () => !settingsOwnsKeyboard(null, column.ownerDocument)
      || Array.from(column.ownerDocument.querySelectorAll('[role="menu"]')).some(menu =>
        !menu.closest('[data-leaving],[hidden]') && menu.getClientRects().length > 0)
    // A dialog or context menu can mount without moving focus. Observe only while a rail hover
    // or focus preview is pending or visible, and cancel any delayed open.
    const railOverlaySelector = '[aria-modal="true"],[role="alertdialog"],[role="menu"]'
    const containsRailOverlay = node => node.nodeType === 1 &&
      (node.matches(railOverlaySelector) || node.querySelector(railOverlaySelector))
    const overlayObserver = new view.MutationObserver(records => {
      // Streamed text changes cannot introduce a dialog or menu.
      const relevant = records.some(record => record.type === 'attributes'
        ? containsRailOverlay(record.target)
        : Array.from(record.addedNodes).some(containsRailOverlay))
      if (relevant && overlayOpen()) close()
    })
    const refresh = () => {
      const row = anchor
      const data = row?.getAttribute('data-rail-preview')
      if (!data || !column.contains(row)) { close(); return }
      if (row.title !== '') row.title = ''
      // Reordering siblings can move an unchanged row under keyboard focus.
      const top = row.getBoundingClientRect().top
      setActive(old => old?.row === row && old.data === data && old.top === top ? old : { row, data, top })
    }
    const observer = new view.MutationObserver(refresh)
    const open = () => {
      if (!anchor || !column.contains(anchor) || overlayOpen()) { close(); return }
      restoreTitle()
      visible = anchor
      // Only the displayed row needs live updates; the column observation detects its removal.
      observer.observe(anchor, { attributeFilter: ['data-rail-preview', 'title'] })
      observer.observe(column, { childList: true, subtree: true })
      refresh()
    }
    handlers.current = { open, hide }
    const choose = (row, source) => {
      if (overlayOpen()) { close(); return }
      if (row === anchor && (source === input || source === 'pointer')) {
        hover.cancelClose()
        return
      }
      hover.closeNow('switch')
      anchor = row
      input = source
      overlayObserver.observe(column.ownerDocument.body, {
        childList: true, subtree: true, attributes: true,
        attributeFilter: ['aria-modal', 'role', 'data-leaving', 'hidden'],
      })
      if (source === 'keyboard') hover.openNow('pin')
      else hover.scheduleOpen()
    }
    const enter = (event) => {
      const row = rowAt(event.target)
      if (!noHover() && event.pointerType !== 'touch' && row && row !== rowAt(event.relatedTarget)) choose(row, 'pointer')
    }
    const leave = (event) => {
      if (input !== 'pointer' || rowAt(event.target) !== anchor || rowAt(event.relatedTarget)) return
      // Bridge only the gap between rows, never a pending first hover.
      if (visible && event.relatedTarget instanceof view.Node && column.contains(event.relatedTarget)) {
        hover.scheduleClose(HOVER_TIMING.GROUP_GAP_MS)
      } else close()
    }
    const focus = (event) => {
      if (overlayOpen()) { close(); return }
      const row = rowAt(event.target)
      if (row?.matches(':focus-visible')) choose(row, 'keyboard')
      else if (input === 'keyboard') close()
    }
    const blur = (event) => {
      // Let focusin switch rows without starting the tooltip's exit animation.
      if (input === 'keyboard' && rowAt(event.target) === anchor && !rowAt(event.relatedTarget)) close()
    }
    const cancelPending = (event) => {
      if (event.key !== 'Escape' || event.isComposing || event.keyCode === 229 || event.defaultPrevented) return
      if (!visible || overlayOpen()) { close(); return }
      // Check the live row synchronously, even between a close and React's next commit.
      if (topEscapePriority() >= ESCAPE_PRIORITY.INLINE_ACTION) return
      event.preventDefault()
      event.stopPropagation()
      close()
    }
    const controller = new view.AbortController()
    const { signal } = controller
    const capture = { signal, capture: true }
    column.addEventListener('pointerover', enter, { signal })
    column.addEventListener('pointerout', leave, { signal })
    column.addEventListener('focusout', blur, { signal })
    document.addEventListener('focusin', focus, { signal })
    view.addEventListener('keydown', cancelPending, capture)
    document.addEventListener('pointerdown', close, capture)
    document.addEventListener('click', close, capture)
    // Streaming chat can scroll independently without moving the fixed rail.
    window.addEventListener('scroll', ({ target }) => {
      const movesAnchor = anchor && target?.contains?.(anchor)
      if (movesAnchor && input === 'keyboard' && document.activeElement === anchor) {
        if (visible) refresh()
        return
      }
      if (target === window || target === column.ownerDocument || movesAnchor) close()
    }, { ...capture, passive: true })
    window.addEventListener('resize', close, { signal })
    window.addEventListener('blur', close, { signal })
    window.visualViewport?.addEventListener('scroll', close, { signal })
    window.visualViewport?.addEventListener('resize', close, { signal })
    // A desktop rail can receive focus or hover while its preview chunk loads.
    const focused = rowAt(document.activeElement)
    if (focused?.matches(':focus-visible')) choose(focused, 'keyboard')
    else if (!noHover()) {
      const hovered = column.querySelector('[data-rail-preview]:hover')
      if (hovered) choose(hovered, 'pointer')
    }
    return () => {
      controller.abort()
      hover.closeNow('unmount')
      restoreTitle()
      overlayObserver.disconnect()
      handlers.current = null
      group.reset()
    }
  }, [columnRef, group, hover])

  const row = active?.row
  React.useLayoutEffect(() => {
    if (!row) return undefined
    row.setAttribute('aria-describedby', id)
    return () => row.removeAttribute('aria-describedby')
  }, [row, id])

  React.useLayoutEffect(() => {
    if (!shown || !card.current || !columnRef.current) return
    const viewport = document.documentElement
    const column = columnRef.current.getBoundingClientRect()
    const anchor = shown.row.getBoundingClientRect()
    const left = Math.min(column.right + EDGE, viewport.clientWidth - EDGE)
    const surface = card.current
    surface.style.left = `${left}px`
    surface.style.width = `${Math.min(CARD_WIDTH, viewport.clientWidth - left - EDGE)}px`
    const height = surface.offsetHeight
    const top = (anchor.top + anchor.bottom - height) / 2
    surface.style.top = `${Math.max(EDGE, Math.min(top, viewBottom() - height - EDGE))}px`
  }, [shown, columnRef])

  if (!shown) return null
  const { name, detail, text, tone, labelled, engine } = JSON.parse(shown.data)
  const h = React.createElement
  return ReactDOM.createPortal(h('div', {
    ref: card, id, role: 'tooltip', className: 'bt-rail-preview', 'data-tone': tone,
    'data-leaving': leaving || undefined, 'aria-hidden': leaving || undefined,
  },
  h('div', { className: 'bt-rail-preview-heading' },
    h('span', { className: 'bt-rail-preview-dot', 'aria-hidden': true }),
    h('strong', { 'aria-hidden': true }, name),
    engine ? h(AgentBadge, { engine }) : null),
  detail ? h('div', { className: 'bt-rail-preview-detail' }, detail) : null,
  text ? h('div', { className: 'bt-rail-preview-text', 'aria-hidden': labelled || undefined }, text) : null), document.body)
}

export const SIDEBAR_RAIL_PREVIEW_CSS = `
.bt-rail-preview{position:fixed;z-index:var(--bt-z-palette);pointer-events:none;box-sizing:border-box;max-height:calc(100dvh - ${EDGE * 2}px);overflow:hidden;padding:10px 12px;border-radius:12px;border:.5px solid var(--bt-line-2);background:var(--bt-card);color:var(--bt-ink);box-shadow:var(--bt-glass-shadow);font-family:var(--bt-font);animation:bt-rail-preview-in ${FADE_MS}ms ease-out}
.bt-rail-preview[data-leaving]{z-index:var(--bt-z-float);animation:bt-rail-preview-out ${FADE_MS}ms ease-in forwards}
.bt-rail-preview-heading{display:flex;align-items:center;gap:6px;font-size:13px;line-height:18px}
.bt-rail-preview-heading strong{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600}
.bt-rail-preview-dot{flex:none;width:6px;height:6px;border-radius:999px;background:var(--bt-ink-3)}
.bt-rail-preview[data-tone=wait] .bt-rail-preview-dot{background:var(--bt-warn)}
.bt-rail-preview[data-tone=working] .bt-rail-preview-dot{background:var(--bt-green)}
.bt-rail-preview-detail{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:var(--bt-ink-2)}
.bt-rail-preview-text{display:-webkit-box;-webkit-box-orient:vertical;-webkit-line-clamp:2;overflow:hidden;overflow-wrap:anywhere;margin-top:4px;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-rail-preview[data-tone=wait] .bt-rail-preview-text{color:var(--bt-warn)}
@keyframes bt-rail-preview-in{from{opacity:0}}
@keyframes bt-rail-preview-out{to{opacity:0}}
@media (prefers-reduced-motion:reduce){.bt-rail-preview,.bt-rail-preview[data-leaving]{animation:none}}
body[data-bt-effects=off] .bt-rail-preview{animation:none}
`
