import { createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { stripHeader } from './text.js'
import { MicIcon, CloseIcon } from './icons.js'
import { BotMark, RoomAvatar } from './mark.js'
import { speechApi, useDictation } from './composer.js'
import { Shimmer } from './cells.js'
import { useEscape } from './overlay-hooks.js'
import { t } from './i18n.js'
import { openCapture, preparationStep, speechCatalog, transcribeWave, turnDetector } from './speech.js'
import { createSpeechPlayer, replyVoice, settleSpeech } from './speech-playback.js'

// Voice chat: listen, send what the user said, read the Bot's answer aloud, listen
// again. With DSH's Voice Input plugin on, its recognizer hears the user: one
// recording ends after a pause and is transcribed whole. Otherwise the browser's
// own speech recognition does. The team picks who reads the answer: the
// browser's speech synthesis, or DeepSeek's TTS endpoint in chunks.
const plainSpeech = text => stripHeader(text).replace(/```[\s\S]*?```/g, ' ').replace(/\[([^\]]*)\]\([^)]*\)/g, '$1').replace(/[*_`#>|~-]+/g, ' ').replace(/\s+/g, ' ').trim()
const VOICE_LABELS = {
  listening: 'Listening', thinking: 'Thinking', speaking: 'Speaking', paused: 'Paused',
  setup: 'Voice input needs its speech model', preparing: 'Preparing voice input…',
  unsupported: 'Voice chat is not available in this browser',
}
const CAPTURE_NOTES = { blocked: 'Microphone access is blocked', unavailable: 'Voice chat is not available in this browser', 'too-long': 'That was too long to recognize', service: "Couldn't reach the speech service" }

// The floating card: it starts bottom-right of the window, can be dragged
// anywhere inside the viewport, and remembers where it was left. The geometry
// lives here rather than in styles.js because a moved pane needs inline
// coordinates anyway, and one module owning it keeps the two from drifting.
// The card is not a .bt-pane: that class couples it to the Windows titlebar's
// drag band and to the sidebar rewriting style.left of every pane it finds.
const PANE_GAP = 16
const PANE_EDGE = 8
const PANE_MAX_WIDTH = 'min(420px, calc(100vw - 32px))'
const PANE_BASE = {
  position: 'fixed',
  zIndex: 60,
  width: PANE_MAX_WIDTH,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'stretch',
  justifyContent: 'flex-start',
  borderRadius: 20,
  border: '0.5px solid var(--bt-line)',
  background: 'var(--bt-card)',
  color: 'var(--bt-ink)',
  fontFamily: 'var(--bt-font)',
  boxShadow: 'var(--bt-dialog-shadow)',
  overflow: 'hidden',
  pointerEvents: 'auto',
  // A touch drag must not become a scroll gesture (that cancels the pointer),
  // and a mouse drag must not select the card's text.
  touchAction: 'none',
  userSelect: 'none',
}
const paneAnchored = { left: 'auto', top: 'auto', right: `${PANE_GAP}px`, bottom: `${PANE_GAP}px` }
// The card stays inside the viewport: while dragging, and again on mount and
// resize — a position saved on a bigger screen must not come back off-screen.
const clampPos = (left, top, width, height) => ({
  left: Math.round(Math.min(Math.max(PANE_EDGE, left), Math.max(PANE_EDGE, window.innerWidth - width - PANE_EDGE))),
  top: Math.round(Math.min(Math.max(PANE_EDGE, top), Math.max(PANE_EDGE, window.innerHeight - height - PANE_EDGE))),
})
const readSavedPos = () => {
  try {
    const saved = JSON.parse(window.localStorage.getItem('bt.voice.pos') || 'null')
    return saved && Number.isFinite(saved.left) && Number.isFinite(saved.top) ? saved : null
  } catch {
    return null
  }
}

// One utterance: finish the recording, transcribe it, submit the text.
// isCurrent() is the pane's turn guard — a pause, close or session switch that
// ran since the recording began makes a late transcript drop instead of
// submitting to a Session the pane left. `ctl` is the shared transcription
// slot: the abort that pause/close/unmount sends lands on it, and only the
// utterance that installed it may clear it.
export async function transcribeUtterance({ speech, catalog, capture, isCurrent, ctl, submit, resume, fail }) {
  const controller = new AbortController()
  try {
    const wave = await capture.finish(catalog.maxDurationSeconds)
    if (!wave || !isCurrent() || controller.signal.aborted) { if (isCurrent()) resume(); return }
    ctl.current = controller
    const text = await transcribeWave(speech, catalog, wave, controller.signal)
    if (!isCurrent() || controller.signal.aborted) return
    if (text) submit(text)
    else resume()
  } catch (error) {
    if (!isCurrent() || controller.signal.aborted) return
    fail(error)
  } finally {
    if (ctl.current === controller) ctl.current = null
  }
}

// Reads the reply until it lands, then consumes it once. The chat target can
// publish synchronously inside `watch`, before it returns the disposer, so the
// consumed flag — not the disposer — is what stops a second pass: a reply
// already spoken is never spoken again.
export function watchReply(read, watch, consume) {
  let off = () => {}
  let consumed = false
  const attempt = () => {
    if (consumed) return
    const text = read()
    if (text === undefined) return
    consumed = true
    off()
    consume(text)
  }
  off = watch(attempt)
  attempt()
  return () => { consumed = true; off() }
}

function useMicLevel(enabled, targetRef) {
  useEffect(() => {
    if (!enabled || !navigator.mediaDevices?.getUserMedia) return undefined
    let stream = null
    let audio = null
    let frame = 0
    let stopped = false
    let lastLevel = ''
    const write = (value) => {
      const next = String(value)
      if (next === lastLevel) return
      lastLevel = next
      targetRef.current?.style.setProperty('--bt-level', next)
    }
    navigator.mediaDevices.getUserMedia({ audio: true }).then((media) => {
      if (stopped) { media.getTracks().forEach(track => track.stop()); return }
      stream = media
      try {
        audio = new AudioContext()
        const analyser = audio.createAnalyser()
        analyser.fftSize = 256
        audio.createMediaStreamSource(media).connect(analyser)
        const data = new Uint8Array(analyser.frequencyBinCount)
        let smooth = 0
        const tick = () => {
          analyser.getByteTimeDomainData(data)
          let sum = 0
          for (const value of data) sum += ((value - 128) / 128) ** 2
          smooth = smooth * 0.8 + Math.min(1, Math.sqrt(sum / data.length) * 4) * 0.2
          write(Math.round(smooth * 100) / 100)
          frame = requestAnimationFrame(tick)
        }
        tick()
      } catch {
        stream.getTracks().forEach(track => track.stop())
        stream = null
        void audio?.close().catch(() => {})
        audio = null
      }
    }).catch(() => {})
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      stream?.getTracks().forEach(track => track.stop())
      void audio?.close().catch(() => {})
      write(0)
    }
  }, [enabled])
}

export function VoiceMode({ sessionId, roster, actions, useSessions, useSessionStatus }) {
  const bot = roster.byId[sessionId]
  const room = roster.roomsById[sessionId]
  const name = bot?.name ?? room?.name ?? t('Bot')
  const running = useSessionStatus(map => map.get(sessionId)?.running === true)
  const lastReply = useSessions((list) => {
    const outline = list.projectionsBySession?.[sessionId]?.values?.turnOutline ?? list.byId[sessionId]?.projectionValues?.turnOutline
    const entry = Array.isArray(outline) ? outline[outline.length - 1] : undefined
    return entry ? `${outline.length}|${entry.turn}` : '0|'
  })
  // The Voice Input plugin's Remote, read once: the engine does not change mid-chat.
  const [speech] = useState(() => actions.speech())
  const [phase, setPhase] = useState(speech ? 'starting' : speechApi() ? 'listening' : 'unsupported')
  const [catalog, setCatalog] = useState(null)
  const [heard, setHeard] = useState('')
  const [said, setSaid] = useState('')
  const [note, setNote] = useState('')
  const [cycle, setCycle] = useState(0)
  const orbRef = useRef(null)
  const paneRef = useRef(null)
  const drag = useRef(null)
  const [pos, setPos] = useState(readSavedPos)
  const waiting = useRef(null)
  const reply = useRef(lastReply)
  reply.current = lastReply
  // The voice pref is read when a reply is spoken, not when the pane mounted:
  // the thinking effect does not re-run on a roster poll.
  const prefs = useRef(roster.prefs)
  prefs.current = roster.prefs
  // Bumped on pause and close, so a transcript that arrives later is dropped.
  const turn = useRef(0)
  // The cloud speaker's player: one per pane, lazily made on the first reply
  // spoken through the TTS endpoint.
  const player = useRef(null)
  // The in-flight transcription's controller: pause, close and unmount abort it
  // so a late transcript neither submits to a Session the pane left nor keeps a
  // paid request running. A normal listen→transcribe cycle clears it itself;
  // the effect's own cleanup must not abort the transcription it started.
  const transcribeCtl = useRef(null)
  // Which cloud speech owns 'speaking': a say replaced or stopped resolves late
  // and must not touch the phase or write a note under a newer speech.
  const speechSeq = useRef(0)
  const stopSpeech = () => {
    speechSeq.current += 1
    window.speechSynthesis?.cancel()
    player.current?.stop()
  }
  const close = () => { turn.current += 1; transcribeCtl.current?.abort(); stopSpeech(); actions.closeVoice() }
  useEscape(close)
  // A saved position belongs to the viewport it was saved in. After a smaller
  // window, a different monitor or a resize it can sit entirely off-screen
  // with no way back, so it is re-clamped on mount and on every resize.
  useLayoutEffect(() => {
    const node = paneRef.current
    if (!node) return undefined
    const clamp = () => setPos(current => (current ? clampPos(current.left, current.top, node.offsetWidth, node.offsetHeight) : current))
    clamp()
    window.addEventListener('resize', clamp)
    return () => window.removeEventListener('resize', clamp)
  }, [])
  // Drag by the card's own surface: controls keep their own pointer handling,
  // the pointer that started the drag is the only one that moves it, and a few
  // pixels of slop do not count as a move.
  const startDrag = (event) => {
    if (event.button !== 0) return
    if (event.target?.closest?.('button,a,input,textarea,select')) return
    const node = paneRef.current
    if (!node) return
    const rect = node.getBoundingClientRect()
    drag.current = { pointerId: event.pointerId, dx: event.clientX - rect.left, dy: event.clientY - rect.top, ox: event.clientX, oy: event.clientY, moved: false, left: rect.left, top: rect.top }
    try { node.setPointerCapture(event.pointerId) } catch {}
  }
  const moveDrag = (event) => {
    const state = drag.current
    const node = paneRef.current
    if (!state || !node || event.pointerId !== state.pointerId) return
    if (!state.moved && Math.hypot(event.clientX - state.ox, event.clientY - state.oy) < 4) return
    state.moved = true
    const next = clampPos(event.clientX - state.dx, event.clientY - state.dy, node.offsetWidth, node.offsetHeight)
    state.left = next.left
    state.top = next.top
    setPos(next)
  }
  const endDrag = (event) => {
    const state = drag.current
    if (!state || event.pointerId !== state.pointerId) return
    drag.current = null
    if (!state.moved) return
    try { window.localStorage.setItem('bt.voice.pos', JSON.stringify({ left: state.left, top: state.top })) } catch {}
  }
  const submit = (text) => {
    setHeard(text)
    setPhase('thinking')
    waiting.current = reply.current.split('|')[0]
    void actions.send(sessionId, text.trim()).catch(() => setPhase('listening'))
  }
  const dictation = useDictation((text, final) => {
    setHeard(text)
    if (!final) return
    dictation.stop()
    submit(text)
  })
  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 2600)
    return () => clearTimeout(timer)
  }, [note])
  useEffect(() => {
    if (!speech) return undefined
    let live = true
    speechCatalog(speech).then(({ catalog: next, usable }) => {
      if (!live) return
      setCatalog(next)
      setPhase(usable ? 'listening' : 'setup')
    }, () => { if (live) setPhase('setup') })
    return () => { live = false }
  }, [speech])
  const listen = phase === 'listening'
  useEffect(() => {
    if (speech || !listen || dictation.listening) return undefined
    const timer = setTimeout(() => {
      const started = dictation.start({
        continuous: false,
        onEnd: () => {},
        onError: (code) => {
          if (code === 'not-allowed' || code === 'service-not-allowed' || code === 'audio-capture') {
            setNote(t(CAPTURE_NOTES.blocked))
            setPhase('paused')
          }
        },
      })
      if (!started) setPhase('paused')
    }, 250)
    return () => clearTimeout(timer)
  }, [listen, dictation.listening])
  // Recognition stops on silence; keep listening until the user pauses or ends.
  useEffect(() => {
    if (phase !== 'listening') dictation.stop()
  }, [phase])
  // The plugin's recognizer: record one utterance, end it after a pause, transcribe it.
  useEffect(() => {
    if (!speech || !catalog || !listen) return undefined
    const own = turn.current
    let capture = null
    let frame = 0
    let stopped = false
    let smooth = 0
    const detect = turnDetector()
    const limit = Math.max(1, catalog.maxDurationSeconds - 1) * 1000
    let lastLevel = ''
    const writeLevel = (value) => {
      const next = String(value)
      if (next === lastLevel) return
      lastLevel = next
      orbRef.current?.style.setProperty('--bt-level', next)
    }
    const finish = (current) => {
      setPhase('transcribing')
      void transcribeUtterance({
        speech, catalog, capture: current,
        isCurrent: () => turn.current === own,
        ctl: transcribeCtl,
        submit,
        resume: () => setPhase('listening'),
        fail: (error) => {
          setNote(t(CAPTURE_NOTES[error?.kind] ?? "Couldn't hear that"))
          setPhase('listening')
        },
      })
    }
    openCapture().then((opened) => {
      if (stopped) { opened.cancel(); return }
      capture = opened
      const began = performance.now()
      const tick = () => {
        const now = performance.now()
        const level = capture.level()
        smooth = smooth * 0.8 + level * 0.2
        writeLevel(Math.round(smooth * 100) / 100)
        const state = detect(level, now)
        if (state === 'done' || (state === 'speech' && now - began >= limit)) {
          const current = capture
          capture = null
          writeLevel(0)
          void finish(current)
          return
        }
        // Nothing said for a whole recording: start a fresh one.
        if (state === 'waiting' && now - began >= limit) { setCycle(value => value + 1); return }
        frame = requestAnimationFrame(tick)
      }
      tick()
    }, (error) => {
      if (stopped) return
      setNote(t(CAPTURE_NOTES[error?.kind] ?? "Couldn't hear that"))
      setPhase('paused')
    })
    return () => {
      stopped = true
      cancelAnimationFrame(frame)
      capture?.cancel()
      writeLevel(0)
    }
  }, [speech, catalog, listen, cycle])
  useEffect(() => {
    if (phase !== 'thinking' || running || waiting.current === null) return undefined
    const count = lastReply.slice(0, lastReply.indexOf('|'))
    const turn = Number(lastReply.slice(lastReply.indexOf('|') + 1))
    if (count === waiting.current) return undefined
    const speak = (text) => {
      waiting.current = null
      const spoken = plainSpeech(text)
      setSaid(spoken)
      setHeard('')
      if (!spoken) { setPhase('listening'); return }
      // The cloud voice does not need speechSynthesis, and a failure comes back
      // as a note — the reply text is never read as an error and nothing plays.
      const cloud = typeof actions.synthesizeSpeech === 'function' ? replyVoice(prefs.current) : null
      if (cloud) {
        // A reply spoken by the other engine (the pref changed between replies)
        // must not overlap this one.
        window.speechSynthesis?.cancel()
        // The channel takes the whole request body; the player calls per chunk.
        player.current ??= createSpeechPlayer((text, voice, signal) => actions.synthesizeSpeech({ text, voice }, signal))
        const own = ++speechSeq.current
        setPhase('speaking')
        void settleSpeech(player.current.say(spoken, cloud), () => speechSeq.current === own, {
          failed: () => setNote(t("Couldn't read the reply")),
          done: () => setPhase(current => (current === 'speaking' ? 'listening' : current)),
        })
        return
      }
      if (!window.speechSynthesis) { setPhase('listening'); return }
      // Switching to the system engine makes any cloud say still out stale.
      speechSeq.current += 1
      player.current?.stop()
      const utterance = new SpeechSynthesisUtterance(spoken)
      utterance.lang = /[\u3400-\u9fff]/.test(spoken) ? 'zh-CN' : 'en-US'
      utterance.onend = () => setPhase(current => (current === 'speaking' ? 'listening' : current))
      utterance.onerror = utterance.onend
      setPhase('speaking')
      window.speechSynthesis.cancel()
      window.speechSynthesis.speak(utterance)
    }
    // The outline commits at turn/end but only holds a bounded preview; the
    // closing Assistant text can trail it, so the answer is read through the
    // chat view's own changes until it lands (or the Session goes away).
    return watchReply(
      () => actions.closingReply(sessionId, turn),
      listener => actions.watchTurns(sessionId, listener),
      (text) => {
        if (text === null) { waiting.current = null; setPhase('listening'); return }
        speak(text)
      })
  }, [phase, running, lastReply])
  // Unmount (close, or the pane's key moving to another Session) invalidates
  // every pending completion before it settles: the late transcript drops and
  // the say's then is stale before its state writes would land.
  useEffect(() => () => { turn.current += 1; transcribeCtl.current?.abort(); stopSpeech() }, [])
  useMicLevel(!speech && phase === 'listening' && dictation.listening, orbRef)
  const markState = phase === 'thinking' || phase === 'transcribing' ? 'thinking' : phase === 'speaking' ? 'sending' : 'idle'
  const blocked = phase === 'unsupported' || phase === 'setup' || phase === 'starting' || phase === 'preparing'
  const togglePause = () => {
    if (phase === 'paused') { setPhase('listening'); return }
    turn.current += 1
    transcribeCtl.current?.abort()
    stopSpeech()
    setPhase('paused')
  }
  // A 'preparing' phase follows the speech Remote's own catalog until the
  // provider is usable; the plugin-manager path navigates away instead.
  useEffect(() => {
    if (phase !== 'preparing' || !speech) return undefined
    let stopped = false
    let timer
    const tick = async () => {
      try {
        const { catalog: next } = await speechCatalog(speech)
        if (stopped) return
        setCatalog(next)
        const step = preparationStep(next)
        if (step.state === 'usable') { setPhase('listening'); return }
        if (step.state === 'done') {
          setPhase('setup')
          if (step.failed) setNote(t("Couldn't prepare voice input"))
          return
        }
        setNote(step.pct === undefined ? '' : t('Downloading the speech model… {pct}%', { pct: step.pct }))
      } catch { if (!stopped) { setPhase('setup'); return } }
      timer = setTimeout(tick, 1500)
    }
    timer = setTimeout(tick, 800)
    return () => { stopped = true; clearTimeout(timer) }
  }, [phase, speech])
  const openSetup = phase === 'setup' ? actions.voiceSetup(catalog?.selection?.providerId) : null
  const startSetup = () => {
    if (openSetup?.navigate) { close(); openSetup.navigate(); return }
    turn.current += 1
    transcribeCtl.current?.abort()
    stopSpeech()
    setPhase('preparing')
    void Promise.resolve(openSetup.prepare()).then((started) => {
      if (started === false) { setPhase('setup'); setNote(t("Couldn't prepare voice input")) }
    })
  }
  const caption = phase === 'speaking' ? said : heard
  const shownNote = note || dictation.note
  const paneStyle = { ...PANE_BASE, ...(pos ? { left: `${pos.left}px`, top: `${pos.top}px`, right: 'auto', bottom: 'auto' } : paneAnchored) }
  return h('div', {
    ref: paneRef,
    className: 'bt-voice-pane',
    style: paneStyle,
    'data-floating': '',
    onPointerDown: startDrag,
    onPointerMove: moveDrag,
    onPointerUp: endDrag,
    onPointerCancel: endDrag,
    onLostPointerCapture: endDrag,
  },
    h('div', { className: 'bt-voice-stage', role: 'dialog', 'aria-label': t('Voice chat with {name}', { name }), 'data-phase': phase === 'transcribing' ? 'thinking' : phase, style: { padding: '18px 18px 6px' } },
      h('div', { ref: orbRef, className: 'bt-voice-orb', style: { width: 120, height: 120, marginBottom: 4 } },
        h('span', { className: 'bt-voice-ring', 'aria-hidden': true }),
        h('span', { className: 'bt-voice-ring bt-voice-ring-2', 'aria-hidden': true }),
        bot ? h(BotMark, { bot, size: 76, state: markState, live: true, gaze: phase === 'listening' }) : room ? h(RoomAvatar, { room, roster, size: 76 }) : null),
      h('div', { className: 'bt-voice-name' }, name),
      h('div', { className: 'bt-voice-status', role: 'status' },
        phase === 'thinking' ? h(Shimmer, null, t('Thinking…'))
          : phase === 'transcribing' ? h(Shimmer, null, t('Recognizing…'))
            : VOICE_LABELS[phase] ? t(VOICE_LABELS[phase]) : ''),
      h('div', { className: 'bt-voice-caption', key: `${phase}:${caption.slice(0, 12)}` }, caption),
      openSetup ? h('button', { type: 'button', className: 'bt-voice-setup', onClick: startSetup }, t('Set up voice input')) : null,
      shownNote ? h('div', { className: 'bt-voice-note' }, shownNote) : null),
    h('div', { className: 'bt-voice-bar', style: { padding: '2px 0 14px' } },
      h('button', {
        type: 'button', className: 'bt-voice-btn', 'aria-pressed': phase === 'paused', disabled: blocked,
        'aria-label': phase === 'paused' ? t('Resume listening') : t('Pause'), onClick: togglePause,
      }, h(MicIcon, { size: 20 }), phase === 'paused' ? h('span', { className: 'bt-voice-slash', 'aria-hidden': true }) : null),
      h('button', { type: 'button', className: 'bt-voice-btn bt-voice-end', 'aria-label': t('End voice chat'), onClick: close }, h(CloseIcon))))
}
