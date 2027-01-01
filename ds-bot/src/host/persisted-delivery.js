// Replays DSH `user/message` and `agent/inbox/spliced` events to classify how
// a delivery is represented in the event stream:
// - `'user_message'`: already materialized as an append-only `user/message`
// - `'inbox'`: still pending in `next-turn` / `next-step` inbox queues
// - `'none'`: absent, spliced out without a `user/message`, or corrupt splice coordinates
export function classifyDeliveryInEvents(events, matchesUserMessage, matchesInboxMessage) {
  if (!Array.isArray(events)) return 'none'
  const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
  let inboxCorrupt = false
  for (const ev of events) {
    if (ev?.type === 'user/message' && matchesUserMessage(ev)) return 'user_message'
    if (ev?.type !== 'agent/inbox/spliced' || inboxCorrupt) continue
    if (ev.data === null || typeof ev.data !== 'object') {
      inboxCorrupt = true
      continue
    }
    if (ev.data.target === 'note') continue
    const inbox = pending[ev.data.target]
    if (inbox === undefined) {
      inboxCorrupt = true
      continue
    }
    const start = ev.data.start
    const removedCount = ev.data.removedCount ?? 0
    if (ev.data.inserted !== undefined && !Array.isArray(ev.data.inserted)) {
      inboxCorrupt = true
      continue
    }
    const inserted = ev.data.inserted ?? []
    if (!Number.isSafeInteger(start) || start < 0 || start > inbox.length
      || !Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > inbox.length) {
      inboxCorrupt = true
      continue
    }
    inbox.splice(start, removedCount, ...inserted)
  }
  if (inboxCorrupt) return 'none'
  if (pending['next-turn'].some(matchesInboxMessage) || pending['next-step'].some(matchesInboxMessage)) {
    return 'inbox'
  }
  return 'none'
}

export function isDurableDeliveryKind(kind, { superseded = false } = {}) {
  return kind === 'user_message' || (kind === 'inbox' && superseded !== true)
}
