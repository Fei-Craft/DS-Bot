import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

// voice.js imports react; the client tests bundle it and stub react, as the
// other client tests do.
const bundle = await build({
  stdin: { contents: "export { watchReply, transcribeUtterance, useMicLevel } from './src/client/voice.js'", resolveDir: dirname(dirname(fileURLToPath(import.meta.url))) },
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
// The bundle's sandbox gets the browser APIs the client code uses: the VM
// context carries only the globals put on it.
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports,
  AbortController, AbortSignal, btoa, atob,
  require: name => platform[name] ?? {},
})
const { watchReply, transcribeUtterance } = module.exports

// transcribeUtterance is the utterance lifecycle the pane runs per recording:
// isCurrent() stands in for its turn guard (pause/close/session-switch bump it)
// and ctl for the shared slot pause/close/unmount abort.
const wave = new Uint8Array([1, 2, 3])
const catalog = { maxAudioBytes: 1000, maxDurationSeconds: 30, selection: { providerId: 'p', language: 'auto' } }
const utterance = ({ isCurrent = () => true, transcribe, finish, ...calls }) => transcribeUtterance({
  speech: { transcribe }, catalog,
  capture: { finish: finish ?? (async () => wave) },
  isCurrent,
  ctl: calls.ctl ?? { current: null },
  submit: calls.submit ?? (() => {}),
  resume: calls.resume ?? (() => {}),
  fail: calls.fail ?? (() => {}),
})

test('a finished recording is transcribed once and submitted', async () => {
  const events = []
  const speech = { transcribe: async (request, signal) => { events.push(['transcribe', signal.aborted]); return { ok: true, value: { text: 'hello' } } } }
  await utterance({ transcribe: speech.transcribe, submit: text => events.push(['submit', text]), resume: () => events.push(['resume']), fail: () => events.push(['fail']) })
  assert.deepEqual(events, [['transcribe', false], ['submit', 'hello']])
})

test('a recording with nothing in it goes back to listening without a request', async () => {
  const events = []
  await utterance({ finish: async () => null, transcribe: async () => { events.push(['transcribe']); return { ok: true, value: { text: 'x' } } }, resume: () => events.push(['resume']) })
  assert.deepEqual(events, [['resume']])
})

test('a transcript landing after pause or unmount does not submit', async () => {
  // The pane's turn guard flips while the paid request is out: the answer is
  // dropped, nothing is submitted and the pane does not resume recording.
  let current = true
  const events = []
  await utterance({ isCurrent: () => current, transcribe: async () => { current = false; return { ok: true, value: { text: 'late' } } }, submit: text => events.push(['submit', text]), resume: () => events.push(['resume']) })
  assert.deepEqual(events, [])
})

test('the pending transcription is aborted and its result dropped', async () => {
  // What pause/close does to the shared slot: the request's signal aborts and
  // the late answer never submits.
  const ctl = { current: null }
  const events = []
  const pending = utterance({
    ctl, events,
    transcribe: (request, signal) => new Promise(resolve => signal.addEventListener('abort', () => {
      events.push(['aborted', signal.aborted])
      resolve({ ok: true, value: { text: 'late' } })
    })),
    submit: text => events.push(['submit', text]),
  })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.notEqual(ctl.current, null)
  ctl.current.abort()
  await pending
  assert.deepEqual(events, [['aborted', true]])
  assert.equal(ctl.current, null)
})

test('a session switch during recording drops the transcript without resuming', async () => {
  let current = true
  const events = []
  const pending = utterance({ isCurrent: () => current, finish: async () => { current = false; return wave }, transcribe: async () => { events.push(['transcribe']); return { ok: true, value: { text: 'x' } } }, resume: () => events.push(['resume']) })
  await pending
  assert.deepEqual(events, [])
})

test('a transcription failure while current is a note, not a submission', async () => {
  const events = []
  await utterance({ transcribe: async () => ({ ok: false, error: { message: 'down' } }), submit: text => events.push(['submit', text]), fail: error => events.push(['fail', error.kind]) })
  assert.deepEqual(events, [['fail', 'service']])
})

test('a reply published synchronously during subscribe is spoken once', () => {
  const consumed = []
  // DSH's target publishes on subscribe, before watch() returns the disposer.
  const watch = (listener) => { listener(); return () => {} }
  const off = watchReply(() => 'the answer', watch, text => consumed.push(text))
  assert.deepEqual(consumed, ['the answer'])
  off()
})

