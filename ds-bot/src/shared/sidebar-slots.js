// The sidebar draws section headers and ungrouped Bots, group chats and the DSH
// Agent in one column. `sidebarSlots` is the saved order of that column: one key
// per top-level slot, `bot:<id>` / `room:<id>` / `agent:<id>` / `section:<id>`.
// Entries that are inside a section are drawn by that section, not by this list,
// so their keys are ignored here.
//
// An empty table keeps the order the sidebar had before the table existed:
// ungrouped entries (pinned first, then most active), then the sections in their
// own saved order. That is what makes old teams draw exactly as they did.

/** The slot kinds this table may name. */
export const SLOT_KINDS = Object.freeze(['bot', 'room', 'agent', 'section'])

/**
 * The saved key of one top-level sidebar slot.
 * @param {'bot'|'room'|'agent'|'section'} kind
 * @param {string} id
 */
export function slotKey(kind, id) {
  return `${kind}:${id}`
}

/**
 * A saved key back to its kind and id, or undefined when it is not one we write.
 * @param {unknown} key
 * @returns {{ kind: string, id: string } | undefined}
 */
export function parseSlotKey(key) {
  if (typeof key !== 'string') return undefined
  const at = key.indexOf(':')
  if (at <= 0) return undefined
  const kind = key.slice(0, at)
  const id = key.slice(at + 1)
  if (!SLOT_KINDS.includes(kind) || id === '') return undefined
  return { kind, id }
}

/**
 * A stored table, kept only as far as it is well formed: strings of a kind we
 * write, first occurrence of each key wins, everything else dropped. A team that
 * saved nothing, or a table damaged by hand, then reads as empty — the old order.
 * @param {unknown} value
 * @returns {string[]}
 */
export function cleanSlotOrder(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const keys = []
  for (const key of value) {
    if (parseSlotKey(key) === undefined || seen.has(key)) continue
    seen.add(key)
    keys.push(key)
  }
  return keys
}

/**
 * The table as a drop leaves it: `key` taken out and put back on the side of
 * `target` the pointer was on, or at the end when `target` is null.
 *
 * Two rows next to each other used to be a no-op here, because the target's index
 * was read after the dragged key had already been removed from the list. A row that
 * moves down always lands after its target, whatever side of it the pointer was on.
 * A row let go on itself keeps its place.
 *
 * @param {readonly string[]} keys The column as it is drawn now.
 * @param {string} key The dragged slot key.
 * @param {string | null} target The slot under the pointer, null past the last one.
 * @param {'before' | 'after'} [side] Which side of `target` the pointer was on.
 * @param {string | null} [anchor] A slot that always stays first, the Main Bot tile.
 * @returns {string[]}
 */
export function dropSlotKeys(keys, key, target, side = 'before', anchor = null) {
  // A row let go on itself stays where it is. Without this the row is taken out of the
  // list before its own place is looked up, the target is no longer there, and the row
  // is sent to the end of the column.
  if (key === target) return [...keys]
  const rest = keys.filter(other => other !== key)
  // The Main Bot tile stands above the column, so a pointer on it names the top of
  // the list and nothing is ever placed above the tile.
  if (target !== null && target === anchor) return [key, ...rest]
  const at = target === null ? -1 : rest.indexOf(target)
  if (at === -1) return [...rest, key]
  // Moving down always lands after the row the pointer is on. The pointer half alone
  // is not enough: a tall row (a section frame) let go on its upper half read as
  // "before", which is where the dragged row already stood, so the drop did nothing.
  const from = keys.indexOf(key)
  const onto = keys.indexOf(target)
  const downwards = from !== -1 && onto !== -1 && from < onto
  if (side === 'after' || downwards) return [...rest.slice(0, at + 1), key, ...rest.slice(at + 1)]
  return [...rest.slice(0, at), key, ...rest.slice(at)]
}

/**
 * Where the drop line goes: the boundary the drop lands on. The line names the row
 * it is drawn against and the side of it, and it is read off the column the drop
 * would leave, so it always matches what `dropSlotKeys` does with the same pointer —
 * a row dragged down is drawn under its target even when the pointer was on the
 * target's upper half.
 *
 * The dragged row is still drawn in the place it stood while it is dragged, which is
 * why the line names its neighbour instead of the row after the pointer.
 *
 * @param {readonly string[]} keys The column as it is drawn now.
 * @param {string} key The dragged slot key.
 * @param {string | null} target The slot under the pointer, null past the last one.
 * @param {'before' | 'after'} [side] Which side of `target` the pointer was on.
 * @param {string | null} [anchor] A slot that always stays first, the Main Bot tile.
 * @returns {{ key: string, side: 'before' | 'after' } | null} Nothing when the row is
 * let go on itself, since it moves nowhere at all. A drop that leaves the column as it
 * was still names the row's own place, so the line marks where the row will stay.
 */
export function dropIndicatorBoundary(keys, key, target, side = 'before', anchor = null) {
  // A row let go on itself moves nowhere.
  if (key === target) return null
  const next = dropSlotKeys(keys, key, target, side, anchor)
  const at = next.indexOf(key)
  // The top of the column: under the Main Bot tile when there is one, otherwise
  // above the row that now follows it.
  if (at === 0) {
    if (anchor !== null) return { key: anchor, side: 'after' }
    return next.length > 1 ? { key: next[1], side: 'before' } : null
  }
  if (at > 0) return { key: next[at - 1], side: 'after' }
  return null
}

