// Shared inbox mutation helpers compatible with DSH 0.3 `splice`-based inboxes
// and legacy or mock inboxes that expose only `prepend` / `append`.

const laneItemsOf = (inbox, lane) => (
  lane === 'next-step' ? (inbox?.nextStep ?? []) : (inbox?.nextTurn ?? [])
)

export function canPrependInbox(inbox) {
  return typeof inbox?.splice === 'function' || typeof inbox?.prepend === 'function'
}

export function canAppendInbox(inbox) {
  return typeof inbox?.splice === 'function' || typeof inbox?.append === 'function'
}

export function prependInbox(inbox, lane, message) {
  if (typeof inbox?.splice === 'function') {
    inbox.splice(lane, 0, 0, [message])
    return true
  }
  if (typeof inbox?.prepend === 'function') {
    inbox.prepend(lane, message)
    return true
  }
  return false
}

export function appendInboxItems(inbox, lane, items) {
  if (!Array.isArray(items) || items.length === 0) return true
  if (typeof inbox?.splice === 'function') {
    inbox.splice(lane, laneItemsOf(inbox, lane).length, 0, items)
    return true
  }
  if (typeof inbox?.append === 'function') {
    for (const message of items) inbox.append(lane, message)
    return true
  }
  return false
}

export function appendInbox(inbox, lane, message) {
  return appendInboxItems(inbox, lane, [message])
}
