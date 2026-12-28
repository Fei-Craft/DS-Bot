// Universal Cascade LiveSession: works with every DS Bot model & local CLI
// (no vendor lock-in). Combines persistent full-duplex audio capture (AEC +
// adaptive VAD + 300ms pre-roll + barge-in), streaming sentence-level TTS with
// 1-chunk prefetch, mid-work `steer` interruption, and verbal status updates.
import { speechCatalog, transcribeOpenAiWave, transcribeWave } from '../speech.js'
import { createSentenceSplitter, createStreamingSpeechQueue, plainSpeakableText, replyTts, speechController } from '../speech-playback.js'
import { createAdaptiveVad, isLikelyEcho, openLiveAudioCapture } from './audio-engine.js'
import { buildLiveContextPayload } from './context-collector.js'

const speechApi = () => (typeof window !== 'undefined' ? (window.SpeechRecognition ?? window.webkitSpeechRecognition) : undefined)
const SILENT_SENTINEL = /^\s*\[PASS\]\s*$/i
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
  getInitialMuted,
  getInputMode,
  onState,
  onCaption,
  onLevel,
  onNote,
  onSetupNeeded,
} = {}) {
  let active = false
  let phase = 'idle'
  let muted = false
  let suspendedByReadAloud = false
  let turnGen = 0
  let startGen = 0
  let capture = null
  let frame = 0
  let speech = null
  let catalog = null
  let asrMode = 'speech'
  let lastTtsEndedAt = 0
  const activeTranscribes = new Set()
  let submitChain = Promise.resolve()
  let browserRec = null
  let streamOff = null
  let speechQueue = null
  let spokenWindow = ''
  let pendingAnnounce = []
  let activeReplyTurn = false
  let streamInFlight = false
  let replySilenced = false
  let awaitingNewAttempt = false
  let activeAttemptId = null
  let silencedAttemptId = null
  const retiredAttempts = new Map()
  let activeMessageSeq = null
  let silencedMessageSeq = null
  let silencedCoverText = ''
  let pendingZeroTextSilence = false
  let turnTtsFailed = false
  let queueCycle = 0
  let lastStreamRaw = ''
  let streamedCoverText = ''
  let streamedCoverSeq = null
  let browserBargeIn = false
  let browserPttHolding = false
  let browserPttPendingSubmit = false
  let browserPttFinals = []
  let recordingUtterance = false
  let utteranceStart = 0
  let bargeActive = false
  let sawRunning = false
  const vad = createAdaptiveVad()
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })

  const isPtt = () => getInputMode?.() === 'ptt'
  const speechOptions = () => {
    const engine = getPrefs?.()?.voice?.asrEngine ?? 'auto'
    const preferredEngine = engine === 'local' || engine === 'deepseek' ? engine : 'auto'
    const allowDeepseekAsr = preferredEngine !== 'local' && getPrefs?.()?.deepseekServices?.asr !== false
    return { allowDeepseekAsr, preferredEngine }
  }

  const retireAttempt = (id, cover = '') => {
    if (id === null || id === undefined) return
    const prev = retiredAttempts.get(id) || ''
    retiredAttempts.set(id, cover || prev)
    if (retiredAttempts.size > 32) {
      const oldest = retiredAttempts.keys().next().value
      if (oldest !== undefined) retiredAttempts.delete(oldest)
    }
  }

  // Require exact equality or a substantive prefix/substring (>= 12 chars) so a
  // single aborted token like "I" or "好的" can never swallow an unrelated future reply.
  const matchesRetiredCover = (cover, candidate) => {
    if (!cover || !candidate) return false
    if (candidate === cover) return true
    if (cover.length >= 12 && candidate.startsWith(cover)) return true
    if (candidate.length >= 12 && cover.includes(candidate)) return true
    return false
  }

  const emitPhase = (next) => {
    if (phase === next) return
    phase = next
    onState?.(next)
  }

  const stopPlayback = ({ silenceCurrent = false } = {}) => {
    // Detach speechQueue BEFORE calling stop() so synchronous onState('idle') callbacks
    // from the stopped queue can never re-enter flushAnnouncement() and orphan a live queue.
    queueCycle += 1
    const prev = speechQueue
    speechQueue = null
    prev?.stop()
    if (silenceCurrent && (activeReplyTurn || streamInFlight || Boolean(streamedCoverText))) {
      replySilenced = true
      const covered = plainSpeakableText(lastStreamRaw) || streamedCoverText
      if (activeAttemptId !== null) {
        silencedAttemptId = activeAttemptId
        retireAttempt(activeAttemptId, covered)
      }
      if (covered) silencedCoverText = covered
      streamedCoverText = ''
      streamedCoverSeq = null
    }
    if (silenceCurrent && activeMessageSeq !== null) {
      silencedMessageSeq = activeMessageSeq
    }
    activeMessageSeq = null
    activeReplyTurn = false
  }

  const teardownIO = () => {
    cancelAnimationFrame(frame)
    frame = 0
    for (const ctl of activeTranscribes) ctl.abort()
    activeTranscribes.clear()
    streamOff?.()
    streamOff = null
    capture?.close()
    capture = null
    try { browserRec?.abort() } catch {}
    browserRec = null
    browserBargeIn = false
    browserPttHolding = false
    browserPttPendingSubmit = false
    browserPttFinals = []
    recordingUtterance = false
    vad.reset()
  }

  const liveAudioOwner = {
    onSuspend() {
      // Another message read-aloud claimed audio; silence Live output AND temporarily
      // mute mic/VAD so loudspeaker playback never triggers a self-recording loop.
      suspendedByReadAloud = true
      recordingUtterance = false
      browserBargeIn = false
      browserPttHolding = false
      browserPttPendingSubmit = false
      browserPttFinals = []
      capture?.setMuted(true)
      vad.reset()
      try { browserRec?.stop() } catch {}
      stopPlayback({ silenceCurrent: true })
      onLevel?.(0)
      if (active && (phase === 'speaking' || phase === 'hearing')) {
        emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
      }
    },
    onResume() {
      if (!suspendedByReadAloud) return
      suspendedByReadAloud = false
      if (!active || muted) return
      if (!isPtt()) capture?.setMuted(false)
      vad.reset()
      if (browserRec && !isPtt()) {
        try { browserRec.start() } catch {}
      }
      flushAnnouncement()
    },
  }

  const ensureQueue = () => {
    if (muted || suspendedByReadAloud) return null
    if (speechQueue) return speechQueue
    const prefs = getPrefs?.()
    const tts = replyTts(prefs)
    const cloudSynth = tts.engine === 'openai' && typeof actions?.synthesizeVoice === 'function'
      ? (text, voice, signal) => actions.synthesizeVoice({ engine: 'openai', text, voice, rate: tts.rate }, signal)
      : tts.engine === 'deepseek'
        ? (typeof actions?.synthesizeVoice === 'function'
            ? (text, voice, signal) => actions.synthesizeVoice({ engine: 'deepseek', text, voice, rate: tts.rate }, signal)
            : (typeof actions?.synthesizeSpeech === 'function'
                ? (text, voice, signal) => actions.synthesizeSpeech({ text, voice }, signal)
                : null))
        : null
    const cloudVoice = cloudSynth ? tts.voice : null
    if (!cloudSynth && (typeof window === 'undefined' || !window.speechSynthesis)) return null
    speechController.claimLive(liveAudioOwner)
    const created = createStreamingSpeechQueue({
      synthesize: cloudSynth,
      voice: cloudVoice,
      systemRate: tts.engine === 'openai' ? 1 : tts.rate,
      systemVoiceURI: tts.engine === 'system' ? tts.voice : '',
      prefetch: 1,
      onState: (status, text) => {
        if (!active || speechQueue !== created) return
        if (status === 'speaking') {
          spokenWindow = `${spokenWindow} ${text}`.slice(-260)
          onCaption?.({ role: 'bot', text })
          // Do not clobber 'hearing' while the user is actively recording a steering utterance.
          if (!muted && !recordingUtterance) emitPhase('speaking')
        } else if (status === 'failed') {
          // Only latch turnTtsFailed while an active stream is in flight so a failure
          // on an already-settled reply never suppresses the next unrelated reply.
          const wasStreaming = streamInFlight || activeReplyTurn
          if (!wasStreaming || !turnTtsFailed) {
            if (wasStreaming) turnTtsFailed = true
            onNote?.("Couldn't read the reply")
          }
          if (!recordingUtterance && (phase === 'speaking' || phase === 'thinking')) {
            emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          }
        } else if (status === 'idle') {
          lastTtsEndedAt = Date.now()
          activeMessageSeq = null
          if (phase === 'speaking' && !recordingUtterance) {
            emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          }
          flushAnnouncement()
        }
      },
    })
    speechQueue = created
    return created
  }

  const flushAnnouncement = () => {
    // Allow verbal reminders while listening OR while waiting on a blocked/thinking turn
    // (for example, a tool approval card waiting for confirmation on screen), while
    // keeping reminders queued until Read Aloud or active microphone recording finishes.
    if (!active || muted || suspendedByReadAloud || recordingUtterance || (phase !== 'listening' && phase !== 'thinking') || pendingAnnounce.length === 0) return
    const next = pendingAnnounce.shift()
    if (!next) return
    const q = ensureQueue()
    if (!q) return
    const ownCycle = ++queueCycle
    spokenWindow = ''
    emitPhase('speaking')
    q.enqueue(next)
    void q.finish().then((outcome) => {
      if (!active || outcome === 'aborted' || speechQueue !== q || ownCycle !== queueCycle || q.isActive() || q.isBusy()) return
      if (outcome === 'failed') onNote?.("Couldn't read the reply")
      if (phase === 'speaking') emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
      flushAnnouncement()
    })
  }

  const submitSpoken = async (text, { fromBargeIn = false } = {}) => {
    const clean = String(text ?? '').trim()
    if (!clean || !active) return
    const withinEchoTail = lastTtsEndedAt > 0 && Date.now() - lastTtsEndedAt <= 1000
    if ((fromBargeIn || withinEchoTail) && isLikelyEcho(clean, spokenWindow)) {
      if (!recordingUtterance && (phase === 'transcribing' || phase === 'hearing')) {
        emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
        flushAnnouncement()
      }
      return
    }
    // Always silence any queued pre-steer TTS before submitting the new spoken turn
    // so old sentences never interleave with the steered reply. Only expect an
    // unsettled Turn 1 reply to drop when an assistant stream is actually in flight
    // (not merely when tools are running with no open assistant stream).
    const priorInFlight = streamInFlight || activeReplyTurn || replySilenced
    const priorAttempt = activeAttemptId ?? silencedAttemptId
    const priorRaw = lastStreamRaw
    const priorCover = plainSpeakableText(priorRaw) || silencedCoverText
    stopPlayback({ silenceCurrent: true })
    onCaption?.({ role: 'user', text: clean })
    splitter.reset()
    spokenWindow = ''
    lastStreamRaw = ''
    streamedCoverText = ''
    streamedCoverSeq = null
    turnTtsFailed = false
    silencedMessageSeq = null
    if (priorInFlight) {
      replySilenced = true
      silencedAttemptId = priorAttempt
      retireAttempt(priorAttempt, priorCover)
      silencedCoverText = priorCover
      awaitingNewAttempt = true
      activeReplyTurn = false
    } else {
      replySilenced = false
      silencedAttemptId = priorCover ? priorAttempt : null
      if (priorCover) retireAttempt(priorAttempt, priorCover)
      silencedCoverText = priorCover
      pendingZeroTextSilence = false
      awaitingNewAttempt = false
      activeAttemptId = null
      activeReplyTurn = false
    }
    sawRunning = getRunning?.() === true
    if (!recordingUtterance) emitPhase('thinking')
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
      if (active && !recordingUtterance && activeTranscribes.size <= 1) flushAnnouncement()
    } catch (error) {
      activeReplyTurn = false
      awaitingNewAttempt = false
      if (!active) return
      onNote?.(error?.message || 'Message could not be sent')
      if (!recordingUtterance) {
        emitPhase(muted ? 'muted' : 'listening')
        flushAnnouncement()
      }
    }
  }

  const handleStreamEvent = (event, data) => {
    if (!active || !data || data.sessionId !== sessionId) return
    if (event === 'stream') {
      const incomingId = data.attemptId ?? null
      // Any late event (chunk, replay start, or end) belonging to a previously retired/silenced
      // attempt is dropped immediately while updating that retired attempt's cover map entry so
      // interleaved Turn A chunks/settled messages never corrupt Turn B's active splitter state.
      if (incomingId !== null && retiredAttempts.has(incomingId)) {
        if (data.phase === undefined && data.text) {
          const covered = plainSpeakableText(String(data.text))
          if (covered) retiredAttempts.set(incomingId, covered)
        } else if (data.phase === 'end') {
          let covered = retiredAttempts.get(incomingId) || ''
          if (activeAttemptId === incomingId) {
            streamInFlight = false
            const rawCovered = plainSpeakableText(lastStreamRaw)
            if (rawCovered) {
              covered = rawCovered
              retiredAttempts.set(incomingId, rawCovered)
            }
          }
          if (awaitingNewAttempt && silencedAttemptId === incomingId) {
            if (covered) {
              awaitingNewAttempt = false
              replySilenced = false
            } else {
              // Steered/interrupted attempt ended with zero streamed text: keep a one-shot
              // silence debt so its imminent settled message is still suppressed.
              pendingZeroTextSilence = true
              awaitingNewAttempt = false
              replySilenced = false
            }
          } else if (replySilenced && silencedAttemptId === incomingId && !covered) {
            pendingZeroTextSilence = true
          }
        }
        return
      }
      if (data.phase === 'start') {
        // SSE reconnect replay of an already-silenced attempt must stay suppressed.
        if (incomingId !== null && incomingId === silencedAttemptId && (replySilenced || awaitingNewAttempt)) {
          streamInFlight = true
          return
        }
        // SSE reconnect replay of the currently active attempt must NOT reset splitter/emittedCount
        // or already-spoken sentences would replay from sentence 0.
        if (incomingId !== null && incomingId === activeAttemptId && (activeReplyTurn || streamInFlight)) {
          streamInFlight = true
          return
        }
        // If a new attempt starts while an earlier attempt is still active (e.g. external typed steer),
        // retire the old attempt with its streamed cover and stop its queued playback so late
        // interleaved chunks or settled messages from the old attempt never corrupt the new attempt.
        if (activeAttemptId !== null && activeAttemptId !== incomingId) {
          retireAttempt(activeAttemptId, plainSpeakableText(lastStreamRaw))
          stopPlayback()
        }
        replySilenced = false
        silencedAttemptId = null
        silencedCoverText = ''
        pendingZeroTextSilence = false
        awaitingNewAttempt = false
        turnTtsFailed = false
        streamInFlight = true
        activeAttemptId = incomingId
        activeReplyTurn = false
        lastStreamRaw = ''
        streamedCoverText = ''
        streamedCoverSeq = null
        splitter.reset()
        return
      }
      if (data.phase === 'end') {
        // Flush any buffered tail on stream end so aborted/partial streams do not leave
        // the last sentence unpronounced or wedge the queue open — while skipping the
        // Bot's silent `[PASS]` sentinel marker and any silenced/interrupted attempt.
        if (silencedAttemptId !== null && data.attemptId === silencedAttemptId) {
          streamInFlight = false
          const covered = plainSpeakableText(lastStreamRaw)
          if (covered) silencedCoverText = covered
          if (awaitingNewAttempt) {
            // Steered Turn 1 finished streaming: clear awaitingNewAttempt so an aborted
            // Turn 1 (with no settled message) never eats Turn 2, while silencedCoverText
            // still catches Turn 1's settled message if it arrives afterward.
            awaitingNewAttempt = false
            replySilenced = false
          }
          // When NOT awaiting a steered turn (e.g. user clicked Stop speaking), keep
          // replySilenced = true so the settled message of this interrupted turn is
          // consumed silently instead of replaying from sentence 0.
          return
        }
        if (!replySilenced && !awaitingNewAttempt && !turnTtsFailed && !muted && !suspendedByReadAloud && !recordingUtterance && activeReplyTurn && !SILENT_SENTINEL.test(lastStreamRaw)) {
          const tail = splitter.flush()
          streamedCoverText = plainSpeakableText(lastStreamRaw)
          streamedCoverSeq = null
          activeReplyTurn = false
          splitter.reset()
          if (tail.length > 0) {
            const q = ensureQueue()
            if (q) for (const sentence of tail) q.enqueue(sentence)
          }
        }
        streamInFlight = false
        return
      }
      if (data.phase !== undefined) return
      // Drop late cumulative chunks belonging to an already-silenced attempt.
      if (silencedAttemptId !== null && data.attemptId === silencedAttemptId) {
        if (data.text) lastStreamRaw = String(data.text)
        return
      }
      // A distinct new attemptId unblocks a previously silenced / steered turn.
      if (data.attemptId !== undefined && data.attemptId !== silencedAttemptId && (awaitingNewAttempt || (activeAttemptId !== null && data.attemptId !== activeAttemptId))) {
        if (activeAttemptId !== null && activeAttemptId !== data.attemptId) {
          retireAttempt(activeAttemptId, plainSpeakableText(lastStreamRaw))
          stopPlayback()
        }
        replySilenced = false
        silencedAttemptId = null
        silencedCoverText = ''
        pendingZeroTextSilence = false
        awaitingNewAttempt = false
        turnTtsFailed = false
        activeAttemptId = data.attemptId
        activeReplyTurn = false
        lastStreamRaw = ''
        streamedCoverText = ''
        streamedCoverSeq = null
        splitter.reset()
      } else if (awaitingNewAttempt) {
        // Ignore stale chunks without a fresh attemptId while waiting for the steered turn.
        return
      }
      streamInFlight = true
      if (replySilenced || turnTtsFailed || muted || suspendedByReadAloud || recordingUtterance || !data.text) return
      lastStreamRaw = String(data.text)
      if (SILENT_SENTINEL.test(lastStreamRaw)) return
      if (!activeReplyTurn) {
        activeReplyTurn = true
        activeAttemptId = data.attemptId ?? activeAttemptId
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
    if (event === 'message' && data.item?.kind === 'user') {
      // A new user message committed to the transcript expires any stale one-shot
      // zero-text silence debt from an earlier aborted attempt so a subsequent
      // non-streamed reply is never swallowed.
      pendingZeroTextSilence = false
      return
    }
    if (event === 'message' && data.item?.kind === 'bot') {
      const text = typeof data.item.text === 'string' ? data.item.text : ''
      const msgSeq = Number.isInteger(data.item.seq) ? data.item.seq : null
      const itemAttemptId = data.item.attemptId ?? null
      if (silencedMessageSeq !== null && msgSeq === silencedMessageSeq) {
        // Suppress remaining blocks (block 1, 2, ...) of the same interrupted assistant message
        // WITHOUT disturbing any currently active newer streaming attempt.
        return
      }
      if (itemAttemptId !== null && retiredAttempts.has(itemAttemptId)) {
        if (msgSeq !== null) silencedMessageSeq = msgSeq
        retiredAttempts.delete(itemAttemptId)
        if (silencedAttemptId === itemAttemptId) {
          replySilenced = false
          awaitingNewAttempt = false
          pendingZeroTextSilence = false
          silencedAttemptId = null
          silencedCoverText = ''
        }
        if (activeAttemptId === itemAttemptId) {
          streamInFlight = false
          lastStreamRaw = ''
          activeAttemptId = null
          activeReplyTurn = false
          splitter.reset()
        }
        return
      }
      const cleanPreview = text && !SILENT_SENTINEL.test(text) ? plainSpeakableText(text) : ''
      // Never match a retired attempt against the currently active or just-streamed reply.
      const activeClean = activeReplyTurn ? plainSpeakableText(lastStreamRaw) : ''
      const belongsToCurrent = Boolean(cleanPreview) && (
        (activeClean && (cleanPreview.startsWith(activeClean) || activeClean.includes(cleanPreview)))
        || (streamedCoverText && (streamedCoverText.includes(cleanPreview) || cleanPreview.startsWith(streamedCoverText)))
      )
      if (cleanPreview && !belongsToCurrent) {
        for (const [retiredId, retiredCover] of retiredAttempts) {
          if (matchesRetiredCover(retiredCover, cleanPreview)) {
            // Late settled message from a retired/interrupted attempt: swallow it without
            // disturbing any newer active Turn B; if it was the active silenced attempt,
            // release the silence latch so a subsequent non-streamed reply speaks cleanly.
            if (msgSeq !== null) silencedMessageSeq = msgSeq
            retiredAttempts.delete(retiredId)
            if (silencedAttemptId === retiredId) {
              replySilenced = false
              awaitingNewAttempt = false
              pendingZeroTextSilence = false
              silencedAttemptId = null
              silencedCoverText = ''
              if (activeAttemptId === retiredId) {
                streamInFlight = false
                lastStreamRaw = ''
                activeAttemptId = null
                activeReplyTurn = false
                splitter.reset()
              }
              if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) {
                emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
              }
            }
            return
          }
        }
      }
      if (pendingZeroTextSilence && !belongsToCurrent && (itemAttemptId === null || itemAttemptId === silencedAttemptId)) {
        pendingZeroTextSilence = false
        replySilenced = false
        awaitingNewAttempt = false
        if (msgSeq !== null) silencedMessageSeq = msgSeq
        silencedAttemptId = null
        silencedCoverText = ''
        streamInFlight = false
        lastStreamRaw = ''
        activeAttemptId = null
        activeReplyTurn = false
        splitter.reset()
        if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) {
          emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
        }
        return
      }
      pendingZeroTextSilence = false
      streamInFlight = false
      lastStreamRaw = ''
      if (awaitingNewAttempt) {
        // Consume the settled message of the interrupted Turn 1 silently without
        // prematurely dropping phase out of 'thinking', keeping silencedAttemptId
        // and silencedMessageSeq intact so remaining blocks stay suppressed.
        awaitingNewAttempt = false
        replySilenced = false
        if (msgSeq !== null) silencedMessageSeq = msgSeq
        silencedCoverText = ''
        activeAttemptId = null
        activeReplyTurn = false
        streamedCoverText = ''
        splitter.reset()
        return
      }
      if (replySilenced) {
        replySilenced = false
        if (msgSeq !== null) silencedMessageSeq = msgSeq
        silencedCoverText = ''
        activeAttemptId = null
        activeReplyTurn = false
        streamedCoverText = ''
        splitter.reset()
        if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) emitPhase(muted ? 'muted' : 'listening')
        return
      }
      if (turnTtsFailed) {
        // Streaming TTS already failed and notified once for this reply.
        turnTtsFailed = false
        activeAttemptId = null
        activeReplyTurn = false
        splitter.reset()
        if (!recordingUtterance && (phase === 'thinking' || phase === 'speaking')) emitPhase(muted ? 'muted' : 'listening')
        return
      }
      if (muted || suspendedByReadAloud || recordingUtterance) {
        activeAttemptId = null
        activeReplyTurn = false
        splitter.reset()
        return
      }
      if (!text || SILENT_SENTINEL.test(text)) {
        activeAttemptId = null
        activeReplyTurn = false
        splitter.reset()
        if (phase === 'thinking') emitPhase('listening')
        return
      }
      const cleanBlock = plainSpeakableText(text)
      if (silencedCoverText && cleanBlock && matchesRetiredCover(silencedCoverText, cleanBlock)) {
        // Late settled message belonging to the silenced/interrupted Turn 1 after stream end.
        if (msgSeq !== null) silencedMessageSeq = msgSeq
        silencedCoverText = ''
        splitter.reset()
        return
      }
      // Keep retiredAttempts intact (bounded to 32 entries and deleted on settled match)
      // so a late Turn A settled message arriving AFTER Turn B settles is still suppressed.
      // Only clear short (<12 char) fallback covers on unrelated settled turns so an old
      // aborted short token never collides with a later brief reply.
      for (const [id, cover] of retiredAttempts) {
        if (cover && cover.length < 12) retiredAttempts.set(id, '')
      }
      let remaining = []
      if (activeReplyTurn) {
        remaining = splitter.flush(text)
        streamedCoverText = cleanBlock
        streamedCoverSeq = msgSeq
        activeReplyTurn = false
        activeAttemptId = null
        splitter.reset()
      } else if (
        cleanBlock
        && streamedCoverText
        && (streamedCoverSeq === null || (msgSeq !== null && msgSeq === streamedCoverSeq))
        && streamedCoverText.includes(cleanBlock)
      ) {
        // Already spoken in full by the streaming path (scoped to this single settled message).
        // Advance streamedCoverText past this block so subsequent blocks in the same multi-block
        // turn align cleanly against the remaining streamed cover prefix.
        const idx = streamedCoverText.indexOf(cleanBlock)
        const leftover = streamedCoverText.slice(idx + cleanBlock.length).trim()
        streamedCoverText = leftover
        streamedCoverSeq = leftover && msgSeq !== null ? msgSeq : null
        if (!leftover) activeAttemptId = null
        remaining = []
      } else if (
        cleanBlock
        && streamedCoverText
        && (streamedCoverSeq === null || (msgSeq !== null && msgSeq === streamedCoverSeq))
        && cleanBlock.startsWith(streamedCoverText)
      ) {
        // Partial stream ended early before full settled text arrived: speak only the unspoken
        // suffix on a clean boundary; if cut mid-word (e.g. "suc" / "ceeded."), back up to the
        // start of the interrupted sentence so TTS never speaks a broken word fragment.
        const rawSuffix = cleanBlock.slice(streamedCoverText.length)
        const midWordSplit = /[A-Za-z0-9_]$/.test(streamedCoverText) && /^[A-Za-z0-9_]/.test(rawSuffix)
        let tailToSpeak = rawSuffix.trim()
        if (midWordSplit) {
          let sentenceStart = 0
          const boundaryRe = /(?:[.!?]["')\]\u201d\u2019]*\s+|[。！？]["')\]」』\u201d\u2019]*|\n+)/g
          for (let m = boundaryRe.exec(streamedCoverText); m !== null; m = boundaryRe.exec(streamedCoverText)) {
            sentenceStart = m.index + m[0].length
          }
          tailToSpeak = cleanBlock.slice(sentenceStart).trim()
        }
        streamedCoverText = ''
        streamedCoverSeq = null
        activeAttemptId = null
        if (tailToSpeak) {
          splitter.reset()
          remaining = splitter.flush(tailToSpeak)
          splitter.reset()
        }
      } else if (cleanBlock) {
        // Non-streamed / missed-stream fallback: clear any prior stream cover and reset
        // splitter per block so block 2+ in a multi-block turn are never dropped.
        streamedCoverText = ''
        streamedCoverSeq = null
        activeAttemptId = null
        splitter.reset()
        remaining = splitter.flush(cleanBlock)
        splitter.reset()
      }
      const settleQueue = (q) => {
        const ownCycle = ++queueCycle
        void q.finish().then((outcome) => {
          if (!active || outcome === 'aborted' || speechQueue !== q || ownCycle !== queueCycle || q.isActive() || q.isBusy()) return
          if (!recordingUtterance && (phase === 'speaking' || phase === 'thinking')) {
            emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          }
        })
      }
      if (remaining.length > 0) {
        const q = ensureQueue()
        if (q) {
          if (msgSeq !== null) activeMessageSeq = msgSeq
          for (const sentence of remaining) q.enqueue(sentence)
          settleQueue(q)
          return
        }
      } else if (speechQueue?.isActive()) {
        if (msgSeq !== null) activeMessageSeq = msgSeq
        settleQueue(speechQueue)
        return
      }
      if (phase === 'thinking' && getRunning?.() !== true) emitPhase(muted ? 'muted' : 'listening')
    }
  }

  const finishRecordedUtterance = async ({ fromBargeIn = false } = {}) => {
    if (!active || !capture) return
    if (asrMode !== 'openai' && (!speech || !catalog)) return
    if (asrMode === 'openai' && typeof actions?.transcribeVoice !== 'function') return
    const own = turnGen
    const maxSec = asrMode === 'openai' ? 115 : Math.max(1, (catalog.maxDurationSeconds ?? 120) - 1)
    const wave = capture.finishUtterance(maxSec)
    if (isPtt()) capture.setMuted(true)
    if (!wave || !active || own !== turnGen) {
      if (active && own === turnGen && !recordingUtterance) {
        emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
        flushAnnouncement()
      }
      return
    }
    if (!recordingUtterance) emitPhase('transcribing')
    const ctl = new AbortController()
    activeTranscribes.add(ctl)
    const opts = speechOptions()
    const transcribePromise = asrMode === 'openai'
      ? transcribeOpenAiWave(actions.transcribeVoice, wave, ctl.signal)
      : transcribeWave(speech, catalog, wave, ctl.signal, opts)
    // Attach no-op catch handler immediately so a rejected transcribePromise never triggers
    // an unhandledRejection before submitChain awaits it.
    transcribePromise.catch(() => {})
    // Serialize submission strictly in utterance order even when the user starts speaking
    // the next utterance while the previous one is still transcribing.
    submitChain = submitChain.then(async () => {
      try {
        const text = await transcribePromise
        if (!active || own !== turnGen || ctl.signal.aborted) return
        if (text) {
          await submitSpoken(text, { fromBargeIn })
        } else if (!recordingUtterance && activeTranscribes.size <= 1) {
          emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          flushAnnouncement()
        }
      } catch (error) {
        if (!active || own !== turnGen || ctl.signal.aborted) return
        const kind = error?.kind
        const detail = typeof error?.message === 'string' && error.message.trim() !== '' ? error.message.trim() : ''
        const noteText = kind === 'too-long'
          ? 'That was too long to recognize'
          : ((error?.code === 'bot/unavailable' || error?.code === 'bot/refused' || (asrMode === 'openai' && detail !== '')) && detail !== ''
              ? detail
              : "Couldn't reach the speech service")
        onNote?.(noteText)
        if (!recordingUtterance && activeTranscribes.size <= 1) {
          emitPhase(muted ? 'muted' : (getRunning?.() === true ? 'thinking' : 'listening'))
          flushAnnouncement()
        }
      } finally {
        activeTranscribes.delete(ctl)
      }
    })
    await submitChain
  }

  const stepVad = (rawLevel, now) => {
    if (!active || !capture) return
    const limitMs = Math.max(2000, ((catalog?.maxDurationSeconds ?? 120) - 1) * 1000)
    if (getInputMode?.() === 'ptt') {
      if (recordingUtterance && utteranceStart > 0 && now - utteranceStart >= limitMs) {
        bargeActive = false
        recordingUtterance = false
        void finishRecordedUtterance({ fromBargeIn: false })
      }
      return
    }
    // Drive VAD & max-duration enforcement directly from audio frames (never rAF) so
    // hands-free voice stays live and utterance buffers never grow unbounded when backgrounded.
    if (!muted && !suspendedByReadAloud && (recordingUtterance || phase === 'listening' || phase === 'hearing' || phase === 'speaking' || phase === 'thinking' || phase === 'transcribing')) {
      const state = vad.step(rawLevel, now, { speaking: phase === 'speaking' && !recordingUtterance })
      if (state === 'barge-in') {
        bargeActive = true
        recordingUtterance = true
        utteranceStart = now
        stopPlayback({ silenceCurrent: true })
        capture.beginUtterance()
        emitPhase('hearing')
      } else if (state === 'speech') {
        if (!recordingUtterance && (phase === 'listening' || phase === 'thinking' || phase === 'transcribing')) {
          // Stop any active or queued local TTS immediately so mid-work audio is clean,
          // without permanently retiring/silencing an in-flight stream until ASR produces
          // real speech (submitSpoken handles silencing on non-empty user speech).
          bargeActive = false
          recordingUtterance = true
          utteranceStart = now
          stopPlayback({ silenceCurrent: false })
          capture.beginUtterance()
          emitPhase('hearing')
        } else if (recordingUtterance && now - utteranceStart >= limitMs) {
          const wasBarge = bargeActive
          bargeActive = false
          recordingUtterance = false
          vad.reset()
          void finishRecordedUtterance({ fromBargeIn: wasBarge })
        }
      } else if (state === 'done' && recordingUtterance) {
        const wasBarge = bargeActive
        bargeActive = false
        recordingUtterance = false
        void finishRecordedUtterance({ fromBargeIn: wasBarge })
      }
    }
  }

  const startLevelMeter = () => {
    let smooth = 0
    const tick = () => {
      if (!active || !capture) return
      smooth = smooth * 0.78 + capture.level() * 0.22
      onLevel?.(Math.round(smooth * 100) / 100)
      frame = requestAnimationFrame(tick)
    }
    frame = requestAnimationFrame(tick)
  }

  const bindStream = () => {
    streamOff?.()
    streamOff = typeof actions?.watchStream === 'function'
      ? actions.watchStream(sessionId, handleStreamEvent)
      : null
  }

  const startBrowserFallback = () => {
    const Api = speechApi()
    if (!Api || isDesktopShell()) {
      emitPhase('unsupported')
      return
    }
    const ptt = isPtt()
    const rec = new Api()
    rec.lang = navigator.language || 'zh-CN'
    rec.interimResults = true
    rec.continuous = true
    rec.onresult = (event) => {
      if (!active || muted || suspendedByReadAloud) return
      if (isPtt()) {
        if (!browserPttHolding && !browserPttPendingSubmit) return
        let interim = ''
        for (let i = event.resultIndex; i < event.results.length; i += 1) {
          const res = event.results[i]
          const text = String(res[0]?.transcript ?? '').trim()
          if (!text) continue
          if (res.isFinal) browserPttFinals.push(text)
          else interim += (interim ? ' ' : '') + text
        }
        const preview = [...browserPttFinals, interim].filter(Boolean).join(' ').trim()
        if (preview) onCaption?.({ role: 'user', text: preview })
        return
      }
      let interim = ''
      for (let i = event.resultIndex; i < event.results.length; i += 1) {
        const res = event.results[i]
        const text = res[0]?.transcript ?? ''
        if (res.isFinal) {
          const fromBargeIn = browserBargeIn || phase === 'speaking'
          browserBargeIn = false
          if (phase === 'speaking') stopPlayback({ silenceCurrent: true })
          void submitSpoken(text, { fromBargeIn })
        } else {
          interim += text
        }
      }
      if (interim.trim()) {
        if (phase === 'speaking') {
          browserBargeIn = true
          stopPlayback({ silenceCurrent: true })
        }
        onCaption?.({ role: 'user', text: interim.trim() })
        emitPhase('hearing')
      }
    }
    rec.onerror = (event) => {
      if (!active) return
      if (event.error === 'not-allowed' || event.error === 'service-not-allowed' || event.error === 'audio-capture') {
        try { rec.abort() } catch {}
        if (browserRec === rec) browserRec = null
        browserBargeIn = false
        browserPttHolding = false
        browserPttPendingSubmit = false
        browserPttFinals = []
        muted = true
        onNote?.('Microphone access is blocked')
        emitPhase('muted')
      }
    }
    rec.onend = () => {
      browserBargeIn = false
      if (isPtt()) {
        // Browser may end recognition during a brief mid-hold pause: keep listening while held.
        if (browserPttHolding && active && !muted && !suspendedByReadAloud && browserRec === rec) {
          try { rec.start() } catch { browserPttHolding = false }
          return
        }
        const shouldSubmit = browserPttPendingSubmit
        const combined = browserPttFinals.join(' ').trim()
        browserPttPendingSubmit = false
        browserPttFinals = []
        if (shouldSubmit && combined && active && !muted && !suspendedByReadAloud) {
          void submitSpoken(combined, { fromBargeIn: false })
          return
        }
        if (active && !muted && !suspendedByReadAloud && (phase === 'hearing' || phase === 'transcribing')) {
          emitPhase(getRunning?.() === true ? 'thinking' : 'listening')
          flushAnnouncement()
        }
        return
      }
      if (active && !muted && !suspendedByReadAloud && browserRec === rec) {
        try { rec.start() } catch {}
      }
    }
    browserRec = rec
    try {
      if (!muted && !suspendedByReadAloud && !ptt) {
        rec.start()
      }
      bindStream()
      emitPhase(muted ? 'muted' : 'listening')
      if (!muted) flushAnnouncement()
    } catch {
      browserRec = null
      emitPhase('unsupported')
    }
  }

  const start = async ({ ignoreInitialMuted = false } = {}) => {
    const ownStart = ++startGen
    active = true
    muted = !ignoreInitialMuted && getInitialMuted?.() === true
    suspendedByReadAloud = false
    turnGen += 1
    replySilenced = false
    awaitingNewAttempt = false
    streamInFlight = false
    activeAttemptId = null
    silencedAttemptId = null
    retiredAttempts.clear()
    activeMessageSeq = null
    silencedMessageSeq = null
    silencedCoverText = ''
    pendingZeroTextSilence = false
    utteranceStart = 0
    bargeActive = false
    turnTtsFailed = false
    lastStreamRaw = ''
    streamedCoverText = ''
    streamedCoverSeq = null
    // Idempotent restart: always tear down any previous capture/stream before starting.
    teardownIO()
    stopPlayback()
    if (muted) {
      // Defer microphone acquisition / SpeechRecognition until the user explicitly unmutes.
      emitPhase('muted')
      return
    }
    emitPhase('connecting')
    speechController.claimLive(liveAudioOwner)
    const configuredAsr = getPrefs?.()?.voice?.asrEngine ?? 'auto'
    if (configuredAsr === 'openai' && typeof actions?.transcribeVoice === 'function') {
      try {
        if (typeof actions?.voiceStatus === 'function') {
          const st = await Promise.resolve(actions.voiceStatus()).catch(() => null)
          if (!active || ownStart !== startGen) return
          if (st?.asr?.openai && st.asr.openai.configured !== true) {
            muted = true
            onNote?.(st.asr.openai.reason || 'OpenAI API key is not configured under Settings → Models')
            emitPhase('muted')
            return
          }
        }
        asrMode = 'openai'
        speech = null
        catalog = { maxDurationSeconds: 120, maxAudioBytes: 8 * 1024 * 1024 }
        const opened = await openLiveAudioCapture({
          preRollMs: isPtt() ? 0 : 300,
          maxUtteranceSeconds: 115,
          onLevel: (rawLevel, now) => stepVad(rawLevel, now),
        })
        if (!active || ownStart !== startGen) { opened.close(); return }
        capture = opened
        if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
        bindStream()
        emitPhase(muted ? 'muted' : 'listening')
        if (!muted) flushAnnouncement()
        startLevelMeter()
        return
      } catch (error) {
        if (!active || ownStart !== startGen) return
        const kind = error?.kind
        muted = true
        onNote?.(kind === 'blocked' ? 'Microphone access is blocked' : "Couldn't open the microphone")
        emitPhase('muted')
        return
      }
    }
    asrMode = 'speech'
    speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    if (speech) {
      try {
        const res = await speechCatalog(speech, speechOptions())
        if (!active || ownStart !== startGen) return
        catalog = res.catalog
        if (!res.usable) {
          emitPhase('setup')
          onSetupNeeded?.(res.catalog)
          return
        }
        const maxUtteranceSeconds = Math.max(2, (catalog?.maxDurationSeconds ?? 120) - 1)
        const opened = await openLiveAudioCapture({
          preRollMs: isPtt() ? 0 : 300,
          maxUtteranceSeconds,
          onLevel: (rawLevel, now) => stepVad(rawLevel, now),
        })
        if (!active || ownStart !== startGen) { opened.close(); return }
        capture = opened
        if (muted || suspendedByReadAloud || isPtt()) capture.setMuted(true)
        bindStream()
        emitPhase(muted ? 'muted' : 'listening')
        if (!muted) flushAnnouncement()
        startLevelMeter()
        return
      } catch (error) {
        if (!active || ownStart !== startGen) return
        const kind = error?.kind
        if (kind === 'blocked') {
          muted = true
          onNote?.('Microphone access is blocked')
          emitPhase('muted')
          return
        }
        if (kind === 'failed' || kind === 'unavailable') {
          muted = true
          onNote?.("Couldn't open the microphone")
          emitPhase('muted')
          return
        }
        emitPhase('setup')
        onSetupNeeded?.(catalog)
        return
      }
    }
    if (configuredAsr === 'local') {
      emitPhase('setup')
      onSetupNeeded?.(null)
      return
    }
    startBrowserFallback()
  }

  return {
    kind: 'cascade',
    start,
    syncRunning(isRunning) {
      if (!active) return
      if (isRunning) {
        sawRunning = true
        return
      }
      // Recover out of 'thinking' or idle-'speaking' when a turn fails, is stopped,
      // or aborts without a final settled message event.
      const queueBusy = speechQueue?.isBusy?.() === true
      if (speechQueue && !queueBusy) {
        const prev = speechQueue
        speechQueue = null
        prev.stop()
      }
      if (sawRunning && !recordingUtterance && !queueBusy) {
        sawRunning = false
        // Preserve silencedAttemptId, silencedCoverText, and live activeReplyTurn so
        // trailing settled messages from an interrupted or streaming turn are never
        // replayed if running flips false right before message delivery.
        if (replySilenced) {
          streamInFlight = false
          activeReplyTurn = false
          if (silencedCoverText) replySilenced = false
          awaitingNewAttempt = false
        } else if (!streamInFlight) {
          awaitingNewAttempt = false
          pendingZeroTextSilence = false
        }
        if (phase === 'thinking' || phase === 'speaking') {
          emitPhase(muted ? 'muted' : 'listening')
        }
        flushAnnouncement()
      }
      sawRunning = false
    },
    mute() {
      muted = true
      turnGen += 1
      browserBargeIn = false
      browserPttHolding = false
      browserPttPendingSubmit = false
      browserPttFinals = []
      recordingUtterance = false
      for (const ctl of activeTranscribes) ctl.abort()
      activeTranscribes.clear()
      capture?.setMuted(true)
      vad.reset()
      try { browserRec?.stop() } catch {}
      stopPlayback({ silenceCurrent: true })
      emitPhase('muted')
      onLevel?.(0)
    },
    unmute() {
      if (!active) return
      // If capture/recognizer never started or was torn down after an error, restart cleanly
      // rather than falsely reporting 'listening' with no input channel.
      if (!capture && !browserRec) {
        void start({ ignoreInitialMuted: true })
        return
      }
      muted = false
      suspendedByReadAloud = false
      speechController.claimLive(liveAudioOwner)
      if (!isPtt()) capture?.setMuted(false)
      vad.reset()
      if (browserRec && !isPtt()) {
        try { browserRec.start() } catch { void start(); return }
      }
      emitPhase(getRunning?.() === true ? 'thinking' : 'listening')
      flushAnnouncement()
    },
    interrupt() {
      stopPlayback({ silenceCurrent: true })
      if (active && phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
    },
    beginPushToTalk() {
      if (!active || muted || suspendedByReadAloud) return false
      if (!capture && browserRec) {
        if (browserPttHolding) return false
        browserPttFinals = []
        browserPttPendingSubmit = false
        browserPttHolding = true
        stopPlayback({ silenceCurrent: true })
        try {
          browserRec.start()
          emitPhase('hearing')
          return true
        } catch {
          browserPttHolding = false
          return false
        }
      }
      if (!capture) return false
      if (recordingUtterance) return false
      bargeActive = false
      recordingUtterance = true
      utteranceStart = typeof performance !== 'undefined' ? performance.now() : Date.now()
      stopPlayback({ silenceCurrent: true })
      capture.setMuted(false)
      capture.beginUtterance()
      emitPhase('hearing')
      return true
    },
    endPushToTalk() {
      if (!active) return
      if (browserPttHolding && browserRec) {
        browserPttHolding = false
        browserPttPendingSubmit = true
        try { browserRec.stop() } catch {}
        emitPhase('transcribing')
        return
      }
      if (!recordingUtterance) return
      bargeActive = false
      recordingUtterance = false
      void finishRecordedUtterance({ fromBargeIn: false })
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
      suspendedByReadAloud = false
      startGen += 1
      turnGen += 1
      teardownIO()
      stopPlayback()
      speechController.releaseLive(liveAudioOwner)
      pendingAnnounce = []
      onLevel?.(0)
      emitPhase('idle')
    },
  }
}
