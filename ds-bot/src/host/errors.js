// Shared error classification for host channel endpoints and session-follow streams.

export const SESSION_OBSERVATION_ABORT_MESSAGE = 'Reading session history timed out. Try again.'

export function isSessionObservationAbort(error) {
  let current = error
  for (let depth = 0; current && typeof current === 'object' && depth < 4; depth += 1) {
    if (current.code === 'SESSION_QUERY_ABORTED') return true
    if (typeof current.message === 'string' && /^session observation was aborted$/i.test(current.message.trim())) return true
    current = current.cause
  }
  return false
}

// Programming and file system errors are DS Bot's own faults, logged with their stack;
// any other error is a refusal whose message is meant for the user.
export function isInternalError(error) {
  return error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))
}

export function errorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  if (isSessionObservationAbort(error)) return 'bot/unavailable'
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
