// One-shot webhook submission. No retries, no queuing, no redirect following —
// a redirect could bounce the request at an internal address, defeating the
// static URL validation, so every 3xx counts as a rejection.

export const WEBHOOK_TIMEOUT_MS = 20_000

async function readBodyPreview(res, cap = 512) {
  try {
    const reader = res.body?.getReader?.()
    if (!reader) return ''
    const chunks = []
    let total = 0
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      if (value) {
        chunks.push(value)
        total += value.byteLength
        if (total >= cap) break
      }
    }
    await reader.cancel().catch(() => {})
    return Buffer.concat(chunks.map(c => Buffer.from(c.buffer, c.byteOffset, c.byteLength))).toString('utf8').slice(0, cap)
  } catch {
    return ''
  }
}

// POST the payload once. Returns one of:
//   { outcome: 'accepted',  status }           — 2xx, the routine was triggered
//   { outcome: 'rejected',  status, preview }  — 3xx/4xx, the endpoint refused
//   { outcome: 'uncertain', status?, preview?, error? } — 5xx/429/network/timeout:
//                                               the routine may or may not run
export async function postWebhook({ url, key, payload, timeoutMs = WEBHOOK_TIMEOUT_MS, fetchImpl }) {
  const request = fetchImpl ?? fetch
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
      : `network error: ${String(error?.message ?? error).slice(0, 200)}`
    return { outcome: 'uncertain', error: reason }
  }
  const status = res.status
  if (status >= 200 && status < 300) {
    await res.body?.cancel?.().catch(() => {})
    return { outcome: 'accepted', status }
  }
  const preview = await readBodyPreview(res)
  if (status >= 300 && status < 500 && status !== 429) {
    // 3xx unfollowed and 4xx both mean the endpoint definitively refused this
    // exact request — no routine run can come of it.
    return { outcome: 'rejected', status, preview }
  }
  // 5xx and 429 share one truth: the routine may or may not have started.
  return { outcome: 'uncertain', status, preview }
}
