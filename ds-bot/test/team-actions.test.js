import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createTeamStore } from '../src/client/team-core/store.js'
import { registerSideApp } from '../src/client/side-apps.js'
import { createSource } from '../src/client/sources.js'
import { sectionFoldWrites, teamActions } from '../src/client/team-actions.js'

// The requests the actions send, and how many of them read the team again after.
function bench() {
  const sent = []
  let pulls = 0
  const call = async (name, body) => { sent.push([name, body]); return { ok: name } }
  const after = promise => promise.then((value) => { pulls++; return value })
  const ui = createSource({ settings: null, menu: 'open', palette: null, newChat: null })
  const actions = teamActions({ call, after, partFor: id => id, roster: createSource({}), ui })
  return { actions, sent, ui, pulls: () => pulls }
}

test('Worker replies on LAN HTTP still have distinct request IDs without crypto.randomUUID', async () => {
  const { actions, sent } = bench()
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, 'crypto')
  Object.defineProperty(globalThis, 'crypto', { value: {}, configurable: true })
  try {
    await actions.sendWorker('bot', 'worker', 'answer', 1, 'room')
    await actions.sendWorker('bot', 'worker', 'follow-up', 2, 'room')
  } finally {
    if (descriptor) Object.defineProperty(globalThis, 'crypto', descriptor)
    else delete globalThis.crypto
  }
  assert.ok(sent[0][1].requestId)
  assert.notEqual(sent[0][1].requestId, sent[1][1].requestId)
  assert.equal(sent[1][1].roomId, 'room')
})

test('rapid section folds save in order, keeping the latest intent visible until it settles', async () => {
  const roster = createSource({ sections: [{ id: 'one', name: 'One' }, { id: 'two', name: 'Two' }], revision: 1 })
  const ui = createSource({})
  const writes = [Promise.withResolvers(), Promise.withResolvers()]
  const sent = []
  const foldWrites = sectionFoldWrites()
  const actions = teamActions({
    roster, ui,
    call: (name, body) => { sent.push([name, body]); return writes[sent.length - 1].promise },
    after: () => assert.fail('folding should not pull the roster again'),
    foldWrites,
  })
  const first = actions.saveSection({ id: 'one', collapsed: true })
  const second = actions.saveSection({ id: 'one', collapsed: false })
  assert.deepEqual(ui.getSnapshot().sectionFolds, { one: false })
  await Promise.resolve()
  assert.deepEqual(sent, [['section-save', { id: 'one', collapsed: true, withRevision: true }]])

  const latestSections = [{ id: 'one', name: 'Renamed' }, { id: 'two', name: 'Two', collapsed: true }]
  roster.set({ sections: latestSections, revision: 2 })
  writes[0].resolve({ section: { id: 'one', name: 'One', collapsed: true }, revision: 3 })
  await first
  assert.deepEqual(ui.getSnapshot().sectionFolds, { one: false })
  assert.deepEqual(sent[1], ['section-save', { id: 'one', collapsed: false, withRevision: true }])
  writes[1].reject(new Error('save failed'))
  await assert.rejects(second, /save failed/)
  assert.deepEqual(ui.getSnapshot().sectionFolds, {})
  assert.deepEqual(roster.getSnapshot(), {
    sections: [{ id: 'one', name: 'Renamed', collapsed: true }, latestSections[1]], revision: 2,
  })
  assert.deepEqual(foldWrites.reconcile(latestSections, 2), roster.getSnapshot().sections)
  assert.equal(foldWrites.reconcile(latestSections, 3), latestSections)
})

test('section edits other than a standalone fold still refresh the roster', async () => {
  const { actions, sent, pulls } = bench()
  await actions.saveSection({})
  await actions.saveSection({ id: 'one', name: 'Renamed', collapsed: true })
  await actions.saveSection({ id: 'one', color: null })
  assert.deepEqual(sent, [
    ['section-save', {}],
    ['section-save', { id: 'one', name: 'Renamed', collapsed: true }],
    ['section-save', { id: 'one', color: null }],
  ])
  assert.equal(pulls(), 3)
})

