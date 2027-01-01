import { STORAGE } from '../../../ds-bot/src/client/storage.js'
import { activityTime } from '../../../ds-bot/src/shared/conversation-order.js'

export const groupModes = { none: 'No grouping', folder: 'Working folder', month: 'Month updated', status: 'Session status' }
export const sortModes = { updated: 'Last updated', prompt: 'Last prompt', manual: 'Manual order' }
const storageKey = STORAGE.classicListView
const strings = value => Array.isArray(value) ? [...new Set(value.filter(id => typeof id === 'string'))] : []

export function readListView(defaultGroup = 'none', collapsed = []) {
  let saved
  try { saved = JSON.parse(globalThis.localStorage.getItem(storageKey)) } catch { /* storage unavailable */ }
  return {
    group: typeof saved?.group === 'string' && Object.hasOwn(groupModes, saved.group) ? saved.group : defaultGroup,
    sort: typeof saved?.sort === 'string' && Object.hasOwn(sortModes, saved.sort) ? saved.sort : 'updated',
    archived: saved?.archived === true,
    manual: strings(saved?.manual),
    collapsed: saved ? strings(saved.collapsed) : collapsed,
  }
}

export function saveListView(view) {
  try { globalThis.localStorage.setItem(storageKey, JSON.stringify(view)) } catch { /* storage unavailable */ }
}

export function classicListRow(id, row, index, running) {
  return {
    id, index, cwd: row?.cwd || '', blank: row?.blank === true,
    title: row?.blank === true ? '' : (row?.displayTitle?.trim() || row?.title?.trim() || ''),
    at: activityTime(row?.updatedAt),
    prompt: Math.max(activityTime(row?.projectionValues?.sessionListMetadata?.lastPromptAt), activityTime(row?.lastPromptAt)),
    running: running ?? row?.running === true,
    active: (row?.retainedBy?.mainView ?? 0) > 0,
  }
}

export function folderGroupKey(path) {
  const windows = /^(?:[a-z]:[\\/]|[\\/]{2}[^\\/])/i.test(path)
  const canonical = windows ? path.replace(/\\/g, '/').toLowerCase() : path
  return 'folder:' + (canonical.replace(/\/+$/, '') || canonical)
}

function groupFor(row, view) {
  if (view.group === 'folder') {
    const name = row.cwd.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || row.cwd
    return { key: folderGroupKey(row.cwd), name, label: 'No working folder', path: row.cwd }
  }
  if (view.group === 'status') {
    const label = view.archived ? 'Archived sessions' : row.running ? 'Running' : row.blank ? 'New session' : 'Idle'
    return { key: 'status:' + label, label }
  }
  if (view.group === 'month') {
    const date = new Date(row.at)
    const month = row.at ? date.getFullYear() + '-' + String(date.getMonth() + 1).padStart(2, '0') : ''
    return { key: 'month:' + month, name: month, label: 'Unknown month' }
  }
  return { key: '' }
}

export function orderClassicRows(rows, view) {
  const rank = new Map(view.manual.map((id, index) => [id, index]))
  return [...rows].sort((a, b) => {
    if (view.sort === 'manual') {
      const diff = (rank.get(a.id) ?? -1) - (rank.get(b.id) ?? -1)
      if (diff) return diff
    }
    if (view.sort === 'prompt' && a.prompt !== b.prompt) return b.prompt - a.prompt
    return b.at - a.at || b.index - a.index
  })
}

export function classicListGroups(sorted, view) {
  const groups = new Map()
  const names = new Set()
  const duplicates = new Set()
  for (const row of sorted) {
    const group = groupFor(row, view)
    if (!groups.has(group.key)) {
      groups.set(group.key, { ...group, rows: [] })
      if (group.path && names.has(group.name)) duplicates.add(group.name)
      names.add(group.name)
    }
    groups.get(group.key).rows.push(row)
  }
  for (const group of groups.values()) {
    if (duplicates.has(group.name)) group.name = group.path
  }
  return [...groups.values()]
}

// Swap the two visible neighbours while preserving ranks belonging to other groups or views.
export function moveClassicRow(saved, rows, id, neighbour) {
  const known = new Set(saved)
  const ids = [...rows.map(row => row.id).filter(key => !known.has(key)), ...saved]
  const from = ids.indexOf(id)
  const to = ids.indexOf(neighbour)
  if (from < 0 || to < 0) return saved
  ids[from] = neighbour
  ids[to] = id
  return ids
}

export function classicShortcutRows(roster, byId, status, view = readListView()) {
  if (view.archived) return []
  const rows = (roster?.agents?.[0]?.sessions ?? []).map((id, index) =>
    classicListRow(id, byId?.[id], index, status?.get(id)?.running))
  return classicListGroups(orderClassicRows(rows, view), view)
    .filter(group => !view.collapsed.includes(group.key)).flatMap(group => group.rows)
}

export function navigateClassicShortcut(team, shownId, slot, delta, focusComposer) {
  navigateClassicShortcuts(team, shownId, [{ slot, delta }], focusComposer)
}

export function navigateClassicShortcuts({ snapshots, actions }, shownId, steps, focusComposer) {
  // Read fresh rows after lazy loading, and don't steal a newer navigation.
  if (snapshots.surface?.()?.mode !== 'agent' || (snapshots.shown?.() ?? null) !== shownId) return
  const rows = classicShortcutRows(snapshots.roster?.(), snapshots.sessions?.()?.byId, snapshots.status?.(), snapshots.ui?.()?.classicListView)
  if (!rows.length) return
  let current = rows.findIndex(row => row.id === shownId)
  let target
  for (const { slot, delta } of steps) {
    const index = slot >= 0 ? slot : current < 0 ? 0 : (current + delta + rows.length) % rows.length
    if (!rows[index]) continue
    current = index
    target = rows[index]
  }
  if (!target) return
  actions.openAgentSession?.(target.id)
  focusComposer()
}

// Both lists must be known before discarding preferences shared by active and archived sessions.
export function pruneListPreferences(view, active, archived) {
  const ids = new Set()
  // Status categories are temporary. A missing timestamp or folder is not evidence
  // that the user's saved month or folder has disappeared.
  const keys = new Set()
  let missingMonth = false
  let missingFolder = false
  for (const rows of [active, archived]) {
    for (const row of rows) {
      ids.add(row.id)
      if (!row.at) missingMonth = true
      if (!row.cwd) missingFolder = true
      keys.add(folderGroupKey(row.cwd))
      keys.add(groupFor(row, { group: 'month' }).key)
    }
  }
  const manual = view.manual.filter(id => ids.has(id))
  const collapsed = view.collapsed.filter(key => keys.has(key) || key.startsWith('status:')
    || (missingMonth && key.startsWith('month:')) || (missingFolder && key.startsWith('folder:')))
  return manual.length !== view.manual.length || collapsed.length !== view.collapsed.length ? { manual, collapsed } : null
}
