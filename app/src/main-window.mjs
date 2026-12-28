// Main team BrowserWindow builder, renderer crash recovery, navigation guards, and window lifecycle hooks.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { attachContextMenu } from './context-menu.mjs'
import {
  createSubframeNavigationGuard,
  installHostCookieIsolation,
  isTrustedTopLevelFrame,
  windowOpenAction,
} from './frame-navigation.mjs'
import { createRendererRecovery, formatExitCodeHex } from './renderer-recovery.mjs'
import { installMainSessionPermissionHandlers } from './microphone-permission.mjs'
import { appCommandHistoryDirection } from './shortcut-match.mjs'
import { langOf } from './start/text.mjs'
import { deferMaximizeOnShow, isAllowedWindowTitle, watchWindowBounds } from './window-bounds.mjs'
import { CAPTION_HEIGHT, frameOptions, framelessOn, keepVibrancy } from './window-frame.mjs'
import { zoomKey, zoomLevel } from './zoom-keys.mjs'

function attachNavigationGuards(win, contents, { origin, openOutside }) {
  contents.setWindowOpenHandler((details) => {
    // DSH's sign-in opens a blank window during the click and sends it to the sign-in page later.
    // Electron 44's HandlerDetails carries no initiating frame, so `about:blank` may be
    // reserved only when the referrer proves the exact Host origin; untrusted subframes
    // (such as loopback preview iframes) produce a foreign or empty referrer and are
    // denied outright, and `did-create-window` independently re-verifies the opener.
    const action = windowOpenAction(details, origin)
    if (action === 'allow-blank') {
      return {
        action: 'allow',
        overrideBrowserWindowOptions: {
          show: false,
          webPreferences: { sandbox: true, webviewTag: false, contextIsolation: true, nodeIntegration: false },
        },
      }
    }
    if (action === 'open-external') openOutside(details.url)
    return { action: 'deny' }
  })

  contents.on('did-create-window', (child) => {
    const destroyChild = () => { if (!child.isDestroyed()) child.destroy() }
    if (!isTrustedTopLevelFrame(child.webContents?.opener, origin, contents.mainFrame)) {
      destroyChild()
      return
    }
    const timer = setTimeout(destroyChild, 30_000)
    timer.unref?.()
    const cleanup = () => {
      clearTimeout(timer)
      win.off?.('closed', destroyChild)
    }
    child.once('closed', cleanup)
    win.once('closed', destroyChild)
    child.webContents.setWindowOpenHandler?.(() => ({ action: 'deny' }))
    let handedOff = false
    const awayMain = (event, url) => {
      if (url === 'about:blank') return
      event?.preventDefault?.()
      if (!handedOff) {
        handedOff = true
        if (typeof url === 'string') openOutside(url)
      }
      destroyChild()
    }
    child.webContents.on('will-navigate', awayMain)
    // Refuse every subframe navigation and redirect inside the temporary blank popup so it
    // can never host an unguarded iframe; main-frame navigation hands off externally once.
    child.webContents.on('will-frame-navigate', (navDetails) => {
      if (navDetails?.isMainFrame !== true) {
        navDetails?.preventDefault?.()
        return
      }
      awayMain(navDetails, navDetails.url)
    })
    child.webContents.on('will-redirect', (redirDetails, legacyUrl, _isInPlace, legacyIsMainFrame) => {
      const url = typeof redirDetails?.url === 'string' ? redirDetails.url : legacyUrl
      const isMainFrame = typeof redirDetails?.isMainFrame === 'boolean'
        ? redirDetails.isMainFrame
        : legacyIsMainFrame === true
      if (!isMainFrame) {
        redirDetails?.preventDefault?.()
        return
      }
      awayMain(redirDetails, url)
    })
  })

  const subframeGuard = createSubframeNavigationGuard(origin)
  contents.on('will-frame-navigate', (details) => {
    if (details.isMainFrame || subframeGuard.allowNavigate(details.url, details.frame, details)) return
    details.preventDefault()
  })

  // Server-side redirects navigate the frame too, without ever firing will-frame-navigate:
  // a subframe redirect answers the same subframe guard (pinned to the approved loopback
  // origin so a preview server cannot 302-pivot to another host/port), a main-frame redirect
  // the same same-origin rule as will-navigate, so neither can smuggle a navigation past them.
  contents.on('will-redirect', (details, legacyUrl) => {
    // Electron 44 passes one details object; the positional url argument is the deprecated form.
    const url = typeof details?.url === 'string' ? details.url : legacyUrl
    if (typeof url !== 'string' || typeof details?.preventDefault !== 'function') return
    if (details.isMainFrame === true) {
      if (url.startsWith(`${origin}/`)) return
      details.preventDefault()
      openOutside(url)
      return
    }
    if (subframeGuard.allowRedirect(url, details.frame ?? null, details)) return
    details.preventDefault()
  })

  contents.on('will-navigate', (event, url) => {
    if (url.startsWith(`${origin}/`)) return
    event.preventDefault()
    openOutside(url)
  })
}

