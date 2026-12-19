import { observeCacheRetention } from './cache-prefix.js'
import {
  ORIGINAL_COMPACT,
  PERMANENT_RETIRE_REASONS,
  canonicalHeadings,
  cardText,
  findMalformedToolHistory,
  handoffReply,
  historyEntry,
  isOrphanToolUseError,
  normalizeNoteHeadings,
  questionReply,
  readReply,
  replyText,
  resolveHeldBackStartupDelayMs,
  viewCardImText,
  viewCardText,
  viewReply,
} from './parts/helpers.js'
import { createPartsState } from './parts/state.js'
import { createPartsCompaction } from './parts/compaction.js'
import { createPartsHandoff } from './parts/handoff.js'
import { createPartsSwitching } from './parts/switching.js'
import { createPartsHistory } from './parts/history.js'
import { createPartsRecovery } from './parts/recovery.js'

export {
  canonicalHeadings,
  cardText,
  findMalformedToolHistory,
  handoffReply,
  historyEntry,
  isOrphanToolUseError,
  normalizeNoteHeadings,
  questionReply,
  readReply,
  replyText,
  resolveHeldBackStartupDelayMs,
  viewCardImText,
  viewCardText,
  viewReply,
}

export function install(rt) {
  const { ctx, config } = rt
  const ps = createPartsState(rt)
  const deps = {}

  const compaction = createPartsCompaction({ rt, ps, deps })
  const handoff = createPartsHandoff({ rt, ps, deps })
  const switching = createPartsSwitching({ rt, ps, deps })
  const history = createPartsHistory({ rt, ps, deps })
  const recovery = createPartsRecovery({ rt, ps, deps })
  Object.assign(deps, compaction, handoff, switching, history, recovery)

  // Preserve exact listener and effect registration order from the original facade.
  ctx.on?.('agent/inbox/inserted', ({ agent, message } = {}) => {
    const id = agent?.id ?? agent?.session?.id
    if (id === undefined || !ps.idleCompactions.has(id)) return
    const kind = message?.source?.kind
    if (kind === 'user' || kind === 'user-question-reply' || kind === 'schedule') compaction.cancelIdleCompaction(id)
  })
  ctx.effect?.(() => () => {
    for (const controller of ps.idleCompactions.values()) {
      if (!controller.signal.aborted) controller.abort(new Error('parts unloaded'))
    }
    ps.idleCompactions.clear()
  }, 'ds-bot: idle compaction cleanup')

  ctx.effect(() => () => {
    for (const engine of ps.adoptedEngines) {
      for (const [key, method] of Object.entries(engine[ORIGINAL_COMPACT] ?? {})) {
        delete engine[key]
        if (engine[key] !== method) engine[key] = method
      }
      delete engine[ORIGINAL_COMPACT]
    }
    ps.adoptedEngines.clear()
  }, 'ds-bot: Bot compaction')
  ctx.on('agent/created', ({ agent }) => { compaction.adoptCompaction(agent) })
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'assistant/message') observeCacheRetention(session)
  })

  rt.noteCutOffTurn = (sessionId, { withoutText, premature }) => {
    if (withoutText || premature) ps.cutOffs.set(sessionId, (ps.cutOffs.get(sessionId) ?? 0) + 1)
    else ps.cutOffs.delete(sessionId)
  }

  ctx.effect(() => () => {
    for (const timer of ps.engineWakes.values()) clearTimeout(timer)
    ps.engineWakes.clear()
  }, 'ds-bot: wake parts that wait for their run mode')

  ctx.on('agent/pre-step', switching.onAgentPreStep, { prepend: true })
  ctx.on('system-prompt/assemble', switching.onSystemPromptAssemble, { prepend: true })
  ctx.on('agent/request-error', switching.onRequestErrorStuck, { prepend: true })
  ctx.on('agent/request-error', switching.onRequestErrorOverflow, { prepend: true })

  ctx.effect(() => {
    const startupDelay = resolveHeldBackStartupDelayMs(config.heldBackStartupDelayMs)
    const timer = startupDelay === null
      ? undefined
      : setTimeout(() => {
          if (handoff.heldBackInactive()) return
          void handoff.heldBack().catch(error => {
            if (!handoff.unloaded(error)) rt.warn('ds-bot: handing on input kept in earlier parts failed: %s', error)
          })
        }, startupDelay)
    timer?.unref?.()
    return () => {
      ps.disposed = true
      clearTimeout(timer)
      clearTimeout(ps.heldRetryTimer)
      ps.heldRetryTimer = undefined
      ps.handoffClaimedTargets.clear()
      return history.disposeChatTails()
    }
  }, 'ds-bot: hand on input kept in earlier parts')

  ctx.on('workspace/session-stop', switching.keepCurrent)
  ctx.on('workspace/session-activity', switching.onSessionActivity)
  ctx.on('agent/status', switching.onAgentStatus)
  ctx.on('llm/stream', switching.onLlmStream)

  history.scheduleTailPermsTighten()
  rt.onBotDelete?.(history.dropBotTail)
  ps.offTailAdopted = rt.onAdopted?.(history.onTailAdopted)
  rt.chatTail = history.getChatTail
  ctx.on('session/event', history.onTailSessionEvent)

  ctx.on?.('agent/disposed', ({ agent }) => {
    const id = agent?.id
    if (id !== undefined && !rt.isBotSession?.(id) && rt.roomOf?.(id) === undefined) {
      recovery.forgetSessionPartsPermanently(id)
    }
  })
  rt.onSessionReleased?.((sessionId, { reason } = {}) => (reason === 'idle-unload'
    ? recovery.releaseVolatilePartRuntime(sessionId)
    : recovery.forgetSessionPartsPermanently(sessionId, {
        keepLocalAgentBinding: !PERMANENT_RETIRE_REASONS.has(reason),
      })))

  Object.assign(rt, {
    clock: ps.clock,
    partsOf: history.partsOf,
    partsOfTask: history.partsOfTask,
    partsOfThread: history.partsOfThread,
    historyEntry,
    partLines: history.partLines,
    noteText: compaction.noteText,
    earlierPage: history.earlierPage,
    chatPage: switching.chatPage,
    agentPage: switching.agentPage,
    taskPage: switching.taskPage,
    displayItems: history.displayItems,
    applySteps: history.applySteps,
    followFolder: switching.followFolder,
    followEngine: switching.followEngine,
    heldBack: handoff.heldBack,
    hasHeldPartDelivery: handoff.hasHeldPartDelivery,
    hasHeldPartSwitchingSource: handoff.hasHeldPartSwitchingSource,
    openTaskPart: switching.openTaskPart,
    forkForegroundPart: switching.forkForegroundPart,
    forgetSessionParts: recovery.forgetSessionParts,
    recoverNewPart: recovery.recoverNewPart,
    recoverGroupNewPart: recovery.recoverGroupNewPart,
    isGroupNewPartActive: recovery.isGroupNewPartActive,
    waitForGroupNewPart: recovery.waitForGroupNewPart,
    recoverMissingSession: recovery.recoverMissingSession,
    restoreStepInput: handoff.restore,
    redriveInbox: handoff.redriveInbox,
    removeInboxMessageForMove: handoff.removeMessageForMove,
    cancelIdleCompaction: compaction.cancelIdleCompaction,
    isSwitchingPart: id => ps.switches.has(id),
    isSamePartStalledSwitch: handoff.isSamePartStalledSwitch,
    hasPendingPartSwitch: handoff.hasPendingPartSwitch,
    isCheckingContext: id => ps.checking.has(id) || ps.condensing.has(id),
    isCompactingPart: id => ps.condensing.has(id),
    isMovingInboxMessage: id => id !== undefined && ps.movingInboxMessages.has(id),
    applyBotPreset: switching.applyBotPreset,
    noteDefaultPresetPending: switching.noteDefaultPresetPending,
    sessionTokens: session => compaction.tokensOf(session),
    switchJobs: () => ps.switches.values(),
    clearAutoSwitchChain: handoff.clearAutoSwitchChain,
    clearPartSwitchBackoff: handoff.clearPartSwitchBackoff,
    retryStalledPartSwitches: handoff.retryStalledPartSwitches,
    clearToolHistoryRecovery: handoff.clearToolHistoryRecovery,
  })
}

export function partsRoutes(rt) {
  return {
    'group-new-part': {
      handler: async ({ body }) => {
        await rt.load()
        const roomId = typeof body?.roomId === 'string' ? body.roomId.trim() : ''
        if (roomId === '') throw Object.assign(new Error('Unknown group chat'), { code: 'bot/invalid' })
        let botIds
        if (body?.botIds !== undefined) {
          if (!Array.isArray(body.botIds) || body.botIds.length === 0) {
            throw Object.assign(new Error('Choose at least one group member'), { code: 'bot/invalid' })
          }
          botIds = body.botIds.map(id => (typeof id === 'string' ? id.trim() : ''))
          if (botIds.some(id => id === '')) {
            throw Object.assign(new Error('Unknown group member'), { code: 'bot/invalid' })
          }
        }
        return rt.recoverGroupNewPart(roomId, botIds === undefined ? {} : { botIds })
      },
    },
  }
}
