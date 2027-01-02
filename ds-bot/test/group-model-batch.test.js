import assert from 'node:assert/strict'
import { test } from 'node:test'
import { SKIP_CANCELLED, SKIP_CONFLICT, SKIP_LOCAL_AGENT, SKIP_UNAVAILABLE } from '../src/client/bot-model-batch.js'
import { planGroupModelChange, runGroupModelChange } from '../src/client/group-model-batch.js'

// #1300: one place to move every member of a group chat, and the group's own Session,
// to the same model. A Bot's run mode is its own property, so a member on a local agent
// keeps it and is reported instead of being moved onto a DS Bot model.

const MODELS = [
  { ref: 'official/flash', name: 'Flash' },
  { ref: 'official/pro', name: 'Pro' },
]
const bot = (id, model, extra = {}) => ({ id, name: id[0].toUpperCase() + id.slice(1), model, ...extra })
const room = { id: 'r1', name: 'Pair' }

function run(overrides = {}) {
  const calls = []
  const result = runGroupModelChange({
    members: [], room, ref: 'official/flash', models: MODELS,
    updateBot: async (id, patch) => { calls.push(['bot', id, patch]) },
    setRoomModel: async (roomId, ref, effort) => { calls.push(['room', roomId, ref, effort]) },
    ...overrides,
  })
  return { calls, result }
}

test('the group and every member move to the picked model, the group first and one write at a time', async () => {
  const { calls, result } = run({ members: [bot('chief', 'official/pro'), bot('writer', undefined)] })
  const results = await result
  assert.deepEqual(calls, [
    ['room', 'r1', 'official/flash', undefined],
    ['bot', 'chief', { model: 'official/flash' }],
    ['bot', 'writer', { model: 'official/flash' }],
  ])
  assert.deepEqual(results.map(entry => [entry.id, entry.status, entry.group ?? false]), [
    ['r1', 'updated', true], ['chief', 'updated', false], ['writer', 'updated', false],
  ])
})

test('a pick the host refuses for the group changes nothing at all', async () => {
  const { calls, result } = run({
    members: [bot('chief', 'official/pro')],
    setRoomModel: async () => { throw new Error('Model official/flash is not available') },
  })
  assert.deepEqual(calls, [])
  assert.deepEqual(await result, [
    { id: 'r1', name: 'Pair', group: true, status: 'failed', message: 'Model official/flash is not available' },
  ])
})

test('one failed member does not stop the rest and keeps its error', async () => {
  const { result } = run({
    members: [bot('a', 'official/pro'), bot('b', 'official/pro'), bot('c', 'official/pro')],
    updateBot: async (id) => { if (id === 'b') throw new Error('The model is not available') },
  })
  assert.deepEqual((await result).map(entry => [entry.id, entry.status, entry.message]), [
    ['r1', 'updated', undefined], ['a', 'updated', undefined],
    ['b', 'failed', 'The model is not available'], ['c', 'updated', undefined],
  ])
})

test('a member on a local agent is skipped and never sent a DS Bot model', async () => {
  const { calls, result } = run({ members: [bot('claude', 'local-claude-code/default'), bot('chief', 'official/pro')] })
  const results = await result
  assert.deepEqual(calls.map(call => call[1]), ['r1', 'chief'])
  assert.deepEqual(results.map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'updated', undefined], ['claude', 'skipped', SKIP_LOCAL_AGENT], ['chief', 'updated', undefined],
  ])
})

test('a model no longer served is skipped for the group and every member, and touches none', async () => {
  const { calls, result } = run({ members: [bot('chief', 'official/pro'), bot('writer', undefined)], ref: 'official/gone' })
  assert.deepEqual(calls, [])
  assert.deepEqual((await result).map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'skipped', SKIP_UNAVAILABLE], ['chief', 'skipped', SKIP_UNAVAILABLE], ['writer', 'skipped', SKIP_UNAVAILABLE],
  ])
})

test('repicking the group model after its key is removed does not touch any member', async () => {
  const { calls, result } = run({
    room: { ...room, model: 'official/flash' },
    members: [bot('chief', 'official/pro')],
    models: [{ ...MODELS[0], needsKey: true }, MODELS[1]],
  })
  assert.deepEqual((await result).map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'skipped', SKIP_UNAVAILABLE], ['chief', 'skipped', SKIP_UNAVAILABLE],
  ])
  assert.deepEqual(calls, [])
})

