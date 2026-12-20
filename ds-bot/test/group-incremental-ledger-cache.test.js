import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { performance } from 'node:perf_hooks'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const SCAN_METHODS = new Set([
  'some', 'every', 'filter', 'forEach', 'map', 'find', 'findIndex', 'findLast', 'findLastIndex',
  'reduce', 'reduceRight', 'flatMap', 'indexOf', 'includes', 'join',
])

async function startHost(t, services = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-inc-cache-'))
  const ctx = fakeContext({ services })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  t.after(async () => {
    await ctx.dispose?.()
    rt.coordDb?.close?.()
    rmSync(home, { recursive: true, force: true })
  })
  return { ctx, rt, home }
}

function installRoom(rt, id, { sessionId }) {
  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const writer = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [writer.id]: writer }
  rt.state.mainBotId = admin.id
  rt.state.mainBotIds = [admin.id]
  const room = {
    id,
    name: `Cache ${id}`,
    sessionId,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, writer.id],
    sessions: { [admin.id]: 'm-b1', [writer.id]: 'm-b2' },
    seen: {},
    seq: 0,
    log: [],
  }
  rt.state.rooms = { [id]: room }
  rt.roomOwners?.set?.(sessionId, id)
  rt.indexSessions?.()
  return { room, admin, writer }
}

// Wraps rt.ledger.records(book) while preserving Proxy identity per underlying array,
// counting both full-array scans (iterator / array methods) and numeric index reads
// so incremental advances can be distinguished from full-history rebuilds.
function instrumentLedgerReads(rt, book) {
  const realRecords = rt.ledger.records
  const wrappers = new WeakMap()
  let fullScans = 0
  let indexReads = 0
  rt.ledger.records = function records(requested) {
    const arr = realRecords.call(this, requested)
    if (requested !== book) return arr
    let wrapped = wrappers.get(arr)
    if (wrapped === undefined) {
      wrapped = new Proxy(arr, {
        get(target, property, receiver) {
          if (property === Symbol.iterator) {
            return function* iterate() {
              fullScans += 1
              indexReads += target.length
              yield* target
            }
          }
          if (typeof property === 'string' && SCAN_METHODS.has(property)) {
            return (...args) => {
              fullScans += 1
              indexReads += target.length
              return Array.prototype[property].apply(target, args)
            }
          }
          if (typeof property === 'string' && /^(?:0|[1-9]\d*)$/.test(property)) {
            indexReads += 1
          }
          return Reflect.get(target, property, receiver)
        },
      })
      wrappers.set(arr, wrapped)
    }
    return wrapped
  }
  return {
    fullScans: () => fullScans,
    indexReads: () => indexReads,
    reset: () => { fullScans = 0; indexReads = 0 },
    restore: () => { rt.ledger.records = realRecords },
  }
}

function attachDurableMemberDelivery(ctx, rt, delivered, { onDeliver } = {}) {
  const memberEvents = new Map()
  ctx.sessionPersistence = {
    open: async sid => ({
      read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }),
      close: async () => {},
    }),
  }
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  const realDeliver = rt.deliver
  rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    list.push({
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: {
          kind: 'bot',
          role: 'room',
          roomId: args.roomId,
          ledgerDispatchSeqs: args.ledgerDispatchSeqs,
          roomMessageIdentities: args.roomMessageIdentities,
        },
      },
    })
    memberEvents.set(args.sessionId, list)
    if (typeof onDeliver === 'function') {
      await onDeliver(args)
    } else {
      setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    }
    return { ok: true }
  }
  return () => { rt.deliver = realDeliver }
}

