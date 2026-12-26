import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  appendTranscript,
  createDictationController,
  runDictation,
  type DictationPermission,
  type DictationSpeechBridge,
  type DictationState,
} from './dictation.ts'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

const flushMicrotasks = () => new Promise<void>(resolve => setImmediate(resolve))
const wait = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

function createMockSpeech() {
  const readyListeners = new Set<(requestId: string) => void>()
  const starts: {
    requestId: string
    resolve: (value: string | null) => void
    reject: (error: Error) => void
  }[] = []
  let stopCount = 0
  let cancelCount = 0

  const speech: DictationSpeechBridge = {
    isAvailable: async () => true,
    start: (requestId: string) => new Promise<string | null>((resolve, reject) => {
      starts.push({ requestId, resolve, reject })
    }),
    stop: () => {
      stopCount += 1
    },
    cancel: () => {
      cancelCount += 1
    },
    onReady: (listener: (requestId: string) => void) => {
      readyListeners.add(listener)
      return () => {
        readyListeners.delete(listener)
      }
    },
  }

  return {
    speech,
    starts,
    get stopCount() { return stopCount },
    get cancelCount() { return cancelCount },
    get readyListenerCount() { return readyListeners.size },
    emitReady: (requestId: string) => {
      for (const listener of [...readyListeners]) listener(requestId)
    },
  }
}

