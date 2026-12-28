import { test } from 'node:test'
import assert from 'node:assert/strict'
import { browserAddress, createBotBrowsers, PREVIEW_SCRIPT, serveBrowserReads } from '../src/client/bot-browsers.js'
import { createBrowserController } from '../src/client/team-core/actions.js'
import { READ_PAGE_SCRIPT } from '../src/client/read-page.js'
import { migrateStorage, STORAGE } from '../src/client/storage.js'

function createSource(initial) {
  let value = initial
  const listeners = new Set()
  return {
    getSnapshot: () => value,
    subscribe: (listener) => { listeners.add(listener); return () => listeners.delete(listener) },
    set(next) {
      const resolved = typeof next === 'function' ? next(value) : next
      if (resolved === value) return
      value = resolved
      for (const listener of [...listeners]) listener()
    },
  }
}

// Just enough of a webview: attributes, listeners, navigation state. capturePage only
// records a call: the plugin must never make one (it crashes the app renderer on Windows).
function fakeWebview() {
  const listeners = {}
  const element = {
    dataset: {}, style: {}, attributes: {}, isConnected: true, url: '', loads: [], stopped: false, captured: false,
    setAttribute(name, value) { this.attributes[name] = value; if (name === 'src') this.url = value },
    addEventListener(name, listener, { signal } = {}) {
      (listeners[name] ??= new Set()).add(listener)
      signal?.addEventListener('abort', () => listeners[name].delete(listener))
    },
    emit(name, event = {}) { for (const listener of listeners[name] ?? []) listener(event) },
    remove() { this.isConnected = false },
    getURL() { return this.url },
    getTitle() { return `Title of ${this.url}` },
    isLoading: () => false, canGoBack: () => false, canGoForward: () => false, clearHistory() {},
    stop() { this.stopped = true },
    goBack() {}, goForward() {}, reload() { this.reloaded = true }, focus() { this.focused = true },
    async capturePage() { this.captured = true; return null },
    async loadURL(url) { this.loads.push(url); this.url = url; this.emit('did-navigate') },
    async executeJavaScript() { return { url: this.url, title: this.getTitle(), text: 'hello', items: [] } },
  }
  return element
}

function fakeDesktop() {
  const created = []
  const released = []
  const openHandlers = {}
  let lease = 0
  const doc = {
    body: { children: [], append(...nodes) { this.children.push(...nodes) } },
    createElement(tag) {
      if (tag === 'webview') { const view = fakeWebview(); created.push(view); return view }
      return { className: '', style: {}, isConnected: true, append() {}, remove() {} }
    },
  }
  const bridge = {
    acquire: async workspace => ({ lease: `lease-${++lease}`, partition: `persist:${workspace}` }),
    release: async (id) => { released.push(id) },
    onOpenRequested: (leaseId, handler) => { openHandlers[leaseId] = handler; return () => { delete openHandlers[leaseId] } },
  }
  const store = new Map()
  const storage = { getItem: key => store.get(key) ?? null, setItem: (key, value) => store.set(key, value), removeItem: key => store.delete(key) }
  return { doc, bridge, storage, created, released, openHandlers }
}

const tick = () => new Promise(resolve => setImmediate(resolve))
const BOX = { left: 600, top: 90, width: 500, height: 700 }

test('each Bot gets its own partition, and only the shown tab is visible', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const a = browsers.openTab('a')
  const b = browsers.openTab('b')
  await browsers.show(a, BOX)
  await browsers.show(b, BOX)
  const [va, vb] = desktop.created
  assert.equal(va.attributes.partition, 'persist:bot:a')
  assert.equal(vb.attributes.partition, 'persist:bot:b')
  // Agent mode withdraws the Bot styles; a guest must still stay out of the page flow.
  assert.equal(va.style.position, 'fixed')
  assert.equal(va.style.visibility, 'hidden')
  assert.equal(vb.style.visibility, 'visible')
  // Hidden while the panel shows its own state, but kept at the panel's size.
  await browsers.show(b)
  assert.equal(vb.style.visibility, 'hidden')
  assert.equal(vb.style.width, '500px')
})

test('a dragged panel moves the shown guest at once and the hidden ones after it settles', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const a = browsers.openTab('a')
  const b = browsers.openTab('a')
  await browsers.show(a, BOX)
  await browsers.show(b, BOX)
  const [va, vb] = desktop.created
  for (const width of [520, 540, 560]) await browsers.show(b, { ...BOX, left: 1100 - width, width })
  assert.equal(vb.style.width, '560px')
  assert.equal(vb.style.left, '540px')
  assert.equal(vb.style.visibility, 'visible')
  assert.equal(va.style.width, '500px')
  assert.equal(va.style.visibility, 'hidden')
  await new Promise(resolve => setTimeout(resolve, 260))
  assert.equal(va.style.width, '560px')
  assert.equal(va.style.visibility, 'hidden')
  browsers.dispose()
})

test('openTab activates the new tab; closing the active one activates a neighbor', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const t1 = browsers.openTab('a')
  const t2 = browsers.openTab('a')
  const t3 = browsers.openTab('a')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: [t1, t2, t3], active: t3 })
  browsers.activate('a', t1)
  assert.equal(browsers.tabs.getSnapshot().a.active, t1)
  await browsers.closeTab('a', t1)
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: [t2, t3], active: t2 })
  await browsers.closeTab('a', t3)
  assert.equal(browsers.tabs.getSnapshot().a.active, t2)
  await browsers.closeTab('a', t2)
  assert.equal(browsers.tabs.getSnapshot().a, undefined)
  // Another Bot's strip is untouched.
  const other = browsers.openTab('b')
  await browsers.closeTab('b', 'not-a-tab')
  assert.deepEqual(browsers.tabs.getSnapshot().b.ids, [other])
})

test('a navigation before the guest is ready waits for dom-ready, and the address is saved', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const tab = browsers.openTab('a')
  assert.equal(await browsers.navigate(tab, 'example.com'), true)
  const [view] = desktop.created
  assert.deepEqual(view.loads, [])
  view.emit('dom-ready')
  assert.deepEqual(view.loads, ['https://example.com/'])
  assert.equal(browsers.pages.getSnapshot()[tab].url, 'https://example.com/')
  assert.deepEqual(browsers.openPages(), { a: { url: 'https://example.com/', title: 'Title of https://example.com/' } })
  // A new manager (a reload of the app) restores the saved strip.
  const again = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  again.ensureTabs('a')
  const restored = again.tabs.getSnapshot().a
  assert.equal(restored.ids.length, 1)
  assert.equal(restored.active, restored.ids[0])
  await again.show(restored.active, BOX)
  desktop.created.at(-1).emit('dom-ready')
  assert.deepEqual(desktop.created.at(-1).loads, ['https://example.com/'])
  assert.equal(await browsers.navigate(tab, 'file:///etc/passwd'), false)
  assert.match(browsers.pages.getSnapshot()[tab].error, /http/)
  // Cloud metadata stays shut, typed or reached by a link; LAN pages open.
  assert.equal(await browsers.navigate(tab, '169.254.169.254/latest/meta-data'), false)
  assert.match(browsers.pages.getSnapshot()[tab].error, /metadata/)
  view.emit('did-start-navigation', { isMainFrame: true, url: 'http://169.254.169.254/' })
  assert.equal(view.stopped, true)
  assert.equal(await browsers.navigate(tab, '192.168.1.8'), true)
  assert.equal(browsers.pages.getSnapshot()[tab].error, null)
})

test('the v1 one-page store migrates to one tab per Bot', async () => {
  const desktop = fakeDesktop()
  desktop.storage.setItem('ds-bot.browser.v1', JSON.stringify({ a: { url: 'https://example.com/', title: 'Example' } }))
  migrateStorage(desktop.storage)
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  browsers.ensureTabs('a')
  const state = browsers.tabs.getSnapshot().a
  assert.equal(state.ids.length, 1)
  assert.equal(state.active, state.ids[0])
  assert.equal(browsers.pages.getSnapshot()[state.ids[0]].url, 'https://example.com/')
  assert.equal(desktop.storage.getItem('ds-bot.browser.v1'), null)
})

test('a read reaches the Bot’s active tab', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const t1 = browsers.openTab('a')
  const t2 = browsers.openTab('a')
  await browsers.navigate(t1, 'one.example.com')
  await browsers.navigate(t2, 'two.example.com')
  for (const view of desktop.created) view.emit('dom-ready')
  let page = await browsers.read('a')
  assert.equal(page.url, 'https://two.example.com/')
  browsers.activate('a', t1)
  page = await browsers.read('a')
  assert.equal(page.url, 'https://one.example.com/')
})

