// Composer voice dictation engine and live recording bar. Extracted from composer.js
// so desktop cold-start JS renders only the idle mic button until the user clicks Dictate.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { CheckIcon, CloseIcon, MicIcon } from './icons.js'
import { hostText, t } from './i18n.js'
import { openCapture, speechCatalog, transcribeOpenAiWave, transcribeWave } from './speech.js'

export const speechApi = () => window.SpeechRecognition ?? window.webkitSpeechRecognition
// A window that hosts DS Bot's own frontend: the desktop app's renderer sets
// `dsBotApp`, DSH Desktop sets `dshDesktop`. Neither ships a browser speech service
// (Electron has no Google speech key), so the browser's own recognizer cannot
// transcribe anything there.
const desktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}
// Whether the microphone may fall back to the browser's own recognizer. It is the
// only engine in a plain browser without the host's speech Remote, and never the
// right one in the desktop app: there it records nothing and answers "Couldn't hear
// that" whatever was said (#2425).
const browserDictationUsable = () => speechApi() !== undefined && !desktopShell()
const keepComposerFocus = event => event.preventDefault()
const WORD_EDGE = /[\p{L}\p{N}]/u
const NON_SPACED = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Thai}\p{Script=Lao}\p{Script=Khmer}\p{Script=Myanmar}]/u

/** Add boundary spaces when dictating space-delimited words next to existing word characters. */
export function spacedDictation(text, beforeChar = '', afterChar = '') {
  if (!text) return ''
  const first = text[0]
  const last = text[text.length - 1]
  const needBefore = Boolean(beforeChar) && WORD_EDGE.test(beforeChar) && WORD_EDGE.test(first) && !NON_SPACED.test(beforeChar) && !NON_SPACED.test(first)
  const needAfter = Boolean(afterChar) && WORD_EDGE.test(last) && WORD_EDGE.test(afterChar) && !NON_SPACED.test(last) && !NON_SPACED.test(afterChar)
  return `${needBefore ? ' ' : ''}${text}${needAfter ? ' ' : ''}`
}

const DEFAULT_DICTATION_LIMIT_MS = 119_500

function dictationLimitMs(catalog) {
  const byDuration = Number.isFinite(catalog?.maxDurationSeconds) ? catalog.maxDurationSeconds : 120
  // 16 kHz mono PCM16 WAV = 32,000 bytes/sec + 44-byte header.
  const byBytes = Number.isFinite(catalog?.maxAudioBytes) ? Math.max(1, (catalog.maxAudioBytes - 44) / 32000) : byDuration
  return Math.max(1000, Math.floor((Math.min(byDuration, byBytes) - 0.5) * 1000))
}

export function useDictation(onText) {
  const [listening, setListening] = useState(false)
  const [note, setNote] = useState('')
  const [noteSeq, setNoteSeq] = useState(0)
  const showNote = (text) => { setNote(text); setNoteSeq(n => n + 1) }
  const recognition = useRef(null)
  const latest = useRef(onText)
  useEffect(() => { latest.current = onText }, [onText])
  useEffect(() => () => recognition.current?.abort(), [])
  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 2600)
    return () => clearTimeout(timer)
  }, [note, noteSeq])
  const start = ({ continuous = true, onEnd, onError } = {}) => {
    const Api = speechApi()
    if (!Api) { showNote(t('Dictation is not available in this browser')); return false }
    const engine = new Api()
    engine.lang = navigator.language || 'zh-CN'
    engine.interimResults = true
    engine.continuous = continuous
    engine.onresult = (event) => {
      let interim = ''
      for (let index = event.resultIndex; index < event.results.length; index += 1) {
        const result = event.results[index]
        const text = result[0]?.transcript ?? ''
        if (result.isFinal) { if (text.trim()) latest.current(text, true) } else interim += text
      }
      if (interim) latest.current(interim, false)
    }
    engine.onerror = (event) => {
      if (event.error === 'aborted' || event.error === 'no-speech') return
      // A browser with no reachable speech service (the desktop app's engine is one)
      // fails as 'network'; that is not "nothing was heard" (#2425).
      const unreachable = event.error === 'network' || event.error === 'language-not-supported'
      showNote(event.error === 'not-allowed' || event.error === 'service-not-allowed'
        ? t('Microphone access is blocked')
        : unreachable ? t('Dictation is not available in this browser') : t("Couldn't hear that"))
      onError?.(event.error)
    }
    engine.onend = () => { setListening(false); recognition.current = null; onEnd?.() }
    recognition.current = engine
    try { engine.start(); setListening(true); return true } catch { showNote(t("Couldn't start dictation")); return false }
  }
  const stop = () => recognition.current?.stop()
  const cancel = () => {
    const engine = recognition.current
    recognition.current = null
    setListening(false)
    try { engine?.abort?.() } catch { /* ignore */ }
  }
  return { listening, note, noteSeq, start, stop, cancel }
}

