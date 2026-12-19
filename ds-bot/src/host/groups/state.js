import { createHash } from 'node:crypto'
import { createRoomReports } from '../room-reports.js'

export function createGroupsState(rt, deps) {
  const bookOf = roomId => `group-${roomId}`
  const persistedCheck = (book) => {
    if (typeof rt.ledger?.persistedSnapshot === 'function') {
      const check = rt.ledger.persistedSnapshot(book)
      if (typeof check === 'function') return check
    }
    if (typeof rt.ledger?.isPersisted === 'function') {
      return record => rt.ledger.isPersisted(book, record) === true
    }
    return () => true
  }
  const activityContexts = new Map()
  const writes = () => rt.readOnly?.() === undefined
  const db = () => rt.coordDb ?? null
  const existingDb = () => (typeof rt.existingCoordDb === 'function' ? rt.existingCoordDb() : db())
  const writableDb = () => {
    const handle = db()
    if (handle === null || handle.isClosed?.() || handle.readonly || !writes()) return null
    return handle
  }
  const existingWritableDb = () => {
    const handle = existingDb()
    if (handle === null || handle.isClosed?.() || handle.readonly || !writes()) return null
    return handle
  }
  const saveSoon = () => void rt.save().catch(() => {})
  const oldLogName = id => (/^[\w-]{1,128}$/.test(id) ? id : createHash('sha256').update(String(id)).digest('hex').slice(0, 32))
  const reconciled = new WeakSet()
  const reconciledReadOnlyLen = new WeakMap()
  const rowsDerivedCache = new WeakMap()
  const handoverIndexCache = new WeakMap()
  const backfilled = new Set()
  const backfilling = new Map()
  const roomLineListeners = new Set()
  const lineWrites = new Map()
  const inFlightRoomDrains = new Map()
  const pendingSessionHandovers = new Map()
  const sessionClaimedSeqs = new Map()
  const sessionClaimedGen = new Map()
  const cleanLiveRoomScans = new Map()
  const pendingLedgerStateCache = new WeakMap()
  const supersededSeqsCache = new WeakMap()
  const legacyLedgerIndexCache = new WeakMap()
  const unhandledTurnScanCache = new WeakMap()
  const unpersistedRoomSupersedes = new Map()
  const sessionTurnWaiters = new Map()
  const inFlightRecoveredDispatches = new Map()
  const failedRoomLedgerHandovers = new Map()
  const pendingColdRoomReconstructions = new Set()
  const permanentlyUnverifiablePendingSeqs = new Map()
  const reconstructingRoomLedger = new Map()
  const rewakeAfterStrippedPreStep = new Map()
  const ROOM_LEDGER_RETRY_DELAYS_MS = [200, 400, 800, 1_600, 3_000, 5_000, 10_000, 30_000]
  const pendingRoomLedgerRetries = new Map()
  const activeRoomLedgerRecoveries = new Map()
  const inFlightPreStepRoomMessages = new Map()
  const activeGroupDeliveries = new Map()
  const pendingRoomPosts = new Map()
  const creatingGroupSessions = new Map()
  const DELEGATION_ACTIVE_LIMIT = 100
  const DELEGATION_RECENT_LIMIT = 12
  const DELEGATION_RECENT_QUERY_LIMIT = 60
  const externalInviteExchanges = new Map()
  const externalInviteByExchange = exchangeId => externalInviteExchanges.get(exchangeId)
  const inviteAwaitsTurn = slot => ['working', 'waiting-approval', 'waiting-answer'].includes(slot.status)
  const activeInvites = new Map()
  const pendingLateTurnInvites = new Map()
  const pendingLateTurnDeliveries = new Map()
  const endedLateRoomExchanges = new Set()
  const inflightDequeuedPosts = new Map()
  const stoppedDequeuedPosts = new WeakSet()
  const roomStopGen = new Map()
  const roomRoundSeq = new Map()
  const sessionTurnSeq = new Map()
  const explicitCallsByExchange = new Map()
  const atHintAt = new Map()
  const AT_HINT_GAP_MS = 60_000
  const missedExchanges = new Set()
  const pendingQueuedChildRelays = new Map()
  const turnEndParkedCallers = new Map()
  const deliveredResultWakes = new Set()
  const synthesisWakeSeq = new Map()
  const retryingRoomSessions = new Set()
  const warnedWedgedRoomWorks = new Set()
  const adoptedRoomMonitors = new Map()
  const pendingResumedRoomWorks = new Map()
  const laterPosts = new Map()
  const finalizing = new Set()
  const roundRuns = new Map()
  const stoppedFinishing = new Set()
  const DISPOSE_ROUND_WAIT_MS = 2_000
  const presented = new Map()
  const held = new Map()
  const stoppingRoomDepth = new Map()
  const activeStopGuards = new Map()
  const strippedPreStepByTurn = new Map()

  const gs = {
    bookOf,
    persistedCheck,
    activityContexts,
    writes,
    db,
    existingDb,
    writableDb,
    existingWritableDb,
    saveSoon,
    oldLogName,
    reconciled,
    reconciledReadOnlyLen,
    rowsDerivedCache,
    handoverIndexCache,
    backfilled,
    backfilling,
    roomLineListeners,
    lineWrites,
    inFlightRoomDrains,
    pendingSessionHandovers,
    sessionClaimedSeqs,
    sessionClaimedGen,
    cleanLiveRoomScans,
    pendingLedgerStateCache,
    supersededSeqsCache,
    legacyLedgerIndexCache,
    unhandledTurnScanCache,
    unpersistedRoomSupersedes,
    sessionTurnWaiters,
    inFlightRecoveredDispatches,
    failedRoomLedgerHandovers,
    pendingColdRoomReconstructions,
    permanentlyUnverifiablePendingSeqs,
    reconstructingRoomLedger,
    rewakeAfterStrippedPreStep,
    ROOM_LEDGER_RETRY_DELAYS_MS,
    pendingRoomLedgerRetries,
    activeRoomLedgerRecoveries,
    inFlightPreStepRoomMessages,
    activeGroupDeliveries,
    pendingRoomPosts,
    creatingGroupSessions,
    DELEGATION_ACTIVE_LIMIT,
    DELEGATION_RECENT_LIMIT,
    DELEGATION_RECENT_QUERY_LIMIT,
    externalInviteExchanges,
    externalInviteByExchange,
    inviteAwaitsTurn,
    activeInvites,
    pendingLateTurnInvites,
    pendingLateTurnDeliveries,
    endedLateRoomExchanges,
    inflightDequeuedPosts,
    stoppedDequeuedPosts,
    roomStopGen,
    roomRoundSeq,
    sessionTurnSeq,
    explicitCallsByExchange,
    atHintAt,
    AT_HINT_GAP_MS,
    missedExchanges,
    pendingQueuedChildRelays,
    turnEndParkedCallers,
    deliveredResultWakes,
    synthesisWakeSeq,
    retryingRoomSessions,
    warnedWedgedRoomWorks,
    roomReports: null,
    adoptedRoomMonitors,
    pendingResumedRoomWorks,
    laterPosts,
    finalizing,
    disposed: false,
    roundRuns,
    stoppedFinishing,
    DISPOSE_ROUND_WAIT_MS,
    presented,
    held,
    stoppingRoomDepth,
    activeStopGuards,
    strippedPreStepByTurn,
  }
  gs.roomReports = createRoomReports(rt, {
    hasActiveRoomCalls: (...args) => deps.hasActiveRoomCalls(...args),
    exitMemberRoomCalls: (room, botId) => deps.exitMemberRoomCalls(room, botId),
    activeInRoom: (...args) => deps.activeInRoom(...args),
    runningRound: roomId => deps.runningRound(roomId),
    isFinalizing: roomId => finalizing.has(roomId),
    isDisposed: () => gs.disposed,
    laterPostsOf: roomId => laterPosts.get(roomId) ?? [],
    bookOf,
    ensureRoomLog: (...args) => deps.ensureRoomLog(...args),
    rowOf: (...args) => deps.rowOf(...args),
    saveSoon,
    nextRoomSeq: (...args) => deps.nextRoomSeq(...args),
  })
  return gs
}
