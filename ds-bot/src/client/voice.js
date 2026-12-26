// Live voice working pod inside DynamicIsland (non-blocking).
// Replaces the legacy full-pane voice overlay so the user can see and use
// chat, code previews, terminal, and built-in browser while speaking naturally.
import { createElement as h, useEffect, useMemo, useRef, useState } from 'react'
import { CloseIcon, MicIcon, MicOffIcon, MonitorIcon, StopIcon } from './icons.js'
import { Shimmer } from './cells.js'
import { hostText, t } from './i18n.js'
import { Segmented } from './ui/controls.js'
import { HoverTip } from './ui/hover.js'
import { IslandPanel, IslandPod } from './ui/island.js'
import { frameLayout } from './frame-layout.js'
import { preparationStep, selectedSpeechProvider, speechCatalog, transcribeWave } from './speech.js'
import { createCascadeLiveSession } from './live/cascade-session.js'
import { createRealtimeLiveSession } from './live/realtime-session.js'
import { collectWorkspaceContext, resolveRosterBot } from './live/context-collector.js'

const LIVE_LABELS = {
  connecting: 'Connecting…',
  listening: 'Listening',
  hearing: 'Hearing…',
  transcribing: 'Recognizing…',
  thinking: 'Thinking',
  speaking: 'Speaking',
  muted: 'Muted',
  setup: 'Voice input needs its speech model',
  preparing: 'Preparing voice input…',
  unsupported: 'Voice chat is not available in this browser',
}

