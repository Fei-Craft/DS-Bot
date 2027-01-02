// The Side App window's protocol with the team window, and the coordinator that keeps
// the panel's state there: only the panel's own actions may cross, every request carries
// the number of the window it comes from so a late one is refused, only plain data
// crosses, and a window that goes away leaves the panel to the team window again.
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { registerHooks } from 'node:module'
import { dirname, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import React from 'react'
import { createElement as h } from 'react'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))
const { MAX_ACTION_ARGS, isPanelAction, isLocalPanelAction, panelActionNames, serializable, runPanelAction, createRemoteBrowserShow, remoteActions, receivePanel } = await import('../ui/src/side-app-protocol.js')
const state = await import('../ui/src/side-app-window-state.js')
const { sideAppSnapshot, SideAppCoordinator } = await import('../ui/src/side-app-coordinator.js')

const flush = () => React.act(async () => {
  for (let i = 0; i < 6; i += 1) await Promise.resolve()
  await new Promise(done => setTimeout(done, 0))
})

// --- the two lists follow the panel's own code -------------------------------------------

// The actions the panel and its workspace views call: everything `browser-pane.js` and
// `right-panel.js` import, minus the two modules they take pure helpers from.
function panelActions() {
  const roots = ['ds-bot/src/client/browser-pane.js', 'app/ui/src/right-panel.js', 'app/ui/src/side-app.js']
  const helperOnly = /(?:^|\/)(cells|btw)\.js$/
  const seen = new Set()
  const queue = [...roots]
  const names = new Set()
  while (queue.length > 0) {
    const file = queue.shift()
    if (seen.has(file)) continue
    seen.add(file)
    const text = readFileSync(resolve(repoDir, file), 'utf8')
    for (const match of text.matchAll(/\bactions\??\.([A-Za-z][A-Za-z0-9]{1,40})\b/g)) names.add(match[1])
    for (const match of text.matchAll(/(?:from|import)\s*\(?\s*'(\.[^']+)'/g)) {
      const spec = match[1]
      if (/(^|\/)(dsh-primitives|settings-entry|settings-pages)\.js$/.test(spec)) continue
      const next = resolve(dirname(resolve(repoDir, file)), spec)
      if (!existsSync(next) || helperOnly.test(next.replaceAll('\\', '/'))) continue
      if (!seen.has(next)) queue.push(next)
    }
  }
  return names
}

test('every action the panel calls is forwarded or answered by the window itself', () => {
  const called = panelActions()
  const { forwarded, local } = panelActionNames()
  assert.deepEqual(forwarded.filter(name => !called.has(name)), [], 'forwarded but nothing calls it')
  assert.deepEqual(local.filter(name => !called.has(name)), [], 'listed as local but nothing calls it')
  assert.deepEqual([...called].filter(name => !forwarded.includes(name) && !local.includes(name)), [], 'the panel calls it and neither list has it')
  assert.deepEqual(forwarded.filter(name => local.includes(name)), [], 'a name cannot be in both lists')
  assert.equal(isPanelAction('closePanel'), true)
  assert.equal(isPanelAction('browserShow'), true)
  assert.equal(isPanelAction('signInEntry'), false)
  assert.equal(isLocalPanelAction('browserShow'), false)
})

// --- plain data ----------------------------------------------------------------------------

test('only plain data crosses: functions and cycles are left out, shared values stay in both', () => {
  const shared = { id: 'b1' }
  const value = { keep: 1, run: () => {}, mark: Symbol('x'), when: new Date('2026-01-02T03:04:05.000Z'), shared, list: [1, () => {}, shared] }
  value.self = value
  const out = serializable(value)
  assert.deepEqual(Object.keys(out).sort(), ['keep', 'list', 'shared', 'when'])
  assert.equal(out.when, '2026-01-02T03:04:05.000Z')
  assert.deepEqual(out.list, [1, { id: 'b1' }])
  assert.notEqual(out.shared, shared, 'the bridge copies')
  assert.equal(serializable(undefined), undefined)
})

// --- the team window runs what the page asks for ---------------------------------------------

test('an action runs only for the window that is open now, and only when it may cross', () => {
  const ran = []
  const actions = { closePanel: () => { ran.push('closePanel'); return 'closed' }, secret: () => 'never' }
  assert.equal(runPanelAction(actions, { generation: 3, name: 'closePanel', args: [] }, 3), 'closed')
  assert.deepEqual(ran, ['closePanel'])
  for (const request of [
    { generation: 2, name: 'closePanel', args: [] }, // a window that is gone
    { generation: 3, name: 'secret', args: [] }, // not the panel's
    { generation: 3, name: 'missing', args: [] }, // the team window has no such action
    { generation: 3, name: 'closePanel', args: 'x' },
    { generation: 3, name: 'closePanel', args: new Array(MAX_ACTION_ARGS + 1).fill(0) },
    undefined,
  ]) {
    assert.throws(() => runPanelAction(actions, request, 3))
  }
  assert.throws(() => runPanelAction(actions, { generation: 3, name: 'closePanel', args: [] }, null))
  assert.deepEqual(ran, ['closePanel'], 'nothing else ran')
})

// --- the page's side of the bridge ------------------------------------------------------------

test('ready replays snapshots and feed in arrival order for this window only', async () => {
  const bridge = fakeBridge()
  const seen = []
  const taking = receivePanel(bridge, message => seen.push(message))
  const snapshot = { pane: { id: 'b1' } }
  const feed = { event: 'terminal', data: { chunk: 'x' } }
  bridge.emit(5, snapshot)
  bridge.emit(5, feed)
  bridge.emit(4, { event: 'lost' })
  assert.deepEqual(seen, [])
  const off = await taking
  off()
  assert.deepEqual(seen, [snapshot, feed])
})

function fakeBridge({ ready = { generation: 5 } } = {}) {
  const listeners = new Set()
  const placed = []
  const acted = []
  return {
    acted,
    placed,
    emit: (generation, message) => { for (const listener of [...listeners]) listener(generation, message) },
    ready: async () => ready,
    onSnapshot: (listener) => { listeners.add(listener); return () => { listeners.delete(listener) } },
    act: (name, args) => { acted.push([name, args]); return Promise.resolve('ok') },
    placeView: (tabId, rect, visible) => { placed.push([tabId, rect, visible]); return Promise.resolve(true) },
  }
}

