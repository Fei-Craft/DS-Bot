import test from 'node:test'
import assert from 'node:assert/strict'
import { SOURCE_KIND } from '../src/host/constants.js'
import { closedOutcome } from '../src/shared/closed-cards.js'
import { isViewRefusal, viewRevisionOf } from '../src/shared/view-in-place.js'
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
  stdin: { contents: "export { WidgetCell } from './src/client/widget-cell.js'; export { AskUserCell } from './src/client/questions.js'; export { ToolCell, earlierClosedKey } from './src/client/cells.js'", resolveDir: fileURLToPath(new URL('..', import.meta.url)) },
  bundle: true, write: false, format: 'cjs', platform: 'browser', jsx: 'automatic', logLevel: 'silent',
  external: ['react', 'react-dom', 'react/jsx-runtime', '@deepseek-ai/*'],
})
const load = createRequire(import.meta.url)
const host = new Proxy({}, { get: (_, name) => (name === '__esModule' ? true : () => null) })
const cell = { exports: {} }
new Function('require', 'module', 'exports', outputFiles[0].text)(id => (id.startsWith('@deepseek-ai/') ? host : load(id)), cell, cell.exports)
const { AskUserCell, ToolCell, WidgetCell, earlierClosedKey } = cell.exports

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
  const show = async (turn, callId, args, { liveTurn = turn, live = {} } = {}) => {
    const step = calls.length + 1
    rt.live.set('s1', { ...live, texts: [], shown: 0, turn: liveTurn, calls: new Map([[callId, { name: 'show_view', ...(liveTurn === turn ? {} : { turn }), step, seq: step, since: 1000 + step }]]) })
    calls.push({ turn, step, callId, args })
    const result = await tool.execute(args, { agent: { id: 's1' }, callId })
    calls.at(-1).result = result
    return result
  }
  // What the phone lists, and what each call draws in the web and desktop chat.
  const events = (list = calls) => list.flatMap(({ turn, step, callId, args, result }) => [
    { type: 'tool/call', seq: step, time: 1000 + step, data: { name: 'show_view', turn, step, callId, arguments: args } },
    { type: 'tool/result', seq: step + 0.5, time: 1000.5 + step, data: { turn, step, message: { source: { callId }, content: [{ type: 'text', text: result }] } } },
  ])
  const items = list => rt.displayItems('s1', events(list)).filter(item => item.kind === 'view')
  const phone = list => items(list).map(item => item.view.value)
  // `steps: false` is DSH's own page, whose settled calls do not tell their step; `times: false`
  // leaves only the revision in the result.
  const web = ({ steps = true, times = true } = {}) => calls.map(({ turn, step: ran, callId, args, result }) => {
    const step = steps ? ran : undefined
    const revision = steps ? undefined : viewRevisionOf(result) ?? null
    const callTime = times ? 1000 + ran : undefined
    const html = renderToStaticMarkup(h(WidgetCell, {
      sessionId: 's1', turn, step, callSeq: steps ? ran : undefined, callTime, revision, refused: isViewRefusal(result), callId, done: true,
      closedAs: closedOutcome(rt.state, 's1', { callId, callSeq: steps ? ran : undefined, callTime }), isError: false, actions: {}, heldCards: {}, roster: rt.state,
      args: { text: key => (typeof args[key] === 'string' ? args[key] : undefined), value: key => args[key] },
    }))
    return /metric-value[^>]*>(?:<[^>]+>)*([^<]+)/.exec(html)?.[1] ?? null
  })
  // DSH's own page: one row per call id, where the id was first used, with the last call that has
  // it. `others` are calls of other tools.
  const page = (others = []) => {
    const rows = new Map()
    for (const { turn, step, callId, args, result, name = 'show_view' } of [...calls, ...others].sort((a, b) => a.step - b.step)) {
      const root = { kind: 'tool-result', name, callId, callTime: 1000 + step, call: { name, argsRaw: JSON.stringify(args) }, content: [{ type: 'text', text: result }], subCalls: [] }
      rows.set(callId, { key: callId, kind: 'tool-call', visibility: 'visible', location: rows.get(callId)?.location ?? { turn: { turn } }, data: { root } })
    }
    const firstStep = turn => Math.min(...calls.filter(call => call.turn === turn).map(call => call.step))
    const turns = new Map(calls.map(({ turn }) => [turn, { turn, start: { time: 1000 + firstStep(turn) - 0.5 } }]))
    const nodes = [...rows.values()]
    const chat = { subscribe: () => () => {}, getSnapshot: () => snapshot }
    const snapshot = { nodes: { values: () => nodes }, timeline: { turns } }
    const roster = { ...rt.state, bots: [], byId: {}, rooms: [], roomsById: {} }
    return Object.fromEntries(nodes.map((node) => {
      const html = renderToStaticMarkup(h(ToolCell, { node, sessionId: 's1', actions: { pageChat: () => chat }, useRoster: select => select(roster), useUi: select => select({}) }))
      return [node.key, /metric-value[^>]*>(?:<[^>]+>)*([^<]+)/.exec(html)?.[1] ?? null]
    }))
  }
  return { rt, show, events, items, phone, web, page, calls, feed }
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
  assert.deepEqual(rt.state.resolvedViews.s1['@1:report'].apart, [{ callId: 'b', base: 1, step: 2, callTime: 1002, revision: 2 }])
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

