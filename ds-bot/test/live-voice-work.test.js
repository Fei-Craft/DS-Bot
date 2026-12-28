import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createSentenceSplitter,
  createSpeechPlayer,
  createStreamingSpeechQueue,
  detectSpeechLang,
  plainSpeakableText,
  playSystemChunk,
  replyTts,
  speechController,
} from '../src/client/speech-playback.js'
import {
  createAdaptiveVad,
  createPcmResampler,
  createPcmRingBuffer,
  decodePcm16ToFloat32,
  downsampleTo16k,
  encodePcm16,
  isLikelyEcho,
  resamplePcm,
} from '../src/client/live/audio-engine.js'
import { buildLiveContextPayload, collectWorkspaceContext, isSameLiveTarget, resolveRosterBot } from '../src/client/live/context-collector.js'
import { createCascadeLiveSession } from '../src/client/live/cascade-session.js'
import { createRealtimeLiveSession } from '../src/client/live/realtime-session.js'
import { selectedSpeechProvider, transcribeWave } from '../src/client/speech.js'
import { stripHeader, stripLiveVoiceHeader } from '../src/client/text.js'
import {
  createLivePcmWorkletRoute,
  createLiveRealtimeWsRelay,
  formatLiveContextHeader,
  LIVE_PCM_WORKLET_ROUTE,
  LIVE_REALTIME_WS_ROUTE,
  liveVoiceRoutes,
} from '../src/host/live-realtime.js'
import { resolveVoicePrefs } from '../src/shared/voice-prefs.js'

class FakeAudio {
  static all = []
  constructor() { FakeAudio.all.push(this); this.paused = true; this.src = '' }
  play() { this.paused = false; return Promise.resolve() }
  pause() { this.paused = true }
  removeAttribute() { this.src = '' }
  end() { this.onended?.() }
  fail() { this.onerror?.() }
}

const tick = () => new Promise(resolve => setTimeout(resolve, 10))
const clip = (base64 = 'AQID') => ({ audioBase64: base64, mediaType: 'audio/wav' })

function setupAudioEnv() {
  FakeAudio.all = []
  const made = []
  const revoked = []
  globalThis.Audio = FakeAudio
  globalThis.URL.createObjectURL = () => { const u = `blob:${made.length}`; made.push(u); return u }
  globalThis.URL.revokeObjectURL = u => revoked.push(u)
  return { made, revoked }
}

test('plainSpeakableText strips fences (complete & unclosed), tables, URLs and live headers', () => {
  assert.equal(plainSpeakableText('[Live voice · speak short]\nHello **world**!'), 'Hello world!')
  assert.equal(plainSpeakableText('Intro.\n```js\nconst x = 1\n```\nDone.'), 'Intro.\n\nDone.')
  // Mid-stream unclosed code block must not leak code into speech.
  assert.equal(plainSpeakableText('Look at this.\n```ts\nfunction secret() {'), 'Look at this.')
  assert.equal(plainSpeakableText('Check https://example.com/a/b/c now.'), 'Check now.')
  assert.equal(plainSpeakableText('See [docs](https://example.com) here.'), 'See docs here.')
  assert.equal(plainSpeakableText('Summary:\n| A | B |\n|---|---|\n| 1 | 2 |\nAll good.'), 'Summary:\n\nAll good.')
})

test('detectSpeechLang picks language per sentence for mixed-language replies', () => {
  assert.equal(detectSpeechLang('你好，测试通过了。'), 'zh-CN')
  assert.equal(detectSpeechLang('テストが完了しました。'), 'ja-JP')
  assert.equal(detectSpeechLang('테스트가 완료되었습니다.'), 'ko-KR')
  assert.equal(detectSpeechLang('All unit tests passed.'), 'en-US')
})

test('createSentenceSplitter streams completed sentences immediately and flushes tail once', () => {
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(splitter.push('First part'), [])
  assert.deepEqual(splitter.push('First part is done。Second'), ['First part is done。'])
  // Hold unclosed code fence and do not repeat already-emitted sentence.
  assert.deepEqual(splitter.push('First part is done。Second sentence!\n```js\nconst a = 1'), ['Second sentence!'])
  assert.deepEqual(splitter.push('First part is done。Second sentence!\n```js\nconst a = 1\n```\nFinal tail'), [])
  assert.deepEqual(splitter.flush('First part is done。Second sentence!\n```js\nconst a = 1\n```\nFinal tail'), ['Final tail'])
  // Flushing again emits nothing.
  assert.deepEqual(splitter.flush(), [])
})

test('createSpeechPlayer with prefetch=1 overlaps next synthesis and aborts both on stop()', async () => {
  const { revoked } = setupAudioEnv()
  const started = []
  const signals = []
  const resolvers = []
  const player = createSpeechPlayer((text, voice, signal) => {
    started.push(text)
    signals.push(signal)
    return new Promise(resolve => resolvers.push(resolve))
  }, { prefetch: 1 })

  const said = player.say('One. Two. Three.', 'stella')
  await tick()
  assert.deepEqual(started, ['One.'])
  resolvers[0](clip())
  await tick()
  // While chunk 1 plays, chunk 2 is already prefetched!
  assert.equal(FakeAudio.all.length, 1)
  assert.deepEqual(started, ['One.', 'Two.'])
  // Stopping aborts both active playback AND in-flight chunk 2 prefetch.
  player.stop()
  assert.equal(signals[1].aborted, true)
  resolvers[1](clip())
  assert.equal(await said, 'aborted')
  assert.equal(FakeAudio.all[0].paused, true)
  assert.equal(revoked.length, 1)
})

test('createStreamingSpeechQueue speaks incremental sentences with prefetch and stops cleanly', async () => {
  setupAudioEnv()
  const synthCalls = []
  const states = []
  const q = createStreamingSpeechQueue({
    synthesize: async (text, voice) => { synthCalls.push([text, voice]); return clip() },
    voice: 'tide',
    prefetch: 1,
    onState: status => states.push(status),
  })
  q.enqueue('Sentence one.')
  await tick()
  assert.deepEqual(synthCalls, [['Sentence one.', 'tide']])
  // Enqueue second sentence while first is playing -> triggers immediate prefetch.
  q.enqueue('Sentence two.')
  await tick()
  assert.deepEqual(synthCalls, [['Sentence one.', 'tide'], ['Sentence two.', 'tide']])
  FakeAudio.all[0].end()
  await tick()
  FakeAudio.all[1].end()
  assert.equal(await q.finish(), 'done')
  assert.ok(states.includes('speaking'))
  assert.equal(states.at(-1), 'idle')
})

test('speechController enforces mutual exclusion between messages and Live voice', async () => {
  setupAudioEnv()
  const synth = async () => clip()
  let liveInterrupted = 0
  const onLiveInterrupt = () => { liveInterrupted += 1 }
  speechController.claimLive(onLiveInterrupt)

  speechController.toggleMessage({
    key: 'msg:1',
    text: 'Hello first message.',
    prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
    synthesizeSpeech: synth,
  })
  assert.equal(liveInterrupted, 1)
  assert.equal(speechController.getSnapshot().activeKey, 'msg:1')
  await tick()

  // Toggling second message immediately stops first message.
  speechController.toggleMessage({
    key: 'msg:2',
    text: 'Hello second message.',
    prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
    synthesizeSpeech: synth,
  })
  assert.equal(speechController.getSnapshot().activeKey, 'msg:2')
  assert.equal(FakeAudio.all[0].paused, true)

  // Claiming Live stops active message read-aloud.
  speechController.claimLive(onLiveInterrupt)
  assert.equal(speechController.getSnapshot().activeKey, null)
  assert.equal(speechController.getSnapshot().status, 'idle')
  speechController.releaseLive(onLiveInterrupt)
})

test('createAdaptiveVad adapts to ambient noise and detects sustained barge-in', () => {
  const vad = createAdaptiveVad({ quietMs: 600, bargeInMs: 180 })
  // Feed steady ambient room noise (~0.04) — should stay waiting and raise floor.
  let t = 0
  for (let i = 0; i < 40; i += 1) {
    t += 20
    assert.equal(vad.step(0.04, t), 'waiting')
  }
  assert.ok(vad.noiseFloor() > 0.025)

  // Loud speech above margin triggers 'speech', then quiet for 600ms triggers 'done'.
  t += 20
  assert.equal(vad.step(0.28, t), 'speech')
  t += 100
  assert.equal(vad.step(0.02, t), 'speech')
  t += 650
  assert.equal(vad.step(0.02, t), 'done')

  // During Bot playback (`speaking: true`), a brief 60ms spike is ignored.
  t += 20
  assert.equal(vad.step(0.35, t, { speaking: true }), 'waiting')
  t += 60
  assert.equal(vad.step(0.02, t, { speaking: true }), 'waiting')

  // Sustained user speech >= 180ms triggers 'barge-in'.
  t += 20
  assert.equal(vad.step(0.35, t, { speaking: true }), 'waiting')
  t += 200
  assert.equal(vad.step(0.35, t, { speaking: true }), 'barge-in')
})

test('isLikelyEcho drops loudspeaker bleed while passing distinct user interruptions', () => {
  const spoken = '我已经把权限校验的问题修好了，测试结果都放在右侧终端里。'
  assert.equal(isLikelyEcho('权限校验的问题修好了', spoken), true)
  assert.equal(isLikelyEcho('等一下，先别提交', spoken), false)
  assert.equal(isLikelyEcho('stop and check the build', 'I updated the stylesheet tokens.'), false)
})

test('PCM ring buffer, downsampleTo16k, and PCM16 round-trip preserve audio accurately', () => {
  const ring = createPcmRingBuffer(4)
  ring.push(new Float32Array([1, 2, 3]))
  ring.push(new Float32Array([4, 5]))
  assert.deepEqual([...ring.snapshot()], [2, 3, 4, 5])

  const input48k = new Float32Array(480)
  for (let i = 0; i < input48k.length; i += 1) input48k[i] = Math.sin(i / 10) * 0.5
  const down16k = downsampleTo16k(input48k, 48000)
  assert.equal(down16k.length, 160)

  const encoded = encodePcm16(new Float32Array([0, 0.5, -0.5, 1, -1]))
  assert.equal(encoded.byteLength, 10)
  const decoded = decodePcm16ToFloat32(encoded)
  assert.ok(Math.abs(decoded[1] - 0.5) < 0.001)
  assert.ok(Math.abs(decoded[2] + 0.5) < 0.001)
})

test('live workspace context formats a prefix-cache-safe header stripped cleanly from user bubbles', () => {
  const ws = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'b1', name: 'Dev' } } },
    ui: { details: 'b1', view: 'workspace', rightPanel: { active: 'preview', activePreview: 'p1', previews: { p1: { path: '/repo/src/app.js', line: 42 } } } },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
    panelVisible: true,
  })
  assert.equal(ws.label, 'app.js:42')
  // Browser URL is omitted while the preview tab (not browser view) is active.
  assert.equal(ws.browserUrl, undefined)

  // Browser URL IS included when the browser panel view is visible, and hidden when panelVisible=false.
  const browserWs = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'b1', name: 'Dev' } } },
    ui: { details: 'b1', view: 'browser' },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
    panelVisible: true,
  })
  assert.equal(browserWs.browserTitle, 'Preview App')
  assert.equal(collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'b1', name: 'Dev' } } },
    ui: { details: null, view: 'browser' },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
    panelVisible: false,
  }), null)

  const payload = buildLiveContextPayload({ attachWorkspace: true, workspace: { ...ws, browserUrl: browserWs.browserUrl, browserTitle: browserWs.browserTitle } })
  const header = formatLiveContextHeader(payload)
  assert.match(header, /^\[Live voice · /)
  assert.ok(header.includes('file=/repo/src/app.js:42'))
  assert.ok(header.includes('Preview App'))

  const rawPrompt = `${header}帮我把第 42 行的报错修一下`
  assert.equal(stripHeader(rawPrompt), '帮我把第 42 行的报错修一下')
  assert.equal(stripLiveVoiceHeader(rawPrompt), '帮我把第 42 行的报错修一下')
})

test('liveVoiceRoutes uses DSH credentials.describe/resolve, enforces official-origin isolation, and sets redirect:error', async () => {
  const resolveCalls = []
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]) }),
            resolve: async (k) => {
              resolveCalls.push(k)
              return creds[k] ? { value: creds[k] } : undefined
            },
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder', role: 'Engineer' }),
    selfOf: id => id,
    load: async () => {},
  })

  // Custom proxy gateway under OPENAI_BASE_URL must block sending that key to api.openai.com.
  const proxyRoutes = liveVoiceRoutes(makeRt({
    creds: { OPENAI_API_KEY: 'sk-proxy-secret', GEMINI_API_KEY: 'gem-official-secret' },
    env: { OPENAI_BASE_URL: 'https://my-proxy.example.com/v1' },
  }))
  const status = await proxyRoutes['live-realtime-status'].handler({})
  assert.equal(status.providers.openai.configured, false)
  assert.match(status.providers.openai.reason, /custom gateway/i)
  assert.equal(status.providers.gemini.configured, true)
  // live-realtime-status must use credentials.describe() and never read raw secret values.
  assert.equal(resolveCalls.length, 0)
  assert.equal(JSON.stringify(status).includes('gem-official-secret'), false)
  assert.equal(JSON.stringify(status).includes('sk-proxy-secret'), false)

  // Official keys mint ephemeral tokens cleanly via host fetch with redirect:'error'.
  const calls = []
  const officialRoutes = liveVoiceRoutes(makeRt({
    creds: { OPENAI_API_KEY: 'sk-real-openai', GEMINI_API_KEY: 'gm-real-key' },
  }), {
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      if (url.includes('api.openai.com')) {
        return { ok: true, status: 200, json: async () => ({ client_secret: { value: 'eph-oai-123', expires_at: 999999 } }) }
      }
      return { ok: true, status: 200, json: async () => ({ name: 'auth_tokens/eph-gem-456', expireTime: '2026-12-21T00:00:00Z' }) }
    },
  })

  const oai = await officialRoutes['live-realtime-session'].handler({ body: { provider: 'openai', sessionId: 'b1' } })
  assert.equal(oai.token, 'eph-oai-123')
  assert.equal(oai.provider, 'openai')
  assert.equal(calls[0].init.headers.Authorization, 'Bearer sk-real-openai')
  assert.equal(calls[0].init.redirect, 'error')

  const gem = await officialRoutes['live-realtime-session'].handler({ body: { provider: 'gemini', sessionId: 'b1' } })
  assert.equal(gem.token, 'auth_tokens/eph-gem-456')
  assert.equal(gem.provider, 'gemini')
  assert.equal(calls[1].init.headers['x-goog-api-key'], 'gm-real-key')
  assert.equal(calls[1].init.redirect, 'error')

  // Host-proxied SDP exchange keeps renderer connect-src 'self' intact, sets redirect:'error', and hides ephemeral token.
  const sdpCalls = []
  const sdpRoutes = liveVoiceRoutes(makeRt({
    creds: { OPENAI_API_KEY: 'sk-real-openai' },
  }), {
    fetchImpl: async (url, init) => {
      sdpCalls.push({ url, init })
      if (url.includes('/v1/realtime/client_secrets') || url.includes('/v1/realtime/sessions')) {
        return { ok: true, status: 200, json: async () => ({ value: 'eph-oai-sdp', client_secret: { value: 'eph-oai-sdp', expires_at: 999999 } }) }
      }
      return { ok: true, status: 201, text: async () => 'v=0\r\nanswer-sdp' }
    },
  })
  const sdpRes = await sdpRoutes['live-realtime-session'].handler({
    body: { provider: 'openai', sessionId: 'b1', sdp: 'v=0\r\noffer-sdp' },
  })
  assert.equal(sdpRes.answerSdp, 'v=0\r\nanswer-sdp')
  assert.equal(sdpRes.token, undefined)
  assert.equal(sdpCalls.length, 2)
  assert.ok(sdpCalls[0].url.includes('/v1/realtime/client_secrets'))
  assert.ok(sdpCalls[1].url.includes('/v1/realtime/calls'))
  assert.equal(sdpCalls[0].init.redirect, 'error')
  assert.equal(sdpCalls[1].init.redirect, 'error')
  assert.equal(sdpCalls[1].init.headers.Authorization, 'Bearer eph-oai-sdp')
  assert.equal(sdpCalls[1].init.headers['Content-Type'], 'application/sdp')
  assert.equal(sdpCalls[1].init.body, 'v=0\r\noffer-sdp')
})

test('createStreamingSpeechQueue resets ended state cleanly across consecutive turns', async () => {
  setupAudioEnv()
  const synthCalls = []
  const q = createStreamingSpeechQueue({
    synthesize: async (text) => { synthCalls.push(text); return clip() },
    voice: 'stella',
    prefetch: 1,
  })
  q.enqueue('Turn one.')
  await tick()
  FakeAudio.all[0].end()
  assert.equal(await q.finish(), 'done')

  // Reusing the same queue on a subsequent turn must synthesize and play instead of exiting early.
  q.enqueue('Turn two.')
  await tick()
  assert.deepEqual(synthCalls, ['Turn one.', 'Turn two.'])
  FakeAudio.all[1].end()
  assert.equal(await q.finish(), 'done')
})

test('collectWorkspaceContext resolves real desktop rightPanel.tab preview keys and live selection', () => {
  const prevWin = globalThis.window
  let selectedText = ''
  globalThis.window = { getSelection: () => ({ toString: () => selectedText }) }
  try {
    const ui = {
      rightPanel: {
        tab: 'preview:/repo/src/second.js',
        tabs: ['files', 'preview:/repo/src/first.js', 'preview:/repo/src/second.js'],
        previews: {
          'preview:/repo/src/first.js': { path: '/repo/src/first.js', line: 10 },
          'preview:/repo/src/second.js': { path: '/repo/src/second.js', line: 42, endLine: 48 },
        },
      },
    }
    const ws1 = collectWorkspaceContext({ ui })
    assert.equal(ws1.tab, 'preview')
    assert.equal(ws1.filePath, '/repo/src/second.js')
    assert.equal(ws1.line, 42)
    assert.equal(ws1.endLine, 48)
    assert.equal(ws1.label, 'second.js:42-48')
    assert.equal(ws1.selection, undefined)

    // Highlighting text afterwards is immediately picked up on the next collection.
    selectedText = 'highlighted error message'
    const ws2 = collectWorkspaceContext({ ui })
    assert.equal(ws2.selection, 'highlighted error message')
  } finally {
    globalThis.window = prevWin
  }
})

test('createCascadeLiveSession silences interrupted replies, rejects browser echo, steers mid-work, and recovers from failed turns', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() { this.started = true }
    stop() { this.stopped = true }
    abort() { this.aborted = true }
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const sent = []
    const spoken = []
    const phases = []
    let running = false

    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async (sid, text, opts) => { sent.push({ sid, text, opts }) },
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => {
          streamListeners.add(fn)
          return () => streamListeners.delete(fn)
        },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
      getAttachWorkspace: () => false,
      onState: p => phases.push(p),
    })

    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }

    await session.start()
    // Repeated start() must stay idempotent and never stack duplicate stream listeners.
    await session.start()
    assert.equal(streamListeners.size, 1)

    // Streamed reply interrupted mid-flight stays silent until next reply.
    emit('stream', { sessionId: 'b1', attemptId: 'a1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'a1', text: 'First sentence. Second' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'a1', text: 'First sentence. Second sentence. Third' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'First sentence. Second sentence.' } })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])

    // Subsequent reply speaks normally, AND interrupting AFTER message settled does not silence the next non-streamed reply.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'The tests passed cleanly.' } })
    await tick()
    assert.deepEqual(spoken, ['First sentence.', 'The tests passed cleanly.'])

    // Browser recognition interim during playback stops playback AND preserves barge-in flag so echo is dropped on final.
    const rec = recognizers.at(-1)
    rec.onresult({
      resultIndex: 0,
      results: [{ isFinal: false, 0: { transcript: 'The tests passed' } }],
    })
    rec.onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'The tests passed cleanly' } }],
    })
    await tick()
    assert.equal(sent.length, 0)

    // Distinct spoken correction while running sends mode: 'steer'.
    running = true
    rec.onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'only run the unit tests' } }],
    })
    await tick()
    assert.equal(sent.length, 1)
    assert.equal(sent[0].text, 'only run the unit tests')
    assert.equal(sent[0].opts.mode, 'steer')

    // Syncing running true -> false recovers out of 'thinking' if the turn produced no bot message.
    session.syncRunning(true)
    session.syncRunning(false)
    assert.equal(phases.at(-1), 'listening')

    // Mute suppresses subsequent streaming TTS.
    session.mute()
    emit('stream', { sessionId: 'b1', attemptId: 'a2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'a2', text: 'Should stay silent.' })
    await tick()
    assert.equal(spoken.length, 2)

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createRealtimeLiveSession enforces workspace privacy consent, proxies OpenAI SDP via host, and blocks Gemini WS on desktop', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevFetch = globalThis.fetch
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp

  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => ({
          getTracks: () => [{ enabled: true, stop() {} }],
        }),
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    close() { return Promise.resolve() }
  }
  const directFetches = []
  globalThis.fetch = async (url) => { directFetches.push(url); throw new Error('unexpected direct fetch') }

  let lastChannel = null
  globalThis.RTCPeerConnection = class FakeRtc {
    constructor() { this.connectionState = 'connected' }
    addTrack() {}
    createDataChannel() {
      lastChannel = {
        readyState: 'open',
        sent: [],
        send(payload) { this.sent.push(JSON.parse(payload)) },
        close() { this.readyState = 'closed' },
      }
      return lastChannel
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\nlocal-offer' } }
    async setLocalDescription(desc) { this.localDescription = desc }
    async setRemoteDescription(desc) { this.remoteDescription = desc }
    close() { this.connectionState = 'closed' }
  }

  try {
    // OpenAI Realtime works even inside desktop shell via host-proxied SDP with zero direct fetch.
    globalThis.dsBotApp = { ready() {} }
    globalThis.window = { dsBotApp: globalThis.dsBotApp }
    let attach = false
    const rpcCalls = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async (payload) => {
          rpcCalls.push(payload)
          return { provider: 'openai', answerSdp: 'v=0\r\nhost-answer', instructions: 'Be concise' }
        },
        send: async () => {},
      },
      getAttachWorkspace: () => attach,
      getWorkspaceContext: () => ({ filePath: '/secret/file.js', selection: 'private text' }),
      getRunning: () => false,
    })

    await session.start()
    assert.equal(directFetches.length, 0)
    assert.equal(rpcCalls.length, 1)
    assert.equal(rpcCalls[0].sdp, 'v=0\r\nlocal-offer')
    lastChannel.onopen()

    // Tool call read_workspace_context must refuse when attachWorkspace is false.
    lastChannel.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'read_workspace_context',
        call_id: 'call_1',
        arguments: '{}',
      }),
    })
    await tick()
    const denied = lastChannel.sent.find(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_1')
    assert.equal(JSON.parse(denied.item.output).ok, false)
    assert.equal(JSON.parse(denied.item.output).workspace, null)

    // Once user toggles attachWorkspace on, read_workspace_context returns workspace.
    attach = true
    lastChannel.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'read_workspace_context',
        call_id: 'call_2',
        arguments: '{}',
      }),
    })
    await tick()
    const allowed = lastChannel.sent.find(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_2')
    assert.equal(JSON.parse(allowed.item.output).ok, true)
    assert.equal(JSON.parse(allowed.item.output).workspace.filePath, '/secret/file.js')

    // Rejected executeBridgeTool (e.g. dispatch_work failing) must still send function_call_output + response.create.
    session.stop()
    const failNotes = []
    const failSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nhost-answer', instructions: 'Be concise' }),
        send: async () => { throw new Error('host unreachable') },
      },
      getAttachWorkspace: () => false,
      getRunning: () => false,
      onNote: n => failNotes.push(n),
    })
    await failSession.start()
    lastChannel.onopen()
    lastChannel.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'dispatch_work',
        call_id: 'call_fail',
        arguments: JSON.stringify({ instruction: 'run tests' }),
      }),
    })
    await tick()
    const errReply = lastChannel.sent.find(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_fail')
    assert.ok(errReply, 'OpenAI Realtime must send function_call_output even when dispatch_work rejects')
    assert.equal(JSON.parse(errReply.item.output).ok, false)
    assert.match(JSON.parse(errReply.item.output).error, /host unreachable/)
    assert.ok(lastChannel.sent.some(m => m.type === 'response.create'))
    assert.ok(failNotes.some(n => /host unreachable/.test(n)))
    failSession.stop()

    // Gemini Live WebSocket cleanly refuses inside desktop shell (CSP connect-src 'self' blob:).
    const gemNotes = []
    const gemPhases = []
    const gemDesktop = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      actions: { createRealtimeSession: async () => ({ token: 'tok' }) },
      onNote: n => gemNotes.push(n),
      onState: p => gemPhases.push(p),
    })
    await gemDesktop.start()
    assert.equal(gemPhases.at(-1), 'muted')
    assert.match(gemNotes[0], /connection policy/i)
    gemDesktop.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.fetch = prevFetch
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevDsBotApp
  }
})

