// On-demand, microtask-coalesced client cache for resolved show_view snapshots.
//
// Keeps historical `@turn:viewId` and `base_revision` view payloads out of every
// `/api/bot/state` broadcast: `WidgetCell` queries only the keys/prefixes visible in
// the mounted transcript window, coalesced per session into batched `resolved-views`
// RPCs and invalidated automatically by the lightweight `roster.resolvedViewsRev`.
import { useEffect, useState } from 'react'

const MAX_SESSIONS = 24
const MAX_ENTRIES_PER_SESSION = 256
const MAX_TOKENS_PER_SESSION = 256
const MAX_BATCH_KEYS = 64
const MAX_BATCH_PREFIXES = 32

/** @type {Map<string, any>} */
const sessions = new Map()

function getBucket(sessionId) {
  let bucket = sessions.get(sessionId)
  if (bucket !== undefined) {
    sessions.delete(sessionId)
    sessions.set(sessionId, bucket)
    return bucket
  }
  bucket = {
    rev: 0,
    entries: new Map(),   // key -> { value: object | null, rev: number }
    prefixes: new Map(),  // prefix -> { rev: number }
    failed: new Map(),    // token -> number (hostRev at failure)
    inFlight: new Map(),  // token -> active batch count
    pending: null,        // { keys: Set<string>, prefixes: Set<string>, fetcher: Function, hostRev: number }
    doneTokens: new Set(),
    listeners: new Set(),
    gen: 0,
  }
  sessions.set(sessionId, bucket)
  if (sessions.size > MAX_SESSIONS) {
    for (const [key, item] of sessions) {
      if (sessions.size <= MAX_SESSIONS) break
      if (key === sessionId || item.listeners.size > 0 || item.inFlight.size > 0 || item.pending !== null) continue
      sessions.delete(key)
    }
  }
  return bucket
}

function setEntry(bucket, key, value, rev) {
  const existing = bucket.entries.get(key)
  if (existing !== undefined && rev < existing.rev) return
  bucket.entries.delete(key)
  bucket.entries.set(key, { value, rev })
  if (bucket.entries.size > MAX_ENTRIES_PER_SESSION) {
    const oldest = bucket.entries.keys().next().value
    if (oldest !== undefined && oldest !== key) bucket.entries.delete(oldest)
  }
}

function setPrefix(bucket, prefix, rev) {
  const existing = bucket.prefixes.get(prefix)
  if (existing !== undefined && rev < existing.rev) return
  bucket.prefixes.set(prefix, { rev })
}

function noteDoneToken(bucket, token) {
  bucket.doneTokens.add(token)
  if (bucket.doneTokens.size > MAX_TOKENS_PER_SESSION) {
    const oldest = bucket.doneTokens.values().next().value
    if (oldest !== undefined) bucket.doneTokens.delete(oldest)
  }
}

function incInFlight(bucket, token) {
  bucket.inFlight.set(token, (bucket.inFlight.get(token) ?? 0) + 1)
}

function decInFlight(bucket, token) {
  const next = (bucket.inFlight.get(token) ?? 0) - 1
  if (next <= 0) bucket.inFlight.delete(token)
  else bucket.inFlight.set(token, next)
}

function notify(bucket) {
  bucket.gen += 1
  for (const listener of Array.from(bucket.listeners)) listener()
}

