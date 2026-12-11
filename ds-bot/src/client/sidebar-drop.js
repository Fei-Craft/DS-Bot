// 落点计算：只有拖拽真的开始后才用得上，所以整块放在按需加载的模块里，首屏不下载它。
// 排序的渲染期部分（`mixSidebar`）留在 `shared/sidebar-slots.js`。
import { parseSlotKey, slotKey } from '../shared/sidebar-slots.js'
import { LIST_END } from './sidebar-order.js'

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
 * The keys a drop leaves the column in.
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