test('the page takes snapshots once it knows its number, and drops another window\'s', async () => {
  const bridge = fakeBridge()
  let answer
  bridge.ready = () => new Promise(done => { answer = done })
  const seen = []
  const taking = receivePanel(bridge, message => seen.push(message))
  // A snapshot that arrives before the answer to ready() waits for it.
  bridge.emit(5, { pane: { id: 'b1' } })
  assert.deepEqual(seen, [], 'nothing is taken before the window answers')
  answer({ generation: 5 })
  const off = await taking
  assert.deepEqual(seen, [{ pane: { id: 'b1' } }])
  bridge.emit(4, { pane: { id: 'old' } })
  bridge.emit(5, { pane: { id: 'b2' } })
  assert.deepEqual(seen.map(message => message.pane.id), ['b1', 'b2'])
  off()
  bridge.emit(5, { pane: { id: 'b3' } })
  assert.equal(seen.length, 2)

  // A window the main process does not know stops listening and says so.
  const stranger = fakeBridge({ ready: {} })
  let snapped = 0
  await assert.rejects(() => receivePanel(stranger, () => { snapped += 1 }), /Missing Side App window/)
  stranger.emit(5, { pane: { id: 'b1' } })
  assert.equal(snapped, 0)
})

test('the page\'s actions are the team window\'s by name, with its own for what cannot cross', async () => {
  const bridge = fakeBridge()
  const notices = []
  const actions = remoteActions(bridge, ['closePanel', 'draftInsert', 'signInEntry', 'browserShow'], { files: true, terminal: false }, (text, tone) => notices.push([text, tone]))
  // Only the panel's own actions exist; what the window answers itself is its own.
  assert.deepEqual(Object.keys(actions).sort(), ['browserShow', 'canOpenFiles', 'canOpenRightStart', 'canOpenTerminal', 'canSignIn', 'closeOverlay', 'closePanel', 'draftInsert', 'notice', 'reportError'])
  assert.equal(actions.canOpenFiles(), true)
  assert.equal(actions.canOpenRightStart(), false)
  assert.equal(actions.openRightStart, undefined)
  assert.equal(actions.canOpenTerminal(), false)
  assert.equal(actions.canSignIn(), false)
  assert.equal(actions.signInEntry, undefined)

  assert.equal(await actions.draftInsert('s1', 'text'), 'ok')
  assert.deepEqual(bridge.acted, [['draftInsert', ['s1', 'text']]])
  // There is no conversation and no dialog here, so closing "the overlay" closes the panel.
  await actions.closeOverlay()
  assert.deepEqual(bridge.acted.at(-1), ['closePanel', []])

  // Fire-and-forget closeOverlay catches rejections via notify like every other remote action.
  const failingBridge = fakeBridge()
  failingBridge.act = () => Promise.reject(new Error('team window reloading'))
  const failNotices = []
  const failingActions = remoteActions(failingBridge, ['closePanel'], { files: false, terminal: false }, (text, tone) => failNotices.push([text, tone]))
  failingActions.closeOverlay()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.deepEqual(failNotices, [['team window reloading', 'error']])

  actions.notice('Copied', { tone: 'good' })
  actions.reportError(new Error('nope'))
  assert.deepEqual(notices, [['Copied', 'good'], ['nope', 'error']])
})

test('the Bot browser view is opened by the team window, then placed here, and one tab is never drawn twice', async () => {
  const bridge = fakeBridge()
  const actions = remoteActions(bridge, [], { files: false, terminal: false }, () => {})
  const box = { left: 0, top: 52, width: 400, height: 300 }
  // The wake is an action the team window is allowed to run, with the tab hidden.
  assert.deepEqual(runPanelAction(
    { browserShow: (tabId, rect) => ({ tabId, rect }) },
    { generation: 1, name: 'browserShow', args: ['T1', null] },
    1,
  ), { tabId: 'T1', rect: null })
  await actions.browserShow('T1', box)
  assert.deepEqual(bridge.acted, [['browserShow', ['T1', null]]])
  assert.deepEqual(bridge.placed, [['T1', box, true]])
  // A second tab takes the first one's place away, and the team window opens that tab too.
  await actions.browserShow('T2', box)
  assert.deepEqual(bridge.acted.at(-1), ['browserShow', ['T2', null]])
  assert.deepEqual(bridge.placed.at(-2), ['T1', null, false])
  assert.deepEqual(bridge.placed.at(-1), ['T2', box, true])
  // The same tab only moves: a missing box hides it, and the team window is not asked again.
  const acted = bridge.acted.length
  await actions.browserShow('T2', null)
  assert.equal(bridge.acted.length, acted)
  assert.deepEqual(bridge.placed.at(-1), ['T2', null, false])
  // No tab is shown: the one that was up is hidden, and the team window hides its own too.
  await actions.browserShow(null)
  assert.deepEqual(bridge.placed.at(-1), ['T2', null, false])
  assert.deepEqual(bridge.acted.at(-1), ['browserShow', [null, null]])
})

test('updated action capabilities and names do not drop the shown browser tab', async () => {
  const bridge = fakeBridge()
  const notify = () => {}
  const browserShow = createRemoteBrowserShow(bridge, notify)
  const first = remoteActions(bridge, ['draftInsert'], { files: false, terminal: false }, notify, browserShow)
  const box = { left: 0, top: 52, width: 400, height: 300 }
  await first.browserShow('T1', box)
  const updated = remoteActions(bridge, ['closePanel'], { files: true, terminal: false }, notify, browserShow)
  assert.equal(updated.canOpenFiles(), true)
  assert.equal(updated.draftInsert, undefined)
  await updated.browserShow('T2', box)
  await updated.browserShow(null)
  assert.deepEqual(bridge.placed, [['T1', box, true], ['T1', null, false], ['T2', box, true], ['T2', null, false]])
})

