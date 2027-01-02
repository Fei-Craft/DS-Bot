// Side App window surface dispatch (detached window entry only).
import { isDetachedCloseTabKey } from './side-app-protocol.js'
import {
  isSurfaceCloseKeyEvent,
  isSurfaceReloadKeyEvent,
  sideAppCloseTabKey,
  sideAppVisibleWorkspaceTab,
} from './side-app-tab-keys.js'

export {
  isDetachedCloseTabKey,
  isSurfaceCloseKeyEvent,
  isSurfaceReloadKeyEvent,
  sideAppCloseTabKey,
  sideAppVisibleWorkspaceTab,
}

const CLASSIC_BROWSER_OWNER = 'classic'

function sideAppBrowserOwner(state) {
  if (!state?.pane?.id) return null
  if (state.browserId === CLASSIC_BROWSER_OWNER) return CLASSIC_BROWSER_OWNER
  return state.roster?.byId?.[state.pane.id]?.id ?? state.pane.id
}

export function handleRemoteClosePanelTab({ message, latestState, renderedState, actions, closeActivePanelTab } = {}) {
  const expectedKey = message?.expectedKey
  const subjectId = typeof message?.subjectId === 'string' && message.subjectId !== '' ? message.subjectId : null
  if (!isDetachedCloseTabKey(expectedKey) || subjectId === null) return false
  if (closeActivePanelTab?.(expectedKey, subjectId) === true) return true
  const state = latestState ?? renderedState
  if (!state?.pane?.id || state.pane.id !== subjectId) return false
  if (expectedKey.startsWith('browser:')) {
    const tabId = expectedKey.slice('browser:'.length)
    const ownerId = sideAppBrowserOwner(state)
    if (ownerId && tabId) {
      void actions?.browserCloseTab?.(ownerId, tabId)
      return true
    }
    return false
  }
  if (expectedKey.startsWith('ws:')) {
    const tab = expectedKey.slice('ws:'.length)
    if (tab) {
      actions?.closeWorkspaceTab?.(tab)
      return true
    }
    return false
  }
  if (expectedKey.startsWith('worker:')) {
    const workerId = expectedKey.slice('worker:'.length)
    if (workerId && typeof actions?.closeWorker === 'function') {
      actions.closeWorker(subjectId, workerId)
      return true
    }
    return false
  }
  if (expectedKey.startsWith('file:')) {
    const fileKey = expectedKey.slice('file:'.length)
    if (fileKey && typeof actions?.closeSideAppTab === 'function') {
      actions.closeSideAppTab(subjectId, fileKey)
      return true
    }
    return false
  }
  if (expectedKey.startsWith('app:')) {
    const appId = expectedKey.slice('app:'.length)
    if (appId && state.pane.view === appId) {
      if (typeof actions?.setPanelView === 'function') actions.setPanelView('details')
      else actions?.closePanel?.()
      return true
    }
  }
  return false
}

export function handleRemoteCloseTerminal({ message, latestState, renderedState, actions, closeActiveTerminal, closeActivePanelTab } = {}) {
  const subjectId = typeof message?.subjectId === 'string' && message.subjectId !== '' ? message.subjectId : null
  if (message?.expectedKey !== 'ws:terminal' || subjectId === null) return false
  const state = latestState ?? renderedState
  if (!state?.pane?.id || state.pane.id !== subjectId) return false
  if (state.pane.view !== 'workspace' || sideAppVisibleWorkspaceTab(state.panel) !== 'terminal') return false
  const targetSessionId = typeof message?.sessionId === 'string' && message.sessionId !== ''
    ? message.sessionId
    : (typeof state.sessionId === 'string' && state.sessionId !== '' ? state.sessionId : null)
  const renderedMatches = renderedState?.pane?.id === subjectId
    && renderedState?.pane?.view === 'workspace'
    && sideAppVisibleWorkspaceTab(renderedState.panel) === 'terminal'
    && (targetSessionId === null || (renderedState.sessionId ?? null) === targetSessionId)
  const result = renderedMatches ? closeActiveTerminal?.(targetSessionId) : undefined
  if (result === 'closed-subtab') return true
  if (closeActivePanelTab?.('ws:terminal', subjectId) === true) return true
  actions?.closeWorkspaceTab?.('terminal')
  return true
}

export function closeSideAppSurface({ state, actions, closeActiveTerminal, closeActivePanelTab } = {}) {
  const pane = state?.pane
  if (!pane?.id) return false
  if (pane.view === 'workspace') {
    const tab = sideAppVisibleWorkspaceTab(state.panel)
    if (tab === 'terminal') {
      const result = closeActiveTerminal?.(state.sessionId ?? null)
      if (result === 'closed-subtab' || closeActivePanelTab?.('ws:terminal', pane.id) === true) return true
      actions?.closeWorkspaceTab?.('terminal')
      return true
    }
    if (tab) {
      if (closeActivePanelTab?.(`ws:${tab}`, pane.id) === true) return true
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
    if (pane.worker && closeActivePanelTab?.(`worker:${pane.worker}`, pane.id) === true) return true
    if (pane.worker && typeof actions?.closeWorker === 'function') actions.closeWorker(pane.id, pane.worker)
    else actions?.closePanel?.()
    return true
  }
  if (pane.view === 'browser') {
    const ownerId = sideAppBrowserOwner(state)
    const activeTab = ownerId ? state.sources?.tabs?.[ownerId]?.active : null
    if (activeTab && closeActivePanelTab?.(`browser:${activeTab}`, pane.id) === true) return true
    if (ownerId && activeTab) void actions?.browserCloseTab?.(ownerId, activeTab)
    else actions?.closePanel?.()
    return true
  }
  const expectedKey = sideAppCloseTabKey({ view: pane.view, fileTab: pane.fileTab })
  if (expectedKey !== null && closeActivePanelTab?.(expectedKey, pane.id) === true) return true
  if (expectedKey?.startsWith('file:') && typeof actions?.closeSideAppTab === 'function') {
    actions.closeSideAppTab(pane.id, expectedKey.slice('file:'.length))
    return true
  }
  if (expectedKey?.startsWith('app:') && typeof actions?.setPanelView === 'function') {
    actions.setPanelView('details')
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
