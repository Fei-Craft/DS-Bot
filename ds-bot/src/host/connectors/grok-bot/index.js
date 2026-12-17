// Built-in Grok Bot connector: triggers Grok Bot Webhook Routines using
// Standard Webhooks (HMAC-SHA256) and runs an inbound HTTP callback receiver
// so Grok Bots can push progress and final replies back to DS Bot sessions.
import { randomBytes, randomUUID } from 'node:crypto'
import { chmod, mkdir, readFile, rm, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { replaceFile, writeFileFlushed } from '../../files.js'
import { output } from '../../tools.js'
import { createCallbackServer } from './callback-server.js'
import {
  CALLBACK_SECRET_NAME,
  DEFAULT_CALLBACK_HOST,
  DEFAULT_CALLBACK_PORT,
  DEFAULT_SEND_TIMEOUT_MS,
  DEFAULT_WAIT_TIMEOUT_SEC,
  MAX_WAIT_TIMEOUT_SEC,
  buildCallbackUrl,
  buildGrokRoutinePrompt,
  buildHealthUrl,
  generateReplyToken,
  generateWebhookSecret,
  hashReplyToken,
  maskWebhookHost,
  normalizeTargetId,
  sendGrokWebhook,
  targetSecretName,
  validateListenHost,
  validateListenPort,
  validatePublicBaseUrl,
  validateWebhookUrl,
} from './protocol.js'

export const GROK_BOT_TOOL_NAMES = [
  'grok_bot_list',
  'grok_bot_send',
  'grok_bot_status',
  'grok_bot_cancel',
]

const MAX_TERMINAL_REQUESTS = 100
const MAX_PENDING_REQUESTS = 500
const MAX_PROGRESS_ENTRIES = 20
const MAX_CONCURRENT_SENDS = 5
const PENDING_TTL_MS = 24 * 60 * 60 * 1000
const MAX_REPLY_CHARS = 32_000
const MAX_PROGRESS_CHARS = 2_000
const MAX_MESSAGE_CHARS = 24_000
const DELIVERY_RETRY_DELAYS_MS = [2_000, 10_000, 30_000]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function clampString(value, maxLen) {
  const text = String(value ?? '').trim()
  return text.length > maxLen ? `${text.slice(0, maxLen)}…` : text
}

function formatIso(ms) {
  return typeof ms === 'number' && Number.isFinite(ms) ? new Date(ms).toISOString() : ''
}

function formatCallbackDelivery(record) {
  const header = `[Grok Bot · ${record.targetName}]`
  if (record.status === 'failed') {
    const err = record.error || 'The Grok Bot routine reported a failure.'
    return `${header} Request ${record.id} failed:\n${err}${record.reply ? `\n\n${record.reply}` : ''}`
  }
  const body = record.reply || '(empty reply)'
  return `${header} Reply for request ${record.id}:\n${body}`
}

function formatStatusEntry(record) {
  const lines = [
    `Request: ${record.id}`,
    `Target: ${record.targetName} (${record.targetId})`,
    `Status: ${record.status}`,
    `Sent: ${formatIso(record.createdAt)}`,
  ]
  if (record.completedAt) lines.push(`Completed: ${formatIso(record.completedAt)}`)
  if (record.progress?.length > 0) {
    lines.push('Progress:')
    for (const p of record.progress.slice(-5)) {
      lines.push(`- [${formatIso(p.at)}] ${p.text}`)
    }
  }
  if (record.error) lines.push(`Error: ${record.error}`)
  if (record.reply) lines.push('', 'Reply:', record.reply)
  return lines.join('\n')
}

export function install(rt, host) {
  const { state } = rt
  const config = rt.config?.grokBotConnector ?? {}
  const sendWebhookFn = config.sendWebhook ?? sendGrokWebhook
  const fetchImpl = config.fetch
  const createServerImpl = config.createServer
  const sendTimeoutMs = Number.isFinite(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : DEFAULT_SEND_TIMEOUT_MS
  const defaultPortOverride = Number.isInteger(config.callbackPort) && config.callbackPort >= 0 && config.callbackPort <= 65535
    ? config.callbackPort
    : undefined
  const defaultHostOverride = typeof config.callbackHost === 'string' && config.callbackHost.trim() !== ''
    ? config.callbackHost.trim()
    : undefined

  const connectorDir = typeof rt.home === 'string' && rt.home !== ''
    ? join(rt.home, 'connectors', 'grok-bot')
    : undefined
  const requestsFile = connectorDir ? join(connectorDir, 'requests.json') : undefined

  let disposed = false
  let lifecycleEpoch = 0
  let disposeController = new AbortController()
  let activeSends = 0
  const sendWaiters = []
  const activeRuns = new Set()
  const mountedTools = new Set()
  const requests = new Map()
  const replyWaiters = new Map()
  const deliveryTimers = new Map()
  const deliveryInFlight = new Set()
  const callbackQueues = new Map()
  let receivedCount = 0
  let requestsLoaded = false
  let persistQueue = Promise.resolve()
  let mutateQueue = Promise.resolve()

  const isHostWritable = () => rt.readOnly?.() === undefined
  const saved = () => state.connectors?.['grok-bot']

  function serializeMutation(task) {
    const next = mutateQueue.catch(() => {}).then(task)
    mutateQueue = next.catch(() => {})
    return next
  }

  function targetsOf() {
    const raw = saved()?.targets
    if (!Array.isArray(raw)) return []
    return raw.filter(item => isPlainObject(item) && typeof item.id === 'string' && typeof item.webhookUrl === 'string')
  }

  function callbackConfigOf() {
    const raw = isPlainObject(saved()?.callback) ? saved().callback : {}
    const listenHost = typeof raw.listenHost === 'string' && raw.listenHost.trim() !== ''
      ? raw.listenHost.trim()
      : (defaultHostOverride ?? DEFAULT_CALLBACK_HOST)
    const listenPort = Number.isInteger(raw.listenPort) && raw.listenPort >= 0 && raw.listenPort <= 65535
      ? raw.listenPort
      : (defaultPortOverride ?? DEFAULT_CALLBACK_PORT)
    return {
      enabled: raw.enabled !== false,
      listenHost,
      listenPort,
      publicBaseUrl: typeof raw.publicBaseUrl === 'string' ? raw.publicBaseUrl.trim() : '',
      requireSignature: raw.requireSignature === true,
    }
  }

  function isEnabled() {
    return saved()?.enabled === true && targetsOf().length > 0
  }

  function readTargetSecret(targetId) {
    return host.secrets?.value?.(targetSecretName(targetId))
  }

  function readCallbackSecret() {
    return host.secrets?.value?.(CALLBACK_SECRET_NAME)
  }

  async function ensureCallbackSecret() {
    await host.secrets?.load?.()
    const existing = readCallbackSecret()
    if (typeof existing === 'string' && existing.trim() !== '') return existing
    const fresh = generateWebhookSecret()
    await host.secrets.writeSecret(CALLBACK_SECRET_NAME, fresh, 'Grok Bot connector callback signing secret')
    return fresh
  }

  async function savePatch(patch) {
    const hadEntry = state.connectors !== undefined && Object.hasOwn(state.connectors, 'grok-bot')
    const prevEntry = hadEntry ? state.connectors['grok-bot'] : undefined
    const current = isPlainObject(prevEntry) ? prevEntry : {}
    state.connectors = {
      ...(state.connectors ?? {}),
      'grok-bot': { ...current, ...patch },
    }
    try {
      await rt.save()
    } catch (error) {
      if (hadEntry) {
        state.connectors = { ...(state.connectors ?? {}), 'grok-bot': prevEntry }
      } else if (state.connectors !== undefined) {
        delete state.connectors['grok-bot']
      }
      throw error
    }
  }

  // Only prune terminal history; never drop active pending requests or undelivered callbacks.
  function pruneRequests() {
    const now = Date.now()
    for (const record of requests.values()) {
      if (record.status === 'pending' && now - record.createdAt > PENDING_TTL_MS) {
        record.status = 'timed_out'
        record.updatedAt = now
        delete record.replyTokenHash
      }
    }
    const terminalIds = []
    for (const [id, rec] of requests) {
      if (rec.status !== 'pending' && rec.deliveryState !== 'pending') {
        terminalIds.push(id)
      }
    }
    while (terminalIds.length > MAX_TERMINAL_REQUESTS) {
      const oldest = terminalIds.shift()
      requests.delete(oldest)
    }
  }

  function pendingRequestCount() {
    let count = 0
    for (const rec of requests.values()) {
      if (rec.status === 'pending') count += 1
    }
    return count
  }

  async function loadRequestsOnce() {
    if (requestsLoaded) return
    requestsLoaded = true
    if (!requestsFile) return
    try {
      const raw = JSON.parse(await readFile(requestsFile, 'utf8'))
      const list = Array.isArray(raw?.requests) ? raw.requests : []
      for (const item of list) {
        if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '') continue
        requests.set(item.id, {
          id: item.id,
          targetId: String(item.targetId ?? ''),
          targetName: String(item.targetName ?? ''),
          botId: String(item.botId ?? ''),
          sessionId: typeof item.sessionId === 'string' ? item.sessionId : undefined,
          roomId: typeof item.roomId === 'string' ? item.roomId : undefined,
          messagePreview: String(item.messagePreview ?? ''),
          status: String(item.status ?? 'pending'),
          createdAt: Number(item.createdAt) || Date.now(),
          updatedAt: Number(item.updatedAt) || Date.now(),
          ...(typeof item.completedAt === 'number' ? { completedAt: item.completedAt } : {}),
          ...(typeof item.reply === 'string' ? { reply: item.reply } : {}),
          ...(typeof item.error === 'string' ? { error: item.error } : {}),
          ...(Array.isArray(item.progress) ? { progress: item.progress.slice(-MAX_PROGRESS_ENTRIES) } : { progress: [] }),
          ...(typeof item.replyTokenHash === 'string' && item.status === 'pending' ? { replyTokenHash: item.replyTokenHash } : {}),
          ...(typeof item.authenticatedVia === 'string' ? { authenticatedVia: item.authenticatedVia } : {}),
          ...(typeof item.deliveryState === 'string' ? { deliveryState: item.deliveryState } : {}),
          ...(typeof item.deliveryAttempts === 'number' ? { deliveryAttempts: item.deliveryAttempts } : {}),
          ...(typeof item.deliveryError === 'string' ? { deliveryError: item.deliveryError } : {}),
        })
      }
      if (typeof raw?.receivedCount === 'number' && Number.isFinite(raw.receivedCount)) {
        receivedCount = raw.receivedCount
      }
      pruneRequests()
    } catch { /* absent or unreadable */ }
  }

  function serializeRecordForDisk(rec) {
    const out = {
      id: rec.id,
      targetId: rec.targetId,
      targetName: rec.targetName,
      botId: rec.botId,
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.roomId ? { roomId: rec.roomId } : {}),
      messagePreview: rec.messagePreview,
      status: rec.status,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(typeof rec.completedAt === 'number' ? { completedAt: rec.completedAt } : {}),
      ...(typeof rec.reply === 'string' ? { reply: rec.reply } : {}),
      ...(typeof rec.error === 'string' ? { error: rec.error } : {}),
      progress: Array.isArray(rec.progress) ? rec.progress.slice(-MAX_PROGRESS_ENTRIES) : [],
      ...(typeof rec.replyTokenHash === 'string' && rec.status === 'pending' ? { replyTokenHash: rec.replyTokenHash } : {}),
      ...(typeof rec.authenticatedVia === 'string' ? { authenticatedVia: rec.authenticatedVia } : {}),
      ...(typeof rec.deliveryState === 'string' ? { deliveryState: rec.deliveryState } : {}),
      ...(typeof rec.deliveryAttempts === 'number' ? { deliveryAttempts: rec.deliveryAttempts } : {}),
      ...(typeof rec.deliveryError === 'string' ? { deliveryError: rec.deliveryError } : {}),
    }
    return out
  }

  function persistRequestsNow({ throwOnError = false, lease } = {}) {
    if (!requestsFile) return Promise.resolve()
    const myEpoch = lifecycleEpoch
    const capturedLease = lease !== undefined ? lease : rt.teamWriteLease?.()
    const run = persistQueue.catch(() => {}).then(async () => {
      if (disposed || myEpoch !== lifecycleEpoch) return
      if (!isHostWritable()) {
        const err = Object.assign(new Error('Host lost write lease for Grok Bot request store.'), { code: 'ELOCKLOST' })
        if (throwOnError) throw err
        return
      }
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(capturedLease)
        } catch (err) {
          if (throwOnError) throw err
          return
        }
      }
      pruneRequests()
      const snapshot = JSON.stringify({
        version: 1,
        receivedCount,
        requests: [...requests.values()].map(serializeRecordForDisk),
      }, null, 2)
      await mkdir(dirname(requestsFile), { recursive: true })
      const temp = `${requestsFile}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
      try {
        await writeFileFlushed(temp, `${snapshot}\n`, { mode: 0o600 })
        try { await chmod(temp, 0o600) } catch { /* windows */ }
        if (disposed || myEpoch !== lifecycleEpoch || !isHostWritable()) {
          throw Object.assign(new Error('Host lost write lease before committing Grok Bot request store.'), { code: 'ELOCKLOST' })
        }
        if (typeof rt.assertTeamWriteLease === 'function') {
          rt.assertTeamWriteLease(capturedLease)
        }
        await replaceFile(temp, requestsFile)
      } catch (error) {
        await unlink(temp).catch(() => {})
        if (throwOnError) throw error
        rt.warn?.('ds-bot: grok-bot request store write failed: %s', host.reason(error))
      }
    })
    persistQueue = run.catch((error) => {
      if (!throwOnError) {
        rt.warn?.('ds-bot: grok-bot request store write failed: %s', host.reason(error))
      }
    })
    return throwOnError ? run : persistQueue
  }

  function clearDeliveryTimer(requestId) {
    const timer = deliveryTimers.get(requestId)
    if (timer !== undefined) {
      clearTimeout(timer)
      deliveryTimers.delete(requestId)
    }
  }

  function clearAllDeliveryTimers() {
    for (const timer of deliveryTimers.values()) clearTimeout(timer)
    deliveryTimers.clear()
  }

  async function attemptAsyncDelivery(record) {
    if (disposed || !isHostWritable()) return false
    if (record.deliveryState !== 'pending') return true
    if (record.status === 'canceled' || replyWaiters.has(record.id)) return true
    if (rt.botOf?.(record.botId) === undefined || typeof rt.deliver !== 'function') {
      record.deliveryState = 'abandoned'
      record.deliveryError = 'Originating Bot is no longer available'
      void persistRequestsNow()
      return false
    }
    if (deliveryInFlight.has(record.id)) return false
    deliveryInFlight.add(record.id)
    clearDeliveryTimer(record.id)
    const myEpoch = lifecycleEpoch
    try {
      record.deliveryAttempts = (record.deliveryAttempts ?? 0) + 1
      const deliveryText = formatCallbackDelivery(record)
      await rt.deliver({
        toId: record.botId,
        // Direct chats follow the Bot's current active segment so callbacks after
        // a segment rollover never land in an archived part; group rooms keep roomId.
        ...(record.roomId ? { roomId: record.roomId, ...(record.sessionId ? { sessionId: record.sessionId } : {}) } : {}),
        role: 'connector',
        text: deliveryText,
        wake: true,
        idempotencyKey: `grok-bot:cb:${record.id}`,
      })
      if (disposed || myEpoch !== lifecycleEpoch) return false
      record.deliveryState = 'delivered'
      delete record.deliveryError
      await persistRequestsNow()
      rt.notifyLive?.()
      return true
    } catch (error) {
      if (disposed || myEpoch !== lifecycleEpoch) return false
      record.deliveryError = host.reason(error)
      rt.warn?.('ds-bot: grok-bot callback delivery to %s failed (attempt %d): %s', record.botId, record.deliveryAttempts, record.deliveryError)
      await persistRequestsNow()
      const retryIndex = record.deliveryAttempts - 1
      if (retryIndex < DELIVERY_RETRY_DELAYS_MS.length && isHostWritable()) {
        const delay = DELIVERY_RETRY_DELAYS_MS[retryIndex]
        const timer = setTimeout(() => {
          deliveryTimers.delete(record.id)
          void attemptAsyncDelivery(record)
        }, delay)
        timer.unref?.()
        deliveryTimers.set(record.id, timer)
      }
      return false
    } finally {
      deliveryInFlight.delete(record.id)
    }
  }

  function flushPendingDeliveries() {
    if (disposed || !isHostWritable()) return Promise.resolve()
    const jobs = []
    for (const record of requests.values()) {
      if (record.deliveryState === 'pending' && (record.status === 'completed' || record.status === 'failed')) {
        jobs.push(attemptAsyncDelivery(record))
      }
    }
    return jobs.length > 0 ? Promise.allSettled(jobs) : Promise.resolve()
  }

  function serializeCallbackForRequest(requestId, task) {
    const prev = callbackQueues.get(requestId) ?? Promise.resolve()
    const current = prev.catch(() => {}).then(task)
    callbackQueues.set(requestId, current)
    const cleanup = () => {
      if (callbackQueues.get(requestId) === current) callbackQueues.delete(requestId)
    }
    current.then(cleanup, cleanup)
    return current
  }

  function restoreRecord(record, snapshot) {
    for (const k of Object.keys(record)) delete record[k]
    Object.assign(record, snapshot)
  }

  async function handleInboundCallback({ requestId, status, reply, error, authenticatedVia, receivedAt }) {
    return serializeCallbackForRequest(requestId, async () => {
      if (disposed || !isHostWritable()) {
        return { httpStatus: 503, error: 'Host is read-only' }
      }
      await loadRequestsOnce()
      if (disposed || !isHostWritable()) {
        return { httpStatus: 503, error: 'Host is read-only' }
      }
      const record = requests.get(requestId)
      if (!record) return { status: 'unknown', ignored: true }

      if (record.status === 'canceled' || record.status === 'timed_out') {
        return { status: record.status, ignored: true }
      }
      if (record.status === 'completed' || record.status === 'failed') {
        if (record.deliveryState === 'pending') {
          void attemptAsyncDelivery(record)
        }
        return { status: record.status, duplicate: true }
      }

      const snapshot = { ...record, progress: Array.isArray(record.progress) ? [...record.progress] : [] }
      const persistOrRollback = async () => {
        try {
          await persistRequestsNow({ throwOnError: true })
          return null
        } catch (persistErr) {
          restoreRecord(record, snapshot)
          receivedCount = Math.max(0, receivedCount - 1)
          return {
            httpStatus: 503,
            error: persistErr?.code === 'ELOCKLOST'
              ? 'Host is read-only'
              : 'Could not persist callback state; retry later',
          }
        }
      }

      receivedCount += 1
      record.updatedAt = receivedAt
      record.authenticatedVia = authenticatedVia

      if (status === 'progress') {
        const text = clampString(reply || error || 'Working…', MAX_PROGRESS_CHARS)
        record.progress = [...(record.progress ?? []), { at: receivedAt, text }].slice(-MAX_PROGRESS_ENTRIES)
        const errResp = await persistOrRollback()
        if (errResp) return errResp
        rt.notifyLive?.()
        return { status: 'progress' }
      }

      const terminalStatus = status === 'failed' ? 'failed' : (status === 'canceled' ? 'canceled' : 'completed')
      record.status = terminalStatus
      record.completedAt = receivedAt
      if (reply) record.reply = clampString(reply, MAX_REPLY_CHARS)
      if (error) record.error = clampString(error, MAX_PROGRESS_CHARS)
      delete record.replyTokenHash

      const hasSyncWaiter = replyWaiters.has(requestId)
      if (hasSyncWaiter) {
        record.deliveryState = 'sync'
        const errResp = await persistOrRollback()
        if (errResp) return errResp
        const waiter = replyWaiters.get(requestId)
        if (waiter) {
          replyWaiters.delete(requestId)
          clearTimeout(waiter.timer)
          waiter.cleanup?.()
          waiter.resolve({ settled: true, record })
        } else if (terminalStatus !== 'canceled') {
          // Waiter timed out/aborted while persistRequestsNow was in flight:
          // hand off to durable async delivery so the reply is never lost.
          record.deliveryState = 'pending'
          record.deliveryAttempts = 0
          await persistRequestsNow()
          await attemptAsyncDelivery(record)
        }
        rt.notifyLive?.()
        return { status: terminalStatus }
      }

      if (terminalStatus !== 'canceled') {
        record.deliveryState = 'pending'
        record.deliveryAttempts = 0
        const errResp = await persistOrRollback()
        if (errResp) return errResp
        await attemptAsyncDelivery(record)
      } else {
        const errResp = await persistOrRollback()
        if (errResp) return errResp
      }
      rt.notifyLive?.()
      return { status: terminalStatus }
    })
  }

  const callbackServer = createCallbackServer({
    getCallbackSecret: () => readCallbackSecret(),
    isSignatureRequired: () => callbackConfigOf().requireSignature,
    isReadOnly: () => !isHostWritable(),
    lookupRequest: (requestId) => requests.get(requestId),
    onCallback: handleInboundCallback,
    createServerImpl,
    warn: (...args) => rt.warn?.(...args),
  })

  async function reconcileCallbackServer() {
    if (disposed) return
    const myEpoch = lifecycleEpoch
    const cb = callbackConfigOf()
    const capturedLease = rt.teamWriteLease?.()
    const leaseValid = () => {
      if (typeof rt.assertTeamWriteLease !== 'function') return true
      try {
        rt.assertTeamWriteLease(capturedLease)
        return true
      } catch {
        return false
      }
    }
    const shouldListen = () => !disposed && myEpoch === lifecycleEpoch && isEnabled() && cb.enabled && isHostWritable() && leaseValid()
    if (!shouldListen()) {
      await callbackServer.stop()
      return
    }
    await loadRequestsOnce()
    if (!shouldListen()) {
      await callbackServer.stop()
      return
    }
    if (!readCallbackSecret()) {
      await ensureCallbackSecret().catch(() => {})
    }
    if (!shouldListen()) {
      await callbackServer.stop()
      return
    }
    await callbackServer.start({ host: cb.listenHost, port: cb.listenPort })
    if (!shouldListen()) {
      await callbackServer.stop()
      return
    }
    await flushPendingDeliveries()
  }

  function resolvedCallbackEndpoints(requestId = '') {
    const cb = callbackConfigOf()
    const live = callbackServer.status()
    const effectivePort = live.running && Number.isInteger(live.port) ? live.port : cb.listenPort
    const effectiveHost = live.running && live.host ? live.host : cb.listenHost
    return {
      callbackUrl: buildCallbackUrl({
        publicBaseUrl: cb.publicBaseUrl,
        listenHost: effectiveHost,
        listenPort: effectivePort,
        requestId,
      }),
      healthUrl: buildHealthUrl({
        publicBaseUrl: cb.publicBaseUrl,
        listenHost: effectiveHost,
        listenPort: effectivePort,
      }),
      effectivePort,
      effectiveHost,
      live,
    }
  }

  function currentState() {
    if (!isEnabled()) return { state: 'off' }
    const cb = callbackConfigOf()
    const live = callbackServer.status()
    if (cb.enabled && live.error && isHostWritable()) {
      return { state: 'error', error: live.error }
    }
    return { state: 'ready' }
  }

  function isReady() {
    return currentState().state === 'ready'
  }

  function activeToolNames() {
    return isEnabled() ? [...GROK_BOT_TOOL_NAMES] : []
  }

  function acquireSendSlot(signal) {
    if (activeSends < MAX_CONCURRENT_SENDS) {
      activeSends += 1
      return Promise.resolve()
    }
    return new Promise((resolve, reject) => {
      if (signal?.aborted) {
        reject(Object.assign(new Error('Grok Bot request was canceled.'), { code: 'grok-bot/aborted' }))
        return
      }
      const entry = {
        resolve,
        reject,
        cleanup: () => {
          if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        },
      }
      const onAbort = () => {
        const idx = sendWaiters.indexOf(entry)
        if (idx >= 0) sendWaiters.splice(idx, 1)
        reject(Object.assign(new Error('Grok Bot request was canceled.'), { code: 'grok-bot/aborted' }))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      sendWaiters.push(entry)
    })
  }

  function releaseSendSlot() {
    const next = sendWaiters.shift()
    if (next) {
      next.cleanup?.()
      next.resolve()
      return
    }
    activeSends = Math.max(0, activeSends - 1)
  }

  // Return the wrapped promise so rejections are handled by the caller rather
  // than becoming unhandled rejections on a detached `.finally()` chain.
  function trackRun(promise) {
    let tracked
    tracked = Promise.resolve(promise).finally(() => activeRuns.delete(tracked))
    activeRuns.add(tracked)
    return tracked
  }

  function resolveTarget(rawSelector) {
    const list = targetsOf()
    if (list.length === 0) {
      throw new Error('No Grok Bot targets are configured. Add one in Settings → Connectors → Grok Bot.')
    }
    const selector = String(rawSelector ?? '').trim()
    if (selector === '') {
      if (list.length === 1) return list[0]
      const names = list.map(item => `${item.name} (${item.id})`).join(', ')
      throw new Error(`Multiple Grok Bots are configured (${names}). Pass "target" to choose one.`)
    }
    const lower = selector.toLowerCase()
    const exactId = list.find(item => item.id.toLowerCase() === lower)
    if (exactId) return exactId
    const exactName = list.find(item => item.name.toLowerCase() === lower)
    if (exactName) return exactName
    throw new Error(`No Grok Bot target matching "${selector}". Use grok_bot_list to see available targets.`)
  }

  function callerBotOf(exec) {
    const agentId = exec?.agent?.id
    const self = rt.selfOf?.(agentId)
    const bot = rt.botOf?.(self)
    return { agentId, bot }
  }

  function registerWaiter(requestId, timeoutSec, signal) {
    const existing = requests.get(requestId)
    if (existing && (existing.status === 'completed' || existing.status === 'failed' || existing.status === 'canceled')) {
      return {
        promise: Promise.resolve({ settled: true, record: existing }),
        cancel: () => {},
      }
    }
    let finishFn = null
    const promise = new Promise((resolve) => {
      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
      const finish = (outcome) => {
        if (replyWaiters.get(requestId) === waiter) replyWaiters.delete(requestId)
        clearTimeout(timer)
        cleanup()
        resolve(outcome)
      }
      finishFn = finish
      const onAbort = () => finish({ settled: false, aborted: true })
      const timer = setTimeout(() => finish({ settled: false, timedOut: true }), timeoutSec * 1000)
      timer.unref?.()
      const waiter = { resolve: finish, timer, cleanup }
      replyWaiters.set(requestId, waiter)
      if (signal) {
        if (signal.aborted) finish({ settled: false, aborted: true })
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    return {
      promise,
      cancel: () => finishFn?.({ settled: false, aborted: true }),
    }
  }

  const tools = [
    defineTool({
      name: 'grok_bot_list',
      description: 'List configured Grok Bot webhook targets and bidirectional callback status. Use this to see which Grok Bots you can message.',
      parameters: {},
      output,
      async execute(_args, exec) {
        await rt.load()
        const { bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected. Ask the user to configure it in Settings → Connectors → Grok Bot.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        const list = targetsOf()
        const cb = callbackConfigOf()
        const { callbackUrl, live } = resolvedCallbackEndpoints()
        const cbState = !cb.enabled
          ? 'disabled'
          : live.running
            ? `listening (${callbackUrl})`
            : (live.error ? `error (${live.error})` : 'starting')
        const lines = [
          `Grok Bot targets (${list.length}):`,
          ...list.map(t => `- ${t.name} (id: ${t.id})${t.description ? ` — ${t.description}` : ''}`),
          '',
          `Bidirectional callback: ${cbState}`,
        ]
        return lines.join('\n')
      },
    }),

    defineTool({
      name: 'grok_bot_send',
      description: 'Send a message or task to a configured Grok Bot webhook routine. Supports bidirectional callbacks: pass wait=true to block until the Grok Bot calls back, or leave wait=false to receive the reply asynchronously in your chat.',
      parameters: {
        target: { type: 'string', description: 'Grok Bot target ID or name from grok_bot_list (optional when only one target is configured)' },
        message: { type: 'string', required: true, description: 'Instruction or message to send to the Grok Bot' },
        context: { type: 'string', description: 'Optional extra context or structured JSON string for the Grok Bot' },
        wait: { type: 'boolean', description: 'When true, wait for the Grok Bot callback reply before returning (default: false)' },
        timeout_seconds: { type: 'number', description: 'Wait timeout in seconds when wait=true (1-300, default: 60)' },
      },
      output,
      async execute(args, exec) {
        await rt.load()
        await loadRequestsOnce()
        const { agentId, bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected. Ask the user to configure it in Settings → Connectors → Grok Bot.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        if (!isHostWritable()) return `Cannot send Grok Bot request now. ${rt.readOnly()}`

        const message = clampString(args.message, MAX_MESSAGE_CHARS)
        if (message === '') return 'Provide a non-empty message for the Grok Bot.'

        pruneRequests()
        if (pendingRequestCount() >= MAX_PENDING_REQUESTS) {
          return `Too many pending Grok Bot requests (${MAX_PENDING_REQUESTS}). Wait for callbacks or cancel stale requests with grok_bot_cancel.`
        }

        const target = resolveTarget(args.target)
        await host.secrets?.load?.()
        const secret = readTargetSecret(target.id)
        if (!secret) {
          return `Signing secret is missing for Grok Bot "${target.name}". Ask the user to re-save it in Settings → Connectors → Grok Bot.`
        }

        const cb = callbackConfigOf()
        if (cb.enabled && isHostWritable() && !callbackServer.status().running) {
          await reconcileCallbackServer()
        }

        const requestId = randomUUID()
        const replyToken = cb.enabled ? generateReplyToken() : ''
        const { callbackUrl } = resolvedCallbackEndpoints(requestId)
        const roomId = rt.groupOwners?.get?.(agentId)

        let parsedContext = undefined
        if (typeof args.context === 'string' && args.context.trim() !== '') {
          const trimmed = args.context.trim()
          try { parsedContext = JSON.parse(trimmed) } catch { parsedContext = trimmed }
        } else if (args.context !== undefined && args.context !== null) {
          parsedContext = args.context
        }

        const shouldWait = args.wait === true && cb.enabled
        const rawTimeout = Number(args.timeout_seconds)
        const waitSec = Number.isFinite(rawTimeout) && rawTimeout > 0
          ? Math.min(Math.max(Math.round(rawTimeout), 1), MAX_WAIT_TIMEOUT_SEC)
          : DEFAULT_WAIT_TIMEOUT_SEC

        const sendLease = rt.teamWriteLease?.()
        const sendLifecycle = lifecycleEpoch
        const record = {
          id: requestId,
          targetId: target.id,
          targetName: target.name,
          botId: bot.id,
          sessionId: typeof agentId === 'string' && agentId !== '' ? agentId : bot.sessionId,
          ...(typeof roomId === 'string' && roomId !== '' ? { roomId } : {}),
          messagePreview: message.slice(0, 140),
          status: 'pending',
          createdAt: Date.now(),
          updatedAt: Date.now(),
          progress: [],
          ...(replyToken ? { replyTokenHash: hashReplyToken(replyToken) } : {}),
        }
        requests.set(requestId, record)

        // Persist the pending request & replyTokenHash BEFORE issuing the outbound
        // POST so an immediate restart can still authenticate and route callbacks.
        try {
          await persistRequestsNow({ throwOnError: true, lease: sendLease })
        } catch (persistError) {
          requests.delete(requestId)
          throw new Error(host.reason(persistError))
        }

        const combined = exec?.signal
          ? AbortSignal.any([disposeController.signal, exec.signal])
          : disposeController.signal

        // Register the synchronous waiter BEFORE sending so an ultra-fast callback
        // that arrives before the HTTP POST response returns never double-delivers.
        const waiterHandle = shouldWait ? registerWaiter(requestId, waitSec, combined) : null

        const payload = {
          event: 'dsbot.message',
          request_id: requestId,
          target: target.id,
          sender: {
            bot_id: bot.id,
            bot_name: bot.name ?? bot.id,
            session_id: record.sessionId ?? bot.id,
          },
          message,
          ...(parsedContext !== undefined ? { context: parsedContext } : {}),
          ...(cb.enabled ? {
            callback: {
              url: callbackUrl,
              method: 'POST',
              auth_scheme: cb.requireSignature ? 'standard-webhooks' : 'reply-token-or-standard-webhooks',
              ...(cb.requireSignature ? {} : { reply_token: replyToken }),
            },
          } : {}),
        }

        let slotAcquired = false
        try {
          await acquireSendSlot(combined)
          slotAcquired = true
          if (disposed || sendLifecycle !== lifecycleEpoch || !isHostWritable()) {
            throw Object.assign(new Error('Host lost write lease before sending Grok Bot webhook.'), { code: 'ELOCKLOST' })
          }
          if (typeof rt.assertTeamWriteLease === 'function') {
            rt.assertTeamWriteLease(sendLease)
          }
          await trackRun(sendWebhookFn({
            webhookUrl: target.webhookUrl,
            secret,
            payload,
            fetchImpl,
            timeoutMs: sendTimeoutMs,
            signal: combined,
          }))
        } catch (error) {
          waiterHandle?.cancel()
          // If the remote already delivered a terminal callback before the
          // outbound POST timed out or dropped, return that settled reply
          // instead of discarding it.
          if (record.status === 'completed' || record.status === 'failed') {
            return formatStatusEntry(record)
          }
          if (record.status === 'pending') {
            record.status = 'failed'
            record.completedAt = Date.now()
            record.updatedAt = record.completedAt
            record.error = host.reason(error)
            delete record.replyTokenHash
          }
          void persistRequestsNow()
          rt.notifyLive?.()
          throw new Error(host.reason(error))
        } finally {
          if (slotAcquired) releaseSendSlot()
        }

        rt.notifyLive?.()

        const liveCb = callbackServer.status()
        if (!shouldWait) {
          if (!cb.enabled) {
            return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}). Bidirectional callback receiver is turned off.`
          }
          if (!liveCb.running && liveCb.error) {
            return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}), but the local callback receiver is not listening (${liveCb.error}). Fix the callback port in Settings → Connectors → Grok Bot to receive replies.`
          }
          return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}). When Grok Bot posts its callback reply, it will be delivered automatically to this chat. You can also inspect it with grok_bot_status.`
        }

        const outcome = await waiterHandle.promise
        if (outcome.settled && outcome.record) {
          return formatStatusEntry(outcome.record)
        }
        if (outcome.aborted) {
          return `Stopped waiting for Grok Bot "${target.name}" (request_id: ${requestId}). The request is still pending and any later callback will be delivered asynchronously.`
        }
        return `Timed out after ${waitSec}s waiting for Grok Bot "${target.name}" (request_id: ${requestId}). The request is still pending; its callback reply will be delivered to this chat when it arrives, or you can check grok_bot_status.`
      },
    }),

    defineTool({
      name: 'grok_bot_status',
      description: 'Check the status, progress updates, or callback reply of your Grok Bot request, or list your recent Grok Bot requests.',
      parameters: {
        request_id: { type: 'string', description: 'Optional request_id returned by grok_bot_send; omit to list your recent requests' },
      },
      output,
      async execute(args, exec) {
        await rt.load()
        await loadRequestsOnce()
        const { bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        pruneRequests()

        const reqId = String(args.request_id ?? '').trim()
        if (reqId !== '') {
          const rec = requests.get(reqId)
          if (!rec || rec.botId !== bot.id) return `No Grok Bot request found with id "${reqId}".`
          return formatStatusEntry(rec)
        }
        const recent = [...requests.values()].filter(r => r.botId === bot.id).slice(-10).reverse()
        if (recent.length === 0) return 'No Grok Bot requests have been sent yet.'
        return [
          `Recent Grok Bot requests (${recent.length}):`,
          ...recent.map(r => `- ${r.id} · ${r.targetName} · ${r.status}${r.reply ? ` — ${r.reply.replace(/\s+/g, ' ').slice(0, 120)}` : r.error ? ` — ${r.error}` : ''}`),
        ].join('\n')
      },
    }),

    defineTool({
      name: 'grok_bot_cancel',
      description: 'Cancel one of your pending Grok Bot callback requests so any late callback will be ignored.',
      parameters: {
        request_id: { type: 'string', required: true, description: 'request_id to cancel' },
      },
      output,
      async execute(args, exec) {
        await rt.load()
        await loadRequestsOnce()
        const { bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'

        const reqId = String(args.request_id ?? '').trim()
        const rec = requests.get(reqId)
        if (!rec || rec.botId !== bot.id) return `No Grok Bot request found with id "${reqId}".`
        if (rec.status !== 'pending') return `Request ${reqId} is already ${rec.status}.`
        rec.status = 'canceled'
        rec.completedAt = Date.now()
        rec.updatedAt = rec.completedAt
        delete rec.replyTokenHash

        const waiter = replyWaiters.get(reqId)
        if (waiter) {
          replyWaiters.delete(reqId)
          clearTimeout(waiter.timer)
          waiter.cleanup?.()
          waiter.resolve({ settled: true, record: rec })
        }
        void persistRequestsNow()
        rt.notifyLive?.()
        return `Canceled Grok Bot request ${reqId}.`
      },
    }),
  ]

  const toolByName = new Map(tools.map(tool => [tool.name, tool]))

  function syncTools() {
    const desired = new Set(activeToolNames())
    for (const name of [...mountedTools]) {
      if (!desired.has(name)) {
        mountedTools.delete(name)
        rt.removeTeamTool?.(name)
      }
    }
    for (const name of desired) {
      if (!mountedTools.has(name)) {
        mountedTools.add(name)
        rt.addTeamTool?.(toolByName.get(name))
      }
    }
  }

  function rowFor(entry) {
    const { state: s, error } = currentState()
    const targets = targetsOf()
    const cb = callbackConfigOf()
    const { callbackUrl, healthUrl, effectivePort, live } = resolvedCallbackEndpoints()
    const pendingCount = pendingRequestCount()
    const recentRequests = [...requests.values()].slice(-5).reverse().map(r => ({
      id: r.id,
      targetId: r.targetId,
      targetName: r.targetName,
      status: r.status,
      createdAt: r.createdAt,
      ...(r.completedAt ? { completedAt: r.completedAt } : {}),
      ...(r.reply ? { replyPreview: r.reply.replace(/\s+/g, ' ').slice(0, 120) } : {}),
      ...(r.error ? { error: r.error.slice(0, 160) } : {}),
    }))
    const account = s === 'off'
      ? null
      : targets.length === 1
        ? targets[0].name
        : `${targets.length} Grok Bots`

    return {
      id: entry.id,
      name: entry.name,
      category: entry.category,
      about: entry.about,
      auth: entry.auth,
      bridged: true,
      state: s,
      ...(error !== undefined ? { error } : {}),
      account,
      offFor: saved()?.offFor ?? [],
      tools: isEnabled() ? activeToolNames().length : 0,
      grokBot: {
        targets: targets.map(t => ({
          id: t.id,
          name: t.name,
          description: t.description ?? '',
          host: maskWebhookHost(t.webhookUrl),
          hasSecret: Boolean(readTargetSecret(t.id)),
          addedAt: t.addedAt,
        })),
        callback: {
          enabled: cb.enabled,
          running: live.running,
          listenHost: cb.listenHost,
          listenPort: cb.listenPort,
          boundPort: live.running ? effectivePort : null,
          publicBaseUrl: cb.publicBaseUrl,
          callbackUrl,
          healthUrl,
          requireSignature: cb.requireSignature,
          hasSecret: Boolean(readCallbackSecret()),
          ...(live.error ? { error: live.error } : {}),
          pendingCount,
          receivedCount,
        },
        routinePrompt: buildGrokRoutinePrompt({ callbackUrl, requireSignature: cb.requireSignature }),
        recentRequests,
      },
    }
  }

  function validateCallbackPatch(raw) {
    const patch = {}
    if (!isPlainObject(raw)) return patch
    if (raw.enabled !== undefined) patch.enabled = raw.enabled === true
    if (raw.listenHost !== undefined) patch.listenHost = validateListenHost(raw.listenHost)
    if (raw.listenPort !== undefined) patch.listenPort = validateListenPort(raw.listenPort)
    if (raw.publicBaseUrl !== undefined) patch.publicBaseUrl = validatePublicBaseUrl(raw.publicBaseUrl)
    if (raw.requireSignature !== undefined) patch.requireSignature = raw.requireSignature === true
    return patch
  }

  async function connect(body = {}) {
    if (!isHostWritable()) throw new Error(rt.readOnly())
    const action = typeof body.action === 'string' ? body.action.trim() : 'add-target'

    if (action === 'reveal-callback-secret') {
      return serializeMutation(async () => {
        if (!isHostWritable()) throw new Error(rt.readOnly())
        const secret = await ensureCallbackSecret()
        return { callbackSecret: secret }
      })
    }

    if (action === 'rotate-callback-secret') {
      return serializeMutation(async () => {
        if (!isHostWritable()) throw new Error(rt.readOnly())
        const secret = generateWebhookSecret()
        await host.secrets.writeSecret(CALLBACK_SECRET_NAME, secret, 'Grok Bot connector callback signing secret')
        rt.notifyLive?.()
        return { callbackSecret: secret }
      })
    }

    if (action === 'test-target') {
      const targetId = String(body.targetId ?? '').trim()
      const target = resolveTarget(targetId)
      await host.secrets?.load?.()
      const secret = readTargetSecret(target.id)
      if (!secret) throw new Error(`Signing secret is missing for "${target.name}"`)
      const { callbackUrl } = resolvedCallbackEndpoints()
      const pingPayload = {
        event: 'dsbot.ping',
        request_id: `ping_${randomUUID()}`,
        target: target.id,
        message: 'Connectivity test from DS Bot',
        ...(callbackConfigOf().enabled ? { callback: { url: callbackUrl, method: 'POST' } } : {}),
      }
      const res = await trackRun(sendWebhookFn({
        webhookUrl: target.webhookUrl,
        secret,
        payload: pingPayload,
        fetchImpl,
        timeoutMs: sendTimeoutMs,
        signal: disposeController.signal,
      }))
      return { testResult: { ok: true, targetId: target.id, status: res.status, webhookId: res.webhookId } }
    }

    // Validate EVERY input before mutating secrets or state so a bad field never
    // leaves an orphaned secret behind, and serialize concurrent adds.
    const name = String(body.name ?? '').trim()
    if (name === '') throw new Error('Enter a name for this Grok Bot')
    const webhookUrl = validateWebhookUrl(body.webhookUrl)
    const rawSecret = String(body.secret ?? '').trim()
    if (rawSecret === '') throw new Error('Paste the webhook signing secret')
    const description = clampString(body.description ?? '', 200)
    const callbackPatch = body.callback !== undefined ? validateCallbackPatch(body.callback) : {}

    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      const existing = targetsOf()
      const taken = new Set(existing.map(item => item.id))
      const targetId = normalizeTargetId(name, taken, body.targetId)
      const secretKey = targetSecretName(targetId)

      await host.secrets.writeSecret(secretKey, rawSecret, `Grok Bot "${name}" webhook secret`)
      try {
        await ensureCallbackSecret()
        const nextTargets = [
          ...existing,
          {
            id: targetId,
            name: name.slice(0, 64),
            ...(description ? { description } : {}),
            webhookUrl,
            addedAt: Date.now(),
          },
        ]
        await savePatch({
          enabled: true,
          targets: nextTargets,
          callback: { ...callbackConfigOf(), ...callbackPatch },
          connectedAt: saved()?.connectedAt ?? Date.now(),
        })
      } catch (saveError) {
        await host.secrets?.deleteSecret?.(secretKey).catch(() => {})
        throw saveError
      }

      await reconcileCallbackServer()
      syncTools()
      rt.reapplyToolMasks?.()
      rt.notifyLive?.()
      if (!disposed && isReady()) {
        await host.settleRequests?.('grok-bot')
      }
      return { targetId }
    })
  }

  async function set(body = {}) {
    if (!isHostWritable()) throw new Error(rt.readOnly())
    const callbackPatch = isPlainObject(body.callback) ? validateCallbackPatch(body.callback) : null

    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      const patch = {}
      let callbackChanged = false
      let deletedTargetSecret = null

      if (Array.isArray(body.offFor)) {
        patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf?.(id) !== undefined))]
      }

      if (typeof body.removeTargetId === 'string' && body.removeTargetId.trim() !== '') {
        const targetId = body.removeTargetId.trim()
        const current = targetsOf()
        const next = current.filter(item => item.id !== targetId)
        if (next.length < current.length) {
          deletedTargetSecret = targetSecretName(targetId)
          patch.targets = next
          if (next.length === 0) {
            patch.enabled = false
            callbackChanged = true
          }
        }
      }

      if (callbackPatch !== null) {
        patch.callback = { ...callbackConfigOf(), ...callbackPatch }
        callbackChanged = true
      }

      if (Object.keys(patch).length > 0) {
        await savePatch(patch)
      }
      if (deletedTargetSecret !== null) {
        await host.secrets?.deleteSecret?.(deletedTargetSecret)
      }
      if (callbackChanged) {
        await reconcileCallbackServer()
      }
      syncTools()
      rt.reapplyToolMasks?.()
      rt.notifyLive?.()
    })
  }

  async function retry() {
    if (disposed) return
    await host.secrets?.load?.()
    await reconcileCallbackServer()
    syncTools()
    rt.notifyLive?.()
    if (!disposed && isReady() && isHostWritable()) {
      await host.settleRequests?.('grok-bot')
    }
  }

  async function disconnect() {
    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      lifecycleEpoch += 1
      clearAllDeliveryTimers()
      disposeController.abort(new Error('Grok Bot connector disconnected'))
      disposeController = new AbortController()

      for (const [id, waiter] of replyWaiters) {
        replyWaiters.delete(id)
        clearTimeout(waiter.timer)
        waiter.cleanup?.()
        waiter.resolve({ settled: false, aborted: true })
      }

      const currentTargets = targetsOf()
      const hadEntry = state.connectors !== undefined && Object.hasOwn(state.connectors, 'grok-bot')
      const prevEntry = hadEntry ? state.connectors['grok-bot'] : undefined
      if (hadEntry) {
        delete state.connectors['grok-bot']
        try {
          await rt.save()
        } catch (saveError) {
          state.connectors = { ...(state.connectors ?? {}), 'grok-bot': prevEntry }
          throw saveError
        }
      }

      await callbackServer.stop()
      if (activeRuns.size > 0) {
        await Promise.allSettled(activeRuns)
      }

      for (const target of currentTargets) {
        await host.secrets?.deleteSecret?.(targetSecretName(target.id))
      }
      await host.secrets?.deleteSecret?.(CALLBACK_SECRET_NAME)

      requests.clear()
      receivedCount = 0
      await persistQueue.catch(() => {})
      if (connectorDir) {
        await rm(connectorDir, { recursive: true, force: true }).catch(() => {})
      }

      syncTools()
      rt.reapplyToolMasks?.()
      rt.notifyLive?.()
    })
  }

  async function sync() {
    if (disposed) return
    if (!isEnabled()) {
      await callbackServer.stop()
      syncTools()
      return
    }
    // Do not call host.secrets.load() from sync(): secretsChanged() invokes
    // sync(), and reloading a transiently unreadable vault re-fires
    // secretsChanged() in an infinite notify -> sync -> load loop.
    await reconcileCallbackServer()
    syncTools()
    rt.notifyLive?.()
    if (!disposed && isReady() && isHostWritable()) {
      await host.settleRequests?.('grok-bot')
    }
  }

  async function dispose() {
    disposed = true
    lifecycleEpoch += 1
    clearAllDeliveryTimers()
    disposeController.abort(new Error('Grok Bot connector is closed'))
    for (const [id, waiter] of replyWaiters) {
      replyWaiters.delete(id)
      clearTimeout(waiter.timer)
      waiter.cleanup?.()
      waiter.resolve({ settled: false, aborted: true })
    }
    for (const name of [...mountedTools]) {
      mountedTools.delete(name)
      rt.removeTeamTool?.(name)
    }
    await callbackServer.dispose()
    await persistQueue.catch(() => {})
    if (activeRuns.size > 0) {
      await Promise.allSettled(activeRuns)
    }
  }

  return {
    rowFor,
    currentState,
    isEnabled,
    isReady,
    activeToolNames,
    connect,
    set,
    retry,
    disconnect,
    sync,
    dispose,
    _internals: {
      tools,
      requests,
      callbackServer,
      getLifecycleEpoch: () => lifecycleEpoch,
      resolvedCallbackEndpoints,
    },
  }
}
