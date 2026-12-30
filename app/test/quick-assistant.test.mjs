import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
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
  validateGlobalBinding,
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
    this.backgroundColors = [options.backgroundColor]
    this.contentProtectionCalls = []
    this.minimumSizeCalls = []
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
  setMinimumSize(w, h) { this.minimumSizeCalls.push({ width: w, height: h }) }
  show() { this.visible = true; this.shown += 1 }
  hide() { this.visible = false; this.hidden += 1 }
  focus() { this.focused += 1 }
  destroy() { this.destroyed = true; this.visible = false; this.emit('closed') }
  loadURL(url) { this.loadedUrls.push(url); return Promise.resolve() }
  setAlwaysOnTop(flag, level) { this.alwaysOnTopCalls.push({ flag, level }) }
  setVisibleOnAllWorkspaces(flag, opts) { this.workspacesCalls.push({ flag, opts }) }
  setBackgroundColor(color) { this.backgroundColors.push(color) }
  setContentProtection(flag) { this.contentProtectionCalls.push(Boolean(flag)) }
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

      // Register an unrelated shortcut from another module and verify dispose() only unregisters its own.
      gs2.register('Control+Alt+Other', () => {})
      const persistedBeforeDispose = readFileSync(storageFile, 'utf8')
      mgr2.dispose()
      assert.equal(gs2.unregisterAllCount, 0)
      assert.equal(gs2.handlers.has('Alt+Shift+Space'), false)
      assert.equal(gs2.handlers.has('Control+Alt+Other'), true)

      // Late set() / reset() calls after dispose() must not re-register or overwrite persisted config.
      const lateSet = mgr2.set('quick-assistant', { code: 'KeyM', mod: true, ctrl: false, alt: false, shift: true })
      assert.equal(lateSet.ok, false)
      assert.equal(lateSet.reason, 'disposed')
      const lateReset = mgr2.reset('quick-assistant')
      assert.equal(lateReset.ok, false)
      assert.equal(lateReset.reason, 'disposed')
      assert.equal(gs2.handlers.has('Shift+Command+M'), false)
      assert.equal(gs2.handlers.has('Alt+Shift+Space'), false)
      assert.equal(readFileSync(storageFile, 'utf8'), persistedBeforeDispose)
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
    assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' }), false)
    assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11' }), false)
    assert.equal(isWaylandSession('darwin', { XDG_SESSION_TYPE: 'wayland' }), false)

    assert.equal(bindingToAccelerator(DEFAULT_QUICK_ASSISTANT_BINDING, 'darwin'), 'Alt+Shift+Space')
    assert.equal(bindingToAccelerator({ code: 'KeyJ', mod: true, ctrl: false, alt: false, shift: true }, 'darwin'), 'Shift+Command+J')
    assert.equal(bindingToAccelerator({ code: 'KeyJ', mod: true, ctrl: false, alt: false, shift: true }, 'win32'), 'Control+Shift+J')

    // On Linux Wayland when no shortcut can register at all, failure reports 'restricted'.
    const gsWayland = fakeGlobalShortcut({ reject: new Set(['Alt+Shift+Space', 'Alt+Shift+A']) })
    const waylandMgr = createGlobalShortcutManager({
      globalShortcut: gsWayland,
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      log: { warn: () => {} },
    })
    const installed = waylandMgr.install()
    assert.equal(installed.wayland, true)
    assert.equal(installed.items['quick-assistant'].error, 'restricted')
    const setRes = waylandMgr.set('quick-assistant', { code: 'KeyA', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(setRes.ok, false)
    assert.equal(setRes.reason, 'restricted')
    waylandMgr.dispose()

    // On Linux Wayland where globalShortcut works (e.g. XWayland/portal), a conflicting shortcut reports 'os-conflict'.
    const gsWaylandWorking = fakeGlobalShortcut({ reject: new Set(['Alt+Shift+Q']) })
    const waylandWorkingMgr = createGlobalShortcutManager({
      globalShortcut: gsWaylandWorking,
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      log: { warn: () => {} },
    })
    assert.equal(waylandWorkingMgr.install().items['quick-assistant'].registered, true)
    const conflictOnWayland = waylandWorkingMgr.set('quick-assistant', { code: 'KeyQ', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(conflictOnWayland.ok, false)
    assert.equal(conflictOnWayland.reason, 'os-conflict')
    waylandWorkingMgr.dispose()

    // On Linux Wayland when the default shortcut is already occupied at startup, install() reports
    // 'restricted' (ambiguous boolean return), rebinding to a free shortcut succeeds, and subsequent
    // conflicts report 'os-conflict'.
    const gsWaylandFirstConflict = fakeGlobalShortcut({ reject: new Set(['Alt+Shift+Space', 'Alt+Shift+Q']) })
    const waylandFirstConflictMgr = createGlobalShortcutManager({
      globalShortcut: gsWaylandFirstConflict,
      platform: 'linux',
      env: { XDG_SESSION_TYPE: 'wayland' },
      log: { warn: () => {} },
    })
    const firstInstall = waylandFirstConflictMgr.install()
    assert.equal(firstInstall.items['quick-assistant'].registered, false)
    assert.equal(firstInstall.items['quick-assistant'].error, 'restricted')
    const rebindFree = waylandFirstConflictMgr.set('quick-assistant', { code: 'KeyA', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(rebindFree.ok, true)
    assert.equal(rebindFree.state.items['quick-assistant'].registered, true)
    assert.equal(rebindFree.state.items['quick-assistant'].error, null)
    const laterConflict = waylandFirstConflictMgr.set('quick-assistant', { code: 'KeyQ', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(laterConflict.ok, false)
    assert.equal(laterConflict.reason, 'os-conflict')
    waylandFirstConflictMgr.dispose()
  })

  test('rejects bare keys, shift-only keys, mouse buttons, and reserved shortcuts in main-process set()', () => {
    assert.equal(validateGlobalBinding({ code: 'KeyA', mod: false, ctrl: false, alt: false, shift: false }, 'darwin').ok, false)
    assert.equal(validateGlobalBinding({ code: 'KeyA', mod: false, ctrl: false, alt: false, shift: true }, 'win32').ok, false)
    assert.equal(validateGlobalBinding({ code: 'KeyC', mod: true, ctrl: false, alt: false, shift: false }, 'darwin').ok, false)
    assert.equal(validateGlobalBinding({ code: 'KeyC', mod: true, ctrl: false, alt: false, shift: false }, 'win32').ok, false)
    assert.equal(validateGlobalBinding({ code: 'KeyA', mod: true, ctrl: false, alt: true, shift: false }, 'win32').ok, false)
    assert.equal(validateGlobalBinding({ code: 'Enter', mod: false, ctrl: false, alt: true, shift: false }, 'darwin').ok, false)
    assert.equal(validateGlobalBinding({ code: 'MouseBack', mod: false, ctrl: false, alt: false, shift: false }, 'darwin').ok, false)
    assert.equal(validateGlobalBinding({ code: 'F8', mod: false, ctrl: false, alt: false, shift: false }, 'win32').ok, true)

    const gs = fakeGlobalShortcut()
    const mgr = createGlobalShortcutManager({
      globalShortcut: gs,
      platform: 'darwin',
      env: {},
      log: { warn: () => {} },
    })
    mgr.install()
    assert.equal(mgr.getAccelerator('quick-assistant'), 'Alt+Shift+Space')

    const bare = mgr.set('quick-assistant', { code: 'KeyA', mod: false, ctrl: false, alt: false, shift: false })
    assert.equal(bare.ok, false)
    assert.equal(bare.reason, 'invalid')
    assert.equal(gs.handlers.has('A'), false)
    // Existing working shortcut must remain registered undisturbed.
    assert.equal(mgr.getAccelerator('quick-assistant'), 'Alt+Shift+Space')
    assert.equal(gs.handlers.has('Alt+Shift+Space'), true)

    const reserved = mgr.set('quick-assistant', { code: 'KeyC', mod: true, ctrl: false, alt: false, shift: false })
    assert.equal(reserved.ok, false)
    assert.equal(reserved.reason, 'invalid')
    assert.equal(gs.handlers.has('Command+C'), false)

    // Object.prototype keys must never resolve as Electron accelerators.
    assert.equal(bindingToAccelerator({ code: 'toString', mod: false, ctrl: false, alt: true, shift: true }, 'darwin'), null)
    assert.equal(bindingToAccelerator({ code: 'constructor', mod: true, ctrl: false, alt: false, shift: false }, 'win32'), null)
    const protoRes = mgr.set('quick-assistant', { code: 'toString', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(protoRes.ok, false)
    assert.equal(protoRes.reason, 'invalid')
    mgr.dispose()
  })

  test('reports error when rollback re-registration fails and supports suspend/resume during recording', () => {
    const reject = new Set(['Alt+Shift+Q'])
    const gs = fakeGlobalShortcut({ reject })
    const mgr = createGlobalShortcutManager({
      globalShortcut: gs,
      platform: 'win32',
      env: {},
      log: { warn: () => {} },
    })
    mgr.install()
    assert.equal(gs.handlers.has('Alt+Shift+Space'), true)

    // Suspend unregisters active global shortcuts; resume re-registers them.
    mgr.setSuspended(true)
    assert.equal(gs.handlers.has('Alt+Shift+Space'), false)
    assert.equal(mgr.getState().suspended, true)
    mgr.setSuspended(false)
    assert.equal(gs.handlers.has('Alt+Shift+Space'), true)
    assert.equal(mgr.getState().suspended, false)

    // If another app claims the previous shortcut while set() attempts a conflicting new binding,
    // rollback failure must surface registered: false and a non-null error instead of stale null.
    reject.add('Alt+Shift+Space')
    const failed = mgr.set('quick-assistant', { code: 'KeyQ', mod: false, ctrl: false, alt: true, shift: true })
    assert.equal(failed.ok, false)
    assert.equal(failed.reason, 'os-conflict')
    assert.equal(failed.state.items['quick-assistant'].registered, false)
    assert.equal(failed.state.items['quick-assistant'].error, 'os-conflict')
    mgr.dispose()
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

    // Open in DS Bot hides floating window, notifies renderer (visible: false) so private Bots reset,
    // skips macOS app.hide() since the main window is about to be revealed, and hands off active session.
    mainVisible = false
    const appHideBeforeOpen = appHidden
    qa.show()
    win.sent.length = 0
    qa.openInMain('session-bot-1')
    assert.equal(win.isVisible(), false)
    assert.equal(appHidden, appHideBeforeOpen)
    assert.ok(win.sent.some(m => m.channel === 'ds-bot:quick-assistant-state' && m.args[0]?.visible === false))
    assert.deepEqual(openedMain, ['session-bot-1'])

    // Destroy cleans up the floating window on quit
    qa.destroy()
    assert.equal(win.isDestroyed(), true)
    assert.equal(qa.window(), null)
  })

  test('clamps bounds and minWidth/minHeight within small display work areas', () => {
    const bounds = computeQuickAssistantBounds({ x: 100, y: 50, width: 500, height: 400 }, { width: 640, height: 460 })
    assert.ok(bounds.width <= 476)
    assert.ok(bounds.height <= 376)
    assert.ok(bounds.x >= 100)
    assert.ok(bounds.y >= 50)

    // Work areas smaller than 320x300 must still clamp completely within the visible area.
    const tinyBounds = computeQuickAssistantBounds({ x: 10, y: 20, width: 260, height: 220 }, { width: 640, height: 460 })
    assert.ok(tinyBounds.width <= 260)
    assert.ok(tinyBounds.height <= 220)
    assert.ok(tinyBounds.x >= 10 && tinyBounds.x + tinyBounds.width <= 270)
    assert.ok(tinyBounds.y >= 20 && tinyBounds.y + tinyBounds.height <= 240)

    const created = []
    const qa = createQuickAssistant({
      BrowserWindow: class extends FakeQuickWindow {
        constructor(opts) {
          super(opts)
          created.push(this)
        }
      },
      screen: {
        getCursorScreenPoint: () => ({ x: 50, y: 50 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 420, height: 320 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 420, height: 320 } }),
      },
      platform: 'win32',
      origin: () => 'http://127.0.0.1:41234',
      preload: '/app/preload.cjs',
      log: { warn: () => {} },
    })
    assert.equal(qa.show(), true)
    const win = created[0]
    assert.ok(win.options.minWidth <= win.bounds.width)
    assert.ok(win.options.minHeight <= win.bounds.height)
    assert.ok(win.minimumSizeCalls.at(-1).width <= win.bounds.width)
    assert.ok(win.minimumSizeCalls.at(-1).height <= win.bounds.height)
    qa.destroy()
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

  test('syncs window background theme, toggles content protection, and avoids app.hide() when another auxiliary window is visible on macOS', () => {
    const created = []
    let appHidden = 0
    const auxWindow = {
      isDestroyed: () => false,
      isVisible: () => true,
    }
    const nativeTheme = Object.assign(new EventEmitter(), { shouldUseDarkColors: false })
    class TrackedWindow extends FakeQuickWindow {
      constructor(opts) {
        super(opts)
        created.push(this)
      }
      static getAllWindows() {
        return [...created, auxWindow]
      }
    }
    const qa = createQuickAssistant({
      BrowserWindow: TrackedWindow,
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
      },
      app: { hide: () => { appHidden += 1 } },
      nativeTheme,
      platform: 'darwin',
      origin: () => 'http://127.0.0.1:41234',
      preload: '/app/preload.cjs',
      isMainVisible: () => false,
      log: { warn: () => {} },
    })

    assert.equal(qa.show(), true)
    const win = created[0]
    assert.equal(win.backgroundColors[0], '#ffffff')

    // Native theme change updates background when following system
    nativeTheme.shouldUseDarkColors = true
    nativeTheme.emit('updated')
    assert.equal(win.backgroundColors.at(-1), '#18181b')

    // Explicit renderer theme override updates window background
    qa.setTheme('light')
    assert.equal(win.backgroundColors.at(-1), '#ffffff')
    qa.setTheme('dark')
    assert.equal(win.backgroundColors.at(-1), '#18181b')

    // Content protection toggles for private Bots
    qa.setContentProtection(true)
    qa.setContentProtection(false)
    assert.deepEqual(win.contentProtectionCalls, [true, false])

    // Auxiliary window visible -> hide() must NOT call app.hide()
    qa.hide()
    assert.equal(appHidden, 0)

    // When no auxiliary window is visible, macOS hide() returns OS focus via app.hide()
    auxWindow.isVisible = () => false
    qa.show()
    qa.hide()
    assert.equal(appHidden, 1)

    qa.destroy()
  })

  test('preload.cjs exposes only least-privilege bridge when --ds-bot-quick-assistant=1 is set', async () => {
    const { readFileSync } = await import('node:fs')
    const { runInNewContext } = await import('node:vm')
    const { fileURLToPath } = await import('node:url')
    const preloadCode = readFileSync(fileURLToPath(new URL('../src/preload.cjs', import.meta.url)), 'utf8')
    const exposed = new Map()
    const listeners = new Map()
    const fakeElectron = {
      contextBridge: {
        exposeInMainWorld(name, api) { exposed.set(name, api) },
      },
      ipcRenderer: {
        invoke: async () => null,
        send: () => {},
        on: (ch, fn) => { listeners.set(ch, fn) },
        removeListener: () => {},
        removeAllListeners: () => {},
      },
    }
    runInNewContext(preloadCode, {
      require: (id) => {
        if (id === 'electron') return fakeElectron
        throw new Error(`unexpected require(${id})`)
      },
      process: {
        argv: ['electron', '--ds-bot-origin=http://127.0.0.1:41234', '--ds-bot-quick-assistant=1'],
      },
      location: { origin: 'http://127.0.0.1:41234', href: 'http://127.0.0.1:41234/?view=quick-assistant' },
      window: { addEventListener: () => {} },
      document: { readyState: 'complete', documentElement: {} },
    })
    const api = exposed.get('dsBotApp')
    assert.ok(api)
    assert.deepEqual(Object.keys(api).sort(), ['globalShortcuts', 'onSystemLanguage', 'quickAssistant', 'systemLanguage'])
    assert.equal(api.quickAssistant.isQuickAssistant, true)
    assert.equal(typeof api.globalShortcuts.getState, 'function')
    assert.equal(typeof api.globalShortcuts.onChange, 'function')
    assert.equal(api.globalShortcuts.set, undefined)
    assert.equal(api.globalShortcuts.reset, undefined)
    // Privileged main-window bridges must not be exposed
    assert.equal(api.moveData, undefined)
    assert.equal(api.browser, undefined)
    assert.equal(api.proxy, undefined)
    assert.equal(api.updates, undefined)
    assert.equal(api.setTrayBots, undefined)
    assert.equal(api.setBadge, undefined)
    assert.equal(api.openInApp, undefined)
  })

  test('allows window close while quitting, recovers from renderer crash or load failure, syncs systemLanguage, and notifies shown before showing', async () => {
    const created = []
    let quitting = false
    let failLoad = false
    let lang = 'zh-CN'
    const eventsOrder = []

    class OrderWindow extends FakeQuickWindow {
      constructor(opts) {
        super(opts)
        created.push(this)
        const origSend = this.webContents.send
        this.webContents.send = (ch, ...args) => {
          eventsOrder.push(`send:${ch}`)
          origSend(ch, ...args)
        }
      }
      show() {
        eventsOrder.push('show')
        super.show()
      }
      loadURL(url) {
        this.loadedUrls.push(url)
        if (failLoad) {
          failLoad = false
          return Promise.reject(new Error('ERR_CONNECTION_REFUSED'))
        }
        return Promise.resolve()
      }
    }

    const qa = createQuickAssistant({
      BrowserWindow: OrderWindow,
      screen: {
        getCursorScreenPoint: () => ({ x: 100, y: 100 }),
        getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
        getPrimaryDisplay: () => ({ workArea: { x: 0, y: 0, width: 1280, height: 800 } }),
      },
      platform: 'darwin',
      origin: () => 'http://127.0.0.1:41234',
      preload: '/app/preload.cjs',
      isQuitting: () => quitting,
      getSystemLanguage: () => lang,
      log: { warn: () => {} },
    })

    // 1. show() sends shown event before show() and pushes systemLanguage
    assert.equal(qa.show(), true)
    const win1 = created[0]
    assert.ok(eventsOrder.indexOf('send:ds-bot:quick-assistant-shown') < eventsOrder.indexOf('show'))
    assert.ok(win1.sent.some(m => m.channel === 'ds-bot:system-language' && m.args[0] === 'zh-CN'))

    // 2. hide() notifies renderer with visible: false
    qa.hide()
    assert.ok(win1.sent.some(m => m.channel === 'ds-bot:quick-assistant-state' && m.args[0]?.visible === false))

    // 3. Renderer crash discards the broken window and next show() recreates a fresh one
    win1.webContents.emit('render-process-gone', {}, { reason: 'crashed' })
    assert.equal(win1.isDestroyed(), true)
    assert.equal(qa.window(), null)

    lang = 'ja'
    assert.equal(qa.show(), true)
    assert.equal(created.length, 2)
    const win2 = created[1]
    assert.ok(win2.sent.some(m => m.channel === 'ds-bot:system-language' && m.args[0] === 'ja'))

    // 4. Main-frame did-fail-load discards the broken window so next show() recreates it
    win2.webContents.emit('did-fail-load', {}, -102, 'ERR_CONNECTION_REFUSED', 'http://127.0.0.1:41234/?view=quick-assistant', true)
    assert.equal(win2.isDestroyed(), true)
    assert.equal(qa.window(), null)

    // 5. loadURL rejection also discards the broken window
    failLoad = true
    assert.equal(qa.show(), true)
    const win3 = created[2]
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(win3.isDestroyed(), true)
    assert.equal(qa.window(), null)

    // 6. When isQuitting() is true, close event is NOT prevented so Electron can quit/relaunch
    assert.equal(qa.show(), true)
    const win4 = created[3]
    quitting = true
    let prevented = false
    win4.emit('close', { preventDefault: () => { prevented = true } })
    assert.equal(prevented, false)
    qa.destroy()
  })
})
