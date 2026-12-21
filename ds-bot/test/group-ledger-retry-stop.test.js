import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'
import { loopTurn } from './relay-rows.js'

const seed = () => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2 },
  },
  rooms: {
    r1: {
      id: 'r1',
      name: 'Ops',
      members: ['a', 'b'],
      mode: 'admin',
      admin: 'b',
      named: true,
      sessions: { b: 'gb' },
      log: [],
      seq: 0,
      seen: {},
    },
  },
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: {},
  revision: 0,
})

async function createColdRoomHarness(t, { roomSessionEvents = [], emitAgentCreatedOnResolve = false } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-ledger-retry-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed()))
  const agents = new Map()
  const warnings = []
  const ctx = fakeContext({
    services: {
      agents,
      sessionPersistence: {
        open: async sid => ({
          read: async () => ({ events: sid === 'r1' ? [...roomSessionEvents] : [] }),
          close: async () => {},
        }),
      },
    },
  })
  ctx.logger = {
    warn(...args) {
      warnings.push(args.map(String).join(' '))
    },
    info() {},
  }
  let roomSnapshotCalls = 0
  const makeAgent = (sessionId) => {
    const calls = []
    const cancelled = []
    const held = []
    const events = sessionId === 'r1' ? [...roomSessionEvents] : []
    const inbox = {
      nextStep: [],
      nextTurn: held,
      remove(id) {
        const at = held.findIndex(message => message.id === id)
        if (at === -1) return false
        held.splice(at, 1)
        return true
      },
    }
    const keep = (message) => {
      calls.push(message)
      held.push(message)
    }
    return {
      id: sessionId,
      status: 'idle',
      session: {
        id: sessionId,
        snapshotEvents: () => {
          if (sessionId === 'r1') roomSnapshotCalls += 1
          return [...events]
        },
      },
      calls,
      cancelled,
      inbox,
      followup: keep,
      steer: keep,
      cancel(reason) {
        cancelled.push(reason)
      },
    }
  }
  Object.assign(ctx, {
    llm: {
      listProviders: () => [],
      listModels: async () => [],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w1', path }),
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: 's1' }),
      resolveAgent: async (sessionId) => {
        const existed = agents.has(sessionId)
        if (!existed) {
          const created = makeAgent(sessionId)
          agents.set(sessionId, created)
          if (emitAgentCreatedOnResolve) {
            for (const listener of ctx.listeners.get('agent/created') ?? []) {
              await listener({ agent: created })
            }
          }
        }
        return { agent: agents.get(sessionId) }
      },
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => true },
  })

  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, ctx, agents, warnings, getRoomSnapshotCalls: () => roomSnapshotCalls }
}

async function flushTimersAndMicrotasks(t, count, stepMs = 30_000) {
  for (let i = 0; i < count; i += 1) {
    t.mock.timers.tick(stepMs)
    await loopTurn(2)
    await loopTurn(2)
  }
}

test('pending room ledger recovery hits a retry cap instead of looping forever when readSessionEvidence keeps aborting, and resets on explicit recovery (#3726)', async (t) => {
  const { rt, agents, warnings } = await createColdRoomHarness(t)
  const book = 'group-r1'
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'hello after update',
    rpcId: 'rpc-loop-1',
    dispatch: 'pending',
    time: 100,
  })
  await rt.ledger.written(book)

  let memberReads = 0
  let healed = false
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    memberReads += 1
    if (!healed) {
      return { status: 'error', error: new Error('session observation was aborted') }
    }
    return { status: 'ok', events: [], persisted: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(memberReads, 1)

  // Drive well past any finite retry cap (30 × 30s = 15 simulated minutes).
  await flushTimersAndMicrotasks(t, 30, 30_000)
  const readsAfter30 = memberReads
  assert.ok(readsAfter30 >= 2, `expected retries to run before capping, saw ${readsAfter30}`)
  assert.ok(readsAfter30 <= 25, `expected bounded retries before circuit breaker trips, saw ${readsAfter30} reads`)

  const warningsAfter30 = warnings.length
  // Ten more 30s intervals must trigger ZERO additional reads or warnings.
  await flushTimersAndMicrotasks(t, 10, 30_000)
  assert.equal(
    memberReads,
    readsAfter30,
    `retry loop must converge after hitting its cap instead of firing forever (grew from ${readsAfter30} to ${memberReads})`,
  )
  assert.equal(
    warnings.length,
    warningsAfter30,
    'circuit-broken room must not keep emitting retry warnings on later ticks',
  )
  assert.ok(
    warnings.some(line => /pausing|stopping|exhausted|cap|max retries/i.test(line)),
    `expected a terminal retry-cap warning, saw: ${warnings.slice(-3).join(' | ')}`,
  )

  // Once evidence heals, explicit recovery must clear the breaker and deliver the pending invite.
  healed = true
  const recovered = await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(recovered, 1, 'explicit recovery after healing must deliver the pending dispatch')
  const deliveryDeadline = Date.now() + 3_000
  while ((agents.get('gb')?.calls.length ?? 0) < 1 && Date.now() < deliveryDeadline) {
    await loopTurn(10)
  }
  assert.equal(agents.get('gb')?.calls.length, 1, 'admin member must receive the recovered invite after healing')
})

