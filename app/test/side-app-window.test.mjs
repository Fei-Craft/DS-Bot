import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SIDE_APP_ACTION_TIMEOUT_MS, SIDE_APP_PAGE, SIDE_APP_WINDOW_MIN, SIDE_APP_WINDOW_SIZE, createSideAppWindow, sideAppActionTimeoutMs } from '../src/side-app-window.mjs'

const ORIGIN = 'http://127.0.0.1:7777'
const PRIMARY = { workArea: { x: 0, y: 0, width: 1920, height: 1080 } }
const SECOND = { workArea: { x: 1920, y: 0, width: 1280, height: 800 } }

function fakeWindow(options) {
  const win = new EventEmitter()
  const contents = new EventEmitter()
  Object.assign(contents, {
    sent: [], handlers: [],
    send: (channel, value) => contents.sent.push([channel, value]),
    setWindowOpenHandler: handler => { contents.openHandler = handler },
  })
  Object.assign(win, {
    options, webContents: contents, destroyed: false, visible: false, minimized: false, fullScreen: false, fullScreenCalls: [], focused: 0, loaded: [],
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
    isMaximized: () => win.maximized === true,
    maximize: () => { win.maximized = true; win.emit('maximize') },
    showInactive: () => { win.shownInactive = true; win.visible = true; win.emit('show') },
    isFullScreen: () => win.fullScreen,
    setFullScreen: (value) => { win.fullScreenCalls.push(value); win.fullScreen = Boolean(value) },
    getNormalBounds: () => ({ x: options.x, y: options.y, width: options.width, height: options.height }),
    getBounds: () => ({ x: options.x, y: options.y, width: options.width, height: options.height }),
    getContentBounds: () => win.getBounds(),
    show: () => { win.visible = true; win.emit('show') },
    hide: () => { win.visible = false; win.emit('hide') },
    focus: () => { win.focused += 1 },
    restore: () => { win.minimized = false; win.emit('restore') },
    destroy: () => { if (win.destroyed) return; win.destroyed = true; win.visible = false; win.emit('closed') },
    loadURL: url => { win.loaded.push(url) },
  })
  return win
}

function setup(t, { displays = [PRIMARY], origin = ORIGIN, platform, onBeforeClose, onNavigate, getCursorScreenPoint } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-side-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const windows = []
  const closed = []
  const manager = createSideAppWindow({
    BrowserWindow: class { constructor(options) { const win = fakeWindow(options); windows.push(win); return win } },
    screen: { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0], getCursorScreenPoint },
    boundsFile: join(dir, 'side-app-window-bounds.json'),
    getOrigin: () => origin,
    preloadPath: '/app/src/side-app-preload.cjs',
    platform,
    onBeforeClose,
    onNavigate,
    onClosed: reason => closed.push(reason),
  })
  return { manager, windows, closed, dir }
}

test('Side App mouse navigation uses the side window coordinates and only consumes handled commands', (t) => {
  const calls = []
  let cursor
  const { manager } = setup(t, {
    onNavigate: (direction, point) => { calls.push([direction, point]); return direction === 'back' },
    getCursorScreenPoint: () => cursor,
  })
  const { window } = manager.open()
  const { x, y } = window.getContentBounds()
  cursor = { x: x + 17, y: y + 51 }
  let prevented = 0
  const event = { preventDefault: () => { prevented += 1 } }
  window.emit('app-command', event, 'browser-refresh')
  window.emit('app-command', event, 'browser-backward')
  cursor = undefined
  window.emit('app-command', event, 'browser-forward')
  manager.close()
  window.emit('app-command', event, 'browser-backward')
  assert.deepEqual(calls, [['back', { x: 17, y: 51 }], ['forward', null]])
  assert.equal(prevented, 1)
})

test('the first open builds one window for the Side App page with the narrow bridge', (t) => {
  const { manager, windows } = setup(t)
  const opened = manager.open()
  assert.equal(windows.length, 1)
  assert.equal(opened.reused, false)
  const [win] = windows
  assert.equal(win.loaded[0], `${ORIGIN}/${SIDE_APP_PAGE}`)
  const { webPreferences } = win.options
  assert.equal(webPreferences.contextIsolation, true)
  assert.equal(webPreferences.sandbox, true)
  assert.equal(webPreferences.nodeIntegration, false)
  assert.equal(webPreferences.webviewTag, false)
  assert.equal(webPreferences.preload, '/app/src/side-app-preload.cjs')
  assert.deepEqual(webPreferences.additionalArguments, [`--ds-bot-side-app=${ORIGIN}`])
  assert.equal(win.options.minWidth, SIDE_APP_WINDOW_MIN.width)
  assert.equal(win.options.minHeight, SIDE_APP_WINDOW_MIN.height)
  assert.equal(win.options.width, SIDE_APP_WINDOW_SIZE.width)
  assert.equal(win.options.height, SIDE_APP_WINDOW_SIZE.height)
  assert.equal(win.visible, false, 'it waits for its first paint')
  win.emit('ready-to-show')
  assert.equal(win.visible, true)
})

