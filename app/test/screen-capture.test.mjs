import assert from 'node:assert/strict'
import { test } from 'node:test'
import vm from 'node:vm'
import {
  computeCropRect,
  createScreenCapture,
  isWaylandSession,
  MACOS_SCREEN_RECORDING_URL,
  overlayHtml,
  sanitizeCaptureLabels,
} from '../src/screen-capture.mjs'

function makeFakeImage(width, height, pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), { jpegBytes = null } = {}) {
  const crops = []
  const resizes = []
  const img = {
    crops,
    resizes,
    isEmpty: () => false,
    getSize: () => ({ width, height }),
    toDataURL: () => `data:image/png;base64,${pngBytes.toString('base64')}`,
    ...(jpegBytes ? { toJPEG: () => jpegBytes } : {}),
    toPNG: () => pngBytes,
    resize(opts) {
      resizes.push(opts)
      return makeFakeImage(opts.width, opts.height, pngBytes, { jpegBytes })
    },
    crop(rect) {
      crops.push(rect)
      const croppedBytes = Buffer.concat([pngBytes, Buffer.from(`:${rect.x},${rect.y},${rect.width}x${rect.height}`)])
      if (rect.width <= 0 || rect.height <= 0) {
        return {
          isEmpty: () => true,
          getSize: () => ({ width: 0, height: 0 }),
          toPNG: () => Buffer.alloc(0),
        }
      }
      return makeFakeImage(rect.width, rect.height, croppedBytes, { jpegBytes })
    },
  }
  return img
}

function makeFakeEnv({
  displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }],
  sources = null,
  getSources = null,
  platform = 'darwin',
  env = {},
  mediaAccessStatus = 'granted',
  getMediaAccessStatus = null,
  openExternal = null,
  shouldUseDarkColors = false,
  mainMinimized = false,
  mainFullScreen = false,
  autoLeaveFullScreen = false,
  throwOnSetFullScreen = false,
  fullScreenExitTimeoutMs = 1000,
  initTimeoutMs = 5000,
  throwOnInitSend = false,
  isQuitting = () => false,
  shouldRestoreWindow = () => true,
  cursorPoint = null,
  autoReadyToShow = true,
} = {}) {
  const windows = []
  const ipcListeners = new Map()
  const openedUrls = []
  const warnings = []
  const mainListeners = new Map()
  const mainEventLog = []
  const mainWin = {
    visible: true,
    minimized: mainMinimized,
    fullScreen: mainFullScreen,
    destroyed: false,
    hides: 0,
    shows: 0,
    focuses: 0,
    fullScreenCalls: [],
    eventLog: mainEventLog,
    isDestroyed: () => mainWin.destroyed,
    isVisible: () => mainWin.visible,
    isMinimized: () => mainWin.minimized,
    isFullScreen: () => mainWin.fullScreen,
    setFullScreen(flag) {
      mainWin.fullScreenCalls.push(flag)
      mainEventLog.push(`setFullScreen:${flag}`)
      if (throwOnSetFullScreen && flag === false) {
        throw new Error('setFullScreen failed')
      }
      mainWin.fullScreen = Boolean(flag)
      if (!flag && autoLeaveFullScreen) {
        queueMicrotask(() => mainWin.emit('leave-full-screen'))
      }
    },
    once(event, fn) {
      const list = mainListeners.get(event) ?? []
      list.push(fn)
      mainListeners.set(event, list)
    },
    removeListener(event, fn) {
      const list = mainListeners.get(event)
      if (!list) return
      mainListeners.set(event, list.filter(item => item !== fn))
    },
    emit(event, ...args) {
      const list = [...(mainListeners.get(event) ?? [])]
      mainListeners.delete(event)
      for (const fn of list) fn(...args)
    },
    hide() { mainWin.visible = false; mainWin.hides += 1; mainEventLog.push('hide') },
    show() { mainWin.visible = true; mainWin.shows += 1; mainEventLog.push('show') },
    focus() { mainWin.focuses += 1; mainEventLog.push('focus') },
  }

  class FakeOverlayWindow {
    constructor(options) {
      this.options = options
      this.bounds = { x: options.x, y: options.y, width: options.width, height: options.height }
      this.setBoundsCalls = []
      this.destroyed = false
      this.shown = false
      this.focused = false
      this.shownInactive = false
      this.alwaysOnTopArgs = null
      this.workspacesArgs = null
      this.listeners = new Map()
      this.onceListeners = new Map()
      this.sent = []
      this.windowOpenHandler = null
      this.wcListeners = new Map()
      const mainFrame = { id: `main-frame-${windows.length}` }
      this.webContents = {
        mainFrame,
        send: (channel, payload) => {
          if (throwOnInitSend && channel === 'ds-bot:screen-capture:init') {
            throw new Error('webContents send failed')
          }
          this.sent.push([channel, payload])
        },
        setWindowOpenHandler: (fn) => { this.windowOpenHandler = fn },
        on: (event, fn) => { (this.wcListeners.get(event) ?? this.wcListeners.set(event, []).get(event)).push(fn) },
      }
      windows.push(this)
    }
    isDestroyed() { return this.destroyed }
    setBounds(rect) { this.setBoundsCalls.push(rect); this.bounds = { ...rect } }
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
      if (autoReadyToShow) {
        queueMicrotask(() => {
          if (!this.destroyed) this.emit('ready-to-show')
        })
      }
      return Promise.resolve()
    }
  }

  const builtSources = sources ?? displays.map((d) => ({
    id: `screen:${d.id}:0`,
    display_id: String(d.id),
    thumbnail: makeFakeImage(Math.round(d.bounds.width * d.scaleFactor), Math.round(d.bounds.height * d.scaleFactor)),
  }))

  const sourceOptionsHistory = []
  const capturedThumbnailsByDisplay = new Map()
  const desktopCapturer = {
    getSources: async (opts) => {
      sourceOptionsHistory.push(opts)
      mainEventLog.push('getSources')
      if (typeof getSources === 'function') return await getSources(opts)
      if (sources !== null) return builtSources
      // Simulate real Electron behavior: every source thumbnail is scaled to opts.thumbnailSize.
      const w = opts?.thumbnailSize?.width ?? 150
      const h = opts?.thumbnailSize?.height ?? 150
      return displays.map((d) => {
        const thumb = makeFakeImage(w, h)
        const list = capturedThumbnailsByDisplay.get(String(d.id)) ?? []
        list.push(thumb)
        capturedThumbnailsByDisplay.set(String(d.id), list)
        return {
          id: `screen:${d.id}:0`,
          display_id: String(d.id),
          thumbnail: thumb,
        }
      })
    },
  }

  const screen = {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getCursorScreenPoint: () => cursorPoint ?? { x: displays[0].bounds.x + 10, y: displays[0].bounds.y + 10 },
    getDisplayNearestPoint: (pt) => {
      if (!pt || displays.length <= 1) return displays[0]
      const containing = displays.find((d) => (
        pt.x >= d.bounds.x && pt.x < d.bounds.x + d.bounds.width
        && pt.y >= d.bounds.y && pt.y < d.bounds.y + d.bounds.height
      ))
      if (containing) return containing
      return displays.reduce((best, d) => {
        const cx = Math.max(d.bounds.x, Math.min(pt.x, d.bounds.x + d.bounds.width))
        const cy = Math.max(d.bounds.y, Math.min(pt.y, d.bounds.y + d.bounds.height))
        const dist = (pt.x - cx) ** 2 + (pt.y - cy) ** 2
        return dist < best.dist ? { d, dist } : best
      }, { d: displays[0], dist: Infinity }).d
    },
  }

  const systemPreferences = {
    getMediaAccessStatus: () => (typeof getMediaAccessStatus === 'function' ? getMediaAccessStatus() : mediaAccessStatus),
  }

  const nativeTheme = { shouldUseDarkColors }

  const ipcMain = {
    on: (channel, fn) => { ipcListeners.set(channel, fn) },
    removeListener: (channel, fn) => {
      if (ipcListeners.get(channel) === fn) ipcListeners.delete(channel)
    },
  }

  const controller = createScreenCapture({
    BrowserWindow: FakeOverlayWindow,
    desktopCapturer,
    screen,
    systemPreferences,
    nativeTheme,
    ipcMain,
    openExternal: async (url) => {
      openedUrls.push(url)
      if (typeof openExternal === 'function') return await openExternal(url)
    },
    getMainWindow: () => mainWin,
    isQuitting,
    shouldRestoreWindow,
    platform,
    env,
    preload: '/app/src/screen-capture-preload.cjs',
    hideDelayMs: 0,
    fullScreenExitTimeoutMs,
    initTimeoutMs,
    now: () => Date.UTC(2026, 11, 19, 12, 0, 0),
    log: { warn: (msg) => { warnings.push(msg) } },
  })

  return {
    controller,
    windows,
    ipcListeners,
    openedUrls,
    warnings,
    mainWin,
    sources: builtSources,
    capturedThumbnailsByDisplay,
    getSourceOptionsHistory: () => sourceOptionsHistory,
    getLastSourceOptions: () => sourceOptionsHistory.at(-1) ?? null,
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
  assert.deepEqual(env.getSourceOptionsHistory(), [
    {
      types: ['screen'],
      thumbnailSize: { width: 2880, height: 1800 },
      fetchWindowIcons: false,
    },
    {
      types: ['screen'],
      thumbnailSize: { width: 2880, height: 1620 },
      fetchWindowIcons: false,
    },
  ])
  assert.equal(env.windows.length, 2)

  // Verify overlay window security and platform panel options
  const [winPrimary, winSecondary] = env.windows
  assert.equal(winPrimary.options.frame, false)
  assert.equal(winPrimary.options.transparent, true)
  assert.equal(winPrimary.options.alwaysOnTop, true)
  assert.equal(winPrimary.options.type, 'panel')
  assert.equal(winPrimary.options.resizable, false)
  assert.equal(winPrimary.options.webPreferences.sandbox, true)
  assert.equal(winPrimary.options.webPreferences.preload, '/app/src/screen-capture-preload.cjs')
  assert.deepEqual(winPrimary.workspacesArgs, [true, { visibleOnFullScreen: true, skipTransformProcessType: true }])
  assert.deepEqual(winSecondary.bounds, { x: -1920, y: -120, width: 1920, height: 1080 })

  // Overlay ready + preview-ready handshake delivers frozen screenshot dataUrl and labels
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: winSecondary.webContents,
    senderFrame: winSecondary.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: winSecondary.webContents,
    senderFrame: winSecondary.webContents.mainFrame,
  })
  assert.equal(winSecondary.sent.length, 1)
  assert.equal(winSecondary.sent[0][0], 'ds-bot:screen-capture:init')
  assert.equal(winSecondary.sent[0][1].displayId, '20')
  assert.equal(winSecondary.sent[0][1].scaleFactor, 1.5)
  assert.equal(winSecondary.sent[0][1].labels.confirm, 'Yes')
  assert.equal(winSecondary.sent[0][1].theme, 'light')

  // Unauthorized sender, missing senderFrame, and non-main subframe are ignored
  env.ipcListeners.get('ds-bot:screen-capture:confirm')({ sender: {} }, { x: 10, y: 10, width: 50, height: 50 })
  env.ipcListeners.get('ds-bot:screen-capture:confirm')({ sender: winSecondary.webContents }, { x: 10, y: 10, width: 50, height: 50 })
  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: winSecondary.webContents, senderFrame: { id: 'subframe' } },
    { x: 10, y: 10, width: 50, height: 50 },
  )
  assert.equal(env.controller.isActive(), true)

  // Active-display broadcast clears other overlays
  env.ipcListeners.get('ds-bot:screen-capture:active-display')({
    sender: winSecondary.webContents,
    senderFrame: winSecondary.webContents.mainFrame,
  })
  assert.equal(winPrimary.sent.some(([ch]) => ch === 'ds-bot:screen-capture:clear'), true)

  // Confirm region on secondary negative-coordinate 1.5x display
  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: winSecondary.webContents, senderFrame: winSecondary.webContents.mainFrame },
    { x: 100, y: 200, width: 400, height: 300, viewportWidth: 1920, viewportHeight: 1080 },
  )

  const result = await capturePromise
  assert.equal(result.ok, true)
  assert.equal(result.mime, 'image/png')
  assert.equal(result.name, 'screenshot-2026-12-19T12-00-00.png')
  assert.equal(result.width, 600)
  assert.equal(result.height, 450)
  assert.ok(result.bytes instanceof Uint8Array)
  // The secondary display was captured in the second getSources call at its exact 2880x1620 native size
  const secondaryThumb = env.capturedThumbnailsByDisplay.get('20').at(-1)
  assert.deepEqual(secondaryThumb.getSize(), { width: 2880, height: 1620 })
  assert.deepEqual(secondaryThumb.crops, [{ x: 150, y: 300, width: 600, height: 450 }])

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
  env.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: env.windows[0].webContents,
    senderFrame: env.windows[0].webContents.mainFrame,
  })
  const res = await first
  assert.deepEqual(res, { ok: false, canceled: true })
  assert.equal(env.controller.isActive(), false)
  assert.equal(env.mainWin.visible, true)
  assert.equal(env.mainWin.focuses, 1)
})

