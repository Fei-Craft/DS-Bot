// Shared per-session Classic reply feedback state machine, parameterized by an async
// RPC loader so eager lazy-wrapper callers and direct classic-feedback-state callers
// execute one implementation with identical error handling.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'

/**
 * Manages per-session classic reply feedback state, serialized CAS mutations, and
 * version-conflict reconciliation for a single Classic Agent session.
 */
export function useSessionFeedbackState(sessionId, enabled, loadRpc) {
  const [available, setAvailable] = useState(false)
  const [items, setItems] = useState(() => new Map())
  const [pendingIds, setPendingIds] = useState(() => new Set())
  const itemsRef = useRef(items)
  const queuesRef = useRef(new Map())
  const sessionRef = useRef(sessionId)
  sessionRef.current = sessionId

  useEffect(() => {
    const empty = new Map()
    itemsRef.current = empty
    setAvailable(false)
    setItems(empty)
    setPendingIds(new Set())
    queuesRef.current.clear()
    if (!enabled || !sessionId) return undefined
    let alive = true
    void Promise.resolve()
      .then(() => loadRpc())
      .then(mod => mod.listSessionFeedbackRpc(sessionId))
      .then((res) => {
        if (!alive) return
        itemsRef.current = res.items
        setAvailable(res.available)
        setItems(res.items)
      })
      .catch(() => { if (alive) setAvailable(false) })
    return () => { alive = false }
  }, [sessionId, enabled, loadRpc])

  const enqueue = useCallback((messageId, fn, fallbackMessage) => {
    const prev = queuesRef.current.get(messageId) ?? Promise.resolve()
    const run = prev.catch(() => {}).then(async () => {
      if (sessionRef.current !== sessionId) return { ok: false, stale: true }
      setPendingIds(set => new Set(set).add(messageId))
      try {
        return await fn()
      } catch (failure) {
        if (sessionRef.current !== sessionId) return { ok: false, stale: true }
        const code = failure?.code
        const message = code && typeof failure?.message === 'string' && failure.message
          ? failure.message
          : fallbackMessage
        return {
          ok: false,
          ...(code ? { code } : {}),
          ...(message ? { message } : {}),
        }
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

  const updateItem = useCallback((messageId, item) => {
    const next = new Map(itemsRef.current)
    if (item) next.set(messageId, item)
    else next.delete(messageId)
    itemsRef.current = next
    setItems(next)
  }, [])

  const submit = useCallback((messageId, payload) => enqueue(messageId, async () => {
    const mod = await loadRpc()
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await mod.submitSessionFeedbackRpc(sessionId, messageId, payload, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.item) {
      updateItem(messageId, outcome.item)
    } else if (outcome.code === 'version-conflict') {
      updateItem(messageId, outcome.current)
    }
    return outcome
  }, t('Could not submit feedback')), [sessionId, enqueue, loadRpc, updateItem])

  const retract = useCallback((messageId) => enqueue(messageId, async () => {
    const mod = await loadRpc()
    const current = itemsRef.current.get(messageId) ?? null
    const outcome = await mod.retractSessionFeedbackRpc(sessionId, messageId, current)
    if (sessionRef.current !== sessionId) return { ok: false, stale: true }
    if (outcome.ok && outcome.absent) {
      updateItem(messageId, null)
    } else if (outcome.code === 'version-conflict') {
      updateItem(messageId, outcome.current)
    }
    return outcome
  }, t('Could not remove feedback')), [sessionId, enqueue, loadRpc, updateItem])

  return useMemo(
    () => ({ available, items, pendingIds, submit, retract }),
    [available, items, pendingIds, submit, retract],
  )
}
