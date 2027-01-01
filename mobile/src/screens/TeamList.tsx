import { useContext, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { FlatList, StyleSheet, Text, View } from 'react-native'
import type { Bot, Room } from '../connection.ts'
import { useTeam } from '../team/context.tsx'
import { roomHasPending } from '../nav/pending.ts'
import { botMarkState, botPreviewKind, hasUnreadBotReply } from '../team/mark-state.ts'
import { isUnread, seenVersion, subscribeSeen } from '../team/seen.ts'
import { agentName, groupSections, mainBotIdsOf, primaryMainBotId, sectionIsCollapsed, type SectionEntry, type TeamSection } from '../team/sections.ts'
import { getLang, rowClock, t } from '../ui/i18n.ts'
import { IconButton, Press } from '../ui/press.tsx'
import { over, type as typeScale, useTheme } from '../ui/tokens.ts'
import { Avatar, RoomAvatar } from '../ui/marks.tsx'
import { MarksShown } from '../ui/avatar/LiveMark.tsx'
import { ChevronRightIcon, DotsIcon, FishLogo, MainStarIcon, PinMarkIcon } from '../ui/icons.tsx'
import { roomTitle, workPhrase, type WorkDetail } from '../ui/phrases.ts'
import { teamListEmptyMessage } from '../nav/team-list-empty.ts'
import { cleanPreview } from './chat/settled.ts'
import { canEditSections, SectionDot, SectionMenu, sectionName, SectionPicker, useSectionWrite } from './section-controls.tsx'

export interface ChatTarget { kind: 'bot' | 'room' | 'agent'; id: string; focus?: string }

type ListRow = SectionEntry | { kind: 'section'; item: TeamSection; count: number; collapsed: boolean }

export function TeamList({ onOpen, query = '', current }: { onOpen: (target: ChatTarget) => void; query?: string; current?: string }) {
  const { team, error, computer, online } = useTeam()
  const { p, dark } = useTheme()
  const hostId = computer?.hostDeviceId ?? ''
  useSyncExternalStore(subscribeSeen, seenVersion)
  // Marks move only in the rows in view, as the desktop's do (avatar/live.js); until the
  // list says which rows those are, all are.
  const shown = useContext(MarksShown)
  const [inView, setInView] = useState<ReadonlySet<string> | null>(null)
  const onViewable = useRef(({ viewableItems }: { viewableItems: { key: string }[] }) => setInView(new Set(viewableItems.map(token => token.key)))).current
  const viewability = useRef({ itemVisiblePercentThreshold: 1 }).current
  const bots = Array.isArray(team?.bots) ? team.bots : []
  const mains = new Set(mainBotIdsOf(team))
  const needle = query.trim().toLowerCase()
  const lang = getLang()
  const canEdit = online && canEditSections(team)
  const [localFolds, setLocalFolds] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [menuId, setMenuId] = useState<string | null>(null)
  const [pickerId, setPickerId] = useState<string | null>(null)
  const { run: writeFold, busy: folding, error: foldError } = useSectionWrite(canEdit && Boolean(team?.sections?.length))
  useLayoutEffect(() => {
    setMenuId(null)
    setPickerId(null)
  }, [hostId])
  const workRooms = team?.work?.rooms ?? {}
  const approvals = (Array.isArray(team?.work?.approvals) ? team.work.approvals : []).filter(a => a?.answerable !== false)

  const grouped = useMemo(() => groupSections(team, needle, roomTitle), [team, needle, lang])
  const emptyMessage = teamListEmptyMessage(team !== null, needle, grouped.count)
  const localKey = (id: string) => `${hostId}:${id}`
  const rows: ListRow[] = [...grouped.mains, ...grouped.ungrouped]
  for (const { section, entries } of grouped.sections) {
    const collapsed = sectionIsCollapsed(section, needle, canEdit ? undefined : localFolds.get(localKey(section.id)))
    rows.push({ kind: 'section', item: section, count: entries.length, collapsed })
    if (!collapsed) rows.push(...entries)
  }
  const toggle = (id: string, collapsed: boolean) => {
    if (needle) return
    if (canEdit) void writeFold({ type: 'fold', id, collapsed })
    else setLocalFolds(prev => new Map(prev).set(localKey(id), collapsed))
  }

  // The line under a name, and whether it asks for the user.
  const botLine = (bot: Bot): { text?: string; waits?: boolean } => {
    const line = botPreviewKind(team, bot)
    if (line.kind === 'answer' || line.kind === 'waiting') return { text: t('Waiting for your answer'), waits: true }
    if (line.kind === 'approval') return { text: t('Waiting for your approval'), waits: true }
    if (line.kind === 'doing') return { text: `${workPhrase(line.doing as WorkDetail | string | undefined)}…` }
    if (line.kind === 'group' && line.groupEntry !== undefined) {
      const room = team?.rooms?.find(r => r.id === line.roomId)
      return { text: `${room !== undefined ? roomTitle(room) : t('a group chat')} · ${workPhrase(line.groupEntry)}…` }
    }
    return { text: cleanPreview(bot.preview) ?? bot.role }
  }
  const roomLine = (room: Room): { text?: string; waits?: boolean } => {
    if (approvals.some(a => a?.roomId === room.id)) return { text: t('Waiting for your approval'), waits: true }
    const members = Array.isArray(workRooms[room.id]) ? workRooms[room.id] : []
    if (members.length > 0) {
      const name = bots.find(b => b.id === members[0]?.botId)?.name ?? ''
      return { text: `${name} · ${workPhrase(members[0])}…${members.length > 1 ? ` +${members.length - 1}` : ''}` }
    }
    return { text: room.preview }
  }

  return (
    <View style={styles.root}>
      {error || foldError ? <Text style={[typeScale.small, { color: p.danger, paddingHorizontal: 20, paddingBottom: 4 }]} accessibilityRole="alert">{error || foldError}</Text> : null}
      <FlatList
        data={rows}
        keyExtractor={entry => `${entry.kind}-${entry.item.id}`}
        contentContainerStyle={styles.list}
        keyboardShouldPersistTaps="handled"
        onViewableItemsChanged={onViewable}
        viewabilityConfig={viewability}
        renderItem={({ item: entry }) => {
          const { id } = entry.item
          if (entry.kind === 'section') {
            const name = sectionName(entry.item)
            return <View style={styles.sectionHead}>
              <Press style={styles.sectionFold} disabled={Boolean(needle) || folding}
                accessibilityLabel={`${name}, ${entry.count}`} accessibilityState={{ expanded: !entry.collapsed, disabled: Boolean(needle) || folding }}
                onPress={() => toggle(id, !entry.collapsed)}>
                <View style={{ transform: [{ rotate: entry.collapsed ? '0deg' : '90deg' }] }}><ChevronRightIcon size={16} color={p.ink2} /></View>
                <SectionDot color={entry.item.color} />
                <Text style={[typeScale.rowName, { color: p.ink, flexShrink: 1 }]} numberOfLines={1}>{name}</Text>
                <Text style={[typeScale.caption, { color: p.ink3 }]}>{entry.count}</Text>
              </Press>
              {canEdit ? <IconButton label={t('Manage section {name}', { name })} onPress={() => setMenuId(id)}><DotsIcon size={20} color={p.ink2} /></IconButton> : null}
            </View>
          }
          const selected = current === id
          // The badge and the avatars in front are ringed in what the row lies on.
          const under = selected ? over(p.active, p.sidebar) : p.sidebar
          const live = shown && (inView === null || inView.has(`${entry.kind}-${id}`))
          const tap = () => onOpen({ kind: entry.kind, id })
          const hold = canEdit && id !== primaryMainBotId(team) && Boolean(team?.sections?.length) ? () => setPickerId(id) : undefined
          if (entry.kind === 'agent') {
            return <ChatRow name={agentName(entry.item)} selected={selected} onPress={tap} onLongPress={hold} pinned={entry.item.pinned === true}
              mark={<View style={[styles.agentMark, { backgroundColor: p.hover }]}><FishLogo size={26} /></View>} />
          }
          if (entry.kind === 'bot') {
            const bot = entry.item
            const replied = hasUnreadBotReply(bot, isUnread(hostId, id, bot.lastBotAt, selected))
            return <ChatRow name={bot.name} main={mains.has(id)} pinned={bot.pinned === true} at={bot.lastAt} line={botLine(bot)} selected={selected} onPress={tap}
              unread={isUnread(hostId, id, bot.lastAt, selected)} onLongPress={hold}
              mark={<MarksShown.Provider value={live}><Avatar bot={bot} dark={dark} size={AVATAR} ring={under} state={botMarkState(team, bot, { replied })} live /></MarksShown.Provider>} />
          }
          const room = entry.item
          const waiting = roomHasPending(team, room)
          const working = (workRooms[id] ?? []).length > 0
          return <ChatRow name={roomTitle(room)} pinned={room.pinned === true} at={room.lastAt} line={roomLine(room)} selected={selected} onPress={tap}
            unread={isUnread(hostId, id, room.lastAt, selected)} onLongPress={hold}
            mark={<View>
              <RoomAvatar room={room} bots={bots} dark={dark} size={AVATAR} ring={under} />
              {waiting ? <View style={[styles.badge, { borderColor: under, backgroundColor: p.accent }]}><Text style={[styles.badgeText, { color: p.accentInk }]}>?</Text></View>
                : working ? <View style={[styles.badge, styles.badgeSmall, { borderColor: under, backgroundColor: p.green }]} /> : null}
            </View>} />
        }}
        ListEmptyComponent={emptyMessage === null ? undefined : (
          <Text style={[typeScale.rowPreview, { color: p.ink3, textAlign: 'center', marginTop: 48 }]} accessibilityLiveRegion="polite">{emptyMessage}</Text>
        )}
      />
      <SectionMenu id={menuId} onClose={() => setMenuId(null)} />
      <SectionPicker id={pickerId} onClose={() => setPickerId(null)} />
    </View>
  )
}

const AVATAR = 44

function ChatRow({ mark, name, main = false, pinned = false, at, line, unread = false, selected, onPress, onLongPress }: {
  mark: ReactNode; name: string; main?: boolean; pinned?: boolean; at?: number; line?: { text?: string; waits?: boolean }; unread?: boolean; selected: boolean; onPress: () => void; onLongPress?: () => void
}) {
  const { p } = useTheme()
  return (
    <Press clip={[styles.rowShape, selected ? { backgroundColor: p.active } : null]} accessibilityLabel={[name, main ? t('Main Bot') : '', at !== undefined && at > 0 ? rowClock(at) : '', line?.text].filter(Boolean).join(', ')} accessibilityState={{ selected }} onPress={onPress} onLongPress={onLongPress} style={styles.row}>
      {mark}
      <View style={styles.rowBody}>
        <View style={styles.line}>
          <Text style={[typeScale.rowName, { color: p.ink, flexShrink: 1, fontWeight: unread ? '600' : '500' }]} numberOfLines={1}>{name}</Text>
          {main ? <MainStarIcon size={14} /> : null}
          {pinned ? <PinMarkIcon size={12} /> : null}
          {at !== undefined && at > 0 ? <Text style={[typeScale.caption, styles.time, { color: p.ink3 }]}>{rowClock(at)}</Text> : null}
        </View>
        {line?.text || unread ? (
          <View style={styles.line}>
            <Text style={[typeScale.rowPreview, { color: line?.waits ? p.accent : p.ink2, flex: 1 }]} numberOfLines={1}>{line?.text ?? ''}</Text>
            {unread ? <View style={[styles.unread, { backgroundColor: p.accent }]} /> : null}
          </View>
        ) : null}
      </View>
    </Press>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  list: { paddingTop: 2, paddingBottom: 12 },
  sectionHead: { flexDirection: 'row', marginHorizontal: 8, marginTop: 4, alignItems: 'center' },
  sectionFold: { flex: 1, minHeight: 44, flexDirection: 'row', alignItems: 'center', paddingHorizontal: 12, gap: 8 },
  rowShape: { marginHorizontal: 8, borderRadius: 14, borderCurve: 'continuous' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 66, paddingVertical: 9, paddingHorizontal: 12 },
  rowBody: { flex: 1, minWidth: 0, gap: 1 },
  line: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  time: { marginLeft: 'auto', paddingLeft: 6, fontVariant: ['tabular-nums'] },
  unread: { width: 8, height: 8, borderRadius: 4, marginLeft: 6 },
  agentMark: { width: AVATAR, height: AVATAR, borderRadius: AVATAR / 2, alignItems: 'center', justifyContent: 'center' },
  badge: { position: 'absolute', bottom: -2, right: -2, width: 18, height: 18, borderRadius: 9, borderWidth: 2, alignItems: 'center', justifyContent: 'center' },
  badgeSmall: { width: 13, height: 13, borderRadius: 7 },
  badgeText: { fontSize: 9, lineHeight: 12, fontWeight: '600', textAlign: 'center', includeFontPadding: false },
})
