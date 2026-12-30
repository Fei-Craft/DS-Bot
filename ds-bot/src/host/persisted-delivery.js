// Replays persisted DSH `user/message` and `agent/inbox/spliced` events to verify
// whether a delivery is durably recorded on disk (either already materialized as
// a `user/message` or still pending in `next-turn` / `next-step` inbox queues).
// Fails closed if an inbox entry was spliced out without a subsequent `user/message`
// or if splice coordinates are malformed.
export function hasPersistedDeliveryInEvents(events, matchesUserMessage, matchesInboxMessage) {
  if (!Array.isArray(events)) return false
  const pending = { __proto__: null, 'next-turn': [], 'next-step': [] }
  let inboxCorrupt = false
  for (const ev of events) {
    if (ev?.type === 'user/message' && matchesUserMessage(ev)) return true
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
  if (inboxCorrupt) return false
  return pending['next-turn'].some(matchesInboxMessage) || pending['next-step'].some(matchesInboxMessage)
}