test('watchReply waits for the reply, speaks it once, then stops', () => {
  const consumed = []
  const calls = []
  let text
  const listeners = new Set()
  const off = watchReply(
    () => text,
    (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    (value) => { calls.push('consume'); consumed.push(value) })
  assert.deepEqual(consumed, [])
  text = 'first'
  for (const listener of listeners) listener()
  assert.deepEqual(consumed, ['first'])
  assert.equal(listeners.size, 0)
  // A later publish must not speak the same reply again.
  text = 'again'
  assert.deepEqual(consumed, ['first'])
  assert.equal(calls.length, 1)
  off()
})

function mountMicLevel({ osReduced = false, effects = 'full', getUserMedia } = {}) {
  let reduced = osReduced
  const mediaListeners = new Set()
  const observers = new Set()
  const rafQueue = []
  let rafId = 0
  let cancelled = []
  let getUserMediaCalls = 0
  let trackStopped = 0
  let audioCreated = 0
  let audioClosed = 0
  const levelWrites = []
  const mql = {
    get matches() { return reduced },
    addEventListener(type, fn) { if (type === 'change') mediaListeners.add(fn) },
    removeEventListener(type, fn) { if (type === 'change') mediaListeners.delete(fn) },
  }
  const document = { body: { dataset: { btEffects: effects } }, documentElement: { dataset: {} } }
  const window = { matchMedia: query => (query === '(prefers-reduced-motion: reduce)' ? mql : { matches: false }) }
  let cleanup = null
  const localModule = { exports: {} }
  const localPlatform = {
    ...platform,
    react: {
      ...platform.react,
      useEffect: (fn) => { cleanup = fn() },
    },
  }
  const makeStream = () => ({ getTracks: () => [{ stop: () => { trackStopped += 1 } }] })
  runInNewContext(bundle.outputFiles[0].text, {
    module: localModule,
    exports: localModule.exports,
    AbortController, AbortSignal, btoa, atob,
    window,
    document,
    MutationObserver: class {
      constructor(cb) { this.cb = cb; this.targets = new Set() }
      observe(target) { this.targets.add(target); observers.add(this) }
      disconnect() { this.targets.clear(); observers.delete(this) }
    },
    navigator: {
      mediaDevices: {
        getUserMedia: () => {
          getUserMediaCalls += 1
          return getUserMedia ? getUserMedia(getUserMediaCalls, makeStream) : Promise.resolve(makeStream())
        },
      },
    },
    AudioContext: class {
      constructor() { audioCreated += 1 }
      createAnalyser() {
        return {
          fftSize: 0,
          frequencyBinCount: 4,
          getByteTimeDomainData(buf) { buf.fill(200) },
        }
      }
      createMediaStreamSource() { return { connect() {} } }
      close() { audioClosed += 1; return Promise.resolve() }
    },
    requestAnimationFrame: (cb) => { rafId += 1; rafQueue.push({ id: rafId, cb }); return rafId },
    cancelAnimationFrame: (id) => { if (id) cancelled.push(id) },
    require: name => localPlatform[name] ?? {},
  })
  const targetRef = { current: { style: { setProperty: (prop, val) => { if (prop === '--bt-level') levelWrites.push(val) } } } }
  localModule.exports.useMicLevel(true, targetRef)
  return {
    get stats() { return { getUserMediaCalls, trackStopped, audioCreated, audioClosed, rafCount: rafQueue.length, cancelled, levelWrites } },
    setOsReduced(next) {
      reduced = next
      for (const fn of [...mediaListeners]) fn({ matches: next })
    },
    setEffects(next) {
      document.body.dataset.btEffects = next
      for (const obs of [...observers]) {
        if (obs.targets.has(document.body)) obs.cb([{ type: 'attributes', attributeName: 'data-bt-effects', target: document.body }])
      }
    },
    stepFrame() { const item = rafQueue.shift(); item?.cb() },
    unmount() { cleanup?.() },
  }
}

test('useMicLevel skips getUserMedia and requestAnimationFrame when OS prefers-reduced-motion is active', async () => {
  const m = mountMicLevel({ osReduced: true })
  await Promise.resolve()
  assert.equal(m.stats.getUserMediaCalls, 0)
  assert.equal(m.stats.rafCount, 0)
  assert.deepEqual(m.stats.levelWrites, ['0'])
  m.unmount()
})

test('useMicLevel skips getUserMedia and requestAnimationFrame when data-bt-effects=off is active', async () => {
  const m = mountMicLevel({ effects: 'off' })
  await Promise.resolve()
  assert.equal(m.stats.getUserMediaCalls, 0)
  assert.equal(m.stats.rafCount, 0)
  assert.deepEqual(m.stats.levelWrites, ['0'])
  m.unmount()
})

test('useMicLevel reacts to runtime prefers-reduced-motion media query changes', async () => {
  const m = mountMicLevel({ osReduced: false })
  await Promise.resolve()
  assert.equal(m.stats.getUserMediaCalls, 1)
  assert.equal(m.stats.rafCount, 1)
  assert.notEqual(m.stats.levelWrites.at(-1), '0')

  // Toggling OS reduced motion ON stops rAF, releases mic/audio, and resets --bt-level to 0.
  m.setOsReduced(true)
  assert.equal(m.stats.trackStopped, 1)
  assert.equal(m.stats.audioClosed, 1)
  assert.equal(m.stats.cancelled.length, 1)
  assert.equal(m.stats.levelWrites.at(-1), '0')

  // Toggling OS reduced motion OFF resumes the meter.
  m.setOsReduced(false)
  await Promise.resolve()
  assert.equal(m.stats.getUserMediaCalls, 2)
  assert.notEqual(m.stats.levelWrites.at(-1), '0')
  m.unmount()
})

test('useMicLevel reacts to runtime data-bt-effects off/full transitions without remounting', async () => {
  const m = mountMicLevel({ osReduced: false, effects: 'off' })
  await Promise.resolve()
  assert.equal(m.stats.getUserMediaCalls, 0)
  assert.deepEqual(m.stats.levelWrites, ['0'])

  // Switching data-bt-effects from off to full resumes the meter without remounting.
  m.setEffects('full')
  await Promise.resolve()
  assert.equal(m.stats.getUserMediaCalls, 1)
  assert.equal(m.stats.rafCount, 1)
  assert.notEqual(m.stats.levelWrites.at(-1), '0')

  // Switching back to off immediately stops the meter and resets --bt-level to 0.
  m.setEffects('off')
  assert.equal(m.stats.trackStopped, 1)
  assert.equal(m.stats.audioClosed, 1)
  assert.equal(m.stats.levelWrites.at(-1), '0')
  m.unmount()
})

test('useMicLevel guards concurrent getUserMedia toggles against stream/AudioContext leaks and stale rejections', async () => {
  const pending = []
  const m = mountMicLevel({
    osReduced: false,
    effects: 'full',
    getUserMedia: (_call, makeStream) => new Promise((resolve, reject) => {
      pending.push({ resolve: () => resolve(makeStream()), reject })
    }),
  })
  assert.equal(m.stats.getUserMediaCalls, 1)

  // Toggle reduced motion ON then OFF while request #1 is still pending, spawning request #2.
  m.setOsReduced(true)
  m.setOsReduced(false)
  assert.equal(m.stats.getUserMediaCalls, 2)

  // Stale request #1 resolves late: its track must be stopped immediately without creating an AudioContext or overwriting #2.
  pending[0].resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(m.stats.trackStopped, 1)
  assert.equal(m.stats.audioCreated, 0)
  assert.equal(m.stats.rafCount, 0)

  // Active request #2 resolves: adopts stream and starts rAF normally.
  pending[1].resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(m.stats.audioCreated, 1)
  assert.equal(m.stats.rafCount, 1)
  assert.notEqual(m.stats.levelWrites.at(-1), '0')

  // Switching data-bt-effects from full to reduced (still !reducedMotion()) does not reset --bt-level or respawn getUserMedia.
  const writesBefore = m.stats.levelWrites.length
  m.setEffects('reduced')
  assert.equal(m.stats.getUserMediaCalls, 2)
  assert.equal(m.stats.levelWrites.length, writesBefore)

  m.unmount()
  assert.equal(m.stats.trackStopped, 2)
  assert.equal(m.stats.audioClosed, 1)
})

test('useMicLevel ignores stale getUserMedia rejection after a newer request starts', async () => {
  const pending = []
  const m = mountMicLevel({
    osReduced: false,
    effects: 'full',
    getUserMedia: (_call, makeStream) => new Promise((resolve, reject) => {
      pending.push({ resolve: () => resolve(makeStream()), reject })
    }),
  })
  m.setOsReduced(true)
  m.setOsReduced(false)
  assert.equal(m.stats.getUserMediaCalls, 2)

  // Stale request #1 rejects: must not clear `running` or disrupt request #2.
  pending[0].reject(new Error('denied'))
  await Promise.resolve()
  await Promise.resolve()

  // Active request #2 resolves and runs normally.
  pending[1].resolve()
  await Promise.resolve()
  await Promise.resolve()
  assert.equal(m.stats.audioCreated, 1)
  assert.equal(m.stats.rafCount, 1)
  assert.notEqual(m.stats.levelWrites.at(-1), '0')
  m.unmount()
})
