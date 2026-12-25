import test from 'node:test'
import assert from 'node:assert/strict'
import { viewRevisionOf } from '../src/shared/view-in-place.js'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { createElement as h } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

// The cell draws JSX components, so it is bundled the way the client is; the parts DSH
// supplies at run time are stand-ins here.
const { outputFiles } = await build({
  stdin: { contents: "export { WidgetCell } from './src/client/widget-cell.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})
const load = createRequire(import.meta.url)
const host = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) })
const cell = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), cell, cell.exports)
const { WidgetCell } = cell.exports

const metric = value => ({ type: 'metric', label: 'Done', value })

async function bot(t) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-view-in-place-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  rt.state.bots.b1 = { id: 'b1', name: 'Chief', sessionId: 's1', parts: [], createdAt: 1 }
  rt.chatOwners.set('s1', 'b1')
  const tool = rt.teamTools.find(entry => entry.name === 'show_view')
  const calls = []
  const feed = []
  rt.publishFeed = (event, data) => feed.push([event, data])
  // Every call runs in a step of its own, as it does when the model waits for the result.
  const show = async (turn, callId, args) => {
    const step = calls.length + 1
    rt.live.set('s1', { texts: [], shown: 0, turn, calls: new Map([[callId, { name: 'show_view', step, seq: step }]]) })
    calls.push({ turn, step, callId, args })
    const result = await tool.execute(args, { agent: { id: 's1' }, callId })
    calls.at(-1).result = result
    return result
  }
  // What the phone lists, and what each call draws in the web and desktop chat.
  const items = (list = calls) => rt.displayItems('s1', list.map(({ turn, step, callId, args }, index) => (
    { type: 'tool/call', seq: step ?? index + 1, time: 1000 + index, data: { name: 'show_view', turn, step, callId, arguments: args } }
  ))).filter(item => item.kind === 'view')
  const phone = list => items(list).map(item => item.view.value)
  // `steps: false` is DSH's own page, whose settled calls do not tell their step.
  const web = ({ steps = true } = {}) => calls.map(({ turn, step: ran, callId, args, result }) => {
    const step = steps ? ran : undefined
    const revision = steps ? undefined : viewRevisionOf(result) ?? null
    const html = renderToStaticMarkup(h(WidgetCell, {
      sessionId: 's1', turn, step, revision, callId, done: true, isError: false, actions: {}, heldCards: {}, roster: rt.state,
      args: { text: key => (typeof args[key] === 'string' ? args[key] : undefined), value: key => args[key] },
    }))
    return /metric-value[^>]*>(?:<[^>]+>)*([^<]+)/.exec(html)?.[1] ?? null
  })
  return { rt, show, items, phone, web, calls, feed }
}

test('updates of a view in one turn stay on the card that drew it first', async (t) => {
  const { show, phone, web, calls, feed } = await bot(t)
  assert.match(await show(1, 'a', { view_id: 'report', view: metric(1) }), /revision: 1/)
  assert.deepEqual(feed, [])
  assert.match(await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) }), /revision: 2/)
  assert.match(await show(1, 'c', { view_id: 'report', base_revision: 2, view: metric(3) }), /revision: 3/)
  assert.deepEqual(web(), ['3', null, null])
  assert.deepEqual(phone(), [3])
  assert.deepEqual(phone(calls.slice(1)), [], 'a page that starts after the card does not draw it again')
  assert.deepEqual(feed, [['message', { botId: 'b1', sessionId: 's1' }], ['message', { botId: 'b1', sessionId: 's1' }]], 'a phone reads the chat again')
})

test('a later turn gets a card of its own and leaves the earlier one as it was', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(2, 'c', { view_id: 'report', base_revision: 2, view: metric(3) })
  await show(2, 'd', { view_id: 'report', base_revision: 3, view: metric(4) })
  assert.deepEqual(web(), ['2', null, '4', null])
  assert.deepEqual(phone(), [2, 4])
})

test('models that reuse one call id still update the right card', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(2, 'call_0', { view: metric(9) })
  await show(3, 'call_0', { view_id: 'other', view: metric(5) })
  await show(3, 'call_0', { view_id: 'report', base_revision: 2, view: metric(6) })
  assert.deepEqual(web(), ['2', null, '9', '5', '6'])
  assert.deepEqual(web({ steps: false }), ['2', null, '9', '5', '6'])
  assert.deepEqual(phone(), [2, 9, 5, 6])
})

test('a refused update changes nothing and draws nothing', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  assert.match(await show(1, 'b', { view_id: 'report', base_revision: 7, view: metric(2) }), /is at revision 1, not 7/)
  assert.deepEqual(web(), ['1', null])
  assert.deepEqual(phone(), [1])
})

test('an update that asks for an answer is a card of its own', async (t) => {
  const { rt, show, phone } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  assert.equal(rt.state.views.s1.callId, 'b')
  assert.equal(rt.state.resolvedViews.s1['@1:report'].view, undefined, 'the call that drew the card has its content')
  assert.deepEqual(rt.state.resolvedViews.s1['@1:report'].apart, [{ callId: 'b', base: 1, step: 2, revision: 2 }])
  assert.deepEqual(phone().slice(0, 1), [1])
})

test('a refused call and its retry with the same call id draw one card', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  assert.doesNotMatch(await show(2, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'nothing-like-this' } }), /on screen/)
  await show(2, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  assert.deepEqual(web(), ['1', null, '2'])
  assert.deepEqual(phone(), [1, 2])
})

