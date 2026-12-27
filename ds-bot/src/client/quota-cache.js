// Shared client-side quota cache for Settings → Usage and Settings → Models.
// Single-flight reads, monotonic invalidation gates and subscription fan-out;
// no sidebar store here (quota-store.js is the sidebar's route-keyed store).
import { call } from './api.js'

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

export function invalidateUnsupportedQuota(route) {
  if (!route) return false
  if (quotaCache.has(route) || quotaInFlight.has(route)) {
    invalidateClientQuotas([route])
    return true
  }
  // A bulk warmClientQuotas() call may be in flight without populating quotaInFlight;
  // advance the per-route fence silently so its pre-flip response cannot backfill quotaCache.
  routeMinSeq.set(route, nextQuotaSeq++)
  routeInvalidatedAt.set(route, Date.now())
  return false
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