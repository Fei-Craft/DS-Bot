import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, test } from 'node:test'
import {
  DEFAULT_QUICK_ASSISTANT_BINDING,
  bindingToAccelerator,
  computeQuickAssistantBounds,
  createGlobalShortcutManager,
  createQuickAssistant,
  isWaylandSession,
} from '../src/quick-assistant.mjs'

class FakeQuickWindow extends EventEmitter {
  constructor(options) {
    super()
    this.options = options
    this.bounds = { x: options.x ?? 0, y: options.y ?? 0, width: options.width ?? 640, height: options.height ?? 460 }
    this.visible = Boolean(options.show)
    this.destroyed = false
    this.focused = 0
    this.shown = 0
    this.hidden = 0
    this.loadedUrls = []
    this.alwaysOnTopCalls = []
    this.workspacesCalls = []
    this.sent = []
    this.windowOpenHandler = null
    const wc = new EventEmitter()
    wc.isDestroyed = () => this.destroyed
    wc.send = (channel, ...args) => { this.sent.push({ channel, args }) }
    wc.setWindowOpenHandler = (fn) => { this.windowOpenHandler = fn }
    this.webContents = wc
  }
  isDestroyed() { return this.destroyed }
  isVisible() { return this.visible }
  getBounds() { return { ...this.bounds } }
  setBounds(next) { this.bounds = { ...this.bounds, ...next } }
  show() { this.visible = true; this.shown += 1 }
  hide() { this.visible = false; this.hidden += 1 }
  focus() { this.focused += 1 }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed') }
  loadURL(url) { this.loadedUrls.push(url); return Promise.resolve() }
  setAlwaysOnTop(flag, level) { this.alwaysOnTopCalls.push({ flag, level }) }
  setVisibleOnAllWorkspaces(flag, opts) { this.workspacesCalls.push({ flag, opts }) }
}

function fakeGlobalShortcut({ reject = new Set() } = {}) {
  const handlers = new Map()
  let unregisterAllCount = 0
  return {
    handlers,
    get unregisterAllCount() { return unregisterAllCount },
    register(accel, fn) {
      if (reject.has(accel)) return false
      handlers.set(accel, fn)
      return true
    },
    unregister(accel) {
      handlers.delete(accel)
    },
    unregisterAll() {
      unregisterAllCount += 1
      handlers.clear()
    },
    press(accel) {
      handlers.get(accel)?.()
    },
  }
}

