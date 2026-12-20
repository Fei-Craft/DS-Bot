// Shared per-session Classic reply feedback state machine, parameterized by an async
// RPC loader so eager lazy-wrapper callers and direct classic-feedback-state callers
// execute one implementation with identical error handling.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'

/**
 * Manages per-session classic reply feedback state, serialized CAS mutations, and
 * version-conflict reconciliation for a single Classic Agent session.
 */
export function useSessionFeedbackState(sessionId, enabled, loadRpc) {
  const [available, setAvailable] = useState(false)
  const [items, setItems] = useState(() => new Map())
  const [pendingIds, setPendingIds] = useState(() => new Set())
  const itemsRef = useRef(items)
  itemsRef.current = items
  const queuesRef = useRef(new Map())
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    setItems(new Map())
    setPendingIds(new Set())
    queuesRef.current.clear()
    if (!enabled || !sessionId) {
      setAvailable(false)
      return undefined
    }
    let alive = true
    void Promise.resolve()
      .then(() => loadRpc())
      .then(mod => mod.listSessionFeedbackRpc(sessionId))
      .then((res) => {
        if (!alive) return
        setAvailable(res.available)
        setItems(res.items)
      })
      .catch(() => { if (alive) setAvailable(false) })
    return () => { alive = false }
  }, [sessionId, enabled, loadRpc])

  const enqueue = useCallback((messageId, fn) => {
    const prev = queuesRef.current.get(messageId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(async () => {
      setPendingIds(set => new Set(set).add(messageId))
      try {
        return await fn()
      } finally {
        if (sessionRef.current === sessionId) {
          setPendingIds((set) => {
            const next = new Set(set)
            next.delete(messageId)
            return next
          })
        }
      }
    })
    queuesRef.current.set(messageId, run)
    return run
  }, [sessionId])

  const reconcileConflict = useCallback((messageId, current) => {
    setItems((prev) => {
      const next = new Map(prev)
      if (current) next.set(messageId, current)
      else next.delete(messageId)
      return next
    })
  }, [])

  const submit = useCallback((messageId, payload) => enqueue(messageId, async () => {
    const mod = await loadRpc()
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await mod.submitSessionFeedbackRpc(sessionId, messageId, payload, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.item) {
      setItems((prev) => {
        const next = new Map(prev)
        next.set(messageId, outcome.item)
        return next
      })
    } else if (outcome.code === 'version-conflict') {
      reconcileConflict(messageId, outcome.current)
    }
    return outcome
  }), [sessionId, enqueue, loadRpc, reconcileConflict])

  const retract = useCallback((messageId) => enqueue(messageId, async () => {
    const mod = await loadRpc()
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await mod.retractSessionFeedbackRpc(sessionId, messageId, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.absent) {
      setItems((prev) => {
        const next = new Map(prev)
        next.delete(messageId)
        return next
      })
    } else if (outcome.code === 'version-conflict') {
      reconcileConflict(messageId, outcome.current)
    }
    return outcome
  }), [sessionId, enqueue, loadRpc, reconcileConflict])

  return useMemo(
    () => ({ available, items, pendingIds, submit, retract }),
    [available, items, pendingIds, submit, retract],
  )
}
