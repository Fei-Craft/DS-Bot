// One-shot webhook submission. No retries, no queuing, no redirect following —
// a redirect could bounce the request at an internal address, defeating the
// static URL validation, so every 3xx counts as a rejection.
import { redact as redactWithConfig } from './config.js'

export const WEBHOOK_TIMEOUT_MS = 20_000
const BODY_PREVIEW_CAP = 512
const BODY_READ_CAP = 16 * 1024
const BODY_TAIL_GUARD = 2048
const NETWORK_ERROR_CAP = 200

async function readBodyPreview(res, {
  cap = BODY_PREVIEW_CAP,
  readCap = BODY_READ_CAP,
  redactFn = (s) => s,
} = {}) {
  try {
    const reader = res.body?.getReader?.()
    if (!reader) return ''
    const chunks = []
    let total = 0
    let truncatedByReadCap = false
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (!value || value.byteLength === 0) continue
      const buf = Buffer.from(value.buffer, value.byteOffset, value.byteLength)
      const remaining = readCap - total
      if (buf.length > remaining) {
        if (remaining > 0) {
          chunks.push(buf.subarray(0, remaining))
          total += remaining
        }
        truncatedByReadCap = true
        break
      }
      chunks.push(buf)
      total += buf.length
    }
    await reader.cancel().catch(() => {})
    const raw = Buffer.concat(chunks, total).toString('utf8')
    const cleaned = String(redactFn(raw) ?? '')
    if (truncatedByReadCap && cleaned.length <= cap + BODY_TAIL_GUARD) {
      const safeLimit = Math.max(0, cleaned.length - BODY_TAIL_GUARD)
      const markerIdx = cleaned.lastIndexOf('***', safeLimit)
      return markerIdx >= 0 ? cleaned.slice(0, Math.min(cap, markerIdx + 3)) : ''
    }
    return cleaned.slice(0, cap)
  } catch {
    return ''
  }
}

// POST the payload once. Returns one of:
//   { outcome: 'accepted',  status }           — 2xx, the routine was triggered
//   { outcome: 'rejected',  status, preview }  — 3xx/4xx, the endpoint refused
//   { outcome: 'uncertain', status?, preview?, error? } — 5xx/429/network/timeout:
//                                               the routine may or may not run
export async function postWebhook({ url, key, payload, timeoutMs = WEBHOOK_TIMEOUT_MS, fetchImpl, redact }) {
  const request = fetchImpl ?? fetch
  const redactFn = typeof redact === 'function'
    ? redact
    : (text) => redactWithConfig(text, { webhookUrl: url, webhookKey: key })
  const init = {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'authorization': `Bearer ${key}`,
      'content-type': 'application/json',
      'accept': 'application/json',
      'user-agent': 'grok-bot-bridge-mcp/0.1.0',
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeoutMs),
  }
  let res
  try {
    res = await request(String(url), init)
  } catch (error) {
    const reason = error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? `request timed out after ${timeoutMs}ms`
      : redactFn(`network error: ${String(error?.message ?? error)}`).slice(0, NETWORK_ERROR_CAP)
    return { outcome: 'uncertain', error: reason }
  }
  const status = res.status
  if (status >= 200 && status < 300) {
    await res.body?.cancel?.().catch(() => {})
    return { outcome: 'accepted', status }
  }
  const preview = await readBodyPreview(res, { redactFn })
  if (status >= 300 && status < 500 && status !== 429) {
    // 3xx unfollowed and 4xx both mean the endpoint definitively refused this
    // exact request — no routine run can come of it.
    return { outcome: 'rejected', status, preview }
  }
  // 5xx and 429 share one truth: the routine may or may not have started.
  return { outcome: 'uncertain', status, preview }
}