test('createSentenceSplitter never drops trailing text across over-limit unpunctuated streams', () => {
  const splitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  const full = 'A'.repeat(1610)
  const emitted = []
  emitted.push(...splitter.push(full.slice(0, 810)))
  // Only the complete first 800-char chunk should emit; the 10-char unfinished tail stays buffered.
  assert.deepEqual(emitted.map(s => s.length), [800])
  emitted.push(...splitter.push(full.slice(0, 820)))
  assert.deepEqual(emitted.map(s => s.length), [800])
  emitted.push(...splitter.push(full.slice(0, 1610)))
  assert.deepEqual(emitted.map(s => s.length), [800, 800])
  emitted.push(...splitter.flush(full))
  assert.deepEqual(emitted.map(s => s.length), [800, 800, 10])
  assert.equal(emitted.join(''), full)
})

test('createStreamingSpeechQueue emits idle and clears isBusy between streamed sentences', async () => {
  setupAudioEnv()
  const states = []
  const q = createStreamingSpeechQueue({
    synthesize: async () => clip(),
    voice: 'stella',
    prefetch: 1,
    onState: s => states.push(s),
  })
  q.enqueue('Let me run that command.')
  await tick()
  assert.equal(q.isBusy(), true)
  FakeAudio.all[0].end()
  await tick()
  // Even before finish(), draining to an empty queue must emit idle and drop isBusy().
  assert.equal(q.isBusy(), false)
  assert.equal(states.at(-1), 'idle')
  q.stop()
})

test('collectWorkspaceContext respects panelVisible=false (folded workspace) and reads DSH plugin fileTabs', () => {
  const folded = collectWorkspaceContext({
    ui: {
      details: 'b1',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:/repo/secret.js',
        previews: { 'preview:/repo/secret.js': { path: '/repo/secret.js', line: 12 } },
      },
    },
    panelVisible: false,
  })
  assert.equal(folded, null)

  const pluginWs = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'bot-1', name: 'Dev' } } },
    ui: {
      details: 'b1',
      view: 'office',
      fileTab: 'office\u0000ws\u0000notes/plan.md',
      fileTabs: {
        'bot-1': [{ key: 'office\u0000ws\u0000notes/plan.md', app: 'office', displayPath: 'notes/plan.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(pluginWs.tab, 'office')
  assert.equal(pluginWs.filePath, 'notes/plan.md')
  assert.equal(pluginWs.label, 'plan.md')

  // Switching ui.view from 'office' to 'details' retains ui.fileTab in store,
  // so collector must NOT report the hidden office file as visible context.
  const switchedToDetails = collectWorkspaceContext({
    sessionId: 'b1',
    roster: { byId: { b1: { id: 'bot-1', name: 'Dev' } } },
    ui: {
      details: 'b1',
      view: 'details',
      tab: 'memory',
      fileTab: 'office\u0000ws\u0000notes/plan.md',
      fileTabs: {
        'bot-1': [{ key: 'office\u0000ws\u0000notes/plan.md', app: 'office', displayPath: 'notes/plan.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(switchedToDetails.filePath, undefined)
  assert.equal(switchedToDetails.tab, 'memory')
})

test('createStreamingSpeechQueue clears prefetched items on failure and wakes on synchronous idle-callback enqueue', async () => {
  setupAudioEnv()
  let call = 0
  const synthCalls = []
  const q = createStreamingSpeechQueue({
    synthesize: async (text) => {
      call += 1
      synthCalls.push(text)
      if (call === 1) throw new Error('transient tts failure')
      return clip()
    },
    voice: 'stella',
    prefetch: 1,
  })
  q.enqueue('Sentence one.')
  q.enqueue('Sentence two.')
  await tick()
  assert.equal(q.isBusy(), false)
  assert.equal(q.isActive(), false)
  // Next turn reusing the same queue must NOT be poisoned by stale aborted Sentence two.
  q.enqueue('Fresh turn.')
  await tick()
  assert.equal(synthCalls.at(-1), 'Fresh turn.')
  FakeAudio.all.at(-1).end()
  assert.equal(await q.finish(), 'done')

  // Synchronous enqueue + finish inside onState('idle') must play immediately instead of sleeping.
  const played = []
  let queuedFromIdle = false
  const q2 = createStreamingSpeechQueue({
    synthesize: async (text) => { played.push(text); return clip() },
    voice: 'stella',
    prefetch: 1,
    onState: (status) => {
      if (status === 'idle' && !queuedFromIdle) {
        queuedFromIdle = true
        q2.enqueue('Approval waiting.')
        void q2.finish()
      }
    },
  })
  q2.enqueue('Running checks.')
  await tick()
  FakeAudio.all.at(-1).end()
  await tick()
  assert.deepEqual(played, ['Running checks.', 'Approval waiting.'])
  FakeAudio.all.at(-1).end()
  await tick()
})

test('liveVoiceRoutes blocks custom gateways across entry.baseURLEnv, entry.defaultBaseURL, and sibling provider entries', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]) }),
            resolve: async k => (creds[k] ? { value: creds[k] } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // Sibling provider ('gemini' proxy alongside default 'google') + adapter baseURLEnv must block shared GEMINI_API_KEY.
  const routes = liveVoiceRoutes(makeRt({
    providers: [
      { provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'], baseURLEnv: ['CUSTOM_OAI_URL'] },
      { provider: 'google', settingsNs: 'llm', settingsPath: ['google'] },
      { provider: 'gemini', settingsNs: 'llm', settingsPath: ['gemini'], defaultBaseURL: 'https://proxy.example.com/gemini' },
    ],
    settings: [{ ns: 'llm', value: { openai: {}, google: {}, gemini: {} } }],
    creds: { OPENAI_API_KEY: 'sk-oai-proxy', GEMINI_API_KEY: 'gm-proxy-key' },
    env: { CUSTOM_OAI_URL: 'https://oai-proxy.example.com/v1' },
  }))
  const status = await routes['live-realtime-status'].handler({})
  assert.equal(status.providers.openai.configured, false)
  assert.equal(status.providers.gemini.configured, false)
})

test('createCascadeLiveSession filters standalone [PASS] silent marker on stream end while speaking normal pass replies', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // Standalone [PASS] sentinel must stay silent on stream end.
    emit('stream', { sessionId: 'b1', attemptId: 'p1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'p1', text: '[PASS]' })
    emit('stream', { sessionId: 'b1', attemptId: 'p1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, [])

    // Ordinary word "pass" without brackets still speaks normally.
    emit('stream', { sessionId: 'b1', attemptId: 'p2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'p2', text: 'pass' })
    emit('stream', { sessionId: 'b1', attemptId: 'p2', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['pass'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Multi-block non-streamed fallback: both blocks must speak without dropping block 2.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 20, block: 0, text: '第一步完成。' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 20, block: 1, text: '第二步完成。' } })
    await tick()
    assert.deepEqual(spoken, ['pass', '第一步完成。', '第二步完成。'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('liveVoiceRoutes blocks secondary GOOGLE_API_KEY on custom Gemini gateway while preserving official overrides and unblocked fallbacks', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]) }),
            resolve: async k => (creds[k] ? { value: creds[k] } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // Custom Gemini proxy without apiKeyEnv must block BOTH GEMINI_API_KEY and GOOGLE_API_KEY.
  const proxyGemini = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'google', settingsNs: 'llm', settingsPath: ['google'] }],
    settings: [{ ns: 'llm', value: { google: { baseURL: 'https://gateway.corp.example/v1' } } }],
    creds: { GOOGLE_API_KEY: 'gm-gateway-secret' },
  }))
  const st1 = await proxyGemini['live-realtime-status'].handler({})
  assert.equal(st1.providers.gemini.configured, false)

  // Official OpenAI profile overriding OPENAI_BASE_URL env with default ref stored in credentials ('file') stays enabled,
  // while env-sourced or source-less gateway keys MUST fail closed and NEVER leak to official origins.
  const makeRtWithSource = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => (creds[k] ? { configured: true, ...(creds[k].source ? { source: creds[k].source } : {}) } : { configured: false }),
            resolve: async k => (creds[k] ? { value: creds[k].value, ...(creds[k].source ? { source: creds[k].source } : {}) } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  const officialOverride = liveVoiceRoutes(makeRtWithSource({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: { OPENAI_API_KEY: { value: 'sk-official-valid', source: 'file' } },
    env: { OPENAI_BASE_URL: 'https://stale-gateway.example/v1' },
  }))
  const st2 = await officialOverride['live-realtime-status'].handler({})
  assert.equal(st2.providers.openai.configured, true)

  // Gateway key inherited via credentials.describe/resolve with source:'env' or missing source MUST fail closed.
  const envSourceBlocked = liveVoiceRoutes(makeRtWithSource({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: { OPENAI_API_KEY: { value: 'sk-gateway-env', source: 'env' } },
    env: { OPENAI_BASE_URL: 'https://gateway.corp.internal/v1', OPENAI_API_KEY: 'sk-gateway-env' },
  }))
  assert.equal((await envSourceBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)

  const missingSourceBlocked = liveVoiceRoutes(makeRtWithSource({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: { OPENAI_API_KEY: { value: 'sk-unknown-source' } },
    env: { OPENAI_BASE_URL: 'https://gateway.corp.internal/v1' },
  }))
  assert.equal((await missingSourceBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)

  // Gateway key ONLY in launchEnvironment MUST NOT leak even if profile sets official baseURL.
  const envLeakBlocked = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1' } } }],
    creds: {},
    env: { OPENAI_BASE_URL: 'https://gateway.corp.internal/v1', OPENAI_API_KEY: 'sk-gateway-env-secret' },
  }))
  const st3 = await envLeakBlocked['live-realtime-status'].handler({})
  assert.equal(st3.providers.openai.configured, false)

  // Unset explicit apiKeyEnv on official profile with NO gateway env falls back to unblocked OPENAI_API_KEY.
  const unsetExplicitFallback = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'UNSET_CUSTOM_KEY' } } }],
    creds: { OPENAI_API_KEY: 'sk-official-fallback' },
  }))
  const st4 = await unsetExplicitFallback['live-realtime-status'].handler({})
  assert.equal(st4.providers.openai.configured, true)

  // Cross-provider shared ref: an unrelated custom gateway provider (e.g. openrouter) pointing
  // at a non-official baseURL with apiKeyEnv:'OPENAI_API_KEY' MUST block OPENAI_API_KEY from
  // being sent to official OpenAI Realtime!
  const crossProviderBlocked = liveVoiceRoutes(makeRt({
    providers: [
      { provider: 'openrouter', settingsNs: 'llm', settingsPath: ['openrouter'] },
      { provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] },
    ],
    settings: [{
      ns: 'llm',
      value: {
        openrouter: { baseURL: 'https://openrouter.ai/api/v1', apiKeyEnv: 'OPENAI_API_KEY' },
        openai: {},
      },
    }],
    creds: { OPENAI_API_KEY: 'sk-or-v1-secret' },
  }))
  assert.equal((await crossProviderBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)
})

test('formatLiveContextHeader preserves literal brackets in paths while plainSpeakableText and stripLiveVoiceHeader still strip the header', () => {
  const header = formatLiveContextHeader({
    active: true,
    workspace: {
      filePath: 'app/users/[id]/page.tsx',
      browserTitle: '[WIP] PR #4450',
      selection: 'const x = arr[0]',
    },
  })
  assert.ok(header.includes('file=app/users/[id]/page.tsx'))
  assert.equal(plainSpeakableText(`${header}Fix this bug.`), 'Fix this bug.')
  assert.equal(stripLiveVoiceHeader(`${header}Fix this bug.`), 'Fix this bug.')
})

test('createCascadeLiveSession keeps interrupted attempt silenced across mid-work steer until new attempt starts', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // Turn 1 starts streaming att-1.
    emit('stream', { sessionId: 'b1', attemptId: 'att-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-1', text: 'Old first sentence. Old second' })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.'])

    // User barges in and steers mid-work.
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Switch to unit tests only' } }],
    })
    await tick()

    // Late cumulative chunk and multi-block settled messages (same seq) from att-1 MUST NOT replay!
    emit('stream', { sessionId: 'b1', attemptId: 'att-1', text: 'Old first sentence. Old second sentence. Old third' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 50, block: 0, text: 'Old first sentence.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 50, block: 1, text: 'Old second sentence.' } })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.'])

    // Fresh steered Turn 2 (att-2) speaks cleanly.
    emit('stream', { sessionId: 'b1', attemptId: 'att-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-2', text: 'Running unit tests only. ' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-2', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.', 'Running unit tests only.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Mid-work steer when tools are running (running=true) but NO assistant stream is in flight
    // must NOT drop a non-streamed reply!
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Summarize failures only' } }],
    })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 51, block: 0, text: 'Two tests failed.' } })
    await tick()
    assert.deepEqual(spoken, ['Old first sentence.', 'Running unit tests only.', 'Two tests failed.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createCascadeLiveSession notifies once and stops retrying when streaming cloud TTS fails', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const notes = []
    let synthCount = 0
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async () => { synthCount += 1; throw new Error('HTTP 402') },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
      onNote: n => notes.push(n),
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    emit('stream', { sessionId: 'b1', attemptId: 'f1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'f1', text: 'First sentence. Second' })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'f1', text: 'First sentence. Second sentence. Third' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'First sentence. Second sentence. Third.' } })
    await tick()
    assert.equal(synthCount, 1)
    assert.equal(notes.length, 1)
    assert.match(notes[0], /Couldn't read/)
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Read Aloud suspends Live voice recognition/mic during playback and resumes cleanly when finished', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recs = []
  class FakeRecognition {
    constructor() { recs.push(this) }
    start() { this.started = true }
    stop() { this.stopped = true }
    abort() { this.aborted = true }
  }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const sent = []
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async (_sid, text) => { sent.push(text) },
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    await session.start()

    // Start Read Aloud on an assistant message while Live is active -> must suspend Live recognition.
    speechController.toggleMessage({
      key: 'm:read',
      text: 'This is a read aloud message.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    assert.equal(recs[0].stopped, true)
    // Any recognition callback firing while Read Aloud is active must NOT auto-send.
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'This is a read aloud message.' } }] })
    await tick()
    assert.equal(sent.length, 0)

    // Finish Read Aloud -> Live resumes and accepts the next real user utterance.
    FakeAudio.all.at(-1).end()
    await tick()
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Now run tests' } }] })
    await tick()
    assert.deepEqual(sent, ['Now run tests'])
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('liveVoiceRoutes checks entry.baseURLEnv in launchEnvironment and keeps explicit stored official keys', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]), source: 'store' }),
            resolve: async k => (creds[k] ? { value: creds[k], source: 'store' } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => settings }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  })

  // entry.baseURLEnv pointing to a gateway must block launchEnvironment GEMINI_API_KEY even if profile overrides baseURL.
  const entryEnvBlocked = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'google', settingsNs: 'llm', settingsPath: ['google'], baseURLEnv: ['GOOGLE_GEMINI_BASE_URL'] }],
    settings: [{ ns: 'llm', value: { google: { baseURL: 'https://generativelanguage.googleapis.com/v1beta' } } }],
    creds: {},
    env: { GOOGLE_GEMINI_BASE_URL: 'https://corp-gw.example/gemini', GEMINI_API_KEY: 'gm-gw-secret' },
  }))
  assert.equal((await entryEnvBlocked['live-realtime-status'].handler({})).providers.gemini.configured, false)

  // Explicit apiKeyEnv: 'OPENAI_API_KEY' saved in credential store on official profile stays usable even when OPENAI_BASE_URL env is set.
  const explicitStored = liveVoiceRoutes(makeRt({
    providers: [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }],
    settings: [{ ns: 'llm', value: { openai: { baseURL: 'https://api.openai.com/v1', apiKeyEnv: 'OPENAI_API_KEY' } } }],
    creds: { OPENAI_API_KEY: 'sk-stored-official' },
    env: { OPENAI_BASE_URL: 'https://stale-gw.example/v1' },
  }))
  assert.equal((await explicitStored['live-realtime-status'].handler({})).providers.openai.configured, true)
})

