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
  const persistedEvents = new Map()
  if (roomSessionEvents.length > 0) persistedEvents.set('r1', [...roomSessionEvents])
  const ctx = fakeContext({
    services: {
      agents,
      sessionPersistence: {
        open: async sid => ({
          read: async () => ({ events: [...(persistedEvents.get(sid) ?? [])] }),
          close: async () => {},
        }),
      },
    },
  })
  const recordDeliveredReceipt = (args) => {
    const sid = args?.sessionId
    if (typeof sid !== 'string' || sid === '') return
    const list = persistedEvents.get(sid) ?? []
    list.push({
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        source: {
          kind: 'bot',
          role: 'room',
          roomId: args.roomId,
          ...(args.exchangeId !== undefined ? { exchangeId: args.exchangeId } : {}),
          ...(args.idempotencyKey !== undefined ? { idempotencyKey: args.idempotencyKey } : {}),
          ...(Array.isArray(args.ledgerDispatchSeqs) ? { ledgerDispatchSeqs: [...args.ledgerDispatchSeqs] } : {}),
          ...(Array.isArray(args.roomMessageIdentities) ? { roomMessageIdentities: [...args.roomMessageIdentities] } : {}),
        },
      },
    })
    persistedEvents.set(sid, list)
  }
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
  return { rt, ctx, agents, warnings, recordDeliveredReceipt, getRoomSnapshotCalls: () => roomSnapshotCalls }
}

const ledgerRetryWarnings = lines => lines.filter(line =>
  /room ledger (?:recovery|dispatch)|pending ledger dispatches|cold room turn reconstruction|cold reconstruction of orphaned native turn/.test(line))

// The longest retry after #4791 is five minutes. Advance one full delay per attempt.
const maxLedgerRetryMs = 300_000

async function flushTimersAndMicrotasks(t, count, stepMs = maxLedgerRetryMs) {
  for (let i = 0; i < count; i += 1) {
    t.mock.timers.tick(stepMs)
    await loopTurn(2)
    await loopTurn(2)
  }
}

test('pending room ledger recovery hits a retry cap instead of looping forever when readSessionEvidence keeps aborting, and resets on explicit recovery (#3726)', async (t) => {
  const { rt, ctx, agents, warnings } = await createColdRoomHarness(t)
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

  // Drive well past any finite retry cap (30 × 5 simulated minutes).
  await flushTimersAndMicrotasks(t, 30)
  const readsAfter30 = memberReads
  assert.ok(readsAfter30 >= 2, `expected retries to run before capping, saw ${readsAfter30}`)
  assert.ok(readsAfter30 <= 25, `expected bounded retries before circuit breaker trips, saw ${readsAfter30} reads`)

  const warningsAfter30 = warnings.length
  ctx.logger.warn('ds-bot: plugin slot browser fell back to builtin:readonly: No local Chromium-compatible browser was found')
  // The browser probe can finish at any time. Only ledger retries matter here.
  await flushTimersAndMicrotasks(t, 10)
  assert.equal(
    memberReads,
    readsAfter30,
    `retry loop must converge after hitting its cap instead of firing forever (grew from ${readsAfter30} to ${memberReads})`,
  )
  assert.deepEqual(ledgerRetryWarnings(warnings.slice(warningsAfter30)), [],
    'circuit-broken room must not keep emitting retry warnings on later ticks')
  assert.ok(
    warnings.some(line => line.includes('pausing pending room ledger recovery retries')),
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
  const { rt, ctx, warnings, getRoomSnapshotCalls } = await createColdRoomHarness(t)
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
  ctx.logger.warn('ds-bot: plugin slot browser fell back to builtin:readonly: No local Chromium-compatible browser was found')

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
  assert.deepEqual(ledgerRetryWarnings(warnings.slice(warningsAfterResolve)), [],
    'stale in-flight recovery must not emit scheduled retry warnings after stopRoomWork')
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
  const { rt, ctx, recordDeliveredReceipt } = await createColdRoomHarness(t)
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
    recordDeliveredReceipt(args)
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

  // One initial read, then 14 real retries. The timer for retry 15 is pending.
  await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(memberReads, 1)
  await flushTimersAndMicrotasks(t, 14)
  assert.equal(memberReads, 15)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0)

  // Start an explicit recovery that hangs while the already-armed timer fires repeatedly.
  holdNext = true
  const explicit = rt.recoverPendingRoomLedgerDispatches('r1')
  while (!holdStarted) await loopTurn(2)
  assert.equal(memberReads, 16)

  await flushTimersAndMicrotasks(t, 5)
  assert.equal(memberReads, 16, 'deferred timer must not run overlapping recovery while explicit recovery is in flight')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0, 'in-flight deferral must not burn attempts into exhausted')

  // The collision did not spend retry 15. The explicit read is outside the timer budget.
  holdGate.resolve({ status: 'error', error: new Error('session observation was aborted') })
  await explicit
  await flushTimersAndMicrotasks(t, 1)
  assert.equal(memberReads, 17, 'the deferred retry must run after the explicit recovery')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0)
  await flushTimersAndMicrotasks(t, 2)
  assert.equal(memberReads, 18, 'one initial read, one explicit read and exactly sixteen retries')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1, 'retry cap still converges cleanly after the real 16th retry fails')
})

test('[R2-1] (#3726) Devin P1: cross-stop old recovery must not swallow post-stop retry deferred while it is active', async (t) => {
  const { rt, recordDeliveredReceipt } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'pre-stop A', rpcId: 'rpc-r2-1-a', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  let memberReadable = false
  let holdNext = false
  let holdStarted = false
  const holdGate = Promise.withResolvers()
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    if (holdNext) {
      holdNext = false
      holdStarted = true
      return holdGate.promise
    }
    if (!memberReadable) return { status: 'error', error: new Error('member flush pending') }
    return { status: 'ok', events: [], persisted: true }
  }
  const delivered = []
  rt.deliver = async (args) => {
    // Mirror real deliver() persisting the member receipt so confirmLiveMemberReceiptsPersisted
    // marks the ledger row dispatched instead of re-arming a legitimate retry on later ticks.
    recordDeliveredReceipt(args)
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    holdGate.resolve({ status: 'error', error: new Error('cleanup') })
    t.mock.timers.reset()
  })

  // 1. Recovery A enters at stopGen=0 and blocks inside member readSessionEvidence.
  holdNext = true
  const recA = rt.recoverPendingRoomLedgerDispatches('r1')
  while (!holdStarted) await loopTurn(2)

  // 2. Stop completes fully while A is still in flight, bumping gen to 1.
  await rt.stopRoomWork('r1')
  const postStopGen = rt.roomStopGenOf('r1')
  assert.ok(postStopGen >= 1)

  // 3. Post-stop message C lands with a pending ledger row.
  rt.ledger.append(book, { seq: 2, who: 'User', text: 'post-stop C', rpcId: 'rpc-r2-1-c', messageId: 'msg-r2-1-c', dispatch: 'pending', time: 200 })
  await rt.ledger.written(book)
  room.seq = 2

  // 4. While A is still active, post-stop recovery schedules a retry timer that fires during A.
  await rt.recoverPendingRoomLedgerDispatches('r1', undefined, { stopGen: postStopGen })
  await flushTimersAndMicrotasks(t, 2, 1_000)

  // 5. A finishes with a stale generation: the deferred retry saved for gen=1 must be re-armed.
  memberReadable = true
  holdGate.resolve({ status: 'error', error: new Error('stale read aborted') })
  await recA
  await flushTimersAndMicrotasks(t, 4, 30_000)
  for (let i = 0; i < 300 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()

  assert.equal(delivered.length, 1, 'post-stop C must be recovered after cross-stop recovery A drains its deferred retry')
  assert.ok(delivered[0].includes('post-stop C'))
})

