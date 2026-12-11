// Unified Watch store + Event Router:
// - Persists all first-class Watch objects in `<home>/events/watches.json`
// - Supports `persistent` (default true) and `once: true` (auto-completes to `status: 'completed'`)
// - Delivery modes:
//     * `wake`    — immediately wakes target Bot DM (`rt.deliver`) or Group (`agent.followup`)
//     * `context` — silently buffers into `context-queue.json` for next-turn `agent/pre-step` injection
//     * `notify`  — notifies the user via Inbox source + optional opted-in proactive IM (0 model tokens)
// - Fast Path guardrails: entity coalescing, quiet hours, per-hour rate-limit circuit breaker
//   (pauses watch with `status: 'paused', pauseReason: 'rate_limit'` + writes DLQ, never silently drops),
//   dead-letter replay, and read-only host enforcement.
import { randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { writeFileFlushedSync } from '../files.js'
import { eventSourceMeta, formatEventEnvelope } from './envelope.js'

export const WATCH_KINDS = Object.freeze([
  'session',
  'work',
  'room',
  'watchdog',
  'github',
  'http',
  'folder',
  'mail',
  'push',
])
export const WATCH_KIND_SET = new Set(WATCH_KINDS)
export const WATCH_MODES = new Set(['wake', 'context', 'notify'])
export const WATCH_STATUSES = new Set(['active', 'paused', 'error', 'disabled', 'completed'])

const DEFAULT_MAX_PER_HOUR = 20
const DEFAULT_COALESCE_MS = 0
const MAX_COALESCE_MS = 3_600_000
const DEAD_LETTERS_MAX = 200
const CONTEXT_QUEUE_MAX_PER_TARGET = 50
const CONTEXT_QUEUE_TOTAL_MAX = 500
const NOTIFY_ALERTS_MAX = 40
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const QUIET_DRAIN_MS = 30_000

const newWatchId = () => `wch_${randomBytes(4).toString('hex')}`
const newDlqId = () => `dlq_${randomBytes(4).toString('hex')}`
const newCtxId = () => `ctx_${randomBytes(4).toString('hex')}`
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })
const forbidden = message => Object.assign(new Error(message), { code: 'bot/refused' })

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

