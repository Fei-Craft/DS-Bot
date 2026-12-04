import { currentPart, turnOutlineOf } from './text.js'

const noReply = { turn: -1 }

function afterRead(entry, read) {
  return entry.turn > read.turn
    || (entry.turn === read.turn && (entry.replyVersion ?? 0) > (read.replyVersion ?? 0))
}

export function watchBotCompletions({ roster, sessions, statuses, unread, ui, onReconcile }) {
  const seen = new Map()
  const markRead = (id, { turn, replyVersion }) => seen.set(id, { turn, replyVersion })
  let lastTarget = null
  let pendingTarget = null
  const sync = () => {
    const team = roster.getSnapshot()
    const list = sessions.getSnapshot()
    const statusMap = statuses?.getSnapshot()
    const uiSnap = ui?.getSnapshot?.()
    const inboxOpen = uiSnap?.inbox === true
    const covered = inboxOpen || uiSnap?.chatCovered === true
    const rawTarget = typeof uiSnap?.inboxTarget === 'string' && uiSnap.inboxTarget !== '' ? uiSnap.inboxTarget : null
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
        if (!active && (previous[id] === true || (!seen.has(id) && hidden.length === 0 && status?.completionUnread === true))) next[id] = true
        continue
      }
      // A turn can appear before running is set. Only a reply can have been read.
      const end = outline.findLastIndex(entry => entry.response)
      const latest = outline[end] ?? noReply
      if (active) {
        const read = seen.get(id)
        if (!read || afterRead(latest, read)) markRead(id, latest)
        continue
      }
      if (!seen.has(id)) {
        const unreadLatest = status?.completionUnread === true
          && end === outline.length - 1 && !hidden.includes(latest.turn)
        markRead(id, unreadLatest ? (outline[end - 1] ?? noReply) : latest)
      }
      // DSH clears its flag when any new turn starts. Keep the read boundary
      // instead, so later private completions cannot erase an earlier reply.
      const read = seen.get(id)
      for (let i = end; i >= 0 && afterRead(outline[i], read); i -= 1) {
        if (!outline[i].response || hidden.includes(outline[i].turn)) continue
        next[id] = true
        break
      }
    }
    for (const id of seen.keys()) if (!parts.has(id)) seen.delete(id)
    if (Object.keys(next).length !== Object.keys(previous).length || Object.keys(next).some(id => previous[id] !== true)) unread.set(next)
  }
  const offRoster = roster.subscribe(sync)
  const offSessions = sessions.subscribe(sync)
  const offStatus = statuses?.subscribe(sync)
  const offUi = ui?.subscribe?.(sync)
  const offReconcile = typeof onReconcile === 'function'
    ? onReconcile((sessionId, maxTurn) => {
      const read = seen.get(sessionId)
      if (!read || !Number.isInteger(maxTurn)) return
      const outline = turnOutlineOf(sessions.getSnapshot(), sessionId)
      if (!Array.isArray(outline)) return
      const latest = outline.findLast(entry => entry.turn <= maxTurn && entry.response) ?? noReply
      if (afterRead(read, latest)) {
        markRead(sessionId, latest)
        sync()
      }
    })
    : null
  sync()
  return () => { offRoster(); offSessions(); offStatus?.(); offUi?.(); offReconcile?.() }
}
