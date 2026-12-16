// Pure Standard Webhooks protocol and validation helpers for the built-in
// Grok Bot connector (outbound webhook trigger signing + inbound callback
// signature / reply-token verification).
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { isIP } from 'node:net'

export const DEFAULT_CALLBACK_HOST = '127.0.0.1'
export const DEFAULT_CALLBACK_PORT = 17842
export const DEFAULT_SEND_TIMEOUT_MS = 20_000
export const DEFAULT_WAIT_TIMEOUT_SEC = 60
export const MAX_WAIT_TIMEOUT_SEC = 300
export const SIGNATURE_TOLERANCE_SEC = 300
export const MAX_CALLBACK_BODY_BYTES = 512 * 1024
export const WEBHOOK_SECRET_PREFIX = 'whsec_'

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const TARGET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/

export function isLoopbackHostname(hostname) {
  return LOOPBACK_HOSTS.has(String(hostname ?? '').toLowerCase())
}

export function validateWebhookUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') throw new Error('Enter the Grok Bot webhook URL')
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('Webhook URL is not a valid address')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Webhook URL must not include embedded credentials')
  }
  if (parsed.protocol === 'https:') return parsed.toString()
  if (parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname)) return parsed.toString()
  throw new Error('Webhook URL must start with https://')
}

export function validatePublicBaseUrl(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  let parsed
  try {
    parsed = new URL(text)
  } catch {
    throw new Error('Public callback URL is not a valid address')
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new Error('Public callback URL must not include embedded credentials')
  }
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopbackHostname(parsed.hostname))) {
    throw new Error('Public callback URL must start with https://')
  }
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString().replace(/\/+$/, '')
}

export function validateListenHost(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return DEFAULT_CALLBACK_HOST
  const stripped = text.startsWith('[') && text.endsWith(']') ? text.slice(1, -1) : text
  if (stripped === '' || /[\s/\\?#@]/.test(stripped) || stripped.length > 128) {
    throw new Error('Invalid callback listen host')
  }
  if (stripped.includes(':') && isIP(stripped) !== 6) {
    throw new Error('Invalid callback listen host')
  }
  return stripped
}

export function validateListenPort(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_CALLBACK_PORT
  const parsed = typeof raw === 'number' ? raw : /^\d+$/.test(String(raw).trim()) ? Number(String(raw).trim()) : NaN
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > 65535) {
    throw new Error('Callback port must be an integer between 0 and 65535')
  }
  return parsed
}

export function maskWebhookHost(raw) {
  try {
    const parsed = new URL(String(raw ?? ''))
    return parsed.host || ''
  } catch {
    return ''
  }
}

export function normalizeTargetId(name, taken = new Set(), explicitId = '') {
  const rawExplicit = String(explicitId ?? '').trim().toLowerCase()
  if (rawExplicit !== '') {
    if (!TARGET_ID_RE.test(rawExplicit)) {
      throw new Error('Target ID must use lowercase letters, digits, hyphens, or underscores (max 32 characters)')
    }
    if (taken.has(rawExplicit)) throw new Error(`A Grok Bot named "${rawExplicit}" already exists`)
    return rawExplicit
  }
  const base = String(name ?? '')
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 26) || 'bot'
  let id = base
  let suffix = 2
  while (taken.has(id)) {
    const tag = `-${suffix++}`
    id = `${base.slice(0, 32 - tag.length)}${tag}`
  }
  return id
}

export function targetSecretName(targetId) {
  const id = String(targetId ?? '')
  const safe = id.toUpperCase().replace(/[^A-Z0-9]/g, '_').replace(/_+/g, '_').replace(/^_|_$/g, '').slice(0, 18) || 'BOT'
  const hash = createHash('sha256').update(id, 'utf8').digest('hex').slice(0, 8).toUpperCase()
  return `CONNECTOR_GROK_BOT_TARGET_${safe}_${hash}_SECRET`
}

export const CALLBACK_SECRET_NAME = 'CONNECTOR_GROK_BOT_CALLBACK_SECRET'

export function generateWebhookSecret() {
  return `${WEBHOOK_SECRET_PREFIX}${randomBytes(32).toString('base64')}`
}

export function generateReplyToken() {
  return `dsbcb_${randomBytes(24).toString('base64url')}`
}

export function hashReplyToken(token) {
  return createHash('sha256').update(String(token ?? ''), 'utf8').digest('hex')
}

