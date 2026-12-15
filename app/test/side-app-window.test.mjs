import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { SIDE_APP_PAGE, SIDE_APP_WINDOW_MIN, SIDE_APP_WINDOW_SIZE, createSideAppWindow } from '../src/side-app-window.mjs'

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
    options, webContents: contents, destroyed: false, visible: false, minimized: false, focused: 0, loaded: [],
    isDestroyed: () => win.destroyed,
    isVisible: () => win.visible,
    isMinimized: () => win.minimized,
    isMaximized: () => false,
    isFullScreen: () => false,
    getNormalBounds: () => ({ x: options.x, y: options.y, width: options.width, height: options.height }),
    getBounds: () => ({ x: options.x, y: options.y, width: options.width, height: options.height }),
    show: () => { win.visible = true; win.emit('show') },
    hide: () => { win.visible = false; win.emit('hide') },
    focus: () => { win.focused += 1 },
    restore: () => { win.minimized = false; win.emit('restore') },
    destroy: () => { if (win.destroyed) return; win.destroyed = true; win.visible = false; win.emit('closed') },
    loadURL: url => { win.loaded.push(url) },
  })
  return win
}

function setup(t, { displays = [PRIMARY], origin = ORIGIN } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-side-app-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const windows = []
  const closed = []
  const manager = createSideAppWindow({
    BrowserWindow: class { constructor(options) { const win = fakeWindow(options); windows.push(win); return win } },
    screen: { getAllDisplays: () => displays, getPrimaryDisplay: () => displays[0] },
    boundsFile: join(dir, 'side-app-window-bounds.json'),
    getOrigin: () => origin,
    preloadPath: '/app/src/side-app-preload.cjs',
    onClosed: reason => closed.push(reason),
  })
  return { manager, windows, closed, dir }
}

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
})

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