test('a card replaced by one with the same call id is closed as any other', async (t) => {
  const { rt, show } = await bot(t)
  const ask = rt.teamTools.find(entry => entry.name === 'ask_user')
  const question = (seq) => {
    rt.live.set('s1', { texts: [], shown: 0, turn: seq, calls: new Map([['call_0', { name: 'ask_user', step: 1, seq, since: 1000 + seq }]]) })
    return ask.execute({ question: `Question ${seq}`, options: [{ label: 'Yes' }] }, { agent: { id: 's1' }, callId: 'call_0' })
  }
  await show(1, 'call_0', { view: { type: 'confirm', id: 'go' } })
  const first = rt.state.views.s1
  await show(2, 'call_0', { view: { type: 'confirm', id: 'again' } })
  assert.notEqual(rt.state.views.s1.id, first.id)
  assert.deepEqual({ ...rt.state.closedCardSeqs.s1 }, { 'call_0@1': 'dismissed', 'call_0@t1001': 'dismissed' })
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'call_0', callSeq: 2, callTime: 1002 }), undefined)
  await question(5)
  await question(6)
  assert.equal(rt.state.questions.s1.question, 'Question 6')
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'call_0', callSeq: 5 }), 'dismissed')
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'call_0', callSeq: 6 }), undefined)
})

test('a card drawn before the user joined a hidden turn does not swallow its update', async (t) => {
  const { show, web, page } = await bot(t)
  const hidden = { live: { info: { kind: SOURCE_KIND, role: 'request' } } }
  await show(1, 'a', { view_id: 'report', view: metric(1) }, hidden)
  await show(1, 'b', { view_id: 'report', base_revision: 1, view: metric(2) }, hidden)
  await show(1, 'c', { view_id: 'report', base_revision: 2, view: metric(3) }, { live: { ...hidden.live, userInput: true } })
  await show(1, 'd', { view_id: 'report', base_revision: 3, view: metric(4) }, { live: { ...hidden.live, userInput: true } })
  assert.deepEqual(web(), [null, null, '4', null])
  assert.deepEqual(page(), { a: null, b: null, c: '4', d: null })
})

test('an earlier update that asks is drawn again from the view as it was then', async (t) => {
  const { rt, show, events } = await bot(t)
  const update = (value, args) => ({ view_id: 'report', title: 'Report', view: `m = Metric("Done", ${value})\n`, await_reply: false, ...args })
  const first = update(1)
  await show(1, 'a', { ...first, view: `${first.view}root = Stack(m)\n` })
  await show(1, 'b', update(2, { base_revision: 1 }))
  await show(1, 'c', { view_id: 'report', title: 'Go?', base_revision: 2, view: 'n = Confirm("go")\nroot = Stack([m, n])\n', await_reply: true })
  await show(1, 'd', update(4, { base_revision: 3 }))
  rt.closeCard('s1', rt.state.views.s1, 'dismissed')
  delete rt.state.views.s1
  const closed = () => JSON.stringify(rt.displayItems('s1', events()).find(item => item.kind === 'closed')?.view)
  const before = closed()
  assert.match(before, /"value":2/)
  delete rt.state.resolvedViews.s1['c@1.3']
  assert.equal(closed(), before, 'its own content is no longer saved')
})

test('a view sent again draws no second card while the call is still being written', async (t) => {
  const { rt, show } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  const { savedView } = await import('../src/shared/view-in-place.js')
  const drawn = known => savedView(rt.state.resolvedViews.s1, { turn: 1, viewId: 'report', callId: 'call_0', ...known })
  assert.equal(drawn({}), null)
  assert.equal(drawn({ callTime: 1001 }), undefined, 'the first call draws from its arguments')
})

