// The Side App window's page: the one panel, drawn from what the team window sends.
// It starts no team of its own and reaches nothing but `dsBotSideApp`, the bridge its
// preload exposes for this page alone.
import { createElement as h, lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { ErrorToast } from '../../../ds-bot/src/client/error-toast.js'
import { ensureLocale, installLocale } from '../../../ds-bot/src/client/i18n.js'
import { ChatErrorBoundary } from './error-boundary.js'
import { createLocale, registerBuiltinPresetLocales, setAppLocaleService } from './locale.js'
import { buildWorkspaceTabs } from './right-panel-tabs.js'
import { createRemoteBrowserShow, receivePanel, remoteActions } from './side-app-protocol.js'
import { handleRemoteClosePanelTab, handleRemoteCloseTerminal, handleSideAppKeyDown, isDetachedCloseTabKey } from './side-app-shortcuts.js'
import { useMentions, useTheme } from './window-appearance.js'
import './app.css'
import './composer-classic.css'
import './message-parity.css'
import './side-app.css'
import 'virtual:ds-bot-eager.css'

const BotPanel = lazy(() => import('../../../ds-bot/src/client/browser-pane.js').then(module => ({ default: module.BotPanel })))
const Workspace = lazy(() => import('./right-panel.js').then(module => ({ default: module.WorkspacePaneBody })))

const bridge = globalThis.dsBotSideApp
// The chat feed the workspace panes listen on; the team window forwards its events.
const feedListeners = new Set()
const feed = {
  on(listener) {
    feedListeners.add(listener)
    return () => { feedListeners.delete(listener) }
  },
}
const closeActiveTerminalRef = { current: null }
const closeActivePanelTabRef = { current: null }
const latestSideAppRef = { current: null }
const isMacPlatform = () => (typeof navigator !== 'undefined'
  && /mac|iphone|ipad|ipod/i.test(navigator.userAgentData?.platform ?? navigator.platform ?? navigator.userAgent ?? ''))
// The hooks the panel reads: each answers from the latest snapshot.
const select = value => selector => selector(value)
const EMPTY_TABS = []

function SideApp({ state }) {
  const { pane, roster, sources, panel, fileTabs, workerTabs = EMPTY_TABS } = state
  const [toast, setToast] = useState(null)
  const [localRefreshNonce, setLocalRefreshNonce] = useState(0)
  const notify = (text, tone) => setToast({ text, tone, token: Date.now() })
  const [browserShow] = useState(() => createRemoteBrowserShow(bridge, notify))
  const actionKey = JSON.stringify([state.names, state.capabilities])
  const actions = useMemo(() => ({
    ...remoteActions(bridge, state.names, state.capabilities, notify, browserShow),
    dismissToast: token => setToast(current => (current?.token === token ? null : current)),
  }), [actionKey])
  const latestRef = useRef({ state, actions })
  latestRef.current = { state, actions }
  latestSideAppRef.current = latestRef.current
  useEffect(() => {
    const onKeyDown = (event) => {
      const current = latestRef.current
      handleSideAppKeyDown(event, {
        isMac: isMacPlatform(),
        state: current.state,
        actions: current.actions,
        closeActiveTerminal: sessionId => closeActiveTerminalRef.current?.(sessionId),
        closeActivePanelTab: (expectedKey, subjectId) => (
          isDetachedCloseTabKey(expectedKey)
            ? closeActivePanelTabRef.current?.(expectedKey, subjectId) === true
            : false
        ),
        triggerWorkspaceRefresh: () => setLocalRefreshNonce(n => n + 1),
        closeWindow: () => { void bridge?.close?.() },
      })
    }
    window.addEventListener('keydown', onKeyDown)
    return () => { window.removeEventListener('keydown', onKeyDown) }
  }, [])
  const subject = roster.byId?.[pane.id] ?? roster.roomsById?.[pane.id]
  useTheme(roster.prefs, subject, actions, state.registryVersion)
  useMentions(roster.bots, state.registryVersion)
  // Plugin tabs live in the team window's plugin runtime and have nothing to render
  // with here, so the strip shows the built-in tabs only.
  const tabs = buildWorkspaceTabs(panel)
  const active = tabs.some(tab => tab.id === state.tab) ? state.tab : (tabs[0]?.id ?? null)
  const team = { actions, chat: feed, useRoster: select(roster) }
  return h('div', { className: 'dsb-side-window' },
    h(Suspense, { fallback: null }, h(BotPanel, {
      pane, actions, roster, fileTabs, workerTabs, mode: 'window', room: window.innerWidth,
      useSessions: select(sources.sessions), useSessionStatus: select(new Map(sources.status)),
      useActivity: select(sources.activity), useWork: select(sources.work), useComputer: select(sources.computer),
      useBrowserTabs: select(sources.tabs ?? EMPTY_TABS), useBrowserPages: select(sources.pages), useBrowserHolds: select(sources.holds),
      workspace: {
        tabs, active, menuItems: [], browserId: state.browserId,
        closeActiveRef: closeActivePanelTabRef,
        onSelect: actions.setRightPanelTab, onCloseTab: actions.closeWorkspaceTab,
        render: (_, visible) => h(Suspense, { fallback: null }, h(Workspace, {
          sessionId: state.sessionId, panel, team, visible, readOnly: Boolean(roster.readOnly),
          hasSubjectDetails: Boolean(subject), refreshNonce: (state.refreshNonce ?? 0) + localRefreshNonce,
          closeActiveTerminalRef,
        })),
      },
    })),
    h(ErrorToast, { actions, useUi: select({ toast }) }))
}

if (bridge) {
  const root = createRoot(document.getElementById('root'))
  let locale = null
  let latest = null
  const render = () => {
    if (latest === null) return
    root.render(h(ChatErrorBoundary, { name: 'side-app', variant: 'pane', resetKey: latest.pane.id }, h(SideApp, { state: latest })))
  }
  void receivePanel(bridge, (message) => {
    if (message?.event) {
      for (const listener of [...feedListeners]) listener(message.event, message.data)
      return
    }
    if (message?.command === 'close-terminal') {
      const current = latestSideAppRef.current
      const state = latest ?? current?.state
      const actions = current?.actions ?? (state ? remoteActions(bridge, state.names ?? [], state.capabilities ?? {}, () => {}, () => {}) : null)
      handleRemoteCloseTerminal({
        message,
        latestState: latest,
        renderedState: current?.state ?? null,
        actions,
        closeActiveTerminal: sessionId => closeActiveTerminalRef.current?.(sessionId),
        closeActivePanelTab: (expectedKey, subjectId) => (
          isDetachedCloseTabKey(expectedKey)
            ? closeActivePanelTabRef.current?.(expectedKey, subjectId) === true
            : false
        ),
      })
      return
    }
    if (message?.command === 'close-panel-tab') {
      const current = latestSideAppRef.current
      const state = latest ?? current?.state
      const actions = current?.actions ?? (state ? remoteActions(bridge, state.names ?? [], state.capabilities ?? {}, () => {}, () => {}) : null)
      handleRemoteClosePanelTab({
        message,
        latestState: latest,
        renderedState: current?.state ?? null,
        actions,
        closeActivePanelTab: (expectedKey, subjectId) => (
          isDetachedCloseTabKey(expectedKey)
            ? closeActivePanelTabRef.current?.(expectedKey, subjectId) === true
            : false
        ),
      })
      return
    }
    if (!message?.pane) return
    latest = message
    document.documentElement.lang = message.language
    if (locale === null) {
      // The language is the team window's, so this window keeps no choice of its own.
      locale = createLocale(message.language, { storage: null })
      setAppLocaleService(locale)
      registerBuiltinPresetLocales(locale)
      installLocale(locale)
    } else {
      locale.syncSystemTag(message.language)
    }
    void ensureLocale(message.language).then(render, render)
  }).then((off) => { window.addEventListener('pagehide', off, { once: true }) }, () => bridge.close())
}