test('createCascadeLiveSession recovers cleanly when settled reply TTS fails and does not silence subsequent short replies', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognition { constructor() { recognizers.push(this) } start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let failFirst = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => {
          if (failFirst) { failFirst = false; throw new Error('transient error') }
          spoken.push(text)
          return clip()
        },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // Settled reply 1 fails TTS -> settled reply 2 must still be synthesized and spoken.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 1, text: 'First settled reply.' } })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 2, text: 'Second settled reply.' } })
    await tick()
    assert.deepEqual(spoken, ['Second settled reply.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Streamed reply ending with "Done." must NOT suppress a later unrelated short "Done." reply.
    emit('stream', { sessionId: 'b1', attemptId: 's1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 's1', text: 'Checked build. Done.' })
    emit('stream', { sessionId: 'b1', attemptId: 's1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 3, text: 'Checked build. Done.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()

    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 4, text: 'Done.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Done.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Clicking Stop speaking (interrupt) mid-stream followed by stream end + settled message
    // MUST stay silenced and never replay from sentence 0.
    const countBeforeStop = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', text: 'Alpha sentence. Beta' })
    await tick()
    assert.equal(spoken.length, countBeforeStop + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', text: 'Alpha sentence. Beta sentence.' })
    emit('stream', { sessionId: 'b1', attemptId: 'stop1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 5, text: 'Alpha sentence. Beta sentence.' } })
    await tick()
    assert.equal(spoken.length, countBeforeStop + 1)

    // Partial stream followed by a settled message with extra text speaks ONLY the suffix.
    emit('stream', { sessionId: 'b1', attemptId: 'part1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'part1', text: 'Part one.' })
    emit('stream', { sessionId: 'b1', attemptId: 'part1', phase: 'end' })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 6, text: 'Part one. Part two.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Part two.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Mid-word partial stream end backs up to the affected sentence start (including after quoted sentences)
    // instead of speaking "ceeded." or re-reading prior quoted sentences.
    emit('stream', { sessionId: 'b1', attemptId: 'part2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'part2', text: 'He said "Done." Deployment suc' })
    emit('stream', { sessionId: 'b1', attemptId: 'part2', phase: 'end' })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 7, text: 'He said "Done." Deployment succeeded.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Deployment succeeded.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Stop speaking mid-stream followed by stream end + syncRunning(false) BEFORE trailing settled message
    // MUST still swallow the trailing settled message and never replay from sentence 1.
    const countBeforeSyncStop = spoken.length
    session.syncRunning(true)
    emit('stream', { sessionId: 'b1', attemptId: 'syncstop1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'syncstop1', text: 'Silenced one. Silenced two' })
    await tick()
    assert.equal(spoken.length, countBeforeSyncStop + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'syncstop1', phase: 'end' })
    session.syncRunning(false)
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 75, text: 'Silenced one. Silenced two.' } })
    await tick()
    assert.equal(spoken.length, countBeforeSyncStop + 1)

    // Interrupting an aborted streaming turn (phase returns to 'listening') + syncRunning(false)
    // must still allow a later unrelated non-streamed message to speak cleanly.
    session.syncRunning(true)
    emit('stream', { sessionId: 'b1', attemptId: 'abort1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'abort1', text: 'Aborted reply. Still going' })
    await tick()
    session.interrupt()
    session.syncRunning(false)
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 8, text: 'Fresh non-streamed reply.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Fresh non-streamed reply.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Stop speaking mid-stream -> stream end lands BEFORE user finishes speaking -> submitSpoken runs ->
    // Turn 1's trailing settled message MUST still be suppressed instead of replaying from sentence 0.
    const countBeforeEndRace = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'endrace1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'endrace1', text: 'Old turn one. Old turn two' })
    await tick()
    assert.equal(spoken.length, countBeforeEndRace + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'endrace1', phase: 'end' })
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Check logs instead' } }],
    })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 9, text: 'Old turn one. Old turn two.' } })
    await tick()
    assert.equal(spoken.length, countBeforeEndRace + 1)
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createStreamingSpeechQueue resolves finish() before onState(idle) so re-entrant announcements keep their own donePromise', async () => {
  setupAudioEnv()
  let secondFinish = null
  let secondSettled = false
  const q = createStreamingSpeechQueue({
    synthesize: async () => clip(),
    voice: 'stella',
    prefetch: 1,
    onState: (status) => {
      if (status === 'idle' && !secondFinish) {
        q.enqueue('Announcement waiting.')
        secondFinish = q.finish().then(() => { secondSettled = true })
      }
    },
  })
  q.enqueue('Reply finished.')
  const firstDone = q.finish()
  await tick()
  FakeAudio.all[0].end()
  assert.equal(await firstDone, 'done')
  await tick()
  // Announcement clip is still playing — its finish() promise must NOT have resolved prematurely!
  assert.equal(secondSettled, false)
  FakeAudio.all[1].end()
  await secondFinish
  assert.equal(secondSettled, true)
})

test('Read Aloud started during Live connecting mutes mic capture upon resolution and unmutes on resume', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame

  let resolveMic
  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      language: 'en-US',
      mediaDevices: {
        getUserMedia: () => new Promise((resolve) => { resolveMic = () => resolve(fakeStream) }),
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createAnalyser() { return { fftSize: 512, smoothingTimeConstant: 0.4, getByteTimeDomainData() {}, connect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  const channels = []
  globalThis.RTCPeerConnection = class FakePeer {
    addTrack() {}
    createDataChannel() {
      const ch = { readyState: 'open', send() {} }
      channels.push(ch)
      return ch
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ answerSdp: 'v=0\r\n', instructions: 'hi' }),
        send: async () => {},
      },
      onState: p => phases.push(p),
    })

    const startPromise = session.start()
    await tick()
    // User starts Read Aloud while getUserMedia() is still pending.
    speechController.toggleMessage({
      key: 'm:connecting-race',
      text: 'Reading while live connects.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    // Now mic capture resolves — track MUST immediately be muted and remote audio muted!
    resolveMic()
    await startPromise
    await tick()
    assert.equal(track.enabled, false)
    const remoteAudioEl = FakeAudio.all[1]
    assert.equal(remoteAudioEl.muted, true)

    // While Read Aloud is active, OpenAI speech_started / audio_transcript.delta must NOT flip phase.
    channels[0].onopen?.()
    const phaseBefore = phases.at(-1)
    assert.equal(phaseBefore, 'listening')
    channels[0].onmessage?.({ data: JSON.stringify({ type: 'input_audio_buffer.speech_started' }) })
    channels[0].onmessage?.({ data: JSON.stringify({ type: 'response.audio_transcript.delta', delta: 'hi' }) })
    assert.equal(phases.at(-1), phaseBefore)
    assert.ok(!phases.includes('hearing') && !phases.includes('speaking'))

    // Muted session receiving an in-flight toolCall MUST stay in 'muted' phase (never desync UI).
    session.mute()
    assert.equal(phases.at(-1), 'muted')
    channels[0].onmessage?.({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        call_id: 'c1',
        name: 'read_work_status',
        arguments: '{}',
      }),
    })
    await tick()
    assert.equal(phases.at(-1), 'muted')
    session.unmute()

    // When Read Aloud finishes, Live resumes mic & remote audio cleanly.
    FakeAudio.all[0].end()
    await tick()
    assert.equal(track.enabled, true)
    assert.equal(remoteAudioEl.muted, false)

    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('createRealtimeLiveSession aborts in-flight createRealtimeSession RPC on stop()', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame

  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => fakeStream } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakePeer {
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', send() {}, close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    let seenSignal = null
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: (_body, signal) => new Promise((_resolve, reject) => {
          seenSignal = signal
          signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')))
        }),
        send: async () => {},
      },
    })
    const pending = session.start()
    await tick()
    assert.ok(seenSignal instanceof AbortSignal)
    assert.equal(seenSignal.aborted, false)
    session.stop()
    await pending
    assert.equal(seenSignal.aborted, true)
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('createSentenceSplitter delta mode (cumulative:false) preserves spaces and strips split Markdown', () => {
  const s = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s.push('Hello ', { cumulative: false }), [])
  assert.deepEqual(s.push('**world**! ', { cumulative: false }), ['Hello world!'])
  assert.deepEqual(s.push('Next ', { cumulative: false }), [])
  assert.deepEqual(s.push('line.', { cumulative: false }), [])
  assert.deepEqual(s.flush(), ['Next line.'])

  // Single trailing period emits immediately once trailing whitespace arrives (while holding bare "v0.").
  const s2 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s2.push('Version v0.', { cumulative: true }), [])
  assert.deepEqual(s2.push('Version v0.4 is ready.', { cumulative: true }), [])
  assert.deepEqual(s2.push('Version v0.4 is ready. ', { cumulative: true }), ['Version v0.4 is ready.'])
})

test('Cascade SSE reconnect replay of same attemptId never re-speaks or unsilences, and getInitialMuted preserves user mute', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recs = []
  class FakeRec {
    constructor() { recs.push(this) }
    start() { this.started = true }
    stop() { this.stopped = true }
    abort() { this.aborted = true }
  }
  globalThis.window = { SpeechRecognition: FakeRec }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. User-explicit mute persists across restart / engine switch via getInitialMuted,
    //    deferring SpeechRecognition instantiation/start until unmute().
    const mutedPhases = []
    const mutedSession = createCascadeLiveSession({
      sessionId: 'b1',
      actions: { send: async () => {}, watchStream: () => () => {} },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getInitialMuted: () => true,
      onState: p => mutedPhases.push(p),
    })
    await mutedSession.start()
    assert.equal(mutedPhases.at(-1), 'muted')
    assert.equal(recs.length, 0)
    mutedSession.unmute()
    await tick()
    assert.equal(recs.length, 1)
    assert.equal(recs[0].started, true)
    assert.equal(mutedPhases.at(-1), 'listening')
    mutedSession.stop()

    // 2. SSE reconnect replay of an active attempt must NOT replay already-spoken sentences,
    //    and replay of a silenced attempt must stay suppressed.
    const streamListeners = new Set()
    const spoken = []
    const phases = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
      onState: p => phases.push(p),
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', text: 'First sentence. Second half' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.'])

    // Simulated SSE reconnect replays phase:'start' + cumulative snapshot for the same attemptId.
    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-1', text: 'First sentence. Second half done. Third' })
    await tick()
    assert.deepEqual(spoken, ['First sentence.', 'Second half done.'])
    FakeAudio.all[0].end()
    await tick()
    FakeAudio.all[1].end()
    await tick()

    // Interim settled message while running=true finishes back to 'thinking', not 'listening'.
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 30, text: 'First sentence. Second half done. Third.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    assert.equal(phases.at(-1), 'thinking')

    // Interrupt attempt sse-2 -> SSE reconnect replays sse-2 -> MUST stay silenced.
    const countBefore = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', text: 'Done. Long interrupted reply' })
    await tick()
    assert.equal(spoken.length, countBefore + 1)
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', text: 'Done. Long interrupted reply continues.' })
    emit('stream', { sessionId: 'b1', attemptId: 'sse-2', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 31, text: 'Done. Long interrupted reply continues.' } })
    await tick()
    assert.equal(spoken.length, countBefore + 1)

    // After Turn 1's settled message is consumed, stale silencedCoverText must be cleared so
    // a subsequent short non-streamed "Done." reply speaks cleanly.
    running = false
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 32, text: 'Done.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Done.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Multi-block partial stream (block 0 full + block 1 partial) advances streamedCoverText
    // past block 0 so settled block 1 speaks ONLY its unspoken suffix without repeating block 1 prefix.
    const countBeforeMulti = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'multi-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'multi-1', text: 'Block zero done.\n\nBlock one part A.' })
    emit('stream', { sessionId: 'b1', attemptId: 'multi-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken.slice(countBeforeMulti), ['Block zero done.', 'Block one part A.'])
    FakeAudio.all.at(-2).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 40, block: 0, text: 'Block zero done.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 40, block: 1, text: 'Block one part A. Block one part B.' } })
    await tick()
    assert.deepEqual(spoken.slice(countBeforeMulti), ['Block zero done.', 'Block one part A.', 'Block one part B.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Re-entrant flushAnnouncement during stopPlayback / interrupt MUST NOT orphan an active speechQueue!
    const countBeforeAnn = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'ann-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'ann-1', text: 'Working now. Next' })
    await tick()
    assert.equal(spoken.length, countBeforeAnn + 1)
    session.notifyWorkEvent('Approval waiting on screen.')
    // Interrupting must stop playback WITHOUT synchronously starting the queued announcement on the stopped queue.
    session.interrupt()
    await tick()
    assert.equal(spoken.length, countBeforeAnn + 1)
    // Ending the session must leave nothing playing or synthesizing.
    session.stop()
    await tick()
    assert.equal(spoken.length, countBeforeAnn + 1)
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Gemini Live WebSocket handshake settles cleanly when closed during CONNECTING', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => fakeStream } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  const sockets = []
  globalThis.WebSocket = class FakeWs {
    constructor() { this.readyState = 0; sockets.push(this) }
    send() {}
    close() { this.readyState = 3; this.onclose?.({ code: 1006 }) }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: async () => {},
      },
      onState: p => phases.push(p),
    })
    const pending = session.start()
    await tick()
    assert.equal(sockets.length, 1)
    // Server closes during CONNECTING without emitting onerror — start() must settle cleanly to muted.
    sockets[0].close()
    await pending
    assert.equal(phases.at(-1), 'muted')
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade isolates retired Turn A chunks interleaved after Turn B start and suppresses trailing non-streamed blocks on interrupt', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recs = []
  class FakeRec {
    constructor() { recs.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRec }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b1',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
    })
    const emit = (event, data) => { for (const fn of streamListeners) fn(event, data) }
    await session.start()

    // 1. Interleaved A-start -> steer (retires A) -> B-start -> B-chunk -> late-A-chunk -> B-chunk2 -> A-end -> B-end
    //    followed by Turn B settled message: late A-end MUST NOT poison silencedCoverText with Turn B's text!
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', text: 'Old alpha. Old beta' })
    await tick()
    assert.deepEqual(spoken, ['Old alpha.'])

    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to plan B' } }] })
    await tick()

    emit('stream', { sessionId: 'b1', attemptId: 'att-B', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-B', text: 'Plan B step one. ' })
    await tick()
    // Late chunk, end, AND late settled message from retired Turn A arriving while Turn B is
    // actively streaming MUST all be swallowed without touching Turn B's splitter or speaking Turn A!
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', text: 'Old alpha. Old beta done. Old gamma.' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-A', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 84, block: 0, text: 'Old alpha. Old beta done. Old gamma.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 84, block: 1, text: 'Old extra block.' } })
    emit('stream', { sessionId: 'b1', attemptId: 'att-B', text: 'Plan B step one. Plan B step two.' })
    emit('stream', { sessionId: 'b1', attemptId: 'att-B', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Old alpha.', 'Plan B step one.', 'Plan B step two.'])
    FakeAudio.all.at(-2).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    // Settled Turn B multi-block message (block 1 unstreamed) must STILL speak block 1 cleanly!
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 85, block: 0, text: 'Plan B step one. Plan B step two.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 85, block: 1, text: 'Plan B final summary.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Plan B final summary.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 1b. External typed steer (no submitSpoken): Turn C starts while Turn X is active -> late X chunks stay retired!
    const beforeExt = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', text: 'External old. Waiting' })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', text: 'External new one. Next' })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', text: 'External old. Waiting. Should be ignored.' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-X', phase: 'end' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', text: 'External new one. External new two.' })
    emit('stream', { sessionId: 'b1', attemptId: 'ext-C', phase: 'end' })
    await tick()
    assert.deepEqual(spoken.slice(beforeExt), ['External old.', 'External new one.', 'External new two.'])
    FakeAudio.all.at(-2).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Non-streamed multi-block reply: clicking interrupt() on block 0 must suppress block 1 of the same seq.
    running = false
    const beforeNonStream = spoken.length
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 90, block: 0, text: 'Non-stream block zero.' } })
    await tick()
    assert.equal(spoken.length, beforeNonStream + 1)
    session.interrupt()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 90, block: 1, text: 'Non-stream block one.' } })
    await tick()
    assert.equal(spoken.length, beforeNonStream + 1)

    // 2b. Zero-text steer (start -> steer before any text -> end -> settled message) MUST suppress
    //     the settled message of the interrupted Turn 1!
    const beforeZeroSteer = spoken.length
    running = true
    emit('stream', { sessionId: 'b1', attemptId: 'zero-1', phase: 'start' })
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Actually stop and run lint' } }] })
    await tick()
    emit('stream', { sessionId: 'b1', attemptId: 'zero-1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 91, text: 'Old zero-stream reply.' } })
    await tick()
    assert.equal(spoken.length, beforeZeroSteer)

    // 2c. Short 1-token aborted stream ('I') with NO settled message MUST NOT swallow a later
    //     unrelated reply starting with 'I' ('I fixed the bug cleanly.').
    running = false
    emit('stream', { sessionId: 'b1', attemptId: 'short-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'short-1', text: 'I' })
    session.interrupt()
    emit('stream', { sessionId: 'b1', attemptId: 'short-1', phase: 'end' })
    emit('stream', { sessionId: 'b1', attemptId: 'short-2', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'short-2', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 92, text: 'I fixed the bug cleanly.' } })
    await tick()
    assert.equal(spoken.at(-1), 'I fixed the bug cleanly.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 2d. Post-stream-end pre-message interrupt MUST silence any trailing suffix or second block.
    const beforePostEnd = spoken.length
    emit('stream', { sessionId: 'b1', attemptId: 'post-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'post-1', text: 'Post stream sentence one.' })
    emit('stream', { sessionId: 'b1', attemptId: 'post-1', phase: 'end' })
    await tick()
    assert.equal(spoken.length, beforePostEnd + 1)
    session.interrupt()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 93, block: 0, text: 'Post stream sentence one. Extra suffix.' } })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 93, block: 1, text: 'Second block.' } })
    await tick()
    assert.equal(spoken.length, beforePostEnd + 1)

    // 2e. After a normal streamed reply settles, toggling mute/unmute (or Read Aloud) while idle
    //     MUST NOT latch replySilenced and drop a subsequent non-streamed reply!
    emit('stream', { sessionId: 'b1', attemptId: 'settled-1', phase: 'start' })
    emit('stream', { sessionId: 'b1', attemptId: 'settled-1', text: 'Normal streamed reply.' })
    emit('stream', { sessionId: 'b1', attemptId: 'settled-1', phase: 'end' })
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 94, text: 'Normal streamed reply.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    session.mute()
    session.unmute()
    recs[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Run quick check' } }] })
    await tick()
    emit('message', { sessionId: 'b1', item: { kind: 'bot', seq: 95, text: 'Non-streamed check passed.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Non-streamed check passed.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 3. Aborted speechQueue's finish() callback MUST NOT clobber newer 'thinking' phase after submitSpoken!
    const phasesAfterAbort = []
    let sendResolve
    const s2Listeners = new Set()
    const recs2 = []
    globalThis.window = {
      SpeechRecognition: class FakeRec2 {
        constructor() { recs2.push(this) }
        start() {} stop() {} abort() {}
      },
    }
    const s2 = createCascadeLiveSession({
      sessionId: 'b2',
      actions: {
        send: () => new Promise(r => { sendResolve = r }),
        synthesizeSpeech: async () => clip(),
        watchStream: (_sid, fn) => { s2Listeners.add(fn); return () => s2Listeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
      onState: p => phasesAfterAbort.push(p),
    })
    await s2.start()
    for (const fn of s2Listeners) fn('message', { sessionId: 'b2', item: { kind: 'bot', seq: 1, text: 'Speaking old reply.' } })
    await tick()
    // User speaks a new follow-up while q1 is speaking -> stopPlayback aborts q1 and submitSpoken enters 'thinking'.
    recs2[0].onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'New question' } }] })
    await tick()
    assert.equal(phasesAfterAbort.at(-1), 'thinking')
    sendResolve?.()
    s2.stop()
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Gemini Live interrupt() silences remaining audio frames of the in-flight turn until turnComplete', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const track = { enabled: true, stop() {} }
  const fakeStream = { getTracks: () => [track], getAudioTracks: () => [track] }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => fakeStream } },
    configurable: true,
  })
  let startedSources = 0
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    createBuffer(_ch, len) { return { duration: len / 24000, copyToChannel() {} } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {} } }
    close() { return Promise.resolve() }
  }
  const sockets = []
  globalThis.WebSocket = class FakeWs {
    constructor() { this.readyState = 1; sockets.push(this) }
    send() {}
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: async () => {},
      },
      onState: p => phases.push(p),
    })
    const pending = session.start()
    await tick()
    sockets[0].onopen?.()
    await pending
    sockets[0].onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()

    // First audio chunk plays normally.
    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 1000, -1000]).buffer).toString('base64')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1)

    // User clicks Stop speaking -> subsequent chunks of the SAME turn MUST stay silent!
    session.interrupt()
    assert.equal(phases.at(-1), 'listening')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1)

    // Turn completes -> next turn plays normally again.
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2)

    // Fast turnComplete followed by Stop speaking on buffered audio MUST NOT swallow the next turn!
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    session.interrupt()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 3)

    // Read Aloud suspend + resume while idle MUST NOT swallow the next Gemini turn!
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    speechController.toggleMessage({
      key: 'm:gemini-idle-read',
      text: 'Quick read aloud.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 4)
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('createSentenceSplitter preserves sentences after streaming abbreviations and list numbers', () => {
  const s1 = createSentenceSplitter()
  assert.deepEqual(s1.push('Hello Dr. '), [])
  assert.deepEqual(s1.push('Hello Dr. Smith is here. '), ['Hello Dr. Smith is here.'])
  assert.deepEqual(s1.flush(), [])

  const s2 = createSentenceSplitter()
  assert.deepEqual(s2.push('Use e.g. '), [])
  assert.deepEqual(s2.push('Use e.g. the fast path.'), [])
  assert.deepEqual(s2.flush(), ['Use e.g. the fast path.'])

  const s3 = createSentenceSplitter()
  assert.deepEqual(s3.push('100. '), [])
  assert.deepEqual(s3.push('100. First item. '), ['100. First item.'])
  assert.deepEqual(s3.flush(), [])

  const s4 = createSentenceSplitter()
  assert.deepEqual(s4.push('Step 1. '), [])
  assert.deepEqual(s4.push('Step 1. Verify tests. '), ['Step 1. Verify tests.'])
  assert.deepEqual(s4.flush(), [])

  // Standalone abbreviation at end of reply still flushes cleanly.
  const s5 = createSentenceSplitter()
  assert.deepEqual(s5.push('Hello Dr. '), [])
  assert.deepEqual(s5.flush(), ['Hello Dr.'])
})

test('isSameLiveTarget matches Bots when sessionId differs from bot.id or parts rolled over', () => {
  const bot = { id: 'bot-alpha', sessionId: 'sess-part-2', parts: ['bot-alpha', 'sess-part-2'] }
  // Unindexed roster where byId only contains bot.id (not sessionId/parts).
  const unindexed = { byId: { 'bot-alpha': bot }, bots: [bot] }
  assert.equal(resolveRosterBot(unindexed, 'sess-part-2')?.id, 'bot-alpha')
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', 'bot-alpha'), true)
  assert.equal(isSameLiveTarget(unindexed, 'bot-alpha', 'sess-part-2'), true)
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', 'sess-part-2'), true)
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', 'bot-other'), false)
  assert.equal(isSameLiveTarget(unindexed, 'sess-part-2', null), false)

  // Part rollover: voice opened on part-1, composer now on part-3 of same Bot.
  const rolled = { bots: [{ id: 'bot-alpha', sessionId: 'part-3', parts: ['bot-alpha', 'part-1', 'part-3'] }], byId: {} }
  assert.equal(isSameLiveTarget(rolled, 'part-3', 'part-1'), true)
})

test('Cascade Live clears zero-text silence after user message commit and does not silence reply on empty ambient noise', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const spoken = []
  const listeners = new Set()
  const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
  let audioCallback = null
  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      const node = { connect() {}, disconnect() {} }
      Object.defineProperty(node, 'onaudioprocess', {
        set(fn) { audioCallback = fn },
        get() { return audioCallback },
      })
      return node
    }
    close() { return Promise.resolve() }
  }
  globalThis.window = { AudioContext: globalThis.AudioContext }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  let nextTranscript = ''
  let running = true
  const session = createCascadeLiveSession({
    sessionId: 'b-noise',
    actions: {
      speech: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            selection: { mode: 'auto', providerId: 'local' },
            providers: [{ id: 'local', preparation: { phase: 'ready' } }],
            maxDurationSeconds: 60,
          },
        }),
        transcribe: async () => ({ ok: true, value: { text: nextTranscript } }),
      }),
      send: async () => {},
      synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
      watchStream: (_sid, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
    },
    getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
    getRunning: () => running,
  })

  try {
    await session.start()
    await tick()
    assert.ok(audioCallback, 'audio capture callback registered')

    // 1. Brief ambient noise while thinking + streaming (ASR returns empty "") MUST NOT
    //    permanently silence the in-flight streamed reply.
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-noise', phase: 'start' })
    const pushFrame = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCallback({ inputBuffer: { getChannelData: () => buf } })
    }
    const prevPerfNow = performance.now
    let fakeNow = 10_000
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushFrame(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    } finally {
      performance.now = prevPerfNow
    }
    await tick()
    await tick()
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-noise', text: 'Still speaking clearly.' })
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-noise', phase: 'end' })
    await tick()
    assert.equal(spoken.at(-1), 'Still speaking clearly.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Zero-text steered attempt that never emits a settled bot message MUST expire
    //    pendingZeroTextSilence once the steered user message commits, so the next
    //    non-streamed bot reply speaks cleanly.
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-zero', phase: 'start' })
    nextTranscript = 'Check status now'
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushFrame(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    } finally {
      performance.now = prevPerfNow
    }
    await tick()
    await tick()
    emit('stream', { sessionId: 'b-noise', attemptId: 'att-zero', phase: 'end' })
    emit('message', { sessionId: 'b-noise', item: { kind: 'user', seq: 100, text: 'Check status now' } })
    running = false
    emit('message', { sessionId: 'b-noise', item: { kind: 'bot', seq: 101, text: 'Status is green.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Status is green.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 3. Approval reminders arriving while recording a follow-up utterance MUST stay queued
    //    even if an earlier utterance finishes transcribing during that recording, then drain
    //    once the follow-up recording ends.
    let resolveFirstAsr
    let transcribeCalls = 0
    const spokenAnn = []
    const phasesAnn = []
    let audioCbAnn = null
    globalThis.AudioContext = class FakeAudioCtxAnn {
      constructor() { this.sampleRate = 16000; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} }
        Object.defineProperty(node, 'onaudioprocess', {
          set(fn) { audioCbAnn = fn },
          get() { return audioCbAnn },
        })
        return node
      }
      close() { return Promise.resolve() }
    }
    globalThis.window = { AudioContext: globalThis.AudioContext }
    const sAnn = createCascadeLiveSession({
      sessionId: 'b-ann-rec',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: () => {
            transcribeCalls += 1
            if (transcribeCalls === 1) return new Promise(r => { resolveFirstAsr = () => r({ ok: true, value: { text: 'Run build' } }) })
            return Promise.resolve({ ok: true, value: { text: 'And run tests' } })
          },
        }),
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spokenAnn.push(text); return clip() },
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => true,
      onState: p => phasesAnn.push(p),
    })
    await sAnn.start()
    await tick()
    const pushAnn = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCbAnn({ inputBuffer: { getChannelData: () => buf } })
    }
    performance.now = () => fakeNow
    try {
      // Utterance 1 completes -> enters transcribing (ASR pending).
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushAnn(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushAnn(0.001) }
      // User starts Utterance 2 while Utterance 1 is still transcribing.
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushAnn(0.25) }
    } finally {
      performance.now = prevPerfNow
    }
    assert.equal(phasesAnn.at(-1), 'hearing')
    // Utterance 1 ASR finishes while Utterance 2 is STILL recording!
    resolveFirstAsr()
    await tick()
    assert.equal(phasesAnn.at(-1), 'hearing')
    // Approval reminder arrives during Utterance 2 recording -> MUST NOT speak over mic.
    sAnn.notifyWorkEvent('Approval needed on screen.')
    await tick()
    assert.equal(spokenAnn.length, 0)
    // Utterance 2 finishes -> submits -> queued approval reminder now plays cleanly!
    performance.now = () => fakeNow
    try {
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushAnn(0.001) }
    } finally {
      performance.now = prevPerfNow
    }
    await tick()
    await tick()
    assert.deepEqual(spokenAnn, ['Approval needed on screen.'])
    FakeAudio.all.at(-1).end()
    await tick()
    sAnn.stop()

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Explicitly muted Cascade audio capture and Realtime sessions defer getUserMedia until unmute()', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  let gumCalls = 0
  let rpcCalls = 0
  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      language: 'en-US',
      mediaDevices: {
        getUserMedia: async () => {
          gumCalls += 1
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioCtxMuted {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakePcMuted {
    addTrack() {}
    createDataChannel() { return { readyState: 'open', send() {}, close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\noffer' } }
    async setLocalDescription(d) { this.localDescription = d }
    async setRemoteDescription(d) { this.remoteDescription = d }
    close() {}
  }
  globalThis.window = { AudioContext: globalThis.AudioContext }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // Cascade with host speech provider: muted start MUST NOT call getUserMedia until unmute().
    const cascadePhases = []
    const cascade = createCascadeLiveSession({
      sessionId: 'b-muted-audio',
      actions: {
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: 'local' },
              providers: [{ id: 'local', preparation: { phase: 'ready' } }],
              maxDurationSeconds: 60,
            },
          }),
          transcribe: async () => ({ ok: true, value: { text: '' } }),
        }),
        send: async () => {},
        watchStream: () => () => {},
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getInitialMuted: () => true,
      onState: p => cascadePhases.push(p),
    })
    await cascade.start()
    assert.equal(cascadePhases.at(-1), 'muted')
    assert.equal(gumCalls, 0)
    cascade.unmute()
    await tick()
    assert.equal(gumCalls, 1)
    assert.equal(cascadePhases.at(-1), 'listening')
    cascade.stop()

    // OpenAI Realtime: muted start MUST NOT call getUserMedia or createRealtimeSession until unmute().
    const rtPhases = []
    const rt = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-muted-rt',
      actions: {
        createRealtimeSession: async () => {
          rpcCalls += 1
          return { provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'hi' }
        },
        send: async () => {},
      },
      getInitialMuted: () => true,
      onState: p => rtPhases.push(p),
    })
    await rt.start()
    assert.equal(rtPhases.at(-1), 'muted')
    assert.equal(gumCalls, 1)
    assert.equal(rpcCalls, 0)
    rt.unmute()
    await tick()
    assert.equal(gumCalls, 2)
    assert.equal(rpcCalls, 1)
    rt.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade queued announcements keep speaking phase across queue reuse, late retired Turn A stays silenced after Turn B settles, and VAD finishes under steady moderate noise', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevSynthUtterance = globalThis.SpeechSynthesisUtterance
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  // 1. VAD finishes cleanly under sustained hysteresis-band noise (quietThreshold <= level < loudThreshold).
  const vad = createAdaptiveVad({ minLoud: 0.08, quietMs: 900 })
  for (let t = 0; t < 500; t += 50) assert.equal(vad.step(0.01, t), 'waiting')
  assert.equal(vad.step(0.2, 600), 'speech')
  let state = 'speech'
  for (let t = 650; t <= 3000; t += 50) {
    state = vad.step(0.06, t)
    if (state === 'done') break
  }
  assert.equal(state, 'done')

  // 2. Queued announcements under synchronous system speechSynthesis MUST keep phase === 'speaking'
  //    when Cycle 1's q.finish().then() microtask runs after onState('idle') -> flushAnnouncement().
  const utterances = []
  globalThis.SpeechSynthesisUtterance = class FakeUtterance {
    constructor(text) { this.text = text }
  }
  const recs = []
  class FakeRec {
    constructor() { recs.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = {
    SpeechRecognition: FakeRec,
    speechSynthesis: {
      speak(u) { utterances.push(u) },
      cancel() {},
      getVoices() { return [] },
    },
  }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const phases = []
    const listeners = new Set()
    const emit = (ev, data) => { for (const fn of listeners) fn(ev, data) }
    const session = createCascadeLiveSession({
      sessionId: 'b-cycle',
      actions: {
        send: async () => {},
        watchStream: (_sid, fn) => { listeners.add(fn); return () => listeners.delete(fn) },
      },
      getPrefs: () => ({}),
      getRunning: () => false,
      onState: p => phases.push(p),
    })
    await session.start()
    session.notifyWorkEvent('First approval waiting.')
    session.notifyWorkEvent('Second approval waiting.')
    session.notifyWorkEvent('Third approval waiting.')
    assert.equal(utterances.length, 1)
    assert.equal(phases.at(-1), 'speaking')

    // Complete Announcement #1 -> onState('idle') synchronously starts Announcement #2;
    // Cycle 1's finish().then() microtask MUST NOT clobber phase or prematurely dequeue #3!
    utterances[0].onend?.()
    await tick()
    assert.equal(utterances.length, 2)
    assert.equal(utterances[1].text, 'Second approval waiting.')
    assert.equal(phases.at(-1), 'speaking')

    utterances[1].onend?.()
    await tick()
    assert.equal(utterances.length, 3)
    assert.equal(utterances[2].text, 'Third approval waiting.')
    assert.equal(phases.at(-1), 'speaking')
    utterances[2].onend?.()
    await tick()
    assert.equal(phases.at(-1), 'listening')

    // 3. Late settled Turn A arriving AFTER Turn B settles MUST remain silenced (not replayed).
    const beforeSteerCount = utterances.length
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-A', phase: 'start' })
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-A', text: 'Old Turn A long plan underway. ' })
    await tick()
    assert.equal(utterances.length, beforeSteerCount + 1)
    // Turn B starts (external or voice steer), retires Turn A, and settles FIRST!
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-B', phase: 'start' })
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-B', text: 'New Turn B finished.' })
    emit('stream', { sessionId: 'b-cycle', attemptId: 'turn-B', phase: 'end' })
    emit('message', { sessionId: 'b-cycle', item: { kind: 'bot', seq: 50, text: 'New Turn B finished.' } })
    await tick()
    assert.equal(utterances.at(-1).text, 'New Turn B finished.')
    utterances.at(-1).onend?.()
    await tick()
    const afterTurnB = utterances.length
    // Now Turn A's late settled message arrives AFTER Turn B settled (without attemptId AND with attemptId)!
    emit('message', { sessionId: 'b-cycle', item: { kind: 'bot', seq: 49, text: 'Old Turn A long plan underway. Extra tail.' } })
    await tick()
    assert.equal(utterances.length, afterTurnB)

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    if (prevSynthUtterance === undefined) delete globalThis.SpeechSynthesisUtterance
    else globalThis.SpeechSynthesisUtterance = prevSynthUtterance
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

// ---------------------------------------------------------------------------
// Real Voice Stack: Host WS Relay, OpenAI GA+Fallback, OpenAI TTS/ASR,
// Voice Config Sync, System TTS Keepalive, Resampler, AudioWorklet, PTT
// ---------------------------------------------------------------------------

test('createLiveRealtimeWsRelay enforces same-origin, owner auth, single-use tickets, and tunnels upstream WS without exposing API keys', async () => {
  const { EventEmitter } = await import('node:events')
  const { createServer } = await import('node:http')
  const { WebSocket } = await import('ws')

  const upstreamConns = []
  class FakeUpstreamWs extends EventEmitter {
    constructor(url, opts) {
      super()
      this.url = url
      this.opts = opts
      this.readyState = 0
      this.sent = []
      upstreamConns.push(this)
      queueMicrotask(() => {
        this.readyState = 1
        this.emit('open')
      })
    }
    send(data) { this.sent.push(data) }
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', code, Buffer.from(''))
    }
    terminate() { this.close(1006) }
  }

  let admitMode = 'owner'
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      connection: {
        admit: () => {
          if (admitMode === 'owner') return { peer: { principal: { kind: 'owner' } } }
          if (admitMode === 'guest') return { peer: { principal: { kind: 'paired-phone' } } }
          return { rejection: 401 }
        },
      },
      webServer: { registerUpgrade: () => () => {} },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: k === 'GEMINI_API_KEY' || k === 'OPENAI_API_KEY', source: 'file' }),
            resolve: async k => (k === 'GEMINI_API_KEY' ? { value: 'gm-secret-host-only', source: 'file' }
              : k === 'OPENAI_API_KEY' ? { value: 'sk-secret-host-only', source: 'file' }
                : undefined),
          }
        }
        if (name === 'settings') return { describe: () => [] }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
  }

  const relay = createLiveRealtimeWsRelay(rt, { loadWsImpl: async () => FakeUpstreamWs })
  const routes = liveVoiceRoutes(rt, { relay })

  // Mint ticket for Gemini WS relay — permanent API key must NEVER appear in response.
  const gemSession = await routes['live-realtime-session'].handler({ body: { provider: 'gemini', transport: 'ws', sessionId: 'b1' } })
  assert.equal(gemSession.transport, 'ws')
  assert.equal(gemSession.relayPath, LIVE_REALTIME_WS_ROUTE)
  assert.ok(gemSession.ticket)
  assert.equal(JSON.stringify(gemSession).includes('gm-secret-host-only'), false)

  const server = createServer()
  server.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  const wsUrl = `ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(gemSession.ticket)}`

  try {
    // 1. Cross-origin upgrade is rejected with 403 without consuming the ticket.
    const crossOriginStatus = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: 'https://evil.example' } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(crossOriginStatus, 403)

    // 2. Non-owner peer (e.g. paired phone) is rejected with 403 without consuming ticket.
    admitMode = 'guest'
    const guestStatus = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(guestStatus, 403)

    // 3. Valid same-origin owner upgrade succeeds and tunnels bidirectional messages.
    admitMode = 'owner'
    const clientWs = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
    await new Promise((resolve, reject) => { clientWs.once('open', resolve); clientWs.once('error', reject) })
    assert.equal(upstreamConns.length, 1)
    assert.equal(upstreamConns[0].opts.headers['x-goog-api-key'], 'gm-secret-host-only')

    clientWs.send(JSON.stringify({ setup: { model: 'models/gemini-2.5-flash-native-audio-preview-12-2025' } }))
    await tick()
    assert.equal(upstreamConns[0].sent.length, 1)

    const received = []
    clientWs.on('message', buf => received.push(buf.toString('utf8')))
    upstreamConns[0].emit('message', Buffer.from(JSON.stringify({ setupComplete: {} })), false)
    await tick()
    assert.deepEqual(received, [JSON.stringify({ setupComplete: {} })])

    // 4. Reusing the same single-use ticket is rejected with 401.
    const reuseStatus = await new Promise((resolve) => {
      const ws = new WebSocket(wsUrl, { headers: { Origin: `http://127.0.0.1:${port}` } })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(reuseStatus, 401)

    clientWs.close()
    await tick()
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }
})