test('ChatGPT uses only account endpoints, never provider keys or relay credentials', async () => {
  const { actions, sent } = bench()
  await actions.chatgpt()
  await actions.chatgptSignIn({ consent: true })
  await actions.chatgptCancel()
  await actions.chatgptSignOut()
  await actions.chatgptModels()
  assert.deepEqual(sent, [
    ['chatgpt', undefined],
    ['chatgpt-sign-in', { consent: true }],
    ['chatgpt-cancel', undefined],
    ['chatgpt-sign-out', undefined],
    ['chatgpt-models', undefined],
  ])
})

test('every window reaches the host model providers, and key changes read the team again', async () => {
  const { actions, sent, pulls } = bench()
  await actions.providers()
  await actions.setProviderKey('deepseek-official', 'sk-test-ok')
  await actions.setProviderKey('deepseek-official', null)
  await actions.addProvider({ provider: 'router', key: 'k' })
  await actions.providerModels({ baseURL: 'https://gateway.example/v1', api: 'openai-completions', key: '' })
  await actions.testProvider({ provider: 'router', model: 'm1' })
  await actions.removeProvider('router')
  assert.deepEqual(sent, [
    ['providers', undefined],
    ['provider-key', { provider: 'deepseek-official', value: 'sk-test-ok' }],
    ['provider-key', { provider: 'deepseek-official', value: null }],
    ['provider-add', { provider: 'router', key: 'k' }],
    ['provider-models', { baseURL: 'https://gateway.example/v1', api: 'openai-completions', key: '' }],
    ['provider-test', { provider: 'router', model: 'm1' }],
    ['provider-remove', { provider: 'router' }],
  ])
  // Reads (the list, model discovery and connection tests) leave the team as it is.
  assert.equal(pulls(), 4)
})

test('capability choices send the channel mode and refresh the roster after saving', async () => {
  const { actions, sent, pulls } = bench()
  await actions.setBotCapability('chief', 'echo', true)
  await actions.setBotCapability('chief', 'echo', true, 'catalog')
  await actions.setBotCapability('chief', 'echo', false)
  assert.deepEqual(sent, [
    ['bot-capability', { botId: 'chief', name: 'echo', attached: true, mode: 'always' }],
    ['bot-capability', { botId: 'chief', name: 'echo', attached: true, mode: 'catalog' }],
    ['bot-capability', { botId: 'chief', name: 'echo', attached: false, mode: 'always' }],
  ])
  assert.equal(pulls(), 3)
})

test('Retry after a failed turn asks the host to resume the Bot, with nothing but its id', async () => {
  const { actions, sent, pulls } = bench()
  await actions.resume('chief')
  assert.deepEqual(sent, [['resume', { botId: 'chief' }]])
  assert.equal(pulls(), 1)
})

test('openModels opens DS Bot settings on the Models page and closes the menus', () => {
  const { actions, ui } = bench()
  actions.openModels()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'models', id: null })
  assert.equal(ui.getSnapshot().menu, null)
  // Without a destination Settings opens on its front page, the input.
  actions.openSettings()
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null })
})

test('openSettings({ reopen: true }) uses a monotonic session across close and reopen', () => {
  const { actions, ui } = bench()
  actions.openSettings('overview', null, { reopen: true })
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null, session: 1 })
  actions.closeSettings()
  assert.equal(ui.getSnapshot().settings, null)
  // Reopening during the linger exit window must still receive a fresh key.
  actions.openSettings('overview', null, { reopen: true })
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null, session: 2 })
  actions.openSettings('models')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'models', id: null, session: 2 })
  actions.closeSettings()
  actions.openSettings('overview')
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null })
  ui.set(state => ({ ...state, settings: { page: 'overview', id: null, session: 5 } }))
  actions.openSettings('overview', null, { reopen: true })
  assert.deepEqual(ui.getSnapshot().settings, { page: 'overview', id: null, session: 6 })
})

test('the details status line asks the host for one Bot\'s current part', async () => {
  const { actions, sent, pulls } = bench()
  await actions.runStats('chief')
  assert.deepEqual(sent, [['run-stats', { botId: 'chief' }]])
  // A read: it does not pull the whole team again.
  assert.equal(pulls(), 0)
})

