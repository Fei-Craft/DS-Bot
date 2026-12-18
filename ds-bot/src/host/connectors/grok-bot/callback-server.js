// Inbound HTTP callback receiver for the built-in Grok Bot connector.
// Accepts signed Standard Webhooks callbacks (and optional per-request
// reply tokens scoped to a request's active lifecycle when HMAC is not required)
// and routes replies back to the host.
import { createServer } from 'node:http'
import {
  DEFAULT_CALLBACK_HOST,
  DEFAULT_CALLBACK_PORT,
  MAX_CALLBACK_BODY_BYTES,
  SIGNATURE_TOLERANCE_SEC,
  redactSensitiveText,
  verifyReplyToken,
  verifyStandardWebhook,
} from './protocol.js'

const REQUEST_TIMEOUT_MS = 15_000
const MAX_SEEN_WEBHOOK_IDS = 1000
const CALLBACK_PREFIX = '/v1/grok-bot/callback'
const HEALTH_PATH = '/v1/grok-bot/health'

function sendJson(res, status, body) {
  if (res.writableEnded || res.destroyed) return
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
    'Cache-Control': 'no-store',
  })
  res.end(payload)
}

function readBoundedBody(req, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = []
    let total = 0
    let done = false
    const finish = (err, value) => {
      if (done) return
      done = true
      clearTimeout(timer)
      if (err) reject(err)
      else resolve(value)
    }
    const timer = setTimeout(() => {
      finish(Object.assign(new Error('Request body timed out'), { status: 408 }))
      req.destroy()
    }, REQUEST_TIMEOUT_MS)
    timer.unref?.()

    req.on('data', (chunk) => {
      if (done) return
      total += chunk.length
      if (total > maxBytes) {
        finish(Object.assign(new Error('Callback payload too large'), { status: 413 }))
        req.pause()
        return
      }
      chunks.push(chunk)
    })
    req.on('end', () => finish(null, Buffer.concat(chunks)))
    req.on('aborted', () => finish(Object.assign(new Error('Request aborted'), { status: 400 })))
    req.on('close', () => {
      if (!req.complete) finish(Object.assign(new Error('Connection closed'), { status: 400 }))
    })
    req.on('error', (error) => finish(Object.assign(error, { status: 400 })))
  })
}

function extractBearerOrToken(headers) {
  const direct = headers?.['x-dsbot-callback-token']
  if (typeof direct === 'string' && direct.trim() !== '') return direct.trim()
  const auth = headers?.authorization
  if (typeof auth === 'string') {
    const match = auth.match(/^Bearer\s+(\S+)$/i)
    if (match) return match[1].trim()
  }
  return ''
}

function normalizeCallbackStatus(raw, hasError) {
  const s = String(raw ?? '').trim().toLowerCase()
  if (s === 'progress' || s === 'running' || s === 'in_progress' || s === 'working' || s === 'update') return 'progress'
  if (s === 'failed' || s === 'error' || s === 'errored' || s === 'rejected') return 'failed'
  if (s === 'canceled' || s === 'cancelled') return 'canceled'
  if (s === 'completed' || s === 'complete' || s === 'done' || s === 'ok' || s === 'success' || s === 'succeeded') return 'completed'
  return hasError ? 'failed' : 'completed'
}

