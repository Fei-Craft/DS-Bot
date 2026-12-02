// The group activity bar and each round's replies read the same `room-progress`
// answer: one timer per group Session, however many components subscribe. A
// subscriber that mounts later reads the last answer at once, so leaving a chat
// and coming back does not start the bar from nothing.
import { useEffect, useState } from 'react'

export const FAST_MS = 1000
export const QUIET_AFTER_MS = 30_000
export const QUIET_MS = 5_000
export const HIDDEN_MIN_MS = 5_000
export const MAX_MS = 30_000

// How long to wait before the next poll. A quiet group (no speaking change for
// 30 s) drops to one poll every 5 s; a hidden page never polls faster than that;
// a failing host backs off up to 30 s.
export function roomProgressDelay({ hidden = false, quietMs = 0, failures = 0 } = {}) {
  let base = FAST_MS
  if (failures > 0) base = Math.min(FAST_MS * 2 ** failures, MAX_MS)
  else if (quietMs >= QUIET_AFTER_MS) base = QUIET_MS
  return hidden ? Math.max(HIDDEN_MIN_MS, base) : base
}

const EMPTY = { entries: [], ok: true }
const stores = new Map()

// A round's rows are the reply lines `GroupReplies` draws. Their identity is the
// book sequence, and a row that is still being written shows up as a longer text,
// so both go into the fingerprint: a member that posts while its activity phrase
// holds still (no reasoning, or reasoning already at its cap) still wakes the
// subscribers instead of freezing until the next status change.
function repliesKey(replies) {
  if (!Array.isArray(replies)) return ''
  const parts = []
  for (const row of replies) {
    const seq = row?.roomSeq ?? row?.seq
    const files = Array.isArray(row?.files) ? row.files.length : 0
    const changes = Array.isArray(row?.changes) ? row.changes.length : 0
    parts.push(`${seq ?? ''}:${typeof row?.text === 'string' ? row.text.length : 0}:${files}:${changes}`)
  }
  return parts.join(',')
}

function snapshotOf(sessionId) {
  return stores.get(sessionId)?.snapshot ?? EMPTY
}

function createStore(actions, sessionId) {
  const listeners = new Set()
  const store = {
    sessionId,
    refs: 0,
    entries: EMPTY.entries,
    ok: true,
    snapshot: EMPTY,
    seen: '',
    lastChangeAt: Date.now(),
    failures: 0,
    timer: 0,
    inFlight: false,
  }

  const publish = (changed) => {
    if (!changed) return
    store.snapshot = { entries: store.entries, ok: store.ok }
    for (const listener of listeners) listener(store.snapshot)
  }

  const apply = (result) => {
    const ok = Array.isArray(result)
    if (!ok) {
      store.failures += 1
      if (store.ok) { store.ok = false; publish(true) }
      return
    }
    store.failures = 0
    const key = JSON.stringify(result.map(entry => [entry?.callId, entry?.speaking, entry?.speakingInfo, repliesKey(entry?.replies)]))
    const changed = key !== store.seen
    if (changed) {
      store.seen = key
      store.entries = result
      store.lastChangeAt = Date.now()
    }
    const okChanged = !store.ok
    store.ok = true
    publish(changed || okChanged)
  }

  const schedule = () => {
    if (store.timer || store.refs === 0) return
    const idle = store.entries.every(entry => (entry?.speaking ?? []).length === 0)
    const quietMs = idle ? Date.now() - store.lastChangeAt : 0
    const hidden = typeof document !== 'undefined' && document.hidden === true
    store.timer = setTimeout(tick, roomProgressDelay({ hidden, quietMs, failures: store.failures }))
  }

  const tick = async () => {
    store.timer = 0
    if (store.refs === 0) return
    if (store.inFlight) { schedule(); return }
    store.inFlight = true
    let result
    try {
      result = await actions.roomProgress(sessionId)
    } catch {
      result = undefined
    }
    store.inFlight = false
    apply(result)
    schedule()
  }

  store.schedule = schedule
  store.tick = tick
  store.listeners = listeners
  return store
}

export function subscribeRoomProgress(actions, sessionId, listener, { replay = true } = {}) {
  let store = stores.get(sessionId)
  if (store === undefined) {
    store = createStore(actions, sessionId)
    stores.set(sessionId, store)
  }
  store.refs += 1
  store.listeners.add(listener)
  if (replay) listener(store.snapshot)
  if (store.refs === 1) {
    store.lastChangeAt = Date.now()
    void store.tick()
  }
  return () => {
    if (!store.listeners.delete(listener)) return
    store.refs -= 1
    if (store.refs > 0) return
    if (store.timer) {
      clearTimeout(store.timer)
      store.timer = 0
    }
    // Nobody is reading this group any more: drop the whole entry. Keeping it would
    // let a later visit replay a finished round — a second count that keeps running
    // and replies that are no longer there.
    if (stores.get(sessionId) === store) stores.delete(sessionId)
  }
}

// The group's roster changed (a message landed, someone joined): poll now and stay
// fast for the next 30 s instead of waiting out the quiet interval.
export function wakeRoomProgress(sessionId) {
  const store = stores.get(sessionId)
  if (store === undefined) return
  store.lastChangeAt = Date.now()
  if (store.timer) {
    clearTimeout(store.timer)
    store.timer = 0
  }
  if (store.refs > 0) void store.tick()
}

export function useRoomProgress(actions, sessionId, active = true) {
  const [snapshot, setSnapshot] = useState(() => snapshotOf(sessionId))
  useEffect(() => {
    if (!active || typeof sessionId !== 'string' || sessionId === '') return undefined
    setSnapshot(snapshotOf(sessionId))
    return subscribeRoomProgress(actions, sessionId, setSnapshot)
  }, [actions, sessionId, active])
  return active ? snapshot : EMPTY
}

// One member's full reasoning, asked for only when a chip is opened. Nothing here
// is kept after the answer: the caller shows it, then drops it.
export async function fetchRoomThinking(actions, sessionId, botId) {
  try {
    const result = await actions.roomProgress(sessionId, botId)
    return typeof result?.thinking === 'string' ? result.thinking : ''
  } catch {
    return ''
  }
}
