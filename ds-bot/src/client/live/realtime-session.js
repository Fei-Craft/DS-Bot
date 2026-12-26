// Optional native Realtime LiveSession front-end (OpenAI Realtime via WebRTC &
// Gemini Live via BidiGenerateContent WebSocket). Keeps permanent API keys on
// the host (ephemeral tokens only) and delegates all real work (code, terminal,
// browser, CLI, memory) to DS Bot via 4 minimal bridge tools.
import { base64Of } from '../speech.js'
import { bytesOf, speechController } from '../speech-playback.js'
import { decodePcm16ToFloat32, openLiveAudioCapture } from './audio-engine.js'
import { buildLiveContextPayload } from './context-collector.js'

const GEMINI_LIVE_WS = 'wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1alpha.GenerativeService.BidiGenerateContentConstrained'
const OPENAI_REALTIME_URL = 'https://api.openai.com/v1/realtime'
const DEFAULT_CONNECT_TIMEOUT_MS = 20_000
const isDesktopShell = () => {
  const scope = typeof window === 'undefined' ? globalThis : window
  return Boolean(scope?.dsBotApp ?? scope?.dshDesktop ?? globalThis.dsBotApp ?? globalThis.dshDesktop)
}

export const REALTIME_BRIDGE_TOOLS = Object.freeze([
  {
    name: 'dispatch_work',
    description: 'Send a concrete task or request to the Bot so it executes tools, edits code, runs commands, or uses the browser in the main chat.',
    parameters: {
      type: 'object',
      properties: { instruction: { type: 'string', description: 'Clear instruction for the Bot to execute.' } },
      required: ['instruction'],
    },
  },
  {
    name: 'steer_current_work',
    description: 'Steer or redirect work the Bot is currently executing.',
    parameters: {
      type: 'object',
      properties: { instruction: { type: 'string', description: 'Correction or updated direction.' } },
      required: ['instruction'],
    },
  },
  {
    name: 'read_work_status',
    description: 'Read the Bot current running status and any pending approvals or questions.',
    parameters: { type: 'object', properties: {} },
  },
  {
    name: 'read_workspace_context',
    description: 'Read the currently open file, browser URL, or highlighted text in the user workspace when workspace context sharing is enabled.',
    parameters: { type: 'object', properties: {} },
  },
])

async function decodeWsPayload(data) {
  if (typeof data === 'string') return data
  if (typeof Blob !== 'undefined' && data instanceof Blob) return data.text()
  if (data instanceof ArrayBuffer) return new TextDecoder().decode(new Uint8Array(data))
  if (ArrayBuffer.isView(data)) return new TextDecoder().decode(new Uint8Array(data.buffer, data.byteOffset, data.byteLength))
  return ''
}