test('a second open brings the same window back instead of building another', (t) => {
  const { manager, windows } = setup(t)
  const first = manager.open()
  first.window.emit('ready-to-show')
  first.window.minimized = true
  const second = manager.open()
  assert.equal(windows.length, 1)
  assert.equal(second.reused, true)
  assert.equal(second.generation, first.generation)
  assert.equal(first.window.minimized, false)
  assert.equal(first.window.focused, 1)
  assert.equal(first.window.visible, true)
})

test('the window stays on its own page and opens no second window', (t) => {
  const { manager, windows } = setup(t)
  const { window: win } = manager.open()
  const prevented = []
  const at = url => { const event = { preventDefault: () => prevented.push(url) }; win.webContents.emit('will-navigate', event, url) }
  at(`${ORIGIN}/${SIDE_APP_PAGE}?x=1`)
  at(`${ORIGIN}/${SIDE_APP_PAGE}`)
  assert.deepEqual(prevented, [])
  at(`${ORIGIN}/`)
  at(`${ORIGIN}/index.html`)
  at('https://example.com/')
  at('file:///C:/Windows/system32')
  assert.equal(prevented.length, 4)
  assert.deepEqual(win.webContents.openHandler({ url: `${ORIGIN}/${SIDE_APP_PAGE}` }), { action: 'deny' })
})

test('a subframe cannot navigate or redirect onto a privileged app path', (t) => {
  const { manager } = setup(t)
  const { window: win } = manager.open()
  const contents = win.webContents
  const ticket = 'AbCdEfGhIjKlMnOpQrStUvWxYz012345'
  const page = `${ORIGIN}/${SIDE_APP_PAGE}`
  const canvas = (rest) => `${ORIGIN}/api/bot-canvas/${ticket}/${rest}`
  const canvasDoc = (rest) => `${ORIGIN}/api/bot-canvas/doc/${ticket}/${rest}`
  const deepView = `${ORIGIN}/api/bot/deep-view-html-frame.html`
  const mockFrame = (self, ancestors = []) => {
    let parent = null
    for (let depth = ancestors.length - 1; depth >= 0; depth -= 1) {
      parent = { url: ancestors[depth].url ?? '', origin: ancestors[depth].origin ?? '', parent }
    }
    return { url: self.url ?? '', origin: self.origin ?? '', parent }
  }
  const main = { url: page, origin: ORIGIN }
  const srcdoc = () => mockFrame({ url: 'about:srcdoc', origin: 'null' }, [main])
  const blank = () => mockFrame({ url: 'about:blank', origin: 'null' }, [main])
  const wrapper = { url: canvas('entry.html'), origin: 'null' }
  const innerDoc = () => mockFrame({ url: canvasDoc('entry.html'), origin: 'null' }, [wrapper, main])
  const trusted = { url: page, origin: ORIGIN }
  const emit = (name, { url, frame, initiator = null, isMainFrame = false }) => {
    let prevented = false
    const details = {
      url,
      isMainFrame,
      frame,
      initiator,
      preventDefault() { prevented = true },
    }
    contents.emit(name, details, url, false, isMainFrame, isMainFrame ? 0 : 1, 1)
    return prevented
  }

  // An untrusted preview stays inside itself. The app page, its settings and the
  // sandbox cards are privileged routes of the same origin.
  for (const url of [ORIGIN + '/', page, `${ORIGIN}/settings`, deepView, 'https://attacker.example/']) {
    assert.equal(emit('will-frame-navigate', { url, frame: srcdoc() }), true, url)
  }
  assert.equal(emit('will-frame-navigate', { url: 'about:srcdoc', frame: srcdoc() }), false)
  assert.equal(emit('will-frame-navigate', { url: page, frame: blank() }), true)
  assert.equal(emit('will-frame-navigate', { url: canvasDoc('sibling.html'), frame: innerDoc() }), false)
  assert.equal(emit('will-frame-navigate', { url: page, frame: innerDoc() }), true)
  assert.equal(emit('will-frame-navigate', { url: canvas('sibling.html'), frame: innerDoc() }), true)
  // The trusted page may mount a canvas wrapper or the Deep View card; an untrusted
  // initiator may not, and the inner document route is never a direct child of the page.
  assert.equal(emit('will-frame-navigate', { url: canvas('entry.html'), frame: blank(), initiator: trusted }), false)
  assert.equal(emit('will-frame-navigate', { url: canvas('entry.html'), frame: blank(), initiator: null }), true)
  assert.equal(emit('will-frame-navigate', { url: canvasDoc('entry.html'), frame: blank(), initiator: trusted }), true)
  assert.equal(emit('will-frame-navigate', { url: deepView, frame: blank(), initiator: trusted }), false)
  assert.equal(emit('will-frame-navigate', { url: deepView, frame: blank(), initiator: null }), true)
  // The top frame is still will-navigate's job. This listener does not decide it.
  assert.equal(emit('will-frame-navigate', { url: `${ORIGIN}/`, isMainFrame: true }), false)

  // A server redirect never fires will-frame-navigate. The top frame stays on this
  // page; a subframe answers the same guard, including the deprecated positional url.
  assert.equal(emit('will-redirect', { url: page, isMainFrame: true }), false)
  assert.equal(emit('will-redirect', { url: `${page}?x=1`, isMainFrame: true }), false)
  assert.equal(emit('will-redirect', { url: `${ORIGIN}/`, isMainFrame: true }), true)
  assert.equal(emit('will-redirect', { url: `${ORIGIN}/settings`, isMainFrame: true }), true)
  assert.equal(emit('will-redirect', { url: 'https://attacker.example/', isMainFrame: true }), true)
  assert.equal(emit('will-redirect', { url: canvasDoc('page2.html'), frame: innerDoc() }), false)
  assert.equal(emit('will-redirect', { url: page, frame: innerDoc() }), true)
  assert.equal(emit('will-redirect', { url: `${ORIGIN}/`, frame: srcdoc() }), true)
  let prevented = false
  contents.emit('will-redirect', {
    isMainFrame: false,
    frame: srcdoc(),
    initiator: null,
    preventDefault() { prevented = true },
  }, `${ORIGIN}/settings`, false, false, 1, 1)
  assert.equal(prevented, true, 'the positional url form is guarded as well')
  assert.doesNotThrow(() => contents.emit('will-redirect', { url: `${ORIGIN}/`, isMainFrame: true }))
})

