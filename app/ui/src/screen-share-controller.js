// Window-level lifecycle for the continuous screen share.
//
// One controller lives for the whole window. A share belongs to one chat by its stable
// Bot/room id and to the Session it was started for; switching chat or Session, leaving
// the normal chat surface, a track ending, or unloading the page all stop it. The stream,
// its hidden video element and the request generation never leave memory.

export const SCREEN_SHARE_PHASES = Object.freeze({
  IDLE: 'idle',
  PICKING: 'picking',
  LIVE: 'live',
  PAUSED: 'paused',
})

// Which display-media path this window can use: Electron's source picker bridge, the
// browser's own getDisplayMedia in a secure context, or none (for example the DSH plugin
// shell, where the entry stays hidden).
export function screenShareModeOf(env = globalThis) {
  const bridge = env?.dsBotApp?.screenShare
  if (bridge && typeof bridge.onPick === 'function' && typeof bridge.choose === 'function' && typeof bridge.cancel === 'function') return 'electron'
  const mediaDevices = env?.navigator?.mediaDevices
  if (mediaDevices && typeof mediaDevices.getDisplayMedia === 'function' && env?.isSecureContext !== false) return 'browser'
  return null
}

const idleSnapshot = supported => Object.freeze({
  phase: SCREEN_SHARE_PHASES.IDLE,
  chatId: null,
  sessionId: null,
  sourceName: '',
  sourceKind: '',
  generation: 0,
  pick: null,
  permission: null,
  error: null,
  supported,
})