test('[R2-2] (#3726) Margo high: overlapping Stop A + Stop B must still resume Stop A post-stop pending work when both finish', async (t) => {
  const { rt, recordDeliveredReceipt } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'pre-stop A', rpcId: 'rpc-r2-2-a', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  const gates = [Promise.withResolvers(), Promise.withResolvers()]
  const reached = [Promise.withResolvers(), Promise.withResolvers()]
  const origResolveAgent = rt.resolveAgent
  let resolveCalls = 0
  rt.resolveAgent = async (sid, ...args) => {
    if (sid === 'r1' && resolveCalls < 2) {
      const idx = resolveCalls
      resolveCalls += 1
      reached[idx].resolve()
      await gates[idx].promise
    }
    return origResolveAgent.call(rt, sid, ...args)
  }
  t.after(() => {
    gates[0].resolve()
    gates[1].resolve()
    rt.resolveAgent = origResolveAgent
  })

  let readable = false
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    if (!readable) return { status: 'error', error: new Error('member flush pending') }
    return { status: 'ok', events: [], persisted: true }
  }
  const delivered = []
  rt.deliver = async (args) => {
    recordDeliveredReceipt(args)
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  // Stop A suspends after bumping gen; a deferral is recorded under Stop A's gen.
  const stopA = rt.stopRoomWork('r1')
  await reached[0].promise
  const genA = rt.roomStopGenOf('r1')
  await rt.recoverPendingRoomLedgerDispatches('r1', undefined, { stopGen: genA })

  // Overlapping Stop B bumps generation again and suspends after its own pass-1/scope freeze.
  const stopB = rt.stopRoomWork('r1')
  await reached[1].promise
  const genB = rt.roomStopGenOf('r1')
  assert.ok(genB > genA)

  // Post-stop pending C lands while both stops are suspended (outside B's postStopKeys and
  // outside both stops' frozen cancel scopes, so C remains uncancelled through both stops).
  rt.ledger.append(book, { seq: 2, who: 'User', text: 'overlap C', rpcId: 'rpc-r2-2-c', messageId: 'msg-r2-2-c', dispatch: 'pending', time: 200 })
  await rt.ledger.written(book)
  room.seq = 2

  gates[0].resolve()
  await stopA
  gates[1].resolve()
  await stopB

  const cancelled = rt.ledger.records(book).filter(rec => rec?.event === 'dispatched' && rec?.cancelled === true)
  assert.equal(cancelled.some(rec => rec.targetSeq === 2), false, 'overlap C must remain uncancelled after both stops finish')

  readable = true
  await flushTimersAndMicrotasks(t, 4, 30_000)
  for (let i = 0; i < 300 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()
  assert.equal(delivered.length, 1, 'post-stop deferral from overlapping Stop A must still resume uncancelled pending C when both stops finish')
  assert.ok(delivered[0].includes('overlap C'))
})

test('[R2-3] (#3726) Margo 0069897beed0: untagged stopGen retry request during stop is deferred and re-armed at stop exit', async (t) => {
  const { rt, recordDeliveredReceipt } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'

  const gate = Promise.withResolvers()
  const reached = Promise.withResolvers()
  const origResolveAgent = rt.resolveAgent
  let held = false
  rt.resolveAgent = async (sid, ...args) => {
    if (sid === 'r1' && !held) {
      held = true
      reached.resolve()
      await gate.promise
    }
    return origResolveAgent.call(rt, sid, ...args)
  }
  t.after(() => {
    gate.resolve()
    rt.resolveAgent = origResolveAgent
  })

  let readable = false
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [], persisted: true }
    if (!readable) return { status: 'error', error: new Error('member flush pending') }
    return { status: 'ok', events: [], persisted: true }
  }
  const delivered = []
  rt.deliver = async (args) => {
    recordDeliveredReceipt(args)
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())

  const stopPromise = rt.stopRoomWork('r1')
  await reached.promise

  // Post-stop pending row without inbox splice membership in stopGuard.postStopKeys,
  // and an untagged (no stopGen) recovery request — e.g. holdForNextRound / drainRoomInbox style.
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'untagged post-stop C', rpcId: 'rpc-r2-3-c', messageId: 'msg-r2-3-c', dispatch: 'pending', time: 200 })
  await rt.ledger.written(book)
  room.seq = 1
  await rt.recoverPendingRoomLedgerDispatches('r1')

  gate.resolve()
  await stopPromise

  readable = true
  await flushTimersAndMicrotasks(t, 4, 30_000)
  for (let i = 0; i < 300 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()
  assert.equal(delivered.length, 1, 'untagged post-stop retry request during stop must still schedule recovery once stop exits')
  assert.ok(delivered[0].includes('untagged post-stop C'))
})

test('[R2-4] (#3726) Margo 6ce8869d01c5: stale cold reconstruction after stop completes must not write cancelled tombstone for uncancelled identity', async (t) => {
  const nativeEvent = {
    seq: 1,
    type: 'user/message',
    time: 101,
    data: { id: 'msg-r2-4-orphan', content: [{ type: 'text', text: 'orphan native turn' }], source: { kind: 'user', rpcId: 'rpc-r2-4-orphan' } },
  }
  const { rt, ctx, agents } = await createColdRoomHarness(t, { roomSessionEvents: [nativeEvent] })
  const book = 'group-r1'

  const writeGate = Promise.withResolvers()
  const writeStarted = Promise.withResolvers()
  const origWritten = rt.ledger.written.bind(rt.ledger)
  let pausedWrite = false
  rt.ledger.written = (targetBook, ...args) => {
    const base = origWritten(targetBook, ...args)
    if (!pausedWrite && targetBook === book && rt.ledger.records(book).some(r => r.rpcId === 'rpc-r2-4-orphan' && r.dispatch === 'pending')) {
      pausedWrite = true
      writeStarted.resolve()
      return Promise.all([base, writeGate.promise])
    }
    return base
  }
  t.after(() => {
    writeGate.resolve()
    rt.ledger.written = origWritten
  })

  let memberReadable = false
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') return { status: 'ok', events: [nativeEvent], persisted: true }
    if (!memberReadable) return { status: 'error', error: new Error('member flush pending') }
    return { status: 'ok', events: [], persisted: true }
  }

  const recovery = rt.recoverPendingRoomLedgerDispatches('r1')
  await writeStarted.promise

  // Stop runs completely while cold reconstruction is awaiting the pending append's write.
  // Deliver a matching inbox splice as stop scans its guards so stop's own cancel passes exclude
  // this post-stop identity (the tombstone below must therefore come only from stale reconstruction).
  const origRecords = rt.ledger.records.bind(rt.ledger)
  let injected = false
  rt.ledger.records = (targetBook, ...args) => {
    if (!injected && targetBook === book) {
      injected = true
      for (const listener of ctx.listeners.get('session/event') ?? []) {
        listener({ id: 'r1' }, { type: 'agent/inbox/spliced', data: { inserted: [{ id: 'msg-r2-4-orphan', source: { kind: 'user', rpcId: 'rpc-r2-4-orphan' } }] } })
      }
    }
    return origRecords(targetBook, ...args)
  }
  try {
    await rt.stopRoomWork('r1')
  } finally {
    rt.ledger.records = origRecords
  }
  writeGate.resolve()
  await recovery
  rt.ledger.written = origWritten

  const orphanRec = rt.ledger.records(book).find(r => r.rpcId === 'rpc-r2-4-orphan' && r.dispatch === 'pending')
  assert.ok(orphanRec, 'pending orphan reconstruction row exists')
  const cancelledForOrphan = rt.ledger.records(book).filter(r => r.event === 'dispatched' && r.cancelled === true && r.targetSeq === orphanRec.seq)
  assert.equal(cancelledForOrphan.length, 0, 'stale stopSuperseded alone must NOT write cancelled:true tombstone for an identity not cancelled by stop')

  // The identity must remain eligible for current-generation recovery (not skipped as cancelled).
  memberReadable = true
  await rt.recoverPendingRoomLedgerDispatches('r1', undefined, { stopGen: rt.roomStopGenOf('r1') })
  for (let i = 0; i < 200 && (agents.get('gb')?.calls.length ?? 0) === 0; i += 1) await loopTurn(5)
  assert.ok((agents.get('gb')?.calls.length ?? 0) >= 1, 'uncancelled orphan identity remains recoverable after stale write completes')
})

test('[R2-5] (#3726) Margo 7a84fa0d271f: stale recovery exiting after stop completed cleans cold marker and re-arms current-gen retry', async (t) => {
  const { rt, recordDeliveredReceipt } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'

  const evidenceGate = Promise.withResolvers()
  const readStarted = Promise.withResolvers()
  let firstRoomRead = true
  let memberReadable = false
  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') {
      if (firstRoomRead) {
        firstRoomRead = false
        readStarted.resolve()
        return evidenceGate.promise
      }
      return { status: 'ok', events: [], persisted: true }
    }
    if (!memberReadable) return { status: 'error', error: new Error('member flush pending') }
    return { status: 'ok', events: [], persisted: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    evidenceGate.resolve({ status: 'ok', events: [], persisted: true })
    t.mock.timers.reset()
  })

  // Stale recovery blocks in cold room readSessionEvidence before stopRoomWork starts.
  const recovery = rt.recoverPendingRoomLedgerDispatches('r1')
  await readStarted.promise

  // Stop completes fully while recovery is still blocked (clears retry timers, bumps gen).
  await rt.stopRoomWork('r1')

  // Post-stop uncancelled pending C exists after stop; stale recovery then returns through abortStaleRecovery.
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'post-stop stale-exit C', rpcId: 'rpc-r2-5-c', messageId: 'msg-r2-5-c', dispatch: 'pending', time: 200 })
  await rt.ledger.written(book)
  room.seq = 1
  memberReadable = true

  evidenceGate.resolve({ status: 'ok', events: [], persisted: true })
  await recovery

  const delivered = []
  rt.deliver = async (args) => {
    recordDeliveredReceipt(args)
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }
  await flushTimersAndMicrotasks(t, 4, 30_000)
  for (let i = 0; i < 300 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()
  assert.equal(delivered.length, 1, 'stale recovery abort after stop completion must re-arm current-gen recovery for uncancelled pending work')
  assert.ok(delivered[0].includes('post-stop stale-exit C'))
})

