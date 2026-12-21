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
    description: 'Read the currently open file, browser URL, or highlighted text in the user workspace.',
    parameters: { type: 'object', properties: {} },
  },
])

export function createRealtimeLiveSession({
  provider, // 'openai' | 'gemini'
  sessionId,
  actions,
  getRunning,
  getWorkSummary,
  getWorkspaceContext,
  getAttachWorkspace,
  onState,
  onCaption,
  onLevel,
  onNote,
} = {}) {
  let active = false
  let phase = 'idle'
  let muted = false
  let pc = null
  let dc = null
  let remoteAudio = null
  let ws = null
  let capture = null
  let outAudioCtx = null
  let nextPlayTime = 0
  let activeSources = new Set()
  let levelFrame = 0

  const emitPhase = (next) => {
    if (phase === next) return
    phase = next
    onState?.(next)
  }

  const executeBridgeTool = async (name, rawArgs) => {
    const args = typeof rawArgs === 'string'
      ? (() => { try { return JSON.parse(rawArgs) } catch { return {} } })()
      : (rawArgs && typeof rawArgs === 'object' ? rawArgs : {})
    const liveContext = buildLiveContextPayload({
      attachWorkspace: getAttachWorkspace?.() === true,
      workspace: getAttachWorkspace?.() === true ? getWorkspaceContext?.() : null,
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
      return {
        ok: true,
        workspace: getWorkspaceContext?.() ?? null,
      }
    }
    return { ok: false, error: `Unknown tool: ${name}` }
  }

  const clearGeminiAudio = () => {
    for (const src of activeSources) {
      try { src.stop() } catch {}
    }
    activeSources.clear()
    if (outAudioCtx) nextPlayTime = outAudioCtx.currentTime
  }

  const playGeminiPcm24k = (base64) => {
    if (!active || !base64) return
    if (!outAudioCtx) outAudioCtx = new AudioContext({ sampleRate: 24000 })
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

  const startOpenAiWebRtc = async (tokenInfo) => {
    capture = await openLiveAudioCapture({ preRollMs: 0 })
    if (!active) { capture.close(); capture = null; return }
    startLevelMeter()

    pc = new RTCPeerConnection()
    remoteAudio = new Audio()
    remoteAudio.autoplay = true
    pc.ontrack = (event) => {
      if (remoteAudio) remoteAudio.srcObject = event.streams[0]
    }
    for (const track of capture.stream.getTracks()) pc.addTrack(track, capture.stream)

    dc = pc.createDataChannel('oai-events')
    dc.onopen = () => {
      if (!active || !dc) return
      dc.send(JSON.stringify({
        type: 'session.update',
        session: {
          instructions: tokenInfo.instructions,
          tools: REALTIME_BRIDGE_TOOLS.map(tool => ({ type: 'function', ...tool })),
          turn_detection: { type: 'server_vad', create_response: true, interrupt_response: true },
          input_audio_transcription: { model: 'gpt-4o-mini-transcribe' },
        },
      }))
      emitPhase(muted ? 'muted' : 'listening')
    }
    dc.onmessage = (event) => {
      if (!active) return
      let msg
      try { msg = JSON.parse(event.data) } catch { return }
      if (msg.type === 'input_audio_buffer.speech_started') {
        emitPhase('hearing')
      } else if (msg.type === 'conversation.item.input_audio_transcription.completed' && msg.transcript) {
        onCaption?.({ role: 'user', text: String(msg.transcript).trim() })
      } else if (msg.type === 'response.audio_transcript.delta' && msg.delta) {
        emitPhase('speaking')
      } else if (msg.type === 'response.audio_transcript.done' && msg.transcript) {
        onCaption?.({ role: 'bot', text: String(msg.transcript).trim() })
      } else if (msg.type === 'response.done') {
        if (phase === 'speaking' || phase === 'thinking') emitPhase(muted ? 'muted' : 'listening')
      } else if (msg.type === 'response.function_call_arguments.done') {
        emitPhase('thinking')
        void executeBridgeTool(msg.name, msg.arguments).then((result) => {
          if (!active || !dc || dc.readyState !== 'open') return
          dc.send(JSON.stringify({
            type: 'conversation.item.create',
            item: { type: 'function_call_output', call_id: msg.call_id, output: JSON.stringify(result) },
          }))
          dc.send(JSON.stringify({ type: 'response.create' }))
        }).catch(() => {})
      } else if (msg.type === 'error') {
        onNote?.(msg.error?.message || 'Realtime connection error')
      }
    }

    const offer = await pc.createOffer()
    await pc.setLocalDescription(offer)
    const model = encodeURIComponent(tokenInfo.model || 'gpt-4o-realtime-preview')
    const res = await fetch(`${OPENAI_REALTIME_URL}?model=${model}`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${tokenInfo.token}`,
        'Content-Type': 'application/sdp',
      },
      body: offer.sdp,
    })
    if (!res.ok) throw new Error(`OpenAI Realtime handshake failed (HTTP ${res.status})`)
    const answerSdp = await res.text()
    if (!active) return
    await pc.setRemoteDescription({ type: 'answer', sdp: answerSdp })
  }

  const startGeminiWebSocket = async (tokenInfo) => {
    const url = `${tokenInfo.wsUrl || GEMINI_LIVE_WS}?access_token=${encodeURIComponent(tokenInfo.token)}`
    ws = new WebSocket(url)
    await new Promise((resolve, reject) => {
      ws.onopen = resolve
      ws.onerror = () => reject(new Error('Gemini Live connection failed'))
    })
    if (!active) { ws.close(); ws = null; return }

    ws.send(JSON.stringify({
      setup: {
        model: tokenInfo.model || 'models/gemini-2.5-flash-native-audio-preview-12-2025',
        generationConfig: {
          responseModalities: ['AUDIO'],
        },
        systemInstruction: { parts: [{ text: tokenInfo.instructions }] },
        tools: [{ functionDeclarations: REALTIME_BRIDGE_TOOLS }],
      },
    }))

    capture = await openLiveAudioCapture({
      preRollMs: 0,
      onPcm16: (pcmBytes) => {
        if (!active || muted || !ws || ws.readyState !== WebSocket.OPEN) return
        ws.send(JSON.stringify({
          realtimeInput: {
            mediaChunks: [{ mimeType: 'audio/pcm;rate=16000', data: base64Of(pcmBytes) }],
          },
        }))
      },
    })
    if (!active) { capture.close(); capture = null; return }
    startLevelMeter()

    ws.onmessage = (event) => {
      if (!active) return
      let msg
      try { msg = JSON.parse(typeof event.data === 'string' ? event.data : '') } catch { return }
      if (msg.setupComplete) {
        emitPhase(muted ? 'muted' : 'listening')
        return
      }
      if (msg.serverContent?.interrupted) {
        clearGeminiAudio()
        emitPhase(muted ? 'muted' : 'listening')
        return
      }
      const parts = msg.serverContent?.modelTurn?.parts
      if (Array.isArray(parts)) {
        for (const part of parts) {
          if (part.inlineData?.data) playGeminiPcm24k(part.inlineData.data)
          if (typeof part.text === 'string' && part.text.trim()) {
            onCaption?.({ role: 'bot', text: part.text.trim() })
          }
        }
      }
      const calls = msg.toolCall?.functionCalls
      if (Array.isArray(calls) && calls.length > 0) {
        emitPhase('thinking')
        void Promise.all(calls.map(async (call) => ({
          id: call.id,
          name: call.name,
          response: await executeBridgeTool(call.name, call.args).catch(err => ({ ok: false, error: err?.message ?? String(err) })),
        }))).then((responses) => {
          if (!active || !ws || ws.readyState !== WebSocket.OPEN) return
          ws.send(JSON.stringify({ toolResponse: { functionResponses: responses } }))
        })
      }
    }
    ws.onclose = () => {
      if (active) {
        onNote?.('Realtime session disconnected')
        emitPhase('muted')
      }
    }
  }

  const onExternalSpeechClaim = () => {
    clearGeminiAudio()
    if (dc?.readyState === 'open') {
      try { dc.send(JSON.stringify({ type: 'response.cancel' })) } catch {}
    }
  }

  return {
    kind: provider,
    async start() {
      active = true
      emitPhase('connecting')
      speechController.claimLive(onExternalSpeechClaim)
      try {
        const tokenInfo = await actions.createRealtimeSession({ provider, sessionId })
        if (!active) return
        if (provider === 'openai') await startOpenAiWebRtc(tokenInfo)
        else if (provider === 'gemini') await startGeminiWebSocket(tokenInfo)
        else throw new Error(`Unsupported realtime provider: ${provider}`)
      } catch (error) {
        if (!active) return
        onNote?.(error?.message || "Couldn't start Realtime session")
        emitPhase('muted')
      }
    },
    mute() {
      muted = true
      capture?.setMuted(true)
      clearGeminiAudio()
      onLevel?.(0)
      emitPhase('muted')
    },
    unmute() {
      if (!active) return
      muted = false
      capture?.setMuted(false)
      emitPhase('listening')
    },
    interrupt() {
      clearGeminiAudio()
      if (dc?.readyState === 'open') {
        try { dc.send(JSON.stringify({ type: 'response.cancel' })) } catch {}
      }
      if (active && phase === 'speaking') emitPhase(muted ? 'muted' : 'listening')
    },
    notifyWorkEvent(summary) {
      if (!active || !summary) return
      if (dc?.readyState === 'open') {
        dc.send(JSON.stringify({
          type: 'conversation.item.create',
          item: {
            type: 'message',
            role: 'user',
            content: [{ type: 'input_text', text: `[Background work update] ${summary}. Briefly report this to the user aloud.` }],
          },
        }))
        dc.send(JSON.stringify({ type: 'response.create' }))
      } else if (ws?.readyState === 'open') {
        ws.send(JSON.stringify({
          clientContent: {
            turns: [{ role: 'user', parts: [{ text: `[Background work update] ${summary}. Briefly report this to the user aloud.` }] }],
            turnComplete: true,
          },
        }))
      }
    },
    stop() {
      active = false
      cancelAnimationFrame(levelFrame)
      clearGeminiAudio()
      try { dc?.close() } catch {}
      try { pc?.close() } catch {}
      try { ws?.close() } catch {}
      if (remoteAudio) {
        remoteAudio.pause()
        remoteAudio.srcObject = null
        remoteAudio = null
      }
      void outAudioCtx?.close().catch(() => {})
      outAudioCtx = null
      capture?.close()
      capture = null
      dc = null
      pc = null
      ws = null
      speechController.releaseLive(onExternalSpeechClaim)
      onLevel?.(0)
      emitPhase('idle')
    },
  }
}
