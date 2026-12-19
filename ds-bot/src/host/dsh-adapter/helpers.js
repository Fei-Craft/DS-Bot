// Shared constants and pure delivery-status helpers for the DSH execution adapter.
import { readdir } from 'node:fs/promises'
import { join } from 'node:path'
import { isContextOnlySource } from '../context-messages.js'
import { textOf } from '../text.js'

export const isWakingPreStepMessage = (msg) => {
  const src = msg?.source
  if (src === undefined) return true
  return !isContextOnlySource(src)
}

export const matchesIdempotency = (source, key) => {
  if (!source || typeof key !== 'string' || key === '') return false
  return source.idempotencyKey === key || source.rpcId === key || source.exchangeId === key
}

export const isNotFoundSessionError = (error) => (
  error?.code === 'session/not-found'
  || error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
  || error?.name === 'WorkspaceUnknownSessionError'
)

export const WRITE_LEASE_LOSS_CODES = new Set([
  'ELOCKLOST',
  'bot/read-only',
  'coordination/readonly',
  'coordination/closed',
  'plugin/disposed',
])
export const isWriteLeaseLossError = error => WRITE_LEASE_LOSS_CODES.has(error?.code)

export const INTERRUPTED_TOOL_ERROR_CODES = new Set(['TOOL_OUTCOME_UNKNOWN', 'TOOL_NOT_STARTED'])
export const TRANSIENT_RETRY_MAX_ATTEMPTS = 3
export const TRANSIENT_RETRY_INITIAL_DELAY_MS = 500
export const TRANSIENT_RETRY_MAX_DELAY_MS = 10_000

