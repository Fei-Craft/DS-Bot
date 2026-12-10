// Monthly sharded event ledger built on top of `rt.ledger`.
// - Shared events live in `events-YYYY-MM`
// - Private Bot events stay isolated in `events-priv-<botId>-YYYY-MM`
// - Atomic in-flight deduplication prevents concurrent identical pushes/polls from
//   double-persisting or double-waking targets.
import { randomBytes } from 'node:crypto'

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

export function bookForEvents({ privateBotId, nowMs = Date.now() } = {}) {
  const ym = monthKey(nowMs)
  return privateBotId ? `events-priv-${privateBotId}-${ym}` : `events-${ym}`
}

function booksToScan({ privateBotId, nowMs = Date.now() } = {}) {
  const cur = monthKey(nowMs)
  const prev = prevMonthKey(nowMs)
  const prefix = privateBotId ? `events-priv-${privateBotId}-` : 'events-'
  return [`${prefix}${cur}`, `${prefix}${prev}`]
}

const newEventId = () => `ev_${randomBytes(6).toString('hex')}`

export function createEventLedger(rt) {
  const dedupeCache = new Map()
  const inFlightDedupe = new Map()

  const scopeKeyOf = privateBotId => (privateBotId ? `priv:${privateBotId}` : 'shared')
  const cacheKeyOf = (dedupeKey, privateBotId) => `${scopeKeyOf(privateBotId)}\u0000${dedupeKey}`

  const rememberDedupe = (key, eventId) => {
    dedupeCache.delete(key)
    dedupeCache.set(key, eventId)
    while (dedupeCache.size > DEDUPE_CACHE_MAX) {
      dedupeCache.delete(dedupeCache.keys().next().value)
    }
  }

  function findDedupeEventId(dedupeKey, { privateBotId, nowMs = Date.now() } = {}) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') return undefined
    const cKey = cacheKeyOf(dedupeKey, privateBotId)
    const cached = dedupeCache.get(cKey)
    if (cached !== undefined) return cached
    for (const book of booksToScan({ privateBotId, nowMs })) {
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      const records = rt.ledger.records(book)
      for (let i = records.length - 1; i >= 0; i -= 1) {
        const rec = records[i]
        if (rec?.recordKind === 'event' && rec.dedupeKey === dedupeKey && typeof rec.id === 'string') {
          rememberDedupe(cKey, rec.id)
          return rec.id
        }
      }
    }
    return undefined
  }

  // Serializes concurrent check-then-record for identical dedupe keys within the same scope.
  async function withDedupeGuard(dedupeKey, { privateBotId, nowMs = Date.now() } = {}, work) {
    if (typeof dedupeKey !== 'string' || dedupeKey === '') {
      return await work()
    }
    const cKey = cacheKeyOf(dedupeKey, privateBotId)
    const existing = findDedupeEventId(dedupeKey, { privateBotId, nowMs })
    if (existing !== undefined) {
      return { deduplicated: true, eventId: existing }
    }
    const inflight = inFlightDedupe.get(cKey)
    if (inflight !== undefined) {
      const first = await inflight
      if (first?.eventId) {
        return { deduplicated: true, eventId: first.eventId }
      }
      // If the in-flight attempt failed before persisting, re-check and proceed.
      const after = findDedupeEventId(dedupeKey, { privateBotId, nowMs })
      if (after !== undefined) return { deduplicated: true, eventId: after }
    }
    let resolveGuard
    const guardPromise = new Promise((resolve) => { resolveGuard = resolve })
    inFlightDedupe.set(cKey, guardPromise)
    let outcome
    try {
      outcome = await work()
      resolveGuard(outcome)
      return outcome
    } catch (error) {
      resolveGuard(null)
      throw error
    } finally {
      if (inFlightDedupe.get(cKey) === guardPromise) inFlightDedupe.delete(cKey)
    }
  }

  async function recordEvent(input, { privateBotId, nowMs = Date.now() } = {}) {
    const book = bookForEvents({ privateBotId, nowMs })
    const id = typeof input.id === 'string' && input.id.startsWith('ev_') ? input.id : newEventId()
    const time = Number.isFinite(input.time) ? input.time : nowMs
    const seq = typeof rt.ledger?.lastSeq === 'function' ? rt.ledger.lastSeq(book) + 1 : rt.ledger.records(book).length + 1
    const record = {
      recordKind: 'event',
      seq,
      id,
      time,
      source: {
        kind: String(input.source?.kind ?? 'external'),
        id: String(input.source?.id ?? ''),
        name: String(input.source?.name ?? input.source?.id ?? 'external'),
        ...(input.source?.actor !== undefined ? { actor: String(input.source.actor) } : {}),
        ...(input.source?.actorTrusted === true ? { actorTrusted: true } : {}),
        ...(input.source?.tokenId ? { tokenId: String(input.source.tokenId) } : {}),
      },
      trust: String(input.trust ?? 'external'),
      threadKey: String(input.threadKey ?? ''),
      entityKey: String(input.entityKey ?? input.threadKey ?? id),
      eventType: String(input.eventType ?? 'external.event'),
      dedupeKey: typeof input.dedupeKey === 'string' ? input.dedupeKey : '',
      ...(typeof input.title === 'string' && input.title !== '' ? { title: input.title } : {}),
      summary: String(input.summary ?? ''),
      body: typeof input.body === 'string' ? input.body : '',
      ...(input.meta !== undefined && input.meta !== null && typeof input.meta === 'object' ? { meta: input.meta } : {}),
      ...(input.payload !== undefined ? { payload: input.payload } : {}),
      ...(input.target !== undefined ? { target: input.target } : {}),
      ...(privateBotId ? { privateBotId } : {}),
      ...(input.dryRun === true ? { dryRun: true } : {}),
    }
    rt.ledger.append(book, record)
    await rt.ledger.written(book)
    if (record.dedupeKey !== '') {
      rememberDedupe(cacheKeyOf(record.dedupeKey, privateBotId), record.id)
    }
    return record
  }

  async function recordDecision(decision, { privateBotId, nowMs = Date.now() } = {}) {
    const book = bookForEvents({ privateBotId, nowMs })
    const record = {
      recordKind: 'decision',
      time: nowMs,
      eventId: String(decision.eventId ?? ''),
      ...(decision.subId ? { subId: String(decision.subId) } : {}),
      outcome: String(decision.outcome ?? 'filtered'),
      ...(decision.reason ? { reason: String(decision.reason) } : {}),
      ...(decision.target ? { target: decision.target } : {}),
      ...(decision.sessionId ? { sessionId: String(decision.sessionId) } : {}),
      ...(decision.coalescedCount !== undefined ? { coalescedCount: Number(decision.coalescedCount) } : {}),
    }
    rt.ledger.append(book, record)
    await rt.ledger.written(book)
    return record
  }

  function listEvents({ privateBotId, includeShared = true, sourceId, eventType, threadKey, limit = DEFAULT_LIST_LIMIT, nowMs = Date.now() } = {}) {
    const cap = Math.max(1, Math.min(MAX_LIST_LIMIT, Number(limit) || DEFAULT_LIST_LIMIT))
    const books = []
    if (includeShared) books.push(...booksToScan({ nowMs }))
    if (privateBotId) books.push(...booksToScan({ privateBotId, nowMs }))
    const seenBooks = new Set()
    const events = []
    const decisionsByEvent = new Map()

    for (const book of books) {
      if (seenBooks.has(book)) continue
      seenBooks.add(book)
      if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) continue
      for (const rec of rt.ledger.records(book)) {
        if (rec?.recordKind === 'decision' && typeof rec.eventId === 'string') {
          let list = decisionsByEvent.get(rec.eventId)
          if (list === undefined) {
            list = []
            decisionsByEvent.set(rec.eventId, list)
          }
          list.push(rec)
        } else if (rec?.recordKind === 'event') {
          if (sourceId && rec.source?.id !== sourceId) continue
          if (eventType && rec.eventType !== eventType) continue
          if (threadKey && rec.threadKey !== threadKey) continue
          events.push(rec)
        }
      }
    }

    events.sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
    return events.slice(0, cap).map(ev => ({
      ...ev,
      decisions: decisionsByEvent.get(ev.id) ?? [],
    }))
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
    return { ...found, decisions }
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
