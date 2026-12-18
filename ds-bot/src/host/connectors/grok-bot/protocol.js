// Pure protocol, SSRF validation, secret redaction, and HTTP dispatch helpers
// for the built-in Grok Bot connector.
//
// Outbound default matches real Grok Bot.app (`runWebhook` ->
// `POST <backendUrl>/automations/webhook/<automationId>` with
// `Authorization: Bearer <apiKey>` and JSON response `{ runUuid }`).
// Standard Webhooks HMAC-SHA256 is supported as an explicit optional outbound
// auth mode for custom relays and for inbound callback authentication.
import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'

export const DEFAULT_CALLBACK_HOST = '127.0.0.1'
export const DEFAULT_CALLBACK_PORT = 17842
export const DEFAULT_SEND_TIMEOUT_MS = 20_000
export const DEFAULT_WAIT_TIMEOUT_SEC = 60
export const MAX_WAIT_TIMEOUT_SEC = 300
export const SIGNATURE_TOLERANCE_SEC = 300
export const MAX_CALLBACK_BODY_BYTES = 512 * 1024
export const REPLY_TOKEN_TTL_MS = 60 * 60 * 1000
export const WEBHOOK_SECRET_PREFIX = 'whsec_'
export const DEFAULT_AUTH_MODE = 'bearer'
export const AUTH_MODES = ['bearer', 'standard-webhooks']

const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
const TARGET_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/
const MAX_OUTBOUND_RESPONSE_BYTES = 4096

function stripBrackets(hostname) {
  const s = String(hostname ?? '').trim().toLowerCase().replace(/\.$/, '')
  return s.startsWith('[') && s.endsWith(']') ? s.slice(1, -1) : s
}

export function isLoopbackHostname(hostname) {
  const host = stripBrackets(hostname)
  if (LOOPBACK_HOSTS.has(host)) return true
  if (isIP(host) === 4 && host.startsWith('127.')) return true
  return false
}

export function isLoopbackUrl(raw) {
  try {
    const parsed = new URL(String(raw ?? '').trim())
    return (parsed.protocol === 'http:' || parsed.protocol === 'https:') && isLoopbackHostname(parsed.hostname)
  } catch {
    return false
  }
}

function isPrivateOrReservedIpv4(ip) {
  const parts = ip.split('.').map(Number)
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true
  const [a, b, c] = parts
  if (a === 0) return true // 0.0.0.0/8
  if (a === 10) return true // 10.0.0.0/8
  if (a === 100 && b >= 64 && b <= 127) return true // 100.64.0.0/10 CGNAT
  if (a === 127) return true // 127.0.0.0/8 loopback
  if (a === 169 && b === 254) return true // 169.254.0.0/16 link-local / metadata
  if (a === 172 && b >= 16 && b <= 31) return true // 172.16.0.0/12
  if (a === 192 && b === 0 && c === 0) return true // 192.0.0.0/24
  if (a === 192 && b === 0 && c === 2) return true // 192.0.2.0/24 TEST-NET-1
  if (a === 192 && b === 168) return true // 192.168.0.0/16
  if (a === 198 && (b === 18 || b === 19)) return true // 198.18.0.0/15 benchmark
  if (a === 198 && b === 51 && c === 100) return true // 198.51.100.0/24 TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // 203.0.113.0/24 TEST-NET-3
  if (a >= 224) return true // multicast & reserved
  return false
}

function expandIpv6(raw) {
  const cleaned = raw.split('%')[0].toLowerCase()
  const halves = cleaned.split('::')
  if (halves.length > 2) return null
  const parseSide = (side) => {
    if (side === '') return []
    const tokens = side.split(':')
    const out = []
    for (let i = 0; i < tokens.length; i += 1) {
      const tok = tokens[i]
      if (tok.includes('.')) {
        if (i !== tokens.length - 1 || isIP(tok) !== 4) return null
        const octets = tok.split('.').map(Number)
        out.push((octets[0] << 8) | octets[1], (octets[2] << 8) | octets[3])
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return null
        out.push(Number.parseInt(tok, 16))
      }
    }
    return out
  }
  const left = parseSide(halves[0])
  if (!left) return null
  if (halves.length === 1) return left.length === 8 ? left : null
  const right = parseSide(halves[1])
  if (!right) return null
  const missing = 8 - (left.length + right.length)
  if (missing < 0) return null
  return [...left, ...new Array(missing).fill(0), ...right]
}

