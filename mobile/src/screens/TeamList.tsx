import { useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { Pressable, StyleSheet, Text, View, SectionList, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native'
import Animated, { useAnimatedStyle, useReducedMotion, useSharedValue, withSpring } from 'react-native-reanimated'
import { orderConversations } from '../../../ds-bot/src/shared/conversation-order.js'
import type { Agent, Bot, Room, TeamState } from '../connection.ts'
import { useTeam } from '../team/context.tsx'
import { roomHasPending } from '../nav/pending.ts'
import { botMarkState, botPreviewKind, botRunning, hasUnreadBotReply } from '../team/mark-state.ts'
import { isUnread, seenVersion, subscribeSeen } from '../team/seen.ts'
import { getLang, t } from '../ui/i18n.ts'
import { inkColor, radius, SPRING_SHAPE, type as typeScale, useTheme } from '../ui/tokens.ts'
import { Avatar, BotMark, RoomAvatar } from '../ui/marks.tsx'
import { MarksShown } from '../ui/avatar/LiveMark.tsx'
import { ChevronRightIcon, FishLogo, PinMarkIcon } from '../ui/icons.tsx'
import { roomTitle, workPhrase, type WorkDetail } from '../ui/phrases.ts'
import { teamListEmptyMessage } from '../nav/team-list-empty.ts'
import { botsInSection, drawerSections, type DrawerSection, type TeamEntry, type TeamSection } from '../team/sections.ts'
import { cleanPreview } from './chat/settled.ts'

export interface ChatTarget { kind: 'bot' | 'room' | 'agent'; id: string; focus?: string }

// The drawer's team list, laid out like the desktop sidebar (sidebar.js): every Main
// Bot as a tile on top, then the other Bots, groups and the DSH Agent under their
// sidebar sections, pinned first, then by their latest message.
export function TeamList({ onOpen, query = '', current }: { onOpen: (target: ChatTarget) => void; query?: string; current?: string }) {
  const { team, error, computer, call } = useTeam()
  const { p, dark } = useTheme()
  const hostId = computer?.hostDeviceId ?? ''
  useSyncExternalStore(subscribeSeen, seenVersion)
  // Marks move only in the rows in view, as the desktop's do (avatar/live.js); until the
  // list says which rows those are, all are.
  const shown = useContext(MarksShown)
  const [inView, setInView] = useState<ReadonlySet<string> | null>(null)
  const onViewable = useRef(({ viewableItems }: { viewableItems: { key: string }[] }) => setInView(new Set(viewableItems.map(token => token.key)))).current
  const viewability = useRef({ itemVisiblePercentThreshold: 1 }).current
  const headerHeight = useRef(0)
  const scrollY = useRef(0)
  const [headerInView, setHeaderInView] = useState(true)
  const [sectionError, setSectionError] = useState<string | null>(null)
  const syncHeaderInView = () => setHeaderInView(headerHeight.current <= 0 || scrollY.current < headerHeight.current)
  const onScroll = (event: NativeSyntheticEvent<NativeScrollEvent>) => {
    scrollY.current = event.nativeEvent.contentOffset.y
    syncHeaderInView()
  }

  const bots = Array.isArray(team?.bots) ? team.bots : []
  const mains = new Set(team?.mainBotIds ?? [])
  const needle = query.trim().toLowerCase()
  useEffect(() => {
    scrollY.current = 0
    setHeaderInView(true)
  }, [needle])
  const lang = getLang()
  const mainList = bots.filter(bot => mains.has(bot.id) && bot.hidden !== true && (needle === '' || (bot.name ?? '').toLowerCase().includes(needle)))
  const agents = Array.isArray(team?.agents) ? team.agents : []
  const sectionSet = useMemo(() => new Set((team?.sections ?? []).map(section => section.id)), [team?.sections])
  // The phone has at most one DSH Agent and keeps its old place above the list unless a
  // desktop section owns it.
  const agentList = agents.filter(agent => (agent.sectionId === undefined || !sectionSet.has(agent.sectionId)) &&
    (needle === '' || agentName(agent).toLowerCase().includes(needle)))
  const workRooms = team?.work?.rooms ?? {}
  const approvals = (Array.isArray(team?.work?.approvals) ? team.work.approvals : []).filter(a => a?.answerable !== false)

  const entries = useMemo<TeamEntry[]>(() => {
    const rooms = Array.isArray(team?.rooms) ? team.rooms : []
    const list: TeamEntry[] = [
      ...bots.filter(bot => !mains.has(bot.id) && bot.hidden !== true).map(bot => ({ kind: 'bot' as const, item: bot })),
      ...rooms.filter(room => room.hidden !== true).map(room => ({ kind: 'room' as const, item: room })),
      ...agents.filter(agent => agent.sectionId !== undefined && sectionSet.has(agent.sectionId)).map(agent => ({ kind: 'agent' as const, item: agent })),
    ]
    const matches = list.filter(entry => needle === '' || entryMatches(entry, needle))
    return orderConversations(matches, entry => entry.kind === 'agent' ? entry.item.createdAt : entry.item.lastAt, { sections: team?.sections })
  }, [bots, team?.rooms, team?.agents, team?.mainBotIds, team?.sections, sectionSet, needle, lang])
  const listSections = useMemo(() => drawerSections(entries, team?.sections, needle !== ''), [entries, team?.sections, needle])

  const toggleSection = (section: TeamSection) => {
    setSectionError(null)
    void call('section-save', { id: section.id, collapsed: section.collapsed !== true }).catch(failure => {
      setSectionError(failure instanceof Error ? failure.message : String(failure))
    })
  }

  const emptyMessage = teamListEmptyMessage(team !== null, needle, mainList.length + agentList.length + entries.length)

  const preview = (bot: Bot): string | undefined => {
    const line = botPreviewKind(team, bot)
    if (line.kind === 'answer') return t('Waiting for your answer')
    if (line.kind === 'approval') return t('Waiting for your approval')
    if (line.kind === 'doing') return `${workPhrase(line.doing as WorkDetail | string | undefined)}…`
    if (line.kind === 'group' && line.groupEntry !== undefined) {
      const room = team?.rooms?.find(r => r.id === line.roomId)
      return `${room !== undefined ? roomTitle(room) : t('a group chat')} · ${workPhrase(line.groupEntry)}…`
    }
    if (line.kind === 'waiting') return t('Waiting for your answer')
    return cleanPreview(bot.preview) ?? bot.role
  }
  const roomPreview = (room: Room): string | undefined => {
    if (approvals.some(a => a?.roomId === room.id)) return t('Waiting for your approval')
    const members = Array.isArray(workRooms[room.id]) ? workRooms[room.id] : []
    if (members.length > 0) {
      const name = bots.find(b => b.id === members[0]?.botId)?.name ?? ''
      return `${name} · ${workPhrase(members[0])}…${members.length > 1 ? ` +${members.length - 1}` : ''}`
    }
    return room.preview
  }

  return (
    <View style={styles.root}>
      {error || sectionError ? <Text style={[typeScale.small, { color: p.danger, paddingHorizontal: 20, paddingBottom: 4 }]} accessibilityRole="alert">{error || sectionError}</Text> : null}
      <SectionList<TeamEntry, DrawerSection<TeamEntry>>
        sections={listSections}
        keyExtractor={drawerKey}
        stickySectionHeadersEnabled
        onViewableItemsChanged={onViewable}
        viewabilityConfig={viewability}
        onScroll={onScroll}
        scrollEventThrottle={100}
        ListHeaderComponent={mainList.length > 0 || agentList.length > 0 ? (
          <View onLayout={event => { headerHeight.current = event.nativeEvent.layout.height; syncHeaderInView() }}>
          {mainList.length > 0 ? <MarksShown.Provider value={shown && headerInView}><View style={styles.tiles}>
            {mainList.map(main => {
              const replied = hasUnreadBotReply(main, isUnread(hostId, main.id, main.lastBotAt, current === main.id))
              return (
                <Pressable key={main.id} accessibilityRole="button" accessibilityLabel={`${main.name}, ${t('Main Bot')}`} onPress={() => onOpen({ kind: 'bot', id: main.id })}
                  style={({ pressed }) => [styles.tile, { backgroundColor: pressed || current === main.id ? p.active : p.hover }]}>
                  <Avatar bot={main} dark={dark} size={52} ring={p.sidebar} main state={botMarkState(team, main, { replied })} live />
                  <Text style={[typeScale.small, { color: p.ink, fontWeight: '600', marginTop: 6 }]} numberOfLines={1}>{main.name}</Text>
                  {main.role ? <View style={[styles.tag, { backgroundColor: p.active }]}><Text style={{ fontSize: 11, lineHeight: 15, color: p.ink2 }} numberOfLines={1}>{main.role}</Text></View> : null}
                </Pressable>
              )
            })}
          </View></MarksShown.Provider> : null}
          {agentList.map(agent => <AgentRow key={agent.id} agent={agent} p={p} selected={current === agent.id} onPress={() => onOpen({ kind: 'agent', id: agent.id })} />)}
          </View>
        ) : undefined}
        renderSectionHeader={({ section: group }) => group.section === null ? null : (
          <View style={[styles.sectionSticky, { backgroundColor: p.sidebar }]}>
            <SectionHeader group={group} team={team} bots={bots} hostId={hostId} current={current} p={p} dark={dark}
              onToggle={() => toggleSection(group.section!)} />
          </View>
        )}
        renderItem={({ item: entry, section: group, index }) => {
          let row: ReactNode
          if (entry.kind === 'bot') {
            const unread = isUnread(hostId, entry.item.id, entry.item.lastAt, current === entry.item.id)
            const replied = hasUnreadBotReply(entry.item, isUnread(hostId, entry.item.id, entry.item.lastBotAt, current === entry.item.id))
            row = <BotRow bot={entry.item} p={p} dark={dark} mains={mains} state={botMarkState(team, entry.item, { replied })} shown={shown && (inView === null || inView.has(`bot-${entry.item.id}`))} preview={preview(entry.item)} selected={current === entry.item.id} unread={unread} onPress={() => onOpen({ kind: 'bot', id: entry.item.id })} />
          } else if (entry.kind === 'agent') {
            row = <AgentRow agent={entry.item} p={p} selected={current === entry.item.id} onPress={() => onOpen({ kind: 'agent', id: entry.item.id })} />
          } else {
            row = <RoomRow room={entry.item} bots={bots} p={p} dark={dark} waiting={roomHasPending(team, entry.item)} preview={roomPreview(entry.item)} selected={current === entry.item.id} unread={isUnread(hostId, entry.item.id, entry.item.lastAt, current === entry.item.id)} working={(workRooms[entry.item.id] ?? []).length > 0} onPress={() => onOpen({ kind: 'room', id: entry.item.id })} />
          }
          // The desktop indents a section's body and draws its guide rail; on a phone the
          // rail stays visible since there is no hover.
          return group.section === null ? row : (
            <View style={[styles.sectionBody, index === group.entries.length - 1 && styles.sectionBodyLast, { borderLeftColor: p.line }]}>{row}</View>
          )
        }}
        ListEmptyComponent={emptyMessage === null ? undefined : (
          <Text style={[typeScale.small, { color: p.ink3, textAlign: 'center', marginTop: 40 }]} accessibilityLiveRegion="polite">{emptyMessage}</Text>
        )}
      />
    </View>
  )
}

// SectionList also hands a section itself to keyExtractor when a section header becomes
// viewable (VirtualizedSectionList._convertViewable); that item carries `key`, not `item`.
function drawerKey(item: TeamEntry | DrawerSection<TeamEntry>): string {
  return 'item' in item ? `${item.kind}-${item.item.id}` : item.key
}

function entryMatches(entry: TeamEntry, needle: string): boolean {
  if (entry.kind === 'agent') return agentName(entry.item).toLowerCase().includes(needle)
  if ((entry.item.name ?? '').toLowerCase().includes(needle)) return true
  return entry.kind === 'room' && roomTitle(entry.item).toLowerCase().includes(needle)
}

// The desktop's section head (sidebar.js SectionBlock): chevron, optional 6px color
// dot, name, count; collapsed, the group's Bot pile and its aggregate state. Its 44px
// touch target keeps the small 12px type of the desktop head.
function SectionHeader({ group, team, bots, hostId, current, p, dark, onToggle }: {
  group: DrawerSection<TeamEntry>; team: TeamState | null; bots: Bot[]; hostId: string; current?: string
  p: ReturnType<typeof useTheme>['p']; dark: boolean; onToggle: () => void
}) {
  const reduced = useReducedMotion()
  const collapsed = group.collapsed
  const turn = useSharedValue(collapsed ? 0 : 90)
  useEffect(() => {
    turn.value = reduced ? (collapsed ? 0 : 90) : withSpring(collapsed ? 0 : 90, SPRING_SHAPE)
  }, [collapsed, reduced, turn])
  const chevron = useAnimatedStyle(() => ({ transform: [{ rotate: `${turn.value}deg` }] }))
  const section = group.section
  const summary = useMemo(
    () => section !== null && collapsed ? summarizeSection(group.entries, team, bots, hostId, current) : null,
    [section, collapsed, group.entries, team, bots, hostId, current],
  )
  if (section === null) return null
  const faces = summary?.faces ?? []
  const status = summary?.status ?? null
  const botCount = summary?.botCount ?? 0
  return (
    <Pressable accessibilityRole="button" accessibilityState={{ expanded: !collapsed }} aria-expanded={!collapsed}
      accessibilityLabel={`${section.name ?? ''}, ${group.entries.length}`}
      accessibilityHint={collapsed ? t('Expand') : t('Collapse')}
      onPress={onToggle}
      style={({ pressed }) => [styles.sectionHead, pressed && { backgroundColor: p.hover }]}>
      <Animated.View style={[styles.sectionChev, chevron]}>
        <ChevronRightIcon size={12} color={p.ink3} />
      </Animated.View>
      {section.color ? <View style={[styles.sectionDot, { backgroundColor: inkColor(section.color, dark) }]} /> : null}
      <Text style={[typeScale.caption, { color: p.ink2, fontWeight: '600', flexShrink: 1 }]} numberOfLines={1}>{section.name}</Text>
      <Text style={[typeScale.caption, { color: p.ink3, fontVariant: ['tabular-nums'] }]}>{group.entries.length}</Text>
      {collapsed && (faces.length > 0 || status !== null) ? (
        <View style={styles.sectionTail}>
          {faces.length > 0 ? (
            <View style={styles.sectionPile}>
              {faces.map((bot, index) => (
                <View key={bot.id} style={[styles.pileItem, index > 0 && styles.pileItemOverlap, { borderColor: p.sidebar }]}>
                  <BotMark bot={bot} dark={dark} size={18} />
                </View>
              ))}
              {botCount > 3 ? <Text style={[typeScale.caption, { color: p.ink3, fontWeight: '600', marginLeft: 3 }]}>+{botCount - 3}</Text> : null}
            </View>
          ) : null}
          {status === 'alert'
            ? <View style={[styles.sectionAlert, { backgroundColor: p.accent }]}><Text style={[styles.sectionAlertText, { color: p.accentInk }]}>?</Text></View>
            : status !== null ? <View style={[styles.sectionStatus, { backgroundColor: status === 'working' ? p.green : p.accent }]} /> : null}
        </View>
      ) : null}
    </Pressable>
  )
}

type SectionStatus = 'alert' | 'working' | 'unread'

interface SectionSummary {
  botCount: number
  faces: Bot[]
  status: SectionStatus | null
}

// What a collapsed section shows: up to three unique Bots by the desktop's pileFaces
// rank (whoever waits for you first, then who is working) and its aggregate state,
// alert > working > unread. botMarkState is read once per Bot.
function summarizeSection(entries: TeamEntry[], team: TeamState | null, bots: Bot[], hostId: string, current?: string): SectionSummary {
  const allBots = botsInSection(entries, bots)
  const states = new Map<string, string>()
  const stateOf = (bot: Bot): string => {
    let state = states.get(bot.id)
    if (state === undefined) {
      const replied = hasUnreadBotReply(bot, isUnread(hostId, bot.id, bot.lastBotAt, current === bot.id))
      state = botMarkState(team, bot, { replied })
      states.set(bot.id, state)
    }
    return state
  }
  let alert = false
  let working = false
  let unread = false
  for (const entry of entries) {
    if (entry.kind === 'bot') {
      const bot = entry.item
      if (stateOf(bot) === 'alert' || bot.blocked != null) alert = true
      if (botRunning(team, bot.id)) working = true
      if (isUnread(hostId, bot.id, bot.lastAt, current === bot.id)) unread = true
    } else if (entry.kind === 'room') {
      if (roomHasPending(team, entry.item)) alert = true
      if ((team?.work?.rooms?.[entry.item.id] ?? []).length > 0) working = true
      if (isUnread(hostId, entry.item.id, entry.item.lastAt, current === entry.item.id)) unread = true
    } else if (team?.work?.agents?.[entry.item.id] !== undefined) {
      working = true
    }
  }
  const faces = allBots
    .map(bot => ({ bot, rank: stateOf(bot) === 'alert' || bot.blocked != null ? 0 : botRunning(team, bot.id) ? 1 : 2 }))
    .sort((a, b) => a.rank - b.rank)
    .slice(0, 3)
    .map(face => face.bot)
  return { botCount: allBots.length, faces, status: alert ? 'alert' : working ? 'working' : unread ? 'unread' : null }
}

function BotRow({ bot, p, dark, mains, state, shown, preview, unread, selected, onPress }: {
  bot: Bot; p: ReturnType<typeof useTheme>['p']; dark: boolean; mains: Set<string>
  state: string; shown: boolean; preview?: string; unread?: boolean; selected?: boolean; onPress: () => void
}) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.row, (pressed || selected) && { backgroundColor: p.hover }]}>
      <MarksShown.Provider value={shown}>
        <Avatar bot={bot} dark={dark} size={36} ring={p.sidebar} main={mains.has(bot.id)} state={state} live />
      </MarksShown.Provider>
      <View style={styles.rowBody}>
        <View style={styles.nameRow}>
          <Text style={[typeScale.rowName, { color: p.ink, flexShrink: 1 }]} numberOfLines={1}>{bot.name}</Text>
          {bot.pinned === true ? <PinMarkIcon size={12} /> : null}
          {unread === true ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p.accent, marginLeft: 'auto' }} /> : null}
        </View>
        {preview ? <Text style={[typeScale.rowPreview, { color: p.ink2 }]} numberOfLines={1}>{preview}</Text> : null}
      </View>
    </Pressable>
  )
}

