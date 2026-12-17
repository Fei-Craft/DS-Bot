// Sidebar quota surfaces: a fixed 52px inline reading for a Bot row and a 64px
// slot for the Main Bot tile. The detail popover is a lazy chunk — the first
// load only carries this light module and quota-store.js.
import { createElement as h, Fragment, useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from 'react'
import { getSidebarQuotaState, isSidebarQuotaBlocked, isSidebarQuotaRoute, subscribeSidebarQuota } from './quota-store-core.js'

export const useSidebarQuota = route => useSyncExternalStore(
  listener => subscribeSidebarQuota(route, listener),
  () => getSidebarQuotaState(route),
)

export function sidebarQuotaRoutesKey(routes) {
  return JSON.stringify([...new Set((routes ?? []).filter(Boolean))].sort())
}

// Runs only while the wide sidebar is visible: starts the controlled cachedOnly
// reconcile plus the timed warm queue and stops when the column hides or unmounts.
// Depend on the serialized route set, not the array identity: TeamSidebar rebuilds
// `quotaRoutes` whenever `roster.bots` is a new array, even if the engines did not
// change, and restarting would drop the first-warm timer and re-issue reconcile.
export function useSidebarQuotaSync(routes, active) {
  const routesKey = sidebarQuotaRoutesKey(routes)
  useEffect(() => {
    const list = JSON.parse(routesKey)
    if (!active || !list.length) return undefined
    let live = true
    let stop
    void import('./quota-sync.js').then((module) => {
      if (live) stop = module.startSidebarQuotaSync(list)
    }).catch(() => {})
    return () => { live = false; stop?.() }
  }, [active, routesKey])
}

const ARIA_HIDDEN = { 'aria-hidden': 'true' }

export function SidebarQuotaSlot({ route, variant = 'row' }) {
  const state = useSidebarQuota(route)
  if (!isSidebarQuotaRoute(route)) return null
  const model = isSidebarQuotaBlocked() ? null : state.slot ?? null
  const tile = variant === 'tile'
  const className = 'bt-la-q-meter bt-sq' + (tile ? ' bt-sq-tile' : '') + (model === null ? ' bt-sq-empty' : '')
  // The Main Bot tile keeps its 16px slot from the first frame (an empty slot
  // still holds the row height): its presence never depends on an async answer.
  if (model === null) return tile ? h('span', { className, ...ARIA_HIDDEN }) : null
  return h('span', { className, 'data-tone': model.tone, ...ARIA_HIDDEN },
    h('span', { className: 'bt-la-q-track' },
      h('span', { className: 'bt-la-q-fill', style: { width: `${model.width}%` } })),
    h('span', { className: 'bt-la-q-pct' }, model.text))
}

let sidebarQuotaHoverModule = null
let sidebarQuotaHoverPromise = null

function loadSidebarQuotaHover() {
  if (sidebarQuotaHoverModule !== null) return Promise.resolve(sidebarQuotaHoverModule)
  return (sidebarQuotaHoverPromise ??= import('./sidebar-quota-hover.js').then(
    module => (sidebarQuotaHoverModule = module),
    error => { sidebarQuotaHoverPromise = null; throw error },
  ))
}

// Thin entry shell: the quota state and canOpen stay synchronous because sidebar.js
// reads them while rendering. The hover controller, its one shared hover group, the
// Escape layer and popover placement live in the lazy sidebar-quota-hover.js chunk.
export function useSidebarQuotaHover(route, anchorRef, titleRef = null) {
  const state = useSidebarQuota(route)
  const canOpen = !isSidebarQuotaBlocked() && state.slot != null
  const [, retry] = useState(0)
  const box = useRef(null)
  if (box.current === null) box.current = { ui: null, ea: null, fa: null }
  const wake = () => { void loadSidebarQuotaHover().then(() => retry(n => n + 1)).catch(() => {}) }
  const host = () => box.current.ui
  const fire = (method, key) => {
    if (host()) host()[method]()
    else { box.current[key] = Date.now(); wake() }
  }
  const Host = sidebarQuotaHoverModule?.SidebarQuotaHoverHost

  return {
    state,
    canOpen,
    popover: Host ? h(Host, { route, state, refs: [anchorRef, titleRef], bridge: box.current }) : null,
    onMouseEnter: () => { if (canOpen) fire('enter', 'ea') },
    onMouseLeave: () => { if (host()) host().leave(); else box.current.ea = null },
    onFocus: (event) => { if (event?.target?.matches?.(':focus-visible') && canOpen) fire('focus', 'fa') },
    onBlur: (event) => { box.current.fa = null; box.current.ui?.blur(event) },
  }
}

// Mounted by the sidebar once this chunk has loaded. The row reads `apiRef` for
// pointer and focus handlers and `onView` for the title / aria label.
export function SidebarQuotaLive({ route, anchorRef, titleRef, variant, wide, apiRef, onView }) {
  const hover = useSidebarQuotaHover(route, anchorRef, titleRef)
  const aria = hover.state.slot?.aria ?? null
  useLayoutEffect(() => { apiRef.current = hover })
  useEffect(() => {
    onView(prev => (prev.canOpen === hover.canOpen && prev.aria === aria ? prev : { canOpen: hover.canOpen, aria }))
  }, [hover.canOpen, aria, onView])
  const slot = variant === 'tile' || wide ? h(SidebarQuotaSlot, { route, variant: variant === 'tile' ? 'tile' : 'row' }) : null
  return h(Fragment, null, slot, hover.popover)
}