function safeUrlPath(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl === '') return 'unknown'
  try {
    const parsed = new URL(rawUrl)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:' ? parsed.pathname : parsed.protocol
  } catch {
    return 'unknown'
  }
}

function attachRendererRecovery(win, contents, { electron, config, windowState, services, actions }) {
  const { app } = electron
  const { stableMs, readyMs } = config
  const { shell, startWindow, getCrashDumps, getBotViews } = services
  const { windowShown, hideWindowSafely, clearPendingMenuActions, dropTrayReloadAsk, askPageToReload, reloadTeamView } = actions

  let mainFrameLoaded = false
  let mainNavigation = 0
  let recoveryGeneration = 0
  const invalidateRecoveryTimers = () => {
    recoveryGeneration += 1
    windowState.clearRecoveryTimers()
  }
  const recovery = createRendererRecovery({ stableMs })
  windowState.setRendererRecovery(recovery)
  let recoveryFailure
  let recoveryCause
  let recoveringInStart = false
  let trayInitialReload = false

  // The first load of the Host's page counts too: a page can hang before it comes through.
  const canRecover = () => windowState.window === win && !win.isDestroyed() && !contents.isDestroyed()
    && windowState.isRecoveryAllowed() && !shell.isQuitting() && !shell.isSessionEnding()

  const consumeRecoveryFailure = ({ force = false, markInStart = false } = {}) => {
    windowState.clearRecoveryRetryTimer()
    recoveryFailure = undefined
    recoveryCause = undefined
    trayInitialReload = false
    if (markInStart) recoveringInStart = true
    if (force && process.platform === 'darwin') app.show()
  }

  const showRecoveryFailure = ({ force = false } = {}) => {
    if (recoveryFailure === undefined || windowState.ready || !canRecover()) return false
    if (recoveringInStart) {
      const error = recoveryFailure
      const cause = recoveryCause
      consumeRecoveryFailure({ force })
      if (startWindow.view !== 'viewFailed') startWindow.teamViewFailed(error, { cause })
      return true
    }
    if (!startWindow.revealed) {
      if (!windowState.hadRenderer && !trayInitialReload) return false
      if (startWindow.view === 'viewFailed') {
        consumeRecoveryFailure({ force, markInStart: true })
        return true
      }
      // If a recovery hand-off is still pre-reveal (even while minimized), abort it
      // directly into viewFailed instead of revealing a dead blank window.
      if (startWindow.teamViewFailed(recoveryFailure, { cause: recoveryCause })) {
        consumeRecoveryFailure({ force, markInStart: true })
        return true
      }
      return false
    }
    if (!force && !windowShown()) return false
    const error = recoveryFailure
    const cause = recoveryCause
    startWindow.open('later')
    // The original start window may still be fading out after the first hand-off.
    if (startWindow.revealed) {
      windowState.clearRecoveryRetryTimer()
      const timer = setTimeout(() => { showRecoveryFailure({ force }) }, 250)
      timer.unref?.()
      windowState.setRecoveryRetryTimer(timer)
      return true
    }
    consumeRecoveryFailure({ force, markInStart: true })
    startWindow.done('data')
    startWindow.done('engine')
    startWindow.teamViewFailed(error, { cause })
    hideWindowSafely(win, () => windowState.window === win && !windowState.ready)
    return true
  }

  const recoveryFailed = (reason, { cause = 'load' } = {}) => {
    invalidateRecoveryTimers()
    if (!canRecover() || windowState.ready) return
    console.warn(`DS Bot: main renderer recovery stopped (${reason})`)
    recoveryFailure = new Error(`The team window could not recover (${reason}).`)
    recoveryCause = cause
    showRecoveryFailure()
  }

  contents.on('did-start-navigation', (event, _url, isInPlace, isMainFrame) => {
    if (windowState.window !== win || !(event.isMainFrame ?? isMainFrame) || (event.isSameDocument ?? isInPlace)) return
    const navUrl = typeof event?.url === 'string' ? event.url : (typeof _url === 'string' ? _url : '')
    if (!navUrl.startsWith('chrome-error:')) {
      windowState.clearRecoveryBackoffTimer()
      windowState.clearRecoveryRetryTimer()
      recoveryFailure = undefined
      recoveryCause = undefined
    }
    recovery.onMainNavigation()
    mainNavigation += 1
    mainFrameLoaded = false
    windowState.markNavigating()
    clearPendingMenuActions(win)
    dropTrayReloadAsk()
    if (windowState.hadRenderer) {
      getBotViews()?.setWindowHidden(true)
      console.log('DS Bot: main renderer navigation started')
    }
  })

  contents.on('did-fail-load', (_event, code, _description, _url, isMainFrame) => {
    if (windowState.window === win && isMainFrame && code !== -3) console.warn(`DS Bot: main renderer load failed (code=${String(code)})`)
  })

  let unresponsive = false
  // Its crash dump is told from other processes' dumps by this id.
  let rendererPid = 0
  // The tray stopped a hung renderer: its exit reloads the page without using up the one recovery.
  let stoppedHung = false
  const notePid = () => {
    const pid = contents.getOSProcessId?.() ?? 0
    if (pid > 0) rendererPid = pid
  }
  for (const event of ['did-start-loading', 'dom-ready', 'did-finish-load']) contents.on(event, notePid)
  contents.on('unresponsive', () => {
    if (windowState.window !== win) return
    notePid()
    unresponsive = true
    console.warn(`DS Bot: main renderer became unresponsive (ready=${String(windowState.ready)} path=${safeUrlPath(contents.getURL())})`)
  })
  contents.on('responsive', () => { unresponsive = false })

  // The Host, its sessions and running work stay; only the page loads again.
  windowState.setRecoveryHooks({
    showPendingFailure: target => (target === win ? showRecoveryFailure({ force: true }) : false),
    clearState: () => {
      invalidateRecoveryTimers()
      recoveryFailure = undefined
      recoveryCause = undefined
      recoveringInStart = false
      trayInitialReload = false
    },
    prepareManualReload: ({ inStart = false } = {}) => {
      invalidateRecoveryTimers()
      recoveryFailure = undefined
      recoveryCause = undefined
      trayInitialReload = false
      if (inStart) recoveringInStart = true
    },
    reload: () => {
      // A renderer the tray already stopped reloads once it is gone.
      if (windowState.window !== win || stoppedHung || !canRecover()) return
      console.log('DS Bot: reloading the team view from the tray')
      const resetRecovery = () => {
        invalidateRecoveryTimers()
        recoveryFailure = undefined
        recoveryCause = undefined
        recovery.reset()
      }
      const reload = () => {
        if (windowState.window !== win || !canRecover()) return
        resetRecovery()
        if (!windowState.hadRenderer) trayInitialReload = true
        if (!startWindow.revealed) {
          startWindow.holdTeamReload()
          startWindow.teamLoading()
        }
        const timer = setTimeout(() => recoveryFailed('the team view did not become ready', { cause: 'timeout' }), readyMs)
        timer.unref?.()
        windowState.setRecoveryTimer(timer)
        reloadTeamView(win, () => recoveryFailed('the team view failed to reload', { cause: 'load' }))
      }
      // A hung page never finishes a reload; its renderer goes and the exit below reloads it
      // (through the recovery card when that is up).
      const stopHung = () => {
        if (contents.isCrashed()) return false
        resetRecovery()
        stoppedHung = true
        if (!windowState.hadRenderer) trayInitialReload = true
        try {
          contents.forcefullyCrashRenderer()
          if (!startWindow.revealed) startWindow.holdTeamReload()
          return true
        } catch (error) {
          stoppedHung = false
          trayInitialReload = false
          console.warn(`DS Bot: the hung renderer was not stopped (${error instanceof Error ? error.message : String(error)})`)
          return false
        }
      }
      // A first load that never came through holds nothing unsent and may never end on its own.
      if ((unresponsive || (!windowState.hostReady && !windowState.hadRenderer)) && stopHung()) return
      if (startWindow.reloadView()) return
      // The page is still deciding on the last click, its confirmation maybe on the screen.
      if (windowState.trayReloadAsk !== undefined) return
      // Staged attachments, images and long pastes live only in the page, which asks before they go.
      // A preview's iframe still loading leaves the page able to ask.
      if (windowState.ready && !contents.isLoadingMainFrame() && askPageToReload(contents, reload, () => { if (!stopHung()) reload() })) return
      reload()
    },
  })

  contents.on('render-process-gone', (_event, details) => {
    if (windowState.window !== win) return
    const wasReady = windowState.ready
    const uptimeMs = recovery.uptimeMs(wasReady)
    if (windowState.ready) { recoveryFailure = undefined; recoveryCause = undefined }
    mainFrameLoaded = false
    windowState.markRendererGone()
    invalidateRecoveryTimers()
    clearPendingMenuActions(win)
    dropTrayReloadAsk()
    unresponsive = false
    const asked = stoppedHung
    stoppedHung = false
    const { reason, exitCode } = details ?? {}
    if (reason === 'clean-exit') return
    getBotViews()?.setWindowHidden(true)
    const preRevealTrayCrash = !windowState.hadRenderer && !asked && trayInitialReload
    const eligible = (windowState.hadRenderer || asked || trayInitialReload || recoveringInStart) && canRecover()
    const decision = eligible
      ? recovery.decideCrash({ reason, asked, recoveringInStart: recoveringInStart || preRevealTrayCrash })
      : null
    if (!eligible) recovery.clearReady()
    const hex = formatExitCodeHex(exitCode)
    const crashes = decision ? decision.crashesInWindow : recovery.crashesInWindow()
    console.warn(`DS Bot: main renderer gone (reason=${reason ?? 'unknown'} exitCode=${exitCode ?? 'unknown'}${hex ? ` hex=${hex}` : ''} pid=${String(rendererPid)} ready=${String(wasReady)}${uptimeMs !== undefined ? ` uptimeMs=${String(uptimeMs)}` : ''} path=${safeUrlPath(contents.getURL())} crashesInWindow=${String(crashes)})`)
    const crashDumps = getCrashDumps()
    if (reason !== 'killed' && rendererPid === 0 && crashDumps.dir !== undefined) {
      console.warn(`DS Bot: main renderer went before its process was known; its crash dump, if any, is in ${crashDumps.dir}`)
    } else if (reason !== 'killed') {
      const goneAt = Date.now()
      void crashDumps.waitFor(goneAt, { pid: rendererPid }).then((file) => {
        if (file !== undefined) console.warn(`DS Bot: main renderer crash dump ${file}`)
        else if (crashDumps.dir !== undefined) console.warn('DS Bot: main renderer left no crash dump')
      })
    }
    rendererPid = 0
    if (!decision) return
    if (decision.action === 'stop') { recoveryFailed(decision.stopReason, { cause: decision.cause }); return }
    recoveryFailure = undefined
    recoveryCause = undefined
    const navigation = mainNavigation
    const seq = recoveryGeneration
    const startReload = () => {
      windowState.setRecoveryBackoffTimer(undefined)
      if (seq !== recoveryGeneration || !canRecover() || mainNavigation !== navigation || recoveryFailure !== undefined) return
      windowState.clearRecoveryRetryTimer()
      windowState.clearRecoveryTimer()
      recoveryFailure = undefined
      recoveryCause = undefined
      if (asked && startWindow.reloadView()) return
      console.log(asked
        ? 'DS Bot: reloading the main renderer'
        : `DS Bot: reloading the main renderer after ${String(decision.delayMs)} ms (attempt=${String(decision.attempt)} crashesInWindow=${String(decision.crashesInWindow)})`)
      if (!startWindow.revealed) startWindow.teamLoading()
      const timer = setTimeout(() => recoveryFailed('the team view did not become ready', { cause: 'timeout' }), readyMs)
      timer.unref?.()
      windowState.setRecoveryTimer(timer)
      reloadTeamView(win, () => recoveryFailed('the team view failed to reload', { cause: 'load' }))
    }
    if (!startWindow.revealed) startWindow.holdTeamReload()
    if (decision.immediate) {
      queueMicrotask(startReload)
    } else {
      console.log(`DS Bot: scheduling main renderer reload in ${String(decision.delayMs)} ms (attempt=${String(decision.attempt)} crashesInWindow=${String(decision.crashesInWindow)})`)
      const timer = setTimeout(startReload, decision.delayMs)
      timer.unref?.()
      windowState.setRecoveryBackoffTimer(timer)
    }
  })

  return {
    getMainFrameLoaded: () => mainFrameLoaded,
    setMainFrameLoaded: (value) => { mainFrameLoaded = value },
    showRecoveryFailure,
    invalidateTimers: invalidateRecoveryTimers,
  }
}