test('stopRoomWork cancels stale in-flight recoverPendingRoomLedgerDispatches so late-resolving readSessionEvidence error cannot re-arm retries (#3726)', async (t) => {
  const { rt, warnings, getRoomSnapshotCalls } = await createColdRoomHarness(t)
  const staleReadGate = Promise.withResolvers()
  let roomReads = 0
  let staleReadStarted = false

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') {
      roomReads += 1
      if (roomReads === 1) {
        staleReadStarted = true
        return staleReadGate.promise
      }
      return { status: 'ok', events: [], persisted: true }
    }
    return { status: 'error', error: new Error('session observation was aborted') }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  const inflightRecovery = rt.recoverPendingRoomLedgerDispatches('r1')
  while (!staleReadStarted) await loopTurn(2)

  await rt.stopRoomWork('r1')
  const readsAtStop = roomReads

  // Now the pre-stop readSessionEvidence aborts and wakes the stale recovery.
  staleReadGate.resolve({ status: 'error', error: new Error('session observation was aborted') })
  await inflightRecovery
  const snapshotsAfterResolve = getRoomSnapshotCalls()
  const warningsAfterResolve = warnings.length

  // Stale recovery must NOT re-arm pendingColdRoomReconstructions or schedulePendingRoomLedgerRetry.
  await flushTimersAndMicrotasks(t, 5, 30_000)
  assert.equal(
    roomReads,
    readsAtStop,
    `stale in-flight recovery must not re-arm evidence reads after stopRoomWork (reads grew from ${readsAtStop} to ${roomReads})`,
  )
  assert.equal(
    getRoomSnapshotCalls(),
    snapshotsAfterResolve,
    `stale in-flight recovery must not re-arm retry timer loops after stopRoomWork (room snapshots grew from ${snapshotsAfterResolve} to ${getRoomSnapshotCalls()})`,
  )
  assert.equal(
    warnings.length,
    warningsAfterResolve,
    `stale in-flight recovery must not emit scheduled retry warnings after stopRoomWork (${warnings.slice(warningsAfterResolve).join(' | ')})`,
  )
})