test('liveVoiceRoutes supports OpenAI GA fallback to legacy beta, OpenAI TTS/ASR fail-closed, and voice-config/deepseekServices sync', async () => {
  const saved = []
  const dsCalls = []
  const state = { prefs: {} }
  const makeRt = ({ creds = {}, env = {} } = {}) => ({
    state,
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: Boolean(creds[k]), source: 'file' }),
            resolve: async k => (creds[k] ? { value: creds[k], source: 'file' } : undefined),
          }
        }
        if (name === 'settings') return { describe: () => [] }
        if (name === 'launchEnvironment') return { get: k => (k in env ? { value: env[k] } : undefined) }
        return undefined
      },
    },
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    load: async () => {},
    save: async () => { saved.push(JSON.parse(JSON.stringify(state.prefs))) },
    servicesStatus: async () => ({
      key: { configured: true },
      tts: { configured: true, supported: true, voices: ['stella', 'tide'] },
      speech: { configured: true, registered: true, enabled: true, ready: true },
    }),
    deepseekEndpoint: async (name, body) => {
      dsCalls.push({ name, body })
      if (name === 'deepseek-synthesize') return { audioBase64: 'RFM=', mediaType: 'audio/mp3' }
      return {}
    },
  })

  // 1. OpenAI Realtime GA 404 falls back cleanly to legacy /v1/realtime/sessions + /v1/realtime?model=...
  const fallbackUrls = []
  const fallbackRoutes = liveVoiceRoutes(makeRt({ creds: { OPENAI_API_KEY: 'sk-oai' } }), {
    fetchImpl: async (url) => {
      fallbackUrls.push(url)
      if (url.includes('/v1/realtime/client_secrets')) return { ok: false, status: 404, text: async () => 'not found' }
      if (url.includes('/v1/realtime/sessions')) return { ok: true, status: 200, json: async () => ({ client_secret: { value: 'eph-beta' } }) }
      return { ok: true, status: 201, text: async () => 'v=0\r\nbeta-answer' }
    },
  })
  const fbRes = await fallbackRoutes['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\noffer' } })
  assert.equal(fbRes.answerSdp, 'v=0\r\nbeta-answer')
  assert.ok(fallbackUrls[0].includes('/v1/realtime/client_secrets'))
  assert.ok(fallbackUrls[1].includes('/v1/realtime/sessions'))
  assert.ok(fallbackUrls[2].includes('/v1/realtime?model='))

  // 2. OpenAI TTS & ASR enforce explicit opt-in first, then fail closed behind a custom gateway proxy.
  const proxyRoutes = liveVoiceRoutes(makeRt({ creds: { OPENAI_API_KEY: 'sk-gw' }, env: { OPENAI_BASE_URL: 'https://gw.example/v1' } }), {
    fetchImpl: async () => { throw new Error('must not call network') },
  })
  await assert.rejects(
    () => proxyRoutes['voice-synthesize'].handler({ body: { engine: 'openai', text: 'hello' } }),
    err => err?.code === 'bot/unavailable',
  )
  await assert.rejects(
    () => proxyRoutes['voice-transcribe'].handler({ body: { engine: 'openai', audioBase64: 'AQID' } }),
    err => err?.code === 'bot/refused',
  )
  state.prefs.voice = { ttsEngine: 'openai', asrEngine: 'openai' }
  await assert.rejects(
    () => proxyRoutes['voice-synthesize'].handler({ body: { engine: 'openai', text: 'hello' } }),
    err => err?.code === 'bot/unavailable',
  )
  await assert.rejects(
    () => proxyRoutes['voice-transcribe'].handler({ body: { engine: 'openai', audioBase64: 'AQID' } }),
    err => err?.code === 'bot/unavailable',
  )

  // 3. Official OpenAI TTS (/v1/audio/speech) & ASR (/v1/audio/transcriptions with whisper-1 fallback) + voice-config sync.
  const voiceCalls = []
  const officialRoutes = liveVoiceRoutes(makeRt({ creds: { OPENAI_API_KEY: 'sk-oai-live' } }), {
    fetchImpl: async (url, init) => {
      voiceCalls.push({ url, init })
      if (url.includes('/v1/audio/speech')) {
        return { ok: true, status: 200, arrayBuffer: async () => new Uint8Array([1, 2, 3, 4]).buffer }
      }
      if (url.includes('/v1/audio/transcriptions')) {
        if (voiceCalls.filter(c => c.url.includes('/v1/audio/transcriptions')).length === 1) {
          return { ok: false, status: 404, text: async () => 'model not found' }
        }
        return { ok: true, status: 200, json: async () => ({ text: 'transcribed hello' }) }
      }
      throw new Error(`unexpected url ${url}`)
    },
  })

  const synth = await officialRoutes['voice-synthesize'].handler({ body: { engine: 'openai', text: 'hi there', voice: 'coral', rate: 1.25 } })
  assert.equal(synth.mediaType, 'audio/mpeg')
  assert.equal(synth.audioBase64, Buffer.from([1, 2, 3, 4]).toString('base64'))
  assert.equal(voiceCalls[0].init.redirect, 'error')
  assert.equal(JSON.parse(voiceCalls[0].init.body).speed, 1.25)

  const asr = await officialRoutes['voice-transcribe'].handler({ body: { engine: 'openai', audioBase64: Buffer.from('RIFF').toString('base64') } })
  assert.equal(asr.text, 'transcribed hello')
  assert.equal(voiceCalls.filter(c => c.url.includes('/v1/audio/transcriptions')).length, 2)

  // DeepSeek delegation through voice-synthesize.
  const dsSynth = await officialRoutes['voice-synthesize'].handler({ body: { engine: 'deepseek', text: 'hi', voice: 'tide' } })
  assert.equal(dsSynth.audioBase64, 'RFM=')
  assert.equal(dsCalls[0].name, 'deepseek-synthesize')

  // voice-config persists prefs.voice AND syncs prefs.deepseekServices when ttsEngine changes.
  const cfg1 = await officialRoutes['voice-config'].handler({ body: { ttsEngine: 'deepseek', ttsVoice: 'tide', ttsRate: 1.2, liveInputMode: 'ptt' } })
  assert.equal(cfg1.prefs.ttsEngine, 'deepseek')
  assert.equal(cfg1.prefs.ttsVoice, 'tide')
  assert.equal(cfg1.prefs.ttsRate, 1.2)
  assert.equal(cfg1.prefs.liveInputMode, 'ptt')
  assert.equal(state.prefs.deepseekServices.tts, 'deepseek')
  assert.equal(state.prefs.deepseekServices.voice, 'tide')
  assert.equal(saved.length, 1)
})

test('createRealtimeLiveSession runs Gemini Live inside desktop via Host WS relay, handles stop_current_work, and falls back OpenAI WebRTC -> Host WS', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp

  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => ({ getTracks: () => [{ enabled: true, stop() {} }] }),
      },
    },
    configurable: true,
  })
  globalThis.AudioContext = class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 1 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }

  const wsInstances = []
  class FakeClientWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => {
        if (this.readyState === 3) return
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
  }
  FakeClientWs.OPEN = 1
  globalThis.WebSocket = FakeClientWs
  globalThis.dsBotApp = { ready() {} }
  globalThis.window = {
    dsBotApp: globalThis.dsBotApp,
    location: { protocol: 'http:', host: '127.0.0.1:4123' },
  }

  try {
    // 1. Gemini Live on Desktop connects cleanly over same-origin Host WS relay and executes stop_current_work (using botId even across part rollovers)!
    const aborted = []
    const gemSession = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'part-2',
      botId: 'bot-1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async (body) => {
          assert.equal(body.transport, 'ws')
          return {
            provider: 'gemini',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 'tkt-gem-1',
            model: 'gemini-2.5-flash-native-audio-preview-12-2025',
            instructions: 'Be brief',
          }
        },
        stopChat: async (bid) => { aborted.push(bid) },
      },
      getRunning: () => true,
      getWorkStatus: () => ({ running: true, pendingApprovals: 0, pendingQuestions: 1, summary: 'Waiting for user answer on screen' }),
    })

    await gemSession.start()
    assert.equal(wsInstances.length, 1)
    assert.equal(wsInstances[0].url, `ws://127.0.0.1:4123${LIVE_REALTIME_WS_ROUTE}?ticket=tkt-gem-1`)
    assert.ok(wsInstances[0].sent[0].setup, 'Gemini setup frame sent on open')

    // Gemini invokes stop_current_work tool call -> calls actions.stopChat('bot-1') and returns toolResponse.
    wsInstances[0].onmessage({
      data: JSON.stringify({
        toolCall: {
          functionCalls: [{ id: 'fc_1', name: 'stop_current_work', args: {} }],
        },
      }),
    })
    await tick()
    assert.deepEqual(aborted, ['bot-1'])
    const toolReply = wsInstances[0].sent.find(m => m.toolResponse)
    assert.equal(toolReply.toolResponse.functionResponses[0].response.ok, true)
    gemSession.stop()

    // 2. OpenAI Realtime with transport:'auto' falls back from failing WebRTC to Host WS relay seamlessly.
    globalThis.RTCPeerConnection = class FailingRtc {
      addTrack() {}
      createDataChannel() { return { close() {} } }
      async createOffer() { throw new Error('ICE failed') }
      close() {}
    }
    const oaiCalls = []
    const oaiSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      hasWsRelay: () => true,
      getTransport: () => 'auto',
      actions: {
        createRealtimeSession: async (body) => {
          oaiCalls.push(body)
          return {
            provider: 'openai',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 'tkt-oai-ws',
            model: 'gpt-realtime',
            instructions: 'Be concise',
          }
        },
      },
    })
    await oaiSession.start()
    assert.equal(wsInstances.length, 2)
    assert.equal(wsInstances[1].url, `ws://127.0.0.1:4123${LIVE_REALTIME_WS_ROUTE}?ticket=tkt-oai-ws`)
    assert.equal(oaiCalls.at(-1).transport, 'ws')
    assert.equal(wsInstances[1].sent[0].type, 'session.update')
    oaiSession.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp === undefined) delete globalThis.dsBotApp
    else globalThis.dsBotApp = prevDsBotApp
  }
})

test('playSystemChunk runs keepalive + watchdog + rate + voiceURI, resamplePcm converts 48k->24k, and worklet route serves JS', async () => {
  // 1. resamplePcm 48kHz -> 24kHz halves length cleanly.
  const src48 = new Float32Array(480)
  for (let i = 0; i < src48.length; i += 1) src48[i] = Math.sin(i / 8) * 0.4
  const dst24 = resamplePcm(src48, 48000, 24000)
  assert.equal(dst24.length, 240)

  // 2. Static AudioWorklet route returns valid JS with no-cache.
  const workletRoute = createLivePcmWorkletRoute()
  assert.equal(workletRoute.path, LIVE_PCM_WORKLET_ROUTE)
  const resp = await workletRoute.fetch()
  assert.equal(resp.status, 200)
  assert.match(resp.headers.get('content-type'), /javascript/)
  assert.equal(resp.headers.get('cache-control'), 'no-cache')
  const jsBody = await resp.text()
  assert.match(jsBody, /registerProcessor\('ds-bot-live-pcm'/)

  // 3. playSystemChunk applies rate, language-matched voiceURI, keepalive pause/resume, and watchdog recovery.
  const prevWin = globalThis.window
  const prevUtt = globalThis.SpeechSynthesisUtterance
  const voices = [
    { voiceURI: 'en-samantha', name: 'Samantha', lang: 'en-US' },
    { voiceURI: 'zh-tingting', name: 'Tingting', lang: 'zh-CN' },
  ]
  let pauses = 0
  let resumes = 0
  let cancels = 0
  let lastUtt = null
  globalThis.SpeechSynthesisUtterance = class FakeUtt {
    constructor(text) { this.text = text; this.lang = ''; this.rate = 1; this.voice = null }
  }
  globalThis.window = {
    speechSynthesis: {
      speaking: true,
      paused: false,
      getVoices: () => voices,
      pause: () => { pauses += 1 },
      resume: () => { resumes += 1 },
      cancel: () => { cancels += 1 },
      speak: (u) => { lastUtt = u },
    },
  }
  try {
    const outcome = await playSystemChunk('Hello world, testing watchdog.', {
      rate: 1.3,
      voiceURI: 'en-samantha',
      keepaliveMs: 15,
      watchdogMs: 55,
    })
    assert.equal(outcome, 'done')
    assert.equal(lastUtt.rate, 1.3)
    assert.equal(lastUtt.voice?.voiceURI, 'en-samantha')
    assert.ok(pauses >= 1 && resumes >= 1, 'Chromium 15s keepalive pause/resume fired')
    assert.equal(cancels, 1, 'watchdog cleanly recovered stalled utterance')

    // Mismatched language voiceURI must NOT be forced on Chinese text.
    const zhDone = playSystemChunk('你好世界。', {
      rate: 1.1,
      voiceURI: 'en-samantha',
      keepaliveMs: 0,
      watchdogMs: 500,
    })
    await tick()
    assert.equal(lastUtt.voice, null)
    lastUtt.onend()
    assert.equal(await zhDone, 'done')

    // replyTts resolves unified prefs.voice cleanly.
    assert.deepEqual(replyTts({ voice: { ttsEngine: 'openai', ttsVoice: 'nova', ttsRate: 1.4 } }), {
      engine: 'openai',
      voice: 'nova',
      rate: 1.4,
    })
  } finally {
    globalThis.window = prevWin
    if (prevUtt === undefined) delete globalThis.SpeechSynthesisUtterance
    else globalThis.SpeechSynthesisUtterance = prevUtt
  }
})

test('R1 regressions: OpenAI WebRTC->WS auto-fallback survives ICE failure/late peer closed and flushes trailing PTT PCM', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevAudio = globalThis.Audio
  const wsInstances = []
  let scriptProcessor = null
  const createdPeers = []

  class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => {
        this.readyState = 1
        this.onopen?.()
      })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }

  class FakeAudioContext {
    constructor() { this.sampleRate = 24000; this.state = 'running' }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      scriptProcessor = { onaudioprocess: null, connect() {}, disconnect() {} }
      return scriptProcessor
    }
    close() { return Promise.resolve() }
  }

  const fakeTrack = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }) } },
  })
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
  globalThis.AudioContext = FakeAudioContext
  globalThis.WebSocket = FakeWs
  globalThis.Audio = class FakeAudio { pause() {}; play() { return Promise.resolve() } }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. Peer transitions to 'failed' BEFORE channel.onopen; fallback WS session must open
    // in 'listening' (NOT muted) with zero spurious disconnect notes, and a late 'closed'
    // event from the discarded peer must NOT tear down the live WS fallback.
    globalThis.RTCPeerConnection = class IceFailPeer {
      constructor() { this.connectionState = 'connecting'; createdPeers.push(this) }
      addTrack() {}
      createDataChannel() {
        return { readyState: 'connecting', close() {} }
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
      async setLocalDescription() {}
      async setRemoteDescription() {
        queueMicrotask(() => {
          this.connectionState = 'failed'
          this.onconnectionstatechange?.()
        })
      }
      close() {}
    }

    const phases = []
    const notes = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      hasWsRelay: () => true,
      getTransport: () => 'auto',
      getInputMode: () => 'ptt',
      connectTimeoutMs: 500,
      onState: p => phases.push(p),
      onNote: n => notes.push(n),
      actions: {
        createRealtimeSession: async (body) => {
          if (body.transport === 'ws') {
            return {
              provider: 'openai',
              transport: 'ws',
              protocol: 'ga',
              relayPath: LIVE_REALTIME_WS_ROUTE,
              ticket: 'tkt-fallback',
              model: 'gpt-realtime',
              instructions: 'Be concise',
            }
          }
          return { provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }
        },
      },
    })
    await session.start()
    assert.equal(phases.at(-1), 'listening', `expected WS fallback in listening, got ${phases.join(' -> ')}`)
    assert.deepEqual(notes, [], 'WebRTC auto-fallback must not emit spurious disconnect note')
    assert.equal(wsInstances.length, 1)

    // Simulate late async 'closed' firing on the discarded RTCPeerConnection.
    createdPeers[0].connectionState = 'closed'
    createdPeers[0].onconnectionstatechange?.()
    assert.equal(wsInstances[0].readyState, 1, 'late peer closed must not destroy WS fallback')
    assert.equal(phases.at(-1), 'listening')

    // 2. Push-to-Talk flushes trailing <60ms PCM samples before muting & committing.
    session.beginPushToTalk()
    assert.equal(fakeTrack.enabled, true)
    const shortSamples = new Float32Array(240).fill(0.25) // 10ms (< 60ms chunk threshold)
    scriptProcessor.onaudioprocess({ inputBuffer: { getChannelData: () => shortSamples } })
    assert.equal(wsInstances[0].sent.filter(m => m.type === 'input_audio_buffer.append').length, 0)
    session.endPushToTalk()
    assert.equal(fakeTrack.enabled, false, 'PTT release must mute capture track')
    const appendIdx = wsInstances[0].sent.findIndex(m => m.type === 'input_audio_buffer.append')
    const commitIdx = wsInstances[0].sent.findIndex(m => m.type === 'input_audio_buffer.commit')
    assert.ok(appendIdx >= 0 && commitIdx > appendIdx, 'trailing PCM must flush before input_audio_buffer.commit')
    session.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R1 regressions: Cascade PTT keeps mic muted when idle, drives browser SpeechRecognition on hold, and honors asrEngine=local strictly', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const fakeTrack = { enabled: true, stop() {} }
  let scriptProcessor = null
  const transcribeReqs = []

  class FakeAudioContext {
    constructor() { this.sampleRate = 16000; this.state = 'running' }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      scriptProcessor = { onaudioprocess: null, connect() {}, disconnect() {} }
      return scriptProcessor
    }
    close() { return Promise.resolve() }
  }

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }) } },
  })
  globalThis.AudioContext = FakeAudioContext
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. Cascade PTT + explicit asrEngine='local' when catalog defaults to deepseek-asr:
    //    mic must stay muted at start, stay muted after unmute(), never leak pre-PTT audio,
    //    mute again on release, and NEVER route to deepseek-asr.
    globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
    const sent = []
    const speech = {
      catalog: async () => ({
        ok: true,
        value: {
          maxDurationSeconds: 60,
          maxAudioBytes: 4 * 1024 * 1024,
          selection: { mode: 'explicit', providerId: 'deepseek-asr', language: 'auto' },
          providers: [
            { id: 'deepseek-asr' },
            { id: 'sensevoice-local', preparation: { phase: 'ready' } },
          ],
        },
      }),
      transcribe: async (req) => {
        transcribeReqs.push(req)
        return { ok: true, value: { text: 'hello local ptt' } }
      },
    }
    const pttSession = createCascadeLiveSession({
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      getPrefs: () => ({ voice: { asrEngine: 'local' }, deepseekServices: { asr: true } }),
      actions: {
        speech: () => speech,
        send: async (_sid, text) => { sent.push(text) },
      },
    })
    await pttSession.start()
    assert.equal(fakeTrack.enabled, false, 'Cascade PTT must mute microphone immediately on start')
    pttSession.unmute()
    assert.equal(fakeTrack.enabled, false, 'Cascade PTT unmute() must keep mic muted until Talk is held')

    pttSession.beginPushToTalk()
    assert.equal(fakeTrack.enabled, true, 'Cascade PTT beginPushToTalk() must enable mic')
    scriptProcessor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array(1600).fill(0.3) } })
    pttSession.endPushToTalk()
    assert.equal(fakeTrack.enabled, false, 'Cascade PTT endPushToTalk() must re-mute mic immediately')
    await tick()
    await tick()
    assert.equal(transcribeReqs.length, 1)
    assert.equal(transcribeReqs[0].providerId, 'sensevoice-local', 'asrEngine=local must never send audio to deepseek-asr')
    assert.deepEqual(sent, ['hello local ptt'])
    pttSession.stop()

    // 2. Browser SpeechRecognition fallback under PTT must not auto-start continuous capture.
    const recEvents = []
    class FakeSpeechRec {
      constructor() { this.continuous = false }
      start() { recEvents.push('start') }
      stop() { recEvents.push('stop'); this.onend?.() }
      abort() { recEvents.push('abort') }
    }
    globalThis.window = { SpeechRecognition: FakeSpeechRec }
    const browserPtt = createCascadeLiveSession({
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      actions: { send: async () => {} },
    })
    await browserPtt.start()
    assert.deepEqual(recEvents, [], 'Browser SpeechRecognition fallback must stay idle in PTT until Talk is held')
    browserPtt.beginPushToTalk()
    assert.deepEqual(recEvents, ['start'])
    browserPtt.endPushToTalk()
    assert.deepEqual(recEvents, ['start', 'stop'])
    browserPtt.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R1 regressions: Host WS relay reserves concurrency slots atomically before async loadWs', async () => {
  const rt = {
    ctx: {
      get: () => undefined,
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
    },
  }
  let releaseLoadWs
  const loadWsGate = new Promise((resolve) => { releaseLoadWs = resolve })
  const relay = createLiveRealtimeWsRelay(rt, {
    loadWsImpl: async () => {
      await loadWsGate
      return class DummyUpstream {
        constructor() { this.readyState = 1 }
        on() {}
        send() {}
        close() {}
        terminate() {}
      }
    },
  })
  const makeFakeSocket = () => {
    const writes = []
    return {
      writes,
      destroyed: false,
      write(chunk) { writes.push(String(chunk)) },
      destroy() { this.destroyed = true },
    }
  }
  const pending = []
  for (let i = 0; i < 4; i += 1) {
    const { ticket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: `sk-${i}` })
    const sock = makeFakeSocket()
    pending.push(relay.handleUpgrade({
      url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(ticket)}`,
      headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
    }, sock, Buffer.alloc(0)))
  }
  // 5th concurrent upgrade while the first 4 are still awaiting loadWsImpl() must hit 429 immediately.
  const { ticket: fifthTicket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-5' })
  const fifthSock = makeFakeSocket()
  await relay.handleUpgrade({
    url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(fifthTicket)}`,
    headers: { host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
  }, fifthSock, Buffer.alloc(0))
  assert.match(fifthSock.writes.join(''), /HTTP\/1\.1 429 Too Many Requests/)
  relay.dispose()
  releaseLoadWs()
  await Promise.allSettled(pending)
})

