// Sidebar quota surfaces: a fixed 52px inline reading for a Bot row, a 64px slot
// for the Main Bot tile, and the shared QuotaStrip detail popover. The store in
// quota-store.js is route-keyed so only the matching row re-renders on a change.
import { createElement as h, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { createPortal } from 'react-dom'
import { AgentLogo } from './agent-cards.js'
import { t } from './i18n.js'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { QuotaStrip, formatPlanBadge, quotaTone, windowLabel } from './quota-strip.js'
import { HOVER_TIMING, createHoverGroup, useHoverIntent } from './ui/hover.js'
import { getSidebarQuotaState, isSidebarQuotaRoute, startSidebarQuotaSync, subscribeSidebarQuota } from './quota-store.js'
import { splitProfileRoute } from '../shared/agent-routes.js'

export function useSidebarQuota(route) {
  const subscribe = useCallback(listener => subscribeSidebarQuota(route, listener), [route])
  const getSnapshot = useCallback(() => getSidebarQuotaState(route), [route])
  return useSyncExternalStore(subscribe, getSnapshot)
}

// Runs only while the wide sidebar is visible: starts the controlled cachedOnly
// reconcile plus the timed warm queue and stops when the column hides or unmounts.
export function useSidebarQuotaSync(routes, active) {
  const key = useMemo(() => (routes ?? []).join('\u0000'), [routes])
  useEffect(() => {
    if (!active) return undefined
    if ((routes ?? []).length === 0) return undefined
    return startSidebarQuotaSync(routes)
  }, [active, key])
}

const WINDOW_RANK = { '5h': 0, weekly: 1, monthly: 2 }

const windowRank = (entry) => {
  const window = typeof entry?.window === 'string' ? entry.window.toLowerCase() : ''
  return Object.hasOwn(WINDOW_RANK, window) ? WINDOW_RANK[window] : 3
}

// The tightest window of a view: smallest remainingFraction, ties by 5h → weekly →
// monthly. Disabled/unknown windows do not compete; a null value never reads as 0%.
export function tightestSidebarQuotaWindow(view) {
  if (!view || view.status !== 'ok' || !Array.isArray(view.groups)) return null
  let best = null
  for (const group of view.groups) {
    for (const entry of group?.windows ?? []) {
      if (entry?.disabled === true) continue
      const fraction = entry?.remainingFraction
      if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue
      if (best === null || fraction < best.fraction || (fraction === best.fraction && windowRank(entry) < windowRank(best.entry))) {
        best = { entry, fraction, rank: windowRank(entry) }
      }
    }
  }
  return best
}

// What the 52px/64px slot shows for a route state: null hides the whole slot (the
// three "no quota" shapes), otherwise a tone, width and short text.
export function sidebarQuotaSlotModel(state) {
  const view = state?.view ?? null
  const meta = state?.meta ?? null
  if (view?.status === 'unsupported') return null
  if (meta !== null && (meta.exists === false || meta.reason === 'no-capability')) return null
  if (view === null) {
    if (meta !== null && meta.warmable === false) return null
    return { tone: 'muted', text: '—', width: 0, aria: null }
  }
  if (view.status === 'error') return { tone: 'muted', text: '—', width: 0, aria: null }
  if (view.status !== 'ok') return null
  const best = tightestSidebarQuotaWindow(view)
  if (best !== null) {
    const pct = Math.round(best.fraction * 100)
    return {
      tone: quotaTone(best.fraction, false),
      text: `${pct}%`,
      width: Math.round(best.fraction * 100),
      aria: `${windowLabel(best.entry)} ${pct}%`,
    }
  }
  const hasWindows = (view.groups ?? []).some(group => (group?.windows?.length ?? 0) > 0)
  if (!hasWindows) return null
  return { tone: 'muted', text: '—', width: 0, aria: null }
}

export function sidebarQuotaAriaLabel(state) {
  const model = sidebarQuotaSlotModel(state)
  if (model === null) return null
  return model.aria ?? t('Quota unavailable')
}

// Can the detail popover open? Only for a view with something to say: an OK view
// with windows, or a failed read. Unsupported and "no quota" shapes stay silent.
export function sidebarQuotaCanOpen(view) {
  if (!view) return false
  if (view.status === 'error') return true
  if (view.status !== 'ok') return false
  return (view.groups ?? []).some(group => (group?.windows?.length ?? 0) > 0)
}

const ENGINE_NAMES = {
  'local-claude-code': 'Claude Code',
  'local-codex-cli': 'Codex CLI',
  'local-grok-cli': 'Grok CLI',
  'local-antigravity': 'Antigravity',
}

export function sidebarQuotaEngineName(route) {
  const base = splitProfileRoute(route)?.baseRoute ?? route
  return ENGINE_NAMES[base] ?? base
}

export function SidebarQuotaSlot({ route, variant = 'row' }) {
  const state = useSidebarQuota(route)
  if (!isSidebarQuotaRoute(route)) return null
  const model = sidebarQuotaSlotModel(state)
  if (model === null) return null
  const className = variant === 'tile' ? 'bt-la-q-meter bt-sq bt-sq-tile' : 'bt-la-q-meter bt-sq'
  return h('span', { className, 'data-tone': model.tone, 'aria-hidden': 'true' },
    h('span', { className: 'bt-la-q-track' },
      h('span', { className: 'bt-la-q-fill', style: { width: `${model.width}%` } })),
    h('span', { className: 'bt-la-q-pct' }, model.text))
}

const SIDEBAR_QUOTA_HOVER_GROUP = createHoverGroup()
const POPOVER_MAX_WIDTH = 360
const POPOVER_MAX_HEIGHT = 340

export function sidebarQuotaPopoverPlace(rect) {
  if (!rect || (rect.width === 0 && rect.height === 0)) return { style: { left: 12, top: 12 }, side: 'bottom' }
  const vw = typeof window === 'undefined' ? 1280 : window.innerWidth
  const vh = typeof window === 'undefined' ? 800 : window.innerHeight
  const width = Math.max(0, Math.min(POPOVER_MAX_WIDTH, vw - 24))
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

function sidebarQuotaHead(route, view) {
  const split = splitProfileRoute(route)
  const plan = formatPlanBadge(view?.planType)
  return h('div', { className: 'bt-sq-head' },
    h(AgentLogo, { route, name: sidebarQuotaEngineName(route), size: 16, className: 'bt-sq-logo' }),
    h('span', { className: 'bt-sq-engine' }, sidebarQuotaEngineName(route)),
    split ? h('span', { className: 'bt-sq-account' }, `@${split.profileId}`) : null,
    plan || view?.stale === true
      ? h('span', { className: 'bt-la-q-meta' },
        plan ? h('span', { className: 'bt-la-q-plan' }, plan) : null,
        view?.stale === true
          ? h('span', { className: 'bt-la-q-stale', title: t('Refresh failed — showing cached data') }, t('Cached'))
          : null)
      : null)
}

// Hover intent + the one shared sidebar hover group. The popover is portalled to
// document.body (the sidebar list clips overflow) and uses the existing .bt-la-q-pop
// shell — never onRefresh, so no refresh/retry button can appear in the sidebar.
export function useSidebarQuotaHover(route, anchorRef) {
  const state = useSidebarQuota(route)
  const [place, setPlace] = useState(null)
  const popId = useId()
  const popRef = useRef(null)
  const canOpen = sidebarQuotaCanOpen(state.view)
  const open = place !== null && canOpen

  const hover = useHoverIntent({
    group: SIDEBAR_QUOTA_HOVER_GROUP,
    openDelay: HOVER_TIMING.CARD_OPEN_MS,
    closeDelay: HOVER_TIMING.CARD_LEAVE_MS,
    disabled: !canOpen,
    onOpen: () => {
      const rect = anchorRef.current?.getBoundingClientRect?.()
      setPlace(sidebarQuotaPopoverPlace(rect))
    },
    onClose: () => setPlace(null),
  })

  const closeNow = useCallback(() => {
    hover.closeNow('close', { cool: false })
    setPlace(null)
  }, [hover])

  useEscape(closeNow, open, { priority: ESCAPE_PRIORITY.ISLAND })

  useEffect(() => {
    if (!open || typeof window === 'undefined' || typeof window.addEventListener !== 'function') return undefined
    const onScroll = (event) => {
      const target = event?.target
      if (popRef.current && typeof popRef.current.contains === 'function' && popRef.current.contains(target)) return
      closeNow()
    }
    const onResize = () => closeNow()
    window.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', onResize)
    return () => {
      window.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', onResize)
    }
  }, [open, closeNow])

  const popover = open
    ? (typeof document !== 'undefined' && document.body ? createPortal(h('div', {
      ref: popRef,
      id: popId,
      className: 'bt-la-q-pop',
      'data-side': place.side,
      role: 'region',
      'aria-label': t('Quotas'),
      style: place.style,
      onMouseEnter: (event) => { event?.stopPropagation?.(); hover.cancelClose() },
      onMouseLeave: (event) => { event?.stopPropagation?.(); hover.scheduleClose() },
    }, h('div', { className: 'bt-la-q-body' },
      sidebarQuotaHead(route, state.view),
      h(QuotaStrip, { result: state.view, loading: false, compact: true, hideMeta: true }))), document.body) : null)
    : null

  return {
    state,
    canOpen,
    open,
    popover,
    popId,
    onMouseEnter: () => hover.scheduleOpen(false),
    onMouseLeave: () => hover.scheduleClose(),
    onFocus: (event) => { if (event?.target?.matches?.(':focus-visible')) hover.openNow('focus') },
    onBlur: () => hover.closeNow('blur', { cool: false }),
  }
}
