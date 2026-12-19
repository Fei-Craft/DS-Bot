import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { MESSAGE_INLINE_MAX, TEXT_KEPT } from '../constants.js'
import { boundedDispatchStage } from '../dispatch-stage.js'
import { isTransientTurnFailure } from '../coordination-db.js'
import { headOf } from '../text.js'
import { threadOfPart } from '../threads.js'
import { answerSender, BLOCKING_CODES } from '../turns.js'
import { matchesIdempotency, isNotFoundSessionError, isWriteLeaseLossError, TRANSIENT_RETRY_MAX_ATTEMPTS, sourceClaimsDeliveryKey } from './helpers.js'

export function createTurnLifecycle({ rt, state, deps = {} }) {
  const { ctx } = rt
  const {
    activeClaims,
    activeWorkClaims,
    adoptionActivationRetryAttempts,
    adoptionChains,
    fallbackYieldedSessions,
    latestObservedTurn,
    pendingAttachWorks,
    pendingFallbackNoteAcks,
    pendingTurnVerifications,
    recentFallbackYieldTurns,
    stoppingWorkIds,
    turnDeliveryEvidence,
    turnObservedUserMessages,
  } = state

  function buildForceOrRequeuedSettleAuth(active) {
    if (active.requeuedClaimSnapshot !== undefined) {
      return {
        requeuedClaim: active.requeuedClaimSnapshot,
        expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
        expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
      }
    }
    if (active.forceSettle && typeof active.claimToken === 'string' && active.claimToken !== '') {
      return {
        claimToken: active.claimToken,
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: active.claimedInboxSeq,
        respectConflictOnFailure: true,
      }
    }
    return { force: true }
  }

  function settleForegroundOrYieldedWork({ coordDb, work, active, activeAuth, event, deliveryCommitted }) {
    if (work.kind === 'foreground' && event.type === 'turn/failed' && !deliveryCommitted) {
      const failure = event.failure ?? { code: 'turn/failed', message: 'Turn failed' }
      const transient = isTransientTurnFailure(failure)
      const retryCount = deps.transientRetryCountOf(work) + 1
      const toolCalls = Number.isFinite(event.toolCount) ? Math.max(0, Math.trunc(event.toolCount)) : undefined
      let transientHandled = false
      if (transient && retryCount < TRANSIENT_RETRY_MAX_ATTEMPTS && toolCalls === 0) {
        transientHandled = deps.pauseForTransientRetry(coordDb, work, active, failure, false, retryCount)
      }
      if (!transientHandled && activeAuth) {
        const exhausted = transient && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
        coordDb.yieldWork({
          workId: active.workId,
          ...activeAuth,
          nextStatus: 'needs_verification',
          expectedRevision: active.claimedRevision,
          expectedInboxSeq: active.claimedInboxSeq,
          pauseReason: exhausted
            ? 'transient_failure_exhausted'
            : (transient && toolCalls !== 0 ? 'transient_failure_after_tool_execution' : 'pre_commit_delivery_failed'),
          pauseDetail: {
            failure,
            toolCalls: toolCalls ?? null,
            inputCommitted: false,
            deliveryKey: active.deliveryKey,
            message: 'Foreground delivery failed before input committed; unread results were preserved for retry',
          },
        })
      }
    } else if (activeAuth) {
      if (deliveryCommitted) deps.ackExactDeliveryIfNeeded(coordDb, active, event.turn)
      coordDb.yieldWork({
        workId: active.workId,
        ...activeAuth,
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: deliveryCommitted ? active.claimedInboxSeq : (work.lastConsumedSeq ?? 0),
        ...(deliveryCommitted && deps.deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deps.deliveryAckThroughSeq(active) } : {}),
      })
    }
    if (event.type === 'turn/failed' && BLOCKING_CODES.has(event.failure?.code) && work.botId) {
      return work.botId
    }
    return undefined
  }

  function handleTransientDelegatedFailure({ coordDb, work, active, activeAuth, event, failure, deliveryCommitted, retryCount, toolCalls }) {
    if (toolCalls !== 0) {
      if (!activeAuth) return false
      if (deliveryCommitted) deps.ackExactDeliveryIfNeeded(coordDb, active, event.turn)
      const yielded = coordDb.yieldWork({
        workId: active.workId,
        ...activeAuth,
        nextStatus: 'needs_verification',
        expectedRevision: active.claimedRevision,
        expectedInboxSeq: active.claimedInboxSeq,
        ...(deliveryCommitted && deps.deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deps.deliveryAckThroughSeq(active) } : {}),
        pauseReason: 'transient_failure_after_tool_execution',
        pauseDetail: {
          failure,
          toolCalls: toolCalls ?? null,
          toolNames: Array.isArray(event.toolNames) ? event.toolNames.slice(0, 20) : [],
          evidence: toolCalls === undefined ? 'unavailable' : 'turn_tool_calls',
          inputCommitted: deliveryCommitted,
          deliveryKey: active.deliveryKey,
          message: 'Transient failure happened after tool execution (or tool evidence is unavailable); verify before resuming so side effects are not duplicated',
        },
      })
      return yielded.yielded === true || yielded.requeued === true
    }
    if (retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS) return false
    const openWaits = coordDb.listWaits({ workId: active.workId, status: 'open' })
    const hasDurableWake = openWaits.some(wait => wait.required === true || wait.kind === 'approval' || wait.kind === 'subagent')
    if (!hasDurableWake) {
      return deps.pauseForTransientRetry(coordDb, work, active, failure, deliveryCommitted, retryCount)
    }
    if (!activeAuth) return false
    if (deliveryCommitted) deps.ackExactDeliveryIfNeeded(coordDb, active, event.turn)
    const yielded = coordDb.yieldWork({
      workId: active.workId,
      ...activeAuth,
      nextStatus: 'waiting',
      expectedRevision: active.claimedRevision,
      expectedInboxSeq: active.claimedInboxSeq,
      ...(deliveryCommitted && deps.deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deps.deliveryAckThroughSeq(active) } : {}),
    })
    return yielded.yielded === true || yielded.requeued === true
  }

  function settleFailedDelegatedWork({ coordDb, work, active, activeAuth, event, deliveryCommitted, buildResultMeta, wokenAfterFailure }) {
    const failure = event.failure ?? { code: 'turn/failed', message: 'Turn failed' }
    const transient = isTransientTurnFailure(failure)
    const retryCount = deps.transientRetryCountOf(work) + 1
    const toolCalls = Number.isFinite(event.toolCount) ? Math.max(0, Math.trunc(event.toolCount)) : undefined
    const transientHandled = transient
      ? handleTransientDelegatedFailure({
          coordDb, work, active, activeAuth, event, failure, deliveryCommitted, retryCount, toolCalls,
        })
      : false
    const exhausted = transient && !transientHandled && retryCount >= TRANSIENT_RETRY_MAX_ATTEMPTS
    const effectiveFailure = exhausted
      ? {
          ...failure,
          code: 'TRANSIENT_RETRY_EXHAUSTED',
          message: `Transient failure persisted after ${retryCount} attempts (${failure.code}${failure.message ? `: ${failure.message}` : ''})`,
          transientCode: failure.code,
        }
      : failure
    let res = { settled: false }
    if (!transientHandled) {
      res = coordDb.settleWork({
        workId: active.workId,
        outcome: 'failed',
        ...buildForceOrRequeuedSettleAuth(active),
        error: effectiveFailure,
        resultMeta: buildResultMeta('failed', event.text, effectiveFailure),
      })
    }
    if (res.settled) {
      deps.emitWorkSettled({ outcome: 'failed', ...res })
      wokenAfterFailure.push(...(res.wokenParents ?? []), ...(res.wokenAskers ?? []))
    }
    if (!BLOCKING_CODES.has(failure?.code) || !work.botId || res.conflict) return undefined
    for (const queued of coordDb.listWorks({ botId: work.botId, statuses: ['queued'], limit: 200 })) {
      if (queued.kind === 'foreground' || queued.workId === active.workId) continue
      const qRes = coordDb.settleWork({
        workId: queued.workId,
        outcome: 'failed',
        force: true,
        error: failure,
        resultMeta: buildResultMeta('failed', '', failure, undefined, queued),
      })
      if (qRes.settled) {
        deps.emitWorkSettled({ outcome: 'failed', ...qRes })
        wokenAfterFailure.push(...(qRes.wokenParents ?? []), ...(qRes.wokenAskers ?? []))
      }
    }
    return work.botId
  }

  function settleAbortedDelegatedWork({ coordDb, active, event, buildResultMeta }) {
    const res = coordDb.settleWork({
      workId: active.workId,
      outcome: 'stopped',
      ...buildForceOrRequeuedSettleAuth(active),
      error: { code: 'turn/aborted', message: event.reason ?? 'Turn aborted' },
      resultMeta: buildResultMeta('stopped', event.text),
    })
    if (res.settled) deps.emitWorkSettled({ outcome: 'stopped', ...res })
  }

  function settleCompletedDelegatedWork({ coordDb, sessionId, work, active, activeAuth, event, buildResultMeta }) {
    const openReqWaits = coordDb.listWaits({ workId: active.workId, status: 'open' }).filter(w => w.required)
    const hasRunningJobs = (rt.runningJobs?.(sessionId)?.length ?? 0) > 0
    const hasPendingApproval = rt.waitsForApproval?.(sessionId) === true
    const hasActiveSubagents = rt.hasSubagents?.(sessionId) === true
    if (openReqWaits.length > 0 || hasRunningJobs || hasPendingApproval || hasActiveSubagents) {
      if (activeAuth) {
        deps.ackExactDeliveryIfNeeded(coordDb, active, event.turn)
        coordDb.yieldWork({
          workId: active.workId,
          ...activeAuth,
          nextStatus: 'waiting',
          expectedRevision: active.claimedRevision,
          expectedInboxSeq: active.claimedInboxSeq,
          ...(deps.deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deps.deliveryAckThroughSeq(active) } : {}),
        })
      }
      return false
    }
    const senderName = rt.botOf?.(work.botId)?.name ?? 'The other Bot'
    const fullText = rt.answerText?.(active.workId, event.text ?? '', senderName) ?? (event.text ?? '')
    const parentWork = work.parentWorkId ? coordDb.getWork(work.parentWorkId) : undefined
    const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
    const origLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
    const finalizeDone = (long) => {
      if (deps.isStopped(rt.coordDb)) return
      const forceSettleSnapshotValid = () => {
        const latest = rt.coordDb.getWork(active.workId)
        if (!latest || ['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(latest.status)) return false
        const latestPauseCount = Number.isInteger(latest.meta?.pauseCount) ? latest.meta.pauseCount : 0
        if (latest.status !== active.forceSettleStatus
          || latest.claimToken !== active.claimToken
          || latest.activeDeliveryKey !== active.deliveryKey
          || latestPauseCount !== active.forceSettlePauseCount) {
          return false
        }
        if (active.requeuedClaimSnapshot !== undefined) {
          const liveRequeued = latest.meta?.requeuedClaim
          if (liveRequeued?.claimToken !== active.requeuedClaimSnapshot.claimToken
            || liveRequeued?.deliveryKey !== active.requeuedClaimSnapshot.deliveryKey) {
            return false
          }
        }
        return true
      }
      const settleAuth = active.requeuedClaimSnapshot !== undefined
        ? {
            requeuedClaim: active.requeuedClaimSnapshot,
            expectedRevision: active.requeuedClaimSnapshot.claimedRevision,
            expectedInboxSeq: active.requeuedClaimSnapshot.claimedInboxSeq,
          }
        : (typeof active.claimToken === 'string' && active.claimToken !== ''
            ? {
                claimToken: active.claimToken,
                expectedRevision: active.claimedRevision,
                expectedInboxSeq: active.claimedInboxSeq,
              }
            : { force: true })
      const res = rt.coordDb.transaction(() => {
        if (active.forceSettle ? !forceSettleSnapshotValid() : !deps.activeClaimOwnsWork(rt.coordDb, active)) {
          return { settled: false }
        }
        deps.ackExactDeliveryIfNeeded(rt.coordDb, active, event.turn)
        const settled = rt.coordDb.settleWork({
          workId: active.workId,
          outcome: 'done',
          ...settleAuth,
          ...(deps.deliveryAckThroughSeq(active) !== undefined ? { ackThroughSeq: deps.deliveryAckThroughSeq(active) } : {}),
          summary: headOf(fullText, TEXT_KEPT),
          ...(needsResultFile && typeof rt.keepResultFile === 'function'
            ? { resolveResultRef: () => rt.keepResultFile(active.workId, fullText) }
            : {}),
          resultMeta: {
            ...buildResultMeta('done', fullText, undefined, long),
            ...(origLength !== undefined ? { resultLength: origLength } : {}),
          },
        })
        if (settled.settled && origLength !== undefined) {
          try { rt.coordDb.updateApiMeta?.(active.workId, { resultLength: origLength }) } catch {}
        }
        return settled
      })
      if (res.settled) deps.emitWorkSettled({ outcome: 'done', ...res })
      queueMicrotask(() => void deps.kickScheduler())
    }
    if (fullText.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function') {
      pendingAttachWorks.add(active.workId)
      void rt.attachLong(fullText, `Answer from ${senderName}.txt`)
        .then((long) => {
          pendingAttachWorks.delete(active.workId)
          finalizeDone(long)
        })
        .catch((error) => {
          pendingAttachWorks.delete(active.workId)
          rt.warn?.('ds-bot: attaching long answer for %s failed: %s', active.workId, error?.message ?? error)
          finalizeDone(undefined)
        })
      return true
    }
    finalizeDone(undefined)
    return true
  }

  function handleTurnUserMessage(coordDb, sessionId, event) {
    const src = event.source
    deps.recordTurnDeliveryEvidence(sessionId, event.turn, src)
    const directClaim = deps.adoptDirectContinuation(sessionId, src)
    if (directClaim !== undefined && Number.isInteger(event.turn)) {
      try { coordDb.recordActiveTurn(directClaim.workId, event.turn, { claimToken: directClaim.claimToken }) } catch {}
    }
    if (src?.coordDirectContinuation === true && typeof src.coordWorkId === 'string' && typeof src.idempotencyKey === 'string') {
      deps.retirePendingContinuationAfterFlush(coordDb, sessionId, src)
    }
    deps.retireCommittedNoteCopiesAfterFlush(coordDb, sessionId, src)
    if (src?.coordWorkId && Number.isInteger(src.coordExactSeq)) {
      // Single-row exact direct-message ack (e.g. `deliverToTask` follow-up):
      // NEVER marks earlier unread `result`/`answer`/`note` messages read.
      try { coordDb.ackInboxSeq(src.coordWorkId, src.coordExactSeq, { turn: event.turn }) } catch {}
      deps.markWorkDeliveredPairs(src.coordWorkId, 0, sessionId, { exactSeq: src.coordExactSeq })
    }
    if (src?.coordWorkId && Number.isInteger(src.coordThroughSeq)) {
      const ackWork = coordDb.getWork(src.coordWorkId)
      const nonForegroundTarget = ackWork?.kind === 'foreground'
        && typeof rt.chatOf === 'function'
        && rt.chatOf(ackWork.botId) !== sessionId
        && threadOfPart(rt.botOf?.(ackWork.botId), sessionId)?.thread !== 'current'
      // Waking batches never carry `note` rows (notes are delivered and acked individually
      // after their own durable persistence checkpoint), so always exclude notes here.
      try {
        coordDb.ackInbox(
          src.coordWorkId,
          src.coordThroughSeq,
          nonForegroundTarget ? { includeNotes: false } : { turn: event.turn, includeNotes: false },
        )
      } catch {}
      deps.markWorkDeliveredPairs(src.coordWorkId, src.coordThroughSeq, sessionId)
    }
    const pendingAck = pendingFallbackNoteAcks.get(sessionId)
    if (pendingAck && src?.coordNoteSeq !== undefined && Array.isArray(pendingAck.entries)) {
      const remaining = pendingAck.entries.filter(e => !(e.workId === src.coordWorkId && e.seq === src.coordNoteSeq))
      if (remaining.length === 0) pendingFallbackNoteAcks.delete(sessionId)
      else pendingAck.entries = remaining
    }
  }

  function handleTurnStarted(coordDb, sessionId, event) {
    // A new turn has started on this session, so any leftover fallback yield marker from
    // an earlier turn (e.g. steer-cut or missed turn/end after `ask_back`) is stale and
    // must never cause this turn to exit early or falsely yield to `idle` (#2947).
    fallbackYieldedSessions.delete(sessionId)
    if (Number.isInteger(event.turn)) {
      const prev = latestObservedTurn.get(sessionId)
      if (prev === undefined || event.turn >= prev.turn) {
        latestObservedTurn.set(sessionId, { turn: event.turn, active: true })
      }
    }
    // A session runs exactly one turn at a time, so a new turn/start proves every earlier
    // turn is over — even when its terminal lifecycle event never arrived (steer-cut turns
    // skip it in turns.js). Any delivery evidence still bound to those earlier turns is
    // stale: clear it NOW so it can never grant ownership or cancellation authority over
    // the NEW turn (e.g. a native user turn B after a steer-cut turn A).
    const staleEvidence = turnDeliveryEvidence.get(sessionId)
    if (staleEvidence !== undefined) {
      for (const evidenceTurn of staleEvidence.keys()) {
        if (evidenceTurn !== event.turn) staleEvidence.delete(evidenceTurn)
      }
      if (staleEvidence.size === 0) turnDeliveryEvidence.delete(sessionId)
    }
    const staleObserved = turnObservedUserMessages.get(sessionId)
    if (staleObserved !== undefined) {
      for (const observedTurn of staleObserved) {
        if (observedTurn !== event.turn) staleObserved.delete(observedTurn)
      }
      if (staleObserved.size === 0) turnObservedUserMessages.delete(sessionId)
    }
    // Record active_turn only — NEVER mark inbox rows read before `user/message` commits!
    const active = activeClaims.get(sessionId)
    if (active && Number.isInteger(event.turn)) {
      try { coordDb.recordActiveTurn(active.workId, event.turn, { claimToken: active.claimToken }) } catch {}
    }
  }

  function verifyPreCommitFailureOwnership(sessionId, event, activeSnapshot) {
    // A pre-commit failure carries no user/message evidence yet. Prove ownership from D2
    // before attributing it; an unrelated user turn on the same session must never settle this work.
    const verifyPromise = (async () => {
      let status
      try {
        status = await deps.queryDeliveryStatusCancellable(sessionId, { idempotencyKey: activeSnapshot.deliveryKey }, deps.activationTimeoutMs())
      } catch (error) {
        if (!state.disposed) rt.warn?.('ds-bot: delivery ownership check for work %s failed: %s', activeSnapshot.workId, error?.message ?? error)
        return
      }
      // The live claim was already released above: session claims are strictly 1:1, so the entry
      // can only still be `activeSnapshot` (legacy replay) or `undefined` (released). Anything
      // else means another work now owns this session and settlement must not proceed.
      const currentClaim = activeClaims.get(sessionId)
      if (state.disposed || (currentClaim !== activeSnapshot && currentClaim !== undefined)) return
      const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      if (deps.isStopped(latestDb)) return
      if (!deps.activeClaimOwnsWork(latestDb, activeSnapshot)) {
        deps.releaseClaimRecord(sessionId, activeSnapshot)
        return
      }
      const ownsTurn = status?.turn === event.turn && status?.status !== 'not_found' && status?.status !== 'queued'
      if (ownsTurn) {
        notifyTurnLifecycle({
          ...event,
          verifiedDeliveryKey: activeSnapshot.deliveryKey,
          verifiedWorkId: activeSnapshot.workId,
          verifiedThroughSeq: activeSnapshot.throughSeq,
          verifiedConsumed: status?.consumed === true,
          toolCount: event.toolCount ?? status.toolCalls ?? (status?.consumed === false ? 0 : undefined),
        })
      } else if (!BLOCKING_CODES.has(event.failure?.code)) {
        deps.scheduleRetryIfReady()
      }
      // D2 `not_found` is absence of evidence, not proof that this failed turn carried the work.
    })().finally(() => {
      if (pendingTurnVerifications.get(activeSnapshot.workId) === verifyPromise) {
        pendingTurnVerifications.delete(activeSnapshot.workId)
      }
    })
    pendingTurnVerifications.set(activeSnapshot.workId, verifyPromise)
  }

  function hydrateTerminalWorkFallback(coordDb, sessionId, event, turnEvidence, initialActive) {
    const infoWorkId = event.info?.coordWorkId !== undefined
      ? (rt.workOf?.(event.info) ?? event.info.coordWorkId)
      : (typeof event.verifiedWorkId === 'string' ? event.verifiedWorkId : undefined)
    const dbWork = infoWorkId !== undefined ? coordDb.getWork(infoWorkId) : undefined
    if (!dbWork) return undefined
    // D2-verified ownership re-entry (`verifiedWorkId`) is proof by construction, so it
    // bypasses the heuristic kind/origin exclusions (including `foreground` works) that
    // only guard weakly-inferred works.
    const verified = typeof event.verifiedWorkId === 'string' && event.verifiedWorkId === infoWorkId
    const rejectedLiveClaim = initialActive !== undefined && initialActive.workId === dbWork.workId
    if (rejectedLiveClaim) return undefined
    if (!verified && (dbWork.kind === 'foreground' || dbWork.kind === 'room_work' || (dbWork.kind === 'task' && dbWork.originKind !== 'bot'))) {
      return undefined
    }
    if (['done', 'failed', 'stopped', 'paused', 'needs_verification'].includes(dbWork.status)) return undefined
    // Allowlist restart-hydration fallback: when `event.info` carries claim evidence,
    // it may settle `dbWork` ONLY if it matches the currently running claim OR (for
    // non-retried original turns) matches the exact `meta.requeuedClaim` allowlisted by
    // startup recovery. Manual pause/resume revokes `requeuedClaim`, so pre-pause turns
    // and stale retries can never force-settle a `queued` work across any number of cycles.
    const hasClaimEvidenceOnInfo = (typeof event.info?.coordClaimToken === 'string' && event.info.coordClaimToken !== '')
      || (typeof event.info?.coordDeliveryKey === 'string' && event.info.coordDeliveryKey !== '')
    const matchesRunningClaim = dbWork.status === 'running'
      && (typeof event.info?.coordClaimToken !== 'string' || event.info.coordClaimToken === '' || dbWork.claimToken === event.info.coordClaimToken)
      && (typeof event.info?.coordDeliveryKey !== 'string' || event.info.coordDeliveryKey === '' || dbWork.activeDeliveryKey === event.info.coordDeliveryKey)
    const requeuedClaim = dbWork.meta?.requeuedClaim && typeof dbWork.meta.requeuedClaim === 'object'
      ? dbWork.meta.requeuedClaim
      : undefined
    const matchesRequeuedClaim = event.info?.retried !== true
      && dbWork.status === 'queued'
      && requeuedClaim !== undefined
      && (typeof event.info?.coordClaimToken !== 'string' || event.info.coordClaimToken === '' || requeuedClaim.claimToken === event.info.coordClaimToken)
      && (typeof event.info?.coordDeliveryKey !== 'string' || event.info.coordDeliveryKey === '' || requeuedClaim.deliveryKey === event.info.coordDeliveryKey)
    const infoMatchesDbWork = deps.infoMatchesClaim(event.info, { workId: dbWork.workId, claimToken: dbWork.claimToken, deliveryKey: dbWork.activeDeliveryKey })
      && (!hasClaimEvidenceOnInfo || matchesRunningClaim || matchesRequeuedClaim)
    if (!deps.exactTurnDeliveryEvidence(sessionId, event, dbWork.activeDeliveryKey, turnEvidence) && !infoMatchesDbWork) {
      return undefined
    }
    // Turn carrying the work's input completed after a restart/reload before
    // `activeClaims` was hydrated. `info` naming this exact work is proof on its own:
    // it is the message that opened the turn, and the work may have been requeued in
    // the meantime (clearing its durable key) by a sweep that falsely found no delivery.
    const infoExactSeq = Number.isInteger(event.info?.coordExactSeq) && !Number.isInteger(event.info?.coordThroughSeq)
      ? event.info.coordExactSeq
      : null
    const resolvedClaimedRevision = matchesRequeuedClaim && Number.isInteger(requeuedClaim?.claimedRevision)
      ? requeuedClaim.claimedRevision
      : (dbWork.claimedRevision ?? dbWork.revision)
    const resolvedClaimedInboxSeq = infoExactSeq !== null
      ? (dbWork.lastConsumedSeq ?? 0)
      : (matchesRequeuedClaim && Number.isInteger(requeuedClaim?.claimedInboxSeq)
          ? requeuedClaim.claimedInboxSeq
          : (dbWork.claimedInboxSeq ?? dbWork.lastDeliveredSeq ?? 0))
    return {
      workId: dbWork.workId,
      claimToken: dbWork.claimToken,
      claimedRevision: resolvedClaimedRevision,
      claimedInboxSeq: resolvedClaimedInboxSeq,
      deliveryKey: dbWork.activeDeliveryKey,
      throughSeq: infoExactSeq !== null ? 0 : (event.verifiedThroughSeq ?? event.info?.coordThroughSeq ?? resolvedClaimedInboxSeq),
      exactSeq: infoExactSeq,
      logicalAddress: dbWork.logicalAddress,
      forceSettle: true,
      forceSettleStatus: dbWork.status,
      forceSettlePauseCount: Number.isInteger(dbWork.meta?.pauseCount) ? dbWork.meta.pauseCount : 0,
      ...(matchesRequeuedClaim && requeuedClaim !== undefined
        ? {
            requeuedClaimSnapshot: {
              claimToken: requeuedClaim.claimToken,
              deliveryKey: requeuedClaim.deliveryKey,
              claimedRevision: resolvedClaimedRevision,
              claimedInboxSeq: resolvedClaimedInboxSeq,
            },
          }
        : {}),
    }
  }

  function resolveTerminalTurnActiveClaim(coordDb, sessionId, event, turnEvidence, turnHadObservedUserMessage) {
    const initialActive = deps.pruneStaleActiveClaim(sessionId, { turnEnded: true })
    let active = initialActive
    if (active) {
      const exact = deps.exactTurnDeliveryEvidence(sessionId, event, active.deliveryKey, turnEvidence)
      // `info` is the message that OPENED this turn (never a steered/joined one): when it
      // names this exact coordDb work AND matches its claim generation (`coordClaimToken` /
      // `coordDeliveryKey`), the turn belongs to this claim. A delayed stale retry from an
      // earlier claim generation of the same work must never settle the replacement claim.
      const openedForWork = deps.infoMatchesClaim(event.info, active)
      if (!exact && !openedForWork) {
        const turnCommittedAny = event.hadUserMessage === true
          || (turnEvidence !== undefined && turnEvidence.size > 0)
          || turnHadObservedUserMessage
        const deliveryStillParked = deps.isDeliveryQueuedInLiveInbox(sessionId, active)
        if (!turnCommittedAny && !deliveryStillParked) {
          // This turn never committed any user/message, carries zero exact delivery evidence,
          // and the active delivery is no longer queued in the live inbox: release the claim
          // immediately so it cannot corrupt `recordActiveTurn` or grant false cancellation
          // authority over a newer unrelated turn on this session.
          deps.releaseClaimRecord(sessionId, active)
        }
        if (event.type === 'turn/failed' && !turnCommittedAny && !deliveryStillParked && event.verifiedDeliveryKey === undefined) {
          verifyPreCommitFailureOwnership(sessionId, event, active)
          return { handled: true }
        }
        // Never infer ownership merely from an active claim on the same session,
        // but keep ready/deferred works driven once an unrelated turn completes (#2694).
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          deps.scheduleRetryIfReady()
        }
        return { handled: true }
      }
      if (event.info !== undefined && event.info.coordWorkId !== undefined) {
        if (!deps.infoMatchesClaim(event.info, active)) {
          // An unrelated coordDb work's turn (or a stale claim generation of the same work)
          // ended on this session: do not settle `active`.
          active = undefined
        }
      } else if (!exact && event.verifiedDeliveryKey === undefined) {
        // The turn was opened by a user message or a direct non-coordDb relay (`info`
        // undefined / without coordWorkId) and this delivery was not provably its input:
        // it never carries this work's answer.
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          deps.scheduleRetryIfReady()
        }
        return { handled: true }
      } else if (event.isUserTurn === true && event.verifiedDeliveryKey === undefined) {
        // A user-opened turn. The work's delivery may have been steered in mid-turn and
        // even committed (`exact`), but this turn's answer belongs to the user's message:
        // the joined request is re-asked in a turn of its own (`turns.js` deferred
        // handback), and only that dedicated turn may settle the work. The live claim
        // deliberately survives so the session stays claimed until then.
        if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
          deps.scheduleRetryIfReady()
        }
        return { handled: true }
      }
    }
    if (!active) {
      active = hydrateTerminalWorkFallback(coordDb, sessionId, event, turnEvidence, initialActive)
    }
    return { handled: false, active }
  }

  function deliverAbandonedLateAnswer(sessionId, event) {
    // Late reply for an abandoned coordDb work whose active claim was already cleared:
    // deliver `[Late answer: ...]` back to the caller via `answerSender` if it finished cleanly.
    const infoWorkId = event.type === 'turn/ended' && event.info?.coordWorkId !== undefined
      ? rt.workOf?.(event.info)
      : undefined
    if (infoWorkId === undefined || rt.closedWorkOf?.(infoWorkId)?.status !== 'abandoned') return
    const asker = rt.workAsker?.(infoWorkId)
    const senderName = rt.botOf?.(rt.selfOf?.(sessionId))?.name ?? 'The other Bot'
    const replyBody = rt.answerText?.(infoWorkId, event.text ?? '', senderName) ?? (event.text ?? '')
    if (asker?.senderSessionId === undefined || replyBody === '') return
    if (replyBody.length > MESSAGE_INLINE_MAX && typeof rt.attachLong === 'function') {
      void rt.attachLong(replyBody, `Answer from ${senderName}.txt`)
        .then(long => answerSender(rt, sessionId, asker, replyBody, long))
        .catch(error => rt.warn?.('ds-bot: late answer from %s not sent: %s', senderName, error))
    } else {
      answerSender(rt, sessionId, asker, replyBody)
    }
  }

  function handleTurnTerminal(coordDb, sessionId, event) {
    deps.clearPreStepAcceptedContinuations(sessionId)
    if (Number.isInteger(event.turn)) {
      const prev = latestObservedTurn.get(sessionId)
      if (prev === undefined || event.turn >= prev.turn) {
        latestObservedTurn.set(sessionId, { turn: event.turn, active: false })
      }
    }
    const fallbackYield = fallbackYieldedSessions.get(sessionId)
    if (fallbackYield !== undefined) {
      fallbackYieldedSessions.delete(sessionId)
      if (Number.isInteger(event.turn)) recentFallbackYieldTurns.set(sessionId, event.turn)
    }
    pendingFallbackNoteAcks.delete(sessionId)

    // Snapshot this turn's committed delivery evidence, then clear it: the turn is over, so
    // its evidence must never grant ownership or cancellation authority for LATER turns.
    // The snapshot still answers ownership questions ABOUT this turn below.
    const turnEvidence = turnDeliveryEvidence.get(sessionId)?.get(event.turn)
    const turnHadObservedUserMessage = Number.isInteger(event.turn)
      && turnObservedUserMessages.get(sessionId)?.has(event.turn) === true
    deps.clearTurnDeliveryEvidence(sessionId, event.turn)

    const resolved = resolveTerminalTurnActiveClaim(coordDb, sessionId, event, turnEvidence, turnHadObservedUserMessage)
    if (resolved.handled) return
    const { active } = resolved
    if (!active) {
      deliverAbandonedLateAnswer(sessionId, event)
      // Any non-coordDb turn (e.g. a user turn) ending frees the session for queued works.
      if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
        queueMicrotask(() => void deps.kickScheduler())
      }
      return
    }
    deps.clearTurnDeliveryEvidence(sessionId, event.turn)
    activeClaims.delete(sessionId)
    if (activeWorkClaims.get(active.workId) === sessionId) activeWorkClaims.delete(active.workId)
    deps.retryHeldAdoptions(sessionId)
    void deps.scanPendingDirectContinuations()

    const work = coordDb.getWork(active.workId)
    if (!work) return
    if (event.type === 'turn/aborted' && event.cancelCause === 'disposed') {
      return
    }
    // If a running work was paused/held while its DSH turn was in flight, releasing the
    // session claim above is all that is needed; do not overwrite the pause state.
    if (work.status === 'paused' || work.status === 'needs_verification') {
      queueMicrotask(() => void deps.kickScheduler())
      return
    }
    // Restart/reload recovery actives (`forceSettle`) carry the work's own durable snapshot,
    // not a live claim: the durable row may already have been requeued (claim token and
    // delivery key cleared) by a sweep that found no delivery evidence. The turn still
    // provably carried this work's input, so the settlement must not be dropped —
    // only the terminal check matters. Live-claim actives keep the strict gate.
    if (!active.forceSettle && !deps.activeClaimOwnsWork(coordDb, active, work)) {
      if (event.type !== 'turn/failed' || !BLOCKING_CODES.has(event.failure?.code)) {
        queueMicrotask(() => void deps.kickScheduler())
      }
      return
    }
    const isYielded = event.type === 'turn/yielded' || fallbackYield !== undefined || event.reasonKind === 'yielded'
    const deliveryCommitted = event.hadUserMessage === true
      || event.verifiedConsumed === true
      || sourceClaimsDeliveryKey(event.info, active.deliveryKey)
      || sourceClaimsDeliveryKey(event.source, active.deliveryKey)
      || turnEvidence?.has(active.deliveryKey) === true
      || deps.infoMatchesClaim(event.info, active)
    if (event.type === 'turn/ended' || event.type === 'turn/yielded') deps.resetTransientRetryCount(coordDb, active.workId)

    const buildResultMeta = (outcome, bodyText, failure, long, targetWork = work) => (
      deps.buildTerminalResultMeta(coordDb, targetWork, outcome, bodyText, failure, long)
    )

    let blockedBotId
    const wokenAfterFailure = []
    const activeAuth = deps.claimAuthFor(active)
    if (isYielded || work.kind === 'foreground') {
      blockedBotId = settleForegroundOrYieldedWork({
        coordDb, work, active, activeAuth, event, deliveryCommitted,
      })
    } else if (event.type === 'turn/failed') {
      blockedBotId = settleFailedDelegatedWork({
        coordDb, work, active, activeAuth, event, deliveryCommitted, buildResultMeta, wokenAfterFailure,
      })
    } else if (event.type === 'turn/aborted') {
      settleAbortedDelegatedWork({ coordDb, active, event, buildResultMeta })
    } else {
      const completed = settleCompletedDelegatedWork({
        coordDb, sessionId, work, active, activeAuth, event, buildResultMeta,
      })
      if (completed) return
    }

    if (blockedBotId !== undefined) {
      const distinctTargets = [...new Set(wokenAfterFailure)]
      if (distinctTargets.length > 0) {
        queueMicrotask(() => {
          for (const targetWorkId of distinctTargets) {
            const target = coordDb.getWork(targetWorkId)
            if (target && target.botId !== blockedBotId) {
              void deps.kickScheduler({ workId: targetWorkId })
            }
          }
        })
      }
      return
    }

    queueMicrotask(() => void deps.kickScheduler())
  }

  function notifyTurnLifecycle(event) {
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (!coordDb || coordDb.readonly || coordDb.isClosed()) return
    deps.hookCoordDbTimerCleanup(coordDb)
    const sessionId = event?.sessionId
    if (typeof sessionId !== 'string' || sessionId === '') return
    deps.resetReconcileBackoff()
    deps.ensureReconcileTimer()

    if (event.type === 'turn/user-message') {
      handleTurnUserMessage(coordDb, sessionId, event)
      return
    }
    if (event.type === 'turn/started') {
      handleTurnStarted(coordDb, sessionId, event)
      return
    }
    if (event.type === 'turn/ended' || event.type === 'turn/yielded' || event.type === 'turn/failed' || event.type === 'turn/aborted') {
      handleTurnTerminal(coordDb, sessionId, event)
    }
  }

  const seedAdoptedLiveTurnEvidence = (sessionId, deliveryKey, deliveryStatus, fallbackTurn) => {
    if (deliveryStatus?.status !== 'running' || deliveryStatus?.consumed !== true) return
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return
    const turn = Number.isInteger(deliveryStatus.turn) ? deliveryStatus.turn : fallbackTurn
    if (!Number.isInteger(turn)) return
    // Guard against async D2 staleness: if a newer turn has already started on this
    // session (or this turn already ended) while the D2 query was in flight, never
    // re-seed stale evidence that could cancel the newer turn.
    const latest = latestObservedTurn.get(sessionId)
    if (latest !== undefined && (latest.turn !== turn || !latest.active)) return
    const liveEntry = rt.live?.get?.(sessionId)
    if (Number.isInteger(liveEntry?.turn) && liveEntry.turn >= 0 && liveEntry.turn !== turn) return
    deps.recordTurnDeliveryEvidence(sessionId, turn, { idempotencyKey: deliveryKey })
    if (liveEntry !== undefined && liveEntry.turn === -1) liveEntry.turn = turn
  }

  function claimFromWork(work) {
    const activeDelivery = work.meta?.activeDelivery && typeof work.meta.activeDelivery === 'object'
      && work.meta.activeDelivery.idempotencyKey === work.activeDeliveryKey
      ? work.meta.activeDelivery
      : undefined
    const activeContinuation = work.meta?.activeDirectContinuation && typeof work.meta.activeDirectContinuation === 'object'
      && work.meta.activeDirectContinuation.idempotencyKey === work.activeDeliveryKey
      && work.meta.activeDirectContinuation.claimToken === work.claimToken
      ? work.meta.activeDirectContinuation
      : undefined
    const nonConsumingDelivery = activeDelivery?.consumesInbox === false
    const exactSeq = nonConsumingDelivery ? null : (Number.isInteger(activeDelivery?.exactSeq) ? activeDelivery.exactSeq : null)
    return {
      workId: work.workId,
      claimToken: work.claimToken,
      claimedRevision: work.claimedRevision ?? work.revision,
      claimedInboxSeq: exactSeq !== null ? (work.lastConsumedSeq ?? 0) : (work.claimedInboxSeq ?? work.lastDeliveredSeq ?? 0),
      deliveryKey: work.activeDeliveryKey,
      ...(typeof activeContinuation?.continuationToken === 'string' && activeContinuation.continuationToken !== ''
        ? { continuationToken: activeContinuation.continuationToken }
        : {}),
      throughSeq: nonConsumingDelivery || exactSeq !== null
        ? 0
        : (Number.isInteger(activeDelivery?.throughSeq) ? activeDelivery.throughSeq : (work.lastDeliveredSeq ?? work.claimedInboxSeq ?? 0)),
      exactSeq,
      ...(activeDelivery?.consumesInbox !== undefined ? { consumesInbox: activeDelivery.consumesInbox === true } : {}),
      logicalAddress: work.logicalAddress,
    }
  }

  function adoptActiveDelivery(work, sessionId, deliveryStatus) {
    if (typeof sessionId !== 'string' || sessionId === '') return Promise.resolve({ adopted: false, woken: false })
    const previous = adoptionChains.get(sessionId)
    const run = previous === undefined
      ? adoptActiveDeliveryInner(work, sessionId, deliveryStatus)
      : previous.then(() => adoptActiveDeliveryInner(work, sessionId, deliveryStatus))
    const tracked = run.then(() => undefined, () => undefined)
    adoptionChains.set(sessionId, tracked)
    void tracked.then(() => {
      if (adoptionChains.get(sessionId) === tracked) adoptionChains.delete(sessionId)
    })
    return run
  }

  async function adoptActiveDeliveryInner(work, sessionId, deliveryStatus) {
    if (!work || typeof sessionId !== 'string' || sessionId === '') return { adopted: false, woken: false }
    let coordDb
    try {
      coordDb = rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { adopted: false, woken: false }
      throw error
    }
    const dispatchLease = rt.teamWriteLease?.()
    if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }

    const key = work.activeDeliveryKey
    const snapshotStillMatches = () => {
      const current = coordDb.getWork(work.workId)
      if (current === undefined
        || current.status !== 'running'
        || current.claimToken !== work.claimToken
        || current.activeDeliveryKey !== key) {
        return false
      }
      if (typeof current.sessionId === 'string' && current.sessionId !== '' && current.sessionId !== sessionId) {
        return false
      }
      if (!current.sessionId && current.logicalAddress) {
        const resolvedSid = rt.resolveLogicalSession?.(current.logicalAddress)
        if (typeof resolvedSid === 'string' && resolvedSid !== '' && resolvedSid !== sessionId) {
          return false
        }
      }
      return true
    }

    if (!snapshotStillMatches()) {
      return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
    }
    const startupHold = rt.startupDispatchHoldReason?.(work)
    if (deliveryStatus?.status === 'queued'
      && (startupHold === 'startup_legacy_task_recovery' || startupHold === 'startup_recovery_classifier_pending')) {
      return { adopted: false, woken: false, startupHeld: true, startupHoldReason: startupHold }
    }
    let claimRecord = claimFromWork(work)
    const occupying = deps.pruneStaleActiveClaim(sessionId)
    if (occupying !== undefined) {
      const sameDelivery = occupying.workId === work.workId
        && occupying.claimToken === work.claimToken
        && occupying.deliveryKey === key
      if (!sameDelivery) {
        deps.rememberHeldAdoption(sessionId, work, deliveryStatus)
        return { adopted: false, woken: false, held: true }
      }
      if (deliveryStatus?.status !== 'queued') {
        return { adopted: true, woken: false, alreadyActive: true }
      }
      // A queued adoption of the exact live claim still has to finish the wake path:
      // the in-memory claim alone does not prove DSH's driver has admitted the parked input.
      claimRecord = occupying
    } else {
      activeClaims.set(sessionId, claimRecord)
      activeWorkClaims.set(work.workId, sessionId)
    }
    seedAdoptedLiveTurnEvidence(sessionId, work.activeDeliveryKey, deliveryStatus, work.activeTurn)

    if (deliveryStatus?.status !== 'queued') {
      deps.markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
      return { adopted: true, woken: false }
    }

    let wakeEnqueued = false
    deps.beginWorkDispatch(work.workId)
    try {
      await boundedDispatchStage(
        Promise.resolve().then(() => rt.ensureCapabilities?.(sessionId, { activationTimeoutMs: deps.activationTimeoutMs(), activationCancelTimeoutMs: deps.activationCancelTimeoutMs() })),
        'capability check',
        sessionId,
        deps.capabilityCheckTimeoutMs(),
      )
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        return { adopted: false, woken: false }
      }
      const agent = await boundedDispatchStage(
        Promise.resolve().then(() => rt.resolveAgent(sessionId, { activationTimeoutMs: deps.activationTimeoutMs(), activationCancelTimeoutMs: deps.activationCancelTimeoutMs() })),
        'session activation',
        sessionId,
        deps.activationTimeoutMs(),
      )
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
        deps.releaseClaimRecord(sessionId, claimRecord)
        return { adopted: false, woken: false }
      }
      if (agent.status === 'running') {
        if (!snapshotStillMatches() || activeClaims.get(sessionId) !== claimRecord) {
          deps.releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        deps.markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        return { adopted: true, woken: false }
      }

      const nextStepHit = (agent.inbox?.nextStep ?? []).find(m => matchesIdempotency(m?.source, key))
      const nextTurnHit = nextStepHit ? undefined : (agent.inbox?.nextTurn ?? []).find(m => matchesIdempotency(m?.source, key))
      const parked = nextStepHit ?? nextTurnHit
      const target = nextStepHit ? 'next-step' : 'next-turn'

      if (parked !== undefined) {
        if (!snapshotStillMatches() || activeClaims.get(sessionId) !== claimRecord) {
          deps.releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false, reconciled: { action: 'stale_snapshot' } }
        }
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
          deps.releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        const msg = createUserMessage({ content: parked.content, source: parked.source })
        const caps = deps.dshCapabilities(agent)
        if (caps.idempotency && typeof agent.send === 'function') {
          agent.send(msg, target, true, { idempotencyKey: key })
        } else {
          agent.inbox?.remove?.(parked.id)
          if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
          else agent.followup(msg)
        }
        wakeEnqueued = true
        await boundedDispatchStage(
          Promise.resolve().then(() => ctx.sessions?.flush?.(agent.session)),
          'session flush',
          sessionId,
          deps.flushTimeoutMs(),
        )
        if (!deps.hasDispatchLease(coordDb, dispatchLease)) {
          deps.releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        deps.markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        return { adopted: true, woken: true }
      }

      // Message already left the inbox between cold read and hydration: re-query D2 and reconcile.
      deps.releaseClaimRecord(sessionId, claimRecord)
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }
      const rechecked = await deps.queryDeliveryStatusCancellable(sessionId, { idempotencyKey: key }, deps.activationTimeoutMs())
      if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { adopted: false, woken: false }
      // Live agent is idle and the parked message is missing from `agent.inbox`, yet cold D2
      // inspection still reports `queued`. Never re-insert a dead `activeClaims` entry (deadlock)
      // and never mint a fresh delivery key while the original parked entry may still replay
      // (duplicate delivery): fail closed to `needs_verification` and unblock waiting parents (#2808).
      if (rechecked?.status === 'queued' && agent.status !== 'running') {
        const paused = coordDb.transaction(() => {
          if (!snapshotStillMatches()) return undefined
          return coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'parked_delivery_missing_from_inbox',
            detail: {
              sessionId,
              deliveryKey: key,
              recheckedStatus: rechecked.status,
              messageId: rechecked.messageId ?? null,
            },
          })
        })
        if (paused === undefined) return { adopted: false, woken: false }
        deps.clearAdoptionRecovery(work.workId)
        if (paused.wokenParents?.length > 0) void deps.kickScheduler()
        return { adopted: false, woken: false, paused }
      }
      const reconciled = coordDb.transaction(() => {
        if (!snapshotStillMatches()) return { action: 'stale_snapshot' }
        return coordDb.reconcileDeliveryStatus({
          workId: work.workId,
          deliveryStatus: rechecked,
          autoSettle: true,
          expectedClaimToken: work.claimToken,
          expectedDeliveryKey: key,
        })
      })
      if (reconciled.action === 'stale_snapshot') {
        return { adopted: false, woken: false, reconciled }
      }
      if (rechecked?.consumed === true || rechecked?.status === 'running' || rechecked?.status === 'completed') {
        deps.markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
      }
      if (reconciled.action === 'adopt_live') {
        const occupying = deps.pruneStaleActiveClaim(sessionId)
        const sameDelivery = occupying !== undefined
          && occupying.workId === work.workId
          && occupying.claimToken === work.claimToken
          && occupying.deliveryKey === key
        if (occupying !== undefined && !sameDelivery) {
          deps.rememberHeldAdoption(sessionId, reconciled.work ?? work, rechecked)
          return { adopted: false, woken: false, held: true, reconciled: { action: 'session_claim_occupied', work: reconciled.work } }
        }
        activeClaims.set(sessionId, claimRecord)
        activeWorkClaims.set(work.workId, sessionId)
        seedAdoptedLiveTurnEvidence(sessionId, key, rechecked, work.activeTurn)
      } else if (reconciled.settled && (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped')) {
        deps.emitWorkSettled({
          outcome: reconciled.action === 'settled' ? 'done' : reconciled.action,
          ...reconciled,
        })
      }
      return { adopted: reconciled.action === 'adopt_live', woken: false, reconciled }
    } catch (error) {
      if (wakeEnqueued) {
        if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
          deps.releaseClaimRecord(sessionId, claimRecord)
          return { adopted: false, woken: false }
        }
        // The parked input has already been re-admitted to the live Agent. A flush
        // timeout is a durability signal, not a wake failure: the running turn keeps
        // the exact claim it needs for settlement instead of being paused blind.
        deps.markWorkDeliveredPairs(work, claimRecord.throughSeq, sessionId, { consumesInbox: claimRecord.consumesInbox, exactSeq: claimRecord.exactSeq })
        rt.warn?.('ds-bot: post-wake flush for adopted delivery %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
        return { adopted: true, woken: true, flushError: error }
      }
      deps.releaseClaimRecord(sessionId, claimRecord)
      if (!deps.hasDispatchLease(coordDb, dispatchLease) || isWriteLeaseLossError(error)) {
        return { adopted: false, woken: false }
      }
      if (deps.isActivationClassDispatchError(error)) {
        const attempts = (adoptionActivationRetryAttempts.get(work.workId) ?? 0) + 1
        adoptionActivationRetryAttempts.set(work.workId, attempts)
        const retryDelayMs = deps.heldAdoptionRetryDelayMs(work.workId)
        deps.rememberHeldAdoption(sessionId, work, deliveryStatus, { retryAfter: Date.now() + retryDelayMs })
        deps.scheduleHeldAdoptionRetry(sessionId, retryDelayMs)
        rt.warn?.('ds-bot: adopting queued delivery for %s on %s hit a transient activation timeout; retrying: %s', work.workId, sessionId, error?.message ?? error)
        return { adopted: false, woken: false, retrying: true, error }
      }
      rt.warn?.('ds-bot: adopting queued delivery for %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
      let outcome
      try {
        outcome = coordDb.transaction(() => {
          if (!snapshotStillMatches()) return undefined
          if (work.kind !== 'foreground' && isNotFoundSessionError(error)) {
            return {
              kind: 'settled',
              result: coordDb.settleWork({
                workId: work.workId,
                outcome: 'failed',
                force: true,
                error: { code: error.code ?? 'session/not-found', message: String(error?.message ?? error) },
              }),
            }
          }
          coordDb.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'queued_delivery_adopt_failed',
            detail: { sessionId, deliveryKey: work.activeDeliveryKey, message: String(error?.message ?? error) },
          })
          return { kind: 'paused' }
        })
      } catch (fallbackError) {
        if (deps.isStopped(coordDb) || isWriteLeaseLossError(fallbackError)) {
          return { adopted: false, woken: false }
        }
        throw fallbackError
      }
      if (outcome !== undefined) deps.clearAdoptionRecovery(work.workId)
      if (outcome?.kind === 'settled' && outcome.result.settled) {
        deps.emitWorkSettled({ outcome: 'failed', ...outcome.result })
      }
      return { adopted: false, woken: false }
    } finally {
      deps.endWorkDispatch(work.workId)
    }
  }

  async function cancelSessionExecution({
    sessionId, workId, directDeliveryKey, claimSnapshot, directAuthority, by, ownedSubagentChildIds, cancelledTurns,
  }) {
    const ownsLiveCommittedTurn = () => {
      const claim = activeClaims.get(sessionId)
      if (claimSnapshot !== undefined && claim === claimSnapshot) {
        return deps.hasOpenTurnDeliveryEvidence(sessionId, claimSnapshot.deliveryKey)
      }
      return claim === undefined && deps.hasOpenTurnDeliveryEvidence(sessionId, directDeliveryKey)
    }
    const preAuthorized = directAuthority || ownsLiveCommittedTurn()
    if (preAuthorized) {
      await rt.stopSubagents?.(sessionId).catch(() => {})
    } else if (workId) {
      for (const childId of rt.subagentsForWork?.(sessionId, workId) ?? []) {
        ownedSubagentChildIds.add(childId)
      }
      if (ownedSubagentChildIds.size > 0) {
        await rt.stopSubagents?.(sessionId, { workId, childIds: [...ownedSubagentChildIds] }).catch(() => {})
      }
    }
    const matchesWorkInput = msg => workId && (
      msg?.source?.coordWorkId === workId || msg?.source?.exchangeId === workId
      || (directDeliveryKey !== undefined && matchesIdempotency(msg?.source, directDeliveryKey))
    )
    const postAuthorized = directAuthority || ownsLiveCommittedTurn()
    let agent = ctx.get?.('agents')?.get?.(sessionId)
    let matchingQueuedInput = false
    if (agent === undefined && !postAuthorized && workId) {
      const inbox = await rt.readSessionInbox?.(sessionId, { allowHydration: false }).catch(() => undefined)
      agent = inbox?.agent ?? ctx.get?.('agents')?.get?.(sessionId)
      matchingQueuedInput = [...(inbox?.nextStep ?? []), ...(inbox?.nextTurn ?? [])].some(matchesWorkInput)
    }
    let hydrated = false
    const hydrationAuthorized = directAuthority || ownsLiveCommittedTurn()
    if (agent === undefined && (hydrationAuthorized || matchingQueuedInput)) {
      agent = await rt.resolveAgent?.(sessionId).catch(() => undefined)
      hydrated = agent !== undefined
    }
    if (!agent) return
    const stillOwnsExecutionOnSession = directAuthority || ownsLiveCommittedTurn()
    let cancelledAgent = false
    if (stillOwnsExecutionOnSession && agent.status === 'running' && typeof agent.cancel === 'function') {
      const turn = rt.live?.get?.(sessionId)?.turn
      try {
        agent.cancel({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
        cancelledAgent = true
        if (Number.isInteger(turn)) cancelledTurns.push({ sessionId, turn })
      } catch {}
    }
    try {
      let removed = false
      for (const msg of [...(agent.inbox?.nextStep ?? []), ...(agent.inbox?.nextTurn ?? [])]) {
        if (!matchesWorkInput(msg)) continue
        try { removed = agent.inbox?.remove?.(msg.id) === true || removed } catch {}
      }
      if (hydrated && removed) await ctx.sessions?.flush?.(agent.session)
    } catch {}
    if (cancelledAgent && typeof rt.redriveInbox === 'function'
      && !(typeof by === 'string' && by.startsWith('roster:'))
      && ((agent.inbox?.nextTurn?.length ?? 0) > 0 || (agent.inbox?.nextStep?.length ?? 0) > 0)) {
      const redrive = rt.redriveInbox
      void agent.whenIdle?.().then(() => { redrive(agent) }).catch(() => {})
    }
  }

  async function abortWorkExecution(workOrId, { reason = 'Stopped', by, cascadeChildren = false } = {}) {
    if (Array.isArray(workOrId?.executionSnapshots)) {
      const results = await Promise.allSettled(workOrId.executionSnapshots.map(work => abortWorkExecution(work, { reason, by })))
      const completed = results.flatMap(result => result.status === 'fulfilled' ? [result.value] : [])
      return {
        stopped: completed.some(result => result.stopped),
        work: results[0]?.value?.work,
        cancelledTurns: completed.flatMap(result => result.cancelledTurns),
      }
    }
    const workId = typeof workOrId === 'string' ? workOrId : (workOrId?.workId ?? workOrId?.id)
    const executionSnapshot = typeof workOrId?.status === 'string' ? workOrId : undefined
    let sessionId = workOrId?.sessionId ?? workOrId?.toSession
    let settledResult
    let childExecutions = []
    const cancelledTurns = []
    if (workId) deps.clearTransientRetryTimer(workId)

    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    const mappedSession = workId ? activeWorkClaims.get(workId) : undefined
    sessionId ??= mappedSession
    let ownsExecutionOnSession = workId === undefined
    let legacyDirectCancel = false
    let claimSnapshot
    let directDeliveryKey
    const ownedSubagentChildIds = new Set()
    const collectCoordSubagentChildren = (targetWorkId) => {
      if (!targetWorkId || !coordDb || coordDb.isClosed?.()) return
      try {
        for (const w of coordDb.listWorks?.({ limit: null }) ?? []) {
          if (w.parentWorkId === targetWorkId && typeof w.meta?.child === 'string' && w.meta.child !== '') {
            ownedSubagentChildIds.add(w.meta.child)
          }
        }
        for (const wait of coordDb.listWaits?.({ workId: targetWorkId, kind: 'subagent' }) ?? []) {
          const cid = wait.meta?.childId ?? wait.targetId
          if (typeof cid === 'string' && cid !== '') ownedSubagentChildIds.add(cid)
        }
      } catch { /* best-effort */ }
    }
    if (workId) stoppingWorkIds.set(workId, (stoppingWorkIds.get(workId) ?? 0) + 1)
    try {
      if (workId && coordDb && !coordDb.readonly && !coordDb.isClosed()) {
        deps.hookCoordDbTimerCleanup(coordDb)
        const existing = coordDb.getWork(workId)
        if (existing) {
          const execution = existing.status === 'stopped' ? executionSnapshot ?? existing : existing
          sessionId ??= execution.sessionId ?? rt.resolveLogicalSession?.(execution.logicalAddress)
          collectCoordSubagentChildren(workId)
          let memoryClaim = sessionId ? activeClaims.get(sessionId) : undefined
          const memoryOwnsTurn = memoryClaim?.workId === workId
            && (execution.claimToken == null || memoryClaim.claimToken === execution.claimToken)
            && (execution.activeDeliveryKey == null || memoryClaim.deliveryKey === execution.activeDeliveryKey)
          // A nested group synthesis can own a ready-queue token without being a scheduler claim.
          const groupDispatch = execution.kind === 'room_work' && execution.claimOwner === 'groups:round'
          if ((execution.status === 'running' || execution.status === 'waiting')
            && sessionId === execution.sessionId
            && (execution.claimToken == null || groupDispatch)
            && execution.meta?.activeDelivery?.idempotencyKey === execution.activeDeliveryKey
            && typeof execution.activeDeliveryKey === 'string' && execution.activeDeliveryKey !== '') {
            directDeliveryKey = execution.activeDeliveryKey
          }
          const durableOwnsTurn = execution.status === 'running'
            && execution.sessionId === sessionId
            && !groupDispatch
            && typeof execution.claimToken === 'string'
            && typeof execution.activeDeliveryKey === 'string'
            && Number.isInteger(execution.activeTurn)
          ownsExecutionOnSession = memoryClaim !== undefined ? memoryOwnsTurn : durableOwnsTurn
          if (!memoryClaim && durableOwnsTurn && deps.hasOpenTurnDeliveryEvidence(sessionId, execution.activeDeliveryKey)) {
            memoryClaim = {
              workId,
              claimToken: execution.claimToken,
              claimedRevision: execution.claimedRevision ?? execution.revision,
              claimedInboxSeq: execution.claimedInboxSeq ?? execution.lastDeliveredSeq ?? 0,
              deliveryKey: execution.activeDeliveryKey,
              throughSeq: execution.lastDeliveredSeq ?? execution.claimedInboxSeq ?? 0,
              logicalAddress: execution.logicalAddress,
            }
            activeClaims.set(sessionId, memoryClaim)
            activeWorkClaims.set(workId, sessionId)
          }
          claimSnapshot = ownsExecutionOnSession && memoryClaim !== undefined
            ? memoryClaim
            : undefined
          const { executionSnapshots, ...result } = coordDb.stopWork(workId, {
            reason, by, cascadeChildren, captureExecution: cascadeChildren,
          })
          settledResult = result
          childExecutions = executionSnapshots?.filter(child => child.workId !== workId) ?? []
          if (result.settled) deps.emitWorkSettled({ outcome: 'stopped', ...result })
        } else {
          // Legacy pre-coordination snapshots carry no SQLite row.
          legacyDirectCancel = executionSnapshot === undefined
        }
      }

      if (typeof sessionId === 'string' && sessionId !== '') {
        await cancelSessionExecution({
          sessionId,
          workId,
          directDeliveryKey,
          claimSnapshot,
          directAuthority: workId === undefined || legacyDirectCancel,
          by,
          ownedSubagentChildIds,
          cancelledTurns,
        })
      }
    } finally {
      // Neither an inbox sweep error nor any other failure above may strand the claim or stall the
      // scheduler: release them in `finally` so queued works behind this one always keep flowing.
      if (workId) {
        try {
          const currentMappedSession = activeWorkClaims.get(workId)
          if (currentMappedSession) {
            activeWorkClaims.delete(workId)
            if (activeClaims.get(currentMappedSession)?.workId === workId) activeClaims.delete(currentMappedSession)
          }
        } catch {}
        const holds = (stoppingWorkIds.get(workId) ?? 1) - 1
        if (holds > 0) stoppingWorkIds.set(workId, holds)
        else stoppingWorkIds.delete(workId)
      }
      queueMicrotask(() => void deps.kickScheduler())
    }

    if (childExecutions.length > 0) {
      const children = await abortWorkExecution({ executionSnapshots: childExecutions }, { reason, by })
      cancelledTurns.push(...children.cancelledTurns)
    }
    return { stopped: Boolean(settledResult?.settled || sessionId), work: settledResult?.work, cancelledTurns }
  }

  return {
    notifyTurnLifecycle,
    seedAdoptedLiveTurnEvidence,
    claimFromWork,
    adoptActiveDelivery,
    adoptActiveDeliveryInner,
    abortWorkExecution,
  }
}