test('a page that asks for a new window opens a new tab in the same Bot', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const tab = browsers.openTab('a')
  await browsers.show(tab, BOX)
  const [view] = desktop.created
  view.emit('dom-ready')
  desktop.openHandlers[view.attributes.name]('https://pop.example.com/')
  await tick()
  const state = browsers.tabs.getSnapshot().a
  assert.equal(state.ids.length, 2)
  const popped = state.ids[1]
  assert.equal(state.active, popped)
  await tick()
  // The popup tab loads its address in the same Bot partition.
  const guest = desktop.created.at(-1)
  assert.equal(guest.attributes.partition, 'persist:bot:a')
  guest.emit('dom-ready')
  assert.deepEqual(guest.loads, ['https://pop.example.com/'])
})

test('an app popup is adopted and activated before a Bot has attached', async () => {
  const calls = []
  let receive
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, isConnected: true, append() {}, remove() {} }) }
  const bridge = {
    views: {
      subscribe(listener) { receive = listener; return () => {} },
      async sync() { return [] },
      async create(botId, tabId) { calls.push({ type: 'create', botId, tabId }); return tabId },
      async place(tabId, rect, visible) { calls.push({ type: 'place', tabId, rect, visible }) },
      async navigate() {},
      async command() {},
      async focus() {},
      async read() {},
      async close() {},
    },
  }
  const browsers = createBotBrowsers({ bridge, createSource, storage: fakeDesktop().storage, document: doc })
  browsers.ensureTabs('a')
  receive({ type: 'created', botId: 'a', tabId: 'user-popup', url: 'http://127.0.0.1:43118/popup', createdByBot: false, loading: false })
  await tick()
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['user-popup'], active: 'user-popup' })
  assert.ok(calls.some(call => call.type === 'create' && call.tabId === 'user-popup'))
  await browsers.show('user-popup', BOX)
  assert.ok(calls.some(call => call.type === 'place' && call.tabId === 'user-popup' && call.visible))
})

test('past six live guests the least recently shown one is released; forget drops all of a Bot’s tabs', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const ids = []
  // Six tabs across three Bots, then a seventh pushes the oldest out.
  for (const botId of ['a', 'b']) for (let at = 0; at < 3; at += 1) ids.push(browsers.openTab(botId))
  const extra = browsers.openTab('c')
  for (const tabId of ids) await browsers.show(tabId, BOX)
  await browsers.show(extra, BOX)
  await tick(); await tick()
  assert.equal(desktop.released.length, 1)
  assert.equal(browsers.pages.getSnapshot()[ids[0]].live, false)
  assert.equal(browsers.tabs.getSnapshot().a.ids.length, 3)
  await browsers.forget('a')
  assert.equal(browsers.tabs.getSnapshot().a, undefined)
  for (const tabId of ids.slice(0, 3)) assert.equal(browsers.pages.getSnapshot()[tabId], undefined)
  assert.deepEqual(desktop.released.length, 1 + 2) // tab a-1 was already released, a-2 and a-3 now
})

test('retain forgets Bots that are gone, saved tabs included', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const ta = browsers.openTab('a')
  const tb = browsers.openTab('b')
  await browsers.navigate(ta, 'example.com')
  await browsers.navigate(tb, 'example.org')
  for (const view of desktop.created) view.emit('dom-ready')
  await browsers.retain(['a'])
  assert.equal(browsers.tabs.getSnapshot().b, undefined)
  assert.equal(browsers.pages.getSnapshot()[tb], undefined)
  assert.deepEqual(Object.keys(JSON.parse(desktop.storage.getItem(STORAGE.browsers))), ['a'])
  assert.equal(desktop.released.length, 1)
})

test('a bridge that keeps logins on disk forgets a deleted Bot’s storage, tabs or none', async () => {
  const desktop = fakeDesktop()
  const forgotten = []
  const bridge = { ...desktop.bridge, forget: async (key) => { forgotten.push(key) } }
  const browsers = createBotBrowsers({ bridge, createSource, storage: desktop.storage, document: desktop.doc })
  await browsers.navigate(browsers.openTab('a'), 'example.com')
  await browsers.retain(['a', 'b', 'c'])
  assert.deepEqual(forgotten, [])
  // a had a tab, b never had one; both go, c stays.
  await browsers.retain(['c'])
  assert.deepEqual(forgotten.sort(), ['bot:a', 'bot:b'])
  await browsers.retain(['c'])
  assert.equal(forgotten.length, 2)
})

test('a settled page leaves a text excerpt, shown or hidden, and no tab is ever captured', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const t1 = browsers.openTab('a')
  const t2 = browsers.openTab('a')
  await browsers.navigate(t1, 'example.com')
  const view = desktop.created[0]
  view.executeJavaScript = async script => (script === PREVIEW_SCRIPT ? 'A page about examples.' : { url: view.url, title: view.getTitle(), text: 'hello', items: [] })
  view.emit('dom-ready')
  // Hidden (t2 is on screen) and settled: the excerpt still arrives.
  await browsers.show(t2, BOX)
  view.emit('did-stop-loading')
  await tick()
  assert.equal(browsers.pages.getSnapshot()[t1].excerpt, 'A page about examples.')
  // A failed or empty read keeps the excerpt the tab already has.
  view.executeJavaScript = async () => ''
  assert.equal(await browsers.preview(t1), false)
  view.executeJavaScript = async () => { throw new Error('gone') }
  assert.equal(await browsers.preview(t1), false)
  assert.equal(browsers.pages.getSnapshot()[t1].excerpt, 'A page about examples.')
  // Switching tabs back and forth never asks a webview for a screenshot.
  await browsers.show(t1, BOX)
  await browsers.show(t2, BOX)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(desktop.created.some(created => created.captured), false)
})

test('serveBrowserReads answers each request once and re-polls when the open pages change', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const tab = browsers.openTab('a')
  await browsers.navigate(tab, 'example.com')
  desktop.created[0].emit('dom-ready')
  const calls = []
  const polls = []
  const post = (endpoint, payload, signal) => {
    calls.push([endpoint, payload])
    if (endpoint !== 'browser-wait') return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      polls.push(resolve)
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
  const stop = serveBrowserReads({ browsers, post, clientId: 'w1' })
  await tick()
  assert.deepEqual(calls[0], ['browser-wait', { clientId: 'w1', open: { a: { url: 'https://example.com/', title: 'Title of https://example.com/' } } }])
  // The same request twice (a resend) is read once; the cached answer posts again.
  polls.at(-1)([{ id: 'read-1', botId: 'a' }, { id: 'read-1', botId: 'a' }])
  await tick(); await tick()
  const results = calls.filter(([endpoint]) => endpoint === 'browser-result')
  assert.equal(results.length, 2)
  assert.deepEqual(results[1][1], results[0][1])
  assert.equal(results[0][1].ok, true)
  assert.equal(results[0][1].page.text, 'hello')
  assert.ok(browsers.pages.getSnapshot()[tab].readAt > 0)
  // A read for a Bot with no page reports the error.
  polls.at(-1)([{ id: 'read-2', botId: 'zzz' }])
  await tick(); await tick()
  assert.equal(calls.filter(([endpoint]) => endpoint === 'browser-result').at(-1)[1].ok, false)
  const before = calls.filter(([endpoint]) => endpoint === 'browser-wait').length
  await browsers.navigate(tab, 'example.org')
  await tick()
  assert.equal(calls.filter(([endpoint]) => endpoint === 'browser-wait').length, before + 1)
  assert.equal(calls.at(-1)[1].open.a.url, 'https://example.org/')
  stop()
})

