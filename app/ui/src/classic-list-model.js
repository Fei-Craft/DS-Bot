import { activityTime } from '../../../ds-bot/src/shared/conversation-order.js'

export const groupModes = { none: 'No grouping', folder: 'Working folder', month: 'Month updated', status: 'Status' }
export const sortModes = { updated: 'Last updated', prompt: 'Last prompt', manual: 'Manual order' }
const storageKey = 'ds-bot:classic-list-view'
const strings = value => Array.isArray(value) ? value.filter(id => typeof id === 'string') : []

export function readListView(defaultGroup = 'none', collapsed = []) {
  let saved
  try { saved = JSON.parse(globalThis.localStorage.getItem(storageKey)) } catch { /* storage unavailable */ }
  return {
    group: Object.hasOwn(groupModes, saved?.group) ? saved.group : defaultGroup,
    sort: Object.hasOwn(sortModes, saved?.sort) ? saved.sort : 'updated',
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
    title: row?.displayTitle || row?.title || '',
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
    return { key: 'month:' + month, name: month, label: 'Unknown' }
  }
  return { key: '' }
}

export function classicListGroups(rows, view) {
  const rank = new Map(view.manual.map((id, index) => [id, index]))
  const sorted = [...rows].sort((a, b) => {
    if (view.sort === 'manual') {
      const diff = (rank.get(a.id) ?? rank.size) - (rank.get(b.id) ?? rank.size)
      if (diff) return diff
    }
    if (view.sort === 'prompt' && a.prompt !== b.prompt) return b.prompt - a.prompt
    return b.at - a.at || b.index - a.index
  })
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
  const ids = [...new Set([...saved, ...rows.map(row => row.id)])]
  const from = ids.indexOf(id)
  const to = ids.indexOf(neighbour)
  if (from < 0 || to < 0) return saved
  ids[from] = neighbour
  ids[to] = id
  return ids
}
