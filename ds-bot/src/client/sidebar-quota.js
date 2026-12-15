// Sidebar quota surfaces: a fixed 52px inline reading for a Bot row and a 64px
// slot for the Main Bot tile. The detail popover is a lazy chunk — the first
// load only carries this light module and quota-store.js.
import { createElement as h, useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ESCAPE_PRIORITY, useEscape } from './overlay-hooks.js'
import { HOVER_TIMING, createHoverGroup, useHoverIntent } from './ui/hover.js'
import { getSidebarQuotaState, isSidebarQuotaBlocked, isSidebarQuotaRoute, subscribeSidebarQuota } from './quota-store.js'
import { quotaTone, windowLabel } from './quota-model.js'

export function useSidebarQuota(route) {
  return useSyncExternalStore(
    listener => subscribeSidebarQuota(route, listener),
    () => getSidebarQuotaState(route),
  )
}

// Runs only while the wide sidebar is visible: starts the controlled cachedOnly
// reconcile plus the timed warm queue and stops when the column hides or unmounts.
export function useSidebarQuotaSync(routes, active) {
  useEffect(() => {
    if (!active) return undefined
    if ((routes ?? []).length === 0) return undefined
    let disposed = false
    let stop = null
    void import('./quota-sync.js').then((module) => {
      if (!disposed) stop = module.startSidebarQuotaSync(routes)
    }).catch(() => {})
    return () => {
      disposed = true
      if (typeof stop === 'function') stop()
    }
  }, [active, routes])
}

const windowRank = (entry) => {
  const index = ['5h', 'weekly', 'monthly'].indexOf(String(entry?.window ?? '').toLowerCase())
  return index < 0 ? 3 : index
}

