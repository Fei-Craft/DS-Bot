// Electron main process: a small start window while the app's own DSH Host boots, then one window
// for the Bot team. The team window loads the Host's loopback address as DSH Web does: DSH's
// sign-in sends the page's origin as the address the browser comes back to, and accepts only a
// loopback one. It loads hidden and shows once the team view is ready (start-window.mjs). Closing
// the team window hides it; the tray brings it back and its Quit ends the app (shell.mjs). Only
// what the start window and the tray need is imported up front; the rest loads once the start
// window is up (docs/plans/2026-10-26-start-window.md §11).
import './install-socket-tos-guard.mjs'
import './install-h2-idle-guard.mjs'
import { app, BrowserWindow, clipboard, crashReporter, ipcMain, Menu, nativeImage, nativeTheme, Notification, powerMonitor, safeStorage, screen, session, shell as electronShell, systemPreferences, Tray, WebContentsView } from 'electron'
import { startCrashDumps } from './crash-dumps.mjs'
import {
  MAIN_RENDERER_READY_MS,
  MAIN_RENDERER_STABLE_MS,
} from './renderer-recovery.mjs'
import { createChatGPTSignIn } from './chatgpt-signin.mjs'
import { createChatGPTRelay } from './chatgpt-relay.mjs'
import { CHATGPT_METHODS, createChatGPTBridge } from './chatgpt-bridge.mjs'
import { createProxyBridge } from './proxy-bridge.mjs'
import { readEnvProxyConfig, readProxyPrefs, stripBrackets, toChromiumProxyConfig } from './proxy-prefs.mjs'
import { createWebFetchBridge } from './web-fetch.mjs'
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs'
import { release } from 'node:os'
import { dirname, isAbsolute, join, resolve } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { canonicalExecPath } from './canonical-path.mjs'
import {
  acquireSingleInstanceLock,
  clearUpdateHandoffMarker,
  detectUpdateHandoff,
  formatLockFailureDiagnostic,
  formatLockRecoveryLog,
  resolveLockTiming,
  writeUpdateHandoffMarker,
} from './single-instance.mjs'
import { disk } from './copy-tree.mjs'
import { configureIdentity } from './legacy.mjs'
import { hostPort } from './host-port.mjs'
import { captureStdio, flushBeforeQuit, LogFile } from './logs.mjs'
import { locationsFile, readSavedLocations } from './locations.mjs'
import { Pickers } from './picker-host.mjs'
import { currentRootOf, driveOf, formatBytes, freeSpace, isEmptyTree, pickFrom, placeOf, rootOf, runningLow } from './place.mjs'
import { createShell, SHELL_TEXT } from './shell.mjs'
import { readStartFrame } from './start-frame.mjs'
import { explainOf, StartWindow } from './start-window.mjs'
import { langOf } from './start/text.mjs'
import { createDeferredPrompt } from './update-prompt.mjs'
import { materialOf } from './window-frame.mjs'
import { readWindowBounds, resolveRestoredBounds, WINDOW_BOUNDS_FILE } from './window-bounds.mjs'
import { pickPreferredLanguageTag } from './locale-match.mjs'
import { hasHostCookie, installHostCookieIsolation, sweepHostCookieJar } from './frame-navigation.mjs'
import { matchBrowserViewSurfaceAction, matchForwardedShortcut } from './shortcut-match.mjs'
import { registerShellIpc } from './ipc-shell.mjs'
import { registerBrowserViewsIpc } from './ipc-browser-views.mjs'
import { registerCookieImportIpc } from './ipc-cookie-import.mjs'
import { registerUpdatesProxyIpc } from './ipc-updates-proxy.mjs'
import { registerWorkspaceMediaIpc } from './ipc-workspace-media.mjs'
import { createMainWindow } from './main-window.mjs'

const { rm } = disk.promises

const IPC = {
  caption: 'ds-bot:caption-colors', nativeTheme: 'ds-bot:native-theme', fullscreen: 'ds-bot:fullscreen',
  dataLocation: 'ds-bot:data-location', moveData: 'ds-bot:move-data', teamWorkspace: 'ds-bot:team-workspace',
  ready: 'ds-bot:ready', handoffReady: 'ds-bot:handoff-ready', motion: 'ds-bot:motion', effects: 'ds-bot:effects',
  card: 'ds-bot:app-card', cardShown: 'ds-bot:app-card-shown', cardAnswer: 'ds-bot:app-card-answer',
  browserAcquire: 'ds-bot:browser-acquire', browserRelease: 'ds-bot:browser-release', browserForget: 'ds-bot:browser-forget',
  browserViewChanged: 'ds-bot:browser-view-changed', browserViewCreate: 'ds-bot:browser-view-create',
  browserViewSync: 'ds-bot:browser-view-sync', browserViewPlace: 'ds-bot:browser-view-place',
  browserViewNavigate: 'ds-bot:browser-view-navigate', browserViewCommand: 'ds-bot:browser-view-command',
  browserViewFocus: 'ds-bot:browser-view-focus', browserViewRead: 'ds-bot:browser-view-read',
  browserViewPreview: 'ds-bot:browser-view-preview',
  browserViewClose: 'ds-bot:browser-view-close', browserViewHold: 'ds-bot:browser-view-hold',
  browserImportSources: 'ds-bot:browser-import-sources', browserImportProbe: 'ds-bot:browser-import-probe',
  browserImportPick: 'ds-bot:browser-import-pick',
  browserImportPaste: 'ds-bot:browser-import-paste', browserImportLaunch: 'ds-bot:browser-import-launch',
  browserImportOpenPermission: 'ds-bot:browser-import-open-permission',
  browserImportLive: 'ds-bot:browser-import-live', browserImportApply: 'ds-bot:browser-import-apply',
  browserImportCancel: 'ds-bot:browser-import-cancel',
  appUpdateState: 'ds-bot:app-update-state', appUpdateCheck: 'ds-bot:app-update-check',
  appUpdateInstall: 'ds-bot:app-update-install', appUpdateOpen: 'ds-bot:app-update-open',
  appUpdateDownload: 'ds-bot:app-update-download', appUpdateAuto: 'ds-bot:app-update-auto',
  appUpdateChannel: 'ds-bot:app-update-channel',
  appUpdateVersions: 'ds-bot:app-update-versions', appUpdateRollback: 'ds-bot:app-update-rollback',
  appUpdateCancelRollback: 'ds-bot:app-update-cancel-rollback',
  appUpdateChanged: 'ds-bot:app-update-changed',
  idleSeconds: 'ds-bot:idle-seconds', computer: 'ds-bot:computer', computerAction: 'ds-bot:computer-action', computerCursor: 'ds-bot:computer-cursor',
  notify: 'ds-bot:notify', notifyStatus: 'ds-bot:notify-status', badge: 'ds-bot:badge',
  trayBots: 'ds-bot:tray-bots', openSession: 'ds-bot:open-session', openSettings: 'ds-bot:open-settings',
  syncShortcuts: 'ds-bot:sync-shortcuts', shortcut: 'ds-bot:shortcut',
  navigateHistory: 'ds-bot:navigate-history',
  closeActive: 'ds-bot:close-active', closeActiveReply: 'ds-bot:close-active-reply',
  reloadActive: 'ds-bot:reload-active', reloadActiveReply: 'ds-bot:reload-active-reply',
  reloadTeam: 'ds-bot:reload-team', reloadTeamReply: 'ds-bot:reload-team-reply',
  openInAppList: 'ds-bot:open-in-app-list', openInAppOpen: 'ds-bot:open-in-app-open',
  startDrag: 'ds-bot:start-drag', copyText: 'ds-bot:copy-text', copyImage: 'ds-bot:copy-image', saveImage: 'ds-bot:save-image',
  systemLanguage: 'ds-bot:system-language',
  proxyGet: 'ds-bot:proxy-get', proxySet: 'ds-bot:proxy-set',
  microphoneStatus: 'ds-bot:microphone-status',
  microphoneRequest: 'ds-bot:microphone-request',
  microphoneOpenSettings: 'ds-bot:microphone-open-settings',
}
const MOVE_PROBLEMS = { drive: 'dialog.move.drive', nested: 'dialog.move.nested', workspace: 'dialog.move.workspace', program: 'dialog.move.inProgram', notEmpty: 'dialog.move.notEmpty' }
// The same problems as the start page's 「这里放不了」 reasons (reason.place.*).
const MOVE_REASONS = { drive: 'drive', nested: 'nested', workspace: 'workspace', dsh: 'dsh', program: 'program', notEmpty: 'foreign' }
// A team window that does not say within this time that it shows a card cannot show one.
const CARD_SHOWN_MS = 2000
// Maximum wait for the renderer to acknowledge a macOS menu Cmd+W / Cmd+R before falling back.
const MENU_ACTION_TIMEOUT_MS = 400
// A page that has not even taken the tray's question in this long is hung, however Electron sees it.
const TRAY_RELOAD_ANSWER_MS = 5_000
const UPDATE_CHECK_WAIT_MS = 15_000
const UPDATE_DOWNLOAD_WAIT_MS = 15 * 60_000
// Under this, the start page notes the drive's free space for the first 10 s (onboarding §3).
const SHORT_DRIVE_BYTES = 5e9

const here = dirname(fileURLToPath(import.meta.url))
const assets = join(here, '..', 'assets')
// Drawn by scripts/icon.mjs. Windows takes the .ico for its several sizes.
const iconFile = join(assets, process.platform === 'win32' ? 'icon.ico' : 'icon.png')
// Linux (X11) drops _NET_WM_ICON when the image is too big for one X property: a
// 1024x1024 RGBA image is about 4 MB, the property limit is about 256 KB. The 128 px
// hicolor file is small enough, but on Windows and macOS the full size stays.
const windowIcon = process.platform === 'linux' ? join(assets, 'icons', '128x128.png') : iconFile
// The tray icon of this platform: Windows takes the .ico, macOS the template and its @2x,
// Linux the plain png.
const trayIconFile = () => join(assets, process.platform === 'win32' ? 'tray.ico' : process.platform === 'darwin' ? 'trayTemplate.png' : 'tray.png')
// Windows 11 draws Mica behind the page and macOS its sidebar vibrancy; material.css lets it
// through the sidebar.
const material = materialOf(process.platform, release())
configureIdentity(app)
if (process.env.DS_BOT_SHELL_DATA) app.setPath('userData', process.env.DS_BOT_SHELL_DATA)
const frameFile = join(app.getPath('userData'), 'start-frame.json')
const windowBoundsFile = join(app.getPath('userData'), WINDOW_BOUNDS_FILE)
let cachedSavedBounds
const savedMainBounds = ({ refresh = false } = {}) => {
  if (refresh || cachedSavedBounds === undefined) {
    cachedSavedBounds = resolveRestoredBounds(
      readWindowBounds(windowBoundsFile),
      screen.getAllDisplays(),
      { primary: screen.getPrimaryDisplay() },
    ) ?? null
  }
  return cachedSavedBounds ?? undefined
}
const preferredSystemLanguage = () => pickPreferredLanguageTag(
  app.getPreferredSystemLanguages?.(),
  app.getLocale?.() || '',
)

// Loaded once the start window is up (loadModules).
let BotBrowserGuests, partitionOf, BotViews, isBotId, formatDiagnosticViews, probeSource, importFromBrowser, launchBrowserForDebug, listSources, SAFARI_FULL_DISK_ACCESS_URL, safariContainerLibrary, applyCookies, applyImportToTargets, seedOriginsInPartition, CookieImports, parseCookieFile
let downloadSaver, chooseLocations, defaultPlaces, lang, pickerLabels, pickRoot, programFolder, saveLocations, teamIn, teamsAt, tx, HostProcess
let copySessions, findTeam, importTeam, restoreSessions, teamInUse, teamSizes, userDshHome, copyData, copyReason, moveProblem, BUNDLES, CHECK_PROFILE, INSTALL_ANCHOR, PROFILE, RETIRED_BUNDLES, ImportFlow
let watchReleases, watchUpdates, relaunchOptionsForApp, RELEASE_PAGE, createMacUpdater, resolveMacAppBundle, defaultUpdateChannel, readUpdatePrefs, writeAutoUpdate, writeUpdateChannel, writeUpdatePrefs, normalizeUpdateChannel, getDshRuntimeVersion, electronUpdater

let mainWindow
let mainReady = false
let mainHadRenderer = false
let mainRecoveryTimer
let recoveryBackoffTimer
let recoveryRetryTimer
let rendererRecovery
let showPendingRecoveryFailure
let clearRecoveryState
let prepareManualReload

