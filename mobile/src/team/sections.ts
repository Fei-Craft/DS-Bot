import { orderConversations, reorderIdList } from '../../../ds-bot/src/shared/conversation-order.js'
import type { Agent, Bot, Room, TeamState } from '../connection.ts'

export type TeamSection = NonNullable<TeamState['sections']>[number]
export type SectionEntry = { kind: 'bot'; item: Bot } | { kind: 'room'; item: Room } | { kind: 'agent'; item: Agent }

export const SECTION_NAME_MAX = 32
export const SECTION_COLORS = ['blue', 'orange', 'green', 'violet', 'rose'] as const
export type SectionColor = typeof SECTION_COLORS[number]
export const isSectionColor = (value: unknown): value is SectionColor => SECTION_COLORS.some(color => color === value)
export const mainBotIdsOf = (team: TeamState | null) => team?.mainBotIds ?? (team?.mainBotId ? [team.mainBotId] : [])
export const primaryMainBotId = (team: TeamState | null) => team?.mainBotIds?.[0] ?? team?.mainBotId
export const agentName = (agent: Agent) => agent.name ?? 'DSH Agent'

export function sidebarEntries(team: TeamState | null): SectionEntry[] {
  return [
    ...(team?.bots ?? []).map(item => ({ kind: 'bot' as const, item })),
    ...(team?.agents ?? []).map(item => ({ kind: 'agent' as const, item })),
    ...(team?.rooms ?? []).map(item => ({ kind: 'room' as const, item })),
  ]
}

export function sectionCandidates(team: TeamState | null): SectionEntry[] {
  const primary = primaryMainBotId(team)
  return sidebarEntries(team).filter(({ item }) => !item.hidden && item.id !== primary)
}

export function groupSections(team: TeamState | null, query: string, roomTitle: (room: Room) => string) {
  const needle = query.trim().toLowerCase()
  const matches = (entry: SectionEntry) => {
    const name = entry.kind === 'agent' ? agentName(entry.item) : entry.item.name
    return needle === '' || (name ?? '').toLowerCase().includes(needle) ||
      (entry.kind === 'room' && roomTitle(entry.item).toLowerCase().includes(needle))
  }
  const primary = primaryMainBotId(team)
  const bot = team?.bots?.find(bot => bot.id === primary && !bot.hidden)
  const main: SectionEntry | undefined = bot && { kind: 'bot', item: bot }
  const mains = main && matches(main) ? [main] : []
  const ungrouped: SectionEntry[] = [], ungroupedAgents: SectionEntry[] = []
  const sections = (team?.sections ?? []).map(section => ({ section, entries: [] as SectionEntry[] }))
  const buckets = new Map(sections.map(bucket => [bucket.section.id, bucket.entries]))
  const entries = sectionCandidates(team).filter(matches)
  const ordered = orderConversations(entries, entry => entry.kind === 'agent' ? undefined : entry.item.lastAt)
  for (const entry of ordered) {
    const bucket = buckets.get(entry.item.sectionId ?? '')
    if (bucket) bucket.push(entry)
    else if (entry.kind === 'agent') ungroupedAgents.push(entry)
    else ungrouped.push(entry)
  }
  return { mains, ungrouped: [...ungroupedAgents, ...ungrouped], sections: needle ? sections.filter(bucket => bucket.entries.length) : sections, count: mains.length + entries.length }
}

export const sectionIsCollapsed = (section: TeamSection, query: string, local?: boolean) =>
  query.trim() === '' && (local ?? section.collapsed === true)

export type SectionAction =
  | { type: 'save'; id?: string; name: string; color: SectionColor | null }
  | { type: 'fold'; id: string; collapsed: boolean }
  | { type: 'order'; id: string; step: -1 | 1 }
  | { type: 'delete'; id: string }
  | { type: 'move'; id: string; sectionId: string | null }
  | { type: 'members'; id: string; changes: ReadonlyMap<string, boolean> }

export function sectionRequest(team: TeamState | null, action: SectionAction) {
  if (team === null || team.readOnly) return null
  const sections = team.sections ?? []
  const { id } = action
  const section = sections.find(entry => entry.id === id)
  if (action.type !== 'move' && id !== undefined && !section) return null
  switch (action.type) {
    case 'save': {
      const name = action.name.trim()
      if (!name || name.length > SECTION_NAME_MAX) return null
      return { endpoint: 'section-save', payload: { ...(id === undefined ? {} : { id }), name, color: action.color } }
    }
    case 'fold':
      return { endpoint: 'section-save', payload: { id, collapsed: action.collapsed } }
    case 'order': {
      const index = sections.findIndex(entry => entry.id === action.id)
      const target = sections[index + action.step]
      const ids = target && reorderIdList(sections.map(entry => entry.id), action.id, target.id, action.step < 0 ? 'before' : 'after')
      return ids ? { endpoint: 'section-order', payload: { ids } } : null
    }
    case 'delete':
      return { endpoint: 'section-delete', payload: { id } }
    case 'move': {
      const entry = sectionCandidates(team).find(({ item }) => item.id === id)
      if (!entry || (action.sectionId !== null && !sections.some(section => section.id === action.sectionId)) ||
        (entry.item.sectionId ?? null) === action.sectionId) return null
      return { endpoint: 'set-flags', payload: { id, sectionId: action.sectionId } }
    }
    case 'members': {
      const add: string[] = [], remove: string[] = []
      for (const { item } of sectionCandidates(team)) {
        const wanted = action.changes.get(item.id)
        if (wanted === true && item.sectionId !== id) add.push(item.id)
        if (wanted === false && item.sectionId === id) remove.push(item.id)
      }
      return add.length || remove.length ? { endpoint: 'section-save', payload: { id, add, remove } } : null
    }
  }
}