test('serveBrowserReads re-polls at once when the active tab switches to another loaded page', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const t1 = browsers.openTab('a')
  const t2 = browsers.openTab('a')
  await browsers.navigate(t1, 'one.example.com')
  await browsers.navigate(t2, 'two.example.com')
  for (const view of desktop.created) view.emit('dom-ready')
  assert.deepEqual(browsers.openPages(), { a: { url: 'https://two.example.com/', title: 'Title of https://two.example.com/' } })
  const calls = []
  const polls = []
  const post = (endpoint, payload, signal) => {
    calls.push([endpoint, payload])
    if (endpoint !== 'browser-wait') return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      polls.push(resolve)
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
  const stop = serveBrowserReads({ browsers, post, clientId: 'w-switch' })
  await tick()
  assert.equal(calls.filter(([endpoint]) => endpoint === 'browser-wait').length, 1)
  // Activating a tab only changes the tabs source, never the pages one; the host must
  // still learn at once which page the Bot's read would reach.
  browsers.activate('a', t1)
  await tick()
  await tick()
  const waits = calls.filter(([endpoint]) => endpoint === 'browser-wait')
  assert.ok(waits.length >= 2, 'switching the active tab must interrupt the long poll')
  assert.equal(waits.at(-1)[1].open.a.url, 'https://one.example.com/')
  // Switching to a blank tab clears open[a] immediately, and switching back restores it.
  const blank = browsers.openTab('a')
  await tick(); await tick()
  assert.equal(calls.filter(([endpoint]) => endpoint === 'browser-wait').at(-1)[1].open.a, undefined)
  browsers.activate('a', t1)
  await tick(); await tick()
  assert.equal(calls.filter(([endpoint]) => endpoint === 'browser-wait').at(-1)[1].open.a.url, 'https://one.example.com/')
  stop()
  void blank
})

test('blank webview tab dom-ready does not call loadURL with an empty string', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const blank = browsers.openTab('a')
  await browsers.show(blank, BOX)
  desktop.created[0].emit('dom-ready')
  assert.deepEqual(desktop.created[0].loads, [], 'blank tab must never call loadURL("") on dom-ready')
  browsers.dispose()
})

test('an app-view tab navigates natively even while its first load is still in flight', async () => {
  const created = []
  const navigated = []
  let receive
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, isConnected: true, append() {}, remove() {} }) }
  const bridge = {
    views: {
      subscribe(listener) { receive = listener; return () => {} },
      async sync(botId) {
        return created.filter(item => item.botId === botId).map(item => ({
          botId, tabId: item.tabId, url: 'about:blank', title: '', live: true, loading: true,
        }))
      },
      async create(botId, tabId) { created.push({ botId, tabId }); return tabId },
      async place() {},
      async navigate(botId, tabId, url) { navigated.push({ botId, tabId, url }); return true },
      async command() {},
      async focus() {},
      async read() {},
      async close() {},
    },
  }
  const browsers = createBotBrowsers({ bridge, createSource, storage: fakeDesktop().storage, document: doc })
  const tabId = browsers.openTab('a')
  // The first sync reports the bootstrap about:blank document still loading. The
  // navigation must reach the native view anyway instead of waiting forever for a
  // dom-ready the app-view proxy never fires.
  assert.equal(await browsers.navigate(tabId, 'example.com'), true)
  assert.deepEqual(navigated, [{ botId: 'a', tabId, url: 'https://example.com/' }])
  // When the native echo reports the page settled, the tab is reported open for reads.
  receive({ type: 'changed', botId: 'a', tabId, url: 'https://example.com/', title: 'Example', loading: false, live: true })
  await tick()
  assert.deepEqual(browsers.openPages(), { a: { url: 'https://example.com/', title: 'Example' } })
  browsers.dispose()
})

test('app-view native navigate refusal clears loading, records error, and returns false without swallowing', async () => {
  const created = []
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, isConnected: true, append() {}, remove() {} }) }
  let mode = 'reject'
  const bridge = {
    views: {
      subscribe() { return () => {} },
      async sync(botId) {
        return created.filter(item => item.botId === botId).map(item => ({
          botId, tabId: item.tabId, url: 'about:blank', title: '', live: true, loading: false,
        }))
      },
      async create(botId, tabId) { created.push({ botId, tabId }); return tabId },
      async place() {},
      async navigate() {
        if (mode === 'reject') throw new Error('This address is not allowed')
        if (mode === 'false') return false
        if (mode === 'abort') throw Object.assign(new Error('ERR_ABORTED (-3)'), { errno: -3, code: 'ERR_ABORTED' })
        return undefined
      },
      async command() {},
      async focus() {},
      async read() {},
      async close() {},
    },
  }
  const browsers = createBotBrowsers({ bridge, createSource, storage: fakeDesktop().storage, document: doc })
  const tabId = browsers.openTab('a')
  assert.equal(await browsers.navigate(tabId, 'http://127.0.0.1:4321/'), false)
  assert.equal(browsers.pages.getSnapshot()[tabId].loading, false)
  assert.equal(browsers.pages.getSnapshot()[tabId].error, 'This address is not allowed')

  mode = 'false'
  assert.equal(await browsers.navigate(tabId, 'https://example.com/'), false)
  assert.equal(browsers.pages.getSnapshot()[tabId].loading, false)
  assert.equal(browsers.pages.getSnapshot()[tabId].error, 'Could not open that page.')

  mode = 'abort'
  assert.equal(await browsers.navigate(tabId, 'https://example.com/ok'), true)
  assert.equal(browsers.pages.getSnapshot()[tabId].error, null)
  browsers.dispose()
})

test('browserOpenUrl failure cleans up orphan tab, restores active page, keeps ui unchanged, and reports real error', async () => {
  const created = []
  const closed = []
  let receive
  let failNext = false
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, isConnected: true, append() {}, remove() {} }) }
  const bridge = {
    views: {
      subscribe(listener) { receive = listener; return () => {} },
      async sync(botId) {
        return created.filter(item => item.botId === botId).map(item => ({
          botId, tabId: item.tabId, url: 'about:blank', title: '', live: true, loading: false,
        }))
      },
      async create(botId, tabId) { created.push({ botId, tabId }); return tabId },
      async place() {},
      async navigate() {
        if (failNext) throw new Error('This address is not allowed')
        return undefined
      },
      async command() {},
      async focus() {},
      async read() {},
      async close(botId, tabId) { closed.push({ botId, tabId }) },
    },
  }
  const roster = createSource({ ready: true, browser: true, bots: [{ id: 'a' }], byId: { a: { id: 'a' } } })
  const ui = createSource({ details: 'a', view: 'details', inbox: false, renaming: false, tab: null, panelYield: false })
  const results = []
  const polls = []
  const call = (endpoint, payload, signal) => {
    if (endpoint === 'browser-result') { results.push(payload); return Promise.resolve(true) }
    if (endpoint !== 'browser-wait') return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      polls.push(resolve)
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
  const ctl = createBrowserController({
    bridge,
    call,
    store: { roster, ui },
    resolveOwner: id => (id === 'a' ? { ownerId: 'a', detailsId: 'a', isClassic: false } : null),
    yieldBrowser: () => false,
  })
  const stop = ctl.start()
  const inst = ctl.browsers
  const existing = inst.openTab('a')
  assert.equal(await inst.navigate(existing, 'https://existing.example.com/'), true)
  receive({ type: 'changed', botId: 'a', tabId: existing, url: 'https://existing.example.com/', title: 'Existing', loading: false, live: true })
  await tick(); await tick()
  assert.deepEqual(inst.openPages(), { a: { url: 'https://existing.example.com/', title: 'Existing' } })

  // Native navigate refusal via open_browser: orphan tab is closed, existing tab stays
  // active and readable, ui stays on 'details', and the real error is returned (not
  // "no browser panel").
  failNext = true
  polls.at(-1)([{ id: 'open-denied', botId: 'a', open: true, url: 'http://127.0.0.1:4321/' }])
  await tick(); await tick(); await tick()
  assert.deepEqual(results.at(-1), { id: 'open-denied', ok: false, error: 'This address is not allowed' })
  assert.deepEqual(inst.tabs.getSnapshot().a.ids, [existing])
  assert.equal(inst.tabs.getSnapshot().a.active, existing)
  assert.deepEqual(inst.openPages(), { a: { url: 'https://existing.example.com/', title: 'Existing' } })
  assert.equal(ui.getSnapshot().view, 'details')
  assert.equal(closed.length, 1)

  // Metadata-blocked URL fails before even creating a tab.
  assert.equal(await ctl.actions.browserOpenUrl('a', 'http://169.254.169.254/latest/meta-data'), false)
  assert.deepEqual(inst.tabs.getSnapshot().a.ids, [existing])
  assert.equal(ui.getSnapshot().view, 'details')
  stop()
  void doc
})