function clearRecoveryTimers() {
  clearTimeout(mainRecoveryTimer)
  mainRecoveryTimer = undefined
  clearTimeout(recoveryBackoffTimer)
  recoveryBackoffTimer = undefined
  clearTimeout(recoveryRetryTimer)
  recoveryRetryTimer = undefined
}
let pendingMainAction
// Settles once the hidden team window exists.
let mainCreated
let startWindow
let logs
// Writers to the console that bypass the log: the Host's output goes into the log on its own.
let rawOutput
let host
let chatgpt
const CHATGPT_STARTUP_DEFER_MS = 15_000
const chatgptStartupDeferMs = () => {
  const raw = process.env.DS_BOT_CHATGPT_DEFER_MS?.trim()
  if (raw === undefined || raw === '') return CHATGPT_STARTUP_DEFER_MS
  const parsed = Number(raw)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : CHATGPT_STARTUP_DEFER_MS
}
const chatgptGates = new WeakMap()
let webFetch
let proxyBridge
let appFetch
let updateFetch
let proxyPrefs
let proxyChromiumAuth = null
const proxyAuthTriedAt = new Map()
let cachedEnvProxy = { key: null, value: null }
let updaterLoginBound = false
const UPDATE_HEADERS_TIMEOUT_MS = 15_000
const proxyPrefsFile = () => join(app.getPath('userData'), 'proxy-prefs.json')
const currentProxyPrefs = () => (proxyPrefs ??= readProxyPrefs(proxyPrefsFile()))
const routedFetch = (...args) => (appFetch ?? globalThis.fetch)(...args)
const routedUpdateFetch = (...args) => (updateFetch ?? appFetch ?? globalThis.fetch)(...args)

const ENV_PROXY_STAT_TTL_MS = 10_000
function getCachedEnvProxy() {
  const envFile = places?.dataDir ? join(places.dataDir, '.env') : undefined
  const now = Date.now()
  if (
    cachedEnvProxy.value !== null
    && cachedEnvProxy.envFile === envFile
    && now - (cachedEnvProxy.checkedAt ?? 0) < ENV_PROXY_STAT_TTL_MS
  ) {
    return cachedEnvProxy.value
  }
  let statKey = 'none'
  if (envFile) {
    try {
      const info = statSync(envFile)
      statKey = `${envFile}:${String(info.mtimeMs)}:${String(info.size)}`
    } catch {
      statKey = `${envFile}:missing`
    }
  }
  if (cachedEnvProxy.key === statKey && cachedEnvProxy.value !== null) {
    cachedEnvProxy.checkedAt = now
    cachedEnvProxy.envFile = envFile
    return cachedEnvProxy.value
  }
  const value = readEnvProxyConfig(process.env, envFile)
  cachedEnvProxy = { key: statKey, value, checkedAt: now, envFile }
  return value
}

function isActiveCustomProxyAuth(authInfo) {
  return Boolean(authInfo?.isProxy && proxyChromiumAuth
    && stripBrackets(authInfo.host) === proxyChromiumAuth.host
    && Number(authInfo.port) === proxyChromiumAuth.port)
}

/** Match active custom proxy credentials with a 2 s retry guard so bad credentials cannot loop. */
function resolveProxyLogin(details, authInfo) {
  const bridgeCreds = proxyBridge?.answerLogin(authInfo)
  if (bridgeCreds) return bridgeCreds
  if (!isActiveCustomProxyAuth(authInfo)) return null
  const key = `${authInfo.host}:${String(authInfo.port)}:${details?.url ?? ''}`
  const now = Date.now()
  const prev = proxyAuthTriedAt.get(key)
  if (prev !== undefined && now - prev < 2_000) return null
  proxyAuthTriedAt.set(key, now)
  if (proxyAuthTriedAt.size > 64) {
    for (const [k, ts] of proxyAuthTriedAt) {
      if (now - ts >= 2_000) proxyAuthTriedAt.delete(k)
    }
  }
  return { username: proxyChromiumAuth.username, password: proxyChromiumAuth.password }
}

async function applySessionProxy(ses) {
  if (!ses?.setProxy) return
  const { config, auth } = toChromiumProxyConfig(currentProxyPrefs())
  proxyChromiumAuth = auth
  await ses.setProxy(config)
}

// electron-updater's session goes through the bridge, which follows the setting live, so the
// update check and download honor the same proxy as the rest of the app: the launch
// environment and $DSH_HOME/.env in `system` mode, and SOCKS proxies with credentials, which
// Chromium's own `system` and `fixed_servers` modes do not.
const updaterSessionProxy = config => proxyBridge?.sessionProxy() ?? config
const guestSessionProxy = config => proxyBridge?.guestSessionProxy() ?? config

async function applyGuestSessionProxy(ses) {
  if (!ses?.setProxy) return
  const { config, auth } = toChromiumProxyConfig(currentProxyPrefs())
  proxyChromiumAuth = auth
  await ses.setProxy(guestSessionProxy(config))
}

async function applyProxyToAllSessions() {
  const { config, auth } = toChromiumProxyConfig(currentProxyPrefs())
  proxyChromiumAuth = auth
  proxyAuthTriedAt.clear()
  // Only allocate the electron-updater Chromium partition on platforms that actually use electron-updater.
  const usesElectronUpdater = process.platform === 'win32' || (process.platform === 'linux' && process.env.APPIMAGE !== undefined)
  const updaterSession = usesElectronUpdater ? session.fromPartition?.('electron-updater', { cache: false }) : undefined
  await Promise.allSettled([
    Promise.resolve(session.defaultSession?.setProxy?.(config)),
    Promise.resolve(updaterSession?.setProxy?.(updaterSessionProxy(config)))
      .then(() => updaterSession?.closeAllConnections?.()),
    browserGuests
      ? browserGuests.applyProxy(ses => Promise.resolve(ses?.setProxy?.(guestSessionProxy(config))).then(() => ses?.closeAllConnections?.()))
      : Promise.resolve(),
  ])
}
// The Host's loopback origin, which the window loads.
let origin
let port
let hostStop
let updates
let updatesStarted = false
let stopping = false
let stopped = false
let failed = false
let places
// Which of the places this start made, so that 「换个位置…」 can take them away again.
let made = { dataDir: false, workspace: false, root: false }
// A bundle of the app installed into the profile's own dependencies shadows the bundled copy
// for good (#1305). The card about it is asked once per run, however the start retries.
let shadowedAsked = false
// The folder picker of 「换个位置…」 is open, and the root it proposed on the 「会放在…」 card.
let picking = false
let proposed
// The folder a later start's move card asks about.
let moveTo
// Takes the answer of the card that askCard() put up, and that card's kind.
let answering
let asked
// The new version that the failure page's update banner offers.
let offered
// A retry or a start over is stopping the old engine: no second one starts meanwhile.
let restarting = false
// The team in the user's own DSH that the first run offers, until the import card has its
// answer, and the import that runs meanwhile (import-flow.mjs).
let importOffer
let importFlow
// Each boot of the engine; a retry starts a new one, and what an old one still reports is dropped.
let attempt = 0
// Aborted when the start begins again in another folder: the import card of the boot before goes.
let bootAbort = new AbortController()
// The Host answered and the window may talk to it without the launch URL.
let hostReady = false
// Stops the active did-fail-load listener attached by onReload() on the team window.
let stopReloadWatch
// The tray's 「Reload team view」 for the current team window.
let reloadFromTray
// The tray's reload waits while the page asks before dropping unsent attachments.
let trayReloadAsk
// Where Crashpad keeps the minidumps of crashed processes. On normal launches this starts
// before app.whenReady(); on update/relaunch handoffs it starts inside bootPrimaryInstance()
// after lock acquisition so a waiting replacement does not race a live predecessor's Crashpad DB.
let crashDumps = { dir: undefined, waitFor: async () => undefined }
// The Host's launch URL: the first window trades it for the Host's cookie.
let launchUrl
// The first load of the Host, which mints that cookie. It ends when the first load came
// through (true) or when it never did (false).
let bootstrap
// The launch URL is good for one use only: once a browser has carried it, no browser
// carries it again.
let tokenSpent = false
// The download handler and Host cookie isolation of the app's session are bound once, not once per window.
let downloadsBound = false
let cookieIsolationBound = false
let mediaPermissionsBound = false
// Quitting during the first run's import (its card or its copy) or a data move waits for it to
// stop at a safe point, so that it leaves no half team and no temporary copy.
let copying
let relaunching = false
const copyAbort = new AbortController()
let modulesLoading
const registeredIpcModules = new Set()
let browserGuests
let botViews
let activeShortcuts = []
const pendingCloseActions = new Map()
const pendingReloadActions = new Map()
let menuActionSeq = 0
let cookieImports
// The app's own folder and file picker, on the page of the window that asks (picker-host.mjs).
const pickers = new Pickers({ ipcMain, getPath: name => app.getPath(name) })

// The team window and the tray: closing the window hides it, the tray is the way back to it,
// and quitting goes through the tray (or macOS's application menu Quit / ⌘Q). Until the hand-off
// the start window is the one showing, and the way back leads there.
const shell = createShell({
  electron: { app, Menu, Tray, powerMonitor },
  platform: process.platform,
  osRelease: release(),
  messages: () => shellText(),
  trayImage: () => trayImage(),
  window: () => mainWindow,
  build: () => rebuildWindow(),
  reveal: (target) => {
    if (startWindow?.focus() || failed) return
    if (showPendingRecoveryFailure?.(target)) return
    // macOS: the application menu's Hide hides the app itself, so it comes back first.
    if (process.platform === 'darwin') app.show()
    target.show()
    target.focus()
  },
  quit: () => { app.quit() },
  // A tray entry's Stop (or Stop all) goes back to the page, which owns the actions.
  computer: (kind, botId) => { sendToMainFrame(mainWindow?.webContents, IPC.computerAction, { kind, botId }) },
  openSession: (sessionId) => { deliverToMain(IPC.openSession, sessionId) },
  openSettings: () => { deliverToMain(IPC.openSettings) },
  reloadTeamView: () => {
    if (reloadFromTray) reloadFromTray()
    else startWindow?.reloadView()
  },
  settingsAccelerator: 'CommandOrControl+,',
  createIcon: trayBotIcon,
  busy: () => copying !== undefined,
  // Before the first run has chosen its places there is no window to show, and before the
  // first load of the Host there is no address to load.
  ready: () => places !== undefined && origin !== undefined && bootstrap !== undefined,
  // The one-time notice is a card in the team window; a page that cannot show it lets the window
  // go to the tray, which is what the notice would have said.
  // A second close while the card is up brings the window, and so the card, to the front.
  notice: { marker: () => join(app.getPath('userData'), 'tray-close-acknowledged'), show: options => boxInWindow(options, 0), focus: () => { toFront(mainWindow) } },
  // Without a tray the close asks whether the app should end; unasked, the window minimizes.
  fallback: { show: options => boxInWindow(options, options.cancelId) },
})
app.on('login', (event, _webContents, details, authInfo, callback) => {
  const bridgeCreds = proxyBridge?.answerLogin(authInfo)
  if (!bridgeCreds && !isActiveCustomProxyAuth(authInfo)) return
  event.preventDefault()
  const creds = bridgeCreds ?? resolveProxyLogin(details, authInfo)
  if (creds) callback(creds.username, creds.password)
  else callback()
})
// The tray icon goes away with the app, and a late answer to the close notice hides nothing.
app.once('will-quit', () => {
  if (relaunching || shell.isSessionEnding()) updates?.disarmQuitInstall?.()
  clearPendingMenuActions()
  chatgptGates.get(host)?.cancel()
  shell.dispose()
  botViews?.dispose()
  updates?.stop()
  webFetch?.close()
  void chatgpt?.close()
  void proxyBridge?.close()
})
// Release Electron's ProcessSingleton lock only after will-quit finishes un-prevented
// (and after flushBeforeQuit has flushed main.log) so a replacement launch does not race
// with trailing Chromium teardown or log rotation, and a prevented quit never drops the lock.
app.once('quit', () => {
  app.releaseSingleInstanceLock?.()
})

