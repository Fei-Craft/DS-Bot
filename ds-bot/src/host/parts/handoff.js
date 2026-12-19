import { DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS, DISPATCH_ACTIVATION_TIMEOUT_MS, REPLY_KIND, SOURCE_KIND } from '../constants.js'
import { isScheduleChangeNotice } from '../schedules.js'
import { serviceOf } from '../services.js'
import { estimateTokens, splitRef, textOf } from '../text.js'
import { foregroundAddress, isMissingSessionError, pushThreadPart, roomMemberAddress, successorOfMovedPart, taskAddress, threadCurrent, threadCurrentOfPart, threadOf, threadOfPart } from '../threads.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import {
  FOLDER_RETRY_MS,
  HELD_RETRY_MAX_AGE_MS,
  HELD_RETRY_MAX_ATTEMPTS,
  HELD_RETRY_MS,
  NOTE_COOLDOWN_MS,
  NOTE_TIMEOUT_MS,
  PART_SWITCH_FAILED_CODE,
  PAUSE_NOTE,
  SWITCH_ATTEMPTS,
  TOOL_REPAIR_NOTE_TIMEOUT_MS,
  TOOL_TRAIL_TOKENS,
  addMessageFailureKeys,
  addSourceFailureKeys,
  formatSwitchError,
  forwardedSourceOf,
  inboxTargetOf,
  isCleanupOnlySwitching,
  isSilentRelay,
  isSwitchingExhausted,
  isSwitchingStalled,
  isWakingSource,
  namesReceivingPart,
  resumesPartSwitch,
  transferKeyOf,
} from './helpers.js'

