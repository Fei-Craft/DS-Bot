// Usage ledger: the tokens each model call in this DSH spent, for the Usage page.
//
// A call that a Session logs (one assistant settlement per attempt) is read from that
// log, so calls made before this ledger existed count too. A call outside every log (a
// checkpoint, a handoff note, the steward, an image reading, DSH titles and compaction)
// is metered while it streams, from the time DS Bot runs. Rows go to usage.sqlite; like
// the chat index it is derived from the logs, and deleting it loses only the metered
// calls and the names of deleted Bots.
//
// A call belongs to a Bot (its own chat, its group Sessions, their earlier parts, and
// any Session forked or spawned under them), to a group chat's own Session, or to the
// rest of DSH ("other").
import { randomUUID } from 'node:crypto'
import { statSync } from 'node:fs'
import { mkdir, unlink } from 'node:fs/promises'
import { availableParallelism, cpus } from 'node:os'
import { join } from 'node:path'
import { openSessions, taskSessionIds } from './threads.js'
import { isLocalAgentRoute } from './local-agents/engines.js'
import { isOfficialPresetRoute, presetOf, providerMeta } from './provider-presets.js'
import { hasSessionEventsReader, readSessionEventsPage, serviceOf } from './services.js'
import { defaultPrefixTracker } from './cache-prefix.js'
import { calculateTokenCost, isLocalBaseUrl, resolveModelPricing } from '../shared/usage-pricing.js'

// Keep LEDGER_VERSION = 5 for zero-migration downgrade compatibility: existing pre-upgrade
// marks whose `fold` JSON predates `turns`/`durationMs` are not destructively re-folded,
// so older sealed conversations incrementally omit turns/duration until new events arrive.
const LEDGER_VERSION = 5
const PAGE_MESSAGES = 2_000
const PAGE_TIMEOUT_MS = 20_000
const SCAN_TIMEOUT_MS = 180_000
const DEFAULT_SCAN_PARALLEL = Math.max(4, Math.min(8, Math.floor((typeof availableParallelism === 'function' ? availableParallelism() : cpus().length) / 2) || 4))
// Cooperative event-loop slice budget so background scans never starve startup or interactive RPCs.
const SCAN_SLICE_MS = 12
// Flush bulk-scan writes in small transactions to avoid per-session WAL commit overhead while keeping partial progress durable.
const COMMIT_BATCH_SIZE = 32
const COMMIT_BATCH_MS = 200
// A view waits this long for a scan, then answers with what it has.
const VIEW_WAIT_MS = 2_000
const RESCAN_AFTER_MS = 5_000
// An ended part still gets a few events (a title, a late reply) just after it ends.
const SEAL_AFTER_MS = 60_000
// Calls are summed per quarter hour, which every time zone offset divides.
const SLOT_MS = 15 * 60_000
// Covers UTC-12 to UTC+14 plus DST transitions so local calendar boundaries stay exact.
const TZ_MARGIN_MS = 26 * 3_600_000
const SQL_SESSION_IN_LIMIT = 400
const WAL_BUSY_TIMEOUT_MS = 5000
const WAL_AUTOCHECKPOINT_PAGES = 250
const WAL_TRUNCATE_PAGES = 250
const WAL_JOURNAL_SIZE_LIMIT = WAL_TRUNCATE_PAGES * 4096
const WAL_CHECKPOINT_INTERVAL_MS = 10 * 60_000
const WAL_CHECKPOINT_WRITES = 50

