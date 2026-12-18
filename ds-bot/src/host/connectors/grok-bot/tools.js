// Team tools for the built-in Grok Bot connector with strict argument
// validation, caller idempotency keys, callback reachability checks,
// three-state dispatch tracking, and serialized cancellation.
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
  replyWaiters,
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
  resolveTarget,
  resolvedCallbackEndpoints,
  reconcileCallbackServer,
  acquireSendSlot,
  releaseSendSlot,
  trackRun,
  registerWaiter,
  getKnownSecrets,
}) {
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

  function formatStatus(rec) {
    return formatStatusEntry(rec, {
      secrets: getKnownSecrets?.() ?? [],
      hostRedact: host.secrets?.redact,
    })
  }

  async function waitForRecord(record, waitSec, signal) {
    if (!isActiveStatus(record.status)) {
      return formatStatus(record)
    }
    const waiterHandle = registerWaiter(record.id, waitSec, signal)
    const outcome = await waiterHandle.promise
    if (outcome.settled && outcome.record) {
      return formatStatus(outcome.record)
    }
    if (outcome.aborted) {
      return `Stopped waiting for Grok Bot "${record.targetName}" (request_id: ${record.id}). The request is still ${record.status} and any later callback will be delivered asynchronously.`
    }
    return `Timed out after ${waitSec}s waiting for Grok Bot "${record.targetName}" (request_id: ${record.id}). The request is still ${record.status}; its callback reply will be delivered to this chat when it arrives, or you can check grok_bot_status.`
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
        const cbMode = resolveCallbackMode({ callbackConfig: cb, targets: list, allowLoopback })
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

        store.pruneRequests()
        const target = resolveTarget(targetSelector)
        const fingerprint = fingerprintRequest({ targetId: target.id, message, extraContext })

        if (idempotencyKey !== '') {
          const existing = store.findByIdempotencyKey(bot.id, idempotencyKey)
          if (existing) {
            if (existing.requestFingerprint && existing.requestFingerprint !== fingerprint) {
              throw new Error(`Idempotency key "${idempotencyKey}" was already used with different request parameters.`)
            }
            const combined = exec?.signal
              ? AbortSignal.any([getDisposeSignal(), exec.signal])
              : getDisposeSignal()
            if (wait && isActiveStatus(existing.status)) {
              const cbMode = resolveCallbackMode({ callbackConfig: callbackConfigOf(), targetUrl: target.webhookUrl, allowLoopback })
              if (cbMode.reachable) {
                return waitForRecord(existing, waitSec, combined)
              }
            }
            if (!isActiveStatus(existing.status)) {
              return `Deduplicated by idempotency_key "${idempotencyKey}".\n${formatStatus(existing)}`
            }
            return `Deduplicated by idempotency_key "${idempotencyKey}" (request_id: ${existing.id}, status: ${existing.status}${existing.runUuid ? `, runUuid: ${existing.runUuid}` : ''}). No duplicate webhook was sent.`
          }
        }

        if (store.activeRequestCount() >= MAX_PENDING_REQUESTS) {
          return `Too many active Grok Bot requests (${MAX_PENDING_REQUESTS}). Wait for callbacks or cancel stale requests with grok_bot_cancel.`
        }

        await host.secrets?.load?.()
        const secret = readTargetSecret(target.id)
        if (!secret) {
          return `Webhook credential is missing for Grok Bot "${target.name}". Ask the user to re-save it in Settings → Connectors → Grok Bot.`
        }

        const cb = callbackConfigOf()
        const cbMode = resolveCallbackMode({ callbackConfig: cb, targetUrl: target.webhookUrl, allowLoopback })
        const canCallback = cbMode.reachable === true

        if (wait && !canCallback) {
          if (cbMode.mode === 'off') {
            return 'Cannot wait for a callback reply because Bidirectional callback is turned off. Enable it and set a public https:// callback URL in Settings → Connectors → Grok Bot, or resend with wait=false.'
          }
          return 'Cannot wait for a callback reply from a cloud Grok Bot because no public https:// callback URL is configured (127.0.0.1 is unreachable from cloud Grok Bot). Set Public callback URL in Settings → Connectors → Grok Bot, or resend with wait=false.'
        }

        if (canCallback && isHostWritable() && !callbackServer.status().running) {
          await reconcileCallbackServer()
        }

        const requestId = randomUUID()
        const now = Date.now()
        const replyToken = canCallback ? generateReplyToken() : ''
        const replyTokenExpiresAt = canCallback ? now + REPLY_TOKEN_TTL_MS : undefined
        const { callbackUrl } = resolvedCallbackEndpoints(requestId)
        const roomId = rt.groupOwners?.get?.(agentId)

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
          ...(idempotencyKey !== '' ? { idempotencyKey, requestFingerprint: fingerprint } : {}),
          messagePreview: message.slice(0, 140),
          status: 'pending',
          createdAt: now,
          updatedAt: now,
          progress: [],
          ...(replyToken ? { replyTokenHash: hashReplyToken(replyToken), replyTokenExpiresAt } : {}),
        }
        store.requests.set(requestId, record)

        // Persist the pending request & replyTokenHash BEFORE issuing the outbound
        // POST so an immediate restart can still authenticate and route callbacks.
        try {
          await store.persistNow({ throwOnError: true, lease: sendLease })
        } catch (persistError) {
          store.requests.delete(requestId)
          throw new Error(redact(host.reason(persistError)))
        }

        const combined = exec?.signal
          ? AbortSignal.any([getDisposeSignal(), exec.signal])
          : getDisposeSignal()

        // Register the synchronous waiter BEFORE sending so an ultra-fast callback
        // that arrives before the HTTP POST response returns never double-delivers.
        const waiterHandle = shouldWait ? registerWaiter(requestId, waitSec, combined) : null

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
            session_id: record.sessionId ?? bot.id,
          },
          message,
          ...(extraContext !== undefined ? { extra_context: extraContext } : {}),
          ...(callbackPayload ? { callback: callbackPayload } : {}),
        }

        let slotAcquired = false
        let dispatchResult
        try {
          await acquireSendSlot(combined)
          slotAcquired = true
          if (isDisposed() || sendLifecycle !== getLifecycleEpoch() || !isHostWritable()) {
            throw Object.assign(
              new Error('Host lost write lease before sending Grok Bot webhook.'),
              { code: 'ELOCKLOST', dispatchState: 'not_dispatched' },
            )
          }
          if (typeof rt.assertTeamWriteLease === 'function') {
            rt.assertTeamWriteLease(sendLease)
          }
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
          }))
        } catch (error) {
          const safeErr = redact(host.reason(error))
          const dispatchState = error?.dispatchState ?? 'unknown'
          const postFailOutcome = await store.serializeForRequest(requestId, async () => {
            waiterHandle?.cancel()
            // If a callback ALREADY durably settled the request before the POST
            // timed out or dropped, return that settled reply instead of dropping it.
            if (record.status === 'completed' || record.status === 'failed') {
              return { settled: true, text: formatStatus(record) }
            }
            if (dispatchState === 'rejected' || dispatchState === 'not_dispatched') {
              if (record.status === 'pending') {
                record.status = 'failed'
                record.completedAt = Date.now()
                record.updatedAt = record.completedAt
                record.error = safeErr
                delete record.replyTokenHash
                delete record.replyTokenExpiresAt
              }
              await store.persistNow()
              rt.notifyLive?.()
              return { rejected: true, error: safeErr }
            }
            // Uncertain after dispatch (5xx / 429 / timeout / network drop / in-flight abort):
            // keep status = 'unknown' and RETAIN replyTokenHash so a valid callback
            // can still converge this request to completed/failed without 401.
            if (record.status === 'pending') {
              record.status = 'unknown'
              record.updatedAt = Date.now()
              record.error = safeErr
            }
            await store.persistNow()
            rt.notifyLive?.()
            return {
              uncertain: true,
              text: `Dispatch outcome unknown for Grok Bot "${target.name}" (request_id: ${requestId}): ${safeErr}. The remote routine may still be running; do not blindly resend without checking grok_bot_status${idempotencyKey ? ` (or reusing idempotency_key "${idempotencyKey}")` : ''}. Any valid callback will still be accepted and delivered.`,
            }
          })
          if (postFailOutcome.settled) return postFailOutcome.text
          if (postFailOutcome.uncertain) return postFailOutcome.text
          throw new Error(postFailOutcome.error)
        } finally {
          if (slotAcquired) releaseSendSlot()
        }

        if (dispatchResult?.runUuid) {
          await store.serializeForRequest(requestId, async () => {
            record.runUuid = dispatchResult.runUuid
            record.updatedAt = Date.now()
            await store.persistNow()
          })
        }
        rt.notifyLive?.()

        const runSuffix = dispatchResult?.runUuid ? `, runUuid: ${dispatchResult.runUuid}` : ''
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
        if (outcome.settled && outcome.record) {
          return formatStatus(outcome.record)
        }
        if (outcome.aborted) {
          return `Stopped waiting for Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}). The request is still ${record.status} and any later callback will be delivered asynchronously.`
        }
        return `Timed out after ${waitSec}s waiting for Grok Bot "${target.name}" (request_id: ${requestId}${runSuffix}). The request is still ${record.status}; its callback reply will be delivered to this chat when it arrives, or you can check grok_bot_status.`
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
        const { bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        store.pruneRequests()

        const reqId = validateOptionalString(rawArgs?.request_id, 'request_id', 128)
        if (reqId !== '') {
          const rec = store.requests.get(reqId)
          if (!rec || rec.botId !== bot.id) return `No Grok Bot request found with id "${reqId}".`
          return formatStatus(rec)
        }
        const recent = [...store.requests.values()].filter(r => r.botId === bot.id).slice(-10).reverse()
        if (recent.length === 0) return 'No Grok Bot requests have been sent yet.'
        return [
          `Recent Grok Bot requests (${recent.length}):`,
          ...recent.map(r => `- ${r.id} · ${r.targetName} · ${r.status}${r.runUuid ? ` (run: ${r.runUuid})` : ''}${r.reply ? ` — ${redact(r.reply).replace(/\s+/g, ' ').slice(0, 120)}` : r.error ? ` — ${redact(r.error)}` : ''}`),
        ].join('\n')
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
        const { bot } = callerBotOf(exec)
        if (!bot) return 'Only Bots on the team can use Grok Bot tools.'
        if (!isEnabled()) return 'Grok Bot is not connected.'
        if (host.offFor('grok-bot').includes(bot.id)) return 'Grok Bot is turned off for you. The user can turn it on in your Bot details.'
        if (!isHostWritable()) return `Cannot cancel Grok Bot request now. ${rt.readOnly()}`

        const reqId = validateOptionalString(rawArgs?.request_id, 'request_id', 128)
        if (reqId === '') throw new Error('Provide a non-empty request_id to cancel.')

        return store.serializeForRequest(reqId, async () => {
          const rec = store.requests.get(reqId)
          if (!rec || rec.botId !== bot.id) return `No Grok Bot request found with id "${reqId}".`
          if (!isActiveStatus(rec.status)) return `Request ${reqId} is already ${rec.status}.`

          const snapshot = store.snapshotRecord(rec)
          rec.status = 'canceled'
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

          delivery.clearTimer(reqId)
          const waiter = replyWaiters.get(reqId)
          if (waiter) {
            replyWaiters.delete(reqId)
            clearTimeout(waiter.timer)
            waiter.cleanup?.()
            waiter.resolve({ settled: true, record: rec })
          }
          rt.notifyLive?.()
          return `Canceled Grok Bot request ${reqId}.`
        })
      },
    }),
  ]

  return tools
}
