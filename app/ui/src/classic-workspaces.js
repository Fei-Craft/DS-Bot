export function groupClassicSessions(sessions, rowOf = session => session) {
  const folders = new Map()
  for (const session of sessions) {
    const { workspaceId, cwd } = rowOf(session) ?? {}
    const key = workspaceId || cwd || ''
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
