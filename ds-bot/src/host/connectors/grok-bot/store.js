// Request persistence, idempotency index, persisted HMAC replay cache,
// per-request serialization, and write-lease fencing for the Grok Bot connector.
import { createHash, randomBytes } from 'node:crypto'
import { chmod, mkdir, readFile, rm, unlink } from 'node:fs/promises'
import { dirname } from 'node:path'
import { replaceFile, writeFileFlushed } from '../../files.js'
import {
  SIGNATURE_TOLERANCE_SEC,
  redactSensitiveText,
  sanitizeRunUuid,
} from './protocol.js'

export const MAX_TERMINAL_REQUESTS = 100
export const MAX_PENDING_REQUESTS = 500
export const MAX_PROGRESS_ENTRIES = 20
export const PENDING_TTL_MS = 24 * 60 * 60 * 1000
const MAX_PERSISTED_WEBHOOK_IDS = 1000

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

export function isActiveStatus(status) {
  return status === 'pending' || status === 'unknown'
}

function isQuotaTrackedRecord(rec, { now = Date.now(), hasCallbackSecret = false } = {}) {
  if (!isActiveStatus(rec?.status) || rec?.expectsCallback === false) return false
  if (rec.callbackAuthMode === 'reply-token') {
    return Boolean(rec.replyTokenHash)
      && (typeof rec.replyTokenExpiresAt !== 'number' || now <= rec.replyTokenExpiresAt)
  }
  if (rec.callbackAuthMode === 'hmac') {
    return hasCallbackSecret
  }
  if (hasCallbackSecret) return true
  if (rec.replyTokenHash && (typeof rec.replyTokenExpiresAt !== 'number' || now <= rec.replyTokenExpiresAt)) {
    return true
  }
  // Requests whose reply token expired with no HMAC secret can no longer authenticate
  // a callback, so release their callback-waiting quota while retaining 24h idempotency history.
  return rec.replyTokenExpired !== true
}

// Separate callback-waiting quota from history pruning:
// - `activeRequestCount()` only counts callback-waiting (`expectsCallback !== false`) active records.
// - `isPrunableRecord()` NEVER evicts in-flight (`queued`/`dispatching`) OR active (`pending`/`unknown`,
//   including one-way `unknown` whose 24h idempotency window must not be shortened by normal traffic)
//   OR undelivered (`pending`/`sync_pending`) records.
function isPrunableRecord(rec) {
  if (!rec) return true
  if (rec.dispatchPhase === 'queued' || rec.dispatchPhase === 'dispatching') return false
  if (isActiveStatus(rec.status)) return false
  if (rec.deliveryState === 'pending' || rec.deliveryState === 'sync_pending') return false
  return true
}

export function fingerprintRequest({ targetId, message, extraContext }) {
  const payload = JSON.stringify({
    targetId: String(targetId ?? ''),
    message: String(message ?? ''),
    extraContext: extraContext === undefined ? null : extraContext,
  })
  return createHash('sha256').update(payload, 'utf8').digest('hex')
}