test('macOS Screen Recording permission denied probes TCC on first attempt and opens System Settings on subsequent attempts', async () => {
  const env = makeFakeEnv({ platform: 'darwin', mediaAccessStatus: 'denied' })

  // 1. First denied attempt: issues 1x1 TCC probe without burying native consent prompt behind System Settings
  const first = await env.controller.capture()
  assert.deepEqual(first, {
    ok: false,
    error: 'permission-denied',
    status: 'denied',
    platform: 'darwin',
  })
  assert.deepEqual(env.getSourceOptionsHistory(), [{
    types: ['screen'],
    thumbnailSize: { width: 1, height: 1 },
    fetchWindowIcons: false,
  }], 'first macOS denied attempt must issue a 1x1 getSources probe to register DS Bot in TCC')
  assert.deepEqual(env.openedUrls, [], 'first denied attempt must not immediately open System Settings over the native TCC alert')
  assert.equal(env.windows.length, 0)
  assert.equal(env.mainWin.hides, 0, 'main window must not be hidden when permission is denied')

  // 2. Subsequent denied attempt: auto-opens System Settings without duplicating the TCC probe
  const second = await env.controller.capture()
  assert.deepEqual(second, {
    ok: false,
    error: 'permission-denied',
    status: 'denied',
    platform: 'darwin',
  })
  assert.equal(env.getSourceOptionsHistory().length, 1, 'subsequent denied attempt must not repeat the 1x1 TCC probe')
  assert.deepEqual(env.openedUrls, [MACOS_SCREEN_RECORDING_URL])
  assert.equal(env.windows.length, 0)
  assert.equal(env.mainWin.hides, 0)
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

test('overlayHtml renders approved overlay chrome, dark theme tokens, 28px handle hit targets, and escapes untrusted labels', () => {
  const html = overlayHtml({
    instruction: 'Drag <script>alert(1)</script>',
    cancel: 'Cancel',
    confirm: 'Confirm',
  }, { theme: 'dark' })
  assert.match(html, /<html lang="en" data-theme="dark">/)
  assert.match(html, /@media \(prefers-color-scheme: dark\)/)
  assert.match(html, /--bt-accent:\s*#4d6bfe/)
  assert.match(html, /\.handle::after[\s\S]*width:\s*28px;[\s\S]*height:\s*28px;/)
  assert.match(html, /http-equiv="Content-Security-Policy"/)
  assert.match(html, /default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';/)
  assert.doesNotMatch(html, /__dsBotSetSelection/)
  assert.match(html, /class="dim-veil"/)
  assert.match(html, /class="selection-frame"/)
  assert.match(html, /class="dimension-badge"/)
  assert.match(html, /class="action-bar"/)
  assert.match(html, /window\.addEventListener\('blur', finishDrag\)/)
  assert.match(html, /Drag &lt;script&gt;alert\(1\)&lt;\/script&gt;/)
  assert.doesNotMatch(html, /<script>alert\(1\)<\/script>/)
  assert.deepEqual(sanitizeCaptureLabels({}), {
    instruction: 'Drag to select a region · Esc to cancel',
    cancel: 'Cancel',
    confirm: 'Confirm',
  })
})

test('overlay webContents denies popups and blocks top-level navigation and redirects', async () => {
  const env = makeFakeEnv({ platform: 'win32' })
  const promise = env.controller.capture()
  await new Promise(resolve => setImmediate(resolve))

  const win = env.windows[0]
  assert.equal(typeof win.windowOpenHandler, 'function')
  assert.deepEqual(win.windowOpenHandler({ url: 'https://example.com' }), { action: 'deny' })

  let navPrevented = false
  for (const fn of win.wcListeners.get('will-navigate') ?? []) {
    fn({ preventDefault: () => { navPrevented = true } }, 'https://example.com')
  }
  assert.equal(navPrevented, true, 'will-navigate must be prevented on overlay windows')

  let redirPrevented = false
  for (const fn of win.wcListeners.get('will-redirect') ?? []) {
    fn({ preventDefault: () => { redirPrevented = true } }, 'https://example.com')
  }
  assert.equal(redirPrevented, true, 'will-redirect must be prevented on overlay windows')

  env.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  await promise
})

test('minimized main window on Windows is not hidden or forcibly restored', async () => {
  const env = makeFakeEnv({ platform: 'win32', mainMinimized: true })
  const promise = env.controller.capture()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(env.mainWin.hides, 0, 'minimized main window must not be hidden')
  env.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: env.windows[0].webContents,
    senderFrame: env.windows[0].webContents.mainFrame,
  })
  const result = await promise
  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(env.mainWin.shows, 0, 'minimized main window must not be forcibly shown')
  assert.equal(env.mainWin.focuses, 0, 'minimized main window must not be forcibly focused')
})

test('Linux Wayland detection and portal cancel/fullscreen lifecycle', async () => {
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland' }), true)
  assert.equal(isWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true)
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11' }), false)
  assert.equal(isWaylandSession('darwin', { WAYLAND_DISPLAY: 'wayland-0' }), false)

  // 1. Portal cancel returning empty sources hides main window before getSources and restores it on cancel
  let mainHiddenDuringPortal = null
  const cancelEmptyEnv = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    getSources: async () => {
      mainHiddenDuringPortal = cancelEmptyEnv.mainWin.hides > 0
      return []
    },
  })
  const emptyRes = await cancelEmptyEnv.controller.capture()
  assert.equal(mainHiddenDuringPortal, true, 'main window must hide before getSources on Wayland so it is not captured')
  assert.deepEqual(emptyRes, { ok: false, canceled: true })
  assert.equal(cancelEmptyEnv.mainWin.hides, 1)
  assert.equal(cancelEmptyEnv.mainWin.shows, 1, 'main window must be restored when portal cancels')
  assert.equal(cancelEmptyEnv.mainWin.focuses, 1)

  // 2. Portal cancel throwing dismissal error returns canceled and restores main window
  const cancelThrowEnv = makeFakeEnv({
    platform: 'linux',
    env: { WAYLAND_DISPLAY: 'wayland-0' },
    getSources: async () => { throw new Error('User cancelled screen share portal') },
  })
  const throwRes = await cancelThrowEnv.controller.capture()
  assert.deepEqual(throwRes, { ok: false, canceled: true })
  assert.equal(cancelThrowEnv.mainWin.hides, 1)
  assert.equal(cancelThrowEnv.mainWin.shows, 1)

  // 3. Portal success hides main window before getSources, opens a single fullscreen overlay
  //    without client-side setBounds, and normalizes stretched multi-display thumbnails to
  //    the portal-chosen display's native physical resolution
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1.5 },
  ]
  const okEnv = makeFakeEnv({
    displays,
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    shouldUseDarkColors: true,
    getSources: async (opts) => {
      assert.equal(okEnv.mainWin.hides, 1, 'main window must be hidden before getSources on Wayland')
      assert.deepEqual(opts.thumbnailSize, { width: 2880, height: 1800 }, 'Wayland requests max physical size across displays so larger monitors are not downscaled')
      // Simulate user picking Display 2 (1920x1080@1.5x = 2880x1620) in portal while Electron
      // returns a thumbnail scaled to opts.thumbnailSize (2880x1800)
      return [{
        id: 'screen:2:0',
        display_id: '2',
        thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height),
      }]
    },
  })
  const okPromise = okEnv.controller.capture()
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(okEnv.getSourceOptionsHistory().length, 1, 'Wayland must invoke getSources only once')
  assert.equal(okEnv.windows.length, 1, 'Wayland opens a single fullscreen overlay for the portal source')
  const win = okEnv.windows[0]
  assert.equal(win.options.fullscreen, true)
  assert.equal(win.options.fullscreenable, true)
  assert.equal(win.options.resizable, true, 'Wayland fullscreen overlay must be resizable so compositors do not constrain xdg_toplevel to 800x600')
  assert.equal(win.options.width, 1920, 'Wayland overlay must pass target display width')
  assert.equal(win.options.height, 1080, 'Wayland overlay must pass target display height')
  assert.equal(win.options.x, undefined)
  assert.equal(win.setBoundsCalls.length, 0, 'Wayland must not call setBounds across monitors')
  assert.equal(okEnv.mainWin.hides, 1)

  okEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  okEnv.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  assert.equal(win.sent[0][1].theme, 'dark')

  // Selecting 400x300 DIP on Display 2 (1920x1080@1.5x) must crop unstretched 600x450 physical pixels
  okEnv.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
    { x: 100, y: 100, width: 400, height: 300, viewportWidth: 1920, viewportHeight: 1080 },
  )
  const okRes = await okPromise
  assert.equal(okRes.ok, true)
  assert.equal(okRes.width, 600, 'Wayland crop width must match Display 2 native 1.5x pixels without stretching')
  assert.equal(okRes.height, 450, 'Wayland crop height must match Display 2 native 1.5x pixels without stretching')
  assert.equal(okEnv.mainWin.shows, 1)
  assert.equal(okEnv.mainWin.focuses, 1)
})

test('uses JPEG preview dataUrl when toJPEG is available while keeping lossless PNG crop', async () => {
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10])
  const pngBytes = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }]
  const sources = [{
    id: 'screen:1:0',
    display_id: '1',
    thumbnail: makeFakeImage(2560, 1600, pngBytes, { jpegBytes }),
  }]
  const env = makeFakeEnv({ displays, sources, platform: 'darwin' })
  const promise = env.controller.capture()
  await new Promise(resolve => setImmediate(resolve))

  const win = env.windows[0]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  assert.match(win.sent[0][1].dataUrl, /^data:image\/jpeg;base64,/)

  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
    { x: 100, y: 100, width: 200, height: 150, viewportWidth: 1280, viewportHeight: 800 },
  )
  const res = await promise
  assert.equal(res.ok, true)
  assert.equal(res.mime, 'image/png')
  assert.equal(res.width, 400)
  assert.equal(res.height, 300)
  assert.deepEqual(sources[0].thumbnail.crops, [{ x: 200, y: 200, width: 400, height: 300 }])
  assert.deepEqual(
    Buffer.from(res.bytes),
    Buffer.concat([pngBytes, Buffer.from(':200,200,400x300')]),
  )
})

test('macOS native fullscreen main window exits fullscreen before hide and restores fullscreen on finish', async () => {
  const env = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 5000,
  })

  const capturePromise = env.controller.capture()
  await new Promise(resolve => setImmediate(resolve))

  // Must exit fullscreen first and wait for leave-full-screen before hiding or calling getSources
  assert.deepEqual(env.mainWin.fullScreenCalls, [false])
  assert.equal(env.mainWin.hides, 0, 'must not hide before leave-full-screen fires')
  assert.equal(env.getSourceOptionsHistory().length, 0, 'must not capture before leave-full-screen fires')

  env.mainWin.emit('leave-full-screen')
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(env.mainWin.hides, 1, 'main window hides once leave-full-screen fires')
  assert.equal(env.getSourceOptionsHistory().length, 1)
  assert.deepEqual(env.mainWin.eventLog.slice(0, 3), ['setFullScreen:false', 'hide', 'getSources'])
  assert.equal(env.windows.length, 1)

  env.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: env.windows[0].webContents,
    senderFrame: env.windows[0].webContents.mainFrame,
  })
  const result = await capturePromise
  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(env.mainWin.shows, 1)
  assert.equal(env.mainWin.focuses, 1)
  assert.deepEqual(env.mainWin.fullScreenCalls, [false, true], 'restores native fullscreen after capture finishes')
  assert.equal(env.mainWin.fullScreen, true)
})

test('macOS fullscreen exit timeout or setFullScreen error aborts without hiding fullscreen window', async () => {
  // 1. Timeout before leave-full-screen fires
  const timeoutEnv = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 15,
  })
  const timeoutRes = await timeoutEnv.controller.capture()
  assert.deepEqual(timeoutRes, { ok: false, error: 'fullscreen-exit-failed' })
  assert.equal(timeoutEnv.mainWin.hides, 0, 'must not hide when fullscreen exit times out')
  assert.equal(timeoutEnv.getSourceOptionsHistory().length, 0, 'must not capture when fullscreen exit times out')
  assert.deepEqual(timeoutEnv.mainWin.fullScreenCalls, [false], 'must not immediately re-enter fullscreen on timeout while exit animation may still be running')

  // 2. setFullScreen(false) throws
  const throwEnv = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    throwOnSetFullScreen: true,
    fullScreenExitTimeoutMs: 5000,
  })
  const throwRes = await throwEnv.controller.capture()
  assert.deepEqual(throwRes, { ok: false, error: 'fullscreen-exit-failed' })
  assert.equal(throwEnv.mainWin.hides, 0, 'must not hide when setFullScreen(false) throws')
  assert.equal(throwEnv.getSourceOptionsHistory().length, 0)
  assert.deepEqual(throwEnv.mainWin.fullScreenCalls, [false], 'must not re-enter fullscreen when exit threw')
})

test('dispose() during quit tears down cleanly without re-showing, focusing, or re-fullscreening main window', async () => {
  // 1. Dispose mid-fullscreen-exit
  const fsEnv = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 5000,
  })
  const fsPromise = fsEnv.controller.capture()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(fsEnv.mainWin.fullScreenCalls, [false])
  assert.equal(fsEnv.mainWin.hides, 0)

  fsEnv.controller.dispose()
  const fsResult = await fsPromise
  assert.deepEqual(fsResult, { ok: false, canceled: true })
  assert.equal(fsEnv.mainWin.hides, 0, 'must not hide after session was disposed mid-fullscreen-exit')
  assert.equal(fsEnv.mainWin.shows, 0, 'dispose must not show main window during quit')
  assert.equal(fsEnv.mainWin.focuses, 0, 'dispose must not focus main window during quit')
  assert.deepEqual(fsEnv.mainWin.fullScreenCalls, [false], 'dispose must not re-enter fullscreen during quit')

  // Emitting late leave-full-screen must not hide the window
  fsEnv.mainWin.emit('leave-full-screen')
  assert.equal(fsEnv.mainWin.hides, 0)

  // 2. Dispose while overlays are open and main window is hidden
  const activeEnv = makeFakeEnv({ platform: 'darwin' })
  const activePromise = activeEnv.controller.capture()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(activeEnv.windows.length, 1)
  assert.equal(activeEnv.mainWin.hides, 1)

  activeEnv.controller.dispose()
  const activeResult = await activePromise
  assert.deepEqual(activeResult, { ok: false, canceled: true })
  assert.equal(activeEnv.windows[0].destroyed, true, 'dispose must destroy open overlays')
  assert.equal(activeEnv.mainWin.shows, 0, 'dispose must not re-show hidden main window on quit')
  assert.equal(activeEnv.mainWin.focuses, 0, 'dispose must not re-focus main window on quit')
})

