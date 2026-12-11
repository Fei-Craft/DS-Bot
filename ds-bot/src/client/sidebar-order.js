import { activityTime, orderConversations } from '../shared/conversation-order.js'
import { slotKey } from '../shared/sidebar-slots.js'
import { currentPart } from './text.js'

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

// The empty space below the last row appends to the end of the column; it is also how a
// row leaves a section when it is dropped there.
export const LIST_END = '__end__'

// The slot the Main Bot tile always keeps, or null when the team has no Main Bot: the
// tile stands above the column, so its key is the anchor a drop at the top names. An
// empty id is no Main Bot either — `slotKey('bot', '')` would name a row that is not there.
export const mainSlotKey = mainBotId => (mainBotId ? slotKey('bot', mainBotId) : null)
