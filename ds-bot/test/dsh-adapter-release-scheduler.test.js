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

function makeFakeAgent(sessionId, { status = 'idle', log = [], capabilities = {}, appendNote, queueInInbox = false } = {}) {
  const followups = []
  const steers = []
  const cancelled = []
  const session = {
    id: sessionId,
    get seq() { return log.length },
    eventAt(index) { return log[index] },
  }
  const inbox = {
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
  }
  return {
    id: sessionId,
    status,
    session,
    log,
    inbox,
    capabilities,
    ...(typeof appendNote === 'function' ? { appendNote } : {}),
    followup(msg, opts) {
      followups.push({ msg, opts })
      if (queueInInbox) {
        inbox.nextTurn.push({ id: `inbox-turn-${followups.length}`, content: msg?.content, source: msg?.source })
      }
    },
    steer(msg, opts) {
      steers.push({ msg, opts })
      if (queueInInbox) {
        inbox.nextStep.push({ id: `inbox-step-${steers.length}`, content: msg?.content, source: msg?.source })
      }
    },
    followups,
    steers,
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
    emit(event, payload) {
      const snapshot = (listeners.get(event) ?? []).slice()
      for (const handler of snapshot) handler(payload)
    },
    async emitAsync(event, payload) {
      const snapshot = (listeners.get(event) ?? []).slice()
      for (const handler of snapshot) await handler(payload)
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

  it('fences dispatchClaimedWork against permanent release across ensureCapabilities, resolveAgent, and ackCommittedNotesAfterPersist', async () => {
    const capGates = new Map()
    const resolveGates = new Map()
    const flushGates = new Map()
    const resolveCalls = new Map()

    const agentCap = makeFakeAgent('sess-disp-cap', { status: 'idle' })
    const agentRes = makeFakeAgent('sess-disp-res', { status: 'idle' })
    const agentNote = makeFakeAgent('sess-disp-note', {
      status: 'idle',
      capabilities: { zeroWakeNote: true },
      log: [{
        seq: 0,
        type: 'user/message',
        data: { source: { kind: SOURCE_KIND, form: 'relay', role: 'note', silent: true, idempotencyKey: 'note-disp-race-1' } },
      }],
      appendNote() { return { alreadyDelivered: true } },
    })
    const agentStop = makeFakeAgent('sess-disp-stop', { status: 'idle' })
    const agentIdleOk = makeFakeAgent('sess-disp-idle-ok', { status: 'idle' })
    const agents = new Map([
      ['sess-disp-cap', agentCap],
      ['sess-disp-res', agentRes],
      ['sess-disp-note', agentNote],
      ['sess-disp-stop', agentStop],
      ['sess-disp-idle-ok', agentIdleOk],
    ])

    const makeGate = () => {
      let release
      let enteredResolve
      const entered = new Promise(resolve => { enteredResolve = resolve })
      const promise = new Promise(resolve => { release = resolve })
      return {
        entered,
        enter() { enteredResolve(); return promise },
        release,
      }
    }

    capGates.set('sess-disp-cap', makeGate())
    resolveGates.set('sess-disp-res', makeGate())
    resolveGates.set('sess-disp-stop', makeGate())
    resolveGates.set('sess-disp-idle-ok', makeGate())
    flushGates.set('sess-disp-note', makeGate())

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async ensureCapabilities(sid) {
          const gate = capGates.get(sid)
          if (gate) await gate.enter()
        },
        async resolveAgent(sid) {
          resolveCalls.set(sid, (resolveCalls.get(sid) ?? 0) + 1)
          const gate = resolveGates.get(sid)
          if (gate) await gate.enter()
          return agents.get(sid)
        },
      },
    })
    ctx.sessions.flush = async (session) => {
      const gate = flushGates.get(session?.id)
      if (gate) await gate.enter()
      return true
    }

    const enqueueTaskWork = (botId, sessionId, payload) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: payload.text,
        payload,
        wake: true,
      })
      return work
    }

    // 1. Permanent release during ensureCapabilities: must never resolveAgent or followup/steer, and must reconcile unsent claim.
    const wCap = enqueueTaskWork('b-cap', 'sess-disp-cap', { text: 'cap race' })
    const pCap = rt.kickScheduler({ workId: wCap.workId })
    await capGates.get('sess-disp-cap').entered
    assert.equal(rt.coordDb.getWork(wCap.workId).status, 'running')
    assert.equal(rt.releaseSession('sess-disp-cap', { reason: 'archived', force: true }), true)
    capGates.get('sess-disp-cap').release()
    await pCap

    assert.equal(resolveCalls.get('sess-disp-cap') ?? 0, 0, 'release during ensureCapabilities must not call resolveAgent')
    assert.equal(agentCap.followups.length, 0, 'release during ensureCapabilities must not call agent.followup')
    assert.equal(agentCap.steers.length, 0, 'release during ensureCapabilities must not call agent.steer')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-cap'), false)
    assert.equal(rt.hasActiveWorkClaim(wCap.workId), false)
    const afterCap = rt.coordDb.getWork(wCap.workId)
    assert.equal(afterCap.status, 'queued', 'unsent claim must be reconciled back to queued')
    assert.equal(afterCap.claimToken, null)
    assert.equal(afterCap.activeDeliveryKey, null)

    // 2. Permanent release during resolveAgent (with steer: true): must never call agent.steer/followup, and must reconcile unsent claim.
    const wRes = enqueueTaskWork('b-res', 'sess-disp-res', { text: 'steer race', steer: true })
    const pRes = rt.kickScheduler({ workId: wRes.workId })
    await resolveGates.get('sess-disp-res').entered
    assert.equal(rt.releaseSession('sess-disp-res', { reason: 'part-switched', force: true }), true)
    resolveGates.get('sess-disp-res').release()
    await pRes

    assert.equal(agentRes.steers.length, 0, 'release during resolveAgent must not call agent.steer')
    assert.equal(agentRes.followups.length, 0, 'release during resolveAgent must not call agent.followup')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-res'), false)
    assert.equal(rt.hasActiveWorkClaim(wRes.workId), false)
    const afterRes = rt.coordDb.getWork(wRes.workId)
    assert.equal(afterRes.status, 'queued', 'unsent claim must be reconciled back to queued after resolveAgent release')
    assert.equal(afterRes.claimToken, null)
    assert.equal(afterRes.activeDeliveryKey, null)

    // 3. Permanent release during ackCommittedNotesAfterPersist: must never call agent.followup/steer, and must reconcile unsent claim.
    const wNote = enqueueTaskWork('b-note', 'sess-disp-note', { text: 'note ack race' })
    rt.coordDb.receiveMessage({
      workId: wNote.workId,
      kind: 'note',
      dedupKey: 'note-disp-race-1',
      dshIdempotencyKey: 'note-disp-race-1',
      bodyPreview: 'Already committed note',
      payload: { renderedText: 'Already committed note' },
      wake: false,
    })
    const pNote = rt.kickScheduler({ workId: wNote.workId })
    await flushGates.get('sess-disp-note').entered
    assert.equal(rt.releaseSession('sess-disp-note', { reason: 'archived', force: true }), true)
    flushGates.get('sess-disp-note').release()
    await pNote

    assert.equal(agentNote.followups.length, 0, 'release during ackCommittedNotesAfterPersist must not call agent.followup')
    assert.equal(agentNote.steers.length, 0, 'release during ackCommittedNotesAfterPersist must not call agent.steer')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-note'), false)
    assert.equal(rt.hasActiveWorkClaim(wNote.workId), false)
    const afterNote = rt.coordDb.getWork(wNote.workId)
    assert.equal(afterNote.status, 'queued', 'unsent claim must be reconciled back to queued after ackCommittedNotesAfterPersist release')
    assert.equal(afterNote.claimToken, null)
    assert.equal(afterNote.activeDeliveryKey, null)

    // 4. Work already stopped when permanent release fires during resolveAgent stays stopped (never requeued, never dispatched).
    const wStop = enqueueTaskWork('b-stop', 'sess-disp-stop', { text: 'stop race' })
    const pStop = rt.kickScheduler({ workId: wStop.workId })
    await resolveGates.get('sess-disp-stop').entered
    rt.coordDb.stopWork(wStop.workId, { reason: 'cancelled' })
    assert.equal(rt.releaseSession('sess-disp-stop', { reason: 'task-archived', force: true }), true)
    resolveGates.get('sess-disp-stop').release()
    await pStop

    assert.equal(agentStop.followups.length, 0)
    assert.equal(rt.coordDb.getWork(wStop.workId).status, 'stopped', 'stopped work must stay stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-stop'), false)
    assert.equal(rt.hasActiveWorkClaim(wStop.workId), false)

    // 5. Recoverable idle-unload during resolveAgent does NOT block dispatch.
    const wIdleOk = enqueueTaskWork('b-idle-ok', 'sess-disp-idle-ok', { text: 'idle unload ok' })
    const pIdleOk = rt.kickScheduler({ workId: wIdleOk.workId })
    await resolveGates.get('sess-disp-idle-ok').entered
    assert.equal(rt.releaseSession('sess-disp-idle-ok', { reason: 'idle-unload', force: true }), true)
    resolveGates.get('sess-disp-idle-ok').release()
    await pIdleOk

    assert.equal(agentIdleOk.followups.length, 1, 'idle-unload must not abort in-flight dispatchClaimedWork')
    assert.equal(rt.hasActiveSessionClaim('sess-disp-idle-ok'), true)
    assert.equal(rt.hasActiveWorkClaim(wIdleOk.workId), true)
  })

  it('preserves cancellation authority for a live committed turn across external workspace/session-archived and cleans up all maps on abort or turn end', async () => {
    const agentLive = makeFakeAgent('sess-task-live', { status: 'running' })
    const agentFinish = makeFakeAgent('sess-task-finish', { status: 'running' })
    const agentDisp = makeFakeAgent('sess-task-disp', { status: 'running' })
    const agentIdle = makeFakeAgent('sess-task-idle', { status: 'idle' })
    const agentMidAbort = makeFakeAgent('sess-task-mid', { status: 'running' })
    const agents = new Map([
      ['sess-task-live', agentLive],
      ['sess-task-finish', agentFinish],
      ['sess-task-disp', agentDisp],
      ['sess-task-idle', agentIdle],
      ['sess-task-mid', agentMidAbort],
    ])

    let midStopEnteredResolve
    const midStopEntered = new Promise(resolve => { midStopEnteredResolve = resolve })
    let releaseMidStop
    const midStopGate = new Promise(resolve => { releaseMidStop = resolve })

    const { ctx, rt } = makeHarness({
      agents,
      overrides: {
        async stopSubagents(sid) {
          if (sid === 'sess-task-mid') {
            midStopEnteredResolve()
            await midStopGate
          }
        },
      },
    })

    // Helper: probe whether `turnDeliveryEvidence` still retains `(sessionId, deliveryKey)`
    // by checking whether a durable-only running work with that key can authorize `agent.cancel()`.
    const probeHasOpenEvidence = async (sessionId, deliveryKey, turn, agent) => {
      const cancelsBefore = agent.cancelled.length
      const { work: probe } = createStrandedRunningWork(rt.coordDb, {
        botId: `probe-${sessionId}-${Date.now()}`,
        sessionId,
        deliveryKey,
        withUnreadFollowUp: false,
      })
      rt.coordDb.recordActiveTurn(probe.workId, turn, { claimToken: probe.claimToken })
      await rt.abortWorkExecution(probe.workId, { reason: 'evidence-probe' })
      return agent.cancelled.length > cancelsBefore
    }

    // 1. Live committed task turn hit by external workspace/session-archived -> abortWorkExecution
    //    MUST still preserve ownsLiveCommittedTurn() === true and call agent.cancel(), then leave zero leaks.
    const { work: wLive } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-live',
      sessionId: 'sess-task-live',
      deliveryKey: 'dk-task-live',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wLive, 'sess-task-live', { status: 'running', consumed: true, turn: 4 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-task-live', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-task-live',
      turn: 4,
      source: { idempotencyKey: 'dk-task-live' },
    })

    // Also attach a held adoption on the same session: it MUST be cleared immediately on archive.
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-held',
      sessionId: 'sess-task-live',
      deliveryKey: 'dk-task-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wHeld, 'sess-task-live', { status: 'queued', consumed: false })).held, true)

    // Emit external workspace/session-archived (task sessions are not in chatOwners/groupOwners/roomOwners).
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-live' })

    // Live committed turn retains minimal claim & open evidence while held adoptions are cleared immediately.
    assert.equal(rt.hasActiveSessionClaim('sess-task-live'), true, 'live committed turn claim must survive external archive until abort/turn end')
    assert.equal(rt.hasActiveWorkClaim(wLive.workId), true, 'live committed work claim must survive external archive until abort/turn end')
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld.workId).reason, 'in_flight', 'held adoptions must still clear immediately on archive')

    // Subsequent abortWorkExecution MUST see ownsLiveCommittedTurn() === true and cancel the live Agent!
    await rt.abortWorkExecution(wLive.workId, { reason: 'User stopped' })
    assert.equal(agentLive.cancelled.length, 1, 'abortWorkExecution must cancel live running Agent after external archive')
    assert.equal(rt.coordDb.getWork(wLive.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-task-live'), false, 'activeClaims must be completely cleared after abort')
    assert.equal(rt.hasActiveWorkClaim(wLive.workId), false, 'activeWorkClaims must be completely cleared after abort')
    assert.equal(
      await probeHasOpenEvidence('sess-task-live', 'dk-task-live', 4, agentLive),
      false,
      'turnDeliveryEvidence must be completely cleared after abort with zero leaks',
    )

    // 2. Live committed task turn hit by external workspace/session-archived -> completes via turn/ended
    //    -> settles work AND cleans up activeClaims, activeWorkClaims, turnDeliveryEvidence, latestObservedTurn.
    const { work: wFinish } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-finish',
      sessionId: 'sess-task-finish',
      deliveryKey: 'dk-task-finish',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wFinish, 'sess-task-finish', { status: 'running', consumed: true, turn: 6 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-task-finish', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-task-finish',
      turn: 6,
      source: { idempotencyKey: 'dk-task-finish' },
    })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-finish' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-finish'), true)
    assert.equal(rt.hasActiveWorkClaim(wFinish.workId), true)

    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-task-finish',
      turn: 6,
      reasonKind: 'completed',
      text: 'completed answer',
    })
    assert.equal(rt.coordDb.getWork(wFinish.workId).status, 'done', 'live committed turn should settle cleanly on turn/ended')
    assert.equal(rt.hasActiveSessionClaim('sess-task-finish'), false, 'activeClaims must clear synchronously on turn/ended')
    assert.equal(rt.hasActiveWorkClaim(wFinish.workId), false, 'activeWorkClaims must clear synchronously on turn/ended')
    assert.equal(
      await probeHasOpenEvidence('sess-task-finish', 'dk-task-finish', 6, agentFinish),
      false,
      'turnDeliveryEvidence must clear synchronously on turn/ended with zero leaks',
    )
    const liveEntry = { turn: -1 }
    rt.live = new Map([['sess-task-finish', liveEntry]])
    rt.seedAdoptedLiveTurnEvidence('sess-task-finish', 'dk-after-end', { status: 'running', consumed: true, turn: 2 })
    assert.equal(liveEntry.turn, 2, 'latestObservedTurn must also be cleared by deferred-release finalization on turn/ended')

    // 3. Hard agent/disposed on a deferred-release session cleans up all maps with zero leaks even without turn/ended.
    const { work: wDisp } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-disp',
      sessionId: 'sess-task-disp',
      deliveryKey: 'dk-task-disp',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wDisp, 'sess-task-disp', { status: 'running', consumed: true, turn: 5 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-disp' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-disp'), true)
    ctx.emit('agent/disposed', { agent: agentDisp })
    assert.equal(rt.hasActiveSessionClaim('sess-task-disp'), false, 'agent/disposed must clean deferred activeClaims')
    assert.equal(rt.hasActiveWorkClaim(wDisp.workId), false, 'agent/disposed must clean deferred activeWorkClaims')
    assert.equal(
      await probeHasOpenEvidence('sess-task-disp', 'dk-task-disp', 5, agentDisp),
      false,
      'agent/disposed must clean deferred turnDeliveryEvidence',
    )

    // 4. Already-idle archived session clears everything synchronously as before.
    const { work: wIdle } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-idle',
      sessionId: 'sess-task-idle',
      deliveryKey: 'dk-task-idle',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wIdle, 'sess-task-idle', { status: 'running', consumed: true, turn: 2 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-idle' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-idle'), false, 'idle archived session must clear activeClaims synchronously')
    assert.equal(rt.hasActiveWorkClaim(wIdle.workId), false, 'idle archived session must clear activeWorkClaims synchronously')
    agentIdle.status = 'running'
    assert.equal(
      await probeHasOpenEvidence('sess-task-idle', 'dk-task-idle', 2, agentIdle),
      false,
      'idle archived session must clear turnDeliveryEvidence synchronously',
    )

    // 5. External archive firing mid-abortWorkExecution (after coordDb.stopWork but before agent.cancel)
    //    must still keep stoppingWorkIds-protected cancellation authority and clean up in finally.
    const { work: wMid } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-mid',
      sessionId: 'sess-task-mid',
      deliveryKey: 'dk-task-mid',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wMid, 'sess-task-mid', { status: 'running', consumed: true, turn: 7 })).adopted, true)
    const abortMidPromise = rt.abortWorkExecution(wMid.workId, { reason: 'mid-abort stop' })
    await midStopEntered
    assert.equal(rt.coordDb.getWork(wMid.workId).status, 'stopped', 'stopWork has already run before stopSubagents resolves')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-mid' })
    releaseMidStop()
    await abortMidPromise

    assert.equal(agentMidAbort.cancelled.length, 1, 'archive mid-abort must not strip cancel authority before agent.cancel')
    assert.equal(rt.hasActiveSessionClaim('sess-task-mid'), false)
    assert.equal(rt.hasActiveWorkClaim(wMid.workId), false)
    assert.equal(
      await probeHasOpenEvidence('sess-task-mid', 'dk-task-mid', 7, agentMidAbort),
      false,
      'mid-abort archive must leave zero turnDeliveryEvidence leaks',
    )

    // 6. Unarchiving before a live turn finishes cancels deferred release so normal lifecycle state stays intact.
    const agentUnarch = makeFakeAgent('sess-task-unarch', { status: 'running' })
    agents.set('sess-task-unarch', agentUnarch)
    const { work: wUnarch } = createStrandedRunningWork(rt.coordDb, {
      botId: 'bot-task-unarch',
      sessionId: 'sess-task-unarch',
      deliveryKey: 'dk-task-unarch',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wUnarch, 'sess-task-unarch', { status: 'running', consumed: true, turn: 8 })).adopted, true)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-task-unarch' })
    assert.equal(rt.hasActiveSessionClaim('sess-task-unarch'), true)
    await ctx.emitAsync('workspace/session-unarchiving', { sessionId: 'sess-task-unarch' })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-task-unarch',
      turn: 8,
      reasonKind: 'completed',
      text: 'unarchived answer',
    })
    assert.equal(rt.coordDb.getWork(wUnarch.workId).status, 'done')
    const unarchLiveEntry = { turn: -1 }
    rt.live = new Map([['sess-task-unarch', unarchLiveEntry]])
    // Because unarchiving cancelled deferred release, latestObservedTurn(8, active: false) remains recorded
    // and blocks stale turn-2 seeding.
    rt.seedAdoptedLiveTurnEvidence('sess-task-unarch', 'dk-stale-after-unarch', { status: 'running', consumed: true, turn: 2 })
    assert.equal(unarchLiveEntry.turn, -1, 'unarchiving before turn/ended must cancel deferred release so latestObservedTurn stays intact')
  })

  it('preserves deferred activeClaims and direct turnDeliveryEvidence across unrelated or user Turn 1 end until Turn 2 finalizes', async () => {
    const agentParked = makeFakeAgent('sess-p1-parked', { status: 'running', queueInInbox: true })
    const agentHandback = makeFakeAgent('sess-p1-handback', { status: 'running', queueInInbox: true })
    const agentDirectLive = makeFakeAgent('sess-p1-direct-live', { status: 'running' })
    const agentDirectTerm = makeFakeAgent('sess-p1-direct-term', { status: 'running' })
    const agents = new Map([
      ['sess-p1-parked', agentParked],
      ['sess-p1-handback', agentHandback],
      ['sess-p1-direct-live', agentDirectLive],
      ['sess-p1-direct-term', agentDirectTerm],
    ])
    const { ctx, rt } = makeHarness({ agents })

    const probeHasOpenEvidence = async (sessionId, deliveryKey, turn, agent) => {
      const cancelsBefore = agent.cancelled.length
      const { work: probe } = createStrandedRunningWork(rt.coordDb, {
        botId: `probe-${sessionId}-${Date.now()}-${Math.random()}`,
        sessionId,
        deliveryKey,
        withUnreadFollowUp: false,
      })
      rt.coordDb.recordActiveTurn(probe.workId, turn, { claimToken: probe.claimToken })
      await rt.abortWorkExecution(probe.workId, { reason: 'evidence-probe' })
      return agent.cancelled.length > cancelsBefore
    }

    const enqueueTaskWork = (botId, sessionId, payload) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: payload.text,
        payload,
        wake: true,
      })
      return work
    }

    // 1. W1 parked in live inbox while User Turn 1 ends (deliveryStillParked === true):
    //    activeClaims / activeWorkClaims survive Turn 1 turn/ended, then settle & finalize cleanly on Turn 2 turn/ended.
    const wParked = enqueueTaskWork('b-p1-parked', 'sess-p1-parked', { text: 'parked for turn 2' })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-parked', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-parked',
      turn: 1,
      source: { kind: 'user', rpcId: 'user-turn-1' },
    })
    await rt.kickScheduler({ workId: wParked.workId })
    assert.equal(agentParked.inbox.nextTurn.length, 1, 'W1 should be parked in live inbox')
    const parkedMsg = agentParked.inbox.nextTurn[0]

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-parked' })
    assert.equal(rt.hasActiveSessionClaim('sess-p1-parked'), true)
    assert.equal(rt.hasActiveWorkClaim(wParked.workId), true)

    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-parked',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: true,
    })
    assert.equal(rt.coordDb.getWork(wParked.workId).status, 'running', 'User Turn 1 end must not settle parked W1')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-parked'), true, 'activeClaims must survive User Turn 1 end while W1 is parked')
    assert.equal(rt.hasActiveWorkClaim(wParked.workId), true, 'activeWorkClaims must survive User Turn 1 end while W1 is parked')

    // Turn 2 consumes W1 from inbox and completes.
    agentParked.inbox.remove(parkedMsg.id)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-parked', turn: 2 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-parked',
      turn: 2,
      source: parkedMsg.source,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-parked',
      turn: 2,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'parked W1 completed',
    })
    assert.equal(rt.coordDb.getWork(wParked.workId).status, 'done', 'W1 should settle cleanly on Turn 2')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-parked'), false, 'activeClaims must finalize after Turn 2')
    assert.equal(rt.hasActiveWorkClaim(wParked.workId), false, 'activeWorkClaims must finalize after Turn 2')
    assert.equal(
      await probeHasOpenEvidence('sess-p1-parked', parkedMsg.source.idempotencyKey, 2, agentParked),
      false,
      'turnDeliveryEvidence must be cleared after Turn 2 finalization',
    )
    const parkedLive = { turn: -1 }
    rt.live = new Map([['sess-p1-parked', parkedLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p1-parked', 'dk-after-parked', { status: 'running', consumed: true, turn: 1 })
    assert.equal(parkedLive.turn, 1, 'latestObservedTurn must be cleared after Turn 2 finalization')
    rt.live = undefined

    // 2. W1 steered into User Turn 1 and handed back for Turn 2 (event.isUserTurn === true):
    //    claim survives User Turn 1 end, keeps Turn 2 ownership/cancel authority, and finalizes cleanly on Turn 2 end.
    const wHandback = enqueueTaskWork('b-p1-handback', 'sess-p1-handback', { text: 'steered handback', steer: true })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-handback', turn: 1 })
    await rt.kickScheduler({ workId: wHandback.workId })
    assert.equal(agentHandback.steers.length, 1)
    const steeredMsg = agentHandback.steers[0].msg
    agentHandback.inbox.nextStep.length = 0
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-handback',
      turn: 1,
      source: steeredMsg.source,
    })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-handback' })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-handback',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: true,
    })
    assert.equal(rt.coordDb.getWork(wHandback.workId).status, 'running', 'User Turn 1 handback must leave W1 running for Turn 2')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-handback'), true, 'activeClaims must survive isUserTurn handback')
    assert.equal(rt.hasActiveWorkClaim(wHandback.workId), true, 'activeWorkClaims must survive isUserTurn handback')

    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-handback', turn: 2 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-handback',
      turn: 2,
      source: steeredMsg.source,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p1-handback',
      turn: 2,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'handback W1 completed',
    })
    assert.equal(rt.coordDb.getWork(wHandback.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p1-handback'), false)
    assert.equal(rt.hasActiveWorkClaim(wHandback.workId), false)
    assert.equal(
      await probeHasOpenEvidence('sess-p1-handback', steeredMsg.source.idempotencyKey, 2, agentHandback),
      false,
      'handback turnDeliveryEvidence must clear after Turn 2 finalization',
    )

    // 3. Direct/group-dispatch turnDeliveryEvidence (no activeClaim):
    //    unrelated Turn 5 end preserves live Turn 6 evidence on a running agent, while a terminated agent finalizes cleanly.
    const { work: wDirectLive } = rt.coordDb.createWork({
      botId: 'b-direct-live',
      kind: 'room_work',
      sessionId: 'sess-p1-direct-live',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirectLive.workId,
      idempotencyKey: 'dk-direct-live-6',
      sessionId: 'sess-p1-direct-live',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-direct-live', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-direct-live',
      turn: 6,
      source: { idempotencyKey: 'dk-direct-live-6' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-direct-live' })
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p1-direct-live', turn: 5, reasonKind: 'completed' })

    // Turn 6 direct evidence must still authorize cancellation on the running agent.
    await rt.abortWorkExecution(wDirectLive.workId, { reason: 'stop live direct work' })
    assert.equal(agentDirectLive.cancelled.length, 1, 'unrelated Turn 5 end must not wipe active Turn 6 direct turnDeliveryEvidence')
    assert.equal(
      await probeHasOpenEvidence('sess-p1-direct-live', 'dk-direct-live-6', 6, agentDirectLive),
      false,
      'abortWorkExecution must finalize deferred direct turnDeliveryEvidence cleanly',
    )

    const { work: wDirectTerm } = rt.coordDb.createWork({
      botId: 'b-direct-term',
      kind: 'room_work',
      sessionId: 'sess-p1-direct-term',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wDirectTerm.workId,
      idempotencyKey: 'dk-direct-term-6',
      sessionId: 'sess-p1-direct-term',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p1-direct-term', turn: 6 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p1-direct-term',
      turn: 6,
      source: { idempotencyKey: 'dk-direct-term-6' },
    })
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p1-direct-term' })
    agentDirectTerm.status = 'idle'
    rt.notifyTurnLifecycle({ type: 'turn/ended', sessionId: 'sess-p1-direct-term', turn: 5, reasonKind: 'completed' })
    agentDirectTerm.status = 'running'
    assert.equal(
      await probeHasOpenEvidence('sess-p1-direct-term', 'dk-direct-term-6', 6, agentDirectTerm),
      false,
      'terminated agent must finalize deferred direct turnDeliveryEvidence without leaking',
    )
  })

  it('preserves live-turn auxiliary maps across deferred release through turn/ended and wipes them on finalization', async () => {
    const agentYield = makeFakeAgent('sess-p12-yield', { status: 'running' })
    const agentObs = makeFakeAgent('sess-p12-obs', { status: 'running' })
    const agents = new Map([
      ['sess-p12-yield', agentYield],
      ['sess-p12-obs', agentObs],
    ])
    const { ctx, rt } = makeHarness({ agents })

    // 1. fallbackYieldedSessions + latestObservedTurn survive deferred release while scheduling state clears immediately.
    const { work: wYield } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p12-yield',
      sessionId: 'sess-p12-yield',
      deliveryKey: 'dk-p12-yield',
      withUnreadFollowUp: false,
    })
    assert.equal((await rt.adoptActiveDelivery(wYield, 'sess-p12-yield', { status: 'running', consumed: true, turn: 4 })).adopted, true)
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-yield', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p12-yield',
      turn: 4,
      source: { idempotencyKey: 'dk-p12-yield' },
    })
    const { work: wHeld } = createStrandedRunningWork(rt.coordDb, {
      botId: 'b-p12-held',
      sessionId: 'sess-p12-yield',
      deliveryKey: 'dk-p12-held',
    })
    assert.equal((await rt.adoptActiveDelivery(wHeld, 'sess-p12-yield', { status: 'queued', consumed: false })).held, true)

    rt.yieldToolTurn({ sessionId: 'sess-p12-yield' }, 'ask_back')
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-yield' })

    // Scheduling state must clear immediately, while live-turn auxiliary maps stay intact during the running turn.
    assert.notEqual(rt.recoverStrandedRunningWork(wHeld.workId).reason, 'in_flight', 'held adoptions must clear immediately on deferred release')
    assert.equal(rt.wasFallbackYielded('sess-p12-yield', 4), true, 'fallbackYieldedSessions must survive deferred release while turn is running')
    const preStepMidTurn = await ctx.runHook(
      'agent/pre-step',
      { agent: agentYield, step: 2, messages: [{ role: 'user', content: 'continue' }] },
      async () => ({ kind: 'continue', messages: [{ role: 'user', content: 'continue' }] }),
    )
    assert.deepEqual(preStepMidTurn, { kind: 'enter', messages: [] }, 'pre-step D4 yield guard must stay active during deferred release')

    const midLive = { turn: -1 }
    rt.live = new Map([['sess-p12-yield', midLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p12-yield', 'dk-stale-mid', { status: 'running', consumed: true, turn: 2 })
    assert.equal(midLive.turn, -1, 'latestObservedTurn must survive deferred release to block stale turn-2 seeding mid-turn')
    rt.live = undefined

    // Finishing turn 4 must settle wYield as yielded (NOT done) and then wipe all live-turn auxiliary state.
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p12-yield',
      turn: 4,
      reasonKind: 'completed',
      text: 'asked user a clarifying question',
    })
    assert.equal(rt.coordDb.getWork(wYield.workId).status, 'idle', 'D4 fallback yield must settle work as yielded (idle), NOT done')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-yield'), false)
    assert.equal(rt.hasActiveWorkClaim(wYield.workId), false)
    assert.equal(rt.wasFallbackYielded('sess-p12-yield', 4), false, 'finalization must clear fallbackYieldedSessions and recentFallbackYieldTurns')

    const postLive = { turn: -1 }
    rt.live = new Map([['sess-p12-yield', postLive]])
    rt.seedAdoptedLiveTurnEvidence('sess-p12-yield', 'dk-after-yield-final', { status: 'running', consumed: true, turn: 2 })
    assert.equal(postLive.turn, 2, 'finalization must clear latestObservedTurn cleanly')
    rt.live = undefined

    // 2. turnObservedUserMessages survives deferred release so an unrelated user turn ending without
    //    hadUserMessage still recognizes a committed user message and does not prematurely release W1.
    const { work: wObs } = rt.coordDb.createWork({
      botId: 'b-p12-obs',
      kind: 'task',
      sessionId: 'sess-p12-obs',
      priority: 'interactive',
    })
    rt.coordDb.receiveMessage({
      workId: wObs.workId,
      kind: 'request',
      bodyPreview: 'obs work',
      payload: { text: 'obs work' },
      wake: true,
    })
    await rt.kickScheduler({ workId: wObs.workId })
    const obsSentSource = agentObs.followups[0].msg.source
    // Plain user message with no idempotencyKey populates ONLY turnObservedUserMessages (not turnDeliveryEvidence).
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-obs', turn: 3 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p12-obs',
      turn: 3,
      source: { kind: 'user' },
    })

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p12-obs' })
    // User turn 3 ends with hadUserMessage omitted/false and empty inbox: only turnObservedUserMessages keeps W1 alive.
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p12-obs',
      turn: 3,
      reasonKind: 'completed',
      isUserTurn: true,
      hadUserMessage: false,
    })
    assert.equal(rt.hasActiveSessionClaim('sess-p12-obs'), true, 'turnObservedUserMessages must survive deferred release and protect W1 on Turn 3 end')
    assert.equal(rt.hasActiveWorkClaim(wObs.workId), true)

    // W1 then runs on Turn 4 and finalizes cleanly.
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p12-obs', turn: 4 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p12-obs',
      turn: 4,
      source: obsSentSource,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p12-obs',
      turn: 4,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'obs work done',
    })
    assert.equal(rt.coordDb.getWork(wObs.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p12-obs'), false)
    assert.equal(rt.hasActiveWorkClaim(wObs.workId), false)
  })

  it('retains admitted queued and pending-dispatched claims on idle live agents across permanent release while clearing truly idle sessions immediately', async () => {
    const agentQueuedAbort = makeFakeAgent('sess-p13-queued-abort', { status: 'idle', queueInInbox: true })
    const agentQueuedSettle = makeFakeAgent('sess-p13-queued-settle', { status: 'idle', queueInInbox: true })
    const agentPendingBind = makeFakeAgent('sess-p13-pending-bind', { status: 'idle' })
    const agentPendingDispose = makeFakeAgent('sess-p13-pending-disp', { status: 'idle' })
    const agentTrulyIdle = makeFakeAgent('sess-p13-truly-idle', { status: 'idle', queueInInbox: false })
    const agents = new Map([
      ['sess-p13-queued-abort', agentQueuedAbort],
      ['sess-p13-queued-settle', agentQueuedSettle],
      ['sess-p13-pending-bind', agentPendingBind],
      ['sess-p13-pending-disp', agentPendingDispose],
      ['sess-p13-truly-idle', agentTrulyIdle],
    ])
    const { ctx, rt } = makeHarness({ agents })

    const enqueueTaskWork = (botId, sessionId, text) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.receiveMessage({
        workId: work.workId,
        kind: 'request',
        bodyPreview: text,
        payload: { text },
        wake: true,
      })
      return work
    }

    // 1. Admitted & queued in live inbox while agent.status is still 'idle' -> retained so abortWorkExecution can cancel once running.
    const wQueuedAbort = enqueueTaskWork('b-p13-qa', 'sess-p13-queued-abort', 'queued abort')
    await rt.kickScheduler({ workId: wQueuedAbort.workId })
    assert.equal(agentQueuedAbort.status, 'idle')
    assert.equal(agentQueuedAbort.inbox.nextTurn.length, 1)
    const qaMsg = agentQueuedAbort.inbox.nextTurn[0]

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-queued-abort' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-abort'), true, 'admitted queued delivery on idle live agent must be retained')
    assert.equal(rt.hasActiveWorkClaim(wQueuedAbort.workId), true)

    // Agent now flips running and commits the queued turn; abortWorkExecution must cancel it and finalize cleanly.
    agentQueuedAbort.inbox.remove(qaMsg.id)
    agentQueuedAbort.status = 'running'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-queued-abort', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p13-queued-abort',
      turn: 1,
      source: qaMsg.source,
    })
    await rt.abortWorkExecution(wQueuedAbort.workId, { reason: 'cancel admitted queued turn' })
    assert.equal(agentQueuedAbort.cancelled.length, 1, 'abortWorkExecution must cancel retained admitted queued turn')
    assert.equal(rt.coordDb.getWork(wQueuedAbort.workId).status, 'stopped')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-abort'), false)
    assert.equal(rt.hasActiveWorkClaim(wQueuedAbort.workId), false)

    // 2. Admitted & queued in live inbox while agent.status is still 'idle' -> subsequent turn runs and settles cleanly.
    const wQueuedSettle = enqueueTaskWork('b-p13-qs', 'sess-p13-queued-settle', 'queued settle')
    await rt.kickScheduler({ workId: wQueuedSettle.workId })
    assert.equal(agentQueuedSettle.status, 'idle')
    assert.equal(agentQueuedSettle.inbox.nextTurn.length, 1)
    const qsMsg = agentQueuedSettle.inbox.nextTurn[0]

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-queued-settle' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-settle'), true)
    assert.equal(rt.hasActiveWorkClaim(wQueuedSettle.workId), true)

    agentQueuedSettle.inbox.remove(qsMsg.id)
    agentQueuedSettle.status = 'running'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-queued-settle', turn: 1 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p13-queued-settle',
      turn: 1,
      source: qsMsg.source,
    })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p13-queued-settle',
      turn: 1,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'queued turn done',
    })
    assert.equal(rt.coordDb.getWork(wQueuedSettle.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-queued-settle'), false)
    assert.equal(rt.hasActiveWorkClaim(wQueuedSettle.workId), false)

    // 3. pendingDispatchedTurnBind === true on idle live agent -> retained until turn binds & settles (or agent disposes).
    const makeWaitingWork = (botId, sessionId) => {
      const { work } = rt.coordDb.createWork({ botId, kind: 'task', sessionId, priority: 'interactive' })
      rt.coordDb.parkWaiting(work.workId)
      assert.equal(rt.coordDb.getWork(work.workId).status, 'waiting')
      return work
    }
    const wPendingBind = makeWaitingWork('b-p13-pb', 'sess-p13-pending-bind')
    const pendingClaim = rt.adoptDispatchedSessionContinuation('sess-p13-pending-bind', {
      workId: wPendingBind.workId,
      childSessionId: 'child-sess-1',
    })
    assert.ok(pendingClaim)
    assert.equal(pendingClaim.pendingDispatchedTurnBind, true)

    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-pending-bind' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-bind'), true, 'pendingDispatchedTurnBind claim on idle live agent must be retained')
    assert.equal(rt.hasActiveWorkClaim(wPendingBind.workId), true)

    agentPendingBind.status = 'running'
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p13-pending-bind', turn: 3 })
    rt.notifyTurnLifecycle({
      type: 'turn/ended',
      sessionId: 'sess-p13-pending-bind',
      turn: 3,
      reasonKind: 'completed',
      isUserTurn: false,
      hadUserMessage: true,
      text: 'dispatched receipt done',
    })
    assert.equal(rt.coordDb.getWork(wPendingBind.workId).status, 'done')
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-bind'), false)
    assert.equal(rt.hasActiveWorkClaim(wPendingBind.workId), false)

    // Disposing the idle live agent before turn start cleans up deferred pendingDispatchedTurnBind claim.
    const wPendingDisp = makeWaitingWork('b-p13-pd', 'sess-p13-pending-disp')
    assert.ok(rt.adoptDispatchedSessionContinuation('sess-p13-pending-disp', {
      workId: wPendingDisp.workId,
      childSessionId: 'child-sess-2',
    }))
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-pending-disp' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-disp'), true)
    ctx.emit('agent/disposed', { agent: agentPendingDispose })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-pending-disp'), false)
    assert.equal(rt.hasActiveWorkClaim(wPendingDisp.workId), false)

    // 4. Truly idle archived session with NO queued delivery in inbox clears immediately.
    const wTrulyIdle = enqueueTaskWork('b-p13-idle', 'sess-p13-truly-idle', 'already drained')
    await rt.kickScheduler({ workId: wTrulyIdle.workId })
    assert.equal(agentTrulyIdle.status, 'idle')
    assert.equal(agentTrulyIdle.inbox.nextTurn.length, 0)
    assert.equal(agentTrulyIdle.inbox.nextStep.length, 0)
    ctx.emit('workspace/session-archived', { sessionId: 'sess-p13-truly-idle' })
    assert.equal(rt.hasActiveSessionClaim('sess-p13-truly-idle'), false, 'truly idle session with empty inbox must clear activeClaims immediately')
    assert.equal(rt.hasActiveWorkClaim(wTrulyIdle.workId), false, 'truly idle session with empty inbox must clear activeWorkClaims immediately')
  })

  it('fails closed and retains live direct turnDeliveryEvidence when coordDb cannot be opened during permanent release', async () => {
    const agentThrow = makeFakeAgent('sess-p2-db-throw', { status: 'running' })
    const agentNull = makeFakeAgent('sess-p2-db-null', { status: 'running' })
    const agents = new Map([
      ['sess-p2-db-throw', agentThrow],
      ['sess-p2-db-null', agentNull],
    ])
    const { ctx, rt } = makeHarness({ agents })

    // 1. existingCoordDb() throws a transient DB-open error during workspace/session-archived.
    const { work: wThrow } = rt.coordDb.createWork({
      botId: 'b-p2-throw',
      kind: 'room_work',
      sessionId: 'sess-p2-db-throw',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wThrow.workId,
      idempotencyKey: 'dk-p2-throw',
      sessionId: 'sess-p2-db-throw',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p2-db-throw', turn: 5 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p2-db-throw',
      turn: 5,
      source: { idempotencyKey: 'dk-p2-throw' },
    })

    const origExisting = rt.existingCoordDb
    rt.existingCoordDb = () => {
      throw Object.assign(new Error('SQLITE_BUSY: unable to open database'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })
    }
    try {
      ctx.emit('workspace/session-archived', { sessionId: 'sess-p2-db-throw' })
    } finally {
      rt.existingCoordDb = origExisting
    }

    await rt.abortWorkExecution(wThrow.workId, { reason: 'stop after db-open throw' })
    assert.equal(agentThrow.cancelled.length, 1, 'DB-open throw must fail closed and retain live turnDeliveryEvidence')
    assert.equal(rt.coordDb.getWork(wThrow.workId).status, 'stopped')

    // 2. existingCoordDb() returns null (openHandle({ propagateFatal: false }) open failure) during archive.
    const { work: wNull } = rt.coordDb.createWork({
      botId: 'b-p2-null',
      kind: 'room_work',
      sessionId: 'sess-p2-db-null',
    })
    rt.coordDb.recordDirectDeliveryAttempt({
      workId: wNull.workId,
      idempotencyKey: 'dk-p2-null',
      sessionId: 'sess-p2-db-null',
    })
    rt.notifyTurnLifecycle({ type: 'turn/started', sessionId: 'sess-p2-db-null', turn: 7 })
    rt.notifyTurnLifecycle({
      type: 'turn/user-message',
      sessionId: 'sess-p2-db-null',
      turn: 7,
      source: { idempotencyKey: 'dk-p2-null' },
    })

    rt.existingCoordDb = () => null
    try {
      ctx.emit('workspace/session-archived', { sessionId: 'sess-p2-db-null' })
    } finally {
      rt.existingCoordDb = origExisting
    }

    await rt.abortWorkExecution(wNull.workId, { reason: 'stop after null db handle' })
    assert.equal(agentNull.cancelled.length, 1, 'unreadable/null coordDb must fail closed and retain live turnDeliveryEvidence')
    assert.equal(rt.coordDb.getWork(wNull.workId).status, 'stopped')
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
