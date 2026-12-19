import { join } from 'node:path'
import { install as ensureContextRuntime } from '../context-runtime.js'
import { createClock } from '../text.js'

export function createPartsState(rt) {
  const { config } = rt
  const contextRuntime = rt.contextRuntime ?? ensureContextRuntime(rt)
  const clock = createClock(config.timeZone)
  const RECENT_TOKENS = config.handoffRecentTokens ?? 16_384
  const LIST_TOKENS = config.handoffListTokens ?? 4_096
  const tailDir = typeof rt.home === 'string' && rt.home !== '' ? join(rt.home, 'chat-tails') : undefined

  const partBase = {
    get: sessionId => contextRuntime.partBaseOf(sessionId),
    set: (sessionId, value) => contextRuntime.setPartBase(sessionId, value),
  }
  const deferredPrune = {
    has: sessionId => contextRuntime.deferredPruneOf(sessionId),
    add: sessionId => contextRuntime.setDeferredPrune(sessionId, true),
    delete: sessionId => contextRuntime.setDeferredPrune(sessionId, false),
  }
  const cliCompactions = {
    get: sessionId => contextRuntime.cliCompactionsOf(sessionId),
    set: (sessionId, count) => contextRuntime.setCliCompactions(sessionId, count),
  }

  return {
    RECENT_TOKENS,
    LIST_TOKENS,
    contextRuntime,
    clock,
    tailDir,
    measureWarned: false,
    disposed: false,
    heldRetryTimer: undefined,
    heldRetryCount: 0,
    tailsAcceptingWrites: true,
    tailsDisposed: false,
    tailPermsTightened: false,
    tailPermsLoadWired: false,
    tailPermSweep: undefined,
    tailDirLinkWarned: false,
    offTailAdopted: undefined,
    adoptedEngines: new Set(),
    condensing: new Set(),
    idleCompactions: new Map(),
    switchRanges: new Map(),
    compactingRanges: new Map(),
    switches: new Map(),
    folderRetry: new Map(),
    rescued: new Map(),
    toolHistoryRecovered: new Map(),
    freshParts: new Map(),
    partBase,
    noteFailures: new Map(),
    roomRetry: new Map(),
    midTurnCondensed: new Set(),
    deferredSwitch: new Set(),
    deferredPrune,
    checking: new Set(),
    cliCompactions,
    condensedUnmeasured: new Set(),
    inFlightRouteEpoch: new Map(),
    cutOffs: new Map(),
    engineRetry: new Map(),
    engineWakes: new Map(),
    hardPreStepBackoff: new Map(),
    movingInboxMessages: new Set(),
    switchFailures: new Map(),
    handoffClaimedTargets: new Set(),
    heldBackRuns: new Map(),
    activeHeldSources: new Set(),
    autoSwitchChains: new Map(),
    tails: new Map(),
    fillingTails: new Map(),
    staleLiveOverlays: new Map(),
    staleRefreshPending: new Set(),
    pendingPresentedTail: new Set(),
    incompleteTails: new Set(),
    incompleteRetryAt: new Map(),
    cappedTails: new Set(),
    verifiedTails: new Set(),
    pendingVerifyTails: new Map(),
    inheritedTails: new Map(),
    pendingTailTurns: new Map(),
    pendingTailFlushes: new Map(),
    deletingBots: new Set(),
    tailWriteSeq: new Map(),
    tailWrites: new Map(),
    pendingTailSnapshots: new Map(),
    groupNewPartLocks: new Map(),
    recoveringMissing: new Map(),
  }
}
