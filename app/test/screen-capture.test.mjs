import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  computeCropRect,
  createScreenCapture,
  MACOS_SCREEN_RECORDING_URL,
  overlayHtml,
  sanitizeCaptureLabels,
} from '../src/screen-capture.mjs'

function makeFakeImage(width, height, pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) {
  const crops = []
  return {
    crops,
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toDataURL: () => `data:image/png;base64,${pngBytes.toString('base64')}`,
    toPNG: () => pngBytes,
    crop(rect) {
      crops.push(rect)
      return {
        isEmpty: () => rect.width <= 0 || rect.height <= 0,
        getSize: () => ({ width: rect.width, height: rect.height }),
        toPNG: () => Buffer.concat([pngBytes, Buffer.from(`:${rect.x},${rect.y},${rect.width}x${rect.height}`)]),
      }
    },
  }
}

function makeFakeEnv({
  displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }],
  sources = null,
  platform = 'darwin',
  mediaAccessStatus = 'granted',
} = {}) {
  const windows = []
  const ipcListeners = new Map()
  const openedUrls = []
  const mainWin = {
    visible: true,
    destroyed: false,
    hides: 0,
    shows: 0,
    focuses: 0,
    isDestroyed: () => mainWin.destroyed,
    isVisible: () => mainWin.visible,
    hide() { mainWin.visible = false; mainWin.hides += 1 },
    show() { mainWin.visible = true; mainWin.shows += 1 },
    focus() { mainWin.focuses += 1 },
  }

  class FakeOverlayWindow {
    constructor(options) {
      this.options = options
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }
      this.destroyed = false
      this.shown = false
      this.focused = false
      this.shownInactive = false
      this.alwaysOnTopArgs = null
      this.workspacesArgs = null
      this.listeners = new Map()
      this.onceListeners = new Map()
      this.sent = []
      this.webContents = {
        send: (channel, payload) => { this.sent.push([channel, payload]) },
      }
      windows.push(this)
    }
    isDestroyed() { return this.destroyed }
    setBounds(rect) { this.bounds = { ...rect } }
    setAlwaysOnTop(flag, level) { this.alwaysOnTopArgs = [flag, level] }
    setVisibleOnAllWorkspaces(flag, opts) { this.workspacesArgs = [flag, opts] }
    on(event, fn) { (this.listeners.get(event) ?? this.listeners.set(event, []).get(event)).push(fn) }
    once(event, fn) { (this.onceListeners.get(event) ?? this.onceListeners.set(event, []).get(event)).push(fn) }
    emit(event, ...args) {
      for (const fn of this.onceListeners.get(event) ?? []) fn(...args)
      this.onceListeners.delete(event)
      for (const fn of this.listeners.get(event) ?? []) fn(...args)
    }
    show() { this.shown = true }
    showInactive() { this.shownInactive = true }
    focus() { this.focused = true }
    destroy() {
      if (this.destroyed) return
      this.destroyed = true
      this.emit('closed')
    }
    close() { this.destroy() }
    loadURL(url) {
      this.url = url
      queueMicrotask(() => {
        if (!this.destroyed) this.emit('ready-to-show')
      })
      return Promise.resolve()
    }
  }

  const builtSources = sources ?? displays.map((d) => ({
    id: `screen:${d.id}:0`,
    display_id: String(d.id),
    thumbnail: makeFakeImage(Math.round(d.bounds.width * d.scaleFactor), Math.round(d.bounds.height * d.scaleFactor)),
  }))

  let lastSourceOptions = null
  const desktopCapturer = {
    getSources: async (opts) => {
      lastSourceOptions = opts
      return builtSources
    },
  }

  const screen = {
    getAllDisplays: () => displays,
    getCursorScreenPoint: () => ({ x: displays[0].bounds.x + 10, y: displays[0].bounds.y + 10 }),
    getDisplayNearestPoint: () => displays[0],
  }

  const systemPreferences = {
    getMediaAccessStatus: () => mediaAccessStatus,
  }

  const ipcMain = {
    on: (channel, fn) => { ipcListeners.set(channel, fn) },
  }

  const controller = createScreenCapture({
    BrowserWindow: FakeOverlayWindow,
    desktopCapturer,
    screen,
    systemPreferences,
    ipcMain,
    openExternal: async (url) => { openedUrls.push(url) },
    getMainWindow: () => mainWin,
    platform,
    preload: '/app/src/screen-capture-preload.cjs',
    hideDelayMs: 0,
    now: () => Date.UTC(2026, 11, 19, 12, 0, 0),
    log: { warn: () => {} },
  })

  return {
    controller,
    windows,
    ipcListeners,
    openedUrls,
    mainWin,
    sources: builtSources,
    getLastSourceOptions: () => lastSourceOptions,
  }
}