test('stopRoomWork prevents stale in-flight recovery from appending new pending ledger dispatches (#3726)', async (t) => {
  const { rt, agents } = await createColdRoomHarness(t)
  const staleReadGate = Promise.withResolvers()
  let roomReads = 0
  let staleStarted = false
  const orphanedEvent = {
    type: 'user/message',
    seq: 1,
    time: 100,
    data: {
      id: 'msg-stale-1',
      content: [{ type: 'text', text: 'stale orphaned prompt' }],
      source: { kind: 'user', rpcId: 'rpc-stale-1' },
    },
  }

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') {
      roomReads += 1
      if (roomReads === 1) {
        staleStarted = true
        return staleReadGate.promise
      }
      return { status: 'error', error: new Error('session observation was aborted') }
    }
    return { status: 'error', error: new Error('session observation was aborted') }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  const inflightRecovery = rt.recoverPendingRoomLedgerDispatches('r1')
  while (!staleStarted) await loopTurn(2)

  await rt.stopRoomWork('r1')
  const countAtStop = rt.ledger.records('group-r1').length
  const readsAtStop = roomReads

  staleReadGate.resolve({ status: 'ok', persisted: true, events: [orphanedEvent] })
  await inflightRecovery
  await flushTimersAndMicrotasks(t, 3, 30_000)

  const appendedPending = rt.ledger.records('group-r1')
    .slice(countAtStop)
    .filter(rec => rec?.rpcId === 'rpc-stale-1' || rec?.dispatch === 'pending')
  assert.deepEqual(appendedPending, [], 'stale in-flight recovery must not append new pending dispatches after stopRoomWork')
  assert.equal(agents.get('gb')?.calls.length ?? 0, 0, 'stale recovery must not dispatch to members after stopRoomWork')
  assert.equal(roomReads, readsAtStop, 'stale recovery must not re-arm retries after stopRoomWork')
})

test('agent/created triggered during cold stopRoomWork must not reconstruct pending ledger dispatches or arm retries (#3726)', async (t) => {
  const orphanedEvent = {
    type: 'user/message',
    seq: 1,
    time: 100,
    data: {
      id: 'msg-cold-stop-1',
      content: [{ type: 'text', text: 'cold turn during stop' }],
      source: { kind: 'user', rpcId: 'rpc-cold-stop-1' },
    },
  }
  const { rt } = await createColdRoomHarness(t, {
    roomSessionEvents: [orphanedEvent],
    emitAgentCreatedOnResolve: true,
  })
  let roomReads = 0
  let memberReads = 0
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') {
      roomReads += 1
      // First read (stopRoomWork cold boundary) aborts at 2s; later read inside agent/created
      // sees the persisted native turn on disk while stopRoomWork is still active.
      if (roomReads === 1) {
        return { status: 'error', error: new Error('session observation was aborted') }
      }
      return { status: 'ok', persisted: true, events: [orphanedEvent] }
    }
    memberReads += 1
    return { status: 'error', error: new Error('session observation was aborted') }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  await rt.stopRoomWork('r1')
  const readsAfterStop = memberReads
  await flushTimersAndMicrotasks(t, 5, 30_000)

  const pendingRecords = rt.ledger.records('group-r1').filter(rec => rec?.rpcId === 'rpc-cold-stop-1' && rec?.dispatch === 'pending')
  assert.deepEqual(
    pendingRecords,
    [],
    'agent/created fired during stopRoomWork must not reconstruct new pending dispatches into the ledger',
  )
  assert.equal(
    memberReads,
    readsAfterStop,
    `agent/created during stopRoomWork must not arm background retry reads (grew from ${readsAfterStop} to ${memberReads})`,
  )
})