test('a view that waits tells its revision, so the Bot can update it', async (t) => {
  const { show } = await bot(t)
  const result = await show(1, 'a', { view_id: 'report', view: { type: 'confirm', id: 'go' } })
  assert.equal(viewRevisionOf(result), 1)
  assert.doesNotMatch(await show(1, 'b', { view: { type: 'confirm', id: 'go' } }), /revision/)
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

test('an update in a turn taken over after a reload stays in place when its call tells the turn', async (t) => {
  const { rt, show, phone, web } = await bot(t)
  await show(7, 'a', { view_id: 'report', view: metric(1) }, { liveTurn: -1 })
  await show(7, 'b', { view_id: 'report', base_revision: 1, view: metric(2) }, { liveTurn: -1 })
  assert.deepEqual(Object.keys(rt.state.resolvedViews.s1), ['@7:report'])
  assert.deepEqual(phone(), [2])
  assert.deepEqual(web(), ['2', null])
})

test('a refused call whose log entry has no call id draws nothing', async (t) => {
  const { rt } = await bot(t)
  const update = { view_id: 'report', base_revision: 4, view: metric(1) }
  assert.deepEqual(rt.displayItems('s1', [
    { type: 'tool/call', seq: 1, time: 1001, data: { name: 'show_view', turn: 1, arguments: update } },
    { type: 'tool/result', seq: 2, time: 1002, data: { turn: 1, message: { content: [{ type: 'text', text: 'View "report" is at revision 2, not 4.' }] } } },
  ]), [])
})

test('a refused call without a step does not draw the card again', async (t) => {
  const { show, web } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(1, 'call_0', { view_id: 'report', view: { type: 'nothing-like-this' } })
  assert.deepEqual(web({ steps: false }), ['2', null, null])
  assert.deepEqual(web(), ['2', null, null])
})

test('a refused update draws nothing, whatever is saved under its call id', async (t) => {
  for (const legacy of [false, true]) {
    const { rt, show, phone, web } = await bot(t)
    await show(-1, 'a', { view_id: 'report', view: metric(1) })
    await show(-1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
    if (legacy) rt.state.resolvedViews.s1.call_0 = { title: '', view: metric(2), interactive: false }
    assert.match(await show(2, 'call_0', { view_id: 'report', base_revision: 99, view: metric(3) }), /is at revision 2, not 99/)
    assert.match(await show(3, 'call_0', { view_id: 'nowhere', base_revision: 1, view: metric(4) }), /Unknown view_id/)
    assert.deepEqual(web().slice(2), [null, null])
    assert.deepEqual(web({ steps: false }).slice(2), [null, null])
    assert.deepEqual(phone(), [1, 2])
  }
})

test("two updates that ask, in one turn and under one call id, each keep their view on DSH's own page", async (t) => {
  const { rt, show } = await bot(t)
  const ask = id => ({ type: 'confirm', id })
  await show(1, 'a', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: ask('first') })
  await show(1, 'call_0', { view_id: 'report', base_revision: 2, view: ask('second') })
  const { savedView } = await import('../src/shared/view-in-place.js')
  const idOf = known => savedView(rt.state.resolvedViews.s1, { turn: 1, viewId: 'report', callId: 'call_0', ...known }).view.id
  assert.equal(idOf({ callTime: 1002, baseRevision: 1 }), 'first')
  assert.equal(idOf({ callTime: 1003, baseRevision: 2 }), 'second')
  assert.equal(idOf({ revision: 2, baseRevision: 1 }), 'first')
})

test("on DSH's own page a waiting or closed card is only at the call that asked", async (t) => {
  const { rt } = await bot(t)
  const cell = (callTime, known = {}) => renderToStaticMarkup(h(WidgetCell, {
    sessionId: 's1', turn: 1, callId: 'call_0', callTime, done: true, isError: false, actions: {}, heldCards: {}, roster: rt.state, ...known,
    closedAs: closedOutcome(rt.state, 's1', { callId: 'call_0', callTime }),
    args: { text: () => undefined, value: key => (key === 'view' ? { type: 'confirm', id: 'go' } : undefined) },
  }))
  const question = callTime => renderToStaticMarkup(h(AskUserCell, {
    sessionId: 's1', callId: 'call_0', callTime, roster: { ...rt.state, prefs: {} }, actions: {}, heldCards: {},
    closed: closedOutcome(rt.state, 's1', { callId: 'call_0', callTime }),
    arg: key => (key === 'question' ? `Question ${callTime}` : undefined), argValue: () => ['Yes'],
  }))
  const gone = html => /bt-q-gone/.test(html)
  const card = { id: 'v2', callId: 'call_0', callSeq: 20, callTime: 2000, title: '', view: { type: 'confirm', id: 'go' }, askedAt: 2001 }
  rt.state.views.s1 = card
  assert.deepEqual([1000, 2000].map(time => gone(cell(time))), [true, false])
  rt.closeCard('s1', card, 'dismissed')
  delete rt.state.views.s1
  assert.deepEqual([1000, 2000].map(time => gone(cell(time))), [true, false])

  delete rt.state.closedCards.s1
  delete rt.state.closedCardSeqs.s1
  const asked = { id: 'q2', callId: 'call_0', callSeq: 40, callTime: 4000, question: 'Now?', options: [{ label: 'Yes' }], askedAt: 4001 }
  rt.state.questions.s1 = asked
  assert.deepEqual([3000, 4000].map(time => gone(question(time))), [true, false])
  rt.closeCard('s1', asked, 'replied')
  delete rt.state.questions.s1
  assert.deepEqual([3000, 4000].map(time => gone(question(time))), [true, false])
  // Closed before the time was saved: the id tells about it, as it did.
  rt.state.closedCardSeqs.s1 = { 'call_0@40': 'replied' }
  assert.equal(gone(question(4000)), false)
})

test("on DSH's own page a card stays when a later call takes the id of the one that drew it", async (t) => {
  const { show, page } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  assert.deepEqual(page(), { call_0: '1' })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 2, view: metric(3) })
  assert.deepEqual(page(), { call_0: '3' })
  await show(1, 'call_1', { view_id: 'report', base_revision: 3, view: metric(4) })
  assert.deepEqual(page(), { call_0: '4', call_1: null })
  // Another tool, or another view, takes the row: the next call of the card has it.
  assert.deepEqual(page([{ turn: 1, step: 9, name: 'bash', callId: 'call_0', args: {}, result: '' }]), { call_0: null, call_1: '4' })
  await show(1, 'call_0', { view_id: 'other', view: metric(9) })
  assert.deepEqual(page(), { call_0: '9', call_1: '4' })
})