test('computeCropRect maps HiDPI display-local selection accurately and clamps bounds', () => {
  const rect = computeCropRect(
    { x: 620, y: 210, width: 520, height: 320 },
    { width: 1280, height: 800 },
    { width: 2560, height: 1600 },
  )
  assert.deepEqual(rect, { x: 1240, y: 420, width: 1040, height: 640 })

  // Clamps selections extending past viewport edges
  const clamped = computeCropRect(
    { x: 1200, y: 750, width: 200, height: 200 },
    { width: 1280, height: 800 },
    { width: 2560, height: 1600 },
  )
  assert.deepEqual(clamped, { x: 2400, y: 1500, width: 160, height: 100 })

  // Rejects invalid/empty selections
  assert.equal(computeCropRect({ x: 0, y: 0, width: 0, height: 10 }, { width: 100, height: 100 }, { width: 100, height: 100 }), null)
  assert.equal(computeCropRect(null, { width: 100, height: 100 }, { width: 100, height: 100 }), null)
})

test('multi-display HiDPI capture with negative coordinates crops accurately and restores main window', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 20, bounds: { x: -1920, y: -120, width: 1920, height: 1080 }, scaleFactor: 1.5 },
  ]
  const env = makeFakeEnv({ displays, platform: 'darwin' })

  const capturePromise = env.controller.capture({
    labels: { instruction: 'Select area', cancel: 'No', confirm: 'Yes' },
  })
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(env.controller.isActive(), true)
  assert.equal(env.mainWin.hides, 1)
  assert.equal(env.mainWin.visible, false)
  assert.deepEqual(env.getLastSourceOptions(), {
    types: ['screen'],
    thumbnailSize: { width: 2880, height: 1800 },
    fetchWindowIcons: false,
  })
  assert.equal(env.windows.length, 2)

  // Verify overlay window security and platform panel options
  const [winPrimary, winSecondary] = env.windows
  assert.equal(winPrimary.options.frame, false)
  assert.equal(winPrimary.options.transparent, true)
  assert.equal(winPrimary.options.alwaysOnTop, true)
  assert.equal(winPrimary.options.type, 'panel')
  assert.equal(winPrimary.options.webPreferences.sandbox, true)
  assert.equal(winPrimary.options.webPreferences.preload, '/app/src/screen-capture-preload.cjs')
  assert.deepEqual(winPrimary.workspacesArgs, [true, { visibleOnFullScreen: true, skipTransformProcessType: true }])
  assert.deepEqual(winSecondary.bounds, { x: -1920, y: -120, width: 1920, height: 1080 })

  // Overlay ready handshake delivers frozen screenshot dataUrl and labels
  env.ipcListeners.get('ds-bot:screen-capture:ready')({ sender: winSecondary.webContents })
  assert.equal(winSecondary.sent.length, 1)
  assert.equal(winSecondary.sent[0][0], 'ds-bot:screen-capture:init')
  assert.equal(winSecondary.sent[0][1].displayId, '20')
  assert.equal(winSecondary.sent[0][1].scaleFactor, 1.5)
  assert.equal(winSecondary.sent[0][1].labels.confirm, 'Yes')

  // Unauthorized sender is ignored
  env.ipcListeners.get('ds-bot:screen-capture:confirm')({ sender: {} }, { x: 10, y: 10, width: 50, height: 50 })
  assert.equal(env.controller.isActive(), true)

  // Active-display broadcast clears other overlays
  env.ipcListeners.get('ds-bot:screen-capture:active-display')({ sender: winSecondary.webContents })
  assert.equal(winPrimary.sent.some(([ch]) => ch === 'ds-bot:screen-capture:clear'), true)

  // Confirm region on secondary negative-coordinate 1.5x display
  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: winSecondary.webContents },
    { x: 100, y: 200, width: 400, height: 300, viewportWidth: 1920, viewportHeight: 1080 },
  )

  const result = await capturePromise
  assert.equal(result.ok, true)
  assert.equal(result.mime, 'image/png')
  assert.equal(result.name, 'screenshot-2026-12-19T12-00-00.png')
  assert.equal(result.width, 600)
  assert.equal(result.height, 450)
  assert.ok(result.bytes instanceof Uint8Array)
  assert.deepEqual(env.sources[1].thumbnail.crops, [{ x: 150, y: 300, width: 600, height: 450 }])

  // All overlays destroyed and main window restored + focused
  assert.equal(env.controller.isActive(), false)
  assert.equal(winPrimary.destroyed, true)
  assert.equal(winSecondary.destroyed, true)
  assert.equal(env.mainWin.visible, true)
  assert.equal(env.mainWin.shows, 1)
  assert.equal(env.mainWin.focuses, 1)
})

