import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { createClaimTracker } from '../src/host/dsh-adapter/claims.js'
import { createDirectContinuations } from '../src/host/dsh-adapter/continuations.js'
import { createTurnLifecycle } from '../src/host/dsh-adapter/lifecycle.js'
import { createNoteDelivery } from '../src/host/dsh-adapter/notes.js'
import { createWorkScheduler } from '../src/host/dsh-adapter/scheduler.js'
import { createDshAdapterState } from '../src/host/dsh-adapter/state.js'
import { createStrandedRecovery } from '../src/host/dsh-adapter/stranded-recovery.js'

function mockRt(overrides = {}) {
  return {
    ctx: {},
    config: {},
    home: '/tmp/mock-bot-home',
    dshHome: '/tmp/mock-dsh-home',
    readOnly: () => undefined,
    existingCoordDb: () => undefined,
    ...overrides,
  }
}

describe('dsh-adapter domain factories (direct unit isolation)', () => {
  test('createClaimTracker tracks active claims, turn delivery evidence, and work-settled listeners', () => {
    const state = createDshAdapterState()
    const rt = mockRt()
    const retried = []
    const claims = createClaimTracker({
      rt,
      state,
      deps: {
        adoptActiveDelivery: () => {},
        claimFromWork: w => w,
        hookCoordDbTimerCleanup: () => {},
      },
    })

    const settledEvents = []
    const off = claims.onWorkSettled(ev => settledEvents.push(ev))
    const workObj = { workId: 'w-1' }
    claims.emitWorkSettled({ outcome: 'done', work: workObj })
    // Duplicate emission for the same work object reference is deduplicated
    claims.emitWorkSettled({ outcome: 'done', work: workObj })
    assert.equal(settledEvents.length, 1)
    assert.equal(settledEvents[0].outcome, 'done')
    off()

    claims.recordTurnDeliveryEvidence('sess-1', 2, { idempotencyKey: 'key-1' })
    assert.equal(claims.turnClaimsDeliveryKey('sess-1', 2, 'key-1'), true)
    assert.equal(claims.turnClaimsDeliveryKey('sess-1', 2, 'other'), false)
    claims.clearTurnDeliveryEvidence('sess-1', 2)
    assert.equal(claims.turnClaimsDeliveryKey('sess-1', 2, 'key-1'), false)

    const record = { workId: 'w-1', claimToken: 'ct-1', deliveryKey: 'key-1' }
    state.activeClaims.set('sess-1', record)
    state.activeWorkClaims.set('w-1', 'sess-1')
    assert.equal(claims.releaseClaimRecord('sess-1', record), true)
    assert.equal(state.activeClaims.has('sess-1'), false)
    assert.equal(state.activeWorkClaims.has('w-1'), false)
    assert.deepEqual(retried, [])
  })

  test('createWorkScheduler runs prompt gates in registration order and supports unregistering', async () => {
    const state = createDshAdapterState()
    const rt = mockRt()
    const scheduler = createWorkScheduler({ rt, state, deps: {} })

    const order = []
    const off1 = scheduler.registerPromptGate(async () => {
      order.push('gate1')
      return { kind: 'pass' }
    })
    const off2 = scheduler.registerPromptGate(async () => {
      order.push('gate2')
      return { kind: 'reject', reason: 'busy' }
    })

    const res1 = await scheduler.runPromptGates({ sessionId: 's-1' })
    assert.deepEqual(res1, { kind: 'reject', reason: 'busy' })
    assert.deepEqual(order, ['gate1', 'gate2'])

    off2()
    const res2 = await scheduler.runPromptGates({ sessionId: 's-1' })
    assert.deepEqual(res2, { kind: 'pass' })
    off1()
  })

  test('createWorkScheduler partitions card receipt inbox messages separately from normal messages', () => {
    const state = createDshAdapterState()
    const rt = mockRt()
    const scheduler = createWorkScheduler({ rt, state, deps: {} })

    const rows = [
      { seq: 1, kind: 'receipt', payload: { role: 'secret', callId: 'c1' }, text: 'secret receipt' },
      { seq: 2, kind: 'message', payload: { role: 'user' }, text: 'hello' },
      { seq: 3, kind: 'receipt', payload: { role: 'answer', rootCallId: 'c2' }, text: 'answer receipt' },
    ]
    const parts = scheduler.partitionInboxParts(rows)
    assert.equal(parts.length, 3)
    assert.equal(parts[0].receipt, true)
    assert.equal(parts[1].receipt, false)
    assert.equal(parts[2].receipt, true)
  })

  test('createTurnLifecycle settles aborted delegated work via mock coordDb without full runtime', () => {
    const state = createDshAdapterState()
    const settledCalls = []
    const emitted = []
    const fakeWork = {
      workId: 'w-abort',
      botId: 'bot-1',
      kind: 'delegated',
      status: 'running',
      claimToken: 'ct-1',
      activeDeliveryKey: 'dk-1',
      revision: 1,
      claimedRevision: 1,
      claimedInboxSeq: 1,
      meta: {},
    }
    const coordDb = {
      readonly: false,
      isClosed: () => false,
      getWork: () => fakeWork,
      settleWork: (arg) => {
        settledCalls.push(arg)
        return { settled: true, work: { ...fakeWork, status: 'stopped' } }
      },
    }
    const rt = mockRt({ existingCoordDb: () => coordDb, coordDb })
    const claim = {
      workId: 'w-abort',
      claimToken: 'ct-1',
      claimedRevision: 1,
      claimedInboxSeq: 1,
      deliveryKey: 'dk-1',
    }
    state.activeClaims.set('sess-abort', claim)
    state.activeWorkClaims.set('w-abort', 'sess-abort')

    const lifecycle = createTurnLifecycle({
      rt,
      state,
      deps: {
        hookCoordDbTimerCleanup: () => {},
        isStopped: () => false,
        pruneStaleActiveClaim: () => claim,
        infoMatchesClaim: () => true,
        releaseClaimRecord: (sid) => {
          state.activeClaims.delete(sid)
          state.activeWorkClaims.delete('w-abort')
          return true
        },
        clearTurnDeliveryEvidence: () => {},
        exactTurnDeliveryEvidence: () => undefined,
        clearPreStepAcceptedContinuations: () => {},
        activeClaimOwnsWork: () => true,
        claimAuthFor: () => ({ claimToken: 'ct-1' }),
        buildTerminalResultMeta: () => ({}),
        emitWorkSettled: ev => emitted.push(ev),
        kickScheduler: () => {},
        scheduleRetryIfReady: () => {},
        resetReconcileBackoff: () => {},
        ensureReconcileTimer: () => {},
        retryHeldAdoptions: () => {},
        scanPendingDirectContinuations: () => {},
        clearTransientRetryTimer: () => {},
        retireCommittedNoteCopiesAfterFlush: () => {},
        retirePendingContinuationAfterFlush: () => {},
      },
    })

    lifecycle.notifyTurnLifecycle({
      type: 'turn/aborted',
      sessionId: 'sess-abort',
      turn: 1,
      info: { coordWorkId: 'w-abort', idempotencyKey: 'dk-1' },
      hadUserMessage: true,
      reason: 'user_cancelled',
    })

    assert.equal(settledCalls.length, 1)
    assert.equal(settledCalls[0].outcome, 'stopped')
    assert.equal(emitted.length, 1)
    assert.equal(emitted[0].outcome, 'stopped')
  })

  test('createStrandedRecovery returns stopped when host is disposed or read-only', async () => {
    const state = createDshAdapterState()
    state.disposed = true
    const rt = mockRt()
    const stranded = createStrandedRecovery({ rt, state, deps: {} })

    assert.deepEqual(stranded.recoverStrandedRunningWork('w-1'), { requeued: false, reason: 'stopped' })
    assert.deepEqual(await stranded.recoverStrandedRunningWorkAsync('w-1'), { requeued: false, reason: 'stopped' })
  })

  test('createDirectContinuations and createNoteDelivery instantiate cleanly with lightweight mocks', () => {
    const state = createDshAdapterState()
    const rt = mockRt()
    const continuations = createDirectContinuations({ rt, state, deps: {} })
    const notes = createNoteDelivery({ rt, state, deps: {} })

    assert.equal(typeof continuations.pumpDirectContinuation, 'function')
    assert.equal(typeof continuations.gateCoordinationStep, 'function')
    assert.equal(typeof notes.dispatchNote, 'function')
    assert.equal(typeof notes.handlePreStep, 'function')
    assert.equal(notes.isNoteMessageSource({ role: 'note' }), true)
    assert.equal(notes.isNoteMessageSource({ silent: true }), true)
    assert.equal(notes.isNoteMessageSource({ role: 'user' }), false)
  })
})