test('overlay reload re-delivers init payload and blocks reload shortcuts', async () => {
  const env = makeFakeEnv({
    platform: 'darwin',
    shouldUseDarkColors: true,
  })
  const promise = env.controller.capture({
    labels: { instruction: 'Drag area', cancel: 'No', confirm: 'Yes' },
  })
  await new Promise(resolve => setImmediate(resolve))

  const win = env.windows[0]
  const emitReady = () => env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })

  // Initial ready sends init once; duplicate ready in the same load is ignored
  emitReady()
  emitReady()
  assert.equal(win.sent.length, 1)
  assert.equal(win.sent[0][0], 'ds-bot:screen-capture:init')
  const initialPayload = win.sent[0][1]

  // Subframe navigation must not reset initialized state
  for (const fn of win.wcListeners.get('did-start-navigation') ?? []) {
    fn({ isMainFrame: false }, 'about:blank', false, false)
  }
  emitReady()
  assert.equal(win.sent.length, 1, 'subframe navigation must not re-trigger init')

  // Reloading the overlay (e.g. macOS menu Reload / forceReload) resets initialized and re-sends init
  for (const fn of win.wcListeners.get('did-start-loading') ?? []) fn()
  emitReady()
  assert.equal(win.sent.length, 2, 'did-start-loading must allow reloaded overlay to receive init again')
  assert.deepEqual(win.sent[1][1], initialPayload)

  // Main-frame did-start-navigation also resets initialized state
  for (const fn of win.wcListeners.get('did-start-navigation') ?? []) {
    fn({ isMainFrame: true }, win.url, false, true)
  }
  emitReady()
  assert.equal(win.sent.length, 3, 'main-frame did-start-navigation must allow re-init')
  assert.deepEqual(win.sent[2][1], initialPayload)

  // Reload shortcuts (Cmd+R, Ctrl+R, F5) are prevented on overlay webContents,
  // and Escape cancels the active session from the main process as a fallback.
  const dispatchInput = (input) => {
    let prevented = false
    for (const fn of win.wcListeners.get('before-input-event') ?? []) {
      fn({ preventDefault: () => { prevented = true } }, input)
    }
    return prevented
  }
  assert.equal(dispatchInput({ type: 'keyDown', key: 'r', meta: true }), true, 'Cmd+R must be prevented')
  assert.equal(dispatchInput({ type: 'keyDown', key: 'R', control: true }), true, 'Ctrl+R must be prevented')
  assert.equal(dispatchInput({ type: 'keyDown', key: 'F5' }), true, 'F5 must be prevented')
  assert.equal(dispatchInput({ type: 'keyDown', key: 'Enter' }), false, 'Enter must not be prevented')
  assert.equal(dispatchInput({ type: 'keyDown', key: 'Escape' }), true, 'Escape must be handled in main process')

  const result = await promise
  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(env.controller.isActive(), false)
})

function runOverlayScriptHarness({
  width = 1280,
  height = 800,
  scaleFactor = 2,
  autoLoadBackdrop = true,
  backdropNaturalWidth = 0,
  backdropNaturalHeight = 0,
} = {}) {
  const html = overlayHtml()
  const match = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(match, 'overlayHtml must contain inline script')

  const makeEl = (id, { dataset = {} } = {}) => {
    const classes = new Set()
    const listeners = new Map()
    const el = {
      id,
      dataset,
      style: {},
      src: '',
      complete: false,
      naturalWidth: 0,
      naturalHeight: 0,
      onload: null,
      onerror: null,
      textContent: '',
      offsetWidth: id === 'actionBar' ? 200 : 92,
      offsetHeight: id === 'actionBar' ? 42 : 24,
      classList: {
        add: (c) => classes.add(c),
        remove: (c) => classes.delete(c),
        contains: (c) => classes.has(c),
      },
      addEventListener: (type, fn) => {
        const list = listeners.get(type) ?? []
        list.push(fn)
        listeners.set(type, list)
      },
      dispatch: (type, event = {}) => {
        const ev = {
          preventDefault: () => {},
          stopPropagation: () => {},
          target: el,
          ...event,
        }
        for (const fn of listeners.get(type) ?? []) fn(ev)
      },
      closest: (selector) => {
        if (selector === '#actionBar' && (id === 'actionBar' || id === 'btnCancel' || id === 'btnConfirm')) return el
        if (selector === '[data-handle]' && dataset.handle) return el
        return null
      },
    }
    if (id === 'backdrop') {
      let _src = ''
      Object.defineProperty(el, 'src', {
        get: () => _src,
        set: (val) => {
          _src = val
          el.complete = false
          el.naturalWidth = 0
          el.naturalHeight = 0
          if (autoLoadBackdrop && val) {
            el.complete = true
            el.naturalWidth = backdropNaturalWidth
            el.naturalHeight = backdropNaturalHeight
            el.onload?.()
          }
        },
      })
    }
    return el
  }

  const elements = new Map([
    ['stage', makeEl('stage')],
    ['backdrop', makeEl('backdrop')],
    ['veil', makeEl('veil')],
    ['guideTop', makeEl('guideTop')],
    ['guideBottom', makeEl('guideBottom')],
    ['guideLeft', makeEl('guideLeft')],
    ['guideRight', makeEl('guideRight')],
    ['instruction', makeEl('instruction')],
    ['frame', makeEl('frame')],
    ['badge', makeEl('badge')],
    ['actionBar', makeEl('actionBar')],
    ['btnCancel', makeEl('btnCancel')],
    ['btnConfirm', makeEl('btnConfirm')],
    ['labelCancel', makeEl('labelCancel')],
    ['labelConfirm', makeEl('labelConfirm')],
  ])
  const handleBr = makeEl('handleBr', { dataset: { handle: 'br' } })

  const windowListeners = new Map()
  const confirmed = []
  const reportedErrors = []
  let canceled = 0
  let readyCalls = 0
  let previewReadyCalls = 0
  let focusCalls = 0
  let onInitCb = null
  let onClearCb = null

  const winObj = {
    innerWidth: width,
    innerHeight: height,
    devicePixelRatio: scaleFactor,
    addEventListener: (type, fn) => {
      const list = windowListeners.get(type) ?? []
      list.push(fn)
      windowListeners.set(type, list)
    },
    screenCaptureOverlay: {
      onInit: (cb) => { onInitCb = cb },
      onClear: (cb) => { onClearCb = cb },
      ready: () => { readyCalls += 1 },
      previewReady: () => { previewReadyCalls += 1 },
      focusDisplay: () => { focusCalls += 1 },
      confirm: (payload) => { confirmed.push({ ...payload }) },
      cancel: () => { canceled += 1 },
      reportError: (reason) => { reportedErrors.push(reason) },
    },
  }

  const docObj = {
    documentElement: { clientWidth: width, clientHeight: height, dataset: {} },
    getElementById: (id) => elements.get(id) ?? null,
  }

  vm.runInNewContext(match[1], {
    window: winObj,
    document: docObj,
    Math,
    Promise,
    setTimeout,
    clearTimeout,
  })

  const dispatchWindow = (type, event = {}) => {
    const ev = { preventDefault: () => {}, stopPropagation: () => {}, ...event }
    for (const fn of windowListeners.get(type) ?? []) fn(ev)
  }

  return {
    elements,
    handleBr,
    confirmed,
    reportedErrors,
    getCanceled: () => canceled,
    getReadyCalls: () => readyCalls,
    getPreviewReadyCalls: () => previewReadyCalls,
    getFocusCalls: () => focusCalls,
    triggerInit: (payload) => onInitCb?.(payload),
    triggerClear: () => onClearCb?.(),
    dispatchStage: (type, event) => elements.get('stage').dispatch(type, event),
    dispatchWindow,
  }
}

test('overlay drag-selection preserves dragMode across <2px intermediate mousemove frames and enables adjust/confirm/blur', () => {
  const h = runOverlayScriptHarness({ width: 1280, height: 800, scaleFactor: 2 })
  assert.equal(h.getReadyCalls(), 1)
  h.triggerInit({ dataUrl: 'data:image/jpeg;base64,abc', scaleFactor: 2 })

  // 1. Create drag starting horizontally (height = 0 on first mousemove), then diagonally -> shows action bar on mouseup
  h.dispatchStage('mousedown', { button: 0, clientX: 200, clientY: 150, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 260, clientY: 150 }) // height === 0 (< 2px)
  assert.equal(h.elements.get('frame').style.display, 'none', 'sub-2px frame hides selection visuals while dragging')

  h.dispatchWindow('mousemove', { clientX: 400, clientY: 310 })
  assert.equal(h.elements.get('frame').style.display, 'block', 'selection resumes rendering once >= 2x2')
  assert.equal(h.elements.get('badge').textContent, '400 \u00d7 320')

  h.dispatchWindow('mouseup')
  assert.equal(h.confirmed.length, 0, 'initial drag release must show action bar for adjustment instead of auto-confirming')
  assert.equal(h.elements.get('actionBar').classList.contains('visible'), true, 'action bar must appear on create mouseup')
  h.elements.get('btnConfirm').dispatch('click')
  assert.equal(h.confirmed.length, 1, 'clicking Confirm must confirm selection after intermediate 0-height mousemove')
  assert.deepEqual(h.confirmed[0], {
    x: 200,
    y: 150,
    width: 200,
    height: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
  })

  // 2. Create drag starting vertically (width = 0 on first mousemove), then diagonally -> confirm via Enter
  h.triggerClear()
  h.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 100, clientY: 180 }) // width === 0 (< 2px)
  h.dispatchWindow('mousemove', { clientX: 220, clientY: 200 })
  h.dispatchWindow('mouseup')
  assert.equal(h.elements.get('actionBar').classList.contains('visible'), true)
  h.dispatchWindow('keydown', { key: 'Enter' })
  assert.equal(h.confirmed.length, 2, 'Enter must confirm selection after an intermediate 0-width mousemove')
  assert.deepEqual(h.confirmed[1], {
    x: 100,
    y: 100,
    width: 120,
    height: 100,
    viewportWidth: 1280,
    viewportHeight: 800,
  })

  // 3. Resize drag crossing opposite edge (intermediate width = 0) preserves dragMode and shows actionBar on mouseup
  // Use the active selection { x: 100, y: 100, width: 120, height: 100 } from step 2
  h.dispatchStage('mousedown', { button: 0, clientX: 220, clientY: 200, target: h.handleBr })
  h.dispatchWindow('mousemove', { clientX: 100, clientY: 180 }) // width === 0 across left edge
  assert.equal(h.elements.get('frame').style.display, 'none')
  h.dispatchWindow('mousemove', { clientX: 40, clientY: 260 }) // inverted past left edge: x=40..100 (w=60), y=100..260 (h=160)
  assert.equal(h.elements.get('frame').style.display, 'block')
  h.dispatchWindow('mouseup')
  assert.equal(h.elements.get('actionBar').classList.contains('visible'), true, 'action bar must appear after resize crosses opposite edge')
  h.elements.get('btnConfirm').dispatch('click')
  assert.equal(h.confirmed.length, 3)
  assert.deepEqual(h.confirmed[2], {
    x: 40,
    y: 100,
    width: 60,
    height: 160,
    viewportWidth: 1280,
    viewportHeight: 800,
  })

  // 4. Window blur during drag finalizes drag cleanly without latching dragMode
  h.triggerClear()
  h.dispatchStage('mousedown', { button: 0, clientX: 80, clientY: 80, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 180, clientY: 180 })
  h.dispatchWindow('blur')
  assert.equal(h.elements.get('actionBar').classList.contains('visible'), true, 'blur must finalize >=4x4 drag and show action bar')
  h.dispatchWindow('mousemove', { clientX: 500, clientY: 500 })
  assert.equal(h.elements.get('frame').style.width, '100px', 'further mousemove after blur must not mutate selection')

  // 5. Tiny < 4x4 click-release clears selection without confirming
  h.triggerClear()
  h.dispatchStage('mousedown', { button: 0, clientX: 50, clientY: 50, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 51, clientY: 51 })
  h.dispatchWindow('mouseup')
  assert.equal(h.confirmed.length, 3, 'sub-4px drag must not confirm')
  assert.equal(h.elements.get('frame').style.display, 'none')
})

test('overlay webContents render-process-gone and preload-error tear down session, release lock, and restore main window', async () => {
  // 1. render-process-gone
  const crashEnv = makeFakeEnv()
  const crashPromise = crashEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(crashEnv.controller.isActive(), true)
  const crashWin = crashEnv.windows[0]
  const goneHandlers = crashWin.wcListeners.get('render-process-gone') ?? []
  assert.ok(goneHandlers.length > 0, 'overlay must listen for render-process-gone')
  goneHandlers[0]({}, { reason: 'crashed' })

  const crashRes = await crashPromise
  assert.deepEqual(crashRes, { ok: false, error: 'overlay-crashed' })
  assert.equal(crashEnv.controller.isActive(), false)
  assert.equal(crashWin.destroyed, true)
  assert.equal(crashEnv.mainWin.shows, 1)
  assert.equal(crashEnv.mainWin.focuses, 1)

  // 2. preload-error
  const preloadEnv = makeFakeEnv()
  const preloadPromise = preloadEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(preloadEnv.controller.isActive(), true)
  const preloadWin = preloadEnv.windows[0]
  const preloadHandlers = preloadWin.wcListeners.get('preload-error') ?? []
  assert.ok(preloadHandlers.length > 0, 'overlay must listen for preload-error')
  preloadHandlers[0]({}, '/app/src/screen-capture-preload.cjs', new Error('failed to load preload'))

  const preloadRes = await preloadPromise
  assert.deepEqual(preloadRes, { ok: false, error: 'overlay-preload-failed' })
  assert.equal(preloadEnv.controller.isActive(), false)
  assert.equal(preloadWin.destroyed, true)
  assert.equal(preloadEnv.mainWin.shows, 1)
  assert.equal(preloadEnv.mainWin.focuses, 1)
})