test('[R2b-1] (#3726) stale G0 abortStaleRecovery must not delete cold-reconstruction marker written by newer gen G1', async (t) => {
  const { rt, ctx, agents } = await createColdRoomHarness(t)
  const g0Gate = Promise.withResolvers()
  const g0Started = Promise.withResolvers()
  let roomReads = 0
  let mode = 'initial'

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1') {
      roomReads += 1
      if (mode === 'initial') {
        mode = 'g0-held'
        g0Started.resolve()
        return g0Gate.promise
      }
      if (mode === 'g1-cold-error') {
        return { status: 'error', error: new Error('G1 cold evidence unreadable') }
      }
      if (mode === 'verify-cold-error') {
        return { status: 'error', error: new Error('G1 cold evidence unreadable (verify stop)') }
      }
      return { status: 'ok', events: [], persisted: true }
    }
    return { status: 'ok', events: [], persisted: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    g0Gate.resolve({ status: 'ok', events: [], persisted: true })
    t.mock.timers.reset()
  })

  // 1. G0 recovery enters cold readSessionEvidence('r1') and blocks (gen = 0).
  const g0Recovery = rt.recoverPendingRoomLedgerDispatches('r1')
  await g0Started.promise

  // 2. stopRoomWork runs to completion while G0 is still in flight, bumping roomStopGen to 1.
  await rt.stopRoomWork('r1')
  const gen1 = rt.roomStopGenOf('r1')
  assert.ok(gen1 >= 1)

  // 3. Give the room an idle agent WITHOUT snapshotEvents so G1 takes the cold read path,
  //    whose error branch writes the room's cold-reconstruction marker under gen 1.
  const { agent: idleAgent } = await ctx.sessionController.resolveAgent('r1')
  assert.equal(idleAgent.status, 'idle')
  idleAgent.session.snapshotEvents = undefined
  agents.set('r1', idleAgent)
  mode = 'g1-cold-error'
  const readsBeforeG1 = roomReads
  await rt.recoverPendingRoomLedgerDispatches('r1', undefined, { stopGen: gen1 })
  assert.ok(roomReads > readsBeforeG1, 'G1 must have executed the cold evidence read and recorded its cold marker')

  // 4. Release stale G0: it exits via recoveryStale() -> abortStaleRecovery().
  mode = 'ok'
  g0Gate.resolve({ status: 'ok', events: [], persisted: true })
  await g0Recovery
  await loopTurn(5)

  // 5. External oracle: stopRoomWork's hadPendingColdReconstruction flag turns an unreadable
  //    cold evidence read into a reported failure. If G0 wrongly deleted G1's cold marker,
  //    this stop will NOT see the marker and will NOT throw the cold-evidence failure.
  // Remove the temporary idle agent so the verification stop re-enters the cold boundary path.
  agents.delete('r1')
  mode = 'verify-cold-error'
  await assert.rejects(
    rt.stopRoomWork('r1'),
    /G1 cold evidence unreadable/,
    'newer gen G1 cold marker must survive stale G0 abortStaleRecovery so stopRoomWork still observes pending cold reconstruction',
  )
})

test('[R3-1] (#3726) klarkxy L7477: member turn with pre-stop round.stopGen must not re-arm ledger retry timer after stopOtherRoomWork bumps gen', async (t) => {
  const { rt } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  room.sessions.a = 'ga'
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: '@Chief @Writer pre-stop member check', rpcId: 'rpc-r3-1', messageId: 'msg-r3-1', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  const chiefDeliverGate = Promise.withResolvers()
  const chiefDeliverStarted = Promise.withResolvers()
  const memberGate = Promise.withResolvers()
  const memberGateStarted = Promise.withResolvers()
  let gbReads = 0
  let heldOnce = false
  let postBumpReads = 0
  let bumped = false

  rt.deliver = async (args) => {
    if (args.toId === 'a') {
      chiefDeliverStarted.resolve()
      await chiefDeliverGate.promise
    }
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  rt.readSessionEvidence = async (sid) => {
    if (bumped) {
      postBumpReads += 1
      return { status: 'error', error: new Error('should not retry via stale round') }
    }
    if (sid === 'gb') {
      gbReads += 1
      // Hold inside Writer's roomTurn receipt check (after initial recovery pre-check).
      if (!heldOnce && gbReads >= 2) {
        heldOnce = true
        memberGateStarted.resolve()
        return memberGate.promise
      }
    }
    return { status: 'ok', events: [], persisted: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    memberGate.resolve({ status: 'ok', events: [], persisted: true })
    chiefDeliverGate.resolve()
    t.mock.timers.reset()
  })

  await rt.recoverPendingRoomLedgerDispatches('r1')
  await Promise.all([chiefDeliverStarted.promise, memberGateStarted.promise])

  // Cancel Writer's waiting slot and bump roomStopGen (0 -> 1) while Chief keeps the round open
  // so runRoundFrom's finally (L10137) has not executed yet when L7477 runs.
  await rt.stopOtherRoomWork('r1', 'a')
  assert.ok(rt.roomStopGenOf('r1') >= 1)
  // Keep an uncancelled pending row #2 so any bogus timer armed by L7477 actually reads evidence.
  rt.ledger.append(book, { seq: 2, who: 'User', text: 'later uncancelled row', rpcId: 'rpc-r3-1b', messageId: 'msg-r3-1b', dispatch: 'pending', time: 200 })
  await rt.ledger.written(book)
  room.seq = 2
  bumped = true

  // Release Writer's suspended member evidence check with a read error (sets hadUnknown = true -> L7477).
  memberGate.resolve({ status: 'error', error: new Error('session observation was aborted') })
  await loopTurn(20)

  // Advance well beyond the initial 200ms retry delay while the round is still open:
  // L7477 must NOT have armed a retry timer under the bumped generation.
  await flushTimersAndMicrotasks(t, 4, 30_000)
  assert.equal(postBumpReads, 0, 'member turn with pre-stop round.stopGen must not arm a ledger retry timer after roomStopGen bumped')

  chiefDeliverGate.resolve()
  await Promise.allSettled([...rt.roomProgress.values()].map(entry => entry.ready).filter(Boolean))
  await loopTurn(20)
})

test('[R3-2] (#3726) klarkxy L1253: non-stopRoomWork roomStopGen bump during in-flight retry timer must still retry pending work', async (t) => {
  const { rt, recordDeliveredReceipt } = await createColdRoomHarness(t)
  const room = rt.roomOf('r1')
  const book = 'group-r1'
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'non-stop-bump pending', rpcId: 'rpc-r3-2', messageId: 'msg-r3-2', dispatch: 'pending', time: 100 })
  await rt.ledger.written(book)
  room.seq = 1

  const timerReadGate = Promise.withResolvers()
  const timerReadStarted = Promise.withResolvers()
  let memberReadable = false
  let holdNextRoomRead = false
  let timerReadHeld = false

  rt.readSessionEvidence = async (sid) => {
    if (sid === 'r1' && holdNextRoomRead && !timerReadHeld) {
      timerReadHeld = true
      timerReadStarted.resolve()
      return timerReadGate.promise
    }
    if (sid === 'gb' && !memberReadable) {
      return { status: 'error', error: new Error('member receipt unreadable') }
    }
    return { status: 'ok', events: [], persisted: true }
  }

  const delivered = []
  rt.deliver = async (args) => {
    recordDeliveredReceipt(args)
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }

  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => {
    timerReadGate.resolve({ status: 'ok', events: [], persisted: true })
    t.mock.timers.reset()
  })

  // 1. Initial recovery fails member read and arms the 200ms retry timer at gen 0.
  await rt.recoverPendingRoomLedgerDispatches('r1')
  const genBefore = rt.roomStopGenOf('r1')

  // 2. Fire the 200ms retry timer so it sets inFlight=true and blocks inside cold room read.
  holdNextRoomRead = true
  t.mock.timers.tick(200)
  await timerReadStarted.promise

  // 3. Non-stopRoomWork path (stopOtherRoomWork -> cancelRoomQueues) bumps roomStopGen without stopping the room.
  await rt.stopOtherRoomWork('r1', 'a')
  assert.ok(rt.roomStopGenOf('r1') > genBefore)

  // 4. Member evidence becomes readable; release the in-flight retry timer recovery.
  memberReadable = true
  timerReadGate.resolve({ status: 'ok', events: [], persisted: true })
  await loopTurn(20)

  // 5. Advance timers: pendingReschedule must NOT have been dropped by timer .finally.
  await flushTimersAndMicrotasks(t, 4, 30_000)
  for (let i = 0; i < 300 && (delivered.length === 0 || rt.roomProgress.size > 0); i += 1) await loopTurn()
  assert.equal(delivered.length, 1, 'pending room ledger work must still retry after non-stopRoomWork generation bump during in-flight timer')
  assert.ok(delivered[0].includes('non-stop-bump pending'))
})

