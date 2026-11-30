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
