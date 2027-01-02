// Process-lifetime secret resolver for external secret providers.
// - Lock-free fast path on cache hit (including cached errors so repeated tool calls
//   do not keep prompting for Touch ID).
// - Single-flight deduplication and grouped batching by (providerId, configKey) on miss.
// - Per-caller AbortSignal isolation so aborting one caller never cancels shared batches
//   while another caller is still waiting; aborts underlying driver only when all callers abort.
// - Manual `invalidate(providerId?)` and targeted `invalidateRef(providerId, config, ref)`.
// - A driver call is raced against a host timeout and the batch abort signal, so a driver
//   that hangs or ignores AbortSignal never pins its waiters or the group lock.

import { MAX_VALUE, MIN_VALUE } from '../secret-value.js'
import { SECRET_PROVIDER_DRIVER_TIMEOUT_MS, secretResolutionAbortError as abortError, withDriverTimeout } from './driver-timeout.js'

function configKeyOf(config) {
  if (!config || typeof config !== 'object') return ''
  const keys = Object.keys(config).sort()
  return JSON.stringify(keys.map(key => [key, config[key]]))
}

function isAbortLikeError(error) {
  return error?.code === 'ABORT_ERR' || error?.name === 'AbortError'
}

export function secretResolutionKey(providerId, reference) {
  return `${providerId}\0${reference}`
}

class SecretResolutionMap extends Map {
  #byReference = new Map()

  setResult(providerId, reference, outcome) {
    const key = secretResolutionKey(providerId, reference)
    super.set(key, outcome)
    let keys = this.#byReference.get(reference)
    if (keys === undefined) {
      keys = new Set()
      this.#byReference.set(reference, keys)
    }
    keys.add(key)
    return this
  }

  get(key) {
    if (super.has(key)) return super.get(key)
    const keys = this.#byReference.get(key)
    if (keys !== undefined && keys.size === 1) {
      return super.get(keys.values().next().value)
    }
    return undefined
  }

  has(key) {
    if (super.has(key)) return true
    const keys = this.#byReference.get(key)
    return keys !== undefined && keys.size === 1
  }
}

