// Shared quota cache for Settings → Usage and the sidebar's route-keyed quota store.
//
// The Settings surfaces keep their existing single-flight cache, invalidation sequence
// and subscription logic here. The sidebar never reads a whole-page view: it subscribes
// to one route at a time (`subscribeSidebarQuota`) and only that row re-renders.
import { call } from './api.js'
import { splitProfileRoute } from '../shared/agent-routes.js'

const CLIENT_CACHE_TTL_MS = 55_000
const QUOTA_WARM_DEBOUNCE_MS = 45_000

// ---------------------------------------------------------------------------
// Settings quota cache (moved out of quota-strip.js without changing its logic).
// Shared in-memory quota cache across Settings → Models and Settings → Usage so
// prefetched readings are immediately available on hover and across tab switches.
// Monotonic sequence gates (`nextQuotaSeq`, `globalMinSeq`, `routeMinSeq`) prevent
// superseded prefetches or pre-invalidation requests from backfilling stale data.
let nextQuotaSeq = 1
let globalMinSeq = 0
let globalInvalidatedAt = 0
let lastQuotaWarmAt = 0
let quotaWarmDisabled = false
const routeMinSeq = new Map() // route -> min valid seq
const routeInvalidatedAt = new Map() // route -> timestamp of last explicit invalidation
const quotaCache = new Map() // route -> { result, updatedAt }
const quotaInFlight = new Map() // route -> { promise, refresh, seq }
const quotaListeners = new Set()

const minSeqFor = route => Math.max(globalMinSeq, routeMinSeq.get(route) ?? 0)

export const notifyQuotaCacheListeners = () => {
  for (const listener of Array.from(quotaListeners)) listener()
}

export function subscribeQuotaCache(listener) {
  quotaListeners.add(listener)
  return () => { quotaListeners.delete(listener) }
}

export function quotaCacheResult(route) {
  return quotaCache.get(route)?.result
}

export function quotaInFlightAt(route) {
  return quotaInFlight.has(route)
}

export function seedQuotaEntry(route, value) {
  if (!route || value === null || value === undefined) return false
  const invalidatedAt = Math.max(globalInvalidatedAt, routeInvalidatedAt.get(route) ?? 0)
  if (invalidatedAt > 0 && (typeof value.fetchedAt !== 'number' || value.fetchedAt < invalidatedAt)) {
    return false
  }
  const existing = quotaCache.get(route)?.result
  if (existing === undefined || existing === null || ((value.fetchedAt ?? 0) > (existing.fetchedAt ?? 0))) {
    quotaCache.set(route, { result: value, updatedAt: value.fetchedAt ?? Date.now() })
    return true
  }
  return false
}

export function readSharedQuota(route, { refresh = false } = {}) {
  if (!route) return Promise.resolve(null)
  const existingFlight = quotaInFlight.get(route)
  // Reuse an in-flight probe unless a forced refresh needs to supersede a background prefetch.
  if (existingFlight !== undefined && (!refresh || existingFlight.refresh)) {
    return existingFlight.promise
  }
  const cached = quotaCache.get(route)
  if (!refresh && cached !== undefined && (Date.now() - cached.updatedAt) < CLIENT_CACHE_TTL_MS) {
    return Promise.resolve(cached.result)
  }
  if (refresh) routeMinSeq.set(route, nextQuotaSeq++)
  const seq = nextQuotaSeq++
  const promise = call('local-agent-quota', { route, ...(refresh ? { refresh: true } : {}) })
    .then((result) => {
      if (seq >= minSeqFor(route)) {
        quotaCache.set(route, { result, updatedAt: Date.now() })
      }
      return result
    }, () => {
      const prev = quotaCache.get(route)?.result
      const next = prev?.status === 'ok'
        ? { ...prev, stale: true, staleError: 'probe-failed' }
        : { status: 'error', fetchedAt: null, groups: [], unsupportedReason: null, error: 'probe-failed' }
      if (seq >= minSeqFor(route)) {
        quotaCache.set(route, { result: next, updatedAt: Date.now() })
      }
      return next
    })
    .finally(() => {
      if (quotaInFlight.get(route)?.promise === promise) quotaInFlight.delete(route)
      notifyQuotaCacheListeners()
    })
  quotaInFlight.set(route, { promise, refresh, seq })
  notifyQuotaCacheListeners()
  return promise
}

