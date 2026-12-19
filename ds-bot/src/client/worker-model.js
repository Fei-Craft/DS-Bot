export const ACTIVE_WORKER_STATUSES = new Set(['queued', 'starting', 'running', 'stopping'])

export const STATUS_RANK = {
  needs_input: 0,
  running: 1,
  starting: 2,
  queued: 3,
  stopping: 4,
  needs_verification: 5,
  blocked: 6,
  failed: 7,
  partial: 8,
  completed: 9,
  stopped: 10,
}

export const STATUS_LABEL = {
  queued: 'Queued',
  starting: 'Starting',
  running: 'Running',
  stopping: 'Stopping',
  needs_input: 'Needs input',
  completed: 'Done',
  partial: 'Partial',
  blocked: 'Blocked',
  failed: 'Failed',
  stopped: 'Stopped',
  needs_verification: 'Needs verification',
}

export function isWorkerActive(status) {
  return ACTIVE_WORKER_STATUSES.has(status)
}

export function workersForConversation({ bot, room, roster }) {
  const list = []
  if (bot) {
    for (const w of bot.workers ?? []) {
      if (!w.roomId) list.push(w)
    }
  } else if (room) {
    for (const memberId of room.members ?? []) {
      const member = roster?.byId?.[memberId]
      for (const w of member?.workers ?? []) {
        if (w.roomId === room.id) list.push({ ...w, botName: member.name })
      }
    }
  }
  return list.sort((a, b) => {
    const ra = STATUS_RANK[a.status] ?? 99
    const rb = STATUS_RANK[b.status] ?? 99
    if (ra !== rb) return ra - rb
    return (b.updatedAt ?? 0) - (a.updatedAt ?? 0)
  })
}

export function activeWorkerCount(workers) {
  return (workers ?? []).filter(w => isWorkerActive(w.status) || w.status === 'needs_input').length
}