test('the composer guards all send paths during dictation and always offers cancel while active', () => {
  const composer = read('./composer.tsx')
  assert.match(composer, /const send = \(\) => \{\s*if \(voice\.isActive\(\)\) return/)
  assert.match(composer, /accessibilityLabel=\{t\('Send'\)\} disabled=\{!ready \|\| dictating\} onPress=\{send\}/)
  assert.match(composer, /onSubmitEditing=\{sends \? send : undefined\}/)
  assert.match(composer, /voiceStatus !== null \|\| voiceError !== null \? \(\s*<View style=\{styles\.pickErrorRow\}>[\s\S]*accessibilityLabel=\{voiceError !== null \? t\('Dismiss'\) : t\('Cancel dictation'\)\}[\s\S]*onPress=\{voice\.cancel\}/)
})

test('leaving the chat or unmounting aborts recognition without changing draft text', () => {
  const hook = read('./use-dictation.ts')
  assert.match(hook, /useFocusEffect\(useCallback\(\(\) => cancel, \[cancel\]\)\)/)
  assert.match(hook, /useEffect\(\(\) => \{[\s\S]*controller\.cancel\(\)/)
  assert.match(hook, /DeviceEventEmitter\.addListener\('DsBotSpeechReady', listener\)/)
})

test('Android speech module guards teardown, idempotent stop, ready events, and watchdogs', () => {
  const kotlin = read('../../../plugins/android-native/DsBotSpeechModule.kt')
  assert.match(kotlin, /private var stopping = false/)
  assert.match(kotlin, /fun stop\(\) \{\s*if \(session !== this \|\| stopping\) return\s*stopping = true\s*scheduleTimeout\(FINISHING_TIMEOUT_MS\)\s*runCatching \{ recognizer\.stopListening\(\) \}\.onFailure \{ fail\("failed"\) \}/)
  assert.match(kotlin, /runCatching \{ recognizer\.cancel\(\) \}/)
  assert.match(kotlin, /runCatching \{ recognizer\.destroy\(\) \}/)
  assert.match(kotlin, /next\.scheduleTimeout\(STARTING_TIMEOUT_MS\)/)
  assert.match(kotlin, /override fun onReadyForSpeech\(params: Bundle\?\) \{\s*if \(session === this && !stopping\) \{\s*clearTimeout\(\)\s*if \(context\.hasActiveReactInstance\(\)\) \{\s*context\.emitDeviceEvent\(READY_EVENT, requestId\)/)
})

test('cancelling during starting or finishing resets state, clears timers, and ignores late results', async () => {
  for (const cancelPhase of ['starting', 'finishing'] as const) {
    const mock = createMockSpeech()
    const states: DictationState[] = []
    const transcripts: string[] = []
    const controller = createDictationController({
      enabled: true,
      speech: mock.speech,
      requestPermission: async (): Promise<DictationPermission> => 'granted',
      onTranscript: text => transcripts.push(text),
      onStateChange: next => states.push(next),
      startingTimeoutMs: 50,
      finishingTimeoutMs: 50,
    })

    const run = controller.toggle()
    await flushMicrotasks()
    assert.equal(controller.state, 'starting')
    assert.equal(controller.isActive(), true)
    assert.equal(mock.starts.length, 1)

    if (cancelPhase === 'finishing') {
      mock.emitReady(mock.starts[0].requestId)
      assert.equal(controller.state, 'listening')
      await controller.toggle()
      assert.equal(controller.state, 'finishing')
      assert.equal(mock.stopCount, 1)
    }

    controller.cancel()
    assert.equal(controller.state, 'idle')
    assert.equal(controller.isActive(), false)
    assert.equal(mock.cancelCount, 1)
    assert.equal(mock.readyListenerCount, 0)

    // Late ready events, transcripts, and elapsed watchdog windows must not alter state or draft.
    mock.emitReady(mock.starts[0].requestId)
    mock.starts[0].resolve('stale spoken text')
    await run
    await wait(70)
    assert.equal(controller.state, 'idle')
    assert.deepEqual(transcripts, [])
    assert.equal(states.at(-1), 'idle')
  }
})

test('starting watchdog times out stalled recognition and unlocks the composer', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createDictationController({
    enabled: true,
    speech: mock.speech,
    requestPermission: async () => 'granted',
    onTranscript: text => transcripts.push(text),
    onStateChange: () => {},
    startingTimeoutMs: 30,
    finishingTimeoutMs: 30,
  })

  const run = controller.toggle()
  await flushMicrotasks()
  assert.equal(controller.state, 'starting')
  assert.equal(controller.isActive(), true)

  await wait(50)
  assert.equal(controller.state, 'failed')
  assert.equal(controller.isActive(), false)
  assert.equal(mock.cancelCount, 1)
  assert.equal(mock.readyListenerCount, 0)

  // Late resolution after timeout cannot inject text or overwrite failure state.
  mock.starts[0].resolve('late transcript')
  await run
  assert.equal(controller.state, 'failed')
  assert.deepEqual(transcripts, [])
})

test('reaching listening clears the starting watchdog, and finishing watchdog bounds post-stop stalls', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createDictationController({
    enabled: true,
    speech: mock.speech,
    requestPermission: async () => 'granted',
    onTranscript: text => transcripts.push(text),
    onStateChange: () => {},
    startingTimeoutMs: 30,
    finishingTimeoutMs: 35,
  })

  const run = controller.toggle()
  await flushMicrotasks()
  assert.equal(controller.state, 'starting')
  mock.emitReady(mock.starts[0].requestId)
  assert.equal(controller.state, 'listening')

  // Staying in listening past startingTimeoutMs must NOT time out.
  await wait(55)
  assert.equal(controller.state, 'listening')
  assert.equal(controller.isActive(), true)
  assert.equal(mock.cancelCount, 0)

  // Stopping enters finishing and arms the finishing watchdog.
  await controller.toggle()
  assert.equal(controller.state, 'finishing')
  assert.equal(mock.stopCount, 1)

  await wait(55)
  assert.equal(controller.state, 'failed')
  assert.equal(controller.isActive(), false)
  assert.equal(mock.cancelCount, 1)

  mock.starts[0].resolve('too late')
  await run
  assert.equal(controller.state, 'failed')
  assert.deepEqual(transcripts, [])
})

test('rapid double-tap during listening calls speech.stop() at most once and keeps the transcript', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createDictationController({
    enabled: true,
    speech: mock.speech,
    requestPermission: async () => 'granted',
    onTranscript: text => transcripts.push(text),
    onStateChange: () => {},
    startingTimeoutMs: 100,
    finishingTimeoutMs: 100,
  })

  const run = controller.toggle()
  await flushMicrotasks()
  mock.emitReady(mock.starts[0].requestId)
  assert.equal(controller.state, 'listening')

  // Fire two stop toggles back-to-back synchronously before any re-render.
  const firstStop = controller.toggle()
  const secondStop = controller.toggle()
  await Promise.all([firstStop, secondStop])

  assert.equal(mock.stopCount, 1)
  assert.equal(mock.cancelCount, 0)
  assert.equal(controller.state, 'finishing')
  assert.equal(controller.isActive(), true)

  mock.starts[0].resolve('  hello world  ')
  await run
  assert.equal(controller.state, 'idle')
  assert.equal(controller.isActive(), false)
  assert.deepEqual(transcripts, ['hello world'])
})

test('a new session started right after cancel is unaffected by stale events from the previous session', async () => {
  const mock = createMockSpeech()
  const transcripts: string[] = []
  const controller = createDictationController({
    enabled: true,
    speech: mock.speech,
    requestPermission: async () => 'granted',
    onTranscript: text => transcripts.push(text),
    onStateChange: () => {},
    startingTimeoutMs: 200,
    finishingTimeoutMs: 200,
  })

  const firstRun = controller.toggle()
  await flushMicrotasks()
  const firstStart = mock.starts[0]
  controller.cancel()

  const secondRun = controller.toggle()
  await flushMicrotasks()
  const secondStart = mock.starts[1]
  assert.notEqual(secondStart.requestId, firstStart.requestId)
  assert.equal(controller.state, 'starting')

  // Stale ready + resolution from session 1 must not affect session 2.
  mock.emitReady(firstStart.requestId)
  assert.equal(controller.state, 'starting')
  firstStart.resolve('from first session')
  await firstRun
  assert.equal(controller.state, 'starting')
  assert.equal(controller.isActive(), true)

  mock.emitReady(secondStart.requestId)
  assert.equal(controller.state, 'listening')
  secondStart.resolve('from second session')
  await secondRun
  assert.equal(controller.state, 'idle')
  assert.deepEqual(transcripts, ['from second session'])
})

test('dictation appends to the current draft without trimming any typed text', () => {
  assert.equal(appendTranscript('  Draft edited while listening', '  hello world  '), '  Draft edited while listening hello world')
  assert.equal(appendTranscript('Draft\n', 'hello'), 'Draft\nhello')
  assert.equal(appendTranscript('', 'hello'), 'hello')
  assert.equal(appendTranscript('  Draft ', '  '), '  Draft ')
})

const input = () => ({
  isAvailable: async () => true,
  requestPermission: async () => 'granted' as const,
  transcribe: async () => '  spoken text  ',
  signal: new AbortController().signal,
})

test('only a final non-empty speech result yields text to add to the draft', async () => {
  const options = input()
  assert.deepEqual(await runDictation(options), { kind: 'transcript', text: 'spoken text' })
  assert.deepEqual(await runDictation({ ...options, transcribe: async () => '  ' }), { kind: 'no-speech' })
  assert.deepEqual(await runDictation({ ...options, transcribe: async () => null }), { kind: 'cancelled' })
})

test('unavailable recognition does not request a microphone permission', async () => {
  assert.deepEqual(await runDictation({
    ...input(),
    isAvailable: async () => false,
    requestPermission: async () => assert.fail('unexpected permission request'),
  }), { kind: 'unavailable' })
})

test('Android denial and permanently blocked access give distinct errors without recording', async () => {
  for (const [permission, kind] of [
    ['denied', 'permission-denied'],
    ['never_ask_again', 'permission-blocked'],
  ] as const) {
    assert.deepEqual(await runDictation({
      ...input(),
      requestPermission: async () => permission,
      transcribe: async () => assert.fail('unexpected recognition start'),
    }), { kind })
  }
})

test('native recognition failures do not yield text', async () => {
  for (const code of ['permission-denied', 'no-speech', 'unavailable', 'failed']) {
    assert.deepEqual(await runDictation({
      ...input(),
      transcribe: async () => { throw Object.assign(new Error('speech error'), { code }) },
    }), { kind: code })
  }
})

test('cancelling while permission is pending prevents recognition', async () => {
  const request = new AbortController()
  assert.deepEqual(await runDictation({
    ...input(),
    signal: request.signal,
    requestPermission: async () => {
      request.abort()
      return 'granted'
    },
    transcribe: async () => assert.fail('unexpected recognition start after cancellation'),
  }), { kind: 'cancelled' })
})

test('a final transcript arriving after cancellation cannot be added to the draft', async () => {
  const request = new AbortController()
  assert.deepEqual(await runDictation({
    ...input(),
    signal: request.signal,
    transcribe: async () => {
      request.abort()
      return 'stale transcript'
    },
  }), { kind: 'cancelled' })
})