function groupsToIpv4(g6, g7) {
  return `${(g6 >> 8) & 0xff}.${g6 & 0xff}.${(g7 >> 8) & 0xff}.${g7 & 0xff}`
}

export function isPrivateOrReservedIp(rawIp) {
  const ip = stripBrackets(rawIp)
  const family = isIP(ip)
  if (family === 4) return isPrivateOrReservedIpv4(ip)
  if (family !== 6) return false
  const g = expandIpv6(ip)
  if (!g) return true
  const allZero = g.every(v => v === 0)
  if (allZero) return true // ::
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0 && g[7] === 1) {
    return true // ::1
  }
  // IPv4-mapped ::ffff:0:0/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g[6], g[7]))
  }
  // IPv4-compatible ::/96
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return true
  }
  // NAT64 64:ff9b::/96
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateOrReservedIpv4(groupsToIpv4(g[6], g[7]))
  }
  if ((g[0] & 0xfe00) === 0xfc00) return true // fc00::/7 ULA
  if ((g[0] & 0xffc0) === 0xfe80) return true // fe80::/10 link-local
  if ((g[0] & 0xffc0) === 0xfec0) return true // fec0::/10 site-local
  if ((g[0] & 0xff00) === 0xff00) return true // ff00::/8 multicast
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true // 2001:db8::/32 docs
  if (g[0] === 0x0100 && g[1] === 0 && g[2] === 0 && g[3] === 0) return true // 100::/64 discard
  return false
}

export function isBlockedHostname(hostname, { allowLoopback = false } = {}) {
  const host = stripBrackets(hostname)
  if (host === '') return true
  if (allowLoopback && isLoopbackHostname(host)) return false
  if (
    host === 'localhost'
    || host.endsWith('.localhost')
    || host.endsWith('.local')
    || host.endsWith('.internal')
    || host.endsWith('.home.arpa')
  ) {
    return true
  }
  if (isIP(host) !== 0) return isPrivateOrReservedIp(host)
  return false
}