test('overlay init handshake timeout cleans up stuck overlay, releases busy lock, and restores main window', async () => {
  // 1. Times out when overlay never sends ready
  const env = makeFakeEnv({ initTimeoutMs: 25 })
  const promise = env.controller.capture()
  const res = await promise
  assert.deepEqual(res, { ok: false, error: 'overlay-init-timeout' })
  assert.equal(env.controller.isActive(), false)
  assert.equal(env.windows[0].destroyed, true)
  assert.equal(env.mainWin.shows, 1)
  assert.equal(env.mainWin.focuses, 1)

  // 2. Completing ready + preview-ready + ready-to-show clears the timeout so user can select after timeout window
  const okEnv = makeFakeEnv({ initTimeoutMs: 120 })
  const okPromise = okEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  const win = okEnv.windows[0]
  okEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  okEnv.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  await new Promise(r => setTimeout(r, 160))
  assert.equal(okEnv.controller.isActive(), true, 'session must remain active after init + preview-ready + show complete')
  okEnv.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  const okRes = await okPromise
  assert.deepEqual(okRes, { ok: false, canceled: true })
})

test('overlay init-send failure, uninitialized confirm, and overlay preview error IPC are handled safely', async () => {
  // 1. Throwing on webContents.send('ds-bot:screen-capture:init') finishes session immediately
  const failEnv = makeFakeEnv({ throwOnInitSend: true })
  const failPromise = failEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  const failWin = failEnv.windows[0]
  failEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: failWin.webContents,
    senderFrame: failWin.webContents.mainFrame,
  })
  const failRes = await failPromise
  assert.deepEqual(failRes, { ok: false, error: 'overlay-init-failed' })
  assert.equal(failEnv.controller.isActive(), false)
  assert.equal(failWin.destroyed, true)
  assert.equal(failEnv.mainWin.shows, 1)

  // 2. Confirm before ready or before preview-ready is ignored; overlay error IPC tears down session
  const errEnv = makeFakeEnv()
  const errPromise = errEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  const errWin = errEnv.windows[0]
  errEnv.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: errWin.webContents, senderFrame: errWin.webContents.mainFrame },
    { x: 10, y: 10, width: 100, height: 100, viewportWidth: 1280, viewportHeight: 800 },
  )
  assert.equal(errEnv.controller.isActive(), true, 'confirm before ready must be ignored')

  errEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: errWin.webContents,
    senderFrame: errWin.webContents.mainFrame,
  })
  errEnv.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: errWin.webContents, senderFrame: errWin.webContents.mainFrame },
    { x: 10, y: 10, width: 100, height: 100, viewportWidth: 1280, viewportHeight: 800 },
  )
  assert.equal(errEnv.controller.isActive(), true, 'confirm before preview-ready must be ignored')

  // Unauthorized sender on error channel is ignored
  errEnv.ipcListeners.get('ds-bot:screen-capture:error')({ sender: {} }, 'overlay-preview-failed')
  assert.equal(errEnv.controller.isActive(), true)

  // Authorized overlay reports preview decode failure
  errEnv.ipcListeners.get('ds-bot:screen-capture:error')(
    { sender: errWin.webContents, senderFrame: errWin.webContents.mainFrame },
    'overlay-preview-failed',
  )
  const errRes = await errPromise
  assert.deepEqual(errRes, { ok: false, error: 'overlay-preview-failed' })
  assert.equal(errEnv.controller.isActive(), false)
  assert.equal(errWin.destroyed, true)
  assert.equal(errEnv.mainWin.shows, 1)
})

test('overlay dimension badge scales from imageWidth/imageHeight over viewport ratio (Wayland cross-monitor placement)', async () => {
  // Verify main process sends imageWidth and imageHeight from entry.image.getSize()
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays: [
      { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1200 }, scaleFactor: 1 },
      { id: 2, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
    ],
    sources: [{ id: 'screen:2:0', display_id: '2', thumbnail: makeFakeImage(2560, 1440) }],
  })
  const promise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  const win = env.windows[0]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  const initPayload = win.sent[0][1]
  assert.equal(initPayload.imageWidth, 2560)
  assert.equal(initPayload.imageHeight, 1440)
  env.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  await promise

  // Simulate Wayland compositor placing the fullscreen overlay on monitor 1 (1920x1200, scaleFactor=1)
  // while displaying the captured monitor 2 snapshot (2560x1440).
  const h = runOverlayScriptHarness({ width: 1920, height: 1200, scaleFactor: 1 })
  h.triggerInit({
    dataUrl: 'data:image/jpeg;base64,abc',
    scaleFactor: 1,
    imageWidth: 2560,
    imageHeight: 1440,
  })
  h.dispatchStage('mousedown', { button: 0, clientX: 300, clientY: 200, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 900, clientY: 700 }) // 600x500 CSS px
  const expectedCrop = computeCropRect(
    { x: 300, y: 200, width: 600, height: 500 },
    { width: 1920, height: 1200 },
    { width: 2560, height: 1440 },
  )
  // scaleX = 2560/1920 = 4/3 -> 800; scaleY = 1440/1200 = 1.2 -> 600
  assert.deepEqual(expectedCrop, { x: 400, y: 240, width: 800, height: 600 })
  assert.equal(h.elements.get('badge').textContent, `${expectedCrop.width} \u00d7 ${expectedCrop.height}`)
})

test('overlay gates drag-selection and confirm until preview image decodes, while allowing cancel and reporting decode failures', async () => {
  const h = runOverlayScriptHarness({ width: 1280, height: 800, scaleFactor: 2, autoLoadBackdrop: false })
  const backdrop = h.elements.get('backdrop')

  // Before init: drag does not select or confirm, but Escape still cancels
  h.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 300, clientY: 250 })
  h.dispatchWindow('mouseup')
  assert.equal(h.confirmed.length, 0)
  assert.equal(h.elements.get('frame').style.display, undefined)
  h.dispatchWindow('keydown', { key: 'Escape' })
  assert.equal(h.getCanceled(), 1)

  // After init, before backdrop finishes loading/decoding: drag is still blocked
  let resolveDecode
  backdrop.decode = () => new Promise((resolve) => { resolveDecode = resolve })
  h.triggerInit({ dataUrl: 'data:image/jpeg;base64,abc', scaleFactor: 2, imageWidth: 2560, imageHeight: 1600 })
  h.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 300, clientY: 250 })
  h.dispatchWindow('mouseup')
  assert.equal(h.confirmed.length, 0)

  // Fire onload, still waiting on decode()
  backdrop.onload()
  assert.equal(h.getPreviewReadyCalls(), 0, 'previewReady must not fire before backdrop.decode() resolves')
  h.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 300, clientY: 250 })
  h.dispatchWindow('mouseup')
  assert.equal(h.confirmed.length, 0)

  // Resolve decode(): now previewReady fires and selection + confirm succeed
  resolveDecode()
  await new Promise(r => setImmediate(r))
  assert.equal(h.getPreviewReadyCalls(), 1, 'previewReady must fire once backdrop.decode() resolves')
  h.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 300, clientY: 250 })
  h.dispatchWindow('mouseup')
  assert.equal(h.elements.get('actionBar').classList.contains('visible'), true)
  h.elements.get('btnConfirm').dispatch('click')
  assert.equal(h.confirmed.length, 1)

  // Decode / image error reports failure via bridge and blocks further selection
  const errHarness = runOverlayScriptHarness({ width: 1280, height: 800, scaleFactor: 2, autoLoadBackdrop: false })
  errHarness.triggerInit({ dataUrl: 'data:image/jpeg;base64,corrupt', scaleFactor: 2 })
  errHarness.elements.get('backdrop').onerror()
  assert.deepEqual(errHarness.reportedErrors, ['overlay-preview-failed'])
  errHarness.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: errHarness.elements.get('stage') })
  errHarness.dispatchWindow('mousemove', { clientX: 300, clientY: 250 })
  errHarness.dispatchWindow('mouseup')
  assert.equal(errHarness.confirmed.length, 0)
})

test('macOS mid-capture permission revocation handles empty thumbnails and restores main window before opening System Settings', async () => {
  const events = []
  let statusCalls = 0
  const controller = createScreenCapture({
    BrowserWindow: class {},
    desktopCapturer: {
      getSources: async () => [{ id: 'screen:1:0', display_id: '1', thumbnail: { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) } }],
    },
    screen: {
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }],
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
    },
    systemPreferences: {
      getMediaAccessStatus: () => (++statusCalls === 1 ? 'granted' : 'denied'),
    },
    ipcMain: { on() {} },
    openExternal: async (url) => { events.push(`openExternal:${url}`) },
    getMainWindow: () => ({
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFullScreen: () => false,
      hide: () => { events.push('hide') },
      show: () => { events.push('show') },
      focus: () => { events.push('focus') },
    }),
    platform: 'darwin',
    hideDelayMs: 0,
    log: { warn() {} },
  })
  const result = await controller.capture()
  assert.deepEqual(result, { ok: false, error: 'permission-denied', status: 'denied', platform: 'darwin' })
  assert.deepEqual(events, ['hide', 'show', 'focus', `openExternal:${MACOS_SCREEN_RECORDING_URL}`], 'mainWin must restore before openExternal so System Settings stays in front')
  assert.equal(controller.isActive(), false)
})

test('non-Wayland multi-display skips unmatched display when display_id is missing and sources are incomplete, and falls back focusDisplayId', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 20, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ]
  const img2 = makeFakeImage(1920, 1080)
  const windows = []
  const ipcListeners = new Map()
  const controller = createScreenCapture({
    BrowserWindow: class {
      constructor(opts) {
        this.opts = opts
        this.shown = false
        this.focused = false
        this.shownInactive = false
        this.destroyed = false
        this.listeners = new Map()
        this.webContents = {
          mainFrame: { id: 1 },
          on() {},
          setWindowOpenHandler() {},
          send() {},
        }
        windows.push(this)
      }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true }
      show() { this.shown = true }
      focus() { this.focused = true }
      showInactive() { this.shownInactive = true }
      setBounds() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      on(ev, fn) { this.listeners.set(ev, fn) }
      once(ev, fn) { this.listeners.set(ev, fn) }
      loadURL() { this.listeners.get('ready-to-show')?.(); return Promise.resolve() }
    },
    desktopCapturer: {
      // Only return 1 source matching display 20 (active display 10 has no source; missing display_id on 2880x1800 call)
      getSources: async ({ thumbnailSize }) => {
        if (thumbnailSize.width === 2880) return [{ id: 'screen:x', display_id: '', thumbnail: img2 }]
        return [{ id: 'screen:20', display_id: '20', thumbnail: img2 }]
      },
    },
    screen: {
      getAllDisplays: () => displays,
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => displays[0], // cursor is on display 10, which has no matched source
    },
    ipcMain: { on: (ch, fn) => ipcListeners.set(ch, fn) },
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    hideDelayMs: 0,
    log: { warn() {} },
  })

  const capturePromise = controller.capture()
  await new Promise(r => setImmediate(r))

  // Display 10 had only 1 source (< 2 displays) with empty display_id, so it must be skipped instead of mismatched
  assert.equal(windows.length, 1, 'unmatched display with incomplete sources and empty display_id must be skipped')
  assert.equal(windows[0].opts.x, 1440, 'only display 20 overlay should open')
  assert.equal(windows[0].shown, false, 'overlay must stay hidden until preview-ready arrives after backdrop decode')

  ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: windows[0].webContents,
    senderFrame: windows[0].webContents.mainFrame,
  })
  ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: windows[0].webContents,
    senderFrame: windows[0].webContents.mainFrame,
  })
  assert.equal(windows[0].shown, true, 'focusDisplayId must fall back to overlayTargets[0] when activeDisplayInfo is absent')
  assert.equal(windows[0].focused, true)
  assert.equal(windows[0].shownInactive, false)

  ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: windows[0].webContents,
    senderFrame: windows[0].webContents.mainFrame,
  })
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('Wayland multi-display with empty display_id infers unambiguous display and avoids cap-collision misattribution', async () => {
  // 1. Distinct aspect ratio (16:10 active vs 16:9 4K): no cap collision -> unambiguously infers 4K display 2
  const distinctDisplays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }, // 2880x1800 (16:10)
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }, // 3840x2160 (16:9)
  ]
  const img4kDistinct = makeFakeImage(3840, 2160)
  const distinctEnv = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays: distinctDisplays,
    sources: [{ id: 'screen:portal', display_id: '', thumbnail: img4kDistinct }],
  })
  const distinctPromise = distinctEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(distinctEnv.windows.length, 1)
  distinctEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: distinctEnv.windows[0].webContents,
    senderFrame: distinctEnv.windows[0].webContents.mainFrame,
  })
  assert.equal(distinctEnv.windows[0].sent[0][1].displayId, '2', 'must infer 4K 16:9 display 2 when aspect ratio is unique')
  assert.equal(distinctEnv.windows[0].sent[0][1].scaleFactor, 2)
  assert.equal(distinctEnv.windows[0].sent[0][1].imageWidth, 3840)
  assert.equal(distinctEnv.windows[0].sent[0][1].imageHeight, 2160)
  distinctEnv.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: distinctEnv.windows[0].webContents,
    senderFrame: distinctEnv.windows[0].webContents.mainFrame,
  })
  assert.deepEqual(await distinctPromise, { ok: false, canceled: true })

  // 2. Same aspect ratio (16:9 1080p active vs 16:9 4K) at request cap (3840x2160):
  //    ambiguous cap collision -> must fall back to activeDisplayInfo without downscaling the thumbnail
  const sameAspectDisplays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }, // 1920x1080 (active)
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }, // 3840x2160
  ]
  const img4kAmbiguous = makeFakeImage(3840, 2160)
  const capEnv = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays: sameAspectDisplays,
    sources: [{ id: 'screen:portal', display_id: '', thumbnail: img4kAmbiguous }],
  })
  const capPromise = capEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(capEnv.windows.length, 1)
  capEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: capEnv.windows[0].webContents,
    senderFrame: capEnv.windows[0].webContents.mainFrame,
  })
  assert.equal(capEnv.windows[0].sent[0][1].displayId, '1', 'ambiguous cap collision must fall back to activeDisplayInfo rather than misattributing larger display 2')
  assert.equal(capEnv.windows[0].sent[0][1].scaleFactor, 1)
  assert.equal(capEnv.windows[0].sent[0][1].imageWidth, 3840, 'must not downscale 3840x2160 thumbnail on ambiguous cap collision')
  assert.equal(capEnv.windows[0].sent[0][1].imageHeight, 2160)
  assert.equal(img4kAmbiguous.resizes.length, 0)
  capEnv.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: capEnv.windows[0].webContents,
    senderFrame: capEnv.windows[0].webContents.mainFrame,
  })
  assert.deepEqual(await capPromise, { ok: false, canceled: true })

  // 3. Same aspect ratio (16:9 4K active vs 16:9 1080p) BELOW request cap (1920x1080):
  //    not at request cap -> unambiguously infers 1080p display 2
  const belowCapDisplays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 }, // 3840x2160 (active)
    { id: 2, bounds: { x: 1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }, // 1920x1080
  ]
  const img1080p = makeFakeImage(1920, 1080)
  const belowCapEnv = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays: belowCapDisplays,
    sources: [{ id: 'screen:portal', display_id: '', thumbnail: img1080p }],
  })
  const belowCapPromise = belowCapEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  belowCapEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: belowCapEnv.windows[0].webContents,
    senderFrame: belowCapEnv.windows[0].webContents.mainFrame,
  })
  assert.equal(belowCapEnv.windows[0].sent[0][1].displayId, '2', 'thumbnail below request cap must unambiguously infer 1080p display 2')
  belowCapEnv.ipcListeners.get('ds-bot:screen-capture:cancel')({
    sender: belowCapEnv.windows[0].webContents,
    senderFrame: belowCapEnv.windows[0].webContents.mainFrame,
  })
  assert.deepEqual(await belowCapPromise, { ok: false, canceled: true })
})

