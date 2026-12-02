// The bubble a working member's avatar carries in a group: what it says, when it is
// drawn at all, and why it does not make the group redraw every second.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const MarkdownText = () => null
const bundle = await build({
  stdin: {
    contents: "export { GroupMessage, avatarBubble, avatarBubbleKey, avatarBubblesAt, bubbleFitsRow, bubbleOnRow, openTaskGoal } from './src/client/cells.js'",
    resolveDir: root,
  },
  bundle: true, format: 'cjs', platform: 'node', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(bundle.outputFiles[0].text, {
  module, exports: module.exports, AbortController, fetch,
  require: (name) => {
    const platform = {
      react: {
        createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat(Infinity) }),
        useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
        useEffect: () => {}, useLayoutEffect: () => {}, useRef: current => ({ current }),
        useMemo: make => make(), useCallback: fn => fn, useId: () => 'id',
        useSyncExternalStore: (subscribe, getSnapshot) => getSnapshot(),
        createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
        useContext: ctx => ctx.value, Fragment: 'fragment',
      },
      'react-dom': { createPortal: node => node },
      '@deepseek-ai/dsh-client-ui-primitives': { MarkdownText, projectUserText: text => text },
    }
    if (!(name in platform)) throw new Error(`no platform module ${name}`)
    return platform[name]
  },
})
const { GroupMessage, avatarBubble, avatarBubbleKey, avatarBubblesAt, bubbleOnRow, openTaskGoal } = module.exports

// The cells below GroupMessage are functions of props; drawing them makes the avatar
// button, and the bubble inside it, plain elements this test can look at.
const renderers = ['GroupMessage', 'Bubbles', 'Bubble', 'AvatarBubble', 'Elapsed', 'BotMark', 'PresentedFiles']
const expand = (node) => {
  if (Array.isArray(node)) return node.flatMap(expand)
  if (node === null || typeof node !== 'object') return node
  if (renderers.includes(node.type?.name)) return expand(node.type({ ...node.props, children: node.children }))
  return { ...node, children: (node.children ?? []).map(expand) }
}
const findAll = (node, match) => {
  if (Array.isArray(node)) return node.flatMap(child => findAll(child, match))
  if (node === null || typeof node !== 'object') return []
  return [...(match(node) ? [node] : []), ...findAll(node.children ?? [], match)]
}
const withClass = (node, name) => Boolean(node.props?.className?.split(' ').includes(name))

const bot = { id: 'b', name: 'Writer', color: 'blue' }
const roster = { bots: [bot], byId: { b: bot }, roomsById: {}, prefs: {} }
const room = { id: 'room', members: ['b'], tasks: {} }
const actions = { openSession: () => {}, reportError: () => {} }
const bubblesIn = (props = {}) => findAll(expand(GroupMessage({
  bot, texts: ['Hello'], room, sessionId: 'room', roster, actions, msgKey: 'k', ...props,
})), node => withClass(node, 'bt-avatar-bubble'))
const linesIn = (props = {}) => findAll(expand(GroupMessage({
  bot, texts: ['Hello'], room, sessionId: 'room', roster, actions, msgKey: 'k', ...props,
})), node => node.type === 'span' && ['bt-ab-task', 'bt-ab-line', 'bt-ab-time'].some(name => withClass(node, name)))

test('a member with no work in this group shows no bubble, and no placeholder', () => {
  // No work entry for this room: there is nothing to say, so nothing is drawn.
  assert.equal(avatarBubble({ room, work: { rooms: {} }, botId: 'b' }), undefined)
  // Work in another group does not count: the member is not working here.
  assert.equal(avatarBubble({ room, work: { rooms: { elsewhere: [{ botId: 'b', since: 1 }] } }, botId: 'b' }), undefined)
  // And no row carries an empty bubble while the member is idle.
  assert.deepEqual(bubblesIn(), [])
})