export function createRealtimeLiveSession({
  provider, // 'openai' | 'gemini'
  sessionId,
  actions,
  getRunning,
  getWorkSummary,
  getWorkspaceContext,
  getAttachWorkspace,
  getInitialMuted,
  connectTimeoutMs = DEFAULT_CONNECT_TIMEOUT_MS,
  onState,
  onCaption,
  onLevel,
  onNote,
} = {}) {
  let active = false
  let connected = false
  let phase = 'idle'
  let muted = false
  let suspendedByReadAloud = false
  let startGen = 0
  let pc = null
  let dc = null
  let remoteAudio = null
  let ws = null
  let capture = null
  let outAudioCtx = null
  let nextPlayTime = 0
  let activeSources = new Set()
  let levelFrame = 0
  let decodeChain = Promise.resolve()
  let sessionCtl = null
  let cancelHandshake = null
  let connectTimer = null
  let geminiTurnInFlight = false
  let geminiAwaitingReply = false
  let silencedGeminiTurn = false
  const activeGeminiToolCalls = new Set()
  const isGeminiGenerationActive = () => geminiTurnInFlight || activeGeminiToolCalls.size > 0 || geminiAwaitingReply

  const clearConnectTimer = () => {
    if (connectTimer !== null) {
      clearTimeout(connectTimer)
      connectTimer = null
    }
  }

  const safeDcSend = (channel, payload) => {
    if (!channel || channel.readyState !== 'open') return false
    try {
      channel.send(typeof payload === 'string' ? payload : JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const safeWsSend = (socket, payload) => {
    if (!socket || socket.readyState !== WebSocket.OPEN) return false
    try {
      socket.send(typeof payload === 'string' ? payload : JSON.stringify(payload))
      return true
    } catch {
      return false
    }
  }

  const emitPhase = (next) => {
    if (phase === next) return
    phase = next
    onState?.(next)
  }

  const clearGeminiAudio = () => {
    for (const src of activeSources) {
      try { src.stop() } catch {}
    }
    activeSources.clear()
    if (outAudioCtx) nextPlayTime = outAudioCtx.currentTime
  }

  const teardownTransport = () => {
    connected = false
    geminiTurnInFlight = false
    geminiAwaitingReply = false
    silencedGeminiTurn = false
    activeGeminiToolCalls.clear()
    clearConnectTimer()
    sessionCtl?.abort()
    sessionCtl = null
    const rejectHandshake = cancelHandshake
    cancelHandshake = null
    rejectHandshake?.(new Error('Realtime session closed'))
    cancelAnimationFrame(levelFrame)
    levelFrame = 0
    clearGeminiAudio()
    const prevDc = dc
    const prevPc = pc
    const prevWs = ws
    dc = null
    pc = null
    ws = null
    if (prevDc) {
      prevDc.onopen = prevDc.onmessage = prevDc.onclose = prevDc.onerror = null
      try { prevDc.close() } catch {}
    }
    if (prevPc) {
      prevPc.ontrack = prevPc.onconnectionstatechange = null
      try { prevPc.close() } catch {}
    }
    if (prevWs) {
      prevWs.onopen = prevWs.onmessage = prevWs.onclose = prevWs.onerror = null
      try { prevWs.close() } catch {}
    }
    if (remoteAudio) {
      remoteAudio.pause()
      remoteAudio.srcObject = null
      remoteAudio = null
    }
    void outAudioCtx?.close().catch(() => {})
    outAudioCtx = null
    nextPlayTime = 0
    decodeChain = Promise.resolve()
    capture?.close()
    capture = null
    onLevel?.(0)
  }

  const armConnectTimeout = (ownStart, label) => {
    clearConnectTimer()
    const ms = Number.isFinite(connectTimeoutMs) && connectTimeoutMs > 0 ? connectTimeoutMs : DEFAULT_CONNECT_TIMEOUT_MS
    connectTimer = setTimeout(() => {
      connectTimer = null
      if (!active || ownStart !== startGen || connected) return
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.(`${label} connection timed out`)
      emitPhase('muted')
    }, ms)
  }

  const executeBridgeTool = async (name, rawArgs) => {
    const args = typeof rawArgs === 'string'
      ? (() => { try { return JSON.parse(rawArgs) } catch { return {} } })()
      : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {})
    const attached = getAttachWorkspace?.() === true
    const liveContext = buildLiveContextPayload({
      attachWorkspace: attached,
      workspace: attached ? getWorkspaceContext?.() : null,
    })
    if (name === 'dispatch_work') {
      const instruction = String(args.instruction ?? '').trim()
      if (!instruction) return { ok: false, error: 'instruction is required' }
      await actions.send(sessionId, instruction, { liveContext })
      return { ok: true, status: 'dispatched' }
    }
    if (name === 'steer_current_work') {
      const instruction = String(args.instruction ?? '').trim()
      if (!instruction) return { ok: false, error: 'instruction is required' }
      await actions.send(sessionId, instruction, { mode: 'steer', liveContext })
      return { ok: true, status: 'steered' }
    }
    if (name === 'read_work_status') {
      return {
        ok: true,
        running: getRunning?.() === true,
        summary: getWorkSummary?.() || 'idle',
      }
    }
    if (name === 'read_workspace_context') {
      // Strictly respect user privacy consent when workspace attachment is toggled off.
      if (!attached) {
        return { ok: false, disabled: true, workspace: null, message: 'Workspace context sharing is turned off by the user.' }
      }
      return {
        ok: true,
        workspace: getWorkspaceContext?.() ?? null,
      }
    }
    return { ok: false, error: `Unknown tool: ${name}` }
  }

  const playGeminiPcm24k = (base64) => {
    if (!active || muted || suspendedByReadAloud || !base64) return
    if (!outAudioCtx) outAudioCtx = new AudioContext({ sampleRate: 24000 })
    if (outAudioCtx.state === 'suspended' && typeof outAudioCtx.resume === 'function') {
      void outAudioCtx.resume().catch(() => {})
    }
    const float32 = decodePcm16ToFloat32(bytesOf(base64))
    if (float32.length === 0) return
    const buffer = outAudioCtx.createBuffer(1, float32.length, 24000)
    buffer.copyToChannel(float32, 0)
    const src = outAudioCtx.createBufferSource()
    src.buffer = buffer
    src.connect(outAudioCtx.destination)
    const startAt = Math.max(outAudioCtx.currentTime, nextPlayTime)
    nextPlayTime = startAt + buffer.duration
    activeSources.add(src)
    emitPhase('speaking')
    src.onended = () => {
      activeSources.delete(src)
      if (active && activeSources.size === 0 && phase === 'speaking') {
        emitPhase(muted ? 'muted' : 'listening')
      }
    }
    src.start(startAt)
  }

  const startLevelMeter = () => {
    let smooth = 0
    const tick = () => {
      if (!active || !capture) return
      smooth = smooth * 0.78 + capture.level() * 0.22
      onLevel?.(Math.round(smooth * 100) / 100)
      levelFrame = requestAnimationFrame(tick)
    }
    levelFrame = requestAnimationFrame(tick)
  }

  const startOpenAiWebRtc = async (ownStart) => {
    const opened = await openLiveAudioCapture({ preRollMs: 0 })
    if (!active || ownStart !== startGen) { opened.close(); return }
    capture = opened
    if (muted || suspendedByReadAloud) capture.setMuted(true)
    startLevelMeter()
    armConnectTimeout(ownStart, 'OpenAI Realtime')

    let sessionInfo = null
    const peer = new RTCPeerConnection()
    pc = peer
    const audioEl = new Audio()
    audioEl.autoplay = true
    audioEl.muted = muted || suspendedByReadAloud
    remoteAudio = audioEl
    peer.ontrack = (event) => {
      if (remoteAudio !== audioEl) return
      const stream = event?.streams?.[0]
        ?? (event?.track && typeof MediaStream === 'function' ? new MediaStream([event.track]) : null)
      if (!stream) return
      audioEl.srcObject = stream
      void Promise.resolve(audioEl.play?.()).catch(() => {})
    }
    peer.onconnectionstatechange = () => {
      if (!active || ownStart !== startGen || pc !== peer) return
      if (peer.connectionState === 'failed' || peer.connectionState === 'closed' || peer.connectionState === 'disconnected') {
        startGen += 1
        teardownTransport()
        muted = true
        onNote?.('Realtime session disconnected')
        emitPhase('muted')
      }
    }
    for (const track of capture.stream.getTracks()) peer.addTrack(track, capture.stream)

    const channel = peer.createDataChannel('oai-events')
    dc = channel
    const handleOpenAiChannelDrop = (message) => {
      if (!active || ownStart !== startGen || dc !== channel) return
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.(message)
      emitPhase('muted')
    }
    channel.onclose = () => handleOpenAiChannelDrop('Realtime session disconnected')
    channel.onerror = () => handleOpenAiChannelDrop('Realtime connection error')
    channel.onopen = () => {
      if (!active || ownStart !== startGen || dc !== channel) return
      clearConnectTimer()
      connected = true
      const sent = safeDcSend(channel, {
        type: 'session.update',
        session: {
          instructions: sessionInfo?.instructions,
          tools: REALTIME_BRIDGE_TOOLS.map(tool => ({ type: 'function', ...tool })),
          turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true },
          input_audio_transcription: { model: 'gpt-4o-mini-transcribe' },
        },
      })
      if (!sent) {
        handleOpenAiChannelDrop('Realtime connection error')
        return
      }
      emitPhase(muted ? 'muted' : 'listening')
    }
    channel.onmessage = (event) => {
      if (!active || ownStart !== startGen) return
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      if (msg.type === 'input_audio_buffer.speech_started') {
        if (!muted && !suspendedByReadAloud) emitPhase('hearing')
      } else if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.transcript) {
        onCaption?.({ role: 'user', text: String(msg.transcript).trim() })
      } else if (msg.type === 'response.audio_transcript.delta' && msg.delta) {
        if (!muted && !suspendedByReadAloud) emitPhase('speaking')
      } else if (msg.type === 'response.audio_transcript.done' && msg.transcript) {
        onCaption?.({ role: 'bot', text: String(msg.transcript).trim() })
      } else if (msg.type === 'response.done') {
        if (phase === 'speaking' || phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
      } else if (msg.type === 'response.function_call_arguments.done') {
        if (!muted) emitPhase('thinking')
        void executeBridgeTool(msg.name, msg.arguments)
          .catch((err) => {
            const message = err?.message ?? String(err)
            onNote?.(message)
            return { ok: false, error: message }
          })
          .then((result) => {
            if (!active || ownStart !== startGen) return
            const sentOutput = safeDcSend(dc, {
              type: 'conversation.item.create',
              item: { type: 'function_call_output', call_id: msg.call_id, output: JSON.stringify(result) },
            })
            const sentCreate = sentOutput && safeDcSend(dc, { type: 'response.create' })
            if (!sentCreate && phase === 'thinking') {
              emitPhase(muted ? 'muted' : 'listening')
            }
          })
      } else if (msg.type === 'error') {
        onNote?.(msg.error?.message || 'Realtime connection error')
      }
    }

    // Create the SDP offer first and exchange it through the same-origin host route
    // so Desktop's strict `connect-src 'self' blob:` CSP stays intact and no ephemeral
    // credential even needs to leave the host.
    const offer = await peer.createOffer()
    await peer.setLocalDescription(offer)
    if (!active || ownStart !== startGen) return
    const ctl = new AbortController()
    sessionCtl = ctl
    let tokenInfo
    let answerSdp = ''
    try {
      tokenInfo = await actions.createRealtimeSession({
        provider: 'openai',
        sessionId,
        sdp: offer.sdp,
      }, ctl.signal)
      if (!active || ownStart !== startGen) return
      sessionInfo = tokenInfo
      answerSdp = typeof tokenInfo?.answerSdp === 'string' ? tokenInfo.answerSdp : ''
      if (!answerSdp) {
        if (isDesktopShell()) {
          throw new Error('OpenAI Realtime SDP exchange requires host signaling on desktop')
        }
        const model = encodeURIComponent(tokenInfo.model || 'gpt-4o-realtime-preview')
        const res = await fetch(`${OPENAI_REALTIME_URL}?model=${model}`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tokenInfo.token}`,
            'Content-Type': 'application/sdp',
          },
          body: offer.sdp,
          signal: ctl.signal,
        })
        if (!res.ok) throw new Error(`OpenAI Realtime handshake failed (HTTP ${res.status})`)
        answerSdp = await res.text()
      }
    } finally {
      if (sessionCtl === ctl) sessionCtl = null
    }
    if (!active || ownStart !== startGen) return
    await peer.setRemoteDescription({ type: 'answer', sdp: answerSdp })
  }

  const startGeminiWebSocket = async (ownStart) => {
    if (isDesktopShell()) {
      throw new Error('Gemini Live WebSocket is blocked by the desktop renderer connection policy')
    }
    const ctl = new AbortController()
    sessionCtl = ctl
    let tokenInfo
    try {
      tokenInfo = await actions.createRealtimeSession({ provider: 'gemini', sessionId }, ctl.signal)
    } finally {
      if (sessionCtl === ctl) sessionCtl = null
    }
    if (!active || ownStart !== startGen) return
    // Acquire mic capture BEFORE opening WebSocket so failed mic permission never
    // leaks a live socket, and attach message handlers BEFORE sending setup so
    // setupComplete can never be dropped.
    let setupReady = false
    const opened = await openLiveAudioCapture({
      preRollMs: 0,
      onPcm16: (pcmBytes) => {
        if (!active || !setupReady || muted || suspendedByReadAloud) return
        safeWsSend(ws, {
          realtimeInput: {
            mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: base64Of(pcmBytes) }],
          },
        })
      },
    })
    if (!active || ownStart !== startGen) { opened.close(); return }
    capture = opened
    if (muted || suspendedByReadAloud) capture.setMuted(true)
    startLevelMeter()
    armConnectTimeout(ownStart, 'Gemini Live')

    // Per `@google/genai` (dist/node/index.cjs): ephemeral `auth_tokens/...` tokens MUST
    // connect to `BidiGenerateContentConstrained` using `access_token=<token>` (whereas
    // `key=` is only for permanent API keys on `BidiGenerateContent`).
    const url = `${tokenInfo.wsUrl || GEMINI_LIVE_WS}?access_token=${encodeURIComponent(tokenInfo.token)}`
    const socket = new WebSocket(url)
    ws = socket

    socket.onmessage = (event) => {
      if (!active || ownStart !== startGen) return
      const payload = event.data
      // Serialize async Blob/ArrayBuffer decoding so rapid PCM frames and
      // serverContent.interrupted signals are always processed strictly in order.
      decodeChain = decodeChain.then(async () => {
        if (!active || ownStart !== startGen || ws !== socket) return
        const raw = await decodeWsPayload(payload)
        if (!active || ownStart !== startGen || ws !== socket || !raw) return
        let msg
        try { msg = JSON.parse(raw) } catch { return }
        if (msg.setupComplete) {
          clearConnectTimer()
          setupReady = true
          connected = true
          emitPhase(muted ? 'muted' : 'listening')
          return
        }
        if (msg.serverContent?.interrupted) {
          geminiTurnInFlight = false
          geminiAwaitingReply = false
          if (activeGeminiToolCalls.size === 0) silencedGeminiTurn = false
          clearGeminiAudio()
          emitPhase(muted ? 'muted' : 'listening')
          return
        }
        const cancelledIds = msg.toolCallCancellation?.ids
        if (Array.isArray(cancelledIds) && cancelledIds.length > 0) {
          const cancelled = new Set(cancelledIds)
          for (const entry of activeGeminiToolCalls) {
            if (entry.id !== null && cancelled.has(entry.id)) {
              activeGeminiToolCalls.delete(entry)
            }
          }
          if (!isGeminiGenerationActive()) {
            silencedGeminiTurn = false
            if (phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
          }
        }
        const parts = msg.serverContent?.modelTurn?.parts
        if (Array.isArray(parts)) {
          geminiTurnInFlight = true
          geminiAwaitingReply = false
          if (muted || suspendedByReadAloud) {
            silencedGeminiTurn = true
          } else if (!silencedGeminiTurn) {
            for (const part of parts) {
              if (part.inlineData?.data) playGeminiPcm24k(part.inlineData.data)
              if (typeof part.text === 'string' && part.text.trim()) {
                onCaption?.({ role: 'bot', text: part.text.trim() })
              }
            }
          }
        }
        if (msg.serverContent?.turnComplete) {
          geminiTurnInFlight = false
          geminiAwaitingReply = false
          if (activeGeminiToolCalls.size === 0) silencedGeminiTurn = false
          if (activeSources.size === 0 && (phase === 'thinking' || phase === 'speaking')) {
            emitPhase(muted ? 'muted' : 'listening')
          }
        }
        const calls = msg.toolCall?.functionCalls
        if (Array.isArray(calls) && calls.length > 0) {
          const entries = calls.map(call => ({ id: call?.id ?? null, call }))
          for (const entry of entries) activeGeminiToolCalls.add(entry)
          geminiAwaitingReply = false
          if (!muted && !suspendedByReadAloud && !silencedGeminiTurn) emitPhase('thinking')
          void Promise.all(entries.map(async (entry) => ({
            entry,
            id: entry.call.id,
            name: entry.call.name,
            response: await executeBridgeTool(entry.call.name, entry.call.args).catch(err => ({ ok: false, error: err?.message ?? String(err) })),
          }))).then((results) => {
            if (!active || ownStart !== startGen || ws !== socket) return
            const liveResponses = []
            for (const { entry, id, name, response } of results) {
              if (activeGeminiToolCalls.delete(entry)) {
                liveResponses.push({ id, name, response })
              }
            }
            if (liveResponses.length === 0) {
              if (!isGeminiGenerationActive()) silencedGeminiTurn = false
              if (phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
              return
            }
            if (safeWsSend(socket, { toolResponse: { functionResponses: liveResponses } })) {
              geminiAwaitingReply = true
            } else {
              if (!isGeminiGenerationActive()) silencedGeminiTurn = false
              if (phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
            }
          })
        }
      }).catch(() => {})
    }

    socket.onclose = () => {
      if (!active || ownStart !== startGen || ws !== socket) return
      startGen += 1
      teardownTransport()
      muted = true
      onNote?.('Realtime session disconnected')
      emitPhase('muted')
    }

    await new Promise((resolve, reject) => {
      let settled = false
      const done = (fn, arg) => {
        if (settled) return
        settled = true
        if (cancelHandshake === abortHandshake) cancelHandshake = null
        socket.onopen = null
        socket.onerror = null
        fn(arg)
      }
      const abortHandshake = err => done(reject, err)
      cancelHandshake = abortHandshake
      socket.onopen = () => done(resolve)
      socket.onerror = () => done(reject, new Error('Gemini Live connection failed'))
      const onDisconnect = socket.onclose
      socket.onclose = (ev) => {
        if (!settled) done(reject, new Error('Gemini Live connection closed during handshake'))
        else onDisconnect?.(ev)
      }
    })
    if (!active || ownStart !== startGen) { teardownTransport(); return }

    if (!safeWsSend(socket, {
      setup: {
        model: tokenInfo.model || 'models/gemini-2.5-flash-native-audio-preview-12-2025',
        generationConfig: {
          responseModalities: ['AUDIO'],
        },
        systemInstruction: { parts: [{ text: tokenInfo.instructions }] },
        tools: [{ functionDeclarations: REALTIME_BRIDGE_TOOLS }],
      },
    })) {
      throw new Error('Gemini Live setup send failed')
    }
  }

  const cancelOpenAiOutput = () => {
    if (dc?.readyState !== 'open') return
    try { dc.send(JSON.stringify({ type: 'response.cancel' })) } catch {}
    try { dc.send(JSON.stringify({ type: 'output_audio_buffer.clear' })) } catch {}
  }

  const liveAudioOwner = {
    onSuspend() {
      suspendedByReadAloud = true
      if (ws && isGeminiGenerationActive()) silencedGeminiTurn = true
      capture?.setMuted(true)
      clearGeminiAudio()
      if (remoteAudio) remoteAudio.muted = true
      cancelOpenAiOutput()
      onLevel?.(0)
      if (active && (phase === 'speaking' || phase === 'hearing')) {
        emitPhase(muted ? 'muted' : 'listening')
      }
    },
    onResume() {
      if (!suspendedByReadAloud) return
      suspendedByReadAloud = false
      if (!isGeminiGenerationActive()) silencedGeminiTurn = false
      if (!active || muted) return
      capture?.setMuted(false)
      if (remoteAudio) remoteAudio.muted = false
    },
  }

  const start = async ({ ignoreInitialMuted = false } = {}) => {
    const ownStart = ++startGen
    active = true
    muted = !ignoreInitialMuted && getInitialMuted?.() === true
    suspendedByReadAloud = false
    teardownTransport()
    if (muted) {
      // Defer microphone acquisition and upstream Realtime connection until
      // the user explicitly presses Unmute.
      emitPhase('muted')
      return
    }
    emitPhase('connecting')
    speechController.claimLive(liveAudioOwner)
    try {
      if (provider === 'openai') await startOpenAiWebRtc(ownStart)
      else if (provider === 'gemini') await startGeminiWebSocket(ownStart)
      else throw new Error(`Unsupported realtime provider: ${provider}`)
    } catch (error) {
      if (!active || ownStart !== startGen) return
      teardownTransport()
      muted = true
      onNote?.(error?.message || "Couldn't start Realtime session")
      emitPhase('muted')
    }
  }

  return {
    kind: provider,
    start,
    mute() {
      muted = true
      if (ws && isGeminiGenerationActive()) silencedGeminiTurn = true
      capture?.setMuted(true)
      clearGeminiAudio()
      if (remoteAudio) remoteAudio.muted = true
      cancelOpenAiOutput()
      onLevel?.(0)
      emitPhase('muted')
    },
    unmute() {
      if (!active) return
      if (!connected || !capture) {
        void start({ ignoreInitialMuted: true })
        return
      }
      muted = false
      suspendedByReadAloud = false
      if (!isGeminiGenerationActive()) silencedGeminiTurn = false
      speechController.claimLive(liveAudioOwner)
      capture.setMuted(false)
      if (remoteAudio) remoteAudio.muted = false
      emitPhase('listening')
    },
    interrupt() {
      if (ws && isGeminiGenerationActive()) silencedGeminiTurn = true
      clearGeminiAudio()
      cancelOpenAiOutput()
      if (active && (phase === 'speaking' || phase === 'thinking')) emitPhase(muted ? 'muted' : 'listening')
    },
    notifyWorkEvent(summary) {
      if (!active || muted || suspendedByReadAloud || !connected || !summary) return
      if (dc?.readyState === 'open') {
        if (safeDcSend(dc, {
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `[Background work update] ${summary}. Briefly report this to the user aloud.` }],
          },
        })) {
          safeDcSend(dc, { type: 'response.create' })
        }
      } else if (ws?.readyState === WebSocket.OPEN) {
        if (safeWsSend(ws, {
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: `[Background work update] ${summary}. Briefly report this to the user aloud.` }] }],
            turnComplete: true,
          },
        })) {
          if (!isGeminiGenerationActive()) silencedGeminiTurn = false
          geminiAwaitingReply = true
        }
      }
    },
    stop() {
      active = false
      suspendedByReadAloud = false
      startGen += 1
      teardownTransport()
      speechController.releaseLive(liveAudioOwner)
      emitPhase('idle')
    },
  }
}
