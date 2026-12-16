// Sidebar quota sync: cachedOnly snapshot → controlled sidebarWarm. Loaded on
// demand so its timer and queue code stays out of the first-load eager bundle.
import { call } from './api.js'
import { isSidebarQuotaRoute } from './quota-model.js'
import {
  blockSidebarQuotas,
  getSidebarQuotaState,
  isSidebarQuotaBlocked,
  setSidebarQuotaState,
  sidebarQuotaCheckpoint,
  sidebarQuotaStampOf,
} from './quota-store.js'

// ---------------------------------------------------------------------------
// Sidebar sync: cachedOnly snapshot → controlled sidebarWarm for missing/expired
// routes. All calls are effect/timer driven — rendering never probes anything.

// `local-agent-quota-changed` local SSE payload: `{ quotas: { [route]: { view, generation } } }`.
// Generation is per-route monotonic on the host: an older/replayed event is ignored.
export function absorbSidebarQuotaChanged(payload) {
  const quotas = payload?.quotas
  if (!quotas || typeof quotas !== 'object') return
  for (const [route, entry] of Object.entries(quotas)) {
    if (typeof route !== 'string' || route === '' || !entry || typeof entry !== 'object') continue
    const generation = typeof entry.generation === 'number' && Number.isFinite(entry.generation) ? entry.generation : null
    if (generation === null) continue
    const prev = getSidebarQuotaState(route)
    if (generation < prev.generation) continue
    setSidebarQuotaState(route, { view: entry.view ?? null, generation })
  }
}


// A local-agent-quotas cachedOnly answer: seeded at first paint, plus the passive
// per-route capability metadata the host computes without scanning or probing.
export function absorbSidebarQuotaSnapshot(response, since = Infinity) {
  const quotas = response?.quotas ?? {}
  const meta = response?.meta ?? {}
  const routes = new Set([...Object.keys(quotas), ...Object.keys(meta)])
  for (const route of routes) {
    if (sidebarQuotaStampOf(route) > since) continue
    const patch = {}
    if (Object.hasOwn(quotas, route)) patch.view = quotas[route] ?? null
    if (Object.hasOwn(meta, route)) patch.meta = meta[route] ?? null
    if (Object.keys(patch).length > 0) setSidebarQuotaState(route, patch)
  }
}

// A `local-agent-quotas` sidebarWarm answer: `quotas` carries fresh views and
// `skipped` carries a view (usually null) plus the reason the route was not warmed.
export function absorbSidebarQuotaWarm(response, since = Infinity) {
  const quotas = response?.quotas ?? {}
  const skipped = response?.skipped ?? {}
  for (const [route, view] of Object.entries(quotas)) {
    if (sidebarQuotaStampOf(route) > since) continue
    setSidebarQuotaState(route, { view: view ?? null })
  }
  for (const [route, entry] of Object.entries(skipped)) {
    if (sidebarQuotaStampOf(route) > since) continue
    const patch = { view: entry?.view ?? null }
    if (entry && typeof entry === 'object') {
      patch.meta = { exists: entry.exists === true, warmable: entry.warmable === true, reason: entry.reason ?? null }
    }
    setSidebarQuotaState(route, patch)
  }
}


export const SIDEBAR_QUOTA_RECONCILE_MS = 60_000
export const SIDEBAR_QUOTA_WARM_MS = 300_000
export const SIDEBAR_QUOTA_WARM_START_DELAY_MS = 1_500
const SIDEBAR_QUOTA_TTL_MS = 60_000

let sidebarTrackedRoutes = []
let sidebarReconcileInFlight = null
let sidebarWarmInFlight = null

export function resetSidebarQuotaSync() {
  sidebarTrackedRoutes = []
  sidebarReconcileInFlight = null
  sidebarWarmInFlight = null
}

export function setSidebarQuotaTrackedRoutes(routes) {
  sidebarTrackedRoutes = [...new Set((routes ?? []).filter(isSidebarQuotaRoute))]
}
export function getSidebarQuotaTrackedRoutes() {
  return sidebarTrackedRoutes
}

function sidebarQuotaRouteList(routes) {
  const source = routes ?? sidebarTrackedRoutes
  return [...new Set((source ?? []).filter(isSidebarQuotaRoute))]
}