function bootPrimaryInstance({ readyAlready = false, lockRecovery } = {}) {
  clearUpdateHandoffMarker(app.getPath('userData'))
  logs = new LogFile({ dir: join(app.getPath('userData'), 'logs') })
  rawOutput = captureStdio(logs)
  console.log(`DS Bot ${app.getVersion()} (${process.platform} ${process.arch}), Electron ${process.versions.electron}`)
  if (lockRecovery !== undefined) console.log(lockRecovery)
  crashDumps = startCrashDumps({ crashReporter, app })
  const bannerAt = Date.now()
  startWindow = new StartWindow({
    electron: { BrowserWindow, ipcMain, screen, shell: electronShell, clipboard, nativeTheme, systemPreferences },
    // 〔保存日志…〕 on the start window's failure cards.
    saveAs: (win, name) => askPicker(win, { mode: 'save', title: tx('dialog.saveLog'), start: knownFolder('desktop'), name }),
    page: join(here, 'start', 'start.html'), preload: join(here, 'preload.cjs'), icon: windowIcon, material, devTools: !app.isPackaged,
    css: readFileSync(join(here, 'page-card.css'), 'utf8'),
    // On Windows the locale is known only once the app is ready.
    lang: () => langOf(app.getLocale()), motion: readStartFrame(frameFile).motion, effects: readStartFrame(frameFile).effects,
    version: app.getVersion(), program: [dirname(process.execPath), process.resourcesPath, app.getAppPath()], log: logs, mainWindow: () => mainWindow,
    savedBounds: savedMainBounds,
    onRetry: () => { retry().catch(fail) },
    onReload: () => {
      // Cancel pending recovery timers and stale deferred failures before reloading, and clear
      // the 10-minute escalation window while keeping triedSinceStable armed until stable.
      clearRecoveryTimers()
      prepareManualReload?.({ inStart: true })
      rendererRecovery?.resetWindow()
      reloadTeamView(mainWindow, error => startWindow.teamViewFailed(error, { cause: 'load' }))
    },
    // Closing the start window before the hand-off quits: there is no team window yet to stay in
    // the tray with.
    onClose: () => { app.quit() },
    // 「换个位置…」: a first start picks the place again; a later start moves the data there.
    onPick: () => {
      // The question about a shadowing plugin copy has to be answered first.
      if (asked === 'shadowed') return
      // On the import card and the cards of its own picker, the import picks the place itself.
      if (answering !== undefined && ['import', 'importSpace', 'rejected', 'picked'].includes(asked)) { answering('pick'); return }
      (startWindow.kind === 'later' ? moveFromStart() : changePlace()).catch(fail)
    },
    onAnswer: (value) => {
      if (answering !== undefined) { answering(value); return }
      (startWindow.kind === 'later' ? moveAnswer(value) : placeAnswer(value)).catch(fail)
    },
    onUpdate: (name) => { updateAct(name) },
    onImport: (name, value) => { importFlow?.act(name, value) },
    onRevealed: () => { chatgptGates.get(host)?.onRevealed() },
  })
  // A second launch shows the window that is showing: the start window until the hand-off
  // (also after a failed start), then the team window, built anew when it is gone.
  // Ignore probes once quitting (so an updating replacement does not focus a closing window)
  // and ignore subsequent retry probes from an updating handoff.
  app.on('second-instance', (_event, _argv, _cwd, additionalData) => {
    if (shell.isQuitting() || additionalData?.handoffRetry === true) return
    if (!startWindow.focus()) shell.open()
  })
  // An error that nothing caught would get Electron's own message box (start-window §7: nothing
  // native). Until the team window shows, the failure page says it; after that it is logged, and
  // the team goes on.
  process.on('uncaughtException', (error) => {
    if (startWindow.revealed || mainHadRenderer) {
      console.error(error)
      logs.flush()
    } else {
      void fail(error)
    }
  })
  app.on('child-process-gone', (_event, details) => {
    const { type, reason, exitCode } = details ?? {}
    if (reason === 'clean-exit') return
    console.warn(`DS Bot: child process gone (type=${type ?? 'unknown'} reason=${reason ?? 'unknown'} exitCode=${exitCode ?? 'unknown'})`)
    if (type !== 'GPU') return
    const win = mainWindow
    if (win === undefined || win.isDestroyed() || !win.isVisible() || win.isMinimized()) return
    // A restarted GPU process on macOS can drop the transparent vibrancy compositor layer.
    if (material === 'vibrancy') {
      win.setVibrancy?.('sidebar')
      win.setBackgroundColor?.('#00000000')
    }
    if (!win.webContents.isDestroyed()) win.webContents.invalidate?.()
  })
  let quitStop
  let quitLogs
  app.on('before-quit', (event) => {
    if (copying !== undefined) {
      // A copy is under way: it stops at a safe point, and the app goes on meanwhile.
      event.preventDefault()
      shell.cancelQuit()
      if (copyAbort.signal.aborted) return
      copyAbort.abort()
      void copying.finally(() => { copying = undefined; app.quit() })
      return
    }
    // The app is on its way out: the window may close for good.
    shell.beginQuit()
    if (stopped || host === undefined) return
    event.preventDefault()
    if (quitStop !== undefined) return
    // The Host is stopping (or about to stop): drain logs after it stops, then quit once.
    quitStop = (stopping ? (hostStop ?? Promise.resolve()) : stopHost())
      .then(() => quitLogs.drain())
      .finally(() => {
        quitStop = undefined
        app.quit()
      })
  })
  quitLogs = flushBeforeQuit(app, logs)
  const finishReady = async () => {
    startupStep('whenReady', bannerAt)
    const trayAt = Date.now()
    shell.install()
    startupStep('shell.install', trayAt)
    await start()
  }
  ;(readyAlready ? finishReady() : app.whenReady().then(finishReady)).catch(fail)
}

// A packaged app started through an 8.3 short path or a junction restarts once on the
// canonical path: the lock below and every path the Host sees then agree with the long
// form, and the profile patch layer stops mixing the two.
const canonical = app.isPackaged ? canonicalExecPath(process.execPath) : undefined
if (canonical !== undefined) {
  app.relaunch({ execPath: canonical, args: process.argv.slice(1) })
  app.exit(0)
} else {
  const handoff = detectUpdateHandoff({ argv: process.argv, userData: app.getPath('userData') })
  if (handoff === null) {
    if (!app.requestSingleInstanceLock()) {
      app.exit(0)
    } else {
      bootPrimaryInstance()
    }
  } else {
    // Verified on Electron 44.7.0: calling requestSingleInstanceLock() before ready when
    // the lock is held prevents app.whenReady() from resolving even if a later retry succeeds.
    // Waiting for whenReady() on update/relaunch handoffs keeps normal second instances
    // zero-delay while letting a replacement launch wait cleanly for the exiting predecessor
    // to release its lock (#3581).
    const lockAbort = new AbortController()
    const abortLockWait = () => { lockAbort.abort() }
    app.once('before-quit', abortLockWait)
    app.whenReady().then(async () => {
      const { maxWaitMs, retryIntervalMs } = resolveLockTiming(process.env)
      const lockResult = await acquireSingleInstanceLock({
        requestLock: attempt => app.requestSingleInstanceLock({
          handoff: handoff.reason,
          attempt,
          ...(attempt > 1 ? { handoffRetry: true } : {}),
        }),
        retry: true,
        backoff: true,
        maxWaitMs,
        retryIntervalMs,
        signal: lockAbort.signal,
      })
      app.off?.('before-quit', abortLockWait)
      if (!lockResult.acquired) {
        clearUpdateHandoffMarker(app.getPath('userData'))
        if (!lockResult.aborted) {
          const message = formatLockFailureDiagnostic({
            version: app.getVersion(),
            attempts: lockResult.attempts,
            elapsedMs: lockResult.elapsedMs,
            handoff,
          })
          const diagLog = new LogFile({ dir: join(app.getPath('userData'), 'logs') })
          diagLog.write('main', `${message}\n`)
          diagLog.flush()
          diagLog.close()
          console.error(message)
        }
        app.exit(0)
        return
      }
      const lockRecovery = lockResult.attempts > 1
        ? formatLockRecoveryLog({ attempts: lockResult.attempts, elapsedMs: lockResult.elapsedMs, handoff })
        : undefined
      bootPrimaryInstance({ readyAlready: true, lockRecovery })
    }).catch((error) => {
      app.off?.('before-quit', abortLockWait)
      const body = `DS Bot: update handoff startup failed: ${error instanceof Error ? error.stack || error.message : String(error)}\n`
      const targetLog = logs ?? new LogFile({ dir: join(app.getPath('userData'), 'logs') })
      targetLog.write('main', body)
      targetLog.flush()
      targetLog.close()
      console.error(error)
      app.releaseSingleInstanceLock?.()
      app.exit(1)
    })
  }
}

const startupStep = (step, since) => {
  console.log(`DS Bot: startup: ${step} took ${String(Date.now() - since)} ms`)
}

const isAbortedLoad = error => error?.code === 'ERR_ABORTED' || error?.errno === -3

function ensureChatGPT() {
  if (!chatgpt) {
    chatgpt = createChatGPTBridge({
      getSignIn: async () => {
        const since = Date.now()
        const signIn = await createChatGPTSignIn({
          userData: app.getPath('userData'),
          safeStorage,
          mockKeychain: process.platform === 'darwin' && Boolean(app.commandLine?.hasSwitch('use-mock-keychain')),
          fetch: routedFetch,
          onChange: status => host?.send({ type: 'chatgpt:changed', status }),
        })
        console.log(`DS Bot: chatgpt: signIn init took ${String(Date.now() - since)} ms`)
        return signIn
      },
      getRelay: async (signIn) => {
        const since = Date.now()
        const relay = await createChatGPTRelay({ signIn, fetch: routedFetch })
        console.log(`DS Bot: chatgpt: relay init took ${String(Date.now() - since)} ms`)
        return relay
      },
      openExternal: url => electronShell.openExternal(url),
    })
  }
  return chatgpt
}

function createChatGPTGate(child) {
  let open = false
  let cancelled = false
  let fallbackTimer
  let revealTimer
  const pending = []
  const clearTimers = () => {
    clearTimeout(fallbackTimer)
    clearTimeout(revealTimer)
    fallbackTimer = undefined
    revealTimer = undefined
  }
  const send = response => { if (!cancelled) child.send(response) }
  const release = () => {
    if (cancelled || open) return
    open = true
    clearTimers()
    const queued = pending.splice(0)
    if (queued.length === 0) return
    const bridge = ensureChatGPT()
    for (const message of queued) bridge.handle(message, send)
  }
  return {
    handle(message) {
      if (cancelled || typeof message?.id !== 'string' || !CHATGPT_METHODS.has(message.method)) return
      if (open || message.method !== 'chatgpt:status' || pending.length >= 32) {
        if (!open) release()
        ensureChatGPT().handle(message, send)
        return
      }
      // Defer background startup `chatgpt:status` past engine boot and splash handoff so
      // a synchronous macOS Keychain / `safeStorage.decryptString()` prompt never freezes startup.
      pending.push(message)
    },
    armFallback() {
      if (cancelled || open) return
      if (startWindow?.revealed) {
        revealTimer ??= setTimeout(release, 0)
        revealTimer.unref?.()
        return
      }
      if (fallbackTimer !== undefined) return
      fallbackTimer = setTimeout(release, chatgptStartupDeferMs())
      fallbackTimer.unref?.()
    },
    onRevealed() {
      if (cancelled || open) return
      revealTimer ??= setTimeout(release, 0)
      revealTimer.unref?.()
    },
    cancel() {
      cancelled = true
      clearTimers()
      pending.length = 0
    },
  }
}

function stopHost() {
  stopping = true
  chatgptGates.get(host)?.cancel()
  hostStop ??= (host?.stop() ?? Promise.resolve()).catch((error) => { console.error(error) }).finally(() => { stopped = true })
  return hostStop
}

// A throwaway run (DS_BOT_HOME) asks nothing and shows what a later start shows.
function startKind() {
  if (process.env.DS_BOT_HOME) return 'later'
  try {
    return readSavedLocations(locationsFile(app.getPath('userData'))) ? 'later' : 'first'
  } catch {
    // Let boot report a read error through the start window instead of treating it as a first run.
    return 'later'
  }
}

async function start() {
  const menuAt = Date.now()
  setMenu()
  nativeTheme.themeSource = readStartFrame(frameFile).themeSource
  // A packaged app has the icon in its bundle; Electron's own run shows Electron's.
  if (process.platform === 'darwin' && !app.isPackaged) app.dock?.setIcon(iconFile)
  startupStep('setMenu', menuAt)
  await prepare()
  run()
}

// What the boot needs; a retry after a failure here does what is still missing.
async function prepare() {
  // Open the start window first so nothing async (port checks, dynamic imports, or OS keychain
  // access) blocks the first paint (#2415, #2436). ChatGPT sign-in initializes lazily on first use.
  if (!cookieIsolationBound) {
    cookieIsolationBound = installHostCookieIsolation(session.defaultSession, () => origin)
  }
  const openAt = Date.now()
  startWindow.open(startKind())
  startupStep('startWindow.open', openAt)
  if (!webFetch) {
    webFetch = createWebFetchBridge({ BrowserWindow, session, configureSession: applySessionProxy, onProxyLogin: resolveProxyLogin })
  }
  const proxyWork = proxyBridge === undefined
    ? (async () => {
        const proxyAt = Date.now()
        proxyPrefs = readProxyPrefs(proxyPrefsFile())
        try {
          proxyBridge = await createProxyBridge({
            getPrefs: () => currentProxyPrefs(),
            resolveSystemProxy: url => session.defaultSession.resolveProxy(url),
            getEnvProxy: getCachedEnvProxy,
            log: console,
          })
          appFetch = proxyBridge.createFetch()
          updateFetch = proxyBridge.createFetch({ headersTimeoutMs: UPDATE_HEADERS_TIMEOUT_MS })
        } finally {
          await applyProxyToAllSessions().catch((error) => { console.error('DS Bot: proxy session setup failed:', error) })
        }
        startupStep('proxyBridge', proxyAt)
      })()
    : Promise.resolve()
  // Before the team window: its preload is told the Host's origin.
  const portWork = port === undefined
    ? (async () => {
        const portAt = Date.now()
        port = await hostPort(join(app.getPath('userData'), 'host-port.json'))
        origin = `http://127.0.0.1:${String(port)}`
        startupStep('hostPort', portAt)
        // The cookie watcher of installHostCookieIsolation only sees writes after it was
        // wired, and it is wired before the origin is known: sweep the Host jar once here
        // so a non-HttpOnly cookie planted before this build cannot persist (#4011).
        await sweepHostCookieJar(session.defaultSession, origin)
          .catch((error) => { console.error('DS Bot: Host cookie jar sweep failed:', error) })
      })()
    : Promise.resolve()
  const modulesWork = (modulesLoading ??= (async () => {
    const modulesAt = Date.now()
    await loadModules()
    startupStep('loadModules', modulesAt)
    const ipcAt = Date.now()
    handleIpc()
    startupStep('handleIpc', ipcAt)
  })().catch((error) => {
    modulesLoading = undefined
    throw error
  }))
  await Promise.all([proxyWork, portWork, modulesWork])
  // The team window is made once the start window has painted, already on its final rect, and
  // made again when it is gone for good (a cancelled shutdown kept the app without one), so
  // that the next engine has a window to load into.
  if (mainCreated === undefined || (await mainCreated, mainWindow === undefined)) mainCreated = startWindow.painted.then(createWindow)
}

