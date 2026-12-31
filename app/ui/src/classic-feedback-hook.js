// Shared per-session Classic reply feedback React hook, parameterized by an async
// controller loader so eager lazy-wrapper callers and direct classic-feedback-state
// callers share one lifecycle implementation while keeping the CAS queue lazy.
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'

const freeze = Object.freeze
const roErr = () => { throw new TypeError() }
const ro = (c, k) => {
  c[k] = c.delete = c.clear = roErr
  return freeze(c)
}
const EMPTY_STATE = freeze({
  available: false,
  items: ro(new Map(), 'set'),
  pendingIds: ro(new Set(), 'add'),
})
const STALE = freeze({ ok: false, stale: true })

/**
 * Connects a React component to a per-session classic feedback controller loaded
 * on demand via `loadController`, resetting state synchronously on session switches.
 */
export function useSessionFeedbackState(sessionId, enabled, loadController) {
  const [owned, setOwned] = useState(null)
  const slotRef = useRef(null)
  const genRef = useRef(0)
  const liveRef = useRef({ id: sessionId, enabled, load: loadController })

  useLayoutEffect(() => {
    liveRef.current = { id: sessionId, enabled, load: loadController }
    return () => { liveRef.current = {} }
  }, [sessionId, enabled, loadController])

  useEffect(() => {
    setOwned(null)
    const gen = ++genRef.current
    const slot = { id: sessionId, enabled, load: loadController, gen }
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
            setOwned(null)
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

  const sameOwner = entry => entry && entry.id === sessionId && entry.enabled === enabled && entry.load === loadController

  const run = useCallback(async (method, fallback, a, b) => {
    const slot = slotRef.current
    const stale = () => {
      const live = liveRef.current
      return !live.enabled || !live.id || !sameOwner(live) || genRef.current !== slot?.gen
    }
    if (stale() || !sameOwner(slot)) return STALE
    const ctrl = slot.ctrl ?? await (slot.ready ?? slot.startLoad?.())
    if (stale()) return STALE
    return ctrl ? ctrl[method](a, b) : { ok: false, message: fallback }
  }, [sessionId, enabled, loadController])

  const submit = useCallback((id, payload) => run('submit', t('Could not submit feedback'), id, payload), [run])
  const retract = useCallback(id => run('retract', t('Could not remove feedback'), id), [run])
  const state = sameOwner(owned) ? owned.state : EMPTY_STATE

  return useMemo(() => ({ ...state, submit, retract }), [state, submit, retract])
}
