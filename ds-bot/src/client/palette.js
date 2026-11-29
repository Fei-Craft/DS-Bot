import { createElement as h, Fragment, useEffect, useState } from 'react'
import { FishLogo } from './dsh-primitives.js'
import { isMainOf } from './sources.js'
import { chatRows } from './at-menu.js'
import { currentPart, relativeShort, stripHeader } from './text.js'
import { ChatsIcon, PlusIcon, SearchIcon, PeopleIcon, CloseIcon, GearIcon, FolderIcon, GlobeIcon, KeyboardIcon, SwitchIcon, UnreadIcon } from './icons.js'
import { BotAvatar, RoomAvatar } from './mark.js'
import { sessionEventMessageId } from './message-jump.js'
import { useEscape } from './overlay-hooks.js'
import { QUICK_EDGES, useFlip, useGlide } from './motion.js'
import { t } from './i18n.js'
import { effectiveBinding, formatBindingCaps, isMacPlatform, shortcutsStore } from './shortcuts-model.js'
import { KeyCaps, useShortcutOverrides } from './shortcuts-page.js'

// Search is a command palette: a 560px dialog, a search header, and 49px
// rows (24px avatar, title, subtitle). Bots and groups match on name and role; past
// messages match on their text.
//
// `mode: 'reference'` is the same dialog with one job: pick a chat to quote into the
// composer that opened it (`owner`). It lists the chats `chatRows` offers and nothing
// else — no Bots to switch to, no messages — and a pick hands the mention back to the
// composer, which inserts it at the caret it captured before this opened.
const PALETTE_EXIT_MS = 160
export function CommandPalette({ start, token, mode = 'search', owner, roster, actions, useSessions }) {
  const reference = mode === 'reference'
  const [query, setQuery] = useState(start ?? '')
  const [cursor, setCursor] = useState(0)
  const [leaving, setLeaving] = useState(false)
  const wanted = query.trim().toLowerCase()
  const close = () => {
    if (leaving) return
    setLeaving(true)
    setTimeout(() => actions.closePalette(token), PALETTE_EXIT_MS)
  }
  useEscape(close)
  const rooms = new Map(roster.rooms.map(room => [currentPart(room), room]))
  const ids = [...roster.bots.map(currentPart), ...rooms.keys()]
  const found = useSessions((list) => {
    // Referring to a chat never searches message text: the empty result keeps every
    // keystroke free of a team-wide scan.
    if (reference || wanted.length < 2) return '[]'
    const hits = []
    for (const id of ids) {
      const outline = list.projectionsBySession?.[id]?.values?.turnOutline ?? list.byId[id]?.projectionValues?.turnOutline
      if (!Array.isArray(outline)) continue
      const hidden = roster.exchangeTurns[id] ?? []
      for (let index = outline.length - 1; index >= 0 && hits.length < 30; index -= 1) {
        const entry = outline[index]
        if (hidden.includes(entry.turn)) continue
        for (const role of ['response', 'prompt']) {
          const text = stripHeader(entry[role] ?? '').replace(/\s+/g, ' ').trim()
          const at = text.toLowerCase().indexOf(wanted)
          if (at < 0) continue
          const from = Math.max(0, at - 24)
          const synthetic = entry._synthetic === true
          const messageId = rooms.has(id)
            ? (role === 'response' ? entry.messageId : undefined)
            : synthetic ? sessionEventMessageId(entry[`${role}Seq`]) : undefined
          hits.push([id, entry.turn, (from > 0 ? '…' : '') + text.slice(from, at + wanted.length + 60), synthetic, role, messageId])
          break
        }
      }
    }
    return JSON.stringify(hits)
  })
  // The reference rows come from the same list the composer's picker would show, cut
  // to the fields a row draws: a serialized copy keeps the store snapshot stable.
  // `updatedAt` rides along so two standalone chats with the same title can still be
  // told apart by when they were last used.
  const chatList = useSessions(list => (reference
    ? JSON.stringify(chatRows(roster, list, owner, query).map(row => ({
      id: row.sessionId, label: row.label, name: row.bot?.name, role: row.bot?.role, updatedAt: row.updatedAt,
    })))
    : '[]'))
  const matchesName = (...fields) => wanted === '' || fields.some(field => (field ?? '').toLowerCase().includes(wanted))
  const sections = []
  // Hooks run on every render whatever the mode; only the rows they feed are branched.
  const overrides = useShortcutOverrides(shortcutsStore)
  const mac = isMacPlatform()
  // Only show local shortcut store keycaps in the desktop own-frontend (where ShortcutsDialog exists);
  // in DSH plugin mode DSH manages its own shortcut bindings.
  const showLocalCaps = typeof actions.openShortcuts === 'function'
  const capsFor = (id) => (showLocalCaps ? formatBindingCaps(effectiveBinding(id, overrides), mac) : [])
  const inAgentMode = typeof actions.surfaceMode === 'function' && actions.surfaceMode() === 'agent'
  const activeSessionId = useSessions((list) => {
    for (const [sid, info] of Object.entries(list.byId ?? {})) {
      if ((info?.retainedBy?.mainView ?? 0) > 0) return sid
    }
    return null
  })
  const activeBotId = (activeSessionId && roster.byId?.[activeSessionId]?.id) || roster.mainBotId || roster.bots?.[0]?.id || null
  const canToggleBrowser = roster.browser !== false && (typeof actions.toggleBrowser === 'function' || typeof actions.openBrowser === 'function')
  if (reference) {
    const chats = JSON.parse(chatList).map(row => ({
      key: row.id,
      icon: h(ChatsIcon),
      title: row.name ?? row.label,
      // A Bot row says what it is; a standalone chat says when it was last used, so
      // two chats sharing a title are still two different rows.
      subtitle: row.name ? row.role : (row.updatedAt ? relativeShort(row.updatedAt) : undefined),
      run: () => actions.pickChatReference({ owner, target: row.id, label: row.label }),
    }))
    if (chats.length) sections.push([t('Conversations'), chats])
  } else {
    const people = [
      ...roster.bots.filter(bot => matchesName(bot.name, bot.role)).map(bot => ({
        key: bot.id, avatar: h(BotAvatar, { bot, size: 24, badge: false, live: false }), title: bot.name,
        subtitle: [bot.role, isMainOf(roster, bot.id) ? t('Main Bot') : ''].filter(Boolean).join(' · '), badge: bot.hidden ? t('Hidden') : undefined,
        run: async () => { if (bot.hidden) await actions.setFlags(bot.id, { hidden: false }); actions.openSession(bot.id) },
      })),
      ...roster.rooms.filter(room => matchesName(room.name)).map(room => ({
        key: room.id, avatar: h(RoomAvatar, { room, roster, size: 24 }), title: room.name, subtitle: t('{count} members', { count: room.members.length }),
        badge: room.hidden ? t('Hidden') : undefined,
        run: async () => { if (room.hidden) await actions.setFlags(room.id, { hidden: false }); actions.openSession(room.id) },
      })),
    ]
    if (people.length) sections.push([t('Bots'), people])
    const agents = (roster.agents ?? []).filter(() => matchesName('DSH Agent')).map(agent => ({
      key: agent.id, avatar: h('span', { className: 'bt-palette-agent' }, h(FishLogo, { size: 18 })), title: 'DSH Agent',
      subtitle: t('Plain dsh session'),
      run: () => actions.openAgent(agent.id),
    }))
    if (agents.length) sections.push(['DSH Agent', agents])
    const messages = JSON.parse(found).map(([id, turn, snippet, synthetic, role, messageId]) => {
      const bot = roster.byId[id]
      const room = rooms.get(id)
      return {
        key: `${id}:${turn}`, title: bot?.name ?? room?.name ?? t('Bot'), subtitle: snippet,
        avatar: bot ? h(BotAvatar, { bot, size: 24, badge: false, live: false }) : h(RoomAvatar, { room, roster, size: 24 }),
        run: () => actions.openSession(id, { turn, snippet, role, ...(synthetic ? { synthetic } : {}), ...(room ? { group: true } : {}), ...(messageId ? { messageId } : {}) }),
      }
    })
    if (messages.length) sections.push([t('Messages'), messages])
    const commands = [
      {
        key: 'cmd:new',
        icon: h(PlusIcon),
        title: t('New chat'),
        shortcut: 'new-chat',
        run: () => (inAgentMode && typeof actions.createClassicSession === 'function'
          ? actions.createClassicSession()
          : actions.openNewChat('new')),
      },
      { key: 'cmd:bot', icon: h(PlusIcon), title: t('Create Bot'), run: () => actions.openNewChat('create') },
      { key: 'cmd:group', icon: h(PeopleIcon), title: t('Create group chat'), run: () => actions.openNewChat('group') },
      !inAgentMode && typeof actions.openInbox === 'function'
        ? { key: 'cmd:inbox', icon: h(UnreadIcon), title: t('Open Inbox'), shortcut: 'inbox', run: () => actions.openInbox() }
        : null,
      typeof actions.setSurface === 'function'
        ? {
          key: 'cmd:surface',
          icon: h(SwitchIcon),
          title: inAgentMode ? t('Switch to Bot mode') : t('Switch to classic Agent mode'),
          shortcut: 'switch-surface',
          run: () => actions.setSurface(inAgentMode ? 'bot' : 'agent'),
        }
        : null,
      !inAgentMode && canToggleBrowser && activeBotId
        ? {
          key: 'cmd:browser',
          icon: h(GlobeIcon),
          title: t('Toggle Bot browser'),
          shortcut: 'browser',
          run: () => (typeof actions.toggleBrowser === 'function' ? actions.toggleBrowser(activeBotId) : actions.openBrowser(activeBotId)),
        }
        : null,
      typeof actions.saveSection === 'function'
        ? { key: 'cmd:section', icon: h(FolderIcon), title: t('New section'), run: () => Promise.resolve(actions.saveSection({})).then((sec) => { if (sec?.id) actions.beginSectionRename?.(sec.id) }) }
        : null,
      { key: 'cmd:settings', icon: h(GearIcon), title: t('Settings'), run: () => actions.openSettings('overview'), shortcut: 'settings' },
      typeof actions.openShortcuts === 'function'
        ? { key: 'cmd:shortcuts', icon: h(KeyboardIcon), title: t('Keyboard shortcuts'), shortcut: 'shortcuts', run: () => actions.openShortcuts() }
        : null,
    ].filter(command => command && matchesName(command.title))
    if (commands.length) sections.push([t('Commands'), commands])
  }
  const rows = sections.flatMap(([, items]) => items)
  const active = Math.min(cursor, Math.max(rows.length - 1, 0))
  const shown = rows.map(row => row.key).join('\n')
  const glide = useGlide(`${active}\n${shown}`, { axis: 'y', ...QUICK_EDGES })
  const listRef = glide.box
  useFlip(listRef, shown, '[data-flip]')
  useEffect(() => {
    listRef.current?.querySelector('[aria-selected=true]')?.scrollIntoView({ block: 'nearest' })
  }, [active, query])
  const choose = (row) => {
    if (!row || leaving) return
    void Promise.resolve(row.run()).catch(error => actions.reportError(error, 'menu'))
    close()
  }
  let index = -1
  return h('div', { className: 'bt-palette-layer', 'data-leaving': leaving || undefined },
    h('div', { className: 'bt-backdrop', onMouseDown: close }),
    h('div', { className: 'bt-palette', role: 'dialog', 'aria-label': reference ? t('Reference a chat') : t('Search'), 'aria-modal': true },
      h('div', { className: 'bt-palette-head' },
        h('span', { className: 'bt-palette-glyph', 'aria-hidden': true }, h(SearchIcon)),
        h('input', {
          autoFocus: true, value: query, placeholder: reference ? t('Search chats') : t('Search Bots, chats and messages'), 'aria-label': reference ? t('Search chats') : t('Search'),
          role: 'combobox', 'aria-expanded': true, 'aria-controls': 'bt-palette-list',
          onChange: (event) => { setQuery(event.target.value); setCursor(0) },
          onKeyDown: (event) => {
            if (event.nativeEvent.isComposing) return
            if (event.key === 'ArrowDown') { event.preventDefault(); setCursor(Math.min(active + 1, rows.length - 1)) }
            else if (event.key === 'ArrowUp') { event.preventDefault(); setCursor(Math.max(active - 1, 0)) }
            else if (event.key === 'Enter') { event.preventDefault(); choose(rows[active]) }
          },
        }),
        query ? h('button', { type: 'button', className: 'bt-palette-clear', 'aria-label': t('Clear search'), onClick: () => { setQuery(''); setCursor(0) } }, h(CloseIcon)) : null),
      h('div', { ref: listRef, id: 'bt-palette-list', className: 'bt-palette-list', role: 'listbox', 'aria-label': t('Results') },
        h('span', { ref: glide.thumb, className: 'bt-thumb', 'aria-hidden': true }),
        rows.length === 0
          ? h('div', { className: 'bt-palette-empty' },
              h('span', { className: 'bt-palette-empty-icon', 'aria-hidden': true }, h(SearchIcon)),
              h('span', { className: 'bt-palette-empty-label' }, t('No results')),
              h('span', { className: 'bt-palette-empty-hint' }, reference ? t('Try a chat title') : t('Try a Bot name or words from a message')))
          : sections.map(([title, items]) => h(Fragment, { key: title },
              h('div', { className: 'bt-palette-section', role: 'presentation', 'data-flip': `section:${title}` }, title),
              items.map((row) => {
                index += 1
                const at = index
                return h('button', {
                  key: row.key, type: 'button', role: 'option', className: 'bt-palette-row', 'aria-selected': at === active, 'data-flip': row.key,
                  onMouseMove: () => { if (cursor !== at) setCursor(at) }, onClick: () => choose(row),
                },
                h('span', { className: 'bt-palette-lead' }, row.avatar ?? h('span', { className: 'bt-palette-cmd' }, row.icon)),
                h('span', { className: 'bt-palette-text' },
                  h('span', { className: 'bt-palette-title' }, row.title),
                  row.subtitle ? h('span', { className: 'bt-palette-sub' }, row.subtitle) : null),
                row.badge ? h('span', { className: 'bt-palette-badge' }, row.badge) : null,
                row.shortcut ? h(KeyCaps, { caps: capsFor(row.shortcut), className: 'bt-palette-kbd' }) : null)
              }))))))
}