test('[R4] (#3726) stopping during a cold reconstruction write retires the previous failed scan', async (t) => {
  const { rt, getRoomSnapshotCalls } = await createColdRoomHarness(t)
  const book = 'group-r1'
  const event = {
    seq: 1, type: 'user/message', time: 101,
    data: { id: 'm-cold', content: [{ type: 'text', text: 'old turn' }], source: { kind: 'user', rpcId: 'rpc-cold' } },
  }
  let reads = 0
  rt.readSessionEvidence = async () => {
    if (++reads === 1) return { status: 'error', error: new Error('cold read failed') }
    return { status: 'ok', events: [event], persisted: true }
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  await rt.recoverPendingRoomLedgerDispatches('r1')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const written = rt.ledger.written.bind(rt.ledger)
  rt.ledger.written = async (key, ...args) => {
    await written(key, ...args)
    if (key !== book) return
    rt.ledger.written = written
    entered.resolve()
    await release.promise
  }
  t.after(() => release.resolve())
  const recovery = rt.recoverPendingRoomLedgerDispatches('r1')
  await entered.promise
  await rt.stopRoomWork('r1')
  release.resolve()
  await recovery
  const after = [reads, getRoomSnapshotCalls()]
  await flushTimersAndMicrotasks(t, 3)
  assert.deepEqual([reads, getRoomSnapshotCalls()], after, 'the old cold marker must not restart recovery')
})

test('[R4] (#3726) a completed cold stop retires old evidence before deferred recovery resumes', async (t) => {
  const { rt, getRoomSnapshotCalls } = await createColdRoomHarness(t)
  let reads = 0
  const boundary = Promise.withResolvers()
  const entered = Promise.withResolvers()
  rt.readSessionEvidence = async () => {
    if (++reads === 1) return { status: 'error', error: new Error('cold read failed') }
    entered.resolve()
    return boundary.promise
  }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  await rt.recoverPendingRoomLedgerDispatches('r1')
  const stopping = rt.stopRoomWork('r1')
  await entered.promise
  await rt.recoverPendingRoomLedgerDispatches('r1')
  boundary.resolve({ status: 'ok', events: [], persisted: true })
  await stopping
  const after = [reads, getRoomSnapshotCalls()]
  await flushTimersAndMicrotasks(t, 3)
  assert.deepEqual([reads, getRoomSnapshotCalls()], after, 'no work remains after a successful empty scan')
})

for (const method of ['hasBookAsync', 'openAsync']) {
  test(`[R4] (#3726) stopping during post-prune ${method} prevents stale notices on new lines`, async (t) => {
    const { rt } = await createColdRoomHarness(t)
    const book = 'group-r1'
    const append = async (seq) => {
      rt.ledger.append(book, {
        seq, who: 'User', text: 'reference', rpcId: 'ref-' + seq, messageId: 'msg-' + seq,
        dispatch: 'pending', time: 100 * seq, eventSession: 'previous', hasReferences: true,
      })
      await rt.ledger.written(book)
      rt.roomOf('r1').seq = seq
    }
    await append(1)
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    let checkedSource = false
    rt.readSessionEvidence = async (sid) => {
      if (sid === 'previous') checkedSource = true
      return { status: 'ok', events: [], persisted: true }
    }
    const original = rt.ledger[method].bind(rt.ledger)
    rt.ledger[method] = async (key, ...args) => {
      const result = await original(key, ...args)
      if (key === book && checkedSource) {
        rt.ledger[method] = original
        entered.resolve()
        await release.promise
      }
      return result
    }
    t.after(() => release.resolve())
    const recovery = rt.recoverPendingRoomLedgerDispatches('r1')
    await entered.promise
    await rt.stopRoomWork('r1')
    // The stale reference scan predates this post. It cannot decide its references are lost.
    await append(2)
    const opens = t.mock.method(rt.ledger, 'openAsync')
    release.resolve()
    await recovery
    assert.equal(rt.ledger.records(book).some(r => r.reason === 'unverifiable' && r.targetSeq === 2), false,
      'the old scan must not mark the new line unverifiable')
    assert.equal(opens.mock.callCount(), 0, 'stale recovery must not open the ledger again')
  })
}

// Timer callbacks start asynchronous ledger I/O. Advance virtual time separately
// from waiting for the observable write or delivery on the real event loop.
async function waitForLedgerEffect(ready) {
  for (let turn = 0; turn < 200 && !ready(); turn++) await loopTurn()
}

const readableRoom = { status: 'ok', events: [], persisted: true }
const unreadableRoom = { status: 'error', error: new Error('receipt unavailable') }

async function retryRoom(t, options) {
  const harness = await createColdRoomHarness(t, options)
  const { rt, ctx, recordDeliveredReceipt } = harness
  const room = rt.roomOf('r1')
  const delivered = []
  rt.deliver = async args => {
    recordDeliveredReceipt(args)
    delivered.push(args.text)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }
  const append = async seq => {
    rt.ledger.append('group-r1', {
      seq, who: 'User', text: 'pending ' + seq, messageId: 'm' + seq, rpcId: 'rpc' + seq,
      dispatch: 'pending', time: 100 * seq,
    })
    await rt.ledger.written('group-r1')
    room.seq = seq
  }
  const emit = async (name, ...args) => {
    for (const fn of ctx.listeners.get(name) ?? []) await fn(...args)
  }
  const recover = () => rt.recoverPendingRoomLedgerDispatches('r1')
  const tick = async (count = 1) => {
    for (let i = 0; i < count; i++) {
      t.mock.timers.tick(maxLedgerRetryMs)
      await loopTurn(20)
      await Promise.all(rt.roomRounds('r1'))
      await loopTurn(4)
    }
  }
  rt.readSessionEvidence = async () => readableRoom
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.after(() => t.mock.timers.reset())
  return { ...harness, room, append, emit, recover, tick, delivered }
}

function suspendOnce(t, obj, key, matches = () => true) {
  const started = Promise.withResolvers()
  const release = Promise.withResolvers()
  const original = obj[key]
  obj[key] = async function (...args) {
    if (matches(...args)) {
      obj[key] = original
      started.resolve()
      await release.promise
    }
    return original?.apply(this, args)
  }
  t.after(() => release.resolve())
  return { started: started.promise, resume: release.resolve, fail: release.reject }
}

for (const phase of ['opening', 'finalizing', 'queued']) {
  test('R5: stopped ' + phase + ' round preserves later recovery', async t => {
    const { rt, ctx, append, recover, tick, delivered } = await retryRoom(t)
    const { agent } = await ctx.sessionController.resolveAgent('r1')
    const hold = suspendOnce(t, rt, phase === 'opening' ? 'imagesForGroup' : 'goalDrive')
    rt.roomInbox.set('r1', [{ text: 'previous', rpcId: 'old', messageId: 'old', images: [] }])
    await rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent, callId: 'previous', concludeTurn() {} })
    await hold.started
    await rt.stopRoomWork('r1')
    delivered.length = 0
    await append(20)
    if (phase !== 'queued') rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
    assert.equal(await recover(), phase === 'queued' ? 1 : 0)
    hold.resume()
    await Promise.all(rt.roomRounds('r1'))
    rt.readSessionEvidence = async () => readableRoom
    await tick(3)
    await waitForLedgerEffect(() => delivered.length > 0)
    await Promise.all(rt.roomRounds('r1'))
    assert.equal(delivered.length, 1, 'retiring old work must leave the new dispatch runnable')
    assert.match(delivered[0], /pending 20/)
  })
}

test('R5: stop pass two preserves a failed post-stop opening with no ledger row', async t => {
  const { rt, ctx, agents, tick, warnings } = await retryRoom(t)
  const hold = suspendOnce(t, rt, 'resolveAgent', sid => sid === 'r1')
  const stopping = rt.stopRoomWork('r1')
  await hold.started
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  rt.imagesForGroup = async () => { throw new Error('opening failed') }
  rt.roomInbox.set('r1', [{ text: 'fresh', rpcId: 'fresh', messageId: 'fresh', images: [] }])
  await rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent, callId: 'fresh', concludeTurn() {} })
  await Promise.all(rt.roomRounds('r1'))
  assert.ok(warnings.some(line => line.includes('opening failed')))
  hold.resume()
  await stopping
  agents.delete('r1')
  const read = t.mock.method(rt, 'readSessionEvidence')
  await tick()
  assert.ok(read.mock.callCount() > 0, 'retry must scan the session for the unlogged message')
})

test('R5: status from stopping a room cannot replay a failed cancellation', async t => {
  const { installLedgerAppendHook } = await import('./web-dm-send-durability-helpers.js')
  const { rt, ctx, append, tick, emit, delivered } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await append(1)
  const hook = installLedgerAppendHook(async (path, data, proceed) => {
    if (data.includes('"cancelled":true')) throw new Error('cancel write failed')
    return proceed()
  })
  t.after(() => hook.restore())
  // Stop awaits this save after both failed cancel writes, before leaving the stop.
  rt.goalUserStopped = () => ({ then: resolve => resolve(emit('agent/status', { agent, status: 'idle' })) })
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  await tick(3)
  assert.deepEqual(delivered, [], 'a failed stop must not silently resume the old turn')
})

test('R5: agent created during stop schedules uncancelled work after the stop', async t => {
  const { rt, ctx, emit, append, tick, delivered } = await retryRoom(t)
  const hold = suspendOnce(t, rt, 'resolveAgent', sid => sid === 'r1')
  const stopping = rt.stopRoomWork('r1')
  await hold.started
  await append(1)
  await emit('agent/created', await ctx.sessionController.resolveAgent('r1'))
  hold.resume()
  await stopping
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1, 'new agent must resume the post-stop row')
})

test('R5: stale scan cannot retire unverified evidence after a failed cold stop', async t => {
  const { rt, recover, agents, tick } = await retryRoom(t)
  rt.readSessionEvidence = async () => unreadableRoom
  await recover()
  const hold = suspendOnce(t, rt, 'readSessionEvidence')
  const stale = recover()
  await hold.started
  await assert.rejects(rt.stopRoomWork('r1'), /receipt unavailable/)
  hold.resume()
  await stale
  agents.delete('r1')
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick(2)
  assert.equal(reads.mock.callCount(), 0, 'a failed stop must not restart an unverified scan')
  await assert.rejects(rt.stopRoomWork('r1'), /receipt unavailable/, 'the unverified scan must remain pending')
})

test('R5: rejected retry spanning stopOtherRoomWork still runs under the new generation', async t => {
  const { rt, append, recover, tick, delivered, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  const hold = suspendOnce(t, rt.ledger, 'hasBookAsync', book => book === 'group-r1')
  t.mock.timers.tick(200)
  await hold.started
  await rt.stopOtherRoomWork('r1', 'a')
  rt.readSessionEvidence = async () => readableRoom
  hold.fail(new Error('book unavailable'))
  await loopTurn(20)
  assert.ok(warnings.some(line => line.includes('scheduled room ledger recovery retry')))
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1, 'a rejected timer must re-arm after a partial stop')
})

