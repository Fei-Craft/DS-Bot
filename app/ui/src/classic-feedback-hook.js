// Shared per-session Classic reply feedback React hook, parameterized by an async
// controller loader so eager lazy-wrapper callers and direct classic-feedback-state
// callers share one lifecycle implementation while keeping the CAS queue lazy.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'

const EMPTY_STATE = Object.freeze({ available: false, items: new Map(), pendingIds: new Set() })
const EMPTY_OWNED = Object.freeze({ id: null, enabled: false, load: null, state: EMPTY_STATE })

/**
 * Connects a React component to a per-session classic feedback controller loaded
 * on demand via `loadController`, resetting state synchronously on session switches.
 */
export function useSessionFeedbackState(sessionId, enabled, loadController) {
  const [owned, setOwned] = useState(EMPTY_OWNED)
  const slotRef = useRef(null)
  const genRef = useRef(0)
  const liveRef = useRef({ id: sessionId, enabled })

  useLayoutEffect(() => {
    liveRef.current = { id: sessionId, enabled }
  }, [sessionId, enabled])

  useEffect(() => {
    setOwned(EMPTY_OWNED)
    const gen = ++genRef.current
    const slot = { id: sessionId, enabled, load: loadController, gen, ctrl: null, ready: null, startLoad: null }
    slotRef.current = slot
    if (!enabled || !sessionId) return undefined
    let alive = true
    slot.startLoad = () => {
      const p = Promise.resolve()
        .then(loadController)
        .then(mod => (alive ? (slot.ctrl = mod.createSessionFeedbackController(sessionId, next => alive && setOwned({ id: sessionId, enabled, load: loadController, state: next }))) : null))
        .catch(() => {
          if (alive) {
            if (slot.ready === p) slot.ready = null
            setOwned(EMPTY_OWNED)
          }
          return null
        })
      slot.ready = p
      return p
    }
    slot.startLoad()
    return () => {
      alive = false
      genRef.current += 1
      slot.ctrl?.dispose()
      slot.ctrl = slot.ready = slot.startLoad = null
    }
  }, [sessionId, enabled, loadController])

  const run = useCallback(async (method, fallback, a, b) => {
    const slot = slotRef.current
    const stale = () => !liveRef.current.enabled || !liveRef.current.id || liveRef.current.id !== sessionId || genRef.current !== slot?.gen
    if (stale() || slot.id !== sessionId || slot.enabled !== enabled || slot.load !== loadController) {
      return { ok: false, stale: true }
    }
    const ctrl = slot.ctrl ?? await (slot.ready ?? slot.startLoad?.())
    if (stale()) return { ok: false, stale: true }
    return ctrl ? ctrl[method](a, b) : { ok: false, message: fallback }
  }, [sessionId, enabled, loadController])

  const submit = useCallback((id, payload) => run('submit', t('Could not submit feedback'), id, payload), [run])
  const retract = useCallback(id => run('retract', t('Could not remove feedback'), id), [run])
  const state = owned.id === sessionId && owned.enabled === enabled && owned.load === loadController ? owned.state : EMPTY_STATE

  return useMemo(() => ({ ...state, submit, retract }), [state, submit, retract])
}