export const agentName = (agent: Agent) => agent.name ?? 'DSH Agent'

// The DSH Agent's row: DSH's own mark, as the desktop sidebar shows it.
function AgentRow({ agent, p, selected, onPress }: { agent: Agent; p: ReturnType<typeof useTheme>['p']; selected?: boolean; onPress: () => void }) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.row, (pressed || selected) && { backgroundColor: p.hover }]}>
      <View style={[styles.agentMark, { backgroundColor: p.hover }]}><FishLogo size={22} /></View>
      <View style={styles.rowBody}>
        <Text style={[typeScale.rowName, { color: p.ink }]} numberOfLines={1}>{agentName(agent)}</Text>
      </View>
    </Pressable>
  )
}

function RoomRow({ room, bots, p, dark, waiting, preview, unread, working, selected, onPress }: {
  room: Room; bots: Bot[]; p: ReturnType<typeof useTheme>['p']; dark: boolean
  waiting: boolean; preview?: string; unread?: boolean; working: boolean; selected?: boolean; onPress: () => void
}) {
  return (
    <Pressable accessibilityRole="button" onPress={onPress} style={({ pressed }) => [styles.row, (pressed || selected) && { backgroundColor: p.hover }]}>
      <View>
        <RoomAvatar room={room} bots={bots} dark={dark} size={36} ring={p.sidebar} />
        {waiting ? <View style={[styles.waitDot, { borderColor: p.main }]}>
          <View style={[styles.waitIn, { backgroundColor: p.accent }]}><Text style={{ color: '#fff', fontSize: 9, fontWeight: '600', textAlign: 'center', lineHeight: 11 }}>?</Text></View>
        </View> : working ? <View style={[styles.waitDot, { borderColor: p.main }]}><View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p.green }} /></View> : null}
      </View>
      <View style={styles.rowBody}>
        <View style={styles.nameRow}>
          <Text style={[typeScale.rowName, { color: p.ink, flexShrink: 1 }]} numberOfLines={1}>{roomTitle(room)}</Text>
          {room.pinned === true ? <PinMarkIcon size={12} /> : null}
          {unread === true ? <View style={{ width: 8, height: 8, borderRadius: 4, backgroundColor: p.accent, marginLeft: 'auto' }} /> : null}
        </View>
        {preview ? <Text style={[typeScale.rowPreview, { color: p.ink2 }]} numberOfLines={1}>{preview}</Text> : null}
      </View>
    </Pressable>
  )
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  tiles: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'center', gap: 8, paddingHorizontal: 12, paddingTop: 4, paddingBottom: 10 },
  tile: { width: 104, alignItems: 'center', borderRadius: radius.card, paddingTop: 10, paddingBottom: 8, paddingHorizontal: 6 },
  tag: { marginTop: 3, borderRadius: 6, paddingHorizontal: 6, paddingVertical: 2, maxWidth: '100%' },
  row: { flexDirection: 'row', alignItems: 'center', gap: 10, minHeight: 52, paddingVertical: 6, paddingHorizontal: 10, marginHorizontal: 8, borderRadius: 10 },
  rowBody: { flex: 1, minWidth: 0 },
  agentMark: { width: 36, height: 36, borderRadius: 18, alignItems: 'center', justifyContent: 'center' },
  nameRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
  waitDot: { position: 'absolute', bottom: -2, right: -2, width: 18, height: 18, borderRadius: 9, borderWidth: 3, alignItems: 'center', justifyContent: 'center' },
  waitIn: { width: 12, height: 12, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
  sectionSticky: { paddingTop: 2 },
  sectionHead: { flexDirection: 'row', alignItems: 'center', gap: 6, minHeight: 44, paddingHorizontal: 10, marginHorizontal: 8, borderRadius: 10 },
  sectionBody: { marginLeft: 8, borderLeftWidth: 1.5 },
  sectionBodyLast: { marginBottom: 4 },
  sectionChev: { width: 14, alignItems: 'center', justifyContent: 'center' },
  sectionDot: { width: 6, height: 6, borderRadius: 3 },
  sectionTail: { marginLeft: 'auto', flexDirection: 'row', alignItems: 'center', gap: 6 },
  sectionPile: { flexDirection: 'row', alignItems: 'center' },
  pileItem: { borderRadius: 999, borderWidth: 1.5 },
  pileItemOverlap: { marginLeft: -5 },
  sectionStatus: { width: 8, height: 8, borderRadius: 4 },
  sectionAlert: { width: 12, height: 12, borderRadius: 6, alignItems: 'center', justifyContent: 'center' },
  sectionAlertText: { fontSize: 8.5, lineHeight: 12, fontWeight: '600' },
})