export function invalidateClientQuotas(routes = null) {
  const now = Date.now()
  if (routes === null) {
    globalMinSeq = nextQuotaSeq++
    globalInvalidatedAt = now
    quotaCache.clear()
    quotaInFlight.clear()
  } else {
    for (const route of routes) {
      if (!route) continue
      routeMinSeq.set(route, nextQuotaSeq++)
      routeInvalidatedAt.set(route, now)
      quotaCache.delete(route)
      quotaInFlight.delete(route)
    }
  }
  notifyQuotaCacheListeners()
}

// Warms both host and client quota caches when Settings opens in a local browser session.
// Skips headless/Node test contexts without an http(s) origin and latches off when a remote
// host refuses COMPUTER_ONLY quota endpoints.
export function warmClientQuotas() {
  if (quotaWarmDisabled) return
  if (typeof window === 'undefined' || typeof document === 'undefined' || typeof fetch !== 'function') return
  const origin = typeof window.location?.origin === 'string' ? window.location.origin : ''
  if (!/^https?:/i.test(origin)) return
  const now = Date.now()
  if (now - lastQuotaWarmAt < QUOTA_WARM_DEBOUNCE_MS) return
  lastQuotaWarmAt = now
  const seq = nextQuotaSeq++
  void call('local-agent-quotas').then((response) => {
    const entries = response?.quotas
    if (!entries || typeof entries !== 'object') return
    let changed = false
    for (const [route, value] of Object.entries(entries)) {
      if (!route || value === null || value === undefined) continue
      if (seq < minSeqFor(route)) continue
      if (seedQuotaEntry(route, value)) changed = true
    }
    if (changed) notifyQuotaCacheListeners()
  }, (failure) => {
    if (failure?.code === 'bot/refused' || failure?.code === 'bot/not-found') {
      quotaWarmDisabled = true
    }
  })
}

// ---------------------------------------------------------------------------
// Sidebar quota store: one snapshot per route, so a BotRow subscribes with
// useSyncExternalStore(route) and quota changes never rebuild the whole roster.

const SIDEBAR_QUOTA_ENGINES = new Set(['local-claude-code', 'local-codex-cli', 'local-antigravity', 'local-grok-cli'])

// Synchronous route-shape knowledge only: Codex, Claude Code and Grok CLI support
// their global and @profile routes; Antigravity supports only the global route.
// Unknown routes never guess — they simply get no slot.
export function isSidebarQuotaRoute(route) {
  if (typeof route !== 'string' || !route.startsWith('local-')) return false
  const split = splitProfileRoute(route)
  if (split !== null) return split.baseRoute !== 'local-antigravity' && SIDEBAR_QUOTA_ENGINES.has(split.baseRoute)
  return SIDEBAR_QUOTA_ENGINES.has(route)
}

export const EMPTY_SIDEBAR_QUOTA_STATE = Object.freeze({ view: null, meta: null, generation: 0 })

const sidebarQuotaStates = new Map() // route -> { view, meta, generation }
const sidebarQuotaListeners = new Map() // route -> Set<listener>
const sidebarQuotaStamps = new Map() // route -> local mutation stamp (async snapshot ordering)
let sidebarQuotaStamp = 0

export function getSidebarQuotaState(route) {
  if (typeof route !== 'string' || route === '') return EMPTY_SIDEBAR_QUOTA_STATE
  return sidebarQuotaStates.get(route) ?? EMPTY_SIDEBAR_QUOTA_STATE
}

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
  if (a === b) return true
  if (a === null || a === undefined || b === null || b === undefined) return false
  return JSON.stringify(a) === JSON.stringify(b)
}

function setSidebarQuotaState(route, patch) {
  const prev = sidebarQuotaStates.get(route) ?? EMPTY_SIDEBAR_QUOTA_STATE
  const next = { ...prev, ...patch }
  if (sameQuotaValue(prev.view, next.view) && sameQuotaValue(prev.meta, next.meta) && prev.generation === next.generation) return false
  sidebarQuotaStates.set(route, next)
  sidebarQuotaStamp += 1
  sidebarQuotaStamps.set(route, sidebarQuotaStamp)
  for (const listener of Array.from(sidebarQuotaListeners.get(route) ?? [])) listener()
  return true
}

