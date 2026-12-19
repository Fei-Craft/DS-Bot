import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { boundedDispatchStage } from '../dispatch-stage.js'
import { serviceOf } from '../services.js'
import { isWriteLeaseLossError, SCHEDULER_RETRY_INITIAL_MS, SCHEDULER_RETRY_MAX_MS, PENDING_DIRECT_CONTINUATIONS } from './helpers.js'

export function createDirectContinuations({ rt, state, deps = {} }) {
  const { ctx } = rt
  const {
    activeClaims,
    activeWorkClaims,
    continuationPumps,
    pendingContinuationFlushes,
    pendingContinuationRebinds,
    preStepAcceptedContinuations,
  } = state

  const liveInboxHasPendingMessages = (sessionId) => {
    const inbox = ctx.get?.('agents')?.get?.(sessionId)?.inbox
    return (inbox?.nextStep?.length ?? 0) > 0 || (inbox?.nextTurn?.length ?? 0) > 0
  }

  const adoptDirectContinuation = (sessionId, source) => {
    if (source?.coordDirectContinuation !== true || typeof source.coordWorkId !== 'string' || source.coordWorkId === '') return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (deps.isStopped(coordDb)) return undefined
    const workId = source.coordWorkId
    const work = coordDb.getWork(workId)
    if (rt.startupDispatchHoldReason?.(work) !== undefined) return undefined
    const deliveryKey = typeof source.idempotencyKey === 'string' && source.idempotencyKey !== ''
      ? source.idempotencyKey
      : `coord-direct:${workId}:${typeof source.callId === 'string' && source.callId !== '' ? source.callId : randomUUID()}`
    const continuationToken = typeof source.coordContinuationToken === 'string' && source.coordContinuationToken !== ''
      ? source.coordContinuationToken
      : undefined
    const existingForWork = activeWorkClaims.get(workId)
    if (existingForWork !== undefined) {
      const existing = deps.pruneStaleActiveClaim(existingForWork)
      if (existing !== undefined && existing.workId === workId) {
        return existingForWork === sessionId
          && existing.deliveryKey === deliveryKey
          && existing.continuationToken === continuationToken
          ? { ...existing, alreadyClaimed: true, reusedInMemory: true, claimRecord: existing }
          : undefined
      }
      if (activeWorkClaims.get(workId) === existingForWork) activeWorkClaims.delete(workId)
    }
    if (deps.pruneStaleActiveClaim(sessionId) !== undefined) return undefined
    let claim
    try {
      claim = coordDb.claimDirectContinuation?.({
        workId,
        owner: 'user-card-reply',
        sessionId,
        idempotencyKey: deliveryKey,
        continuationToken,
        ignoreWaitTargetIds: [typeof source.coordWaitTarget === 'string' ? source.coordWaitTarget : undefined].filter(Boolean),
      })
    } catch (error) {
      if (!state.disposed && !isWriteLeaseLossError(error)) {
        rt.warn?.('ds-bot: claiming direct continuation for work %s failed: %s', workId, error?.message ?? error)
      }
      return undefined
    }
    if (claim?.claimed !== true) return undefined
    const claimRecord = {
      workId,
      claimToken: claim.claimToken,
      claimedRevision: claim.claimedRevision,
      claimedInboxSeq: claim.claimedInboxSeq,
      deliveryKey: claim.deliveryKey,
      continuationToken,
      throughSeq: claim.throughSeq,
      exactSeq: null,
      consumesInbox: false,
      logicalAddress: claim.work?.logicalAddress,
    }
    activeClaims.set(sessionId, claimRecord)
    activeWorkClaims.set(workId, sessionId)
    return {
      ...claimRecord,
      alreadyClaimed: claim.alreadyClaimed === true,
      reusedInMemory: false,
      claimRecord,
    }
  }

  const clearPendingContinuationRetryTimer = () => {
    if (state.pendingContinuationRetryTimer !== null) {
      clearTimeout(state.pendingContinuationRetryTimer)
      state.pendingContinuationRetryTimer = null
    }
  }

  const schedulePendingContinuationRetry = () => {
    if (state.disposed || rt.readOnly?.() !== undefined || state.pendingContinuationRetryTimer !== null) return
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const delay = Math.min(Math.max(state.pendingContinuationRetryDelayMs, initialMs), maxMs)
    state.pendingContinuationRetryDelayMs = Math.min(delay * 2, maxMs)
    state.pendingContinuationRetryTimer = setTimeout(() => {
      state.pendingContinuationRetryTimer = null
      if (state.disposed) return
      void scanPendingDirectContinuations()
    }, delay)
    state.pendingContinuationRetryTimer.unref?.()
  }

  const pendingContinuationsOf = work => (
    Array.isArray(work?.meta?.[PENDING_DIRECT_CONTINUATIONS])
      ? work.meta[PENDING_DIRECT_CONTINUATIONS].filter(item => item && typeof item === 'object')
      : []
  )

  const updatePendingContinuations = (coordDb, workId, update) => {
    if (typeof coordDb.updateWorkMeta !== 'function') return undefined
    return coordDb.updateWorkMeta(workId, (meta) => {
      const nextMeta = { ...(meta ?? {}) }
      const current = Array.isArray(nextMeta[PENDING_DIRECT_CONTINUATIONS]) ? nextMeta[PENDING_DIRECT_CONTINUATIONS] : []
      const next = update(current.slice())
      if (next.length > 0) nextMeta[PENDING_DIRECT_CONTINUATIONS] = next
      else delete nextMeta[PENDING_DIRECT_CONTINUATIONS]
      return nextMeta
    })
  }

  const putPendingContinuation = (coordDb, item) => {
    const durable = {
      ...item,
      continuationToken: typeof item.continuationToken === 'string' && item.continuationToken !== '' ? item.continuationToken : randomUUID(),
      state: item.state === 'enqueued' ? 'enqueued' : 'pending',
    }
    updatePendingContinuations(coordDb, item.workId, (items) => {
      const rest = items.filter(existing => existing.idempotencyKey !== item.idempotencyKey)
      return [...rest, durable]
    })
    return durable
  }

  const dropPendingContinuation = (coordDb, workId, idempotencyKey, continuationToken) => {
    updatePendingContinuations(coordDb, workId, items => items.filter(item => item.idempotencyKey !== idempotencyKey
      || (continuationToken !== undefined && item.continuationToken !== continuationToken)))
  }

  const markPendingContinuationEnqueued = (coordDb, workId, idempotencyKey, continuationToken, claim) => {
    updatePendingContinuations(coordDb, workId, items => items.map(item => (
      item.idempotencyKey === idempotencyKey && item.continuationToken === continuationToken
        ? { ...item, state: 'enqueued', claimToken: claim?.claimToken, enqueuedAt: Date.now() }
        : item
    )))
  }

  const rebindPendingContinuation = (coordDb, workId, idempotencyKey, continuationToken, nextSessionId) => {
    let rebound
    updatePendingContinuations(coordDb, workId, items => items.map((item) => {
      if (item.idempotencyKey === idempotencyKey && item.continuationToken === continuationToken) {
        rebound = { ...item, sessionId: nextSessionId }
        return rebound
      }
      return item
    }))
    return rebound
  }

  const resolveLiveContinuationSession = (work, item) => {
    const isRetired = sid => typeof sid === 'string' && sid !== '' && rt.pastOwners?.has?.(sid) === true
    const liveCandidate = sid => (typeof sid === 'string' && sid !== '' && !isRetired(sid) ? sid : undefined)
    const logicalSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const liveLogicalSid = liveCandidate(logicalSid)
    if (liveLogicalSid !== undefined) return liveLogicalSid
    if (typeof work?.roomId === 'string' && work.roomId !== '' && typeof work?.botId === 'string' && work.botId !== '' && typeof rt.roomOf === 'function') {
      const room = rt.roomOf(work.roomId)
      if (room === undefined) return undefined
      if (!Array.isArray(room.members) || !room.members.includes(work.botId)) return undefined
      return liveCandidate(room.sessions?.[work.botId])
    }
    if (typeof work?.logicalAddress === 'string' && work.logicalAddress.startsWith('room:') && typeof rt.resolveLogicalSession === 'function') {
      return undefined
    }
    if (typeof work?.sessionId === 'string' && work.sessionId !== '' && work.sessionId !== item?.sessionId) {
      return liveCandidate(work.sessionId)
    }
    if (isRetired(item?.sessionId)) return undefined
    return liveCandidate(work?.sessionId) ?? liveCandidate(item?.sessionId)
  }

  const liveSessionForFlush = (sessionId) => {
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const direct = typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined
    if (direct !== undefined) return direct
    const agentsSvc = serviceOf(ctx, 'agents')
    return typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined
  }

  const retirePendingContinuationAfterFlush = (coordDb, sessionId, source) => {
    const workId = source?.coordWorkId
    const idempotencyKey = source?.idempotencyKey
    const continuationToken = source?.coordContinuationToken
    if (typeof workId !== 'string' || workId === ''
      || typeof idempotencyKey !== 'string' || idempotencyKey === ''
      || typeof continuationToken !== 'string' || continuationToken === '') return
    const dispatchLease = rt.teamWriteLease?.()
    if (!deps.hasDispatchLease(coordDb, dispatchLease)) return
    const flushKey = deps.preStepContinuationKey(sessionId, source)
    if (pendingContinuationFlushes.has(flushKey)) return
    const run = (async () => {
      // Never start the checkpoint synchronously inside `session/event` dispatch: another
      // listener registered after this one may still be the persistence writer enqueueing
      // this very event. Yielding first makes the flush observe the complete live batch.
      await Promise.resolve()
      try {
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) return
        const session = liveSessionForFlush(sessionId)
        if (session === undefined) return
        const flushed = await ctx.sessions?.flush?.(session)
        if (flushed === false) return
        if (deps.hasDispatchLease(coordDb, dispatchLease)) {
          dropPendingContinuation(coordDb, workId, idempotencyKey, continuationToken)
          preStepAcceptedContinuations.delete(flushKey)
        }
      } catch (error) {
        if (!state.disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: durable flush for direct continuation %s on %s failed: %s', idempotencyKey, sessionId, error?.message ?? error)
        }
      } finally {
        if (pendingContinuationFlushes.get(flushKey) === run) pendingContinuationFlushes.delete(flushKey)
      }
    })()
    pendingContinuationFlushes.set(flushKey, run)
  }

  const continuationTerminal = work => work === undefined || work.status === 'done' || work.status === 'failed' || work.status === 'stopped'

  const beginContinuationRebind = (id) => {
    pendingContinuationRebinds.set(id, (pendingContinuationRebinds.get(id) ?? 0) + 1)
  }

  const endContinuationRebind = (id) => {
    const next = (pendingContinuationRebinds.get(id) ?? 0) - 1
    if (next <= 0) pendingContinuationRebinds.delete(id)
    else pendingContinuationRebinds.set(id, next)
  }

  async function probeOldContinuationAdmission({
    oldSessionId, workId, item, wasPreviouslyClaimedOnOld, hasStatusBackend, hasColdInboxReader, matchesPendingMessage,
  }) {
    let admittedOnOld = false
    let unverified = false
    beginContinuationRebind(workId)
    deps.beginWorkDispatch(workId)
    try {
      if (hasStatusBackend) {
        try {
          const status = await deps.queryDeliveryStatusCancellable(
            oldSessionId,
            { idempotencyKey: item.idempotencyKey },
            deps.activationTimeoutMs(),
          )
          if (status?.consumed === true || (status?.status !== undefined && status.status !== 'not_found')) {
            admittedOnOld = true
          } else if (status?.truncated === true && wasPreviouslyClaimedOnOld) {
            unverified = true
          }
        } catch (error) {
          if (deps.isActivationClassDispatchError(error)) {
            unverified = true
            schedulePendingContinuationRetry()
          } else if (wasPreviouslyClaimedOnOld) {
            unverified = true
          }
        }
      }
      if (!admittedOnOld && !unverified && hasColdInboxReader) {
        try {
          const coldInbox = await boundedDispatchStage(
            Promise.resolve().then(() => rt.readSessionInbox(oldSessionId, { allowHydration: false })),
            'cold inbox check',
            oldSessionId,
            deps.activationTimeoutMs(),
          )
          if ([...(coldInbox?.nextStep ?? []), ...(coldInbox?.nextTurn ?? [])].some(msg => matchesPendingMessage(item, msg))) {
            admittedOnOld = true
          }
        } catch (error) {
          if (deps.isActivationClassDispatchError(error)) {
            unverified = true
            schedulePendingContinuationRetry()
          } else if (wasPreviouslyClaimedOnOld || !hasStatusBackend) {
            unverified = true
            if (!hasStatusBackend) schedulePendingContinuationRetry()
          }
        }
      }
    } finally {
      deps.endWorkDispatch(workId)
      endContinuationRebind(workId)
    }
    return { admittedOnOld, unverified }
  }

  async function pumpDirectContinuation(workId, wantedKey) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const dispatchLease = rt.teamWriteLease?.()
    if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
    const pumpKey = `${workId}:${wantedKey ?? '*'}`
    const existing = continuationPumps.get(pumpKey)
    if (existing !== undefined) return existing
    let rescanKey
    const run = (async () => {
      let work = coordDb.getWork(workId)
      let item = pendingContinuationsOf(work).find(candidate => wantedKey === undefined || candidate.idempotencyKey === wantedKey)
      if (item === undefined) return { sent: false, held: false, missing: true }
      if (continuationTerminal(work) || item.source?.coordDiscardContinuation === true) {
        dropPendingContinuation(coordDb, workId, item.idempotencyKey)
        return { sent: false, held: false, terminal: true, discarded: item.source?.coordDiscardContinuation === true }
      }
      if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
        return { sent: false, held: true, status: work.status }
      }
      const matchesContinuationClaim = (claim, entry) => claim !== undefined
        && claim.workId === workId
        && claim.deliveryKey === entry.idempotencyKey
        && claim.continuationToken === entry.continuationToken
      const activeClaimForItem = (entry) => {
        const sid = activeWorkClaims.get(workId)
        return sid !== undefined ? activeClaims.get(sid) : activeClaims.get(entry.sessionId)
      }
      if (item.state === 'enqueued' && matchesContinuationClaim(activeClaimForItem(item), item)) {
        return { sent: true, held: false, alreadyEnqueued: true }
      }
      const isContinuationAlreadyAdmittedMeta = (workRow, entry) => {
        if (entry.state === 'enqueued') return true
        if (typeof entry.claimToken === 'string' && entry.claimToken !== '') return true
        if (matchesContinuationClaim(activeClaimForItem(entry), entry)) return true
        const binding = workRow?.meta?.activeDirectContinuation && typeof workRow.meta.activeDirectContinuation === 'object'
          ? workRow.meta.activeDirectContinuation
          : undefined
        if (workRow?.status === 'running' && (
          workRow.activeDeliveryKey === entry.idempotencyKey
          || (binding?.idempotencyKey === entry.idempotencyKey
            && binding?.continuationToken === entry.continuationToken
            && binding?.claimToken === workRow.claimToken)
        )) {
          return true
        }
        return false
      }
      const matchesPendingMessage = (entry, msg) => msg?.source?.coordDirectContinuation === true
        && msg?.source?.coordWorkId === workId
        && msg?.source?.idempotencyKey === entry.idempotencyKey
        && msg?.source?.coordContinuationToken === entry.continuationToken

      let liveSessionId = resolveLiveContinuationSession(work, item)
      let targetSessionId = item.sessionId
      if (liveSessionId === undefined) {
        return {
          sent: false,
          held: true,
          status: isContinuationAlreadyAdmittedMeta(work, item) ? 'already_admitted' : 'session_unavailable',
        }
      } else if (liveSessionId !== item.sessionId) {
        // Keep already-admitted continuations on the existing exact-delivery handoff path.
        if (isContinuationAlreadyAdmittedMeta(work, item)) {
          return { sent: false, held: true, status: 'already_admitted' }
        }
        const oldSessionId = item.sessionId
        const oldLiveAgent = ctx.get?.('agents')?.get?.(oldSessionId)
        const inOldLiveInbox = [...(oldLiveAgent?.inbox?.nextStep ?? []), ...(oldLiveAgent?.inbox?.nextTurn ?? [])]
          .some(msg => matchesPendingMessage(item, msg))
        if (inOldLiveInbox) {
          return { sent: false, held: true, status: 'already_admitted' }
        }
        const binding = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
          ? work.meta.activeDirectContinuation
          : undefined
        const wasPreviouslyClaimedOnOld = binding?.idempotencyKey === item.idempotencyKey
          && binding?.continuationToken === item.continuationToken
        const hasStatusBackend = deps.hasDeliveryStatusBackend(oldSessionId)
        const hasColdInboxReader = typeof rt.readSessionInbox === 'function'
        // `readSessionInbox` only exposes unconsumed inbox entries and cannot prove
        // a previously-claimed continuation was never consumed on `oldSessionId`.
        if (wasPreviouslyClaimedOnOld && !hasStatusBackend) {
          return { sent: false, held: true, status: 'admission_unverified' }
        }
        if (hasStatusBackend || hasColdInboxReader) {
          const { admittedOnOld, unverified } = await probeOldContinuationAdmission({
            oldSessionId, workId, item, wasPreviouslyClaimedOnOld, hasStatusBackend, hasColdInboxReader, matchesPendingMessage,
          })
          if (admittedOnOld) return { sent: false, held: true, status: 'already_admitted' }
          if (unverified) return { sent: false, held: true, status: 'admission_unverified' }
          if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
          work = coordDb.getWork(workId)
          item = pendingContinuationsOf(work).find(candidate =>
            candidate.idempotencyKey === item.idempotencyKey
            && candidate.continuationToken === item.continuationToken)
          if (item === undefined) return { sent: false, held: false, missing: true }
          if (continuationTerminal(work) || item.source?.coordDiscardContinuation === true) {
            dropPendingContinuation(coordDb, workId, item.idempotencyKey)
            return { sent: false, held: false, terminal: true, discarded: item.source?.coordDiscardContinuation === true }
          }
          if (work.status === 'paused' || work.status === 'needs_verification' || work.status === 'stopping') {
            return { sent: false, held: true, status: work.status }
          }
          if (isContinuationAlreadyAdmittedMeta(work, item)) {
            return { sent: false, held: true, status: 'already_admitted' }
          }
          liveSessionId = resolveLiveContinuationSession(work, item)
          if (liveSessionId === undefined) return { sent: false, held: true, status: 'session_unavailable' }
        }
        if (liveSessionId !== item.sessionId) {
          if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { sent: false, held: false, stopped: true }
          try {
            const rebound = rebindPendingContinuation(coordDb, workId, item.idempotencyKey, item.continuationToken, liveSessionId)
            if (rebound !== undefined) item = rebound
            else item = { ...item, sessionId: liveSessionId }
          } catch (rebindError) {
            if (isWriteLeaseLossError(rebindError)) return { sent: false, held: false, stopped: true }
            throw rebindError
          }
        }
        targetSessionId = item.sessionId
      }
      if (deps.isSessionDispatchBlockedBySwitch(targetSessionId)) {
        return {
          sent: false,
          held: true,
          status: deps.isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching',
        }
      }
      if (item.state === 'enqueued' && matchesContinuationClaim(activeClaimForItem(item), item)) {
        return { sent: true, held: false, alreadyEnqueued: true }
      }
      const source = {
        ...(item.source ?? {}),
        coordWorkId: workId,
        coordDirectContinuation: true,
        ...(item.coordWaitTarget ? { coordWaitTarget: item.coordWaitTarget } : {}),
        idempotencyKey: item.idempotencyKey,
        coordContinuationToken: item.continuationToken,
      }
      const claim = adoptDirectContinuation(targetSessionId, source)
      if (claim === undefined) return { sent: false, held: true, status: coordDb.getWork(workId)?.status }
      const claimRecord = claim.claimRecord ?? claim
      let enqueued = false
      deps.beginWorkDispatch(workId)
      try {
        await boundedDispatchStage(
          Promise.resolve().then(() => rt.ensureCapabilities?.(targetSessionId, { activationTimeoutMs: deps.activationTimeoutMs(), activationCancelTimeoutMs: deps.activationCancelTimeoutMs() })),
          'capability check',
          targetSessionId,
          deps.capabilityCheckTimeoutMs(),
        )
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
          deps.releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const agent = await boundedDispatchStage(
          Promise.resolve().then(() => rt.resolveAgent(targetSessionId, { activationTimeoutMs: deps.activationTimeoutMs(), activationCancelTimeoutMs: deps.activationCancelTimeoutMs() })),
          'session activation',
          targetSessionId,
          deps.activationTimeoutMs(),
        )
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
          deps.releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const latest = coordDb.getWork(workId)
        if (!latest || latest.status !== 'running' || latest.claimToken !== claim.claimToken || latest.activeDeliveryKey !== claim.deliveryKey) {
          if (claim.alreadyClaimed !== true) {
            deps.releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          } else if (claim.reusedInMemory !== true) {
            if (!deps.hasOpenTurnDeliveryEvidence(targetSessionId, claim.deliveryKey)) {
              deps.releaseClaimRecord(targetSessionId, claimRecord)
            }
          } else {
            deps.pruneStaleActiveClaim(targetSessionId)
          }
          return { sent: false, held: true, status: latest?.status }
        }
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
          deps.releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          return { sent: false, held: false, stopped: true }
        }
        const latestItem = pendingContinuationsOf(latest).find(candidate =>
          candidate.idempotencyKey === item.idempotencyKey
          && candidate.continuationToken === item.continuationToken)
        const latestLiveSessionId = resolveLiveContinuationSession(latest, latestItem ?? item)
        const targetBlocked = deps.isSessionDispatchBlockedBySwitch(targetSessionId)
        if (latest.sessionId !== targetSessionId || latestLiveSessionId !== targetSessionId || targetBlocked) {
          deps.releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          if (claim.alreadyClaimed === true) {
            return {
              sent: false,
              held: true,
              status: targetBlocked
                ? (deps.isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching')
                : 'already_admitted',
            }
          }
          const afterRelease = coordDb.getWork(workId)
          const stillNeedsPump = afterRelease !== undefined
            && !continuationTerminal(afterRelease)
            && afterRelease.status !== 'paused'
            && afterRelease.status !== 'needs_verification'
            && afterRelease.status !== 'stopping'
            && rt.startupDispatchHoldReason?.(afterRelease) === undefined
            && latestItem !== undefined
            && latestItem.source?.coordDiscardContinuation !== true
          const hasLiveUnblockedSuccessor = typeof latestLiveSessionId === 'string'
            && latestLiveSessionId !== ''
            && latestLiveSessionId !== targetSessionId
            && !deps.isSessionDispatchBlockedBySwitch(latestLiveSessionId)
          if (stillNeedsPump) {
            if (hasLiveUnblockedSuccessor) {
              rescanKey = latestItem.idempotencyKey
            } else if (latestLiveSessionId !== undefined && !deps.isSessionSamePartStalled(latestLiveSessionId)) {
              schedulePendingContinuationRetry()
            }
          }
          return {
            sent: false,
            held: true,
            status: targetBlocked
              ? (deps.isSessionSamePartStalled(targetSessionId) ? 'part_switch_stalled' : 'part_switching')
              : (latestLiveSessionId === undefined ? 'session_unavailable' : 'session_changed'),
          }
        }
        agent.followup(createUserMessage({
          content: item.content,
          source: { ...source, coordClaimToken: claim.claimToken, coordDeliveryKey: claim.deliveryKey },
        }), { idempotencyKey: item.idempotencyKey })
        enqueued = true
        await boundedDispatchStage(
          Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
          'session flush',
          targetSessionId,
          deps.flushTimeoutMs(),
        )
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
          deps.releaseClaimRecord(targetSessionId, claimRecord)
          return { sent: false, held: false, stopped: true }
        }
      } catch (error) {
        if (!enqueued) {
          deps.releaseUncommittedClaim(coordDb, claim, { sessionId: targetSessionId, dispatchLease })
          if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) return { sent: false, held: false, stopped: true }
          if (deps.isActivationClassDispatchError(error)) schedulePendingContinuationRetry()
        } else {
          if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
            deps.releaseClaimRecord(targetSessionId, claimRecord)
            return { sent: false, held: false, stopped: true }
          }
          try {
            markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
          } catch (markError) {
            if (!isWriteLeaseLossError(markError)) throw markError
          }
        }
        return { sent: false, held: true, error }
      } finally {
        deps.endWorkDispatch(workId)
      }
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(targetSessionId, claimRecord)
        return { sent: false, held: false, stopped: true }
      }
      try {
        markPendingContinuationEnqueued(coordDb, workId, item.idempotencyKey, item.continuationToken, claim)
      } catch (markError) {
        if (!isWriteLeaseLossError(markError)) throw markError
      }
      state.pendingContinuationRetryDelayMs = 0
      return { sent: true, held: false }
    })().finally(() => {
      if (continuationPumps.get(pumpKey) === run) continuationPumps.delete(pumpKey)
      if (rescanKey !== undefined && !state.disposed) {
        const retryKey = rescanKey
        queueMicrotask(() => {
          if (state.disposed) return
          void pumpDirectContinuation(workId, retryKey).catch(() => {})
        })
      }
    })
    continuationPumps.set(pumpKey, run)
    return run
  }

  const scanPendingDirectContinuations = () => {
    if (state.pendingContinuationScan !== null) return state.pendingContinuationScan
    state.pendingContinuationScan = (async () => {
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch (error) {
        if (isWriteLeaseLossError(error)) return
        throw error
      }
      if (deps.isStopped(coordDb)) return
      let works = []
      try { works = coordDb.listWorks({ activeOnly: true, limit: null }) } catch { return }
      for (const work of works) {
        // Direct card continuations are claims too: they use exactly the startup
        // arbitration barrier as ordinary claimReady candidates. While classification
        // is pending (or upgrade migration still owns a legacy task), the durable item
        // stays pending instead of being committed early and then stopped.
        if (rt.startupDispatchHoldReason?.(work) !== undefined) continue
        for (const item of pendingContinuationsOf(work)) {
          // Pumps synchronously claim their Session before their first await. Starting
          // them without awaiting keeps one cold activation from blocking every other
          // ready work behind the singleton scheduler pump.
          void pumpDirectContinuation(work.workId, item.idempotencyKey).catch(() => {})
        }
      }
    })().finally(() => { state.pendingContinuationScan = null })
    return state.pendingContinuationScan
  }

  async function sendDirectContinuation({ sessionId, workId, coordWaitTarget, content, source, idempotencyKey }) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (deps.isStopped(coordDb) || typeof workId !== 'string' || workId === '') return { sent: false, held: false, unavailable: true }
    const continuationToken = randomUUID()
    const item = {
      idempotencyKey: typeof idempotencyKey === 'string' && idempotencyKey !== '' ? idempotencyKey : `coord-direct:${workId}:${randomUUID()}`,
      continuationToken,
      sessionId,
      workId,
      ...(typeof coordWaitTarget === 'string' && coordWaitTarget !== '' ? { coordWaitTarget } : {}),
      content,
      source: { ...(source ?? {}), coordContinuationToken: continuationToken },
      createdAt: Date.now(),
    }
    const durable = putPendingContinuation(coordDb, item)
    return pumpDirectContinuation(workId, durable?.idempotencyKey ?? item.idempotencyKey)
  }

  const preserveDirectContinuationMessage = (coordDb, sessionId, message) => {
    const src = message?.source
    if (src?.coordDirectContinuation !== true || typeof src.coordWorkId !== 'string' || src.coordWorkId === '') return false
    const work = coordDb.getWork(src.coordWorkId)
    if (continuationTerminal(work)) return false
    const key = typeof src.idempotencyKey === 'string' && src.idempotencyKey !== '' ? src.idempotencyKey : `coord-direct:${src.coordWorkId}:${randomUUID()}`
    const pendingForKey = pendingContinuationsOf(work).find(item => item?.idempotencyKey === key)
    const activeBinding = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
      ? work.meta.activeDirectContinuation
      : undefined
    if (activeBinding?.idempotencyKey === key) {
      if (src.coordContinuationToken !== activeBinding.continuationToken) return false
      if (typeof activeBinding.claimToken === 'string' && activeBinding.claimToken !== '' && src.coordClaimToken !== activeBinding.claimToken) return false
      if (pendingForKey === undefined) return false
    }
    if (work.status === 'running' && typeof work.claimToken === 'string' && work.claimToken !== '' && src.coordClaimToken !== work.claimToken) {
      return false
    }
    const liveClaim = activeClaims.get(sessionId)
    if (liveClaim?.workId === src.coordWorkId && liveClaim.claimToken !== src.coordClaimToken) {
      return false
    }
    if (pendingForKey !== undefined && src.coordContinuationToken !== pendingForKey.continuationToken) return false
    const continuationToken = randomUUID()
    putPendingContinuation(coordDb, {
      idempotencyKey: key,
      continuationToken,
      sessionId,
      workId: src.coordWorkId,
      ...(typeof src.coordWaitTarget === 'string' && src.coordWaitTarget !== '' ? { coordWaitTarget: src.coordWaitTarget } : {}),
      content: message.content,
      source: { ...src, idempotencyKey: key, coordContinuationToken: continuationToken },
      createdAt: Date.now(),
    })
    return true
  }

  const gateCoordinationStep = (sessionId, step, claimed, decision) => {
    if (step !== 1 || !Array.isArray(claimed) || decision?.kind !== 'enter') return undefined
    const isCoordMessage = message => message?.source?.coordDirectContinuation === true
      && typeof message?.source?.coordWorkId === 'string'
      && message.source.coordWorkId !== ''
    const isCoordRetryMessage = message => message?.source?.retried === true
      && typeof message?.source?.coordWorkId === 'string'
      && message.source.coordWorkId !== ''
      && typeof message?.source?.coordClaimToken === 'string'
      && message.source.coordClaimToken !== ''
    const coordMessages = claimed.filter(isCoordMessage)
    const coordRetryMessages = claimed.filter(isCoordRetryMessage)
    if (coordMessages.length === 0 && coordRetryMessages.length === 0) return undefined
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (deps.isStopped(coordDb)) return undefined

    const isStaleCoordRetry = (message) => {
      if (!isCoordRetryMessage(message)) return false
      const src = message.source
      const work = coordDb.getWork(src.coordWorkId)
      if (!work || work.status !== 'running') return true
      if (work.claimToken !== src.coordClaimToken) return true
      if (typeof src.coordDeliveryKey === 'string' && src.coordDeliveryKey !== '' && work.activeDeliveryKey !== src.coordDeliveryKey) {
        return true
      }
      return false
    }

    if (coordMessages.length === 0) {
      if (!coordRetryMessages.some(isStaleCoordRetry)) return undefined
      const messages = decision.messages.filter(message => !isStaleCoordRetry(message))
      if (messages.length === decision.messages.length) return undefined
      if (messages.some(message => message?.source?.kind !== 'runtime-context')) return { ...decision, messages }
      return { kind: 'enter', messages: [] }
    }

    const pendingMatches = (workRow, src) => pendingContinuationsOf(workRow).some(item =>
      item?.idempotencyKey === src.idempotencyKey
      && item?.continuationToken === src.coordContinuationToken
    )
    const activeContinuationOf = workRow => (
      workRow?.meta?.activeDirectContinuation && typeof workRow.meta.activeDirectContinuation === 'object'
        ? workRow.meta.activeDirectContinuation
        : undefined
    )
    const activeContinuationMatches = (workRow, src) => {
      const binding = activeContinuationOf(workRow)
      return binding?.idempotencyKey === src.idempotencyKey
        && binding?.continuationToken === src.coordContinuationToken
        && binding?.claimToken === src.coordClaimToken
    }
    const adoptionCandidate = (workRow, src) => {
      if (workRow?.status === 'running' && typeof workRow.claimToken === 'string' && workRow.claimToken !== '' && src.coordClaimToken !== workRow.claimToken) {
        return false
      }
      const binding = activeContinuationOf(workRow)
      if (binding?.idempotencyKey === src.idempotencyKey) {
        return binding.continuationToken === src.coordContinuationToken
          && binding.claimToken === src.coordClaimToken
      }
      return pendingMatches(workRow, src)
    }

    // Startup/pre-step adoption is generation-aware: a stale queued copy must never create
    // or hydrate a claim just because it reached the gate before the current redispatch.
    for (const message of coordMessages) {
      const src = message.source
      const active = activeClaims.get(sessionId)
      if (active?.workId === src.coordWorkId) continue
      if (adoptionCandidate(coordDb.getWork(src.coordWorkId), src)) adoptDirectContinuation(sessionId, src)
    }

    const validCounts = new Map()
    const acceptedKeys = []
    const invalidReleases = []
    let sawCoordInDecision = false

    for (const message of coordMessages) {
      const src = message.source
      const key = deps.preStepContinuationKey(sessionId, src)
      const work = coordDb.getWork(src.coordWorkId)
      const active = activeClaims.get(sessionId)
      const exactActiveClaim = active !== undefined
        && active.workId === src.coordWorkId
        && active.deliveryKey === src.idempotencyKey
        && active.continuationToken === src.coordContinuationToken
        && active.claimToken === src.coordClaimToken
      const workOwnsClaim = work?.status === 'running'
        && work.claimToken === src.coordClaimToken
        && work.activeDeliveryKey === src.idempotencyKey
      const alreadyAccepted = preStepAcceptedContinuations.has(key) || validCounts.has(key)

      // A repeated copy of an accepted or already committed delivery is only filtered.
      // In particular it must never release the live claim that the first copy legitimately owns.
      if (alreadyAccepted) continue
      if (exactActiveClaim && workOwnsClaim && activeContinuationMatches(work, src)) {
        // A switch can hand on a turn after its old user/message retired the pending row.
        const transferred = message.id !== undefined && active.transferredMessageId === message.id
        if (transferred || pendingMatches(work, src)) {
          if (transferred) delete active.transferredMessageId
          validCounts.set(key, 1)
          acceptedKeys.push(key)
        }
        // If the exact durable row is already gone, `user/message` has retired it after a
        // successful durability checkpoint; this copy is a post-commit duplicate and is dropped.
        continue
      }

      // Only the exact uncommitted claim generation may release its own memory/SQLite claim.
      // Older generations, wrong claim tokens and post-commit duplicates are inert by design.
      if (exactActiveClaim && pendingMatches(work, src)) invalidReleases.push(active)
      preserveDirectContinuationMessage(coordDb, sessionId, message)
    }

    for (const key of acceptedKeys) preStepAcceptedContinuations.add(key)
    for (const active of new Set(invalidReleases)) deps.releaseUncommittedClaim(coordDb, active, { sessionId })

    const remainingValidCounts = new Map(validCounts)
    const messages = decision.messages.filter((message) => {
      if (isStaleCoordRetry(message)) return false
      if (!isCoordMessage(message)) return true
      sawCoordInDecision = true
      const key = deps.preStepContinuationKey(sessionId, message.source)
      const remaining = remainingValidCounts.get(key) ?? 0
      if (remaining > 0) {
        remainingValidCounts.set(key, remaining - 1)
        return true
      }
      return false
    })
    if (!sawCoordInDecision && validCounts.size === 0) return { kind: 'enter', messages: [] }
    const removedAny = messages.length !== decision.messages.length
    if (!removedAny) return undefined
    if (messages.some(message => message?.source?.kind !== 'runtime-context')) return { ...decision, messages }
    return { kind: 'enter', messages: [] }
  }

  return {
    liveInboxHasPendingMessages,
    adoptDirectContinuation,
    clearPendingContinuationRetryTimer,
    schedulePendingContinuationRetry,
    pendingContinuationsOf,
    updatePendingContinuations,
    putPendingContinuation,
    dropPendingContinuation,
    markPendingContinuationEnqueued,
    rebindPendingContinuation,
    resolveLiveContinuationSession,
    liveSessionForFlush,
    retirePendingContinuationAfterFlush,
    continuationTerminal,
    beginContinuationRebind,
    endContinuationRebind,
    pumpDirectContinuation,
    scanPendingDirectContinuations,
    sendDirectContinuation,
    preserveDirectContinuationMessage,
    gateCoordinationStep,
  }
}
