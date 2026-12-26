import { currentPart, turnOutlineOf } from './text.js'

const uiStateOf = (ui) => {
  const uiSnap = ui?.getSnapshot?.()
  const inboxOpen = uiSnap?.inbox === true
  const covered = inboxOpen || uiSnap?.chatCovered === true
  const rawTarget = typeof uiSnap?.inboxTarget === 'string' && uiSnap.inboxTarget !== '' ? uiSnap.inboxTarget : null
  return { inboxOpen, covered, rawTarget }
}

export function watchBotCompletions({ roster, sessions, statuses, unread, ui, surface, schedule, onReconcile }) {
  const seen = new Map()
  // Maps sessionId -> exact `seen` turn boundary captured when completionUnread
  // first turned true (or undefined when no outline was available yet). Keeping
  // the earliest numeric boundary ensures a later hidden exchange turn cannot
  // mask an earlier unread visible reply during deferred/Agent-mode scanning.
  const pendingUnread = new Map()
  const isActive = () => !surface || surface.getSnapshot?.()?.mode === 'bot'
  let lastTarget = null
  let pendingTarget = null
  let disposed = false
  let wasActive = isActive()
  let dirty = false
  let forced = false
  let scheduled = false
  let cancelScheduled = null
  let scheduleGen = 0
  let hasSynced = false
  let prevBots
  let prevExchangeTurns
  let prevList
  let prevStatusMap
  let lastCapturedStatusMap
  let prevInboxOpen = false
  let prevCovered = false
  let prevRawTarget = null

  const capturePendingUnread = () => {
    const statusMap = statuses?.getSnapshot()
    if (!statusMap || statusMap === lastCapturedStatusMap) return
    lastCapturedStatusMap = statusMap
    const list = sessions.getSnapshot()
    const exchangeTurns = roster.getSnapshot().exchangeTurns
    for (const [id, status] of statusMap) {
      if (status?.completionUnread !== true || seen.has(id)) continue
      const existing = pendingUnread.get(id)
      // Keep the earliest concrete boundary once captured so subsequent turns
      // (especially hidden exchange turns) never push it past an unread reply.
      if (existing !== undefined) continue
      const outline = turnOutlineOf(list, id)
      if (!Array.isArray(outline)) {
        pendingUnread.set(id, undefined)
        continue
      }
      const row = list.byId[id]
      const latest = outline.at(-1)
      const running = status?.running === true || row?.running === true
      const end = running && !latest?.response ? outline.length - 2 : outline.length - 1
      const closed = outline[end]?.turn ?? -1
      const hidden = exchangeTurns?.[id] ?? []
      if (end >= 0 && !hidden.includes(closed)) {
        pendingUnread.set(id, outline[end - 1]?.turn ?? -1)
      }
    }
  }

  const cancelPending = () => {
    if (!scheduled) return
    scheduled = false
    scheduleGen += 1
    const cancel = cancelScheduled
    cancelScheduled = null
    cancel?.()
  }

  const sync = (force = false) => {
    const team = roster.getSnapshot()
    const list = sessions.getSnapshot()
    const statusMap = statuses?.getSnapshot()
    const { inboxOpen, covered, rawTarget } = uiStateOf(ui)
    if (
      !force
      && hasSynced
      && team.bots === prevBots
      && team.exchangeTurns === prevExchangeTurns
      && list === prevList
      && statusMap === prevStatusMap
      && inboxOpen === prevInboxOpen
      && covered === prevCovered
      && rawTarget === prevRawTarget
    ) {
      return
    }
    hasSynced = true
    prevBots = team.bots
    prevExchangeTurns = team.exchangeTurns
    prevList = list
    prevStatusMap = statusMap
    prevInboxOpen = inboxOpen
    prevCovered = covered
    prevRawTarget = rawTarget
    if (inboxOpen) {
      lastTarget = null
      pendingTarget = null
    } else if (rawTarget !== lastTarget) {
      lastTarget = rawTarget
      pendingTarget = rawTarget
    }
    if (pendingTarget !== null && (list.byId[pendingTarget]?.retainedBy?.mainView ?? 0) > 0) pendingTarget = null
    const previous = unread.getSnapshot()
    const next = {}
    const parts = new Set()
    for (const bot of team.bots) {
      const id = currentPart(bot)
      parts.add(id)
      const row = list.byId[id]
      const active = (row?.retainedBy?.mainView ?? 0) > 0 && !covered && (pendingTarget === null || pendingTarget === id)
      const status = statusMap?.get(id)
      const hidden = team.exchangeTurns?.[id] ?? []
      const outline = turnOutlineOf(list, id)
      if (!Array.isArray(outline)) {
        const liveUnread = status?.completionUnread === true
        const latched = pendingUnread.has(id)
        if (active) {
          pendingUnread.delete(id)
        } else {
          if (liveUnread && !seen.has(id) && !pendingUnread.has(id)) pendingUnread.set(id, undefined)
          if (previous[id] === true || (!seen.has(id) && hidden.length === 0 && (liveUnread || latched))) next[id] = true
        }
        continue
      }
      const latest = outline.at(-1)
      const running = status?.running === true || row?.running === true
      const end = running && !latest?.response ? outline.length - 2 : outline.length - 1
      const closed = outline[end]?.turn ?? -1
      if (active) {
        pendingUnread.delete(id)
        seen.set(id, Math.max(seen.get(id) ?? -1, closed))
        continue
      }
      if (!seen.has(id)) {
        const latchedBoundary = pendingUnread.get(id)
        if (latchedBoundary !== undefined) {
          seen.set(id, latchedBoundary)
        } else {
          // Without a concrete latched boundary (outline was unavailable at the
          // completion edge), check only `closed` so a hidden exchange turn never
          // falsely marks an earlier read history turn unread.
          const hasLatch = pendingUnread.has(id)
          const unreadLatest = end >= 0
            && !hidden.includes(closed)
            && (hasLatch || (status?.completionUnread === true && end === outline.length - 1))
          seen.set(id, unreadLatest ? (outline[end - 1]?.turn ?? -1) : closed)
        }
      }
      pendingUnread.delete(id)
      // DSH clears its flag when any new turn starts. Keep the read boundary
      // instead, so later private completions cannot erase an earlier reply.
      for (let i = end; i >= 0 && outline[i].turn > seen.get(id); i -= 1) {
        if (hidden.includes(outline[i].turn)) continue
        next[id] = true
        break
      }
    }
    for (const id of seen.keys()) if (!parts.has(id)) seen.delete(id)
    for (const id of pendingUnread.keys()) if (!parts.has(id)) pendingUnread.delete(id)
    if (Object.keys(next).length !== Object.keys(previous).length || Object.keys(next).some(id => previous[id] !== true)) unread.set(next)
  }

  const flush = () => {
    if (disposed) return
    if (!isActive()) {
      dirty = true
      return
    }
    const force = forced
    dirty = false
    forced = false
    sync(force)
  }

  const requestSync = (force = false) => {
    if (disposed) return
    if (force) forced = true
    if (!isActive()) {
      dirty = true
      cancelPending()
      return
    }
    if (typeof schedule !== 'function') {
      flush()
      return
    }
    dirty = true
    if (scheduled) return
    scheduled = true
    const gen = ++scheduleGen
    let ran = false
    const cancel = schedule(() => {
      ran = true
      if (disposed || gen !== scheduleGen) return
      scheduled = false
      cancelScheduled = null
      flush()
    })
    if (!ran && scheduled && gen === scheduleGen) {
      cancelScheduled = typeof cancel === 'function' ? cancel : null
    }
  }

  const onRoster = () => {
    if (disposed) return
    if (!isActive()) { dirty = true; cancelPending(); return }
    if (hasSynced && !dirty) {
      const team = roster.getSnapshot()
      if (team.bots === prevBots && team.exchangeTurns === prevExchangeTurns) return
    }
    requestSync()
  }

  const onSessions = () => {
    if (disposed) return
    if (!isActive()) { dirty = true; cancelPending(); return }
    if (hasSynced && !dirty && sessions.getSnapshot() === prevList) return
    requestSync()
  }

  const onStatus = () => {
    if (disposed) return
    capturePendingUnread()
    if (!isActive()) { dirty = true; cancelPending(); return }
    if (hasSynced && !dirty && statuses?.getSnapshot() === prevStatusMap) return
    requestSync()
  }

  const onUi = () => {
    if (disposed) return
    if (!isActive()) { dirty = true; cancelPending(); return }
    const { inboxOpen, covered, rawTarget } = uiStateOf(ui)
    if (inboxOpen && (lastTarget !== null || pendingTarget !== null)) {
      lastTarget = null
      pendingTarget = null
      forced = true
    }
    if (
      hasSynced
      && !dirty
      && !forced
      && inboxOpen === prevInboxOpen
      && covered === prevCovered
      && rawTarget === prevRawTarget
    ) {
      return
    }
    requestSync()
  }

  const onSurface = () => {
    if (disposed) return
    const activeNow = isActive()
    if (activeNow === wasActive) return
    wasActive = activeNow
    if (!activeNow) {
      cancelPending()
      return
    }
    if (dirty) {
      cancelPending()
      flush()
    }
  }

  const offRoster = roster.subscribe(onRoster)
  const offSessions = sessions.subscribe(onSessions)
  const offStatus = statuses?.subscribe(onStatus)
  const offUi = ui?.subscribe?.(onUi)
  const offSurface = surface?.subscribe?.(onSurface)
  const offReconcile = typeof onReconcile === 'function'
    ? onReconcile((sessionId, maxTurn) => {
      if (disposed || !seen.has(sessionId) || !Number.isInteger(maxTurn)) return
      if (seen.get(sessionId) > maxTurn) {
        seen.set(sessionId, maxTurn)
        requestSync(true)
      }
    })
    : null

  if (wasActive) sync(false)
  else {
    capturePendingUnread()
    dirty = true
  }

  return () => {
    disposed = true
    cancelPending()
    offRoster()
    offSessions()
    offStatus?.()
    offUi?.()
    offSurface?.()
    offReconcile?.()
  }
}
