import { mentionsIn, ROOM_LOG_MAX } from './helpers.js'
import { addressedMembers, buildRelayRunCode, resolveUserInvite } from '../room-message.js'
import { SOURCE_KIND } from '../constants.js'
import { randomUUID } from 'node:crypto'
import { serviceOf } from '../services.js'

export function createGroupRecovery({ rt, gs, deps }) {
  const { ctx } = rt
  const {
    activeRoomLedgerRecoveries,
    activeStopGuards,
    bookOf,
    cleanLiveRoomScans,
    failedRoomLedgerHandovers,
    finalizing,
    inFlightRecoveredDispatches,
    inFlightRoomDrains,
    inflightDequeuedPosts,
    laterPosts,
    lineWrites,
    pendingColdRoomReconstructions,
    pendingLedgerStateCache,
    pendingRoomLedgerRetries,
    pendingSessionHandovers,
    persistedCheck,
    reconstructingRoomLedger,
    rewakeAfterStrippedPreStep,
    roomStopGen,
    roundRuns,
    saveSoon,
    sessionClaimedSeqs,
    sessionTurnSeq,
    strippedPreStepByTurn,
    unhandledTurnScanCache,
  } = gs

  const createPendingLedgerState = () => ({
    recordsLen: 0,
    first: undefined,
    last: undefined,
    dispatchedAll: undefined,
    dispatchedBots: undefined,
    cancelledIndex: { rpcIds: undefined, messageIds: undefined },
    bySeq: new Map(),
    pendingRecords: [],
  })

  const advancePendingLedgerState = (state, records, fromIndex) => {
    const addCancelledId = (rpc, msg) => {
      if (typeof rpc === 'string' && rpc.trim() !== '') {
        state.cancelledIndex.rpcIds ??= new Set()
        state.cancelledIndex.rpcIds.add(rpc.trim())
      }
      if (typeof msg === 'string' && msg.trim() !== '') {
        state.cancelledIndex.messageIds ??= new Set()
        state.cancelledIndex.messageIds.add(msg.trim())
      }
    }
    for (let i = fromIndex; i < records.length; i += 1) {
      const record = records[i]
      if (record === null || typeof record !== 'object') continue
      if (record.event === undefined && Number.isInteger(record.seq)) state.bySeq.set(record.seq, record)
      if (record.event === 'dispatched' && Number.isInteger(record.targetSeq)) {
        if (record.all === true) {
          state.dispatchedAll ??= new Set()
          state.dispatchedAll.add(record.targetSeq)
        }
        if (typeof record.botId === 'string' && record.botId !== '') {
          const terminalProof = record.cancelled === true
            || (typeof record.skipped === 'string' && record.skipped !== '')
            || record.proof === 'native'
          if (terminalProof) {
            let set = state.dispatchedBots?.get(record.targetSeq)
            if (set === undefined) {
              state.dispatchedBots ??= new Map()
              set = new Set()
              state.dispatchedBots.set(record.targetSeq, set)
            }
            set.add(record.botId)
          }
        }
      }
      if (record.event === 'dispatched' && record.all === true && record.cancelled === true) {
        addCancelledId(record.rpcId, record.messageId)
        if (Number.isInteger(record.targetSeq)) {
          const target = state.bySeq.get(record.targetSeq)
          if (target !== undefined) addCancelledId(target.rpcId, target.messageId)
        }
      }
      if (
        record.event === undefined
        && record.kind === undefined
        && record.botId === undefined
        && record.session !== true
        && record.dispatch === 'pending'
        && Number.isInteger(record.seq)
      ) state.pendingRecords.push(record)
    }
    state.recordsLen = records.length
    state.first = records[0]
    state.last = records[records.length - 1]
    return state
  }

  const getPendingLedgerState = (records) => {
    const cached = pendingLedgerStateCache.get(records)
    const canResume = cached !== undefined
      && records.length >= cached.recordsLen
      && (cached.recordsLen === 0 || (records[0] === cached.first && records[cached.recordsLen - 1] === cached.last))
    if (canResume) {
      if (records.length > cached.recordsLen) advancePendingLedgerState(cached, records, cached.recordsLen)
      return cached
    }
    const fresh = advancePendingLedgerState(createPendingLedgerState(), records, 0)
    pendingLedgerStateCache.set(records, fresh)
    return fresh
  }

  const pendingRoomLedgerDispatches = (room, { resolveReferences, includeInFlight = false, includeActiveSlots = false, includeUnverifiable = false } = {}) => {
    if (room === undefined) return []
    const book = bookOf(room.id)
    if (typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(book)) return []
    const records = rt.ledger?.records?.(book) ?? []
    if (records.length === 0) return []
    const derivedState = getPendingLedgerState(records)
    const { dispatchedAll, dispatchedBots, cancelledIndex, pendingRecords } = derivedState
    const persisted = persistedCheck(book)
    const recovering = inFlightRecoveredDispatches.get(room.id)
    const activeRound = deps.runningRound(room.id)
    const queuedSeqs = new Set()
    const collectQueuedPostSeq = (post) => {
      if (Number.isInteger(post?.ledgerDispatchSeq)) {
        queuedSeqs.add(post.ledgerDispatchSeq)
      } else if (post?.botId === undefined) {
        const matched = deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId }, persisted)
        if (Number.isInteger(matched?.seq)) queuedSeqs.add(matched.seq)
      }
    }
    if (activeRound !== undefined || finalizing.has(room.id)) {
      for (const post of laterPosts.get(room.id) ?? []) collectQueuedPostSeq(post)
    }
    const roomAgentRunning = ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))?.status === 'running'
    if (roomAgentRunning) {
      for (const post of rt.roomInbox.get(room.id) ?? []) collectQueuedPostSeq(post)
    }
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const post of byRoom.get(room.id) ?? []) collectQueuedPostSeq(post)
    }
    const members = room.members.map(rt.botOf).filter(Boolean)
    const pending = []
    let legacyUserEvents
    let ledgerIndex
    let knownDispatchedAll
    let prunedLegacyInScan = false
    for (const record of pendingRecords) {
      if (dispatchedAll?.has(record.seq) === true) continue
      if (!includeUnverifiable && deps.isPermanentlyUnverifiablePendingSeq(room.id, record.seq)) continue
      if (deps.isRoomIdentityCancelled(room, { inboxId: record.messageId, rpcId: record.rpcId, cancelledIndex })) continue
      if (!persisted(record)) continue
      if (deps.hasInFlightRoomDrainSeq(room.id, record.seq)) continue
      const isColdReconstructedHead = Number.isFinite(record.originTime)
      if (isColdReconstructedHead) {
        legacyUserEvents ??= deps.collectLegacyUserEventSeqs(book, records)
        let settledByLegacy = deps.hasLegacyUserEvent(legacyUserEvents, record.eventSession, record.eventSeq)
        if (!settledByLegacy) {
          ledgerIndex ??= deps.indexRoomLedgerForLegacy(records)
          settledByLegacy = deps.isAsyncRelayCoveredByCompletedRound(records, {
            rpcId: record.rpcId,
            inboxId: record.messageId,
            eventSeq: record.eventSeq,
            eventSession: record.eventSession,
            legacyOnly: true,
            ledgerIndex,
          })
        }
        if (settledByLegacy) {
          if (!includeActiveSlots && rt.readOnly?.() === undefined && !gs.disposed && !rt.deletingRooms?.has(room.id)) {
            knownDispatchedAll ??= new Set(dispatchedAll ?? [])
            deps.markRoomLedgerDispatched(room, record.seq, {
              all: true,
              skipped: 'legacy-round-completed',
              deferRoomLogPrune: true,
              knownDispatchedAll,
            })
            prunedLegacyInScan = true
          }
          continue
        }
      }
      if (!includeInFlight && recovering?.has(record.seq) === true) continue
      if (!(includeActiveSlots && isColdReconstructedHead) && queuedSeqs.has(record.seq)) continue
      const references = typeof resolveReferences === 'function' ? resolveReferences(record) : undefined
      const unresolvedReferences = record.hasReferences === true && references === undefined
      const mentions = mentionsIn(record.text ?? '', members, references ?? [])
      const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
      const allSpeakers = addressedMembers(invite, members)
      const doneBots = dispatchedBots?.get(record.seq)
      const uncompletedSpeakers = doneBots === undefined
        ? allSpeakers
        : allSpeakers.filter(peer => !doneBots.has(peer.id))
      if (uncompletedSpeakers.length === 0 && !unresolvedReferences) {
        if (!includeActiveSlots) deps.markRoomLedgerDispatched(room, record.seq, { all: true })
        continue
      }
      const activeSlots = activeRound?.slots ?? []
      const remainingSpeakers = (includeActiveSlots && isColdReconstructedHead) || activeSlots.length === 0
        ? uncompletedSpeakers
        : uncompletedSpeakers.filter(peer => !activeSlots.some(slot => (
            slot.id === peer.id
            && (slot.status === 'waiting' || slot.status === 'speaking')
            && slot.ledgerDispatchSeqs?.has(record.seq)
          )))
      if (remainingSpeakers.length === 0 && !unresolvedReferences) continue
      const skipIds = new Set(doneBots ?? [])
      for (const peer of uncompletedSpeakers) {
        if (!remainingSpeakers.includes(peer)) skipIds.add(peer.id)
      }
      const note = mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user'
      pending.push({
        record,
        invite,
        speakers: remainingSpeakers,
        skipSpeakerIds: skipIds.size > 0 ? skipIds : undefined,
        ...(references !== undefined ? { references } : {}),
        note,
      })
    }
    if (prunedLegacyInScan) {
      const updatedRecords = rt.ledger?.records?.(book) ?? []
      const { legacySkippedAll } = deps.dispatchedStateOf(updatedRecords)
      if (deps.pruneLegacyDuplicatesFromRoomLog(room, legacySkippedAll, legacyUserEvents)) {
        saveSoon()
      }
    }
    if (pending.length > 1 && pending.some(item => Number.isFinite(item.record?.originTime))) {
      const orderTimeOf = (rec) => (
        Number.isFinite(rec?.originTime)
          ? rec.originTime
          : (Number.isFinite(rec?.time) ? rec.time : Infinity)
      )
      pending.sort((a, b) => {
        const ta = orderTimeOf(a.record)
        const tb = orderTimeOf(b.record)
        if (ta !== tb) return ta - tb
        return (a.record?.seq ?? 0) - (b.record?.seq ?? 0)
      })
    }
    return pending
  }

  function isRoomAliveForRecovery(room) {
    return !gs.disposed
      && !rt.deletingRooms?.has(room.id)
      && rt.roomOf(room.id) === room
      && rt.readOnly?.() === undefined
  }

  function drainIdleLaterPostsForRoom(room, agent) {
    if (
      deps.runningRound(room.id) !== undefined
      || finalizing.has(room.id)
      || inFlightRecoveredDispatches.has(room.id)
      || deps.hasPendingRoomLedgerWork(room)
    ) return 0
    const idleLater = laterPosts.get(room.id)
    if (!Array.isArray(idleLater) || idleLater.length === 0) return 0
    const liveLater = idleLater.filter(post => !deps.isPostStoppedByRoomGen(room, post))
    laterPosts.delete(room.id)
    if (liveLater.length === 0) return 0
    const currentGen = roomStopGen.get(room.id) ?? 0
    const runnable = currentGen > 0
      ? liveLater.filter(post => !Number.isInteger(post?.stopGen) || post.stopGen >= currentGen)
      : liveLater
    if (runnable.length === 0) {
      laterPosts.set(room.id, liveLater)
      return 0
    }
    if (runnable.length < liveLater.length) {
      const runnableSet = new Set(runnable)
      laterPosts.set(room.id, liveLater.filter(post => !runnableSet.has(post)))
    }
    deps.clearPendingRoomLedgerRetry(room.id)
    deps.startRound(room, runnable, agent ?? ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room)))
    return runnable.length
  }

  async function scanIdleLiveRoomSession(room, idleAgent, idleRoomSession, { noteBlockedNativeOrigin, getMinBlockedOrigin }) {
    const ledgerSignature = () => deps.roomLedgerScanSignature(room.id)
    const liveEvents = idleRoomSession.snapshotEvents()
    const eventsLenBefore = liveEvents.length
    const lastEventBefore = liveEvents.at(-1)
    const roomSidBefore = rt.sessionOfRoom(room)
    const ledgerBefore = ledgerSignature()
    const cachedCleanScan = cleanLiveRoomScans.get(room.id)
    const cleanEligible = !rt.roomActive(room.id)
      && !deps.isStoppingRoom(room.id)
      && !failedRoomLedgerHandovers.has(room.id)
      && !pendingColdRoomReconstructions.has(room.id)
    if (idleAgent === undefined) cleanLiveRoomScans.delete(room.id)
    const cleanCacheHit = idleAgent !== undefined
      && cleanEligible
      && cachedCleanScan !== undefined
      && deps.derefWeakRef(cachedCleanScan.session) === idleRoomSession
      && cachedCleanScan.eventsLen === eventsLenBefore
      && deps.derefWeakRef(cachedCleanScan.lastEvent) === lastEventBefore
      && deps.derefWeakRef(cachedCleanScan.ledgerRef) === ledgerBefore.ledgerRef
      && cachedCleanScan.ledgerLen === ledgerBefore.ledgerLen
      && cachedCleanScan.persistedGen === ledgerBefore.persistedGen
      && cachedCleanScan.claimedGen === ledgerBefore.claimedGen
    if (cleanCacheHit) return
    if (cachedCleanScan !== undefined && deps.derefWeakRef(cachedCleanScan.session) !== idleRoomSession) cleanLiveRoomScans.delete(room.id)
    const wasStopping = deps.isStoppingRoom(room.id)
    const pendingStoppedClaims = deps.unrestoredAbortedStoppedClaimsIn(room, liveEvents)
    let restoredCount = 0
    if (!wasStopping && !deps.isStoppingRoom(room.id) && idleAgent !== undefined && pendingStoppedClaims.length > 0) {
      restoredCount = await deps.restoreAbortedStoppedRoomClaims(room, idleAgent)
      if (restoredCount > 0 && idleAgent.status === 'idle' && !deps.isStoppingRoom(room.id)) {
        deps.wakePendingRoomAgentInbox(room, idleAgent)
      }
    }
    const scanEvents = restoredCount > 0 ? idleRoomSession.snapshotEvents() : liveEvents
    const pendingAfterRestore = idleAgent === undefined || wasStopping || deps.isStoppingRoom(room.id)
      ? pendingStoppedClaims
      : (pendingStoppedClaims.length === 0 && restoredCount === 0
          ? []
          : deps.unrestoredAbortedStoppedClaimsIn(room, scanEvents))
    const reconstructedCount = await deps.reconstructOrphanedNativeRoomTurnsFromEvents(room, scanEvents, {
      session: idleRoomSession,
      onBlockedOriginTime: noteBlockedNativeOrigin,
    })
    const cleanVerified = idleAgent !== undefined
      && !wasStopping
      && pendingAfterRestore.length === 0
      && restoredCount === 0
      && reconstructedCount === 0
      && getMinBlockedOrigin() === undefined
      && !rt.roomActive(room.id)
      && !deps.isStoppingRoom(room.id)
      && !failedRoomLedgerHandovers.has(room.id)
      && !pendingColdRoomReconstructions.has(room.id)
      && rt.roomOf(room.id) === room
      && rt.sessionOfRoom(room) === roomSidBefore
      && liveEvents.length === eventsLenBefore
      && liveEvents.at(-1) === lastEventBefore
    const ledgerAfter = cleanVerified ? ledgerSignature() : undefined
    const ledgerStable = ledgerAfter !== undefined
      && ledgerAfter.ledgerRef === ledgerBefore.ledgerRef
      && ledgerAfter.ledgerLen === ledgerBefore.ledgerLen
      && ledgerAfter.persistedGen === ledgerBefore.persistedGen
      && ledgerAfter.claimedGen === ledgerBefore.claimedGen
    if (ledgerStable) {
      cleanLiveRoomScans.set(room.id, {
        session: deps.asWeakRef(idleRoomSession),
        eventsLen: eventsLenBefore,
        lastEvent: deps.asWeakRef(lastEventBefore),
        ledgerRef: deps.asWeakRef(ledgerBefore.ledgerRef),
        ledgerLen: ledgerBefore.ledgerLen,
        persistedGen: ledgerBefore.persistedGen,
        claimedGen: ledgerBefore.claimedGen,
      })
    } else {
      cleanLiveRoomScans.delete(room.id)
    }
  }

  async function restoreColdStoppedRoomClaims(room, roomSid, events) {
    if (deps.isStoppingRoom(room.id) || typeof rt.resolveAgent !== 'function') return
    if (deps.unrestoredAbortedStoppedClaimsIn(room, events).length === 0) return
    try {
      const resolvedAgent = await rt.resolveAgent(roomSid)
      if (resolvedAgent === undefined || deps.isStoppingRoom(room.id)) return
      const restoredCount = await deps.restoreAbortedStoppedRoomClaims(room, resolvedAgent)
      if (restoredCount > 0 && resolvedAgent.status === 'idle' && !deps.isStoppingRoom(room.id)) {
        deps.wakePendingRoomAgentInbox(room, resolvedAgent)
      }
    } catch (error) {
      rt.warn?.('ds-bot: restoring cold stopped-aborted room claims for %s failed: %s', room.id, error?.message ?? error)
      deps.schedulePendingRoomLedgerRetry(room.id)
    }
  }

  async function scanIdleColdRoomEvidence(room, { hasDurableSessionReader, noteBlockedNativeOrigin }) {
    const roomSid = rt.sessionOfRoom(room)
    if (typeof roomSid !== 'string' || roomSid === '') return { aborted: false, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
    let evidence
    try {
      evidence = await rt.readSessionEvidence(roomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
    } catch (error) {
      if (!isRoomAliveForRecovery(room)) {
        pendingColdRoomReconstructions.delete(room.id)
        deps.clearPendingRoomLedgerRetry(room.id)
        return { aborted: true, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
      }
      pendingColdRoomReconstructions.add(room.id)
      deps.schedulePendingRoomLedgerRetry(room.id)
      rt.warn?.('ds-bot: deferring cold room turn reconstruction for %s because reading room session evidence failed: %s', room.id, error?.message ?? error)
      return { aborted: false, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
    }
    if (!isRoomAliveForRecovery(room)) {
      pendingColdRoomReconstructions.delete(room.id)
      deps.clearPendingRoomLedgerRetry(room.id)
      return { aborted: true, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
    }
    if (evidence?.status === 'ok' && Array.isArray(evidence.events) && evidence.persisted === true) {
      await restoreColdStoppedRoomClaims(room, roomSid, evidence.events)
      await deps.reconstructOrphanedNativeRoomTurnsFromEvents(room, evidence.events, {
        persistedEvents: evidence.events,
        onBlockedOriginTime: noteBlockedNativeOrigin,
      })
      return { aborted: false, scannedNativeEvents: true, cachedColdRoomEvidence: evidence }
    }
    if (evidence?.status === 'ok' && Array.isArray(evidence.events) && !hasDurableSessionReader) {
      if (evidence.events.length > 0) {
        await deps.reconstructOrphanedNativeRoomTurnsFromEvents(room, evidence.events, {
          onBlockedOriginTime: noteBlockedNativeOrigin,
        })
      } else {
        pendingColdRoomReconstructions.delete(room.id)
      }
      return { aborted: false, scannedNativeEvents: true, cachedColdRoomEvidence: undefined }
    }
    if (
      evidence?.status === 'error'
      || (evidence?.status === 'ok' && evidence.persisted !== true)
      || (evidence?.status === 'not_found' && hasDurableSessionReader && evidence.persisted !== true)
    ) {
      pendingColdRoomReconstructions.add(room.id)
      deps.schedulePendingRoomLedgerRetry(room.id)
      rt.warn?.('ds-bot: deferring cold room turn reconstruction for %s because room session evidence is not durably readable: %s', room.id, evidence?.error?.message ?? evidence?.status ?? 'unpersisted')
      return { aborted: false, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
    }
    if (evidence?.status === 'not_found') {
      pendingColdRoomReconstructions.delete(room.id)
      return { aborted: false, scannedNativeEvents: true, cachedColdRoomEvidence: undefined }
    }
    return { aborted: false, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
  }

  async function scanIdleRoomNativeEvents(room, idleAgent, { hasDurableSessionReader, noteBlockedNativeOrigin, getMinBlockedOrigin }) {
    if (idleAgent?.status === 'running') return { aborted: false, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
    if (failedRoomLedgerHandovers.has(room.id)) {
      const handoff = handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: idleAgent?.id, agent: idleAgent, returnPromises: true })
      if (Array.isArray(handoff?.promises) && handoff.promises.length > 0) {
        await Promise.allSettled(handoff.promises)
      }
      if (failedRoomLedgerHandovers.has(room.id)) deps.schedulePendingRoomLedgerRetry(room.id)
    }
    const idleRoomSession = idleAgent?.session ?? deps.liveSessionOf(rt.sessionOfRoom(room))
    if (typeof idleRoomSession?.snapshotEvents === 'function') {
      await scanIdleLiveRoomSession(room, idleAgent, idleRoomSession, { noteBlockedNativeOrigin, getMinBlockedOrigin })
      return { aborted: false, scannedNativeEvents: true, cachedColdRoomEvidence: undefined }
    }
    if (typeof rt.readSessionEvidence === 'function') {
      return await scanIdleColdRoomEvidence(room, { hasDurableSessionReader, noteBlockedNativeOrigin })
    }
    return { aborted: false, scannedNativeEvents: false, cachedColdRoomEvidence: undefined }
  }

  async function reconcilePrimaryRoomSessionEvidence(room, { agent, currentRoomSid, cachedColdRoomEvidence, hasDurableSessionReader, noteBlockedNativeOrigin, recordSessionRefs, permanentlyMissingSessions }) {
    const liveRoomSession = agent?.session ?? deps.liveSessionOf(currentRoomSid)
    if (typeof liveRoomSession?.snapshotEvents === 'function') {
      const roomSessionEvents = liveRoomSession.snapshotEvents()
      recordSessionRefs(currentRoomSid, roomSessionEvents, true)
      await deps.reconcileRoomLedgerWithSessionEvents(room, roomSessionEvents, { session: liveRoomSession })
      return { deferred: false, scannedNativeEvents: false }
    }
    if (cachedColdRoomEvidence !== undefined) {
      recordSessionRefs(currentRoomSid, cachedColdRoomEvidence.events, true)
      await deps.reconcileRoomLedgerWithSessionEvents(room, cachedColdRoomEvidence.events, { persistedEvents: cachedColdRoomEvidence.events })
      return { deferred: false, scannedNativeEvents: false }
    }
    if (typeof rt.readSessionEvidence !== 'function' || typeof currentRoomSid !== 'string' || currentRoomSid === '') {
      return { deferred: false, scannedNativeEvents: false }
    }
    let evidence
    try {
      evidence = await rt.readSessionEvidence(currentRoomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
    } catch (error) {
      rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session evidence failed: %s', room.id, error?.message ?? error)
      deps.schedulePendingRoomLedgerRetry(room.id)
      return { deferred: true, scannedNativeEvents: false }
    }
    if (evidence?.status === 'ok' && Array.isArray(evidence.events)) {
      if (hasDurableSessionReader && evidence.persisted !== true) {
        rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session evidence is not persisted', room.id)
        pendingColdRoomReconstructions.add(room.id)
        deps.schedulePendingRoomLedgerRetry(room.id)
        return { deferred: true, scannedNativeEvents: false }
      }
      let scannedNative = false
      if (evidence.persisted === true && pendingColdRoomReconstructions.has(room.id) && (agent ?? ctx.get?.('agents')?.get?.(currentRoomSid))?.status !== 'running') {
        scannedNative = true
        await deps.reconstructOrphanedNativeRoomTurnsFromEvents(room, evidence.events, {
          persistedEvents: evidence.events,
          onBlockedOriginTime: noteBlockedNativeOrigin,
        })
      }
      recordSessionRefs(currentRoomSid, evidence.events, evidence.persisted === true || !hasDurableSessionReader)
      await deps.reconcileRoomLedgerWithSessionEvents(room, evidence.events, evidence.persisted === true ? { persistedEvents: evidence.events } : {})
      return { deferred: false, scannedNativeEvents: scannedNative }
    }
    if (evidence?.status === 'not_found') {
      if (hasDurableSessionReader && evidence.persisted !== true) {
        rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session absence is not persisted', room.id)
        pendingColdRoomReconstructions.add(room.id)
        deps.schedulePendingRoomLedgerRetry(room.id)
        return { deferred: true, scannedNativeEvents: false }
      }
      permanentlyMissingSessions.add(currentRoomSid)
      recordSessionRefs(currentRoomSid, undefined, true)
      return { deferred: false, scannedNativeEvents: false }
    }
    rt.warn?.('ds-bot: deferring room ledger recovery for %s because room session evidence is unreadable: %s', room.id, evidence?.error?.message ?? evidence?.error ?? evidence?.status ?? 'error')
    deps.schedulePendingRoomLedgerRetry(room.id)
    return { deferred: true, scannedNativeEvents: false }
  }

  async function loadExtraRefSessionsForRecovery(room, currentRoomSid, { hasDurableSessionReader, recordSessionRefs, unreadableSessions, permanentlyMissingSessions }) {
    const extraRefSessions = new Set()
    let needsPartFallback = false
    const refScanItems = pendingRoomLedgerDispatches(room, { includeInFlight: true, includeActiveSlots: true, includeUnverifiable: true })
    for (const item of refScanItems) {
      const srcSid = item.record?.eventSession
      if (typeof srcSid === 'string' && srcSid !== '' && srcSid !== currentRoomSid) {
        extraRefSessions.add(srcSid)
      } else if ((item.record?.hasReferences === true || Number.isFinite(item.record?.originTime)) && !(typeof srcSid === 'string' && srcSid !== '')) {
        needsPartFallback = true
      }
    }
    if (needsPartFallback) {
      for (const segment of room.parts ?? []) {
        if (typeof segment?.sessionId === 'string' && segment.sessionId !== '' && segment.sessionId !== currentRoomSid) {
          extraRefSessions.add(segment.sessionId)
        }
      }
    }
    for (const srcSid of extraRefSessions) {
      const liveSrc = deps.liveSessionOf(srcSid)
      if (typeof liveSrc?.snapshotEvents === 'function') {
        recordSessionRefs(srcSid, liveSrc.snapshotEvents(), true)
        continue
      }
      if (typeof rt.readSessionEvidence !== 'function') {
        recordSessionRefs(srcSid, undefined, false)
        continue
      }
      try {
        const evidence = await rt.readSessionEvidence(srcSid, AbortSignal.timeout(2_000), { preferPersisted: true })
        if (!isRoomAliveForRecovery(room)) {
          deps.clearPendingRoomLedgerRetry(room.id)
          return false
        }
        if (evidence?.status === 'ok' && Array.isArray(evidence.events) && (evidence.persisted === true || !hasDurableSessionReader)) {
          recordSessionRefs(srcSid, evidence.events, true)
        } else if (evidence?.status === 'not_found' && (evidence.persisted === true || !hasDurableSessionReader)) {
          permanentlyMissingSessions.add(srcSid)
          recordSessionRefs(srcSid, undefined, true)
        } else {
          unreadableSessions.add(srcSid)
          recordSessionRefs(srcSid, undefined, false)
        }
      } catch {
        unreadableSessions.add(srcSid)
        recordSessionRefs(srcSid, undefined, false)
      }
    }
    return true
  }

  function buildRecoverySessionVerifiers(room, { agent, currentRoomSid, bookForInitial, verifiedModernSeqs, refsBySession, checkedSessions, unreadableSessions, permanentlyMissingSessions }) {
    const bookRecordsAfterPrune = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(bookForInitial)
      ? []
      : (rt.ledger?.records?.(bookForInitial) ?? [])
    const postPruneHistory = deps.summarizeRoomLedgerHistory(room, bookRecordsAfterPrune)
    const hasLegacyOrTruncatedHistory = postPruneHistory.hasLegacyRound || postPruneHistory.hasLegacyUserRow
    const hasSessionEvidenceReader = typeof rt.readSessionEvidence === 'function'
    const isSessionUnverified = sid => (
      typeof sid === 'string'
      && sid !== ''
      && (unreadableSessions.has(sid) || (hasSessionEvidenceReader && !checkedSessions.has(sid)))
    )
    const isColdRowBlockedByUnreadableSession = (record) => {
      if (
        !hasLegacyOrTruncatedHistory
        || (!hasSessionEvidenceReader && unreadableSessions.size === 0)
        || !Number.isFinite(record?.originTime)
        || (Number.isInteger(record?.seq) && verifiedModernSeqs.has(record.seq))
      ) return false
      const srcSid = typeof record.eventSession === 'string' && record.eventSession !== '' ? record.eventSession : undefined
      if (srcSid !== undefined) return isSessionUnverified(srcSid)
      if (isSessionUnverified(currentRoomSid)) return true
      return (room.parts ?? []).some(segment => isSessionUnverified(segment?.sessionId))
    }
    const isSourceSessionPermanentlyMissing = (record) => {
      if (permanentlyMissingSessions.size === 0) return false
      const srcSid = typeof record?.eventSession === 'string' && record.eventSession !== '' ? record.eventSession : undefined
      if (srcSid !== undefined) return permanentlyMissingSessions.has(srcSid)
      const candidates = []
      if (typeof currentRoomSid === 'string' && currentRoomSid !== '') candidates.push(currentRoomSid)
      for (const segment of room.parts ?? []) {
        if (typeof segment?.sessionId === 'string' && segment.sessionId !== '') candidates.push(segment.sessionId)
      }
      if (candidates.some(sid => isSessionUnverified(sid))) return false
      return candidates.some(sid => permanentlyMissingSessions.has(sid))
    }
    const currentRoomAgentRunning = (agent ?? ctx.get?.('agents')?.get?.(currentRoomSid))?.status === 'running'
    const isSourceSessionCheckedWithoutReferences = (record) => {
      if (record?.hasReferences !== true) return false
      const srcSid = typeof record.eventSession === 'string' && record.eventSession !== '' ? record.eventSession : undefined
      if (srcSid !== undefined) {
        if (srcSid === currentRoomSid && currentRoomAgentRunning) return false
        if (ctx.get?.('agents')?.get?.(srcSid)?.status === 'running') return false
        return checkedSessions.has(srcSid) && !unreadableSessions.has(srcSid)
      }
      if (currentRoomAgentRunning) return false
      const candidates = []
      if (typeof currentRoomSid === 'string' && currentRoomSid !== '') candidates.push(currentRoomSid)
      for (const segment of room.parts ?? []) {
        if (typeof segment?.sessionId === 'string' && segment.sessionId !== '') candidates.push(segment.sessionId)
      }
      if (candidates.some(sid => ctx.get?.('agents')?.get?.(sid)?.status === 'running')) return false
      return candidates.length > 0 && candidates.every(sid => checkedSessions.has(sid) && !unreadableSessions.has(sid))
    }
    const isPermanentlyUnverifiablePendingItem = (item) => {
      const record = item?.record
      if (record === undefined) return false
      const sourceMissing = isSourceSessionPermanentlyMissing(record)
      const isAmbiguousLegacyCold = (
        sourceMissing
        && hasLegacyOrTruncatedHistory
        && Number.isFinite(record.originTime)
        && !(Number.isInteger(record.seq) && verifiedModernSeqs.has(record.seq))
      )
      const isLostReferences = record.hasReferences === true
        && item.references === undefined
        && (sourceMissing || isSourceSessionCheckedWithoutReferences(record))
      return isAmbiguousLegacyCold || isLostReferences
    }
    const unverifiableReasonFor = (item) => (
      item.record.hasReferences === true && item.references === undefined
        ? (isSourceSessionPermanentlyMissing(item.record)
            ? `source session ${item.record.eventSession ?? 'segment'} is permanently missing and its reference snapshot cannot be recovered`
            : `source session ${item.record.eventSession ?? 'segment'} was read durably without a matching reference snapshot`)
        : `source session ${item.record.eventSession ?? 'segment'} is permanently missing so legacy vs modern origin cannot be verified`
    )
    const resolveReferences = (record) => {
      const identity = { inboxId: record?.messageId, rpcId: record?.rpcId }
      const srcSid = typeof record?.eventSession === 'string' && record.eventSession !== '' ? record.eventSession : currentRoomSid
      const direct = deps.refsOfIdentity(refsBySession.get(srcSid), identity)
      if (direct !== undefined) return direct
      if (record?.hasReferences === true && !(typeof record?.eventSession === 'string' && record.eventSession !== '')) {
        const parts = room.parts ?? []
        for (let i = parts.length - 1; i >= 0; i -= 1) {
          const partSid = parts[i]?.sessionId
          if (typeof partSid !== 'string' || partSid === '') continue
          const found = deps.refsOfIdentity(refsBySession.get(partSid), identity)
          if (found !== undefined) return found
        }
      }
      return undefined
    }
    return {
      isColdRowBlockedByUnreadableSession,
      isPermanentlyUnverifiablePendingItem,
      unverifiableReasonFor,
      resolveReferences,
    }
  }

  function filterRunnablePendingDispatches(room, pending, { activeBlockingHeads, recoveringSeqs, minBlockedNativeOriginTime, checkedMemberPairs, claimedBySeq, unknownBySeq, cancelledBySeq, verifiers }) {
    const orderTimeOfRecord = (rec) => (
      Number.isFinite(rec?.originTime)
        ? rec.originTime
        : (Number.isFinite(rec?.time) ? rec.time : Infinity)
    )
    const runnable = []
    let hasMissingReferences = false
    let hasUnverifiedLegacyColdRow = false
    let hasUncheckedMemberReceipt = false
    let hasDeferredInFlightHead = false
    let hasDeferredNativeHead = false
    for (const item of pending) {
      const seq = item.record.seq
      if (minBlockedNativeOriginTime !== undefined && orderTimeOfRecord(item.record) >= minBlockedNativeOriginTime) {
        hasDeferredNativeHead = true
        break
      }
      if (activeBlockingHeads.some((head) => {
        if (head.record.seq === seq) return false
        const th = orderTimeOfRecord(head.record)
        const ti = orderTimeOfRecord(item.record)
        return th < ti || (th === ti && head.record.seq < seq)
      })) {
        hasDeferredInFlightHead = true
        break
      }
      if (recoveringSeqs?.has(seq) === true) {
        hasDeferredInFlightHead = true
        break
      }
      if (verifiers.isPermanentlyUnverifiablePendingItem(item)) {
        deps.markPermanentlyUnverifiablePendingSeq(room, seq, verifiers.unverifiableReasonFor(item))
        continue
      }
      if (verifiers.isColdRowBlockedByUnreadableSession(item.record)) {
        hasUnverifiedLegacyColdRow = true
        break
      }
      if (item.record.hasReferences === true && item.references === undefined) {
        hasMissingReferences = true
        break
      }
      const checkedBotsForSeq = checkedMemberPairs.get(seq)
      if (checkedBotsForSeq === undefined || item.speakers.some(peer => !checkedBotsForSeq.has(peer.id))) {
        hasUncheckedMemberReceipt = true
        break
      }
      const held = new Set([
        ...(claimedBySeq.get(seq) ?? []),
        ...(unknownBySeq.get(seq) ?? []),
        ...(cancelledBySeq.get(seq) ?? []),
      ])
      if (held.size === 0) {
        runnable.push(item)
        continue
      }
      const hasTransientHold = item.speakers.some(peer => claimedBySeq.get(seq)?.has(peer.id) || unknownBySeq.get(seq)?.has(peer.id))
      const speakers = item.speakers.filter(peer => !held.has(peer.id))
      if (speakers.length === 0) {
        if (hasTransientHold) break
        continue
      }
      const skipSpeakerIds = new Set(item.skipSpeakerIds ?? [])
      for (const id of held) skipSpeakerIds.add(id)
      runnable.push({ ...item, speakers, skipSpeakerIds })
      if (hasTransientHold) break
    }
    return {
      runnable,
      hasMissingReferences,
      hasUnverifiedLegacyColdRow,
      hasUncheckedMemberReceipt,
      hasDeferredInFlightHead,
      hasDeferredNativeHead,
    }
  }

  function bindLaterPostEntry(room, post, { pendingBySeq, bookRecords, dispatchedAll }) {
    if (post?.botId !== undefined || post?.kickoff === true) return { kept: true, changed: false, entry: { post, seq: undefined } }
    const rpcId = typeof post?.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
    const inboxId = typeof post?.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
    if (deps.isRoomIdentityCancelled(room, { inboxId, rpcId })) return { kept: false, changed: true }
    const matchedSeq = Number.isInteger(post?.ledgerDispatchSeq)
      ? post.ledgerDispatchSeq
      : deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
    if (Number.isInteger(matchedSeq) && dispatchedAll?.has(matchedSeq) === true) return { kept: false, changed: true }
    if (!Number.isInteger(matchedSeq) && deps.isAsyncRelayCoveredByCompletedRound(bookRecords, { inboxId, rpcId })) return { kept: false, changed: true }
    const pendingItem = Number.isInteger(matchedSeq) ? pendingBySeq.get(matchedSeq) : undefined
    if (pendingItem === undefined) return { kept: true, changed: false, entry: { post, seq: matchedSeq } }
    const prevSkip = post.skipSpeakerIds
    const nextSkip = pendingItem.skipSpeakerIds
    const skipChanged = (prevSkip?.size ?? 0) !== (nextSkip?.size ?? 0)
      || (prevSkip !== undefined && [...prevSkip].some(id => !nextSkip?.has(id)))
    if (post.logged === matchedSeq && post.ledgerDispatchSeq === matchedSeq && !(pendingItem.references !== undefined && post.references === undefined) && !skipChanged) {
      return { kept: true, changed: false, entry: { post, seq: matchedSeq } }
    }
    const boundPost = {
      ...post,
      logged: matchedSeq,
      ledgerDispatchSeq: matchedSeq,
      ...(pendingItem.references !== undefined && post.references === undefined ? { references: pendingItem.references } : {}),
      ...(nextSkip !== undefined ? { skipSpeakerIds: nextSkip } : {}),
    }
    if (nextSkip === undefined && 'skipSpeakerIds' in boundPost) delete boundPost.skipSpeakerIds
    return { kept: true, changed: true, entry: { post: boundPost, seq: matchedSeq } }
  }

  function reconcileBatchWithLaterPosts(room, initialBatch, pending, agent) {
    const currentLater = laterPosts.get(room.id)
    if (!Array.isArray(currentLater) || currentLater.length === 0) return { earlyReturn: false, batch: initialBatch }
    const pendingBySeq = new Map(pending.map(item => [item.record.seq, item]))
    const bookRecords = rt.ledger?.records?.(bookOf(room.id)) ?? []
    const { dispatchedAll } = deps.dispatchedStateOf(bookRecords)
    const boundEntries = []
    let laterChanged = false
    for (const post of currentLater) {
      const bound = bindLaterPostEntry(room, post, { pendingBySeq, bookRecords, dispatchedAll })
      if (bound.changed) laterChanged = true
      if (bound.kept) boundEntries.push(bound.entry)
    }
    const laterSeqToIndex = new Map()
    for (let i = 0; i < boundEntries.length; i += 1) {
      const seq = boundEntries[i].seq
      if (Number.isInteger(seq) && !laterSeqToIndex.has(seq)) laterSeqToIndex.set(seq, i)
    }
    let batch = initialBatch
    const firstIdx = laterSeqToIndex.get(batch[0].record.seq)
    if (firstIdx !== undefined && firstIdx > 0) {
      const prefix = boundEntries.slice(0, firstIdx)
      if (prefix.every(entry => entry.post?.botId !== undefined || entry.post?.kickoff === true)) {
        const leadingBotPosts = prefix.map(entry => entry.post)
        const remainingLater = boundEntries.slice(firstIdx).map(entry => entry.post)
        if (remainingLater.length > 0) laterPosts.set(room.id, remainingLater)
        else laterPosts.delete(room.id)
        deps.startRound(room, leadingBotPosts, agent)
        return { earlyReturn: true, count: leadingBotPosts.length, batch }
      }
      if (laterChanged) laterPosts.set(room.id, boundEntries.map(entry => entry.post))
      if (prefix.some(entry => entry.post?.botId === undefined && entry.post?.kickoff !== true && !Number.isInteger(entry.seq))) {
        pendingColdRoomReconstructions.add(room.id)
      }
      deps.schedulePendingRoomLedgerRetry(room.id)
      return { earlyReturn: true, count: 0, batch }
    }
    if (batch.length > 1) {
      const keptBatch = []
      let laterCursor = firstIdx === undefined ? 0 : firstIdx
      for (let i = 0; i < batch.length; i += 1) {
        const item = batch[i]
        const idx = laterSeqToIndex.get(item.record.seq)
        if (idx === undefined) {
          if (i === 0 || laterCursor === 0) keptBatch.push(item)
          else break
        } else if (i === 0 || idx === laterCursor) {
          keptBatch.push(item)
          laterCursor = idx + 1
        } else {
          break
        }
      }
      if (keptBatch.length < batch.length) {
        batch = keptBatch
        deps.schedulePendingRoomLedgerRetry(room.id)
      }
    }
    const selectedSeqSet = new Set(batch.map(item => item.record.seq))
    const nextLater = []
    for (const entry of boundEntries) {
      if (Number.isInteger(entry.seq) && selectedSeqSet.has(entry.seq)) {
        laterChanged = true
        continue
      }
      nextLater.push(entry.post)
    }
    if (laterChanged) {
      if (nextLater.length > 0) laterPosts.set(room.id, nextLater)
      else laterPosts.delete(room.id)
    }
    return { earlyReturn: false, batch }
  }

  function settleJoinedRecoveryRuns(room, seqs) {
    deps.untrackRecoveredDispatches(room.id, seqs)
    if (isRoomAliveForRecovery(room)) {
      if (deps.hasPendingRoomLedgerWork(room)) deps.schedulePendingRoomLedgerRetry(room.id)
      else if (!inFlightRecoveredDispatches.has(room.id)) deps.clearPendingRoomLedgerRetry(room.id)
    } else {
      deps.clearPendingRoomLedgerRetry(room.id)
    }
  }

  function dispatchRecoveredBatch(room, batch, { agent, liveRoomAgent, running, runningHasIsolated, canJoinRunning }) {
    const batchSeqSet = new Set(batch.map(item => item.record.seq))
    const currentRoomInbox = rt.roomInbox.get(room.id)
    if (Array.isArray(currentRoomInbox) && currentRoomInbox.length > 0 && liveRoomAgent?.status !== 'running') {
      const keptInbox = currentRoomInbox.filter((post) => {
        if (post?.botId !== undefined) return true
        const matched = deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId })
        return !(matched !== undefined && batchSeqSet.has(matched.seq))
      })
      if (keptInbox.length !== currentRoomInbox.length) {
        if (keptInbox.length > 0) rt.roomInbox.set(room.id, keptInbox)
        else rt.roomInbox.delete(room.id)
      }
    }
    for (const { record } of batch) {
      const alreadyInLog = room.log.some(line => (
        line.seq === record.seq
        || (typeof record.rpcId === 'string' && record.rpcId !== '' && line.rpcId === record.rpcId)
        || (typeof record.messageId === 'string' && record.messageId !== '' && line.messageId === record.messageId)
        || (Number.isInteger(record.eventSeq) && line.eventSeq === record.eventSeq && line.eventSession === record.eventSession)
      ))
      if (!alreadyInLog) {
        const line = deps.cutLine(record)
        const at = Number.isInteger(line.seq) ? room.log.findIndex(other => Number.isInteger(other.seq) && other.seq > line.seq) : -1
        room.log = (at === -1 ? [...room.log, line] : [...room.log.slice(0, at), line, ...room.log.slice(at)]).slice(-ROOM_LOG_MAX)
      }
      if (Number.isInteger(record.seq) && record.seq > room.seq) room.seq = record.seq
    }
    const seqs = batch.map(item => item.record.seq)
    deps.trackRecoveredDispatches(room.id, seqs)
    let handedOff = false
    try {
      const recoveredPosts = batch.map(({ record, skipSpeakerIds, references }) => ({
        logged: record.seq,
        text: record.text ?? '',
        ...(record.via ? { via: record.via } : {}),
        ...(record.images !== undefined ? { images: record.images } : {}),
        ...(record.files !== undefined ? { files: record.files } : {}),
        ...(references !== undefined ? { references } : {}),
        ...(typeof record.rpcId === 'string' && record.rpcId !== '' ? { rpcId: record.rpcId } : {}),
        ...(typeof record.messageId === 'string' && record.messageId !== '' ? { messageId: record.messageId } : {}),
        ledgerDispatchSeq: record.seq,
        ...(skipSpeakerIds !== undefined ? { skipSpeakerIds } : {}),
      }))
      if (canJoinRunning) {
        for (const item of batch) {
          running.userIdentities ??= new Set()
          for (const key of deps.roomIdentityKeysOf({ inboxId: item.record.messageId, rpcId: item.record.rpcId })) running.userIdentities.add(key)
          deps.callIn(running, item.speakers, item.note, undefined, {
            ordered: item.invite.ordered === true,
            inviteText: item.record.text ?? '',
            userOriginated: true,
            ledgerDispatchSeq: item.record.seq,
          })
        }
        const activeRuns = [...(roundRuns.get(room.id) ?? [])]
        handedOff = true
        if (activeRuns.length > 0) {
          void Promise.allSettled(activeRuns).finally(() => settleJoinedRecoveryRuns(room, seqs))
        } else {
          settleJoinedRecoveryRuns(room, seqs)
        }
        return batch.length
      }
      if (finalizing.has(room.id) || running !== undefined) {
        const existingLater = laterPosts.get(room.id) ?? []
        const hasAnyIsolated = runningHasIsolated || recoveredPosts.some(deps.postRequiresIsolatedRound) || existingLater.some(deps.postRequiresIsolatedRound)
        if (hasAnyIsolated && (runningHasIsolated || existingLater.length > 0 || recoveredPosts.length > 1)) {
          deps.schedulePendingRoomLedgerRetry(room.id)
          return 0
        }
        laterPosts.set(room.id, [...existingLater, ...recoveredPosts])
        handedOff = true
        return batch.length
      }
      deps.startRound(room, recoveredPosts, agent)
      handedOff = true
      return batch.length
    } finally {
      if (!handedOff) {
        deps.untrackRecoveredDispatches(room.id, seqs)
        if (isRoomAliveForRecovery(room) && pendingRoomLedgerDispatches(room).length > 0) {
          deps.schedulePendingRoomLedgerRetry(room.id)
        }
      }
    }
  }

  async function recoverPendingRoomLedgerDispatchesInner(roomId, agent, { uncheckedReentry = false } = {}) {
    const room = rt.roomOf(roomId)
    if (room === undefined || !isRoomAliveForRecovery(room)) {
      pendingColdRoomReconstructions.delete(roomId)
      deps.clearPendingRoomLedgerRetry(roomId)
      return 0
    }
    const idleAgent = agent ?? ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    const hasDurableSessionReader = typeof ctx.get?.('sessionPersistence')?.open === 'function'
      || typeof ctx.get?.('sessionQuery')?.observeSession === 'function'
    let minBlockedNativeOriginTime
    const noteBlockedNativeOrigin = (t) => {
      if (minBlockedNativeOriginTime === undefined || t < minBlockedNativeOriginTime) {
        minBlockedNativeOriginTime = t
      }
    }
    const idleScan = await scanIdleRoomNativeEvents(room, idleAgent, {
      hasDurableSessionReader,
      noteBlockedNativeOrigin,
      getMinBlockedOrigin: () => minBlockedNativeOriginTime,
    })
    if (idleScan.aborted || !isRoomAliveForRecovery(room)) {
      pendingColdRoomReconstructions.delete(room.id)
      deps.clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    let scannedNativeEvents = idleScan.scannedNativeEvents
    const cachedColdRoomEvidence = idleScan.cachedColdRoomEvidence

    const bookForInitial = bookOf(room.id)
    const recordsLenBeforeInitial = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(bookForInitial)
      ? 0
      : (rt.ledger?.records?.(bookForInitial)?.length ?? 0)
    const initial = pendingRoomLedgerDispatches(room, { includeUnverifiable: true })
    const recordsLenAfterInitial = typeof rt.ledger?.hasBook === 'function' && !rt.ledger.hasBook(bookForInitial)
      ? 0
      : (rt.ledger?.records?.(bookForInitial)?.length ?? 0)
    if (recordsLenAfterInitial > recordsLenBeforeInitial) {
      try { await rt.ledger.written?.(bookForInitial) } catch {}
      if (!isRoomAliveForRecovery(room)) {
        deps.clearPendingRoomLedgerRetry(room.id)
        return 0
      }
    }
    if (initial.length === 0 && !deps.hasUnpersistedRoomSupersedes(room.id)) {
      if (deps.hasPendingRoomLedgerWork(room)) {
        deps.schedulePendingRoomLedgerRetry(room.id)
      } else if (!inFlightRecoveredDispatches.has(room.id)) {
        deps.clearPendingRoomLedgerRetry(room.id)
        return drainIdleLaterPostsForRoom(room, agent)
      }
      return 0
    }

    const currentRoomSid = rt.sessionOfRoom(room)
    const refsBySession = new Map()
    const eventsBySession = new Map()
    const checkedSessions = new Set()
    const unreadableSessions = new Set()
    const permanentlyMissingSessions = new Set()
    const recordSessionRefs = (sid, events, readable) => {
      if (typeof sid !== 'string' || sid === '') return
      if (readable) checkedSessions.add(sid)
      if (Array.isArray(events) && readable) {
        refsBySession.set(sid, deps.collectRoomSessionReferences(events))
        eventsBySession.set(sid, events)
      }
    }
    const primaryRec = await reconcilePrimaryRoomSessionEvidence(room, {
      agent,
      currentRoomSid,
      cachedColdRoomEvidence,
      hasDurableSessionReader,
      noteBlockedNativeOrigin,
      recordSessionRefs,
      permanentlyMissingSessions,
    })
    if (primaryRec.deferred) return 0
    if (primaryRec.scannedNativeEvents) scannedNativeEvents = true
    if (!isRoomAliveForRecovery(room)) {
      deps.clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    const loadedExtra = await loadExtraRefSessionsForRecovery(room, currentRoomSid, {
      hasDurableSessionReader,
      recordSessionRefs,
      unreadableSessions,
      permanentlyMissingSessions,
    })
    if (!loadedExtra || !isRoomAliveForRecovery(room)) {
      deps.clearPendingRoomLedgerRetry(room.id)
      return 0
    }

    const { pruned: prunedLegacy, verifiedModernSeqs } = deps.pruneSettledLegacyColdPendingDispatches(room, eventsBySession)
    if (prunedLegacy > 0) {
      try { await rt.ledger.written?.(bookOf(room.id)) } catch {}
      if (!isRoomAliveForRecovery(room)) {
        deps.clearPendingRoomLedgerRetry(room.id)
        return 0
      }
    }
    const verifiers = buildRecoverySessionVerifiers(room, {
      agent,
      currentRoomSid,
      bookForInitial,
      verifiedModernSeqs,
      refsBySession,
      checkedSessions,
      unreadableSessions,
      permanentlyMissingSessions,
    })
    const rawBeforeMemberCheck = pendingRoomLedgerDispatches(room, { resolveReferences: verifiers.resolveReferences, includeUnverifiable: true })
    const beforeMemberCheck = []
    for (const item of rawBeforeMemberCheck) {
      if (verifiers.isPermanentlyUnverifiablePendingItem(item)) {
        deps.markPermanentlyUnverifiablePendingSeq(room, item.record.seq, verifiers.unverifiableReasonFor(item))
        continue
      }
      deps.clearPermanentlyUnverifiablePendingSeq(room.id, item.record.seq)
      beforeMemberCheck.push(item)
    }
    if (beforeMemberCheck.length === 0) {
      if (deps.hasPendingRoomLedgerWork(room)) {
        deps.schedulePendingRoomLedgerRetry(room.id)
      } else if (!inFlightRecoveredDispatches.has(room.id)) {
        deps.clearPendingRoomLedgerRetry(room.id)
        return drainIdleLaterPostsForRoom(room, agent)
      }
      return 0
    }
    const firstBlockedAt = beforeMemberCheck.findIndex(item => (
      verifiers.isColdRowBlockedByUnreadableSession(item.record)
      || (item.record.hasReferences === true && item.references === undefined)
    ))
    const memberCheckItems = firstBlockedAt === -1 ? beforeMemberCheck : beforeMemberCheck.slice(0, firstBlockedAt)
    const checkedMemberPairs = new Map()
    for (const item of memberCheckItems) {
      checkedMemberPairs.set(item.record.seq, new Set((item.speakers ?? []).map(peer => peer.id)))
    }
    const { marked, claimedBySeq, unknownBySeq, cancelledBySeq } = memberCheckItems.length > 0
      ? await deps.reconcileRoomLedgerWithMemberSessions(room, memberCheckItems)
      : { marked: 0, claimedBySeq: new Map(), unknownBySeq: new Map(), cancelledBySeq: new Map() }
    if (marked > 0) {
      try { await rt.ledger.written?.(bookOf(room.id)) } catch {}
    }
    if (!isRoomAliveForRecovery(room)) {
      deps.clearPendingRoomLedgerRetry(room.id)
      return 0
    }

    const recoveringSeqs = inFlightRecoveredDispatches.get(room.id)
    let pending = pendingRoomLedgerDispatches(room, { resolveReferences: verifiers.resolveReferences, includeInFlight: true })
    const activeBlockingHeads = pending.length > 0
      ? pendingRoomLedgerDispatches(room, { includeInFlight: true, includeActiveSlots: true }).filter(item => Number.isFinite(item.record?.originTime))
      : []
    const liveRoomAgent = agent ?? ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    if (liveRoomAgent?.status === 'running' && pending.length > 0) {
      const claimedRoomSeqs = sessionClaimedSeqs.get(room.id)
      const pendingHandoverSeqs = pendingSessionHandovers.get(room.id)
      for (const item of pending) {
        const seq = item.record.seq
        const nativeInFlight = claimedRoomSeqs?.has(seq) === true
          || (pendingHandoverSeqs !== undefined && [...pendingHandoverSeqs].some(entry => entry.seq === seq))
        if (!nativeInFlight) continue
        let set = claimedBySeq.get(seq)
        if (set === undefined) { set = new Set(); claimedBySeq.set(seq, set) }
        for (const peer of item.speakers) set.add(peer.id)
      }
    }
    if (!scannedNativeEvents && minBlockedNativeOriginTime === undefined && pendingColdRoomReconstructions.has(room.id)) {
      minBlockedNativeOriginTime = -Infinity
    }
    const filtered = pending.length > 0
      ? filterRunnablePendingDispatches(room, pending, {
          activeBlockingHeads,
          recoveringSeqs,
          minBlockedNativeOriginTime,
          checkedMemberPairs,
          claimedBySeq,
          unknownBySeq,
          cancelledBySeq,
          verifiers,
        })
      : { runnable: [], hasMissingReferences: false, hasUnverifiedLegacyColdRow: false, hasUncheckedMemberReceipt: false, hasDeferredInFlightHead: false, hasDeferredNativeHead: false }
    pending = filtered.runnable
    const { hasMissingReferences, hasUnverifiedLegacyColdRow, hasUncheckedMemberReceipt, hasDeferredInFlightHead, hasDeferredNativeHead } = filtered
    if (
      pending.length === 0
      && hasUncheckedMemberReceipt
      && !uncheckedReentry
      && !hasMissingReferences
      && !hasUnverifiedLegacyColdRow
      && !hasDeferredInFlightHead
      && !hasDeferredNativeHead
      && unknownBySeq.size === 0
      && claimedBySeq.size === 0
      && !deps.hasUnpersistedRoomSupersedes(room.id)
      && !failedRoomLedgerHandovers.has(room.id)
      && !pendingColdRoomReconstructions.has(room.id)
    ) {
      return await recoverPendingRoomLedgerDispatchesInner(roomId, agent, { uncheckedReentry: true })
    }
    const hasDeferred = hasMissingReferences || hasUnverifiedLegacyColdRow || hasUncheckedMemberReceipt || hasDeferredInFlightHead || hasDeferredNativeHead || unknownBySeq.size > 0 || claimedBySeq.size > 0 || deps.hasUnpersistedRoomSupersedes(room.id) || failedRoomLedgerHandovers.has(room.id) || pendingColdRoomReconstructions.has(room.id)
    if (hasDeferred) {
      deps.schedulePendingRoomLedgerRetry(room.id)
    } else if (pending.length === 0 && !inFlightRecoveredDispatches.has(room.id)) {
      deps.clearPendingRoomLedgerRetry(room.id)
      return drainIdleLaterPostsForRoom(room, agent)
    }
    if (pending.length === 0) return 0
    if (!hasDeferred) {
      const retryEntry = pendingRoomLedgerRetries.get(room.id)
      if (retryEntry?.timer !== undefined) {
        clearTimeout(retryEntry.timer)
        retryEntry.timer = undefined
      }
    }

    deps.ensureRoomLog(room)
    const running = deps.runningRound(room.id)
    const runningHasIsolated = deps.roundHasReferences(running) || deps.roundHasImages(running)
    const canJoinRunning = running !== undefined && !running.starting && !running.closed && !running.abort?.signal.aborted
    let batch
    if (canJoinRunning) {
      const firstIsolatedAt = pending.findIndex(deps.postRequiresIsolatedRound)
      batch = deps.canRoundAdmitNewUserLine(running)
        ? (firstIsolatedAt === -1 ? pending : pending.slice(0, firstIsolatedAt))
        : []
      if (batch.length > 1 && Number.isFinite(batch[0]?.record?.originTime)) batch = [batch[0]]
    } else {
      batch = deps.splitRoundBatch(pending).batch
      if (batch.length > 1 && Number.isFinite(batch[0]?.record?.originTime)) {
        batch = [batch[0]]
      } else {
        const firstSeqDrop = batch.findIndex((item, idx) => idx > 0
          && Number.isInteger(batch[idx - 1]?.record?.seq)
          && Number.isInteger(item?.record?.seq)
          && batch[idx - 1].record.seq > item.record.seq)
        if (firstSeqDrop > 0) batch = batch.slice(0, firstSeqDrop)
      }
    }
    if (batch.length < pending.length) deps.schedulePendingRoomLedgerRetry(room.id)
    if (batch.length === 0) return 0
    if (running === undefined && !finalizing.has(room.id)) {
      const reconciledLater = reconcileBatchWithLaterPosts(room, batch, pending, agent)
      if (reconciledLater.earlyReturn) return reconciledLater.count
      batch = reconciledLater.batch
    }
    return dispatchRecoveredBatch(room, batch, { agent, liveRoomAgent, running, runningHasIsolated, canJoinRunning })
  }

  async function recoverPendingRoomLedgerDispatches(roomOrId, agent) {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || gs.disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) {
      if (typeof roomOrId === 'string') deps.clearPendingRoomLedgerRetry(roomOrId)
      else if (room !== undefined) deps.clearPendingRoomLedgerRetry(room.id)
      return 0
    }
    const roomId = room.id
    activeRoomLedgerRecoveries.set(roomId, (activeRoomLedgerRecoveries.get(roomId) ?? 0) + 1)
    try {
      return await recoverPendingRoomLedgerDispatchesInner(roomId, agent)
    } finally {
      const next = (activeRoomLedgerRecoveries.get(roomId) ?? 1) - 1
      if (next <= 0) activeRoomLedgerRecoveries.delete(roomId)
      else activeRoomLedgerRecoveries.set(roomId, next)
    }
  }

  const roomIdForAgent = (agent) => {
    const id = agent?.id ?? agent?.session?.id
    if (typeof id !== 'string' || id === '') return undefined
    const direct = rt.roomOf(id)
    if (direct !== undefined) return direct.id
    const past = rt.pastOwners?.get?.(id)
    if (past !== undefined && past.botId === undefined && typeof past.roomId === 'string') return past.roomId
    return undefined
  }

  const effect_3 = () => {
    const off = ctx.on('agent/disposed', ({ agent } = {}) => {
      const roomId = roomIdForAgent(agent)
      if (roomId !== undefined) cleanLiveRoomScans.delete(roomId)
      if (agent?.session !== null && typeof agent?.session === 'object') {
        unhandledTurnScanCache.delete(agent.session)
      }
    })
    return () => {
      try { off?.() } catch { /* already disposed */ }
    }
  }

  const reconstructOrphanedLedgerDispatch = (room, post, agent) => {
    if (room === undefined || post === undefined || gs.disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) return undefined
    const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
    const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
    const identity = { inboxId, rpcId }
    const keys = deps.roomIdentityKeysOf(identity)
    if (keys.length === 0) return undefined
    if (deps.isRoomIdentityCancelled(room, identity)) {
      deps.clearFailedRoomLedgerHandover(room.id, identity)
      return undefined
    }
    if (deps.findMatchingRoomLedgerDispatchRecord(room.id, identity) !== undefined) return undefined
    let inFlight = reconstructingRoomLedger.get(room.id)
    if (inFlight !== undefined && keys.some(key => inFlight.has(key))) return undefined
    if (inFlight === undefined) {
      inFlight = new Set()
      reconstructingRoomLedger.set(room.id, inFlight)
    }
    for (const key of keys) inFlight.add(key)
    const book = bookOf(room.id)
    const rec = deps.appendLine(room, {
      who: 'User',
      text: post.text ?? '',
      ...(Array.isArray(post.images) && post.images.length > 0 ? { images: post.images } : {}),
      ...(Array.isArray(post.files) && post.files.length > 0 ? { files: post.files } : {}),
      ...(post.via ? { via: post.via } : {}),
      ...(rpcId !== undefined ? { rpcId } : {}),
      ...(post.eventSeq !== undefined ? { eventSeq: post.eventSeq } : {}),
      ...(post.eventSession !== undefined ? { eventSession: post.eventSession } : {}),
      ...(inboxId !== undefined ? { messageId: inboxId } : {}),
      dispatch: 'pending',
    })
    deps.noteSessionClaimedSeq(room.id, rec.seq)
    const write = lineWrites.get(deps.lineWriteKey(room, rec.seq)) ?? rt.ledger.written?.(book)
    const task = (async () => {
      try {
        if (write !== undefined) await write
        if (!persistedCheck(book)(rec)) {
          deps.clearSessionClaimedSeq(room.id, rec.seq)
          deps.schedulePendingRoomLedgerRetry(room.id)
          return
        }
        const currentInbox = rt.roomInbox.get(room.id)
        if (Array.isArray(currentInbox) && currentInbox.length > 0) {
          const kept = currentInbox.filter(item => item !== post)
          if (kept.length !== currentInbox.length) {
            if (kept.length > 0) rt.roomInbox.set(room.id, kept)
            else rt.roomInbox.delete(room.id)
          }
        }
        deps.clearFailedRoomLedgerHandover(room.id, identity)
        if (deps.isRoomIdentityCancelled(room, identity)) {
          deps.markRoomLedgerDispatched(room, rec.seq, { all: true, cancelled: true })
          try { await rt.ledger.written?.(book) } catch {}
          return
        }
        const liveSession = agent?.session ?? deps.liveSessionOf(post.eventSession ?? rt.sessionOfRoom(room))
        await deps.supersedeRoomLedgerLine(room, rec, 'session-claimed', liveSession !== undefined ? { session: liveSession } : {})
        if (!gs.disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined) {
          await recoverPendingRoomLedgerDispatches(room, agent)
        }
      } catch (error) {
        deps.clearSessionClaimedSeq(room.id, rec.seq)
        rt.warn?.('ds-bot: reconstructing durable ledger dispatch for %s failed: %s', room.id, error?.message ?? error)
        if (!gs.disposed && !rt.deletingRooms?.has(room.id) && rt.roomOf(room.id) === room && rt.readOnly?.() === undefined) {
          deps.schedulePendingRoomLedgerRetry(room.id)
        }
      } finally {
        const set = reconstructingRoomLedger.get(room.id)
        if (set !== undefined) {
          for (const key of keys) set.delete(key)
          if (set.size === 0) reconstructingRoomLedger.delete(room.id)
        }
      }
    })()
    return task
  }

  const handoffOrphanedRoomInboxLedgerPosts = (roomOrId, { ownerSessionId, agent, returnPromises = false } = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (room === undefined || gs.disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) {
      return returnPromises ? { count: 0, promises: [] } : 0
    }
    const inbox = rt.roomInbox.get(room.id)
    if (!Array.isArray(inbox) || inbox.length === 0) {
      return returnPromises ? { count: 0, promises: [] } : 0
    }
    const book = bookOf(room.id)
    const persisted = persistedCheck(book)
    let released = 0
    const promises = []
    const kept = []
    for (const post of inbox) {
      if (post?.botId !== undefined) {
        kept.push(post)
        continue
      }
      if (
        typeof ownerSessionId === 'string'
        && ownerSessionId !== ''
        && typeof post.eventSession === 'string'
        && post.eventSession !== ''
        && post.eventSession !== ownerSessionId
      ) {
        kept.push(post)
        continue
      }
      const identity = {
        inboxId: typeof post?.messageId === 'string' && post.messageId !== '' ? post.messageId : undefined,
        rpcId: typeof post?.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined,
      }
      if (deps.isRoomIdentityCancelled(room, identity)) {
        deps.clearFailedRoomLedgerHandover(room.id, identity)
        released += 1
        continue
      }
      const matched = deps.findMatchingRoomLedgerDispatchRecord(room.id, identity, persisted)
      // Only release the native queue copy once the ledger dispatch record is durably persisted
      // on disk; if an uncommitted ledger append fails with EIO and rolls back, reconstruct a
      // durable `dispatch: 'pending'` ledger record so both live and cold recovery share one identity.
      if (matched !== undefined && persisted(matched)) {
        deps.clearFailedRoomLedgerHandover(room.id, identity)
        released += 1
        continue
      }
      if (
        matched === undefined
        && deps.hasFailedRoomLedgerHandover(room.id, identity)
        && deps.findInFlightRoomDrain(room.id, identity) === undefined
      ) {
        const task = reconstructOrphanedLedgerDispatch(room, post, agent)
        if (task !== undefined) promises.push(task)
      }
      kept.push(post)
    }
    if (released > 0) {
      if (kept.length > 0) rt.roomInbox.set(room.id, kept)
      else rt.roomInbox.delete(room.id)
      deps.schedulePendingRoomLedgerRetry(room.id)
    }
    const count = released + promises.length
    return returnPromises ? { count, promises } : count
  }

  const onEvent_2 = async ({ agent } = {}) => {
    if (agent === undefined) return
    await rt.load()
    const roomId = roomIdForAgent(agent)
    if (roomId === undefined) {
      const sid = agent.id ?? agent.session?.id
      const owner = typeof sid === 'string' && sid !== ''
        ? (rt.groupOwners.get(sid) ?? rt.pastOwners?.get?.(sid))
        : undefined
      if (owner?.roomId !== undefined && owner?.botId !== undefined) {
        if (deps.pruneCancelledMemberRoomInbox(owner.roomId, owner.botId, agent) > 0) {
          try { await ctx.sessions?.flush?.(agent.session) } catch {}
        }
      }
      return
    }
    cleanLiveRoomScans.delete(roomId)
    const wasStopping = deps.isStoppingRoom(roomId)
    const initialRoom = rt.roomOf(roomId)
    const initialEvents = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : undefined
    const pendingStoppedClaims = initialRoom !== undefined && Array.isArray(initialEvents)
      ? deps.unrestoredAbortedStoppedClaimsIn(initialRoom, initialEvents)
      : []
    const restoredAborted = pendingStoppedClaims.length > 0
      ? await deps.restoreAbortedStoppedRoomClaims(roomId, agent, { events: initialEvents })
      : 0
    const events = restoredAborted > 0 && typeof agent.session?.snapshotEvents === 'function'
      ? agent.session.snapshotEvents()
      : initialEvents
    if (Array.isArray(events)) {
      await deps.reconcileRoomLedgerWithSessionEvents(roomId, events, { session: agent.session })
      const room = rt.roomOf(roomId)
      const roomSidBefore = room !== undefined ? rt.sessionOfRoom(room) : undefined
      const ledgerBefore = room !== undefined ? deps.roomLedgerScanSignature(room.id) : undefined
      let blockedOnCreated = false
      const reconstructedCount = await deps.reconstructOrphanedNativeRoomTurnsFromEvents(roomId, events, {
        session: agent.session,
        onBlockedOriginTime: () => { blockedOnCreated = true },
      })
      if (
        room !== undefined
        && agent.status !== 'running'
        && !wasStopping
        && pendingStoppedClaims.length === 0
        && restoredAborted === 0
        && reconstructedCount === 0
        && !blockedOnCreated
        && !gs.disposed
        && !rt.deletingRooms?.has(room.id)
        && rt.readOnly?.() === undefined
        && !rt.roomActive(room.id)
        && !deps.isStoppingRoom(room.id)
        && !failedRoomLedgerHandovers.has(room.id)
        && !pendingColdRoomReconstructions.has(room.id)
        && rt.roomOf(room.id) === room
        && rt.sessionOfRoom(room) === roomSidBefore
        && ledgerBefore !== undefined
      ) {
        const ledgerAfter = deps.roomLedgerScanSignature(room.id)
        if (
          ledgerAfter.ledgerRef === ledgerBefore.ledgerRef
          && ledgerAfter.ledgerLen === ledgerBefore.ledgerLen
          && ledgerAfter.persistedGen === ledgerBefore.persistedGen
          && ledgerAfter.claimedGen === ledgerBefore.claimedGen
        ) {
          cleanLiveRoomScans.set(room.id, {
            session: deps.asWeakRef(agent.session),
            eventsLen: events.length,
            lastEvent: deps.asWeakRef(events.at(-1)),
            ledgerRef: deps.asWeakRef(ledgerBefore.ledgerRef),
            ledgerLen: ledgerBefore.ledgerLen,
            persistedGen: ledgerBefore.persistedGen,
            claimedGen: ledgerBefore.claimedGen,
          })
        }
      }
    }
    deps.pruneCommittedRoomInbox(roomId, agent)
    await recoverPendingRoomLedgerDispatches(roomId, agent)
    if (restoredAborted > 0 && agent.status === 'idle' && !deps.isStoppingRoom(roomId)) {
      deps.wakePendingRoomAgentInbox(rt.roomOf(roomId), agent)
    }
  }

  const onEvent_3 = (session, event) => {
    const sid = session?.id
    if (typeof sid !== 'string' || sid === '') return
    if (event?.type === 'agent/inbox/spliced' && Array.isArray(event.data?.inserted) && event.data.inserted.length > 0) {
      const room = rt.roomOf(sid)
      const guards = room !== undefined ? activeStopGuards.get(room.id) : undefined
      if (guards !== undefined && guards.size > 0) {
        let anyRestoring = false
        for (const guard of guards) {
          if (guard.restoring) {
            anyRestoring = true
            break
          }
        }
        if (!anyRestoring) {
          for (const msg of event.data.inserted) {
            if (msg?.source?.kind !== 'user') continue
            const keys = deps.roomIdentityKeysOf({ inboxId: msg?.id, rpcId: msg?.source?.rpcId })
            for (const guard of guards) {
              for (const k of keys) guard.postStopKeys.add(k)
            }
          }
        }
      }
      return
    }
    if (event?.type === 'turn/start') {
      sessionTurnSeq.set(sid, (sessionTurnSeq.get(sid) ?? 0) + 1)
      return
    }
    if (event?.type === 'turn/end') {
      strippedPreStepByTurn.delete(sid)
      const room = rt.roomOf(sid)
      if (room !== undefined) {
        const endedTurn = Number.isInteger(event.data?.turn) ? event.data.turn : undefined
        const drains = inFlightRoomDrains.get(room.id)
        if (drains !== undefined) {
          for (const entry of drains) {
            if (entry.state === 'session-won' && !entry.userMessageLanded
              && (endedTurn === undefined || !Number.isInteger(entry.claimedTurn) || endedTurn >= entry.claimedTurn)) {
              entry.sessionAborted = true
            }
          }
        }
        const pendingHandovers = pendingSessionHandovers.get(room.id)
        if (pendingHandovers !== undefined) {
          for (const entry of [...pendingHandovers]) {
            if (endedTurn === undefined || !Number.isInteger(entry.claimedTurn) || endedTurn >= entry.claimedTurn) {
              pendingHandovers.delete(entry)
              deps.clearSessionClaimedSeq(room.id, entry.seq)
            }
          }
          if (pendingHandovers.size === 0) pendingSessionHandovers.delete(room.id)
        }
        handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: sid, agent: ctx.get?.('agents')?.get?.(sid) })
      }
      deps.wakeSessionTurnWaiters(sid)
      return
    }
    if (event?.type !== 'user/message') return
    if (event.data?.source?.kind === SOURCE_KIND && Array.isArray(event.data?.source?.ledgerDispatchSeqs)) {
      const memberRoomId = typeof event.data.source.roomId === 'string' ? event.data.source.roomId : undefined
      const memberRoom = memberRoomId !== undefined ? rt.roomOf(memberRoomId) : undefined
      const seqs = event.data.source.ledgerDispatchSeqs.filter(Number.isInteger)
      if (
        memberRoom !== undefined
        && seqs.length > 0
        && pendingRoomLedgerRetries.has(memberRoom.id)
        && !gs.disposed
        && !rt.deletingRooms?.has(memberRoom.id)
        && rt.readOnly?.() === undefined
      ) {
        const owner = rt.roomOwners?.get?.(sid)
        const memberBotId = owner?.roomId === memberRoom.id
          ? owner.botId
          : Object.entries(memberRoom.sessions ?? {}).find(([, memberSid]) => memberSid === sid)?.[0]
        if (typeof memberBotId === 'string' && memberBotId !== '') {
          void (async () => {
            const liveAgent = ctx.get?.('agents')?.get?.(sid)
            const check = await deps.confirmLiveMemberReceiptsPersisted(memberRoom, memberBotId, seqs, sid, liveAgent)
            if (gs.disposed || rt.deletingRooms?.has(memberRoom.id) || rt.roomOf(memberRoom.id) !== memberRoom || rt.readOnly?.() !== undefined) return
            const records = rt.ledger?.records?.(bookOf(memberRoom.id))
            const { dispatchedAll, dispatchedBots } = deps.dispatchedStateOf(records)
            let marked = false
            for (const seq of check.persistedSeqs) {
              if (
                dispatchedAll?.has(seq) !== true
                && dispatchedBots?.get(seq)?.has(memberBotId) !== true
                && !deps.isRoomLedgerSeqCancelled(memberRoom, seq, memberBotId)
              ) {
                deps.markRoomLedgerDispatched(memberRoom, seq, { botId: memberBotId })
                marked = true
              }
            }
            if (marked) {
              try { await rt.ledger.written?.(bookOf(memberRoom.id)) } catch {}
            }
            if (check.unpersistedSeqs.length > 0) {
              deps.schedulePendingRoomLedgerRetry(memberRoom.id)
            }
          })().catch(error => rt.warn?.('ds-bot: confirming persisted member ledger receipt for %s failed: %s', sid, error?.message ?? error))
        }
      }
      return
    }
    if (event.data?.source?.kind !== 'user') return
    const room = rt.roomOf(sid)
    if (room === undefined) return
    const inboxId = typeof event.data?.id === 'string' && event.data.id !== '' ? event.data.id : undefined
    const rpcId = typeof event.data?.source?.rpcId === 'string' && event.data.source.rpcId.trim() !== ''
      ? event.data.source.rpcId.trim()
      : undefined
    const identity = { inboxId, rpcId }
    const inflight = deps.findInFlightRoomDrain(room.id, identity)
    if (inflight !== undefined && inflight.state !== 'ledger-won') {
      inflight.state = 'session-won'
      inflight.userMessageLanded = true
      deps.noteSessionClaimedSeq(room.id, inflight.seq)
    }
    deps.removePendingSessionHandover(room.id, identity)
    // Defense-in-depth: if no active drain owns writing `supersede` (or the drain already
    // finished/exited), immediately persist `supersede` for any active matching ledger row once
    // the native room `user/message` is confirmed persisted on disk.
    if (inflight === undefined || inflight.state === 'ledger-won') {
      for (const staleRecord of deps.findRawActiveLedgerUserRecords(room.id, identity)) {
        void deps.supersedeRoomLedgerLine(room, staleRecord, 'session-claimed', { session })
      }
    }
    deps.wakeSessionTurnWaiters(sid)
  }

  const onEvent_4 = ({ agent, status } = {}) => {
    if (agent === undefined) return
    const sid = agent.id
    if (typeof sid !== 'string' || sid === '') return
    if (status !== 'running') {
      const roomId = roomIdForAgent(agent)
      const pendingHandovers = roomId !== undefined ? pendingSessionHandovers.get(roomId) : undefined
      if (pendingHandovers !== undefined) {
        const room = rt.roomOf(roomId)
        for (const entry of [...pendingHandovers]) {
          pendingHandovers.delete(entry)
          if (deps.sessionHasRoomUserMessage(agent, entry)) {
            if (room !== undefined && entry.record !== undefined) {
              void deps.supersedeRoomLedgerLine(room, entry.record, 'session-claimed', { session: agent?.session })
            }
          } else {
            deps.clearSessionClaimedSeq(roomId, entry.seq)
          }
        }
        if (pendingHandovers.size === 0) pendingSessionHandovers.delete(roomId)
      }
      if (roomId !== undefined) {
        const room = rt.roomOf(roomId)
        if (room !== undefined) {
          const released = handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: sid, agent })
          if (
            released === 0
            && !gs.disposed
            && !rt.deletingRooms?.has(room.id)
            && rt.readOnly?.() === undefined
            && pendingRoomLedgerDispatches(room).length > 0
          ) {
            deps.schedulePendingRoomLedgerRetry(room.id)
          }
        }
      }
      deps.wakeSessionTurnWaiters(sid)
    }
    if (status !== 'idle') return
    if (!rewakeAfterStrippedPreStep.delete(sid)) return
    deps.wakePendingRoomAgentInbox(roomIdForAgent(agent), agent)
  }

  const onEvent_5 = async (payload, next) => {
    const agent = payload?.agent
    if (agent === undefined || !Array.isArray(payload.messages) || payload.messages.length === 0) {
      return next()
    }
    await rt.load()
    const roomId = roomIdForAgent(agent)
    if (roomId === undefined) return next()

    const isRoomUserMessage = message => message?.source?.kind === 'user'
      && !(typeof message.source?.rpcId === 'string' && message.source.rpcId.startsWith('api:'))
    const strippedIds = new Set()
    const strippedRpcIds = new Set()
    const claimedInFlight = []
    const trackedPreStep = []
    const matchesStripped = (message) => {
      if (message?.source?.kind !== 'user') return false
      if (typeof message.id === 'string' && strippedIds.has(message.id)) return true
      const r = typeof message.source?.rpcId === 'string' ? message.source.rpcId.trim() : ''
      return r !== '' && strippedRpcIds.has(r)
    }
    const armRewakeIfPending = () => {
      deps.pruneCommittedRoomInbox(roomId, agent)
      const hasPending = (agent.inbox?.nextStep?.length ?? 0) > 0 || (agent.inbox?.nextTurn?.length ?? 0) > 0
      if (hasPending) rewakeAfterStrippedPreStep.set(agent.id, true)
    }

    const trackedColdGuards = []
    try {
      while (true) {
        const guards = activeStopGuards.get(roomId)
        if (guards === undefined || guards.size === 0) break
        const pendingCold = []
        for (const guard of guards) {
          if (guard.coldBoundaryReady === undefined) continue
          const hasPreStopCandidate = payload.messages.some((message) => {
            if (message?.source?.kind !== 'user') return false
            const keys = deps.roomIdentityKeysOf({ inboxId: message?.id, rpcId: message?.source?.rpcId })
            return keys.length > 0 && !keys.some(k => guard.postStopKeys.has(k))
          })
          if (hasPreStopCandidate) pendingCold.push(guard)
        }
        if (pendingCold.length === 0) break
        for (const guard of pendingCold) {
          if (!trackedColdGuards.some(item => item.guard === guard)) {
            const stripDone = Promise.withResolvers()
            guard.preStepStripDone.add(stripDone.promise)
            trackedColdGuards.push({ guard, stripDone })
          }
        }
        await Promise.allSettled(pendingCold.map(guard => guard.coldBoundaryReady))
      }

      for (const message of payload.messages) {
        if (message?.source?.kind !== 'user') continue
        const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
        const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
          ? message.source.rpcId.trim()
          : undefined
        if (inboxId === undefined && rpcId === undefined) continue
        if (deps.isRoomIdentityCancelled(roomId, { inboxId, rpcId })) {
          if (inboxId !== undefined) strippedIds.add(inboxId)
          if (rpcId !== undefined) strippedRpcIds.add(rpcId)
          continue
        }
        if (isRoomUserMessage(message) && deps.findRoomLedgerHandover(roomId, { inboxId, rpcId }).persisted === true) {
          if (inboxId !== undefined) strippedIds.add(inboxId)
          if (rpcId !== undefined) strippedRpcIds.add(rpcId)
          continue
        }
        trackedPreStep.push({ inboxId, rpcId })
        if (!isRoomUserMessage(message)) continue
        const inflight = deps.findInFlightRoomDrain(roomId, { inboxId, rpcId })
        if (inflight !== undefined && inflight.state === 'writing') {
          inflight.state = 'session-won'
          inflight.claimedTurn = Number.isInteger(payload.turn) ? payload.turn : undefined
          deps.noteSessionClaimedSeq(roomId, inflight.seq)
          claimedInFlight.push({ inflight, inboxId, rpcId })
        }
      }

      if (strippedIds.size > 0 || strippedRpcIds.size > 0) {
        const strippedKeys = [
          ...[...strippedIds].map(id => `msg:${id}`),
          ...[...strippedRpcIds].map(rid => `rpc:${rid}`),
        ]
        deps.noteStrippedPreStep(agent.id, payload.turn, strippedKeys)
        const remaining = payload.messages.filter(m => !matchesStripped(m))
        if (payload.step === 1 && remaining.length === 0) {
          armRewakeIfPending()
          return { kind: 'enter', messages: [] }
        }
        payload.messages = remaining
      }
    } finally {
      for (const { guard, stripDone } of trackedColdGuards) {
        stripDone.resolve()
        guard.preStepStripDone.delete(stripDone.promise)
      }
    }

    const releaseClaimed = () => {
      for (const { inflight, inboxId, rpcId } of claimedInFlight) {
        if (inflight.state === 'session-won' && !inflight.userMessageLanded && !deps.sessionHasRoomUserMessage(agent, { inboxId, rpcId })) {
          inflight.state = 'writing'
          inflight.sessionAborted = true
          deps.clearSessionClaimedSeq(roomId, inflight.seq)
        }
      }
      if (claimedInFlight.length > 0 && typeof agent.id === 'string' && agent.id !== '') {
        deps.wakeSessionTurnWaiters(agent.id)
      }
    }

    deps.trackInFlightPreStep(roomId, trackedPreStep)
    let decision
    try {
      decision = await next()
    } catch (error) {
      releaseClaimed()
      throw error
    } finally {
      deps.untrackInFlightPreStep(roomId, trackedPreStep)
    }
    if (decision?.kind !== 'enter' || !Array.isArray(decision.messages)) {
      releaseClaimed()
      return decision
    }
    for (const message of decision.messages) {
      if (message?.source?.kind !== 'user') continue
      const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
      const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
        ? message.source.rpcId.trim()
        : undefined
      if (inboxId === undefined && rpcId === undefined) continue
      if (deps.isRoomIdentityCancelled(roomId, { inboxId, rpcId })) {
        if (inboxId !== undefined) strippedIds.add(inboxId)
        if (rpcId !== undefined) strippedRpcIds.add(rpcId)
      }
    }
    if (claimedInFlight.length > 0) {
      let releasedAny = false
      for (const { inflight, inboxId, rpcId } of claimedInFlight) {
        const stillIncluded = decision.messages.some(m => (
          isRoomUserMessage(m)
          && ((inboxId !== undefined && m.id === inboxId)
            || (rpcId !== undefined && typeof m.source?.rpcId === 'string' && m.source.rpcId.trim() === rpcId))
        ))
        if (!stillIncluded && inflight.state === 'session-won' && !inflight.userMessageLanded && !deps.sessionHasRoomUserMessage(agent, { inboxId, rpcId })) {
          inflight.state = 'writing'
          inflight.sessionAborted = true
          deps.clearSessionClaimedSeq(roomId, inflight.seq)
          releasedAny = true
        }
      }
      if (releasedAny && typeof agent.id === 'string' && agent.id !== '') deps.wakeSessionTurnWaiters(agent.id)
    }
    if (strippedIds.size === 0 && strippedRpcIds.size === 0) return decision
    const filtered = decision.messages.filter(m => !matchesStripped(m))
    if (filtered.length === decision.messages.length) return decision
    if (filtered.some(m => m?.source?.kind !== 'runtime-context')) {
      return { ...decision, messages: filtered }
    }
    armRewakeIfPending()
    return { ...decision, messages: [] }
  }

  const onEvent_6 = (options, next) => {
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || options.purpose !== undefined || rt.ownRequest(options)) return next()
    return (async function* relayOrPass() {
      await rt.load()
      const room = rt.roomOf(options.sessionId)
      if (room === undefined) {
        yield* next()
        return
      }
      const opens = message => message.role === 'user'
        && (message.source?.kind === 'user' || message.source?.kind === 'schedule' || (message.source?.kind === SOURCE_KIND && (message.source.role === 'post' || message.source.role === 'kickoff' || message.source.role === 'goal')))
      const latest = [...options.messages].reverse()
        .find(message => message.role === 'assistant' || message.role === 'tool' || opens(message))
      if (latest?.role !== 'user') {
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const declared = new Set((options.tools ?? []).map(tool => tool.name))
      if (!declared.has('group_relay') && !declared.has('run_code')) {
        rt.warn('ds-bot: group %s cannot relay: group_relay is not available in its Session', room.name)
        const text = 'This group could not pass the message on: its relay tool is not available. Restart DS Bot; if it keeps happening, report it.'
        yield { type: 'block-start', index: 0, blockType: 'text' }
        yield { type: 'text-delta', index: 0, text }
        yield { type: 'block-end', index: 0, block: { type: 'text', text } }
        yield { type: 'finish', reason: { kind: 'stop' } }
        return
      }
      const id = `toolu_relay_${randomUUID().replace(/-/g, '')}`
      const roundId = `${Date.now()}-${randomUUID()}`
      const liveAgentCtx = serviceOf(ctx, 'agents')?.get?.(options.sessionId)?.ctx
      const ptcRuntime = (liveAgentCtx ? serviceOf(liveAgentCtx, 'ptcRuntime') : undefined) ?? serviceOf(ctx, 'ptcRuntime')
      const ptcFormat = ptcRuntime?.programFormat ?? 'function-body'
      const relayCode = buildRelayRunCode(roundId, ptcFormat)
      const [name, args] = declared.has('run_code') && !declared.has('group_relay')
        ? ['run_code', JSON.stringify({ description: `Relay the group chat to its Bots (${roundId})`, code: relayCode, timeoutMs: 600_000 })]
        : ['group_relay', JSON.stringify({ roundId })]
      yield { type: 'block-start', index: 0, blockType: 'tool-call' }
      yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: args }
      yield { type: 'block-end', index: 0, block: { type: 'tool-call', id, name, arguments: args } }
      yield { type: 'finish', reason: { kind: 'tool-calls' } }
    })()
  }

  return {
    createPendingLedgerState,
    advancePendingLedgerState,
    getPendingLedgerState,
    pendingRoomLedgerDispatches,
    recoverPendingRoomLedgerDispatchesInner,
    recoverPendingRoomLedgerDispatches,
    roomIdForAgent,
    effect_3,
    reconstructOrphanedLedgerDispatch,
    handoffOrphanedRoomInboxLedgerPosts,
    onEvent_2,
    onEvent_3,
    onEvent_4,
    onEvent_5,
    onEvent_6,
  }
}
