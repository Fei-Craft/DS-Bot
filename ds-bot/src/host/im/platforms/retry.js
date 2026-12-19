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

// The Retry-After header is numeric seconds or an RFC 9110 HTTP-date; the date
// form is a delta from `now` rounded up to whole seconds so retries never fire
// ahead of the server's deadline. Missing, zero, negative, non-finite,
// malformed, or past values return undefined (no hint).
export const parseRetryAfter = (headers, now = Date.now()) => {
  const raw = headers?.get?.('retry-after')?.trim()
  if (!raw) return undefined
  const seconds = Number(raw)
  if (Number.isFinite(seconds)) return seconds > 0 ? seconds : undefined
  const at = Date.parse(raw)
  if (!Number.isFinite(at)) return undefined
  const delta = Math.ceil((at - now) / 1000)
  return delta > 0 ? delta : undefined
}
