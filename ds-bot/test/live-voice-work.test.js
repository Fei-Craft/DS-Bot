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
import { LIVE_VOICE_HEADER_RE, stripLiveVoiceHeader as sharedStripLiveVoiceHeader } from '../src/shared/live-voice-header.js'
import { formatLiveContextHeader, liveVoiceRoutes } from '../src/host/live-realtime.js'
import { roomItems } from '../src/host/mobile.js'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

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
    ui: { details: 'b1', view: 'workspace', rightPanel: { active: 'preview', activePreview: 'p1', previews: { p1: { path: '/repo/src/app.js', line: 42, botId: 'b1', sessionId: 'b1' } } } },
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
  const panelEl = {
    getAttribute: () => null,
    closest: sel => (sel.split(',').some(s => s.trim() === '.bt-panel') ? panelEl : null),
  }
  const textNode = { parentElement: panelEl }
  let includeNodes = true
  globalThis.window = {
    getSelection: () => (includeNodes
      ? { isCollapsed: false, anchorNode: textNode, focusNode: textNode, toString: () => selectedText }
      : { toString: () => selectedText }),
  }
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

    // Highlighting text inside the right panel is immediately picked up on the next collection.
    selectedText = 'highlighted error message'
    const ws2 = collectWorkspaceContext({ ui })
    assert.equal(ws2.selection, 'highlighted error message')

    // Missing DOM endpoints fail closed so unverified selections never leak.
    includeNodes = false
    const ws3 = collectWorkspaceContext({ ui })
    assert.equal(ws3.selection, undefined)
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

test('P1-06: liveVoiceRoutes cross-provider isolation reads nativeAuth.env (array & string) + defaultApiKeyEnv and checks GOOGLE_GEMINI_BASE_URL', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') {
          return {
            describe: async k => {
              const v = creds[k]
              if (!v) return { configured: false }
              return typeof v === 'string' ? { configured: true, source: 'file' } : { configured: true, ...v }
            },
            resolve: async k => {
              const v = creds[k]
              if (!v) return undefined
              return typeof v === 'string' ? { value: v, source: 'file' } : v
            },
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

  // 1. Third-party gateway declaring nativeAuth.env as an array blocks OPENAI_API_KEY even without profile.apiKeyEnv or defaultApiKeyEnv.
  const nativeArrayBlocked = liveVoiceRoutes(makeRt({
    providers: [{
      provider: 'corp-openai-proxy',
      settingsNs: 'llm',
      settingsPath: ['corp'],
      nativeAuth: { env: ['OPENAI_API_KEY'] },
      defaultBaseURL: 'https://corp-proxy.example.com/v1',
    }],
    creds: { OPENAI_API_KEY: 'sk-corp-gw' },
  }))
  const arrayStatus = await nativeArrayBlocked['live-realtime-status'].handler({})
  assert.equal(arrayStatus.providers.openai.configured, false)
  assert.match(arrayStatus.providers.openai.reason, /corp-openai-proxy/)

  // 2. Third-party gateway declaring nativeAuth.env as a string blocks GEMINI_API_KEY while leaving unshared GOOGLE_API_KEY usable.
  const nativeStringBlocked = liveVoiceRoutes(makeRt({
    providers: [{
      provider: 'corp-gemini-proxy',
      settingsNs: 'llm',
      settingsPath: ['corpGem'],
      nativeAuth: { env: 'GEMINI_API_KEY' },
      defaultBaseURL: 'https://gemini-proxy.example.com/v1',
    }],
    creds: { GEMINI_API_KEY: 'gm-corp-gw' },
  }))
  const stringStatus = await nativeStringBlocked['live-realtime-status'].handler({})
  assert.equal(stringStatus.providers.gemini.configured, false)

  // 3. Third-party gateway declaring defaultApiKeyEnv also stays blocked.
  const defaultEnvBlocked = liveVoiceRoutes(makeRt({
    providers: [{
      provider: 'legacy-gw',
      settingsNs: 'llm',
      settingsPath: ['legacy'],
      defaultApiKeyEnv: 'OPENAI_API_KEY',
      defaultBaseURL: 'https://legacy-gw.example.com/v1',
    }],
    creds: { OPENAI_API_KEY: 'sk-legacy-gw' },
  }))
  assert.equal((await defaultEnvBlocked['live-realtime-status'].handler({})).providers.openai.configured, false)

  // 4. GOOGLE_GEMINI_BASE_URL env blocks Gemini Realtime even when no provider entry declares baseURLEnv.
  const googleBaseBlocked = liveVoiceRoutes(makeRt({
    creds: { GEMINI_API_KEY: { value: 'gm-gw-env', source: 'env' }, GOOGLE_API_KEY: { value: 'gg-gw-env', source: 'env' } },
    env: { GOOGLE_GEMINI_BASE_URL: 'https://gemini-gw.corp.example/v1beta' },
  }))
  const googleBaseStatus = await googleBaseBlocked['live-realtime-status'].handler({})
  assert.equal(googleBaseStatus.providers.gemini.configured, false)
  assert.match(googleBaseStatus.providers.gemini.reason, /GOOGLE_GEMINI_BASE_URL/)
})

