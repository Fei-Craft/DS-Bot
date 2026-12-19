import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { SOURCE_KIND } from '../constants.js'
import { boundedDispatchStage } from '../dispatch-stage.js'
import { providerRetryAfterMsOf } from '../overload.js'
import { isNotFoundSessionError, isWriteLeaseLossError, TRANSIENT_RETRY_MAX_ATTEMPTS, TRANSIENT_RETRY_INITIAL_DELAY_MS, TRANSIENT_RETRY_MAX_DELAY_MS, CARD_RECEIPT_ROLES, SCHEDULER_RETRY_INITIAL_MS, SCHEDULER_RETRY_MAX_MS, SCHEDULER_RECONCILE_INTERVAL_MS, MAX_IDLE_RECONCILE_INTERVAL_MS } from './helpers.js'

export function createWorkScheduler({ rt, state, deps = {} }) {
  const { ctx } = rt
  const {
    activeClaims,
    activeWorkClaims,
    adoptionRecoveryClaims,
    coordDbUnsubscribers,
    dispatchErrorListeners,
    heldAdoptions,
    idleWatchers,
    pendingBotIds,
    pendingContinuationRebinds,
    pendingStrandedVerifications,
    pendingWorkIds,
    promptGates,
    timerCleanupHooked,
    transientRetryTimers,
  } = state

  const dshCapabilities = (agent) => {
    const ctrlCaps = ctx.sessionController?.capabilities
    const agentCaps = agent?.capabilities
    const query = ctx.get?.('sessionQuery')
    return Object.freeze({
      zeroWakeNote: Boolean(ctrlCaps?.zeroWakeNote || agentCaps?.zeroWakeNote || typeof agent?.appendNote === 'function'),
      idempotency: Boolean(
        ctrlCaps?.idempotency
        || agentCaps?.idempotency
        || typeof ctx.sessionController?.deliveryStatus === 'function'
        || typeof query?.queryDeliveryStatus === 'function',
      ),
      beforePrompt: Boolean(ctrlCaps?.beforePrompt),
      beforeSend: Boolean(ctrlCaps?.beforeSend || agentCaps?.beforeSend),
      yieldTurn: Boolean(ctrlCaps?.yieldTurn || agentCaps?.yieldTurn),
    })
  }

  const runPromptGates = async (payload) => {
    for (const gate of promptGates) {
      const decision = await gate(payload)
      if (decision && decision.kind && decision.kind !== 'pass') return decision
    }
    return { kind: 'pass' }
  }

  const registerPromptGate = (gate) => {
    if (typeof gate !== 'function') return () => {}
    promptGates.push(gate)
    return () => {
      const at = promptGates.indexOf(gate)
      if (at !== -1) promptGates.splice(at, 1)
    }
  }

  const isCardReceiptInboxMessage = msg => CARD_RECEIPT_ROLES.has(msg?.payload?.role)
    && ((typeof msg.payload.callId === 'string' && msg.payload.callId !== '')
      || (typeof msg.payload.rootCallId === 'string' && msg.payload.rootCallId !== ''))

  function partitionInboxParts(unreadMessages) {
    const parts = []
    let batch = []
    const flushBatch = () => {
      if (batch.length > 0) parts.push({ messages: batch.splice(0), receipt: false })
    }
    for (const msg of unreadMessages) {
      if (isCardReceiptInboxMessage(msg)) {
        flushBatch()
        parts.push({ messages: [msg], receipt: true })
      } else {
        batch.push(msg)
      }
    }
    flushBatch()
    // A resumed work can re-dispatch with its input already committed (the
    // transient-retry path rewinds no unread rows): the turn still needs its
    // '(continue work)' nudge, exactly as the unpartitioned batch sent one.
    if (parts.length === 0) parts.push({ messages: [], receipt: false })
    return parts
  }

  function formatInboxBatch(work, unreadMessages) {
    const parts = []
    for (const msg of unreadMessages) {
      const payloadText = typeof msg.payload?.text === 'string' && msg.payload.text !== '' ? msg.payload.text : undefined
      const fallbackText = payloadText ?? msg.bodyPreview ?? msg.bodyRef ?? ''
      if (typeof msg.payload?.renderedText === 'string' && msg.payload.renderedText !== '') {
        parts.push(msg.payload.renderedText)
      } else if (msg.kind === 'revise') {
        parts.push(`[Revision #${msg.targetRevision ?? work.revision}]\n${fallbackText}`)
      } else if (msg.kind === 'ask') {
        parts.push(`[Question from ${msg.senderAddress ?? 'teammate'} · wait ${msg.waitId ?? ''}]\n${fallbackText}`)
      } else if (msg.kind === 'answer') {
        parts.push(`[Answer · wait ${msg.waitId ?? ''}]\n${fallbackText}`)
      } else if (msg.kind === 'result') {
        parts.push(`[Result for call ${msg.callId ?? ''}]\n${fallbackText}`)
      } else {
        parts.push(fallbackText)
      }
    }
    return parts.filter(Boolean).join('\n\n')
  }

  const capabilityCheckTimeoutMs = () => {
    const configuredMount = Number(rt.capabilityEnsureTimeoutMs)
    const mountBudgetMs = Number.isFinite(configuredMount) ? Math.max(1, configuredMount) : 15_000
    return deps.activationTimeoutMs() + mountBudgetMs
  }

  const isActivationClassDispatchError = error => error?.code === 'coordination/dispatch-timeout' || error?.code === 'session/activation-timeout'

  const clearTransientRetryTimer = (workId) => {
    const pending = transientRetryTimers.get(workId)
    if (pending === undefined) return
    clearTimeout(pending.timer)
    transientRetryTimers.delete(workId)
  }

  const hookCoordDbTimerCleanup = (coordDb) => {
    if (!coordDb || typeof coordDb !== 'object' || timerCleanupHooked.has(coordDb)) return
    timerCleanupHooked.add(coordDb)
    if (typeof coordDb.onWorkSettled === 'function') {
      const off = coordDb.onWorkSettled((payload) => {
        if (state.disposed) return
        const workId = payload?.work?.workId
        if (typeof workId === 'string' && workId !== '') clearTransientRetryTimer(workId)
        deps.emitWorkSettled(payload)
      })
      if (typeof off === 'function') coordDbUnsubscribers.push(off)
    }
    if (typeof coordDb.settleWork === 'function') {
      const original = coordDb.settleWork
      coordDb.settleWork = function wrappedSettleWork(...args) {
        const result = original.apply(this, args)
        const workId = args[0]?.workId
        if (typeof workId === 'string' && (result?.settled === true || result?.alreadyTerminal === true || result?.conflict === true)) {
          clearTransientRetryTimer(workId)
        }
        return result
      }
    }
    if (typeof coordDb.stopWork === 'function') {
      const original = coordDb.stopWork
      coordDb.stopWork = function wrappedStopWork(...args) {
        const result = original.apply(this, args)
        const workId = args[0]
        if (typeof workId === 'string' && result?.settled === true) clearTransientRetryTimer(workId)
        for (const childWorkId of result?.stoppedChildren ?? []) clearTransientRetryTimer(childWorkId)
        return result
      }
    }
    if (typeof coordDb.resumeWork === 'function') {
      const original = coordDb.resumeWork
      coordDb.resumeWork = function wrappedResumeWork(...args) {
        const result = original.apply(this, args)
        for (const resumedWorkId of result?.resumedWorkIds ?? []) clearTransientRetryTimer(resumedWorkId)
        return result
      }
    }
    if (typeof coordDb.close === 'function') {
      const original = coordDb.close
      coordDb.close = function wrappedClose(...args) {
        if (!state.disposed) state.transientRetryRestoreNeeded = true
        for (const workId of [...transientRetryTimers.keys()]) clearTransientRetryTimer(workId)
        return original.apply(this, args)
      }
    }
  }

  const transientRetryDelayMs = (attempt, failure) => {
    const providerDelay = providerRetryAfterMsOf(failure)
    if (providerDelay !== undefined) {
      return {
        delayMs: Math.min(providerDelay, TRANSIENT_RETRY_MAX_DELAY_MS),
        providerDelayMs: providerDelay,
        exceedsCap: providerDelay > TRANSIENT_RETRY_MAX_DELAY_MS,
      }
    }
    const configured = typeof rt.coordinationTransientRetryBackoffMs === 'function'
      ? rt.coordinationTransientRetryBackoffMs(attempt, failure)
      : rt.coordinationTransientRetryBackoffMs
    if (Number.isFinite(configured) && configured >= 0) {
      return { delayMs: Math.min(configured, TRANSIENT_RETRY_MAX_DELAY_MS), exceedsCap: false }
    }
    const localDelay = TRANSIENT_RETRY_INITIAL_DELAY_MS * (2 ** Math.max(0, attempt - 1))
    return { delayMs: Math.min(localDelay, TRANSIENT_RETRY_MAX_DELAY_MS), exceedsCap: false }
  }

  const transientRetryCountOf = work => Math.max(0, Math.trunc(
    work?.apiMeta?.transientRetryCount ?? work?.pauseDetail?.transientRetryCount ?? 0,
  ))

  const resetTransientRetryCount = (coordDb, workId) => {
    try {
      const work = coordDb.getWork(workId)
      if (transientRetryCountOf(work) > 0) {
        coordDb.updateApiMeta?.(workId, current => ({ ...current, transientRetryCount: 0 }))
      }
    } catch {}
  }

  const armTransientRetryTimer = (workId, retryId, delayMs) => {
    clearTransientRetryTimer(workId)
    const boundedDelay = Math.min(Math.max(0, Number.isFinite(delayMs) ? delayMs : 0), TRANSIENT_RETRY_MAX_DELAY_MS)
    const timer = setTimeout(() => {
      transientRetryTimers.delete(workId)
      if (state.disposed) return
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) {
          state.transientRetryRestoreNeeded = true
          return
        }
        throw error
      }
      if (deps.isStopped(coordDb)) {
        state.transientRetryRestoreNeeded = true
        return
      }
      try {
        const latest = coordDb.getWork(workId)
        if (latest?.status !== 'paused'
          || latest.pauseReason !== 'transient_failure_retry'
          || latest.pauseDetail?.retryId !== retryId) return
        const resumed = coordDb.resumeWork(workId, { resumeChain: false, resetProgress: false, reason: 'transient_failure_retry' })
        if (resumed.queuedWorkIds?.includes(workId)) {
          queueMicrotask(() => void kickScheduler({ workId }))
        }
      } catch (error) {
        if (deps.isStopped(coordDb) || isWriteLeaseLossError(error)) {
          state.transientRetryRestoreNeeded = true
        } else {
          rt.warn?.('ds-bot: transient retry for work %s failed: %s', workId, error?.message ?? error)
        }
      }
    }, boundedDelay)
    timer.unref?.()
    transientRetryTimers.set(workId, { retryId, timer })
  }

  const pauseForTransientRetry = (coordDb, work, active, failure, hadUserMessage, retryCount) => {
    const auth = deps.claimAuthFor(active)
    if (!auth) return false
    const retryId = randomUUID()
    const delay = transientRetryDelayMs(retryCount, failure)
    const pauseDetail = {
      retryId,
      transientRetryCount: retryCount,
      maxAttempts: TRANSIENT_RETRY_MAX_ATTEMPTS,
      retryAt: Date.now() + delay.delayMs,
      inputCommitted: hadUserMessage === true,
      failure,
      ...(delay.providerDelayMs !== undefined ? { providerRetryAfterMs: delay.providerDelayMs } : {}),
    }
    const exceedsCap = delay.exceedsCap === true
    let yielded
    const ackThroughSeq = deps.deliveryAckThroughSeq(active)
    coordDb.transaction(() => {
      if (hadUserMessage === true) deps.ackExactDeliveryIfNeeded(coordDb, active)
      yielded = coordDb.yieldWork({
        workId: work.workId,
        ...auth,
        nextStatus: exceedsCap ? 'needs_verification' : 'paused',
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: active.claimedInboxSeq,
        ...(active.forceSettle ? { respectConflictOnHold: true } : {}),
        ...(hadUserMessage === true && ackThroughSeq !== undefined ? { ackThroughSeq } : {}),
        pauseReason: exceedsCap ? 'transient_failure_retry_after_exceeds_cap' : 'transient_failure_retry',
        pauseDetail: exceedsCap
          ? { ...pauseDetail, message: `Provider asked to wait ${Math.ceil(delay.providerDelayMs)}ms, above the automatic retry wait cap` }
          : pauseDetail,
      })
      if (yielded.yielded === true) {
        coordDb.updateApiMeta?.(work.workId, current => ({ ...current, transientRetryCount: retryCount }))
      }
    })
    if (yielded.yielded !== true) return yielded.requeued === true
    if (!exceedsCap) armTransientRetryTimer(work.workId, retryId, delay.delayMs)
    return true
  }

  const listAllPausedWorks = (coordDb) => coordDb.listWorks({ statuses: ['paused'], limit: null })

  const restoreTransientRetries = () => {
    if (state.disposed || !state.transientRetryRestoreNeeded || rt.readOnly?.() !== undefined) return
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return
      throw error
    }
    if (deps.isStopped(coordDb)) return
    state.transientRetryRestoreNeeded = false
    let paused
    try {
      paused = listAllPausedWorks(coordDb)
    } catch {
      state.transientRetryRestoreNeeded = true
      return
    }
    for (const work of paused) {
      if (work.pauseReason !== 'transient_failure_retry') continue
      const retryId = work.pauseDetail?.retryId
      if (typeof retryId !== 'string' || retryId === '') continue
      const retryAt = Number(work.pauseDetail?.retryAt)
      const delayMs = Number.isFinite(retryAt) ? retryAt - Date.now() : 0
      armTransientRetryTimer(work.workId, retryId, Math.min(Math.max(0, delayMs), TRANSIENT_RETRY_MAX_DELAY_MS))
    }
  }

  const clearRetryTimer = () => {
    if (state.retryTimer !== null) {
      clearTimeout(state.retryTimer)
      state.retryTimer = null
    }
  }

  const clearReconcileTimer = () => {
    if (state.reconcileTimer !== null) {
      clearTimeout(state.reconcileTimer)
      state.reconcileTimer = null
    }
  }

  const watchBusySessionsForIdle = () => {
    const agentsSvc = ctx.get?.('agents')
    if (typeof agentsSvc?.get !== 'function') return
    for (const sid of deps.collectBusySessions()) {
      if (idleWatchers.has(sid)) continue
      const liveAgent = agentsSvc.get(sid)
      if (liveAgent?.status === 'running' && typeof liveAgent.whenIdle === 'function') {
        idleWatchers.add(sid)
        void Promise.resolve(liveAgent.whenIdle()).catch(() => {}).finally(() => {
          idleWatchers.delete(sid)
          // Only kick immediately if the agent actually left `running` (guards against
          // instant-resolving `whenIdle()` stubs spinning the microtask queue).
          if (!state.disposed && liveAgent.status !== 'running') {
            const t = setTimeout(() => { if (!state.disposed) void kickScheduler() }, 0)
            t.unref?.()
          }
        })
      }
    }
  }

  const scheduleRetryIfReady = ({ madeProgress = false } = {}) => {
    if (state.disposed || rt.readOnly?.() !== undefined) {
      clearRetryTimer()
      return
    }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (!isWriteLeaseLossError(error)) throw error
      clearRetryTimer()
      return
    }
    if (deps.isStopped(coordDb)) {
      clearRetryTimer()
      return
    }
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    let hasReady = false
    try {
      hasReady = coordDb.peekReady({ limit: 1 }).length > 0
    } catch {
      hasReady = false
    }
    if (!hasReady) {
      clearRetryTimer()
      state.retryDelayMs = 0
      return
    }
    watchBusySessionsForIdle()
    if (madeProgress) state.retryDelayMs = 0
    if (state.retryTimer !== null) return
    const delay = Math.min(Math.max(state.retryDelayMs, initialMs), maxMs)
    state.retryDelayMs = Math.min(delay * 2, maxMs)
    state.retryTimer = setTimeout(() => {
      state.retryTimer = null
      if (state.disposed) return
      void kickScheduler()
    }, delay)
    state.retryTimer.unref?.()
  }

  const reconcileScheduler = ({ reason = 'runtime_reconcile', kick = true } = {}) => {
    if (state.disposed || rt.readOnly?.() !== undefined) return { swept: 0, kicked: false }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { swept: 0, kicked: false }
      throw error
    }
    if (deps.isStopped(coordDb)) return { swept: 0, kicked: false }
    restoreTransientRetries()
    for (const sessionId of heldAdoptions.keys()) deps.retryHeldAdoptions(sessionId)
    for (const [workId, owner] of adoptionRecoveryClaims.entries()) {
      if (owner?.heldPart === true) deps.verifyHeldPartDeliveryRecovery(workId, owner)
    }
    void deps.scanPendingDirectContinuations()
    let recoveredRunning = 0
    if (state.pumping === null) {
      try {
        for (const work of coordDb.listWorks({ statuses: ['running'], limit: null })) {
          const rec = deps.recoverStrandedRunningWork(work.workId, { reason })
          if (rec?.requeued === true) {
            recoveredRunning += 1
          } else if ((rec?.reason === 'no_unread_waking' || rec?.reason === 'delivery_unverified') && typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') {
            const claimSid = activeWorkClaims.get(work.workId)
            const resolvedSid = work.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
            const roomSid = work.roomId !== undefined && work.botId !== undefined
              ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
              : undefined
            const hasStatusBackend = [resolvedSid, roomSid, claimSid, work.sessionId]
              .some(sid => typeof sid === 'string' && sid !== '' && deps.hasDeliveryStatusBackend(sid))
            const hasHeldCheck = typeof rt.hasHeldPartDelivery === 'function'
              && deps.hasPendingHeldPartForTargets(deps.heldPartTargetsForWork(work, claimSid))
            if (hasStatusBackend || hasHeldCheck) {
              void deps.recoverStrandedRunningWorkAsync(work.workId, { reason, kick }).catch(() => {})
            }
          }
        }
      } catch { /* best-effort */ }
    }
    const busySessionIds = deps.collectExternalWaitSessions(coordDb)
    let healed = { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    if (typeof coordDb.reconcileRuntimeInvariants === 'function') {
      try {
        healed = coordDb.reconcileRuntimeInvariants({ reason, busySessionIds })
      } catch (error) {
        if (!state.disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: runtime coordination reconcile failed: %s', error?.message ?? error)
        }
        return { swept: recoveredRunning, kicked: false }
      }
    }
    for (const item of healed.results ?? []) {
      if (item?.action === 'settled_stranded_child' && item.settled === true) {
        deps.emitWorkSettled({ outcome: item.outcome ?? 'stopped', ...item })
      }
    }
    if (recoveredRunning > 0) healed = { ...healed, swept: (healed.swept ?? 0) + recoveredRunning }
    let hasReady = false
    try {
      hasReady = coordDb.peekReady({ limit: 1 }).length > 0
    } catch {
      hasReady = false
    }
    const shouldKick = kick && (healed.swept > 0 || hasReady)
    if (shouldKick) {
      void kickScheduler()
    }
    return { ...healed, hasReady, kicked: shouldKick, busyCount: busySessionIds.size }
  }

  const scheduleReconcileTick = (baseMs, adaptive) => {
    if (state.disposed || rt.readOnly?.() !== undefined) return
    clearReconcileTimer()
    const delayMs = adaptive ? state.currentReconcileIntervalMs : baseMs
    state.reconcileTimer = setTimeout(() => {
      state.reconcileTimer = null
      if (state.disposed) return
      if (state.pumping !== null || rt.isAdoptingLiveWork?.() === true) {
        if (adaptive) {
          state.quietReconcileTicks = 0
          state.currentReconcileIntervalMs = baseMs
        }
      } else {
        const res = reconcileScheduler({ reason: 'periodic_reconcile' })
        if (adaptive) {
          const quiet = (res?.swept ?? 0) === 0
            && (res?.cancelledWaits ?? 0) === 0
            && (res?.archivedCalls ?? 0) === 0
            && (res?.busyCount ?? 0) === 0
            && res?.hasReady !== true
            && activeWorkClaims.size === 0
            && pendingStrandedVerifications.size === 0
            && heldAdoptions.size === 0
            && adoptionRecoveryClaims.size === 0
          if (quiet) {
            state.quietReconcileTicks += 1
            if (state.quietReconcileTicks >= 3) {
              state.currentReconcileIntervalMs = Math.min(MAX_IDLE_RECONCILE_INTERVAL_MS, state.currentReconcileIntervalMs * 2)
            }
          } else {
            state.quietReconcileTicks = 0
            state.currentReconcileIntervalMs = baseMs
          }
        }
      }
      scheduleReconcileTick(baseMs, adaptive)
    }, delayMs)
    state.reconcileTimer.unref?.()
  }

  const resetReconcileBackoff = () => {
    state.quietReconcileTicks = 0
    if (rt.schedulerReconcileIntervalMs === undefined && state.currentReconcileIntervalMs > SCHEDULER_RECONCILE_INTERVAL_MS) {
      state.currentReconcileIntervalMs = SCHEDULER_RECONCILE_INTERVAL_MS
      if (state.reconcileTimer !== null) scheduleReconcileTick(SCHEDULER_RECONCILE_INTERVAL_MS, true)
    }
  }

  const ensureReconcileTimer = () => {
    if (state.disposed || state.reconcileTimer !== null || rt.readOnly?.() !== undefined) return
    const configured = rt.schedulerReconcileIntervalMs
    if (configured === 0) return
    const adaptive = configured === undefined
    const baseMs = Math.max(50, Number(configured) || SCHEDULER_RECONCILE_INTERVAL_MS)
    state.currentReconcileIntervalMs = baseMs
    state.quietReconcileTicks = 0
    scheduleReconcileTick(baseMs, adaptive)
  }

  const markBatchPairExchangesDelivered = (work, unreadMessages, sessionId) => {
    if (typeof rt.markPairExchangeDelivered !== 'function' || !Array.isArray(unreadMessages)) return
    for (const msg of unreadMessages) {
      const pe = msg?.payload?.pairExchange
      if (pe && typeof pe.id === 'string' && pe.id !== '' && pe.from && pe.to) {
        void Promise.resolve(rt.markPairExchangeDelivered({
          id: pe.id,
          from: pe.from,
          to: pe.to,
          sessionId,
          work: pe.work ?? (work.kind !== 'foreground' ? work.workId : undefined),
        })).catch(() => {})
      } else if (msg?.kind === 'result' && msg.senderBotId && work?.botId && msg.senderBotId !== work.botId) {
        const replyId = msg.callId ?? msg.payload?.replyTo
        if (typeof replyId === 'string' && replyId !== '') {
          void Promise.resolve(rt.markPairExchangeDelivered({
            id: `reply:${replyId}`,
            from: msg.senderBotId,
            to: work.botId,
            sessionId,
            work: work.workId,
          })).catch(() => {})
        }
      }
    }
  }

  const markWorkDeliveredPairs = (workOrId, throughSeq, sessionId, { consumesInbox, exactSeq } = {}) => {
    if (typeof rt.markPairExchangeDelivered !== 'function') return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.isClosed?.() || deps.isStopped(coordDb)) return
    const work = typeof workOrId === 'string' ? coordDb.getWork(workOrId) : workOrId
    if (!work) return
    if (consumesInbox === false) return
    const activeDelivery = work.meta?.activeDelivery && typeof work.meta.activeDelivery === 'object'
      ? work.meta.activeDelivery
      : undefined
    const matchesActiveDelivery = typeof work.activeDeliveryKey === 'string'
      && work.activeDeliveryKey !== ''
      && activeDelivery?.idempotencyKey === work.activeDeliveryKey
    if (matchesActiveDelivery && activeDelivery.consumesInbox === false) return
    const resolvedExactSeq = Number.isInteger(exactSeq) && exactSeq > 0
      ? exactSeq
      : (exactSeq === undefined
          && matchesActiveDelivery
          && Number.isInteger(activeDelivery.exactSeq)
          && activeDelivery.exactSeq > 0
          ? activeDelivery.exactSeq
          : null)
    if (resolvedExactSeq !== null) {
      try {
        const rows = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: 500 })
          .filter(row => row.seq === resolvedExactSeq)
        markBatchPairExchangesDelivered(work, rows, sessionId ?? work.sessionId)
      } catch { /* best-effort */ }
      return
    }
    const bound = Number.isInteger(throughSeq) && throughSeq > 0
      ? throughSeq
      : Math.max(work.lastDeliveredSeq ?? 0, work.claimedInboxSeq ?? 0)
    if (bound <= 0) return
    try {
      const rows = coordDb.listInbox(work.workId, { unreadOnly: false, includeNotes: false, limit: 500 })
        .filter(row => row.seq <= bound)
      markBatchPairExchangesDelivered(work, rows, sessionId ?? work.sessionId)
    } catch { /* best-effort */ }
  }

  async function dispatchClaimedWork(claim, { onError, syncCallerWaiting = false } = {}) {
    const coordDb = rt.coordDb
    const dispatchLease = rt.teamWriteLease?.()
    if (!deps.hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
    const { work, claimToken, claimedRevision, claimedInboxSeq, unreadMessages, notes } = claim
    // Group-relay-managed room_call / room_caller works are orchestrated by `groups.js`, never raw-dispatched.
    if (work.kind === 'room_work' && work.originKind === 'group') {
      coordDb.yieldWork({
        workId: work.workId,
        claimToken,
        nextStatus: 'waiting',
        expectedRevision: claimedRevision,
        expectedInboxSeq: claimedInboxSeq,
        releaseOnConflict: false,
      })
      return 'deferred'
    }
    // Never emit a ghost `(continue work)` turn into a user's foreground chat when no waking inbox message exists.
    if (work.kind === 'foreground' && unreadMessages.length === 0) {
      coordDb.yieldWork({
        workId: work.workId,
        claimToken,
        nextStatus: 'idle',
        expectedRevision: claimedRevision,
        expectedInboxSeq: claimedInboxSeq,
      })
      return 'yielded'
    }
    // Card receipts re-delivered through coordination must run as their own
    // single-message turn ahead of mixed plain batches: DSH ReactLoopInbox
    // claims only one next-turn message per turn, so dispatching a card
    // receipt first with an exact-seq ack ensures it immediately answers a
    // suspended bridged call while leaving earlier/later plain rows unread
    // for the next turn.
    const inboxParts = partitionInboxParts(unreadMessages)
    const isPartialDelivery = inboxParts.length > 1
    const selectedPart = isPartialDelivery
      ? (inboxParts.find(part => part.receipt) ?? inboxParts[0])
      : inboxParts[0]
    const partMessages = selectedPart.messages
    const exactSeq = isPartialDelivery && partMessages.length === 1 && Number.isInteger(partMessages[0]?.seq)
      ? partMessages[0].seq
      : null

    // When delivering a single partitioned receipt ahead of mixed unread rows,
    // read explicit session targeting strictly from `partMessages` so an
    // unselected plain message's older `payload.sessionId` never misroutes it.
    const explicitSessionId = work.kind === 'foreground'
      ? (partMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId
        ?? (isPartialDelivery ? undefined : unreadMessages.find(m => typeof m.payload?.sessionId === 'string' && m.payload.sessionId !== '')?.payload?.sessionId))
      : undefined
    const sessionId = explicitSessionId || rt.resolveLogicalSession?.(work.logicalAddress) || work.sessionId
    if (!sessionId) {
      const unresolvableErr = Object.assign(
        new Error(`No active session for ${work.logicalAddress}`),
        { code: 'coordination/unresolvable_address' },
      )
      onError?.(work.workId, unresolvableErr)
      if (work.kind !== 'foreground') {
        const notifyParents = !syncCallerWaiting
        const res = coordDb.settleWork({
          workId: work.workId,
          outcome: 'failed',
          force: true,
          notifyParents,
          summary: unresolvableErr.message,
          error: { code: unresolvableErr.code, message: unresolvableErr.message },
        })
        if (res.settled) {
          deps.emitWorkSettled({ outcome: 'failed', notifyParents, ...res })
          for (const wId of [...(res.wokenParents ?? []), ...(res.wokenAskers ?? [])]) pendingWorkIds.add(wId)
        }
      } else {
        coordDb.yieldWork({ workId: work.workId, claimToken, nextStatus: 'idle', expectedRevision: claimedRevision, expectedInboxSeq: claimedInboxSeq })
      }
      return 'settled'
    }

    // Enforce strict 1:1 active claim mutual exclusion on every session (DSH & local CLI alike),
    // never stealing a session already running a user turn. Folder-level locks are intentionally
    // absent so Bots (including multiple local CLI Bots) can work concurrently in a shared folder;
    // file-level safety belongs to per-file locking and CAS version checks in the filesystem layer.
    const cliCap = rt.localAgentCapability?.(work.botId)
    if (deps.isSessionDispatchBlockedBySwitch(sessionId)) {
      coordDb.requeueInterruptedWork(work.workId, { reason: deps.isSessionSamePartStalled(sessionId) ? 'part_switch_stalled' : 'part_switching' })
      return 'deferred'
    }
    if (deps.pruneStaleActiveClaim(sessionId) !== undefined) {
      coordDb.requeueInterruptedWork(work.workId, { reason: cliCap?.serialPerSession ? 'cli_session_busy' : 'session_busy' })
      return 'deferred'
    }

    if (!explicitSessionId && sessionId !== work.sessionId) {
      coordDb.rebindSession(work.workId, sessionId)
    }

    const throughSeq = exactSeq !== null ? 0 : claimedInboxSeq
    const effectiveClaimedInboxSeq = exactSeq !== null ? (work.lastConsumedSeq ?? 0) : claimedInboxSeq
    const { deliveryKey } = coordDb.beginDeliveryAttempt({
      workId: work.workId,
      claimToken,
      throughSeq,
      ...(exactSeq !== null ? { exactSeq } : {}),
      sessionId,
    })

    const claimRecord = {
      workId: work.workId,
      claimToken,
      claimedRevision,
      claimedInboxSeq: effectiveClaimedInboxSeq,
      deliveryKey,
      throughSeq,
      exactSeq,
      logicalAddress: work.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(work.workId, sessionId)

    let enqueued = false
    let sendAttempted = false
    try {
      await boundedDispatchStage(
        Promise.resolve().then(() => rt.ensureCapabilities?.(sessionId, { activationTimeoutMs: deps.activationTimeoutMs(), activationCancelTimeoutMs: deps.activationCancelTimeoutMs() })),
        'capability check',
        sessionId,
        capabilityCheckTimeoutMs(),
      )
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      const agent = await boundedDispatchStage(
        Promise.resolve().then(() => rt.resolveAgent(sessionId, { activationTimeoutMs: deps.activationTimeoutMs(), activationCancelTimeoutMs: deps.activationCancelTimeoutMs() })),
        'session activation',
        sessionId,
        deps.activationTimeoutMs(),
      )
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      const caps = dshCapabilities(agent)

      if (caps.zeroWakeNote && typeof agent.appendNote === 'function') {
        const claimedNotes = notes.map(note => ({ work, workId: work.workId, note }))
        const sessionNotes = !coordDb.isClosed()
          ? deps.collectUnreadNotesForSession(coordDb, sessionId, { hintWorkId: work.workId })
          : []
        if (sessionNotes.length > 0 || claimedNotes.length > 0) {
          const committedCandidates = []
          deps.appendStoredNotesToAgent(
            agent,
            sessionNotes.length > 0 ? [...sessionNotes, ...claimedNotes] : claimedNotes,
            { sessionId, committedCandidates },
          )
          if (committedCandidates.length > 0) {
            await deps.ackCommittedNotesAfterPersist(sessionId, agent, committedCandidates, { coordDb, dispatchLease })
          }
        }
      }

      // Collect attachments strictly from the part being delivered so plain-message
      // images/files never leak onto a secret card receipt (which would disqualify
      // the receipt from card-answer folding).
      const buildPartMessage = (part) => {
        const msgs = part.messages
        const body = formatInboxBatch(work, msgs)
        const partImages = msgs.flatMap(m => (Array.isArray(m.payload?.images) ? m.payload.images : []))
        const partFiles = msgs.flatMap(m => [
          ...(Array.isArray(m.payload?.files) ? m.payload.files : []),
          ...(Array.isArray(m.payload?.workMeta?.files) && !Array.isArray(m.payload?.files) ? m.payload.workMeta.files : []),
        ])
        const lastMsg = msgs.at(-1)
        const msgPayload = lastMsg?.payload ?? {}
        const extraSource = msgPayload.source && typeof msgPayload.source === 'object' ? msgPayload.source : {}
        const resolvedRole = msgPayload.role
          ?? msgPayload.callMeta?.role
          ?? msgPayload.workMeta?.role
          ?? (lastMsg?.kind === 'ask' ? 'ask_back' : lastMsg?.kind === 'answer' ? 'answer' : lastMsg?.kind === 'result' ? 'reply' : 'request')
        const resolvedRoomId = msgPayload.roomId ?? msgPayload.workMeta?.roomId ?? work.roomId
        const resolvedImOrigin = msgPayload.imOrigin ?? msgPayload.workMeta?.imOrigin ?? work.imOrigin
        const resolvedWorkRef = msgPayload.workRef ?? msgPayload.source?.workRef ?? work.workRef
        const resolvedReplyTo = msgPayload.replyTo ?? msgPayload.source?.replyTo
        const resolvedSenderName = msgPayload.senderName ?? msgPayload.source?.senderName ?? rt.botOf?.(lastMsg?.senderBotId)?.name
        const resolvedLength = typeof msgPayload.length === 'number'
          ? msgPayload.length
          : (typeof msgPayload.workMeta?.length === 'number' ? msgPayload.workMeta.length : undefined)
        const resolvedDisplayLength = typeof msgPayload.displayLength === 'number'
          ? msgPayload.displayLength
          : (typeof msgPayload.workMeta?.displayLength === 'number' ? msgPayload.workMeta.displayLength : undefined)
        const resolvedWorkField = work.kind !== 'foreground'
          ? work.workId
          : (typeof msgPayload.work === 'string' && !msgPayload.work.startsWith('fg:') ? msgPayload.work : undefined)
        const exchangeId = msgPayload.exchangeId ?? deliveryKey
        const resolvedCallId = typeof msgPayload.callId === 'string' && msgPayload.callId !== '' ? msgPayload.callId : undefined
        const resolvedRootCallId = typeof msgPayload.rootCallId === 'string' && msgPayload.rootCallId !== '' ? msgPayload.rootCallId : undefined
        return createUserMessage({
          content: [
            { type: 'text', text: body || '(continue work)' },
            ...partImages.map(attachment => ({ type: 'image', attachment })),
            ...partFiles.map(attachment => ({ type: 'file', attachment })),
          ],
          source: {
            ...extraSource,
            kind: SOURCE_KIND,
            form: 'relay',
            role: resolvedRole,
            exchangeId,
            transferId: msgPayload.transferId ?? extraSource.transferId ?? deliveryKey,
            idempotencyKey: deliveryKey,
            coordWorkId: work.workId,
            ...(exactSeq !== null ? { coordExactSeq: exactSeq } : { coordThroughSeq: throughSeq }),
            coordRevision: claimedRevision,
            coordClaimToken: claimToken,
            coordDeliveryKey: deliveryKey,
            ...(resolvedCallId !== undefined ? { callId: resolvedCallId } : {}),
            ...(resolvedRootCallId !== undefined ? { rootCallId: resolvedRootCallId } : {}),
            ...(resolvedWorkField ? { work: resolvedWorkField } : {}),
            ...(resolvedRoomId ? { roomId: resolvedRoomId } : {}),
            ...(resolvedWorkRef ? { workRef: resolvedWorkRef } : {}),
            ...(resolvedReplyTo ? { replyTo: resolvedReplyTo } : {}),
            ...(resolvedSenderName ? { senderName: resolvedSenderName } : {}),
            ...(resolvedImOrigin ? { imOrigin: resolvedImOrigin } : {}),
            ...(resolvedLength !== undefined ? { length: resolvedLength } : {}),
            ...(resolvedDisplayLength !== undefined ? { displayLength: resolvedDisplayLength } : {}),
            ...(lastMsg?.senderBotId ? { senderSessionId: lastMsg.senderBotId } : {}),
          },
        })
      }
      const partMessage = buildPartMessage(selectedPart)
      const useSteer = (partMessages.at(-1)?.payload ?? {}).steer === true && cliCap?.supportsSteer !== false

      const latestBeforeSend = coordDb.getWork(work.workId)
      const stillOwnsClaim = latestBeforeSend?.status === 'running'
        && latestBeforeSend.claimToken === claimToken
        && latestBeforeSend.activeDeliveryKey === deliveryKey
      const stillValid = stillOwnsClaim && latestBeforeSend.sessionId === sessionId
      if (!stillValid) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        if (stillOwnsClaim && !deps.isStopped(coordDb)) {
          // Session was rebound (e.g. foreground part rollover) while awaiting `resolveAgent`,
          // before anything was sent: release our SQLite claim and requeue for the new session.
          try {
            coordDb.transaction(() => {
              const current = coordDb.getWork(work.workId)
              if (current?.status === 'running' && current.claimToken === claimToken && current.activeDeliveryKey === deliveryKey && current.sessionId !== sessionId) {
                coordDb.reconcileDeliveryStatus({ workId: work.workId, deliveryStatus: { status: 'not_found' } })
              }
            })
          } catch {}
        }
        return latestBeforeSend === undefined || ['done', 'failed', 'stopped'].includes(latestBeforeSend.status) ? 'stopped' : 'deferred'
      }

      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      sendAttempted = true
      if (useSteer && typeof agent.steer === 'function') {
        agent.steer(partMessage, { idempotencyKey: deliveryKey })
      } else {
        agent.followup(partMessage, { idempotencyKey: deliveryKey })
      }
      enqueued = true
      await boundedDispatchStage(
        Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
        'session flush',
        sessionId,
        deps.flushTimeoutMs(),
      )
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        return 'stopped'
      }
      markBatchPairExchangesDelivered(work, partMessages, sessionId)
      return 'dispatched'
    } catch (error) {
      if (enqueued) {
        if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          deps.releaseClaimRecord(sessionId, claimRecord)
          return 'stopped'
        }
        // Message was already enqueued into DSH live inbox before flush threw:
        // keep activeClaims & coordDb delivery intact (never drop or double-deliver).
        markBatchPairExchangesDelivered(work, partMessages, sessionId)
        if (error && typeof error === 'object') error.delivered = true
        rt.warn?.('ds-bot: post-enqueue flush for work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        onError?.(work.workId, error)
        return 'dispatched'
      }
      if (sendAttempted && error && typeof error === 'object') error.sendAttempted = true
      deps.releaseClaimRecord(sessionId, claimRecord)
      if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
        return 'stopped'
      }
      rt.warn?.('ds-bot: dispatching work %s to %s failed: %s', work.workId, sessionId, error?.message ?? error)
      onError?.(work.workId, error)

      if (work.kind !== 'foreground' && (isNotFoundSessionError(error) || error?.code === 'bot/unknown')) {
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
        const notifyParents = !syncCallerWaiting
        let res
        try {
          res = coordDb.settleWork({
            workId: work.workId,
            outcome: 'failed',
            force: true,
            notifyParents,
            summary: String(error?.message ?? error),
            error: { code: error.code, message: error.message },
          })
        } catch (settleError) {
          if (deps.isStopped(coordDb) || isWriteLeaseLossError(settleError)) return 'stopped'
          throw settleError
        }
        if (res.settled) {
          deps.emitWorkSettled({ outcome: 'failed', notifyParents, ...res })
          for (const wId of [...(res.wokenParents ?? []), ...(res.wokenAskers ?? [])]) pendingWorkIds.add(wId)
        }
        return 'failed'
      }

      const matchesOriginalDelivery = (current) => current !== undefined
        && current.status === 'running'
        && current.claimToken === claimToken
        && current.activeDeliveryKey === deliveryKey
        && current.sessionId === sessionId

      let status
      try {
        status = sendAttempted !== true
          ? { status: 'not_found' }
          : await deps.queryDeliveryStatusCancellable(sessionId, { idempotencyKey: deliveryKey }, deps.activationTimeoutMs())
      } catch (statusError) {
        if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(statusError)) return 'stopped'
        rt.warn?.('ds-bot: delivery status check after dispatch error for %s failed: %s', work.workId, statusError?.message ?? statusError)
        let pauseResult
        try {
          pauseResult = coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return undefined
            return coordDb.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: 'delivery_status_unreadable',
              detail: {
                sessionId,
                deliveryKey,
                dispatchError: String(error?.message ?? error),
                statusError: String(statusError?.message ?? statusError),
              },
            })
          })
        } catch (pauseError) {
          if (deps.isStopped(coordDb) || isWriteLeaseLossError(pauseError)) return 'stopped'
          throw pauseError
        }
        return pauseResult === undefined ? 'reconciled' : 'paused'
      }

      if (!deps.hasDispatchLease(coordDb, dispatchLease)) return 'stopped'
      if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return 'reconciled'
      if (status.status === 'running' || status.status === 'queued') {
        activeClaims.set(sessionId, claimRecord)
        activeWorkClaims.set(work.workId, sessionId)
        markBatchPairExchangesDelivered(work, partMessages, sessionId)
        if (error && typeof error === 'object') {
          error.delivered = true
          error.adoptedLive = true
        }
      } else {
        try {
          coordDb.transaction(() => {
            if (!matchesOriginalDelivery(coordDb.getWork(work.workId))) return { action: 'stale_snapshot' }
            return coordDb.reconcileDeliveryStatus({
              workId: work.workId,
              deliveryStatus: status,
              expectedClaimToken: claimToken,
              expectedDeliveryKey: deliveryKey,
            })
          })
        } catch (reconcileError) {
          if (deps.isStopped(coordDb) || isWriteLeaseLossError(reconcileError)) return 'stopped'
          throw reconcileError
        }
      }
      return 'reconciled'
    }
  }

  async function runSchedulerWave() {
    let madeProgress = false
    await deps.scanPendingDirectContinuations()
    const runAll = state.pendingPumpAll
    const runWorkIds = [...pendingWorkIds]
    const runBotIds = [...pendingBotIds]
    state.pendingPumpAll = false
    pendingWorkIds.clear()
    pendingBotIds.clear()

    const deferredWorkIds = new Set()
    const maxBatch = 64
    let dispatched = 0

    const notifyError = (failedWorkId, err) => {
      const listeners = dispatchErrorListeners.get(failedWorkId)
      if (listeners === undefined) return
      for (const entry of listeners) entry.fn(err)
    }

    const claimAndDispatch = async (filter) => {
      try {
        if (rt.readOnly?.() !== undefined || deps.isStopped(rt.coordDb)) return false
        const claim = rt.coordDb.claimReady({
          ...filter,
          excludeWorkIds: deferredWorkIds,
          excludeSessionIds: deps.collectBusySessions(),
          candidateFilter: (candidate) => {
            if (rt.startupDispatchHoldReason?.(candidate) !== undefined) return false
            if (pendingContinuationRebinds.has(candidate?.workId)) return false
            const resolvedSid = candidate?.logicalAddress ? rt.resolveLogicalSession?.(candidate.logicalAddress) : undefined
            const targetSid = resolvedSid ?? candidate?.sessionId
            if (deps.isSessionDispatchBlockedBySwitch(targetSid)) return false
            return true
          },
        })
        if (!claim) return false
        deps.beginWorkDispatch(claim.work.workId)
        let outcome
        try {
          const listeners = dispatchErrorListeners.get(claim.work.workId)
          const syncCallerWaiting = listeners !== undefined && [...listeners].some(entry => entry.suppressParentNotify)
          outcome = await dispatchClaimedWork(claim, {
            onError: notifyError,
            syncCallerWaiting,
          })
        } finally {
          deps.endWorkDispatch(claim.work.workId)
        }
        if (outcome === 'stopped') return false
        if (outcome === 'deferred' || outcome === 'reconciled') deferredWorkIds.add(claim.work.workId)
        if (outcome === 'dispatched' || outcome === 'settled' || outcome === 'yielded') madeProgress = true
        dispatched += 1
        return true
      } catch (error) {
        if (state.disposed || isWriteLeaseLossError(error)) return false
        throw error
      }
    }

    for (const targetWorkId of runWorkIds) {
      if (dispatched >= maxBatch) break
      await claimAndDispatch({ workId: targetWorkId })
    }
    if (!runAll) {
      for (const targetBotId of runBotIds) {
        while (dispatched < maxBatch) {
          const more = await claimAndDispatch({ botId: targetBotId })
          if (!more) break
        }
      }
    } else {
      while (dispatched < maxBatch) {
        const more = await claimAndDispatch({})
        if (!more) break
      }
    }
    return madeProgress
  }

  function kickScheduler({ botId, workId, throwOnError = false, suppressParentNotify = true } = {}) {
    if (state.disposed || rt.readOnly?.() !== undefined) return Promise.resolve()
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return Promise.resolve()
      throw error
    }
    if (deps.isStopped(coordDb)) return Promise.resolve()
    restoreTransientRetries()
    resetReconcileBackoff()
    ensureReconcileTimer()

    if (typeof workId === 'string' && workId !== '') pendingWorkIds.add(workId)
    else if (typeof botId === 'string' && botId !== '') pendingBotIds.add(botId)
    else state.pendingPumpAll = true

    let capturedError
    let listenerEntry
    if (throwOnError && typeof workId === 'string' && workId !== '') {
      listenerEntry = { fn: (err) => { capturedError = err }, suppressParentNotify: suppressParentNotify !== false }
      let set = dispatchErrorListeners.get(workId)
      if (set === undefined) dispatchErrorListeners.set(workId, set = new Set())
      set.add(listenerEntry)
    }

    if (state.pumping === null) {
      state.pumping = (async () => {
        let madeProgress = false
        try {
          while (!state.disposed && (state.pendingPumpAll || pendingWorkIds.size > 0 || pendingBotIds.size > 0)) {
            if (await runSchedulerWave()) madeProgress = true
          }
        } catch (error) {
          if (!isWriteLeaseLossError(error)) throw error
        } finally {
          state.pumping = null
          void deps.scanPendingDirectContinuations()
          scheduleRetryIfReady({ madeProgress })
        }
      })()
    }

    if (!listenerEntry) return state.pumping
    return state.pumping.finally(() => {
      const set = dispatchErrorListeners.get(workId)
      set?.delete(listenerEntry)
      if (set?.size === 0) dispatchErrorListeners.delete(workId)
    }).then(() => {
      if (capturedError !== undefined) throw capturedError
    })
  }

  return {
    dshCapabilities,
    runPromptGates,
    registerPromptGate,
    isCardReceiptInboxMessage,
    partitionInboxParts,
    formatInboxBatch,
    capabilityCheckTimeoutMs,
    isActivationClassDispatchError,
    clearTransientRetryTimer,
    hookCoordDbTimerCleanup,
    transientRetryDelayMs,
    transientRetryCountOf,
    resetTransientRetryCount,
    armTransientRetryTimer,
    pauseForTransientRetry,
    listAllPausedWorks,
    restoreTransientRetries,
    clearRetryTimer,
    clearReconcileTimer,
    watchBusySessionsForIdle,
    scheduleRetryIfReady,
    reconcileScheduler,
    scheduleReconcileTick,
    resetReconcileBackoff,
    ensureReconcileTimer,
    markBatchPairExchangesDelivered,
    markWorkDeliveredPairs,
    dispatchClaimedWork,
    kickScheduler,
  }
}
