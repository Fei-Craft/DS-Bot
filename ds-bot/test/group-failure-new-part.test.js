import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

const code = await loadClientBundle(`
  import './src/client/locales/all.js'
  export { ChatRows } from './src/client/cells.js'
  export { GroupReplies } from './src/client/transcript-grouping.js'
  export { compareFailureRank } from './src/client/group-failure-rank.js'
`)
const harness = makeStatefulReact()
const mod = { exports: {} }
const primitives = {
  MarkdownText: ({ text }) => harness.React.createElement('span', null, text),
  FishLogo: () => null,
  writeClipboard: async () => true,
  UserMessageContent: () => null,
}
new Function('module', 'exports', 'require', code)(mod, mod.exports, id => (
  id === '@deepseek-ai/dsh-client-ui-primitives' ? primitives
    : id === '@deepseek-ai/dsh-llm/assistant-stream' ? { assembleAssistantStream: () => ({ push() {}, blocks: () => [] }) }
      : id === '@deepseek-ai/dsh-util-values' ? { PartialArguments: class { static EMPTY = {}; static fromText() { return {} } static fromObject() { return {} } append() {} } }
        : id === 'react-dom' ? { createPortal: el => el } : harness.React
))
const { ChatRows, GroupReplies, compareFailureRank } = mod.exports

const findAll = (node, pred, out = []) => {
  if (Array.isArray(node)) { for (const child of node) findAll(child, pred, out); return out }
  if (!node || typeof node !== 'object') return out
  if (pred(node)) out.push(node)
  for (const child of node.children ?? []) findAll(child, pred, out)
  return out
}
const textOf = (node) => {
  if (Array.isArray(node)) return node.map(textOf).join('')
  if (typeof node === 'string' || typeof node === 'number') return String(node)
  if (!node || typeof node !== 'object') return ''
  return (node.children ?? []).map(textOf).join('')
}
const button = (tree, label) => findAll(tree, n => n.type === 'button' && textOf(n) === label)[0]
const tick = () => new Promise(resolve => setImmediate(resolve))

function rosterWith(failures = { 'g-b2': { code: 'LOCAL_AGENT_ERROR', turn: 3, consecutive: 1 } }) {
  return {
    byId: { b2: { id: 'b2', name: 'Beta', color: 'green', failures } },
    roomsById: { r1: { id: 'r1', name: 'Launch', members: ['b1', 'b2'], memberSessions: { b1: 'g-b1', b2: 'g-b2' }, sessionId: 'r1' } },
    prefs: {},
    exchangeTurns: {},
  }
}
const failedItem = (id, time = 100, copy = {}) => ({
  id,
  sessionId: 'r1',
  kind: 'relay',
  time,
  reply: { kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'boom', time, ...copy },
})
function setup({ items = [failedItem('f1')], roster = rosterWith(), groupNewPart } = {}) {
  harness.unmount()
  const calls = []
  const notices = []
  const actions = {
    groupNewPart: async (roomId, options) => {
      calls.push([roomId, options === undefined ? undefined : JSON.parse(JSON.stringify(options))])
      return groupNewPart ? groupNewPart(roomId, options) : { roomId, explicit: true, switched: [{ botId: 'b2', name: 'Beta', sessionId: 'g-b2-next' }], alreadyClean: [], skipped: [] }
    },
    notice: (text, options) => notices.push([text, options]),
  }
  const render = (currentRoster = roster) => harness.render(harness.React.createElement(ChatRows, {
    items, sessionId: 'r1', roster: currentRoster, actions, clock: false,
  }))
  return { calls, notices, render }
}

test('group failure row offers a targeted new part only on the latest applicable failure', async () => {
  const latest = setup({ items: [failedItem('f1', 100), failedItem('f2', 200)] })
  let tree = latest.render()
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)

  // A stale failure after the member's current session moved on gets no recovery control.
  const stale = setup({ roster: rosterWith({}) })
  tree = stale.render()
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0)
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 0)

  // The normal path targets only that member, never the whole group.
  const normal = setup()
  tree = normal.render()
  button(tree, 'Start a new part').props.onClick()
  await tick()
  assert.deepEqual(normal.calls, [['r1', { botIds: ['b2'] }]])
  assert.deepEqual(normal.notices[0][0], 'Started a clean part for Beta')
  tree = normal.render()
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0, 'successful recovery retires the row action')
})