test('isQuitting prevents restoreMainWindow when overlay closes during app shutdown', async () => {
  let quitting = false
  const env = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: true,
    isQuitting: () => quitting,
  })
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.windows.length, 1)
  assert.equal(env.mainWin.hides, 1)

  // Simulate Electron closing overlay windows during quit before will-quit fires
  quitting = true
  env.windows[0].destroy()
  const result = await capturePromise
  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(env.mainWin.shows, 0, 'mainWin must not be shown during app quit')
  assert.equal(env.mainWin.focuses, 0, 'mainWin must not be focused during app quit')
  assert.deepEqual(env.mainWin.fullScreenCalls, [false], 'mainWin must not re-enter fullscreen during app quit')
})

test('cancelActive cancels an active overlay, restores mainWin, and keeps controller reusable', async () => {
  const env = makeFakeEnv()
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.controller.isActive(), true)
  assert.equal(env.windows.length, 1)

  env.controller.cancelActive()
  const result = await capturePromise
  assert.deepEqual(result, { ok: false, canceled: true })
  assert.equal(env.controller.isActive(), false)
  assert.equal(env.windows[0].destroyed, true)
  assert.equal(env.mainWin.shows, 1)
  assert.equal(env.mainWin.focuses, 1)

  // Controller remains usable after cancelActive (e.g. after system resume/unlock)
  const secondCapture = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.controller.isActive(), true)
  env.controller.cancelActive()
  assert.deepEqual(await secondCapture, { ok: false, canceled: true })
})

test('non-Wayland multi-display tracks usedSourceIds globally across resolution groups', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 20, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ]
  const img1 = makeFakeImage(2880, 1800)
  const img2 = makeFakeImage(1920, 1080)
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    displays,
    getSources: async ({ thumbnailSize }) => {
      if (thumbnailSize.width === 2880) {
        // Group 1 (display 10) matches source at index 1 by display_id ('screen:10:0')
        return [
          { id: 'screen:other:0', display_id: '99', thumbnail: img1 },
          { id: 'screen:10:0', display_id: '10', thumbnail: img1 },
        ]
      }
      // Group 2 (display 20, index 1) has missing display_id and sources[1] is the SAME source.id 'screen:10:0'
      return [
        { id: 'screen:other:0', display_id: '', thumbnail: img2 },
        { id: 'screen:10:0', display_id: '', thumbnail: img2 },
      ]
    },
  })

  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  // Display 20 must NOT reuse 'screen:10:0' already matched to Display 10 in Group 1
  assert.equal(env.windows.length, 1, 'display 20 must skip already-used source.id across resolution groups')
  assert.equal(env.windows[0].bounds.x, 0)

  env.controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('overlayHtml reports overlay-preview-timeout if backdrop decode hangs', async () => {
  const harness = runOverlayScriptHarness({ width: 1280, height: 800, scaleFactor: 2, autoLoadBackdrop: false })
  const backdrop = harness.elements.get('backdrop')
  backdrop.decode = () => new Promise(() => {}) // never resolves or rejects

  harness.triggerInit({
    dataUrl: 'data:image/jpeg;base64,hanging',
    scaleFactor: 2,
    previewTimeoutMs: 25,
  })
  backdrop.onload()

  await new Promise(r => setTimeout(r, 60))
  assert.deepEqual(harness.reportedErrors, ['overlay-preview-timeout'])

  // Selection remains blocked after timeout
  harness.dispatchStage('mousedown', { button: 0, clientX: 50, clientY: 50, target: harness.elements.get('stage') })
  harness.dispatchWindow('mousemove', { clientX: 200, clientY: 200 })
  harness.dispatchWindow('mouseup')
  assert.equal(harness.confirmed.length, 0)
  assert.equal(harness.getPreviewReadyCalls(), 0)
})

test('macOS fresh install TCC probe grants capture when user approves consent during 1x1 getSources probe', async () => {
  let status = 'denied'
  const probeCalls = []
  // Use a controller whose systemPreferences reads the dynamic `status`
  const windows = []
  const ipcListeners = new Map()
  const openedUrls = []
  const controller = createScreenCapture({
    BrowserWindow: class {
      constructor(opts) {
        this.opts = opts
        this.destroyed = false
        this.webContents = { mainFrame: { id: 1 }, on() {}, setWindowOpenHandler() {}, send() {} }
        windows.push(this)
      }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true }
      setBounds() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      on() {}
      once() {}
      loadURL() { return Promise.resolve() }
    },
    desktopCapturer: {
      getSources: async (opts) => {
        probeCalls.push(opts.thumbnailSize)
        if (opts.thumbnailSize.width === 1 && opts.thumbnailSize.height === 1) {
          // User grants Screen Recording in macOS TCC prompt
          status = 'granted'
          return []
        }
        return [{ id: 'screen:1:0', display_id: '1', thumbnail: makeFakeImage(2560, 1600) }]
      },
    },
    screen: {
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }],
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }),
    },
    systemPreferences: { getMediaAccessStatus: () => status },
    ipcMain: { on: (ch, fn) => ipcListeners.set(ch, fn) },
    openExternal: async (url) => { openedUrls.push(url) },
    platform: 'darwin',
    hideDelayMs: 0,
    log: { warn() {} },
  })
  const promise = controller.capture()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(probeCalls, [{ width: 1, height: 1 }, { width: 2560, height: 1600 }])
  assert.deepEqual(openedUrls, [])
  assert.equal(windows.length, 1, 'overlay must open after user approves macOS TCC prompt')
  assert.equal(controller.isActive(), true)
  controller.cancelActive()
  assert.deepEqual(await promise, { ok: false, canceled: true })
  assert.equal(controller.isActive(), false)
})

test('Linux X11 multi-monitor combined single screen source crops each display from virtual desktop union', async () => {
  const displays = [
    { id: 10, bounds: { x: -1920, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 20, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ]
  const combinedImages = []
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    displays,
    getSources: async (opts) => {
      const img = makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height)
      combinedImages.push(img)
      // Simulate ScreenCapturerX11 returning a single combined virtual-desktop source with empty display_id
      return [{ id: 'screen:0:0', display_id: '', thumbnail: img }]
    },
  })

  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  assert.deepEqual(env.getSourceOptionsHistory().map(o => o.thumbnailSize), [
    { width: 1920, height: 1080 },
    { width: 3840, height: 1080 },
  ], 'X11 combined desktop fallback must re-fetch at union virtual desktop physical size')
  assert.equal(env.windows.length, 2, 'must open an overlay for each display sliced from the combined X11 source')
  assert.deepEqual(env.windows[0].bounds, { x: -1920, y: 0, width: 1920, height: 1080 })
  assert.deepEqual(env.windows[1].bounds, { x: 0, y: 0, width: 1920, height: 1080 })
  assert.deepEqual(combinedImages.at(-1).crops, [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 1920, height: 1080 },
  ])

  // Confirm region on the right-hand monitor (display 20)
  const rightWin = env.windows[1]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: rightWin.webContents,
    senderFrame: rightWin.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: rightWin.webContents,
    senderFrame: rightWin.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: rightWin.webContents, senderFrame: rightWin.webContents.mainFrame },
    { x: 100, y: 50, width: 300, height: 200, viewportWidth: 1920, viewportHeight: 1080 },
  )
  const res = await capturePromise
  assert.equal(res.ok, true)
  assert.equal(res.width, 300)
  assert.equal(res.height, 200)
})

test('macOS fullscreen exit timeout and cancelActive restore fullscreen when delayed leave-full-screen arrives', async () => {
  // 1. Timeout: no immediate re-entry, but delayed leave-full-screen restores fullscreen
  const timeoutEnv = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 15,
  })
  const timeoutRes = await timeoutEnv.controller.capture()
  assert.deepEqual(timeoutRes, { ok: false, error: 'fullscreen-exit-failed' })
  assert.deepEqual(timeoutEnv.mainWin.fullScreenCalls, [false])
  timeoutEnv.mainWin.emit('leave-full-screen')
  assert.deepEqual(timeoutEnv.mainWin.fullScreenCalls, [false, true], 'delayed leave-full-screen after timeout must restore fullscreen')

  // 2. cancelActive() mid-fullscreen-exit (e.g. suspend/lock-screen): delayed leave-full-screen restores fullscreen
  const cancelEnv = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 5000,
  })
  const cancelPromise = cancelEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  cancelEnv.controller.cancelActive()
  assert.deepEqual(await cancelPromise, { ok: false, canceled: true })
  assert.deepEqual(cancelEnv.mainWin.fullScreenCalls, [false])
  cancelEnv.mainWin.emit('leave-full-screen')
  assert.deepEqual(cancelEnv.mainWin.fullScreenCalls, [false, true], 'delayed leave-full-screen after cancelActive must restore fullscreen')
})

test('non-Wayland heterogeneous displays refuse mismatched positional display_id and warn when falling back without display_id', async () => {
  const warnings = []
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },
    { id: 20, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ]
  const windows = []
  const controller = createScreenCapture({
    BrowserWindow: class {
      constructor(opts) {
        this.opts = opts
        this.destroyed = false
        this.webContents = { mainFrame: { id: 1 }, on() {}, setWindowOpenHandler() {}, send() {} }
        windows.push(this)
      }
      isDestroyed() { return this.destroyed }
      destroy() { this.destroyed = true }
      setBounds() {}
      setAlwaysOnTop() {}
      setVisibleOnAllWorkspaces() {}
      on() {}
      once() {}
      loadURL() { return Promise.resolve() }
    },
    desktopCapturer: {
      getSources: async ({ thumbnailSize }) => {
        if (thumbnailSize.width === 2880) {
          // Positional source[0] has conflicting display_id '99' -> must NOT be assigned to display 10
          return [
            { id: 'screen:99:0', display_id: '99', thumbnail: makeFakeImage(2880, 1800) },
            { id: 'screen:20:0', display_id: '20', thumbnail: makeFakeImage(2880, 1800) },
          ]
        }
        // Display 20 (index 1) has empty display_id -> positional fallback allowed with warning
        return [
          { id: 'screen:99:0', display_id: '99', thumbnail: makeFakeImage(1920, 1080) },
          { id: 'screen:anon:1', display_id: '', thumbnail: makeFakeImage(1920, 1080) },
        ]
      },
    },
    screen: {
      getAllDisplays: () => displays,
      getCursorScreenPoint: () => ({ x: 1500, y: 100 }),
      getDisplayNearestPoint: () => displays[1],
    },
    ipcMain: { on() {} },
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    hideDelayMs: 0,
    log: { warn: (msg) => warnings.push(msg) },
  })

  const capturePromise = controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(windows.length, 1, 'display 10 must not steal positional source with conflicting display_id 99')
  assert.equal(windows[0].opts.x, 1440)
  assert.ok(warnings.some(w => w.includes('positional source[1]')), 'heterogeneous positional fallback without display_id must log a warning')
  controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('overlay stays hidden on ready-to-show until preview-ready arrives after backdrop decode', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
    { id: 20, bounds: { x: 1280, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
  ]
  const env = makeFakeEnv({ displays, platform: 'darwin' })
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  const [winPrimary, winSecondary] = env.windows
  // ready-to-show already fired from FakeOverlayWindow.loadURL, but overlays remain hidden until preview-ready
  assert.equal(winPrimary.shown, false)
  assert.equal(winPrimary.focused, false)
  assert.equal(winSecondary.shownInactive, false)

  // preview-ready before ready (uninitialized) is ignored
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: winPrimary.webContents,
    senderFrame: winPrimary.webContents.mainFrame,
  })
  assert.equal(winPrimary.shown, false)

  // ready + preview-ready on primary shows & focuses primary; secondary stays hidden until its preview-ready
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: winPrimary.webContents,
    senderFrame: winPrimary.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: winPrimary.webContents,
    senderFrame: winPrimary.webContents.mainFrame,
  })
  assert.equal(winPrimary.shown, true)
  assert.equal(winPrimary.focused, true)
  assert.equal(winSecondary.shownInactive, false)

  // ready + preview-ready on secondary calls showInactive()
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: winSecondary.webContents,
    senderFrame: winSecondary.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: winSecondary.webContents,
    senderFrame: winSecondary.webContents.mainFrame,
  })
  assert.equal(winSecondary.shownInactive, true)

  env.controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('computeCropRect and overlay dimension badge use edge-based rounding under fractional scale factors', () => {
  // 1.5x scale (viewport 1000x800, image 1500x1200):
  // x=1 -> 1.5 (round=2), right=2 -> 3.0 (round=3) => width=1 (independent rounding gave Math.round(1.5)=2)
  const rect15 = computeCropRect(
    { x: 1, y: 1, width: 1, height: 1 },
    { width: 1000, height: 800 },
    { width: 1500, height: 1200 },
  )
  assert.deepEqual(rect15, { x: 2, y: 2, width: 1, height: 1 })

  // 1.25x scale (viewport 1600x900, image 2000x1125):
  // x=1 -> 1.25 (round=1), right=1+5=6 -> 7.5 (round=8) => width=7 (independent rounding gave Math.round(6.25)=6)
  // y=1 -> 1.25 (round=1), bottom=1+5=6 -> 7.5 (round=8) => height=7 (independent rounding gave Math.round(6.25)=6)
  const rect125 = computeCropRect(
    { x: 1, y: 1, width: 5, height: 5 },
    { width: 1600, height: 900 },
    { width: 2000, height: 1125 },
  )
  assert.deepEqual(rect125, { x: 1, y: 1, width: 7, height: 7 })

  const h = runOverlayScriptHarness({ width: 1600, height: 900, scaleFactor: 1.25 })
  h.triggerInit({
    dataUrl: 'data:image/jpeg;base64,abc',
    scaleFactor: 1.25,
    imageWidth: 2000,
    imageHeight: 1125,
  })
  h.dispatchStage('mousedown', { button: 0, clientX: 1, clientY: 1, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 6, clientY: 6 })
  assert.equal(h.elements.get('badge').textContent, `${rect125.width} \u00d7 ${rect125.height}`)
})