test('serveBrowserReads answers a resend from the cache when the first submit failed', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const tab = browsers.openTab('a')
  await browsers.navigate(tab, 'example.com')
  desktop.created[0].emit('dom-ready')
  let reads = 0
  const readPage = browsers.read.bind(browsers)
  browsers.read = (...args) => { reads += 1; return readPage(...args) }
  const results = []
  const polls = []
  let offline = true
  const post = (endpoint, payload, signal) => {
    if (endpoint === 'browser-result') {
      results.push(payload)
      if (offline) return Promise.reject(Object.assign(new Error('HTTP 503'), { code: 'HTTP_503' }))
      return Promise.resolve(true)
    }
    if (endpoint !== 'browser-wait') return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      polls.push(resolve)
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })))
    })
  }
  const stop = serveBrowserReads({ browsers, post, clientId: 'w1' })
  await tick()
  // The first submit fails; the host's resend gets the cached answer, no re-read.
  polls.at(-1)([{ id: 'read-1', botId: 'a' }])
  await tick(); await tick()
  assert.equal(results.length, 1)
  offline = false
  polls.at(-1)([{ id: 'read-1', botId: 'a' }])
  await tick(); await tick()
  assert.equal(results.length, 2)
  assert.equal(reads, 1)
  assert.deepEqual(results[1], results[0])
  assert.equal(results[1].ok, true)
  stop()
})

test('serveBrowserReads bounds a stalled poll and backs off before retrying', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const polls = []
  const browsers = { pages: createSource(null), openPages: () => ({}) }
  const stop = serveBrowserReads({
    browsers, clientId: 'stalled',
    post: (endpoint, payload, signal) => new Promise((resolve, reject) => {
      polls.push(signal)
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    }),
  })
  t.after(stop)
  t.mock.timers.tick(7_999)
  assert.equal(polls[0].aborted, false)
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(polls[0].aborted, true)
  t.mock.timers.tick(1_999)
  assert.equal(polls.length, 1)
  t.mock.timers.tick(1)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(polls.length, 2)
})

test('serveBrowserReads backs off on update-lock 503 even when the open pages change', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const pages = createSource({})
  const calls = []
  const locked = Object.assign(new Error('HTTP 503'), { code: 'HTTP_503' })
  const stop = serveBrowserReads({
    browsers: { pages, openPages: pages.getSnapshot }, clientId: 'locked',
    post: async (endpoint, payload, signal) => {
      calls.push(payload)
      if (calls.length === 1) pages.set({ bot: { url: 'https://example.com/' } })
      if (calls.length <= 2) throw locked
      if (calls.length === 3) return { requests: [] }
      return new Promise((resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  t.after(stop)
  const flush = () => new Promise(resolve => setImmediate(resolve))
  await flush()
  t.mock.timers.tick(1_999)
  assert.equal(calls.length, 1)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls.length, 2)
  t.mock.timers.tick(3_999)
  assert.equal(calls.length, 2)
  t.mock.timers.tick(1)
  await flush()
  assert.equal(calls.length, 4)
  assert.deepEqual(calls[2], { clientId: 'locked', open: { bot: { url: 'https://example.com/' } } })
})

test('stopping browser reads cancels an update-lock backoff without another poll', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let polls = 0
  const stop = serveBrowserReads({
    browsers: { pages: createSource({}), openPages: () => ({}) }, clientId: 'stopping',
    post: async () => {
      polls += 1
      throw Object.assign(new Error('HTTP 503'), { code: 'HTTP_503' })
    },
  })
  await new Promise(resolve => setImmediate(resolve))
  stop()
  await new Promise(resolve => setImmediate(resolve))
  t.mock.timers.tick(30_000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(polls, 1)
})

test('browserAddress opens hosts over https, local addresses over http, and searches the rest', () => {
  assert.equal(browserAddress('https://example.com/a?b=1'), 'https://example.com/a?b=1')
  assert.equal(browserAddress('http://example.com'), 'http://example.com/')
  assert.equal(browserAddress('example.com'), 'https://example.com/')
  assert.equal(browserAddress('docs.python.org/3/library'), 'https://docs.python.org/3/library')
  assert.equal(browserAddress('localhost:5173'), 'http://localhost:5173/')
  assert.equal(browserAddress('192.168.1.8/admin'), 'http://192.168.1.8/admin')
  assert.equal(browserAddress('127.0.0.1:8080'), 'http://127.0.0.1:8080/')
  assert.equal(browserAddress('deepseek harness'), 'https://www.bing.com/search?q=deepseek%20harness')
  assert.equal(browserAddress('小红书 运营'), 'https://www.bing.com/search?q=%E5%B0%8F%E7%BA%A2%E4%B9%A6%20%E8%BF%90%E8%90%A5')
  assert.equal(browserAddress('  '), null)
  assert.equal(browserAddress('file:///etc/passwd'), null)
  assert.equal(browserAddress('javascript:alert(1)'), null)
  assert.equal(browserAddress('ftp://example.com'), null)
})

test('the page reader is one valid expression', () => {
  assert.doesNotThrow(() => new Function(`return ${READ_PAGE_SCRIPT}`))
})

// #1571: on macOS DSH marks every `body > :not(#root)` as `-webkit-app-region: no-drag`,
// and Chromium ignores pointer-events:none when computing drag regions. The layer must
// stay 0x0 and app-region-neutral rather than covering the full window with inset:0.
test('bt-browser-layer stays 0x0 and app-region-neutral so it never blocks window dragging', async () => {
  const desktop = fakeDesktop()
  const browsers = createBotBrowsers({ bridge: desktop.bridge, createSource, storage: desktop.storage, document: desktop.doc })
  const tab = browsers.openTab('a')
  await browsers.show(tab, BOX)
  const layer = desktop.doc.body.children.find(node => node.className === 'bt-browser-layer')
  assert.ok(layer, 'layer is mounted in document.body')
  assert.equal(layer.style.inset, undefined, 'layer must not stretch full-window via inset:0')
  assert.equal(layer.style.width, '0')
  assert.equal(layer.style.height, '0')
  assert.equal(layer.style.webkitAppRegion, 'initial')
  const view = desktop.created[0]
  assert.equal(view.style.visibility, 'visible')
  assert.equal(view.style.pointerEvents, 'auto')
  await browsers.show(null)
  assert.equal(view.style.visibility, 'hidden')
  assert.equal(view.style.pointerEvents, 'none')
})

test('Classic browser stays excluded from openPages() and blank tabs do not eagerly spawn an about:blank guest', async () => {
  const created = []
  const placed = []
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, isConnected: true, append() {}, remove() {} }) }
  const bridge = {
    views: {
      subscribe: () => () => {},
      async sync(botId) {
        return created.filter(c => c.botId === botId).map(c => ({
          tabId: c.tabId, url: c.url || 'about:blank', title: '', live: true, loading: false,
        }))
      },
      async create(botId, tabId, url) { created.push({ botId, tabId, url }); return tabId },
      async place(tabId, rect, visible) { placed.push({ tabId, rect, visible }) },
      async navigate() {},
      async command() {},
      async focus() {},
      async read() {},
      async close() {},
    },
  }
  const browsers = createBotBrowsers({ bridge, createSource, storage: fakeDesktop().storage, document: doc })
  const classicTab = browsers.openTab('classic')
  // Hiding / measuring a blank tab with box=null must NOT eagerly create a white about:blank guest.
  await browsers.show(classicTab, null)
  assert.equal(created.length, 0, 'blank tab with box=null must not eagerly spawn WebContentsView')
  assert.equal(browsers.pages.getSnapshot()[classicTab].url, '')

  // Even after navigating Classic to a real URL, openPages() excludes 'classic' so serveBrowserReads never churns.
  await browsers.navigate(classicTab, 'https://example.com')
  assert.deepEqual(browsers.openPages(), {}, 'classic browser owner must never appear in Bot openPages()')

  // Bot tab with real URL DOES appear in openPages(), while a blank Bot tab synced as about:blank normalizes to ''.
  const botBlank = browsers.openTab('b1')
  await browsers.show(botBlank, BOX)
  assert.equal(browsers.pages.getSnapshot()[botBlank].url, '', 'about:blank from appView sync normalizes to empty string')
  assert.deepEqual(browsers.openPages(), {})
  browsers.dispose()
})