test('group failure force path requires a confirmation dialog and surfaces coded errors', async () => {
  let response = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [{ botId: 'b2', name: 'Beta', reason: 'busy' }] }
  const flow = setup({ groupNewPart: () => response })
  let tree = flow.render()
  button(tree, 'Start a new part').props.onClick()
  await tick()
  tree = flow.render()
  assert.match(textOf(findAll(tree, n => n.props?.role === 'alert')[0]), /Wait for Beta to finish before starting a new part \(bot\/busy\)/)
  assert.deepEqual(flow.calls, [['r1', { botIds: ['b2'] }]])

  button(tree, 'Force a new part').props.onClick()
  tree = flow.render()
  const dialog = findAll(tree, n => n.props?.role === 'alertdialog')[0]
  assert.ok(dialog, 'force new part must show an explicit confirmation')
  assert.match(textOf(dialog), /This stops the current turn and starts a clean part/)
  assert.equal(flow.calls.length, 1, 'opening the confirmation must not call the host yet')
  button(dialog, 'Cancel').props.onClick()
  assert.equal(findAll(flow.render(), n => n.props?.role === 'alertdialog').length, 0)
  assert.equal(flow.calls.length, 1)

  button(flow.render(), 'Force a new part').props.onClick()
  tree = flow.render()
  response = { roomId: 'r1', explicit: true, switched: [{ botId: 'b2', name: 'Beta', sessionId: 'g-b2-next' }], alreadyClean: [], skipped: [] }
  button(tree, 'Stop and start a new part').props.onClick()
  await tick()
  assert.deepEqual(flow.calls.at(-1), ['r1', { botIds: ['b2'], force: true }])

  response = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [{ botId: 'b2', name: 'Beta', reason: 'stop-unconfirmed' }] }
  const failed = setup({ groupNewPart: () => response })
  tree = failed.render()
  button(tree, 'Force a new part').props.onClick()
  tree = failed.render()
  button(tree, 'Stop and start a new part').props.onClick()
  await tick()
  tree = failed.render()
  const alert = findAll(tree, n => n.props?.['role'] === 'alert')[0]
  assert.match(textOf(alert), /did not stop in time/)
  assert.match(textOf(alert), /\(bot\/stop-unconfirmed\)/)
  assert.equal(alert.props['data-error-code'], 'bot/stop-unconfirmed')
})

test('group failure force confirmation and stale error alert clear when the failure is no longer recoverable', async () => {
  let response = { roomId: 'r1', explicit: true, switched: [], alreadyClean: [], skipped: [{ botId: 'b2', name: 'Beta', reason: 'busy' }] }
  const flow = setup({ groupNewPart: () => response })
  const dialogs = tree => findAll(tree, n => n.props?.role === 'alertdialog')
  const alerts = tree => findAll(tree, n => n.props?.role === 'alert')

  // Trigger a coded error and open the force confirmation dialog.
  button(flow.render(), 'Start a new part').props.onClick()
  await tick()
  assert.equal(alerts(flow.render()).length, 1)
  button(flow.render(), 'Force a new part').props.onClick()
  assert.equal(dialogs(flow.render()).length, 1)

  // Once the failure resolves/becomes non-recoverable, both dialog and red error banner clear.
  const settled = flow.render(rosterWith({}))
  assert.equal(dialogs(settled).length, 0)
  assert.equal(alerts(settled).length, 0, 'stale recovery error banner must clear when !canRecover')
  assert.equal(button(settled, 'Force a new part'), undefined)

  // Becoming recoverable again keeps both dialog and stale alert cleared.
  const recoverable = flow.render()
  assert.ok(button(recoverable, 'Force a new part'))
  assert.equal(dialogs(recoverable).length, 0)
  assert.equal(alerts(recoverable).length, 0, 'cleared error must not reappear when row becomes recoverable again')
  assert.equal(flow.calls.length, 1)
})

test('ChatRows keeps recovery on a current-part failure after later replies from other members', async () => {
  const later = setup({
    items: [
      failedItem('f1', 100),
      {
        id: 'ok',
        sessionId: 'r1',
        kind: 'relay',
        time: 200,
        reply: { botId: 'b1', name: 'Alpha', color: 'blue', text: 'Reviewer answered a different question' },
      },
    ],
  })
  const tree = later.render()
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)
})