export function createPartsHandoff({ rt, ps, deps = {} }) {
  const { ctx, state } = rt
  const {
    LIST_TOKENS,
    RECENT_TOKENS,
    activeHeldSources,
    autoSwitchChains,
    cappedTails,
    contextRuntime,
    engineRetry,
    engineWakes,
    fillingTails,
    folderRetry,
    freshParts,
    handoffClaimedTargets,
    hardPreStepBackoff,
    heldBackRuns,
    inFlightRouteEpoch,
    incompleteRetryAt,
    incompleteTails,
    inheritedTails,
    movingInboxMessages,
    noteFailures,
    partBase,
    pendingTailFlushes,
    pendingTailTurns,
    rescued,
    roomRetry,
    staleLiveOverlays,
    staleRefreshPending,
    switchFailures,
    switches,
    tails,
    toolHistoryRecovered,
  } = ps

  const isToolHistoryResetSource = (source) => {
    if (source == null || source.handoff === true) return false
    if (source.kind === 'user') return true
    if (source.kind !== SOURCE_KIND) return false
    if (source.role === 'continue') return true
    if (source.role === 'room') {
      return source.userOriginated === true
        && source.deferred !== true
        && source.retried !== true
        && source.resumed !== true
        && source.resumedUpstream !== true
    }
    return false
  }

  const addToolHistoryRecoveryKeys = (keys, message) => {
    if (!message) return
    const key = transferKeyOf(message)
    if (key !== undefined) keys.add(key)
    if (message.id !== undefined) keys.add(message.id)
    const src = message.source
    if (src?.transferId !== undefined) keys.add(src.transferId)
    if (src?.rpcId !== undefined) keys.add(src.rpcId)
    if (src?.exchangeId !== undefined) keys.add(src.exchangeId)
  }

  const registerToolHistoryRecoveryMessages = (id, messages) => {
    if (typeof id !== 'string' || id === '' || !Array.isArray(messages) || messages.length === 0) return
    const recovered = toolHistoryRecovered.get(id)
    if (recovered === undefined) return
    for (const message of messages) addToolHistoryRecoveryKeys(recovered.forwardedTransferIds, message)
  }

  const armToolHistoryRecovery = (id, { minReleaseTurn, messages = [], extraKeys = [] }) => {
    if (typeof id !== 'string' || id === '') return
    const existing = toolHistoryRecovered.get(id)
    const forwardedTransferIds = existing?.forwardedTransferIds ?? new Set()
    for (const message of messages) addToolHistoryRecoveryKeys(forwardedTransferIds, message)
    for (const key of extraKeys) {
      if (key !== undefined) forwardedTransferIds.add(key)
    }
    toolHistoryRecovered.set(id, {
      minReleaseTurn: existing !== undefined ? Math.max(existing.minReleaseTurn, minReleaseTurn) : minReleaseTurn,
      forwardedTransferIds,
    })
  }

  const targetTurnOf = (id) => {
    const targetAgent = serviceOf(ctx, 'agents')?.get?.(id)
    const endedTurn = targetAgent !== undefined ? (deps.lastTurnEnd(targetAgent)?.data?.turn ?? 0) : 0
    const liveTurn = rt.live?.get(id)?.turn ?? 0
    return Math.max(endedTurn, liveTurn)
  }

  const minReleaseTurnForSwitchingOwner = (owner, targetId) => {
    let base
    if (Number.isInteger(owner?.toolHistoryMinReleaseTurn) && owner.toolHistoryMinReleaseTurn >= 1) {
      base = owner.toolHistoryMinReleaseTurn
    } else if (owner?.handoffMeta !== undefined) {
      const meta = owner.handoffMeta
      const hasUnread = meta.runtimeLost === true && meta.runtimeLostHasUnread === true
      const handoffResume = !hasUnread && (meta.resume === true || (meta.overflow === true && meta.bare !== true) || meta.runtimeLost === true)
      base = handoffResume ? 1 : 2
    } else {
      // When handoffMeta was already cleared (handoff flushed before failure/restart)
      // or absent, keep at least turn 2 so a pending/in-flight HANDOFF_ACK turn 1
      // never releases the recovery guard before forwarded messages execute.
      base = 2
    }
    const currentTurn = targetId !== undefined ? targetTurnOf(targetId) : 0
    const minForCurrent = owner?.handoffPending === true && base >= 2 ? currentTurn + 2 : currentTurn + 1
    return Math.max(base, minForCurrent)
  }

  const clearToolHistoryRecovery = (id, { turn, source, messageId, respectHandoffTurn = false } = {}) => {
    if (typeof id !== 'string' || id === '') return
    const recovered = toolHistoryRecovered.get(id)
    if (recovered === undefined) return
    if (source !== undefined || messageId !== undefined) {
      if (!isToolHistoryResetSource(source)) return
      const keys = [source?.transferId, source?.rpcId, messageId, source?.exchangeId]
      if (keys.some(key => key !== undefined && recovered.forwardedTransferIds.has(key))) return
    }
    if (respectHandoffTurn && (!Number.isInteger(turn) || turn < recovered.minReleaseTurn)) return
    toolHistoryRecovered.delete(id)
  }

  const rememberInFlightRoute = (sessionId, route) => {
    if (typeof sessionId !== 'string' || sessionId === '' || !route?.provider || !route?.model) return
    const epoch = contextRuntime.captureRouteEpoch?.(route)
    if (epoch !== undefined) {
      inFlightRouteEpoch.set(sessionId, { key: `${route.provider}/${route.model}`, epoch })
    }
  }

  const placeOf = (sessionId) => {
    const botId = rt.chatOwners.get(sessionId)
    if (botId !== undefined) return { botId }
    const owner = rt.groupOwners.get(sessionId)
    if (owner !== undefined) return { botId: owner.botId, roomId: owner.roomId }
    const roomId = rt.roomOwners.get(sessionId)
    return roomId === undefined ? undefined : { roomId }
  }

  const currentOf = owner => (owner.roomId === undefined ? (owner.next ?? rt.chatOf(owner.botId))
    : owner.botId === undefined ? rt.sessionOfRoom(rt.roomOf(owner.roomId))
      : rt.roomOf(owner.roomId)?.sessions?.[owner.botId])

  const threadTargetOf = (sessionId, owner) => {
    if (owner.botId !== undefined) {
      const bot = rt.botOf(owner.botId)
      const thread = threadOfPart(bot, sessionId)
      if (thread?.thread === 'task') {
        const live = threadCurrentOfPart(bot, sessionId)
        if (live !== undefined) return live
        if (owner.next !== undefined && rt.taskOwners?.has(owner.next)) return owner.next
        return owner.roomId !== undefined ? rt.sessionOfRoom(rt.roomOf(owner.roomId)) : rt.chatOf(owner.botId)
      }
      if (owner.roomId === undefined) {
        if (owner.next !== undefined && rt.chatOwners.has(owner.next)) return owner.next
        return threadCurrentOfPart(bot, sessionId) ?? rt.chatOf(owner.botId)
      }
    }
    return currentOf(owner)
  }

  const readOnly = () => rt.readOnly() !== undefined

  const isAgentIdle = agent => agent.status === 'idle' && rt.live?.get(agent.id)?.turn === undefined

  function applyInboxSpliceEvent(pending, data, onClaimed) {
    const inbox = pending[data.target]
    if (inbox === undefined) return
    const start = data.start
    const removedCount = data.removedCount ?? 0
    const inserted = Array.isArray(data.inserted) ? data.inserted : []
    if (!Number.isSafeInteger(start) || start < 0 || start > inbox.length) return
    if (!Number.isSafeInteger(removedCount) || removedCount < 0 || start + removedCount > inbox.length) return
    const removed = inbox.splice(start, removedCount, ...inserted)
    if (inserted.length === 0 && data.outcome !== 'canceled') {
      for (const msg of removed) onClaimed(msg)
    }
  }

  function collectTargetSeen(agent) {
    const seenTransferIds = new Set()
    const seenExchangeIds = new Set()
    const addTransfer = (msg) => {
      if (!msg) return
      if (msg.id !== undefined) seenTransferIds.add(msg.id)
      const src = msg.source
      if (src?.transferId !== undefined) seenTransferIds.add(src.transferId)
      if (src?.rpcId !== undefined) seenTransferIds.add(src.rpcId)
      if (src?.exchangeId !== undefined) seenExchangeIds.add(src.exchangeId)
    }
    for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
      addTransfer(msg)
    }
    const events = agent.session?.snapshotEvents?.()
    if (!Array.isArray(events)) {
      for (const msg of agent.session?.deriveMessages?.() ?? []) {
        if (msg?.role === 'user') addTransfer(msg)
      }
      return { seenTransferIds, seenExchangeIds }
    }
    const pending = { 'next-turn': [], 'next-step': [] }
    const claimedTransfer = new Set()
    const claimedExchange = new Set()
    const recordClaimed = (msg) => {
      if (msg?.id !== undefined) claimedTransfer.add(msg.id)
      if (msg?.source?.transferId !== undefined) claimedTransfer.add(msg.source.transferId)
      if (msg?.source?.rpcId !== undefined) claimedTransfer.add(msg.source.rpcId)
      if (msg?.source?.exchangeId !== undefined) claimedExchange.add(msg.source.exchangeId)
    }
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        claimedTransfer.clear()
        claimedExchange.clear()
      }
      if (ev?.type === 'user/message') {
        if (ev.data?.id !== undefined) seenTransferIds.add(ev.data.id)
        if (ev.data?.message?.id !== undefined) seenTransferIds.add(ev.data.message.id)
        const src = ev.data?.source ?? ev.data?.message?.source
        if (src?.transferId !== undefined) seenTransferIds.add(src.transferId)
        if (src?.rpcId !== undefined) seenTransferIds.add(src.rpcId)
        if (src?.exchangeId !== undefined) seenExchangeIds.add(src.exchangeId)
      } else if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        applyInboxSpliceEvent(pending, ev.data, recordClaimed)
      }
    }
    for (const list of [pending['next-turn'], pending['next-step']]) {
      for (const msg of list) addTransfer(msg)
    }
    for (const key of claimedTransfer) seenTransferIds.add(key)
    for (const key of claimedExchange) seenExchangeIds.add(key)
    return { seenTransferIds, seenExchangeIds }
  }

  const partActivationOptions = () => ({
    activationTimeoutMs: Math.max(1, Number(rt.dispatchActivationTimeoutMs) || DISPATCH_ACTIVATION_TIMEOUT_MS),
    activationCancelTimeoutMs: Math.max(1, Number(rt.dispatchActivationCancelTimeoutMs) || DISPATCH_ACTIVATION_CANCEL_TIMEOUT_MS),
  })

  function followupPartInput(agent, message, heldSessionId) {
    const restoreClaim = rt.movePartDeliveryClaim?.(message, agent.id, heldSessionId)
    try {
      agent.followup(message)
    } catch (error) {
      restoreClaim?.()
      throw error
    }
  }

  async function forward(owner, messages, target = currentOf(owner), { recordToolHistoryRecovery = false, onForwarded, heldOrigins } = {}) {
    if (target === undefined || messages.length === 0) return
    await rt.ensureCapabilities(target, partActivationOptions())
    const agent = await rt.resolveAgent(target, partActivationOptions())
    // A retry after a forward that stopped halfway must not deliver the same input twice,
    // including prompts the target already claimed out of its inbox before flush failed.
    const { seenTransferIds, seenExchangeIds } = collectTargetSeen(agent)
    const recoveryEntry = recordToolHistoryRecovery ? toolHistoryRecovered.get(target) : undefined
    // A `[SCHEDULE CHANGE]` notice declares itself "not a delivery of the task and needs
    // no action", and the wake gate in schedules.js collapses any batch whose only waking
    // input is one — so a forwarded notice can never do anything but burn a turn boundary
    // on the fresh part. It is dropped here, beside the working-directory skip, before it
    // can wake anything, on every Session kind: relay Sessions never read it at all, and
    // on a Bot's own chat it only ever repeats the migration the switch itself performs.
    // Genuine [SCHEDULE REMINDER] deliveries are never matched and always hand on.
    let flushNeeded = false
    for (const [index, message] of messages.entries()) {
      if (onForwarded && index > 0) {
        // The old part may retry against a different successor. Retire its prefix
        // only after the current successor has made that prefix durable.
        if (flushNeeded) await ctx.sessions.flush(agent.session)
        onForwarded(index)
        flushNeeded = false
      }
      const kind = message.source?.kind
      // DSH's notice of a folder change is about the Session it was queued in; the part
      // that goes on has its own folder, which its handoff names.
      if (kind === 'working-directory') continue
      if (isScheduleChangeNotice(message)) continue
      if (recoveryEntry !== undefined) addToolHistoryRecoveryKeys(recoveryEntry.forwardedTransferIds, message)
      const explicitTransfer = message.source?.transferId
      const key = transferKeyOf(message)
      const exchangeId = message.source?.exchangeId
      const alreadySeen = (key !== undefined && seenTransferIds.has(key))
        || (explicitTransfer === undefined && exchangeId !== undefined && seenExchangeIds.has(exchangeId))
      if (alreadySeen) {
        // Ensure a previously claimed/pending admission on the target is flushed to disk
        // before the caller removes the original message from the old inbox.
        flushNeeded = true
        continue
      }
      const source = forwardedSourceOf(message, key)
      const copy = createUserMessage({ content: message.content, source })
      // Register forwarded copy IDs before enqueueing so pre-step / user/message never
      // misclassify a recovery re-enqueue as fresh user input that clears the guard.
      if (recoveryEntry !== undefined) addToolHistoryRecoveryKeys(recoveryEntry.forwardedTransferIds, copy)
      if (isSilentRelay(message)) {
        agent.inject(copy)
        flushNeeded = true
      } else if (isWakingSource(message.source)) {
        followupPartInput(agent, copy, heldOrigins?.get(message))
        flushNeeded = true
      } else {
        agent.inject(copy)
        flushNeeded = true
      }
      if (key !== undefined) seenTransferIds.add(key)
      if (explicitTransfer === undefined && exchangeId !== undefined) seenExchangeIds.add(exchangeId)
    }
    if (flushNeeded) await ctx.sessions.flush(agent.session)
  }

  const unloaded = error => ps.disposed
    || ctx.fiber?.uid === null
    || error?.code === 'plugin/disposed'
    || /in inactive context|Plugin context is inactive/.test(String(error?.message ?? error))

  const noteInfo = (template, ...args) => { try { ctx.logger.info(template, ...args) } catch {} }

  const restore = (agent, messages) => {
    for (const message of [...messages].reverse()) {
      const key = transferKeyOf(message)
      const exchangeId = message.source?.exchangeId
      const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
      if (pending.some(queued => (key !== undefined && transferKeyOf(queued) === key)
        || (message.source?.transferId === undefined && queued.source?.transferId === undefined
          && exchangeId !== undefined && queued.source?.exchangeId === exchangeId))) continue
      agent.inbox.prepend(inboxTargetOf(message), message)
    }
  }

  const removeMessageForMove = (agent, message) => {
    if (message.id !== undefined) movingInboxMessages.add(message.id)
    try {
      return agent.inbox.remove(message.id)
    } finally {
      if (message.id !== undefined) movingInboxMessages.delete(message.id)
    }
  }

  const removeForMove = (agent, messages) => {
    for (const message of messages) removeMessageForMove(agent, message)
  }

  const wake = (agent, priorityIds) => {
    const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
    removeForMove(agent, pending)
    // Drop any remaining pre-upgrade [SCHEDULE CHANGE] notices on every session before
    // choosing which remaining item receives wakeup=true. On a relay a notice would
    // consume wakeup=true and get deleted on insert, stranding real reminders re-enqueued
    // behind it with wakeup=false; on a Bot's own chat the admission gate collapses it
    // anyway, so waking on it would burn a bare turn boundary for nothing. Genuine
    // [SCHEDULE REMINDER] deliveries are never matched.
    const kept = pending.filter(message => !isScheduleChangeNotice(message))
    const silent = kept.filter(isSilentRelay)
    const active = kept.filter(message => !isSilentRelay(message))
    // Keep PAUSE_NOTE and rolled-back turn input ahead of newer steered follow-ups in next-step.
    const rank = message => (textOf(message?.content) === PAUSE_NOTE ? 2 : (priorityIds?.has(message?.id) ? 1 : 0))
    active.sort((a, b) => rank(b) - rank(a))
    for (const message of silent) agent.send(message, 'next-step', false)
    for (let i = 0; i < active.length; i += 1) {
      agent.send(active[i], inboxTargetOf(active[i]), i === 0)
    }
    return active.length > 0
  }

  function redriveInbox(agent) {
    if (agent === undefined || agent === null || agent.status !== 'idle') return false
    if (readOnly() || ctx.fiber?.uid === null) return false
    const agents = ctx.get?.('agents')
    if (agents !== undefined && typeof agents.get === 'function' && agents.get(agent.id) !== agent) return false
    if (!rt.isBotSession(agent.id) && rt.roomOf(agent.id) === undefined) return false
    const ownerBot = rt.selfOf?.(agent.id)
    if (ownerBot !== undefined && rt.deletingBots?.has(ownerBot)) return false
    const ownerRoom = rt.groupOwners?.get?.(agent.id)?.roomId ?? rt.roomOf?.(agent.id)?.id
    if (ownerRoom !== undefined && rt.deletingRooms?.has(ownerRoom)) return false
    if (switches.has(agent.id) || rt.isHandingOff?.(agent.id) === true) return false
    if ((agent.inbox?.nextStep?.length ?? 0) === 0 && (agent.inbox?.nextTurn?.length ?? 0) === 0) return false
    try {
      return wake(agent)
    } catch (error) {
      rt.warn('ds-bot: input kept in %s could not be re-driven: %s', agent.id, error)
      return false
    }
  }

  const heldBackInactive = () => ps.disposed || readOnly() || ctx.fiber?.uid === null

  const isStalledSwitchingEntry = (sessionId) => {
    const owner = state.switching?.[sessionId]
    return owner != null && !isCleanupOnlySwitching(owner) && owner.stalled === true
  }

  const isSamePartStalledSwitch = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    const owner = state.switching?.[sessionId]
    if (owner == null || isCleanupOnlySwitching(owner) || owner.stalled !== true) return false
    return threadTargetOf(sessionId, owner) === sessionId
  }

  const hasHeldPartSwitchingSource = (target) => {
    if (typeof target !== 'string' || target === '') return false
    for (const [sid, owner] of Object.entries(state.switching ?? {})) {
      if (owner == null || sid === target || owner.missing || owner.contentBlocked || isCleanupOnlySwitching(owner)) continue
      if (threadTargetOf(sid, owner) === target) return true
    }
    return false
  }

  const forgetParkedDirectDeliveries = (sessionId, messages = [], extraSources = []) => {
    if (typeof rt.forgetDelivery !== 'function') return
    const ids = new Set()
    const addExchange = (source) => {
      if (typeof source?.exchangeId === 'string' && source.exchangeId !== '') ids.add(source.exchangeId)
    }
    for (const src of extraSources) {
      if (typeof src === 'string' && src !== '') ids.add(src)
      else {
        addExchange(src)
        addExchange(src?.info)
      }
    }
    for (const msg of messages) addExchange(msg?.source)
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    for (const msg of [...(liveAgent?.inbox?.nextStep ?? []), ...(liveAgent?.inbox?.nextTurn ?? [])]) {
      addExchange(msg?.source)
    }
    for (const entry of rt.unreadOf?.(sessionId) ?? []) {
      if (entry?.workId === undefined) addExchange(entry)
    }
    for (const exId of ids) rt.forgetDelivery(exId)
  }

  const hasActiveSwitchingEntries = () => Object.values(state.switching ?? {}).some(owner => owner != null && !isSwitchingStalled(owner))

  function surfacePartSwitchFailure(sessionId, owner, error) {
    const botId = owner?.botId
    const roomId = owner?.roomId
    const bot = botId === undefined ? undefined : rt.botOf(botId)
    const room = roomId === undefined ? undefined : rt.roomOf(roomId)
    const name = bot?.name ?? room?.name ?? sessionId
    const rawReason = formatSwitchError(error ?? owner?.lastError)
    const attempts = Number.isInteger(owner?.attempts) && owner.attempts > 0 ? owner.attempts : HELD_RETRY_MAX_ATTEMPTS
    const message = `Conversation part rollover failed after ${attempts} attempts: ${rawReason}`
    const failure = {
      code: PART_SWITCH_FAILED_CODE,
      message,
    }
    rt.warn('ds-bot: part switch for %s (%s) stalled after %d attempt(s); surfacing recovery action: %s', name, sessionId, attempts, rawReason)
    rt.noteFailure?.({
      level: 'error',
      source: 'parts',
      code: PART_SWITCH_FAILED_CODE,
      text: message,
      ...(bot !== undefined ? { bot: bot.name } : {}),
      where: room !== undefined ? room.name : (bot !== undefined ? 'own chat' : sessionId),
      sessionId,
    })
    if (bot !== undefined) {
      const liveSessionId = room !== undefined
        ? (room.sessions?.[bot.id] ?? sessionId)
        : (rt.chatOf?.(bot.id) ?? sessionId)
      const liveSession = ctx.get?.('agents')?.get?.(liveSessionId)?.session
      rt.blockBot?.(liveSessionId, liveSession, failure)
      if (room !== undefined && room.members.includes(bot.id)) {
        const failedLiveTurn = rt.failRoomTurn?.(liveSessionId, failure) === true
          || (liveSessionId !== sessionId && rt.failRoomTurn?.(sessionId, failure) === true)
        if (!failedLiveTurn) rt.noteGroupFailure?.(room.id, bot.id, failure)
        rt.blockTasks?.(room.id, bot.id, { cause: 'failed', code: PART_SWITCH_FAILED_CODE })
      }
    } else if (room !== undefined) {
      rt.noteGroupFailure?.(room.id, undefined, failure)
    }
    rt.reconcileScheduler?.({ reason: 'part_switch_stalled' })
  }

  function hasPendingPartSwitch(botId, roomId, { excludeSessionId } = {}) {
    if (typeof botId !== 'string' || botId === '') return false
    return Object.entries(state.switching ?? {}).some(([sid, entry]) => (
      sid !== excludeSessionId
      && entry != null
      && !isCleanupOnlySwitching(entry)
      && entry.botId === botId
      && (roomId !== undefined ? entry.roomId === roomId : entry.roomId === undefined)
    ))
  }

  function clearPartSwitchBlock(owner) {
    if (owner?.botId === undefined) return
    const bot = rt.botOf(owner.botId)
    if (bot?.blocked?.code !== PART_SWITCH_FAILED_CODE) return
    if (owner.roomId !== undefined ? bot.blocked.roomId !== owner.roomId : bot.blocked.roomId !== undefined) return
    if (!hasPendingPartSwitch(owner.botId, owner.roomId)) delete bot.blocked
  }

  function recordSwitchingFailure(sessionId, owner, error, { surfaceOnStall = true, currentSessionId } = {}) {
    if (owner === undefined || owner === null) return { stalled: false }
    if (!Number.isFinite(owner.since)) owner.since = Date.now()
    owner.attempts = (Number.isInteger(owner.attempts) && owner.attempts >= 0 ? owner.attempts : 0) + 1
    owner.lastError = formatSwitchError(error)
    if (typeof error?.code === 'string' && error.code !== '') owner.lastErrorCode = error.code
    else delete owner.lastErrorCode
    if (isSwitchingExhausted(owner)) {
      const newlyStalled = owner.stalled !== true
      owner.stalled = true
      owner.stalledAt = Date.now()
      if (newlyStalled) {
        if (surfaceOnStall && !isCleanupOnlySwitching(owner)) {
          if (threadTargetOf(sessionId, owner) === sessionId) forgetParkedDirectDeliveries(sessionId)
          surfacePartSwitchFailure(currentSessionId ?? sessionId, owner, error)
        } else {
          rt.warn('ds-bot: stopping background cleanup retries for retired part %s after %d attempt(s): %s', sessionId, owner.attempts, owner.lastError)
        }
      }
      return { stalled: true }
    }
    return { stalled: false }
  }

  function scheduleHeldBackRetry() {
    if (ps.heldRetryTimer !== undefined || heldBackInactive()) return
    if (!hasActiveSwitchingEntries()) {
      ps.heldRetryCount = 0
      handoffClaimedTargets.clear()
      return
    }
    const delay = HELD_RETRY_MS[Math.min(ps.heldRetryCount, HELD_RETRY_MS.length - 1)]
    ps.heldRetryCount += 1
    ps.heldRetryTimer = setTimeout(() => {
      ps.heldRetryTimer = undefined
      if (heldBackInactive()) return
      void heldBack().catch(error => {
        if (!unloaded(error)) rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error)
      })
    }, delay)
    ps.heldRetryTimer.unref?.()
  }

  function inspectHandoffState(agent, match) {
    const events = agent.session?.snapshotEvents?.()
    if (!Array.isArray(events)) {
      if ((agent.session?.deriveMessages?.() ?? []).some(match)) return { state: 'logged' }
      if ([...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].some(match)) return { state: 'queued-live' }
      return { state: 'missing' }
    }
    let logged = (agent.session?.deriveMessages?.() ?? []).some(match)
    const pending = { 'next-turn': [], 'next-step': [] }
    const claimed = []
    for (const ev of events) {
      if (ev?.type === 'turn/end') {
        claimed.length = 0
      } else if (ev?.type === 'user/message') {
        const source = ev.data?.source ?? ev.data?.message?.source
        const content = ev.data?.content ?? ev.data?.message?.content
        if (match({ source, content })) logged = true
      } else if (ev?.type === 'agent/inbox/spliced' && ev.data) {
        applyInboxSpliceEvent(pending, ev.data, msg => claimed.push(msg))
      }
    }
    if (logged) return { state: 'logged', len: events.length }
    if (pending['next-turn'].some(match) || pending['next-step'].some(match)) return { state: 'queued', len: events.length }
    if (claimed.some(match)) return { state: 'claimed', len: events.length }
    if ([...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])].some(match)) return { state: 'queued-live', len: events.length }
    return { state: 'missing', len: events.length }
  }

  async function confirmHandoffFlushed(fresh, match, { justQueued = false, requireDurable = false, onClaimed } = {}) {
    for (let pass = 0; pass < 4; pass += 1) {
      const before = inspectHandoffState(fresh, match)
      if (before.state === 'claimed') {
        onClaimed?.()
        return false
      }
      if (before.state === 'missing') {
        // Minimal test stubs that record `followup()` without mutating `inbox` or
        // `snapshotEvents` still flush once when called right after `fresh.followup()`.
        if (justQueued && pass === 0 && typeof fresh.session?.snapshotEvents !== 'function') {
          await ctx.sessions.flush(fresh.session)
          return true
        }
        return false
      }
      if ((await ctx.sessions.flush(fresh.session)) !== true && requireDurable) return false
      if (before.state === 'logged' || before.len === undefined) return true
      const afterEvents = fresh.session?.snapshotEvents?.()
      if (!Array.isArray(afterEvents)) return true
      const spliceMutated = afterEvents.length < before.len
        || afterEvents.slice(before.len).some(ev => ev?.type === 'agent/inbox/spliced')
      if (!spliceMutated) {
        const after = inspectHandoffState(fresh, match)
        if (after.state === 'logged' || after.state === 'queued' || after.state === 'queued-live') return true
      }
    }
    if (inspectHandoffState(fresh, match).state === 'claimed') onClaimed?.()
    return false
  }

  async function ensureHandoffDelivered(oldSessionId, owner, targetId, { metaOverride, fallbackSessionId, entries = [] } = {}) {
    const activationOptions = partActivationOptions()
    await rt.ensureCapabilities(targetId, activationOptions)
    const fresh = await rt.resolveAgent(targetId, activationOptions)
    const meta = metaOverride ?? owner.handoffMeta ?? {}
    const bot = owner.botId === undefined ? undefined : rt.botOf(owner.botId)
    const room = rt.roomOf(owner.roomId)
    const taskEntry = rt.taskBySession?.(targetId)?.task ?? rt.taskBySession?.(oldSessionId)?.task
    const taskRoom = taskEntry?.roomId !== undefined ? rt.roomOf(taskEntry.roomId) : undefined
    const effectiveRoom = room ?? taskRoom
    const parts = bot === undefined ? deps.partsOf(undefined, room?.id)
      : room !== undefined ? deps.partsOf(bot.id, room.id) : deps.partsOfThread(bot.id, targetId)
    const targetPart = parts.find(part => part?.sessionId === targetId)
    const oldPart = parts.find(part => part?.sessionId === oldSessionId)
    const activeTurn = resumesPartSwitch(meta)
    const hasRuntimeLostUnread = meta.runtimeLost === true && meta.runtimeLostHasUnread === true
    const resume = !hasRuntimeLostUnread && activeTurn
    const expectedExchangeId = meta.info?.exchangeId
    const sourceCorrupt = entries.some(entry => entry.sourceCorrupt === true)
    const immediateSuccessor = targetPart !== undefined && oldPart?.number === targetPart.number - 1
    // Before handoffFrom, the package heading identified the immediate successor.
    const readableImmediateSource = !sourceCorrupt && immediateSuccessor
      && entries.some(entry => entry.sessionId === oldSessionId && entry.agent !== undefined)
    const receiptSources = new Set([oldSessionId])
    let legacySuccessor = immediateSuccessor
    const matchesExistingHandoff = (m) => {
      if (m?.source?.handoff !== true) return false
      if (m.source.handoffFrom !== undefined) {
        return receiptSources.has(m.source.handoffFrom)
          && (expectedExchangeId === undefined || m.source.exchangeId === expectedExchangeId)
      }
      if (expectedExchangeId !== undefined) {
        return legacySuccessor && m.source.exchangeId === expectedExchangeId && namesReceivingPart(m.content, targetPart.number)
      }
      return readableImmediateSource
        && (m.source.resume === true) === resume
        && namesReceivingPart(m.content, targetPart.number)
    }
    let existing = inspectHandoffState(fresh, matchesExistingHandoff)
    if ((existing.state === 'missing' || existing.state === 'claimed') && expectedExchangeId !== undefined
      && oldPart !== undefined && targetPart !== undefined) {
      const intervening = parts.filter(part => part.number > oldPart.number && part.number < targetPart.number)
      const candidates = new Set(intervening.map(part => part.sessionId))
      const loggedReceipt = (session, matchesFrom) => session?.snapshotEvents?.(session.inheritedEventCount ?? 0)?.some((ev) => {
        if (ev?.type !== 'user/message') return false
        const source = ev.data?.source ?? ev.data?.message?.source
        const content = ev.data?.content ?? ev.data?.message?.content
        return source?.handoff === true && source.exchangeId === expectedExchangeId && matchesFrom(source.handoffFrom, content)
      }) === true
      const loggedLegacyTarget = candidates.size > 0 && loggedReceipt(fresh.session, (from, content) =>
        from === undefined && namesReceivingPart(content, targetPart.number))
      if (candidates.size > 0 && (loggedLegacyTarget || inspectHandoffState(fresh, (m) => m?.source?.handoff === true
        && m.source.exchangeId === expectedExchangeId && candidates.has(m.source.handoffFrom)).state !== 'missing')) {
        // An intervening part must have logged a receipt from the proven chain;
        // an untagged receipt can only link its immediate predecessor.
        let previousLinked = true
        for (const { sessionId, number } of intervening) {
          const linkedFrom = session => loggedReceipt(session, (from, content) =>
            from === undefined ? previousLinked && namesReceivingPart(content, number) : receiptSources.has(from))
          const stored = await rt.inspectSession(sessionId, linkedFrom).catch(() => undefined)
          const observed = stored === undefined && typeof rt.observeSession === 'function'
            ? await rt.observeSession(sessionId, obs => linkedFrom({
                inheritedEventCount: obs?.inheritedEventCount ?? 0,
                snapshotEvents: (from = 0) => (Array.isArray(obs?.events) ? obs.events.slice(from) : []),
              }), { projectionMode: 'none' }).catch(() => undefined)
            : undefined
          previousLinked = stored?.value ?? observed ?? linkedFrom((await rt.resolveLiveAgent(sessionId))?.session)
          if (previousLinked) receiptSources.add(sessionId)
        }
        legacySuccessor = loggedLegacyTarget && previousLinked
        existing = inspectHandoffState(fresh, matchesExistingHandoff)
      }
    }
    const noteClaimed = () => {
      if (typeof fresh.id === 'string' && fresh.id !== '') handoffClaimedTargets.add(fresh.id)
    }
    const clearClaimed = () => {
      if (typeof fresh.id === 'string' && fresh.id !== '') handoffClaimedTargets.delete(fresh.id)
    }
    if (existing.state === 'claimed') {
      noteClaimed()
      return false
    }
    if (existing.state !== 'missing') {
      const flushed = await confirmHandoffFlushed(fresh, matchesExistingHandoff, { requireDurable: sourceCorrupt, onClaimed: noteClaimed })
      if (flushed) clearClaimed()
      return flushed
    }
    if (sourceCorrupt) return false
    const number = targetPart?.number ?? Math.max(2, parts.length)
    let segment = oldPart ?? { sessionId: oldSessionId, fallback: 'failed' }
    const oldPartNumber = segment.number ?? Math.max(1, number - 1)
    const lines = await deps.contextLines(fresh.session).catch(() => undefined)
    const budget = Math.min(RECENT_TOKENS, Math.floor((lines?.check ?? 4 * RECENT_TOKENS) / 4))
    let carried = meta.bare
      ? { recent: [], earlier: [], tools: [], unlisted: 0, complete: true }
      : await deps.handoffLines(oldSessionId, { budget, group: effectiveRoom !== undefined, number: oldPartNumber, activeTurn })
    if (!meta.bare && carried.recent.length === 0 && carried.earlier.length === 0 && fallbackSessionId !== undefined && fallbackSessionId !== oldSessionId) {
      const fallbackSegment = parts.find(part => part?.sessionId === fallbackSessionId)
      const fallbackPartNumber = fallbackSegment?.number ?? Math.max(1, oldPartNumber - 1)
      const fallbackCarried = await deps.handoffLines(fallbackSessionId, { budget, group: effectiveRoom !== undefined, number: fallbackPartNumber, activeTurn })
      if (fallbackCarried.recent.length > 0 || fallbackCarried.earlier.length > 0 || fallbackCarried.tools.length > 0) {
        carried = fallbackCarried
        segment = fallbackSegment ?? segment
      }
    }
    const folder = meta.folder ? fresh.session?.header?.cwd : undefined
    const engine = meta.engine && bot !== undefined ? rt.engineNameOf?.(bot.model ?? bot.appliedModel) : undefined
    const recoveredHeld = []
    const recoveredUnread = []
    let sourceSession
    for (const entry of entries) {
      if (entry.sessionId === oldSessionId && entry.agent?.session !== undefined) sourceSession = entry.agent.session
      if (Array.isArray(entry.held)) recoveredHeld.push(...entry.held)
      if (entry.owner?.runtimeLost === true) {
        if (entry.agent?.session !== undefined) {
          recoveredUnread.push(...deps.unreadRequestsForRuntimeLost(entry.agent.session, entry.sessionId, entry.owner.runtimeLostContext ?? {}, { markOriginSent: false }))
        } else if (Array.isArray(entry.coldRuntimeLostUnread)) {
          recoveredUnread.push(...entry.coldRuntimeLostUnread)
        }
      }
    }
    const budgetSession = sourceSession ?? fresh.session
    const targetWindow = await deps.targetWindowTokensOf(bot, budgetSession, lines?.window)
    let budgeted = deps.applyHandoffBudget(carried, {
      session: budgetSession,
      targetWindowTokens: targetWindow,
      noteBody: deps.noteText(segment) ?? '',
      carry: recoveredUnread,
      held: recoveredHeld,
      maxHistoryTokens: budget + LIST_TOKENS + TOOL_TRAIL_TOKENS,
      pinCurrentTurn: !hasRuntimeLostUnread,
    })
    if (segment.fallback === 'whole' && budgeted.whole !== true) {
      segment.fallback = 'trimmed'
      const segmentLists = bot === undefined
        ? [room?.parts]
        : room !== undefined
          ? [room.segments?.[bot.id]]
          : [threadOfPart(bot, targetId)?.segments, bot.segments]
      for (const list of segmentLists) {
        const stored = list?.find(entry => entry?.sessionId === segment.sessionId)
        if (stored !== undefined) {
          stored.fallback = 'trimmed'
          break
        }
      }
      await rt.save()
      budgeted = deps.applyHandoffBudget(carried, {
        session: budgetSession,
        targetWindowTokens: targetWindow,
        noteBody: deps.noteText(segment) ?? '',
        carry: recoveredUnread,
        held: recoveredHeld,
        maxHistoryTokens: budget + LIST_TOKENS + TOOL_TRAIL_TOKENS,
        pinCurrentTurn: !hasRuntimeLostUnread,
      })
    }
    const text = deps.handoffPackage({
      room: effectiveRoom,
      self: bot === undefined,
      segment,
      lines: budgeted,
      number,
      resume,
      overflow: meta.overflow === true,
      cutoff: meta.cutoff === true,
      runtimeLost: meta.runtimeLost === true,
      toolHistoryRepair: meta.toolHistoryRepair === true,
      failed: meta.failed,
      bare: meta.bare === true,
      folder,
      engine,
      preset: meta.preset === true,
    })
    freshParts.set(targetId, estimateTokens(text))
    const recoveredJob = {
      ...(meta.info !== undefined ? { info: meta.info } : {}),
      ...(Array.isArray(meta.joined) && meta.joined.length > 0 ? { joined: meta.joined } : {}),
      ...(meta.resumeOrigin !== undefined ? { resumeOrigin: meta.resumeOrigin } : {}),
    }
    followupPartInput(fresh, createUserMessage({
      content: [{ type: 'text', text }],
      source: deps.handoffSource(recoveredJob, resume, { from: oldSessionId, omitOrigin: hasRuntimeLostUnread }),
    }), oldSessionId)
    const flushed = await confirmHandoffFlushed(fresh, matchesExistingHandoff, { justQueued: true, onClaimed: noteClaimed })
    if (flushed) clearClaimed()
    return flushed
  }

  function planPendingHandoffs(pendingHandoffs) {
    const batches = []
    let current = []
    let currentPrimaryEx
    for (const entry of pendingHandoffs) {
      if (entry.sourceCorrupt === true) {
        // A corrupt part can only be settled by a receipt for its own exchange.
        if (current.length > 0) batches.push(current)
        batches.push([entry])
        current = []
        currentPrimaryEx = undefined
        continue
      }
      const ex = entry.owner.handoffMeta?.info?.exchangeId
      if (ex !== undefined && currentPrimaryEx !== undefined && ex !== currentPrimaryEx) {
        batches.push(current)
        current = [entry]
        currentPrimaryEx = ex
      } else {
        current.push(entry)
        if (ex !== undefined) currentPrimaryEx = ex
      }
    }
    if (current.length > 0) batches.push(current)

    return batches.map((entries) => {
      const newest = entries[entries.length - 1]
      const newestMeta = newest.owner.handoffMeta ?? {}
      let resumedEntry
      let resume = false
      let overflow = false
      let cutoff = false
      let runtimeLost = false
      let runtimeLostHasUnread = false
      let toolHistoryRepair = false
      let folder = newestMeta.folder === true
      let engine = newestMeta.engine === true
      let preset = newestMeta.preset === true
      let bare = newestMeta.bare === true
      let failed = newestMeta.failed
      let primaryInfo
      let resumeOrigin
      const joined = []
      const seenJoined = new Set()
      for (const entry of entries) {
        const meta = entry.owner.handoffMeta ?? {}
        const hasResume = meta.resume === true || meta.overflow === true || meta.runtimeLost === true || meta.info !== undefined || (Array.isArray(meta.joined) && meta.joined.length > 0)
        if (hasResume) resumedEntry = entry
        if (meta.resume === true) resume = true
        if (meta.overflow === true) overflow = true
        if (meta.cutoff === true) cutoff = true
        if (meta.runtimeLost === true) runtimeLost = true
        if (meta.runtimeLostHasUnread === true) runtimeLostHasUnread = true
        if (meta.toolHistoryRepair === true || entry.owner.toolHistoryRepair === true) toolHistoryRepair = true
        if (meta.folder === true) folder = true
        if (meta.engine === true) engine = true
        if (meta.preset === true) preset = true
        if (meta.failed !== undefined) failed = meta.failed
        if (meta.info !== undefined) primaryInfo = meta.info
        if (meta.resumeOrigin !== undefined) resumeOrigin = meta.resumeOrigin
        if (Array.isArray(meta.joined)) {
          for (const item of meta.joined) {
            const ex = item?.info?.exchangeId
            if (ex !== undefined && seenJoined.has(ex)) continue
            if (ex !== undefined) seenJoined.add(ex)
            joined.push(item)
          }
        }
      }
      if (resumedEntry !== undefined && resumedEntry !== newest && resumedEntry.owner.handoffMeta?.bare === true) {
        bare = true
      }
      const mergedMeta = {
        resume,
        overflow,
        cutoff,
        runtimeLost,
        ...(toolHistoryRepair ? { toolHistoryRepair: true } : {}),
        ...(runtimeLostHasUnread ? { runtimeLostHasUnread: true } : {}),
        folder,
        engine,
        preset,
        bare,
        ...(failed !== undefined ? { failed } : {}),
        ...(primaryInfo !== undefined ? { info: primaryInfo } : {}),
        ...(joined.length > 0 ? { joined } : {}),
        ...(resumeOrigin !== undefined ? { resumeOrigin } : {}),
      }
      return { entries, newest, resumedEntry, mergedMeta }
    })
  }

  async function hasHeldPartDelivery(target, work) {
    if (!work.activeDeliveryKey) return 'absent'
    const timeoutMs = Math.max(1, Number(rt.dispatchActivationTimeoutMs) || 30_000)
    const isCoordSourceKind = (source) => source?.kind === SOURCE_KIND
      || (source?.kind === REPLY_KIND && source.coordDirectContinuation === true)
    const matchesSource = (source) => source != null
      && (source.kind === undefined || isCoordSourceKind(source))
      && source.coordWorkId === work.workId
      && (source.idempotencyKey === work.activeDeliveryKey || source.coordDeliveryKey === work.activeDeliveryKey)
      && source.coordClaimToken === work.claimToken
    const matches = (msg) => isCoordSourceKind(msg?.source) && matchesSource(msg.source)
    const readColdInbox = async (sid, options) => {
      let timer
      try {
        return await Promise.race([
          rt.readSessionInbox(sid, options),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Object.assign(
              new Error(`Earlier part inbox read for ${sid} did not finish within ${timeoutMs}ms`),
              { code: 'session/activation-timeout', sessionId: sid, timeoutMs },
            )), timeoutMs)
          }),
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    let unknown = false
    for (const [sid, owner] of Object.entries(state.switching ?? {})) {
      if (sid === target || owner.missing || owner.contentBlocked || isCleanupOnlySwitching(owner) || threadTargetOf(sid, owner) !== target) continue
      if (owner.handoffPending === true) {
        const meta = owner.handoffMeta
        if (matchesSource(meta?.info)) return 'found'
        if (Array.isArray(meta?.joined) && meta.joined.some(item => matchesSource(item) || matchesSource(item?.info))) {
          return 'found'
        }
      }
      if (owner.sourceCorrupt === true) {
        unknown = true
        continue
      }
      const stalled = owner.stalled === true
      let coldVerified = false
      if (typeof rt.readSessionInbox === 'function') {
        let inbox
        try {
          inbox = await readColdInbox(sid, stalled ? { allowHydration: false } : undefined)
        } catch {
          unknown = true
          continue
        }
        if (inbox === undefined) {
          unknown = true
          continue
        }
        if ([...(inbox.nextStep ?? []), ...(inbox.nextTurn ?? [])].some(matches)) return 'found'
        coldVerified = inbox.inboxPresent === true
        if (coldVerified) {
          if (stalled && owner.runtimeLost === true) unknown = true
          continue
        }
      }
      if (stalled) {
        const liveAgent = ctx.get?.('agents')?.get?.(sid)
        if (liveAgent !== undefined) {
          if ([...(liveAgent.inbox?.nextStep ?? []), ...(liveAgent.inbox?.nextTurn ?? [])].some(matches)) return 'found'
          if (owner.runtimeLost === true) unknown = true
          continue
        }
        // Never activate/wake a cold stalled source session or silently report it absent.
        unknown = true
        continue
      }
      let agent
      try {
        agent = await rt.resolveAgent(sid, { activationTimeoutMs: timeoutMs, activationCancelTimeoutMs: partActivationOptions().activationCancelTimeoutMs })
      } catch {
        unknown = true
        continue
      }
      if ([...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(matches)) return 'found'
    }
    return unknown ? 'unknown' : 'absent'
  }

  function heldBackKeyOf(sessionId, owner) {
    if (owner?.botId !== undefined) {
      const bot = rt.botOf(owner.botId)
      const thread = threadOfPart(bot, sessionId)
      if (thread?.thread === 'task') {
        const live = threadCurrentOfPart(bot, sessionId)
        if (live !== undefined || (owner.next !== undefined && rt.taskOwners?.has(owner.next))) {
          return taskAddress(thread.taskId) ?? `task:${thread.taskId}`
        }
        return owner.roomId !== undefined
          ? `room:${owner.roomId}`
          : (foregroundAddress(owner.botId) ?? `dm:${owner.botId}`)
      }
      if (owner.roomId !== undefined) return roomMemberAddress(owner.roomId, owner.botId) ?? `room:${owner.roomId}:${owner.botId}`
      if (thread?.thread === 'current') return foregroundAddress(owner.botId) ?? `dm:${owner.botId}`
      if (owner.next !== undefined) {
        const taskOwner = rt.taskOwners?.get(owner.next)
        if (taskOwner?.taskId !== undefined) return taskAddress(taskOwner.taskId) ?? `task:${taskOwner.taskId}`
        if (rt.chatOwners?.has(owner.next)) return foregroundAddress(owner.botId) ?? `dm:${owner.botId}`
      }
      return foregroundAddress(owner.botId) ?? `dm:${owner.botId}`
    }
    if (owner?.roomId !== undefined) return `room:${owner.roomId}`
    return `session:${sessionId}`
  }

  function heldBackUnitsFor(key, { includeStalled = false } = {}) {
    // Inside one conversation there is at most one live successor, so its recovery
    // units are serialized by the caller. Independent conversations use other keys.
    const units = []
    const targets = new Map()
    for (const [sessionId, owner] of Object.entries(state.switching ?? {})) {
      if (!includeStalled && isSwitchingStalled(owner)) continue
      if (heldBackKeyOf(sessionId, owner) !== key) continue
      const target = threadTargetOf(sessionId, owner)
      if (target === sessionId) {
        units.push({ kind: 'same', key, sessionId, sources: [sessionId] })
      } else {
        let unit = targets.get(target)
        if (unit === undefined) {
          unit = { kind: 'target', key, target, sources: [] }
          targets.set(target, unit)
        }
        unit.sources.push(sessionId)
      }
    }
    units.push(...targets.values())
    return units
  }

  async function runHeldBackUnitsPass(key, run, { handoffKeys, wokeSessions }) {
    run.again = false
    const includeStalled = run.retryStalled === true
    run.retryStalled = false
    const units = heldBackUnitsFor(key, { includeStalled })
    let failure
    for (const unit of units) {
      try {
        const drift = await handOnHeld(unit, { retryStalled: includeStalled })
        if (drift?.driftedSameKey === true) run.again = true
        for (const nextKey of drift?.driftedKeys ?? []) {
          if (nextKey !== key) handoffKeys.add(nextKey)
        }
        for (const sid of drift?.wokeSessions ?? []) wokeSessions.add(sid)
      } catch (error) {
        failure ??= error
      }
    }
    if (failure !== undefined) throw failure
  }

  function runHeldBackKey(key, { retryStalled = false } = {}) {
    let run = heldBackRuns.get(key)
    if (run !== undefined) {
      run.again = true
      if (retryStalled) run.retryStalled = true
      return run.promise
    }
    run = { again: false, retryStalled, promise: undefined }
    heldBackRuns.set(key, run)
    const handoffKeys = new Set()
    const wokeSessions = new Set()
    run.promise = (async () => {
      try {
        do {
          await runHeldBackUnitsPass(key, run, { handoffKeys, wokeSessions })
        } while (run.again)
      } finally {
        if (heldBackRuns.get(key) === run) heldBackRuns.delete(key)
      }
      if (handoffKeys.size > 0) {
        const nextRuns = [...handoffKeys].map(nextKey => runHeldBackKey(nextKey, { retryStalled }))
        if (nextRuns.length === 1) {
          const child = await nextRuns[0]
          for (const sid of child?.wokeSessions ?? []) wokeSessions.add(sid)
        } else {
          const settled = await Promise.allSettled(nextRuns)
          for (const res of settled) {
            if (res.status === 'fulfilled') {
              for (const sid of res.value?.wokeSessions ?? []) wokeSessions.add(sid)
            }
          }
          const failed = settled.find(result => result.status === 'rejected')
          if (failed !== undefined) throw failed.reason
        }
      }
      return { wokeSessions }
    })()
    return run.promise
  }

  function heldBack({ keys: filterKeys, retryStalled = false } = {}) {
    const keys = new Set()
    for (const [sessionId, owner] of Object.entries(state.switching ?? {})) {
      if (!retryStalled && isSwitchingStalled(owner)) continue
      const key = heldBackKeyOf(sessionId, owner)
      if (filterKeys !== undefined && !filterKeys.has(key)) continue
      keys.add(key)
    }
    const runs = [...keys].map(key => runHeldBackKey(key, { retryStalled }))
    if (runs.length === 0) return Promise.resolve({ wokeSessions: new Set() })
    if (runs.length === 1) return runs[0]
    return Promise.allSettled(runs).then((settled) => {
      const wokeSessions = new Set()
      for (const res of settled) {
        if (res.status === 'fulfilled') {
          for (const sid of res.value?.wokeSessions ?? []) wokeSessions.add(sid)
        }
      }
      const failed = settled.find(result => result.status === 'rejected')
      if (failed !== undefined) throw failed.reason
      return { wokeSessions }
    })
  }

  function partOrderIndex(sessionId, owner, target, insertionIndex) {
    const bot = owner.botId === undefined ? undefined : rt.botOf(owner.botId)
    const parts = bot === undefined ? deps.partsOf(undefined, owner.roomId)
      : owner.roomId !== undefined ? deps.partsOf(bot.id, owner.roomId)
        : deps.partsOfThread(bot.id, target)
    const idx = parts.findIndex(part => part?.sessionId === sessionId)
    return idx !== -1 ? idx : -1e9 + insertionIndex
  }

  const isSessionAlreadyArchived = (sessionId, error) => {
    try {
      const archived = ctx.workspaceRegistry?.archivedSessionIds
      if (typeof archived?.has === 'function' && archived.has(sessionId)) return true
      if (Array.isArray(archived) && archived.includes(sessionId)) return true
    } catch {}
    const text = `${error?.code ?? ''} ${error?.message ?? error ?? ''}`
    return /already(?: been)? archived|session_already_archived/i.test(text)
  }

  const isSessionArchiveTerminal = (sessionId, error) => (
    isSessionAlreadyArchived(sessionId, error)
    || error?.name === 'WorkspaceUnknownSessionError'
    || isMissingSessionError(error)
  )

  const sessionHeldByTeam = (sessionId) => {
    for (const bot of Object.values(state.bots ?? {})) {
      if (bot?.sessionId === sessionId) return true
      if ((bot?.segments ?? []).some(segment => segment?.sessionId === sessionId)) return true
      for (const task of bot?.tasks ?? []) {
        if (task?.sessionId === sessionId) return true
        if ((task?.segments ?? []).some(segment => segment?.sessionId === sessionId)) return true
      }
    }
    for (const room of Object.values(state.rooms ?? {})) {
      if (room?.sessionId === sessionId) return true
      if (Object.values(room?.sessions ?? {}).includes(sessionId)) return true
      if ((room?.parts ?? []).some(segment => segment?.sessionId === sessionId)) return true
      for (const segments of Object.values(room?.segments ?? {})) {
        if ((segments ?? []).some(segment => segment?.sessionId === sessionId)) return true
      }
    }
    return false
  }

  async function retireOrphanFresh(sessionId, owner, { onError } = {}) {
    const freshId = owner?.freshId
    if (typeof freshId !== 'string' || freshId === '' || freshId === sessionId) return false
    if (sessionHeldByTeam(freshId)) {
      delete owner.freshId
      return false
    }
    try {
      await ctx.workspaceRegistry.archiveSession(freshId, { stopActivity: true })
      delete owner.freshId
      return false
    } catch (error) {
      if (isSessionArchiveTerminal(freshId, error)) {
        delete owner.freshId
        return false
      }
      onError?.(error)
      rt.warn('ds-bot: orphan fresh part %s of %s was not archived: %s', freshId, sessionId, error)
      return true
    }
  }

  async function cleanupSwitchingEntry(sessionId, owner, cleanupTarget) {
    activeHeldSources.add(sessionId)
    try {
      if (owner.orphanOnly === true || cleanupTarget === sessionId) {
        let orphanError
        const orphanPending = await retireOrphanFresh(sessionId, owner, { onError: (err) => { orphanError = err } })
        if (!orphanPending) {
          if (owner.missing === true) {
            rt.forgetLocalAgentSession?.(sessionId)
            rt.releaseSession?.(sessionId, { reason: 'part-switched' })
          }
          switchFailures.delete(sessionId)
          delete state.switching[sessionId]
          clearPartSwitchBlock(owner)
          await rt.save()
          return { retryNeeded: false, unloaded: false }
        }
        const { stalled: orphanStalled } = recordSwitchingFailure(sessionId, owner, orphanError ?? new Error('orphan fresh part archive failed'), { surfaceOnStall: false })
        await rt.save().catch(() => {})
        return { retryNeeded: !orphanStalled, unloaded: false }
      }
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
      } catch (archiveError) {
        if (!isSessionArchiveTerminal(sessionId, archiveError)) throw archiveError
      }
      rt.forgetLocalAgentSession?.(sessionId)
      rt.releaseSession?.(sessionId, { reason: 'group-new-part' })
      switchFailures.delete(sessionId)
      delete state.switching[sessionId]
      await rt.save()
      return { retryNeeded: false, unloaded: false }
    } catch (error) {
      if (unloaded(error)) return { retryNeeded: false, unloaded: true }
      const { stalled: cleanupStalled } = recordSwitchingFailure(sessionId, owner, error, { surfaceOnStall: false })
      await rt.save().catch(() => {})
      rt.warn('ds-bot: retired group part %s was not archived yet: %s', sessionId, error)
      return { retryNeeded: !cleanupStalled, unloaded: false }
    } finally {
      activeHeldSources.delete(sessionId)
    }
  }

  async function settleSamePartSwitching(sessionId, owner, { retryStalled, wokeSessions }) {
    activeHeldSources.add(sessionId)
    try {
      const hadFresh = owner.freshId !== undefined
      let orphanError
      const orphanPending = await retireOrphanFresh(sessionId, owner, { onError: (err) => { orphanError = err } })
      let wokeNow = false
      let sourceMissing = false
      if (owner.contentBlocked !== true && owner.woken !== true && owner.missing !== true) {
        let agent
        let sourceArchived = false
        try {
          agent = await rt.resolveAgent(sessionId, partActivationOptions())
        } catch (error) {
          if (!isMissingSessionError(error)) throw error
          sourceMissing = true
          sourceArchived = error?.archived === true
        }
        if (sourceMissing) {
          rt.warn('ds-bot: retiring %s switching part %s without wake', sourceArchived ? 'archived' : 'missing', sessionId)
          if (orphanPending) {
            owner.missing = true
            owner.woken = true
            wokeNow = true
          }
        } else {
          if (switches.has(sessionId) || (!retryStalled && (isSwitchingStalled(owner) || isSwitchingStalled(state.switching?.[sessionId])))) {
            return { retryNeeded: false, unloaded: false }
          }
          if (owner.toolHistoryRepair === true) {
            const pending = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
            const currentTurn = Math.max(deps.lastTurnEnd(agent)?.data?.turn ?? 0, rt.live?.get(sessionId)?.turn ?? 0)
            armToolHistoryRecovery(sessionId, { minReleaseTurn: currentTurn + 1, messages: pending })
          }
          if (wake(agent)) wokeSessions.add(sessionId)
          if (orphanPending) {
            owner.woken = true
            wokeNow = true
          }
        }
      }
      if (!orphanPending) {
        if (owner.missing === true || sourceMissing) {
          rt.forgetLocalAgentSession?.(sessionId)
          rt.releaseSession?.(sessionId, { reason: 'part-switched' })
        }
        switchFailures.delete(sessionId)
        delete state.switching[sessionId]
        clearPartSwitchBlock(owner)
        await rt.save()
        return { retryNeeded: false, unloaded: false }
      }
      const { stalled } = recordSwitchingFailure(sessionId, owner, orphanError ?? new Error('orphan fresh part archive failed'), { surfaceOnStall: false })
      if (stalled && (owner.woken === true || owner.contentBlocked === true || owner.missing === true)) {
        owner.orphanOnly = true
        clearPartSwitchBlock(owner)
      }
      if ((hadFresh && owner.freshId === undefined) || wokeNow || orphanPending) {
        await rt.save().catch(() => {})
      }
      return { retryNeeded: !stalled, unloaded: false }
    } catch (error) {
      if (unloaded(error)) return { retryNeeded: false, unloaded: true }
      const { stalled } = recordSwitchingFailure(sessionId, owner, error, { surfaceOnStall: true, currentSessionId: sessionId })
      await rt.save().catch(() => {})
      rt.warn('ds-bot: input kept in part %s was not handed on: %s', sessionId, error)
      return { retryNeeded: !stalled, unloaded: false }
    } finally {
      activeHeldSources.delete(sessionId)
    }
  }

  async function deriveObservedColdUnread(entry, observedEvents) {
    const sessionMod = await import('@deepseek-ai/dsh-session')
    let foldSurface = sessionMod.foldSurface
    if (typeof foldSurface !== 'function') {
      try { foldSurface = (await import('@deepseek-ai/dsh-session-store')).foldSurface } catch {}
    }
    if (typeof foldSurface !== 'function' || typeof sessionMod.deriveEventMessage !== 'function') {
      return { unreadable: true }
    }
    const surface = foldSurface(observedEvents, ctx.get?.('sessions')?.messageProjections ?? [])
    const derived = []
    for (const seq of surface.nodes) {
      const msg = sessionMod.deriveEventMessage(observedEvents[seq], surface.projectedMessages)
      if (msg !== null) derived.push(msg)
    }
    const unread = deps.unreadRequestsForRuntimeLost(
      { deriveMessages: () => derived },
      entry.sessionId,
      entry.owner.runtimeLostContext ?? {},
      { markOriginSent: false },
    )
    return { unreadable: false, unread }
  }

  async function readColdRuntimeLostUnread(entry, coldInbox) {
    if (entry.owner.runtimeLost !== true) return { unreadable: false, unread: undefined }
    if (typeof coldInbox.session?.deriveMessages === 'function') {
      const unread = deps.unreadRequestsForRuntimeLost(coldInbox.session, entry.sessionId, entry.owner.runtimeLostContext ?? {}, { markOriginSent: false })
      return { unreadable: false, unread }
    }
    if (typeof rt.inspectSession !== 'function' && typeof rt.observeSession !== 'function') {
      return { unreadable: true }
    }
    try {
      const timeoutSignal = AbortSignal.timeout(Math.max(1, Number(partActivationOptions().activationTimeoutMs) || 30_000))
      if (typeof rt.inspectSession === 'function') {
        const inspected = await rt.inspectSession(
          entry.sessionId,
          session => deps.unreadRequestsForRuntimeLost(session, entry.sessionId, entry.owner.runtimeLostContext ?? {}, { markOriginSent: false }),
          timeoutSignal,
        )
        if (inspected?.ok === true) return { unreadable: false, unread: inspected.value }
      }
      if (typeof rt.observeSession !== 'function') return { unreadable: true }
      const observedEvents = await rt.observeSession(
        entry.sessionId,
        obs => (Array.isArray(obs?.events) ? [...obs.events] : undefined),
        { projectionMode: 'none', signal: timeoutSignal },
      )
      if (!Array.isArray(observedEvents)) return { unreadable: true }
      return await deriveObservedColdUnread(entry, observedEvents)
    } catch {
      return { unreadable: true }
    }
  }

  async function readColdInboxWithTimeout(sessionId) {
    if (typeof rt.readSessionInbox !== 'function') return { coldFailed: false, coldInbox: undefined }
    const coldTimeoutMs = Math.max(1, Number(partActivationOptions().activationTimeoutMs) || 30_000)
    let timer
    try {
      const coldInbox = await Promise.race([
        rt.readSessionInbox(sessionId, { allowHydration: false }),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(Object.assign(
            new Error(`Cold inbox read for ${sessionId} did not finish within ${coldTimeoutMs}ms`),
            { code: 'session/activation-timeout', sessionId, timeoutMs: coldTimeoutMs },
          )), coldTimeoutMs)
        }),
      ])
      return { coldFailed: false, coldInbox }
    } catch {
      return { coldFailed: true, coldInbox: undefined }
    } finally {
      clearTimeout(timer)
    }
  }

  async function resolveMissingHeldSource(entry, error, { retryStalled, isEntryStalled }) {
    const { coldFailed, coldInbox } = await readColdInboxWithTimeout(entry.sessionId)
    if (coldFailed) return { resolved: false, blocked: false }
    if (coldInbox === undefined) {
      if (error?.archived === true) return { resolved: false, blocked: false }
      entry.sourceMissing = true
      entry.held = []
      return { resolved: true, blocked: false }
    }
    if (coldInbox.live === true && coldInbox.agent !== undefined) {
      if (switches.has(entry.sessionId)) {
        entry.active = true
        return { resolved: true, blocked: true }
      }
      if (!retryStalled && isEntryStalled(entry)) return { resolved: true, blocked: true }
      entry.agent = coldInbox.agent
      entry.held = [...coldInbox.nextStep, ...coldInbox.nextTurn]
      return { resolved: true, blocked: false }
    }
    if (coldInbox.inboxPresent !== true) return { resolved: false, blocked: false }
    const { unreadable, unread } = await readColdRuntimeLostUnread(entry, coldInbox)
    if (unreadable) return { resolved: false, blocked: false }
    if (switches.has(entry.sessionId)) {
      entry.active = true
      return { resolved: true, blocked: true }
    }
    if (!retryStalled && isEntryStalled(entry)) return { resolved: true, blocked: true }
    entry.sourceArchived = true
    entry.held = [...(coldInbox.nextStep ?? []), ...(coldInbox.nextTurn ?? [])]
    if (unread !== undefined) entry.coldRuntimeLostUnread = unread
    return { resolved: true, blocked: false }
  }

  async function resolveHeldSourceEntry(entry, { target, retryStalled, isEntryStalled }) {
    if (!retryStalled && isEntryStalled(entry)) return { blocked: true, retryNeeded: false, unloaded: false }
    if (switches.has(entry.sessionId) || activeHeldSources.has(entry.sessionId)) {
      entry.active = true
      return { blocked: true, retryNeeded: activeHeldSources.has(entry.sessionId), unloaded: false }
    }
    if (entry.owner.missing === true || entry.owner.contentBlocked === true || entry.owner.sourceCorrupt === true) {
      entry.held = []
      return { blocked: false, retryNeeded: false, unloaded: false }
    }
    try {
      const agent = await rt.resolveAgent(entry.sessionId, partActivationOptions())
      if (switches.has(entry.sessionId)) {
        entry.active = true
        return { blocked: true, retryNeeded: false, unloaded: false }
      }
      if (!retryStalled && isEntryStalled(entry)) return { blocked: true, retryNeeded: false, unloaded: false }
      entry.agent = agent
      entry.held = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
      return { blocked: false, retryNeeded: false, unloaded: false }
    } catch (error) {
      if (entry.owner.handoffPending === true
        && (error?.code === 'SESSION_QUERY_CORRUPT_SESSION' || rt.isCorruptSessionError?.(error))) {
        entry.sourceCorrupt = true
        entry.held = []
        return { blocked: false, retryNeeded: false, unloaded: false }
      }
      if (isMissingSessionError(error)) {
        const cold = await resolveMissingHeldSource(entry, error, { retryStalled, isEntryStalled })
        if (cold.resolved) return { blocked: cold.blocked, retryNeeded: false, unloaded: false }
      }
      if (unloaded(error)) return { blocked: true, retryNeeded: false, unloaded: true }
      entry.error = error
      const { stalled } = recordSwitchingFailure(entry.sessionId, entry.owner, error, { surfaceOnStall: true, currentSessionId: target })
      await rt.save().catch(() => {})
      rt.warn('ds-bot: input kept in part %s was not handed on: %s', entry.sessionId, error)
      return { blocked: true, retryNeeded: !stalled, unloaded: false }
    }
  }

  async function deliverPendingHandoffsForTarget(ready, target, { retryStalled, wokeSessions }) {
    const pendingHandoffs = ready.filter(entry => entry.owner.handoffPending === true)
    if (pendingHandoffs.length === 0) return { ready, retryNeeded: false }
    let remaining = ready
    let retryNeeded = false
    for (const { entries, newest, resumedEntry, mergedMeta } of planPendingHandoffs(pendingHandoffs)) {
      if (!retryStalled && isSamePartStalledSwitch(target)) return { ready: [], retryNeeded }
      if (switches.has(target) || entries.some(entry => threadTargetOf(entry.sessionId, entry.owner) !== target)) {
        return { ready: [], retryNeeded: true }
      }
      const delivered = await ensureHandoffDelivered(newest.sessionId, newest.owner, target, {
        metaOverride: mergedMeta,
        fallbackSessionId: resumedEntry?.sessionId,
        entries,
      })
      if (!delivered) {
        const reason = newest.sourceCorrupt === true
          ? new Error('Source part is corrupt and no durable handoff receipt was found on the new part')
          : new Error('Handoff package could not be confirmed durable on the new part')
        let anyUnstalled = false
        for (const entry of entries) {
          const { stalled } = recordSwitchingFailure(entry.sessionId, entry.owner, reason, { surfaceOnStall: true, currentSessionId: target })
          if (!stalled) anyUnstalled = true
        }
        if (anyUnstalled) retryNeeded = true
        await rt.save().catch(() => {})
        if (newest.sourceCorrupt === true) {
          remaining = remaining.slice(remaining.indexOf(newest) + 1)
          continue
        }
        return { ready: [], retryNeeded }
      }
      if (resumesPartSwitch(mergedMeta)) wokeSessions.add(target)
      for (const entry of entries) {
        if (entry.sourceCorrupt === true) {
          entry.owner.sourceCorrupt = true
          entry.owner.woken = true
          rt.warn('ds-bot: handoff from corrupt part %s is saved on %s; any remaining input on the old part could not be recovered',
            entry.sessionId, target)
        }
        delete entry.owner.handoffPending
        delete entry.owner.handoffMeta
      }
      await rt.save()
    }
    if (remaining.length === 0) return { ready: [], retryNeeded }
    if (!retryStalled && isSamePartStalledSwitch(target)) return { ready: [], retryNeeded }
    if (switches.has(target) || remaining.some(entry => threadTargetOf(entry.sessionId, entry.owner) !== target)) {
      return { ready: [], retryNeeded: true }
    }
    return { ready: remaining, retryNeeded }
  }

  function collectForwardableHeldMessages(ready) {
    const latestTransferPart = new Map()
    const latestExchangePart = new Map()
    for (let i = 0; i < ready.length; i += 1) {
      for (const msg of ready[i].held) {
        const key = transferKeyOf(msg)
        if (key !== undefined) latestTransferPart.set(key, i)
        const ex = msg.source?.exchangeId
        if (ex !== undefined && msg.source?.handoff !== true && textOf(msg.content) !== PAUSE_NOTE) {
          latestExchangePart.set(ex, i)
        }
      }
    }
    const toForward = []
    const heldOrigins = new Map()
    for (let i = 0; i < ready.length; i += 1) {
      const entry = ready[i]
      if (entry.owner.runtimeLost === true) {
        const unreadList = entry.agent?.session !== undefined
          ? deps.unreadRequestsForRuntimeLost(entry.agent.session, entry.sessionId, entry.owner.runtimeLostContext ?? {})
          : (entry.coldRuntimeLostUnread ?? [])
        for (const unread of unreadList) toForward.push(unread)
      }
      for (const msg of entry.held) {
        const explicitTransfer = msg.source?.transferId
        const key = transferKeyOf(msg)
        const ex = msg.source?.exchangeId
        const superseded = (key !== undefined && latestTransferPart.get(key) > i)
          || (explicitTransfer === undefined && ex !== undefined && latestExchangePart.get(ex) > i)
        if (!superseded) {
          heldOrigins.set(msg, entry.sessionId)
          toForward.push(msg)
        }
      }
    }
    return { toForward, heldOrigins }
  }

  async function finalizeSettledHeldSource({ sessionId, owner, sourceMissing, sourceArchived }, target, { retryStalled }) {
    try {
      const liveTarget = threadTargetOf(sessionId, owner)
      if (switches.has(target)) return { retryNeeded: true, unloaded: false }
      if (!retryStalled && isSamePartStalledSwitch(liveTarget)) return { retryNeeded: false, unloaded: false }
      if (liveTarget !== target) return { retryNeeded: true, unloaded: false }
      if (owner.missing === true || sourceMissing === true || sourceArchived === true) {
        const hasBotOwner = rt.botOf(owner.botId) !== undefined
        const hasRoomRelayOwner = owner.botId === undefined && owner.roomId !== undefined && rt.roomOf?.(owner.roomId) !== undefined
        if (target !== undefined && hasBotOwner) {
          await rt.moveSilentNotes?.(sessionId, target, { awaitFlush: true, rethrow: true })
        }
        if (target !== undefined && (hasBotOwner || hasRoomRelayOwner)) {
          await rt.moveSchedules?.(sessionId, target, { resolveTarget: () => threadTargetOf(sessionId, owner) })
        }
        if (sourceMissing === true && owner.missing !== true) {
          rt.warn('ds-bot: settled switching part %s whose source session is missing; moved to %s', sessionId, target)
        }
        rt.forgetLocalAgentSession?.(sessionId)
        rt.releaseSession?.(sessionId, { reason: 'part-switched' })
        switchFailures.delete(sessionId)
        delete state.switching[sessionId]
        clearPartSwitchBlock(owner)
        await rt.save()
        return { retryNeeded: false, unloaded: false }
      }
      if (owner.contentBlocked !== true) await rt.moveSilentNotes?.(sessionId, target, { awaitFlush: true, rethrow: true })
      const finishMove = await rt.moveSchedules?.(sessionId, target, {
        stopActivity: true,
        resolveTarget: () => threadTargetOf(sessionId, owner),
      })
      try {
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
          .then(() => {
            finishMove?.()
            rt.forgetLocalAgentSession?.(sessionId)
            rt.releaseSession?.(sessionId, { reason: 'part-switched' })
          })
          .catch(error => {
            if (!isSessionArchiveTerminal(sessionId, error)) throw error
            finishMove?.()
            rt.forgetLocalAgentSession?.(sessionId)
            rt.releaseSession?.(sessionId, { reason: 'part-switched' })
          })
      } catch (archiveError) {
        owner.archiveOnly = true
        clearPartSwitchBlock(owner)
        throw archiveError
      }
      switchFailures.delete(sessionId)
      delete state.switching[sessionId]
      clearPartSwitchBlock(owner)
      await rt.save()
      return { retryNeeded: false, unloaded: false }
    } catch (error) {
      if (unloaded(error)) return { retryNeeded: false, unloaded: true }
      if (error?.code === 'schedule/pending') {
        noteInfo('ds-bot: keeping earlier part %s until schedules attach', sessionId)
        return { retryNeeded: false, unloaded: false }
      }
      const { stalled } = recordSwitchingFailure(sessionId, owner, error, {
        surfaceOnStall: !isCleanupOnlySwitching(owner),
        currentSessionId: target,
      })
      await rt.save().catch(() => {})
      rt.warn('ds-bot: input kept in part %s was not handed on: %s', sessionId, error)
      return { retryNeeded: !stalled, unloaded: false }
    }
  }

  async function processHeldTargetGroup(target, group, { unit, retryStalled, isEntryStalled, wokeSessions }) {
    if (!retryStalled && isSamePartStalledSwitch(target)) return { retryNeeded: false, unloaded: false }
    group.sort((a, b) => a.order - b.order)
    let retryNeeded = false
    let blockedIdx = -1
    let stalledBarrierIdx = -1
    if (!retryStalled) {
      for (let i = group.length - 1; i >= 0; i -= 1) {
        if (isEntryStalled(group[i])) {
          stalledBarrierIdx = i
          blockedIdx = i
          break
        }
      }
    }
    for (let i = stalledBarrierIdx + 1; i < group.length; i += 1) {
      const res = await resolveHeldSourceEntry(group[i], { target, retryStalled, isEntryStalled })
      if (res.unloaded) return { retryNeeded, unloaded: true }
      if (res.retryNeeded) retryNeeded = true
      if (res.blocked) blockedIdx = i
    }
    if (!retryStalled) {
      for (let i = group.length - 1; i > blockedIdx; i -= 1) {
        if (isEntryStalled(group[i])) {
          blockedIdx = i
          break
        }
      }
    }
    const blockerStalled = blockedIdx !== -1 && isEntryStalled(group[blockedIdx])
    if (blockedIdx !== -1 && !blockerStalled && group.slice(stalledBarrierIdx + 1, blockedIdx).some(entry => !entry.active && entry.error === undefined && !isEntryStalled(entry))) {
      retryNeeded = true
    }
    let ready = group.slice(blockedIdx + 1)
    if (ready.length === 0) return { retryNeeded, unloaded: false }
    if (!retryStalled && isSamePartStalledSwitch(target)) return { retryNeeded, unloaded: false }
    if (switches.has(target)
      || ready.some(entry => activeHeldSources.has(entry.sessionId)
        || (unit?.key !== undefined && heldBackKeyOf(entry.sessionId, entry.owner) !== unit.key)
        || threadTargetOf(entry.sessionId, entry.owner) !== target)) {
      return { retryNeeded: true, unloaded: false }
    }

    const locked = ready
    for (const entry of locked) activeHeldSources.add(entry.sessionId)
    try {
      const repairOwners = ready.filter(entry => entry.owner.toolHistoryRepair === true || entry.owner.handoffMeta?.toolHistoryRepair === true)
      const isToolHistoryRepair = toolHistoryRecovered.has(target) || repairOwners.length > 0
      if (repairOwners.length > 0) {
        const minReleaseTurn = repairOwners.reduce(
          (maxTurn, entry) => Math.max(maxTurn, minReleaseTurnForSwitchingOwner(entry.owner, target)),
          1,
        )
        armToolHistoryRecovery(target, { minReleaseTurn })
      }
      const handoffRes = await deliverPendingHandoffsForTarget(ready, target, { retryStalled, wokeSessions })
      if (handoffRes.retryNeeded) retryNeeded = true
      ready = handoffRes.ready
      if (ready.length === 0) return { retryNeeded, unloaded: false }

      const { toForward, heldOrigins } = collectForwardableHeldMessages(ready)
      if (isToolHistoryRepair) registerToolHistoryRecoveryMessages(target, toForward)
      await forward(ready[ready.length - 1].owner, toForward, target, { recordToolHistoryRecovery: isToolHistoryRepair, heldOrigins })
      if (toForward.some(msg => !isSilentRelay(msg) && isWakingSource(msg.source))) {
        wokeSessions.add(target)
      }
      for (const { agent, held, owner } of ready) {
        if (agent !== undefined) removeForMove(agent, held)
        delete owner.toolHistoryRepair
        delete owner.toolHistoryMinReleaseTurn
      }
    } catch (error) {
      if (unloaded(error)) return { retryNeeded, unloaded: true }
      let anyUnstalled = false
      for (const entry of ready) {
        const { stalled } = recordSwitchingFailure(entry.sessionId, entry.owner, error, { surfaceOnStall: true, currentSessionId: target })
        if (!stalled) anyUnstalled = true
      }
      if (anyUnstalled) retryNeeded = true
      await rt.save().catch(() => {})
      rt.warn('ds-bot: input kept in parts targeting %s was not handed on: %s', target, error)
      return { retryNeeded, unloaded: false }
    } finally {
      for (const entry of locked) activeHeldSources.delete(entry.sessionId)
    }

    for (const entry of ready) {
      const res = await finalizeSettledHeldSource(entry, target, { retryStalled })
      if (res.unloaded) return { retryNeeded, unloaded: true }
      if (res.retryNeeded) retryNeeded = true
    }
    return { retryNeeded, unloaded: false }
  }

  async function handOnHeld(unit, { retryStalled = false } = {}) {
    await rt.load()
    if (heldBackInactive()) return { driftedKeys: new Set(), driftedSameKey: false, wokeSessions: new Set() }
    let retryNeeded = false
    const driftedKeys = new Set()
    let driftedSameKey = false
    const wokeSessions = new Set()
    const noteSourceDrift = (sid) => {
      const owner = state.switching?.[sid]
      if (owner === undefined) return
      const currentKey = heldBackKeyOf(sid, owner)
      if (unit?.key !== undefined && currentKey !== unit.key) {
        driftedKeys.add(currentKey)
        return
      }
      const currentTarget = threadTargetOf(sid, owner)
      if (
        (unit?.kind === 'same' && currentTarget !== sid)
        || (unit?.kind === 'target' && (currentTarget === sid || currentTarget !== unit.target))
      ) {
        driftedSameKey = true
      }
    }
    for (const sid of unit?.sources ?? []) noteSourceDrift(sid)
    const samePart = []
    const byTarget = new Map()
    let insertionIndex = 0
    for (const [sessionId, owner] of Object.entries(state.switching ?? {})) {
      const stalled = isSwitchingStalled(owner)
      if (isCleanupOnlySwitching(owner)) {
        if (!retryStalled && stalled) continue
        if (unit?.key !== undefined && heldBackKeyOf(sessionId, owner) !== unit.key) continue
        const cleanupTarget = threadTargetOf(sessionId, owner)
        if (unit?.kind === 'same' && sessionId !== unit.sessionId) continue
        if (unit?.kind === 'target' && (cleanupTarget === sessionId || cleanupTarget !== unit.target)) continue
        if (switches.has(sessionId) || activeHeldSources.has(sessionId)) {
          if (activeHeldSources.has(sessionId)) retryNeeded = true
          continue
        }
        const res = await cleanupSwitchingEntry(sessionId, owner, cleanupTarget)
        if (res.unloaded) return { driftedKeys, driftedSameKey, wokeSessions }
        if (res.retryNeeded) retryNeeded = true
        continue
      }
      const target = threadTargetOf(sessionId, owner)
      if (typeof target !== 'string' || target === '') continue
      if (target === sessionId) {
        if (!retryStalled && stalled) continue
        if (unit?.key !== undefined && heldBackKeyOf(sessionId, owner) !== unit.key) continue
        if (unit?.kind === 'same' && sessionId !== unit.sessionId) continue
        if (unit?.kind === 'target') continue
        samePart.push({ sessionId, owner })
        insertionIndex += 1
        continue
      }
      if (unit?.kind === 'same') continue
      if (unit?.kind === 'target' && target !== unit.target) continue
      if (!stalled && unit?.key !== undefined && heldBackKeyOf(sessionId, owner) !== unit.key) continue
      if (stalled && unit?.kind !== 'target' && unit?.key !== undefined && heldBackKeyOf(sessionId, owner) !== unit.key) continue
      let group = byTarget.get(target)
      if (group === undefined) {
        group = []
        byTarget.set(target, group)
      }
      group.push({ sessionId, owner, stalled, order: partOrderIndex(sessionId, owner, target, insertionIndex) })
      insertionIndex += 1
    }

    const isEntryStalled = entry => isSwitchingStalled(entry.owner) || isSwitchingStalled(state.switching?.[entry.sessionId])

    for (const { sessionId, owner } of samePart) {
      if (!retryStalled && (isSwitchingStalled(owner) || isSwitchingStalled(state.switching?.[sessionId]))) continue
      if (switches.has(sessionId) || activeHeldSources.has(sessionId)) {
        if (activeHeldSources.has(sessionId)) retryNeeded = true
        continue
      }
      const res = await settleSamePartSwitching(sessionId, owner, { retryStalled, wokeSessions })
      if (res.unloaded) return { driftedKeys, driftedSameKey, wokeSessions }
      if (res.retryNeeded) retryNeeded = true
    }

    for (const [target, group] of byTarget) {
      const res = await processHeldTargetGroup(target, group, { unit, retryStalled, isEntryStalled, wokeSessions })
      if (res.unloaded) return { driftedKeys, driftedSameKey, wokeSessions }
      if (res.retryNeeded) retryNeeded = true
    }

    if (!retryNeeded) {
      if (!hasActiveSwitchingEntries()) {
        ps.heldRetryCount = 0
        handoffClaimedTargets.clear()
        if (ps.heldRetryTimer !== undefined) {
          clearTimeout(ps.heldRetryTimer)
          ps.heldRetryTimer = undefined
        }
      }
    } else {
      scheduleHeldBackRetry()
    }
    return { driftedKeys, driftedSameKey, wokeSessions }
  }

  function clearPartSwitchBackoff(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return
    roomRetry.delete(sessionId)
    noteFailures.delete(sessionId)
    hardPreStepBackoff.delete(sessionId)
    switchFailures.delete(sessionId)
    if ((partBase.get(sessionId) ?? 0) > 0) partBase.set(sessionId, 0)
  }

  const isTaskSwitchingEntry = (sid, owner) => {
    if (owner?.roomId !== undefined || owner?.botId === undefined) return false
    const bot = rt.botOf(owner.botId)
    if (bot !== undefined && threadOfPart(bot, sid)?.thread === 'task') return true
    if (rt.taskOwners?.has(sid) === true) return true
    if (owner.next !== undefined && rt.taskOwners?.has(owner.next) === true) return true
    return heldBackKeyOf(sid, owner).startsWith('task:')
  }

  async function retryStalledPartSwitches({ botId, roomId, sessionId } = {}) {
    await rt.load()
    if (readOnly()) return { attempted: false, recovered: false, backgroundOnly: false, wokeSession: false }
    const matched = []
    const affectedKeys = new Set()
    for (const [sid, owner] of Object.entries(state.switching ?? {})) {
      if (owner == null || isCleanupOnlySwitching(owner)) continue
      if (botId !== undefined && owner.botId !== botId) continue
      if (roomId !== undefined ? owner.roomId !== roomId : owner.roomId !== undefined) continue
      matched.push([sid, owner])
    }
    if (matched.length === 0) {
      if (typeof sessionId === 'string' && sessionId !== '') clearPartSwitchBackoff(sessionId)
      return { attempted: false, recovered: true, backgroundOnly: false, wokeSession: false }
    }
    const backgroundOnly = roomId === undefined && matched.every(([sid, owner]) => isTaskSwitchingEntry(sid, owner))
    const now = Date.now()
    for (const [sid, owner] of matched) {
      delete owner.stalled
      delete owner.stalledAt
      owner.attempts = 0
      owner.since = now
      delete owner.lastError
      delete owner.lastErrorCode
      clearPartSwitchBackoff(sid)
      affectedKeys.add(heldBackKeyOf(sid, owner))
    }
    if (typeof sessionId === 'string' && sessionId !== '') clearPartSwitchBackoff(sessionId)
    ps.heldRetryCount = 0
    await rt.save()
    let result
    try {
      result = await heldBack({ keys: affectedKeys, retryStalled: true })
    } catch (error) {
      rt.warn('ds-bot: manual retry of stalled part switch failed: %s', error)
    }
    const remaining = Object.entries(state.switching ?? {}).filter(([, owner]) => (
      owner != null
      && !isCleanupOnlySwitching(owner)
      && (botId === undefined || owner.botId === botId)
      && (roomId !== undefined ? owner.roomId === roomId : owner.roomId === undefined)
    ))
    const recovered = remaining.length === 0
    if (recovered) {
      rt.reconcileScheduler?.({ reason: 'part_switch_retried' })
    }
    const liveCurrentSid = roomId !== undefined && botId !== undefined
      ? (rt.roomOf(roomId)?.sessions?.[botId] ?? sessionId)
      : (botId !== undefined ? (rt.chatOf?.(botId) ?? sessionId) : sessionId)
    const wokeForeground = liveCurrentSid !== undefined && result?.wokeSessions?.has(liveCurrentSid) === true
    return {
      attempted: true,
      recovered,
      backgroundOnly,
      wokeSession: wokeForeground,
    }
  }

  const clearAutoSwitchChain = (id, { turn, respectHandoffTurn = false } = {}) => {
    if (typeof id !== 'string' || id === '') return
    const entry = autoSwitchChains.get(id)
    if (entry === undefined) return
    if (respectHandoffTurn && Number.isInteger(entry.minReleaseTurn) && (!Number.isInteger(turn) || turn < entry.minReleaseTurn)) return
    autoSwitchChains.delete(id)
  }

  function startSwitch(agent, { idle = false, resume = false, carry = [], carriedIds, info, joined, overflow = false, contentBlocked = false, blockedRoomSeq: recoveryRoomSeq, manualClean = false, allowStalled = false, runtimeLost = false, toolHistoryRepair = false, failed, bare = false, folder = false, cutoff = false, engine = false, preset = false, hard = overflow || contentBlocked || manualClean || runtimeLost || toolHistoryRepair || folder || engine || cutoff || preset } = {}) {
    const place = placeOf(agent.id)
    if (place === undefined || switches.has(agent.id) || readOnly()) return false
    if (!manualClean && !allowStalled && isStalledSwitchingEntry(agent.id)) return false
    if (idle && !isAgentIdle(agent)) return false
    if (idle && (!hard || manualClean)) {
      const liveSignals = deps.activeWorkSignals(agent)
      const roomActive = manualClean && place.roomId !== undefined && rt.isRoomMemberActive?.(place.roomId, place.botId) === true
      if (liveSignals.hasLiveActivity || roomActive) {
        ctx.logger.info('ds-bot: deferring idle part switch for %s while live activity is active (%s)', agent.id, [...liveSignals.reasons, ...(roomActive ? ['room-active'] : [])].join(', '))
        return false
      }
    }
    const resumeOrigin = resume || place.botId === undefined ? rt.holdImOrigin?.(agent.id) : undefined
    let blockedRoomSeq
    if (contentBlocked && place.roomId !== undefined) {
      blockedRoomSeq = Number.isSafeInteger(recoveryRoomSeq) ? recoveryRoomSeq : rt.roomOf(place.roomId)?.seq
    }
    const job = { ...place, carry: [...carry], carriedIds: new Set(carriedIds ?? []), info, joined, resume, resumeOrigin, overflow, contentBlocked, blockedRoomSeq, manualClean, allowStalled, runtimeLost, toolHistoryRepair, failed, bare, folder, engine, preset, hard, cutoff, since: Date.now() }
    switches.set(agent.id, job)
    const done = runSwitch(agent, job)
      .catch(error => {
        job.error = error
        if (job.moved) job.kept = true
        const name = rt.botOf(job.botId)?.name ?? rt.roomOf(job.roomId)?.name ?? agent.id
        if (unloaded(error)) {
          job.unloaded = true
          return noteInfo('ds-bot: plugin unloaded while %s switched parts; input kept in part %s', name, agent.id)
        }
        if (error?.code === 'schedule/pending') return noteInfo('ds-bot: %s moved on to a fresh part; retiring part %s once schedules attach', name, agent.id)
        rt.warn('ds-bot: %s did not move on to a fresh part: %s', name, error)
      })
      .finally(async () => {
        switches.delete(agent.id)
        if (job.moved) {
          switchFailures.delete(agent.id)
          const retainedOrigin = job.kept === true && job.resumeOrigin !== undefined && (
            state.switching[agent.id]?.handoffMeta?.resumeOrigin === job.resumeOrigin
            || state.switching[agent.id]?.runtimeLostContext?.resumeOrigin === job.resumeOrigin
          )
          if (!job.originSent && !retainedOrigin) rt.dropImOrigin?.(job.resumeOrigin)
          // A move that had to put input back keeps the part marked for the restart/retry pass.
          if (job.kept !== true) {
            delete state.switching[agent.id]
            clearPartSwitchBlock(job)
            await rt.save()
          } else {
            let savedMeta = false
            if (job.error !== undefined && job.unloaded !== true && job.schedulePending !== true && state.switching[agent.id] !== undefined) {
              const sw = state.switching[agent.id]
              if (!Number.isFinite(sw.since)) sw.since = job.since
              sw.lastError = formatSwitchError(job.error)
              if (typeof job.error?.code === 'string' && job.error.code !== '') sw.lastErrorCode = job.error.code
              savedMeta = true
            }
            if (job.handoffCleared === true || savedMeta) await rt.save().catch(() => {})
            if (job.schedulePending !== true && job.unloaded !== true) {
              scheduleHeldBackRetry()
            }
          }
          deps.forgetSessionParts(agent.id)
          rt.forgetSessionTurn?.(agent.id)
          if (job.schedulePending === true && rt.schedulesPending?.() !== true) {
            void heldBack().catch(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error))
          }
          // The folder may have changed again while the switch ran.
          void deps.followFolder(job)
          if (job.roomId !== undefined) void rt.settleRoomReports?.(job.roomId).catch(error => rt.warn('ds-bot: settling reports after part switch failed: %s', error))
          if (job.unloaded !== true && job.kept !== true) rt.reconcileScheduler?.({ reason: 'part_switched' })
          return
        }
        if (folder) folderRetry.set(agent.id, Date.now() + FOLDER_RETRY_MS)
        if (job.engine) engineRetry.set(agent.id, Date.now() + FOLDER_RETRY_MS)
        if (!job.noteFailed && !job.overflow && !job.hard) partBase.set(agent.id, deps.sizeOf(agent.session) ?? 0)
        const preCommitError = job.error !== undefined && job.unloaded !== true && job.noteFailed !== true ? job.error : undefined
        let preCommitExhausted = false
        if (preCommitError !== undefined) {
          const prevFail = switchFailures.get(agent.id)
          const swPrev = state.switching[agent.id]
          const prevCount = Math.max(prevFail?.count ?? 0, Number.isInteger(swPrev?.attempts) ? swPrev.attempts : 0)
          const nextCount = prevCount + 1
          const since = prevFail?.since ?? (Number.isFinite(swPrev?.since) ? swPrev.since : job.since)
          const lastError = formatSwitchError(preCommitError)
          const failedKeys = prevFail?.failedKeys instanceof Set ? prevFail.failedKeys : new Set()
          addSourceFailureKeys(failedKeys, job.info)
          if (Array.isArray(job.joined)) {
            for (const item of job.joined) {
              if (typeof item === 'string' && item !== '') failedKeys.add(item)
              else {
                addSourceFailureKeys(failedKeys, item)
                addSourceFailureKeys(failedKeys, item?.info)
              }
            }
          }
          for (const id of job.carriedIds) {
            if (id !== undefined) failedKeys.add(id)
          }
          for (const msg of job.carry) addMessageFailureKeys(failedKeys, msg)
          for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
            if (msg?.id !== undefined && job.carriedIds.has(msg.id)) addMessageFailureKeys(failedKeys, msg)
          }
          switchFailures.set(agent.id, { count: nextCount, since, lastError, failedKeys })
          if (swPrev !== undefined) {
            swPrev.since = since
            swPrev.attempts = nextCount
            swPrev.lastError = lastError
            if (typeof preCommitError?.code === 'string' && preCommitError.code !== '') swPrev.lastErrorCode = preCommitError.code
            if (isSwitchingExhausted(swPrev)) preCommitExhausted = true
          } else if (nextCount >= HELD_RETRY_MAX_ATTEMPTS || (nextCount >= 2 && (Date.now() - since) >= HELD_RETRY_MAX_AGE_MS)) {
            preCommitExhausted = true
          }
        }
        const orphanPending = await retireOrphanFresh(agent.id, state.switching[agent.id])
        const clearSwitching = () => {
          if (orphanPending) {
            job.kept = true
            scheduleHeldBackRetry()
          } else {
            delete state.switching[agent.id]
          }
        }
        const rollbackTarget = threadTargetOf(agent.id, job)
        if (job.contentBlocked) {
          if (rollbackTarget === agent.id) {
            clearSwitching()
            await rt.save()
          } else {
            scheduleHeldBackRetry()
          }
          if (job.unloaded !== true && job.kept !== true && !preCommitExhausted && !isStalledSwitchingEntry(agent.id)) {
            rt.reconcileScheduler?.({ reason: 'part_switch_cancelled' })
          }
          return
        }
        if (preCommitExhausted && rollbackTarget === agent.id) {
          // Repeated pre-commit rollover failures (e.g. createSession failing on an overflowed
          // part) must stop silently looping: keep parked input safe in the inbox without
          // re-waking the broken rollover loop, mark state.switching stalled, and surface
          // a user-visible recovery item.
          const toPark = job.carry.splice(0)
          job.carriedIds.clear()
          try { restore(agent, toPark) } catch {}
          try { await ctx.sessions.flush(agent.session) } catch {}
          const failState = switchFailures.get(agent.id)
          const sw = (state.switching[agent.id] ??= {
            botId: job.botId,
            ...(job.roomId !== undefined ? { roomId: job.roomId } : {}),
            since: failState?.since ?? job.since,
          })
          sw.attempts = failState?.count ?? HELD_RETRY_MAX_ATTEMPTS
          sw.lastError = failState?.lastError ?? formatSwitchError(preCommitError)
          if (typeof preCommitError?.code === 'string' && preCommitError.code !== '') sw.lastErrorCode = preCommitError.code
          sw.stalled = true
          sw.stalledAt = Date.now()
          job.kept = true
          if (!job.originSent) rt.dropImOrigin?.(job.resumeOrigin)
          forgetParkedDirectDeliveries(agent.id, toPark, [job.info, ...(Array.isArray(job.joined) ? job.joined : [])])
          surfacePartSwitchFailure(agent.id, sw, preCommitError)
          await rt.save().catch(() => {})
          if (job.roomId !== undefined) void rt.settleRoomReports?.(job.roomId).catch(error => rt.warn('ds-bot: settling reports after part switch failed: %s', error))
          return
        }
        const noted = [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(message => textOf(message.content) === PAUSE_NOTE)
        const pauseMessage = job.resume && !noted
          ? createUserMessage({
              content: [{ type: 'text', text: PAUSE_NOTE }],
              source: {
                ...deps.carryOriginSource(job, job.info
                  ? { ...job.info, ...(job.joined?.length ? { joined: job.joined } : {}) }
                  : { kind: SOURCE_KIND, form: 'relay', role: 'resume', exchangeId: randomUUID(), senderName: 'DS Bot', ...(job.joined?.length ? { joined: job.joined } : {}) }),
                resume: true,
                transferId: randomUUID(),
              },
            })
          : undefined
        if (rollbackTarget === agent.id) {
          // Handle same-part rollback in place: parked messages stay at the head of
          // agent.inbox and later queued prompts stay behind them without ever being
          // removed across async awaits.
          const toPrepend = job.carry.splice(0)
          if (pauseMessage !== undefined && !toPrepend.some(message => textOf(message.content) === PAUSE_NOTE)) {
            toPrepend.unshift(pauseMessage)
          }
          if (job.toolHistoryRepair === true) {
            const parkedMessages = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
              .filter(m => (m?.id !== undefined && job.carriedIds.has(m.id)) || textOf(m?.content) === PAUSE_NOTE)
            const currentTurn = Math.max(deps.lastTurnEnd(agent)?.data?.turn ?? 0, rt.live?.get(agent.id)?.turn ?? 0)
            armToolHistoryRecovery(rollbackTarget, {
              minReleaseTurn: currentTurn + 1,
              messages: [...parkedMessages, ...toPrepend],
              extraKeys: [...job.carriedIds],
            })
          }
          const priorityIds = new Set([...job.carriedIds, ...toPrepend.map(m => m?.id).filter(Boolean)])
          job.carriedIds.clear()
          restore(agent, toPrepend)
          const inboxAccepted = toPrepend.length === 0
            || [...agent.inbox.nextStep, ...agent.inbox.nextTurn].some(m => toPrepend.some(p => p.id === m.id))
          if (!inboxAccepted) {
            await forward(job, toPrepend, rollbackTarget, { recordToolHistoryRecovery: job.toolHistoryRepair === true }).then(() => {
              clearSwitching()
            }).catch((error) => {
              job.kept = true
              if (job.toolHistoryRepair === true && state.switching[agent.id] !== undefined) {
                state.switching[agent.id].toolHistoryRepair = true
              }
              if (unloaded(error)) {
                job.unloaded = true
                return noteInfo('ds-bot: plugin unloaded during the switch of %s; input kept in part %s', agent.id, agent.id)
              }
              const sw = state.switching[agent.id]
              if (sw !== undefined) {
                if (!Number.isFinite(sw.since)) sw.since = job.since
                if (typeof sw.lastError !== 'string' || sw.lastError === '') {
                  sw.lastError = formatSwitchError(error)
                  if (typeof error?.code === 'string' && error.code !== '') sw.lastErrorCode = error.code
                }
              }
              rt.warn('ds-bot: input for %s was not handed on: %s', agent.id, error)
              scheduleHeldBackRetry()
            })
          } else {
            await (async () => {
              await rt.ensureCapabilities(agent.id)
              await ctx.sessions.flush(agent.session)
              if (agent.inbox.nextStep.length > 0 || agent.inbox.nextTurn.length > 0) {
                wake(agent, priorityIds)
                await ctx.sessions.flush(agent.session)
              }
            })().then(() => {
              if (orphanPending && state.switching[agent.id] !== undefined) state.switching[agent.id].woken = true
              clearSwitching()
            }).catch((error) => {
              job.kept = true
              if (job.toolHistoryRepair === true && state.switching[agent.id] !== undefined) {
                state.switching[agent.id].toolHistoryRepair = true
              }
              if (unloaded(error)) {
                job.unloaded = true
                return noteInfo('ds-bot: plugin unloaded during the switch of %s; input kept in part %s', agent.id, agent.id)
              }
              const sw = state.switching[agent.id]
              if (sw !== undefined) {
                if (!Number.isFinite(sw.since)) sw.since = job.since
                if (typeof sw.lastError !== 'string' || sw.lastError === '') {
                  sw.lastError = formatSwitchError(error)
                  if (typeof error?.code === 'string' && error.code !== '') sw.lastErrorCode = error.code
                }
              }
              rt.warn('ds-bot: input for %s was not handed on: %s', agent.id, error)
              // The input is already in exact order in agent.inbox; wake it at once.
              try { wake(agent, priorityIds) } catch {}
              scheduleHeldBackRetry()
            })
          }
        } else {
          // Collect any claimed messages that were durably parked in agent.inbox along
          // with any remaining in-memory carry so failed-switch recovery preserves exact order.
          const parked = []
          if (job.carriedIds.size > 0) {
            for (const message of [...agent.inbox.nextStep, ...agent.inbox.nextTurn]) {
              if (message?.id !== undefined && job.carriedIds.has(message.id)) parked.push(message)
            }
            removeForMove(agent, parked)
            job.carriedIds.clear()
          }
          const back = [...parked, ...job.carry.splice(0)]
          if (pauseMessage !== undefined && !back.some(message => textOf(message.content) === PAUSE_NOTE)) {
            back.unshift(pauseMessage)
          }
          if (job.toolHistoryRepair === true && rollbackTarget !== undefined) {
            armToolHistoryRecovery(rollbackTarget, {
              minReleaseTurn: minReleaseTurnForSwitchingOwner(state.switching[agent.id], rollbackTarget),
              messages: back,
            })
          }
          await forward(job, back, rollbackTarget, { recordToolHistoryRecovery: job.toolHistoryRepair === true }).then(() => {
            clearSwitching()
          }).catch((error) => {
            job.kept = true
            if (job.toolHistoryRepair === true && state.switching[agent.id] !== undefined) {
              state.switching[agent.id].toolHistoryRepair = true
            }
            try { restore(agent, back) } catch {}
            if (unloaded(error)) {
              job.unloaded = true
              return noteInfo('ds-bot: plugin unloaded during the switch of %s; input kept in part %s', agent.id, agent.id)
            }
            const sw = state.switching[agent.id]
            if (sw !== undefined) {
              if (!Number.isFinite(sw.since)) sw.since = job.since
              if (typeof sw.lastError !== 'string' || sw.lastError === '') {
                sw.lastError = formatSwitchError(error)
                if (typeof error?.code === 'string' && error.code !== '') sw.lastErrorCode = error.code
              }
            }
            rt.warn('ds-bot: input for %s was not handed on: %s', agent.id, error)
            // The input is back where it was; the turn that owns it goes on at once.
            try { wake(agent) } catch {}
            scheduleHeldBackRetry()
          })
        }
        if (!job.originSent) rt.dropImOrigin?.(job.resumeOrigin)
        await rt.save()
        if (job.roomId !== undefined) void rt.settleRoomReports?.(job.roomId).catch(error => rt.warn('ds-bot: settling reports after part switch failed: %s', error))
        if (job.unloaded !== true && job.kept !== true && !preCommitExhausted && !isStalledSwitchingEntry(agent.id)) {
          rt.reconcileScheduler?.({ reason: 'part_switch_cancelled' })
        }
      })
      // A state write that fails here (full disk, a file another program holds, a lost lock)
      // must not end up as an unhandled rejection, which stops the whole host.
      .catch(error => rt.warn('ds-bot: the switch of %s did not finish: %s', agent.id, error))
    return done.then(() => job.moved === true)
  }

  async function runSwitch(agent, job) {
    // Marks the part while the switch runs; it stays marked whenever input was put
    // back, so a restart knows where to look without resolving every earlier part.
    // Construct the new record selectively so stale per-run/terminal flags from an
    // earlier record (`archiveOnly`, `orphanOnly`, `stalled`, `woken`, `contentBlocked`, `handoffPending`, …)
    // never bleed into a brand-new rollover.
    const prev = state.switching[agent.id]
    const resetBudget = job.manualClean === true || job.allowStalled === true
    if (resetBudget && isSamePartStalledSwitch(agent.id)) {
      forgetParkedDirectDeliveries(agent.id)
    }
    const carryBudget = !resetBudget && !isCleanupOnlySwitching(prev)
    const prevSince = carryBudget && Number.isFinite(prev?.since) ? prev.since : undefined
    const prevAttempts = carryBudget && Number.isInteger(prev?.attempts) && prev.attempts > 0 ? prev.attempts : undefined
    const prevFreshId = typeof prev?.freshId === 'string' && prev.freshId !== '' && prev.freshId !== agent.id
      ? prev.freshId
      : undefined
    if (!carryBudget) switchFailures.delete(agent.id)
    state.switching[agent.id] = {
      botId: job.botId,
      ...(job.roomId !== undefined ? { roomId: job.roomId } : {}),
      ...(prevFreshId !== undefined ? { freshId: prevFreshId } : {}),
      ...(job.contentBlocked ? { contentBlocked: true } : {}),
      ...(job.toolHistoryRepair === true ? { toolHistoryRepair: true } : {}),
      since: resetBudget ? Date.now() : (prevSince ?? job.since),
      ...(resetBudget ? { attempts: 0 } : (prevAttempts !== undefined ? { attempts: prevAttempts } : {})),
    }
    await rt.save()
    for (let attempt = 1; ; attempt += 1) {
      await agent.whenIdle()
      try {
        // Input that arrives meanwhile waits in the old part's inbox.
        await agent.runMaintenance(signal => moveOn(agent, job, signal))
        break
      } catch (error) {
        // A turn that started first is turned away by the pre-step check below.
        if (!job.started && attempt < SWITCH_ATTEMPTS) continue
        throw error
      }
    }
    if (job.moved && job.kept !== true) {
      if (state.switching[agent.id] !== undefined) {
        delete state.switching[agent.id].toolHistoryRepair
        delete state.switching[agent.id].toolHistoryMinReleaseTurn
      }
      rt.renewMemory(agent.id)
      await rt.closeLocalAgentSession?.(agent.id)?.catch(error => rt.warn('ds-bot: the local agent of earlier part %s did not stop: %s', agent.id, error))
      let finishMove
      try {
        finishMove = await rt.moveSchedules(agent.id, job.next ?? currentOf(job), { stopActivity: true })
      } catch (error) {
        // Keep the restart marker: stopping this part would delete unmoved tasks.
        job.kept = true
        if (error?.code === 'schedule/pending') job.schedulePending = true
        if (job.handoffCleared === true) {
          job.handoffCleared = false
          await rt.save().catch(() => {})
        }
        throw error
      }
      // #732: register the outgoing part's owner before archiving it. indexSessions
      // rebuilds pastOwners from the state's segments alone, so any save between the
      // move commit and the archive could otherwise leave a lookup without an owner
      // for the archived part — exactly the window an external gateway hits when it
      // resolves the old Session after seeing it archived.
      rt.pastOwners?.set?.(agent.id, {
        ...(job.botId !== undefined ? { botId: job.botId } : {}),
        ...(job.roomId !== undefined ? { roomId: job.roomId } : {}),
      })
      await ctx.workspaceRegistry.archiveSession(agent.id, { stopActivity: true })
        .then(() => {
          finishMove?.()
          rt.forgetLocalAgentSession?.(agent.id)
          rt.releaseSession?.(agent.id, { reason: 'part-switched' })
        })
        .catch(error => {
          if (isSessionArchiveTerminal(agent.id, error)) {
            finishMove?.()
            rt.forgetLocalAgentSession?.(agent.id)
            rt.releaseSession?.(agent.id, { reason: 'part-switched' })
            return
          }
          job.kept = true
          rt.warn('ds-bot: earlier part %s not archived: %s', agent.id, error)
        })
      // #732: the part switch itself succeeded once the fresh part exists and carries
      // the input — even when archiving the old part failed transiently (the kept-part
      // retry archives it later), which is exactly the degraded path where external
      // consumers most need to know where the conversation went: they still see the
      // blocked turn but the old Session may never appear archived. Consumers of DSH's
      // turn stream otherwise only see a blocked turn and an archived Session; one
      // explicit handoff event on the external API's event stream tells them where
      // the conversation went.
      if (job.moved) {
        const reason = job.overflow ? 'overflow'
          : job.contentBlocked ? 'content-blocked'
          : job.manualClean ? 'manual-clean'
          : job.runtimeLost ? 'runtime-lost'
          : job.toolHistoryRepair ? 'tool-history-repair'
          : job.folder ? 'folder'
          : job.engine ? 'engine'
          : job.cutoff ? 'cutoff'
          : job.preset ? 'preset'
          : job.failed !== undefined ? 'failure'
          : job.hard ? 'context-full' : 'switch'
        try {
          rt.apiEmitGlobal?.('bot.part-switched', {
            ...(job.botId !== undefined ? { botId: job.botId } : {}),
            ...(job.roomId !== undefined ? { roomId: job.roomId } : {}),
            fromSessionId: agent.id,
            toSessionId: job.next ?? currentOf(job),
            ...(job.partNumber !== undefined ? { part: job.partNumber } : {}),
            reason,
          })
        } catch { /* event emission never aborts a switch */ }
      }
    }
  }

  async function freshRoute(bot, session, sessionId, cwd) {
    const desired = await rt.desiredModel(bot)
    const inherited = desired === undefined ? session?.requestHeader?.()?.config : undefined
    const ref = desired ?? (inherited?.provider && inherited?.model ? `${inherited.provider}/${inherited.model}` : undefined)
    if (ref === undefined) return undefined
    const fallback = { cwd }
    const modelScope = await rt.sessionModelScope?.(sessionId, fallback, ref) ?? fallback
    const effort = desired !== undefined ? await rt.desiredEffort(bot, ref, modelScope)
      : rt.isLocalAgentRef?.(ref) === true ? await rt.desiredEffort({ effort: inherited.reasoningEffort }, ref, modelScope)
      : inherited.reasoningEffort
    return { ref, effort, modelScope }
  }

  const selectRoute = (named, sessionId, { ref, effort, modelScope }) => rt.selectSessionModel(sessionId, { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }, { modelScope })
    .then(() => true, (error) => {
      rt.warn('ds-bot: model for the fresh part of %s not applied: %s', named.name, error)
      return false
    })

  const engineOfRoute = route => (route?.provider && route?.model ? rt.engineOf?.(`${route.provider}/${route.model}`) : undefined)

  function offEngine(agent, place, selection) {
    const wanted = place?.botId === undefined ? undefined : rt.engineOfBot?.(rt.botOf(place.botId))
    if (wanted === undefined) return false
    return [agent.session.requestHeader?.()?.config, selection].some(route => engineOfRoute(route) !== undefined && engineOfRoute(route) !== wanted)
  }

  const engineMoved = (agent, place, selection) => Date.now() >= (engineRetry.get(agent.id) ?? 0) && offEngine(agent, place, selection)

  function holdStep(agent, payload) {
    restore(agent, payload.messages)
    rt.warn('ds-bot: %s waits for a part on what it runs on now; its input is kept', rt.botOf(placeOf(agent.id)?.botId)?.name ?? agent.id)
    if (!readOnly() && !engineWakes.has(agent.id)) {
      const place = placeOf(agent.id)
      const timer = setTimeout(() => {
        engineWakes.delete(agent.id)
        // A part that moved on meanwhile handed its input on with the rest.
        if (place === undefined || currentOf(place) !== agent.id) return
        try { wake(agent) } catch (error) { rt.warn('ds-bot: part %s could not be woken for its kept input: %s', agent.id, error) }
      }, Math.max(0, (engineRetry.get(agent.id) ?? 0) - Date.now()))
      timer.unref?.()
      engineWakes.set(agent.id, timer)
    }
    return deps.takeOverStep(agent, payload)
  }

  function movePendingCards(fromId, freshId) {
    if (state.questions[fromId] !== undefined) {
      const pending = state.questions[fromId]
      state.questions[freshId] = pending.callId && !pending.callSessionId ? { ...pending, callSessionId: fromId } : pending
      delete state.questions[fromId]
    }
    if (state.views?.[fromId] !== undefined) {
      const pending = state.views[fromId]
      state.views[freshId] = pending.callId && !pending.callSessionId ? { ...pending, callSessionId: fromId } : pending
      delete state.views[fromId]
    }
  }

  function updateOwnChatTailAfterMove(bot, effectiveRoom, fromId, freshId, job) {
    if (bot === undefined || effectiveRoom !== undefined || rt.chatOf?.(bot.id) !== freshId) return
    if (job.manualClean !== true && job.contentBlocked !== true) {
      deps.migrateOwnChatTail(bot.id, fromId, freshId)
      return
    }
    deps.clearPendingVerify(freshId)
    fillingTails.delete(freshId)
    staleLiveOverlays.delete(freshId)
    staleRefreshPending.delete(freshId)
    inheritedTails.delete(freshId)
    incompleteTails.delete(freshId)
    incompleteRetryAt.delete(freshId)
    cappedTails.delete(freshId)
    pendingTailTurns.delete(freshId)
    pendingTailFlushes.delete(freshId)
    const existing = tails.get(freshId)
    if (existing === undefined || existing === null) {
      const empty = { lastAt: 0, preview: '' }
      tails.set(freshId, empty)
      deps.persistTail(bot.id, freshId, empty)
    } else {
      deps.persistTail(bot.id, freshId, existing)
    }
  }

  async function deliverFreshPartHandoffAndInput({
    agent, bot, effectiveRoom, name, session, freshId, intended, job,
    segment, carried, held, lines, budget, number, handoffResume, hasRuntimeLostUnread,
  }) {
    const carry = []
    let folder
    let budgeted = carried
    try {
      await rt.ensureCapabilities(freshId)
      const fresh = await rt.resolveAgent(freshId)
      const cwd = fresh.session.header?.cwd
      folder = cwd !== undefined && cwd !== session.header?.cwd ? cwd : undefined
      if (intended !== undefined && cwd !== undefined && cwd !== intended) {
        folderRetry.set(freshId, Date.now() + FOLDER_RETRY_MS)
        rt.warn('ds-bot: the fresh part of %s did not start in %s; it works in %s', name, intended, cwd)
      }
      if (!job.manualClean) {
        const engine = job.engine ? rt.engineNameOf?.(bot.model ?? bot.appliedModel) : undefined
        const targetWindow = await deps.targetWindowTokensOf(bot, session, lines?.window)
        const budgetUnread = hasRuntimeLostUnread
          ? deps.unreadRequestsForRuntimeLost(session, agent.id, job, { markOriginSent: false })
          : []
        const budgetCarry = budgetUnread.length > 0 ? [...budgetUnread, ...job.carry] : job.carry
        budgeted = deps.applyHandoffBudget(carried, {
          session,
          targetWindowTokens: targetWindow,
          noteBody: deps.noteText(segment) ?? '',
          carry: budgetCarry,
          held,
          maxHistoryTokens: budget + LIST_TOKENS + TOOL_TRAIL_TOKENS,
          pinCurrentTurn: !hasRuntimeLostUnread,
        })
        if (segment.fallback === 'whole' && budgeted.whole !== true) {
          segment.fallback = 'trimmed'
          await rt.save()
          budgeted = deps.applyHandoffBudget(carried, {
            session,
            targetWindowTokens: targetWindow,
            noteBody: deps.noteText(segment) ?? '',
            carry: budgetCarry,
            held,
            maxHistoryTokens: budget + LIST_TOKENS + TOOL_TRAIL_TOKENS,
            pinCurrentTurn: !hasRuntimeLostUnread,
          })
        }
        const text = deps.handoffPackage({ room: effectiveRoom, self: bot === undefined, segment, lines: budgeted, number: number + 1, resume: handoffResume, overflow: job.overflow, cutoff: job.cutoff === true, runtimeLost: job.runtimeLost === true, toolHistoryRepair: job.toolHistoryRepair === true, failed: job.failed, bare: job.bare, folder, engine, preset: job.preset })
        freshParts.set(freshId, estimateTokens(text))
        const handoffSrc = deps.handoffSource(job, handoffResume, { from: agent.id, omitOrigin: hasRuntimeLostUnread })
        const matchesHandoff = (m) => m?.source?.handoff === true
          && (handoffSrc.exchangeId === undefined || m.source?.exchangeId === handoffSrc.exchangeId)
        followupPartInput(fresh, createUserMessage({ content: [{ type: 'text', text }], source: handoffSrc }))
        const handoffConfirmed = await confirmHandoffFlushed(fresh, matchesHandoff, { justQueued: true })
        if (handoffConfirmed) {
          if (state.switching[agent.id] !== undefined) {
            delete state.switching[agent.id].handoffPending
            delete state.switching[agent.id].handoffMeta
            job.handoffCleared = true
          }
        } else {
          job.kept = true
        }
      }
      const heldIds = new Set(held.map(m => m?.id).filter(Boolean))
      for (const message of job.carry.splice(0)) {
        if (message?.id === undefined || !heldIds.has(message.id)) carry.push(message)
      }
      const runtimeLostUnread = hasRuntimeLostUnread
        ? deps.unreadRequestsForRuntimeLost(session, agent.id, job, { markOriginSent: true })
        : []
      const toForward = [...runtimeLostUnread, ...carry, ...held]
      if (job.toolHistoryRepair === true) {
        registerToolHistoryRecoveryMessages(freshId, toForward)
      }
      await forward(job, toForward, freshId, { recordToolHistoryRecovery: job.toolHistoryRepair === true })
      void rt.moveSilentNotes?.(agent.id, freshId)
      return { folder, budgeted }
    } catch (error) {
      job.kept = true
      try { restore(agent, [...carry, ...job.carry.splice(0)]) } catch {}
      if (job.handoffCleared === true) {
        job.handoffCleared = false
        await rt.save().catch(() => {})
      }
      throw error
    }
  }

  async function moveOn(agent, job, signal) {
    job.started = true
    const bot = job.botId === undefined ? undefined : rt.botOf(job.botId)
    const room = rt.roomOf(job.roomId)
    if (bot === undefined ? room === undefined
      : job.roomId !== undefined && (room === undefined || !room.members.includes(bot.id))) return
    // A background part's thread has its own current part and its own earlier parts.
    const thread = bot === undefined || room !== undefined ? undefined : threadOf(bot, agent.id)
    if (bot !== undefined && room === undefined && thread === undefined) return
    // A switch for another reason that lands on a moved part makes no request either.
    job.engine ||= engineMoved(agent, job)
    const name = bot?.name ?? room?.name ?? agent.id
    const session = agent.session
    const tokens = deps.sizeOf(session)
    const lines = await deps.contextLines(session).catch(() => undefined)
    const parts = bot === undefined ? deps.partsOf(undefined, room.id)
      : room !== undefined ? deps.partsOf(bot.id, room.id) : deps.partsOfThread(bot.id, agent.id)
    const number = parts.length
    job.partNumber = number + 1
    const taskEntry = rt.taskBySession?.(agent.id)?.task
    const taskRoom = taskEntry?.roomId !== undefined ? rt.roomOf(taskEntry.roomId) : undefined
    const effectiveRoom = room ?? taskRoom
    const budget = Math.min(RECENT_TOKENS, Math.floor((lines?.check ?? 4 * RECENT_TOKENS) / 4))
    const readLines = () => (job.bare ? { recent: [], earlier: [], tools: [], unlisted: 0, complete: true } : deps.handoffLines(agent.id, { budget, group: effectiveRoom !== undefined, number, activeTurn: job.resume === true }))
    const previous = parts.slice(0, -1).findLast(part => part?.endedAt !== undefined && !Number.isInteger(part.throughSeq)) ?? parts.at(-2)
    const previousNote = job.contentBlocked || job.manualClean ? undefined : deps.segmentNoteOf(previous)
    const earlierNote = previousNote ? { note: previousNote, noteFrom: previous.noteFrom ?? previous.number } : {}
    let carried = job.folder ? await readLines() : undefined
    // Apply the destination byte budget before deciding whether a folder change
    // can skip writing a summary note: if instructions, queued input, or work
    // reserve trim or drop any message, a summary note is still required.
    let fittedForWhole
    if (job.folder && carried !== undefined) {
      const previewWindow = await deps.targetWindowTokensOf(bot, session, lines?.window)
      const previewWholeSegment = { fallback: 'whole', ...(earlierNote.note !== undefined ? { note: earlierNote.note, noteFrom: earlierNote.noteFrom } : {}) }
      const previewHeld = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
      fittedForWhole = deps.applyHandoffBudget(carried, {
        session,
        targetWindowTokens: previewWindow,
        noteBody: deps.noteText(previewWholeSegment) ?? '',
        carry: job.carry,
        held: previewHeld,
        maxHistoryTokens: budget + LIST_TOKENS + TOOL_TRAIL_TOKENS,
      })
    }
    // A short part with no tool work that survives the destination budget intact
    // goes over word for word, so it needs no note.
    const whole = fittedForWhole?.whole === true && !session.deriveMessages().some(message => message.role === 'tool')
    let written
    let failure
    const local = deps.localPart(session)
    // The group's own Session only relays; it has no route a note could be written with.
    // A tool-history repair rotation starts with tool blocks stripped into plain text so
    // the handoff note succeeds even when the session contains orphan tool_use blocks.
    const tryToolRepairNote = job.toolHistoryRepair === true && !local && !job.bare && bot !== undefined
    if (tryToolRepairNote || (!job.bare && !job.preset && !job.engine && !job.overflow && job.cutoff !== true && job.runtimeLost !== true && job.failed === undefined && !whole && bot !== undefined)) {
      try {
        const timeoutMs = tryToolRepairNote ? TOOL_REPAIR_NOTE_TIMEOUT_MS : NOTE_TIMEOUT_MS
        const noteSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
        written = local
          ? await deps.writeLocalNote(agent, noteSignal, { folder: job.folder, interruptSuspended: job.folder && job.resume })
          : await deps.writeNote(agent, noteSignal, { folder: job.folder, withoutTools: tryToolRepairNote })
      } catch (error) {
        if (signal.aborted) throw error
        failure = error
      }
    }
    // Below the hard line a part without a good note stays as it is: it still works,
    // and a later try may write one. On a local CLI, a failure before the note prompt
    // ever reached the CLI (busy/pending call/process exit/resume failed) also stays
    // with the same backoff instead of tearing down an active or suspended turn; only
    // a prompt that actually reached the CLI moves on with the deterministic package.
    const stayOnNoteFailure = !job.hard && !job.engine && !job.runtimeLost && (!local || failure?.reachedCli === false)
    if (written === undefined && stayOnNoteFailure) {
      const count = (noteFailures.get(agent.id)?.count ?? 0) + 1
      const wait = NOTE_COOLDOWN_MS[Math.min(count, NOTE_COOLDOWN_MS.length) - 1]
      noteFailures.set(agent.id, { count, until: Date.now() + wait })
      job.noteFailed = true
      rt.warn('ds-bot: handoff note for %s failed (%d in a row); part %d goes on, next try in %ds: %s', name, count, number, wait / 1000, failure)
      return
    }
    if (failure !== undefined) rt.warn('ds-bot: handoff note for %s failed past the hard line; moving on with the earlier note: %s', name, failure)
    const fallback = written !== undefined || job.contentBlocked || job.manualClean ? undefined
      : job.engine ? 'engine'
      : job.toolHistoryRepair === true ? 'tool-history'
      : job.runtimeLost === true ? 'runtime-lost'
      : whole ? 'whole' : job.failed !== undefined ? 'failure' : job.overflow ? 'overflow' : job.cutoff === true ? 'cutoff' : job.preset ? 'preset' : 'failed'
    const noteBody = written !== undefined ? written.note : earlierNote.note
    const noteFrom = written !== undefined ? undefined : earlierNote.noteFrom
    carried ??= await readLines()
    if (signal.aborted) throw signal.reason
    const dir = taskEntry?.workDir !== undefined
      ? (taskEntry.workDir ?? undefined)
      : rt.workDirOf(effectiveRoom !== undefined && job.roomId === undefined ? { ...job, roomId: effectiveRoom.id } : job)
    const intended = dir !== undefined && await rt.isFolder(dir) ? dir : rt.teamFolder()
    const presetAtCreation = bot?.agentPreset
    const freshId = await rt.createSession(effectiveRoom === undefined ? name : bot === undefined ? effectiveRoom.name : `${name} · ${effectiveRoom.name}`, { dir, bot })
    if (state.switching[agent.id] !== undefined) {
      const priorOrphan = state.switching[agent.id].freshId
      state.switching[agent.id].freshId = freshId
      await rt.save()
      if (typeof priorOrphan === 'string' && priorOrphan !== '' && priorOrphan !== freshId && priorOrphan !== agent.id) {
        void retireOrphanFresh(agent.id, { freshId: priorOrphan })
      }
    }
    // The group's own Session never asks the model, so selectRoomSession picks an
    // image-capable route when available; the earlier part's route may no longer be served (#1310).
    if (bot === undefined) await rt.selectRoomSession(freshId, room)
    const picked = bot === undefined ? undefined : await freshRoute(bot, session, freshId, intended)
    if (picked !== undefined && !await selectRoute({ name }, freshId, picked) && job.engine) engineRetry.set(freshId, Date.now() + FOLDER_RETRY_MS)
    if (bot !== undefined) await rt.applyPermission(bot, freshId, effectiveRoom)
      .catch(error => rt.warn('ds-bot: permission for the fresh part of %s not applied: %s', name, error))
    // The fresh part took several awaits: a Bot or group deleted meanwhile, a member that
    // left, or a part that is no longer the current one gets no fresh part.
    const isGoneOrStale = () => {
      const current = bot === undefined ? rt.sessionOfRoom(room)
        : room !== undefined ? room.sessions?.[bot.id]
          : thread === undefined ? rt.chatOf(bot.id) : threadCurrent(bot, agent.id)
      const gone = bot === undefined
        ? (rt.roomOf(room.id) !== room || rt.deletingRooms?.has(room.id) === true)
        : rt.botOf(bot.id) === undefined || (effectiveRoom !== undefined
          && (rt.roomOf(effectiveRoom.id) !== effectiveRoom || rt.deletingRooms?.has(effectiveRoom.id) === true || !effectiveRoom.members.includes(bot.id)))
      const manualRoomBusy = job.manualClean === true && room !== undefined && bot !== undefined
        && rt.isRoomMemberActive?.(room.id, bot.id, { ignoreSessionSwitch: agent.id }) === true
      return gone || current !== agent.id || manualRoomBusy
    }
    const archiveUnusedFresh = async () => {
      try {
        await ctx.workspaceRegistry.archiveSession(freshId, { stopActivity: true })
        if (state.switching[agent.id]?.freshId === freshId) delete state.switching[agent.id].freshId
      } catch (error) {
        if (isSessionArchiveTerminal(freshId, error)) {
          if (state.switching[agent.id]?.freshId === freshId) delete state.switching[agent.id].freshId
        } else {
          rt.warn('ds-bot: unused fresh part of %s not archived: %s', name, error)
        }
      }
    }
    if (isGoneOrStale()) {
      await archiveUnusedFresh()
      return
    }
    // Externalize handover note into `<home>/segment-notes/<safe>.md`; fail closed to inline
    // `segment.note` if the disk write fails so no handover note is ever lost.
    let persistedNote = false
    if (noteBody !== undefined && typeof rt.writeSegmentNote === 'function') {
      persistedNote = await rt.writeSegmentNote(agent.id, noteBody)
      if (isGoneOrStale()) {
        if (persistedNote) void rt.deleteSegmentNotes?.([agent.id])
        await archiveUnusedFresh()
        return
      }
    }
    const noted = {
      ...(fallback !== undefined ? { fallback } : {}),
      ...(noteFrom !== undefined ? { noteFrom } : {}),
      ...(persistedNote ? { hasNote: true } : noteBody !== undefined ? { note: noteBody } : {}),
    }
    const segment = {
      sessionId: agent.id, endedAt: Date.now(),
      ...(tokens !== undefined ? { tokens } : {}),
      ...(job.contentBlocked || job.manualClean ? { cleanPart: true } : {}),
      ...noted,
    }
    const foregroundRecovery = job.contentBlocked && bot !== undefined && room === undefined && rt.chatOf(bot.id) === agent.id
    const presetReplacement = presetAtCreation !== undefined ? freshId : undefined
    const hasRuntimeLostUnread = job.runtimeLost === true && !job.bare && deps.unreadRequestsForRuntimeLost(session, agent.id, job).length > 0
    const resume = resumesPartSwitch(job)
    const handoffResume = resume && !hasRuntimeLostUnread
    const sanitizedInfo = resume && job.info ? deps.carryOriginSource({}, job.info) : undefined
    // handoffPending travels in the same transaction as the current-part pointer, so a
    // restart never sees a fresh current part without the package it still owes it.
    const writeSwitchingMove = () => {
      if (job.contentBlocked || job.manualClean || state.switching[agent.id] === undefined) return
      const switching = state.switching[agent.id]
      if (job.toolHistoryRepair === true) {
        switching.toolHistoryRepair = true
        switching.toolHistoryMinReleaseTurn = handoffResume ? 1 : 2
      }
      if (hasRuntimeLostUnread) {
        switching.runtimeLost = true
        switching.runtimeLostContext = {
          ...(sanitizedInfo !== undefined ? { info: sanitizedInfo } : {}),
          ...(Array.isArray(job.joined) && job.joined.length > 0 ? { joined: job.joined } : {}),
          ...(job.resumeOrigin !== undefined ? { resumeOrigin: job.resumeOrigin } : {}),
        }
      }
      switching.handoffPending = true
      switching.handoffMeta = {
        resume,
        overflow: job.overflow === true,
        cutoff: job.cutoff === true,
        runtimeLost: job.runtimeLost === true,
        ...(job.toolHistoryRepair === true ? { toolHistoryRepair: true } : {}),
        ...(hasRuntimeLostUnread ? { runtimeLostHasUnread: true } : {}),
        ...(job.failed !== undefined ? { failed: job.failed } : {}),
        bare: job.bare === true,
        folder: job.folder === true,
        engine: job.engine === true,
        preset: job.preset === true,
        ...(sanitizedInfo !== undefined ? { info: sanitizedInfo } : {}),
        ...(resume && job.joined?.length ? { joined: job.joined } : {}),
        ...(job.resumeOrigin !== undefined ? { resumeOrigin: job.resumeOrigin } : {}),
      }
    }
    // Reconcile the group ledger before freezing the clean-part cursor so cold starts
    // where disk ledger lines lead `room.seq` never leak pre-reset messages into the new part.
    if (job.manualClean === true && room !== undefined) rt.ensureRoomLog?.(room)
    // Freeze the group cursor anchor once before stage/commit so both phases write the exact
    // same `room.seen[bot.id]` and `room.cleanFloor[bot.id]` even if a line were appended concurrently.
    const manualCleanAnchorSeq = job.manualClean === true && room !== undefined && Number.isSafeInteger(room.seq)
      ? room.seq
      : undefined
    const publishMove = () => {
      if (bot === undefined) {
        ;(room.parts ??= []).push(segment)
        room.sessionId = freshId
      } else if (room !== undefined) {
        room.segments ??= {}
        ;(room.segments[bot.id] ??= []).push(segment)
        room.sessions[bot.id] = freshId
        if ((job.contentBlocked === true || job.manualClean === true) && Number.isSafeInteger(room.seq)) {
          // Anchor the member's read cursor so a clean part (after a content block or
          // manual /new-part) does not immediately re-ingest earlier group lines.
          const anchorSeq = job.contentBlocked === true && Number.isSafeInteger(job.blockedRoomSeq)
            ? Math.min(room.seq, job.blockedRoomSeq)
            : job.manualClean === true && Number.isSafeInteger(manualCleanAnchorSeq)
              ? manualCleanAnchorSeq
              : room.seq
          room.seen ??= {}
          room.seen[bot.id] = Math.max(room.seen[bot.id] ?? 0, anchorSeq)
          if (job.manualClean === true) {
            room.cleanFloor ??= {}
            room.cleanFloor[bot.id] = Math.max(room.cleanFloor[bot.id] ?? 0, anchorSeq)
          }
        }
        if (bot.blocked?.roomId === room.id && bot.blocked.sessionId === agent.id) {
          if (bot.blocked.code === PART_SWITCH_FAILED_CODE
            && hasPendingPartSwitch(bot.id, room.id, { excludeSessionId: agent.id })) {
            bot.blocked = { ...bot.blocked, sessionId: freshId }
          } else {
            delete bot.blocked
          }
        }
      } else if (!foregroundRecovery) {
        pushThreadPart(bot, agent.id, freshId, segment)
        // Read the thread again: a part the user opened meanwhile turned this one into a
        // background thread, whose successor must be recorded for its own thread.
        const successor = successorOfMovedPart(bot, freshId)
        if (successor !== undefined) {
          job.next = successor
          // A restart pass must find this thread's new part, not the foreground chat.
          if (state.switching[agent.id] !== undefined) state.switching[agent.id].next = successor
        }
      }
      // A clear arriving during creation still belongs to the part made with the old pick.
      if (!foregroundRecovery) deps.finishPresetClear(bot, agent.id, presetReplacement)
      if (bot !== undefined && !job.contentBlocked) {
        // The card's call stays in the old part: the fresh part raises it in the
        // composer dock (and IM routing for group members) while pending, and closing it
        // records at the part that asked it.
        movePendingCards(agent.id, freshId)
      }
      writeSwitchingMove()
    }
    const snapshotValue = (object, key, { array = false } = {}) => {
      const had = Object.hasOwn(object, key)
      const value = object[key]
      const copy = array && Array.isArray(value) ? [...value] : undefined
      return () => {
        if (!had) {
          delete object[key]
          return
        }
        object[key] = value
        if (copy !== undefined) {
          value.length = 0
          value.push(...copy)
        }
      }
    }
    const snapshotMove = () => {
      const undo = []
      const snap = (object, key, options) => {
        if (object != null) undo.push(snapshotValue(object, key, options))
      }
      if (bot === undefined) {
        snap(room, 'parts', { array: true })
        snap(room, 'sessionId')
      } else if (room !== undefined) {
        snap(room.segments, bot.id, { array: true })
        snap(room, 'segments')
        snap(room.sessions, bot.id)
        snap(room, 'sessions')
        if (job.contentBlocked === true || job.manualClean === true) {
          snap(room.seen, bot.id)
          snap(room, 'seen')
          if (job.manualClean === true) {
            snap(room.cleanFloor, bot.id)
            snap(room, 'cleanFloor')
          }
        }
        if (bot.blocked?.roomId === room.id && bot.blocked.sessionId === agent.id) snap(bot, 'blocked')
      } else if (!foregroundRecovery) {
        // Re-resolve live thread here: an earlier await may have moved foreground
        // to a background task or shifted task indexes since `moveOn` started.
        const liveThread = threadOf(bot, agent.id)
        if (liveThread?.thread === 'task') {
          const task = bot.tasks?.[liveThread.index]
          snap(task, 'segments', { array: true })
          snap(task, 'sessionId')
          snap(task, 'updatedAt')
        } else {
          snap(bot, 'segments', { array: true })
          snap(bot, 'sessionId')
        }
      }
      if (!foregroundRecovery && bot !== undefined) snap(bot, 'agentPresetDefaultPending', { array: true })
      if (bot !== undefined && !job.contentBlocked) {
        snap(state.questions, agent.id)
        snap(state.questions, freshId)
        snap(state, 'questions')
        snap(state.views, agent.id)
        snap(state.views, freshId)
        snap(state, 'views')
      }
      const switching = state.switching[agent.id]
      if (switching !== undefined) {
        const previous = { ...switching }
        undo.push(() => {
          for (const key of Object.keys(switching)) delete switching[key]
          Object.assign(switching, previous)
        })
      }
      const hadNext = Object.hasOwn(job, 'next')
      const previousNext = job.next
      undo.push(() => {
        if (hadNext) job.next = previousNext
        else delete job.next
      })
      return () => {
        for (const restore of undo) restore()
      }
    }
    const abortStaleCommit = async () => {
      // stage()'s snapshot already reached disk before commit() observed the concurrent
      // state change. Overwrite disk durably with the live non-stale state BEFORE
      // archiving freshId or deleting segment-notes/<old>.md; if the overwrite fails,
      // keep both freshId and the note intact and retain state.switching for heldBack()
      // recovery instead of letting unmoved rollback archive freshId out from under disk.
      try {
        await rt.save({ required: true })
      } catch (overwriteError) {
        job.moved = true
        job.kept = true
        throw overwriteError
      }
      await archiveUnusedFresh()
      if (persistedNote) void rt.deleteSegmentNotes?.([agent.id])
    }
    if (foregroundRecovery) {
      // New notes still belong to the old part until the replacement is durable.
      const publish = () => {
        bot.segments = [...(bot.segments ?? []), segment]
        bot.sessionId = freshId
        bot.foregroundNoteGeneration = freshId
        if (bot.agentPresetDefaultPending?.includes(agent.id)) {
          bot.agentPresetDefaultPending = [...bot.agentPresetDefaultPending]
          deps.finishPresetClear(bot, agent.id, presetReplacement)
        }
      }
      let commitCalled = false
      let staleOnCommit = false
      const commit = () => {
        if (commitCalled) return
        commitCalled = true
        if (isGoneOrStale()) {
          staleOnCommit = true
          return
        }
        publish()
        job.moved = true
        if (state.switching[agent.id] !== undefined) delete state.switching[agent.id].freshId
      }
      try {
        await rt.save({
          required: true,
          beforeCommit() {
            if (isGoneOrStale()) throw new Error('The conversation part changed before recovery could be saved')
          },
          stage() {
            if (isGoneOrStale()) throw new Error('The conversation part changed before recovery could be saved')
            const keys = ['segments', 'sessionId', 'foregroundNoteGeneration', 'agentPresetDefaultPending']
            const previous = keys.map(key => bot[key])
            publish()
            return () => {
              for (const [index, key] of keys.entries()) {
                if (previous[index] === undefined) delete bot[key]
                else bot[key] = previous[index]
              }
            }
          },
          commit,
        })
      } catch (saveError) {
        if (!commitCalled) {
          if (persistedNote) void rt.deleteSegmentNotes?.([agent.id])
        } else if (staleOnCommit) {
          job.moved = true
          job.kept = true
        }
        throw saveError
      }
      if (!commitCalled) commit()
      if (staleOnCommit) {
        await abortStaleCommit()
        return
      }
      try {
        rt.retireForegroundNotes?.(bot.id, freshId)
      } catch (error) {
        rt.warn('ds-bot: previous notes for %s were not retired: %s', name, error)
      }
    } else {
      let commitCalled = false
      let staleOnCommit = false
      const commit = () => {
        if (commitCalled) return
        commitCalled = true
        if (isGoneOrStale()) {
          staleOnCommit = true
          return
        }
        publishMove()
        job.moved = true
        if (state.switching[agent.id] !== undefined) delete state.switching[agent.id].freshId
      }
      try {
        await rt.save({
          required: true,
          syncRename: effectiveRoom !== undefined,
          beforeCommit() {
            if (isGoneOrStale()) throw new Error('The conversation part changed before switch could be saved')
          },
          stage() {
            if (isGoneOrStale()) throw new Error('The conversation part changed before switch could be saved')
            const undo = snapshotMove()
            try {
              publishMove()
            } catch (error) {
              undo()
              throw error
            }
            return undo
          },
          commit,
        })
      } catch (saveError) {
        if (!commitCalled) {
          if (persistedNote) void rt.deleteSegmentNotes?.([agent.id])
        } else if (staleOnCommit) {
          job.moved = true
          job.kept = true
        }
        throw saveError
      }
      if (!commitCalled) commit()
      if (staleOnCommit) {
        await abortStaleCommit()
        return
      }
      if (bot === undefined && job.resumeOrigin !== undefined) {
        try {
          rt.peekImOrigin?.(freshId, job.resumeOrigin)
        } catch (error) {
          rt.warn('ds-bot: IM origin for %s was not carried: %s', name, error)
        }
      }
    }
    updateOwnChatTailAfterMove(bot, effectiveRoom, agent.id, freshId, job)
    try {
      const now = bot === undefined ? undefined : await freshRoute(bot, session, freshId, intended)
      if (now !== undefined && (now.ref !== picked?.ref || now.effort !== picked?.effort)) await selectRoute({ name }, freshId, now)
    } catch (error) {
      rt.warn('ds-bot: route refresh for the fresh part of %s failed: %s', name, error)
    }
    if (job.failed !== undefined) rescued.set(freshId, job.bare ? 'bare' : 'carried')
    if (job.toolHistoryRepair === true) {
      armToolHistoryRecovery(freshId, {
        minReleaseTurn: handoffResume ? 1 : 2,
        messages: [...agent.inbox.nextStep, ...agent.inbox.nextTurn, ...job.carry],
        extraKeys: [...job.carriedIds],
      })
    }
    if (resume || job.overflow === true) {
      const prevChain = autoSwitchChains.get(agent.id) ?? { resumeSwitches: 0, runtimeLostSwitches: 0 }
      autoSwitchChains.delete(agent.id)
      autoSwitchChains.set(freshId, {
        resumeSwitches: job.runtimeLost ? prevChain.resumeSwitches : prevChain.resumeSwitches + 1,
        runtimeLostSwitches: job.runtimeLost ? prevChain.runtimeLostSwitches + 1 : prevChain.runtimeLostSwitches,
        ...(job.overflow === true ? { minReleaseTurn: 2 } : {}),
      })
      if (resume) rt.carryRunawayGuard?.(agent.id, freshId)
    } else {
      autoSwitchChains.delete(agent.id)
    }
    if (job.contentBlocked) {
      rt.stopBlockedPartRuns?.([...agent.inbox.nextStep, ...agent.inbox.nextTurn, ...job.carry])
      ctx.logger.info('ds-bot: %s started a clean part after a provider content block', name)
      return
    }
    const held = [...agent.inbox.nextStep, ...agent.inbox.nextTurn]
    if (job.manualClean === true && room !== undefined && bot !== undefined && held.length > 0) {
      await rt.reconcileWedgedRoomWorks?.(room.id, bot.id, { ignoreSessionSwitch: agent.id })?.catch?.(() => {})
    }
    const { folder, budgeted } = await deliverFreshPartHandoffAndInput({
      agent, bot, effectiveRoom, name, session, freshId, intended, job,
      segment, carried, held, lines, budget, number, handoffResume, hasRuntimeLostUnread,
    })
    removeForMove(agent, held)
    job.carriedIds.clear()
    // Input the old part claimed while the rest moved goes on after it.
    for (let late = job.carry.splice(0); late.length > 0; late = job.carry.splice(0)) {
      const lateTarget = threadTargetOf(agent.id, job)
      if (job.toolHistoryRepair === true) registerToolHistoryRecoveryMessages(lateTarget, late)
      await forward(job, late, lateTarget, { recordToolHistoryRecovery: job.toolHistoryRepair === true }).catch((error) => {
        job.kept = true
        try { restore(agent, late) } catch {}
        throw error
      })
    }
    if (job.manualClean) {
      ctx.logger.info('ds-bot: %s%s started a clean part on request (part %d at %d tokens)%s', name, bot !== undefined && room !== undefined ? ` in ${room.name}` : '', number + 1, tokens ?? -1, folder === undefined ? '' : `; now works in ${folder}`)
    } else {
      ctx.logger.info('ds-bot: %s%s moved on to part %d at %d tokens (check line %d, hard line %d); %s; %d latest and %d earlier messages carried%s', name, bot !== undefined && room !== undefined ? ` in ${room.name}` : '', number + 1, tokens ?? -1, lines?.check ?? -1, lines?.hard ?? -1,
        written !== undefined ? `note written in ${written.attempts} attempt(s)` : `note put together by DS Bot (${segment.fallback}${noteBody !== undefined ? `, carries part ${noted.noteFrom}'s` : ', nothing to carry'})`,
        budgeted.recent.length, budgeted.earlier.length, folder === undefined ? '' : `; now works in ${folder}`)
    }
  }

  return {
    isToolHistoryResetSource,
    addToolHistoryRecoveryKeys,
    registerToolHistoryRecoveryMessages,
    armToolHistoryRecovery,
    targetTurnOf,
    minReleaseTurnForSwitchingOwner,
    clearToolHistoryRecovery,
    rememberInFlightRoute,
    placeOf,
    currentOf,
    threadTargetOf,
    readOnly,
    isAgentIdle,
    collectTargetSeen,
    partActivationOptions,
    followupPartInput,
    forward,
    unloaded,
    noteInfo,
    restore,
    removeMessageForMove,
    removeForMove,
    wake,
    redriveInbox,
    heldBackInactive,
    isStalledSwitchingEntry,
    isSamePartStalledSwitch,
    hasHeldPartSwitchingSource,
    forgetParkedDirectDeliveries,
    hasActiveSwitchingEntries,
    surfacePartSwitchFailure,
    hasPendingPartSwitch,
    clearPartSwitchBlock,
    recordSwitchingFailure,
    scheduleHeldBackRetry,
    inspectHandoffState,
    confirmHandoffFlushed,
    ensureHandoffDelivered,
    planPendingHandoffs,
    hasHeldPartDelivery,
    heldBackKeyOf,
    heldBackUnitsFor,
    runHeldBackKey,
    heldBack,
    partOrderIndex,
    isSessionAlreadyArchived,
    isSessionArchiveTerminal,
    sessionHeldByTeam,
    retireOrphanFresh,
    handOnHeld,
    clearPartSwitchBackoff,
    isTaskSwitchingEntry,
    retryStalledPartSwitches,
    clearAutoSwitchChain,
    startSwitch,
    runSwitch,
    freshRoute,
    selectRoute,
    engineOfRoute,
    offEngine,
    engineMoved,
    holdStep,
    movePendingCards,
    moveOn,
  }
}
