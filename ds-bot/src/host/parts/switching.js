import { isSessionPrefixWarm, lastSessionUsage, shouldPruneForCache } from '../cache-prefix.js'
import { AUTO_SWITCH_RESUME_LIMIT, HANDOFF_ACK, LOCAL_AGENT_SESSION_LOST_LIMIT, SOURCE_KIND, STEER_CUT } from '../constants.js'
import { INPUT_CONTENT_BLOCKED, isContentModerationFailure, isImageUrlRejection, isOutputConfigLimitMessage, normalizeFailureCode, REQUEST_TOO_LARGE, TOOL_HISTORY_INVALID } from '../overload.js'
import { serviceOf } from '../services.js'
import { DEFAULT_CHECK_RATIO } from '../steward.js'
import { splitRef } from '../text.js'
import { ownChatSessions } from '../threads.js'
import { BLOCKING_CODES, PAUSED_CODES } from '../turns.js'
import { isContextWindowExceededError, LlmError } from '@deepseek-ai/dsh-llm'
import {
  NOTE_COOLDOWN_MS,
  OVERFLOW,
  STUCK_CODES,
  TOO_LARGE,
  activeCooldown,
  findMalformedToolHistory,
  formatSwitchError,
  inboxTargetOf,
  isFreshUserOriginatedRoomMessage,
  isOrphanToolUseError,
  isSizeError,
  isWakingSource,
  messageFailureKeysOf,
} from './helpers.js'