test('computerAppAnswer refreshes team state and approval island stays mutually exclusive with goal panels (#1623)', async () => {
  const { actions, sent, ui, pulls } = bench()
  await actions.computerAppAnswer('ask-1', 'once')
  assert.deepEqual(sent, [['computer-app-answer', { id: 'ask-1', answer: 'once' }]])
  assert.equal(pulls(), 1)
  actions.composeGoal('r1')
  assert.equal(ui.getSnapshot().goalCompose, 'r1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
  actions.toggleApproval('r1')
  assert.equal(ui.getSnapshot().approvalOpen, 'r1')
  assert.equal(ui.getSnapshot().goalOpen, null)
  assert.equal(ui.getSnapshot().goalCompose, null)
  actions.toggleGoal('r1')
  assert.equal(ui.getSnapshot().goalOpen, 'r1')
  assert.equal(ui.getSnapshot().approvalOpen, null)
})

// A card from an earlier part reopens only after the host proves it again for that part.
function sideAppBench(call, initialUi = {}, options = {}) {
  const roster = createSource({ byId: { bot1: { id: 'bot1' }, bot2: { id: 'bot2' } }, roomsById: {}, sideChats: {} })
  const ui = createSource({ details: null, view: 'details', fileTabs: {}, fileTab: null, panelYield: false, ...initialUi })
  const actions = teamActions({ call, after: promise => promise, partFor: id => id, roster, ui, panelFolded: () => false, ...options })
  return { actions, ui, roster }
}
const card = { v: 1, app: 'reader', sessionId: 'old-part', workspaceTag: 'tag', displayPath: 'docs/a.md' }

test('a reopened card asks the host to prove its own conversation before the tab takes focus', async () => {
  const sent = []
  const { actions, ui } = sideAppBench(async (name, body) => { sent.push([name, body]); return { ok: true } })
  await actions.openSideApp('bot1', card, { reopen: true })
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], 'side-app-open')
  assert.deepEqual(JSON.parse(JSON.stringify(sent[0][1])), { app: 'reader', sessionId: 'old-part', file: { app: 'reader', displayPath: 'docs/a.md', workspaceTag: 'tag' } })
  assert.equal(ui.getSnapshot().view, 'reader')
})

test('a refused reopen leaves the panel and its tabs exactly as they were', async () => {
  const refuse = async () => { throw Object.assign(new Error('The working folder changed'), { code: 'bot/workspace-changed' }) }
  const { actions, ui } = sideAppBench(refuse)
  const before = ui.getSnapshot()
  await assert.rejects(actions.openSideApp('bot1', card, { reopen: true }), { code: 'bot/workspace-changed' })
  assert.equal(ui.getSnapshot(), before, 'no tab was added or focused')
})

test('a live open and a reader link do not wait on the extra check', async () => {
  const sent = []
  const { actions } = sideAppBench(async (name) => { sent.push(name); return {} })
  await actions.openSideApp('bot1', card, { auto: true })
  await actions.openSideApp('bot1', { ...card, displayPath: 'docs/b.md' })
  assert.deepEqual(sent, [])
})
test('closing the last document restores the collapsed panel after switching between file apps', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  const canvas = await actions.openSideApp('bot1', { ...card, app: 'canvas', displayPath: 'docs/demo.html' })

  actions.closeSideAppTab('bot1', canvas.key)
  assert.equal(ui.getSnapshot().view, 'reader')
  assert.equal(ui.getSnapshot().fileTab, reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, null)
  assert.equal(ui.getSnapshot().fileTab, null)
})

test('closing a document opened on top of details restores the selected details tab', async () => {
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'details', tab: 'permissions' })
  const reader = await actions.openSideApp('bot1', card)

  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, 'bot1')
  assert.equal(ui.getSnapshot().view, 'details')
  assert.equal(ui.getSnapshot().tab, 'permissions')
})

test('a saved document reopened from workspace restores the workspace panel when closed', async () => {
  const rightPanel = { tabs: ['files'], tab: 'files' }
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'workspace', rightPanel })
  const reader = await actions.openSideApp('bot1', card)

  actions.setPanelView('workspace')
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'workspace')
  assert.equal(ui.getSnapshot().rightPanel, rightPanel)
})