test('a Side App preview redirect stays on the approved origin before commit', (t) => {
  const { manager } = setup(t)
  const main = { origin: ORIGIN, url: `${ORIGIN}/${SIDE_APP_PAGE}`, parent: null }
  const frame = { origin: 'null', url: 'about:blank', parent: main, frameTreeNodeId: 1 }
  const preview = 'http://127.0.0.1:5173'
  const prevented = (win, event, url) => {
    let blocked = false
    win.webContents.emit(event, { url, isMainFrame: false, frame: { ...frame }, initiator: main, preventDefault: () => { blocked = true } })
    return blocked
  }
  const { window } = manager.open()
  assert.equal(prevented(window, 'will-frame-navigate', `${preview}/start`), false)
  assert.equal(prevented(window, 'will-redirect', `${preview}/next`), false)
  assert.equal(prevented(window, 'will-redirect', 'http://127.0.0.1:5174/next'), true)
  manager.close()
  const { window: reopened } = manager.open()
  assert.equal(prevented(reopened, 'will-redirect', `${preview}/next`), true, 'approval belongs to the old window')
})

test('a link the page opens goes to the system browser, and only an http(s) one', (t) => {
  const outside = []
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-side-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const windows = []
  const manager = createSideAppWindow({
    BrowserWindow: class { constructor(options) { const win = fakeWindow(options); windows.push(win); return win } },
    screen: { getAllDisplays: () => [PRIMARY], getPrimaryDisplay: () => PRIMARY },
    boundsFile: join(dir, 'side-app-window-bounds.json'),
    getOrigin: () => ORIGIN,
    preloadPath: '/app/src/side-app-preload.cjs',
    openExternal: url => outside.push(url),
  })
  const { window: win } = manager.open()
  assert.deepEqual(win.webContents.openHandler({ url: 'https://example.com/docs' }), { action: 'deny' })
  assert.deepEqual(win.webContents.openHandler({ url: 'http://example.com/' }), { action: 'deny' })
  assert.deepEqual(outside, ['https://example.com/docs', 'http://example.com/'])
  // Anything else the page tries to open is refused without reaching the system.
  for (const url of ['file:///C:/Windows/system32', 'javascript:alert(1)', 'about:blank', '', undefined]) {
    assert.deepEqual(win.webContents.openHandler({ url }), { action: 'deny' })
  }
  assert.equal(outside.length, 2)
})

