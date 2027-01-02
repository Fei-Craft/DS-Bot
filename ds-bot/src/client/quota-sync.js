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

function finiteGeneration(value) {
  return typeof value === 'number' && Number.isFinite(value) ? value : null
}

function hasBlockingQuotaMeta(meta) {
  return meta !== null && meta !== undefined && (
    meta.exists === false || meta.reason === 'no-capability' || meta.reason === 'not-signed-in' || meta.reason === 'custom-provider'
  )
}

// `local-agent-quota-changed` local SSE payload: `{ quotas: { [route]: { view, generation } } }`.
// Generation is per-route monotonic on one host process: an older/replayed event is ignored.
// A restarted host counts from 0 again; only an authoritative snapshot may move the
// stored generation backwards, and it does that with the generation map below.
export function absorbSidebarQuotaChanged(payload) {
  const quotas = payload?.quotas
  if (!quotas || typeof quotas !== 'object') return
  for (const [route, entry] of Object.entries(quotas)) {
    if (typeof route !== 'string' || route === '' || !entry || typeof entry !== 'object') continue
    const generation = finiteGeneration(entry.generation)
    if (generation === null) continue
    const prev = getSidebarQuotaState(route)
    if (generation < prev.generation || (prev.generation > 0 && generation === prev.generation)) continue
    const view = entry.view ?? null
    const patch = { view, generation }
    // A fresh ok/error reading proves the route now exists and is active; clear any
    // stale blocking meta (e.g. not-signed-in / exists:false) immediately instead of
    // hiding the live reading until the next 60s reconcile.
    if ((view?.status === 'ok' || view?.status === 'error') && hasBlockingQuotaMeta(prev.meta)) {
      patch.meta = null
    }
    setSidebarQuotaState(route, patch)
  }
}

// cachedOnly / sidebarWarm answers carry `generations[route] = quotaProbes.generationOf(route)`.
// Writing that value replaces whatever the previous host process had climbed to.
function generationPatch(generations, route) {
  if (!generations || typeof generations !== 'object' || !Object.hasOwn(generations, route)) return null
  return finiteGeneration(generations[route])
}

// A local-agent-quotas cachedOnly answer: seeded at first paint, plus the passive
// per-route capability metadata the host computes without scanning or probing.
export function absorbSidebarQuotaSnapshot(response, since = Infinity) {
  const quotas = response?.quotas ?? {}
  const meta = response?.meta ?? {}
  const generations = response?.generations ?? {}
  const routes = new Set([...Object.keys(quotas), ...Object.keys(meta), ...Object.keys(generations)])
  for (const route of routes) {
    if (sidebarQuotaStampOf(route) > since) continue
    const patch = {}
    if (Object.hasOwn(quotas, route)) patch.view = quotas[route] ?? null
    if (Object.hasOwn(meta, route)) patch.meta = meta[route] ?? null
    const generation = generationPatch(generations, route)
    if (generation !== null) patch.generation = generation
    if (Object.keys(patch).length > 0) setSidebarQuotaState(route, patch)
  }
}