async function loadModules() {
  const [browser, views, sources, cookies, cookieFiles, downloads, firstRun, hostProcess, imports, flows, moves, profile, updatesModule, macUpdaterModule, updatePrefsModule, boot, updater] = await Promise.all([
    import('./bot-browser.mjs'), import('./bot-views.mjs'), import('./browser-sources.mjs'), import('./cookie-import.mjs'),
    import('./cookie-parse.mjs'), import('./downloads.mjs'), import('./first-run.mjs'), import('./host-process.mjs'),
    import('./import.mjs'), import('./import-flow.mjs'), import('./move-data.mjs'), import('./profile.mjs'), import('./updates.mjs'),
    import('./mac-updater.mjs'), import('./update-prefs.mjs'), import('@deepseek-ai/dsh-app-boot'), import('electron-updater'),
  ])
  ;({ BotBrowserGuests, partitionOf } = browser)
  ;({ BotViews, isBotId, formatDiagnosticViews } = views)
  ;({ probeSource, importFromBrowser, launchBrowserForDebug, listSources, SAFARI_FULL_DISK_ACCESS_URL, safariContainerLibrary } = sources)
  ;({ applyCookies, applyImportToTargets, seedOriginsInPartition, CookieImports } = cookies)
  ;({ parseCookieFile } = cookieFiles)
  ;({ downloadSaver } = downloads)
  ;({ chooseLocations, defaultPlaces, lang, pickerLabels, pickRoot, programFolder, saveLocations, teamIn, teamsAt, tx } = firstRun)
  ;({ HostProcess } = hostProcess)
  ;({ copySessions, findTeam, importTeam, restoreSessions, teamInUse, teamSizes, userDshHome } = imports)
  ;({ ImportFlow } = flows)
  ;({ copyData, copyReason, moveProblem } = moves)
  ;({ BUNDLES, CHECK_PROFILE, INSTALL_ANCHOR, PROFILE, RETIRED_BUNDLES } = profile)
  ;({ watchReleases, watchUpdates, relaunchOptionsForApp, RELEASE_PAGE } = updatesModule)
  ;({ createMacUpdater, resolveMacAppBundle } = macUpdaterModule)
  ;({ defaultUpdateChannel, readUpdatePrefs, writeAutoUpdate, writeUpdateChannel, writeUpdatePrefs, normalizeUpdateChannel } = updatePrefsModule)
  ;({ getDshRuntimeVersion } = boot)
  electronUpdater = updater.default
  browserGuests = new BotBrowserGuests({
    session,
    origin: () => origin,
    devTools: !app.isPackaged,
    configureSession: applyGuestSessionProxy,
    onProxyLogin: resolveProxyLogin,
  })
  botViews = new BotViews({
    window: () => mainWindow, WebContentsView, guests: browserGuests, origin: () => origin, devTools: !app.isPackaged,
    statePath: join(app.getPath('userData'), 'bot-views.json'),
    onChange: state => { sendToMainFrame(mainWindow?.webContents, IPC.browserViewChanged, state) },
    onProxyLogin: resolveProxyLogin,
    onInputShortcut: (input) => {
      const id = matchForwardedShortcut(input, activeShortcuts, process.platform)
      if (id) {
        // Return keyboard focus from the child Bot WebContentsView to the app window so
        // opened palettes, settings, or the composer accept typing immediately.
        if (sendToMainFrame(mainWindow?.webContents, IPC.shortcut, id)) mainWindow?.webContents.focus?.()
        return true
      }
      const surfaceAction = matchBrowserViewSurfaceAction(input, process.platform)
      if (surfaceAction === 'close-active') {
        sendToMainFrame(mainWindow?.webContents, IPC.closeActive, { id: 0, fromBrowserView: true })
        return true
      }
      if (surfaceAction === 'reload-active') {
        sendToMainFrame(mainWindow?.webContents, IPC.reloadActive, { id: 0, fromBrowserView: true })
        return true
      }
      return false
    },
  })
  cookieImports = new CookieImports()
}

function run() {
  bootAbort = new AbortController()
  const mine = (attempt += 1)
  boot(mine).catch((error) => { if (mine === attempt) void fail(error) })
}

// The engine starts again after a failure or the 180 s question; the places stay. A first run's
// copy goes on to its end first: an engine started beside it would run on a half-copied team.
async function retry() {
  const mine = (attempt += 1)
  forgetHost()
  failed = false
  proposed = undefined
  restarting = true
  try {
    await copying?.catch(() => {})
    if (copyAbort.signal.aborted || stopping || mine !== attempt) return
    await stopOld()
    if (stopping || mine !== attempt) return
    await prepare()
  } finally {
    restarting = false
  }
  if (!stopping && mine === attempt) run()
}

// The handshake of the Host that goes: a window rebuilt before the next engine answers must not
// load against a Host that is stopped, nor take its cookie for the new one's.
function forgetHost() {
  clearRecoveryTimers()
  chatgptGates.get(host)?.cancel()
  clearRecoveryState?.()
  stopReloadWatch?.()
  stopReloadWatch = undefined
  hostReady = false
  bootstrap = undefined
}

// The Host stays known while it stops, so that a quit meanwhile waits for it.
async function stopOld(options) {
  const old = host
  if (old === undefined) return
  chatgptGates.get(old)?.cancel()
  await old.stop(options).catch((error) => { console.error(error) })
  if (host === old) host = undefined
}

// The dialogs of the first run belong to the start window and stop its clock.
const ui = () => ({ owner: () => startWindow.owner(), asking: answer => startWindow.asking(answer), pick: request => askPicker(startWindow.owner(), request) })

/**
 * A card on the start page that waits for the user, in place of a message box: the value of the
 * button they click. 'settled' when `settle` comes first (what the card waited for happened by
 * itself); undefined when the card cannot show, the app quits, or the failure page takes its
 * place. The card stays up for the caller to replace or take away.
 * @param {{ kind: string }} card @param {{ signal?: AbortSignal, settle?: Promise<unknown> }} [options]
 * @returns {Promise<string | undefined>}
 */
function askCard(card, { signal, settle } = {}) {
  answering?.(undefined)
  return new Promise((resolve) => {
    const done = (value) => {
      if (answering !== done) return
      answering = undefined
      asked = undefined
      signal?.removeEventListener('abort', gone)
      resolve(value)
    }
    const gone = () => { done(undefined) }
    answering = done
    asked = card.kind
    if (signal?.aborted || !startWindow.card(card)) { gone(); return }
    signal?.addEventListener('abort', gone, { once: true })
    void settle?.then(() => { done('settled') }, gone)
  })
}

/** Resolves once `check` holds, looking every 2 s, or never once `signal` stops it. */
async function until(check, signal) {
  while (!signal.aborted && !check()) await sleep(2000, undefined, { signal }).catch(() => {})
  if (signal.aborted) await new Promise(() => {})
}

// The data folder (with the first run's question on a first start), the engine, then the team
// view in the hidden team window.
async function boot(mine) {
  if (places === undefined) {
    const first = startWindow.kind === 'first'
    if (first) {
      const teams = teamsAt()
      startWindow.explain(explainOf(teams))
      // A reinstall goes on with its data where it is; a new or copied team can still move.
      if (teams.team === undefined) tellPlace(defaultPlaces().dataDir)
    }
    const where = chooseLocations()
    setPlaces({ dataDir: where.dataDir, workspace: where.workspace })
    importOffer = where.offer
    if (first) startWindow.explain(explainOf({ offered: importOffer !== undefined, team: teamIn(where.dataDir) }))
    else if (importOffer === undefined) tellLowSpace(where.freeAtStart)
  }
  // Also the check that the data folder can be written.
  mkdirSync(profileDir(), { recursive: true })
  startWindow.done('data')
  const engine = await startEngine(mine)
  if (engine === undefined || mine !== attempt) return
  startWindow.done('engine')
  chatgptGates.get(host)?.armFallback()
  await mainCreated
  if (mine !== attempt || mainWindow === undefined) return
  startWindow.teamLoading()
  // The launch URL trades its token for the Host's cookie and goes on to the page. The cookie
  // is there once that load came through. The token is good for one browser only: it is spent
  // as soon as a window carries it. Each engine has a token of its own.
  const win = mainWindow
  launchUrl = engine.url
  tokenSpent = true
  hostReady = false
  bootstrap = win.loadURL(engine.url).then(() => {
    if (mine === attempt) hostReady = true
    return true
  }).catch((error) => {
    if (mine === attempt && !stopping && !isAbortedLoad(error)) startWindow.teamViewFailed(error)
    return false
  })
}

function setPlaces(next) {
  places = next
  const root = currentRootOf(places.dataDir, places.workspace)
  made = { dataDir: !existsSync(places.dataDir), workspace: places.workspace !== undefined && !existsSync(places.workspace), root: root !== undefined && !existsSync(root) }
}

// The line on the start page that says where the data goes and how much room is left, and the
// short drive's note for the first 10 s, both only on a short drive (start-window §2, §4).
function tellPlace(dataDir) {
  const free = freeSpace(dataDir)
  const drive = driveOf(dataDir)
  const short = drive !== undefined && free !== undefined && free < SHORT_DRIVE_BYTES
  // The page has no words while the start goes well: the line shows only when room runs short.
  startWindow.place(short ? placeOf(dataDir, { free, lang: lang() }) : undefined)
  startWindow.hint(short ? { drive, free: formatBytes(free, lang()) } : undefined)
}

// A later start shows the line again once the drive is down to a fifth of the free space it had
// when the data went there (start-window §5). Places saved before that was kept keep it from
// now on; a failed write costs only the line.
function tellLowSpace(freeAtStart) {
  if (process.env.DS_BOT_HOME) return
  if (freeAtStart === undefined) {
    try {
      saveLocations(places)
    } catch (error) {
      console.error(error)
    }
    return
  }
  const free = freeSpace(places.dataDir)
  if (runningLow(free, freeAtStart)) startWindow.place(placeOf(places.dataDir, { free, lang: lang() }))
}

// 「换个位置…」 on the start page and 〔重新选〕 on its cards: the system picker, then the root rule
// (windows-onboarding §3, 一个位置). The root is used at once when it is the folder picked; a
// layer the app added is confirmed on the 「会放在…」 card; a place that cannot be used says why.
// A cancelled picker leaves things as they were: the line, or the card it came from. Not during
// the first run's copy, whose team would be left behind.
async function changePlace() {
  if (startWindow.kind !== 'first' || places === undefined || copying !== undefined || picking || restarting || stopping || failed) return
  picking = true
  try {
    // One wait for the picker and what follows it: a team view that becomes ready meanwhile
    // hands over only once the start knows where it goes on.
    await startWindow.asking(pickAndPlace())
  } finally {
    picking = false
  }
}

// A cancelled picker, or the place the data is in now, is no change: the line stays, and a card
// that led here goes, since the start goes on where it was.
async function pickAndPlace() {
  const picked = await pickRoot(pickFrom(places.dataDir), copyAbort.signal, ui())
  if (stopping || startWindow.owner() === undefined) return
  const root = picked === undefined ? { same: true } : rootOf(picked, { dshHome: userDshHome(), program: app.isPackaged ? programFolder() : undefined, current: places })
  if (root.same) {
    proposed = undefined
    startWindow.card(undefined)
    return
  }
  if (root.reason !== undefined) {
    console.log(`DS Bot: the place ${root.at} cannot be used (${root.reason})`)
    proposed = undefined
    startWindow.card({ kind: 'rejected', reason: root.reason, path: root.at })
    return
  }
  if (root.added) {
    proposed = root
    startWindow.card({ kind: 'picked', path: root.root })
    return
  }
  await startOver(root)
}

async function placeAnswer(value) {
  if (value !== 'use' || proposed === undefined || picking || restarting) return
  const root = proposed
  proposed = undefined
  await startOver(root)
}

// The start begins again in the root R (start-window §7): the whale sinks at once, the engine
// that may be up on the default folder stops, what this start made there goes, and the boot runs
// again. The places are saved at once: the import question has been answered by now.
async function startOver(root) {
  bootAbort.abort()
  const mine = (attempt += 1)
  forgetHost()
  failed = false
  proposed = undefined
  restarting = true
  try {
    // restart() also takes the card away, without letting a held hand-off of the old engine go;
    // the line names the new place from here on. The Host on the old folder is ended at once:
    // neither its boot nor an orderly shutdown of a folder about to go is of any use, and either
    // would keep the whale under water for up to 10 s.
    startWindow.restart()
    tellPlace(root.dataDir)
    await stopOld({ now: true })
    if (stopping || mine !== attempt) return
    await removeMade()
    if (stopping || mine !== attempt) return
    setPlaces({ dataDir: root.dataDir, workspace: root.workspace })
    saveLocations(places)
    console.log(`DS Bot: the data goes to ${places.dataDir}`)
  } finally {
    restarting = false
  }
  run()
}

