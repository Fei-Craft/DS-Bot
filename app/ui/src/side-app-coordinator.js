// The team window's half of the Side App window. It decides when the panel moves
// into its own window, pushes what that window shows, and runs the actions its page
// hands back. The window never holds team state of its own: without the desktop
// bridge the panel stays where the team window draws it.
import { useEffect, useRef, useState } from 'react'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { sideAppModeOf } from '../../../ds-bot/src/client/side-app-mode.js'
import { isDetachedCloseTabKey, runPanelAction, serializable } from './side-app-protocol.js'
import { sideAppVisibleWorkspaceTab } from './side-app-tab-keys.js'
import { setSideAppWindowOpen, sideAppWindowOpen } from './side-app-window-state.js'

// Snapshots are coalesced, so a busy turn sends one at most this often.
const SEND_MS = 60
// What the workspace panes listen for on the chat feed (right-panel.js,
// workspace-terminal.js).
const FEED_EVENTS = new Set(['hello', 'workspace-changed', 'lost', 'disconnect', 'error', 'reconnecting', 'terminal', 'terminal-exit'])
// The terminal's own output only crosses while the workspace holds a terminal tab.
const TERMINAL_EVENTS = new Set(['terminal', 'terminal-exit'])
// The browser strip of a Classic session, which has no Bot of its own (app.js).
const CLASSIC_BROWSER_OWNER = 'classic'

const terminalOpen = panel => panel?.tab === 'terminal' || (Array.isArray(panel?.tabs) && panel.tabs.includes('terminal'))

// The sessions the panel reads for one subject: the part it shows and the parts beside
// it (details-drawer.js). The rest of the team's sessions stay in this window.
function sessionsOf(sessions, pane, subject) {
  const wanted = new Set([pane.id])
  for (const id of [subject?.id, subject?.sessionId, ...(subject?.parts ?? [])]) {
    if (typeof id === 'string' && id !== '') wanted.add(id)
  }
  const byId = {}
  for (const id of wanted) {
    if (sessions.byId?.[id] !== undefined) byId[id] = sessions.byId[id]
  }
  const projectionsBySession = {}
  const projections = sessions.projectionsBySession
  if (projections && typeof projections === 'object') {
    for (const id of wanted) {
      if (projections[id] !== undefined) projectionsBySession[id] = projections[id]
    }
  }
  return { ids: Object.keys(byId), byId, projectionsBySession }
}

/**
 * What the Side App window shows: the panel, the subject's data, and the workspace
 * panel beside it, as plain data.
 */
export function sideAppSnapshot(now) {
  const { pane, roster, sessions, status, activity, work, computer, tabs, pages, holds, ui, shown, surface, registryVersion, actions, language } = now
  const subject = roster.byId?.[pane.id] ?? roster.roomsById?.[pane.id]
  return {
    pane: serializable(pane),
    roster: serializable(roster),
    sources: serializable({
      sessions: sessionsOf(sessions, pane, subject),
      status: typeof status?.entries === 'function' ? [...status.entries()] : [],
      activity, work, computer, tabs, pages, holds,
    }),
    panel: serializable(ui.rightPanel ?? null),
    refreshNonce: now.refreshNonce ?? 0,
    tab: ui.rightPanel?.tab ?? null,
    sessionId: shown ?? null,
    fileTabs: serializable(ui.fileTabs?.[subject?.id ?? pane.id] ?? []),
    workerTabs: serializable(ui.workerTabs?.[subject?.id ?? pane.id] ?? []),
    browserId: surface === 'agent' && roster.browser !== false ? CLASSIC_BROWSER_OWNER : null,
    registryVersion,
    language,
    capabilities: { files: actions.canOpenFiles?.() === true, terminal: actions.canOpenTerminal?.() === true },
    names: Object.keys(actions),
  }
}

