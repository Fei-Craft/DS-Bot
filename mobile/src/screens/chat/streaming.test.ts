import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createStreamingStore } from './streaming-store.ts'

test('hello clears all attempts before the replay rebuilds them', () => {
  const store = createStreamingStore('s1')
  const emit = (data: Record<string, unknown>) => store.feed('stream', { sessionId: 's1', attemptId: 'a1', ...data })
  emit({ phase: 'start' })
  emit({ text: 'Before' })
  assert.equal(store.getSnapshot(), 'Before')
  store.feed('hello', {})
  assert.equal(store.getSnapshot(), '')
  assert.equal(store.getActive(), false)
  emit({ phase: 'start' })
  emit({ text: 'BeforeGap' })
  emit({ text: 'After' })
  assert.equal(store.getSnapshot(), 'BeforeGapAfter')
  store.feed('hello', {})
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', text: 'New reply' })
  assert.equal(store.getSnapshot(), 'New reply')
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'end' })
  assert.equal(store.getSnapshot(), '')
  store.feed('stream', { sessionId: 'other', text: 'ignored' })
  assert.equal(store.getSnapshot(), '')
})

test('several attempts join as separate reply parts, dropped ones leave', () => {
  const store = createStreamingStore('s1')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: 'one' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a2', text: 'two' })
  assert.equal(store.getSnapshot(), 'one\n\ntwo')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(store.getSnapshot(), 'two')
})

test('the active channel flips only empty-to-non-empty, never per token', () => {
  const store = createStreamingStore('s1')
  let activeFlips = 0
  let textPushes = 0
  store.subscribeActive(() => { activeFlips += 1 })
  store.subscribeText(() => { textPushes += 1 })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  assert.equal(activeFlips, 0)
  assert.equal(store.getActive(), false)
  for (let i = 0; i < 500; i += 1) store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: `t${i}` })
  // 500 tokens: one active flip, and the text channel — which only the streaming
  // bubble subscribes to — carries every push.
  assert.equal(activeFlips, 1)
  assert.equal(textPushes, 500)
  assert.equal(store.getActive(), true)
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(activeFlips, 2)
  assert.equal(store.getActive(), false)
})

test('a remounted row reads the whole accumulated text back (virtualization-safe)', () => {
  const store = createStreamingStore('s1')
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: 'the answer so far' })
  // The row unmounts as the user scrolls up…
  const seen: string[] = []
  const unsubscribe = store.subscribeText(() => seen.push(store.getSnapshot()))
  unsubscribe()
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', text: ' and more' })
  // …and on the way back down a fresh mount reads the full snapshot, nothing lost.
  assert.equal(store.getSnapshot(), 'the answer so far and more')
  assert.deepEqual(seen, [])
})

test('an emptying start/end pair notifies nobody', () => {
  const store = createStreamingStore('s1')
  let activeFlips = 0
  let textPushes = 0
  store.subscribeActive(() => { activeFlips += 1 })
  store.subscribeText(() => { textPushes += 1 })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'start' })
  store.feed('stream', { sessionId: 's1', attemptId: 'a1', phase: 'end' })
  assert.equal(activeFlips, 0)
  assert.equal(textPushes, 0)
})
