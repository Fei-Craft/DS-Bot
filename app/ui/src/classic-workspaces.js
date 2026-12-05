export function folderKey(path) {
  if (!path) return ''
  if (/^(?:[a-z]:[\\/]|\\\\)/i.test(path)) return path.replaceAll('\\', '/').replace(/\/+$/, '').toLowerCase()
  return path.replace(/\/+$/, '') || '/'
}

export function groupClassicSessions(sessions, rowOf = session => session) {
  const folders = new Map()
  const paths = new Map()
  for (const session of sessions) {
    const row = rowOf(session)
    if (row?.workspaceId && row.cwd) paths.set(row.workspaceId, row.cwd)
  }
  for (const session of sessions) {
    const row = rowOf(session) ?? {}
    const { workspaceId } = row
    const cwd = row.cwd || paths.get(workspaceId)
    const key = folderKey(cwd) || workspaceId || ''
    let folder = folders.get(key)
    if (!folder) {
      folder = { key, workspaceId, cwd, sessions: [] }
      folders.set(key, folder)
    }
    folder.cwd ||= cwd
    folder.sessions.push(session)
  }
  return [...folders.values()]
}