test('a group and a member already on the pick are left alone when no level comes with it', async () => {
  const { calls, result } = run({
    members: [bot('chief', 'official/flash', { effort: 'low' }), bot('writer', 'official/pro')],
    room: { ...room, model: 'official/flash', effort: 'high' },
  })
  assert.deepEqual(calls, [['bot', 'writer', { model: 'official/flash' }]])
  assert.deepEqual((await result).map(entry => [entry.id, entry.status]), [
    ['r1', 'unchanged'], ['chief', 'unchanged'], ['writer', 'updated'],
  ])
})

test('a level reaches the group and every member on the picked model, including one already on it', async () => {
  const { calls, result } = run({
    members: [bot('chief', 'official/flash'), bot('writer', 'official/flash', { effort: 'low' }), bot('claude', 'local-claude-code/default')],
    room: { ...room, model: 'official/flash' },
    effort: 'high',
  })
  const results = await result
  assert.deepEqual(calls, [
    ['room', 'r1', 'official/flash', 'high'],
    ['bot', 'chief', { model: 'official/flash', effort: 'high' }],
    ['bot', 'writer', { model: 'official/flash', effort: 'high' }],
  ])
  assert.deepEqual(results.map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'updated', undefined], ['chief', 'updated', undefined], ['writer', 'updated', undefined], ['claude', 'skipped', SKIP_LOCAL_AGENT],
  ])
})

test('clearing the level is a write too, and a member that only ran on the pick still needs its own pick', () => {
  assert.deepEqual(planGroupModelChange([bot('chief', 'official/flash', { effort: 'low' })], 'official/flash', MODELS, null).map(entry => entry.action), ['change'])
  assert.deepEqual(planGroupModelChange([bot('chief', 'official/flash')], 'official/flash', MODELS, null).map(entry => entry.action), ['keep'])
  assert.deepEqual(planGroupModelChange([{ id: 'x', name: 'X', appliedModel: 'official/flash' }], 'official/flash', MODELS).map(entry => entry.action), ['change'])
})

test('a member explicitly changed mid-batch is skipped instead of overwritten by stale plan', async () => {
  const live = new Map([
    ['a', bot('a', 'official/pro')],
    ['b', bot('b', 'official/pro')],
    ['c', bot('c', 'official/pro')],
  ])
  const { calls, result } = run({
    members: [...live.values()],
    latestMember: id => live.get(id),
    setRoomModel: async (roomId, ref, effort) => {
      // Simulate a concurrent explicit edit on B and C moving to a local agent before member loop runs.
      live.set('b', bot('b', 'official/custom'))
      live.set('c', bot('c', 'local-claude-code/default'))
      return [roomId, ref, effort]
    },
  })
  const results = await result
  assert.deepEqual(calls, [['bot', 'a', { model: 'official/flash' }]])
  assert.deepEqual(results.map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'updated', undefined],
    ['a', 'updated', undefined],
    ['b', 'skipped', SKIP_CONFLICT],
    ['c', 'skipped', SKIP_LOCAL_AGENT],
  ])
})

test('host compare-and-set bot/conflict rejection is reported as skipped conflict', async () => {
  const seenExpected = []
  const { result } = run({
    members: [bot('a', 'official/pro', { effort: 'low' }), bot('b', undefined)],
    updateBot: async (id, _patch, expected) => {
      seenExpected.push([id, expected])
      if (id === 'a') throw Object.assign(new Error('changed'), { code: 'bot/conflict' })
    },
  })
  const results = await result
  assert.deepEqual(seenExpected, [
    ['a', { expectedModel: 'official/pro', expectedEffort: 'low' }],
    ['b', { expectedModel: null, expectedEffort: null }],
  ])
  assert.deepEqual(results.map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'updated', undefined],
    ['a', 'skipped', SKIP_CONFLICT],
    ['b', 'updated', undefined],
  ])
})

test('cancelling mid-batch skips remaining unstarted members with SKIP_CANCELLED instead of SKIP_CONFLICT', async () => {
  let cancelled = false
  const writes = []
  const { result } = run({
    members: [
      bot('a', 'official/pro'),
      bot('b', 'official/pro'),
      bot('done', 'official/flash'),
      bot('cli', 'local-claude-code/default'),
    ],
    isCancelled: () => cancelled,
    updateBot: async (id, patch) => {
      writes.push([id, patch])
      if (id === 'a') cancelled = true
    },
  })
  const results = await result
  assert.deepEqual(writes, [['a', { model: 'official/flash' }]])
  assert.deepEqual(results.map(entry => [entry.id, entry.status, entry.reason]), [
    ['r1', 'updated', undefined],
    ['a', 'updated', undefined],
    ['b', 'skipped', SKIP_CANCELLED],
    ['done', 'unchanged', undefined],
    ['cli', 'skipped', SKIP_LOCAL_AGENT],
  ])
})
