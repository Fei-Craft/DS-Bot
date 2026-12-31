// Shell, notifications, computer indicator/cursor, tray, theme, shortcuts, and data-location IPC channels.
import { isAbsolute, join } from 'node:path'
import { createComputerIndicator, indicatorHtml } from './computer-indicator.mjs'
import { createComputerCursor } from './computer-cursor.mjs'
import {
  getMicrophoneAccessStatus,
  openMicrophoneSettings,
  requestMicrophoneAccess,
} from './microphone-permission.mjs'
import { badgeCount, createNotifications } from './notifications.mjs'
import { writeStartFrame } from './start-frame.mjs'
import { cssColor, nativeThemeSource } from './window-frame.mjs'

export function registerShellIpc({ electron, config, window, appShell, storage }) {
  const {
    app,
    BrowserWindow,
    ipcMain,
    nativeTheme,
    Notification,
    powerMonitor,
    screen,
    shell: electronShell,
    systemPreferences,
  } = electron
  const { IPC, here, frameFile, fixed, preferredSystemLanguage } = config
  const {
    state: windowState,
    fromWindow,
    assertWindow,
    sendToMainFrame,
    deliverToMain,
    toFront,
    getStartWindow,
    flushPendingMainAction,
    clearPendingMainAction,
  } = window
  const {
    shell,
    cards,
    pendingCloseActions,
    pendingReloadActions,
    settleMenuAction,
    setActiveShortcuts,
    getBotViews,
    getLogs,
  } = appShell
  const { moveData, getPlaces, setPlaces, saveLocations } = storage

  // Construct collaborators before registering any ipcMain/app/powerMonitor handlers so an
  // initialization error cannot leave partial handlers registered across registerIpcOnce retries.
  // The renderer knows which conversation is visible; focusing the window alone
  // does not mean a reply in another conversation has been seen.
  const notifications = createNotifications({ Notification, systemPreferences, platform: process.platform, log: getLogs() })
  const computerCursor = createComputerCursor({ BrowserWindow, screen, platform: process.platform, log: getLogs() })
  const computerIndicator = createComputerIndicator({
    BrowserWindow,
    screen,
    html: indicatorHtml,
    ipcMain,
    preload: join(here, 'computer-indicator-preload.cjs'),
    onAction: (kind, botId) => { sendToMainFrame(windowState.window?.webContents, IPC.computerAction, { kind, botId }) },
    log: getLogs(),
  })

  ipcMain.on(IPC.computer, (event, entries) => {
    if (!fromWindow(event)) return
    const list = Array.isArray(entries?.rows) ? entries.rows.filter(entry => entry && typeof entry.label === 'string').slice(0, 12) : []
    const labels = entries?.labels ?? {}
    computerIndicator.update({ rows: list, labels })
    shell.setComputer(list)
  })

  ipcMain.handle(IPC.idleSeconds, (event) => (fromWindow(event) ? powerMonitor.getSystemIdleTime() : 0))

  ipcMain.handle(IPC.notifyStatus, (event) => (fromWindow(event) ? notifications.status() : 'unsupported'))
  ipcMain.handle(IPC.notify, (event, notice) => {
    if (!fromWindow(event)) return false
    const sessionId = typeof notice?.sessionId === 'string' ? notice.sessionId : undefined
    return notifications.show({ title: String(notice?.title ?? ''), body: String(notice?.body ?? '') }, {
      open: () => {
        toFront(windowState.window)
        if (sessionId) deliverToMain(IPC.openSession, sessionId)
      },
    })
  })

  ipcMain.on(IPC.badge, (event, count) => {
    if (!fromWindow(event)) return
    const value = badgeCount(count)
    shell.setBadge(value)
    try { app.setBadgeCount(process.platform === 'darwin' || process.platform === 'linux' ? value : 0) } catch { /* no dock here */ }
  })

  ipcMain.on(IPC.trayBots, (event, payload) => {
    if (!fromWindow(event)) return
    shell.setBots(payload)
  })

  app.on('browser-window-focus', () => notifications.clear())

  ipcMain.on(IPC.computerCursor, (event, entry) => {
    if (!fromWindow(event)) return
    void computerCursor.update(entry)
  })

  let systemSuspended = false
  let systemLocked = false
  const syncSystemPaused = () => {
    getBotViews()?.setSystemPaused(systemSuspended || systemLocked)
  }
  const onSuspend = () => { systemSuspended = true; computerCursor.pause(); syncSystemPaused() }
  const onResume = () => { systemSuspended = false; syncSystemPaused() }
  const onLockScreen = () => { systemLocked = true; computerCursor.pause(); syncSystemPaused() }
  const onUnlockScreen = () => { systemLocked = false; syncSystemPaused() }
  powerMonitor.on('suspend', onSuspend)
  powerMonitor.on('lock-screen', onLockScreen)
  powerMonitor.on('resume', onResume)
  powerMonitor.on('unlock-screen', onUnlockScreen)
  app.once('will-quit', () => {
    clearPendingMainAction()
    powerMonitor.off?.('suspend', onSuspend)
    powerMonitor.off?.('lock-screen', onLockScreen)
    powerMonitor.off?.('resume', onResume)
    powerMonitor.off?.('unlock-screen', onUnlockScreen)
    computerIndicator.dispose()
    computerCursor.dispose()
  })

  ipcMain.handle(IPC.systemLanguage, (event) => {
    if (!fromWindow(event)) return ''
    return preferredSystemLanguage()
  })

  ipcMain.on(IPC.ready, (event, report) => {
    if (!fromWindow(event)) return
    windowState.markReady(report)
    const mainWindow = windowState.window
    if (mainWindow && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()) {
      getBotViews()?.setWindowHidden(false)
    }
    flushPendingMainAction()
  })

  // It has drawn the whale the start window hands over: the windows cross-fade.
  ipcMain.on(IPC.handoffReady, (event) => { if (fromWindow(event)) getStartWindow().teamReady() })
  ipcMain.on(IPC.cardShown, (event, id) => { if (fromWindow(event)) cards.get(id)?.shown() })
  ipcMain.on(IPC.cardAnswer, (event, id, index) => { if (fromWindow(event)) cards.get(id)?.settle(Number.isInteger(index) ? index : -1) })

  // The start window takes the app's theme and the Bot animation tier at the next start, before
  // the team view has loaded; Mica and the caption buttons follow the theme at once.
  ipcMain.on(IPC.nativeTheme, (event, source) => {
    const value = nativeThemeSource(source)
    if (!fromWindow(event) || value === undefined) return
    nativeTheme.themeSource = value
    writeStartFrame(frameFile, { themeSource: value })
  })
  ipcMain.on(IPC.motion, (event, tier) => { if (fromWindow(event)) writeStartFrame(frameFile, { motion: tier }) })
  ipcMain.on(IPC.effects, (event, tier) => { if (fromWindow(event)) writeStartFrame(frameFile, { effects: tier }) })

  ipcMain.on(IPC.syncShortcuts, (event, bindings) => {
    if (!fromWindow(event) || !Array.isArray(bindings)) return
    setActiveShortcuts(bindings.slice(0, 64).filter(entry =>
      entry && typeof entry === 'object' && typeof entry.id === 'string' && typeof entry.code === 'string',
    ).map(entry => ({
      id: entry.id,
      code: entry.code,
      mod: entry.mod === true,
      ctrl: entry.ctrl === true,
      alt: entry.alt === true,
      shift: entry.shift === true,
    })))
  })

  ipcMain.on(IPC.closeActiveReply, (event, payload) => {
    if (!fromWindow(event)) return
    settleMenuAction(pendingCloseActions, payload)
  })

  ipcMain.on(IPC.reloadTeamReply, (event, payload) => {
    if (!fromWindow(event)) return
    const ask = windowState.trayReloadAsk
    if (ask === undefined || payload?.id !== ask.id) return
    clearTimeout(ask.timer)
    // The page shows its confirmation and answers with the same id, however long that takes.
    if (payload.verdict === 'asking') { ask.asking = true; return }
    windowState.clearTrayReloadAsk()
    if (payload.verdict === 'go') ask.go()
  })

  ipcMain.on(IPC.reloadActiveReply, (event, payload) => {
    if (!fromWindow(event)) return
    settleMenuAction(pendingReloadActions, payload)
  })

  ipcMain.handle(IPC.dataLocation, (event) => {
    assertWindow(event)
    return { path: getPlaces().dataDir, fixed }
  })

  ipcMain.handle(IPC.moveData, (event, workspace) => {
    assertWindow(event)
    const places = getPlaces()
    return fixed ? false : moveData(typeof workspace === 'string' && isAbsolute(workspace) ? workspace : places.workspace)
  })

  // The plugin keeps the team workspace; the app remembers it for its own checks.
  ipcMain.on(IPC.teamWorkspace, (event, path) => {
    if (fixed || !fromWindow(event) || typeof path !== 'string' || !isAbsolute(path)) return
    const next = { ...getPlaces(), workspace: path }
    setPlaces(next)
    saveLocations(next)
  })

  ipcMain.handle(IPC.microphoneStatus, (event) => {
    assertWindow(event)
    return getMicrophoneAccessStatus({ platform: process.platform, systemPreferences })
  })
  ipcMain.handle(IPC.microphoneRequest, async (event) => {
    assertWindow(event)
    return requestMicrophoneAccess({ platform: process.platform, systemPreferences })
  })
  ipcMain.handle(IPC.microphoneOpenSettings, async (event) => {
    assertWindow(event)
    return openMicrophoneSettings({ platform: process.platform, openExternal: url => electronShell.openExternal(url) })
  })

  if (process.platform === 'win32') {
    // Windows ignores the alpha of the caption buttons' color, so they take the opaque color
    // of the surface under them, which the page measures.
    ipcMain.on(IPC.caption, (event, color, symbolColor) => {
      if (!fromWindow(event) || !cssColor(color) || !cssColor(symbolColor)) return
      const win = windowState.window
      if (win && !win.isDestroyed()) win.setTitleBarOverlay({ color, symbolColor })
    })
  }
}