for (const view of ['details', 'browser']) {
  test(`reactivating a document from ${view} replaces its previous workspace origin`, async () => {
    const rightPanel = { tabs: ['files'], tab: 'files' }
    const { actions, ui } = sideAppBench(async () => ({}),
      { details: 'bot1', view: 'workspace', rightPanel }, { hasOpenBrowserTabs: () => true })
    const reader = await actions.openSideApp('bot1', card)
    if (view === 'details') actions.showDetails('bot1', 'permissions')
    else actions.setPanelView(view)

    actions.activateSideApp('bot1', reader.key)
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().view, view)
    assert.equal(ui.getSnapshot().tab, view === 'details' ? 'permissions' : null)
  })
}

for (const view of ['workspace', 'browser', 'side', 'plugin:notes']) {
  test(`reactivating a document after following another Bot retains its ${view} origin`, async t => {
    if (view === 'plugin:notes') t.after(registerSideApp({ id: view }))
    const rightPanel = { tabs: ['files'], tab: 'files' }
    const { actions, ui, roster } = sideAppBench(async () => ({}),
      { details: 'bot1', view, rightPanel }, { hasOpenBrowserTabs: id => id === 'bot1' })
    if (view === 'side') {
      roster.set(state => ({ ...state, sideChats: { bot1: [{ id: 'side1' }] } }))
      actions.openSideChat('bot1', 'side1')
    }
    const reader = await actions.openSideApp('bot1', card)
    actions.followPanel('bot2')
    assert.equal(ui.getSnapshot().view, 'details')
    actions.followPanel('bot1')
    assert.equal(ui.getSnapshot().view, 'details')

    actions.activateSideApp('bot1', reader.key)
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().view, view)
    if (view === 'side') assert.equal(ui.getSnapshot().side, 'side1')
    assert.equal(ui.getSnapshot().rightPanel, rightPanel)
  })
}

test('a plugin removed while following another Bot is not restored on document close', async t => {
  const view = 'plugin:removed'
  const dispose = registerSideApp({ id: view })
  t.after(dispose)
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view })
  const reader = await actions.openSideApp('bot1', card)
  actions.followPanel('bot2')
  dispose()
  actions.followPanel('bot1')
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'details')
})

for (const tab of [null, 'permissions']) {
  test(`an explicit Details visit (${tab ?? 'overview'}) after following another Bot replaces the prior origin`, async () => {
    const { actions, ui } = sideAppBench(async () => ({}),
      { details: 'bot1', view: 'workspace', rightPanel: { tabs: ['files'], tab: 'files' } })
    const reader = await actions.openSideApp('bot1', card)
    actions.followPanel('bot2')
    actions.followPanel('bot1')
    actions.showDetails('bot1', tab)

    actions.activateSideApp('bot1', reader.key)
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().view, 'details')
    assert.equal(ui.getSnapshot().tab, tab)
  })
}

test('closing an identically keyed document in another conversation preserves the active file', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  const background = await actions.openSideApp('bot2', { ...card, sessionId: 'another-part' }, { auto: true })
  assert.equal(background.key, reader.key)

  actions.closeSideAppTab('bot2', background.key)
  assert.equal(ui.getSnapshot().details, 'bot1')
  assert.equal(ui.getSnapshot().view, 'reader')
  assert.equal(ui.getSnapshot().fileTab, reader.key)
})

test('a document does not inherit another conversation’s details tab', async () => {
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot2', view: 'details', tab: 'permissions' })
  const reader = await actions.openSideApp('bot1', card)

  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, 'bot1')
  assert.equal(ui.getSnapshot().view, 'details')
  assert.equal(ui.getSnapshot().tab, null)
})

test('switching away from a temporary document does not open the next conversation panel', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  actions.followPanel('bot2')
  assert.equal(ui.getSnapshot().details, null)
  actions.followPanel('bot1')
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, null)
})

test('matching document keys in two conversations retain independent origins', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const a = await actions.openSideApp('bot1', card)
  const b = await actions.openSideApp('bot2', { ...card, sessionId: 'bot2-part' }, { auto: true })
  assert.equal(a.key, b.key)
  actions.followPanel('bot2')
  assert.equal(ui.getSnapshot().details, 'bot2')
  actions.closeSideAppTab('bot2', b.key)
  assert.equal(ui.getSnapshot().details, null)
  actions.activateSideApp('bot1', a.key)
  actions.closeSideAppTab('bot1', a.key)
  assert.equal(ui.getSnapshot().details, null)
})