test('dispose() sets disposed flag and rejects late capture() calls during shutdown', async () => {
  let getSourcesCalls = 0
  const env = makeFakeEnv({
    platform: 'darwin',
    getSources: async () => {
      getSourcesCalls++
      return []
    },
  })
  env.controller.dispose()

  const lateResult = await env.controller.capture()
  assert.deepEqual(lateResult, { ok: false, canceled: true })
  assert.equal(env.mainWin.hides, 0, 'late capture after dispose must not hide main window')
  assert.equal(getSourcesCalls, 0, 'late capture after dispose must not call getSources')
  assert.equal(env.controller.isActive(), false)
})

test('cancelActive() and dispose() immediately abort pending hideDelay sleep and hanging getSources()', async () => {
  // 1. Abort during default hideDelayMs timer (without custom sleep)
  let getSourcesCalls = 0
  const mainWin1 = {
    isDestroyed: () => false,
    isVisible: () => true,
    isMinimized: () => false,
    isFullScreen: () => false,
    hides: 0,
    shows: 0,
    focuses: 0,
    hide() { this.hides++ },
    show() { this.shows++ },
    focus() { this.focuses++ },
  }
  const ctrl1 = createScreenCapture({
    BrowserWindow: class {},
    desktopCapturer: { getSources: async () => { getSourcesCalls++; return [] } },
    screen: { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 }] },
    ipcMain: { on() {} },
    getMainWindow: () => mainWin1,
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    hideDelayMs: 60_000,
    log: { warn() {} },
  })
  const p1 = ctrl1.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(mainWin1.hides, 1)
  ctrl1.cancelActive()
  assert.deepEqual(await p1, { ok: false, canceled: true })
  assert.equal(getSourcesCalls, 0, 'canceled during hideDelayMs must not proceed to getSources')
  assert.equal(mainWin1.shows, 1, 'cancelActive must restore hidden main window')

  // 2. Abort during hanging desktopCapturer.getSources() (non-Wayland) and tolerate late rejection
  let rejectHangingSources
  const env2 = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    getSources: () => new Promise((_resolve, reject) => { rejectHangingSources = reject }),
  })
  const p2 = env2.controller.capture()
  await new Promise(r => setImmediate(r))
  env2.controller.dispose()
  assert.deepEqual(await p2, { ok: false, canceled: true })
  assert.equal(env2.mainWin.shows, 0, 'dispose must not restore main window')
  rejectHangingSources(new Error('late portal failure'))
  await new Promise(r => setImmediate(r))

  // 3. Abort during hanging Wayland desktopCapturer.getSources()
  let resolveWaylandSources
  const env3 = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    getSources: () => new Promise((resolve) => { resolveWaylandSources = resolve }),
  })
  const p3 = env3.controller.capture()
  await new Promise(r => setImmediate(r))
  env3.controller.cancelActive()
  assert.deepEqual(await p3, { ok: false, canceled: true })
  assert.equal(env3.mainWin.shows, 1, 'cancelActive on Wayland must restore main window')
  resolveWaylandSources([])
  await new Promise(r => setImmediate(r))
})

test('Wayland empty display_id resizes stretched thumbnail when target display is inferred by aspect ratio', async () => {
  // Display 1: 16:9 3840x2160; Display 2: 16:10 2560x1600.
  // Portal returns empty display_id with a stretched 16:10 thumbnail (3840x2400) ->
  // inferredInfo matches Display 2 by unique aspect ratio (1.6) and must resize to 2560x1600.
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1920, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
  ]
  const stretchedThumb = makeFakeImage(3840, 2400)
  const resizeCalls = []
  const origResize = stretchedThumb.resize.bind(stretchedThumb)
  stretchedThumb.resize = (opts) => {
    resizeCalls.push(opts)
    return origResize(opts)
  }
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays,
    sources: [{ id: 'screen:portal:0', display_id: '', thumbnail: stretchedThumb }],
  })
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  assert.equal(resizeCalls.length, 1, 'inferred Wayland display with mismatched thumbnail size must be resized')
  assert.deepEqual(resizeCalls[0], { width: 2560, height: 1600, quality: 'best' })

  const win = env.windows[0]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  const initPayload = win.sent[0][1]
  assert.equal(initPayload.displayId, '2')
  assert.equal(initPayload.imageWidth, 2560)
  assert.equal(initPayload.imageHeight, 1600)

  env.controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('macOS deferred fullscreen restore listener expires after grace window so later manual exit is not bounced back', async () => {
  const env = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 15,
  })
  const res = await env.controller.capture()
  assert.deepEqual(res, { ok: false, error: 'fullscreen-exit-failed' })
  assert.deepEqual(env.mainWin.fullScreenCalls, [false])

  // Wait past the bounded grace window before emitting a later user-initiated leave-full-screen
  await new Promise(r => setTimeout(r, 45))
  env.mainWin.emit('leave-full-screen')
  assert.deepEqual(
    env.mainWin.fullScreenCalls,
    [false],
    'expired deferred fullscreen restore listener must not bounce window back into fullscreen',
  )
})

test('macOS permission-denied holds active capture lock while openExternal is pending on both probe and mid-capture paths', async () => {
  // 1. Initial TCC probe denial path
  let resolveOpen1
  let probeCalls1 = 0
  let openCalls1 = 0
  const ctrl1 = createScreenCapture({
    BrowserWindow: class {},
    desktopCapturer: { getSources: async () => { probeCalls1++; return [] } },
    screen: { getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }] },
    systemPreferences: { getMediaAccessStatus: () => 'denied' },
    ipcMain: { on() {} },
    openExternal: () => {
      openCalls1++
      return new Promise((resolve) => { resolveOpen1 = resolve })
    },
    platform: 'darwin',
    hideDelayMs: 0,
    log: { warn() {} },
  })
  const probeAttempt = await ctrl1.capture()
  assert.deepEqual(probeAttempt, { ok: false, error: 'permission-denied', status: 'denied', platform: 'darwin' })
  assert.equal(probeCalls1, 1)
  assert.equal(openCalls1, 0, 'first denied attempt probes TCC without immediately opening System Settings')

  const first1 = ctrl1.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(openCalls1, 1)
  assert.equal(ctrl1.isActive(), true, 'active lock must remain held while openExternal is pending')
  const second1 = await ctrl1.capture()
  assert.deepEqual(second1, { ok: false, busy: true })
  assert.equal(probeCalls1, 1, 'concurrent capture during openExternal must not trigger duplicate TCC probe')
  assert.equal(openCalls1, 1, 'concurrent capture during openExternal must not trigger duplicate openExternal')
  resolveOpen1()
  assert.deepEqual(await first1, { ok: false, error: 'permission-denied', status: 'denied', platform: 'darwin' })
  assert.equal(ctrl1.isActive(), false)

  // 2. Mid-capture revocation path (empty thumbnails -> restore mainWin before openExternal, lock still held)
  let resolveOpen2
  let statusCalls2 = 0
  let openCalls2 = 0
  const events2 = []
  const ctrl2 = createScreenCapture({
    BrowserWindow: class {},
    desktopCapturer: {
      getSources: async () => [{ id: 'screen:1:0', display_id: '1', thumbnail: { isEmpty: () => true, getSize: () => ({ width: 0, height: 0 }) } }],
    },
    screen: {
      getAllDisplays: () => [{ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }],
      getCursorScreenPoint: () => ({ x: 100, y: 100 }),
      getDisplayNearestPoint: () => ({ id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 }),
    },
    systemPreferences: { getMediaAccessStatus: () => (++statusCalls2 === 1 ? 'granted' : 'denied') },
    ipcMain: { on() {} },
    openExternal: (url) => {
      openCalls2++
      events2.push(`openExternal:${url}`)
      return new Promise((resolve) => { resolveOpen2 = resolve })
    },
    getMainWindow: () => ({
      isDestroyed: () => false,
      isVisible: () => true,
      isMinimized: () => false,
      isFullScreen: () => false,
      hide: () => { events2.push('hide') },
      show: () => { events2.push('show') },
      focus: () => { events2.push('focus') },
    }),
    platform: 'darwin',
    hideDelayMs: 0,
    log: { warn() {} },
  })
  const first2 = ctrl2.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(openCalls2, 1)
  assert.equal(ctrl2.isActive(), true, 'active lock must remain held while mid-capture openExternal is pending')
  assert.deepEqual(events2, ['hide', 'show', 'focus', `openExternal:${MACOS_SCREEN_RECORDING_URL}`])
  assert.deepEqual(await ctrl2.capture(), { ok: false, busy: true })
  resolveOpen2()
  assert.deepEqual(await first2, { ok: false, error: 'permission-denied', status: 'denied', platform: 'darwin' })
  assert.equal(ctrl2.isActive(), false)
  // No duplicate restore after openExternal settles
  assert.deepEqual(events2, ['hide', 'show', 'focus', `openExternal:${MACOS_SCREEN_RECORDING_URL}`])
})

test('Wayland empty display_id infers and resizes when multiple same-aspect displays share identical physical resolution', async () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1440, height: 900 }, scaleFactor: 2 },     // 2880x1800 (16:10, cursor here)
    { id: 2, bounds: { x: 1440, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },  // 1920x1080 (16:9)
    { id: 3, bounds: { x: 3360, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },  // 1920x1080 (16:9)
  ]
  const resizedCalls = []
  const rawImg = makeFakeImage(2880, 1620, Buffer.from('portal-16-9'))
  const origResize = rawImg.resize.bind(rawImg)
  rawImg.resize = (opts) => {
    resizedCalls.push(opts)
    return origResize(opts)
  }

  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays,
    cursorPoint: { x: 100, y: 100 }, // activeDisplayInfo is 16:10 (id 1)
    getSources: async () => [{ id: 'screen:wayland:0', display_id: '', thumbnail: rawImg }],
  })

  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.windows.length, 1)
  assert.equal(resizedCalls.length, 1, 'should normalize stretched 16:9 thumbnail to shared 1920x1080 physical size')
  assert.deepEqual(resizedCalls[0], { width: 1920, height: 1080, quality: 'best' })

  const win = env.windows[0]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  const initPayload = win.sent[0][1]
  assert.equal(initPayload.displayId, '2')
  assert.equal(initPayload.imageWidth, 1920)
  assert.equal(initPayload.imageHeight, 1080)

  env.controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('cancelActive({ restore: false, deferRestore: true }) defers mainWindow restoration until restorePending() on resume/unlock', async () => {
  // 1. Suspend/lock during capture on macOS fullscreen hides mainWin, then resume/unlock restores show + focus + fullscreen
  const env = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: true,
  })
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.windows.length, 1)
  assert.equal(env.mainWin.hides, 1)
  assert.equal(env.mainWin.visible, false)

  // Simulate suspend followed by lock-screen: first cancels and records pendingRestore, second preserves it
  env.controller.cancelActive({ restore: false, deferRestore: true })
  env.controller.cancelActive({ restore: false, deferRestore: true })
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
  assert.equal(env.controller.isActive(), false)
  assert.equal(env.windows[0].destroyed, true)
  assert.equal(env.mainWin.shows, 0, 'suspend/lock-screen cancel must not re-show main window immediately')
  assert.equal(env.mainWin.focuses, 0, 'suspend/lock-screen cancel must not focus main window immediately')
  assert.deepEqual(env.mainWin.fullScreenCalls, [false], 'suspend/lock-screen cancel must not re-enter fullscreen immediately')

  // Simulate resume + unlock calling restorePending()
  assert.equal(env.controller.restorePending(), true)
  assert.equal(env.mainWin.visible, true)
  assert.equal(env.mainWin.shows, 1)
  assert.equal(env.mainWin.focuses, 1)
  assert.deepEqual(env.mainWin.fullScreenCalls, [false, true], 'restorePending must restore native fullscreen')
  assert.equal(env.controller.restorePending(), false, 'subsequent restorePending call must be a no-op')

  // 2. clearPendingRestore(mainWin) prevents stale restore when window was already shown or hidden to tray
  const env2 = makeFakeEnv({ platform: 'linux' })
  const p2 = env2.controller.capture()
  await new Promise(r => setImmediate(r))
  env2.controller.cancelActive({ restore: false, deferRestore: true })
  assert.deepEqual(await p2, { ok: false, canceled: true })
  env2.controller.clearPendingRestore(env2.mainWin)
  assert.equal(env2.controller.restorePending(), false)
  assert.equal(env2.mainWin.shows, 0)

  // 3. dispose() clears pendingRestore so quitting while suspended never restores mainWin
  const env3 = makeFakeEnv({ platform: 'linux' })
  const p3 = env3.controller.capture()
  await new Promise(r => setImmediate(r))
  env3.controller.cancelActive({ restore: false, deferRestore: true })
  assert.deepEqual(await p3, { ok: false, canceled: true })
  env3.controller.dispose()
  assert.equal(env3.controller.restorePending(), false)
  assert.equal(env3.mainWin.shows, 0)
})

