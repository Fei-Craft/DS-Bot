// Unified DSH execution adapter (D1–D4 dual-mode with 0.2.2-rc.5 fallback) and single
// coordination scheduler pump consuming `rt.coordDb` ready cards in strict priority order.
//
// This top-level module is a thin composition facade: domain logic lives in sibling
// factories under `./dsh-adapter/`, while all `rt.*` ownership stays statically declared here.
import { createClaimTracker } from './dsh-adapter/claims.js'
import { createDirectContinuations } from './dsh-adapter/continuations.js'
import { createTurnLifecycle } from './dsh-adapter/lifecycle.js'
import { createNoteDelivery } from './dsh-adapter/notes.js'
import { createWorkScheduler } from './dsh-adapter/scheduler.js'
import { createDshAdapterState } from './dsh-adapter/state.js'
import { createStrandedRecovery } from './dsh-adapter/stranded-recovery.js'

export { createPersistedSessionFileProbe, inspectDeliveryStatusFromEvents } from './dsh-adapter/helpers.js'

export function install(rt) {
  const { ctx } = rt
  const state = createDshAdapterState()
  const deps = {}

  const claims = createClaimTracker({ rt, state, deps })
  const notes = createNoteDelivery({ rt, state, deps })
  const continuations = createDirectContinuations({ rt, state, deps })
  const stranded = createStrandedRecovery({ rt, state, deps })
  const lifecycle = createTurnLifecycle({ rt, state, deps })
  const scheduler = createWorkScheduler({ rt, state, deps })

  Object.assign(deps, claims, notes, continuations, stranded, lifecycle, scheduler)

  if (ctx.sessionController?.capabilities?.beforePrompt) {
    ctx.on('session/before-prompt', async (payload, next) => {
      const decision = await scheduler.runPromptGates({
        ...payload,
        sessionId: payload?.request?.sessionId,
      })
      if (decision.kind !== 'pass') return decision
      const targetSid = payload?.request?.sessionId
      if (typeof targetSid === 'string' && targetSid !== '') {
        await notes.drainPendingNotes(targetSid).catch(() => {})
      }
      return next()
    })
  }

  const offNoteCacheReleased = rt.onSessionReleased?.((sessionId) => {
    notes.invalidateSessionNoteEventCache(sessionId)
  })
  const offNoteCacheArchived = ctx.on?.('workspace/session-archived', ({ sessionId } = {}) => {
    notes.invalidateSessionNoteEventCache(sessionId)
  })

  ctx.on('agent/pre-step', notes.handlePreStep)

  queueMicrotask(scheduler.restoreTransientRetries)
  const offAdopted = rt.onAdopted?.(() => {
    if (state.disposed) return
    state.transientRetryRestoreNeeded = true
    queueMicrotask(scheduler.restoreTransientRetries)
  })

  ctx.effect?.(() => () => {
    state.disposed = true
    offAdopted?.()
    offNoteCacheReleased?.()
    offNoteCacheArchived?.()
    state.sessionNoteCacheById.clear()
    scheduler.clearRetryTimer()
    scheduler.clearReconcileTimer()
    state.idleWatchers.clear()
    state.activeClaims.clear()
    state.activeWorkClaims.clear()
    state.heldAdoptions.clear()
    state.adoptionRecoveryClaims.clear()
    state.adoptionActivationRetryAttempts.clear()
    for (const timer of state.heldAdoptionRetryTimers.values()) clearTimeout(timer)
    state.heldAdoptionRetryTimers.clear()
    continuations.clearPendingContinuationRetryTimer()
    state.stoppingWorkIds.clear()
    state.fallbackYieldedSessions.clear()
    state.recentFallbackYieldTurns.clear()
    state.pendingFallbackNoteAcks.clear()
    state.turnDeliveryEvidence.clear()
    state.turnObservedUserMessages.clear()
    state.preStepAcceptedContinuations.clear()
    state.pendingContinuationFlushes.clear()
    state.pendingCommittedNoteFlushes.clear()
    state.latestObservedTurn.clear()
    state.pendingBotIds.clear()
    state.pendingWorkIds.clear()
    state.pendingPumpAll = false
    state.pendingAttachWorks.clear()
    state.pendingTurnVerifications.clear()
    for (const workId of state.transientRetryTimers.keys()) scheduler.clearTransientRetryTimer(workId)
    for (const off of state.coordDbUnsubscribers.splice(0)) {
      try { off() } catch {}
    }
    state.dispatchErrorListeners.clear()
    state.workSettledListeners.clear()
    for (const flight of state.inFlightColdObservations.values()) {
      flight.done = true
      try { flight.controller.abort() } catch {}
    }
    state.inFlightColdObservations.clear()
  }, 'ds-bot: dsh adapter')

  Object.assign(rt, {
    dshCapabilities: scheduler.dshCapabilities,
    kickScheduler: scheduler.kickScheduler,
    reconcileScheduler: scheduler.reconcileScheduler,
    recoverStrandedRunningWork: stranded.recoverStrandedRunningWork,
    recoverStrandedRunningWorkAsync: stranded.recoverStrandedRunningWorkAsync,
    isPendingAttachWork: workId => state.pendingAttachWorks.has(workId),
    awaitPendingTurnVerification: async (workId) => {
      if (typeof workId !== 'string' || workId === '') return
      const pending = state.pendingTurnVerifications.get(workId)
      if (pending !== undefined) await pending.catch(() => {})
    },
    dispatchNote: notes.dispatchNote,
    drainPendingNotes: notes.drainPendingNotes,
    moveSilentNotes: notes.moveSilentNotes,
    movePartDeliveryClaim: claims.movePartDeliveryClaim,
    noteHeldPartDeliveryRecovery: claims.noteHeldPartDeliveryRecovery,
    retireForegroundNotes: notes.retireForegroundNotes,
    queryDeliveryStatus: stranded.queryDeliveryStatus,
    readSessionEvidence: stranded.readSessionEvidence,
    registerPromptGate: scheduler.registerPromptGate,
    yieldToolTurn: notes.yieldToolTurn,
    wasFallbackYielded: claims.wasFallbackYielded,
    abortWorkExecution: lifecycle.abortWorkExecution,
    markWorkDeliveredPairs: scheduler.markWorkDeliveredPairs,
    hasActiveWorkClaim(workId, claimToken) {
      if (typeof workId !== 'string' || workId === '') return false
      const sid = state.activeWorkClaims.get(workId)
      if (sid === undefined) return false
      const claim = state.activeClaims.get(sid)
      if (claim === undefined || claim.workId !== workId) return false
      return claimToken === undefined || claim.claimToken === claimToken
    },
    hasActiveSessionClaim(sessionId) {
      if (typeof sessionId !== 'string' || sessionId === '') return false
      return claims.pruneStaleActiveClaim(sessionId) !== undefined
    },
    adoptActiveDelivery: lifecycle.adoptActiveDelivery,
    seedAdoptedLiveTurnEvidence: lifecycle.seedAdoptedLiveTurnEvidence,
    adoptDirectContinuation: continuations.adoptDirectContinuation,
    rotateCoordRetryDelivery: claims.rotateCoordRetryDelivery,
    sendDirectContinuation: continuations.sendDirectContinuation,
    scanPendingDirectContinuations: continuations.scanPendingDirectContinuations,
    adoptQueuedDelivery: (work, sessionId) => lifecycle.adoptActiveDelivery(work, sessionId, { status: 'queued' }),
    onWorkSettled: claims.onWorkSettled,
    emitWorkSettled: claims.emitWorkSettled,
    settleUnadmittedDelivery(sessionId, turn, info, failure, { toolCount } = {}) {
      const active = state.activeClaims.get(sessionId)
      if (active !== undefined && !claims.infoMatchesClaim(info, active)) return false
      lifecycle.notifyTurnLifecycle({
        type: failure === undefined ? 'turn/aborted' : 'turn/failed', sessionId, turn, info,
        reasonKind: failure === undefined ? 'aborted' : 'error',
        isUserTurn: false, hadUserMessage: false,
        ...(Number.isFinite(toolCount) ? { toolCount } : {}),
        ...(failure === undefined ? {} : { failure }),
      })
      return true
    },
    notifyTurnLifecycle: lifecycle.notifyTurnLifecycle,
  })

  const initialCoordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
  if (initialCoordDb && !initialCoordDb.isClosed?.()) scheduler.hookCoordDbTimerCleanup(initialCoordDb)
}
