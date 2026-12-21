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
import { buildLiveContextPayload, collectWorkspaceContext } from '../src/client/live/context-collector.js'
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
    ui: { rightPanel: { active: 'preview', activePreview: 'p1', previews: { p1: { path: '/repo/src/app.js', line: 42 } } } },
    browserPages: { b1: { url: 'http://localhost:3000', title: 'Preview App' } },
  })
  assert.equal(ws.label, 'app.js:42')
  const payload = buildLiveContextPayload({ attachWorkspace: true, workspace: ws })
  const header = formatLiveContextHeader(payload)
  assert.match(header, /^\[Live voice · /)
  assert.ok(header.includes('file=/repo/src/app.js:42'))
  assert.ok(header.includes('Preview App'))

  const rawPrompt = `${header}帮我把第 42 行的报错修一下`
  assert.equal(stripHeader(rawPrompt), '帮我把第 42 行的报错修一下')
  assert.equal(stripLiveVoiceHeader(rawPrompt), '帮我把第 42 行的报错修一下')
})

test('liveVoiceRoutes enforces official-origin isolation and mints ephemeral tokens without leaking keys', async () => {
  const makeRt = ({ providers = [], settings = [], creds = {}, env = {} } = {}) => ({
    ctx: {
      llm: { listConfigurableProviders: () => providers },
      get: (name) => {
        if (name === 'credentials') return { get: async k => creds[k] }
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
  assert.equal(JSON.stringify(status).includes('gem-official-secret'), false)
  assert.equal(JSON.stringify(status).includes('sk-proxy-secret'), false)

  // Official keys mint ephemeral tokens cleanly via host fetch.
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

  const gem = await officialRoutes['live-realtime-session'].handler({ body: { provider: 'gemini', sessionId: 'b1' } })
  assert.equal(gem.token, 'auth_tokens/eph-gem-456')
  assert.equal(gem.provider, 'gemini')
  assert.equal(calls[1].init.headers['x-goog-api-key'], 'gm-real-key')
})
