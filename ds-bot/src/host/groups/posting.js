import { digestOf, fileLine, isPass, mentionsIn, stripOwnName, TERMINAL_STATUSES } from './helpers.js'
import { classifyBotGroupSpeech, isCallRoute, isVisibleRoute, roomCall, roomResult, roomVisible } from '../room-message.js'
import { foregroundAddress, roomMemberAddress } from '../threads.js'
import { presentedFiles } from '../../shared/group-replies.js'
import { randomUUID } from 'node:crypto'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import { ROOM_STEP_GAP_MS, SOURCE_KIND } from '../constants.js'
import { stripReasoning } from '../text.js'

export function createGroupPosting({ rt, gs, deps }) {
  const { ctx } = rt
  const {
    AT_HINT_GAP_MS,
    atHintAt,
    bookOf,
    existingDb,
    explicitCallsByExchange,
    externalInviteByExchange,
    held,
    laterPosts,
    lineWrites,
    roomStopGen,
    writableDb,
  } = gs
  const {
    applyIncomingOrigin,
    dropRoomReport,
    enterLate,
    leaveLate,
    noteRoomRelayQueued,
    registerQueuedReport,
    restoreOriginState,
    roomRelayTaken,
    settleQueuedReportInRound,
    settleRoomReports,
    snapshotOriginState,
  } = gs.roomReports

  function unwokenNames(room, sender, text, references, called) {
    const others = room.members
      .map(id => rt.botOf(id))
      .filter(bot => bot !== undefined && bot.id !== sender.id && called?.has(bot.id) !== true)
    const { all, found } = mentionsIn(text, others, references)
    return [...found.map(bot => `@${bot.name}`), ...(all ? ['@everyone'] : [])]
  }

  function hintUnwokenMentions(room, sender, text, extra, { called } = {}) {
    if (String(text ?? '').trim() === '') return
    // A route that calls someone reached them; only a zero-wake route drops the mention.
    if (!isVisibleRoute(extra.route)) return
    // Closing notices report an end, not a request: they carry no one to wait for.
    if (extra.done === true || extra.stopped === true || extra.resumed === true || extra.failed !== undefined) return
    const names = unwokenNames(room, sender, text, extra.references, called)
    if (names.length === 0) return
    const key = `${room.id}:${sender.id}`
    const now = Date.now()
    const last = atHintAt.get(key)
    if (last !== undefined && now - last < AT_HINT_GAP_MS) return
    atHintAt.set(key, now)
    // A Bot speaking in the room is answered in its room thread, which is where that turn reads
    // next. A member the round invited (rather than called) has no room work to queue into, so
    // that case keeps its own chat: a hint in the wrong thread still beats no hint at all.
    const roomThread = extra.externalPost !== true ? roomMemberAddress(room.id, sender.id) : undefined
    const roomWork = roomThread === undefined ? undefined : existingDb()?.getWorkByLogicalAddress?.(roomThread)
    // A work stays bound to the session it opened on. After a part rollover the address still
    // finds the old work, and a note queued there never reaches the part the Bot speaks on now,
    // so only a work bound to that session can carry the hint.
    const roomSession = room.sessions?.[sender.id]
    // A finished work is closed for good: `receiveMessage` answers `archived` and marks the row
    // read at once, so a hint written there is never read again. Only a live work can carry it.
    const inRoom = roomWork !== undefined && roomSession !== undefined
      && roomWork.sessionId === roomSession && !TERMINAL_STATUSES.has(roomWork.status)
    const address = inRoom ? roomThread : foregroundAddress(sender.id)
    const session = inRoom ? room.sessions?.[sender.id] : rt.chatOf(sender.id)
    // A Bot speaking in the room right now is refused by `post_to_group`'s same-room guard, so
    // that way of asking is only offered where it can work.
    const ask = inRoom
      ? 'To ask a member for work, use delegate_work.'
      : 'To ask a member for work, use delegate_work, or post_to_group with intent "request".'
    void rt.deliver({
      fromId: sender.id,
      toId: sender.id,
      ...(session ? { sessionId: session } : {}),
      ...(address ? { logicalAddress: address } : {}),
      roomId: room.id,
      role: 'group-note',
      wake: false,
      recordExchange: false,
      idempotencyKey: `group-at:${room.id}:${sender.id}:${digestOf(text)}`,
      text: `Your post in "${room.name}" mentioned ${names.join(', ')} in the body, but @ in a group reply is display-only: it woke nobody. ${ask}`,
    }).catch(error => rt.warn('ds-bot: @-hint for %s in %s failed: %s', sender.name, room.name, error))
  }

  async function postToRoom(room, sender, text, extra = {}, files = []) {
    text = rt.redactGroupVault?.(rt.sessionOfRoom(room), text, { storage: true }) ?? text
    const { imOrigin, callerOrigin, called, externalInviteReply, ...postExtra } = extra
    const stopGen = roomStopGen.get(room.id) ?? 0
    const presented = presentedFiles(postExtra.presented)
    if (presented.length > 0) postExtra.presented = presented
    else delete postExtra.presented
    if (!postExtra.route && (postExtra.done || postExtra.stopped || postExtra.failed || postExtra.resumed)) {
      postExtra.route = postExtra.askedBy && !postExtra.quiet ? roomResult(postExtra.askedBy, postExtra.parentWorkId) : roomVisible()
    }
    if (!postExtra.route && postExtra.mentions && postExtra.quiet !== true) {
      const { speakers, ordered } = deps.openingCall(room, { ...postExtra, botId: sender.id, text })
      postExtra.route = speakers.length
        ? { ...roomCall(speakers.map(bot => bot.id)), ...(ordered ? { ordered: true } : {}) }
        : roomVisible()
    }
    if (!postExtra.route) postExtra.route = roomVisible()

    const postOrigin = imOrigin ?? callerOrigin
    const noticeOnly = postExtra.resumed === true || (postExtra.stopped === true && !postExtra.askedBy) || (postExtra.failed !== undefined && !postExtra.askedBy)
    const running = [...rt.roomProgress.values()].find(round => round.roomId === room.id
      && (noticeOnly
        ? !round.starting && (!round.abort?.signal.aborted || round.slots?.some(slot => slot.id === sender.id))
        : round.nudge !== undefined && !round.closed && !round.abort?.signal.aborted))
    const openingBotPost = postExtra.late !== true && postExtra.progress !== true && !noticeOnly

    if (running !== undefined) {
      const releasePendingPost = deps.enterPendingRoomPost(room.id)
      let loggedSeq
      let callOutcome
      try {
        if (openingBotPost) rt.taintRoomImOrigin?.(room.id, postOrigin)
        const { tainted } = openingBotPost
          ? applyIncomingOrigin(room, postOrigin, { excludeReportId: postExtra.reportId, wasWorking: true })
          : { tainted: false }
        if (postExtra.reportBack === true) {
          registerQueuedReport(room, sender, postExtra, { imOrigin, tainted: imOrigin !== undefined && tainted })
        }
        if (postExtra.failed !== undefined) {
          running.failed.push(sender.name)
        } else if (postExtra.resumed === true || postExtra.stopped === true || postExtra.done === true) {
          const kind = postExtra.done === true ? 'done' : postExtra.stopped === true ? 'stopped' : postExtra.again === true ? 'cut' : 'resumed'
          loggedSeq = deps.say(room, { who: sender.name, botId: sender.id, kind, text: '', ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }) })?.seq
        } else {
          const line = [text, ...files.map(fileLine)].filter(Boolean).join('\n')
          // The round must not go on as if the book had the line: draw only once it landed.
          // `record.seq` is the number this line took; it is the seq the caller reports, and it
          // is known even when the write later fails (which throws and reports nothing).
          const record = deps.appendLine(room, { who: sender.name, botId: sender.id, text: line, route: postExtra.route, ...(files.length > 0 ? { files } : {}), ...(postExtra.externalPost === true && Number.isInteger(postExtra.length) ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...(postExtra.claims === undefined ? {} : { claims: postExtra.claims }), ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }), ...(postExtra.duration === undefined ? {} : { duration: postExtra.duration }), ...(postExtra.late !== true && postExtra.progress !== true ? { openingPost: true } : {}) }, undefined, { externalPost: postExtra.externalPost === true, called })
          const write = lineWrites.get(deps.lineWriteKey(room, record.seq)) ?? rt.ledger.written?.(bookOf(room.id))
          try {
            await write
          } catch (error) {
            // The receipt was queued before this write; a line the book did not keep has no
            // delivery to report, so its receipt goes with it.
            if (postExtra.reportId !== undefined) dropRoomReport(postExtra.reportId)
            rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
            deps.sayUnsaved(room, error)
            throw error
          }
          deps.drawLine(room, record)
          loggedSeq = record.seq
          // The round can close while that write is awaited. `running` is the snapshot found
          // above, so a round that closed meanwhile still reads as open here: ask the live map.
          const live = deps.runningRound(room.id)
          // A stop and a natural close are not the same ending. A stopped round was ended on
          // purpose: the line is drawn and goes no further, because opening the next round here
          // would restart what the user just stopped.
          const aborted = running.abort?.signal.aborted === true || live?.abort?.signal.aborted === true
          if (!noticeOnly && aborted) {
            if (postExtra.resumeWorkId !== undefined && Number.isInteger(postExtra.throughSeq) && postExtra.throughSeq > 0) {
              deps.releaseSynthesisWake(postExtra.resumeWorkId, postExtra.throughSeq)
            }
            try {
              await rt.save()
            } catch (error) {
              // The line is on the book either way, so a failure to keep this state is not a
              // reason to post it again.
              const failure = error && typeof error === 'object' ? error : new Error(String(error))
              failure.delivered = true
              throw failure
            }
            // The round was stopped, so this post opens none. It also reports no seq: the
            // contract is that a returned seq names a delivery the caller may rely on, and this
            // line reached no round to be delivered by.
            return undefined
          }
          const deferExternalToNextRound = postExtra.externalPost === true
            && !isVisibleRoute(postExtra.route)
            && live !== undefined
            && (
              !deps.canRoundAdmitNewUserLine(live)
              || (laterPosts.get(room.id)?.length ?? 0) > 0
              || deps.hasBlockingPendingLedgerHead(room)
            )
          if (!noticeOnly && (running.closed || live === undefined || live !== running || live.closed === true || deferExternalToNextRound)) {
            // A post that would join a round that has ended belongs to the next one, which calls
            // its members at the line: one already closed cannot.
            await deps.holdForNextRound(room, [{
              ...postExtra,
              botId: sender.id,
              name: sender.name,
              text,
              ...(files.length > 0 ? { files } : {}),
              logged: record.seq,
            }])
            try {
              await rt.save()
            } catch (error) {
              // The line is on the book either way, so a failure to keep this state is not a
              // reason to post it again.
              const failure = error && typeof error === 'object' ? error : new Error(String(error))
              failure.delivered = true
              throw failure
            }
            return externalInviteReply ? { seq: record.seq } : undefined
          }
        }
        callOutcome = deps.callPost(room, running, sender, text, typeof loggedSeq === 'number' ? { ...postExtra, logged: loggedSeq } : postExtra)
        if (callOutcome === 'closed' && !isVisibleRoute(postExtra.route)) {
          const aborted = running.abort?.signal.aborted === true || deps.runningRound(room.id)?.abort?.signal.aborted === true
          if (aborted) {
            if (postExtra.resumeWorkId !== undefined && Number.isInteger(postExtra.throughSeq) && postExtra.throughSeq > 0) {
              deps.releaseSynthesisWake(postExtra.resumeWorkId, postExtra.throughSeq)
            }
          } else {
            const queuedPost = {
              ...postExtra,
              botId: sender.id,
              name: sender.name,
              text,
              ...(typeof loggedSeq === 'number' ? { logged: loggedSeq } : {}),
              ...(files.length > 0 ? { files } : {}),
            }
            await deps.holdForNextRound(room, [queuedPost])
          }
        }
        settleQueuedReportInRound(room, postExtra)
      } finally {
        releasePendingPost()
      }
      try {
        await rt.save()
      } catch (error) {
        // The members have the line by now, so a caller that reads this as "nothing landed"
        // would post it a second time.
        const failure = error && typeof error === 'object' ? error : new Error(String(error))
        failure.delivered = true
        throw failure
      }
      const outcome = {
        ...(callOutcome === 'cycle' ? { cycle: true } : callOutcome === 'duplicate' ? { duplicate: true } : {}),
        ...(typeof loggedSeq === 'number' ? { seq: loggedSeq } : {}),
      }
      return Object.keys(outcome).length > 0 ? outcome : undefined
    }

    // Pure `visible` (zero-wake) post when no round is running and the room already has an
    // anchor: write directly to the group ledger without waking the group Session.
    const hasAnchor = typeof rt.ledger.hasAnchor === 'function'
      ? rt.ledger.hasAnchor(bookOf(room.id))
      : rt.ledger.records(bookOf(room.id)).some(record => record.event === 'anchor')
    if (hasAnchor && isVisibleRoute(postExtra.route) && postExtra.reportBack !== true && postExtra.late !== true && !noticeOnly && postExtra.done !== true && postExtra.stopped !== true && postExtra.failed === undefined) {
      const line = [text, ...files.map(fileLine)].filter(Boolean).join('\n')
      // Nobody waits on this path, so the line is drawn only once the book has it; a refusal
      // tells the room and stays out of the rows (see rowsView).
      const record = deps.appendLine(room, {
        who: sender.name,
        botId: sender.id,
        text: line,
        route: roomVisible(),
        ...(files.length > 0 ? { files } : {}),
        ...(presented.length > 0 ? { presented } : {}),
        ...(postExtra.claims === undefined ? {} : { claims: postExtra.claims }),
        ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }),
      }, undefined, { externalPost: postExtra.externalPost === true, called })
      try {
        // `written` is part of the ledger contract; only a partial test facade can lack it.
        await rt.ledger.written?.(bookOf(room.id))
      } catch (error) {
        rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
        deps.sayUnsaved(room, error)
        return undefined
      }
      deps.drawLine(room, record)
      try {
        await rt.save()
      } catch (error) {
        // The line is on the book and in the room, so a caller that reads this as "nothing
        // landed" would post it a second time.
        const failure = error && typeof error === 'object' ? error : new Error(String(error))
        failure.delivered = true
        throw failure
      }
      return typeof record?.seq === 'number' ? { seq: record.seq } : undefined
    }

    const agent = await rt.resolveAgent(rt.sessionOfRoom(room))
    const exchangeId = randomUUID()

    // Cold-round admission dedup (#2551, both directions): the post will queue for a round
    // that does not exist yet, so the round-time dedup ran too late — `delegate_work`'s
    // receipt was already persisted as "Its result returns in the group", a promise nothing
    // kept when the mention turned out a duplicate, and a `request_id` replay repeated it.
    // The scan runs NOW, inside admission: duplicate speakers are fixed for this post
    // (`dedupAdmitted`/`dedupDuplicateIds` travel with it and the round never re-scans or
    // re-merges), their content merges into the existing executions exactly once, and the
    // entry caller learns synchronously whether the post woke anybody at all.
    let coldDuplicate = false
    if (!noticeOnly) {
      const opening = deps.openingCall(room, { ...postExtra, botId: sender.id, name: sender.name, text })
      if ((opening.kind === 'call' || opening.kind === 'invite') && opening.speakers.length > 0) {
        const deduped = deps.dedupeInviteSpeakers(room, sender.id, opening.speakers, text, { excludeExchangeId: exchangeId, fullText: postExtra.fullText, files })
        if (deduped.duplicates.length > 0) {
          postExtra.dedupAdmitted = true
          postExtra.dedupDuplicateIds = deduped.duplicates.map(item => item.peer?.id).filter(Boolean)
          coldDuplicate = deduped.speakers.length === 0
        }
      }
    }

    const tracksRelay = externalInviteReply === true || postExtra.reportBack === true
      || (!noticeOnly && (text !== '' || files.length > 0 || presented.length > 0 || deps.openingSpeakers(room, { ...postExtra, botId: sender.id, name: sender.name, text }).length > 0))
    const snapshot = openingBotPost ? snapshotOriginState(room.id) : undefined
    const originUpdate = openingBotPost
      ? applyIncomingOrigin(room, postOrigin, { excludeReportId: postExtra.reportId })
      : { tainted: false, version: undefined }
    if (postExtra.reportBack === true) {
      registerQueuedReport(room, sender, postExtra, { imOrigin, tainted: imOrigin !== undefined && originUpdate.tainted })
    }
    const tracksChildParent = !coldDuplicate && typeof postExtra.parentWorkId === 'string' && postExtra.parentWorkId !== '' && isCallRoute(postExtra.route)
    if (tracksChildParent) deps.notePendingChildRelay(postExtra.parentWorkId, exchangeId)
    if (tracksRelay) noteRoomRelayQueued(room.id, exchangeId, postExtra.reportId)
    let enqueued = false
    try {
      if (externalInviteReply) {
        const record = deps.appendLine(room, {
          who: sender.name,
          botId: sender.id,
          exchangeId,
          text: [text, ...files.map(fileLine)].filter(Boolean).join('\n'),
          route: postExtra.route,
          ...(files.length > 0 ? { files } : {}),
          ...(presented.length > 0 ? { presented } : {}),
          ...(postExtra.claims === undefined ? {} : { claims: postExtra.claims }),
          ...(postExtra.changes === undefined ? {} : { changes: postExtra.changes }),
          ...(postExtra.duration === undefined ? {} : { duration: postExtra.duration }),
        }, undefined, { called })
        try {
          await lineWrites.get(deps.lineWriteKey(room, record.seq))
        } catch (error) {
          deps.sayUnsaved(room, error)
          throw error
        }
        deps.drawLine(room, record)
        if ((roomStopGen.get(room.id) ?? 0) !== stopGen || rt.roomOf(room.id) !== room) {
          roomRelayTaken(room.id, exchangeId)
          return undefined
        }
        postExtra.logged = record.seq
      }
      const msg = createUserMessage({
        content: [{ type: 'text', text: `[Group post from ${sender.name}]\n${text}` }, ...files.map(attachment => ({ type: 'file', attachment }))],
        source: { kind: SOURCE_KIND, form: 'relay', role: 'post', exchangeId, stopGen: roomStopGen.get(room.id) ?? 0, senderName: sender.name, senderSessionId: sender.id, roomId: room.id, ...(openingBotPost ? { openingPost: true } : {}), ...postExtra },
      })
      agent.followup(msg)
      enqueued = true
      await ctx.sessions.flush(agent.session)
    } catch (error) {
      let withdrawn = !enqueued
      if (!withdrawn && typeof agent.inbox?.remove === 'function') {
        rt.beginWithdrawingRelay?.(exchangeId)
        try {
          for (const lane of [agent.inbox.nextStep, agent.inbox.nextTurn]) {
            for (const item of Array.from(lane ?? [])) {
              if (item?.source?.exchangeId === exchangeId && agent.inbox.remove(item.id) === true) {
                withdrawn = true
              }
            }
          }
        } finally {
          rt.endWithdrawingRelay?.(exchangeId)
        }
      }
      if (withdrawn) {
        if (tracksChildParent) deps.clearPendingChildRelay(postExtra.parentWorkId, exchangeId)
        if (tracksRelay) roomRelayTaken(room.id, exchangeId)
        if (postExtra.reportId !== undefined) dropRoomReport(postExtra.reportId)
        if (snapshot !== undefined) restoreOriginState(room.id, snapshot, originUpdate.version)
        if (tracksRelay || postExtra.reportId !== undefined || snapshot !== undefined) {
          void settleRoomReports(room.id).catch(err => rt.warn('ds-bot: settling reports after withdrawn post failed: %s', err))
        }
      } else if (error && typeof error === 'object') {
        error.delivered = true
      }
      throw error
    }
    // The admission scan already knows the outcome: a fully duplicate post wakes nobody and
    // no result can ever come back from it, so the entry caller (and the request receipt it
    // persists) must say exactly that instead of the false promise "Its result returns in
    // the group" that a cold round used to write before dedup even ran.
    return coldDuplicate ? { duplicate: true } : externalInviteReply ? { seq: postExtra.logged } : undefined
  }

  async function lateRoomReply(sessionId, info, reply, { shown = false, toolCount = 0, turn, duration, steps = '' } = {}) {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info.roomId)
    const member = rt.botOf(owner?.botId)
    if (room === undefined || member === undefined || !room.members.includes(member.id)) {
      if (info?.exchangeId !== undefined) deps.finishLateRoomExchange(info.exchangeId)
      return
    }
    deps.finalizeLateTurnDelivery(info?.exchangeId)
    enterLate(room.id)
    let keepExplicit = false
    const externalInviteReply = externalInviteByExchange(info?.exchangeId) !== undefined
    try {
      // Held step narration publishes strictly BEFORE the final reply (#2731): the flush
      // is awaited here, so a ledger-gated step line is drawn (and relayed to IM/mobile)
      // before the answer exists, and a cold room enqueues the step's relay ahead of the
      // reply's instead of the other way around. A refused step write must not eat the
      // reply, so a failure is told and the turn goes on.
      if (steps !== '') {
        try {
          await postStep(sessionId, info, steps)
        } catch (error) {
          rt.warn('ds-bot: step lines of %s not posted before the reply: %s', member.name, error?.message ?? error)
        }
      }
      const text = stripOwnName(member.name, reply)
      const files = await deps.takePresented(room.id, member.id)
      const hasFiles = files.length > 0
      const delivered = hasFiles ? { presented: files } : {}
      const explicitCalls = deps.explicitCallsOf(info?.exchangeId)
      if (rt.state.questions[sessionId] !== undefined || rt.state.views[sessionId] !== undefined) {
        keepExplicit = true
        if (!isPass(text) || hasFiles) {
          await postToRoom(room, member, isPass(text) ? '' : text, { progress: true, quiet: true, route: roomVisible(), called: explicitCalls, ...delivered })
            .catch(error => rt.warn('ds-bot: question lead-in from %s failed: %s', member.name, error))
        }
        return
      }
      const workId = deps.activeWorkIdForSession(sessionId, info)
      const handle = writableDb()
      const hasBg = rt.hasSubagents?.(sessionId) === true || rt.hasRoomTasks?.(room.id, member.id) === true
      const hasChildrenAtEntry = deps.hasPendingChildWork(workId)
        || (workId !== undefined && (handle?.listWaits({ workId, status: 'open' }).length ?? 0) > 0)
      if (hasBg || hasChildrenAtEntry) {
        let progressSeq
        if (!isPass(text) || hasFiles) {
          const postedProgress = await postToRoom(room, member, isPass(text) ? '' : text, { progress: true, quiet: true, route: roomVisible(), called: explicitCalls, ...delivered })
            .catch(error => { rt.warn('ds-bot: background progress from %s failed: %s', member.name, error); return undefined })
          progressSeq = typeof postedProgress?.seq === 'number' ? postedProgress.seq : undefined
        }
        if (hasBg || workId === undefined || handle === null) return
        // Re-read SQLite AFTER `await postToRoom` (no TOCTOU): a fast child may have closed its wait
        // and written unread `result` rows during the await window.
        const latestAfterProgress = handle.getWork(workId)
        if (!latestAfterProgress || TERMINAL_STATUSES.has(latestAfterProgress.status) || deps.isHeldRoomStatus(latestAfterProgress.status)) {
          return
        }
        const stillHasChildren = deps.hasPendingChildWork(workId) || handle.listWaits({ workId, status: 'open' }).length > 0
        if (stillHasChildren) {
          deps.noteTurnEndParked(workId, {
            outcome: (!isPass(text) || hasFiles) ? 'done' : 'stopped',
            text: isPass(text) ? '' : text,
            ...(progressSeq !== undefined ? { seq: progressSeq } : {}),
            worked: toolCount > 0,
          })
          handle.parkWaiting(workId)
          return
        }
        const answer = deps.resumeRoomClarificationAnswer(workId)
        if (answer !== undefined) {
          await answer
          return
        }
        const unreadAfterProgress = deps.unreadChildResultsOf(workId)
        if (unreadAfterProgress.length > 0) {
          await deps.resumeParentWithUnreadResults(room, member, latestAfterProgress, { unreadResults: unreadAfterProgress })
          return
        }
        await deps.settleRoomCallWork(room, workId, (!isPass(text) || hasFiles) ? 'done' : 'stopped', {
          member,
          text: isPass(text) ? '' : text,
          ...(progressSeq !== undefined ? { seq: progressSeq } : {}),
          worked: toolCount > 0,
        })
        return
      }
      // Perform all async reads BEFORE entering the synchronous SQLite decision + settlement critical section.
      const session = await rt.resolveAgent(sessionId).then(agent => agent?.session, () => undefined)
      const claims = isPass(text) ? undefined : deps.claimsOf(session, text, toolCount > 0, (explicitCalls?.size ?? 0) > 0)
      const changes = await rt.turnChanges?.(sessionId, turn)

      // Zero-await synchronous critical section: re-read SQLite work status, open waits, and unread child results
      // right before deciding whether to park, resume synthesis, or settle `done`.
      const work = workId !== undefined ? (handle?.getWork(workId) ?? deps.getRoomWork(workId)) : undefined
      if (work !== undefined && (TERMINAL_STATUSES.has(work.status) || deps.isHeldRoomStatus(work.status))) {
        return
      }
      const pendingNow = workId !== undefined
        && (deps.hasPendingChildWork(workId) || (handle?.listWaits({ workId, status: 'open' }).length ?? 0) > 0)
      const unreadNow = (workId !== undefined && !pendingNow) ? deps.unreadChildResultsOf(workId) : []
      const answer = work !== undefined && !pendingNow ? deps.roomClarification(workId, 'answer') : undefined
      if (work !== undefined && (pendingNow || unreadNow.length > 0 || answer !== undefined)) {
        let parkedSeq
        if (!isPass(text) || hasFiles) {
          // Draw only once the book kept the line; a refusal tells the room and stops the turn.
          const record = deps.appendLine(room, {
            who: member.name,
            botId: member.id,
            text: isPass(text) ? '' : text,
            route: roomVisible(),
            ...(hasFiles ? { presented: files } : {}),
            ...(claims === undefined ? {} : { claims }),
            ...(changes === undefined ? {} : { changes }),
          }, undefined, { called: explicitCalls })
          try {
            await rt.ledger.written?.(bookOf(room.id))
          } catch (error) {
            // The line is not on the book, but the turn is over either way: whatever this reply
            // was going to advance must still happen, or a work is left with no one to wake it.
            // The state is read again here because the refused write is an await: a child may
            // have settled, or a wait closed, while this reply was in flight.
            try {
              const afterFailure = handle?.getWork(workId)
              if (afterFailure !== undefined && !TERMINAL_STATUSES.has(afterFailure.status) && !deps.isHeldRoomStatus(afterFailure.status)) {
                // One of the two ways forward, never both: if something is still pending the
                // work parks, and `resumeParentWithUnreadResults` re-reads the work and refuses
                // to resume while an open wait exists, so the arms cannot both fire.
                const pendingAfter = deps.hasPendingChildWork(workId)
                  || (handle?.listWaits({ workId, status: 'open' }).length ?? 0) > 0
                if (pendingAfter) {
                  // Same order as the success path: record that this turn ended before parking,
                  // so `releaseOrphanedCallerWork` is allowed to release the parent once a queued
                  // relay resolves empty. Without the note it returns at its first line and the
                  // parent waits forever. The refused line has no seq, so none is passed.
                  deps.noteTurnEndParked(workId, {
                    outcome: (!isPass(text) || hasFiles) ? 'done' : 'stopped',
                    text: isPass(text) ? '' : text,
                    worked: toolCount > 0,
                  })
                  handle?.parkWaiting?.(workId)
                }
                await rt.save()
                // It re-reads the work and its unread results itself, so the state read before
                // the refused write is never what decides this.
                if (!pendingAfter) await deps.resumeParentWithUnreadResults(room, member, afterFailure)
              }
            } catch (stateError) {
              rt.warn('ds-bot: advancing %s after a refused line in %s failed: %s', workId, room.name, stateError?.message ?? stateError)
            }
            rt.warn('ds-bot: a line said in %s was not saved: %s', room.name, error?.message ?? error)
            deps.sayUnsaved(room, error)
            throw error
          }
          deps.drawLine(room, record)
          parkedSeq = record.seq
        }
        if (answer !== undefined) {
          await deps.resumeRoomClarificationAnswer(workId)
        } else if (pendingNow) {
          deps.noteTurnEndParked(workId, {
            outcome: (!isPass(text) || hasFiles) ? 'done' : 'stopped',
            text: isPass(text) ? '' : text,
            ...(parkedSeq !== undefined ? { seq: parkedSeq } : {}),
            worked: toolCount > 0,
          })
          handle?.parkWaiting?.(workId)
          await rt.save()
          // Only recover if a child settled during `rt.save()` without an already-claimed
          // synthesis wake (idempotently gated inside `resumeParentWithUnreadResults`).
          const afterSave = handle?.getWork(workId)
          if (afterSave && !TERMINAL_STATUSES.has(afterSave.status) && !deps.isHeldRoomStatus(afterSave.status)
            && !deps.hasPendingChildWork(workId) && (handle?.listWaits({ workId, status: 'open' }).length ?? 0) === 0) {
            await deps.resumeParentWithUnreadResults(room, member, afterSave)
          }
        } else {
          await rt.save()
          await deps.resumeParentWithUnreadResults(room, member, work)
        }
        return
      }

      const askedBy = info.role === 'room' ? info.askedBy : (info.askedBy ?? work?.meta?.callerBotId)
      if (askedBy === room.admin && (!isPass(text) || shown || hasFiles)) rt.goalTaskReported?.(room.id, member.id)
      if (workId !== undefined && work !== undefined) {
        let postedSeq
        if (!isPass(text) || hasFiles) {
          const line = deps.say(room, {
            who: member.name,
            botId: member.id,
            text: isPass(text) ? '' : text,
            route: classifyBotGroupSpeech({ resultRef: info.resultRef, activeCallId: workId, askedBy }),
            ...(hasFiles ? { presented: files } : {}),
            ...(claims === undefined ? {} : { claims }),
            ...(changes === undefined ? {} : { changes }),
            ...(duration === undefined ? {} : { duration }),
          }, undefined, { called: explicitCalls })
          postedSeq = line.seq
        } else if (changes !== undefined) {
          const line = deps.say(room, { who: member.name, botId: member.id, kind: 'done', text: '', changes })
          postedSeq = line.seq
        }
        if (!isPass(text) || shown || hasFiles) {
          const prog = deps.checkProgressStagnation(room, workId, {
            callerId: askedBy,
            calleeId: member.id,
            worked: toolCount > 0,
            text,
            changes,
          })
          if (prog.paused) {
            await rt.save()
            return
          }
        }
        const outcome = (!isPass(text) || shown || hasFiles || changes !== undefined) ? 'done' : 'stopped'
        // No `await` has occurred since re-reading `work` above; `settleRoomCallWork` commits SQLite
        // synchronously before its first `await`.
        await deps.settleRoomCallWork(room, workId, outcome, {
          member,
          text: isPass(text) ? '' : text,
          seq: postedSeq,
          worked: toolCount > 0,
        })
        deps.finishExternalInviteExchange(info?.exchangeId, outcome, postedSeq)
        if (postedSeq !== undefined) await rt.save()
      } else if (!isPass(text) || hasFiles || (externalInviteReply && changes !== undefined)) {
        const posted = await postToRoom(room, member, isPass(text) ? '' : text, {
          late: true,
          externalInviteReply,
          called: explicitCalls,
          route: askedBy ? roomResult(askedBy) : roomVisible(),
          ...(askedBy ? { askedBy } : {}),
          ...delivered,
          ...(claims === undefined ? {} : { claims }),
          ...(changes === undefined ? {} : { changes }),
          ...(duration === undefined ? {} : { duration }),
        })
        deps.finishExternalInviteExchange(info?.exchangeId, 'done', posted?.seq)
      } else if (changes !== undefined) {
        await postToRoom(room, member, '', {
          late: true,
          done: true,
          quiet: true,
          route: roomVisible(),
          changes,
        })
      } else if (externalInviteReply) {
        deps.finishExternalInviteExchange(info.exchangeId, 'done')
      }
    } catch (error) {
      deps.finishExternalInviteExchange(info?.exchangeId, 'failed')
      throw error
    } finally {
      // The true end of a turn that outlived its round's view (work grace / busy steering):
      // the invites it snapshotted retire exactly now, never before.
      if (info?.exchangeId !== undefined) deps.finishLateRoomExchange(info.exchangeId)
      if (!keepExplicit && info?.exchangeId !== undefined) explicitCallsByExchange.delete(info.exchangeId)
      leaveLate(room.id)
      void settleRoomReports(room.id).catch(error => rt.warn('ds-bot: settling reports in %s failed: %s', room.name, error))
    }
  }

  const memberIn = (sessionId, info) => {
    const owner = rt.groupOwners.get(sessionId)
    const room = rt.roomOf(owner?.roomId ?? info?.roomId)
    const member = rt.botOf(owner?.botId)
    return room !== undefined && member !== undefined && room.members.includes(member.id) ? { room, member } : undefined
  }

  const rt_callsRoomMember = () => false

  async function postStep(sessionId, info, text) {
    const waiter = info?.role === 'room' ? rt.roomWaiters.get(info.exchangeId) : undefined
    if (waiter !== undefined) return waiter.say(text)
    const { room, member } = memberIn(sessionId, info) ?? {}
    if (room === undefined) return
    deps.ensureRoomLog(room)
    const called = deps.explicitCallsOf(info?.exchangeId)
    const running = [...rt.roomProgress.values()].find(round => round.roomId === room.id)
    if (running !== undefined) {
      deps.postInRound(room, member, text, undefined, undefined, undefined, roomVisible(), [], called)
      return
    }
    await postToRoom(room, member, text, { progress: true, quiet: true, route: roomVisible(), called })
  }

  const forgetHeldSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    held.delete(sessionId)
  }

  const effect_2 = () => () => {
    for (const entry of held.values()) clearTimeout(entry.timer)
    held.clear()
  }

  const stepKey = (sessionId, info, local) => local && info?.exchangeId !== undefined
    ? `local:${info.exchangeId}`
    : `${info?.exchangeId ?? ''}:${rt.live?.get(sessionId)?.turn ?? ''}`

  const withoutRetryEchoes = (parts, echoes, keyOf) => echoes === undefined ? parts
    : parts.filter(part => {
      if (echoes.next?.length === 0) return true
      const key = keyOf(part)
      if (isPass(key)) return true
      const next = []
      if (echoes.next === undefined) {
        for (const [index, line] of echoes.lines.entries()) {
          if (line === key) next.push(index + 1)
        }
      } else {
        for (const index of echoes.next) {
          if (echoes.lines[index] === key) next.push(index + 1)
        }
      }
      echoes.next = next
      if (next.length > 0) echoes.last = key
      return next.length === 0
    })

  const rt_withoutLocalRoomRetryEchoes = (sessionId, info, parts) => {
    if (info?.retried !== true) return parts
    const member = memberIn(sessionId, info)?.member
    if (member === undefined) return parts
    const entry = held.get(sessionId)
    const echoes = entry?.key === stepKey(sessionId, info, true) ? entry.retryEchoes : undefined
    // Echo comparison must match what roomStepText publishes: reasoning stripped first,
    // then the own-name prefix — a retried line whose reasoning copy differs still echoes.
    return withoutRetryEchoes(parts, echoes, part => stripOwnName(member.name, stripReasoning(part)))
  }

  const flushSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return undefined
    clearTimeout(entry.timer)
    entry.timer = undefined
    if (entry.lines.length === 0) return undefined
    entry.last = Date.now()
    const text = entry.lines.splice(0).join('\n\n')
    entry.posted = text
    return postStep(sessionId, entry.info, text)
  }

  const rt_roomStepText = async (sessionId, info, raw, first, { local = false } = {}) => {
    const { room, member } = memberIn(sessionId, info) ?? {}
    if (room === undefined) return
    // Reasoning markup comes off before the own-name prefix: a line that opens with a
    // <think> span still has its `Name:` stripped once the span is gone, and the pass
    // check never sees markup a gateway inlined around it.
    const parts = (Array.isArray(raw) ? raw : [raw]).map(part => stripOwnName(member.name, stripReasoning(part))).filter(text => !isPass(text))
    if (parts.length === 0) return
    const entry = held.get(sessionId) ?? { last: 0, lines: [] }
    held.set(sessionId, entry)
    const key = stepKey(sessionId, info, local)
    if (entry.key !== key) {
      entry.key = key
      entry.lastLine = undefined
      entry.posted = undefined
      entry.retryEchoes = undefined
    }
    entry.info = info
    const lines = !local ? parts.filter(part => part !== entry.lastLine)
      : withoutRetryEchoes(parts, info?.retried === true ? entry.retryEchoes : undefined, part => part)
    if (lines.length === 0) return
    if (local && info?.retried !== true) {
      const echoes = entry.retryEchoes ??= { lines: [] }
      echoes.lines.push(...lines)
    }
    entry.lastLine = lines.at(-1)
    entry.lines.push(...lines)
    if ((first && info?.role === 'room') || Date.now() - entry.last >= ROOM_STEP_GAP_MS) return flushSteps(sessionId)
    entry.timer ??= setTimeout(() => void flushSteps(sessionId)?.catch(error => rt.warn('ds-bot: step lines from %s not posted: %s', member.name, error)), entry.last + ROOM_STEP_GAP_MS - Date.now())
  }

  const rt_takeRoomSteps = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return ''
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.last = Date.now()
    return entry.lines.splice(0).join('\n\n')
  }

  const rt_withRoomSteps = (sessionId, lines, reply, { local = false, info, lastTextBlock } = {}) => {
    const entry = held.get(sessionId)
    const member = memberIn(sessionId, info)?.member
    const replay = local && info?.retried === true && entry?.key === stepKey(sessionId, info, true) ? entry.retryEchoes : undefined
    if (reply === '' && replay?.next?.length > 0 && replay.last !== entry.lastLine && lastTextBlock !== undefined) {
      if (member !== undefined && !isPass(stripOwnName(member.name, stripReasoning(lastTextBlock)))) reply = replay.last
    }
    // The dedupe comparisons below run against `lines`/`lastLine`/`posted`, which
    // roomStepText already normalized with stripReasoning + stripOwnName — the reply
    // must be normalized the same way or a `Name:` echo never compares equal (#2731).
    const raw = stripReasoning(typeof reply === 'string' ? reply : '')
    const text = member !== undefined ? stripOwnName(member.name, raw) : raw
    // A reply that is exactly one narration line still held in the buffer is no repeat
    // at all — it simply never went out. It publishes as the final reply (with the
    // reply's route, claims and wakes), and only the earlier narration is steps.
    let steps = lines
    let final = text
    if (!local && text !== '' && lines !== '') {
      if (text === lines) {
        steps = ''
      } else if (lines.endsWith(`\n\n${text}`)) {
        steps = lines.slice(0, lines.length - text.length - 2)
      }
    }
    // Only the most recent line counts as a repeat: a reply echoing an older step while
    // newer narration intervened is a deliberate conclusion and stays visible. `posted`
    // only matches with an empty buffer — the buffer's own tail was promoted above.
    const repeated = !local && text !== '' && steps === lines
      && (text === entry?.lastLine || (lines === '' && text === entry?.posted))
    if (entry !== undefined) {
      entry.lastLine = undefined
      entry.posted = undefined
      if (entry.timer === undefined && entry.lines.length === 0) held.delete(sessionId)
    }
    return { steps, reply: repeated ? '' : final }
  }

  const rt_postRoomStep = (sessionId, info, text) => postStep(sessionId, info, text)

  const rt_dropRoomStepEcho = (sessionId) => {
    const entry = held.get(sessionId)
    if (entry === undefined) return
    clearTimeout(entry.timer)
    entry.timer = undefined
    entry.lines.length = 0
    entry.lastLine = undefined
    entry.posted = undefined
    held.delete(sessionId)
  }

  return {
    unwokenNames,
    hintUnwokenMentions,
    postToRoom,
    lateRoomReply,
    memberIn,
    rt_callsRoomMember,
    postStep,
    forgetHeldSteps,
    effect_2,
    stepKey,
    withoutRetryEchoes,
    rt_withoutLocalRoomRetryEchoes,
    flushSteps,
    rt_roomStepText,
    rt_takeRoomSteps,
    rt_withRoomSteps,
    rt_postRoomStep,
    rt_dropRoomStepEcho,
  }
}