// A `local-agent-quotas` cachedOnly answer: seeded at first paint, plus the passive
// per-route capability metadata the host computes without scanning or probing.
export function absorbSidebarQuotaSnapshot(response, since = Infinity) {
  const quotas = response?.quotas ?? {}
  const meta = response?.meta ?? {}
  const routes = new Set([...Object.keys(quotas), ...Object.keys(meta)])
  for (const route of routes) {
    if ((sidebarQuotaStamps.get(route) ?? 0) > since) continue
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
    if ((sidebarQuotaStamps.get(route) ?? 0) > since) continue
    setSidebarQuotaState(route, { view: view ?? null })
  }
  for (const [route, entry] of Object.entries(skipped)) {
    if ((sidebarQuotaStamps.get(route) ?? 0) > since) continue
    const patch = { view: entry?.view ?? null }
    if (entry && typeof entry === 'object') {
      patch.meta = { exists: entry.exists === true, warmable: entry.warmable === true, reason: entry.reason ?? null }
    }
    setSidebarQuotaState(route, patch)
  }
}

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

// Test seam: clears every module-level piece of sidebar store state.
export function resetSidebarQuotaStore() {
  sidebarQuotaStates.clear()
  sidebarQuotaListeners.clear()
  sidebarQuotaStamps.clear()
  sidebarQuotaStamp = 0
  sidebarTrackedRoutes = []
  sidebarReconcileInFlight = null
  sidebarWarmInFlight = null
}

// ---------------------------------------------------------------------------
// Sidebar sync: cachedOnly snapshot → controlled sidebarWarm for missing/expired
// routes. All calls are effect/timer driven — rendering never probes anything.

export const SIDEBAR_QUOTA_RECONCILE_MS = 60_000
export const SIDEBAR_QUOTA_WARM_MS = 300_000
const SIDEBAR_QUOTA_TTL_MS = 60_000

let sidebarTrackedRoutes = []
let sidebarReconcileInFlight = null
let sidebarWarmInFlight = null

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
  if (list.length === 0) return Promise.resolve(null)
  const key = list.slice().sort().join('\u0000')
  if (sidebarReconcileInFlight !== null && sidebarReconcileInFlight.key === key) return sidebarReconcileInFlight.promise
  const since = sidebarQuotaCheckpoint()
  const pending = call('local-agent-quotas', { routes: list, cachedOnly: true })
    .then((response) => {
      absorbSidebarQuotaSnapshot(response, since)
      return response
    })
    .finally(() => { if (sidebarReconcileInFlight?.promise === pending) sidebarReconcileInFlight = null })
  sidebarReconcileInFlight = { key, promise: pending }
  return pending
}

const sidebarQuotaNeedsWarm = (route) => {
  const state = getSidebarQuotaState(route)
  if (state.meta === null || state.meta.warmable !== true) return false
  if (state.view === null || state.view === undefined) return true
  if (state.view.stale === true) return true
  const fetchedAt = state.view.fetchedAt
  return typeof fetchedAt !== 'number' || Date.now() - fetchedAt >= SIDEBAR_QUOTA_TTL_MS
}

export function warmSidebarQuotas(routes = null) {
  const list = sidebarQuotaRouteList(routes).filter(sidebarQuotaNeedsWarm)
  if (list.length === 0) return Promise.resolve(null)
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

export function startSidebarQuotaSync(routes, { reconcileMs = SIDEBAR_QUOTA_RECONCILE_MS, warmMs = SIDEBAR_QUOTA_WARM_MS } = {}) {
  setSidebarQuotaTrackedRoutes(routes)
  let stopped = false
  const tick = (fn) => { if (!stopped && sidebarQuotaVisible()) { void Promise.resolve().then(fn).catch(() => {}) } }
  const pull = () => tick(async () => {
    await reconcileSidebarQuotas()
    await warmSidebarQuotas()
  })
  pull()
  const reconcileTimer = setInterval(() => { tick(() => reconcileSidebarQuotas()) }, reconcileMs)
  const warmTimer = setInterval(() => { tick(() => warmSidebarQuotas()) }, warmMs)
  const onVisibility = () => { if (!document.hidden) pull() }
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') document.addEventListener('visibilitychange', onVisibility)
  return () => {
    stopped = true
    clearInterval(reconcileTimer)
    clearInterval(warmTimer)
    if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') document.removeEventListener('visibilitychange', onVisibility)
    if (sidebarTrackedRoutes.length > 0 && sidebarTrackedRoutes.every(route => routes.includes(route))) sidebarTrackedRoutes = []
  }
}