test('a document opened in another conversation does not inherit a temporary panel', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const a = await actions.openSideApp('bot1', card)
  const b = await actions.openSideApp('bot2', { ...card, sessionId: 'bot2-part' })
  actions.closeSideAppTab('bot2', b.key)
  assert.equal(ui.getSnapshot().details, null)
  actions.activateSideApp('bot1', a.key)
  actions.closeSideAppTab('bot1', a.key)
  assert.equal(ui.getSnapshot().details, null)
})

test('a temporary document keeps its origin when reactivated after an explicit details visit', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  actions.showDetails('bot1')
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, null)
})

test('closing a temporary document preserves a Workspace terminal opened afterward', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  const rightPanel = { tabs: ['files', 'terminal'], tab: 'terminal' }
  ui.set(state => ({ ...state, rightPanel }))
  actions.setPanelView('workspace')
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'workspace')
  assert.equal(ui.getSnapshot().rightPanel, rightPanel)
})

test('closing a temporary document preserves a live Workspace opened in the background', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  const rightPanel = { tabs: ['terminal'], tab: 'terminal' }
  ui.set(state => ({ ...state, rightPanel }))
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'workspace')
  assert.equal(ui.getSnapshot().rightPanel, rightPanel)
})

test('a retained browser is restored only after an explicit visit from a temporary document', async () => {
  for (const [selected, owner] of [[false, 'bot1'], [true, 'bot1'], [true, 'bot2'], [true, null]]) {
    const { actions, ui } = sideAppBench(async () => ({}), {}, { hasOpenBrowserTabs: id => id === owner })
    const reader = await actions.openSideApp('bot1', card)
    if (selected) {
      actions.setPanelView('browser')
      actions.activateSideApp('bot1', reader.key)
    }
    actions.closeSideAppTab('bot1', reader.key)
    const restored = selected && owner === 'bot1'
    assert.equal(ui.getSnapshot().details, restored ? 'bot1' : null)
    assert.equal(ui.getSnapshot().view, restored ? 'browser' : 'details')
  }
})

test('Escape discards the old details origin but keeps the document available', async () => {
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'details' })
  const reader = await actions.openSideApp('bot1', card)
  actions.closeOverlay()
  assert.equal(ui.getSnapshot().fileTab, null)
  actions.activateSideApp('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'reader')
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, null)
})

for (const close of ['Escape', 'toggle', 'follow', 'classic']) {
  test(`after closing a temporary panel via ${close}, a reopened document restores fresh Details`, async () => {
    const { actions, ui } = sideAppBench(async () => ({}), { rightPanel: null })
    const reader = await actions.openSideApp('bot1', card)
    if (close === 'Escape') actions.closeOverlay()
    else if (close === 'toggle') {
      actions.showDetails('bot1')
      actions.toggleDetails('bot1')
    } else actions.followPanel(close === 'classic' ? 'outside' : 'bot2')
    assert.equal(ui.getSnapshot().details, null)
    actions.showDetails('bot1', 'permissions')
    actions.activateSideApp('bot1', reader.key)
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().details, 'bot1')
    assert.equal(ui.getSnapshot().tab, 'permissions')
  })
}

test('Classic has no Details fallback when the original workspace disappeared', async () => {
  for (const browser of [true, false]) {
    const { actions, ui } = sideAppBench(async () => ({}), {
      details: 'classic', view: 'workspace', rightPanel: { tabs: ['files'] },
    }, { hasOpenBrowserTabs: id => browser && id === 'classic' })
    const reader = await actions.openSideApp('classic', card)
    ui.set(state => ({ ...state, rightPanel: null }))
    actions.closeSideAppTab('classic', reader.key)
    assert.equal(ui.getSnapshot().details, browser ? 'classic' : null)
    if (browser) assert.equal(ui.getSnapshot().view, 'browser')
  }
})

test('closing a temporary document only restores an explicitly selected live Side Chat', async () => {
  for (const selected of [true, false]) {
    const { actions, ui, roster } = sideAppBench(async () => ({}))
    const reader = await actions.openSideApp('bot1', card)
    roster.set(state => ({ ...state, sideChats: { bot1: [{ id: 'side1' }] } }))
    if (selected) {
      actions.openSideChat('bot1', 'side1')
      actions.activateSideApp('bot1', reader.key)
    }
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().view, selected ? 'side' : 'details')
    assert.equal(ui.getSnapshot().side, selected ? 'side1' : null)
  }
})

