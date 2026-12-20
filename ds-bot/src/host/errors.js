// Shared error classification for host channel endpoints and session-follow streams.

// Programming and file system errors are DS Bot's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
export function isInternalError(error) {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
}

export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  return isInternalError(error) ? 'bot/internal' : 'bot/refused'
}

export const WRITE_LEASE_LOSS_CODES = new Set([
  'ELOCKLOST',
  'bot/read-only',
  'coordination/readonly',
  'coordination/closed',
  'plugin/disposed',
])

export function isWriteLeaseLossError(error) {
  return WRITE_LEASE_LOSS_CODES.has(error?.code)
}

export function warnPersistenceError(rt, operation, error, { disposed = false } = {}) {
  if (disposed || isWriteLeaseLossError(error)) return false
  const detail = isInternalError(error) ? (error?.stack ?? error?.message ?? error) : (error?.message ?? error)
  rt?.warn?.('ds-bot: %s failed: %s', operation, detail)
  return true
}