const WAVE_BARS = 5
const DEFAULT_LEVELS = [0.22, 0.36, 0.28, 0.4, 0.24]

function formatDictationTime(seconds) {
  const safe = Math.max(0, Math.floor(seconds))
  const m = Math.floor(safe / 60)
  const s = safe % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function ComposerDictation({
  composerRoot,
  inputActions,
  actions,
  useRoster,
  voiceChat = true,
  disabled = false,
  autoStartToken = 0,
  onListeningChange,
  controlRef,
}) {
  const deepseekAsrEnabled = useRoster(state => state.prefs?.deepseekServices?.asr !== false)
  const asrEngine = useRoster(state => state.prefs?.voice?.asrEngine ?? 'auto')
  const preferredAsrEngine = asrEngine === 'local' || asrEngine === 'deepseek' ? asrEngine : 'auto'
  const allowDeepseekAsr = preferredAsrEngine !== 'local' && deepseekAsrEnabled
  const dictation = useDictation((text, final) => {
    if (final && inputActions) inputActions.insertText(text, inputActions.captureInsertion())
  })
  const [hostListening, setHostListening] = useState(false)
  const [hostBusy, setHostBusy] = useState(false)
  const [elapsedSec, setElapsedSec] = useState(0)
  const [levels, setLevels] = useState(DEFAULT_LEVELS)
  const hostCapture = useRef(undefined)
  const hostCatalog = useRef(undefined)
  const hostMode = useRef('speech')
  const hostAbort = useRef(undefined)
  const hostTimer = useRef(undefined)
  const browserTimer = useRef(undefined)
  const hostGen = useRef(0)
  const mounted = useRef(true)
  const clearHostTimer = () => {
    if (hostTimer.current !== undefined) {
      clearTimeout(hostTimer.current)
      hostTimer.current = undefined
    }
  }
  const clearBrowserTimer = () => {
    if (browserTimer.current !== undefined) {
      clearTimeout(browserTimer.current)
      browserTimer.current = undefined
    }
  }
  const cancelHostDictation = () => {
    hostGen.current += 1
    clearHostTimer()
    hostAbort.current?.abort?.()
    hostAbort.current = undefined
    hostCapture.current?.cancel?.()
    hostCapture.current = undefined
    hostCatalog.current = undefined
    if (mounted.current) {
      setHostListening(false)
      setHostBusy(false)
    }
  }
  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      hostGen.current += 1
      clearHostTimer()
      clearBrowserTimer()
      hostAbort.current?.abort?.()
      hostCapture.current?.cancel?.()
      onListeningChange?.(false)
    }
  }, [])
  useEffect(() => {
    if (dictation.note) actions.notice?.(dictation.note, { tone: 'warn' })
  }, [dictation.note, dictation.noteSeq])
  const listening = dictation.listening || hostListening
  useEffect(() => {
    onListeningChange?.(listening)
  }, [listening, onListeningChange])
  const cancelDictationRef = useRef(null)
  cancelDictationRef.current = () => {
    if (dictation.listening) dictation.cancel()
    if (hostListening || hostCapture.current) cancelHostDictation()
  }
  if (controlRef) {
    controlRef.current = {
      stopOrCancelForVoiceChat: () => {
        if (dictation.listening) dictation.stop()
        if (hostListening || hostBusy || hostCapture.current || hostAbort.current) cancelHostDictation()
      },
    }
  }
  useEffect(() => {
    if (!listening) {
      setElapsedSec(0)
      setLevels(DEFAULT_LEVELS)
      return undefined
    }
    const startedAt = Date.now()
    setElapsedSec(0)
    const tickSec = setInterval(() => {
      if (mounted.current) setElapsedSec(Math.floor((Date.now() - startedAt) / 1000))
    }, 500)
    let rafId = 0
    let lastSampleAt = 0
    const sampleWave = (now) => {
      if (now - lastSampleAt >= 90) {
        lastSampleAt = now
        const raw = typeof hostCapture.current?.level === 'function'
          ? hostCapture.current.level()
          : (0.28 + Math.abs(Math.sin(now / 260)) * 0.42)
        const clamped = Math.max(0.15, Math.min(1, raw))
        setLevels(prev => [...prev.slice(1 - WAVE_BARS), clamped])
      }
      if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(sampleWave)
    }
    if (typeof requestAnimationFrame === 'function') rafId = requestAnimationFrame(sampleWave)
    const onKeyDown = (event) => {
      if (event?.key !== 'Escape') return
      event.preventDefault?.()
      event.stopPropagation?.()
      cancelDictationRef.current?.()
    }
    // Keep active dictation alive across window blur so clicking outside or brief
    // OS popups never discard captured audio (#4630); hostTimer / browserTimer bound
    // duration and Escape / Cancel / Stop end it explicitly.
    window.addEventListener?.('keydown', onKeyDown, true)
    return () => {
      clearInterval(tickSec)
      if (rafId && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(rafId)
      window.removeEventListener?.('keydown', onKeyDown, true)
    }
  }, [listening])
  useEffect(() => {
    if (!dictation.listening) { clearBrowserTimer(); return undefined }
    clearBrowserTimer()
    browserTimer.current = setTimeout(() => {
      dictation.stop()
      if (mounted.current) actions.notice?.(t('That was too long to recognize'), { tone: 'warn' })
    }, DEFAULT_DICTATION_LIMIT_MS)
    return () => clearBrowserTimer()
  }, [dictation.listening])
  const finishHostDictation = (limitReached = false) => {
    clearHostTimer()
    const cap = hostCapture.current
    const cat = hostCatalog.current
    const mode = hostMode.current
    if (!cap) return
    hostCapture.current = undefined
    setHostListening(false)
    const speech = actions.speech?.()
    if (mode !== 'openai' && !speech) {
      cap.cancel?.()
      return
    }
    if (mode === 'openai' && typeof actions.transcribeVoice !== 'function') {
      cap.cancel?.()
      return
    }
    setHostBusy(true)
    const ctl = new AbortController()
    hostAbort.current = ctl
    const maxSec = mode === 'openai'
      ? 120
      : Math.min(
        Number.isFinite(cat?.maxDurationSeconds) ? cat.maxDurationSeconds : 120,
        Number.isFinite(cat?.maxAudioBytes) ? Math.max(1, (cat.maxAudioBytes - 44) / 32000) : 120,
      )
    void cap.finish(maxSec)
      .then(async (wave) => {
        if (!wave || ctl.signal.aborted || !mounted.current) return
        const text = mode === 'openai'
          ? await transcribeOpenAiWave(actions.transcribeVoice, wave, ctl.signal)
          : await transcribeWave(speech, cat, wave, ctl.signal, { allowDeepseekAsr, preferredEngine: preferredAsrEngine })
        if (text && inputActions && !ctl.signal.aborted && mounted.current) {
          const at = inputActions.captureInsertion()
          const area = composerRoot.current?.closest?.('[data-bt-composer]')?.querySelector?.('textarea')
          const value = typeof area?.value === 'string' ? area.value : ''
          const beforeChar = at && at.start > 0 ? value[at.start - 1] ?? '' : ''
          const afterChar = at && at.end < value.length ? value[at.end] ?? '' : ''
          inputActions.insertText(spacedDictation(text, beforeChar, afterChar), at)
        } else if (!text && !limitReached && mounted.current && !ctl.signal.aborted) {
          // The service answered with an empty transcript for what it received: that
          // is the recording, not the microphone or the service, so say so instead of
          // finishing silently (#2425).
          actions.notice?.(t("Couldn't hear that"), { tone: 'warn' })
        }
        if (limitReached && mounted.current) actions.notice?.(t('That was too long to recognize'), { tone: 'warn' })
      })
      .catch((error) => {
        if (ctl.signal.aborted || !mounted.current) return
        const kind = error?.kind
        const detail = typeof error?.message === 'string' && error.message.trim() !== '' ? error.message.trim() : ''
        const message = kind === 'too-long'
          ? t('That was too long to recognize')
          : ((error?.code === 'bot/unavailable' || error?.code === 'bot/refused' || (mode === 'openai' && detail !== '')) && detail !== ''
              ? hostText(detail)
              : t("Couldn't reach the speech service"))
        actions.notice?.(message, { tone: 'warn' })
      })
      .finally(() => {
        if (hostAbort.current === ctl) hostAbort.current = undefined
        if (mounted.current) setHostBusy(false)
      })
  }
  const openVoiceSettings = () => {
    actions.openSettings?.('voice')
  }
  const notifyMicBlocked = () => {
    const openSys = globalThis.dsBotApp?.microphone?.openSettings
    actions.notice?.(t('Microphone access is blocked'), {
      tone: 'warn',
      ...(typeof openSys === 'function'
        ? { action: { label: t('Open system settings'), run: () => { void openSys() } } }
        : {}),
    })
  }
  const notifyMissingSpeechModel = () => {
    actions.notice?.(t('Voice input needs its speech model'), {
      tone: 'warn',
      ...(typeof actions?.openSettings === 'function'
        ? { action: { label: t('Voice settings'), run: openVoiceSettings } }
        : {}),
    })
  }
  const toggleMic = () => {
    if (disabled || hostBusy) return
    if (dictation.listening) { dictation.stop(); return }
    if (hostListening && hostCapture.current) { finishHostDictation(false); return }
    if (asrEngine === 'openai' && typeof actions.transcribeVoice === 'function') {
      const gen = ++hostGen.current
      setHostBusy(true)
      const precheck = typeof actions.voiceStatus === 'function'
        ? Promise.resolve(actions.voiceStatus()).catch(() => ({ __failed: true }))
        : Promise.resolve(null)
      void precheck
        .then((st) => {
          if (!mounted.current || hostGen.current !== gen) return null
          if (st?.__failed) {
            actions.notice?.(t("Couldn't reach the speech service"), { tone: 'warn' })
            return null
          }
          if (st?.asr?.openai && st.asr.openai.configured !== true) {
            actions.notice?.(
              hostText(st.asr.openai.reason || t('Needs an API key')),
              {
                tone: 'warn',
                ...(typeof actions?.openSettings === 'function'
                  ? { action: { label: t('Voice settings'), run: openVoiceSettings } }
                  : {}),
              },
            )
            return null
          }
          return openCapture()
        })
        .then((cap) => {
          if (!cap) return
          if (!mounted.current || hostGen.current !== gen) { cap.cancel(); return }
          hostMode.current = 'openai'
          hostCatalog.current = null
          hostCapture.current = cap
          setHostListening(true)
          clearHostTimer()
          hostTimer.current = setTimeout(() => { finishHostDictation(true) }, DEFAULT_DICTATION_LIMIT_MS)
        })
        .catch((error) => {
          if (!mounted.current || hostGen.current !== gen) return
          if (error?.kind === 'blocked') notifyMicBlocked()
          else actions.notice?.(t("Couldn't start dictation"), { tone: 'warn' })
        })
        .finally(() => { if (mounted.current && hostGen.current === gen) setHostBusy(false) })
      return
    }
    const speech = actions.speech?.()
    if (!speech) {
      // Only fall back to the browser's cloud SpeechRecognition in Auto mode;
      // explicit Local or DeepSeek selections stay strictly on their chosen provider.
      if (preferredAsrEngine === 'auto' && browserDictationUsable()) {
        dictation.start()
        return
      }
      notifyMissingSpeechModel()
      return
    }
    const gen = ++hostGen.current
    setHostBusy(true)
    void speechCatalog(speech, { allowDeepseekAsr, preferredEngine: preferredAsrEngine })
      .then(async ({ catalog, usable }) => {
        if (!mounted.current || hostGen.current !== gen) return
        if (!usable) {
          // Only fall back to browser recognition when Auto is selected.
          if (preferredAsrEngine === 'auto' && browserDictationUsable()) {
            dictation.start()
            return
          }
          notifyMissingSpeechModel()
          return
        }
        const cap = await openCapture()
        if (!mounted.current || hostGen.current !== gen) { cap.cancel(); return }
        hostMode.current = 'speech'
        hostCatalog.current = catalog
        hostCapture.current = cap
        setHostListening(true)
        clearHostTimer()
        hostTimer.current = setTimeout(() => { finishHostDictation(true) }, dictationLimitMs(catalog))
      })
      .catch((error) => {
        if (!mounted.current || hostGen.current !== gen) return
        if (error?.kind === 'blocked') notifyMicBlocked()
        else actions.notice?.(t("Couldn't start dictation"), { tone: 'warn' })
      })
      .finally(() => { if (mounted.current && hostGen.current === gen) setHostBusy(false) })
  }
  const toggleMicRef = useRef(toggleMic)
  toggleMicRef.current = toggleMic
  const handledAutoStartRef = useRef(0)
  useEffect(() => {
    if (autoStartToken > 0 && handledAutoStartRef.current !== autoStartToken) {
      handledAutoStartRef.current = autoStartToken
      toggleMicRef.current?.()
    }
  }, [autoStartToken])
  const finishDictation = () => {
    if (dictation.listening) { dictation.stop(); return }
    if (hostListening && hostCapture.current) finishHostDictation(false)
  }
  const cancelDictation = () => {
    cancelDictationRef.current?.()
  }
  if (listening) {
    return h('div', {
      ref: voiceChat ? undefined : composerRoot,
      className: 'bt-rec-bar',
      role: 'status',
      'aria-live': 'polite',
      'aria-label': t('Recording dictation'),
    },
    h('span', { className: 'bt-rec-dot', 'aria-hidden': true }),
    h('span', { className: 'bt-rec-wave', 'aria-hidden': true },
      levels.map((lvl, index) => h('i', { key: index, style: { '--rec-lvl': lvl } }))),
    h('span', { className: 'bt-rec-time' }, formatDictationTime(elapsedSec)),
    h('button', {
      type: 'button',
      className: 'bt-rec-cancel',
      'aria-label': t('Cancel dictation'),
      title: t('Cancel dictation'),
      onMouseDown: keepComposerFocus,
      onClick: cancelDictation,
    }, h(CloseIcon)),
    h('button', {
      type: 'button',
      className: 'bt-rec-done',
      'aria-label': t('Stop dictation'),
      title: t('Stop dictation'),
      onMouseDown: keepComposerFocus,
      onClick: finishDictation,
    }, h(CheckIcon)))
  }
  return h('button', {
    ref: voiceChat ? undefined : composerRoot,
    type: 'button',
    className: 'bt-mic',
    'aria-label': hostBusy ? t('Transcribing…') : t('Dictate'),
    'aria-pressed': false,
    title: hostBusy ? t('Transcribing…') : t('Dictate'),
    'aria-busy': hostBusy || undefined,
    disabled: disabled || hostBusy,
    onMouseDown: keepComposerFocus,
    onClick: toggleMic,
  }, h(MicIcon))
}
