import { CALL_WORK_KIND, CALLER_WORK_KIND, CHAIN_WORK_KIND, digestOf, isPass, isPrivateBot, lineOverflow, mentionsIn, REPORT_WORK_KIND, roomChainWorkId, stripOwnName, TERMINAL_STATUSES, unseenLines } from './helpers.js'
import { failureLine, PAUSED_CODES } from '../turns.js'
import { splitRef, stripReasoning, textOf } from '../text.js'
import { randomUUID } from 'node:crypto'
import { addressedMembers, isCallRoute, resolveUserInvite, roomResult, roomVisible, waitsOnMember } from '../room-message.js'
import { extractClaimKeys, mergeDuplicateRevision, normalizeGoalKey, stripLeadingMentions } from '../handoffs.js'
import { DISPATCH_FLUSH_TIMEOUT_MS, isWorkTool, SOURCE_KIND } from '../constants.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { boundedDispatchStage, positiveTimeoutMs } from '../dispatch-stage.js'

export function createGroupDelegation({ rt, gs, deps }) {
  const { ctx } = rt
  const {
    DELEGATION_ACTIVE_LIMIT,
    DELEGATION_RECENT_LIMIT,
    DELEGATION_RECENT_QUERY_LIMIT,
    activeGroupDeliveries,
    activeInvites,
    adoptedRoomMonitors,
    bookOf,
    cleanLiveRoomScans,
    creatingGroupSessions,
    deliveredResultWakes,
    endedLateRoomExchanges,
    existingDb,
    existingWritableDb,
    explicitCallsByExchange,
    externalInviteByExchange,
    externalInviteExchanges,
    finalizing,
    inflightDequeuedPosts,
    laterPosts,
    lineWrites,
    missedExchanges,
    pendingLateTurnDeliveries,
    pendingLateTurnInvites,
    pendingQueuedChildRelays,
    pendingRoomPosts,
    persistedCheck,
    retryingRoomSessions,
    roomStopGen,
    saveSoon,
    stoppedDequeuedPosts,
    synthesisWakeSeq,
    turnEndParkedCallers,
    warnedWedgedRoomWorks,
    writableDb,
  } = gs
  const {
    expandScopedReports,
    isBotPendingPost,
    isStoppedRelay,
  } = gs.roomReports

  function roomOverflow(room, id) {
    if (id === undefined) return undefined
    const find = lines => lines.map(lineOverflow).find(file => file?.attachmentId === id)
    return find(room.log ?? []) ?? find(rt.ledger.records(bookOf(room.id)))
  }

  const noteFailure = (room, member, failure) => {
    const { code, status, requestId, message } = failure
    deps.say(room, { who: 'DS Bot', kind: 'notice', reason: 'failed', names: [member.name], about: member.id, detail: failureLine(failure), code, ...(status ? { status } : {}), ...(requestId ? { requestId } : {}), message })
  }

  const noteGroupFailure = (roomId, botId, failure) => {
    const room = rt.roomOf(roomId)
    if (room === undefined || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined) return false
    if (botId !== undefined) {
      const member = rt.botOf(botId)
      if (member === undefined || !room.members.includes(botId)) return false
      noteFailure(room, member, failure)
      void rt.save().catch(() => {})
      return true
    }
    const text = String(failure?.message ?? failure?.detail ?? failure?.code ?? 'Group conversation part rollover failed').slice(0, 300)
    deps.say(room, { who: 'DS Bot', kind: 'notice', reason: 'unsaved', text })
    void rt.save().catch(() => {})
    return true
  }

  const noteHelperFailure = async (sessionId, { stopReason, helper, closing } = {}) => {
    if (rt.readOnly() !== undefined) return
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) return
    const reason = typeof stopReason === 'string' && stopReason !== '' ? stopReason.slice(0, 40) : 'error'
    const cleanHelper = typeof helper === 'string' && helper.trim() !== '' ? helper.trim().slice(0, 120) : undefined
    const cleanClosing = typeof closing === 'string' && closing.trim() !== '' ? closing.replace(/\s+/g, ' ').trim().slice(0, 240) : undefined
    const summary = `subagent ended (${reason})${cleanClosing ? `: ${cleanClosing}` : ''}`
    const detail = cleanHelper ? `${cleanHelper} — ${summary}` : summary
    deps.say(room, {
      who: 'DS Bot',
      kind: 'notice',
      reason: 'helper-failed',
      names: [member.name],
      about: member.id,
      stopReason: reason,
      ...(cleanHelper ? { helper: cleanHelper } : {}),
      detail,
    })
    await rt.save()
  }

  async function roomFolderNotice(roomId, folder) {
    const room = rt.roomOf(roomId)
    if (room === undefined || folder === undefined || room.workDir !== folder || room.folderNotice === folder) return
    room.folderNotice = folder
    deps.say(room, { who: 'DS Bot', kind: 'notice', reason: 'folder', path: folder })
    await rt.save()
  }

  const enterPendingRoomPost = (roomId) => {
    pendingRoomPosts.set(roomId, (pendingRoomPosts.get(roomId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (pendingRoomPosts.get(roomId) ?? 1) - 1
      if (next <= 0) pendingRoomPosts.delete(roomId)
      else pendingRoomPosts.set(roomId, next)
    }
  }

  const enterActiveGroupMember = (roomId, botId) => {
    const key = `${roomId}:${botId}`
    activeGroupDeliveries.set(key, (activeGroupDeliveries.get(key) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (activeGroupDeliveries.get(key) ?? 1) - 1
      if (next <= 0) activeGroupDeliveries.delete(key)
      else activeGroupDeliveries.set(key, next)
    }
  }

  async function withActiveGroupMember(roomId, botId, fn) {
    const release = enterActiveGroupMember(roomId, botId)
    try {
      return await fn()
    } finally {
      release()
    }
  }

  async function groupSessionFor(room, member) {
    const isGone = () => gs.disposed
      || rt.roomOf(room.id) !== room
      || rt.deletingRooms?.has(room.id)
      || !room.members.includes(member.id)
      || rt.botOf(member.id) !== member
    const key = `${room.id}:${member.id}`
    const inflight = creatingGroupSessions.get(key)
    if (inflight !== undefined) {
      if (isGone()) return undefined
      const resolved = await inflight
      if (resolved === undefined || isGone()) return undefined
      return resolved
    }
    if (isGone()) return undefined

    let createdNewSession = false
    const run = withActiveGroupMember(room.id, member.id, async () => {
      await rt.waitForGroupNewPart?.(room.id, member.id)
      if (isGone()) return undefined
      room.sessions ??= {}
      const known = room.sessions[member.id]
      if (known !== undefined) {
        await rt.ensureCapabilities(known)
        return isGone() ? undefined : { id: known, brief: undefined }
      }
      if (rt.readOnly?.() !== undefined) return undefined
      const hasLeaseFence = rt.hasLoaded?.() === true && typeof rt.teamWriteLease === 'function'
      const writeLease = hasLeaseFence ? rt.teamWriteLease() : undefined
      if (hasLeaseFence && writeLease === undefined) return undefined
      const dir = rt.workDirOf({ botId: member.id, roomId: room.id })
      const id = await rt.createSession(`${member.name} · ${room.name}`, { dir, bot: member })
      const archiveUnused = async () => {
        await ctx.workspaceRegistry.archiveSession(id, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: unused group Session of %s in %s not archived: %s', member.name, room.name, error))
      }
      const leaseLost = () => {
        if (rt.readOnly?.() !== undefined) return true
        if (writeLease !== undefined && typeof rt.assertTeamWriteLease === 'function') {
          try { rt.assertTeamWriteLease(writeLease) } catch { return true }
        }
        return false
      }
      if (isGone() || leaseLost()) {
        await archiveUnused()
        return undefined
      }
      if (room.sessions?.[member.id] !== undefined) {
        await archiveUnused()
        const existing = room.sessions[member.id]
        await rt.ensureCapabilities(existing)
        return isGone() ? undefined : { id: existing, brief: undefined }
      }
      const hadAnchoredSeen = Number.isInteger(room.seen?.[member.id]) || Number.isInteger(room.cleanFloor?.[member.id])
      try {
        const ref = await rt.desiredModel(member)
        if (ref !== undefined) {
          const modelScope = await rt.sessionModelScope?.(id, { cwd: dir }, ref) ?? { cwd: dir }
          const effort = await rt.desiredEffort(member, ref, modelScope)
          await rt.selectSessionModel(id, { ...splitRef(ref), ...(effort === undefined ? {} : { reasoningEffort: effort }) }, { modelScope })
            .catch(error => rt.warn('ds-bot: model for %s in %s not applied: %s', member.name, room.name, error))
        }
        await rt.applyPermission(member, id, room)
          .catch(error => rt.warn('ds-bot: permission for %s in %s not applied: %s', member.name, room.name, error))
      } catch (configError) {
        await archiveUnused()
        throw configError
      }
      if (isGone() || leaseLost()) {
        await archiveUnused()
        return undefined
      }
      if (room.sessions?.[member.id] !== undefined) {
        await archiveUnused()
        const existing = room.sessions[member.id]
        await rt.ensureCapabilities(existing)
        return isGone() ? undefined : { id: existing, brief: undefined }
      }
      room.sessions ??= {}
      room.sessions[member.id] = id
      rt.groupOwners.set(id, { botId: member.id, roomId: room.id })
      const hadBlocked = Object.hasOwn(member, 'blocked')
      const prevBlocked = member.blocked
      let updatedBlocked
      if (member.blocked?.roomId === room.id
        && member.blocked.code === 'PART_SWITCH_FAILED'
        && member.blocked.sessionId === undefined) {
        updatedBlocked = { ...member.blocked, sessionId: id }
        member.blocked = updatedBlocked
      }
      try {
        await rt.save({ required: true, ...(writeLease !== undefined ? { lease: writeLease } : {}) })
      } catch (saveError) {
        if (room.sessions?.[member.id] === id) delete room.sessions[member.id]
        if (rt.groupOwners.get(id)?.roomId === room.id && rt.groupOwners.get(id)?.botId === member.id) {
          rt.groupOwners.delete(id)
        }
        if (updatedBlocked !== undefined && member.blocked === updatedBlocked) {
          if (hadBlocked) member.blocked = prevBlocked
          else delete member.blocked
        }
        await archiveUnused()
        if (gs.disposed || rt.readOnly?.() !== undefined || saveError?.code === 'ELOCKLOST' || saveError?.code === 'bot/read-only') {
          return undefined
        }
        throw saveError
      }
      createdNewSession = true
      await rt.resolveAgent(id)
        .catch(error => rt.warn('ds-bot: scoped tools for %s in %s not applied: %s', member.name, room.name, error))
      await rt.ensureCapabilities(id)
      if (isGone()) return undefined
      return { id, brief: hadAnchoredSeen ? undefined : await rt.ownChatBrief(member) }
    })

    const tracked = run.finally(() => {
      if (creatingGroupSessions.get(key) === tracked) creatingGroupSessions.delete(key)
    })
    creatingGroupSessions.set(key, tracked)
    const result = await tracked
    if (createdNewSession && result !== undefined && !isGone() && rt.readOnly?.() === undefined
      && rt.hasPendingPartSwitch?.(member.id, room.id) === true) {
      void rt.heldBack?.().catch(error => rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error))
    }
    return result
  }

  const isReportWork = work => work?.meta?.kind === REPORT_WORK_KIND
    || work?.meta?.migratedFrom === 'state.roomReports'
    || (typeof work?.workId === 'string' && work.workId.startsWith('room-report:'))

  const isChainWork = work => work?.meta?.kind === CHAIN_WORK_KIND

  const isDelegationWork = work => work !== undefined && work !== null && work.kind === 'room_work' && !isReportWork(work) && !isChainWork(work)

  const isCallWork = work => work?.meta?.kind === CALL_WORK_KIND
    || (work?.meta?.migratedFrom === 'state.roomBatches' && work.parentWorkId !== null && work.parentWorkId !== undefined)

  const isCallerWork = work => work?.meta?.kind === CALLER_WORK_KIND
    || (work?.meta?.migratedFrom === 'state.roomBatches' && (work.parentWorkId === null || work.parentWorkId === undefined))

  const roomClarification = (workId, kind) => writableDb()?.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: Infinity })
    .find(message => message.kind === kind)

  const roomClarificationKey = (workId, seq) => `room-clarification:${workId}:${seq}`

  async function wakeRoomClarification(workId, kind, message, { recover = false } = {}) {
    const handle = writableDb()
    const work = workId === undefined ? undefined : handle?.getWork(workId)
    if (work?.originKind !== 'group' || (!isCallWork(work) && !isCallerWork(work))) return false
    const room = rt.roomOf(work.roomId)
    const member = rt.botOf(work.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)
      || TERMINAL_STATUSES.has(work.status) || isHeldRoomStatus(work.status)) return true
    if (kind === 'answer' && work.status === 'running') return true
    message ??= roomClarification(workId, kind)
    if (message === undefined) return true
    const { payload, seq } = message
    const role = kind === 'ask' ? 'ask_back' : 'answer'
    const key = roomClarificationKey(workId, seq)
    const restartPrefix = `${key}:restart:`
    const restartKey = kind === 'ask' && message.dshIdempotencyKey?.startsWith(restartPrefix) ? message.dshIdempotencyKey : undefined
    const activeRoom = () => !gs.disposed && rt.roomOf(room.id) === room && room.members.includes(member.id)
    const activeWork = () => {
      if (!activeRoom()) return undefined
      const current = handle.getWork(workId)
      if (current && !TERMINAL_STATUSES.has(current.status) && !isHeldRoomStatus(current.status)) return current
    }
    const openAsk = () => {
      if (recover) {
        const asker = handle.getWork(payload.askWork)
        if (!asker || TERMINAL_STATUSES.has(asker.status) || isHeldRoomStatus(asker.status)) return false
      }
      const waits = handle.listWaits({ workId: payload.askWork, targetWorkId: workId, kind: 'ask', status: 'open' })
      return waits.some(wait => wait.waitId === message.waitId)
    }
    let exchangeId = restartKey ?? key
    let answerAttempt
    const releaseActiveMember = enterActiveGroupMember(room.id, member.id)
    try {
      const session = await groupSessionFor(room, member)
      if (session === undefined) return true
      let queuedAgent
      let queued
      let retryAsk = false
      if (recover) {
        const query = { idempotencyKey: exchangeId }
        let delivery = await rt.queryDeliveryStatus(session.id, query)
        if (delivery?.status === 'queued' || delivery?.status === 'claimed') {
          queuedAgent = await rt.resolveAgent(session.id)
          queued = findParkedRoomDelivery(queuedAgent, exchangeId)
          if (queued === undefined) {
            delivery = await rt.queryDeliveryStatus(session.id, query, { liveStatus: queuedAgent.status })
            if (delivery?.status === 'queued') queued = findParkedRoomDelivery(queuedAgent, exchangeId)
          }
        }
        const lostQueue = delivery?.status === 'queued' && queued === undefined
        const lostClaim = delivery?.status === 'claimed' && queuedAgent?.status !== 'running'
        const interrupted = delivery?.status === 'aborted'
          && (delivery.consumed !== true || delivery.cancelCause === 'disposed'
            || delivery.cancelCause === 'interrupted' || delivery.turnEndKind === 'interrupted')
        retryAsk = kind === 'ask' && (lostQueue || lostClaim || interrupted)
        if (queued === undefined && !retryAsk
          && (delivery?.status !== 'not_found' || (message.readAt != null && restartKey === undefined))) return true
        if (lostQueue && retryAsk) rt.warn('ds-bot: queued group question %s missing from Session inbox', exchangeId)
      }
      const latest = activeWork()
      if (latest === undefined) return true
      if (kind === 'ask') {
        if (!openAsk()) return true
        if (retryAsk) {
          exchangeId = restartPrefix + randomUUID()
          if (!handle.replaceInboxDeliveryKey(workId, seq, message.dshIdempotencyKey, exchangeId)) return true
        }
        if (queued !== undefined) {
          // Questions are keyed per inbox row; the caller's active key may belong to its own delegation.
          await wakeParkedRoomDelivery(queuedAgent, exchangeId, queued)
          return true
        }
      } else {
        if (latest.status === 'running' || hasPendingChildWork(workId)
          || handle.listWaits({ workId, status: 'open' }).some(wait => wait.required)) return true
        answerAttempt = handle.recordDirectDeliveryAttempt({ workId, idempotencyKey: exchangeId, sessionId: session.id })
        // Empty child results do not warrant a synthesis turn after the answer.
        if (wakeSnapshotOfParent(workId) === undefined) {
          for (const result of unreadChildResultsOf(workId)) handle.ackInboxSeq(workId, result.seq)
        }
      }
      await rt.deliver({
        fromId: message.senderBotId,
        toId: member.id,
        sessionId: session.id,
        roomId: room.id,
        role,
        exchangeId,
        recordExchange: false,
        text: payload.text ?? payload.question ?? message.bodyPreview,
        files: payload.files,
        work: workId,
        workRef: payload.workRef,
        askWork: payload.askWork,
        coordWorkId: workId,
        coordExactSeq: seq,
        shouldEnqueue: kind === 'ask'
          ? () => activeWork() !== undefined && openAsk()
          : () => activeRoom() && Boolean(currentRoomDelivery(handle, answerAttempt)),
      })
    } catch (error) {
      if (answerAttempt && !error?.delivered && activeRoom() && currentRoomDelivery(handle, answerAttempt)) handle.parkWaiting(workId)
      rt.warn('ds-bot: group clarification for %s failed: %s', member.name, error)
    } finally {
      releaseActiveMember()
    }
    return true
  }

  function resumeRoomClarificationAnswer(workId) {
    const answer = roomClarification(workId, 'answer')
    if (answer === undefined) return undefined
    writableDb().parkWaiting(workId)
    return wakeRoomClarification(workId, 'answer', answer)
  }

  const ensureRoomChainWork = (handle, room, fallbackBotId) => {
    const chainId = roomChainWorkId(room.id)
    const existing = handle.getWork(chainId)
    if (existing && !TERMINAL_STATUSES.has(existing.status)) return existing
    const anchorBotId = room.admin ?? fallbackBotId ?? room.members[0] ?? 'room'
    return handle.createWork({
      workId: chainId,
      botId: anchorBotId,
      kind: 'room_work',
      logicalAddress: `room:${room.id}:chain`,
      status: 'idle',
      priority: 'background',
      roomId: room.id,
      originKind: 'group',
      visibility: 'room',
      privacyScoped: false,
      meta: { kind: CHAIN_WORK_KIND, roomId: room.id },
    }).work
  }

  const parkChainWorkIdle = (handle, workId) => {
    const claimed = handle.claimReady({ workId, owner: 'groups:chain' })
    if (claimed) {
      handle.yieldWork({ workId, claimToken: claimed.claimToken, nextStatus: 'idle' })
    }
  }

  const resetRoomChainProgress = (room) => {
    const handle = writableDb()
    if (handle === null || room === undefined) return
    const chainId = roomChainWorkId(room.id)
    handle.transaction(() => {
      const chain = handle.getWork(chainId)
      if (!chain || TERMINAL_STATUSES.has(chain.status)) return
      if (chain.status === 'idle' && (chain.stagnationCount ?? 0) === 0 && !chain.progressSignature) return
      if (chain.status !== 'paused') {
        handle.pauseWork(chainId, { reason: 'reset_progress', pauseChain: false })
      }
      handle.resumeWork(chainId, { resumeChain: false, resetProgress: true, reason: 'user_reset' })
      parkChainWorkIdle(handle, chainId)
    })
  }

  const listActiveRoomWorks = (roomId, { botId } = {}) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.()) return []
    return handle.listWorks({
      kind: 'room_work',
      ...(roomId !== undefined ? { roomId } : {}),
      ...(botId !== undefined ? { botId } : {}),
      activeOnly: true,
      limit: 500,
    }).filter(isDelegationWork)
  }

  const getRoomWork = (workId) => {
    if (typeof workId !== 'string' || workId === '') return undefined
    const handle = existingDb()
    if (handle === null || handle.isClosed?.()) return undefined
    const work = handle.getWork(workId)
    return isDelegationWork(work) && !TERMINAL_STATUSES.has(work.status) ? work : undefined
  }

  const isVisibleRoomDelegation = (work) => {
    if (!isDelegationWork(work) || !isCallWork(work)) return false
    if (work.originKind === 'request_dedup') return false
    if (work.visibility !== 'room' || work.privacyScoped === true) return false
    if (isPrivateBot(rt.botOf(work.botId))) return false
    if (isPrivateBot(rt.botOf(work.meta?.callerBotId))) return false
    return true
  }

  const visibleResultSeqOf = (room, work) => {
    if (!TERMINAL_STATUSES.has(work.status) || typeof work.resultRef !== 'string') return undefined
    const match = /^G(\d+)$/.exec(work.resultRef.trim())
    if (!match) return undefined
    const seq = Number(match[1])
    if (!Number.isInteger(seq) || seq <= 0) return undefined
    const record = rt.ledger?.record?.(bookOf(room.id), seq)
      ?? (Array.isArray(room.log) ? room.log.find(line => line.seq === seq) : undefined)
    if (record === undefined || record.kind !== undefined || record.session === true) return undefined
    if (typeof record.botId !== 'string' || record.botId !== work.botId) return undefined
    return seq
  }

  const namedExternalPost = post => post.externalPost === true && isCallRoute(post.route) && (post.mentions?.ids?.length ?? 0) > 0

  const visibleInvitePost = (room, postSeq, posterId, botId, persisted = undefined) => {
    if (!Number.isInteger(postSeq) || isPrivateBot(rt.botOf(posterId))) return false
    const book = bookOf(room.id)
    const record = rt.ledger.record(book, postSeq)
    return record?.botId === posterId && record.kind === undefined && record.openingPost === true
      && isCallRoute(record.route) && record.route.to?.includes(botId) && (persisted ?? persistedCheck(book))(record)
  }

  const projectExternalInvites = (handle, room, active, limit) => {
    const book = bookOf(room.id)
    const persisted = persistedCheck(book)
    return (handle.listExternalGroupInvites?.(room.id, { active, limit }) ?? [])
      .filter(invite => !isPrivateBot(rt.botOf(invite.botId)) && visibleInvitePost(room, invite.postSeq, invite.posterId, invite.botId, persisted))
      .map(invite => {
        const record = invite.resultSeq === null ? undefined : rt.ledger.record(book, invite.resultSeq)
        const verified = invite.status === 'done' && invite.resultSeq > invite.postSeq && record !== undefined
          && persisted(record)
        return projectRoomDelegation(room, verified ? invite : { ...invite, resultRef: undefined })
      })
  }

  const warnInvite = (error) => rt.warn('ds-bot: external group delegation projection failed: %s', error?.message ?? error)

  const onRoomDelete = roomId => {
    cleanLiveRoomScans.delete(roomId)
    try {
      existingWritableDb()?.deleteExternalGroupInvites?.(roomId)
    } catch (error) {
      warnInvite(error)
    }
  }

  const finishExternalInvites = (roomId, slot, status, resultSeq) => {
    if (!slot?.externalInvites?.size) return
    const invites = slot.externalInvites
    delete slot.externalInvites
    externalInviteExchanges.delete(slot.exchangeId)
    try {
      const handle = existingWritableDb()
      for (const postSeq of invites) {
        handle?.settleExternalGroupInvite?.(roomId, postSeq, slot.id, status, status === 'done' ? resultSeq : undefined)
      }
    } catch (error) {
      warnInvite(error)
    }
  }

  const finishExternalInviteExchange = (exchangeId, status, resultSeq) => {
    const tracked = externalInviteByExchange(exchangeId)
    if (tracked === undefined) return
    finishExternalInvites(tracked.roomId, tracked.slot, status, resultSeq)
  }

  const projectRoomDelegation = (room, work) => {
    const startedAt = Number.isFinite(work.startedAt)
      ? work.startedAt
      : (Number.isFinite(work.createdAt) ? work.createdAt : 0)
    const terminal = TERMINAL_STATUSES.has(work.status)
    const finishedAt = terminal
      ? (Number.isFinite(work.finishedAt)
        ? work.finishedAt
        : (Number.isFinite(work.updatedAt) ? work.updatedAt : null))
      : null
    const resultSeq = visibleResultSeqOf(room, work)
    return {
      id: work.workId,
      botId: work.botId,
      status: work.status,
      startedAt,
      ...(finishedAt !== null ? { finishedAt } : {}),
      ...(resultSeq !== undefined ? { resultSeq } : {}),
    }
  }

  const roomDelegationsView = (handleOverride) => {
    const handle = handleOverride ?? existingDb()
    if (handle === null || handle === undefined || handle.isClosed?.()) return {}
    const out = {}
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (!room?.id) continue
      const active = handle.listWorks({
        kind: 'room_work',
        roomId: room.id,
        activeOnly: true,
        limit: DELEGATION_ACTIVE_LIMIT,
      })
        .filter(isVisibleRoomDelegation)
        .map(work => projectRoomDelegation(room, work))
        .concat(projectExternalInvites(handle, room, true, DELEGATION_ACTIVE_LIMIT))
        .sort((a, b) => (a.startedAt - b.startedAt) || a.id.localeCompare(b.id))
        .slice(0, DELEGATION_ACTIVE_LIMIT)
      const settled = handle.listWorks({
        kind: 'room_work',
        roomId: room.id,
        statuses: ['done', 'failed', 'stopped'],
        limit: DELEGATION_RECENT_QUERY_LIMIT,
      })
        .filter(isVisibleRoomDelegation)
        .map(work => projectRoomDelegation(room, work))
        .concat(projectExternalInvites(handle, room, false, DELEGATION_RECENT_QUERY_LIMIT))
        .sort((a, b) => ((b.finishedAt ?? b.startedAt) - (a.finishedAt ?? a.startedAt)) || a.id.localeCompare(b.id))
        .slice(0, DELEGATION_RECENT_LIMIT)
      const entries = [...active, ...settled]
      if (entries.length > 0) out[room.id] = entries
    }
    return out
  }

  const openChildWaitsOf = (workId) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || !workId) return []
    return handle.listWaits({ workId, kind: 'call', status: 'open', limit: 100 })
  }

  const isHeldRoomStatus = status => status === 'paused' || status === 'needs_verification' || status === 'stopping'

  const hasActiveRoomCalls = (roomId, { memberIds, ignoreTaskId, ignoreBotId, waitingForUser } = {}) => {
    const works = listActiveRoomWorks(roomId)
    const room = rt.roomOf(roomId)
    const handle = existingDb()
    const ignoredBotIdle = ignoreTaskId !== undefined && ignoreBotId !== undefined && !activeInRoom(room, ignoreBotId, ignoreTaskId)
    for (const work of works) {
      if (isHeldRoomStatus(work.status)) continue
      if (Array.isArray(memberIds) && !memberIds.includes(work.botId)) continue
      if (waitingForUser?.(room, work.botId) === true) continue
      if (ignoredBotIdle && work.botId === ignoreBotId) continue
      if (isCallWork(work)) return true
      const openWaits = openChildWaitsOf(work.workId)
      if (openWaits.length > 0) {
        if (ignoredBotIdle && handle !== null && openWaits.every((w) => {
          const target = w.targetWorkId ? handle.getWork(w.targetWorkId) : undefined
          return target?.botId === ignoreBotId
        })) continue
        return true
      }
    }
    return false
  }

  const openRoomCall = (room, callerBotId, callees, { parentWorkId, callerExchangeId, follows, returnAddress, goalText, dedupExcludeExchangeId } = {}) => {
    const handle = writableDb()
    if (handle === null || !callerBotId || callees.length === 0) return undefined
    const callerBot = rt.botOf(callerBotId)
    // Admission dedup keys for the call as a whole (#2551): the mention envelope is
    // addressing, not the assignment, so the same batch keys identically across private
    // `delegate_work` and group `@mention` entry points.
    const roster = Object.values(rt.state?.bots ?? {})
    const goalKey = normalizeGoalKey(stripLeadingMentions(String(goalText ?? ''), roster))
    const claimKeys = extractClaimKeys(String(goalText ?? ''))
    const outcome = handle.transaction(() => {
      // Dedup FIRST, before any caller barrier or child work is created: a callee already
      // executing this exact task must not be scheduled again, and no orphaned caller work
      // may be left behind when every callee is a duplicate. Both the duplicate scan AND
      // cycle detection run before ANY mutation (no revise rows, no caller barrier), so a
      // cycle rejection leaves zero side effects.
      const duplicates = []
      const admitted = []
      if (typeof rt.scanDuplicateAdmission === 'function') {
        for (const peer of callees) {
          const scan = rt.scanDuplicateAdmission(handle, { calleeBotId: peer.id, goalKey, claimKeys, callerBotId, excludeExchangeId: dedupExcludeExchangeId })
          if (scan.collision !== undefined) {
            duplicates.push({ peer, existing: scan.collision.work, collision: scan.collision })
            continue
          }
          admitted.push({ peer })
        }
      } else {
        for (const peer of callees) admitted.push({ peer })
      }
      // Cycle detection on pure reads, before anything is written. When no reusable caller
      // barrier exists yet, the caller's active room works still capture its wait chain.
      const reusableCaller = parentWorkId !== undefined
        ? undefined
        : handle.listWorks({
            botId: callerBotId,
            kind: 'room_work',
            roomId: room.id,
            status: 'waiting',
            limit: 20,
          }).filter(w => isCallerWork(w)
            && (callerExchangeId === undefined || w.meta?.callerExchangeId === callerExchangeId))[0]
      const cycleCallerWorkId = parentWorkId ?? reusableCaller?.workId
      for (const { peer } of admitted) {
        if (waitsOnMember(handle, room.id, callerBotId, peer.id, cycleCallerWorkId !== undefined ? { callerWorkId: cycleCallerWorkId } : {})) {
          return { cycle: true, target: peer, parentWork: undefined }
        }
      }
      if (admitted.length === 0) {
        // Everything is a duplicate: merge content into the existing executions where they
        // can honestly consume it — never into a group `room_work` (its inbox is skipped,
        // the callee reads the room log), never into a `paused`/`needs_verification` work,
        // and never for a duplicate inside the same room, where the mention already stands
        // in the room log the callee reads.
        const kickTargets = []
        for (const dup of duplicates) {
          const existing = dup.existing
          if (existing === undefined || existing.roomId === room.id) continue
          if (typeof goalText !== 'string' || goalText.trim() === '') continue
          const merge = mergeDuplicateRevision(handle, {
            existing,
            callerBotId,
            roomId: room.id,
            roomName: room.name,
            text: stripLeadingMentions(String(goalText), roster).trim(),
            dedupKey: `room-revise:${randomUUID()}`,
            senderAddress: `room:${room.id}:${callerBotId}`,
            senderBotId: callerBotId,
            senderName: callerBot?.name ?? 'teammate',
          })
          dup.merged = merge.merged === true
          dup.mergeSkipped = merge.skipped
          if (merge.merged === true) kickTargets.push({ botId: dup.peer.id, workId: existing.workId })
        }
        return { cycle: false, duplicate: true, duplicates, parentWork: undefined, children: [], kickTargets }
      }
      const chainWork = ensureRoomChainWork(handle, room, callerBotId)
      let parentWork = parentWorkId ? getRoomWork(parentWorkId) : (reusableCaller ?? undefined)
      if (parentWork === undefined) {
        const callerId = `rw_caller_${randomUUID()}`
        parentWork = handle.createWork({
          workId: callerId,
          botId: callerBotId,
          kind: 'room_work',
          logicalAddress: `room:${room.id}:${callerBotId}`,
          status: 'waiting',
          priority: 'background',
          rootWorkId: chainWork.workId,
          roomId: room.id,
          originKind: 'group',
          visibility: isPrivateBot(callerBot) ? 'private' : 'room',
          privacyScoped: isPrivateBot(callerBot),
          sessionId: room.sessions?.[callerBotId],
          meta: {
            kind: CALLER_WORK_KIND,
            roomId: room.id,
            callerBotId,
            ...(callerExchangeId ? { callerExchangeId } : {}),
            ...(follows ? { follows } : {}),
          },
        }).work
      }
      const rootWorkId = parentWork.rootWorkId ?? chainWork.workId
      const children = []
      for (const { peer } of admitted) {
        const childId = `rw_call_${randomUUID()}`
        const childWork = handle.createWork({
          workId: childId,
          botId: peer.id,
          kind: 'room_work',
          logicalAddress: `room:${room.id}:${peer.id}`,
          status: 'running',
          priority: 'background',
          rootWorkId,
          parentWorkId: parentWork.workId,
          roomId: room.id,
          originKind: 'group',
          visibility: isPrivateBot(peer) ? 'private' : 'room',
          privacyScoped: isPrivateBot(peer),
          sessionId: room.sessions?.[peer.id],
          meta: {
            kind: CALL_WORK_KIND,
            roomId: room.id,
            callerBotId,
            calleeBotId: peer.id,
            parentWorkId: parentWork.workId,
            ...(goalKey !== undefined ? { goalKey } : {}),
            ...(claimKeys.length > 0 ? { claimKeys } : {}),
            ...(follows ? { follows } : {}),
          },
        }).work
        const callRes = handle.createCall({
          callId: `rc_${randomUUID()}`,
          parentWorkId: parentWork.workId,
          childWorkId: childWork.workId,
          callerBotId,
          calleeBotId: peer.id,
          returnAddress: returnAddress ?? parentWork.logicalAddress,
          visibleScope: isPrivateBot(peer) ? 'private' : 'room',
          roomId: room.id,
          required: true,
          meta: {
            kind: CALL_WORK_KIND,
            roomId: room.id,
            ...(follows ? { follows } : {}),
          },
        })
        children.push({ peer, work: childWork, call: callRes.call })
      }
      // Partial fan-out: merge the repeated input into each duplicate's existing execution
      // under the same rules as a full duplicate, so nothing is silently dropped.
      const kickTargets = []
      for (const dup of duplicates) {
        const existing = dup.existing
        if (existing === undefined || existing.roomId === room.id) continue
        if (typeof goalText !== 'string' || goalText.trim() === '') continue
        const merge = mergeDuplicateRevision(handle, {
          existing,
          callerBotId,
          roomId: room.id,
          roomName: room.name,
          text: stripLeadingMentions(String(goalText), roster).trim(),
          dedupKey: `room-revise:${randomUUID()}`,
          senderAddress: `room:${room.id}:${callerBotId}`,
          senderBotId: callerBotId,
          senderName: callerBot?.name ?? 'teammate',
        })
        dup.merged = merge.merged === true
        dup.mergeSkipped = merge.skipped
        if (merge.merged === true) kickTargets.push({ botId: dup.peer.id, workId: existing.workId })
      }
      return { cycle: false, parentWork, children, duplicates, kickTargets }
    })
    // The transaction has committed, so merged revisions are durable: wake each callee's
    // scheduler so an idle/queued/waiting existing execution picks its revision up promptly.
    for (const target of outcome?.kickTargets ?? []) {
      void rt.kickScheduler?.({ botId: target.botId, workId: target.workId })?.catch?.(() => {})
    }
    return outcome
  }

  const dedupeInviteSpeakers = (room, callerBotId, speakers, goalText, { priorDuplicates, excludeExchangeId, fullText, files } = {}) => {
    // A post already deduped at admission (a queued cold-round post) never scans or merges
    // again: the admission-time outcome is the single point of decision, so the input is
    // merged exactly once and the same speakers stay excluded however long the post waits.
    if (priorDuplicates !== undefined) {
      const duplicateIds = new Set(priorDuplicates.map(item => item.peer?.id ?? item).filter(Boolean))
      if (duplicateIds.size === 0) return { speakers, duplicates: [] }
      return { speakers: speakers.filter(peer => !duplicateIds.has(peer.id)), duplicates: priorDuplicates }
    }
    const handle = writableDb()
    if (handle === null || !callerBotId || speakers.length === 0 || typeof rt.scanDuplicateAdmission !== 'function') {
      return { speakers, duplicates: [] }
    }
    const callerBot = rt.botOf(callerBotId)
    const roster = Object.values(rt.state?.bots ?? {})
    const keySource = typeof fullText === 'string' && fullText.trim() !== '' ? fullText : String(goalText ?? '')
    const goalKey = normalizeGoalKey(stripLeadingMentions(keySource, roster))
    const claimKeys = extractClaimKeys(keySource)
    if (goalKey === undefined && claimKeys.length === 0) return { speakers, duplicates: [] }
    const outcome = handle.transaction(() => {
      const duplicates = []
      const admitted = []
      for (const peer of speakers) {
        const scan = rt.scanDuplicateAdmission(handle, { calleeBotId: peer.id, goalKey, claimKeys, callerBotId, excludeExchangeId })
        if (scan.collision !== undefined) {
          duplicates.push({ peer, existing: scan.collision.work, collision: scan.collision })
        } else {
          admitted.push(peer)
        }
      }
      const kickTargets = []
      for (const dup of duplicates) {
        const existing = dup.existing
        if (existing === undefined || existing.roomId === room.id) continue
        if (typeof goalText !== 'string' || goalText.trim() === '') continue
        const merge = mergeDuplicateRevision(handle, {
          existing,
          callerBotId,
          roomId: room.id,
          roomName: room.name,
          text: stripLeadingMentions(String(goalText), roster).trim(),
          dedupKey: `room-revise:${randomUUID()}`,
          senderAddress: `room:${room.id}:${callerBotId}`,
          senderBotId: callerBotId,
          senderName: callerBot?.name ?? 'teammate',
          ...(Array.isArray(files) && files.length > 0 ? { extraPayload: { files } } : {}),
        })
        dup.merged = merge.merged === true
        dup.mergeSkipped = merge.skipped
        if (merge.merged === true && !(existing.kind === 'task' && existing.status === 'idle')) {
          kickTargets.push({ botId: dup.peer.id, workId: existing.workId })
        }
      }
      return { admitted, duplicates, kickTargets }
    })
    for (const target of outcome?.kickTargets ?? []) {
      void rt.kickScheduler?.({ botId: target.botId, workId: target.workId })?.catch?.(() => {})
    }
    return { speakers: outcome?.admitted ?? speakers, duplicates: outcome?.duplicates ?? [] }
  }

  const registerInvites = (roomId, botIds, { posterId, text, round } = {}) => {
    if (typeof text !== 'string' || text.trim() === '') return
    for (const botId of botIds) {
      if (typeof botId !== 'string' || botId === '') continue
      const entry = { roomId, botId, posterId, text, round }
      const list = activeInvites.get(botId) ?? []
      // The dedup key is the (round, room, text) triple: two mentions of the same words in
      // DIFFERENT rounds are two separate executions (each arms its own turn), so an entry
      // of a newer round must never be folded into an older round's entry — otherwise the
      // older round's end-of-round cleanup would erase the newer execution's visibility.
      if (!list.some(item => item.roomId === roomId && item.text === text && item.round === round && item.consumedAt === undefined)) {
        list.push(entry)
        activeInvites.set(botId, list)
      }
    }
  }

  const inviteSnapshot = (roomId, botId) => new Set(
    (activeInvites.get(botId) ?? []).filter(entry => entry.roomId === roomId && entry.consumedAt === undefined),
  )

  const consumeInvites = (entries) => {
    if (entries === undefined || entries.size === 0) return
    const ts = Date.now()
    for (const entry of entries) {
      if (entry.consumedAt === undefined) entry.consumedAt = ts
    }
  }

  const dropRoundInvites = (round) => {
    // Retire ONLY entries that belong to this exact round object. A round ends only after
    // every turn it armed has finished, so both consumed and unconsumed entries of THIS
    // round are dead either way — while entries of any other round (registered for a round
    // that started or posts that arrived during this round's execution) are keyed by their
    // own round object and are never touched here. The single exception: entries handed to
    // a turn that outlives its round (deferred consumption, see `pendingLateTurnInvites`)
    // are STILL being executed by that turn — they are never dropped here, and retire only
    // when the late turn actually ends.
    for (const [botId, list] of activeInvites) {
      const kept = list.filter(entry => entry.round !== round || inviteProtectedFromRoundClose(entry))
      if (kept.length !== list.length) {
        if (kept.length === 0) activeInvites.delete(botId)
        else activeInvites.set(botId, kept)
      }
    }
  }

  const deferDeliveryFinalizationForLateTurn = (exchangeId, finalize, onDrop) => {
    if (typeof exchangeId !== 'string' || exchangeId === '' || typeof finalize !== 'function') return
    pendingLateTurnDeliveries.set(exchangeId, {
      finalize,
      ...(typeof onDrop === 'function' ? { onDrop } : {}),
    })
    if (pendingLateTurnDeliveries.size > 500) {
      pendingLateTurnDeliveries.delete(pendingLateTurnDeliveries.keys().next().value)
    }
  }

  const finalizeLateTurnDelivery = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    const entry = pendingLateTurnDeliveries.get(exchangeId)
    if (entry === undefined) return
    pendingLateTurnDeliveries.delete(exchangeId)
    entry.finalize()
  }

  const dropLateTurnDelivery = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    const entry = pendingLateTurnDeliveries.get(exchangeId)
    if (entry === undefined) return
    pendingLateTurnDeliveries.delete(exchangeId)
    entry.onDrop?.()
  }

  const rememberEndedLateRoomExchange = (exchangeId) => {
    endedLateRoomExchanges.add(exchangeId)
    if (endedLateRoomExchanges.size > 500) endedLateRoomExchanges.delete(endedLateRoomExchanges.values().next().value)
  }

  const deferInvitesForLateTurn = (exchangeId, entries) => {
    if (typeof exchangeId !== 'string' || exchangeId === '' || entries === undefined || entries.size === 0) return
    if (endedLateRoomExchanges.delete(exchangeId)) {
      consumeInvites(entries)
      return
    }
    pendingLateTurnInvites.set(exchangeId, entries)
    if (pendingLateTurnInvites.size > 500) pendingLateTurnInvites.delete(pendingLateTurnInvites.keys().next().value)
  }

  const consumeLateTurnInvites = (exchangeId) => {
    const entries = pendingLateTurnInvites.get(exchangeId)
    if (entries === undefined) return
    pendingLateTurnInvites.delete(exchangeId)
    consumeInvites(entries)
  }

  const finishLateRoomExchange = (exchangeId, { publishing = false } = {}) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    if (!publishing) {
      finishExternalInviteExchange(exchangeId, 'stopped')
      dropLateTurnDelivery(exchangeId)
    }
    if (pendingLateTurnInvites.has(exchangeId)) {
      consumeLateTurnInvites(exchangeId)
    } else {
      rememberEndedLateRoomExchange(exchangeId)
    }
  }

  const inviteProtectedFromRoundClose = (entry) => {
    for (const entries of pendingLateTurnInvites.values()) {
      if (entries.has(entry)) return true
    }
    return false
  }

  const bumpRoomStopGen = (roomId) => {
    if (typeof roomId === 'string' && roomId !== '') {
      roomStopGen.set(roomId, (roomStopGen.get(roomId) ?? 0) + 1)
    }
  }

  const rt_roomStopGenOf = roomId => roomStopGen.get(roomId) ?? 0

  const isPostStoppedByRoomGen = (room, post) => {
    if (post === null || typeof post !== 'object') return false
    if (stoppedDequeuedPosts.has(post) || isStoppedRelay(post)) return true
    if (post.botId === undefined && post.kickoff !== true) {
      const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
      const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
      return deps.isRoomIdentityCancelled(room, { inboxId, rpcId })
    }
    const currentGen = roomStopGen.get(room.id) ?? 0
    return isBotPendingPost(post) && Number.isInteger(post.stopGen) && post.stopGen < currentGen
  }

  const noteDequeuedPosts = (roundKey, roomId, posts) => {
    if (roundKey === undefined || roundKey === null || !Array.isArray(posts) || posts.length === 0) return
    let byRoom = inflightDequeuedPosts.get(roundKey)
    if (byRoom === undefined) inflightDequeuedPosts.set(roundKey, byRoom = new Map())
    const list = byRoom.get(roomId) ?? []
    list.push(...posts)
    byRoom.set(roomId, list)
    if (inflightDequeuedPosts.size > 200) inflightDequeuedPosts.delete(inflightDequeuedPosts.keys().next().value)
  }

  const clearDequeuedPost = (roundKey, roomId, post) => {
    const byRoom = inflightDequeuedPosts.get(roundKey)
    const list = byRoom?.get(roomId)
    if (list === undefined) return
    const at = list.indexOf(post)
    if (at !== -1) list.splice(at, 1)
    if (list.length === 0) byRoom.delete(roomId)
    if (byRoom.size === 0) inflightDequeuedPosts.delete(roundKey)
  }

  const sweepDequeuedPosts = (roundKey) => {
    inflightDequeuedPosts.delete(roundKey)
  }

  const rekeyDequeuedPosts = (fromKey, toKey) => {
    if (fromKey === toKey) return
    const lane = inflightDequeuedPosts.get(fromKey)
    if (lane === undefined) return
    inflightDequeuedPosts.delete(fromKey)
    if (toKey === undefined || toKey === null) return
    const existing = inflightDequeuedPosts.get(toKey) ?? new Map()
    for (const [roomId, list] of lane) {
      const merged = existing.get(roomId) ?? []
      merged.push(...list.filter(post => !merged.includes(post)))
      existing.set(roomId, merged)
    }
    inflightDequeuedPosts.set(toKey, existing)
  }

  const scanGroupInvites = (botId, { excludeExchangeId } = {}) => {
    if (typeof botId !== 'string' || botId === '') return []
    const out = []
    const push = (roomId, posterId, text) => {
      if (typeof text !== 'string' || text.trim() === '') return
      if (out.some(item => item.roomId === roomId && item.text === text)) return
      out.push({ roomId, posterId, text })
    }
    for (const entry of activeInvites.get(botId) ?? []) {
      if (entry.consumedAt !== undefined) continue
      if (rt.roomOf(entry.roomId) === undefined) continue
      push(entry.roomId, entry.posterId, entry.text)
    }
    const everyone = new Map()
    const membersOf = (room) => {
      if (!everyone.has(room.id)) everyone.set(room.id, room.members.map(rt.botOf).filter(Boolean))
      return everyone.get(room.id)
    }
    const postInvitesBot = (room, post) => {
      if (post.logged !== undefined || isStoppedRelay(post)) return false
      if (post.botId === botId) return false
      if (post.kickoff === true || post.goal !== undefined) return false
      // Genuine non-delegation progress/status notices never carry an assignment, so they
      // are skipped — but an explicit group delegation (`delegate_work` in a group) IS the
      // assignment: `callInGroup` posts it with `progress: true` because the posting Bot is
      // mid-turn, and skipping it here left the queued delegation invisible to admission
      // dedup, so a repeat cold-round delegation escaped the duplicate receipt.
      if ((post.progress === true && post.explicitDelegate !== true) || post.late === true || post.quiet === true) return false
      if (post.failed !== undefined || post.resumed === true || post.stopped === true || post.done === true) return false
      if (post.resumedPause === true) return false
      if ((post.dedupDuplicateIds ?? []).includes(botId)) return false
      const members = membersOf(room)
      let opened
      if (post.botId === undefined) {
        const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions: mentionsIn(String(post.text ?? ''), members) })
        opened = { speakers: addressedMembers(invite, members), kind: 'invite' }
      } else {
        opened = deps.openingCall(room, { ...post, botId: post.botId })
      }
      if (opened.kind !== 'invite' && opened.kind !== 'call') return false
      return opened.speakers.some(peer => peer.id === botId)
    }
    const scanPosts = (roomId, posts) => {
      const room = rt.roomOf(roomId)
      if (room === undefined) return
      for (const post of posts ?? []) {
        // The post being deduped right now is never evidence against itself: admission
        // passes its exchange identity so the scan only sees OTHER executions.
        if (excludeExchangeId !== undefined && post.exchangeId === excludeExchangeId) continue
        const text = String(post.fullText ?? post.text ?? '')
        if (text.trim() === '') continue
        if (postInvitesBot(room, post)) push(roomId, post.botId, text)
      }
    }
    for (const [roomId, posts] of rt.roomInbox ?? []) scanPosts(roomId, posts)
    for (const [roomId, posts] of laterPosts) scanPosts(roomId, posts)
    // Posts mid-flight between queue removal and durable admission (see above) must count
    // exactly as if they still sat in their queue: zero visibility gap.
    for (const byRoom of inflightDequeuedPosts.values()) {
      for (const [roomId, posts] of byRoom) scanPosts(roomId, posts)
    }
    // Posts actually queue in the group Session's own inbox: they only reach `roomInbox`
    // once the Session takes them up, which can be arbitrarily late while the Session is
    // busy. Scan both lanes so the whole queued window is visible to admission dedup.
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      if (!Array.isArray(room.members) || !room.members.includes(botId)) continue
      const sessionId = rt.sessionOfRoom?.(room)
      if (typeof sessionId !== 'string' || sessionId === '') continue
      const agent = rt.ctx?.get?.('agents')?.get?.(sessionId)
      for (const lane of [agent?.inbox?.nextTurn, agent?.inbox?.nextStep]) {
        for (const msg of Array.isArray(lane) ? lane : []) {
          const src = msg?.source
          if (excludeExchangeId !== undefined && src?.exchangeId === excludeExchangeId) continue
          if (src?.kind === SOURCE_KIND && src.role === 'post') {
            if ((src.dedupDuplicateIds ?? []).includes(botId)) continue
            const raw = typeof src.fullText === 'string' && src.fullText.trim() !== ''
              ? src.fullText
              : textOf(msg.content).replace(/^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/, '')
            if (raw.trim() === '') continue
            if (postInvitesBot(room, { ...src, botId: src.senderSessionId, text: raw })) push(room.id, src.senderSessionId, raw)
          } else if (src?.kind === 'user') {
            const text = textOf(msg.content)
            if (text.trim() === '') continue
            if (postInvitesBot(room, { botId: undefined, text })) push(room.id, undefined, text)
          }
        }
      }
    }
    return out
  }

  const recordParentResult = (parentWorkId, { botId, name, seq, worked = false }) => {
    const handle = writableDb()
    if (handle === null || !parentWorkId) return
    const work = handle.getWork(parentWorkId)
    if (!work || TERMINAL_STATUSES.has(work.status)) return
    handle.updateApiMeta(parentWorkId, (prev) => {
      const done = Array.isArray(prev.done) ? [...prev.done] : []
      const doneIds = Array.isArray(prev.doneIds) ? [...prev.doneIds] : []
      const results = Array.isArray(prev.results) ? [...prev.results] : []
      if (name && !done.includes(name)) done.push(name)
      if (botId && !doneIds.includes(botId)) doneIds.push(botId)
      if (Number.isInteger(seq) && !results.some(item => item.seq === seq)) {
        results.push({ name: name ?? rt.botOf(botId)?.name ?? 'Bot', botId, seq })
      }
      return {
        ...prev,
        done,
        doneIds,
        results,
        worked: prev.worked === true || worked === true,
      }
    })
  }

  const wakeSnapshotOfParent = (parentWorkId) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || !parentWorkId) return undefined
    const work = handle.getWork(parentWorkId)
    if (!work) return undefined
    const state = work.apiMeta ?? {}
    const names = Array.isArray(state.done) ? state.done : []
    const results = Array.isArray(state.results) ? state.results : []
    if (names.length === 0 && results.length === 0) return undefined
    return { names: [...names], results: [...results], worked: state.worked === true }
  }

  const checkProgressStagnation = (room, workId, { callerId, calleeId, text = '', changes, failure } = {}) => {
    const handle = writableDb()
    if (handle === null || !workId) return { paused: false }
    const work = handle.getWork(workId)
    if (!work || TERMINAL_STATUSES.has(work.status)) return { paused: false }
    const root = handle.getWork(work.rootWorkId ?? work.workId) ?? work
    const workspaceDigest = changes !== undefined
      ? `changes:${digestOf(JSON.stringify(changes))}`
      : 'no-file-changes'
    const outputDigest = digestOf(String(text ?? '').trim().replace(/\s+/g, ' '))
    const errorSignature = failure?.code ?? ''
    const check = handle.recordProgressCheck({
      workId,
      unresolvedKey: `room:${room.id}:${callerId ?? 'user'}->${calleeId ?? work.botId}`,
      workspaceDigest,
      outputDigest,
      errorSignature,
      revision: root.revision,
      pauseOnStagnation: true,
    })
    if (check.paused) {
      const fromBot = callerId ? rt.botOf(callerId) : undefined
      const toBot = calleeId ? rt.botOf(calleeId) : rt.botOf(work.botId)
      deps.say(room, {
        who: 'DS Bot',
        kind: 'notice',
        reason: 'paused',
        cause: 'no_progress',
        from: fromBot?.name ?? toBot?.name ?? 'Bot',
        about: fromBot?.id ?? toBot?.id,
        count: check.count,
        limit: check.threshold,
        names: toBot ? [toBot.name] : [],
      })
      saveSoon()
    }
    return check
  }

  const rememberExplicitCall = (exchangeId, targetId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '' || typeof targetId !== 'string' || targetId === '') return
    let set = explicitCallsByExchange.get(exchangeId)
    if (set === undefined) {
      set = new Set()
      explicitCallsByExchange.set(exchangeId, set)
      if (explicitCallsByExchange.size > 200) explicitCallsByExchange.delete(explicitCallsByExchange.keys().next().value)
    }
    set.add(targetId)
  }

  const explicitCallsOf = exchangeId => (typeof exchangeId === 'string' && exchangeId !== ''
    ? explicitCallsByExchange.get(exchangeId) ?? rt.roomWaiters?.get(exchangeId)?.explicitCalls
    : undefined)

  const rememberMissedExchange = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return
    missedExchanges.add(exchangeId)
    if (missedExchanges.size > 200) missedExchanges.delete(missedExchanges.values().next().value)
  }

  const activeWorkIdForSession = (sessionId, info) => {
    const explicit = info?.workId ?? info?.work ?? info?.batchKey
    if (typeof explicit === 'string' && explicit !== '') return explicit
    if (info?.role === 'secret') return undefined
    const owner = rt.groupOwners.get(sessionId)
    if (owner === undefined) return undefined
    const waiter = info?.role === 'room' ? rt.roomWaiters.get(info.exchangeId) : undefined
    if (waiter?.slot?.workId !== undefined) return waiter.slot.workId
    // An ordinary user-invited room turn (`askedBy === undefined`) has no `room_call` work;
    // never steal an unrelated steered `room_call` queued for the next turn, but DO preserve
    // an open top-level `rw_caller_*` this member opened via `delegate_work` during this turn.
    if (info?.role === 'room' && info.askedBy === undefined) {
      const works = listActiveRoomWorks(owner.roomId, { botId: owner.botId })
      return works.find(w => isCallerWork(w) && openChildWaitsOf(w.workId).length > 0)?.workId
    }
    const works = listActiveRoomWorks(owner.roomId, { botId: owner.botId })
    return works.find(isCallWork)?.workId ?? works[0]?.workId
  }

  const notePendingChildRelay = (parentWorkId, exchangeId) => {
    if (!parentWorkId || !exchangeId) return
    let set = pendingQueuedChildRelays.get(parentWorkId)
    if (set === undefined) pendingQueuedChildRelays.set(parentWorkId, set = new Set())
    set.add(exchangeId)
  }

  const noteTurnEndParked = (workId, detail = {}) => {
    if (typeof workId !== 'string' || workId === '') return
    turnEndParkedCallers.delete(workId)
    turnEndParkedCallers.set(workId, detail)
    if (turnEndParkedCallers.size > 500) turnEndParkedCallers.delete(turnEndParkedCallers.keys().next().value)
  }

  const clearPendingChildRelay = (parentWorkId, exchangeId) => {
    if (!parentWorkId) return
    const set = pendingQueuedChildRelays.get(parentWorkId)
    if (set === undefined) return
    if (exchangeId === undefined) {
      pendingQueuedChildRelays.delete(parentWorkId)
      releaseOrphanedCallerWork(parentWorkId)
      return
    }
    set.delete(exchangeId)
    if (set.size === 0) {
      pendingQueuedChildRelays.delete(parentWorkId)
      // A cold-round relay resolving to NOTHING (every target deduplicated: no child work,
      // no wait, no result) must not leave the parent parked on an obligation that never
      // existed — re-evaluate right here, because the end-of-turn evaluation that parked it
      // only re-runs on events that will never come for a childless caller.
      releaseOrphanedCallerWork(parentWorkId)
    }
  }

  function releaseOrphanedCallerWork(parentWorkId) {
    if (!turnEndParkedCallers.has(parentWorkId)) return
    const handle = writableDb()
    if (handle === null) return
    const work = handle.getWork(parentWorkId)
    if (work === undefined || (!isCallerWork(work) && !isCallWork(work))) return
    if (work.status !== 'waiting' && !(work.status === 'queued' && roomClarification(parentWorkId, 'answer') !== undefined)) return
    const parked = turnEndParkedCallers.get(parentWorkId) ?? {}
    turnEndParkedCallers.delete(parentWorkId)
    if (openChildWaitsOf(parentWorkId).length > 0 || handle.listWaits({ workId: parentWorkId, status: 'open' }).length > 0) return
    if ((pendingQueuedChildRelays.get(parentWorkId)?.size ?? 0) > 0) return
    const room = rt.roomOf(work.roomId)
    if (room === undefined) return
    const member = rt.botOf(work.botId)
    const answer = resumeRoomClarificationAnswer(parentWorkId)
    if (answer !== undefined) {
      void answer
      return
    }
    if (unreadChildResultsOf(parentWorkId).length > 0) {
      void resumeParentWithUnreadResults(room, member, work).catch(error => rt.warn('ds-bot: resuming a released group parent failed: %s', error))
      return
    }
    void settleRoomCallWork(room, parentWorkId, parked.outcome ?? 'done', {
      member,
      ...(typeof parked.text === 'string' && parked.text !== '' ? { text: parked.text } : {}),
      ...(typeof parked.seq === 'number' ? { seq: parked.seq } : {}),
      ...(parked.worked === true ? { worked: true } : {}),
      ...(parked.error !== undefined ? { error: parked.error } : {}),
    })
      .catch(error => rt.warn('ds-bot: settling an orphaned group caller failed: %s', error))
  }

  const hasDeliveredResultWake = (resultWorkId) => {
    if (typeof resultWorkId !== 'string' || resultWorkId === '') return false
    return deliveredResultWakes.has(resultWorkId)
  }

  const markResultWakeDelivered = (resultWorkId) => {
    if (typeof resultWorkId !== 'string' || resultWorkId === '') return true
    if (deliveredResultWakes.has(resultWorkId)) return false
    deliveredResultWakes.add(resultWorkId)
    if (deliveredResultWakes.size > 500) deliveredResultWakes.delete(deliveredResultWakes.values().next().value)
    return true
  }

  const hasPendingChildWork = (workId) => {
    if (!workId) return false
    if ((pendingQueuedChildRelays.get(workId)?.size ?? 0) > 0) return true
    return openChildWaitsOf(workId).length > 0
  }

  const unreadChildResultsOf = (workId) => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || !workId) return []
    return handle.listInbox(workId, { unreadOnly: true, includeNotes: false })
      .filter(msg => msg.kind === 'result')
  }

  const maxUnreadResultSeq = (workId) => unreadChildResultsOf(workId).reduce((m, r) => Math.max(m, r.seq), 0)

  const findWaitingSynthesisSlot = (workId) => {
    if (!workId) return undefined
    for (const round of rt.roomProgress.values()) {
      if (round.closed) continue
      const slot = round.slots.findLast(s => s.workId === workId && s.resumedUpstream === true && s.status === 'waiting')
      if (slot !== undefined) return slot
    }
    return undefined
  }

  const mergeWakeIntoSlot = (slot, wake, throughSeq = 0) => {
    if (slot === undefined) return
    if (wake !== undefined) {
      if (slot.finished === undefined) {
        slot.finished = {
          names: [...(wake.names ?? [])],
          results: [...(wake.results ?? [])],
          worked: wake.worked === true,
        }
      } else {
        const mergedResults = [...new Map(
          [...(slot.finished.results ?? []), ...(wake.results ?? [])].map(r => [`${r.botId ?? ''}:${r.seq ?? ''}:${r.name ?? ''}`, r]),
        ).values()]
        slot.finished = {
          names: [...new Set([...(slot.finished.names ?? []), ...(wake.names ?? [])])],
          results: mergedResults,
          worked: slot.finished.worked === true || wake.worked === true,
        }
      }
      if (slot.finished.names.length > 0) slot.note = deps.finishedNote(slot.finished.names)
    }
    if (Number.isInteger(throughSeq) && throughSeq > (slot.throughSeq ?? 0)) {
      slot.throughSeq = throughSeq
    }
    // Keep any queued close-race carry-over post aligned with the merged wake snapshot and generation.
    if (Array.isArray(slot.pendingResultPosts) && slot.pendingResultPosts.length > 0 && slot.workId !== undefined) {
      for (const pending of slot.pendingResultPosts) {
        if (pending.resumeWorkId === slot.workId || pending.parentWorkId === slot.workId) {
          if (slot.finished !== undefined) pending.wakeSnapshot = slot.finished
          if (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) pending.throughSeq = slot.throughSeq
        }
      }
    }
  }

  const claimSynthesisWake = (workId, maxSeq, { wake } = {}) => {
    if (!workId || !(maxSeq > 0)) return { action: 'skip' }
    if ((synthesisWakeSeq.get(workId) ?? 0) >= maxSeq) return { action: 'skip' }
    const waitingSlot = findWaitingSynthesisSlot(workId)
    if (waitingSlot !== undefined) {
      mergeWakeIntoSlot(waitingSlot, wake, maxSeq)
      synthesisWakeSeq.set(workId, maxSeq)
      return { action: 'merged' }
    }
    synthesisWakeSeq.set(workId, maxSeq)
    return { action: 'wake' }
  }

  const releaseSynthesisWake = (workId, maxSeq) => {
    if (workId && synthesisWakeSeq.get(workId) === maxSeq) synthesisWakeSeq.delete(workId)
  }

  const consumeParentResults = (workId, maxSeq, consumedFinished) => {
    const handle = writableDb()
    if (handle === null || !workId || !(maxSeq > 0)) return
    if ((synthesisWakeSeq.get(workId) ?? 0) <= maxSeq) synthesisWakeSeq.delete(workId)
    try {
      handle.ackInbox(workId, maxSeq)
      const remainingUnread = unreadChildResultsOf(workId)
      if (remainingUnread.length === 0) {
        handle.updateApiMeta(workId, prev => ({
          ...prev,
          done: [],
          doneIds: [],
          results: [],
          worked: false,
        }))
      } else {
        const remainingDoneUnread = remainingUnread.filter(r => r.payload?.outcome === 'done')
        const consumedSeqs = new Set((consumedFinished?.results ?? []).map(r => r.seq).filter(Number.isInteger))
        const remainingDoneBotIds = new Set(remainingDoneUnread.map(r => r.senderBotId).filter(Boolean))
        handle.updateApiMeta(workId, (prev) => {
          const prevResults = Array.isArray(prev.results) ? prev.results : []
          const keptResults = prevResults.filter(r => !consumedSeqs.has(r.seq) && remainingDoneBotIds.has(r.botId))
          const keptIds = [...new Set([...remainingDoneBotIds, ...keptResults.map(r => r.botId).filter(Boolean)])]
          const keptNames = [...new Set(keptIds.map(id => rt.botOf(id)?.name).filter(Boolean))]
          return {
            ...prev,
            done: keptNames,
            doneIds: keptIds,
            results: keptResults,
            worked: keptResults.length > 0 ? prev.worked === true : false,
          }
        })
      }
    } catch { /* best-effort */ }
  }

  async function resumeParentWithUnreadResults(room, member, work, { round, signal } = {}) {
    const handle = writableDb()
    if (handle === null || !work?.workId) return false
    const latest = handle.getWork(work.workId)
    if (!latest || TERMINAL_STATUSES.has(latest.status) || isHeldRoomStatus(latest.status)) {
      return false
    }
    if (openChildWaitsOf(latest.workId).length > 0 || handle.listWaits({ workId: latest.workId, status: 'open' }).length > 0) {
      return false
    }
    const answer = roomClarification(latest.workId, 'answer')
    if (answer !== undefined) {
      await wakeRoomClarification(latest.workId, 'answer', answer)
      return true
    }
    const unreadResults = unreadChildResultsOf(latest.workId)
    if (unreadResults.length === 0) return false
    const maxSeq = unreadResults.reduce((m, r) => Math.max(m, r.seq), 0)
    const wake = wakeSnapshotOfParent(latest.workId)
    if (wake === undefined || member === undefined || !room.members.includes(member.id)) {
      synthesisWakeSeq.delete(latest.workId)
      if (maxSeq > 0) {
        try { handle.ackInbox(latest.workId, maxSeq) } catch { /* best-effort */ }
      }
      const anyFailed = unreadResults.some(r => r.payload?.outcome === 'failed')
      await settleRoomCallWork(room, latest.workId, anyFailed ? 'failed' : 'stopped', { round, signal, member })
      return true
    }
    const claimed = claimSynthesisWake(latest.workId, maxSeq, { wake })
    if (claimed.action === 'skip') return false
    if (claimed.action === 'merged') {
      if (latest.status === 'queued') handle.claimReady({ workId: latest.workId, owner: 'groups:round' })
      return true
    }
    if (latest.status === 'running') handle.parkWaiting(latest.workId)
    if (latest.status === 'queued') handle.claimReady({ workId: latest.workId, owner: 'groups:round' })
    const activeRound = (round !== undefined && !round.closed && !round.abort?.signal.aborted)
      ? round
      : deps.runningRound(room.id)
    const carrier = rt.botOf(wake.results.at(-1)?.botId ?? unreadResults.at(-1)?.senderBotId) ?? member
    const pendingPost = {
      botId: carrier.id,
      name: carrier.name,
      text: '',
      late: true,
      done: true,
      logged: wake.results.at(-1)?.seq ?? room.seq,
      askedBy: member.id,
      batch: latest.workId,
      route: roomResult(member.id, latest.workId),
      parentWorkId: latest.workId,
      wakeSnapshot: wake,
      throughSeq: maxSeq,
      resumeWorkId: latest.workId,
      resumeBy: latest.meta?.callerBotId,
    }
    if (activeRound !== undefined && !activeRound.closed && !activeRound.abort?.signal.aborted) {
      deps.callIn(activeRound, [member], deps.finishedNote(wake.names), undefined, {
        resumeWorkId: latest.workId,
        resumeBy: latest.meta?.callerBotId,
      })
      deps.giveResults(activeRound, member.id, wake, latest.workId, maxSeq)
      const attached = deps.attachResultWake(activeRound, member.id, {
        workId: latest.workId,
        pendingPost,
      })
      if (attached && !activeRound.closed && !activeRound.abort?.signal.aborted) return true
    }
    await deps.postToRoom(room, carrier, '', {
      late: true,
      done: true,
      askedBy: member.id,
      batch: latest.workId,
      route: roomResult(member.id, latest.workId),
      parentWorkId: latest.workId,
      wakeSnapshot: wake,
      throughSeq: maxSeq,
      resumeWorkId: latest.workId,
      resumeBy: latest.meta?.callerBotId,
    }).catch((err) => {
      if (!err?.delivered) releaseSynthesisWake(latest.workId, maxSeq)
      rt.warn('ds-bot: waking group parent %s with unread child results failed: %s', latest.workId, err)
    })
    return true
  }

  const workingIn = room => room.members.flatMap((id) => {
    const sessionId = room.sessions?.[id]
    const entry = rt.live.get(sessionId)
    const bot = rt.botOf(id)
    if (bot === undefined) return []
    if (entry?.turn !== undefined) return [{ bot, since: entry.since ?? Date.now() }]
    if ((sessionId !== undefined && rt.hasSubagents?.(sessionId)) || rt.hasRoomTasks?.(room.id, id) === true) {
      const workSince = rt.roomWorkView?.()?.[room.id]?.find(item => item.botId === id)?.since
      return [{ bot, since: workSince ?? Date.now() }]
    }
    return []
  })

  const activeInRoom = (room, botId, ignoreTaskId, { ignoreSessionSwitch } = {}) => {
    if (room === undefined || !room.members.includes(botId)) return false
    const sessionId = room.sessions?.[botId]
    if (sessionId !== undefined) {
      const liveEntry = rt.live.get(sessionId)
      if (liveEntry?.turn !== undefined || liveEntry?.pending !== undefined) return true
      if (rt.hasSubagents?.(sessionId) === true) return true
    }
    if (rt.hasRoomTasks?.(room.id, botId, ignoreTaskId) === true) return true
    if (sessionId !== undefined && (rt.unreadOf?.(sessionId) ?? []).some((args) => {
      if (missedExchanges.has(args.exchangeId)) return false
      const samePartStalled = rt.isSamePartStalledSwitch?.(sessionId) === true
      // Direct `rt.deliver()` entries in `pendingDirectBySession` lack `workId`; once a
      // same-part switch stalls before `user/message` clears the entry, ignore it so
      // `activeInRoom` does not stay wedged forever.
      if (args.workId === undefined && samePartStalled) return false
      // Non-group coordDb work queued behind a same-part stalled switch (or an in-flight
      // manual /new-part rotation off that part) is held in SQLite until the new part opens;
      // it must not make the member appear busy and deadlock /new-part recovery.
      if (args.workId !== undefined && (samePartStalled || ignoreSessionSwitch === sessionId)) {
        const work = existingDb()?.getWork?.(args.workId)
        if (work !== undefined && work.status === 'queued' && !(work.kind === 'room_work' && work.originKind === 'group')) {
          return false
        }
      }
      return true
    })) return true
    if ([...rt.roomProgress.values()].some(round => round.roomId === room.id
      && round.slots.some(slot => slot.id === botId && (slot.status === 'waiting' || slot.status === 'speaking')))) return true
    return false
  }

  const isLiveSessionWorkSignal = (sid, { ignoreSessionSwitch } = {}) => {
    if (typeof sid !== 'string' || sid === '') return false
    const liveEntry = rt.live.get(sid)
    if (liveEntry?.turn !== undefined || liveEntry?.pending !== undefined) return true
    if ((rt.runningJobs?.(sid)?.length ?? 0) > 0) return true
    if (rt.waitsForApproval?.(sid) === true || rt.hasPendingApproval?.(sid) === true) return true
    if (rt.hasSubagents?.(sid) === true) return true
    if (rt.state?.questions?.[sid] !== undefined || rt.state?.views?.[sid] !== undefined) return true
    if ((ignoreSessionSwitch !== sid && rt.isSwitchingPart?.(sid) === true) || rt.isHandingOff?.(sid) === true) return true
    const workAgent = ctx.get?.('agents')?.get?.(sid)
    if (workAgent !== undefined) {
      if (workAgent.status === 'running') return true
      const ignoreParkedInbox = ignoreSessionSwitch === sid || rt.isSamePartStalledSwitch?.(sid) === true
      if (!ignoreParkedInbox
        && ((workAgent.inbox?.nextStep?.length ?? 0) > 0
          || (workAgent.inbox?.nextTurn?.length ?? 0) > 0)) {
        return true
      }
    }
    return false
  }

  const hasInFlightRoomMemberFence = (room, botId, options = {}) => {
    if (room === undefined || !room.members.includes(botId)) return false
    const memberSid = room.sessions?.[botId]
    if (memberSid !== undefined && retryingRoomSessions.has(memberSid)) return true
    if ((activeGroupDeliveries.get(`${room.id}:${botId}`) ?? 0) > 0) return true
    if ((pendingRoomPosts.get(room.id) ?? 0) > 0) return true
    if (finalizing.has(room.id)) return true
    if ((rt.roomInbox?.get(room.id)?.length ?? 0) > 0 || (laterPosts.get(room.id)?.length ?? 0) > 0) return true
    for (const byRoom of inflightDequeuedPosts.values()) {
      if ((byRoom.get(room.id)?.length ?? 0) > 0) return true
    }
    const roomSid = rt.sessionOfRoom?.(room)
    if (typeof roomSid === 'string' && roomSid !== '') {
      if (rt.live.get(roomSid)?.turn !== undefined) return true
      const roomAgent = ctx.get?.('agents')?.get?.(roomSid)
      if ((roomAgent?.status !== undefined && roomAgent.status !== 'idle')
        || (roomAgent?.inbox?.nextTurn?.length ?? 0) > 0
        || (roomAgent?.inbox?.nextStep?.length ?? 0) > 0) {
        return true
      }
    }
    if ([...rt.roomProgress.values()].some(round => round.roomId === room.id && round.starting === true)) return true
    if (activeInRoom(room, botId, undefined, options)) return true
    for (const waiter of rt.roomWaiters.values()) {
      if (waiter.roomId === room.id && waiter.botId === botId) return true
    }
    return false
  }

  const isLiveRoomDelegationWork = (handle, room, botId, memberSid, work, options = {}) => {
    if (!isDelegationWork(work) || isHeldRoomStatus(work.status)) return false
    if (adoptedRoomMonitors.has(work.workId)) return true
    if (rt.hasActiveWorkClaim?.(work.workId, work.claimToken) === true) return true
    if (rt.isAdoptingLiveWork?.() === true) return true
    if (typeof handle.listWaits === 'function' && handle.listWaits({ workId: work.workId, status: 'open', limit: 1 }).length > 0) {
      return true
    }
    if (hasPendingChildWork(work.workId)) return true
    if (typeof handle.listInbox === 'function' && handle.listInbox(work.workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length > 0) {
      return true
    }
    if (unreadChildResultsOf(work.workId).length > 0) return true
    const { asking, answer } = pendingRoomClarification(handle, work.workId)
    if (asking || answer !== undefined) return true
    const workSids = new Set([work.sessionId, memberSid].filter(sid => typeof sid === 'string' && sid !== ''))
    for (const sid of workSids) {
      if (isLiveSessionWorkSignal(sid, options)) return true
    }
    if (!warnedWedgedRoomWorks.has(work.workId)) {
      warnedWedgedRoomWorks.add(work.workId)
      if (warnedWedgedRoomWorks.size > 200) warnedWedgedRoomWorks.delete(warnedWedgedRoomWorks.values().next().value)
      rt.warn('ds-bot: ignoring wedged %s room_work %s for %s in %s with no live turn, waiter, or open waits', work.status, work.workId, botId, room.id)
    }
    return false
  }

  const isRoomMemberActive = (roomId, botId, options = {}) => {
    const room = rt.roomOf(roomId)
    if (room === undefined || !room.members.includes(botId)) return false
    if (hasInFlightRoomMemberFence(room, botId, options)) return true
    const memberSid = room.sessions?.[botId]
    const handle = existingDb()
    if (handle === null) {
      if (rt.hasExistingCoordDb?.() === true || rt.coordDbError?.() != null) {
        // Fail closed when a coordination DB exists on disk (or failed to open) so we
        // never rotate a member whose active group work could not be verified.
        rt.warn('ds-bot: coordination database unavailable while checking active group work for %s in %s', botId, room.id)
        return true
      }
    } else {
      try {
        const works = handle.listWorks({ botId, kind: 'room_work', roomId: room.id, activeOnly: true, limit: null })
        if (works.some(work => isLiveRoomDelegationWork(handle, room, botId, memberSid, work, options))) {
          return true
        }
      } catch (error) {
        // Fail closed on unexpected coordination DB errors so we never rotate a member
        // whose active group work status could not be verified.
        rt.warn('ds-bot: could not check active group work for %s in %s: %s', botId, room.id, error)
        return true
      }
    }
    return false
  }

  async function reconcileWedgedRoomWorks(roomId, botId, options = {}) {
    const canReconcile = () => {
      const currentRoom = rt.roomOf(roomId)
      if (currentRoom === undefined || rt.deletingRooms?.has(roomId) || rt.readOnly?.() !== undefined) return undefined
      if (!currentRoom.members.includes(botId)) return undefined
      if (hasInFlightRoomMemberFence(currentRoom, botId, options)) return undefined
      return currentRoom
    }
    const room = canReconcile()
    if (room === undefined) return 0
    const handle = existingWritableDb()
    if (handle === null) return 0
    const member = rt.botOf(botId)
    let works
    try {
      works = handle.listWorks({ botId, kind: 'room_work', roomId: room.id, activeOnly: true, limit: null })
    } catch {
      return 0
    }
    let reconciled = 0
    for (const snapshot of works) {
      const liveRoom = canReconcile()
      if (liveRoom === undefined) break
      const memberSid = liveRoom.sessions?.[botId]
      const work = handle.getWork(snapshot.workId)
      if (!work || TERMINAL_STATUSES.has(work.status) || !isDelegationWork(work) || isHeldRoomStatus(work.status)) continue
      if (isLiveRoomDelegationWork(handle, liveRoom, botId, memberSid, work, options)) continue
      if (isCallWork(work)) {
        if (typeof work.activeDeliveryKey === 'string' && work.activeDeliveryKey !== '') {
          handle.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'wedged_room_work_recovered',
            detail: { sessionId: work.sessionId ?? memberSid ?? null },
          })
          reconciled += 1
        } else {
          await settleRoomCallWork(liveRoom, work.workId, 'stopped', { member })
          reconciled += 1
          if (canReconcile() === undefined) break
        }
      } else {
        handle.stopWork(work.workId, { reason: 'Cleared wedged room work during recovery' })
        reconciled += 1
      }
    }
    return reconciled
  }

  async function retryRoomMember(room, member, sessionId) {
    if (rt.readOnly?.() !== undefined) return
    const canRetry = () => rt.readOnly?.() === undefined
      && rt.roomOf(room.id) === room && !rt.deletingRooms?.has(room.id)
      && room.members.includes(member.id) && room.sessions?.[member.id] === sessionId
      && !activeInRoom(room, member.id) && rt.isSwitchingPart?.(sessionId) !== true
      && rt.isGroupNewPartActive?.(room.id, member.id) !== true
    if (retryingRoomSessions.has(sessionId) || !canRetry()) return
    retryingRoomSessions.add(sessionId)
    try {
      const blockedCode = member.blocked?.roomId === room.id && member.blocked?.sessionId === sessionId
        ? member.blocked.code
        : member.failures?.[sessionId]?.code
      rt.clearRunawayGuard?.(sessionId)
      rt.clearAutoSwitchChain?.(sessionId)
      rt.clearPartSwitchBackoff?.(sessionId)
      rt.clearToolHistoryRecovery?.(sessionId)
      const isPaused = PAUSED_CODES.has(blockedCode)
      await rt.deliver({
        toId: member.id, sessionId, roomId: room.id, role: 'room', userOriginated: true,
        note: isPaused ? 'the user clicked Continue after an automatic pause' : 'the user retried your failed turn',
        text: isPaused
          ? 'Your last turn in this group was automatically paused, and the user clicked Continue. Carry on from the group conversation.'
          : 'Continue from the group conversation.',
        shouldEnqueue: canRetry,
      })
    } finally {
      retryingRoomSessions.delete(sessionId)
    }
  }

  const unreadCount = (room, botId) => unseenLines(room, botId).length

  const minutesSince = at => Math.max(1, Math.round((Date.now() - at) / 60000))

  const nextRoomSeq = room => (typeof room?.seq === 'number' ? room.seq + 1 : 1)

  async function settleRoomCallWork(room, workId, outcome, {
    round,
    signal,
    member,
    text = '',
    seq,
    worked = false,
    error,
    firstPost,
    allowPaused = false,
  } = {}) {
    const handle = writableDb()
    if (handle === null || !workId) return { wokenCount: 0, usedFirstPost: false }
    const work = handle.getWork(workId)
    if (!work || TERMINAL_STATUSES.has(work.status)) return { wokenCount: 0, usedFirstPost: false }
    if (!allowPaused && isHeldRoomStatus(work.status)) return { wokenCount: 0, usedFirstPost: false }
    if (outcome === 'done') {
      if (openChildWaitsOf(workId).length > 0 || handle.listWaits({ workId, status: 'open' }).length > 0) {
        handle.parkWaiting(workId)
        return { wokenCount: 0, usedFirstPost: false }
      }
      const unreadResults = unreadChildResultsOf(workId)
      if (unreadResults.length > 0) {
        await resumeParentWithUnreadResults(room, member ?? rt.botOf(work.botId), work, { round, signal, unreadResults })
        return { wokenCount: 0, usedFirstPost: false }
      }
    }
    const parentWorkId = work.parentWorkId ?? work.meta?.parentWorkId
    const callerBotId = work.meta?.callerBotId
    if (outcome === 'done' && parentWorkId) {
      // Optimistic, like the book itself: the result is recorded here (same order as dev8),
      // and a write that never lands rolls it back below. Nothing here awaits, so settling a
      // child stays synchronous and the parent never misses an unread result.
      // Known limit: a wake that already carried this entry cannot be recalled; the rollback
      // only promises the stored state holds no seq the book refused.
      recordParentResult(parentWorkId, {
        botId: member?.id ?? work.botId,
        name: member?.name ?? rt.botOf(work.botId)?.name,
        seq,
        worked,
      })
      const target = seq
      const store = handle
      // The write to watch is the one THIS result's line queued, named when it was appended.
      // `written(book)` is the tail, which by now may be an unrelated line: hanging the undo
      // there would roll back a target nobody recorded and never undo the one that was lost.
      // No write handle (no line of its own, or a partial facade) means nothing to undo.
      const watched = Number.isInteger(target) ? lineWrites.get(deps.lineWriteKey(room, target)) : undefined
      void watched?.catch((error) => {
        rt.warn('ds-bot: rolling back a result whose line was not saved in %s: %s', room.name, error?.message ?? error)
        try {
          // Withdrawing a phantom entry is correcting a false record, not changing a state:
          // a terminal work is trustworthy only while it holds no result the book never kept.
          const kept = store.getWork(parentWorkId)
          if (!kept) return
          store.updateApiMeta(parentWorkId, (prev) => {
            const results = Array.isArray(prev?.results) ? prev.results : []
            return { ...prev, results: results.filter(item => item.seq !== target) }
          })
        } catch (rollbackError) {
          rt.warn('ds-bot: rolling back %s failed: %s', parentWorkId, rollbackError?.message ?? rollbackError)
        }
      })
    }
    const res = handle.settleWork({
      workId,
      outcome,
      force: true,
      summary: text || undefined,
      resultRef: Number.isInteger(seq) ? `G${seq}` : undefined,
      ...(error !== undefined ? { error } : {}),
    })
    if (res.alreadyTerminal) return { wokenCount: 0, usedFirstPost: false }
    if (outcome === 'stopped') rt.cancelStoppedGroupSecretRequests?.(room.id, work.botId)
    if (!gs.disposed && rt.roomOf(room.id) === room && !signal?.aborted && !round?.abort?.signal.aborted) {
      for (const asker of res.wokenAskers ?? []) await wakeRoomClarification(asker, 'answer')
    }
    if (!gs.disposed && rt.roomOf(room.id) === room) {
      void rt.goalSettled?.(room).catch(err => rt.warn('ds-bot: goal settle in %s failed: %s', room.name, err))
    }

    const stopped = gs.disposed || rt.roomOf(room.id) !== room || signal?.aborted === true || round?.abort?.signal.aborted === true
    const parentWoken = res.wokenParents?.includes(parentWorkId) === true
    const parentSatisfiedWhileRunning = !parentWoken && res.satisfiedParents?.includes(parentWorkId) === true
    if (stopped && parentWorkId && !gs.disposed) {
      const pWork = handle.getWork(parentWorkId)
      if (pWork && isCallerWork(pWork) && !TERMINAL_STATUSES.has(pWork.status) && openChildWaitsOf(parentWorkId).length === 0) {
        const lastSeq = handle.listInbox(parentWorkId, { unreadOnly: true }).at(-1)?.seq
        handle.settleWork({ workId: parentWorkId, outcome: 'stopped', force: true, ...(lastSeq !== undefined ? { ackThroughSeq: lastSeq } : {}), summary: 'Group round stopped' })
      }
      return { wokenCount: 0, usedFirstPost: false }
    }
    if (stopped || !parentWorkId) {
      return { wokenCount: 0, usedFirstPost: false }
    }

    const parentWork = handle.getWork(parentWorkId)
    if (!parentWork || TERMINAL_STATUSES.has(parentWork.status)) return { wokenCount: 0, usedFirstPost: false }
    const caller = rt.botOf(parentWork.botId ?? callerBotId)
    // A synthesis wake acknowledges the result prefix, which can include the unread answer.
    const answer = roomClarification(parentWorkId, 'answer')
    if (answer !== undefined && caller !== undefined && room.members.includes(caller.id)) {
      const ready = parentWork.status !== 'running' && !isHeldRoomStatus(parentWork.status)
        && !hasPendingChildWork(parentWorkId)
        && !handle.listWaits({ workId: parentWorkId, status: 'open' }).some(wait => wait.required)
      if (ready) await wakeRoomClarification(parentWorkId, 'answer', answer)
      return { wokenCount: ready ? 1 : 0, usedFirstPost: false }
    }
    if (!parentWoken && !parentSatisfiedWhileRunning) return { wokenCount: 0, usedFirstPost: false }
    const wake = wakeSnapshotOfParent(parentWorkId)
    const inRound = round !== undefined && !round.closed && !round.abort?.signal.aborted
    const isNestedUpstream = isCallWork(parentWork)

    // Fast child finished while its nested parent is STILL running Turn 1:
    // - Inside an active round, queue the resumed Turn 2 slot right away (held by `startable` until Turn 1 finishes).
    // - Outside a round (or if no peer succeeded), leave the unread `result` inbox row for the parent's
    //   end-of-turn handler (`watchAdoptedRoomTurn` / `memberTurn`) so we never unwind a running turn mid-flight.
    if (parentSatisfiedWhileRunning) {
      if (parentWork.status === 'running' && inRound && wake !== undefined && caller !== undefined && room.members.includes(caller.id)) {
        const wakeSeq = isNestedUpstream ? maxUnreadResultSeq(parentWorkId) : 0
        if (isNestedUpstream && wakeSeq > 0) {
          const claimed = claimSynthesisWake(parentWorkId, wakeSeq, { wake })
          if (claimed.action === 'skip') return { wokenCount: 0, usedFirstPost: false }
          if (claimed.action === 'merged') {
            expandScopedReports(room.id, member?.id ?? work.botId, [caller])
            return { wokenCount: 0, usedFirstPost: false }
          }
        }
        expandScopedReports(room.id, member?.id ?? work.botId, [caller])
        deps.callIn(round, [caller], deps.finishedNote(wake.names), undefined, isNestedUpstream
          ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId }
          : { resultOnly: true })
        deps.giveResults(round, caller.id, wake, isNestedUpstream ? parentWorkId : undefined, wakeSeq)
        deps.attachResultWake(round, caller.id, {
          resultWorkId: !isNestedUpstream ? parentWorkId : undefined,
          workId: isNestedUpstream ? parentWorkId : undefined,
          pendingPost: {
            botId: (member ?? rt.botOf(work.botId))?.id,
            name: (member ?? rt.botOf(work.botId))?.name,
            text: '',
            late: true,
            done: true,
            logged: Number.isInteger(seq) ? seq : room.seq,
            askedBy: caller.id,
            batch: parentWorkId,
            route: roomResult(caller.id, parentWorkId),
            parentWorkId,
            wakeSnapshot: wake,
            ...(isNestedUpstream && wakeSeq > 0 ? { throughSeq: wakeSeq } : {}),
            ...(isNestedUpstream ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId } : { resultOnly: true }),
          },
        })
        return { wokenCount: 1, usedFirstPost: false }
      }
      return { wokenCount: 0, usedFirstPost: false }
    }

    // No peer succeeded (all failed/stopped/passed): unwind nested upstream calls without waking caller for empty results.
    if (wake === undefined || caller === undefined || !room.members.includes(caller.id)) {
      if (isCallWork(parentWork)) {
        return settleRoomCallWork(room, parentWorkId, outcome === 'failed' ? 'failed' : 'stopped', { round, signal, member: caller })
      }
      handle.stopWork(parentWorkId, { reason: 'All child room calls ended without results' })
      return { wokenCount: 0, usedFirstPost: false }
    }

    const wakeSeq = isNestedUpstream ? maxUnreadResultSeq(parentWorkId) : 0
    if (!isNestedUpstream) {
      // Top-level fan-out parent has collected all results; settle it and ack its inbox so
      // `unreadOf` / `activeInRoom` never see stale unread results on the terminal work.
      const lastSeq = handle.listInbox(parentWorkId, { unreadOnly: true }).at(-1)?.seq
      handle.settleWork({
        workId: parentWorkId,
        outcome: 'done',
        force: true,
        ...(lastSeq !== undefined ? { ackThroughSeq: lastSeq } : {}),
        summary: `Collected ${wake.names.join(', ')}`,
      })
    } else {
      // Consume the SQLite `ready` token for the nested `room_work` since the group round
      // drives its synthesis turn directly (prevents `dsh-adapter.js` double-dispatch).
      handle.claimReady({ workId: parentWorkId, owner: 'groups:round' })
      if (wakeSeq > 0) {
        const claimed = claimSynthesisWake(parentWorkId, wakeSeq, { wake })
        if (claimed.action === 'skip') return { wokenCount: 0, usedFirstPost: false }
        if (claimed.action === 'merged') {
          if (inRound) expandScopedReports(room.id, member?.id ?? work.botId, [caller])
          return { wokenCount: 0, usedFirstPost: false }
        }
      }
    }

    if (inRound) {
      expandScopedReports(room.id, member?.id ?? work.botId, [caller])
      deps.callIn(round, [caller], deps.finishedNote(wake.names), undefined, isNestedUpstream
        ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId }
        : { resultOnly: true })
      deps.giveResults(round, caller.id, wake, isNestedUpstream ? parentWorkId : undefined, wakeSeq)
      deps.attachResultWake(round, caller.id, {
        resultWorkId: !isNestedUpstream ? parentWorkId : undefined,
        workId: isNestedUpstream ? parentWorkId : undefined,
        pendingPost: {
          botId: (member ?? rt.botOf(work.botId))?.id,
          name: (member ?? rt.botOf(work.botId))?.name,
          text: '',
          late: true,
          done: true,
          logged: Number.isInteger(seq) ? seq : room.seq,
          askedBy: caller.id,
          batch: parentWorkId,
          route: roomResult(caller.id, parentWorkId),
          parentWorkId,
          wakeSnapshot: wake,
          ...(isNestedUpstream && wakeSeq > 0 ? { throughSeq: wakeSeq } : {}),
          ...(isNestedUpstream ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId } : { resultOnly: true }),
        },
      })
      return { wokenCount: 1, usedFirstPost: false }
    }

    const custom = typeof firstPost === 'function' ? firstPost(parentWork) : undefined
    const carrier = custom !== undefined
      ? (member ?? rt.botOf(work.botId))
      : (rt.botOf(work.botId) ?? member)
    if (carrier === undefined) {
      if (isNestedUpstream && wakeSeq > 0) releaseSynthesisWake(parentWorkId, wakeSeq)
      return { wokenCount: 0, usedFirstPost: false }
    }
    const body = custom?.text ?? ''
    const extra = {
      ...(custom?.extra ?? { late: true, done: true }),
      askedBy: caller.id,
      batch: parentWorkId,
      route: roomResult(caller.id, parentWorkId),
      parentWorkId,
      wakeSnapshot: wake,
      ...(isNestedUpstream && wakeSeq > 0 ? { throughSeq: wakeSeq } : {}),
      ...(isNestedUpstream ? { resumeWorkId: parentWorkId, resumeBy: parentWork.meta?.callerBotId } : { resultOnly: true }),
    }
    await deps.postToRoom(room, carrier, body, extra)
      .catch((err) => {
        if (isNestedUpstream && wakeSeq > 0 && !err?.delivered) releaseSynthesisWake(parentWorkId, wakeSeq)
        rt.warn('ds-bot: waking group caller in %s failed: %s', room.name, err)
      })
    return { wokenCount: 1, usedFirstPost: custom !== undefined }
  }

  async function exitMemberRoomCalls(room, botId, { round, signal, member = rt.botOf(botId), outcome = 'stopped', firstPost } = {}) {
    const works = listActiveRoomWorks(room.id, { botId }).filter(isCallWork)
    let wokenCount = 0
    let usedFirstPost = false
    for (let i = 0; i < works.length; i += 1) {
      const res = await settleRoomCallWork(room, works[i].workId, outcome, {
        round,
        signal,
        member,
        firstPost: i === 0 ? firstPost : undefined,
        allowPaused: true,
      })
      wokenCount += res.wokenCount
      usedFirstPost ||= res.usedFirstPost
    }
    return { wokenCount, usedFirstPost }
  }

  const matchesKey = (source, key) => Boolean(
    source && typeof source === 'object' && key
    && (source.idempotencyKey === key || source.rpcId === key || source.exchangeId === key),
  )

  function findParkedRoomDelivery(agent, key) {
    const nextStep = agent.inbox?.nextStep?.find(message => matchesKey(message.source, key))
    if (nextStep !== undefined) return { parked: nextStep, target: 'next-step' }
    const nextTurn = agent.inbox?.nextTurn?.find(message => matchesKey(message.source, key))
    if (nextTurn !== undefined) return { parked: nextTurn, target: 'next-turn' }
    return undefined
  }

  async function wakeParkedRoomDelivery(agent, key, { parked, target }) {
    if (parked === undefined) return false
    const lane = target === 'next-step' ? agent.inbox?.nextStep : agent.inbox?.nextTurn
    if (Array.isArray(lane) && !lane.some(item => item === parked || (parked.id !== undefined && item?.id === parked.id))) {
      return false
    }
    const msg = createUserMessage({ content: parked.content, source: parked.source })
    const caps = rt.dshCapabilities?.(agent)
    if (caps?.idempotency && typeof agent.send === 'function') {
      agent.send(msg, target, true, { idempotencyKey: key })
    } else {
      if (typeof agent.inbox?.remove !== 'function') return false
      const removed = typeof rt.removeInboxMessageForMove === 'function'
        ? rt.removeInboxMessageForMove(agent, parked)
        : agent.inbox.remove(parked.id)
      if (!removed) return false
      if (target === 'next-step' && typeof agent.steer === 'function') agent.steer(msg)
      else agent.followup(msg)
    }
    if (typeof ctx.sessions?.flush === 'function') {
      const flushSid = agent.id ?? agent.session?.id ?? 'unknown'
      const flushed = await boundedDispatchStage(
        () => ctx.sessions.flush(agent.session),
        'session flush',
        flushSid,
        positiveTimeoutMs(rt.dispatchFlushTimeoutMs, DISPATCH_FLUSH_TIMEOUT_MS),
      )
      if (flushed === false) throw new Error(`session flush returned false for ${flushSid}`)
    }
    return true
  }

  const assistantTextOf = (content) => {
    if (typeof content === 'string') return stripReasoning(content)
    if (!Array.isArray(content)) return ''
    return stripReasoning(content.filter(b => b?.type === 'text' && typeof b.text === 'string').map(b => b.text).join(''))
  }

  function pendingRoomClarification(handle, workId) {
    return {
      asking: typeof handle?.listWaits === 'function'
        && handle.listWaits({ workId, kind: 'ask', status: 'open', limit: 1 }).length > 0,
      answer: typeof handle?.listInbox === 'function'
        ? handle.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: Infinity }).find(message => message.kind === 'answer')
        : undefined,
    }
  }

  function currentRoomDelivery(handle, work) {
    const latest = handle.getWork(work.workId)
    return !gs.disposed && latest && !TERMINAL_STATUSES.has(latest.status) && !isHeldRoomStatus(latest.status)
      && latest.activeDeliveryKey === work.activeDeliveryKey
      && (work.activeDeliveryKey || latest.activeTurn === work.activeTurn)
  }

  async function applyRoomDeliveryStatus(room, member, work, sessionId, deliveryStatus, wokenThisPass) {
    const handle = writableDb()
    if (handle === null) return true
    if (!currentRoomDelivery(handle, work)) return true
    const status = deliveryStatus?.status
    // Adopt queued or running work first. Only a non-live turn can be replaced by its saved answer.
    if (status === 'queued' || status === 'running') return false
    const canResume = status === undefined || status === 'not_found' || status === 'completed'
      || status === 'yielded' || (status === 'aborted' && deliveryStatus.consumed === true)
    if (canResume) {
      const { asking, answer } = pendingRoomClarification(handle, work.workId)
      const consumedAnswer = answer !== undefined && deliveryStatus?.consumed === true
        && work.activeDeliveryKey === roomClarificationKey(work.workId, answer.seq)
      if (consumedAnswer) handle.ackInboxSeq(work.workId, answer.seq)
      if (asking || (answer !== undefined && !consumedAnswer)) {
        const progress = stripOwnName(member.name, stripReasoning(String(deliveryStatus?.assistantText ?? '').trim()))
        if (progress && !isPass(progress)) deps.say(room, { who: member.name, botId: member.id, text: progress, route: roomVisible() })
        if (asking) handle.parkWaiting(work.workId)
        else {
          wokenThisPass?.add(work.workId)
          await resumeRoomClarificationAnswer(work.workId)
        }
        return true
      }
    }
    const hasOpenWaits = handle.listWaits({ workId: work.workId, status: 'open' }).length > 0
    if (deliveryStatus?.status === 'yielded' || deliveryStatus?.yielded === true
      || (deliveryStatus?.status === 'completed' && hasOpenWaits)) {
      // Never settle a yielded turn (or one with open waits) as `done`: it paused for approval, ask_back, or sub-work.
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'yielded_before_restart',
        detail: {
          sessionId,
          turn: deliveryStatus.turn ?? null,
          hasOpenWaits,
          assistantText: String(deliveryStatus.assistantText ?? '').slice(0, 300),
        },
      })
      return true
    }
    const unreadResults = hasOpenWaits ? [] : unreadChildResultsOf(work.workId)
    if (deliveryStatus?.status === 'completed' && unreadResults.length > 0) {
      const recoveredText = stripOwnName(member.name, stripReasoning(String(deliveryStatus.assistantText ?? '').trim()))
      if (recoveredText && !isPass(recoveredText)) {
        deps.say(room, { who: member.name, botId: member.id, text: recoveredText, route: roomVisible() })
      }
      wokenThisPass?.add(work.workId)
      await resumeParentWithUnreadResults(room, member, work, { unreadResults })
      return true
    }
    if (deliveryStatus?.status === 'completed') {
      const recoveredText = stripOwnName(member.name, stripReasoning(String(deliveryStatus.assistantText ?? '').trim()))
      const record = recoveredText && !isPass(recoveredText)
        ? deps.say(room, { who: member.name, botId: member.id, text: recoveredText })
        : undefined
      const res = await settleRoomCallWork(room, work.workId, 'done', {
        member,
        text: recoveredText,
        seq: record?.seq,
        worked: (deliveryStatus.toolCalls ?? 0) > 0,
      })
      if (res.wokenCount > 0 && work.parentWorkId) wokenThisPass?.add(work.parentWorkId)
      return true
    }
    if (deliveryStatus?.status === 'claimed'
      || (deliveryStatus?.status === 'aborted' && deliveryStatus.consumed !== true && deliveryStatus.turn !== undefined)) {
      // Crash occurred after `inbox.claim()` inside `turn/start` before `user/message` committed:
      // fail closed to `needs_verification` instead of silently marking the delegation `stopped`.
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'claimed_before_restart',
        detail: {
          sessionId,
          deliveryStatus: deliveryStatus.status,
          turn: deliveryStatus.turn ?? null,
        },
      })
      return true
    }
    if (deliveryStatus?.status === 'aborted' && deliveryStatus.consumed === true) {
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: Array.isArray(deliveryStatus.interruptedTools) && deliveryStatus.interruptedTools.length > 0
          ? 'interrupted_tools'
          : 'interrupted_turn',
        detail: {
          sessionId,
          interruptedTools: deliveryStatus.interruptedTools ?? [],
          turn: deliveryStatus.turn ?? null,
        },
      })
      return true
    }
    if (deliveryStatus?.status === 'failed') {
      await settleRoomCallWork(room, work.workId, 'failed', {
        member,
        error: { code: 'room/delivery-failed', message: deliveryStatus.error ?? 'Group member turn failed before restart' },
      })
      return true
    }
    return false
  }

  function watchAdoptedRoomTurn(room, member, work, sessionId, deliveryKey, initialTurn) {
    if (adoptedRoomMonitors.has(work.workId)) return
    let matchedTurn = Number.isInteger(initialTurn) ? initialTurn : undefined
    let openTurn
    let lastText = ''
    let worked = false
    let settled = false
    let handledByLiveTurn = false

    const cleanup = () => {
      const off = adoptedRoomMonitors.get(work.workId)
      if (off) {
        adoptedRoomMonitors.delete(work.workId)
        try { off() } catch { /* ignore */ }
      }
    }

    const off = ctx.on('session/event', (session, event) => {
      if (settled || gs.disposed || session?.id !== sessionId) return
      if (event.type === 'turn/start') {
        openTurn = event.data?.turn
        if (matchedTurn !== undefined && openTurn === matchedTurn) {
          lastText = ''
          worked = false
        }
        return
      }
      if (event.type === 'user/message') {
        const source = event.data?.source
        if ((matchedTurn === undefined || matchedTurn === openTurn) && matchesKey(source, deliveryKey)) {
          matchedTurn = openTurn
          lastText = ''
          worked = false
          handledByLiveTurn = source.kind === SOURCE_KIND && source.role === 'answer'
            && source.coordWorkId === work.workId && Number.isInteger(source.coordExactSeq)
          if (Number.isInteger(matchedTurn)) {
            try { writableDb()?.recordActiveTurn?.(work.workId, matchedTurn) } catch { /* best-effort */ }
          }
        }
        return
      }
      if (matchedTurn === undefined || openTurn !== matchedTurn) return
      if (event.type === 'tool/call' || event.type === 'tool/ptc-dispatch-start') {
        if (isWorkTool(String(event.data?.name ?? ''))) worked = true
        return
      }
      if (event.type === 'assistant/message') {
        const text = assistantTextOf(event.data?.message?.content).trim()
        if (text !== '') lastText = text
        return
      }
      if (event.type === 'turn/end' && event.data?.turn === matchedTurn) {
        settled = true
        cleanup()
        const reason = event.data?.reason
        // A clarification consumed after adoption has a live turn; let lateRoomReply own completion.
        if (handledByLiveTurn && (reason?.kind === 'completed' || reason?.kind === 'yielded')) return
        const handle = writableDb()
        if (handle === null) return
        const latest = handle.getWork(work.workId)
        if (!latest || TERMINAL_STATUSES.has(latest.status) || isHeldRoomStatus(latest.status)) return
        if (reason?.kind === 'yielded' || rt.wasFallbackYielded?.(sessionId, matchedTurn)) {
          if (reason?.reason === 'waiting_ask_back' || rt.live.get(sessionId)?.lastAskedBackWork === work.workId) return
          handle.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'yielded_after_restart',
            detail: { sessionId, turn: matchedTurn },
          })
          return
        }
        if (reason?.kind === 'error' || reason?.kind === 'blocked') {
          void settleRoomCallWork(room, work.workId, 'failed', {
            member,
            error: {
              code: reason.error?.code ?? 'room/delivery-failed',
              message: reason.error?.message ?? 'Adopted group member turn failed',
            },
          }).catch(err => rt.warn?.('ds-bot: settling failed adopted room work %s failed: %s', work.workId, err))
          return
        }
        if (reason?.kind === 'aborted' || reason?.kind === 'interrupted') {
          handle.pauseWork(work.workId, {
            status: 'needs_verification',
            reason: 'interrupted_turn',
            detail: { sessionId, turn: matchedTurn, cancelCause: reason.reason?.kind ?? null },
          })
          return
        }
        const recoveredText = stripOwnName(member.name, lastText)
        const hasPendingChild = hasPendingChildWork(work.workId)
          || handle.listWaits({ workId: work.workId, status: 'open' }).length > 0
        if (hasPendingChild) {
          // Adopted member delegated nested child work or opened a wait during this turn:
          // record any visible progress text, park the work in `waiting`, and NEVER settle `done` early.
          if (recoveredText && !isPass(recoveredText)) {
            deps.say(room, { who: member.name, botId: member.id, text: recoveredText, route: roomVisible() })
          }
          handle.parkWaiting?.(work.workId)
          return
        }
        const unreadResults = unreadChildResultsOf(work.workId)
        if (unreadResults.length > 0) {
          // Fast child(ren) already settled while this adopted turn was still running:
          // record visible progress and wake this parent for its synthesis turn instead of settling `done`!
          if (recoveredText && !isPass(recoveredText)) {
            deps.say(room, { who: member.name, botId: member.id, text: recoveredText, route: roomVisible() })
          }
          void resumeParentWithUnreadResults(room, member, work, { unreadResults })
            .catch(err => rt.warn?.('ds-bot: resuming adopted room work %s with fast child results failed: %s', work.workId, err))
          return
        }
        const record = recoveredText && !isPass(recoveredText)
          ? deps.say(room, { who: member.name, botId: member.id, text: recoveredText })
          : undefined
        void settleRoomCallWork(room, work.workId, 'done', {
          member,
          text: recoveredText,
          seq: record?.seq,
          worked,
        }).catch(err => rt.warn?.('ds-bot: settling adopted room work %s failed: %s', work.workId, err))
      }
    })
    adoptedRoomMonitors.set(work.workId, off)
  }

  async function adoptGroupRoomDelivery(room, member, work, sessionId, query, deliveryStatus) {
    const handle = writableDb()
    if (handle === null || !currentRoomDelivery(handle, work)) return
    let agent
    try {
      await rt.ensureCapabilities?.(sessionId)
      if (!currentRoomDelivery(handle, work)) return
      agent = await rt.resolveAgent(sessionId)
    } catch (error) {
      if (!currentRoomDelivery(handle, work)) return
      rt.warn?.('ds-bot: adopting group room work %s on %s failed: %s', work.workId, sessionId, error?.message ?? error)
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'delivery_adoption_failed',
        detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
      })
      return
    }
    if (!currentRoomDelivery(handle, work)) return

    if (deliveryStatus?.status === 'queued') {
      const key = work.activeDeliveryKey
      const queued = findParkedRoomDelivery(agent, key)
      if (queued !== undefined) {
        // Attach the group-owned observer BEFORE waking the parked message so its `turn/end`
        // settles strictly through `settleRoomCallWork` (never generic `dsh-adapter` `activeClaims`).
        watchAdoptedRoomTurn(room, member, work, sessionId, key, undefined)
        await wakeParkedRoomDelivery(agent, key, queued)
        return
      }
      // Message left inbox between cold D2 check and hydration: re-query D2 and apply group rules.
      let rechecked
      try {
        rechecked = await rt.queryDeliveryStatus(sessionId, query)
      } catch (error) {
        if (!currentRoomDelivery(handle, work)) return
        handle.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'delivery_status_unreadable',
          detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
        })
        return
      }
      if (await applyRoomDeliveryStatus(room, member, work, sessionId, rechecked) || !currentRoomDelivery(handle, work)) return
      if (rechecked?.status === 'running' && agent.status === 'running') {
        rt.seedAdoptedLiveTurnEvidence?.(sessionId, key, rechecked)
        watchAdoptedRoomTurn(room, member, work, sessionId, key, rechecked.turn)
        return
      }
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'delivery_state_ambiguous',
        detail: { sessionId, status: rechecked?.status ?? null },
      })
      return
    }

    if (deliveryStatus?.status === 'running') {
      if (agent.status === 'running') {
        rt.seedAdoptedLiveTurnEvidence?.(sessionId, work.activeDeliveryKey, deliveryStatus)
        watchAdoptedRoomTurn(room, member, work, sessionId, work.activeDeliveryKey, deliveryStatus.turn)
        return
      }
      // Agent is idle after restart: re-check cold D2 with liveStatus='idle' to classify cleanly.
      let rechecked
      try {
        rechecked = await rt.queryDeliveryStatus(sessionId, query, { liveStatus: 'idle' })
      } catch (error) {
        if (!currentRoomDelivery(handle, work)) return
        handle.pauseWork(work.workId, {
          status: 'needs_verification',
          reason: 'delivery_status_unreadable',
          detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
        })
        return
      }
      if (await applyRoomDeliveryStatus(room, member, work, sessionId, rechecked) || !currentRoomDelivery(handle, work)) return
      handle.pauseWork(work.workId, {
        status: 'needs_verification',
        reason: 'interrupted_turn',
        detail: { sessionId, turn: rechecked?.turn ?? deliveryStatus.turn ?? null },
      })
    }
  }

  const rt_settleRoomBatches = async () => {
    const liveAgents = ctx.get?.('agents')
    for (const room of Object.values(rt.state?.rooms ?? {})) {
      const roomSid = rt.sessionOfRoom(room)
      const liveRoomAgent = typeof roomSid === 'string' && roomSid !== '' ? liveAgents?.get?.(roomSid) : undefined
      if (liveRoomAgent !== undefined) {
        const events = typeof liveRoomAgent.session?.snapshotEvents === 'function' ? liveRoomAgent.session.snapshotEvents() : undefined
        if (Array.isArray(events)) await deps.reconcileRoomLedgerWithSessionEvents(room, events, { session: liveRoomAgent.session })
        deps.pruneCommittedRoomInbox(room, liveRoomAgent)
      }
      await deps.recoverPendingRoomLedgerDispatches(room, liveRoomAgent)
    }
    const resumedSecrets = await rt.recoverGroupSecretAnswers?.()
    if (typeof rt.hasExistingCoordDb === 'function' && !rt.hasExistingCoordDb()) return
    const handle = writableDb()
    if (handle === null) return
    const active = handle.listWorks({ kind: 'room_work', activeOnly: true, limit: 500 }).filter(isDelegationWork)
    // Reconcile leaf `room_call` works before nested parents and top-level callers so a child
    // recovered in this pass can wake its waiting parent before the parent is inspected.
    active.sort((a, b) => {
      const rank = (w) => {
        if (isCallerWork(w)) return 2
        return openChildWaitsOf(w.workId).length > 0 ? 1 : 0
      }
      return rank(a) - rank(b)
    })
    const wokenThisPass = new Set()
    for (const snapshot of active) {
      if (resumedSecrets?.has(snapshot.workId)) continue
      const work = handle.getWork(snapshot.workId)
      if (!work || TERMINAL_STATUSES.has(work.status)) continue
      if (isHeldRoomStatus(work.status)) continue
      if (handle.listWaits({ workId: work.workId, kind: 'secret', status: 'open', limit: 1 }).length > 0) continue
      const room = rt.roomOf(work.roomId)
      const member = rt.botOf(work.botId)
      if (room === undefined || member === undefined) {
        // #3975-R4: a missing MEMBER means the bot is off the roster — its zombie report rows
        // must never be re-anchored onto a dead entry's foreground. A missing room alone keeps
        // live members receivable, so no deletion marker is passed in that case.
        handle.stopWork(work.workId, { reason: 'Group or member no longer exists', ...(member === undefined && typeof work.botId === 'string' && work.botId !== '' ? { deletingBotId: work.botId } : {}) })
        continue
      }
      if (isCallWork(work)) {
        if (!room.members.includes(work.botId)) {
          await settleRoomCallWork(room, work.workId, 'stopped', { member, allowPaused: true })
          continue
        }
        const memberSession = work.sessionId ?? room.sessions?.[work.botId]
        const liveBusy = (memberSession !== undefined && (rt.live.get(memberSession)?.turn !== undefined || rt.hasSubagents?.(memberSession) === true || rt.waitsForApproval?.(memberSession) === true))
          || rt.hasRoomTasks?.(room.id, work.botId) === true
        if (liveBusy || adoptedRoomMonitors.has(work.workId) || wokenThisPass.has(work.workId)) continue
        const { asking, answer } = pendingRoomClarification(handle, work.workId)
        const clarifying = asking || answer !== undefined
        const unreadBeforeProbe = unreadChildResultsOf(work.workId)
        if (!clarifying && openChildWaitsOf(work.workId).length === 0 && unreadBeforeProbe.length > 0) {
          wokenThisPass.add(work.workId)
          await resumeParentWithUnreadResults(room, member, work, { unreadResults: unreadBeforeProbe })
          continue
        }
        if (!clarifying && activeInRoom(room, work.botId)) continue
        const sessionId = memberSession
        const query = work.activeDeliveryKey
          ? { idempotencyKey: work.activeDeliveryKey }
          : (Number.isInteger(work.activeTurn) ? { turn: work.activeTurn } : undefined)
        let deliveryStatus
        if (sessionId && query && typeof rt.queryDeliveryStatus === 'function') {
          try {
            deliveryStatus = await rt.queryDeliveryStatus(sessionId, query)
          } catch (error) {
            if (!currentRoomDelivery(handle, work)) continue
            rt.warn?.('ds-bot: room work %s cold delivery status unreadable: %s', work.workId, error?.message ?? error)
            handle.pauseWork(work.workId, {
              status: 'needs_verification',
              reason: 'delivery_status_unreadable',
              detail: {
                sessionId,
                error: String(error?.message ?? error).slice(0, 300),
              },
            })
            continue
          }
          if (!currentRoomDelivery(handle, work)) continue
          if (deliveryStatus?.status === 'queued' || deliveryStatus?.status === 'running') {
            await adoptGroupRoomDelivery(room, member, work, sessionId, query, deliveryStatus)
            continue
          }
        }
        if (await applyRoomDeliveryStatus(room, member, work, sessionId, deliveryStatus, wokenThisPass)) continue
        // A nested `room_call` work that parked in `waiting` after delegating child work
        // (or already received unread child results before/during restart) has no active delivery
        // key/turn because it is waiting on its children or ready to run its synthesis turn.
        if (openChildWaitsOf(work.workId).length > 0) {
          if (work.status === 'running') handle.parkWaiting(work.workId)
          continue
        }
        const unreadResults = unreadChildResultsOf(work.workId)
        if (unreadResults.length > 0) {
          wokenThisPass.add(work.workId)
          await resumeParentWithUnreadResults(room, member, work, { unreadResults })
          continue
        }
        await settleRoomCallWork(room, work.workId, 'stopped', { member })
      } else if (isCallerWork(work) && openChildWaitsOf(work.workId).length === 0) {
        handle.stopWork(work.workId, { reason: 'Orphaned caller room work after restart' })
      }
    }
    const activeIds = new Set(active.map(work => work.workId))
    const askWaitsByCaller = new Map()
    for (const wait of handle.listWaits({ kind: 'ask', status: 'open', limit: Infinity })) {
      if (!activeIds.has(wait.targetWorkId)) continue
      if (!askWaitsByCaller.has(wait.targetWorkId)) askWaitsByCaller.set(wait.targetWorkId, new Set())
      askWaitsByCaller.get(wait.targetWorkId).add(wait.waitId)
    }
    for (const [workId, waits] of askWaitsByCaller) {
      for (const message of handle.listInbox(workId, { includeNotes: false, limit: Infinity })) {
        if (message.kind === 'ask' && waits.has(message.waitId)) await wakeRoomClarification(workId, 'ask', message, { recover: true })
      }
    }
  }

  return {
    roomOverflow,
    noteFailure,
    noteGroupFailure,
    noteHelperFailure,
    roomFolderNotice,
    enterPendingRoomPost,
    enterActiveGroupMember,
    withActiveGroupMember,
    groupSessionFor,
    isReportWork,
    isChainWork,
    isDelegationWork,
    isCallWork,
    isCallerWork,
    roomClarification,
    roomClarificationKey,
    wakeRoomClarification,
    resumeRoomClarificationAnswer,
    ensureRoomChainWork,
    parkChainWorkIdle,
    resetRoomChainProgress,
    listActiveRoomWorks,
    getRoomWork,
    isVisibleRoomDelegation,
    visibleResultSeqOf,
    namedExternalPost,
    visibleInvitePost,
    projectExternalInvites,
    warnInvite,
    onRoomDelete,
    finishExternalInvites,
    finishExternalInviteExchange,
    projectRoomDelegation,
    roomDelegationsView,
    openChildWaitsOf,
    isHeldRoomStatus,
    hasActiveRoomCalls,
    openRoomCall,
    dedupeInviteSpeakers,
    registerInvites,
    inviteSnapshot,
    consumeInvites,
    dropRoundInvites,
    deferDeliveryFinalizationForLateTurn,
    finalizeLateTurnDelivery,
    dropLateTurnDelivery,
    rememberEndedLateRoomExchange,
    deferInvitesForLateTurn,
    consumeLateTurnInvites,
    finishLateRoomExchange,
    inviteProtectedFromRoundClose,
    bumpRoomStopGen,
    rt_roomStopGenOf,
    isPostStoppedByRoomGen,
    noteDequeuedPosts,
    clearDequeuedPost,
    sweepDequeuedPosts,
    rekeyDequeuedPosts,
    scanGroupInvites,
    recordParentResult,
    wakeSnapshotOfParent,
    checkProgressStagnation,
    rememberExplicitCall,
    explicitCallsOf,
    rememberMissedExchange,
    activeWorkIdForSession,
    notePendingChildRelay,
    noteTurnEndParked,
    clearPendingChildRelay,
    releaseOrphanedCallerWork,
    hasDeliveredResultWake,
    markResultWakeDelivered,
    hasPendingChildWork,
    unreadChildResultsOf,
    maxUnreadResultSeq,
    findWaitingSynthesisSlot,
    mergeWakeIntoSlot,
    claimSynthesisWake,
    releaseSynthesisWake,
    consumeParentResults,
    resumeParentWithUnreadResults,
    workingIn,
    activeInRoom,
    isLiveSessionWorkSignal,
    hasInFlightRoomMemberFence,
    isLiveRoomDelegationWork,
    isRoomMemberActive,
    reconcileWedgedRoomWorks,
    retryRoomMember,
    unreadCount,
    minutesSince,
    nextRoomSeq,
    settleRoomCallWork,
    exitMemberRoomCalls,
    matchesKey,
    findParkedRoomDelivery,
    wakeParkedRoomDelivery,
    assistantTextOf,
    pendingRoomClarification,
    currentRoomDelivery,
    applyRoomDeliveryStatus,
    watchAdoptedRoomTurn,
    adoptGroupRoomDelivery,
    rt_settleRoomBatches,
  }
}
