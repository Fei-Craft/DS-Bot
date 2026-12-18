// Built-in Grok Bot connector orchestrator: wires target CRUD (add/edit/remove/
// test), real Grok Bot Bearer auth (with optional Standard Webhooks mode),
// inbound HTTP callback lifecycle, durable store, delivery manager, and tools.
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { createCallbackServer } from './callback-server.js'
import { createDeliveryManager } from './delivery.js'
import {
  CALLBACK_SECRET_NAME,
  DEFAULT_CALLBACK_HOST,
  DEFAULT_CALLBACK_PORT,
  DEFAULT_SEND_TIMEOUT_MS,
  buildCallbackUrl,
  buildGrokRoutinePrompt,
  buildHealthUrl,
  clampText,
  generateWebhookSecret,
  maskWebhookHost,
  normalizeAuthMode,
  normalizeTargetId,
  redactSensitiveText,
  resolveCallbackMode,
  resolveLocalCallbackBaseUrl,
  sanitizeRunUuid,
  sendGrokWebhook,
  targetSecretName,
  validateAuthMode,
  validateListenHost,
  validateListenPort,
  validatePublicBaseUrl,
  validateWebhookUrl,
} from './protocol.js'
import {
  MAX_PROGRESS_ENTRIES,
  createRequestStore,
  isActiveStatus,
} from './store.js'
import { GROK_BOT_TOOL_NAMES, createGrokBotTools } from './tools.js'

export { GROK_BOT_TOOL_NAMES }