test("on DSH's own page a refused update does not take the card away, nor draw one", async (t) => {
  const { show, page } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_1', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: metric(3) })
  assert.deepEqual(page(), { call_0: null, call_1: '2' })
  await show(1, 'call_1', { view_id: 'report', base_revision: 1, view: metric(4) })
  assert.deepEqual(page(), { call_0: '2', call_1: null })
})

test("on DSH's own page a later turn draws its card also in the row of an earlier one", async (t) => {
  const { show, page } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_1', { view_id: 'report', base_revision: 1, view: metric(2) })
  await show(2, 'call_0', { view_id: 'report', base_revision: 2, view: metric(3) })
  await show(2, 'call_0', { view_id: 'report', base_revision: 3, view: metric(4) })
  assert.deepEqual(page(), { call_0: '4', call_1: '2' })
})

test("on DSH's own page an update that asks is not taken for the card", async (t) => {
  const { show, page } = await bot(t)
  await show(1, 'call_0', { view_id: 'report', view: metric(1) })
  await show(1, 'call_0', { view_id: 'report', base_revision: 1, view: { type: 'confirm', id: 'go' } })
  await show(1, 'call_1', { view_id: 'report', base_revision: 2, view: metric(3) })
  assert.equal(page().call_1, '3')
})

test('an earlier question closed exactly stays while one without its place waits', async (t) => {
  const { rt } = await bot(t)
  rt.state.closedCardSeqs.s1 = { 'call_0@5': 'dismissed' }
  rt.state.questions.s1 = { id: 'q2', callId: 'call_0', question: 'Question 15' }
  const closed = rt.displayItems('s1', [5, 15].map(seq => (
    { type: 'tool/call', seq, time: 1000 + seq, data: { name: 'ask_user', turn: seq, step: 1, callId: 'call_0', arguments: { question: `Question ${seq}`, options: ['Yes'] } } }
  ))).filter(item => item.kind === 'closed').map(item => item.question.question)
  assert.deepEqual(closed, ['Question 5'])
  assert.notEqual(earlierClosedKey(['p1', 's1'], 's1', {}, { p1: { 'call_0@5': 'dismissed' } }), earlierClosedKey(['p1', 's1'], 's1', {}, {}))
})