test('a browser tab is placed at the newest box after the team window opens it, and a left tab is not placed', async () => {
  const bridge = fakeBridge()
  const waits = []
  bridge.act = (name, args) => {
    bridge.acted.push([name, args])
    return new Promise(done => { waits.push(() => done('ok')) })
  }
  const actions = remoteActions(bridge, [], { files: false, terminal: false }, () => {})
  const box = { left: 0, top: 52, width: 400, height: 300 }
  const next = { left: 2, top: 52, width: 420, height: 280 }
  const opening = actions.browserShow('T1', box)
  assert.deepEqual(bridge.acted, [['browserShow', ['T1', null]]])
  assert.deepEqual(bridge.placed, [], 'nothing is placed before the team window has the view')
  // A resize while that open is in flight moves the view and does not open the tab again.
  const resized = actions.browserShow('T1', next)
  assert.equal(bridge.acted.length, 1)
  assert.deepEqual(bridge.placed, [['T1', next, true]])
  waits.shift()()
  await opening
  await resized
  assert.deepEqual(bridge.placed.at(-1), ['T1', next, true], 'the open places the newest box')

  // Leaving the tab before its open finishes does not place it afterwards.
  const leaving = actions.browserShow('T2', box)
  assert.deepEqual(bridge.placed.at(-1), ['T1', null, false])
  const hiding = actions.browserShow(null)
  assert.deepEqual(bridge.placed.at(-1), ['T2', null, false])
  assert.deepEqual(bridge.acted.at(-1), ['browserShow', [null, null]])
  const placed = bridge.placed.length
  while (waits.length > 0) waits.shift()()
  await leaving
  await hiding
  assert.equal(bridge.placed.length, placed, 'the abandoned tab is not placed once its open finishes')
})

test('a browser open that fails is reported and not placed, and the next show tries again', async () => {
  const bridge = fakeBridge()
  let fail = true
  bridge.act = (name, args) => {
    bridge.acted.push([name, args])
    return fail ? Promise.reject(new Error('asleep')) : Promise.resolve('ok')
  }
  const notices = []
  const actions = remoteActions(bridge, [], { files: false, terminal: false }, (text, tone) => notices.push([text, tone]))
  const box = { left: 0, top: 52, width: 400, height: 300 }
  await actions.browserShow('T1', box)
  assert.deepEqual(bridge.placed, [])
  assert.deepEqual(notices, [['asleep', 'error']])
  fail = false
  await actions.browserShow('T1', box)
  assert.deepEqual(bridge.acted, [['browserShow', ['T1', null]], ['browserShow', ['T1', null]]])
  assert.deepEqual(bridge.placed, [['T1', box, true]])
})

test('a stale browserShow resolution after hide and reopen cannot wedge opened or block retry', async () => {
  const bridge = fakeBridge()
  const deferred = []
  bridge.act = (name, args) => {
    bridge.acted.push([name, args])
    if (args[0] === null) return Promise.resolve('ok')
    return new Promise((resolve, reject) => { deferred.push({ resolve, reject }) })
  }
  const notices = []
  const actions = remoteActions(bridge, [], { files: false, terminal: false }, (text, tone) => notices.push([text, tone]))
  const r1 = { left: 0, top: 0, width: 300, height: 200 }
  const r2 = { left: 0, top: 0, width: 360, height: 240 }
  const r3 = { left: 0, top: 0, width: 400, height: 260 }

  const p1 = actions.browserShow('A', r1)
  await actions.browserShow(null, null)
  const p2 = actions.browserShow('A', r2)
  assert.equal(deferred.length, 2)

  // Request #1 resolves late after Request #2 superseded it: must NOT place or mark opened = 'A'.
  deferred[0].resolve('ok')
  await p1
  assert.deepEqual(bridge.placed, [['A', null, false]], 'stale resolution must not place view')

  // Request #2 fails: opened stays null, so a subsequent resize retries browserShow('A', null).
  deferred[1].reject(new Error('retry me'))
  await p2
  assert.deepEqual(notices, [['retry me', 'error']])

  const p3 = actions.browserShow('A', r3)
  assert.equal(deferred.length, 3, 'resize after failed open retries browserShow instead of taking the fast path')
  deferred[2].resolve('ok')
  await p3
  assert.deepEqual(bridge.placed.at(-1), ['A', r3, true])
})

test('the shared window theme sets the platform for Side App styles', async (t) => {
  installMiniDom()
  t.mock.getter(globalThis, 'navigator', () => window.navigator)
  globalThis.matchMedia = () => ({ matches: false, addEventListener() {} })
  t.after(() => { delete globalThis.matchMedia })
  document.head.append = document.head.appendChild
  document.body.toggleAttribute = () => {}
  // Desktop CI installs only app dependencies. Shared client modules must use the renderer’s React.
  const react = import.meta.resolve('react')
  const hooks = registerHooks({
    resolve(specifier, context, nextResolve) {
      return specifier === 'react' ? { url: react, shortCircuit: true } : nextResolve(specifier, context)
    },
  })
  t.after(() => hooks.deregister())
  const { useTheme } = await import('../ui/src/window-appearance.js')
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  function Theme() {
    useTheme({}, null, {}, 0)
    return null
  }
  for (const [platform, os] of [['MacIntel', 'macos'], ['Win32', 'windows']]) {
    window.navigator.platform = platform
    const root = createRoot(document.createElement('div'))
    try {
      await React.act(async () => { root.render(h(Theme)) })
      assert.equal(document.body.dataset.btOs, os)
    } finally {
      await React.act(async () => { root.unmount() })
      delete window.navigator.platform
    }
  }
})

// --- the coordinator -------------------------------------------------------------------------

const botRoster = { byId: { b1: { id: 'b1', sessionId: 's1', parts: ['s1'] } }, roomsById: {}, prefs: { sideAppLayout: 'window' }, browser: true }