test('GroupReplies keeps failure recovery after another member closes the round', async () => {
  harness.unmount()
  const roster = rosterWith()
  const actions = {
    groupNewPart: async () => ({ switched: [] }),
    groupRows: async () => ({
      rows: [{ kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'boom', time: 100 }],
      open: false,
    }),
    roomProgress: async () => [],
    groupRelayReplies: async () => [],
  }
  const parts = {
    GroupMessage: () => null,
    EarlierUser: () => null,
    Shimmer: ({ children }) => children,
    workPhrase: () => '',
  }
  const render = () => harness.render(harness.React.createElement(GroupReplies, {
    sessionId: 'r1',
    callId: 'c-closed-round',
    done: true,
    content: [{ type: 'text', text: '{"from":401,"to":409}' }],
    roster,
    actions,
    parts,
  }))
  render()
  await tick()
  render()
  const tree = render()
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1, 'a closed relay range must still offer Start a new part while the member stays failed')
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1, 'a closed relay range must still offer Force a new part while the member stays failed')
})

test('GroupReplies restricts recovery buttons to the latest round when the same failure code repeats across rounds', async () => {
  harness.unmount()
  const roster = rosterWith()
  const actions = {
    groupNewPart: async () => ({ switched: [] }),
    groupRows: async (_sid, from) => ({
      rows: [{ kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'boom', time: from }],
      open: from === 501,
    }),
    roomProgress: async () => [],
    groupRelayReplies: async () => [],
  }
  const parts = {
    GroupMessage: () => null,
    EarlierUser: () => null,
    Shimmer: ({ children }) => children,
    workPhrase: () => '',
  }
  const render = () => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement('div', { 'data-round': '1' }, harness.React.createElement(GroupReplies, {
      sessionId: 'r1', callId: 'c-round-1', done: true, content: [{ type: 'text', text: '{"from":401,"to":409}' }], roster, actions, parts,
    })),
    harness.React.createElement('div', { 'data-round': '2' }, harness.React.createElement(GroupReplies, {
      sessionId: 'r1', callId: 'c-round-2', done: true, content: [{ type: 'text', text: '{"from":501,"to":509}' }], roster, actions, parts,
    })),
  ))
  render()
  await tick()
  render()
  const tree = render()
  const round1 = findAll(tree, n => n.props?.['data-round'] === '1')[0]
  const round2 = findAll(tree, n => n.props?.['data-round'] === '2')[0]
  assert.equal(findAll(round1, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0, 'older round must not render active Start button')
  assert.equal(findAll(round1, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 0, 'older round must not render active Force button')
  assert.equal(findAll(round2, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1, 'latest round renders Start button')
  assert.equal(findAll(round2, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1, 'latest round renders Force button')
})

test('group folder rollover keeps recovery on the unresolved earlier-part failure until a newer failure lands in the current part', async () => {
  harness.unmount()
  const room = { id: 'r1', name: 'Launch', members: ['b1', 'b2'], memberSessions: { b1: 'g-b1', b2: 'g-b2' }, sessionId: 'r1-part-2' }
  const roster = {
    byId: { b2: { id: 'b2', name: 'Beta', color: 'green', failures: { 'g-b2': { code: 'LOCAL_AGENT_ERROR', turn: 3, consecutive: 1 } } } },
    roomsById: { 'r1-part-1': room, 'r1-part-2': room },
    prefs: {},
    exchangeTurns: {},
  }
  const earlierFailure = { ...failedItem('f-earlier', 100), sessionId: 'r1-part-1' }
  const actions = {
    groupNewPart: async () => ({ switched: [] }),
    groupRows: async () => ({
      rows: [{ kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'boom2', time: 500 }],
      open: true,
    }),
    roomProgress: async () => [],
    groupRelayReplies: async () => [],
  }
  const parts = {
    GroupMessage: () => null,
    EarlierUser: () => null,
    Shimmer: ({ children }) => children,
    workPhrase: () => '',
  }

  // 1. After folder rollover (only room.sessionId moved to r1-part-2; member session g-b2 still failed),
  // EarlierParts renders r1-part-1's failure row under active sessionId='r1-part-2' and keeps Start/Force.
  const rolloverOnly = harness.render(harness.React.createElement(ChatRows, {
    items: [earlierFailure], sessionId: 'r1-part-2', roster, actions, clock: false,
  }))
  assert.equal(findAll(rolloverOnly, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)
  assert.equal(findAll(rolloverOnly, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)

  // 2. Once a newer failure mounts in current part r1-part-2 (via GroupReplies), the earlier-part
  // ChatRows row drops its recovery actions so only the current-part failure offers Start/Force.
  const renderBoth = () => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement('div', { 'data-part': 'earlier' }, harness.React.createElement(ChatRows, {
      items: [earlierFailure], sessionId: 'r1-part-2', roster, actions, clock: false,
    })),
    harness.React.createElement('div', { 'data-part': 'current' }, harness.React.createElement(GroupReplies, {
      sessionId: 'r1-part-2', callId: 'c-cur-part', done: true, content: [{ type: 'text', text: '{"from":601,"to":609}' }], roster, actions, parts,
    })),
  ))
  renderBoth()
  await tick()
  renderBoth()
  const bothTree = renderBoth()
  const earlierPane = findAll(bothTree, n => n.props?.['data-part'] === 'earlier')[0]
  const currentPane = findAll(bothTree, n => n.props?.['data-part'] === 'current')[0]
  assert.equal(findAll(earlierPane, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0)
  assert.equal(findAll(earlierPane, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 0)
  assert.equal(findAll(currentPane, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)
  assert.equal(findAll(currentPane, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)
})

test('viewing an archived earlier group part never shows recovery buttons in GroupReplies or ChatRows', async () => {
  harness.unmount()
  const room = { id: 'r1', name: 'Launch', members: ['b1', 'b2'], memberSessions: { b1: 'g-b1', b2: 'g-b2' }, sessionId: 'r1-part-2' }
  const roster = {
    byId: { b2: { id: 'b2', name: 'Beta', color: 'green', failures: { 'g-b2': { code: 'LOCAL_AGENT_ERROR', turn: 3, consecutive: 1 } } } },
    roomsById: { 'r1-part-1': room, 'r1-part-2': room },
    prefs: {},
    exchangeTurns: {},
  }
  const actions = {
    groupNewPart: async () => ({ switched: [] }),
    groupRows: async () => ({
      rows: [{ kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'old', time: 100 }],
      open: false,
    }),
    roomProgress: async () => [],
    groupRelayReplies: async () => [],
  }
  const parts = {
    GroupMessage: () => null,
    EarlierUser: () => null,
    Shimmer: ({ children }) => children,
    workPhrase: () => '',
  }
  const render = () => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement(GroupReplies, {
      sessionId: 'r1-part-1', callId: 'c-archived', done: true, content: [{ type: 'text', text: '{"from":101,"to":109}' }], roster, actions, parts,
    }),
    harness.React.createElement(ChatRows, {
      items: [{ ...failedItem('f-arch', 100), sessionId: 'r1-part-1' }], sessionId: 'r1-part-1', roster, actions, clock: false,
    }),
  ))
  render()
  await tick()
  const tree = render()
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0)
  assert.equal(findAll(tree, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 0)
})

test('synchronous registration prevents stale winners and prepended metadata-free rounds cannot hijack the mounted winner', () => {
  harness.unmount()
  const roster = rosterWith()
  const actions = { groupNewPart: async () => ({ switched: [] }), roomProgress: async () => [], groupRelayReplies: async () => [] }
  const parts = { GroupMessage: () => null, EarlierUser: () => null, Shimmer: ({ children }) => children, workPhrase: () => '' }
  const failedContent = [{ type: 'text', text: JSON.stringify({ replies: [{ kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'boom' }] }) }]

  // 1. Newer round mounts first with no seq/range/time metadata (slot 0 initially empty so
  // stateful-react preserves the newer component instance when slot 0 mounts later).
  const firstTree = harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement('div', { 'data-slot': 'older' }),
    harness.React.createElement('div', { 'data-round': 'newer' }, harness.React.createElement(GroupReplies, {
      key: 'newer', sessionId: 'r1', callId: 'c-newer', done: true, content: failedContent, roster, actions, parts,
    })),
  ))
  assert.equal(findAll(firstTree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)

  // 2. An older page prepends later with missing chronology metadata: mount order must NOT let it steal the winner.
  const prependedTree = harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement('div', { 'data-round': 'older' }, harness.React.createElement(GroupReplies, {
      key: 'older-prepended', sessionId: 'r1', callId: 'c-older', done: true, content: failedContent, roster, actions, parts,
    })),
    harness.React.createElement('div', { 'data-round': 'newer' }, harness.React.createElement(GroupReplies, {
      key: 'newer', sessionId: 'r1', callId: 'c-newer', done: true, content: failedContent, roster, actions, parts,
    })),
  ))
  const older = findAll(prependedTree, n => n.props?.['data-round'] === 'older')[0]
  const newer = findAll(prependedTree, n => n.props?.['data-round'] === 'newer')[0]
  assert.equal(findAll(older, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0, 'prepended older round must not steal Start button on initial render')
  assert.equal(findAll(newer, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1, 'already-mounted newer round keeps Start button')

  // 3. With explicit callSeq, commit-phase layout registration lets round 2 suppress round 1 once layout effects settle.
  harness.unmount()
  const renderOrdered = () => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement('div', { key: 'r2', 'data-round': 'r2' }, harness.React.createElement(GroupReplies, {
      sessionId: 'r1', callId: 'c-2', callSeq: 20, turn: 2, done: true, content: failedContent, roster, actions, parts,
    })),
    harness.React.createElement('div', { key: 'r1', 'data-round': 'r1' }, harness.React.createElement(GroupReplies, {
      sessionId: 'r1', callId: 'c-1', callSeq: 10, turn: 1, done: true, content: failedContent, roster, actions, parts,
    })),
  ))
  renderOrdered()
  const orderedTree = renderOrdered()
  const r1Node = findAll(orderedTree, n => n.props?.['data-round'] === 'r1')[0]
  const r2Node = findAll(orderedTree, n => n.props?.['data-round'] === 'r2')[0]
  assert.equal(findAll(r1Node, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0, 'older round must hide recovery buttons once layout effects register newer round')
  assert.equal(findAll(r2Node, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)

  // 4. An aborted/suspended initial mount before commit must NOT leak a ghost winner into groupFailureRounds.
  harness.unmount()
  function Boom() { throw new Error('simulated suspense/error abort') }
  assert.throws(() => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement(GroupReplies, {
      key: 'aborted-mount', sessionId: 'r1', callId: 'c-abort', done: true, content: failedContent, roster, actions, parts,
    }),
    harness.React.createElement(Boom),
  )), /simulated suspense\/error abort/)
  // Retry with a fresh committed mount carrying identical metadata: must still win (no ghost entry).
  const recoveredTree = harness.render(harness.React.createElement(GroupReplies, {
    key: 'committed-mount', sessionId: 'r1', callId: 'c-abort', done: true, content: failedContent, roster, actions, parts,
  }))
  assert.equal(findAll(recoveredTree, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1, 'aborted mount must not leak a lower-order ghost winner')
  assert.equal(findAll(recoveredTree, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)

  // 5. An older inline GroupReplies (range === undefined -> open: true) cannot outrank a newer timestamped ChatRows failure row.
  harness.unmount()
  const olderInline = [{ type: 'text', text: JSON.stringify({ replies: [{ kind: 'failed', botId: 'b2', name: 'Beta', color: 'green', code: 'LOCAL_AGENT_ERROR', text: 'older inline', time: 100 }] }) }]
  const renderMixed = () => harness.render(harness.React.createElement(harness.React.Fragment, null,
    harness.React.createElement('div', { 'data-source': 'inline' }, harness.React.createElement(GroupReplies, {
      sessionId: 'r1', callId: 'c-inline', done: true, content: olderInline, roster, actions, parts,
    })),
    harness.React.createElement('div', { 'data-source': 'chatrows' }, harness.React.createElement(ChatRows, {
      items: [failedItem('f-newer', 500, { roomSeq: 50 })], sessionId: 'r1', roster, actions, clock: false,
    })),
  ))
  renderMixed()
  const mixedTree = renderMixed()
  const inlineNode = findAll(mixedTree, n => n.props?.['data-source'] === 'inline')[0]
  const chatRowsNode = findAll(mixedTree, n => n.props?.['data-source'] === 'chatrows')[0]
  assert.equal(findAll(inlineNode, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 0, 'older inline open:true round must not outrank newer ChatRows failure')
  assert.equal(findAll(chatRowsNode, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1, 'newer timestamped ChatRows failure wins')
})

test('newer archived group part beats an older archived part with a higher part-local turn number and different failure code', () => {
  const olderPartFailure = {
    ...failedItem('f-part-1', 100, { code: 'TIMEOUT', text: 'timed out in part 1' }),
    sessionId: 'r1-part-1',
    turn: 20,
  }
  const newerPartFailure = {
    ...failedItem('f-part-2', 500, { code: 'LOCAL_AGENT_ERROR', text: 'failed in part 2' }),
    sessionId: 'r1-part-2',
    turn: 2,
  }
  const actions = { groupNewPart: async () => ({ switched: [] }), notice: () => {} }

  // 1. With room.ownParts history populated (canonical roster contract) and room on r1-part-3.
  //    Include reversed/member-session room.parts to prove cells.js reads room.ownParts, not room.parts.
  harness.unmount()
  const roomWithHistory = {
    id: 'r1', name: 'Launch', members: ['b1', 'b2'],
    memberSessions: { b1: 'g-b1', b2: 'g-b2' },
    sessionId: 'r1-part-3',
    ownParts: ['r1-part-1', 'r1-part-2'],
    parts: ['g-b1', 'g-b2', 'r1-part-2', 'r1-part-1'],
  }
  const rosterWithHistory = {
    byId: { b2: { id: 'b2', name: 'Beta', color: 'green', failures: { 'g-b2': { code: 'LOCAL_AGENT_ERROR', turn: 2, consecutive: 1 } } } },
    roomsById: { 'r1-part-1': roomWithHistory, 'r1-part-2': roomWithHistory, 'r1-part-3': roomWithHistory },
    prefs: {},
    exchangeTurns: {},
  }
  const tree1 = harness.render(harness.React.createElement(ChatRows, {
    items: [olderPartFailure, newerPartFailure],
    sessionId: 'r1-part-3',
    roster: rosterWithHistory,
    actions,
    clock: false,
  }))
  assert.equal(findAll(tree1, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1, 'part 2 failure (turn 2, LOCAL_AGENT_ERROR) must beat part 1 failure (turn 20, TIMEOUT)')
  assert.equal(findAll(tree1, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)

  // 2. Even without room.parts metadata, chronological part order across rows still beats part-local turn numbers.
  harness.unmount()
  const roomNoParts = {
    id: 'r1', name: 'Launch', members: ['b1', 'b2'],
    memberSessions: { b1: 'g-b1', b2: 'g-b2' },
    sessionId: 'r1-part-3',
  }
  const rosterNoParts = {
    ...rosterWithHistory,
    roomsById: { 'r1-part-1': roomNoParts, 'r1-part-2': roomNoParts, 'r1-part-3': roomNoParts },
  }
  const tree2 = harness.render(harness.React.createElement(ChatRows, {
    items: [olderPartFailure, newerPartFailure],
    sessionId: 'r1-part-3',
    roster: rosterNoParts,
    actions,
    clock: false,
  }))
  assert.equal(findAll(tree2, n => n.props?.['aria-label'] === 'Start a new part for Beta').length, 1)
  assert.equal(findAll(tree2, n => n.props?.['aria-label'] === 'Force a new part for Beta').length, 1)
})

test('compareFailureRank defines a strict weak order across partial metadata so three-way ties never suppress all recovery buttons', () => {
  const a = { partTier: 1, roomSeq: 20, turn: 1, time: 100, at: 0, order: 1 }
  const b = { partTier: 1, roomSeq: undefined, turn: 2, time: 200, at: 0, order: 2 }
  const c = { partTier: 1, roomSeq: 10, turn: 3, time: 300, at: 0, order: 3 }
  const entries = [a, b, c]

  // Antisymmetry + transitivity across all triples (zero cycles).
  for (const x of entries) {
    assert.equal(compareFailureRank(x, x), 0)
    for (const y of entries) {
      assert.equal(Math.sign(compareFailureRank(x, y)) + Math.sign(compareFailureRank(y, x)), 0)
      for (const z of entries) {
        if (compareFailureRank(x, y) > 0 && compareFailureRank(y, z) > 0) {
          assert.ok(compareFailureRank(x, z) > 0, 'compareFailureRank must be strictly transitive')
        }
      }
    }
  }
  // Exactly one unambiguous winner across all entries (no entry beats the winner).
  const winners = entries.filter(self => entries.every(other => other === self || compareFailureRank(other, self) <= 0))
  assert.deepEqual(winners, [c])

  // Strictly monotonic structural coordinates (turn / roomSeq) beat optional or skewed wall-clock time.
  const olderClocked = { partTier: 1, roomSeq: 4, rangeTo: 5, callSeq: 10, turn: 1, open: false, time: 1700000010000, at: 0, order: 1 }
  const newerUntimed = { partTier: 1, roomSeq: 9, rangeTo: 10, callSeq: 20, turn: 2, open: true, time: undefined, at: 0, order: 2 }
  const newerSkewed = { partTier: 1, roomSeq: 9, rangeTo: 10, callSeq: 20, turn: 2, open: true, time: 1700000000000, at: 0, order: 2 }
  assert.ok(compareFailureRank(newerUntimed, olderClocked) > 0, 'newer round without wall-clock time must outrank older timestamped round')
  assert.ok(compareFailureRank(newerSkewed, olderClocked) > 0, 'newer round with backward clock skew must outrank older round')
})