test('R2 regressions: Host WS relay releases slots on aborted upgrades/upstream failures, voice-config clears DeepSeek TTS, and post-resolve route change fails closed', async () => {
  const { createServer } = await import('node:http')
  const { EventEmitter } = await import('node:events')
  const { WebSocket } = await import('ws')

  // 1. Aborted WS upgrades (missing Sec-WebSocket-Key) and failing upstream dials must NOT leak RELAY_MAX_ACTIVE slots.
  let failUpstream = false
  class ControllableUpstreamWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = 0
      queueMicrotask(() => {
        if (failUpstream) {
          this.readyState = 3
          this.emit('error', new Error('upstream refused'))
          this.emit('close', 1006, Buffer.from(''))
        } else {
          this.readyState = 1
          this.emit('open')
        }
      })
    }
    send() {}
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', code, Buffer.from(''))
    }
    terminate() { this.close(1006) }
  }

  let routeSwitchedToGateway = false
  const rt = {
    state: {
      prefs: {
        voice: { ttsEngine: 'deepseek', ttsVoice: 'stella' },
        deepseekServices: { tts: 'deepseek', voice: 'stella' },
      },
    },
    save: async () => {},
    load: async () => {},
    botOf: () => ({ id: 'b1', name: 'Coder' }),
    selfOf: id => id,
    ctx: {
      llm: { listConfigurableProviders: () => [{ provider: 'openai', settingsNs: 'llm', settingsPath: ['openai'] }] },
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { registerUpgrade: () => () => {} },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => ({ configured: k === 'OPENAI_API_KEY', source: 'file' }),
            resolve: async (k) => {
              if (k !== 'OPENAI_API_KEY') return undefined
              if (routeSwitchedToGateway) {
                // Simulate concurrent route switch while awaiting resolve().
                return { value: 'sk-gateway-race', source: 'env' }
              }
              return { value: 'sk-official', source: 'file' }
            },
          }
        }
        if (name === 'settings') {
          return {
            describe: () => [{
              ns: 'llm',
              value: {
                openai: {
                  baseURL: routeSwitchedToGateway ? 'https://gateway.corp.example/v1' : 'https://api.openai.com/v1',
                },
              },
            }],
          }
        }
        return undefined
      },
    },
  }

  const relay = createLiveRealtimeWsRelay(rt, { loadWsImpl: async () => ControllableUpstreamWs })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    // 5 malformed upgrades (missing Sec-WebSocket-Key so ws aborts handshake without invoking callback)
    // must NOT exhaust the 4-slot RELAY_MAX_ACTIVE pool.
    for (let i = 0; i < 5; i += 1) {
      const { ticket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
      const sock = new EventEmitter()
      sock.writes = []
      sock.destroyed = false
      sock.write = chunk => sock.writes.push(String(chunk))
      sock.end = () => { sock.destroyed = true; sock.emit('close') }
      sock.destroy = () => { sock.destroyed = true; sock.emit('close') }
      await relay.handleUpgrade({
        method: 'GET',
        url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(ticket)}`,
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
          upgrade: 'websocket',
          connection: 'Upgrade',
          // Intentionally omit Sec-WebSocket-Key so ws.handleUpgrade aborts without callback.
        },
      }, sock, Buffer.alloc(0))
    }

    // Failing upstream dial returns HTTP 502 cleanly (does NOT prematurely 101-upgrade client) and releases slot.
    failUpstream = true
    const { ticket: failTicket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
    const failStatus = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(failTicket)}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(failStatus, 502, 'upstream handshake failure must surface as HTTP 502 before client 101')

    // 6th valid upgrade MUST succeed (proving 0 leaked slots).
    failUpstream = false
    const { ticket: okTicket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
    const okWs = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(okTicket)}`, {
      headers: { Origin: `http://127.0.0.1:${port}` },
    })
    await new Promise((resolve, reject) => { okWs.once('open', resolve); okWs.once('error', reject) })
    okWs.close()
    await tick()
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }

  // 2. voice-config { ttsEngine: null } resets legacy deepseekServices.tts back to 'system'.
  const routes = liveVoiceRoutes(rt, { relay: { available: () => false, register: () => false } })
  const cleared = await routes['voice-config'].handler({ body: { ttsEngine: null } })
  assert.equal(cleared.prefs.ttsEngine, 'system')
  assert.equal(rt.state.prefs.deepseekServices?.tts, 'system')

  // 3. live-realtime-session refuses WS ticket if relay.register() returns false.
  const unmountedRoutes = liveVoiceRoutes(rt, { relay: { available: () => true, register: () => false, mintTicket: () => { throw new Error('must not mint') } } })
  await assert.rejects(
    unmountedRoutes['live-realtime-session'].handler({ body: { provider: 'openai', transport: 'ws', sessionId: 'b1' } }),
    err => err?.code === 'bot/unavailable',
  )

  // 4. Post-resolve route switch to a custom gateway fails closed during resolveCredential().
  let resolveCount = 0
  const raceRt = {
    ...rt,
    ctx: {
      ...rt.ctx,
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async () => ({ configured: true, source: 'file' }),
            resolve: async () => {
              resolveCount += 1
              routeSwitchedToGateway = true
              return { value: 'sk-race', source: 'file' }
            },
          }
        }
        return rt.ctx.get(name)
      },
    },
  }
  routeSwitchedToGateway = false
  const raceRoutes = liveVoiceRoutes(raceRt, { fetchImpl: async () => { throw new Error('must not fetch') } })
  await assert.rejects(
    raceRoutes['live-realtime-session'].handler({ body: { provider: 'openai', sessionId: 'b1' } }),
    err => err?.code === 'bot/unavailable',
  )
  assert.equal(resolveCount, 1)
})

test('R2 regressions: OpenAI Realtime WS cancel frames & post-done interrupt, GA WebRTC PCM format omission, and Gemini setup timeout', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const wsInstances = []
  let startedSources = 0
  let dcSent = []

  const fakeTrack = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { mediaDevices: { getUserMedia: async () => ({ getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }) } },
  })
  globalThis.Audio = class FakeOutAudio { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 1. OpenAI WS: idle PTT press & mute must NOT send response.cancel or WebRTC-only output_audio_buffer.clear;
    //    interrupting after response.done must NOT silence a subsequent tool-triggered response!
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-ws',
          model: 'gpt-realtime',
          instructions: 'Hi',
        }),
        send: async () => {},
      },
    })
    await session.start()
    const ws = wsInstances[0]
    assert.deepEqual(ws.sent[0].session.audio.input.format, { type: 'audio/pcm', rate: 24000 })

    // Idle PTT press -> no response.cancel, no output_audio_buffer.clear!
    assert.equal(session.beginPushToTalk(), true)
    assert.equal(ws.sent.some(m => m.type === 'response.cancel' || m.type === 'output_audio_buffer.clear'), false)
    session.endPushToTalk()

    // Active response -> response.created -> audio delta -> response.done -> interrupt local audio ->
    // subsequent tool call response MUST still play audio!
    const pcm = Buffer.from(new Int16Array([900, -900, 900, -900]).buffer).toString('base64')
    ws.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    ws.onmessage({ data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm }) })
    await tick()
    assert.equal(startedSources, 1)
    ws.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    session.interrupt()
    assert.equal(ws.sent.some(m => m.type === 'output_audio_buffer.clear'), false, 'WS must never send WebRTC-only output_audio_buffer.clear')

    ws.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'c1', name: 'read_work_status', arguments: '{}' }) })
    await tick()
    ws.onmessage({ data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm }) })
    await tick()
    assert.equal(startedSources, 2, 'follow-up tool response audio must NOT stay silenced after post-done interrupt')

    // Muted session beginPushToTalk() returns false.
    session.mute()
    assert.equal(session.beginPushToTalk(), false)
    session.stop()

    // 2. OpenAI GA WebRTC omits raw audio/pcm format fields from session.update.
    globalThis.RTCPeerConnection = class GaRtcPeer {
      addTrack() {}
      createDataChannel() {
        this._dc = {
          readyState: 'open',
          send: payload => dcSent.push(JSON.parse(payload)),
          close() {},
        }
        return this._dc
      }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
      async setLocalDescription() {}
      async setRemoteDescription() {
        queueMicrotask(() => this._dc?.onopen?.())
      }
      close() {}
    }
    const rtcSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'webrtc',
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'webrtc',
          protocol: 'ga',
          answerSdp: 'v=0\r\n',
          voice: 'coral',
          instructions: 'Hi',
        }),
      },
    })
    await rtcSession.start()
    await tick()
    assert.equal(dcSent[0]?.type, 'session.update')
    assert.equal(dcSent[0]?.session?.audio?.input?.format, undefined, 'GA WebRTC must omit raw audio.input.format')
    assert.equal(dcSent[0]?.session?.audio?.output?.format, undefined, 'GA WebRTC must omit raw audio.output.format')
    assert.equal(dcSent[0]?.session?.audio?.output?.voice, 'coral')
    rtcSession.stop()

    // 3. Gemini Live setup timeout recovers out of 'connecting' to 'muted' with a clear note.
    const gemPhases = []
    const gemNotes = []
    const gemStuck = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      connectTimeoutMs: 40,
      onState: p => gemPhases.push(p),
      onNote: n => gemNotes.push(n),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-stuck',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gemStuck.start()
    await new Promise(resolve => setTimeout(resolve, 75))
    assert.equal(gemPhases.at(-1), 'muted', 'stalled Gemini setup must recover out of connecting')
    assert.ok(gemNotes.some(n => /timed out/i.test(n)))
    gemStuck.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R2 regressions: Cascade OpenAI ASR precheck, continuous browser PTT accumulation, Auto ASR unready fallback, and non-English Latin voices', async () => {
  const prevWin = globalThis.window
  const prevUtt = globalThis.SpeechSynthesisUtterance
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // 1. Cascade OpenAI ASR prechecks voiceStatus and refuses with explicit host reason before opening mic.
    let getUserMediaCalls = 0
    Object.defineProperty(globalThis, 'navigator', {
      configurable: true,
      value: { mediaDevices: { getUserMedia: async () => { getUserMediaCalls += 1; throw new Error('should not open mic') } } },
    })
    const oaiNotes = []
    const oaiPhases = []
    const oaiCascade = createCascadeLiveSession({
      sessionId: 'b1',
      getPrefs: () => ({ voice: { asrEngine: 'openai' } }),
      onState: p => oaiPhases.push(p),
      onNote: n => oaiNotes.push(n),
      actions: {
        voiceStatus: async () => ({ asr: { openai: { configured: false, reason: 'API key (OPENAI_API_KEY) is not configured' } } }),
        transcribeVoice: async () => ({ text: '' }),
      },
    })
    await oaiCascade.start()
    assert.equal(getUserMediaCalls, 0, 'unconfigured OpenAI ASR must not acquire microphone')
    assert.equal(oaiPhases.at(-1), 'muted')
    assert.match(oaiNotes[0], /OPENAI_API_KEY/)
    oaiCascade.stop()

    // 2. Browser SpeechRecognition fallback in PTT accumulates multiple final segments across mid-hold pause and submits once on release.
    let activeRec = null
    const submitted = []
    let startCount = 0
    class ContinuousFakeRec {
      constructor() { this.continuous = false; activeRec = this }
      start() { startCount += 1 }
      stop() { this.onend?.() }
      abort() {}
    }
    globalThis.window = { SpeechRecognition: ContinuousFakeRec }
    const browserPtt = createCascadeLiveSession({
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      actions: { send: async (_sid, text) => { submitted.push(text) } },
    })
    await browserPtt.start()
    assert.equal(browserPtt.beginPushToTalk(), true)
    assert.equal(activeRec.continuous, true)
    activeRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Draft an email' } }] })
    assert.deepEqual(submitted, [], 'must not submit early while Talk is still held')
    // Simulate mid-hold recognition timeout -> must restart automatically while still held.
    activeRec.onend()
    assert.equal(startCount, 2, 'must keep capturing if browser ends recognition mid-hold')
    activeRec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'but do not send it' } }] })
    browserPtt.endPushToTalk()
    await tick()
    assert.deepEqual(submitted, ['Draft an email but do not send it'])
    browserPtt.stop()

    // 3. Explicit Auto ASR falls back from an unready pinned local provider to a ready allowed recognizer.
    const autoCatalog = {
      maxAudioBytes: 4 * 1024 * 1024,
      selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'auto' },
      providers: [
        { id: 'sensevoice-local', preparation: { phase: 'unprepared' } },
        { id: 'deepseek-asr' },
      ],
    }
    assert.equal(selectedSpeechProvider(autoCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id, 'deepseek-asr')
    const sentReqs = []
    await transcribeWave(
      { transcribe: async (req) => { sentReqs.push(req); return { ok: true, value: { text: 'bonjour' } } } },
      autoCatalog,
      new Uint8Array([1, 2, 3]),
      undefined,
      { allowDeepseekAsr: true, preferredEngine: 'auto' },
    )
    assert.equal(sentReqs[0].providerId, 'deepseek-asr')

    // 4. playSystemChunk allows non-English Latin voices (fr-FR, de-DE) on Latin replies while still blocking CJK mismatches.
    let lastUtt = null
    globalThis.SpeechSynthesisUtterance = class FakeUtt { constructor(text) { this.text = text; this.lang = ''; this.voice = null } }
    globalThis.window = {
      speechSynthesis: {
        getVoices: () => [
          { voiceURI: 'fr-amelie', name: 'Amelie', lang: 'fr-FR' },
          { voiceURI: 'zh-tingting', name: 'Tingting', lang: 'zh-CN' },
        ],
        speak(u) { lastUtt = u; queueMicrotask(() => u.onend?.()) },
        cancel() {},
      },
    }
    await playSystemChunk('Bonjour, comment allez-vous ?', { voiceURI: 'fr-amelie', keepaliveMs: 0, watchdogMs: 500 })
    assert.equal(lastUtt.voice?.voiceURI, 'fr-amelie', 'fr-FR voice must be used on French replies')
    assert.equal(lastUtt.lang, 'fr-FR')

    await playSystemChunk('Hello world', { voiceURI: 'zh-tingting', keepaliveMs: 0, watchdogMs: 500 })
    assert.equal(lastUtt.voice, null, 'zh-CN voice must still be rejected on English replies')
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    if (prevUtt === undefined) delete globalThis.SpeechSynthesisUtterance
    else globalThis.SpeechSynthesisUtterance = prevUtt
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R3 regressions: WS relay keeps persistent error/close listeners across post-open & aborted dials, OpenAI PTT error & work-queue deferral, mic-before-ticket, Gemini spaces, and phase-continuous resampling', async () => {
  const { createServer } = await import('node:http')
  const { EventEmitter } = await import('node:events')
  const { WebSocket } = await import('ws')

  // 1. Host WS relay: (a) terminating a connecting upstream on client abort emits async 'error'
  //    without crashing the host; (b) upstream error/close firing synchronously right after 'open'
  //    rejects client upgrade with HTTP 502 instead of upgrading onto a dead upstream.
  let upstreamBehavior = 'abort-async-error'
  let lastUpstream = null
  class EdgeCaseUpstreamWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = 0
      lastUpstream = this
      if (upstreamBehavior === 'post-open-crash') {
        queueMicrotask(() => {
          this.readyState = 1
          this.emit('open')
          // Immediately error & close in the same turn before handleUpgrade microtask resumes.
          this.readyState = 3
          this.emit('error', new Error('coalesced close frame protocol error'))
          this.emit('close', 1002, Buffer.from('protocol error'))
        })
      }
    }
    send() {}
    close(code = 1000) {
      if (this.readyState === 3) return
      this.readyState = 3
      this.emit('close', code, Buffer.from(''))
    }
    terminate() {
      if (this.readyState === 3) return
      this.readyState = 3
      // Mimic ws emitting async handshake-abort error on next tick after terminate().
      queueMicrotask(() => {
        this.emit('error', new Error('WebSocket was closed before the connection was established'))
        this.emit('close', 1006, Buffer.from(''))
      })
    }
  }

  const rt = {
    ctx: {
      connection: { admit: () => ({ peer: { principal: { kind: 'owner' } } }) },
      webServer: { registerUpgrade: () => () => {} },
      get: () => undefined,
    },
  }
  const relay = createLiveRealtimeWsRelay(rt, { loadWsImpl: async () => EdgeCaseUpstreamWs })
  const server = createServer()
  server.on('upgrade', (req, socket, head) => { void relay.handleUpgrade(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port

  try {
    // (a) Browser aborts while upstream dial is pending -> async error from terminate() is caught safely.
    upstreamBehavior = 'abort-async-error'
    const { ticket: t1 } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-1' })
    const fakeSock = new EventEmitter()
    fakeSock.destroyed = false
    fakeSock.write = () => {}
    fakeSock.destroy = () => { fakeSock.destroyed = true; fakeSock.emit('close') }
    const p1 = relay.handleUpgrade({
      url: `${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(t1)}`,
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}` },
    }, fakeSock, Buffer.alloc(0))
    await tick()
    assert.ok(lastUpstream, 'upstream dial started')
    fakeSock.destroy()
    await p1
    await tick()

    // (b) Upstream fires error+close immediately after 'open' -> client gets HTTP 502 cleanly (no crash, no zombie 101).
    upstreamBehavior = 'post-open-crash'
    const { ticket: t2 } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-2' })
    const status502 = await new Promise((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${encodeURIComponent(t2)}`, {
        headers: { Origin: `http://127.0.0.1:${port}` },
      })
      ws.on('unexpected-response', (_req, res) => resolve(res.statusCode))
      ws.on('error', () => {})
    })
    assert.equal(status502, 502)
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }

  // 2. OpenAI Realtime: getUserMedia happens BEFORE ticket minting; PTT error exits 'thinking';
  //    queued work announcement waits until user's PTT turn completes; Gemini preserves spaces.
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const order = []
  const wsInstances = []
  const fakeTrack = { enabled: true, stop() {} }
  let lastProcessor = null
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          order.push('getUserMedia')
          return { getTracks: () => [fakeTrack], getAudioTracks: () => [fakeTrack] }
        },
      },
    },
  })
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      lastProcessor = { connect() {}, disconnect() {}, onaudioprocess: null }
      return lastProcessor
    }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      onState: p => phases.push(p),
      actions: {
        createRealtimeSession: async () => {
          order.push('createRealtimeSession')
          return {
            provider: 'openai',
            transport: 'ws',
            protocol: 'ga',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 'tkt-order',
            model: 'gpt-realtime',
            instructions: 'Hi',
          }
        },
      },
    })
    await session.start()
    assert.deepEqual(order, ['getUserMedia', 'createRealtimeSession'], 'mic must be acquired before minting 30s WS relay ticket')

    const ws = wsInstances[0]
    const emitPcm = () => {
      const sample = new Float32Array(240).fill(0.25) // 10ms @ 24kHz
      lastProcessor?.onaudioprocess?.({ inputBuffer: { getChannelData: () => sample } })
    }
    // 0-byte PTT tap skips input_audio_buffer.commit and response.create cleanly.
    const sentBeforeEmpty = ws.sent.length
    session.beginPushToTalk()
    session.endPushToTalk()
    assert.equal(ws.sent.slice(sentBeforeEmpty).some(m => m.type === 'input_audio_buffer.commit' || m.type === 'response.create'), false)
    assert.equal(phases.at(-1), 'listening')

    // Short PTT tap error (server-rejected tiny audio buffer) must exit stuck 'thinking' phase back to 'listening'.
    session.beginPushToTalk()
    emitPcm()
    session.endPushToTalk()
    assert.equal(phases.at(-1), 'thinking')
    ws.onmessage({ data: JSON.stringify({ type: 'error', error: { code: 'input_audio_buffer_commit_empty', message: 'Buffer too small' } }) })
    await tick()
    assert.equal(phases.at(-1), 'listening', 'OpenAI error must recover out of thinking')

    // Queued work announcement must NOT interrupt an active PTT hold or pending PTT turn.
    ws.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    session.notifyWorkEvent('Build succeeded')
    session.beginPushToTalk()
    const sentBeforeCancel = ws.sent.length
    ws.onmessage({ data: JSON.stringify({ type: 'response.cancelled' }) })
    await tick()
    assert.equal(
      ws.sent.slice(sentBeforeCancel).some(m => m.type === 'conversation.item.create'),
      false,
      'work announcement must not drain while user holds PTT',
    )
    emitPcm()
    session.endPushToTalk()
    // User's PTT response starts and finishes -> NOW queued work announcement drains cleanly.
    ws.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    ws.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    assert.ok(
      ws.sent.some(m => m.type === 'conversation.item.create' && m.item?.content?.[0]?.text?.includes('Build succeeded')),
      'queued work announcement drains after user PTT response completes',
    )
    session.stop()

    // Gemini Live captions preserve inter-word spaces across incremental chunks.
    const captions = []
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      onCaption: c => captions.push(c),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-gem-spaces',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gem.start()
    const gws = wsInstances[1]
    gws.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    gws.onmessage({ data: JSON.stringify({ serverContent: { outputTranscription: { text: 'Hello ' } } }) })
    gws.onmessage({ data: JSON.stringify({ serverContent: { outputTranscription: { text: 'world' } } }) })
    await tick()
    assert.equal(captions.at(-1)?.text, 'Hello world')
    gem.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 3. Stateful createPcmResampler preserves exact rate without drift across 128-sample AudioWorklet quanta.
  const resampler = createPcmResampler(16000)
  let totalOut = 0
  for (let q = 0; q < 375; q += 1) {
    const block = new Float32Array(128)
    for (let i = 0; i < 128; i += 1) block[i] = Math.sin(((q * 128 + i) / 48000) * 2 * Math.PI * 440)
    totalOut += resampler.push(block, 48000).length
  }
  assert.ok(Math.abs(totalOut - 16000) <= 2, `expected ~16000 resampled samples without drift, got ${totalOut}`)

  // 4. Explicit Auto ASR prefers ready local recognizer without mutating host speech selection.
  const bothReadyCatalog = {
    selection: { mode: 'explicit', providerId: 'deepseek-asr', language: 'auto' },
    providers: [
      { id: 'deepseek-asr' },
      { id: 'sensevoice-local', preparation: { phase: 'ready' } },
    ],
  }
  assert.equal(selectedSpeechProvider(bothReadyCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id, 'sensevoice-local')
})