test('R5: a collision with an explicit recovery leaves the sixteenth retry available', async t => {
  const { rt, append, recover, tick, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  await tick(15)
  const hold = suspendOnce(t, rt, 'readSessionEvidence', sid => sid === 'gb')
  const explicit = recover()
  await hold.started
  await tick()
  hold.resume()
  await explicit
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick(2)
  assert.equal(reads.mock.calls.filter(c => c.arguments[0] === 'gb').length, 1, 'only actual retries consume the budget')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
})

test('R5: failed automatic rounds do not restart the budget for the same pending row', async t => {
  const { rt, append, recover, tick, warnings } = await retryRoom(t)
  await append(1)
  let attempts = 0
  rt.ensureCapabilities = async () => { attempts++; throw new Error('member unavailable') }
  await recover()
  await Promise.all(rt.roomRounds('r1'))
  await tick(21)
  assert.equal(attempts, 17, 'one initial round and sixteen retries')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
})

test('R5: a newly persisted member receipt wakes the next row after exhaustion', async t => {
  const { rt, append, recover, emit, tick, delivered, recordDeliveredReceipt, warnings } = await retryRoom(t)
  await append(1)
  await append(2)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  await tick(17)
  assert.ok(warnings.some(line => line.includes('pausing pending room ledger')))
  rt.readSessionEvidence = async () => readableRoom
  const source = { kind: 'bot', role: 'room', roomId: 'r1', ledgerDispatchSeqs: [1] }
  recordDeliveredReceipt({ ...source, sessionId: 'gb' })
  await emit('session/event', { id: 'gb' }, { type: 'user/message', data: { source } })
  await waitForLedgerEffect(() => rt.ledger.records('group-r1').some(r => r.event === 'dispatched' && r.targetSeq === 1))
  await rt.ledger.written('group-r1')
  assert.ok(rt.ledger.records('group-r1').some(r => r.event === 'dispatched' && r.targetSeq === 1))
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /pending 2/)
})

const freshTurn = [{
  type: 'user/message', seq: 1, time: 101,
  data: { id: 'm-late', content: [{ type: 'text', text: 'native input' }], source: { kind: 'user', rpcId: 'late' } },
}]

for (const entry of ['created', 'explicit']) {
  test('R5: partial stop during ' + entry + ' scan retries an unlogged native turn', async t => {
    const { rt, ctx, recover, emit, tick, delivered } = await retryRoom(t, { roomSessionEvents: freshTurn })
    const { agent } = await ctx.sessionController.resolveAgent('r1')
    const hold = suspendOnce(t, ctx.get('sessionPersistence'), 'open', sid => sid === 'r1')
    const scan = entry === 'created' ? emit('agent/created', { agent }) : recover()
    await hold.started
    await rt.stopOtherRoomWork('r1', 'a')
    hold.resume()
    await scan
    await tick(3)
    await waitForLedgerEffect(() => delivered.length > 0)
    await Promise.all(rt.roomRounds('r1'))
    assert.equal(delivered.length, 1)
    assert.match(delivered[0], /native input/)
  })
}

test('R5: explicit recovery during stop still scans a new turn without a ledger row', async t => {
  const { rt, ctx, recover, tick, delivered } = await retryRoom(t, { roomSessionEvents: freshTurn })
  const hold = suspendOnce(t, rt, 'resolveAgent', sid => sid === 'r1')
  const stopping = rt.stopRoomWork('r1')
  await hold.started
  await ctx.sessionController.resolveAgent('r1')
  await recover()
  hold.resume()
  await stopping
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /native input/)
})

for (const progress of ['handoff', 'supersede']) {
  test('R5: a durable ' + progress + ' resumes an exhausted room', async t => {
    const { rt, ctx, append, recover, tick, warnings, emit, delivered } = await retryRoom(t)
    const { agent } = await ctx.sessionController.resolveAgent('r1')
    await append(1)
    rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
    await recover()
    await tick(17)
    assert.ok(warnings.some(line => line.includes('pausing pending room ledger')))
    rt.readSessionEvidence = async () => readableRoom
    await append(2)
    if (progress === 'handoff') {
      rt.roomInbox.set('r1', [{ messageId: 'm2', rpcId: 'rpc2', text: 'pending 2' }])
      await emit('agent/status', { agent, status: 'idle' })
      assert.equal(rt.roomInbox.has('r1'), false)
    } else {
      const event = { type: 'user/message', data: { id: 'm1', source: { kind: 'user', rpcId: 'rpc1' } } }
      const persistence = ctx.get('sessionPersistence')
      const open = persistence.open
      persistence.open = async sid => sid !== 'r1' ? open(sid) : {
        read: async () => {
          // The native consumer drains the inbox while its persisted event is being read.
          rt.roomInbox.delete('r1')
          return { events: [event] }
        },
      }
      await emit('session/event', agent.session, event)
      await waitForLedgerEffect(() => rt.ledger.records('group-r1').some(r => r.event === 'supersede' && r.targetSeq === 1))
      await rt.ledger.written('group-r1')
      assert.ok(rt.ledger.records('group-r1').some(r => r.event === 'supersede' && r.targetSeq === 1))
    }
    await tick(3)
    await waitForLedgerEffect(() => delivered.some(text => text.includes('pending 2')))
    await Promise.all(rt.roomRounds('r1'))
    assert.ok(delivered.some(text => text.includes('pending 2')), 'new durable progress must wake remaining work')
  })
}

for (const source of ['first read', 'scheduled read']) {
  test('R6: partial stop preserves unlogged work during the ' + source, async t => {
    const { rt, recover, delivered, tick } = await retryRoom(t, { roomSessionEvents: freshTurn })
    if (source === 'scheduled read') {
      rt.readSessionEvidence = async () => unreadableRoom
      await recover()
    }
    rt.readSessionEvidence = async sid => sid === 'r1' ? { ...readableRoom, events: freshTurn } : readableRoom
    const hold = suspendOnce(t, rt, 'readSessionEvidence', sid => sid === 'r1')
    const scan = source === 'first read' ? recover() : t.mock.timers.tick(200)
    await hold.started
    await rt.stopOtherRoomWork('r1', 'a')
    hold.resume()
    await scan
    await loopTurn(10)
    await tick(3)
    await waitForLedgerEffect(() => delivered.length > 0)
    await Promise.all(rt.roomRounds('r1'))
    assert.equal(delivered.length, 1, 'a partial stop must resume the interrupted cold read')
    assert.match(delivered[0], /native input/)
  })
}

async function rejectRoomCancellation(t) {
  const { installLedgerAppendHook } = await import('./web-dm-send-durability-helpers.js')
  const hook = installLedgerAppendHook(async (path, data, proceed) => {
    if (data.includes('"cancelled":true')) throw new Error('cancel write failed')
    return proceed()
  })
  t.after(() => hook.restore())
}

for (const overlap of [false, true]) {
  test('R6: failed stop parks work after ' + (overlap ? 'an earlier stop deferred it' : 'an untagged recovery'), async t => {
    const { rt, ctx, append, recover, tick, delivered, emit } = await retryRoom(t)
    const { agent } = await ctx.sessionController.resolveAgent('r1')
    const hold = suspendOnce(t, rt, 'resolveAgent', sid => sid === 'r1')
    if (!overlap) await append(1)
    await rejectRoomCancellation(t)
    const first = rt.stopRoomWork('r1')
    await hold.started
    if (overlap) {
      await emit('session/event', agent.session, { type: 'agent/inbox/spliced', data: {
        inserted: [{ id: 'm1', source: { kind: 'user', rpcId: 'rpc1' } }],
      } })
      await append(1)
    }
    await recover()
    if (overlap) await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
    hold.resume()
    if (overlap) await first
    else await assert.rejects(first, /cancel write failed/)
    const reads = t.mock.method(rt, 'readSessionEvidence')
    await tick(3)
    assert.equal(reads.mock.callCount(), 0, 'the failed cancellation must not restart automatic recovery')
    assert.deepEqual(delivered, [])
  })
}

test('R6: a failed cold stop cannot inherit an earlier deferred scan across a partial stop', async t => {
  const { rt, agents, recover, tick } = await retryRoom(t)
  rt.readSessionEvidence = async () => unreadableRoom
  await recover()
  const hold = suspendOnce(t, rt, 'readSessionEvidence')
  const stopping = rt.stopRoomWork('r1')
  await hold.started
  await recover()
  await rt.stopOtherRoomWork('r1', 'a')
  hold.resume()
  await assert.rejects(stopping, /receipt unavailable/)
  agents.delete('r1')
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick(2)
  assert.equal(reads.mock.callCount(), 0, 'the old cold marker must stay parked')
})

test('R6: a late native confirmation cannot revive a turn after failed cancellation', async t => {
  const { rt, ctx, recover, tick, delivered, getRoomSnapshotCalls } = await retryRoom(t, { roomSessionEvents: freshTurn })
  await ctx.sessionController.resolveAgent('r1')
  const hold = suspendOnce(t, ctx.get('sessionPersistence'), 'open', sid => sid === 'r1')
  const scan = recover()
  await hold.started
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  hold.resume()
  await scan
  const snapshots = getRoomSnapshotCalls()
  await tick(3)
  assert.equal(getRoomSnapshotCalls(), snapshots, 'pre-stop confirmation cannot schedule a new scan')
  assert.deepEqual(delivered, [])
})

test('R6: opening failure on fresh user input wakes an exhausted room', async t => {
  const { rt, ctx, agents, recover, tick, warnings } = await retryRoom(t)
  rt.readSessionEvidence = async () => unreadableRoom
  await recover()
  await tick(17)
  assert.ok(warnings.some(line => line.includes('pausing pending room ledger')))
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  rt.imagesForGroup = async () => { throw new Error('fresh opening failed') }
  rt.roomInbox.set('r1', [{ text: 'fresh', rpcId: 'fresh', messageId: 'fresh', images: [] }])
  await rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent, callId: 'fresh', concludeTurn() {} })
  await Promise.all(rt.roomRounds('r1'))
  assert.ok(warnings.some(line => line.includes('fresh opening failed')))
  agents.delete('r1')
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick()
  assert.ok(reads.mock.callCount() > 0, 'new user input must grant a new retry budget')
})