export function validateWebhookUrl(raw, { allowLoopback = false } = {}) {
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
  if (allowLoopback && isLoopbackHostname(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    return parsed.toString()
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Webhook URL must start with https://')
  }
  if (isBlockedHostname(parsed.hostname, { allowLoopback: false })) {
    throw new Error('Webhook URL cannot target localhost, private, or link-local addresses')
  }
  return parsed.toString()
}

export function validatePublicBaseUrl(raw, { allowLoopback = false } = {}) {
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
  if (allowLoopback && isLoopbackHostname(parsed.hostname) && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
    parsed.search = ''
    parsed.hash = ''
    return parsed.toString().replace(/\/+$/, '')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error('Public callback URL must start with https://')
  }
  if (isBlockedHostname(parsed.hostname, { allowLoopback: false })) {
    throw new Error('Public callback URL cannot target localhost, private, or link-local addresses')
  }
  parsed.search = ''
  parsed.hash = ''
  return parsed.toString().replace(/\/+$/, '')
}

export function validateAuthMode(raw) {
  if (raw === undefined || raw === null || raw === '') return DEFAULT_AUTH_MODE
  const mode = String(raw).trim().toLowerCase()
  if (!AUTH_MODES.includes(mode)) {
    throw new Error(`Auth mode must be one of: ${AUTH_MODES.join(', ')}`)
  }
  return mode
}

export function normalizeAuthMode(raw) {
  return String(raw ?? '').trim().toLowerCase() === 'standard-webhooks' ? 'standard-webhooks' : DEFAULT_AUTH_MODE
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

export function verifyReplyToken(token, expectedHash, expiresAt) {
  if (typeof token !== 'string' || token.trim() === '' || typeof expectedHash !== 'string' || expectedHash === '') {
    return false
  }
  if (typeof expiresAt === 'number' && Number.isFinite(expiresAt) && Date.now() > expiresAt) {
    return false
  }
  return timingSafeTextEqual(hashReplyToken(token.trim()), expectedHash)
}

// UTF-16 surrogate-safe character clamp (never splits emoji / supplementary code points).
export function clampText(value, maxChars) {
  const text = String(value ?? '').trim()
  if (text.length <= maxChars) return text
  let end = maxChars
  const last = text.charCodeAt(end - 1)
  if (last >= 0xd800 && last <= 0xdbff) end -= 1
  return `${text.slice(0, end)}…`
}

// UTF-8 byte-safe truncation (never leaves invalid multi-byte tail or broken surrogate).
export function truncateUtf8(value, maxBytes, suffix = '\n…[truncated]') {
  const text = String(value ?? '')
  const buf = Buffer.from(text, 'utf8')
  if (buf.length <= maxBytes) return text
  const suffixBuf = Buffer.from(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBuf.length)
  if (budget === 0) return suffix.slice(0, maxBytes)
  let end = budget
  // Walk back past any UTF-8 continuation bytes (10xxxxxx).
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1
  // Verify the lead byte at `end - 1` isn't a truncated multi-byte start.
  if (end > 0) {
    let lead = end - 1
    while (lead > 0 && (buf[lead] & 0xc0) === 0x80) lead -= 1
    const first = buf[lead]
    const expectedLen = (first & 0x80) === 0 ? 1
      : (first & 0xe0) === 0xc0 ? 2
        : (first & 0xf0) === 0xe0 ? 3
          : 4
    if (lead + expectedLen > end) end = lead
  }
  return `${buf.subarray(0, end).toString('utf8')}${suffix}`
}

// Redact any known secret values and common bearer/webhook token patterns.
export function redactSensitiveText(text, { secrets = [], hostRedact } = {}) {
  let out = String(text ?? '')
  if (out === '') return ''
  if (typeof hostRedact === 'function') {
    try { out = String(hostRedact(out) ?? out) } catch { /* ignore */ }
  }
  for (const raw of secrets) {
    if (typeof raw !== 'string') continue
    const val = raw.trim()
    if (val.length < 4) continue
    if (out.includes(val)) out = out.split(val).join('[REDACTED]')
  }
  out = out
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}\b/gi, '$1[REDACTED]')
    .replace(/\bwhsec_[A-Za-z0-9+/=_-]{8,}\b/g, 'whsec_[REDACTED]')
    .replace(/\bdsbcb_[A-Za-z0-9_-]{8,}\b/g, 'dsbcb_[REDACTED]')
  return out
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

export function resolveLocalCallbackBaseUrl({ listenHost, listenPort }) {
  const host = String(listenHost ?? DEFAULT_CALLBACK_HOST).trim() || DEFAULT_CALLBACK_HOST
  const port = Number.isInteger(listenPort) && listenPort > 0 ? listenPort : DEFAULT_CALLBACK_PORT
  const displayHost = host === '0.0.0.0' || host === '::'
    ? '127.0.0.1'
    : (host.includes(':') && !host.startsWith('[') ? `[${host}]` : host)
  return `http://${displayHost}:${port}`
}

export function resolveCallbackBaseUrl({ publicBaseUrl, listenHost, listenPort }) {
  const pub = String(publicBaseUrl ?? '').trim().replace(/\/+$/, '')
  if (pub !== '') return pub
  return resolveLocalCallbackBaseUrl({ listenHost, listenPort })
}

// Explicitly distinguish one-way trigger mode from reachable bidirectional callback mode:
// cloud https:// Grok Bot endpoints can NEVER reach a local 127.0.0.1 receiver.
export function resolveCallbackMode({ callbackConfig, targetUrl = '', targets = [], allowLoopback = false }) {
  if (!callbackConfig?.enabled) {
    return { mode: 'off', reachable: false }
  }
  const pub = String(callbackConfig.publicBaseUrl ?? '').trim()
  const targetIsLoopback = targetUrl
    ? isLoopbackUrl(targetUrl)
    : (targets.length > 0 && targets.every(t => isLoopbackUrl(t.webhookUrl)))
  if (pub !== '') {
    if (isLoopbackUrl(pub)) {
      return (allowLoopback || targetIsLoopback)
        ? { mode: 'local-dev', reachable: true }
        : { mode: 'unreachable', reachable: false }
    }
    return { mode: 'public-https', reachable: true }
  }
  if (allowLoopback || targetIsLoopback) {
    return { mode: 'local-dev', reachable: true }
  }
  return { mode: 'unreachable', reachable: false }
}

export function buildCallbackUrl({ publicBaseUrl, listenHost, listenPort, requestId = '' }) {
  const base = resolveCallbackBaseUrl({ publicBaseUrl, listenHost, listenPort })
  return requestId ? `${base}/v1/grok-bot/callback/${encodeURIComponent(requestId)}` : `${base}/v1/grok-bot/callback`
}

export function buildHealthUrl({ publicBaseUrl, listenHost, listenPort }) {
  const base = resolveCallbackBaseUrl({ publicBaseUrl, listenHost, listenPort })
  return `${base}/v1/grok-bot/health`
}

export function buildOutboundContext({ message, extraContext, requestId, callback }) {
  const parts = [message]
  if (extraContext !== undefined) {
    const rendered = typeof extraContext === 'string'
      ? extraContext
      : JSON.stringify(extraContext)
    if (rendered) parts.push(`\nAdditional context:\n${rendered}`)
  }
  if (callback?.url) {
    const authHint = callback.reply_token
      ? `Header X-DSBot-Callback-Token: ${callback.reply_token}`
      : 'Sign with Standard Webhooks headers using the DS Bot callback secret'
    parts.push([
      '',
      'DS Bot callback instructions:',
      `- request_id: ${requestId}`,
      `- POST ${callback.url}`,
      `- ${authHint}`,
      '- JSON body: {"request_id":"' + requestId + '","status":"completed","reply":"<your response>"}',
    ].join('\n'))
  }
  return parts.join('\n')
}

export function buildGrokRoutinePrompt({ callbackUrl, requireSignature = false }) {
  const authLine = requireSignature
    ? 'Sign the POST request using Standard Webhooks headers (`webhook-id`, `webhook-timestamp`, `webhook-signature: v1,<base64_hmac_sha256>`) with your DS Bot callback signing secret.'
    : 'Include the header `X-DSBot-Callback-Token: <payload.callback.reply_token>` (or sign with Standard Webhooks headers if you configured the DS Bot callback signing secret).'
  return [
    'When triggered by a DS Bot webhook payload:',
    '1. Read `context` (or `message` and `extra_context`) from the JSON payload and complete the task.',
    `2. Send your final result back with an HTTP POST to \`payload.callback.url\` (fallback: \`${callbackUrl}\`).`,
    `3. ${authLine}`,
    '4. Use JSON body: `{"request_id": "<payload.request_id>", "status": "completed", "reply": "<your response>"}` (or `"status": "failed"` with `"error"` on failure, or `"status": "progress"` for intermediate updates).',
  ].join('\n')
}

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

export async function checkWebhookDns(urlString, { lookup = dnsLookup, allowLoopback = false } = {}) {
  const parsed = new URL(urlString)
  const host = stripBrackets(parsed.hostname)
  if (allowLoopback && isLoopbackHostname(host)) return
  if (isIP(host) !== 0) {
    if (isPrivateOrReservedIp(host)) {
      throw Object.assign(
        new Error('Webhook URL resolved to a private or reserved IP address'),
        { code: 'grok-bot/ssrf', dispatchState: 'not_dispatched' },
      )
    }
    return
  }
  let records
  try {
    records = await lookup(host, { all: true })
  } catch (error) {
    throw Object.assign(
      new Error(`Could not resolve Grok Bot webhook host: ${error?.message ?? String(error)}`),
      { code: 'grok-bot/dns', dispatchState: 'not_dispatched' },
    )
  }
  const list = Array.isArray(records) ? records : (records ? [records] : [])
  if (list.length === 0) {
    throw Object.assign(
      new Error('Could not resolve Grok Bot webhook host'),
      { code: 'grok-bot/dns', dispatchState: 'not_dispatched' },
    )
  }
  for (const entry of list) {
    if (isPrivateOrReservedIp(entry?.address)) {
      throw Object.assign(
        new Error('Webhook URL resolved to a private or reserved IP address'),
        { code: 'grok-bot/ssrf', dispatchState: 'not_dispatched' },
      )
    }
  }
}

export async function sendGrokWebhook({
  webhookUrl,
  secret,
  authMode = DEFAULT_AUTH_MODE,
  payload,
  fetchImpl = fetch,
  lookupImpl = dnsLookup,
  resolveDns,
  allowLoopback = false,
  hostRedact,
  timeoutMs = DEFAULT_SEND_TIMEOUT_MS,
  signal,
}) {
  const targetUrl = validateWebhookUrl(webhookUrl, { allowLoopback })
  const mode = normalizeAuthMode(authMode)
  const trimmedSecret = String(secret ?? '').trim()
  if (trimmedSecret === '') {
    throw Object.assign(
      new Error(mode === 'standard-webhooks' ? 'Webhook signing secret is required' : 'Webhook API key is required'),
      { code: 'grok-bot/auth', dispatchState: 'not_dispatched' },
    )
  }

  if (signal?.aborted) {
    throw Object.assign(
      new Error('Grok Bot webhook request was canceled before dispatch.'),
      { code: 'grok-bot/aborted', dispatchState: 'not_dispatched' },
    )
  }

  const shouldCheckDns = resolveDns ?? (fetchImpl === fetch && !allowLoopback)
  if (shouldCheckDns) {
    await checkWebhookDns(targetUrl, { lookup: lookupImpl, allowLoopback })
  }

  const rawBody = JSON.stringify(payload)
  const headers = {
    'Content-Type': 'application/json',
    'User-Agent': 'ds-bot',
  }
  let webhookId
  if (mode === 'standard-webhooks') {
    const signed = signStandardWebhook({ secret: trimmedSecret, rawBody: Buffer.from(rawBody, 'utf8') })
    webhookId = signed.webhookId
    Object.assign(headers, signed.headers)
  } else {
    headers.Authorization = `Bearer ${trimmedSecret}`
  }

  const redact = (text) => redactSensitiveText(text, {
    secrets: [trimmedSecret, payload?.callback?.reply_token].filter(Boolean),
    hostRedact,
  })

  const timeout = AbortSignal.timeout(timeoutMs)
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout

  let response
  try {
    response = await fetchImpl(targetUrl, {
      method: 'POST',
      headers,
      body: rawBody,
      redirect: 'error',
      signal: combined,
    })
  } catch (error) {
    if (signal?.aborted) {
      throw Object.assign(
        new Error('Grok Bot webhook request was canceled in flight; remote execution state is unknown.'),
        { code: 'grok-bot/aborted', dispatchState: 'unknown' },
      )
    }
    if (timeout.aborted || error?.name === 'TimeoutError') {
      throw Object.assign(
        new Error('Grok Bot webhook request timed out; remote execution state is unknown.'),
        { code: 'grok-bot/timeout', dispatchState: 'unknown' },
      )
    }
    throw Object.assign(
      new Error(redact(`Could not reach Grok Bot webhook: ${error?.message ?? String(error)}`)),
      { code: 'grok-bot/network', dispatchState: 'unknown' },
    )
  }

  const responseText = redact((await readBoundedResponseText(response, MAX_OUTBOUND_RESPONSE_BYTES)).slice(0, 500))

  if (response.status === 401 || response.status === 403) {
    const hint = mode === 'standard-webhooks'
      ? 'Check the signing secret.'
      : 'Check the webhook API key.'
    throw Object.assign(
      new Error(`Grok Bot rejected the webhook credentials (HTTP ${response.status}). ${hint}`),
      { code: 'grok-bot/auth', status: response.status, dispatchState: 'rejected' },
    )
  }

  if (!response.ok) {
    const detail = responseText ? `: ${responseText.slice(0, 200)}` : ''
    // Only 3xx/4xx (excluding 429) confirm the request was rejected without executing.
    // 429 and 5xx leave remote execution uncertain (`unknown`).
    const isUncertain = response.status === 429 || response.status >= 500
    throw Object.assign(
      new Error(`Grok Bot webhook returned HTTP ${response.status}${detail}`),
      {
        code: isUncertain ? 'grok-bot/uncertain' : 'grok-bot/rejected',
        status: response.status,
        dispatchState: isUncertain ? 'unknown' : 'rejected',
      },
    )
  }

  let data = null
  if (responseText !== '') {
    try { data = JSON.parse(responseText) } catch { data = responseText }
  }
  const runUuid = data && typeof data === 'object'
    ? (typeof data.runUuid === 'string' && data.runUuid.trim() !== ''
      ? data.runUuid.trim()
      : (typeof data.runId === 'string' && data.runId.trim() !== '' ? data.runId.trim() : null))
    : null

  return {
    ok: true,
    outcome: 'accepted',
    status: response.status,
    ...(runUuid ? { runUuid } : {}),
    ...(webhookId ? { webhookId } : {}),
    data,
  }
}
