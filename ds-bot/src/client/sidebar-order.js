import { activityTime, orderConversations } from '../shared/conversation-order.js'
import { currentPart } from './text.js'

// Only sessions that affect sidebar conversation ordering (non-main Bots, rooms, and
// DSH Agent sessions) are serialized so archived parts, background tasks, and unrelated
// sessions never trigger full sidebar re-sorts and re-renders.
export function teamActivityStampsJson(roster, list) {
  const byId = list?.byId
  if (!byId || typeof byId !== 'object') return '{}'
  const stamps = {}
  for (const bot of roster.bots ?? []) {
    if (bot.id === roster.mainBotId) continue
    const id = currentPart(bot)
    const at = activityTime(byId[id]?.updatedAt)
    if (at > 0) stamps[id] = at
  }
  for (const room of roster.rooms ?? []) {
    const id = currentPart(room)
    const at = activityTime(byId[id]?.updatedAt)
    if (at > 0) stamps[id] = at
  }
  for (const agent of roster.agents ?? []) {
    const ids = Array.isArray(agent.sessions) ? agent.sessions : []
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]
      const at = activityTime(byId[id]?.updatedAt)
      if (at > 0) stamps[id] = at
    }
  }
  return JSON.stringify(stamps)
}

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
  }, { sections: roster.sections })
}
