// Eager half of the sidebar quota store: the route-keyed state read path and the
// blocked latch. The mutation helpers live in quota-store.js (loaded with quota-sync).
export { isSidebarQuotaRoute } from './quota-model.js'

export const EMPTY_SIDEBAR_QUOTA_STATE = { view: null, meta: null, generation: 0 }
export const sidebarQuotaStates = new Map()
export const sidebarQuotaListeners = new Map()
export const sidebarQuotaBlocked = { value: false }

export const isSidebarQuotaBlocked = () => sidebarQuotaBlocked.value

export const getSidebarQuotaState = route => sidebarQuotaBlocked.value ? EMPTY_SIDEBAR_QUOTA_STATE : sidebarQuotaStates.get(route) ?? EMPTY_SIDEBAR_QUOTA_STATE

export function subscribeSidebarQuota(route, listener) {
  if (!route || typeof route !== 'string') return () => {}
  let set = sidebarQuotaListeners.get(route)
  if (set === undefined) sidebarQuotaListeners.set(route, set = new Set())
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0) sidebarQuotaListeners.delete(route)
  }
}