test('cards closed before their time was saved get it from the log when the chat opens', async (t) => {
  const { rt } = await bot(t)
  const open = () => Promise.all(rt.ctx.listeners.get('agent/created').filter(listener => listener.length < 2).map(listener => listener({ agent: rt.ctx.scopeAgent('s1') })))
  let reads = 0
  const events = [
    { type: 'tool/call', seq: 5, time: 1005, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/result', seq: 6, time: 1006, data: {} },
    { type: 'tool/call', seq: 15, time: 1015, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/call', seq: 25, time: 1025, data: { callId: 'other', name: 'ask_user' } },
  ]
  rt.observeSession = async (id, read) => { reads += 1; return read({ events }) }
  const outcome = callTime => closedOutcome(rt.state, 's1', { callId: 'call_0', callTime })
  rt.state.closedCards.s1 = { call_0: 'dismissed', other: 'replied' }
  // The id was used once more: until the log is read, one record can be either call.
  rt.state.closedCardSeqs.s1 = { 'call_0@5': 'dismissed', 'other@24': 'replied' }
  rt.state.questions.s1 = { id: 'q', callId: 'other', callSeq: 25, question: 'Now?', options: [] }
  rt.state.views.s1 = { id: 'v', callId: 'other', callSeq: 26, view: {} }
  assert.deepEqual([1005, 1015].map(outcome), ['dismissed', 'dismissed'])
  await open()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual([1005, 1015].map(outcome), ['dismissed', undefined])
  assert.deepEqual([rt.state.questions.s1.callTime, rt.state.views.s1.callTime], [1025, undefined])
  assert.equal(Object.keys(rt.state.closedCardSeqs.s1).some(key => key.startsWith('other@t')), false, 'the log has another call there')
  assert.equal(closedOutcome(rt.state, 's1', { callId: 'other', callTime: 1024 }), 'replied', 'a card whose call is not found keeps its label')
  reads = 0
  await open()
  assert.equal(reads, 0, 'nothing left to look up')
})

test('a card that waits without telling its call gets it from the log when the chat opens', async (t) => {
  const { rt } = await bot(t)
  rt.observeSession = async (id, read) => read({ events: [
    { type: 'tool/call', seq: 5, time: 1005, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/call', seq: 15, time: 1015, data: { callId: 'call_0', name: 'ask_user' } },
    { type: 'tool/call', seq: 17, time: 1017, data: { callId: 'call_0', name: 'show_view' } },
    { type: 'tool/ptc-dispatch-start', seq: 21, time: 1021, data: { subCallId: 'call_1:ptc:1', name: 'show_view' } },
    { type: 'tool/call', seq: 25, time: 1025, data: { callId: 'call_0', name: 'ask_user' } },
  ] })
  rt.state.questions.s1 = { id: 'q', callId: 'call_0', question: 'Now?', options: [], askedAt: 1016 }
  rt.state.views.s1 = { id: 'v', callId: 'call_1:ptc:1', view: {}, askedAt: 1022 }
  await Promise.all(rt.ctx.listeners.get('agent/created').filter(listener => listener.length < 2).map(listener => listener({ agent: rt.ctx.scopeAgent('s1') })))
  await new Promise(resolve => setImmediate(resolve))
  const placeOf = ({ callSeq, callTime }) => ({ callSeq, callTime })
  assert.deepEqual(placeOf(rt.state.questions.s1), { callSeq: 15, callTime: 1015 })
  assert.deepEqual(placeOf(rt.state.views.s1), { callSeq: undefined, callTime: 1021 })
})

test('a closed card is found by its number or its time, never by another record of its id', () => {
  const outcome = (seqs, call) => closedOutcome({ closedCards: { s1: { call_0: 'bare' } }, closedCardSeqs: { s1: seqs } }, 's1', { callId: 'call_0', ...call })
  assert.equal(outcome({ 'call_0@t1005': 'dismissed' }, { callSeq: 5, callTime: 1005 }), 'dismissed')
  assert.equal(outcome({ 'call_0@t1005': 'dismissed' }, { callSeq: 15, callTime: 1015 }), undefined)
  assert.equal(outcome({ 'call_0@5': 'dismissed', 'call_0@9': 'replied' }, { callTime: 1015 }), undefined)
  assert.equal(outcome({ 'call_0@5': 'dismissed' }, { callSeq: 15, callTime: 1015 }), undefined)
  assert.equal(outcome({}, { callTime: 1015 }), 'bare')
  // A call still being written is not in the log yet.
  assert.equal(outcome({ 'call_0@5': 'dismissed', 'call_0@t1005': 'dismissed' }, {}), undefined)
  assert.equal(outcome({ 'call_0@5': 'dismissed' }, {}), undefined)
})
