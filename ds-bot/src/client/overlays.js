import { createElement as h, Fragment } from 'react'
import { NotificationWatcher } from './notifications.js'
import { createPortal } from 'react-dom'
import { CommandPalette } from './palette.js'
import { GroupSearch } from './group-search.js'
import { GroupActivityDialog } from './group-activity.js'
import { NewChat } from './new-chat.js'
import { InboxPane } from './inbox.js'
import { ExchangeDialog } from './exchange.js'
import { VoiceMode } from './voice.js'
import { SettingsDialog } from './settings-entry.js'
import { TelemetryNotice } from './privacy-page.js'
import { ReleaseNotesDialog } from './release-notes-dialog.js'
import { ContextMenu } from './context-menu.js'
import { PANEL_LINGER_MS, BotPanel } from './browser-pane.js'
import { MemoryDialog } from './memory-panel.js'
import { OpeningCover } from './opening.js'
import { OverlayBoundary } from './overlay-boundary.js'
import { SideAppOpens } from './side-app-opens.js'
import { useOverlayState } from './overlay-hooks.js'

const NO_TABS = []

export const coversConversation = ui => Boolean(ui.newChat) || ui.inbox === true

export function Overlays({ useRoster, useUi, useSessions, useSessionStatus, useActivity, useWork, useComputer, useRegistry, useBrowserPages, useBrowserTabs, useBrowserHolds, useBotCompletions, useUpdate, useFrame, useSidebarPref, useSettingsShellHeld, dsh, actions, workspace }) {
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
  return h(Fragment, null,
    h(OverlayBoundary, { key: 'ds-bot:notifications', name: 'notifications', notify: false },
      h(NotificationWatcher, { useSessions, useSessionStatus, useRoster, useWork, useBotCompletions, useRegistry, actions })),
    h(OverlayBoundary, { key: 'ds-bot:side-app-opens', name: 'side-app-opens', notify: false },
      h(SideAppOpens, { useRoster, useSessions, actions })),
    opening ? h(OverlayBoundary, { name: 'opening', reset: opening.id, notify: false },
      createPortal(h(OpeningCover, { model: opening, column: layout.column, onNewSession: actions?.recoverOpening, onRetry: actions?.retryOpening }), document.body)) : null,
    pane ? h(OverlayBoundary, {
      name: 'panel', active: shown !== null, notify: shown !== null,
      reset: `${roster.byId[pane.id]?.id ?? roster.roomsById[pane.id]?.id ?? pane.id}:${pane.view}:${pane.tab ?? ''}:${pane.side ?? ''}:${pane.task?.botId ?? ''}:${pane.task?.taskId ?? ''}:${pane.fileTab ?? ''}:${workspace?.active ?? ''}`,
      onDismiss: () => actions.closePanel?.(), actions,
    }, createPortal(h(BotPanel, { pane, leaving: shown === null, covered: coversConversation(ui), room: layout.room, overlay: layout.panel === 'overlay', roster, actions, useSessions, useSessionStatus, useActivity, useWork, useComputer, useBrowserTabs, useBrowserPages, useBrowserHolds, workspace, fileTabs: ui.fileTabs?.[roster.byId[pane.id]?.id ?? roster.roomsById[pane.id]?.id ?? pane.id] ?? NO_TABS }), document.body)) : null,
    ui.newChat ? h(OverlayBoundary, {
      name: 'new-chat', reset: `${ui.newChat}:${ui.newChatSection ?? ''}`,
      onDismiss: () => (actions.closeNewChat ?? actions.closeOverlay)?.(), actions,
    }, createPortal(h(NewChat, { key: `${ui.newChat}:${ui.newChatSection ?? ''}`, mode: ui.newChat, sectionId: ui.newChatSection ?? null, paneLeft: layout.column, roster, actions }), document.body)) : null,
    ui.inbox === true && !ui.newChat ? h(OverlayBoundary, {
      name: 'inbox', reset: 'inbox',
      onDismiss: () => actions.closeInbox?.(), actions,
    }, createPortal(h(InboxPane, { paneLeft: layout.column, modal: !ui.settings && !settings, roster, actions, useSessions, useWork, useComputer, useSessionStatus, useBotCompletions, useBrowserHolds, useBrowserTabs, useBrowserPages }), document.body)) : null,
    ui.palette ? h(OverlayBoundary, {
      name: 'palette', reset: paletteToken,
      onDismiss: () => actions.closePalette?.(paletteToken), actions,
    }, createPortal(h(CommandPalette, { key: ui.palette.token, start: ui.palette.query, token: ui.palette.token, roster, actions, useSessions }), document.body)) : null,
    ui.groupSearch && roster.roomsById[ui.groupSearch.roomId]
      ? h(OverlayBoundary, {
          name: 'group-search', reset: groupSearchToken,
          onDismiss: () => actions.closeGroupSearch?.(groupSearchToken), actions,
        }, createPortal(h(GroupSearch, { key: ui.groupSearch.token, room: roster.roomsById[ui.groupSearch.roomId], roster, token: ui.groupSearch.token, actions }), document.body))
      : null,
    ui.exchange ? h(OverlayBoundary, {
      name: 'exchange', reset: Array.isArray(ui.exchange) ? ui.exchange.join(':') : String(ui.exchange),
      onDismiss: () => (actions.closeExchange ?? actions.closeOverlay)?.(), actions,
    }, createPortal(h(ExchangeDialog, { pair: ui.exchange, paneLeft: layout.column, roster, actions }), document.body)) : null,
    activityBot && activityRoom?.members.includes(activityBot.id) ? h(OverlayBoundary, {
      name: 'group-activity', reset: groupActivity, onDismiss: actions.closeGroupActivity, actions,
    }, createPortal(h(GroupActivityDialog, { selection: groupActivity, room: activityRoom, bot: activityBot, actions, useWork, useComputer, readOnly: Boolean(roster.readOnly) }), document.body)) : null,
    ui.voice ? h(OverlayBoundary, {
      name: 'voice', reset: ui.voice,
      onDismiss: () => actions.closeVoice?.(), actions,
    }, createPortal(h(VoiceMode, { key: ui.voice, sessionId: ui.voice, paneLeft: layout.column, roster, actions, useSessions, useSessionStatus }), document.body)) : null,
    menu ? h(OverlayBoundary, {
      name: 'menu', active: !menuLeaving, notify: !menuLeaving,
      reset: `${menu.kind ?? ''}:${menu.id}:${menu.x}:${menu.y}`,
      onDismiss: () => actions.closeMenu?.(), actions,
    }, createPortal(h(ContextMenu, { key: `${menu.kind ?? ''}:${menu.id}:${menu.x}:${menu.y}`, menu, roster, actions, useWork, useSessions, leaving: menuLeaving }), document.body)) : null,
    settings ? h(OverlayBoundary, {
      name: 'settings', active: !settingsLeaving, notify: !settingsLeaving,
      reset: `${settings.page}:${settings.id ?? ''}`,
      onDismiss: () => actions.closeSettings?.(), actions,
    }, createPortal(h(SettingsDialog, { page: settings.page, id: settings.id, roster, actions, useUpdate, dsh, leaving: settingsLeaving }), document.body)) : null,
    owner ? h(OverlayBoundary, {
      name: 'memory', active: !memoryLeaving, notify: !memoryLeaving,
      reset: owner.id,
      onDismiss: () => actions.closeMemory?.(), actions,
    }, createPortal(h(MemoryDialog, { key: owner.id, owner, actions, leaving: memoryLeaving }), document.body)) : null,
    noticeOpen ? h(OverlayBoundary, {
      name: 'telemetry-notice', active: !noticeLeaving, notify: false,
      onDismiss: dismissNotice, actions,
    }, createPortal(h(TelemetryNotice, { actions, leaving: noticeLeaving, onDone: dismissNotice }), document.body)) : null,
    releaseNotesOpen ? h(OverlayBoundary, {
      name: 'release-notes', active: !releaseNotesLeaving, notify: !releaseNotesLeaving,
      reset: `${releaseNotesOpen.mode ?? 'manual'}:${releaseNotesOpen.current ?? rnCurrent ?? ''}`,
      onDismiss: closeReleaseNotes, actions,
    }, createPortal(h(ReleaseNotesDialog, {
      mode: releaseNotesOpen.mode ?? 'manual',
      current: releaseNotesOpen.current ?? rnCurrent,
      notesUrl: releaseNotesOpen.notesUrl ?? updateNotesUrl,
      leaving: releaseNotesLeaving,
      readOnly: Boolean(roster.readOnly),
      actions,
      onClose: closeReleaseNotes,
    }), document.body)) : null)
}