test('P1-07: collectWorkspaceContext enforces Bot and Private Bot isolation across fileTabs, rightPanel, and POSIX/Windows workDirs', () => {
  const roster = {
    bots: [
      { id: 'bot-a', sessionId: 'bot-a:part2', parts: ['bot-a', 'bot-a:part2'], name: 'Public', workDir: '/work/public' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/work/private', extraDirs: ['/vault/secrets'] },
      { id: 'bot-win-priv', sessionId: 'bot-win-priv', name: 'WinPriv', private: true, workDir: 'C:\\Users\\Alice\\PrivateBot' },
      { id: 'bot-unc-priv', sessionId: 'bot-unc-priv', name: 'UncPriv', private: true, workDir: '\\\\Server\\Share\\PrivDir' },
    ],
    byId: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a:part2', parts: ['bot-a', 'bot-a:part2'], name: 'Public', workDir: '/work/public' },
      'bot-a:part2': { id: 'bot-a', sessionId: 'bot-a:part2', parts: ['bot-a', 'bot-a:part2'], name: 'Public', workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Private', private: true, workDir: '/work/private', extraDirs: ['/vault/secrets'] },
      'bot-win-priv': { id: 'bot-win-priv', sessionId: 'bot-win-priv', name: 'WinPriv', private: true, workDir: 'C:\\Users\\Alice\\PrivateBot' },
      'bot-unc-priv': { id: 'bot-unc-priv', sessionId: 'bot-unc-priv', name: 'UncPriv', private: true, workDir: '\\\\Server\\Share\\PrivDir' },
    },
  }

  // 1. fileTabs: ui.details pointing at Private Bot must NEVER leak its fileTab or browser page into Public Bot's live session.
  const leakedFileTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-priv',
      view: 'office',
      fileTab: 'office\u0000ws\u0000payroll.xlsx',
      fileTabs: {
        'bot-priv': [{ key: 'office\u0000ws\u0000payroll.xlsx', app: 'office', displayPath: '/work/private/payroll.xlsx' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(leakedFileTab, null)

  // Same Bot's own fileTab (via part rollover id) still works, including when ui.details is boolean true.
  const ownFileTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'office',
      fileTab: 'office\u0000ws\u0000readme.md',
      fileTabs: {
        'bot-a': [{ key: 'office\u0000ws\u0000readme.md', app: 'office', displayPath: '/work/public/readme.md' }],
      },
    },
    panelVisible: true,
  })
  assert.equal(ownFileTab?.filePath, '/work/public/readme.md')

  const boolDetailsFileTab = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: true,
      view: 'files',
      fileTab: 'k1',
      fileTabs: {
        'bot-a': [{ key: 'k1', app: 'files', path: '/work/public/a.js' }],
      },
    },
  })
  assert.equal(boolDetailsFileTab?.filePath, '/work/public/a.js')
  assert.equal(boolDetailsFileTab?.tab, 'files')

  // 2. Desktop rightPanel: entry.botId / entry.sessionId belonging to another Bot is rejected.
  const foreignBotEntry = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:/shared/notes.md',
        previews: {
          'preview:/shared/notes.md': { path: '/shared/notes.md', botId: 'bot-priv', sessionId: 'bot-priv', line: 5 },
        },
      },
    },
    panelVisible: true,
  })
  assert.equal(foreignBotEntry, null)

  const foreignSessionFallback = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview',
        file: '/shared/notes.md',
        fileSessionId: 'bot-priv',
      },
    },
    panelVisible: true,
  })
  assert.equal(foreignSessionFallback, null)

  // 3. Desktop rightPanel: file inside another Private Bot's workDir or extraDirs (even without botId/sessionId) is rejected.
  for (const blocked of [
    { path: '/work/private/secret.txt' },
    { path: '/work/public/../private/secret.txt' },
    { path: 'sub/secret.txt', root: '/work/private' },
    { path: '/vault/secrets/keys.json' },
    { path: 'C:\\Users\\Alice\\PrivateBot\\diary.md' },
    { path: 'c:/users/alice/privatebot/sub/diary.md' },
    { path: '\\\\?\\C:\\Users\\Alice\\PrivateBot\\diary.md' },
    { path: '\\\\server\\share\\privdir\\notes.txt' },
  ]) {
    const res = collectWorkspaceContext({
      sessionId: 'bot-a:part2',
      roster,
      ui: {
        details: 'bot-a',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:p1',
          previews: { 'preview:p1': { ...blocked, line: 3 } },
        },
      },
      panelVisible: true,
    })
    assert.equal(res, null, `must reject private path ${JSON.stringify(blocked)}`)
  }

  // 4. Sibling path prefix boundary must NOT false-positive on POSIX or Windows.
  for (const allowedPath of ['/work/private-other/public.md', 'C:\\Users\\Alice\\PrivateBot2\\ok.md']) {
    const res = collectWorkspaceContext({
      sessionId: 'bot-a:part2',
      roster,
      ui: {
        details: 'bot-a',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:p1',
          previews: { 'preview:p1': { path: allowedPath, line: 7, botId: 'bot-a' } },
        },
      },
      panelVisible: true,
    })
    assert.equal(res?.filePath, allowedPath, `sibling prefix ${allowedPath} must stay allowed`)
  }

  // 5. Private Bot's OWN Live voice session CAN see its own workDir, while still rejecting another Private Bot's workDir.
  const ownPrivate = collectWorkspaceContext({
    sessionId: 'bot-priv',
    roster,
    ui: {
      details: 'bot-priv',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:p1',
        previews: { 'preview:p1': { path: '/work/private/own.md', botId: 'bot-priv', line: 10 } },
      },
    },
    panelVisible: true,
  })
  assert.equal(ownPrivate?.filePath, '/work/private/own.md')

  const crossPrivate = collectWorkspaceContext({
    sessionId: 'bot-priv',
    roster,
    ui: {
      details: 'bot-priv',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:p1',
        previews: { 'preview:p1': { path: 'C:\\Users\\Alice\\PrivateBot\\other.md', line: 2 } },
      },
    },
    panelVisible: true,
  })
  assert.equal(crossPrivate, null)

  // 6. Relative preview & fileTab paths with root:null resolve against owning Bot workDir
  //    and fail closed when no base root can be resolved while any other Private Bot exists.
  const nestedRoster = {
    bots: [
      { id: 'bot-pub', sessionId: 'bot-pub', name: 'Pub', workDir: '/work' },
      { id: 'bot-noroot', sessionId: 'bot-noroot', name: 'NoRoot' },
      { id: 'bot-priv', sessionId: 'bot-priv', name: 'Priv', private: true, workDir: '/work/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', sessionId: 'bot-pub', name: 'Pub', workDir: '/work' },
      'bot-noroot': { id: 'bot-noroot', sessionId: 'bot-noroot', name: 'NoRoot' },
      'bot-priv': { id: 'bot-priv', sessionId: 'bot-priv', name: 'Priv', private: true, workDir: '/work/private' },
    },
  }
  const relNestedBlocked = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster: nestedRoster,
    ui: {
      details: 'bot-pub',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel1',
        previews: { 'preview:rel1': { path: 'private/secret.md', root: null, botId: 'bot-pub', sessionId: 'bot-pub' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relNestedBlocked, null, 'relative path under parent workDir pointing into nested Private Bot workDir must be blocked')

  const relTraversalBlocked = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel2',
        previews: { 'preview:rel2': { path: '../private/secret.md', root: null, botId: 'bot-a', sessionId: 'bot-a' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relTraversalBlocked, null, 'relative ../ traversal into Private Bot workDir with root:null must be blocked')

  const relFileTabBlocked = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'files',
      fileTab: 'k-rel',
      fileTabs: {
        'bot-a': [{ key: 'k-rel', app: 'files', path: '../private/secret.md', root: null }],
      },
    },
    panelVisible: true,
  })
  assert.equal(relFileTabBlocked, null, 'fileTabs relative traversal into Private Bot workDir with root:null must be blocked')

  const relSafeAllowed = collectWorkspaceContext({
    sessionId: 'bot-a:part2',
    roster,
    ui: {
      details: 'bot-a',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel-ok',
        previews: { 'preview:rel-ok': { path: 'src/app.js', root: null, botId: 'bot-a', sessionId: 'bot-a' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relSafeAllowed?.filePath, 'src/app.js', 'safe relative path inside target workDir stays allowed')

  const relNoRootFailClosed = collectWorkspaceContext({
    sessionId: 'bot-noroot',
    roster: nestedRoster,
    ui: {
      details: 'bot-noroot',
      view: 'workspace',
      rightPanel: {
        tab: 'preview:rel-unknown',
        previews: { 'preview:rel-unknown': { path: 'notes.md', root: null, botId: 'bot-noroot', sessionId: 'bot-noroot' } },
      },
    },
    panelVisible: true,
  })
  assert.equal(relNoRootFailClosed, null, 'relative path with unresolvable null root must fail closed when a Private Bot exists')
})

test('P1-23: shared stripLiveVoiceHeader strips Live voice headers across host displayItems, previewText, roomItems, and omits shifted mentionRefs', async (t) => {
  assert.strictEqual(stripLiveVoiceHeader, sharedStripLiveVoiceHeader)
  const header = formatLiveContextHeader({
    active: true,
    workspace: { filePath: '/repo/src/app.js', line: 42 },
  })
  assert.equal(LIVE_VOICE_HEADER_RE.test(header), true)
  assert.equal(sharedStripLiveVoiceHeader(`${header}Check @Chief please`), 'Check @Chief please')

  // Host roomItems() strips Live voice header and drops stale mentionRefs while keeping normal mentionRefs intact.
  const { items } = roomItems([
    {
      seq: 1,
      time: 100,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: `${header}Hi @Chief` }],
      },
    },
    {
      seq: 2,
      time: 200,
      type: 'user/message',
      data: {
        source: { kind: 'user' },
        content: [{ type: 'text', text: 'Plain @Chief' }],
      },
    },
  ], () => [], 1, seq => [{ start: seq === 1 ? header.length + 3 : 6, end: seq === 1 ? header.length + 9 : 12, botId: 'b1' }])
  assert.equal(items[0].text, 'Hi @Chief')
  assert.equal(items[0].mentionRefs, undefined, 'shifted mentionRefs must be omitted when header is stripped')
  assert.equal(items[1].text, 'Plain @Chief')
  assert.deepEqual(items[1].mentionRefs, [{ start: 6, end: 12, botId: 'b1' }])

  // Full host parts.js displayItems / chat / earlier / chatTail previewText integration.
  const home = mkdtempSync(join(tmpdir(), 'dsb-live-hdr-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: { b1: { id: 'b1', sessionId: 'b1-p2', segments: [{ sessionId: 'b1-p1', endedAt: 1500 }], name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const ctx = fakeContext()
  ctx.workspaceRegistry = { get: () => undefined, list: () => [] }
  const pagesBySession = {
    'b1-p1': [{
      event: {
        seq: 1,
        time: 1000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${header}Earlier @Chief question` }] },
      },
    }],
    'b1-p2': [{
      event: {
        seq: 1,
        time: 2000,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `${header}Current voice prompt` }] },
      },
    }],
  }
  ctx.sessionController = {
    page: async ({ address }) => ({ records: pagesBySession[address.sessionId] ?? [], hasMore: false }),
  }
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
  const rt = apply(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const callApi = async (endpoint, payload) => (await (await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json())

  const chatRes = await callApi('chat', { botId: 'b1' })
  assert.equal(chatRes.ok, true)
  const currentUser = chatRes.value.items.find(i => i.kind === 'user')
  assert.equal(currentUser?.text, 'Current voice prompt')
  assert.equal(currentUser?.text.includes('[Live voice'), false)

  const earlierRes = await callApi('earlier', { sessionId: 'b1-p2' })
  assert.equal(earlierRes.ok, true)
  const earlierUser = earlierRes.value.items.find(i => i.kind === 'user')
  assert.equal(earlierUser?.text, 'Earlier @Chief question')
  assert.equal(earlierUser?.mentionRefs, undefined)

  // chatTail / previewText must also strip the Live voice header.
  rt.chatTail('b1-p2')
  for (let i = 0; i < 40 && !rt.chatTail('b1-p2'); i += 1) await tick()
  assert.equal(rt.chatTail('b1-p2')?.preview, 'Current voice prompt')
})

test('P1-24: streaming TTS strips unclosed images/tables, recovers on shrunk cleaned text, and settled message reads missed tail via spokenSoFar()', async () => {
  // 1. plainSpeakableText strips unclosed trailing images & table rows while preserving inline pipes.
  assert.equal(plainSpeakableText('Intro.\n![Arch diagram](https://example.com/a.png'), 'Intro.')
  assert.equal(plainSpeakableText('Intro.\n![Arch'), 'Intro.')
  assert.equal(plainSpeakableText('Summary:\n| Col A. | Col B'), 'Summary:')
  assert.equal(plainSpeakableText('Summary:\n  | Col A. | Col B'), 'Summary:')
  assert.equal(plainSpeakableText('Use A | B in bash.'), 'Use A B in bash.')

  // 2. Streaming Markdown image closing mid-stream emits NO '!' noise and never swallows following sentences.
  const imgSplitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(imgSplitter.push('Here is the result.\n![Diagram!](https://example.com/a.png'), ['Here is the result.'])
  assert.deepEqual(imgSplitter.push('Here is the result.\n![Diagram!](https://example.com/a.png)\nAll tests passed!'), ['All tests passed!'])
  assert.deepEqual(imgSplitter.flush(), [])
  assert.equal(imgSplitter.spokenSoFar(), 'Here is the result. All tests passed!')

  // 3. Streaming Markdown table closing mid-stream emits NO 'Col A.' noise and never swallows following sentences.
  const tblSplitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(tblSplitter.push('Summary ready.\n| Col A. | Col B'), ['Summary ready.'])
  assert.deepEqual(tblSplitter.push('Summary ready.\n| Col A. | Col B |\n|---|---|\n| 1 | 2 |\nEverything looks green. '), ['Everything looks green.'])
  assert.deepEqual(tblSplitter.flush(), [])
  assert.equal(tblSplitter.spokenSoFar(), 'Summary ready. Everything looks green.')

  // 4. Shrinking cleaned text (multi-line unclosed image closing later) never locks out subsequent sentences.
  const shrinkSplitter = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(shrinkSplitter.push('Intro.\n![Line one.\nLine two'), ['Intro.', '!', '[Line one.'])
  // Image closes with no next sentence yet -> cleaned shrinks back to ['Intro.'].
  assert.deepEqual(shrinkSplitter.push('Intro.\n![Line one.\nLine two](https://example.com/x.png)'), [])
  // Next sentence arrives -> MUST emit instead of being permanently silenced!
  assert.deepEqual(shrinkSplitter.push('Intro.\n![Line one.\nLine two](https://example.com/x.png)\nFinal verdict!'), ['Final verdict!'])
  assert.deepEqual(shrinkSplitter.flush(), [])

  // 5. Cascade session: phase==='end' uses splitter.spokenSoFar(), does NOT double-speak multi-paragraph/CJK replies,
  //    AND reads any sentence missed before stream end when settled message arrives.
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  class FakeRecognition { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'zh-CN' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-p124',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // Multi-paragraph & CJK stream must NOT double-speak on settled message.
    emit('stream', { sessionId: 'b-p124', attemptId: 'cjk-1', phase: 'start' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'cjk-1', text: '第一句。\n\n第二句。' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'cjk-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['第一句。', '第二句。'])
    emit('message', { sessionId: 'b-p124', item: { kind: 'bot', seq: 10, text: '第一句。\n\n第二句。' } })
    await tick()
    assert.deepEqual(spoken, ['第一句。', '第二句。'], 'settled multi-paragraph CJK reply must not double-speak')
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }

    // Stream truncated before an unclosed image closed: phase==='end' records only spokenSoFar() ('Intro.'),
    // so settled message reads the missing 'After image.' cleanly.
    spoken.length = 0
    emit('stream', { sessionId: 'b-p124', attemptId: 'img-1', phase: 'start' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'img-1', text: 'Intro.\n![chart](https://x/a.png' })
    emit('stream', { sessionId: 'b-p124', attemptId: 'img-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Intro.'])
    emit('message', { sessionId: 'b-p124', item: { kind: 'bot', seq: 11, text: 'Intro.\n![chart](https://x/a.png)\nAfter image.' } })
    await tick()
    assert.deepEqual(spoken, ['Intro.', 'After image.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('P1-25: Realtime session enforces connect/setupComplete timeouts, tears down on dc.onclose/onerror, wraps send errors, and falls back in peer.ontrack', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevWin = globalThis.window
  const prevAudioCtx = globalThis.AudioContext
  const prevRtc = globalThis.RTCPeerConnection
  const prevWs = globalThis.WebSocket
  const prevMediaStream = globalThis.MediaStream
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  globalThis.window = {}
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  const stoppedTracks = []
  Object.defineProperty(globalThis, 'navigator', {
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          const track = { enabled: true, stopped: false, stop() { this.stopped = true; stoppedTracks.push(this) } }
          return { getTracks: () => [track], getAudioTracks: () => [track] }
        },
      },
    },
    configurable: true,
  })
  let startedAudioSources = 0
  globalThis.AudioContext = class FakeAudioCtx {
    constructor() { this.sampleRate = 16000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {}, onaudioprocess: null } }
    createBuffer(_ch, len, rate) { return { duration: len / rate, getChannelData: () => new Float32Array(len), copyToChannel() {} } }
    createBufferSource() {
      return {
        buffer: null,
        onended: null,
        connect() {},
        start() { startedAudioSources += 1 },
        stop() {},
      }
    }
    close() { return Promise.resolve() }
  }
  globalThis.MediaStream = class FakeMediaStream {
    constructor(tracks) { this.tracks = tracks }
  }

  let lastPc = null
  let lastDc = null
  globalThis.RTCPeerConnection = class FakeRtc {
    constructor() { this.connectionState = 'connecting'; this.closed = false; lastPc = this }
    addTrack() {}
    createDataChannel() {
      lastDc = {
        readyState: 'connecting',
        sent: [],
        send(payload) { this.sent.push(JSON.parse(payload)) },
        close() { this.readyState = 'closed' },
      }
      return lastDc
    }
    async createOffer() { return { type: 'offer', sdp: 'v=0\r\noffer' } }
    async setLocalDescription() {}
    async setRemoteDescription() {}
    close() { this.closed = true; this.connectionState = 'closed' }
  }

  let lastWs = null
  class FakeWs {
    static OPEN = 1
    constructor(url) {
      this.url = url
      this.readyState = 0
      this.sent = []
      this.closed = false
      lastWs = this
    }
    send(payload) { this.sent.push(JSON.parse(payload)) }
    close() { this.closed = true; this.readyState = 3 }
  }
  globalThis.WebSocket = FakeWs

  try {
    // 1. OpenAI WebRTC connection timeout when dc.onopen never fires.
    const oaiTimeoutPhases = []
    const oaiTimeoutNotes = []
    const tracksBefore1 = stoppedTracks.length
    const oaiTimeout = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-rt',
      connectTimeoutMs: 35,
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' }),
        send: async () => {},
      },
      onState: p => oaiTimeoutPhases.push(p),
      onNote: n => oaiTimeoutNotes.push(n),
    })
    await oaiTimeout.start()
    assert.equal(oaiTimeoutPhases.at(-1), 'connecting')
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(oaiTimeoutPhases.at(-1), 'muted')
    assert.match(oaiTimeoutNotes.at(-1) ?? '', /timed out/i)
    assert.equal(lastPc.closed, true)
    assert.equal(stoppedTracks.length, tracksBefore1 + 1, 'mic track must be released on OpenAI timeout')
    oaiTimeout.stop()

    // 2. OpenAI dc.onclose & dc.onerror cleanly tear down, peer.ontrack falls back to MediaStream([track]) + play().catch(),
    //    and throwing dc.send in bridge tools / notifyWorkEvent never throws unhandled exceptions.
    const oaiPhases = []
    const oaiNotes = []
    const oaiLive = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-rt',
      connectTimeoutMs: 500,
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' }),
        send: async () => {},
      },
      onState: p => oaiPhases.push(p),
      onNote: n => oaiNotes.push(n),
    })
    await oaiLive.start()
    const audioEl = FakeAudio.all.at(-1)
    let playCalled = 0
    audioEl.play = () => { playCalled += 1; return Promise.reject(new Error('autoplay blocked')) }
    const fakeRemoteTrack = { kind: 'audio', id: 'remote-track-1' }
    lastPc.ontrack({ streams: [], track: fakeRemoteTrack })
    assert.ok(audioEl.srcObject instanceof globalThis.MediaStream)
    assert.deepEqual(audioEl.srcObject.tracks, [fakeRemoteTrack])
    assert.equal(playCalled, 1)

    lastDc.readyState = 'open'
    lastDc.onopen()
    assert.equal(oaiPhases.at(-1), 'listening')

    // Throwing dc.send in notifyWorkEvent and bridge tool response must be caught safely.
    lastDc.send = () => { throw new Error('InvalidStateError: RTCDataChannel.readyState is not open') }
    assert.doesNotThrow(() => oaiLive.notifyWorkEvent('Build finished'))
    lastDc.onmessage({
      data: JSON.stringify({
        type: 'response.function_call_arguments.done',
        name: 'read_work_status',
        call_id: 'c-err',
        arguments: '{}',
      }),
    })
    await tick()
    assert.equal(oaiPhases.at(-1), 'listening', 'phase must recover from thinking when dc.send throws')

    // dc.onclose tears down cleanly and transitions to muted instead of leaving fake listening state.
    const tracksBeforeDrop = stoppedTracks.length
    lastDc.onclose()
    assert.equal(oaiPhases.at(-1), 'muted')
    assert.match(oaiNotes.at(-1) ?? '', /disconnected/i)
    assert.equal(stoppedTracks.length, tracksBeforeDrop + 1)
    oaiLive.stop()

    // dc.onerror also tears down cleanly.
    const errPhases = []
    const errNotes = []
    const oaiErr = createRealtimeLiveSession({
      provider: 'openai',
      sessionId: 'b-rt',
      connectTimeoutMs: 500,
      actions: {
        createRealtimeSession: async () => ({ provider: 'openai', answerSdp: 'v=0\r\nanswer', instructions: 'Hi' }),
        send: async () => {},
      },
      onState: p => errPhases.push(p),
      onNote: n => errNotes.push(n),
    })
    await oaiErr.start()
    lastDc.readyState = 'open'
    lastDc.onopen()
    assert.equal(errPhases.at(-1), 'listening')
    lastDc.onerror(new Error('channel error'))
    assert.equal(errPhases.at(-1), 'muted')
    assert.match(errNotes.at(-1) ?? '', /error/i)
    oaiErr.stop()

    // 3. Gemini Live WebSocket timeout on socket.onopen AND on missing msg.setupComplete.
    const gemOpenPhases = []
    const gemOpenNotes = []
    const tracksBeforeGem1 = stoppedTracks.length
    const gemOpenTimeout = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-rt',
      connectTimeoutMs: 35,
      actions: { createRealtimeSession: async () => ({ provider: 'gemini', token: 'tok', instructions: 'Hi' }) },
      onState: p => gemOpenPhases.push(p),
      onNote: n => gemOpenNotes.push(n),
    })
    await gemOpenTimeout.start()
    assert.equal(gemOpenPhases.at(-1), 'muted')
    assert.match(gemOpenNotes.at(-1) ?? '', /timed out/i)
    assert.equal(lastWs.closed, true)
    assert.equal(stoppedTracks.length, tracksBeforeGem1 + 1, 'mic released on Gemini open timeout')
    gemOpenTimeout.stop()

    const gemSetupPhases = []
    const gemSetupNotes = []
    const tracksBeforeGem2 = stoppedTracks.length
    const gemSetupTimeout = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-rt',
      connectTimeoutMs: 35,
      actions: { createRealtimeSession: async () => ({ provider: 'gemini', token: 'tok', instructions: 'Hi' }) },
      onState: p => gemSetupPhases.push(p),
      onNote: n => gemSetupNotes.push(n),
    })
    const startPromise = gemSetupTimeout.start()
    await tick()
    lastWs.readyState = FakeWs.OPEN
    lastWs.onopen()
    await startPromise
    assert.equal(gemSetupPhases.at(-1), 'connecting')
    await new Promise(resolve => setTimeout(resolve, 65))
    assert.equal(gemSetupPhases.at(-1), 'muted')
    assert.match(gemSetupNotes.at(-1) ?? '', /timed out/i)
    assert.equal(lastWs.closed, true)
    assert.equal(stoppedTracks.length, tracksBeforeGem2 + 1, 'mic released on Gemini setupComplete timeout')
    gemSetupTimeout.stop()

    // 4. Gemini notifyWorkEvent sends over numeric WebSocket.OPEN (1), resets silencedGeminiTurn,
    //    and safely catches ws.send errors in notifyWorkEvent & toolCall.
    const gemSendPhases = []
    const gemCaptions = []
    const gemSend = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-rt',
      connectTimeoutMs: 500,
      actions: { createRealtimeSession: async () => ({ provider: 'gemini', token: 'tok', instructions: 'Hi' }) },
      onState: p => gemSendPhases.push(p),
      onCaption: c => gemCaptions.push(c),
    })
    const gemStartP = gemSend.start()
    await tick()
    lastWs.readyState = FakeWs.OPEN
    lastWs.onopen()
    await gemStartP
    lastWs.onmessage({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    assert.equal(gemSendPhases.at(-1), 'listening')

    // Interrupt an in-flight Gemini turn (sets silencedGeminiTurn=true while geminiTurnInFlight=true),
    // verify notifyWorkEvent sends over numeric readyState=1 WITHOUT eagerly unsilencing the draining
    // old turn, and verify audio/captions resume once Gemini emits interrupted (or turnComplete).
    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 500, -500]).buffer).toString('base64')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Part 1', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.length, 1)
    const audioAfterPart1 = startedAudioSources
    assert.ok(audioAfterPart1 >= 1, 'initial Gemini audio chunk plays')
    gemSend.interrupt()
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed part', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.length, 1, 'interrupted Gemini turn stays silenced before notifyWorkEvent')
    assert.equal(startedAudioSources, audioAfterPart1)

    const sentBeforeNotify = lastWs.sent.length
    gemSend.notifyWorkEvent('Build succeeded')
    assert.equal(lastWs.sent.length, sentBeforeNotify + 1, 'notifyWorkEvent must send when ws.readyState === WebSocket.OPEN (1)')
    const notifyPayload = lastWs.sent.at(-1)
    assert.match(notifyPayload?.clientContent?.turns?.[0]?.parts?.[0]?.text ?? '', /Build succeeded/)
    assert.equal(notifyPayload?.clientContent?.turnComplete, true)

    // Trailing audio & caption from the already-interrupted in-flight turn MUST STILL be dropped!
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Trailing old turn', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.length, 1, 'notifyWorkEvent must not eagerly unsilence a draining interrupted Gemini turn')
    assert.equal(startedAudioSources, audioAfterPart1, 'trailing audio from draining old turn must stay silenced')

    // Once Gemini emits serverContent.interrupted, silence clears and the new turn plays normally.
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    await tick()
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Build is green!', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(gemCaptions.at(-1)?.text, 'Build is green!')
    assert.equal(startedAudioSources, audioAfterPart1 + 1, 'new turn audio plays after interrupted clears silence')

    // Also verify the turnComplete path clears silence after interrupt + notifyWorkEvent.
    gemSend.interrupt()
    gemSend.notifyWorkEvent('Tests green')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Draining before turnComplete' }] } } }) })
    await tick()
    assert.equal(gemCaptions.at(-1)?.text, 'Build is green!')
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    lastWs.onmessage({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'All tests green!' }] } } }) })
    await tick()
    assert.equal(gemCaptions.at(-1)?.text, 'All tests green!')

    // Throwing ws.send when readyState === WebSocket.OPEN (1) is actually attempted and safely caught.
    let wsSendAttempts = 0
    lastWs.send = () => {
      wsSendAttempts += 1
      throw new Error('WebSocket is already in CLOSING or CLOSED state')
    }
    assert.doesNotThrow(() => gemSend.notifyWorkEvent('Tests finished'))
    assert.equal(wsSendAttempts, 1, 'notifyWorkEvent must invoke ws.send under numeric WebSocket.OPEN')
    lastWs.onmessage({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'f1', name: 'read_work_status', args: {} }] } }) })
    await tick()
    assert.equal(wsSendAttempts, 2, 'toolResponse must invoke ws.send under numeric WebSocket.OPEN')
    assert.equal(gemSendPhases.at(-1), 'listening')
    gemSend.stop()
  } finally {
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.window = prevWin
    globalThis.AudioContext = prevAudioCtx
    globalThis.RTCPeerConnection = prevRtc
    globalThis.WebSocket = prevWs
    if (prevMediaStream === undefined) delete globalThis.MediaStream
    else globalThis.MediaStream = prevMediaStream
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('P2-19: Cascade clears stale zero-text replySilenced on user message & syncRunning(false) and drops post-TTS tail echo within 1000ms', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  const prevPerfNow = performance.now
  delete globalThis.dsBotApp

  let fakeNow = 50_000
  performance.now = () => fakeNow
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
    const sent = []
    const session = createCascadeLiveSession({
      sessionId: 'b-p219',
      actions: {
        send: async (_sid, text) => { sent.push(text) },
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // 1. Interrupt zero-text stream -> stream end -> incoming kind==='user' clears stale replySilenced so non-streamed bot reply speaks.
    emit('stream', { sessionId: 'b-p219', attemptId: 'z1', phase: 'start' })
    session.interrupt()
    emit('stream', { sessionId: 'b-p219', attemptId: 'z1', phase: 'end' })
    emit('message', { sessionId: 'b-p219', item: { kind: 'user', seq: 1, text: 'Hello again' } })
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 2, text: 'Non-streamed answer one.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Non-streamed answer one.')
    FakeAudio.all.at(-1).end()
    await tick()

    // 2. Interrupt zero-text stream -> stream end -> syncRunning(false) MUST keep
    //    replySilenced intact so the interrupted turn's trailing settled message is
    //    swallowed, and then a fresh user turn clears it for the next reply.
    session.syncRunning(true)
    emit('stream', { sessionId: 'b-p219', attemptId: 'z2', phase: 'start' })
    session.interrupt()
    emit('stream', { sessionId: 'b-p219', attemptId: 'z2', phase: 'end' })
    session.syncRunning(false)
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 3, text: 'Interrupted z2 trailing reply.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Non-streamed answer one.', 'trailing settled message of interrupted zero-text stream must stay silenced across syncRunning(false)')

    emit('message', { sessionId: 'b-p219', item: { kind: 'user', seq: 4, text: 'Run tests' } })
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 5, text: 'The unit tests passed cleanly.' } })
    await tick()
    assert.equal(spoken.at(-1), 'The unit tests passed cleanly.')
    // TTS finishes at fakeNow = 50_000 -> phase returns to 'listening' (so fromBargeIn will be false!).
    FakeAudio.all.at(-1).end()
    await tick()

    // 3. Tail echo 300ms after TTS ended (phase is 'listening', fromBargeIn=false) MUST be dropped by isLikelyEcho.
    fakeNow += 300
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'unit tests passed cleanly' } }],
    })
    await tick()
    assert.equal(sent.length, 0, 'tail echo within 1000ms after TTS end must be dropped')

    // Distinct user speech within 1000ms still passes through immediately.
    fakeNow += 200
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Now check deployment logs' } }],
    })
    await tick()
    assert.deepEqual(sent, ['Now check deployment logs'])

    // Replay another TTS and wait >1000ms after TTS end: intentional user repeat passes through.
    emit('message', { sessionId: 'b-p219', item: { kind: 'bot', seq: 4, text: 'Deployment logs are clean.' } })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    fakeNow += 1500
    recognizers[0].onresult({
      resultIndex: 0,
      results: [{ isFinal: true, 0: { transcript: 'Deployment logs are clean' } }],
    })
    await tick()
    assert.deepEqual(sent, ['Now check deployment logs', 'Deployment logs are clean'])

    session.stop()
  } finally {
    performance.now = prevPerfNow
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R2 P1-1: createSentenceSplitter spokenSoFar() stays canonical and skips punctuation-only tails across extensions and link rewrites', async () => {
  // 1. Extending punctuation ('Really?' -> 'Really?!', 'Wait..' -> 'Wait...', 'Hello!' -> 'Hello!?"')
  //    never emits bare punctuation to TTS and keeps spokenSoFar() aligned with canonical splitSpeech.
  const s1 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s1.push('Really?'), ['Really?'])
  assert.deepEqual(s1.push('Really?!'), [])
  assert.deepEqual(s1.push('Really?! Next sentence. '), ['Next sentence.'])
  assert.deepEqual(s1.flush(), [])
  assert.equal(s1.spokenSoFar(), 'Really?! Next sentence.')

  const s2 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s2.push('Wait..'), ['Wait..'])
  assert.deepEqual(s2.push('Wait...'), [])
  assert.deepEqual(s2.push('Wait... Done!'), ['Done!'])
  assert.deepEqual(s2.flush(), [])
  assert.equal(s2.spokenSoFar(), 'Wait... Done!')

  const s3 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s3.push('Hello!'), ['Hello!'])
  assert.deepEqual(s3.push('Hello!?" Next. '), ['Next.'])
  assert.deepEqual(s3.flush(), [])
  assert.equal(s3.spokenSoFar(), 'Hello!?" Next.')

  // 2. Completing a Markdown link mid-stream rewrites '[' out of the earlier chunk while
  //    keeping spokenSoFar() canonical ('See Fig. 1 Done.') so Cascade does not replay.
  const s4 = createSentenceSplitter({ limit: 800, minChars: 4 })
  assert.deepEqual(s4.push('See [Fig. '), ['See [Fig.'])
  assert.deepEqual(s4.push('See [Fig. 1](https://example.com) Done. '), ['1 Done.'])
  assert.deepEqual(s4.flush(), [])
  assert.equal(s4.spokenSoFar(), 'See Fig. 1 Done.')

  // 3. End-to-end Cascade session: streaming punctuation extensions and link completions
  //    followed by settled messages MUST NOT replay from sentence 0 or speak bare punctuation.
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp
  class FakeRecognition { start() {} stop() {} abort() {} }
  globalThis.window = { SpeechRecognition: FakeRecognition }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r2p1-tts',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', phase: 'start' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait..' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait...' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait... Really?' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', text: 'Wait... Really?!' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'ext-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['Wait..', 'Really?'], 'bare punctuation tails must never be sent to TTS')
    emit('message', { sessionId: 'b-r2p1-tts', item: { kind: 'bot', seq: 20, text: 'Wait... Really?!' } })
    await tick()
    assert.deepEqual(spoken, ['Wait..', 'Really?'], 'settled punctuation-extended reply must not replay')
    while (FakeAudio.all.some(a => !a.paused)) {
      FakeAudio.all.find(a => !a.paused)?.end()
      await tick()
    }

    spoken.length = 0
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', phase: 'start' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', text: 'See [Fig. ' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', text: 'See [Fig. 1](https://example.com) Done.' })
    emit('stream', { sessionId: 'b-r2p1-tts', attemptId: 'lnk-1', phase: 'end' })
    await tick()
    assert.deepEqual(spoken, ['See [Fig.', '1 Done.'])
    emit('message', { sessionId: 'b-r2p1-tts', item: { kind: 'bot', seq: 21, text: 'See [Fig. 1](https://example.com) Done.' } })
    await tick()
    assert.deepEqual(spoken, ['See [Fig.', '1 Done.'], 'settled link-rewritten reply must not replay from sentence 0')

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R2 P1-2: collectWorkspaceContext enforces fail-closed DOM selection isolation across Bots, Private Bots, dialogs, and unowned regions', () => {
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim()
    if (!sel) return false
    const tokens = sel.match(/(?:^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g)
    if (!tokens || tokens.join('') !== sel) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) {
        if (!el.classes.has(tok.slice(1))) return false
      } else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) {
          if (!(inner in el.attrs) || el.attrs[inner] === null || el.attrs[inner] === undefined) return false
        } else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (el.attrs[k] !== v) return false
        }
      } else if (el.tag !== tok.toLowerCase()) {
        return false
      }
    }
    return true
  }
  const makeEl = ({ tag = 'div', classes = [], attrs = {}, parent = null } = {}) => {
    const el = {
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      attrs: { ...attrs },
      parentElement: parent,
      children: [],
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
      closest(selector) {
        const parts = selector.split(',')
        let cur = this
        while (cur) {
          if (parts.some(p => matchesSimple(cur, p))) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        const parts = selector.split(',')
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) return node
          stack.push(...node.children)
        }
        return null
      },
    }
    if (parent) parent.children.push(el)
    return el
  }

  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub:part2', parts: ['bot-pub:part1', 'bot-pub:part2'], private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Secret', sessionId: 'bot-priv:part1', parts: ['bot-priv:part1'], private: true, workDir: '/work/private-vault' },
    ],
    byId: {},
  }
  for (const b of roster.bots) {
    roster.byId[b.id] = b
    for (const p of b.parts) roster.byId[p] = b
  }

  const prevWin = globalThis.window
  let curSel = null
  globalThis.window = { getSelection: () => curSel }
  const setSel = (text, anchorNode, focusNode = anchorNode) => {
    curSel = { isCollapsed: false, anchorNode, focusNode, toString: () => text }
  }

  try {
    // 1. Foreign right panel (ui.details = 'bot-priv' while Live targets 'bot-pub') -> selection BLOCKED.
    const foreignPanel = makeEl({ tag: 'aside', classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-priv' } })
    const foreignPanelText = { parentElement: makeEl({ parent: foreignPanel }) }
    setSel('TOP SECRET TOKEN', foreignPanelText)
    const r1 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: { details: 'bot-priv', view: 'workspace', rightPanel: { tab: 'preview:1', previews: { 'preview:1': { path: '/work/private-vault/key.txt', botId: 'bot-priv' } } } },
    })
    assert.equal(r1, null)

    // 2. Private Bot preview inside desktop rightPanel (even with ui.details = true) -> selection BLOCKED.
    const sharedPanel = makeEl({ tag: 'aside', classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } })
    const privPane = makeEl({ classes: ['dsb-ws-pane'], attrs: { 'data-preview-tab': 'preview:priv', 'data-bt-bot': 'bot-priv' }, parent: sharedPanel })
    const privPaneText = { parentElement: makeEl({ parent: privPane }) }
    setSel('private salary sheet', privPaneText)
    const r2 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: {
        details: true,
        view: 'workspace',
        rightPanel: {
          tab: 'preview:priv',
          previews: { 'preview:priv': { path: '/work/private-vault/payroll.csv', botId: 'bot-priv' } },
        },
      },
    })
    assert.equal(r2, null)

    // 3. Own right panel with allowed preview -> selection CAPTURED.
    const ownPane = makeEl({ classes: ['dsb-ws-pane'], attrs: { 'data-preview-tab': 'preview:pub', 'data-bt-bot': 'bot-pub' }, parent: sharedPanel })
    const ownPaneText = { parentElement: makeEl({ parent: ownPane }) }
    setSel('const ok = true', ownPaneText)
    const r3 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:pub',
          previews: { 'preview:pub': { path: '/work/public/index.js', botId: 'bot-pub' } },
        },
      },
    })
    assert.equal(r3?.selection, 'const ok = true')

    // 4. Folded/hidden panel (panelVisible=false or [hidden]) -> selection BLOCKED.
    const r4 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      panelVisible: false,
      ui: { details: 'bot-pub', view: 'workspace', rightPanel: { tab: 'preview:pub', previews: { 'preview:pub': { path: '/work/public/index.js', botId: 'bot-pub' } } } },
    })
    assert.equal(r4, null)

    const hiddenPane = makeEl({ classes: ['dsb-ws-pane'], attrs: { hidden: '' }, parent: sharedPanel })
    setSel('hidden preview text', { parentElement: hiddenPane })
    const r4b = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: { details: 'bot-pub', view: 'workspace', rightPanel: { tab: 'files' } },
    })
    assert.equal(r4b?.selection, undefined)

    // 5. Foreign Bot chat pane (.dsb-chat[data-bt-session="bot-priv"]) -> selection BLOCKED.
    const foreignChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-priv:part1' } })
    const foreignMsg = makeEl({ attrs: { 'data-bt-message-session': 'bot-priv:part1' }, parent: foreignChat })
    setSel('confidential private chat', { parentElement: foreignMsg })
    const r5 = collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } })
    assert.equal(r5, null)

    // 6. Own desktop chat pane (including rolled-over part1 message while targeting part2) -> selection CAPTURED
    //    even while right panel is showing another Bot (panelMatchesTarget = false suppresses panel fields only).
    const ownChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-pub:part2' } })
    const ownMsg = makeEl({ attrs: { 'data-bt-message-session': 'bot-pub:part1' }, parent: ownChat })
    setSel('TypeError: undefined', { parentElement: ownMsg })
    const r6 = collectWorkspaceContext({
      sessionId: 'bot-pub:part2',
      roster,
      ui: { details: 'bot-priv', view: 'workspace', rightPanel: { tab: 'preview:1', previews: { 'preview:1': { path: '/work/private-vault/a.txt', botId: 'bot-priv' } } } },
    })
    assert.equal(r6?.filePath, undefined)
    assert.equal(r6?.selection, 'TypeError: undefined')

    // 7. DSH Web plugin [data-bt-slot="main.conversation"] resolves owner via .bt-head[data-bt-session].
    const dshConvForeign = makeEl({ attrs: { 'data-bt-slot': 'main.conversation' } })
    makeEl({ classes: ['bt-head'], attrs: { 'data-bt-session': 'bot-priv:part1' }, parent: dshConvForeign })
    const dshForeignBody = makeEl({ parent: dshConvForeign })
    setSel('foreign dsh message', { parentElement: dshForeignBody })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const dshConvOwn = makeEl({ attrs: { 'data-bt-slot': 'main.conversation' } })
    makeEl({ classes: ['bt-head'], attrs: { 'data-bt-session': 'bot-pub:part2' }, parent: dshConvOwn })
    const dshOwnBody = makeEl({ parent: dshConvOwn })
    setSel('own dsh message', { parentElement: dshOwnBody })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } })?.selection, 'own dsh message')

    // 8. Settings dialog, sidebar, secret span, unowned div, and cross-region drag -> ALL BLOCKED.
    const dialog = makeEl({ attrs: { role: 'dialog' } })
    setSel('sk-live-secret-api-key', { parentElement: makeEl({ parent: dialog }) })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const sidebar = makeEl({ classes: ['bt-side'] })
    setSel('Secret Bot preview', { parentElement: makeEl({ parent: sidebar }) })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const secretSpan = makeEl({ classes: ['dsb-secret'], parent: ownMsg })
    setSel('ghp_secretToken1234', { parentElement: secretSpan })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    const unownedDiv = makeEl({ tag: 'div' })
    setSel('random page chrome', { parentElement: unownedDiv })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)

    // Cross-region selection (anchor in own chat, focus in sidebar) -> BLOCKED.
    setSel('spanning selection', { parentElement: ownMsg }, { parentElement: sidebar })
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part2', roster, ui: { details: null } }), null)
  } finally {
    globalThis.window = prevWin
  }
})

test('R2 P2: stopPlayback() does not overwrite lastSpokeAt past utteranceStart while cloud TTS is loading, preserving ECHO_TAIL_MS', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  const prevPerfNow = performance.now
  delete globalThis.dsBotApp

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

  let fakeNow = 50_000
  let driftOnRead = 0
  performance.now = () => {
    const val = fakeNow + driftOnRead
    if (driftOnRead > 0) driftOnRead += 1
    return val
  }

  try {
    const streamListeners = new Set()
    const sent = []
    let nextTranscript = ''
    let synthCount = 0
    let resolvePendingSynth = null

    const session = createCascadeLiveSession({
      sessionId: 'b-r2p2',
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
        send: async (_sid, text) => { sent.push(text) },
        synthesizeSpeech: () => {
          synthCount += 1
          if (synthCount === 1) return Promise.resolve(clip())
          return new Promise((resolve) => { resolvePendingSynth = () => resolve(clip()) })
        },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    await tick()
    assert.ok(audioCallback, 'audio capture callback registered')

    const pushFrame = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCallback({ inputBuffer: { getChannelData: () => buf } })
    }

    // 1. Play and finish Turn 1 cloud TTS at t = 50_000 -> phase returns to 'listening', lastSpokeAt = 50_000.
    emit('message', { sessionId: 'b-r2p2', item: { kind: 'bot', seq: 1, text: 'The release build passed cleanly.' } })
    await tick()
    assert.equal(FakeAudio.all.length, 1)
    FakeAudio.all[0].end()
    await tick()

    // 2. At t = 50_150, Turn 2 enters cloud TTS 'loading' (unresolved synthesizeSpeech; isBusy()=true, isPlaying()=false).
    fakeNow = 50_150
    emit('message', { sessionId: 'b-r2p2', item: { kind: 'bot', seq: 2, text: 'Checking next step now.' } })
    await tick()
    assert.equal(synthCount, 2)
    assert.equal(FakeAudio.all.length, 1, 'Turn 2 is still in cloud TTS loading, not playing yet')

    // 3. At t = 50_300 (300ms after Turn 1 ended, within ECHO_TAIL_MS=1000), VAD triggers while
    //    performance.now() drifts forward (+1ms per call) between stepVad and stopPlayback.
    //    Echo tail of Turn 1 MUST still be dropped!
    nextTranscript = 'release build passed cleanly'
    fakeNow = 50_300
    driftOnRead = 1
    for (let i = 0; i < 6; i += 1) { fakeNow += 40; pushFrame(0.25) }
    driftOnRead = 0
    for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    await tick()
    await tick()
    assert.equal(sent.length, 0, 'Turn 1 echo tail during Turn 2 cloud TTS loading must be dropped by ECHO_TAIL_MS')

    // 4. Distinct user speech in the same flow passes through normally.
    resolvePendingSynth?.()
    nextTranscript = 'Deploy to staging now'
    fakeNow += 200
    for (let i = 0; i < 6; i += 1) { fakeNow += 40; pushFrame(0.25) }
    for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushFrame(0.001) }
    await tick()
    await tick()
    assert.deepEqual(sent, ['Deploy to staging now'])

    session.stop()
  } finally {
    performance.now = prevPerfNow
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R3 P1-1: collectWorkspaceContext rejects range selections spanning inline .dsb-secret or blocked descendants while allowing non-intersecting siblings', () => {
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim()
    if (!sel) return false
    const tokens = sel.match(/(?:^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g)
    if (!tokens || tokens.join('') !== sel) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) {
        if (!el.classes.has(tok.slice(1))) return false
      } else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) {
          if (!(inner in el.attrs) || el.attrs[inner] === null || el.attrs[inner] === undefined) return false
        } else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (el.attrs[k] !== v) return false
        }
      } else if (el.tag !== tok.toLowerCase()) {
        return false
      }
    }
    return true
  }
  const makeEl = ({ tag = 'div', classes = [], attrs = {}, parent = null } = {}) => {
    const el = {
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      attrs: { ...attrs },
      parentElement: parent,
      children: [],
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
      closest(selector) {
        const parts = selector.split(',')
        let cur = this
        while (cur) {
          if (parts.some(p => matchesSimple(cur, p))) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        const parts = selector.split(',')
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) return node
          stack.push(...node.children)
        }
        return null
      },
      querySelectorAll(selector) {
        const parts = selector.split(',')
        const out = []
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) out.push(node)
          stack.push(...node.children)
        }
        return out
      },
    }
    if (parent) parent.children.push(el)
    return el
  }

  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub:part1', parts: ['bot-pub:part1'], private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Secret', sessionId: 'bot-priv:part1', parts: ['bot-priv:part1'], private: true, workDir: '/work/private' },
    ],
    byId: {},
  }
  for (const b of roster.bots) {
    roster.byId[b.id] = b
    for (const p of b.parts) roster.byId[p] = b
  }

  const ownChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-pub:part1' } })
  const ownMsg = makeEl({ attrs: { 'data-bt-message-session': 'bot-pub:part1' }, parent: ownChat })
  const ubody = makeEl({ classes: ['bt-ubody'], parent: ownMsg })
  const secretSpan = makeEl({ tag: 'span', classes: ['dsb-secret', 'is-revealed'], parent: ubody })
  const ariaHiddenSpan = makeEl({ tag: 'span', attrs: { 'aria-hidden': 'true' }, parent: ubody })
  const beforeText = { parentElement: ubody }
  const afterText = { parentElement: ubody }

  const prevWin = globalThis.window
  let curSel = null
  globalThis.window = { getSelection: () => curSel }

  try {
    // 1. Sentence selection spanning inline revealed .dsb-secret (anchor & focus on surrounding text nodes inside .bt-ubody) -> REJECTED.
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: afterText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: afterText,
        commonAncestorContainer: ubody,
        intersectsNode: node => node === secretSpan,
      }),
      toString: () => 'Use key sk-live-secret-1234 to connect',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)

    // 2. Selection spanning an [aria-hidden="true"] descendant inside .bt-ubody -> REJECTED.
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: afterText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: afterText,
        commonAncestorContainer: ubody,
        intersectsNode: node => node === ariaHiddenSpan,
      }),
      toString: () => 'Text spanning hidden decorative node',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)

    // 3. Partial DOM without intersectsNode: cloneContents() catches the spanned .dsb-secret -> REJECTED.
    const clonedFragWithSecret = makeEl({ tag: 'div' })
    makeEl({ tag: 'span', classes: ['dsb-secret'], parent: clonedFragWithSecret })
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: afterText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: afterText,
        commonAncestorContainer: ubody,
        cloneContents: () => clonedFragWithSecret,
      }),
      toString: () => 'Use key sk-live-secret-1234 to connect',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)

    // 4. Normal selection NEXT TO (NOT intersecting) .dsb-secret inside the same .bt-ubody -> ALLOWED!
    const cleanFrag = makeEl({ tag: 'div' })
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: beforeText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: beforeText,
        commonAncestorContainer: ubody,
        intersectsNode: () => false,
        cloneContents: () => cleanFrag,
      }),
      toString: () => 'Error: connection refused',
    }
    assert.equal(
      collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } })?.selection,
      'Error: connection refused',
    )

    // 5. Partial DOM with cloneContents() only (no intersectsNode) and non-intersecting selection -> ALLOWED!
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: beforeText,
      rangeCount: 1,
      getRangeAt: () => ({
        startContainer: beforeText,
        endContainer: beforeText,
        commonAncestorContainer: ubody,
        cloneContents: () => cleanFrag,
      }),
      toString: () => 'Error: connection refused',
    }
    assert.equal(
      collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } })?.selection,
      'Error: connection refused',
    )

    // 6. Multi-range selection where range 0 is own chat and range 1 is foreign Bot chat -> REJECTED.
    const foreignChat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-priv:part1' } })
    const foreignText = { parentElement: makeEl({ attrs: { 'data-bt-message-session': 'bot-priv:part1' }, parent: foreignChat }) }
    curSel = {
      isCollapsed: false,
      anchorNode: beforeText,
      focusNode: beforeText,
      rangeCount: 2,
      getRangeAt: i => (i === 0
        ? { startContainer: beforeText, endContainer: beforeText, commonAncestorContainer: ubody, intersectsNode: () => false }
        : { startContainer: foreignText, endContainer: foreignText, commonAncestorContainer: foreignChat, intersectsNode: () => false }),
      toString: () => 'Public text + Private secret',
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub:part1', roster, ui: { details: null } }), null)
  } finally {
    globalThis.window = prevWin
  }
})

test('R3 P2: Cascade syncRunning(false) keeps zero-text interrupted silence intact until settled message, new user message, or fresh attemptId', async () => {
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

  const makeHarness = async (sid) => {
    const streamListeners = new Set()
    const spoken = []
    const recBefore = recognizers.length
    const session = createCascadeLiveSession({
      sessionId: sid,
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => false,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    const rec = recognizers[recBefore]
    const speakUser = async (text) => {
      rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: text } }] })
      await tick()
    }
    return { session, emit, spoken, speakUser }
  }

  try {
    // 1. Explicit interrupt() on zero-text stream -> stream end -> syncRunning(false) ->
    //    trailing settled message of interrupted attempt MUST be swallowed.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-int')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-int', attemptId: 'z1', phase: 'start' })
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-int', attemptId: 'z1', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-int', item: { kind: 'bot', seq: 11, text: 'Stale interrupted reply.' } })
      await tick()
      assert.deepEqual(spoken, [], 'trailing settled message after syncRunning(false) must be swallowed')
      session.stop()
    }

    // 2. Steered zero-text stream -> stream end sets pendingZeroTextSilence -> syncRunning(false)
    //    fires BEFORE stale settled message -> stale settled message MUST still be swallowed.
    {
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-steer')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-steer', attemptId: 'A', phase: 'start' })
      await speakUser('Stop that')
      emit('stream', { sessionId: 'b-r3-steer', attemptId: 'A', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-steer', item: { kind: 'bot', seq: 21, text: 'Stale steered reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'pendingZeroTextSilence must survive syncRunning(false) until settled A arrives')
      // Fresh attempt B speaks cleanly afterward.
      emit('stream', { sessionId: 'b-r3-steer', attemptId: 'B', phase: 'start' })
      emit('message', { sessionId: 'b-r3-steer', item: { kind: 'bot', seq: 22, text: 'Fresh reply B.' } })
      await tick()
      assert.deepEqual(spoken, ['Fresh reply B.'])
      session.stop()
    }

    // 3. Interrupted zero-text stream that never emits a settled message -> syncRunning(false) ->
    //    later new user message clears silence latch so subsequent non-streamed reply speaks.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-usr')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-usr', attemptId: 'z2', phase: 'start' })
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-usr', attemptId: 'z2', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-usr', item: { kind: 'user', seq: 30, text: 'New question' } })
      emit('message', { sessionId: 'b-r3-usr', item: { kind: 'bot', seq: 31, text: 'New non-streamed answer.' } })
      await tick()
      assert.deepEqual(spoken, ['New non-streamed answer.'])
      session.stop()
    }

    // 4. Interrupted zero-text stream that never emits a settled message -> syncRunning(false) ->
    //    fresh stream-start(B) clears silence latch so B speaks cleanly.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-att')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-att', attemptId: 'z3', phase: 'start' })
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-att', attemptId: 'z3', phase: 'end' })
      session.syncRunning(false)
      emit('stream', { sessionId: 'b-r3-att', attemptId: 'B', phase: 'start' })
      emit('message', { sessionId: 'b-r3-att', item: { kind: 'bot', seq: 41, text: 'Fresh streamed attempt B.' } })
      await tick()
      assert.deepEqual(spoken, ['Fresh streamed attempt B.'])
      session.stop()
    }

    // 5. Interrupted stream WITH cover text -> syncRunning(false) clears replySilenced while
    //    silencedCoverText still swallows the trailing covered reply.
    {
      const { session, emit, spoken } = await makeHarness('b-r3-cov')
      session.syncRunning(true)
      emit('stream', { sessionId: 'b-r3-cov', attemptId: 'c1', phase: 'start' })
      emit('stream', { sessionId: 'b-r3-cov', attemptId: 'c1', text: 'This partial sentence was already started.' })
      await tick()
      spoken.length = 0
      session.interrupt()
      emit('stream', { sessionId: 'b-r3-cov', attemptId: 'c1', phase: 'end' })
      session.syncRunning(false)
      emit('message', { sessionId: 'b-r3-cov', item: { kind: 'bot', seq: 51, text: 'This partial sentence was already started. And finished.' } })
      await tick()
      assert.deepEqual(spoken, [], 'trailing covered reply must still be swallowed via silencedCoverText')
      session.stop()
    }

    // 6. Devin R3 P1: stream-start(A) -> submitSpoken(steer) -> stream-end(A) -> user-message(steer) -> settled-message(A)
    //    swallows stale A and speaks B via ALL 3 correlation paths (feed-stamped attemptId, seq causality, and retired (turn, step)).
    {
      // 6a. Via feed.js / client/index.js correlated attemptId on settled bot item:
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-race-att')
      emit('stream', { sessionId: 'b-r3-race-att', attemptId: 'A', phase: 'start' })
      await speakUser('Switch to plan B')
      emit('stream', { sessionId: 'b-r3-race-att', attemptId: 'A', phase: 'end' })
      emit('message', { sessionId: 'b-r3-race-att', item: { kind: 'user', seq: 100, text: 'Switch to plan B' } })
      emit('message', { sessionId: 'b-r3-race-att', item: { kind: 'bot', seq: 101, attemptId: 'A', text: 'Stale reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'stale A carrying correlated attemptId must be swallowed after steer user/message')
      emit('stream', { sessionId: 'b-r3-race-att', attemptId: 'B', phase: 'start' })
      emit('message', { sessionId: 'b-r3-race-att', item: { kind: 'bot', seq: 102, attemptId: 'B', text: 'Fresh plan B.' } })
      await tick()
      assert.deepEqual(spoken, ['Fresh plan B.'])
      session.stop()
    }
    {
      // 6b. Via seq causality (msgSeq < lastUserMessageSeq) when settled A lacks attemptId:
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-race-seq')
      emit('stream', { sessionId: 'b-r3-race-seq', attemptId: 'A', phase: 'start' })
      await speakUser('Switch to plan B')
      emit('stream', { sessionId: 'b-r3-race-seq', attemptId: 'A', phase: 'end' })
      emit('message', { sessionId: 'b-r3-race-seq', item: { kind: 'user', seq: 100, text: 'Switch to plan B' } })
      emit('message', { sessionId: 'b-r3-race-seq', item: { kind: 'bot', seq: 99, text: 'Out-of-order stale reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'stale A with seq < lastUserMessageSeq must be swallowed')
      emit('message', { sessionId: 'b-r3-race-seq', item: { kind: 'bot', seq: 101, text: 'Post-steer reply B.' } })
      await tick()
      assert.deepEqual(spoken, ['Post-steer reply B.'])
      session.stop()
    }
    {
      // 6c. Via retired (turn, step) correlation when settled A lacks attemptId and arrives after steer user/message:
      const { session, emit, spoken, speakUser } = await makeHarness('b-r3-race-turn')
      emit('stream', { sessionId: 'b-r3-race-turn', attemptId: 'A', phase: 'start', turn: 5, step: 1 })
      await speakUser('Switch to plan B')
      emit('stream', { sessionId: 'b-r3-race-turn', attemptId: 'A', phase: 'end', turn: 5, step: 1 })
      emit('message', { sessionId: 'b-r3-race-turn', item: { kind: 'user', seq: 200, turn: 5, text: 'Switch to plan B' } })
      emit('message', { sessionId: 'b-r3-race-turn', item: { kind: 'bot', seq: 201, turn: 5, step: 1, text: 'Stale step-1 reply A.' } })
      await tick()
      assert.deepEqual(spoken, [], 'stale A matching retired (turn, step) must be swallowed')
      emit('message', { sessionId: 'b-r3-race-turn', item: { kind: 'bot', seq: 202, turn: 5, step: 2, text: 'Post-steer step-2 reply B.' } })
      await tick()
      assert.deepEqual(spoken, ['Post-steer step-2 reply B.'])
      session.stop()
    }
    {
      // 6d. End-to-end host feed.js -> Cascade Live: feed correlates attemptId across steer user/message race.
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-r3-'))
      const team = {
        version: 1,
        mainBotIds: ['m1'],
        revision: 1,
        bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }
      writeFileSync(join(home, 'state.json'), JSON.stringify(team))
      const ctx = fakeContext()
      const routes = {}
      const origReg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (options) => { routes[options.path] = options; return origReg(options) }
      const rt = apply(ctx, { home })
      try {
        await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
        const spoken = []
        const recBefore = recognizers.length
        const session = createCascadeLiveSession({
          sessionId: 'm1',
          actions: {
            send: async () => {},
            synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
            watchStream: (_sid, fn) => rt.subscribeFeed((ev, data) => { if (data?.sessionId === 'm1') fn(ev, data) }),
          },
          getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
          getRunning: () => true,
        })
        await session.start()
        const rec = recognizers[recBefore]
        const emitFeedStream = (frame) => {
          for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, frame })
          }
        }
        const onSessionEvent = (ctx.listeners.get('session/event') ?? []).find(fn => String(fn).includes("publish('message'"))
        assert.ok(onSessionEvent, 'feed.js session/event listener registered')

        emitFeedStream({ type: 'start', attemptId: 'e2e-A', turn: 1, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to B' } }] })
        await tick()
        emitFeedStream({ type: 'end', attemptId: 'e2e-A', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 50 } })
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 51, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Switch to B' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 50, time: 101, data: { turn: 1, step: 1, message: { content: [{ type: 'text', text: 'Stale reply from A.' }] } } })
        await tick()
        assert.deepEqual(spoken, [], 'end-to-end feed.js -> Cascade must swallow stale A after steer user/message commit')

        emitFeedStream({ type: 'start', attemptId: 'e2e-B', turn: 1, step: 2 })
        emitFeedStream({ type: 'end', attemptId: 'e2e-B', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 52 } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 52, time: 102, data: { turn: 1, step: 2, message: { content: [{ type: 'text', text: 'Fresh reply from B.' }] } } })
        await tick()
        assert.deepEqual(spoken, ['Fresh reply from B.'])
        session.stop()
      } finally {
        await ctx.dispose()
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      }
    }
    {
      // 7. R4 P2-A: feed.js forwards turn/step on stream start/end, feeding Cascade retiredTurnMatch even without item.attemptId.
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-r4-turn-'))
      const team = {
        version: 1,
        mainBotIds: ['m1'],
        revision: 1,
        bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }
      writeFileSync(join(home, 'state.json'), JSON.stringify(team))
      const ctx = fakeContext()
      const routes = {}
      const origReg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (options) => { routes[options.path] = options; return origReg(options) }
      const rt = apply(ctx, { home })
      try {
        await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
        const spoken = []
        const recBefore = recognizers.length
        const session = createCascadeLiveSession({
          sessionId: 'm1',
          actions: {
            send: async () => {},
            synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
            watchStream: (_sid, fn) => rt.subscribeFeed((ev, data) => {
              if (data?.sessionId !== 'm1') return
              // Strip attemptId from settled message to prove feed.js stream turn/step alone triggers retiredTurnMatch!
              if (ev === 'message' && data.item?.kind === 'bot') {
                const { attemptId: _omit, ...rest } = data.item
                fn(ev, { ...data, item: rest })
                return
              }
              fn(ev, data)
            }),
          },
          getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
          getRunning: () => true,
        })
        await session.start()
        const rec = recognizers[recBefore]
        const emitFeedStream = (frame) => {
          for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, frame })
          }
        }
        const onSessionEvent = (ctx.listeners.get('session/event') ?? []).find(fn => String(fn).includes("publish('message'"))
        emitFeedStream({ type: 'start', attemptId: 'turn-A', turn: 7, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to B' } }] })
        await tick()
        emitFeedStream({ type: 'end', attemptId: 'turn-A' })
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 70, time: 100, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Switch to B' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 71, time: 101, data: { turn: 7, step: 1, message: { content: [{ type: 'text', text: 'Stale step-1 A.' }] } } })
        await tick()
        assert.deepEqual(spoken, [], 'feed.js stream turn/step must feed Cascade retiredTurnMatch')

        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 72, time: 102, data: { turn: 7, step: 2, message: { content: [{ type: 'text', text: 'Fresh step-2 B.' }] } } })
        await tick()
        assert.deepEqual(spoken, ['Fresh step-2 B.'])
        session.stop()
      } finally {
        await ctx.dispose()
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      }
    }
    {
      // 8. R4 P2-B: pendingZeroTextSilence armed by stream-end(a1) AFTER user/message(seq: 300)
      //    must NOT swallow a subsequent non-streamed Turn 2 bot reply (seq: 301 > 300),
      //    while Turn 1's own earlier user/message(seq: 10) must NOT prematurely unsilence Turn 1's seq: 11.
      const { session, emit, spoken, speakUser } = await makeHarness('b-r4-zts')
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'user', seq: 10, text: 'Turn 1 prompt' } })
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a0', phase: 'start' })
      await speakUser('Interrupt Turn 1')
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a0', phase: 'end' })
      // Before the new steer user/message commits, Turn 1's own settled reply (seq: 11 > 10) must STILL be swallowed!
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'bot', seq: 11, text: 'Stale Turn 1 before steer commit.' } })
      await tick()
      assert.deepEqual(spoken, [], 'Turn 1 user/message seq: 10 must not clear pendingZeroTextSilence for Turn 1 seq: 11')

      // Now test user/message(seq: 300) arriving BEFORE stream-end(a1, zero text), followed by non-streamed Turn 2 (seq: 301).
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a1', phase: 'start' })
      await speakUser('Switch to non-streamed Turn 2')
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'user', seq: 300, text: 'Switch to non-streamed Turn 2' } })
      emit('stream', { sessionId: 'b-r4-zts', attemptId: 'a1', phase: 'end' })
      emit('message', { sessionId: 'b-r4-zts', item: { kind: 'bot', seq: 301, text: 'Non-streamed Turn 2 answer.' } })
      await tick()
      assert.deepEqual(spoken, ['Non-streamed Turn 2 answer.'], 'non-streamed Turn 2 strictly after steer user/message must not be swallowed')
      session.stop()
    }
    {
      // 9. R5 P1: End-to-end host feed.js -> Cascade Live:
      //    (a) Same-turn mid-work steer after uncommitted stream end (failed/cancelled/aborted AND
      //        agent/status:'idle' dropWriting without outcome) followed by same-turn user/message +
      //        non-streamed same-turn assistant/message MUST NOT inherit retired attemptId and MUST be spoken.
      //    (b) Ended attempt WITH matching committedSeq === seq STILL resolves attemptId after user/message
      //        and is swallowed cleanly.
      const home = mkdtempSync(join(tmpdir(), 'ds-bot-live-r5-p1-'))
      const team = {
        version: 1,
        mainBotIds: ['m1'],
        revision: 1,
        bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 } },
        rooms: {},
        exchanges: [],
        exchangeTurns: {},
        questions: {},
      }
      writeFileSync(join(home, 'state.json'), JSON.stringify(team))
      const ctx = fakeContext()
      const routes = {}
      const origReg = ctx.connection.fetch.register
      ctx.connection.fetch.register = (options) => { routes[options.path] = options; return origReg(options) }
      const rt = apply(ctx, { home })
      try {
        await routes['/api/bot'].fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
        const spoken = []
        const seenBotItems = []
        const recBefore = recognizers.length
        const session = createCascadeLiveSession({
          sessionId: 'm1',
          actions: {
            send: async () => {},
            synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
            watchStream: (_sid, fn) => rt.subscribeFeed((ev, data) => {
              if (data?.sessionId !== 'm1') return
              if (ev === 'message' && data.item?.kind === 'bot') seenBotItems.push(data.item)
              fn(ev, data)
            }),
          },
          getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
          getRunning: () => true,
        })
        await session.start()
        const rec = recognizers[recBefore]
        const emitFeedStream = (frame) => {
          for (const listener of ctx.listeners.get('agent/assistant-stream') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, frame })
          }
        }
        const emitIdle = () => {
          for (const listener of ctx.listeners.get('agent/status') ?? []) {
            if (listener.length < 2) listener({ agent: { id: 'm1' }, status: 'idle' })
          }
        }
        const onSessionEvent = (ctx.listeners.get('session/event') ?? []).find(fn => String(fn).includes("publish('message'"))

        // (a1) failed / cancelled / aborted stream end -> same-turn steer user/message -> same-turn non-streamed bot reply speaks!
        for (const [idx, kind] of ['failed', 'cancelled', 'aborted'].entries()) {
          const turn = 20 + idx
          const baseSeq = 200 + idx * 10
          emitFeedStream({ type: 'start', attemptId: `r5-${kind}`, turn, step: 1 })
          rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: `Steer ${kind}` } }] })
          await tick()
          emitFeedStream({ type: 'end', attemptId: `r5-${kind}`, outcome: { kind } })
          onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: baseSeq, time: baseSeq, data: { source: { kind: 'user' }, content: [{ type: 'text', text: `Steer ${kind}` }] } })
          onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: baseSeq + 1, time: baseSeq + 1, data: { turn, step: 2, message: { content: [{ type: 'text', text: `Spoken after ${kind}.` }] } } })
          await tick()
          assert.equal(seenBotItems.at(-1)?.attemptId, undefined, `feed must not tag post-steer reply with ${kind} attemptId`)
          assert.equal(spoken.at(-1), `Spoken after ${kind}.`, `post-steer reply after ${kind} must be spoken`)
          FakeAudio.all.at(-1)?.end()
          await tick()
        }

        // (a2) dropWriting via agent/status:'idle' (no end outcome) -> same-turn user/message -> same-turn non-streamed bot reply speaks!
        emitFeedStream({ type: 'start', attemptId: 'r5-drop', turn: 30, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Steer after drop' } }] })
        await tick()
        emitIdle()
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 300, time: 300, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Steer after drop' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 301, time: 301, data: { turn: 30, step: 2, message: { content: [{ type: 'text', text: 'Spoken after drop.' }] } } })
        await tick()
        assert.equal(seenBotItems.at(-1)?.attemptId, undefined, 'feed must not tag post-user same-turn reply after dropWriting')
        assert.equal(spoken.at(-1), 'Spoken after drop.', 'same-turn reply after dropWriting + user/message must be spoken')
        FakeAudio.all.at(-1)?.end()
        await tick()

        // (b) Ended attempt WITH matching committedSeq === seq STILL resolves attemptId after user/message and is swallowed!
        const spokenCountBeforeLate = spoken.length
        emitFeedStream({ type: 'start', attemptId: 'r5-late-commit', turn: 31, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Steer late commit' } }] })
        await tick()
        emitFeedStream({ type: 'end', attemptId: 'r5-late-commit', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 310 } })
        onSessionEvent({ id: 'm1' }, { type: 'user/message', seq: 311, time: 311, data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Steer late commit' }] } })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 310, time: 312, data: { turn: 31, step: 1, message: { content: [{ type: 'text', text: 'Late committed stale reply.' }] } } })
        await tick()
        assert.equal(seenBotItems.at(-1)?.attemptId, 'r5-late-commit', 'matching committedSeq must still resolve attemptId after user/message')
        assert.equal(spoken.length, spokenCountBeforeLate, 'late committed stale reply must be swallowed by Cascade')

        // (c) R6 P1-1 end-to-end: overlapping active attempts A & B in feed.js -> A settles while B is active ->
        //     feed.js fails closed (attemptId: undefined, NOT B!), attaches turn/step, and Cascade swallows A while B speaks!
        const spokenBeforeOverlap = spoken.length
        emitFeedStream({ type: 'start', attemptId: 'r6-ov-a', turn: 32, step: 1 })
        rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Steer overlap' } }] })
        await tick()
        emitFeedStream({ type: 'start', attemptId: 'r6-ov-b', turn: 32, step: 1 })
        onSessionEvent({ id: 'm1' }, { type: 'assistant/message', seq: 320, time: 320, data: { turn: 32, step: 1, message: { content: [{ type: 'text', text: 'Replaced overlap reply A.' }] } } })
        await tick()
        assert.equal(seenBotItems.at(-1)?.attemptId, undefined, 'overlapping compatible attempts must not misattribute A to B')
        assert.equal(seenBotItems.at(-1)?.step, 1, 'feed must attach step onto bot message for retiredTurnMatch')
        assert.equal(spoken.length, spokenBeforeOverlap, 'Cascade must swallow stale overlap reply A instead of speaking it as B')
        emitFeedStream({ type: 'end', attemptId: 'r6-ov-a', outcome: { kind: 'abandoned' } })
        emitFeedStream({ type: 'chunk', attemptId: 'r6-ov-b', chunk: { type: 'text-delta', text: 'Fresh overlap reply B.' } })
        emitFeedStream({ type: 'end', attemptId: 'r6-ov-b', outcome: { kind: 'committed', eventType: 'assistant/message', seq: 321 } })
        await tick()
        assert.equal(spoken.at(-1), 'Fresh overlap reply B.', 'new attempt B must still speak cleanly after A is swallowed')
        FakeAudio.all.at(-1)?.end()
        await tick()
        session.stop()
      } finally {
        await ctx.dispose()
        rmSync(home, { recursive: true, force: true, maxRetries: 5 })
      }
    }
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R4 P1: collectWorkspaceContext fails closed on unattributed rightPanel previews for both filePath and DOM selection', () => {
  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    },
  }
  const makeNode = (chain) => {
    const nodes = chain.map(item => ({ ...item, ref: { getAttribute: name => item.attrs?.[name] ?? null } }))
    const el = {
      getAttribute: name => nodes[0]?.attrs?.[name] ?? null,
      closest: (sel) => {
        const parts = sel.split(',').map(s => s.trim())
        for (const item of nodes) {
          if (parts.some(p => item.matches?.includes(p) || (p.startsWith('.') && item.classes?.includes(p.slice(1))))) {
            return item.ref
          }
        }
        return null
      },
    }
    return { parentElement: el }
  }
  const prevWin = globalThis.window
  const unownedPaneNode = makeNode([
    { classes: ['dsb-ws-pane'], matches: ['.dsb-ws-pane[data-preview-tab]'], attrs: { 'data-preview-tab': 'preview:/outside/external.md' } },
    { classes: ['dsb-ws-body'], attrs: { 'data-bt-session': 'bot-pub' } },
    { classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } },
  ])
  globalThis.window = {
    getSelection: () => ({
      isCollapsed: false,
      anchorNode: unownedPaneNode,
      focusNode: unownedPaneNode,
      toString: () => 'Selected secret text from unowned outside preview',
    }),
  }
  try {
    // 1. Legacy unattributed preview entry (missing botId & sessionId) outside Private Bot's workDir ->
    //    MUST fail closed: omit BOTH filePath AND DOM selection!
    const unowned = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/outside/external.md',
          previews: {
            'preview:/outside/external.md': { path: '/outside/external.md', line: 12 },
          },
        },
      },
      panelVisible: true,
    })
    assert.equal(unowned, null, 'unattributed preview must fail closed for both filePath and selection')

    // 2. Same preview pane when NOT in rightPanel.previews and lacking data-bt-session/data-bt-bot -> fail closed!
    const orphanPane = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: { tab: 'files', previews: {} },
      },
      panelVisible: true,
    })
    assert.equal(orphanPane?.selection, undefined, 'unattributed preview DOM pane must not leak selection')

    // 3. Properly attributed preview owned by bot-pub succeeds for both filePath and selection.
    const ownedPaneNode = makeNode([
      { classes: ['dsb-ws-pane'], matches: ['.dsb-ws-pane[data-preview-tab]'], attrs: { 'data-preview-tab': 'preview:/outside/external.md', 'data-bt-session': 'bot-pub', 'data-bt-bot': 'bot-pub' } },
      { classes: ['dsb-ws-body'], attrs: { 'data-bt-session': 'bot-pub' } },
      { classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } },
    ])
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: ownedPaneNode,
        focusNode: ownedPaneNode,
        toString: () => 'Owned preview excerpt',
      }),
    }
    const owned = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/outside/external.md',
          previews: {
            'preview:/outside/external.md': { path: '/outside/external.md', line: 12, sessionId: 'bot-pub', botId: 'bot-pub' },
          },
        },
      },
      panelVisible: true,
    })
    assert.equal(owned?.filePath, '/outside/external.md')
    assert.equal(owned?.selection, 'Owned preview excerpt')

    // 4. R6 P2-4: Desktop boolean ui.details === true (detailsId === null) derives panel owner
    //    from ui.rightPanel?.sessionId ?? ui.subject and fails closed on cross-Bot mismatch!
    const genericPanelNode = makeNode([
      { classes: ['dsb-files-view'] },
      { classes: ['bt-panel'] },
    ])
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: genericPanelNode,
        focusNode: genericPanelNode,
        toString: () => 'Private Bot files tab snippet',
      }),
    }
    const crossByRpSession = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      browserPages: { 'bot-pub': { url: 'https://pub.example', title: 'Pub' } },
      ui: {
        details: true,
        view: 'workspace',
        rightPanel: { tab: 'browser', sessionId: 'bot-priv' },
      },
      panelVisible: true,
    })
    assert.equal(crossByRpSession, null, 'ui.details===true with cross-Bot rightPanel.sessionId must fail closed for tab, browserUrl, and selection')

    const crossBySubject = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: true,
        subject: 'bot-priv',
        view: 'workspace',
        rightPanel: { tab: 'files' },
      },
      panelVisible: true,
    })
    assert.equal(crossBySubject, null, 'ui.details===true with cross-Bot ui.subject must fail closed for tab and selection')

    const sameBySubject = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: true,
        subject: 'bot-pub',
        view: 'workspace',
        rightPanel: { tab: 'files' },
      },
      panelVisible: true,
    })
    assert.equal(sameBySubject?.tab, 'files')
    assert.equal(sameBySubject?.selection, 'Private Bot files tab snippet')
  } finally {
    globalThis.window = prevWin
  }
})

test('R6 P1-2 & P2: zero-text steer silence survives steer user/message commit and echo rejection preserves active transcribing phase', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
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
    const session = createCascadeLiveSession({
      sessionId: 'b-r6',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    const rec = recognizers[0]

    // Case 1: Zero-text steered attempt A (turn 40, step 1) -> end(A) BEFORE user(seq: 400) ->
    //         unattributed stale bot message (seq: 401 > 400, turn: 40, NO step, NO attemptId)
    //         MUST stay silenced by pendingZeroTextSilence (NOT wiped by steer user/message!).
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a1', phase: 'start', turn: 40, step: 1 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Actually check staging' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a1', phase: 'end', turn: 40, step: 1 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 400, text: 'Actually check staging' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 401, turn: 40, text: 'Stale turn 40 answer without step.' } })
    await tick()
    assert.equal(spoken.length, 0, 'stale same-turn unattributed reply after steer user/message must be swallowed')
    // Genuine next-turn reply speaks cleanly afterward.
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 402, turn: 41, step: 1, text: 'Staging is healthy.' } })
    await tick()
    assert.deepEqual(spoken, ['Staging is healthy.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 2: Zero-text steered attempt A (turn 42, step 1) -> end(A) -> user(seq: 420) ->
    //         stale unattributed bot message with NO turn/step/attemptId (seq: 421) MUST fail closed!
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a2', phase: 'start', turn: 42, step: 1 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Switch to prod' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a2', phase: 'end', turn: 42, step: 1 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 420, text: 'Switch to prod' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 421, text: 'Unproven reply with no turn metadata.' } })
    await tick()
    assert.equal(spoken.length, 1, 'unattributed reply lacking turn metadata must fail closed after retired turned attempt')
    // New streaming attempt B unblocks and speaks cleanly.
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-b2', phase: 'start', turn: 43, step: 1 })
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-b2', text: 'Prod is ready.' })
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-b2', phase: 'end', turn: 43, step: 1 })
    await tick()
    assert.equal(spoken.at(-1), 'Prod is ready.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 3: Zero-text steered attempt A (no turn metadata) -> end(A) -> user(NO seq) ->
    //         stale bot(NO seq, NO attemptId) MUST stay silenced (steer user/message without seq must not clear debt!).
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a3', phase: 'start' })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Hold on' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a3', phase: 'end' })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', text: 'Hold on' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', text: 'Stale reply without seq.' } })
    await tick()
    assert.equal(spoken.length, 2, 'stale reply without seq must stay silenced across seq-less steer user/message')
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', text: 'Fresh answer after silence consumed.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Fresh answer after silence consumed.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 4: Zero-text steered attempt A (turn 44, step 1) -> end(A) -> user(seq: 440) ->
    //         provably newer non-streamed reply (turn 45, step 1) STILL speaks cleanly!
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4', phase: 'start', turn: 44, step: 1 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Next question' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4', phase: 'end', turn: 44, step: 1 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 440, text: 'Next question' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 441, turn: 45, step: 1, text: 'Turn forty five answer.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Turn forty five answer.')
    FakeAudio.all.at(-1).end()
    await tick()

    // Case 4b: Turn-bearing stream frame WITHOUT `step` (`retiredStep === null`) must NOT
    //          silence a legitimate same-turn post-steer reply carrying `step` (`msgSeq > steerUserMessageSeq`),
    //          while a stepless same-turn reply still fails closed.
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4b', phase: 'start', turn: 46 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Check logs instead' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4b', phase: 'end', turn: 46 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 460, text: 'Check logs instead' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 461, turn: 46, step: 1, text: 'Logs look clean.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Logs look clean.')
    FakeAudio.all.at(-1).end()
    await tick()

    const countBeforeStepless = spoken.length
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4c', phase: 'start', turn: 47 })
    rec.onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Wait on that' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r6', attemptId: 'r6-a4c', phase: 'end', turn: 47 })
    emit('message', { sessionId: 'b-r6', item: { kind: 'user', seq: 470, text: 'Wait on that' } })
    emit('message', { sessionId: 'b-r6', item: { kind: 'bot', seq: 471, turn: 47, text: 'Stepless same-turn reply.' } })
    await tick()
    assert.equal(spoken.length, countBeforeStepless, 'stepless same-turn unattributed reply must still fail closed')
    session.stop()

    // Case 5 (Antigravity P2): Echo rejection in submitSpoken must NOT drop 'transcribing'
    //         while a second recorded utterance is still transcribing (activeTranscribes.size > 1).
    let audioCb = null
    const track = { enabled: true, stop() {} }
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
      configurable: true,
    })
    globalThis.AudioContext = class FakeAudioCtxEcho {
      constructor() { this.sampleRate = 16000; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} }
        Object.defineProperty(node, 'onaudioprocess', { set(fn) { audioCb = fn }, get() { return audioCb } })
        return node
      }
      close() { return Promise.resolve() }
    }
    globalThis.window = { AudioContext: globalThis.AudioContext }
    let resolveU1, resolveU2
    let asrCount = 0
    const echoPhases = []
    const echoListeners = new Set()
    const echoSession = createCascadeLiveSession({
      sessionId: 'b-r6-echo',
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
            asrCount += 1
            if (asrCount === 1) return new Promise(r => { resolveU1 = r })
            return new Promise(r => { resolveU2 = r })
          },
        }),
        send: async () => {},
        synthesizeSpeech: async () => clip(),
        watchStream: (_sid, fn) => { echoListeners.add(fn); return () => echoListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => false,
      onState: p => echoPhases.push(p),
    })
    await echoSession.start()
    await tick()
    for (const fn of echoListeners) fn('message', { sessionId: 'b-r6-echo', item: { kind: 'bot', seq: 1, text: 'The deployment finished cleanly.' } })
    await tick()
    const pushEcho = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCb({ inputBuffer: { getChannelData: () => buf } })
    }
    const prevPerf = performance.now
    let fakeNow = 20_000
    performance.now = () => fakeNow
    try {
      // U1 interrupts speaking (barge-in echo) -> enters transcribing (activeTranscribes size = 1).
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushEcho(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushEcho(0.001) }
      // U2 finishes recording before U1 resolves -> activeTranscribes size = 2, phase = 'transcribing'.
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushEcho(0.25) }
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushEcho(0.001) }
    } finally {
      performance.now = prevPerf
    }
    assert.equal(echoPhases.at(-1), 'transcribing')
    // U1 resolves with echo text while U2 is STILL transcribing -> phase MUST remain 'transcribing'!
    resolveU1({ ok: true, value: { text: 'deployment finished cleanly' } })
    await tick()
    await tick()
    assert.equal(echoPhases.at(-1), 'transcribing', 'echo rejection must keep transcribing phase while U2 is still in flight')
    resolveU2({ ok: true, value: { text: 'Open the report' } })
    await tick()
    await tick()
    assert.equal(echoPhases.at(-1), 'thinking')
    echoSession.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R6 P1-3: Gemini Live mute/suspend/interrupt during toolCall bridge or pre-first-frame window silences subsequent audio', async () => {
  setupAudioEnv()
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const track = { enabled: true, stop() {} }
  Object.defineProperty(globalThis, 'navigator', {
    value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
    configurable: true,
  })
  let startedSources = 0
  globalThis.AudioContext = class FakeAudioCtxGem {
    constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
    createMediaStreamSource() { return { connect() {}, disconnect() {} } }
    createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
    createScriptProcessor() { return { connect() {}, disconnect() {} } }
    createBuffer(_ch, len) { return { duration: len / 24000, copyToChannel() {} } }
    createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {} } }
    close() { return Promise.resolve() }
  }
  const sockets = []
  globalThis.WebSocket = class FakeWsGem {
    constructor() { this.readyState = 1; this.sent = []; sockets.push(this) }
    send(d) { this.sent.push(JSON.parse(d)) }
    close() { this.readyState = 3 }
  }
  globalThis.WebSocket.OPEN = 1
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    let resolveTool = null
    const captions = []
    const phases = []
    const session = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-gem-tool',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: () => new Promise(r => { resolveTool = r }),
      },
      onState: p => phases.push(p),
      onCaption: c => captions.push(c),
    })
    const pending = session.start()
    await tick()
    sockets[0].onopen?.()
    await pending
    sockets[0].onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()

    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 1000, -1000]).buffer).toString('base64')

    // (a) interrupt() DURING pending toolCall bridge latches silence across toolResponse -> post-tool modelTurn!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-1', name: 'dispatch_work', args: { instruction: 'run tests' } }] } }) })
    await tick()
    assert.equal(phases.at(-1), 'thinking')
    session.interrupt()
    assert.equal(phases.at(-1), 'listening')
    resolveTool({ ok: true })
    await tick()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Post-tool suppressed', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 0, 'interrupt during toolCall must silence post-tool audio')
    assert.equal(captions.length, 0, 'interrupt during toolCall must silence post-tool captions')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    // Next turn plays normally.
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Fresh turn 1', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1)
    assert.equal(captions.at(-1)?.text, 'Fresh turn 1')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (b) mute() during pending toolCall -> unmute() before tool finishes -> post-tool audio STILL silenced until turnComplete!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-2', name: 'dispatch_work', args: { instruction: 'deploy' } }] } }) })
    await tick()
    session.mute()
    session.unmute()
    resolveTool({ ok: true })
    await tick()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed after mute/unmute', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1, 'mute during toolCall must stay latched across toolResponse even after unmute')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (c) Pre-first-frame window after toolResponse: Read Aloud suspend + resume BEFORE first audio chunk ->
    //     post-tool audio stays silenced until turnComplete, then next turn plays normally!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-3', name: 'dispatch_work', args: { instruction: 'check' } }] } }) })
    await tick()
    resolveTool({ ok: true })
    await tick()
    await tick()
    speechController.toggleMessage({
      key: 'm:gem-pre-frame-suspend',
      text: 'Read aloud interrupts.',
      prefs: { deepseekServices: { tts: 'deepseek', voice: 'stella' } },
      synthesizeSpeech: async () => clip(),
    })
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed pre-frame', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1, 'Read Aloud suspend during pre-first-frame window must silence post-tool audio')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Fresh turn 2', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2)
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (d) Pre-first-frame window after notifyWorkEvent(): interrupt() before first audio frame silences incoming audio!
    session.notifyWorkEvent('CI finished')
    session.interrupt()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Suppressed work announcement', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2, 'interrupt right after notifyWorkEvent must silence pre-first-frame audio')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()

    // (e) modelTurn arriving while muted drops audio/caption AND latches silence across mid-turn unmute!
    session.mute()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'While muted part 1', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2)
    assert.equal(captions.at(-1)?.text, 'Fresh turn 2')
    session.unmute()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'While muted part 2', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 2, 'mid-turn unmute must not leak tail half of a turn that started while muted')
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { turnComplete: true } }) })
    await tick()
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'After unmute new turn', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 3)
    assert.equal(captions.at(-1)?.text, 'After unmute new turn')

    // (f) R7 P1: Stale toolCall promise from disconnected session #1 resolving AFTER session #2
    //     starts its own toolCall (even with the same call id) MUST NOT corrupt session #2's
    //     geminiToolCallsInFlight counter or delete session #2's pendingGeminiToolCalls entry!
    const resolvers = []
    const sReconnect = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-gem-reconnect',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: () => new Promise(r => { resolvers.push(r) }),
      },
      onState: p => phases.push(p),
      onCaption: c => captions.push(c),
    })
    const start1 = sReconnect.start()
    await tick()
    const ws1 = sockets.at(-1)
    ws1.onopen?.()
    await start1
    ws1.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    // Session #1 starts toolCall with id 'shared-call-id' (remains pending).
    ws1.onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'shared-call-id', name: 'dispatch_work', args: { instruction: 'old work' } }] } }) })
    await tick()
    assert.equal(resolvers.length, 1)
    // Session #1 disconnects -> reconnect as session #2 via unmute().
    ws1.onclose?.()
    await tick()
    sReconnect.unmute()
    await tick()
    const ws2 = sockets.at(-1)
    assert.notEqual(ws2, ws1)
    ws2.onopen?.()
    await tick()
    ws2.onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()
    // Session #2 starts its own toolCall with the SAME id 'shared-call-id'.
    ws2.onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'shared-call-id', name: 'dispatch_work', args: { instruction: 'new work' } }] } }) })
    await tick()
    assert.equal(resolvers.length, 2)
    const sentBeforeStale = ws2.sent.length
    // Stale promise #1 resolves while session #2's toolCall is still in flight!
    resolvers[0]({ ok: true })
    await tick()
    await tick()
    assert.equal(ws2.sent.length, sentBeforeStale, 'stale session #1 toolCall must not send on session #2')
    // Interrupt session #2 while toolCall #2 is in flight -> MUST still latch silence (proving geminiToolCallsInFlight > 0)!
    sReconnect.interrupt()
    // Now session #2's own toolCall resolves -> MUST still send toolResponse for 'shared-call-id'!
    resolvers[1]({ ok: true })
    await tick()
    await tick()
    assert.equal(ws2.sent.length, sentBeforeStale + 1, 'session #2 toolResponse must NOT be dropped by stale session #1 cleanup')
    assert.equal(ws2.sent.at(-1)?.toolResponse?.functionResponses?.[0]?.id, 'shared-call-id')
    // Post-tool audio from interrupted session #2 MUST stay silenced!
    const audioBeforePostTool = startedSources
    ws2.onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'Interrupted s2 audio', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, audioBeforePostTool, 'session #2 interrupt during toolCall must stay latched after stale session #1 promise settled')
    sReconnect.stop()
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

test('R7 P2: Cascade start() idempotent restart resets sawSteerUserMessage and pendingZeroTextMeta', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognitionRestart {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognitionRestart }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r7-restart',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }

    await session.start()
    // Leave sawSteerUserMessage = true and pendingZeroTextMeta = { turn: 50, step: 1 } before restart.
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-old', phase: 'start', turn: 50, step: 1 })
    recognizers.at(-1).onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Old steer' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-old', phase: 'end', turn: 50, step: 1 })
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'user', seq: 500, text: 'Old steer' } })

    // Idempotent restart via start() without stop() MUST reset sawSteerUserMessage and pendingZeroTextMeta.
    await session.start()
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-new', phase: 'start', turn: 60, step: 1 })
    recognizers.at(-1).onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Fresh steer' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r7-restart', attemptId: 'r7-new', phase: 'end', turn: 60, step: 1 })
    // If sawSteerUserMessage had leaked from before restart, this steer user/message would prematurely clear silence!
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'user', seq: 600, text: 'Fresh steer' } })
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'bot', seq: 601, turn: 60, text: 'Stale turn 60 reply.' } })
    await tick()
    assert.equal(spoken.length, 0, 'steer user/message after idempotent start() must not prematurely clear zero-text silence')
    emit('message', { sessionId: 'b-r7-restart', item: { kind: 'bot', seq: 602, turn: 61, step: 1, text: 'Turn 61 reply.' } })
    await tick()
    assert.deepEqual(spoken, ['Turn 61 reply.'])
    FakeAudio.all.at(-1)?.end()
    await tick()
    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R8 P1: retiredAttempts and silencedCoverText heuristics never swallow explicitly attributed non-retired attempts', async () => {
  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognitionR8 {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognitionR8 }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r8-attr',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // (a1) Attempt 'a1' on (turn: 1, step: 0) is retired and aborts without settling ->
    //      non-streamed retry attempt 'a2' on the SAME (turn: 1, step: 0) with explicit attemptId: 'a2'
    //      delivers multi-block assistant/message -> ALL blocks MUST be spoken!
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a1', text: 'Aborted draft on turn one.' })
    session.interrupt()
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a1', phase: 'end', turn: 1, step: 0 })
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'a2', text: 'Retry block zero.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Retry block zero.', 'explicit non-retired attemptId a2 on same (turn, step) must not be swallowed by retired a1')
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 10, block: 1, turn: 1, step: 0, attemptId: 'a2', text: 'Retry block one.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Retry block one.', 'block 1 of explicit non-retired attemptId a2 must also be spoken')
    FakeAudio.all.at(-1).end()
    await tick()

    // (a2) Attempt 'a3' on (turn: 2, step: 0) is retired -> retry attempt 'a4' on SAME (turn: 2, step: 0)
    //      streams block 0 and then commits block 0 (draining streamedCoverText) + unstreamed block 1 ->
    //      block 1 with explicit attemptId: 'a4' MUST NOT be dropped by retired 'a3' on (turn: 2, step: 0)!
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a3', phase: 'start', turn: 2, step: 0 })
    recognizers.at(-1).onresult({ resultIndex: 0, results: [{ isFinal: true, 0: { transcript: 'Retry cleanly' } }] })
    await tick()
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a3', phase: 'end', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a4', phase: 'start', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a4', text: 'Streamed block zero.' })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a4', phase: 'end', turn: 2, step: 0 })
    await tick()
    assert.equal(spoken.at(-1), 'Streamed block zero.')
    FakeAudio.all.at(-1).end()
    await tick()
    // Block 0 drains streamedCoverText.
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 20, block: 0, turn: 2, step: 0, attemptId: 'a4', text: 'Streamed block zero.' } })
    await tick()
    // Block 1 was unstreamed and arrives with explicit attemptId: 'a4' (streamedCoverText is now empty!).
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 20, block: 1, turn: 2, step: 0, attemptId: 'a4', text: 'Unstreamed block one.' } })
    await tick()
    assert.equal(spoken.at(-1), 'Unstreamed block one.', 'block 1 of streamed attempt a4 must not be dropped by retired a3 heuristic')
    FakeAudio.all.at(-1).end()
    await tick()

    // (b) Later turn with explicit non-retired attemptId 'a6' repeating >=12 chars of an earlier
    //     retired attempt 'a5' (and active silencedCoverText from 'a5') MUST speak and NOT be suppressed,
    //     while an UNATTRIBUTED (attemptId: undefined) duplicate of 'a5' IS still suppressed!
    const repeatedText = 'The deployment completed with zero errors on staging.'
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a5', phase: 'start', turn: 3, step: 0 })
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a5', text: repeatedText })
    await tick()
    FakeAudio.all.at(-1)?.end()
    await tick()
    session.interrupt()
    emit('stream', { sessionId: 'b-r8-attr', attemptId: 'a5', phase: 'end', turn: 3, step: 0 })
    // User asks again -> non-streamed reply from NEW attempt 'a6' repeats the exact same text!
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'user', seq: 30, text: 'Repeat that' } })
    const countBeforeA6 = spoken.length
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 31, turn: 4, step: 0, attemptId: 'a6', text: repeatedText } })
    await tick()
    assert.equal(spoken.length, countBeforeA6 + 1, 'explicit non-retired attemptId a6 repeating retired text must speak')
    assert.equal(spoken.at(-1), repeatedText)
    FakeAudio.all.at(-1).end()
    await tick()

    // Control: unattributed (no attemptId) stale reply matching retired 'a5' IS still swallowed!
    const countBeforeUnattr = spoken.length
    emit('message', { sessionId: 'b-r8-attr', item: { kind: 'bot', seq: 32, turn: 3, step: 0, text: repeatedText } })
    await tick()
    assert.equal(spoken.length, countBeforeUnattr, 'unattributed stale reply matching retired a5 must still be swallowed')

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('R9 P1-1, P1-2, P2-1, P2-2: multi-block pre-end dedup, recordingUtterance stream capture, multi-owner panel check, and strict live header regex', async () => {
  // P2-2: speech-playback plainSpeakableText preserves ordinary [Live ...] lines while stripping [Live voice · ...].
  assert.equal(plainSpeakableText('[Live demo]\nReady'), '[Live demo]\nReady')
  assert.equal(plainSpeakableText('[Live update]\nDone'), '[Live update]\nDone')
  assert.equal(plainSpeakableText('[LIVE]\nNow playing'), '[LIVE]\nNow playing')
  assert.equal(plainSpeakableText('[Live voice · speak short]\nReady'), 'Ready')

  // P2-1: context-collector validates EVERY non-null panel owner (detailsId, rightPanel.sessionId, subject)
  //       instead of letting matching ui.details shadow a mismatched rightPanel.sessionId or ui.subject.
  const roster = {
    bots: [
      { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    ],
    byId: {
      'bot-pub': { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' },
      'bot-priv': { id: 'bot-priv', name: 'Private', sessionId: 'bot-priv', private: true, workDir: '/work/private' },
    },
  }
  const shadowedRightPanel = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    browserPages: { 'bot-pub': { url: 'https://pub.example', title: 'Pub' } },
    ui: {
      details: 'bot-pub',
      view: 'workspace',
      rightPanel: { tab: 'files', sessionId: 'bot-priv' },
    },
    panelVisible: true,
  })
  assert.equal(shadowedRightPanel, null, 'mismatched rightPanel.sessionId must fail closed even when ui.details matches sessionId')

  const shadowedSubject = collectWorkspaceContext({
    sessionId: 'bot-pub',
    roster,
    ui: {
      details: 'bot-pub',
      subject: 'bot-priv',
      view: 'workspace',
      rightPanel: { tab: 'files' },
    },
    panelVisible: true,
  })
  assert.equal(shadowedSubject, null, 'mismatched ui.subject must fail closed even when ui.details matches sessionId')

  setupAudioEnv()
  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  const recognizers = []
  class FakeRecognitionR9 {
    constructor() { recognizers.push(this) }
    start() {} stop() {} abort() {}
  }
  globalThis.window = { SpeechRecognition: FakeRecognitionR9 }
  Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
  globalThis.requestAnimationFrame = () => 1
  globalThis.cancelAnimationFrame = () => {}

  try {
    // P1-1: Multi-block assistant/message arriving BEFORE stream phase:'end' must speak block 1 ONCE (not twice!)
    //       and still speak any unspoken tail on block 1 without re-speaking already-spoken sentences.
    const streamListeners = new Set()
    const spoken = []
    const session = createCascadeLiveSession({
      sessionId: 'b-r9-mb',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()

    // (a1) Both blocks streamed completely before block 0 & block 1 settle ahead of phase:'end'.
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-1', phase: 'start', turn: 1, step: 0 })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-1', text: 'Block zero complete. Block one complete. ' })
    await tick()
    assert.deepEqual(spoken, ['Block zero complete.', 'Block one complete.'])
    FakeAudio.all.at(-1).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'mb-1', text: 'Block zero complete.' } })
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 10, block: 1, turn: 1, step: 0, attemptId: 'mb-1', text: 'Block one complete.' } })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-1', phase: 'end', turn: 1, step: 0 })
    await tick()
    assert.deepEqual(spoken, ['Block zero complete.', 'Block one complete.'], 'block 1 arriving before stream end must NOT be double-spoken')

    // (a2) Block 0 and first sentence of block 1 streamed; trailing sentence of block 1 unstreamed;
    //      block 0 & block 1 arrive BEFORE phase:'end' -> only the unspoken tail speaks!
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-2', phase: 'start', turn: 2, step: 0 })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-2', text: 'Part A ready. Part B started. ' })
    await tick()
    assert.deepEqual(spoken.slice(-2), ['Part A ready.', 'Part B started.'])
    FakeAudio.all.at(-1).end()
    await tick()
    FakeAudio.all.at(-1).end()
    await tick()
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 20, block: 0, turn: 2, step: 0, attemptId: 'mb-2', text: 'Part A ready.' } })
    emit('message', { sessionId: 'b-r9-mb', item: { kind: 'bot', seq: 20, block: 1, turn: 2, step: 0, attemptId: 'mb-2', text: 'Part B started. Part B finished!' } })
    emit('stream', { sessionId: 'b-r9-mb', attemptId: 'mb-2', phase: 'end', turn: 2, step: 0 })
    await tick()
    assert.equal(spoken.at(-1), 'Part B finished!', 'unspoken tail of block 1 must speak once without re-speaking Part B started')
    assert.equal(spoken.filter(s => s.includes('Part B started.')).length, 1)
    FakeAudio.all.at(-1).end()
    await tick()
    session.stop()

    // P1-2: Stream chunks arriving during recordingUtterance === true must update lastStreamRaw,
    //       and submitSpoken must retire activeAttemptId even when streamInFlight flipped false on end
    //       during recordingUtterance, so Turn 1 never leaks AND pendingZeroTextSilence is NOT falsely armed.
    let audioCb = null
    const track = { enabled: true, stop() {} }
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
      configurable: true,
    })
    globalThis.AudioContext = class FakeAudioCtxRec {
      constructor() { this.sampleRate = 16000; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() {
        const node = { connect() {}, disconnect() {} }
        Object.defineProperty(node, 'onaudioprocess', { set(fn) { audioCb = fn }, get() { return audioCb } })
        return node
      }
      close() { return Promise.resolve() }
    }
    globalThis.window = { AudioContext: globalThis.AudioContext }

    const recListeners = new Set()
    const recSpoken = []
    let nextAsrText = 'Check the new build'
    const recSession = createCascadeLiveSession({
      sessionId: 'b-r9-rec',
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
          transcribe: async () => ({ ok: true, value: { text: nextAsrText } }),
        }),
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { recSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { recListeners.add(fn); return () => recListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella', asr: false } }),
      getRunning: () => true,
    })
    const emitRec = (ev, data) => { for (const fn of recListeners) fn(ev, data) }
    await recSession.start()
    await tick()

    const pushRec = (amp) => {
      const buf = new Float32Array(1024).fill(amp)
      audioCb({ inputBuffer: { getChannelData: () => buf } })
    }
    const prevPerf = performance.now
    let fakeNow = 30_000
    performance.now = () => fakeNow
    try {
      // (b1) att-rec-1 starts, user begins speaking (recordingUtterance=true), chunks + end arrive
      //      DURING recordingUtterance, then user finishes speaking -> submitSpoken retires att-rec-1
      //      with cover populated so BOTH attributed & unattributed stale messages are swallowed!
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-1', phase: 'start', turn: 10, step: 0 })
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushRec(0.25) }
      // Now recordingUtterance === true!
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-1', text: 'Stale pre-steer answer during recording.' })
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-1', phase: 'end', turn: 10, step: 0 })
      // User finishes speaking -> ASR resolves -> submitSpoken runs!
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushRec(0.001) }
    } finally {
      performance.now = prevPerf
    }
    await tick()
    await tick()
    // Unattributed settled message from att-rec-1 arrives after submitSpoken -> MUST be swallowed via captured cover!
    emitRec('message', { sessionId: 'b-r9-rec', item: { kind: 'bot', seq: 100, text: 'Stale pre-steer answer during recording.' } })
    await tick()
    assert.equal(recSpoken.length, 0, 'stale pre-steer reply streamed during recordingUtterance must be retired and swallowed')
    // Non-streamed Turn 2 reply speaks cleanly afterward!
    emitRec('message', { sessionId: 'b-r9-rec', item: { kind: 'bot', seq: 101, turn: 11, step: 0, text: 'New build is green.' } })
    await tick()
    assert.deepEqual(recSpoken, ['New build is green.'])
    FakeAudio.all.at(-1).end()
    await tick()

    // (b2) att-rec-2 streams chunks during recordingUtterance WITHOUT ending yet; submitSpoken runs
    //      with cover populated -> when att-rec-2 ends afterward, pendingZeroTextSilence is NOT armed
    //      so a non-streamed Turn 3 reply speaks even if att-rec-2 never emits a settled message!
    performance.now = () => fakeNow
    try {
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-2', phase: 'start', turn: 12, step: 0 })
      for (let i = 0; i < 6; i += 1) { fakeNow += 60; pushRec(0.25) }
      emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-2', text: 'Aborted reply streamed while user spoke.' })
      nextAsrText = 'Skip that and check staging'
      for (let i = 0; i < 25; i += 1) { fakeNow += 80; pushRec(0.001) }
    } finally {
      performance.now = prevPerf
    }
    await tick()
    await tick()
    emitRec('stream', { sessionId: 'b-r9-rec', attemptId: 'att-rec-2', phase: 'end', turn: 12, step: 0 })
    // att-rec-2 never commits a settled message; non-streamed Turn 3 arrives without seq/turn ->
    // MUST speak because att-rec-2 had non-empty cover and did NOT falsely arm pendingZeroTextSilence!
    emitRec('message', { sessionId: 'b-r9-rec', item: { kind: 'bot', text: 'Staging looks healthy.' } })
    await tick()
    assert.equal(recSpoken.at(-1), 'Staging looks healthy.', 'captured cover during recordingUtterance must prevent false pendingZeroTextSilence')
    FakeAudio.all.at(-1).end()
    await tick()
    recSession.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('klarkxy fixes: decoupled activeAttemptId on leftover cover, Gemini toolCallCancellation release, inline code image syntax, privateArchives, benign aria-hidden, and subagent scroll ownership', async () => {
  // 1. speech-playback: inline code `![alt]` and prose `![alt] ...` are NOT truncated, while
  //    real mid-stream unclosed images still strip cleanly.
  assert.equal(plainSpeakableText('Use `![alt]` to add an image.'), 'Use ![alt] to add an image.')
  assert.equal(plainSpeakableText('Use ![alt] to add an image.'), 'Use ![alt] to add an image.')
  assert.equal(plainSpeakableText('Check `![img](https://example.com/a.png)` syntax.'), 'Check ![img](https://example.com/a.png) syntax.')
  assert.equal(plainSpeakableText('Intro.\n![Arch'), 'Intro.')
  assert.equal(plainSpeakableText('Intro.\n![Arch diagram]'), 'Intro.')
  assert.equal(plainSpeakableText('Intro.\n![Arch diagram](https://example.com/a.png'), 'Intro.')

  // 2. context-collector: roster.privateArchives blocks deleted private Bot directories,
  //    benign aria-hidden code-preview line numbers / KaTeX / SVG do not kill selections,
  //    hidden aria-hidden parents & .dsb-secret stay blocked, and [data-bt-scroll data-bt-session]
  //    keeps subagent bubbles and thinking/tool rows consistent.
  const matchesSimple = (el, rawSel) => {
    const sel = rawSel.trim()
    if (!sel) return false
    const tokens = sel.match(/(?:^[a-zA-Z0-9-]+|\.[a-zA-Z0-9_-]+|\[[^\]]+\])/g)
    if (!tokens || tokens.join('') !== sel) return false
    for (const tok of tokens) {
      if (tok.startsWith('.')) { if (!el.classes.has(tok.slice(1))) return false }
      else if (tok.startsWith('[')) {
        const inner = tok.slice(1, -1)
        const eq = inner.indexOf('=')
        if (eq === -1) { if (!(inner in el.attrs) || el.attrs[inner] == null) return false }
        else {
          const k = inner.slice(0, eq)
          const v = inner.slice(eq + 1).replace(/^["']|["']$/g, '')
          if (el.attrs[k] !== v) return false
        }
      } else if (el.tag !== tok.toLowerCase()) return false
    }
    return true
  }
  const makeEl = ({ tag = 'div', classes = [], attrs = {}, parent = null } = {}) => {
    const el = {
      tag: tag.toLowerCase(),
      classes: new Set(classes),
      attrs: { ...attrs },
      parentElement: parent,
      children: [],
      getAttribute(name) { return name in this.attrs ? this.attrs[name] : null },
      closest(selector) {
        const parts = selector.split(',')
        let cur = this
        while (cur) {
          if (parts.some(p => matchesSimple(cur, p))) return cur
          cur = cur.parentElement
        }
        return null
      },
      querySelector(selector) {
        const parts = selector.split(',')
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) return node
          stack.push(...node.children)
        }
        return null
      },
      querySelectorAll(selector) {
        const parts = selector.split(',')
        const out = []
        const stack = [...this.children]
        while (stack.length > 0) {
          const node = stack.shift()
          if (parts.some(p => matchesSimple(node, p))) out.push(node)
          stack.push(...node.children)
        }
        return out
      },
    }
    if (parent) parent.children.push(el)
    return el
  }

  const roster = {
    bots: [{ id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' }],
    byId: { 'bot-pub': { id: 'bot-pub', name: 'Public', sessionId: 'bot-pub', private: false, workDir: '/work/public' } },
    privateArchives: [{ id: 'bot-deleted-priv', name: 'Deleted Private', workDir: '/work/deleted-private' }],
  }

  const prevWin = globalThis.window
  const prevNavDesc = Object.getOwnPropertyDescriptor(globalThis, 'navigator')
  const prevAudioCtx = globalThis.AudioContext
  const prevWs = globalThis.WebSocket
  const prevRaf = globalThis.requestAnimationFrame
  const prevCaf = globalThis.cancelAnimationFrame
  const prevDsBotApp = globalThis.dsBotApp
  delete globalThis.dsBotApp

  try {
    // 2a. Deleted Private Bot workDir in roster.privateArchives MUST be blocked even on owned preview entry!
    globalThis.window = {}
    const archivedLeak = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/work/deleted-private/secret.md',
          previews: {
            'preview:/work/deleted-private/secret.md': {
              path: '/work/deleted-private/secret.md',
              sessionId: 'bot-pub',
              botId: 'bot-pub',
            },
          },
        },
      },
      panelVisible: true,
    })
    assert.equal(archivedLeak, null, 'roster.privateArchives workDir must never leak into another Bot Live context')

    // 2b. Multi-line code selection spanning aria-hidden="true" .dsb-pv-ln gutter cell IS ALLOWED,
    //     while a hidden parent aria-hidden="true" wrapper around .dsb-pv-ln IS REJECTED!
    const panel = makeEl({ classes: ['bt-panel'], attrs: { 'data-bt-subject': 'bot-pub' } })
    const wsBody = makeEl({ classes: ['dsb-ws-body'], attrs: { 'data-bt-session': 'bot-pub' }, parent: panel })
    const previewPane = makeEl({
      classes: ['dsb-ws-pane'],
      attrs: { 'data-preview-tab': 'preview:/work/public/app.js', 'data-bt-session': 'bot-pub', 'data-bt-bot': 'bot-pub' },
      parent: wsBody,
    })
    const table = makeEl({ tag: 'table', parent: previewPane })
    const line1 = makeEl({ tag: 'td', classes: ['dsb-pv-code'], parent: table })
    const lineNum2 = makeEl({ tag: 'td', classes: ['dsb-pv-ln'], attrs: { 'aria-hidden': 'true' }, parent: table })
    const line2 = makeEl({ tag: 'td', classes: ['dsb-pv-code'], parent: table })
    const makeRange = (start, end, common, intersecting) => ({
      startContainer: { parentElement: start },
      endContainer: { parentElement: end },
      commonAncestorContainer: common,
      intersectsNode: node => intersecting.includes(node),
      cloneContents: () => ({
        querySelectorAll: sel => intersecting.filter(n => sel.split(',').some(p => matchesSimple(n, p))),
      }),
    })
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: { parentElement: line1 },
        focusNode: { parentElement: line2 },
        rangeCount: 1,
        getRangeAt: () => makeRange(line1, line2, table, [lineNum2]),
        toString: () => 'const a = 1\nconst b = 2',
      }),
    }
    const multiLineCode = collectWorkspaceContext({
      sessionId: 'bot-pub',
      roster,
      ui: {
        details: 'bot-pub',
        view: 'workspace',
        rightPanel: {
          tab: 'preview:/work/public/app.js',
          previews: { 'preview:/work/public/app.js': { path: '/work/public/app.js', sessionId: 'bot-pub', botId: 'bot-pub' } },
        },
      },
      panelVisible: true,
    })
    assert.equal(multiLineCode?.selection, 'const a = 1 const b = 2', 'multi-line code selection across aria-hidden .dsb-pv-ln must be allowed')

    // .dsb-secret inside .katex-html MUST still be blocked!
    const chat = makeEl({ classes: ['dsb-chat'], attrs: { 'data-bt-session': 'bot-pub' } })
    const msg = makeEl({ attrs: { 'data-bt-message-session': 'bot-pub' }, parent: chat })
    const katex = makeEl({ tag: 'span', classes: ['katex-html'], attrs: { 'aria-hidden': 'true' }, parent: msg })
    const secretInKatex = makeEl({ tag: 'span', classes: ['dsb-secret'], parent: katex })
    globalThis.window = {
      getSelection: () => ({
        isCollapsed: false,
        anchorNode: { parentElement: msg },
        focusNode: { parentElement: msg },
        rangeCount: 1,
        getRangeAt: () => makeRange(msg, msg, msg, [katex, secretInKatex]),
        toString: () => 'Equation sk-secret-token',
      }),
    }
    assert.equal(collectWorkspaceContext({ sessionId: 'bot-pub', roster, ui: { details: null }, panelVisible: false }), null, '.dsb-secret inside .katex-html must stay blocked')

    // 2c. Subagent view: [data-bt-scroll data-bt-session="sub-s1"] inside parent [data-bt-center]
    //     whose .bt-head has data-bt-session="bot-pub" rejects BOTH subagent chat bubbles AND thinking/tool rows!
    const center = makeEl({ attrs: { 'data-bt-center': '' } })
    makeEl({ classes: ['bt-head'], attrs: { 'data-bt-session': 'bot-pub' }, parent: center })
    const subScroll = makeEl({ classes: ['dsb-scroll'], attrs: { 'data-bt-scroll': '', 'data-bt-session': 'sub-s1' }, parent: center })
    const subBubble = makeEl({ attrs: { 'data-bt-message-session': 'sub-s1' }, parent: subScroll })
    const subToolRow = makeEl({ classes: ['dsb-tool-out'], parent: subScroll })
    for (const [label, el] of [['subagent bubble', subBubble], ['subagent tool/thinking row', subToolRow]]) {
      globalThis.window = {
        getSelection: () => ({
          isCollapsed: false,
          anchorNode: { parentElement: el },
          focusNode: { parentElement: el },
          toString: () => `Selected text from ${label}`,
        }),
      }
      assert.equal(
        collectWorkspaceContext({ sessionId: 'bot-pub', roster, ui: { details: null }, panelVisible: false }),
        null,
        `${label} inside subagent scroll container must be consistently rejected`,
      )
    }

    // 3. cascade-session: decoupled activeAttemptId when settled block 0 arrives before phase:'end'
    //    with non-empty leftover cover (e.g. host stripped streamed tool tags): next tool step
    //    starting while block 0 is STILL playing MUST NOT call stopPlayback() and cut off speech!
    setupAudioEnv()
    const recognizers = []
    class FakeRecKlarkxy {
      constructor() { recognizers.push(this) }
      start() {} stop() {} abort() {}
    }
    globalThis.window = { SpeechRecognition: FakeRecKlarkxy }
    Object.defineProperty(globalThis, 'navigator', { value: { language: 'en-US' }, configurable: true })
    globalThis.requestAnimationFrame = () => 1
    globalThis.cancelAnimationFrame = () => {}

    const cascadeListeners = new Set()
    const cascadeSpoken = []
    const cascade = createCascadeLiveSession({
      sessionId: 'b-klarkxy',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { cascadeSpoken.push(text); return clip() },
        watchStream: (_sid, fn) => { cascadeListeners.add(fn); return () => cascadeListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => true,
    })
    const emitC = (ev, data) => { for (const fn of cascadeListeners) fn(ev, data) }
    await cascade.start()

    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-1', phase: 'start', turn: 1, step: 0 })
    // Stream emits valid spoken sentence + leaked markup paragraph that host strips from settled text.
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-1', text: 'I will check that.\n\nLeaked tool marker.' })
    await tick()
    const firstClip = FakeAudio.all.at(-1)
    assert.ok(firstClip, 'first spoken clip started')
    assert.equal(firstClip.paused, false, 'first spoken clip is still playing')
    // Host delivers settled block 0 (stripped of leaked marker) BEFORE phase:'end' -> leftover is non-empty!
    emitC('message', { sessionId: 'b-klarkxy', item: { kind: 'bot', seq: 10, block: 0, turn: 1, step: 0, attemptId: 'step-1', text: 'I will check that.' } })
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-1', phase: 'end', turn: 1, step: 0 })
    // Tool step 2 starts IMMEDIATELY while firstClip is STILL PLAYING!
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-2', phase: 'start', turn: 1, step: 1 })
    assert.equal(firstClip.paused, false, 'next tool step MUST NOT abort still-playing speech from settled step-1')
    firstClip.end()
    await tick()
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-2', text: 'All checks passed.' })
    emitC('stream', { sessionId: 'b-klarkxy', attemptId: 'step-2', phase: 'end', turn: 1, step: 1 })
    await tick()
    assert.equal(cascadeSpoken.at(-1), 'All checks passed.')
    FakeAudio.all.at(-1)?.end()
    await tick()
    cascade.stop()

    // 4. realtime-session: toolCallCancellation releases activeGeminiToolCalls immediately so
    //    silencedGeminiTurn clears and subsequent Gemini replies play even while the cancelled
    //    local bridge Promise is still pending!
    const track = { enabled: true, stop() {} }
    Object.defineProperty(globalThis, 'navigator', {
      value: { language: 'en-US', mediaDevices: { getUserMedia: async () => ({ getTracks: () => [track], getAudioTracks: () => [track] }) } },
      configurable: true,
    })
    let startedSources = 0
    globalThis.AudioContext = class FakeAudioCtxCancel {
      constructor() { this.sampleRate = 24000; this.currentTime = 0; this.destination = {} }
      createMediaStreamSource() { return { connect() {}, disconnect() {} } }
      createGain() { return { gain: { value: 0 }, connect() {}, disconnect() {} } }
      createScriptProcessor() { return { connect() {}, disconnect() {} } }
      createBuffer(_ch, len) { return { duration: len / 24000, copyToChannel() {} } }
      createBufferSource() { return { connect() {}, start() { startedSources += 1 }, stop() {} } }
      close() { return Promise.resolve() }
    }
    const sockets = []
    globalThis.WebSocket = class FakeWsCancel {
      constructor() { this.readyState = 1; this.sent = []; sockets.push(this) }
      send(d) { this.sent.push(JSON.parse(d)) }
      close() { this.readyState = 3 }
    }
    globalThis.WebSocket.OPEN = 1

    let resolveCancelledTool = null
    const gemCaptions = []
    const gemPhases = []
    const gem = createRealtimeLiveSession({
      provider: 'gemini',
      sessionId: 'b-gem-cancel',
      actions: {
        createRealtimeSession: async () => ({ token: 'tok', wsUrl: 'wss://example.test/ws', instructions: 'hi' }),
        send: () => new Promise(r => { resolveCancelledTool = r }),
      },
      onState: p => gemPhases.push(p),
      onCaption: c => gemCaptions.push(c),
    })
    const gemStart = gem.start()
    await tick()
    sockets[0].onopen?.()
    await gemStart
    sockets[0].onmessage?.({ data: JSON.stringify({ setupComplete: {} }) })
    await tick()

    const pcmChunk = Buffer.from(new Int16Array([1000, -1000, 1000, -1000]).buffer).toString('base64')
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCall: { functionCalls: [{ id: 'tc-cancel', name: 'dispatch_work', args: { instruction: 'long task' } }] } }) })
    await tick()
    assert.equal(gemPhases.at(-1), 'thinking')
    // Mute -> unmute latches silencedGeminiTurn while tool call is pending.
    gem.mute()
    gem.unmute()
    // Gemini cancels tc-cancel and interrupts old turn while bridge Promise is STILL pending!
    sockets[0].onmessage?.({ data: JSON.stringify({ toolCallCancellation: { ids: ['tc-cancel'] } }) })
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { interrupted: true } }) })
    await tick()
    assert.equal(gemPhases.at(-1), 'listening')
    // New reply arrives BEFORE the cancelled bridge Promise settles -> MUST play audio + caption!
    sockets[0].onmessage?.({ data: JSON.stringify({ serverContent: { modelTurn: { parts: [{ text: 'New reply after cancel', inlineData: { data: pcmChunk } }] } } }) })
    await tick()
    assert.equal(startedSources, 1, 'audio must play immediately after toolCallCancellation even while cancelled bridge Promise is pending')
    assert.equal(gemCaptions.at(-1)?.text, 'New reply after cancel')
    // When the stale cancelled bridge Promise finally resolves, it must NOT send a stale toolResponse.
    const sentBeforeStaleResolve = sockets[0].sent.length
    resolveCancelledTool({ ok: true })
    await tick()
    await tick()
    assert.equal(sockets[0].sent.length, sentBeforeStaleResolve, 'cancelled bridge Promise must not send stale toolResponse')
    gem.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.AudioContext = prevAudioCtx
    globalThis.WebSocket = prevWs
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})