export function createSecretResolver({ registry, driverTimeoutMs = SECRET_PROVIDER_DRIVER_TIMEOUT_MS }) {
  /** @type {Map<string, { ok: true, value: string } | { ok: false, error: Error }>} */
  const cache = new Map()
  /** @type {Map<string, { promise: Promise<{ ok: true, value: string } | { ok: false, error: Error }>, batch: { controller: AbortController, waiters: Set<object>, settled: boolean, entries: Array<{ key: string, entry: object }> } }>} */
  const inflight = new Map()
  /** @type {Map<string, Promise<void>>} */
  const groupLocks = new Map()
  /** @type {Set<{ providerId: string, controller: AbortController, forceController: AbortController, waiters: Set<object>, settled: boolean, entries: Array<{ key: string, entry: object }> }>} */
  const activeBatches = new Set()
  /** @type {Map<string, number>} */
  const keyGenerations = new Map()
  /** @type {Map<string, number>} */
  const providerGenerations = new Map()
  let globalGeneration = 0

  const entryKey = (providerId, configKey, reference) => `${providerId}\0${configKey}\0${reference}`
  const providerGenOf = providerId => providerGenerations.get(providerId) ?? 0
  const isFreshForCache = (group, item) => (
    globalGeneration === group.globalGen
    && providerGenOf(group.providerId) === group.providerGen
    && (keyGenerations.get(item.key) ?? 0) === item.keyGen
  )
  const clearInflight = (item) => {
    if (inflight.get(item.key) === item.entry) inflight.delete(item.key)
  }
  const clearBatchInflight = (batch) => {
    if (!Array.isArray(batch?.entries)) return
    for (const item of batch.entries) {
      clearInflight(item)
    }
  }
  const isTransient = (providerId, reference, item) => {
    if (item?.transient === true) return true
    try {
      return registry.get(providerId)?.isTransientReference?.(reference) === true
    } catch {
      return false
    }
  }
  const abortBatches = (entries, { force = true } = {}) => {
    const batches = new Set()
    for (const entry of entries) {
      const batch = entry?.batch ?? entry
      if (batch && batch.settled !== true) batches.add(batch)
    }
    for (const batch of batches) {
      if (force) batch.forceController.abort()
      batch.controller.abort()
    }
  }

  function getCached(providerId, config, reference) {
    if (isTransient(providerId, reference)) return undefined
    return cache.get(entryKey(providerId, configKeyOf(config), reference))
  }

  function invalidate(providerId) {
    if (providerId === undefined || providerId === null || providerId === '') {
      globalGeneration += 1
      providerGenerations.clear()
      cache.clear()
      abortBatches([...inflight.values(), ...activeBatches])
      inflight.clear()
      // Never clear `groupLocks` directly: `abortBatches` triggers `withDriverTimeout`
      // abort settlement immediately so each queued `settled.finally` releases its lock
      // in order without letting a fresh batch overlap an aborting one.
      keyGenerations.clear()
      return
    }
    providerGenerations.set(providerId, providerGenOf(providerId) + 1)
    const prefix = `${providerId}\0`
    for (const key of cache.keys()) {
      if (key.startsWith(prefix)) cache.delete(key)
    }
    const invalidated = []
    for (const [key, entry] of inflight.entries()) {
      if (key.startsWith(prefix)) {
        invalidated.push(entry)
        inflight.delete(key)
      }
    }
    for (const batch of activeBatches) {
      if (batch.providerId === providerId) invalidated.push(batch)
    }
    abortBatches(invalidated)
    for (const key of keyGenerations.keys()) {
      if (key.startsWith(prefix)) keyGenerations.delete(key)
    }
  }

  function invalidateRef(providerId, config, reference) {
    if (!providerId || !reference) return
    const configKey = configKeyOf(config)
    const key = entryKey(providerId, configKey, reference)
    cache.delete(key)
    const existing = inflight.get(key)
    inflight.delete(key)
    keyGenerations.set(key, (keyGenerations.get(key) ?? 0) + 1)
    // Never delete `groupLocks` directly: a sibling ref or multi-ref batch may still be
    // running `driver.readBatch` under the same lock. If invalidating this ref leaves its
    // batch with no remaining active entries, abort the batch so `withDriverTimeout` settles
    // it and `settled.finally` releases the lock without breaking serialization.
    if (existing?.batch && existing.batch.settled !== true) {
      const hasRemaining = existing.batch.entries.some(({ key: entryK, entry }) => inflight.get(entryK) === entry)
      if (!hasRemaining) {
        existing.batch.forceController.abort()
        existing.batch.controller.abort()
      }
    }
  }

  function allCachedValues() {
    const out = []
    for (const [key, entry] of cache.entries()) {
      if (entry.ok) {
        const parts = key.split('\0')
        out.push({ providerId: parts[0], reference: parts.slice(2).join('\0'), value: entry.value })
      }
    }
    return out
  }

  async function resolve(items, { signal } = {}) {
    if (signal?.aborted) throw abortError()
    const list = Array.isArray(items) ? items : []
    const results = new SecretResolutionMap()
    if (list.length === 0) return results

    // Lock-free fast path: when every requested item is cached, return immediately.
    const missed = []
    for (const item of list) {
      const configKey = configKeyOf(item.config)
      const key = entryKey(item.providerId, configKey, item.reference)
      const volatile = isTransient(item.providerId, item.reference, item)
      const hit = volatile ? undefined : cache.get(key)
      if (hit !== undefined) {
        results.setResult(item.providerId, item.reference, hit)
      } else {
        missed.push({ ...item, configKey, key, volatile })
      }
    }
    if (missed.length === 0) return results

    // Deduplicate against already in-flight requests, and group fresh misses by
    // (providerId, configKey) so each provider unlocks in a single batch.
    const waits = []
    const attachedBatches = new Set()
    const waiterToken = {}
    /** @type {Map<string, { providerId: string, config: any, configKey: string, globalGen: number, providerGen: number, batch: { controller: AbortController, waiters: Set<object>, settled: boolean, entries: Array<{ key: string, entry: object }> }, items: Map<string, { reference: string, key: string, keyGen: number, entry: { promise: Promise<{ ok: true, value: string } | { ok: false, error: Error }>, batch: { controller: AbortController, waiters: Set<object>, settled: boolean, entries: Array<{ key: string, entry: object }> } }, resolve: Function }> }>} */
    const freshGroups = new Map()

    const attachBatch = (batch) => {
      if (attachedBatches.has(batch)) return
      attachedBatches.add(batch)
      batch.waiters.add(waiterToken)
    }

    for (const item of missed) {
      const existing = inflight.get(item.key)
      if (existing !== undefined && !existing.batch.controller.signal.aborted) {
        attachBatch(existing.batch)
        waits.push(existing.promise.then(res => results.setResult(item.providerId, item.reference, res)))
        continue
      }
      const groupKey = `${item.providerId}\0${item.configKey}`
      let group = freshGroups.get(groupKey)
      if (group === undefined) {
        const batch = {
          providerId: item.providerId,
          controller: new AbortController(),
          forceController: new AbortController(),
          waiters: new Set(),
          settled: false,
          entries: [],
        }
        activeBatches.add(batch)
        group = {
          providerId: item.providerId,
          config: item.config,
          configKey: item.configKey,
          globalGen: globalGeneration,
          providerGen: providerGenOf(item.providerId),
          batch,
          items: new Map(),
        }
        freshGroups.set(groupKey, group)
      }
      attachBatch(group.batch)
      if (group.items.has(item.key)) continue
      let done
      const promise = new Promise(resolveItem => { done = resolveItem })
      const entry = { promise, batch: group.batch }
      inflight.set(item.key, entry)
      group.batch.entries.push({ key: item.key, entry })
      group.items.set(item.key, {
        reference: item.reference,
        key: item.key,
        keyGen: keyGenerations.get(item.key) ?? 0,
        volatile: item.volatile === true,
        entry,
        resolve: done,
      })
      waits.push(promise.then(res => results.setResult(item.providerId, item.reference, res)))
    }

    for (const [groupKey, group] of freshGroups.entries()) {
      const { batch } = group
      const prev = groupLocks.get(groupKey) ?? Promise.resolve()
      const job = prev.then(async () => {
        const pending = []
        for (const item of group.items.values()) {
          const hit = item.volatile ? undefined : cache.get(item.key)
          if (hit !== undefined) {
            clearInflight(item)
            item.resolve(hit)
          } else {
            pending.push(item)
          }
        }
        if (pending.length === 0) {
          batch.settled = true
          return
        }

        if (batch.controller.signal.aborted) {
          batch.settled = true
          const err = abortError()
          for (const item of pending) {
            clearInflight(item)
            item.resolve({ ok: false, error: err })
          }
          return
        }

        const driver = registry.get(group.providerId)
        if (!driver) {
          batch.settled = true
          const error = Object.assign(new Error(`Unknown secret provider "${group.providerId}".`), { code: 'SECRET_PROVIDER_UNKNOWN' })
          for (const item of pending) {
            const outcome = { ok: false, error }
            if (!item.volatile && isFreshForCache(group, item)) {
              cache.set(item.key, outcome)
            }
            clearInflight(item)
            item.resolve(outcome)
          }
          return
        }

        try {
          const resolvedMap = await withDriverTimeout(
            driverSignal => driver.readBatch(group.config, pending.map(item => item.reference), driverSignal),
            {
              providerId: group.providerId,
              signal: batch.forceController.signal,
              driverAbortSignal: batch.controller.signal,
              timeoutMs: driverTimeoutMs,
            },
          )
          const resolvedAt = Date.now()
          batch.settled = true
          for (const item of pending) {
            const raw = resolvedMap.get(item.reference)
            const value = typeof raw === 'string' ? raw : raw?.ok === true ? raw.value : undefined
            let outcome
            if (typeof value === 'string') {
              outcome = value.length <= MAX_VALUE && value.trim().length >= MIN_VALUE && !value.includes('\0')
                ? { ok: true, value }
                : {
                    ok: false,
                    error: Object.assign(new Error('External secret value does not meet vault requirements.'), { code: 'SECRET_PROVIDER_INVALID_VALUE' }),
                  }
            } else if (raw && typeof raw === 'object' && raw.ok === false && raw.error) {
              const err = raw.error instanceof Error ? raw.error : new Error(String(raw.error))
              outcome = { ok: false, error: err }
            } else {
              outcome = {
                ok: false,
                error: Object.assign(new Error(`Secret provider "${group.providerId}" did not return a value for ${item.reference}.`), { code: 'SECRET_PROVIDER_MISSING' }),
              }
            }
            if (item.volatile && outcome.ok) outcome.resolvedAt = resolvedAt
            const skipCache = batch.controller.signal.aborted || (!outcome.ok && isAbortLikeError(outcome.error))
            if (!skipCache && !item.volatile && isFreshForCache(group, item)) {
              cache.set(item.key, outcome)
            }
            clearInflight(item)
            item.resolve(outcome)
          }
        } catch (error) {
          batch.settled = true
          const err = error instanceof Error ? error : new Error(String(error))
          // A host timeout is not the provider's answer: abort the batch controller too so
          // any driver listeners cancel, and never cache a timeout so retries can run.
          const timedOut = err.code === 'SECRET_PROVIDER_TIMEOUT'
          if (timedOut && !batch.controller.signal.aborted) {
            try { batch.controller.abort(err) } catch { /* ignore */ }
          }
          const batchAborted = batch.controller.signal.aborted || isAbortLikeError(err)
          for (const item of pending) {
            const outcome = { ok: false, error: err }
            // Cache provider errors so subsequent tool calls don't repeatedly pop OS prompts;
            // skip caching when the batch was aborted/canceled or timed out before completion.
            if (!batchAborted && !timedOut && !item.volatile && isFreshForCache(group, item)) {
              cache.set(item.key, outcome)
            }
            clearInflight(item)
            item.resolve(outcome)
          }
        }
      })
      const settled = job.catch(() => {})
      groupLocks.set(groupKey, settled)
      settled.finally(() => {
        activeBatches.delete(batch)
        if (groupLocks.get(groupKey) === settled) groupLocks.delete(groupKey)
      })
    }

    const detachWaiter = (propagateAbort) => {
      for (const batch of attachedBatches) {
        batch.waiters.delete(waiterToken)
        if (propagateAbort && !batch.settled && batch.waiters.size === 0) {
          // Evict aborted entries immediately so a later caller never coalesces onto
          // a queued batch that was already canceled behind `groupLocks`.
          clearBatchInflight(batch)
          batch.controller.abort()
        }
      }
      attachedBatches.clear()
    }

    if (!signal) {
      try {
        await Promise.all(waits)
        return results
      } finally {
        detachWaiter(false)
      }
    }

    let onAbort
    const abortPromise = new Promise((_, reject) => {
      onAbort = () => {
        detachWaiter(true)
        reject(abortError())
      }
      if (signal.aborted) {
        onAbort()
      } else {
        signal.addEventListener('abort', onAbort, { once: true })
      }
    })

    try {
      await Promise.race([Promise.all(waits), abortPromise])
      return results
    } finally {
      signal.removeEventListener('abort', onAbort)
      detachWaiter(false)
    }
  }

  return {
    getCached,
    resolve,
    invalidate,
    invalidateRef,
    allCachedValues,
  }
}
