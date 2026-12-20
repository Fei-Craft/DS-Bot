import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve, viewScope } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { compileMobileDeepViewFence, fenceAddress, fenceInputs } from './deep-view-fence.ts'
import { createStreamingStore } from './streaming-store.ts'

const partial = 'root = Stack([qty, Metric("Total", qty * 10), extra])\nqty = Slider("Units", 1, 10, 2, 1)\n'
const complete = partial + 'extra = Slider("Tax", 0, 10, 3, 1)'

test('the first usable control survives a later binding, final compilation and compatible revisions', () => {
  const owner = {}
  const early = compileMobileDeepViewFence(partial, true, owner)
  assert.ok(early)
  const inputs = fenceInputs(early.view, new Map())
  assert.equal(inputs.values.get('qty'), 2)
  const edits = inputs.update(prev => new Map(prev).set('qty', 4))
  assert.deepEqual([...edits.keys()], ['qty'])
  for (const [source, streaming] of [[complete, true], [complete, false], [complete.replace('10, 2', '10, 7'), false]] as const) {
    const card = compileMobileDeepViewFence(source, streaming, owner)
    assert.ok(card)
    const { values } = fenceInputs(card.view, edits)
    assert.equal(values.get('extra'), 3)
    assert.equal(values.get('qty'), 4)
    const root = card.view as { children: { value: unknown }[] }
    assert.equal(resolve(root.children[1].value, viewScope(root, Object.fromEntries(values))), 40)
  }
  const changed = compileMobileDeepViewFence(complete.replace('1, 10, 2', '1, 3, 2'), false, {})
  assert.ok(changed)
  assert.equal(fenceInputs(changed.view, edits).values.get('qty'), 2)
  assert.equal(fenceInputs(early.view, new Map()).values.get('qty'), 2)
})

test('incomplete Lang can preview but never passes final validation, JSON waits for a valid tree', () => {
  const owner = {}
  assert.ok(compileMobileDeepViewFence(partial, true, owner))
  assert.equal(compileMobileDeepViewFence(partial, false, owner), null)
  for (const source of ['', '{"view":', '{"type":"unsupported"}', 'root = Unknown()']) {
    assert.equal(compileMobileDeepViewFence(source, false, owner), null)
  }
  assert.equal(compileMobileDeepViewFence('{"view":', true, owner), null)
  const view = { type: 'text', text: 'OK' }
  assert.deepEqual(compileMobileDeepViewFence(JSON.stringify(view), false, owner)?.view, view)
  assert.equal(compileMobileDeepViewFence(JSON.stringify({ title: 'KPI', view }), true, owner)?.title, 'KPI')
})

test('one stream maps to the first saved block only, ignoring foreign sessions and ambiguous attempts', () => {
  const stream = createStreamingStore('s')
  const address = { turn: 1, step: 2 }
  const start = { sessionId: 's', attemptId: 'a', phase: 'start', ...address }
  stream.feed('stream', { ...start, sessionId: 'other' })
  assert.equal(stream.getAddress(), undefined)
  stream.feed('stream', start)
  stream.feed('stream', { sessionId: 's', attemptId: 'a', text: partial })
  const key = fenceAddress(stream.getAddress()!)
  assert.equal(key, fenceAddress(address, 'bot-5'))
  assert.notEqual(key, fenceAddress(address, 'bot-5#1'))
  assert.notEqual(key, fenceAddress({ ...address, block: 1 }))
  assert.notEqual(key, fenceAddress({ ...address, turn: 2 }))
  assert.notEqual(key, fenceAddress({ ...address, step: 3 }))
  assert.equal(fenceAddress({}, 'bot-6'), 'bot-6')
  assert.equal(fenceAddress({}), undefined)
  stream.feed('stream', { ...start, attemptId: 'b', step: 3 })
  assert.deepEqual(stream.getAddress(), address)
  stream.feed('stream', { sessionId: 's', attemptId: 'b', text: 'another reply' })
  assert.equal(stream.getAddress(), undefined)
  stream.feed('stream', { ...start, phase: 'end', attemptId: 'b' })
  assert.deepEqual(stream.getAddress(), address)
  stream.feed('hello')
  assert.equal(stream.getAddress(), undefined)
  stream.feed('stream', start)
  assert.equal(fenceAddress(stream.getAddress()!), key)
  stream.clear()
  assert.equal(stream.getAddress(), undefined)
})
