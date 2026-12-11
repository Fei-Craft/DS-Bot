// Monthly sharded event ledger built on top of `rt.ledger`.
// - Shared events live in `events-YYYY-MM`
// - Private Bot events stay isolated in `events-priv-<botId>-YYYY-MM`
// - Atomic in-flight deduplication prevents concurrent identical pushes/polls from
//   double-persisting or double-waking targets.
import { randomBytes } from 'node:crypto'
import { normalizeTrust } from './envelope.js'

const DEDUPE_CACHE_MAX = 4_000
const DEFAULT_LIST_LIMIT = 50
const MAX_LIST_LIMIT = 200

export function monthKey(ms = Date.now()) {
  const d = new Date(ms)
  const y = d.getUTCFullYear()
  const m = String(d.getUTCMonth() + 1).padStart(2, '0')
  return `${y}-${m}`
}

export function prevMonthKey(ms = Date.now()) {
  const d = new Date(ms)
  return monthKey(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() - 1, 15))
}

export function eventBookName({ privateBotId, nowMs = Date.now() } = {}) {
  const m = monthKey(nowMs)
  return privateBotId ? `events-priv-${privateBotId}-${m}` : `events-${m}`
}

export function booksToScan({ privateBotId, nowMs = Date.now() } = {}) {
  const cur = monthKey(nowMs)
  const prev = prevMonthKey(nowMs)
  const prefix = privateBotId ? `events-priv-${privateBotId}-` : 'events-'
  return prev === cur ? [`${prefix}${cur}`] : [`${prefix}${cur}`, `${prefix}${prev}`]
}

const newEventId = () => `ev_${randomBytes(6).toString('hex')}`