test('R4 regressions: direct OpenAI WebRTC cleans up mic on pre-connect ICE failure/timeout, Gemini PTT sends activityEnd on mute/suspend and defers notifyWorkEvent, and relay mounted flag works without unregister return', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let stoppedTracks = 0
  let closedAudioCtx = 0
  const wsInstances = []

  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() { stoppedTracks += 1 } }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioEl { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { closedAudioCtx += 1; return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 1. Direct OpenAI WebRTC (`liveTransport='webrtc'`, no WS fallback): pre-connect ICE 'failed'
    //    must tear down transport, stop microphone tracks, emit 'muted' (NOT wedge in 'connecting'), and show note.
    let createdPeer = null
    globalThis.RTCPeerConnection = class DirectFailPeer {
      constructor() { this.connectionState = 'connecting'; createdPeer = this }
      addTrack() {}
      createDataChannel() { return { readyState: 'connecting', close() {} } }
      async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
      async setLocalDescription() {}
      async setRemoteDescription() {}
      close() {}
    }
    const phases = []
    const notes = []
    const directRtc = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'webrtc',
      hasWsRelay: () => false,
      connectTimeoutMs: 500,
      onState: p => phases.push(p),
      onNote: n => notes.push(n),
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }),
      },
    })
    await directRtc.start()
    assert.equal(phases.at(-1), 'connecting')
    createdPeer.connectionState = 'failed'
    createdPeer.onconnectionstatechange?.()
    assert.equal(phases.at(-1), 'muted', 'direct WebRTC pre-connect failure must exit connecting to muted')
    assert.ok(stoppedTracks >= 1, 'microphone track must be stopped on direct WebRTC pre-connect failure')
    assert.ok(closedAudioCtx >= 1, 'AudioContext must be closed on direct WebRTC pre-connect failure')
    assert.ok(notes.some(n => /failed/i.test(n)))
    directRtc.stop()

    // 2. Direct OpenAI WebRTC hanging handshake times out cleanly without leaking microphone.
    const timeoutTracksBefore = stoppedTracks
    const timeoutPhases = []
    const hangingRtc = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'webrtc',
      hasWsRelay: () => false,
      connectTimeoutMs: 35,
      onState: p => timeoutPhases.push(p),
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }),
      },
    })
    await hangingRtc.start()
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(timeoutPhases.at(-1), 'muted', 'hanging direct WebRTC must time out to muted')
    assert.ok(stoppedTracks > timeoutTracksBefore, 'microphone track must be stopped on WebRTC connect timeout')
    hangingRtc.stop()

    // 3. Gemini Live PTT: notifyWorkEvent defers while PTT is held, and mute() closes open activityStart with activityEnd.
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-gem-ptt',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gem.start()
    const gws = wsInstances[0]
    gws.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    assert.equal(gem.beginPushToTalk(), true)
    assert.ok(gws.sent.some(m => m.realtimeInput?.activityStart), 'activityStart sent on PTT press')
    const sentCountBeforeNotify = gws.sent.length
    gem.notifyWorkEvent('Tests passed')
    assert.equal(
      gws.sent.slice(sentCountBeforeNotify).some(m => m.clientContent),
      false,
      'Gemini notifyWorkEvent must defer while PTT is held',
    )
    gem.mute()
    assert.ok(gws.sent.some(m => m.realtimeInput?.activityEnd), 'mute() while holding Gemini PTT must send activityEnd')
    gem.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 4. Relay mounted state stays true even if host webServer.registerUpgrade returns undefined.
  let registered = 0
  const noDisposerRelay = createLiveRealtimeWsRelay({
    ctx: {
      webServer: { registerUpgrade: () => { registered += 1; return undefined } },
      get: () => undefined,
    },
  })
  assert.equal(noDisposerRelay.register(), true)
  assert.equal(noDisposerRelay.available(), true)
  assert.equal(registered, 1)
  noDisposerRelay.dispose()
  assert.equal(noDisposerRelay.available(), false)
})

test('R5 P2 polish: Auto ASR pill shows Ready with DeepSeek, system TTS clears stale cloud voice, WS close truncates UTF-8 <= 123B, deterministic OpenAI error skips WS retry, onSelectAsr checks host before save, and bare contenteditable blocks Space PTT', async () => {
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { VoiceSettingsForm, VoiceSettingsPage } from './src/client/voice-settings.js'",
        "export { isInteractiveOrEditableTarget } from './src/client/voice.js'",
      ].join('\n'),
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const hookSlots = []
  const effects = []
  let hookCursor = 0
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
      const slot = hookSlots[i]
      return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
    },
    useRef(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
      return hookSlots[i]
    },
    useMemo: make => make(),
    useEffect(fn, deps) {
      const i = hookCursor++
      const prev = hookSlots[i]
      const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => d !== prev.deps[idx])
      hookSlots[i] = { deps }
      if (changed) effects.push(fn)
    },
    useLayoutEffect(fn, deps) { return fakeReact.useEffect(fn, deps) },
  }
  const vmMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: vmMod,
    exports: vmMod.exports,
    Promise,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react'
      ? fakeReact
      : name === 'react-dom'
        ? { createPortal: node => node }
        : { MarkdownText: () => null }),
  })
  const {
    VoiceSettingsForm: VmVoiceSettingsForm,
    VoiceSettingsPage: VmVoiceSettingsPage,
    isInteractiveOrEditableTarget,
  } = vmMod.exports
  const collectText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(collectText).join(' ')
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return collectText(node.type(node.props ?? {}))
      return collectText(node.props?.children)
    }
    return ''
  }

  // 1. Auto ASR status pill reports Ready (not Model not downloaded) when DeepSeek ASR is ready
  //    even if local SenseVoice is still unprepared.
  const autoTree = VmVoiceSettingsForm({
    prefs: resolveVoicePrefs({ voice: { asrEngine: 'auto' } }),
    status: {
      asr: {
        local: { available: true, ready: false, phase: 'unprepared' },
        deepseek: { available: true, configured: true, enabled: true, ready: true },
        openai: { available: true, configured: false },
      },
      tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: true }, openai: { available: true, configured: false } },
      realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
    },
    catalog: {
      selection: { mode: 'auto', providerId: null },
      providers: [
        { id: 'sensevoice-local', preparation: { phase: 'unprepared' } },
        { id: 'deepseek-asr' },
      ],
    },
    micDevices: [],
    micDeviceId: '',
    micPerm: null,
    micTesting: false,
    micMeterRef: { current: null },
    micError: '',
    systemVoices: [],
    previewState: 'idle',
    preparingPct: null,
    busy: false,
    onPickMic: () => {},
    onToggleMicTest: () => {},
    onSave: () => {},
    onSelectAsr: () => {},
    onDownloadLocalAsr: () => {},
    onTogglePreview: () => {},
    Section: ({ title, children }) => fakeReact.createElement('section', null, fakeReact.createElement('h3', null, title), children),
    Row: ({ label, hint, children }) => fakeReact.createElement('div', null, fakeReact.createElement('span', null, label), hint, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: ({ value }) => fakeReact.createElement('select', { defaultValue: value }),
  })
  const autoText = collectText(autoTree)
  assert.ok(autoText.includes('Ready'), 'Auto ASR pill must report Ready when DeepSeek ASR is ready')
  assert.ok(!autoText.includes('Model not downloaded'), 'Auto ASR pill must not warn Model not downloaded when DeepSeek ASR is usable')
  assert.ok(!autoText.includes('Set up voice input'), 'Auto ASR should not show contradictory download CTA when already ready')

  // 2. Switching/resetting ttsEngine to system via voice-config clears stale cloud ttsVoice IDs.
  const rtState = { prefs: { voice: { ttsEngine: 'openai', ttsVoice: 'coral' } } }
  const routes = liveVoiceRoutes({
    ctx: { llm: { listConfigurableProviders: () => [] }, get: () => undefined },
    state: rtState,
    load: async () => {},
    save: async () => {},
  })
  await routes['voice-config'].handler({ body: { ttsEngine: 'system' } })
  assert.equal(rtState.prefs.voice?.ttsVoice, undefined, 'switching openai -> system must clear stale coral voice')
  rtState.prefs.voice = { ttsEngine: 'deepseek', ttsVoice: 'stella' }
  await routes['voice-config'].handler({ body: { ttsEngine: null } })
  assert.equal(rtState.prefs.voice?.ttsVoice, undefined, 'resetting deepseek -> null must clear stale stella voice')
  rtState.prefs.voice = { ttsEngine: 'system', ttsVoice: 'com.apple.voice.zh-CN.Tingting' }
  await routes['voice-config'].handler({ body: { ttsRate: 1.2 } })
  assert.equal(rtState.prefs.voice?.ttsVoice, 'com.apple.voice.zh-CN.Tingting', 'unrelated voice-config updates must preserve OS system voice URI')

  // 3. WS relay truncates CJK close reason to <= 123 UTF-8 bytes so RFC 6455 close preserves upstream code/reason.
  const http = await import('node:http')
  const { WebSocket } = await import('ws')
  const { EventEmitter } = await import('node:events')
  let mockUpstream = null
  class FakeUpstreamWs extends EventEmitter {
    constructor() {
      super()
      this.readyState = 1
      mockUpstream = this
      queueMicrotask(() => this.emit('open'))
    }
    send() {}
    close() { this.readyState = 3 }
    terminate() { this.readyState = 3 }
  }
  const server = http.createServer((_req, res) => { res.statusCode = 404; res.end() })
  let upgradeHandler = null
  const relay = createLiveRealtimeWsRelay({
    ctx: {
      webServer: {
        registerUpgrade({ handler }) {
          upgradeHandler = handler
          return () => { upgradeHandler = null }
        },
      },
      get: () => undefined,
    },
  }, { loadWsImpl: async () => FakeUpstreamWs })
  relay.register()
  server.on('upgrade', (req, socket, head) => { void upgradeHandler?.(req, socket, head) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  try {
    const { ticket } = relay.mintTicket({ provider: 'openai', model: 'gpt-realtime', secret: 'sk-test' })
    const client = new WebSocket(`ws://127.0.0.1:${port}${LIVE_REALTIME_WS_ROUTE}?ticket=${ticket}`, {
      origin: `http://127.0.0.1:${port}`,
    })
    await new Promise((resolve, reject) => { client.once('open', resolve); client.once('error', reject) })
    const closedInfo = new Promise((resolve) => {
      client.once('close', (code, reasonBuf) => resolve({ code, reason: Buffer.from(reasonBuf).toString('utf8') }))
    })
    const longCjkReason = '上游实时语音连接因为配额限制已关闭'.repeat(4) // 64 chars = 192 UTF-8 bytes > 123
    mockUpstream.emit('close', 4001, Buffer.from(longCjkReason, 'utf8'))
    const { code, reason } = await closedInfo
    assert.equal(code, 4001, 'CJK close reason must preserve upstream close code instead of 1006 terminate')
    assert.ok(Buffer.byteLength(reason, 'utf8') <= 123, 'close reason must fit within 123 UTF-8 bytes')
    assert.ok(longCjkReason.startsWith(reason) && reason.length >= 30, 'close reason must truncate cleanly on UTF-8 codepoint boundary')
  } finally {
    relay.dispose()
    await new Promise(resolve => server.close(resolve))
  }

  // 4. OpenAI auto mode does NOT retry Host WS relay after deterministic host signaling errors (missing key / 401).
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let gumCalls = 0
  let createCalls = 0
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          gumCalls += 1
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioEl2 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtx2 {
    constructor() { this.sampleRate = 16000; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakeRtcAuthFail {
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    close() {}
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
  try {
    const notes = []
    const authFailSession = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'auto',
      hasWsRelay: () => true,
      onNote: n => notes.push(n),
      actions: {
        createRealtimeSession: async () => {
          createCalls += 1
          throw Object.assign(new Error('OpenAI Realtime session creation failed (HTTP 401)'), { code: 'bot/refused' })
        },
      },
    })
    await authFailSession.start()
    assert.equal(createCalls, 1, 'deterministic 401 signaling error must NOT retry Host WS relay')
    assert.equal(gumCalls, 1, 'deterministic 401 signaling error must NOT re-open microphone')
    assert.ok(notes.some(n => /401/.test(n)))
    authFailSession.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 5. VoiceSettingsPage onSelectAsr does NOT persist prefs.voice.asrEngine when speech.configure fails.
  const walkTree = (node, hit = []) => {
    if (!node || typeof node !== 'object') return hit
    if (Array.isArray(node)) { for (const child of node) walkTree(child, hit); return hit }
    hit.push(node)
    if (node.props?.children) walkTree(node.props.children, hit)
    return hit
  }
  let configCalls = 0
  let configureCalls = 0
  const pageProps = {
    roster: { prefs: { voice: { asrEngine: 'auto' } } },
    actions: {
      voiceStatus: async () => ({
        prefs: { asrEngine: 'auto', ttsEngine: 'system', ttsVoice: '', ttsRate: 1, liveEngine: 'cascade', liveInputMode: 'vad', liveTransport: 'auto', openaiRealtimeVoice: 'verse', geminiRealtimeVoice: 'Aoede' },
        asr: { local: { available: true, ready: true }, deepseek: { available: true, configured: true, enabled: true, ready: true }, openai: { available: true, configured: false } },
        tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: false }, openai: { available: true, configured: false } },
        realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
      }),
      setVoiceConfig: async (patch) => { configCalls += 1; return { prefs: patch } },
      speech: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            selection: { mode: 'auto', providerId: null },
            providers: [{ id: 'sensevoice-local', preparation: { phase: 'ready' } }],
          },
        }),
        configure: async () => {
          configureCalls += 1
          return { ok: false, error: { message: 'Speech host busy' } }
        },
      }),
    },
    run: p => p.then(() => true, () => false),
    Section: ({ children }) => fakeReact.createElement('section', null, children),
    Row: ({ children }) => fakeReact.createElement('div', null, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: () => fakeReact.createElement('select', null),
  }
  hookSlots.length = 0
  effects.length = 0
  hookCursor = 0
  const renderPage = () => {
    hookCursor = 0
    const tree = VmVoiceSettingsPage(pageProps)
    while (effects.length > 0) { effects.shift()() }
    return tree
  }
  renderPage()
  await tick()
  const tree1 = renderPage()
  const formNode = walkTree(tree1).find(n => typeof n?.props?.onSelectAsr === 'function')
  assert.ok(formNode, 'VoiceSettingsPage must pass onSelectAsr to VoiceSettingsForm')
  await formNode.props.onSelectAsr('local')
  const tree2 = renderPage()
  assert.equal(configureCalls, 1, 'speech.configure must be attempted first')
  assert.equal(configCalls, 0, 'failed speech.configure must NOT persist asrEngine via setVoiceConfig')
  const alertNode = walkTree(tree2).find(n => n?.props?.role === 'alert')
  assert.ok(String(alertNode?.props?.children?.join?.('') ?? '').includes('Speech host busy'), 'configure error must surface in alert')

  // 6. Bare contenteditable and plaintext-only contenteditable guard Spacebar PTT,
  //    while contenteditable="false" and the Hold-to-talk button itself do not block PTT.
  const makeEl = ({ tagName = 'DIV', attrs = {}, closestMatch = false } = {}) => ({
    tagName,
    getAttribute: name => (Object.hasOwn(attrs, name) ? attrs[name] : null),
    hasAttribute: name => Object.hasOwn(attrs, name),
    closest: selector => (selector === '[data-live-ptt-btn]' ? (Object.hasOwn(attrs, 'data-live-ptt-btn') ? {} : null) : (closestMatch ? {} : null)),
  })
  assert.equal(isInteractiveOrEditableTarget(makeEl({ attrs: { contenteditable: '' } })), true)
  assert.equal(isInteractiveOrEditableTarget(makeEl({ attrs: { contenteditable: 'plaintext-only' } })), true)
  assert.equal(isInteractiveOrEditableTarget(makeEl({ attrs: { contenteditable: 'false' } })), false)
  assert.equal(isInteractiveOrEditableTarget(makeEl({ tagName: 'BUTTON', attrs: { 'data-live-ptt-btn': '' } })), false)
})

test('R6 regressions: bidirectional asrEngine <-> deepseekServices.asr sync, oversized base64 pre-check, omitted getTransport auto fallback, Gemini interrupted work drain, and OpenAI multi-tool call batching', async () => {
  // 1. Bidirectional sync between prefs.voice.asrEngine and prefs.deepseekServices.asr
  const { install: installDeepseekServices } = await import('../src/host/deepseek-services.js')
  const state = { prefs: { voice: { asrEngine: 'deepseek' } } }
  let savedCount = 0
  const rt = {
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: () => undefined,
      inject: () => {},
      effect: () => {},
    },
    state,
    teamTools: [],
    load: async () => {},
    save: async () => { savedCount += 1 },
  }
  installDeepseekServices(rt)
  const voiceRoutes = liveVoiceRoutes(rt)

  // Path A: Disabling DeepSeek ASR in DeepSeek Services clears conflicting prefs.voice.asrEngine='deepseek' back to auto.
  await rt.deepseekEndpoint('deepseek-services-config', { asr: false })
  assert.equal(state.prefs.deepseekServices?.asr, false)
  assert.equal(state.prefs.voice?.asrEngine, undefined, 'disabling deepseekServices.asr must clear prefs.voice.asrEngine=deepseek')

  // Path B: Selecting asrEngine='deepseek' via voice-config re-enables deepseekServices.asr when previously false.
  await voiceRoutes['voice-config'].handler({ body: { asrEngine: 'deepseek' } })
  assert.equal(state.prefs.voice?.asrEngine, 'deepseek')
  assert.notEqual(state.prefs.deepseekServices?.asr, false, 'selecting voice.asrEngine=deepseek must clear deepseekServices.asr=false')
  assert.ok(savedCount >= 2)

  // Path B rollback: if rt.save() rejects, both prefs.voice and prefs.deepseekServices roll back cleanly.
  state.prefs = { deepseekServices: { asr: false } }
  rt.save = async () => { throw new Error('disk full') }
  await assert.rejects(
    () => voiceRoutes['voice-config'].handler({ body: { asrEngine: 'deepseek' } }),
    /disk full/,
  )
  assert.equal(state.prefs.voice, undefined)
  assert.equal(state.prefs.deepseekServices?.asr, false)

  // 2. Oversized audioBase64 is rejected BEFORE Buffer decoding without hitting upstream fetch.
  state.prefs = { voice: { asrEngine: 'openai' } }
  let fetchCalled = false
  const asrRoutes = liveVoiceRoutes({
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => (name === 'credentials' ? { resolve: async () => ({ value: 'sk-live', source: 'file' }) } : undefined),
    },
    state,
    teamTools: [],
    load: async () => {},
    save: async () => {},
  }, {
    fetchImpl: async () => { fetchCalled = true; return new Response('{}') },
  })
  const hugeBase64 = 'A'.repeat(11_500_000)
  await assert.rejects(
    () => asrRoutes['voice-transcribe'].handler({ body: { audioBase64: hugeBase64 } }),
    err => err?.code === 'bot/invalid' && /8 MiB/.test(err.message),
  )
  assert.equal(fetchCalled, false)

  // 3. Omitting getTransport defaults to 'auto' consistently across start() and startOpenAiWebRtc(),
  //    falling back to Host WS relay on WebRTC ICE failure; OpenAI parallel multi-tool calls send ONE
  //    response.create after response.done + all tool outputs; Gemini interrupted flushes queued work prompt.
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const wsInstances = []
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioR6 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtxR6 {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() {}, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FailingRtcR6 {
    constructor() { this.connectionState = 'connecting' }
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    async setRemoteDescription() {
      queueMicrotask(() => {
        this.connectionState = 'failed'
        this.onconnectionstatechange?.()
      })
    }
    close() {}
  }
  globalThis.WebSocket = class FakeWsR6 {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 3a. Omitted getTransport falls back to WS on ICE failure.
    const transports = []
    let resolveTool2
    const oai = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      hasWsRelay: () => true,
      connectTimeoutMs: 500,
      actions: {
        createRealtimeSession: async (req) => {
          transports.push(req.transport || 'webrtc')
          if (req.transport === 'ws') {
            return { provider: 'openai', transport: 'ws', protocol: 'ga', relayPath: LIVE_REALTIME_WS_ROUTE, ticket: 'tkt-r6-oai', instructions: 'Hi' }
          }
          return { provider: 'openai', transport: 'webrtc', protocol: 'ga', answerSdp: 'v=0\r\n' }
        },
        send: async () => new Promise(r => { resolveTool2 = r }),
      },
    })
    await oai.start()
    assert.deepEqual(transports, ['webrtc', 'ws'], 'omitted getTransport must await channelReady and fall back to Host WS')
    const oaiWs = wsInstances[0]
    assert.ok(oaiWs)

    // 3b. Two parallel tool calls in one OpenAI response: must NOT send response.create until response.done AND both finish.
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'call_a', name: 'read_work_status', arguments: '{}' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'call_b', name: 'dispatch_work', arguments: JSON.stringify({ instruction: 'check logs' }) }) })
    await tick()
    assert.equal(oaiWs.sent.filter(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_a').length, 1)
    assert.equal(oaiWs.sent.filter(m => m.type === 'response.create').length, 0, 'must not send response.create while response.done and sibling call_b are still pending')
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    assert.equal(oaiWs.sent.filter(m => m.type === 'response.create').length, 0, 'must wait for in-flight call_b before response.create')
    resolveTool2()
    await tick()
    assert.equal(oaiWs.sent.filter(m => m.type === 'conversation.item.create' && m.item?.call_id === 'call_b').length, 1)
    assert.equal(oaiWs.sent.filter(m => m.type === 'response.create').length, 1, 'must send exactly ONE response.create after all parallel tool outputs land')
    oai.stop()

    // 3c. Gemini interrupted flushes queued background work prompt when not holding PTT.
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r6-gem',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
      },
    })
    await gem.start()
    const gemWs = wsInstances[1]
    gemWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Working...' }] } } }) })
    await tick()
    gem.notifyWorkEvent('Deploy finished')
    assert.equal(gemWs.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Deploy finished')), false)
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    await tick()
    assert.equal(gemWs.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Deploy finished')), true, 'Gemini interrupted must flush queued background work prompt')
    gem.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }
})

