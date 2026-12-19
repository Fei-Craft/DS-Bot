import { REPLY_KIND, SOURCE_KIND } from '../constants.js'
import { serviceOf } from '../services.js'
import { matchesIdempotency, isWriteLeaseLossError, SCHEDULER_RETRY_INITIAL_MS, SCHEDULER_RETRY_MAX_MS, deliveryEvidenceKeys, sourceClaimsDeliveryKey } from './helpers.js'

export function createClaimTracker({ rt, state, deps = {} }) {
  const { ctx } = rt
  const {
    activeClaims,
    activeWorkClaims,
    adoptionActivationRetryAttempts,
    adoptionRecoveryClaims,
    dispatchingWorkCounts,
    emittedWorkRefs,
    fallbackYieldedSessions,
    heldAdoptionRetryTimers,
    heldAdoptions,
    preStepAcceptedContinuations,
    recentFallbackYieldTurns,
    stoppingWorkIds,
    turnDeliveryEvidence,
    turnObservedUserMessages,
    workSettledListeners,
  } = state

  const wasFallbackYielded = (sessionId, turn) => {
    if (fallbackYieldedSessions.has(sessionId)) return true
    return Number.isInteger(turn) && recentFallbackYieldTurns.get(sessionId) === turn
  }

  const releaseClaimRecord = (sessionId, claimRecord) => {
    if (claimRecord === undefined || activeClaims.get(sessionId) !== claimRecord) return false
    activeClaims.delete(sessionId)
    if (activeWorkClaims.get(claimRecord.workId) === sessionId) {
      activeWorkClaims.delete(claimRecord.workId)
    }
    retryHeldAdoptions(sessionId)
    return true
  }

  function clearAdoptionRecovery(workId) {
    if (typeof workId !== 'string' || workId === '') return
    adoptionRecoveryClaims.delete(workId)
    adoptionActivationRetryAttempts.delete(workId)
    for (const [sid, byWork] of heldAdoptions.entries()) {
      byWork.delete(workId)
      if (byWork.size === 0) heldAdoptions.delete(sid)
    }
  }

  function rememberHeldAdoption(sessionId, work, deliveryStatus, { retryAfter } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '' || typeof work?.workId !== 'string' || work.workId === '') return
    let byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined) heldAdoptions.set(sessionId, byWork = new Map())
    byWork.set(work.workId, { work: { ...work }, deliveryStatus, retryAfter })
    let owner = adoptionRecoveryClaims.get(work.workId)
    if (owner === undefined || owner.claimToken !== work.claimToken || owner.deliveryKey !== work.activeDeliveryKey) {
      owner = { inflight: 0 }
      adoptionRecoveryClaims.set(work.workId, owner)
    }
    owner.sessionId = sessionId
    owner.claimToken = work.claimToken
    owner.deliveryKey = work.activeDeliveryKey
  }

  const heldPartTargetsForWork = (work, ...extras) => {
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    const roomSid = work?.roomId !== undefined && work?.botId !== undefined
      ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
      : undefined
    return [...new Set([resolvedSid, roomSid, ...extras, work?.sessionId]
      .filter(s => typeof s === 'string' && s !== ''))]
  }

  const hasPendingHeldPartForTargets = (targets) => {
    if (!Array.isArray(targets) || targets.length === 0) return false
    if (typeof rt.hasHeldPartSwitchingSource === 'function') {
      return targets.some(target => rt.hasHeldPartSwitchingSource(target) === true)
    }
    const switching = rt.state?.switching
    if (!switching || typeof switching !== 'object') return false
    const targetSet = new Set(targets)
    for (const [sid, owner] of Object.entries(switching)) {
      if (owner == null || owner.missing || owner.contentBlocked || owner.archiveOnly === true || owner.orphanOnly === true) continue
      const dest = owner.roomId !== undefined && owner.botId !== undefined
        ? rt.roomOf?.(owner.roomId)?.sessions?.[owner.botId]
        : (owner.next ?? (owner.botId !== undefined ? rt.chatOf?.(owner.botId) : undefined))
      if (typeof dest === 'string' && dest !== '' && dest !== sid && targetSet.has(dest)) return true
    }
    return false
  }

  async function checkHeldPartDeliveryForWork(work, ...extras) {
    const targets = heldPartTargetsForWork(work, ...extras)
    if (typeof rt.hasHeldPartDelivery !== 'function') {
      return { status: 'missing_helper', target: targets[0] }
    }
    if (targets.length === 0) return { status: 'absent', target: undefined }
    let unknownTarget
    for (const target of targets) {
      let held = 'unknown'
      try {
        held = await rt.hasHeldPartDelivery(target, work) ?? 'unknown'
      } catch {
        held = 'unknown'
      }
      if (held === 'found') return { status: 'found', target }
      if (held === 'unknown' && unknownTarget === undefined) unknownTarget = target
    }
    if (unknownTarget !== undefined) return { status: 'unknown', target: unknownTarget }
    return { status: 'absent', target: targets[0] }
  }

  function noteHeldPartDeliveryRecovery(work, sessionId) {
    if (typeof work?.workId !== 'string' || work.workId === ''
      || typeof work.claimToken !== 'string' || work.claimToken === ''
      || typeof work.activeDeliveryKey !== 'string' || work.activeDeliveryKey === '') return false
    let owner = adoptionRecoveryClaims.get(work.workId)
    if (owner === undefined || owner.claimToken !== work.claimToken || owner.deliveryKey !== work.activeDeliveryKey) {
      owner = { inflight: 0 }
      adoptionRecoveryClaims.set(work.workId, owner)
    }
    owner.sessionId = typeof sessionId === 'string' && sessionId !== ''
      ? sessionId
      : (heldPartTargetsForWork(work)[0] ?? work.sessionId)
    owner.claimToken = work.claimToken
    owner.deliveryKey = work.activeDeliveryKey
    owner.heldPart = true
    return true
  }

  function verifyHeldPartDeliveryRecovery(workId, owner) {
    if ((owner?.inflight ?? 0) > 0) return
    const expectedClaimToken = owner.claimToken
    const expectedDeliveryKey = owner.deliveryKey
    owner.inflight += 1
    void (async () => {
      const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      const work = coordDb?.getWork?.(workId)
      if (work?.status !== 'running'
        || work.claimToken !== expectedClaimToken
        || work.activeDeliveryKey !== expectedDeliveryKey) {
        if (adoptionRecoveryClaims.get(workId) === owner) clearAdoptionRecovery(workId)
        return
      }
      if (activeWorkClaims.has(workId)) {
        if (adoptionRecoveryClaims.get(workId) === owner) clearAdoptionRecovery(workId)
        return
      }
      const held = await checkHeldPartDeliveryForWork(work, owner.sessionId)
      if (adoptionRecoveryClaims.get(workId) !== owner
        || owner.claimToken !== expectedClaimToken
        || owner.deliveryKey !== expectedDeliveryKey) return
      if (held.status === 'missing_helper') return
      if (state.disposed || rt.readOnly?.() !== undefined) return
      const latestDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      const latest = latestDb?.getWork?.(workId)
      if (latest?.status !== 'running'
        || latest.claimToken !== expectedClaimToken
        || latest.activeDeliveryKey !== expectedDeliveryKey
        || activeWorkClaims.has(workId)) {
        clearAdoptionRecovery(workId)
        return
      }
      if (held.status === 'absent') {
        clearAdoptionRecovery(workId)
        return
      }
      if (typeof held.target === 'string' && held.target !== '') owner.sessionId = held.target
      if (held.status === 'found') {
        void rt.heldBack?.().catch(error => {
          rt.warn?.('ds-bot: handing on input kept in earlier parts failed: %s', error?.message ?? error)
        })
      }
    })().catch(error => {
      rt.warn?.('ds-bot: re-checking an earlier-part delivery for %s failed: %s', workId, error?.message ?? error)
    }).finally(() => {
      owner.inflight = Math.max(0, owner.inflight - 1)
    })
  }

  const adoptionRecoveryProtects = (workId, coordDb) => {
    const owner = adoptionRecoveryClaims.get(workId)
    if (owner === undefined) return false
    const current = coordDb?.getWork?.(workId)
    if (current?.status === 'running'
      && current.claimToken === owner.claimToken
      && current.activeDeliveryKey === owner.deliveryKey) return true
    clearAdoptionRecovery(workId)
    return false
  }

  const heldAdoptionRetryDelayMs = (workId) => {
    const initialMs = Math.max(10, Number(rt.schedulerRetryInitialMs) || SCHEDULER_RETRY_INITIAL_MS)
    const maxMs = Math.max(initialMs, Number(rt.schedulerRetryMaxMs) || SCHEDULER_RETRY_MAX_MS)
    const attempt = Math.max(1, adoptionActivationRetryAttempts.get(workId) ?? 1)
    return Math.min(initialMs * (2 ** (attempt - 1)), maxMs)
  }

  function scheduleHeldAdoptionRetry(sessionId, delayMs) {
    if (state.disposed || heldAdoptionRetryTimers.has(sessionId)) return
    const timer = setTimeout(() => {
      heldAdoptionRetryTimers.delete(sessionId)
      if (!state.disposed) retryHeldAdoptions(sessionId)
    }, Math.max(1, delayMs))
    timer.unref?.()
    heldAdoptionRetryTimers.set(sessionId, timer)
  }

  function retryHeldAdoptions(sessionId) {
    const byWork = heldAdoptions.get(sessionId)
    if (byWork === undefined || byWork.size === 0) return
    queueMicrotask(() => {
      if (state.disposed) return
      let coordDb
      try {
        coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
      } catch {
        return
      }
      if (!coordDb || coordDb.isClosed?.() || isStopped(coordDb) || pruneStaleActiveClaim(sessionId) !== undefined) return
      for (const [workId, held] of [...byWork.entries()]) {
        const current = coordDb.getWork(workId)
        const key = held.work.activeDeliveryKey
        if (!current || current.status !== 'running' || current.claimToken !== held.work.claimToken || current.activeDeliveryKey !== key) {
          clearAdoptionRecovery(workId)
          continue
        }
        const owner = adoptionRecoveryClaims.get(workId)
        if ((owner?.inflight ?? 0) > 0) continue
        const waitMs = Number.isFinite(held.retryAfter) ? held.retryAfter - Date.now() : 0
        if (waitMs > 0) {
          scheduleHeldAdoptionRetry(sessionId, waitMs)
          continue
        }
        if (owner !== undefined) owner.inflight += 1
        void deps.adoptActiveDelivery(current, sessionId, held.deliveryStatus)
          .then((result) => {
            if (result?.retrying === true || result?.held === true || result?.reconciled?.action === 'session_claim_occupied') return
            clearAdoptionRecovery(workId)
          })
          .catch(error => {
            rt.warn?.('ds-bot: adopting held delivery for %s on %s failed: %s', workId, sessionId, error?.message ?? error)
            const latestHeld = byWork.get(workId)
            if (latestHeld !== undefined && !Number.isFinite(latestHeld.retryAfter)) {
              const retryAfter = Date.now() + heldAdoptionRetryDelayMs(workId)
              latestHeld.retryAfter = retryAfter
              scheduleHeldAdoptionRetry(sessionId, retryAfter - Date.now())
            }
          })
          .finally(() => {
            if (owner !== undefined) owner.inflight = Math.max(0, owner.inflight - 1)
            if (byWork.size === 0 && heldAdoptions.get(sessionId) === byWork) heldAdoptions.delete(sessionId)
          })
      }
      if (byWork.size === 0 && heldAdoptions.get(sessionId) === byWork) heldAdoptions.delete(sessionId)
    })
  }

  const matchesActiveRetryDelivery = (source, active) => (
    active !== undefined
    && typeof source?.coordDeliveryKey === 'string' && source.coordDeliveryKey !== ''
    && source.coordWorkId === active.workId
    && source.coordClaimToken === active.claimToken
    && source.coordDeliveryKey === active.deliveryKey
  )

  const infoMatchesClaim = (info, claim) => {
    if (info === undefined || claim === undefined || info.coordWorkId === undefined) return false
    if (info.coordWorkId !== claim.workId && rt.workOf?.(info) !== claim.workId) return false
    if (typeof info.coordClaimToken === 'string' && info.coordClaimToken !== ''
      && typeof claim.claimToken === 'string' && claim.claimToken !== ''
      && info.coordClaimToken !== claim.claimToken) return false
    if (typeof info.coordDeliveryKey === 'string' && info.coordDeliveryKey !== ''
      && typeof claim.deliveryKey === 'string' && claim.deliveryKey !== ''
      && info.coordDeliveryKey !== claim.deliveryKey) return false
    return true
  }

  const recordTurnDeliveryEvidence = (sessionId, turn, source) => {
    if (!Number.isInteger(turn)) return
    let observed = turnObservedUserMessages.get(sessionId)
    if (observed === undefined) turnObservedUserMessages.set(sessionId, observed = new Set())
    observed.add(turn)
    if (observed.size > 80) observed.delete(observed.values().next().value)
    const keys = deliveryEvidenceKeys(source)
    // Auto-retries of a card continuation get a fresh send idempotencyKey while
    // carrying the original claim key in `coordDeliveryKey`. Only credit that copied
    // claim key as turn evidence when workId + claimToken + deliveryKey all match the
    // live claim on this session, so a superseded retry never gains cancel authority
    // over a replacement claim.
    const active = activeClaims.get(sessionId)
    if (matchesActiveRetryDelivery(source, active) && !keys.includes(source.coordDeliveryKey)) {
      keys.push(source.coordDeliveryKey)
    }
    if (keys.length === 0) return
    let byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) turnDeliveryEvidence.set(sessionId, byTurn = new Map())
    let evidence = byTurn.get(turn)
    if (evidence === undefined) byTurn.set(turn, evidence = new Set())
    for (const key of keys) evidence.add(key)
    if (byTurn.size > 80) byTurn.delete(byTurn.keys().next().value)
  }

  const isDeliveryQueuedInLiveInbox = (sessionId, active) => {
    const deliveryKey = typeof active === 'string' ? active : active?.deliveryKey
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const inbox = serviceOf(ctx, 'agents')?.get?.(sessionId)?.inbox
    if (!inbox) return false
    const claim = typeof active === 'object' ? active : activeClaims.get(sessionId)
    for (const bucket of [inbox.nextStep, inbox.nextTurn]) {
      for (const msg of Array.isArray(bucket) ? bucket : []) {
        if (matchesIdempotency(msg?.source, deliveryKey) || matchesActiveRetryDelivery(msg?.source, claim)) return true
      }
    }
    return false
  }

  const turnClaimsDeliveryKey = (sessionId, turn, deliveryKey) => (
    Number.isInteger(turn) && turnDeliveryEvidence.get(sessionId)?.get(turn)?.has(deliveryKey) === true
  )

  const hasOpenTurnDeliveryEvidence = (sessionId, deliveryKey) => {
    if (typeof deliveryKey !== 'string' || deliveryKey === '') return false
    const byTurn = turnDeliveryEvidence.get(sessionId)
    if (byTurn === undefined) return false
    for (const evidence of byTurn.values()) {
      if (evidence.has(deliveryKey)) return true
    }
    return false
  }

  const clearTurnDeliveryEvidence = (sessionId, turn) => {
    if (!Number.isInteger(turn)) return
    const byTurn = turnDeliveryEvidence.get(sessionId)
    byTurn?.delete(turn)
    if (byTurn?.size === 0) turnDeliveryEvidence.delete(sessionId)
    const observed = turnObservedUserMessages.get(sessionId)
    observed?.delete(turn)
    if (observed?.size === 0) turnObservedUserMessages.delete(sessionId)
  }

  const exactTurnDeliveryEvidence = (sessionId, event, deliveryKey, turnEvidence) => (
    sourceClaimsDeliveryKey(event?.info, deliveryKey)
    || sourceClaimsDeliveryKey(event?.source, deliveryKey)
    || turnClaimsDeliveryKey(sessionId, event?.turn, deliveryKey)
    || turnEvidence?.has(deliveryKey) === true
    || event?.verifiedDeliveryKey === deliveryKey
  )

  const deliveryAckThroughSeq = active => (active?.consumesInbox === false || Number.isInteger(active?.exactSeq))
    ? undefined
    : active?.throughSeq

  const ackExactDeliveryIfNeeded = (coordDb, active, turn) => {
    if (!Number.isInteger(active?.exactSeq)) return
    try {
      coordDb.ackInboxSeq(active.workId, active.exactSeq, Number.isInteger(turn) ? { turn } : undefined)
    } catch {}
  }

  const preStepContinuationKey = (sessionId, source) => [
    sessionId,
    source?.coordWorkId ?? '',
    source?.idempotencyKey ?? '',
    source?.coordContinuationToken ?? '',
    source?.coordClaimToken ?? '',
  ].join('\0')

  const clearPreStepAcceptedContinuations = (sessionId) => {
    const prefix = `${sessionId}\0`
    for (const key of [...preStepAcceptedContinuations]) {
      if (key.startsWith(prefix)) preStepAcceptedContinuations.delete(key)
    }
  }

  const activeClaimOwnsWork = (coordDb, active, work = coordDb?.getWork?.(active?.workId)) => (
    work?.status === 'running'
    && typeof work.claimToken === 'string' && work.claimToken !== ''
    && work.claimToken === active?.claimToken
    && typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    && work.activeDeliveryKey === active?.deliveryKey
  )

  const emitWorkSettled = (payload) => {
    const work = payload?.work
    if (typeof work?.workId === 'string') clearAdoptionRecovery(work.workId)
    if (work && typeof work === 'object') {
      if (emittedWorkRefs.has(work)) return
      emittedWorkRefs.add(work)
    }
    for (const listener of workSettledListeners) {
      try { listener(payload) } catch (error) { rt.warn?.('ds-bot: work settled listener failed: %s', error) }
    }
  }

  const onWorkSettled = (listener) => {
    workSettledListeners.add(listener)
    return () => workSettledListeners.delete(listener)
  }

  const beginWorkDispatch = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    dispatchingWorkCounts.set(workId, (dispatchingWorkCounts.get(workId) ?? 0) + 1)
  }

  const endWorkDispatch = (workId) => {
    if (typeof workId !== 'string' || workId === '') return
    const next = (dispatchingWorkCounts.get(workId) ?? 0) - 1
    if (next <= 0) dispatchingWorkCounts.delete(workId)
    else dispatchingWorkCounts.set(workId, next)
  }

  const isWorkDispatching = workId => (dispatchingWorkCounts.get(workId) ?? 0) > 0

  const isCurrentCoordHandle = (db) => {
    if (!db) return false
    if (typeof rt.existingCoordDb === 'function') {
      try {
        return rt.existingCoordDb() === db
      } catch (error) {
        if (isWriteLeaseLossError(error)) return false
        throw error
      }
    }
    try {
      return rt.coordDb === undefined || rt.coordDb === db
    } catch (error) {
      if (isWriteLeaseLossError(error)) return false
      throw error
    }
  }

  const isStopped = (db) => {
    if (db) deps.hookCoordDbTimerCleanup(db)
    if (state.disposed || !db || db.readonly || db.isClosed?.() || rt.readOnly?.() !== undefined) return true
    if (typeof db.assertWritable === 'function') {
      try {
        db.assertWritable()
      } catch (error) {
        if (isWriteLeaseLossError(error)) return true
        throw error
      }
    }
    return false
  }

  const hasDispatchLease = (db, dispatchLease) => {
    if (isStopped(db)) return false
    if (dispatchLease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
      try {
        rt.assertTeamWriteLease(dispatchLease)
      } catch (error) {
        if (isWriteLeaseLossError(error)) return false
        throw error
      }
    }
    return isCurrentCoordHandle(db)
  }

  const claimAuthFor = (active) => active?.requeuedClaimSnapshot !== undefined
    ? { requeuedClaim: active.requeuedClaimSnapshot }
    : (typeof active?.claimToken === 'string' && active.claimToken !== ''
        ? { claimToken: active.claimToken }
        : undefined)

  const isSessionTurnLive = (sessionId) => {
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    if (liveAgent?.status === 'running') return true
    if (rt.live?.get?.(sessionId)?.turn !== undefined) return true
    return false
  }

  const pruneStaleActiveClaim = (sessionId, { turnEnded = false } = {}) => {
    const claim = activeClaims.get(sessionId)
    if (claim === undefined) return undefined
    const coordDb = rt.coordDb
    if (coordDb && !coordDb.isClosed?.()) {
      const w = coordDb.getWork(claim.workId)
      const terminal = !w || w.status === 'done' || w.status === 'failed' || w.status === 'stopped'
      const released = w !== undefined && (
        w.status !== 'running'
        || (claim.claimToken !== undefined && w.claimToken !== claim.claimToken)
      )
      // `pauseWork` / stagnation updates SQLite without cancelling an in-flight DSH turn;
      // never evict a non-terminal claim while the session's live turn is still running (#2694).
      // During `turn/end`, the turn has just completed even if the DSH agent has not yet
      // flipped `status` from `'running'` to `'idle'`, so `turnEnded: true` prunes released claims.
      const stale = terminal || (released && (turnEnded || !isSessionTurnLive(sessionId)))
      if (stale) {
        if (stoppingWorkIds.has(claim.workId)) return claim
        activeClaims.delete(sessionId)
        if (activeWorkClaims.get(claim.workId) === sessionId) activeWorkClaims.delete(claim.workId)
        return undefined
      }
    }
    return claim
  }

  const isSessionSamePartStalled = (s) => {
    if (typeof s !== 'string' || s === '') return false
    if (typeof rt.isSamePartStalledSwitch === 'function') {
      return rt.isSamePartStalledSwitch(s) === true
    }
    const sw = rt.state?.switching?.[s]
    if (!sw || sw.archiveOnly === true || sw.orphanOnly === true || sw.stalled !== true) return false
    if (sw.roomId !== undefined && sw.botId !== undefined) {
      return rt.roomOf?.(sw.roomId)?.sessions?.[sw.botId] === s
    }
    if (sw.botId !== undefined) {
      return rt.chatOf?.(sw.botId) === s || rt.taskOwners?.has?.(s) === true
    }
    return true
  }

  const isSessionDispatchBlockedBySwitch = (s) => (
    isSessionSamePartStalled(s) || rt.isSwitchingPart?.(s) === true
  )

  const collectBusySessions = () => {
    const busy = new Set()
    for (const sid of [...activeClaims.keys()]) {
      if (pruneStaleActiveClaim(sid) !== undefined) busy.add(sid)
    }
    for (const sid of Object.keys(rt.state?.switching ?? {})) {
      if (isSessionDispatchBlockedBySwitch(sid)) busy.add(sid)
    }
    return busy
  }

  function restoreHeldPartClaim(sessionId, source) {
    if (source?.kind !== SOURCE_KIND || !source.coordWorkId || !source.idempotencyKey
      || activeWorkClaims.has(source.coordWorkId)) return
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb)) return
    const work = coordDb.getWork(source.coordWorkId)
    if (work?.status !== 'running' || work.activeDeliveryKey !== source.idempotencyKey
      || work.claimToken !== source.coordClaimToken || work.activeDeliveryKey !== source.coordDeliveryKey
      || pruneStaleActiveClaim(sessionId) !== undefined) return
    activeClaims.set(sessionId, deps.claimFromWork(work))
    activeWorkClaims.set(work.workId, sessionId)
  }

  function movePartDeliveryClaim(message, target, heldSessionId) {
    const source = message.source
    const direct = source?.kind === REPLY_KIND && source.coordDirectContinuation === true
    if ((!direct && source?.kind !== SOURCE_KIND) || !source.coordWorkId || !source.idempotencyKey) return
    if (heldSessionId !== undefined) restoreHeldPartClaim(heldSessionId, source)
    const from = activeWorkClaims.get(source.coordWorkId)
    if (from === undefined || from === target) return
    const claim = activeClaims.get(from)
    if (claim?.workId !== source.coordWorkId || claim.deliveryKey !== source.idempotencyKey) return
    if (!matchesActiveRetryDelivery(source, claim) || (direct && claim.continuationToken !== source.coordContinuationToken)) return
    if (pruneStaleActiveClaim(target) !== undefined) {
      throw new Error(`Cannot hand on delivery to part ${target} while it is handling another delivery`)
    }
    const move = (oldId, newId) => {
      activeClaims.delete(oldId)
      activeClaims.set(newId, claim)
      activeWorkClaims.set(claim.workId, newId)
    }
    const previousTransfer = claim.transferredMessageId
    if (direct) claim.transferredMessageId = message.id
    move(from, target)
    return () => {
      if (activeClaims.get(target) !== claim) return
      if (direct) claim.transferredMessageId = previousTransfer
      move(target, from)
    }
  }

  const releaseUncommittedClaim = (coordDb, active, { sessionId, dispatchLease } = {}) => {
    if (!active) return
    const record = active.claimRecord ?? active
    const leaseHeld = hasDispatchLease(coordDb, dispatchLease)
    const dropMatchingInMemoryClaim = () => {
      if (typeof sessionId === 'string' && sessionId !== '') {
        if (releaseClaimRecord(sessionId, record)) return
      }
      for (const [sid, claim] of activeClaims.entries()) {
        if (claim === record || (claim.workId === active.workId && claim.claimToken === active.claimToken)) {
          releaseClaimRecord(sid, claim)
        }
      }
    }

    if (active.alreadyClaimed === true) {
      if (!leaseHeld) {
        if (typeof sessionId === 'string' && sessionId !== '') {
          releaseClaimRecord(sessionId, record)
        } else {
          dropMatchingInMemoryClaim()
        }
      } else if (active.reusedInMemory !== true) {
        const sid = typeof sessionId === 'string' && sessionId !== '' ? sessionId : activeWorkClaims.get(active.workId)
        if (typeof sid === 'string' && sid !== '' && !hasOpenTurnDeliveryEvidence(sid, active.deliveryKey)) {
          releaseClaimRecord(sid, record)
        }
      }
      return
    }

    if (leaseHeld) {
      try {
        const work = coordDb.getWork(active.workId)
        if (work?.status === 'running' && work.claimToken === active.claimToken && work.activeDeliveryKey === active.deliveryKey) {
          coordDb.yieldWork({
            workId: active.workId,
            claimToken: active.claimToken,
            expectedRevision: active.claimedRevision,
            expectedInboxSeq: active.claimedInboxSeq,
          })
        }
        const after = coordDb.getWork(active.workId)
        if (after && after.claimToken !== active.claimToken && typeof coordDb.updateWorkMeta === 'function') {
          const binding = after.meta?.activeDirectContinuation
          const matchesBinding = binding && typeof binding === 'object'
            && binding.claimToken === active.claimToken
            && binding.idempotencyKey === active.deliveryKey
            && binding.continuationToken === active.continuationToken
          if (matchesBinding) {
            coordDb.updateWorkMeta(active.workId, (meta) => {
              const nextMeta = { ...meta }
              const curBinding = nextMeta.activeDirectContinuation
              if (curBinding && typeof curBinding === 'object'
                && curBinding.claimToken === active.claimToken
                && curBinding.idempotencyKey === active.deliveryKey
                && curBinding.continuationToken === active.continuationToken) {
                delete nextMeta.activeDirectContinuation
                const curDelivery = nextMeta.activeDelivery
                if (after.activeDeliveryKey !== active.deliveryKey
                  && curDelivery && typeof curDelivery === 'object'
                  && curDelivery.idempotencyKey === active.deliveryKey
                  && curDelivery.consumesInbox === false) {
                  delete nextMeta.activeDelivery
                }
              }
              return nextMeta
            })
          }
        }
      } catch (error) {
        if (!state.disposed && !isWriteLeaseLossError(error)) {
          rt.warn?.('ds-bot: releasing uncommitted direct continuation claim for work %s failed: %s', active.workId, error?.message ?? error)
        }
      }
    }
    dropMatchingInMemoryClaim()
  }

  const releaseAllWorkClaims = (workId, sessionIds) => {
    const claimSid = activeWorkClaims.get(workId)
    if (claimSid !== undefined) {
      const claim = activeClaims.get(claimSid)
      if (claim !== undefined && claim.workId === workId) releaseClaimRecord(claimSid, claim)
    }
    for (const s of sessionIds) {
      const sidClaim = activeClaims.get(s)
      if (sidClaim !== undefined && sidClaim.workId === workId) releaseClaimRecord(s, sidClaim)
    }
  }

  function rotateCoordRetryDelivery({ sessionId, workId, claimToken, expectedDeliveryKey, nextDeliveryKey }) {
    if (typeof workId !== 'string' || workId === '' || typeof nextDeliveryKey !== 'string' || nextDeliveryKey === '') {
      return false
    }
    const coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    if (isStopped(coordDb) || typeof coordDb.rotateDeliveryKey !== 'function') return false
    const active = typeof sessionId === 'string' && sessionId !== '' ? activeClaims.get(sessionId) : undefined
    if (active !== undefined) {
      if (active.workId !== workId) return false
      if (typeof claimToken === 'string' && claimToken !== '' && active.claimToken !== claimToken) return false
      if (typeof expectedDeliveryKey === 'string' && expectedDeliveryKey !== '' && active.deliveryKey !== expectedDeliveryKey) return false
    }
    const res = coordDb.rotateDeliveryKey({ workId, claimToken, expectedDeliveryKey, nextDeliveryKey })
    if (res?.rotated !== true) return false
    if (active !== undefined && active.workId === workId) {
      active.deliveryKey = nextDeliveryKey
    }
    return true
  }

  return {
    wasFallbackYielded,
    releaseClaimRecord,
    clearAdoptionRecovery,
    rememberHeldAdoption,
    heldPartTargetsForWork,
    hasPendingHeldPartForTargets,
    checkHeldPartDeliveryForWork,
    noteHeldPartDeliveryRecovery,
    verifyHeldPartDeliveryRecovery,
    adoptionRecoveryProtects,
    heldAdoptionRetryDelayMs,
    scheduleHeldAdoptionRetry,
    retryHeldAdoptions,
    matchesActiveRetryDelivery,
    infoMatchesClaim,
    recordTurnDeliveryEvidence,
    isDeliveryQueuedInLiveInbox,
    turnClaimsDeliveryKey,
    hasOpenTurnDeliveryEvidence,
    clearTurnDeliveryEvidence,
    exactTurnDeliveryEvidence,
    deliveryAckThroughSeq,
    ackExactDeliveryIfNeeded,
    preStepContinuationKey,
    clearPreStepAcceptedContinuations,
    activeClaimOwnsWork,
    emitWorkSettled,
    onWorkSettled,
    beginWorkDispatch,
    endWorkDispatch,
    isWorkDispatching,
    isCurrentCoordHandle,
    isStopped,
    hasDispatchLease,
    claimAuthFor,
    isSessionTurnLive,
    pruneStaleActiveClaim,
    isSessionSamePartStalled,
    isSessionDispatchBlockedBySwitch,
    collectBusySessions,
    restoreHeldPartClaim,
    movePartDeliveryClaim,
    releaseUncommittedClaim,
    releaseAllWorkClaims,
    rotateCoordRetryDelivery,
  }
}
