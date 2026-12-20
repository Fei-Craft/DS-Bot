// Shared runtime state container for the DSH execution adapter domains.
import { SCHEDULER_RECONCILE_INTERVAL_MS } from './helpers.js'

export function createDshAdapterState() {
  return {
    workSettledListeners: new Set(),
    promptGates: [],
    activeClaims: new Map(),
    activeWorkClaims: new Map(),
    heldAdoptions: new Map(),
    adoptionRecoveryClaims: new Map(),
    heldAdoptionRetryTimers: new Map(),
    adoptionActivationRetryAttempts: new Map(),
    stoppingWorkIds: new Map(),
    fallbackYieldedSessions: new Map(),
    recentFallbackYieldTurns: new Map(),
    pendingFallbackNoteAcks: new Map(),
    turnDeliveryEvidence: new Map(),
    latestObservedTurn: new Map(),
    turnObservedUserMessages: new Map(),
    preStepAcceptedContinuations: new Set(),
    pendingContinuationFlushes: new Map(),
    pendingCommittedNoteFlushes: new Map(),
    emittedWorkRefs: new WeakSet(),
    appendedNativeNotes: new WeakMap(),
    sessionNoteEventCache: new WeakMap(),
    sessionNoteCacheById: new Map(),
    disposed: false,
    pumping: null,
    pendingPumpAll: false,
    pendingBotIds: new Set(),
    pendingWorkIds: new Set(),
    pendingAttachWorks: new Set(),
    dispatchingWorkCounts: new Map(),
    pendingTurnVerifications: new Map(),
    pendingStrandedVerifications: new Map(),
    retryTimer: null,
    retryDelayMs: 0,
    pendingContinuationRetryTimer: null,
    pendingContinuationRetryDelayMs: 0,
    reconcileTimer: null,
    idleWatchers: new Set(),
    transientRetryTimers: new Map(),
    timerCleanupHooked: new WeakSet(),
    coordDbUnsubscribers: [],
    transientRetryRestoreNeeded: true,
    continuationPumps: new Map(),
    pendingContinuationRebinds: new Map(),
    pendingContinuationScan: null,
    quietReconcileTicks: 0,
    currentReconcileIntervalMs: SCHEDULER_RECONCILE_INTERVAL_MS,
    dispatchErrorListeners: new Map(),
    adoptionChains: new Map(),
    // Single-flight coalescing for cold `sessionQuery.observeSession` reads. DSH's
    // `SessionObservationReader` has a small LRU cache (5 entries) and does not coalesce
    // concurrent cold misses; sharing an in-flight read avoids parallel full-log parses of
    // the same cold `.jsonl` file while still honoring each caller's independent AbortSignal.
    inFlightColdObservations: new Map(), // sessionId -> { query, controller, waiters, done, promise }
  }
}