test('serveBrowserReads opens a requested URL through openUrl and answers once per request id', async () => {
  const opened = []
  const posted = []
  const browsers = {
    pages: createSource({}),
    openPages: () => ({}),
    openUrl: async (botId, url) => { opened.push([botId, url]); return true },
    read: async () => { throw new Error('read must not run for an open request') },
    noteRead() {},
  }
  let pollCount = 0
  const post = async (endpoint, payload) => {
    if (endpoint === 'browser-result') { posted.push(payload); return true }
    pollCount += 1
    if (pollCount === 1) {
      return {
        requests: [
          { id: 'open-1', botId: 'bot-a', url: 'http://127.0.0.1:5173/demo', open: true },
          { id: 'open-1', botId: 'bot-a', url: 'http://127.0.0.1:5173/demo', open: true },
        ],
      }
    }
    // Second poll: hold open so the test can stop cleanly.
    await new Promise(resolve => setTimeout(resolve, 50))
    return { requests: [] }
  }
  const stop = serveBrowserReads({ browsers, post, clientId: 'w-open', retryMs: 5 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  stop()
  const answers = posted.filter(p => p.id === 'open-1')
  assert.deepEqual(opened, [['bot-a', 'http://127.0.0.1:5173/demo']], 'a resent open request must not open a second tab')
  assert.equal(answers.length, 2, 'each delivery is answered (the first submit may be lost)')
  assert.ok(answers.every(a => a.ok === true && a.opened === true))
})

test('serveBrowserReads reports an open refusal as an error result, not a silent success', async () => {
  const posted = []
  const browsers = {
    pages: createSource({}),
    openPages: () => ({}),
    openUrl: async () => false,
    read: async () => ({}),
    noteRead() {},
  }
  let pollCount = 0
  const post = async (endpoint, payload) => {
    if (endpoint === 'browser-result') { posted.push(payload); return true }
    pollCount += 1
    if (pollCount === 1) return { requests: [{ id: 'open-2', botId: 'bot-x', url: 'https://example.com/', open: true }] }
    await new Promise(resolve => setTimeout(resolve, 50))
    return { requests: [] }
  }
  const stop = serveBrowserReads({ browsers, post, clientId: 'w-open-refused', retryMs: 5 })
  await new Promise(resolve => setImmediate(resolve))
  await new Promise(resolve => setImmediate(resolve))
  stop()
  const failed = posted.filter(p => p.id === 'open-2')
  assert.equal(failed.length, 1)
  assert.equal(failed[0].ok, false)
  assert.match(String(failed[0].error), /no browser panel/i)
})

function deferred() {
  let resolve, reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

// Models the desktop bridge around native BotViews tabs (createWindow popups included):
// `liveNative` is main's #views table; create() returns an existing tab untouched, but
// recreates a missing tabId with an about:blank load and close() rejects via #owned once
// main has already torn the tab down. `closed` IPC events can arrive at controlled times.
function fakeAppViewDesktop() {
  const liveNative = new Map()
  const calls = []
  let receive
  const bridge = {
    views: {
      subscribe(listener) { receive = listener; return () => { receive = undefined } },
      async sync(botId) {
        calls.push({ type: 'sync', botId })
        return [...liveNative.values()]
          .filter(item => item.botId === botId)
          .map(item => ({ botId, tabId: item.tabId, url: item.url, title: item.title ?? '', live: true, loading: item.loading ?? false }))
      },
      async create(botId, tabId, url, options) { calls.push({ type: 'create', botId, tabId, url, options }); return tabId },
      async place(tabId, rect, visible) { calls.push({ type: 'place', tabId, rect, visible }) },
      async navigate(botId, tabId, url) { calls.push({ type: 'navigate', botId, tabId, url }); return true },
      async command() {}, async focus() {}, async read() {},
      async close(botId, tabId) {
        calls.push({ type: 'close', botId, tabId })
        if (!liveNative.has(tabId)) throw new Error('Browser tab does not belong to this Bot')
        liveNative.delete(tabId)
        return true
      },
    },
  }
  const storage = fakeDesktop().storage
  const doc = { body: { append() {} }, createElement: () => ({ style: {}, isConnected: true, append() {}, remove() {} }) }
  const emit = change => receive?.(change)
  const seedMain = (tabId, botId, url, loading = false) => liveNative.set(tabId, { tabId, botId, url, title: '', loading })
  return { bridge, liveNative, calls, emit, seedMain, storage, doc }
}

test('popup created with about:blank adopts native view without loadURL and shows when changed brings the real URL', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', title: 'One', loading: false, live: true })
  await tick(); await tick()
  await browsers.show('opener', BOX)

  env.seedMain('popup-1', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-1', url: 'about:blank', title: '', loading: true, live: true })
  await tick(); await tick()

  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener', 'popup-1'], active: 'popup-1' })
  assert.equal(browsers.pages.getSnapshot()['popup-1'].url, '', 'about:blank normalizes to empty address-bar url')
  assert.equal(env.calls.filter(c => c.type === 'create' && c.tabId === 'popup-1').length, 1)
  assert.equal(env.calls.filter(c => c.type === 'navigate' && c.tabId === 'popup-1').length, 0, 'adoption must never loadURL into a native popup')

  // BrowserView showGuest=false calls browserShow(tabId, null): popup stays native-hidden.
  await browsers.show('popup-1', null)
  assert.equal(env.calls.filter(c => c.type === 'place' && c.tabId === 'popup-1').at(-1).visible, false)

  // Navigation commits: main sends changed with the real http(s) url; BrowserView places it over the panel.
  env.liveNative.set('popup-1', { tabId: 'popup-1', botId: 'a', url: 'https://sso.example/login', title: 'SSO', loading: false })
  env.emit({ type: 'changed', botId: 'a', tabId: 'popup-1', url: 'https://sso.example/login', title: 'SSO', loading: false, live: true })
  await tick()
  assert.equal(browsers.pages.getSnapshot()['popup-1'].url, 'https://sso.example/login')
  await browsers.show('popup-1', BOX)
  const placed = env.calls.filter(c => c.type === 'place' && c.tabId === 'popup-1').at(-1)
  assert.deepEqual(placed.rect, BOX)
  assert.equal(placed.visible, true)
  assert.equal(env.calls.filter(c => c.type === 'place' && c.tabId === 'opener').at(-1).visible, false)
  browsers.dispose()
})

test('popup self-close closed event removes only once and switches shown place to remaining tab', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.seedMain('popup-1', 'a', 'https://pop.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-1', url: 'about:blank', loading: true, live: true })
  await tick(); await tick()
  await browsers.show('popup-1', BOX)

  env.liveNative.delete('popup-1')
  env.emit({ type: 'closed', botId: 'a', tabId: 'popup-1' })
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  assert.equal(browsers.pages.getSnapshot()['popup-1'], undefined)
  const popupPlaces = env.calls.filter(c => c.type === 'place' && c.tabId === 'popup-1').length

  // The remounted BrowserView for the new active tab places opener; closed popup never gets placed again.
  await browsers.show('opener', BOX)
  assert.equal(env.calls.filter(c => c.type === 'place' && c.tabId === 'popup-1').length, popupPlaces)
  assert.equal(env.calls.filter(c => c.type === 'place' && c.tabId === 'opener').at(-1).visible, true)

  // A repeated closed event (or late overlap) is idempotent.
  env.emit({ type: 'closed', botId: 'a', tabId: 'popup-1' })
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  browsers.dispose()
})

test('closeTab tolerates a popup that already closed in main before closed IPC arrives', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.seedMain('popup-1', 'a', 'https://pop.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-1', url: 'https://pop.example/', loading: true, live: true })
  await tick(); await tick()
  await browsers.show('popup-1', BOX)

  // Main self-closed the popup (#owned now rejects close), closed event still in flight.
  env.liveNative.delete('popup-1')
  await browsers.closeTab('a', 'popup-1')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  assert.equal(browsers.pages.getSnapshot()['popup-1'], undefined)

  // Late closed event after local cleanup is harmless.
  env.emit({ type: 'closed', botId: 'a', tabId: 'popup-1' })
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })

  // forget() also survives one tab having self-closed before its close IPC lands.
  env.seedMain('popup-2', 'a', 'https://pop2.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-2', url: 'https://pop2.example/', loading: true, live: true })
  await tick(); await tick()
  env.liveNative.delete('popup-2')
  await browsers.forget('a')
  assert.equal(browsers.tabs.getSnapshot().a, undefined)
  assert.equal(env.liveNative.size, 0)
  browsers.dispose()
})

test('concurrent closeTab and sync closed broadcast inside close IPC clean up exactly once', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.seedMain('popup-1', 'a', 'https://pop.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-1', url: 'https://pop.example/', loading: true, live: true })
  await tick(); await tick()
  await browsers.show('popup-1', BOX)

  const baseClose = env.bridge.views.close
  env.bridge.views.close = async (botId, tabId) => {
    const result = await baseClose(botId, tabId)
    env.emit({ type: 'closed', botId, tabId })
    return result
  }
  await Promise.all([browsers.closeTab('a', 'popup-1'), browsers.closeTab('a', 'popup-1')])
  assert.equal(env.calls.filter(c => c.type === 'close').length, 1)
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  assert.equal(browsers.pages.getSnapshot()['popup-1'], undefined)
  browsers.dispose()
})

