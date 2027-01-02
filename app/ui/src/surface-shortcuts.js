// Layered Cmd/Ctrl+W (close active overlay/tab/panel) and Cmd/Ctrl+R (refresh active panel/browser)
// dispatcher shared by window keydown listeners and Electron's macOS File/View menu IPC.
import { isSurfaceCloseKeyEvent, isSurfaceReloadKeyEvent, sideAppVisibleWorkspaceTab } from './side-app-shortcuts.js'

export { isSurfaceCloseKeyEvent, isSurfaceReloadKeyEvent }

const CLASSIC_BROWSER_OWNER = 'classic'

function browserOwnerOf(uiSnap, rosterSnap, surfaceMode) {
  if (!uiSnap?.details) return null
  if (surfaceMode === 'agent') return CLASSIC_BROWSER_OWNER
  return rosterSnap?.byId?.[uiSnap.details]?.id ?? uiSnap.details
}

function closeTopUiModal(uiSnap, actions) {
  if (!uiSnap || !actions) return false
  // Mirrors z-index stacking in resolveActiveModal:
  // shortcuts > palette / groupSearch > releaseNotes > memory > settings > dialogs > inbox.
  if (uiSnap.shortcuts) { actions.closeShortcuts?.(); return true }
  if (uiSnap.palette) { actions.closePalette?.(); return true }
  if (uiSnap.groupSearch) { actions.closeGroupSearch?.(); return true }
  if (uiSnap.releaseNotes) { actions.closeReleaseNotes?.(); return true }
  if (uiSnap.announcements) { actions.closeAnnouncements?.(); return true }
  if (uiSnap.memory) { actions.closeMemory?.(); return true }
  if (uiSnap.settings) { actions.closeSettings?.(); return true }
  if (uiSnap.newChat) { (actions.closeNewChat ?? actions.closeOverlay)?.(); return true }
  if (uiSnap.exchange) { (actions.closeExchange ?? actions.closeOverlay)?.(); return true }
  if (uiSnap.signIn) { actions.closeSignIn?.(); return true }
  if (uiSnap.inbox) { actions.closeInbox?.(); return true }
  return false
}

/**
 * Closes the topmost active inner surface (lightbox, modal, drawer, terminal sub-tab,
 * workspace tab, side chat, Bot browser tab, or right panel) before falling back to window close.
 * Returns `true` when an inner surface was closed (or shortcut recording suppressed close),
 * and `false` when nothing closable is open so macOS can close/hide the window as usual.
 */
export function closeActiveSurface({
  fromSideApp = false,
  uiSnap,
  rosterSnap,
  surfaceMode = 'bot',
  browserTabsSnap,
  actions,
  closeTopOverlay,
  closeActiveTerminal,
  closeActivePanelTab,
  isRecording,
} = {}) {
  // The separate window must not dismiss the team window's overlay, modal, or
  // shortcut recording; those belong to the main window. It still closes its own
  // workspace tab, browser tab, or panel, and only then falls back to window close.
  if (!fromSideApp) {
    if (isRecording?.() === true) return true
    if (closeTopOverlay?.() === true) return true
    if (closeTopUiModal(uiSnap, actions)) return true
  }

  if (uiSnap?.details) {
    // The strip closes its own tab and goes back to the one used before it.
    const onTerminal = uiSnap.view === 'workspace' && uiSnap.rightPanel?.tab === 'terminal'
    const expectedKey = uiSnap.view === 'workspace' && uiSnap.rightPanel?.tab ? `ws:${uiSnap.rightPanel.tab}` : undefined
    if (!onTerminal && closeActivePanelTab?.(expectedKey) === true) return true
    if (uiSnap.view === 'workspace') {
      const tab = fromSideApp ? sideAppVisibleWorkspaceTab(uiSnap.rightPanel) : uiSnap.rightPanel?.tab
      if (tab === 'terminal') {
        const result = closeActiveTerminal?.()
        if (result === 'closed-subtab' || closeActivePanelTab?.('ws:terminal') === true) return true
        actions?.closeWorkspaceTab?.('terminal')
        return true
      }
      if (tab) {
        actions?.closeWorkspaceTab?.(tab)
        return true
      }
      actions?.closePanel?.()
      return true
    }
    if (uiSnap.view === 'side') {
      if (!fromSideApp && uiSnap.side) void actions?.closeSideChat?.(uiSnap.side)
      else actions?.closePanel?.()
      return true
    }
    if (uiSnap.view === 'worker') {
      if (uiSnap.worker && typeof actions?.closeWorker === 'function') actions.closeWorker(uiSnap.details, uiSnap.worker)
      else actions?.closePanel?.()
      return true
    }
    if (uiSnap.view === 'browser') {
      const ownerId = browserOwnerOf(uiSnap, rosterSnap, surfaceMode)
      const activeTab = ownerId ? browserTabsSnap?.[ownerId]?.active : null
      if (ownerId && activeTab) void actions?.browserCloseTab?.(ownerId, activeTab)
      else actions?.closePanel?.()
      return true
    }
    actions?.closePanel?.()
    return true
  }

  return false
}

/**
 * Refreshes the active workspace pane or reloads the active Bot browser tab when focus is inside
 * the right panel (or inside a focused Bot browser WebContentsView).
 * Returns `false` otherwise so the host window can perform its normal reload.
 */
export function reloadActiveSurface({
  fromBrowserView = false,
  fromSideApp = false,
  inRightPanel = false,
  modal = null,
  uiSnap,
  rosterSnap,
  surfaceMode = 'bot',
  browserTabsSnap,
  actions,
  triggerWorkspaceRefresh,
  isRecording,
} = {}) {
  if (!fromSideApp && isRecording?.() === true) return true
  if (modal && !fromBrowserView && !fromSideApp) return false
  if (!uiSnap?.details) return false
  if (!fromBrowserView && !fromSideApp && !inRightPanel) return false

  if (uiSnap.view === 'browser') {
    const ownerId = browserOwnerOf(uiSnap, rosterSnap, surfaceMode)
    const activeTab = ownerId ? browserTabsSnap?.[ownerId]?.active : null
    if (activeTab) {
      void actions?.browserCommand?.(activeTab, 'reload')
      return true
    }
    return false
  }
  if (uiSnap.view === 'workspace') {
    triggerWorkspaceRefresh?.()
    return true
  }
  return false
}