test('R7 regressions: Realtime notifyWorkEvent queues during in-flight bridge tools and response.create RTT, PTT keeps output silenced until cancelled, Windows mic settings CTA reachable, onSelectAsr rolls back on failure, and deepseek-synthesize honors resolveVoicePrefs', async () => {
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const wsInstances = []
  let startedSources = 0
  let lastProcessor = null
  let throwNextSendMatch = null
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioR7 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtxR7 {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      lastProcessor = { connect() {}, disconnect() {}, onaudioprocess: null }
      return lastProcessor
    }
    createBuffer(_ch, len) { return { copyToChannel() {}, duration: len / 24000 } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {}, onended: null } }
    close() { return Promise.resolve() }
  }
  globalThis.WebSocket = class FakeWsR7 {
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      wsInstances.push(this)
      queueMicrotask(() => { this.readyState = 1; this.onopen?.() })
    }
    send(payload) {
      const parsed = JSON.parse(payload)
      if (throwNextSendMatch && throwNextSendMatch(parsed)) {
        throwNextSendMatch = null
        throw new Error('simulated send failure')
      }
      this.sent.push(parsed)
    }
    close() { this.readyState = 3; this.onclose?.() }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }

  try {
    // 1. OpenAI Realtime: notifyWorkEvent queues while bridge tool call is in flight AND
    //    back-to-back notifyWorkEvent calls within one RTT send only ONE response.create.
    let resolveOaiTool
    const oaiPhases = []
    const oai = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      onState: p => oaiPhases.push(p),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-oai',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveOaiTool = r }),
      },
    })
    await oai.start()
    const oaiWs = wsInstances[0]
    const pcm = Buffer.from(new Int16Array([900, -900, 900, -900]).buffer).toString('base64')

    // 1a. Active tool call spanning response.done: notifyWorkEvent must wait for tool output + follow-up response.
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'c_tool', name: 'dispatch_work', arguments: JSON.stringify({ instruction: 'run build' }) }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    const sentBeforeToolNotify = oaiWs.sent.length
    oai.notifyWorkEvent('Approval requested')
    assert.equal(
      oaiWs.sent.slice(sentBeforeToolNotify).some(m => m.type === 'conversation.item.create' || m.type === 'response.create'),
      false,
      'OpenAI notifyWorkEvent must queue while bridge tool call is in flight even after response.done',
    )
    resolveOaiTool()
    await tick()
    const afterToolMsgs = oaiWs.sent.slice(sentBeforeToolNotify)
    assert.equal(afterToolMsgs.filter(m => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output').length, 1)
    assert.equal(afterToolMsgs.filter(m => m.type === 'conversation.item.create' && m.item?.type === 'message').length, 0, 'work prompt must wait until follow-up tool response finishes')
    assert.equal(afterToolMsgs.filter(m => m.type === 'response.create').length, 1)
    // Another notifyWorkEvent before server sends response.created must also queue (openAiResponsePending === true).
    oai.notifyWorkEvent('Lint finished')
    assert.equal(oaiWs.sent.slice(sentBeforeToolNotify).filter(m => m.type === 'response.create').length, 1)
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    const drainedAfterTool = oaiWs.sent.slice(sentBeforeToolNotify).find(m => m.type === 'conversation.item.create' && m.item?.type === 'message')
    assert.ok(drainedAfterTool, 'queued OpenAI work prompts must drain after tool follow-up response finishes')
    const drainedText = drainedAfterTool.item.content[0].text
    assert.ok(drainedText.includes('Approval requested') && drainedText.includes('Lint finished'))
    // Finish that drained response turn cleanly.
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()

    // 1b. Back-to-back notifyWorkEvent within one RTT sends only ONE conversation.item.create + response.create.
    const sentBeforeBurst = oaiWs.sent.length
    oai.notifyWorkEvent('Task A done')
    oai.notifyWorkEvent('Task B done')
    const burstMsgs = oaiWs.sent.slice(sentBeforeBurst)
    assert.equal(burstMsgs.filter(m => m.type === 'conversation.item.create').length, 1, 'second notifyWorkEvent within one RTT must queue')
    assert.equal(burstMsgs.filter(m => m.type === 'response.create').length, 1, 'second notifyWorkEvent within one RTT must not emit concurrent response.create')
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    const burstMsgsAfter = oaiWs.sent.slice(sentBeforeBurst)
    assert.equal(burstMsgsAfter.filter(m => m.type === 'conversation.item.create').length, 2)
    assert.ok(burstMsgsAfter[2].item.content[0].text.includes('Task B done'))
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()

    // 1c. Failed function_call_output send still drains queued work prompt without wedging.
    let resolveFailTool
    oai.stop()
    const oaiDrain = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-oai-drain',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveFailTool = r }),
      },
    })
    await oaiDrain.start()
    const oaiDrainWs = wsInstances[1]
    oaiDrainWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    oaiDrainWs.onmessage({ data: JSON.stringify({ type: 'response.function_call_arguments.done', call_id: 'c_drop', name: 'dispatch_work', arguments: JSON.stringify({ instruction: 'check' }) }) })
    oaiDrainWs.onmessage({ data: JSON.stringify({ type: 'response.done' }) })
    await tick()
    oaiDrain.notifyWorkEvent('Recovered update')
    throwNextSendMatch = m => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output'
    resolveFailTool()
    await tick()
    assert.ok(
      oaiDrainWs.sent.some(m => m.type === 'conversation.item.create' && m.item?.content?.[0]?.text?.includes('Recovered update')),
      'queued OpenAI work prompt must drain even when tool output send fails without spawning a response',
    )
    oaiDrain.stop()

    // 1d. OpenAI PTT beginPushToTalk keeps openAiOutputSilenced until response.cancelled/response.done
    //     so trailing audio/transcript deltas cannot leak playback or flip phase back to speaking.
    const pttPhases = []
    const oaiPtt = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b1',
      getTransport: () => 'ws',
      getInputMode: () => 'ptt',
      hasWsRelay: () => true,
      onState: p => pttPhases.push(p),
      actions: {
        createRealtimeSession: async () => ({
          provider: 'openai',
          transport: 'ws',
          protocol: 'ga',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-ptt',
          instructions: 'Hi',
        }),
      },
    })
    await oaiPtt.start()
    const pttWs = wsInstances[2]
    const sourcesBefore = startedSources
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.created' }) })
    await tick()
    assert.equal(oaiPtt.beginPushToTalk(), true)
    assert.ok(pttWs.sent.some(m => m.type === 'response.cancel'))
    // Stale audio & transcript deltas arriving before response.cancelled must be silenced.
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.output_audio.delta', delta: pcm }) })
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.output_audio_transcript.delta', delta: 'stale tail' }) })
    await tick()
    assert.equal(startedSources, sourcesBefore, 'stale audio delta before response.cancelled must stay silenced')
    assert.equal(pttPhases.at(-1), 'hearing', 'stale transcript delta must not flip PTT phase back to speaking')
    pttWs.onmessage({ data: JSON.stringify({ type: 'response.cancelled' }) })
    await tick()
    const sentBeforeEmptyRelease = pttWs.sent.length
    oaiPtt.endPushToTalk()
    assert.equal(
      pttWs.sent.slice(sentBeforeEmptyRelease).some(m => m.type === 'input_audio_buffer.commit' || m.type === 'response.create'),
      false,
      'empty WS PTT release must skip input_audio_buffer.commit and response.create',
    )
    assert.equal(pttPhases.at(-1), 'listening')
    oaiPtt.stop()

    // 2. Gemini Live: notifyWorkEvent queues during in-flight toolCall (even if turnComplete arrives early),
    //    queues while waiting for follow-up turn after toolResponse, and queues back-to-back within one RTT.
    let resolveGemTool
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-gem',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveGemTool = r }),
      },
    })
    await gem.start()
    const gemWs = wsInstances[3]
    gemWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    gemWs.onmessage({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'g1', name: 'dispatch_work', args: { instruction: 'test' } }] } }) })
    await tick()
    gem.notifyWorkEvent('Gem queued during tool')
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    assert.equal(gemWs.sent.some(m => m.clientContent), false, 'Gemini must not send clientContent before toolResponse even on early turnComplete')
    resolveGemTool()
    await tick()
    assert.equal(gemWs.sent.filter(m => m.toolResponse).length, 1)
    assert.equal(gemWs.sent.some(m => m.clientContent), false, 'Gemini must keep work prompt queued while awaiting model response to toolResponse')
    gem.notifyWorkEvent('Gem queued after toolResponse')
    assert.equal(gemWs.sent.some(m => m.clientContent), false)
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    const gemDrained = gemWs.sent.filter(m => m.clientContent)
    assert.equal(gemDrained.length, 1)
    const gemDrainedText = gemDrained[0].clientContent.turns[0].parts[0].text
    assert.ok(gemDrainedText.includes('Gem queued during tool') && gemDrainedText.includes('Gem queued after toolResponse'))
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // 2b. Back-to-back notifyWorkEvent within one RTT sends only ONE clientContent.
    const gemClientBefore = gemWs.sent.filter(m => m.clientContent).length
    gem.notifyWorkEvent('Gem A')
    gem.notifyWorkEvent('Gem B')
    assert.equal(gemWs.sent.filter(m => m.clientContent).length, gemClientBefore + 1, 'second Gemini notifyWorkEvent within one RTT must queue')
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    assert.equal(gemWs.sent.filter(m => m.clientContent).length, gemClientBefore + 2)
    assert.ok(gemWs.sent.filter(m => m.clientContent).at(-1).clientContent.turns[0].parts[0].text.includes('Gem B'))
    gemWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // 2c. Failed toolResponse send still drains queued work prompt cleanly in finally.
    let resolveGemFailTool
    gem.stop()
    const gemDrain = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b1',
      hasWsRelay: () => true,
      actions: {
        createRealtimeSession: async () => ({
          provider: 'gemini',
          transport: 'ws',
          relayPath: LIVE_REALTIME_WS_ROUTE,
          ticket: 'tkt-r7-gem-drain',
          model: 'gemini-2.5-flash-native-audio-preview-12-2025',
          instructions: 'Hi',
        }),
        send: async () => new Promise((r) => { resolveGemFailTool = r }),
      },
    })
    await gemDrain.start()
    const gemDrainWs = wsInstances[4]
    gemDrainWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    gemDrainWs.onmessage({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'g_drop', name: 'dispatch_work', args: { instruction: 'test' } }] } }) })
    await tick()
    gemDrain.notifyWorkEvent('Gem recovered update')
    throwNextSendMatch = m => Boolean(m.toolResponse)
    resolveGemFailTool()
    await tick()
    assert.ok(
      gemDrainWs.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Gem recovered update')),
      'Gemini queued work prompt must drain if toolResponse send fails',
    )
    gemDrain.stop()
    assert.ok(oaiPhases.length > 0)
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 3. VoiceSettingsForm Windows mic settings CTA + VoiceSettingsPage onSelectAsr rollback.
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: "export { VoiceSettingsForm, VoiceSettingsPage } from './src/client/voice-settings.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const hookSlots = []
  const effects = []
  let hookCursor = 0
  const fakeReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
      const slot = hookSlots[i]
      return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
    },
    useRef(initial) {
      const i = hookCursor++
      if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
      return hookSlots[i]
    },
    useMemo: make => make(),
    useEffect(fn, deps) {
      const i = hookCursor++
      const prev = hookSlots[i]
      const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => d !== prev.deps[idx])
      hookSlots[i] = { deps }
      if (changed) effects.push(fn)
    },
    useLayoutEffect(fn, deps) { return fakeReact.useEffect(fn, deps) },
  }
  const vmMod = { exports: {} }
  runInNewContext(outputFiles[0].text, {
    module: vmMod,
    exports: vmMod.exports,
    Promise,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    require: name => (name === 'react'
      ? fakeReact
      : name === 'react-dom'
        ? { createPortal: node => node }
        : { MarkdownText: () => null }),
  })
  const collectText = (node) => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(collectText).join(' ')
    if (typeof node === 'object') {
      if (typeof node.type === 'function') return collectText(node.type(node.props ?? {}))
      return collectText(node.props?.children)
    }
    return ''
  }
  const walkTree = (node, hit = []) => {
    if (!node || typeof node !== 'object') return hit
    if (Array.isArray(node)) { for (const child of node) walkTree(child, hit); return hit }
    hit.push(node)
    if (node.props?.children) walkTree(node.props.children, hit)
    return hit
  }

  // 3a. Windows mic permission `{ status: 'unknown', platform: 'win32', canOpenSettings: true }`
  //     surfaces Open system settings when mic test hits blocked error.
  const winTree = vmMod.exports.VoiceSettingsForm({
    prefs: resolveVoicePrefs({}),
    status: null,
    catalog: null,
    micDevices: [],
    micDeviceId: '',
    micPerm: { status: 'unknown', platform: 'win32', canOpenSettings: true },
    micTesting: false,
    micMeterRef: { current: null },
    micError: 'Microphone access is blocked',
    systemVoices: [],
    previewState: 'idle',
    preparingPct: null,
    busy: false,
    onPickMic: () => {},
    onOpenSystemMic: () => {},
    onToggleMicTest: () => {},
    onSave: () => {},
    onSelectAsr: () => {},
    onTogglePreview: () => {},
    Section: ({ children }) => fakeReact.createElement('section', null, children),
    Row: ({ label, hint, children }) => fakeReact.createElement('div', null, label, hint, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: () => fakeReact.createElement('select', null),
  })
  assert.ok(collectText(winTree).includes('Open system settings'), 'Windows blocked mic error must expose Open system settings button')

  // 3b. onSelectAsr('deepseek') never mutates deepseekServices.asr before setVoiceConfig and rolls back explicit speech selection on failure.
  const dsCalls = []
  const configureCalls = []
  const pageProps = {
    roster: { prefs: { voice: { asrEngine: 'local' }, deepseekServices: { asr: false } } },
    actions: {
      voiceStatus: async () => ({
        prefs: { asrEngine: 'local', ttsEngine: 'system', ttsVoice: '', ttsRate: 1, liveEngine: 'cascade', liveInputMode: 'vad', liveTransport: 'auto', openaiRealtimeVoice: 'verse', geminiRealtimeVoice: 'Aoede' },
        asr: { local: { available: true, ready: true }, deepseek: { available: true, configured: true, enabled: false, ready: true }, openai: { available: true, configured: false } },
        tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: false }, openai: { available: true, configured: false } },
        realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
      }),
      setDeepseekServices: async (patch) => { dsCalls.push(patch) },
      setVoiceConfig: async () => { throw new Error('persist failed') },
      speech: () => ({
        catalog: async () => ({
          ok: true,
          value: {
            selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'zh' },
            providers: [
              { id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'ready' } },
              { id: 'deepseek-asr', location: 'cloud' },
            ],
          },
        }),
        configure: async (req) => { configureCalls.push(req); return { ok: true } },
      }),
    },
    run: p => p.then(() => true, () => false),
    Section: ({ children }) => fakeReact.createElement('section', null, children),
    Row: ({ children }) => fakeReact.createElement('div', null, children),
    Segmented: ({ children }) => fakeReact.createElement('div', null, children),
    SelectMenu: () => fakeReact.createElement('select', null),
  }
  const renderPage = () => {
    hookCursor = 0
    const tree = vmMod.exports.VoiceSettingsPage(pageProps)
    while (effects.length > 0) { effects.shift()() }
    return tree
  }
  renderPage()
  await tick()
  const tree1 = renderPage()
  const formNode = walkTree(tree1).find(n => typeof n?.props?.onSelectAsr === 'function')
  await formNode.props.onSelectAsr('deepseek')
  const plain = value => JSON.parse(JSON.stringify(value))
  assert.deepEqual(plain(dsCalls), [], 'onSelectAsr must NOT mutate deepseekServices.asr before setVoiceConfig commits atomically')
  assert.deepEqual(plain(configureCalls), [
    { providerId: 'deepseek-asr', language: 'auto' },
    { providerId: 'sensevoice-local', language: 'zh' },
  ], 'failed setVoiceConfig must roll back explicit speech controller selection')

  // 4. deepseek-synthesize honors resolveVoicePrefs(rt.state.prefs) across desynced prefs fields.
  const { install: installDeepseekServices } = await import('../src/host/deepseek-services.js')
  const wavBuf = new Uint8Array(44 + 8)
  const wavView = new DataView(wavBuf.buffer)
  wavBuf.set([0x52, 0x49, 0x46, 0x46], 0)
  wavView.setUint32(4, 36 + 8, true)
  wavBuf.set([0x57, 0x41, 0x56, 0x45, 0x66, 0x6d, 0x74, 0x20], 8)
  wavView.setUint32(16, 16, true)
  wavView.setUint16(20, 1, true)
  wavView.setUint16(22, 1, true)
  wavView.setUint32(24, 16000, true)
  wavView.setUint32(28, 32000, true)
  wavView.setUint16(32, 2, true)
  wavView.setUint16(34, 16, true)
  wavBuf.set([0x64, 0x61, 0x74, 0x61], 36)
  wavView.setUint32(40, 8, true)
  const prevFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(wavBuf, { status: 200, headers: { 'content-type': 'audio/wav' } })
  try {
    const desyncState = { prefs: { voice: { ttsEngine: 'deepseek', ttsVoice: 'tide' }, deepseekServices: { tts: 'system' } } }
    const desyncRt = {
      ctx: {
        llm: { listConfigurableProviders: () => [] },
        get: (name) => (name === 'credentials'
          ? { describe: async () => ({ configured: true }), resolve: async () => ({ value: 'sk-ds-test', source: 'file' }) }
          : undefined),
        inject: () => {},
        effect: () => {},
      },
      state: desyncState,
      teamTools: [],
      load: async () => {},
      save: async () => {},
    }
    installDeepseekServices(desyncRt)
    const okRes = await desyncRt.deepseekEndpoint('deepseek-synthesize', { text: 'hello' })
    assert.equal(okRes.mediaType, 'audio/wav')

    // Explicit voice.ttsEngine='system' overrides stale deepseekServices.tts='deepseek'.
    desyncState.prefs = { voice: { ttsEngine: 'system' }, deepseekServices: { tts: 'deepseek' } }
    await assert.rejects(
      () => desyncRt.deepseekEndpoint('deepseek-synthesize', { text: 'hello' }),
      /off/,
    )
  } finally {
    globalThis.fetch = prevFetch
  }
})

test('LiveVoicePod restarts Cascade cleanly when asrEngine changes while open', async () => {
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const { outputFiles } = await build({
    stdin: {
      contents: "export { LiveVoicePod } from './src/client/voice.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })

  const makeHarness = (catalogFor) => {
    const hookSlots = []
    const pendingEffects = []
    let hookCursor = 0
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
      useContext: ctx => ctx.value,
      useCallback: fn => fn,
      useId: () => 'id',
      useSyncExternalStore: (_sub, get) => get(),
      useState(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
        const slot = hookSlots[i]
        return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
      },
      useRef(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
        return hookSlots[i]
      },
      useMemo: make => make(),
      useEffect(fn, deps) {
        const i = hookCursor++
        const prev = hookSlots[i]
        const changed = !prev?.fn || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => d !== prev.deps[idx])
        hookSlots[i] = { deps, fn, cleanup: prev?.cleanup, pending: changed }
        if (changed) pendingEffects.push(i)
      },
      useLayoutEffect(fn, deps) {
        return fakeReact.useEffect(fn, deps)
      },
      cloneElement: (el, props, ...children) => ({ ...el, props: { ...el.props, ...props, children } }),
      isValidElement: el => el !== null && typeof el === 'object',
    }

    const streams = []
    const audioContexts = []
    class FakeLiveAudioContext {
      constructor() {
        this.sampleRate = 16000
        this.destination = {}
        this.closed = false
        audioContexts.push(this)
      }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
      close() { this.closed = true; return Promise.resolve() }
    }

    const vmMod = { exports: {} }
    runInNewContext(outputFiles[0].text, {
      module: vmMod,
      exports: vmMod.exports,
      Promise,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      queueMicrotask,
      performance,
      navigator: {
        mediaDevices: {
          getUserMedia: async () => {
            const track = { enabled: true, stopped: false, stop() { this.stopped = true } }
            const stream = { track, getTracks: () => [track], getAudioTracks: () => [track] }
            streams.push(stream)
            return stream
          },
        },
      },
      window: {
        location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
        addEventListener() {},
        removeEventListener() {},
      },
      AudioContext: FakeLiveAudioContext,
      requestAnimationFrame: () => 1,
      cancelAnimationFrame() {},
      require: name => (name === 'react'
        ? fakeReact
        : name === 'react-dom'
          ? { createPortal: node => node, flushSync: fn => fn() }
          : { MarkdownText: () => null, writeClipboard: async () => {} }),
    })

    const flushEffects = () => {
      while (pendingEffects.length > 0) {
        const i = pendingEffects.shift()
        const slot = hookSlots[i]
        if (!slot?.pending) continue
        slot.pending = false
        slot.cleanup?.()
        const cleanup = slot.fn()
        slot.cleanup = typeof cleanup === 'function' ? cleanup : null
      }
    }

    const catalogCalls = []
    const speechRemote = {
      catalog: async () => {
        catalogCalls.push(1)
        return { ok: true, value: catalogFor() }
      },
    }
    const actions = {
      transcribeVoice: async () => 'ok',
      voiceStatus: async () => ({ asr: { openai: { configured: true } } }),
      speech: () => speechRemote,
    }
    const render = (voice) => {
      hookCursor = 0
      const tree = vmMod.exports.LiveVoicePod({
        sessionId: 'b1',
        open: true,
        roster: { prefs: { voice } },
        actions,
      })
      flushEffects()
      return tree
    }
    const unmount = () => {
      for (const slot of hookSlots) {
        if (typeof slot?.cleanup === 'function') slot.cleanup()
        if (slot && typeof slot === 'object') slot.cleanup = null
      }
    }
    return { render, unmount, streams, audioContexts, catalogCalls }
  }

  const readyCatalog = () => ({
    selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'zh' },
    providers: [
      { id: 'sensevoice-local', preparation: { phase: 'ready' } },
      { id: 'deepseek-asr' },
    ],
  })

  // OpenAI -> Local -> Auto: every ASR key change must dispose the old mic/audio graph
  // and start a fresh Cascade session instead of keeping the latched recognizer mode.
  const rotating = makeHarness(readyCatalog)
  rotating.render({ asrEngine: 'openai' })
  await tick()
  assert.equal(rotating.streams.length, 1, 'initial OpenAI Cascade session must open the microphone')
  assert.equal(rotating.catalogCalls.length, 0, 'OpenAI ASR must not probe the plugin speech catalog')

  rotating.render({ asrEngine: 'local' })
  await tick()
  assert.equal(rotating.streams.length, 2, 'switching OpenAI -> Local must restart Cascade')
  assert.equal(rotating.catalogCalls.length, 1, 'restarted Local Cascade session must resolve the speech catalog')
  assert.equal(rotating.streams[0].track.stopped, true, 'old OpenAI microphone track must be stopped')
  assert.equal(rotating.audioContexts[0].closed, true, 'old OpenAI audio context must be closed')
  assert.equal(rotating.streams[1].track.stopped, false, 'new Local microphone track must stay live')

  rotating.render({ asrEngine: 'auto' })
  await tick()
  assert.equal(rotating.streams.length, 3, 'switching Local -> Auto must restart Cascade again')
  assert.equal(rotating.catalogCalls.length, 2, 'restarted Auto Cascade session must re-resolve the speech catalog')
  assert.deepEqual(rotating.streams.map(s => s.track.stopped), [true, true, false], 'only the newest microphone track may remain open')
  rotating.unmount()
  assert.deepEqual(rotating.streams.map(s => s.track.stopped), [true, true, true], 'unmount must not leak the newest microphone track')

  // Setup -> OpenAI: a wedged local-model setup state must be replaced by a fresh OpenAI
  // session when the user switches engines from the pod's Voice settings shortcut.
  const unpreparedCatalog = () => ({
    selection: { mode: 'explicit', providerId: 'sensevoice-local', language: 'zh' },
    providers: [{ id: 'sensevoice-local', preparation: { phase: 'unprepared' } }],
  })
  const recovering = makeHarness(unpreparedCatalog)
  recovering.render({ asrEngine: 'local' })
  await tick()
  assert.equal(recovering.catalogCalls.length, 1)
  assert.equal(recovering.streams.length, 0, 'unprepared Local ASR must stop at setup before opening the microphone')

  recovering.render({ asrEngine: 'openai' })
  await tick()
  assert.equal(recovering.catalogCalls.length, 1, 'switching setup -> OpenAI must not restart the stale speech catalog path')
  assert.equal(recovering.streams.length, 1, 'switching setup -> OpenAI must start a fresh OpenAI Cascade session')
  assert.equal(recovering.streams[0].track.stopped, false)
  recovering.unmount()
  assert.equal(recovering.streams[0].track.stopped, true, 'unmount must dispose the recovered OpenAI microphone track')
})

