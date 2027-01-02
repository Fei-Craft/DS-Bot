// The one Side App window: a second BrowserWindow that shows only the Side App panel
// while the main window keeps owning the panel's state. This module owns the window's
// life alone — creation and reuse, where it sits and how big it is, what it may
// navigate to, and when it leaves. What it shows comes from the main window through
// the bridge in side-app-preload.cjs; nothing here reads or writes panel state.
import { createSubframeNavigationGuard } from './frame-navigation.mjs'
import { appCommandHistoryDirection } from './shortcut-match.mjs'
import { deferMaximizeOnShow, readWindowBounds, resolveRestoredBounds, watchWindowBounds } from './window-bounds.mjs'

export const SIDE_APP_BOUNDS_FILE = 'side-app-window-bounds.json'
export const SIDE_APP_PAGE = 'side-app.html'
export const SIDE_APP_WINDOW_SIZE = Object.freeze({ width: 720, height: 680 })
export const SIDE_APP_WINDOW_MIN = Object.freeze({ width: 420, height: 360 })
export const SIDE_APP_WINDOW_TITLE = 'Side App — DS Bot'
export const SIDE_APP_ACTION_TIMEOUT_MS = 30_000

// Interactive OS pickers and user-driven auth/prompt dialogs can stay open longer than 30s;
// they still reject promptly if either window reloads, crashes, or closes.
const INTERACTIVE_SIDE_APP_ACTIONS = new Set([
  'browserPick',
  'computerPermission',
  'connectorConnect',
  'connectorImport',
  'connectorImportScan',
  'connectorSignInCode',
  'folderPick',
  'importAvatars',
  'secretDecrypt',
  'secretUnlock',
  'signIn',
])

export function sideAppActionTimeoutMs(name) {
  return typeof name === 'string' && INTERACTIVE_SIDE_APP_ACTIONS.has(name) ? null : SIDE_APP_ACTION_TIMEOUT_MS
}

/**
 * @param {{
 *   BrowserWindow: Function,
 *   screen: { getAllDisplays(): any[], getPrimaryDisplay(): any, getCursorScreenPoint?(): {x: number, y: number} },
 *   boundsFile: string,
 *   getOrigin: () => string | undefined,
 *   preloadPath: string,
 *   title?: string,
 *   platform?: string,
 *   onBeforeClose?: () => void,
 *   onClosed?: (reason: 'closed' | 'user-closed' | 'crash') => void,
 *   onAway?: (away: boolean) => void,
 *   onNavigate?: (direction: 'back' | 'forward', point: {x: number, y: number} | null) => boolean | undefined,
 *   openExternal?: (url: string) => void,
 * }} deps
 */
