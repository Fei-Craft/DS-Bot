// Layered Cmd/Ctrl+W (close active overlay/tab/panel) and Cmd/Ctrl+R (refresh active panel/browser)
// dispatcher shared by window keydown listeners and Electron's macOS File/View menu IPC.
import { isImeComposing } from '../../../ds-bot/src/client/enter-key.js'

const CLASSIC_BROWSER_OWNER = 'classic'

function matchesLetter(event, letter, fallbackCode) {
  const key = typeof event.key === 'string' ? event.key.toLowerCase() : ''
  if (/^[a-z]$/.test(key)) return key === letter
  return event.code === fallbackCode
}

function hasPlainMod(event, mac) {
  if (!event || event.defaultPrevented || event.repeat || isImeComposing(event)) return false
  if (event.altKey || event.shiftKey) return false
  return mac ? (Boolean(event.metaKey) && !event.ctrlKey) : (Boolean(event.ctrlKey) && !event.metaKey)
}

export function isSurfaceCloseKeyEvent(event, mac) {
  return hasPlainMod(event, mac) && matchesLetter(event, 'w', 'KeyW')
}

export function isSurfaceReloadKeyEvent(event, mac) {
  return hasPlainMod(event, mac) && matchesLetter(event, 'r', 'KeyR')
}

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
  if (uiSnap.memory) { actions.closeMemory?.(); return true }
  if (uiSnap.settings) { actions.closeSettings?.(); return true }
  if (uiSnap.newChat) { (actions.closeNewChat ?? actions.closeOverlay)?.(); return true }
  if (uiSnap.exchange) { (actions.closeExchange ?? actions.closeOverlay)?.(); return true }
  if (uiSnap.signIn) { actions.closeSignIn?.(); return true }
  if (uiSnap.inbox) { actions.closeInbox?.(); return true }
  return false
}

// Built-in workspace tab the separate Side App window shows: it renders no plugin
// entries and falls back to the first built-in tab when the shared active tab is a plugin.
// Kept dependency-free so importing it does not pull right-panel-tabs into the cold bundle.
function sideAppVisibleWorkspaceTab(panel) {
  if (!panel || typeof panel !== 'object') return null
  const ids = Array.isArray(panel.tabs)
    ? panel.tabs.filter(id => typeof id === 'string' && id !== '')
    : (typeof panel.tab === 'string' && panel.tab !== '' ? [panel.tab] : [])
  const previews = panel.previews && typeof panel.previews === 'object' ? panel.previews : {}
  const eligible = (id) => {
    if (id === 'files' || id === 'terminal') return true
    if (id === 'changes') return Boolean(panel.changes)
    if (id === 'preview') return Boolean(previews.preview?.path) || Boolean(panel.file)
    if (id.startsWith('preview:')) return Boolean(previews[id]?.path)
    return false
  }
  if (typeof panel.tab === 'string' && ids.includes(panel.tab) && eligible(panel.tab)) return panel.tab
  return ids.find(eligible) ?? null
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
    if (uiSnap.view === 'workspace') {
      const tab = fromSideApp ? sideAppVisibleWorkspaceTab(uiSnap.rightPanel) : uiSnap.rightPanel?.tab
      if (tab === 'terminal') {
        const result = closeActiveTerminal?.()
        if (result === 'closed-subtab') return true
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
      if (uiSnap.side) void actions?.closeSideChat?.(uiSnap.side)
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
  if (modal && !fromBrowserView) return false
  if (!uiSnap?.details) return false
  if (!fromBrowserView && !inRightPanel) return false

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
