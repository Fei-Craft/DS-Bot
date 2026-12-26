// Lightweight pub-sub for host usage & daily budget feed events.
// Kept separate from notify.js so eager modules (team-core/feed.js, header.js)
// do not pull notify.js + usage-data.js into the desktop cold-start bundle.

const budgetAlertListeners = new Set()
const usageUpdatedListeners = new Set()

export function emitBudgetAlert(alert) {
  for (const fn of budgetAlertListeners) {
    try { fn(alert) } catch { /* isolate listener */ }
  }
}

export function onBudgetAlert(fn) {
  budgetAlertListeners.add(fn)
  return () => { budgetAlertListeners.delete(fn) }
}

export function emitUsageUpdated(payload) {
  for (const fn of usageUpdatedListeners) {
    try { fn(payload) } catch { /* isolate listener */ }
  }
}

export function onUsageUpdated(fn) {
  usageUpdatedListeners.add(fn)
  return () => { usageUpdatedListeners.delete(fn) }
}
