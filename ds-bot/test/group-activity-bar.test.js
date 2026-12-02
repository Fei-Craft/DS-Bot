// The group activity bar: the two ways it comes up (the last answer at mount, a
// panel opened for the chip that was clicked), where it portals, and how it goes
// away (Escape, a covered chat). Plus the round card, which must draw its own
// call's rows rather than whichever entry happens to be first.
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const { JSDOM } = createRequire(join(process.env.DSH_HARNESS, 'package.json'))('jsdom')

const bundle = await loadClientBundle([
  "export { GroupActivityBar } from './src/client/group-activity-bar.js'",
  "export { GroupReplies } from './src/client/cells.js'",
  "export { subscribeRoomProgress } from './src/client/room-progress-store.js'",
  "export { ESCAPE_PRIORITY, topEscapePriority } from './src/client/overlay-hooks.js'",
].join('\n'))

const dom = new JSDOM('<!doctype html><body></body>')
dom.window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} })
const { React, render, unmount } = makeStatefulReact()
const moduleUnderTest = { exports: {} }
runInNewContext(bundle, {
  module: moduleUnderTest,
  exports: moduleUnderTest.exports,
  document: dom.window.document,
  window: dom.window,
  requestAnimationFrame: callback => setTimeout(callback, 0),
  cancelAnimationFrame: id => clearTimeout(id),
  setInterval, clearInterval, setTimeout, clearTimeout,
  AbortController,
  fetch: async () => ({ ok: true, json: async () => ({}) }),
  require: (name) => {
    if (name === 'react') return React
    // The bar portals into a host div it made itself; the tree keeps that host so a
    // test can see which node it was handed.
    if (name === 'react-dom') return { createPortal: (node, host) => ({ type: 'portal', props: { host }, children: [node] }) }
    if (name === '@deepseek-ai/dsh-client-ui-primitives') return { MarkdownText: ({ children }) => ({ type: 'span', props: {}, children: [String(children ?? '')] }) }
    return {}
  },
})
const { GroupActivityBar, GroupReplies, subscribeRoomProgress, ESCAPE_PRIORITY, topEscapePriority } = moduleUnderTest.exports

const flush = async () => { for (let i = 0; i < 12; i += 1) await Promise.resolve() }

const all = (tree, match, out = []) => {
  if (Array.isArray(tree)) {
    for (const child of tree) all(child, match, out)
    return out
  }
  if (!tree || typeof tree !== 'object') return out
  if (match(tree)) out.push(tree)
  all(tree.children ?? [], match, out)
  return out
}

const textOf = (tree) => {
  if (typeof tree === 'string' || typeof tree === 'number') return String(tree)
  if (Array.isArray(tree)) return tree.map(textOf).join('')
  if (!tree || typeof tree !== 'object') return ''
  return textOf(tree.children ?? [])
}

const byClass = name => node => node.props?.className === name

const chief = { id: 'a', name: 'Chief', color: 'gray' }
const writer = { id: 'b', name: 'Writer', color: 'gray' }
const roster = { byId: { a: chief, b: writer }, roomsById: { r1: { id: 'r1' }, s1: { id: 'r1' } }, revision: 0 }
const useRoster = selector => selector({ roomsById: { r1: { seq: 1 }, s1: { id: 'r1' } }, revision: 0 })

// One `room-progress` answer: a single entry naming the member that is working.
const answer = (callId, bot, thinking) => [{
  callId,
  replies: [],
  speaking: [bot.id],
  speakingInfo: { [bot.id]: { botId: bot.id, since: 0, activity: 'files', thinking } },
}]

// A store is dropped as soon as its last reader leaves, so a test that wants the
// last answer waiting at mount keeps one reader of its own.
const keepStore = async (actions) => {
  const stop = subscribeRoomProgress(actions, 'r1', () => {})
  await flush()
  return stop
}

const shell = () => { dom.window.document.body.innerHTML = '<div class="dsb-main"><div data-bt-scroll id="scroller"></div></div>' }

const barElement = (actions, over = {}) => React.createElement(GroupActivityBar, {
  room: { id: 'r1', name: 'Ops' },
  sessionId: 's1',
  roster,
  actions,
  useRoster,
  useUi: undefined,
  away: false,
  ...over,
})

// Two renders: the first commits the effect that makes the host, the second draws
// the bar into it. `render` runs effects after the tree, like React's commit phase.
const mountBar = (element) => { render(element); return render(element) }

test('the bar draws the last answer on its first paint, without waiting for another poll', async (t) => {
  shell()
  // The first poll says who is working; every later poll stays unanswered, so the bar
  // can only draw the chip if it read the stored answer instead of waiting for one.
  let first = true
  const actions = {
    roomProgress: async () => {
      if (first) { first = false; return answer('c1', writer, 'Reading the plan') }
      return new Promise(() => {})
    },
  }
  const stop = await keepStore(actions)
  t.after(() => { unmount(); stop() })

  const tree = mountBar(barElement(actions))
  const chips = all(tree, byClass('bt-actbar-chip'))
  assert.equal(chips.length, 1, 'one chip, drawn from the store at mount')
  assert.match(textOf(tree), /Writer/)
})