// Populates a realistic ~5,000-record group room with completed rounds, anchors,
// user/bot lines, dispatched markers, and matching live session events.
function seedLargeRoomHistory(rt, room, admin, { rounds = 1000 } = {}) {
  const book = `group-${room.id}`
  const base = 1_734_000_000_000
  const events = []
  let seq = 0
  let evSeq = 0
  for (let i = 0; i < rounds; i += 1) {
    const at = base + i * 1000
    const rpcId = `rpc-h-${i}`
    const inboxId = `msg-h-${i}`
    const anchor = `anc-h-${i}`
    const callId = `call-h-${i}`
    const from = seq + 1
    rt.ledger.append(book, { event: 'anchor', id: anchor, from, time: at })
    seq += 1
    const userSeq = seq
    rt.ledger.append(book, {
      seq: userSeq,
      who: 'User',
      text: `Prompt ${i}`,
      dispatch: 'pending',
      rpcId,
      messageId: inboxId,
      time: at + 1,
    })
    seq += 1
    rt.ledger.append(book, {
      seq,
      who: 'Chief',
      botId: admin.id,
      text: `Reply ${i}`,
      time: at + 2,
    })
    rt.ledger.append(book, {
      event: 'dispatched',
      targetSeq: userSeq,
      all: true,
      time: at + 3,
    })
    rt.ledger.append(book, {
      event: 'round',
      from,
      to: seq,
      anchor,
      userIdentities: [`inbox:${inboxId}`, `rpc:${rpcId}`],
      passed: [],
      failed: [],
      time: at + 4,
    })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Prompt ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({
      seq: ++evSeq,
      type: 'tool/call',
      time: at + 1,
      data: { callId, name: 'group_relay', arguments: '{}' },
    })
    events.push({
      seq: ++evSeq,
      type: 'tool/result',
      time: at + 2,
      data: {
        callId,
        message: { toolCallId: callId, content: [{ type: 'text', text: JSON.stringify({ from, anchor, ok: true }) }] },
      },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 3, data: { reason: { kind: 'completed' } } })
  }
  room.seq = seq
  return { book, events, seq, evSeq }
}

// Baseline uncached full-history scan (6 passes + nested records.some over unhandled turns)
// matching the pre-optimization behavior of hasBlockingPendingLedgerHead.
function baselineUncachedPendingHeadScan(rt, book, events) {
  const records = rt.ledger.records(book)
  const snapshot = [...events]
  const unhandled = []
  let pendingUsers = []
  let sawPlain = false
  let sawAsync = false
  for (const ev of snapshot) {
    if (ev.type === 'user/message' && ev.data?.source?.kind === 'user') {
      pendingUsers.push({ rpcId: ev.data.source.rpcId, inboxId: ev.data.id })
    } else if (ev.type === 'tool/result') {
      sawAsync = true
    } else if (ev.type === 'turn/end') {
      if ((sawAsync || ev.data?.reason?.kind === 'interrupted') && pendingUsers.length > 0) {
        unhandled.push(...pendingUsers)
      }
      pendingUsers = []
      sawPlain = false
      sawAsync = false
    }
  }
  void sawPlain
  // Six full-history passes (dispatched, cancelled, history summary x3, legacy index)
  const dispatchedAll = new Set()
  for (const rec of records) {
    if (rec?.event === 'dispatched' && rec.all === true && Number.isInteger(rec.targetSeq)) dispatchedAll.add(rec.targetSeq)
  }
  const cancelledRpc = new Set()
  for (const rec of records) {
    if (rec?.event === 'dispatched' && rec.all === true && rec.cancelled === true && typeof rec.rpcId === 'string') cancelledRpc.add(rec.rpcId)
  }
  const coldSeqs = new Set()
  for (const rec of records) {
    if (rec?.event === undefined && rec?.dispatch === 'pending' && Number.isFinite(rec.originTime)) coldSeqs.add(rec.seq)
  }
  let minSeq
  for (const rec of records) {
    if (Number.isInteger(rec?.seq) && (minSeq === undefined || rec.seq < minSeq)) minSeq = rec.seq
  }
  const modernKeys = new Set()
  for (const rec of records) {
    if (rec?.event === 'round' && Array.isArray(rec.userIdentities)) {
      for (const k of rec.userIdentities) modernKeys.add(k)
    }
  }
  // Nested records.some(...) check over unhandled turns
  let blocked = false
  for (const turn of unhandled) {
    if (cancelledRpc.has(turn.rpcId)) continue
    if (modernKeys.has(`rpc:${turn.rpcId}`)) continue
    const hasRow = records.some(rec => rec?.event === undefined && rec?.session !== true && rec?.rpcId === turn.rpcId)
    if (!hasRow) {
      blocked = true
      break
    }
  }
  return { blocked, minSeq, dispatchedSize: dispatchedAll.size, coldSize: coldSeqs.size }
}