test('an old card stays one card however many come after it', async (t) => {
  const { rt, show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) })
  for (let turn = 2; turn < 82; turn += 1) await show(turn, `n${turn}`, { view_id: `other-${turn}`, view: metric(turn) })
  assert.deepEqual(web().slice(0, 2), ['2', null])
  assert.equal(phone()[0], 2)
  assert.equal(phone().length, 81)
  assert.equal(rt.state.resolvedViews.s1['@2:other-2'].view, undefined, 'a card nothing updated is not stored twice')
})

test('a question under the id of a card already drawn stays on the phone, with or without base_revision', async (t) => {
  for (const base of [undefined, 1]) {
    const { rt, show, items } = await bot(t)
    await show(1, 'call_0', { view_id: 'report', view: metric(1) })
    await show(1, 'call_0', { view_id: 'report', ...(base === undefined ? {} : { base_revision: base }), view: { type: 'confirm', id: 'go' } })
    assert.deepEqual(items().map(item => [item.view.type, item.pending === true]), [['metric', false], ['confirm', true]])
    rt.closeCard('s1', rt.state.views.s1, 'dismissed')
    delete rt.state.views.s1
    assert.deepEqual(items().map(item => item.view?.type ?? item.kind), ['metric', 'confirm'].slice(0, items().length))
  }
})

test('a view sent again whole, under one call id, is still one card', async (t) => {
  const { show, phone, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', view: metric(2) })
  assert.deepEqual(web(), ['2', null])
  assert.deepEqual(web({ steps: false }), ['2', null])
  assert.deepEqual(phone(), [2])
})

test('a call never draws what another call with its id saved', async (t) => {
  const { rt, show, phone, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  delete rt.state.views.s1
  await show(2, 'call_0', { view: metric(9) })
  assert.equal(web()[2], '9')
  assert.equal(web({ steps: false })[2], '9')
  assert.equal(phone().at(-1), 9)
})

test('a card in the same turn keeps its own content when an update that asks takes its id', async (t) => {
  const { rt, show, web } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view: metric(9) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  delete rt.state.views.s1
  rt.state.resolvedViews.s1.call_0 = { title: '', view: metric(4), interactive: false }
  assert.equal(web()[1], '9')
  assert.equal(web({ steps: false })[1], '9')
})

test('a view sent again whole tells the phone that its card changed', async (t) => {
  const { show, feed } = await bot(t)
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  assert.equal(feed.length, 0)
  await show(1, 'b', { view_id: 'report', view: metric(2) })
  assert.deepEqual(feed, [['message', { botId: 'b1', sessionId: 's1' }]])
})

test('questions that share a call id each close on their own on the phone', async (t) => {
  const { rt } = await bot(t)
  const closed = () => rt.displayItems('s1', [5, 15].map(seq => (
    { type: 'tool/call', seq, time: 1000 + seq, data: { name: 'ask_user', turn: seq, step: 1, callId: 'call_0', arguments: { question: `Question ${seq}`, options: ['Yes'] } } }
  ))).filter(item => item.kind === 'closed').map(item => [item.question.question, item.closed])
  // The first was answered on its card; the second is dismissed.
  const second = { id: 'q2', callId: 'call_0', callSeq: 15, question: 'Question 15' }
  rt.state.questions.s1 = second
  assert.deepEqual(closed(), [])
  rt.closeCard('s1', second, 'dismissed')
  delete rt.state.questions.s1
  assert.deepEqual(closed(), [['Question 15', 'dismissed']])
})

test('a question and a card sent together under one view id are both drawn', async (t) => {
  const { rt, show, items, web } = await bot(t)
  await show(1, 'ask', { view_id: 'report', view: { type: 'confirm', id: 'go' } })
  await show(1, 'draw', { view_id: 'report', view: metric(2) })
  await show(1, 'again', { view_id: 'report', view: metric(3) })
  assert.deepEqual(items().map(item => [item.view.type, item.pending === true]), [['confirm', true], ['metric', false]])
  assert.deepEqual(web().slice(1), ['3', null])
  rt.closeCard('s1', rt.state.views.s1, 'dismissed')
  delete rt.state.views.s1
  const all = rt.displayItems('s1', [{ type: 'tool/call', seq: 1, time: 1, data: { name: 'show_view', turn: 1, step: 1, callId: 'ask', arguments: { view_id: 'report', view: { type: 'confirm', id: 'go' } } } }])
  assert.deepEqual(all.map(item => [item.kind, item.closed]), [['closed', 'dismissed']])
})

test('an update in a turn taken over after a reload still has its content', async (t) => {
  const { rt, show, calls, phone, web } = await bot(t)
  await show(-1, 'a', { view_id: 'report', view: metric(1) })
  await show(-1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) })
  assert.deepEqual(Object.keys(rt.state.resolvedViews.s1), ['b'])
  for (const call of calls) call.turn = 7
  assert.deepEqual(phone(), [1, 2])
  assert.deepEqual(web(), ['1', '2'])
})

test('a refused call without a step does not draw the card again', async (t) => {
  const { show, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(1, 'call_0', { view_id: 'report', view: { type: 'nothing-like-this' } })
  assert.deepEqual(web({ steps: false }), ['2', null, null])
  assert.deepEqual(web(), ['2', null, null])
})