test('concurrent capture calls return busy immediately while a session is active', async () => {
  const env = makeFakeEnv({ platform: 'win32' })
  const first = env.controller.capture()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(env.windows[0].options.type, undefined, 'Windows overlay does not set macOS panel type')
  const second = await env.controller.capture()
  assert.deepEqual(second, { ok: false, busy: true })

  // Cancel first capture
  env.ipcListeners.get('ds-bot:screen-capture:cancel')({ sender: env.windows[0].webContents })
  const res = await first
  assert.deepEqual(res, { ok: false, canceled: true })
  assert.equal(env.controller.isActive(), false)
  assert.equal(env.mainWin.visible, true)
  assert.equal(env.mainWin.focuses, 1)
})

test('macOS Screen Recording permission denied returns structured error and opens System Settings', async () => {
  const env = makeFakeEnv({ platform: 'darwin', mediaAccessStatus: 'denied' })
  const result = await env.controller.capture()
  assert.deepEqual(result, {
    ok: false,
    error: 'permission-denied',
    status: 'denied',
    platform: 'darwin',
  })
  assert.deepEqual(env.openedUrls, [MACOS_SCREEN_RECORDING_URL])
  assert.equal(env.windows.length, 0)
  assert.equal(env.mainWin.hides, 0, 'main window must not be hidden when permission is already denied')
})

test('closing an overlay window externally cancels cleanly and restores main window', async () => {
  const env = makeFakeEnv({ platform: 'linux' })
  const promise = env.controller.capture()
  await new Promise(resolve => setImmediate(resolve))
  env.windows[0].destroy()
  const result = await promise
  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(env.mainWin.visible, true)
  assert.equal(env.mainWin.focuses, 1)
})

test('overlayHtml renders approved overlay chrome and escapes untrusted labels', () => {
  const html = overlayHtml({
    instruction: 'Drag <script>alert(1)</script>',
    cancel: 'Cancel',
    confirm: 'Confirm',
  })
  assert.match(html, /http-equiv="Content-Security-Policy"/)
  assert.match(html, /default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';/)
  assert.doesNotMatch(html, /__dsBotSetSelection/)
  assert.match(html, /class="dim-veil"/)
  assert.match(html, /class="selection-frame"/)
  assert.match(html, /class="dimension-badge"/)
  assert.match(html, /class="action-bar"/)
  assert.match(html, /Drag &lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.deepEqual(sanitizeCaptureLabels({}), {
    instruction: 'Drag to select a region · Esc to cancel',
    cancel: 'Cancel',
    confirm: 'Confirm',
  })
})
