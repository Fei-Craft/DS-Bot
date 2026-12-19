// Group chats: facade wiring focused domain factories under ./groups/.
import {
  lineText,
  stripOwnName,
  isPass,
  lineWriteKeyOf,
  mentionsIn,
  referenceNote,
  extractGroupSessionLines,
  alignGroupSessionLines,
} from './groups/helpers.js'
import { createGroupsState } from './groups/state.js'
import { createGroupLedgerContext } from './groups/ledger-context.js'
import { createGroupDelegation } from './groups/delegation.js'
import { createGroupRounds } from './groups/rounds.js'
import { createGroupTools } from './groups/tools.js'
import { createGroupPosting } from './groups/posting.js'
import { createGroupStopping } from './groups/stopping.js'
import { createGroupRecovery } from './groups/recovery.js'

export {
  lineText,
  stripOwnName,
  isPass,
  lineWriteKeyOf,
  mentionsIn,
  referenceNote,
  extractGroupSessionLines,
  alignGroupSessionLines,
}

export function install(rt) {
  const { ctx } = rt
  const deps = {}
  const gs = createGroupsState(rt, deps)

  const ledgerContext = createGroupLedgerContext({ rt, gs, deps })
  const delegation = createGroupDelegation({ rt, gs, deps })
  const rounds = createGroupRounds({ rt, gs, deps })
  const tools = createGroupTools({ rt, gs, deps })
  const posting = createGroupPosting({ rt, gs, deps })
  const stopping = createGroupStopping({ rt, gs, deps })
  const recovery = createGroupRecovery({ rt, gs, deps })
  Object.assign(deps, ledgerContext, delegation, rounds, tools, posting, stopping, recovery)

  rt.groupActivityContext = ledgerContext.rt_groupActivityContext
  rt.ledger.importer('group-', ledgerContext.importLegacyGroupBook)
  rt.ensureRoomLog = ledgerContext.ensureRoomLog
  rt.lineWriteKeysOf = ledgerContext.rt_lineWriteKeysOf
  Object.assign(rt, {
    keepGroupLine: ledgerContext.keepGroupLine,
    dropGroupLines: ledgerContext.dropGroupLines,
    groupRows: ledgerContext.groupRows,
    groupRowsView: ledgerContext.rowsView,
    groupRelayReplies: ledgerContext.groupRelayReplies,
    groupSearch: ledgerContext.groupSearch,
    projectRoomLine: ledgerContext.projectRoomLine,
    findRoomLedgerRpc: ledgerContext.findRoomLedgerRpc,
    roomLedgerGen: ledgerContext.roomLedgerGen,
    pruneCommittedRoomInbox: ledgerContext.pruneCommittedRoomInbox,
    isRoomIdentityCancelled: ledgerContext.rt_isRoomIdentityCancelled,
    logRoom: ledgerContext.rt_logRoom,
    roomsMatchingVault: ledgerContext.rt_roomsMatchingVault,
    roomOverflow: delegation.roomOverflow,
    scrubGroupVaultPosts: ledgerContext.rt_scrubGroupVaultPosts,
    onRoomLine: ledgerContext.rt_onRoomLine,
    backfillGroupLog: ledgerContext.backfillGroupLog,
    filterGroupLines: ledgerContext.rt_filterGroupLines,
    groupLinesAfter: ledgerContext.rt_groupLinesAfter,
    groupLine: ledgerContext.rt_groupLine,
    searchGroupLog: ledgerContext.rt_searchGroupLog,
  })
  rt.noteGroupFailure = delegation.noteGroupFailure
  rt.subagentFailureNotice = delegation.noteHelperFailure
  rt.roomFolderNotice = delegation.roomFolderNotice
  rt.wakeRoomClarification = delegation.wakeRoomClarification
  rt.onRoomDelete?.(delegation.onRoomDelete)
  rt.roomDelegationsView = delegation.roomDelegationsView
  rt.finishLateRoomExchange = delegation.finishLateRoomExchange
  rt.roomStopGenOf = delegation.rt_roomStopGenOf
  rt.scanGroupInvites = delegation.scanGroupInvites
  rt.markExplicitRoomCall = delegation.rememberExplicitCall
  rt.activeRoomBatchKey = delegation.activeWorkIdForSession
  rt.hasPendingRoomChildWork = delegation.hasPendingChildWork
  rt.isRoomMemberActive = delegation.isRoomMemberActive
  rt.reconcileWedgedRoomWorks = delegation.reconcileWedgedRoomWorks
  rt.retryRoomMember = delegation.retryRoomMember
  rt.ensureGroupMemberSession = delegation.groupSessionFor
  rt.settleRoomBatches = delegation.rt_settleRoomBatches
  rt.touchRoomTurn = rounds.rt_touchRoomTurn
  rt.abortRoomWaiters = rounds.rt_abortRoomWaiters
  rt.failRoomTurn = rounds.rt_failRoomTurn
  rt.settleUnadmittedRoomCall = rounds.rt_settleUnadmittedRoomCall
  rt.yieldRoomTurn = rounds.rt_yieldRoomTurn
  rt.touchRoomWorkGrace = rounds.rt_touchRoomWorkGrace
  rt.workRoomTurn = rounds.rt_workRoomTurn
  rt.nudgeRoom = rounds.rt_nudgeRoom
  rt.clearRoomIdleStreak = rounds.rt_clearRoomIdleStreak
  rt.resumeRoomPause = rounds.resumeRoomPause
  rt.roomActive = rounds.rt_roomActive
  rt.roomRounds = rounds.rt_roomRounds
  rt.stopRoomRound = rounds.rt_stopRoomRound
  ctx.effect(rounds.effect_1, 'ds-bot: group rounds')
  ctx.on('session/event', rounds.onEvent_1)
  rt.clearGroupPresented = rounds.rt_clearGroupPresented
  rt.teamTools.push(tools.tool_1)
  rt.teamTools.push(tools.tool_2)
  rt.teamTools.push(tools.tool_3)
  rt.postToRoom = posting.postToRoom
  rt.lateRoomReply = posting.lateRoomReply
  rt.callsRoomMember = posting.rt_callsRoomMember
  rt.forgetHeldSteps = posting.forgetHeldSteps
  ctx.effect(posting.effect_2, 'ds-bot: group step lines')
  rt.withoutLocalRoomRetryEchoes = posting.rt_withoutLocalRoomRetryEchoes
  rt.roomStepText = posting.rt_roomStepText
  rt.takeRoomSteps = posting.rt_takeRoomSteps
  rt.withRoomSteps = posting.rt_withRoomSteps
  rt.postRoomStep = posting.rt_postRoomStep
  rt.dropRoomStepEcho = posting.rt_dropRoomStepEcho
  rt.stopMemberWork = stopping.stopMemberWork
  rt.stopOtherRoomWork = stopping.stopOtherRoomWork
  rt.stopRoomWork = stopping.stopRoomWork
  Object.assign(rt, {
    workingInRoom: delegation.workingIn,
    roomBatchPending: stopping.rt_roomBatchPending,
    openRoomCall: delegation.openRoomCall,
    checkRoomProgressStagnation: delegation.checkProgressStagnation,
    checkRoomCallCycle: stopping.rt_checkRoomCallCycle,
    reconcileStoppedRoomTask: stopping.rt_reconcileStoppedRoomTask,
  })
  rt.lateRoomFailure = stopping.lateRoomFailure
  rt.abortRoomClarification = stopping.abortRoomClarification
  rt.greetRoom = stopping.greetRoom
  rt.recoverPendingRoomLedgerDispatches = recovery.recoverPendingRoomLedgerDispatches
  ctx.effect(recovery.effect_3, 'ds-bot: clean room scan cache on agent dispose')
  ctx.on('agent/created', recovery.onEvent_2)
  ctx.on('session/event', recovery.onEvent_3)
  ctx.on('agent/status', recovery.onEvent_4)
  ctx.on('agent/pre-step', recovery.onEvent_5)
  ctx.on('llm/stream', recovery.onEvent_6)
}