test('one bubble per member, on the last of its messages', () => {
  const stacked = [
    { reply: { botId: 'b' } },
    { reply: { botId: 'b' } },
    { reply: { botId: 'c' } },
  ]
  const bubbles = new Map([['b', ['Ship the bar', 'Running shell commands', 5]], ['c', ['', 'Thinking about it', 0]]])
  const { at, open } = avatarBubblesAt(stacked, bubbles)
  // The member's earlier message in its chain hides its avatar, so the bubble sits on
  // the last one; the other member keeps its own single bubble.
  assert.equal(at.get('b'), 1)
  assert.equal(at.get('c'), 2)
  assert.equal(at.size, 2)
  // The member who spoke last is the one whose card is open; the other folds to a line.
  assert.equal(open, 'c')
  // A member working twice in a row still draws one card, not one per message.
  assert.equal([...at.values()].filter(index => index < 2).length, 1)
})

test('a bubble is drawn again only when it would say something else', () => {
  const tasks = { t1: { id: 't1', botId: 'b', goal: 'Ship the avatar bubble', status: 'active', startedAt: 1 } }
  const work = { rooms: { room: [{ botId: 'b', since: 10, tool: 'bash', note: 'Running the suite' }] } }
  const key = avatarBubbleKey(room, work)
  // What the tail activity row reads (work.bots) is not what the bubble reads.
  assert.equal(avatarBubbleKey(room, { ...work, bots: { b: { tool: 'bash' } } }), key)
  // The line it is working on is.
  assert.notEqual(avatarBubbleKey(room, { rooms: { room: [{ botId: 'b', since: 10, tool: 'read' }] } }), key)
  // The task line comes from the group's board, from an open task this member opened.
  assert.equal(openTaskGoal({ tasks }, 'b'), 'Ship the avatar bubble')
  assert.equal(openTaskGoal({ tasks: { ...tasks, t1: { ...tasks.t1, status: 'done' } } }, 'b'), undefined)
  assert.equal(openTaskGoal({ tasks }, 'c'), undefined)
  assert.notEqual(avatarBubbleKey({ ...room, tasks }, work), key)
  // The clock is drawn by Elapsed inside the bubble, so its seconds are not in the key.
  const bubble = avatarBubble({ room, work, botId: 'b' })
  assert.equal(bubble.doing, 'Running the suite')
  assert.equal(bubble.since, 10)
  assert.deepEqual(Object.keys(bubble).sort(), ['doing', 'since', 'task'])
})

test('the bubble carries the task, the line and the clock, in that order', () => {
  const bubble = { task: 'Ship the avatar bubble', doing: 'Running the suite', since: Date.now() - 5000 }
  const rows = linesIn({ bubble })
  assert.deepEqual(rows.map(node => node.props.className), ['bt-ab-task', 'bt-ab-line', 'bt-ab-time'])
  // A member that claimed no task keeps its other lines and shows no empty first one.
  const plain = linesIn({ bubble: { doing: 'Thinking about it' } })
  assert.deepEqual(plain.map(node => node.props.className), ['bt-ab-line'])
  // Folded to a line while another member is the one open, it says one thing only.
  const folded = bubblesIn({ bubble: { ...bubble, compact: true } })
  assert.equal(folded.length, 1)
  assert.equal(folded[0].props['data-compact'], '')
  // One line is one child: the compact card drops the task row and the clock, and the
  // line it keeps is the task when the member claimed one, the working line otherwise.
  const foldedRows = folded[0].children.map(child => child?.props?.className)
  assert.deepEqual(foldedRows, ['bt-ab-line'])
  assert.deepEqual(folded[0].children[0].children, ['Ship the avatar bubble'])
  // The open card keeps all three, in that order, so the two branches cannot drift.
  const whole = bubblesIn({ bubble })
  assert.deepEqual(whole[0].children.map(child => child?.props?.className), ['bt-ab-task', 'bt-ab-line', 'bt-ab-time'])
})