test('closing the final document never restores an emptied browser', async () => {
  let open = true
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'browser' }, {
    hasOpenBrowserTabs: id => id === 'bot1' && open,
  })
  const reader = await actions.openSideApp('bot1', card)
  open = false
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'details')
  assert.equal(ui.getSnapshot().details, 'bot1')
})

test('closing the final document still restores a browser with tabs', async () => {
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'browser' }, {
    hasOpenBrowserTabs: id => id === 'bot1',
  })
  const reader = await actions.openSideApp('bot1', card)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'browser')
})

test('closing the entire panel clears its document origin before a later activation', async () => {
  const { actions, ui } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  actions.closePanel()
  actions.showDetails('bot1', 'permissions')
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, 'bot1')
  assert.equal(ui.getSnapshot().view, 'details')
  assert.equal(ui.getSnapshot().tab, 'permissions')
})

test('a selected sibling closed during a temporary document falls back to a surviving workspace', async () => {
  const { actions, ui, roster } = sideAppBench(async () => ({}))
  const reader = await actions.openSideApp('bot1', card)
  roster.set(state => ({ ...state, sideChats: { bot1: [{ id: 'side1' }] } }))
  actions.openSideChat('bot1', 'side1')
  actions.activateSideApp('bot1', reader.key)
  roster.set(state => ({ ...state, sideChats: { bot1: [] } }))
  const rightPanel = { tabs: ['terminal'], tab: 'terminal' }
  ui.set(state => ({ ...state, rightPanel }))
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().view, 'workspace')
  assert.equal(ui.getSnapshot().rightPanel, rightPanel)
})

test('draftInsert targets the current part through partFor', () => {
  const ui = createSource({ draft: null })
  const actions = teamActions({
    call: async () => ({}), after: promise => promise,
    partFor: id => (id === 'old-part' ? 'current-part' : id),
    roster: createSource({}), ui,
  })
  actions.draftInsert('old-part', ' revise this ')
  assert.equal(ui.getSnapshot().draft.sessionId, 'current-part')
  assert.equal(ui.getSnapshot().draft.text, ' revise this ')
})

test('dismissing an inbox over a document keeps its original panel', async () => {
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'details', tab: 'permissions' })
  const reader = await actions.openSideApp('bot1', card)
  actions.openInbox()
  actions.closeOverlay()
  assert.equal(ui.getSnapshot().fileTab, reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().tab, 'permissions')
})

test('reopening from a surface that cleared the panel forgets the old Details tab', async () => {
  const { actions, ui } = sideAppBench(async () => ({}), { details: 'bot1', view: 'details', tab: 'permissions' })
  const reader = await actions.openSideApp('bot1', card)
  ui.set(state => ({ ...state, details: null, view: 'details', rightPanel: null, tab: null }))
  actions.activateSideApp('bot1', reader.key)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, null)
})

test('a temporary document remembers an explicit browser visit after another sibling closes', async () => {
  for (const alive of [true, false]) {
    const { actions, ui } = sideAppBench(async () => ({}), {}, { hasOpenBrowserTabs: () => alive })
    const reader = await actions.openSideApp('bot1', card)
    actions.setPanelView('browser')
    actions.activateSideApp('bot1', reader.key)
    ui.set(state => ({ ...state, rightPanel: { tabs: ['files'], tab: 'files' } }))
    actions.setPanelView('workspace')
    actions.activateSideApp('bot1', reader.key)
    ui.set(state => ({ ...state, rightPanel: null }))
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().details, alive ? 'bot1' : null)
    if (alive) assert.equal(ui.getSnapshot().view, 'browser')
  }
})

test('a temporary workspace may still collapse when the lazy builder filters every raw tab', async () => {
  for (const visited of [false, true]) {
    const { actions, ui } = sideAppBench(async () => ({}), {}, { hasOpenBrowserTabs: () => true })
    const reader = await actions.openSideApp('bot1', card)
    if (visited) {
      actions.setPanelView('browser')
      actions.activateSideApp('bot1', reader.key)
    }
    const tabs = ['plugin:gone', 'preview:gone', 'changes']
    ui.set(state => ({ ...state, rightPanel: { tabs, tab: tabs[0] } }))
    actions.setPanelView('workspace')
    actions.activateSideApp('bot1', reader.key)
    actions.closeSideAppTab('bot1', reader.key)
    assert.equal(ui.getSnapshot().view, 'workspace')
    assert.equal(ui.getSnapshot().collapseEmptyTabs === tabs, !visited)
  }
})

