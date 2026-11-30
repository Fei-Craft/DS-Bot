import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { captureWindow } from '../src/client/speech.js'

// voice-barge.js imports react and the i18n catalog, so — like the other client
// tests — bundle it and stub the platform modules rather than loading it in the
// test process.
const bundle = await build({
  stdin: { contents: "export { echoMatch, plainText, bargeTrigger } from './src/client/voice-barge.js'", resolveDir: dirname(dirname(fileURLToPath(import.meta.url))) },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
const platform = {
  react: {
    createElement: () => null, Fragment: 'fragment',
    useState: initial => [initial, () => {}], useEffect: () => {}, useMemo: make => make(), useCallback: fn => fn,
    useRef: current => ({ current }), useId: () => 'id', useSyncExternalStore: (sub, get) => get(),
    createContext: initial => ({ value: initial, Provider: () => null }), useContext: ctx => ctx.value,
  },
  'react-dom': { createPortal: node => node },
  '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText: () => null },
}
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  AbortController, AbortSignal, btoa, atob, performance,
  require: name => platform[name] ?? {},
})
const { echoMatch, plainText, bargeTrigger } = module.exports

const reply = '今天天气不错，下午要不要出去走走？'

test('plainText drops punctuation and whitespace on both sides', () => {
  assert.equal(plainText('你好，世界。 早上好！'), '你好世界早上好')
  assert.equal(plainText('(a) [b] “c” …—'), 'abc')
  assert.equal(plainText(undefined), '')
})

test('echoMatch sees the reading coming back through the speaker', () => {
  const reading = plainText(reply)
  // The transcript keeps the preroll's echo, so it is a slice of what was read.
  assert.equal(echoMatch(reading, plainText('今天，天气不错'), 0), true)
  assert.equal(echoMatch(reading, plainText('下午要不要出去走走'), 6), true)
})

test('echoMatch rejects a real interruption', () => {
  const reading = plainText(reply)
  assert.equal(echoMatch(reading, plainText('等一下，我先说'), 3), false)
  assert.equal(echoMatch(reading, plainText('不对不对'), 0), false)
})

test('echoMatch needs the whole short transcript inside the window', () => {
  const reading = plainText(reply)
  // Two characters only count when they sit where the reading had got to.
  assert.equal(echoMatch(reading, plainText('不错'), 4), true)
  assert.equal(echoMatch(reading, plainText('不错'), reading.length + 40), false)
})

test('echoMatch scores coverage instead of a single shared slice', () => {
  const reading = 'abcdefghij'
  // 6 of 8 trigrams land in the window: echo.
  assert.equal(echoMatch(reading, 'abcdefghXX', 0), true)
  // 3 of 8: a noisy transcript, not the reading.
  assert.equal(echoMatch(reading, 'abcXXXXXXX', 0), false)
})

test('echoMatch bounds the window to where the reading had got to', () => {
  // Long enough that the window's forward margin cannot reach the end.
  const reading = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ'
  assert.equal(echoMatch(reading, 'XYZ', 49), true)
  assert.equal(echoMatch(reading, 'XYZ', 0), false)
})

test('bargeTrigger trips on a rise over the reading\'s own peak', () => {
  // The peak learns the reading before the listener is ready.
  let peak = 0
  for (const level of [0.2, 0.3, 0.3]) {
    const gate = bargeTrigger(level, peak, false)
    peak = gate.peak
    assert.equal(gate.hot, false)
  }
  assert.equal(peak, 0.3)
  // The user at 0.42 over the held 0.3 is a rise (0.3*1.15+0.03 = 0.375).
  assert.equal(bargeTrigger(0.42, peak, true).hot, true)
  // The reading at its own level is not.
  assert.equal(bargeTrigger(0.3, peak, true).hot, false)
})

test('bargeTrigger holds the peak while speech is suspected', () => {
  // The frame after a hot frame must still see the same reference: letting the
  // user's voice into the peak would lift the bar and reset the sustained
  // timer on the very next frame — the old always-false ordering's twin bug.
  const first = bargeTrigger(0.5, 0.3, true)
  assert.equal(first.hot, true)
  assert.equal(first.peak, 0.3)
  const second = bargeTrigger(0.5, first.peak, true)
  assert.equal(second.hot, true)
  // Only when the level is back under the line does the peak start to learn.
  const calm = bargeTrigger(0.2, second.peak, true)
  assert.equal(calm.hot, false)
  assert.ok(calm.peak > 0.2 && calm.peak < 0.3)
})

test('bargeTrigger keeps the absolute line for a loud speaker', () => {
  // Whatever the reference is, 0.35+ counts — a loud reading that pushed the
  // peak high cannot put interruption out of the user's reach.
  assert.equal(bargeTrigger(0.4, 0.34, true).hot, true)
  assert.equal(bargeTrigger(0.34, 0.34, true).hot, false)
})

test('captureWindow renders the whole recording when it fits', () => {
  assert.deepEqual(captureWindow(30, 30, 0), { from: 0, length: 480000 })
})

test('captureWindow keeps the preroll offset and the remaining seconds', () => {
  assert.deepEqual(captureWindow(30, 30, 10), { from: 10, length: 320000 })
})

test('captureWindow clamps an offset past the end to the last 50 ms', () => {
  const { from, length } = captureWindow(30, 30, 100)
  assert.equal(from, 29.95)
  assert.equal(length, 800)
})

test('captureWindow honours maxSeconds after the offset', () => {
  assert.deepEqual(captureWindow(30, 5, 10), { from: 10, length: 80000 })
})

test('captureWindow always renders at least one sample', () => {
  assert.deepEqual(captureWindow(0.02, 30, 0), { from: 0, length: 320 })
})
