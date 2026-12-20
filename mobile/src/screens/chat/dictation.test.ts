import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { appendTranscript, runDictation } from './dictation.ts'

const read = (name: string) => readFileSync(new URL(name, import.meta.url), 'utf8')

test('the composer guards all send paths during dictation, including keyboard submit', () => {
  const composer = read('./composer.tsx')
  assert.match(composer, /const send = \(\) => \{\s*if \(voice\.isActive\(\)\) return/)
  assert.match(composer, /accessibilityLabel=\{t\('Send'\)\} disabled=\{!ready \|\| dictating\} onPress=\{send\}/)
  assert.match(composer, /onSubmitEditing=\{sends \? send : undefined\}/)
})

test('leaving the chat aborts recognition without changing draft text', () => {
  const hook = read('./use-dictation.ts')
  assert.match(hook, /useFocusEffect\(useCallback\(\(\) => cancel, \[cancel\]\)\)/)
  assert.match(hook, /active\.current\.abort\(\)\s*speech\?\.cancel\(\)/)
})

test('Listening requires a native ready event for the active dictation request', () => {
  const hook = read('./use-dictation.ts')
  assert.match(hook, /setState\('starting'\)[\s\S]*addListener\('DsBotSpeechReady'[\s\S]*id !== requestId \|\| active\.current !== request[\s\S]*\? 'listening' : current[\s\S]*speech\.start\(requestId\)/)
  assert.match(read('../../../plugins/android-native/DsBotSpeechModule.kt'),
    /override fun onReadyForSpeech\(params: Bundle\?\) \{\s*if \(session === this && context\.hasActiveReactInstance\(\)\) \{\s*context\.emitDeviceEvent\(READY_EVENT, requestId\)/)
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
