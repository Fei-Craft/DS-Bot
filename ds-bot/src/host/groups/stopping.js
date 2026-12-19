import { ensureSessionInboxFlushed, markSessionInboxDirty } from '../services.js'
import { SOURCE_KIND } from '../constants.js'
import { roomVisible, waitsOnMember } from '../room-message.js'
import { TERMINAL_STATUSES } from './helpers.js'
import { failureLine } from '../turns.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'

export function createGroupStopping({ rt, gs, deps }) {
  const { ctx } = rt
  const {
    activeStopGuards,
    bookOf,
    cleanLiveRoomScans,
    existingDb,
    existingWritableDb,
    explicitCallsByExchange,
    externalInviteExchanges,
    finalizing,
    inFlightPreStepRoomMessages,
    inFlightRecoveredDispatches,
    inFlightRoomDrains,
    inflightDequeuedPosts,
    laterPosts,
    pendingColdRoomReconstructions,
    permanentlyUnverifiablePendingSeqs,
    rewakeAfterStrippedPreStep,
    roomRoundSeq,
    roomStopGen,
    sessionTurnSeq,
    stoppedDequeuedPosts,
    stoppingRoomDepth,
    strippedPreStepByTurn,
    writableDb,
  } = gs
  const {
    enterLate,
    isBotPendingPost,
    leaveLate,
    rememberStoppedRelay,
    settleRoomReports,
    stopRoomReports,
  } = gs.roomReports

  const snapshotMemberStopScope = (room, botId, entryRound) => {
    const sessionId = rt.own(room?.sessions, botId)
    const childIds = sessionId !== undefined ? (rt.descendantSubagentIds?.(sessionId) ?? []) : []
    const liveEntry = sessionId !== undefined ? rt.live.get(sessionId) : undefined
    const turn = liveEntry?.turn
    const since = liveEntry?.since
    const entryRoomRoundSeq = roomRoundSeq.get(room.id) ?? 0
    const entrySessionTurnSeq = sessionId !== undefined ? (sessionTurnSeq.get(sessionId) ?? 0) : 0
    const childIdSet = new Set(childIds.filter(id => typeof id === 'string' && id !== ''))
    const subRunning = sessionId !== undefined && (rt.hasSubagents?.(sessionId) === true || childIdSet.size > 0)
    const taskRunning = rt.hasRoomTasks?.(room.id, botId) === true
    const workIds = new Set(deps.listActiveRoomWorks(room.id, { botId }).map(w => w.workId))
    for (const slot of entryRound?.slots ?? []) {
      if (slot?.id === botId && typeof slot.workId === 'string' && slot.workId !== '') {
        workIds.add(slot.workId)
      }
    }
    const jobIds = new Set(
      sessionId !== undefined
        ? [
          ...(rt.runningJobs?.(sessionId) ?? []),
          ...childIds.flatMap(childId => rt.runningJobs?.(childId) ?? []),
        ]
          .map(job => job?.id)
          .filter(id => typeof id === 'string' && id !== '')
        : [],
    )
    const jobsRunning = jobIds.size > 0
    const approvalIds = new Set(
      sessionId !== undefined
        ? (rt.approvalsView?.() ?? [])
          .filter((item) => {
            const raw = rt.approvalById?.(item.id)
            return raw?.lineageSessionIds?.includes(sessionId) === true
              || item.sessionId === sessionId
              || item.ownerSessionId === sessionId
          })
          .map(item => item.id)
          .filter(id => typeof id === 'string' && id !== '')
        : [],
    )
    const approvalsPending = approvalIds.size > 0 || (sessionId !== undefined && (
      rt.waitsForApproval?.(sessionId) === true
      || childIds.some(childId => rt.waitsForApproval?.(childId) === true)
    ))
    const secretRequestIds = new Set(
      (rt.own(rt.state?.secretRequests, botId) ?? [])
        .filter(r => r?.roomId === room.id && (r.status === 'pending' || r.answerPending === true))
        .map(r => r.id)
        .filter(id => typeof id === 'string' && id !== ''),
    )
    const active = turn !== undefined
      || (sessionId !== undefined && rt.effortReplayTurn?.(sessionId) !== undefined)
      || subRunning
      || taskRunning
      || workIds.size > 0
      || jobsRunning
      || approvalsPending
      || secretRequestIds.size > 0
    return {
      active,
      entryRound,
      entryRoomRoundSeq,
      entrySessionTurnSeq,
      sessionId,
      turn,
      since,
      subRunning,
      childIds: childIdSet,
      taskRunning,
      workIds,
      jobsRunning,
      jobIds,
      approvalsPending,
      approvalIds,
      secretRequestIds,
    }
  }

  async function stopMemberWork(roomId, botId, { wake = true, scope } = {}) {
    await rt.load()
    const room = rt.roomOf(roomId)
    const member = rt.botOf(botId)
    if (room === undefined || member === undefined) return false
    const target = scope ?? snapshotMemberStopScope(room, botId)
    // Direct member stop parks any active goal synchronously at stop entry (matching
    // `stopRoomWork`), so partial failures still park it while post-stop messages wake it.
    const goalParkSave = wake ? rt.goalUserStopped?.(room.id) : undefined
    const sessionId = target.sessionId ?? rt.own(room?.sessions, botId)
    const {
      entryRoomRoundSeq,
      entrySessionTurnSeq,
      turn: targetTurn,
      since: targetSince,
      subRunning,
      childIds: targetChildIds,
      taskRunning,
      workIds: targetWorkIds,
      jobsRunning,
      jobIds: targetJobIds,
      approvalsPending,
      approvalIds: targetApprovalIds,
      secretRequestIds: targetSecretRequestIds,
    } = target
    const turnRunning = targetTurn !== undefined && targetTurn !== rt.effortReplayTurn?.(sessionId)
    const stoppedReplay = sessionId !== undefined && rt.cancelEffortReplay?.(sessionId)
    const hasOpenWork = targetWorkIds.size > 0
    const isSameTargetTurn = () => {
      if (targetTurn === undefined || sessionId === undefined) return false
      const cur = rt.live.get(sessionId)
      if (cur === undefined || cur.turn === undefined) return false
      if (cur.turn !== targetTurn) return false
      if (targetSince !== undefined && cur.since !== undefined && cur.since !== targetSince) return false
      if ((sessionTurnSeq.get(sessionId) ?? 0) > entrySessionTurnSeq) return false
      return true
    }
    const hasNewerTurnOnSession = () => {
      if (sessionId === undefined) return false
      if ((sessionTurnSeq.get(sessionId) ?? 0) > entrySessionTurnSeq) return true
      const cur = rt.live.get(sessionId)
      if (cur === undefined || cur.turn === undefined) return false
      if (targetTurn === undefined) return true
      return cur.turn !== targetTurn || (targetSince !== undefined && cur.since !== undefined && cur.since !== targetSince)
    }
    const isTakenOver = () => (
      hasNewerTurnOnSession()
      || (roomRoundSeq.get(room.id) ?? 0) > entryRoomRoundSeq
      || (scope !== undefined && deps.runningRound(room.id) !== undefined && deps.runningRound(room.id) !== scope.entryRound)
    )
    const closePrivateRequests = () => {
      if (isTakenOver()) {
        if (targetSecretRequestIds.size === 0 && targetWorkIds.size === 0) return false
        return rt.cancelStoppedGroupSecretRequests?.(room.id, botId, {
          includeDirect: targetSecretRequestIds.size > 0,
          requestIds: targetSecretRequestIds,
          workIds: targetWorkIds,
        }) === true
      }
      return rt.cancelStoppedGroupSecretRequests?.(room.id, botId, { includeDirect: true }) === true
    }
    if (!turnRunning && !stoppedReplay && !subRunning && !taskRunning && !hasOpenWork && !jobsRunning && !approvalsPending) {
      const liveMemberSession = sessionId !== undefined ? ctx.get?.('agents')?.get?.(sessionId)?.session : undefined
      if (!closePrivateRequests()) {
        if (sessionId !== undefined) await rt.stopSubagents?.(sessionId, { flushOnly: true })
        if (liveMemberSession !== undefined) {
          await ensureSessionInboxFlushed(ctx, liveMemberSession, {
            markDirty: false,
            label: `cancelled member inbox in ${room.name}`,
          })
        }
        if (goalParkSave !== undefined) await goalParkSave
        return false
      }
      await rt.save()
      if (sessionId !== undefined) await rt.stopSubagents?.(sessionId, { flushOnly: true })
      if (liveMemberSession !== undefined) {
        await ensureSessionInboxFlushed(ctx, liveMemberSession, {
          markDirty: false,
          label: `cancelled member inbox in ${room.name}`,
        })
      }
      if (goalParkSave !== undefined) await goalParkSave
      if (wake) {
        void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: group report settle failed: %s', error))
      }
      return true
    }
    if (!isTakenOver()) deps.clearPresented(room.id, botId)
    let cancelError
    if (sessionId !== undefined) {
      // 1. Stop active parent and subagent turns first so no running turn can spawn
      //    new jobs or approvals mid-cleanup, preserving #2725's ask_back handling.
      //    Re-verify the exact turn identity across `await rt.resolveAgent(sessionId)`
      //    so an older stop never cancels a brand-new post-stop turn reusing `sessionId`.
      if (turnRunning && isSameTargetTurn()) {
        try {
          const agent = await rt.resolveAgent(sessionId)
          if (isSameTargetTurn()) {
            const info = rt.live.get(sessionId)?.info
            if (
              !wake
              && info?.role === 'ask_back'
              && info.coordWorkId !== undefined
              && (scope === undefined || targetWorkIds.has(info.coordWorkId))
            ) {
              writableDb()?.stopWork(info.coordWorkId, { reason: 'Stopped in group' })
            }
            const inboxBefore = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
            agent.cancel({ kind: 'user' })
            const inboxAfter = (agent.inbox?.nextStep?.length ?? 0) + (agent.inbox?.nextTurn?.length ?? 0)
            if (inboxBefore > 0 && inboxAfter < inboxBefore) {
              markSessionInboxDirty(agent.session)
            }
            if (wake && info?.role === 'ask_back') await abortRoomClarification(sessionId, info)
          }
        } catch (error) {
          cancelError = error
        }
      }
      if (!isTakenOver()) {
        await rt.stopSubagents?.(sessionId)
      } else if (targetChildIds.size > 0) {
        await rt.stopSubagents?.(sessionId, { childIds: targetChildIds })
      }
      // 2. Kill running background shell jobs, clean queued `tool-jobs` inbox notices,
      //    and cancel pending approvals for the member's session lineage. Once a newer turn
      //    or round has started (even if it already ended), restrict cleanup strictly to
      //    exact pre-stop IDs so post-stop background jobs/approvals/subagents survive.
      if (!isTakenOver()) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group')
      } else if (targetJobIds.size > 0) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group', { jobIds: targetJobIds })
      }
      if (!isTakenOver()) {
        rt.cancelApprovals?.(sessionId)
      } else if (targetApprovalIds.size > 0) {
        rt.cancelApprovals?.(sessionId, { approvalIds: targetApprovalIds })
      }
    }
    if (taskRunning && !isTakenOver()) await rt.stopMemberRoomTasks?.(roomId, botId, 'stopped in group')
    if (sessionId !== undefined) {
      // 3. Final sweep for any job/approval/tool-jobs notice that raced in across awaits.
      if (!isTakenOver()) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group')
      } else if (targetJobIds.size > 0) {
        await rt.stopSessionJobs?.(sessionId, 'stopped in group', { jobIds: targetJobIds })
      }
      if (!isTakenOver()) {
        rt.cancelApprovals?.(sessionId)
      } else if (targetApprovalIds.size > 0) {
        rt.cancelApprovals?.(sessionId, { approvalIds: targetApprovalIds })
      }
    }
    if (cancelError !== undefined) throw cancelError
    await stoppedReplay
    const takenOverByNewTurn = isTakenOver()
    if (!takenOverByNewTurn) {
      rt.goalTaskReset?.(roomId, botId, 'Stopped by the user', { keepIdle: true })
      rt.blockTasks?.(roomId, botId, { cause: 'stopped' })
    }
    if (wake) {
      const closedPrivate = closePrivateRequests()
      if (!takenOverByNewTurn) {
        const { usedFirstPost } = await deps.exitMemberRoomCalls(room, botId, {
          member,
          outcome: 'stopped',
          firstPost: () => ({ text: '', extra: { late: true, stopped: true } }),
        })
        if (!usedFirstPost) {
          deps.say(room, { who: member.name, botId: member.id, kind: 'stopped', text: '' })
          await rt.save()
        }
      } else if (closedPrivate) {
        await rt.save()
      }
    } else {
      const handle = writableDb()
      if (handle !== null && targetWorkIds.size > 0) {
        for (const work of deps.listActiveRoomWorks(room.id, { botId })) {
          if (!targetWorkIds.has(work.workId)) continue
          handle.stopWork(work.workId, { reason: 'Stopped in group' })
        }
      }
      const closedPrivate = closePrivateRequests()
      if (!takenOverByNewTurn) {
        deps.say(room, { who: member.name, botId: member.id, kind: 'stopped', text: '' })
        await rt.save()
      } else if (closedPrivate) {
        await rt.save()
      }
    }
    const liveMemberSession = sessionId !== undefined ? ctx.get?.('agents')?.get?.(sessionId)?.session : undefined
    if (liveMemberSession !== undefined) {
      await ensureSessionInboxFlushed(ctx, liveMemberSession, {
        markDirty: false,
        label: `cancelled member inbox in ${room.name}`,
      })
    }
    if (goalParkSave !== undefined) await goalParkSave
    if (wake) {
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: group report settle failed: %s', error))
    }
    return true
  }

  async function cancelRoomQueues(room, { bumpGen = true, stopGenLimit, skipMemberFlushIds } = {}) {
    if (bumpGen) deps.bumpRoomStopGen(room.id)
    const isFreshPostStopBotPost = (post) => (
      Number.isInteger(stopGenLimit)
      && Number.isInteger(post?.stopGen)
      && post.stopGen >= stopGenLimit
    )
    const cancelPending = (list) => {
      const kept = []
      for (const post of list) {
        if (isBotPendingPost(post) && !isFreshPostStopBotPost(post)) {
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
          stoppedDequeuedPosts.add(post)
        } else {
          kept.push(post)
        }
      }
      return kept
    }
    const keptLater = cancelPending(laterPosts.get(room.id) ?? [])
    if (keptLater.length > 0) laterPosts.set(room.id, keptLater)
    else laterPosts.delete(room.id)
    const keptInbox = cancelPending(rt.roomInbox.get(room.id) ?? [])
    if (keptInbox.length > 0) rt.roomInbox.set(room.id, keptInbox)
    else rt.roomInbox.delete(room.id)
    for (const byRoom of inflightDequeuedPosts.values()) {
      const list = byRoom.get(room.id)
      if (!Array.isArray(list) || list.length === 0) continue
      for (const post of list) {
        if (isBotPendingPost(post) && !isFreshPostStopBotPost(post)) {
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
          stoppedDequeuedPosts.add(post)
        }
      }
    }
    let roomAgent
    try {
      roomAgent = await rt.resolveAgent(rt.sessionOfRoom(room))
    } catch {}
    if (roomAgent === undefined) {
      roomAgent = ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    }
    let roomInboxChanged = false
    if (typeof roomAgent?.inbox?.remove === 'function') {
      for (const lane of [roomAgent.inbox.nextStep, roomAgent.inbox.nextTurn]) {
        for (const message of Array.from(lane ?? [])) {
          const src = message?.source
          if (isFreshPostStopBotPost(src)) continue
          const cancelable = src?.kind === SOURCE_KIND
            && ((src.role === 'post' && src.stopped !== true) || (src.role === 'goal' && src.goal !== 'draft'))
          if (!cancelable) continue
          rememberStoppedRelay(src.exchangeId)
          rememberStoppedRelay(src.reportId)
          if (roomAgent.inbox.remove(message.id) !== false) roomInboxChanged = true
        }
      }
      if (deps.pruneCommittedRoomInbox(room, roomAgent) > 0) roomInboxChanged = true
    }
    const flushErrors = []
    if (roomAgent?.session !== undefined) {
      try {
        await ensureSessionInboxFlushed(ctx, roomAgent.session, {
          markDirty: roomInboxChanged,
          label: `cancelled room relays in ${room.name}`,
        })
      } catch (error) {
        flushErrors.push(error)
      }
    }
    const liveAgents = ctx.get?.('agents')
    if (typeof liveAgents?.get === 'function') {
      for (const botId of room.members ?? []) {
        for (const sid of deps.memberSessionIdsForRoom(room, botId)) {
          const liveMember = liveAgents.get(sid)
          if (liveMember === undefined) continue
          const prunedMember = deps.pruneCancelledMemberRoomInbox(room.id, botId, liveMember) > 0
          if (!skipMemberFlushIds?.has(botId)) {
            try {
              await rt.stopSubagents?.(sid, { flushOnly: true })
            } catch (error) {
              flushErrors.push(error)
            }
          }
          if (liveMember.session !== undefined && (prunedMember || !skipMemberFlushIds?.has(botId))) {
            try {
              await ensureSessionInboxFlushed(ctx, liveMember.session, {
                markDirty: prunedMember,
                label: `cancelled member inbox in ${room.name}`,
              })
            } catch (error) {
              flushErrors.push(error)
            }
          }
        }
      }
    }
    if (flushErrors.length > 0) throw flushErrors[0]
  }

  async function stopOtherRoomWork(roomId, keepBotId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const running = deps.runningRound(room.id)
    let cancelledLedger = false
    if (running !== undefined && Array.isArray(running.slots)) {
      for (const slot of running.slots) {
        if (slot.id === keepBotId || slot.status !== 'waiting') continue
        slot.status = 'cancelled'
        if (slot.ledgerDispatchSeqs?.size > 0) cancelledLedger = true
        deps.markSlotLedgerDispatched(room, slot, { cancelled: true })
        if (slot.workId !== undefined) writableDb()?.stopWork(slot.workId, { reason: 'Stopped other room work' })
      }
      running.nudge?.()
    }
    const others = room.members.filter(id => id !== keepBotId)
    const results = await Promise.allSettled(others.map(id => stopMemberWork(room.id, id, { wake: false })))
    let stopped = false
    for (const result of results) {
      if (result.status === 'fulfilled') {
        if (result.value === true) stopped = true
      } else {
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, result.reason)
      }
    }
    try {
      await cancelRoomQueues(room)
    } catch (error) {
      rt.warn('ds-bot: flushing cancelled room queues in %s failed: %s', room.name, error)
    }
    if (cancelledLedger) {
      try { await rt.ledger.written?.(bookOf(room.id)) } catch {}
    }
    return stopped
  }

  const cancelAllPendingRoomLedgerDispatches = (
    room,
    { extraRoomEvents, cancelWrites, scope, excludeKeys, coldOnly = false, targetRound, hasTargetRound = false } = {},
  ) => {
    if (room === undefined) return 0
    pendingColdRoomReconstructions.delete(room.id)
    if (scope === undefined && excludeKeys === undefined && !coldOnly) {
      permanentlyUnverifiablePendingSeqs.delete(room.id)
    }
    const book = bookOf(room.id)
    const hasBook = typeof rt.ledger?.hasBook !== 'function' || rt.ledger.hasBook(book)
    const records = hasBook ? (rt.ledger?.records?.(book) ?? []) : []
    const needsSeqLookup = scope !== undefined || excludeKeys !== undefined
    const recordsBySeq = needsSeqLookup
      ? new Map(records.filter(r => r !== null && typeof r === 'object' && r.event === undefined && Number.isInteger(r.seq)).map(r => [r.seq, r]))
      : undefined
    const isExcludedIdentity = (identity) => (
      excludeKeys !== undefined && deps.roomIdentityKeysOf(identity).some(k => excludeKeys.has(k))
    )
    const inIdentityScope = (identity) => {
      if (isExcludedIdentity(identity)) return false
      if (scope === undefined) return true
      return deps.roomIdentityKeysOf(identity).some(k => scope.keys.has(k))
    }
    const inSeqScope = (seq, meta) => {
      if (meta !== undefined && isExcludedIdentity(meta)) return false
      const rec = recordsBySeq?.get(seq)
      if (rec !== undefined && isExcludedIdentity({ inboxId: rec.messageId, rpcId: rec.rpcId })) return false
      if (scope === undefined) return true
      if (scope.seqs.has(seq)) return true
      if (meta !== undefined && inIdentityScope(meta)) return true
      if (rec !== undefined && inIdentityScope({ inboxId: rec.messageId, rpcId: rec.rpcId })) return true
      return false
    }
    const { dispatchedAll } = deps.dispatchedStateOf(records)
    const toCancel = new Set()
    const seqMeta = new Map()
    const noteSeqMeta = (seq, { inboxId, rpcId } = {}) => {
      if (!Number.isInteger(seq)) return
      const existing = seqMeta.get(seq) ?? {}
      const nextRpc = existing.rpcId ?? (typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim() : undefined)
      const nextMsg = existing.messageId ?? (typeof inboxId === 'string' && inboxId.trim() !== '' ? inboxId.trim() : undefined)
      if (nextRpc !== undefined || nextMsg !== undefined) seqMeta.set(seq, { rpcId: nextRpc, messageId: nextMsg })
    }
    const collectSeq = (seq, meta) => {
      if (!Number.isInteger(seq)) return
      if (!inSeqScope(seq, meta)) return
      if (meta !== undefined) noteSeqMeta(seq, meta)
      if (dispatchedAll?.has(seq) === true) return
      toCancel.add(seq)
    }
    const postLedgerSeqOf = (post) => {
      if (Number.isInteger(post?.ledgerDispatchSeq)) return post.ledgerDispatchSeq
      if (post?.botId !== undefined) return undefined
      return deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: post?.messageId, rpcId: post?.rpcId })?.seq
    }
    for (const record of records) {
      if (
        record === null
        || typeof record !== 'object'
        || record.kind !== undefined
        || record.botId !== undefined
        || record.session === true
        || record.event !== undefined
        || record.dispatch !== 'pending'
        || !Number.isInteger(record.seq)
      ) continue
      collectSeq(record.seq, { inboxId: record.messageId, rpcId: record.rpcId })
    }
    const activeRound = hasTargetRound ? targetRound : deps.runningRound(room.id)
    if (activeRound !== undefined && Array.isArray(activeRound.slots)) {
      for (const slot of activeRound.slots) {
        if (scope === undefined && slot.status === 'waiting') slot.status = 'cancelled'
        if (slot.ledgerDispatchSeqs instanceof Set) {
          for (const seq of slot.ledgerDispatchSeqs) collectSeq(seq)
        }
      }
    }
    const toCancelIdentities = new Map()
    const collectIdentityCancel = ({ inboxId, rpcId } = {}) => {
      const trimmedRpc = typeof rpcId === 'string' && rpcId.trim() !== '' ? rpcId.trim() : undefined
      const trimmedMsg = typeof inboxId === 'string' && inboxId.trim() !== '' ? inboxId.trim() : undefined
      if (trimmedRpc === undefined && trimmedMsg === undefined) return
      if (!inIdentityScope({ inboxId: trimmedMsg, rpcId: trimmedRpc })) return
      deps.clearFailedRoomLedgerHandover(room.id, { inboxId: trimmedMsg, rpcId: trimmedRpc })
      if (deps.isRoomIdentityCancelled(room, { inboxId: trimmedMsg, rpcId: trimmedRpc })) return
      const key = trimmedRpc !== undefined ? `rpc:${trimmedRpc}` : `msg:${trimmedMsg}`
      if (!toCancelIdentities.has(key)) toCancelIdentities.set(key, { inboxId: trimmedMsg, rpcId: trimmedRpc })
    }
    const drains = inFlightRoomDrains.get(room.id)
    if (drains !== undefined) {
      for (const entry of drains) {
        if (Number.isInteger(entry.seq)) collectSeq(entry.seq, { inboxId: entry.inboxId, rpcId: entry.rpcId })
        else collectIdentityCancel({ inboxId: entry.inboxId, rpcId: entry.rpcId })
      }
    }
    const recovering = inFlightRecoveredDispatches.get(room.id)
    if (recovering !== undefined) {
      for (const seq of recovering) collectSeq(seq)
    }
    const collectUserPostCancel = (post) => {
      if (post === null || typeof post !== 'object') return
      const seq = postLedgerSeqOf(post)
      if (Number.isInteger(seq)) {
        collectSeq(seq, { inboxId: post.messageId, rpcId: post.rpcId })
        return
      }
      if (post.botId !== undefined) return
      collectIdentityCancel({ inboxId: post.messageId, rpcId: post.rpcId })
    }
    for (const list of [laterPosts.get(room.id), rt.roomInbox.get(room.id)]) {
      for (const post of list ?? []) collectUserPostCancel(post)
    }
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const post of byRoom.get(room.id) ?? []) collectUserPostCancel(post)
    }
    const liveRoomAgent = coldOnly ? undefined : ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
    if (liveRoomAgent?.inbox !== undefined) {
      for (const laneName of ['nextStep', 'nextTurn']) {
        for (const message of Array.from(liveRoomAgent.inbox[laneName] ?? [])) {
          if (message?.source?.kind !== 'user') continue
          const inboxId = typeof message.id === 'string' && message.id !== '' ? message.id : undefined
          const rpcId = typeof message.source?.rpcId === 'string' && message.source.rpcId.trim() !== ''
            ? message.source.rpcId.trim()
            : undefined
          if (inboxId === undefined && rpcId === undefined) continue
          const matchedSeq = deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
          if (Number.isInteger(matchedSeq)) collectSeq(matchedSeq, { inboxId, rpcId })
          else collectIdentityCancel({ inboxId, rpcId })
        }
      }
    }
    const preStepSet = coldOnly ? undefined : inFlightPreStepRoomMessages.get(room.id)
    if (preStepSet !== undefined) {
      for (const { inboxId, rpcId } of preStepSet) {
        const matchedSeq = deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
        if (Number.isInteger(matchedSeq)) collectSeq(matchedSeq, { inboxId, rpcId })
        else collectIdentityCancel({ inboxId, rpcId })
      }
    }
    // Also cancel any live room-session user turn whose original ledger append rolled back
    // (no ledger row in `records` and no `tool/call` / `assistant/message` yet), as well as
    // any confirmed user message still pending in or already claimed from DSH's native inbox
    // before its `user/message` event lands.
    const liveRoomSession = coldOnly ? undefined : deps.liveSessionOf(rt.sessionOfRoom(room))
    const sessionEvents = typeof liveRoomSession?.snapshotEvents === 'function'
      ? liveRoomSession.snapshotEvents()
      : (Array.isArray(extraRoomEvents) ? extraRoomEvents : undefined)
    if (Array.isArray(sessionEvents) && sessionEvents.length > 0) {
      for (const { inboxId, rpcId } of [
        ...deps.collectUnlandedSessionInboxUserMessages(sessionEvents),
        ...deps.collectAbortedStoppedUnlandedRoomClaims(sessionEvents),
      ]) {
        const matchedSeq = deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })?.seq
        if (Number.isInteger(matchedSeq)) collectSeq(matchedSeq, { inboxId, rpcId })
        else if (!deps.isAsyncRelayCoveredByCompletedRound(records, { rpcId, inboxId })) collectIdentityCancel({ inboxId, rpcId })
      }
      const roomSid = rt.sessionOfRoom(room)
      const historySummary = deps.summarizeRoomLedgerHistory(room, records)
      const legacyUserEvents = deps.collectLegacyUserEventSeqs(book, records)
      const ledgerIndex = deps.indexRoomLedgerForLegacy(records)
      const unhandled = deps.collectUnhandledNativeRoomTurns(sessionEvents, { includeOpenTurn: true, includeAsyncRelayed: true })
      const legacyFloor = deps.computeLegacySettledEventFloor(unhandled, room, records, historySummary, roomSid, legacyUserEvents, ledgerIndex)
      for (let idx = 0; idx < unhandled.length; idx += 1) {
        const turn = unhandled[idx]
        const { ev, rpcId, inboxId, asyncRelay, relayAnchor, relayFrom } = turn
        if (deps.hasLegacyUserEvent(legacyUserEvents, roomSid, ev?.seq)) continue
        if (deps.isTurnSettledBeforeLegacyFloor(turn, idx, legacyFloor, historySummary)) continue
        if (asyncRelay === true) {
          const query = { rpcId, inboxId, relayAnchor, relayFrom, eventSeq: ev?.seq, eventSession: roomSid, ledgerIndex }
          if (deps.isAsyncRelayCoveredByCompletedRound(records, query) || deps.isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, historySummary, query)) continue
        }
        const hasRow = records.some(rec => (
          rec !== null
          && typeof rec === 'object'
          && rec.event === undefined
          && rec.session !== true
          && ((rpcId !== '' && typeof rec.rpcId === 'string' && rec.rpcId.trim() === rpcId)
            || (inboxId !== '' && typeof rec.messageId === 'string' && rec.messageId.trim() === inboxId))
        ))
        if (!hasRow) collectIdentityCancel({ inboxId, rpcId })
      }
    }
    let cancelled = 0
    for (const seq of toCancel) {
      const meta = seqMeta.get(seq)
      deps.markRoomLedgerDispatched(room, seq, { all: true, cancelled: true, ...meta })
      const w = rt.ledger.written?.(book)
      if (w !== undefined) {
        w.catch(() => {})
        cancelWrites?.push({ write: w, seq, ...(meta?.inboxId !== undefined ? { inboxId: meta.inboxId } : {}), ...(meta?.rpcId !== undefined ? { rpcId: meta.rpcId } : {}) })
      }
      cancelled += 1
    }
    if (toCancelIdentities.size > 0 && typeof rt.ledger?.append === 'function') {
      for (const { inboxId, rpcId } of toCancelIdentities.values()) {
        rt.ledger.append(book, {
          event: 'dispatched',
          all: true,
          cancelled: true,
          ...(rpcId !== undefined ? { rpcId } : {}),
          ...(inboxId !== undefined ? { messageId: inboxId } : {}),
          time: Date.now(),
        })
        const w = rt.ledger.written?.(book)
        if (w !== undefined) {
          w.catch(() => {})
          cancelWrites?.push({ write: w, inboxId, rpcId })
        }
        cancelled += 1
      }
    }
    if (toCancel.size > 0) {
      deps.untrackRecoveredDispatches(room.id, [...toCancel])
      for (const seq of toCancel) deps.clearPermanentlyUnverifiablePendingSeq(room.id, seq)
    }
    const stripCancelledLedgerPosts = list => list.filter((post) => {
      const seq = postLedgerSeqOf(post)
      if (Number.isInteger(seq) && (toCancel.has(seq) || dispatchedAll?.has(seq) === true)) return false
      if (post?.botId === undefined) {
        const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
        const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
        if (deps.isRoomIdentityCancelled(room, { inboxId, rpcId })) return false
      }
      return true
    })
    const currentLater = laterPosts.get(room.id)
    if (currentLater !== undefined) {
      const kept = stripCancelledLedgerPosts(currentLater)
      if (kept.length > 0) laterPosts.set(room.id, kept)
      else laterPosts.delete(room.id)
    }
    const currentInbox = rt.roomInbox.get(room.id)
    if (currentInbox !== undefined) {
      const kept = stripCancelledLedgerPosts(currentInbox)
      if (kept.length > 0) rt.roomInbox.set(room.id, kept)
      else rt.roomInbox.delete(room.id)
    }
    return cancelled
  }

  const isStoppingRoom = roomId => (stoppingRoomDepth.get(roomId) ?? 0) > 0

  const noteStrippedPreStep = (sid, turn, keys) => {
    if (typeof sid !== 'string' || sid === '' || !Number.isInteger(turn) || keys.length === 0) return
    let entry = strippedPreStepByTurn.get(sid)
    if (entry === undefined || entry.turn !== turn) {
      entry = { turn, keys: new Set() }
      strippedPreStepByTurn.set(sid, entry)
    }
    for (const k of keys) entry.keys.add(k)
  }

  const isStrippedInPreStepTurn = (sid, turn, identity) => {
    if (typeof sid !== 'string' || sid === '') return false
    const entry = strippedPreStepByTurn.get(sid)
    if (entry === undefined) return false
    if (Number.isInteger(turn) && entry.turn !== turn) return false
    return deps.roomIdentityKeysOf(identity).some(k => entry.keys.has(k))
  }

  const prependRoomClaimEntries = (roomAgent, entries) => {
    if (typeof roomAgent?.inbox?.prepend !== 'function' || !Array.isArray(entries) || entries.length === 0) {
      return { restored: false, restoredUsers: 0, expectedUsers: 0 }
    }
    const existingPendingIds = new Set([
      ...(roomAgent.inbox.nextStep ?? []).map(m => m?.id),
      ...(roomAgent.inbox.nextTurn ?? []).map(m => m?.id),
    ].filter(Boolean))
    let restoredUsers = 0
    let expectedUsers = 0
    for (const entry of [...entries].reverse()) {
      if (entry?.message === undefined) continue
      expectedUsers += 1
      const lane = entry.target === 'next-step' ? 'next-step' : 'next-turn'
      const bundle = [entry.message, ...(entry.companionMessages ?? [])]
      let userAvailable = entry.message.id !== undefined && existingPendingIds.has(entry.message.id)
      for (const msg of [...bundle].reverse()) {
        if (msg === undefined) continue
        if (msg.id !== undefined && existingPendingIds.has(msg.id)) continue
        roomAgent.inbox.prepend(lane, msg)
        if (msg.id !== undefined) existingPendingIds.add(msg.id)
        if (msg === entry.message) userAvailable = true
      }
      if (userAvailable) restoredUsers += 1
    }
    return {
      restored: restoredUsers === expectedUsers && expectedUsers === entries.length,
      restoredUsers,
      expectedUsers,
    }
  }

  const unrestoredAbortedStoppedClaimsIn = (room, events) => {
    if (room === undefined || !Array.isArray(events) || events.length === 0) return []
    const aborted = deps.collectAbortedStoppedUnlandedRoomClaims(events)
    if (aborted.length === 0) return []
    return aborted.filter((entry) => {
      if (deps.isRoomIdentityCancelPersisted(room, entry)) return false
      if (deps.findRoomLedgerHandover(room.id, entry).persisted === true) return false
      if (deps.eventsHaveRoomNativeUserMessage(events, entry)) return false
      return true
    })
  }

  const restoreAbortedStoppedRoomClaims = async (roomOrId, roomAgent, { events } = {}) => {
    const room = typeof roomOrId === 'string' ? rt.roomOf(roomOrId) : roomOrId
    if (
      room === undefined
      || roomAgent === undefined
      || gs.disposed
      || rt.deletingRooms?.has(room.id)
      || rt.roomOf(room.id) !== room
      || rt.readOnly?.() !== undefined
      || isStoppingRoom(room.id)
      || (!Array.isArray(events) && typeof roomAgent.session?.snapshotEvents !== 'function')
    ) return 0
    const toRestore = unrestoredAbortedStoppedClaimsIn(room, Array.isArray(events) ? events : roomAgent.session.snapshotEvents())
    if (toRestore.length === 0) return 0
    const { restoredUsers } = prependRoomClaimEntries(roomAgent, toRestore)
    if (restoredUsers === 0) return 0
    if (roomAgent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
      try {
        const flushed = await ctx.sessions.flush(roomAgent.session)
        if (flushed === false) {
          deps.schedulePendingRoomLedgerRetry(room.id)
        }
      } catch (error) {
        rt.warn?.('ds-bot: flushing restored stopped-aborted room claims in %s failed: %s', room.name, error?.message ?? error)
        deps.schedulePendingRoomLedgerRetry(room.id)
      }
    }
    return restoredUsers
  }

  const wakePendingRoomAgentInbox = (roomOrId, roomAgent) => {
    if (roomAgent === undefined || gs.disposed || rt.readOnly?.() !== undefined) return
    if (roomOrId !== undefined) deps.pruneCommittedRoomInbox(roomOrId, roomAgent)
    const nextTurn = roomAgent.inbox?.nextTurn ?? []
    const nextStep = roomAgent.inbox?.nextStep ?? []
    const target = nextTurn.length > 0 ? 'next-turn' : (nextStep.length > 0 ? 'next-step' : undefined)
    const tail = target === 'next-turn' ? nextTurn.at(-1) : (target === 'next-step' ? nextStep.at(-1) : undefined)
    if (tail !== undefined && typeof roomAgent.send === 'function' && roomAgent.inbox?.remove?.(tail.id) === true) {
      roomAgent.send(tail, target, true)
    }
  }

  function isCancelEntryPersistedFor(room, entry) {
    return Number.isInteger(entry.seq)
      ? deps.isRoomLedgerSeqCancelPersisted(room, entry.seq)
      : deps.isRoomIdentityCancelPersisted(room, { inboxId: entry.inboxId, rpcId: entry.rpcId })
  }

  async function settleCancelWritesFor(room, entries) {
    if (entries.length === 0) return []
    const settled = await Promise.allSettled(entries.map(entry => entry.write))
    const unresolved = []
    for (let i = 0; i < entries.length; i += 1) {
      if (settled[i].status === 'rejected' && !isCancelEntryPersistedFor(room, entries[i])) {
        unresolved.push({ entry: entries[i], reason: settled[i].reason })
      }
    }
    return unresolved
  }

  async function settleAndRetryRoomCancelEntries(room, entries) {
    if (entries.length === 0) return { unresolved: [], extraCancelled: 0 }
    const unresolved = await settleCancelWritesFor(room, entries)
    if (unresolved.length === 0) return { unresolved: [], extraCancelled: 0 }
    const retryWrites = []
    const book = bookOf(room.id)
    let extraCancelled = 0
    for (const { entry } of unresolved) {
      if (isCancelEntryPersistedFor(room, entry)) continue
      if (Number.isInteger(entry.seq)) {
        deps.markRoomLedgerDispatched(room, entry.seq, {
          all: true,
          cancelled: true,
          ...(entry.inboxId !== undefined ? { messageId: entry.inboxId } : {}),
          ...(entry.rpcId !== undefined ? { rpcId: entry.rpcId } : {}),
        })
        const w = rt.ledger.written?.(book)
        if (w !== undefined) {
          w.catch(() => {})
          retryWrites.push({ write: w, seq: entry.seq, inboxId: entry.inboxId, rpcId: entry.rpcId })
        }
        extraCancelled += 1
      } else if ((entry.inboxId !== undefined || entry.rpcId !== undefined) && typeof rt.ledger?.append === 'function') {
        rt.ledger.append(book, {
          event: 'dispatched',
          all: true,
          cancelled: true,
          ...(entry.rpcId !== undefined ? { rpcId: entry.rpcId } : {}),
          ...(entry.inboxId !== undefined ? { messageId: entry.inboxId } : {}),
          time: Date.now(),
        })
        const w = rt.ledger.written?.(book)
        if (w !== undefined) {
          w.catch(() => {})
          retryWrites.push({ write: w, inboxId: entry.inboxId, rpcId: entry.rpcId })
        }
        extraCancelled += 1
      }
    }
    const retryUnresolved = await settleCancelWritesFor(room, retryWrites)
    const stillUnresolved = unresolved.filter(({ entry }) => !isCancelEntryPersistedFor(room, entry))
    return {
      unresolved: retryUnresolved.length > 0 ? retryUnresolved : stillUnresolved,
      extraCancelled,
    }
  }

  async function resolveColdStopBoundary(room, { roomSid, entryRound, stopGuard, hadPendingColdReconstruction, failures, releaseColdBoundary }) {
    let coldRoomEvents
    const settledColdCancelEntries = []
    const failedColdCancelKeys = new Set()
    const failedColdCancelSeqs = new Set()
    let extraCancelled = 0
    try {
      const evidence = await rt.readSessionEvidence(roomSid, AbortSignal.timeout(2_000), { preferPersisted: true })
      if (evidence?.status === 'ok' && Array.isArray(evidence.events)) {
        coldRoomEvents = evidence.events
      } else if (hadPendingColdReconstruction && evidence?.status === 'error') {
        failures.push(evidence.error instanceof Error ? evidence.error : new Error(String(evidence.error ?? 'room session evidence unreadable')))
      }
    } catch (error) {
      if (hadPendingColdReconstruction) failures.push(error)
    }
    if (Array.isArray(coldRoomEvents) && coldRoomEvents.length > 0) {
      const coldCancelWrites = []
      extraCancelled += cancelAllPendingRoomLedgerDispatches(room, {
        extraRoomEvents: coldRoomEvents,
        cancelWrites: coldCancelWrites,
        excludeKeys: stopGuard.postStopKeys,
        coldOnly: true,
        hasTargetRound: true,
        targetRound: entryRound,
      })
      if (coldCancelWrites.length > 0) {
        const retried = await settleAndRetryRoomCancelEntries(room, coldCancelWrites)
        extraCancelled += retried.extraCancelled
        for (const { entry, reason } of retried.unresolved) {
          rt.warn('ds-bot: persisting room cancel record in %s failed: %s', room.name, reason)
          failures.push(reason)
          if (Number.isInteger(entry.seq)) failedColdCancelSeqs.add(entry.seq)
          for (const k of deps.roomIdentityKeysOf(entry)) failedColdCancelKeys.add(k)
        }
        for (const entry of coldCancelWrites) {
          if (isCancelEntryPersistedFor(room, entry)) settledColdCancelEntries.push(entry)
        }
      }
    }
    releaseColdBoundary()
    if (stopGuard.preStepStripDone.size > 0) {
      await Promise.allSettled(stopGuard.preStepStripDone)
    }
    return { coldRoomEvents, settledColdCancelEntries, failedColdCancelKeys, failedColdCancelSeqs, extraCancelled }
  }

  function collectFrozenStopScope(room, { cancelWrites, settledColdCancelEntries, claimedBeforeStop, entryHadLiveSession, stopExcludeKeys, failedColdCancelSeqs }) {
    const stopScopeSeqs = new Set()
    const stopScopeKeys = new Set()
    const noteStopScopeIdentity = ({ inboxId, rpcId } = {}) => {
      const keys = deps.roomIdentityKeysOf({ inboxId, rpcId })
      if (keys.some(k => stopExcludeKeys.has(k))) return
      for (const k of keys) stopScopeKeys.add(k)
    }
    const notePostList = (list) => {
      for (const post of list ?? []) {
        const postKeys = post?.botId === undefined ? deps.roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId }) : []
        if (postKeys.some(k => stopExcludeKeys.has(k))) continue
        if (Number.isInteger(post?.ledgerDispatchSeq) && !failedColdCancelSeqs.has(post.ledgerDispatchSeq)) stopScopeSeqs.add(post.ledgerDispatchSeq)
        if (post?.botId === undefined) noteStopScopeIdentity({ inboxId: post?.messageId, rpcId: post?.rpcId })
      }
    }
    for (const entry of [...cancelWrites, ...settledColdCancelEntries]) {
      if (Number.isInteger(entry.seq) && !failedColdCancelSeqs.has(entry.seq)) stopScopeSeqs.add(entry.seq)
      noteStopScopeIdentity(entry)
    }
    for (const entry of claimedBeforeStop) noteStopScopeIdentity(entry)
    for (const item of deps.pendingRoomLedgerDispatches(room, { includeInFlight: true })) {
      const recKeys = deps.roomIdentityKeysOf({ inboxId: item.record?.messageId, rpcId: item.record?.rpcId })
      if (recKeys.some(k => stopExcludeKeys.has(k))) continue
      if (Number.isInteger(item.record?.seq) && !failedColdCancelSeqs.has(item.record.seq)) stopScopeSeqs.add(item.record.seq)
      noteStopScopeIdentity({ inboxId: item.record?.messageId, rpcId: item.record?.rpcId })
    }
    for (const drain of inFlightRoomDrains.get(room.id) ?? []) {
      const drainKeys = deps.roomIdentityKeysOf(drain)
      if (drainKeys.some(k => stopExcludeKeys.has(k))) continue
      if (Number.isInteger(drain?.seq) && !failedColdCancelSeqs.has(drain.seq)) stopScopeSeqs.add(drain.seq)
      noteStopScopeIdentity(drain)
    }
    if (entryHadLiveSession) {
      for (const entry of inFlightPreStepRoomMessages.get(room.id) ?? []) {
        noteStopScopeIdentity(entry)
      }
    }
    notePostList(laterPosts.get(room.id))
    notePostList(rt.roomInbox.get(room.id))
    for (const byRoom of inflightDequeuedPosts.values()) notePostList(byRoom.get(room.id))
    return { stopScopeSeqs, stopScopeKeys }
  }

  async function stopRoomMemberTargetsAndWorks(room, { entryMemberTargets, entryRound, entryWorkIds, round, failures }) {
    const memberResults = await Promise.allSettled(
      entryMemberTargets.map(({ botId, scope }) => stopMemberWork(room.id, botId, { wake: false, scope })),
    )
    let stopped = false
    const failedMemberIds = new Set()
    for (let i = 0; i < memberResults.length; i += 1) {
      const result = memberResults[i]
      if (result.status === 'fulfilled') {
        if (result.value === true) stopped = true
      } else {
        failedMemberIds.add(entryMemberTargets[i].botId)
        rt.warn('ds-bot: stopping work in %s failed: %s', room.name, result.reason)
        failures.push(result.reason)
      }
    }
    const handle = writableDb()
    if (handle !== null && (round || entryWorkIds.size > 0)) {
      const entryRoundSlotWorks = new Set((entryRound?.slots ?? []).map(slot => slot?.workId).filter(Boolean))
      for (const work of deps.listActiveRoomWorks(room.id)) {
        if (!entryWorkIds.has(work.workId) && !entryRoundSlotWorks.has(work.workId)) continue
        handle.stopWork(work.workId, { reason: 'Stopped by the user' })
        rt.cancelStoppedGroupSecretRequests?.(room.id, work.botId, { workIds: new Set([work.workId]) })
      }
      const currentRound = deps.runningRound(room.id)
      if (currentRound === undefined || currentRound === entryRound) deps.resetRoomChainProgress(room)
    }
    return { stopped, failedMemberIds }
  }

  async function restoreUncancelledPostStopClaims(room, postStopRoomAgent, { uncancelled, persistedCancelled, oldTurnAlreadyExited, stopGuard, failures }) {
    let restored = false
    stopGuard.restoring = true
    try {
      restored = prependRoomClaimEntries(postStopRoomAgent, uncancelled).restored
    } catch (error) {
      rt.warn?.('ds-bot: restoring uncancelled room input before stop abort failed: %s', error?.message ?? error)
      failures.push(error)
    } finally {
      stopGuard.restoring = false
    }
    if (!restored) return
    if (postStopRoomAgent.status === 'running' && !oldTurnAlreadyExited) {
      postStopRoomAgent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
    }
    if (postStopRoomAgent.session !== undefined) {
      try {
        await ensureSessionInboxFlushed(ctx, postStopRoomAgent.session, {
          markDirty: true,
          label: `restored uncancelled room input in ${room.name}`,
        })
      } catch (error) {
        rt.warn?.('ds-bot: flushing restored room input after stop abort failed: %s', error?.message ?? error)
        failures.push(error)
      }
    }
    const uncancelledKeys = new Set(uncancelled.flatMap(entry => deps.roomIdentityKeysOf(entry)))
    const hasFreshInboxUserMessage = [
      ...(postStopRoomAgent.inbox.nextStep ?? []),
      ...(postStopRoomAgent.inbox.nextTurn ?? []),
    ].some((msg) => {
      if (msg?.source?.kind !== 'user') return false
      const keys = deps.roomIdentityKeysOf({ inboxId: msg?.id, rpcId: msg?.source?.rpcId })
      return keys.length > 0 && !keys.some(k => uncancelledKeys.has(k))
    })
    if (persistedCancelled.length === 0 && !(postStopRoomAgent.status === 'idle' && hasFreshInboxUserMessage)) return
    if (postStopRoomAgent.status === 'idle') {
      wakePendingRoomAgentInbox(room, postStopRoomAgent)
    } else if (typeof postStopRoomAgent.id === 'string' && postStopRoomAgent.id !== '') {
      rewakeAfterStrippedPreStep.set(postStopRoomAgent.id, true)
    }
  }

  async function reconcilePostStopRoomAgent(room, { postStopRoomAgent, claimedBeforeStop, abortedPreStopAgent, preStopTurnEndCount, attemptedCancelKeys, stopGuard, failures, attempt }) {
    const pruned = deps.pruneCommittedRoomInbox(room, postStopRoomAgent)
    if (pruned > 0 && postStopRoomAgent.session !== undefined) {
      await attempt(() => ensureSessionInboxFlushed(ctx, postStopRoomAgent.session, {
        markDirty: true,
        label: `pruned room inbox in ${room.name}`,
      }))
    }
    const snapshotEvents = typeof postStopRoomAgent.session?.snapshotEvents === 'function'
      ? postStopRoomAgent.session.snapshotEvents()
      : []
    const currentTurnEndCount = snapshotEvents.filter(ev => ev?.type === 'turn/end').length
    const oldTurnAlreadyExited = abortedPreStopAgent && currentTurnEndCount > preStopTurnEndCount
    const claimedByKey = new Map()
    const claimKeyOf = (entry) => (
      entry.rpcId !== undefined ? `rpc:${entry.rpcId}` : (entry.inboxId !== undefined ? `msg:${entry.inboxId}` : undefined)
    )
    for (const entry of claimedBeforeStop) {
      const k = claimKeyOf(entry)
      if (k !== undefined && !claimedByKey.has(k)) claimedByKey.set(k, entry)
    }
    const lastTurnStart = snapshotEvents.findLast(ev => ev?.type === 'turn/start')
    const currentActiveTurn = Number.isInteger(lastTurnStart?.data?.turn) ? lastTurnStart.data.turn : undefined
    const liveClaimed = postStopRoomAgent.status === 'running' && !oldTurnAlreadyExited
      ? deps.collectActiveTurnUnlandedClaimedUserMessages(snapshotEvents)
        .filter(entry => !isStrippedInPreStepTurn(postStopRoomAgent.id, currentActiveTurn, entry))
      : []
    for (const entry of liveClaimed) {
      const entryKeys = deps.roomIdentityKeysOf(entry)
      if (entryKeys.length === 0 || !entryKeys.some(k => attemptedCancelKeys.has(k))) continue
      const k = claimKeyOf(entry)
      if (k !== undefined && !claimedByKey.has(k)) claimedByKey.set(k, entry)
    }
    let activeClaimed = [...claimedByKey.values()].filter(entry => !deps.eventsHaveRoomNativeUserMessage(snapshotEvents, entry))
    const persistedCancelled = activeClaimed.filter(entry => deps.isRoomIdentityCancelPersisted(room, entry))
    if (persistedCancelled.length > 0 && liveClaimed.length > 0) {
      for (const entry of liveClaimed) {
        const k = claimKeyOf(entry)
        if (k !== undefined && !claimedByKey.has(k)) claimedByKey.set(k, entry)
      }
      activeClaimed = [...claimedByKey.values()].filter(entry => !deps.eventsHaveRoomNativeUserMessage(snapshotEvents, entry))
    }
    const uncancelled = activeClaimed.filter(entry => !deps.isRoomIdentityCancelPersisted(room, entry))
    if (persistedCancelled.length === 0 && !(abortedPreStopAgent && uncancelled.length > 0)) return
    if (uncancelled.length === 0) {
      if (postStopRoomAgent.status === 'running' && !oldTurnAlreadyExited) {
        if (typeof postStopRoomAgent.id === 'string' && postStopRoomAgent.id !== '') {
          rewakeAfterStrippedPreStep.set(postStopRoomAgent.id, true)
        }
        postStopRoomAgent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
      } else if (postStopRoomAgent.status === 'idle') {
        wakePendingRoomAgentInbox(room, postStopRoomAgent)
      }
      return
    }
    if (typeof postStopRoomAgent.inbox?.prepend === 'function') {
      await restoreUncancelledPostStopClaims(room, postStopRoomAgent, {
        uncancelled,
        persistedCancelled,
        oldTurnAlreadyExited,
        stopGuard,
        failures,
      })
    }
  }

  async function stopRoomWork(roomId) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    cleanLiveRoomScans.delete(room.id)
    stoppingRoomDepth.set(room.id, (stoppingRoomDepth.get(room.id) ?? 0) + 1)
    // Capture the exact pre-stop runtime boundary SYNCHRONOUSLY before any `await` (including
    // cold session evidence reads) so any message, agent, round, or member work confirmed after
    // stop entry is strictly outside this stop's cancellation and slot-abort scope.
    const roomSid = rt.sessionOfRoom(room)
    const entryRound = deps.runningRound(room.id)
    const entryFinalizing = finalizing.has(room.id)
    const entryInviteSlots = [...externalInviteExchanges.values()]
      .filter(invite => invite.roomId === room.id)
      .map(invite => invite.slot)
    const round = entryRound !== undefined || entryFinalizing
    const entryHadLiveSession = deps.liveSessionOf(roomSid) !== undefined
    const entryLiveRoomAgent = ctx.get?.('agents')?.get?.(roomSid)
    const entryMemberTargets = room.members
      .map(botId => ({ botId, scope: snapshotMemberStopScope(room, botId, entryRound) }))
      .filter(item => item.scope.active)
    const entryWorkIds = new Set(deps.listActiveRoomWorks(room.id).map(w => w.workId))
    const needsColdBoundary = !entryHadLiveSession
      && typeof rt.readSessionEvidence === 'function'
      && typeof roomSid === 'string'
      && roomSid !== ''
    const coldBoundaryGate = needsColdBoundary ? Promise.withResolvers() : undefined
    const stopGuard = {
      postStopKeys: new Set(),
      restoring: false,
      coldBoundaryReady: coldBoundaryGate?.promise,
      preStepStripDone: new Set(),
    }
    const releaseColdBoundary = () => {
      if (coldBoundaryGate !== undefined) {
        stopGuard.coldBoundaryReady = undefined
        coldBoundaryGate.resolve()
      }
    }
    let guards = activeStopGuards.get(room.id)
    if (guards === undefined) {
      guards = new Set()
      activeStopGuards.set(room.id, guards)
    }
    guards.add(stopGuard)
    try {
      const failures = []
      const attempt = async (work) => {
        try {
          return await work()
        } catch (error) {
          rt.warn('ds-bot: stopping work in %s failed: %s', room.name, error)
          failures.push(error)
          return false
        }
      }
      deps.clearPendingRoomLedgerRetry(room.id)
      deps.bumpRoomStopGen(room.id)
      const stopEntryGen = roomStopGen.get(room.id) ?? 0
      for (const byRoom of inflightDequeuedPosts.values()) {
        for (const post of byRoom.get(room.id) ?? []) {
          if (!isBotPendingPost(post)) continue
          rememberStoppedRelay(post.exchangeId)
          rememberStoppedRelay(post.reportId)
          stoppedDequeuedPosts.add(post)
        }
      }
      const hadPendingColdReconstruction = pendingColdRoomReconstructions.has(room.id)
      const cancelWrites = []
      let cancelledDispatches = cancelAllPendingRoomLedgerDispatches(room, {
        cancelWrites,
        excludeKeys: stopGuard.postStopKeys,
        coldOnly: !entryHadLiveSession,
        hasTargetRound: true,
        targetRound: entryRound,
      })
      if (round) {
        try {
          rt.stopRoomRound(room.id, entryRound, { hasTargetRound: true, stopFinalizing: entryFinalizing })
        } catch (error) {
          rt.warn('ds-bot: stopping work in %s failed: %s', room.name, error)
          failures.push(error)
        }
      }
      stopRoomReports(room.id)
      for (const slot of entryInviteSlots) deps.finishExternalInvites(room.id, slot, 'stopped')
      try {
        existingWritableDb()?.stopRunningExternalGroupInvites?.(room.id)
      } catch (error) {
        deps.warnInvite(error)
        failures.push(error)
      }
      const goalParkSave = rt.goalUserStopped?.(room.id)
      const claimedBeforeStop = []
      let abortedPreStopAgent = false
      let preStopTurnEndCount = 0
      if (entryLiveRoomAgent?.status === 'running' && typeof entryLiveRoomAgent.session?.snapshotEvents === 'function') {
        const preStopEvents = entryLiveRoomAgent.session.snapshotEvents()
        preStopTurnEndCount = preStopEvents.filter(ev => ev?.type === 'turn/end').length
        const initialClaimed = deps.collectActiveTurnUnlandedClaimedUserMessages(preStopEvents)
        if (initialClaimed.length > 0) {
          claimedBeforeStop.push(...initialClaimed)
          entryLiveRoomAgent.cancel?.({ kind: 'hook', reason: 'ds-bot/stopped' }, { keepInbox: true })
          abortedPreStopAgent = true
        }
      }
      const coldBoundary = needsColdBoundary
        ? await resolveColdStopBoundary(room, { roomSid, entryRound, stopGuard, hadPendingColdReconstruction, failures, releaseColdBoundary })
        : { coldRoomEvents: undefined, settledColdCancelEntries: [], failedColdCancelKeys: new Set(), failedColdCancelSeqs: new Set(), extraCancelled: 0 }
      cancelledDispatches += coldBoundary.extraCancelled
      const { coldRoomEvents, settledColdCancelEntries, failedColdCancelKeys, failedColdCancelSeqs } = coldBoundary
      const stopExcludeKeys = failedColdCancelKeys.size > 0
        ? new Set([...stopGuard.postStopKeys, ...failedColdCancelKeys])
        : stopGuard.postStopKeys
      const { stopScopeSeqs, stopScopeKeys } = collectFrozenStopScope(room, {
        cancelWrites,
        settledColdCancelEntries,
        claimedBeforeStop,
        entryHadLiveSession,
        stopExcludeKeys,
        failedColdCancelSeqs,
      })
      const { stopped, failedMemberIds } = await stopRoomMemberTargetsAndWorks(room, {
        entryMemberTargets,
        entryRound,
        entryWorkIds,
        round,
        failures,
      })
      await attempt(() => cancelRoomQueues(room, {
        bumpGen: false,
        stopGenLimit: stopEntryGen,
        ...(failedMemberIds.size > 0 ? { skipMemberFlushIds: failedMemberIds } : {}),
      }))
      deps.clearPendingRoomLedgerRetry(room.id)
      cancelledDispatches += cancelAllPendingRoomLedgerDispatches(room, {
        extraRoomEvents: coldRoomEvents,
        cancelWrites,
        scope: { seqs: stopScopeSeqs, keys: stopScopeKeys },
        excludeKeys: stopExcludeKeys,
        coldOnly: !entryHadLiveSession,
        hasTargetRound: true,
        targetRound: entryRound,
      })
      const attemptedCancelKeys = new Set(stopScopeKeys)
      for (const entry of [...cancelWrites, ...settledColdCancelEntries]) {
        for (const k of deps.roomIdentityKeysOf(entry)) attemptedCancelKeys.add(k)
      }
      if (cancelWrites.length > 0) {
        const retried = await settleAndRetryRoomCancelEntries(room, cancelWrites)
        cancelledDispatches += retried.extraCancelled
        for (const { reason } of retried.unresolved) {
          rt.warn('ds-bot: persisting room cancel record in %s failed: %s', room.name, reason)
          failures.push(reason)
        }
      } else if (cancelledDispatches > 0) {
        await attempt(async () => rt.ledger.written?.(bookOf(room.id)))
      }
      const postStopRoomAgent = ctx.get?.('agents')?.get?.(rt.sessionOfRoom(room))
      if (postStopRoomAgent !== undefined) {
        await reconcilePostStopRoomAgent(room, {
          postStopRoomAgent,
          claimedBeforeStop,
          abortedPreStopAgent,
          preStopTurnEndCount,
          attemptedCancelKeys,
          stopGuard,
          failures,
          attempt,
        })
      }
      if (goalParkSave !== undefined) await attempt(() => goalParkSave)
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
      if (failures.length > 0) throw failures[0]
      return round || stopped || cancelledDispatches > 0
    } finally {
      releaseColdBoundary()
      const currentGuards = activeStopGuards.get(room.id)
      if (currentGuards !== undefined) {
        currentGuards.delete(stopGuard)
        if (currentGuards.size === 0) activeStopGuards.delete(room.id)
      }
      const next = (stoppingRoomDepth.get(room.id) ?? 1) - 1
      if (next <= 0) stoppingRoomDepth.delete(room.id)
      else stoppingRoomDepth.set(room.id, next)
    }
  }

  const rt_roomBatchPending = roomId => deps.hasActiveRoomCalls(roomId)

  const rt_checkRoomCallCycle = (roomId, callerBotId, targetBotId, opts) => waitsOnMember(existingDb(), roomId, callerBotId, targetBotId, opts)

  const rt_reconcileStoppedRoomTask = async (roomId, botId) => {
      const room = rt.roomOf(roomId)
      const member = rt.botOf(botId)
      if (room === undefined || member === undefined || deps.activeInRoom(room, botId)) return
      const { wokenCount } = await deps.exitMemberRoomCalls(room, botId, {
        member,
        outcome: 'stopped',
        firstPost: () => ({ text: '', extra: { late: true, stopped: true } }),
      })
      if (wokenCount === 0) {
        void rt.goalSettled?.(room).catch(error => rt.warn('ds-bot: goal settle in %s failed: %s', room.name, error))
        void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
      }
    }

  async function lateRoomFailure(sessionId, info, failure) {
    deps.dropLateTurnDelivery(info?.exchangeId)
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) {
      if (info?.exchangeId !== undefined) deps.finishLateRoomExchange(info.exchangeId)
      return
    }
    deps.clearPresented(room.id, member.id)
    enterLate(room.id)
    try {
      deps.finishExternalInviteExchange(info?.exchangeId, 'failed')
      const workId = deps.activeWorkIdForSession(sessionId, info)
      const beforeWork = workId !== undefined ? writableDb()?.getWork(workId) : undefined
      if (beforeWork !== undefined && (TERMINAL_STATUSES.has(beforeWork.status) || deps.isHeldRoomStatus(beforeWork.status))) {
        return
      }
      const { code, status, message } = failure
      const failText = `Could not finish: its model call failed (${failureLine(failure)}).`
      const failExtra = { late: true, failed: { code, ...(status ? { status } : {}), message } }
      rt.goalTaskReset?.(room.id, member.id, 'Could not finish: its model call failed')
      deps.noteFailure(room, member, failure)
      if (workId !== undefined) {
        await deps.settleRoomCallWork(room, workId, 'failed', {
          member,
          text: failText,
          error: failure,
          firstPost: () => ({ text: failText, extra: failExtra }),
        })
      } else {
        await deps.postToRoom(room, member, failText, { ...failExtra, quiet: true, route: roomVisible() })
      }
      await rt.save()
    } finally {
      if (info?.exchangeId !== undefined) deps.finishLateRoomExchange(info.exchangeId)
      if (info?.exchangeId !== undefined) explicitCallsByExchange.delete(info.exchangeId)
      leaveLate(room.id)
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
    }
  }

  async function abortRoomClarification(sessionId, info) {
    const handle = writableDb()
    if (handle === null || typeof info.askWork !== 'string' || typeof info.coordWorkId !== 'string') return
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    const asking = handle.listWaits({ workId: info.askWork, kind: 'ask', status: 'open' })
      .some(wait => wait.targetWorkId === info.coordWorkId)
    if (asking) await deps.settleRoomCallWork(room, info.coordWorkId, 'stopped', { member, allowPaused: true })
  }

  async function greetRoom(roomId) {
    const room = rt.roomOf(roomId)
    if (!room?.admin) return
    const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
    agent.followup(createUserMessage({
      content: [{ type: 'text', text: '[Group chat created]' }],
      source: { kind: SOURCE_KIND, form: 'relay', role: 'kickoff', exchangeId: randomUUID(), senderName: 'You', roomId: room.id },
    }))
    await ctx.sessions.flush(agent.session)
  }

  return {
    snapshotMemberStopScope,
    stopMemberWork,
    cancelRoomQueues,
    stopOtherRoomWork,
    cancelAllPendingRoomLedgerDispatches,
    isStoppingRoom,
    noteStrippedPreStep,
    isStrippedInPreStepTurn,
    prependRoomClaimEntries,
    unrestoredAbortedStoppedClaimsIn,
    restoreAbortedStoppedRoomClaims,
    wakePendingRoomAgentInbox,
    stopRoomWork,
    rt_roomBatchPending,
    rt_checkRoomCallCycle,
    rt_reconcileStoppedRoomTask,
    lateRoomFailure,
    abortRoomClarification,
    greetRoom,
  }
}