// What this start made at the place it leaves: the data folder it created (the engine may have
// put a blank team there), the team workspace while nothing has been written into it, and the
// root above them once it is empty.
async function removeMade() {
  const gone = []
  if (made.dataDir && existsSync(places.dataDir)) gone.push(places.dataDir)
  if (made.workspace && existsSync(places.workspace) && isEmptyTree(places.workspace)) gone.push(places.workspace)
  for (const folder of gone) await rm(folder, { recursive: true, force: true, maxRetries: 5 }).catch((error) => { console.error(error) })
  const root = currentRootOf(places.dataDir, places.workspace)
  if (made.root && root !== undefined && existsSync(root) && isEmptyTree(root)) await rm(root, { recursive: true, force: true, maxRetries: 5 }).catch((error) => { console.error(error) })
}

const profileDir = () => join(places.dataDir, 'profiles', PROFILE)
const pnpmEntry = () => join(app.getAppPath(), 'node_modules', 'pnpm', 'bin', 'pnpm.mjs')
const runtimeDir = () => app.isPackaged ? process.resourcesPath : join(here, '..', 'build', 'runtime')
const hostOutput = (stream, chunk) => {
  logs.write('engine', chunk)
  rawOutput[stream](/token=|(?::\/\/[^/\s"'<>@]+@)/iu.test(chunk) ? logs.redact(chunk) : chunk)
}

function dshTelemetryEnv(dataDir) {
  const out = {}
  if (process.env.DSH_TELEMETRY_DISABLED === undefined) {
    let feedbackEnabled = false
    try {
      const saved = JSON.parse(readFileSync(join(dataDir, 'bot', 'telemetry.json'), 'utf8'))
      feedbackEnabled = saved?.dshFeedbackTelemetry === true
    } catch { /* default off until the user explicitly opts in */ }
    if (!feedbackEnabled) out.DSH_TELEMETRY_DISABLED = '1'
  }
  return out
}

function newHost() {
  // A Host of an attempt that a retry has replaced no longer stands for the start.
  const mine = attempt
  const baseEnv = { ...process.env, ...dshTelemetryEnv(places.dataDir), DSH_HOME: places.dataDir, DS_BOT_PORT: String(port), DS_BOT_APP: '1', DS_BOT_APP_VERSION: app.getVersion(), DS_BOT_UI_DIR: join(here, '..', 'ui', 'dist'), DS_BOT_USER_DSH_HOME: userDshHome(), DS_BOT_APP_USER_DATA: app.getPath('userData'), DS_BOT_RUNTIME_DIR: runtimeDir(), ...(app.isPackaged && process.platform === 'darwin' ? { DS_BOT_COMPUTER_HELPER_HOME: join(app.getPath('userData'), 'computer-use') } : {}), ...(places.workspace ? { DS_BOT_WORKSPACE: places.workspace } : {}) }
  const env = proxyBridge ? proxyBridge.applyHostEnv(baseEnv) : baseEnv
  const child = new HostProcess({
    entry: join(here, 'host.mjs'),
    cwd: profileDir(),
    env,
    pnpm: pnpmEntry(),
    onFailure: (error) => { if (mine === attempt) void fail(error) },
    output: hostOutput,
    redactOutput: false,
  })
  const chatgptGate = createChatGPTGate(child)
  chatgptGates.set(child, chatgptGate)
  child.onMessage(message => {
    if (message?.type === 'ds-bot:chatgpt') chatgptGate.handle(message)
    webFetch?.handle(message, response => child.send(response))
  })
  return child
}

// A failed check is not a failed start: start() rejects, and the copy goes on unchecked.
function newCheck(home, list) {
  const cwd = join(home, 'profiles', CHECK_PROFILE)
  mkdirSync(cwd, { recursive: true })
  return new HostProcess({ entry: join(here, 'host.mjs'), cwd, env: { ...process.env, DSH_HOME: home, DS_BOT_PORT: '0', DS_BOT_CHECK: list, DS_BOT_RUNTIME_DIR: runtimeDir() }, pnpm: pnpmEntry(), onFailure: () => {}, output: hostOutput, redactOutput: false })
}

/**
 * @returns {Promise<{ url: string } | undefined>} the Host's launch URL; none when the app quits
 *   during the copy, or when a retry during the copy starts the engine itself
 */
async function startEngine(mine) {
  let warm
  if (importOffer !== undefined) {
    const imported = await importStep(mine)
    if (imported === undefined || mine !== attempt) return undefined
    warm = imported.warm
  }
  // Not during the import, which a restart would cut short; before the Host, so that an
  // update can still come when this version's Host does not start.
  if (!updatesStarted) {
    updatesStarted = true
    updates = startUpdates()
    updates?.subscribe((state) => { sendToMainFrame(mainWindow?.webContents, IPC.appUpdateChanged, state) })

  }
  // Before a new Host, which reads the Sessions; the engine warmed on an import that was not
  // taken has nothing left out.
  if (warm === undefined) {
    await restoreSessions(places.dataDir).then(({ copied, newer }) => {
      if (copied.length > 0) console.log(`DS Bot: copied ${copied.join(', ')}, which the import left out`)
      if (newer.length > 0) console.warn(`DS Bot: this DSH cannot read ${newer.join(', ')}, which the import left out`)
    }, (error) => { console.error('DS Bot: the Sessions the import left out were not copied:', error) })
  }
  if (!shadowedAsked) {
    const { formatShadowedNames, removeShadowed, shadowedBundles } = await import('./profile-shadow.mjs')
    const runtimeVersion = (() => { try { return getDshRuntimeVersion?.() } catch { return undefined } })()
    const shadowed = shadowedBundles(profileDir(), BUNDLES, {
      retiredNames: RETIRED_BUNDLES,
      installAnchor: INSTALL_ANCHOR,
      runtimeVersion,
    })
    if (shadowed.length > 0 && mine === attempt) {
      const fullNames = shadowed.map(({ name, version }) => `${name} ${version}`).join(', ')
      const names = formatShadowedNames(shadowed)
      console.warn(`DS Bot: the profile carries its own ${fullNames}, which shadows the bundled copy`)
      if (await askCard({ kind: 'shadowed', names }) === 'remove' && mine === attempt) {
        // A failed removal stops the start with the reason, and the next try asks again.
        await removeShadowed(profileDir(), shadowed.map(entry => entry.name)).catch((error) => {
          throw new Error(`Could not remove ${names} from the profile: ${error?.message ?? error}`, { cause: error })
        })
      }
    }
    shadowedAsked = true
  }
  host = warm?.host ?? newHost()
  host.onMessage(message => {
    if (message?.type !== 'ds-bot:browser-endpoint' || typeof message.id !== 'string' || !isBotId(message.botId)) return
    const downloadRoots = message.downloadRoots
    if (!Array.isArray(downloadRoots) || downloadRoots.length > 4 || !Array.from(downloadRoots).every(root => typeof root === 'string' && isAbsolute(root))) {
      host?.send({ type: 'ds-bot:browser-endpoint-response', id: message.id, error: 'Could not create the browser endpoint.' })
      return
    }
    void botViews.endpoint(message.botId, { downloadRoots }).then(url => {
      host?.send({ type: 'ds-bot:browser-endpoint-response', id: message.id, url })
    }).catch(() => host?.send({ type: 'ds-bot:browser-endpoint-response', id: message.id, error: 'Could not create the browser endpoint.' }))
  })
  const engine = await (warm?.up ?? host.start())
  // The copying card stays on 「启动团队」 until the engine of the copied team is up.
  if (mine === attempt) startWindow.card(undefined)
  return engine
}

// The import card while the engine warms up on the new data location (windows-onboarding §4,
// start-window §6). The places are saved once the card has its answer. Undefined when this start
// gives way (a quit, another place, the failure page); else the engine that warmed up, when the
// start goes on with it: 〔先不复制〕 takes it as it is, without a restart.
async function importStep(mine) {
  const offer = importOffer
  const where = { ...places }
  const signal = AbortSignal.any([copyAbort.signal, bootAbort.signal])
  const warm = newHost()
  host = warm
  let warmStopped = false
  const up = warm.start()
  // The engine's arc fills once it is up and the import's has filled; the team's waits for the answer.
  up.then(() => { if (mine === attempt && !warmStopped) startWindow.done('engine') }, () => {})
  const sizes = await teamSizes(offer.from, offer.team).catch((error) => { console.error(error); return { sessions: 0 } })
  let result
  for (;;) {
    if (signal.aborted || mine !== attempt) return undefined
    const flow = new ImportFlow({
      offer: { from: offer.from, bots: offer.bots, rooms: offer.rooms, names: botNames(offer.team), sessions: sizes.sessions, sizes, profiles: offer.profiles },
      ask: (card, options) => askCard(card, { signal, ...options }),
      show: (card) => { startWindow.card(card) },
      room: () => ({ free: freeSpace(where.dataDir), drive: driveOf(where.dataDir) }),
      inUse: () => teamInUse(offer.from),
      until,
      check: (checkSignal, onProgress) => checkTeam(where, checkSignal, onProgress),
      // The copy goes into the data location that the engine has started on once, and with the
      // engine stopped.
      warmed: async () => {
        await up
        warmStopped = true
        chatgptGates.get(warm)?.cancel()
        await warm.stop()
        if (host === warm) host = undefined
        if (mine === attempt) startWindow.engineDown()
      },
      copy: options => importTeam({ from: offer.from, to: where.dataDir, workspace: where.workspace, dsh: getDshRuntimeVersion(), currentVersion: app.getVersion(), ...options }),
      reasonOf: copyReason,
      progress: setProgress,
      lang: lang(),
      signal,
    })
    importFlow = flow
    // The card's and the copy's time is not the engine's: the start's clock stands still, and
    // the 180 s question with it.
    copying = startWindow.asking(flow.run())
    try {
      result = await copying
    } finally {
      copying = undefined
      importFlow = undefined
    }
    if (result.outcome !== 'pick') break
    if (await importElsewhere(signal)) return undefined
  }
  if (result.outcome === 'gone' || signal.aborted || mine !== attempt) return undefined
  importOffer = undefined
  saveLocations(where)
  if (result.outcome === 'copied') {
    startWindow.done('import')
    const { summary } = result
    console.log(`DS Bot: copied ${String(summary.bots)} Bots and ${String(summary.sessions)} Sessions from ${summary.from}`)
    // The team lives here now; moving it is Settings' job (the data move).
    startWindow.place(undefined)
    return {}
  }
  startWindow.card(undefined)
  return { warm: warmStopped ? undefined : { host: warm, up } }
}

const botNames = team => Object.values(team.bots ?? {}).map(bot => bot?.name).filter(name => typeof name === 'string' && name !== '')

// 〔选择其他位置…〕 on the import's space card, or 「换个位置…」 while the import card is up: the
// picker and the root rule as for 「换个位置…」 (changePlace), asked on cards that this import
// waits for. True once the start begins again in the new root; false to go back to the import
// card.
async function importElsewhere(signal) {
  for (;;) {
    const picked = await pickRoot(pickFrom(places.dataDir), signal, ui())
    if (signal.aborted || picked === undefined) return false
    const root = rootOf(picked, { dshHome: userDshHome(), program: app.isPackaged ? programFolder() : undefined, current: places })
    if (root.same) return false
    if (root.reason !== undefined) {
      console.log(`DS Bot: the place ${root.at} cannot be used (${root.reason})`)
      if (await askCard({ kind: 'rejected', reason: root.reason, path: root.at }, { signal }) === 'pick') continue
      return false
    }
    if (root.added) {
      const answer = await askCard({ kind: 'picked', path: root.root }, { signal })
      if (answer === 'pick') continue
      if (answer !== 'use') return false
    }
    await startOver(root)
    return true
  }
}

const mainWindowState = {
  get window() { return mainWindow },
  get ready() { return mainReady },
  get hadRenderer() { return mainHadRenderer },
  get hostReady() { return hostReady },
  get trayReloadAsk() { return trayReloadAsk },
  get origin() { return origin },
  get cookieIsolationBound() { return cookieIsolationBound },
  set cookieIsolationBound(value) { cookieIsolationBound = value },
  get mediaPermissionsBound() { return mediaPermissionsBound },
  set mediaPermissionsBound(value) { mediaPermissionsBound = value },
  get downloadsBound() { return downloadsBound },
  set downloadsBound(value) { downloadsBound = value },
  isRecoveryAllowed: () => (hostReady || bootstrap !== undefined) && !failed && !stopping && !relaunching && copying === undefined,
  bind(win) {
    mainWindow = win
    mainReady = false
    mainHadRenderer = false
    clearRecoveryTimers()
  },
  clear(win) {
    if (mainWindow !== win) return false
    mainWindow = undefined
    mainReady = false
    mainHadRenderer = false
    clearRecoveryTimers()
    rendererRecovery = undefined
    showPendingRecoveryFailure = undefined
    clearRecoveryState = undefined
    prepareManualReload = undefined
    reloadFromTray = undefined
    stopReloadWatch?.()
    stopReloadWatch = undefined
    return true
  },
  markReady(report) {
    if (!mainReady) rendererRecovery?.markReady()
    mainReady = true
    mainHadRenderer = true
    clearRecoveryState?.()
    startWindow.ready(report)
  },
  markNavigating() {
    mainReady = false
  },
  markRendererGone() {
    mainReady = false
    stopReloadWatch?.()
    stopReloadWatch = undefined
  },
  setRendererRecovery(recovery) { rendererRecovery = recovery },
  setRecoveryTimer(timer) { mainRecoveryTimer = timer },
  clearRecoveryTimer() { clearTimeout(mainRecoveryTimer); mainRecoveryTimer = undefined },
  setRecoveryBackoffTimer(timer) { recoveryBackoffTimer = timer },
  clearRecoveryBackoffTimer() { clearTimeout(recoveryBackoffTimer); recoveryBackoffTimer = undefined },
  setRecoveryRetryTimer(timer) { recoveryRetryTimer = timer },
  clearRecoveryRetryTimer() { clearTimeout(recoveryRetryTimer); recoveryRetryTimer = undefined },
  clearRecoveryTimers,
  setRecoveryHooks({ showPendingFailure, clearState, prepareManualReload: prepareReload, reload }) {
    showPendingRecoveryFailure = showPendingFailure
    clearRecoveryState = clearState
    prepareManualReload = prepareReload
    reloadFromTray = reload
  },
  clearTrayReloadAsk() { trayReloadAsk = undefined },
}

function registerIpcOnce(key, register) {
  if (registeredIpcModules.has(key)) return
  register()
  registeredIpcModules.add(key)
}

function handleIpc() {
  // A throwaway run (DS_BOT_HOME) keeps its folders where it was told.
  const fixed = Boolean(process.env.DS_BOT_HOME)

  registerIpcOnce('shell', () => registerShellIpc({
    electron: {
      app,
      BrowserWindow,
      ipcMain,
      nativeTheme,
      Notification,
      powerMonitor,
      screen,
      shell: electronShell,
      systemPreferences,
    },
    config: { IPC, here, frameFile, fixed, preferredSystemLanguage },
    window: {
      state: mainWindowState,
      fromWindow,
      assertWindow,
      sendToMainFrame,
      deliverToMain,
      toFront,
      getStartWindow: () => startWindow,
      flushPendingMainAction,
      clearPendingMainAction: () => { pendingMainAction = undefined },
    },
    appShell: {
      shell,
      cards,
      pendingCloseActions,
      pendingReloadActions,
      settleMenuAction,
      setActiveShortcuts: (next) => { activeShortcuts = next },
      getBotViews: () => botViews,
      getLogs: () => logs,
    },
    storage: {
      moveData,
      getPlaces: () => places,
      setPlaces: (next) => { places = next },
      saveLocations: (next) => { saveLocations(next) },
    },
  }))

  registerIpcOnce('browser-views', () => registerBrowserViewsIpc({
    IPC,
    ipcMain,
    assertWindow,
    getBrowserGuests: () => browserGuests,
    getBotViews: () => botViews,
  }))

  registerIpcOnce('cookie-import', () => registerCookieImportIpc({
    IPC,
    BrowserWindow,
    ipcMain,
    session,
    electronShell,
    assertWindow,
    askPicker,
    knownFolder,
    getMainWindow: () => mainWindow,
    getCookieImports: () => cookieImports,
    getImportTools: () => ({
      listSources,
      probeSource,
      safariContainerLibrary,
      parseCookieFile,
      launchBrowserForDebug,
      SAFARI_FULL_DISK_ACCESS_URL,
      importFromBrowser,
      applyImportToTargets,
      partitionOf,
      applyCookies,
      seedOriginsInPartition,
    }),
    tx: (...args) => tx(...args),
  }))

  registerIpcOnce('updates-proxy', () => registerUpdatesProxyIpc({
    IPC,
    ipcMain,
    electronShell,
    assertWindow,
    getUpdates: () => updates,
    getUpdateTools: () => ({ writeAutoUpdate, writeUpdateChannel, normalizeUpdateChannel }),
    updatePrefsFile,
    restartPrompt,
    downloadPrompt,
    currentProxyPrefs,
    proxyPrefsFile,
    setProxyPrefs: (saved) => { proxyPrefs = saved },
    applyProxyToAllSessions,
  }))

  registerIpcOnce('workspace-media', () => registerWorkspaceMediaIpc({
    IPC,
    app,
    clipboard,
    ipcMain,
    nativeImage,
    iconFile,
    fromWindow,
    assertWindow,
    askPicker,
    knownFolder,
    getMainWindow: () => mainWindow,
    getHost: () => host,
    tx: (...args) => tx(...args),
  }))
}

// The window that a dialog belongs to: the start window while it shows, then the team window.
const owner = () => startWindow.owner() ?? mainWindow
const setProgress = (value) => { owner()?.setProgressBar(value) }

// Before the copy, the app's own DSH reads every chat of the team once, in a DSH home of its own
// so that nothing of the check stays in the data: a newer DSH can write records that this one
// refuses while the log format stays the same. The number of chats it cannot read; a check that
// fails lets the copy go on unchecked. `onProgress` counts the chats copied for it.
async function checkTeam(where, signal, onProgress) {
  // A run that was killed can leave its temporary check home behind.
  for (const name of readdirSync(where.dataDir).filter(entry => /^\.import-check-\d+$/u.test(entry))) {
    await rm(join(where.dataDir, name), { recursive: true, force: true }).catch((error) => { console.error(error) })
  }
  const home = join(where.dataDir, `.import-check-${String(Date.now())}`)
  try {
    const found = findTeam(importOffer?.from ?? userDshHome())
    const ids = found === undefined ? [] : await copySessions(found.from, found.team, home, signal, onProgress)
    if (ids.length === 0) return 0
    const list = join(home, 'check.json')
    writeFileSync(list, JSON.stringify(ids))
    const check = newCheck(home, list)
    const stop = () => { void check.stop() }
    signal.addEventListener('abort', stop, { once: true })
    try {
      signal.throwIfAborted()
      const { unreadable } = await check.start()
      if (unreadable.length > 0) console.warn(`DS Bot: this DSH cannot read ${unreadable.join(', ')}`)
      return unreadable.length
    } finally {
      signal.removeEventListener('abort', stop)
      await check.stop()
    }
  } catch (error) {
    if (!signal.aborted) console.error('DS Bot: the chats were not checked before the copy:', error)
    return 0
  } finally {
    await rm(home, { recursive: true, force: true, maxRetries: 5 }).catch((error) => { console.error(error) })
  }
}

// The data moves as a copy while the Host is stopped, and the app starts again on the new
// folder; after a failed copy it starts again on the old one. The old folder stays.
async function moveData(workspace) {
  if (copying !== undefined || stopping || mainWindow === undefined) return false
  const to = await askMove(workspace)
  if (to === undefined) return false
  await runMove(to, workspace)
  return true
}

// 〔换个位置…〕 on a later start's place line (start-window §5): the same move, asked on the start
// page's cards instead of message boxes. Only the folder picker is a system window; while it or
// a card is open, the clock stands still and the hand-off waits.
async function moveFromStart() {
  if (startWindow.kind !== 'later' || places === undefined || copying !== undefined || picking || restarting || stopping || failed) return
  picking = true
  try {
    await startWindow.asking(pickMove())
  } finally {
    picking = false
  }
}

// 「这里放不了」 with the reason, or 「搬到这个文件夹？」. A cancelled picker is no change: the card
// that led here goes, and the start goes on.
async function pickMove() {
  const picked = await askPicker(owner(), { mode: 'folder', title: tx('dialog.pickMove'), start: dirname(places.dataDir) })
  if (stopping || startWindow.owner() === undefined) return
  moveTo = undefined
  if (picked === undefined) {
    startWindow.card(undefined)
    return
  }
  moveCard(resolve(picked))
}

function moveCard(to) {
  const reason = moveReason(to)
  if (reason !== undefined) {
    console.log(`DS Bot: the data cannot move to ${to} (${reason})`)
    startWindow.card({ kind: 'rejected', reason, path: to })
    return
  }
  moveTo = to
  startWindow.card({ kind: 'move', path: to, dataDir: places.dataDir })
}

// A folder the checks cannot read counts as one without permission, as on a first start.
function moveReason(to, workspace = places.workspace) {
  try {
    const problem = moveProblemOf(to, workspace)
    return problem === undefined ? undefined : MOVE_REASONS[problem]
  } catch (error) {
    console.error(error)
    return 'permission'
  }
}

// 〔移动并重启〕 checks the folder again (the team workspace can move while the card is open);
// then the start window becomes the move's before a hand-off that waited can go, and the boot it
// showed gives way. 〔取消〕 goes back to the start.
async function moveAnswer(value) {
  if (startWindow.kind !== 'later' || moveTo === undefined || picking || copying !== undefined || stopping || failed) return
  const to = moveTo
  moveTo = undefined
  if (value !== 'move') {
    startWindow.card(undefined)
    return
  }
  if (moveReason(to) !== undefined) {
    moveCard(to)
    return
  }
  attempt += 1
  forgetHost()
  startWindow.moving()
  await runMove(to, places.workspace)
}

// The folder picker, the checks and the question of a move from Settings: the folder, or none.
// The picker, the question and a refusal are all on the team window's page.
async function askMove(workspace) {
  const picked = await askPicker(owner(), { mode: 'folder', title: tx('dialog.pickMove'), start: dirname(places.dataDir) })
  if (picked === undefined) return undefined
  const to = resolve(picked)
  if (await moveRefused(to, workspace)) return undefined
  const answer = await askInWindow({ message: tx('dialog.move.confirm', { to }), detail: tx('dialog.move.detail', { from: places.dataDir }), buttons: [{ label: tx('btn.move'), primary: true }, { label: tx('btn.cancel') }], cancel: 1 })
  if (answer !== 0 || stopping || await moveRefused(to, workspace)) return undefined
  return to
}

// The team workspace can move while a dialog is open; the window tells the latest one.
function moveProblemOf(to, workspace) {
  const dshHome = userDshHome()
  for (const current of new Set([workspace, places.workspace])) {
    const problem = moveProblem({ from: places.dataDir, to, workspace: current, dshHome, program: app.isPackaged ? programFolder() : undefined })
    if (problem !== undefined) return problem
  }
  return undefined
}

async function moveRefused(to, workspace) {
  const problem = moveProblemOf(to, workspace)
  if (problem === undefined) return false
  await askInWindow({ message: problem === 'dsh' ? tx('dialog.move.inDsh', { home: userDshHome() }) : tx(MOVE_PROBLEMS[problem]), buttons: [{ label: tx('btn.ok'), primary: true }], cancel: 0 })
  return true
}

// Self-relaunch after data migration or an aborted update install. Disarm any pending
// quit-install synchronously before app.quit() so electron-updater does not unlink/replace a
// versioned Linux AppImage (or spawn a Windows installer) while Electron relaunches. On Linux
// AppImage, bare app.relaunch() spawns process.execPath inside the ephemeral FUSE mount
// (/tmp/.mount_...) that unmounts on quit, so relaunchOptionsForApp() redirects execPath to
// the persistent $APPIMAGE path.
function relaunchApp() {
  relaunching = true
  updates?.disarmQuitInstall?.()
  writeUpdateHandoffMarker(app.getPath('userData'), { reason: 'relaunch' })
  const options = relaunchOptionsForApp()
  if (options !== undefined) app.relaunch(options)
  else app.relaunch()
}

// The move itself, on the start window's moving page. What keeps it from going through is said on
// a card there, 「没有搬成」, and the app starts again on the old folder: a folder that cannot be
// used after all, another DSH on the data (the move goes on by itself once it is closed), a copy
// that failed (〔重试〕 copies again). Quitting meanwhile stops it without a new start.
async function runMove(to, workspace) {
  const signal = copyAbort.signal
  copying = (async () => {
    // The settings go away first, so that nothing moves the team workspace from here on; the
    // start window shows the move meanwhile.
    void mainWindow?.loadURL('about:blank').catch(() => {})
    mainWindow?.hide()
    startWindow.open('moving')
    await stopHost()
    const from = places.dataDir
    const stay = { kind: 'moveFailed', dataDir: from }
    // The app may have heard of a team workspace change while the Host stopped.
    const reason = moveReason(to, workspace)
    if (reason !== undefined) {
      await askCard({ ...stay, why: 'place', place: reason, path: to }, { signal })
      if (!signal.aborted) relaunchApp()
      return
    }
    // Another DSH on the same data would go on writing while the copy is made.
    if (teamInUse(from)) {
      const free = new AbortController()
      const answer = await askCard({ ...stay, why: 'inUse' }, { signal, settle: until(() => !teamInUse(from), free.signal) })
      free.abort()
      if (answer !== 'settled') {
        if (!signal.aborted) relaunchApp()
        return
      }
      startWindow.card(undefined)
    }
    for (;;) {
      setProgress(2)
      try {
        await copyData(from, to, signal)
        try {
          saveLocations({ dataDir: to, workspace: places.workspace ?? workspace })
        } catch (error) {
          // Unused, the copy would only keep the folder from being chosen again.
          await rm(to, { recursive: true, force: true, maxRetries: 5 }).catch((failure) => { console.error(failure) })
          throw error
        }
        break
      } catch (error) {
        if (signal.aborted) return
        console.error(error)
        setProgress(-1)
        const message = error instanceof Error ? error.message : String(error)
        const answer = await askCard({ ...stay, why: 'copy', reason: copyReason(error), log: message.split('\n') }, { signal })
        if (signal.aborted) return
        if (answer !== 'retry') break
        startWindow.card(undefined)
      } finally {
        setProgress(-1)
      }
    }
    relaunchApp()
  })()
  await copying
  copying = undefined
  app.quit()
}

const updatePrefsFile = () => join(app.getPath('userData'), 'update-prefs.json')

// Windows, writable macOS .app bundles and Linux AppImages update themselves; read-only or
// translocated macOS installs and Linux debs ask to download the new version. Throwaway runs
// check only a given feed and never ask.
function startUpdates() {
  const feed = process.env.DS_BOT_UPDATE_URL || undefined
  const throwaway = Boolean(process.env.DS_BOT_HOME)
  if (!app.isPackaged || (throwaway && feed === undefined)) return undefined
  const currentVersion = app.getVersion()
  const { autoUpdate, channel } = readUpdatePrefs(updatePrefsFile(), currentVersion)
  const beforeInstallUpdate = () => {
    shell.beginQuit()
    writeUpdateHandoffMarker(app.getPath('userData'), { reason: 'update' })
    return stopHost()
  }
  // Persist autoUpdate=false and the target version's channel right before swapping the binary
  // so even historical DS Bot releases (which only read update-prefs.json) do not immediately
  // re-download and reinstall the version the user just rolled back from.
  const beforeRollbackInstall = (targetVersion) => {
    const file = updatePrefsFile()
    const previous = readUpdatePrefs(file, currentVersion)
    const targetChannel = defaultUpdateChannel(targetVersion)
    writeUpdatePrefs(file, { autoUpdate: false, channel: targetChannel })
    return () => {
      try { writeUpdatePrefs(file, previous) } catch { /* ignore restore failure */ }
    }
  }
  const abortInstallUpdate = () => {
    if (shell.isSessionEnding()) {
      updates?.disarmQuitInstall?.()
      app.quit()
      return
    }
    relaunchApp()
    app.quit()
  }
  const shouldInstallOnQuit = () => !relaunching && !shell.isSessionEnding()
  const updateLocale = () => langOf(preferredSystemLanguage() || app.getLocale())
  if (process.platform === 'darwin') {
    const bundle = resolveMacAppBundle(process.execPath)
    if (bundle.eligible) {
      const macUpdater = createMacUpdater({
        current: currentVersion,
        arch: process.arch,
        appPath: bundle.appPath,
        stagingRoot: join(app.getPath('userData'), 'mac-updates'),
        logFile: join(app.getPath('userData'), 'logs', 'mac-updater.log'),
        fetch: routedUpdateFetch,
        channel,
        quit: () => { app.quit() },
        onWillQuit: (fn) => { app.once('will-quit', fn) },
        // Persist rollback prefs only when will-quit commits the irreversible swap so a
        // cancelled/blocked quit never leaves update-prefs.json diverged from running state.
        onBeforeRollbackSwap: (targetVersion) => {
          writeUpdatePrefs(updatePrefsFile(), { autoUpdate: false, channel: defaultUpdateChannel(targetVersion) })
        },
        onRollbackSwapAborted: () => {
          if (!shell.isSessionEnding()) relaunchApp()
        },
        shouldInstallOnQuit,
      })
      return watchUpdates({
        updater: macUpdater, current: currentVersion, channel, feed, autoUpdate, locale: updateLocale, ask: throwaway ? undefined : (version, info) => restartPrompt.prompt(version, info),
        beforeInstall: beforeInstallUpdate,
        onInstallAborted: abortInstallUpdate,
        shouldInstallOnQuit,
      })
    }
    console.log(`DS Bot: macOS in-place update unavailable (${bundle.reason}); falling back to release page`)
    return watchReleases({
      current: currentVersion, arch: process.arch, channel, feed, fetch: routedUpdateFetch, autoUpdate, locale: updateLocale, ask: throwaway ? undefined : (version, info) => downloadPrompt.prompt(version, info), open: url => electronShell.openExternal(url),
    })
  }
  // electron-updater's Linux updater works only from inside an AppImage (APPIMAGE is set there);
  // a deb cannot update itself and points at the release page instead, as on macOS. The deb's
  // file name uses the Debian architecture (x64 → amd64).
  if (process.platform === 'linux' && process.env.APPIMAGE === undefined) {
    const debArch = { x64: 'amd64', arm64: 'arm64' }[process.arch] ?? process.arch
    return watchReleases({
      current: currentVersion, arch: process.arch, channel, feed, fetch: routedUpdateFetch, autoUpdate, locale: updateLocale, ask: throwaway ? undefined : (version, info) => downloadPrompt.prompt(version, info), open: url => electronShell.openExternal(url),
      asset: version => `DS-Bot-${version}-linux-${debArch}.deb`,
    })
  }
  if (process.platform === 'win32' || process.platform === 'linux') {
    if (!updaterLoginBound && typeof electronUpdater?.autoUpdater?.on === 'function') {
      updaterLoginBound = true
      // A challenge nobody answers is refused, so the check fails instead of waiting forever.
      electronUpdater.autoUpdater.on('login', (authInfo, callback) => {
        const creds = proxyBridge?.sessionProxy()
          ? proxyBridge.answerLogin(authInfo)
          : resolveProxyLogin(undefined, authInfo)
        if (creds) callback(creds.username, creds.password)
        else callback()
      })
    }
    // The update ends the app: the window closes for good, and the Host stops before the
    // installer replaces its files.
    return watchUpdates({
      updater: electronUpdater.autoUpdater, current: currentVersion, channel, feed, autoUpdate, locale: updateLocale, ask: throwaway ? undefined : (version, info) => restartPrompt.prompt(version, info),
      createCancellationToken: typeof electronUpdater?.CancellationToken === 'function' ? () => new electronUpdater.CancellationToken() : undefined,
      beforeInstall: beforeInstallUpdate,
      onBeforeRollbackInstall: beforeRollbackInstall,
      onInstallAborted: abortInstallUpdate,
      shouldInstallOnQuit,
    })
  }
  return undefined
}

// A prompt that belongs to a window is not asked while the window is hidden or minimized: it
// waits for the window to be on the screen again.
function windowShown() {
  return mainWindow !== undefined && !mainWindow.isDestroyed() && mainWindow.isVisible() && !mainWindow.isMinimized()
}

// The update questions wait for the team window: the start window goes at the hand-off, and a
// question on it would go with it. After a failed start, fail() takes the update over.
const afterHandoff = async () => { await startWindow.teamShown; return !failed }

function updateDetail(base, info) {
  const notes = typeof info?.notes === 'string' ? info.notes.trim() : ''
  return notes ? `${base}\n\n${notes}` : base
}

// An update question that the page cannot show counts as 「以后再说」: the update installs at the
// next quit, and the About row still offers it.
async function askRestartNow(version, info) {
  if (failed || updates?.state()?.autoUpdate === false || !await afterHandoff() || updates?.state()?.autoUpdate === false) return false
  return await askInWindow({ message: tx('dialog.update.ready', { version }), detail: updateDetail(tx('dialog.update.readyDetail'), info), buttons: [{ label: tx('btn.restart'), primary: true }, { label: tx('btn.notNowRestart') }], cancel: 1 }) === 0
}

async function askDownloadNow(version, info) {
  if (failed || updates?.state()?.autoUpdate === false || !await afterHandoff() || updates?.state()?.autoUpdate === false) return false
  return await askInWindow({ message: tx('dialog.update.available', { version }), detail: updateDetail(tx('dialog.update.availableDetail'), info), buttons: [{ label: tx('btn.download'), primary: true }, { label: tx('btn.notNowDownload') }], cancel: 1 }) === 0
}

// The cards that the team window shows, by id, until they have their answer.
const cards = new Map()
let cardCount = 0
// Pickers open on the team window; the Bot browser views wait until the last one goes.
let pickerCount = 0

/**
 * A question of the app in the team window, on a card over its page instead of a message box
 * (preload.cjs showCard, page-card.css): the index of the button the user clicks, -1 when a newer
 * card took its place, undefined when the page cannot show it (not loaded, gone, or silent for
 * CARD_SHOWN_MS) or goes away before the answer.
 * `front` brings the window to the front first: a close waits on the answer, so its card must
 * be where the user looks.
 * @param {{ message: string, detail?: string, buttons: { label: string, primary?: boolean }[], cancel?: number }} card
 * @param {{ front?: boolean }} [how]
 * @returns {Promise<number | undefined>}
 */
function askInWindow(card, { front = false } = {}) {
  const win = mainWindow
  const contents = win?.webContents
  if (win === undefined || win.isDestroyed() || contents.isLoading() || !contents.getURL().startsWith(`${origin}/`)) return Promise.resolve(undefined)
  if (front) toFront(win)
  const id = (cardCount += 1)
  return new Promise((resolve) => {
    let seen = false
    const settle = (value) => {
      if (!cards.has(id)) return
      cards.delete(id)
      clearTimeout(timer)
      contents.off('did-start-loading', away)
      contents.off('destroyed', away)
      if (cards.size === 0 && pickerCount === 0) botViews?.cover(false)
      resolve(value)
    }
    const away = () => { settle(undefined) }
    const timer = setTimeout(() => { if (!seen) away() }, CARD_SHOWN_MS)
    cards.set(id, { settle, shown: () => { seen = true } })
    // The Bot browser views are drawn above the page and would cover the card.
    botViews?.cover(true)
    contents.once('did-start-loading', away)
    contents.once('destroyed', away)
    if (!sendToMainFrame(contents, IPC.card, { id, ...card })) settle(undefined)
  })
}

// The shell's message-box questions (the tray notice, the close without a tray) on the team
// window's card; `unasked` is the answer when the page cannot show it.
async function boxInWindow(options, unasked) {
  const buttons = options.buttons.map((label, index) => ({ label, primary: index === options.defaultId }))
  const cancel = options.cancelId >= 0 ? options.cancelId : undefined
  const answer = await askInWindow({ message: options.message, detail: options.detail, buttons, cancel }, { front: true })
  return answer === undefined ? { response: unasked, unasked: true } : { response: answer }
}

/**
 * The app's own picker on `win`'s page: the chosen path, null when the user cancels, undefined
 * when the page cannot show it. The Bot browser views are drawn above the page and would cover
 * it, so they wait, as for a card.
 * @param {any} win
 * @param {{ mode: 'folder' | 'file' | 'save', title: string, start?: string, name?: string }} request
 * @returns {Promise<string | null | undefined>}
 */
async function pickOn(win, request) {
  if (win === undefined || win === null || win.isDestroyed()) return undefined
  const covers = win === mainWindow
  if (covers) { pickerCount += 1; botViews?.cover(true) }
  try {
    return await pickers.ask(win.webContents, { ...request, labels: pickerLabels() })
  } finally {
    if (covers && (pickerCount -= 1) === 0 && cards.size === 0) botViews?.cover(false)
  }
}

// app.getPath throws for a known folder that does not resolve; the picker then starts at home.
function knownFolder(name) {
  try { return app.getPath(name) } catch { return undefined }
}

/** The picker's path, or undefined when it was cancelled or could not be shown. */
const askPicker = async (win, request) => (await pickOn(win, request)) ?? undefined

function toFront(win) {
  if (win === undefined || win.isDestroyed()) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
}

// What the updater does when the user says yes. The answer may come later, when the window
// is shown again; then the work is done here.
async function installUpdate() { await updates?.install() }

async function openUpdatePage() {
  const state = updates?.state()
  if (state?.phase === 'available' && typeof state.page === 'string' && state.page.startsWith('https://')) {
    await electronShell.openExternal(state.page)
  }
}

const restartPrompt = createDeferredPrompt({ ask: askRestartNow, shown: windowShown, onYes: installUpdate })
const downloadPrompt = createDeferredPrompt({ ask: askDownloadNow, shown: windowShown, onYes: openUpdatePage })

async function flushDeferredUpdate() {
  await restartPrompt.flush()
  await downloadPrompt.flush()
}

function hideWindowSafely(win, shouldStillHide) {
  if (!win || win.isDestroyed()) return
  if (process.platform === 'darwin' && win.isFullScreen?.()) {
    win.once('leave-full-screen', () => {
      if (!win.isDestroyed() && shouldStillHide()) win.hide()
    })
    win.setFullScreen(false)
    return
  }
  win.hide()
}

// Hidden, on the rect the start window grows into; the start window shows it at the hand-off.
function createWindow() {
  return createMainWindow({
    electron: { app, BrowserWindow, Menu, clipboard, shell: electronShell, nativeTheme, screen, systemPreferences },
    config: {
      IPC,
      here,
      windowIcon,
      material,
      windowBoundsFile,
      origin,
      stableMs: MAIN_RENDERER_STABLE_MS,
      readyMs: MAIN_RENDERER_READY_MS,
    },
    windowState: mainWindowState,
    services: {
      startWindow,
      shell,
      cards,
      getBrowserGuests: () => browserGuests,
      getBotViews: () => botViews,
      getCrashDumps: () => crashDumps,
      getDownloadSaver: () => downloadSaver,
      getPickerCount: () => pickerCount,
      tx: (...args) => tx(...args),
    },
    actions: {
      savedMainBounds,
      setCachedSavedBounds: (next) => { cachedSavedBounds = next },
      preferredSystemLanguage,
      sendToMainFrame,
      clearPendingMenuActions,
      dropTrayReloadAsk,
      askPageToReload,
      reloadTeamView,
      windowShown,
      hideWindowSafely,
      openOutside,
      pickOn,
      flushDeferredUpdate,
    },
  })
}

// The window is gone for good: a new one takes its place and talks to the Host that runs.
function rebuildWindow() {
  const win = createWindow()
  void connectHost(win).catch((error) => { console.error(error) })
  return win
}

function reloadTeamView(win, onFailure) {
  stopReloadWatch?.()
  if (win === undefined || win.isDestroyed() || win.webContents.isDestroyed()) return
  const mine = attempt
  const failReload = (error) => {
    if (mine === attempt && win === mainWindow && !stopping && !isAbortedLoad(error)) onFailure(error)
  }
  const contents = win.webContents
  const url = contents.getURL()
  // Never reload a page that still carries the one-use launch token.
  if (!hostReady || !url.startsWith(`${origin}/`) || new URL(url).searchParams.has('token')) {
    void connectHost(win).catch(failReload)
    return
  }
  const done = () => {
    if (stopReloadWatch === done) stopReloadWatch = undefined
    contents.removeListener('did-fail-load', onFail)
    contents.removeListener('did-finish-load', done)
    contents.removeListener('did-stop-loading', done)
  }
  const onFail = (_event, code, description, _url, isMainFrame) => {
    if (isMainFrame === false || code === -3) return
    done()
    failReload(new Error(`ERR_LOAD_${String(code)}: ${description || 'reload failed'}`))
  }
  stopReloadWatch = done
  contents.on('did-fail-load', onFail)
  contents.once('did-finish-load', done)
  contents.once('did-stop-loading', done)
  try { contents.reload() } catch (error) { done(); failReload(error) }
}

// The window talks to the Host that runs. The first one trades the launch URL for the Host's
// cookie; the later ones use the plain address, which that cookie carries. The launch URL is
// used again only when no browser carried it at all, so that a token is never spent twice.
async function connectHost(win) {
  if (hostReady) { await win.loadURL(`${origin}/`); return }
  // The first load of the Host decides how this window comes in, unless its renderer is gone.
  const stopped = bootstrap !== undefined && win.webContents.isCrashed?.() === true
  if (bootstrap !== undefined && !stopped) await bootstrap
  if (hostReady) { await win.loadURL(`${origin}/`); return }
  // The first load never came through. The cookie may be there anyway: it belongs to the
  // session of the browser, which outlives the window.
  if (await hostCookie()) {
    hostReady = true
    await win.loadURL(`${origin}/`)
    return
  }
  // There is no cookie: the launch URL is the one way in, and only while it was not used. A
  // first load stopped before the Host set its cookie may not have reached the Host at all.
  if (launchUrl !== undefined && (!tokenSpent || stopped)) {
    tokenSpent = true
    await win.loadURL(launchUrl)
    hostReady = true
    return
  }
  await win.loadURL(`${origin}/`)
}

// The Host's cookie: the launch URL trades its token for it. Only genuine HttpOnly Host
// cookies count — non-HttpOnly or Partitioned (CHIPS) cookies planted by a loopback
// preview iframe via `document.cookie` must never be mistaken for a Host session.
async function hostCookie() {
  try {
    return await hasHostCookie(session.defaultSession, origin)
  } catch (error) {
    console.error(error)
    return false
  }
}

function dropTrayReloadAsk() {
  clearTimeout(trayReloadAsk?.timer)
  trayReloadAsk = undefined
}

// The page answers 'go' at once, 'cancel', or 'asking' while it confirms and then 'go' or
// 'cancel'. A page that does not take the question at all is hung: `silent` stops it.
function askPageToReload(contents, go, silent) {
  dropTrayReloadAsk()
  const id = (menuActionSeq += 1)
  const timer = setTimeout(() => {
    if (trayReloadAsk?.id !== id) return
    trayReloadAsk = undefined
    console.warn('DS Bot: the team view did not answer the tray; stopping it')
    silent()
  }, TRAY_RELOAD_ANSWER_MS)
  timer.unref?.()
  trayReloadAsk = { id, timer, go }
  if (sendToMainFrame(contents, IPC.reloadTeam, { id })) return true
  dropTrayReloadAsk()
  return false
}

function sendToMainFrame(contents, channel, ...args) {
  if (!contents || contents.isDestroyed() || contents.isCrashed?.()) return false
  try {
    contents.send(channel, ...args)
    return true
  } catch (error) {
    // The frame can disappear after the WebContents checks but before Electron sends.
    if (!contents.isDestroyed() && !contents.isCrashed?.()
      && !/Render frame was disposed before WebFrameMain could be accessed/i.test(error?.message ?? '')) throw error
    return false
  }
}

function deliverToMain(channel, arg) {
  const args = arg === undefined ? [] : [arg]
  // The team page reports readiness itself. Child-frame loads do not reset that handshake.
  if (mainWindow && !mainWindow.isDestroyed() && mainReady
    && sendToMainFrame(mainWindow.webContents, channel, ...args)) {
    pendingMainAction = undefined
    return
  }
  pendingMainAction = { channel, arg }
}

function flushPendingMainAction() {
  if (pendingMainAction === undefined || !mainWindow || mainWindow.isDestroyed()) return
  const { channel, arg } = pendingMainAction
  if (sendToMainFrame(mainWindow.webContents, channel, ...(arg === undefined ? [] : [arg]))) pendingMainAction = undefined
}

function trayBotIcon(dataUrl) {
  if (typeof dataUrl !== 'string' || !/^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(dataUrl) || dataUrl.length > 16384) return undefined
  const decoded = nativeImage.createFromDataURL(dataUrl)
  if (decoded.isEmpty()) return undefined
  const size = decoded.getSize()
  if (size.width <= 0 || size.height <= 0) return undefined
  const dip = process.platform === 'darwin' ? 18 : 16
  const icon = nativeImage.createEmpty()
  const lo = size.width === dip && size.height === dip ? decoded : decoded.resize({ width: dip, height: dip })
  icon.addRepresentation({ scaleFactor: 1, width: dip, height: dip, buffer: lo.toPNG() })
  if (size.width >= dip * 2 && size.height >= dip * 2) {
    const hi = size.width === dip * 2 && size.height === dip * 2 ? decoded : decoded.resize({ width: dip * 2, height: dip * 2 })
    icon.addRepresentation({ scaleFactor: 2, width: dip * 2, height: dip * 2, buffer: hi.toPNG() })
  }
  return icon
}

// The mark of the tray: the file of this platform, and on macOS the template that follows the
// colour of the menu bar.
function trayImage() {
  const file = trayIconFile()
  const image = nativeImage.createFromPath(file)
  if (image.isEmpty()) throw new Error(`the tray icon ${file} could not be read`)
  if (process.platform === 'darwin') {
    const retina = nativeImage.createFromPath(join(assets, 'trayTemplate@2x.png'))
    const size = retina.getSize()
    if (!retina.isEmpty() && size.width > image.getSize().width) {
      image.addRepresentation({ scaleFactor: 2, buffer: retina.toPNG(), width: size.width, height: size.height })
    }
    image.setTemplateImage(true)
  }
  return image
}

function clearPendingMenuActions(target) {
  for (const map of [pendingCloseActions, pendingReloadActions]) {
    for (const [id, entry] of [...map.entries()]) {
      if (target !== undefined && entry.target !== target) continue
      clearTimeout(entry.timer)
      map.delete(id)
    }
  }
}

function settleMenuAction(map, payload) {
  const id = Number.isSafeInteger(payload?.id) ? payload.id : 0
  if (id <= 0) return
  const entry = map.get(id)
  if (!entry) return
  map.delete(id)
  clearTimeout(entry.timer)
  if (payload?.handled === true) return
  if (entry.target === mainWindow && !entry.target.isDestroyed()) entry.fallback(entry.target)
}

function dispatchMenuAction(channel, map, focusedWindow, fallback) {
  const target = focusedWindow ?? BrowserWindow.getFocusedWindow?.()
  if (!target || target.isDestroyed()) return
  if (target !== mainWindow) { fallback(target); return }
  if (!mainReady || target.webContents.isDestroyed() || target.webContents.isLoading?.()) {
    fallback(target)
    return
  }
  const id = (menuActionSeq += 1)
  const fromBrowserView = botViews?.hasFocusedView?.() === true
  const timer = setTimeout(() => {
    const entry = map.get(id)
    if (!entry) return
    map.delete(id)
    if (entry.target === mainWindow && !entry.target.isDestroyed()) entry.fallback(entry.target)
  }, MENU_ACTION_TIMEOUT_MS)
  timer.unref?.()
  map.set(id, { timer, target, fallback })
  if (!sendToMainFrame(target.webContents, channel, { id, fromBrowserView })) {
    clearTimeout(timer)
    map.delete(id)
    if (target === mainWindow && !target.isDestroyed()) fallback(target)
  }
}

function handleMenuClose(focusedWindow) {
  dispatchMenuAction(IPC.closeActive, pendingCloseActions, focusedWindow, (win) => {
    if (!win.isDestroyed()) win.close()
  })
}

function handleMenuReload(focusedWindow) {
  dispatchMenuAction(IPC.reloadActive, pendingReloadActions, focusedWindow, (win) => {
    if (win === mainWindow) {
      prepareManualReload?.()
      reloadTeamView(win, (error) => {
        console.warn(`DS Bot: manual team reload failed: ${error instanceof Error ? error.message : String(error)}`)
      })
    } else if (!win.isDestroyed() && !win.webContents.isDestroyed()) {
      win.webContents.reload()
    }
  })
}

function setMenu() {
  if (process.platform !== 'darwin') { Menu.setApplicationMenu(null); return }
  const text = shellText()
  Menu.setApplicationMenu(Menu.buildFromTemplate([
    {
      label: app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' }, { role: 'hideOthers' }, { role: 'unhide' },
        { type: 'separator' },
        { role: 'quit' },
      ],
    },
    {
      role: 'fileMenu',
      submenu: [
        {
          label: text.menuClose ?? 'Close',
          accelerator: 'CommandOrControl+W',
          click: (_item, focusedWindow) => { handleMenuClose(focusedWindow) },
        },
      ],
    },
    { role: 'editMenu' },
    {
      role: 'viewMenu',
      submenu: [
        {
          label: text.menuReload ?? 'Reload',
          accelerator: 'CommandOrControl+R',
          click: (_item, focusedWindow) => { handleMenuReload(focusedWindow) },
        },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' },
        { role: 'resetZoom' },
        { role: 'zoomIn' },
        { role: 'zoomOut' },
        { type: 'separator' },
        { role: 'togglefullscreen' },
      ],
    },
    { role: 'windowMenu' },
  ]))
}

// The tray's copy, in the app's language. On Windows the locale is known only once the app is
// ready.
function shellText() {
  return SHELL_TEXT[langOf(app.getLocale())]
}

function assertWindow(event) {
  const contents = mainWindow?.webContents
  if (contents === undefined || event.sender !== contents || event.senderFrame !== contents.mainFrame
    || !event.senderFrame.url.startsWith(`${origin}/`)) throw new Error('DS Bot: rejected IPC from an unknown page')
}

function fromWindow(event) {
  try { assertWindow(event); return true } catch { return false }
}

function openOutside(url) {
  if (/^https?:\/\//iu.test(url)) void electronShell.openExternal(url)
}

// The start window shows the failure page and stays. A new version may fix what keeps this one
// from starting: the page's update banner offers it.
async function fail(error) {
  console.error(error)
  try {
    const viewSummary = botViews && formatDiagnosticViews ? formatDiagnosticViews(botViews.diagnosticViews()) : ''
    if (viewSummary !== '') console.error(viewSummary)
  } catch {}
  logs?.flush()
  if (failed || stopping) return
  failed = true
  forgetHost()
  const mine = attempt
  startWindow.fail(error, startKind())
  // The failure page takes the place of a card that waited.
  answering?.(undefined)
  await offerUpdate(mine).catch((failure) => { console.error(failure) })
}

// The update banner of the failure page (start-window §7): 〔下载〕 opens the release page of a
// version that cannot install itself (macOS, a Linux deb); one that can is downloading already,
// and installs once it is downloaded, unless the user has tried again meanwhile.
async function offerUpdate(mine) {
  if (updates?.state()?.autoUpdate === false) return
  const found = await Promise.race([updates?.latest() ?? null, sleep(UPDATE_CHECK_WAIT_MS).then(() => null)])
  const still = () => failed && mine === attempt && updates?.state()?.autoUpdate !== false
  offered = found ?? undefined
  if (!found || !still()) return
  const { version } = found
  if (found.page) { startWindow.update({ state: 'available', version, page: true }); return }
  const progress = (state) => {
    if (still() && state.phase === 'downloading') startWindow.update({ state: 'downloading', version, percent: state.percent ?? 0, received: state.received ?? 0, total: state.total ?? 0 })
  }
  progress(updates.state())
  const unsubscribe = updates.subscribe(progress)
  const downloaded = await Promise.race([found.downloaded, sleep(UPDATE_DOWNLOAD_WAIT_MS, undefined, { ref: false }).then(() => false)]).finally(unsubscribe)
  if (!still()) return
  if (!downloaded) { startWindow.update({ state: 'failed', version }); return }
  startWindow.update({ state: 'installing', version })
  await updates.install()
}

// The banner's buttons: 〔下载〕 and 「手动下载」 open the release page; 〔重试〕 after a failed
// download checks again.
function updateAct(name) {
  if (!failed) return
  if (name === 'manualDownload' || offered?.page) {
    const page = offered?.page ?? RELEASE_PAGE
    if (!process.env.DS_BOT_HOME) void electronShell.openExternal(page)
    return
  }
  if (updates === undefined || updates.state().phase !== 'failed') return
  updates.check()
  void offerUpdate(attempt).catch((error) => { console.error(error) })
}
