// Team tools for the built-in Grok Bot connector with strict argument
// validation, concurrency-safe caller idempotency keys, callback reachability
// checks, three-state dispatch tracking, and serialized cancellation.
import { randomUUID } from 'node:crypto'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { output } from '../../tools.js'
import { formatStatusEntry } from './delivery.js'
import {
  DEFAULT_WAIT_TIMEOUT_SEC,
  MAX_WAIT_TIMEOUT_SEC,
  REPLY_TOKEN_TTL_MS,
  buildOutboundContext,
  clampText,
  generateReplyToken,
  hashReplyToken,
  normalizeAuthMode,
  redactSensitiveText,
  resolveCallbackMode,
  sanitizeRunUuid,
} from './protocol.js'
import {
  MAX_PENDING_REQUESTS,
  fingerprintRequest,
  isActiveStatus,
} from './store.js'

export const GROK_BOT_TOOL_NAMES = [
  'grok_bot_list',
  'grok_bot_send',
  'grok_bot_status',
  'grok_bot_cancel',
]

const MAX_MESSAGE_CHARS = 24_000
const MAX_IDEMPOTENCY_KEY_CHARS = 128

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function validateOptionalString(value, field, maxLen = 4096) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') {
    throw new Error(`Parameter "${field}" must be a string.`)
  }
  const trimmed = value.trim()
  if (trimmed.length > maxLen) {
    throw new Error(`Parameter "${field}" exceeds maximum length (${maxLen} characters).`)
  }
  return trimmed
}

function validateIdempotencyKey(value) {
  const key = validateOptionalString(value, 'idempotency_key', MAX_IDEMPOTENCY_KEY_CHARS)
  if (key !== '' && /[\u0000-\u001f\u007f]/.test(key)) {
    throw new Error('Parameter "idempotency_key" cannot contain control characters.')
  }
  return key
}

function validateSendArgs(rawArgs) {
  const args = rawArgs === undefined || rawArgs === null ? {} : rawArgs
  if (!isPlainObject(args)) {
    throw new Error('Tool arguments must be an object.')
  }
  if (typeof args.message !== 'string') {
    throw new Error('Parameter "message" must be a non-empty string.')
  }
  const message = clampText(args.message, MAX_MESSAGE_CHARS)
  if (message === '') {
    throw new Error('Provide a non-empty message for the Grok Bot.')
  }
  const target = validateOptionalString(args.target, 'target', 128)
  const idempotencyKey = validateIdempotencyKey(args.idempotency_key)

  if (args.wait !== undefined && typeof args.wait !== 'boolean') {
    throw new Error('Parameter "wait" must be a boolean.')
  }
  const wait = args.wait === true

  let waitSec = DEFAULT_WAIT_TIMEOUT_SEC
  if (args.timeout_seconds !== undefined && args.timeout_seconds !== null) {
    if (typeof args.timeout_seconds !== 'number' || !Number.isFinite(args.timeout_seconds)) {
      throw new Error('Parameter "timeout_seconds" must be a finite number.')
    }
    if (args.timeout_seconds < 1 || args.timeout_seconds > MAX_WAIT_TIMEOUT_SEC) {
      throw new Error(`Parameter "timeout_seconds" must be between 1 and ${MAX_WAIT_TIMEOUT_SEC}.`)
    }
    waitSec = Math.round(args.timeout_seconds)
  }

  let extraContext
  if (args.context !== undefined && args.context !== null) {
    if (typeof args.context === 'string') {
      const trimmed = args.context.trim()
      if (trimmed !== '') {
        try { extraContext = JSON.parse(trimmed) } catch { extraContext = trimmed }
      }
    } else if (typeof args.context === 'object') {
      try {
        JSON.stringify(args.context)
      } catch {
        throw new Error('Parameter "context" must be JSON-serializable.')
      }
      extraContext = args.context
    } else {
      throw new Error('Parameter "context" must be a string or JSON object.')
    }
  }

  return { target, message, extraContext, idempotencyKey, wait, waitSec }
}

