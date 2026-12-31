// DSH's main view opens only a Session that its client list already holds; any other id
// throws `sessions.retain: unknown session`. A part the Host made a moment ago, or any part
// before the first list arrives, waits for the list; a newer navigation — through here or
// elsewhere — drops the wait. `begin`/`done` report that wait, so the caller can show the
// Session it asked for instead of leaving the previous one on screen.
// A Session that never arrives ends the wait as a failure instead of covering the
// conversation forever: the roster already knows its Bot lost it, or its deadline
// expires. `fail` gets the target, so the caller can offer a way out of it.

// Long enough for a Session the Host just made to reach the shell's list (a refresh or
// two), short enough that a Session gone from the library does not read as still opening.
export const OPENING_FAIL_MS = 10_000
const INITIAL_LIST_FAIL_MS = 30_000

export function listedOpener({ list, open, refresh, current, begin, done, fail, gone, waitMs = OPENING_FAIL_MS, schedule = setTimeout, clear = clearTimeout }) {
  let drop = () => {}
  let waitingTarget = null
  let rebind
  const resolveOptions = options => (typeof options === 'function' ? options() : options) ?? {}
  return (target, options) => {
    // Re-requesting the Session we are already waiting for keeps the wait and its
    // cover steady instead of tearing them down and flashing them back in. Once a wait
    // has failed, `waitingTarget` is cleared so clicking the same target retries.
    if (waitingTarget === target) {
      if (options !== undefined) rebind?.(options)
      return
    }
    const initialOptions = resolveOptions(options)
    let { navigation, mayRestore = false } = initialOptions
    if (navigation?.aborted) return
    drop()
    drop = () => {}
    if (current?.() === target) return
    const listed = () => list.getSnapshot().byId?.[target] !== undefined
    if (listed()) { open(target); return }
    let from = current?.()
    const initialListPending = () => {
      const snapshot = list.getSnapshot()
      return snapshot.phase === 'pending' && snapshot.state !== 'error'
    }
    let waitingForInitialList = initialOptions.waitForInitialList === true && initialListPending()
    waitingTarget = target
    begin?.(target)
    let state = 'waiting'
    let timer
    let off = () => {}
    const clearTimer = () => {
      if (timer !== undefined) { clear(timer); timer = undefined }
    }
    const unsubscribe = () => {
      const fn = off
      off = () => {}
      fn()
    }
    // Every wait settles once: opened, dismissed by another navigation (through here or
    // via the native shell), or taken over by a newer wait. Entering the failed state stops
    // the deadline timer and clears `waitingTarget` (so clicking the same target retries),
    // while keeping the list listener so external navigation lifts the cover and a Session
    // that arrives late still opens.
    const settle = () => {
      if (state === 'settled') return false
      state = 'settled'
      if (waitingTarget === target) waitingTarget = null
      drop = () => {}
      rebind = undefined
      clearTimer()
      unsubscribe()
      unbindNavigation()
      done?.(target)
      return true
    }
    const onNavigation = () => { settle() }
    const unbindNavigation = () => navigation?.removeEventListener('abort', onNavigation)
    const bindNavigation = () => {
      if (navigation?.aborted) { settle(); return false }
      navigation?.addEventListener('abort', onNavigation, { once: true })
      return true
    }
    const failWait = (reason) => {
      if (state !== 'waiting') return false
      state = 'failed'
      if (waitingTarget === target) waitingTarget = null
      rebind = undefined
      clearTimer()
      unbindNavigation()
      if (fail?.(target, reason) === false) settle()
      return true
    }
    const armTimeout = (ms) => {
      clearTimer()
      timer = schedule(() => {
        if (state !== 'waiting' || listed()) return
        failWait('timeout')
      }, ms)
    }
    const finishInitialWait = () => {
      if (state !== 'waiting' || !waitingForInitialList) return
      waitingForInitialList = false
      armTimeout(waitMs)
    }
    drop = () => { settle() }
    rebind = (next) => {
      unbindNavigation()
      // Beginning a new layout navigation synchronously aborts the old one.
      const nextOptions = resolveOptions(next)
      navigation = nextOptions.navigation
      mayRestore = nextOptions.mayRestore === true
      bindNavigation()
    }
    off = list.subscribe(() => {
      if (navigation?.aborted) { settle(); return }
      const now = current?.()
      if (now === target) { settle(); return }
      // Clearing `from` (e.g. an archived earlier part during a part switch) is not a
      // navigation elsewhere; only landing on another real Session drops the wait.
      if (now !== undefined && now !== from) {
        // DSH restores a saved view without emitting a navigation abort.
        if (from === undefined && mayRestore && navigation) from = now
        else { settle(); return }
      }
      if (!listed()) {
        if (waitingForInitialList && !initialListPending()) finishInitialWait()
        return
      }
      if (settle()) open(target)
    })
    if (!bindNavigation()) return
    if (gone?.(target) === true) { failWait('missing'); return }
    armTimeout(waitingForInitialList ? Math.max(waitMs, INITIAL_LIST_FAIL_MS) : waitMs)
    if (waitingForInitialList && refresh) {
      // Some DSH list projections hide pull errors. A settled refresh without
      // a baseline still gets the normal grace period and a retryable failure.
      void Promise.resolve().then(refresh).then(finishInitialWait, finishInitialWait)
    } else {
      refresh?.()
    }
  }
}