test('first paint while in the tray waits for an inactive restore', t => {
  const { manager } = setup(t)
  const { window } = manager.open()
  manager.follow(false)
  window.emit('ready-to-show')
  assert.equal(window.visible, false)
  manager.follow(true)
  assert.equal(window.visible, true)
  assert.equal(window.shownInactive, true)
})

test('a maximized side window reopens maximized on first show', t => {
  const { manager } = setup(t)
  const first = manager.open().window
  first.emit('ready-to-show')
  first.maximize()
  manager.close()
  const next = manager.open().window
  assert.equal(next.isMaximized(), false)
  next.emit('ready-to-show')
  assert.equal(next.isMaximized(), true)
  manager.close()
})

test('the window follows the main window into the tray and back out', (t) => {
  const { manager, windows } = setup(t)
  const { window: win } = manager.open()
  win.emit('ready-to-show')
  manager.follow(false)
  assert.equal(win.visible, false)
  // The user can still open it on its own while the main window is away.
  manager.follow(false)
  assert.equal(win.visible, false)
  manager.follow(true)
  assert.equal(win.visible, true)
  // A window the user minimized stays minimized when the main window comes back.
  win.minimized = true
  manager.follow(true)
  assert.equal(win.minimized, true)
})

test('a crashed page is dropped, reported, and leaves no window behind', (t) => {
  const { manager, windows, closed } = setup(t)
  const first = manager.open()
  first.window.webContents.emit('render-process-gone')
  assert.equal(first.window.isDestroyed(), true)
  assert.deepEqual(closed, ['crash'])
  assert.equal(manager.isOpen(), false)
  const second = manager.open()
  assert.equal(windows.length, 2)
  assert.notEqual(second.generation, first.generation, 'a late message from the first page names an old window')
  first.window.webContents.emit('render-process-gone')
  assert.equal(manager.window(), second.window)
  assert.deepEqual(closed, ['crash'])
})

for (const [reason, close] of [
  ['closed', (manager) => manager.close()],
  ['user-closed', (_manager, win) => { win.emit('close'); win.destroy() }],
  ['crash', (_manager, win) => win.webContents.emit('render-process-gone')],
]) {
  test(`the ${reason} path allows child views to detach before destroying the window`, t => {
    let beforeCloseCalls = 0
    const { manager, closed } = setup(t, { onBeforeClose: () => {
      beforeCloseCalls += 1
      assert.equal(manager.window(), win)
      assert.equal(win.isDestroyed(), false)
      childViews.clear()
    } })
    const { window: win } = manager.open()
    const childViews = new Set([{}])
    win.on('closed', () => assert.equal(childViews.size, 0))
    close(manager, win)
    assert.equal(beforeCloseCalls, 1)
    assert.equal(win.isDestroyed(), true)
    assert.deepEqual(closed, [reason])
  })
}

test('closing flushes the window size and reports it once', (t) => {
  const { manager, windows, closed } = setup(t)
  const { window: win } = manager.open()
  win.emit('ready-to-show')
  win.emit('resize')
  manager.close()
  assert.equal(win.isDestroyed(), true)
  assert.deepEqual(closed, ['closed'])
  assert.equal(manager.isOpen(), false)
  manager.close()
  assert.deepEqual(closed, ['closed'])
})

test('programmatic close still flushes and destroys after the window has begun closing', (t) => {
  const { manager, closed, dir } = setup(t)
  const first = manager.open()
  const win = first.window
  win.emit('ready-to-show')
  Object.assign(win.options, { x: 40, y: 60, width: 640, height: 520 })
  win.emit('resize')
  win.emit('close')
  assert.equal(manager.isOpen(), false, 'the close event has already marked the window as leaving')
  assert.equal(win.isDestroyed(), false)
  manager.close()
  assert.equal(win.isDestroyed(), true, 'close() still destroys a window that is already closing')
  assert.deepEqual(closed, ['user-closed'])
  assert.equal(manager.isOpen(), false)
  const saved = JSON.parse(readFileSync(join(dir, 'side-app-window-bounds.json'), 'utf8'))
  assert.equal(saved.width, 640)
  assert.equal(saved.height, 520)
  const second = manager.open()
  assert.equal(second.reused, false)
  assert.notEqual(second.generation, first.generation)
  assert.equal(manager.isOpen(), true)
})