test('stopRoomWork permanently stops an armed and in-flight member-receipt retry loop and cancels pending dispatches (#3726)', async (t) => {
  const { rt, warnings, getRoomSnapshotCalls } = await createColdRoomHarness(t)
  const book = 'group-r1'
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'stuck dispatch',
    rpcId: 'rpc-stuck-1',
    dispatch: 'pending',
    time: 100,
  })
  await rt.ledger.written(book)

  let memberReads = 0
  let pauseNextMemberRead = false
  let pausedMemberGate
  let pausedMemberStarted = false

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    memberReads += 1
    if (pauseNextMemberRead) {
      pauseNextMemberRead = false
      pausedMemberStarted = true
      return pausedMemberGate.promise
    }
    return { status: 'error', error: new Error('session observation was aborted') }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  // 1. Initial recovery defers and arms the retry timer.
  await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(memberReads, 1)

  // 2. First scheduled retry fires and hangs inside member readSessionEvidence.
  pausedMemberGate = Promise.withResolvers()
  pauseNextMemberRead = true
  t.mock.timers.tick(200)
  while (!pausedMemberStarted) await loopTurn(2)
  assert.equal(memberReads, 2)

  // 3. User clicks Stop while retry #1 is mid-flight awaiting member evidence.
  await rt.stopRoomWork('r1')
  const cancelledRecords = rt.ledger.records(book).filter(rec => rec?.event === 'dispatched' && rec?.cancelled === true)
  assert.ok(cancelledRecords.length >= 1, 'stopRoomWork must persist cancellation for pending dispatches')
  const warningsAtStop = warnings.length

  // 4. Stale member read aborts and wakes the mid-flight retry.
  pausedMemberGate.resolve({ status: 'error', error: new Error('session observation was aborted') })
  await loopTurn(5)
  const readsAfterStop = memberReads
  const snapshotsAfterResolve = getRoomSnapshotCalls()

  // 5. Stale mid-flight retry must NOT log a late defer warning or re-arm any retry timer tick.
  await flushTimersAndMicrotasks(t, 5, 30_000)
  assert.equal(
    warnings.slice(warningsAtStop).filter(line => line.includes('deferring room ledger dispatch')).length,
    0,
    'stale in-flight member retry must not log late deferring warnings after stopRoomWork',
  )
  assert.equal(
    memberReads,
    readsAfterStop,
    `stopRoomWork must permanently halt member evidence reads (grew from ${readsAfterStop} to ${memberReads})`,
  )
  assert.equal(
    getRoomSnapshotCalls(),
    snapshotsAfterResolve,
    `stopRoomWork must permanently halt scheduled retry timer ticks (room snapshots grew from ${snapshotsAfterResolve} to ${getRoomSnapshotCalls()})`,
  )
})

test('new activity behind an exhausted ledger head resumes retries and drains held posts (#3726)', async (t) => {
  for (const path of ['group_relay', 'joinRound', 'holdForNextRound']) {
    await t.test(path, async (t) => {
      const { rt, warnings } = await createColdRoomHarness(t)
      const room = rt.roomOf('r1')
      const book = 'group-r1'
      rt.ledger.append(book, { seq: 1, who: 'User', text: 'old request', rpcId: 'old', dispatch: 'pending', time: 100 })
      await rt.ledger.written(book)
      room.seq = 1
      let readable = false
      let reads = 0
      rt.readSessionEvidence = async (sid) => {
        if (sid === 'r1') return { status: 'ok', persisted: true, events: [] }
        reads += 1
        if (!readable) return { status: 'error', error: new Error('session observation was aborted') }
        // The member had already received the head before the crash.
        return { status: 'ok', persisted: true, events: [{
          seq: 1, type: 'user/message', time: 101,
          data: { source: { kind: 'bot', role: 'room', roomId: room.id, ledgerDispatchSeqs: [1] } },
        }] }
      }
      const delivered = []
      rt.deliver = async (args) => {
        delivered.push(args.text)
        setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
        return { ok: true }
      }
      t.mock.timers.enable({ apis: ['setTimeout'] })
      await rt.recoverPendingRoomLedgerDispatches(room)
      await flushTimersAndMicrotasks(t, 20)
      assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
      const paused = reads
      await flushTimersAndMicrotasks(t, 2)
      assert.equal(reads, paused)

      const text = 'fresh request'
      if (path === 'holdForNextRound') {
        // The round closes while the external post waits for its ledger write.
        rt.roomProgress.set('round', { roomId: room.id, slots: [], nudge() {} })
        const post = rt.postToRoom(room, rt.botOf('a'), text, { externalPost: true, route: { kind: 'call', to: ['b'] } })
        rt.roomProgress.delete('round')
        await post
      } else {
        if (path === 'joinRound') {
          // The opening round fails while the relay is waiting for it.
          rt.roomProgress.set('round', {
            roomId: room.id, starting: true, slots: [],
            get ready() {
              rt.roomProgress.delete('round')
              return Promise.resolve()
            },
          })
        }
        rt.roomInbox.set(room.id, [{ text, rpcId: 'fresh' }])
        await rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent: { id: room.id }, callId: 'relay' })
      }
      assert.deepEqual(delivered, [])
      await flushTimersAndMicrotasks(t, 1, 200)
      assert.ok(reads > paused, 'new activity must restart the retry timer')
      assert.deepEqual(delivered, [])
      readable = true
      await flushTimersAndMicrotasks(t, 1, 400)
      for (let i = 0; i < 400 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()
      assert.equal(rt.roomProgress.size, 0)
      const settled = reads
      await flushTimersAndMicrotasks(t, 2)
      assert.equal(reads, settled, 'a drained queue must stay idle')
      assert.ok(rt.ledger.records(book).some(row => row.event === 'dispatched' && row.targetSeq === 1))
      assert.equal(delivered.length, 1)
      assert.ok(delivered[0].includes(text))
    })
  }
})