test('macOS lock-screen mid-fullscreen-exit followed by rapid unlock arms bounded deferred fullscreen restore', async () => {
  // 1. Rapid unlock while mainWin.isFullScreen() is still true -> arms once('leave-full-screen') and restores fullscreen
  const env = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 5000,
  })
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.deepEqual(env.mainWin.fullScreenCalls, [false])
  assert.equal(env.mainWin.hides, 0)

  // Simulate macOS still animating out of fullscreen when lock-screen fires and unlock happens rapidly
  env.mainWin.fullScreen = true
  env.controller.cancelActive({ restore: false, deferRestore: true })
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
  assert.equal(env.controller.restorePending(), true, 'restorePending must arm deferred fullscreen restore when still fullscreen')
  assert.deepEqual(env.mainWin.fullScreenCalls, [false], 'must not call setFullScreen(true) before leave-full-screen arrives')

  // Delayed leave-full-screen completes shortly after unlock -> restores fullscreen
  env.mainWin.fullScreen = false
  env.mainWin.emit('leave-full-screen')
  assert.deepEqual(env.mainWin.fullScreenCalls, [false, true], 'delayed leave-full-screen after rapid unlock must restore fullscreen')
  assert.equal(env.mainWin.fullScreen, true)

  // 2. Grace window expires -> later manual fullscreen exit is not bounced back
  const graceEnv = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 15,
  })
  const gracePromise = graceEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  graceEnv.mainWin.fullScreen = true
  graceEnv.controller.cancelActive({ restore: false, deferRestore: true })
  assert.deepEqual(await gracePromise, { ok: false, canceled: true })
  assert.equal(graceEnv.controller.restorePending(), true)
  await new Promise(r => setTimeout(r, 45))
  graceEnv.mainWin.fullScreen = false
  graceEnv.mainWin.emit('leave-full-screen')
  assert.deepEqual(graceEnv.mainWin.fullScreenCalls, [false], 'expired deferred fullscreen restore must not bounce window back')
})

test('shouldRestoreWindow guard prevents finish({ restore: true }), delayed leave-full-screen, and restorePending from showing tray-hidden window', async () => {
  // 1. User closes/hides mainWin to tray while capture is active -> finish({ restore: true }) must not re-show/focus/re-fullscreen
  let trayHidden = false
  const env1 = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: true,
    shouldRestoreWindow: () => !trayHidden,
  })
  const p1 = env1.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env1.mainWin.hides, 1)
  trayHidden = true
  env1.controller.cancelActive({ restore: true })
  assert.deepEqual(await p1, { ok: false, canceled: true })
  assert.equal(env1.mainWin.shows, 0, 'must not show tray-hidden mainWin on finish({ restore: true })')
  assert.equal(env1.mainWin.focuses, 0, 'must not focus tray-hidden mainWin on finish({ restore: true })')
  assert.deepEqual(env1.mainWin.fullScreenCalls, [false], 'must not re-fullscreen tray-hidden mainWin')

  // 2. User hides mainWin to tray after fullscreen-exit timeout before delayed leave-full-screen fires
  let trayHidden2 = false
  const env2 = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: false,
    fullScreenExitTimeoutMs: 15,
    shouldRestoreWindow: () => !trayHidden2,
  })
  const res2 = await env2.controller.capture()
  assert.deepEqual(res2, { ok: false, error: 'fullscreen-exit-failed' })
  trayHidden2 = true
  env2.mainWin.emit('leave-full-screen')
  assert.deepEqual(env2.mainWin.fullScreenCalls, [false], 'delayed leave-full-screen must not re-fullscreen tray-hidden window')

  // 3. restorePending() also respects shouldRestoreWindow
  let trayHidden3 = false
  const env3 = makeFakeEnv({
    platform: 'linux',
    shouldRestoreWindow: () => !trayHidden3,
  })
  const p3 = env3.controller.capture()
  await new Promise(r => setImmediate(r))
  env3.controller.cancelActive({ restore: false, deferRestore: true })
  assert.deepEqual(await p3, { ok: false, canceled: true })
  trayHidden3 = true
  assert.equal(env3.controller.restorePending(), false)
  assert.equal(env3.mainWin.shows, 0)
})

test('senderEntryOf skips destroyed overlay windows without accessing webContents', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
    { id: 20, bounds: { x: 1280, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
  ]
  const env = makeFakeEnv({ displays, platform: 'darwin' })
  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  const [win1, win2] = env.windows
  // Simulate Electron throwing "Object has been destroyed" if webContents is accessed on a destroyed BrowserWindow
  win1.destroyed = true
  Object.defineProperty(win1, 'webContents', {
    get() { throw new Error('Object has been destroyed') },
    configurable: true,
  })

  // IPC from the surviving overlay must not throw while iterating past win1
  assert.doesNotThrow(() => {
    env.ipcListeners.get('ds-bot:screen-capture:ready')({
      sender: win2.webContents,
      senderFrame: win2.webContents.mainFrame,
    })
    env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
      sender: win2.webContents,
      senderFrame: win2.webContents.mainFrame,
    })
    env.ipcListeners.get('ds-bot:screen-capture:cancel')({
      sender: win2.webContents,
      senderFrame: win2.webContents.mainFrame,
    })
  })
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('dispose() detaches all six ipcMain.on overlay listeners idempotently (removeListener and off fallback)', () => {
  // 1. Standard ipcMain with removeListener
  const env = makeFakeEnv({ platform: 'darwin' })
  assert.equal(env.ipcListeners.size, 6, 'controller must register all six overlay IPC listeners')
  env.controller.dispose()
  assert.equal(env.ipcListeners.size, 0, 'dispose() must detach all six overlay IPC listeners')
  // Calling dispose() again must be a safe no-op
  assert.doesNotThrow(() => env.controller.dispose())

  // 2. ipcMain implementing only off() (no removeListener)
  const offRemoved = []
  const offMap = new Map()
  const controller = createScreenCapture({
    BrowserWindow: class {},
    desktopCapturer: { getSources: async () => [] },
    screen: { getAllDisplays: () => [], getPrimaryDisplay: () => null },
    ipcMain: {
      on: (ch, fn) => { offMap.set(ch, fn) },
      off: (ch, fn) => {
        offRemoved.push(ch)
        if (offMap.get(ch) === fn) offMap.delete(ch)
      },
    },
    getMainWindow: () => null,
    platform: 'linux',
    log: { warn: () => {} },
  })
  assert.equal(offMap.size, 6)
  controller.dispose()
  assert.equal(offMap.size, 0)
  assert.equal(offRemoved.length, 6)
  controller.dispose()
  assert.equal(offRemoved.length, 6, 'second dispose() must not re-invoke off()')
})

test('before-quit cancelActive({ restore: false }) tears down overlays without permanently disposing if quit is canceled', async () => {
  let quitting = false
  const env = makeFakeEnv({
    platform: 'darwin',
    isQuitting: () => quitting,
  })
  const firstPromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.windows.length, 1)
  assert.equal(env.mainWin.hides, 1)

  // Simulate before-quit while shell.isQuitting() is true: cancelActive({ restore: false }) + clearPendingRestore()
  quitting = true
  env.controller.clearPendingRestore()
  env.controller.cancelActive({ restore: false })
  assert.deepEqual(await firstPromise, { ok: false, canceled: true })
  assert.equal(env.windows[0].destroyed, true)
  assert.equal(env.mainWin.shows, 0, 'before-quit cancel must not re-show main window')

  // While quitting is still true, capture() refuses to start
  assert.deepEqual(await env.controller.capture(), { ok: false, canceled: true })

  // If quit is later prevented and shell.cancelQuit() resets quitting=false, capture() still works
  quitting = false
  env.mainWin.visible = true
  const secondPromise = env.controller.capture()
  await new Promise(r => setImmediate(r))
  assert.equal(env.controller.isActive(), true, 'capture must remain usable after a canceled before-quit')
  assert.equal(env.windows.length, 2)
  env.controller.cancelActive()
  assert.deepEqual(await secondPromise, { ok: false, canceled: true })
})

test('isWaylandSession respects explicit XDG_SESSION_TYPE=x11 even when WAYLAND_DISPLAY is inherited', () => {
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'x11', WAYLAND_DISPLAY: 'wayland-0' }), false)
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'X11', WAYLAND_DISPLAY: 'wayland-1' }), false)
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: 'wayland', WAYLAND_DISPLAY: '' }), true)
  assert.equal(isWaylandSession('linux', { XDG_SESSION_TYPE: '', WAYLAND_DISPLAY: 'wayland-0' }), true)
  assert.equal(isWaylandSession('linux', { WAYLAND_DISPLAY: 'wayland-0' }), true)
  assert.equal(isWaylandSession('linux', {}), false)
})

test('macOS permission revoked mid-capture resets requestedFullScreenExit so suspend during openExternal does not arm deferred fullscreen restore', async () => {
  let mediaStatus = 'granted'
  let resolveOpenExternal
  const env = makeFakeEnv({
    platform: 'darwin',
    mainFullScreen: true,
    autoLeaveFullScreen: true,
    getMediaAccessStatus: () => mediaStatus,
    getSources: async () => {
      // Simulate macOS revoking Screen Recording permission mid-capture
      mediaStatus = 'denied'
      return []
    },
    openExternal: () => new Promise((resolve) => { resolveOpenExternal = resolve }),
  })

  const capturePromise = env.controller.capture()
  // Wait for fullscreen exit -> hide -> getSources -> restoreMainWindow -> openExternal pending
  for (let i = 0; i < 6; i += 1) await new Promise(r => setImmediate(r))

  assert.equal(typeof resolveOpenExternal, 'function', 'openExternal should be in flight')
  assert.equal(env.mainWin.fullScreen, true, 'main window must already be restored to fullscreen before openExternal')
  assert.deepEqual(env.mainWin.fullScreenCalls, [false, true])

  // Simulate suspend/lock-screen while openExternal is still awaiting
  env.controller.cancelActive({ restore: false, deferRestore: true })
  const res = await capturePromise
  assert.deepEqual(res, { ok: false, canceled: true })

  // Unlocking afterwards must NOT arm a deferred fullscreen restore listener
  env.controller.restorePending()
  // If user manually exits fullscreen immediately after unlock, it must NOT be pulled back into fullscreen
  env.mainWin.setFullScreen(false)
  env.mainWin.emit('leave-full-screen')
  assert.equal(env.mainWin.fullScreen, false, 'manual fullscreen exit after unlock must not be overridden')
  assert.deepEqual(env.mainWin.fullScreenCalls, [false, true, false])

  resolveOpenExternal()
})

test('initTimer watchdog stays active until ready-to-show and preview-ready complete (and re-arms on reload)', async () => {
  // 1. ready arrives and ready-to-show fires, but preview-ready never arrives -> times out and restores mainWin
  const noPreviewEnv = makeFakeEnv({ initTimeoutMs: 30 })
  const noPreviewPromise = noPreviewEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  const noPreviewWin = noPreviewEnv.windows[0]
  noPreviewEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: noPreviewWin.webContents,
    senderFrame: noPreviewWin.webContents.mainFrame,
  })
  const noPreviewRes = await noPreviewPromise
  assert.deepEqual(noPreviewRes, { ok: false, error: 'overlay-init-timeout' })
  assert.equal(noPreviewEnv.controller.isActive(), false)
  assert.equal(noPreviewWin.destroyed, true)
  assert.equal(noPreviewEnv.mainWin.shows, 1)

  // 2. ready and preview-ready arrive, but ready-to-show never fires -> times out and restores mainWin
  const noShowEnv = makeFakeEnv({ initTimeoutMs: 30, autoReadyToShow: false })
  const noShowPromise = noShowEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  const noShowWin = noShowEnv.windows[0]
  noShowEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: noShowWin.webContents,
    senderFrame: noShowWin.webContents.mainFrame,
  })
  noShowEnv.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: noShowWin.webContents,
    senderFrame: noShowWin.webContents.mainFrame,
  })
  assert.equal(noShowWin.shown, false)
  const noShowRes = await noShowPromise
  assert.deepEqual(noShowRes, { ok: false, error: 'overlay-init-timeout' })
  assert.equal(noShowEnv.controller.isActive(), false)
  assert.equal(noShowWin.destroyed, true)
  assert.equal(noShowEnv.mainWin.shows, 1)

  // 3. Reloading an already-shown overlay re-arms the watchdog and clears it once ready + preview-ready finish
  const reloadEnv = makeFakeEnv({ initTimeoutMs: 80 })
  const reloadPromise = reloadEnv.controller.capture()
  await new Promise(r => setImmediate(r))
  const reloadWin = reloadEnv.windows[0]
  const sendReady = () => reloadEnv.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: reloadWin.webContents,
    senderFrame: reloadWin.webContents.mainFrame,
  })
  const sendPreviewReady = () => reloadEnv.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: reloadWin.webContents,
    senderFrame: reloadWin.webContents.mainFrame,
  })
  sendReady()
  sendPreviewReady()
  assert.equal(reloadWin.shown, true)
  for (const fn of reloadWin.wcListeners.get('did-start-loading') ?? []) fn()
  sendReady()
  sendPreviewReady()
  await new Promise(r => setTimeout(r, 120))
  assert.equal(reloadEnv.controller.isActive(), true, 'reloaded overlay must clear watchdog after ready + preview-ready')
  reloadEnv.controller.cancelActive()
  assert.deepEqual(await reloadPromise, { ok: false, canceled: true })
})

