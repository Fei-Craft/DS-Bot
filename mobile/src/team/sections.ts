import type { Agent, Bot, Room } from '../connection.ts'

// The sidebar section shape the host state carries (host/channel.js state.sections).
export interface TeamSection {
  id: string
  name?: string
  collapsed?: boolean
  color?: string
}

export type TeamEntry =
  | { kind: 'bot'; item: Bot }
  | { kind: 'room'; item: Room }
  | { kind: 'agent'; item: Agent }

export interface DrawerSection<Entry> {
  key: string
  // null for the ungrouped part at the top.
  section: TeamSection | null
  // Every matching entry of this group, also when the group is collapsed: this is the
  // count the header shows.
  entries: Entry[]
  // What the list renders for the group: empty while collapsed.
  data: Entry[]
  collapsed: boolean
}

// The same split the desktop sidebar makes (sidebar.js ungrouped / entriesBySection):
// unknown and missing section ids fall back to the ungrouped part; groups follow
// state.sections order. `ordered` is already ordered by orderConversations (pinned
// first, then recent), so leaving its order alone keeps that order inside a group.
export function drawerSections<Entry extends { item: { sectionId?: string } }>(
  ordered: readonly Entry[],
  sections: readonly TeamSection[] | undefined,
  searching = false,
): DrawerSection<Entry>[] {
  if (ordered.length === 0) return []
  const list = Array.isArray(sections) ? sections : []
  const known = new Set(list.map(section => section.id))
  const buckets = new Map<string, Entry[]>()
  const ungrouped: Entry[] = []
  for (const entry of ordered) {
    const id = entry.item.sectionId
    if (typeof id === 'string' && known.has(id)) {
      const bucket = buckets.get(id)
      if (bucket === undefined) buckets.set(id, [entry])
      else bucket.push(entry)
    } else {
      ungrouped.push(entry)
    }
  }
  const out: DrawerSection<Entry>[] = []
  if (ungrouped.length > 0) {
    out.push({ key: 'ungrouped', section: null, entries: ungrouped, data: ungrouped, collapsed: false })
  }
  for (const section of list) {
    const entries = buckets.get(section.id) ?? []
    // While searching, an empty group header is only noise, and a match is shown even
    // when its group is folded.
    if (searching && entries.length === 0) continue
    const collapsed = !searching && section.collapsed === true
    out.push({
      key: `section-${section.id}`,
      section,
      entries,
      data: collapsed ? [] : entries,
      collapsed,
    })
  }
  return out
}

// The desktop's collapsed "pile": up to three unique Bots of the group, from its own
// Bot entries and the members of its group chats (sidebar.js botsInSec). A room's
// members come first only once, in the order they appear.
export function botsInSection(entries: readonly TeamEntry[], bots: readonly Bot[]): Bot[] {
  const byId = new Map(bots.map(bot => [bot.id, bot]))
  const seen = new Set<string>()
  const out: Bot[] = []
  for (const entry of entries) {
    if (entry.kind === 'bot') {
      if (seen.has(entry.item.id)) continue
      seen.add(entry.item.id)
      out.push(entry.item)
    } else if (entry.kind === 'room') {
      for (const id of entry.item.members ?? []) {
        if (seen.has(id)) continue
        const bot = byId.get(id)
        if (bot === undefined) continue
        seen.add(id)
        out.push(bot)
      }
    }
  }
  return out
}