// Pure D2 delivery status inspector over a session's event log (+ optional live inbox).
// Used when running on DSH 0.2.2-rc.5 without native `queryDeliveryStatus`, matching
// the real DSH event schema:
// - `agent/inbox/spliced`: `{ target: 'next-step' | 'next-turn' | 'note', start, removedCount, inserted, outcome }`
// - `session/end-seed`: `{ inherited: true }` clears inherited `note` queue across fork boundary
// - `tool/result`: `data.message.source.callId` and `data.error?.code` (`TOOL_OUTCOME_UNKNOWN` / `TOOL_NOT_STARTED`)
export function inspectDeliveryStatusFromEvents(events, query, options = {}) {
  const inheritedCount = Number.isInteger(options.inheritedEventCount) && options.inheritedEventCount > 0
    ? options.inheritedEventCount
    : 0
  const liveStatus = options.liveStatus
  const liveInbox = options.liveInbox
  const wantedKey = typeof query?.idempotencyKey === 'string' && query.idempotencyKey !== '' ? query.idempotencyKey : undefined
  const wantedTurn = Number.isInteger(query?.turn) ? query.turn : undefined
  const allEvents = Array.isArray(events) ? events : []

  const findInLiveInbox = () => {
    if (!wantedKey || !liveInbox) return undefined
    for (const bucket of [liveInbox.nextStep, liveInbox.nextTurn, liveInbox.notes, liveInbox.note]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        if (matchesIdempotency(msg?.source, wantedKey)) return msg
      }
    }
    return undefined
  }

  // Reconstruct the 3 inbox queues from seq 0 so `start` / `removedCount` splices are exact.
  const queues = {
    'next-step': [],
    'next-turn': [],
    note: [],
  }

  let matchedMessageId
  let state = 'not_found'
  let consumed = false
  let targetTurn = wantedTurn
  let currentTurn
  let currentTurnStartSeq
  let currentAssistantTexts = []
  let currentToolCalls = 0
  let openTools = new Map()
  let explicitInterruptedTools = []
  let boundTurnSummary

  const collectInterruptedTools = () => [...explicitInterruptedTools, ...openTools.values()]

  const finalizeBoundTurn = (reason, endSeq) => {
    const kind = reason?.kind
    const interruptedTools = collectInterruptedTools()
    const assistantText = currentAssistantTexts.join('\n\n').trim() || undefined
    if (kind === 'completed' || kind === 'yielded' || kind === 'max-tokens') {
      boundTurnSummary = {
        status: 'completed',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        yielded: kind === 'yielded',
        ...(kind === 'yielded' && reason?.reason ? { yieldReason: reason.reason } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    } else if (kind === 'error' || kind === 'blocked') {
      boundTurnSummary = {
        status: 'failed',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        ...(reason?.error !== undefined ? { error: reason.error } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    } else {
      boundTurnSummary = {
        status: 'aborted',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        turnEndSeq: endSeq,
        turnEndKind: kind,
        ...(reason?.reason?.kind ? { cancelCause: reason.reason.kind } : {}),
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools,
      }
    }
  }

  for (let index = 0; index < allEvents.length; index += 1) {
    const event = allEvents[index]
    if (!event || typeof event !== 'object') continue
    const ownEvent = index >= inheritedCount

    if (event.type === 'session/end-seed' && event.data?.inherited === true) {
      queues.note.length = 0
      continue
    }

    if (event.type === 'agent/inbox/spliced' || event.type === 'agent/inbox/note-spliced') {
      const targetName = event.type === 'agent/inbox/note-spliced' ? 'note' : event.data?.target
      const queue = queues[targetName]
      const inserted = Array.isArray(event.data?.inserted) ? event.data.inserted : []
      let removed = []
      if (queue !== undefined) {
        const start = Number.isInteger(event.data?.start) && event.data.start >= 0 ? event.data.start : 0
        const removedCount = Number.isInteger(event.data?.removedCount) && event.data.removedCount >= 0 ? event.data.removedCount : 0
        removed = queue.splice(start, removedCount, ...inserted)
      }
      if (ownEvent && wantedKey !== undefined) {
        // Check `removed` before `inserted` so an in-place `inbox.replace` with the same key ends as `queued`.
        for (const msg of removed) {
          if (matchesIdempotency(msg?.source, wantedKey) || (matchedMessageId !== undefined && msg?.id === matchedMessageId)) {
            matchedMessageId ??= msg.id
            if (!consumed) {
              if (event.data?.outcome === 'canceled' || event.data?.outcome === 'cancelled') {
                state = 'aborted'
                targetTurn = wantedTurn
              } else if (currentTurn !== undefined) {
                // Claimed into the active turn before user/message is logged (B3/B4 crash window).
                targetTurn = currentTurn
                state = 'claimed'
              }
            }
          }
        }
        for (const msg of inserted) {
          if (matchesIdempotency(msg?.source, wantedKey) || (matchedMessageId !== undefined && msg?.id === matchedMessageId)) {
            if (msg?.id !== undefined) matchedMessageId = msg.id
            if (!consumed) {
              // Message was parked/re-queued back into the inbox before consumption
              // (e.g. step-1 `switchBeforeStep` / `takeOverStep`); clear any turn
              // binding from the prior claim so `turn/end` cannot fabricate a
              // completed/aborted turn for an unexecuted delivery.
              state = 'queued'
              targetTurn = wantedTurn
              boundTurnSummary = undefined
            }
          }
        }
      }
      continue
    }

    if (!ownEvent) continue

    if (event.type === 'turn/start') {
      currentTurn = event.data?.turn
      currentTurnStartSeq = event.seq
      currentAssistantTexts = []
      currentToolCalls = 0
      openTools = new Map()
      explicitInterruptedTools = []
      if (wantedTurn !== undefined && currentTurn === wantedTurn) {
        state = 'running'
        consumed = true
      }
      continue
    }

    if (event.type === 'user/message') {
      const src = event.data?.source
      if (wantedKey !== undefined && matchesIdempotency(src, wantedKey)) {
        consumed = true
        state = 'running'
        if (currentTurn !== undefined) targetTurn = currentTurn
      }
      continue
    }

    if (currentTurn !== undefined && (targetTurn === currentTurn || wantedTurn === currentTurn)) {
      if (event.type === 'tool/call') {
        currentToolCalls += 1
        const callId = event.data?.callId ?? `call_${currentToolCalls}`
        openTools.set(callId, String(event.data?.name ?? 'tool'))
      } else if (event.type === 'tool/result') {
        const callId = event.data?.message?.source?.callId ?? event.data?.callId
        const toolName = (callId !== undefined ? openTools.get(callId) : undefined)
          ?? event.data?.message?.source?.toolName
          ?? event.data?.name
          ?? 'tool'
        if (callId !== undefined) openTools.delete(callId)
        const errCode = event.data?.error?.code
        if (typeof errCode === 'string' && INTERRUPTED_TOOL_ERROR_CODES.has(errCode)) {
          explicitInterruptedTools.push(String(toolName))
        }
      } else if (event.type === 'assistant/message') {
        const text = textOf(event.data?.message?.content).trim()
        if (text !== '') currentAssistantTexts.push(text)
      }
    }

    if (event.type === 'turn/end') {
      if (targetTurn !== undefined && currentTurn === targetTurn) {
        finalizeBoundTurn(event.data?.reason, event.seq)
      }
      currentTurn = undefined
    }
  }

  if (boundTurnSummary !== undefined) return boundTurnSummary

  if (currentTurn !== undefined && (targetTurn === currentTurn || wantedTurn === currentTurn)) {
    const assistantText = currentAssistantTexts.join('\n\n').trim() || undefined
    if (liveStatus !== 'running') {
      return {
        status: 'aborted',
        consumed,
        ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
        ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
        turn: currentTurn,
        turnStartSeq: currentTurnStartSeq,
        cancelCause: 'interrupted',
        ...(assistantText !== undefined ? { assistantText } : {}),
        toolCalls: currentToolCalls,
        interruptedTools: collectInterruptedTools(),
      }
    }
    return {
      status: 'running',
      consumed,
      ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      turn: currentTurn,
      turnStartSeq: currentTurnStartSeq,
      ...(assistantText !== undefined ? { assistantText } : {}),
      toolCalls: currentToolCalls,
      interruptedTools: [],
    }
  }

  const liveMsg = findInLiveInbox()
  if (liveMsg !== undefined) {
    return {
      status: 'queued',
      consumed: false,
      messageId: liveMsg.id,
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      toolCalls: 0,
      interruptedTools: [],
    }
  }

  if (state === 'queued' || state === 'aborted') {
    return {
      status: state,
      consumed: false,
      ...(matchedMessageId !== undefined ? { messageId: matchedMessageId } : {}),
      ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
      toolCalls: 0,
      interruptedTools: [],
    }
  }

  return {
    status: 'not_found',
    consumed: false,
    ...(wantedKey !== undefined ? { idempotencyKey: wantedKey } : {}),
    toolCalls: 0,
    interruptedTools: [],
  }
}

const PERSISTED_SESSION_PROBE_MAX_DEPTH = 3
const PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT = 512

const matchesPersistedSessionFile = (name, sessionId) => (
  name === `${sessionId}.jsonl`
  || name.startsWith(`${sessionId}.jsonl.`)
  || name.endsWith(`-${sessionId}.jsonl`)
  || name.endsWith(`_${sessionId}.jsonl`)
  || name.includes(`-${sessionId}.jsonl.`)
  || name.includes(`_${sessionId}.jsonl.`)
)

const isPersistedJsonlFile = item => item.isFile() && (item.name.endsWith('.jsonl') || item.name.includes('.jsonl.'))

const readDirEntries = async (dir) => {
  try {
    return await readdir(dir, { withFileTypes: true })
  } catch {
    return undefined
  }
}

const scanPersistedSessionDir = async (sessionId, dir, depth) => {
  if (depth > PERSISTED_SESSION_PROBE_MAX_DEPTH) return false
  const entries = await readDirEntries(dir)
  if (entries === undefined) return false
  for (const entry of entries) {
    if (entry.isFile() && matchesPersistedSessionFile(entry.name, sessionId)) return true
    if (entry.isDirectory()) {
      const full = join(dir, entry.name)
      // Real DSH JSONL layout: `<sessionsRoot>/<cwdKey>/<sessionId>/session.v4.jsonl[.zst]`
      if (entry.name === sessionId) {
        const children = await readDirEntries(full)
        if (children?.some(isPersistedJsonlFile) === true) return true
      }
      if (await scanPersistedSessionDir(sessionId, full, depth + 1)) return true
    }
  }
  return false
}

const scanPersistedSessionFileOnDisk = async (sessionId, roots) => {
  for (const root of roots) {
    if (await scanPersistedSessionDir(sessionId, root, 0)) return true
  }
  return false
}

export function createPersistedSessionFileProbe(resolveRoots, { scan = scanPersistedSessionFileOnDisk } = {}) {
  const inFlight = new Map()

  const startScan = (key, sessionId, roots, { replaceEntry } = {}) => {
    const canTrack = replaceEntry !== undefined || inFlight.size < PERSISTED_SESSION_PROBE_MAX_IN_FLIGHT
    const entry = {
      waiters: 0,
      followUp: null,
      promise: null,
    }
    let run
    try {
      run = Promise.resolve(scan(sessionId, roots))
    } catch (error) {
      run = Promise.reject(error)
    }
    if (!canTrack) {
      entry.promise = run
      return entry
    }
    if (replaceEntry === undefined || inFlight.get(key) === replaceEntry) {
      inFlight.set(key, entry)
    }
    entry.promise = run.then(
      (found) => {
        if (!found && entry.waiters > 0) {
          // Atomically replace this key's slot BEFORE releasing it so concurrent waiters
          // always coalesce onto ONE shared follow-up probe even at the 512-entry cap.
          const followUp = startScan(key, sessionId, roots, { replaceEntry: entry })
          followUp.promise.catch(() => {})
          entry.followUp = followUp
          return false
        }
        if (inFlight.get(key) === entry) inFlight.delete(key)
        return found
      },
      (error) => {
        if (inFlight.get(key) === entry) inFlight.delete(key)
        throw error
      },
    )
    return entry
  }

  return (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve(false)
    const roots = []
    for (const root of resolveRoots() ?? []) {
      if (typeof root === 'string' && root !== '' && !roots.includes(root)) roots.push(root)
    }
    const key = JSON.stringify([sessionId, roots])
    const existing = inFlight.get(key)
    if (existing === undefined) {
      return startScan(key, sessionId, roots).promise
    }
    existing.waiters += 1
    return existing.promise.then((found) => {
      if (found) return true
      return existing.followUp ? existing.followUp.promise : startScan(key, sessionId, roots).promise
    })
  }
}

export const CARD_RECEIPT_ROLES = new Set(['secret', 'connector', 'mail', 'answer'])
export const SCHEDULER_RETRY_INITIAL_MS = 2_000
export const SCHEDULER_RETRY_MAX_MS = 10_000
export const SCHEDULER_RECONCILE_INTERVAL_MS = 10_000
export const MAX_IDLE_RECONCILE_INTERVAL_MS = 60_000
export const PENDING_DIRECT_CONTINUATIONS = 'pendingDirectContinuations'

export const deliveryEvidenceKeys = (source) => [
  source?.idempotencyKey,
  source?.rpcId,
  source?.exchangeId,
  source?.transferId,
].filter(key => typeof key === 'string' && key !== '')

export const sourceClaimsDeliveryKey = (source, deliveryKey) => (
  typeof deliveryKey === 'string' && deliveryKey !== '' && deliveryEvidenceKeys(source).includes(deliveryKey)
)