test('heterogeneous Linux X11 multi-monitor layout breaks out of resolutionGroups immediately on single empty-id source', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 20, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
    { id: 30, bounds: { x: 4480, y: 0, width: 3840, height: 2160 }, scaleFactor: 1 },
  ]
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    displays,
    getSources: async (opts) => [
      { id: 'screen:0:0', display_id: '', thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height) },
    ],
  })

  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  // Must invoke getSources only twice: once for the first resolution group, then immediately once for the union bounds
  assert.deepEqual(env.getSourceOptionsHistory().map(o => o.thumbnailSize), [
    { width: 1920, height: 1080 },
    { width: 8320, height: 2160 },
  ], 'must skip remaining resolutionGroups once single empty-id virtual-desktop source is detected')
  assert.equal(env.windows.length, 3)

  env.controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('Wayland ambiguousCapCollision logs diagnostic warning and preserves proportional cropping without downscaling', async () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 2, bounds: { x: 1920, y: 0, width: 3840, height: 2160 }, scaleFactor: 1 },
  ]
  const portalImg = makeFakeImage(3840, 2160)
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'wayland' },
    displays,
    cursorPoint: { x: 100, y: 100 },
    getSources: async () => [{ id: 'screen:0:0', display_id: '', thumbnail: portalImg }],
  })

  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  assert.equal(portalImg.resizes.length, 0, 'ambiguous cap collision must not resize portal thumbnail')
  assert.ok(
    env.warnings.some(msg => /Wayland portal omitted display_id/.test(msg)),
    'ambiguous cap collision must log a diagnostic warning',
  )

  const win = env.windows[0]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
    { x: 0, y: 0, width: 960, height: 540, viewportWidth: 1920, viewportHeight: 1080 },
  )
  const res = await capturePromise
  assert.equal(res.ok, true)
  assert.equal(res.width, 1920, 'proportional crop maps half-viewport to half of 3840px portal image')
  assert.equal(res.height, 1080, 'proportional crop maps half-viewport to half of 2160px portal image')
})

test('heterogeneous X11 combined-source fallback retries from groupList[0] when union capture does not return a single croppable source', async () => {
  const displays = [
    { id: 10, bounds: { x: 0, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
    { id: 20, bounds: { x: 1920, y: 0, width: 2560, height: 1440 }, scaleFactor: 1 },
  ]
  let callCount = 0
  const env = makeFakeEnv({
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    displays,
    getSources: async (opts) => {
      callCount += 1
      if (callCount === 1) {
        // Initial groupList[0] probe returns a single empty-id source, triggering early break
        return [{ id: 'screen:0:0', display_id: '', thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height) }]
      }
      // Union probe (call 2) and subsequent fallback group queries (calls 3 & 4) return per-display sources
      return [
        { id: 'screen:10:0', display_id: '10', thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height) },
        { id: 'screen:20:0', display_id: '20', thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height) },
      ]
    },
  })

  const capturePromise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  assert.deepEqual(env.getSourceOptionsHistory().map(o => o.thumbnailSize), [
    { width: 1920, height: 1080 }, // initial groupList[0] -> early break
    { width: 4480, height: 1440 }, // union probe -> returns 2 sources (not single combinedSource)
    { width: 1920, height: 1080 }, // fallback retries groupList[0] instead of skipping it
    { width: 2560, height: 1440 }, // fallback continues to groupList[1]
  ])
  assert.equal(env.windows.length, 2, 'both displays including groupList[0] must receive overlays')
  assert.deepEqual(env.windows.map(w => w.bounds), [
    { x: 0, y: 0, width: 1920, height: 1080 },
    { x: 1920, y: 0, width: 2560, height: 1440 },
  ])

  env.controller.cancelActive()
  assert.deepEqual(await capturePromise, { ok: false, canceled: true })
})

test('confirm IPC and computeCropRect reject non-finite viewport dimensions by falling back to bounds/image size', async () => {
  // 1. computeCropRect falls back to imageSize when viewport dimensions are non-finite or non-positive
  assert.deepEqual(
    computeCropRect(
      { x: 100, y: 200, width: 400, height: 300 },
      { width: Infinity, height: -Infinity },
      { width: 2560, height: 1600 },
    ),
    { x: 100, y: 200, width: 400, height: 300 },
  )

  // 2. confirm IPC with viewportWidth: Infinity falls back to entry.bounds.width instead of producing a 1px edge crop
  const displays = [{ id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 }]
  const env = makeFakeEnv({ displays, platform: 'darwin' })
  const promise = env.controller.capture()
  await new Promise(r => setImmediate(r))

  const win = env.windows[0]
  env.ipcListeners.get('ds-bot:screen-capture:ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:preview-ready')({
    sender: win.webContents,
    senderFrame: win.webContents.mainFrame,
  })
  env.ipcListeners.get('ds-bot:screen-capture:confirm')(
    { sender: win.webContents, senderFrame: win.webContents.mainFrame },
    { x: 10, y: 20, width: 100, height: 150, viewportWidth: Infinity, viewportHeight: 800 },
  )

  const res = await promise
  assert.equal(res.ok, true)
  assert.equal(res.width, 200, 'Infinity viewportWidth must fall back to entry.bounds.width (2x scale)')
  assert.equal(res.height, 300)
  const thumb = env.capturedThumbnailsByDisplay.get('1').at(-1)
  assert.deepEqual(thumb.crops, [{ x: 20, y: 40, width: 200, height: 300 }])
})

test('overlay backdrop.onload starts decode() only once per init payload on cached data URLs', async () => {
  const h = runOverlayScriptHarness({
    width: 1280,
    height: 800,
    scaleFactor: 2,
    autoLoadBackdrop: false,
  })
  const backdrop = h.elements.get('backdrop')
  let decodeCalls = 0
  let resolveDecode
  backdrop.decode = () => {
    decodeCalls += 1
    return new Promise((resolve) => { resolveDecode = resolve })
  }

  // Override src setter to simulate Chromium marking cached data URL complete immediately,
  // followed by a queued async load event firing before the first decode() settles.
  let currentSrc = ''
  Object.defineProperty(backdrop, 'src', {
    get: () => currentSrc,
    set: (val) => {
      currentSrc = val
      backdrop.complete = Boolean(val)
      backdrop.naturalWidth = val ? 1280 : 0
      backdrop.naturalHeight = val ? 800 : 0
    },
    configurable: true,
  })

  // First init: synchronous complete && naturalWidth > 0 path invokes onload() -> decode() once
  h.triggerInit({ dataUrl: 'data:image/jpeg;base64,first', scaleFactor: 2 })
  assert.equal(decodeCalls, 1, 'synchronous cached-image check must start decode() once')
  assert.equal(h.getPreviewReadyCalls(), 0, 'previewReady must wait for decode() to resolve')

  // Queued async load event arrives before first decode() settles -> must NOT invoke decode() again
  backdrop.onload()
  assert.equal(decodeCalls, 1, 'duplicate onload before decode settles must not call decode() twice')

  resolveDecode()
  await new Promise(r => setImmediate(r))
  assert.equal(h.getPreviewReadyCalls(), 1, 'previewReady must fire once decode() resolves')

  // Second init with a new dataUrl resets loadStarted and invokes decode() once for the new payload
  h.triggerInit({ dataUrl: 'data:image/jpeg;base64,second', scaleFactor: 2 })
  assert.equal(decodeCalls, 2, 'new init payload must reset loadStarted and decode once')
  backdrop.onload()
  assert.equal(decodeCalls, 2, 'duplicate onload on second init must also be ignored')
  resolveDecode()
  await new Promise(r => setImmediate(r))
  assert.equal(h.getPreviewReadyCalls(), 2)
})

test('multi-display overlay creation loop stops and cleans up without leaking orphans on mid-loop settlement', async () => {
  const displays = [
    { id: 1, bounds: { x: 0, y: 0, width: 1280, height: 800 }, scaleFactor: 2 },
    { id: 2, bounds: { x: 1280, y: 0, width: 1920, height: 1080 }, scaleFactor: 1 },
  ]
  const createdWindows = []
  let controllerRef = null

  // 1. Synchronous settlement during iteration 0's loadURL stops iteration 1 from creating an orphan window
  class SyncSettleOnLoadWindow {
    constructor(options) {
      this.options = options
      this.destroyed = false
      this.listeners = new Map()
      this.wcListeners = new Map()
      this.webContents = {
        mainFrame: { id: `frame-${createdWindows.length}` },
        setWindowOpenHandler: () => {},
        on: (ev, fn) => { (this.wcListeners.get(ev) ?? this.wcListeners.set(ev, []).get(ev)).push(fn) },
      }
      createdWindows.push(this)
    }
    isDestroyed() { return this.destroyed }
    setBounds() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    on(ev, fn) { (this.listeners.get(ev) ?? this.listeners.set(ev, []).get(ev)).push(fn) }
    once() {}
    destroy() { this.destroyed = true }
    loadURL() {
      // Simulate synchronous session settlement (e.g. closed / cancelActive) during iteration 0
      controllerRef.cancelActive()
      return Promise.resolve()
    }
  }

  controllerRef = createScreenCapture({
    BrowserWindow: SyncSettleOnLoadWindow,
    desktopCapturer: {
      getSources: async (opts) => displays.map(d => ({
        id: `screen:${d.id}:0`,
        display_id: String(d.id),
        thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height),
      })),
    },
    screen: {
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0],
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayNearestPoint: () => displays[0],
    },
    ipcMain: { on: () => {}, removeListener: () => {} },
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    preload: '/app/src/screen-capture-preload.cjs',
    hideDelayMs: 0,
    log: { warn: () => {} },
  })

  const res1 = await controllerRef.capture()
  assert.deepEqual(res1, { ok: false, canceled: true })
  assert.equal(createdWindows.length, 1, 'must not construct second overlay BrowserWindow after session settled in iteration 0')
  assert.equal(createdWindows[0].destroyed, true, 'first overlay window must be destroyed on settlement')

  // 2. Synchronous settlement inside new BrowserWindow(...) destroys that window immediately without leaking
  const createdWindows2 = []
  let controllerRef2 = null
  class SyncSettleInCtorWindow {
    constructor(options) {
      this.options = options
      this.destroyed = false
      this.loadUrlCalls = 0
      this.webContents = { mainFrame: { id: 'f0' }, setWindowOpenHandler: () => {}, on: () => {} }
      createdWindows2.push(this)
      controllerRef2.cancelActive()
    }
    isDestroyed() { return this.destroyed }
    setBounds() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    on() {}
    once() {}
    destroy() { this.destroyed = true }
    loadURL() { this.loadUrlCalls += 1; return Promise.resolve() }
  }

  controllerRef2 = createScreenCapture({
    BrowserWindow: SyncSettleInCtorWindow,
    desktopCapturer: {
      getSources: async (opts) => displays.map(d => ({
        id: `screen:${d.id}:0`,
        display_id: String(d.id),
        thumbnail: makeFakeImage(opts.thumbnailSize.width, opts.thumbnailSize.height),
      })),
    },
    screen: {
      getAllDisplays: () => displays,
      getPrimaryDisplay: () => displays[0],
      getCursorScreenPoint: () => ({ x: 10, y: 10 }),
      getDisplayNearestPoint: () => displays[0],
    },
    ipcMain: { on: () => {}, removeListener: () => {} },
    platform: 'linux',
    env: { XDG_SESSION_TYPE: 'x11' },
    preload: '/app/src/screen-capture-preload.cjs',
    hideDelayMs: 0,
    log: { warn: () => {} },
  })

  const res2 = await controllerRef2.capture()
  assert.deepEqual(res2, { ok: false, canceled: true })
  assert.equal(createdWindows2.length, 1, 'must stop loop after settlement inside constructor')
  assert.equal(createdWindows2[0].destroyed, true, 'window created during settling constructor must be destroyed immediately')
  assert.equal(createdWindows2[0].loadUrlCalls, 0, 'must not call loadURL on already-destroyed window')
})

test('overlay Enter keydown ignores focused actionBar buttons so Cancel button does not trigger confirmCapture', () => {
  const h = runOverlayScriptHarness({ width: 1280, height: 800, scaleFactor: 2 })
  h.triggerInit({ dataUrl: 'data:image/jpeg;base64,abc', scaleFactor: 2 })

  // Create a >= 4x4 selection so #actionBar becomes visible
  h.dispatchStage('mousedown', { button: 0, clientX: 100, clientY: 100, target: h.elements.get('stage') })
  h.dispatchWindow('mousemove', { clientX: 300, clientY: 250 })
  h.dispatchWindow('mouseup')
  assert.equal(h.elements.get('actionBar').classList.contains('visible'), true)

  // 1. Pressing Enter while #btnCancel has focus must NOT preventDefault or invoke confirmCapture
  let cancelEnterPrevented = false
  h.dispatchWindow('keydown', {
    key: 'Enter',
    target: h.elements.get('btnCancel'),
    preventDefault: () => { cancelEnterPrevented = true },
  })
  assert.equal(cancelEnterPrevented, false, 'Enter on focused #btnCancel must not be prevented so native button click can cancel')
  assert.equal(h.confirmed.length, 0, 'Enter on focused #btnCancel must not trigger confirmCapture')

  // 2. Pressing Enter while #btnConfirm has focus also defers to native button click (no duplicate confirm from window keydown)
  let confirmEnterPrevented = false
  h.dispatchWindow('keydown', {
    key: 'Enter',
    target: h.elements.get('btnConfirm'),
    preventDefault: () => { confirmEnterPrevented = true },
  })
  assert.equal(confirmEnterPrevented, false, 'Enter on focused #btnConfirm must defer to native button activation')
  assert.equal(h.confirmed.length, 0)

  // 3. Pressing Enter on a generic <button> outside #actionBar is also ignored by window keydown
  let genericButtonPrevented = false
  h.dispatchWindow('keydown', {
    key: 'Enter',
    target: { closest: (sel) => (sel === 'button' ? {} : null) },
    preventDefault: () => { genericButtonPrevented = true },
  })
  assert.equal(genericButtonPrevented, false)
  assert.equal(h.confirmed.length, 0)

  // 4. Pressing Enter outside buttons/actionBar still confirms the selection
  let stageEnterPrevented = false
  h.dispatchWindow('keydown', {
    key: 'Enter',
    target: h.elements.get('stage'),
    preventDefault: () => { stageEnterPrevented = true },
  })
  assert.equal(stageEnterPrevented, true)
  assert.equal(h.confirmed.length, 1, 'Enter on stage must still confirm selection')
})