export function timingSafeTextEqual(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export function verifyReplyToken(token, expectedHash) {
  if (typeof token !== 'string' || token.trim() === '' || typeof expectedHash !== 'string' || expectedHash === '') {
    return false
  }
  return timingSafeTextEqual(hashReplyToken(token.trim()), expectedHash)
}

// Standard Webhooks keys carry a `whsec_` prefix followed by base64 bytes;
// plain strings are accepted as raw UTF-8 bytes for compatibility with custom relays.
export function decodeSigningKey(secret) {
  const text = String(secret ?? '').trim()
  if (text === '') throw new Error('Webhook signing secret is required')
  if (text.startsWith(WEBHOOK_SECRET_PREFIX)) {
    const raw = text.slice(WEBHOOK_SECRET_PREFIX.length)
    if (raw === '') throw new Error('Webhook signing secret is empty after whsec_ prefix')
    const decoded = Buffer.from(raw, 'base64')
    if (decoded.length === 0) throw new Error('Webhook signing secret is invalid base64')
    return decoded
  }
  return Buffer.from(text, 'utf8')
}

export function signStandardWebhook({ secret, webhookId = `msg_${randomUUID().replace(/-/g, '')}`, timestamp = Math.floor(Date.now() / 1000), rawBody }) {
  const key = decodeSigningKey(secret)
  const id = String(webhookId ?? '').trim()
  const ts = String(timestamp)
  const bodyBuf = Buffer.isBuffer(rawBody) ? rawBody : Buffer.from(String(rawBody ?? ''), 'utf8')
  const signedPayload = Buffer.concat([Buffer.from(`${id}.${ts}.`, 'utf8'), bodyBuf])
  const digest = createHmac('sha256', key).update(signedPayload).digest('base64')
  return {
    webhookId: id,
    timestamp: ts,
    signature: `v1,${digest}`,
    headers: {
      'webhook-id': id,
      'webhook-timestamp': ts,
      'webhook-signature': `v1,${digest}`,
    },
  }
}

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  const lower = name.toLowerCase()
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() !== lower) continue
    if (Array.isArray(v)) return String(v[0] ?? '').trim()
    return String(v ?? '').trim()
  }
  return ''
}

export function verifyStandardWebhook({
  secret,
  headers,
  rawBody,
  nowSec = Math.floor(Date.now() / 1000),
  toleranceSec = SIGNATURE_TOLERANCE_SEC,
}) {
  const webhookId = headerValue(headers, 'webhook-id')
  const timestamp = headerValue(headers, 'webhook-timestamp')
  const signatureHeader = headerValue(headers, 'webhook-signature')
  if (webhookId === '' || timestamp === '' || signatureHeader === '') {
    return { ok: false, reason: 'missing-headers' }
  }
  if (!/^\d+$/.test(timestamp)) {
    return { ok: false, reason: 'invalid-timestamp' }
  }
  const tsNum = Number(timestamp)
  if (!Number.isSafeInteger(tsNum) || Math.abs(nowSec - tsNum) > toleranceSec) {
    return { ok: false, reason: 'stale-timestamp' }
  }
  let expected
  try {
    expected = signStandardWebhook({ secret, webhookId, timestamp, rawBody }).signature
  } catch {
    return { ok: false, reason: 'invalid-secret' }
  }
  const candidates = signatureHeader.split(/\s+/).filter(Boolean)
  for (const token of candidates) {
    if (token.startsWith('v1,') && timingSafeTextEqual(token, expected)) {
      return { ok: true, webhookId, timestamp: tsNum }
    }
  }
  return { ok: false, reason: 'signature-mismatch' }
}

export function resolveCallbackBaseUrl({ publicBaseUrl, listenHost, listenPort }) {
  const pub = String(publicBaseUrl ?? '').trim().replace(/\/+$/, '')
  if (pub !== '') return pub
  const host = String(listenHost ?? DEFAULT_CALLBACK_HOST).trim() || DEFAULT_CALLBACK_HOST
  const port = Number.isInteger(listenPort) && listenPort > 0 ? listenPort : DEFAULT_CALLBACK_PORT
  const displayHost = host === '0.0.0.0' || host === '::'
    ? '127.0.0.1'
    : (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)
  return `http://${displayHost}:${port}`
}

export function buildCallbackUrl({ publicBaseUrl, listenHost, listenPort, requestId = '' }) {
  const base = resolveCallbackBaseUrl({ publicBaseUrl, listenHost, listenPort })
  return requestId ? `${base}/v1/grok-bot/callback/${encodeURIComponent(requestId)}` : `${base}/v1/grok-bot/callback`
}

export function buildHealthUrl({ publicBaseUrl, listenHost, listenPort }) {
  const base = resolveCallbackBaseUrl({ publicBaseUrl, listenHost, listenPort })
  return `${base}/v1/grok-bot/health`
}

