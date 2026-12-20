import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { deepEqual } from '../../../ds-bot/src/client/sources.js'

const THROTTLE_MS = 250
const NOOP_SUB = () => () => {}

function stabilize(prev, next) {
  if (!prev || !next || typeof prev !== 'object' || typeof next !== 'object' || Array.isArray(prev) || Array.isArray(next)) return next
  let reused = false
  const out = {}
  for (const key of Object.keys(next)) {
    const val = next[key]
    if (Object.hasOwn(prev, key) && deepEqual(prev[key], val)) {
      out[key] = prev[key]
      if (prev[key] !== val) reused = true
    } else {
      out[key] = val
    }
  }
  return reused ? out : next
}

export function createSessionControlsStore() {
  let snap = { sessionId: null, value: null }
  let seq = 0
  const listeners = new Set()
  const emit = () => { for (const fn of listeners) fn() }
  const apply = (sessionId, nextVal) => {
    const same = snap.sessionId === sessionId
    const prev = same ? snap.value : null
    if (same && deepEqual(prev, nextVal)) return false
    snap = { sessionId, value: same ? stabilize(prev, nextVal) : nextVal }
    emit()
    return true
  }
  return {
    subscribe: fn => (listeners.add(fn), () => { listeners.delete(fn) }),
    getSnapshot: () => snap,
    reset(sessionId) {
      seq += 1
      const id = sessionId ?? null
      if (snap.sessionId === id && snap.value === null) return false
      snap = { sessionId: id, value: null }
      emit()
      return true
    },
    beginFetch: sessionId => ({ seq: ++seq, sessionId: sessionId ?? null }),
    commitFetch: (token, val) => Boolean(token?.sessionId && token.seq === seq && val && snap.sessionId === token.sessionId && apply(token.sessionId, val)),
    update(sessionId, next) {
      if (!sessionId) return false
      seq += 1
      const prev = snap.sessionId === sessionId ? snap.value : null
      return apply(sessionId, (typeof next === 'function' ? next(prev) : next) ?? null)
    },
  }
}

export function useSessionControlsStore() {
  const ref = useRef(undefined)
  if (!ref.current) ref.current = createSessionControlsStore()
  return ref.current
}

export function useSessionControlsSlice(store, sessionId, field = null, enabled = true) {
  const get = useCallback(() => {
    if (!store || !enabled || !sessionId) return null
    const snap = store.getSnapshot()
    if (snap.sessionId !== sessionId) return null
    return field ? (snap.value?.[field] ?? null) : (snap.value ?? null)
  }, [store, sessionId, field, enabled])
  return useSyncExternalStore(store?.subscribe ?? NOOP_SUB, get, get)
}

export function useSessionControlsPoll(store, sessionId, actions, feed) {
  const sidRef = useRef(sessionId)
  sidRef.current = sessionId
  const update = useCallback((next) => {
    if (sessionId && sidRef.current === sessionId) store.update(sessionId, next)
  }, [sessionId, store])
  const fetchControls = useCallback(() => {
    if (!sessionId || typeof actions?.sessionControls !== 'function') return
    const target = sessionId
    const token = store.beginFetch(target)
    void Promise.resolve(actions.sessionControls(target))
      .then((val) => {
        if (sidRef.current === target && val) store.commitFetch(token, val)
      })
      .catch(() => {})
  }, [sessionId, actions, store])
  const fetchRef = useRef(fetchControls)
  fetchRef.current = fetchControls
  useEffect(() => {
    store.reset(sessionId)
    if (!sessionId) return undefined
    fetchRef.current()
    let timer = 0
    const off = feed?.on?.((event, data) => {
      if (event === 'hello' && data?.resumed !== true) {
        if (timer) { clearTimeout(timer); timer = 0 }
        fetchRef.current()
      } else if ((event === 'live' || event === 'revision') && !timer) {
        timer = setTimeout(() => { timer = 0; fetchRef.current() }, THROTTLE_MS)
      }
    })
    return () => {
      if (timer) clearTimeout(timer)
      off?.()
    }
  }, [sessionId, feed, store])
  return update
}