test('the bar mounts into one host above the scroller and makes a new one after a part switch', async (t) => {
  shell()
  const actions = { roomProgress: async (id, botId) => (botId === undefined ? answer('c1', writer, 'Reading the plan') : { thinking: '' }) }
  const stop = await keepStore(actions)
  t.after(() => { unmount(); stop() })
  const element = barElement(actions)

  mountBar(element)
  const scroller = dom.window.document.getElementById('scroller')
  const hosts = () => dom.window.document.querySelectorAll('.bt-actbar-host')
  assert.equal(hosts().length, 1)
  assert.equal(hosts()[0].nextElementSibling, scroller, 'the host sits directly above the scroller')
  assert.equal(dom.window.document.querySelector('.dsb-main').getAttribute('data-bt-actbar'), '', 'the bar marks the view it sits in')

  // A part switch rebuilds the transcript: the host the component holds is detached.
  hosts()[0].remove()
  await new Promise(resolve => setTimeout(resolve, 1200))
  assert.equal(hosts().length, 1, 'exactly one host after the rebuild, not two')
  assert.equal(hosts()[0].nextElementSibling, scroller)
})

test('a chip opens its own panel under itself, and Escape closes it through the layer stack', async (t) => {
  shell()
  const actions = { roomProgress: async (id, botId) => (botId === undefined ? answer('c1', writer, 'Reading the plan') : { thinking: 'Looking through the diff' }) }
  const stop = await keepStore(actions)
  t.after(() => { unmount(); stop() })
  let tree = mountBar(barElement(actions))
  assert.equal(all(tree, byClass('bt-actbar-panel')).length, 0, 'no panel before a chip is opened')

  const [chip] = all(tree, node => node.props?.className === 'bt-actbar-chip' && node.type === 'button')
  assert.ok(chip, 'a member with reasoning is a button')
  // A chip 60px wide whose left edge sits 120px into a 400px bar: its centre is at
  // 150px, and the panel starts 16px inside the bar, so the origin lands at 34px.
  const barNode = { getBoundingClientRect: () => ({ left: 100, width: 400 }) }
  const chipNode = { closest: () => barNode, getBoundingClientRect: () => ({ left: 120, width: 60 }) }
  chip.props.onClick({ currentTarget: chipNode })
  await flush()
  tree = render(barElement(actions))

  const panels = all(tree, byClass('bt-actbar-panel'))
  assert.equal(panels.length, 1, 'the panel is open')
  assert.match(textOf(tree), /Looking through the diff/)
  assert.equal(panels[0].props.style['--bt-origin'], 'top 34px', 'it scales from the chip that opened it')
  assert.equal(topEscapePriority(), ESCAPE_PRIORITY.MENU, 'the panel sits on the shared stack at menu priority')

  dom.window.document.dispatchEvent(new dom.window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  tree = render(barElement(actions))
  assert.equal(all(tree, byClass('bt-actbar-panel')).length, 0, 'Escape closed the panel')
  assert.equal(topEscapePriority(), -Infinity, 'its layer left the stack')
  assert.equal(all(tree, byClass('bt-actbar-chip')).length, 1, 'the bar itself stayed')
})

test('a covered chat closes the panel and does not bring it back when it returns', async (t) => {
  shell()
  const actions = { roomProgress: async (id, botId) => (botId === undefined ? answer('c1', writer, 'Reading the plan') : { thinking: 'Looking through the diff' }) }
  const stop = await keepStore(actions)
  t.after(() => { unmount(); stop() })

  let tree = mountBar(barElement(actions))
  const [chip] = all(tree, node => node.props?.className === 'bt-actbar-chip' && node.type === 'button')
  chip.props.onClick({ currentTarget: { closest: () => null } })
  await flush()
  tree = render(barElement(actions))
  assert.equal(all(tree, byClass('bt-actbar-panel')).length, 1)

  assert.equal(render(barElement(actions, { away: true })), null, 'the bar is gone while the chat is covered')
  tree = mountBar(barElement(actions))
  assert.equal(all(tree, byClass('bt-actbar-panel')).length, 0, 'the panel did not come back with the chat')
})

test('a round card draws the entry of its own call id, not the first one in the answer', async (t) => {
  const actions = { roomProgress: async () => [answer('c1', chief, '')[0], answer('c2', writer, '')[0]] }
  const stop = await keepStore(actions)
  t.after(() => { unmount(); stop() })
  const card = callId => React.createElement(GroupReplies, {
    sessionId: 's1', callId, done: false, content: undefined, roster, actions, useRoster, useUi: undefined, useWork: undefined, openFile: undefined,
  })

  render(card('c2'))
  const mine = textOf(render(card('c2')))
  assert.match(mine, /Writer/, "the round drew the entry whose call id it owns")
  assert.doesNotMatch(mine, /Chief/, "and not the entry that came first")

  unmount()
  render(card('c1'))
  await flush()
  const other = textOf(render(card('c1')))
  assert.match(other, /Chief/)
})