test('closed arriving while create awaits views.create leaves no ghost pages entry or resurrected native view', async () => {
  const env = fakeAppViewDesktop()
  const gate = deferred()
  const createReached = deferred()
  const baseCreate = env.bridge.views.create
  env.bridge.views.create = async (botId, tabId, url) => {
    const result = await baseCreate(botId, tabId, url)
    if (tabId === 'fast-close') { createReached.resolve(); await gate.promise }
    // Main botViews.create resurrects a tabId that is no longer in #views.
    if (!env.liveNative.has(tabId)) {
      env.liveNative.set(tabId, { botId, tabId, url: url || 'about:blank', title: '', loading: true })
    }
    return result
  }
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  await tick(); await tick()

  env.seedMain('fast-close', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'fast-close', url: 'about:blank', loading: true, live: true })
  await createReached.promise

  // Popup self-closes while renderer is blocked on the views.create IPC round-trip.
  env.liveNative.delete('fast-close')
  env.emit({ type: 'closed', botId: 'a', tabId: 'fast-close' })
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })

  gate.resolve()
  await tick(); await tick(); await tick()

  assert.equal(browsers.pages.getSnapshot()['fast-close'], undefined, 'late create completion must not republish a closed tab')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  assert.equal(env.liveNative.has('fast-close'), false, 'a native view resurrected by views.create must be closed again')
  browsers.dispose()
})

test('closed arriving while create awaits views.sync does not republish pages for the dead tab', async () => {
  const env = fakeAppViewDesktop()
  const gate = deferred()
  const syncReached = deferred()
  let gateNextSync = false
  const baseSync = env.bridge.views.sync
  env.bridge.views.sync = async (botId) => {
    const result = await baseSync(botId)
    if (gateNextSync) { gateNextSync = false; syncReached.resolve(); await gate.promise }
    return result
  }
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  await tick(); await tick()

  gateNextSync = true
  env.seedMain('slow-sync', 'a', 'about:blank', false)
  env.emit({ type: 'created', botId: 'a', tabId: 'slow-sync', url: 'about:blank', loading: false, live: true })
  await syncReached.promise

  env.liveNative.delete('slow-sync')
  env.emit({ type: 'closed', botId: 'a', tabId: 'slow-sync' })
  assert.equal(browsers.pages.getSnapshot()['slow-sync'], undefined)

  gate.resolve()
  await tick(); await tick()
  assert.equal(browsers.pages.getSnapshot()['slow-sync'], undefined, 'late sync result must not resurrect pages entry')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  browsers.dispose()
})

test('create rejection after closed IPC does not republish pages error, while live tab rejection still surfaces error', async () => {
  const env = fakeAppViewDesktop()
  const gate = deferred()
  const createReached = deferred()
  const baseCreate = env.bridge.views.create
  env.bridge.views.create = async (botId, tabId, url) => {
    const result = await baseCreate(botId, tabId, url)
    if (tabId === 'race-fail') { createReached.resolve(); await gate.promise }
    if (tabId === 'race-fail' || tabId === 'live-fail') throw new Error('main create failed late')
    return result
  }
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  await tick(); await tick()

  env.seedMain('race-fail', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'race-fail', url: 'about:blank', loading: true, live: true })
  await createReached.promise

  env.liveNative.delete('race-fail')
  env.emit({ type: 'closed', botId: 'a', tabId: 'race-fail' })
  assert.equal(browsers.pages.getSnapshot()['race-fail'], undefined)

  gate.resolve()
  await tick(); await tick(); await tick()
  assert.equal(browsers.pages.getSnapshot()['race-fail'], undefined, 'late create rejection must not recreate pages entry for a closed tab')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })

  // Positive control: rejection for a tab still owned and open still records its error.
  env.seedMain('live-fail', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'live-fail', url: 'about:blank', loading: true, live: true })
  await tick(); await tick(); await tick()
  assert.match(String(browsers.pages.getSnapshot()['live-fail']?.error), /main create failed late/)
  assert.ok(browsers.tabs.getSnapshot().a.ids.includes('live-fail'))
  browsers.dispose()
})

test('popup adoption passes adopt:true while local openTab uses normal create, and adopt null never registers a view', async () => {
  const env = fakeAppViewDesktop()
  const baseCreate = env.bridge.views.create
  env.bridge.views.create = async (botId, tabId, url, options) => {
    if (options?.adopt === true && !env.liveNative.has(tabId)) {
      env.calls.push({ type: 'create', botId, tabId, url, options, nullAdopt: true })
      return null
    }
    return baseCreate(botId, tabId, url, options)
  }
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })

  const localTab = browsers.openTab('a', 'https://one.example/')
  await tick(); await tick()
  const localCreate = env.calls.find(c => c.type === 'create' && c.tabId === localTab)
  assert.ok(localCreate, 'local openTab still creates a native view')
  assert.equal(localCreate.options, undefined, 'local openTab does not use adopt-only IPC')

  env.seedMain('opener', 'a', 'https://one.example/')
  env.seedMain('popup-adopt', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-adopt', url: 'about:blank', loading: true, live: true })
  await tick(); await tick()
  const popupCreate = env.calls.find(c => c.type === 'create' && c.tabId === 'popup-adopt')
  assert.deepEqual(popupCreate.options, { adopt: true }, 'created popup adopts with adopt:true')

  // Fast self-close before main handles views.create: adopt IPC returns null and creates nothing.
  env.seedMain('popup-fast', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-fast', url: 'about:blank', loading: true, live: true })
  env.liveNative.delete('popup-fast')
  env.emit({ type: 'closed', botId: 'a', tabId: 'popup-fast', activeTabId: 'popup-adopt', openerId: 'popup-adopt' })
  await tick(); await tick(); await tick()
  assert.equal(env.liveNative.has('popup-fast'), false)
  assert.equal(browsers.tabs.getSnapshot().a.ids.includes('popup-fast'), false)
  assert.equal(browsers.pages.getSnapshot()['popup-fast'], undefined)
  assert.equal(env.calls.some(c => c.type === 'close' && c.tabId === 'popup-fast'), false, 'adopt returning null created nothing to close')
  browsers.dispose()
})

test('legacy resurrecting views.create emitting real created before resolve cannot revive a closed popup (Margo scenario)', async () => {
  const env = fakeAppViewDesktop()
  const gate = deferred()
  const reached = deferred()
  env.bridge.views.create = async (botId, tabId) => {
    reached.resolve()
    await gate.promise
    // Buggy/misbehaving bridge ignores adopt and synchronously emits created before resolving.
    env.seedMain(tabId, botId, 'about:blank', true)
    env.emit({ type: 'created', botId, tabId, url: 'about:blank', loading: true, live: true })
    return tabId
  }
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('opener', 'a', 'https://one.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'opener', url: 'https://one.example/', loading: false, live: true })
  await tick()

  env.seedMain('popup-z', 'a', 'about:blank', true)
  env.emit({ type: 'created', botId: 'a', tabId: 'popup-z', url: 'about:blank', loading: true, live: true })
  await reached.promise
  env.liveNative.delete('popup-z')
  env.emit({ type: 'closed', botId: 'a', tabId: 'popup-z', activeTabId: 'opener' })
  gate.resolve()
  await tick(); await tick(); await tick()

  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['opener'], active: 'opener' })
  assert.equal(browsers.pages.getSnapshot()['popup-z'], undefined)
  assert.equal(env.liveNative.has('popup-z'), false, 'resurrected native view is closed again')
  browsers.dispose()
})