test('Margo-1 (#3726): post-stop pending dispatch retries after suspended stopRoomWork finishes while pre-stop work stays cancelled', async (t) => {
  const { rt, ctx } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'pre-stop A', rpcId: 'rpc-a', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  // Suspend stopRoomWork inside cancelRoomQueues' resolveAgent('r1') (after bumpRoomStopGen).
  const atStopResolve = Promise.withResolvers()
  const releaseStopResolve = Promise.withResolvers()
  const origResolveAgent = rt.resolveAgent
  let held = false
  rt.resolveAgent = async (sid, ...args) => {
    if (sid === 'r1' && !held) {
      held = true
      atStopResolve.resolve()
      await releaseStopResolve.promise
    }
    return origResolveAgent.call(rt, sid, ...args)
  }
  t.after(() => {
    releaseStopResolve.resolve()
    rt.resolveAgent = origResolveAgent
  })

  let readable = false
  let memberReads = 0
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    memberReads += 1
    if (!readable) return { status: 'error', error: new Error('member flush pending') }
    return { status: 'ok', events: [], persisted: true }
  }
  const delivered = []
  rt.deliver = async (args) => {
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  // 1. Start stopRoomWork and suspend inside resolveAgent('gb').
  const stopPromise = rt.stopRoomWork('r1')
  await atStopResolve.promise
  const postStopGen = rt.roomStopGenOf('r1')

  // 2. While old stop is suspended, new user message C enters inbox (recorded in stopGuard.postStopKeys)
  //    and its durable pending ledger row fails receipt check, deferring retry under postStopGen.
  for (const listener of ctx.listeners.get('session/event') ?? []) {
    listener({ id: 'r1' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'msg-c', source: { kind: 'user', rpcId: 'rpc-c' } }] } })
  }
  rt.ledger.append(book, { seq: 2, who: 'User', text: 'post-stop C', rpcId: 'rpc-c', messageId: 'msg-c', dispatch: 'pending', time: 200 })
  await rt.ledger.written(book)
  room.seq = 2
  await rt.recoverPendingRoomLedgerDispatches('r1', undefined, { stopGen: postStopGen })
  assert.equal(memberReads, 0, 'recovery must stay deferred while stopRoomWork is active')

  // 3. Finish old stop: A stays cancelled, C stays pending and gets retried automatically.
  releaseStopResolve.resolve()
  await stopPromise
  const cancelled = rt.ledger.records(book).filter(rec => rec?.event === 'dispatched' && rec?.cancelled === true)
  assert.ok(cancelled.some(rec => rec.targetSeq === 1), 'pre-stop A must be cancelled')
  assert.equal(cancelled.some(rec => rec.targetSeq === 2), false, 'post-stop C must remain uncancelled')

  readable = true
  await flushTimersAndMicrotasks(t, 1, 200)
  for (let i = 0; i < 200 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()
  assert.ok(memberReads >= 1, 'deferred post-stop retry must run once stopRoomWork completes')
  assert.equal(delivered.length, 1)
  assert.ok(delivered[0].includes('post-stop C'))
  assert.equal(delivered[0].includes('pre-stop A'), false)
})