function checkpointWal(db, { truncate = false, closing = false, truncateAtPages = WAL_TRUNCATE_PAGES, walPath } = {}) {
  if (db === undefined || db === null) return undefined
  try {
    if (closing) {
      try { db.exec('PRAGMA busy_timeout = 0') } catch {}
      try {
        const res = db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get()
        if (res?.busy === 0) return res
      } catch {}
      try {
        return db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
      } catch {
        return undefined
      }
    }
    const passive = db.prepare('PRAGMA wal_checkpoint(PASSIVE)').get()
    const walOversized = () => {
      if (typeof walPath !== 'string' || walPath === '') return false
      try {
        return statSync(walPath).size >= truncateAtPages * 4096
      } catch {
        return false
      }
    }
    const shouldTruncate = truncate || (passive?.busy === 0 && (Number(passive?.log ?? 0) >= truncateAtPages || walOversized()))
    if (!shouldTruncate) return passive
    try {
      db.exec('PRAGMA busy_timeout = 0')
      return db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() ?? passive
    } catch {
      return passive
    } finally {
      try { db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS}`) } catch {}
    }
  } catch {
    return undefined
  }
}

const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0)
const callCount = value => (Number.isSafeInteger(value) && value > 0 ? value : 1)

export function usageChunk(stream) {
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record?.type === 'chunk' && record.chunk?.type === 'usage') return record.chunk.usage
  }
  return undefined
}

// Every token a request was billed for, the prompt read from the cache included.
export const usageTotal = usage => count(usage?.inputTokens) + count(usage?.cacheReadTokens) + count(usage?.cacheWriteTokens) + count(usage?.outputTokens)

// Local-agent logs recorded before `usage.calls` existed still carry one strictly
// advancing cumulative usage chunk per internal model call (e.g. Codex) in `stream`.
// Non-local providers (such as Anthropic message_start + message_delta) split one API
// call across chunks, so this fallback applies strictly to local-agent routes.
function streamCallCount(stream, provider) {
  if (!Array.isArray(stream) || !isLocalAgentRoute(provider)) return 1
  let steps = 0
  let prevTotal = 0
  for (const record of stream) {
    if (record?.type !== 'chunk' || record.chunk?.type !== 'usage' || record.chunk.usage === null || typeof record.chunk.usage !== 'object') continue
    const u = record.chunk.usage
    const total = usageTotal(u)
    if (total > prevTotal) {
      steps += 1
      prevTotal = total
    }
  }
  return steps > 0 ? steps : 1
}

const tokensOf = (usage, calls) => ({
  input: count(usage.inputTokens),
  cacheRead: count(usage.cacheReadTokens),
  cacheWrite: count(usage.cacheWriteTokens),
  output: count(usage.outputTokens),
  calls: callCount(calls ?? usage.calls),
})

// Folds Session events, oldest first, into one row per billed attempt, as DSH's own
// tokenUsage projection counts them: a later sample of one attempt replaces the earlier
// one, and `llm/retry-started` begins a new attempt. The model is the one the latest
// request header named. A fork's events up to its inherited cut are the parent's, so
// the cut drops the rows before it (`reset`).
export function foldCalls(events, from = {}) {
  const state = { provider: from.provider ?? '', model: from.model ?? '', retry: from.retry ?? null }
  if (count(from.turns) > 0) state.turns = count(from.turns)
  if (count(from.durationMs) > 0) state.durationMs = count(from.durationMs)
  if (Number.isFinite(from.openTurnStart)) state.openTurnStart = from.openTurnStart
  const rows = new Map()
  let reset = false
  for (const event of events) {
    const data = event?.data ?? {}
    switch (event?.type) {
      case 'request/header': {
        const config = data.header?.config
        if (config?.provider && config?.model) Object.assign(state, { provider: config.provider, model: config.model })
        break
      }
      case 'request/context':
        if (data.provider && data.model) Object.assign(state, { provider: data.provider, model: data.model })
        break
      case 'llm/retry-started':
        state.retry = state.retry?.turn === data.turn && state.retry.step === data.step
          ? { ...state.retry, count: state.retry.count + 1 }
          : { turn: data.turn, step: data.step, count: 1 }
        break
      case 'turn/start':
        state.turns = (state.turns ?? 0) + 1
        if (Number.isFinite(event.time)) state.openTurnStart = event.time
        else delete state.openTurnStart
        break
      case 'turn/end': {
        const dur = Number.isFinite(data.durationMs) && data.durationMs >= 0
          ? Math.round(data.durationMs)
          : (Number.isFinite(state.openTurnStart) && Number.isFinite(event.time) && event.time >= state.openTurnStart
            ? Math.round(event.time - state.openTurnStart)
            : 0)
        if (dur > 0) state.durationMs = (state.durationMs ?? 0) + dur
        delete state.openTurnStart
        break
      }
      case 'session/end-seed':
        if (data.inherited === true) {
          rows.clear()
          delete state.turns
          delete state.durationMs
          delete state.openTurnStart
          reset = true
        }
        break
      case 'assistant/message':
      case 'assistant/attempt': {
        const usage = (event.type === 'assistant/message' ? data.usage : undefined) ?? usageChunk(data.stream)
        if (usage === undefined || usage === null) break
        const attempt = state.retry?.turn === data.turn && state.retry.step === data.step ? state.retry.count : 0
        const key = `${data.turn}:${data.step}:${attempt}`
        const calls = Number.isSafeInteger(usage.calls) && usage.calls > 0
          ? usage.calls
          : streamCallCount(data.stream, state.provider)
        rows.set(key, { key, time: Number.isFinite(event.time) ? event.time : 0, provider: state.provider, model: state.model, ...tokensOf(usage, calls) })
        break
      }
      default:
        break
    }
  }
  return { rows: [...rows.values()], state, reset }
}

// One aggregate per Session, model, use, and quarter hour.
function addTo(groups, row) {
  const slot = Math.floor(row.time / SLOT_MS)
  const id = `${row.session}\n${row.provider}\n${row.model}\n${row.kind}\n${slot}`
  const group = groups.get(id) ?? { session: row.session, provider: row.provider, model: row.model, kind: row.kind, slot, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
  group.input += row.input
  group.cacheRead += row.cacheRead
  group.cacheWrite += row.cacheWrite
  group.output += row.output
  group.calls += row.calls ?? 1
  groups.set(id, group)
}

// A Session's seal, as the marks keep it. `seal` is undefined while the Session can
// still grow; `{ended: true, listed: null, revision}` for an ended part; `{listed, revision}`
// for a cold Session, keyed by its persisted file revision and/or cached projection watermark.
const sealFields = seal => ({ sealed: seal !== undefined, listed: seal?.listed ?? null, revision: seal?.revision ?? null })

function sealChanged(mark, seal) {
  const next = sealFields(seal)
  return mark.sealed !== next.sealed || mark.listed !== next.listed || mark.revision !== next.revision
}

// Classifies whether a cached mark lets a scan skip reading this Session's log:
// - 'hit': unchanged and mark already matches seal.
// - 'backfill': unchanged via legacy cold watermark; persist the disk revision without reading the log.
// - 'miss': must inspect the Session.
function cacheState(mark, asOfSeq, seal) {
  if (mark === undefined) return 'miss'
  if (seal !== undefined) {
    if (!mark.sealed) return 'miss'
    if (seal.ended === true && mark.listed === null) {
      if (seal.revision !== null) {
        if (mark.revision !== null) return mark.revision === seal.revision ? 'hit' : 'miss'
        // Legacy v5 ended marks had no watermark or revision; verify once before sealing with a disk revision.
        return 'miss'
      }
      return 'hit'
    }
    if (seal.revision !== null) {
      if (mark.revision !== null) return mark.revision === seal.revision ? 'hit' : 'miss'
      if (seal.listed !== null && mark.listed === seal.listed) return 'backfill'
      return 'miss'
    }
    if (seal.listed !== null && mark.listed === seal.listed) return 'hit'
    return 'miss'
  }
  if (!mark.sealed && Number.isSafeInteger(asOfSeq) && asOfSeq === mark.through) return 'hit'
  return 'miss'
}

function memoryLedger() {
  const calls = new Map()
  const marks = new Map()
  const owners = new Map()
  const kinds = new Map()
  const roomSessionsMap = new Map()
  return {
    mark: session => marks.get(session),
    marks: () => new Map(marks),
    deleteMark: session => { marks.delete(session) },
    pruneMarks(sessions) {
      for (const session of sessions) marks.delete(session)
    },
    backfillMarks(entries) {
      for (const [session, mark] of entries) marks.set(session, mark)
    },
    commit(session, { rows, reset, mark }) {
      if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
      for (const row of rows) calls.set(row.key, row)
      marks.set(session, mark)
    },
    commitBatch(entries) {
      for (const { session, rows, reset, mark } of entries) {
        if (reset) for (const [key, row] of calls) if (row.session === session && !row.live) calls.delete(key)
        for (const row of rows) calls.set(row.key, row)
        marks.set(session, mark)
      }
    },
    add: row => calls.set(row.key, { ...row, live: true }),
    owner: session => owners.get(session),
    owners: () => new Map(owners),
    setOwner: (session, owner) => owners.set(session, owner),
    kinds: () => new Map(kinds),
    setKind: (session, kind) => kinds.set(session, kind),
    roomSessions: roomId => [...(roomSessionsMap.get(roomId) ?? [])],
    saveRoomSessions(roomId, sessionIds) {
      if (typeof roomId !== 'string' || roomId === '') return
      let set = roomSessionsMap.get(roomId)
      if (!set) {
        set = new Set()
        roomSessionsMap.set(roomId, set)
      }
      for (const id of sessionIds ?? []) {
        if (typeof id === 'string' && id !== '') set.add(id)
      }
    },
    groups() {
      const groups = new Map()
      for (const row of calls.values()) addTo(groups, row)
      return [...groups.values()]
    },
    groupsInRange(startSlot, endSlot, sessions) {
      const groups = new Map()
      for (const row of calls.values()) {
        if (sessions !== undefined && !sessions.has(row.session)) continue
        const slot = Math.floor(row.time / SLOT_MS)
        if (startSlot !== undefined && slot < startSlot) continue
        if (endSlot !== undefined && slot >= endSlot) continue
        addTo(groups, row)
      }
      return [...groups.values()]
    },
    minSlot(filter) {
      let min = null
      for (const row of calls.values()) {
        if (filter?.sessions !== undefined && !filter.sessions.has(row.session)) continue
        if (filter?.excludeSessions !== undefined && filter.excludeSessions.has(row.session)) continue
        const slot = Math.floor(row.time / SLOT_MS)
        if (min === null || slot < min) min = slot
      }
      return min
    },
    modelTotals(filter) {
      const totals = new Map()
      for (const row of calls.values()) {
        if (filter?.sessions !== undefined && !filter.sessions.has(row.session)) continue
        if (filter?.excludeSessions !== undefined && filter.excludeSessions.has(row.session)) continue
        const key = `${row.provider}\n${row.model}`
        const total = row.input + row.cacheRead + row.cacheWrite + row.output
        const prev = totals.get(key)
        if (prev === undefined) totals.set(key, { provider: row.provider, model: row.model, total })
        else prev.total += total
      }
      return [...totals.values()]
    },
    slotTotals(startSlot, filter) {
      const bySlot = new Map()
      for (const row of calls.values()) {
        const slot = Math.floor(row.time / SLOT_MS)
        if (startSlot !== undefined && slot < startSlot) continue
        if (filter?.sessions !== undefined && !filter.sessions.has(row.session)) continue
        if (filter?.excludeSessions !== undefined && filter.excludeSessions.has(row.session)) continue
        if (filter?.provider !== undefined && (row.provider !== filter.provider || row.model !== filter.model)) continue
        const total = row.input + row.cacheRead + row.cacheWrite + row.output
        bySlot.set(slot, (bySlot.get(slot) ?? 0) + total)
      }
      return [...bySlot.entries()].map(([slot, total]) => ({ slot, total }))
    },
    slotModelTotals(startSlot, filter) {
      const byKey = new Map()
      for (const row of calls.values()) {
        const slot = Math.floor(row.time / SLOT_MS)
        if (startSlot !== undefined && slot < startSlot) continue
        if (filter?.sessions !== undefined && !filter.sessions.has(row.session)) continue
        if (filter?.excludeSessions !== undefined && filter.excludeSessions.has(row.session)) continue
        if (filter?.provider !== undefined && (row.provider !== filter.provider || row.model !== filter.model)) continue
        const key = `${slot}\n${row.provider}\n${row.model}`
        const acc = byKey.get(key) ?? { slot, provider: row.provider, model: row.model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
        acc.input += row.input
        acc.cacheRead += row.cacheRead
        acc.cacheWrite += row.cacheWrite
        acc.output += row.output
        byKey.set(key, acc)
      }
      return [...byKey.values()]
    },
    activeSlotsBefore(endSlot, filter) {
      const slots = new Set()
      for (const row of calls.values()) {
        const slot = Math.floor(row.time / SLOT_MS)
        if (endSlot !== undefined && slot >= endSlot) continue
        if (filter?.sessions !== undefined && !filter.sessions.has(row.session)) continue
        if (filter?.excludeSessions !== undefined && filter.excludeSessions.has(row.session)) continue
        if (filter?.provider !== undefined && (row.provider !== filter.provider || row.model !== filter.model)) continue
        if (row.input + row.cacheRead + row.cacheWrite + row.output > 0) slots.add(slot)
      }
      return [...slots]
    },
    groupsInSlots(startSlot, endSlot) {
      const byKey = new Map()
      for (const row of calls.values()) {
        const slot = Math.floor(row.time / SLOT_MS)
        if (slot < startSlot || slot >= endSlot) continue
        const key = `${row.session}\n${row.provider}`
        const acc = byKey.get(key) ?? { session: row.session, provider: row.provider, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
        acc.input += row.input
        acc.cacheRead += row.cacheRead
        acc.cacheWrite += row.cacheWrite
        acc.output += row.output
        acc.calls += row.calls ?? 1
        byKey.set(key, acc)
      }
      return [...byKey.values()]
    },
    groupsInSlotsByModel(startSlot, endSlot, filter) {
      const byKey = new Map()
      for (const row of calls.values()) {
        const slot = Math.floor(row.time / SLOT_MS)
        if (slot < startSlot || slot >= endSlot) continue
        if (filter?.excludeSessions !== undefined && filter.excludeSessions.has(row.session)) continue
        const key = `${row.provider}\n${row.model}\n${slot}`
        const acc = byKey.get(key) ?? { provider: row.provider, model: row.model, slot, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
        acc.input += row.input
        acc.cacheRead += row.cacheRead
        acc.cacheWrite += row.cacheWrite
        acc.output += row.output
        acc.calls += row.calls ?? 1
        byKey.set(key, acc)
      }
      return [...byKey.values()]
    },
    groupsForSessions(sessions) {
      const ids = sessions instanceof Set ? sessions : new Set(sessions)
      if (ids.size === 0) return []
      const byKey = new Map()
      for (const row of calls.values()) {
        if (!ids.has(row.session)) continue
        const key = `${row.provider}\n${row.model}`
        const acc = byKey.get(key) ?? { provider: row.provider, model: row.model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
        acc.input += row.input
        acc.cacheRead += row.cacheRead
        acc.cacheWrite += row.cacheWrite
        acc.output += row.output
        acc.calls += row.calls ?? 1
        byKey.set(key, acc)
      }
      return [...byKey.values()]
    },
    checkpoint() { return undefined },
    close() {},
  }
}

export function sqliteLedger(DatabaseSync, path) {
  const db = new DatabaseSync(path)
  try {
    // Desktop and Web may share one DSH home; the other writer holds the lock
    // briefly, and the timeout must be armed before the WAL pragma can block.
    db.exec(`PRAGMA busy_timeout = ${WAL_BUSY_TIMEOUT_MS}`)
    db.exec('PRAGMA journal_mode = WAL')
    // Keep FULL WAL durability for usage.sqlite: metered auxiliary and local-agent
    // calls (plus deleted Bot names) cannot be fully rebuilt from Session logs.
    db.exec('PRAGMA synchronous = FULL')
    db.exec(`PRAGMA wal_autocheckpoint = ${WAL_AUTOCHECKPOINT_PAGES}`)
    db.exec(`PRAGMA journal_size_limit = ${WAL_JOURNAL_SIZE_LIMIT}`)
    const version = db.prepare('PRAGMA user_version').get().user_version
    const hasRevisionColumn = () => db.prepare('PRAGMA table_info(marks)').all().some(col => col.name === 'revision')
    const hasSlotIndex = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'call_slots' AND name = 'call_slots_slot'").get() !== undefined
    const hasRoomSessionsTable = () => db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'room_sessions'").get() !== undefined
    if (version !== LEDGER_VERSION || !hasRevisionColumn() || !hasSlotIndex() || !hasRoomSessionsTable()) {
      db.exec('BEGIN IMMEDIATE')
      try {
        const version = db.prepare('PRAGMA user_version').get().user_version
        if (version === LEDGER_VERSION) {
          // Additive upgrades stay compatible with v5 readers (explicit column lists + optional index/table) so downgrades never drop metered calls.
          if (!hasRevisionColumn()) db.exec('ALTER TABLE marks ADD COLUMN revision TEXT')
          if (!hasSlotIndex()) db.exec('CREATE INDEX IF NOT EXISTS call_slots_slot ON call_slots (slot, provider, model)')
          if (!hasRoomSessionsTable()) db.exec('CREATE TABLE IF NOT EXISTS room_sessions (room TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (room, session)) WITHOUT ROWID')
        } else {
          if (version === 2 || version === 3 || version === 4) {
            const markCols = db.prepare('PRAGMA table_info(marks)').all().map(col => col.name)
            if (!markCols.includes('listed')) db.exec('ALTER TABLE marks ADD COLUMN listed INTEGER')
            if (!markCols.includes('revision')) db.exec('ALTER TABLE marks ADD COLUMN revision TEXT')
            const cols = db.prepare('PRAGMA table_info(calls)').all().map(col => col.name)
            if (!cols.includes('calls')) db.exec('ALTER TABLE calls ADD COLUMN calls INTEGER NOT NULL DEFAULT 1')
            db.exec('CREATE TABLE IF NOT EXISTS room_sessions (room TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (room, session)) WITHOUT ROWID')
          } else {
            db.exec(`
              DROP TABLE IF EXISTS calls;
              DROP TABLE IF EXISTS call_slots;
              DROP TABLE IF EXISTS marks;
              DROP TABLE IF EXISTS owners;
              DROP TABLE IF EXISTS kinds;
              DROP TABLE IF EXISTS room_sessions;
              CREATE TABLE calls (key TEXT PRIMARY KEY, session TEXT NOT NULL, time INTEGER NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, live INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, calls INTEGER NOT NULL DEFAULT 1);
              CREATE INDEX calls_session ON calls (session);
              CREATE TABLE marks (session TEXT PRIMARY KEY, through INTEGER NOT NULL, fold TEXT NOT NULL, sealed INTEGER NOT NULL, listed INTEGER, revision TEXT);
              CREATE TABLE owners (session TEXT PRIMARY KEY, owner TEXT NOT NULL, name TEXT NOT NULL);
              CREATE TABLE kinds (session TEXT PRIMARY KEY, kind TEXT NOT NULL);
              CREATE TABLE room_sessions (room TEXT NOT NULL, session TEXT NOT NULL, PRIMARY KEY (room, session)) WITHOUT ROWID;`)
          }
          const add = `
            INSERT INTO call_slots VALUES (new.session, new.provider, new.model, new.kind, new.time / ${SLOT_MS}, new.input, new.cache_read, new.cache_write, new.output, new.calls)
            ON CONFLICT (session, provider, model, kind, slot) DO UPDATE SET
              input = input + excluded.input, cache_read = cache_read + excluded.cache_read,
              cache_write = cache_write + excluded.cache_write, output = output + excluded.output, calls = calls + excluded.calls;`
          const remove = (row, from = '') => `
            UPDATE call_slots SET input = call_slots.input - ${row}.input, cache_read = call_slots.cache_read - ${row}.cache_read,
              cache_write = call_slots.cache_write - ${row}.cache_write, output = call_slots.output - ${row}.output, calls = call_slots.calls - ${row}.calls
              ${from} WHERE call_slots.session = ${row}.session AND call_slots.provider = ${row}.provider AND call_slots.model = ${row}.model AND call_slots.kind = ${row}.kind AND slot = ${row}.time / ${SLOT_MS};
            DELETE FROM call_slots WHERE (session, provider, model, kind, slot) = (SELECT ${row}.session, ${row}.provider, ${row}.model, ${row}.kind, ${row}.time / ${SLOT_MS} ${from}) AND calls <= 0;`
          db.exec(`
            DROP TRIGGER IF EXISTS calls_insert;
            DROP TRIGGER IF EXISTS calls_delete;
            DROP TRIGGER IF EXISTS calls_replace;
            DROP TABLE IF EXISTS call_slots;
            CREATE TABLE call_slots (session TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, kind TEXT NOT NULL, slot INTEGER NOT NULL, input INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, output INTEGER NOT NULL, calls INTEGER NOT NULL, PRIMARY KEY (session, provider, model, kind, slot)) WITHOUT ROWID;
            CREATE INDEX IF NOT EXISTS call_slots_slot ON call_slots (slot, provider, model);
            INSERT INTO call_slots SELECT session, provider, model, kind, time / ${SLOT_MS}, SUM(input), SUM(cache_read), SUM(cache_write), SUM(output), SUM(calls) FROM calls GROUP BY session, provider, model, kind, time / ${SLOT_MS};
            CREATE TRIGGER calls_insert AFTER INSERT ON calls BEGIN ${add} END;
            CREATE TRIGGER calls_delete AFTER DELETE ON calls BEGIN ${remove('old')} END;
            CREATE TRIGGER calls_replace BEFORE INSERT ON calls WHEN EXISTS (SELECT 1 FROM calls WHERE key = new.key) BEGIN
              ${remove('prev', 'FROM (SELECT * FROM calls WHERE key = new.key) AS prev')}
            END;
            PRAGMA user_version = ${LEDGER_VERSION};`)
        }
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
        throw error
      }
    }
    // Additive v5-compatible index so daily budget slot-range queries avoid full table scans.
    db.exec('CREATE INDEX IF NOT EXISTS call_slots_slot ON call_slots (slot, provider, model)')
    const put = db.prepare('INSERT OR REPLACE INTO calls (key, session, time, provider, model, kind, live, input, cache_read, cache_write, output, calls) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
    const dropLogged = db.prepare('DELETE FROM calls WHERE session = ? AND live = 0')
    const getMark = db.prepare('SELECT through, fold, sealed, listed, revision FROM marks WHERE session = ?')
    const allMarks = db.prepare('SELECT session, through, fold, sealed, listed, revision FROM marks')
    const setMark = db.prepare('INSERT OR REPLACE INTO marks (session, through, fold, sealed, listed, revision) VALUES (?, ?, ?, ?, ?, ?)')
    const delMark = db.prepare('DELETE FROM marks WHERE session = ?')
    const getOwner = db.prepare('SELECT owner, name FROM owners WHERE session = ?')
    const allOwners = db.prepare('SELECT session, owner, name FROM owners')
    const putOwner = db.prepare('INSERT OR REPLACE INTO owners (session, owner, name) VALUES (?, ?, ?)')
    const allKinds = db.prepare('SELECT session, kind FROM kinds')
    const putKind = db.prepare('INSERT OR REPLACE INTO kinds (session, kind) VALUES (?, ?)')
    const grouped = db.prepare('SELECT session, provider, model, kind, slot, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, calls FROM call_slots ORDER BY session, provider, model, kind, slot')
    const groupedFrom = db.prepare('SELECT session, provider, model, kind, slot, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, calls FROM call_slots WHERE slot >= ? ORDER BY session, provider, model, kind, slot')
    const groupedUntil = db.prepare('SELECT session, provider, model, kind, slot, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, calls FROM call_slots WHERE slot < ? ORDER BY session, provider, model, kind, slot')
    const groupedRange = db.prepare('SELECT session, provider, model, kind, slot, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, calls FROM call_slots WHERE slot >= ? AND slot < ? ORDER BY session, provider, model, kind, slot')
    const minSlotStmt = db.prepare('SELECT MIN(slot) AS minSlot FROM call_slots')
    const minSlotBySession = db.prepare('SELECT session, MIN(slot) AS minSlot FROM call_slots GROUP BY session')
    const modelTotalsStmt = db.prepare('SELECT provider, model, SUM(input + cache_read + cache_write + output) AS total FROM call_slots GROUP BY provider, model')
    const modelTotalsBySession = db.prepare('SELECT session, provider, model, SUM(input + cache_read + cache_write + output) AS total FROM call_slots GROUP BY session, provider, model')
    const slotTotalsAll = db.prepare('SELECT slot, SUM(input + cache_read + cache_write + output) AS total FROM call_slots WHERE slot >= ? GROUP BY slot')
    const slotTotalsByModel = db.prepare('SELECT slot, SUM(input + cache_read + cache_write + output) AS total FROM call_slots WHERE provider = ? AND model = ? AND slot >= ? GROUP BY slot')
    const slotTotalsBySession = db.prepare('SELECT session, slot, SUM(input + cache_read + cache_write + output) AS total FROM call_slots WHERE slot >= ? GROUP BY session, slot')
    const slotTotalsBySessionModel = db.prepare('SELECT session, slot, SUM(input + cache_read + cache_write + output) AS total FROM call_slots WHERE provider = ? AND model = ? AND slot >= ? GROUP BY session, slot')
    const slotModelTotalsAll = db.prepare('SELECT slot, provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output FROM call_slots WHERE slot >= ? GROUP BY slot, provider, model')
    const slotModelTotalsByModel = db.prepare('SELECT slot, provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output FROM call_slots WHERE provider = ? AND model = ? AND slot >= ? GROUP BY slot, provider, model')
    const slotModelTotalsBySession = db.prepare('SELECT session, slot, provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output FROM call_slots WHERE slot >= ? GROUP BY session, slot, provider, model')
    const slotModelTotalsBySessionModel = db.prepare('SELECT session, slot, provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output FROM call_slots WHERE provider = ? AND model = ? AND slot >= ? GROUP BY session, slot, provider, model')
    const activeSlotsBeforeAll = db.prepare('SELECT DISTINCT slot FROM call_slots WHERE slot < ? AND (input + cache_read + cache_write + output) > 0')
    const activeSlotsBeforeModel = db.prepare('SELECT DISTINCT slot FROM call_slots WHERE provider = ? AND model = ? AND slot < ? AND (input + cache_read + cache_write + output) > 0')
    const activeSlotsBeforeSession = db.prepare('SELECT session, slot FROM call_slots WHERE slot < ? AND (input + cache_read + cache_write + output) > 0')
    const activeSlotsBeforeSessionModel = db.prepare('SELECT session, slot FROM call_slots WHERE provider = ? AND model = ? AND slot < ? AND (input + cache_read + cache_write + output) > 0')
    const groupedInSlots = db.prepare('SELECT session, provider, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE slot >= ? AND slot < ? GROUP BY session, provider')
    const groupedInSlotsByModel = db.prepare('SELECT provider, model, slot, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE slot >= ? AND slot < ? GROUP BY provider, model, slot')
    const groupedInSlotsBySessionModel = db.prepare('SELECT session, provider, model, slot, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE slot >= ? AND slot < ? GROUP BY session, provider, model, slot')
    const groupedForSession = db.prepare('SELECT provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE session = ? GROUP BY provider, model')
    const getRoomSessions = db.prepare('SELECT session FROM room_sessions WHERE room = ?')
    const putRoomSession = db.prepare('INSERT OR IGNORE INTO room_sessions (room, session) VALUES (?, ?)')
    const insert = (row, live) => put.run(row.key, row.session, row.time, row.provider, row.model, row.kind, live ? 1 : 0, row.input, row.cacheRead, row.cacheWrite, row.output, callCount(row.calls))
    const decodeMark = row => ({ through: row.through, fold: JSON.parse(row.fold), sealed: row.sealed === 1, listed: row.listed ?? null, revision: row.revision ?? null })
    const walPath = `${path}-wal`
    checkpointWal(db, { walPath })
    return {
      mark(session) {
        const row = getMark.get(session)
        return row === undefined ? undefined : decodeMark(row)
      },
      marks: () => new Map(allMarks.all().map(row => [row.session, decodeMark(row)])),
      deleteMark: session => { delMark.run(session) },
      pruneMarks(sessions) {
        if (sessions.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const session of sessions) delMark.run(session)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      backfillMarks(entries) {
        if (entries.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const [session, mark] of entries) {
            setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      commit(session, { rows, reset, mark }) {
        db.exec('BEGIN IMMEDIATE')
        try {
          if (reset) dropLogged.run(session)
          for (const row of rows) insert(row, false)
          setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      commitBatch(entries) {
        if (entries.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const { session, rows, reset, mark } of entries) {
            if (reset) dropLogged.run(session)
            for (const row of rows) insert(row, false)
            setMark.run(session, mark.through, JSON.stringify(mark.fold), mark.sealed ? 1 : 0, mark.listed ?? null, mark.revision ?? null)
          }
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      add: row => insert(row, true),
      owner(session) {
        const row = getOwner.get(session)
        return row === undefined ? undefined : { owner: row.owner, name: row.name }
      },
      owners: () => new Map(allOwners.all().map(row => [row.session, { owner: row.owner, name: row.name }])),
      setOwner: (session, owner) => putOwner.run(session, owner.owner, owner.name),
      kinds: () => new Map(allKinds.all().map(row => [row.session, row.kind])),
      setKind: (session, kind) => putKind.run(session, kind),
      roomSessions: roomId => (typeof roomId === 'string' && roomId !== '' ? getRoomSessions.all(roomId).map(row => row.session) : []),
      saveRoomSessions(roomId, sessionIds) {
        if (typeof roomId !== 'string' || roomId === '') return
        const valid = (sessionIds ?? []).filter(id => typeof id === 'string' && id !== '')
        if (valid.length === 0) return
        db.exec('BEGIN IMMEDIATE')
        try {
          for (const id of valid) putRoomSession.run(roomId, id)
          db.exec('COMMIT')
        } catch (error) {
          try { db.exec('ROLLBACK') } catch { /* ignore if already rolled back */ }
          throw error
        }
      },
      groups: () => grouped.all().map(row => ({ ...row, slot: Number(row.slot) })),
      groupsInRange(startSlot, endSlot, sessions) {
        if (sessions !== undefined && sessions.size === 0) return []
        const hasStart = startSlot !== undefined
        const hasEnd = endSlot !== undefined
        if (sessions !== undefined && sessions.size <= SQL_SESSION_IN_LIMIT) {
          const list = [...sessions]
          const placeholders = list.map(() => '?').join(',')
          const clauses = [`session IN (${placeholders})`]
          const params = [...list]
          if (hasStart) { clauses.push('slot >= ?'); params.push(startSlot) }
          if (hasEnd) { clauses.push('slot < ?'); params.push(endSlot) }
          const stmt = db.prepare(`SELECT session, provider, model, kind, slot, input, cache_read AS cacheRead, cache_write AS cacheWrite, output, calls FROM call_slots WHERE ${clauses.join(' AND ')} ORDER BY session, provider, model, kind, slot`)
          return stmt.all(...params).map(row => ({ ...row, slot: Number(row.slot) }))
        }
        const rows = hasStart && hasEnd ? groupedRange.all(startSlot, endSlot)
          : hasStart ? groupedFrom.all(startSlot)
          : hasEnd ? groupedUntil.all(endSlot)
          : grouped.all()
        const out = []
        for (const row of rows) {
          if (sessions !== undefined && !sessions.has(row.session)) continue
          out.push({ ...row, slot: Number(row.slot) })
        }
        return out
      },
      minSlot(filter) {
        const sessions = filter?.sessions !== undefined
          ? (filter.excludeSessions?.size > 0
            ? new Set([...filter.sessions].filter(id => !filter.excludeSessions.has(id)))
            : filter.sessions)
          : undefined
        if (sessions !== undefined) {
          if (sessions.size === 0) return null
          if (sessions.size <= SQL_SESSION_IN_LIMIT) {
            const list = [...sessions]
            const placeholders = list.map(() => '?').join(',')
            const row = db.prepare(`SELECT MIN(slot) AS minSlot FROM call_slots WHERE session IN (${placeholders})`).get(...list)
            return row?.minSlot === null || row?.minSlot === undefined ? null : Number(row.minSlot)
          }
          let min = null
          for (const row of minSlotBySession.all()) {
            if (!sessions.has(row.session) || row.minSlot === null || row.minSlot === undefined) continue
            const slot = Number(row.minSlot)
            if (min === null || slot < min) min = slot
          }
          return min
        }
        if (filter?.excludeSessions !== undefined) {
          let min = null
          for (const row of minSlotBySession.all()) {
            if (filter.excludeSessions.has(row.session) || row.minSlot === null || row.minSlot === undefined) continue
            const slot = Number(row.minSlot)
            if (min === null || slot < min) min = slot
          }
          return min
        }
        const row = minSlotStmt.get()
        return row?.minSlot === null || row?.minSlot === undefined ? null : Number(row.minSlot)
      },
      modelTotals(filter) {
        const sessions = filter?.sessions !== undefined
          ? (filter.excludeSessions?.size > 0
            ? new Set([...filter.sessions].filter(id => !filter.excludeSessions.has(id)))
            : filter.sessions)
          : undefined
        if (sessions !== undefined) {
          if (sessions.size === 0) return []
          if (sessions.size <= SQL_SESSION_IN_LIMIT) {
            const list = [...sessions]
            const placeholders = list.map(() => '?').join(',')
            const stmt = db.prepare(`SELECT provider, model, SUM(input + cache_read + cache_write + output) AS total FROM call_slots WHERE session IN (${placeholders}) GROUP BY provider, model`)
            return stmt.all(...list).map(row => ({ provider: row.provider, model: row.model, total: Number(row.total) || 0 }))
          }
          const totals = new Map()
          for (const row of modelTotalsBySession.all()) {
            if (!sessions.has(row.session)) continue
            const key = `${row.provider}\n${row.model}`
            const prev = totals.get(key)
            const total = Number(row.total) || 0
            if (prev === undefined) totals.set(key, { provider: row.provider, model: row.model, total })
            else prev.total += total
          }
          return [...totals.values()]
        }
        if (filter?.excludeSessions !== undefined) {
          const totals = new Map()
          for (const row of modelTotalsBySession.all()) {
            if (filter.excludeSessions.has(row.session)) continue
            const key = `${row.provider}\n${row.model}`
            const prev = totals.get(key)
            const total = Number(row.total) || 0
            if (prev === undefined) totals.set(key, { provider: row.provider, model: row.model, total })
            else prev.total += total
          }
          return [...totals.values()]
        }
        return modelTotalsStmt.all().map(row => ({ provider: row.provider, model: row.model, total: Number(row.total) || 0 }))
      },
      slotTotals(startSlot, filter) {
        const hasModel = filter?.provider !== undefined
        const sessions = filter?.sessions !== undefined
          ? (filter.excludeSessions?.size > 0
            ? new Set([...filter.sessions].filter(id => !filter.excludeSessions.has(id)))
            : filter.sessions)
          : undefined
        if (sessions !== undefined) {
          if (sessions.size === 0) return []
          if (sessions.size <= SQL_SESSION_IN_LIMIT) {
            const list = [...sessions]
            const placeholders = list.map(() => '?').join(',')
            const clauses = [`session IN (${placeholders})`, 'slot >= ?']
            const params = [...list, startSlot]
            if (hasModel) { clauses.push('provider = ?', 'model = ?'); params.push(filter.provider, filter.model) }
            const stmt = db.prepare(`SELECT slot, SUM(input + cache_read + cache_write + output) AS total FROM call_slots WHERE ${clauses.join(' AND ')} GROUP BY slot`)
            return stmt.all(...params).map(row => ({ slot: Number(row.slot), total: Number(row.total) || 0 }))
          }
          const bySlot = new Map()
          const rows = hasModel ? slotTotalsBySessionModel.all(filter.provider, filter.model, startSlot) : slotTotalsBySession.all(startSlot)
          for (const row of rows) {
            if (!sessions.has(row.session)) continue
            const slot = Number(row.slot)
            bySlot.set(slot, (bySlot.get(slot) ?? 0) + (Number(row.total) || 0))
          }
          return [...bySlot.entries()].map(([slot, total]) => ({ slot, total }))
        }
        if (filter?.excludeSessions !== undefined) {
          const bySlot = new Map()
          const rows = hasModel ? slotTotalsBySessionModel.all(filter.provider, filter.model, startSlot) : slotTotalsBySession.all(startSlot)
          for (const row of rows) {
            if (filter.excludeSessions.has(row.session)) continue
            const slot = Number(row.slot)
            bySlot.set(slot, (bySlot.get(slot) ?? 0) + (Number(row.total) || 0))
          }
          return [...bySlot.entries()].map(([slot, total]) => ({ slot, total }))
        }
        if (hasModel) {
          return slotTotalsByModel.all(filter.provider, filter.model, startSlot).map(row => ({ slot: Number(row.slot), total: Number(row.total) || 0 }))
        }
        return slotTotalsAll.all(startSlot).map(row => ({ slot: Number(row.slot), total: Number(row.total) || 0 }))
      },
      slotModelTotals(startSlot, filter) {
        const hasModel = filter?.provider !== undefined
        const mapRow = row => ({
          slot: Number(row.slot),
          provider: row.provider,
          model: row.model,
          input: Number(row.input) || 0,
          cacheRead: Number(row.cacheRead) || 0,
          cacheWrite: Number(row.cacheWrite) || 0,
          output: Number(row.output) || 0,
        })
        const mergeRows = (rows, accept) => {
          const byKey = new Map()
          for (const row of rows) {
            if (!accept(row)) continue
            const slot = Number(row.slot)
            const key = `${slot}\n${row.provider}\n${row.model}`
            const acc = byKey.get(key) ?? { slot, provider: row.provider, model: row.model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0 }
            acc.input += Number(row.input) || 0
            acc.cacheRead += Number(row.cacheRead) || 0
            acc.cacheWrite += Number(row.cacheWrite) || 0
            acc.output += Number(row.output) || 0
            byKey.set(key, acc)
          }
          return [...byKey.values()]
        }
        const sessions = filter?.sessions !== undefined
          ? (filter.excludeSessions?.size > 0
            ? new Set([...filter.sessions].filter(id => !filter.excludeSessions.has(id)))
            : filter.sessions)
          : undefined
        if (sessions !== undefined) {
          if (sessions.size === 0) return []
          if (sessions.size <= SQL_SESSION_IN_LIMIT) {
            const list = [...sessions]
            const placeholders = list.map(() => '?').join(',')
            const clauses = [`session IN (${placeholders})`, 'slot >= ?']
            const params = [...list, startSlot]
            if (hasModel) { clauses.push('provider = ?', 'model = ?'); params.push(filter.provider, filter.model) }
            const stmt = db.prepare(`SELECT slot, provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output FROM call_slots WHERE ${clauses.join(' AND ')} GROUP BY slot, provider, model`)
            return stmt.all(...params).map(mapRow)
          }
          const rows = hasModel ? slotModelTotalsBySessionModel.all(filter.provider, filter.model, startSlot) : slotModelTotalsBySession.all(startSlot)
          return mergeRows(rows, row => sessions.has(row.session))
        }
        if (filter?.excludeSessions !== undefined) {
          const rows = hasModel ? slotModelTotalsBySessionModel.all(filter.provider, filter.model, startSlot) : slotModelTotalsBySession.all(startSlot)
          return mergeRows(rows, row => !filter.excludeSessions.has(row.session))
        }
        if (hasModel) {
          return slotModelTotalsByModel.all(filter.provider, filter.model, startSlot).map(mapRow)
        }
        return slotModelTotalsAll.all(startSlot).map(mapRow)
      },
      activeSlotsBefore(endSlot, filter) {
        const hasModel = filter?.provider !== undefined
        const sessions = filter?.sessions !== undefined
          ? (filter.excludeSessions?.size > 0
            ? new Set([...filter.sessions].filter(id => !filter.excludeSessions.has(id)))
            : filter.sessions)
          : undefined
        if (sessions !== undefined) {
          if (sessions.size === 0) return []
          if (sessions.size <= SQL_SESSION_IN_LIMIT) {
            const list = [...sessions]
            const placeholders = list.map(() => '?').join(',')
            const clauses = [`session IN (${placeholders})`, 'slot < ?', '(input + cache_read + cache_write + output) > 0']
            const params = [...list, endSlot]
            if (hasModel) { clauses.push('provider = ?', 'model = ?'); params.push(filter.provider, filter.model) }
            const stmt = db.prepare(`SELECT DISTINCT slot FROM call_slots WHERE ${clauses.join(' AND ')}`)
            return stmt.all(...params).map(row => Number(row.slot))
          }
          const slots = new Set()
          const rows = hasModel ? activeSlotsBeforeSessionModel.all(filter.provider, filter.model, endSlot) : activeSlotsBeforeSession.all(endSlot)
          for (const row of rows) {
            if (sessions.has(row.session)) slots.add(Number(row.slot))
          }
          return [...slots]
        }
        if (filter?.excludeSessions !== undefined) {
          const slots = new Set()
          const rows = hasModel ? activeSlotsBeforeSessionModel.all(filter.provider, filter.model, endSlot) : activeSlotsBeforeSession.all(endSlot)
          for (const row of rows) {
            if (!filter.excludeSessions.has(row.session)) slots.add(Number(row.slot))
          }
          return [...slots]
        }
        if (hasModel) {
          return activeSlotsBeforeModel.all(filter.provider, filter.model, endSlot).map(row => Number(row.slot))
        }
        return activeSlotsBeforeAll.all(endSlot).map(row => Number(row.slot))
      },
      groupsInSlots: (startSlot, endSlot) => groupedInSlots.all(startSlot, endSlot).map(row => ({
        session: row.session,
        provider: row.provider,
        input: Number(row.input) || 0,
        cacheRead: Number(row.cacheRead) || 0,
        cacheWrite: Number(row.cacheWrite) || 0,
        output: Number(row.output) || 0,
        calls: Number(row.calls) || 0,
      })),
      groupsInSlotsByModel(startSlot, endSlot, filter) {
        if (filter?.excludeSessions?.size > 0) {
          const byKey = new Map()
          for (const row of groupedInSlotsBySessionModel.all(startSlot, endSlot)) {
            if (filter.excludeSessions.has(row.session)) continue
            const slot = Number(row.slot)
            const key = `${row.provider}\n${row.model}\n${slot}`
            const acc = byKey.get(key) ?? { provider: row.provider, model: row.model, slot, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
            acc.input += Number(row.input) || 0
            acc.cacheRead += Number(row.cacheRead) || 0
            acc.cacheWrite += Number(row.cacheWrite) || 0
            acc.output += Number(row.output) || 0
            acc.calls += Number(row.calls) || 0
            byKey.set(key, acc)
          }
          return [...byKey.values()]
        }
        return groupedInSlotsByModel.all(startSlot, endSlot).map(row => ({
          provider: row.provider,
          model: row.model,
          slot: Number(row.slot),
          input: Number(row.input) || 0,
          cacheRead: Number(row.cacheRead) || 0,
          cacheWrite: Number(row.cacheWrite) || 0,
          output: Number(row.output) || 0,
          calls: Number(row.calls) || 0,
        }))
      },
      groupsForSessions(sessions) {
        const list = [...(sessions instanceof Set ? sessions : new Set(sessions))].filter(id => typeof id === 'string' && id !== '')
        if (list.length === 0) return []
        const mapRow = row => ({
          provider: row.provider,
          model: row.model,
          input: Number(row.input) || 0,
          cacheRead: Number(row.cacheRead) || 0,
          cacheWrite: Number(row.cacheWrite) || 0,
          output: Number(row.output) || 0,
          calls: Number(row.calls) || 0,
        })
        if (list.length === 1) return groupedForSession.all(list[0]).map(mapRow)
        if (list.length <= 500) {
          const placeholders = list.map(() => '?').join(', ')
          return db.prepare(`SELECT provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE session IN (${placeholders}) GROUP BY provider, model`).all(...list).map(mapRow)
        }
        const byKey = new Map()
        for (let i = 0; i < list.length; i += 500) {
          const chunk = list.slice(i, i + 500)
          const placeholders = chunk.map(() => '?').join(', ')
          for (const row of db.prepare(`SELECT provider, model, SUM(input) AS input, SUM(cache_read) AS cacheRead, SUM(cache_write) AS cacheWrite, SUM(output) AS output, SUM(calls) AS calls FROM call_slots WHERE session IN (${placeholders}) GROUP BY provider, model`).all(...chunk)) {
            const key = `${row.provider}\n${row.model}`
            const acc = byKey.get(key) ?? { provider: row.provider, model: row.model, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, calls: 0 }
            acc.input += Number(row.input) || 0
            acc.cacheRead += Number(row.cacheRead) || 0
            acc.cacheWrite += Number(row.cacheWrite) || 0
            acc.output += Number(row.output) || 0
            acc.calls += Number(row.calls) || 0
            byKey.set(key, acc)
          }
        }
        return [...byKey.values()]
      },
      checkpoint: opts => checkpointWal(db, { walPath, ...opts }),
      close: () => {
        checkpointWal(db, { closing: true })
        db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}

// Every hour bucket in one time zone, as `YYYY-MM-DD HH`.
export function hourKeys(timeZone) {
  let format
  try {
    format = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  } catch {
    format = new Intl.DateTimeFormat('en-CA', { year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' })
  }
  const cache = new Map()
  return (time) => {
    const slot = Math.floor(time / SLOT_MS)
    let key = cache.get(slot)
    if (key === undefined) {
      const part = Object.fromEntries(format.formatToParts(new Date(slot * SLOT_MS)).map(({ type, value }) => [type, value]))
      key = `${part.year}-${part.month}-${part.day} ${part.hour}`
      cache.set(slot, key)
    }
    return key
  }
}

const yieldToEventLoop = () => new Promise((resolve) => {
  if (typeof setImmediate === 'function') setImmediate(resolve)
  else setTimeout(resolve, 0)
})

const isNotFoundError = error => error?.code === 'session/not-found'
  || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
  || error?.name === 'SessionPersistenceNotFoundError'

const isCorruptError = error => error?.code === 'SESSION_QUERY_CORRUPT_SESSION'
  || error?.name === 'SessionPersistenceCorruptionError'
  || (error?.code === 'subagent/catalog-diagnostic' && error?.details?.reason === 'corrupt')

async function eachLimited(items, limit, work, sliceMs = SCAN_SLICE_MS) {
  let next = 0
  let sliceStart = performance.now()
  const lane = async () => {
    for (;;) {
      if (next >= items.length) return
      if (performance.now() - sliceStart >= sliceMs) {
        await yieldToEventLoop()
        sliceStart = performance.now()
      }
      if (next >= items.length) return
      const item = items[next]
      next += 1
      await work(item)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, lane))
}

export function install(rt) {
  const { ctx, home, state } = rt
  const path = join(home, 'usage.sqlite')

  let ledger
  let opening
  let disposed = false
  let scanAbort
  const inFlightSessionSyncs = new Map()
  // Metered calls that finish before the ledger opens.
  const early = []
  const TURN_SYNC_DELAY_MS = 250
  const turnSyncDelayMs = rt.config?.usageTurnSyncDelayMs ?? TURN_SYNC_DELAY_MS
  const turnSyncTimers = new Map()
  const turnSyncing = new Set()
  const turnSyncPending = new Map()
  const deferredTurnSyncs = new Map()
  let turnSyncAbort = new AbortController()
  // Active metered streams that already observed a usage chunk before finalizing.
  const activeMeters = new Set()
  function openLedger() {
    if (disposed) return Promise.resolve(memoryLedger())
    if (ledger !== undefined) return Promise.resolve(ledger)
    const job = opening ??= (async () => {
      let DatabaseSync
      try {
        ({ DatabaseSync } = await import('node:sqlite'))
        if (disposed) return memoryLedger()
        await mkdir(home, { recursive: true })
        if (disposed) return memoryLedger()
      } catch (error) {
        rt.warn('ds-bot: usage is kept in memory only: %s', error)
        return memoryLedger()
      }
      // Only proven damage warrants a rebuild: Desktop and Web share this file,
      // and a busy lock must never read as corruption, or the other writer's
      // ledger would be deleted under it.
      const damaged = error => /malformed|not a database|corrupt/i.test(String(error?.message ?? error))
      for (const fresh of [false, true]) {
        if (disposed) return memoryLedger()
        try {
          if (fresh) {
            await unlink(path).catch(() => {})
            if (disposed) return memoryLedger()
          }
          return sqliteLedger(DatabaseSync, path)
        } catch (error) {
          if (fresh || !damaged(error)) {
            rt.warn('ds-bot: usage is kept in memory only: %s', error)
            return memoryLedger()
          }
        }
      }
      return memoryLedger()
    })().then((opened) => {
      // The plugin may have been disposed while the file opened.
      if (disposed || opening !== job) {
        opened.close()
        return memoryLedger()
      }
      for (const row of early.splice(0)) opened.add(row)
      if (rt.readOnly?.() === undefined && formerRoomSessions.size > 0) {
        for (const [roomId, ids] of formerRoomSessions) {
          try { opened.saveRoomSessions?.(roomId, [...ids]) } catch { /* non-blocking */ }
        }
      }
      return ledger = opened
    })
    return job
  }
  const TRACKED_SESSION_IDS_MAX = 512
  const sendOwner = Symbol('ds-bot:usage-sends')
  const prefixTracker = rt.prefixTracker ?? defaultPrefixTracker
  const idleUnloadedSessions = new Set()
  const deletedSessions = new Set()
  const formerRoomSessions = new Map()
  const trackBounded = (set, id) => {
    if (set.has(id)) return
    if (set.size >= TRACKED_SESSION_IDS_MAX) {
      const oldest = set.values().next().value
      if (oldest !== undefined) set.delete(oldest)
    }
    set.add(id)
  }

  ctx.effect(() => {
    const timer = setInterval(() => {
      if (!disposed && scanning === undefined && ledger !== undefined) ledger.checkpoint?.({ truncate: true })
    }, WAL_CHECKPOINT_INTERVAL_MS)
    timer.unref?.()
    return () => {
      clearInterval(timer)
      // Persist any usage already observed by active metered streams before closing the DB.
      if (ledger !== undefined) {
        for (const meter of activeMeters) meter.flush(ledger)
      }
      activeMeters.clear()
      disposed = true
      for (const timer of turnSyncTimers.values()) clearTimeout(timer)
      turnSyncTimers.clear()
      for (const timer of usageUpdatedTimers.values()) clearTimeout(timer)
      usageUpdatedTimers.clear()
      turnSyncing.clear()
      turnSyncPending.clear()
      deferredTurnSyncs.clear()
      turnSyncAbort.abort()
      scanAbort?.abort()
      scanAbort = undefined
      for (const entry of inFlightSessionSyncs.values()) entry.abort.abort()
      inFlightSessionSyncs.clear()
      const pending = opening
      opening = undefined
      ledger?.close()
      ledger = undefined
      early.length = 0
      listed = []
      listPublishSeq = 0
      ownershipCache = undefined
      journaled.clear()
      unreadable.clear()
      corruptRevisions.clear()
      sessionCommitGen.clear()
      prefixTracker.clearPendingSentRequestsByOwner(sendOwner)
      idleUnloadedSessions.clear()
      deletedSessions.clear()
      formerRoomSessions.clear()
      offRoomMemberDropped?.()
      return pending?.then(() => {
        ledger?.close()
        ledger = undefined
      }, () => {})
    }
  }, 'ds-bot: usage ledger')

  const JOURNALED_MAX = 5_000
  const UNREADABLE_MAX = 2_000
  let listed = []
  let listedVersion = 0
  let listPublishSeq = 0
  let scanning
  let scannedAt = 0
  let ownershipCache

  // Publish parentSessionId mappings from a completed session listing.
  // When no other listing published while this one was in flight, replace `listed`
  // cleanly so deleted sessions are pruned. When another listing published concurrently,
  // merge any newly observed parent mappings instead of dropping or clobbering either
  // snapshot, because direct listings read `liveSessions.list()` after `persistence.list()`
  // and an earlier-started listing can finish with fresher live subagent mappings.
  const publishListed = (items, startPublishSeq) => {
    const incoming = []
    const seenIncoming = new Set()
    for (const item of items) {
      if (!item?.sessionId || !item?.parentSessionId || seenIncoming.has(item.sessionId)) continue
      if (item.agentAvailable === true) deletedSessions.delete(item.sessionId)
      else if (deletedSessions.has(item.sessionId)) continue
      seenIncoming.add(item.sessionId)
      incoming.push({ sessionId: item.sessionId, parentSessionId: item.parentSessionId })
    }
    if (startPublishSeq === listPublishSeq) {
      listed = incoming
      listPublishSeq += 1
      listedVersion += 1
      ownershipCache = undefined
      return true
    }
    const existingIds = new Set(listed.map(item => item.sessionId))
    const additions = incoming.filter(item => !existingIds.has(item.sessionId))
    if (additions.length === 0) return false
    listed = [...listed, ...additions]
    listPublishSeq += 1
    listedVersion += 1
    ownershipCache = undefined
    return true
  }

  const currentOwnershipRev = () => rt.ownershipRevision?.() ?? (state.revision ?? 0)

  // Who each Session's calls belong to, from the team as it is now, along with the
  // parent map for listed child Sessions and the set of Sessions speaking in group
  // chats. Cached against the ownership revision and `listedVersion` so routine
  // non-ownership workspace saves do not rebuild these maps.
  function ownershipSnapshot() {
    const rev = currentOwnershipRev()
    if (ownershipCache !== undefined && ownershipCache.rev === rev && ownershipCache.listedVersion === listedVersion) {
      return ownershipCache
    }
    const owners = new Map()
    const groupSessions = new Set()
    const botOwner = bot => ({ owner: bot.id, name: bot.name })
    for (const bot of Object.values(state.bots)) {
      // Every part of the Bot's own chat: the foreground chain, and the parts opened
      // while it was busy with their own earlier parts. A Session missing here would
      // make its calls look like DSH's own, so the Bot would seem not to have spent them.
      for (const sessionId of [bot.id, rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId), ...openSessions(bot)]) owners.set(sessionId, botOwner(bot))
    }
    for (const room of Object.values(state.rooms)) {
      for (const sessionId of [rt.sessionOfRoom(room), ...(room.parts ?? []).map(segment => segment.sessionId)].filter(Boolean)) owners.set(sessionId, { owner: `room:${room.id}`, name: room.name })
      const memberOwner = botId => ({ owner: botId, name: rt.botOf(botId)?.name ?? '' })
      for (const [botId, sessionId] of Object.entries(room.sessions ?? {})) {
        owners.set(sessionId, memberOwner(botId))
        groupSessions.add(sessionId)
      }
      for (const [botId, segments] of Object.entries(room.segments ?? {})) {
        for (const segment of segments) {
          owners.set(segment.sessionId, memberOwner(botId))
          groupSessions.add(segment.sessionId)
        }
      }
    }
    // The DSH Agent is part of the team: its Sessions count beside the Bots, not
    // with the other sessions.
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sessionId of agent.sessions ?? []) owners.set(sessionId, { owner: `agent:${agent.id}`, name: agent.name })
    }
    const parents = new Map()
    for (const item of listed ?? []) {
      if (item?.parentSessionId) parents.set(item.sessionId, item.parentSessionId)
    }
    for (const sessionId of parents.keys()) {
      let root = sessionId
      for (let depth = 0; parents.has(root) && depth < 32; depth += 1) root = parents.get(root)
      if (owners.has(sessionId)) continue
      const found = owners.get(root)
      if (found !== undefined) owners.set(sessionId, found)
    }
    ownershipCache = { rev, listedVersion, owners, parents, groupSessions }
    return ownershipCache
  }

  // Resolves deleted-parent inheritance from stored SQLite owners on top of the
  // cached live owner snapshot without mutating the cached base map.
  function liveOwnersWithStored(snapshot, stored) {
    if (snapshot.parents.size === 0 || stored === undefined || stored.size === 0) return snapshot.owners
    let merged
    for (const sessionId of snapshot.parents.keys()) {
      if (snapshot.owners.has(sessionId)) continue
      let root = sessionId
      for (let depth = 0; snapshot.parents.has(root) && depth < 32; depth += 1) root = snapshot.parents.get(root)
      const found = stored.get(root)
      if (found === undefined) continue
      merged ??= new Map(snapshot.owners)
      merged.set(sessionId, found)
    }
    return merged ?? snapshot.owners
  }

  // DSH reads a subagent Session only through its parent's address; the parent
  // need not exist any more. One with no parent on record cannot be read.
  const addressOf = item => (item.origin !== 'subagent'
    ? { kind: 'session', sessionId: item.sessionId }
    : item.parentSessionId === undefined
      ? undefined
      : { kind: 'subagent', parentSessionId: item.parentSessionId, childSessionId: item.sessionId, mode: 'unknown' })
  // Sessions that already failed to read, so each one warns once, not every scan.
  const unreadable = new Set()
  const rememberUnreadable = (sessionId) => {
    if (unreadable.has(sessionId)) unreadable.delete(sessionId)
    else if (unreadable.size >= UNREADABLE_MAX) unreadable.delete(unreadable.keys().next().value)
    unreadable.add(sessionId)
  }
  // Cold sessions that failed with corruption at a specific disk revision; skipped until the file changes.
  const corruptRevisions = new Map()
  const rememberCorruptRevision = (sessionId, revision) => {
    if (typeof revision !== 'string' || revision === '') return
    if (corruptRevisions.has(sessionId)) corruptRevisions.delete(sessionId)
    else if (corruptRevisions.size >= UNREADABLE_MAX) corruptRevisions.delete(corruptRevisions.keys().next().value)
    corruptRevisions.set(sessionId, revision)
  }
  // Monotonic per-session commit version so concurrent `syncConversationSessions`,
  // `scheduleTurnSync`, and background full `scan()` batches never roll back a newer
  // session commit with a stale snapshot or mark.
  const sessionCommitGen = new Map()
  let totalCommitGen = 0
  const sessionGenOf = sessionId => sessionCommitGen.get(sessionId) ?? 0
  const bumpSessionGen = (sessionId) => {
    totalCommitGen += 1
    const next = (sessionCommitGen.get(sessionId) ?? 0) + 1
    sessionCommitGen.set(sessionId, next)
    return next
  }

  const optionalService = name => serviceOf(ctx, name)
  const scanParallel = Math.max(1, Number.isSafeInteger(rt.config?.usageScanParallel) && rt.config.usageScanParallel > 0 ? rt.config.usageScanParallel : DEFAULT_SCAN_PARALLEL)
  const scanTimeoutMs = Number.isSafeInteger(rt.config?.usageScanTimeoutMs) && rt.config.usageScanTimeoutMs > 0 ? rt.config.usageScanTimeoutMs : SCAN_TIMEOUT_MS
  const scanSliceMs = Number.isSafeInteger(rt.config?.usageScanSliceMs) && rt.config.usageScanSliceMs > 0 ? rt.config.usageScanSliceMs : SCAN_SLICE_MS
  const viewWaitMs = Number.isSafeInteger(rt.config?.usageViewWaitMs) && rt.config.usageViewWaitMs >= 0 ? rt.config.usageViewWaitMs : VIEW_WAIT_MS
  const rescanAfterMs = Number.isSafeInteger(rt.config?.usageRescanAfterMs) && rt.config.usageRescanAfterMs >= 0 ? rt.config.usageRescanAfterMs : RESCAN_AFTER_MS

  function commitFolded(book, sessionId, events, from, through, mark, seal, fullReset, enqueue) {
    const fold = foldCalls(events, fullReset ? {} : mark?.fold)
    const entry = {
      session: sessionId,
      rows: fold.rows.map(row => ({ ...row, key: `${sessionId}#${row.key}`, session: sessionId, kind: 'turn' })),
      reset: fullReset || fold.reset,
      mark: { through, fold: fold.state, ...sealFields(seal) },
    }
    if (enqueue) enqueue(entry)
    else book.commit(sessionId, entry)
  }

  function sliceFromEvents(allEvents, from) {
    if (from < 0) return { events: allEvents, fullReset: false }
    const direct = allEvents[from + 1]
    if (direct?.seq === from + 1) return { events: allEvents.slice(from + 1), fullReset: false }
    const tail = allEvents.filter(event => event.seq > from)
    if (tail.length === 0 || tail[0].seq === from + 1) return { events: tail, fullReset: false }
    // Sequence space shifted (e.g. rewritten log); re-fold from seq 0 cleanly.
    return { events: allEvents, fullReset: true }
  }

  async function scanSession(book, address, asOfSeq, seal, signal, cachedMark, enqueue) {
    if (disposed || book !== ledger) return
    const sessionId = address.kind === 'session' ? address.sessionId : address.childSessionId
    const mark = cachedMark !== undefined ? cachedMark : book.mark(sessionId)
    const stateHit = cacheState(mark, asOfSeq, seal)
    const write = (entry) => {
      if (enqueue) enqueue({ session: sessionId, ...entry })
      else book.commit(sessionId, entry)
    }
    if (stateHit === 'hit') return
    if (stateHit === 'backfill') {
      write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      return
    }
    const from = mark?.through ?? -1
    // When a live sequenced cursor already confirms no new events arrived, update the seal in place without reading.
    if (Number.isSafeInteger(asOfSeq) && asOfSeq === from) {
      if (mark !== undefined && sealChanged(mark, seal)) {
        write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      }
      return
    }

    const sessionQuery = optionalService('sessionQuery')
    if (typeof sessionQuery?.observeSession === 'function') {
      const readSignal = AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)])
      const obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal: readSignal })
      try {
        if (disposed || book !== ledger || signal?.aborted) return
        // Read `cursor` before `events` so live observations never copy their event array on a no-op check.
        const hasCursor = Number.isSafeInteger(obs?.cursor)
        const readEvents = () => {
          const raw = obs?.events
          return Array.isArray(raw) ? raw : []
        }
        const through = hasCursor ? obs.cursor : (readEvents().at(-1)?.seq ?? -1)
        const obsRevision = typeof obs?.revision === 'string' && obs.revision !== '' ? obs.revision : null
        // Never seal a session that became live mid-read; for cold reads, pin the exact snapshot revision.
        const effectiveSeal = obs?.source === 'live'
          ? undefined
          : seal !== undefined
            ? { ...seal, revision: obsRevision ?? seal.revision }
            : obsRevision !== null
              ? { listed: null, revision: obsRevision }
              : undefined
        if (through < 0) {
          if (mark !== undefined && mark.through >= 0) {
            write({ rows: [], reset: true, mark: { through: -1, fold: {}, ...sealFields(effectiveSeal) } })
          } else if (effectiveSeal !== undefined && (mark === undefined || sealChanged(mark, effectiveSeal))) {
            write({ rows: [], reset: false, mark: { through: -1, fold: mark?.fold ?? {}, ...sealFields(effectiveSeal) } })
          }
          return
        }
        const revisionChanged = mark !== undefined
          && mark.revision !== null
          && effectiveSeal?.revision !== null
          && effectiveSeal?.revision !== undefined
          && mark.revision !== effectiveSeal.revision
        if (through === from && !revisionChanged) {
          if (mark === undefined || sealChanged(mark, effectiveSeal)) {
            write({ rows: [], reset: false, mark: { through, fold: mark?.fold ?? {}, ...sealFields(effectiveSeal) } })
          }
          return
        }
        const allEvents = readEvents()
        if (through < from || revisionChanged) {
          commitFolded(book, sessionId, allEvents, from, through, mark, effectiveSeal, true, enqueue)
          return
        }
        const { events, fullReset } = sliceFromEvents(allEvents, from)
        commitFolded(book, sessionId, events, from, through, mark, effectiveSeal, fullReset, enqueue)
        return
      } finally {
        obs?.[Symbol.dispose]?.()
      }
    }

    // Fallback path when `sessionQuery.observeSession` is unavailable (e.g. remote hosts or controller-only mocks).
    let through = asOfSeq
    if (through === undefined) {
      const projections = await ctx.sessionController.projections({ sessionId }, signal)
      if (disposed || book !== ledger || signal?.aborted) return
      if (projections === null || projections === undefined) {
        if (mark !== undefined) book.deleteMark(sessionId)
        return
      }
      through = projections.asOfSeq
    }
    if (!Number.isSafeInteger(through)) return
    if (through < 0) {
      if (mark !== undefined && mark.through >= 0) {
        write({ rows: [], reset: true, mark: { through: -1, fold: {}, ...sealFields(seal) } })
      } else if (seal !== undefined && (mark === undefined || sealChanged(mark, seal))) {
        write({ rows: [], reset: false, mark: { through: -1, fold: mark?.fold ?? {}, ...sealFields(seal) } })
      }
      return
    }
    if (through === from) {
      // Nothing new to read: a warm Session's seal is cleared, and a cold one is sealed again at its watermark/revision.
      if (mark !== undefined && sealChanged(mark, seal)) {
        write({ rows: [], reset: false, mark: { ...mark, ...sealFields(seal) } })
      }
      return
    }
    const isTruncated = through < from
    const stopSeq = isTruncated ? -1 : from
    const events = []
    let beforeSeq
    for (let reached = false; !reached;) {
      if (disposed || book !== ledger) return
      const page = await readSessionEventsPage(ctx.sessionController, {
        address,
        throughSeq: through,
        ...(beforeSeq === undefined ? {} : { beforeSeq }),
        maxMessages: PAGE_MESSAGES,
      }, AbortSignal.any([signal, AbortSignal.timeout(PAGE_TIMEOUT_MS)]))
      if (disposed || book !== ledger) return
      const got = page.records.map(record => record.event)
      for (let index = got.length - 1; index >= 0; index -= 1) {
        if (got[index].seq <= stopSeq) {
          reached = true
          break
        }
        events.push(got[index])
      }
      if (!page.hasMore || got.length === 0) break
      beforeSeq = got[0].seq
    }
    if (disposed || book !== ledger || signal?.aborted) return
    events.reverse()
    if (events.length > 0 && events[0].seq !== stopSeq + 1) throw new Error(`the history of ${sessionId} came back with a gap`)
    commitFolded(book, sessionId, events, from, through, mark, seal, isTruncated, enqueue)
  }

  // Catches every known Session up to its log. Unchanged cold Sessions are skipped in O(1)
  // via persisted file revisions (from sessionPersistence) or cached projection watermarks,
  // and scans yield cooperatively so startup and interactive RPCs are never blocked.
  function scan() {
    if (disposed) return Promise.resolve()
    if (scanning !== undefined) return scanning
    if (Date.now() - scannedAt < rescanAfterMs) return Promise.resolve()
    turnSyncAbort.abort()
    turnSyncAbort = new AbortController()
    const abort = new AbortController()
    scanAbort = abort
    const job = (async () => {
      const book = await openLedger()
      if (disposed || book !== ledger) return
      await rt.load()
      if (disposed || book !== ledger) return
      const signal = AbortSignal.any([AbortSignal.timeout(scanTimeoutMs), abort.signal])
      const persistence = optionalService('sessionPersistence')
      const liveSessions = optionalService('sessions')
      const projectionCache = optionalService('sessionProjectionCache')
      const projectionRegistry = optionalService('sessionProjections')
      let startPublishSeq = listPublishSeq
      let items = []
      let listSucceeded = false
      let persistedSnapshots = []
      let persistenceSucceeded = false
      const canListDirectly = typeof persistence?.list === 'function' && typeof liveSessions?.list === 'function'
      if (canListDirectly) {
        try {
          const snaps = await persistence.list({ signal })
          persistedSnapshots = Array.isArray(snaps) ? snaps : []
          persistenceSucceeded = true
          let summaryKeys
          try {
            summaryKeys = typeof projectionRegistry?.summaryKeys === 'function' ? projectionRegistry.summaryKeys() : undefined
          } catch { /* optional projection metadata */ }
          const byId = new Map()
          for (const snap of persistedSnapshots) {
            const header = snap?.header
            const id = header?.id
            if (typeof id !== 'string' || id === '') continue
            let cached
            if (typeof projectionRegistry?.getProjectionsFromCache === 'function') {
              try { cached = projectionRegistry.getProjectionsFromCache(header, summaryKeys) } catch { /* ignore unready cache */ }
            } else if (typeof projectionCache?.cachedSnapshot === 'function') {
              try { cached = projectionCache.cachedSnapshot(header, summaryKeys) } catch { /* ignore unready cache */ }
            }
            const metadata = cached?.values?.sessionListMetadata
            const hasCached = cached !== undefined && Number.isSafeInteger(cached.asOfSeq) && Object.keys(cached.values ?? {}).length > 0
            byId.set(id, {
              sessionId: id,
              updatedAt: Math.max(header.createdAt ?? 0, metadata?.lastPromptAt ?? 0),
              agentAvailable: false,
              running: false,
              blank: metadata?.blank ?? false,
              ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
              ...(header.origin === undefined ? {} : { origin: header.origin }),
              ...(hasCached ? { projections: { kind: 'cached', asOfSeq: cached.asOfSeq, values: cached.values } } : {}),
            })
          }
          for (const session of liveSessions.list() ?? []) {
            const id = session?.id
            if (typeof id !== 'string' || id === '') continue
            const header = session.header
            const asOfSeq = Number.isSafeInteger(session.seq) ? session.seq - 1 : undefined
            const prev = byId.get(id)
            byId.set(id, {
              sessionId: id,
              updatedAt: Math.max(header?.createdAt ?? 0, prev?.updatedAt ?? 0),
              agentAvailable: true,
              running: false,
              blank: false,
              ...(header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
              ...(header?.origin === undefined ? {} : { origin: header.origin }),
              ...(asOfSeq !== undefined ? { projections: { kind: 'sequenced', asOfSeq, values: {} } } : {}),
            })
          }
          items = [...byId.values()]
          listSucceeded = true
        } catch (error) {
          if (disposed || abort.signal.aborted) return
          if (typeof ctx.sessionController?.list === 'function') {
            try {
              startPublishSeq = listPublishSeq
              const result = await ctx.sessionController.list({}, signal)
              items = result?.items ?? []
              listSucceeded = true
            } catch (listError) {
              if (disposed || abort.signal.aborted) return
              rt.warn('ds-bot: usage could not list the Sessions: %s', listError)
            }
          } else {
            rt.warn('ds-bot: usage could not list the Sessions: %s', error)
          }
        }
      } else {
        const listTask = typeof ctx.sessionController?.list === 'function'
          ? ctx.sessionController.list({}, signal).then((result) => {
              items = result?.items ?? []
              listSucceeded = true
            }, (error) => {
              if (disposed || abort.signal.aborted) return
              rt.warn('ds-bot: usage could not list the Sessions: %s', error)
            })
          : Promise.resolve()
        const persistenceTask = typeof persistence?.list === 'function'
          ? persistence.list({ signal }).then((snaps) => {
              persistedSnapshots = Array.isArray(snaps) ? snaps : []
              persistenceSucceeded = true
            }, () => {
              // Optional fast-path: fall back to controller projections if persistence listing fails.
            })
          : Promise.resolve()
        await Promise.all([listTask, persistenceTask])
      }
      if (disposed || book !== ledger) return
      if (listSucceeded) publishListed(items, startPublishSeq)
      const persistedRevisions = new Map()
      const persistedIds = new Set()
      for (const snap of persistedSnapshots) {
        const id = snap?.header?.id
        if (typeof id !== 'string' || id === '') continue
        persistedIds.add(id)
        if (typeof snap.revision === 'string' && snap.revision !== '') persistedRevisions.set(id, snap.revision)
      }
      const stored = book.owners()
      const snapshot = ownershipSnapshot()
      const owners = liveOwnersWithStored(snapshot, stored)
      for (const [sessionId, owner] of owners) {
        const before = stored.get(sessionId)
        if (owner.name !== '' && (before?.owner !== owner.owner || before?.name !== owner.name)) book.setOwner(sessionId, owner)
      }
      // Group membership vanishes with the room, but a call that happened in a
      // group chat must stay one, so the kind is remembered like the owner is.
      const storedKinds = book.kinds()
      for (const sessionId of snapshot.groupSessions) if (storedKinds.get(sessionId) !== 'group') book.setKind(sessionId, 'group')
      const ended = new Set()
      const longAgo = Date.now() - SEAL_AFTER_MS
      for (const bot of Object.values(state.bots)) for (const segment of bot.segments ?? []) if (segment.endedAt < longAgo && rt.isRetiring?.(segment.sessionId) !== true) ended.add(segment.sessionId)
      for (const room of Object.values(state.rooms)) {
        for (const segments of Object.values(room.segments ?? {})) for (const segment of segments) if (segment.endedAt < longAgo) ended.add(segment.sessionId)
      }
      const isLive = (item, sessionId) => item?.agentAvailable === true
        || item?.running === true
        || liveSessions?.get?.(sessionId) !== undefined
      // A listing row's projections are hints, not cursors. Only a 'sequenced'
      // block shares the Session log's sequence space; a 'cached' block carries
      // the persisted cache's own watermark, so it must not cut a page. The
      // Session's exact cursor is read below when no hint is usable.
      const listedCursor = item => (item?.projections?.kind === 'sequenced' && Number.isSafeInteger(item.projections.asOfSeq) ? item.projections.asOfSeq : undefined)
      const coldWatermark = (item, sessionId) => (!isLive(item, sessionId)
        && item?.projections?.kind === 'cached'
        && Number.isSafeInteger(item.projections.asOfSeq)
        ? item.projections.asOfSeq
        : null)
      const sealOf = (sessionId, item) => {
        if (isLive(item, sessionId)) return undefined
        const revision = persistedRevisions.get(sessionId) ?? null
        if (ended.has(sessionId)) return { ended: true, listed: null, revision }
        const listedSeq = item ? coldWatermark(item, sessionId) : null
        return revision !== null || listedSeq !== null ? { listed: listedSeq, revision } : undefined
      }

      const itemById = new Map()
      const targetOrder = []
      const targetSet = new Set()
      const sortedItems = [...items].sort((left, right) => (right?.updatedAt ?? 0) - (left?.updatedAt ?? 0))
      const liveTargets = []
      const coldTargets = []
      for (const item of sortedItems) {
        if (!item?.sessionId || item.blank === true) continue
        itemById.set(item.sessionId, item)
        if (targetSet.has(item.sessionId)) continue
        targetSet.add(item.sessionId)
        if (isLive(item, item.sessionId)) liveTargets.push(item.sessionId)
        else coldTargets.push(item.sessionId)
      }
      targetOrder.push(...liveTargets, ...coldTargets)
      for (const sessionId of owners.keys()) {
        if (targetSet.has(sessionId)) continue
        targetSet.add(sessionId)
        targetOrder.push(sessionId)
      }

      const existingMarks = book.marks()
      const marksSnapshotGen = totalCommitGen
      if (!signal.aborted && listSucceeded && (typeof persistence?.list !== 'function' || persistenceSucceeded)) {
        const staleMarks = []
        for (const sessionId of existingMarks.keys()) {
          if (targetSet.has(sessionId)) continue
          if (persistenceSucceeded && persistedIds.has(sessionId)) continue
          if (liveSessions?.get?.(sessionId) !== undefined) continue
          staleMarks.push(sessionId)
          unreadable.delete(sessionId)
          corruptRevisions.delete(sessionId)
        }
        if (staleMarks.length > 0) book.pruneMarks(staleMarks)
      }

      const pending = []
      const backfill = []
      let sliceStart = performance.now()
      for (const sessionId of targetOrder) {
        if (disposed || book !== ledger || signal.aborted) break
        if (performance.now() - sliceStart >= scanSliceMs) {
          await yieldToEventLoop()
          sliceStart = performance.now()
          if (disposed || book !== ledger || signal.aborted) break
        }
        const item = itemById.get(sessionId)
        const address = item !== undefined ? addressOf(item) : { kind: 'session', sessionId }
        if (address === undefined) continue
        const asOfSeq = listedCursor(item)
        const seal = sealOf(sessionId, item)
        const gen = sessionGenOf(sessionId)
        const mark = totalCommitGen === marksSnapshotGen ? existingMarks.get(sessionId) : book.mark(sessionId)
        const stateHit = cacheState(mark, asOfSeq, seal)
        if (stateHit === 'hit') continue
        if (stateHit === 'backfill') {
          backfill.push([sessionId, { ...mark, ...sealFields(seal) }, gen])
          continue
        }
        if (seal?.revision !== null && seal?.revision !== undefined && corruptRevisions.get(sessionId) === seal.revision) {
          continue
        }
        pending.push({ sessionId, address, asOfSeq, seal, mark, gen })
      }
      if (disposed || book !== ledger) return
      if (backfill.length > 0) {
        const freshBackfill = backfill
          .filter(([sessionId, , gen]) => sessionGenOf(sessionId) === gen)
          .map(([sessionId, mark]) => [sessionId, mark])
        if (freshBackfill.length > 0) {
          book.backfillMarks(freshBackfill)
          for (const [sessionId] of freshBackfill) bumpSessionGen(sessionId)
        }
      }

      let cut = 0
      const failed = []
      const pendingCommits = []
      let lastFlushAt = performance.now()
      const flushCommits = () => {
        if (disposed || book !== ledger || pendingCommits.length === 0) return
        const raw = pendingCommits.splice(0)
        const batch = []
        const seen = new Set()
        for (const entry of raw) {
          if (seen.has(entry.session)) continue
          if (sessionGenOf(entry.session) !== entry.expectedGen) continue
          seen.add(entry.session)
          batch.push(entry)
        }
        if (batch.length > 0) {
          book.commitBatch(batch)
          for (const entry of batch) bumpSessionGen(entry.session)
          if (batch.some(entry => entry.rows?.length > 0)) scheduleBudgetEvaluation()
        }
        lastFlushAt = performance.now()
      }
      const enqueueCommit = (entry) => {
        pendingCommits.push(entry)
      }
      const maybeFlushCommits = () => {
        if (pendingCommits.length >= COMMIT_BATCH_SIZE || performance.now() - lastFlushAt >= COMMIT_BATCH_MS) {
          flushCommits()
        }
      }
      try {
        await eachLimited(pending, scanParallel, async ({ sessionId, address, asOfSeq, seal, mark, gen }) => {
          if (disposed || book !== ledger) return
          if (sessionGenOf(sessionId) !== gen) return
          if (signal.aborted) {
            cut += 1
            return
          }
          try {
            await scanSession(book, address, asOfSeq, seal, signal, mark, (entry) => {
              enqueueCommit({ ...entry, expectedGen: gen })
            })
            if (disposed || book !== ledger) return
            unreadable.delete(sessionId)
            corruptRevisions.delete(sessionId)
          } catch (error) {
            if (disposed || book !== ledger) return
            // The scan timeout cancels the reads still open. Those Sessions are not broken,
            // so they are counted with the ones it never reached, not remembered as unreadable.
            if (signal.aborted) {
              cut += 1
              return
            }
            if (isNotFoundError(error)) {
              if (sessionGenOf(sessionId) === gen) {
                book.deleteMark(sessionId)
                bumpSessionGen(sessionId)
              }
              unreadable.delete(sessionId)
              corruptRevisions.delete(sessionId)
              return
            }
            if (address.kind === 'subagent' && error?.code === 'subagent/catalog-diagnostic' && error.details?.reason === 'unsupported') return
            if (isCorruptError(error) && seal?.revision) rememberCorruptRevision(sessionId, seal.revision)
            if (unreadable.has(sessionId)) return
            rememberUnreadable(sessionId)
            failed.push([sessionId, error])
            return
          }
          maybeFlushCommits()
        }, scanSliceMs)
      } finally {
        flushCommits()
      }
      if (disposed || book !== ledger) return
      // One line for the whole scan, not one per Session it could not read.
      const missed = failed.length + cut
      if (missed > 0) {
        rt.warn('ds-bot: usage could not read %d Session%s%s%s', missed, missed === 1 ? '' : 's',
          cut > 0 ? ' before the scan ran out of time' : '',
          failed.length > 0 ? `: ${failed.map(([sessionId]) => sessionId).join(', ')} (first error: ${failed[0][1]})` : '')
      }
      book.checkpoint?.({ truncate: true })
    })().finally(() => {
      if (!disposed) scannedAt = Date.now()
      if (scanAbort === abort) scanAbort = undefined
      scanning = undefined
      if (!disposed && rt.readOnly?.() === undefined && deferredTurnSyncs.size > 0) {
        const deferred = [...deferredTurnSyncs.entries()]
        deferredTurnSyncs.clear()
        for (const [sessionId, address] of deferred) {
          scheduleTurnSync(sessionId, address)
        }
      }
    })
    scanning = job
    return job
  }

  // Tokens per hour, owner, model, and use, for the browser to sum by day, week, or month.
  async function usageView({ timeZone, sinceMs, untilMs, ownerKey, focusKey, includeMeta, excludeAgents = false } = {}) {
    if (!disposed) {
      const job = scan().catch(error => rt.warn('ds-bot: usage scan failed: %s', error))
      let timer
      await Promise.race([job, new Promise((resolve) => { timer = setTimeout(resolve, viewWaitMs) })])
      clearTimeout(timer)
    }
    const opened = disposed ? memoryLedger() : await openLedger()
    const book = (disposed || opened !== ledger) ? memoryLedger() : opened
    const stored = book.owners()
    const snapshot = ownershipSnapshot()
    const live = liveOwnersWithStored(snapshot, stored)
    const hourOf = hourKeys(typeof timeZone === 'string' ? timeZone : undefined)
    // A deleted Bot or group keeps the name it had when its calls were last read.
    const describe = (key, name) => {
      if (key === 'other') return { key, kind: 'other' }
      if (key.startsWith('room:')) {
        const id = key.slice('room:'.length)
        const room = rt.roomOf(id)
        return { key, kind: 'room', id, name: room?.name ?? name, ...(room ? {} : { deleted: true }) }
      }
      if (key.startsWith('agent:')) {
        const id = key.slice('agent:'.length)
        const agent = rt.own(state.agents, id)
        return { key, kind: 'agent', id, name: agent?.name ?? name, ...(agent ? {} : { deleted: true }) }
      }
      const bot = rt.botOf(key)
      return { key, kind: 'bot', id: key, name: bot?.name ?? name, ...(bot ? {} : { deleted: true }) }
    }
    const owners = []
    const ownerIndex = new Map()
    const ensureOwner = (key, name = '') => {
      if (!ownerIndex.has(key)) {
        ownerIndex.set(key, owners.length)
        owners.push(describe(key, name))
      }
      return ownerIndex.get(key)
    }
    const ownerOf = (sessionId) => {
      const found = live.get(sessionId) ?? stored.get(sessionId)
      const key = found?.owner ?? 'other'
      return ensureOwner(key, found?.name ?? '')
    }
    const resolveOwnerFilter = (targetKey) => {
      if (targetKey === 'other') {
        const excludeSessions = new Set()
        for (const [sessionId, entry] of live) if (entry.owner !== 'other') excludeSessions.add(sessionId)
        for (const [sessionId, entry] of stored) if (!live.has(sessionId) && entry.owner !== 'other') excludeSessions.add(sessionId)
        return { excludeSessions, name: '' }
      }
      const sessions = new Set()
      let name = ''
      for (const [sessionId, entry] of live) {
        if (entry.owner === targetKey) {
          sessions.add(sessionId)
          if (!name && entry.name) name = entry.name
        }
      }
      for (const [sessionId, entry] of stored) {
        if (!live.has(sessionId) && entry.owner === targetKey) {
          sessions.add(sessionId)
          if (!name && entry.name) name = entry.name
        }
      }
      return { sessions, name }
    }
    const catalog = rt.cachedCatalog()
    const baseUrls = providerBaseUrls()
    const models = []
    const modelIndex = new Map()
    const modelOf = (provider, model) => {
      const key = `${provider}/${model}`
      if (!modelIndex.has(key)) {
        modelIndex.set(key, models.length)
        const entry = catalog.find(item => item.ref === key)
        const pMeta = providerMetaOf(provider, baseUrls)
        models.push({
          key,
          provider,
          model,
          name: entry?.name ?? model,
          ...(entry?.providerName ? { providerName: entry.providerName } : {}),
          ...(pMeta.billing ? { billing: pMeta.billing } : {}),
          ...(pMeta.isLocalAgent ? { isLocalAgent: true } : {}),
          ...(pMeta.customRoute ? { customRoute: true } : {}),
          ...(pMeta.local ? { local: true } : {}),
        })
      }
      return modelIndex.get(key)
    }
    const kinds = []
    const kindIndex = new Map()
    const kindOf = (kind) => {
      if (!kindIndex.has(kind)) {
        kindIndex.set(kind, kinds.length)
        kinds.push(kind)
      }
      return kindIndex.get(kind)
    }
    const isAgentOwnerKey = key => typeof key === 'string' && key.startsWith('agent:')
    const agentSessions = new Set()
    if (excludeAgents) {
      for (const [sessionId, entry] of live) {
        if (isAgentOwnerKey(entry.owner)) agentSessions.add(sessionId)
      }
      for (const [sessionId, entry] of stored) {
        if (!live.has(sessionId) && isAgentOwnerKey(entry.owner)) agentSessions.add(sessionId)
      }
    }
    const hasSince = typeof sinceMs === 'number' && Number.isFinite(sinceMs)
    const hasUntil = typeof untilMs === 'number' && Number.isFinite(untilMs)
    const hasOwner = typeof ownerKey === 'string' && ownerKey !== ''
    const startSlot = hasSince ? Math.floor((sinceMs - TZ_MARGIN_MS) / SLOT_MS) : undefined
    const endSlot = hasUntil ? Math.floor((untilMs + TZ_MARGIN_MS) / SLOT_MS) + 1 : undefined
    const ownerFilter = hasOwner
      ? (excludeAgents && isAgentOwnerKey(ownerKey) ? { sessions: new Set(), name: '' } : resolveOwnerFilter(ownerKey))
      : undefined
    const groups = hasSince || hasUntil || hasOwner
      ? book.groupsInRange(startSlot, endSlot, ownerFilter?.sessions)
      : book.groups()
    const groupSessions = snapshot.groupSessions
    const buckets = new Map()
    const storedKinds = book.kinds()
    for (const group of groups) {
      if (excludeAgents && agentSessions.has(group.session)) continue
      if (ownerFilter?.excludeSessions !== undefined && ownerFilter.excludeSessions.has(group.session)) continue
      const kind = group.kind === 'turn' ? (groupSessions.has(group.session) || storedKinds.get(group.session) === 'group' ? 'group' : 'chat') : group.kind
      const row = [hourOf(group.slot * SLOT_MS), ownerOf(group.session), modelOf(group.provider, group.model), kindOf(kind)]
      const id = row.join('\n')
      const bucket = buckets.get(id) ?? [...row, 0, 0, 0, 0, 0]
      bucket[4] += group.input
      bucket[5] += group.cacheRead
      bucket[6] += group.cacheWrite
      bucket[7] += group.output
      bucket[8] += group.calls
      buckets.set(id, bucket)
    }
    const now = hourOf(Date.now())
    const view = {
      owners,
      models,
      kinds,
      // [hour, owner, model, kind, input, cacheRead, cacheWrite, output, calls]
      rows: [...buckets.values()].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)),
      now,
      scanning: scanning !== undefined,
      dailyBudget: computeDailyBudget(book, {
        timeZone,
        emit: false,
        baseUrls,
        ...(excludeAgents ? { excludeSessions: agentSessions } : {}),
      }),
    }
    if (includeMeta === true) {
      const mergeExcluded = (filter) => {
        if (!excludeAgents || agentSessions.size === 0) return filter
        if (filter === undefined) return { excludeSessions: agentSessions }
        const merged = filter.excludeSessions !== undefined
          ? new Set([...filter.excludeSessions, ...agentSessions])
          : agentSessions
        return { ...filter, excludeSessions: merged }
      }
      const baseMetaFilter = mergeExcluded(
        ownerFilter !== undefined
          ? (ownerFilter.sessions !== undefined ? { sessions: ownerFilter.sessions } : { excludeSessions: ownerFilter.excludeSessions })
          : undefined,
      )
      const min = book.minSlot(baseMetaFilter)
      view.firstHour = min === null ? null : hourOf(min * SLOT_MS)
      const modelTotals = Object.create(null)
      for (const entry of book.modelTotals(baseMetaFilter)) {
        modelTotals[`${entry.provider}/${entry.model}`] = entry.total
      }
      view.modelTotals = modelTotals
      const metaFocus = typeof focusKey === 'string' && focusKey !== '' ? focusKey : null
      let focusOwner
      let focusModel
      let metaFilter = baseMetaFilter
      if (metaFocus !== null && metaFocus.startsWith('owner:')) {
        const key = metaFocus.slice('owner:'.length)
        if ((!excludeAgents || !isAgentOwnerKey(key)) && (!hasOwner || key === ownerKey)) {
          focusOwner = { key, ...(hasOwner ? ownerFilter : resolveOwnerFilter(key)) }
          metaFilter = mergeExcluded(
            focusOwner.sessions !== undefined ? { sessions: focusOwner.sessions } : { excludeSessions: focusOwner.excludeSessions },
          )
        }
      } else if (metaFocus !== null && metaFocus.startsWith('model:')) {
        const key = metaFocus.slice('model:'.length)
        const slash = key.indexOf('/')
        focusModel = { key, provider: slash >= 0 ? key.slice(0, slash) : '', model: slash >= 0 ? key.slice(slash + 1) : key }
        metaFilter = { ...baseMetaFilter, provider: focusModel.provider, model: focusModel.model }
      }
      const todayMs = Date.UTC(Number(now.slice(0, 4)), Number(now.slice(5, 7)) - 1, Number(now.slice(8, 10)))
      const mondayMs = todayMs - ((new Date(todayMs).getUTCDay() + 6) % 7) * 86_400_000
      const heatStartMs = mondayMs - 52 * 7 * 86_400_000
      const heatFromDay = new Date(heatStartMs).toISOString().slice(0, 10)
      const heatStartSlot = Math.floor((heatStartMs - TZ_MARGIN_MS) / SLOT_MS)
      const customPricing = state.prefs?.usagePricing ?? null
      const resolvedPricingCache = new Map()
      const pricingFor = (provider, model) => {
        const key = `${provider}/${model}`
        let resolved = resolvedPricingCache.get(key)
        if (resolved === undefined) {
          resolved = resolveModelPricing(key, customPricing, { provider, model, ...providerMetaOf(provider, baseUrls) })
          resolvedPricingCache.set(key, resolved)
        }
        return resolved
      }
      const collectMeta = (filter) => {
        const dailyTotals = Object.create(null)
        const dailyCosts = Object.create(null)
        const activeDays = new Set()
        for (const { slot, total } of book.slotTotals(heatStartSlot, filter)) {
          if (!(total > 0)) continue
          const day = hourOf(slot * SLOT_MS).slice(0, 10)
          activeDays.add(day)
          if (day >= heatFromDay) dailyTotals[day] = (dailyTotals[day] ?? 0) + total
        }
        if (typeof book.slotModelTotals === 'function') {
          for (const row of book.slotModelTotals(heatStartSlot, filter)) {
            const total = row.input + row.cacheRead + row.cacheWrite + row.output
            if (!(total > 0)) continue
            const day = hourOf(row.slot * SLOT_MS).slice(0, 10)
            if (day < heatFromDay) continue
            const entry = dailyCosts[day] ?? { tokens: 0, cost: 0, hasPriced: false, hasLocal: false, hasUnpriced: false }
            entry.tokens += total
            const resolved = pricingFor(row.provider, row.model)
            const calc = calculateTokenCost(row, resolved)
            if (calc.local) entry.hasLocal = true
            if (resolved.subscription) entry.hasSubscription = true
            if (resolved.localAgent) entry.hasLocalAgent = true
            if (calc.cost !== null) {
              entry.cost += calc.cost
              if (!calc.local && !resolved.subscription && !resolved.localAgent) entry.hasPriced = true
            } else {
              entry.hasUnpriced = true
            }
            dailyCosts[day] = entry
          }
        }
        for (const slot of book.activeSlotsBefore(heatStartSlot, filter)) {
          activeDays.add(hourOf(slot * SLOT_MS).slice(0, 10))
        }
        return { dailyTotals, dailyCosts, activeDays }
      }
      let effectiveMetaFocus = null
      let meta
      if (focusOwner !== undefined) {
        meta = collectMeta(metaFilter)
        // Keep a focused owner addressable in the view even when it has zero rows in the selected range.
        if (meta.activeDays.size > 0) ensureOwner(focusOwner.key, focusOwner.name)
        if (ownerIndex.has(focusOwner.key)) effectiveMetaFocus = metaFocus
        else meta = collectMeta(baseMetaFilter)
      } else if (focusModel !== undefined) {
        // Keep a focused model addressable in the view even when it has zero rows in the selected range.
        if ((modelTotals[focusModel.key] ?? 0) > 0) modelOf(focusModel.provider, focusModel.model)
        if (modelIndex.has(focusModel.key)) {
          meta = collectMeta(metaFilter)
          effectiveMetaFocus = metaFocus
        } else {
          meta = collectMeta(baseMetaFilter)
        }
      } else {
        meta = collectMeta(baseMetaFilter)
      }
      view.dailyTotals = meta.dailyTotals
      view.dailyCosts = meta.dailyCosts
      view.activeDays = [...meta.activeDays].sort()
      view.metaFocus = effectiveMetaFocus
    }
    return view
  }

  const usageUpdateDebounceMs = Number.isSafeInteger(rt.config?.usageUpdateDebounceMs) && rt.config.usageUpdateDebounceMs >= 0
    ? rt.config.usageUpdateDebounceMs
    : 300
  const usageUpdatedTimers = new Map()
  let lastBudgetAlertState = null
  let lastBudgetAlert = null
  let budgetCheckPending = false

  const providerBaseUrls = () => {
    const urls = new Map()
    const nonEmptyUrl = value => (typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined)
    const launchEnv = ctx.get?.('launchEnvironment')
    const readEnv = (name) => {
      if (typeof name !== 'string' || name === '') return undefined
      try {
        const raw = typeof launchEnv?.get === 'function'
          ? launchEnv.get(name)?.value
          : process.env?.[name]
        return nonEmptyUrl(raw)
      } catch {
        return undefined
      }
    }
    const settings = ctx.get?.('settings')
    let sectionMap
    if (typeof settings?.describe === 'function') {
      try {
        const sections = settings.describe({ redactSecrets: true })
        if (Array.isArray(sections)) sectionMap = new Map(sections.map(section => [section?.ns, section]))
      } catch { /* settings unavailable */ }
    }
    if (typeof ctx.llm?.listConfigurableProviders === 'function') {
      try {
        for (const entry of ctx.llm.listConfigurableProviders() ?? []) {
          if (typeof entry?.provider !== 'string' || entry.provider === '') continue
          const profile = sectionMap !== undefined && Array.isArray(entry.settingsPath)
            ? entry.settingsPath.reduce((value, key) => value?.[key], sectionMap.get(entry.settingsNs)?.value)
            : undefined
          const profileUrl = nonEmptyUrl(profile?.baseURL) ?? nonEmptyUrl(profile?.baseUrl)
          const isDeepSeekEntry = entry.provider === 'deepseek'
            || entry.provider === 'deepseek-official'
            || entry.settingsNs === 'llm-deepseek'
            || entry.settingsNs === 'llm-deepseek-api-key'
          const envNames = [
            ...(Array.isArray(entry.baseURLEnv) ? entry.baseURLEnv : []),
            ...(isDeepSeekEntry ? ['DEEPSEEK_BASE_URL'] : []),
          ]
          const envUrl = envNames.map(readEnv).find(Boolean)
          const defaultUrl = nonEmptyUrl(entry.defaultBaseURL) ?? nonEmptyUrl(entry.defaultBaseUrl)
          const declaredUrl = profileUrl ?? envUrl
          if (declaredUrl !== undefined) urls.set(entry.provider, { baseURL: declaredUrl, declared: true })
          else if (defaultUrl !== undefined) urls.set(entry.provider, { baseURL: defaultUrl, declared: false })
        }
      } catch { /* llm catalog unavailable */ }
    }
    if (sectionMap !== undefined) {
      const piProviders = sectionMap.get('llm-pi-ai')?.value?.providers
      if (piProviders && typeof piProviders === 'object') {
        for (const [id, profile] of Object.entries(piProviders)) {
          if (urls.has(id)) continue
          const url = nonEmptyUrl(profile?.baseURL) ?? nonEmptyUrl(profile?.baseUrl)
          if (url !== undefined) urls.set(id, { baseURL: url, declared: true })
        }
      }
      const deepseekUrl = nonEmptyUrl(sectionMap.get('llm-deepseek')?.value?.baseURL)
        ?? nonEmptyUrl(sectionMap.get('llm-deepseek')?.value?.baseUrl)
      if (!urls.has('deepseek') && deepseekUrl !== undefined) {
        urls.set('deepseek', { baseURL: deepseekUrl, declared: true })
      }
      const deepseekOfficialUrl = nonEmptyUrl(sectionMap.get('llm-deepseek-api-key')?.value?.baseURL)
        ?? nonEmptyUrl(sectionMap.get('llm-deepseek-api-key')?.value?.baseUrl)
      if (!urls.has('deepseek-official') && deepseekOfficialUrl !== undefined) {
        urls.set('deepseek-official', { baseURL: deepseekOfficialUrl, declared: true })
      }
    }
    const deepseekEnvUrl = readEnv('DEEPSEEK_BASE_URL')
    if (deepseekEnvUrl !== undefined) {
      if (!urls.has('deepseek')) urls.set('deepseek', { baseURL: deepseekEnvUrl, declared: true })
      if (!urls.has('deepseek-official')) urls.set('deepseek-official', { baseURL: deepseekEnvUrl, declared: true })
    }
    try {
      const legacyProviders = ctx.config?.get?.('llm')?.providers
      if (legacyProviders && typeof legacyProviders === 'object') {
        for (const [id, profile] of Object.entries(legacyProviders)) {
          if (urls.has(id)) continue
          const url = nonEmptyUrl(profile?.baseURL) ?? nonEmptyUrl(profile?.baseUrl)
          if (url !== undefined) urls.set(id, { baseURL: url, declared: true })
        }
      }
    } catch { /* config unavailable */ }
    return urls
  }

  const providerMetaOf = (provider, baseUrls) => {
    if (typeof provider !== 'string' || provider === '') return {}
    const isLocalAgent = rt.isLocalAgentRoute?.(provider) === true || isLocalAgentRoute(provider)
    const entry = baseUrls instanceof Map ? baseUrls.get(provider) : providerBaseUrls().get(provider)
    const baseURL = typeof entry === 'string' ? entry : entry?.baseURL
    const declared = typeof entry === 'string' ? true : entry?.declared === true
    const rawLocal = isLocalBaseUrl(baseURL)
    const managedSubscriptionRelay = (provider === 'openai-chatgpt' || provider === 'xai-plan') && rawLocal
    const preset = presetOf(provider)
    const officialPreset = preset ? isOfficialPresetRoute(provider, { declared, baseURL }) : false
    const customRoute = Boolean(declared && baseURL && !managedSubscriptionRelay && (preset ? !officialPreset : true))
    const meta = providerMeta(provider, { declared, baseURL })
    return {
      ...(isLocalAgent ? { isLocalAgent: true } : {}),
      ...(meta?.billing ? { billing: meta.billing } : {}),
      ...(customRoute ? { customRoute: true } : {}),
    }
  }

  const storedBudgetAlertState = () => {
    const saved = state.prefs?.usageBudgetAlert
    if (saved && typeof saved === 'object' && typeof saved.day === 'string' && (saved.level === 'warn' || saved.level === 'exceeded')) {
      return saved
    }
    return lastBudgetAlertState
  }

  const resetBudgetAlert = ({ evaluate = false } = {}) => {
    lastBudgetAlertState = null
    lastBudgetAlert = null
    if (state.prefs && typeof state.prefs === 'object') delete state.prefs.usageBudgetAlert
    if (evaluate) scheduleBudgetEvaluation()
  }

  const currentBudgetAlert = () => {
    const budget = state.prefs?.usageBudget
    if (budget?.enabled !== true) return null
    const tz = typeof budget?.timeZone === 'string' && budget.timeZone !== '' ? budget.timeZone : undefined
    const todayKey = hourKeys(tz)(Date.now()).slice(0, 10)
    const candidate = lastBudgetAlert ?? storedBudgetAlertState()
    if (!candidate || candidate.day !== todayKey) return null
    if (typeof candidate.unit === 'string' && Number.isFinite(candidate.limit)) return candidate
    return {
      day: candidate.day,
      level: candidate.level,
      unit: budget.unit === 'tokens' ? 'tokens' : 'usd',
      used: Number.isFinite(candidate.used) ? candidate.used : 0,
      limit: Number.isFinite(budget.limit) ? budget.limit : 0,
      warnAt: Number.isInteger(budget.warnAt) ? budget.warnAt : 80,
      pct: Number.isFinite(candidate.pct) ? candidate.pct : (candidate.level === 'exceeded' ? 100 : (budget.warnAt ?? 80)),
      usedUsd: Number.isFinite(candidate.usedUsd) ? candidate.usedUsd : 0,
      usedTokens: Number.isFinite(candidate.usedTokens) ? candidate.usedTokens : 0,
      at: Number.isFinite(candidate.at) ? candidate.at : 0,
    }
  }

  function computeDailyBudget(book, { timeZone, emit = false, baseUrls, excludeSessions } = {}) {
    const budget = state.prefs?.usageBudget
    const nowMs = Date.now()
    const enabled = budget?.enabled === true && Number.isFinite(budget?.limit) && budget.limit > 0
    const effectiveTz = typeof budget?.timeZone === 'string' && budget.timeZone !== ''
      ? budget.timeZone
      : (enabled ? undefined : (typeof timeZone === 'string' && timeZone !== '' ? timeZone : undefined))
    const hourOf = hourKeys(effectiveTz)
    const todayKey = hourOf(nowMs).slice(0, 10)
    const unit = budget?.unit === 'tokens' ? 'tokens' : 'usd'
    const limit = Number.isFinite(budget?.limit) ? budget.limit : 0
    const warnAt = Number.isInteger(budget?.warnAt) && budget.warnAt >= 1 && budget.warnAt <= 100 ? budget.warnAt : 80
    // Query a 28-hour window around now and filter by exact local calendar day so DST
    // transitions and any timezone offset align strictly with local midnight.
    const startSlot = Math.floor((nowMs - 26 * 3_600_000) / SLOT_MS)
    const endSlot = Math.floor((nowMs + 2 * 3_600_000) / SLOT_MS) + 1
    const customPricing = state.prefs?.usagePricing ?? null
    const effectiveBaseUrls = baseUrls ?? providerBaseUrls()
    const sessionFilter = excludeSessions?.size > 0 ? { excludeSessions } : undefined
    let usedUsd = 0
    let usedTokens = 0
    let unpricedTokens = 0
    const addStats = (provider, model, tokens) => {
      const total = (tokens.input || 0) + (tokens.cacheRead || 0) + (tokens.cacheWrite || 0) + (tokens.output || 0)
      usedTokens += total
      const key = `${provider}/${model}`
      const pricing = resolveModelPricing(key, customPricing, { provider, model, ...providerMetaOf(provider, effectiveBaseUrls) })
      const calc = calculateTokenCost(tokens, pricing)
      if (calc.cost !== null) usedUsd += calc.cost
      else unpricedTokens += total
    }
    if (book && typeof book.groupsInSlotsByModel === 'function') {
      for (const row of book.groupsInSlotsByModel(startSlot, endSlot, sessionFilter)) {
        if (hourOf(row.slot * SLOT_MS).slice(0, 10) !== todayKey) continue
        addStats(row.provider, row.model, row)
      }
    }
    if (ledger === undefined && early.length > 0) {
      for (const row of early) {
        if (excludeSessions?.has(row.session)) continue
        if (hourOf(row.time).slice(0, 10) !== todayKey) continue
        addStats(row.provider, row.model, row)
      }
    }
    const used = unit === 'usd' ? usedUsd : usedTokens
    const rawPct = limit > 0 ? (used / limit) * 100 : 0
    const pct = limit > 0 ? Math.floor(rawPct + 1e-9) : 0
    const warned = enabled && limit > 0 && rawPct + 1e-9 >= warnAt
    const exceeded = enabled && limit > 0 && (unit === 'tokens' ? used >= limit : used + 1e-9 >= limit)
    const level = exceeded ? 'exceeded' : warned ? 'warn' : null
    const prev = storedBudgetAlertState()
    const prevSameDay = prev?.day === todayKey
    const prevLevel = prevSameDay ? prev.level : null
    const shouldEmit = emit && rt.readOnly?.() === undefined && excludeSessions === undefined && level !== null && (!prevSameDay || (level === 'exceeded' && prevLevel !== 'exceeded'))
    if (shouldEmit) {
      const alertPayload = {
        day: todayKey,
        level,
        unit,
        used,
        limit,
        warnAt,
        pct,
        usedUsd,
        usedTokens,
        at: nowMs,
      }
      lastBudgetAlertState = alertPayload
      lastBudgetAlert = alertPayload
      if (state.prefs && typeof state.prefs === 'object') {
        state.prefs.usageBudgetAlert = alertPayload
        try { void Promise.resolve(rt.save?.()).catch(() => {}) } catch { /* non-blocking */ }
      }
      try { rt.publishFeed?.('usage-budget-alert', alertPayload) } catch { /* non-blocking */ }
    }
    const activeAlert = excludeSessions === undefined ? storedBudgetAlertState() : null
    const alertedToday = activeAlert?.day === todayKey
    return {
      day: todayKey,
      enabled,
      unit,
      limit,
      warnAt,
      used,
      usedUsd,
      usedTokens,
      unpricedTokens,
      pct,
      warned,
      exceeded,
      alertedToday,
      alertLevel: alertedToday ? activeAlert.level : null,
      ...(effectiveTz ? { timeZone: effectiveTz } : {}),
    }
  }

  function resolveConversationOwnerSessionId(sessionId, fallbackParentId = undefined) {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    const liveSessions = optionalService('sessions')
    const listedParents = new Map((listed ?? []).filter(item => item.parentSessionId).map(item => [item.sessionId, item.parentSessionId]))
    let cur = sessionId
    const visited = new Set([cur])
    for (let depth = 0; depth < 32; depth += 1) {
      const liveParent = liveSessions?.get?.(cur)?.header?.parentSession
      const parent = (typeof liveParent === 'string' && liveParent !== '')
        ? liveParent
        : listedParents.get(cur) ?? (cur === sessionId && typeof fallbackParentId === 'string' && fallbackParentId !== '' ? fallbackParentId : undefined)
      if (!parent || visited.has(parent)) break
      visited.add(parent)
      cur = parent
    }
    for (const room of Object.values(state.rooms)) {
      const roomIds = [
        room.id,
        rt.sessionOfRoom(room),
        ...(room.parts ?? []).map(segment => segment.sessionId),
        ...Object.values(room.sessions ?? {}),
        ...Object.values(room.segments ?? {}).flat().map(segment => segment.sessionId),
        ...(formerRoomSessions.get(room.id) ?? []),
        ...(ledger?.roomSessions?.(room.id) ?? []),
      ].filter(Boolean)
      if (roomIds.includes(cur)) return room.id
    }
    return cur !== sessionId ? cur : undefined
  }

  function scheduleUsageUpdated(sessionId, fallbackParentId = undefined) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    const emitUpdate = () => {
      const ownerSessionId = resolveConversationOwnerSessionId(sessionId, fallbackParentId)
      const payload = ownerSessionId && ownerSessionId !== sessionId ? { sessionId, ownerSessionId } : { sessionId }
      try { rt.publishFeed?.('usage-updated', payload) } catch { /* non-blocking */ }
    }
    if (usageUpdateDebounceMs === 0) {
      emitUpdate()
      return
    }
    if (usageUpdatedTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      usageUpdatedTimers.delete(sessionId)
      if (disposed) return
      emitUpdate()
    }, usageUpdateDebounceMs)
    timer.unref?.()
    usageUpdatedTimers.set(sessionId, timer)
  }

  function scheduleBudgetEvaluation() {
    if (disposed || rt.readOnly?.() !== undefined) return
    if (state.prefs?.usageBudget?.enabled !== true) return
    if (budgetCheckPending) return
    budgetCheckPending = true
    queueMicrotask(() => {
      budgetCheckPending = false
      if (disposed || rt.readOnly?.() !== undefined) return
      try {
        if (ledger !== undefined) {
          computeDailyBudget(ledger, { emit: true })
          return
        }
        void openLedger().then((opened) => {
          if (disposed || rt.readOnly?.() !== undefined || opened !== ledger) return
          try { computeDailyBudget(opened, { emit: true }) } catch { /* non-blocking */ }
        }, () => {})
      } catch { /* never block or abort active model turns */ }
    })
  }

  function scheduleBudgetCheck(sessionId, fallbackParentId = undefined) {
    if (disposed) return
    scheduleUsageUpdated(sessionId, fallbackParentId)
    scheduleBudgetEvaluation()
  }

  // Resolve every session id that belongs to an active conversation (foreground direct chat + parts,
  // an individual background task + its parts, group chat + member sessions + parts, and any
  // subagent/forked child sessions). Foreground direct chat and background tasks stay isolated.
  // `foreground` tracks only the top-level conversation parts (excluding nested subagents and
  // concurrent room member sessions) so turn counts and wall-clock duration are not inflated.
  function conversationSessionGroupsOf(sessionId, book = ledger) {
    const ids = new Set()
    const foreground = new Set()
    if (typeof sessionId !== 'string' || sessionId === '') return { all: ids, foreground }
    ids.add(sessionId)
    foreground.add(sessionId)
    for (const bot of Object.values(state.bots)) {
      const foregroundIds = [bot.id, rt.chatOf(bot.id), ...(bot.segments ?? []).map(segment => segment.sessionId)].filter(Boolean)
      if (foregroundIds.includes(sessionId)) {
        for (const id of foregroundIds) {
          ids.add(id)
          foreground.add(id)
        }
        break
      }
      let matchedTask = false
      for (const task of bot.tasks ?? []) {
        const taskIds = taskSessionIds(task)
        if (taskIds.includes(sessionId)) {
          for (const id of taskIds) {
            ids.add(id)
            foreground.add(id)
          }
          matchedTask = true
          break
        }
      }
      if (matchedTask) break
    }
    for (const room of Object.values(state.rooms)) {
      const roomTopIds = [
        room.id,
        rt.sessionOfRoom(room),
        ...(room.parts ?? []).map(segment => segment.sessionId),
      ].filter(Boolean)
      const roomIds = [
        ...roomTopIds,
        ...Object.values(room.sessions ?? {}),
        ...Object.values(room.segments ?? {}).flat().map(segment => segment.sessionId),
        ...(formerRoomSessions.get(room.id) ?? []),
        ...(book?.roomSessions?.(room.id) ?? []),
      ].filter(Boolean)
      if (roomIds.includes(sessionId)) {
        for (const id of roomIds) ids.add(id)
        if (roomTopIds.includes(sessionId)) {
          for (const id of roomTopIds) foreground.add(id)
        }
        break
      }
    }
    const parents = new Map((listed ?? []).filter(item => item.parentSessionId).map(item => [item.sessionId, item.parentSessionId]))
    for (const childId of parents.keys()) {
      let cur = childId
      for (let depth = 0; parents.has(cur) && depth < 32; depth += 1) {
        cur = parents.get(cur)
        if (ids.has(cur)) {
          ids.add(childId)
          break
        }
      }
    }
    return { all: ids, foreground }
  }

  function conversationSessionsOf(sessionId, book = ledger) {
    return conversationSessionGroupsOf(sessionId, book).all
  }

  const endedSegments = () => {
    const ended = new Set()
    const longAgo = Date.now() - SEAL_AFTER_MS
    for (const bot of Object.values(state.bots)) {
      for (const segment of bot.segments ?? []) {
        if (segment.endedAt < longAgo && rt.isRetiring?.(segment.sessionId) !== true) ended.add(segment.sessionId)
      }
    }
    for (const room of Object.values(state.rooms)) {
      for (const segments of Object.values(room.segments ?? {})) {
        for (const segment of segments) {
          if (segment.endedAt < longAgo) ended.add(segment.sessionId)
        }
      }
    }
    return ended
  }

  async function runSyncConversationSessions(book, sessionId, signal) {
    if (disposed || book !== ledger) return false
    if (signal.aborted) return true
    const itemById = new Map()
    const persistedRevisions = new Map()
    const persistedHeaders = new Map()
    const persistence = optionalService('sessionPersistence')
    const liveSessions = optionalService('sessions')
    const projectionCache = optionalService('sessionProjectionCache')
    const projectionRegistry = optionalService('sessionProjections')
    let startPublishSeq = listPublishSeq
    let items = []
    let listSucceeded = false
    const recordSnapshots = (snaps) => {
      for (const snap of Array.isArray(snaps) ? snaps : []) {
        const header = snap?.header
        const id = header?.id
        if (typeof id !== 'string' || id === '') continue
        persistedHeaders.set(id, header)
        if (typeof snap.revision === 'string' && snap.revision !== '') persistedRevisions.set(id, snap.revision)
      }
    }
    const canListDirectly = typeof persistence?.list === 'function' && typeof liveSessions?.list === 'function'
    if (canListDirectly) {
      try {
        const snaps = await persistence.list({ signal })
        const snapList = Array.isArray(snaps) ? snaps : []
        recordSnapshots(snapList)
        const byId = new Map()
        for (const snap of snapList) {
          const header = snap?.header
          const id = header?.id
          if (typeof id !== 'string' || id === '') continue
          byId.set(id, {
            sessionId: id,
            agentAvailable: false,
            ...(header.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
            ...(header.origin === undefined ? {} : { origin: header.origin }),
          })
        }
        for (const session of liveSessions.list() ?? []) {
          const id = session?.id
          if (typeof id !== 'string' || id === '') continue
          const header = session.header
          const asOfSeq = Number.isSafeInteger(session.seq) ? session.seq - 1 : undefined
          byId.set(id, {
            sessionId: id,
            agentAvailable: true,
            ...(header?.parentSession === undefined ? {} : { parentSessionId: header.parentSession }),
            ...(header?.origin === undefined ? {} : { origin: header.origin }),
            ...(asOfSeq !== undefined ? { projections: { kind: 'sequenced', asOfSeq, values: {} } } : {}),
          })
        }
        items = [...byId.values()]
        listSucceeded = true
      } catch {
        if (disposed || book !== ledger) return false
        if (signal.aborted) return true
        if (typeof ctx.sessionController?.list === 'function') {
          try {
            startPublishSeq = listPublishSeq
            const result = await ctx.sessionController.list({}, signal)
            items = result?.items ?? []
            listSucceeded = true
          } catch { /* best-effort */ }
        }
      }
    } else if (typeof ctx.sessionController?.list === 'function') {
      const listTask = ctx.sessionController.list({}, signal).then((result) => {
        items = result?.items ?? []
        listSucceeded = true
      }, () => { /* best-effort */ })
      const persistenceTask = typeof persistence?.list === 'function'
        ? persistence.list({ signal }).then((snaps) => {
            recordSnapshots(snaps)
          }, () => { /* optional fast-path */ })
        : Promise.resolve()
      await Promise.all([listTask, persistenceTask])
    }
    if (disposed || book !== ledger) return false
    if (signal.aborted) return true
    if (listSucceeded) {
      publishListed(items, startPublishSeq)
      for (const item of items) {
        if (item?.sessionId) itemById.set(item.sessionId, item)
      }
    }
    if (rt.readOnly?.() !== undefined) return false
    const hasReader = typeof optionalService('sessionQuery')?.observeSession === 'function'
      || (typeof ctx.sessionController?.projections === 'function' && hasSessionEventsReader(ctx.sessionController))
    if (!hasReader) return false

    const ended = endedSegments()
    const isLive = (item, id) => item?.agentAvailable === true
      || item?.running === true
      || liveSessions?.get?.(id) !== undefined
    const listedCursor = item => (item?.projections?.kind === 'sequenced' && Number.isSafeInteger(item.projections.asOfSeq) ? item.projections.asOfSeq : undefined)
    let summaryKeys
    let summaryKeysLoaded = false
    const coldProjectionFor = (id) => {
      const header = persistedHeaders.get(id)
      if (!header) return undefined
      if (!summaryKeysLoaded) {
        summaryKeysLoaded = true
        try {
          summaryKeys = typeof projectionRegistry?.summaryKeys === 'function' ? projectionRegistry.summaryKeys() : undefined
        } catch { /* optional projection metadata */ }
      }
      let cached
      if (typeof projectionRegistry?.getProjectionsFromCache === 'function') {
        try { cached = projectionRegistry.getProjectionsFromCache(header, summaryKeys) } catch { /* ignore unready cache */ }
      } else if (typeof projectionCache?.cachedSnapshot === 'function') {
        try { cached = projectionCache.cachedSnapshot(header, summaryKeys) } catch { /* ignore unready cache */ }
      }
      if (cached !== undefined && Number.isSafeInteger(cached.asOfSeq) && Object.keys(cached.values ?? {}).length > 0) {
        return { kind: 'cached', asOfSeq: cached.asOfSeq, values: cached.values }
      }
      return undefined
    }
    const coldWatermark = (item, id) => {
      if (isLive(item, id)) return null
      const projections = item?.projections ?? coldProjectionFor(id)
      return projections?.kind === 'cached' && Number.isSafeInteger(projections.asOfSeq)
        ? projections.asOfSeq
        : null
    }
    const sealOf = (id, item) => {
      if (isLive(item, id)) return undefined
      const revision = persistedRevisions.get(id) ?? null
      if (ended.has(id)) return { ended: true, listed: null, revision }
      const listedSeq = coldWatermark(item, id)
      return revision !== null || listedSeq !== null ? { listed: listedSeq, revision } : undefined
    }

    const sessionIds = conversationSessionsOf(sessionId, book)
    const backfill = []
    const pendingCommits = []
    const targetsById = new Map()
    let incomplete = false
    const flushPending = () => {
      if (disposed || book !== ledger) return []
      if (backfill.length > 0) {
        const freshBackfill = backfill
          .splice(0)
          .filter(([id, , gen]) => sessionGenOf(id) === gen)
          .map(([id, nextMark]) => [id, nextMark])
        if (freshBackfill.length > 0) {
          book.backfillMarks(freshBackfill)
          for (const [id] of freshBackfill) bumpSessionGen(id)
        }
      }
      if (pendingCommits.length === 0) return []
      const raw = pendingCommits.splice(0)
      const batch = []
      const conflictedIds = []
      const seen = new Set()
      for (const entry of raw) {
        if (seen.has(entry.session)) continue
        seen.add(entry.session)
        if (sessionGenOf(entry.session) !== entry.expectedGen) {
          conflictedIds.push(entry.session)
          continue
        }
        batch.push(entry)
      }
      if (batch.length > 0) {
        book.commitBatch(batch)
        for (const entry of batch) bumpSessionGen(entry.session)
        if (batch.some(entry => entry.rows?.length > 0)) scheduleBudgetEvaluation()
      }
      return conflictedIds
    }

    const scanTarget = async ({ id, address, asOfSeq, seal }, mark) => {
      if (disposed || book !== ledger || signal.aborted) return
      const gen = sessionGenOf(id)
      const stateHit = cacheState(mark, asOfSeq, seal)
      if (stateHit === 'hit') return
      if (stateHit === 'backfill') {
        backfill.push([id, { ...mark, ...sealFields(seal) }, gen])
        return
      }
      if (seal?.revision !== null && seal?.revision !== undefined && corruptRevisions.get(id) === seal.revision) {
        return
      }
      try {
        await scanSession(book, address, asOfSeq, seal, signal, mark, (entry) => {
          pendingCommits.push({ ...entry, expectedGen: gen })
        })
        if (disposed || book !== ledger) return
        unreadable.delete(id)
        corruptRevisions.delete(id)
      } catch (error) {
        if (disposed || book !== ledger || signal.aborted) return
        if (isNotFoundError(error)) return
        if (address.kind === 'subagent' && error?.code === 'subagent/catalog-diagnostic' && error.details?.reason === 'unsupported') return
        incomplete = true
      }
    }

    try {
      for (const id of sessionIds) {
        if (disposed || book !== ledger || signal.aborted) break
        const item = itemById.get(id)
        const address = item !== undefined ? addressOf(item) : { kind: 'session', sessionId: id }
        if (address === undefined) continue
        const asOfSeq = listedCursor(item)
        const seal = sealOf(id, item)
        const target = { id, address, asOfSeq, seal }
        targetsById.set(id, target)
        await scanTarget(target, book.mark(id))
      }
      const conflictedIds = flushPending()
      if (conflictedIds.length > 0 && !disposed && book === ledger && !signal.aborted) {
        for (const id of conflictedIds) {
          if (disposed || book !== ledger || signal.aborted) break
          const target = targetsById.get(id)
          if (target) await scanTarget({ ...target, asOfSeq: undefined, seal: undefined }, book.mark(id))
        }
        const remainingConflicts = flushPending()
        if (remainingConflicts.length > 0) incomplete = true
      }
    } finally {
      const finallyConflicts = flushPending()
      if (finallyConflicts.length > 0) incomplete = true
    }
    return incomplete || signal.aborted
  }

  async function syncConversationSessions(book, sessionId, externalSignal) {
    if (disposed || book !== ledger) return false
    if (externalSignal?.aborted) return true
    let entry = inFlightSessionSyncs.get(sessionId)
    if (entry && (entry.done || entry.abort.signal.aborted)) {
      if (inFlightSessionSyncs.get(sessionId) === entry) inFlightSessionSyncs.delete(sessionId)
      entry = undefined
    }
    if (!entry) {
      const controller = new AbortController()
      const syncSignal = AbortSignal.any([AbortSignal.timeout(viewWaitMs), controller.signal])
      entry = { abort: controller, waiters: 0, done: false, promise: null }
      // Catch any unexpected write/flush failure (e.g. SQLITE_BUSY in `finally`) so an
      // aborted waiter winning `Promise.race` never leaves an unhandled rejection behind,
      // and treat sync failure as `incomplete = true` so callers retry cleanly.
      entry.promise = runSyncConversationSessions(book, sessionId, syncSignal)
        .then(result => Boolean(result), () => true)
        .finally(() => {
          entry.done = true
          if (inFlightSessionSyncs.get(sessionId) === entry) inFlightSessionSyncs.delete(sessionId)
        })
      inFlightSessionSyncs.set(sessionId, entry)
    }
    entry.waiters += 1
    let released = false
    const release = () => {
      if (released) return
      released = true
      entry.waiters -= 1
      if (!entry.done && entry.waiters <= 0) {
        if (inFlightSessionSyncs.get(sessionId) === entry) inFlightSessionSyncs.delete(sessionId)
        entry.abort.abort()
      }
    }
    if (!(externalSignal instanceof AbortSignal)) {
      try {
        return Boolean(await entry.promise)
      } finally {
        release()
      }
    }
    if (externalSignal.aborted) {
      release()
      return true
    }
    let onAbort
    try {
      const incomplete = await Promise.race([
        entry.promise,
        new Promise((resolve) => {
          onAbort = () => {
            release()
            resolve(true)
          }
          externalSignal.addEventListener('abort', onAbort, { once: true })
        }),
      ])
      return Boolean(incomplete || externalSignal.aborted)
    } finally {
      if (onAbort) externalSignal.removeEventListener('abort', onAbort)
      release()
    }
  }

  async function sessionUsage(sessionId, { timeZone, signal, excludeAgents = false } = {}) {
    const baseUrls = providerBaseUrls()
    const agentSessionsFor = (book) => {
      if (!excludeAgents) return undefined
      const excluded = new Set()
      const snapshot = ownershipSnapshot()
      const stored = book?.owners?.() ?? new Map()
      const live = liveOwnersWithStored(snapshot, stored)
      for (const [sid, entry] of live) {
        if (typeof entry?.owner === 'string' && entry.owner.startsWith('agent:')) excluded.add(sid)
      }
      for (const [sid, entry] of stored) {
        if (!live.has(sid) && typeof entry?.owner === 'string' && entry.owner.startsWith('agent:')) excluded.add(sid)
      }
      return excluded
    }
    const emptySummary = (ledgerBook = undefined, excludedSessions = undefined) => ({
      sessionId: sessionId ?? '',
      calls: 0,
      turns: 0,
      durationMs: 0,
      totalTokens: 0,
      localTokens: 0,
      localShare: 0,
      cloudSpend: 0,
      avoidedCost: 0,
      unpricedCount: 0,
      unpricedTokens: 0,
      models: [],
      dailyBudget: computeDailyBudget(ledgerBook, {
        timeZone,
        emit: false,
        baseUrls,
        ...(excludeAgents ? { excludeSessions: excludedSessions ?? agentSessionsFor(ledgerBook) } : {}),
      }),
    })
    if (disposed || typeof sessionId !== 'string' || sessionId === '' || signal?.aborted) {
      return emptySummary()
    }
    if (scanning !== undefined) {
      let timer
      let onAbort
      try {
        await Promise.race([
          scanning.catch(() => {}),
          new Promise((resolve) => {
            timer = setTimeout(resolve, viewWaitMs)
            if (signal instanceof AbortSignal) {
              onAbort = resolve
              signal.addEventListener('abort', onAbort, { once: true })
            }
          }),
        ])
      } finally {
        clearTimeout(timer)
        if (onAbort) signal.removeEventListener('abort', onAbort)
      }
      if (disposed || signal?.aborted) return emptySummary()
    }
    const opened = ledger !== undefined ? ledger : await openLedger().catch(() => memoryLedger())
    if (disposed || signal?.aborted) return emptySummary()
    const book = (disposed || opened !== ledger) ? memoryLedger() : opened
    let excluded = excludeAgents ? agentSessionsFor(book) : undefined
    if (excluded?.has(sessionId)) return emptySummary(book, excluded)
    const syncIncomplete = await syncConversationSessions(book, sessionId, signal)
    if (disposed || signal?.aborted) return emptySummary()
    if (excludeAgents) {
      // Recompute after syncConversationSessions refreshes `listed` parent mappings and commits rows,
      // so newly spawned Classic DSH Agent subagents are isolated before aggregation and budget math.
      excluded = agentSessionsFor(book)
      if (excluded.has(sessionId)) return emptySummary(book, excluded)
    }
    const { all: sessionIds, foreground: foregroundSessionIds } = conversationSessionGroupsOf(sessionId, book)
    if (excluded && excluded.size > 0) {
      for (const id of excluded) {
        sessionIds.delete(id)
        foregroundSessionIds.delete(id)
      }
    }
    const catalog = rt.cachedCatalog()
    const customPricing = state.prefs?.usagePricing ?? null
    const byModel = new Map()
    const addModelRow = (row) => {
      const key = `${row.provider}/${row.model}`
      let entry = byModel.get(key)
      if (!entry) {
        const meta = catalog.find(item => item.ref === key)
        entry = {
          key,
          provider: row.provider,
          model: row.model,
          name: meta?.name ?? row.model,
          ...(meta?.providerName ? { providerName: meta.providerName } : {}),
          input: 0,
          cacheRead: 0,
          cacheWrite: 0,
          output: 0,
          calls: 0,
        }
        byModel.set(key, entry)
      }
      entry.input += row.input
      entry.cacheRead += row.cacheRead
      entry.cacheWrite += row.cacheWrite
      entry.output += row.output
      entry.calls += row.calls ?? 1
    }
    for (const group of book.groupsForSessions(sessionIds)) addModelRow(group)
    if (ledger === undefined && early.length > 0) {
      for (const row of early) {
        if (sessionIds.has(row.session)) addModelRow(row)
      }
    }
    let calls = 0
    let totalTokens = 0
    let localTokens = 0
    let cloudSpend = 0
    let avoidedCost = 0
    let unpricedCount = 0
    let unpricedTokens = 0
    const models = []
    for (const entry of byModel.values()) {
      const tokens = entry.input + entry.cacheRead + entry.cacheWrite + entry.output
      const pricing = resolveModelPricing(entry.key, customPricing, { ...entry, ...providerMetaOf(entry.provider, baseUrls) })
      const calc = calculateTokenCost(entry, pricing)
      calls += entry.calls
      totalTokens += tokens
      if (calc.local) localTokens += tokens
      if (calc.cost !== null) cloudSpend += calc.cost
      else if (tokens > 0) {
        unpricedCount += 1
        unpricedTokens += tokens
      }
      avoidedCost += calc.avoidedCost
      models.push({
        key: entry.key,
        provider: entry.provider,
        model: entry.model,
        name: entry.name,
        ...(entry.providerName ? { providerName: entry.providerName } : {}),
        calls: entry.calls,
        tokens,
        cost: calc.cost,
        avoidedCost: calc.avoidedCost,
        priced: calc.priced,
        local: calc.local,
        source: pricing.source,
        updatedAt: pricing.updatedAt,
      })
    }
    models.sort((a, b) => {
      const costDiff = (b.cost ?? -1) - (a.cost ?? -1)
      if (costDiff !== 0) return costDiff
      const savedDiff = b.avoidedCost - a.avoidedCost
      if (savedDiff !== 0) return savedDiff
      return b.tokens - a.tokens
    })
    const localShare = totalTokens > 0 ? Math.round((localTokens / totalTokens) * 100) : 0
    let turns = 0
    let durationMs = 0
    const nowMs = Date.now()
    const liveAgents = optionalService('agents')
    const isSessionRunning = (id) => (
      liveAgents?.get?.(id)?.status === 'running'
      || rt.live?.get?.(id)?.turn !== undefined
    )
    // Pre-upgrade v5 marks lack `fold.turns`/`fold.durationMs` (deliberate v5 compatibility);
    // count() reads missing fields as 0 and HeaderSpendPopover omits zero turns/duration gracefully.
    // Aggregate turns/duration only across foreground conversation parts so concurrent subagents
    // and multi-Bot group members do not inflate conversation turn counts or wall-clock duration.
    for (const id of foregroundSessionIds) {
      const mark = book.mark(id)
      const fold = mark?.fold
      if (!fold || typeof fold !== 'object') continue
      turns += count(fold.turns)
      durationMs += count(fold.durationMs)
      if (mark.sealed !== true && isSessionRunning(id) && Number.isFinite(fold.openTurnStart) && nowMs >= fold.openTurnStart) {
        durationMs += Math.round(nowMs - fold.openTurnStart)
      }
    }
    return {
      sessionId,
      calls,
      turns,
      durationMs,
      totalTokens,
      localTokens,
      localShare,
      cloudSpend,
      avoidedCost,
      unpricedCount,
      unpricedTokens,
      models,
      dailyBudget: computeDailyBudget(book, {
        timeZone,
        emit: false,
        baseUrls,
        ...(excludeAgents ? { excludeSessions: excluded } : {}),
      }),
      ...(syncIncomplete ? { incomplete: true } : {}),
    }
  }

  async function usageBudgetStatus({ timeZone } = {}) {
    const opened = disposed ? memoryLedger() : await openLedger().catch(() => memoryLedger())
    const book = (disposed || opened !== ledger) ? memoryLedger() : opened
    return computeDailyBudget(book, { timeZone, emit: false })
  }

  // DS Bot tags the requests it makes outside a Session with the Session they serve.
  const tags = new WeakMap()
  const tagUsage = (messages, tag) => {
    if (messages !== null && typeof messages === 'object') tags.set(messages, tag)
    return messages
  }
  const carryUsageTag = (from, to) => {
    const tag = from !== null && typeof from === 'object' ? tags.get(from) : undefined
    if (tag !== undefined) tagUsage(to, tag)
  }
  // DS Bot's own requests name the Session they serve, as some routes require, so
  // `sessionId` alone does not make a request that Session's own round; the tag does.
  const ownRequest = options => tags.has(options?.messages)
  // Owner and group use are journaled with the call itself: a Bot or room that
  // is deleted before the first scan still leaves its calls under its own name.
  const journaled = new Map()
  const rememberJournaled = (sessionId, entry) => {
    if (journaled.has(sessionId)) journaled.delete(sessionId)
    else if (journaled.size >= JOURNALED_MAX) journaled.delete(journaled.keys().next().value)
    journaled.set(sessionId, entry)
  }
  const journal = (book, sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    const rev = currentOwnershipRev()
    const cached = journaled.get(sessionId)
    if (cached !== undefined && cached.rev === rev && cached.listedVersion === listedVersion) return
    const snapshot = ownershipSnapshot()
    let owner = snapshot.owners.get(sessionId)
    if (owner === undefined && snapshot.parents.has(sessionId)) {
      let root = sessionId
      for (let depth = 0; snapshot.parents.has(root) && depth < 32; depth += 1) root = snapshot.parents.get(root)
      owner = snapshot.owners.get(root) ?? (typeof book.owner === 'function' ? book.owner(root) : book.owners().get(root))
    }
    let stamp = cached?.stamp
    if (owner !== undefined && owner.name !== '') {
      const nextStamp = `${owner.owner}\n${owner.name}`
      if (stamp !== nextStamp) {
        stamp = nextStamp
        book.setOwner(sessionId, owner)
      }
    }
    let group = cached?.group === true
    if (!group && snapshot.groupSessions.has(sessionId)) {
      group = true
      book.setKind(sessionId, 'group')
    }
    rememberJournaled(sessionId, { rev, listedVersion, stamp, group })
  }
  // Plain Session requests skip the meter, so every caller notes its Session
  // here. The journal needs the team state and the ledger; both load behind
  // the request, and `journaled` keeps the repeat calls from writing again.
  const noteSession = (sessionId) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    const cached = journaled.get(sessionId)
    if (ledger !== undefined && rt.hasLoaded?.() !== false && cached !== undefined && cached.rev === currentOwnershipRev() && cached.listedVersion === listedVersion) return
    void (async () => {
      await rt.load()
      if (disposed) return
      const book = ledger ?? await openLedger().catch(() => undefined)
      if (disposed || book === undefined) return
      try { journal(book, sessionId) } catch (error) { rt.warn('ds-bot: usage could not journal %s: %s', sessionId, error) }
    })()
  }
  let liveWritesSinceCheckpoint = 0
  function record({ sessionId, kind, provider, model, usage }) {
    if (disposed) return
    noteSession(sessionId)
    const row = { key: `live:${randomUUID()}`, session: sessionId ?? '', time: Date.now(), provider: provider ?? '', model: model ?? '', kind, ...tokensOf(usage) }
    if (ledger !== undefined) {
      try {
        ledger.add(row)
        liveWritesSinceCheckpoint += 1
        if (liveWritesSinceCheckpoint >= WAL_CHECKPOINT_WRITES) {
          liveWritesSinceCheckpoint = 0
          ledger.checkpoint?.()
        }
        scheduleBudgetCheck(sessionId)
      } catch (error) { rt.warn('ds-bot: usage could not record a call: %s', error) }
      return
    }
    early.push(row)
    void openLedger().catch(() => {})
    scheduleBudgetCheck(sessionId)
  }

  // A request listener that rewrites a request starts it over, so the same usage chunk
  // can pass here twice; it counts once.
  const counted = new WeakSet()
  // Handoff notes and steward decisions keep their own wire `purpose` so gateways
  // that intercept compaction checkpoints never reject them (#2884), while still
  // metering under `'compaction'` ("Compaction and handoff") without tagging
  // conversation-faithful notes as `ownRequest` (which would bypass `images.js`).
  const meterKindOf = (tag, purpose) => (
    tag?.kind ?? (purpose === 'handoff' || purpose === 'steward' ? 'compaction' : (purpose ?? 'other'))
  )
  // A Session's own requests are in its log; every other request is metered here.
  // This is the last `llm/stream` listener, so a Session request seen here carries
  // every hook's rewrite (only the adapter's own projection follows): its prompt
  // prefix is noted for cache-retention evidence.
  ctx.on('llm/stream', (options, next) => {
    if (disposed) return next()
    const tag = tags.get(options.messages)
    const logicalSessionId = rt.originalSessionId?.(options) ?? options.sessionId
    if (tag === undefined && logicalSessionId !== undefined && options.purpose === undefined) {
      noteSession(logicalSessionId)
      idleUnloadedSessions.delete(logicalSessionId)
      const liveSeq = serviceOf(ctx, 'sessions')?.get?.(logicalSessionId)?.seq
      prefixTracker.noteSentRequest(
        logicalSessionId,
        options,
        liveSeq !== undefined ? { atSeq: liveSeq, owner: sendOwner } : { owner: sendOwner },
      )
      return next()
    }
    return (async function* meter() {
      let usage
      let flushed = false
      const entry = {
        flush(target) {
          if (flushed || usage === undefined) return
          flushed = true
          const row = {
            key: `live:${randomUUID()}`,
            session: tag?.sessionId ?? logicalSessionId ?? '',
            time: Date.now(),
            provider: options.provider ?? '',
            model: options.model ?? '',
            kind: meterKindOf(tag, options.purpose),
            ...tokensOf(usage),
          }
          try { target.add(row) } catch (error) { rt.warn('ds-bot: usage could not record a call: %s', error) }
        },
      }
      activeMeters.add(entry)
      try {
        for await (const chunk of next()) {
          if (chunk?.type === 'usage' && chunk.usage && typeof chunk === 'object' && !counted.has(chunk)) {
            counted.add(chunk)
            usage = chunk.usage
          }
          yield chunk
        }
      } finally {
        activeMeters.delete(entry)
        if (!flushed && usage !== undefined) {
          flushed = true
          record({ sessionId: tag?.sessionId ?? logicalSessionId, kind: meterKindOf(tag, options.purpose), provider: options.provider, model: options.model, usage })
        }
      }
    })()
  })

  // Incrementally sync each completed turn into usage.sqlite so live views and
  // diagnostics are not skewed by real-time `memory` rows waiting on a manual scan.
  const scheduleTurnSync = (sessionId, address = { kind: 'session', sessionId }) => {
    if (disposed || rt.readOnly?.() !== undefined || typeof sessionId !== 'string' || sessionId === '') return
    const hasReader = typeof optionalService('sessionQuery')?.observeSession === 'function'
      || (typeof ctx.sessionController?.projections === 'function' && hasSessionEventsReader(ctx.sessionController))
    if (!hasReader) return
    if (unreadable.has(sessionId)) return
    if (scanning !== undefined) {
      const existing = turnSyncTimers.get(sessionId)
      if (existing !== undefined) {
        clearTimeout(existing)
        turnSyncTimers.delete(sessionId)
      }
      deferredTurnSyncs.set(sessionId, address)
      return
    }
    if (turnSyncing.has(sessionId)) {
      turnSyncPending.set(sessionId, address)
      return
    }
    const existing = turnSyncTimers.get(sessionId)
    if (existing !== undefined) clearTimeout(existing)
    const run = async () => {
      turnSyncTimers.delete(sessionId)
      if (disposed || rt.readOnly?.() !== undefined || unreadable.has(sessionId)) return
      if (scanning !== undefined) {
        deferredTurnSyncs.set(sessionId, address)
        return
      }
      if (turnSyncing.has(sessionId)) {
        turnSyncPending.set(sessionId, address)
        return
      }
      turnSyncing.add(sessionId)
      const abortSignal = turnSyncAbort.signal
      try {
        await rt.load()
        if (disposed || rt.readOnly?.() !== undefined) return
        if (scanning !== undefined) {
          deferredTurnSyncs.set(sessionId, address)
          return
        }
        const book = await openLedger().catch(() => undefined)
        if (disposed || rt.readOnly?.() !== undefined || book === undefined || book !== ledger) return
        if (scanning !== undefined) {
          deferredTurnSyncs.set(sessionId, address)
          return
        }
        try { journal(book, sessionId) } catch { /* best-effort owner journaling */ }
        const signal = AbortSignal.any([AbortSignal.timeout(PAGE_TIMEOUT_MS), abortSignal])
        const gen = sessionGenOf(sessionId)
        let conflicted = false
        await scanSession(book, address, undefined, undefined, signal, undefined, (entry) => {
          if (disposed || book !== ledger) return
          if (sessionGenOf(entry.session) !== gen) {
            conflicted = true
            return
          }
          book.commit(entry.session, entry)
          bumpSessionGen(entry.session)
        })
        if (conflicted && !disposed) turnSyncPending.set(sessionId, address)
        scheduleBudgetCheck(sessionId, address.kind === 'subagent' ? address.parentSessionId : undefined)
      } catch {
        // If scan() aborted this turn sync or is in flight, defer and replay once scan() finishes
        // so new turn events, usage-updated notifications, and daily budget alerts are never dropped.
        if (!disposed && rt.readOnly?.() === undefined && (abortSignal.aborted || scanning !== undefined)) {
          deferredTurnSyncs.set(sessionId, address)
        }
      } finally {
        turnSyncing.delete(sessionId)
        const pendingAddress = turnSyncPending.get(sessionId)
        if (!disposed && pendingAddress !== undefined) {
          turnSyncPending.delete(sessionId)
          if (scanning !== undefined) deferredTurnSyncs.set(sessionId, pendingAddress)
          else scheduleTurnSync(sessionId, pendingAddress)
        }
      }
    }
    const timer = setTimeout(() => { void run() }, turnSyncDelayMs)
    timer.unref?.()
    turnSyncTimers.set(sessionId, timer)
  }
  ctx.on?.('session/event', (session, event) => {
    if (typeof session?.id !== 'string' || session.id === '') return
    deletedSessions.delete(session.id)
    // When a step or turn ends, every request it sent has either logged its answer
    // (the answer consumed its noted send) or settled without one; reclaim the
    // pending prefix digests of those failed requests at once instead of letting
    // them sit in memory until some later answer happens to arrive. Settlement
    // follows the causal step lifecycle, not the wall clock, so a stepped-back
    // clock cannot strand a send stamped in the future.
    if (event?.type === 'step/end' || event?.type === 'turn/end') {
      prefixTracker.settleSentRequests(session.id, event.time)
      const isSubagent = session.origin === 'subagent' || session.header?.origin === 'subagent'
      if (isSubagent) {
        const parentSessionId = (typeof session.header?.parentSession === 'string' && session.header.parentSession !== '')
          ? session.header.parentSession
          : (typeof session.parentSessionId === 'string' && session.parentSessionId !== '' ? session.parentSessionId : undefined)
        if (parentSessionId !== undefined) {
          scheduleTurnSync(session.id, { kind: 'subagent', parentSessionId, childSessionId: session.id, mode: 'unknown' })
        }
      } else {
        scheduleTurnSync(session.id)
      }
    }
  })

  const offRoomMemberDropped = rt.onRoomMemberDropped?.(({ roomId, sessionIds } = {}) => {
    if (typeof roomId !== 'string' || roomId === '' || !Array.isArray(sessionIds) || sessionIds.length === 0) return
    let set = formerRoomSessions.get(roomId)
    if (!set) {
      set = new Set()
      formerRoomSessions.set(roomId, set)
    }
    const valid = []
    for (const id of sessionIds) {
      if (typeof id === 'string' && id !== '') {
        trackBounded(set, id)
        valid.push(id)
      }
    }
    if (valid.length > 0 && ledger !== undefined && rt.readOnly?.() === undefined) {
      try { ledger.saveRoomSessions?.(roomId, valid) } catch { /* non-blocking */ }
    }
  })

  // Pending request digests leave with a Session that no longer answers in memory.
  // How much of the tiny evidence goes with it depends on why it left: only a
  // recoverable idle unload (which fires `onSessionReleased('idle-unload')` before
  // `handle.dispose()`) or an Agent restart under a still-live Session preserves the
  // answered baseline across reload; ordinary `session/disposed`, archiving, deletion,
  // retirement, and part replacement release the entire entry.
  rt.onSessionReleased?.((sessionId, { reason } = {}) => {
    if (reason === 'idle-unload') {
      trackBounded(idleUnloadedSessions, sessionId)
      prefixTracker.clearPendingSentRequests(sessionId)
    } else {
      idleUnloadedSessions.delete(sessionId)
      prefixTracker.releaseSentRequests(sessionId)
    }
  })
  ctx.on?.('session-manager/session-deleted', ({ sessionId } = {}) => {
    if (typeof sessionId === 'string' && sessionId !== '') {
      trackBounded(deletedSessions, sessionId)
      const nextListed = listed.filter(item => item.sessionId !== sessionId)
      if (nextListed.length !== listed.length) {
        listed = nextListed
        listPublishSeq += 1
        listedVersion += 1
        ownershipCache = undefined
      }
    }
    idleUnloadedSessions.delete(sessionId)
    prefixTracker.releaseSentRequests(sessionId)
  })
  ctx.on?.('session/disposed', (session) => {
    const id = session?.id
    if (typeof id !== 'string' || id === '') return
    if (idleUnloadedSessions.delete(id)) {
      prefixTracker.clearPendingSentRequests(id)
    } else {
      prefixTracker.releaseSentRequests(id)
    }
  })
  ctx.on?.('agent/disposed', ({ agent } = {}) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string' || id === '') return
    const liveSession = serviceOf(ctx, 'sessions')?.get?.(id) !== undefined
    if (idleUnloadedSessions.has(id) || liveSession) {
      prefixTracker.clearPendingSentRequests(id)
    } else {
      prefixTracker.releaseSentRequests(id)
    }
  })

  // Read-only per-session/provider totals for one UTC calendar day, omitting model
  // names so anonymous telemetry can aggregate coarse provider traffic safely.
  async function usageDayRows(dayUtc) {
    if (disposed || typeof dayUtc !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(dayUtc)) return []
    const startMs = Date.parse(`${dayUtc}T00:00:00Z`)
    if (!Number.isFinite(startMs)) return []
    const startSlot = Math.floor(startMs / SLOT_MS)
    const endSlot = startSlot + Math.round(86_400_000 / SLOT_MS)
    let book
    try {
      const opened = await openLedger()
      if (disposed || opened !== ledger) return []
      book = opened
    } catch {
      return []
    }
    const stored = book.owners()
    const snapshot = ownershipSnapshot()
    const live = liveOwnersWithStored(snapshot, stored)
    const rows = book.groupsInSlots(startSlot, endSlot)
    return rows.map((row) => {
      const found = live.get(row.session) ?? stored.get(row.session)
      return {
        session: row.session,
        owner: found?.owner ?? '',
        provider: row.provider,
        input: row.input,
        cacheRead: row.cacheRead,
        cacheWrite: row.cacheWrite,
        output: row.output,
        calls: row.calls,
      }
    })
  }

  // A request DS Bot makes of a local agent CLI outside the model stream.
  const recordUsage = entry => record(entry)
  const checkpointUsageLedger = opts => (disposed ? undefined : ledger?.checkpoint?.(opts))
  Object.assign(rt, {
    usageView,
    sessionUsage,
    usageBudgetStatus,
    currentBudgetAlert,
    resetBudgetAlert,
    usageDayRows,
    tagUsage,
    carryUsageTag,
    ownRequest,
    recordUsage,
    checkpointUsageLedger,
  })
}
