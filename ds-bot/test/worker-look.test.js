import assert from 'node:assert/strict'
import { test } from 'node:test'
import { WORKER_COLORS, pickWorkerColor, workerColor, workerLook } from '../src/host/worker-look.js'

test('Workers taken on one after another never share a color with those just before', () => {
  for (const random of [() => 0, () => 0.999, Math.random]) {
    const worn = []
    for (let index = 0; index < 30; index += 1) worn.unshift(pickWorkerColor(worn, random))
    for (let index = 0; index + WORKER_COLORS.length <= worn.length; index += 1) {
      assert.equal(new Set(worn.slice(index, index + WORKER_COLORS.length)).size, WORKER_COLORS.length)
    }
  }
})

test('a Worker wears its Bot\'s character in a color that is not the Bot\'s', () => {
  const bot = { id: 'b', avatar: { shape: 'whale' }, color: 'deepseek' }
  assert.deepEqual(workerLook({ id: 'w', color: 'green' }, bot), { shape: 'whale', color: 'green' })
  assert.deepEqual(workerLook({ id: 'w', color: 'green' }, { ...bot, color: 'green' }), { shape: 'whale', color: 'brown' })
  assert.ok(workerLook({ id: 'w', botId: 'gone' }).shape, 'a deleted Bot still has a character')
})

test('work saved before colors keeps one color', () => {
  assert.ok(WORKER_COLORS.includes(workerColor({ id: 'ws_old' })))
  assert.equal(workerColor({ id: 'ws_old' }), workerColor({ id: 'ws_old' }))
})