function team({ ui = {}, roster = botRoster } = {}) {
  const state = {
    ui: { details: 'b1', view: 'details', rightPanel: { tab: 'files', tabs: ['files'] }, fileTabs: { b1: [{ key: 'reader\0tag\0a.md', app: 'reader' }] }, ...ui },
    roster,
    sessions: {
      ids: ['s1', 's2', 's9'],
      byId: { s1: { id: 's1' }, s2: { id: 's2' }, s9: { id: 's9' } },
      projectionsBySession: {
        s1: { values: { todos: ['keep'] } },
        s9: { values: { todos: ['other bot'] } },
      },
    },
    status: new Map([['s1', { running: true }]]),
    activity: {}, work: {}, computer: {}, tabs: {}, pages: {}, holds: {},
    shown: 's1', surface: 'bot', registryVersion: 7,
  }
  const feed = {
    listeners: new Set(),
    on(listener) { this.listeners.add(listener); return () => { this.listeners.delete(listener) } },
    emit(event, data) { for (const listener of [...this.listeners]) listener(event, data) },
  }
  const ran = []
  const notices = []
  const actions = {
    ran,
    notices,
    closePanel: () => { ran.push(['closePanel']); state.ui = { ...state.ui, details: null, rightPanel: null }; return 'closed' },
    notice: (text, options) => { notices.push([text, options]) },
    canOpenFiles: () => true,
    canOpenTerminal: () => false,
  }
  return {
    state,
    feed,
    chat: feed,
    actions,
    now: () => ({
      pane: { id: 'b1', view: state.ui.view },
      roster: state.roster,
      sessions: state.sessions,
      status: state.status,
      activity: state.activity,
      work: state.work,
      computer: state.computer,
      tabs: state.tabs,
      pages: state.pages,
      holds: state.holds,
      ui: state.ui,
      shown: state.shown,
      surface: state.surface,
      registryVersion: state.registryVersion,
      actions,
      language: 'zh-CN',
    }),
    hooks: {
      // Each hook reads the state as it stands, so a test can change it between renders.
      useUi: () => state.ui,
      useRoster: () => state.roster,
      useSessions: () => state.sessions,
      useSessionStatus: () => state.status,
      useActivity: () => state.activity,
      useWork: () => state.work,
      useComputer: () => state.computer,
      useBrowserTabs: () => state.tabs,
      useBrowserPages: () => state.pages,
      useBrowserHolds: () => state.holds,
      useShown: () => state.shown,
      useSurface: () => state.surface,
      useRegistry: () => state.registryVersion,
    },
  }
}

test('a snapshot carries the panel, its subject\'s sessions, and the workspace beside it', () => {
  installMiniDom()
  const now = team()
  const snapshot = sideAppSnapshot(now.now())
  assert.deepEqual(snapshot.pane, { id: 'b1', view: 'details' })
  assert.equal(snapshot.tab, 'files')
  assert.equal(snapshot.sessionId, 's1')
  assert.equal(snapshot.language, 'zh-CN')
  assert.equal(snapshot.registryVersion, 7)
  assert.deepEqual(snapshot.capabilities, { files: true, terminal: false })
  // The panel's part and the parts beside it, never the rest of the team.
  assert.deepEqual(snapshot.sources.sessions.ids, ['s1'])
  assert.deepEqual(Object.keys(snapshot.sources.sessions.projectionsBySession), ['s1'])
  assert.deepEqual(snapshot.sources.status, [['s1', { running: true }]])
  assert.equal(snapshot.fileTabs.length, 1)
  assert.equal(snapshot.browserId, null, 'a Bot chat has its own browser')
  assert.ok(snapshot.names.includes('closePanel'))
})

test('workspace refresh reaches the detached renderer on the same generation', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team({ ui: { details: 'b1', view: 'workspace', rightPanel: { tab: 'files' } } })
    const props = { team: now, actions: now.actions }
    await view.render(props)
    const first = main.sent.at(-1)
    await view.render({ ...props, refreshNonce: 1 })
    assert.equal(main.sent.at(-1).generation, first.generation)
    assert.equal(first.payload.refreshNonce, 0)
    assert.equal(main.sent.at(-1).payload.refreshNonce, 1)
    assert.equal(main.opened.length, 1)
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('a Classic session keeps the browser strip the team window gives it', () => {
  installMiniDom()
  const now = team({ ui: { details: 'classic', view: 'workspace' }, roster: { byId: {}, roomsById: {}, prefs: {}, browser: true } })
  now.state.surface = 'agent'
  const snapshot = sideAppSnapshot(now.now())
  assert.equal(snapshot.browserId, 'classic')
  assert.deepEqual(snapshot.sources.sessions.ids, [])
})

function fakeMainBridge() {
  const ready = new Set()
  const action = new Set()
  const closed = new Set()
  const sent = []
  const opened = []
  const answers = []
  let nextGeneration = 1
  let lastOpenedGeneration = 0
  let failOpens = 0
  let throwOpens = 0
  let closeCalls = 0
  return {
    sent,
    opened,
    answers,
    open: () => {
      opened.push(true)
      if (throwOpens > 0) { throwOpens -= 1; throw new Error('open threw') }
      if (failOpens > 0) { failOpens -= 1; return Promise.reject(new Error('open failed')) }
      const generation = nextGeneration
      nextGeneration += 1
      lastOpenedGeneration = generation
      return Promise.resolve(generation)
    },
    send: (message) => { sent.push(message); return true },
    onReady: (fn) => { ready.add(fn); return () => ready.delete(fn) },
    onAction: (fn) => { action.add(fn); return () => action.delete(fn) },
    onClosed: (fn) => { closed.add(fn); return () => closed.delete(fn) },
    answer: (id, result) => { answers.push([id, result]); return Promise.resolve(true) },
    close: () => { closeCalls += 1; for (const fn of [...closed]) fn({ reason: 'closed', generation: lastOpenedGeneration || 1 }) },
    closeCalls: () => closeCalls,
    emitClosed: (message) => { for (const fn of [...closed]) fn(message) },
    userClose: () => { for (const fn of [...closed]) fn({ reason: 'user-closed', generation: lastOpenedGeneration || 1 }) },
    crash: () => { for (const fn of [...closed]) fn({ reason: 'crash', generation: lastOpenedGeneration || 1 }) },
    failNextOpen: () => { failOpens += 1 },
    throwNextOpen: () => { throwOpens += 1 },
    // What the main process tells the team window; each one changes state, so each is
    // delivered inside its own act.
    ready: (generation) => { for (const fn of [...ready]) fn({ generation }) },
    act: (request) => { for (const fn of [...action]) fn(request) },
  }
}

function mount() {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  return {
    async render(props) {
      await React.act(async () => { root.render(h(SideAppCoordinator, props)) })
      await flush()
    },
    async tell(run) {
      await React.act(async () => { run() })
      await flush()
    },
    async unmount() {
      await React.act(async () => { root.unmount() })
      await flush()
    },
  }
}

test('the panel moves to its own window in window mode, and the team window says so', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 1, 'the window opens for a panel whose layout asks for it')
    assert.equal(state.sideAppWindowOpen(), true, 'so the team window draws no second panel')

    await view.tell(() => main.ready(1))
    assert.ok(main.sent.length > 0, 'the page gets what it missed while it loaded')
    assert.equal(main.sent.at(-1).generation, 1)
    assert.equal(main.sent.at(-1).payload.pane.id, 'b1')

    // What the panel does in its own window runs the team window's action, and the page
    // gets its answer back.
    await view.tell(() => main.act({ id: 7, generation: 1, name: 'closePanel', args: [] }))
    assert.deepEqual(now.actions.ran, [['closePanel']])
    assert.deepEqual(main.answers, [[7, { ok: true, value: 'closed' }]])

    // A request from a window that is gone is refused, and the page is told why.
    await view.tell(() => main.act({ id: 8, generation: 0, name: 'closePanel', args: [] }))
    assert.deepEqual(now.actions.ran, [['closePanel']], 'nothing else ran')
    assert.equal(main.answers.at(-1)[0], 8)
    assert.equal(main.answers.at(-1)[1].ok, false)

    await view.unmount()
    assert.equal(state.sideAppWindowOpen(), false)
  } finally {
    delete globalThis.dsBotApp
  }
})