test('R6: explicit recovery while retry sixteen is reading renews its budget', async t => {
  const { rt, append, recover, tick, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  await tick(15)
  const hold = suspendOnce(t, rt, 'readSessionEvidence', sid => sid === 'gb')
  t.mock.timers.tick(maxLedgerRetryMs)
  await hold.started
  await recover()
  hold.resume()
  await loopTurn(20)
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick(17)
  assert.equal(reads.mock.calls.filter(c => c.arguments[0] === 'gb').length, 16, 'exactly one fresh budget')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
})

test('R6: rejected explicit recovery after exhaustion leaves a bounded retry armed', async t => {
  const { rt, append, recover, tick, warnings, delivered } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  await tick(17)
  assert.ok(warnings.some(line => line.includes('pausing pending room ledger')))
  rt.readSessionEvidence = async () => readableRoom
  const hold = suspendOnce(t, rt.ledger, 'hasBookAsync', book => book === 'group-r1')
  const recovery = recover()
  await hold.started
  hold.fail(new Error('book unavailable'))
  await assert.rejects(recovery, /book unavailable/)
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  assert.equal(delivered.length, 1, 'a transient book failure cannot strand the row')
})

test('R6: retry after the cold stop boundary sees a new native turn without a live snapshot', async t => {
  const { rt, agents, recover, tick, delivered } = await retryRoom(t, { roomSessionEvents: freshTurn })
  const hold = suspendOnce(t, rt, 'resolveAgent', sid => sid === 'r1')
  const stopping = rt.stopRoomWork('r1')
  await hold.started
  assert.equal(agents.has('r1'), false)
  rt.readSessionEvidence = async sid => sid === 'r1' ? { ...readableRoom, events: freshTurn } : readableRoom
  await recover()
  hold.resume()
  await stopping
  agents.delete('r1')
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1, 're-read a cold session after the stop has frozen its cancellation scope')
  assert.match(delivered[0], /native input/)
})

test('R6: late idle notification cannot unpark a failed cancellation', async t => {
  const { rt, ctx, append, emit, tick, delivered } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await append(1)
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  await emit('agent/status', { agent, status: 'idle' })
  await tick(3)
  assert.deepEqual(delivered, [], 'an idle notification alone is not fresh work')
})

test('R6: an interrupted ledger read cannot replay an uncancelled row after a failed stop', async t => {
  const { rt, append, recover, tick, delivered } = await retryRoom(t)
  await append(1)
  const hold = suspendOnce(t, rt, 'readSessionEvidence', sid => sid === 'gb')
  const scan = recover()
  await hold.started
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  hold.resume()
  await scan
  await tick(3)
  assert.deepEqual(delivered, [], 'the interrupted scan must respect a failed stop')
})

test('R6: a partial stop during agent reconciliation preserves a second unlogged native turn', async t => {
  const old = {
    ...freshTurn[0],
    data: { id: 'm1', content: [{ type: 'text', text: 'old' }], source: { kind: 'user', rpcId: 'rpc1' } },
  }
  const { rt, ctx, emit, tick, delivered } = await retryRoom(t, { roomSessionEvents: [old, { ...freshTurn[0], seq: 2 }] })
  // Reconcile an already delivered line. No pending row can wake the second turn.
  rt.ledger.append('group-r1', { seq: 1, who: 'User', text: 'old', messageId: 'm1', rpcId: 'rpc1', time: 100 })
  await rt.ledger.written('group-r1')
  rt.roomOf('r1').seq = 1
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  const hold = suspendOnce(t, ctx.get('sessionPersistence'), 'open', sid => sid === 'r1')
  const scan = emit('agent/created', { agent })
  await hold.started
  await rt.stopOtherRoomWork('r1', 'a')
  hold.resume()
  await scan
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.ok(delivered.some(text => text.includes('native input')), 'the second turn must survive reconciliation')
})

test('R6: an inbox drain write that fails after stop cannot restart recovery', async t => {
  const { rt, ctx, tick, getRoomSnapshotCalls, warnings } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  const { installLedgerAppendHook } = await import('./web-dm-send-durability-helpers.js')
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const hook = installLedgerAppendHook(async (path, data, proceed) => {
    if (data.includes('"rpcId":"drain"') && data.includes('"dispatch":"pending"')) {
      entered.resolve()
      await release.promise
      throw new Error('late drain failure')
    }
    return proceed()
  })
  t.after(() => { release.resolve(); hook.restore() })
  rt.roomInbox.set('r1', [{ text: 'opener', messageId: 'open', rpcId: 'open' }])
  agent.inbox.nextTurn.push({ id: 'later', content: [{ type: 'text', text: 'follow up' }], source: { kind: 'user', rpcId: 'drain' } })
  await rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent, callId: 'open', concludeTurn() {} })
  await entered.promise
  const stopping = rt.stopRoomWork('r1')
  await waitForLedgerEffect(() => rt.roomStopGenOf('r1') > 0)
  assert.ok(rt.roomStopGenOf('r1') > 0)
  release.resolve()
  await stopping
  await Promise.all(rt.roomRounds('r1'))
  assert.ok(warnings.some(line => line.includes('late drain failure')))
  const before = getRoomSnapshotCalls()
  await tick(2)
  assert.equal(getRoomSnapshotCalls(), before, 'a stopped drain must not revive its old recovery')
})

test('R7: a recovered post joining a live round cannot restart a failed Stop', async t => {
  const { rt, append, recover, tick, delivered } = await retryRoom(t)
  const hold = suspendOnce(t, rt, 'deliver')
  await append(1)
  await recover()
  await hold.started
  await append(2)
  assert.equal(await recover(), 1, 'the second pending post joins the live round')
  await append(3)
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  hold.resume()
  await Promise.allSettled(rt.roomRounds('r1'))
  await loopTurn(5)
  const before = delivered.length
  await tick(2)
  assert.equal(delivered.length, before, 'retiring the joined round must leave failed cancellations parked')
})

for (const failed of [false, true]) {
  test('R7: a restored claim cannot leave a new cold scan after ' + (failed ? 'failed Stop' : 'successful Stop'), async t => {
    const message = { id: 'owed', source: { kind: 'user', rpcId: 'owed' }, content: [{ type: 'text', text: 'owed' }] }
    const roomSessionEvents = [
      { seq: 1, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, inserted: [message] } },
      { seq: 2, type: 'agent/inbox/spliced', data: { target: 'next-turn', start: 0, removedCount: 1, inserted: [] } },
      { seq: 3, type: 'turn/end', data: { reason: { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } } } },
    ]
    const { rt, ctx, agents, emit, tick } = await retryRoom(t, { roomSessionEvents })
    const { agent } = await ctx.sessionController.resolveAgent('r1')
    agent.inbox.prepend = (_, item) => agent.inbox.nextTurn.unshift(item)
    const hold = suspendOnce(t, ctx.sessions, 'flush')
    const creation = emit('agent/created', { agent })
    await hold.started
    if (failed) {
      const stop = t.mock.method(rt, 'stopRoomWorkers', () => { throw new Error('worker stop failed') })
      await assert.rejects(rt.stopRoomWork('r1'), /worker stop failed/)
      stop.mock.restore()
    } else {
      await rt.stopRoomWork('r1')
    }
    hold.resume()
    await creation
    agents.delete('r1')
    const reads = t.mock.method(rt, 'readSessionEvidence', async () => unreadableRoom)
    await tick(2)
    assert.equal(reads.mock.callCount(), 0, 'a restored claim must not force a cold rescan')
    await assert.doesNotReject(rt.stopRoomWork('r1'))
  })
}

test('R7: an agent created as Stop finishes cannot revive a failed cancellation', async t => {
  const { rt, ctx, append, tick, delivered } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await append(1)
  await rejectRoomCancellation(t)
  // Resolve the last save and start creation in the same turn. Reconciliation
  // yields while Stop records the cancellation failure and parks the room.
  let created
  rt.goalUserStopped = () => ({
    then(resolve) {
      resolve()
      created = Promise.all(ctx.listeners.get('agent/created').map(listener => listener({ agent })))
    },
  })
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  assert.ok(created)
  await created
  await tick(2)
  assert.deepEqual(delivered, [], 'creation during Stop must not count as a new request')
})

test('R7: a late reconstructed inbox write cannot retry a parked row', async t => {
  const { rt, ctx, recover, append, tick, delivered, warnings } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  const { installLedgerAppendHook } = await import('./web-dm-send-durability-helpers.js')
  const hook = installLedgerAppendHook(async (path, data, proceed) => {
    if (data.includes('"rpcId":"drain"') && data.includes('"dispatch":"pending"')) throw new Error('failed drain')
    return proceed()
  })
  t.after(() => hook.restore())
  rt.roomInbox.set('r1', [{ text: 'opener', messageId: 'open', rpcId: 'open' }])
  agent.inbox.nextTurn.push({ id: 'later', content: [{ type: 'text', text: 'follow up' }], source: { kind: 'user', rpcId: 'drain' } })
  await rt.teamTools.find(tool => tool.name === 'group_relay').execute({}, { agent, callId: 'open', concludeTurn() {} })
  await Promise.all(rt.roomRounds('r1'))
  assert.ok(warnings.some(line => line.includes('failed drain')))
  hook.restore()
  // The native inbox still owns the failed write when recovery begins.
  rt.roomInbox.set('r1', [{ messageId: 'later', rpcId: 'drain', text: 'follow up' }])
  const hold = suspendOnce(t, rt.ledger, 'written', book => book === 'group-r1'
    && rt.ledger.records(book).some(row => row.rpcId === 'drain' && row.dispatch === 'pending'))
  const recovery = recover()
  await Promise.race([hold.started, recovery.then(() => assert.fail('expected a reconstruction write'))])
  await append(20)
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  hold.resume()
  await recovery
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick(2)
  assert.equal(reads.mock.callCount(), 0, 'a late inbox write must respect the failed Stop')
  assert.ok(!delivered.some(text => text.includes('pending 20')))
})