function scheduleFetch(sessionId, fetcher, { keys = [], prefixes = [] }, hostRev) {
  if (keys.length === 0 && prefixes.length === 0) return
  const bucket = getBucket(sessionId)
  if (bucket.pending === null) {
    bucket.pending = { keys: new Set(), prefixes: new Set(), fetcher, hostRev }
    const pending = bucket.pending
    queueMicrotask(() => {
      if (bucket.pending === pending) bucket.pending = null
      if (sessions.get(sessionId) !== bucket || bucket.listeners.size === 0) return
      const allKeys = [...pending.keys]
      const allPrefixes = [...pending.prefixes]
      if (allKeys.length === 0 && allPrefixes.length === 0) return
      const runBatch = (batchKeys, batchPrefixes) => {
        const tokens = [...batchKeys, ...batchPrefixes.map(prefix => `p:${prefix}`)]
        for (const token of tokens) incInFlight(bucket, token)
        let request
        try {
          request = Promise.resolve(pending.fetcher(sessionId, { keys: batchKeys, prefixes: batchPrefixes }))
        } catch (error) {
          request = Promise.reject(error)
        }
        request
          .then((result) => {
            const serverRev = Number.isInteger(result?.rev) && result.rev >= 0 ? result.rev : 0
            if (serverRev > bucket.rev) bucket.rev = serverRev
            const records = result?.entries !== null && typeof result?.entries === 'object' && !Array.isArray(result.entries)
              ? result.entries
              : {}
            for (const key of batchKeys) {
              bucket.failed.delete(key)
              const entry = Object.hasOwn(records, key) ? records[key] : null
              setEntry(bucket, key, entry, serverRev)
            }
            for (const prefix of batchPrefixes) {
              bucket.failed.delete(`p:${prefix}`)
              setPrefix(bucket, prefix, serverRev)
            }
            for (const key of Object.keys(records)) {
              if (!batchKeys.includes(key)) setEntry(bucket, key, records[key], serverRev)
            }
          })
          .catch(() => {
            for (const token of tokens) bucket.failed.set(token, pending.hostRev)
          })
          .finally(() => {
            for (const token of tokens) decInFlight(bucket, token)
            notify(bucket)
          })
      }
      const keyGroups = []
      for (let i = 0; i < allKeys.length; i += MAX_BATCH_KEYS) keyGroups.push(allKeys.slice(i, i + MAX_BATCH_KEYS))
      const prefixGroups = []
      for (let i = 0; i < allPrefixes.length; i += MAX_BATCH_PREFIXES) prefixGroups.push(allPrefixes.slice(i, i + MAX_BATCH_PREFIXES))
      const count = Math.max(keyGroups.length, prefixGroups.length)
      for (let i = 0; i < count; i += 1) {
        runBatch(keyGroups[i] ?? [], prefixGroups[i] ?? [])
      }
    })
  } else {
    bucket.pending.fetcher = fetcher
    if (hostRev > bucket.pending.hostRev) bucket.pending.hostRev = hostRev
  }
  for (const key of keys) bucket.pending.keys.add(key)
  for (const prefix of prefixes) bucket.pending.prefixes.add(prefix)
}

function isArchivedSession(roster, sessionId) {
  if (!roster || typeof roster !== 'object' || !sessionId) return false
  const bot = roster.byId?.[sessionId]
  if (bot !== undefined && bot.sessionId !== undefined && bot.sessionId !== sessionId) return true
  const room = roster.roomsById?.[sessionId]
  if (room !== undefined && room.sessionId !== undefined && room.sessionId !== sessionId) return true
  return false
}

function collectSavedFromBucket(bucket, query, inline) {
  let out
  const put = (key, value) => {
    if (value === undefined || value === null) return
    out ??= {}
    out[key] = value
  }
  if (bucket !== undefined) {
    for (const key of query.keys) {
      const record = bucket.entries.get(key)
      if (record !== undefined && record.value !== null) put(key, record.value)
    }
    if (query.prefixes.length > 0) {
      for (const [key, record] of bucket.entries) {
        if (record.value === null || key.startsWith('@')) continue
        if (query.prefixes.some(prefix => key.startsWith(prefix))) put(key, record.value)
      }
    }
  }
  if (inline !== undefined && inline !== null && typeof inline === 'object') {
    if (out === undefined) return inline
    return { ...out, ...inline }
  }
  return out
}

export function resetResolvedViewsCache() {
  sessions.clear()
}