test('closing active popup prefers main activeTabId/openerId over rightmost strip tab in closed and closeTab paths', async () => {
  const env = fakeAppViewDesktop()
  const baseClose = env.bridge.views.close
  env.bridge.views.close = async (botId, tabId) => {
    const result = await baseClose(botId, tabId)
    env.emit({ type: 'closed', botId, tabId, activeTabId: 'O', openerId: 'O' })
    return result
  }
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  for (const [tabId, url] of [['O', 'https://o.example/'], ['C', 'https://c.example/']]) {
    env.seedMain(tabId, 'a', url)
    env.emit({ type: 'created', botId: 'a', tabId, url, loading: false, live: true })
  }
  await tick(); await tick()
  browsers.activate('a', 'O')
  env.seedMain('P', 'a', 'https://pop.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'P', url: 'https://pop.example/', loading: false, live: true })
  await tick(); await tick()
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['O', 'C', 'P'], active: 'P' })

  // External self-close event carrying only activeTabId (P2-a field) still returns to O.
  env.liveNative.delete('P')
  env.emit({ type: 'closed', botId: 'a', tabId: 'P', activeTabId: 'O' })
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['O', 'C'], active: 'O' })

  // Explicit closeTab path also lands on O, not neighbor C.
  env.seedMain('P2', 'a', 'https://pop2.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'P2', url: 'https://pop2.example/', loading: false, live: true })
  await tick(); await tick()
  await browsers.closeTab('a', 'P2')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['O', 'C'], active: 'O' })
  browsers.dispose()
})

test('navigate and closed tombstone refuse unowned or already-closed tabIds without views.create', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  assert.equal(await browsers.navigate(null, 'https://example.com'), false)
  assert.equal(await browsers.navigate(undefined, 'https://example.com'), false)
  assert.equal(await browsers.navigate('never-seen', 'https://example.com'), false)
  assert.equal(env.calls.some(c => c.type === 'create' || c.type === 'navigate'), false)

  env.seedMain('O', 'a', 'https://o.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'O', url: 'https://o.example/', loading: false, live: true })
  env.emit({ type: 'closed', botId: 'a', tabId: 'dead-1' })
  env.emit({ type: 'created', botId: 'a', tabId: 'dead-1', url: 'https://zombie.example/', loading: false, live: true })
  env.emit({ type: 'changed', botId: 'a', tabId: 'dead-1', url: 'https://zombie.example/', loading: false, live: true })
  await tick(); await tick()
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['O'], active: 'O' })
  assert.equal(browsers.pages.getSnapshot()['dead-1'], undefined)
  assert.equal(env.calls.some(c => c.tabId === 'dead-1'), false)
  browsers.dispose()
})

test('closeTab keeps local tab tracking when views.close rejects for a non-missing reason (sync still lists tab)', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  env.seedMain('O', 'a', 'https://o.example/')
  env.seedMain('P', 'a', 'https://p.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'O', url: 'https://o.example/', loading: false, live: true })
  env.emit({ type: 'created', botId: 'a', tabId: 'P', url: 'https://p.example/', loading: false, live: true })
  await tick(); await tick()
  await browsers.show('P', BOX)

  // Simulate assertWindow failure during window reload: main native view stays alive.
  env.bridge.views.close = async () => { throw new Error('assertWindow failed') }
  assert.equal(await browsers.closeTab('a', 'P'), false)
  assert.deepEqual(browsers.tabs.getSnapshot().a.ids, ['O', 'P'], 'tab kept in local strip when main still has it')
  assert.ok(browsers.pages.getSnapshot()['P'], 'page state kept locally')
  assert.equal(env.liveNative.has('P'), true)

  // forget() also retains local tracking of unclosed native tabs rather than losing them.
  await browsers.forget('a')
  assert.deepEqual(browsers.tabs.getSnapshot().a.ids, ['O', 'P'], 'forget keeps unclosed native tabs tracked')

  // Once close succeeds locally tracking is removed.
  env.bridge.views.close = async (botId, tabId) => { env.liveNative.delete(tabId); return true }
  assert.equal(await browsers.closeTab('a', 'P'), true)
  assert.deepEqual(browsers.tabs.getSnapshot().a.ids, ['O'])
  browsers.dispose()
})

test('external self-close emptying the last Bot tab triggers onTabsEmptied so panel leaves browser view', async () => {
  const env = fakeAppViewDesktop()
  const bridge = { ...env.bridge, views: { ...env.bridge.views, subscribe: env.bridge.views.subscribe } }
  let receive
  bridge.views.subscribe = (listener) => { receive = listener; return () => { receive = undefined } }
  const roster = createSource({ ready: true, browser: true, bots: [{ id: 'a' }], byId: { a: { id: 'a' } } })
  const ui = createSource({ details: 'a', view: 'browser', inbox: false, renaming: false, tab: null, panelYield: false })
  const emptied = []
  const call = (endpoint, payload, signal) => {
    if (endpoint !== 'browser-wait') return Promise.resolve(true)
    return new Promise((resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })
  }
  const ctl = createBrowserController({
    bridge,
    call,
    store: { roster, ui },
    resolveOwner: id => (id === 'a' ? { ownerId: 'a', detailsId: 'a', isClassic: false } : null),
    yieldBrowser: () => false,
    onTabsEmptied: (botId) => {
      emptied.push(botId)
      ui.set(state => (state.view === 'browser' ? { ...state, view: 'details' } : state))
    },
  })
  const stop = ctl.start()
  const inst = ctl.browsers
  inst.ensureTabs('a')
  receive({ type: 'created', botId: 'a', tabId: 'only-tab', url: 'https://one.example/', loading: false, live: true })
  await tick(); await tick()
  assert.deepEqual(inst.tabs.getSnapshot().a, { ids: ['only-tab'], active: 'only-tab' })
  assert.equal(ui.getSnapshot().view, 'browser')

  receive({ type: 'closed', botId: 'a', tabId: 'only-tab', activeTabId: null })
  assert.equal(inst.tabs.getSnapshot().a, undefined)
  assert.deepEqual(emptied, ['a'])
  assert.equal(ui.getSnapshot().view, 'details', 'panel falls back to details instead of tab-less browser view')
  stop()
})