test('leaving a restored workspace consumes the pending collapse even with the same tabs', () => {
  for (const exit of ['browser', 'follow', 'close']) {
    const tabs = ['plugin:gone']
    const { ui } = createTeamStore({ extraUi: { details: 'bot1', view: 'workspace', rightPanel: { tabs }, collapseEmptyTabs: tabs } })
    const { actions } = sideAppBench(async () => ({}), {}, { ui })
    if (exit === 'browser') actions.setPanelView('browser')
    if (exit === 'follow') actions.followPanel('bot2')
    if (exit === 'close') actions.closePanel()
    ui.set(state => ({ ...state, details: 'bot1', view: 'workspace', rightPanel: { tabs } }))
    assert.equal(ui.getSnapshot().collapseEmptyTabs, null, exit)
  }
})

test('following a temporary document to a new chat arms collapse for that visit only', async () => {
  const { ui } = createTeamStore()
  const { actions } = sideAppBench(async () => ({}), {}, { ui })
  await actions.openSideApp('bot1', card)
  const tabs = ['plugin:gone']
  ui.set(state => ({ ...state, rightPanel: { tabs, tab: tabs[0] } }))
  actions.followPanel('bot2')
  assert.equal(ui.getSnapshot().details, 'bot2')
  assert.equal(ui.getSnapshot().view, 'workspace')
  assert.equal(ui.getSnapshot().collapseEmptyTabs, tabs)
  actions.followPanel('bot1')
  assert.equal(ui.getSnapshot().collapseEmptyTabs, null)
})

for (const view of ['details', 'task', 'plugin:notes']) {
  test(`opening a second document from an explicitly selected ${view} keeps that panel`, async t => {
    if (view === 'plugin:notes') t.after(registerSideApp({ id: view }))
    const { actions, ui } = sideAppBench(async () => ({}))
    const first = await actions.openSideApp('bot1', card)
    if (view === 'details') actions.showDetails('bot1', 'permissions')
    else if (view === 'task') actions.openTask('bot1', 'bot1', 't1')
    else actions.setPanelView(view)
    const second = await actions.openSideApp('bot1', { ...card, displayPath: 'docs/b.md' })
    actions.closeSideAppTab('bot1', second.key)
    actions.closeSideAppTab('bot1', first.key)
    assert.equal(ui.getSnapshot().details, 'bot1')
    assert.equal(ui.getSnapshot().view, view)
    if (view === 'details') assert.equal(ui.getSnapshot().tab, 'permissions')
    if (view === 'task') assert.equal(ui.getSnapshot().task.taskId, 't1')
  })
}

test('closing on a different chat clears the old temporary document origin', async () => {
  const { ui } = createTeamStore()
  const { actions } = sideAppBench(async () => ({}), {}, { ui })
  await actions.openSideApp('bot1', card)
  ui.set(state => ({ ...state, rightPanel: { tabs: ['files'], tab: 'files' } }))
  actions.followPanel('bot2')
  actions.closePanel()
  actions.showDetails('bot1', 'permissions')
  const reader = await actions.openSideApp('bot1', card)
  actions.closeSideAppTab('bot1', reader.key)
  assert.equal(ui.getSnapshot().details, 'bot1')
  assert.equal(ui.getSnapshot().tab, 'permissions')
})

test('following a temporary document to Classic clears its file and tracks pending tabs', async () => {
  const { ui } = createTeamStore()
  const { actions } = sideAppBench(async () => ({}), {}, { ui })
  await actions.openSideApp('bot1', card)
  const tabs = ['plugin:gone']
  ui.set(state => ({ ...state, rightPanel: { tabs, tab: tabs[0] } }))
  actions.followPanel('classic')
  assert.equal(ui.getSnapshot().fileTab, null)
  assert.equal(ui.getSnapshot().collapseEmptyTabs, tabs)
})
