import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { test } from 'node:test'
import {
  createSessionControlsStore,
  sessionControlsEqual,
  stabilizeSessionControls,
} from '../ui/src/session-controls-store.js'

const UI_DIR = resolve(import.meta.dirname, '..', 'ui', 'src')

test('sessionControlsEqual compares nested objects, arrays, Dates, and own properties safely', () => {
  assert.equal(sessionControlsEqual(null, null), true)
  assert.equal(sessionControlsEqual({ a: 1 }, { a: 1 }), true)
  assert.equal(sessionControlsEqual({ a: 1, b: [1, { c: 'x' }] }, { a: 1, b: [1, { c: 'x' }] }), true)
  assert.equal(sessionControlsEqual({ a: 1, b: [1, 2] }, { a: 1, b: [1, 3] }), false)
  assert.equal(sessionControlsEqual(new Date(1000), new Date(1000)), true)
  assert.equal(sessionControlsEqual(new Date(1000), new Date(2000)), false)
  assert.equal(sessionControlsEqual({ hasOwnProperty: 1 }, { hasOwnProperty: 1 }), true)
  assert.equal(sessionControlsEqual({ hasOwnProperty: 1 }, { other: 1 }), false)
})

test('stabilizeSessionControls preserves referential identity of unchanged top-level slices', () => {
  const todos = [{ id: '1', text: 'ship', done: false }]
  const goal = { title: 'fix', phase: 'active' }
  const prev = { todos, goal, mode: 'auto' }
  const next = {
    todos: [{ id: '1', text: 'ship', done: false }],
    goal: { title: 'fix', phase: 'active' },
    mode: 'plan',
  }
  const stabilized = stabilizeSessionControls(prev, next)
  assert.equal(stabilized.todos, todos)
  assert.equal(stabilized.goal, goal)
  assert.equal(stabilized.mode, 'plan')
})

test('createSessionControlsStore rejects stale out-of-order fetches and post-reset responses', () => {
  const store = createSessionControlsStore()
  let notifications = 0
  const unsub = store.subscribe(() => { notifications += 1 })

  assert.equal(store.reset('sess-a'), true)
  assert.equal(notifications, 1)

  const seq1 = store.nextFetchSeq()
  const seq2 = store.nextFetchSeq()

  // Newer response arrives first.
  assert.equal(store.commitFetch(seq2, 'sess-a', { mode: 'new', todos: [] }), true)
  assert.equal(notifications, 2)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-a', value: { mode: 'new', todos: [] } })

  // Slower older response arrives later and must NOT overwrite newer snapshot.
  assert.equal(store.commitFetch(seq1, 'sess-a', { mode: 'old', todos: [] }), false)
  assert.equal(notifications, 2)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-a', value: { mode: 'new', todos: [] } })

  // Equal payload does not emit another notification.
  const seq3 = store.nextFetchSeq()
  assert.equal(store.commitFetch(seq3, 'sess-a', { mode: 'new', todos: [] }), false)
  assert.equal(notifications, 2)

  // Session switch bumps fetchSeq and clears snapshot; in-flight response for old session is dropped.
  const seq4 = store.nextFetchSeq()
  assert.equal(store.reset('sess-b'), true)
  assert.equal(store.commitFetch(seq4, 'sess-a', { mode: 'stale', todos: [] }), false)
  assert.equal(store.commitFetch(seq4, 'sess-b', { mode: 'stale', todos: [] }), false)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-b', value: null })

  unsub()
})

test('createSessionControlsStore.update bumps fetchSeq so earlier in-flight polls cannot clobber user edits and drops stale sessionIds', () => {
  const store = createSessionControlsStore('sess-a')
  let notifications = 0
  const unsub = store.subscribe(() => { notifications += 1 })

  // Start a poll while on sess-a, then user mutates mode before the poll returns.
  const pollSeq = store.nextFetchSeq()
  assert.equal(store.update('sess-a', { mode: 'plan', todos: [] }), true)
  assert.equal(notifications, 1)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-a', value: { mode: 'plan', todos: [] } })

  // Earlier in-flight poll resolves with old mode and MUST be discarded.
  assert.equal(store.commitFetch(pollSeq, 'sess-a', { mode: 'auto', todos: [] }), false)
  assert.equal(notifications, 1)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-a', value: { mode: 'plan', todos: [] } })

  // Even a same-value user update bumps fetchSeq so a stale poll carrying a different value is rejected.
  const pollSeq2 = store.nextFetchSeq()
  assert.equal(store.update('sess-a', { mode: 'plan', todos: [] }), false)
  assert.equal(store.commitFetch(pollSeq2, 'sess-a', { mode: 'auto', todos: [] }), false)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-a', value: { mode: 'plan', todos: [] } })

  // Switch to sess-b: a late update() targeting sess-a must be rejected without clobbering sess-b or its fetchSeq.
  assert.equal(store.reset('sess-b'), true)
  const seqB = store.nextFetchSeq()
  assert.equal(store.update('sess-a', { mode: 'stale', todos: [] }), false)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-b', value: null })
  assert.equal(store.commitFetch(seqB, 'sess-b', { mode: 'fresh-b', todos: [] }), true)
  assert.deepEqual(store.getSnapshot(), { sessionId: 'sess-b', value: { mode: 'fresh-b', todos: [] } })

  unsub()
})

test('App and ComposerArea avoid render-phase reset, use throttleTimer, and match real live/revision contracts', () => {
  const appSrc = readFileSync(resolve(UI_DIR, 'app.js'), 'utf8')
  const composerSrc = readFileSync(resolve(UI_DIR, 'composer-area.js'), 'utf8')

  // No render-phase store reset with { notify: false }.
  assert.equal(appSrc.includes('notify: false'), false, 'App must not mutate sessionControlsStore during render')
  // Real host live/revision events carry {} / { revision } without sessionId.
  assert.doesNotMatch(appSrc, /event === 'live' \|\| event === 'revision'[\s\S]{0,120}data\?\.sessionId/)
  assert.doesNotMatch(composerSrc, /event === 'live' \|\| event === 'revision'[\s\S]{0,120}data\?\.sessionId/)
  // Monotonic fetch sequences and throttle naming.
  assert.match(appSrc, /sessionControlsStore\.nextFetchSeq\(\)/)
  assert.match(appSrc, /sessionControlsStore\.commitFetch\(seq,\s*targetId,\s*value\)/)
  assert.match(appSrc, /throttleTimer/)
  assert.match(composerSrc, /classicFetchSeqRef/)
  assert.match(composerSrc, /localFetchSeqRef/)
  assert.match(composerSrc, /throttleTimer/)
})