export function createEventLedger(rt) {
  const dedupeCache = new Map()
  const inFlightDedupe = new Map()

  const rememberDedupe = (cacheKey, eventId) => {
    dedupeCache.delete(cacheKey)
    dedupeCache.set(cacheKey, eventId)
    while (dedupeCache.size > DEDUPE_CACHE_MAX) {
      dedupeCache.delete(dedupeCache.keys().next().value)
    }
  }

  function findDedupeEventId(dedupeKey, { privateBotId, nowMs = Date.now() } = {}) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') return undefined
    const cacheKey = `${privateBotId ?? 'shared'}\u0000${dedupeKey}`
    const cached = dedupeCache.get(cacheKey)
    if (cached !== undefined) return cached
    for (const book of booksToScan({ privateBotId, nowMs })) {
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      const records = rt.ledger.records(book)
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const rec = records[i]
        if (rec?.recordKind === 'event' && rec.dedupeKey === dedupeKey) {
          rememberDedupe(cacheKey, rec.id)
          return rec.id
        }
      }
    }
    return undefined
  }

  async function withDedupeGuard(dedupeKey, { privateBotId, nowMs = Date.now() } = {}, fn) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') {
      return await fn()
    }
    const cacheKey = `${privateBotId ?? 'shared'}\u0000${dedupeKey}`
    const existing = findDedupeEventId(dedupeKey, { privateBotId, nowMs })
    if (existing !== undefined) {
      return { deduplicated: true, eventId: existing }
    }
    const pending = inFlightDedupe.get(cacheKey)
    if (pending !== undefined) {
      const winner = await pending
      if (winner?.eventId) return { deduplicated: true, eventId: winner.eventId }
      return await withDedupeGuard(dedupeKey, { privateBotId, nowMs }, fn)
    }
    let resolvePending
    const promise = new Promise((resolve) => { resolvePending = resolve })
    inFlightDedupe.set(cacheKey, promise)
    try {
      const result = await fn()
      if (result?.eventId) rememberDedupe(cacheKey, result.eventId)
      resolvePending(result)
      return result
    } catch (error) {
      resolvePending(null)
      throw error
    } finally {
      if (inFlightDedupe.get(cacheKey) === promise) inFlightDedupe.delete(cacheKey)
    }
  }

  async function recordEvent(input, { privateBotId, nowMs = Date.now() } = {}) {
    const book = eventBookName({ privateBotId, nowMs })
    const id = input.id || newEventId()
    const seq = rt.ledger.lastSeq(book) + 1
    const sourceKind = String(input.source?.kind ?? 'external')
    const trust = normalizeTrust(input.trust, sourceKind)
    const title = String(input.title ?? input.summary ?? input.eventType ?? 'event').slice(0, 240)
    const summary = String(input.summary ?? title).slice(0, 500)
    const record = {
      recordKind: 'event',
      seq,
      id,
      createdAt: nowMs,
      time: nowMs,
      watchId: input.watchId ? String(input.watchId) : null,
      source: {
        kind: sourceKind,
        id: String(input.source?.id ?? ''),
        name: String(input.source?.name ?? input.source?.id ?? sourceKind),
        actor: input.source?.actor ? String(input.source.actor) : '',
        actorTrusted: Boolean(input.source?.actorTrusted),
      },
      trust,
      eventType: String(input.eventType ?? 'event'),
      threadKey: String(input.threadKey ?? ''),
      entityKey: String(input.entityKey ?? input.threadKey ?? id),
      title,
      summary,
      body: String(input.body ?? ''),
      target: input.target ?? null,
      ...(typeof input.dedupeKey === 'string' && input.dedupeKey !== '' ? { dedupeKey: input.dedupeKey } : {}),
      ...(input.meta !== undefined ? { meta: input.meta } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(privateBotId ? { privateBotId } : {}),
      ...(input.dryRun === true ? { dryRun: true } : {}),
    }
    rt.ledger.append(book, record)
    await rt.ledger.written?.(book)
    if (record.dedupeKey) {
      rememberDedupe(`${privateBotId ?? 'shared'}\u0000${record.dedupeKey}`, id)
    }
    return record
  }

  async function recordDecision(decision, { privateBotId, nowMs = Date.now() } = {}) {
    const book = eventBookName({ privateBotId, nowMs })
    const record = {
      recordKind: 'decision',
      seq: rt.ledger.lastSeq(book) + 1,
      time: nowMs,
      eventId: String(decision.eventId),
      ...(decision.watchId ? { watchId: String(decision.watchId) } : {}),
      ...(decision.subId ? { subId: String(decision.subId) } : {}),
      outcome: String(decision.outcome),
      ...(decision.reason ? { reason: String(decision.reason) } : {}),
      ...(decision.target ? { target: decision.target } : {}),
      ...(decision.sessionId ? { sessionId: String(decision.sessionId) } : {}),
      ...(Number.isInteger(decision.coalescedCount) ? { coalescedCount: decision.coalescedCount } : {}),
    }
    rt.ledger.append(book, record)
    await rt.ledger.written?.(book)
    return record
  }

  function normalizeEnvelopeView(ev, decisions = []) {
    const createdAt = ev.createdAt ?? ev.time ?? 0
    return {
      ...ev,
      createdAt,
      time: ev.time ?? createdAt,
      watchId: ev.watchId ?? null,
      source: {
        kind: ev.source?.kind ?? 'external',
        id: ev.source?.id ?? '',
        name: ev.source?.name ?? ev.source?.id ?? ev.source?.kind ?? 'external',
        actor: ev.source?.actor ?? '',
        actorTrusted: Boolean(ev.source?.actorTrusted),
      },
      trust: normalizeTrust(ev.trust, ev.source?.kind),
      title: ev.title ?? ev.summary ?? ev.eventType ?? 'event',
      summary: ev.summary ?? ev.title ?? '',
      body: ev.body ?? '',
      target: ev.target ?? null,
      decisions,
    }
  }

  function listEvents({
    limit = DEFAULT_LIST_LIMIT,
    kind,
    watchId,
    sourceId,
    threadKey,
    eventType,
    privateBotId,
    includeShared = true,
    nowMs = Date.now(),
  } = {}) {
    const cap = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(limit) || DEFAULT_LIST_LIMIT))
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    if (includeShared) books.push(...booksToScan({ nowMs }))

    const eventsById = new Map()
    const decisionsByEvent = new Map()
    const seenBooks = new Set()

    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (!rec || typeof rec !== 'object') continue
        if (rec.recordKind === 'event' && rec.id) {
          eventsById.set(rec.id, rec)
        } else if (rec.recordKind === 'decision' && rec.eventId) {
          const list = decisionsByEvent.get(rec.eventId) ?? []
          list.push(rec)
          decisionsByEvent.set(rec.eventId, list)
        }
      }
    }

    const out = []
    for (const ev of eventsById.values()) {
      if (kind && ev.source?.kind !== kind) continue
      if (watchId && ev.watchId !== watchId) continue
      if (sourceId && ev.source?.id !== sourceId) continue
      if (threadKey && ev.threadKey !== threadKey) continue
      if (eventType && ev.eventType !== eventType) continue
      out.push(normalizeEnvelopeView(ev, decisionsByEvent.get(ev.id) ?? []))
    }
    out.sort((a, b) => (b.createdAt - a.createdAt) || (b.seq - a.seq))
    return out.slice(0, cap)
  }

  function readEvent(eventId, { privateBotId, includeShared = true, nowMs = Date.now() } = {}) {
    if (typeof eventId !== 'string' || eventId === '') return undefined
    const books = []
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    if (includeShared) books.push(...booksToScan({ nowMs }))
    const seenBooks = new Set()
    let found
    const decisions = []
    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (rec?.recordKind === 'event' && rec.id === eventId) found = rec
        else if (rec?.recordKind === 'decision' && rec.eventId === eventId) decisions.push(rec)
      }
    }
    if (found === undefined) return undefined
    return normalizeEnvelopeView(found, decisions)
  }

  return {
    findDedupeEventId,
    withDedupeGuard,
    recordEvent,
    recordDecision,
    listEvents,
    readEvent,
  }
}