// A `local-agent-quotas` sidebarWarm answer: `quotas` carries fresh views and
// `skipped` carries a view (usually null) plus the reason the route was not warmed.
export function absorbSidebarQuotaWarm(response, since = Infinity) {
  const quotas = response?.quotas ?? {}
  const skipped = response?.skipped ?? {}
  const generations = response?.generations ?? {}
  for (const [route, view] of Object.entries(quotas)) {
    if (sidebarQuotaStampOf(route) > since) continue
    const patch = { view: view ?? null }
    const generation = generationPatch(generations, route)
    if (generation !== null) patch.generation = generation
    setSidebarQuotaState(route, patch)
  }
  for (const [route, entry] of Object.entries(skipped)) {
    const generation = generationPatch(generations, route)
    if (sidebarQuotaStampOf(route) > since) {
      if (entry && typeof entry === 'object' && generation !== null && generation === getSidebarQuotaState(route).generation) {
        setSidebarQuotaState(route, {
          meta: { exists: entry.exists === true, warmable: entry.warmable === true, reason: entry.reason ?? null },
        })
      }
      continue
    }
    const patch = { view: entry?.view ?? null }
    if (entry && typeof entry === 'object') {
      patch.meta = { exists: entry.exists === true, warmable: entry.warmable === true, reason: entry.reason ?? null }
    }
    if (generation !== null) patch.generation = generation
    setSidebarQuotaState(route, patch)
  }
  for (const route of Object.keys(generations)) {
    if (Object.hasOwn(quotas, route) || Object.hasOwn(skipped, route)) continue
    if (sidebarQuotaStampOf(route) > since) continue
    const generation = generationPatch(generations, route)
    if (generation !== null) setSidebarQuotaState(route, { generation })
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

export function warmSidebarQuotas(routes = null, { shouldRun } = {}) {
  if (typeof shouldRun === 'function' && !shouldRun()) return Promise.resolve(null)
  const list = sidebarQuotaRouteList(routes).filter(sidebarQuotaNeedsWarm)
  if (list.length === 0 || isSidebarQuotaBlocked()) return Promise.resolve(null)
  const key = list.slice().sort().join('\u0000')
  if (sidebarWarmInFlight !== null) {
    if (sidebarWarmInFlight.key === key) return sidebarWarmInFlight.promise
    // Queue routes added mid-warm behind the active batch instead of dropping
    // them until the next interval or overlapping host probe batches. Re-filter
    // `needsWarm` and re-check `shouldRun` after the active batch lands so
    // stopping auto-warm or hiding the tab never fires a queued probe batch.
    return sidebarWarmInFlight.promise.catch(() => {}).then(() => {
      if (typeof shouldRun === 'function' && !shouldRun()) return null
      return warmSidebarQuotas(list, { shouldRun })
    })
  }
  const since = sidebarQuotaCheckpoint()
  let pending
  pending = call('local-agent-quotas', { routes: list, sidebarWarm: true })
    .then((response) => {
      absorbSidebarQuotaWarm(response, since)
      return response
    })
    .catch((error) => {
      if (error?.code === 'bot/refused' || error?.code === 'bot/not-found') blockSidebarQuotas()
      throw error
    })
    .finally(() => { if (sidebarWarmInFlight?.promise === pending) sidebarWarmInFlight = null })
  sidebarWarmInFlight = { key, promise: pending }
  return pending
}

function sidebarQuotaVisible() {
  return typeof document === 'undefined' || document.visibilityState !== 'hidden'
}

// Warming spawns local CLI subprocesses and asks the provider for account usage,
// so it only runs when the user turned automatic quota checks on. The passive
// cachedOnly reconcile and the live `local-agent-quota-changed` events keep the
// sidebar current without it.
export function startSidebarQuotaSync(routes, { autoWarm = false, reconcileMs = SIDEBAR_QUOTA_RECONCILE_MS, warmMs = SIDEBAR_QUOTA_WARM_MS, warmDelayMs = SIDEBAR_QUOTA_WARM_START_DELAY_MS } = {}) {
  setSidebarQuotaTrackedRoutes(routes)
  let stopped = false
  const canAutoWarm = () => !stopped && sidebarQuotaVisible()
  const tick = (fn) => { if (!stopped && sidebarQuotaVisible()) { void Promise.resolve().then(fn).catch(() => {}) } }
  // The cachedOnly snapshot is a pure memory read and may run at once. The first
  // CLI warm is deferred until the interface is stable, never fired on snapshot arrival.
  tick(() => reconcileSidebarQuotas())
  const warmTimer = autoWarm ? setInterval(() => { tick(() => warmSidebarQuotas(null, { shouldRun: canAutoWarm })) }, warmMs) : undefined
  const firstWarmTimer = autoWarm ? setTimeout(() => {
    // On slow cold starts where initialScan exceeds warmDelayMs, wait for the
    // in-flight cachedOnly reconcile to populate state.meta before deciding
    // which routes need warming instead of skipping the first warm for 5m.
    tick(() => (sidebarReconcileInFlight?.promise ?? Promise.resolve()).catch(() => {}).then(() => {
      if (canAutoWarm()) return warmSidebarQuotas(null, { shouldRun: canAutoWarm })
      return null
    }))
  }, warmDelayMs) : undefined
  const reconcileTimer = setInterval(() => { tick(() => reconcileSidebarQuotas()) }, reconcileMs)
  // Reconcile refreshes meta before warm decides what still needs a probe; if
  // the window was hidden over firstWarmTimer, returning to it warms right away.
  const onVisibility = () => {
    if (document.hidden) return
    if (autoWarm) tick(() => reconcileSidebarQuotas().catch(() => {}).then(() => warmSidebarQuotas(null, { shouldRun: canAutoWarm })))
    else tick(() => reconcileSidebarQuotas())
  }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVisibility)
  return () => {
    stopped = true
    clearInterval(reconcileTimer)
    if (warmTimer !== undefined) clearInterval(warmTimer)
    if (firstWarmTimer !== undefined) clearTimeout(firstWarmTimer)
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility)
    if (sidebarTrackedRoutes.length > 0 && sidebarTrackedRoutes.every(route => routes.includes(route))) sidebarTrackedRoutes = []
  }
}