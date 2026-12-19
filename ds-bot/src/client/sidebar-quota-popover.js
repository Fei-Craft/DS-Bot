// Lazy detail popover for the sidebar quota slot. Kept out of the eager chunk:
// quota-strip.js, AgentLogo and the scroll-fade hook only load when a pointer
// (or keyboard focus) asks for the popover.
import { createElement as h, useRef } from 'react'
import { createPortal } from 'react-dom'
import { AgentLogo } from './agent-cards.js'
import { QuotaStrip } from './quota-strip.js'
import { useScrollFade } from './ui/scroll-fade.js'
import { t } from './i18n.js'

const QUOTA_PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

function splitQuotaRoute(route) {
  if (typeof route !== 'string') return null
  const at = route.indexOf('@')
  if (at <= 0 || route.indexOf('@', at + 1) !== -1) return null
  const baseRoute = route.slice(0, at)
  const profileId = route.slice(at + 1)
  if (!QUOTA_PROFILE_ID_RE.test(profileId)) return null
  return { baseRoute, profileId }
}

function formatPlanBadge(planType) {
  if (typeof planType !== 'string' || planType.trim() === '') return null
  const raw = planType.trim().replace(/_/g, ' ')
  return raw.charAt(0).toUpperCase() + raw.slice(1)
}

const ENGINE_NAMES = {
  'local-claude-code': 'Claude Code',
  'local-codex-cli': 'Codex CLI',
  'local-grok-cli': 'Grok CLI',
  'local-antigravity': 'Antigravity',
}

function sidebarQuotaEngineName(route) {
  const base = splitQuotaRoute(route)?.baseRoute ?? route
  return ENGINE_NAMES[base] ?? base
}

const POPOVER_MAX_WIDTH = 360
const POPOVER_MAX_HEIGHT = 340

export function sidebarQuotaPopoverPlace(rect) {
  if (!rect || (rect.width === 0 && rect.height === 0)) return { style: { left: 12, top: 12 }, side: 'bottom' }
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth
  const vh = typeof window === 'undefined' ? 800 : window.innerHeight
  const width = Math.max(0, Math.min(POPOVER_MAX_WIDTH, vw - 24))
  if (vw - rect.right - 8 >= 372) {
    const maxHeight = Math.min(POPOVER_MAX_HEIGHT, Math.max(0, vh - 24))
    const top = Math.max(12, Math.min(rect.top, vh - maxHeight - 12))
    return { style: { left: rect.right + 8, top, maxHeight }, side: 'right' }
  }
  const desiredLeft = rect.right - width - 16
  const left = Math.max(12, Math.min(desiredLeft, Math.max(12, vw - width - 12)))
  const below = Math.max(0, vh - rect.bottom)
  const above = Math.max(0, rect.top)
  const needed = 220
  const openBelow = below >= needed || below >= above
  const avail = openBelow ? below : above
  const maxHeight = Math.min(POPOVER_MAX_HEIGHT, Math.max(0, Math.floor(avail - 16)))
  return openBelow
    ? { style: { left, top: rect.bottom + 6, maxHeight }, side: 'bottom' }
    : { style: { left, bottom: vh - rect.top + 6, maxHeight }, side: 'top' }
}

function sidebarQuotaHead(route, view, titleText) {
  const split = splitQuotaRoute(route)
  const plan = formatPlanBadge(view?.planType)
  return h('div', { className: 'bt-sq-head-wrap' },
    titleText ? h('div', { className: 'bt-sq-title' }, titleText) : null,
    h('div', { className: 'bt-sq-head' },
      h(AgentLogo, { route, name: sidebarQuotaEngineName(route), size: 16, className: 'bt-sq-logo' }),
      h('span', { className: 'bt-sq-engine' }, sidebarQuotaEngineName(route)),
      split ? h('span', { className: 'bt-sq-account' }, `@${split.profileId}`) : null,
      plan || view?.stale === true
        ? h('span', { className: 'bt-la-q-meta' },
          plan ? h('span', { className: 'bt-la-q-plan' }, plan) : null,
          view?.stale === true
            ? h('span', { className: 'bt-la-q-stale', title: t('Refresh failed — showing cached data') }, t('Cached'))
            : null)
        : null))
}

export function SidebarQuotaPopover({ route, view, place, popRef, titleText = '', onMouseEnter, onMouseLeave, onPointerDown, onMouseDown }) {
  const bodyRef = useRef(null)
  useScrollFade(bodyRef, { axis: 'y', active: true })
  // The popover is a portal in the DOM but stays inside the row <button> in the
  // React tree: without stopping them here, a click bubbles into the row's
  // openSession and a right-click opens the Bot menu while the user only meant
  // to select text on the card.
  const stop = event => event.stopPropagation()
  // dragstart bubbles through the React portal into a draggable row's
  // onDragStart. Selecting text (or pressing on the logo) must not reorder the row.
  const stopDrag = event => { event.preventDefault?.(); event.stopPropagation() }
  return createPortal(h('div', {
    ref: popRef,
    id: 'bt-sq-pop',
    className: 'bt-la-q-pop',
    'data-side': place.side,
    role: 'region',
    'aria-label': t('Quotas'),
    style: place.style,
    onClick: stop,
    onContextMenu: stop,
    onDragStart: stopDrag,
    onMouseEnter,
    onMouseLeave,
    onPointerDown,
    onMouseDown,
  }, h('div', { ref: bodyRef, className: 'bt-la-q-body' },
    sidebarQuotaHead(route, view, titleText),
    h(QuotaStrip, { result: view, loading: false, compact: true, hideMeta: true }))), document.body)
}
