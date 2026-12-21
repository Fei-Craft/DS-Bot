// Universal Cascade LiveSession: works with every DS Bot model & local CLI
// (no vendor lock-in). Combines persistent full-duplex audio capture (AEC +
// adaptive VAD + 300ms pre-roll + barge-in), streaming sentence-level TTS with
// 1-chunk prefetch, mid-work `steer` interruption, and verbal status updates.
import { speechCatalog, transcribeWave } from '../speech.js'
import { createSentenceSplitter, createStreamingSpeechQueue, plainSpeakableText, replyVoice, speechController } from '../speech-playback.js'
import { createAdaptiveVad, isLikelyEcho, openLiveAudioCapture } from './audio-engine.js'
import { buildLiveContextPayload } from './context-collector.js'

const speechApi = () => (typeof window !== 'undefined' ? (window.SpeechRecognition ?? window.webkitSpeechRecognition) : undefined)
const isDesktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}

export function createCascadeLiveSession({
  sessionId,
  actions,
  getPrefs,
  getRunning,
  getWorkspaceContext,
  getAttachWorkspace,
  onState,
  onCaption,
  onLevel,
  onNote,
  onSetupNeeded,
} = {}) {
  let active = false
  let phase = 'idle'
  let muted = false
  let turnGen = 0
  let capture = null
  let frame = 0
  let speech = null
  let catalog = null
  let transcribeCtl = null
  let browserRec = null
  let streamOff = null
  let speechQueue = null
  let spokenWindow = ''
  let pendingAnnounce = []
  let activeReplyTurn = false
  const vad = createAdaptiveVad()
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })

  const emitPhase = (next) => {
    if (phase === next) return
    phase = next
    onState?.(next)
  }

  const stopPlayback = () => {
    speechQueue?.stop()
    speechQueue = null
    activeReplyTurn = false
  }

  const onExternalSpeechClaim = () => {
    // Another message read-aloud claimed audio; silence Live output without closing Live.
    stopPlayback()
    if (active && phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
  }

  const ensureQueue = () => {
    if (speechQueue) return speechQueue
    const prefs = getPrefs?.()
    const cloudVoice = typeof actions?.synthesizeSpeech === 'function' ? replyVoice(prefs) : null
    if (!cloudVoice && (typeof window === 'undefined' || !window.speechSynthesis)) return null
    speechController.claimLive(onExternalSpeechClaim)
    speechQueue = createStreamingSpeechQueue({
      synthesize: cloudVoice ? (text, voice, signal) => actions.synthesizeSpeech({ text, voice }, signal) : null,
      voice: cloudVoice,
      prefetch: 1,
      onState: (status, text) => {
        if (!active) return
        if (status === 'speaking') {
          spokenWindow = `${spokenWindow} ${text}`.slice(-260)
          onCaption?.({ role: 'bot', text })
          if (!muted) emitPhase('speaking')
        } else if (status === 'idle') {
          if (phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
          flushAnnouncement()
        }
      },
    })
    return speechQueue
  }

  const flushAnnouncement = () => {
    if (!active || muted || phase !== 'listening' || pendingAnnounce.length === 0) return
    const next = pendingAnnounce.shift()
    if (!next) return
    const q = ensureQueue()
    if (!q) return
    spokenWindow = ''
    emitPhase('speaking')
    q.enqueue(next)
    void q.finish().then((outcome) => {
      if (!active) return
      if (outcome === 'failed') onNote?.("Couldn't read the reply")
      if (phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
      flushAnnouncement()
    })
  }

  const submitSpoken = async (text, { fromBargeIn = false } = {}) => {
    const clean = String(text ?? '').trim()
    if (!clean || !active) return
    if (fromBargeIn && isLikelyEcho(clean, spokenWindow)) {
      if (phase === 'transcribing') emitPhase(muted ? 'muted' : 'listening')
      return
    }
    onCaption?.({ role: 'user', text: clean })
    splitter.reset()
    spokenWindow = ''
    activeReplyTurn = true
    emitPhase('thinking')
    const running = getRunning?.() === true
    const liveContext = buildLiveContextPayload({
      attachWorkspace: getAttachWorkspace?.() === true,
      workspace: getAttachWorkspace?.() === true ? getWorkspaceContext?.() : null,
    })
    try {
      await actions.send(sessionId, clean, {
        ...(running ? { mode: 'steer' } : {}),
        liveContext,
      })
    } catch (error) {
      activeReplyTurn = false
      if (!active) return
      onNote?.(error?.message || 'Message could not be sent')
      emitPhase(muted ? 'muted' : 'listening')
    }
  }

  const handleStreamEvent = (event, data) => {
    if (!active || !data || data.sessionId !== sessionId) return
    if (event === 'stream') {
      if (data.phase !== undefined || !data.text) return
      if (!activeReplyTurn) {
        activeReplyTurn = true
        splitter.reset()
        spokenWindow = ''
      }
      const sentences = splitter.push(data.text, { cumulative: true })
      if (sentences.length > 0) {
        const q = ensureQueue()
        if (q) {
          for (const sentence of sentences) q.enqueue(sentence)
        }
      }
      return
    }
    if (event === 'message' && data.item?.kind === 'bot') {
      const text = typeof data.item.text === 'string' ? data.item.text : ''
      if (!text) return
      const remaining = activeReplyTurn ? splitter.flush(text) : splitter.flush(plainSpeakableText(text))
      activeReplyTurn = false
      if (remaining.length > 0) {
        const q = ensureQueue()
        if (q) {
          for (const sentence of remaining) q.enqueue(sentence)
          void q.finish().then((outcome) => {
            if (!active) return
            if (outcome === 'failed') onNote?.("Couldn't read the reply")
            if (phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
          })
          return
        }
      } else if (speechQueue?.isActive()) {
        void speechQueue.finish()
        return
      }
      if (phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
    }
  }

  const finishRecordedUtterance = async ({ fromBargeIn = false } = {}) => {
    if (!active || !capture || !speech || !catalog) return
    const own = turnGen
    const maxSec = Math.max(1, (catalog.maxDurationSeconds ?? 120) - 1)
    const wave = capture.finishUtterance(maxSec)
    if (!wave || !active || own !== turnGen) {
      if (active && own === turnGen) emitPhase(muted ? 'muted' : 'listening')
      return
    }
    emitPhase('transcribing')
    const ctl = new AbortController()
    transcribeCtl = ctl
    try {
      const allowDeepseekAsr = getPrefs?.()?.deepseekServices?.asr !== false
      const text = await transcribeWave(speech, catalog, wave, ctl.signal, { allowDeepseekAsr })
      if (!active || own !== turnGen || ctl.signal.aborted) return
      if (text) {
        await submitSpoken(text, { fromBargeIn })
      } else {
        emitPhase(muted ? 'muted' : 'listening')
      }
    } catch (error) {
      if (!active || own !== turnGen || ctl.signal.aborted) return
      const kind = error?.kind
      onNote?.(kind === 'too-long' ? 'That was too long to recognize' : "Couldn't reach the speech service")
      emitPhase(muted ? 'muted' : 'listening')
    } finally {
      if (transcribeCtl === ctl) transcribeCtl = null
    }
  }

  const startCaptureLoop = () => {
    let smooth = 0
    let utteranceStart = 0
    let bargeActive = false
    const limitMs = Math.max(2000, ((catalog?.maxDurationSeconds ?? 120) - 1) * 1000)

    const tick = () => {
      if (!active || !capture) return
      const now = performance.now()
      const rawLevel = capture.level()
      smooth = smooth * 0.78 + rawLevel * 0.22
      onLevel?.(Math.round(smooth * 100) / 100)

      if (!muted && (phase === 'listening' || phase === 'hearing' || phase === 'speaking')) {
        const state = vad.step(rawLevel, now, { speaking: phase === 'speaking' })
        if (state === 'barge-in') {
          // User spoke over the Bot: stop speech immediately and keep the pre-roll!
          stopPlayback()
          bargeActive = true
          utteranceStart = now
          capture.beginUtterance()
          emitPhase('hearing')
        } else if (state === 'speech') {
          if (phase === 'listening') {
            bargeActive = false
            utteranceStart = now
            capture.beginUtterance()
            emitPhase('hearing')
          } else if (phase === 'hearing' && now - utteranceStart >= limitMs) {
            const wasBarge = bargeActive
            bargeActive = false
            vad.reset()
            void finishRecordedUtterance({ fromBargeIn: wasBarge })
          }
        } else if (state === 'done' && phase === 'hearing') {
          const wasBarge = bargeActive
          bargeActive = false
          void finishRecordedUtterance({ fromBargeIn: wasBarge })
        }
      }
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  }

  const startBrowserFallback = () => {
    const Api = speechApi()
    if (!Api || isDesktopShell()) {
      emitPhase('unsupported')
      return
    }
    const rec = new Api()
    rec.lang = navigator.language || 'zh-CN'
    rec.interimResults = true
    rec.continuous = true
    rec.onresult = (event) => {
      if (!active || muted) return
      let interim = ''
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i]
        const text = res[0]?.transcript ?? ''
        if (res.isFinal) {
          const wasSpeaking = phase === 'speaking'
          if (wasSpeaking) stopPlayback()
          void submitSpoken(text, { fromBargeIn: wasSpeaking })
        } else {
          interim += text
        }
      }
      if (interim.trim()) {
        if (phase === 'speaking') stopPlayback()
        onCaption?.({ role: 'user', text: interim.trim() })
        emitPhase('hearing')
      }
    }
    rec.onerror = (event) => {
      if (!active) return
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed' || event.error === 'audio-capture') {
        onNote?.('Microphone access is blocked')
        emitPhase('muted')
      }
    }
    rec.onend = () => {
      if (active && !muted) {
        try { rec.start() } catch {}
      }
    }
    browserRec = rec
    try {
      rec.start()
      emitPhase('listening')
    } catch {
      emitPhase('unsupported')
    }
  }

  return {
    kind: 'cascade',
    async start() {
      active = true
      turnGen += 1
      emitPhase('connecting')
      speechController.claimLive(onExternalSpeechClaim)
      if (typeof actions?.watchStream === 'function') {
        streamOff = actions.watchStream(sessionId, handleStreamEvent)
      }
      speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
      if (speech) {
        try {
          const allowDeepseekAsr = getPrefs?.()?.deepseekServices?.asr !== false
          const res = await speechCatalog(speech, { allowDeepseekAsr })
          if (!active) return
          catalog = res.catalog
          if (!res.usable) {
            emitPhase('setup')
            onSetupNeeded?.(res.catalog)
            return
          }
          capture = await openLiveAudioCapture({ preRollMs: 300 })
          if (!active) { capture.close(); capture = null; return }
          emitPhase('listening')
          startCaptureLoop()
          return
        } catch (error) {
          if (!active) return
          const kind = error?.kind
          if (kind === 'blocked') {
            onNote?.('Microphone access is blocked')
            emitPhase('muted')
            return
          }
          emitPhase('setup')
          onSetupNeeded?.(catalog)
          return
        }
      }
      startBrowserFallback()
    },
    mute() {
      muted = true
      turnGen += 1
      transcribeCtl?.abort()
      capture?.setMuted(true)
      vad.reset()
      try { browserRec?.stop() } catch {}
      stopPlayback()
      emitPhase('muted')
      onLevel?.(0)
    },
    unmute() {
      if (!active) return
      muted = false
      capture?.setMuted(false)
      vad.reset()
      if (browserRec) {
        try { browserRec.start() } catch {}
      }
      emitPhase('listening')
      flushAnnouncement()
    },
    interrupt() {
      stopPlayback()
      if (active && phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
    },
    notifyWorkEvent(summary) {
      const clean = plainSpeakableText(summary)
      if (!clean || !active) return
      pendingAnnounce.push(clean)
      if (pendingAnnounce.length > 4) pendingAnnounce.shift()
      flushAnnouncement()
    },
    stop() {
      active = false
      turnGen += 1
      cancelAnimationFrame(frame)
      transcribeCtl?.abort()
      transcribeCtl = null
      streamOff?.()
      streamOff = null
      capture?.close()
      capture = null
      try { browserRec?.abort() } catch {}
      browserRec = null
      stopPlayback()
      speechController.releaseLive(onExternalSpeechClaim)
      pendingAnnounce = []
      onLevel?.(0)
      emitPhase('idle')
    },
  }
}