test('a window the user closes closes the current panel instead of falling back to the team window', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    await view.tell(() => main.ready(1))
    assert.equal(state.sideAppWindowOpen(), true)

    // The user closed that window (the window's X, or the system did).
    await view.tell(() => main.userClose())
    assert.deepEqual(now.actions.ran, [['closePanel']], 'the panel is closed with the window')
    assert.equal(now.state.ui.details, null, 'the team window does not draw the panel again')
    assert.equal(state.sideAppWindowOpen(), false)
    assert.equal(main.opened.length, 1, 'and no other window opens for it')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('an active plugin workspace tab keeps the panel in the team window instead of being dropped', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team({ ui: { details: 'b1', view: 'workspace', rightPanel: { tab: 'plugin:notes', tabs: ['files', 'plugin:notes'] } } })
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 0, 'no separate window opens for a plugin tab it cannot render')
    assert.equal(state.sideAppWindowOpen(), false, 'the team window keeps drawing the plugin tab')
    assert.equal(now.state.ui.rightPanel.tab, 'plugin:notes')

    // Switch to a built-in tab: the separate window opens; switching back to the plugin tab brings it home.
    now.state.ui = { ...now.state.ui, rightPanel: { tab: 'files', tabs: ['files', 'plugin:notes'] } }
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 1)
    assert.equal(state.sideAppWindowOpen(), true)

    now.state.ui = { ...now.state.ui, rightPanel: { tab: 'plugin:notes', tabs: ['files', 'plugin:notes'] } }
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.closeCalls(), 1, 'the separate window closes for the plugin tab')
    assert.equal(state.sideAppWindowOpen(), false)
    assert.equal(now.state.ui.details, 'b1', 'the panel itself is not closed')
    assert.equal(now.state.ui.rightPanel.tab, 'plugin:notes', 'the plugin tab stays selected in the team window')

    // Switching away from workspace (e.g. to Details or Browser) reopens the separate window
    // even though ui.rightPanel.tab still remembers the last workspace tab 'plugin:notes'.
    now.state.ui = { ...now.state.ui, view: 'details' }
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 2, 'non-workspace view reopens the separate window despite plugin rightPanel.tab')
    assert.equal(state.sideAppWindowOpen(), true)
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('a layout change closes the window without closing the panel', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    await view.tell(() => main.ready(1))
    assert.equal(state.sideAppWindowOpen(), true)

    now.state.roster = { ...now.state.roster, prefs: { ...now.state.roster.prefs, sideAppLayout: 'sidebar' } }
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.closeCalls(), 1, 'the coordinator closes the window itself')
    assert.equal(state.sideAppWindowOpen(), false)
    assert.equal(now.state.ui.details, 'b1', 'the panel stays open in the team window')
    assert.deepEqual(now.actions.ran, [], 'the panel is not closed')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('a crashed window falls back to the team window with a retry notice that opens it again', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    await view.tell(() => main.ready(1))

    await view.tell(() => main.crash())
    assert.equal(state.sideAppWindowOpen(), false, 'the team window draws the panel again')
    assert.equal(now.state.ui.details, 'b1', 'the panel stays in the team window')
    assert.equal(now.actions.notices.length, 1)
    const [text, options] = now.actions.notices[0]
    assert.equal(text, 'The Side App window closed unexpectedly. The panel is back in the main window.')
    assert.equal(options.tone, 'warn')
    assert.equal(options.action.label, 'Try again')
    assert.equal(main.opened.length, 1)

    await view.tell(() => options.action.run())
    assert.equal(main.opened.length, 2, 'the retry opens the window again')
    await view.tell(() => main.ready(2))
    assert.equal(state.sideAppWindowOpen(), true)
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('an open that fails keeps the panel and offers a retry that opens the window', async () => {
  const main = fakeMainBridge()
  main.failNextOpen()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 1)
    assert.equal(state.sideAppWindowOpen(), false)
    assert.equal(now.state.ui.details, 'b1', 'the panel stays in the team window')
    assert.equal(now.actions.notices.length, 1)
    const [text, options] = now.actions.notices[0]
    assert.equal(text, 'The Side App window could not be opened. The panel stays in the main window.')
    assert.equal(options.tone, 'warn')
    assert.equal(options.action.label, 'Try again')

    await view.tell(() => options.action.run())
    assert.equal(main.opened.length, 2, 'the retry opens the window again')
    await view.tell(() => main.ready(1))
    assert.equal(state.sideAppWindowOpen(), true)
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('a synchronous open failure also keeps the panel and offers a retry', async () => {
  const main = fakeMainBridge()
  main.throwNextOpen()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    assert.equal(now.actions.notices.length, 1)
    assert.equal(now.actions.notices[0][0], 'The Side App window could not be opened. The panel stays in the main window.')
    assert.equal(state.sideAppWindowOpen(), false)
    await view.tell(() => now.actions.notices[0][1].action.run())
    assert.equal(main.opened.length, 2)
    await view.tell(() => main.ready(1))
    assert.equal(state.sideAppWindowOpen(), true)
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('without the desktop bridge the panel stays where the team window draws it', async () => {
  delete globalThis.dsBotApp
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    assert.equal(state.sideAppWindowOpen(), false)
  } finally {
    await view.unmount()
  }
})

test('switching window-mode sessions while open is in flight keeps the reused window', async () => {
  const main = fakeMainBridge()
  let releaseOpen
  main.open = () => {
    main.opened.push(true)
    return new Promise((resolve) => { releaseOpen = resolve })
  }
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team({
      roster: {
        byId: {
          b1: { id: 'b1', sessionId: 's1', parts: ['s1'] },
          b2: { id: 'b2', sessionId: 's2', parts: ['s2'] },
        },
        roomsById: {},
        prefs: { sideAppLayout: 'window' },
        browser: true,
      },
    })
    await view.render({ team: now, actions: now.actions })
    assert.equal(typeof releaseOpen, 'function', 'the window open is still in flight')
    assert.equal(main.opened.length, 1)
    now.state.ui = { ...now.state.ui, details: 'b2' }
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 1, 'an in-flight open is not started again')
    assert.equal(main.closeCalls(), 0, 'the reused window is not closed')
    releaseOpen(1)
    await view.tell(() => {})
    assert.equal(main.closeCalls(), 0, 'the first open resolving does not close the window')
    assert.equal(state.sideAppWindowOpen(), true)
    await view.tell(() => main.ready(1))
    assert.equal(main.sent.at(-1).payload.pane.id, 'b2')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('sidebar session switches do not close a window that is not open', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team({
      roster: {
        byId: {
          b1: { id: 'b1', sessionId: 's1', parts: ['s1'] },
          b2: { id: 'b2', sessionId: 's2', parts: ['s2'] },
        },
        roomsById: {},
        prefs: { sideAppLayout: 'sidebar' },
        browser: true,
      },
    })
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.opened.length, 0)
    assert.equal(main.closeCalls(), 0)
    now.state.ui = { ...now.state.ui, details: 'b2' }
    await view.render({ team: now, actions: now.actions })
    assert.equal(main.closeCalls(), 0, 'sidebar mode does not send close on session change')
    assert.equal(main.opened.length, 0)
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('late ready cannot take over a replacement window before or after open resolves', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    const props = { team: now, actions: now.actions }
    await view.render(props)
    now.state.roster = { ...botRoster, prefs: { sideAppLayout: 'sidebar' } }
    await view.render(props)
    let resolveOpen
    main.open = () => new Promise(resolve => { resolveOpen = resolve })
    now.state.roster = botRoster
    await view.render(props)
    main.sent.length = 0
    await view.tell(() => main.ready(1))
    assert.equal(state.sideAppWindowOpen(), false)
    await view.tell(() => resolveOpen(2))
    assert.equal(main.sent.at(-1).generation, 2)
    await view.tell(() => main.ready(1))
    now.feed.emit('hello', {})
    assert.deepEqual([...new Set(main.sent.map(message => message.generation))], [2])
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('a late closed event from an old window does not drop the new window', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    await view.tell(() => main.ready(1))
    assert.equal(state.sideAppWindowOpen(), true)

    now.state.roster = { ...now.state.roster, prefs: { ...now.state.roster.prefs, sideAppLayout: 'sidebar' } }
    await view.render({ team: now, actions: now.actions })
    assert.equal(state.sideAppWindowOpen(), false)

    now.state.roster = { ...now.state.roster, prefs: { ...now.state.roster.prefs, sideAppLayout: 'window' } }
    await view.render({ team: now, actions: now.actions })
    await view.tell(() => main.ready(2))
    assert.equal(state.sideAppWindowOpen(), true)
    assert.equal(main.opened.length, 2)

    await view.tell(() => main.emitClosed({ reason: 'closed', generation: 1 }))
    assert.equal(state.sideAppWindowOpen(), true, 'a stale closed event does not drop the new window')
    await view.tell(() => main.emitClosed({ reason: 'user-closed', generation: 1 }))
    assert.equal(state.sideAppWindowOpen(), true, 'a late user-closed from the old window does not close the new one')
    assert.deepEqual(now.actions.ran, [], 'a stale user-closed does not close the panel')
    await view.tell(() => main.emitClosed({ reason: 'crash', generation: 1 }))
    assert.equal(state.sideAppWindowOpen(), true, 'a late crash from the old window does not reset the new one')
    assert.equal(now.actions.notices.length, 0, 'a stale crash does not warn about the live window')
    await view.tell(() => main.act({ id: 9, generation: 2, name: 'closePanel', args: [] }))
    assert.equal(main.answers.at(-1)[1].ok, true, 'the new window still answers actions')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('an open that resolves after the panel leaves window mode does not stay open', async () => {
  const main = fakeMainBridge()
  let releaseOpen
  main.open = () => new Promise((resolve) => { releaseOpen = resolve })
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    assert.equal(typeof releaseOpen, 'function', 'the window open is still in flight')
    assert.equal(state.sideAppWindowOpen(), false)
    now.state.roster = { ...now.state.roster, prefs: { ...now.state.roster.prefs, sideAppLayout: 'sidebar' } }
    await view.render({ team: now, actions: now.actions })
    releaseOpen(3)
    await view.tell(() => {})
    assert.equal(state.sideAppWindowOpen(), false, 'a late open does not leave the window up')
    assert.ok(main.closeCalls() >= 1, 'the in-flight window is closed')
    assert.equal(now.state.ui.details, 'b1', 'the panel stays in the team window')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('a window left open by a reloaded team window is closed when it is no longer wanted', async () => {
  const main = fakeMainBridge()
  main.state = async () => ({ open: true, generation: 9 })
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team({ roster: { ...botRoster, prefs: { sideAppLayout: 'sidebar' } } })
    await view.render({ team: now, actions: now.actions })
    assert.equal(state.sideAppWindowOpen(), false)
    assert.ok(main.closeCalls() >= 1, 'the leftover window is closed')
    assert.equal(main.opened.length, 0, 'sidebar mode does not open another window')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('terminal output crosses only while the workspace holds a terminal tab', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const view = mount()
  try {
    const now = team()
    await view.render({ team: now, actions: now.actions })
    await view.tell(() => main.ready(1))
    const before = main.sent.length
    now.feed.emit('hello', { resumed: true })
    now.feed.emit('workspace-changed', { root: '/w' })
    now.feed.emit('terminal', { id: 't1', chunk: 'x' })
    now.feed.emit('message', { text: 'not for the workspace' })
    assert.deepEqual(main.sent.slice(before).map(message => message.payload.event), ['hello', 'workspace-changed'], 'no terminal tab is open')

    // With the terminal tab open its output follows.
    now.state.ui = { ...now.state.ui, rightPanel: { tab: 'terminal', tabs: ['files', 'terminal'] } }
    await view.render({ team: now, actions: now.actions })
    const mark = main.sent.length
    now.feed.emit('terminal', { id: 't1', chunk: 'x' })
    now.feed.emit('terminal-exit', { id: 't1', code: 0, end: 3 })
    now.feed.emit('message', { text: 'still not for the workspace' })
    assert.deepEqual(main.sent.slice(mark).map(message => message.payload.event), ['terminal', 'terminal-exit'])
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('SideAppCoordinator bridges close-terminal command and closes an open() that resolves after unmount', async () => {
  const main = fakeMainBridge()
  let releaseOpen
  main.open = () => {
    main.opened.push(true)
    return new Promise((resolve) => { releaseOpen = resolve })
  }
  globalThis.dsBotApp = { sideApp: main }
  const closeActiveTerminalRef = { current: null }
  const view = mount()
  try {
    const now = team({ ui: { details: 'b1', view: 'workspace', rightPanel: { tab: 'terminal', tabs: ['terminal'] } } })
    await view.render({ team: now, actions: now.actions, closeActiveTerminalRef })
    assert.equal(typeof releaseOpen, 'function')
    assert.equal(closeActiveTerminalRef.current, null, 'ref is unset before window opens')

    // Unmount while open() is still in flight: late resolution closes the orphaned window and leaves state false.
    await view.unmount()
    releaseOpen(1)
    await flush()
    assert.equal(state.sideAppWindowOpen(), false, 'late open after unmount must not set sideAppWindowOpen true')
    assert.equal(main.closeCalls(), 1, 'late open after unmount closes the orphaned window')

    // Remount with normal open: closeActiveTerminalRef only intercepts once Side App is ready
    // and showing the workspace terminal tab, flushing any pending coalesced snapshot first.
    const main2 = fakeMainBridge()
    globalThis.dsBotApp = { sideApp: main2 }
    const view2 = mount()
    try {
      await view2.render({ team: now, actions: now.actions, closeActiveTerminalRef })
      assert.equal(typeof closeActiveTerminalRef.current, 'function')
      assert.equal(closeActiveTerminalRef.current(), undefined, 'must not swallow Cmd/Ctrl+W before Side App reports ready')

      await view2.tell(() => main2.ready(1))
      // Switch to files tab: closeRemoteTerminal must return undefined rather than swallowing close.
      now.state.ui = { ...now.state.ui, rightPanel: { tab: 'files', tabs: ['files', 'terminal'] } }
      await view2.render({ team: now, actions: now.actions, closeActiveTerminalRef })
      assert.equal(closeActiveTerminalRef.current(), undefined, 'non-terminal workspace tab must not be intercepted')

      // Switch back to terminal tab: coalesced 60ms snapshot is flushed before sending close-terminal.
      const beforeSwitch = main2.sent.length
      now.state.ui = { ...now.state.ui, rightPanel: { tab: 'terminal', tabs: ['files', 'terminal'] } }
      await view2.render({ team: now, actions: now.actions, closeActiveTerminalRef })
      assert.equal(closeActiveTerminalRef.current(), 'closed-subtab')
      const trailing = main2.sent.slice(beforeSwitch)
      assert.ok(trailing.length >= 2, 'pending snapshot is flushed before close-terminal')
      assert.equal(trailing.at(-2).payload.tab, 'terminal')
      assert.deepEqual(trailing.at(-1), {
        generation: 1,
        payload: { command: 'close-terminal', subjectId: 'b1', expectedKey: 'ws:terminal', sessionId: 's1' },
      })
      await view2.unmount()
      assert.equal(closeActiveTerminalRef.current, null, 'unmount clears the terminal close delegate')
    } finally {
      await view2.unmount()
    }
  } finally {
    delete globalThis.dsBotApp
  }
})

test('SideAppCoordinator bridges close-panel-tab for detached worker tabs and ignores side chats', async () => {
  const main = fakeMainBridge()
  globalThis.dsBotApp = { sideApp: main }
  const closeActivePanelTabRef = { current: null }
  const view = mount()
  try {
    const now = team({ ui: { details: 'b1', view: 'worker', worker: 'w1', rightPanel: { tab: 'files', tabs: ['files'] } } })
    await view.render({ team: now, actions: now.actions, closeActivePanelTabRef })
    assert.equal(typeof closeActivePanelTabRef.current, 'function')
    assert.equal(closeActivePanelTabRef.current('worker:w1'), false, 'must not swallow File -> Close before Side App reports ready')

    await view.tell(() => main.ready(1))
    const beforeClose = main.sent.length
    now.state.ui = { ...now.state.ui, worker: 'w2' }
    await view.render({ team: now, actions: now.actions, closeActivePanelTabRef })
    assert.equal(closeActivePanelTabRef.current('worker:w2'), true)
    const trailing = main.sent.slice(beforeClose)
    assert.ok(trailing.length >= 2, 'pending snapshot is flushed before close-panel-tab')
    assert.equal(trailing.at(-2).payload.pane.worker, 'w2')
    assert.deepEqual(trailing.at(-1), { generation: 1, payload: { command: 'close-panel-tab', subjectId: 'b1', expectedKey: 'worker:w2' } })

    // Keyless, side-chat, or mismatched-subject requests are rejected and send nothing.
    const mark = main.sent.length
    assert.equal(closeActivePanelTabRef.current(), false)
    assert.equal(closeActivePanelTabRef.current('side:side-1', 'b1'), false)
    assert.equal(closeActivePanelTabRef.current('worker:w2', 'other-bot'), false)
    assert.equal(main.sent.length, mark)

    // Detached browser tab includes explicit `browser:<tab>` and subject id.
    now.state.ui = { ...now.state.ui, view: 'browser', worker: null }
    await view.render({ team: now, actions: now.actions, closeActivePanelTabRef })
    assert.equal(closeActivePanelTabRef.current('browser:t1', 'b1'), true)
    assert.deepEqual(main.sent.at(-1), { generation: 1, payload: { command: 'close-panel-tab', subjectId: 'b1', expectedKey: 'browser:t1' } })

    // Detached side chats stay non-destructive and do not route through close-panel-tab.
    now.state.ui = { ...now.state.ui, view: 'side', side: 'side-1' }
    await view.render({ team: now, actions: now.actions, closeActivePanelTabRef })
    assert.equal(closeActivePanelTabRef.current('side:side-1', 'b1'), false)
    assert.equal(closeActivePanelTabRef.current(), false)

    await view.unmount()
    assert.equal(closeActivePanelTabRef.current, null, 'unmount clears the panel-tab close delegate')
  } finally {
    await view.unmount()
    delete globalThis.dsBotApp
  }
})

test('remote close-panel-tab receiver never deletes a still-rendered side chat when browser close races snapshot commit', async () => {
  const { handleRemoteClosePanelTab } = await import('../ui/src/side-app-shortcuts.js')
  const calls = []
  const actions = {
    closeSideChat: id => calls.push(['closeSideChat', id]),
    browserCloseTab: (owner, tab) => calls.push(['browserCloseTab', owner, tab]),
    closePanel: () => calls.push(['closePanel']),
    closeWorkspaceTab: tab => calls.push(['closeWorkspaceTab', tab]),
    closeWorker: (subject, worker) => calls.push(['closeWorker', subject, worker]),
  }
  // Rendered strip still shows side:s1 while the latest received snapshot already switched to browser:t1.
  const renderedState = {
    pane: { id: 'b1', view: 'side', side: 's1' },
    roster: { byId: { b1: { id: 'b1' } } },
    sources: { tabs: { b1: { active: 't1', ids: ['t1'] } } },
  }
  const latestState = {
    pane: { id: 'b1', view: 'browser' },
    roster: { byId: { b1: { id: 'b1' } } },
    sources: { tabs: { b1: { active: 't1', ids: ['t1'] } } },
  }
  // Mirrors PanelStrip's closeActive when activeTab is still side:s1 (closing it deletes the chat).
  const staleStripClose = (expectedKey, expectedSubject) => {
    if (expectedSubject !== undefined && expectedSubject !== 'b1') return false
    if (expectedKey !== undefined && expectedKey !== 'side:s1') return false
    actions.closeSideChat('s1')
    return true
  }

  // Browser close command arrives before the browser snapshot commits to the strip:
  // strip rejects key mismatch, fallback closes browser:t1 explicitly, side chat is untouched.
  assert.equal(handleRemoteClosePanelTab({
    message: { command: 'close-panel-tab', subjectId: 'b1', expectedKey: 'browser:t1' },
    latestState,
    renderedState,
    actions,
    closeActivePanelTab: staleStripClose,
  }), true)
  assert.deepEqual(calls, [['browserCloseTab', 'b1', 't1']])

  // Keyless, side:*, or mismatched-subject remote commands are ignored completely.
  calls.length = 0
  assert.equal(handleRemoteClosePanelTab({
    message: { command: 'close-panel-tab', subjectId: 'b1' },
    latestState,
    renderedState,
    actions,
    closeActivePanelTab: staleStripClose,
  }), false)
  assert.equal(handleRemoteClosePanelTab({
    message: { command: 'close-panel-tab', subjectId: 'b1', expectedKey: 'side:s1' },
    latestState,
    renderedState,
    actions,
    closeActivePanelTab: staleStripClose,
  }), false)
  assert.equal(handleRemoteClosePanelTab({
    message: { command: 'close-panel-tab', subjectId: 'b2', expectedKey: 'browser:t1' },
    latestState,
    renderedState,
    actions,
    closeActivePanelTab: staleStripClose,
  }), false)
  assert.deepEqual(calls, [])
})

test('remote close-terminal receiver guards subject/session so switching sessions never closes previous session terminal sub-tabs', async () => {
  const { handleRemoteCloseTerminal } = await import('../ui/src/side-app-shortcuts.js')
  const calls = []
  const actions = {
    closeWorkspaceTab: tab => calls.push(['closeWorkspaceTab', tab]),
  }
  const renderedState = {
    pane: { id: 'b1', view: 'workspace' },
    sessionId: 's-b1',
    panel: { tab: 'terminal', tabs: ['files', 'terminal'] },
  }
  const latestState = {
    pane: { id: 'b2', view: 'workspace' },
    sessionId: 's-b2',
    panel: { tab: 'terminal', tabs: ['files', 'terminal'] },
  }

  // Bot A's terminal sub-tabs are still rendered while latest snapshot + command target Bot B:
  // closeActiveTerminal MUST NOT run on Bot A; strip rejects subject mismatch and fallback closes Bot B's workspace terminal tab.
  assert.equal(handleRemoteCloseTerminal({
    message: { command: 'close-terminal', subjectId: 'b2', expectedKey: 'ws:terminal', sessionId: 's-b2' },
    latestState,
    renderedState,
    actions,
    closeActiveTerminal: sid => { calls.push(['closeActiveTerminal', sid]); return 'closed-subtab' },
    closeActivePanelTab: (key, subjectId) => {
      if (subjectId !== 'b1') return false
      calls.push(['strip', key, subjectId])
      return true
    },
  }), true)
  assert.deepEqual(calls, [['closeWorkspaceTab', 'terminal']])

  // When rendered state matches subject + session, closeActiveTerminal closes the sub-tab cleanly.
  calls.length = 0
  assert.equal(handleRemoteCloseTerminal({
    message: { command: 'close-terminal', subjectId: 'b2', expectedKey: 'ws:terminal', sessionId: 's-b2' },
    latestState,
    renderedState: latestState,
    actions,
    closeActiveTerminal: sid => { calls.push(['closeActiveTerminal', sid]); return 'closed-subtab' },
    closeActivePanelTab: () => { calls.push(['strip']); return true },
  }), true)
  assert.deepEqual(calls, [['closeActiveTerminal', 's-b2']])

  // Missing subject, missing/wrong key, or stale subject command is ignored completely.
  calls.length = 0
  assert.equal(handleRemoteCloseTerminal({
    message: { command: 'close-terminal' },
    latestState,
    renderedState: latestState,
    actions,
    closeActiveTerminal: () => { calls.push(['closeActiveTerminal']); return 'closed-subtab' },
  }), false)
  assert.equal(handleRemoteCloseTerminal({
    message: { command: 'close-terminal', subjectId: 'b2', expectedKey: 'ws:files', sessionId: 's-b2' },
    latestState,
    renderedState: latestState,
    actions,
    closeActiveTerminal: () => { calls.push(['closeActiveTerminal']); return 'closed-subtab' },
  }), false)
  assert.equal(handleRemoteCloseTerminal({
    message: { command: 'close-terminal', subjectId: 'b1', expectedKey: 'ws:terminal', sessionId: 's-b1' },
    latestState,
    renderedState,
    actions,
    closeActiveTerminal: () => { calls.push(['closeActiveTerminal']); return 'closed-subtab' },
  }), false)
  assert.deepEqual(calls, [])
})