/**
 * Which row a pointer height names, and which side of it. A row splits at its middle,
 * so a row let go over the lower half of the row above it lands after that row instead
 * of reading as the place it already had. `index === rows.length` is past the last row.
 *
 * @param {readonly { top: number, bottom: number }[]} rows In draw order.
 * @param {number} y Pointer height, in the same space as the rows.
 * @returns {{ index: number, side: 'before' | 'after' }}
 */
export function dropPointAt(rows, y) {
  for (let index = 0; index < rows.length; index += 1) {
    const row = rows[index]
    if (y < row.top) return { index, side: 'before' }
    if (y <= row.bottom) {
      const middle = row.top + (row.bottom - row.top) / 2
      return { index, side: y < middle ? 'before' : 'after' }
    }
  }
  return { index: rows.length, side: 'after' }
}

/**
 * The section order the table names: sections it lists in that order, then the
 * rest in the order they already had. A section missing from the table (a new one)
 * keeps its place instead of being dropped.
 *
 * @param {readonly { id: string }[]} sections
 * @param {readonly string[]} keys
 */
export function sectionOrderFromSlots(sections, keys) {
  const byId = new Map(sections.map(section => [section.id, section]))
  const seen = new Set()
  const ordered = []
  for (const key of keys) {
    const slot = parseSlotKey(key)
    if (slot === undefined || slot.kind !== 'section' || seen.has(slot.id)) continue
    const section = byId.get(slot.id)
    if (section === undefined) continue
    seen.add(slot.id)
    ordered.push(section)
  }
  for (const section of sections) {
    if (seen.has(section.id)) continue
    seen.add(section.id)
    ordered.push(section)
  }
  return ordered
}

/**
 * The table with its section slots re-filled from `sectionIds`, in place: the rows
 * between them keep the places the user put them in. Sections left over are added at
 * the end; a slot naming a section that is gone is dropped.
 *
 * @param {readonly string[]} keys
 * @param {readonly string[]} sectionIds
 */
export function fillSectionSlots(keys, sectionIds) {
  const queue = [...new Set(sectionIds)]
  const out = []
  for (const key of keys) {
    const slot = parseSlotKey(key)
    if (slot === undefined || slot.kind !== 'section') {
      out.push(key)
      continue
    }
    const id = queue.shift()
    if (id !== undefined) out.push(slotKey('section', id))
  }
  for (const id of queue) out.push(slotKey('section', id))
  return out
}

/**
 * The table with one section's slot opened up where it stood: its members take that
 * place, in the order given. A member the table still names elsewhere is moved there
 * instead of left behind — a row dragged through the column before it joined the group
 * keeps its old key, and that key must not survive next to the group's place.
 *
 * A section the table does not name has no place to open: members the table already
 * names keep the place they have, and the rest are added at the end.
 *
 * @param {readonly string[]} keys
 * @param {string} sectionKey
 * @param {readonly string[]} memberKeys
 */
export function expandSectionSlot(keys, sectionKey, memberKeys) {
  const members = [...new Set(memberKeys)]
  const at = keys.indexOf(sectionKey)
  if (at === -1) {
    const fresh = members.filter(key => !keys.includes(key))
    return [...keys, ...fresh]
  }
  const memberSet = new Set(members)
  const before = []
  const after = []
  let opened = false
  for (const key of keys) {
    if (key === sectionKey) {
      opened = true
      continue
    }
    if (memberSet.has(key)) continue
    if (opened) after.push(key)
    else before.push(key)
  }
  return [...before, ...members, ...after]
}

/**
 * The column as one sequence of top-level nodes.
 *
 * @param {readonly { kind: string, item: { id: string, sectionId?: string } }[]} entries
 *   Team entries in the order the sidebar used before the table existed.
 * @param {readonly { id: string }[]} sections Sections in their own saved order.
 * @param {readonly string[]} slots The saved table, already cleaned.
 * @returns {{ type: 'entry', kind: string, id: string, entry: any }[]
 *   | { type: 'section', kind: 'section', id: string, section: any }[]}
 */
export function mixSidebar(entries, sections, slots) {
  const sectionIds = new Set(sections.map(section => section.id))
  const topEntries = entries.filter(entry => (
    entry.item.sectionId === undefined || !sectionIds.has(entry.item.sectionId)
  ))
  const nodeOfEntry = entry => ({ type: 'entry', kind: entry.kind, id: entry.item.id, entry })
  const nodeOfSection = section => ({ type: 'section', kind: 'section', id: section.id, section })
  // Without a table this is today's column, item for item.
  const legacy = [...topEntries.map(nodeOfEntry), ...sections.map(nodeOfSection)]
  if (slots.length === 0) return legacy

  const byKey = new Map()
  for (const entry of topEntries) byKey.set(slotKey(entry.kind, entry.item.id), nodeOfEntry(entry))
  for (const section of sections) byKey.set(slotKey('section', section.id), nodeOfSection(section))

  const shown = new Set()
  const mixed = []
  for (const key of slots) {
    const node = byKey.get(key)
    // A stale key (the Bot was deleted) or an entry now inside a section: the
    // node is not in this column, so the key draws nothing.
    if (node === undefined || shown.has(key)) continue
    shown.add(key)
    mixed.push(node)
  }
  // Anything the table does not name keeps the old fallback order, after the
  // slots it does name: newly created Bots and sections never jump the list.
  for (const node of legacy) {
    const key = node.type === 'section' ? slotKey('section', node.id) : slotKey(node.kind, node.id)
    if (shown.has(key)) continue
    shown.add(key)
    mixed.push(node)
  }
  return mixed
}