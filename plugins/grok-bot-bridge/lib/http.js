// One-shot webhook submission. No retries, no queuing, no redirect following —
// a redirect could bounce the request at an internal address, defeating the
// static URL validation, so every 3xx counts as a rejection.
import { redact as redactWithConfig } from './config.js'

export const WEBHOOK_TIMEOUT_MS = 20_000
export const BODY_READ_CAP = 16 * 1024
export const TRUNCATED_PREVIEW_NOTICE = '[response body truncated; omitted for safety]'
const BODY_PREVIEW_CAP = 512
const NETWORK_ERROR_CAP = 200

async function readBodyBounded(res, { readCap = BODY_READ_CAP } = {}) {
  try {
    const reader = res.body?.getReader?.()
    if (!reader) return { raw: '', truncated: false, readError: false }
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
        truncatedByReadCap = true
        break
      }
      chunks.push(buf)
      total += buf.length
    }
    await reader.cancel().catch(() => {})
    if (truncatedByReadCap) {
      return { raw: '', truncated: true, readError: false }
    }
    return { raw: Buffer.concat(chunks, total).toString('utf8'), truncated: false, readError: false }
  } catch {
    return { raw: '', truncated: false, readError: true }
  }
}

function previewFromBounded(body, { cap = BODY_PREVIEW_CAP, redactFn = (s) => s } = {}) {
  if (body.truncated) {
    // Never persist a truncated prefix of a >readCap response body: a secret
    // straddling readCap could evade exact-match redaction.
    return TRUNCATED_PREVIEW_NOTICE
  }
  if (body.readError || body.raw === '') return ''
  return String(redactFn(body.raw) ?? '').slice(0, cap)
}

// POST the payload once. Returns one of:
//   { outcome: 'accepted',  status }           — HTTP 200 with JSON {"success":true}
//   { outcome: 'rejected',  status, preview, error? } — 3xx/4xx or HTTP 200 {"success":false}
//   { outcome: 'uncertain', status?, preview?, error?, cancelled? } —
//                                               unexpected 2xx/5xx/429/network/timeout/cancel:
//                                               the routine may or may not run
export async function postWebhook({
  url,
  key,
  payload,
  timeoutMs = WEBHOOK_TIMEOUT_MS,
  fetchImpl,
  redact,
  signal,
}) {
  const request = fetchImpl ?? fetch
  const redactFn = typeof redact === 'function'
    ? redact
    : (text) => redactWithConfig(text, { webhookUrl: url, webhookKey: key }, { includeBareUrlFragments: true })
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  const fetchSignal = signal ? AbortSignal.any([timeoutSignal, signal]) : timeoutSignal
  const bytes = Buffer.from(JSON.stringify(payload))
  // Undici can replay a buffered body after HTTP 421 even with redirect: 'manual'.
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(bytes)
      controller.close()
    },
  })
  const init = {
    method: 'POST',
    redirect: 'manual',
    duplex: 'half',
    headers: {
      'authorization': `Bearer ${key}`,
      'content-type': 'application/json',
      'content-length': String(bytes.length),
      'accept': 'application/json',
      'user-agent': 'grok-bot-bridge-mcp/0.1.0',
    },
    body,
    signal: fetchSignal,
  }
  let res
  try {
    res = await request(String(url), init)
  } catch (error) {
    if (signal?.aborted) {
      return {
        outcome: 'uncertain',
        error: 'request cancelled by caller after submission started',
        cancelled: true,
      }
    }
    const reason = timeoutSignal.aborted || error?.name === 'TimeoutError' || error?.name === 'AbortError'
      ? `request timed out after ${timeoutMs}ms`
      : redactFn(`network error: ${String(error?.message ?? error)}`).slice(0, NETWORK_ERROR_CAP)
    return { outcome: 'uncertain', error: reason }
  }
  const status = res.status
  const bounded = await readBodyBounded(res)
  const preview = previewFromBounded(bounded, { redactFn })
  if (status >= 200 && status < 300) {
    if (status === 200 && !bounded.truncated && !bounded.readError) {
      try {
        const parsed = JSON.parse(bounded.raw)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          if (parsed.success === true) return { outcome: 'accepted', status }
          if (parsed.success === false) {
            return {
              outcome: 'rejected',
              status,
              preview,
              error: 'submission rejected by webhook (HTTP 200, success: false)',
            }
          }
        }
      } catch { /* non-JSON 200 falls through to uncertain */ }
    }
    return {
      outcome: 'uncertain',
      status,
      preview,
      error: status === 200
        ? 'HTTP 200 response did not confirm acceptance (expected JSON {"success":true})'
        : `unexpected HTTP ${status} response (expected HTTP 200 with JSON {"success":true})`,
    }
  }
  if (status >= 300 && status < 500 && status !== 429) {
    // 3xx unfollowed and 4xx both mean the endpoint definitively refused this
    // exact request — no routine run can come of it.
    return { outcome: 'rejected', status, preview }
  }
  // 5xx and 429 share one truth: the routine may or may not have started.
  return { outcome: 'uncertain', status, preview }
}