async function lateFlushAfterFailedStop(t) {
  const harness = await retryRoom(t)
  const { rt, append, recover } = harness
  const flush = Promise.withResolvers()
  t.after(() => flush.resolve())
  const deliver = rt.deliver
  let settled
  rt.deliver = async args => {
    if (settled) return deliver(args)
    // Delivery can time out before the member session finishes flushing.
    assert.deepEqual(args.ledgerDispatchSeqs, [1])
    settled = flush.promise.then(() => args.onFlushSettled({ ok: true, rejected: false }))
    await flush.promise
    return { ok: true }
  }
  await append(1)
  await recover()
  await waitForLedgerEffect(() => settled)
  assert.ok(settled, 'the ledger dispatch reached the member flush')
  await append(2)
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  assert.ok(!rt.ledger.records('group-r1').some(row => row.cancelled === true))
  const timers = t.mock.method(globalThis, 'setTimeout')
  flush.resolve()
  await settled
  const armed = timers.mock.callCount()
  timers.mock.restore()
  await Promise.allSettled(rt.roomRounds('r1'))
  await loopTurn(5)
  return { ...harness, armed }
}

test('late flush: a pre-stop settlement cannot rearm a failed cancellation', async t => {
  const { rt, ctx, tick, emit, delivered, armed } = await lateFlushAfterFailedStop(t)
  const reads = t.mock.method(rt, 'readSessionEvidence')
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await emit('agent/status', { agent, status: 'idle' })
  await tick(2)
  assert.deepEqual({ armed, reads: reads.mock.callCount(), delivered },
    { armed: 0, reads: 0, delivered: [] }, 'late flush and idle must leave the room parked')
})

test('late flush: explicit recovery can still wake the parked room', async t => {
  const { recover, delivered, tick } = await lateFlushAfterFailedStop(t)
  await recover()
  await tick(2)
  await waitForLedgerEffect(() => delivered.some(text => text.includes('pending 2')))
  assert.ok(delivered.some(text => text.includes('pending 2')), 'explicit recovery must reach the pending row')
})

test('late startup: a cold scan rejection cannot retry after a failed Stop', async t => {
  const { rt, append, tick, delivered, warnings } = await retryRoom(t)
  const hold = suspendOnce(t, rt.ledger, 'hasBookAsync', book => book === 'group-r1')
  const startup = rt.settleRoomBatches()
  await Promise.race([hold.started, startup.then(() => assert.fail('expected the idle room scan'))])
  t.mock.timers.tick(maxLedgerRetryMs)
  await startup
  await append(1)
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  hold.fail(new Error('late startup read failed'))
  await loopTurn(5)
  assert.ok(warnings.some(line => line.includes('late startup read failed')))
  await tick(2)
  assert.deepEqual(delivered, [], 'a background scan failure must respect Stop')
})

for (const stage of ['empty ledger', 'lost references']) {
  test('3743 R2: partial stop during backfill after ' + stage + ' retries surviving work', async t => {
    const { rt, room, append, recover, delivered, tick, warnings } = await retryRoom(t)
    await append(1)
    rt.ensureRoomLog(room)
    assert.ok(!room.log.some(line => line.seq === 1))
    rt.ledger.append('group-r1', { event: 'dispatched', targetSeq: 1, all: true, time: 110 })
    if (stage === 'lost references') {
      // Leave one row for the source-session check, which finds no matching references.
      rt.ledger.append('group-r1', {
        seq: 2, who: 'User', text: 'lost', messageId: 'lost', dispatch: 'pending',
        hasReferences: true, eventSession: 'r1', time: 200,
      })
      room.seq = 2
    }
    await rt.ledger.written('group-r1')
    const hold = suspendOnce(t, rt, 'save', () => room.log.some(line => line.seq === 1))
    const scan = recover()
    await Promise.race([hold.started, scan.then(() => assert.fail('expected deferred log save'))])
    if (stage === 'lost references') assert.ok(warnings.some(line => line.includes('reference snapshot')))
    await rt.stopOtherRoomWork('r1', 'a')
    // The missing-reference notice consumes its own sequence number.
    const next = room.seq + 1
    await append(next)
    hold.resume()
    await scan
    assert.deepEqual(delivered, [])
    await tick(2)
    assert.equal(delivered.length, 1, 'a stale save must re-arm the surviving row')
    assert.ok(delivered[0].includes('pending ' + next))
  })
}

test('3743 R2: explicit wake renews the budget after retry sixteen hands off a round', async t => {
  const { rt, append, recover, tick, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  await tick(15)
  rt.readSessionEvidence = async () => readableRoom
  const hold = suspendOnce(t, rt, 'ensureCapabilities')
  t.mock.timers.tick(maxLedgerRetryMs)
  await hold.started
  await loopTurn(10)
  assert.equal(rt.roomRounds('r1').length, 1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  hold.fail(new Error('member unavailable'))
  await Promise.all(rt.roomRounds('r1'))
  const reads = t.mock.method(rt, 'readSessionEvidence')
  await tick(17)
  assert.equal(reads.mock.calls.filter(c => c.arguments[0] === 'gb').length, 16)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
})

for (const event of ['agent/status', 'session/event', 'agent/created']) {
  test('3743 R3: failed Stop stays parked through ' + event + ' until explicit recovery', async t => {
    const { rt, ctx, append, emit, recover, tick, delivered } = await retryRoom(t)
    const { agent } = await ctx.sessionController.resolveAgent('r1')
    await append(1)
    await rejectRoomCancellation(t)
    await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
    // A late inbox copy of the durable row still needs cleanup, not another delivery.
    rt.roomInbox.set('r1', [{ messageId: 'm1', rpcId: 'rpc1', text: 'pending 1' }])
    const reads = t.mock.method(rt, 'readSessionEvidence')
    const timers = t.mock.method(globalThis, 'setTimeout')
    if (event === 'session/event') await emit(event, agent.session, { type: 'turn/end', data: {} })
    else await emit(event, { agent, status: 'idle' })
    const armed = timers.mock.calls.filter(call => call.arguments[1] === 200).length
    timers.mock.restore()
    await tick(2)
    assert.deepEqual({ armed, reads: reads.mock.callCount(), deliveries: delivered.length },
      { armed: 0, reads: 0, deliveries: 0 })
    if (event !== 'agent/created') assert.equal(rt.roomInbox.get('r1')?.length ?? 0, 0)
    await recover()
    await tick(2)
    await waitForLedgerEffect(() => delivered.length > 0)
    assert.equal(rt.roomInbox.get('r1')?.length ?? 0, 0)
    assert.equal(delivered.length, 1)
    assert.match(delivered[0], /pending 1/)
  })
}

test('3743 R4: an unrelated Stop failure does not park later automatic retries', async t => {
  const { rt, ctx, append, emit, tick, delivered } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await append(1)
  const stop = t.mock.method(rt, 'stopRoomWorkers', () => { throw new Error('worker stop failed') })
  await assert.rejects(rt.stopRoomWork('r1'), /worker stop failed/)
  stop.mock.restore()
  await append(2)
  await emit('agent/status', { agent, status: 'idle' })
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /pending 2/)
})

for (const evidence of [
  { label: 'unpersisted ok', value: { status: 'ok', events: [], persisted: false } },
  { label: 'unpersisted not_found', value: { status: 'not_found', persisted: false } },
]) {
  test('3743 R4: Stop rejects ' + evidence.label + ' cold evidence and keeps the pending cold reconstruction', async t => {
    const { rt, agents, recover } = await retryRoom(t)
    rt.readSessionEvidence = async () => unreadableRoom
    await recover()
    rt.readSessionEvidence = async () => evidence.value
    await assert.rejects(rt.stopRoomWork('r1'), /not durably readable/)
    agents.delete('r1')
    rt.readSessionEvidence = async () => unreadableRoom
    await assert.rejects(rt.stopRoomWork('r1'), /receipt unavailable/)
  })
}

test('3743 R4: a failed cold cancellation still parks automatic retries', async t => {
  const nativeEvent = {
    seq: 1, type: 'user/message', time: 101,
    data: { id: 'm-cold-r4', content: [{ type: 'text', text: 'cold turn' }], source: { kind: 'user', rpcId: 'rpc-cold-r4' } },
  }
  const { rt, ctx, append, emit, tick, delivered } = await retryRoom(t, { roomSessionEvents: [nativeEvent] })
  rt.readSessionEvidence = async sid => sid === 'r1' ? { status: 'ok', events: [nativeEvent], persisted: true } : readableRoom
  await rejectRoomCancellation(t)
  await assert.rejects(rt.stopRoomWork('r1'), /cancel write failed/)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await append(2)
  await emit('agent/status', { agent, status: 'idle' })
  await tick(3)
  assert.deepEqual(delivered, [], 'a failed cold cancellation must stay parked')
})

test('3743 R5: an unrelated Stop error keeps the deferred post-stop retry', async t => {
  const { rt, ctx, append, emit, tick, delivered } = await retryRoom(t)
  const hold = suspendOnce(t, rt, 'resolveAgent', sid => sid === 'r1')
  t.mock.method(rt, 'stopRoomWorkers', () => { throw new Error('worker stop failed') })
  const stopping = rt.stopRoomWork('r1')
  await hold.started
  await append(1)
  await emit('agent/created', await ctx.sessionController.resolveAgent('r1'))
  hold.resume()
  await assert.rejects(stopping, /worker stop failed/)
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /pending 1/)
})

