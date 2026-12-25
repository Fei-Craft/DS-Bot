import { describe, it, afterEach } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SOURCE_KIND } from '../src/host/constants.js'
import { install as installCoordDb } from '../src/host/coordination-db.js'
import { install as installAdapter } from '../src/host/dsh-adapter.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'

const tempDirs = []
const disposers = []

afterEach(() => {
  while (disposers.length > 0) {
    try { disposers.pop()() } catch { /* ignore test cleanup errors */ }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    try { rmSync(dir, { recursive: true, force: true }) } catch { /* ignore */ }
  }
})

function makeHome() {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-adapter-rel-sched-'))
  tempDirs.push(dir)
  return dir
}

function makeFakeAgent(sessionId, { status = 'idle', log = [] } = {}) {
  const followups = []
  const cancelled = []
  const session = {
    id: sessionId,
    get seq() { return log.length },
    eventAt(index) { return log[index] },
  }
  return {
    id: sessionId,
    status,
    session,
    log,
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(id) {
        for (const list of [this.nextStep, this.nextTurn]) {
          const at = list.findIndex(m => m.id === id)
          if (at !== -1) {
            list.splice(at, 1)
            return true
          }
        }
        return false
      },
    },
    capabilities: {},
    followup(msg, opts) { followups.push({ msg, opts }) },
    followups,
    cancelled,
    cancel(reason) { cancelled.push(reason) },
  }
}

function makeHarness({ agents = new Map(), overrides = {} } = {}) {
  const home = makeHome()
  const listeners = new Map()
  const cleanups = []
  const warnings = []

  const ctx = {
    sessionController: { capabilities: {} },
    sessions: { async flush() {} },
    on(event, handler) {
      const list = listeners.get(event) ?? []
      list.push(handler)
      listeners.set(event, list)
      return () => {
        const arr = listeners.get(event)
        const at = arr?.indexOf(handler) ?? -1
        if (at !== -1) arr.splice(at, 1)
      }
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') cleanups.push(cleanup)
      return () => cleanup?.()
    },
    get(service) {
      if (service === 'agents') {
        return {
          get: id => agents.get(id),
          list: () => [...agents.values()],
        }
      }
      return undefined
    },
    async runHook(event, payload, terminalNext) {
      const handlers = listeners.get(event) ?? []
      let idx = 0
      const next = async () => {
        if (idx < handlers.length) return handlers[idx++](payload, next)
        return terminalNext()
      }
      return next()
    },
    dispose() {
      while (cleanups.length > 0) cleanups.pop()()
    },
  }

  const rt = {
    ctx,
    home,
    schedulerReconcileIntervalMs: 0,
    readOnly: () => undefined,
    warn(fmt, ...args) {
      let i = 0
      const rendered = typeof fmt === 'string'
        ? fmt.replace(/%[sdj]/g, () => String(args[i++]))
        : [fmt, ...args].map(String).join(' ')
      warnings.push(rendered)
    },
    resolveAgent: async id => agents.get(id),
    botOf: id => ({ id, name: `Bot-${id}` }),
    ...overrides,
  }

  installSessionLifecycle(rt)
  installCoordDb(rt)
  installAdapter(rt)
  disposers.push(() => {
    ctx.dispose()
    if (rt.coordDb && !rt.coordDb.isClosed()) rt.coordDb.close()
  })

  return { home, ctx, rt, agents, warnings }
}

function createStrandedRunningWork(coordDb, { botId, sessionId, logicalAddress, deliveryKey = `dk-${botId}`, claimToken = `ct-${botId}`, withUnreadFollowUp = true }) {
  const { work } = coordDb.createWork({
    botId,
    kind: 'task',
    sessionId,
    logicalAddress,
    priority: 'interactive',
  })
  coordDb.receiveMessage({
    workId: work.workId,
    kind: 'request',
    bodyPreview: 'initial prompt',
    payload: { text: 'initial prompt' },
    wake: true,
  })
  const claim = coordDb.claimReady({ workId: work.workId })
  assert.ok(claim, `expected ready claim for ${work.workId}`)
  coordDb.beginDeliveryAttempt({
    workId: work.workId,
    claimToken: claim.claimToken,
    idempotencyKey: deliveryKey,
    sessionId,
  })
  if (withUnreadFollowUp) {
    // Newer unread waking input arriving after the claimed watermark lets
    // `recoverStrandedRunningWork` synchronously requeue an idle stranded work.
    coordDb.receiveMessage({
      workId: work.workId,
      kind: 'request',
      bodyPreview: 'follow-up answer',
      payload: { text: 'follow-up answer' },
      wake: true,
    })
  }
  const row = coordDb.getWork(work.workId)
  assert.equal(row.status, 'running')
  return { work: row, claimToken: claim.claimToken ?? claimToken, deliveryKey }
}