export function createPartsSwitching({ rt, ps, deps = {} }) {
  const { ctx, config, state } = rt
  const {
    autoSwitchChains,
    checking,
    cliCompactions,
    condensedUnmeasured,
    contextRuntime,
    cutOffs,
    deferredPrune,
    deferredSwitch,
    engineRetry,
    folderRetry,
    freshParts,
    handoffClaimedTargets,
    hardPreStepBackoff,
    inFlightRouteEpoch,
    midTurnCondensed,
    noteFailures,
    partBase,
    rescued,
    roomRetry,
    switchFailures,
    switches,
    toolHistoryRecovered,
  } = ps

  const takeOverStep = (agent, payload) => {
    const entry = rt.live?.get(agent.id)
    if (entry !== undefined) entry.switched = true
    return payload.step === 1 && entry?.carried !== true
      ? { kind: 'enter', messages: [] }
      : { kind: 'reject' }
  }

  async function parkClaimedMessages(agent, messages, carriedIds, fallbackCarry) {
    if (!Array.isArray(messages) || messages.length === 0) return
    if (typeof agent.inbox?.prepend === 'function' && !messages.some(m => m?.id === undefined)) {
      let restored = false
      try {
        deps.restore(agent, messages)
        restored = true
        for (const message of messages) carriedIds.add(message.id)
      } catch {}
      if (restored) {
        try {
          if (typeof ctx.sessions?.flush === 'function') await ctx.sessions.flush(agent.session)
        } catch (error) {
          if (!deps.unloaded(error)) rt.warn('ds-bot: flushing parked input on part %s failed: %s', agent.id, error)
        }
        return
      }
    }
    fallbackCarry.push(...messages)
  }

  const joinSwitch = async (agent, job, payload) => {
    if (job.moved) job.carry.push(...payload.messages)
    else await parkClaimedMessages(agent, payload.messages, job.carriedIds, job.carry)
    const entry = rt.live?.get(agent.id)
    if (payload.step > 1 || entry?.carried === true) {
      job.resume = true
      if (job.info === undefined && entry?.info !== undefined) job.info = entry.info
      if ((job.joined === undefined || job.joined.length === 0) && entry?.joined?.length) job.joined = [...entry.joined]
      if (job.resumeOrigin === undefined) job.resumeOrigin = rt.holdImOrigin?.(agent.id)
    }
    return takeOverStep(agent, payload)
  }

  async function switchBeforeStep(agent, payload, options) {
    // A switch may have started while the checks above awaited.
    const running = switches.get(agent.id)
    if (running !== undefined) return joinSwitch(agent, running, payload)
    const entry = rt.liveOf(agent.id)
    // A turn carried through a steer cut keeps its trigger and joined work, so
    // its first step is already the middle of a turn for the folder check.
    const midTurn = payload.step > 1 || entry.carried === true
    entry.switched = true
    const carriedIds = new Set()
    const carry = []
    await parkClaimedMessages(agent, payload.messages, carriedIds, carry)
    // Re-check after awaiting the park flush in case another switch started meanwhile.
    const raced = switches.get(agent.id)
    if (raced !== undefined) {
      for (const id of carriedIds) raced.carriedIds.add(id)
      raced.carry.push(...carry)
      if (midTurn) {
        raced.resume = true
        if (raced.info === undefined && entry.info !== undefined) raced.info = entry.info
        if ((raced.joined === undefined || raced.joined.length === 0) && entry.joined?.length) raced.joined = [...entry.joined]
        if (raced.resumeOrigin === undefined) raced.resumeOrigin = rt.holdImOrigin?.(agent.id)
      }
      return takeOverStep(agent, payload)
    }
    const started = deps.startSwitch(agent, { resume: midTurn, carry, carriedIds, info: midTurn ? entry.info : undefined, joined: midTurn ? [...(entry.joined ?? [])] : undefined, ...options })
    if (started === false) {
      entry.switched = false
      if (carry.length > 0) {
        try { deps.restore(agent, carry) } catch {}
      }
      return { kind: 'reject' }
    }
    return takeOverStep(agent, payload)
  }

  const folderPlaceOf = (sessionId, place = deps.placeOf(sessionId)) => {
    if (place === undefined) return undefined
    const taskRoomId = rt.taskOwners?.get(sessionId)?.roomId
    return taskRoomId !== undefined && place.roomId === undefined ? { ...place, roomId: taskRoomId } : place
  }

  async function folderMove(agent, { midTurn = false } = {}) {
    const place = folderPlaceOf(agent.id)
    const cwd = agent.session.header?.cwd
    if (place === undefined || cwd === undefined || (midTurn && place.roomId !== undefined) || Date.now() < (folderRetry.get(agent.id) ?? 0)) return undefined
    const taskEntry = rt.taskBySession?.(agent.id)?.task
    const wanted = taskEntry?.workDir !== undefined ? (taskEntry.workDir ?? undefined) : rt.workDirOf(place)
    const usable = wanted !== undefined && await rt.isFolder(wanted)
    // A team copied from another DSH_HOME has no team workspace here until one is made, and its
    // Sessions still work in the old one.
    if (!usable && rt.teamFolder() === undefined) await rt.ensureWorkspace()
    const target = usable ? wanted : rt.teamFolder()
    return target === undefined || target === cwd ? undefined : target
  }

  async function followFolder(owner) {
    const bot = owner.roomId === undefined && owner.botId !== undefined ? rt.botOf(owner.botId) : undefined
    const sessions = bot === undefined
      ? [deps.currentOf(owner)]
      : ownChatSessions(bot).filter(sid => rt.taskOwners?.get(sid)?.roomId === undefined)
    const name = owner.botId === undefined ? rt.roomOf(owner.roomId)?.name ?? owner.roomId : rt.botOf(owner.botId)?.name ?? owner.botId
    for (const sessionId of sessions) {
      if (sessionId === undefined || switches.has(sessionId) || deps.readOnly()) continue
      try {
        const agent = await rt.resolveAgent(sessionId)
        if (deps.isAgentIdle(agent) && await folderMove(agent) !== undefined) deps.startSwitch(agent, { folder: true, idle: true })
      } catch (error) {
        rt.warn('ds-bot: %s did not move to its working folder: %s', name, error)
      }
    }
  }

  async function followEngine(botId) {
    for (const sessionId of [...ownChatSessions(rt.botOf(botId)), ...rt.groupSessionsOf(botId)]) {
      if (sessionId === undefined || switches.has(sessionId) || deps.readOnly()) continue
      engineRetry.delete(sessionId)
      try {
        const agent = await rt.resolveAgent(sessionId)
        if (deps.isAgentIdle(agent) && deps.engineMoved(agent, deps.placeOf(sessionId))) deps.startSwitch(agent, { engine: true, idle: true })
      } catch (error) {
        rt.warn('ds-bot: %s did not follow its run mode in %s: %s', rt.botOf(botId)?.name ?? botId, sessionId, error)
      }
    }
  }

  async function overflowed(agent, failure) {
    if (isContentModerationFailure(failure) || isImageUrlRejection(failure)) return false
    const message = String(failure?.message ?? '')
    if (isOutputConfigLimitMessage(message)) return false
    if (failure?.code === OVERFLOW || failure?.code === REQUEST_TOO_LARGE) return true
    const normalized = failure === undefined || failure === null ? undefined : normalizeFailureCode(failure)
    if (normalized === OVERFLOW || normalized === REQUEST_TOO_LARGE) return true
    if (failure?.code !== 'INVALID_REQUEST' || normalized !== 'INVALID_REQUEST') return false
    if (failure.status === 413 || TOO_LARGE.test(message) || isContextWindowExceededError(message)) return true
    if (deps.localPart(agent.session)) return false
    const lines = await deps.contextLines(agent.session).catch(() => undefined)
    const tokens = deps.tokensOf(agent.session)
    return lines !== undefined && tokens !== undefined && tokens >= lines.hard
  }

  function recordNoRoom(agent, fallbackTokens, { hard = false } = {}) {
    const current = deps.sizeOf(agent.session) ?? fallbackTokens ?? 0
    if (!hard) partBase.set(agent.id, current)
    const count = (roomRetry.get(agent.id)?.count ?? 0) + 1
    const wait = NOTE_COOLDOWN_MS[Math.min(count, NOTE_COOLDOWN_MS.length) - 1]
    roomRetry.set(agent.id, { count, until: Date.now() + wait, ...(hard ? { hard: true } : {}) })
    ctx.logger.info('ds-bot: %s cannot make room by switching at %d tokens (next check in %ds)', agent.id, current, wait / 1000)
  }

  const clearHardCooldowns = (sessionId) => {
    if (roomRetry.get(sessionId)?.hard === true) roomRetry.delete(sessionId)
  }

  async function tryIdleContextSwitch(agent, { tokens, lines, overflow = false, local = false, recordRoomFailure = true }) {
    if (switches.has(agent.id) || !deps.isAgentIdle(agent)) return false
    if (overflow && (autoSwitchChains.get(agent.id)?.resumeSwitches ?? 0) >= AUTO_SWITCH_RESUME_LIMIT) {
      autoSwitchChains.delete(agent.id)
      if (recordRoomFailure) recordNoRoom(agent, tokens, { hard: true })
      const message = `Paused after ${AUTO_SWITCH_RESUME_LIMIT} consecutive automatic part switches without user input. Reply with guidance or click Continue to resume.`
      rt.warn('ds-bot: pausing idle overflow auto-switches for %s after %d consecutive switches', agent.id, AUTO_SWITCH_RESUME_LIMIT)
      const place = deps.placeOf(agent.id)
      if (place?.roomId !== undefined && place?.botId !== undefined) {
        const failure = { code: 'TURN_PAUSED_SWITCH_LIMIT', message }
        rt.blockBot?.(agent.id, agent.session, failure)
        rt.noteGroupFailure?.(place.roomId, place.botId, failure)
        rt.blockTasks?.(place.roomId, place.botId, { cause: 'failed', code: failure.code })
        rt.noteFailure?.({
          level: 'warn',
          source: 'parts',
          code: failure.code,
          text: message,
          bot: rt.botOf(place.botId)?.name,
          where: rt.roomOf(place.roomId)?.name,
          sessionId: agent.id,
        })
      }
      return false
    }
    const evaluateGuard = () => {
      const currentTokens = local ? deps.sizeOf(agent.session) : deps.tokensOf(agent.session)
      const effectiveHard = (currentTokens ?? tokens ?? 0) >= lines.hard || overflow
      if (!effectiveHard) {
        const liveSignals = deps.activeWorkSignals(agent)
        if (liveSignals.hasLiveActivity) {
          ctx.logger.info('ds-bot: deferring %spart switch for %s while live activity is active (%s)', local ? 'local ' : '', agent.id, liveSignals.reasons.join(', '))
          return { blocked: true, effectiveHard }
        }
      }
      return { blocked: false, effectiveHard }
    }
    if (evaluateGuard().blocked) {
      deferredSwitch.add(agent.id)
      return false
    }
    if (!await deps.canMakeRoom(agent)) {
      if (recordRoomFailure) recordNoRoom(agent, tokens, { hard: evaluateGuard().effectiveHard })
      return false
    }
    if (switches.has(agent.id) || !deps.isAgentIdle(agent)) return false
    const afterRoom = evaluateGuard()
    if (afterRoom.blocked) {
      deferredSwitch.add(agent.id)
      return false
    }
    roomRetry.delete(agent.id)
    deferredSwitch.delete(agent.id)
    return deps.startSwitch(agent, { hard: afterRoom.effectiveHard, ...(overflow ? { overflow: true } : {}), idle: true }) !== false
  }

  async function checkContext(agent) {
    if (switches.has(agent.id) || freshParts.has(agent.id) || checking.has(agent.id) || deps.readOnly()) return
    if (lastTurnEnd(agent)?.data?.reason?.kind === 'error') return
    if (deps.localPart(agent.session)) return checkLocal(agent)
    // Twice in a row stopped by the route's window (nothing written, or a short answer
    // far below any real output limit): the request is over the window the route really
    // has, so the same size is not sent again. The part moves on the way an overflow
    // moves it, without a note at that size.
    if ((cutOffs.get(agent.id) ?? 0) >= 2) {
      checking.add(agent.id)
      try {
        if (await deps.canMakeRoom(agent) && deps.startSwitch(agent, { cutoff: true, idle: true }) !== false) {
          cutOffs.delete(agent.id)
          return
        }
      } finally {
        checking.delete(agent.id)
      }
      if (!deps.isAgentIdle(agent) || switches.has(agent.id)) return
    }
    const lines = await deps.contextLines(agent.session)
    const measured = deps.measureOf(agent.session)
    const tokens = measured?.totalTokens
    if (lines !== undefined && Number.isFinite(measured?.nodes?.[0]?.tokens)) {
      contextRuntime.checkPrefixShare(agent.id, { prefixTokens: measured.nodes[0].tokens, usable: lines.usable })
    }
    deps.lowerPartBase(agent.id, tokens)
    if (lines !== undefined && tokens !== undefined && tokens < lines.hard) clearHardCooldowns(agent.id)
    if (lines === undefined || tokens === undefined || tokens < lines.check) {
      if (tokens !== undefined && lines !== undefined && tokens < lines.check) {
        midTurnCondensed.delete(agent.id)
        deferredPrune.delete(agent.id)
        deferredSwitch.delete(agent.id)
        autoSwitchChains.delete(agent.id)
      }
      return
    }
    const retryDeferredSwitch = deferredSwitch.has(agent.id) && (tokens >= lines.hard || !deps.activeWorkSignals(agent).hasLiveActivity)
    const forceRecheck = midTurnCondensed.has(agent.id) || retryDeferredSwitch
    if (!forceRecheck && !deps.grown(agent.id, tokens, lines)) return
    const hard = tokens >= lines.hard
    if (activeCooldown(noteFailures.get(agent.id), hard) || activeCooldown(roomRetry.get(agent.id), hard)) return
    checking.add(agent.id)
    try {
      // Only mutate the history with tool-result pruning before the steward when a
      // dry-run predicts pruning alone will drop below lines.check; otherwise keep the
      // prefix cache intact so writeNote / writeCheckpoint run on the hot KV prefix.
      const pruner = deps.prunerOf(agent)
      const dry = pruner === undefined ? { count: 0, saved: 0, invalidatedSuffix: 0 } : deps.estimatePrunableSavings(agent.session, pruner)
      // Defer only when the dry run positively says pruning alone would land below the
      // check line AND is cache-positive (or no compaction engine exists to make room,
      // in which case deferred pruning avoids an unnecessary context switch).
      const canCompact = deps.engineOf(agent) !== undefined
      const prunableOnly = pruner !== undefined
        && dry !== undefined
        && dry.count > 0
        && tokens - dry.saved < lines.check
        && (!canCompact || shouldPruneForCache({
          warm: isSessionPrefixWarm(agent.session),
          tokens,
          target: lines.check,
          usable: lines.usable,
          saved: dry.saved,
          invalidatedSuffix: dry.invalidatedSuffix,
          count: dry.count,
        }))
      if (prunableOnly) {
        // Pruning alone may land below the line, but its replacement records may only be
        // written inside an open turn (see turnIsOpen): leave the history alone here and let
        // the next turn's pre-step reclaim it inside the now-open turn once tokens >= lines.check.
        // Still no LLM pass for a size pruning covers.
        deferredPrune.add(agent.id)
        ctx.logger.info('ds-bot: deferring tool-result pruning for %s to its next turn (%d tokens at the check line %d)', agent.id, tokens, lines.check)
        return
      }
      deferredPrune.delete(agent.id)
      if (!await deps.tryMaintenanceIdle(agent)) return
      if (!deps.isAgentIdle(agent) || (agent.inbox?.nextTurn?.length ?? 0) > 0) return
      midTurnCondensed.delete(agent.id)
      deferredSwitch.delete(agent.id)
      if (deps.engineOf(agent) === undefined && !await deps.canMakeRoom(agent)) {
        recordNoRoom(agent, tokens, { hard })
        return
      }
      const outcome = { overflow: false }
      if (await deps.decide(agent, { midTurn: false }) === 'compact') {
        if (!deps.isAgentIdle(agent) || (agent.inbox?.nextTurn?.length ?? 0) > 0) return
        const condensed = await deps.condense(agent, lines, { inTurn: false, outcome })
        if (condensed === undefined) return
        if (condensed !== false) {
          roomRetry.delete(agent.id)
          return
        }
      }
      await tryIdleContextSwitch(agent, { tokens, lines, overflow: outcome.overflow })
    } finally {
      checking.delete(agent.id)
    }
  }

  async function checkLocal(agent) {
    const context = rt.localAgentContext?.(agent.id)
    const lines = await deps.contextLines(agent.session).catch(() => undefined)
    if (context === undefined || lines === undefined) return
    const tokens = context.used
    deps.lowerPartBase(agent.id, tokens)
    if (tokens !== undefined && tokens < lines.hard) clearHardCooldowns(agent.id)
    if (tokens !== undefined && tokens < lines.check) {
      deferredSwitch.delete(agent.id)
      autoSwitchChains.delete(agent.id)
    }
    const condensed = context.compactions > (cliCompactions.get(agent.id) ?? 0)
    cliCompactions.set(agent.id, context.compactions)
    // Condensed past the check line and still there: a checkpoint that did not make
    // room, so the part moves on once no below-hard live activity would be interrupted.
    if (condensedUnmeasured.has(agent.id) && tokens !== undefined) {
      if (tokens >= lines.check) {
        checking.add(agent.id)
        try {
          if (await tryIdleContextSwitch(agent, { tokens, lines, local: true, recordRoomFailure: false })) {
            condensedUnmeasured.delete(agent.id)
          }
        } finally {
          checking.delete(agent.id)
        }
        return
      }
      condensedUnmeasured.delete(agent.id)
    }
    const retryDeferredSwitch = deferredSwitch.has(agent.id) && tokens !== undefined && (tokens >= lines.hard || !deps.activeWorkSignals(agent).hasLiveActivity)
    const past = tokens !== undefined && tokens >= lines.check && (retryDeferredSwitch || deps.grown(agent.id, tokens, lines))
    if (!past && !condensed) return
    const hard = tokens !== undefined && tokens >= lines.hard
    if (activeCooldown(noteFailures.get(agent.id), hard) || activeCooldown(roomRetry.get(agent.id), hard)) return
    checking.add(agent.id)
    try {
      deferredSwitch.delete(agent.id)
      if (await deps.decide(agent, { midTurn: false }) === 'compact') {
        // The CLI has just condensed: there is nothing more to do until it grows.
        if (!past) {
          partBase.set(agent.id, tokens ?? 0)
          return
        }
        if (!deps.isAgentIdle(agent) || (agent.inbox?.nextTurn?.length ?? 0) > 0) return
        const condensedLocal = await deps.condense(agent, lines, { inTurn: false })
        if (condensedLocal === undefined) return
        if (condensedLocal !== false) {
          roomRetry.delete(agent.id)
          return
        }
      }
      await tryIdleContextSwitch(agent, { tokens, lines, local: true })
    } finally {
      checking.delete(agent.id)
    }
  }

  function lastTurnEnd(agent) {
    const latest = (agent.session?.seq ?? 0) - 1
    for (let seq = latest; seq >= Math.max(0, latest - 199); seq -= 1) {
      const event = agent.session.eventAt?.(seq)
      if (event?.type === 'turn/end') return event
    }
    return undefined
  }

  function releaseRescued(agent) {
    if (!rescued.has(agent.id)) return
    const end = lastTurnEnd(agent)
    if (end !== undefined && end.data?.reason?.kind !== 'error') rescued.delete(agent.id)
  }

  function releaseToolHistoryRecovery(agent, end = lastTurnEnd(agent)) {
    if (end === undefined || end.data?.reason?.kind === 'error') return
    deps.clearToolHistoryRecovery(agent.id, { turn: end.data?.turn, respectHandoffTurn: true })
  }

  function wakeFailedTurnInbox(agent, end) {
    if (agent.status !== 'idle' || lastTurnEnd(agent) !== end || deps.readOnly() || ctx.fiber?.uid === null) return
    // Normalize the stored code before blocking: a local agent's capacity overload can
    // still reach the event as a raw LOCAL_AGENT_ERROR (older session history, a route
    // whose own error shape bypasses the adapter's normalization), and it must be as
    // non-blocking here as the LOCAL_AGENT_BUSY turnFailure already yields (#2555).
    const failError = end?.data?.reason?.error ?? end?.data?.reason?.failure
    const failCode = failError === undefined || failError === null ? undefined : normalizeFailureCode(failError)
    if (failCode === 'UNSUPPORTED_REASONING_EFFORT') return
    if ((failCode !== undefined && (BLOCKING_CODES.has(failCode) || PAUSED_CODES.has(failCode) || failCode === 'LOCAL_AGENT_SESSION_LOST' || failCode === OVERFLOW || failCode === 'IMAGE_REQUEST_TOO_LARGE' || failCode === REQUEST_TOO_LARGE || failCode === TOOL_HISTORY_INVALID || failCode === INPUT_CONTENT_BLOCKED)) || isOrphanToolUseError(failError)) return
    const id = agent.id
    if (!rt.isBotSession(id) || switches.has(id) || rt.live.get(id)?.lastSwitched || rt.isHandingOff?.(id)) return
    const nextTurn = agent.inbox?.nextTurn ?? []
    const nextStep = agent.inbox?.nextStep ?? []
    const target = nextTurn.length > 0 ? 'next-turn' : 'next-step'
    const tail = target === 'next-turn' ? nextTurn.at(-1)
      : nextStep.some(message => inboxTargetOf(message) === 'next-turn' || message.source?.kind === 'subagent-settled') ? nextStep.at(-1) : undefined
    // DSH preserves pending input on error but stops its driver. Reinsert one message
    // at the same position with wake enabled rather than duplicating or reordering it.
    if (tail !== undefined && deps.removeMessageForMove(agent, tail)) agent.send(tail, target, true)
  }

  const keepCurrent = ({ sessionId }) => {
    if (deps.readOnly() || !(rt.isBotSession(sessionId) || rt.roomOwners.has(sessionId))) return
    void ctx.workspaceRegistry.unarchiveSession(sessionId)
      .catch(error => rt.warn('ds-bot: current Session %s is archived in DSH and could not be taken out: %s', sessionId, error))
  }

  async function chatPage(botId, cursor, steps = false) {
    const parts = deps.partsOf(botId)
    if (parts.length === 0) throw Object.assign(new Error('Unknown Bot'), { code: 'bot/not-found' })
    const index = Number.isInteger(cursor?.part) ? cursor.part : parts.length - 1
    if (index < 0 || index >= parts.length) return { sessionId: parts.at(-1).sessionId, items: [], cursor: null }
    return { sessionId: parts.at(-1).sessionId, ...(await deps.partPage(parts, index, cursor, steps)) }
  }

  function noteDefaultPresetPending(bot, sessionId) {
    if (bot?.agentPresetDefault !== true || !Array.isArray(bot.agentPresetDefaultPending)) return false
    if (typeof sessionId !== 'string' || sessionId === '' || bot.agentPresetDefaultPending.includes(sessionId)) return false
    bot.agentPresetDefaultPending.push(sessionId)
    return true
  }

  function finishPresetClear(bot, sessionId, replacement) {
    if (!bot?.agentPresetDefaultPending?.includes(sessionId)) return false
    bot.agentPresetDefaultPending.splice(bot.agentPresetDefaultPending.indexOf(sessionId), 1, ...(replacement === undefined ? [] : [replacement]))
    if (bot.agentPresetDefaultPending.length === 0) delete bot.agentPresetDefaultPending
    return true
  }

  const presetSessionsOf = bot => [...new Set([...ownChatSessions(bot), ...(rt.groupSessionsOf?.(bot.id) ?? [])].filter(Boolean))]

  async function applyBotPreset(bot) {
    let started = false
    for (const sessionId of presetSessionsOf(bot)) {
      if (rt.botOf(bot.id) === undefined) break
      // A part already moving reads the pick when it makes its fresh part.
      if (switches.has(sessionId)) continue
      const agent = await rt.resolveAgent(sessionId).catch(() => undefined)
      if (agent !== undefined && await followPreset(agent)) started = true
    }
    return started
  }

  async function followPreset(agent) {
    const place = deps.placeOf(agent.id)
    if (place?.botId === undefined || agent.status !== 'idle' || deps.readOnly() || switches.has(agent.id)) return
    // Keep the failed turn and its repair controls until the user retries successfully.
    if (lastTurnEnd(agent)?.data?.reason?.kind === 'error') return
    // An owner map can still name a settled task until the next save. That session
    // is not one the Bot speaks from, so a preset change must not move it.
    const bot = rt.botOf(place.botId)
    if (bot === undefined || !presetSessionsOf(bot).includes(agent.id)) return
    if (!await presetMismatch(agent, place.botId)) return
    // Resolving the preset can yield to a new turn, a switch of run mode, or a task
    // that settled and left the live set while the roster was being read.
    const still = rt.botOf(place.botId)
    if (agent.status !== 'idle' || deps.placeOf(agent.id)?.botId !== place.botId
      || lastTurnEnd(agent)?.data?.reason?.kind === 'error'
      || rt.isLocalAgentRef?.(still?.model ?? still?.appliedModel) === true
      || still === undefined || !presetSessionsOf(still).includes(agent.id)) return
    deps.startSwitch(agent, { preset: true })
    return true
  }

  async function presetMismatch(agent, botId) {
    const bot = rt.botOf(botId)
    if (bot === undefined) return undefined
    const explicit = typeof bot.agentPreset === 'string' && bot.agentPreset !== ''
    if (!explicit && bot.agentPresetDefault !== true) return undefined
    const pick = bot.agentPreset
    const cleared = bot.agentPresetDefault
    const pending = bot.agentPresetDefaultPending
    const wanted = await rt.botPresetOf?.(bot)
    if (rt.botOf(botId) !== bot || bot.agentPreset !== pick || bot.agentPresetDefault !== cleared
      || bot.agentPresetDefaultPending !== pending) return undefined
    // A clear still needs a default-composed part when DSH cannot name that default.
    // Background threads are own chats too, so a live one recorded at the clear qualifies.
    if (wanted === undefined) {
      const recorded = bot.agentPresetDefaultPending ?? []
      if (!recorded.includes(agent.id)) return undefined
      return presetSessionsOf(bot).includes(agent.id) ? botId : undefined
    }
    if (!wanted.usable) {
      rt.presetProblem?.(bot, wanted.id)
      return undefined
    }
    const presets = ctx.get?.('agentPresets')
    if (typeof presets?.presetForSession !== 'function') return undefined
    if (presets.presetForSession(agent.session) === wanted.id) {
      if (finishPresetClear(bot, agent.id)) await rt.save()
      return undefined
    }
    // The session may have left the live set while the roster was read.
    if (!presetSessionsOf(bot).includes(agent.id)) return undefined
    return botId
  }

  async function agentPage(agentId, cursor, steps = false) {
    const agent = rt.agentById(agentId)
    if (agent === undefined) throw Object.assign(new Error('Unknown DSH Agent'), { code: 'bot/not-found' })
    // Every Session archived: the Agent is still there, with an empty chat.
    const sessionId = agent.sessions.at(-1)
    if (sessionId === undefined) return { items: [], cursor: null }
    return { sessionId, ...(await deps.partPage([{ sessionId }], 0, cursor, steps, { classic: true })) }
  }

  async function openTaskPart(bot, fromSessionId, task, { workDir, fork = true, throughSeq, fallbackContext } = {}) {
    const room = task.roomId !== undefined ? rt.roomOf(task.roomId) : undefined
    const defaultDir = rt.workDirOf({ botId: bot.id, ...(room ? { roomId: room.id } : {}) })
    const dir = workDir !== undefined ? (workDir ?? undefined) : defaultDir
    const capabilities = contextRuntime.capabilitiesFor({ bot, session: ctx.get('agents')?.get(fromSessionId)?.session })
    const isLocal = capabilities.isLocal
    // Capture the parent session's last event seq before async creation/routing so a
    // non-forked inherited ref stays pinned strictly to branch time.
    const sourceSessionAtBranch = serviceOf(ctx, 'agents')?.get?.(fromSessionId)?.session
      ?? serviceOf(ctx, 'sessions')?.get?.(fromSessionId)
    const branchThroughSeq = Number.isInteger(throughSeq) ? throughSeq : (() => {
      if (sourceSessionAtBranch === undefined || sourceSessionAtBranch === null) return undefined
      const seq = sourceSessionAtBranch.seq
      if (typeof seq === 'number' && Number.isInteger(seq) && seq >= 0) return seq - 1
      const events = sourceSessionAtBranch.snapshotEvents?.()
      if (Array.isArray(events)) {
        if (events.length === 0) return -1
        const last = events.at(-1)?.seq
        return Number.isInteger(last) ? last : events.length - 1
      }
      return undefined
    })()
    let sessionId
    let dshForked = false
    let forked = false
    const doFork = rt.forkManagedSession ?? (typeof ctx.sessionController?.fork === 'function' ? req => ctx.sessionController.fork(req) : undefined)
    if (fork !== false && !isLocal && dir === defaultDir && doFork !== undefined) {
      try {
        const res = await doFork({ sessionId: fromSessionId })
        if (typeof res?.sessionId === 'string' && res.sessionId !== '') {
          sessionId = res.sessionId
          dshForked = true
          forked = true
        }
      } catch {
        // First turn (session/fork-unavailable) or unsupported host: fall back to a fresh Session.
      }
    }
    if (sessionId === undefined) {
      sessionId = await rt.createSession(`${bot.name} · ${task.title}`, { dir, bot })
    }
    const sourceAgent = ctx.get('agents')?.get(fromSessionId)
    const picked = await deps.freshRoute(bot, sourceAgent?.session, sessionId, dir)
    if (picked !== undefined) await deps.selectRoute({ name: bot.name }, sessionId, picked)
    await rt.applyPermission(bot, sessionId, room)
      .catch(error => rt.warn('ds-bot: permission for task %s of %s not applied: %s', task.id, bot.name, error))
    if (rt.botOf(bot.id) !== bot || (room !== undefined && (rt.roomOf(room.id) !== room || !room.members.includes(bot.id)))) {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        .catch(error => rt.warn('ds-bot: unused task part of %s not archived: %s', bot.name, error))
      throw Object.assign(new Error(room !== undefined ? 'Bot is no longer in this group' : 'Bot no longer exists'), { code: 'bot/not-found' })
    }
    // Register session ownership BEFORE any native CLI fork writes `state.localAgents.sessions[sessionId]`
    // so a concurrent `pruneLocalAgentSessions(liveRaw)` pass can never delete the new record.
    // A DSH-forked task inherits the parent's prompt prefix and cache affinity root so
    // step 1 hits the parent's warm KV cache instead of invalidating tools/system prompt.
    const cacheRoot = dshForked ? (rt.cacheAffinityOf?.(fromSessionId) ?? fromSessionId) : undefined
    rt.chatOwners.set(sessionId, bot.id)
    rt.taskOwners.set(sessionId, {
      botId: bot.id,
      taskId: task.id,
      ...(room ? { roomId: room.id } : {}),
      ...(dshForked ? { preservePrefix: true } : {}),
    })
    if (dshForked && cacheRoot !== undefined) rt.setCacheAffinity?.(sessionId, cacheRoot)
    if (fork !== false && isLocal && dir === defaultDir && typeof rt.forkLocalAgentSession === 'function') {
      const parsed = splitRef(picked?.ref ?? bot.model ?? bot.appliedModel)
      const canForkCli = capabilities.canFork === true
        || (parsed?.provider !== undefined && await rt.ensureLocalAgentForkCapability?.(parsed.provider) === true)
      if (canForkCli) {
        try {
          const cliFork = await rt.forkLocalAgentSession(fromSessionId, sessionId, {
            cwd: dir,
            model: parsed?.model,
            fallbackContext,
          })
          if (cliFork?.cliSessionId) forked = true
        } catch {
          // Unsupported or un-forkable CLI session: stay on the fresh Session with fallback summary.
        }
      }
      if (rt.botOf(bot.id) !== bot || (room !== undefined && (rt.roomOf(room.id) !== room || !room.members.includes(bot.id)))) {
        rt.chatOwners.delete(sessionId)
        rt.taskOwners.delete(sessionId)
        rt.forgetCacheAffinity?.(sessionId)
        rt.forgetLocalAgentSession?.(sessionId)
        await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
          .catch(error => rt.warn('ds-bot: unused task part of %s not archived: %s', bot.name, error))
        throw Object.assign(new Error(room !== undefined ? 'Bot is no longer in this group' : 'Bot no longer exists'), { code: 'bot/not-found' })
      }
    }
    let startSeq = 0
    if (dshForked) {
      const forkedAgent = await rt.resolveAgent(sessionId).catch(() => undefined)
      const inherited = forkedAgent?.session?.inheritedEventCount
      const seq = forkedAgent?.session?.seq
      if (Number.isInteger(inherited) && inherited > 0) startSeq = inherited
      else if (Number.isInteger(seq) && seq > 0) startSeq = seq
    }
    // Whenever DSH events were not cloned into `sessionId` (non-forked tasks AND
    // native local CLI forks whose DSH log stays on the parent), append a slim ref
    // to the parent foreground part bounded to branch time so read_own_chat (including
    // call_id recall) can reach pre-branch history without leaking post-branch turns.
    let inheritedSegments = Array.isArray(task.inheritedSegments) ? [...task.inheritedSegments] : []
    if (!dshForked && room === undefined && task.origin !== 'bot-handoff' && typeof fromSessionId === 'string' && fromSessionId !== '' && fromSessionId !== sessionId) {
      if (!inheritedSegments.some(seg => seg?.sessionId === fromSessionId)) {
        inheritedSegments.push({
          sessionId: fromSessionId,
          ...(Number.isInteger(branchThroughSeq) ? { throughSeq: branchThroughSeq } : {}),
        })
      }
    }
    const stored = {
      ...task,
      ...(inheritedSegments.length > 0 ? { inheritedSegments } : {}),
      sessionId,
      segments: [],
      startSeq,
      ...(dshForked ? { forkedPrefixSessionId: sessionId, ...(cacheRoot !== undefined ? { cacheAffinityId: cacheRoot } : {}) } : {}),
      ...(workDir !== undefined ? { workDir } : {}),
    }
    ;(bot.tasks ??= []).push(stored)
    if (dshForked && bot.agentPresetDefaultPending?.includes(fromSessionId)) {
      noteDefaultPresetPending(bot, sessionId)
    }
    await rt.save()
    const now = await deps.freshRoute(bot, sourceAgent?.session, sessionId, dir)
    if (now !== undefined && (now.ref !== picked?.ref || now.effort !== picked?.effort)) {
      await deps.selectRoute({ name: bot.name }, sessionId, now)
    }
    return { sessionId, forked, task: stored }
  }

  async function forkForegroundPart(bot, fromSessionId) {
    const dir = rt.workDirOf({ botId: bot.id })
    const sourceAgent = ctx.get('agents')?.get(fromSessionId)
    const isLocal = contextRuntime.isLocal({ bot, session: sourceAgent?.session })
    let sessionId
    let forked = false
    // A local CLI session stays attached to the moving background Session (`fromSessionId`);
    // the new foreground opens a fresh Session + fresh CLI session seeded with handoff context.
    const doFork = rt.forkManagedSession ?? (typeof ctx.sessionController?.fork === 'function' ? req => ctx.sessionController.fork(req) : undefined)
    if (!isLocal && doFork !== undefined) {
      try {
        const res = await doFork({ sessionId: fromSessionId })
        if (typeof res?.sessionId === 'string' && res.sessionId !== '') {
          sessionId = res.sessionId
          forked = true
        }
      } catch {
        // First turn (session/fork-unavailable) or unsupported host: fall back to fresh Session.
      }
    }
    if (sessionId === undefined) {
      sessionId = await rt.createSession(bot.name, { dir, bot })
    }
    const picked = await deps.freshRoute(bot, sourceAgent?.session, sessionId, dir)
    if (picked !== undefined) await deps.selectRoute({ name: bot.name }, sessionId, picked)
    await rt.applyPermission(bot, sessionId, undefined)
      .catch(error => rt.warn('ds-bot: permission for foreground part of %s not applied: %s', bot.name, error))
    if (rt.botOf(bot.id) !== bot) {
      await ctx.workspaceRegistry.archiveSession(sessionId, { stopActivity: true })
        .catch(error => rt.warn('ds-bot: unused foreground part of %s not archived: %s', bot.name, error))
      throw Object.assign(new Error('Bot no longer exists'), { code: 'bot/not-found' })
    }
    const syncRoute = async () => {
      const now = await deps.freshRoute(bot, sourceAgent?.session, sessionId, dir)
      if (now !== undefined && (now.ref !== picked?.ref || now.effort !== picked?.effort)) {
        await deps.selectRoute({ name: bot.name }, sessionId, now)
      }
    }
    const cacheAffinityId = forked ? (rt.cacheAffinityOf?.(fromSessionId) ?? fromSessionId) : undefined
    return { sessionId, forked, syncRoute, ...(cacheAffinityId !== undefined ? { cacheAffinityId } : {}) }
  }

  async function taskPage(botId, taskId, cursor, steps = false) {
    const bot = rt.botOf(botId)
    const task = (bot?.tasks ?? []).find(item => item?.id === taskId)
    if (task === undefined) throw Object.assign(new Error('Unknown task'), { code: 'bot/not-found' })
    const parts = [
      ...(task.segments ?? []).map(segment => ({ sessionId: segment.sessionId, startedAt: segment.startedAt, endedAt: segment.endedAt })),
      { sessionId: task.sessionId, startedAt: task.startedAt, endedAt: task.endedAt },
    ].filter(item => typeof item.sessionId === 'string' && item.sessionId !== '')
    if (parts.length === 0) return { sessionId: task.sessionId, items: [], cursor: null }
    const index = Number.isInteger(cursor?.part) ? cursor.part : parts.length - 1
    if (index < 0 || index >= parts.length) return { sessionId: parts.at(-1).sessionId, items: [], cursor: null }
    const hasStoredStart = Number.isInteger(task.startSeq) && task.startSeq >= 0
    let minSeq = hasStoredStart ? task.startSeq : undefined
    if (index === 0 && !hasStoredStart) {
      const firstAgent = await (rt.resolveLiveAgent ?? rt.resolveAgent)(parts[0].sessionId).catch(() => undefined)
      let inherited = firstAgent?.session?.inheritedEventCount
      let events = firstAgent?.session?.snapshotEvents?.()
      if (firstAgent === undefined && (typeof rt.inspectSession === 'function' || typeof rt.observeSession === 'function')) {
        const cold = typeof rt.inspectSession === 'function'
          ? await rt.inspectSession(parts[0].sessionId, session => ({
              inherited: session.inheritedEventCount,
              events: session.snapshotEvents?.(),
            })).catch(() => undefined)
          : undefined
        if (cold?.ok === true) {
          inherited = cold.value?.inherited
          events = cold.value?.events
        } else if (typeof rt.observeSession === 'function') {
          const observed = await rt.observeSession(parts[0].sessionId, obs => ({
            inherited: obs?.inheritedEventCount,
            events: Array.isArray(obs?.events) ? [...obs.events] : undefined,
          }), { projectionMode: 'none' }).catch(() => undefined)
          if (observed !== undefined) {
            inherited = observed.inherited
            events = observed.events
          }
        }
      }
      const movedOrigin = task.origin === 'fg-handoff' || task.origin === 'bot-handoff'
      if (!movedOrigin && Number.isInteger(inherited) && inherited > 0) {
        minSeq = inherited
      } else if (movedOrigin) {
        const all = events ?? []
        const lastStart = all.findLastIndex(ev => ev?.type === 'turn/start')
        const boundary = lastStart >= 0 ? lastStart : all.length
        for (let i = boundary - 1; i >= 0; i -= 1) {
          if (all[i]?.type === 'turn/end') {
            minSeq = Number.isInteger(all[i].seq) ? all[i].seq + 1 : i + 1
            break
          }
        }
      }
    }
    return {
      sessionId: parts.at(-1).sessionId,
      ...(await deps.partPage(parts, index, cursor, steps, { taskView: true, ...(index === 0 && minSeq !== undefined && minSeq > 0 ? { minSeq } : {}) })),
    }
  }

  async function applyDeferredPreStepPrune(agent, lines, tokens, signal) {
    if (!deferredPrune.has(agent.id)) return tokens
    if (lines !== undefined && tokens !== undefined && tokens < lines.check) {
      deferredPrune.delete(agent.id)
      return tokens
    }
    if (deps.readOnly() || lines === undefined || tokens === undefined || tokens < lines.check) {
      return tokens
    }
    deferredPrune.delete(agent.id)
    const pruner = deps.prunerOf(agent)
    const canCompact = deps.engineOf(agent) !== undefined
    if (!canCompact || deps.allowCacheAwarePrune(agent.session, pruner, { tokens, target: lines.check, usable: lines.usable })) {
      const deferred = await deps.pruneToolResults(agent, { inTurn: true, target: lines.check, signal })
      if (deferred.pruned > 0) {
        const afterDeferred = deps.tokensOf(agent.session)
        if (afterDeferred !== undefined) {
          tokens = afterDeferred
          if (afterDeferred < lines.check) partBase.set(agent.id, afterDeferred)
          else deps.lowerPartBase(agent.id, afterDeferred)
        }
      }
    }
    if (tokens >= lines.check) midTurnCondensed.add(agent.id)
    return tokens
  }

  const onAgentPreStep = async (payload, next) => {
    await rt.load()
    const { agent } = payload
    // A raw user-authored prompt must never be consumed by a background task: the
    // bot-tasks consumption guard (#2231) captures or parks it first and strips it
    // from the step's messages, so nothing below can forward, park, or carry it as
    // ordinary step input. Runs here because this prepended hook is the outermost
    // pre-step middleware.
    if (rt.guardTaskInputPreStep !== undefined
      && Array.isArray(payload.messages) && payload.messages.length > 0) {
      const guard = await rt.guardTaskInputPreStep(payload)
      if (guard === 'reject') return { kind: 'reject' }
    }
    if (payload.step === 1 && rt.consumeEmptyTaskWake?.(agent.id) && (payload.messages?.length ?? 0) === 0) {
      return { kind: 'reject' }
    }
    const local = rt.localAgentOf?.(rt.botOf(rt.selfOf(agent.id)))
    const route = splitRef(local)?.provider
    if (route !== undefined && rt.isLocalAgentAvailable?.(route) === false) {
      throw new LlmError(`Local agent ${route} is unavailable: its route is owned by another adapter`, 'LOCAL_AGENT_MISSING')
    }
    const past = rt.pastOwners.get(agent.id)
    if (past !== undefined && !rt.isBotSession(agent.id)) {
      const target = deps.threadTargetOf(agent.id, past)
      if (target !== undefined && target !== agent.id) {
        const switchingOwner = state.switching[agent.id]
        const switchingRepair = switchingOwner !== undefined && (
          switchingOwner.toolHistoryRepair === true
          || switchingOwner.handoffMeta?.toolHistoryRepair === true
          || toolHistoryRecovered.has(target)
        )
        if (switchingRepair) {
          if (switchingOwner.toolHistoryRepair === true || switchingOwner.handoffMeta?.toolHistoryRepair === true || !toolHistoryRecovered.has(target)) {
            deps.armToolHistoryRecovery(target, {
              minReleaseTurn: deps.minReleaseTurnForSwitchingOwner(switchingOwner, target),
              messages: payload.messages,
            })
          } else {
            deps.registerToolHistoryRecoveryMessages(target, payload.messages)
          }
        }
        let forwarded = 0
        await deps.forward(past, payload.messages, target, {
          recordToolHistoryRecovery: switchingRepair,
          onForwarded: count => { forwarded = count },
        }).catch(async error => {
          deps.restore(agent, payload.messages.slice(forwarded))
          const job = switches.get(agent.id)
          if (job !== undefined) job.kept = true
          state.switching[agent.id] ??= { ...past, since: Date.now() }
          const sw = state.switching[agent.id]
          if (!Number.isFinite(sw.since)) sw.since = Date.now()
          if (!deps.unloaded(error)) {
            sw.lastError = formatSwitchError(error)
            if (typeof error?.code === 'string' && error.code !== '') sw.lastErrorCode = error.code
          }
          deps.scheduleHeldBackRetry()
          if (!deps.unloaded(error)) rt.warn('ds-bot: input for %s was not handed on: %s', agent.id, error)
          try {
            await ctx.sessions.flush(agent.session)
          } catch (flushError) {
            if (!deps.unloaded(flushError)) rt.warn('ds-bot: flushing parked input on part %s failed: %s', agent.id, flushError)
          }
          try {
            await rt.save()
          } catch (saveError) {
            if (!deps.unloaded(saveError)) rt.warn('ds-bot: saving the retry for part %s failed: %s', agent.id, saveError)
          }
        })
      }
      return takeOverStep(agent, payload)
    }
    const place = deps.placeOf(agent.id)
    if (place === undefined) return next()
    deps.adoptCompaction(agent)
    const job = switches.get(agent.id)
    if (job !== undefined) return joinSwitch(agent, job, payload)
    const fresh = freshParts.get(agent.id)
    if (fresh !== undefined) {
      freshParts.delete(agent.id)
      partBase.set(agent.id, (deps.sizeOf(agent.session) ?? 0) + fresh)
    }
    // Check runaway tool loops before any folder/engine/context switch so a stuck loop
    // pauses immediately instead of spending extra handoff or switch work.
    if (place.botId !== undefined) rt.checkRunawayBeforeStep?.(agent, payload)
    if (!deps.readOnly() && !deps.isStalledSwitchingEntry(agent.id) && await folderMove(agent, { midTurn: payload.step > 1 }) !== undefined) return switchBeforeStep(agent, payload, { folder: true })
    // The group's own Session moves only for its folder, never for its size: its turns
    // are synthesized relay calls, so the steward's lines do not apply to it.
    if (place.botId === undefined) return next()
    if (!deps.readOnly() && !deps.isStalledSwitchingEntry(agent.id) && deps.engineMoved(agent, place, payload.modelSelection)) return switchBeforeStep(agent, payload, { engine: true })
    if (deps.offEngine(agent, place, payload.modelSelection)) return deps.holdStep(agent, payload)
    deps.rememberInFlightRoute(agent.id, payload.modelSelection?.provider && payload.modelSelection?.model ? payload.modelSelection : agent.session?.requestHeader?.()?.config)
    // A local agent CLI condenses on its own inside a running turn, and DS Bot cannot
    // step in between its model calls: a part on one is checked when its turn ends.
    if (deps.localPart(agent.session)) return next()
    // Fresh human-in-the-loop input re-arms one clean tool-history recovery attempt
    // before Layer 1 inspects the session history, and clears any group auto-switch chain.
    if (Array.isArray(payload.messages)) {
      for (const msg of payload.messages) {
        if (isFreshUserOriginatedRoomMessage(msg)) {
          const failState = switchFailures.get(agent.id)
          const isRequeuedFailed = failState?.failedKeys instanceof Set
            && messageFailureKeysOf(msg).some(key => failState.failedKeys.has(key))
          if (!isRequeuedFailed) {
            deps.clearAutoSwitchChain(agent.id)
            deps.clearPartSwitchBackoff(agent.id)
          }
        }
        if (toolHistoryRecovered.has(agent.id) && msg?.source !== undefined) {
          deps.clearToolHistoryRecovery(agent.id, { source: msg.source, messageId: msg.id })
        }
      }
    }
    // Layer 1 (#2841): proactively detect malformed tool-call/tool-result history at
    // this closed step boundary before sending a request that providers reject with 400.
    // Pure read-only check: zero mutation and zero Prompt Cache impact on healthy parts.
    if (!deps.readOnly() && !deps.isStalledSwitchingEntry(agent.id) && !toolHistoryRecovered.has(agent.id) && typeof agent.session?.deriveMessages === 'function') {
      let malformed
      try {
        malformed = findMalformedToolHistory(agent.session.deriveMessages())
      } catch {
        malformed = undefined
      }
      if (malformed !== undefined) {
        rt.warn(
          'ds-bot: %s has malformed tool history (%s at message %d%s); rotating to a clean fresh part before the step',
          agent.id,
          malformed.kind,
          malformed.messageIndex,
          malformed.callIds.length > 0 ? `: ${malformed.callIds.join(', ')}` : '',
        )
        return switchBeforeStep(agent, payload, { toolHistoryRepair: true, hard: true })
      }
    }
    const lines = await deps.contextLines(agent.session, { route: payload.modelSelection }).catch(() => undefined)
    let tokens = deps.tokensOf(agent.session)
    if (fresh === undefined && tokens !== undefined && tokens > 0) deps.lowerPartBase(agent.id, tokens)
    // Cold-cache opportunistic cleanup: when a session wakes up after its KV
    // cache has already expired, reclaiming old oversized tool outputs and
    // earlier-turn images incurs zero extra cache-invalidation penalty and
    // directly shrinks the cold reload.
    if (
      !deps.readOnly()
      && payload.step === 1
      && lines !== undefined
      && tokens !== undefined
      && !deps.localPart(agent.session)
      && tokens >= Math.floor(lines.check * 0.5)
      && lastSessionUsage(agent.session) !== undefined
      && !isSessionPrefixWarm(agent.session)
    ) {
      try {
        const cutoff = deps.protectedPruneCutoff(agent.session)
        if (cutoff !== undefined) {
          const offloaded = await rt.offloadColdImages?.(agent.session, { beforeSeq: cutoff })
          if (Number.isFinite(offloaded) && offloaded > 0) {
            const afterImages = deps.tokensOf(agent.session)
            if (afterImages !== undefined) {
              tokens = afterImages
              deps.lowerPartBase(agent.id, afterImages)
            }
          }
        }
        const pruner = deps.prunerOf(agent)
        const coldDry = pruner === undefined ? undefined : deps.estimatePrunableSavings(agent.session, pruner, { beforeSeq: cutoff })
        if (tokens >= Math.floor(lines.check * 0.5) && coldDry !== undefined && coldDry.count > 0 && coldDry.saved >= 4_000) {
          const reclaimed = await deps.pruneToolResults(agent, { inTurn: true, target: Math.floor(lines.check * 0.5), signal: payload.signal })
          if (reclaimed.pruned > 0) {
            const afterCold = deps.tokensOf(agent.session)
            if (afterCold !== undefined) {
              tokens = afterCold
              deps.lowerPartBase(agent.id, afterCold)
            }
          }
        }
      } catch (error) {
        if (payload.signal?.aborted) throw error
      }
    }
    tokens = await applyDeferredPreStepPrune(agent, lines, tokens, payload.signal)
    const effectiveRatio = typeof config.checkRatio === 'number' && config.checkRatio > 0 && config.checkRatio < 1 ? config.checkRatio : DEFAULT_CHECK_RATIO
    const capIsBinding = Number.isInteger(config.checkTokens) && config.checkTokens > 0 && lines !== undefined
      && lines.check === config.checkTokens
      && config.checkTokens < Math.min(Math.floor(lines.usable * effectiveRatio), lines.hard)
    const midTurnSoft = capIsBinding ? Math.min(Math.floor(lines.check * 1.5), lines.hard) : lines?.hard
    if (lines !== undefined && tokens !== undefined && (tokens < lines.hard || payload.step === 1)) hardPreStepBackoff.delete(agent.id)
    if (lines === undefined || tokens === undefined || tokens < midTurnSoft || !deps.grown(agent.id, tokens, lines) || deps.readOnly()) return next()
    // When an explicit binding checkTokens cap lowers check well below hard, condense
    // in place past the mid-turn soft line without tearing down the active turn.
    if (tokens < lines.hard) {
      const pruner = deps.prunerOf(agent)
      const canCompact = deps.engineOf(agent) !== undefined
      const skipPruneForWarmCache = canCompact
        && pruner !== undefined
        && !deps.allowCacheAwarePrune(agent.session, pruner, { tokens, target: midTurnSoft, usable: lines.usable })
      const pruned = skipPruneForWarmCache
        ? { pruned: 0 }
        : await deps.pruneToolResults(agent, { inTurn: true, target: midTurnSoft, signal: payload.signal })
      let afterPrune = pruned.pruned > 0 ? deps.tokensOf(agent.session) : tokens
      if (afterPrune !== undefined && afterPrune < midTurnSoft) {
        if (afterPrune < lines.check) partBase.set(agent.id, afterPrune)
        else deps.lowerPartBase(agent.id, afterPrune)
        return next()
      }
      const condensed = canCompact
        && await deps.condense(agent, lines, { inTurn: true, signal: payload.signal, outcome: { overflow: false } })
      if (!condensed && skipPruneForWarmCache) {
        const fallback = await deps.pruneToolResults(agent, { inTurn: true, target: midTurnSoft, signal: payload.signal })
        if (fallback.pruned > 0) {
          afterPrune = deps.tokensOf(agent.session)
          if (afterPrune !== undefined && afterPrune < midTurnSoft) {
            if (afterPrune < lines.check) partBase.set(agent.id, afterPrune)
            else deps.lowerPartBase(agent.id, afterPrune)
            return next()
          }
        }
      }
      if (!condensed) {
        partBase.set(agent.id, afterPrune ?? tokens)
        // Throttle further mid-turn retries below hard without suppressing the idle
        // checkContext pass when the turn ends (idle check can switch parts).
        midTurnCondensed.add(agent.id)
      }
      return next()
    }
    const hardPruner = deps.prunerOf(agent)
    const hardCanCompact = deps.engineOf(agent) !== undefined && !hardPreStepBackoff.has(agent.id)
    const skipHardPruneForWarmCache = hardCanCompact
      && hardPruner !== undefined
      && !deps.allowCacheAwarePrune(agent.session, hardPruner, { tokens, target: lines.hard, usable: lines.usable })
    const pruned = skipHardPruneForWarmCache
      ? { pruned: 0 }
      : await deps.pruneToolResults(agent, { inTurn: true, target: lines.hard, signal: payload.signal })
    if (pruned.pruned > 0) {
      const afterPrune = deps.tokensOf(agent.session)
      if (afterPrune !== undefined && afterPrune < lines.hard) {
        if (afterPrune < lines.check) partBase.set(agent.id, afterPrune)
        else deps.lowerPartBase(agent.id, afterPrune)
        return next()
      }
    }
    const hardBackoff = hardPreStepBackoff.get(agent.id)
    if (hardBackoff !== undefined) {
      const currentTurn = rt.liveOf(agent.id)?.turn
      const sameTurn = hardBackoff.turn !== undefined && currentTurn !== undefined
        ? hardBackoff.turn === currentTurn
        : Date.now() < hardBackoff.until
      if (sameTurn && Date.now() < hardBackoff.until) return next()
      hardPreStepBackoff.delete(agent.id)
    }
    const outcome = { overflow: false }
    if (await deps.decide(agent, { midTurn: payload.step > 1 }) === 'compact' && await deps.condense(agent, lines, { inTurn: true, signal: payload.signal, outcome })) return next()
    // Safety valve: if warm-cache gating skipped pruning expecting condense to run
    // on the hot prefix, but condense declined or failed, fall back to pruning before
    // forcing a part switch or risking a provider overflow.
    if (skipHardPruneForWarmCache) {
      const fallback = await deps.pruneToolResults(agent, { inTurn: true, target: lines.hard, signal: payload.signal })
      if (fallback.pruned > 0) {
        const afterFallback = deps.tokensOf(agent.session)
        if (afterFallback !== undefined && afterFallback < lines.hard) {
          if (afterFallback < lines.check) partBase.set(agent.id, afterFallback)
          else deps.lowerPartBase(agent.id, afterFallback)
          return next()
        }
      }
    }
    const midTurn = payload.step > 1 || rt.liveOf(agent.id).carried === true
    if (midTurn && (autoSwitchChains.get(agent.id)?.resumeSwitches ?? 0) >= AUTO_SWITCH_RESUME_LIMIT) {
      autoSwitchChains.delete(agent.id)
      rt.warn('ds-bot: pausing %s after %d consecutive auto-resumed part switches', agent.id, AUTO_SWITCH_RESUME_LIMIT)
      throw new LlmError(`Paused after ${AUTO_SWITCH_RESUME_LIMIT} consecutive automatic part switches without user input. Reply with guidance or click Continue to resume.`, 'TURN_PAUSED_SWITCH_LIMIT')
    }
    if (!await deps.canMakeRoom(agent, payload.messages, { activeTurn: midTurn })) {
      hardPreStepBackoff.set(agent.id, { turn: rt.liveOf(agent.id)?.turn, until: Date.now() + 60_000 })
      return next()
    }
    hardPreStepBackoff.delete(agent.id)
    if (deps.isStalledSwitchingEntry(agent.id)) return next()
    return switchBeforeStep(agent, payload, { hard: true, ...(outcome.overflow ? { overflow: true } : {}) })
  }

  const onSystemPromptAssemble = async (assembly, context, next) => {
    const agent = context.agent
    const folders = ctx.get?.('workingDirectory')
    if (agent === undefined || typeof folders?.get !== 'function' || deps.readOnly()) return next()
    const current = folders.get(agent.session)
    if (current === undefined) return next()
    await rt.load()
    // A group's own Session works in its configured group folder (`room.workDir`) when
    // present and falls back to the team workspace only when no group folder is set
    // or the group folder is missing on disk (#710). A folder set after the Session
    // started moves it there too: the group Session's cwd is the root the right
    // column's file tree and terminal read, so leaving it in the team workspace shows
    // the wrong folder (#2150).
    const room = rt.roomOf(agent.id)
    if (room !== undefined) {
      const wanted = rt.workDirOf({ roomId: room.id })
      if (wanted !== undefined) {
        if (await rt.isFolder(wanted)) {
          if (current === wanted) return next()
          await folders.set(agent, wanted, context.signal)
            .catch(error => rt.warn('ds-bot: the group chat works in %s and could not change to %s: %s', current, wanted, error))
          return next()
        }
        await rt.roomFolderNotice?.(room.id, wanted)
      }
      if (current === rt.teamFolder() && await rt.isFolder(current)) return next()
      const team = await rt.keepTeamFolder()
      if (team === undefined) return next()
      // Already at the team path, it was only gone and is now made again.
      if (current !== team) {
        await folders.set(agent, team, context.signal)
          .catch(error => rt.warn('ds-bot: the group chat works in %s and could not change to %s: %s', current, team, error))
      }
      return next()
    }
    const place = folderPlaceOf(agent.id)
    const taskEntry = rt.taskBySession?.(agent.id)?.task
    const wanted = taskEntry?.workDir !== undefined ? (taskEntry.workDir ?? undefined) : rt.workDirOf(place)
    const usable = wanted !== undefined && await rt.isFolder(wanted)
    // A member whose group's folder went away works on in the team workspace; the
    // group is told once, so every round is not told again. A member still in a
    // usable folder — it may never have moved to the group's — needs no correction,
    // but the group is told all the same.
    if (!usable) await rt.roomFolderNotice?.(place?.roomId, wanted)
    if (await rt.isFolder(current)) return next()
    const team = await rt.keepTeamFolder()
    if (current === team || !rt.isBotSession(agent.id)) return next()
    const target = usable ? wanted : team
    if (target !== undefined) {
      await folders.set(agent, target, context.signal)
        .catch(error => rt.warn('ds-bot: %s works in %s, which is gone, and could not change to %s: %s', rt.botOf(place?.botId)?.name ?? agent.id, current, target, error))
    }
    return next()
  }

  const onRequestErrorStuck = async (payload, next) => {
    const failure = payload.failure
    if (!STUCK_CODES.includes(failure?.code)) return next()
    const decided = await next()
    if (decided !== undefined || payload.signal?.aborted) return decided
    await rt.load()
    const { agent } = payload
    if (!rt.isBotSession(agent.id) || switches.has(agent.id) || deps.readOnly() || deps.isStalledSwitchingEntry(agent.id) || rescued.get(agent.id) === 'bare') return decided
    const entry = rt.liveOf(agent.id)
    // The latest messages carried into a rescued part may be what breaks the request.
    const started = deps.startSwitch(agent, { resume: true, info: entry.info, joined: [...(entry.joined ?? [])], overflow: true, failed: failure.code, bare: rescued.has(agent.id) })
    if (started !== false) entry.switched = true
    return undefined
  }

  const onRequestErrorOverflow = async (payload, next) => {
    if (payload.signal?.aborted) return next()
    const code = payload.failure?.code
    if (code === 'LOCAL_AGENT_SESSION_LOST') {
      await rt.load()
      const { agent } = payload
      if (!rt.isBotSession(agent.id) || switches.has(agent.id) || deps.readOnly() || deps.isStalledSwitchingEntry(agent.id)) return next()
      if ((autoSwitchChains.get(agent.id)?.runtimeLostSwitches ?? 0) >= LOCAL_AGENT_SESSION_LOST_LIMIT) {
        autoSwitchChains.delete(agent.id)
        rt.warn('ds-bot: stopping LOCAL_AGENT_SESSION_LOST auto-switch for %s after %d consecutive switches', agent.id, LOCAL_AGENT_SESSION_LOST_LIMIT)
        return next()
      }
      const entry = rt.liveOf(agent.id)
      const started = deps.startSwitch(agent, { resume: true, info: entry.info, joined: [...(entry.joined ?? [])], runtimeLost: true, hard: true })
      if (started !== false) entry.switched = true
      return undefined
    }
    // Layer 2 (#2841): reactively recover when an upstream provider/gateway rejects a
    // turn with HTTP 400 for orphan tool_use / missing tool_result / mismatched tool_call_id.
    // Runs ahead of dsh-llm-retry so broken payloads are never retried blindly, and bounds
    // recovery to 1 attempt per turn via toolHistoryRecovered to prevent infinite loops.
    if (isOrphanToolUseError(payload.failure)) {
      await rt.load()
      const { agent } = payload
      if (!rt.isBotSession(agent.id) || deps.readOnly() || deps.isStalledSwitchingEntry(agent.id) || deps.localPart(agent.session)) return next()
      const running = switches.get(agent.id)
      if (running !== undefined) {
        const entry = rt.liveOf(agent.id)
        entry.switched = true
        running.resume = true
        running.toolHistoryRepair = true
        running.hard = true
        if (state.switching[agent.id] !== undefined) state.switching[agent.id].toolHistoryRepair = true
        if (running.info === undefined && entry.info !== undefined) running.info = entry.info
        if ((running.joined === undefined || running.joined.length === 0) && entry.joined?.length) running.joined = [...entry.joined]
        if (running.resumeOrigin === undefined) running.resumeOrigin = rt.holdImOrigin?.(agent.id)
        return undefined
      }
      if (toolHistoryRecovered.has(agent.id)) {
        rt.warn(
          'ds-bot: %s still rejected for orphan tool_use / mismatched tool_result after clean-part recovery (%s); stopping recovery to avoid a loop',
          agent.id,
          String(payload.failure?.message ?? payload.failure?.code ?? 'INVALID_REQUEST').slice(0, 200),
        )
        return undefined
      }
      rt.warn(
        'ds-bot: %s rejected for orphan tool_use / mismatched tool_result (%s); rotating to a clean fresh part',
        agent.id,
        String(payload.failure?.message ?? payload.failure?.code ?? 'INVALID_REQUEST').slice(0, 200),
      )
      const entry = rt.liveOf(agent.id)
      const started = deps.startSwitch(agent, { resume: true, info: entry.info, joined: [...(entry.joined ?? [])], toolHistoryRepair: true, hard: true })
      if (started !== false) entry.switched = true
      return undefined
    }
    const normalizedCode = payload.failure === undefined || payload.failure === null ? code : normalizeFailureCode(payload.failure)
    if (code !== OVERFLOW && code !== REQUEST_TOO_LARGE && code !== 'INVALID_REQUEST'
      && normalizedCode !== OVERFLOW && normalizedCode !== REQUEST_TOO_LARGE) return next()
    await rt.load()
    const { agent } = payload
    if (!rt.isBotSession(agent.id) || switches.has(agent.id) || deps.readOnly() || deps.isStalledSwitchingEntry(agent.id) || !await overflowed(agent, payload.failure)) return next()
    if (isSizeError(payload.failure)) {
      const route = agent.session?.requestHeader?.()?.config
      if (route?.provider && route?.model) {
        const captured = inFlightRouteEpoch.get(agent.id)
        const routeEpoch = captured?.key === `${route.provider}/${route.model}` ? captured.epoch : undefined
        const currentLines = await deps.contextLines(agent.session).catch(() => undefined)
        const isLocal = deps.localPart(agent.session)
        contextRuntime.learnWindowCeiling?.(route, {
          error: payload.failure,
          code: payload.failure?.code,
          status: payload.failure?.status ?? payload.failure?.statusCode,
          message: payload.failure?.message,
          lastInputTokens: isLocal ? undefined : deps.tokensOf(agent.session),
          currentHard: currentLines?.hard,
          currentWindowSource: currentLines?.source,
          routeEpoch,
        })
      }
    }
    if ((autoSwitchChains.get(agent.id)?.resumeSwitches ?? 0) >= AUTO_SWITCH_RESUME_LIMIT) {
      autoSwitchChains.delete(agent.id)
      rt.warn('ds-bot: pausing %s after %d consecutive overflow auto-switches', agent.id, AUTO_SWITCH_RESUME_LIMIT)
      throw new LlmError(`Paused after ${AUTO_SWITCH_RESUME_LIMIT} consecutive automatic part switches without user input. Reply with guidance or click Continue to resume.`, 'TURN_PAUSED_SWITCH_LIMIT')
    }
    if (!await deps.canMakeRoom(agent, [], { activeTurn: true })) {
      const entry = rt.liveOf(agent.id)
      entry.overflowFailure = true
      return next()
    }
    const entry = rt.liveOf(agent.id)
    const started = deps.startSwitch(agent, { resume: true, info: entry.info, joined: [...(entry.joined ?? [])], overflow: true })
    if (started !== false) entry.switched = true
    return undefined
  }

  const onSessionActivity = (request, next) => {
    if (rt.isCheckingIdleActivity?.(request?.sessionId) !== true) keepCurrent(request)
    return next()
  }

  const onAgentStatus = ({ agent, status }) => {
    if (status === 'idle') {
      inFlightRouteEpoch.delete(agent.id)
      rt.retireSettledTasksAfterIdle?.(agent.id)
      if (handoffClaimedTargets.delete(agent.id) && !deps.heldBackInactive()) {
        void Promise.resolve().then(() => {
          if (deps.heldBackInactive()) return
          return deps.heldBack()
        }).catch(error => {
          if (!deps.unloaded(error)) rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error)
        })
      }
    }
    if (status === 'idle' && rt.isBotSession(agent.id)) {
      releaseRescued(agent)
      const end = lastTurnEnd(agent)
      releaseToolHistoryRecovery(agent, end)
      if (end?.data?.reason?.kind === 'error') {
        // Let the old driver finish and replay any wake already latched on it.
        void Promise.resolve().then(() => wakeFailedTurnInbox(agent, end))
          .catch(error => rt.warn('ds-bot: waking queued input in %s after a failed turn failed: %s', agent.id, error))
      } else if (end?.data?.reason?.kind === 'aborted'
        && end.data.reason.reason?.kind === 'hook'
        && end.data.reason.reason.reason === STEER_CUT) {
        // A STEER_CUT abort is always meant to hand off to the steered/queued input;
        // if its latched wake was missed, re-drive remaining inbox once the old driver settles
        // (note: wake() sends waking items as next-turn turns, preferring progress over stranding),
        // and fall through to preset/context checks if nothing remained to wake.
        void Promise.resolve().then(() => {
          if (agent.status !== 'idle' || lastTurnEnd(agent) !== end) return
          if (deps.redriveInbox(agent)) return
          return followPreset(agent).then(() => {
            if (agent.status === 'idle') return checkContext(agent)
          })
        }).catch(error => rt.warn('ds-bot: waking queued input in %s after steer cut failed: %s', agent.id, error))
      } else {
        void followPreset(agent).then(() => {
          if (agent.status === 'idle') return checkContext(agent)
        }).catch(error => rt.warn('ds-bot: context check for %s failed: %s', agent.id, error))
      }
    }
  }

  const onLlmStream = (options, next) => {
    if (options.sessionId !== undefined && options.purpose === undefined && !rt.ownRequest?.(options) && options.provider && options.model) {
      deps.rememberInFlightRoute(options.sessionId, options)
    }
    if (rt.isCacheAffinityRewritten?.(options) || options.sessionId === undefined || options.purpose !== undefined || rt.ownRequest?.(options)) return next()
    const messages = options.messages ?? []
    const since = messages.findLastIndex(message => message.role === 'assistant' || message.role === 'tool') + 1
    const opened = messages.slice(since).filter(message => message.role === 'user' && isWakingSource(message.source))
    const bare = opened.length > 0 && opened.every(message => message.source.kind === SOURCE_KIND && message.source.handoff === true && message.source.resume !== true)
    if (!bare) return next()
    return (async function* acknowledge() {
      yield { type: 'block-start', index: 0, blockType: 'text' }
      yield { type: 'text-delta', index: 0, text: HANDOFF_ACK }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: HANDOFF_ACK } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  }

  return {
    takeOverStep,
    parkClaimedMessages,
    joinSwitch,
    switchBeforeStep,
    folderPlaceOf,
    folderMove,
    followFolder,
    followEngine,
    overflowed,
    recordNoRoom,
    clearHardCooldowns,
    tryIdleContextSwitch,
    checkContext,
    checkLocal,
    lastTurnEnd,
    releaseRescued,
    releaseToolHistoryRecovery,
    wakeFailedTurnInbox,
    keepCurrent,
    chatPage,
    noteDefaultPresetPending,
    finishPresetClear,
    presetSessionsOf,
    applyBotPreset,
    followPreset,
    presetMismatch,
    agentPage,
    openTaskPart,
    forkForegroundPart,
    taskPage,
    onAgentPreStep,
    onSystemPromptAssemble,
    onRequestErrorStuck,
    onRequestErrorOverflow,
    onSessionActivity,
    onAgentStatus,
    onLlmStream,
  }
}
