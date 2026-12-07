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