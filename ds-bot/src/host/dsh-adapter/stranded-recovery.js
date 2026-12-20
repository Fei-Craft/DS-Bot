import { dirname, join } from 'node:path'
import { HISTORY_TIMEOUT_MS, MESSAGE_INLINE_MAX, TEXT_KEPT } from '../constants.js'
import { dispatchStageTimeout } from '../dispatch-stage.js'
import { headOf } from '../text.js'
import { serviceOf } from '../services.js'
import { isMissingSessionError } from '../threads.js'
import { terminalWorkResultText } from '../work-result.js'
import { isNotFoundSessionError, isWriteLeaseLossError, inspectDeliveryStatusFromEvents, createPersistedSessionFileProbe } from './helpers.js'

export function createStrandedRecovery({ rt, state, deps = {} }) {
  const { ctx } = rt
  const {
    activeClaims,
    activeWorkClaims,
    inFlightColdObservations = new Map(),
    pendingAttachWorks,
    pendingStrandedVerifications,
    pendingTurnVerifications,
    stoppingWorkIds,
  } = state

  const persistedSessionProbeRoots = () => {
    const roots = new Set()
    const persistenceRoot = ctx.get?.('sessionPersistence')?.root
    if (typeof persistenceRoot === 'string' && persistenceRoot !== '') roots.add(persistenceRoot)
    if (typeof rt.dshHome === 'string' && rt.dshHome !== '') roots.add(join(rt.dshHome, 'sessions'))
    if (typeof rt.home === 'string' && rt.home !== '') {
      roots.add(join(rt.home, 'sessions'))
      roots.add(join(dirname(rt.home), 'sessions'))
    }
    return roots
  }

  const hasPersistedSessionFileOnDisk = createPersistedSessionFileProbe(persistedSessionProbeRoots)

  const handleNotFoundSessionError = async (sessionId, error) => {
    if (await hasPersistedSessionFileOnDisk(sessionId)) {
      throw Object.assign(
        new Error(`Persisted session log for ${sessionId} exists on disk but could not be read/indexed`),
        { code: 'session/log_unreadable', cause: error },
      )
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  }

  const verifyNotFoundAgainstDisk = async (sessionId, result, signal) => {
    if (result?.status !== 'not_found') return result
    if (ctx.get?.('agents')?.get?.(sessionId) !== undefined) return result
    if (!await hasPersistedSessionFileOnDisk(sessionId)) return result
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.observeSession !== 'function') return result
    let obs
    try {
      obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
      return result
    } catch (probeError) {
      if (isNotFoundSessionError(probeError)) return handleNotFoundSessionError(sessionId, probeError)
      throw probeError
    } finally {
      obs?.[Symbol.dispose]?.()
    }
  }

  async function queryDeliveryStatus(sessionId, query, { liveStatus, signal } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
    }
    if (typeof ctx.sessionController?.deliveryStatus === 'function') {
      try {
        const res = await ctx.sessionController.deliveryStatus({
          sessionId,
          ...query,
        }, signal)
        return await verifyNotFoundAgainstDisk(sessionId, res, signal)
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
    }
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.queryDeliveryStatus === 'function') {
      try {
        const res = await sessionQuery.queryDeliveryStatus(sessionId, query, { signal })
        return await verifyNotFoundAgainstDisk(sessionId, res, signal)
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
    }
    const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
    if (liveAgent && typeof liveAgent.getDeliveryStatus === 'function') {
      return liveAgent.getDeliveryStatus(query)
    }
    const effectiveLiveStatus = liveStatus ?? (liveAgent ? liveAgent.status : 'idle')
    if (liveAgent && typeof liveAgent.session?.snapshotEvents === 'function') {
      return inspectDeliveryStatusFromEvents(liveAgent.session.snapshotEvents(), query, {
        inheritedEventCount: liveAgent.session.inheritedEventCount ?? 0,
        liveStatus: effectiveLiveStatus,
        liveInbox: liveAgent.inbox,
      })
    }
    if (typeof sessionQuery?.observeSession === 'function') {
      let obs
      try {
        obs = await sessionQuery.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? obs.events : (Array.isArray(obs?.records) ? obs.records.map(r => r.event) : [])
        return inspectDeliveryStatusFromEvents(events, query, {
          inheritedEventCount: obs?.inheritedEventCount ?? 0,
          liveStatus: effectiveLiveStatus,
        })
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      } finally {
        obs?.[Symbol.dispose]?.()
      }
    }
    if (typeof ctx.sessionController?.page === 'function') {
      const pages = []
      let beforeSeq
      let truncated = false
      const effectiveSignal = signal ?? new AbortController().signal
      try {
        for (let i = 0; i < 20; i += 1) {
          const page = await ctx.sessionController.page({
            address: { kind: 'session', sessionId },
            ...(beforeSeq !== undefined ? { beforeSeq } : {}),
            maxMessages: 200,
          }, effectiveSignal)
          const events = (page.records ?? []).map(r => r.event).filter(Boolean)
          if (events.length > 0) pages.push(events)
          if (!page.hasMore || events.length === 0) break
          if (i === 19 || events[0].seq === undefined || events[0].seq === beforeSeq) {
            truncated = true
            break
          }
          beforeSeq = events[0].seq
        }
      } catch (error) {
        if (isNotFoundSessionError(error)) return handleNotFoundSessionError(sessionId, error)
        throw error
      }
      const inspected = inspectDeliveryStatusFromEvents(pages.reverse().flat(), query, {
        liveStatus: effectiveLiveStatus,
        ...(liveAgent?.inbox !== undefined ? { liveInbox: liveAgent.inbox } : {}),
      })
      return truncated ? { ...inspected, truncated: true } : inspected
    }
    return { status: 'not_found', consumed: false, toolCalls: 0, interruptedTools: [] }
  }

  const queryDeliveryStatusCancellable = (sessionId, query, timeoutMs) => {
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return queryDeliveryStatus(sessionId, query)
    const controller = new AbortController()
    let timer
    return Promise.race([
      queryDeliveryStatus(sessionId, query, { signal: controller.signal }),
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          const error = dispatchStageTimeout('delivery status check', sessionId, timeoutMs)
          controller.abort(error)
          reject(error)
        }, timeoutMs)
      }),
    ]).finally(() => clearTimeout(timer))
  }

  const ownSessionCard = (map, sessionId) => (
    map && typeof map === 'object' && Object.prototype.hasOwnProperty.call(map, sessionId)
      ? map[sessionId]
      : undefined
  )

  const hasUnownedOrOwnSessionCard = (coordDb, work, sessionIds) => {
    const questions = rt.state?.questions
    const views = rt.state?.views
    if (!questions && !views) return false
    let openQuestionWaits
    for (const sid of sessionIds) {
      if (typeof sid !== 'string' || sid === '') continue
      const q = ownSessionCard(questions, sid)
      const v = ownSessionCard(views, sid)
      if (q === undefined && v === undefined) continue
      const targets = [
        ...(q !== undefined ? [typeof q?.id === 'string' && q.id !== '' ? `question:${q.id}` : 'question'] : []),
        ...(v !== undefined ? [typeof v?.id === 'string' && v.id !== '' ? `view:${v.id}` : 'view'] : []),
      ]
      if (openQuestionWaits === undefined) {
        openQuestionWaits = typeof coordDb?.listWaits === 'function'
          ? coordDb.listWaits({ status: 'open', kind: 'user_question', limit: 200 })
          : []
      }
      for (const targetId of targets) {
        const ownerWait = openQuestionWaits.find(w => w.targetId === targetId)
        if (ownerWait === undefined || ownerWait.workId === work?.workId) return true
      }
    }
    return false
  }

  const hasPendingOtherContinuation = (work, activeDeliveryKey = work?.activeDeliveryKey) => {
    const pending = deps.pendingContinuationsOf(work)
    if (pending.length === 0) return false
    const activeKey = typeof activeDeliveryKey === 'string' && activeDeliveryKey !== ''
      ? activeDeliveryKey
      : undefined
    return pending.some(item => item?.source?.coordDiscardContinuation !== true && (activeKey === undefined || item.idempotencyKey !== activeKey))
  }

  const isGroupRelayStrandedWork = work => (
    work?.kind === 'room_work' && (work.originKind === 'group' || work.originKind === 'group_report')
  )

  const isExcludedStrandedWork = work => (
    (work?.apiRunId !== undefined && work.apiRunId !== null) || (work?.originKind ?? '') === 'request_dedup'
  )

  const buildTerminalResultMeta = (coordDb, targetWork, outcome, bodyText, failure, long) => {
    const senderName = rt.botOf?.(targetWork.botId)?.name ?? 'The other Bot'
    const displayBody = long?.text ?? bodyText
    const parentWork = targetWork.parentWorkId ? coordDb.getWork(targetWork.parentWorkId) : undefined
    const grandAsker = parentWork && parentWork.kind !== 'foreground'
      ? rt.botOf?.(coordDb.listCalls({ childWorkId: parentWork.workId, status: 'open', limit: 1 })[0]?.callerBotId)?.name
      : undefined
    const renderedText = terminalWorkResultText({
      outcome,
      workRef: targetWork.workRef,
      senderName,
      grandAsker,
      body: displayBody,
      failure,
      includeBody: outcome === 'done',
    })
    return {
      role: 'reply',
      replyTo: targetWork.workId,
      ...(targetWork.workRef ? { workRef: targetWork.workRef } : {}),
      senderName,
      renderedText,
      ...(long?.files?.length ? { files: long.files } : {}),
      ...(long?.length !== undefined ? { length: long.length, ...(Number.isFinite(long?.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
      source: {
        replyTo: targetWork.workId,
        ...(targetWork.workRef ? { workRef: targetWork.workRef } : {}),
        senderName,
        ...(long?.length !== undefined ? { length: long.length, ...(Number.isFinite(long?.displayLength) ? { displayLength: long.displayLength } : {}) } : {}),
      },
    }
  }

  const isSessionPartTransitioning = (s) => {
    if (rt.isSwitchingPart?.(s) === true
      || rt.isCheckingContext?.(s) === true
      || rt.isHandingOff?.(s) === true) return true
    const sw = rt.state?.switching?.[s]
    // Stalled (retry-exhausted), archiveOnly, or orphanOnly markers are no longer actively transitioning
    // and must not permanently suppress coordination recovery or work claims.
    return Boolean(sw && sw.archiveOnly !== true && sw.orphanOnly !== true && sw.stalled !== true)
  }

  const collectExternalWaitSessions = (coordDb) => {
    const busy = deps.collectBusySessions()
    try {
      const candidateWorks = coordDb.listWorks({ statuses: ['waiting', 'idle'], limit: null })
      for (const work of candidateWorks) {
        const sid = work.sessionId
        if (!sid || busy.has(sid)) continue
        if ((rt.runningJobs?.(sid)?.length ?? 0) > 0
          || rt.hasSubagents?.(sid) === true
          || rt.waitsForApproval?.(sid) === true
          || rt.hasPendingApproval?.(sid) === true
          || isSessionPartTransitioning(sid)
          || hasUnownedOrOwnSessionCard(coordDb, work, [sid])
          || deps.pendingContinuationsOf(work).some(item => item?.source?.coordDiscardContinuation !== true)
          || deps.isSessionTurnLive(sid)
          || deps.liveInboxHasPendingMessages(sid)) {
          busy.add(sid)
        }
      }
    } catch { /* best-effort */ }
    return busy
  }

  const anyCandidateSessionActive = (sessionIds) => {
    for (const s of sessionIds) {
      if (typeof s !== 'string' || s === '') continue
      if (deps.isSessionTurnLive(s)
        || deps.liveInboxHasPendingMessages(s)
        || (rt.runningJobs?.(s)?.length ?? 0) > 0
        || rt.hasSubagents?.(s) === true
        || rt.waitsForApproval?.(s) === true
        || rt.hasPendingApproval?.(s) === true
        || isSessionPartTransitioning(s)) {
        return true
      }
    }
    return false
  }

  const candidateSessionsForWork = (work, claimSid) => {
    const resolvedSid = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
    return new Set([work?.sessionId, resolvedSid, claimSid].filter(s => typeof s === 'string' && s !== ''))
  }

  const hasDeliveryStatusBackend = (sessionId) => {
    if (typeof ctx.sessionController?.deliveryStatus === 'function') return true
    const sessionQuery = ctx.get?.('sessionQuery')
    if (typeof sessionQuery?.queryDeliveryStatus === 'function') return true
    if (typeof sessionId === 'string' && sessionId !== '') {
      const liveAgent = ctx.get?.('agents')?.get?.(sessionId)
      if (liveAgent && (typeof liveAgent.getDeliveryStatus === 'function'
        || typeof liveAgent.session?.snapshotEvents === 'function')) {
        return true
      }
    }
    if (typeof sessionQuery?.observeSession === 'function') return true
    if (typeof ctx.sessionController?.page === 'function') return true
    return false
  }

  function buildCompletedStrandedReconcile({ latestDb, workId, current, effectiveStatus, preAttachedLong, preAttachText }) {
    const openReqWaits = latestDb.listWaits({ workId, status: 'open' }).some(w => w.required)
    const revisionChanged = current.claimedRevision != null && current.revision !== current.claimedRevision
    const deliveryKey = effectiveStatus.idempotencyKey ?? current.activeDeliveryKey
    const unreadInbox = latestDb.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: 500 })
    const hasKeyedRows = typeof deliveryKey === 'string' && deliveryKey !== ''
      && unreadInbox.some(row => row.dshIdempotencyKey === deliveryKey)
    const activeDelivery = current.meta?.activeDelivery && typeof current.meta.activeDelivery === 'object'
      ? current.meta.activeDelivery
      : undefined
    const resolvedExactSeq = activeDelivery?.idempotencyKey === deliveryKey
      && Number.isInteger(activeDelivery.exactSeq)
      && activeDelivery.exactSeq > 0
      ? activeDelivery.exactSeq
      : null
    const consumesBatch = hasKeyedRows
      || resolvedExactSeq !== null
      || (activeDelivery?.idempotencyKey === deliveryKey
        ? activeDelivery.consumesInbox === true
        : (typeof deliveryKey === 'string' && deliveryKey.startsWith('coord:') && !deliveryKey.startsWith('coord-direct:')))
    const batchBound = Math.max(current.lastConsumedSeq ?? 0, current.lastDeliveredSeq ?? 0)
    const hasUnreadOutsideBatch = unreadInbox.some(row => (
      hasKeyedRows
        ? row.dshIdempotencyKey !== deliveryKey
        : (resolvedExactSeq !== null
            ? row.seq !== resolvedExactSeq
            : (!consumesBatch || row.seq > batchBound))
    ))
    const willSettleDone = effectiveStatus.yielded !== true && !openReqWaits && !revisionChanged && !hasUnreadOutsideBatch
    if (!willSettleDone) return { reconcileDelivery: effectiveStatus }
    const senderName = rt.botOf?.(current.botId)?.name ?? 'The other Bot'
    const rawAssistantText = typeof effectiveStatus.assistantText === 'string' ? effectiveStatus.assistantText : ''
    const fullText = rt.answerText?.(workId, rawAssistantText, senderName, { consume: false }) ?? rawAssistantText
    const parentWork = current.parentWorkId ? latestDb.getWork(current.parentWorkId) : undefined
    const needsResultFile = parentWork !== undefined && parentWork.kind !== 'foreground'
    const reconcileOrigLength = fullText.length > TEXT_KEPT ? fullText.length : undefined
    const longForResult = preAttachedLong !== undefined && fullText === preAttachText ? preAttachedLong : undefined
    const summaryText = fullText !== '' ? headOf(fullText, TEXT_KEPT) : undefined
    const reconcileDelivery = summaryText !== undefined
      ? { ...effectiveStatus, assistantText: summaryText }
      : effectiveStatus
    const reconcileResolveResultRef = needsResultFile && typeof rt.keepResultFile === 'function'
      ? () => rt.keepResultFile(workId, fullText)
      : undefined
    const reconcileResultMeta = {
      ...buildTerminalResultMeta(latestDb, current, 'done', fullText, undefined, longForResult),
      ...(reconcileOrigLength !== undefined ? { resultLength: reconcileOrigLength } : {}),
    }
    return { reconcileDelivery, reconcileResultMeta, reconcileResolveResultRef, reconcileOrigLength }
  }

  const recoverStrandedRunningWork = (workId, { reason = 'stranded_running_requeue' } = {}) => {
    if (state.disposed || rt.readOnly?.() !== undefined || typeof workId !== 'string' || workId === '') {
      return { requeued: false, reason: 'stopped' }
    }
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (deps.isStopped(coordDb) || typeof coordDb.requeueStrandedRunningWork !== 'function') {
      return { requeued: false, reason: 'stopped' }
    }
    if (deps.isWorkDispatching(workId) || deps.adoptionRecoveryProtects(workId, coordDb) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
      return { requeued: false, reason: 'in_flight' }
    }
    const work = coordDb.getWork(workId)
    if (!work || work.status !== 'running') return { requeued: false, reason: 'not_running' }
    if (isGroupRelayStrandedWork(work)) return { requeued: false, reason: 'relay_managed', work }
    if (isExcludedStrandedWork(work)) return { requeued: false, reason: 'excluded_work', work }
    const claimSid = activeWorkClaims.get(workId)
    const candidateSids = candidateSessionsForWork(work, claimSid)
    if (anyCandidateSessionActive(candidateSids) || hasUnownedOrOwnSessionCard(coordDb, work, candidateSids)) {
      return { requeued: false, reason: 'session_active' }
    }
    const activeClaim = claimSid !== undefined ? activeClaims.get(claimSid) : undefined
    const hasLiveClaimRecord = activeClaim !== undefined && activeClaim.workId === workId
    const hasLiveAgentEvidence = [...candidateSids].some(sid => ctx.get?.('agents')?.get?.(sid) !== undefined)
    const hasActiveKey = typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== ''
    if (hasActiveKey && (!hasLiveAgentEvidence || deps.hasPendingHeldPartForTargets(deps.heldPartTargetsForWork(work, claimSid)))) {
      return { requeued: false, reason: 'delivery_unverified' }
    }
    // If an in-memory claim still points at this work (e.g. a mock agent before its turn
    // flipped status) — OR the work carries a durable delivery key that can be verified via
    // D2 / event-log fallback — only requeue synchronously when strictly newer unread waking
    // input arrived after the claimed inbox watermark (such as an `answer_work` reply after
    // `ask_back`). Otherwise let the async D2 verifier distinguish an unstarted delivery from
    // an already-completed/failed turn so finished work is settled instead of replayed (#3783).
    const canVerifyDelivery = hasActiveKey && [...candidateSids].some(sid => hasDeliveryStatusBackend(sid))
    let res
    try {
      res = coordDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: hasLiveClaimRecord || canVerifyDelivery })
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (res?.requeued === true) {
      deps.releaseAllWorkClaims(workId, candidateSids)
    }
    return res
  }

  const recoverStrandedRunningWorkAsync = async (workId, { reason = 'stranded_running_requeue', kick = false } = {}) => {
    const syncRes = recoverStrandedRunningWork(workId, { reason })
    if (syncRes?.requeued === true || (syncRes?.reason !== 'no_unread_waking' && syncRes?.reason !== 'delivery_unverified')) return syncRes
    const existing = pendingStrandedVerifications.get(workId)
    if (existing !== undefined) {
      if (kick) existing.requestKick()
      return existing.promise
    }
    const dispatchLease = rt.teamWriteLease?.()
    let coordDb
    try {
      coordDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
    } catch (error) {
      if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
      throw error
    }
    if (!deps.hasDispatchLease(coordDb, dispatchLease)) return { requeued: false, reason: 'stopped' }
    const snapshot = coordDb.getWork(workId)
    if (!snapshot || snapshot.status !== 'running' || typeof snapshot.activeDeliveryKey !== 'string' || snapshot.activeDeliveryKey === '') {
      return syncRes
    }
    if (isGroupRelayStrandedWork(snapshot)) return { requeued: false, reason: 'relay_managed', work: snapshot }
    if (isExcludedStrandedWork(snapshot)) return { requeued: false, reason: 'excluded_work', work: snapshot }
    const resolveCurrentDestSid = (work) => {
      const resolved = work?.logicalAddress ? rt.resolveLogicalSession?.(work.logicalAddress) : undefined
      if (typeof resolved === 'string' && resolved !== '') return resolved
      const roomSid = work?.roomId !== undefined && work?.botId !== undefined
        ? rt.roomOf?.(work.roomId)?.sessions?.[work.botId]
        : undefined
      return typeof roomSid === 'string' && roomSid !== '' ? roomSid : undefined
    }
    const snapClaimSid = activeWorkClaims.get(workId)
    const snapResolvedSid = snapshot.logicalAddress ? rt.resolveLogicalSession?.(snapshot.logicalAddress) : undefined
    const snapRoomSid = snapshot.roomId !== undefined && snapshot.botId !== undefined
      ? rt.roomOf?.(snapshot.roomId)?.sessions?.[snapshot.botId]
      : undefined
    // Query the current live destination BEFORE older part/claim sessionIds so a mid-turn
    // rollover A -> B never mistakes A's pre-switch error/abort for terminal failure on B.
    const queryCandidates = [...new Set([snapResolvedSid, snapRoomSid, snapClaimSid, snapshot.sessionId]
      .filter(s => typeof s === 'string' && s !== ''))]
    const initialQuerySid = queryCandidates.find(sid => hasDeliveryStatusBackend(sid))
    const canQueryStatus = initialQuerySid !== undefined
    const snapHeldTargets = deps.heldPartTargetsForWork(snapshot, snapClaimSid)
    const canCheckHeldPart = typeof rt.hasHeldPartDelivery === 'function' && deps.hasPendingHeldPartForTargets(snapHeldTargets)
    if (!canQueryStatus && !canCheckHeldPart) return syncRes

    let shouldKick = kick
    const entry = {
      promise: undefined,
      requestKick: () => { shouldKick = true },
    }
    const checkPromise = (async () => {
      let querySid = initialQuerySid
      const revalidatePostAwait = () => {
        if (state.disposed || rt.readOnly?.() !== undefined) {
          return { ok: false, result: { requeued: false, reason: 'stopped' } }
        }
        let db
        try {
          db = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { ok: false, result: { requeued: false, reason: 'stopped' } }
          throw error
        }
        if (!deps.hasDispatchLease(db, dispatchLease) || typeof db.requeueStrandedRunningWork !== 'function') {
          return { ok: false, result: { requeued: false, reason: 'stopped' } }
        }
        if (deps.isWorkDispatching(workId) || deps.adoptionRecoveryProtects(workId, db) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
          return { ok: false, result: { requeued: false, reason: 'in_flight' } }
        }
        const current = db.getWork(workId)
        if (!current || current.status !== 'running'
          || current.claimToken !== snapshot.claimToken
          || current.activeDeliveryKey !== snapshot.activeDeliveryKey) {
          return { ok: false, result: { requeued: false, reason: 'claim_changed' } }
        }
        if (isGroupRelayStrandedWork(current)) return { ok: false, result: { requeued: false, reason: 'relay_managed', work: current } }
        if (isExcludedStrandedWork(current)) return { ok: false, result: { requeued: false, reason: 'excluded_work', work: current } }
        const currentClaimSid = activeWorkClaims.get(workId)
        if (currentClaimSid !== undefined && currentClaimSid !== snapClaimSid) {
          return { ok: false, result: { requeued: false, reason: 'claim_changed' } }
        }
        const currentSids = candidateSessionsForWork(current, currentClaimSid)
        if (typeof querySid === 'string' && querySid !== '') currentSids.add(querySid)
        if (anyCandidateSessionActive(currentSids) || hasUnownedOrOwnSessionCard(db, current, currentSids)) {
          return { ok: false, result: { requeued: false, reason: 'session_active' } }
        }
        return { ok: true, db, work: current, claimSid: currentClaimSid, candidateSids: currentSids }
      }

      if (!canQueryStatus) {
        const held = await deps.checkHeldPartDeliveryForWork(snapshot, snapClaimSid)
        const afterHeld = revalidatePostAwait()
        if (!afterHeld.ok) return afterHeld.result
        if (held.status === 'found' || held.status === 'unknown') {
          deps.noteHeldPartDeliveryRecovery(afterHeld.work, held.target)
          return { requeued: false, reason: 'held_in_earlier_part' }
        }
        const hasLiveAgentEvidence = [...afterHeld.candidateSids].some(sid => ctx.get?.('agents')?.get?.(sid) !== undefined)
        if (!hasLiveAgentEvidence) return { requeued: false, reason: 'delivery_unverified' }
        const activeClaim = afterHeld.claimSid !== undefined ? activeClaims.get(afterHeld.claimSid) : undefined
        const hasLiveClaimRecord = activeClaim !== undefined && activeClaim.workId === workId
        let rec
        try {
          rec = afterHeld.db.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: hasLiveClaimRecord })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          deps.releaseAllWorkClaims(workId, afterHeld.candidateSids)
          if (shouldKick) void deps.kickScheduler({ workId })
        }
        return rec
      }

      let status
      try {
        status = await queryDeliveryStatusCancellable(querySid, { idempotencyKey: snapshot.activeDeliveryKey }, deps.activationTimeoutMs())
      } catch {
        return { requeued: false, reason: 'delivery_status_error' }
      }
      let checked = revalidatePostAwait()
      if (!checked.ok) return checked.result
      let latestDb = checked.db
      let latest = checked.work
      let currentClaimSid = checked.claimSid
      let currentSids = checked.candidateSids

      const classifyStatus = (s) => {
        const dead = (s?.status === 'not_found' && s?.truncated !== true)
          || ((s?.status === 'aborted' || s?.status === 'failed') && s?.consumed === false)
        const ended = !dead && (s?.status === 'completed' || s?.status === 'aborted' || s?.status === 'failed')
        return { dead, ended }
      }
      const nonTerminalReason = (s) => (
        s?.truncated === true && s?.status === 'not_found'
          ? 'delivery_history_truncated'
          : `delivery_${s?.status ?? 'unknown'}`
      )
      let { dead: deadAndUnconsumed, ended: endedAfterConsuming } = classifyStatus(status)
      if (!deadAndUnconsumed && !endedAfterConsuming) {
        return { requeued: false, reason: nonTerminalReason(status) }
      }

      let checkedHeldPart = false
      const runHeldPartCheck = async () => {
        if (typeof rt.hasHeldPartDelivery !== 'function') return { held: false }
        checkedHeldPart = true
        const held = await deps.checkHeldPartDeliveryForWork(latest, currentClaimSid)
        checked = revalidatePostAwait()
        if (!checked.ok) return { abort: checked.result }
        latestDb = checked.db
        latest = checked.work
        currentClaimSid = checked.claimSid
        currentSids = checked.candidateSids
        if (held.status === 'found' || held.status === 'unknown') {
          deps.noteHeldPartDeliveryRecovery(latest, held.target)
          return { held: true, result: { requeued: false, reason: 'held_in_earlier_part' } }
        }
        return { held: false }
      }

      // Never trust an old part's terminal/dead state (or any result while a pending
      // held-part source targets this work) without first checking held-part handoffs/inboxes
      // and inspecting the current live destination.
      const heldTargets = deps.heldPartTargetsForWork(latest, currentClaimSid)
      const currentDestSid = resolveCurrentDestSid(latest)
      const queriedOldPart = typeof currentDestSid === 'string' && currentDestSid !== '' && currentDestSid !== querySid
      const shouldCheckHeldPart = typeof rt.hasHeldPartDelivery === 'function'
        && (deps.hasPendingHeldPartForTargets(heldTargets)
          || queriedOldPart
          || (deadAndUnconsumed && status?.status === 'not_found' && status?.truncated !== true))
      if (shouldCheckHeldPart) {
        const heldCheck = await runHeldPartCheck()
        if (heldCheck.abort !== undefined) return heldCheck.abort
        if (heldCheck.held) return heldCheck.result
      }

      const nextDestSid = resolveCurrentDestSid(latest)
      if (typeof nextDestSid === 'string' && nextDestSid !== '' && nextDestSid !== querySid) {
        if (!checkedHeldPart && typeof rt.hasHeldPartDelivery === 'function') {
          const heldCheck = await runHeldPartCheck()
          if (heldCheck.abort !== undefined) return heldCheck.abort
          if (heldCheck.held) return heldCheck.result
        }
        const liveDestSid = resolveCurrentDestSid(latest)
        if (typeof liveDestSid === 'string' && liveDestSid !== '' && liveDestSid !== querySid) {
          if (hasDeliveryStatusBackend(liveDestSid)) {
            let destStatus
            try {
              destStatus = await queryDeliveryStatusCancellable(liveDestSid, { idempotencyKey: snapshot.activeDeliveryKey }, deps.activationTimeoutMs())
            } catch {
              return { requeued: false, reason: 'delivery_status_error' }
            }
            const prevQuerySid = querySid
            querySid = liveDestSid
            checked = revalidatePostAwait()
            if (!checked.ok) return checked.result
            latestDb = checked.db
            latest = checked.work
            currentClaimSid = checked.claimSid
            currentSids = checked.candidateSids
            const destClass = classifyStatus(destStatus)
            if (!destClass.dead && !destClass.ended) {
              return { requeued: false, reason: nonTerminalReason(destStatus) }
            }
            if (destClass.ended || !(destStatus?.status === 'not_found' && destStatus?.truncated !== true && endedAfterConsuming)) {
              status = destStatus
              deadAndUnconsumed = destClass.dead
              endedAfterConsuming = destClass.ended
            } else {
              // Destination has no record while the older part had a consumed terminal turn
              // (e.g. finished on old part before an idle rollover); re-check held parts if a
              // switching source appeared mid-await before trusting the older part.
              querySid = prevQuerySid
              if (deps.hasPendingHeldPartForTargets(deps.heldPartTargetsForWork(latest, currentClaimSid))) {
                const heldCheck = await runHeldPartCheck()
                if (heldCheck.abort !== undefined) return heldCheck.abort
                if (heldCheck.held) return heldCheck.result
              }
            }
          } else if (!(status?.status === 'completed' && status?.consumed === true)) {
            return { requeued: false, reason: 'delivery_unverified' }
          }
        }
      }

      if (deadAndUnconsumed && status?.status === 'not_found' && status?.truncated !== true) {
        // When the current destination has no record and no earlier part holds a pending
        // handoff/inbox copy, check older work/claim sessions so a work that already ran
        // to completion on an earlier part before a clean idle rollover is settled instead
        // of replayed on the new part.
        const verifyDestBeforeUsingOldStatus = async (oldSid, oldStatus) => {
          if (deps.hasPendingHeldPartForTargets(deps.heldPartTargetsForWork(latest, currentClaimSid))) {
            const heldCheck = await runHeldPartCheck()
            if (heldCheck.abort !== undefined) return { done: true, result: heldCheck.abort }
            if (heldCheck.held) return { done: true, result: heldCheck.result }
          }
          const latestDestSid = resolveCurrentDestSid(latest)
          if (typeof latestDestSid !== 'string' || latestDestSid === '' || latestDestSid === oldSid) {
            return { useOld: true }
          }
          if (!hasDeliveryStatusBackend(latestDestSid)) {
            if (oldStatus?.status === 'completed' && oldStatus?.consumed === true) return { useOld: true }
            return { done: true, result: { requeued: false, reason: 'delivery_unverified' } }
          }
          let destStatus
          try {
            destStatus = await queryDeliveryStatusCancellable(latestDestSid, { idempotencyKey: snapshot.activeDeliveryKey }, deps.activationTimeoutMs())
          } catch {
            return { done: true, result: { requeued: false, reason: 'delivery_status_error' } }
          }
          const prevQuerySid = querySid
          querySid = latestDestSid
          checked = revalidatePostAwait()
          if (!checked.ok) return { done: true, result: checked.result }
          latestDb = checked.db
          latest = checked.work
          currentClaimSid = checked.claimSid
          currentSids = checked.candidateSids
          const destClass = classifyStatus(destStatus)
          if (!destClass.dead && !destClass.ended) {
            return { done: true, result: { requeued: false, reason: nonTerminalReason(destStatus) } }
          }
          if (destClass.ended || !(destStatus?.status === 'not_found' && destStatus?.truncated !== true)) {
            status = destStatus
            deadAndUnconsumed = destClass.dead
            endedAfterConsuming = destClass.ended
            return { useDest: true }
          }
          querySid = prevQuerySid
          if (deps.hasPendingHeldPartForTargets(deps.heldPartTargetsForWork(latest, currentClaimSid))) {
            const heldCheck = await runHeldPartCheck()
            if (heldCheck.abort !== undefined) return { done: true, result: heldCheck.abort }
            if (heldCheck.held) return { done: true, result: heldCheck.result }
          }
          return { useOld: true }
        }
        const destSid = resolveCurrentDestSid(latest)
        const olderCandidates = [...new Set([currentClaimSid, latest.sessionId]
          .filter(s => typeof s === 'string' && s !== '' && s !== querySid && s !== destSid))]
        for (const oldSid of olderCandidates) {
          if (!hasDeliveryStatusBackend(oldSid)) continue
          let oldStatus
          try {
            oldStatus = await queryDeliveryStatusCancellable(oldSid, { idempotencyKey: snapshot.activeDeliveryKey }, deps.activationTimeoutMs())
          } catch {
            return { requeued: false, reason: 'delivery_status_error' }
          }
          checked = revalidatePostAwait()
          if (!checked.ok) return checked.result
          latestDb = checked.db
          latest = checked.work
          currentClaimSid = checked.claimSid
          currentSids = checked.candidateSids
          const oldClass = classifyStatus(oldStatus)
          if (!oldClass.dead && !oldClass.ended) {
            return { requeued: false, reason: nonTerminalReason(oldStatus) }
          }
          if (!oldClass.ended) continue
          const destOutcome = await verifyDestBeforeUsingOldStatus(oldSid, oldStatus)
          if (destOutcome.done) return destOutcome.result
          if (destOutcome.useDest) break
          querySid = oldSid
          status = oldStatus
          deadAndUnconsumed = false
          endedAfterConsuming = true
          break
        }
      }

      if (deadAndUnconsumed) {
        let rec
        try {
          rec = latestDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: false })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          deps.releaseAllWorkClaims(workId, currentSids)
          if (shouldKick) void deps.kickScheduler({ workId })
          return rec
        }
        if (status?.status !== 'failed' || rec?.reason !== 'no_unread_waking') {
          return rec
        }
      }

      if (typeof latestDb.reconcileDeliveryStatus !== 'function') {
        let rec
        try {
          rec = latestDb.requeueStrandedRunningWork(workId, { reason, afterClaimedOnly: endedAfterConsuming })
        } catch (error) {
          if (isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
          throw error
        }
        if (rec?.requeued === true) {
          deps.releaseAllWorkClaims(workId, currentSids)
          if (shouldKick) void deps.kickScheduler({ workId })
        }
        return rec
      }

      let preAttachedLong
      let preAttachText
      if (status?.status === 'completed'
        && status.yielded !== true
        && latest.kind !== 'foreground'
        && !hasPendingOtherContinuation(latest)
        && typeof rt.attachLong === 'function') {
        const preOpenReqWaits = latestDb.listWaits({ workId, status: 'open' }).some(w => w.required)
        const preRevisionChanged = latest.claimedRevision != null && latest.revision !== latest.claimedRevision
        const preSenderName = rt.botOf?.(latest.botId)?.name ?? 'The other Bot'
        const preRawText = typeof status.assistantText === 'string' ? status.assistantText : ''
        const candidateFullText = !preOpenReqWaits && !preRevisionChanged
          ? (rt.answerText?.(workId, preRawText, preSenderName, { consume: false }) ?? preRawText)
          : ''
        if (candidateFullText.length > MESSAGE_INLINE_MAX) {
          preAttachText = candidateFullText
          pendingAttachWorks.add(workId)
          try {
            preAttachedLong = await rt.attachLong(candidateFullText, `Answer from ${preSenderName}.txt`)
          } catch (error) {
            rt.warn?.('ds-bot: attaching long recovered answer for %s failed: %s', workId, error?.message ?? error)
          } finally {
            pendingAttachWorks.delete(workId)
          }
          if (state.disposed || deps.isStopped(latestDb) || rt.readOnly?.() !== undefined || !deps.hasDispatchLease(latestDb, dispatchLease)) {
            return { requeued: false, reason: 'stopped' }
          }
          if (deps.isWorkDispatching(workId) || deps.adoptionRecoveryProtects(workId, latestDb) || rt.isAdoptingLiveWork?.() === true || pendingAttachWorks.has(workId) || pendingTurnVerifications.has(workId) || stoppingWorkIds.has(workId)) {
            return { requeued: false, reason: 'in_flight' }
          }
        }
      }

      let reconciled
      try {
        reconciled = latestDb.transaction(() => {
          const current = latestDb.getWork(workId)
          if (!current || current.status !== 'running'
            || current.claimToken !== snapshot.claimToken
            || current.activeDeliveryKey !== snapshot.activeDeliveryKey) {
            return { action: 'stale_snapshot', work: current ?? latest }
          }
          if (isGroupRelayStrandedWork(current)) return { action: 'excluded', reason: 'relay_managed', work: current }
          if (isExcludedStrandedWork(current)) return { action: 'excluded', reason: 'excluded_work', work: current }
          const txSids = candidateSessionsForWork(current, activeWorkClaims.get(workId))
          txSids.add(querySid)
          if (anyCandidateSessionActive(txSids) || hasUnownedOrOwnSessionCard(latestDb, current, txSids)) {
            return { action: 'excluded', reason: 'session_active', work: current }
          }

          const effectiveStatus = (status.status === 'completed' && hasPendingOtherContinuation(current))
            ? { ...status, yielded: true }
            : status
          let reconcileDelivery = effectiveStatus
          let reconcileResultMeta
          let reconcileResolveResultRef
          let reconcileOrigLength
          if (current.kind !== 'foreground' && (effectiveStatus.status === 'completed' || effectiveStatus.status === 'failed')) {
            if (effectiveStatus.status === 'completed') {
              const built = buildCompletedStrandedReconcile({
                latestDb, workId, current, effectiveStatus, preAttachedLong, preAttachText,
              })
              reconcileDelivery = built.reconcileDelivery
              reconcileResultMeta = built.reconcileResultMeta
              reconcileResolveResultRef = built.reconcileResolveResultRef
              reconcileOrigLength = built.reconcileOrigLength
            } else {
              const failure = effectiveStatus.error ?? { code: 'turn/failed', message: 'Turn failed before host acknowledgement' }
              reconcileResultMeta = buildTerminalResultMeta(latestDb, current, 'failed', effectiveStatus.assistantText ?? '', failure)
            }
          }

          const result = latestDb.reconcileDeliveryStatus({
            workId,
            deliveryStatus: reconcileDelivery,
            autoSettle: true,
            expectedClaimToken: snapshot.claimToken,
            expectedDeliveryKey: snapshot.activeDeliveryKey,
            ...(reconcileResolveResultRef !== undefined ? { resolveResultRef: reconcileResolveResultRef } : {}),
            ...(reconcileResultMeta !== undefined ? { resultMeta: reconcileResultMeta } : {}),
          })
          if (result?.settled) {
            rt.answerText?.(workId, '', '', { consume: true })
            if (reconcileOrigLength !== undefined) {
              try { latestDb.updateApiMeta?.(workId, { resultLength: reconcileOrigLength }) } catch {}
            }
          }
          if ((status?.consumed === true || status?.status === 'completed')
            && result?.action !== 'stale_snapshot'
            && result?.action !== 'already_terminal'
            && result?.action !== 'keep_paused'
            && result?.settled !== true
            && deps.pendingContinuationsOf(result?.work ?? current).some(item => item.idempotencyKey === snapshot.activeDeliveryKey)) {
            deps.dropPendingContinuation(latestDb, workId, snapshot.activeDeliveryKey)
            return { ...result, work: latestDb.getWork(workId) ?? result.work }
          }
          return result
        })
      } catch (error) {
        if (deps.isStopped(latestDb) || isWriteLeaseLossError(error)) return { requeued: false, reason: 'stopped' }
        throw error
      }

      if (!reconciled || reconciled.action === 'stale_snapshot') {
        return { requeued: false, reason: 'claim_changed', work: reconciled?.work }
      }
      if (reconciled.action === 'excluded') {
        return { requeued: false, reason: reconciled.reason, work: reconciled.work }
      }
      if (reconciled.action === 'already_terminal' || reconciled.action === 'keep_paused') {
        deps.releaseAllWorkClaims(workId, currentSids)
        return { requeued: false, reason: 'not_running', action: reconciled.action, work: reconciled.work }
      }

      if (status?.consumed === true || status?.status === 'completed') {
        const activeDelivery = latest.meta?.activeDelivery && typeof latest.meta.activeDelivery === 'object'
          && typeof latest.activeDeliveryKey === 'string' && latest.activeDeliveryKey !== ''
          && latest.meta.activeDelivery.idempotencyKey === latest.activeDeliveryKey
          ? latest.meta.activeDelivery
          : undefined
        const activeExactSeq = Number.isInteger(activeDelivery?.exactSeq) && activeDelivery.exactSeq > 0
          ? activeDelivery.exactSeq
          : null
        deps.markWorkDeliveredPairs(
          latest,
          activeExactSeq !== null ? 0 : (latest.lastDeliveredSeq ?? latest.claimedInboxSeq ?? 0),
          querySid,
          {
            ...(activeDelivery?.consumesInbox !== undefined ? { consumesInbox: activeDelivery.consumesInbox === true } : {}),
            ...(activeExactSeq !== null ? { exactSeq: activeExactSeq } : {}),
          },
        )
      }
      deps.releaseAllWorkClaims(workId, currentSids)

      if (reconciled.action === 'requeue') {
        if (shouldKick) void deps.kickScheduler({ workId })
        return { requeued: true, action: 'requeue', work: reconciled.work }
      }
      if (reconciled.action === 'settled' || reconciled.action === 'failed' || reconciled.action === 'stopped') {
        const outcome = reconciled.action === 'settled' ? 'done' : reconciled.action
        if (reconciled.settled) {
          deps.emitWorkSettled({ outcome, ...reconciled })
          if (shouldKick) void deps.kickScheduler()
          return { requeued: false, ...reconciled, settled: true, outcome, action: reconciled.action }
        }
        const requeued = reconciled.work?.status === 'queued'
        if (shouldKick && requeued) void deps.kickScheduler({ workId })
        return { requeued, ...reconciled, settled: false, action: reconciled.action }
      }
      if (reconciled.action === 'yielded') {
        if (hasPendingOtherContinuation(reconciled.work ?? latest, snapshot.activeDeliveryKey)) {
          void deps.scanPendingDirectContinuations()
        }
        return { requeued: false, yielded: true, action: 'yielded', work: reconciled.work }
      }
      if (reconciled.action === 'needs_verification') {
        if (shouldKick) void deps.kickScheduler()
        return { requeued: false, paused: true, action: 'needs_verification', work: reconciled.work }
      }
      return { requeued: false, action: reconciled.action, work: reconciled.work }
    })().finally(() => {
      if (pendingStrandedVerifications.get(workId) === entry) {
        pendingStrandedVerifications.delete(workId)
      }
    })
    entry.promise = checkPromise
    pendingStrandedVerifications.set(workId, entry)
    return checkPromise
  }

  function abortedObservationResult(signal) {
    return {
      status: 'error',
      error: Object.assign(new Error('session observation was aborted'), {
        code: 'SESSION_QUERY_ABORTED',
        cause: signal?.reason,
      }),
    }
  }

  function awaitColdObservationFlight(sessionId, flight, signal) {
    if (signal?.aborted) return Promise.resolve(abortedObservationResult(signal))
    flight.waiters += 1
    return new Promise((resolve) => {
      let settled = false
      const release = () => {
        if (settled) return
        settled = true
        if (signal && onAbort) signal.removeEventListener('abort', onAbort)
        flight.waiters -= 1
        if (flight.waiters <= 0 && !flight.done) {
          flight.done = true
          if (inFlightColdObservations.get(sessionId) === flight) inFlightColdObservations.delete(sessionId)
          try { flight.controller.abort(signal?.reason) } catch {}
        }
      }
      const onAbort = signal ? () => {
        release()
        resolve(abortedObservationResult(signal))
      } : null
      if (signal && onAbort) signal.addEventListener('abort', onAbort, { once: true })
      flight.promise.then((result) => {
        if (settled) return
        release()
        resolve(result)
      })
    })
  }

  async function readSessionEvidence(sessionId, signal = AbortSignal.timeout(HISTORY_TIMEOUT_MS), options = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') {
      return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
    }
    const preferPersisted = options?.preferPersisted === true
    const agentsSvc = serviceOf(ctx, 'agents')
    const sessionsSvc = serviceOf(ctx, 'sessions')
    const getLiveSession = () => (
      (typeof agentsSvc?.get === 'function' ? agentsSvc.get(sessionId)?.session : undefined)
      ?? (typeof sessionsSvc?.get === 'function' ? sessionsSvc.get(sessionId) : undefined)
    )
    const liveSession = preferPersisted ? undefined : getLiveSession()
    const liveEvents = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined

    const preferLiveIfNewer = (result) => {
      if (!preferPersisted && Array.isArray(liveEvents) && liveEvents.length > 0) {
        if (result.status === 'not_found') return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
        if (result.status === 'ok' && liveEvents.length > result.events.length) {
          return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
        }
      }
      return result
    }

    const query = serviceOf(ctx, 'sessionQuery')
    // Prefer point observation (`observeSession`) over `inspectSession` and `readSession`:
    // `observeSession` avoids `readSession`'s full-corpus `list()` preflight AND exposes
    // `obs.source` ('prepared' vs 'live') so durability callers never mistake a mid-read
    // live-preferred switch for persisted disk evidence.
    if (typeof query?.observeSession === 'function') {
      if (getLiveSession() === undefined && !signal?.aborted) {
        let flight = inFlightColdObservations.get(sessionId)
        if (flight === undefined || flight.query !== query || flight.done) {
          const controller = new AbortController()
          flight = { query, controller, waiters: 0, done: false, promise: null }
          inFlightColdObservations.set(sessionId, flight)
          const currentFlight = flight
          currentFlight.promise = (async () => {
            let obs
            try {
              obs = await query.observeSession(sessionId, { projectionMode: 'none', signal: controller.signal })
              const events = Array.isArray(obs?.events) ? [...obs.events] : []
              const isPrepared = obs?.source === 'prepared'
              const source = isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown')
              return { status: 'ok', events, persisted: isPrepared, source }
            } catch (error) {
              if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
                return { status: 'not_found', events: [], persisted: true, source: 'persisted' }
              }
              return { status: 'error', error }
            } finally {
              currentFlight.done = true
              if (inFlightColdObservations.get(sessionId) === currentFlight) {
                inFlightColdObservations.delete(sessionId)
              }
              try { obs?.[Symbol.dispose]?.() } catch {}
            }
          })()
        }
        const shared = await awaitColdObservationFlight(sessionId, flight, signal)
        if (shared.status === 'ok') {
          return preferLiveIfNewer({ ...shared, events: [...shared.events] })
        }
        if (shared.status === 'not_found') {
          return preferLiveIfNewer({ ...shared, events: [] })
        }
        return shared
      }
      let obs
      try {
        obs = await query.observeSession(sessionId, { projectionMode: 'none', signal })
        const events = Array.isArray(obs?.events) ? [...obs.events] : []
        const isPrepared = obs?.source === 'prepared'
        const source = isPrepared ? 'persisted' : (obs?.source === 'live' ? 'live' : 'unknown')
        return preferLiveIfNewer({ status: 'ok', events, persisted: isPrepared, source })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
        }
        return { status: 'error', error }
      } finally {
        try { obs?.[Symbol.dispose]?.() } catch {}
      }
    }
    const persistence = serviceOf(ctx, 'sessionPersistence')
    if (typeof persistence?.open === 'function' && getLiveSession() === undefined) {
      let handle
      try {
        handle = await persistence.open(sessionId, 'read', signal ? { signal } : undefined)
        const read = await handle.read(0, undefined, signal ? { signal } : undefined)
        const events = Array.isArray(read?.events) ? [...read.events] : []
        const stayedCold = getLiveSession() === undefined
        return preferLiveIfNewer({
          status: 'ok',
          events,
          persisted: stayedCold,
          source: stayedCold ? 'persisted' : 'unknown',
        })
      } catch (error) {
        if (error?.name === 'SessionPersistenceNotFoundError' || isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: true, source: 'persisted' })
        }
        return { status: 'error', error }
      } finally {
        try { await handle?.close?.() } catch {}
      }
    }
    if (typeof query?.inspectSession === 'function') {
      try {
        const events = await query.inspectSession(sessionId, session => session?.snapshotEvents?.() ?? [], signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(events) ? events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (typeof query?.readSession === 'function') {
      try {
        const seen = await query.readSession(sessionId)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    const controller = ctx.sessionController
    if (typeof controller?.inspect === 'function') {
      try {
        const seen = await controller.inspect(sessionId, signal)
        return preferLiveIfNewer({ status: 'ok', events: Array.isArray(seen?.events) ? seen.events : [], persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (typeof ctx.sessionController?.page === 'function' && typeof rt.eventsBackwards === 'function') {
      try {
        const collected = []
        const read = {}
        for await (const event of rt.eventsBackwards(sessionId, signal, 50, read)) {
          collected.push(event)
        }
        collected.reverse()
        if (collected.length === 0 && read.complete) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return preferLiveIfNewer({ status: 'ok', events: collected, persisted: false, source: 'unknown' })
      } catch (error) {
        if (isMissingSessionError(error) || isNotFoundSessionError(error)) {
          return preferLiveIfNewer({ status: 'not_found', events: [], persisted: false, source: 'unknown' })
        }
        return { status: 'error', error }
      }
    }
    if (!preferPersisted && Array.isArray(liveEvents)) {
      return { status: 'ok', events: liveEvents, persisted: false, source: 'live' }
    }
    return { status: 'unavailable' }
  }

  return {
    persistedSessionProbeRoots,
    hasPersistedSessionFileOnDisk,
    handleNotFoundSessionError,
    verifyNotFoundAgainstDisk,
    queryDeliveryStatus,
    queryDeliveryStatusCancellable,
    ownSessionCard,
    hasUnownedOrOwnSessionCard,
    hasPendingOtherContinuation,
    isGroupRelayStrandedWork,
    isExcludedStrandedWork,
    buildTerminalResultMeta,
    isSessionPartTransitioning,
    collectExternalWaitSessions,
    anyCandidateSessionActive,
    candidateSessionsForWork,
    hasDeliveryStatusBackend,
    recoverStrandedRunningWork,
    recoverStrandedRunningWorkAsync,
    readSessionEvidence,
  }
}
