// Sidebar quota store: one snapshot per route, so a BotRow subscribes with
// useSyncExternalStore(route) and quota changes never rebuild the whole roster.
// The read path is in quota-store-core.js; these mutation helpers load with quota-sync.
export { isSidebarQuotaRoute } from './quota-model.js'
export * from './quota-store-core.js'

import { EMPTY_SIDEBAR_QUOTA_STATE, sidebarQuotaBlocked, sidebarQuotaListeners, sidebarQuotaStates } from './quota-store-core.js'
import { sidebarQuotaSlotModel } from './sidebar-quota-slot-model.js'

const sidebarQuotaStamps = new Map()
let sidebarQuotaStamp = 0

export function blockSidebarQuotas() {
  if (sidebarQuotaBlocked.value) return
  sidebarQuotaBlocked.value = true
  sidebarQuotaStates.clear()
  for (const listeners of sidebarQuotaListeners.values()) {
    for (const listener of Array.from(listeners)) listener()
  }
}

export function sidebarQuotaStampOf(route) { return sidebarQuotaStamps.get(route) ?? 0 }

export function sidebarQuotaCheckpoint() {
  return sidebarQuotaStamp
}

function sameQuotaValue(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

export function setSidebarQuotaState(route, patch) {
  if (sidebarQuotaBlocked.value) return false
  const prev = sidebarQuotaStates.get(route) ?? EMPTY_SIDEBAR_QUOTA_STATE
  const next = { ...prev, ...patch }
  if (sameQuotaValue(prev.view, next.view) && sameQuotaValue(prev.meta, next.meta) && prev.generation === next.generation) return false
  next.slot = sidebarQuotaSlotModel(next)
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
  sidebarQuotaBlocked.value = false
}
