import { isConsecutiveRecoverableCode } from '../../shared/failure-recovery.js'
import { INPUT_CONTENT_BLOCKED, normalizeFailureCode, REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID } from '../overload.js'
import { isCorruptSessionError } from '../session-log-repair.js'
import { isMissingSessionError, threadCurrentOfPart, threadOfPart } from '../threads.js'
import {
  OVERFLOW,
  PART_SWITCH_FAILED_CODE,
  findMalformedToolHistory,
  isOrphanToolUseError,
} from './helpers.js'

export function createPartsRecovery({ rt, ps, deps = {} }) {
  const { ctx, state } = rt
  const {
    autoSwitchChains,
    condensedUnmeasured,
    contextRuntime,
    cutOffs,
    deferredPrune,
    deferredSwitch,
    engineRetry,
    engineWakes,
    folderRetry,
    freshParts,
    groupNewPartLocks,
    handoffClaimedTargets,
    hardPreStepBackoff,
    inFlightRouteEpoch,
    midTurnCondensed,
    noteFailures,
    recoveringMissing,
    rescued,
    roomRetry,
    switchFailures,
    switches,
    tails,
    toolHistoryRecovered,
  } = ps

  const releaseVolatilePartRuntime = (sessionId) => {
    if (typeof sessionId !== 'string' || sessionId === '') return undefined
    rt.forgetCacheAffinity?.(sessionId)
    inFlightRouteEpoch.delete(sessionId)
    handoffClaimedTargets.delete(sessionId)
    hardPreStepBackoff.delete(sessionId)
    deps.clearTailState(sessionId)
    clearTimeout(engineWakes.get(sessionId))
    engineWakes.delete(sessionId)
    return rt.closeLocalAgentSession?.(sessionId, 'session unloaded')
  }

  const forgetSessionPartsPermanently = (sessionId, { keepLocalAgentBinding = false } = {}) => {
    if (typeof sessionId !== 'string' || sessionId === '') return
    contextRuntime.forget(sessionId)
    rt.forgetCacheAffinity?.(sessionId)
    // Only permanent Bot/task retirements or full Agent disposal delete the persisted CLI
    // thread binding; restorable archives (e.g. Classic chats or deleted non-private Bots/rooms)
    // close the live CLI process without dropping the saved binding so restore keeps continuity.
    let cliClose
    if (keepLocalAgentBinding) {
      cliClose = rt.closeLocalAgentSession?.(sessionId, 'session archived')
    } else {
      cliClose = rt.closeLocalAgentSession?.(sessionId, 'session forgotten')
      rt.forgetLocalAgentSession?.(sessionId)
    }
    rt.forgetChatIndexSession?.(sessionId)
    condensedUnmeasured.delete(sessionId)
    inFlightRouteEpoch.delete(sessionId)
    handoffClaimedTargets.delete(sessionId)
    cutOffs.delete(sessionId)
    rescued.delete(sessionId)
    toolHistoryRecovered.delete(sessionId)
    freshParts.delete(sessionId)
    deps.clearTailState(sessionId)
    noteFailures.delete(sessionId)
    roomRetry.delete(sessionId)
    hardPreStepBackoff.delete(sessionId)
    midTurnCondensed.delete(sessionId)
    deferredSwitch.delete(sessionId)
    deferredPrune.delete(sessionId)
    folderRetry.delete(sessionId)
    engineRetry.delete(sessionId)
    clearTimeout(engineWakes.get(sessionId))
    engineWakes.delete(sessionId)
    autoSwitchChains.delete(sessionId)
    switchFailures.delete(sessionId)
    return cliClose
  }

  const forgetSessionParts = forgetSessionPartsPermanently

  async function recoverNewPart(botId, sessionId, { manual = false, clean = false } = {}) {
    await rt.load()
    if (deps.readOnly()) throw new Error('DS Bot is read-only in this window')
    const bot = rt.botOf(botId)
    if (bot === undefined) throw new Error('Unknown Bot')
    const targetId = sessionId ?? rt.chatOf(bot.id)
    const place = deps.placeOf(targetId)
    const isCurrent = () => place?.botId === bot.id && deps.threadTargetOf(targetId, place) === targetId
    if (!isCurrent()) throw new Error('Unknown conversation part')
    if (switches.has(targetId)) throw new Error('This conversation is already moving to a new part')
    const blockedRoomSeq = place.roomId !== undefined ? rt.roomOf(place.roomId)?.seq : undefined
    const agent = await rt.resolveAgent(targetId)
    if (!deps.isAgentIdle(agent)) throw new Error('Wait for the current turn to finish before starting a new part')
    const end = deps.lastTurnEnd(agent)
    const reason = end?.data?.reason
    const lastFailure = reason?.kind === 'error' ? (reason.error ?? reason.failure) : undefined
    const recorded = bot.failures?.[targetId]
    const normalizedLast = lastFailure === undefined ? undefined : normalizeFailureCode(lastFailure)
    const canUseRecorded = end === undefined || reason?.kind === 'error'
    const contentBlocked = normalizedLast === INPUT_CONTENT_BLOCKED
      || (end === undefined && normalizeFailureCode(recorded) === INPUT_CONTENT_BLOCKED)
    const overflow = !contentBlocked
      && ((canUseRecorded && (recorded?.code === OVERFLOW || recorded?.code === REQUEST_TOO_LARGE)) || await deps.overflowed(agent, lastFailure))
    const toolHistoryBroken = !contentBlocked && !overflow && (
      normalizedLast === TOOL_HISTORY_INVALID
      || (canUseRecorded && recorded?.code === TOOL_HISTORY_INVALID)
      || isOrphanToolUseError(lastFailure)
      || isOrphanToolUseError(recorded)
      || (!deps.localPart(agent.session) && typeof agent.session?.deriveMessages === 'function' && findMalformedToolHistory(agent.session.deriveMessages()) !== undefined)
    )
    const room = place.roomId === undefined ? undefined : rt.roomOf(place.roomId)
    const manualAllowed = manual === true && (
      (place.roomId === undefined
        && threadOfPart(bot, targetId)?.thread === 'current'
        && targetId === rt.chatOf(bot.id))
      || (room !== undefined
        && room.members.includes(bot.id)
        && room.sessions?.[bot.id] === targetId)
    )
    const repeatedFailure = !contentBlocked && !overflow && !toolHistoryBroken
      && canUseRecorded
      && (recorded?.consecutive ?? 0) >= 2
      && isConsecutiveRecoverableCode(recorded?.code, recorded?.status)
    if (!manualAllowed && !contentBlocked && !overflow && !toolHistoryBroken && !repeatedFailure) {
      throw new Error('This conversation does not need a recovery switch')
    }
    if (!isCurrent()) throw new Error('Unknown conversation part')
    const manualClean = (manualAllowed && clean === true)
      || (!contentBlocked && (
        (repeatedFailure && !overflow && !toolHistoryBroken)
        || (manualAllowed && !overflow && !toolHistoryBroken)
      ))
    const samePartStalled = deps.isSamePartStalledSwitch(targetId)
    const hasQueuedGroupInput = place.roomId !== undefined
      && !samePartStalled
      && ((agent.inbox?.nextStep?.length ?? 0) > 0 || (agent.inbox?.nextTurn?.length ?? 0) > 0)
    if (manualClean) {
      const signals = deps.activeWorkSignals(agent)
      if (manualAllowed && place.roomId === undefined && signals.hasDelegatedWorkWait
        && signals.reasons.length === 1 && signals.reasons[0] === 'waiting-work') {
        throw new Error('Wait for the delegated work to finish before starting a new part')
      }
      if (signals.hasLiveActivity
        || (place.roomId !== undefined && rt.isRoomMemberActive?.(place.roomId, bot.id) === true)
        || hasQueuedGroupInput) {
        throw new Error('Wait for the current turn to finish before starting a new part')
      }
    }
    const hadStalledSwitch = deps.isStalledSwitchingEntry(targetId)
    const moved = manualClean
      ? await deps.startSwitch(agent, { hard: true, idle: true, manualClean: true, allowStalled: true, bare: true, resume: false })
      : contentBlocked
        ? await deps.startSwitch(agent, { hard: true, idle: true, contentBlocked: true, blockedRoomSeq, allowStalled: true, bare: true, resume: false })
        : await deps.startSwitch(agent, { hard: true, idle: true, overflow, contentBlocked, toolHistoryRepair: toolHistoryBroken, allowStalled: true, bare: !toolHistoryBroken, resume: false })
    if (moved !== true) throw new Error('Could not start a new part right now')
    if (bot.failures?.[targetId] !== undefined) {
      delete bot.failures[targetId]
      if (Object.keys(bot.failures).length === 0) delete bot.failures
      await rt.save()
    }
    if (place.roomId !== undefined) {
      await rt.reconcileWedgedRoomWorks?.(place.roomId, bot.id)?.catch?.(() => {})
    }
    if (hadStalledSwitch) rt.reconcileScheduler?.({ reason: 'part_switched' })
    const nextId = place.roomId === undefined ? (threadCurrentOfPart(bot, targetId) ?? rt.chatOf(bot.id)) : rt.roomOf(place.roomId)?.sessions?.[bot.id]
    return { sessionId: nextId }
  }

  const isGroupNewPartActive = (roomId, botId) => groupNewPartLocks.has(`${roomId}:${botId}`)

  const waitForGroupNewPart = async (roomId, botId) => {
    const lockKey = `${roomId}:${botId}`
    while (groupNewPartLocks.has(lockKey)) {
      await groupNewPartLocks.get(lockKey)
    }
  }

  const isLostGroupSessionError = error => isMissingSessionError(error)
    || error?.code === 'SESSION_QUERY_CORRUPT_SESSION'
    || isCorruptSessionError(error)
    || rt.isCorruptSessionError?.(error) === true

  async function persistGroupNewPartMutation({ isStale, snapshot, apply }) {
    if (isStale()) return { committed: false, stale: true }
    let commitCalled = false
    let staleOnCommit = false
    const commit = () => {
      if (commitCalled) return
      commitCalled = true
      if (isStale()) {
        staleOnCommit = true
        return
      }
      apply()
    }
    try {
      // Always use `syncRename: true` so no async yield separates the final staleness check,
      // atomic rename on disk, and in-memory commit.
      await rt.save({
        required: true,
        syncRename: true,
        beforeCommit() {
          if (isStale()) throw Object.assign(new Error('Group member state changed before save'), { code: 'bot/stale' })
        },
        stage() {
          if (isStale()) throw Object.assign(new Error('Group member state changed before save'), { code: 'bot/stale' })
          const undo = snapshot()
          try {
            apply()
          } catch (error) {
            undo()
            throw error
          }
          return undo
        },
        commit,
      })
    } catch (error) {
      if (error?.code === 'bot/stale') return { committed: false, stale: true }
      throw error
    }
    if (!commitCalled) commit()
    if (staleOnCommit) {
      // Never swallow a failed corrective overwrite: disk already received the staged snapshot.
      await rt.save({ required: true, syncRename: true })
      return { committed: false, stale: true }
    }
    return { committed: true, stale: false }
  }

  async function recoverGroupNewPart(roomId, { botIds } = {}) {
    await rt.load()
    if (deps.readOnly()) throw Object.assign(new Error('DS Bot is read-only in this window'), { code: 'bot/read-only' })
    const room = rt.roomOf(roomId)
    if (room === undefined || rt.deletingRooms?.has(room.id)) {
      throw Object.assign(new Error('Unknown group chat'), { code: 'bot/not-found' })
    }
    rt.ensureRoomLog?.(room)
    const explicit = botIds !== undefined
    let targets
    if (explicit) {
      if (!Array.isArray(botIds) || botIds.length === 0) {
        throw Object.assign(new Error('Choose at least one group member'), { code: 'bot/invalid' })
      }
      const unique = []
      const seenIds = new Set()
      for (const raw of botIds) {
        const id = typeof raw === 'string' ? raw.trim() : ''
        if (id === '' || !room.members.includes(id) || rt.botOf(id) === undefined) {
          throw Object.assign(new Error('Unknown group member'), { code: 'bot/invalid' })
        }
        if (!seenIds.has(id)) {
          seenIds.add(id)
          unique.push(id)
        }
      }
      targets = unique
    } else {
      targets = room.members.filter(id => rt.botOf(id) !== undefined)
    }
    if (targets.length === 0) {
      throw Object.assign(new Error('This group has no members'), { code: 'bot/invalid' })
    }

    const targetNames = new Map(targets.map(id => [id, rt.botOf(id)?.name ?? id]))
    const switched = []
    const alreadyClean = []
    const skipped = []

    const memberGone = (botId) => rt.roomOf(room.id) !== room || rt.deletingRooms?.has(room.id) === true || !room.members.includes(botId) || rt.botOf(botId) === undefined

    for (const botId of targets) {
      const botName = rt.botOf(botId)?.name ?? targetNames.get(botId) ?? botId
      if (memberGone(botId)) {
        skipped.push({ botId, name: botName, reason: 'failed' })
        continue
      }
      const bot = rt.botOf(botId)
      const lockKey = `${room.id}:${botId}`
      if (groupNewPartLocks.has(lockKey)) {
        skipped.push({ botId, name: bot.name, reason: 'switching' })
        continue
      }
      let releaseLock
      const lockPromise = new Promise((resolve) => { releaseLock = resolve })
      groupNewPartLocks.set(lockKey, lockPromise)
      try {
        if (deps.readOnly()) {
          if (switched.length === 0 && alreadyClean.length === 0 && skipped.length === 0) {
            throw Object.assign(new Error('DS Bot is read-only in this window'), { code: 'bot/read-only' })
          }
          skipped.push({ botId, name: bot.name, reason: 'failed' })
          continue
        }
        const targetSid = room.sessions?.[botId]
        if (targetSid !== undefined && switches.has(targetSid)) {
          skipped.push({ botId, name: bot.name, reason: 'switching' })
          continue
        }
        if (rt.isRoomMemberActive?.(room.id, botId) === true) {
          skipped.push({ botId, name: bot.name, reason: 'busy' })
          continue
        }
        if (targetSid === undefined) {
          rt.ensureRoomLog?.(room)
          const roomSeq = Number.isSafeInteger(room.seq) ? room.seq : 0
          const hadSeen = room.seen != null && Object.hasOwn(room.seen, botId) && Number.isInteger(room.seen[botId])
          const hadFloor = room.cleanFloor != null && Object.hasOwn(room.cleanFloor, botId) && Number.isInteger(room.cleanFloor[botId])
          const currentAnchor = Math.max(hadSeen ? room.seen[botId] : -1, hadFloor ? room.cleanFloor[botId] : -1)
          const needsAdvance = roomSeq > 0 && currentAnchor < roomSeq
          if (needsAdvance || !hadSeen || !hadFloor) {
            const anchorSeq = roomSeq
            const outcome = await persistGroupNewPartMutation({
              isStale: () => deps.readOnly() || memberGone(botId) || room.sessions?.[botId] !== undefined || rt.isRoomMemberActive?.(room.id, botId) === true,
              snapshot: () => {
                const hadSeenObj = Object.hasOwn(room, 'seen')
                const prevSeenObj = room.seen
                const hadBotSeen = prevSeenObj != null && Object.hasOwn(prevSeenObj, botId)
                const prevBotSeen = prevSeenObj?.[botId]
                const hadFloorObj = Object.hasOwn(room, 'cleanFloor')
                const prevFloorObj = room.cleanFloor
                const hadBotFloor = prevFloorObj != null && Object.hasOwn(prevFloorObj, botId)
                const prevBotFloor = prevFloorObj?.[botId]
                return () => {
                  if (!hadSeenObj) delete room.seen
                  else {
                    room.seen = prevSeenObj
                    if (prevSeenObj != null) {
                      if (hadBotSeen) prevSeenObj[botId] = prevBotSeen
                      else delete prevSeenObj[botId]
                    }
                  }
                  if (!hadFloorObj) delete room.cleanFloor
                  else {
                    room.cleanFloor = prevFloorObj
                    if (prevFloorObj != null) {
                      if (hadBotFloor) prevFloorObj[botId] = prevBotFloor
                      else delete prevFloorObj[botId]
                    }
                  }
                }
              },
              apply: () => {
                room.seen ??= {}
                const liveSeen = Number.isInteger(room.seen[botId]) ? room.seen[botId] : 0
                room.seen[botId] = Math.max(liveSeen, anchorSeq)
                room.cleanFloor ??= {}
                const liveFloor = Number.isInteger(room.cleanFloor[botId]) ? room.cleanFloor[botId] : 0
                room.cleanFloor[botId] = Math.max(liveFloor, anchorSeq)
              },
            })
            if (!outcome.committed) {
              const reason = !memberGone(botId) && (rt.isRoomMemberActive?.(room.id, botId) === true || room.sessions?.[botId] !== undefined)
                ? 'busy'
                : 'failed'
              skipped.push({ botId, name: bot.name, reason })
              continue
            }
            if (needsAdvance) {
              switched.push({ botId, name: bot.name, sessionId: null, anchored: true })
            } else {
              alreadyClean.push({ botId, name: bot.name })
            }
          } else {
            alreadyClean.push({ botId, name: bot.name })
          }
          continue
        }
        let agent
        try {
          agent = await rt.resolveAgent(targetSid)
        } catch (error) {
          if (!isLostGroupSessionError(error)) throw error
          if (memberGone(botId) || room.sessions?.[botId] !== targetSid) {
            skipped.push({ botId, name: bot.name, reason: 'failed' })
            continue
          }
          if (switches.has(targetSid)) {
            skipped.push({ botId, name: bot.name, reason: 'switching' })
            continue
          }
          if (rt.isRoomMemberActive?.(room.id, botId) === true) {
            skipped.push({ botId, name: bot.name, reason: 'busy' })
            continue
          }
          rt.ensureRoomLog?.(room)
          const anchorSeq = Number.isSafeInteger(room.seq) ? room.seq : 0
          const isCorrupt = error?.code === 'SESSION_QUERY_CORRUPT_SESSION'
            || isCorruptSessionError(error)
            || rt.isCorruptSessionError?.(error) === true
          const retiredSegment = {
            sessionId: targetSid,
            endedAt: Date.now(),
            cleanPart: true,
            ...(isCorrupt ? { corrupt: true } : { missing: true }),
          }
          const outcome = await persistGroupNewPartMutation({
            isStale: () => deps.readOnly() || memberGone(botId) || room.sessions?.[botId] !== targetSid || switches.has(targetSid) || rt.isRoomMemberActive?.(room.id, botId) === true,
            snapshot: () => {
              const hadSessionsObj = Object.hasOwn(room, 'sessions')
              const prevSessionsObj = room.sessions
              const hadBotSession = prevSessionsObj != null && Object.hasOwn(prevSessionsObj, botId)
              const prevBotSession = prevSessionsObj?.[botId]
              const hadSegmentsObj = Object.hasOwn(room, 'segments')
              const prevSegmentsObj = room.segments
              const hadBotSegments = prevSegmentsObj != null && Object.hasOwn(prevSegmentsObj, botId)
              const prevBotSegments = prevSegmentsObj?.[botId]
              const prevBotSegmentsCopy = Array.isArray(prevBotSegments) ? [...prevBotSegments] : undefined
              const hadSeenObj = Object.hasOwn(room, 'seen')
              const prevSeenObj = room.seen
              const hadBotSeen = prevSeenObj != null && Object.hasOwn(prevSeenObj, botId)
              const prevBotSeen = prevSeenObj?.[botId]
              const hadFloorObj = Object.hasOwn(room, 'cleanFloor')
              const prevFloorObj = room.cleanFloor
              const hadBotFloor = prevFloorObj != null && Object.hasOwn(prevFloorObj, botId)
              const prevBotFloor = prevFloorObj?.[botId]
              const hadFailuresObj = Object.hasOwn(bot, 'failures')
              const prevFailuresObj = bot.failures
              const hadSidFailure = prevFailuresObj != null && Object.hasOwn(prevFailuresObj, targetSid)
              const prevSidFailure = prevFailuresObj?.[targetSid]
              const hadBlocked = Object.hasOwn(bot, 'blocked')
              const prevBlocked = bot.blocked
              const hadSwitching = Object.hasOwn(state.switching, targetSid)
              const prevSwitching = state.switching[targetSid]
              return () => {
                if (!hadSessionsObj) delete room.sessions
                else {
                  room.sessions = prevSessionsObj
                  if (prevSessionsObj != null) {
                    if (hadBotSession) prevSessionsObj[botId] = prevBotSession
                    else delete prevSessionsObj[botId]
                  }
                }
                if (!hadSegmentsObj) delete room.segments
                else {
                  room.segments = prevSegmentsObj
                  if (prevSegmentsObj != null) {
                    if (hadBotSegments) {
                      prevSegmentsObj[botId] = prevBotSegments
                      if (prevBotSegmentsCopy !== undefined && Array.isArray(prevBotSegments)) {
                        prevBotSegments.length = 0
                        prevBotSegments.push(...prevBotSegmentsCopy)
                      }
                    } else delete prevSegmentsObj[botId]
                  }
                }
                if (!hadSeenObj) delete room.seen
                else {
                  room.seen = prevSeenObj
                  if (prevSeenObj != null) {
                    if (hadBotSeen) prevSeenObj[botId] = prevBotSeen
                    else delete prevSeenObj[botId]
                  }
                }
                if (!hadFloorObj) delete room.cleanFloor
                else {
                  room.cleanFloor = prevFloorObj
                  if (prevFloorObj != null) {
                    if (hadBotFloor) prevFloorObj[botId] = prevBotFloor
                    else delete prevFloorObj[botId]
                  }
                }
                if (!hadFailuresObj) delete bot.failures
                else {
                  bot.failures = prevFailuresObj
                  if (prevFailuresObj != null) {
                    if (hadSidFailure) prevFailuresObj[targetSid] = prevSidFailure
                    else delete prevFailuresObj[targetSid]
                  }
                }
                if (hadBlocked) bot.blocked = prevBlocked
                else delete bot.blocked
                if (hadSwitching) state.switching[targetSid] = prevSwitching
                else delete state.switching[targetSid]
              }
            },
            apply: () => {
              // Keep team & group vault ownership durable by recording the retired session in
              // `room.segments[botId]` and retaining a retryable archive record in `state.switching`.
              room.segments ??= {}
              const list = (room.segments[botId] ??= [])
              if (!list.some(item => item?.sessionId === targetSid)) list.push(retiredSegment)
              if (room.sessions) delete room.sessions[botId]
              room.seen ??= {}
              const liveSeen = Number.isInteger(room.seen[botId]) ? room.seen[botId] : 0
              room.seen[botId] = Math.max(liveSeen, anchorSeq)
              room.cleanFloor ??= {}
              const liveFloor = Number.isInteger(room.cleanFloor[botId]) ? room.cleanFloor[botId] : 0
              room.cleanFloor[botId] = Math.max(liveFloor, anchorSeq)
              if (bot.failures?.[targetSid] !== undefined) {
                delete bot.failures[targetSid]
                if (Object.keys(bot.failures).length === 0) delete bot.failures
              }
              if (bot.blocked?.roomId === room.id && bot.blocked.sessionId === targetSid) {
                if (bot.blocked.code === PART_SWITCH_FAILED_CODE
                  && deps.hasPendingPartSwitch(bot.id, room.id, { excludeSessionId: targetSid })) {
                  const { sessionId: _retired, ...rest } = bot.blocked
                  bot.blocked = rest
                } else {
                  delete bot.blocked
                }
              }
              state.switching[targetSid] = {
                botId: bot.id,
                roomId: room.id,
                archiveOnly: true,
                since: Date.now(),
                ...(isCorrupt ? { sourceCorrupt: true } : { missing: true }),
              }
            },
          })
          if (!outcome.committed) {
            const reason = memberGone(botId)
              ? 'failed'
              : switches.has(targetSid)
                ? 'switching'
                : rt.isRoomMemberActive?.(room.id, botId) === true
                  ? 'busy'
                  : 'failed'
            skipped.push({ botId, name: bot.name, reason })
            continue
          }
          // Move ownership to `pastOwners` BEFORE dropping `groupOwners` so `isTeamSession`
          // and `groupVaultMask` never experience an unowned gap.
          rt.pastOwners?.set(targetSid, { botId: bot.id, roomId: room.id })
          rt.groupOwners?.delete(targetSid)
          await rt.reconcileWedgedRoomWorks?.(room.id, botId).catch(() => {})
          rt.cancelGroupSecretRequests?.(room.id, botId, [targetSid, ...(room.segments?.[botId] ?? []).map(part => part.sessionId)])
          rt.cancelApprovals?.(targetSid)
          rt.renewMemory?.(targetSid)
          await rt.closeLocalAgentSession?.(targetSid)?.catch(closeError => rt.warn('ds-bot: the local agent of retired group part %s did not stop: %s', targetSid, closeError))
          rt.forgetLocalAgentSession?.(targetSid)
          deps.forgetParkedDirectDeliveries(targetSid)
          forgetSessionParts(targetSid)
          rt.forgetSessionTurn?.(targetSid)
          rt.forgetSessionModel?.(targetSid)
          rt.forgetSessionChanges?.(targetSid)
          try {
            await ctx.workspaceRegistry.archiveSession(targetSid, { stopActivity: true })
            rt.releaseSession?.(targetSid, { reason: 'group-new-part' })
            delete state.switching[targetSid]
            await rt.save().catch(saveError => rt.warn('ds-bot: clearing archived switching record for %s failed: %s', targetSid, saveError))
          } catch (archiveError) {
            if (deps.isSessionArchiveTerminal(targetSid, archiveError)) {
              rt.releaseSession?.(targetSid, { reason: 'group-new-part' })
              delete state.switching[targetSid]
              await rt.save().catch(saveError => rt.warn('ds-bot: clearing archived switching record for %s failed: %s', targetSid, saveError))
            } else {
              rt.warn('ds-bot: retired group part %s could not be archived yet: %s', targetSid, archiveError)
              deps.scheduleHeldBackRetry()
            }
          }
          switched.push({ botId, name: bot.name, previousSessionId: targetSid, sessionId: null, recovered: true })
          continue
        }
        if (memberGone(botId) || room.sessions?.[botId] !== targetSid) {
          skipped.push({ botId, name: bot.name, reason: 'failed' })
          continue
        }
        if (switches.has(targetSid)) {
          skipped.push({ botId, name: bot.name, reason: 'switching' })
          continue
        }
        const samePartStalled = deps.isSamePartStalledSwitch(targetSid)
        const hasQueuedInput = !samePartStalled
          && ((agent.inbox?.nextStep?.length ?? 0) > 0 || (agent.inbox?.nextTurn?.length ?? 0) > 0)
        if (!deps.isAgentIdle(agent) || rt.isRoomMemberActive?.(room.id, botId) === true || deps.activeWorkSignals(agent).hasLiveActivity || hasQueuedInput) {
          skipped.push({ botId, name: bot.name, reason: 'busy' })
          continue
        }
        const moved = await deps.startSwitch(agent, { hard: true, idle: true, manualClean: true, allowStalled: true, bare: true, resume: false })
        if (moved !== true) {
          const reason = switches.has(targetSid)
            ? 'switching'
            : (!deps.isAgentIdle(agent) || rt.isRoomMemberActive?.(room.id, botId) === true || deps.activeWorkSignals(agent).hasLiveActivity)
                ? 'busy'
                : 'failed'
          skipped.push({ botId, name: bot.name, reason })
          continue
        }
        if (bot.failures?.[targetSid] !== undefined) {
          delete bot.failures[targetSid]
          if (Object.keys(bot.failures).length === 0) delete bot.failures
          await rt.save().catch(saveError => rt.warn('ds-bot: clearing failure record for %s failed: %s', targetSid, saveError))
        }
        await rt.reconcileWedgedRoomWorks?.(room.id, botId).catch(() => {})
        const nextId = rt.roomOf(room.id)?.sessions?.[botId] ?? null
        switched.push({ botId, name: bot.name, previousSessionId: targetSid, sessionId: nextId })
      } catch (error) {
        if (error?.code === 'bot/read-only') throw error
        rt.warn('ds-bot: group /new-part for %s in %s failed: %s', bot.name, room.name, error)
        skipped.push({ botId, name: bot.name, reason: 'failed' })
      } finally {
        if (groupNewPartLocks.get(lockKey) === lockPromise) groupNewPartLocks.delete(lockKey)
        releaseLock()
      }
    }

    if (switched.length > 0) {
      rt.notifyLive?.()
      rt.reconcileScheduler?.({ reason: 'group_new_part' })
    }
    return { roomId: room.id, explicit, switched, alreadyClean, skipped }
  }

  async function recoverMissingSession(botId) {
    await rt.load()
    if (deps.readOnly()) throw Object.assign(new Error('DS Bot is read-only in this window'), { code: 'bot/read-only' })
    const bot = rt.botOf(botId)
    if (bot === undefined) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const existing = recoveringMissing.get(bot.id)
    if (existing !== undefined) return existing
    const run = (async () => {
      const lostId = rt.chatOf(bot.id)
      if (switches.has(lostId)) throw Object.assign(new Error('This conversation is already moving to a new part'), { code: 'bot/busy' })
      let sourceCorrupt = false
      try {
        await rt.resolveAgent(lostId)
        if (rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== lostId) {
          return { sessionId: rt.chatOf(bot.id), recovered: false }
        }
        rt.clearCorruptSession?.(lostId)
        if (bot.sessionMissing === lostId) {
          delete bot.sessionMissing
          if (!deps.readOnly()) await rt.save()
          await rt.applyModel(bot, { force: true }).catch(error => rt.warn('ds-bot: model for %s not applied: %s', bot.name, error))
          if (bot.blocked === undefined) {
            await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
          }
        }
        return { sessionId: lostId, recovered: false }
      } catch (error) {
        sourceCorrupt = error?.code === 'SESSION_QUERY_CORRUPT_SESSION'
          || isCorruptSessionError(error)
          || rt.isCorruptSessionError?.(error) === true
        if (!isMissingSessionError(error) && !sourceCorrupt) throw error
      }
      if (deps.readOnly()) throw Object.assign(new Error('DS Bot is read-only in this window'), { code: 'bot/read-only' })
      if (rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== lostId) {
        return { sessionId: rt.chatOf(bot.id), recovered: false }
      }
      const dir = rt.workDirOf({ botId: bot.id })
      const presetAtCreation = bot.agentPreset
      const freshId = await rt.createSession(bot.name, { dir, bot })
      const picked = await deps.freshRoute(bot, undefined, freshId, dir)
      if (picked !== undefined) await deps.selectRoute({ name: bot.name }, freshId, picked)
      await rt.applyPermission(bot, freshId, undefined)
        .catch(error => rt.warn('ds-bot: permission for the new part of %s not applied: %s', bot.name, error))
      if (deps.readOnly() || rt.botOf(bot.id) !== bot || rt.chatOf(bot.id) !== lostId) {
        await ctx.workspaceRegistry.archiveSession(freshId, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: unused fresh part of %s not archived: %s', bot.name, error))
        return { sessionId: rt.chatOf(bot.id), recovered: false }
      }
      bot.sessionId = freshId
      delete bot.cacheAffinitySessionId
      delete bot.cacheAffinityId
      deps.finishPresetClear(bot, lostId, presetAtCreation !== undefined ? freshId : undefined)
      if (bot.sessionMissing === lostId) delete bot.sessionMissing
      if (bot.failures?.[lostId] !== undefined) {
        delete bot.failures[lostId]
        if (Object.keys(bot.failures).length === 0) delete bot.failures
      }
      if (bot.blocked?.roomId === undefined && bot.blocked?.sessionId === lostId) {
        if (bot.blocked.code === PART_SWITCH_FAILED_CODE
          && deps.hasPendingPartSwitch(bot.id, undefined, { excludeSessionId: lostId })) {
          const { sessionId: _retired, ...rest } = bot.blocked
          bot.blocked = rest
        } else {
          delete bot.blocked
        }
      }
      // Record durable recovery lineage before dropping `lostId` from `chatOwners` and
      // before `rt.save()`, so an in-flight `flushSilentNotes(lostId)` cannot discard
      // buffered notes and a crash after `rt.save()` still resolves `lostId -> freshId`.
      state.switching[lostId] = {
        botId: bot.id,
        missing: true,
        ...(sourceCorrupt ? { sourceCorrupt: true } : {}),
        since: Date.now(),
      }
      rt.chatOwners.set(freshId, bot.id)
      rt.chatOwners.delete(lostId)
      if (state.questions?.[lostId] !== undefined) {
        rt.closeCard?.(lostId, state.questions[lostId], 'dismissed')
        delete state.questions[lostId]
      }
      if (state.views?.[lostId] !== undefined) {
        rt.closeCard?.(lostId, state.views[lostId], 'dismissed')
        delete state.views[lostId]
      }
      rt.renewMemory?.(lostId)
      await rt.closeLocalAgentSession?.(lostId)?.catch(error => rt.warn('ds-bot: the local agent of earlier part %s did not stop: %s', lostId, error))
      const prevLostTail = tails.get(lostId)
      forgetSessionParts(lostId)
      rt.forgetSessionTurn?.(lostId)
      rt.forgetSessionModel?.(lostId)
      rt.forgetSessionChanges?.(lostId)
      // Commit replacement ownership and `state.switching[lostId]` to disk BEFORE
      // moving or removing silent notes from `lostId`, so a crash before `rt.save()`
      // never strands persisted silent notes under an unowned `freshId`.
      await rt.save({ required: true })
      rt.clearCorruptSession?.(lostId)
      deps.migrateOwnChatTail(bot.id, lostId, freshId, prevLostTail)
      try {
        const existingDb = typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : rt.coordDb
        if (existingDb && !existingDb.readonly && !existingDb.isClosed?.()) {
          const fg = existingDb.getForegroundWork(bot.id)
          if (fg !== undefined) existingDb.rebindSession(fg.workId, freshId)
        }
        await rt.moveSilentNotes?.(lostId, freshId, { awaitFlush: true, rethrow: true })
        await rt.moveSchedules?.(lostId, freshId, { resolveTarget: () => rt.chatOf(bot.id) })
        delete state.switching[lostId]
        await rt.save()
      } catch (error) {
        rt.warn('ds-bot: recovery cleanup for %s to %s failed: %s', lostId, freshId, error)
        deps.scheduleHeldBackRetry()
      }
      // A model the user picked while this part was being made went to the parts that were
      // registered then, and the sync recorded it as applied; this part was not one of them
      // yet, so the route picked at the top may be the old one. Read it again now that the
      // part is the Bot's, as the switch does.
      const now = await deps.freshRoute(bot, undefined, freshId, dir)
      if (now !== undefined && (now.ref !== picked?.ref || now.effort !== picked?.effort)) {
        await deps.selectRoute({ name: bot.name }, freshId, now)
      }
      if (bot.blocked === undefined) {
        await rt.releaseKickoff?.(bot).catch(error => rt.warn('ds-bot: greeting for %s not sent: %s', bot.name, error))
      }
      return { sessionId: freshId, recovered: true }
    })()
    recoveringMissing.set(bot.id, run)
    try {
      return await run
    } finally {
      if (recoveringMissing.get(bot.id) === run) recoveringMissing.delete(bot.id)
    }
  }

  return {
    releaseVolatilePartRuntime,
    forgetSessionPartsPermanently,
    forgetSessionParts,
    recoverNewPart,
    isGroupNewPartActive,
    waitForGroupNewPart,
    isLostGroupSessionError,
    persistGroupNewPartMutation,
    recoverGroupNewPart,
    recoverMissingSession,
  }
}
