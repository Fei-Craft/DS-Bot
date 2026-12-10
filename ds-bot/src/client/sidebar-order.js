import { activityTime, orderConversations } from '../shared/conversation-order.js'
import { currentPart } from './text.js'
import { isMainOf } from './sources.js'

export function orderedTeamEntries(roster, updatedAtOf) {
  const entries = [
    ...(roster.bots ?? []).filter(bot => bot.id !== roster.mainBotId).map(item => ({ kind: 'bot', item })),
    ...(roster.rooms ?? []).map(item => ({ kind: 'room', item })),
    ...(roster.agents ?? []).map(item => ({ kind: 'agent', item })),
  ]
  return orderConversations(entries, ({ kind, item }) => {
    if (kind !== 'agent') {
      const savedAt = kind === 'bot' ? roster.botTails?.[item.id]?.lastAt : item.lastAt
      return Math.max(activityTime(updatedAtOf(currentPart(item))), activityTime(savedAt))
    }
    const ids = Array.isArray(item.sessions) ? item.sessions : []
    return ids.reduce((latest, id) => Math.max(latest, activityTime(updatedAtOf(id))), 0)
  })
}

export function groupTeamEntriesByType(ordered, folds = {}) {
  const direct = { type: 'direct', collapsed: folds?.direct === true, entries: [] }
  const room = { type: 'room', collapsed: folds?.room === true, entries: [] }
  const other = []
  for (const entry of ordered) {
    if (entry.kind === 'bot') direct.entries.push(entry)
    else if (entry.kind === 'room') room.entries.push(entry)
    else other.push(entry)
  }
  return { groups: [direct, room], other }
}

export function sidebarEntryVisible({ kind, item }, roster, activeId) {
  return kind === 'agent' || !item.hidden
    || (kind === 'bot' && (item.id === roster.mainBotId || isMainOf(roster, item.id)))
    || activeId === item.id || activeId === currentPart(item)
}
