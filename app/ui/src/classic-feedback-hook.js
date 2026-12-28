// Shared per-session Classic reply feedback React hook, parameterized by an async
// controller loader so eager lazy-wrapper callers and direct classic-feedback-state
// callers share one lifecycle implementation while keeping the CAS queue lazy.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'

const EMPTY_STATE = Object.freeze({ available: false, items: new Map(), pendingIds: new Set() })

/**
 * Connects a React component to a per-session classic feedback controller loaded
 * on demand via `loadController`, resetting state synchronously on session switches.
 */
export function useSessionFeedbackState(sessionId, enabled, loadController) {
  const [state, setState] = useState(EMPTY_STATE)
  const ctrlRef = useRef(null)
  const readyRef = useRef(null)
  const idRef = useRef(sessionId)
  idRef.current = sessionId

  useEffect(() => {
    setState(EMPTY_STATE)
    ctrlRef.current = readyRef.current = null
    if (!enabled || !sessionId) return undefined
    let alive = true
    let ctrl = null
    const ready = Promise.resolve()
      .then(loadController)
      .then(mod => (alive ? (ctrlRef.current = ctrl = mod.createSessionFeedbackController(sessionId, next => alive && setState(next))) : null))
      .catch(() => (alive && setState(EMPTY_STATE), null))
    readyRef.current = ready
    return () => {
      alive = false
      ctrl?.dispose()
      if (ctrl && ctrlRef.current === ctrl) ctrlRef.current = null
      if (readyRef.current === ready) readyRef.current = null
    }
  }, [sessionId, enabled, loadController])

  const run = useCallback(async (method, fallback, a, b) => {
    const ctrl = ctrlRef.current ?? await readyRef.current
    if (idRef.current !== sessionId) return { ok: false, stale: true }
    return ctrl ? ctrl[method](a, b) : { ok: false, message: fallback }
  }, [sessionId])

  const submit = useCallback((id, payload) => run('submit', t('Could not submit feedback'), id, payload), [run])
  const retract = useCallback(id => run('retract', t('Could not remove feedback'), id), [run])

  return useMemo(() => ({ ...state, submit, retract }), [state, submit, retract])
}