test('R8 regressions: PTT unmount reset, speechToText without catalog, Auto ASR location/language, onSelectAsr auto rollback, WebRTC 5xx/missing-token relay fallback, Gemini unmute drain & PTT flush', async () => {
  // 1. buildVoiceStatus reports local.available = false when speechToText lacks catalog().
  const routesNoCatalog = liveVoiceRoutes({
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => (name === 'speechToText' ? { snapshot: () => ({}) } : undefined),
    },
    state: { prefs: {} },
    load: async () => {},
    save: async () => {},
  })
  const noCatStatus = await routesNoCatalog['voice-status'].handler({})
  assert.equal(noCatStatus.asr.local.available, false, 'speechToText without catalog() must report local.available = false')
  assert.equal(noCatStatus.asr.local.ready, false)

  // 2. Auto speech provider prefers host-local over preceding ready cloud provider, and
  //    transcribeWave validates language against the chosen provider without mutating selection.
  const cloudFirstCatalog = {
    selection: { mode: 'explicit', providerId: 'other-cloud', language: 'fr' },
    providers: [
      { id: 'other-cloud', location: 'cloud', languages: ['auto', 'en', 'fr'], preparation: { phase: 'ready' } },
      { id: 'sensevoice-local', location: 'host-local', languages: ['auto', 'zh', 'en'], preparation: { phase: 'ready' } },
      { id: 'deepseek-asr', location: 'cloud', languages: ['auto'] },
    ],
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 60,
  }
  assert.equal(
    selectedSpeechProvider(cloudFirstCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id,
    'sensevoice-local',
    'Auto mode must prefer ready host-local recognizer over a preceding ready cloud recognizer',
  )
  assert.equal(
    selectedSpeechProvider({
      ...cloudFirstCatalog,
      providers: [
        { id: 'other-cloud', location: 'cloud', languages: ['auto', 'fr'], preparation: { phase: 'ready' } },
        { id: 'sensevoice-local', location: 'host-local', languages: ['auto', 'zh', 'en'], preparation: { phase: 'unprepared' } },
      ],
    }, { allowDeepseekAsr: true, preferredEngine: 'local' })?.id,
    'sensevoice-local',
    'Local mode must never pick a cloud provider',
  )
  const legacyNoLocationCatalog = {
    selection: { mode: 'auto', providerId: null, language: 'zh' },
    providers: [
      { id: 'deepseek-asr', preparation: { phase: 'ready' } },
      { id: 'sensevoice-local', preparation: { phase: 'ready' } },
    ],
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 60,
  }
  assert.equal(
    selectedSpeechProvider(legacyNoLocationCatalog, { allowDeepseekAsr: true, preferredEngine: 'auto' })?.id,
    'sensevoice-local',
    'Older catalogs omitting location still fall back to non-DeepSeek ready provider',
  )
  const sentReqs = []
  const mockSpeech = {
    transcribe: async (req) => {
      sentReqs.push(req)
      return { ok: true, value: { text: 'hello' } }
    },
  }
  await transcribeWave(mockSpeech, cloudFirstCatalog, new Uint8Array([1, 2, 3]), undefined, {
    allowDeepseekAsr: true,
    preferredEngine: 'auto',
  })
  assert.equal(sentReqs[0].providerId, 'sensevoice-local')
  assert.equal(sentReqs[0].language, 'auto', 'unsupported shared language fr must fall back to chosen provider default auto')
  assert.equal(cloudFirstCatalog.selection.language, 'fr', 'transcribeWave must not mutate shared catalog selection')

  const noAutoLocalCatalog = {
    selection: { mode: 'explicit', providerId: 'other-cloud', language: 'fr' },
    providers: [
      { id: 'other-cloud', location: 'cloud', languages: ['en', 'fr'], preparation: { phase: 'ready' } },
      { id: 'local-zh', location: 'host-local', languages: ['zh', 'en'], preparation: { phase: 'ready' } },
    ],
    maxAudioBytes: 1_000_000,
    maxDurationSeconds: 60,
  }
  await transcribeWave(mockSpeech, noAutoLocalCatalog, new Uint8Array([1, 2, 3]), undefined, {
    allowDeepseekAsr: true,
    preferredEngine: 'auto',
  })
  assert.equal(sentReqs[1].providerId, 'local-zh')
  assert.equal(sentReqs[1].language, 'zh', 'when chosen provider lacks auto, unsupported language falls back to its first advertised language')
  assert.equal(noAutoLocalCatalog.selection.language, 'fr')

  // 3. Host live-realtime-session marks 5xx & missing-token as wsFallback: true, and 401 as wsFallback: false.
  const makeHostRoutes = (fetchImpl) => liveVoiceRoutes({
    ctx: {
      llm: { listConfigurableProviders: () => [] },
      get: (name) => (name === 'credentials' ? { resolve: async () => ({ value: 'sk-live', source: 'file' }) } : undefined),
    },
    state: { prefs: {} },
    load: async () => {},
    save: async () => {},
  }, { fetchImpl })

  const routes503 = makeHostRoutes(async () => new Response('unavailable', { status: 503 }))
  await assert.rejects(
    () => routes503['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\n' } }),
    err => err?.code === 'bot/refused' && err?.details?.wsFallback === true && err?.details?.scope === 'webrtc',
    'HTTP 503 on OpenAI client_secrets must allow Auto WS relay fallback',
  )
  const routesNoToken = makeHostRoutes(async () => new Response(JSON.stringify({}), { status: 200, headers: { 'content-type': 'application/json' } }))
  await assert.rejects(
    () => routesNoToken['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\n' } }),
    err => err?.code === 'bot/refused' && err?.details?.wsFallback === true && err?.details?.scope === 'webrtc',
    'Missing ephemeral token must allow Auto WS relay fallback',
  )
  const routes401 = makeHostRoutes(async () => new Response('unauthorized', { status: 401 }))
  await assert.rejects(
    () => routes401['live-realtime-session'].handler({ body: { provider: 'openai', sdp: 'v=0\r\n' } }),
    err => err?.code === 'bot/refused' && err?.details?.wsFallback === false && err?.details?.scope === 'provider',
    'HTTP 401 on OpenAI client_secrets must block Auto WS relay fallback',
  )

  // 4. Client OpenAI Auto mode falls back to Host WS relay on 503 and missing-token (both structured & plain bot/refused).
  //    Also verify Gemini unmute/resume drains stranded pendingGeminiWorkPrompt AND Gemini mute/onSuspend
  //    flushes buffered PCM BEFORE sending activityEnd.
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevAudio = globalThis.Audio
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  let lastProcessor = null
  const createdSockets = []
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
  })
  globalThis.Audio = class FakeAudioR8 { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} }
  globalThis.AudioContext = class FakeAudioCtxR8 {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() {
      const proc = { connect() {}, disconnect() {}, onaudioprocess: null }
      lastProcessor = proc
      return proc
    }
    close() { return Promise.resolve() }
  }
  globalThis.RTCPeerConnection = class FakeRtcR8 {
    addTrack() {}
    createDataChannel() { return { readyState: 'connecting', close() {} } }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\n' } }
    async setLocalDescription() {}
    close() {}
  }
  globalThis.WebSocket = class FakeWsR8 {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      createdSockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
  }
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}
  globalThis.window = { location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' } }
  try {
    for (const [label, err] of [
      ['503-plain', Object.assign(new Error('OpenAI Realtime session creation failed (HTTP 503)'), { code: 'bot/refused' })],
      ['missing-token-plain', Object.assign(new Error('OpenAI Realtime returned no ephemeral session token'), { code: 'bot/refused' })],
      ['503-structured', Object.assign(new Error('OpenAI Realtime session creation failed (HTTP 503)'), { code: 'bot/refused', details: { status: 503, scope: 'webrtc', wsFallback: true } })],
    ]) {
      const requests = []
      const s = createRealtimeLiveSession({
        provider: 'openai',
        sessionId: 'b1',
        getTransport: () => 'auto',
        hasWsRelay: () => true,
        actions: {
          createRealtimeSession: async (body) => {
            requests.push(body)
            if (body.transport === 'ws') {
              return { provider: 'openai', transport: 'ws', protocol: 'ga', relayPath: LIVE_REALTIME_WS_ROUTE, ticket: 't-1', voice: 'verse', instructions: 'hi' }
            }
            throw err
          },
        },
      })
      await s.start()
      assert.equal(requests.length, 2, `${label}: Auto mode must fall back to Host WS relay`)
      assert.equal(requests[1].transport, 'ws', `${label}: second attempt must request transport='ws'`)
      s.stop()
    }

    // 5a. Gemini stranded pendingGeminiWorkPrompt drains on unmute AND on Read Aloud resume.
    const { speechController } = await import('../src/client/speech-playback.js')
    const startGemini = async (inputMode = 'vad') => {
      createdSockets.length = 0
      lastProcessor = null
      const session = createRealtimeLiveSession({
        provider: 'gemini',
        sessionId: 'b1',
        getInputMode: () => inputMode,
        hasWsRelay: () => true,
        actions: {
          createRealtimeSession: async () => ({
            provider: 'gemini',
            transport: 'ws',
            relayPath: LIVE_REALTIME_WS_ROUTE,
            ticket: 't-gem',
            model: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
            voice: 'Aoede',
            instructions: 'hi',
          }),
        },
      })
      await session.start()
      const sock = createdSockets.at(-1)
      sock.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
      await tick()
      return { session, sock }
    }

    {
      const { session, sock } = await startGemini('vad')
      // Start a Gemini model turn so notifyWorkEvent queues pendingGeminiWorkPrompt.
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'working' }] } } }) })
      await tick()
      session.notifyWorkEvent('Approval needed on screen')
      // Mute before turnComplete arrives.
      session.mute()
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
      await tick()
      assert.equal(sock.sent.some(m => m.clientContent), false, 'queued update must wait while muted')
      // Unmute without another user turn: stranded update must drain immediately.
      session.unmute()
      assert.equal(
        sock.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Approval needed on screen')),
        true,
        'unmute() must drain queued Gemini work prompt after turn completed while muted',
      )
      session.stop()
    }

    {
      const { session, sock } = await startGemini('vad')
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'working' }] } } }) })
      await tick()
      session.notifyWorkEvent('Question waiting for answer')
      // Simulate Read Aloud taking over via speechController.
      const fakeSynthesize = () => new Promise(() => {})
      speechController.toggleMessage({ key: 'msg-r8', text: 'Read aloud', synthesizeSpeech: fakeSynthesize, prefs: { deepseekServices: { tts: 'deepseek' } } })
      sock.onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
      await tick()
      assert.equal(sock.sent.some(m => m.clientContent), false, 'queued update must wait while suspended by Read Aloud')
      // Stop Read Aloud so Live resumes: stranded update must drain immediately.
      speechController.stop()
      assert.equal(
        sock.sent.some(m => m.clientContent?.turns?.[0]?.parts?.[0]?.text?.includes('Question waiting for answer')),
        true,
        'Read Aloud resume must drain queued Gemini work prompt',
      )
      session.stop()
    }

    // 5b. Gemini PTT flush before activityEnd on BOTH mute() and Read Aloud onSuspend().
    for (const trigger of ['mute', 'readAloud']) {
      const { session, sock } = await startGemini('ptt')
      assert.equal(session.beginPushToTalk(), true)
      sock.sent.length = 0
      // Feed 512 samples (32ms @ 16kHz, below the 60ms chunk threshold so it stays buffered).
      const halfChunk = new Float32Array(512).fill(0.25)
      lastProcessor.onaudioprocess({ inputBuffer: { getChannelData: () => halfChunk } })
      assert.equal(sock.sent.length, 0, '32ms of PCM should remain buffered until flush')

      if (trigger === 'mute') {
        session.mute()
      } else {
        const fakeSynthesize = () => new Promise(() => {})
        speechController.toggleMessage({ key: 'msg-r8-ptt', text: 'Read aloud', synthesizeSpeech: fakeSynthesize, prefs: { deepseekServices: { tts: 'deepseek' } } })
      }
      const mediaIdx = sock.sent.findIndex(m => Array.isArray(m.realtimeInput?.mediaChunks))
      const endIdx = sock.sent.findIndex(m => m.realtimeInput?.activityEnd !== undefined)
      assert.ok(mediaIdx >= 0, `${trigger}: final buffered PCM frame must be flushed before closing PTT`)
      assert.ok(endIdx > mediaIdx, `${trigger}: final PCM frame must precede activityEnd`)
      speechController.stop()
      session.stop()
    }
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    globalThis.Audio = prevAudio
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
  }

  // 6. VoiceSettingsPage onSelectAsr('deepseek') from mode='auto' rolls back auto mode on
  //    setVoiceConfig failure and on mid-flight unmount without ever enabling deepseekServices.asr.
  const { runInNewContext } = await import('node:vm')
  const { fileURLToPath } = await import('node:url')
  const { build } = await import('esbuild')
  const vsBundle = await build({
    stdin: {
      contents: "export { VoiceSettingsPage } from './src/client/voice-settings.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const runVsScenario = async ({ configureImpl, setVoiceConfigImpl, unmountMidFlight = false }) => {
    const hookSlots = []
    const effects = []
    let hookCursor = 0
    const fakeReact = {
      Fragment: Symbol('Fragment'),
      createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
      createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
      useContext: ctx => ctx.value,
      useCallback: fn => fn,
      useId: () => 'id',
      useSyncExternalStore: (_sub, get) => get(),
      useState(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { v: typeof initial === 'function' ? initial() : initial }
        const slot = hookSlots[i]
        return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
      },
      useRef(initial) {
        const i = hookCursor++
        if (hookSlots[i] === undefined) hookSlots[i] = { current: initial }
        return hookSlots[i]
      },
      useMemo: make => make(),
      useEffect(fn, deps) {
        const i = hookCursor++
        const prev = hookSlots[i]
        const changed = !prev || !deps || !prev.deps || deps.some((d, idx) => d !== prev.deps[idx])
        hookSlots[i] = { deps, cleanup: prev?.cleanup }
        if (changed) effects.push({ i, fn })
      },
      useLayoutEffect(fn, deps) { return fakeReact.useEffect(fn, deps) },
    }
    const vmMod = { exports: {} }
    runInNewContext(vsBundle.outputFiles[0].text, {
      module: vmMod,
      exports: vmMod.exports,
      Promise,
      AbortController,
      AbortSignal,
      setTimeout,
      clearTimeout,
      require: name => (name === 'react'
        ? fakeReact
        : name === 'react-dom'
          ? { createPortal: node => node }
          : { MarkdownText: () => null }),
    })
    const walk = (node, hit = []) => {
      if (!node || typeof node !== 'object') return hit
      if (Array.isArray(node)) { for (const child of node) walk(child, hit); return hit }
      hit.push(node)
      if (node.props?.children) walk(node.props.children, hit)
      return hit
    }
    const dsCalls = []
    const configCalls = []
    const voiceConfigCalls = []
    let releaseConfigure = null
    const props = {
      roster: { prefs: { voice: { asrEngine: 'auto' }, deepseekServices: { asr: false } } },
      actions: {
        voiceStatus: async () => ({
          prefs: { asrEngine: 'auto', ttsEngine: 'system', ttsVoice: '', ttsRate: 1, liveEngine: 'cascade', liveInputMode: 'vad', liveTransport: 'auto', openaiRealtimeVoice: 'verse', geminiRealtimeVoice: 'Aoede' },
          asr: { local: { available: true, ready: false }, deepseek: { available: true, configured: true, enabled: false, ready: true }, openai: { available: true, configured: false } },
          tts: { system: { available: true, configured: true }, deepseek: { available: true, configured: false }, openai: { available: true, configured: false } },
          realtime: { wsRelay: true, openai: { configured: false }, gemini: { configured: false } },
        }),
        setDeepseekServices: async (patch) => { dsCalls.push(patch) },
        setVoiceConfig: async (patch) => { voiceConfigCalls.push(patch); return setVoiceConfigImpl(patch) },
        speech: () => ({
          catalog: async () => ({
            ok: true,
            value: {
              selection: { mode: 'auto', providerId: null, language: 'auto' },
              providers: [
                { id: 'sensevoice-local', location: 'host-local', preparation: { phase: 'unprepared' } },
                { id: 'deepseek-asr', location: 'cloud' },
              ],
            },
          }),
          configure: async (req) => {
            configCalls.push(req)
            if (unmountMidFlight && configCalls.length === 1) {
              await new Promise((resolve) => { releaseConfigure = resolve })
            }
            return configureImpl(req, configCalls.length)
          },
        }),
      },
      run: p => p.then(() => true, () => false),
      Section: ({ children }) => fakeReact.createElement('section', null, children),
      Row: ({ children }) => fakeReact.createElement('div', null, children),
      Segmented: ({ children }) => fakeReact.createElement('div', null, children),
      SelectMenu: () => fakeReact.createElement('select', null),
    }
    const render = () => {
      hookCursor = 0
      const tree = vmMod.exports.VoiceSettingsPage(props)
      while (effects.length > 0) {
        const { i, fn } = effects.shift()
        const cleanup = fn()
        hookSlots[i].cleanup = typeof cleanup === 'function' ? cleanup : null
      }
      return tree
    }
    const unmount = () => {
      for (const slot of hookSlots) slot?.cleanup?.()
    }
    render()
    await tick()
    const tree = render()
    const formNode = walk(tree).find(n => typeof n?.props?.onSelectAsr === 'function')
    const pending = formNode.props.onSelectAsr('deepseek')
    if (unmountMidFlight) {
      await tick()
      unmount()
      releaseConfigure?.()
    }
    await pending
    return { dsCalls, configCalls, voiceConfigCalls }
  }

  // 6a: speech.configure fails -> deepseekServices.asr untouched, setVoiceConfig not called.
  const rFailCfg = await runVsScenario({
    configureImpl: () => ({ ok: false, error: { message: 'busy' } }),
    setVoiceConfigImpl: () => ({ ok: true }),
  })
  assert.deepEqual(rFailCfg.dsCalls, [])
  assert.deepEqual(rFailCfg.voiceConfigCalls, [])

  // 6b: setVoiceConfig fails after mode='auto' -> rollback tries { mode: 'auto' } then falls back to { providerId: null }.
  const rFailSave = await runVsScenario({
    configureImpl: (req, n) => (n === 2 && req.mode === 'auto' ? { ok: false } : { ok: true }),
    setVoiceConfigImpl: () => { throw new Error('disk full') },
  })
  assert.deepEqual(rFailSave.dsCalls, [])
  assert.deepEqual(JSON.parse(JSON.stringify(rFailSave.configCalls)), [
    { providerId: 'deepseek-asr', language: 'auto' },
    { mode: 'auto', language: 'auto' },
    { providerId: null, language: 'auto' },
  ])

  // 6c: unmount mid-flight -> deepseekServices.asr untouched, setVoiceConfig not called, auto mode rolled back.
  const rUnmount = await runVsScenario({
    configureImpl: () => ({ ok: true }),
    setVoiceConfigImpl: () => ({ ok: true }),
    unmountMidFlight: true,
  })
  assert.deepEqual(rUnmount.dsCalls, [])
  assert.deepEqual(rUnmount.voiceConfigCalls, [])
  assert.deepEqual(JSON.parse(JSON.stringify(rUnmount.configCalls)), [
    { providerId: 'deepseek-asr', language: 'auto' },
    { mode: 'auto', language: 'auto' },
  ])

  // 7. LiveVoicePod resets pttActiveRef/pttActive when phase enters muted/connecting while pointer PTT is held.
  const podBundle = await build({
    stdin: {
      contents: "export { LiveVoicePod } from './src/client/voice.js'",
      resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const podHooks = []
  const podEffects = []
  let podCursor = 0
  const podReact = {
    Fragment: Symbol('Fragment'),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    createContext: initial => ({ value: initial, Provider: ({ children }) => children }),
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useId: () => 'id',
    useSyncExternalStore: (_sub, get) => get(),
    useState(initial) {
      const i = podCursor++
      if (podHooks[i] === undefined) podHooks[i] = { v: typeof initial === 'function' ? initial() : initial }
      const slot = podHooks[i]
      return [slot.v, v => { slot.v = typeof v === 'function' ? v(slot.v) : v }]
    },
    useRef(initial) {
      const i = podCursor++
      if (podHooks[i] === undefined) podHooks[i] = { current: initial }
      return podHooks[i]
    },
    useMemo: make => make(),
    useEffect(fn, deps) {
      const i = podCursor++
      const prev = podHooks[i]
      const changed = !prev?.fn || !deps || !prev.deps || deps.length !== prev.deps.length || deps.some((d, idx) => d !== prev.deps[idx])
      podHooks[i] = { deps, fn, cleanup: prev?.cleanup, pending: changed }
      if (changed) podEffects.push(i)
    },
    useLayoutEffect(fn, deps) { return podReact.useEffect(fn, deps) },
    cloneElement: (el, props, ...children) => ({ ...el, props: { ...props, ...props, children } }),
    isValidElement: el => el !== null && typeof el === 'object',
  }
  const podSockets = []
  class PodFakeWs {
    constructor(url) {
      this.url = url
      this.readyState = 1
      this.sent = []
      podSockets.push(this)
      queueMicrotask(() => this.onopen?.())
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.readyState = 3 }
  }
  const podMod = { exports: {} }
  runInNewContext(podBundle.outputFiles[0].text, {
    module: podMod,
    exports: podMod.exports,
    Promise,
    AbortController,
    AbortSignal,
    setTimeout,
    clearTimeout,
    queueMicrotask,
    performance,
    navigator: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stop() {} }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
    window: {
      location: { protocol: 'http:', host: '127.0.0.1:4123', origin: 'http://127.0.0.1:4123' },
      addEventListener() {},
      removeEventListener() {},
    },
    Audio: class { constructor() { this.muted = false } play() { return Promise.resolve() } pause() {} },
    AudioContext: class {
      constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
      close() { return Promise.resolve() }
    },
    WebSocket: PodFakeWs,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame() {},
    require: name => (name === 'react'
      ? podReact
      : name === 'react-dom'
        ? { createPortal: node => node, flushSync: fn => fn() }
        : { MarkdownText: () => null, writeClipboard: async () => {} }),
  })
  const walkPod = (node, hit = []) => {
    if (!node || typeof node !== 'object') return hit
    if (Array.isArray(node)) { for (const child of node) walkPod(child, hit); return hit }
    hit.push(node)
    if (node.props?.action) walkPod(node.props.action, hit)
    if (node.props?.panel) walkPod(node.props.panel, hit)
    if (node.props?.children) walkPod(node.props.children, hit)
    return hit
  }
  const podActions = {
    liveRealtimeStatus: async () => ({ wsRelay: true, providers: { openai: { configured: false }, gemini: { configured: true } } }),
    createRealtimeSession: async () => ({
      provider: 'gemini',
      transport: 'ws',
      relayPath: LIVE_REALTIME_WS_ROUTE,
      ticket: 't-pod',
      model: 'models/gemini-2.5-flash-native-audio-preview-12-2025',
      voice: 'Aoede',
      instructions: 'hi',
    }),
  }
  const renderPod = () => {
    podCursor = 0
    const tree = podMod.exports.LiveVoicePod({
      sessionId: 'b1',
      open: true,
      roster: { prefs: { voice: { liveEngine: 'gemini', liveInputMode: 'ptt' } } },
      actions: podActions,
    })
    while (podEffects.length > 0) {
      const i = podEffects.shift()
      const slot = podHooks[i]
      if (!slot?.pending) continue
      slot.pending = false
      slot.cleanup?.()
      const cleanup = slot.fn()
      slot.cleanup = typeof cleanup === 'function' ? cleanup : null
    }
    return tree
  }
  renderPod()
  await tick()
  renderPod()
  await tick()
  const sock1 = podSockets.at(-1)
  sock1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
  await tick()
  const treeListening = renderPod()
  const pttBtn1 = walkPod(treeListening).find(n => n?.props && Object.hasOwn(n.props, 'data-live-ptt-btn'))
  assert.ok(pttBtn1, 'PTT button must render while listening in PTT mode')
  // Press PTT button with pointer (no pointerUp will fire because disconnect unmounts the button).
  pttBtn1.props.onPointerDown({ stopPropagation() {}, pointerId: 1, currentTarget: {} })
  assert.equal(sock1.sent.some(m => m.realtimeInput?.activityStart !== undefined), true, 'initial PTT press must send activityStart')

  // Simulate abrupt socket disconnect -> phase enters 'muted' and unmounts PTT button.
  sock1.onclose?.()
  await tick()
  const treeMuted = renderPod()
  assert.equal(walkPod(treeMuted).find(n => n?.props && Object.hasOwn(n.props, 'data-live-ptt-btn')), undefined, 'PTT button unmounts on disconnect')

  // Reconnect via Unmute button -> new socket connects -> PTT must NOT be stuck from prior unmount.
  const unmuteBtn = walkPod(treeMuted).find(n => n?.props?.['aria-label'] === 'Unmute microphone')
  assert.ok(unmuteBtn, 'Unmute button must be rendered when muted')
  unmuteBtn.props.onClick({ stopPropagation() {} })
  await tick()
  const sock2 = podSockets.at(-1)
  assert.notEqual(sock2, sock1, 'unmuting after disconnect must establish a fresh socket')
  sock2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
  await tick()
  const treeReconnected = renderPod()
  const pttBtn2 = walkPod(treeReconnected).find(n => n?.props && Object.hasOwn(n.props, 'data-live-ptt-btn'))
  assert.ok(pttBtn2, 'PTT button must return after reconnect')
  assert.equal(pttBtn2.props['aria-pressed'], false, 'PTT button must NOT stay pressed after disconnect unmount')
  pttBtn2.props.onPointerDown({ stopPropagation() {}, pointerId: 2, currentTarget: {} })
  assert.equal(sock2.sent.some(m => m.realtimeInput?.activityStart !== undefined), true, 'PTT press after reconnect must NOT be blocked by stuck pttActiveRef')
  for (const slot of podHooks) slot?.cleanup?.()
})
