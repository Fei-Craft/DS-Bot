// Isolated external store for active session controls (todos, goal, mode, effort, etc.).
// Keeps 250ms live/revision polling updates out of the root App render cycle and
// guards against out-of-order RPC responses with a monotonic fetch sequence number.

export const NO_CONTROLS_SUBSCRIBE = () => () => {}

export function sessionControlsEqual(a, b) {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  if (Array.isArray(a)) return a.length === b.length && a.every((item, i) => sessionControlsEqual(item, b[i]))
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (a instanceof Date) return a.getTime() === b.getTime()
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every(key => Object.hasOwn(b, key) && sessionControlsEqual(a[key], b[key]))
}

// Reuse unchanged top-level field references (e.g. `todos`, `goal`) so slice subscribers
// stay referentially stable when unrelated control fields update during streaming.
export function stabilizeSessionControls(prev, next) {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object' || Array.isArray(prev) || Array.isArray(next)) return next
  let reused = false
  const out = {}
  for (const [key, value] of Object.entries(next)) {
    const old = prev[key]
    const stable = Object.hasOwn(prev, key) && sessionControlsEqual(old, value)
    out[key] = stable ? old : value
    if (stable && old !== value) reused = true
  }
  return reused ? out : next
}

export function createSessionControlsStore(initialSessionId = null) {
  let snapshot = { sessionId: initialSessionId ?? null, value: null }
  let fetchSeq = 0
  const listeners = new Set()

  const emit = () => {
    for (const listener of listeners) listener()
  }

  const applyUpdate = (sessionId, next) => {
    if (!sessionId) return false
    const same = snapshot.sessionId === sessionId
    const prevValue = same ? snapshot.value : null
    const nextValue = (typeof next === 'function' ? next(prevValue) : next) ?? null
    if (same && sessionControlsEqual(prevValue, nextValue)) return false
    snapshot = { sessionId, value: same ? stabilizeSessionControls(prevValue, nextValue) : nextValue }
    emit()
    return true
  }

  return {
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    getSnapshot() {
      return snapshot
    },
    nextFetchSeq() {
      fetchSeq += 1
      return fetchSeq
    },
    reset(sessionId, { notify = true } = {}) {
      fetchSeq += 1
      const nextSessionId = sessionId ?? null
      if (snapshot.sessionId === nextSessionId && snapshot.value === null) return false
      snapshot = { sessionId: nextSessionId, value: null }
      if (notify) emit()
      return true
    },
    update(sessionId, next) {
      if (!sessionId || (snapshot.sessionId !== null && snapshot.sessionId !== sessionId)) return false
      fetchSeq += 1
      return applyUpdate(sessionId, next)
    },
    commitFetch(seq, sessionId, next) {
      if (seq !== fetchSeq || !sessionId || snapshot.sessionId !== sessionId) return false
      return applyUpdate(sessionId, next)
    },
  }
}