export function createScreenShareController({ env = globalThis, timeoutMs = 30_000 } = {}) {
  const mode = screenShareModeOf(env)
  let snapshot = idleSnapshot(mode !== null)
  const listeners = new Set()
  let stream = null
  let video = null
  let generation = 0
  let pickTimer = null
  let pending = null
  let context = { chatId: null, sessionId: null, blocked: true }
  let disposed = false
  let offPick = null
  let onPageHide = null

  const publish = (patch) => {
    snapshot = Object.freeze({ ...snapshot, ...patch })
    for (const listener of [...listeners]) {
      try { listener() } catch { /* one listener must not break the rest */ }
    }
  }

  const clearPickTimer = () => {
    if (pickTimer !== null) {
      clearTimeout(pickTimer)
      pickTimer = null
    }
  }

  const cancelRequest = (requestId) => {
    try { void Promise.resolve(env.dsBotApp?.screenShare?.cancel?.(requestId)).catch(() => {}) } catch { /* the request is gone */ }
  }

  const releaseStream = (target) => {
    if (target === null || target === undefined) return
    try {
      for (const track of target.getTracks?.() ?? []) {
        try { track.stop?.() } catch { /* the track is gone */ }
      }
    } catch { /* the stream is gone */ }
  }

  const ensureVideo = () => {
    if (video !== null) return video
    try {
      const document = env.document
      if (!document || typeof document.createElement !== 'function') return null
      video = document.createElement('video')
      video.muted = true
      video.playsInline = true
      video.autoplay = true
      video.setAttribute?.('aria-hidden', 'true')
      if (video.style) {
        video.style.position = 'fixed'
        video.style.width = '1px'
        video.style.height = '1px'
        video.style.opacity = '0'
        video.style.pointerEvents = 'none'
      }
      document.body?.appendChild?.(video)
    } catch {
      video = null
    }
    return video
  }

  const adoptStream = (next, gen, sourceName, sourceKind) => {
    const previous = stream
    const paused = snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
    stream = next
    for (const track of next?.getVideoTracks?.() ?? next?.getTracks?.() ?? []) {
      try {
        if (paused) track.enabled = false
        track.addEventListener?.('ended', () => {
          if (stream === next) stop()
        })
      } catch { /* no event target */ }
    }
    const node = ensureVideo()
    if (node) {
      try {
        node.srcObject = next
        void Promise.resolve(node.play?.()).catch(() => {})
      } catch { /* the element is gone */ }
    }
    if (previous !== null && previous !== next) releaseStream(previous)
    publish({
      phase: paused ? SCREEN_SHARE_PHASES.PAUSED : SCREEN_SHARE_PHASES.LIVE,
      chatId: snapshot.chatId,
      sessionId: snapshot.sessionId,
      sourceName: sourceName || '',
      sourceKind: sourceKind || '',
      generation: gen,
      pick: null,
      error: null,
    })
  }

  const refreshPermission = () => {
    const permission = env?.dsBotApp?.screenShare?.permission
    if (typeof permission !== 'function') return Promise.resolve(null)
    return Promise.resolve()
      .then(() => permission())
      .then((result) => {
        const state = typeof result?.state === 'string' ? result.state : 'unknown'
        if (!disposed) publish({ permission: state })
        return state
      })
      .catch(() => null)
  }

  const failPick = (gen, error) => {
    if (pending === null || pending.gen !== gen || generation !== gen) return
    const cancelled = pending.cancelled === true
    pending = null
    clearPickTimer()
    const switching = snapshot.phase === SCREEN_SHARE_PHASES.LIVE || snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
    if (cancelled || (mode === 'browser' && error?.name === 'NotAllowedError')) {
      if (switching) publish({ pick: null })
      else publish({ phase: SCREEN_SHARE_PHASES.IDLE, chatId: null, sessionId: null, pick: null, error: null })
      return
    }
    if (error?.name === 'NotAllowedError' || error?.name === 'SecurityError') {
      void refreshPermission()
      if (switching) publish({ pick: null, error: 'permission' })
      else publish({ phase: SCREEN_SHARE_PHASES.IDLE, chatId: null, sessionId: null, pick: null, error: 'permission' })
      return
    }
    if (switching) publish({ pick: null, error: 'failed' })
    else publish({ phase: SCREEN_SHARE_PHASES.IDLE, chatId: null, sessionId: null, pick: null, error: 'failed' })
  }

  const begin = ({ chatId = context.chatId, sessionId = context.sessionId } = {}) => {
    if (disposed || mode === null || chatId == null || sessionId == null) return false
    if (pending !== null) return false
    const switching = snapshot.phase === SCREEN_SHARE_PHASES.LIVE || snapshot.phase === SCREEN_SHARE_PHASES.PAUSED
    const gen = ++generation
    pending = { gen, source: null }
    // While switching, the published generation keeps describing the stream that is still
    // live; adoptStream publishes the new one. Publishing it here would bind the preview to
    // the old stream and hide a stream swap from a frame capture that is already running.
    if (switching) publish({ error: null })
    else publish({
      phase: SCREEN_SHARE_PHASES.PICKING,
      chatId,
      sessionId,
      sourceName: '',
      sourceKind: '',
      generation: gen,
      pick: null,
      error: null,
    })
    let request
    try {
      request = env.navigator.mediaDevices.getDisplayMedia({ video: true, audio: false })
    } catch (error) {
      failPick(gen, error)
      return true
    }
    Promise.resolve(request).then((next) => {
      if (disposed || generation !== gen || pending?.gen !== gen || pending.cancelled === true) {
        if (pending?.gen === gen) {
          pending = null
          clearPickTimer()
        }
        releaseStream(next)
        return
      }
      const sourceName = pending.source?.name || next?.getVideoTracks?.()?.[0]?.label || ''
      const sourceKind = pending.source?.kind || ''
      pending = null
      clearPickTimer()
      adoptStream(next, gen, sourceName, sourceKind)
    }, (error) => failPick(gen, error))
    return true
  }

  const onPick = (payload) => {
    if (disposed) return
    if (payload === null || typeof payload !== 'object' || typeof payload.requestId !== 'string') return
    if (pending === null) {
      cancelRequest(payload.requestId)
      return
    }
    const sources = Array.isArray(payload.sources) ? payload.sources : []
    publish({ pick: { requestId: payload.requestId, sources } })
    clearPickTimer()
    pickTimer = setTimeout(() => { void cancelPick() }, timeoutMs)
  }

  const choose = async (requestId, sourceId) => {
    const pick = snapshot.pick
    const request = pending
    if (request === null || request.source !== null || pick === null || pick.requestId !== requestId) return false
    const source = pick.sources.find(item => item?.id === sourceId)
    if (!source) return false
    request.source = source
    let ok = false
    try {
      ok = await env.dsBotApp.screenShare.choose(requestId, sourceId)
    } catch {
      ok = false
    }
    if (pending !== request || snapshot.pick !== pick) return ok === true && snapshot.generation === request.gen && stream !== null
    if (ok !== true) {
      request.source = null
      return false
    }
    clearPickTimer()
    publish({ pick: null })
    return true
  }

  const cancelPick = () => {
    const pick = snapshot.pick
    if (pick === null) return false
    clearPickTimer()
    cancelRequest(pick.requestId)
    if (snapshot.phase === SCREEN_SHARE_PHASES.PICKING) {
      pending = null
      generation += 1
      publish({ phase: SCREEN_SHARE_PHASES.IDLE, chatId: null, sessionId: null, pick: null, error: null, generation })
    } else {
      if (pending !== null) pending.cancelled = true
      publish({ pick: null })
    }
    return true
  }

  const pause = () => {
    if (snapshot.phase !== SCREEN_SHARE_PHASES.LIVE || stream === null) return false
    for (const track of stream.getVideoTracks?.() ?? stream.getTracks?.() ?? []) track.enabled = false
    publish({ phase: SCREEN_SHARE_PHASES.PAUSED })
    return true
  }

  const resume = () => {
    if (snapshot.phase !== SCREEN_SHARE_PHASES.PAUSED || stream === null) return false
    for (const track of stream.getVideoTracks?.() ?? stream.getTracks?.() ?? []) track.enabled = true
    publish({ phase: SCREEN_SHARE_PHASES.LIVE })
    return true
  }

  const stop = () => {
    if (snapshot.phase === SCREEN_SHARE_PHASES.IDLE && snapshot.pick === null && snapshot.error === null && pending === null) return false
    generation += 1
    pending = null
    clearPickTimer()
    const pick = snapshot.pick
    if (pick !== null) cancelRequest(pick.requestId)
    const previous = stream
    stream = null
    releaseStream(previous)
    if (video) {
      try { video.srcObject = null } catch { /* gone */ }
    }
    publish({
      phase: SCREEN_SHARE_PHASES.IDLE,
      chatId: null,
      sessionId: null,
      sourceName: '',
      sourceKind: '',
      generation,
      pick: null,
      error: null,
    })
    return true
  }

  const setContext = (next = {}) => {
    const previous = context
    context = {
      chatId: next.chatId ?? null,
      sessionId: next.sessionId ?? null,
      blocked: Boolean(next.blocked),
    }
    const chatMismatch = context.chatId !== null && snapshot.chatId !== context.chatId
    const sessionMismatch = context.sessionId !== null && snapshot.sessionId !== context.sessionId
    if (!(context.blocked || chatMismatch || sessionMismatch)) return
    if (snapshot.phase !== SCREEN_SHARE_PHASES.IDLE || snapshot.pick !== null || pending !== null) {
      stop()
      return
    }
    const moved = previous.chatId !== context.chatId || previous.sessionId !== context.sessionId || context.blocked
    if (snapshot.error !== null && moved) stop()
  }

  const clearError = () => { if (snapshot.error !== null) publish({ error: null }) }

  const dispose = () => {
    disposed = true
    listeners.clear()
    stop()
    try { offPick?.() } catch { /* gone */ }
    offPick = null
    if (onPageHide !== null) {
      try { env.removeEventListener?.('pagehide', onPageHide) } catch { /* gone */ }
      onPageHide = null
    }
  }

  const subscribe = (listener) => {
    if (typeof listener !== 'function') return () => {}
    listeners.add(listener)
    return () => { listeners.delete(listener) }
  }

  if (mode === 'electron') {
    try { offPick = env.dsBotApp.screenShare.onPick(onPick) } catch { offPick = null }
  }
  if (typeof env.addEventListener === 'function') {
    onPageHide = () => { stop() }
    try { env.addEventListener('pagehide', onPageHide) } catch { onPageHide = null }
  }

  return {
    getSnapshot: () => snapshot,
    subscribe,
    begin,
    choose,
    cancelPick,
    pause,
    resume,
    stop,
    setContext,
    clearError,
    refreshPermission,
    getStream: () => stream,
    getVideo: () => video,
    dispose,
  }
}
