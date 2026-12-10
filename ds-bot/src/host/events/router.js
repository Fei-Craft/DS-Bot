// Event router: persistent subscriptions, deterministic Fast Path (matching, quiet hours,
// entity coalescing, per-hour rate-limit circuit breaker), stable-identity delivery to
// Bot DMs (`rt.deliver`) and Group chats (`roomSessionId` + `group_relay`), and dead-letter replay.
import { randomBytes } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { writeFileFlushedSync } from '../files.js'
import { eventSourceMeta, formatEventEnvelope } from './envelope.js'

const DEFAULT_MAX_PER_HOUR = 20
const DEFAULT_COALESCE_MS = 0
const MAX_COALESCE_MS = 3_600_000
const DEAD_LETTERS_MAX = 200
const HHMM = /^([01]\d|2[0-3]):([0-5]\d)$/
const QUIET_DRAIN_MS = 30_000

const newSubId = () => `sub_${randomBytes(4).toString('hex')}`
const newDlqId = () => `dlq_${randomBytes(4).toString('hex')}`
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

function readJson(path, fallback) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return fallback
  }
}

function writeJsonAtomic(rt, path, data) {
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

export function matchesSubscription(sub, event) {
  const match = sub.match ?? {}
  if (match.sourceId && event.source?.id !== match.sourceId) return false
  if (match.sourceKind && event.source?.kind !== match.sourceKind) return false
  if (match.threadKey) {
    const key = String(event.threadKey ?? '')
    if (match.threadKey.endsWith('*')) {
      if (!key.startsWith(match.threadKey.slice(0, -1))) return false
    } else if (key !== match.threadKey) {
      return false
    }
  }
  if (Array.isArray(match.eventTypes) && match.eventTypes.length > 0 && !match.eventTypes.includes(event.eventType)) {
    return false
  }
  if (Array.isArray(match.actorsAllow) && match.actorsAllow.length > 0) {
    const actor = String(event.source?.actor ?? '').toLowerCase()
    const allowed = match.actorsAllow.map(item => String(item).toLowerCase())
    if (!allowed.includes(actor)) return false
  }
  if (Array.isArray(match.keywords) && match.keywords.length > 0) {
    const hay = `${event.summary ?? ''}\n${event.body ?? ''}`.toLowerCase()
    if (!match.keywords.some(word => word && hay.includes(String(word).toLowerCase()))) return false
  }
  return true
}

export function createEventRouter(rt, eventLedger, { onCircuitBreak } = {}) {
  const dir = join(rt.home, 'events')
  const subsPath = join(dir, 'subscriptions.json')
  const dlqPath = join(dir, 'dead-letters.json')

  let subscriptions = readJson(subsPath, [])
  if (!Array.isArray(subscriptions)) subscriptions = []
  let deadLetters = readJson(dlqPath, [])
  if (!Array.isArray(deadLetters)) deadLetters = []

  const hourHits = new Map()
  const coalesceMap = new Map()
  const deferredQueue = new Map()
  let quietTimer = null
  let disposed = false

  const writes = () => rt.readOnly?.() === undefined
  const assertWritable = () => {
    if (!writes()) throw Object.assign(new Error(rt.readOnly?.() || 'Host is read-only'), { code: 'bot/read-only' })
  }

  const saveSubs = () => { if (writes()) writeJsonAtomic(rt, subsPath, subscriptions) }
  const saveDlq = () => { if (writes()) writeJsonAtomic(rt, dlqPath, deadLetters) }

  const reloadIfReadOnly = () => {
    if (!writes()) {
      const s = readJson(subsPath, [])
      if (Array.isArray(s)) subscriptions = s
      const d = readJson(dlqPath, [])
      if (Array.isArray(d)) deadLetters = d
    }
  }

  const targetKey = target => (target.kind === 'room' ? `room:${target.roomId}` : `bot:${target.botId}`)
  const isTargetPrivate = target => target?.kind === 'bot' && rt.botOf(target.botId)?.private === true

  function validateTarget(target) {
    if (!target || typeof target !== 'object') throw invalid('Subscription target is required')
    if (target.kind === 'bot') {
      const botId = String(target.botId ?? '').trim()
      if (!rt.botOf(botId)) throw invalid(`Unknown Bot ${botId}`)
      return { kind: 'bot', botId }
    }
    if (target.kind === 'room' || target.kind === 'group') {
      const roomId = String(target.roomId ?? target.groupId ?? '').trim()
      if (!rt.roomOf(roomId)) throw invalid(`Unknown group chat ${roomId}`)
      return { kind: 'room', roomId }
    }
    throw invalid(`Unsupported subscription target: ${target.kind}`)
  }

  function validateQuietHours(qh) {
    if (qh === undefined || qh === null) return null
    if (typeof qh !== 'object') throw invalid('quietHours must be an object')
    const start = String(qh.start ?? '').trim()
    const end = String(qh.end ?? '').trim()
    if (!HHMM.test(start) || !HHMM.test(end)) throw invalid('quietHours requires start and end in HH:MM format')
    const action = qh.action === 'drop' ? 'drop' : 'defer'
    const tz = typeof qh.tz === 'string' && qh.tz.trim() !== '' ? qh.tz.trim().slice(0, 64) : 'UTC'
    return { start, end, tz, action }
  }

  function listSubscriptions({ callerBotId, isUser = true } = {}) {
    reloadIfReadOnly()
    return subscriptions.filter((sub) => {
      if (isUser) return true
      if (isTargetPrivate(sub.target) && sub.target.botId !== callerBotId) return false
      return true
    })
  }

  function saveSubscription(input, { isUser = true, callerBotId } = {}) {
    assertWritable()
    const existingIdx = input?.id ? subscriptions.findIndex(s => s.id === input.id) : -1
    const existing = existingIdx >= 0 ? subscriptions[existingIdx] : null
    const target = validateTarget(input.target !== undefined ? input.target : existing?.target)
    if (!isUser && target.kind === 'bot' && rt.botOf(target.botId)?.private === true) {
      throw invalid('Only the user can manage subscriptions for a private Bot')
    }
    const name = String(input.name ?? existing?.name ?? '').trim().slice(0, 100) || `Sub ${targetKey(target)}`
    const mode = input.mode === 'context' ? 'context' : (existing?.mode ?? 'drive')
    const matchIn = input.match !== undefined ? input.match : (existing?.match ?? {})
    const match = {
      ...(typeof matchIn?.sourceId === 'string' && matchIn.sourceId.trim() !== '' ? { sourceId: matchIn.sourceId.trim() } : {}),
      ...(typeof matchIn?.sourceKind === 'string' && matchIn.sourceKind.trim() !== '' ? { sourceKind: matchIn.sourceKind.trim() } : {}),
      ...(typeof matchIn?.threadKey === 'string' && matchIn.threadKey.trim() !== '' ? { threadKey: matchIn.threadKey.trim() } : {}),
      ...(Array.isArray(matchIn?.eventTypes) && matchIn.eventTypes.length > 0 ? { eventTypes: matchIn.eventTypes.map(String) } : {}),
      ...(Array.isArray(matchIn?.actorsAllow) && matchIn.actorsAllow.length > 0 ? { actorsAllow: matchIn.actorsAllow.map(String) } : {}),
      ...(Array.isArray(matchIn?.keywords) && matchIn.keywords.length > 0 ? { keywords: matchIn.keywords.map(String) } : {}),
    }
    const fpIn = input.fastPath !== undefined ? input.fastPath : (existing?.fastPath ?? {})
    const rawMax = Number(fpIn?.maxPerHour ?? DEFAULT_MAX_PER_HOUR)
    const maxPerHour = Math.max(1, Math.min(1000, Number.isFinite(rawMax) ? Math.round(rawMax) : DEFAULT_MAX_PER_HOUR))
    const rawCoalesce = Number(fpIn?.coalesceMs ?? DEFAULT_COALESCE_MS)
    const coalesceMs = Math.max(0, Math.min(MAX_COALESCE_MS, Number.isFinite(rawCoalesce) ? Math.round(rawCoalesce) : DEFAULT_COALESCE_MS))
    const quietHours = fpIn?.quietHours !== undefined ? validateQuietHours(fpIn.quietHours) : (existing?.fastPath?.quietHours ?? null)
    const mandateScope = String(input.mandate?.scope ?? existing?.mandate?.scope ?? '').trim().slice(0, 300)
    const now = Date.now()
    const record = {
      id: existing?.id ?? newSubId(),
      name,
      enabled: input.enabled !== undefined ? Boolean(input.enabled) : (existing?.enabled ?? true),
      target,
      mode,
      speculative: Boolean(input.speculative ?? existing?.speculative ?? false),
      match,
      fastPath: {
        maxPerHour,
        coalesceMs,
        ...(quietHours ? { quietHours } : {}),
      },
      mandate: {
        scope: mandateScope,
        createdBy: existing?.mandate?.createdBy ?? (isUser ? 'user' : callerBotId ?? 'system'),
      },
      pausedReason: existing && !existing.enabled && input.enabled === true ? null : (existing?.pausedReason ?? null),
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    }
    if (existingIdx >= 0) subscriptions[existingIdx] = record
    else subscriptions.push(record)
    if (existing && !existing.enabled && record.enabled) {
      hourHits.delete(record.id)
    }
    saveSubs()
    return record
  }

  function deleteSubscription(id) {
    assertWritable()
    const idx = subscriptions.findIndex(s => s.id === id)
    if (idx === -1) throw invalid('Unknown subscription')
    subscriptions.splice(idx, 1)
    hourHits.delete(id)
    deferredQueue.delete(id)
    for (const [key, entry] of coalesceMap.entries()) {
      if (entry.subId === id) {
        clearTimeout(entry.timer)
        coalesceMap.delete(key)
      }
    }
    saveSubs()
    return true
  }

  function resetRateLimit(subId) {
    hourHits.delete(subId)
  }

  function listDeadLetters({ limit = 50 } = {}) {
    reloadIfReadOnly()
    const cap = Math.max(1, Math.min(DEAD_LETTERS_MAX, Number(limit) || 50))
    return deadLetters.slice(0, cap)
  }

  async function deliverToTarget(event, sub, { coalescedCount = 0 } = {}) {
    const envelope = await formatEventEnvelope(rt, event, sub, { coalescedCount })
    const sourceMeta = eventSourceMeta(event, sub)
    if (sub.target.kind === 'room') {
      const room = rt.roomOf(sub.target.roomId)
      if (!room) throw new Error(`Group chat ${sub.target.roomId} no longer exists`)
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
          ...(sub.mode === 'context' ? { silent: true } : {}),
        },
      })
      if (sub.mode === 'context') {
        if (typeof rt.dispatchNote === 'function') {
          await rt.dispatchNote(sessionId, message, {
            idempotencyKey: `event:${sub.id}:${event.id}`,
            dedupKey: `event:${sub.id}:${event.id}`,
            sessionId,
            bodyPreview: envelope.text.slice(0, 400),
            payload: { renderedText: envelope.text, role: 'event', exchangeId: event.id },
          })
        } else {
          const agent = await rt.resolveAgent(sessionId)
          if (typeof agent.appendNote === 'function') {
            agent.appendNote(message, { idempotencyKey: `event:${sub.id}:${event.id}` })
            await rt.ctx.sessions.flush(agent.session)
          }
        }
      } else {
        const agent = await rt.resolveAgent(sessionId)
        agent.followup(message, { idempotencyKey: `event:${sub.id}:${event.id}` })
        await rt.ctx.sessions.flush(agent.session)
      }
      return { sessionId }
    }

    const bot = rt.botOf(sub.target.botId)
    if (!bot) throw new Error(`Bot ${sub.target.botId} no longer exists`)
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
      idempotencyKey: `event:${sub.id}:${event.id}`,
      recordExchange: false,
      wake: sub.mode !== 'context',
      eventMeta: sourceMeta,
    })
    return { sessionId }
  }

  async function deliverNow(event, sub, { privateBotId, isVirtual = false, nowMs = Date.now(), coalescedCount = 0 } = {}) {
    const targetPrivate = isTargetPrivate(sub.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? sub.target.botId : undefined)
    const limit = sub.fastPath?.maxPerHour ?? DEFAULT_MAX_PER_HOUR
    const hits = (hourHits.get(sub.id) ?? []).filter(ts => nowMs - ts < 3_600_000)

    if (hits.length >= limit) {
      const reason = `Rate limit exceeded (${limit}/hour)`
      if (!isVirtual) {
        sub.enabled = false
        sub.pausedReason = reason
        sub.updatedAt = nowMs
        saveSubs()
      }
      const dlqEntry = {
        id: newDlqId(),
        eventId: event.id,
        subId: sub.id,
        subName: sub.name || '',
        target: sub.target,
        mode: sub.mode,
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
        subId: sub.id,
        outcome: 'paused_rate_limit',
        reason,
        target: sub.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      await onCircuitBreak?.(sub, event, reason)
      return { outcome: 'paused_rate_limit', reason, privateTarget: targetPrivate }
    }

    try {
      const { sessionId } = await deliverToTarget(event, sub, { coalescedCount })
      hits.push(nowMs)
      hourHits.set(sub.id, hits)
      const outcome = sub.mode === 'context' ? 'context_noted' : 'delivered'
      await eventLedger.recordDecision({
        eventId: event.id,
        subId: sub.id,
        outcome,
        target: sub.target,
        sessionId,
        ...(coalescedCount > 1 ? { coalescedCount } : {}),
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome, sessionId, targetKey: targetKey(sub.target), privateTarget: targetPrivate }
    } catch (error) {
      const reason = String(rt.redactSecrets?.(error?.message ?? String(error)) ?? error?.message ?? error).slice(0, 300)
      const dlqEntry = {
        id: newDlqId(),
        eventId: event.id,
        subId: sub.id,
        subName: sub.name || '',
        target: sub.target,
        mode: sub.mode,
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
        subId: sub.id,
        outcome: 'failed',
        reason,
        target: sub.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'failed', reason, dlqId: dlqEntry.id, privateTarget: targetPrivate }
    }
  }

  async function dispatchForSub(event, sub, { privateBotId, isVirtual = false, nowMs = Date.now() } = {}) {
    const targetPrivate = isTargetPrivate(sub.target)
    const decisionPrivateBotId = privateBotId ?? (targetPrivate ? sub.target.botId : undefined)

    // Quiet hours guard
    if (sub.fastPath?.quietHours && isQuietNow(sub.fastPath.quietHours, nowMs)) {
      if (sub.fastPath.quietHours.action === 'drop') {
        await eventLedger.recordDecision({
          eventId: event.id,
          subId: sub.id,
          outcome: 'dropped_quiet_hours',
          reason: 'quiet hours',
          target: sub.target,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        return { outcome: 'dropped_quiet_hours', privateTarget: targetPrivate }
      }
      const list = deferredQueue.get(sub.id) ?? []
      list.push({ event, sub, privateBotId: decisionPrivateBotId, isVirtual, queuedAt: nowMs })
      if (list.length > 50) list.shift()
      deferredQueue.set(sub.id, list)
      ensureQuietTimer()
      await eventLedger.recordDecision({
        eventId: event.id,
        subId: sub.id,
        outcome: 'deferred_quiet_hours',
        reason: 'quiet hours',
        target: sub.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'deferred_quiet_hours', privateTarget: targetPrivate }
    }

    // Entity coalescing guard
    const coalesceMs = sub.fastPath?.coalesceMs ?? 0
    if (coalesceMs > 0) {
      const entity = event.entityKey || event.threadKey || event.id
      const key = `${sub.id}:${entity}`
      const existing = coalesceMap.get(key)
      if (existing !== undefined) {
        clearTimeout(existing.timer)
        existing.event = event
        existing.count += 1
        existing.timer = setTimeout(() => { void flushCoalesced(key) }, coalesceMs)
        existing.timer.unref?.()
        await eventLedger.recordDecision({
          eventId: event.id,
          subId: sub.id,
          outcome: 'coalesced',
          reason: `coalesced (${existing.count} in ${coalesceMs}ms)`,
          target: sub.target,
          coalescedCount: existing.count,
        }, { privateBotId: decisionPrivateBotId, nowMs })
        return { outcome: 'coalesced', coalescedCount: existing.count, privateTarget: targetPrivate }
      }
      const entry = {
        subId: sub.id,
        sub,
        entity,
        event,
        privateBotId: decisionPrivateBotId,
        isVirtual,
        count: 1,
        timer: setTimeout(() => { void flushCoalesced(key) }, coalesceMs),
      }
      entry.timer.unref?.()
      coalesceMap.set(key, entry)
      await eventLedger.recordDecision({
        eventId: event.id,
        subId: sub.id,
        outcome: 'coalescing',
        reason: `holding for ${coalesceMs}ms`,
        target: sub.target,
      }, { privateBotId: decisionPrivateBotId, nowMs })
      return { outcome: 'coalescing', privateTarget: targetPrivate }
    }

    return await deliverNow(event, sub, { privateBotId: decisionPrivateBotId, isVirtual, nowMs })
  }

  async function flushCoalesced(key) {
    const entry = coalesceMap.get(key)
    if (!entry) return
    coalesceMap.delete(key)
    clearTimeout(entry.timer)
    if (disposed || !writes()) return
    const liveSub = entry.isVirtual ? entry.sub : subscriptions.find(s => s.id === entry.subId)
    if (!liveSub || !liveSub.enabled) return
    await deliverNow(entry.event, liveSub, {
      privateBotId: entry.privateBotId,
      isVirtual: entry.isVirtual,
      coalescedCount: entry.count,
    })
  }

  async function drainDeferred(nowMs = Date.now()) {
    if (disposed || !writes()) return 0
    let drained = 0
    for (const [subId, items] of Array.from(deferredQueue.entries())) {
      const liveSub = subscriptions.find(s => s.id === subId) ?? items[0]?.sub
      if (!liveSub || !liveSub.enabled) {
        deferredQueue.delete(subId)
        continue
      }
      if (liveSub.fastPath?.quietHours && isQuietNow(liveSub.fastPath.quietHours, nowMs)) continue
      deferredQueue.delete(subId)
      for (const item of items) {
        await deliverNow(item.event, liveSub, {
          privateBotId: item.privateBotId,
          isVirtual: item.isVirtual,
          nowMs,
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

  function ensureQuietTimer() {
    if (disposed || quietTimer !== null) return
    quietTimer = setInterval(() => {
      void drainDeferred().catch(() => {})
    }, QUIET_DRAIN_MS)
    quietTimer.unref?.()
  }

  async function routeEvent(event, { privateBotId, canAccessTarget, nowMs = Date.now() } = {}) {
    const results = []
    const handledTargets = new Set()
    let matchedAny = false

    for (const sub of subscriptions.slice()) {
      if (!sub.enabled) continue
      if (privateBotId !== undefined) {
        if (sub.target.kind !== 'bot' || sub.target.botId !== privateBotId) continue
      }
      if (typeof canAccessTarget === 'function' && !canAccessTarget(sub.target)) continue
      if (!matchesSubscription(sub, event)) continue

      matchedAny = true
      handledTargets.add(targetKey(sub.target))
      const res = await dispatchForSub(event, sub, { privateBotId, isVirtual: false, nowMs })
      results.push({ subId: sub.id, ...res })
    }
    return { results, matchedAny, handledTargets }
  }

  async function deliverToVirtual(event, virtualSub, { privateBotId, nowMs = Date.now() } = {}) {
    return await dispatchForSub(event, virtualSub, { privateBotId, isVirtual: true, nowMs })
  }

  async function replayDeadLetter(dlqId) {
    assertWritable()
    const idx = deadLetters.findIndex(item => item.id === dlqId)
    if (idx === -1) throw invalid('Dead-letter entry not found')
    const entry = deadLetters[idx]
    const event = eventLedger.readEvent(entry.eventId, {
      privateBotId: entry.privateBotId ?? undefined,
      includeShared: !entry.privateBotId,
    })
    if (!event) throw invalid(`Original event ${entry.eventId} is no longer in the ledger`)
    const sub = subscriptions.find(s => s.id === entry.subId) ?? {
      id: entry.subId || `replay_${entry.id}`,
      name: entry.subName || 'Replay',
      enabled: true,
      target: entry.target,
      mode: entry.mode || 'drive',
      fastPath: { maxPerHour: 100, coalesceMs: 0 },
      mandate: { scope: '', createdBy: 'user' },
    }
    hourHits.delete(sub.id)
    const res = await deliverNow(event, sub, { privateBotId: entry.privateBotId ?? undefined, isVirtual: true })
    if (res.outcome === 'delivered' || res.outcome === 'context_noted') {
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
    listSubscriptions,
    saveSubscription,
    deleteSubscription,
    resetRateLimit,
    listDeadLetters,
    replayDeadLetter,
    routeEvent,
    deliverToVirtual,
    drainDeferred,
    flushCoalesced,
    dispose,
  }
}
