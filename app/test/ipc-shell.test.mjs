import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { registerShellIpc } from '../src/ipc-shell.mjs'

const IPC = {
  computer: 'ds-bot:computer',
  computerAction: 'ds-bot:computer-action',
  idleSeconds: 'ds-bot:idle-seconds',
  notifyStatus: 'ds-bot:notify-status',
  notify: 'ds-bot:notify',
  openSession: 'ds-bot:open-session',
  badge: 'ds-bot:badge',
  trayBots: 'ds-bot:tray-bots',
  computerCursor: 'ds-bot:computer-cursor',
  systemLanguage: 'ds-bot:system-language',
  ready: 'ds-bot:ready',
  handoffReady: 'ds-bot:handoff-ready',
  cardShown: 'ds-bot:card-shown',
  cardAnswer: 'ds-bot:card-answer',
  nativeTheme: 'ds-bot:native-theme',
  motion: 'ds-bot:motion',
  effects: 'ds-bot:effects',
  syncShortcuts: 'ds-bot:sync-shortcuts',
  closeActiveReply: 'ds-bot:close-active-reply',
  reloadTeamReply: 'ds-bot:reload-team-reply',
  reloadActiveReply: 'ds-bot:reload-active-reply',
  dataLocation: 'ds-bot:data-location',
  moveData: 'ds-bot:move-data',
  teamWorkspace: 'ds-bot:team-workspace',
  caption: 'ds-bot:caption',
  microphoneStatus: 'ds-bot:microphone-status',
  microphoneRequest: 'ds-bot:microphone-request',
  microphoneOpenSettings: 'ds-bot:microphone-open-settings',
}

function createHarness({ platform = process.platform, window = undefined } = {}) {
  const app = new EventEmitter()
  app.setBadgeCount = () => {}
  const ipcListeners = new Map()
  const ipcHandlers = new Map()
  const ipcMain = {
    on(channel, fn) { ipcListeners.set(channel, fn) },
    handle(channel, fn) { ipcHandlers.set(channel, fn) },
    off(channel) { ipcListeners.delete(channel) },
  }
  const powerMonitor = new EventEmitter()
  powerMonitor.getSystemIdleTime = () => 12
  const nativeTheme = { themeSource: 'system' }
  const screen = new EventEmitter()
  screen.getPrimaryDisplay = () => ({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 800 } })
  screen.getAllDisplays = () => [screen.getPrimaryDisplay()]
  screen.getCursorScreenPoint = () => ({ x: 0, y: 0 })

  class FakeBrowserWindow extends EventEmitter {
    constructor() {
      super()
      this.webContents = new EventEmitter()
      this.webContents.isDestroyed = () => false
      this.webContents.send = () => {}
      this.webContents.loadURL = () => Promise.resolve()
    }
    isDestroyed() { return false }
    destroy() {}
    close() {}
    hide() {}
    showInactive() {}
    setBounds() {}
    setIgnoreMouseEvents() {}
    setAlwaysOnTop() {}
  }

  let currentWindow = window
  let pendingCleared = 0
  const windowState = {
    get window() { return currentWindow },
    set window(next) { currentWindow = next },
    trayReloadAsk: undefined,
    markReady() {},
    clearTrayReloadAsk() { this.trayReloadAsk = undefined },
  }

  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try {
    registerShellIpc({
      electron: {
        app,
        BrowserWindow: FakeBrowserWindow,
        ipcMain,
        nativeTheme,
        Notification: { isSupported: () => false },
        powerMonitor,
        screen,
        shell: { openExternal: async () => {} },
        systemPreferences: {},
      },
      config: {
        IPC,
        here: '/tmp',
        frameFile: '/tmp/nonexistent-start-frame.json',
        fixed: true,
        preferredSystemLanguage: () => 'en-US',
      },
      window: {
        state: windowState,
        fromWindow: () => true,
        assertWindow: () => {},
        sendToMainFrame: () => {},
        deliverToMain: () => {},
        toFront: () => {},
        getStartWindow: () => ({ teamReady() {} }),
        flushPendingMainAction: () => {},
        clearPendingMainAction: () => { pendingCleared += 1 },
      },
      appShell: {
        shell: { setComputer() {}, setBadge() {}, setBots() {} },
        cards: new Map(),
        pendingCloseActions: new Map(),
        pendingReloadActions: new Map(),
        settleMenuAction: () => {},
        setActiveShortcuts: () => {},
        getBotViews: () => undefined,
        getLogs: () => ({ log() {}, warn() {}, error() {} }),
      },
      storage: {
        moveData: () => false,
        getPlaces: () => ({ dataDir: '/tmp/data', workspace: '/tmp/ws' }),
        setPlaces: () => {},
        saveLocations: () => {},
      },
    })
  } finally {
    Object.defineProperty(process, 'platform', origPlatform)
  }

  return { app, ipcListeners, ipcHandlers, powerMonitor, windowState, getPendingCleared: () => pendingCleared }
}

