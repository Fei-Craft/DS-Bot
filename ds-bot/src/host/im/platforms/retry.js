// Waits between attempts to open an IM connection when the network is down (#1119).
// The first wait is short so a brief drop recovers quickly; it grows to a cap and
// repeats, so a long outage is retried at a steady pace instead of a request loop.
export const RETRY_DELAYS_MS = [250, 500, 1_000, 2_000, 5_000, 15_000, 30_000]

export const retryDelay = attempt => RETRY_DELAYS_MS[Math.min(Math.max(attempt, 0), RETRY_DELAYS_MS.length - 1)]

// A wait a stopped adapter leaves behind: it does not hold the process, and every
// retry loop checks `stopped` once it returns.
export const retryWait = ms => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms)
  timer.unref?.()
})

// Parses an RFC 9110 Retry-After value (numeric seconds or HTTP-date) into delay
// milliseconds. Missing, empty, boolean, non-finite, malformed, or disallowed values
// return undefined (no hint).
export const parseRetryAfterMs = (value, { now = Date.now(), allowZero = true, clampPast = allowZero } = {}) => {
  if (value === undefined || value === null || typeof value === 'boolean') return undefined
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return undefined
    const ms = value * 1000
    return (allowZero ? value >= 0 : value > 0) ? (ms === 0 ? 0 : ms) : undefined
  }
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  if (trimmed === '') return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds)) {
    const ms = seconds * 1000
    return (allowZero ? seconds >= 0 : seconds > 0) ? (ms === 0 ? 0 : ms) : undefined
  }
  const at = Date.parse(trimmed)
  if (!Number.isFinite(at)) return undefined
  const deltaMs = at - now
  if (deltaMs > 0) return deltaMs
  if (deltaMs === 0) return allowZero ? 0 : undefined
  return clampPast ? 0 : undefined
}

// Parses a Headers-like Retry-After header into seconds.
// Defaults to strictly positive seconds with HTTP-dates rounded up via Math.ceil so
// retries never fire ahead of the server's deadline; callers such as Discord can pass
// { allowZero: true, ceil: false, clampPast: false } to preserve fractional/zero hints.
export const parseRetryAfter = (headers, nowOrOpts = Date.now()) => {
  const raw = headers?.get?.('retry-after')
  if (raw === undefined || raw === null || typeof raw === 'boolean') return undefined
  const opts = typeof nowOrOpts === 'number' ? { now: nowOrOpts } : (nowOrOpts ?? {})
  const { now = Date.now(), allowZero = false, ceil = true, clampPast = allowZero } = opts
  const trimmed = String(raw).trim()
  if (trimmed === '') return undefined
  const seconds = Number(trimmed)
  if (Number.isFinite(seconds)) return (allowZero ? seconds >= 0 : seconds > 0) ? (seconds === 0 ? 0 : seconds) : undefined
  const ms = parseRetryAfterMs(trimmed, { now, allowZero, clampPast })
  if (ms === undefined) return undefined
  const secs = ceil ? Math.ceil(ms / 1000) : ms / 1000
  return (allowZero ? secs >= 0 : secs > 0) ? (secs === 0 ? 0 : secs) : undefined
}
