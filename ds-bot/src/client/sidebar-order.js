import { activityTime, orderConversations } from '../shared/conversation-order.js'
import { parseSlotKey, slotKey } from '../shared/sidebar-slots.js'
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

const SLOT_FIELDS = { secId: 'section', botId: 'bot', roomId: 'room', agentId: 'agent' }

// The key of one top-level node of the column, read off the element it drew. A row can
// sit inside a wrapper: the DSH Agent row is `.bt-agent` around its button and the Main
// Bot tile is `.bt-tile-wrap` around `.bt-tile`, so the key is on the child while the
// wrapper is the node the column draws. Exactly one level: a section box holds whole
// rows and must not speak for them.
export function nodeKeyOf(element) {
  for (const node of [element, ...(element?.children ?? [])]) {
    if (typeof node?.getAttribute !== 'function') continue
    for (const field in SLOT_FIELDS) {
      const id = node.dataset?.[field]
      if (id) return slotKey(SLOT_FIELDS[field], id)
    }
  }
}

// The slot the Main Bot tile always keeps, or null when the team has no Main Bot: the
// tile stands above the column, so its key is the anchor a drop at the top names. An
// empty id is no Main Bot either — `slotKey('bot', '')` would name a row that is not there.
export const mainSlotKey = mainBotId => (mainBotId ? slotKey('bot', mainBotId) : null)

// The top-level node a key names, which is also the node the drop line is drawn on.
export function nodeOfKey(list, key) {
  return [...list?.children ?? []].find(node => nodeKeyOf(node) === key) ?? null
}

// The slot a pointer names, from where it sits against the top-level nodes: above a node
// is the line above it, either half of it splits at its middle, and past the last one is
// the end of the column.
export function slotAtPoint(list, target, y, dragId, mainKey) {
  if (!list) return null
  if (parseSlotKey(dragId)?.kind !== 'section' && typeof target?.closest === 'function') {
    const box = target.closest('[data-sec-id]')
    if (box !== null) return { key: box.getAttribute('data-sec-id'), side: 'inside' }
  }
  const rows = []
  for (const node of list.children ?? []) {
    const key = nodeKeyOf(node)
    const rect = node.getBoundingClientRect()
    if (key === undefined || rect.height === 0) continue
    rows.push({ top: rect.top, bottom: rect.bottom, key })
  }
  for (const row of rows) {
    if (y > row.bottom) continue
    const side = y < row.top || y < row.top + (row.bottom - row.top) / 2 ? 'before' : 'after'
    // The Main Bot tile is drawn above the column: its top half is the top of the list,
    // so the line goes under it rather than over it.
    if (row.key === mainKey && side === 'before') return { key: row.key, side: 'after' }
    return { key: row.key, side }
  }
  return { key: LIST_END, side: 'after' }
}