test('Cascade syncRunning(false) clears replySilenced when a retired silenced attempt received cover chunks before aborting without settlement', async () => {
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
    let running = true
    const session = createCascadeLiveSession({
      sessionId: 'b-cov',
      actions: {
        send: async () => {},
        synthesizeSpeech: async ({ text }) => { spoken.push(text); return clip() },
        watchStream: (_sid, fn) => { streamListeners.add(fn); return () => streamListeners.delete(fn) },
      },
      getPrefs: () => ({ deepseekServices: { tts: 'deepseek', voice: 'stella' } }),
      getRunning: () => running,
    })
    const emit = (ev, data) => { for (const fn of streamListeners) fn(ev, data) }
    await session.start()
    session.syncRunning(true)

    // Attempt starts with zero text -> user interrupts (Stop speaking) -> late retired chunk
    // arrives with cover text -> stream aborts cleanly without a settled bot message.
    emit('stream', { sessionId: 'b-cov', attemptId: 'att-int-cov', phase: 'start', turn: 1 })
    session.interrupt()
    emit('stream', { sessionId: 'b-cov', attemptId: 'att-int-cov', text: 'Interrupted draft text that never settled.' })
    emit('stream', { sessionId: 'b-cov', attemptId: 'att-int-cov', phase: 'end', turn: 1 })
    running = false
    session.syncRunning(false)
    await tick()

    // Because silencedCoverText / retired cover was populated, syncRunning(false) released
    // replySilenced: a fresh non-streamed reply speaks cleanly, while a late settled copy of
    // att-int-cov itself would still be caught by retiredAttempts.
    emit('message', { sessionId: 'b-cov', item: { kind: 'bot', seq: 50, text: 'Fresh non-streamed follow-up.' } })
    await tick()
    assert.deepEqual(spoken, ['Fresh non-streamed follow-up.'])

    session.stop()
  } finally {
    globalThis.window = prevWin
    if (prevNavDesc) Object.defineProperty(globalThis, 'navigator', prevNavDesc)
    globalThis.requestAnimationFrame = prevRaf
    globalThis.cancelAnimationFrame = prevCaf
    if (prevDsBotApp !== undefined) globalThis.dsBotApp = prevDsBotApp
  }
})
