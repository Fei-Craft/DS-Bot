// Isolated external store for active session controls (todos, goal, mode, effort, etc.).
// Keeps 250ms live/revision polling updates out of the root App render cycle and
// guards against out-of-order RPC responses with a monotonic fetch sequence number.

export const NO_CONTROLS_SUBSCRIBE = () => () => {}

export function sessionControlsEqual(a, b) {
  if (Object.is(a, b)) return true
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i += 1) {
      if (!sessionControlsEqual(a[i], b[i])) return false
    }
    return true
  }
  if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false
  if (a instanceof Date) return a.getTime() === b.getTime()
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length) return false
  for (let i = 0; i < keysA.length; i += 1) {
    const key = keysA[i]
    if (!Object.hasOwn(b, key)) return false
    if (!sessionControlsEqual(a[key], b[key])) return false
  }
  return true
}

// Reuse unchanged top-level field references (e.g. `todos`, `goal`) so slice subscribers
// stay referentially stable when unrelated control fields update during streaming.
export function stabilizeSessionControls(prev, next) {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object' || Array.isArray(prev) || Array.isArray(next)) {
    return next
  }
  let reused = false
  const out = {}
  for (const key of Object.keys(next)) {
    const nextVal = next[key]
    if (Object.hasOwn(prev, key) && sessionControlsEqual(prev[key], nextVal)) {
      out[key] = prev[key]
      if (prev[key] !== nextVal) reused = true
    } else {
      out[key] = nextVal
    }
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
    const prevValue = snapshot.sessionId === sessionId ? snapshot.value : null
    const resolved = typeof next === 'function' ? next(prevValue) : next
    const nextValue = resolved ?? null
    if (snapshot.sessionId === sessionId && sessionControlsEqual(prevValue, nextValue)) {
      return false
    }
    const stabilized = snapshot.sessionId === sessionId
      ? stabilizeSessionControls(prevValue, nextValue)
      : nextValue
    snapshot = { sessionId, value: stabilized }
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