export function writeJsonAtomic(rt, path, data) {
  const lease = rt.teamWriteLease?.()
  if (typeof rt.assertTeamWriteLease === 'function') {
    rt.assertTeamWriteLease(lease, `events:${path}`)
  } else {
    const ro = rt.readOnly?.()
    if (ro !== undefined) throw Object.assign(new Error(ro), { code: 'bot/read-only' })
  }
  mkdirSync(dirname(path), { recursive: true })
  const temp = `${path}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
  writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  try {
    renameSync(temp, path)
  } catch (error) {
    try { unlinkSync(temp) } catch { /* best-effort */ }
    throw error
  }
}

function minutesInZone(ms, timeZone) {
  try {
    const parts = new Intl.DateTimeFormat('en-GB', {
      timeZone: timeZone || 'UTC',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).formatToParts(new Date(ms))
    const hour = Number(parts.find(p => p.type === 'hour')?.value ?? 0) % 24
    const minute = Number(parts.find(p => p.type === 'minute')?.value ?? 0)
    return hour * 60 + minute
  } catch {
    const d = new Date(ms)
    return d.getUTCHours() * 60 + d.getUTCMinutes()
  }
}

export function isQuietNow(quietHours, nowMs = Date.now()) {
  if (!quietHours || !HHMM.test(String(quietHours.start ?? '')) || !HHMM.test(String(quietHours.end ?? ''))) return false
  const [sh, sm] = quietHours.start.split(':').map(Number)
  const [eh, em] = quietHours.end.split(':').map(Number)
  const start = sh * 60 + sm
  const end = eh * 60 + em
  if (start === end) return false
  const cur = minutesInZone(nowMs, quietHours.tz)
  return start < end ? cur >= start && cur < end : cur >= start || cur < end
}

export function normalizeMode(raw, fallback = 'wake') {
  if (raw === undefined || raw === null || raw === '') return fallback
  if (raw === 'drive') return 'wake'
  if (WATCH_MODES.has(raw)) return raw
  throw invalid(`Unsupported watch mode "${String(raw)}". Use wake, context, or notify.`)
}

export function matchesPushFilter(match, event) {
  const m = match ?? {}
  if (m.sourceId && event.source?.id !== m.sourceId) return false
  if (m.sourceKind && event.source?.kind !== m.sourceKind) return false
  if (m.threadKey) {
    const key = String(event.threadKey ?? '')
    if (m.threadKey.endsWith('*')) {
      if (!key.startsWith(m.threadKey.slice(0, -1))) return false
    } else if (key !== m.threadKey) {
      return false
    }
  }
  if (Array.isArray(m.eventTypes) && m.eventTypes.length > 0 && !m.eventTypes.includes(event.eventType)) {
    return false
  }
  if (Array.isArray(m.actorsAllow) && m.actorsAllow.length > 0) {
    const actor = String(event.source?.actor ?? '').toLowerCase()
    const allowed = m.actorsAllow.map(item => String(item).toLowerCase())
    if (!allowed.includes(actor)) return false
  }
  if (Array.isArray(m.keywords) && m.keywords.length > 0) {
    const hay = `${event.title ?? ''}\n${event.summary ?? ''}\n${event.body ?? ''}`.toLowerCase()
    if (!m.keywords.some(word => word && hay.includes(String(word).toLowerCase()))) return false
  }
  return true
}

export function matchesSubscription(sub, event) {
  const match = sub?.match ?? sub?.config?.match ?? sub?.config ?? {}
  return matchesPushFilter(match, event)
}

function normalizeWatchRecord(raw) {
  if (!raw || typeof raw !== 'object') return null
  const kind = WATCH_KIND_SET.has(raw.kind) ? raw.kind : 'push'
  const enabled = Boolean(raw.enabled)
  const persistent = raw.persistent !== false
  const mode = raw.mode === 'context' || raw.mode === 'notify' ? raw.mode : 'wake'
  let status = WATCH_STATUSES.has(raw.status) ? raw.status : (enabled ? 'active' : 'disabled')
  if (enabled && status !== 'active') status = 'active'
  if (!enabled && status === 'active') status = raw.pauseReason ? 'paused' : 'disabled'
  return {
    id: String(raw.id || newWatchId()),
    name: String(raw.name ?? '').trim().slice(0, 100) || `${kind} watch`,
    kind,
    enabled,
    persistent,
    mode,
    target: raw.target ?? null,
    config: raw.config && typeof raw.config === 'object' ? raw.config : {},
    intervalSec: Number.isFinite(Number(raw.intervalSec)) ? Number(raw.intervalSec) : null,
    createdBy: String(raw.createdBy ?? 'user'),
    status,
    pauseReason: typeof raw.pauseReason === 'string' && raw.pauseReason !== '' ? raw.pauseReason : null,
    lastCheckedAt: Number.isFinite(Number(raw.lastCheckedAt)) ? Number(raw.lastCheckedAt) : null,
    lastEventAt: Number.isFinite(Number(raw.lastEventAt)) ? Number(raw.lastEventAt) : null,
    lastError: typeof raw.lastError === 'string' && raw.lastError !== '' ? raw.lastError : null,
    hitCount: Number.isInteger(raw.hitCount) && raw.hitCount >= 0 ? raw.hitCount : 0,
    createdAt: Number.isFinite(Number(raw.createdAt)) ? Number(raw.createdAt) : Date.now(),
    updatedAt: Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : Date.now(),
  }
}

function migrateLegacySub(sub) {
  if (!sub || typeof sub !== 'object') return null
  const mode = sub.mode === 'context' ? 'context' : (sub.mode === 'notify' ? 'notify' : 'wake')
  const enabled = Boolean(sub.enabled)
  const pauseReason = typeof sub.pausedReason === 'string' && sub.pausedReason !== '' ? sub.pausedReason : null
  return normalizeWatchRecord({
    id: sub.id,
    name: sub.name,
    kind: 'push',
    enabled,
    persistent: true,
    mode,
    target: sub.target ?? null,
    config: {
      match: sub.match ?? {},
      fastPath: sub.fastPath ?? { maxPerHour: DEFAULT_MAX_PER_HOUR, coalesceMs: DEFAULT_COALESCE_MS },
      mandate: sub.mandate ?? { scope: '', createdBy: 'user' },
      speculative: Boolean(sub.speculative),
    },
    intervalSec: null,
    createdBy: sub.mandate?.createdBy ?? 'user',
    status: enabled ? 'active' : (pauseReason ? 'paused' : 'disabled'),
    pauseReason,
    lastCheckedAt: null,
    lastEventAt: null,
    lastError: null,
    hitCount: 0,
    createdAt: sub.createdAt ?? Date.now(),
    updatedAt: sub.updatedAt ?? Date.now(),
  })
}

export function createEventRouter(rt, eventLedger, { onCircuitBreak, onWatchChanged, onWatchResume } = {}) {
  const dir = join(rt.home, 'events')
  const watchesPath = join(dir, 'watches.json')
  const legacySubsPath = join(dir, 'subscriptions.json')
  const dlqPath = join(dir, 'dead-letters.json')
  const contextQueuePath = join(dir, 'context-queue.json')

  function loadInitialWatches() {
    if (existsSync(watchesPath)) {
      const raw = readJson(watchesPath, [])
      return Array.isArray(raw) ? raw.map(normalizeWatchRecord).filter(Boolean) : []
    }
    const legacy = readJson(legacySubsPath, [])
    const items = Array.isArray(legacy) ? legacy : (Array.isArray(legacy?.subscriptions) ? legacy.subscriptions : [])
    return items.map(migrateLegacySub).filter(Boolean)
  }

  let watches = loadInitialWatches()
  let deadLetters = readJson(dlqPath, [])
  if (!Array.isArray(deadLetters)) deadLetters = []
  let contextQueue = readJson(contextQueuePath, [])
  if (!Array.isArray(contextQueue)) contextQueue = []
  const notifyAlerts = []

  const hourHits = new Map()
  const coalesceMap = new Map()
  const deferredQueue = new Map()
  let quietTimer = null
  let disposed = false

  const writes = () => rt.readOnly?.() === undefined
  const assertWritable = () => {
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
  }

  const saveWatches = () => { if (writes()) writeJsonAtomic(rt, watchesPath, watches) }
  const saveDlq = () => { if (writes()) writeJsonAtomic(rt, dlqPath, deadLetters) }
  const saveContextQueue = () => { if (writes()) writeJsonAtomic(rt, contextQueuePath, contextQueue) }

  const reloadIfReadOnly = () => {
    if (!writes()) {
      watches = loadInitialWatches()
      const d = readJson(dlqPath, [])
      if (Array.isArray(d)) deadLetters = d
      const cq = readJson(contextQueuePath, [])
      if (Array.isArray(cq)) contextQueue = cq
    }
  }

  const targetKey = (target) => {
    if (!target || typeof target !== 'object') return 'user'
    return target.kind === 'room' ? `room:${target.roomId}` : `bot:${target.botId}`
  }

  const isTargetPrivate = target => target?.kind === 'bot' && rt.botOf(target.botId)?.private === true

  function validateTarget(target, { required = true } = {}) {
    if (target === null || target === undefined) {
      if (required) throw invalid('Watch target is required for wake and context modes')
      return null
    }
    if (typeof target !== 'object' || Array.isArray(target)) throw invalid('Watch target must be an object')
    if (target.kind === 'bot') {
      const rawRef = String(target.botId ?? target.id ?? '').trim()
      const bot = rt.botOf(rawRef) ?? rt.findBot?.(rawRef)
      if (!bot) throw invalid(`Unknown Bot ${rawRef}`)
      return { kind: 'bot', botId: bot.id }
    }
    if (target.kind === 'room' || target.kind === 'group') {
      const rawRef = String(target.roomId ?? target.groupId ?? target.id ?? '').trim()
      const room = rt.roomOf(rawRef) ?? rt.findRooms?.(rawRef)?.[0]
      if (!room) throw invalid(`Unknown group chat ${rawRef}`)
      return { kind: 'room', roomId: room.id }
    }
    throw invalid(`Unsupported watch target: ${target.kind}`)
  }

  function validateQuietHours(qh) {
    if (qh === undefined || qh === null) return null
    if (typeof qh !== 'object' || Array.isArray(qh)) throw invalid('quietHours must be an object')
    const start = String(qh.start ?? '').trim()
    const end = String(qh.end ?? '').trim()
    if (!HHMM.test(start) || !HHMM.test(end)) throw invalid('quietHours requires start and end in HH:MM format')
    const action = qh.action === 'drop' ? 'drop' : 'defer'
    const tz = typeof qh.tz === 'string' && qh.tz.trim() !== '' ? qh.tz.trim().slice(0, 64) : 'UTC'
    return { start, end, tz, action }
  }

  function normalizeFastPath(fpIn, fallback = {}) {
    const rawMax = Number(fpIn?.maxPerHour ?? fallback?.maxPerHour ?? DEFAULT_MAX_PER_HOUR)
    const maxPerHour = Math.max(1, Math.min(1000, Number.isFinite(rawMax) ? Math.round(rawMax) : DEFAULT_MAX_PER_HOUR))
    const rawCoalesce = Number(fpIn?.coalesceMs ?? fallback?.coalesceMs ?? DEFAULT_COALESCE_MS)
    const coalesceMs = Math.max(0, Math.min(MAX_COALESCE_MS, Number.isFinite(rawCoalesce) ? Math.round(rawCoalesce) : DEFAULT_COALESCE_MS))
    const quietHours = fpIn?.quietHours !== undefined
      ? validateQuietHours(fpIn.quietHours)
      : (fallback?.quietHours ?? null)
    return {
      maxPerHour,
      coalesceMs,
      ...(quietHours ? { quietHours } : {}),
    }
  }

  function normalizePushMatch(matchIn = {}) {
    const srcId = matchIn.sourceId ?? matchIn.source_id
    const srcKind = matchIn.sourceKind ?? matchIn.source_kind
    const tKey = matchIn.threadKey ?? matchIn.thread_key
    const evTypes = matchIn.eventTypes ?? matchIn.event_types
    const actors = matchIn.actorsAllow ?? matchIn.actors_allow
    const kws = matchIn.keywords
    return {
      ...(typeof srcId === 'string' && srcId.trim() !== '' ? { sourceId: srcId.trim() } : {}),
      ...(typeof srcKind === 'string' && srcKind.trim() !== '' ? { sourceKind: srcKind.trim() } : {}),
      ...(typeof tKey === 'string' && tKey.trim() !== '' ? { threadKey: tKey.trim() } : {}),
      ...(Array.isArray(evTypes) && evTypes.length > 0 ? { eventTypes: evTypes.map(String) } : {}),
      ...(Array.isArray(actors) && actors.length > 0 ? { actorsAllow: actors.map(String) } : {}),
      ...(Array.isArray(kws) && kws.length > 0 ? { keywords: kws.map(String) } : {}),
    }
  }

  function fastPathOf(watch) {
    return watch?.config?.fastPath ?? watch?.fastPath ?? { maxPerHour: DEFAULT_MAX_PER_HOUR, coalesceMs: DEFAULT_COALESCE_MS }
  }

  function watchVisibleTo(watch, { isUser = true, callerBotId } = {}) {
    if (isUser) return true
    if (isTargetPrivate(watch.target) && watch.target.botId !== callerBotId) return false
    if (watch.createdBy !== 'user' && rt.botOf(watch.createdBy)?.private === true && watch.createdBy !== callerBotId) return false
    if (watch.kind === 'session' || watch.kind === 'watchdog') {
      const watchedBotId = watch.config?.botId
      if (watchedBotId && rt.botOf(watchedBotId)?.private === true && watchedBotId !== callerBotId) return false
    }
    if (watch.target?.kind === 'room') {
      const room = rt.roomOf(watch.target.roomId)
      if (room && !rt.isMain?.(callerBotId) && !room.members.includes(callerBotId)) return false
    }
    if (watch.kind === 'room' && watch.config?.roomId) {
      const room = rt.roomOf(watch.config.roomId)
      if (room && !rt.isMain?.(callerBotId) && !room.members.includes(callerBotId)) return false
    }
    return true
  }

  function listWatches({ isUser = true, callerBotId, kind, status, targetKey: filterTargetKey } = {}) {
    reloadIfReadOnly()
    return watches
      .filter((w) => {
        if (!watchVisibleTo(w, { isUser, callerBotId })) return false
        if (kind && w.kind !== kind) return false
        if (status && w.status !== status) return false
        if (filterTargetKey && targetKey(w.target) !== filterTargetKey) return false
        return true
      })
      .map(w => ({ ...w }))
  }

  function summarizeWatches(list) {
    let active = 0
    let paused = 0
    let error = 0
    const byTarget = {}
    for (const w of list) {
      if (w.status === 'active') active += 1
      else if (w.status === 'paused') paused += 1
      else if (w.status === 'error') error += 1
      const key = targetKey(w.target)
      if (!byTarget[key]) byTarget[key] = { active: 0, paused: 0, lastEventAt: null }
      if (w.status === 'active') byTarget[key].active += 1
      if (w.status === 'paused') byTarget[key].paused += 1
      if (typeof w.lastEventAt === 'number' && (byTarget[key].lastEventAt === null || w.lastEventAt > byTarget[key].lastEventAt)) {
        byTarget[key].lastEventAt = w.lastEventAt
      }
    }
    return {
      total: list.length,
      active,
      paused,
      error,
      byTarget,
    }
  }

  function getWatch(id) {
    reloadIfReadOnly()
    const found = watches.find(w => w.id === id)
    return found ? { ...found } : undefined
  }

  function saveWatch(input, { isUser = true, callerBotId, validateConfig } = {}) {
    assertWritable()
    if (!input || typeof input !== 'object') throw invalid('Watch payload must be an object')
    const existingIdx = input.id ? watches.findIndex(w => w.id === input.id) : -1
    const existing = existingIdx >= 0 ? watches[existingIdx] : null
    if (existing && !isUser && existing.createdBy !== callerBotId) {
      throw forbidden('You can only modify watches that you created')
    }

    const kind = String(input.kind ?? existing?.kind ?? '').trim()
    if (!WATCH_KIND_SET.has(kind)) {
      throw invalid(`Unsupported watch kind "${kind}". Expected one of: ${WATCH_KINDS.join(', ')}`)
    }
    if (existing && existing.kind !== kind) {
      throw invalid('Cannot change the kind of an existing watch')
    }

    const mode = normalizeMode(input.mode, existing?.mode ?? 'wake')
    const rawTarget = input.target !== undefined ? input.target : existing?.target
    const target = validateTarget(rawTarget, { required: mode !== 'notify' })

    if (!isUser) {
      if (target?.kind === 'bot' && rt.botOf(target.botId)?.private === true && target.botId !== callerBotId) {
        throw forbidden('Only the user or that private Bot can create watches targeting a private Bot')
      }
      if (target?.kind === 'bot' && callerBotId && target.botId !== callerBotId) {
        throw forbidden('Bots can only create watches targeting themselves or a group chat they belong to')
      }
      if (target?.kind === 'room' && callerBotId) {
        const room = rt.roomOf(target.roomId)
        if (!room || !room.members.includes(callerBotId)) {
          throw forbidden('Only members of a group chat can attach a watch to it')
        }
      }
    }

    const persistent = input.once === true
      ? false
      : (input.persistent !== undefined ? Boolean(input.persistent) : (existing?.persistent ?? true))

    const rawConfig = input.config !== undefined ? input.config : (existing?.config ?? {})
    let config = (rawConfig && typeof rawConfig === 'object' && !Array.isArray(rawConfig)) ? { ...rawConfig } : {}

    if (kind === 'push') {
      const matchSource = input.match !== undefined
        ? input.match
        : (config.match !== undefined ? config.match : config)
      const match = normalizePushMatch(matchSource)
      const fastPath = normalizeFastPath(input.fastPath ?? config.fastPath, existing?.config?.fastPath)
      const mandateScope = String(input.mandate?.scope ?? config.mandate?.scope ?? existing?.config?.mandate?.scope ?? '').trim().slice(0, 300)
      config = {
        match,
        fastPath,
        mandate: {
          scope: mandateScope,
          createdBy: existing?.createdBy ?? (isUser ? 'user' : callerBotId ?? 'system'),
        },
        speculative: Boolean(input.speculative ?? config.speculative ?? existing?.config?.speculative ?? false),
      }
    } else {
      if (input.fastPath !== undefined || config.fastPath !== undefined || existing?.config?.fastPath !== undefined) {
        config.fastPath = normalizeFastPath(input.fastPath ?? config.fastPath, existing?.config?.fastPath)
      }
      const rawMandateScope = input.mandate?.scope ?? config.mandate?.scope ?? existing?.config?.mandate?.scope
      if (typeof rawMandateScope === 'string' && rawMandateScope.trim() !== '') {
        config.mandate = {
          scope: rawMandateScope.trim().slice(0, 300),
          createdBy: existing?.createdBy ?? (isUser ? 'user' : callerBotId ?? 'system'),
        }
      }
    }

    let intervalSec = existing?.intervalSec ?? null
    const rawInterval = input.intervalSec ?? input.interval_sec
    if (rawInterval !== undefined && rawInterval !== null) {
      const n = Number(rawInterval)
      if (!Number.isFinite(n) || n < 1) throw invalid('intervalSec must be a positive number')
      intervalSec = Math.round(n)
    }

    if (typeof validateConfig === 'function') {
      const validated = validateConfig(kind, config, { isUser, callerBotId, target, intervalSec, existing })
      if (validated && typeof validated === 'object') {
        if (validated.config !== undefined) config = validated.config
        if (validated.intervalSec !== undefined) intervalSec = validated.intervalSec
      }
    }

    const now = Date.now()
    const enabled = input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true)
    let status = existing?.status ?? (enabled ? 'active' : 'disabled')
    let pauseReason = existing?.pauseReason ?? null
    let lastError = existing?.lastError ?? null
    if (enabled) {
      status = 'active'
      pauseReason = null
      if (existing && !existing.enabled) lastError = null
    } else if (input.enabled === false) {
      status = 'disabled'
      pauseReason = null
    }

    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 100) || `${kind} watch (${targetKey(target)})`
    const record = {
      id: existing?.id ?? (typeof input.id === 'string' && input.id.trim() !== '' ? input.id.trim() : newWatchId()),
      name,
      kind,
      enabled,
      persistent,
      mode,
      target,
      config,
      intervalSec,
      createdBy: existing?.createdBy ?? (isUser ? 'user' : (callerBotId ?? 'system')),
      status,
      pauseReason,
      lastCheckedAt: existing?.lastCheckedAt ?? null,
      lastEventAt: existing?.lastEventAt ?? null,
      lastError,
      hitCount: existing?.hitCount ?? 0,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }

    if (existingIdx >= 0) watches[existingIdx] = record
    else watches.push(record)

    if (existing && !existing.enabled && record.enabled) {
      hourHits.delete(record.id)
    }
    saveWatches()
    onWatchChanged?.(record, existing ? 'updated' : 'created')
    return { ...record }
  }

  function toggleWatch(id, enabled, { isUser = true, callerBotId } = {}) {
    assertWritable()
    const watch = watches.find(w => w.id === id)
    if (!watch) throw invalid(`Unknown watch "${id}"`)
    if (!isUser && watch.createdBy !== callerBotId) {
      throw forbidden('You can only toggle watches that you created')
    }
    const nextEnabled = Boolean(enabled)
    const wasEnabled = watch.enabled
    watch.enabled = nextEnabled
    watch.updatedAt = Date.now()
    if (nextEnabled) {
      watch.status = 'active'
      watch.pauseReason = null
      watch.lastError = null
      hourHits.delete(watch.id)
    } else {
      watch.status = 'disabled'
      watch.pauseReason = null
      clearPendingForWatch(watch.id)
    }
    saveWatches()
    if (!wasEnabled && nextEnabled) onWatchResume?.(watch)
    onWatchChanged?.(watch, 'toggled')
    return { ...watch }
  }

  function resumeWatch(id, { isUser = true, callerBotId } = {}) {
    assertWritable()
    const watch = watches.find(w => w.id === id)
    if (!watch) throw invalid(`Unknown watch "${id}"`)
    if (!isUser && watch.createdBy !== callerBotId) {
      throw forbidden('You can only resume watches that you created')
    }
    watch.enabled = true
    watch.status = 'active'
    watch.pauseReason = null
    watch.lastError = null
    watch.updatedAt = Date.now()
    hourHits.delete(watch.id)
    saveWatches()
    onWatchResume?.(watch)
    onWatchChanged?.(watch, 'resumed')
    return { ...watch }
  }

  function pauseWatch(id, pauseReason, { status = 'paused', lastError, nowMs = Date.now() } = {}) {
    if (!writes()) return undefined
    const watch = watches.find(w => w.id === id)
    if (!watch) return undefined
    watch.enabled = false
    watch.status = status === 'error' ? 'error' : 'paused'
    watch.pauseReason = String(pauseReason || 'paused').slice(0, 120)
    if (lastError !== undefined) watch.lastError = lastError ? String(lastError).slice(0, 300) : null
    watch.updatedAt = nowMs
    clearPendingForWatch(watch.id)
    saveWatches()
    onWatchChanged?.(watch, 'paused')
    return { ...watch }
  }

  function completeWatch(id, { nowMs = Date.now() } = {}) {
    if (!writes()) return undefined
    const watch = watches.find(w => w.id === id)
    if (!watch) return undefined
    watch.enabled = false
    watch.status = 'completed'
    watch.pauseReason = null
    watch.updatedAt = nowMs
    clearPendingForWatch(watch.id)
    saveWatches()
    onWatchChanged?.(watch, 'completed')
    return { ...watch }
  }

  function recordWatchCheck(id, { nowMs = Date.now(), lastError } = {}) {
    if (!writes()) return undefined
    const watch = watches.find(w => w.id === id)
    if (!watch) return undefined
    watch.lastCheckedAt = nowMs
    if (lastError !== undefined) watch.lastError = lastError ? String(lastError).slice(0, 300) : null
    watch.updatedAt = nowMs
    saveWatches()
    return { ...watch }
  }

  function recordWatchHit(id, { nowMs = Date.now() } = {}) {
    if (!writes()) return undefined
    const watch = watches.find(w => w.id === id)
    if (!watch) return undefined
    watch.hitCount = (watch.hitCount ?? 0) + 1
    watch.lastEventAt = nowMs
    watch.lastError = null
    watch.updatedAt = nowMs
    saveWatches()
    return { ...watch }
  }

  function clearPendingForWatch(id) {
    deferredQueue.delete(id)
    for (const [key, entry] of coalesceMap.entries()) {
      if (entry.watchId === id) {
        clearTimeout(entry.timer)
        coalesceMap.delete(key)
      }
    }
  }

  function deleteWatch(id, { isUser = true, callerBotId } = {}) {
    assertWritable()
    const idx = watches.findIndex(w => w.id === id)
    if (idx === -1) throw invalid(`Unknown watch "${id}"`)
    const watch = watches[idx]
    if (!isUser && watch.createdBy !== callerBotId) {
      throw forbidden('You can only remove watches that you created')
    }
    watches.splice(idx, 1)
    hourHits.delete(id)
    clearPendingForWatch(id)
    saveWatches()
    onWatchChanged?.(watch, 'deleted')
    return { ok: true, id }
  }

  function handleTargetRemoved(kind, id) {
    if (!writes()) return
    let changed = false
    const now = Date.now()
    for (const w of watches) {
      const targetGone = (kind === 'bot' && w.target?.kind === 'bot' && w.target.botId === id)
        || (kind === 'room' && w.target?.kind === 'room' && w.target.roomId === id)
      const sourceGone = (kind === 'bot' && (w.kind === 'session' || w.kind === 'watchdog') && w.config?.botId === id)
        || (kind === 'room' && w.kind === 'room' && w.config?.roomId === id)
      if ((targetGone || sourceGone) && w.enabled) {
        w.enabled = false
        w.status = 'disabled'
        w.pauseReason = `${kind}_deleted`
        w.updatedAt = now
        clearPendingForWatch(w.id)
        changed = true
      }
    }
    if (changed) {
      saveWatches()
      onWatchChanged?.(null, 'pruned')
    }
  }

  // Legacy subscription wrappers for full backward compatibility (e.g. external-api.test.js)
  function watchToLegacySub(w) {
    return {
      id: w.id,
      name: w.name,
      enabled: w.enabled,
      target: w.target,
      mode: w.mode === 'wake' ? 'drive' : w.mode,
      speculative: Boolean(w.config?.speculative),
      match: w.config?.match ?? {},
      fastPath: fastPathOf(w),
      mandate: w.config?.mandate ?? { scope: '', createdBy: w.createdBy },
      status: w.status,
      pauseReason: w.pauseReason,
      pausedReason: w.pauseReason,
      lastError: w.lastError,
      createdAt: w.createdAt,
      updatedAt: w.updatedAt,
    }
  }

  function listSubscriptions({ callerBotId, isUser = true } = {}) {
    return listWatches({ isUser, callerBotId, kind: 'push' }).map(watchToLegacySub)
  }

  function saveSubscription(input, opts = {}) {
    const saved = saveWatch({
      ...input,
      kind: 'push',
      mode: input?.mode === 'drive' ? 'wake' : (input?.mode ?? 'wake'),
    }, opts)
    return watchToLegacySub(saved)
  }

  function deleteSubscription(id, opts = {}) {
    deleteWatch(id, opts)
    return true
  }

  function resetRateLimit(watchId) {
    hourHits.delete(watchId)
  }

  function listDeadLetters({ limit = 50 } = {}) {
    reloadIfReadOnly()
    const cap = Math.max(1, Math.min(DEAD_LETTERS_MAX, Number(limit) || 50))
    return deadLetters.slice(0, cap)
  }

  // --- Silent context queue (`mode: 'context'` -> injected on `agent/pre-step`) ---
  function enqueueContext(event, watch, envelope, sourceMeta, { privateBotId, nowMs = Date.now() } = {}) {
    const tKey = targetKey(watch.target)
    const entry = {
      id: newCtxId(),
      targetKey: tKey,
      watchId: watch.id,
      eventId: event.id,
      trust: sourceMeta.trust,
      text: envelope.text,
      files: envelope.files ?? [],
      sourceMeta: { ...sourceMeta, silent: true },
      privateBotId: privateBotId ?? null,
      consumedBy: [],
      createdAt: nowMs,
    }
    contextQueue.push(entry)
    // Bound per-target queue to prevent unbounded memory growth.
    const sameTarget = contextQueue.filter(item => item.targetKey === tKey)
    if (sameTarget.length > CONTEXT_QUEUE_MAX_PER_TARGET) {
      const dropIds = new Set(sameTarget.slice(0, sameTarget.length - CONTEXT_QUEUE_MAX_PER_TARGET).map(item => item.id))
      contextQueue = contextQueue.filter(item => !dropIds.has(item.id))
    }
    if (contextQueue.length > CONTEXT_QUEUE_TOTAL_MAX) {
      contextQueue = contextQueue.slice(contextQueue.length - CONTEXT_QUEUE_TOTAL_MAX)
    }
    saveContextQueue()
    return entry
  }

  function consumeContextForSession(sessionId) {
    if (!sessionId || contextQueue.length === 0) return []
    reloadIfReadOnly()
    const chatOwnerBotId = rt.chatOwners?.get(sessionId)
    const groupOwner = rt.groupOwners?.get(sessionId)
    const room = rt.roomOf?.(sessionId)
    const tKey = chatOwnerBotId !== undefined
      ? `bot:${chatOwnerBotId}`
      : (groupOwner !== undefined ? `room:${groupOwner.roomId}` : (room !== undefined ? `room:${room.id}` : null))
    if (!tKey) return []

    const matched = []
    const remaining = []
    let mutated = false

    for (const item of contextQueue) {
      if (item.targetKey !== tKey) {
        remaining.push(item)
        continue
      }
      if (tKey.startsWith('bot:')) {
        matched.push(item)
        mutated = true
      } else {
        // Room context: each member session sees it once; remove once room session or all active members saw it.
        const seen = Array.isArray(item.consumedBy) ? item.consumedBy : []
        if (!seen.includes(sessionId)) {
          matched.push(item)
          const nextSeen = [...seen, sessionId]
          const targetRoom = rt.roomOf?.(tKey.slice(5))
          const memberSessions = targetRoom
            ? Object.values(targetRoom.sessions ?? {}).filter(Boolean)
            : []
          const roomDone = room !== undefined
            || (memberSessions.length > 0 && memberSessions.every(sid => nextSeen.includes(sid)))
          if (!roomDone) remaining.push({ ...item, consumedBy: nextSeen })
          mutated = true
        } else {
          remaining.push(item)
        }
      }
    }

    if (mutated) {
      contextQueue = remaining
      if (writes()) saveContextQueue()
    }
    return matched
  }

  // Re-queue entries staged by `consumeContextForSession` whose step was
  // rejected downstream (part switch / room hand-over) so a successor part
  // still receives them on its next step. Keeps the original id/order.
  function restoreContext(items) {
    if (!Array.isArray(items) || items.length === 0) return
    const existing = new Set(contextQueue.map(item => item.id))
    for (const item of items) {
      if (item && item.id && !existing.has(item.id)) {
        contextQueue.push(item)
        existing.add(item.id)
      }
    }
    if (writes()) saveContextQueue()
  }

  function listPendingContext(tKey) {
    reloadIfReadOnly()
    return tKey ? contextQueue.filter(item => item.targetKey === tKey) : [...contextQueue]
  }

  // --- Notify alerts (`mode: 'notify'` -> Inbox source + optional proactive IM) ---
  function pushNotifyAlert(event, watch, { nowMs = Date.now() } = {}) {
    const botId = watch.target?.kind === 'bot' ? watch.target.botId : undefined
    const roomId = watch.target?.kind === 'room' ? watch.target.roomId : undefined
    const headline = event.title && event.summary && event.title !== event.summary
      ? `${event.title} — ${event.summary}`
      : (event.summary || event.title || event.eventType)
    const text = `[${watch.name || watch.kind}] ${headline}`.slice(0, 300)
    const item = {
      kind: 'event-alert',
      group: event.source?.kind === 'watchdog' ? 'fix' : 'suggest',
      ref: event.id,
      at: nowMs,
      ...(botId ? { botId, sessionId: rt.chatOf?.(botId) } : {}),
      ...(roomId ? { roomId, sessionId: rt.roomOf?.(roomId) ? rt.sessionOfRoom?.(rt.roomOf(roomId)) : undefined } : {}),
      text,
    }
    notifyAlerts.unshift(item)
    if (notifyAlerts.length > NOTIFY_ALERTS_MAX) notifyAlerts.length = NOTIFY_ALERTS_MAX
    rt.inboxChanged?.()

    if (watch.target && typeof rt.imDeliverProactiveNotify === 'function') {
      const binding = targetKey(watch.target)
      rt.imDeliverProactiveNotify(binding, text, {
        dedupeScope: `notify:${watch.id}:${event.id}`,
      })
    }
    return item
  }

  function inboxItems() {
    return notifyAlerts.map(item => ({ ...item }))
  }

  async function deliverToTarget(event, watch, { coalescedCount = 0, privateBotId, nowMs = Date.now() } = {}) {
    const envelope = await formatEventEnvelope(rt, event, watch, { coalescedCount })
    const sourceMeta = eventSourceMeta(event, watch)
    const mode = watch.mode === 'drive' ? 'wake' : (watch.mode ?? 'wake')

    if (mode === 'notify') {
      pushNotifyAlert(event, watch, { nowMs })
      return { outcome: 'notified', sessionId: undefined }
    }

    if (mode === 'context') {
      enqueueContext(event, watch, envelope, sourceMeta, { privateBotId, nowMs })
      const sessionId = watch.target?.kind === 'room'
        ? (rt.roomOf(watch.target.roomId) ? rt.sessionOfRoom(rt.roomOf(watch.target.roomId)) : undefined)
        : (watch.target?.kind === 'bot' ? rt.chatOf(watch.target.botId) : undefined)
      return { outcome: 'context_queued', sessionId }
    }

    // mode === 'wake'
    if (watch.target.kind === 'room') {
      const room = rt.roomOf(watch.target.roomId)
      if (!room) throw new Error(`Group chat ${watch.target.roomId} no longer exists`)
      const sessionId = rt.sessionOfRoom(room)
      const content = [
        { type: 'text', text: envelope.text },
        ...(envelope.files ?? []).map(attachment => ({ type: 'file', attachment })),
      ]
      const message = createUserMessage({
        content,
        source: {
          ...sourceMeta,
          roomId: room.id,
        },
      })
      const agent = await rt.resolveAgent(sessionId)
      agent.followup(message, { idempotencyKey: `event:${watch.id}:${event.id}` })
      await rt.ctx.sessions.flush(agent.session)
      return { outcome: 'delivered', sessionId }
    }

    const bot = rt.botOf(watch.target.botId)
    if (!bot) throw new Error(`Bot ${watch.target.botId} no longer exists`)
    const sessionId = rt.chatOf(bot.id)
    await rt.deliver({
      toId: bot.id,
      sessionId,
      fromName: event.source?.name ?? event.source?.id ?? 'Event',
      text: envelope.text,
      files: envelope.files ?? [],
      ...(envelope.length !== undefined ? { length: envelope.length } : {}),
      role: 'event',
      audience: 'user',
      exchangeId: event.id,
      idempotencyKey: `event:${watch.id}:${event.id}`,
      recordExchange: false,
      wake: true,
      eventMeta: sourceMeta,
    })
    return { outcome: 'delivered', sessionId }
  }

  async function deliverNow(event, watch, { privateBotId, isVirtual = false, nowMs = Date.now(), coalescedCount = 0 } = {}) {
    const targetPrivate = isTargetPrivate(watch.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)
    const fp = fastPathOf(watch)
    const limit = fp.maxPerHour ?? DEFAULT_MAX_PER_HOUR
    const hits = (hourHits.get(watch.id) ?? []).filter(ts => nowMs - ts < 3_600_000)

    if (hits.length >= limit) {
      const detail = `Rate limit exceeded (${limit}/hour)`
      if (!isVirtual) {
        pauseWatch(watch.id, 'rate_limit', { status: 'paused', lastError: detail, nowMs })
      }
      const dlqEntry = {
        id: newDlqId(),
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        subName: watch.name || '',
        watchName: watch.name || '',
        target: watch.target,
        mode: watch.mode,
        privateBotId: decisionPrivateBotId ?? null,
        summary: event.summary,
        reason: detail,
        pauseReason: 'rate_limit',
        time: nowMs,
      }
      deadLetters.unshift(dlqEntry)
      if (deadLetters.length > DEAD_LETTERS_MAX) deadLetters.length = DEAD_LETTERS_MAX
      saveDlq()
      await eventLedger.recordDecision({
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'paused_rate_limit',
        reason: detail,
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      await onCircuitBreak?.(watch, event, detail)
      return { outcome: 'paused_rate_limit', reason: detail, pauseReason: 'rate_limit', privateTarget: targetPrivate }
    }

    try {
      const { outcome, sessionId } = await deliverToTarget(event, watch, {
        coalescedCount,
        privateBotId: decisionPrivateBotId,
        nowMs,
      })
      hits.push(nowMs)
      hourHits.set(watch.id, hits)
      if (!isVirtual) {
        recordWatchHit(watch.id, { nowMs })
        if (watch.persistent === false) {
          completeWatch(watch.id, { nowMs })
        }
      }
      await eventLedger.recordDecision({
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        outcome,
        target: watch.target,
        ...(sessionId ? { sessionId } : {}),
        ...(coalescedCount > 1 ? { coalescedCount } : {}),
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome, sessionId, targetKey: targetKey(watch.target), privateTarget: targetPrivate }
    } catch (error) {
      const reason = String(rt.redactSecrets?.(error?.message ?? String(error)) ?? error?.message ?? error).slice(0, 300)
      const dlqEntry = {
        id: newDlqId(),
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        subName: watch.name || '',
        watchName: watch.name || '',
        target: watch.target,
        mode: watch.mode,
        privateBotId: decisionPrivateBotId ?? null,
        summary: event.summary,
        reason,
        time: nowMs,
      }
      deadLetters.unshift(dlqEntry)
      if (deadLetters.length > DEAD_LETTERS_MAX) deadLetters.length = DEAD_LETTERS_MAX
      saveDlq()
      await eventLedger.recordDecision({
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'failed_dlq',
        reason,
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'failed_dlq', reason, privateTarget: targetPrivate }
    }
  }

  function ensureQuietDrainTimer() {
    if (quietTimer !== null || disposed) return
    quietTimer = setInterval(() => {
      if (disposed) return
      void drainDeferred().catch(err => rt.warn?.('ds-bot: quiet-hour drain failed: %s', err))
    }, QUIET_DRAIN_MS)
    quietTimer.unref?.()
  }

  async function drainDeferred(nowMs = Date.now()) {
    if (!writes() || deferredQueue.size === 0) return 0
    let drained = 0
    for (const [watchId, queue] of Array.from(deferredQueue.entries())) {
      const watch = watches.find(w => w.id === watchId && w.enabled)
      if (!watch) {
        deferredQueue.delete(watchId)
        continue
      }
      if (isQuietNow(fastPathOf(watch).quietHours, nowMs)) continue
      deferredQueue.delete(watchId)
      const byEntity = new Map()
      for (const item of queue) {
        const key = item.event.entityKey || item.event.id
        const prev = byEntity.get(key)
        byEntity.set(key, {
          event: item.event,
          privateBotId: item.privateBotId,
          count: (prev?.count ?? 0) + 1,
        })
      }
      for (const item of byEntity.values()) {
        await deliverNow(item.event, watch, {
          privateBotId: item.privateBotId,
          nowMs,
          coalescedCount: item.count,
        })
        drained += 1
      }
    }
    if (deferredQueue.size === 0 && quietTimer !== null) {
      clearInterval(quietTimer)
      quietTimer = null
    }
    return drained
  }

  async function flushCoalesced(key) {
    const entry = coalesceMap.get(key)
    if (!entry) return null
    coalesceMap.delete(key)
    clearTimeout(entry.timer)
    if (disposed || !writes()) return null
    const liveWatch = watches.find(w => w.id === entry.watchId && w.enabled)
    if (!liveWatch) return null
    return await deliverNow(entry.latestEvent, liveWatch, {
      privateBotId: entry.privateBotId,
      nowMs: Date.now(),
      coalescedCount: entry.count,
    })
  }

  async function dispatchForWatch(event, watch, { privateBotId, nowMs = Date.now(), isVirtual = false } = {}) {
    const fp = fastPathOf(watch)
    const targetPrivate = isTargetPrivate(watch.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? watch.target.botId : undefined)

    if (fp.quietHours && isQuietNow(fp.quietHours, nowMs)) {
      if (fp.quietHours.action === 'drop') {
        await eventLedger.recordDecision({
          eventId: event.id,
          watchId: watch.id,
          subId: watch.id,
          outcome: 'dropped_quiet_hours',
          target: watch.target,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        return { outcome: 'dropped_quiet_hours', targetKey: targetKey(watch.target) }
      }
      const queue = deferredQueue.get(watch.id) ?? []
      queue.push({ event, privateBotId: decisionPrivateBotId, at: nowMs })
      if (queue.length > 100) queue.shift()
      deferredQueue.set(watch.id, queue)
      ensureQuietDrainTimer()
      await eventLedger.recordDecision({
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'deferred_quiet_hours',
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'deferred_quiet_hours', targetKey: targetKey(watch.target) }
    }

    const coalesceMs = fp.coalesceMs ?? DEFAULT_COALESCE_MS
    if (coalesceMs > 0 && !isVirtual) {
      const entityKey = event.entityKey || event.threadKey || event.id
      const key = `${watch.id}\u0000${entityKey}`
      const existing = coalesceMap.get(key)
      if (existing) {
        existing.latestEvent = event
        existing.count += 1
        existing.privateBotId = decisionPrivateBotId
        await eventLedger.recordDecision({
          eventId: event.id,
          watchId: watch.id,
          subId: watch.id,
          outcome: 'coalesced',
          target: watch.target,
          coalescedCount: existing.count,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        return { outcome: 'coalesced', coalescedCount: existing.count, targetKey: targetKey(watch.target) }
      }
      const entry = {
        watchId: watch.id,
        latestEvent: event,
        privateBotId: decisionPrivateBotId,
        count: 1,
        timer: setTimeout(() => {
          void flushCoalesced(key).catch(err => rt.warn?.('ds-bot: coalesce flush failed: %s', err))
        }, coalesceMs),
      }
      entry.timer.unref?.()
      coalesceMap.set(key, entry)
      await eventLedger.recordDecision({
        eventId: event.id,
        watchId: watch.id,
        subId: watch.id,
        outcome: 'coalescing',
        target: watch.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'coalescing', targetKey: targetKey(watch.target) }
    }

    return await deliverNow(event, watch, { privateBotId: decisionPrivateBotId, isVirtual, nowMs })
  }

  async function routeEvent(event, { privateBotId, canAccessTarget, nowMs = Date.now() } = {}) {
    const results = []
    const handledTargets = new Set()

    for (const watch of [...watches]) {
      if (!watch.enabled || watch.kind !== 'push') continue
      if (privateBotId && (!isTargetPrivate(watch.target) || watch.target.botId !== privateBotId)) continue
      if (typeof canAccessTarget === 'function' && watch.target && !canAccessTarget(watch.target)) continue
      if (!matchesPushFilter(watch.config?.match, event)) continue

      const res = await dispatchForWatch(event, watch, { privateBotId, nowMs })
      results.push({ watchId: watch.id, subId: watch.id, ...res })
      if (watch.target) handledTargets.add(targetKey(watch.target))
    }

    return { results, handledTargets }
  }

  async function deliverToWatch(event, watch, { privateBotId, nowMs = Date.now() } = {}) {
    const liveWatch = watches.find(w => w.id === watch.id)
    if (!liveWatch) {
      return await deliverNow(event, watch, { privateBotId, isVirtual: true, nowMs })
    }
    return await dispatchForWatch(event, liveWatch, { privateBotId, nowMs, isVirtual: false })
  }

  async function deliverToVirtual(event, virtualWatch, { privateBotId, nowMs = Date.now() } = {}) {
    return await deliverNow(event, virtualWatch, { privateBotId, isVirtual: true, nowMs })
  }

  async function replayDeadLetter(dlqId) {
    assertWritable()
    const idx = deadLetters.findIndex(item => item.id === dlqId)
    if (idx === -1) throw invalid('Unknown dead-letter entry')
    const entry = deadLetters[idx]
    const event = eventLedger.readEvent(entry.eventId, {
      privateBotId: entry.privateBotId ?? undefined,
      includeShared: entry.privateBotId == null,
    })
    if (!event) throw invalid('Original event no longer exists in ledger')
    const replayWatch = {
      id: entry.watchId || entry.subId || 'replay',
      name: entry.watchName || entry.subName || 'Replay',
      kind: 'push',
      enabled: true,
      persistent: true,
      target: entry.target,
      mode: entry.mode === 'drive' ? 'wake' : (entry.mode || 'wake'),
      config: {
        fastPath: { maxPerHour: 100, coalesceMs: 0 },
        mandate: { scope: '', createdBy: 'user' },
      },
    }
    hourHits.delete(replayWatch.id)
    const res = await deliverNow(event, replayWatch, { privateBotId: entry.privateBotId ?? undefined, isVirtual: true })
    if (res.outcome === 'delivered' || res.outcome === 'context_queued' || res.outcome === 'notified') {
      deadLetters.splice(idx, 1)
      saveDlq()
    }
    return res
  }

  function dispose() {
    disposed = true
    if (quietTimer !== null) {
      clearInterval(quietTimer)
      quietTimer = null
    }
    for (const entry of coalesceMap.values()) clearTimeout(entry.timer)
    coalesceMap.clear()
    deferredQueue.clear()
  }

  return {
    targetKey,
    listWatches,
    summarizeWatches,
    getWatch,
    saveWatch,
    toggleWatch,
    resumeWatch,
    pauseWatch,
    completeWatch,
    recordWatchCheck,
    recordWatchHit,
    deleteWatch,
    handleTargetRemoved,
    listSubscriptions,
    saveSubscription,
    deleteSubscription,
    resetRateLimit,
    listDeadLetters,
    replayDeadLetter,
    consumeContextForSession,
    restoreContext,
    listPendingContext,
    inboxItems,
    routeEvent,
    deliverToWatch,
    deliverToVirtual,
    drainDeferred,
    flushCoalesced,
    dispose,
  }
}
