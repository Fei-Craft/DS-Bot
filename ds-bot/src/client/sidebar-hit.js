import { dropPointAt, parseSlotKey, slotKey } from '../shared/sidebar-slots.js'

// The drop target of the empty space below the last row: appending to the end of the
// column, which is also how a row leaves a section when it is dropped there.
export const LIST_END = '__end__'

// The anchor that stays first: the Main Bot tile, when the team has one.
export function mainSlotKey(mainBotId) {
  return mainBotId ? slotKey('bot', mainBotId) : null
}

const ATTRIBUTES = [['data-sec-id', 'section'], ['data-bot-id', 'bot'], ['data-room-id', 'room'], ['data-agent-id', 'agent']]

const keyOn = (element) => {
  if (typeof element?.getAttribute !== 'function') return undefined
  for (const [attribute, kind] of ATTRIBUTES) {
    const value = element.getAttribute(attribute)
    if (value !== null && value !== undefined && value !== '') return slotKey(kind, value)
  }
  return undefined
}

// The key of one top-level node of the column, read off the element it drew. A row can
// sit inside a wrapper: the DSH Agent row is `.bt-agent` around its button, and the Main
// Bot tile is `.bt-tile-wrap` around `.bt-tile`. The wrapper is what the column draws,
// its box and its drag handle, but the key is on the child, so read through it. Only one
// level: a section box holds whole rows and must not speak for them.
export function nodeKeyOf(element) {
  const own = keyOn(element)
  if (own !== undefined) return own
  for (const child of element?.children ?? []) {
    const key = keyOn(child)
    if (key !== undefined) return key
  }
  return undefined
}

// The slot a pointer names, from where it sits against the top-level nodes: above a
// node is the line above that node, either half of it splits at its middle, and past
// the last one is the end of the column.
export function slotAtPoint(list, target, y, dragId, mainKey) {
  if (list === null || list === undefined) return null
  const dragging = parseSlotKey(dragId)
  // A section box means "into this section" for a row; for a section it is a place.
  if (dragging?.kind !== 'section' && typeof target?.closest === 'function') {
    const box = target.closest('[data-sec-id]')
    if (box !== null) return { key: box.getAttribute('data-sec-id'), side: 'inside' }
  }
  const rows = []
  const keys = []
  for (const node of list.children ?? []) {
    if (typeof node.getAttribute !== 'function' || node.classList?.contains('bt-slot-end')) continue
    const key = nodeKeyOf(node)
    if (key === undefined) continue
    const rect = node.getBoundingClientRect()
    if (rect.height === 0) continue
    rows.push({ top: rect.top, bottom: rect.bottom })
    keys.push(key)
  }
  const point = dropPointAt(rows, y)
  if (point.index >= keys.length) return { key: LIST_END, side: 'after' }
  // The Main Bot tile is drawn above the column: its top half is the top of the list,
  // so the line goes under it rather than over it.
  if (keys[point.index] === mainKey && point.side === 'before') return { key: mainKey, side: 'after' }
  return { key: keys[point.index], side: point.side }
}

// The node the drop line is drawn on, found by the key it names. A wrapped row is marked
// on its wrapper: an open Agent row then takes the line under its whole block instead of
// between its title and its own Session list.
export function markerNodeOf(list, key) {
  const slot = parseSlotKey(key)
  if (list === null || list === undefined || slot === undefined) return null
  const attribute = { bot: 'data-bot-id', room: 'data-room-id', agent: 'data-agent-id', section: 'data-sec-id' }[slot.kind]
  if (attribute === undefined) return null
  const id = typeof CSS !== 'undefined' && CSS.escape ? CSS.escape(slot.id) : slot.id
  const row = list.querySelector(`[${attribute}="${id}"]`)
  if (row === null) return null
  if (slot.kind === 'agent') return row.closest?.('.bt-agent') ?? row
  if (slot.kind === 'bot') return row.closest?.('.bt-tile-wrap') ?? row
  return row
}