export function useResolvedViews({ sessionId, query, roster, actions, done, refreshKey = '' }) {
  const inline = sessionId !== undefined ? roster?.resolvedViews?.[sessionId] : undefined
  const fetcher = typeof actions?.resolvedViews === 'function' ? actions.resolvedViews : undefined
  const hostRev = Number.isInteger(roster?.resolvedViewsRev?.[sessionId]) && roster.resolvedViewsRev[sessionId] > 0
    ? roster.resolvedViewsRev[sessionId]
    : 0
  const archived = isArchivedSession(roster, sessionId)
  const [, setTick] = useState(0)

  const queryKeys = query?.keys ?? []
  const queryPrefixes = query?.prefixes ?? []
  const keysSig = queryKeys.join('\0')
  const prefixesSig = queryPrefixes.join('\0')
  const enabled = Boolean(sessionId) && fetcher !== undefined && (queryKeys.length > 0 || queryPrefixes.length > 0)
  const bucket = enabled ? sessions.get(sessionId) : undefined

  const missingKeys = []
  const missingPrefixes = []
  let anyInFlight = false
  let hasExisting = false

  if (enabled) {
    for (const key of queryKeys) {
      if (inline !== undefined && Object.hasOwn(inline, key)) {
        hasExisting = true
        continue
      }
      const record = bucket?.entries.get(key)
      if (record?.value !== undefined && record.value !== null) hasExisting = true
      const inFlight = (bucket?.inFlight.get(key) ?? 0) > 0 || bucket?.pending?.keys.has(key) === true
      if (inFlight) anyInFlight = true
      const failedAt = bucket?.failed.get(key)
      if (record === undefined || record.rev < hostRev) {
        if (!inFlight && failedAt !== hostRev) missingKeys.push(key)
      }
    }
    for (const prefix of queryPrefixes) {
      const token = `p:${prefix}`
      const record = bucket?.prefixes.get(prefix)
      const inFlight = (bucket?.inFlight.get(token) ?? 0) > 0 || bucket?.pending?.prefixes.has(prefix) === true
      if (inFlight) anyInFlight = true
      const failedAt = bucket?.failed.get(token)
      if (record === undefined || record.rev < hostRev) {
        if (!inFlight && failedAt !== hostRev) missingPrefixes.push(prefix)
      }
    }
  }

  // A settled named/patch call may arrive over the live session stream before the next
  // `/api/bot/state` poll delivers the bumped `resolvedViewsRev`. Trigger a single refresh
  // for this settled call identity so the original card updates in place immediately.
  const doneToken = enabled && done === true && refreshKey !== '' && (keysSig !== '' || prefixesSig !== '')
    ? `${keysSig}|${prefixesSig}::${refreshKey}`
    : ''
  const needsDoneRefresh = doneToken !== '' && bucket?.doneTokens.has(doneToken) !== true
    && (inline === undefined || !queryKeys.every(key => Object.hasOwn(inline, key)))
  const shouldFetch = enabled && (
    ((hostRev > 0 || archived || done === true) && (missingKeys.length > 0 || missingPrefixes.length > 0))
    || needsDoneRefresh
  )

  useEffect(() => {
    if (!enabled) return undefined
    const target = getBucket(sessionId)
    const onUpdate = () => setTick(value => value + 1)
    target.listeners.add(onUpdate)
    return () => { target.listeners.delete(onUpdate) }
  }, [enabled, sessionId])

  useEffect(() => {
    if (!shouldFetch) return
    const target = getBucket(sessionId)
    const keysToFetch = needsDoneRefresh ? queryKeys : missingKeys
    const prefixesToFetch = needsDoneRefresh ? queryPrefixes : missingPrefixes
    if (needsDoneRefresh && doneToken !== '') noteDoneToken(target, doneToken)
    if (keysToFetch.length === 0 && prefixesToFetch.length === 0) return
    scheduleFetch(sessionId, fetcher, { keys: keysToFetch, prefixes: prefixesToFetch }, hostRev)
  }, [shouldFetch, sessionId, fetcher, keysSig, prefixesSig, hostRev, doneToken])

  if (!enabled) return { saved: inline, loading: false }

  const saved = collectSavedFromBucket(bucket, { keys: queryKeys, prefixes: queryPrefixes }, inline)
  // Suppress initial flash of duplicate cards while fetching known server records,
  // but never blank out an already-rendered card during an in-place refresh.
  const waitingForInitial = !hasExisting
    && (hostRev > 0 || archived || anyInFlight)
    && (anyInFlight || missingKeys.length > 0 || missingPrefixes.length > 0)
  return { saved, loading: waitingForInitial }
}