test('5,000-record room benchmark: optimized pending-head and empty-inbox round checks avoid rescans and stay significantly faster on unchanged rooms', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-bench', { sessionId: 'room-s-bench' })
  // 1,000 rounds * 5 records/round = 5,000 ledger records plus 20 plain interrupted turns
  // with persisted non-session user rows (triggering the nested records.some() path in baseline).
  const { book, events, seq: baseSeq, evSeq: baseEvSeq } = seedLargeRoomHistory(rt, room, admin, { rounds: 1000 })
  let seq = baseSeq
  let evSeq = baseEvSeq
  for (let i = 0; i < 20; i += 1) {
    const at = 1_735_000_000_000 + i * 1000
    const rpcId = `rpc-plain-${i}`
    const inboxId = `msg-plain-${i}`
    seq += 1
    rt.ledger.append(book, { seq, who: 'User', text: `Plain ${i}`, rpcId, messageId: inboxId, time: at })
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: at,
      data: { id: inboxId, content: [{ type: 'text', text: `Plain ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: at + 1, data: { reason: { kind: 'interrupted' } } })
  }
  room.seq = seq
  await rt.ledger.written(book)
  const records = rt.ledger.records(book)
  assert.ok(records.length >= 5000, `benchmark room should hold >= 5,000 ledger records, got ${records.length}`)

  let snapshotCalls = 0
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents() {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  // Warm the incremental cache and liveHeadCleanCache before timing.
  const delivered = []
  attachDurableMemberDelivery(ctx, rt, delivered)
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  rt.roomInbox.set(room.id, [{ text: 'Warm check', rpcId: 'rpc-warm' }])
  await relay.execute({ roundId: 'bench-warm' }, { agent })
  await Promise.all(rt.roomRounds(room.id))
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)

  // Measure median across 3 interleaved trials to avoid single-stall CI wall-clock jitter.
  const trials = 3
  const iterations = 25
  const baselineSamples = []
  const optSamples = []
  snapshotCalls = 0
  for (let trial = 0; trial < trials; trial += 1) {
    const baselineStart = performance.now()
    for (let i = 0; i < iterations; i += 1) {
      const res = baselineUncachedPendingHeadScan(rt, book, events)
      assert.equal(res.blocked, false)
    }
    baselineSamples.push(performance.now() - baselineStart)

    const optStart = performance.now()
    for (let i = 0; i < iterations; i += 1) {
      assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
    }
    optSamples.push(performance.now() - optStart)
  }
  const median = values => values.slice().sort((a, b) => a - b)[Math.floor(values.length / 2)]
  const baselineMs = median(baselineSamples)
  const optMs = median(optSamples)
  const speedup = baselineMs / Math.max(optMs, 0.01)

  assert.equal(snapshotCalls, 0, `unchanged session.seq must perform 0 snapshotEvents() calls, got ${snapshotCalls}`)
  assert.ok(
    speedup >= 5,
    `expected >= 5x median speedup on 5,000-record room (baseline=${baselineMs.toFixed(2)}ms, optimized=${optMs.toFixed(2)}ms, speedup=${speedup.toFixed(1)}x)`,
  )

  // Also verify with Proxy instrumentation that repeated checks perform 0 full ledger scans.
  const probe = instrumentLedgerReads(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  probe.reset()
  for (let i = 0; i < 10; i += 1) {
    assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  }
  assert.equal(probe.fullScans(), 0, `unchanged room must perform 0 full ledger scans, got ${probe.fullScans()}`)
  assert.ok(
    probe.indexReads() <= 100,
    `unchanged room must not rescan 5,000 records, got ${probe.indexReads()} index reads across 10 checks`,
  )
})

test('hasDrainableInbox short-circuits empty inboxes during an active round without snapshotting session events or rescanning ledger', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-empty-inbox', { sessionId: 'room-s-empty' })
  const { book, events } = seedLargeRoomHistory(rt, room, admin, { rounds: 400 })
  await rt.ledger.written(book)

  let snapshotCalls = 0
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents() {
      snapshotCalls += 1
      return [...events]
    },
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  let releaseTurn
  const turnStarted = new Promise(resolve => {
    attachDurableMemberDelivery(ctx, rt, [], {
      onDeliver: async (args) => {
        resolve(args)
        await new Promise(r => { releaseTurn = r })
        rt.roomWaiters.get(args.exchangeId)?.resolve('done')
      },
    })
  })

  // Start a round, then reset counters once the member turn is in flight and inbox is empty.
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  rt.roomInbox.set(room.id, [{ text: 'Kick off active round', rpcId: 'rpc-active-1' }])
  await relay.execute({ roundId: 'empty-inbox-round' }, { agent })
  await turnStarted

  const probe = instrumentLedgerReads(rt, book)
  snapshotCalls = 0

  // Trigger multiple round loop iterations while inbox is empty.
  const activeRound = [...rt.roomProgress.values()].find(r => r.roomId === room.id)
  assert.ok(activeRound, 'round should be active')
  for (let i = 0; i < 10; i += 1) {
    activeRound.nudge?.()
    await new Promise(resolve => setImmediate(resolve))
  }

  assert.equal(snapshotCalls, 0, `empty-inbox round nudges must not call snapshotEvents(), got ${snapshotCalls}`)
  assert.equal(probe.fullScans(), 0, `empty-inbox round nudges must not scan the ledger, got ${probe.fullScans()}`)

  releaseTurn()
  await Promise.all(rt.roomRounds(room.id))
})

test('incremental ledger cache advances on append and invalidates accurately on prepend, mergeRecords, drop, and persistedGen updates', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-mutations', { sessionId: 'room-s-mut' })
  const { book, events, seq: startSeq, evSeq: startEvSeq } = seedLargeRoomHistory(rt, room, admin, { rounds: 300 })
  await rt.ledger.written(book)

  let seq = startSeq
  let evSeq = startEvSeq
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = { id: room.sessionId, status: 'idle', session, inbox: { nextStep: [], nextTurn: [] } }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }
  attachDurableMemberDelivery(ctx, rt, [])
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')

  // Install probe BEFORE warming so WeakMap keys match the proxied records array.
  const probe = instrumentLedgerReads(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  rt.groupRows(room.id, 1, room.seq)
  probe.reset()

  // 1. Append a single new record -> incremental advance must touch only the appended tail, not all 1,500 records.
  seq += 1
  const appendedSeq = seq
  room.seq = appendedSeq
  rt.ledger.append(book, {
    seq: appendedSeq,
    who: 'User',
    text: 'Appended turn',
    rpcId: 'rpc-appended',
    messageId: 'msg-appended',
    time: Date.now(),
  })
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-appended', content: [{ type: 'text', text: 'Appended turn' }], source: { kind: 'user', rpcId: 'rpc-appended' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + 1, data: { reason: { kind: 'interrupted' } } })

  // Before persistence completes (persistedGen hasn't bumped yet), the unpersisted appended row must block relay.
  rt.roomInbox.set(room.id, [{ text: 'Blocked by unpersisted append', rpcId: 'rpc-after-append' }])
  await relay.execute({ roundId: 'mut-before-persist' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'unpersisted appended row must block group_relay')
  assert.equal(probe.fullScans(), 0, 'incremental append must not trigger a full-history scan')
  assert.ok(probe.indexReads() < 50, `incremental append should only inspect newly appended records, got ${probe.indexReads()} reads`)

  // 2. persistedGen advances once write flushes to disk -> must immediately unblock without stale cache!
  const genBefore = rt.ledger.persistedGen(book)
  await rt.ledger.written(book)
  assert.ok(rt.ledger.persistedGen(book) > genBefore, 'persistedGen should advance after ledger.written()')
  probe.reset()
  await relay.execute({ roundId: 'mut-after-persist' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'persistedGen advance must unblock group_relay')
  await Promise.all(rt.roomRounds(room.id))

  // 3. prepend replaces the records array -> cache rebuilds and sees prepended records.
  const prependedCount = rt.ledger.prepend(book, [{
    seq: 0,
    who: 'User',
    text: 'Prepended row',
    rpcId: 'rpc-prepended',
    messageId: 'msg-prepended',
    time: 1_733_999_000_000,
  }])
  assert.equal(prependedCount, 1)
  await rt.ledger.written(book)
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-prepended', content: [{ type: 'text', text: 'Prepended row' }], source: { kind: 'user', rpcId: 'rpc-prepended' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + 1, data: { reason: { kind: 'interrupted' } } })
  rt.roomInbox.set(room.id, [{ text: 'After prepend', rpcId: 'rpc-after-prepend' }])
  await relay.execute({ roundId: 'mut-after-prepend' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'prepended persisted user row must be visible after cache rebuild')
  await Promise.all(rt.roomRounds(room.id))

  // 4. mergeRecords replaces the records array -> cache rebuilds and sees merged records.
  const merged = await rt.ledger.mergeRecords(book, [{
    id: 'merged-rec-1',
    seq: -1,
    who: 'User',
    text: 'Merged row',
    rpcId: 'rpc-merged',
    messageId: 'msg-merged',
    time: 1_733_998_000_000,
  }])
  assert.equal(merged, true)
  events.push({
    seq: ++evSeq,
    type: 'user/message',
    time: Date.now(),
    data: { id: 'msg-merged', content: [{ type: 'text', text: 'Merged row' }], source: { kind: 'user', rpcId: 'rpc-merged' } },
  })
  events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + 1, data: { reason: { kind: 'interrupted' } } })
  rt.roomInbox.set(room.id, [{ text: 'After merge', rpcId: 'rpc-after-merge' }])
  await relay.execute({ roundId: 'mut-after-merge' }, { agent })
  assert.equal(rt.roomActive(room.id), true, 'merged persisted user row must be visible after cache rebuild')
  await Promise.all(rt.roomRounds(room.id))

  // 5. drop clears the book -> cache invalidates and sees missing row as blocking again.
  rt.ledger.drop(book)
  rt.roomInbox.set(room.id, [{ text: 'After drop', rpcId: 'rpc-after-drop' }])
  await relay.execute({ roundId: 'mut-after-drop' }, { agent })
  assert.equal(rt.roomActive(room.id), false, 'dropping ledger must invalidate cached persisted rows')
})

test('cancelPendingDispatches avoids nested records.some() scans and per-item index rebuilds on a long ledger', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-cancel', { sessionId: 'room-s-cancel' })
  const { book, events, evSeq: startEvSeq } = seedLargeRoomHistory(rt, room, admin, { rounds: 600 })
  let evSeq = startEvSeq
  // Append 30 unlanded / interrupted turns (no non-session ledger row) so cancelPendingDispatches
  // loops over all of them and checks coverage + non-session row existence.
  for (let i = 0; i < 30; i += 1) {
    const rpcId = `rpc-unlanded-${i}`
    const inboxId = `msg-unlanded-${i}`
    events.push({
      seq: ++evSeq,
      type: 'user/message',
      time: Date.now() + i,
      data: { id: inboxId, content: [{ type: 'text', text: `Unlanded ${i}` }], source: { kind: 'user', rpcId } },
    })
    events.push({ seq: ++evSeq, type: 'turn/end', time: Date.now() + i + 1, data: { reason: { kind: 'interrupted' } } })
  }
  await rt.ledger.written(book)

  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
    cancel() {},
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  // Install probe BEFORE warming so WeakMap keys match the proxied records array,
  // then measure stopRoomWork (which calls cancelAllPendingRoomLedgerDispatches).
  const probe = instrumentLedgerReads(rt, book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  probe.reset()

  await rt.stopRoomWork(room.id)
  assert.equal(probe.fullScans(), 0, `stopRoomWork cancellation must not run full-history scans or records.some(), got ${probe.fullScans()}`)
  // Cancellation appends 30 cancelled identity markers, so incremental reads stay proportional to
  // the 30 appended records rather than 30 * 3,000 records.
  assert.ok(
    probe.indexReads() < 500,
    `stopRoomWork cancellation must stay O(M) instead of O(M * R), got ${probe.indexReads()} index reads`,
  )
})

test('out-of-order cold-reconstructed lifecycle records do not falsely mark hasLifecycleEvents in history summary', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room, admin } = installRoom(rt, 'r-cold-order', { sessionId: 'room-s-cold-order' })
  const book = `group-${room.id}`
  const base = 1_736_000_000_000

  // Legacy room with a persisted ID-less user row (seq 1) and bot reply (seq 2),
  // plus an out-of-order merge where `dispatched` / `supersede` for cold-reconstructed
  // seq 3 appear BEFORE the `dispatch: 'pending'` + `originTime` record itself.
  await rt.ledger.mergeRecords(book, [
    { seq: 1, who: 'User', text: 'Legacy prompt', time: base },
    { seq: 2, who: 'Chief', botId: admin.id, text: 'Legacy reply', time: base + 1 },
    { event: 'supersede', targetSeq: 3, time: base + 2 },
    { event: 'dispatched', targetSeq: 3, all: true, time: base + 3 },
    {
      seq: 3,
      who: 'User',
      text: 'Cold reconstructed prompt',
      dispatch: 'pending',
      originTime: base + 1,
      rpcId: 'rpc-cold-3',
      messageId: 'msg-cold-3',
      time: base + 4,
    },
  ])
  room.seq = 3
  await rt.ledger.written(book)

  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: 'msg-legacy-1', content: [{ type: 'text', text: 'Legacy prompt' }], source: { kind: 'user', rpcId: 'rpc-legacy-1' } },
    },
    {
      seq: 2,
      type: 'tool/call',
      time: base + 1,
      data: { callId: 'call-legacy-1', name: 'group_relay', arguments: '{}' },
    },
    {
      seq: 3,
      type: 'tool/result',
      time: base + 2,
      data: {
        callId: 'call-legacy-1',
        message: { toolCallId: 'call-legacy-1', content: [{ type: 'text', text: JSON.stringify({ from: 1, anchor: 'anc-legacy-1', ok: true }) }] },
      },
    },
    { seq: 4, type: 'turn/end', time: base + 3, data: { reason: { kind: 'completed' } } },
  ]
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  const beforeCount = rt.ledger.records(book).length
  // Because `hasLifecycleEvents` must stay false (all lifecycle records belong to cold-reconstructed seq 3),
  // the historical async relay at `from: 1 <= maxLegacySettledSeq` is treated as settled and must NOT be reconstructed.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  assert.equal(
    rt.ledger.records(book).length,
    beforeCount,
    'out-of-order cold-only lifecycle events must not falsely mark hasLifecycleEvents and reconstruct settled legacy turns',
  )
})

test('stopRoomWork and rt.deleteRoom (onRoomDelete) clear liveHeadCleanCache even when no new ledger rows are written', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-clear-head', { sessionId: 'room-s-clear-head' })
  const book = `group-${room.id}`
  const base = 1_736_100_000_000

  // One persisted non-session user row that settles the closed interrupted turn below.
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Settled turn',
    rpcId: 'rpc-clear-1',
    messageId: 'msg-clear-1',
    time: base,
  })
  room.seq = 1
  await rt.ledger.written(book)

  const events = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: 'msg-clear-1', content: [{ type: 'text', text: 'Settled turn' }], source: { kind: 'user', rpcId: 'rpc-clear-1' } },
    },
    { seq: 2, type: 'turn/end', time: base + 1, data: { reason: { kind: 'interrupted' } } },
  ]
  const session = {
    id: room.sessionId,
    get seq() {
      return events.length
    },
    snapshotEvents: () => [...events],
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: {
      nextStep: [],
      nextTurn: [],
      remove(id) {
        this.nextStep = this.nextStep.filter(m => m.id !== id)
        this.nextTurn = this.nextTurn.filter(m => m.id !== id)
      },
    },
  }
  const agentsMap = new Map([[room.sessionId, agent]])
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }

  let releaseTurn
  t.after(() => releaseTurn?.())
  const turnStarted = new Promise((resolve) => {
    rt.deliver = async (args) => {
      resolve(args)
      await new Promise((r) => { releaseTurn = r })
      rt.roomWaiters.get(args.exchangeId)?.resolve('done')
      return { ok: true }
    }
  })

  // Open a real active round (matching Test 2's deterministic pause in onDeliver), then mark its
  // opening user dispatch settled so openPendingBySeq is empty and hasBlockingPendingLedgerHead
  // exercises liveHeadCleanCache directly.
  const relay = rt.teamTools.find(tool => tool.name === 'group_relay')
  assert.ok(relay, 'group_relay tool should be registered')
  rt.roomInbox.set(room.id, [{ text: 'Keep round active', rpcId: 'rpc-keep-active' }])
  await relay.execute({ roundId: 'round-clear-check' }, { agent })
  await turnStarted
  await rt.ledger.written(book)
  const openingPending = rt.ledger.records(book).find(rec => rec?.rpcId === 'rpc-keep-active' && Number.isInteger(rec?.seq))
  assert.ok(openingPending, 'opening round post should be recorded in the ledger')
  rt.ledger.append(book, { event: 'dispatched', targetSeq: openingPending.seq, all: true, time: Date.now() })
  await rt.ledger.written(book)

  const roundEntry = [...rt.roomProgress.entries()].find(([, r]) => r.roomId === room.id)
  assert.ok(roundEntry, 'active round should be present in roomProgress')
  const [roundKey, activeRound] = roundEntry

  // Start from a clean liveHeadCleanCache before counting persistedSnapshot calls.
  // Re-open the round's nudge path with an already-committed user message in agent.inbox.nextTurn:
  // hasDrainableInbox calls hasBlockingPendingLedgerHead(room), and pruneCommittedRoomInbox drops
  // the duplicate without appending any new ledger rows.
  let persistedSnapshotCalls = 0
  const realPersistedSnapshot = rt.ledger.persistedSnapshot.bind(rt.ledger)
  rt.ledger.persistedSnapshot = (requestedBook) => {
    if (requestedBook === book) persistedSnapshotCalls += 1
    return realPersistedSnapshot(requestedBook)
  }
  let probeSeq = 0
  const triggerHeadCheck = async () => {
    const before = persistedSnapshotCalls
    activeRound.unwritableInboxIds?.clear?.()
    agent.inbox.nextTurn = [{
      id: `msg-clear-probe-${++probeSeq}`,
      content: [{ type: 'text', text: 'Settled turn' }],
      source: { kind: 'user', rpcId: 'rpc-clear-1' },
    }]
    activeRound.nudge?.()
    await new Promise(resolve => setImmediate(resolve))
    await new Promise(resolve => setImmediate(resolve))
    agent.inbox.nextTurn = []
    return persistedSnapshotCalls - before
  }

  // Clear liveHeadCleanCache from the initial relay.execute via agent/disposed so our first check is cold.
  ctx.emit('agent/disposed', { agent })

  // Each triggerHeadCheck runs `pruneCommittedRoomInbox` (+1 persistedSnapshot call) plus
  // `hasBlockingPendingLedgerHead` (+1 persistedSnapshot call ONLY on a liveHeadCleanCache miss).
  // 1. Cold check misses liveHeadCleanCache (+2) and populates it.
  assert.equal(await triggerHeadCheck(), 2, 'initial cold check should miss liveHeadCleanCache (+2 persistedSnapshot calls)')

  // 2. Repeated check hits liveHeadCleanCache (+1 from pruneCommittedRoomInbox only).
  assert.equal(await triggerHeadCheck(), 1, 'cached liveHeadCleanCache hit should skip persistedSnapshot in hasBlockingPendingLedgerHead')

  // 3. stopRoomWork with no active round / pending dispatches appends 0 ledger rows, yet must clear liveHeadCleanCache.
  const lenBeforeStop = rt.ledger.records(book).length
  rt.roomProgress.delete(roundKey)
  await rt.stopRoomWork(room.id)
  rt.roomProgress.set(roundKey, activeRound)
  assert.equal(rt.ledger.records(book).length, lenBeforeStop, 'stopRoomWork should not append ledger rows when nothing is pending')
  assert.equal(await triggerHeadCheck(), 2, 'stopRoomWork must invalidate liveHeadCleanCache even without new ledger rows')

  // 4. Subsequent check hits the repopulated liveHeadCleanCache.
  assert.equal(await triggerHeadCheck(), 1, 'repopulated liveHeadCleanCache should hit again')

  // 5. Deleting the room fires rt.onRoomDelete, which must independently clear liveHeadCleanCache
  // even when dropGroupLines / stopRoomWork / ledger.drop are no-ops.
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  const origDropGroupLines = rt.dropGroupLines
  const origStopRoomWork = rt.stopRoomWork
  const origLedgerDrop = rt.ledger.drop
  rt.dropGroupLines = () => {}
  rt.stopRoomWork = async () => false
  rt.ledger.drop = () => {}
  rt.roomProgress.delete(roundKey)
  try {
    await rt.deleteRoom(room.id)
  } finally {
    rt.dropGroupLines = origDropGroupLines
    rt.stopRoomWork = origStopRoomWork
    rt.ledger.drop = origLedgerDrop
  }
  // Re-register the same room id pointing to the same session/book to verify the cache entry was deleted.
  rt.state.rooms[room.id] = room
  rt.roomOwners?.set?.(room.sessionId, room.id)
  rt.indexSessions?.()
  rt.roomProgress.set(roundKey, activeRound)
  assert.equal(await triggerHeadCheck(), 2, 'rt.onRoomDelete must clear liveHeadCleanCache for deleted rooms')

  releaseTurn()
  await Promise.all(rt.roomRounds(room.id))
})

test('extraRoomEvents fallback and mismatched events.length !== session.seq do not poison unhandledTurnScanCache.sessionSeq', async (t) => {
  const { ctx, rt } = await startHost(t)
  const { room } = installRoom(rt, 'r-seq-guard', { sessionId: 'room-s-seq-guard' })
  const book = `group-${room.id}`
  const base = Date.now() - 5_000

  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Completed turn',
    dispatch: 'pending',
    rpcId: 'rpc-done-1',
    messageId: 'msg-done-1',
    time: base,
  })
  rt.ledger.append(book, {
    event: 'dispatched',
    targetSeq: 1,
    all: true,
    time: base + 1,
  })
  room.seq = 1
  await rt.ledger.written(book)

  const staleEvents = [
    {
      seq: 1,
      type: 'user/message',
      time: base,
      data: { id: 'msg-done-1', content: [{ type: 'text', text: 'Completed turn' }], source: { kind: 'user', rpcId: 'rpc-done-1' } },
    },
    { seq: 2, type: 'turn/end', time: base + 1, data: { reason: { kind: 'completed' } } },
  ]
  const fullEvents = [
    ...staleEvents,
    {
      seq: 3,
      type: 'user/message',
      time: base + 10,
      data: { id: 'msg-unhandled-2', content: [{ type: 'text', text: 'Unlanded turn' }], source: { kind: 'user', rpcId: 'rpc-unhandled-2' } },
    },
    { seq: 4, type: 'turn/end', time: base + 11, data: { reason: { kind: 'interrupted' } } },
  ]

  // Part A: stopRoomWork starts cold (reading stale 2-event cold evidence), then a live session
  // without snapshotEvents (at seq: 4) appears before cancelAllPendingRoomLedgerDispatches runs.
  // Falling back to extraRoomEvents must NOT stamp sessionSeq = 4 onto liveSession.
  const session = {
    id: room.sessionId,
    seq: fullEvents.length, // 4
    snapshotEvents: undefined,
  }
  const agent = {
    id: room.sessionId,
    status: 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [] },
  }
  const agentsMap = new Map()
  const origGet = ctx.get?.bind(ctx)
  ctx.get = name => (name === 'agents' ? agentsMap : origGet?.(name))
  let liveSessionRegistered = false
  ctx.sessions = {
    ...ctx.sessions,
    get: sid => (liveSessionRegistered && sid === room.sessionId ? session : undefined),
    flush: async () => true,
  }
  let returnFull = false
  rt.readSessionEvidence = async (sid) => {
    if (!liveSessionRegistered) {
      // Register the live session (without snapshotEvents) mid-stop so cancelAllPendingRoomLedgerDispatches
      // sees liveRoomSession !== undefined but falls back to extraRoomEvents (length 2).
      liveSessionRegistered = true
      agentsMap.set(room.sessionId, agent)
    }
    return {
      status: 'ok',
      persisted: true,
      events: sid === room.sessionId ? (returnFull ? [...fullEvents] : [...staleEvents]) : [],
    }
  }

  await rt.stopRoomWork(room.id)

  // Part B: Now attach snapshotEvents returning the stale 2-event snapshot first (mismatched length 2 !== seq 4),
  // then returning the full 4-event snapshot (containing the unhandled turn at events 3-4).
  let snapshotCalls = 0
  session.snapshotEvents = () => {
    snapshotCalls += 1
    return returnFull ? [...fullEvents] : [...staleEvents]
  }
  rt.deliver = async () => ({ ok: true })

  // First call with stale 2-event snapshot: must NOT stamp sessionSeq = 4 into unhandledTurnScanCache or cleanLiveRoomScans.
  assert.equal(await rt.recoverPendingRoomLedgerDispatches(room.id, agent), 0)
  const callsAfterStale = snapshotCalls
  assert.ok(callsAfterStale >= 1, 'should have snapshotted events')

  // Now switch snapshotEvents to return all 4 events (including the unhandled turn).
  // Because sessionSeq was never poisoned to 4, the next check must snapshot again and reconstruct it!
  returnFull = true
  const reconstructedBefore = rt.ledger.records(book).length
  await rt.recoverPendingRoomLedgerDispatches(room.id, agent)
  assert.ok(snapshotCalls > callsAfterStale, 'must not skip snapshotEvents() due to poisoned sessionSeq')
  assert.ok(
    rt.ledger.records(book).some(rec => rec?.rpcId === 'rpc-unhandled-2'),
    'unhandled turn in full 4-event snapshot must be discovered rather than masked by stale sessionSeq',
  )
  assert.ok(rt.ledger.records(book).length > reconstructedBefore, 'unhandled turn should be reconstructed into the ledger')
})

