// Per-session durable storage and on-demand lookup for resolved show_view snapshots.
//
// In-place updated cards (`@turn:viewId`) stay valid for the life of their chat part
// so old cards never split back into duplicates when scrolling up, while keeping large
// view ASTs and HTML documents out of `state.json` and out of every `/api/bot/state`
// broadcast.
//
// Files live under `<home>/resolved-views/<safe-session>.json`, written atomically
// under the team write lease. Active sessions are warmed on load so synchronous host
// readers (`displayItems` on live events/feed) stay zero-latency; archived earlier
// parts load lazily on demand (`partPage` / `earlierPage` / `resolved-views` endpoint)
// with a bounded in-memory LRU cache.
import { createHash, randomUUID } from 'node:crypto'
import { mkdir, readFile, unlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { replaceFile } from './files.js'

const SAFE_SESSION_ID = /^[a-z0-9_-]{1,120}$/
const WIN_RESERVED = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i
const MAX_CACHED_SESSIONS = 128
const MAX_QUERY_KEYS = 64
const MAX_QUERY_PREFIXES = 32

export function resolvedViewsFile(sessionId) {
  const raw = String(sessionId ?? '')
  if (SAFE_SESSION_ID.test(raw) && !WIN_RESERVED.test(raw)) return `${raw}.json`
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 32)
  return `h.${digest}.json`
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const sessionIdOf = id => (typeof id === 'string' && id !== '' ? id : undefined)
const hasOwnEntries = obj => isPlainObject(obj) && Object.keys(obj).length > 0

function sanitizeMap(raw) {
  if (!isPlainObject(raw)) return undefined
  const out = {}
  let count = 0
  for (const key of Object.keys(raw)) {
    const value = raw[key]
    if (!isPlainObject(value)) continue
    out[key] = value
    count += 1
  }
  return count > 0 ? out : undefined
}

export function install(rt) {
  const { ctx, home, state, warn } = rt
  const dir = typeof home === 'string' && home !== '' ? join(home, 'resolved-views') : undefined

  /** @type {Map<string, Record<string, any> | null>} */
  const cache = new Map()
  /** @type {Map<string, number>} */
  const revs = new Map()
  /** @type {Map<string, Promise<Record<string, any> | undefined>>} */
  const inFlightReads = new Map()
  /** @type {Map<string, Promise<unknown>>} */
  const pendingOps = new Map()
  /** @type {Map<string, number>} */
  const opSeq = new Map()
  let stopped = false

  const activeSessionIds = () => {
    const ids = new Set()
    for (const bot of Object.values(state.bots ?? {})) {
      const current = sessionIdOf(rt.chatOf?.(bot?.id) ?? bot?.sessionId ?? bot?.id)
      if (current !== undefined) ids.add(current)
      if (Array.isArray(bot?.tasks)) {
        for (const task of bot.tasks) {
          if (task?.status === 'done' || task?.status === 'failed' || task?.status === 'cancelled') continue
          const sid = sessionIdOf(task?.sessionId)
          if (sid !== undefined) ids.add(sid)
        }
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      const roomSid = sessionIdOf(rt.sessionOfRoom?.(room) ?? room?.sessionId ?? room?.id)
      if (roomSid !== undefined) ids.add(roomSid)
      if (isPlainObject(room?.sessions)) {
        for (const sid of Object.values(room.sessions)) {
          const clean = sessionIdOf(sid)
          if (clean !== undefined) ids.add(clean)
        }
      }
    }
    if (rt.chatOwners !== undefined) {
      for (const sid of rt.chatOwners.keys()) ids.add(sid)
    }
    if (rt.groupOwners !== undefined) {
      for (const sid of rt.groupOwners.keys()) ids.add(sid)
    }
    if (rt.roomOwners !== undefined) {
      for (const sid of rt.roomOwners.keys()) ids.add(sid)
    }
    return ids
  }

  const touchCache = (sid, value) => {
    cache.delete(sid)
    cache.set(sid, value)
    if (cache.size <= MAX_CACHED_SESSIONS) return
    const active = activeSessionIds()
    for (const key of cache.keys()) {
      if (cache.size <= MAX_CACHED_SESSIONS) break
      if (key === sid || active.has(key) || pendingOps.has(key)) continue
      cache.delete(key)
    }
  }

  const cleanupSeq = (sid) => {
    if (!pendingOps.has(sid) && !inFlightReads.has(sid)) opSeq.delete(sid)
  }

  const queueOp = (sid, run) => {
    const prev = pendingOps.get(sid) ?? Promise.resolve()
    const next = prev.then(run, run)
    const settled = next.catch(() => {})
    pendingOps.set(sid, settled)
    settled.finally(() => {
      if (pendingOps.get(sid) === settled) {
        pendingOps.delete(sid)
        cleanupSeq(sid)
      }
    })
    return next
  }

  const bumpRev = (sid) => {
    const next = (revs.get(sid) ?? 0) + 1
    revs.set(sid, next)
    return next
  }

  const inlineOf = (sid) => sanitizeMap(rt.own(state.resolvedViews, sid))

  // Synchronous read used by `displayItems()` and `show_view`. Combines cached disk
  // state with any legacy/in-memory `state.resolvedViews[sid]` overlay.
  const resolvedViewsOf = (sessionId) => {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return undefined
    const cached = cache.get(sid)
    const disk = isPlainObject(cached) ? cached : undefined
    const inline = inlineOf(sid)
    if (disk === undefined) return inline
    if (inline === undefined) return disk
    return { ...disk, ...inline }
  }

  const resolvedViewsRevOf = (sessionId) => {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return 0
    const rev = revs.get(sid) ?? 0
    if (rev > 0) return rev
    return hasOwnEntries(rt.own(state.resolvedViews, sid)) ? 1 : 0
  }

  async function readFromDisk(sid) {
    if (dir === undefined) return null
    try {
      const text = await readFile(join(dir, resolvedViewsFile(sid)), 'utf8')
      return sanitizeMap(JSON.parse(text)) ?? null
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        warn?.('ds-bot: resolved views for %s could not be read: %s', sid, error?.code ?? error)
      }
      return null
    }
  }

  // Loads one session's resolved views from disk on demand (coalescing concurrent reads).
  async function loadResolvedViews(sessionId) {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return undefined
    if (cache.has(sid)) {
      const value = cache.get(sid)
      touchCache(sid, value)
      return resolvedViewsOf(sid)
    }
    const existing = inFlightReads.get(sid)
    if (existing !== undefined) return existing
    const seqAtStart = opSeq.get(sid) ?? 0
    const job = (async () => {
      const disk = await readFromDisk(sid)
      if (!stopped && (opSeq.get(sid) ?? 0) === seqAtStart && !cache.has(sid)) {
        touchCache(sid, disk)
        if (disk !== null && !revs.has(sid)) revs.set(sid, 1)
      }
      return resolvedViewsOf(sid)
    })().finally(() => {
      if (inFlightReads.get(sid) === job) {
        inFlightReads.delete(sid)
        cleanupSeq(sid)
      }
    })
    inFlightReads.set(sid, job)
    return job
  }

  async function persistFile(sid, data, lease) {
    if (dir === undefined || stopped) return false
    const check = () => {
      if (stopped) throw Object.assign(new Error('Host stopped'), { code: 'ELOCKLOST' })
      if (typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(lease, `resolved-views:${sid}`)
      } else if (rt.readOnly?.() !== undefined) {
        throw Object.assign(new Error('Read-only host'), { code: 'bot/read-only' })
      }
    }
    const target = join(dir, resolvedViewsFile(sid))
    if (data === null) {
      check()
      await unlink(target).catch((error) => {
        if (error?.code !== 'ENOENT') throw error
      })
      return true
    }
    const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
    try {
      check()
      await mkdir(dir, { recursive: true })
      check()
      await writeFile(temp, JSON.stringify(data), { encoding: 'utf8', flush: true })
      check()
      await replaceFile(temp, target)
      return true
    } catch (error) {
      await unlink(temp).catch(() => {})
      throw error
    }
  }

  // Updates one session's resolved views in memory, bumps its live revision, and
  // persists atomically to `<home>/resolved-views/<safe-session>.json` without
  // bloating `state.json`.
  function setResolvedViews(sessionId, next) {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined) return Promise.resolve(false)
    const clean = sanitizeMap(next) ?? null
    const seq = (opSeq.get(sid) ?? 0) + 1
    opSeq.set(sid, seq)
    touchCache(sid, clean)
    if (clean === null) revs.delete(sid)
    else bumpRev(sid)
    if (state.resolvedViews !== undefined && Object.hasOwn(state.resolvedViews, sid)) {
      delete state.resolvedViews[sid]
    }
    rt.notifyLive?.()
    if (dir === undefined || stopped || rt.readOnly?.() !== undefined) return Promise.resolve(false)
    const lease = rt.teamWriteLease?.()
    return queueOp(sid, async () => {
      if (stopped || rt.readOnly?.() !== undefined) return false
      try {
        return await persistFile(sid, clean, lease)
      } catch (error) {
        if (error?.code !== 'ELOCKLOST' && error?.code !== 'bot/read-only') {
          warn?.('ds-bot: resolved views for %s not saved: %s', sid, error?.code ?? error)
        }
        return false
      }
    })
  }

  function deleteResolvedViews(sessionIds) {
    const raw = Array.isArray(sessionIds) ? sessionIds : [sessionIds]
    const ids = [...new Set(raw.map(sessionIdOf).filter(Boolean))]
    if (ids.length === 0) return Promise.resolve()
    let notified = false
    for (const sid of ids) {
      opSeq.set(sid, (opSeq.get(sid) ?? 0) + 1)
      cache.delete(sid)
      if (revs.delete(sid)) notified = true
      if (state.resolvedViews !== undefined && Object.hasOwn(state.resolvedViews, sid)) {
        delete state.resolvedViews[sid]
        notified = true
      }
    }
    if (notified) rt.notifyLive?.()
    if (dir === undefined || stopped || rt.readOnly?.() !== undefined) return Promise.resolve()
    const lease = rt.teamWriteLease?.()
    return Promise.all(ids.map(sid => queueOp(sid, async () => {
      if (stopped || rt.readOnly?.() !== undefined) return
      try {
        await persistFile(sid, null, lease)
      } catch (error) {
        if (error?.code !== 'ELOCKLOST' && error?.code !== 'bot/read-only') {
          warn?.('ds-bot: resolved views for %s could not be deleted: %s', sid, error?.code ?? error)
        }
      }
    }))).then(() => {})
  }

  // Migrates legacy `state.resolvedViews` entries out of `state.json` into per-session
  // files under `<home>/resolved-views/` so subsequent `rt.save()` calls stay small.
  async function migrateLegacyResolvedViews() {
    if (stopped || rt.readOnly?.() !== undefined || !isPlainObject(state.resolvedViews)) return false
    const sids = Object.keys(state.resolvedViews)
    if (sids.length === 0) return false
    const lease = rt.teamWriteLease?.()
    let changed = false
    for (const sid of sids) {
      if (stopped || rt.readOnly?.() !== undefined) break
      const legacy = sanitizeMap(state.resolvedViews[sid])
      if (legacy === undefined) {
        delete state.resolvedViews[sid]
        changed = true
        continue
      }
      const existing = await readFromDisk(sid)
      // Disk entries written by newer versions win over stale legacy state.json keys.
      const merged = existing === null ? legacy : { ...legacy, ...existing }
      try {
        await persistFile(sid, merged, lease)
        touchCache(sid, merged)
        if (!revs.has(sid)) revs.set(sid, 1)
        delete state.resolvedViews[sid]
        changed = true
      } catch (error) {
        if (error?.code === 'ELOCKLOST' || error?.code === 'bot/read-only') break
        warn?.('ds-bot: migrating resolved views for %s failed: %s', sid, error?.code ?? error)
      }
    }
    return changed
  }

  async function warmActiveSessions({ prevCache } = {}) {
    const active = activeSessionIds()
    let changed = false
    for (const sid of active) {
      if (stopped) return false
      const loaded = await loadResolvedViews(sid)
      if (prevCache !== undefined) {
        const prev = prevCache.get(sid)
        const prevNorm = isPlainObject(prev) ? prev : undefined
        if (JSON.stringify(prevNorm ?? null) !== JSON.stringify(loaded ?? null)) {
          if (loaded === undefined) revs.delete(sid)
          else bumpRev(sid)
          changed = true
        }
      }
    }
    if (prevCache !== undefined) {
      for (const [sid, prev] of prevCache) {
        if (!active.has(sid) && isPlainObject(prev) && revs.delete(sid)) changed = true
      }
    }
    return changed
  }

  // Lightweight live map: only active sessions that actually have stored resolved views
  // publish a single integer revision so clients know when to fetch/refresh on demand.
  // Archived earlier parts stay completely out of the live roster payload.
  const resolvedViewsRevView = () => {
    const out = {}
    for (const sid of activeSessionIds()) {
      const rev = resolvedViewsRevOf(sid)
      if (rev > 0) out[sid] = rev
    }
    return out
  }

  const isKnownSession = (sid) => (
    rt.isBotSession?.(sid) === true
    || rt.roomOwners?.has(sid) === true
    || rt.pastOwners?.has(sid) === true
    || rt.taskOwners?.has(sid) === true
    || rt.agentOf?.(sid) !== undefined
  )

  async function queryResolvedViews(sessionId, { keys = [], prefixes = [] } = {}) {
    const sid = sessionIdOf(sessionId)
    if (sid === undefined || !isKnownSession(sid)) return { rev: 0, entries: {} }
    if (keys.length === 0 && prefixes.length === 0) return { rev: resolvedViewsRevOf(sid), entries: {} }
    const saved = await loadResolvedViews(sid)
    const rev = resolvedViewsRevOf(sid)
    if (!isPlainObject(saved)) return { rev, entries: {} }
    const entries = {}
    for (const key of keys) {
      if (Object.hasOwn(saved, key)) entries[key] = saved[key]
    }
    if (prefixes.length > 0) {
      for (const key of Object.keys(saved)) {
        if (key.startsWith('@')) continue
        if (prefixes.some(prefix => key.startsWith(prefix))) entries[key] = saved[key]
      }
    }
    return { rev, entries }
  }

  const offMigration = rt.registerStorageMigration?.('legacy-resolved-views', migrateLegacyResolvedViews)
  const offLoad = rt.onLoad?.(() => warmActiveSessions())
  const offRefresh = rt.onRefresh?.(async () => {
    const prevCache = new Map(cache)
    cache.clear()
    const changed = await warmActiveSessions({ prevCache })
    if (changed) rt.notifyLive?.()
  })
  const offForgotten = rt.onSessionForgotten?.((sid) => {
    void deleteResolvedViews([sid])
  })

  ctx.effect(() => () => {
    stopped = true
    offMigration?.()
    offLoad?.()
    offRefresh?.()
    offForgotten?.()
  }, 'ds-bot: resolved views')

  Object.assign(rt, {
    resolvedViewsOf,
    loadResolvedViews,
    setResolvedViews,
    deleteResolvedViews,
    resolvedViewsRevOf,
    resolvedViewsRevView,
    queryResolvedViews,
  })
}

