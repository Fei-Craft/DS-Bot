// Sidebar quota store: one snapshot per route, so a BotRow subscribes with
// useSyncExternalStore(route) and quota changes never rebuild the whole roster.
export { isSidebarQuotaRoute } from './quota-model.js'

// ---------------------------------------------------------------------------
// Sidebar quota store: one snapshot per route, so a BotRow subscribes with
// useSyncExternalStore(route) and quota changes never rebuild the whole roster.

export const EMPTY_SIDEBAR_QUOTA_STATE = Object.freeze({ view: null, meta: null, generation: 0 })

const sidebarQuotaStates = new Map() // route -> { view, meta, generation }
const sidebarQuotaListeners = new Map() // route -> Set<listener>
const sidebarQuotaStamps = new Map() // route -> local mutation stamp (async snapshot ordering)
let sidebarQuotaStamp = 0
// A remote/Web client is refused the COMPUTER_ONLY quota endpoints; once that
// happens the whole sidebar quota affordance stays off for this window.
let sidebarQuotaBlocked = false

export function isSidebarQuotaBlocked() {
  return sidebarQuotaBlocked
}

export function blockSidebarQuotas() {
  if (sidebarQuotaBlocked) return
  sidebarQuotaBlocked = true
  for (const listeners of sidebarQuotaListeners.values()) {
    for (const listener of Array.from(listeners)) listener()
  }
}

export function getSidebarQuotaState(route) {
  if (typeof route !== 'string' || route === '') return EMPTY_SIDEBAR_QUOTA_STATE
  return sidebarQuotaStates.get(route) ?? EMPTY_SIDEBAR_QUOTA_STATE
}

export function sidebarQuotaStampOf(route) { return sidebarQuotaStamps.get(route) ?? 0 }

export function sidebarQuotaCheckpoint() {
  return sidebarQuotaStamp
}

export function subscribeSidebarQuota(route, listener) {
  if (typeof route !== 'string' || route === '') return () => {}
  let set = sidebarQuotaListeners.get(route)
  if (set === undefined) {
    set = new Set()
    sidebarQuotaListeners.set(route, set)
  }
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) sidebarQuotaListeners.delete(route)
  }
}

function sameQuotaValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function setSidebarQuotaState(route, patch) {
  const prev = sidebarQuotaStates.get(route) ?? EMPTY_SIDEBAR_QUOTA_STATE
  const next = { ...prev, ...patch }
  if (sameQuotaValue(prev.view, next.view) && sameQuotaValue(prev.meta, next.meta) && prev.generation === next.generation) return false
  sidebarQuotaStates.set(route, next)
  sidebarQuotaStamp += 1
  sidebarQuotaStamps.set(route, sidebarQuotaStamp)
  for (const listener of Array.from(sidebarQuotaListeners.get(route) ?? [])) listener()
  return true
}

// Test seam: clears every module-level piece of sidebar store state.
export function resetSidebarQuotaStore() {
  sidebarQuotaStates.clear()
  sidebarQuotaListeners.clear()
  sidebarQuotaStamps.clear()
  sidebarQuotaStamp = 0
  sidebarQuotaBlocked = false
}