// The tightest window of a view: smallest remainingFraction, ties by 5h → weekly →
// monthly. Disabled/unknown windows do not compete; a null value never reads as 0%.
export function tightestSidebarQuotaWindow(view) {
  if (!view || view.status !== 'ok' || !Array.isArray(view.groups)) return null
  let best = null
  for (const group of view.groups) for (const entry of group?.windows ?? []) {
    if (entry?.disabled === true) continue
    const fraction = entry?.remainingFraction
    if (typeof fraction !== 'number' || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue
    if (best === null || fraction < best.fraction || (fraction === best.fraction && windowRank(entry) < windowRank(best.entry))) best = { entry, fraction }
  }
  return best
}

// What the 52px/64px slot shows for a route state: null means no content. An
// unresolved state (view and meta both null) is not a failure: it draws nothing.
const SIDEBAR_QUOTA_MUTED = { tone: 'muted', text: '—', width: 0, aria: null }

export function sidebarQuotaSlotModel(state) {
  const view = state?.view ?? null
  const meta = state?.meta ?? null
  if (view === null || view.status === 'unsupported') return null
  if (meta?.exists === false || meta?.reason === 'no-capability') return null
  if (view.status === 'error') return SIDEBAR_QUOTA_MUTED
  if (view.status !== 'ok') return null
  const best = tightestSidebarQuotaWindow(view)
  if (best !== null) {
    const pct = Math.round(best.fraction * 100)
    return {
      tone: quotaTone(best.fraction, false),
      text: `${pct}%`,
      width: pct,
      aria: `${windowLabel(best.entry)} ${pct}%`,
    }
  }
  return (view.groups ?? []).some(group => (group?.windows?.length ?? 0) > 0) ? SIDEBAR_QUOTA_MUTED : null
}

export function SidebarQuotaSlot({ route, variant = 'row' }) {
  const state = useSidebarQuota(route)
  if (!isSidebarQuotaRoute(route)) return null
  const model = isSidebarQuotaBlocked() ? null : sidebarQuotaSlotModel(state)
  // The Main Bot tile keeps its 16px slot from the first frame (an empty slot
  // still holds the row height): its presence never depends on an async answer.
  if (model === null) {
    if (variant === 'tile') return h('span', { className: 'bt-la-q-meter bt-sq bt-sq-tile bt-sq-empty', 'aria-hidden': 'true' })
    return null
  }
  const className = variant === 'tile' ? 'bt-la-q-meter bt-sq bt-sq-tile' : 'bt-la-q-meter bt-sq'
  return h('span', { className, 'data-tone': model.tone, 'aria-hidden': 'true' },
    h('span', { className: 'bt-la-q-track' },
      h('span', { className: 'bt-la-q-fill', style: { width: `${model.width}%` } })),
    h('span', { className: 'bt-la-q-pct' }, model.text))
}

const SIDEBAR_QUOTA_HOVER_GROUP = createHoverGroup()

// The detail popover lives in its own chunk: quota-strip.js, AgentLogo and the
// scroll fade stay out of the first-load eager bundle until a pointer asks for it.
let sidebarQuotaPopoverModule = null
let sidebarQuotaPopoverPromise = null

export function preloadSidebarQuotaPopover() {
  if (sidebarQuotaPopoverModule !== null) return Promise.resolve(sidebarQuotaPopoverModule)
  if (sidebarQuotaPopoverPromise === null) {
    sidebarQuotaPopoverPromise = import('./sidebar-quota-popover.js').then((module) => {
      sidebarQuotaPopoverModule = module
      return module
    }, (error) => {
      sidebarQuotaPopoverPromise = null
      throw error
    })
  }
  return sidebarQuotaPopoverPromise
}

// Hover intent + the one shared sidebar hover group. The popover is portalled to
// document.body (the sidebar list clips overflow) and uses the existing .bt-la-q-pop
// shell — never onRefresh, so no refresh/retry button can appear in the sidebar.
export function useSidebarQuotaHover(route, anchorRef, titleRef = null) {
  const state = useSidebarQuota(route)
  const [place, setPlace] = useState(null)
  const popRef = useRef(null)
  const openToken = useRef(0)
  const focusTimer = useRef(null)
  const canOpen = !isSidebarQuotaBlocked() && (state.view?.status === 'error' || state.view?.status === 'ok' && (state.view.groups ?? []).some(group => (group?.windows?.length ?? 0) > 0))
  const open = place !== null && canOpen

  const clearFocusTimer = useCallback(() => {    if (focusTimer.current !== null) {
      clearTimeout(focusTimer.current)
      focusTimer.current = null
    }
  }, [])

  useEffect(() => clearFocusTimer, [clearFocusTimer])

  const requestOpen = useCallback(() => {
    const token = ++openToken.current
    const rect = anchorRef.current?.getBoundingClientRect?.()
    if (sidebarQuotaPopoverModule !== null) {
      setPlace(sidebarQuotaPopoverModule.sidebarQuotaPopoverPlace(rect))
      return
    }
    // Wait for the chunk rather than drawing an empty shell: the 450ms intent
    // delay normally covers the import; once loaded, the group opens at 0ms.
    void preloadSidebarQuotaPopover().then((module) => {
      if (openToken.current === token) setPlace(module.sidebarQuotaPopoverPlace(rect))
    }).catch(() => {})
  }, [anchorRef])

  const hover = useHoverIntent({
    group: SIDEBAR_QUOTA_HOVER_GROUP,
    openDelay: HOVER_TIMING.CARD_OPEN_MS,
    closeDelay: HOVER_TIMING.CARD_LEAVE_MS,
    disabled: !canOpen,
    onOpen: requestOpen,
    onClose: () => {
      openToken.current += 1
      setPlace(null)
    },
  })

  const closeNow = useCallback(() => {
    openToken.current += 1
    hover.closeNow('close', { cool: false })
    setPlace(null)
  }, [hover])

  useEscape(closeNow, open, { priority: ESCAPE_PRIORITY.ISLAND })

  const Popover = sidebarQuotaPopoverModule?.SidebarQuotaPopover ?? null
  const popover = open && Popover !== null
    ? h(Popover, {
      route,
      view: state.view,
      place,
      popRef,
      titleText: titleRef?.current ?? '',
      onMouseEnter: (event) => { event?.stopPropagation?.(); hover.cancelClose() },
      onMouseLeave: (event) => { event?.stopPropagation?.(); hover.scheduleClose() },
    })
    : null

  return {
    state,
    canOpen,
    popover,
    onMouseEnter: () => { if (canOpen) void preloadSidebarQuotaPopover().catch(() => {}); hover.scheduleOpen(false) },
    onMouseLeave: () => hover.scheduleClose(),
    onFocus: (event) => {
      if (!event?.target?.matches?.(':focus-visible') || !canOpen) return
      clearFocusTimer()
      void preloadSidebarQuotaPopover().catch(() => {})
      focusTimer.current = setTimeout(() => {
        focusTimer.current = null
        hover.openNow('focus')
      }, 300)
    },
    onBlur: () => { clearFocusTimer(); hover.closeNow('blur', { cool: false }) },
  }
}