export function createSideAppWindow({ BrowserWindow, screen, boundsFile, getOrigin, preloadPath, title = SIDE_APP_WINDOW_TITLE, platform = process.platform, onBeforeClose, onClosed, onAway, onNavigate, openExternal }) {
  let win = null
  let bounds = null
  // Every window gets a number, so a late message from one that is gone can be refused.
  let generation = 0
  let hiddenWithMain = false
  let pendingFullscreenHide = null
  let closing = false
  const hasWindow = () => win !== null && !win.isDestroyed()
  const isOpen = () => hasWindow() && !closing
  const clearPendingFullscreenHide = () => {
    if (pendingFullscreenHide === null) return
    pendingFullscreenHide.target.removeListener?.('leave-full-screen', pendingFullscreenHide.onLeave)
    pendingFullscreenHide = null
  }
  const beforeClose = () => {
    if (closing) return
    closing = true
    bounds?.flush()
    onBeforeClose?.()
  }

  const pageUrl = () => {
    const origin = getOrigin()
    return typeof origin === 'string' && origin !== '' ? `${origin}/${SIDE_APP_PAGE}` : undefined
  }

  const pageOnly = (url) => {
    const target = pageUrl()
    if (target === undefined) return false
    const base = target.split(/[?#]/u)[0]
    return url === target || url.split(/[?#]/u)[0] === base
  }

  const drop = (reason, destroy = false) => {
    const leaving = win
    if (leaving === null) return
    if (destroy) beforeClose()
    clearPendingFullscreenHide()
    bounds?.flush()
    bounds?.dispose()
    bounds = null
    win = null
    closing = false
    hiddenWithMain = false
    if (destroy && !leaving.isDestroyed()) leaving.destroy()
    onClosed?.(reason)
  }

  const defaultBounds = () => {
    const area = screen.getPrimaryDisplay()?.workArea
    const width = Math.min(SIDE_APP_WINDOW_SIZE.width, area?.width ?? SIDE_APP_WINDOW_SIZE.width)
    const height = Math.min(SIDE_APP_WINDOW_SIZE.height, area?.height ?? SIDE_APP_WINDOW_SIZE.height)
    return {
      x: Math.round((area?.x ?? 0) + ((area?.width ?? width) - width) / 2),
      y: Math.round((area?.y ?? 0) + ((area?.height ?? height) - height) / 2),
      width,
      height,
    }
  }

  const open = () => {
    const url = pageUrl()
    if (url === undefined || closing) return undefined
    if (win !== null && !win.isDestroyed()) {
      hiddenWithMain = false
      clearPendingFullscreenHide()
      if (win.isMinimized()) win.restore()
      if (!win.isVisible()) win.show()
      win.focus()
      return { window: win, generation, reused: true }
    }
    generation += 1
    const saved = resolveRestoredBounds(readWindowBounds(boundsFile), screen.getAllDisplays(), {
      minWidth: SIDE_APP_WINDOW_MIN.width, minHeight: SIDE_APP_WINDOW_MIN.height, primary: screen.getPrimaryDisplay(),
    })
    const initial = saved ?? defaultBounds()
    const created = new BrowserWindow({
      ...initial,
      minWidth: SIDE_APP_WINDOW_MIN.width,
      minHeight: SIDE_APP_WINDOW_MIN.height,
      title,
      show: false,
      autoHideMenuBar: true,
      webPreferences: {
        preload: preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        webviewTag: false,
        spellcheck: false,
        additionalArguments: [`--ds-bot-side-app=${getOrigin()}`],
      },
    })
    win = created
    const contents = created.webContents
    const subframeGuard = createSubframeNavigationGuard(getOrigin())
    // The window shows one page of the app's own origin and nothing else: no other top
    // level page, no second window from the page. A link the page opens goes to the
    // system browser, as in the team window. will-navigate only sees that top frame, so a
    // subframe navigation and a server redirect are guarded too: a subframe answers the
    // same guard as the main window, and a main-frame redirect stays on this page.
    contents.on('will-navigate', (event, next) => { if (!pageOnly(next)) event.preventDefault() })
    contents.on('will-frame-navigate', (details) => {
      if (details.isMainFrame || subframeGuard.allowNavigate(details.url, details.frame, details)) return
      details.preventDefault()
    })
    contents.on('will-redirect', (details, legacyUrl) => {
      // Electron 44 passes one details object; the positional url is the deprecated form.
      const url = typeof details?.url === 'string' ? details.url : legacyUrl
      if (typeof url !== 'string' || typeof details?.preventDefault !== 'function') return
      if (details.isMainFrame === true) {
        if (!pageOnly(url)) details.preventDefault()
        return
      }
      if (subframeGuard.allowRedirect(url, details.frame ?? null, details)) return
      details.preventDefault()
    })
    contents.setWindowOpenHandler((details) => {
      const url = typeof details?.url === 'string' ? details.url : ''
      if (win === created && isOpen() && /^https?:\/\//iu.test(url)) openExternal?.(url)
      return { action: 'deny' }
    })
    contents.on('render-process-gone', () => {
      if (win === created && !created.isDestroyed()) drop('crash', true)
    })
    created.once('ready-to-show', () => { if (win === created && isOpen() && !hiddenWithMain && !created.isVisible()) created.show() })
    // Without close() having taken win away first, this 'closed' is the user's own:
    // the window's X or the system. The team window closes the panel with it.
    created.on('close', () => { if (win === created) beforeClose() })
    created.once('closed', () => { if (win === created) drop('user-closed') })
    // A window that is away keeps its pages silent: it says so, and says so again when
    // it is back, whether the user or the main window put it away.
    const away = (value) => { if (win === created && isOpen()) onAway?.(value) }
    created.on('hide', () => away(true))
    created.on('minimize', () => away(true))
    created.on('show', () => away(false))
    created.on('restore', () => away(false))
    created.on('app-command', (event, command) => {
      if (win !== created || !isOpen() || !onNavigate) return
      const direction = appCommandHistoryDirection(command)
      if (!direction) return
      let point = null
      try {
        const cursor = screen.getCursorScreenPoint?.()
        const bounds = created.getContentBounds?.()
        if (cursor && bounds) point = { x: cursor.x - bounds.x, y: cursor.y - bounds.y }
      } catch { /* display metrics unavailable */ }
      if (onNavigate(direction, point)) event.preventDefault?.()
    })
    bounds = watchWindowBounds(created, { file: boundsFile, initial })
    if (saved?.maximized) deferMaximizeOnShow(created)
    created.loadURL(url)
    return { window: created, generation, reused: false }
  }

  return {
    /** Opens the window or brings the one that is already there to the front. */
    open,
    /** Sends to the page, with the window's number so a stale page can tell. */
    send(channel, payload) {
      if (!isOpen()) return false
      win.webContents.send(channel, { generation, payload })
      return true
    },
    isOpen,
    /** The window itself, for the Bot browser views that move into it. */
    window: () => win,
    /** Whether these web contents are the Side App window's own, and no other page's. */
    owns: contents => isOpen() && win.webContents === contents,
    generation: () => generation,
    /** The Side App window follows the main window into the tray and back out. */
    follow(mainVisible) {
      if (!isOpen()) return
      if (!mainVisible) {
        hiddenWithMain = true
        if (pendingFullscreenHide !== null) return
        // On macOS, hiding a native fullscreen BrowserWindow leaves an empty black Space;
        // exit fullscreen first and hide only if follow(true) has not cancelled it.
        if (platform === 'darwin' && win.isFullScreen?.()) {
          const target = win
          const onLeave = () => {
            if (pendingFullscreenHide?.target === target && pendingFullscreenHide?.onLeave === onLeave) {
              pendingFullscreenHide = null
            }
            if (win === target && isOpen() && hiddenWithMain) target.hide()
          }
          pendingFullscreenHide = { target, onLeave }
          target.once('leave-full-screen', onLeave)
          target.setFullScreen(false)
          return
        }
        win.hide()
      } else if (hiddenWithMain) {
        hiddenWithMain = false
        clearPendingFullscreenHide()
        win.showInactive()
      }
    },
    /** Closes the window on the team window's behalf; the team window decides what the panel does next. */
    close() {
      if (!hasWindow()) return
      if (closing) {
        // The window already started leaving (its X, the system, or win.close()).
        // Finish destroy so flush/teardown cannot stall while `isOpen()` is false.
        bounds?.flush()
        const leaving = win
        if (leaving && !leaving.isDestroyed()) leaving.destroy()
        return
      }
      bounds?.flush()
      drop('closed', true)
    },
  }
}