export function buildGrokRoutinePrompt({ callbackUrl, requireSignature = false }) {
  const authLine = requireSignature
    ? 'Sign the POST request using Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64_hmac_sha256>`) with your DS Bot callback signing secret.'
    : 'Include the header `X-DSBot-Callback-Token: <payload.callback.reply_token>` (or sign with Standard Webhooks headers if you configured the DS Bot callback signing secret).'
  return [
    'When triggered by a DS Bot webhook payload:',
    '1. Read `message` (and optional `context`) from the JSON payload and complete the task.',
    `2. Send your final result back with an HTTP POST to \`payload.callback.url\` (fallback: \`${callbackUrl}\`).`,
    `3. ${authLine}`,
    '4. Use JSON body: `{"request_id": "<payload.request_id>", "status": "completed", "reply": "<your response>"}` (or `"status": "failed"` with `"error"` on failure, or `"status": "progress"` for intermediate updates).',
  ].join('\n')
}

const MAX_OUTBOUND_RESPONSE_BYTES = 4096

async function readBoundedResponseText(response, maxBytes = MAX_OUTBOUND_RESPONSE_BYTES) {
  if (response?.body && typeof response.body.getReader === 'function') {
    const reader = response.body.getReader()
    const chunks = []
    let total = 0
    let reachedEof = false
    try {
      while (total < maxBytes) {
        const { done, value } = await reader.read()
        if (done) {
          reachedEof = true
          break
        }
        if (!value || value.byteLength === 0) continue
        const remaining = maxBytes - total
        if (value.byteLength > remaining) {
          chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining))
          total += remaining
          break
        }
        chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength))
        total += value.byteLength
      }
    } catch {
      reachedEof = false
    } finally {
      if (!reachedEof) await reader.cancel().catch(() => {})
    }
    return Buffer.concat(chunks).toString('utf8').trim()
  }
  if (response?.body && typeof response.body[Symbol.asyncIterator] === 'function') {
    const chunks = []
    let total = 0
    try {
      for await (const chunk of response.body) {
        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
        const remaining = maxBytes - total
        if (buf.length > remaining) {
          chunks.push(buf.subarray(0, remaining))
          total += remaining
          response.body.destroy?.()
          break
        }
        chunks.push(buf)
        total += buf.length
        if (total >= maxBytes) {
          response.body.destroy?.()
          break
        }
      }
    } catch { /* ignore */ }
    return Buffer.concat(chunks).toString('utf8').trim()
  }
  try {
    return String((await response?.text?.()) ?? '').slice(0, maxBytes).trim()
  } catch {
    return ''
  }
}

export async function sendGrokWebhook({
  webhookUrl,
  secret,
  payload,
  fetchImpl = fetch,
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
  signal,
}) {
  const targetUrl = validateWebhookUrl(webhookUrl)
  const rawBody = JSON.stringify(payload)
  const rawBuf = Buffer.from(rawBody, 'utf8')
  const signed = signStandardWebhook({ secret, rawBody: rawBuf })

  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

  let response
  try {
    response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'ds-bot',
        ...signed.headers,
      },
      body: rawBody,
      redirect: 'error',
      signal: combined,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw Object.assign(new Error('Grok Bot webhook request was canceled.'), { code: 'grok-bot/aborted' })
    }
    if (timeout.aborted || error?.name === 'TimeoutError') {
      throw Object.assign(new Error('Grok Bot webhook request timed out.'), { code: 'grok-bot/timeout' })
    }
    throw Object.assign(new Error(`Could not reach Grok Bot webhook: ${error?.message ?? String(error)}`), { code: 'grok-bot/network' })
  }

  const responseText = (await readBoundedResponseText(response, MAX_OUTBOUND_RESPONSE_BYTES)).slice(0, 500)

  if (response.status === 401 || response.status === 403) {
    throw Object.assign(
      new Error(`Grok Bot rejected the webhook signature (HTTP ${response.status}). Check the signing secret.`),
      { code: 'grok-bot/auth', status: response.status },
    )
  }
  if (!response.ok) {
    const detail = responseText ? `: ${responseText.slice(0, 200)}` : ''
    throw Object.assign(
      new Error(`Grok Bot webhook returned HTTP ${response.status}${detail}`),
      { code: 'grok-bot/http', status: response.status },
    )
  }

  let data = null
  if (responseText !== '') {
    try { data = JSON.parse(responseText) } catch { data = responseText }
  }
  return {
    ok: true,
    status: response.status,
    webhookId: signed.webhookId,
    data,
  }
}