// Preserved utility for unit-tested utterance transcription lifecycle.
export async function transcribeUtterance({ speech, catalog, capture, isCurrent, ctl, submit, resume, fail, allowDeepseekAsr }) {
  const controller = new AbortController()
  try {
    const wave = await capture.finish(catalog.maxDurationSeconds)
    if (!wave || !isCurrent() || controller.signal.aborted) { if (isCurrent()) resume(); return }
    ctl.current = controller
    const text = await transcribeWave(speech, catalog, wave, controller.signal, { allowDeepseekAsr })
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

// Preserved utility: reads a reply until it lands, then consumes it once.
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

const WAVE_BARS = [0.45, 0.9, 1, 0.78, 0.5]
const useNullHook = () => null
const useFalseHook = () => false
const useZeroHook = () => 0
const isDesktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}

function LiveWaveform({ levelRef, phase }) {
  return h('span', {
    ref: levelRef,
    className: 'bt-live-wave',
    'data-phase': phase,
    'aria-hidden': true,
  }, WAVE_BARS.map((weight, index) => h('i', { key: index, style: { '--live-bar-w': weight } })))
}

export function LiveVoicePod({
  sessionId,
  open = false,
  onToggle,
  roster,
  actions,
  useUi,
  useSessionStatus,
  useWork,
  useBrowserPages,
  useFrame,
  useSidebarPref,
}) {
  const bot = resolveRosterBot(roster, sessionId)
  const useReadStatus = useSessionStatus ?? useFalseHook
  const useReadUi = useUi ?? useNullHook
  const useReadPages = useBrowserPages ?? useNullHook
  const useReadWork = useWork ?? useZeroHook
  const useReadFrame = useFrame ?? useNullHook
  const useReadSidebarPref = useSidebarPref ?? useNullHook
  const running = useReadStatus(map => map?.get?.(sessionId)?.running === true) === true
  const runningRef = useRef(running)
  runningRef.current = running
  const prefsRef = useRef(roster?.prefs)
  prefsRef.current = roster?.prefs

  const [engine, setEngine] = useState('cascade')
  const [phase, setPhase] = useState('connecting')
  const phaseRef = useRef('connecting')
  const [caption, setCaption] = useState({ role: '', text: '' })
  const [note, setNote] = useState('')
  // Privacy-first: workspace file/browser/selection context is opt-in per Live session.
  const [attachWorkspace, setAttachWorkspace] = useState(false)
  const [setupCatalog, setSetupCatalog] = useState(null)
  const [realtimeProviders, setRealtimeProviders] = useState({ openai: false, gemini: false })
  const waveRef = useRef(null)
  const sessionRef = useRef(null)
  const mountedRef = useRef(true)
  const setupSeqRef = useRef(0)
  const setLivePhase = (next) => {
    if (phaseRef.current === 'preparing' && next !== 'preparing') {
      setupSeqRef.current += 1
    }
    phaseRef.current = next
    setPhase(next)
  }
  const attachRef = useRef(attachWorkspace)
  attachRef.current = attachWorkspace
  // Persist explicit user mute across engine switches and automatic session restarts.
  const userMutedRef = useRef(false)
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      setupSeqRef.current += 1
    }
  }, [])

  // Read live workspace context snapshot (right panel file / browser page / selection).
  const uiSnap = useReadUi(state => state)
  const browserPages = useReadPages(state => state)
  const frameSnap = useReadFrame(state => state)
  const sidebarPref = useReadSidebarPref(value => value)
  const panelVisible = (() => {
    if (!uiSnap?.details) return false
    if (!frameSnap) return true
    const layout = frameLayout({
      viewport: frameSnap.viewport,
      sidebarWidth: frameSnap.sidebarWidth,
      pref: sidebarPref ?? 'open',
      drawer: uiSnap.leftDrawer === true,
      panel: { view: uiSnap.view ?? 'details', yielded: uiSnap.panelYield === true },
    })
    return layout.panel !== 'folded'
  })()
  const [selectionTick, setSelectionTick] = useState(0)
  const uiSnapRef = useRef(uiSnap)
  uiSnapRef.current = uiSnap
  const rosterRef = useRef(roster)
  rosterRef.current = roster
  const browserPagesRef = useRef(browserPages)
  browserPagesRef.current = browserPages
  const panelVisibleRef = useRef(panelVisible)
  panelVisibleRef.current = panelVisible

  useEffect(() => {
    if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    let timer = null
    const onSelectionChange = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { timer = null; setSelectionTick(v => v + 1) }, 120)
    }
    document.addEventListener('selectionchange', onSelectionChange)
    return () => {
      document.removeEventListener('selectionchange', onSelectionChange)
      if (timer) clearTimeout(timer)
    }
  }, [])

  const workspaceContext = useMemo(
    () => collectWorkspaceContext({ ui: uiSnap, roster, sessionId, browserPages, panelVisible }),
    [
      uiSnap?.details,
      uiSnap?.view,
      uiSnap?.tab,
      uiSnap?.fileTab,
      uiSnap?.fileTabs,
      uiSnap?.rightPanel,
      panelVisible,
      roster,
      sessionId,
      browserPages,
      selectionTick,
    ],
  )

  // Watch pending approvals on this Bot so Live can verbally remind the user
  // without ever auto-confirming permissions.
  const approvalCount = useReadWork((work) => {
    if (!bot || !Array.isArray(work?.approvals)) return 0
    return work.approvals.filter(a => a.botId === bot.id && !a.roomId && a.answerable !== false).length
  }) ?? 0
  const approvalCountRef = useRef(approvalCount)
  approvalCountRef.current = approvalCount
  const prevApprovalsRef = useRef(approvalCount)
  useEffect(() => {
    if (approvalCount > prevApprovalsRef.current && sessionRef.current) {
      sessionRef.current.notifyWorkEvent(t('A tool approval is waiting for your confirmation on screen.'))
    }
    prevApprovalsRef.current = approvalCount
  }, [approvalCount])

  useEffect(() => {
    sessionRef.current?.syncRunning?.(running)
  }, [running])

  // Query host for optional Realtime provider availability (official keys only).
  useEffect(() => {
    if (typeof actions?.liveRealtimeStatus !== 'function') return undefined
    let live = true
    void Promise.resolve(actions.liveRealtimeStatus()).then((res) => {
      if (!live || !res?.providers) return
      setRealtimeProviders({
        openai: res.providers.openai?.configured === true,
        gemini: res.providers.gemini?.configured === true,
      })
    }).catch(() => {})
    return () => { live = false }
  }, [actions])

  useEffect(() => {
    if (!note) return undefined
    const timer = setTimeout(() => setNote(''), 3200)
    return () => clearTimeout(timer)
  }, [note])

  // Mount & drive the active LiveSession (cascade by default, or openai/gemini Realtime).
  useEffect(() => {
    let live = true
    const writeLevel = (val) => {
      waveRef.current?.style.setProperty('--bt-level', String(val))
    }
    const common = {
      sessionId,
      actions,
      getPrefs: () => prefsRef.current,
      getRunning: () => runningRef.current,
      getWorkspaceContext: () => collectWorkspaceContext({
        ui: uiSnapRef.current,
        roster: rosterRef.current,
        sessionId,
        browserPages: browserPagesRef.current,
        panelVisible: panelVisibleRef.current,
      }),
      getAttachWorkspace: () => attachRef.current,
      getInitialMuted: () => userMutedRef.current,
      getWorkSummary: () => (approvalCountRef.current > 0 ? 'Waiting for user approval' : runningRef.current ? 'Working' : 'Idle'),
      onState: (next) => { if (live) setLivePhase(next) },
      onCaption: (next) => { if (live) setCaption(next) },
      onLevel: (val) => { if (live) writeLevel(val) },
      onNote: (msg) => { if (live) setNote(hostText(msg)) },
      onSetupNeeded: (cat) => { if (live) setSetupCatalog(cat ?? null) },
    }
    const session = engine === 'cascade'
      ? createCascadeLiveSession(common)
      : createRealtimeLiveSession({ ...common, provider: engine })
    sessionRef.current = session
    void session.start()
    return () => {
      live = false
      setupSeqRef.current += 1
      session.stop()
      if (sessionRef.current === session) sessionRef.current = null
      writeLevel(0)
    }
  }, [sessionId, engine, actions])

  // Poll speech model preparation while in 'preparing' phase.
  const allowDeepseekAsr = roster?.prefs?.deepseekServices?.asr !== false
  useEffect(() => {
    if (phase !== 'preparing' || engine !== 'cascade') return undefined
    const speech = typeof actions?.speech === 'function' ? actions.speech() : undefined
    if (!speech) return undefined
    let stopped = false
    let timer
    const tick = async () => {
      try {
        const { catalog: next } = await speechCatalog(speech, { allowDeepseekAsr })
        if (stopped) return
        setSetupCatalog(next)
        const step = preparationStep(next, { allowDeepseekAsr })
        if (step.state === 'usable') {
          setLivePhase('connecting')
          void sessionRef.current?.start()
          return
        }
        if (step.state === 'done') {
          setLivePhase('setup')
          if (step.failed) setNote(t("Couldn't prepare voice input"))
          else if (step.reason === 'sign-in-required') setNote(t('Sign in to DeepSeek to use cloud speech recognition'))
          else if (typeof step.reason === 'string' && step.reason !== '') setNote(hostText(step.reason))
          return
        }
        setNote(step.pct === undefined ? '' : t('Downloading the speech model… {pct}%', { pct: step.pct }))
      } catch {
        if (!stopped) { setLivePhase('setup'); return }
      }
      timer = setTimeout(tick, 1500)
    }
    timer = setTimeout(tick, 800)
    return () => { stopped = true; clearTimeout(timer) }
  }, [phase, engine, actions, allowDeepseekAsr])

  const close = (event) => {
    event?.stopPropagation?.()
    setupSeqRef.current += 1
    sessionRef.current?.stop()
    actions?.closeVoice?.()
  }

  const toggleMute = (event) => {
    event.stopPropagation()
    if (phase === 'muted') {
      userMutedRef.current = false
      sessionRef.current?.unmute()
    } else {
      userMutedRef.current = true
      sessionRef.current?.mute()
    }
  }

  const toggleAttach = (event) => {
    event.stopPropagation()
    setAttachWorkspace(value => !value)
  }

  const interruptSpeech = (event) => {
    event.stopPropagation()
    sessionRef.current?.interrupt()
  }

  const setupProviderId = selectedSpeechProvider(setupCatalog, { allowDeepseekAsr })?.id
  const openSetup = phase === 'setup' && typeof actions?.voiceSetup === 'function'
    ? actions.voiceSetup(setupProviderId)
    : null
  const startSetup = () => {
    if (!openSetup) return
    if (openSetup.navigate) { close(); openSetup.navigate(); return }
    const seq = ++setupSeqRef.current
    setLivePhase('preparing')
    void Promise.resolve()
      .then(() => openSetup.prepare())
      .then((started) => {
        if (!mountedRef.current || setupSeqRef.current !== seq || phaseRef.current !== 'preparing') return
        if (started === false) { setLivePhase('setup'); setNote(t("Couldn't prepare voice input")) }
      })
      .catch((error) => {
        if (!mountedRef.current || setupSeqRef.current !== seq || phaseRef.current !== 'preparing') return
        setLivePhase('setup')
        const message = typeof error?.message === 'string' && error.message.trim() !== ''
          ? hostText(error.message)
          : t("Couldn't prepare voice input")
        setNote(message)
      })
  }

  const blocked = phase === 'unsupported' || phase === 'setup' || phase === 'preparing' || phase === 'connecting'
  const muted = phase === 'muted'
  const speaking = phase === 'speaking'
  const labelNode = phase === 'thinking' || phase === 'transcribing'
    ? h(Shimmer, null, t(LIVE_LABELS[phase]))
    : t(LIVE_LABELS[phase] ?? 'Live voice')

  const desktopShell = isDesktopShell()
  const engineOptions = [
    ['cascade', t('Standard')],
    ...(realtimeProviders.openai ? [['openai', 'OpenAI Live']] : []),
    ...(!desktopShell && realtimeProviders.gemini ? [['gemini', 'Gemini Live']] : []),
  ]

  const barActions = h('span', { className: 'bt-live-acts', onClick: event => event.stopPropagation() },
    speaking ? h(HoverTip, { label: t('Stop speaking') },
      h('button', {
        type: 'button',
        className: 'bt-live-act',
        'aria-label': t('Stop speaking'),
        onClick: interruptSpeech,
      }, h(StopIcon))) : null,
    h(HoverTip, { label: muted ? t('Unmute microphone') : t('Mute microphone') },
      h('button', {
        type: 'button',
        className: 'bt-live-act',
        'data-active': muted ? '' : undefined,
        'aria-pressed': muted,
        'aria-label': muted ? t('Unmute microphone') : t('Mute microphone'),
        disabled: blocked,
        onClick: toggleMute,
      }, muted ? h(MicOffIcon) : h(MicIcon))),
    h(HoverTip, { label: attachWorkspace ? t('Workspace context attached') : t('Attach workspace context') },
      h('button', {
        type: 'button',
        className: 'bt-live-act',
        'data-accent': attachWorkspace ? '' : undefined,
        'aria-pressed': attachWorkspace,
        'aria-label': attachWorkspace ? t('Detach workspace context') : t('Attach workspace context'),
        onClick: toggleAttach,
      }, h(MonitorIcon))),
    h(HoverTip, { label: t('End live voice') },
      h('button', {
        type: 'button',
        className: 'bt-live-act bt-live-act-end',
        'aria-label': t('End live voice'),
        onClick: close,
      }, h(CloseIcon))))

  const setupAutoOpened = useRef(false)
  useEffect(() => {
    if (phase === 'setup' && !open && !setupAutoOpened.current) {
      setupAutoOpened.current = true
      onToggle?.()
    }
    if (phase !== 'setup') setupAutoOpened.current = false
  }, [phase, open, onToggle])

  const hasPanelContent = Boolean(
    caption.text
    || (attachWorkspace && workspaceContext?.summary)
    || engineOptions.length > 1
    || openSetup
    || note,
  )

  const panel = hasPanelContent ? h(IslandPanel, { label: t('Live voice'), className: 'bt-live-panel' },
    caption.text ? h('div', { className: 'bt-live-caption', 'data-role': caption.role }, caption.text) : null,
    attachWorkspace && workspaceContext?.summary
      ? h('div', { className: 'bt-live-ctx' },
        h(MonitorIcon),
        h('span', { className: 'bt-live-ctx-text' }, workspaceContext.summary))
      : null,
    engineOptions.length > 1
      ? h('div', { className: 'bt-live-engine' },
        h(Segmented, { label: t('Live voice engine'), value: engine },
          engineOptions.map(([id, text]) => h('button', {
            key: id,
            type: 'button',
            'aria-pressed': engine === id,
            onClick: () => { if (engine !== id) setEngine(id) },
          }, text))))
      : null,
    openSetup ? h('div', { className: 'bt-live-setup-row' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: startSetup }, t('Set up voice input'))) : null,
    note ? h('div', { className: 'bt-live-note', role: 'alert' }, note) : null) : null

  return h(IslandPod, {
    icon: h(LiveWaveform, { levelRef: waveRef, phase }),
    label: labelNode,
    meta: attachWorkspace && workspaceContext?.label && !open ? workspaceContext.label : null,
    action: barActions,
    splitAction: true,
    open: hasPanelContent && open,
    expandable: hasPanelContent,
    onClick: hasPanelContent ? onToggle : null,
    barClassName: 'bt-live-pod-bar',
    barAttrs: {
      'data-live-voice': '',
      'data-phase': phase,
    },
    panel,
  })
}

// Keep VoiceMode exported as an alias for any external caller expecting it.
export const VoiceMode = LiveVoicePod