test('the bubble is a row of its own, above the message, not laid over it', () => {
  // It used to hang off the avatar in a box of its own, over the member's message. It
  // is a row at the top of that message now, so the message can never be covered.
  const rows = findAll(expand(GroupMessage({
    bot, texts: ['Hello'], room, sessionId: 'room', roster, actions, msgKey: 'k',
    bubble: { task: 'Ship the avatar bubble', doing: 'Running the suite', since: 1 },
  })), node => Boolean(node.props?.className))
  const root = rows.find(node => withClass(node, 'bt-group-msg'))
  const order = root.children.map(child => child?.props?.className)
  assert.equal(order[0], 'bt-ab-row')
  assert.equal(order[1], 'bt-group-name')
  // Nothing inside the avatar button: the button keeps its own label and its own press.
  const lead = findAll(root, node => withClass(node, 'bt-lead'))
  assert.equal(lead.length, 1)
  assert.deepEqual(findAll(lead[0], node => withClass(node, 'bt-avatar-bubble')), [])
  const bubble = findAll(root, node => withClass(node, 'bt-avatar-bubble'))
  assert.equal(bubble.length, 1)
  assert.equal(findAll(root, node => withClass(node, 'bt-ab-row'))[0].children[0], bubble[0])
})

test('a round that already closed draws no card; the open one still does', () => {
  // Two rows of the same member: an old message from an earlier turn, and one written
  // since it started working. Only the second one may carry the card.
  const stacked = [{ reply: { botId: 'b' } }, { reply: { botId: 'b' } }]
  const bubbles = new Map([['b', ['', 'Running the suite', 500]]])
  const { at, open } = avatarBubblesAt(stacked, bubbles)
  const card = (row, time, latestRound) => bubbleOnRow({ at, bubbles, openBubble: open, latestRound, botId: 'b', row, time })
  assert.equal(card(0, 100, true), undefined) // anchor rule: only the last row of the member
  assert.equal(card(1, 100, false), undefined) // history: written before the turn began
  assert.notEqual(card(1, 600, false), undefined) // written during the current turn
  assert.equal(card(1, undefined, false), undefined) // no clock on the row: stay off
})

test('two members working in two rounds at once each keep their card', () => {
  // Writer asked for approval in the round that has since closed; Coder runs in the open
  // round that came after. Both are still in work.rooms, so both rows draw a card.
  const stacked = [{ reply: { botId: 'b' } }, { reply: { botId: 'c' } }]
  const bubbles = new Map([['b', ['', 'Waiting for approval', 100]], ['c', ['', 'Running the suite', 200]]])
  const { at, open } = avatarBubblesAt(stacked, bubbles)
  const writer = bubbleOnRow({ at, bubbles, openBubble: open, latestRound: false, botId: 'b', row: 0, time: 140 })
  const coder = bubbleOnRow({ at, bubbles, openBubble: open, latestRound: true, botId: 'c', row: 1, time: 260 })
  assert.notEqual(writer, undefined)
  assert.notEqual(coder, undefined)
  // The one who spoke last is open; the other folds, but keeps its card.
  assert.equal(coder.compact, false)
  assert.equal(writer.compact, true)
  // Dropping the turn check would bring back the eight-card bug: a row from a finished
  // round of a member that is no longer working draws nothing.
  assert.equal(bubbleOnRow({ at, bubbles, openBubble: open, latestRound: false, botId: 'b', row: 0, time: 90 }), undefined)
})

test('one member keeps one card even with rows in two rounds', () => {
  // Writer wrote twice in round A (closed), Coder once in round B (open). Writer's card
  // goes on the last row it wrote and only there; the row before it stays bare.
  const stacked = [{ reply: { botId: 'b' } }, { reply: { botId: 'b' } }, { reply: { botId: 'c' } }]
  const bubbles = new Map([['b', ['', 'Running the suite', 50]], ['c', ['', 'Waiting for approval', 60]]])
  const { at, open } = avatarBubblesAt(stacked, bubbles)
  const rows = [[false, 55], [false, 58], [true, 70]]
  const drawn = stacked.flatMap((reply, index) => bubbleOnRow({ at, bubbles, openBubble: open, latestRound: rows[index][0], botId: reply.reply.botId, row: index, time: rows[index][1] }) ? [reply.reply.botId] : [])
  assert.deepEqual(drawn, ['b', 'c'])
  assert.equal(at.size, 2)
})