export function createRequestStore({
  rt,
  host,
  connectorDir,
  requestsFile,
  isDisposed,
  getLifecycleEpoch,
  isHostWritable,
  getKnownSecrets,
  hasCallbackSecret,
  onReload,
}) {
  const requests = new Map()
  const persistedWebhookIds = new Map()
  let receivedCount = 0
  let loadedLeaseKey = null
  let loadingLeaseKey = null
  let loadPromise = null
  let persistQueue = Promise.resolve()
  let txQueue = Promise.resolve()

  function leaseKeyOf(lease) {
    if (!isHostWritable()) return 'readonly'
    if (!lease || typeof lease !== 'object') return 'writable:default'
    return `writable:${lease.access ?? ''}:${lease.epoch ?? 0}:${lease.serial ?? 0}`
  }

  function currentLeaseKey() {
    if (!isHostWritable()) return 'readonly'
    return leaseKeyOf(rt.teamWriteLease?.())
  }

  const redact = (text) => redactSensitiveText(text, {
    secrets: getKnownSecrets?.() ?? [],
    hostRedact: host.secrets?.redact,
  })

  function pruneWebhookIds(nowSec = Math.floor(Date.now() / 1000)) {
    const cutoff = nowSec - SIGNATURE_TOLERANCE_SEC * 2
    for (const [id, seenAt] of persistedWebhookIds) {
      if (seenAt < cutoff) persistedWebhookIds.delete(id)
      else break
    }
    while (persistedWebhookIds.size > MAX_PERSISTED_WEBHOOK_IDS) {
      const oldest = persistedWebhookIds.keys().next().value
      persistedWebhookIds.delete(oldest)
    }
  }

  function hasPersistedWebhookId(id, nowSec = Math.floor(Date.now() / 1000)) {
    pruneWebhookIds(nowSec)
    return persistedWebhookIds.has(id)
  }

  function recordWebhookId(id, nowSec = Math.floor(Date.now() / 1000)) {
    if (!id) return
    pruneWebhookIds(nowSec)
    persistedWebhookIds.set(id, nowSec)
    while (persistedWebhookIds.size > MAX_PERSISTED_WEBHOOK_IDS) {
      const oldest = persistedWebhookIds.keys().next().value
      persistedWebhookIds.delete(oldest)
    }
  }

  function deleteWebhookId(id) {
    if (id) persistedWebhookIds.delete(id)
  }

  // Only prune terminal history; never drop active (`pending`/`unknown`) requests
  // or callbacks whose async delivery is still actively retrying (`deliveryState === 'pending'`).
  function pruneRequests() {
    const now = Date.now()
    for (const record of requests.values()) {
      if (
        record.replyTokenHash
        && typeof record.replyTokenExpiresAt === 'number'
        && now > record.replyTokenExpiresAt
      ) {
        delete record.replyTokenHash
        delete record.replyTokenExpiresAt
        record.replyTokenExpired = true
      }
      if (isActiveStatus(record.status) && now - record.createdAt > PENDING_TTL_MS) {
        record.status = 'timed_out'
        delete record.dispatchPhase
        record.updatedAt = now
        delete record.replyTokenHash
        delete record.replyTokenExpiresAt
      }
    }
    const terminalIds = []
    for (const [id, rec] of requests) {
      if (isPrunableRecord(rec)) {
        terminalIds.push(id)
      }
    }
    while (terminalIds.length > MAX_TERMINAL_REQUESTS) {
      const oldest = terminalIds.shift()
      requests.delete(oldest)
    }
    pruneWebhookIds(Math.floor(now / 1000))
  }

  function activeRequestCount() {
    const now = Date.now()
    const hasSecret = typeof hasCallbackSecret === 'function' ? hasCallbackSecret() === true : false
    let count = 0
    for (const rec of requests.values()) {
      if (isQuotaTrackedRecord(rec, { now, hasCallbackSecret: hasSecret })) count += 1
    }
    return count
  }

  function findByIdempotencyKey(botId, idempotencyKey) {
    if (!idempotencyKey) return undefined
    for (const rec of requests.values()) {
      if (rec.botId === botId && rec.idempotencyKey === idempotencyKey) {
        return rec
      }
    }
    return undefined
  }

  // Bind the in-memory request cache to the active team write lease (epoch + serial).
  // When a previously read-only host takes over the lock (or re-acquires a newer lease),
  // `loadOnce()` reloads `requests.json` fresh from disk so another host's requests,
  // replyToken hashes, and seenWebhookIds are never overwritten by a stale snapshot.
  function loadOnce() {
    const key = currentLeaseKey()
    if (key !== 'readonly' && loadedLeaseKey === key && loadPromise) {
      return loadPromise
    }
    if (loadingLeaseKey === key && loadPromise) {
      return loadPromise
    }
    loadingLeaseKey = key
    const run = (async () => {
      if (!requestsFile) {
        if (currentLeaseKey() === key) loadedLeaseKey = key
        return
      }
      const nextRequests = new Map()
      const nextWebhookIds = new Map()
      let nextReceivedCount = 0
      try {
        const raw = JSON.parse(await readFile(requestsFile, 'utf8'))
        const list = Array.isArray(raw?.requests) ? raw.requests : []
        for (const item of list) {
          if (!isPlainObject(item) || typeof item.id !== 'string' || item.id === '') continue
          const status = String(item.status ?? 'pending')
          // Records persisted in `dispatchPhase: 'queued'` never reached outbound POST
          // before the previous process exited; drop them on load so safe idempotent
          // retries can dispatch cleanly instead of being suppressed.
          if (item.dispatchPhase === 'queued' && status === 'pending') continue
          const tokenExpired = isActiveStatus(status)
            && (item.replyTokenExpired === true
              || (typeof item.replyTokenExpiresAt === 'number' && Date.now() > item.replyTokenExpiresAt))
          const keepToken = isActiveStatus(status)
            && typeof item.replyTokenHash === 'string'
            && !tokenExpired
          const persistedCallIds = []
          if (Array.isArray(item.syncToolCallIds)) {
            for (const cid of item.syncToolCallIds) {
              if (typeof cid === 'string' && cid !== '' && !persistedCallIds.includes(cid)) {
                persistedCallIds.push(cid)
              }
            }
          }
          if (typeof item.syncToolCallId === 'string' && item.syncToolCallId !== '' && !persistedCallIds.includes(item.syncToolCallId)) {
            persistedCallIds.push(item.syncToolCallId)
          }
          nextRequests.set(item.id, {
            id: item.id,
            targetId: String(item.targetId ?? ''),
            targetName: String(item.targetName ?? ''),
            botId: String(item.botId ?? ''),
            sessionId: typeof item.sessionId === 'string' ? item.sessionId : undefined,
            roomId: typeof item.roomId === 'string' ? item.roomId : undefined,
            ...(typeof item.logicalAddress === 'string' && item.logicalAddress !== '' ? { logicalAddress: item.logicalAddress } : {}),
            ...(typeof item.idempotencyKey === 'string' && item.idempotencyKey !== '' ? { idempotencyKey: item.idempotencyKey } : {}),
            ...(typeof item.requestFingerprint === 'string' && item.requestFingerprint !== '' ? { requestFingerprint: item.requestFingerprint } : {}),
            ...(sanitizeRunUuid(item.runUuid, { redact }) ? { runUuid: sanitizeRunUuid(item.runUuid, { redact }) } : {}),
            ...(isActiveStatus(status) && typeof item.dispatchPhase === 'string' && item.dispatchPhase !== '' ? { dispatchPhase: item.dispatchPhase } : {}),
            ...(persistedCallIds.length > 0 ? { syncToolCallIds: persistedCallIds.slice(-16) } : {}),
            ...(typeof item.expectsCallback === 'boolean' ? { expectsCallback: item.expectsCallback } : {}),
            ...(typeof item.callbackAuthMode === 'string' && item.callbackAuthMode !== '' ? { callbackAuthMode: item.callbackAuthMode } : {}),
            ...(tokenExpired ? { replyTokenExpired: true } : {}),
            messagePreview: String(item.messagePreview ?? ''),
            status,
            createdAt: Number(item.createdAt) || Date.now(),
            updatedAt: Number(item.updatedAt) || Date.now(),
            ...(typeof item.completedAt === 'number' ? { completedAt: item.completedAt } : {}),
            ...(typeof item.reply === 'string' ? { reply: item.reply } : {}),
            ...(typeof item.error === 'string' ? { error: item.error } : {}),
            ...(Array.isArray(item.progress) ? { progress: item.progress.slice(-MAX_PROGRESS_ENTRIES) } : { progress: [] }),
            ...(keepToken ? { replyTokenHash: item.replyTokenHash } : {}),
            ...(keepToken && typeof item.replyTokenExpiresAt === 'number' ? { replyTokenExpiresAt: item.replyTokenExpiresAt } : {}),
            ...(typeof item.authenticatedVia === 'string' ? { authenticatedVia: item.authenticatedVia } : {}),
            ...(typeof item.deliveryState === 'string' ? { deliveryState: item.deliveryState } : {}),
            ...(typeof item.deliveryAttempts === 'number' ? { deliveryAttempts: item.deliveryAttempts } : {}),
            ...(typeof item.nextDeliveryAt === 'number' ? { nextDeliveryAt: item.nextDeliveryAt } : {}),
            ...(typeof item.deliveryError === 'string' ? { deliveryError: item.deliveryError } : {}),
          })
        }
        if (typeof raw?.receivedCount === 'number' && Number.isFinite(raw.receivedCount)) {
          nextReceivedCount = raw.receivedCount
        }
        if (Array.isArray(raw?.seenWebhookIds)) {
          for (const entry of raw.seenWebhookIds) {
            if (Array.isArray(entry) && typeof entry[0] === 'string' && typeof entry[1] === 'number') {
              nextWebhookIds.set(entry[0], entry[1])
            }
          }
        }
      } catch (err) {
        if (err?.code !== 'ENOENT') {
          // Never swallow non-ENOENT read/parse errors or mark the lease loaded:
          // callers must fail instead of overwriting an unreadable ledger with empty maps.
          loadPromise = null
          throw err
        }
      }
      if (currentLeaseKey() !== key) return
      const wasLoaded = loadedLeaseKey !== null
      requests.clear()
      for (const [id, rec] of nextRequests) requests.set(id, rec)
      persistedWebhookIds.clear()
      for (const [id, seenAt] of nextWebhookIds) persistedWebhookIds.set(id, seenAt)
      receivedCount = nextReceivedCount
      pruneRequests()
      loadedLeaseKey = key
      if (wasLoaded) onReload?.()
    })().finally(() => {
      if (loadingLeaseKey === key) loadingLeaseKey = null
    })
    loadPromise = run
    return run
  }

  function serializeRecordForDisk(rec) {
    const keepToken = isActiveStatus(rec.status)
      && typeof rec.replyTokenHash === 'string'
      && (typeof rec.replyTokenExpiresAt !== 'number' || Date.now() <= rec.replyTokenExpiresAt)
    return {
      id: rec.id,
      targetId: rec.targetId,
      targetName: rec.targetName,
      botId: rec.botId,
      ...(rec.sessionId ? { sessionId: rec.sessionId } : {}),
      ...(rec.roomId ? { roomId: rec.roomId } : {}),
      ...(rec.logicalAddress ? { logicalAddress: rec.logicalAddress } : {}),
      ...(rec.idempotencyKey ? { idempotencyKey: rec.idempotencyKey } : {}),
      ...(rec.requestFingerprint ? { requestFingerprint: rec.requestFingerprint } : {}),
      ...(sanitizeRunUuid(rec.runUuid, { redact }) ? { runUuid: sanitizeRunUuid(rec.runUuid, { redact }) } : {}),
      ...(isActiveStatus(rec.status) && rec.dispatchPhase ? { dispatchPhase: rec.dispatchPhase } : {}),
      ...(Array.isArray(rec.syncToolCallIds) && rec.syncToolCallIds.length > 0
        ? { syncToolCallIds: rec.syncToolCallIds.slice(-16) }
        : (rec.syncToolCallId ? { syncToolCallIds: [rec.syncToolCallId] } : {})),
      ...(typeof rec.expectsCallback === 'boolean' ? { expectsCallback: rec.expectsCallback } : {}),
      ...(rec.callbackAuthMode ? { callbackAuthMode: rec.callbackAuthMode } : {}),
      ...(rec.replyTokenExpired === true ? { replyTokenExpired: true } : {}),
      messagePreview: redact(rec.messagePreview),
      status: rec.status,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(typeof rec.completedAt === 'number' ? { completedAt: rec.completedAt } : {}),
      ...(typeof rec.reply === 'string' ? { reply: redact(rec.reply) } : {}),
      ...(typeof rec.error === 'string' ? { error: redact(rec.error) } : {}),
      progress: Array.isArray(rec.progress)
        ? rec.progress.slice(-MAX_PROGRESS_ENTRIES).map(p => ({ at: p.at, text: redact(p.text) }))
        : [],
      ...(keepToken ? { replyTokenHash: rec.replyTokenHash } : {}),
      ...(keepToken && typeof rec.replyTokenExpiresAt === 'number' ? { replyTokenExpiresAt: rec.replyTokenExpiresAt } : {}),
      ...(typeof rec.authenticatedVia === 'string' ? { authenticatedVia: rec.authenticatedVia } : {}),
      ...(typeof rec.deliveryState === 'string' ? { deliveryState: rec.deliveryState } : {}),
      ...(typeof rec.deliveryAttempts === 'number' ? { deliveryAttempts: rec.deliveryAttempts } : {}),
      ...(typeof rec.nextDeliveryAt === 'number' ? { nextDeliveryAt: rec.nextDeliveryAt } : {}),
      ...(typeof rec.deliveryError === 'string' ? { deliveryError: redact(rec.deliveryError) } : {}),
    }
  }

  function persistNow({ throwOnError = false, lease } = {}) {
    if (!requestsFile) return Promise.resolve()
    const myEpoch = getLifecycleEpoch()
    const capturedLease = lease !== undefined ? lease : rt.teamWriteLease?.()
    const expectedLeaseKey = leaseKeyOf(capturedLease)
    const assertWriteOk = () => {
      if (isDisposed() || myEpoch !== getLifecycleEpoch() || !isHostWritable()) {
        throw Object.assign(new Error('Host lost write lease for Grok Bot request store.'), { code: 'ELOCKLOST' })
      }
      if (typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(capturedLease)
      }
      if (loadedLeaseKey !== expectedLeaseKey) {
        throw Object.assign(new Error('Grok Bot request store snapshot is not loaded for the active write lease.'), { code: 'ELOCKLOST' })
      }
    }
    const run = persistQueue.catch(() => {}).then(async () => {
      try {
        assertWriteOk()
      } catch (err) {
        if (throwOnError) throw err
        return
      }
      pruneRequests()
      const snapshot = JSON.stringify({
        version: 2,
        receivedCount,
        seenWebhookIds: [...persistedWebhookIds.entries()],
        requests: [...requests.values()].map(serializeRecordForDisk),
      }, null, 2)
      await mkdir(dirname(requestsFile), { recursive: true })
      const temp = `${requestsFile}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`
      try {
        await writeFileFlushed(temp, `${snapshot}\n`, { mode: 0o600 })
        try { await chmod(temp, 0o600) } catch { /* windows */ }
        assertWriteOk()
        await replaceFile(temp, requestsFile, assertWriteOk)
      } catch (error) {
        await unlink(temp).catch(() => {})
        if (throwOnError) throw error
        rt.warn?.('ds-bot: grok-bot request store write failed: %s', redact(host.reason(error)))
      }
    })
    persistQueue = run.catch((error) => {
      if (!throwOnError) {
        rt.warn?.('ds-bot: grok-bot request store write failed: %s', redact(host.reason(error)))
      }
    })
    return throwOnError ? run : persistQueue
  }

  // Serialize every store mutation + snapshot + persist + rollback transaction
  // on a single queue so request A's whole-file snapshot can never commit
  // request B's uncommitted in-memory mutation before B's own write succeeds.
  function serializeForRequest(_requestId, task) {
    const current = txQueue.catch(() => {}).then(task)
    txQueue = current.catch(() => {})
    return current
  }

  function snapshotRecord(record) {
    return {
      ...record,
      progress: Array.isArray(record.progress) ? [...record.progress] : [],
      ...(Array.isArray(record.syncToolCallIds) ? { syncToolCallIds: [...record.syncToolCallIds] } : {}),
    }
  }

  function restoreRecord(record, snapshot) {
    for (const k of Object.keys(record)) delete record[k]
    Object.assign(record, snapshot)
  }

  async function drain() {
    await txQueue.catch(() => {})
    await persistQueue.catch(() => {})
  }

  async function clearAndRemoveDir({ lease } = {}) {
    await drain()
    requests.clear()
    persistedWebhookIds.clear()
    receivedCount = 0
    loadedLeaseKey = null
    loadingLeaseKey = null
    loadPromise = null
    if (!connectorDir || isDisposed() || !isHostWritable()) return
    if (lease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
      try {
        rt.assertTeamWriteLease(lease)
      } catch {
        return
      }
    }
    await rm(connectorDir, { recursive: true, force: true }).catch(() => {})
  }

  return {
    requests,
    loadOnce,
    pruneRequests,
    activeRequestCount,
    findByIdempotencyKey,
    hasPersistedWebhookId,
    recordWebhookId,
    deleteWebhookId,
    persistNow,
    serializeForRequest,
    snapshotRecord,
    restoreRecord,
    drain,
    clearAndRemoveDir,
    getReceivedCount: () => receivedCount,
    incrementReceivedCount: () => { receivedCount += 1 },
    decrementReceivedCount: () => { receivedCount = Math.max(0, receivedCount - 1) },
  }
}