function attachWindowLifecycle(win, contents, { electron, config, windowState, services, actions, frameless, recovery }) {
  const { app, screen } = electron
  const { IPC, material, here } = config
  const { cards, getBotViews, getPickerCount } = services
  const { preferredSystemLanguage, sendToMainFrame, clearPendingMenuActions, flushDeferredUpdate } = actions
  const { getMainFrameLoaded, setMainFrameLoaded, showRecoveryFailure } = recovery

  const sendSystemLanguage = () => {
    if (win !== windowState.window || win.isDestroyed() || (!getMainFrameLoaded() && !windowState.ready)) return
    const tag = preferredSystemLanguage()
    if (tag) sendToMainFrame(contents, IPC.systemLanguage, tag)
  }
  win.on('focus', sendSystemLanguage)
  contents.on('did-finish-load', () => {
    setMainFrameLoaded(true)
    sendSystemLanguage()
  })

  if (frameless) {
    // Fullscreen hides the window controls, and the page drops its band meanwhile. A reload
    // registers the page's listener again, so the state goes out after every load too.
    const sendFullscreen = () => { if (windowState.window === win) sendToMainFrame(contents, IPC.fullscreen, win.isFullScreen()) }
    win.on('enter-full-screen', sendFullscreen)
    win.on('leave-full-screen', sendFullscreen)
    contents.on('did-finish-load', sendFullscreen)
  }

  const injectCss = (css) => {
    if (contents.isDestroyed()) return
    void contents.insertCSS(css)?.catch?.(() => {})
  }
  for (const [on, file] of [[material !== undefined, 'material.css'], [process.platform === 'darwin', 'macos.css'], [process.platform === 'win32', 'windows.css']]) {
    if (!on) continue
    const css = readFileSync(join(here, file), 'utf8')
    contents.on('dom-ready', () => { injectCss(css) })
  }
  const fonts = readFileSync(join(here, 'fonts.css'), 'utf8')
  contents.on('dom-ready', () => { injectCss(fonts) })
  const card = readFileSync(join(here, 'page-card.css'), 'utf8')
  contents.on('dom-ready', () => { injectCss(card) })

  if (process.platform !== 'darwin') {
    contents.on('before-input-event', (event, input) => {
      const action = zoomKey(input, process.platform)
      if (action === null) return
      event.preventDefault()
      contents.setZoomLevel(zoomLevel(contents.getZoomLevel(), action))
    })
  }
  if (!app.isPackaged) {
    contents.on('before-input-event', (_event, input) => {
      if (input.type === 'keyDown' && (input.key === 'F12' || (input.control && input.shift && input.key.toLowerCase() === 'i'))) contents.toggleDevTools()
    })
  }

  // On Windows, mouse side buttons and hardware Back/Forward keys emit `app-command`
  // (macOS/Linux and Web handle mouse buttons 3/4 via renderer DOM listeners).
  // Route hits inside a visible/focused Bot browser view to that webpage; otherwise
  // forward to the team window unless a native card or picker is up.
  win.on('app-command', (event, command) => {
    const direction = appCommandHistoryDirection(command)
    if (direction === null) return
    if (windowState.window !== win || !windowState.ready || win.isDestroyed() || contents.isDestroyed()) return
    event.preventDefault?.()
    if (cards.size > 0 || getPickerCount() > 0) return
    let localPoint = null
    if (typeof screen?.getCursorScreenPoint === 'function' && typeof win.getContentBounds === 'function') {
      try {
        const cursor = screen.getCursorScreenPoint()
        const bounds = win.getContentBounds()
        if (cursor && bounds) localPoint = { x: cursor.x - bounds.x, y: cursor.y - bounds.y }
      } catch { /* display metrics unavailable */ }
    }
    if (getBotViews()?.navigateActiveView?.(direction, localPoint) === true) return
    sendToMainFrame(contents, IPC.navigateHistory, direction)
  })

  // Hidden or minimized windows pause Bot browser views so off-screen pages stay silent and idle.
  win.on('hide', () => { clearPendingMenuActions(win); getBotViews()?.setWindowHidden(true) })
  win.on('minimize', () => { getBotViews()?.setWindowHidden(true) })
  // The window that is shown again asks for the update that waited for it. A window that was
  // minimized asks for it when it comes back.
  win.on('show', () => {
    if (windowState.ready) getBotViews()?.setWindowHidden(false)
    showRecoveryFailure()
    void flushDeferredUpdate().catch((error) => { console.error(error) })
  })
  win.on('restore', () => {
    if (windowState.ready) getBotViews()?.setWindowHidden(false)
    showRecoveryFailure()
    void flushDeferredUpdate().catch((error) => { console.error(error) })
  })
}