test('Margo-2 (#3726): stale recovery suspended inside supersedeRoomLedgerLine never re-arms retry after stopRoomWork completes', async (t) => {
  const nativeEvent = {
    seq: 1,
    type: 'user/message',
    time: 101,
    data: { id: 'm-stale', content: [{ type: 'text', text: 'stale op' }], source: { kind: 'user', rpcId: 'rpc-stale-sup' } },
  }
  const { rt, ctx, warnings, getRoomSnapshotCalls } = await createColdRoomHarness(t, { roomSessionEvents: [nativeEvent] })
  // Resolve a live room agent so stopRoomWork takes the live path while reconcileRoomLedgerWithSessionEvents
  // calls supersedeRoomLedgerLine -> confirmRoomNativeUserMessagePersisted -> sessionPersistence.open('r1').
  await ctx.sessionController.resolveAgent('r1')
  const room = rt.roomOf('r1')
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'stale op', rpcId: 'rpc-stale-sup', messageId: 'm-stale', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  const persistence = ctx.get('sessionPersistence')
  const origOpen = persistence.open
  let confirmReads = 0
  let paused = false
  const pauseGate = Promise.withResolvers()
  persistence.open = async (sid, ...args) => {
    if (sid === 'r1') {
      confirmReads += 1
      if (!paused) {
        paused = true
        return {
          read: async () => pauseGate.promise,
          close: async () => {},
        }
      }
      return {
        read: async () => ({ events: [] }),
        close: async () => {},
      }
    }
    return origOpen.call(persistence, sid, ...args)
  }
  t.after(() => {
    pauseGate.resolve({ events: [] })
    persistence.open = origOpen
  })

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  const recovery = rt.recoverPendingRoomLedgerDispatches('r1')
  while (!paused) await loopTurn(2)

  // Stop runs completely to exit while supersedeRoomLedgerLine awaits confirmRoomNativeUserMessagePersisted.
  await rt.stopRoomWork('r1')
  const readsAtStop = confirmReads
  const warningsAtStop = warnings.length

  // Now the suspended confirm read resolves unconfirmed after isStoppingRoom() is false again.
  pauseGate.resolve({ events: [] })
  await recovery
  await loopTurn(5)
  const snapshotsAfterResolve = getRoomSnapshotCalls()

  await flushTimersAndMicrotasks(t, 5, 30_000)
  assert.equal(confirmReads, readsAtStop, 'stale supersedeRoomLedgerLine must not re-arm retry timers after stop completed')
  assert.equal(getRoomSnapshotCalls(), snapshotsAfterResolve, 'stale supersedeRoomLedgerLine must not trigger subsequent retry ticks after stop completed')
  assert.equal(
    warnings.slice(warningsAtStop).filter(line => line.includes('pausing pending room ledger')).length,
    0,
    'stale helper must not spin retries into exhausted warning after stop completed',
  )
})

test('Margo-3 (#3726): retry timer firing while an explicit recovery is in flight defers without burning attempts into exhausted', async (t) => {
  const { rt, warnings } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'slow evidence', rpcId: 'rpc-cap-active', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  let memberReads = 0
  let holdNext = false
  let holdStarted = false
  const holdGate = Promise.withResolvers()
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    memberReads += 1
    if (holdNext) {
      holdNext = false
      holdStarted = true
      return holdGate.promise
    }
    return { status: 'error', error: new Error('session observation was aborted') }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  // Drive attempts up to 15 (one away from ROOM_LEDGER_MAX_RETRIES = 16).
  await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(memberReads, 1)
  await flushTimersAndMicrotasks(t, 14, 30_000)
  assert.equal(memberReads, 15)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0)

  // Start an explicit recovery that hangs while the already-armed timer fires repeatedly.
  holdNext = true
  const explicit = rt.recoverPendingRoomLedgerDispatches('r1')
  while (!holdStarted) await loopTurn(2)
  assert.equal(memberReads, 16)

  await flushTimersAndMicrotasks(t, 5, 30_000)
  assert.equal(memberReads, 16, 'deferred timer must not run overlapping recovery while explicit recovery is in flight')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0, 'in-flight deferral must not burn attempts into exhausted')

  // Explicit recovery fails; attempt #16 must still be scheduled and executed.
  holdGate.resolve({ status: 'error', error: new Error('session observation was aborted') })
  await explicit
  await flushTimersAndMicrotasks(t, 1, 30_000)
  assert.equal(memberReads, 17, 'room must still get its final real retry after the in-flight recovery finishes')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1, 'retry cap still converges cleanly after the real 16th retry fails')
})