const MAX_CONCURRENT_SENDS = 5
const MAX_REPLY_CHARS = 32_000
const MAX_PROGRESS_CHARS = 2_000
// Single source of truth for remote-allowed `connector-connect` actions on grok-bot.
// Secret-returning or computer-only actions (reveal/rotate callback secret, etc.) are refused.
const REMOTE_SAFE_CONNECT_ACTIONS = new Set(['', 'add-target', 'update-target', 'test-target'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function install(rt, host) {
  const { state } = rt
  const config = rt.config?.grokBotConnector ?? {}
  const sendWebhookFn = config.sendWebhook ?? sendGrokWebhook
  const fetchImpl = config.fetch
  const lookupImpl = config.lookup
  const resolveDns = config.resolveDns
  const createServerImpl = config.createServer
  const allowLoopback = config.allowLoopback === true
  const sendTimeoutMs = Number.isFinite(config.sendTimeoutMs) && config.sendTimeoutMs > 0
    ? config.sendTimeoutMs
    : DEFAULT_SEND_TIMEOUT_MS
  const defaultPortOverride = Number.isInteger(config.callbackPort) && config.callbackPort >= 0 && config.callbackPort <= 65535
    ? config.callbackPort
    : undefined
  const defaultHostOverride = typeof config.callbackHost === 'string' && config.callbackHost.trim() !== ''
    ? config.callbackHost.trim()
    : undefined
  const retryDelaysMs = Array.isArray(config.deliveryRetryDelaysMs) ? config.deliveryRetryDelaysMs : undefined

  const connectorDir = typeof rt.home === 'string' && rt.home !== ''
    ? join(rt.home, 'connectors', 'grok-bot')
    : undefined
  const requestsFile = connectorDir ? join(connectorDir, 'requests.json') : undefined

  let disposed = false
  let lifecycleEpoch = 0
  let disposeController = new AbortController()
  let activeSends = 0
  let callbackSecretProvisionFailed = false
  const sendWaiters = []
  const activeRuns = new Set()
  const mountedTools = new Set()
  // Map<requestId, Set<waiter>> so multiple concurrent/idempotent `wait=true`
  // callers on the same requestId all wake cleanly.
  const replyWaiters = new Map()
  // Ref-counted set of requestIds currently inside a live `wait=true` handover
  // (between waiter wakeup and returning the synchronous tool result) so
  // `flushPendingDeliveries()` never promotes `sync_pending` to async mid-handover.
  const activeSyncCallers = new Map()
  const beginSyncCaller = (requestId) => {
    activeSyncCallers.set(requestId, (activeSyncCallers.get(requestId) ?? 0) + 1)
  }
  const endSyncCaller = (requestId) => {
    const next = (activeSyncCallers.get(requestId) ?? 0) - 1
    if (next <= 0) {
      activeSyncCallers.delete(requestId)
      const rec = store.requests.get(requestId)
      if (rec && rec.deliveryState === 'sync_pending' && (rec.status === 'completed' || rec.status === 'failed')) {
        delivery.scheduleSyncConfirmation(requestId)
      }
    } else {
      activeSyncCallers.set(requestId, next)
    }
  }
  const hasActiveSyncCaller = (requestId) => (activeSyncCallers.get(requestId) ?? 0) > 0
  let mutateQueue = Promise.resolve()
  let reconcileQueue = Promise.resolve()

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
      // Default to false (honest one-way trigger mode) unless explicitly enabled.
      enabled: raw.enabled === true,
      listenHost,
      listenPort,
      publicBaseUrl: typeof raw.publicBaseUrl === 'string' ? raw.publicBaseUrl.trim() : '',
      requireSignature: raw.requireSignature === true,
    }
  }

  function isEnabled() {
    return saved()?.enabled === true && targetsOf().length > 0
  }

  function targetSecretVersion(target) {
    return Number.isInteger(target?.secretVersion) && target.secretVersion >= 1 ? target.secretVersion : 1
  }

  function readTargetSecret(targetOrId) {
    if (isPlainObject(targetOrId) && typeof targetOrId.id === 'string') {
      return host.secrets?.value?.(targetSecretName(targetOrId.id, targetSecretVersion(targetOrId)))
    }
    const targetId = String(targetOrId ?? '')
    const current = targetsOf().find(item => item.id === targetId)
    return host.secrets?.value?.(targetSecretName(targetId, targetSecretVersion(current)))
  }

  function readCallbackSecret() {
    return host.secrets?.value?.(CALLBACK_SECRET_NAME)
  }

  function getKnownSecrets() {
    const list = []
    const cbSecret = readCallbackSecret()
    if (typeof cbSecret === 'string' && cbSecret.trim() !== '') list.push(cbSecret)
    for (const target of targetsOf()) {
      const s = readTargetSecret(target)
      if (typeof s === 'string' && s.trim() !== '') list.push(s)
    }
    return list
  }

  const redact = (text) => redactSensitiveText(text, {
    secrets: getKnownSecrets(),
    hostRedact: host.secrets?.redact,
  })

  async function ensureCallbackSecret() {
    if (host.secrets?.isUnavailable?.() === true) return ''
    await host.secrets?.load?.()
    if (host.secrets?.isUnavailable?.() === true) return ''
    const existing = readCallbackSecret()
    if (typeof existing === 'string' && existing.trim() !== '') {
      callbackSecretProvisionFailed = false
      return existing
    }
    const fresh = generateWebhookSecret()
    try {
      await host.secrets.writeSecret(CALLBACK_SECRET_NAME, fresh, 'Grok Bot connector callback signing secret')
      callbackSecretProvisionFailed = false
      return fresh
    } catch (error) {
      callbackSecretProvisionFailed = true
      throw error
    }
  }

  async function savePatch(patch) {
    const patchLease = rt.teamWriteLease?.()
    if (typeof rt.assertTeamWriteLease === 'function') {
      rt.assertTeamWriteLease(patchLease)
    }
    const hadEntry = state.connectors !== undefined && Object.hasOwn(state.connectors, 'grok-bot')
    const prevEntry = hadEntry ? state.connectors['grok-bot'] : undefined
    const current = isPlainObject(prevEntry) ? prevEntry : {}
    state.connectors = {
      ...(state.connectors ?? {}),
      'grok-bot': { ...current, ...patch },
    }
    try {
      await rt.save({ required: true, lease: patchLease })
    } catch (error) {
      if (hadEntry) {
        state.connectors = { ...(state.connectors ?? {}), 'grok-bot': prevEntry }
      } else if (state.connectors !== undefined) {
        delete state.connectors['grok-bot']
      }
      throw error
    }
  }

  let delivery
  const store = createRequestStore({
    rt,
    host,
    connectorDir,
    requestsFile,
    isDisposed: () => disposed,
    getLifecycleEpoch: () => lifecycleEpoch,
    isHostWritable,
    getKnownSecrets,
    hasCallbackSecret: () => {
      const s = readCallbackSecret()
      return typeof s === 'string' && s.trim() !== ''
    },
    onReload: () => delivery?.clearAllTimers?.(),
  })

  delivery = createDeliveryManager({
    rt,
    host,
    store,
    replyWaiters,
    hasActiveSyncCaller,
    isDisposed: () => disposed,
    getLifecycleEpoch: () => lifecycleEpoch,
    isHostWritable,
    getKnownSecrets,
    ...(retryDelaysMs ? { retryDelaysMs } : {}),
  })

  function hasWaiters(requestId) {
    return (replyWaiters.get(requestId)?.size ?? 0) > 0
  }

  function wakeWaiters(requestId, outcome) {
    const set = replyWaiters.get(requestId)
    if (!set || set.size === 0) return 0
    replyWaiters.delete(requestId)
    let woken = 0
    for (const waiter of [...set]) {
      clearTimeout(waiter.timer)
      waiter.cleanup?.()
      waiter.resolve(outcome)
      woken += 1
    }
    return woken
  }

  function abortAllWaiters() {
    for (const id of [...replyWaiters.keys()]) {
      wakeWaiters(id, { settled: false, aborted: true })
    }
  }

  function abortWaitersForBots(botIds) {
    if (!botIds || botIds.size === 0) return
    for (const id of [...replyWaiters.keys()]) {
      const rec = store.requests.get(id)
      if (rec && botIds.has(rec.botId)) {
        wakeWaiters(id, { settled: false, revoked: true })
      }
    }
  }

  async function handleInboundCallback({
    requestId,
    status,
    reply,
    error,
    authenticatedVia,
    webhookId,
    webhookTimestampSec,
    receivedAt,
  }) {
    let triggerAsyncRecord = null
    const response = await store.serializeForRequest(requestId, async () => {
      if (disposed || !isHostWritable()) {
        return { httpStatus: 503, error: 'Host is read-only' }
      }
      try {
        await store.loadOnce()
      } catch {
        return { httpStatus: 503, error: 'Could not load callback state; retry later' }
      }
      if (disposed || !isHostWritable()) {
        return { httpStatus: 503, error: 'Host is read-only' }
      }
      const record = store.requests.get(requestId)
      if (!record) return { status: 'unknown', ignored: true }

      if (record.expectsCallback === false) {
        return {
          httpStatus: 409,
          error: 'Request was sent in one-way mode and does not accept callbacks',
        }
      }

      if (record.status === 'canceled' || record.status === 'timed_out') {
        return { status: record.status, ignored: true }
      }
      if (record.status === 'completed' || record.status === 'failed') {
        if (
          record.deliveryState === 'pending'
          || (record.deliveryState === 'sync_pending' && !hasWaiters(requestId) && !hasActiveSyncCaller(requestId))
        ) {
          // Keep `sync_pending` intact so `attemptAsyncDelivery` checks persisted
          // DSH `tool/result` evidence before waking the Bot.
          triggerAsyncRecord = record
        }
        return { status: record.status, duplicate: true }
      }
      if (!isActiveStatus(record.status)) {
        return { status: record.status, ignored: true }
      }

      const snapshot = store.snapshotRecord(record)
      const recordedWebhook = Boolean(webhookId)
      const persistOrRollback = async () => {
        if (recordedWebhook) store.recordWebhookId(webhookId, webhookTimestampSec)
        try {
          await store.persistNow({ throwOnError: true })
          return null
        } catch (persistErr) {
          store.restoreRecord(record, snapshot)
          store.decrementReceivedCount()
          if (recordedWebhook) store.deleteWebhookId(webhookId)
          return {
            httpStatus: 503,
            error: persistErr?.code === 'ELOCKLOST'
              ? 'Host is read-only'
              : 'Could not persist callback state; retry later',
          }
        }
      }

      if (status === 'progress') {
        const text = clampText(redact(reply || error || 'Working…'), MAX_PROGRESS_CHARS)
        const lastProgress = record.progress?.[record.progress.length - 1]
        if (lastProgress?.text === text) {
          return { status: 'progress', duplicate: true }
        }
        store.incrementReceivedCount()
        record.updatedAt = receivedAt
        record.authenticatedVia = authenticatedVia
        record.progress = [...(record.progress ?? []), { at: receivedAt, text }].slice(-MAX_PROGRESS_ENTRIES)
        const errResp = await persistOrRollback()
        if (errResp) return errResp
        rt.notifyLive?.()
        return { status: 'progress' }
      }

      store.incrementReceivedCount()
      record.updatedAt = receivedAt
      record.authenticatedVia = authenticatedVia

      const terminalStatus = status === 'failed' ? 'failed' : (status === 'canceled' ? 'canceled' : 'completed')
      record.status = terminalStatus
      delete record.dispatchPhase
      record.completedAt = receivedAt
      if (reply) record.reply = clampText(redact(reply), MAX_REPLY_CHARS)
      if (error) record.error = clampText(redact(error), MAX_PROGRESS_CHARS)
      else if (terminalStatus === 'completed') delete record.error
      delete record.replyTokenHash
      delete record.replyTokenExpiresAt

      if (hasWaiters(requestId)) {
        if (host.offFor?.('grok-bot')?.includes(record.botId)) {
          record.deliveryState = 'abandoned'
          record.deliveryError = 'Grok Bot connector was turned off for this Bot'
          const errResp = await persistOrRollback()
          if (errResp) return errResp
          wakeWaiters(requestId, { settled: false, revoked: true })
          rt.notifyLive?.()
          return { status: terminalStatus }
        }
        // Two-phase sync handover: persist as recoverable `sync_pending` BEFORE
        // waking waiters; the waiter marks final `sync` once it actually returns
        // the tool result. If the process crashes in between, startup recovery
        // converts `sync_pending` (with no live waiters) into idempotent async delivery.
        record.deliveryState = terminalStatus === 'canceled' ? 'sync' : 'sync_pending'
        const errResp = await persistOrRollback()
        if (errResp) return errResp
        const woken = wakeWaiters(requestId, { settled: true, record })
        if (woken === 0 && terminalStatus !== 'canceled') {
          // Waiters timed out/aborted while persistNow was in flight: hand off to
          // durable async delivery so the reply is never lost.
          record.deliveryState = 'pending'
          record.deliveryAttempts = 0
          await store.persistNow()
          triggerAsyncRecord = record
        }
        rt.notifyLive?.()
        return { status: terminalStatus }
      }

      if (terminalStatus !== 'canceled') {
        record.deliveryState = 'pending'
        record.deliveryAttempts = 0
        const errResp = await persistOrRollback()
        if (errResp) return errResp
        triggerAsyncRecord = record
      } else {
        const errResp = await persistOrRollback()
        if (errResp) return errResp
      }
      rt.notifyLive?.()
      return { status: terminalStatus }
    })

    // Fire async delivery AFTER durable persistence & lock release so HTTP 200
    // is never held open on slow `rt.deliver({ wake: true })` turns.
    if (triggerAsyncRecord) {
      void delivery.attemptAsyncDelivery(triggerAsyncRecord)
    }
    return response
  }

  const callbackServer = createCallbackServer({
    getCallbackSecret: () => readCallbackSecret(),
    isSignatureRequired: () => callbackConfigOf().requireSignature,
    isReadOnly: () => !isHostWritable(),
    lookupRequest: (requestId) => store.requests.get(requestId),
    hasPersistedWebhookId: (id, nowSec) => store.hasPersistedWebhookId(id, nowSec),
    onCallback: handleInboundCallback,
    hostRedact: host.secrets?.redact,
    createServerImpl,
    warn: (...args) => rt.warn?.(...args),
  })

  // Serialize callback server reconciliation and re-read latest config inside
  // each queued step so stale sync() calls never overwrite a newer port/host.
  function reconcileCallbackServer() {
    const next = reconcileQueue.catch(() => {}).then(async () => {
      if (disposed) return
      const myEpoch = lifecycleEpoch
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
      const writable = () => !disposed && myEpoch === lifecycleEpoch && isEnabled() && isHostWritable() && leaseValid()
      if (!writable()) {
        await callbackServer.stop()
        return
      }
      try {
        await store.loadOnce()
      } catch (loadErr) {
        rt.warn?.('ds-bot: grok-bot request store load failed; pausing callback server: %s', redact(host.reason(loadErr)))
        await callbackServer.stop()
        return
      }
      if (!writable()) {
        await callbackServer.stop()
        return
      }
      const latestCb = callbackConfigOf()
      if (!latestCb.enabled) {
        await callbackServer.stop()
        // Still flush any already-received replies even when listener is turned off.
        await delivery.flushPendingDeliveries()
        return
      }
      // Only auto-provision an HMAC secret when signature enforcement is on, the
      // vault is healthy, and we haven't already hit a write error (prevents
      // writeSecret -> changed() -> sync() -> writeSecret loop on ENOSPC).
      if (
        latestCb.requireSignature
        && !readCallbackSecret()
        && !callbackSecretProvisionFailed
        && host.secrets?.isUnavailable?.() !== true
      ) {
        await ensureCallbackSecret().catch(() => {})
      }
      if (!writable() || !callbackConfigOf().enabled) {
        await callbackServer.stop()
        return
      }
      const bindCfg = callbackConfigOf()
      await callbackServer.start({ host: bindCfg.listenHost, port: bindCfg.listenPort })
      if (!writable() || !callbackConfigOf().enabled) {
        await callbackServer.stop()
        return
      }
      await delivery.flushPendingDeliveries()
    })
    reconcileQueue = next.catch(() => {})
    return next
  }

  function resolvedCallbackEndpoints(requestId = '') {
    const cb = callbackConfigOf()
    const live = callbackServer.status()
    const effectivePort = live.running && Number.isInteger(live.port) ? live.port : cb.listenPort
    const effectiveHost = live.running && live.host ? live.host : cb.listenHost
    const localBaseUrl = resolveLocalCallbackBaseUrl({ listenHost: effectiveHost, listenPort: effectivePort })
    const localCallbackUrl = requestId
      ? `${localBaseUrl}/v1/grok-bot/callback/${encodeURIComponent(requestId)}`
      : `${localBaseUrl}/v1/grok-bot/callback`
    return {
      callbackUrl: buildCallbackUrl({
        publicBaseUrl: cb.publicBaseUrl,
        listenHost: effectiveHost,
        listenPort: effectivePort,
        requestId,
      }),
      localCallbackUrl,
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
        const msg = signal.reason instanceof Error ? signal.reason.message : 'Grok Bot request was canceled.'
        reject(Object.assign(new Error(msg), { code: 'grok-bot/aborted', dispatchState: 'not_dispatched' }))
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
        const msg = signal?.reason instanceof Error ? signal.reason.message : 'Grok Bot request was canceled.'
        reject(Object.assign(new Error(msg), { code: 'grok-bot/aborted', dispatchState: 'not_dispatched' }))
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

  function registerWaiter(requestId, timeoutSec, signal) {
    const existing = store.requests.get(requestId)
    if (existing && !isActiveStatus(existing.status)) {
      return {
        promise: Promise.resolve({ settled: true, record: existing }),
        cancel: () => {},
        didReceiveCallback: () => existing.deliveryState === 'sync_pending' || existing.deliveryState === 'sync',
      }
    }
    let finishFn = null
    let settledOutcome = null
    const promise = new Promise((resolve) => {
      const cleanup = () => {
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
      }
      let settled = false
      const finish = (outcome) => {
        if (settled) return
        settled = true
        settledOutcome = outcome
        const set = replyWaiters.get(requestId)
        if (set) {
          set.delete(waiter)
          if (set.size === 0) replyWaiters.delete(requestId)
        }
        clearTimeout(timer)
        cleanup()
        resolve(outcome)
      }
      finishFn = finish
      const onAbort = () => finish({ settled: false, aborted: true })
      const timer = setTimeout(() => finish({ settled: false, timedOut: true }), timeoutSec * 1000)
      timer.unref?.()
      const waiter = { resolve: finish, timer, cleanup }
      let set = replyWaiters.get(requestId)
      if (!set) {
        set = new Set()
        replyWaiters.set(requestId, set)
      }
      set.add(waiter)
      if (signal) {
        if (signal.aborted) finish({ settled: false, aborted: true })
        else signal.addEventListener('abort', onAbort, { once: true })
      }
    })
    return {
      promise,
      cancel: () => finishFn?.({ settled: false, aborted: true }),
      didReceiveCallback: () => settledOutcome?.settled === true && settledOutcome?.record !== undefined,
    }
  }

  const tools = createGrokBotTools({
    rt,
    host,
    store,
    delivery,
    callbackServer,
    allowLoopback,
    sendWebhookFn,
    fetchImpl,
    lookupImpl,
    resolveDns,
    sendTimeoutMs,
    isDisposed: () => disposed,
    getLifecycleEpoch: () => lifecycleEpoch,
    getDisposeSignal: () => disposeController.signal,
    isHostWritable,
    isEnabled,
    targetsOf,
    callbackConfigOf,
    readTargetSecret,
    readCallbackSecret,
    resolveTarget,
    resolvedCallbackEndpoints,
    reconcileCallbackServer,
    acquireSendSlot,
    releaseSendSlot,
    trackRun,
    registerWaiter,
    wakeWaiters,
    beginSyncCaller,
    endSyncCaller,
    getKnownSecrets,
  })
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

  function rowFor(entry, { remote = false } = {}) {
    const { state: s, error } = currentState()
    const targets = targetsOf()
    const cb = callbackConfigOf()
    const cbMode = resolveCallbackMode({ callbackConfig: cb, targets })
    const { callbackUrl, localCallbackUrl, healthUrl, effectivePort, live } = resolvedCallbackEndpoints()
    const activeCount = store.activeRequestCount()
    const recentRequests = [...store.requests.values()].slice(-5).reverse().map(r => {
      const safeRun = sanitizeRunUuid(r.runUuid, { redact })
      return {
        id: r.id,
        targetId: r.targetId,
        targetName: r.targetName,
        status: r.status,
        ...(safeRun ? { runUuid: safeRun } : {}),
        createdAt: r.createdAt,
        ...(r.completedAt ? { completedAt: r.completedAt } : {}),
        ...(r.reply ? { replyPreview: redact(r.reply).replace(/\s+/g, ' ').slice(0, 120) } : {}),
        ...(r.error ? { error: redact(r.error).slice(0, 160) } : {}),
      }
    })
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
          ...(remote ? {} : { webhookUrl: t.webhookUrl }),
          authMode: normalizeAuthMode(t.authMode),
          host: maskWebhookHost(t.webhookUrl),
          hasSecret: Boolean(readTargetSecret(t)),
          addedAt: t.addedAt,
        })),
        callback: {
          enabled: cb.enabled,
          mode: cbMode.mode,
          reachable: cbMode.reachable,
          running: live.running,
          listenHost: cb.listenHost,
          listenPort: cb.listenPort,
          boundPort: live.running ? effectivePort : null,
          publicBaseUrl: cb.publicBaseUrl,
          callbackUrl,
          localCallbackUrl,
          healthUrl,
          requireSignature: cb.requireSignature,
          hasSecret: Boolean(readCallbackSecret()),
          ...(live.error ? { error: live.error } : {}),
          pendingCount: activeCount,
          receivedCount: store.getReceivedCount(),
        },
        // Never offer a routine prompt embedding an unreachable 127.0.0.1 fallback URL.
        routinePrompt: cbMode.reachable
          ? buildGrokRoutinePrompt({ callbackUrl, requireSignature: cb.requireSignature })
          : '',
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
    if (raw.publicBaseUrl !== undefined) patch.publicBaseUrl = validatePublicBaseUrl(raw.publicBaseUrl, { allowLoopback })
    if (raw.requireSignature !== undefined) patch.requireSignature = raw.requireSignature === true
    return patch
  }

  async function revealCallbackSecret() {
    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      callbackSecretProvisionFailed = false
      const secret = await ensureCallbackSecret()
      if (!secret) throw new Error('Secrets store is locked or unavailable')
      return { callbackSecret: secret }
    })
  }

  async function rotateCallbackSecret() {
    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      const secret = generateWebhookSecret()
      await host.secrets.writeSecret(CALLBACK_SECRET_NAME, secret, 'Grok Bot connector callback signing secret')
      callbackSecretProvisionFailed = false
      rt.notifyLive?.()
      return { callbackSecret: secret }
    })
  }

  async function testTarget(body) {
    const targetId = String(body.targetId ?? '').trim()
    await host.secrets?.load?.()
    const target = resolveTarget(targetId)
    const secret = readTargetSecret(target)
    if (!secret) throw new Error(`Webhook credential is missing for "${target.name}"`)
    const testLease = rt.teamWriteLease?.()
    const testEpoch = lifecycleEpoch
    const cb = callbackConfigOf()
    const cbMode = resolveCallbackMode({ callbackConfig: cb, targetUrl: target.webhookUrl })
    const { callbackUrl } = resolvedCallbackEndpoints()
    const pingPayload = {
      context: 'Connectivity test from DS Bot',
      event: 'dsbot.ping',
      request_id: `ping_${randomUUID()}`,
      target: target.id,
      message: 'Connectivity test from DS Bot',
      ...(cbMode.reachable ? { callback: { url: callbackUrl, method: 'POST' } } : {}),
    }
    const assertTestStillAllowed = () => {
      if (disposed || testEpoch !== lifecycleEpoch || !isHostWritable()) {
        throw Object.assign(new Error('Host lost write lease before testing Grok Bot webhook.'), { code: 'ELOCKLOST', dispatchState: 'not_dispatched' })
      }
      if (typeof rt.assertTeamWriteLease === 'function') {
        try {
          rt.assertTeamWriteLease(testLease)
        } catch (leaseError) {
          throw Object.assign(leaseError, { dispatchState: 'not_dispatched' })
        }
      }
      const liveTarget = targetsOf().find(t => t.id === target.id)
      if (
        !liveTarget
        || liveTarget.webhookUrl !== target.webhookUrl
        || normalizeAuthMode(liveTarget.authMode) !== normalizeAuthMode(target.authMode)
        || targetSecretVersion(liveTarget) !== targetSecretVersion(target)
        || (liveTarget.generation ?? '') !== (target.generation ?? '')
      ) {
        throw Object.assign(
          new Error(`Grok Bot target "${target.name}" was removed or modified before test dispatch.`),
          { code: 'grok-bot/target-changed', dispatchState: 'not_dispatched' },
        )
      }
    }
    const res = await trackRun(sendWebhookFn({
      webhookUrl: target.webhookUrl,
      secret,
      authMode: normalizeAuthMode(target.authMode),
      payload: pingPayload,
      fetchImpl,
      lookupImpl,
      resolveDns,
      allowLoopback,
      hostRedact: host.secrets?.redact,
      timeoutMs: sendTimeoutMs,
      signal: disposeController.signal,
      beforePost: assertTestStillAllowed,
    }))
    const safeRun = sanitizeRunUuid(res.runUuid, { redact })
    return {
      testResult: {
        ok: true,
        targetId: target.id,
        status: res.status,
        ...(safeRun ? { runUuid: safeRun } : {}),
        ...(res.webhookId ? { webhookId: res.webhookId } : {}),
      },
    }
  }

  async function addTarget(body) {
    const name = String(body.name ?? '').trim()
    if (name === '') throw new Error('Enter a name for this Grok Bot')
    const webhookUrl = validateWebhookUrl(body.webhookUrl, { allowLoopback })
    const authMode = validateAuthMode(body.authMode)
    const rawSecret = String(body.secret ?? '').trim()
    if (rawSecret === '') {
      throw new Error(authMode === 'standard-webhooks' ? 'Paste the webhook signing secret' : 'Paste the webhook API key')
    }
    const description = clampText(body.description ?? '', 200)
    const callbackPatch = body.callback !== undefined ? validateCallbackPatch(body.callback) : {}
    if (callbackPatch.publicBaseUrl && callbackPatch.enabled === undefined) {
      callbackPatch.enabled = true
    }

    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      callbackSecretProvisionFailed = false
      const existing = targetsOf()
      const taken = new Set(existing.map(item => item.id))
      const targetId = normalizeTargetId(name, taken, body.targetId)
      const secretVersion = 1
      const secretKey = targetSecretName(targetId, secretVersion)
      const nextCb = { ...callbackConfigOf(), ...callbackPatch }

      await host.secrets.writeSecret(secretKey, rawSecret, `Grok Bot "${name}" webhook credential`)
      try {
        if (nextCb.enabled && nextCb.requireSignature) {
          await ensureCallbackSecret()
        }
        const nextTargets = [
          ...existing,
          {
            id: targetId,
            name: name.slice(0, 64),
            ...(description ? { description } : {}),
            webhookUrl,
            authMode,
            secretVersion,
            generation: randomUUID(),
            addedAt: Date.now(),
          },
        ]
        await savePatch({
          enabled: true,
          targets: nextTargets,
          callback: nextCb,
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

  async function updateTarget(body) {
    const targetId = String(body.targetId ?? '').trim()
    if (targetId === '') throw new Error('Target ID is required')
    const name = body.name !== undefined ? String(body.name).trim() : undefined
    if (name !== undefined && name === '') throw new Error('Enter a name for this Grok Bot')
    const webhookUrl = body.webhookUrl !== undefined ? validateWebhookUrl(body.webhookUrl, { allowLoopback }) : undefined
    const authMode = body.authMode !== undefined ? validateAuthMode(body.authMode) : undefined
    const description = body.description !== undefined ? clampText(body.description, 200) : undefined
    const rawSecret = typeof body.secret === 'string' ? body.secret.trim() : ''

    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      const existing = targetsOf()
      const idx = existing.findIndex(item => item.id === targetId)
      if (idx < 0) throw new Error(`No Grok Bot target found with id "${targetId}"`)

      const prev = existing[idx]
      const prevMode = normalizeAuthMode(prev.authMode)
      const nextMode = authMode !== undefined ? authMode : prevMode
      const urlChanged = webhookUrl !== undefined && webhookUrl !== prev.webhookUrl
      if (urlChanged && rawSecret === '') {
        throw new Error(
          nextMode === 'standard-webhooks'
            ? 'Paste the webhook signing secret again when changing the webhook URL'
            : 'Paste the webhook API key again when changing the webhook URL',
        )
      }
      if (nextMode !== prevMode && rawSecret === '') {
        throw new Error(
          nextMode === 'standard-webhooks'
            ? 'Paste a webhook signing secret when switching to Standard Webhooks'
            : 'Paste a webhook API key when switching to Bearer token',
        )
      }

      const prevVersion = targetSecretVersion(prev)
      const prevSecretKey = targetSecretName(targetId, prevVersion)
      const nextVersion = rawSecret !== '' ? prevVersion + 1 : prevVersion
      const nextSecretKey = rawSecret !== '' ? targetSecretName(targetId, nextVersion) : prevSecretKey

      const updated = {
        ...prev,
        ...(name !== undefined ? { name: name.slice(0, 64) } : {}),
        ...(webhookUrl !== undefined ? { webhookUrl } : {}),
        ...(authMode !== undefined ? { authMode } : {}),
        ...(description !== undefined ? (description ? { description } : { description: undefined }) : {}),
        secretVersion: nextVersion,
        updatedAt: Date.now(),
      }
      if (updated.description === undefined) delete updated.description

      // Write the new secret under a new versioned key FIRST (leaving the previous
      // version intact for any concurrent send still bound to the old URL), then
      // publish the updated URL + authMode + secretVersion atomically in savePatch.
      if (rawSecret !== '') {
        await host.secrets.writeSecret(nextSecretKey, rawSecret, `Grok Bot "${updated.name}" webhook credential`)
      }

      const nextTargets = existing.map((item, i) => (i === idx ? updated : item))
      try {
        await savePatch({ targets: nextTargets })
      } catch (saveError) {
        if (rawSecret !== '') {
          await host.secrets?.deleteSecret?.(nextSecretKey).catch(() => {})
        }
        throw saveError
      }

      if (rawSecret !== '' && prevSecretKey !== nextSecretKey) {
        await host.secrets?.deleteSecret?.(prevSecretKey).catch(() => {})
      }

      await reconcileCallbackServer()
      rt.notifyLive?.()
      return { targetId }
    })
  }

  async function connect(body = {}, { remote = false } = {}) {
    if (!isHostWritable()) throw new Error(rt.readOnly())
    const rawAction = typeof body.action === 'string' ? body.action.trim() : ''
    if (remote && !REMOTE_SAFE_CONNECT_ACTIONS.has(rawAction)) {
      throw Object.assign(new Error('Callback signing secret is only available on this computer'), { code: 'bot/refused' })
    }
    if (remote && body.callback !== undefined) {
      throw Object.assign(new Error('Callback receiver settings can only be changed on this computer'), { code: 'bot/refused' })
    }
    const action = rawAction || 'add-target'
    if (action === 'reveal-callback-secret') return revealCallbackSecret()
    if (action === 'rotate-callback-secret') return rotateCallbackSecret()
    if (action === 'test-target') return testTarget(body)
    if (action === 'update-target') return updateTarget(body)
    return addTarget(body)
  }

  async function set(body = {}, { remote = false } = {}) {
    if (!isHostWritable()) throw new Error(rt.readOnly())
    if (remote && body.callback !== undefined) {
      throw Object.assign(new Error('Callback receiver settings can only be changed on this computer'), { code: 'bot/refused' })
    }
    // Validate callback patch BEFORE running updateTarget so an invalid callback
    // payload never leaves a partial target edit saved on disk.
    const callbackPatch = isPlainObject(body.callback) ? validateCallbackPatch(body.callback) : null
    if (isPlainObject(body.updateTarget)) {
      await updateTarget(body.updateTarget)
    }

    return serializeMutation(async () => {
      if (!isHostWritable()) throw new Error(rt.readOnly())
      const patch = {}
      let callbackChanged = false
      let deletedTargetSecrets = []

      if (Array.isArray(body.offFor)) {
        patch.offFor = [...new Set(body.offFor.filter(id => rt.botOf?.(id) !== undefined))]
      }

      if (typeof body.removeTargetId === 'string' && body.removeTargetId.trim() !== '') {
        const targetId = body.removeTargetId.trim()
        const current = targetsOf()
        const removed = current.find(item => item.id === targetId)
        const next = current.filter(item => item.id !== targetId)
        if (next.length < current.length) {
          const ver = targetSecretVersion(removed)
          deletedTargetSecrets = []
          for (let v = 1; v <= ver; v += 1) {
            deletedTargetSecrets.push(targetSecretName(targetId, v))
          }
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
        if (callbackPatch.requireSignature === true) callbackSecretProvisionFailed = false
      }

      if (Object.keys(patch).length > 0) {
        await savePatch(patch)
      }
      if (typeof body.removeTargetId === 'string' && body.removeTargetId.trim() !== '') {
        tools.cancelQueuedForTarget?.(body.removeTargetId.trim())
      }
      if (Array.isArray(patch.offFor) && patch.offFor.length > 0) {
        abortWaitersForBots(new Set(patch.offFor))
      }
      for (const secretKey of deletedTargetSecrets) {
        await host.secrets?.deleteSecret?.(secretKey)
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
    callbackSecretProvisionFailed = false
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
      const disconnectLease = rt.teamWriteLease?.()
      if (typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(disconnectLease)
      }
      const currentTargets = targetsOf()
      const hadEntry = state.connectors !== undefined && Object.hasOwn(state.connectors, 'grok-bot')
      const prevEntry = hadEntry ? state.connectors['grok-bot'] : undefined
      if (hadEntry) {
        delete state.connectors['grok-bot']
        try {
          await rt.save({ required: true, lease: disconnectLease })
        } catch (saveError) {
          state.connectors = { ...(state.connectors ?? {}), 'grok-bot': prevEntry }
          throw saveError
        }
      }

      lifecycleEpoch += 1
      callbackSecretProvisionFailed = false
      delivery.clearAllTimers()
      disposeController.abort(new Error('Grok Bot connector disconnected'))
      disposeController = new AbortController()
      abortAllWaiters()

      await callbackServer.stop()
      if (activeRuns.size > 0) {
        await Promise.allSettled(activeRuns)
      }
      await store.clearAndRemoveDir({ lease: disconnectLease })

      if (!isHostWritable()) return
      if (typeof rt.assertTeamWriteLease === 'function') {
        try { rt.assertTeamWriteLease(disconnectLease) } catch { return }
      }
      for (const target of currentTargets) {
        const ver = targetSecretVersion(target)
        for (let v = 1; v <= ver; v += 1) {
          await host.secrets?.deleteSecret?.(targetSecretName(target.id, v))
        }
      }
      await host.secrets?.deleteSecret?.(CALLBACK_SECRET_NAME)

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
    delivery.clearAllTimers()
    disposeController.abort(new Error('Grok Bot connector is closed'))
    abortAllWaiters()
    for (const name of [...mountedTools]) {
      mountedTools.delete(name)
      rt.removeTeamTool?.(name)
    }
    await callbackServer.dispose()
    await store.drain()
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
      requests: store.requests,
      callbackServer,
      getLifecycleEpoch: () => lifecycleEpoch,
      resolvedCallbackEndpoints,
    },
  }
}