test('background closed never hijacks active blank tab, normal closeTab preserves adjacent tab, and sync sets entry.blankHasContent', async () => {
  const env = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  for (const [tabId, url] of [['A', 'https://a.example/'], ['B', 'https://b.example/'], ['M', 'https://m.example/']]) {
    env.seedMain(tabId, 'a', url)
    env.emit({ type: 'created', botId: 'a', tabId, url, loading: false, live: true })
  }
  await tick(); await tick()

  // User opens a blank tab C (not yet placed in main, so main's #active lags on A/M).
  const blankTab = browsers.openTab('a')
  assert.equal(browsers.tabs.getSnapshot().a.active, blankTab)

  // Background tab B closes (even if a stale activeTabId arrives): blank tab C stays active!
  env.liveNative.delete('B')
  env.emit({ type: 'closed', botId: 'a', tabId: 'B', activeTabId: 'A' })
  assert.equal(browsers.tabs.getSnapshot().a.active, blankTab, 'background tab close must not hijack active blank tab')

  // Closing normal active middle tab M via closeTab keeps adjacent tab (blankTab), not MRU activeTabId A.
  browsers.activate('a', 'M')
  const baseClose = env.bridge.views.close
  env.bridge.views.close = async (botId, tabId) => {
    const res = await baseClose(botId, tabId)
    env.emit({ type: 'closed', botId, tabId, activeTabId: 'A' })
    return res
  }
  await browsers.closeTab('a', 'M')
  assert.equal(browsers.tabs.getSnapshot().a.active, blankTab, 'local closeTab of normal middle tab preserves adjacent tab over MRU activeTabId')

  // Delayed closed event after local closeTab of an active popup converges to openerId only if user did not switch tabs.
  env.bridge.views.close = baseClose
  env.seedMain('P-delay', 'a', 'https://pop.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'P-delay', url: 'https://pop.example/', loading: false, live: true })
  await tick(); await tick()
  await browsers.closeTab('a', 'P-delay')
  assert.equal(browsers.tabs.getSnapshot().a.active, blankTab)
  env.emit({ type: 'closed', botId: 'a', tabId: 'P-delay', activeTabId: 'A', openerId: 'A' })
  assert.equal(browsers.tabs.getSnapshot().a.active, 'A', 'delayed closed converges local popup close onto openerId')

  // Same delayed path, but user explicitly switched to blankTab before closed arrived: user choice wins.
  env.seedMain('P-race', 'a', 'https://pop2.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'P-race', url: 'https://pop2.example/', loading: false, live: true })
  await tick(); await tick()
  await browsers.closeTab('a', 'P-race')
  browsers.activate('a', 'A')
  env.emit({ type: 'closed', botId: 'a', tabId: 'P-race', activeTabId: blankTab, openerId: blankTab })
  assert.equal(browsers.tabs.getSnapshot().a.active, 'A', 'concurrent user tab switch beats delayed popup close openerId')

  // create() after views.sync() propagates entry.blankHasContent = true so later observe preserves about:blank.
  const baseSync = env.bridge.views.sync
  env.bridge.views.sync = async (botId) => (await baseSync(botId)).map(v => (
    v.tabId === 'blank-written' ? { ...v, blankHasContent: true } : v
  ))
  env.seedMain('blank-written', 'a', 'about:blank', false)
  env.emit({ type: 'created', botId: 'a', tabId: 'blank-written', url: 'about:blank', loading: false, live: true, blankHasContent: false })
  await tick(); await tick(); await tick()
  assert.equal(browsers.pages.getSnapshot()['blank-written']?.blankHasContent, true)
  assert.equal(browsers.pages.getSnapshot()['blank-written']?.url, 'about:blank')
  // Subsequent changed event without blankHasContent (e.g. title update) triggers observe(entry) -> must keep blankHasContent!
  env.emit({ type: 'changed', botId: 'a', tabId: 'blank-written', url: 'about:blank', title: 'Written', loading: false, live: true, blankHasContent: true })
  await tick()
  assert.equal(browsers.pages.getSnapshot()['blank-written']?.blankHasContent, true)
  assert.equal(browsers.pages.getSnapshot()['blank-written']?.url, 'about:blank')
  browsers.dispose()
})

test('closeTab closes native view even when renderer views lacks tab after reload, and observe clears blankHasContent when about:blank empties', async () => {
  // 1. After renderer reload, restored background popup is absent from renderer `views` map
  //    but still live in main's BotViews.#views; closeTab must still invoke bridge.views.close().
  const env = fakeAppViewDesktop()
  env.storage.setItem(STORAGE.browsers, JSON.stringify({
    a: {
      tabs: [
        { id: 'O', url: 'https://opener.example/', title: 'Opener' },
        { id: 'P-bg', url: 'https://popup.example/', title: 'Popup' },
      ],
      active: 'O',
    },
  }))
  env.seedMain('O', 'a', 'https://opener.example/')
  env.seedMain('P-bg', 'a', 'https://popup.example/')
  const browsers = createBotBrowsers({ bridge: env.bridge, createSource, storage: env.storage, document: env.doc })
  browsers.ensureTabs('a')
  await browsers.show('O', BOX)
  // P-bg was never opened in renderer `views`, yet lives in main's liveNative.
  assert.equal(await browsers.closeTab('a', 'P-bg'), true)
  assert.equal(env.calls.some(c => c.type === 'close' && c.tabId === 'P-bg'), true, 'closeTab must close native view even when absent from renderer views map')
  assert.equal(env.liveNative.has('P-bg'), false, 'native popup must not be orphaned in main')
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['O'], active: 'O' })

  // Placeholder tab that does NOT exist in main still closes cleanly via closeNativeView sync reconciliation.
  const placeholder = browsers.openTab('a')
  assert.equal(await browsers.closeTab('a', placeholder), true)
  assert.deepEqual(browsers.tabs.getSnapshot().a, { ids: ['O'], active: 'O' })

  // 2. When an about:blank popup with blankHasContent: true becomes empty again (both with url:'about:blank'
  //    and with a partial change omitting url), observe() must clear blankHasContent to false and url to ''.
  const baseSync = env.bridge.views.sync
  env.bridge.views.sync = async (botId) => (await baseSync(botId)).map(v => (
    v.tabId === 'blank-clear' ? { ...v, blankHasContent: true } : v
  ))
  env.seedMain('blank-clear', 'a', 'about:blank', false)
  env.emit({ type: 'created', botId: 'a', tabId: 'blank-clear', url: 'about:blank', title: 'Receipt', loading: false, live: true, blankHasContent: true })
  await tick(); await tick(); await tick()
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.blankHasContent, true)
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.url, 'about:blank')

  // Partial update omitting url (element.getURL() is still 'about:blank') with blankHasContent: false:
  env.emit({ type: 'changed', botId: 'a', tabId: 'blank-clear', title: '', loading: false, live: true, blankHasContent: false })
  await tick()
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.blankHasContent, false, 'partial change clearing blankHasContent must update pages')
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.url, '', 'cleared about:blank popup normalizes url back to empty string')

  // Re-mark blankHasContent: true, then clear via full main changed event with url: 'about:blank', blankHasContent: false:
  env.emit({ type: 'changed', botId: 'a', tabId: 'blank-clear', url: 'about:blank', title: 'Again', loading: false, live: true, blankHasContent: true })
  await tick()
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.blankHasContent, true)
  env.emit({ type: 'changed', botId: 'a', tabId: 'blank-clear', url: 'about:blank', title: '', loading: false, live: true, blankHasContent: false })
  await tick()
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.blankHasContent, false, 'full changed event clearing blankHasContent must update pages')
  assert.equal(browsers.pages.getSnapshot()['blank-clear']?.url, '')
  browsers.dispose()
})

test('browserCloseTab fires onTabsEmptied once, placeholder close avoids stale localActiveClosed, and closedIds tombstones stay bounded', async () => {
  // 1. browserCloseTab emptying the last tab invokes onTabsEmptied exactly once (not both in offTabs and after closeTab).
  const env = fakeAppViewDesktop()
  const roster = createSource({ ready: true, browser: true, bots: [{ id: 'a' }], byId: { a: { id: 'a' } } })
  const ui = createSource({ details: 'a', view: 'browser', inbox: false, renaming: false, tab: null, panelYield: false })
  const emptied = []
  const call = (endpoint, _payload, signal) => {
    if (endpoint !== 'browser-wait') return Promise.resolve(true)
    return new Promise((_resolve, reject) => {
      signal?.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true })
    })
  }
  const ctl = createBrowserController({
    bridge: env.bridge,
    call,
    store: { roster, ui },
    resolveOwner: id => (id === 'a' ? { ownerId: 'a', detailsId: 'a', isClassic: false } : null),
    yieldBrowser: () => false,
    onTabsEmptied: (botId) => {
      emptied.push(botId)
      ui.set(state => (state.view === 'browser' ? { ...state, view: 'details' } : state))
    },
  })
  const stop = ctl.start()
  env.seedMain('T1', 'a', 'https://one.example/')
  env.emit({ type: 'created', botId: 'a', tabId: 'T1', url: 'https://one.example/', loading: false, live: true })
  await tick(); await tick()
  await ctl.actions.browserCloseTab('a', 'T1')
  assert.deepEqual(emptied, ['a'], 'browserCloseTab must trigger onTabsEmptied once')
  stop()

  // 2. Closing a placeholder tab never created in main must not record localActiveClosed
  //    (so a stray closed event with that id cannot later hijack active tab), and closedIds
  //    evicts old tombstones once past its cap while still blocking recent late created events.
  const env2 = fakeAppViewDesktop()
  const browsers = createBotBrowsers({ bridge: env2.bridge, createSource, storage: env2.storage, document: env2.doc })
  env2.seedMain('A', 'a', 'https://a.example/')
  env2.emit({ type: 'created', botId: 'a', tabId: 'A', url: 'https://a.example/', loading: false, live: true })
  env2.seedMain('B', 'a', 'https://b.example/')
  env2.emit({ type: 'created', botId: 'a', tabId: 'B', url: 'https://b.example/', loading: false, live: true })
  await tick(); await tick()
  const placeholder = browsers.openTab('a')
  assert.equal(await browsers.closeTab('a', placeholder), true)
  assert.equal(browsers.tabs.getSnapshot().a.active, 'B')
  // Even if a stray closed event referencing placeholder arrived later with openerId 'A',
  // placeholder was never a native view so active stays 'B'.
  env2.emit({ type: 'closed', botId: 'a', tabId: placeholder, activeTabId: 'A', openerId: 'A' })
  assert.equal(browsers.tabs.getSnapshot().a.active, 'B')

  // Emit >512 closed events: the oldest tombstone is evicted while the newest still blocks resurrection.
  for (let i = 0; i < 520; i += 1) {
    env2.emit({ type: 'closed', botId: 'a', tabId: `old-${i}` })
  }
  env2.emit({ type: 'created', botId: 'a', tabId: 'old-519', url: 'https://recent.example/', loading: false, live: true })
  assert.equal(browsers.tabs.getSnapshot().a.ids.includes('old-519'), false, 'recent closed tab stays tombstoned')
  env2.emit({ type: 'created', botId: 'a', tabId: 'old-0', url: 'https://evicted.example/', loading: false, live: true })
  assert.equal(browsers.tabs.getSnapshot().a.ids.includes('old-0'), true, 'oldest tombstone evicted past bound')
  browsers.dispose()
})
