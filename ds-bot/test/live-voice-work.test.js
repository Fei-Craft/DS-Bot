import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createSentenceSplitter,
  createSpeechPlayer,
  createStreamingSpeechQueue,
  detectSpeechLang,
  plainSpeakableText,
  speechController,
} from '../src/client/speech-playback.js'
import {
  createAdaptiveVad,
  createPcmRingBuffer,
  decodePcm16ToFloat32,
  downsampleTo16k,
  encodePcm16,
  isLikelyEcho,
} from '../src/client/live/audio-engine.js'
import { buildLiveContextPayload, collectWorkspaceContext, isSameLiveTarget, resolveRosterBot } from '../src/client/live/context-collector.js'
import { createCascadeLiveSession } from '../src/client/live/cascade-session.js'
import { createRealtimeLiveSession } from '../src/client/live/realtime-session.js'
import { stripHeader, stripLiveVoiceHeader } from '../src/client/text.js'
import { formatLiveContextHeader, liveVoiceRoutes } from '../src/host/live-realtime.js'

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
      if (url.includes('/v1/realtime/sessions')) {
        return { ok: true, status: 200, json: async () => ({ client_secret: { value: 'eph-oai-sdp', expires_at: 999999 } }) }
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

  // Opening a Side App file tab from a hidden group member worker Session stores it under room.id.
  const memberSessionWs = collectWorkspaceContext({
    sessionId: 'g-member-a',
    roster: {
      byId: {},
      roomsById: { 'room-1': { id: 'room-1', name: 'Shipped', memberSessions: { a: 'g-member-a' }, parts: ['g-member-a'] } },
      rooms: [{ id: 'room-1', name: 'Shipped', memberSessions: { a: 'g-member-a' }, parts: ['g-member-a'] }],
    },
    ui: {
      details: 'g-member-a',
      view: 'office',
      fileTab: 'office\u0000ws\u0000docs/spec.md',
      fileTabs: {
        'room-1': [{ key: 'office\u0000ws\u0000docs/spec.md', app: 'office', displayPath: 'docs/spec.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(memberSessionWs.tab, 'office')
  assert.equal(memberSessionWs.filePath, 'docs/spec.md')
  assert.equal(memberSessionWs.label, 'spec.md')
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