export function resolvedViewsRoutes(rt) {
  return {
    'resolved-views': {
      readOnly: true,
      handler: async ({ body }) => {
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
        if (sessionId === '') {
          throw Object.assign(new Error('Expected a sessionId'), { code: 'bot/invalid' })
        }
        const rawKeys = body?.keys === undefined ? [] : body.keys
        const rawPrefixes = body?.prefixes === undefined ? [] : body.prefixes
        if (!Array.isArray(rawKeys) || rawKeys.length > MAX_QUERY_KEYS
          || rawKeys.some(item => typeof item !== 'string' || item === '')) {
          throw Object.assign(new Error(`Expected up to ${MAX_QUERY_KEYS} non-empty view keys`), { code: 'bot/invalid' })
        }
        if (!Array.isArray(rawPrefixes) || rawPrefixes.length > MAX_QUERY_PREFIXES
          || rawPrefixes.some(item => typeof item !== 'string' || item === '')) {
          throw Object.assign(new Error(`Expected up to ${MAX_QUERY_PREFIXES} non-empty view prefixes`), { code: 'bot/invalid' })
        }
        await rt.load()
        return rt.queryResolvedViews(sessionId, {
          keys: [...new Set(rawKeys)],
          prefixes: [...new Set(rawPrefixes)],
        })
      },
    },
  }
}