describe('dsh-adapter rt.onSessionReleased cleanup', () => {
  it('preserves active claims, fallback yields, and adoption recovery on idle-unload while invalidating note cache', async () => {
    const logA = [{ seq: 0, type: 'assistant/message', data: {} }]
    const agentA = makeFakeAgent('sess-a', { status: 'running', log: logA })
    const agentB = makeFakeAgent('sess-b', { status: 'idle' })
    const agents = new Map([
      ['sess-a', agentA],
      ['sess-b', agentB],
    ])
    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        chatOwners: new Map([['sess-a', 'bot-a']]),
        chatOf: botId => (botId === 'bot-a' ? 'sess-a' : undefined),
      },
    })

    // 1. Seed fallbackYieldedSessions -> recentFallbackYieldTurns via turn/ended on turn 1.
    rt.yieldToolTurn({ sessionId: 'sess-a' }, 'ask_back')
    assert.equal(rt.wasFallbackYielded('sess-a', 1), true)
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-a', turn: 1, reasonKind: 'completed' })
    assert.equal(rt.wasFallbackYielded('sess-a', 1), true)

    // 2. Seed an active claim on sess-a via adoptActiveDelivery.
    const { work: workA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-a',
      sessionId: 'sess-a',
      deliveryKey: 'dk-a',
    })
    const adoptRes = await rt.adoptActiveDelivery(workA, 'sess-a', { status: 'running', consumed: true, turn: 2 })
    assert.equal(adoptRes.adopted, true)
    assert.equal(rt.hasActiveSessionClaim('sess-a'), true)
    assert.equal(rt.hasActiveWorkClaim(workA.workId), true)

    // 3. Seed adoptionRecoveryClaims targeting sess-a via noteHeldPartDeliveryRecovery.
    const { work: workHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held',
      sessionId: 'sess-a',
      deliveryKey: 'dk-held',
    })
    assert.equal(rt.noteHeldPartDeliveryRecovery(workHeld, 'sess-a'), true)
    assert.equal(rt.recoverStrandedRunningWork(workHeld.workId).reason, 'in_flight')

    // 4. Populate sessionNoteEventCache via agent/pre-step on sess-a.
    const { work: fgWork } = rt.coordDb.createWork({
      botId: 'bot-a',
      kind: 'foreground',
      sessionId: 'sess-a',
    })
    rt.coordDb.receiveMessage({
      workId: fgWork.workId,
      kind: 'note',
      dedupKey: 'note-idle-1',
      dshIdempotencyKey: 'note-idle-1',
      bodyPreview: 'Silent note',
      payload: { renderedText: 'Silent note' },
      wake: false,
    })
    logA.push({ seq: 1, type: 'assistant/message', data: {} })
    await ctx.runHook('agent/pre-step', { agent: agentA, step: 1, messages: [] }, async () => ({ messages: [] }))
    // Mutate middle entry after cursor advanced; only cache invalidation can see it.
    logA[0] = { seq: 0, type: 'user/message', data: { source: { kind: 'bot', form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-idle-1' } } }

    // Fire idle-unload.
    assert.equal(rt.releaseSession('sess-a', { reason: 'idle-unload', force: true }), true)

    // Must preserve active claim, fallback yield turn marker, and adoption recovery claim.
    assert.equal(rt.hasActiveSessionClaim('sess-a'), true, 'idle-unload must not clear activeClaims')
    assert.equal(rt.hasActiveWorkClaim(workA.workId), true, 'idle-unload must not clear activeWorkClaims')
    assert.equal(rt.wasFallbackYielded('sess-a', 1), true, 'idle-unload must not clear recentFallbackYieldTurns')
    assert.equal(rt.recoverStrandedRunningWork(workHeld.workId).reason, 'in_flight', 'idle-unload must not clear adoptionRecoveryClaims')

    // Note event cache MUST have been invalidated so pre-step sees the mutated log and skips duplicating the note.
    const afterIdlePreStep = await ctx.runHook('agent/pre-step', { agent: agentA, step: 1, messages: [] }, async () => ({ messages: [] }))
    assert.equal(afterIdlePreStep.messages.length, 0, 'idle-unload must invalidate sessionNoteEventCache')
  })

  it('clears all session-indexed maps on permanent release without disturbing other sessions or moved part claims', async () => {
    const agentOld = makeFakeAgent('sess-old', { status: 'running' })
    const agentNew = makeFakeAgent('sess-new', { status: 'running' })
    const agentOther = makeFakeAgent('sess-other', { status: 'running' })
    const agents = new Map([
      ['sess-old', agentOld],
      ['sess-new', agentNew],
      ['sess-other', agentOther],
    ])
    const { rt } = makeHarness({ agents })

    // Work 1 stays bound to sess-old (will be cleaned up on permanent release).
    const { work: workOld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-old',
      sessionId: 'sess-old',
      deliveryKey: 'dk-old',
    })
    await rt.adoptActiveDelivery(workOld, 'sess-old', { status: 'running', consumed: true, turn: 3 })
    assert.equal(rt.hasActiveSessionClaim('sess-old'), true)
    assert.equal(rt.hasActiveWorkClaim(workOld.workId), true)

    // Work 2 lives on sess-other (must remain untouched).
    const { work: workOther } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-other',
      sessionId: 'sess-other',
      deliveryKey: 'dk-other',
    })
    await rt.adoptActiveDelivery(workOther, 'sess-other', { status: 'running', consumed: true, turn: 1 })

    // Seed fallback yield markers on both sess-old and sess-other.
    rt.yieldToolTurn({ sessionId: 'sess-old' }, 'ask_back')
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-old', turn: 3, reasonKind: 'completed' })
    rt.yieldToolTurn({ sessionId: 'sess-old' }, 'ask_back')
    rt.yieldToolTurn({ sessionId: 'sess-other' }, 'ask_back')
    assert.equal(rt.wasFallbackYielded('sess-old', 3), true)
    assert.equal(rt.wasFallbackYielded('sess-other', 1), true)

    // Re-attach workOld claim on sess-old and open turn 4 evidence + latestObservedTurn.
    const latestWorkOld = rt.coordDb.getWork(workOld.workId)
    await rt.adoptActiveDelivery(latestWorkOld, 'sess-old', { status: 'running', consumed: true, turn: 4 })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-old', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-old',
      turn: 4,
      source: { idempotencyKey: 'dk-old' },
    })

    // Seed adoptionRecoveryClaims targeting sess-old (via noteHeldPartDeliveryRecovery).
    const { work: workHeldOld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-old',
      sessionId: 'sess-old',
      deliveryKey: 'dk-held-old',
    })
    assert.equal(rt.noteHeldPartDeliveryRecovery(workHeldOld, 'sess-old'), true)
    assert.equal(rt.recoverStrandedRunningWork(workHeldOld.workId).reason, 'in_flight')

    // Permanently release sess-old.
    assert.equal(rt.releaseSession('sess-old', { reason: 'archived', force: true }), true)

    assert.equal(rt.hasActiveSessionClaim('sess-old'), false, 'permanent release must clear activeClaims')
    assert.equal(rt.hasActiveWorkClaim(workOld.workId), false, 'permanent release must clear activeWorkClaims')
    assert.equal(rt.wasFallbackYielded('sess-old', 3), false, 'permanent release must clear fallbackYieldedSessions and recentFallbackYieldTurns')

    // adoptionRecoveryClaims for sess-old must be cleared so workHeldOld is no longer stuck in_flight.
    agentOld.status = 'idle'
    const postReleaseRecovery = rt.recoverStrandedRunningWork(workHeldOld.workId)
    assert.notEqual(postReleaseRecovery.reason, 'in_flight', 'permanent release must clear adoptionRecoveryClaims for released session')

    // latestObservedTurn for sess-old must be cleared: previously turn 4 was active/recorded,
    // after permanent release seeding evidence for an older turn (e.g. turn 2) is no longer blocked
    // by stale latestObservedTurn.
    const liveEntry = { turn: -1 }
    rt.live = new Map([['sess-old', liveEntry]])
    rt.seedAdoptedLiveTurnEvidence('sess-old', 'dk-fresh', { status: 'running', consumed: true, turn: 2 })
    assert.equal(liveEntry.turn, 2, 'permanent release must clear latestObservedTurn')

    // Unrelated session sess-other must be completely intact.
    assert.equal(rt.hasActiveSessionClaim('sess-other'), true)
    assert.equal(rt.hasActiveWorkClaim(workOther.workId), true)
    assert.equal(rt.wasFallbackYielded('sess-other', 1), true)

    // Verify part-switched release does NOT clear a claim already moved to the successor part.
    const { work: workMoved, claimToken: movedToken } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-moved',
      sessionId: 'sess-old',
      deliveryKey: 'dk-moved',
    })
    await rt.adoptActiveDelivery(workMoved, 'sess-old', { status: 'running', consumed: true, turn: 5 })
    rt.movePartDeliveryClaim(
      {
        id: 'msg-move-1',
        source: {
          kind: SOURCE_KIND,
          coordWorkId: workMoved.workId,
          idempotencyKey: 'dk-moved',
          coordClaimToken: movedToken,
          coordDeliveryKey: 'dk-moved',
        },
      },
      'sess-new',
      'sess-old',
    )
    assert.equal(rt.hasActiveSessionClaim('sess-new'), true)
    assert.equal(rt.hasActiveWorkClaim(workMoved.workId), true)

    assert.equal(rt.releaseSession('sess-old', { reason: 'part-switched', force: true }), true)
    assert.equal(rt.hasActiveSessionClaim('sess-new'), true, 'releasing old part must not drop claim moved to new part')
    assert.equal(rt.hasActiveWorkClaim(workMoved.workId), true, 'releasing old part must not drop activeWorkClaims pointing to new part')
  })

  it('cancels heldAdoptionRetryTimers and clears heldAdoptions on permanent release', async () => {
    let resolveAttempts = 0
    const agents = new Map()
    const { rt } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 25,
        schedulerRetryMaxMs: 25,
        async resolveAgent() {
          resolveAttempts += 1
          throw Object.assign(new Error('activation timed out'), { code: 'session/activation-timeout' })
        },
      },
    })

    // Queued delivery whose agent is currently missing triggers held-adoption retry timer.
    const { work } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-retry',
      sessionId: 'sess-retry',
      deliveryKey: 'dk-retry',
    })
    const res = await rt.adoptActiveDelivery(work, 'sess-retry', { status: 'queued', consumed: false })
    assert.equal(res.retrying, true, 'missing agent should schedule a held-adoption retry timer')
    const attemptsBeforeRelease = resolveAttempts

    // Idle-unload must keep the held-adoption retry state intact.
    assert.equal(rt.releaseSession('sess-retry', { reason: 'idle-unload', force: true }), true)
    assert.equal(rt.recoverStrandedRunningWork(work.workId).reason, 'in_flight', 'idle-unload must preserve held adoption recovery')

    // Permanent release must cancel the retry timer and drop heldAdoptions / adoptionRecoveryClaims.
    assert.equal(rt.releaseSession('sess-retry', { reason: 'task-archived', force: true }), true)
    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(resolveAttempts, attemptsBeforeRelease, 'permanent release must cancel heldAdoptionRetryTimers so no delayed retry fires')
    assert.notEqual(rt.recoverStrandedRunningWork(work.workId).reason, 'in_flight', 'permanent release must clear held adoption recovery')
  })

  it('does not resurrect timers or adopt when a queued retryHeldAdoptions microtask crosses permanent release', async () => {
    const resolveCallsBySession = new Map()
    const agent = makeFakeAgent('sess-qrace', { status: 'idle' })
    const agents = new Map([['sess-qrace', agent]])
    const { rt, warnings } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 20,
        schedulerRetryMaxMs: 20,
        async resolveAgent(id) {
          resolveCallsBySession.set(id, (resolveCallsBySession.get(id) ?? 0) + 1)
          return agents.get(id)
        },
      },
    })

    // 1. Queued retryHeldAdoptions microtask triggered by turn/ended crosses permanent release.
    const { work: wOcc } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ',
      sessionId: 'sess-qrace',
      deliveryKey: 'dk-qrace-occ',
      withUnreadFollowUp: false,
    })
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held',
      sessionId: 'sess-qrace',
      deliveryKey: 'dk-qrace-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wOcc, 'sess-qrace', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    const heldRes = await rt.adoptActiveDelivery(wHeld, 'sess-qrace', { status: 'queued', consumed: false })
    assert.equal(heldRes.held, true)

    // turn/ended synchronously deletes activeClaims and queues retryHeldAdoptions('sess-qrace') microtask.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-qrace', turn: 1, reasonKind: 'completed' })
    // Permanently release BEFORE the microtask drains.
    assert.equal(rt.releaseSession('sess-qrace', { reason: 'archived', force: true }), true)

    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(resolveCallsBySession.get('sess-qrace') ?? 0, 0, 'queued retryHeldAdoptions microtask must not call adoptActiveDelivery after permanent release')
    assert.equal(rt.hasActiveSessionClaim('sess-qrace'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeld.workId), false)

    // 2. Queued retryHeldAdoptions microtask hitting SQLITE_BUSY must not arm heldAdoptionRetryTimers after permanent release.
    const agentBusy = makeFakeAgent('sess-qrace-busy', { status: 'idle' })
    agents.set('sess-qrace-busy', agentBusy)
    const { work: wOcc2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ-2',
      sessionId: 'sess-qrace-busy',
      deliveryKey: 'dk-qrace-occ-2',
      withUnreadFollowUp: false,
    })
    const { work: wHeld2 } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-2',
      sessionId: 'sess-qrace-busy',
      deliveryKey: 'dk-qrace-held-2',
    })
    assert.equal((await rt.adoptActiveDelivery(wOcc2, 'sess-qrace-busy', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeld2, 'sess-qrace-busy', { status: 'queued', consumed: false })).held, true)

    let busyGetWork = true
    const origGetWork = rt.coordDb.getWork.bind(rt.coordDb)
    rt.coordDb.getWork = (id) => {
      if (busyGetWork && id === wHeld2.workId) {
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      return origGetWork(id)
    }

    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-qrace-busy', turn: 1, reasonKind: 'completed' })
    assert.equal(rt.releaseSession('sess-qrace-busy', { reason: 'archived', force: true }), true)

    await new Promise(resolve => setTimeout(resolve, 40))
    busyGetWork = false
    rt.coordDb.getWork = origGetWork
    await new Promise(resolve => setTimeout(resolve, 60))

    assert.equal(resolveCallsBySession.get('sess-qrace-busy') ?? 0, 0, 'no retry timer may be armed by a released microtask')
    assert.equal(rt.hasActiveSessionClaim('sess-qrace-busy'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeld2.workId), false)
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld.workId).reason, 'in_flight', 'adoptionRecoveryClaims must remain empty for sess-qrace')
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld2.workId).reason, 'in_flight', 'adoptionRecoveryClaims must remain empty for sess-qrace-busy')
    assert.equal(warnings.length, 0, `expected zero warnings from retired microtask, got: ${JSON.stringify(warnings)}`)
  })

  it('does not re-arm held-adoption timers when an in-flight retryHeldAdoptions adoption rejects across permanent release', async () => {
    const resolveCallsBySession = new Map()
    let resolveDeferred
    let rejectDeferred
    let armFallbackTxCrash = false
    const agents = new Map()
    const { rt, warnings } = makeHarness({
      agents,
      overrides: {
        schedulerRetryInitialMs: 20,
        schedulerRetryMaxMs: 20,
        resolveAgent(id) {
          resolveCallsBySession.set(id, (resolveCallsBySession.get(id) ?? 0) + 1)
          if (id === 'sess-inflight-act') {
            return new Promise((resolve, reject) => {
              resolveDeferred = resolve
              rejectDeferred = reject
            })
          }
          if (id === 'sess-inflight-catch') {
            armFallbackTxCrash = true
            return Promise.reject(new Error('agent hydration crashed'))
          }
          return Promise.resolve(agents.get(id))
        },
      },
    })

    // Case A: in-flight activation timeout crossing permanent release.
    const { work: wOccA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ-a',
      sessionId: 'sess-inflight-act',
      deliveryKey: 'dk-act-occ',
      withUnreadFollowUp: false,
    })
    const { work: wHeldA } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-a',
      sessionId: 'sess-inflight-act',
      deliveryKey: 'dk-act-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wOccA, 'sess-inflight-act', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeldA, 'sess-inflight-act', { status: 'queued', consumed: false })).held, true)

    // Free session so retryHeldAdoptions spawns adoptActiveDelivery and parks on resolveAgent.
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-inflight-act', turn: 1, reasonKind: 'completed' })
    await new Promise(resolve => setTimeout(resolve, 10))
    assert.equal(resolveCallsBySession.get('sess-inflight-act'), 1, 'retryHeldAdoptions should have started adoptActiveDelivery')
    assert.equal(typeof rejectDeferred, 'function')

    // Permanently release while resolveAgent is in flight, then reject with activation timeout.
    assert.equal(rt.releaseSession('sess-inflight-act', { reason: 'task-archived', force: true }), true)
    rejectDeferred(Object.assign(new Error('activation timed out'), { code: 'session/activation-timeout' }))
    void resolveDeferred

    await new Promise(resolve => setTimeout(resolve, 60))
    assert.equal(resolveCallsBySession.get('sess-inflight-act'), 1, 'activation-timeout rejection after permanent release must not re-arm heldAdoptionRetryTimers')
    assert.equal(rt.hasActiveSessionClaim('sess-inflight-act'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeldA.workId), false)
    assert.equal(warnings.length, 0, `expected zero warnings after permanent release, got: ${JSON.stringify(warnings)}`)

    // Case B: unhandled rejection reaching retryHeldAdoptions .catch(...) after permanent release.
    const { work: wOccB } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-occ-b',
      sessionId: 'sess-inflight-catch',
      deliveryKey: 'dk-catch-occ',
      withUnreadFollowUp: false,
    })
    const { work: wHeldB } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-held-b',
      sessionId: 'sess-inflight-catch',
      deliveryKey: 'dk-catch-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wOccB, 'sess-inflight-catch', { status: 'running', consumed: true, turn: 1 })).adopted, true)
    assert.equal((await rt.adoptActiveDelivery(wHeldB, 'sess-inflight-catch', { status: 'queued', consumed: false })).held, true)

    const origTx = rt.coordDb.transaction.bind(rt.coordDb)
    let injectedRelease = false
    rt.coordDb.transaction = (fn) => {
      if (armFallbackTxCrash && !injectedRelease) {
        injectedRelease = true
        // Permanently release right before the fallback transaction rejects into retryHeldAdoptions .catch(...).
        rt.releaseSession('sess-inflight-catch', { reason: 'archived', force: true })
        throw new Error('fallback tx crashed')
      }
      return origTx(fn)
    }

    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-inflight-catch', turn: 1, reasonKind: 'completed' })
    await new Promise(resolve => setTimeout(resolve, 60))
    rt.coordDb.transaction = origTx

    assert.equal(injectedRelease, true, 'fallback transaction hook should have run')
    assert.equal(resolveCallsBySession.get('sess-inflight-catch'), 1, 'retryHeldAdoptions .catch(...) after permanent release must not re-arm retry timers')
    assert.equal(rt.hasActiveSessionClaim('sess-inflight-catch'), false)
    assert.equal(rt.hasActiveWorkClaim(wHeldB.workId), false)
    assert.notEqual(rt.recoverStrandedRunningWork(wHeldA.workId).reason, 'in_flight', 'adoptionRecoveryClaims must stay empty for sess-inflight-act')
    assert.notEqual(rt.recoverStrandedRunningWork(wHeldB.workId).reason, 'in_flight', 'adoptionRecoveryClaims must stay empty after .catch')
    assert.equal(
      warnings.some(msg => msg.includes('adopting held delivery')),
      false,
      `retired session .catch must bail without logging or re-arming, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('does not reinsert activeClaims or activeWorkClaims when adoptActiveDeliveryInner awaits queryDeliveryStatus across permanent release', async () => {
    const agentPerm = makeFakeAgent('sess-d2-perm', { status: 'idle' })
    const agentIdle = makeFakeAgent('sess-d2-idle', { status: 'idle' })
    const agents = new Map([
      ['sess-d2-perm', agentPerm],
      ['sess-d2-idle', agentIdle],
    ])
    const pendingStatus = new Map()
    const { ctx, rt } = makeHarness({ agents })
    ctx.sessionController.deliveryStatus = ({ sessionId }) => new Promise((resolve) => {
      pendingStatus.set(sessionId, resolve)
    })

    // 1. Permanent release while queryDeliveryStatusCancellable is in flight must block adopt_live reinsertion.
    const { work: workPerm } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-d2-perm',
      sessionId: 'sess-d2-perm',
      deliveryKey: 'dk-d2-perm',
    })
    const permPromise = rt.adoptActiveDelivery(workPerm, 'sess-d2-perm', { status: 'queued', consumed: false })
    const permDeadline = Date.now() + 2000
    while (!pendingStatus.has('sess-d2-perm') && Date.now() < permDeadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(pendingStatus.has('sess-d2-perm'), true, 'deliveryStatus query should be in flight for sess-d2-perm')

    assert.equal(rt.releaseSession('sess-d2-perm', { reason: 'archived', force: true }), true)
    pendingStatus.get('sess-d2-perm')({ status: 'running', consumed: true, turn: 7 })
    const permRes = await permPromise

    assert.equal(permRes.adopted, false, 'permanent release during queryDeliveryStatus must abort adopt_live')
    assert.equal(permRes.woken, false)
    assert.equal(rt.hasActiveSessionClaim('sess-d2-perm'), false, 'permanent release must not reinsert activeClaims')
    assert.equal(rt.hasActiveWorkClaim(workPerm.workId), false, 'permanent release must not reinsert activeWorkClaims')

    // 2. Subsequent new adoption after unarchive/reactivation of the same sessionId still works cleanly.
    const postUnarchive = await rt.adoptActiveDelivery(rt.coordDb.getWork(workPerm.workId), 'sess-d2-perm', { status: 'running', consumed: true, turn: 9 })
    assert.equal(postUnarchive.adopted, true, 'fresh adoption after permanent release / unarchive must not be permanently blocked')
    assert.equal(rt.hasActiveSessionClaim('sess-d2-perm'), true)
    assert.equal(rt.hasActiveWorkClaim(workPerm.workId), true)

    // 3. Recoverable idle-unload during queryDeliveryStatus must still allow adopt_live to reattach claims.
    const { work: workIdle } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-d2-idle',
      sessionId: 'sess-d2-idle',
      deliveryKey: 'dk-d2-idle',
    })
    const idlePromise = rt.adoptActiveDelivery(workIdle, 'sess-d2-idle', { status: 'queued', consumed: false })
    const idleDeadline = Date.now() + 2000
    while (!pendingStatus.has('sess-d2-idle') && Date.now() < idleDeadline) {
      await new Promise(resolve => setTimeout(resolve, 5))
    }
    assert.equal(pendingStatus.has('sess-d2-idle'), true, 'deliveryStatus query should be in flight for sess-d2-idle')

    assert.equal(rt.releaseSession('sess-d2-idle', { reason: 'idle-unload', force: true }), true)
    pendingStatus.get('sess-d2-idle')({ status: 'running', consumed: true, turn: 8 })
    const idleRes = await idlePromise

    assert.equal(idleRes.adopted, true, 'idle-unload must not invalidate in-flight adopt_live recovery')
    assert.equal(rt.hasActiveSessionClaim('sess-d2-idle'), true)
    assert.equal(rt.hasActiveWorkClaim(workIdle.workId), true)
  })
})

describe('dsh-adapter reconcileScheduler and recovery loop error isolation', () => {
  it('recovers remaining running works and logs a warning when the first work throws in reconcileScheduler', () => {
    const agent1 = makeFakeAgent('sess-1', { status: 'idle' })
    const agent2 = makeFakeAgent('sess-2', { status: 'idle' })
    const agent3 = makeFakeAgent('sess-3', { status: 'idle' })
    const agents = new Map([
      ['sess-1', agent1],
      ['sess-2', agent2],
      ['sess-3', agent3],
    ])
    const { rt, warnings } = makeHarness({ agents })

    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b1', sessionId: 'sess-1', deliveryKey: 'dk-1' })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b2', sessionId: 'sess-2', deliveryKey: 'dk-2' })
    const { work: w3 } = createStrandedRunningWork(rt.coordDb, { botId: 'b3', sessionId: 'sess-3', deliveryKey: 'dk-3' })

    const origRequeue = rt.coordDb.requeueStrandedRunningWork.bind(rt.coordDb)
    rt.coordDb.requeueStrandedRunningWork = (workId, opts) => {
      if (workId === w1.workId) throw new Error('corrupted work row for w1')
      return origRequeue(workId, opts)
    }

    const res = rt.reconcileScheduler({ reason: 'test_isolation', kick: false })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'running', 'failing work stays running')
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'queued', 'second work must still be recovered')
    assert.equal(rt.coordDb.getWork(w3.workId).status, 'queued', 'third work must still be recovered')
    assert.ok(res.swept >= 2, `expected swept >= 2, got ${res.swept}`)
    assert.ok(
      warnings.some(msg => msg.includes(w1.workId) && msg.includes('corrupted work row for w1')),
      `expected diagnostic warning for ${w1.workId}, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('aborts running-work recovery loop silently on write-lease loss without spamming warnings', () => {
    const agent1 = makeFakeAgent('sess-1', { status: 'idle' })
    const agent2 = makeFakeAgent('sess-2', { status: 'idle' })
    const agents = new Map([['sess-1', agent1], ['sess-2', agent2]])
    const { rt, warnings } = makeHarness({ agents })

    const { work: w1 } = createStrandedRunningWork(rt.coordDb, { botId: 'b1', sessionId: 'sess-1', deliveryKey: 'dk-1' })
    const { work: w2 } = createStrandedRunningWork(rt.coordDb, { botId: 'b2', sessionId: 'sess-2', deliveryKey: 'dk-2' })

    let callCount = 0
    let invariantsCalled = 0
    const origGetWork = rt.coordDb.getWork.bind(rt.coordDb)
    rt.coordDb.getWork = () => {
      callCount += 1
      throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
    }
    rt.coordDb.reconcileRuntimeInvariants = () => {
      invariantsCalled += 1
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    const res = rt.reconcileScheduler({ reason: 'test_lease_loss', kick: false })
    rt.coordDb.getWork = origGetWork
    assert.deepEqual(res, { swept: 0, kicked: false })
    assert.equal(rt.coordDb.getWork(w1.workId).status, 'running')
    assert.equal(rt.coordDb.getWork(w2.workId).status, 'running')
    assert.equal(callCount, 1, 'ELOCKLOST must return early out of the running-work recovery loop immediately')
    assert.equal(invariantsCalled, 0, 'ELOCKLOST must not fall through to reconcileRuntimeInvariants')
    assert.equal(warnings.length, 0, `expected zero warnings on write-lease loss, got: ${JSON.stringify(warnings)}`)
  })

  it('isolates per-work errors in collectExternalWaitSessions so remaining busy sessions are still protected', () => {
    const agents = new Map()
    const { rt, warnings } = makeHarness({
      agents,
      overrides: {
        runningJobs(sid) {
          if (sid === 'sess-bad') throw new Error('job table corrupted')
          if (sid === 'sess-busy') return [{ id: 'job-1' }]
          return []
        },
      },
    })

    const { work: badWork } = rt.coordDb.createWork({
      botId: 'b-bad',
      kind: 'task',
      sessionId: 'sess-bad',
    })
    rt.coordDb.createWork({
      botId: 'b-busy',
      kind: 'task',
      sessionId: 'sess-busy',
    })

    let observedBusy = null
    rt.coordDb.reconcileRuntimeInvariants = ({ busySessionIds }) => {
      observedBusy = new Set(busySessionIds)
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    rt.reconcileScheduler({ reason: 'test_busy_isolation', kick: false })
    assert.ok(observedBusy?.has('sess-bad'), 'failing external-wait check must fail closed and mark session busy')
    assert.ok(observedBusy?.has('sess-busy'), 'busy session after failing work must still be recorded')
    assert.ok(
      warnings.some(msg => msg.includes(badWork.workId) && msg.includes('job table corrupted')),
      `expected warning for bad waiting work, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('fails closed on SQLITE_BUSY and check errors in collectExternalWaitSessions while continuing remaining works', () => {
    const { rt, warnings } = makeHarness({
      overrides: {
        state: {
          questions: {
            'sess-sqlite-busy': { id: 'q-busy', sessionId: 'sess-sqlite-busy' },
          },
          views: {},
        },
        runningJobs(sid) {
          if (sid === 'sess-check-err') throw new Error('external probe failed')
          if (sid === 'sess-still-checked') return [{ id: 'job-2' }]
          return []
        },
      },
    })

    const { work: busyWork } = rt.coordDb.createWork({
      botId: 'b-sql-busy',
      kind: 'task',
      sessionId: 'sess-sqlite-busy',
    })
    const { work: errWork } = rt.coordDb.createWork({
      botId: 'b-check-err',
      kind: 'task',
      sessionId: 'sess-check-err',
    })
    rt.coordDb.createWork({
      botId: 'b-still-checked',
      kind: 'task',
      sessionId: 'sess-still-checked',
    })
    rt.coordDb.createWork({
      botId: 'b-idle-ok',
      kind: 'task',
      sessionId: 'sess-idle-ok',
    })

    const origListWaits = rt.coordDb.listWaits.bind(rt.coordDb)
    rt.coordDb.listWaits = (opts) => {
      if (opts?.kind === 'user_question') {
        throw Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
      }
      return origListWaits(opts)
    }

    let observedBusy = null
    rt.coordDb.reconcileRuntimeInvariants = ({ busySessionIds }) => {
      observedBusy = new Set(busySessionIds)
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    rt.reconcileScheduler({ reason: 'test_ext_wait_fail_closed', kick: false })
    rt.coordDb.listWaits = origListWaits

    assert.equal(observedBusy?.has('sess-sqlite-busy'), true, 'SQLITE_BUSY while checking external waits must fail closed')
    assert.equal(observedBusy?.has('sess-check-err'), true, 'generic check error while checking external waits must fail closed')
    assert.equal(observedBusy?.has('sess-still-checked'), true, 'remaining works after errors must still be processed')
    assert.equal(observedBusy?.has('sess-idle-ok'), false, 'clean idle session without waits must not be marked busy')
    assert.ok(
      warnings.some(msg => msg.includes(busyWork.workId) && msg.includes('database is locked')),
      `expected SQLITE_BUSY warning for ${busyWork.workId}, got: ${JSON.stringify(warnings)}`,
    )
    assert.ok(
      warnings.some(msg => msg.includes(errWork.workId) && msg.includes('external probe failed')),
      `expected check-error warning for ${errWork.workId}, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('propagates write-lease loss out of collectExternalWaitSessions so reconcileScheduler aborts before invariants', () => {
    const inspected = []
    const { rt, warnings } = makeHarness({
      overrides: {
        runningJobs(sid) {
          inspected.push(sid)
          if (inspected.length === 1) {
            throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
          }
          return [{ id: 'job-2' }]
        },
      },
    })

    rt.coordDb.createWork({ botId: 'b-lease-1', kind: 'task', sessionId: 'sess-lease-1' })
    rt.coordDb.createWork({ botId: 'b-lease-2', kind: 'task', sessionId: 'sess-lease-2' })

    let invariantsCalled = 0
    rt.coordDb.reconcileRuntimeInvariants = () => {
      invariantsCalled += 1
      return { swept: 0, cancelledWaits: 0, archivedCalls: 0, results: [] }
    }

    // 1. Write-lease loss during per-work external wait check propagates out of collectExternalWaitSessions.
    const res1 = rt.reconcileScheduler({ reason: 'test_ext_wait_lease_loss', kick: false })
    assert.deepEqual(res1, { swept: 0, kicked: false })
    assert.equal(inspected.length, 1, `ELOCKLOST must abort external-wait loop immediately without inspecting remaining works, got: ${JSON.stringify(inspected)}`)
    assert.equal(invariantsCalled, 0, 'ELOCKLOST in collectExternalWaitSessions must not fall through to reconcileRuntimeInvariants')
    assert.equal(warnings.length, 0, `expected zero warnings on write-lease loss, got: ${JSON.stringify(warnings)}`)

    // 2. Write-lease loss while listing waiting/idle works also propagates and skips reconcileRuntimeInvariants.
    const origListWorks = rt.coordDb.listWorks.bind(rt.coordDb)
    rt.coordDb.listWorks = (opts) => {
      if (opts?.statuses?.includes('waiting')) {
        throw Object.assign(new Error('lock lost'), { code: 'ELOCKLOST' })
      }
      return origListWorks(opts)
    }

    const res2 = rt.reconcileScheduler({ reason: 'test_ext_wait_list_lease_loss', kick: false })
    rt.coordDb.listWorks = origListWorks
    assert.deepEqual(res2, { swept: 0, kicked: false })
    assert.equal(invariantsCalled, 0, 'ELOCKLOST in listWorks must not fall through to reconcileRuntimeInvariants')
    assert.equal(warnings.length, 0, `expected zero warnings on listWorks lease loss, got: ${JSON.stringify(warnings)}`)
  })

  it('isolates per-work rebind errors in moveSilentNotes and logs warnings', async () => {
    const { rt, warnings } = makeHarness()
    const { work: w1 } = rt.coordDb.createWork({ botId: 'b1', kind: 'foreground', sessionId: 'sess-from' })
    const { work: w2 } = rt.coordDb.createWork({ botId: 'b2', kind: 'foreground', sessionId: 'sess-from' })

    const origRebind = rt.coordDb.rebindSession.bind(rt.coordDb)
    rt.coordDb.rebindSession = (workId, toSid) => {
      if (workId === w1.workId) throw new Error('rebind failed for w1')
      return origRebind(workId, toSid)
    }

    await rt.moveSilentNotes('sess-from', 'sess-to')
    assert.equal(rt.coordDb.getWork(w1.workId).sessionId, 'sess-from')
    assert.equal(rt.coordDb.getWork(w2.workId).sessionId, 'sess-to', 'second work must still be rebound')
    assert.ok(
      warnings.some(msg => msg.includes(w1.workId) && msg.includes('rebind failed for w1')),
      `expected warning for failed rebind, got: ${JSON.stringify(warnings)}`,
    )
  })

  it('isolates per-message errors in markWorkDeliveredPairs and logs diagnostics', async () => {
    const delivered = []
    const { rt, warnings } = makeHarness({
      overrides: {
        markPairExchangeDelivered(entry) {
          if (entry.id === 'pe-1') throw new Error('sync pair failure')
          if (entry.id === 'pe-2') return Promise.reject(new Error('async pair failure'))
          delivered.push(entry.id)
          return Promise.resolve()
        },
      },
    })

    const { work } = rt.coordDb.createWork({ botId: 'b1', kind: 'task', sessionId: 'sess-p' })
    for (const id of ['pe-1', 'pe-2', 'pe-3']) {
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: id,
        payload: { text: id, pairExchange: { id, from: 'b0', to: 'b1' } },
        wake: true,
      })
    }

    rt.markWorkDeliveredPairs(work.workId, 10, 'sess-p')
    await new Promise(resolve => setTimeout(resolve, 20))

    assert.deepEqual(delivered, ['pe-3'], 'third pair exchange must still be marked delivered')
    assert.ok(warnings.some(msg => msg.includes('sync pair failure')), `missing sync warning: ${JSON.stringify(warnings)}`)
    assert.ok(warnings.some(msg => msg.includes('async pair failure')), `missing async warning: ${JSON.stringify(warnings)}`)
  })
})
