// Desktop-only retryable lazy Overlays host: keeps every closed modal, panel, drawer,
// and overlay out of the cold-start JS bundle while preserving exact plugin behavior,
// linger animations, error boundaries, and lazy stylesheet installation.
import { createElement as h, Fragment, Suspense, useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import { OverlayBoundary } from '../../../ds-bot/src/client/overlay-boundary.js'
import { useOverlayState } from '../../../ds-bot/src/client/overlay-hooks.js'
import { SettingsDialog, preloadSettingsDialog } from './settings-entry-lazy.js'
import { createChunkLoader, createRetryableLazy, scheduleIdlePreload } from './retryable-lazy.js'

// Matches browser-pane.js PANEL_LINGER_MS (kept inline so browser-pane.js stays lazy).
const PANEL_LINGER_MS = 300
const NO_TABS = []

export const coversConversation = ui => Boolean(ui.newChat) || ui.inbox === true

function lazyOverlay(load, exportName, chunkPattern) {
  return createRetryableLazy(createChunkLoader(load, chunkPattern), mod => mod[exportName])
}

const LazyNotificationWatcher = lazyOverlay(
  () => import('../../../ds-bot/src/client/notification-watcher.js'),
  'NotificationWatcher',
  /\/notification-watcher(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyBotPanel = lazyOverlay(
  () => import('../../../ds-bot/src/client/browser-pane.js'),
  'BotPanel',
  /\/browser-pane(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazySideAppOpens = lazyOverlay(
  () => import('../../../ds-bot/src/client/side-app-opens.js'),
  'SideAppOpens',
  /\/side-app-opens(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyNewChat = lazyOverlay(
  () => import('../../../ds-bot/src/client/new-chat.js'),
  'NewChat',
  /\/new-chat(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyInboxPane = lazyOverlay(
  () => import('../../../ds-bot/src/client/inbox.js'),
  'InboxPane',
  /\/inbox(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyCommandPalette = lazyOverlay(
  () => import('../../../ds-bot/src/client/palette.js'),
  'CommandPalette',
  /\/palette(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyGroupSearch = lazyOverlay(
  () => import('../../../ds-bot/src/client/group-search.js'),
  'GroupSearch',
  /\/group-search(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyExchangeDialog = lazyOverlay(
  () => import('../../../ds-bot/src/client/exchange.js'),
  'ExchangeDialog',
  /\/exchange(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyGroupActivityDialog = lazyOverlay(
  () => import('../../../ds-bot/src/client/group-activity.js'),
  'GroupActivityDialog',
  /\/group-activity(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyVoiceMode = lazyOverlay(
  () => import('../../../ds-bot/src/client/voice.js'),
  'VoiceMode',
  /\/voice(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyContextMenu = lazyOverlay(
  () => import('../../../ds-bot/src/client/context-menu.js'),
  'ContextMenu',
  /\/context-menu(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyMemoryDialog = lazyOverlay(
  () => import('../../../ds-bot/src/client/memory-panel.js'),
  'MemoryDialog',
  /\/memory-panel(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyTelemetryNotice = lazyOverlay(
  () => import('../../../ds-bot/src/client/privacy-page.js'),
  'TelemetryNotice',
  /\/privacy-page(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyReleaseNotesDialog = lazyOverlay(
  () => import('../../../ds-bot/src/client/release-notes-dialog.js'),
  'ReleaseNotesDialog',
  /\/release-notes-dialog(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
const LazyOpeningCover = lazyOverlay(
  () => import('../../../ds-bot/src/client/opening.js'),
  'OpeningCover',
  /\/opening(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

export function Overlays({ useRoster, useUi, useSessions, useSessionStatus, useActivity, useWork, useComputer, useRegistry, useBrowserPages, useBrowserTabs, useBrowserHolds, useBotCompletions, useUpdate, useFrame, useSidebarPref, useSettingsShellHeld, dsh, dshBridgeProps, actions, workspace }) {
  const {
    roster,
    ui,
    groupActivity,
    activityRoom,
    activityBot,
    updateNotesUrl,
    layout,
    shown,
    pane,
    settings,
    settingsLeaving,
    owner,
    memoryLeaving,
    menu,
    menuLeaving,
    opening,
    rnCurrent,
    releaseNotesOpen,
    releaseNotesLeaving,
    closeReleaseNotes,
    noticeOpen,
    noticeLeaving,
    dismissNotice,
    paletteToken,
    groupSearchToken,
  } = useOverlayState({
    useRoster,
    useUi,
    useSessions,
    useRegistry,
    useUpdate,
    useFrame,
    useSidebarPref,
    useSettingsShellHeld,
    actions,
    panelLingerMs: PANEL_LINGER_MS,
  })

  // Keep cold start minimal, then warm high-frequency overlays both on pointer/focus intent
  // (80-200ms ahead of click) and in staggered idle slices after the first chat is ready so
  // first-click opens synchronously without hitting React 19's 300ms Suspense reveal throttle.
  const workspacePreloadRef = useRef(workspace?.preload)
  workspacePreloadRef.current = workspace?.preload
  useEffect(() => {
    if (
      globalThis.IS_REACT_ACT_ENVIRONMENT === true
      || typeof document === 'undefined'
      || typeof document.addEventListener !== 'function'
    ) {
      return undefined
    }
    const coreReady = () => (
      LazyBotPanel.isLoaded?.() === true
      && LazyInboxPane.isLoaded?.() === true
      && LazyCommandPalette.isLoaded?.() === true
      && LazyNewChat.isLoaded?.() === true
      && LazyContextMenu.isLoaded?.() === true
      && SettingsDialog.isLoaded?.() === true
      && LazyMemoryDialog.isLoaded?.() === true
      && LazyGroupSearch.isLoaded?.() === true
    )
    if (coreReady()) return undefined
    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      document.removeEventListener('pointerover', onIntent, true)
      document.removeEventListener('pointerdown', onIntent, true)
      document.removeEventListener('focusin', onIntent, true)
    }
    const onIntent = (event) => {
      if (coreReady()) {
        detach()
        return
      }
      const target = event?.target
      if (!target || typeof target.closest !== 'function') return
      if (target.closest('.bt-pill')) {
        LazyBotPanel.preload?.()
        LazyMemoryDialog.preload?.()
        workspacePreloadRef.current?.()
      } else if (target.closest('.bt-ib-trigger')) {
        LazyInboxPane.preload?.()
      } else if (target.closest('.bt-account, .bt-account-menu, .dsb-settings')) {
        preloadSettingsDialog()
      } else if (target.closest('.bt-side-top button, .bt-leftcol-foot-rail button')) {
        LazyCommandPalette.preload?.()
        LazyNewChat.preload?.()
        LazyInboxPane.preload?.()
      } else if (target.closest('.bt-head-search')) {
        LazyGroupSearch.preload?.()
      } else if (target.closest('.bt-update-btn')) {
        LazyReleaseNotesDialog.preload?.()
      } else if (event.type === 'pointerdown' && event.button === 2 && target.closest('.bt-row, .bt-tile, .bt-item')) {
        LazyContextMenu.preload?.()
      }
    }
    document.addEventListener('pointerover', onIntent, { capture: true, passive: true })
    document.addEventListener('pointerdown', onIntent, { capture: true, passive: true })
    document.addEventListener('focusin', onIntent, { capture: true, passive: true })
    return detach
  }, [])

  const rosterReady = roster.ready === true
  useEffect(() => {
    if (!rosterReady) return undefined
    const cancel1 = scheduleIdlePreload(() => {
      LazyBotPanel.preload?.()
      LazyInboxPane.preload?.()
    }, 150, 500)
    const cancel2 = scheduleIdlePreload(() => {
      LazyCommandPalette.preload?.()
      LazyNewChat.preload?.()
      LazyContextMenu.preload?.()
    }, 350, 700)
    const cancel3 = scheduleIdlePreload(() => {
      preloadSettingsDialog()
      LazyMemoryDialog.preload?.()
      LazyGroupSearch.preload?.()
      workspacePreloadRef.current?.()
    }, 600, 900)
    return () => {
      cancel1()
      cancel2()
      cancel3()
    }
  }, [rosterReady])

  const wrap = node => h(Suspense, { fallback: null }, node)

  const hasSideAppOpens = roster.sideAppOpens !== undefined && roster.sideAppOpens !== null && Object.keys(roster.sideAppOpens).length > 0
  const sideAppOpensMounted = useRef(false)
  if (hasSideAppOpens) sideAppOpensMounted.current = true
  return h(Fragment, null,
    h(OverlayBoundary, { key: 'ds-bot:notifications', name: 'notifications', notify: false },
      wrap(h(LazyNotificationWatcher, { useSessions, useSessionStatus, useRoster, useWork, useBotCompletions, useRegistry, actions }))),
    sideAppOpensMounted.current ? h(OverlayBoundary, { key: 'ds-bot:side-app-opens', name: 'side-app-opens', notify: false },
      wrap(h(LazySideAppOpens, { useRoster, useSessions, actions }))) : null,
    opening ? h(OverlayBoundary, { name: 'opening', reset: opening.id, notify: false },
      createPortal(wrap(h(LazyOpeningCover, { model: opening, column: layout.column, onNewSession: actions?.recoverOpening, onRetry: actions?.retryOpening })), document.body)) : null,
    pane ? h(OverlayBoundary, {
      name: 'panel', active: shown !== null, notify: shown !== null,
      reset: `${roster.byId[pane.id]?.id ?? roster.roomsById[pane.id]?.id ?? pane.id}:${pane.view}:${pane.tab ?? ''}:${pane.side ?? ''}:${pane.task?.botId ?? ''}:${pane.task?.taskId ?? ''}:${pane.fileTab ?? ''}:${workspace?.active ?? ''}`,
      onDismiss: () => actions.closePanel?.(), actions,
    }, createPortal(wrap(h(LazyBotPanel, { pane, leaving: shown === null, covered: coversConversation(ui), room: layout.room, overlay: layout.panel === 'overlay', roster, actions, useSessions, useSessionStatus, useActivity, useWork, useComputer, useBrowserTabs, useBrowserPages, useBrowserHolds, workspace, fileTabs: ui.fileTabs?.[roster.byId[pane.id]?.id ?? roster.roomsById[pane.id]?.id ?? pane.id] ?? NO_TABS })), document.body)) : null,
    ui.newChat ? h(OverlayBoundary, {
      name: 'new-chat', reset: `${ui.newChat}:${ui.newChatSection ?? ''}`,
      onDismiss: () => (actions.closeNewChat ?? actions.closeOverlay)?.(), actions,
    }, createPortal(wrap(h(LazyNewChat, { key: `${ui.newChat}:${ui.newChatSection ?? ''}`, mode: ui.newChat, sectionId: ui.newChatSection ?? null, paneLeft: layout.column, roster, actions })), document.body)) : null,
    ui.inbox === true && !ui.newChat ? h(OverlayBoundary, {
      name: 'inbox', reset: 'inbox',
      onDismiss: () => actions.closeInbox?.(), actions,
    }, createPortal(wrap(h(LazyInboxPane, { paneLeft: layout.column, modal: !ui.settings && !settings, roster, actions, useSessions, useWork, useComputer, useSessionStatus, useBotCompletions, useBrowserHolds, useBrowserTabs, useBrowserPages })), document.body)) : null,
    ui.palette ? h(OverlayBoundary, {
      name: 'palette', reset: paletteToken,
      onDismiss: () => actions.closePalette?.(paletteToken), actions,
    }, createPortal(wrap(h(LazyCommandPalette, { key: ui.palette.token, start: ui.palette.query, token: ui.palette.token, roster, actions, useSessions })), document.body)) : null,
    ui.groupSearch && roster.roomsById[ui.groupSearch.roomId]
      ? h(OverlayBoundary, {
          name: 'group-search', reset: groupSearchToken,
          onDismiss: () => actions.closeGroupSearch?.(groupSearchToken), actions,
        }, createPortal(wrap(h(LazyGroupSearch, { key: ui.groupSearch.token, room: roster.roomsById[ui.groupSearch.roomId], roster, token: ui.groupSearch.token, actions })), document.body))
      : null,
    ui.exchange ? h(OverlayBoundary, {
      name: 'exchange', reset: Array.isArray(ui.exchange) ? ui.exchange.join(':') : String(ui.exchange),
      onDismiss: () => (actions.closeExchange ?? actions.closeOverlay)?.(), actions,
    }, createPortal(wrap(h(LazyExchangeDialog, { pair: ui.exchange, paneLeft: layout.column, roster, actions })), document.body)) : null,
    activityBot && activityRoom?.members.includes(activityBot.id) ? h(OverlayBoundary, {
      name: 'group-activity', reset: groupActivity, onDismiss: actions.closeGroupActivity, actions,
    }, createPortal(wrap(h(LazyGroupActivityDialog, { selection: groupActivity, room: activityRoom, bot: activityBot, actions, useWork, useComputer, readOnly: Boolean(roster.readOnly) })), document.body)) : null,
    ui.voice ? h(OverlayBoundary, {
      name: 'voice', reset: ui.voice,
      onDismiss: () => actions.closeVoice?.(), actions,
    }, createPortal(wrap(h(LazyVoiceMode, { key: ui.voice, sessionId: ui.voice, paneLeft: layout.column, roster, actions, useSessions, useSessionStatus })), document.body)) : null,
    menu ? h(OverlayBoundary, {
      name: 'menu', active: !menuLeaving, notify: !menuLeaving,
      reset: `${menu.kind ?? ''}:${menu.id}:${menu.x}:${menu.y}`,
      onDismiss: () => actions.closeMenu?.(), actions,
    }, createPortal(wrap(h(LazyContextMenu, { key: `${menu.kind ?? ''}:${menu.id}:${menu.x}:${menu.y}`, menu, roster, actions, useWork, useSessions, leaving: menuLeaving })), document.body)) : null,
    settings ? h(OverlayBoundary, {
      name: 'settings', active: !settingsLeaving, notify: !settingsLeaving,
      reset: `${settings.page}:${settings.id ?? ''}`,
      onDismiss: () => actions.closeSettings?.(), actions,
    }, createPortal(h(SettingsDialog, { page: settings.page, id: settings.id, roster, actions, useUpdate, dsh, dshBridgeProps, leaving: settingsLeaving }), document.body)) : null,
    owner ? h(OverlayBoundary, {
      name: 'memory', active: !memoryLeaving, notify: !memoryLeaving,
      reset: owner.id,
      onDismiss: () => actions.closeMemory?.(), actions,
    }, createPortal(wrap(h(LazyMemoryDialog, { key: owner.id, owner, actions, leaving: memoryLeaving })), document.body)) : null,
    noticeOpen ? h(OverlayBoundary, {
      name: 'telemetry-notice', active: !noticeLeaving, notify: false,
      onDismiss: dismissNotice, actions,
    }, createPortal(wrap(h(LazyTelemetryNotice, { actions, leaving: noticeLeaving, onDone: dismissNotice })), document.body)) : null,
    releaseNotesOpen ? h(OverlayBoundary, {
      name: 'release-notes', active: !releaseNotesLeaving, notify: !releaseNotesLeaving,
      reset: `${releaseNotesOpen.mode ?? 'manual'}:${releaseNotesOpen.current ?? rnCurrent ?? ''}`,
      onDismiss: closeReleaseNotes, actions,
    }, createPortal(wrap(h(LazyReleaseNotesDialog, {
      mode: releaseNotesOpen.mode ?? 'manual',
      current: releaseNotesOpen.current ?? rnCurrent,
      notesUrl: releaseNotesOpen.notesUrl ?? updateNotesUrl,
      leaving: releaseNotesLeaving,
      readOnly: Boolean(roster.readOnly),
      actions,
      onClose: closeReleaseNotes,
    })), document.body)) : null)
}
