import assert from 'node:assert/strict'
import { test } from 'node:test'
import { resolve, viewScope } from '../../../../ds-bot/src/deep-view/core-lite.js'
import { compileMobileDeepViewFence, fenceAddress, fenceDraftKey, fenceInputs, postFenceAddress } from './deep-view-fence.ts'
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

test('post drafts use a distinct key for each row and body', () => {
  const first = postFenceAddress('post-5', 0)
  assert.ok(first)
  assert.notEqual(first, postFenceAddress('post-5', 1))
  assert.notEqual(first, postFenceAddress('post-6', 0))
  assert.notEqual(first, fenceAddress({ turn: 5, step: 0, fenceBlock: 0 }))
  assert.equal(postFenceAddress(undefined, 0), undefined)
  assert.equal(postFenceAddress('', 0), undefined)
  assert.notEqual(fenceDraftKey('group-part-1', first), fenceDraftKey('group-part-2', first))
  assert.equal(fenceDraftKey(undefined, first), undefined)
  assert.equal(fenceDraftKey('group-part-1', undefined), undefined)
})

test('each indexed stream block recovers only its own edits after replay and save', () => {
  const stream = createStreamingStore('s')
  const address = { turn: 1, step: 2 }
  const start = { sessionId: 's', attemptId: 'a', phase: 'start', ...address }
  const delta = { sessionId: 's', attemptId: 'a' }
  const frame = (fenceBlock: number, text: string) => stream.feed('stream', { ...delta, text, fenceBlock })
  const drafts = new Map()
  const keyOf = (address: Parameters<typeof fenceAddress>[0], rowKey?: string) =>
    fenceDraftKey('s', fenceAddress(address, rowKey))
  stream.feed('stream', { ...delta, sessionId: 'other', text: 'foreign', fenceBlock: 3 })
  assert.deepEqual(stream.getBlocks(), [])
  stream.feed('stream', start)
  assert.deepEqual(stream.getBlocks(), [])
  frame(1, complete)
  frame(3, partial)
  const [first, second] = stream.getBlocks()
  assert.equal(first.text, complete)
  assert.equal(second.text, partial)
  const key = keyOf(second)
  assert.ok(key)
  assert.equal(key, keyOf({ ...address, fenceBlock: 3, block: 1 }, 'bot-5#1'))
  assert.notEqual(key, keyOf({ ...address, fenceBlock: 1, block: 0 }, 'bot-5'))
  assert.notEqual(key, keyOf({ ...address, fenceBlock: 3, turn: 2 }))
  assert.notEqual(key, keyOf({ ...address, fenceBlock: 3, step: 3 }))
  const early = compileMobileDeepViewFence(second.text, true, {})
  assert.ok(early)
  drafts.set(key, fenceInputs(early.view, new Map()).update(prev => new Map(prev).set('qty', 4)))
  frame(3, complete.slice(partial.length))
  assert.equal(keyOf(stream.getBlocks()[1]), key)
  stream.feed('hello')
  assert.deepEqual(stream.getBlocks(), [])
  stream.feed('stream', start)
  frame(1, complete)
  frame(3, complete)
  assert.equal(keyOf(stream.getBlocks()[1]), key)
  const saved = compileMobileDeepViewFence(complete, false, {})
  assert.ok(saved)
  assert.equal(fenceInputs(saved.view, drafts.get(keyOf({ ...address, fenceBlock: 3, block: 1 }, 'bot-5#1'))).values.get('qty'), 4)
  assert.equal(fenceInputs(saved.view, drafts.get(keyOf(first)) ?? new Map()).values.get('qty'), 2)
  stream.feed('stream', { ...delta, phase: 'end' })
  assert.deepEqual(stream.getBlocks(), [])
  stream.clear()
  assert.deepEqual(stream.getBlocks(), [])
})

test('unindexed or unaddressed streams never fabricate an editable block zero', () => {
  const stream = createStreamingStore('s')
  const address = { turn: 1, step: 2 }
  const start = { sessionId: 's', attemptId: 'a', phase: 'start', ...address }
  stream.feed('stream', start)
  stream.feed('stream', { sessionId: 's', attemptId: 'a', text: partial })
  assert.equal(fenceAddress(stream.getBlocks()[0]), undefined)
  stream.feed('stream', { sessionId: 's', attemptId: 'a', fenceBlock: -1, text: 'invalid index' })
  assert.equal(fenceAddress(stream.getBlocks()[0]), undefined)
  stream.feed('stream', { sessionId: 's', attemptId: 'missing-start', fenceBlock: 0, text: partial })
  assert.equal(fenceAddress(stream.getBlocks()[1]), undefined)
  assert.notEqual(fenceAddress(address, 'bot-5'), fenceAddress(address, 'bot-5#1'))
  assert.equal(fenceAddress({}, 'bot-6'), 'bot-6')
  assert.equal(fenceAddress({}), undefined)
})