test('registerShellIpc IPC.caption guards missing or destroyed mainWindow and forwards valid colors when alive', () => {
  const overlayCalls = []
  let destroyed = false
  const win = {
    isDestroyed: () => destroyed,
    setTitleBarOverlay: (opts) => { overlayCalls.push(opts) },
  }
  const { ipcListeners, windowState } = createHarness({ platform: 'win32', window: undefined })
  const onCaption = ipcListeners.get(IPC.caption)
  assert.equal(typeof onCaption, 'function')

  // Undefined window must not throw.
  assert.doesNotThrow(() => onCaption({}, '#ffffff', '#000000'))
  assert.equal(overlayCalls.length, 0)

  // Destroyed window must not throw or call setTitleBarOverlay.
  windowState.window = win
  destroyed = true
  assert.doesNotThrow(() => onCaption({}, '#ffffff', '#000000'))
  assert.equal(overlayCalls.length, 0)

  // Live window receives valid colors, ignores invalid colors.
  destroyed = false
  onCaption({}, 'not-a-color', '#000000')
  assert.equal(overlayCalls.length, 0)
  onCaption({}, '#ffffff', '#000000')
  assert.deepEqual(overlayCalls, [{ color: '#ffffff', symbolColor: '#000000' }])
})

test('registerShellIpc keeps powerMonitor listeners on before-quit and cleans up on will-quit', () => {
  const { app, powerMonitor, getPendingCleared } = createHarness({ platform: 'linux' })
  assert.equal(powerMonitor.listenerCount('suspend'), 1)
  assert.equal(powerMonitor.listenerCount('lock-screen'), 1)
  assert.equal(powerMonitor.listenerCount('resume'), 1)
  assert.equal(powerMonitor.listenerCount('unlock-screen'), 1)

  app.emit('before-quit')
  assert.equal(getPendingCleared(), 0)
  assert.equal(powerMonitor.listenerCount('suspend'), 1)
  assert.equal(powerMonitor.listenerCount('lock-screen'), 1)
  assert.equal(powerMonitor.listenerCount('resume'), 1)
  assert.equal(powerMonitor.listenerCount('unlock-screen'), 1)

  app.emit('will-quit')
  assert.equal(getPendingCleared(), 1)
  assert.equal(powerMonitor.listenerCount('suspend'), 0)
  assert.equal(powerMonitor.listenerCount('lock-screen'), 0)
  assert.equal(powerMonitor.listenerCount('resume'), 0)
  assert.equal(powerMonitor.listenerCount('unlock-screen'), 0)
})

test('main.mjs handleIpc guards all 5 IPC domain registrars with registerIpcOnce for idempotent retries', () => {
  const mainSource = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8')
  assert.match(mainSource, /const registeredIpcModules = new Set\(\)/)
  assert.match(mainSource, /function registerIpcOnce\(key, register\)/)
  const expectedRegistrars = [
    ['shell', 'registerShellIpc'],
    ['browser-views', 'registerBrowserViewsIpc'],
    ['cookie-import', 'registerCookieImportIpc'],
    ['updates-proxy', 'registerUpdatesProxyIpc'],
    ['workspace-media', 'registerWorkspaceMediaIpc'],
  ]
  for (const [key, fnName] of expectedRegistrars) {
    assert.match(
      mainSource,
      new RegExp(`registerIpcOnce\\('${key}', \\(\\) => ${fnName}\\(`),
      `handleIpc must wrap ${fnName} with registerIpcOnce('${key}', ...)`,
    )
  }
})

