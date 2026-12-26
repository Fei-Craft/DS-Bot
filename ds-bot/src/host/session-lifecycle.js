// Unified runtime cleanup for archived and retired Sessions.
// DSH's session controller does not dispose live Agents when a Session is archived, so
// `agent/disposed` never fires during the process lifetime. Modules that attach per-session
// state, scoped tools, or Cordis child fibers subscribe via `rt.onSessionReleased` so
// archived segments, retired tasks, and removed chats release their runtime footprint at once.
import { serviceOf } from './services.js'

export function install(rt) {
  const { ctx } = rt
  const preListeners = new Set()
  const listeners = new Set()
  const unarchivingListeners = new Set()
  const pendingReleases = new Map()
  const deferredSiblingReleases = new Map()
  const preListenerFlushScopes = new Map()
  let disposed = false

  const isActiveOwner = (sessionId) => (
    rt.chatOwners?.has(sessionId) === true
    || rt.groupOwners?.has(sessionId) === true
    || rt.roomOwners?.has(sessionId) === true
    || rt.agentOf?.(sessionId) !== undefined
  )

  const liveAgentOf = (sessionId) => serviceOf(ctx, 'agents')?.get?.(sessionId)

  function onSessionReleased(listener, { beforeSiblings = false } = {}) {
    if (disposed || typeof listener !== 'function') return () => {}
    const target = beforeSiblings ? preListeners : listeners
    target.add(listener)
    return () => { target.delete(listener) }
  }

  function onSessionUnarchiving(listener) {
    if (disposed || typeof listener !== 'function') return () => {}
    unarchivingListeners.add(listener)
    return () => { unarchivingListeners.delete(listener) }
  }

  function awaitSessionRelease(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve()
    return pendingReleases.get(sessionId) ?? Promise.resolve()
  }

  function trackPendingRelease(sessionId, promise) {
    const previous = pendingReleases.get(sessionId)
    const joined = Promise.all(previous === undefined ? [promise] : [previous, promise]).then(() => {})
    pendingReleases.set(sessionId, joined)
    joined.finally(() => {
      if (pendingReleases.get(sessionId) === joined) pendingReleases.delete(sessionId)
    })
    return joined
  }

  function dispatchListeners(targetListeners, sessionId, { agent, reason }) {
    const pending = []
    for (const listener of targetListeners) {
      try {
        const result = listener(sessionId, { agent, reason })
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          pending.push(Promise.resolve(result).catch(error => {
            rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
          }))
        }
      } catch (error) {
        rt.warn?.('ds-bot: session release cleanup (%s) for %s failed: %s', reason, sessionId, error)
      }
    }
    if (pending.length > 0) {
      trackPendingRelease(sessionId, Promise.all(pending).then(() => {}))
    }
    return pending.length > 0 ? Promise.all(pending).then(() => {}) : undefined
  }

  function markPreListenerFlushed(sessionId, targetListeners) {
    const scopes = preListenerFlushScopes.get(sessionId)
    if (scopes === undefined) return
    for (const scope of scopes) {
      for (const listener of targetListeners) scope.flushedListeners.add(listener)
    }
  }

  function flushDeferredSessionRelease(sessionId, { deferMicrotask = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    const deferred = deferredSiblingReleases.get(sessionId)
    if (deferred === undefined) return false
    if (deferMicrotask) {
      const entry = deferred
      const scheduled = Promise.resolve().then(() => {
        if (disposed || deferredSiblingReleases.get(sessionId) !== entry) return
        if (rt.isSessionReleaseDeferred?.(sessionId) === true) return
        deferredSiblingReleases.delete(sessionId)
        const agent = liveAgentOf(sessionId)
        return dispatchListeners(Array.from(entry.listeners), sessionId, { agent, reason: entry.reason })
      })
      trackPendingRelease(sessionId, scheduled)
      markPreListenerFlushed(sessionId, entry.listeners)
      return true
    }
    deferredSiblingReleases.delete(sessionId)
    const flushed = Array.from(deferred.listeners)
    markPreListenerFlushed(sessionId, flushed)
    const agent = liveAgentOf(sessionId)
    dispatchListeners(flushed, sessionId, { agent, reason: deferred.reason })
    return true
  }

  function releaseSession(sessionId, { reason = 'released', force = false } = {}) {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return false
    if (!force && isActiveOwner(sessionId)) return false
    if (preListeners.size === 0 && listeners.size === 0) return false
    const agent = liveAgentOf(sessionId)
    let flushedDuringPre
    if (preListeners.size > 0) {
      const scope = { flushedListeners: new Set() }
      let scopes = preListenerFlushScopes.get(sessionId)
      if (scopes === undefined) preListenerFlushScopes.set(sessionId, scopes = new Set())
      scopes.add(scope)
      try {
        dispatchListeners(Array.from(preListeners), sessionId, { agent, reason })
      } finally {
        scopes.delete(scope)
        if (scopes.size === 0) preListenerFlushScopes.delete(sessionId)
        flushedDuringPre = scope.flushedListeners
      }
    }
    if (rt.isSessionReleaseDeferred?.(sessionId) === true) {
      if (reason === 'idle-unload') return true
      // Preserve live-turn runtime mounts (tools, command shields, capabilities, turn state)
      // while dsh-adapter retains an active turn across permanent release; flush them once
      // deferred release finalizes (or discard if the session unarchives first).
      if (listeners.size > 0) {
        let entry = deferredSiblingReleases.get(sessionId)
        if (entry === undefined) {
          entry = { listeners: new Set(listeners), reason }
          deferredSiblingReleases.set(sessionId, entry)
        } else {
          for (const listener of listeners) entry.listeners.add(listener)
          entry.reason = reason
        }
      }
      return true
    }
    deferredSiblingReleases.delete(sessionId)
    if (listeners.size > 0) {
      const remaining = flushedDuringPre !== undefined && flushedDuringPre.size > 0
        ? Array.from(listeners).filter(fn => !flushedDuringPre.has(fn))
        : Array.from(listeners)
      if (remaining.length > 0) {
        dispatchListeners(remaining, sessionId, { agent, reason })
      }
    }
    return true
  }

  ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    // Per DSH's workspace contract, `workspace/session-archived` runs inside the registry's
    // serialized write queue: admit/start cleanup and record its completion promise in
    // `pendingReleases` so `workspace/session-unarchiving` drains it before reactivation.
    releaseSession(sessionId, { reason: 'archived' })
  })

  ctx.on?.('workspace/session-unarchiving', async ({ sessionId } = {}) => {
    if (disposed || typeof sessionId !== 'string' || sessionId === '') return
    deferredSiblingReleases.delete(sessionId)
    while (pendingReleases.has(sessionId)) {
      await pendingReleases.get(sessionId)
    }
    if (disposed) return
    const agent = liveAgentOf(sessionId)
    const tasks = []
    for (const listener of Array.from(unarchivingListeners)) {
      try {
        const result = listener(sessionId, { agent })
        if (result !== null && result !== undefined && typeof result.then === 'function') {
          tasks.push(Promise.resolve(result).catch(error => {
            rt.warn?.('ds-bot: session unarchiving hook for %s failed: %s', sessionId, error)
          }))
        }
      } catch (error) {
        rt.warn?.('ds-bot: session unarchiving hook for %s failed: %s', sessionId, error)
      }
    }
    if (tasks.length > 0) await Promise.all(tasks)
  })

  ctx.effect?.(() => () => {
    disposed = true
    preListeners.clear()
    listeners.clear()
    unarchivingListeners.clear()
    pendingReleases.clear()
    deferredSiblingReleases.clear()
    preListenerFlushScopes.clear()
  }, 'ds-bot: session lifecycle')

  Object.assign(rt, { onSessionReleased, onSessionUnarchiving, releaseSession, awaitSessionRelease, flushDeferredSessionRelease })
}