describe('global shortcut manager', () => {
  test('registers default Alt+Shift+Space, triggers callback, persists updates, and unregisters on dispose', () => {
    const dir = mkdtempSync(join(tmpdir(), 'ds-bot-qa-'))
    try {
      const storageFile = join(dir, 'global-shortcuts.json')
      const gs = fakeGlobalShortcut()
      const triggered = []
      const changes = []
      const mgr = createGlobalShortcutManager({
        globalShortcut: gs,
        platform: 'darwin',
        env: {},
        storageFile,
        onTrigger: id => triggered.push(id),
        onChanged: state => changes.push(state),
        log: { warn: () => {} },
      })

      const initial = mgr.install()
      assert.equal(initial.wayland, false)
      assert.equal(initial.items['quick-assistant'].accelerator, 'Alt+Shift+Space')
      assert.equal(initial.items['quick-assistant'].registered, true)
      assert.equal(mgr.getAccelerator('quick-assistant'), 'Alt+Shift+Space')

      gs.press('Alt+Shift+Space')
      assert.deepEqual(triggered, ['quick-assistant'])

      // Rebind to Cmd+Shift+K on macOS
      const updated = mgr.set('quick-assistant', { code: 'KeyK', mod: true, ctrl: false, alt: false, shift: true })
      assert.equal(updated.ok, true)
      assert.equal(updated.state.items['quick-assistant'].accelerator, 'Shift+Command+K')
      assert.equal(gs.handlers.has('Alt+Shift+Space'), false)
      assert.equal(gs.handlers.has('Shift+Command+K'), true)

      // Reload from disk verifies persistence
      const gs2 = fakeGlobalShortcut()
      const mgr2 = createGlobalShortcutManager({
        globalShortcut: gs2,
        platform: 'darwin',
        env: {},
        storageFile,
        log: { warn: () => {} },
      })
      const reloaded = mgr2.install()
      assert.equal(reloaded.items['quick-assistant'].accelerator, 'Shift+Command+K')
      assert.equal(reloaded.items['quick-assistant'].registered, true)

      // Reset restores default
      const resetRes = mgr2.reset('quick-assistant')
      assert.equal(resetRes.ok, true)
      assert.equal(resetRes.state.items['quick-assistant'].accelerator, 'Alt+Shift+Space')

      // Dispose unregisters all global shortcuts
      mgr2.dispose()
      assert.equal(gs2.unregisterAllCount, 1)
      assert.equal(gs2.handlers.size, 0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  test('reports OS conflict inline and restores previous working shortcut', () => {
    const gs = fakeGlobalShortcut({ reject: new Set(['Alt+Shift+Q']) })
    const mgr = createGlobalShortcutManager({
      globalShortcut: gs,
      platform: 'win32',
      env: {},
      log: { warn: () => {} },
    })
    mgr.install()
    assert.equal(mgr.getAccelerator('quick-assistant'), 'Alt+Shift+Space')

    const conflict = mgr.set('quick-assistant', { code: 'KeyQ', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(conflict.ok, false)
    assert.equal(conflict.reason, 'os-conflict')
    assert.equal(conflict.accelerator, 'Alt+Shift+Q')
    // Previous working shortcut stays registered
    assert.equal(mgr.getAccelerator('quick-assistant'), 'Alt+Shift+Space')
    assert.equal(gs.handlers.has('Alt+Shift+Space'), true)
  })

  test('detects Linux Wayland sessions and converts bindings to Electron accelerators', () => {
    assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland' }), true)
    assert.equal(isWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true)
    assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11' }), false)
    assert.equal(isWaylandSession('darwin', { XDG_SESSION_TYPE: 'wayland' }), false)

    assert.equal(bindingToAccelerator(DEFAULT_QUICK_ASSISTANT_BINDING, 'darwin'), 'Alt+Shift+Space')
    assert.equal(bindingToAccelerator({ code: 'KeyJ', mod: true, ctrl: false, alt: false, shift: true }, 'darwin'), 'Shift+Command+J')
    assert.equal(bindingToAccelerator({ code: 'KeyJ', mod: true, ctrl: false, alt: false, shift: true }, 'win32'), 'Control+Shift+J')
  })
})

describe('floating Quick Assistant window', () => {
  test('positions on cursor display, toggles visibility, pins against blur, and hands off to main window', async () => {
    const created = []
    let cursor = { x: 2000, y: 300 }
    let mainVisible = false
    let appHidden = 0
    const openedMain = []

    const qa = createQuickAssistant({
      BrowserWindow: class extends FakeQuickWindow {
        constructor(opts) {
          super(opts)
          created.push(this)
        }
      },
      screen: {
        getCursorScreenPoint: () => cursor,
        getDisplayNearestPoint: (pt) => (pt.x >= 1920
          ? { workArea: { x: 1920, y: 0, width: 1440, height: 900 } }
          : { workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
      },
      app: { hide: () => { appHidden += 1 } },
      nativeTheme: { shouldUseDarkColors: false },
      platform: 'darwin',
      origin: () => 'http://127.0.0.1:41234',
      preload: '/app/preload.cjs',
      ready: () => true,
      isMainVisible: () => mainVisible,
      openMain: (sid) => { openedMain.push(sid) },
      log: { warn: () => {} },
    })

    // Show on secondary display where cursor is located
    assert.equal(qa.toggle(), true)
    assert.equal(created.length, 1)
    const win = created[0]
    assert.equal(win.options.webPreferences.contextIsolation, true)
    assert.equal(win.options.webPreferences.sandbox, true)
    assert.equal(win.options.alwaysOnTop, true)
    assert.equal(win.options.skipTaskbar, true)
    assert.equal(win.loadedUrls[0], 'http://127.0.0.1:41234/?view=quick-assistant')
    assert.equal(win.bounds.x, 1920 + Math.round((1440 - 640) / 2))
    assert.equal(win.bounds.y, Math.round((900 - 460) / 2))
    assert.equal(win.isVisible(), true)
    assert.equal(win.workspacesCalls.some(c => c.flag === true && c.opts?.visibleOnFullScreen === true), true)
    assert.equal(win.sent.some(m => m.channel === 'ds-bot:quick-assistant-shown'), true)

    // Pin prevents auto-hide on blur
    qa.setPinned(true)
    assert.equal(qa.isPinned(), true)
    await new Promise(resolve => setTimeout(resolve, 210))
    win.emit('blur')
    assert.equal(win.isVisible(), true)

    // Unpinning restores auto-hide on blur and returns focus on macOS when main window is hidden
    qa.setPinned(false)
    win.emit('blur')
    assert.equal(win.isVisible(), false)
    assert.equal(appHidden, 1)

    // Show again on primary display after cursor moves
    cursor = { x: 200, y: 200 }
    qa.show()
    assert.equal(win.isVisible(), true)
    assert.equal(win.bounds.x, Math.round((1280 - 640) / 2))

    // Close event hides instead of destroying or quitting
    let prevented = false
    win.emit('close', { preventDefault: () => { prevented = true } })
    assert.equal(prevented, true)
    assert.equal(win.isDestroyed(), false)
    assert.equal(win.isVisible(), false)

    // Open in DS Bot hides floating window and hands off active session
    mainVisible = true
    qa.show()
    qa.openInMain('session-bot-1')
    assert.equal(win.isVisible(), false)
    assert.deepEqual(openedMain, ['session-bot-1'])

    // Destroy cleans up the floating window on quit
    qa.destroy()
    assert.equal(win.isDestroyed(), true)
    assert.equal(qa.window(), null)
  })

  test('clamps bounds within small display work areas', () => {
    const bounds = computeQuickAssistantBounds({ x: 100, y: 50, width: 500, height: 400 }, { width: 640, height: 460 })
    assert.ok(bounds.width <= 476)
    assert.ok(bounds.height <= 376)
    assert.ok(bounds.x >= 100)
    assert.ok(bounds.y >= 50)
  })

  test('confines Quick Assistant webContents to Host origin and routes external links to openExternal', () => {
    const created = []
    const openedExternal = []
    const qa = createQuickAssistant({
      BrowserWindow: class extends FakeQuickWindow {
        constructor(opts) {
          super(opts)
          created.push(this)
        }
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
      },
      platform: 'darwin',
      origin: () => 'http://127.0.0.1:41234',
      preload: '/app/preload.cjs',
      openExternal: (url) => { openedExternal.push(url) },
      log: { warn: () => {} },
    })

    assert.equal(qa.show(), true)
    const win = created[0]
    assert.equal(typeof win.windowOpenHandler, 'function')

    // setWindowOpenHandler always denies popup creation and only hands http(s) URLs to openExternal.
    assert.deepEqual(win.windowOpenHandler({ url: 'https://example.com/docs' }), { action: 'deny' })
    assert.deepEqual(win.windowOpenHandler({ url: 'javascript:alert(1)' }), { action: 'deny' })
    assert.deepEqual(win.windowOpenHandler({ url: 'file:///etc/passwd' }), { action: 'deny' })
    assert.deepEqual(win.windowOpenHandler({ url: 'about:blank' }), { action: 'deny' })
    assert.deepEqual(openedExternal, ['https://example.com/docs'])

    // will-navigate allows same-origin (with trailing slash) and blocks cross-origin / prefix-spoof URLs.
    let sameOriginPrevented = false
    win.webContents.emit('will-navigate', { preventDefault: () => { sameOriginPrevented = true } }, 'http://127.0.0.1:41234/?view=quick-assistant')
    assert.equal(sameOriginPrevented, false)

    let extNavPrevented = false
    win.webContents.emit('will-navigate', { preventDefault: () => { extNavPrevented = true } }, 'https://docs.example.com/')
    assert.equal(extNavPrevented, true)

    let spoofNavPrevented = false
    win.webContents.emit('will-navigate', { preventDefault: () => { spoofNavPrevented = true } }, 'http://127.0.0.1:41234.evil.com/')
    assert.equal(spoofNavPrevented, true)
    assert.deepEqual(openedExternal, [
      'https://example.com/docs',
      'https://docs.example.com/',
      'http://127.0.0.1:41234.evil.com/',
    ])

    // will-redirect allows same-origin main-frame redirect, blocks external main-frame redirect,
    // and blocks subframe redirects without opening externally.
    let sameRedirPrevented = false
    win.webContents.emit('will-redirect', {
      url: 'http://127.0.0.1:41234/?view=quick-assistant&ok=1',
      isMainFrame: true,
      preventDefault: () => { sameRedirPrevented = true },
    })
    assert.equal(sameRedirPrevented, false)

    let extRedirPrevented = false
    win.webContents.emit('will-redirect', {
      url: 'https://redirect.example.com/',
      isMainFrame: true,
      preventDefault: () => { extRedirPrevented = true },
    })
    assert.equal(extRedirPrevented, true)
    assert.equal(openedExternal.at(-1), 'https://redirect.example.com/')

    const countBeforeSubframe = openedExternal.length
    let subRedirPrevented = false
    win.webContents.emit('will-redirect', {
      url: 'https://subframe.example.com/',
      isMainFrame: false,
      preventDefault: () => { subRedirPrevented = true },
    })
    assert.equal(subRedirPrevented, true)
    assert.equal(openedExternal.length, countBeforeSubframe)

    // will-frame-navigate denies all subframe navigations.
    let subNavPrevented = false
    win.webContents.emit('will-frame-navigate', {
      url: 'http://127.0.0.1:41234/',
      isMainFrame: false,
      preventDefault: () => { subNavPrevented = true },
    })
    assert.equal(subNavPrevented, true)

    qa.destroy()
  })
})