test('3743 R5: a failed ledger write after a cancelled dispatch still parks the room', async t => {
  const { rt, ctx, append, emit, tick, delivered } = await retryRoom(t)
  const { agent } = await ctx.sessionController.resolveAgent('r1')
  await append(1)
  const written = rt.ledger.written.bind(rt.ledger)
  let calls = 0
  rt.ledger.written = (book, ...args) => {
    calls += 1
    if (calls === 1) return undefined
    if (calls === 2) return Promise.reject(new Error('ledger write failed'))
    return written(book, ...args)
  }
  await assert.rejects(rt.stopRoomWork('r1'), /ledger write failed/)
  rt.ledger.written = written
  await append(2)
  await emit('agent/status', { agent, status: 'idle' })
  await tick(3)
  assert.deepEqual(delivered, [])
})

test('3743 R5: a superseded stop cannot delete the cold marker of a newer unverified stop', async t => {
  const { rt, recover } = await retryRoom(t)
  rt.readSessionEvidence = async () => unreadableRoom
  await recover()
  const gate = Promise.withResolvers()
  const reached = Promise.withResolvers()
  let mode = 'gate'
  rt.readSessionEvidence = async () => {
    if (mode === 'gate') {
      mode = 'unverified'
      reached.resolve()
      return gate.promise
    }
    if (mode === 'unverified') return { status: 'ok', events: [], persisted: false }
    return readableRoom
  }
  const first = rt.stopRoomWork('r1')
  await reached.promise
  const second = rt.stopRoomWork('r1')
  await assert.rejects(second, /not durably readable/)
  gate.resolve({ status: 'ok', events: [], persisted: true })
  await first
  assert.equal(rt.roomHasPendingWork('r1'), true, 'the newer stop cold marker must survive')
})

async function failEnsureOpenUntilReleased(t, rt) {
  const original = rt.ledger.openAsync.bind(rt.ledger)
  let failing = true
  let failures = 0
  rt.ledger.openAsync = async function (...args) {
    if (failing && new Error().stack.includes('ensureRoomLogAsync')) {
      failures += 1
      throw new Error('ledger open failed before handoff')
    }
    return original(...args)
  }
  t.after(() => { rt.ledger.openAsync = original })
  return {
    setFailing: value => { failing = value },
    failures: () => failures,
  }
}

test('3726 P1: cancelling the queued sixteenth retry before handoff refunds it and delivers once', async (t) => {
  const { rt, append, recover, tick, delivered, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  rt.readSessionEvidence = async () => readableRoom
  const gate = await failEnsureOpenUntilReleased(t, rt)
  await tick(15)
  assert.equal(gate.failures(), 15)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0)

  await assert.rejects(recover(), /ledger open failed before handoff/)
  assert.equal(gate.failures(), 16)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0,
    'cancelling the queued sixteenth retry before handoff must not exhaust recovery')

  gate.setFailing(false)
  await tick(1)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1)
  assert.match(delivered[0], /pending 1/)
  await tick(30)
  assert.equal(delivered.length, 1, 'recovery after the refunded retry must deliver exactly once')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0)
})

test('3726 P1: cancelling a queued retry below the cap refunds its attempt', async (t) => {
  const { rt, append, recover, tick, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  rt.readSessionEvidence = async () => readableRoom
  const gate = await failEnsureOpenUntilReleased(t, rt)
  await tick(5)
  assert.equal(gate.failures(), 5)

  await assert.rejects(recover(), /ledger open failed before handoff/)
  assert.equal(gate.failures(), 6)
  await tick(30)
  assert.equal(gate.failures(), 17, 'one cancelled queued retry must not spend its attempt')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
  await tick(5)
  assert.equal(gate.failures(), 17, 'the retry cap must still converge')
})

test('3726 P1: continuous pre-handoff failures still cap at sixteen retries', async (t) => {
  const { rt, append, recover, tick, warnings } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  rt.readSessionEvidence = async () => readableRoom
  const gate = await failEnsureOpenUntilReleased(t, rt)
  await tick(30)
  assert.equal(gate.failures(), 16)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
  await tick(10)
  assert.equal(gate.failures(), 16)
})

test('3726 P1: batch truncation after a cancelled queued retry does not exhaust recovery', async (t) => {
  const { rt, append, recover, tick, delivered, warnings, room } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  rt.readSessionEvidence = async () => readableRoom
  const gate = await failEnsureOpenUntilReleased(t, rt)
  await tick(15)
  assert.equal(gate.failures(), 15)

  rt.ledger.append('group-r1', {
    seq: 2, who: 'User', text: 'isolated event row', rpcId: 'rpc2', messageId: 'm2',
    dispatch: 'pending', time: 200, eventSource: true,
  })
  await rt.ledger.written('group-r1')
  room.seq = 2
  gate.setFailing(false)
  assert.equal(await recover(), 1, 'the first runnable row is handed off while the isolated row waits')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0,
    'batch truncation must re-arm the refunded retry instead of exhausting recovery')
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  await tick(3)
  await waitForLedgerEffect(() => delivered.length > 1)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 2, 'both pending rows are delivered exactly once')
  assert.ok(delivered.some(text => text.includes('pending 1')))
  assert.ok(delivered.some(text => text.includes('isolated event row')))
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0)
})

test('3726 P1: actual successful handoff resets backoff for remaining pending work', async (t) => {
  const { rt, append, recover, tick, delivered, warnings, room } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  rt.readSessionEvidence = async () => readableRoom
  const gate = await failEnsureOpenUntilReleased(t, rt)
  await tick(15)
  assert.equal(gate.failures(), 15)

  rt.ledger.append('group-r1', {
    seq: 2, who: 'User', text: 'isolated follow up', rpcId: 'rpc-iso', messageId: 'msg-iso',
    dispatch: 'pending', time: 200, eventSource: true,
  })
  await rt.ledger.written('group-r1')
  room.seq = 2
  gate.setFailing(false)
  assert.equal(await recover(), 1)
  await waitForLedgerEffect(() => delivered.length > 0)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 1)
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 0,
    'handoff must not exhaust remaining work before its round completes')

  let gbFailReads = 0
  rt.readSessionEvidence = async sid => {
    if (sid === 'gb') {
      gbFailReads += 1
      return unreadableRoom
    }
    return readableRoom
  }
  await tick(30)
  assert.equal(gbFailReads, 16, 'successful handoff must grant the remaining work a fresh sixteen retry budget')
  assert.equal(warnings.filter(line => line.includes('pausing pending room ledger')).length, 1)
  assert.equal(delivered.length, 1, 'remaining work must not duplicate the handed-off row')

  rt.readSessionEvidence = async () => readableRoom
  await recover()
  await tick(1)
  await waitForLedgerEffect(() => delivered.length > 1)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 2)
  assert.equal(delivered.filter(text => text.includes('pending 1')).length, 1)
  assert.equal(delivered.filter(text => text.includes('isolated follow up')).length, 1)
})

test('3726 P1: handoff does not clear a newer retry timer armed for remaining work', async (t) => {
  const { rt, agents, append, recover, tick, delivered, room } = await retryRoom(t)
  await append(1)
  rt.readSessionEvidence = async sid => sid === 'gb' ? unreadableRoom : readableRoom
  await recover()
  rt.readSessionEvidence = async () => readableRoom
  const gate = await failEnsureOpenUntilReleased(t, rt)
  await tick(5)
  assert.equal(gate.failures(), 5)

  rt.ledger.append('group-r1', {
    seq: 2, who: 'User', text: 'isolated follow up', rpcId: 'rpc-iso-2', messageId: 'msg-iso-2',
    dispatch: 'pending', time: 200, eventSource: true,
  })
  await rt.ledger.written('group-r1')
  room.seq = 2
  gate.setFailing(false)

  let releaseRow1
  const row1Gate = new Promise((resolve) => { releaseRow1 = resolve })
  t.after(() => releaseRow1())
  let row1Started
  const row1StartedPromise = new Promise((resolve) => { row1Started = resolve })
  const originalDeliver = rt.deliver
  rt.deliver = async (args) => {
    if (delivered.length === 0 && args.text.includes('pending 1')) {
      row1Started()
      await row1Gate
    }
    return originalDeliver(args)
  }
  assert.equal(await recover(), 1)
  await row1StartedPromise
  agents.delete('r1')
  let r1Reads = 0
  const previousRead = rt.readSessionEvidence
  rt.readSessionEvidence = async sid => {
    if (sid === 'r1') r1Reads += 1
    return previousRead(sid)
  }
  t.mock.timers.tick(maxLedgerRetryMs)
  await loopTurn(20)
  const observedR1Reads = r1Reads
  releaseRow1()
  await Promise.allSettled(rt.roomRounds('r1'))
  await tick(2)
  await waitForLedgerEffect(() => delivered.length > 1)
  await Promise.all(rt.roomRounds('r1'))
  assert.equal(delivered.length, 2)
  assert.equal(delivered.filter(text => text.includes('pending 1')).length, 1)
  assert.equal(delivered.filter(text => text.includes('isolated follow up')).length, 1)
  assert.ok(observedR1Reads >= 1, 'newer timer armed for remaining work must still fire after handoff')
})