function extractReplyText(payload) {
  for (const key of ['reply', 'message', 'text', 'output', 'content', 'summary']) {
    const val = payload?.[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
  }
  if (payload?.result !== undefined && payload?.result !== null) {
    if (typeof payload.result === 'string' && payload.result.trim() !== '') return payload.result.trim()
    if (typeof payload.result === 'object') {
      for (const key of ['reply', 'message', 'text', 'output', 'content', 'summary']) {
        const val = payload.result[key]
        if (typeof val === 'string' && val.trim() !== '') return val.trim()
      }
      try {
        return JSON.stringify(payload.result, null, 2)
      } catch { /* ignore */ }
    }
  }
  return ''
}

function extractErrorText(payload) {
  for (const key of ['error', 'error_message', 'detail', 'reason']) {
    const val = payload?.[key]
    if (typeof val === 'string' && val.trim() !== '') return val.trim()
    if (val && typeof val === 'object' && typeof val.message === 'string' && val.message.trim() !== '') {
      return val.message.trim()
    }
  }
  return ''
}

export function createCallbackServer({
  getCallbackSecret,
  isSignatureRequired,
  isReadOnly = () => false,
  lookupRequest,
  hasPersistedWebhookId,
  onCallback,
  hostRedact,
  createServerImpl = createServer,
  warn = () => {},
} = {}) {
  let server = null
  let boundHost = null
  let boundPort = null
  let lastError = null
  let disposed = false
  let lifecycle = Promise.resolve()
  const sockets = new Set()
  const seenWebhookIds = new Map()
  const inFlightWebhookIds = new Set()

  function pruneSeenWebhookIds(nowSec) {
    const cutoff = nowSec - SIGNATURE_TOLERANCE_SEC * 2
    for (const [seenId, seenAt] of seenWebhookIds) {
      if (seenAt < cutoff) seenWebhookIds.delete(seenId)
      else break
    }
  }

  function hasSeenWebhookId(id, nowSec) {
    pruneSeenWebhookIds(nowSec)
    if (seenWebhookIds.has(id)) return true
    if (hasPersistedWebhookId?.(id, nowSec) === true) return true
    return false
  }

  function rememberWebhookId(id, nowSec) {
    pruneSeenWebhookIds(nowSec)
    seenWebhookIds.set(id, nowSec)
    while (seenWebhookIds.size > MAX_SEEN_WEBHOOK_IDS) {
      const oldest = seenWebhookIds.keys().next().value
      seenWebhookIds.delete(oldest)
    }
  }

  async function handleRequest(req, res) {
    let url
    try {
      url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`)
    } catch {
      sendJson(res, 400, { ok: false, error: 'Invalid request URL' })
      return
    }

    if (req.method === 'GET' && url.pathname === HEALTH_PATH) {
      sendJson(res, 200, { ok: true, service: 'ds-bot-grok-bot-callback' })
      return
    }

    const isRootCallback = url.pathname === CALLBACK_PREFIX || url.pathname === `${CALLBACK_PREFIX}/`
    const hasPathId = url.pathname.startsWith(`${CALLBACK_PREFIX}/`) && !isRootCallback
    if (req.method !== 'POST' || (!isRootCallback && !hasPathId)) {
      sendJson(res, 404, { ok: false, error: 'Not found' })
      return
    }
    if (isReadOnly()) {
      sendJson(res, 503, { ok: false, error: 'Host is read-only' })
      return
    }

    let pathRequestId = ''
    if (hasPathId) {
      const tail = url.pathname.slice(CALLBACK_PREFIX.length + 1)
      if (tail.includes('/')) {
        sendJson(res, 404, { ok: false, error: 'Not found' })
        return
      }
      try {
        pathRequestId = decodeURIComponent(tail).trim()
      } catch {
        sendJson(res, 400, { ok: false, error: 'Invalid request ID in path' })
        return
      }
    }

    let rawBody
    try {
      rawBody = await readBoundedBody(req, MAX_CALLBACK_BODY_BYTES)
    } catch (error) {
      sendJson(res, error?.status || 400, { ok: false, error: error?.message || 'Could not read body' })
      return
    }

    let payload
    try {
      const text = rawBody.toString('utf8').trim()
      payload = text === '' ? {} : JSON.parse(text)
    } catch {
      sendJson(res, 400, { ok: false, error: 'Callback body must be valid JSON' })
      return
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) {
      sendJson(res, 400, { ok: false, error: 'Callback body must be a JSON object' })
      return
    }

    const bodyRequestId = typeof payload.request_id === 'string'
      ? payload.request_id.trim()
      : (typeof payload.requestId === 'string' ? payload.requestId.trim() : '')
    if (pathRequestId !== '' && bodyRequestId !== '' && pathRequestId !== bodyRequestId) {
      sendJson(res, 400, { ok: false, error: 'request_id mismatch between URL and body' })
      return
    }
    const requestId = pathRequestId || bodyRequestId
    if (requestId === '') {
      sendJson(res, 400, { ok: false, error: 'Missing request_id' })
      return
    }

    const secret = getCallbackSecret?.()
    const requireSig = isSignatureRequired?.() === true
    const nowSec = Math.floor(Date.now() / 1000)

    let authenticatedVia = null
    let sigResult = null
    if (typeof secret === 'string' && secret.trim() !== '') {
      sigResult = verifyStandardWebhook({ secret, headers: req.headers, rawBody, nowSec })
      if (sigResult.ok) authenticatedVia = 'hmac'
    }

    const existing = lookupRequest?.(requestId)
    let tokenExpired = false
    if (authenticatedVia === null && !requireSig) {
      const token = extractBearerOrToken(req.headers)
      if (existing && token !== '') {
        if (typeof existing.replyTokenExpiresAt === 'number' && Date.now() > existing.replyTokenExpiresAt) {
          tokenExpired = true
        } else if (verifyReplyToken(token, existing.replyTokenHash, existing.replyTokenExpiresAt)) {
          authenticatedVia = 'reply-token'
        }
      }
    }

    if (authenticatedVia === null) {
      const reason = requireSig
        ? `Invalid or missing Standard Webhooks signature (${sigResult?.reason ?? 'unauthorized'})`
        : tokenExpired
          ? 'Callback reply token expired'
          : 'Unauthorized callback: provide a valid Standard Webhooks signature or X-DSBot-Callback-Token'
      sendJson(res, 401, { ok: false, error: reason })
      return
    }

    // Standard Webhooks HMAC covers the body, not the URL path: require
    // `request_id` inside the signed JSON body so a signed payload cannot be
    // replayed against another request_id path.
    if (authenticatedVia === 'hmac' && bodyRequestId === '') {
      sendJson(res, 400, { ok: false, error: 'Signed callbacks must include request_id in the JSON body' })
      return
    }

    const webhookId = authenticatedVia === 'hmac' && sigResult?.webhookId ? sigResult.webhookId : ''
    if (webhookId !== '') {
      if (inFlightWebhookIds.has(webhookId) || hasSeenWebhookId(webhookId, nowSec)) {
        sendJson(res, 409, { ok: false, error: 'Duplicate webhook-id' })
        return
      }
    }

    if (!existing) {
      sendJson(res, 404, { ok: false, error: 'Unknown request_id' })
      return
    }

    const errorText = extractErrorText(payload)
    const status = normalizeCallbackStatus(payload.status, errorText !== '')
    const reply = extractReplyText(payload)
    const metadata = payload.metadata && typeof payload.metadata === 'object' && !Array.isArray(payload.metadata)
      ? payload.metadata
      : undefined

    // Reserve webhook-id BEFORE awaiting onCallback so two identical concurrent
    // deliveries never slip past the replay check; release on failure/5xx so
    // legitimate retries after transient errors still succeed.
    if (webhookId !== '') inFlightWebhookIds.add(webhookId)
    try {
      const outcome = await onCallback?.({
        requestId,
        status,
        reply,
        error: errorText,
        metadata,
        authenticatedVia,
        webhookId: webhookId || undefined,
        webhookTimestampSec: webhookId ? nowSec : undefined,
        receivedAt: Date.now(),
      })
      if (outcome?.httpStatus && outcome.httpStatus >= 400) {
        sendJson(res, outcome.httpStatus, { ok: false, error: outcome.error || 'Callback rejected' })
        return
      }
      if (webhookId !== '') {
        rememberWebhookId(webhookId, nowSec)
      }
      sendJson(res, 200, {
        ok: true,
        request_id: requestId,
        status: outcome?.status ?? status,
        ...(outcome?.duplicate ? { duplicate: true } : {}),
        ...(outcome?.ignored ? { ignored: true } : {}),
      })
    } catch (error) {
      const safeMsg = redactSensitiveText(error?.message ?? String(error), {
        secrets: [secret].filter(Boolean),
        hostRedact,
      })
      warn('ds-bot: grok-bot callback handling failed: %s', safeMsg)
      sendJson(res, 500, { ok: false, error: 'Failed to process callback' })
    } finally {
      if (webhookId !== '') inFlightWebhookIds.delete(webhookId)
    }
  }

  async function stopNow() {
    const active = server
    server = null
    boundHost = null
    boundPort = null
    if (!active) return
    for (const sock of sockets) {
      try { sock.destroy() } catch { /* ignore */ }
    }
    sockets.clear()
    await new Promise(resolve => {
      try { active.close(() => resolve()) } catch { resolve() }
    })
  }

  function start({ host = DEFAULT_CALLBACK_HOST, port = DEFAULT_CALLBACK_PORT } = {}) {
    lifecycle = lifecycle.catch(() => {}).then(async () => {
      if (disposed) return
      if (server && boundHost === host && (port === 0 ? boundPort !== null : boundPort === port)) {
        lastError = null
        return
      }
      await stopNow()
      if (disposed) return
      const candidate = createServerImpl((req, res) => {
        void handleRequest(req, res).catch((error) => {
          const safeMsg = redactSensitiveText(error?.message ?? String(error), { hostRedact })
          warn('ds-bot: grok-bot callback server error: %s', safeMsg)
          sendJson(res, 500, { ok: false, error: 'Internal callback server error' })
        })
      })
      candidate.on('connection', (sock) => {
        sockets.add(sock)
        sock.once('close', () => sockets.delete(sock))
      })
      try {
        await new Promise((resolve, reject) => {
          const onError = (err) => {
            candidate.off('listening', onListening)
            reject(err)
          }
          const onListening = () => {
            candidate.off('error', onError)
            resolve()
          }
          candidate.once('error', onError)
          candidate.once('listening', onListening)
          candidate.listen(port, host)
        })
        if (disposed) {
          await new Promise(resolve => {
            try { candidate.close(() => resolve()) } catch { resolve() }
          })
          return
        }
        candidate.on('error', (err) => {
          lastError = err?.code === 'EADDRINUSE'
            ? `Callback port ${port} is already in use`
            : `Callback server error: ${err?.message ?? String(err)}`
          warn('ds-bot: grok-bot callback server runtime error: %s', lastError)
          if (server === candidate) {
            server = null
            boundHost = null
            boundPort = null
          }
        })
        const addr = candidate.address()
        server = candidate
        boundHost = host
        boundPort = typeof addr === 'object' && addr ? addr.port : port
        lastError = null
      } catch (error) {
        try { candidate.close() } catch { /* ignore */ }
        const code = error?.code
        lastError = code === 'EADDRINUSE'
          ? `Callback port ${port} is already in use`
          : `Could not listen on ${host}:${port} (${error?.message ?? String(error)})`
        warn('ds-bot: grok-bot callback server failed: %s', lastError)
      }
    })
    return lifecycle
  }

  function stop() {
    lifecycle = lifecycle.catch(() => {}).then(async () => {
      await stopNow()
      lastError = null
    })
    return lifecycle
  }

  async function dispose() {
    disposed = true
    await stop()
    seenWebhookIds.clear()
    inFlightWebhookIds.clear()
  }

  function status() {
    return {
      running: server !== null,
      host: boundHost,
      port: boundPort,
      error: lastError,
    }
  }

  return { start, stop, dispose, status }
}
