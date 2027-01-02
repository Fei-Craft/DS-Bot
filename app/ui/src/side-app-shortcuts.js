// Layered Cmd/Ctrl+W and Cmd/Ctrl+R key matching and Side App window surface dispatch.
// Kept free of team-window modal actions so side-app.js only touches forwarded panel actions.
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

// Built-in workspace tab the separate Side App window shows: it renders no plugin
// entries and falls back to the first built-in tab when the shared active tab is a plugin.
// Kept dependency-free so importing it does not pull right-panel-tabs into the cold bundle.
export function sideAppVisibleWorkspaceTab(panel) {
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

function sideAppBrowserOwner(state) {
  if (!state?.pane?.id) return null
  if (state.browserId === CLASSIC_BROWSER_OWNER) return CLASSIC_BROWSER_OWNER
  return state.roster?.byId?.[state.pane.id]?.id ?? state.pane.id
}

export function closeSideAppSurface({ state, actions, closeActiveTerminal, closeActivePanelTab } = {}) {
  const pane = state?.pane
  if (!pane?.id) return false
  if (pane.view === 'workspace') {
    const tab = sideAppVisibleWorkspaceTab(state.panel)
    if (tab === 'terminal') {
      const result = closeActiveTerminal?.()
      if (result === 'closed-subtab' || closeActivePanelTab?.('ws:terminal') === true) return true
      actions?.closeWorkspaceTab?.('terminal')
      return true
    }
    if (tab) {
      if (closeActivePanelTab?.(`ws:${tab}`) === true) return true
      actions?.closeWorkspaceTab?.(tab)
      return true
    }
    actions?.closePanel?.()
    return true
  }
  if (pane.view === 'side') {
    // Ctrl/Cmd+W dismisses the detached side chat non-destructively; explicit deletion stays on the tab close button.
    actions?.closePanel?.()
    return true
  }
  if (pane.view === 'worker') {
    const expectedKey = pane.worker ? `worker:${pane.worker}` : undefined
    if (closeActivePanelTab?.(expectedKey) === true) return true
    if (pane.worker && typeof actions?.closeWorker === 'function') actions.closeWorker(pane.id, pane.worker)
    else actions?.closePanel?.()
    return true
  }
  if (closeActivePanelTab?.() === true) return true
  if (pane.view === 'browser') {
    const ownerId = sideAppBrowserOwner(state)
    const activeTab = ownerId ? state.sources?.tabs?.[ownerId]?.active : null
    if (ownerId && activeTab) void actions?.browserCloseTab?.(ownerId, activeTab)
    else actions?.closePanel?.()
    return true
  }
  actions?.closePanel?.()
  return true
}

export function reloadSideAppSurface({ state, actions, triggerWorkspaceRefresh } = {}) {
  const pane = state?.pane
  if (!pane?.id) return false
  if (pane.view === 'browser') {
    const ownerId = sideAppBrowserOwner(state)
    const activeTab = ownerId ? state.sources?.tabs?.[ownerId]?.active : null
    if (activeTab) {
      void actions?.browserCommand?.(activeTab, 'reload')
      return true
    }
    return false
  }
  if (pane.view === 'workspace') {
    triggerWorkspaceRefresh?.()
    return true
  }
  return false
}

export function handleSideAppKeyDown(event, { isMac, state, actions, closeActiveTerminal, closeActivePanelTab, triggerWorkspaceRefresh, closeWindow } = {}) {
  const focusEl = (typeof document !== 'undefined' ? document.activeElement : null) || event?.target
  const inTerminal = Boolean(focusEl && typeof focusEl.closest === 'function' && focusEl.closest('.xterm'))
  if (isSurfaceCloseKeyEvent(event, isMac)) {
    if (!isMac && inTerminal) return false
    event.preventDefault?.()
    event.stopPropagation?.()
    if (!closeSideAppSurface({ state, actions, closeActiveTerminal, closeActivePanelTab })) closeWindow?.()
    return true
  }
  if (isSurfaceReloadKeyEvent(event, isMac)) {
    if (!isMac && inTerminal) return false
    if (reloadSideAppSurface({ state, actions, triggerWorkspaceRefresh })) {
      event.preventDefault?.()
      return true
    }
    return false
  }
  return false
}