export function reconcileSidebarQuotas(routes = null) {
  const list = sidebarQuotaRouteList(routes)
  if (list.length === 0 || isSidebarQuotaBlocked()) return Promise.resolve(null)
  const key = list.slice().sort().join('\u0000')
  if (sidebarReconcileInFlight !== null && sidebarReconcileInFlight.key === key) return sidebarReconcileInFlight.promise
  const since = sidebarQuotaCheckpoint()
  const pending = call('local-agent-quotas', { routes: list, cachedOnly: true })
    .then((response) => {
      absorbSidebarQuotaSnapshot(response, since)
      return response
    })
    .catch((error) => {
      if (error?.code === 'bot/refused' || error?.code === 'bot/not-found') blockSidebarQuotas()
      throw error
    })
    .finally(() => { if (sidebarReconcileInFlight?.promise === pending) sidebarReconcileInFlight = null })
  sidebarReconcileInFlight = { key, promise: pending }
  return pending
}

// A cold start never opens the settings page, so version and sign-in probes
// have not run: the passive gate then reports `warmable: false` for every
// existing route and nothing would ever warm. These two reasons mean "not yet
// checked", not "cannot warm" — the host's sidebarWarm branch performs one
// controlled probe for them, so the client sends such routes instead of
// filtering the whole sidebar out.
const sidebarQuotaWarmableEnough = meta => {
  if (meta === null || meta === undefined || meta.exists !== true) return false
  if (meta.warmable === true) return true
  return meta.reason === 'unknown-version' || meta.reason === 'unknown-signin'
}

const sidebarQuotaNeedsWarm = (route) => {
  const state = getSidebarQuotaState(route)
  if (!sidebarQuotaWarmableEnough(state.meta)) return false
  if (state.view === null || state.view === undefined) return true
  if (state.view.stale === true) return true
  const fetchedAt = state.view.fetchedAt
  return typeof fetchedAt !== 'number' || Date.now() - fetchedAt >= SIDEBAR_QUOTA_TTL_MS
}

export function warmSidebarQuotas(routes = null) {
  const list = sidebarQuotaRouteList(routes).filter(sidebarQuotaNeedsWarm)
  if (list.length === 0 || isSidebarQuotaBlocked()) return Promise.resolve(null)
  if (sidebarWarmInFlight !== null) return sidebarWarmInFlight
  const since = sidebarQuotaCheckpoint()
  let pending
  pending = call('local-agent-quotas', { routes: list, sidebarWarm: true })
    .then((response) => {
      absorbSidebarQuotaWarm(response, since)
      return response
    })
    .finally(() => { if (sidebarWarmInFlight === pending) sidebarWarmInFlight = null })
  sidebarWarmInFlight = pending
  return pending
}

function sidebarQuotaVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

export function startSidebarQuotaSync(routes, { reconcileMs = SIDEBAR_QUOTA_RECONCILE_MS, warmMs = SIDEBAR_QUOTA_WARM_MS, warmDelayMs = SIDEBAR_QUOTA_WARM_START_DELAY_MS } = {}) {
  setSidebarQuotaTrackedRoutes(routes)
  let stopped = false
  const tick = (fn) => { if (!stopped && sidebarQuotaVisible()) { void Promise.resolve().then(fn).catch(() => {}) } }
  // The cachedOnly snapshot is a pure memory read and may run at once. The first
  // CLI warm is deferred until the interface is stable, never fired on snapshot arrival.
  tick(() => reconcileSidebarQuotas())
  const warmTimer = setInterval(() => { tick(() => warmSidebarQuotas()) }, warmMs)
  const firstWarmTimer = setTimeout(() => { tick(() => warmSidebarQuotas()) }, warmDelayMs)
  const reconcileTimer = setInterval(() => { tick(() => reconcileSidebarQuotas()) }, reconcileMs)
  const onVisibility = () => { if (!document.hidden) tick(() => reconcileSidebarQuotas()) }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVisibility)
  return () => {
    stopped = true
    clearInterval(reconcileTimer)
    clearInterval(warmTimer)
    clearTimeout(firstWarmTimer)
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility)
    if (sidebarTrackedRoutes.length > 0 && sidebarTrackedRoutes.every(route => routes.includes(route))) sidebarTrackedRoutes = []
  }
}