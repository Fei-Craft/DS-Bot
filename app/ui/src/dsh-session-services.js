import { createSource, deepEqual } from '../../../ds-bot/src/client/sources.js'

function projectSnapshot(sources, project) {
  let previous
  let snapshot
  return {
    getSnapshot() {
      const values = sources.map(source => source.getSnapshot())
      if (!previous || values.some((value, i) => value !== previous[i])) {
        snapshot = project(...values)
        previous = values
      }
      return snapshot
    },
    subscribe(listener) {
      const stops = sources.map(source => source.subscribe(listener))
      return () => { for (const stop of stops) stop() }
    },
  }
}

const emptyWorkspaces = {
  items: [],
  archivedSessionIds: [],
  pinnedSessionIds: [],
  phase: 'pending',
  state: 'idle',
  error: null,
}

export function createDshSessionServices({ shown, sessions, status, roster, fetchImpl = globalThis.fetch }) {
  const workspaceSource = createSource(emptyWorkspaces)
  let subscribers = 0
  let inFlight
  function refreshWorkspaces() {
    if (!subscribers) return
    inFlight ??= Promise.resolve().then(async () => {
      const response = await fetchImpl('api/ui-plugins/workspaces', { cache: 'no-store' })
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      const catalog = await response.json()
      const next = { ...catalog, phase: 'ready', state: 'idle', error: null }
      if (!deepEqual(workspaceSource.getSnapshot(), next)) workspaceSource.set(next)
    }).catch(() => {
      const previous = workspaceSource.getSnapshot()
      if (previous.state !== 'error') {
        workspaceSource.set({ ...previous, state: 'error', error: { code: 'workspace/unavailable', message: 'Workspace list unavailable' } })
      }
    }).finally(() => { inFlight = undefined })
    return inFlight
  }
  const workspaceList = {
    getSnapshot: workspaceSource.getSnapshot,
    subscribe(listener) {
      subscribers += 1
      let stop = workspaceSource.subscribe(() => listener())
      if (subscribers === 1) void refreshWorkspaces()
      return () => {
        if (!stop) return
        stop()
        stop = undefined
        subscribers -= 1
      }
    },
  }
  const list = projectSnapshot([sessions, status, roster, workspaceList], (catalog, statuses, team, workspaces) => {
    const cwdById = new Map()
    for (const workspace of workspaces.items) {
      for (const id of workspace.sessionIds) cwdById.set(id, workspace.path)
    }
    const byId = Object.fromEntries(Object.entries(catalog.byId).map(([id, row]) => {
      const chat = team.byId[id] ?? team.roomsById[id]
      const cwd = cwdById.get(id) ?? row.cwd ?? (chat?.workDir || undefined)
      return [id, {
        blank: false,
        updatedAt: 0,
        retainedBy: {},
        ...row,
        cwd,
        displayTitle: row.displayTitle || row.title || chat?.name || id,
        running: statuses.get(id)?.running ?? row.running ?? false,
      }]
    }))
    return { ids: catalog.ids, byId, phase: team.ready ? 'ready' : 'pending', projectionsBySession: {} }
  })
  const current = projectSnapshot([shown], id => ({
    key: id ?? undefined,
    hooks: {},
    keyedHooks: {},
    props: { sessionId: id ?? undefined },
  }))

  return {
    uiSession: { adapter: { current }, sessionStatus: { getSnapshot: status.getSnapshot, subscribe: status.subscribe } },
    sessions: { list },
    workspaces: { list: workspaceList },
    refreshWorkspaces,
  }
}