export function createGrokBotTools({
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
  isDisposed,
  getLifecycleEpoch,
  getDisposeSignal,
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
}) {
  // Synchronous in-flight reservation map keyed by `${botId}\0${idempotencyKey}`
  // so concurrent `Promise.all` calls with the same key never slip past awaits.
  const inFlightIdempotency = new Map()
  // Per-request abort controllers for sends still queued before outbound POST,
  // so `grok_bot_cancel` prevents queued requests from ever hitting the wire.
  const pendingDispatchControllers = new Map()

  const redact = (text) => redactSensitiveText(text, {
    secrets: getKnownSecrets?.() ?? [],
    hostRedact: host.secrets?.redact,
  })

  function callerBotOf(exec) {
    const agentId = exec?.agent?.id
    const self = rt.selfOf?.(agentId)
    const bot = rt.botOf?.(self)
    return { agentId, bot }
  }

  function formatStatus(rec, opts) {
    return formatStatusEntry(rec, {
      secrets: getKnownSecrets?.() ?? [],
      hostRedact: host.secrets?.redact,
      ...opts,
    })
  }

  // Keep `deliveryState === 'sync_pending'` until DSH actually persists the
  // `tool/result` event in the session (checked on recovery/sync under the
  // session lease). Appending every eligible waiter's callId into `syncToolCallIds`
  // ensures concurrent same-session waiters never overwrite each other's delivery proof.
  function appendSyncToolCallId(record, callId) {
    if (!callId) return false
    const list = Array.isArray(record.syncToolCallIds) ? record.syncToolCallIds : []
    if (list.includes(callId)) return false
    record.syncToolCallIds = [...list, callId].slice(-16)
    return true
  }

  async function recordSyncToolCall(record, exec) {
    const callId = typeof exec?.callId === 'string' && exec.callId !== ''
      ? exec.callId
      : (typeof exec?.toolCallId === 'string' && exec.toolCallId !== '' ? exec.toolCallId : '')
    if (callId === '') return
    await store.serializeForRequest(record.id, async () => {
      if (record.deliveryState !== 'sync_pending') return
      if (!appendSyncToolCallId(record, callId)) return
      try { await store.persistNow({ throwOnError: true }) } catch { /* best-effort metadata */ }
    })
  }

  async function waitForRecord(record, waitSec, signal, exec) {
    if (!isEnabled() || host.offFor('grok-bot').includes(record.botId)) {
      return 'Grok Bot is turned off for you. Callback content was not returned.'
    }
    if (!isActiveStatus(record.status)) {
      if (record.deliveryState === 'sync_pending') {
        await recordSyncToolCall(record, exec)
      }
      if (!isEnabled() || host.offFor('grok-bot').includes(record.botId)) {
        return 'Grok Bot is turned off for you. Callback content was not returned.'
      }
      return formatStatus(record, { syncHandover: record.deliveryState === 'sync_pending' || record.deliveryState === 'sync' })
    }
    beginSyncCaller?.(record.id)
    try {
      const waiterHandle = registerWaiter(record.id, waitSec, signal)
      const outcome = await waiterHandle.promise
      if (outcome.revoked || !isEnabled() || host.offFor('grok-bot').includes(record.botId)) {
        return 'Grok Bot is turned off for you. Callback content was not returned.'
      }
      if (outcome.settled && outcome.record) {
        if (outcome.record.deliveryState === 'sync_pending') {
          await recordSyncToolCall(outcome.record, exec)
        }
        if (!isEnabled() || host.offFor('grok-bot').includes(record.botId)) {
          return 'Grok Bot is turned off for you. Callback content was not returned.'
        }
        return formatStatus(outcome.record, { syncHandover: outcome.record.deliveryState === 'sync_pending' || outcome.record.deliveryState === 'sync' })
      }
      if (outcome.aborted) {
        return `Stopped waiting for Grok Bot "${record.targetName}" (request_id: ${record.id}). The request is still ${record.status} and any later callback will be delivered asynchronously.`
      }
      return `Timed out after ${waitSec}s waiting for Grok Bot "${record.targetName}" (request_id: ${record.id}). The request is still ${record.status}; its callback reply will be delivered to this chat when it arrives, or you can check grok_bot_status.`
    } finally {
      endSyncCaller?.(record.id)
    }
  }

  function callerLogicalKey(agentId, botId) {
    const logicalAddress = typeof rt.logicalAddressOf === 'function' ? rt.logicalAddressOf(agentId) : undefined
    if (typeof logicalAddress === 'string' && logicalAddress !== '') return logicalAddress
    const groupOwner = rt.groupOwners?.get?.(agentId)
    const roomId = typeof groupOwner === 'string' ? groupOwner : groupOwner?.roomId
    if (typeof roomId === 'string' && roomId !== '') return `room:${roomId}:${botId}`
    return `foreground:${botId}`
  }

  function recordLogicalKey(record) {
    if (typeof record?.logicalAddress === 'string' && record.logicalAddress !== '') return record.logicalAddress
    if (typeof record?.roomId === 'string' && record.roomId !== '') return `room:${record.roomId}:${record.botId}`
    return `foreground:${record?.botId ?? ''}`
  }

  async function formatDedupedResult({ existing, idempotencyKey, target, wait, waitSec, exec, callerLogicalAddress }) {
    const sameSession = callerLogicalAddress === recordLogicalKey(existing)
    if (!sameSession) {
      const safeRun = sanitizeRunUuid(existing.runUuid, { redact })
      return `Deduplicated by idempotency_key "${idempotencyKey}" (request_id: ${existing.id}, status: ${existing.status}${safeRun ? `, runUuid: ${safeRun}` : ''}). This request belongs to another conversation of this Bot; callback delivery stays bound to its originating session and no duplicate webhook was sent.`
    }
    const combined = exec?.signal
      ? AbortSignal.any([getDisposeSignal(), exec.signal])
      : getDisposeSignal()
    if (wait && isActiveStatus(existing.status)) {
      const cbMode = resolveCallbackMode({ callbackConfig: callbackConfigOf(), targetUrl: target.webhookUrl })
      if (cbMode.reachable && callbackServer.status().running) {
        return waitForRecord(existing, waitSec, combined, exec)
      }
    }
    if (!isActiveStatus(existing.status)) {
      if (!isEnabled() || host.offFor('grok-bot').includes(existing.botId)) {
        return 'Grok Bot is turned off for you. Callback content was not returned.'
      }
      return `Deduplicated by idempotency_key "${idempotencyKey}".\n${formatStatus(existing)}`
    }
    const safeRun = sanitizeRunUuid(existing.runUuid, { redact })
    return `Deduplicated by idempotency_key "${idempotencyKey}" (request_id: ${existing.id}, status: ${existing.status}${safeRun ? `, runUuid: ${safeRun}` : ''}). No duplicate webhook was sent.`
  }

  const tools = [
    defineTool({
      name: 'grok_bot_list',
      description: 'List configured Grok Bot webhook targets and bidirectional callback reachability. Use this to see which Grok Bots you can message.',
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
        const cbMode = resolveCallbackMode({ callbackConfig: cb, targets: list })
        let cbState
        if (cbMode.mode === 'off') {
          cbState = 'disabled (one-way trigger mode)'
        } else if (cbMode.mode === 'unreachable') {
          cbState = 'needs public https:// callback URL in Settings → Connectors → Grok Bot (one-way trigger only until configured; 127.0.0.1 is not reachable from cloud Grok Bot)'
        } else if (live.error) {
          cbState = `error (${live.error})`
        } else if (live.running) {
          cbState = cbMode.mode === 'local-dev'
            ? `listening locally (${callbackUrl}, local-dev mode)`
            : `ready (${callbackUrl})`
        } else {
          cbState = 'starting'
        }
        const lines = [
          `Grok Bot targets (${list.length}):`,
          ...list.map(t => `- ${t.name} (id: ${t.id}, auth: ${normalizeAuthMode(t.authMode)})${t.description ? ` — ${t.description}` : ''}`),
          '',
          `Bidirectional callback: ${cbState}`,
        ]
        return lines.join('\n')
      },
    }),

    defineTool({
      name: 'grok_bot_send',
      description: 'Send a message or task to a configured Grok Bot webhook routine. Supports idempotency_key to prevent duplicate triggers and optional wait=true when a reachable bidirectional callback URL is configured.',
      parameters: {
        target: { type: 'string', description: 'Grok Bot target ID or name from grok_bot_list (optional when only one target is configured)' },
        message: { type: 'string', required: true, description: 'Instruction or message to send to the Grok Bot' },
        context: { type: 'string', description: 'Optional extra context or structured JSON string for the Grok Bot' },
        idempotency_key: { type: 'string', description: 'Optional caller-chosen key to deduplicate retries safely (max 128 chars)' },
        wait: { type: 'boolean', description: 'When true, wait for the Grok Bot callback reply before returning (requires reachable bidirectional callback; default: false)' },
        timeout_seconds: { type: 'number', description: 'Wait timeout in seconds when wait=true (1-300, default: 60)' },
      },
      output,
      async execute(rawArgs, exec) {
        await rt.load()
        await store.loadOnce()
        const { agentId, bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected. Ask the user to configure it in Settings → Connectors → Grok Bot.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        if (!isHostWritable()) return `Cannot send Grok Bot request now. ${rt.readOnly()}`

        const { target: targetSelector, message, extraContext, idempotencyKey, wait, waitSec } = validateSendArgs(rawArgs)

        const initialTarget = resolveTarget(targetSelector)
        const fingerprint = fingerprintRequest({ targetId: initialTarget.id, message, extraContext })
        const callerLogicalAddress = callerLogicalKey(agentId, bot.id)
        const idemSlotKey = idempotencyKey !== '' ? `${bot.id}\0${idempotencyKey}` : ''

        // Synchronous in-flight check + reservation BEFORE any `await` so
        // concurrent `Promise.all` calls with the same idempotency_key coalesce
        // cleanly, while persisted-store lookups run inside the store transaction
        // queue below so uncommitted callback mutations are never observed.
        if (idemSlotKey !== '') {
          const inFlight = inFlightIdempotency.get(idemSlotKey)
          if (inFlight) {
            if (inFlight.fingerprint !== fingerprint) {
              throw new Error(`Idempotency key "${idempotencyKey}" is already in progress with different request parameters.`)
            }
            const leaderRecord = await inFlight.recordReady
            if (leaderRecord) {
              return formatDedupedResult({ existing: leaderRecord, idempotencyKey, target: initialTarget, wait, waitSec, exec, callerLogicalAddress })
            }
            // Leader failed before persisting a record; re-check committed store or fall through to error.
            const retryRec = await store.serializeForRequest(idemSlotKey, () => store.findByIdempotencyKey(bot.id, idempotencyKey))
            if (retryRec) {
              return formatDedupedResult({ existing: retryRec, idempotencyKey, target: initialTarget, wait, waitSec, exec, callerLogicalAddress })
            }
            throw new Error(`Concurrent request with idempotency_key "${idempotencyKey}" failed before dispatch.`)
          }
        }

        let resolveLeaderRecord = null
        if (idemSlotKey !== '') {
          const recordReady = new Promise((resolve) => { resolveLeaderRecord = resolve })
          inFlightIdempotency.set(idemSlotKey, { fingerprint, recordReady })
        }

        let leaderSettled = false
        const settleLeader = (rec) => {
          if (leaderSettled) return
          leaderSettled = true
          resolveLeaderRecord?.(rec)
          if (idemSlotKey !== '') inFlightIdempotency.delete(idemSlotKey)
        }

        try {
          const existingCommitted = await store.serializeForRequest(idemSlotKey || '*', () => {
            store.pruneRequests()
            return idemSlotKey !== '' ? store.findByIdempotencyKey(bot.id, idempotencyKey) : undefined
          })
          if (existingCommitted) {
            if (existingCommitted.requestFingerprint && existingCommitted.requestFingerprint !== fingerprint) {
              settleLeader(null)
              throw new Error(`Idempotency key "${idempotencyKey}" was already used with different request parameters.`)
            }
            settleLeader(existingCommitted)
            return formatDedupedResult({ existing: existingCommitted, idempotencyKey, target: initialTarget, wait, waitSec, exec, callerLogicalAddress })
          }

          await host.secrets?.load?.()
          // Re-resolve the target and read its version-pinned secret synchronously
          // in the same tick so a concurrent `updateTarget` can never pair a new
          // secret with an old webhook URL (or vice versa).
          const target = resolveTarget(initialTarget.id)
          const secret = readTargetSecret(target)
          if (!secret) {
            settleLeader(null)
            return `Webhook credential is missing for Grok Bot "${target.name}". Ask the user to re-save it in Settings → Connectors → Grok Bot.`
          }

          const cb = callbackConfigOf()
          const cbMode = resolveCallbackMode({ callbackConfig: cb, targetUrl: target.webhookUrl })
          const canCallback = cbMode.reachable === true

          if (wait && !canCallback) {
            settleLeader(null)
            if (cbMode.mode === 'off') {
              return 'Cannot wait for a callback reply because Bidirectional callback is turned off. Enable it and set a public https:// callback URL in Settings → Connectors → Grok Bot, or resend with wait=false.'
            }
            return 'Cannot wait for a callback reply from a cloud Grok Bot because no public https:// callback URL is configured (127.0.0.1 is unreachable from cloud Grok Bot). Set Public callback URL in Settings → Connectors → Grok Bot, or resend with wait=false.'
          }

          if (canCallback && isHostWritable() && !callbackServer.status().running) {
            await reconcileCallbackServer()
          }
          const cbStatusAfterStart = callbackServer.status()
          if (wait && canCallback && !cbStatusAfterStart.running) {
            settleLeader(null)
            return `Cannot wait for a callback reply because the local callback receiver is not listening (${cbStatusAfterStart.error || 'stopped'}). Fix the callback port in Settings → Connectors → Grok Bot, or resend with wait=false.`
          }

          const requestId = randomUUID()
          const now = Date.now()
          const replyToken = canCallback ? generateReplyToken() : ''
          const replyTokenExpiresAt = canCallback ? now + REPLY_TOKEN_TTL_MS : undefined
          const hasCbSecret = typeof readCallbackSecret?.() === 'string' && readCallbackSecret().trim() !== ''
          const callbackAuthMode = canCallback
            ? (cb.requireSignature ? 'hmac' : (hasCbSecret ? 'hmac-or-token' : 'reply-token'))
            : undefined
          const { callbackUrl } = resolvedCallbackEndpoints(requestId)
          const groupOwner = rt.groupOwners?.get?.(agentId)
          const roomId = typeof groupOwner === 'string' ? groupOwner : groupOwner?.roomId
          const logicalAddress = typeof rt.logicalAddressOf === 'function' ? rt.logicalAddressOf(agentId) : undefined

          const shouldWait = wait && canCallback
          const sendLease = rt.teamWriteLease?.()
          const sendLifecycle = getLifecycleEpoch()
          const record = {
            id: requestId,
            targetId: target.id,
            targetName: target.name,
            botId: bot.id,
            sessionId: typeof agentId === 'string' && agentId !== '' ? agentId : bot.sessionId,
            ...(typeof roomId === 'string' && roomId !== '' ? { roomId } : {}),
            ...(typeof logicalAddress === 'string' && logicalAddress !== '' ? { logicalAddress } : {}),
            ...(idempotencyKey !== '' ? { idempotencyKey, requestFingerprint: fingerprint } : {}),
            messagePreview: message.slice(0, 140),
            status: 'pending',
            expectsCallback: canCallback,
            ...(callbackAuthMode ? { callbackAuthMode } : {}),
            dispatchPhase: 'queued',
            createdAt: now,
            updatedAt: now,
            progress: [],
            ...(replyToken ? { replyTokenHash: hashReplyToken(replyToken), replyTokenExpiresAt } : {}),
          }

          // Insert, enforce callback-waiting quota atomically (one-way sends do not
          // participate in callback quota), snapshot-persist, and rollback inside the
          // single store transaction queue so another concurrent send can never
          // accidentally persist an uncommitted placeholder or slip past the quota.
          let quotaExceeded = false
          try {
            await store.serializeForRequest(requestId, async () => {
              store.pruneRequests()
              if (canCallback && store.activeRequestCount() >= MAX_PENDING_REQUESTS) {
                quotaExceeded = true
                return
              }
              store.requests.set(requestId, record)
              try {
                await store.persistNow({ throwOnError: true, lease: sendLease })
              } catch (persistError) {
                store.requests.delete(requestId)
                throw persistError
              }
            })
          } catch (persistError) {
            settleLeader(null)
            throw new Error(redact(host.reason(persistError)))
          }
          if (quotaExceeded) {
            settleLeader(null)
            return `Too many active Grok Bot callback requests (${MAX_PENDING_REQUESTS}). Wait for callbacks, cancel stale requests with grok_bot_cancel, or disable bidirectional callbacks for one-way sends.`
          }

          // Now the record is durably indexed in `store.requests`; release any
          // concurrent idempotent callers so they attach to this exact record.
          settleLeader(record)

          const combined = exec?.signal
            ? AbortSignal.any([getDisposeSignal(), exec.signal])
            : getDisposeSignal()

          // Register the synchronous waiter BEFORE sending so an ultra-fast callback
          // that arrives before the HTTP POST response returns never double-delivers.
          if (shouldWait) beginSyncCaller?.(requestId)
          const waiterHandle = shouldWait ? registerWaiter(requestId, waitSec, combined) : null
          try {

          const callbackPayload = canCallback
            ? {
              url: callbackUrl,
              method: 'POST',
              auth_scheme: cb.requireSignature ? 'standard-webhooks' : 'reply-token-or-standard-webhooks',
              ...(cb.requireSignature ? {} : { reply_token: replyToken }),
              expires_at: new Date(replyTokenExpiresAt).toISOString(),
            }
            : undefined

          const payload = {
            context: buildOutboundContext({
              message,
              extraContext,
              requestId,
              callback: callbackPayload,
            }),
            event: 'dsbot.message',
            request_id: requestId,
            target: target.id,
            sender: {
              bot_id: bot.id,
              bot_name: bot.name ?? bot.id,
            },
            message,
            ...(extraContext !== undefined ? { extra_context: extraContext } : {}),
            ...(callbackPayload ? { callback: callbackPayload } : {}),
          }

          let slotAcquired = false
          let dispatchResult
          const dispatchAbort = new AbortController()
          pendingDispatchControllers.set(requestId, dispatchAbort)
          const sendSlotSignal = AbortSignal.any([combined, dispatchAbort.signal])
          const capturedCbMode = cbMode.mode
          const capturedCbUrl = callbackPayload?.url ?? ''
          const capturedCbRequireSig = cb.requireSignature === true
          const capturedCbRunning = cbStatusAfterStart.running === true

          const assertDispatchStillAllowed = () => {
            if (record.status !== 'pending' || dispatchAbort.signal.aborted) {
              throw Object.assign(
                new Error('Grok Bot request was canceled before dispatch.'),
                { code: 'grok-bot/canceled', dispatchState: 'canceled_before_dispatch' },
              )
            }
            if (isDisposed() || sendLifecycle !== getLifecycleEpoch() || !isHostWritable()) {
              throw Object.assign(
                new Error('Host lost write lease before sending Grok Bot webhook.'),
                { code: 'ELOCKLOST', dispatchState: 'not_dispatched' },
              )
            }
            if (typeof rt.assertTeamWriteLease === 'function') {
              try {
                rt.assertTeamWriteLease(sendLease)
              } catch (leaseError) {
                throw Object.assign(leaseError, { dispatchState: 'not_dispatched' })
              }
            }
            // Re-verify Bot permission, target snapshot (same URL, authMode, and
            // secretVersion), AND callback configuration/listener state both after
            // acquiring the send slot AND right after DNS resolution so stale
            // targets or disabled callback credentials are never sent on the wire.
            const liveTarget = isEnabled() && !host.offFor('grok-bot').includes(bot.id)
              ? targetsOf().find(t => t.id === target.id)
              : undefined
            if (
              !liveTarget
              || liveTarget.webhookUrl !== target.webhookUrl
              || normalizeAuthMode(liveTarget.authMode) !== normalizeAuthMode(target.authMode)
              || (liveTarget.secretVersion ?? 1) !== (target.secretVersion ?? 1)
              || (liveTarget.generation ?? '') !== (target.generation ?? '')
            ) {
              throw Object.assign(
                new Error(`Grok Bot target "${target.name}" was removed, disabled, or modified before dispatch.`),
                { code: 'grok-bot/target-changed', dispatchState: 'not_dispatched' },
              )
            }
            const liveCbCfg = callbackConfigOf()
            const liveCbMode = resolveCallbackMode({ callbackConfig: liveCbCfg, targetUrl: liveTarget.webhookUrl })
            if (canCallback) {
              const liveCbUrl = resolvedCallbackEndpoints(requestId).callbackUrl
              if (
                liveCbMode.reachable !== true
                || liveCbMode.mode !== capturedCbMode
                || liveCbCfg.requireSignature !== capturedCbRequireSig
                || liveCbUrl !== capturedCbUrl
                || ((shouldWait || capturedCbRunning) && !callbackServer.status().running)
              ) {
                throw Object.assign(
                  new Error('Grok Bot callback settings changed before dispatch; retry the request.'),
                  { code: 'grok-bot/callback-changed', dispatchState: 'not_dispatched' },
                )
              }
            } else if (liveCbMode.reachable === true) {
              throw Object.assign(
                new Error('Grok Bot callback settings changed before dispatch; retry the request.'),
                { code: 'grok-bot/callback-changed', dispatchState: 'not_dispatched' },
              )
            }
          }

          try {
            await acquireSendSlot(sendSlotSignal)
            slotAcquired = true
            // Atomically claim dispatch and persist `dispatchPhase: 'dispatching'`
            // inside the store transaction BEFORE outbound I/O so an immediate
            // crash after POST can still authenticate callbacks and deduplicate,
            // while crashes earlier in `queued` never suppress safe retries.
            await store.serializeForRequest(requestId, async () => {
              try {
                assertDispatchStillAllowed()
                record.dispatchPhase = 'dispatching'
                record.updatedAt = Date.now()
                try {
                  await store.persistNow({ throwOnError: true, lease: sendLease })
                } catch (persistErr) {
                  record.dispatchPhase = 'queued'
                  throw Object.assign(persistErr, { dispatchState: 'not_dispatched' })
                }
              } finally {
                pendingDispatchControllers.delete(requestId)
              }
            })
            dispatchResult = await trackRun(sendWebhookFn({
              webhookUrl: target.webhookUrl,
              secret,
              authMode: normalizeAuthMode(target.authMode),
              payload,
              fetchImpl,
              lookupImpl,
              resolveDns,
              allowLoopback,
              hostRedact: host.secrets?.redact,
              timeoutMs: sendTimeoutMs,
              signal: combined,
              beforePost: assertDispatchStillAllowed,
            }))
          } catch (error) {
            const safeErr = redact(host.reason(error))
            const dispatchState = error?.dispatchState ?? 'unknown'
            const postFailOutcome = await store.serializeForRequest(requestId, async () => {
              const receivedSyncCallback = waiterHandle?.didReceiveCallback?.() === true
              waiterHandle?.cancel()
              if (record.status === 'canceled') {
                wakeWaiters(requestId, { settled: true, record })
                rt.notifyLive?.()
                return { settled: true, text: `Canceled before dispatch.\n${formatStatus(record)}` }
              }
              if (record.status === 'completed' || record.status === 'failed') {
                if (!isEnabled() || host.offFor('grok-bot').includes(bot.id)) {
                  if (record.deliveryState === 'sync_pending') {
                    record.deliveryState = 'abandoned'
                    record.deliveryError = 'Grok Bot connector was turned off for this Bot'
                    await store.persistNow()
                  }
                  return { settled: true, text: 'Grok Bot is turned off for you. Callback content was not returned.' }
                }
                // Only return the callback body synchronously when THIS call's
                // waiter actually received the callback (not when wait=false or
                // when the waiter already timed out and handed off to async delivery).
                if (!receivedSyncCallback || (record.deliveryState !== 'sync_pending' && record.deliveryState !== 'sync')) {
                  return {
                    settled: true,
                    text: `Grok Bot request ${requestId} already settled (${record.status}); its callback reply is handled via async delivery (or inspect with grok_bot_status).`,
                  }
                }
                const callId = typeof exec?.callId === 'string' && exec.callId !== ''
                  ? exec.callId
                  : (typeof exec?.toolCallId === 'string' && exec.toolCallId !== '' ? exec.toolCallId : '')
                if (callId !== '' && record.deliveryState === 'sync_pending' && appendSyncToolCallId(record, callId)) {
                  try { await store.persistNow({ throwOnError: true }) } catch { /* best-effort metadata */ }
                }
                if (!isEnabled() || host.offFor('grok-bot').includes(bot.id)) {
                  return { settled: true, text: 'Grok Bot is turned off for you. Callback content was not returned.' }
                }
                return { settled: true, text: formatStatus(record, { syncHandover: true }) }
              }
              if (dispatchState === 'not_dispatched' || dispatchState === 'canceled_before_dispatch') {
                // Request never left the host (DNS/SSRF failure, pre-send abort, or
                // lock loss): remove the placeholder so the caller can safely retry
                // with the same idempotency_key.
                store.requests.delete(requestId)
                await store.persistNow()
                wakeWaiters(requestId, { settled: false, aborted: true })
                rt.notifyLive?.()
                return { rejected: true, error: safeErr }
              }
              if (dispatchState === 'rejected') {
                if (record.status === 'pending') {
                  record.status = 'failed'
                  delete record.dispatchPhase
                  record.completedAt = Date.now()
                  record.updatedAt = record.completedAt
                  record.error = safeErr
                  delete record.replyTokenHash
                  delete record.replyTokenExpiresAt
                }
                await store.persistNow()
                wakeWaiters(requestId, { settled: true, record })
                rt.notifyLive?.()
                return { rejected: true, error: safeErr }
              }
              // Uncertain after dispatch (5xx / 429 / timeout / network drop / in-flight abort):
              // keep status = 'unknown' and RETAIN replyTokenHash so a valid callback
              // can still converge this request to completed/failed without 401.
              if (record.status === 'pending') {
                record.status = 'unknown'
                delete record.dispatchPhase
                record.updatedAt = Date.now()
                record.error = safeErr
              }
              await store.persistNow()
              rt.notifyLive?.()
              const callbackNote = canCallback
                ? ' Any valid callback will still be accepted and delivered.'
                : ' This target is in one-way mode, so no callback will arrive.'
              return {
                uncertain: true,
                text: `Dispatch outcome unknown for Grok Bot "${target.name}" (request_id: ${requestId}): ${safeErr}. The remote routine may still be running; do not blindly resend without checking grok_bot_status${idempotencyKey ? ` (or reusing idempotency_key "${idempotencyKey}")` : ''}.${callbackNote}`,
              }
            })
            if (postFailOutcome.settled) return postFailOutcome.text
            if (postFailOutcome.uncertain) return postFailOutcome.text
            throw new Error(postFailOutcome.error)
          } finally {
            pendingDispatchControllers.delete(requestId)
            if (slotAcquired) releaseSendSlot()
          }

          const safeRunUuid = sanitizeRunUuid(dispatchResult?.runUuid, { redact })
          await store.serializeForRequest(requestId, async () => {
            delete record.dispatchPhase
            if (safeRunUuid) record.runUuid = safeRunUuid
            if (!canCallback && record.status === 'pending') {
              // One-way trigger succeeded: mark terminal `dispatched` so it does
              // not consume active callback-waiting quota while retaining runUuid
              // and idempotency_key for status queries and deduplication.
              record.status = 'dispatched'
              record.completedAt = Date.now()
              record.updatedAt = record.completedAt
              delete record.replyTokenHash
              delete record.replyTokenExpiresAt
            } else {
              record.updatedAt = Date.now()
            }
            await store.persistNow()
          })
          rt.notifyLive?.()

          const runSuffix = safeRunUuid ? `, runUuid: ${safeRunUuid}` : ''
          const liveCb = callbackServer.status()
          if (!shouldWait) {
            if (cbMode.mode === 'off') {
              return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}). One-way trigger mode (bidirectional callback is turned off).`
            }
            if (cbMode.mode === 'unreachable') {
              return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}) in one-way mode. Configure a public https:// callback URL in Settings → Connectors → Grok Bot to receive replies back from cloud Grok Bot.`
            }
            if (!liveCb.running && liveCb.error) {
              return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}), but the local callback receiver is not listening (${liveCb.error}). Fix the callback port in Settings → Connectors → Grok Bot to receive replies.`
            }
            return `Sent to Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}). When Grok Bot posts its callback reply, it will be delivered automatically to this chat. You can also inspect it with grok_bot_status.`
          }

          const outcome = await waiterHandle.promise
          if (outcome.revoked || !isEnabled() || host.offFor('grok-bot').includes(bot.id)) {
            return 'Grok Bot is turned off for you. Callback content was not returned.'
          }
          if (outcome.settled && outcome.record) {
            if (outcome.record.deliveryState === 'sync_pending') {
              await recordSyncToolCall(outcome.record, exec)
            }
            if (!isEnabled() || host.offFor('grok-bot').includes(bot.id)) {
              return 'Grok Bot is turned off for you. Callback content was not returned.'
            }
            return formatStatus(outcome.record, { syncHandover: outcome.record.deliveryState === 'sync_pending' || outcome.record.deliveryState === 'sync' })
          }
          if (outcome.aborted) {
            return `Stopped waiting for Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}). The request is still ${record.status} and any later callback will be delivered asynchronously.`
          }
          return `Timed out after ${waitSec}s waiting for Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}). The request is still ${record.status}; its callback reply will be delivered to this chat when it arrives, or you can check grok_bot_status.`
          } finally {
            if (shouldWait) endSyncCaller?.(requestId)
          }
        } finally {
          settleLeader(null)
        }
      },
    }),

    defineTool({
      name: 'grok_bot_status',
      description: 'Check the status, runUuid, progress updates, or callback reply of your Grok Bot request, or list your recent Grok Bot requests.',
      parameters: {
        request_id: { type: 'string', description: 'Optional request_id returned by grok_bot_send; omit to list your recent requests' },
      },
      output,
      async execute(rawArgs, exec) {
        await rt.load()
        await store.loadOnce()
        const { agentId, bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        const callerSession = callerLogicalKey(agentId, bot.id)
        const reqId = validateOptionalString(rawArgs?.request_id, 'request_id', 128)
        // Read inside the store transaction queue so `grok_bot_status` never
        // observes an uncommitted callback mutation whose persistNow later rolls back.
        return store.serializeForRequest(reqId || '*', () => {
          // Re-verify connector enabled state and Bot permission inside the
          // transaction so a queued status read cannot return callback content
          // after the user has revoked this Bot's access.
          if (!isEnabled()) return 'Grok Bot is not connected.'
          if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
          store.pruneRequests()
          if (reqId !== '') {
            const rec = store.requests.get(reqId)
            if (!rec || rec.botId !== bot.id || recordLogicalKey(rec) !== callerSession) {
              return `No Grok Bot request found with id "${reqId}".`
            }
            return formatStatus(rec)
          }
          const recent = [...store.requests.values()]
            .filter(r => r.botId === bot.id && recordLogicalKey(r) === callerSession)
            .slice(-10)
            .reverse()
          if (recent.length === 0) return 'No Grok Bot requests have been sent yet.'
          // List mode exposes only trusted metadata (never raw unisolated remote reply/error text);
          // call grok_bot_status(request_id) to inspect isolated external content.
          return [
            `Recent Grok Bot requests (${recent.length}) — call grok_bot_status(request_id) to read reply or error content:`,
            ...recent.map(r => {
              const safeRun = sanitizeRunUuid(r.runUuid, { redact })
              const flags = [
                safeRun ? `run: ${safeRun}` : '',
                r.reply ? 'has_reply' : '',
                r.error ? 'has_error' : '',
              ].filter(Boolean).join(', ')
              return `- ${r.id} · ${r.targetName} · ${r.status}${flags ? ` (${flags})` : ''}`
            }),
          ].join('\n')
        })
      },
    }),

    defineTool({
      name: 'grok_bot_cancel',
      description: 'Cancel one of your active (pending or unknown) Grok Bot callback requests so any late callback will be ignored.',
      parameters: {
        request_id: { type: 'string', required: true, description: 'request_id to cancel' },
      },
      output,
      async execute(rawArgs, exec) {
        await rt.load()
        await store.loadOnce()
        const { agentId, bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        if (!isHostWritable()) return `Cannot cancel Grok Bot request now. ${rt.readOnly()}`

        const callerSession = callerLogicalKey(agentId, bot.id)
        const reqId = validateOptionalString(rawArgs?.request_id, 'request_id', 128)
        if (reqId === '') throw new Error('Provide a non-empty request_id to cancel.')

        return store.serializeForRequest(reqId, async () => {
          const rec = store.requests.get(reqId)
          if (!rec || rec.botId !== bot.id || recordLogicalKey(rec) !== callerSession) {
            return `No Grok Bot request found with id "${reqId}".`
          }
          if (!isActiveStatus(rec.status)) return `Request ${reqId} is already ${rec.status}.`

          const snapshot = store.snapshotRecord(rec)
          rec.status = 'canceled'
          delete rec.dispatchPhase
          rec.completedAt = Date.now()
          rec.updatedAt = rec.completedAt
          delete rec.replyTokenHash
          delete rec.replyTokenExpiresAt

          try {
            await store.persistNow({ throwOnError: true })
          } catch (error) {
            store.restoreRecord(rec, snapshot)
            throw new Error(redact(host.reason(error)))
          }

          const pendingCtrl = pendingDispatchControllers.get(reqId)
          if (pendingCtrl) {
            pendingDispatchControllers.delete(reqId)
            pendingCtrl.abort(new Error('Grok Bot request was canceled before dispatch.'))
          }
          delivery.clearTimer(reqId)
          wakeWaiters(reqId, { settled: true, record: rec })
          rt.notifyLive?.()
          if (pendingCtrl) {
            return `Canceled Grok Bot request ${reqId} before dispatch (no webhook was sent).`
          }
          return `Canceled Grok Bot request ${reqId}. The webhook may already have been dispatched; any later callback will be ignored.`
        })
      },
    }),
  ]

  tools.cancelQueuedForTarget = (targetId) => {
    for (const [reqId, ctrl] of [...pendingDispatchControllers]) {
      const rec = store.requests.get(reqId)
      if (rec?.targetId === targetId) {
        pendingDispatchControllers.delete(reqId)
        ctrl.abort(new Error(`Grok Bot target "${targetId}" was removed before dispatch.`))
      }
    }
  }

  return tools
}