// Hidden, on the rect the start window grows into; the start window shows it at the hand-off.
export function createMainWindow({ electron, config, windowState, services, actions }) {
  const { app, BrowserWindow, Menu, clipboard, shell: electronShell, nativeTheme, systemPreferences } = electron
  const { here, windowIcon, material, windowBoundsFile, origin } = config
  const { startWindow, shell, getBrowserGuests, getBotViews, getDownloadSaver, tx } = services
  const { savedMainBounds, setCachedSavedBounds, preferredSystemLanguage, clearPendingMenuActions, openOutside, pickOn } = actions

  const rebuilt = startWindow.revealed
  const savedBounds = savedMainBounds({ refresh: rebuilt })
  const dark = nativeTheme.shouldUseDarkColors
  const frameless = framelessOn(process.platform)
  const sidebarFill = () => (nativeTheme.shouldUseDarkColors ? '#1b1b1c' : '#f9fafb')
  const initialBounds = savedBounds
    ? { x: savedBounds.x, y: savedBounds.y, width: savedBounds.width, height: savedBounds.height }
    : startWindow.mainBounds()

  const win = new BrowserWindow({
    // The window never squeezes the chat: RAIL_WIDTH + MIN_CHAT from ds-bot's
    // src/client/frame-layout.js is the avatar rail plus the smallest chat column.
    ...initialBounds, minWidth: 508, minHeight: 480,
    title: 'DS Bot', show: false, icon: windowIcon,
    backgroundColor: material ? '#00000000' : dark ? '#1b1b1c' : '#ffffff',
    // Frameless as in DSH Desktop: the window controls overlay the page's band. On Windows the
    // caption buttons keep the sidebar's colors until the page sends the colors of the surface
    // under them.
    ...frameOptions(process.platform, material, { color: sidebarFill(), symbolColor: dark ? '#f9fafb' : '#0f1115' }),
    webPreferences: {
      preload: join(here, 'preload.cjs'), contextIsolation: true, sandbox: true, webviewTag: true,
      additionalArguments: [`--ds-bot-origin=${origin}`, ...(frameless ? [`--ds-bot-caption=${String(CAPTION_HEIGHT)}`, ...(material ? [`--ds-bot-material=${material}`] : [])] : [])],
    },
  })

  if (material === 'vibrancy') keepVibrancy(win, sidebarFill)
  windowState.bind(win)

  if (!rebuilt) startWindow.placeMain(win)
  else win.setBounds(initialBounds)

  let rebuiltReady = !(rebuilt && savedBounds?.maximized === true)
  let everBoundsReady = false
  const boundsWatcher = watchWindowBounds(win, {
    file: windowBoundsFile,
    initial: savedBounds,
    ready: () => {
      if (rebuilt ? rebuiltReady : startWindow.boundsReady) everBoundsReady = true
      return everBoundsReady
    },
    onSave: (next) => { setCachedSavedBounds(next) },
  })
  const flushBounds = () => { boundsWatcher.flush() }
  app.on('before-quit', flushBounds)
  if (rebuilt && savedBounds?.maximized === true) {
    deferMaximizeOnShow(win, () => { rebuiltReady = true })
  }

  // No ready-to-show here: the first window shows at the hand-off (start-window.mjs), a window
  // built anew when the shell opens it.
  win.on('page-title-updated', (event, title) => {
    if (!isAllowedWindowTitle(title)) event.preventDefault()
  })

  let recovery
  win.on('closed', () => {
    clearPendingMenuActions(win)
    app.off('before-quit', flushBounds)
    boundsWatcher.dispose()
    if (!windowState.clear(win)) return
    recovery?.invalidateTimers()
    // The Bot browsers' tabs belonged to this window; they wait for the next one.
    getBotViews().release()
  })

  // The window hides instead of closing; the shell decides when it really goes.
  shell.watch(win)
  getBrowserGuests().bind(win)
  // The tabs that outlived the last window join this one.
  getBotViews().attach(win)

  const contents = win.webContents
  attachContextMenu(win, {
    Menu,
    clipboard,
    openExternal: url => electronShell.openExternal(url),
    getLang: () => langOf(preferredSystemLanguage() || app.getLocale()),
    isPackaged: app.isPackaged,
  })

  recovery = attachRendererRecovery(win, contents, { electron, config, windowState, services, actions })

  // The session is the same for every window of the app, so the handlers are bound once.
  if (!windowState.cookieIsolationBound) {
    windowState.cookieIsolationBound = installHostCookieIsolation(contents.session, () => windowState.origin)
  }
  if (!windowState.mediaPermissionsBound) {
    windowState.mediaPermissionsBound = installMainSessionPermissionHandlers(contents.session, {
      getHostOrigin: () => windowState.origin,
      getMainWebContents: () => windowState.window?.webContents ?? null,
      platform: process.platform,
      systemPreferences,
    })
  }
  if (!windowState.downloadsBound) {
    windowState.downloadsBound = true
    contents.session.on('will-download', getDownloadSaver()({
      window: () => windowState.window,
      ask: (name, folder) => pickOn(windowState.window, { mode: 'save', title: tx('dialog.saveAs'), start: folder, name }),
      staging: () => join(app.getPath('userData'), 'downloading'),
      getPath: name => app.getPath(name),
    }))
  }

  attachNavigationGuards(win, contents, { origin, openOutside })
  attachWindowLifecycle(win, contents, { electron, config, windowState, services, actions, frameless, recovery })

  return win
}
