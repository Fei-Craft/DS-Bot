import { adminNote, fileLine, isPass, isPrivateBot, lineOverflow, lostSession, mentionsIn, mentionsOf, referenceNote, ROOM_CALLS, ROOM_EARLIER_MAX, ROOM_LOG_MAX, ROOM_REPLY, ROOM_REPLY_COMPACT, roomKickoff, slotLabel, stripOwnName, TERMINAL_STATUSES, transcript, unseenWindow } from './helpers.js'
import { createHash, randomUUID } from 'node:crypto'
import { addressedMembers, classifyBotGroupSpeech, explicitCallees, isCallRoute, isInviteRoute, isResultRoute, isVisibleRoute, resolveUserInvite, roomResult, roomVisible } from '../room-message.js'
import { claimsFor } from '../claims.js'
import { INSTANT_WORK_TOOLS, isWorkTool, ROOM_REPLY_TIMEOUT_MS, ROOM_WORK_GRACE_MS, SOURCE_KIND } from '../constants.js'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { textOf } from '../text.js'
import { viaIsIm, viaOf } from '../../shared/im-platforms.js'
import { presentedFiles } from '../../shared/group-replies.js'

export function createGroupRounds({ rt, gs, deps }) {
  const { ctx } = rt
  const {
    DISPOSE_ROUND_WAIT_MS,
    activeRoomLedgerRecoveries,
    activeStopGuards,
    activityContexts,
    adoptedRoomMonitors,
    bookOf,
    cleanLiveRoomScans,
    creatingGroupSessions,
    db,
    existingDb,
    explicitCallsByExchange,
    externalInviteByExchange,
    externalInviteExchanges,
    failedRoomLedgerHandovers,
    finalizing,
    inFlightPreStepRoomMessages,
    inFlightRecoveredDispatches,
    inFlightRoomDrains,
    inviteAwaitsTurn,
    laterPosts,
    legacyLedgerIndexCache,
    lineWrites,
    pendingColdRoomReconstructions,
    pendingLateTurnDeliveries,
    pendingResumedRoomWorks,
    pendingRoomLedgerRetries,
    pendingSessionHandovers,
    permanentlyUnverifiablePendingSeqs,
    persistedCheck,
    presented,
    reconstructingRoomLedger,
    rewakeAfterStrippedPreStep,
    roomRoundSeq,
    roomStopGen,
    roundRuns,
    saveSoon,
    sessionClaimedGen,
    sessionClaimedSeqs,
    sessionTurnSeq,
    sessionTurnWaiters,
    stoppedFinishing,
    stoppingRoomDepth,
    strippedPreStepByTurn,
    unpersistedRoomSupersedes,
    warnedWedgedRoomWorks,
    writableDb,
  } = gs
  const {
    expandScopedReports,
    noteRoomUserOrigin,
    recordRoundOnReports,
    settleQueuedReportInRound,
    settleRoomReports,
    trackRoundReport,
    trackScopedReport,
  } = gs.roomReports

  const finishedNote = names => `${names.join(' and ')} finished the work you asked for`

  const giveResults = (round, botId, wake, workId, throughSeq = 0) => {
    const slot = (workId !== undefined
      ? round.slots.findLast(other => other.id === botId && other.status === 'waiting' && other.workId === workId)
      : undefined)
      ?? round.slots.findLast(other => other.id === botId && other.status === 'waiting')
    if (slot === undefined) return
    deps.mergeWakeIntoSlot(slot, wake, throughSeq)
  }

  const attachResultWake = (round, botId, { resultWorkId, workId, pendingPost } = {}) => {
    const slot = (workId !== undefined
      ? round.slots.findLast(other => other.id === botId && other.status === 'waiting' && other.workId === workId)
      : undefined)
      ?? round.slots.findLast(other => other.id === botId && other.status === 'waiting')
    if (slot === undefined) return false
    if (typeof resultWorkId === 'string' && resultWorkId !== '') {
      if (slot.resultWorkIds === undefined) slot.resultWorkIds = new Set()
      slot.resultWorkIds.add(resultWorkId)
    }
    if (pendingPost !== undefined) {
      if (slot.pendingResultPosts === undefined) slot.pendingResultPosts = []
      slot.pendingResultPosts.push(pendingPost)
    }
    return true
  }

  async function roomPrompt(room, member, round, slot, finished = { results: [], quiet: [] }, sessionId) {
    const { results, quiet } = finished
    const peers = room.members.filter(id => id !== member.id).map(rt.botOf).filter(Boolean)
      .map(bot => `${bot.name}${rt.isAdminOf(room, bot.id) ? ' (admin)' : ''}`)
    const leads = rt.isAdminOf(room, member.id)
    const { all: allUnseen, lines } = unseenWindow(room, member.id)
    const droppedByDelta = Math.max(0, allUnseen.length - lines.length)
    const earlierAll = lines.filter(line => line.seq < round.startSeq)
    const earlier = earlierAll.slice(-ROOM_EARLIER_MAX)
    const droppedByEarlier = Math.max(0, earlierAll.length - earlier.length)
    const omittedCount = droppedByDelta + droppedByEarlier
    const current = lines.filter(line => line.seq >= round.startSeq)
    // Guarantee every ledger-dispatched user message this turn is about to seal as
    // `proof: 'native'` is actually present in the member's prompt context, even if a newer
    // message already advanced `room.seen[member.id]` past its ledger seq.
    if (slot.ledgerDispatchSeqs instanceof Set && slot.ledgerDispatchSeqs.size > 0) {
      const book = bookOf(room.id)
      const present = [...earlier, ...current]
      const hasLineFor = (rec) => present.some(line => (
        line.seq === rec.seq
        || (typeof rec.rpcId === 'string' && rec.rpcId !== '' && line.rpcId === rec.rpcId)
        || (typeof rec.messageId === 'string' && rec.messageId !== '' && line.messageId === rec.messageId)
        || (Number.isInteger(rec.eventSeq) && line.eventSeq === rec.eventSeq && line.eventSession === rec.eventSession)
      ))
      const missing = []
      for (const seq of [...slot.ledgerDispatchSeqs].filter(Number.isInteger).sort((a, b) => a - b)) {
        const rec = (room.log ?? []).find(line => line.seq === seq)
          ?? rt.ledger?.record?.(book, seq)
        if (rec === undefined || rec.event !== undefined || hasLineFor(rec)) continue
        const line = deps.cutLine(rec)
        missing.push(line)
        present.push(line)
      }
      if (missing.length > 0) {
        current.push(...missing)
        current.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0))
      }
    }
    const owed = results.filter(result => ![...earlier, ...current].some(line => line.seq === result.seq))
    const spokeThisRound = (room.seen[member.id] ?? 0) >= round.startSeq
    const overrideInstructions = slot.resultOnly
      ? `These are results of a finished request. Your reply is for the group; names in it do not call anyone. For a distinct next task use delegate_work with follow_up_to "${slot.resultRef}".`
      : slot.workId !== undefined
        ? 'This is a delegated request. Your final answer goes back to its caller. Names in your progress or answer do not call other members; use delegate_work to assign a separate task.'
        : undefined
    const instructions = overrideInstructions ?? ROOM_CALLS
    const membersList = `Members: the user${peers.length ? `, ${peers.join(', ')}` : ''} and you${leads ? ' (admin)' : ''}.`
    const members = `${membersList} ${instructions}`
    const noticeText = room.notice ?? ''
    const notice = noticeText ? `Group notice (shared instructions for every member):\n${noticeText}` : ''
    const adminText = leads ? adminNote(room) : ''
    if (round.kickoff) return { text: [members, notice, adminText, roomKickoff(rt.uiLanguage?.())].filter(Boolean).join('\n\n'), images: [], files: [], meta: undefined }

    // Group rules, members list, notice, and admin role are delivered in full once
    // per context epoch (opening turn and after any compaction). Subsequent turns in
    // the same epoch send only a delta when group metadata changes plus a compact footer.
    const epoch = sessionId !== undefined ? (rt.contextRuntime?.epochOf?.(sessionId) ?? 0) : 0
    const prevMeta = sessionId !== undefined ? rt.contextRuntime?.groupMetaOf?.(sessionId) : undefined
    const metaPayload = { membersList, notice: noticeText, adminText }
    const metaHash = createHash('sha256').update(JSON.stringify(metaPayload)).digest('hex').slice(0, 16)
    const hasSnapshot = prevMeta !== undefined && prevMeta.epoch === epoch && prevMeta.full === true
    const hasCallRules = prevMeta?.hasCallRules === true
    const needsCallRules = overrideInstructions === undefined && !hasCallRules
    let headerBlocks
    let footer
    let nextMeta
    if (!hasSnapshot) {
      headerBlocks = [members, notice, adminText]
      footer = ROOM_REPLY
      nextMeta = sessionId !== undefined
        ? { hash: metaHash, epoch, full: true, hasCallRules: overrideInstructions === undefined, ...metaPayload }
        : undefined
    } else if (prevMeta.hash === metaHash) {
      headerBlocks = [overrideInstructions ?? (needsCallRules ? ROOM_CALLS : '')]
      footer = ROOM_REPLY_COMPACT
      nextMeta = needsCallRules
        ? { hash: metaHash, epoch, full: true, hasCallRules: true, ...metaPayload }
        : undefined
    } else {
      const deltas = []
      if (prevMeta.membersList !== membersList) deltas.push(`Updated group members: ${membersList}`)
      if (prevMeta.notice !== noticeText) {
        deltas.push(noticeText ? `Updated group notice (shared instructions for every member):\n${noticeText}` : 'Group notice was cleared.')
      }
      if (prevMeta.adminText !== adminText) {
        deltas.push(adminText ? `Updated group role: ${adminText}` : 'You are no longer this group\'s admin.')
      }
      if (overrideInstructions !== undefined) deltas.push(overrideInstructions)
      else if (needsCallRules) deltas.push(ROOM_CALLS)
      headerBlocks = deltas
      footer = ROOM_REPLY_COMPACT
      nextMeta = { hash: metaHash, epoch, full: true, hasCallRules: hasCallRules || overrideInstructions === undefined, ...metaPayload }
    }

    const goalForced = round.goalNudge === true || round.goalResume === true
    const fullGoal = rt.goalBlock?.(room, member, { nudge: round.goalNudge === true, resume: round.goalResume === true }) ?? ''
    const baseGoal = goalForced ? (rt.goalBlock?.(room, member) ?? '') : fullGoal
    const goalHash = baseGoal === '' ? '' : createHash('sha256').update(baseGoal).digest('hex').slice(0, 16)
    let goal = fullGoal
    if (fullGoal !== '' && hasSnapshot && !goalForced && room.goal?.status !== 'drafting' && prevMeta?.goalHash === goalHash) {
      const g = room.goal
      const stageInfo = g?.stages?.length ? `stage ${Math.min((g.current ?? 0) + 1, g.stages.length)}/${g.stages.length}` : ''
      const label = g?.title ? `Goal "${g.title}"` : 'The group goal'
      goal = `<group_goal status="${g?.status ?? 'active'}" unchanged="true">${label}${stageInfo ? ` (${stageInfo})` : ''} is unchanged from earlier in this conversation.</group_goal>`
    }
    if (sessionId !== undefined && goalHash !== (prevMeta?.goalHash ?? '')) {
      nextMeta = { ...(nextMeta ?? prevMeta ?? { hash: metaHash, epoch, full: true, hasCallRules: hasCallRules || overrideInstructions === undefined, ...metaPayload }), goalHash }
    } else if (nextMeta !== undefined) {
      nextMeta = { ...nextMeta, goalHash }
    }
    const answering = new Set(round.slots.filter(other => other.status === 'speaking').map(other => other.id))
    const working = deps.workingIn(room).filter(item => item.bot.id !== member.id && !answering.has(item.bot.id))
      .map(item => ({ ...item, unread: deps.unreadCount(room, item.bot.id) }))
    const omittedNotice = omittedCount > 0
      ? `(${omittedCount} earlier unread group message${omittedCount === 1 ? '' : 's'} not shown here; use read_group_chat to read them.)`
      : ''
    const text = [
      ...headerBlocks,
      goal,
      earlier.length
        ? `Earlier in the group, before this round (context only):\n${omittedNotice ? `${omittedNotice}\n` : ''}${deps.memberTranscript(room, earlier)}`
        : omittedNotice,
      owed.length ? `Results of the work you asked for that the lines here leave out (oldest first):\n${owed.map(result => (result.line
        ? transcript([result.line], deps.memberText(room), line => deps.projectRoomLine(room, line))
        : `[${result.name}'s result, message #${result.seq}, is not available here; read_group_chat with seq ${result.seq} reads it]`)).join('\n')}` : '',
      quiet.length ? `Finished without a closing message: ${quiet.join(' and ')}. What they said while they worked is their result; read_group_chat reads it.` : '',
      current.length
        ? `This round so far${spokeThisRound ? ', since your last message' : ', starting with the new message'} (oldest first):\n${deps.memberTranscript(room, current)}`
        : 'Nothing new in this round since your last message.',
      round.shown?.includes(member.id) ? '' : referenceNote(round.references),
      working.length > 0 ? `Still at work on what they were asked; each posts here when done: ${working.map(item => `${item.bot.name} (${deps.minutesSince(item.since)} min${item.unread > 0 ? `, with ${item.unread} group message(s) it has not read yet` : ''})`).join(', ')}.` : '',
      ...placeLines(round, slot),
      footer,
    ].filter(Boolean).join('\n\n')
    const shown = [...earlier, ...owed.flatMap(result => result.line ?? []), ...current]
    // If this turn's prompt is already delivering the text of an uncompleted pending ledger
    // dispatch addressed to `member` (e.g. a concurrent message B's turn picked up an earlier
    // recovered message A via `unseenWindow`), bind that seq to `slot.ledgerDispatchSeqs` so
    // THIS delivery seals `proof: 'native'` and any queued recovery slot for A does not re-send it.
    if (slot.workId === undefined && !slot.resultOnly) {
      const roomMembers = room.members.map(rt.botOf).filter(Boolean)
      const book = bookOf(room.id)
      const persisted = persistedCheck(book)
      for (const line of shown) {
        if (line === undefined || line === null || line.botId !== undefined || line.kind !== undefined || line.event !== undefined) continue
        const lineIdentityKeys = deps.roomIdentityKeysOf({ inboxId: line.messageId, rpcId: line.rpcId })
        const matched = line.dispatch === 'pending' && Number.isInteger(line.seq)
          ? (rt.ledger?.record?.(book, line.seq) ?? line)
          : deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: line.messageId, rpcId: line.rpcId }, persisted)
        const requiresReferencePayload = line.hasReferences === true || matched?.hasReferences === true
        const roundCarriesLineRefs = (round.references?.length ?? 0) > 0
          && lineIdentityKeys.some(key => round.userIdentities?.has(key))
        if (requiresReferencePayload && !roundCarriesLineRefs) continue
        if (lineIdentityKeys.length > 0) {
          const lineMentions = mentionsIn(line.text ?? '', roomMembers)
          const lineInvite = resolveUserInvite({ members: roomMembers, adminId: room.admin, mode: room.mode, mentions: lineMentions })
          if (addressedMembers(lineInvite, roomMembers).some(peer => peer.id === member.id)) {
            slot.roomMessageIdentities ??= new Set()
            for (const key of lineIdentityKeys) slot.roomMessageIdentities.add(key)
          }
        }
        if (matched === undefined || matched.dispatch !== 'pending' || !Number.isInteger(matched.seq)) continue
        if (slot.ledgerDispatchSeqs?.has(matched.seq) === true) continue
        if (!persisted(matched)) continue
        if (deps.isRoomLedgerSeqClosed(room, matched.seq, member.id)) continue
        if (deps.isPermanentlyUnverifiablePendingSeq(room.id, matched.seq)) continue
        if (deps.isRoomIdentityCancelled(room, { inboxId: matched.messageId, rpcId: matched.rpcId })) continue
        const mentions = mentionsIn(matched.text ?? '', roomMembers)
        const invite = resolveUserInvite({ members: roomMembers, adminId: room.admin, mode: room.mode, mentions })
        if (!addressedMembers(invite, roomMembers).some(peer => peer.id === member.id)) continue
        slot.ledgerDispatchSeqs ??= new Set()
        slot.ledgerDispatchSeqs.add(matched.seq)
        for (const key of deps.roomIdentityKeysOf({ inboxId: matched.messageId, rpcId: matched.rpcId })) {
          slot.roomMessageIdentities ??= new Set()
          slot.roomMessageIdentities.add(key)
        }
      }
    }
    const files = []
    for (const line of shown) {
      for (const linked of line.files ?? []) {
        const overflow = lineOverflow(line) ?? deps.roomOverflow(room, linked.attachmentId)
        if (overflow === undefined) {
          files.push(linked)
          continue
        }
        try {
          const file = await rt.projectRoomOverflow(overflow)
          if (file === undefined || file.withheld) continue
          const ref = file.changed
            ? await ctx.get?.('attachments')?.saveFile({ name: file.name, data: file.bytes })
            : overflow
          if (ref !== undefined) files.push(ref)
        } catch {
          // The original attachment must not be relayed when a safe copy is unavailable.
        }
      }
    }
    return { text, images: shown.flatMap(line => line.images ?? []), files, meta: nextMeta }
  }

  async function finishedLines(room, slot) {
    if (slot.finished === undefined) return { results: [], quiet: [] }
    const results = [...new Map((slot.finished.results ?? []).map(result => [result.seq, result])).values()].sort((a, b) => a.seq - b.seq)
    const inLog = new Map(room.log.map(line => [line.seq, line]))
    return {
      results: await Promise.all(results.map(async ({ name, seq }) => ({ name, seq, line: inLog.get(seq) ?? await rt.groupLine(room.id, seq).catch(() => undefined) }))),
      quiet: [...new Set(slot.finished.names ?? [])].filter(name => !results.some(result => result.name === name)),
    }
  }

  function placeLines(round, slot) {
    const lines = []
    if (slot.ordered) {
      const order = round.slots.filter(other => other.ordered)
      const index = order.indexOf(slot)
      const after = order.length - index - 1
      lines.push(`Members answer this message one at a time: ${order.map(other => slotLabel(other, slot)).join(' → ')}.`,
        `You are number ${index + 1} of ${order.length}. ${index === 0 ? 'Nobody spoke before you' : `${index} went before you`}${after === 0 ? ', and you are the last.' : `; ${after} after you will see your message.`}`)
    } else {
      const together = round.slots.filter(other => other !== slot && other.batch === slot.batch && other.id !== slot.id)
      if (together.length > 0) lines.push(`Called together with you: ${together.map(other => other.name).join(', ')}. You answer at the same time and do not see each other's replies until they post.`)
    }
    const latest = new Map()
    for (const other of round.slots) if (other.id !== slot.id && !(slot.ordered && other.ordered)) latest.set(other.id, other)
    if (latest.size > 0) lines.push(`Also in this round: ${[...latest.values()].map(other => slotLabel(other, slot)).join(', ')}.`)
    return lines
  }

  const postInRound = (room, member, text, duration, claims, changes, route = roomVisible(), files = [], called) => {
    deps.say(room, { who: member.name, botId: member.id, text, route, ...(duration === undefined ? {} : { duration }), ...(claims === undefined ? {} : { claims }), ...(changes === undefined ? {} : { changes }), ...(files.length > 0 ? { presented: files } : {}) }, undefined, { called })
    saveSoon()
    return room.seq
  }

  const claimsOf = (session, text, worked, calledPeer = false) => {
    if (session === undefined) return undefined
    const owner = rt.groupOwners.get(session.id)
    const hasBg = rt.hasSubagents?.(session.id) === true
      || (owner !== undefined && rt.hasRoomTasks?.(owner.roomId, owner.botId) === true)
    return claimsFor({
      text,
      base: rt.sessionFolder?.(session),
      worked,
      subagents: hasBg,
      runningJobs: rt.runningJobs?.(session.id)?.length ?? null,
      calledPeer,
    })
  }

  async function roomTurn(room, member, sessionId, { text, images = [], files = [], meta }, note, signal, round, slot, said = [], heard = () => {}, onWork = () => {}, onTurn = () => {}, onDelivered = () => {}, onPrepareDelivery = () => {}) {
    const by = slot.by
    if (signal.aborted) return null
    let ledgerDispatchSeqs = slot.ledgerDispatchSeqs instanceof Set
      ? [...slot.ledgerDispatchSeqs].filter(Number.isInteger).sort((a, b) => a - b)
      : []
    if (ledgerDispatchSeqs.length > 0) {
      const book = bookOf(room.id)
      const records = rt.ledger?.records?.(book)
      const { dispatchedAll, dispatchedBots, cancelledAll, cancelledBots } = deps.dispatchedStateOf(records)
      const cache = new Map()
      const stillPending = []
      let markedAny = false
      let hadCancelled = false
      let hadClaimed = false
      let hadUnknown = false
      for (const seq of ledgerDispatchSeqs) {
        if (
          dispatchedAll?.has(seq) === true
          || dispatchedBots?.get(seq)?.has(member.id) === true
        ) {
          if (cancelledAll?.has(seq) === true || cancelledBots?.get(seq)?.has(member.id) === true) {
            hadCancelled = true
          }
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        const receipt = await deps.checkMemberRoomLedgerReceipt(room, member.id, seq, cache)
        const resolved = receipt.status === 'queued'
          ? await deps.resolveQueuedMemberLedgerReceipt(room, member, seq, receipt, { signal, round, slot })
          : receipt.status
        if (resolved === 'consumed') {
          if (!deps.isRoomLedgerSeqCancelled(room, seq, member.id)) {
            deps.markRoomLedgerDispatched(room, seq, { botId: member.id })
            markedAny = true
          } else {
            hadCancelled = true
          }
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        if (resolved === 'claimed') {
          hadClaimed = true
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        if (resolved === 'cancelled') {
          hadCancelled = true
          slot.ledgerDispatchSeqs.delete(seq)
          continue
        }
        if (resolved === 'unknown') {
          // Fail closed: keep the ledger row `dispatch: 'pending'` (do not mark dispatched,
          // and remove from `slot.ledgerDispatchSeqs` so `onDelivered` cannot accidentally mark
          // it either) and do not re-enqueue until member receipt evidence is readable again.
          hadUnknown = true
          slot.ledgerDispatchSeqs.delete(seq)
          rt.warn?.('ds-bot: deferring roomTurn ledger dispatch %s#%d for %s because member receipt evidence is unreadable: %s', room.id, seq, member.name, receipt.error?.message ?? receipt.error ?? 'unknown')
          continue
        }
        stillPending.push(seq)
      }
      if (markedAny) {
        try { await rt.ledger.written?.(book) } catch {}
      }
      if (hadUnknown || hadClaimed) {
        deps.schedulePendingRoomLedgerRetry(room.id)
      }
      ledgerDispatchSeqs = stillPending
      if (signal.aborted || round.abort?.signal?.aborted || slot.status === 'cancelled' || slot.status === 'left') return null
      if (
        ledgerDispatchSeqs.length === 0
        && slot.workId === undefined
        && slot.resumedUpstream !== true
        && slot.finished === undefined
        && slot.hasNonLedgerDispatch !== true
      ) {
        if (!hadCancelled && !hadUnknown && !hadClaimed) onDelivered()
        return null
      }
    }
    const stableLedgerKey = slot.workId === undefined && ledgerDispatchSeqs.length > 0
      ? deps.roomLedgerBatchDispatchKey(room.id, ledgerDispatchSeqs, member.id)
      : undefined
    const exchangeId = stableLedgerKey ?? randomUUID()
    const explicitCalls = new Set()
    explicitCallsByExchange.set(exchangeId, explicitCalls)
    if (explicitCallsByExchange.size > 200) explicitCallsByExchange.delete(explicitCallsByExchange.keys().next().value)
    slot.exchangeId = exchangeId
    if (slot.externalInvites?.size) externalInviteExchanges.set(exchangeId, { roomId: room.id, slot })
    slot.explicitCalls = explicitCalls
    const turn = { botId: member.id, sessionId, exchangeId }
    const activity = {
      roomId: room.id, seq: slot.activitySeq ?? round.startSeq, workId: slot.workId,
      goal: rt.redactGroupVault?.(sessionId, slot.activityGoal ?? ((round.goalNudge || round.goalResume) ? room.goal?.title : undefined), { storage: true }),
    }
    const { started } = round
    started.push(turn)
    const seenAt = room.seq
    const busy = rt.live.get(sessionId)?.turn !== undefined || rt.hasSubagents?.(sessionId) === true
    let deliveryKey = stableLedgerKey
    if (slot.workId !== undefined) {
      deliveryKey = `room-call:${slot.workId}:${exchangeId}`
      const handle = writableDb()
      if (handle !== null) {
        try {
          handle.recordDirectDeliveryAttempt({
            workId: slot.workId,
            idempotencyKey: deliveryKey,
            sessionId,
            ...(Number.isInteger(slot.throughSeq) ? { throughSeq: slot.throughSeq } : {}),
          })
        } catch (error) {
          if (error?.code === 'coordination/work_paused') {
            // Preserve the original `paused` / `needs_verification` status and reason untouched.
            const idx = started.indexOf(turn)
            if (idx !== -1) started.splice(idx, 1)
            return null
          }
          // Fail closed: never deliver into DSH without a durable delivery key in SQLite.
          rt.warn?.('ds-bot: persisting delivery attempt for room work %s failed: %s', slot.workId, error?.message ?? error)
          try {
            handle.pauseWork(slot.workId, {
              status: 'needs_verification',
              reason: 'delivery_attempt_unpersisted',
              detail: { sessionId, error: String(error?.message ?? error).slice(0, 300) },
            })
          } catch { /* best-effort */ }
          const idx = started.indexOf(turn)
          if (idx !== -1) started.splice(idx, 1)
          return { failure: { code: 'COORDINATION', message: String(error?.message ?? error).slice(0, 300) } }
        }
      }
    }
    let doneSettled = false
    let doneValue
    const done = new Promise((resolve) => {
      let timer
      let grace
      const onAbort = () => finish(null)
      const finish = (value) => {
        if (doneSettled) return
        doneSettled = true
        doneValue = value
        clearTimeout(timer)
        clearTimeout(grace)
        signal.removeEventListener('abort', onAbort)
        rt.roomWaiters.delete(exchangeId)
        if (value?.missed === true) deps.rememberMissedExchange(exchangeId)
        if (value === null || value?.failure !== undefined || value?.missed === true || value?.left === true) {
          deps.dropLateTurnDelivery(exchangeId)
        }
        resolve(value)
      }
      const touch = () => {
        clearTimeout(timer)
        timer = setTimeout(() => finish({ missed: true }), ROOM_REPLY_TIMEOUT_MS)
      }
      const touchWorkGrace = (tool) => {
        if (!INSTANT_WORK_TOOLS.has(tool)) grace ??= setTimeout(() => finish({ working: true }), ROOM_WORK_GRACE_MS)
      }
      const work = (tool) => {
        onWork()
        touchWorkGrace(tool)
      }
      const onStepSay = (raw) => {
        const step = stripOwnName(member.name, raw)
        if (isPass(step)) return
        said.push(step)
        heard(step)
      }
      touch()
      rt.roomWaiters.set(exchangeId, {
        sessionId, botId: member.id, roomId: room.id, slot,
        explicitCalls: slot.explicitCalls,
        resolve: finish,
        fail: failure => finish({ failure }),
        recordActivity: (turnNumber) => {
          if (!Number.isInteger(turnNumber)) return
          const key = `${sessionId}:${turnNumber}`
          if (activityContexts.has(key)) return
          activityContexts.set(key, activity)
          if (activityContexts.size > 100) activityContexts.delete(activityContexts.keys().next().value)
        },
        setTurn: (turnNumber) => {
          if (Number.isInteger(turnNumber)) {
            if (slot.workId !== undefined) {
              try { writableDb()?.recordActiveTurn?.(slot.workId, turnNumber) } catch { /* best-effort */ }
            }
            onTurn(turnNumber)
          }
        },
        touch, touchWorkGrace, work, say: onStepSay,
        approval: () => finish({ approval: true }),
      })
      signal.addEventListener('abort', onAbort, { once: true })
    })
    let enqueueSkipped = false
    let skipReason
    let alreadyConsumedSeqs
    let liveAgentAtSkip
    let parkedInLiveAgent
    const roomMessageIdentitySet = new Set(slot.roomMessageIdentities ?? [])
    for (const seq of ledgerDispatchSeqs) {
      for (const key of deps.roomLedgerIdentityKeysForSeq(room.id, seq)) roomMessageIdentitySet.add(key)
    }
    const roomMessageIdentities = [...roomMessageIdentitySet]
    onPrepareDelivery(exchangeId)
    try {
      let flushConfirmed = true
      try {
        await rt.deliver({
          fromId: undefined,
          toId: member.id,
          sessionId,
          role: 'room',
          roomId: room.id,
          exchangeId,
          ...(deliveryKey ? { idempotencyKey: deliveryKey } : {}),
          note,
          text,
          images,
          files,
          steer: busy,
          ...(by ? { askedBy: by } : {}),
          ...(slot.resultRef ? { resultRef: slot.resultRef } : {}),
          ...(slot.workId ? { work: slot.workId, batchKey: slot.workId } : {}),
          ...(slot.resumedUpstream ? { resumedUpstream: true } : {}),
          ...(slot.userOriginated ? { userOriginated: true } : {}),
          ...(ledgerDispatchSeqs.length > 0 ? { ledgerDispatchSeqs } : {}),
          ...(roomMessageIdentities.length > 0 ? { roomMessageIdentities } : {}),
          onFlushSettled: ({ ok }) => {
            if (!ok) return
            if (gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) return
            if (
              !signal.aborted
              && !round.abort?.signal?.aborted
              && slot.status !== 'cancelled'
              && slot.status !== 'left'
              && slot.status !== 'failed'
              && slot.status !== 'missed'
            ) {
              deps.finalizeLateTurnDelivery(exchangeId)
            }
            if (ledgerDispatchSeqs.length > 0) {
              deps.schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true })
            }
          },
          shouldEnqueue: (agent) => {
          if (
            gs.disposed
            || rt.deletingRooms?.has(room.id)
            || signal.aborted
            || round.abort?.signal?.aborted
            || slot.status === 'cancelled'
            || slot.status === 'left'
          ) {
            enqueueSkipped = true
            skipReason = 'cancelled'
            return false
          }
          if (ledgerDispatchSeqs.length > 0) {
            const book = bookOf(room.id)
            const records = rt.ledger?.records?.(book)
            const { dispatchedAll, dispatchedBots, cancelledAll, cancelledBots } = deps.dispatchedStateOf(records)
            for (const seq of ledgerDispatchSeqs) {
              if (cancelledAll?.has(seq) === true || cancelledBots?.get(seq)?.has(member.id) === true) {
                enqueueSkipped = true
                skipReason = 'cancelled'
                return false
              }
            }
            const remaining = ledgerDispatchSeqs.filter(seq => (
              dispatchedAll?.has(seq) !== true
              && dispatchedBots?.get(seq)?.has(member.id) !== true
            ))
            if (
              remaining.length === 0
              && slot.workId === undefined
              && slot.resumedUpstream !== true
              && slot.finished === undefined
              && slot.hasNonLedgerDispatch !== true
            ) {
              enqueueSkipped = true
              skipReason = 'already-dispatched'
              return false
            }
          }
          // Defense-in-depth at the exact pre-enqueue boundary: `deliver` has just resolved
          // the live target `agent` under its session lease. Inspect `agent`'s live events
          // and inbox synchronously so the same stable ledger key or seq can never be enqueued
          // a second time even if earlier cold checks raced or saw stale state.
          if (agent !== undefined && (ledgerDispatchSeqs.length > 0 || stableLedgerKey !== undefined)) {
            const liveEvents = typeof agent.session?.snapshotEvents === 'function' ? agent.session.snapshotEvents() : []
            if (stableLedgerKey !== undefined) {
              if (liveEvents.some(ev => ev?.type === 'user/message' && deps.matchesKey(ev.data?.source, stableLedgerKey))) {
                alreadyConsumedSeqs = [...ledgerDispatchSeqs]
                liveAgentAtSkip = agent
                enqueueSkipped = true
                skipReason = 'already-consumed'
                return false
              }
              const parkedByKey = deps.findParkedRoomDelivery(agent, stableLedgerKey)
              if (parkedByKey !== undefined) {
                parkedInLiveAgent = {
                  agent,
                  key: stableLedgerKey,
                  parkedId: parkedByKey.parked.id,
                  seqs: [...ledgerDispatchSeqs],
                }
                enqueueSkipped = true
                skipReason = 'already-queued'
                return false
              }
            }
            if (ledgerDispatchSeqs.length > 0) {
              const consumed = []
              let hasExisting = false
              for (const seq of ledgerDispatchSeqs) {
                const state = deps.inspectRoomLedgerReceiptInEvents(liveEvents, room.id, seq, member.id, {
                  liveStatus: agent.status,
                  liveInbox: agent.inbox,
                })
                if (state.status === 'consumed') {
                  consumed.push(seq)
                  hasExisting = true
                } else if (state.status === 'claimed') {
                  hasExisting = true
                } else if (state.status === 'queued') {
                  hasExisting = true
                  const found = deps.findParkedRoomLedgerDelivery(agent, room.id, seq, member.id)
                  if (found !== undefined && parkedInLiveAgent === undefined) {
                    parkedInLiveAgent = {
                      agent,
                      key: found.parked?.source?.idempotencyKey ?? deps.roomLedgerDispatchKey(room.id, seq, member.id),
                      parkedId: found.parked.id,
                      seqs: [seq],
                    }
                  }
                }
              }
              if (hasExisting) {
                if (consumed.length > 0) {
                  alreadyConsumedSeqs = consumed
                  liveAgentAtSkip = agent
                }
                enqueueSkipped = true
                skipReason = parkedInLiveAgent !== undefined ? 'already-queued' : (consumed.length > 0 ? 'already-consumed' : 'already-claimed')
                return false
              }
            }
          }
          return true
        },
      })
      } catch (error) {
        if (error?.delivered === true && error?.code === 'coordination/dispatch-timeout' && !lostSession(error)) {
          // Post-enqueue flush timed out while the write is still in flight: keep the
          // waiter alive so the Bot's live turn finishes cleanly, while deferring ledger
          // `dispatched` marks until persisted-receipt verification succeeds. Genuine
          // flush write failures still throw so the round marks the slot failed (#510).
          flushConfirmed = false
          rt.warn('ds-bot: group delivery to %s enqueued but post-enqueue flush did not complete: %s', member.name, error)
        } else {
          throw error
        }
      }
      if (enqueueSkipped) {
        deps.dropLateTurnDelivery(exchangeId)
        const markBackfilledSeqs = async (seqs) => {
          if (!Array.isArray(seqs) || seqs.length === 0) return
          const book = bookOf(room.id)
          let marked = false
          for (const seq of seqs) {
            if (!deps.isRoomLedgerSeqCancelled(room, seq, member.id)) {
              deps.markRoomLedgerDispatched(room, seq, { botId: member.id })
              slot.ledgerDispatchSeqs?.delete(seq)
              marked = true
            }
          }
          if (marked) {
            try { await rt.ledger.written?.(book) } catch {}
          }
        }
        if (Array.isArray(alreadyConsumedSeqs) && alreadyConsumedSeqs.length > 0) {
          const check = await deps.confirmLiveMemberReceiptsPersisted(
            room,
            member.id,
            alreadyConsumedSeqs,
            sessionId,
            liveAgentAtSkip ?? ctx.get?.('agents')?.get?.(sessionId),
          )
          if (check.persistedSeqs.length > 0) await markBackfilledSeqs(check.persistedSeqs)
          if (check.unpersistedSeqs.length > 0) {
            for (const seq of check.unpersistedSeqs) slot.ledgerDispatchSeqs?.delete(seq)
            deps.schedulePendingRoomLedgerRetry(room.id)
          }
        }
        if (skipReason === 'already-queued' && parkedInLiveAgent !== undefined) {
          const res = await deps.resolveQueuedMemberLedgerDelivery(room, member, parkedInLiveAgent.seqs, {
            agent: parkedInLiveAgent.agent,
            sessionId,
            parkedId: parkedInLiveAgent.parkedId,
            key: parkedInLiveAgent.key,
            signal,
            round,
            slot,
          })
          if (res.consumedSeqs.length > 0) await markBackfilledSeqs(res.consumedSeqs)
          if (res.status === 'unknown' || res.status === 'claimed' || res.status === 'not_found') {
            deps.schedulePendingRoomLedgerRetry(room.id)
          }
        } else if (skipReason === 'already-claimed') {
          deps.schedulePendingRoomLedgerRetry(room.id)
        }
        rt.roomWaiters.get(exchangeId)?.resolve(null)
        const idx = started.indexOf(turn)
        if (idx !== -1) started.splice(idx, 1)
        return null
      }
      // An in-flight delivery can finish flushing after a clean part advances the cursor.
      room.seen[member.id] = Math.max(room.seen[member.id] ?? 0, seenAt)
      if (meta !== undefined) rt.contextRuntime?.setGroupMeta?.(sessionId, meta, { persist: false })
      if (ledgerDispatchSeqs.length > 0 && slot.ledgerDispatchSeqs !== undefined && slot.ledgerDispatchSeqs.size > 0) {
        if (!flushConfirmed) {
          slot.ledgerDispatchSeqs.clear()
          deps.schedulePendingRoomLedgerRetry(room.id)
        } else {
          const liveMember = ctx.get?.('agents')?.get?.(sessionId)
          const check = await deps.confirmLiveMemberReceiptsPersisted(
            room,
            member.id,
            [...slot.ledgerDispatchSeqs],
            sessionId,
            liveMember,
          )
          if (check.unpersistedSeqs.length > 0) {
            for (const seq of check.unpersistedSeqs) slot.ledgerDispatchSeqs.delete(seq)
            deps.schedulePendingRoomLedgerRetry(room.id)
          }
        }
      }
      onDelivered({ persisted: flushConfirmed })
      if (rt.state.questions[sessionId] !== undefined || rt.state.views[sessionId] !== undefined) rt.roomWaiters.get(exchangeId)?.resolve({ answer: true })
      else if (rt.waitsForApproval?.(sessionId)) rt.roomWaiters.get(exchangeId)?.approval()
      else if (busy) rt.roomWaiters.get(exchangeId)?.resolve({ working: true })
    } catch (error) {
      rt.warn('ds-bot: group delivery to %s failed: %s', member.name, error)
      const lost = lostSession(error)
      if (lost && room.sessions?.[member.id] === sessionId) {
        rt.retireGroupSession(room, member.id)
        saveSoon()
      }
      if (error?.delivered !== true || (lost && typeof doneValue !== 'string' && !(doneValue?.answer === true && doneSettled))) {
        deps.dropLateTurnDelivery(exchangeId)
      }
      rt.roomWaiters.get(exchangeId)?.fail({ code: lost ? 'SESSION_RESET' : 'SESSION', message: String(error?.message ?? error).slice(0, 300) })
    }
    const reply = await done
    const liveSid = room.sessions?.[member.id] ?? sessionId
    if ((typeof reply === 'string' || reply?.failure !== undefined || reply?.left === true) && !rt.hasSubagents?.(liveSid) && !rt.hasRoomTasks?.(room.id, member.id)) {
      const idx = started.indexOf(turn)
      if (idx !== -1) started.splice(idx, 1)
    }
    if (reply === null || typeof reply === 'object') return reply
    return stripOwnName(member.name, String(reply ?? '').trim())
  }

  const waitersOf = (sessionId) => {
    const owner = rt.groupOwners.get(sessionId)
    return [...rt.roomWaiters.values()].filter(waiter => waiter.sessionId === sessionId
      || (owner !== undefined && waiter.botId === owner.botId && waiter.roomId === owner.roomId))
  }

  const rt_touchRoomTurn = (sessionId) => { for (const waiter of waitersOf(sessionId)) waiter.touch() }

  const rt_abortRoomWaiters = (sessionId, result = { left: true }) => {
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.resolve(result)
    return waiters.length > 0
  }

  const rt_failRoomTurn = (sessionId, failure) => {
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.fail(failure)
    return waiters.length > 0
  }

  const rt_settleUnadmittedRoomCall = (sessionId, source, failure) => {
    if (typeof source.work !== 'string' || typeof source.idempotencyKey !== 'string') return false
    const owner = rt.groupOwners.get(sessionId)
    const room = owner === undefined ? undefined : rt.roomOf(owner.roomId)
    if (room === undefined) return false
    const work = writableDb()?.getWork(source.work)
    if (work?.sessionId !== sessionId || work.activeDeliveryKey !== source.idempotencyKey) return false
    void deps.settleRoomCallWork(room, work.workId, failure === undefined ? 'stopped' : 'failed', { error: failure })
      .catch(error => rt.warn('ds-bot: group recovery for %s failed to settle: %s', work.workId, error))
    return true
  }

  const rt_yieldRoomTurn = (sessionId) => { for (const waiter of waitersOf(sessionId)) waiter.approval() }

  const rt_touchRoomWorkGrace = (sessionId, tool) => {
    if (!isWorkTool(tool)) return
    for (const waiter of waitersOf(sessionId)) waiter.touchWorkGrace?.(tool)
  }

  const rt_workRoomTurn = (sessionId, tool) => {
    if (!isWorkTool(tool)) return
    const waiters = waitersOf(sessionId)
    for (const waiter of waiters) waiter.work(tool)
  }

  const rt_nudgeRoom = (roomId) => {
    for (const round of rt.roomProgress.values()) {
      if (round.roomId === roomId) setImmediate(() => round.nudge?.())
    }
  }

  function callIn(round, callees, note, by, {
    ordered = false,
    resultOnly = false,
    parentWorkId,
    callerExchangeId,
    follows,
    returnAddress,
    resumeWorkId,
    resumeBy,
    existingChildren,
    goalText,
    inviteText,
    activitySeq,
    invitePosterId,
    externalInvite = false,
    dedupExcludeExchangeId,
    userOriginated = false,
    ledgerDispatchSeq,
  } = {}) {
    if (Number.isInteger(ledgerDispatchSeq)) {
      const book = bookOf(round.roomId)
      const { dispatchedAll, dispatchedBots } = deps.dispatchedStateOf(rt.ledger?.records?.(book))
      if (dispatchedAll?.has(ledgerDispatchSeq) === true) return { ok: true }
      const doneBots = dispatchedBots?.get(ledgerDispatchSeq)
      if (doneBots !== undefined && doneBots.size > 0) {
        callees = callees.filter(peer => !doneBots.has(peer.id))
      }
    }
    if (callees.length === 0) {
      if (Number.isInteger(ledgerDispatchSeq)) {
        deps.markRoomLedgerDispatched(rt.roomOf(round.roomId), ledgerDispatchSeq, { all: true })
      }
      return { ok: true }
    }
    // An invite (no explicit delegation call, no result, no resume) wakes its members
    // without any work row: register the input it carries when the round arms the slots,
    // so admission dedup sees the execution starting here (`scanGroupInvites`) however the
    // invite arrived — a user post, or a Bot-authored mention dequeued from a cold or warm
    // round. `invitePosterId` keeps the strict privacy filter honest: a private Bot's
    // invite matches only for the poster that caused it.
    if (by === undefined && !resultOnly && resumeWorkId === undefined && typeof inviteText === 'string' && inviteText.trim() !== '') {
      deps.registerInvites(round.roomId, callees.map(peer => peer.id), { posterId: invitePosterId, text: inviteText, round })
    }
    const room = rt.roomOf(round.roomId)
    let childWorkByBot = existingChildren
    let duplicates = []
    if (by !== undefined && !resultOnly && resumeWorkId === undefined && childWorkByBot === undefined && room !== undefined) {
      const opened = deps.openRoomCall(room, by, callees, { parentWorkId, callerExchangeId, follows, returnAddress, goalText, dedupExcludeExchangeId })
      if (opened?.cycle === true) {
        return { cycle: true, target: opened.target }
      }
      duplicates = opened?.duplicates ?? []
      if (opened?.duplicate === true) {
        return { ok: true, duplicate: true, duplicates }
      }
      if (opened?.children) {
        childWorkByBot = new Map(opened.children.map(item => [item.peer.id, item.work.workId]))
      }
    }
    // A callee already executing this exact task is never scheduled again (#2551):
    // its input was merged into the existing execution as a revision inside `openRoomCall`.
    const duplicateIds = new Set(duplicates.map(item => item.peer?.id).filter(Boolean))
    const speakers = childWorkByBot !== undefined && duplicateIds.size > 0
      ? callees.filter(peer => !duplicateIds.has(peer.id))
      : callees
    if (speakers.length === 0) return { ok: true, duplicate: true, duplicates }
    round.batches = (round.batches ?? 0) + 1
    const effectiveBy = resumeWorkId !== undefined ? resumeBy : by
    let last
    for (const peer of speakers) {
      const workId = resumeWorkId ?? childWorkByBot?.get(peer.id)
      const waiting = round.slots.findIndex(slot => slot.id === peer.id
        && slot.status === 'waiting'
        && (workId === undefined || slot.workId === undefined || slot.workId === workId))
      if (resultOnly && waiting !== -1) continue
      const moves = waiting === -1 || (ordered && round.slots[waiting].ordered === true)
      const slot = waiting === -1 ? { id: peer.id, name: peer.name, status: 'waiting' } : round.slots[waiting]
      if (resumeWorkId !== undefined) {
        delete slot.resultOnly
        slot.resumedUpstream = true
      } else if (!resultOnly) {
        delete slot.resultOnly
      } else if (waiting === -1) {
        slot.resultOnly = true
      }
      if (moves && waiting !== -1) round.slots.splice(waiting, 1)
      slot.note = note
      slot.activityGoal = goalText
      slot.activitySeq = activitySeq
      if (externalInvite && room !== undefined && !isPrivateBot(peer) && deps.visibleInvitePost(room, activitySeq, invitePosterId, peer.id)) {
        try {
          writableDb()?.addExternalGroupInvite?.(room.id, activitySeq, invitePosterId, peer.id)
          slot.externalInvites ??= new Set()
          slot.externalInvites.add(activitySeq)
        } catch (error) {
          deps.warnInvite(error)
        }
      }
      slot.batch = round.batches
      if (userOriginated === true) slot.userOriginated = true
      if (Number.isInteger(ledgerDispatchSeq)) {
        slot.ledgerDispatchSeqs ??= new Set()
        slot.ledgerDispatchSeqs.add(ledgerDispatchSeq)
      } else {
        slot.hasNonLedgerDispatch = true
      }
      if (workId !== undefined) slot.workId = workId
      if (effectiveBy === undefined) delete slot.by
      else slot.by = effectiveBy
      if (!moves) slot.ordered = false
      else if (!ordered) round.slots.push(slot)
      else {
        slot.ordered = true
        const queue = round.slots.findIndex(other => other.ordered && other.status === 'waiting')
        round.slots.splice(last ? round.slots.indexOf(last) + 1 : queue === -1 ? round.slots.length : queue, 0, slot)
        last = slot
      }
    }
    round.nudge?.()
    return duplicates.length > 0 ? { ok: true, duplicates } : { ok: true }
  }

  const startable = (round, slot) => {
    if (slot.status !== 'waiting' || round.slots.some(other => other.id === slot.id && other.status === 'speaking')) return false
    if (!slot.ordered) return true
    const at = round.slots.indexOf(slot)
    return round.slots.every((other, index) => !other.ordered || other === slot || (other.status !== 'speaking' && !(other.status === 'waiting' && index < at)))
  }

  const takePendingResumedWorks = (exchangeId) => {
    if (typeof exchangeId !== 'string' || exchangeId === '') return undefined
    const ids = pendingResumedRoomWorks.get(exchangeId)
    if (ids !== undefined) pendingResumedRoomWorks.delete(exchangeId)
    return ids
  }

  const resumePausedRoomWorks = (room, round, { reason = 'user_resume', workId } = {}) => {
    const handle = writableDb()
    if (handle === null || room === undefined) return 0
    const paused = handle.listWorks({ kind: 'room_work', roomId: room.id, statuses: ['paused', 'needs_verification'], limit: 200 })
      .filter(work => (deps.isDelegationWork(work) || deps.isChainWork(work)) && (workId === undefined || work.workId === workId))
    if (paused.length === 0) {
      if (reason === 'user_message' || reason === 'goal_resume') deps.resetRoomChainProgress(room)
      return 0
    }
    let resumedCount = 0
    const resumedCalls = []
    const claimedIds = new Set()
    for (const work of paused) {
      const res = handle.resumeWork(work.workId, { resumeChain: true, resetProgress: true, reason })
      if (!res.resumed) continue
      resumedCount += 1
      for (const qId of res.queuedWorkIds ?? []) {
        if (claimedIds.has(qId)) continue
        claimedIds.add(qId)
        const queuedWork = handle.getWork(qId)
        if (!queuedWork || deps.isReportWork(queuedWork)) continue
        if (deps.isChainWork(queuedWork)) {
          deps.parkChainWorkIdle(handle, qId)
        } else if (deps.isCallWork(queuedWork)) {
          handle.claimReady({ workId: qId, owner: 'groups:round' })
          resumedCalls.push(queuedWork)
        } else if (deps.isCallerWork(queuedWork)) {
          handle.settleWork({ workId: qId, outcome: 'done', force: true, summary: 'Resumed after pause' })
        }
      }
    }
    if (round !== undefined && resumedCalls.length > 0) {
      for (const work of resumedCalls) {
        const peer = rt.botOf(work.botId)
        if (peer === undefined || !room.members.includes(peer.id)) continue
        callIn(round, [peer], 'the user continued after a pause', work.meta?.callerBotId, {
          existingChildren: new Map([[peer.id, work.workId]]),
          userOriginated: true,
        })
      }
    }
    return resumedCount
  }

  const rt_clearRoomIdleStreak = (roomId) => {
    const room = rt.roomOf(roomId)
    if (room === undefined) return
    resumePausedRoomWorks(room, runningRound(room.id), { reason: 'goal_resume' })
  }

  async function resumeRoomPause(roomId, { workId } = {}) {
    await rt.load()
    const room = rt.roomOf(roomId)
    if (room === undefined) return false
    const handle = writableDb()
    if (handle === null) return false
    const paused = handle.listWorks({ kind: 'room_work', roomId: room.id, statuses: ['paused', 'needs_verification'], limit: 200 })
      .filter(work => (deps.isDelegationWork(work) || deps.isChainWork(work)) && (workId === undefined || work.workId === workId))
    const hadIdlePause = room.idlePaused !== undefined
    if (paused.length === 0 && !hadIdlePause) return false
    if (hadIdlePause) {
      delete room.idlePaused
      delete room.idleRelays
      delete room.idleEdges
      await rt.save()
    }
    if (paused.length === 0) return true
    const running = runningRound(room.id)
    if (running !== undefined && !running.starting && !running.closed) {
      resumePausedRoomWorks(room, running, { reason: 'user_continue', workId })
      running.nudge?.()
      return true
    }
    const resumedCalls = paused.filter(deps.isCallWork)
    resumePausedRoomWorks(room, undefined, { reason: 'user_continue', workId })
    if (resumedCalls.length > 0) {
      const exchangeId = randomUUID()
      const resumedWorkIds = resumedCalls.map(w => w.workId)
      pendingResumedRoomWorks.set(exchangeId, resumedWorkIds)
      if (pendingResumedRoomWorks.size > 200) pendingResumedRoomWorks.delete(pendingResumedRoomWorks.keys().next().value)
      const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: '[Group chat · user continued paused calls]' }],
        source: {
          kind: SOURCE_KIND,
          form: 'relay',
          role: 'post',
          exchangeId,
          roomId: room.id,
          resumedPause: true,
          resumedWorkIds,
        },
      }))
      await ctx.sessions.flush(agent.session)
    }
    return true
  }

  const waitingLines = (agent) => {
    const lines = []
    for (const list of ['nextStep', 'nextTurn']) {
      for (const message of agent?.inbox?.[list] ?? []) {
        if (message.source?.kind !== 'user') return lines
        // API Runs bind to DSH's user/message event. Leave those prompts queued
        // for their own turn instead of consuming them in an unrelated round.
        if (typeof message.source.rpcId === 'string' && message.source.rpcId.startsWith('api:')) return lines
        const content = Array.isArray(message.content) ? message.content : []
        const text = textOf(content)
        if (text === '' || content.some(block => block?.type !== 'text') || text.includes('dsh-session:')) return lines
        const messageId = typeof message.messageId === 'string' && message.messageId !== ''
          ? message.messageId
          : (typeof message.id === 'string' && message.id !== '' ? message.id : undefined)
        lines.push({
          id: message.id, text, source: message.source,
          ...(messageId !== undefined ? { messageId } : {}),
          ...(Number.isInteger(message.eventSeq) ? { eventSeq: message.eventSeq } : {}),
          ...(typeof message.eventSession === 'string' ? { eventSession: message.eventSession } : {}),
          ...(viaOf(message.source) ? { via: viaOf(message.source) } : {}),
        })
      }
    }
    return lines
  }

  const hasInboxLine = (agent, lineId) => {
    for (const list of ['nextStep', 'nextTurn']) {
      if ((agent?.inbox?.[list] ?? []).some(message => message?.id === lineId)) return true
    }
    return false
  }

  async function withRoomInboxExclusive(agent, fn) {
    if (typeof agent?.runMaintenance !== 'function') return fn()
    let entered = false
    try {
      return await agent.runMaintenance(async () => {
        entered = true
        return await fn()
      })
    } catch (error) {
      if (entered) throw error
      // Agent is already running a turn or inside another maintenance block; fall back to
      // the in-flight handover protocol (`agent/pre-step` + durable ledger supersession).
      return fn()
    }
  }

  const postHasReferences = post => (post?.references?.length ?? 0) > 0

  const postHasImages = post => (post?.images?.length ?? 0) > 0 || (post?.record?.images?.length ?? 0) > 0

  const postRequiresIsolatedRound = post => postHasReferences(post) || postHasImages(post)

  const roundHasReferences = round => (round?.references?.length ?? 0) > 0 || round?.hasReferences === true

  const roundHasImages = round => round?.hasImages === true

  const canRoundAdmitNewUserLine = round => !round?.kickoff && !roundHasReferences(round) && !roundHasImages(round)

  const splitRoundBatch = (queued) => {
    const list = Array.isArray(queued) ? queued : []
    if (list.length <= 1 || !list.some(postRequiresIsolatedRound)) return { batch: list, rest: [] }
    const firstIsolatedAt = list.findIndex(postRequiresIsolatedRound)
    if (firstIsolatedAt === 0) return { batch: [list[0]], rest: list.slice(1) }
    return { batch: list.slice(0, firstIsolatedAt), rest: list.slice(firstIsolatedAt) }
  }

  async function drainRoomInbox(room, round, agent, signal) {
    if (!canRoundAdmitNewUserLine(round) || hasBlockingPendingLedgerHead(room)) return
    deps.pruneCommittedRoomInbox(room, agent)
    const candidates = waitingLines(agent).filter(line => !round.unwritableInboxIds?.has(line.id))
    if (candidates.length === 0) return
    const roomSid = rt.sessionOfRoom(room)
    const members = room.members.map(rt.botOf).filter(Boolean)
    const book = bookOf(room.id)
    let drainedAny = false
    await withRoomInboxExclusive(agent, async () => {
      for (const line of candidates) {
        if (!hasInboxLine(agent, line.id)) continue
        const inboxId = typeof line.messageId === 'string' && line.messageId !== ''
          ? line.messageId
          : (typeof line.id === 'string' && line.id !== '' ? line.id : undefined)
        const rpcId = typeof line.source?.rpcId === 'string' && line.source.rpcId.trim() !== '' ? line.source.rpcId.trim() : undefined
        const identity = { inboxId, rpcId }
        if (deps.sessionHasRoomUserMessage(agent, identity)) {
          if (agent.inbox.remove(line.id) === true && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
            void ctx.sessions.flush(agent.session).catch(() => {})
          }
          continue
        }
        // Write-ahead (ledger-before-dequeue): persist the user message to the room ledger
        // and wait until it is durably on disk BEFORE removing it from DSH's inbox. If the
        // ledger write fails or the host restarts before landing, the message remains in the
        // DSH inbox instead of being lost from both stores.
        const existing = deps.findRoomLedgerHandover(room.id, identity)
        if (existing.persisted === true) {
          if (agent.inbox.remove(line.id) === true && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
            void ctx.sessions.flush(agent.session).catch(() => {})
          }
          if (existing.record?.dispatch === 'pending') {
            void deps.recoverPendingRoomLedgerDispatches(room, agent)
          }
          continue
        }
        if (deps.findInFlightRoomDrain(room.id, identity) !== undefined) continue
        const drainEntry = {
          inboxId,
          rpcId,
          seq: existing.record?.seq,
          state: 'writing',
          userMessageLanded: false,
          sessionAborted: false,
          claimedTurn: undefined,
          writeFailed: false,
        }
        deps.trackInFlightRoomDrain(room.id, drainEntry)
        let record
        try {
          if (existing.found && existing.record !== undefined) {
            const pendingWrite = Number.isInteger(existing.record.seq)
              ? (lineWrites.get(deps.lineWriteKey(room, existing.record.seq)) ?? rt.ledger.written?.(book))
              : rt.ledger.written?.(book)
            try {
              if (pendingWrite !== undefined) await pendingWrite
            } catch (error) {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
              deps.sayUnsaved(room, error)
              continue
            }
            if (deps.findRoomLedgerHandover(room.id, identity).persisted !== true && drainEntry.state === 'writing') {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              continue
            }
          } else {
            record = deps.appendLine(room, {
              who: 'User',
              text: line.text,
              ...(line.via ? { via: line.via } : {}),
              ...(rpcId === undefined ? {} : { rpcId }),
              ...(line.eventSeq !== undefined ? { eventSeq: line.eventSeq } : {}),
              ...(line.eventSession !== undefined ? { eventSession: line.eventSession } : {}),
              ...(inboxId !== undefined ? { messageId: inboxId } : {}),
              dispatch: 'pending',
            })
            drainEntry.seq = record.seq
            const write = lineWrites.get(deps.lineWriteKey(room, record.seq)) ?? rt.ledger.written?.(book)
            try {
              if (write !== undefined) await write
            } catch (error) {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              drainEntry.writeFailed = true
              deps.noteFailedRoomLedgerHandover(room.id, identity)
              rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
              deps.sayUnsaved(room, error)
              continue
            }
            if (!persistedCheck(book)(record)) {
              round.unwritableInboxIds ??= new Set()
              round.unwritableInboxIds.add(line.id)
              drainEntry.writeFailed = true
              deps.noteFailedRoomLedgerHandover(room.id, identity)
              continue
            }
          }

          // Commit Point A: reconcile ownership with DSH's native turn before drawing or
          // scheduling members. Never flip ownership on a fixed timeout: wait until THIS
          // target message lands as native `user/message`, OR the claimed DSH turn ends
          // without emitting it, OR the round is aborted.
          if (drainEntry.state === 'session-won' && !drainEntry.userMessageLanded && !deps.sessionHasRoomUserMessage(agent, identity)) {
            if (agent?.status === 'running' && typeof roomSid === 'string' && roomSid !== '') {
              await deps.waitSessionHandover(roomSid, agent, drainEntry, identity, signal)
            }
          }
          const sessionOwns = drainEntry.userMessageLanded === true || deps.sessionHasRoomUserMessage(agent, identity)
          if (sessionOwns) {
            drainEntry.state = 'session-won'
            if (record !== undefined) await deps.supersedeRoomLedgerLine(room, record, 'session-claimed', { session: agent?.session })
            else if (existing.record !== undefined) await deps.supersedeRoomLedgerLine(room, existing.record, 'session-claimed', { session: agent?.session })
            continue
          }
          if (drainEntry.state === 'session-won' && signal?.aborted === true && drainEntry.sessionAborted !== true && agent?.status === 'running') {
            // Round aborted while DSH is still running its claimed turn: do NOT flip ownership
            // back to ledger-won. Keep provisional suppression active so `session/event` persists
            // `supersede` when DSH's `user/message` lands (or unhides if the turn ends empty).
            if (Number.isInteger(drainEntry.seq)) {
              deps.trackPendingSessionHandover(room.id, {
                seq: drainEntry.seq,
                inboxId,
                rpcId,
                claimedTurn: drainEntry.claimedTurn,
                record: record ?? existing.record,
              })
            }
            break
          }
          if (drainEntry.state === 'session-won' && Number.isInteger(drainEntry.seq)) {
            // DSH definitively ended/rejected its turn without appending `user/message`: unhide our persisted row.
            deps.clearSessionClaimedSeq(room.id, drainEntry.seq)
          }
          drainEntry.state = 'ledger-won'

          // The ledger now durably owns this message AND its `dispatch: 'pending'` responsibility
          // on disk; dequeue from DSH inbox before drawing and dispatching to target members.
          const activeRecord = record ?? existing.record
          const removed = agent.inbox.remove(line.id)
          if (removed && agent.session !== undefined && typeof ctx.sessions?.flush === 'function') {
            void ctx.sessions.flush(agent.session).catch(() => {})
          }
          if (!removed && record === undefined) continue
          if (record !== undefined) deps.drawLine(room, record)
          if (rpcId !== undefined) rt.noteRoomLedgerRpcDurable?.(room.id, roomSid, rpcId)
          if (signal?.aborted) break
          drainedAny = true
          round.userMessage = true
          round.userIdentities ??= new Set()
          for (const key of deps.roomIdentityKeysOf({ inboxId, rpcId })) round.userIdentities.add(key)
          rt.goalUserMessage?.(room.id)
          const classified = rt.classifyRoomUserSource?.(roomSid, line.source)
          if (classified?.ignored !== true) {
            const origin = classified !== undefined ? classified.origin : (viaIsIm(line.via) ? rt.captureImOrigin?.(roomSid) : undefined)
            noteRoomUserOrigin(room, origin)
          }
          const mentions = mentionsIn(line.text, members)
          const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
          const speakers = addressedMembers(invite, members)
          const note = mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user'
          callIn(round, speakers, note, undefined, {
            ordered: invite.ordered === true,
            inviteText: line.text ?? '',
            userOriginated: true,
            ...(Number.isInteger(activeRecord?.seq) ? { ledgerDispatchSeq: activeRecord.seq } : {}),
          })
        } finally {
          deps.untrackInFlightRoomDrain(room.id, drainEntry)
          if (
            !gs.disposed
            && !rt.deletingRooms?.has(room.id)
            && rt.readOnly?.() === undefined
            && agent?.status !== 'running'
          ) {
            if (drainEntry.writeFailed === true) {
              // Back off before reconstructing after a disk write error so we never hammer
              // a failing ledger on the same tick and callers observe the rollback cleanly.
              deps.schedulePendingRoomLedgerRetry(room.id)
            } else {
              deps.handoffOrphanedRoomInboxLedgerPosts(room, { ownerSessionId: agent?.id, agent })
              if (drainEntry.state === 'session-won' && deps.pendingRoomLedgerDispatches(room).length > 0) {
                deps.schedulePendingRoomLedgerRetry(room.id)
              }
            }
          }
        }
      }
    })
    if (!drainedAny) return
    resumePausedRoomWorks(room, round, { reason: 'user_message' })
    saveSoon()
  }

  async function runRound(room, round, signal, agent) {
    const turns = new Set()
    let due = true
    let wake = () => {}
    round.nudge = () => { due = true; wake() }
    const onAbort = () => round.nudge?.()
    signal.addEventListener('abort', onAbort, { once: true })
    const hasDrainableInbox = () => canRoundAdmitNewUserLine(round) && !hasBlockingPendingLedgerHead(room) && waitingLines(agent).some(line => !round.unwritableInboxIds?.has(line.id))
    try {
      while (!signal.aborted) {
        if (!due) await new Promise((resolve) => { wake = resolve })
        due = false
        if (signal.aborted) break
        if (hasDrainableInbox()) {
          await drainRoomInbox(room, round, agent, signal)
          if (signal.aborted) break
        }
        for (const slot of round.slots) {
          if (!startable(round, slot)) continue
          const turn = memberTurn(room, round, slot, signal)
            .catch(error => rt.warn('ds-bot: group turn of %s in %s failed: %s', slot.name, room.name, error))
            .finally(() => { turns.delete(turn); round.nudge() })
          turns.add(turn)
        }
        if (turns.size === 0 && !round.slots.some(slot => slot.status === 'waiting') && !hasDrainableInbox()) break
      }
    } finally {
      // The loop is the only thing that can start a turn: a round that leaves it, by break or
      // by throwing, can never wake anyone again and must read as closed (#3778).
      round.closed = true
      // Turns this round armed may still be running, so every way out waits for them. An error
      // mid-round used to skip this wait and retire the round under turns that were still
      // speaking: their invites, lines and deliveries settled against a round already gone,
      // and a new round could open beside them. `nudge` and the abort listener stay until the
      // turns are done, because a finishing turn still calls `nudge`.
      await Promise.allSettled([...turns])
      signal.removeEventListener('abort', onAbort)
      delete round.nudge
    }
    const alone = round.soleAdmin !== undefined && round.slots.find(slot => slot.id === round.soleAdmin.id)?.status === 'passed'
    const answered = round.slots.some(slot => slot.waitingSecret || ['posted', 'working', 'waiting-approval', 'waiting-answer'].includes(slot.status))
    if (alone && !answered) {
      deps.say(room, { who: 'DS Bot', kind: 'notice', reason: 'admin-passed', names: [round.soleAdmin.name], about: round.soleAdmin.id })
      await rt.save()
    }
  }

  async function memberTurn(room, round, slot, signal) {
    const member = rt.botOf(slot.id)
    if (member === undefined || !room.members.includes(slot.id)) {
      slot.status = 'left'
      deps.finishExternalInvites(room.id, slot, 'stopped')
      deps.markSlotLedgerDispatched(room, slot, { skipped: 'left' })
      await deps.exitMemberRoomCalls(room, slot.id, { round, signal })
      return
    }
    const releaseActiveMember = deps.enterActiveGroupMember(room.id, member.id)
    try {
      slot.status = 'speaking'
      let session
      try {
        session = await deps.groupSessionFor(room, member)
      } catch (error) {
        rt.warn('ds-bot: group Session for %s in %s failed: %s', member.name, room.name, error)
        slot.status = 'failed'
        if (slot.workId !== undefined) {
          await deps.settleRoomCallWork(room, slot.workId, 'failed', { round, signal, member, error: { code: 'SESSION', message: String(error?.message ?? error).slice(0, 300) } })
        }
        round.failed.push(member.name)
        deps.noteFailure(room, member, { code: 'SESSION', message: String(error?.message ?? error).slice(0, 300) })
        return
      }
      if (session === undefined) {
        slot.status = 'left'
        deps.markSlotLedgerDispatched(room, slot, { skipped: 'left' })
        await deps.exitMemberRoomCalls(room, member.id, { round, signal })
        return
      }
      if (slot.resultOnly) slot.resultRef = `G${slot.finished?.results?.at(-1)?.seq ?? room.seq}`
      // Bind consumption strictly to the generation presented in `slot.finished` (`slot.throughSeq`)
      // so newer child results arriving after this slot started `speaking` are NEVER prematurely acked.
      const isSynthesisSlot = slot.workId !== undefined && (slot.resumedUpstream === true || slot.finished !== undefined)
      let consumedResultSeq = 0
      if (isSynthesisSlot) {
        if (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) {
          consumedResultSeq = slot.throughSeq
        } else {
          const liveWake = deps.wakeSnapshotOfParent(slot.workId)
          if (liveWake !== undefined) deps.mergeWakeIntoSlot(slot, liveWake)
          consumedResultSeq = deps.maxUnreadResultSeq(slot.workId)
        }
      }
      const consumedFinished = slot.finished
        ? { names: [...(slot.finished.names ?? [])], results: [...(slot.finished.results ?? [])] }
        : undefined
      const prompt = await roomPrompt(room, member, round, slot, await finishedLines(room, slot), session.id)
      round.shown?.push(member.id)
      const text = session.brief === undefined ? prompt.text : `${session.brief}\n\n${prompt.text}`
      const said = []
      const posted = []
      let externalResultSeq
      const startedAt = Date.now()
      const priorSecretRequests = new Set((rt.state.secretRequests?.[member.id] ?? []).map(request => request.id))
      let worked = false
      const onWork = () => {
        worked = true
        slot.worked = true
      }
      let finishedTurn
      // Strictly zero-echo publishing: a Bot's speech body NEVER spawns new `call` edges
      // from `@Name` text. Delegations only enter via explicit `delegate_work` / `post_to_group`.
      const publish = (body, completedSession, changes, { interim = false, presented = [] } = {}) => {
        const holdsResult = interim || deps.hasPendingChildWork(slot.workId) || deps.unreadChildResultsOf(slot.workId).length > 0
        const route = holdsResult
          ? roomVisible()
          : classifyBotGroupSpeech({ resultRef: slot.resultRef, activeCallId: slot.workId, askedBy: slot.by })
        const claims = body !== '' && completedSession ? claimsOf(completedSession, body, worked, (slot.explicitCalls?.size ?? 0) > 0) : undefined
        const seq = postInRound(room, member, body, Date.now() - startedAt, claims, changes, route, presented, slot.explicitCalls)
        posted.push(seq)
        if (!interim) externalResultSeq = seq
      }
      // Snapshot the invites THIS turn is taking up before it starts: exactly these entries
      // retire when the turn ends. Invites posted during the turn arm the next turn, which
      // has not consumed them yet, so they must keep their visibility until then.
      const turnInvites = deps.inviteSnapshot(room.id, member.id)
      let durableDeliveryFinalized = false
      const finalizeDurableDelivery = () => {
        if (durableDeliveryFinalized) return
        if (gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room || rt.readOnly?.() !== undefined) return
        durableDeliveryFinalized = true
        pendingLateTurnDeliveries.delete(slot.exchangeId)
        slot.deliveredResultWake = true
        const handle = existingDb()
        const dbOpen = handle && !handle.isClosed?.()
        if (slot.workId === undefined || !dbOpen || !TERMINAL_STATUSES.has(handle.getWork(slot.workId)?.status)) {
          deps.consumeParentResults(slot.workId, consumedResultSeq, consumedFinished)
          if (slot.workId !== undefined && consumedResultSeq > 0) {
            rt.markWorkDeliveredPairs?.(slot.workId, consumedResultSeq, session.id)
          }
        }
        if (slot.resultWorkIds !== undefined) {
          for (const rwId of slot.resultWorkIds) {
            const rwStatus = dbOpen ? handle.getWork(rwId)?.status : undefined
            if (rwStatus === 'stopped' || rwStatus === 'failed') continue
            deps.markResultWakeDelivered(rwId)
            const maxSeq = dbOpen
              ? (handle.listInbox(rwId, { unreadOnly: false, includeNotes: false, limit: 500 }).at(-1)?.seq ?? 0)
              : 0
            if (maxSeq > 0) rt.markWorkDeliveredPairs?.(rwId, maxSeq, session.id)
          }
        }
      }
      const reply = await roomTurn(
        room, member, session.id, { text, images: prompt.images, files: prompt.files, meta: prompt.meta }, slot.note ?? 'your turn', signal, round, slot, said,
        line => publish(line, undefined, undefined, { interim: true }),
        onWork,
        (turnNumber) => { finishedTurn = turnNumber },
        ({ persisted = true } = {}) => {
          slot.deliveredResultWake = true
          const hadLedgerSeqs = slot.ledgerDispatchSeqs !== undefined && slot.ledgerDispatchSeqs.size > 0
          deps.markSlotLedgerDispatched(room, slot)
          if (hadLedgerSeqs) round.nudge?.()
          if (slot.pendingResultPosts !== undefined) slot.pendingResultPosts = []
          if (persisted) deps.finalizeLateTurnDelivery(slot.exchangeId)
        },
        (exchangeId) => {
          deps.deferDeliveryFinalizationForLateTurn(
            exchangeId,
            finalizeDurableDelivery,
            () => {
              const wakeSeq = (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) ? slot.throughSeq : consumedResultSeq
              if (slot.resumedUpstream === true && slot.workId !== undefined && Number.isInteger(wakeSeq) && wakeSeq > 0) {
                deps.releaseSynthesisWake(slot.workId, wakeSeq)
              }
            },
          )
        },
      )
      if (!durableDeliveryFinalized) {
        if (typeof reply === 'string' || (reply?.answer === true && finishedTurn !== undefined)) {
          deps.finalizeLateTurnDelivery(slot.exchangeId)
        } else if (reply?.working !== true && reply?.answer !== true && reply?.approval !== true) {
          deps.dropLateTurnDelivery(slot.exchangeId)
        }
      }
    // The turn took up every input queued for it: the invites it consumed no longer count
    // as pending executions — BUT only once the turn actually finished. When the reply is
    // `{ working: true }` (the 15s work grace expired, the turn was steered onto a busy
    // member, or the relay yielded early) the member's turn is still executing the invited
    // input: consuming the entries here would reopen the duplicate window for the whole
    // rest of the turn, so they defer to the true turn end (`lateRoomReply` /
    // `lateRoomFailure`, keyed by this exchange) instead.
    if (reply?.working === true) {
      deps.deferInvitesForLateTurn(slot.exchangeId, turnInvites)
    } else {
      deps.consumeInvites(turnInvites)
    }
    if (reply?.left === true) {
      deps.markSlotLedgerDispatched(room, slot, { skipped: 'left' })
      clearPresented(room.id, member.id)
      if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
      slot.status = 'left'
      await deps.exitMemberRoomCalls(room, member.id, { round, signal })
      return
    }
    const activeSid = room.sessions?.[member.id] ?? session.id
    slot.waitingSecret = typeof reply === 'string' && (rt.state.secretRequests?.[member.id] ?? []).some(request =>
      request.roomId === room.id && request.sessionId === activeSid && request.status === 'pending' && !priorSecretRequests.has(request.id))
    const liveSession = ctx.get?.('agents')?.get(activeSid)?.session ?? { id: activeSid }
    const final = typeof reply === 'string' && !isPass(reply) ? reply : undefined
    const changes = await rt.turnChanges?.(activeSid, finishedTurn)
    const files = typeof reply === 'string' || reply?.answer === true ? await takePresented(room.id, member.id) : []
    const bgRunning = rt.hasSubagents?.(activeSid) === true || rt.hasRoomTasks?.(room.id, member.id) === true
    if (reply?.failure !== undefined) {
      clearPresented(room.id, member.id)
      // Not a pass: the user sees why the member is silent, and the round goes on.
      slot.status = 'failed'
      round.failed.push(member.name)
      deps.noteFailure(room, member, reply.failure)
    } else if (reply?.answer) {
      const answerText = typeof reply.text === 'string' && !isPass(reply.text) ? reply.text : ''
      if (answerText !== '' || files.length > 0) {
        posted.push(postInRound(room, member, answerText, Date.now() - startedAt, undefined, changes, roomVisible(), files, slot.explicitCalls))
      }
      slot.status = 'waiting-answer'
    } else if (reply?.approval) {
      slot.status = 'waiting-approval'
      deps.say(room, { who: member.name, botId: member.id, kind: 'approval' })
    } else if (reply?.working) {
      slot.status = 'working'
      deps.say(room, { who: member.name, botId: member.id, kind: 'working' })
    } else if (bgRunning) {
      worked = true
      slot.worked = true
      if (final !== undefined || files.length > 0) {
        publish(final ?? '', liveSession, changes, { interim: true, presented: files })
      }
      slot.status = 'working'
      deps.say(room, { who: member.name, botId: member.id, kind: 'working' })
    } else if (changes !== undefined && final === undefined && files.length === 0 && typeof reply === 'string') {
      slot.status = 'posted'
      if (slot.externalInvites?.size && slot.workId === undefined) publish('', liveSession, changes)
      else {
        deps.say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
        posted.push(room.seq)
      }
    } else if (final !== undefined || (typeof reply === 'string' && (said.length > 0 || files.length > 0))) {
      slot.status = 'posted'
      if ((final !== undefined && final.trim() !== '') || files.length > 0) {
        publish(final !== undefined && final.trim() !== '' ? final : '', liveSession, changes, { presented: files })
      } else if (changes !== undefined) {
        deps.say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
      }
    } else {
      if (reply === null) clearPresented(room.id, member.id)
      slot.status = reply === null ? 'cancelled' : typeof reply === 'string' ? 'passed' : 'missed'
      round.passed.push(member.name)
      if (changes !== undefined) deps.say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
      if (reply?.missed) {
        deps.say(room, { who: 'DS Bot', kind: 'notice', reason: 'missed', names: [member.name], about: member.id, minutes: Math.round(ROOM_REPLY_TIMEOUT_MS / 60000) })
      }
    }
    // A result the admin asked for reports its goal task; a failed model call puts it back.
    if (slot.status === 'posted' && slot.by === room.admin && (final !== undefined || files.length > 0)) rt.goalTaskReported?.(room.id, member.id)
    if (reply?.failure !== undefined) rt.goalTaskReset?.(room.id, member.id, 'Could not finish: its model call failed')
    if (slot.externalInvites?.size && slot.status === 'posted') {
      const write = externalResultSeq === undefined ? undefined : lineWrites.get(deps.lineWriteKey(room, externalResultSeq))
      if (write !== undefined) await write.catch(() => { externalResultSeq = undefined })
      deps.finishExternalInvites(room.id, slot, 'done', externalResultSeq)
    }

    // Hard-signal progress check on Bot-to-Bot calls (no round caps, no text heuristics).
    if (slot.workId !== undefined && slot.status === 'posted' && !deps.hasPendingChildWork(slot.workId) && deps.unreadChildResultsOf(slot.workId).length === 0) {
      const prog = deps.checkProgressStagnation(room, slot.workId, {
        callerId: slot.by,
        calleeId: member.id,
        worked,
        text: final ?? '',
        changes,
      })
      if (prog.paused) {
        if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
        return
      }
    }

    if (['posted', 'passed', 'failed', 'left', 'cancelled'].includes(slot.status)) {
      if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
      if (slot.status === 'left') {
        await deps.exitMemberRoomCalls(room, member.id, { round, signal })
      } else if (slot.workId !== undefined) {
        const handle = writableDb()
        const persisted = handle?.getWork(slot.workId)
        if (persisted && !deps.isHeldRoomStatus(persisted.status) && !TERMINAL_STATUSES.has(persisted.status)) {
          const pendingChildren = deps.hasPendingChildWork(slot.workId) || handle.listWaits({ workId: slot.workId, status: 'open' }).length > 0
          const failedTurn = slot.status === 'failed'
          const cancelledTurn = slot.status === 'cancelled'
          const answer = (pendingChildren || failedTurn || cancelledTurn) ? undefined : deps.resumeRoomClarificationAnswer(slot.workId)
          const alreadyQueuedResume = round.slots.some(s => s !== slot && s.id === member.id && s.status === 'waiting' && s.workId === slot.workId && s.resumedUpstream === true)
          const unreadResults = (pendingChildren || alreadyQueuedResume) ? [] : deps.unreadChildResultsOf(slot.workId)
          if (answer !== undefined) {
            await answer
          } else if (pendingChildren || alreadyQueuedResume) {
            // The delegating turn has ENDED and the work is parked on its pending
            // obligations: only now may a relay that resolves to nothing release it —
            // see `releaseOrphanedCallerWork`.
            deps.noteTurnEndParked(slot.workId, {
              outcome: slot.status === 'posted' ? 'done' : slot.status === 'failed' ? 'failed' : 'stopped',
              text: final ?? '',
              seq: posted.at(-1),
              worked,
              ...(reply?.failure ? { error: reply.failure } : {}),
            })
            handle.parkWaiting?.(slot.workId)
          } else if (unreadResults.length > 0 && !failedTurn && !cancelledTurn) {
            await deps.resumeParentWithUnreadResults(room, member, persisted, { round, signal, unreadResults })
          } else if (!(cancelledTurn && unreadResults.length > 0 && slot.deliveredResultWake !== true)) {
            const outcome = slot.status === 'posted' ? 'done' : slot.status === 'failed' ? 'failed' : 'stopped'
            await deps.settleRoomCallWork(room, slot.workId, outcome, {
              round,
              signal,
              member,
              text: final ?? '',
              seq: posted.at(-1),
              worked,
              ...(reply?.failure ? { error: reply.failure } : {}),
            })
          }
        }
      }
    } else if (slot.status === 'missed' && (!room.members.includes(member.id) || !deps.activeInRoom(room, member.id))) {
      if (slot.exchangeId !== undefined) explicitCallsByExchange.delete(slot.exchangeId)
      if (slot.workId !== undefined) await deps.settleRoomCallWork(room, slot.workId, 'stopped', { round, signal, member })
    }
    } finally {
      if (!inviteAwaitsTurn(slot)) {
        const status = slot.status === 'failed' ? 'failed' : ['posted', 'passed'].includes(slot.status) ? 'done' : 'stopped'
        deps.finishExternalInvites(room.id, slot, status)
      }
      releaseActiveMember()
    }
  }

  const rt_roomActive = roomId => runningRound(roomId) !== undefined || finalizing.has(roomId)

  const rt_roomRounds = roomId => [...(roundRuns.get(roomId) ?? [])]

  const runningRound = roomId => [...rt.roomProgress.values()].find(round => round.roomId === roomId)

  const hasBlockingPendingLedgerHead = (room, incomingPosts = []) => {
    if (room === undefined || gs.disposed || rt.deletingRooms?.has(room.id) || rt.readOnly?.() !== undefined) return false
    const incomingSeqs = new Set()
    const incomingKeys = new Set()
    for (const post of incomingPosts) {
      if (Number.isInteger(post?.ledgerDispatchSeq)) incomingSeqs.add(post.ledgerDispatchSeq)
      if (Number.isInteger(post?.logged)) incomingSeqs.add(post.logged)
      if (post?.botId === undefined && post?.kickoff !== true) {
        for (const k of deps.roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId })) incomingKeys.add(k)
      }
    }
    const pending = deps.pendingRoomLedgerDispatches(room, { includeInFlight: true, includeActiveSlots: true })
    if (pending.some((item) => {
      const rec = item.record
      if (incomingSeqs.has(rec.seq)) return false
      const recKeys = deps.roomIdentityKeysOf({ inboxId: rec.messageId, rpcId: rec.rpcId })
      if (recKeys.some(k => incomingKeys.has(k))) return false
      return true
    })) return true
    const book = bookOf(room.id)
    const reconstructing = reconstructingRoomLedger.get(room.id)
    if (reconstructing !== undefined && reconstructing.size > 0) {
      for (const key of reconstructing) {
        if (!incomingKeys.has(key)) return true
      }
    }
    const liveSession = deps.liveSessionOf(rt.sessionOfRoom(room))
    const events = typeof liveSession?.snapshotEvents === 'function' ? liveSession.snapshotEvents() : undefined
    if (pendingColdRoomReconstructions.has(room.id) && !Array.isArray(events)) return true
    if (Array.isArray(events) && events.length > 0) {
      const ledgerSig = deps.roomLedgerScanSignature(room.id)
      if (deps.matchesCleanLiveRoomScan(room.id, liveSession, events, ledgerSig)) {
        return false
      }
      const unhandled = deps.collectUnhandledNativeRoomTurns(events, {
        includeOpenTurn: false,
        includeAsyncRelayed: true,
        session: liveSession,
      })
      if (unhandled.length === 0) return false
      const records = ledgerSig.ledgerRef ?? []
      const persisted = records.length > 0 ? persistedCheck(book) : null
      const running = runningRound(room.id)
      const roomSid = rt.sessionOfRoom(room)
      const historySummary = deps.summarizeRoomLedgerHistory(room, records)
      const legacyUserEvents = deps.collectLegacyUserEventSeqs(book, records)
      let ledgerIndex
      const cachedLegacy = legacyLedgerIndexCache.get(records)
      if (
        cachedLegacy !== undefined
        && cachedLegacy.recordsLen === records.length
        && (records.length === 0 || (records[0] === cachedLegacy.first && records[records.length - 1] === cachedLegacy.last))
      ) {
        ledgerIndex = cachedLegacy.index
      } else {
        ledgerIndex = deps.indexRoomLedgerForLegacy(records)
        if (Array.isArray(records) && records.length > 0) {
          legacyLedgerIndexCache.set(records, {
            recordsLen: records.length,
            first: records[0],
            last: records[records.length - 1],
            index: ledgerIndex,
          })
        }
      }
      const cancelledIndex = records.length > 0
        ? deps.getPendingLedgerState(records).cancelledIndex
        : deps.cancelledIdentitiesOf(records, { book })
      const legacyFloor = deps.computeLegacySettledEventFloor(unhandled, room, records, historySummary, roomSid, legacyUserEvents, ledgerIndex)
      let persistedDispatchIndex
      const hasPersistedLedgerDispatch = (rpcId, inboxId) => {
        if (persistedDispatchIndex === undefined) {
          const rpcIds = new Set()
          const inboxIds = new Set()
          for (const rec of records) {
            if (rec === null || typeof rec !== 'object' || rec.event !== undefined || rec.session === true) continue
            const rpc = typeof rec.rpcId === 'string' ? rec.rpcId.trim() : ''
            const inbox = typeof rec.messageId === 'string' ? rec.messageId.trim() : ''
            if (rpc === '' && inbox === '') continue
            if (persisted !== null && !persisted(rec)) continue
            if (rpc !== '') rpcIds.add(rpc)
            if (inbox !== '') inboxIds.add(inbox)
          }
          persistedDispatchIndex = { rpcIds, inboxIds }
        }
        return (rpcId !== '' && persistedDispatchIndex.rpcIds.has(rpcId))
          || (inboxId !== '' && persistedDispatchIndex.inboxIds.has(inboxId))
      }
      for (let idx = 0; idx < unhandled.length; idx += 1) {
        const turn = unhandled[idx]
        const keys = deps.roomIdentityKeysOf({ inboxId: turn.inboxId, rpcId: turn.rpcId })
        if (keys.length === 0) continue
        if (keys.some(k => incomingKeys.has(k))) continue
        if (deps.isRoomIdentityCancelled(room, { inboxId: turn.inboxId, rpcId: turn.rpcId, cancelledIndex })) continue
        if (deps.hasLegacyUserEvent(legacyUserEvents, roomSid, turn.ev?.seq)) continue
        if (deps.isTurnSettledBeforeLegacyFloor(turn, idx, legacyFloor, historySummary)) continue
        if (turn.asyncRelay === true) {
          const query = { rpcId: turn.rpcId, inboxId: turn.inboxId, relayAnchor: turn.relayAnchor, relayFrom: turn.relayFrom, eventSeq: turn.ev?.seq, eventSession: roomSid, ledgerIndex }
          if (deps.isAsyncRelayCoveredByCompletedRound(records, query) || deps.isHistoricalAsyncRelaySettledInTruncatedLedger(room, records, historySummary, query)) continue
          const ownedByRunning = running !== undefined && (
            running.userIdentities instanceof Set
              ? keys.some(key => running.userIdentities.has(key))
              : (typeof turn.relayAnchor === 'string' && turn.relayAnchor !== '' && running.anchor === turn.relayAnchor)
          )
          if (ownedByRunning) continue
        }
        if (hasPersistedLedgerDispatch(turn.rpcId, turn.inboxId)) continue
        return true
      }
    }
    return false
  }

  const holdForNextRound = async (room, posts) => {
    const gen = roomStopGen.get(room.id) ?? 0
    const stamped = posts.map(post => (post && typeof post === 'object' && !Number.isInteger(post.stopGen) ? { ...post, stopGen: gen } : post))
    laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...stamped])
    // Wait for any round still in `roomProgress` (including a closed/aborted round draining
    // its in-flight turns) or currently finalizing; its `runRoundFrom` finally block will
    // drain `laterPosts` once it fully retires.
    if (runningRound(room.id) !== undefined || finalizing.has(room.id) || typeof rt.resolveAgent !== 'function') return
    // Resolve the agent before taking the queue: a post that lands while the lookup runs
    // would otherwise see an empty queue and open a second round of its own.
    const resolved = await rt.resolveAgent(rt.sessionOfRoom(room)).catch(() => undefined)
    if (resolved === undefined) return
    const later = laterPosts.get(room.id) ?? []
    if (later.length === 0 || finalizing.has(room.id) || runningRound(room.id) !== undefined) return
    if (hasBlockingPendingLedgerHead(room, posts)) {
      deps.schedulePendingRoomLedgerRetry(room.id)
      return
    }
    laterPosts.delete(room.id)
    startRound(room, later, resolved)
  }

  const rt_stopRoomRound = (roomId, targetRound, { hasTargetRound = false, stopFinalizing = true } = {}) => {
    const round = hasTargetRound ? targetRound : runningRound(roomId)
    round?.abort.abort()
    const markFinalizing = stopFinalizing && finalizing.has(roomId)
    if (markFinalizing) stoppedFinishing.add(roomId)
    return round !== undefined || markFinalizing
  }

  function openingCall(room, opener) {
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const members = everyone.filter(bot => bot.id !== opener.botId)
    const admin = members.find(bot => rt.isAdminOf(room, bot.id))
    const at = (speakers, kind = 'invite', ordered = false) => ({ speakers, kind, ordered })
    if (opener.kickoff) return at(admin ? [admin] : [], 'invite')
    if (opener.quiet) return at([], 'visible')
    if (opener.route) {
      if (isVisibleRoute(opener.route)) return at([], 'visible')
      if (isResultRoute(opener.route)) return at(addressedMembers(opener.route, everyone, opener.botId), 'result')
      if (isCallRoute(opener.route)) return at(explicitCallees(opener.route, everyone, opener.botId), opener.externalPost ? 'invite' : 'call', opener.route.ordered === true)
      if (isInviteRoute(opener.route)) return at(addressedMembers(opener.route, everyone, opener.botId), 'invite', opener.route.ordered === true)
    }
    if (opener.done || opener.stopped || opener.failed) {
      return at(members.filter(bot => bot.id === opener.askedBy), 'result')
    }
    if (opener.goal !== undefined) return at(admin ? [admin] : [], 'invite')

    // Bot-authored post without an explicit `call` or `result` envelope:
    // Only `post_to_group` carrying explicit `mentions` (non-notice request) can open work;
    // ordinary Bot replies / progress / late posts never parse body `@Name` into new wakes.
    if (opener.botId !== undefined) {
      if (opener.late || opener.progress) {
        return at(opener.askedBy ? members.filter(bot => bot.id === opener.askedBy) : [], opener.askedBy ? 'result' : 'visible')
      }
      const saved = mentionsOf(opener, everyone)
      if (saved !== undefined) {
        const postKind = opener.externalPost ? 'invite' : 'call'
        const found = saved.found.filter(bot => bot.id !== opener.botId)
        if (found.length > 0 && !saved.all) return at(found, postKind)
        if (saved.all && !opener.member) return at(members, postKind)
        if (opener.member) return at(found, postKind)
        if (room.mode === 'admin' && admin) return at([admin], postKind)
        const ordered = admin ? [admin, ...members.filter(bot => bot !== admin)] : members
        return at(ordered, postKind, ordered.length > 1)
      }
      return at([], 'visible')
    }

    // User message -> `invite`.
    const mentions = mentionsIn(opener.text ?? '', everyone, opener.references)
    const invite = resolveUserInvite({ members: everyone, adminId: room.admin, mode: room.mode, mentions })
    return at(addressedMembers(invite, everyone), 'invite', invite.ordered === true)
  }

  const openingSpeakers = (room, opener) => openingCall(room, opener).speakers

  function callPost(room, round, sender, text, extra) {
    if (round === undefined || round.closed || round.abort?.signal.aborted) {
      rt.warn?.('ds-bot: group %s callPost skipped for closed/aborted round (kind=%s)', room?.id, extra?.route?.kind ?? 'none')
      return 'closed'
    }
    if (isVisibleRoute(extra.route) && extra.route !== undefined) return false
    if (extra.failed !== undefined && !extra.askedBy) return false
    if (extra.resumed || (extra.stopped && !extra.askedBy)) return false
    const post = { ...extra, botId: sender.id, name: sender.name, text }
    const opened = openingCall(room, post)
    const { kind, ordered } = opened
    // A post deduped at admission carries its final speaker outcome: its deduped members
    // are never woken, even if the post queued into a running round, and nothing scans or
    // merges a second time.
    const admissionDuplicateIds = post.dedupAdmitted === true ? new Set((post.dedupDuplicateIds ?? []).filter(Boolean)) : undefined
    const speakers = admissionDuplicateIds === undefined
      ? opened.speakers
      : opened.speakers.filter(peer => !admissionDuplicateIds.has(peer.id))
    if (speakers.length === 0) {
      // Even with zero surviving speakers the relay resolved — clear its marker so a parent
      // parked on it re-evaluates instead of stranding (every target deduplicated: no child
      // work, no wait, no result will ever come from this relay).
      if (kind === 'call') deps.clearPendingChildRelay(extra.parentWorkId ?? extra.parentBatchKey, extra.exchangeId)
      return admissionDuplicateIds !== undefined && admissionDuplicateIds.size > 0 ? 'duplicate' : false
    }
    if (kind === 'result') {
      const resultWorkId = extra.parentWorkId ?? extra.batch ?? extra.route?.callId ?? extra.route?.batch
      const resultWork = resultWorkId ? db()?.getWork(resultWorkId) : undefined
      const isNested = extra.resumeWorkId !== undefined || deps.isCallWork(resultWork)
      if (!isNested && resultWorkId !== undefined && deps.hasDeliveredResultWake(resultWorkId)) {
        return false
      }
      const resumeWorkId = extra.resumeWorkId ?? (isNested ? resultWorkId : undefined)
      const resumeBy = extra.resumeBy ?? (isNested ? resultWork?.meta?.callerBotId : undefined)
      const wake = extra.wakeSnapshot ?? deps.wakeSnapshotOfParent(resultWorkId)
      const note = wake ? finishedNote(wake.names) : (extra.done ? `${sender.name} finished the work you asked for` : undefined)
      let scheduled = false
      for (const peer of speakers) {
        callIn(round, [peer], note, undefined, resumeWorkId !== undefined
          ? { ordered, resumeWorkId, resumeBy, activitySeq: extra.logged }
          : { ordered, resultOnly: true, activitySeq: extra.logged })
        if (wake !== undefined) giveResults(round, peer.id, wake, resumeWorkId, extra.throughSeq)
        if (attachResultWake(round, peer.id, {
          resultWorkId: !isNested ? resultWorkId : undefined,
          workId: resumeWorkId,
          pendingPost: {
            ...post,
            askedBy: peer.id,
            route: roomResult(peer.id, resultWorkId),
            ...(typeof extra.logged === 'number' ? { logged: extra.logged } : {}),
          },
        })) {
          scheduled = true
        }
      }
      if (!scheduled || round.closed || round.abort?.signal.aborted) {
        rt.warn?.('ds-bot: group %s result wake for %s was not scheduled on an open round', room?.id, resultWorkId ?? 'unknown')
        return 'closed'
      }
      expandScopedReports(room.id, sender.id, speakers)
      return true
    }
    if (kind === 'call') {
      const result = callIn(round, speakers, `${sender.name} delegated a task to you`, sender.id, {
        ordered,
        parentWorkId: extra.parentWorkId ?? extra.parentBatchKey,
        callerExchangeId: extra.callerExchangeId,
        follows: extra.route?.follows,
        returnAddress: extra.returnAddress,
        goalText: text,
        activitySeq: extra.logged,
        dedupExcludeExchangeId: extra.exchangeId,
      })
      // The relay resolved — after `callIn`'s transaction committed any real children, so
      // the orphan re-check can never beat child creation. Idempotent with the cold path.
      deps.clearPendingChildRelay(extra.parentWorkId ?? extra.parentBatchKey, extra.exchangeId)
      if (result.cycle) return 'cycle'
      if (result.duplicate === true) return 'duplicate'
      // Only actually-admitted peers get report tracking, goal accounting and scoped-report
      // expansion: a duplicate peer already has its execution elsewhere and counts in neither.
      const duplicateIds = new Set((result.duplicates ?? []).map(item => item.peer?.id).filter(Boolean))
      const admittedSpeakers = duplicateIds.size === 0 ? speakers : speakers.filter(peer => !duplicateIds.has(peer.id))
      expandScopedReports(room.id, sender.id, admittedSpeakers)
      if (rt.isAdminOf(room, sender.id)) for (const peer of admittedSpeakers) rt.goalTaskWorking?.(room.id, peer.id)
      if (extra.reportBack) trackScopedReport(room, sender, extra, admittedSpeakers.map(peer => peer.id))
      return true
    }
    // `invite`: a Bot-authored post that names members still asks for their work, so the
    // same-task admission dedup applies before anyone is woken (#2551: a private delegation
    // plus a group `@Bot` repeat started the same Bot twice). A member already executing
    // this exact task is not woken; its input merged into that single execution inside
    // `dedupeInviteSpeakers`. Duplicates count in neither goal accounting nor scoped-report
    // expansion, exactly as on the `call` path. A post deduped at admission reuses that
    // single outcome instead of scanning and merging again.
    const deduped = admissionDuplicateIds !== undefined
      ? { speakers, duplicates: [] }
      : deps.dedupeInviteSpeakers(room, sender.id, speakers, text, { excludeExchangeId: extra.exchangeId, fullText: extra.fullText, files: extra.files })
    const admittedSpeakers = deduped.speakers
    if (admittedSpeakers.length === 0) {
      return deduped.duplicates.length > 0 ? 'duplicate' : true
    }
    // `by` is undefined for an invite even though a Bot posted it: no `openRoomCall` work
    // opens, so the invite registers its input for reverse-direction dedup instead — with
    // the poster's identity, so a private Bot's invite matches only for the poster.
    callIn(round, admittedSpeakers, `${sender.name} invited you to reply`, undefined, { ordered, inviteText: extra.fullText ?? text, invitePosterId: sender.id, activitySeq: extra.logged, externalInvite: deps.namedExternalPost(extra) })
    if (rt.isAdminOf(room, sender.id)) for (const peer of admittedSpeakers) rt.goalTaskWorking?.(room.id, peer.id)
    expandScopedReports(room.id, sender.id, admittedSpeakers)
    if (extra.reportBack) trackScopedReport(room, sender, extra, admittedSpeakers.map(peer => peer.id))
    return deduped.duplicates.length > 0 ? { ok: true, duplicates: deduped.duplicates } : true
  }

  async function joinRound(room, running, posts, agent) {
    const filterJoinPosts = list => list.filter(post => !deps.isPostStoppedByRoomGen(room, post))
    posts = filterJoinPosts(posts)
    if (posts.length === 0) return
    // The posts left every scanned queue the moment `group_relay` dequeued them, but the
    // round that decides them admits nothing durable before this function returns: they are
    // visible to admission dedup under the owner key of the round lane the whole way —
    // noted BEFORE the `await` below, so even the wait for a still-starting round (and the
    // save inside this function) never opens a visibility gap.
    deps.noteDequeuedPosts(running, room.id, posts)
    let round
    try {
      round = running.starting ? await running.ready : running
      posts = filterJoinPosts(posts)
      if (posts.length === 0) {
        deps.sweepDequeuedPosts(running)
        return
      }
      if (round === undefined) {
        const current = runningRound(room.id)
        if (current !== undefined) {
          // Hand the lane to the round the recursion re-notes it under: no leaked entries
          // under the dead starter key, no visibility gap in between.
          deps.rekeyDequeuedPosts(running, current)
          return joinRound(room, current, posts, agent)
        }
        deps.sweepDequeuedPosts(running)
        if (gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) return
        if (finalizing.has(room.id)) laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
        else {
          const resolvedAgent = agent ?? await rt.resolveAgent(rt.sessionOfRoom(room))
          posts = filterJoinPosts(posts)
          if (posts.length === 0 || gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) return
          const live = runningRound(room.id)
          if (live !== undefined) return joinRound(room, live, posts, resolvedAgent)
          if (finalizing.has(room.id)) {
            laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
            return
          }
          if (hasBlockingPendingLedgerHead(room, posts)) {
            laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
            deps.schedulePendingRoomLedgerRetry(room.id)
            return
          }
          const left = laterPosts.get(room.id) ?? []
          laterPosts.delete(room.id)
          startRound(room, [...left, ...posts], resolvedAgent)
        }
        return
      }
      if (round.closed || round.abort?.signal.aborted) {
        // Back into a scanned queue: release the dequeue-time lane first so the transfer is
        // never double-counted or invisible.
        deps.sweepDequeuedPosts(running)
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...posts])
        return
      }
      // The lane moves onto the round that owns the posts now; the sweep in this round's
      // finalization retires whatever the loop below never durably decided.
      deps.rekeyDequeuedPosts(running, round)
    } catch (error) {
      deps.sweepDequeuedPosts(running)
      throw error
    }
    try {
    const members = room.members.map(rt.botOf).filter(Boolean)
    for (const post of posts) {
      if (post.logged !== undefined || deps.isPostStoppedByRoomGen(room, post)) continue
      const resumedIds = post.resumedWorkIds ?? takePendingResumedWorks(post.exchangeId)
      if (post.resumedPause === true || resumedIds !== undefined) {
        for (const wId of resumedIds ?? []) {
          const work = deps.getRoomWork(wId)
          const peer = work ? rt.botOf(work.botId) : undefined
          if (peer && room.members.includes(peer.id)) {
            callIn(round, [peer], 'the user continued after a pause', work.meta?.callerBotId, {
              existingChildren: new Map([[peer.id, work.workId]]),
              userOriginated: true,
            })
          }
        }
        continue
      }
      const own = !canRoundAdmitNewUserLine(round) || post.kickoff || post.goal !== undefined || post.images !== undefined || postHasReferences(post) || hasBlockingPendingLedgerHead(room, [post])
      if (own) {
        // Back into a scanned queue: leave the in-flight lane before the transfer, so the
        // post is never double-counted (or invisible) while it moves.
        deps.clearDequeuedPost(round, room.id, post)
        laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), post])
        continue
      }
      const sender = post.botId === undefined ? undefined : rt.botOf(post.botId)
      if (sender !== undefined) {
        const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
        let loggedSeq
        if (post.failed !== undefined) round.failed.push(sender.name)
        else if (post.resumed || post.stopped || post.done) {
          loggedSeq = deps.say(room, { who: sender.name, botId: sender.id, kind: post.done ? 'done' : post.stopped ? 'stopped' : post.again ? 'cut' : 'resumed', text: '', ...(post.changes === undefined ? {} : { changes: post.changes }) })?.seq
        } else {
          const presented = presentedFiles(post.presented)
          loggedSeq = deps.say(room, { who: sender.name, botId: sender.id, text, exchangeId: post.exchangeId, ...(post.route ? { route: post.route } : {}), ...(post.files === undefined ? {} : { files: post.files }), ...(post.externalPost === true && post.fullText !== undefined ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...(post.claims === undefined ? {} : { claims: post.claims }), ...(post.changes === undefined ? {} : { changes: post.changes }), ...(post.duration === undefined ? {} : { duration: post.duration }), session: true, ...(post.late !== true && post.progress !== true ? { openingPost: true } : {}) }, undefined, { externalPost: post.externalPost === true })?.seq
        }
        const postWithSeq = typeof loggedSeq === 'number' ? { ...post, logged: loggedSeq } : post
        if (deps.namedExternalPost(postWithSeq) && Number.isInteger(loggedSeq)) {
          await lineWrites.get(deps.lineWriteKey(room, loggedSeq))?.catch(() => {})
        }
        const callOutcome = callPost(room, round, sender, post.text ?? '', postWithSeq)
        if (callOutcome === 'closed') {
          deps.clearDequeuedPost(round, room.id, post)
          laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), postWithSeq])
          continue
        }
        settleQueuedReportInRound(room, post)
        deps.clearDequeuedPost(round, room.id, post)
        continue
      }
      if (post.botId !== undefined) continue
      const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
      const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
      if (deps.isRoomIdentityCancelled(room, { inboxId, rpcId })) {
        deps.clearDequeuedPost(round, room.id, post)
        continue
      }
      if (deps.findRoomLedgerHandover(room.id, { inboxId, rpcId }).persisted === true) {
        deps.clearDequeuedPost(round, room.id, post)
        continue
      }
      const pendingNativeLedger = (rpcId !== undefined || inboxId !== undefined)
        ? deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId, rpcId })
        : undefined
      noteRoomUserOrigin(room, viaIsIm(post.via) ? rt.captureImOrigin?.(rt.sessionOfRoom(room)) : undefined)
      const text = [post.text, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      const record = deps.say(room, { who: 'User', text, ...(post.files === undefined ? {} : { files: post.files }), ...(post.via === undefined ? {} : { via: post.via }), ...(rpcId === undefined ? {} : { rpcId }), session: true, ...(post.eventSeq !== undefined ? { eventSeq: post.eventSeq } : {}), ...(post.eventSession !== undefined ? { eventSession: post.eventSession } : {}), ...(post.messageId !== undefined ? { messageId: post.messageId } : {}) }, post.references)
      round.userMessage = true
      round.userIdentities ??= new Set()
      for (const key of deps.roomIdentityKeysOf({ inboxId, rpcId })) round.userIdentities.add(key)
      rt.goalUserMessage?.(room.id)
      const mentions = mentionsIn(post.text ?? '', members)
      const invite = resolveUserInvite({ members, adminId: room.admin, mode: room.mode, mentions })
      callIn(round, addressedMembers(invite, members), mentions.all || mentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user', undefined, {
        ordered: invite.ordered === true,
        inviteText: post.text ?? '',
        userOriginated: true,
        ...(pendingNativeLedger !== undefined ? { ledgerDispatchSeq: pendingNativeLedger.seq } : {}),
        activitySeq: record?.seq,
      })
      resumePausedRoomWorks(room, round, { reason: 'user_message' })
      deps.clearDequeuedPost(round, room.id, post)
    }
    round.nudge?.()
    await rt.save()
    } finally {
      // Any post still in the lane here was never durably decided (resumed-pause relays,
      // unknown senders, dropped Bot posts): release it — a re-delivery re-enters through
      // the scanned queues on its own.
      deps.sweepDequeuedPosts(round)
    }
  }

  const effect_1 = () => () => {
    gs.disposed = true
    creatingGroupSessions.clear()
    presented.clear()
    explicitCallsByExchange.clear()
    pendingLateTurnDeliveries.clear()
    pendingResumedRoomWorks.clear()
    for (const off of adoptedRoomMonitors.values()) {
      try { off() } catch { /* ignore */ }
    }
    adoptedRoomMonitors.clear()
    laterPosts.clear()
    roomStopGen.clear()
    inFlightRoomDrains.clear()
    pendingSessionHandovers.clear()
    sessionClaimedSeqs.clear()
    sessionClaimedGen.clear()
    cleanLiveRoomScans.clear()
    unpersistedRoomSupersedes.clear()
    inFlightRecoveredDispatches.clear()
    failedRoomLedgerHandovers.clear()
    pendingColdRoomReconstructions.clear()
    permanentlyUnverifiablePendingSeqs.clear()
    warnedWedgedRoomWorks.clear()
    reconstructingRoomLedger.clear()
    inFlightPreStepRoomMessages.clear()
    rewakeAfterStrippedPreStep.clear()
    for (const roomId of [...pendingRoomLedgerRetries.keys()]) deps.clearPendingRoomLedgerRetry(roomId)
    activeRoomLedgerRecoveries.clear()
    activeStopGuards.clear()
    stoppingRoomDepth.clear()
    strippedPreStepByTurn.clear()
    roomRoundSeq.clear()
    sessionTurnSeq.clear()
    for (const waiters of sessionTurnWaiters.values()) {
      for (const wake of [...waiters]) wake()
    }
    sessionTurnWaiters.clear()
    const active = [...roundRuns.values()].flatMap(runs => [...runs])
    for (const round of rt.roomProgress.values()) round.abort?.abort()
    if (active.length === 0) return rt.ledger?.flush?.()
    let timer
    const bounded = Promise.race([
      Promise.allSettled(active),
      new Promise((resolve) => {
        timer = setTimeout(resolve, DISPOSE_ROUND_WAIT_MS)
        timer.unref?.()
      }),
    ]).finally(() => clearTimeout(timer))
    return bounded.then(() => rt.ledger?.flush?.())
  }

  const presentedKey = (roomId, botId) => `${roomId}/${botId}`

  const onEvent_1 = (session, event) => {
    if (event?.type !== 'deliverables/presented') return
    const owner = rt.groupOwners.get(session?.id)
    if (owner === undefined) return
    const key = presentedKey(owner.roomId, owner.botId)
    const files = new Map((presented.get(key) ?? []).map(file => [file.path, file]))
    const incoming = Array.isArray(event.data?.files) ? event.data.files : []
    for (let index = 0; index < incoming.length; index += 1) {
      const file = incoming[index]
      if (typeof file?.path !== 'string' || file.path.trim() === '') continue
      files.delete(file.path)
      files.set(file.path, {
        path: file.path,
        ...(typeof file.description === 'string' && file.description !== '' ? { description: file.description } : {}),
        ...(typeof session?.id === 'string' && session.id !== '' ? { sessionId: session.id } : {}),
        ...(Number.isInteger(event.seq) ? { seq: event.seq } : {}),
        index,
      })
    }
    if (files.size > 0) presented.set(key, [...files.values()])
  }

  const clearPresented = (roomId, botId) => {
    if (typeof roomId !== 'string' || roomId === '') return
    if (botId !== undefined) {
      presented.delete(presentedKey(roomId, botId))
      return
    }
    const prefix = `${roomId}/`
    for (const key of presented.keys()) {
      if (key.startsWith(prefix)) presented.delete(key)
    }
  }

  const rt_clearGroupPresented = (sessionIdOrRoomId, botId) => {
    if (botId !== undefined) { clearPresented(sessionIdOrRoomId, botId); return }
    const owner = rt.groupOwners.get(sessionIdOrRoomId)
    if (owner !== undefined) clearPresented(owner.roomId, owner.botId)
  }

  async function takePresented(roomId, botId) {
    const key = presentedKey(roomId, botId)
    const raw = presented.get(key)
    if (raw === undefined || raw.length === 0) return []
    presented.delete(key)
    const safe = []
    for (const file of raw) {
      const resolved = await (rt.realBeyond?.(file.path) ?? rt.real?.(file.path) ?? Promise.resolve(file.path))
      if (resolved && await rt.inData?.(resolved)) continue
      if (await rt.isPrivatePathBlocked?.(resolved ?? file.path, botId)) continue
      safe.push(file)
    }
    return safe
  }

  function startRound(room, queued, agent, key = randomUUID(), anchor) {
    const { batch, rest } = splitRoundBatch(queued)
    if (rest.length > 0) {
      laterPosts.set(room.id, [...rest, ...(laterPosts.get(room.id) ?? [])])
    }
    const controller = new AbortController()
    const holder = {
      roomId: room.id,
      slots: [],
      starting: true,
      startedAt: Date.now(),
      hasReferences: batch.some(postHasReferences),
      hasImages: batch.some(postHasImages),
      abort: controller,
      userIdentities: new Set(
        batch
          .filter(post => post?.botId === undefined && post?.kickoff !== true)
          .flatMap(post => deps.roomIdentityKeysOf({ inboxId: post?.messageId, rpcId: post?.rpcId })),
      ),
      ...(anchor !== undefined ? { anchor } : {}),
    }
    holder.ready = new Promise((resolve) => { holder.settle = resolve })
    roomRoundSeq.set(room.id, (roomRoundSeq.get(room.id) ?? 0) + 1)
    rt.roomProgress.set(key, holder)
    rt.publishFeed?.('live', {})
    const queuedRecoveredSeqs = batch
      .map(post => post?.ledgerDispatchSeq)
      .filter(Number.isInteger)
    if (queuedRecoveredSeqs.length > 0) deps.trackRecoveredDispatches(room.id, queuedRecoveredSeqs)
    let recoveredFinalized = false
    let openingFailed = false
    const run = runRoundFrom(room, batch, agent, key, controller.signal, holder, () => { recoveredFinalized = true })
      .catch((error) => {
        openingFailed = true
        rt.warn('ds-bot: group round in %s failed: %s', room.name, error)
      })
      .finally(() => {
        // Always release the holder's dequeued-posts lane even if opening steps (e.g.
        // imagesForGroup or the initial `rt.save()`) reject before `runRound`'s try/finally.
        deps.sweepDequeuedPosts(holder)
        holder.settle(undefined)
        // `key` belongs to this run alone: the holder, or the round it settled into. A round
        // whose own retirement threw must not stay discoverable — `runningRound` does not
        // filter closed rounds, so a leftover entry keeps the room parked (#3778).
        const leftover = rt.roomProgress.get(key)
        if (leftover !== undefined && (leftover === holder || leftover === holder.round)) {
          rt.roomProgress.delete(key)
          rt.publishFeed?.('live', {})
        }
        if (!recoveredFinalized) {
          if (queuedRecoveredSeqs.length > 0) deps.untrackRecoveredDispatches(room.id, queuedRecoveredSeqs)
          const roomHealthy = !controller.signal.aborted
            && !stoppedFinishing.has(room.id)
            && !gs.disposed
            && !rt.deletingRooms?.has(room.id)
            && rt.roomOf(room.id) === room
            && rt.readOnly?.() === undefined
          if (roomHealthy) {
            const remainingLater = laterPosts.get(room.id) ?? []
            if (!openingFailed && remainingLater.length > 0 && runningRound(room.id) === undefined && !finalizing.has(room.id)) {
              if (hasBlockingPendingLedgerHead(room, remainingLater)) {
                deps.schedulePendingRoomLedgerRetry(room.id)
                return
              }
              laterPosts.delete(room.id)
              startRound(room, remainingLater, agent)
              return
            }
            if (openingFailed && (holder.userIdentities.size > 0 || remainingLater.some(post => post?.botId === undefined && post?.kickoff !== true))) {
              pendingColdRoomReconstructions.add(room.id)
            }
            if (deps.hasPendingRoomLedgerWork(room)) deps.schedulePendingRoomLedgerRetry(room.id)
            else if (!inFlightRecoveredDispatches.has(room.id)) deps.clearPendingRoomLedgerRetry(room.id)
          } else {
            const roomAlive = !gs.disposed
              && !rt.deletingRooms?.has(room.id)
              && rt.roomOf(room.id) === room
              && rt.readOnly?.() === undefined
            if (runningRound(room.id) === undefined && !finalizing.has(room.id)) {
              const later = laterPosts.get(room.id) ?? []
              if (later.length > 0) {
                const currentStopGen = roomStopGen.get(room.id) ?? 0
                const postStopLater = roomAlive && currentStopGen > 0
                  ? later.filter(post => !deps.isPostStoppedByRoomGen(room, post) && Number.isInteger(post?.stopGen) && post.stopGen >= currentStopGen)
                  : []
                const postStopSet = new Set(postStopLater)
                const droppedLaterSeqs = later
                  .filter(post => !postStopSet.has(post))
                  .map(post => post?.ledgerDispatchSeq)
                  .filter(Number.isInteger)
                if (droppedLaterSeqs.length > 0) deps.untrackRecoveredDispatches(room.id, droppedLaterSeqs)
                const keptLater = later.filter(post => !postStopSet.has(post) && !deps.isPostStoppedByRoomGen(room, post) && !Number.isInteger(post?.ledgerDispatchSeq))
                if (keptLater.length > 0) laterPosts.set(room.id, keptLater)
                else laterPosts.delete(room.id)
                if (postStopLater.length > 0) {
                  startRound(room, postStopLater, agent)
                  return
                }
              }
            }
            deps.clearPendingRoomLedgerRetry(room.id)
          }
        }
      })
    const runs = roundRuns.get(room.id) ?? new Set()
    runs.add(run)
    roundRuns.set(room.id, runs)
    void run.finally(() => {
      runs.delete(run)
      if (runs.size === 0 && roundRuns.get(room.id) === runs) roundRuns.delete(room.id)
    })
    return run
  }

  function syncLoggedPostsIntoRoomLog(room, posts) {
    for (const post of posts) {
      if (!Number.isInteger(post.logged)) continue
      const loggedRec = rt.ledger?.record?.(bookOf(room.id), post.logged)
      if (loggedRec === undefined) continue
      const alreadyInLog = room.log.some(line => (
        line.seq === loggedRec.seq
        || (typeof loggedRec.rpcId === 'string' && loggedRec.rpcId !== '' && line.rpcId === loggedRec.rpcId)
        || (typeof loggedRec.messageId === 'string' && loggedRec.messageId !== '' && line.messageId === loggedRec.messageId)
        || (Number.isInteger(loggedRec.eventSeq) && line.eventSeq === loggedRec.eventSeq && line.eventSession === loggedRec.eventSession)
      ))
      if (!alreadyInLog) {
        const line = deps.cutLine(loggedRec)
        const at = Number.isInteger(line.seq) ? room.log.findIndex(other => Number.isInteger(other.seq) && other.seq > line.seq) : -1
        room.log = (at === -1 ? [...room.log, line] : [...room.log.slice(0, at), line, ...room.log.slice(at)]).slice(-ROOM_LOG_MAX)
      }
      if (Number.isInteger(loggedRec.seq) && loggedRec.seq > room.seq) room.seq = loggedRec.seq
    }
  }

  function clearDroppedRoundRelays(posts) {
    for (const item of posts) {
      const droppedParent = item?.parentWorkId ?? item?.parentBatchKey
      if (droppedParent !== undefined) deps.clearPendingChildRelay(droppedParent, item.exchangeId)
    }
  }

  function countAttachmentImageReadings(text, attachment) {
    if (typeof text !== 'string' || text === '' || !attachment || typeof attachment !== 'object') return 0
    const labels = []
    if (typeof attachment.name === 'string' && attachment.name !== '') {
      labels.push(`"${attachment.name}"`, attachment.name)
    }
    if (typeof attachment.attachmentId === 'string' && attachment.attachmentId !== '') {
      const id = attachment.attachmentId
      labels.push(id.startsWith('sha256:') ? `sha256:${id.slice('sha256:'.length, 'sha256:'.length + 8)}` : id)
    }
    if (labels.length === 0) return 0
    const alt = labels.map(str => str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')
    const re = new RegExp(`^\\[Image (?:${alt})(?: \\(read-only copy saved at [^\\n]+\\))?(?: attached[^\\n]*\\]|, read by [^\\n]+\\])$`, 'gm')
    return (text.match(re) ?? []).length
  }

  function hasAttachmentIdMatch(text, att) {
    if (typeof text !== 'string' || text === '' || typeof att?.attachmentId !== 'string' || att.attachmentId === '') return false
    const id = att.attachmentId
    const idTokens = id.startsWith('sha256:')
      ? [id, id.slice('sha256:'.length, 'sha256:'.length + 8), id.slice('sha256:'.length)]
      : [id]
    return idTokens.some((tok) => {
      const escaped = tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      const re = new RegExp(`^\\[Image [^\\n]*${escaped}[^\\n]*(?: attached[^\\n]*\\]|, read by [^\\n]+\\])$`, 'm')
      return re.test(text)
    })
  }

  function collectMissingImageAttachments(baseText, images) {
    if (!Array.isArray(images) || images.length === 0 || typeof rt.imagesForGroup !== 'function') return []
    const countByKey = new Map()
    const totalByKey = new Map()
    const keyOfAttachment = (att) => (
      typeof att?.name === 'string' && att.name !== ''
        ? `name:${att.name}`
        : (typeof att?.attachmentId === 'string' && att.attachmentId !== '' ? `id:${att.attachmentId}` : '')
    )
    for (const att of images) {
      const key = keyOfAttachment(att)
      if (key !== '') totalByKey.set(key, (totalByKey.get(key) ?? 0) + 1)
    }
    return images.filter((att) => {
      if (hasAttachmentIdMatch(baseText, att)) return false
      const key = keyOfAttachment(att)
      if (key === '') return true
      if (!countByKey.has(key)) countByKey.set(key, countAttachmentImageReadings(baseText, att))
      // Only skip by filename when every attachment sharing that filename already has a
      // header in `baseText`; when duplicate-named images are partially read without an
      // attachmentId/saved-path match, re-query them all and deduplicate by exact text so
      // reverse-ordered partial readings never leave an earlier image unread.
      return countByKey.get(key) < (totalByKey.get(key) ?? 1)
    })
  }

  async function enrichOpeningRoundPosts(room, posts, { event, signal }) {
    const isStopped = () => signal.aborted || gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room
    for (const post of posts.filter(item => !item.kickoff && !event(item) && item.logged === undefined)) {
      const readings = post.images === undefined ? [] : await rt.imagesForGroup(post.images, rt.sessionOfRoom(room))
      if (isStopped()) {
        clearDroppedRoundRelays(posts)
        return false
      }
      const text = [post.text, ...readings, ...(post.files ?? []).map(fileLine)].filter(Boolean).join('\n')
      const who = post.botId ? rt.botOf(post.botId)?.name ?? post.name ?? 'Bot' : 'User'
      const presented = presentedFiles(post.presented)
      deps.say(room, {
        who,
        ...(post.botId ? { botId: post.botId } : {}),
        ...(post.botId && post.exchangeId ? { exchangeId: post.exchangeId } : {}),
        ...(post.route ? { route: post.route } : {}),
        text,
        ...(post.eventSeq === undefined ? {} : { eventSeq: post.eventSeq }),
        ...(post.eventSession === undefined ? {} : { eventSession: post.eventSession }),
        ...(typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? { rpcId: post.rpcId.trim() } : {}),
        ...(typeof post.messageId === 'string' && post.messageId !== '' ? { messageId: post.messageId } : {}),
        ...(post.images === undefined ? {} : { images: post.images }),
        ...(post.files === undefined ? {} : { files: post.files }),
        ...(post.references?.length > 0 ? { hasReferences: true } : {}),
        ...(post.externalPost === true && post.fullText !== undefined ? { overflow: true } : {}),
        ...(presented.length > 0 ? { presented } : {}),
        ...(post.via === undefined ? {} : { via: post.via }),
        ...(post.claims === undefined ? {} : { claims: post.claims }),
        ...(post.changes === undefined ? {} : { changes: post.changes }),
        ...(post.duration === undefined ? {} : { duration: post.duration }),
        ...(post.goal === 'draft' ? {} : { session: true }),
        ...(post.botId !== undefined && post.late !== true && post.progress !== true ? { openingPost: true } : {}),
      }, post.references, { externalPost: post.externalPost === true })
      post._afterSeq = room.seq + 1
    }
    for (const post of posts.filter(item => !item.kickoff && !event(item) && Number.isInteger(item.logged) && (postHasImages(item) || (item.files?.length ?? 0) > 0))) {
      const initialLogLine = room.log.find(line => line.seq === post.logged)
      const fullBaseText = initialLogLine?.length !== undefined
        ? (deps.enrichedLineText.get(initialLogLine) ?? rt.ledger?.record?.(bookOf(room.id), post.logged)?.text)
        : undefined
      const baseText = fullBaseText ?? initialLogLine?.text ?? post.text ?? ''
      const missingImageAttachments = collectMissingImageAttachments(baseText, post.images)
      const readings = missingImageAttachments.length > 0 ? await rt.imagesForGroup(missingImageAttachments, rt.sessionOfRoom(room)) : []
      if (isStopped()) {
        clearDroppedRoundRelays(posts)
        return false
      }
      const missingReadings = (Array.isArray(readings) ? readings : []).filter(r => typeof r === 'string' && r !== '' && !baseText.includes(r))
      const missingFiles = (Array.isArray(post.files) ? post.files : []).map(fileLine).filter(summary => !baseText.includes(summary))
      if (missingReadings.length === 0 && missingFiles.length === 0) continue
      const enrichedText = [baseText, ...missingReadings, ...missingFiles].filter(Boolean).join('\n')
      const currentLogIndex = room.log.findIndex(line => line.seq === post.logged)
      if (currentLogIndex !== -1) {
        const updatedLine = { ...room.log[currentLogIndex], text: enrichedText }
        delete updatedLine.length
        const cut = deps.cutLine(updatedLine, enrichedText)
        if (cut.length !== undefined) deps.enrichedLineText.set(cut, enrichedText)
        room.log[currentLogIndex] = cut
      }
    }
    return true
  }

  function admitResultWakeSpeakers(round, post, speakers, { ordered, postNote }) {
    const resultWorkId = post.parentWorkId ?? post.batch ?? post.route?.callId ?? post.route?.batch
    const resultWork = resultWorkId ? db()?.getWork(resultWorkId) : undefined
    const isNested = post.resumeWorkId !== undefined || deps.isCallWork(resultWork)
    if (!isNested && resultWorkId !== undefined && deps.hasDeliveredResultWake(resultWorkId)) {
      return false
    }
    const resumeWorkId = post.resumeWorkId ?? (isNested ? resultWorkId : undefined)
    const resumeBy = post.resumeBy ?? (isNested ? resultWork?.meta?.callerBotId : undefined)
    const wake = post.wakeSnapshot ?? deps.wakeSnapshotOfParent(resultWorkId)
    const note = wake ? finishedNote(wake.names) : postNote
    for (const member of speakers) {
      callIn(round, [member], note, undefined, resumeWorkId !== undefined
        ? { ordered, resumeWorkId, resumeBy }
        : { ordered, resultOnly: true })
      if (wake !== undefined) giveResults(round, member.id, wake, resumeWorkId, post.throughSeq)
      attachResultWake(round, member.id, {
        resultWorkId: !isNested ? resultWorkId : undefined,
        workId: resumeWorkId,
        pendingPost: {
          ...post,
          askedBy: member.id,
          route: roomResult(member.id, resultWorkId),
          ...(typeof post.logged === 'number'
            ? { logged: post.logged }
            : typeof post._afterSeq === 'number'
              ? { logged: post._afterSeq - 1 }
              : {}),
        },
      })
    }
    return true
  }

  function admitPostSpeakers(room, round, post, { kind, ordered, poster, speakers, admissionDuplicateIds, afterSeq, externalInvite, relayParentId, everyone, userPost }) {
    const postNote = post.kickoff ? 'the group was just created'
      : post.goal === 'draft' ? 'the user wants to set a goal for this group'
      : post.goal === 'nudge' ? 'goal check'
      : post.goal === 'resume' ? 'the user resumed the goal'
      : post.done ? `${post.name ?? 'a member'} finished the work you asked for`
      : undefined
    if (kind === 'result') {
      return { skipped: !admitResultWakeSpeakers(round, post, speakers, { ordered, postNote }) }
    }
    if (kind === 'call' && poster !== undefined) {
      const callParentId = post.parentWorkId ?? post.parentBatchKey
      const callResult = callIn(round, speakers, postNote ?? `${poster.name} delegated a task to you`, poster.id, {
        ordered,
        parentWorkId: callParentId,
        callerExchangeId: post.callerExchangeId,
        follows: post.route?.follows,
        returnAddress: post.returnAddress,
        goalText: post.text,
        activitySeq: afterSeq - 1,
        dedupExcludeExchangeId: post.exchangeId,
      })
      if (relayParentId !== undefined) deps.clearPendingChildRelay(relayParentId, post.exchangeId)
      const duplicateIds = new Set((callResult?.duplicates ?? []).map(item => item.peer?.id).filter(Boolean))
      const admittedSpeakersForPost = duplicateIds.size === 0 ? speakers : speakers.filter(member => !duplicateIds.has(member.id))
      if (rt.isAdminOf(room, poster.id)) for (const member of admittedSpeakersForPost) rt.goalTaskWorking?.(room.id, member.id)
      expandScopedReports(room.id, poster.id, admittedSpeakersForPost)
      return { skipped: false, admittedSpeakersForPost }
    }
    if (poster !== undefined && admissionDuplicateIds === undefined) {
      const deduped = deps.dedupeInviteSpeakers(room, poster.id, speakers, post.text ?? '', { excludeExchangeId: post.exchangeId, fullText: post.fullText, files: post.files })
      callIn(round, deduped.speakers, postNote ?? 'new message in the group', undefined, { ordered, inviteText: post.fullText ?? post.text ?? '', invitePosterId: poster.id, activitySeq: afterSeq - 1, externalInvite })
      if (rt.isAdminOf(room, poster.id)) {
        for (const member of deduped.speakers) rt.goalTaskWorking?.(room.id, member.id)
      }
      expandScopedReports(room.id, poster.id, deduped.speakers)
      return { skipped: false }
    }
    const userMentions = userPost(post) ? mentionsIn(post.text ?? '', everyone, post.references) : undefined
    const fallbackNote = userMentions !== undefined
      ? (userMentions.all || userMentions.found.length > 0 ? 'the user mentioned you' : 'new message from the user')
      : 'new message in the group'
    const postRpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
    const postInboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
    const pendingNativeLedger = !Number.isInteger(post.ledgerDispatchSeq) && userPost(post) && (postRpcId !== undefined || postInboxId !== undefined)
      ? deps.findMatchingRoomLedgerDispatchRecord(room.id, { inboxId: postInboxId, rpcId: postRpcId })
      : undefined
    const effectiveLedgerSeq = Number.isInteger(post.ledgerDispatchSeq) ? post.ledgerDispatchSeq : pendingNativeLedger?.seq
    callIn(round, speakers, postNote ?? fallbackNote, undefined, {
      ordered,
      inviteText: post.fullText ?? post.text ?? '',
      activitySeq: afterSeq - 1,
      externalInvite,
      ...(poster !== undefined ? { invitePosterId: poster.id } : {}),
      ...(userPost(post) || post.goal === 'draft' || post.goal === 'resume' ? { userOriginated: true } : {}),
      ...(Number.isInteger(effectiveLedgerSeq) ? { ledgerDispatchSeq: effectiveLedgerSeq } : {}),
    })
    if (poster !== undefined && rt.isAdminOf(room, poster.id)) {
      for (const member of speakers) rt.goalTaskWorking?.(room.id, member.id)
    }
    if (poster !== undefined) expandScopedReports(room.id, poster.id, speakers)
    return { skipped: false }
  }

  async function admitActionableRoundPost(room, round, post, { holder, signal, startSeq, dispatchedState, everyone, multiPost, userPost }) {
    // The pipeline below decides this post synchronously end to end (except awaiting an
    // external invite's line write): clearing it from the in-flight lane first can never open
    // a visibility gap, and every early return still drops it exactly once.
    deps.clearDequeuedPost(holder, room.id, post)
    const resumedIds = post.resumedWorkIds ?? takePendingResumedWorks(post.exchangeId)
    if (post.resumedPause === true || resumedIds !== undefined) {
      for (const wId of resumedIds ?? []) {
        const work = deps.getRoomWork(wId)
        const peer = work ? rt.botOf(work.botId) : undefined
        if (peer && room.members.includes(peer.id)) {
          callIn(round, [peer], 'the user continued after a pause', work.meta?.callerBotId, {
            existingChildren: new Map([[peer.id, work.workId]]),
            userOriginated: true,
          })
        }
      }
      return { aborted: false }
    }
    const poster = post.botId === undefined ? undefined : rt.botOf(post.botId)
    const opened = openingCall(room, post)
    const afterSeq = post._afterSeq ?? (typeof post.logged === 'number' ? post.logged + 1 : startSeq)
    const { kind, ordered } = opened
    const externalInvite = kind === 'invite' && deps.namedExternalPost(post)
    if (externalInvite) {
      await lineWrites.get(deps.lineWriteKey(room, afterSeq - 1))?.catch(() => {})
      if (signal.aborted || gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) {
        for (const slot of round.slots) deps.finishExternalInvites(room.id, slot, 'stopped')
        return { aborted: true }
      }
    }
    const admissionDuplicateIds = post.dedupAdmitted === true ? new Set((post.dedupDuplicateIds ?? []).filter(Boolean)) : undefined
    const doneBotsForPost = Number.isInteger(post.ledgerDispatchSeq)
      ? dispatchedState?.dispatchedBots?.get(post.ledgerDispatchSeq)
      : undefined
    const skipSpeakerIds = doneBotsForPost === undefined || doneBotsForPost.size === 0
      ? post.skipSpeakerIds
      : new Set([...(post.skipSpeakerIds ?? []), ...doneBotsForPost])
    const speakers = (admissionDuplicateIds === undefined
      ? opened.speakers
      : opened.speakers.filter(peer => !admissionDuplicateIds.has(peer.id)))
      .filter(peer => !(skipSpeakerIds?.has?.(peer.id)))
    let admittedSpeakersForPost
    const relayParentId = kind === 'call' && poster !== undefined ? (post.parentWorkId ?? post.parentBatchKey) : undefined
    if (speakers.length > 0) {
      const outcome = admitPostSpeakers(room, round, post, { kind, ordered, poster, speakers, admissionDuplicateIds, afterSeq, externalInvite, relayParentId, everyone, userPost })
      if (outcome.skipped) return { aborted: false }
      admittedSpeakersForPost = outcome.admittedSpeakersForPost
    } else if (Number.isInteger(post.ledgerDispatchSeq) && (skipSpeakerIds === undefined || skipSpeakerIds.size === 0)) {
      deps.markRoomLedgerDispatched(room, post.ledgerDispatchSeq, { all: true })
    }
    if (relayParentId !== undefined && speakers.length === 0) deps.clearPendingChildRelay(relayParentId, post.exchangeId)
    if (post.reportBack && poster !== undefined) {
      if (multiPost) trackScopedReport(room, poster, post, (admittedSpeakersForPost ?? speakers).map(member => member.id), afterSeq)
      else trackRoundReport(room, post, afterSeq)
    }
    return { aborted: false }
  }

  function carryUndeliveredRoundResults(room, round, signal) {
    const carriedSynthesisWorks = new Set()
    if (signal.aborted || stoppedFinishing.has(room.id) || gs.disposed || rt.roomOf(room.id) !== room) {
      return carriedSynthesisWorks
    }
    const undeliveredResults = []
    for (const slot of round.slots) {
      if (slot.status !== 'waiting' || !Array.isArray(slot.pendingResultPosts) || slot.pendingResultPosts.length === 0) continue
      for (const pending of slot.pendingResultPosts) {
        const rwId = pending.parentWorkId ?? pending.batch ?? pending.route?.callId ?? pending.route?.batch
        if (pending.resumeWorkId === undefined && rwId !== undefined && deps.hasDeliveredResultWake(rwId)) continue
        if (pending.resumeWorkId !== undefined) carriedSynthesisWorks.add(pending.resumeWorkId)
        undeliveredResults.push(pending)
      }
      slot.pendingResultPosts = []
    }
    if (undeliveredResults.length > 0) {
      laterPosts.set(room.id, [...(laterPosts.get(room.id) ?? []), ...undeliveredResults])
    }
    return carriedSynthesisWorks
  }

  function retireRoundSlots(room, round, { key, holder, signal }) {
    try {
      deps.dropRoundInvites(round)
      for (const slot of round.slots) {
        if (signal.aborted || !inviteAwaitsTurn(slot) || !externalInviteByExchange(slot.exchangeId)) {
          deps.finishExternalInvites(room.id, slot, 'stopped')
        }
      }
      deps.sweepDequeuedPosts(holder)
      const carriedSynthesisWorks = carryUndeliveredRoundResults(room, round, signal)
      for (const slot of round.slots) {
        if (slot.resumedUpstream !== true || slot.deliveredResultWake === true) continue
        if (slot.workId === undefined || carriedSynthesisWorks.has(slot.workId)) continue
        if (Number.isInteger(slot.throughSeq) && slot.throughSeq > 0) {
          deps.releaseSynthesisWake(slot.workId, slot.throughSeq)
        }
      }
    } finally {
      // Retire whatever the steps above did: `runningRound` does not filter closed rounds,
      // so an entry left behind keeps the room parked until the host restarts (#3778).
      finalizing.add(room.id)
      rt.roomProgress.delete(key)
    }
    round.to = room.seq
    const roundUserIdentities = round.userIdentities instanceof Set ? [...round.userIdentities] : []
    rt.ledger.append(bookOf(room.id), {
      event: 'round',
      from: round.from,
      to: round.to,
      ...(typeof holder?.anchor === 'string' && holder.anchor !== '' ? { anchor: holder.anchor } : {}),
      userIdentities: roundUserIdentities,
      passed: round.passed,
      failed: round.failed,
      ...(signal.aborted ? { stopped: true } : {}),
      time: Date.now(),
    })
  }

  function finalizeRoundAftermath(room, { queued, posts, signal, agent, onRecoveredFinalized }) {
    onRecoveredFinalized?.()
    const recoveredSeqs = [...new Set(
      [...(Array.isArray(queued) ? queued : []), ...posts]
        .map(post => post?.ledgerDispatchSeq)
        .filter(Number.isInteger),
    )]
    if (recoveredSeqs.length > 0) deps.untrackRecoveredDispatches(room.id, recoveredSeqs)
    finalizing.delete(room.id)
    const later = laterPosts.get(room.id) ?? []
    const stopped = stoppedFinishing.delete(room.id)
    const roomAlive = !gs.disposed
      && !rt.deletingRooms?.has(room.id)
      && rt.roomOf(room.id) === room
      && rt.readOnly?.() === undefined
    const recoveredSeqSet = recoveredSeqs.length > 0 ? new Set(recoveredSeqs) : undefined
    const hasUnfinishedRecoveredSeq = recoveredSeqSet !== undefined
      && deps.pendingRoomLedgerDispatches(room).some(item => recoveredSeqSet.has(item.record.seq))
    const blockedByPendingHead = hasUnfinishedRecoveredSeq || (!signal.aborted && !stopped && later.length > 0 && hasBlockingPendingLedgerHead(room, later))
    if (!signal.aborted && !stopped && !gs.disposed && !blockedByPendingHead && later.length > 0 && rt.roomOf(room.id) === room) {
      laterPosts.delete(room.id)
      startRound(room, later, agent)
      return
    }
    if (!signal.aborted && !stopped && roomAlive && blockedByPendingHead) {
      // Keep `laterPosts` intact in FIFO order behind partially delivered recovered record(s)
      // whose remaining member(s) are still pending/unreadable, and retry them before draining.
      deps.schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true })
      rt.publishFeed?.('live', {})
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
      return
    }
    const currentStopGen = roomStopGen.get(room.id) ?? 0
    const postStopLater = roomAlive && (signal.aborted || stopped) && currentStopGen > 0
      ? later.filter(post => !deps.isPostStoppedByRoomGen(room, post) && Number.isInteger(post?.stopGen) && post.stopGen >= currentStopGen)
      : []
    const postStopSet = new Set(postStopLater)
    const droppedLaterSeqs = later
      .filter(post => !postStopSet.has(post))
      .map(post => post?.ledgerDispatchSeq)
      .filter(Number.isInteger)
    if (droppedLaterSeqs.length > 0) deps.untrackRecoveredDispatches(room.id, droppedLaterSeqs)
    const keptLater = later.filter(post => !postStopSet.has(post) && !deps.isPostStoppedByRoomGen(room, post) && !Number.isInteger(post?.ledgerDispatchSeq))
    if (keptLater.length > 0) laterPosts.set(room.id, keptLater)
    else laterPosts.delete(room.id)
    if (postStopLater.length > 0) {
      startRound(room, postStopLater, agent)
      return
    }
    if (gs.disposed) return
    if (!signal.aborted && !stopped && roomAlive) {
      if (deps.hasPendingRoomLedgerWork(room)) deps.schedulePendingRoomLedgerRetry(room.id, { resetBackoff: true })
      else if (!inFlightRecoveredDispatches.has(room.id)) deps.clearPendingRoomLedgerRetry(room.id)
    } else {
      deps.clearPendingRoomLedgerRetry(room.id)
    }
    rt.publishFeed?.('live', {})
    void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
  }

  async function runRoundFrom(room, queued, agent, key, signal, holder, onRecoveredFinalized) {
    const dispatchedState = queued.some(post => Number.isInteger(post?.ledgerDispatchSeq))
      ? deps.dispatchedStateOf(rt.ledger?.records?.(bookOf(room.id)) ?? [])
      : undefined
    const filtered = queued.filter((post) => {
      if (deps.isPostStoppedByRoomGen(room, post)) return false
      if (post.botId === undefined && post.kickoff !== true) {
        const rpcId = typeof post.rpcId === 'string' && post.rpcId.trim() !== '' ? post.rpcId.trim() : undefined
        const inboxId = typeof post.messageId === 'string' && post.messageId.trim() !== '' ? post.messageId.trim() : undefined
        if (Number.isInteger(post.ledgerDispatchSeq) && dispatchedState?.dispatchedAll?.has(post.ledgerDispatchSeq) === true) return false
        if (post.logged === undefined && deps.findRoomLedgerHandover(room.id, { inboxId, rpcId }).persisted === true) return false
      }
      return true
    })
    if (queued.length > 0 && filtered.length === 0) return
    const posts = filtered.length > 0 ? filtered : [{ text: '' }]
    deps.ensureRoomLog(room)
    syncLoggedPostsIntoRoomLog(room, posts)
    deps.noteDequeuedPosts(holder, room.id, posts)
    for (const post of [...posts]) {
      if (post.goal === 'nudge' || post.goal === 'resume') {
        if (room.goal?.id !== post.goalId || room.goal.status !== 'active' || room.goal.idle === true) posts.splice(posts.indexOf(post), 1)
      } else if (post.goal === 'draft' && (room.goal?.id !== post.goalId || room.goal.status !== 'drafting')) {
        delete post.goal
        delete post.goalId
      }
    }
    const startSeq = Math.min(room.seq + 1, ...posts.map(post => post.logged).filter(seq => typeof seq === 'number'))
    const event = item => item.failed || item.resumed || item.stopped || item.done || item.resumedPause || pendingResumedRoomWorks.has(item.exchangeId) || item.goal === 'nudge' || item.goal === 'resume'
    const userPost = post => post.botId === undefined && post.kickoff !== true && !event(post)
    const stoppedOnly = posts.length > 0 && posts.every(item => event(item) && item.stopped === true && item.askedBy === undefined)

    if (!await enrichOpeningRoundPosts(room, posts, { event, signal })) return
    await rt.save()
    if (signal.aborted || gs.disposed || rt.deletingRooms?.has(room.id) || rt.roomOf(room.id) !== room) {
      clearDroppedRoundRelays(posts)
      return
    }

    const userPosts = posts.filter(userPost)
    const hasUserPost = userPosts.length > 0
    if (hasUserPost) {
      const roomIm = rt.captureImOrigin?.(rt.sessionOfRoom(room))
      for (const post of userPosts) noteRoomUserOrigin(room, viaIsIm(post.via) ? roomIm : undefined)
      rt.goalUserMessage?.(room.id)
    }

    const open = posts.filter(post => post.called !== true)
    const references = posts.flatMap(post => post.references ?? [])
    const everyone = room.members.map(rt.botOf).filter(Boolean)
    const admin = everyone.find(bot => rt.isAdminOf(room, bot.id))
    const kickoff = !hasUserPost && open.some(post => post.kickoff === true)
    const callsNobody = post => post.member === true && openingSpeakers(room, post).length === 0
    const goalNudge = !hasUserPost && !open.some(post => !event(post) && !callsNobody(post)) && open.some(post => post.goal === 'nudge')
    const goalResume = open.some(post => post.goal === 'resume')

    const round = {
      roomId: room.id,
      startedAt: holder.startedAt,
      members: room.members,
      startSeq,
      goalRevision: room.goal?.revision,
      ...(hasUserPost ? { userMessage: true } : {}),
      ...(kickoff ? { kickoff: true } : {}),
      ...(goalNudge ? { goalNudge: true } : {}),
      ...(goalResume ? { goalResume: true } : {}),
      ...(stoppedOnly ? { stoppedOnly: true } : {}),
      ...(references.length > 0 ? { references, shown: [] } : {}),
      ...(posts.some(postHasImages) ? { hasImages: true } : {}),
      slots: [],
      batches: 0,
      from: startSeq,
      ...(holder.anchor !== undefined ? { anchor: holder.anchor } : {}),
      userIdentities: new Set(
        userPosts.flatMap(post => deps.roomIdentityKeysOf({ inboxId: post.messageId, rpcId: post.rpcId })),
      ),
      abort: holder.abort,
      passed: [],
      failed: [],
      started: [],
    }

    const postIsActionable = (post) => {
      if (post.resumedPause === true || pendingResumedRoomWorks.has(post.exchangeId)) return true
      if (isVisibleRoute(post.route) && post.route !== undefined) return post.reportBack === true
      if (post.kickoff) return kickoff
      if (post.goal === 'nudge') return goalNudge
      if (post.goal !== undefined) return true
      if (post.reportBack === true && rt.botOf(post.botId) !== undefined) return true
      if (event(post)) return openingSpeakers(room, post).length > 0
      if (callsNobody(post)) return false
      return openingSpeakers(room, post).length > 0
    }

    const actionable = open.filter(postIsActionable)
    for (const post of open) {
      if (actionable.includes(post)) continue
      const poster = post.botId === undefined ? undefined : rt.botOf(post.botId)
      if (poster === undefined || openingCall(room, post).kind !== 'call') continue
      const droppedRelayParent = post.parentWorkId ?? post.parentBatchKey
      if (droppedRelayParent !== undefined) deps.clearPendingChildRelay(droppedRelayParent, post.exchangeId)
    }
    const multiPost = actionable.length > 1
    for (const post of actionable) {
      const { aborted } = await admitActionableRoundPost(room, round, post, { holder, signal, startSeq, dispatchedState, everyone, multiPost, userPost })
      if (aborted) return
    }

    if (hasUserPost) resumePausedRoomWorks(room, round, { reason: 'user_message' })
    if (round.batches === 0) round.batches = 1

    const soleAdmin = room.mode === 'admin' && admin !== undefined
      && !kickoff && !open.some(post => post.goal !== undefined)
      && hasUserPost
      && round.slots.length === 1 && round.slots[0].id === admin.id
      && round.slots[0].by === undefined && round.slots[0].finished === undefined
    if (soleAdmin) round.soleAdmin = { id: admin.id, name: admin.name, color: admin.color }

    for (const post of posts.filter(item => item.failed && item.logged === undefined)) {
      round.failed.push(rt.botOf(post.botId)?.name ?? post.name)
    }
    for (const post of posts.filter(item => (item.resumed || item.stopped || item.done) && item.logged === undefined)) {
      const name = rt.botOf(post.botId)?.name ?? post.name
      const kind = post.done ? 'done' : post.stopped ? 'stopped' : post.again ? 'cut' : 'resumed'
      deps.say(room, { who: name, botId: post.botId, kind, text: '', ...(post.changes === undefined ? {} : { changes: post.changes }) })
    }
    if (posts.some(post => post.resumed || post.stopped || post.done)) await rt.save()

    rt.roomProgress.set(key, round)
    holder.round = round
    holder.settle(round)
    // The round's retirement and the release of `finalizing` must both happen on every path,
    // so the whole round runs inside this try/finally (#3778).
    try {
      try {
        await runRound(room, round, signal, agent)
      } catch (error) {
        rt.warn('ds-bot: group round in %s stopped: %s', room.name, error)
      } finally {
        retireRoundSlots(room, round, { key, holder, signal })
      }
      if (signal.aborted) {
        for (const turn of round.started) {
          deps.dropLateTurnDelivery(turn.exchangeId)
          void rt.stopRoomTurn?.(room.sessions?.[turn.botId] ?? turn.sessionId, turn.exchangeId)
            ?.catch(error => rt.warn('ds-bot: stopping a turn of the round in %s failed: %s', room.name, error))
        }
      } else if (!gs.disposed && rt.goalDrive !== undefined) {
        try {
          await rt.goalDrive(room, round)
        } catch (error) {
          rt.warn('ds-bot: goal check in %s failed: %s', room.name, error)
        }
      }
      recordRoundOnReports(room, round, { aborted: signal.aborted })
      await rt.save()
    } finally {
      finalizeRoundAftermath(room, { queued, posts, signal, agent, onRecoveredFinalized })
    }
  }

  return {
    finishedNote,
    giveResults,
    attachResultWake,
    roomPrompt,
    finishedLines,
    placeLines,
    postInRound,
    claimsOf,
    roomTurn,
    waitersOf,
    rt_touchRoomTurn,
    rt_abortRoomWaiters,
    rt_failRoomTurn,
    rt_settleUnadmittedRoomCall,
    rt_yieldRoomTurn,
    rt_touchRoomWorkGrace,
    rt_workRoomTurn,
    rt_nudgeRoom,
    callIn,
    startable,
    takePendingResumedWorks,
    resumePausedRoomWorks,
    rt_clearRoomIdleStreak,
    resumeRoomPause,
    waitingLines,
    hasInboxLine,
    withRoomInboxExclusive,
    postHasReferences,
    postHasImages,
    postRequiresIsolatedRound,
    roundHasReferences,
    roundHasImages,
    canRoundAdmitNewUserLine,
    splitRoundBatch,
    drainRoomInbox,
    runRound,
    memberTurn,
    rt_roomActive,
    rt_roomRounds,
    runningRound,
    hasBlockingPendingLedgerHead,
    holdForNextRound,
    rt_stopRoomRound,
    openingCall,
    openingSpeakers,
    callPost,
    joinRound,
    effect_1,
    presentedKey,
    onEvent_1,
    clearPresented,
    rt_clearGroupPresented,
    takePresented,
    startRound,
    runRoundFrom,
  }
}