test('main.mjs mainWindowState.clear(win) clears reloadFromTray and stopReloadWatch so tray reload falls back to startWindow', () => {
  const mainSource = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8')
  const clearMatch = mainSource.match(/clear\(win\)\s*\{[\s\S]*?return true\s*\}/)
  assert.ok(clearMatch, 'mainWindowState.clear(win) must exist')
  const clearBody = clearMatch[0]
  assert.match(clearBody, /\breloadFromTray\s*=\s*undefined\b/, 'clear(win) must reset reloadFromTray to undefined')
  assert.match(clearBody, /\bstopReloadWatch\?\.\(\)/, 'clear(win) must stop active reload watch')
  assert.match(clearBody, /\bstopReloadWatch\s*=\s*undefined\b/, 'clear(win) must clear stopReloadWatch reference')
})

test('registerShellIpc constructs collaborators before registering ipcMain.handle so retry after init error succeeds without duplicate handlers', () => {
  const app = new EventEmitter()
  app.setBadgeCount = () => {}
  const ipcListeners = new Map()
  const ipcHandlers = new Map()
  const ipcMain = {
    on(channel, fn) { ipcListeners.set(channel, fn) },
    handle(channel, fn) {
      if (ipcHandlers.has(channel)) {
        throw new Error(`Attempted to register a second handler for '${channel}'`)
      }
      ipcHandlers.set(channel, fn)
    },
    off(channel) { ipcListeners.delete(channel) },
  }
  const powerMonitor = new EventEmitter()
  powerMonitor.getSystemIdleTime = () => 12
  const screen = new EventEmitter()
  screen.getPrimaryDisplay = () => ({ bounds: { x: 0, y: 0, width: 1280, height: 800 }, workArea: { x: 0, y: 0, width: 1280, height: 800 } })
  screen.getAllDisplays = () => [screen.getPrimaryDisplay()]
  screen.getCursorScreenPoint = () => ({ x: 0, y: 0 })

  class FakeBrowserWindow extends EventEmitter {}

  let logCalls = 0
  let failOnLogCall = 2 // fail during createComputerCursor() construction
  const deps = {
    electron: {
      app,
      BrowserWindow: FakeBrowserWindow,
      ipcMain,
      nativeTheme: { themeSource: 'system' },
      Notification: { isSupported: () => false },
      powerMonitor,
      screen,
      shell: { openExternal: async () => {} },
      systemPreferences: {},
    },
    config: {
      IPC,
      here: '/tmp',
      frameFile: '/tmp/nonexistent-start-frame.json',
      fixed: true,
      preferredSystemLanguage: () => 'en-US',
    },
    window: {
      state: {
        window: undefined,
        trayReloadAsk: undefined,
        markReady() {},
        clearTrayReloadAsk() { this.trayReloadAsk = undefined },
      },
      fromWindow: () => true,
      assertWindow: () => {},
      sendToMainFrame: () => {},
      deliverToMain: () => {},
      toFront: () => {},
      getStartWindow: () => ({ teamReady() {} }),
      flushPendingMainAction: () => {},
      clearPendingMainAction: () => {},
    },
    appShell: {
      shell: { setComputer() {}, setBadge() {}, setBots() {} },
      cards: new Map(),
      pendingCloseActions: new Map(),
      pendingReloadActions: new Map(),
      settleMenuAction: () => {},
      setActiveShortcuts: () => {},
      getBotViews: () => undefined,
      getLogs: () => {
        logCalls += 1
        if (logCalls === failOnLogCall) throw new Error('simulated init failure')
        return { log() {}, warn() {}, error() {} }
      },
    },
    storage: {
      moveData: () => false,
      getPlaces: () => ({ dataDir: '/tmp/data', workspace: '/tmp/ws' }),
      setPlaces: () => {},
      saveLocations: () => {},
    },
  }

  // First attempt fails mid-construction: zero ipcMain.handle channels may be registered yet.
  assert.throws(() => registerShellIpc(deps), /simulated init failure/)
  assert.equal(ipcHandlers.size, 0, 'no ipcMain.handle channels should be registered before collaborator construction completes')

  // Retry succeeds cleanly without triggering duplicate ipcMain.handle registration.
  failOnLogCall = -1
  assert.doesNotThrow(() => registerShellIpc(deps))
  assert.ok(ipcHandlers.has(IPC.idleSeconds))
  assert.ok(ipcHandlers.has(IPC.notifyStatus))
  assert.ok(ipcHandlers.has(IPC.notify))
})