test('a window the user closes is reported apart from a window the main window closes', (t) => {
  const { manager, windows, closed } = setup(t)
  const { window: win } = manager.open()
  win.emit('ready-to-show')
  win.destroy()
  assert.deepEqual(closed, ['user-closed'])
  assert.equal(manager.isOpen(), false)
})

test('a window whose display was unplugged comes back onto the primary one', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-side-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const file = join(dir, 'side-app-window-bounds.json')
  const build = (displays) => {
    const windows = []
    const manager = createSideAppWindow({
      BrowserWindow: class { constructor(options) { const win = fakeWindow(options); windows.push(win); return win } },
      screen: { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0] },
      boundsFile: file, getOrigin: () => ORIGIN, preloadPath: '/preload.cjs',
    })
    manager.open()
    return { manager, window: windows[0] }
  }
  // First on the second screen: the size and place are written when the window closes.
  const far = build([PRIMARY, SECOND])
  far.window.show()
  // The user drags it onto the second screen and closes it there.
  Object.assign(far.window.options, { x: 1920, y: 0 })
  far.window.emit('resize')
  far.manager.close()
  const kept = build([PRIMARY, SECOND]).window
  assert.deepEqual(
    { x: kept.options.x, y: kept.options.y, width: kept.options.width, height: kept.options.height },
    { x: 1920, y: 0, width: SIDE_APP_WINDOW_SIZE.width, height: SIDE_APP_WINDOW_SIZE.height },
    'a window that still has its screen keeps its place',
  )
  // Then the second screen is gone.
  const back = build([PRIMARY]).window
  assert.equal(back.options.x, Math.round((PRIMARY.workArea.width - SIDE_APP_WINDOW_SIZE.width) / 2))
  assert.equal(back.options.y, Math.round((PRIMARY.workArea.height - SIDE_APP_WINDOW_SIZE.height) / 2))
  assert.equal(back.options.width, SIDE_APP_WINDOW_SIZE.width)
})

test('nothing opens before the app has an origin to serve', (t) => {
  const { manager, windows } = setup(t, { origin: null })
  assert.equal(manager.open(), undefined)
  assert.equal(windows.length, 0)
  assert.equal(manager.send('x', {}), false)
})

test('messages carry the window number and only go to an open window', (t) => {
  const { manager } = setup(t)
  assert.equal(manager.send('ds-bot:side-app-snapshot', { a: 1 }), false)
  const { window: win, generation } = manager.open()
  assert.equal(manager.send('ds-bot:side-app-snapshot', { a: 1 }), true)
  assert.deepEqual(win.webContents.sent, [['ds-bot:side-app-snapshot', { generation, payload: { a: 1 } }]])
})

test('macOS follow(false) exits native fullscreen before hiding and cancels hide if follow(true) arrives first', (t) => {
  const { manager } = setup(t, { platform: 'darwin' })
  const { window: win } = manager.open()
  win.emit('ready-to-show')
  win.fullScreen = true

  // Hiding while fullscreen exits native fullscreen first instead of calling win.hide() directly.
  manager.follow(false)
  manager.follow(false)
  assert.deepEqual(win.fullScreenCalls, [false], 'exits native fullscreen once')
  assert.equal(win.visible, true, 'does not hide directly while leaving fullscreen')

  // Completing fullscreen exit hides the window.
  win.emit('leave-full-screen')
  assert.equal(win.visible, false, 'hides once leave-full-screen fires')

  // Restoring and re-entering fullscreen: if follow(true) cancels before leave-full-screen, stay visible.
  manager.follow(true)
  assert.equal(win.visible, true)
  win.fullScreen = true
  win.fullScreenCalls.length = 0
  manager.follow(false)
  assert.deepEqual(win.fullScreenCalls, [false])
  manager.follow(true)
  win.emit('leave-full-screen')
  assert.equal(win.visible, true, 'cancelled fullscreen hide must not hide the restored window')
})

test('sideAppActionTimeoutMs exempts interactive dialogs while keeping the 30s timeout for non-interactive actions', () => {
  for (const name of ['folderPick', 'importAvatars', 'signIn', 'browserPick', 'connectorConnect', 'secretUnlock']) {
    assert.equal(sideAppActionTimeoutMs(name), null, `${name} should not abort on a fixed 30s timer`)
  }
  for (const name of ['closePanel', 'draftInsert', 'browserShow', 'setRightPanelTab']) {
    assert.equal(sideAppActionTimeoutMs(name), SIDE_APP_ACTION_TIMEOUT_MS, `${name} keeps the 30s IPC timeout`)
  }
})