export function SideAppCoordinator({ team, actions, refreshNonce = 0, closeActiveTerminalRef = null, closeActivePanelTabRef = null }) {
  const bridge = globalThis.dsBotApp?.sideApp
  const { hooks } = team
  const ui = hooks.useUi(value => value)
  const roster = hooks.useRoster(value => value)
  const sessions = hooks.useSessions(value => value)
  const status = hooks.useSessionStatus(value => value)
  const activity = hooks.useActivity(value => value)
  const work = hooks.useWork(value => value)
  const computer = hooks.useComputer(value => value)
  const tabs = hooks.useBrowserTabs(value => value)
  const pages = hooks.useBrowserPages(value => value)
  const holds = hooks.useBrowserHolds(value => value)
  const shown = hooks.useShown(value => value)
  const surface = hooks.useSurface(value => value.mode)
  const registryVersion = hooks.useRegistry(value => value)
  const [open, setOpen] = useState(false)
  // Starts a fresh attempt to open the window after a crash or a failed open.
  const [retry, setRetry] = useState(0)
  // Wait for the main process to say whether a window already exists before opening
  // another. Bridges without state() (tests, older shells) are already aligned.
  const [aligned, setAligned] = useState(() => typeof globalThis.dsBotApp?.sideApp?.state !== 'function')
  const pane = ui.details
    ? { id: ui.details, view: ui.view ?? 'details', renaming: ui.renaming, tab: ui.tab, side: ui.side, task: ui.task, fileTab: ui.fileTab, worker: ui.worker }
    : null
  const subject = pane ? (roster.byId?.[pane.id] ?? roster.roomsById?.[pane.id]) : undefined
  const mode = sideAppModeOf(roster.prefs, subject)
  // Plugin workspace tabs only render in the team window's plugin runtime. While one is
  // active in the workspace view, keep the panel (and that tab) in the team window instead of dropping it.
  const pluginTabActive = pane?.view === 'workspace'
    && typeof ui.rightPanel?.tab === 'string'
    && ui.rightPanel.tab.startsWith('plugin:')
  const wants = Boolean(bridge) && pane !== null && mode === 'window' && !pluginTabActive
  const wantsRef = useRef(wants)
  wantsRef.current = wants

  const latest = useRef({})
  latest.current = {
    pane, roster, sessions, status, activity, work, computer, tabs, pages, holds, ui, shown, surface,
    registryVersion, actions, refreshNonce, language: document.documentElement.lang || 'en',
  }
  const generation = useRef(null)
  const readyRef = useRef(false)
  const epoch = useRef(0)
  const mountedRef = useRef(true)
  // An open() IPC is in flight until it settles; sideAppWindowOpen() stays false
  // for that whole wait, so this is what stops a second open of the same window.
  const openingRef = useRef(false)
  const actionsRef = useRef(actions)
  actionsRef.current = actions
  const timer = useRef(0)

  const reportWindowProblem = (text) => {
    actionsRef.current.notice?.(text, {
      tone: 'warn',
      action: { label: t('Try again'), run: () => setRetry(value => value + 1) },
    })
  }

  const send = () => {
    const now = latest.current
    if (!bridge || generation.current === null || !now.pane) return
    bridge.send({ generation: generation.current, payload: sideAppSnapshot(now) })
  }

  useEffect(() => {
    if (!bridge) return undefined
    let cancelled = false
    if (typeof bridge.state === 'function') {
      void Promise.resolve(bridge.state()).then((reported) => {
        if (cancelled) return
        const alreadyOpen = reported?.open === true
        const reportedGeneration = reported?.generation
        if (alreadyOpen && !wantsRef.current) {
          epoch.current += 1
          generation.current = null
          readyRef.current = false
          openingRef.current = false
          setOpen(false)
          setSideAppWindowOpen(false)
          bridge.close()
        } else if (alreadyOpen && Number.isSafeInteger(reportedGeneration) && reportedGeneration > 0 && wantsRef.current) {
          generation.current = reportedGeneration
          readyRef.current = true
          setOpen(true)
          setSideAppWindowOpen(true)
          send()
        }
        setAligned(true)
      }).catch(() => { if (!cancelled) setAligned(true) })
    }
    const offReady = bridge.onReady?.((message = {}) => {
      // Only state() or the current epoch's open() can establish a generation.
      // If ready arrives first, the open effect sends the initial snapshot.
      if (!wantsRef.current || generation.current === null || message.generation !== generation.current) return
      readyRef.current = true
      send()
    })
    const offAction = bridge.onAction?.((request = {}) => {
      Promise.resolve()
        .then(() => runPanelAction(actionsRef.current, request, generation.current))
        .then(
          value => bridge.answer(request.id, { ok: true, value: serializable(value) }),
          error => bridge.answer(request.id, { ok: false, error: error?.message ?? String(error) }),
        )
        .catch(() => { /* the team window is gone; its main process settles the request */ })
    })
    const offClosed = bridge.onClosed?.((message = {}) => {
      // A late notice from a window that is gone must not wipe the one that is
      // open now, whatever closed it (programmatic, the user's X, or a crash).
      if (message.generation !== generation.current) return
      epoch.current += 1
      generation.current = null
      readyRef.current = false
      openingRef.current = false
      setOpen(false)
      setSideAppWindowOpen(false)
      if (message.reason === 'user-closed') {
        // The user closed the window themselves: the panel goes with it.
        actionsRef.current.closePanel?.()
      } else if (message.reason === 'crash') {
        reportWindowProblem(t('The Side App window closed unexpectedly. The panel is back in the main window.'))
      }
    })
    return () => { cancelled = true; offReady?.(); offAction?.(); offClosed?.() }
  }, [bridge])

  useEffect(() => {
    if (!bridge || !aligned) return
    if (!wants) {
      if (!sideAppWindowOpen() && !openingRef.current) return
      // An open() may still be in flight: sideAppWindowOpen() is false until it
      // resolves, so bump the epoch and close whatever the main process created.
      epoch.current += 1
      generation.current = null
      readyRef.current = false
      openingRef.current = false
      setOpen(false)
      setSideAppWindowOpen(false)
      bridge.close()
      return
    }
    if (sideAppWindowOpen() || openingRef.current) return
    const attempt = ++epoch.current
    openingRef.current = true
    void Promise.resolve().then(() => bridge.open()).then((answer) => {
      if (!mountedRef.current || !wantsRef.current) {
        openingRef.current = false
        generation.current = null
        readyRef.current = false
        if (mountedRef.current) setOpen(false)
        setSideAppWindowOpen(false)
        bridge.close()
        return
      }
      // Still wanted: a later effect (another window-mode session) owns this
      // window. Closing it here would destroy the instance the main process reused.
      if (epoch.current !== attempt) return
      openingRef.current = false
      if (generation.current !== null) return
      if (!Number.isSafeInteger(answer)) {
        reportWindowProblem(t('The Side App window could not be opened. The panel stays in the main window.'))
        return
      }
      generation.current = answer
      readyRef.current = false
      setOpen(true)
      setSideAppWindowOpen(true)
    }).catch(() => {
      if (!mountedRef.current || epoch.current !== attempt) return
      openingRef.current = false
      if (!wantsRef.current) return
      reportWindowProblem(t('The Side App window could not be opened. The panel stays in the main window.'))
    })
  }, [bridge, wants, mode, pane?.id, retry, aligned])

  useEffect(() => {
    if (!closeActiveTerminalRef) return undefined
    if (!bridge || !open || generation.current === null) {
      closeActiveTerminalRef.current = null
      return undefined
    }
    const closeRemoteTerminal = () => {
      if (generation.current === null || !readyRef.current) return undefined
      const now = latest.current
      if (!now.pane?.id || now.pane.view !== 'workspace' || sideAppVisibleWorkspaceTab(now.ui?.rightPanel) !== 'terminal') return undefined
      // Flush any coalesced snapshot first so the Side App window processes close-terminal
      // against the current workspace tab state instead of dropping a raced command.
      if (timer.current) {
        clearTimeout(timer.current)
        timer.current = 0
        send()
      }
      bridge.send({
        generation: generation.current,
        payload: { command: 'close-terminal', subjectId: now.pane.id, expectedKey: 'ws:terminal', sessionId: now.shown ?? null },
      })
      return 'closed-subtab'
    }
    closeActiveTerminalRef.current = closeRemoteTerminal
    return () => {
      if (closeActiveTerminalRef.current === closeRemoteTerminal) closeActiveTerminalRef.current = null
    }
  }, [bridge, open, closeActiveTerminalRef])

  useEffect(() => {
    if (!closeActivePanelTabRef) return undefined
    if (!bridge || !open || generation.current === null) {
      closeActivePanelTabRef.current = null
      return undefined
    }
    const closeRemotePanelTab = (expectedKey, subjectId) => {
      if (generation.current === null || !readyRef.current) return false
      const now = latest.current
      if (!now.pane?.id || now.pane.view === 'side') return false
      if (!isDetachedCloseTabKey(expectedKey)) return false
      const targetSubject = typeof subjectId === 'string' && subjectId !== '' ? subjectId : now.pane.id
      if (targetSubject !== now.pane.id) return false
      if (now.pane.view === 'workspace' && !sideAppVisibleWorkspaceTab(now.ui?.rightPanel)) return false
      // Flush any coalesced snapshot first so the Side App window's PanelStrip runs
      // closeActiveRef against the current active tab state instead of a stale one.
      if (timer.current) {
        clearTimeout(timer.current)
        timer.current = 0
        send()
      }
      bridge.send({ generation: generation.current, payload: { command: 'close-panel-tab', subjectId: targetSubject, expectedKey } })
      return true
    }
    closeActivePanelTabRef.current = closeRemotePanelTab
    return () => {
      if (closeActivePanelTabRef.current === closeRemotePanelTab) closeActivePanelTabRef.current = null
    }
  }, [bridge, open, closeActivePanelTabRef])

  useEffect(() => {
    if (!bridge || !open || !pane || timer.current) return
    timer.current = setTimeout(() => { timer.current = 0; send() }, SEND_MS)
  })
  useEffect(() => { if (bridge && open) send() }, [open, refreshNonce])
  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      epoch.current += 1
      openingRef.current = false
      generation.current = null
      readyRef.current = false
      clearTimeout(timer.current)
      timer.current = 0
      setSideAppWindowOpen(false)
    }
  }, [])

  useEffect(() => {
    const feed = team.chat
    if (!bridge || typeof feed?.on !== 'function') return undefined
    return feed.on((event, data) => {
      if (!FEED_EVENTS.has(event) || generation.current === null) return
      if (TERMINAL_EVENTS.has(event) && !terminalOpen(latest.current.ui?.rightPanel)) return
      bridge.send({ generation: generation.current, payload: { event, data: serializable(data) } })
    })
  }, [bridge, team.chat])

  return null
}
