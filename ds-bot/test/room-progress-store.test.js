import assert from 'node:assert/strict'
import { test } from 'node:test'
import { QUIET_AFTER_MS, roomProgressDelay, subscribeRoomProgress, wakeRoomProgress } from '../src/client/room-progress-store.js'

// Let the store's async tick run to completion between timer advances.
const flush = async () => { for (let i = 0; i < 8; i += 1) await Promise.resolve() }

test('the poll slows to 5s after 30 quiet seconds, never below 5s hidden, and backs off on failure', () => {
  assert.equal(roomProgressDelay({ quietMs: 0 }), 1000)
  assert.equal(roomProgressDelay({ quietMs: QUIET_AFTER_MS - 1 }), 1000)
  assert.equal(roomProgressDelay({ quietMs: QUIET_AFTER_MS }), 5000)
  assert.equal(roomProgressDelay({ hidden: true }), 5000)
  assert.equal(roomProgressDelay({ hidden: true, quietMs: 60_000 }), 5000)
  assert.equal(roomProgressDelay({ failures: 1 }), 2000)
  assert.equal(roomProgressDelay({ failures: 5 }), 30_000)
  assert.equal(roomProgressDelay({ failures: 9 }), 30_000)
})

test('one poll serves every subscriber, and the last one leaving stops it', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1_000_000 })
  const calls = []
  const actions = { roomProgress: async () => { calls.push(Date.now()); return [{ callId: 'c1', replies: [], speaking: [], speakingInfo: {} }] } }
  const first = subscribeRoomProgress(actions, 'room-one', () => {})
  await flush()
  assert.equal(calls.length, 1)
  const second = subscribeRoomProgress(actions, 'room-one', () => {})
  await flush()
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(calls.length, 2)
  first()
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(calls.length, 3)
  second()
  t.mock.timers.tick(10_000)
  await flush()
  assert.equal(calls.length, 3)
})

test('30 seconds with no speaking change slow the poll to 5s; a wake makes it 1s again', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 2_000_000 })
  const calls = []
  const actions = { roomProgress: async () => { calls.push(Date.now()); return [{ callId: 'c2', replies: [], speaking: [], speakingInfo: {} }] } }
  const off = subscribeRoomProgress(actions, 'room-two', () => {})
  await flush()
  assert.equal(calls.length, 1)
  for (let i = 0; i < 30; i += 1) {
    t.mock.timers.tick(1000)
    await flush()
  }
  assert.equal(calls.length, 31)
  const before = calls.length
  t.mock.timers.tick(4999)
  await flush()
  assert.equal(calls.length, before)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls.length, before + 1)
  // A new group event polls at once, then the next wait is 1 s again.
  const atWake = calls.length
  wakeRoomProgress('room-two')
  await flush()
  assert.equal(calls.length, atWake + 1)
  t.mock.timers.tick(1000)
  await flush()
  assert.equal(calls.length, atWake + 2)
  off()
})

test('waking a group nobody watches is harmless', () => {
  assert.doesNotThrow(() => wakeRoomProgress('room-nobody'))
})

test('a round whose activity phrase holds still still publishes when its replies grow', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 3_000_000 })
  // A member with no reasoning stream: `speaking` and `speakingInfo` never move, so the
  // rows are the only thing that can tell the cell it has something new to draw.
  const info = { b1: { phrase: 'writing', tool: null } }
  const rows = []
  const actions = { roomProgress: async () => [{ callId: 'c3', replies: rows.map(row => ({ ...row })), speaking: ['b1'], speakingInfo: info }] }
  const seen = []
  const off = subscribeRoomProgress(actions, 'room-replies', (snapshot) => {
    const drawn = snapshot.entries?.[0]?.replies ?? []
    seen.push(drawn.map(row => `${row.roomSeq}:${String(row.text ?? '').length}`).join(','))
  }, { replay: false })
  await flush()
  assert.deepEqual(seen, [''])
  rows.push({ roomSeq: 1, text: 'one' })
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(seen, ['', '1:3'])
  // The same row, still being written: longer text, same sequence.
  rows[0].text = 'one, still writing'
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(seen, ['', '1:3', '1:18'])
  // Nothing changed at all: no publish, the cell keeps the frame it has.
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(seen, ['', '1:3', '1:18'])
  off()
})

test('the last subscriber leaving drops the group entry, so a later visit starts fresh', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 4_000_000 })
  const calls = []
  let round = [{ callId: 'c4', replies: [{ roomSeq: 1, text: 'old' }], speaking: [], speakingInfo: {} }]
  const actions = { roomProgress: async () => { calls.push(Date.now()); return round } }
  const seen = []
  const off = subscribeRoomProgress(actions, 'room-fresh', snapshot => seen.push(snapshot.entries.length), { replay: true })
  await flush()
  assert.deepEqual(seen, [0, 1])
  off()
  t.mock.timers.tick(10_000)
  await flush()
  assert.equal(calls.length, 1)
  round = [{ callId: 'c5', replies: [], speaking: [], speakingInfo: {} }]
  const again = []
  const off2 = subscribeRoomProgress(actions, 'room-fresh', snapshot => again.push(snapshot.entries.map(entry => entry.callId)), { replay: true })
  // The replay is the empty snapshot, not the previous visit's finished round; the fresh
  // poll fills it in.
  assert.deepEqual(again, [[]])
  await flush()
  assert.deepEqual(again, [[], ['c5']])
  off2()
})

test('a reply that only grew files or changes still publishes', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 5_000_000 })
  // A member that posts a file (or a changes card) without writing more text: the row's
  // sequence and text length hold still, so only these counts can tell the cell.
  const row = { roomSeq: 7, text: 'done', files: [], changes: [] }
  const actions = { roomProgress: async () => [{ callId: 'c7', replies: [{ ...row, files: [...row.files], changes: [...row.changes] }], speaking: [], speakingInfo: {} }] }
  const seen = []
  const off = subscribeRoomProgress(actions, 'room-files', (snapshot) => {
    const drawn = snapshot.entries?.[0]?.replies ?? []
    seen.push(drawn.map(item => `${item.files.length}/${item.changes.length}`).join(','))
  }, { replay: false })
  await flush()
  assert.deepEqual(seen, ['0/0'])
  row.files.push('report.pdf')
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(seen, ['0/0', '1/0'])
  row.changes.push({ path: 'a.js' })
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(seen, ['0/0', '1/0', '1/1'])
  // Nothing changed: no publish.
  t.mock.timers.tick(1000)
  await flush()
  assert.deepEqual(seen, ['0/0', '1/0', '1/1'])
  off()
})
