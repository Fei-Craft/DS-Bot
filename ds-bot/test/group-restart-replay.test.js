import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

async function waitFor(predicate, timeoutMs = 4000, label = 'condition') {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await delay(15)
  }
  assert.fail(`timed out waiting for ${label}`)
}

function makeHarness(t, { home: existingHome } = {}) {
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-3719-'))
  if (!existingHome) t.after(() => rmSync(home, { recursive: true, force: true }))

  const ctx = fakeContext()
  const workspaces = new Map()
  const agents = new Map()
  const sessions = new Map()
  const delivered = []
  let seqId = 0

  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'deepseek-v4-flash' }],
      resolveModelInfo: async () => ({}),
    },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      resolveByPath: async () => undefined,
      create: async (path) => {
        const ws = { id: `w${workspaces.size + 1}`, path }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s${++seqId}` }),
      resolveAgent: async (sessionId) => {
        let agent = agents.get(sessionId)
        if (!agent) {
          const evs = []
          const session = { id: sessionId, snapshotEvents: () => [...evs] }
          agent = {
            id: sessionId,
            status: 'idle',
            session,
            inbox: { nextTurn: [], nextStep: [], remove: () => false },
            followup: () => {},
            whenIdle: async () => {},
            _events: evs,
          }
          agents.set(sessionId, agent)
          sessions.set(sessionId, session)
        }
        return { agent }
      },
      selectModel: async () => {},
      prompt: async () => ({ accepted: true }),
      page: async () => ({ events: [] }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      get: id => sessions.get(id),
      flush: async () => true,
    },
    agents,
    sessionPersistence: {
      open: async () => ({ read: async () => ({ events: [] }), close: async () => {} }),
    },
  })

  const rt = createRuntime(ctx, { home })
  rt.deliver = async (args) => {
    delivered.push(args)
    return { ok: true }
  }
  t.after(() => ctx.stop?.())

  return { home, ctx, rt, agents, sessions, delivered }
}

function legacyRelayTurnEvents({ seqBase, rpcId, inboxId, text, from, anchor, time, content }) {
  const callId = `call-${rpcId}`
  const msgContent = content ?? [{ type: 'text', text }]
  return [
    {
      seq: seqBase,
      type: 'user/message',
      time,
      data: {
        id: inboxId,
        content: msgContent,
        source: { kind: 'user', rpcId },
      },
    },
    {
      seq: seqBase + 1,
      type: 'tool/call',
      time: time + 5,
      data: { callId, name: 'group_relay', arguments: JSON.stringify({ roundId: `r-${rpcId}` }) },
    },
    {
      seq: seqBase + 2,
      type: 'tool/result',
      time: time + 10,
      data: {
        callId,
        message: {
          toolCallId: callId,
          content: [{ type: 'text', text: JSON.stringify({ from, anchor }) }],
        },
      },
    },
    {
      seq: seqBase + 3,
      type: 'turn/end',
      time: time + 15,
      data: { reason: { kind: 'yielded' } },
    },
  ]
}

test('upgrade from v0.4.9 legacy ledger (round without userIdentities/anchor, session line without rpcId/messageId, redacted eventSeq, and pre-upgrade interrupted turn) never replays old messages (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
  rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s1'
  const room = {
    id: 'r1',
    name: 'LegacyRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id, worker.id],
    sessions: { [admin.id]: 'm-b1-part3', [worker.id]: 'm-b2-part3' },
    segments: {
      [admin.id]: [{ sessionId: 'm-b1-part2', endedAt: 1_733_000_000_000 }],
    },
    seen: { [admin.id]: 6, [worker.id]: 6 },
    seq: 6,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const t1 = 1_732_357_200_000 // 11-23
  const t2 = 1_732_360_000_000 // 11-23
  const t3 = 1_732_500_000_000 // 11-25 interrupted in v0.4.9
  const t4 = 1_732_957_200_000 // 11-30

  // Exact v0.4.9 ledger records on disk:
  // - Round 1 (11-23): anchor + session:true user line with eventSeq (NO rpcId/messageId) + Bot reply + round (NO userIdentities/anchor)
  // - Round 2 (11-23): anchor + session:true user line whose eventSeq was stripped by vault redaction + Bot reply + round (NO userIdentities/anchor)
  // - Round 3 (11-30): anchor + session:true user line with eventSeq + Bot reply + round (NO userIdentities/anchor)
  const legacyRecords = [
    { event: 'anchor', id: 'anc-1123-a', from: 1, time: t1 + 10 },
    { seq: 1, who: 'User', text: '11-23 status question', eventSeq: 1, eventSession: roomSid, session: true, time: t1 + 20 },
    { seq: 2, who: 'Chief', botId: admin.id, text: 'Status answered on 11-23', time: t1 + 500 },
    { event: 'round', from: 1, to: 2, passed: [], failed: [], time: t1 + 600 },

    { event: 'anchor', id: 'anc-1123-b', from: 3, time: t2 + 10 },
    { seq: 3, who: 'User', text: '11-23 redacted formatting request', session: true, time: t2 + 20 },
    { seq: 4, who: 'Chief', botId: admin.id, text: 'Formatted on 11-23', time: t2 + 500 },
    { event: 'round', from: 3, to: 4, passed: [], failed: [], time: t2 + 600 },

    { event: 'anchor', id: 'anc-1130', from: 5, time: t4 + 10 },
    { seq: 5, who: 'User', text: '11-30 decision reply', eventSeq: 11, eventSession: roomSid, session: true, time: t4 + 20 },
    { seq: 6, who: 'Chief', botId: admin.id, text: 'Decision logged on 11-30', time: t4 + 500 },
    { event: 'round', from: 5, to: 6, passed: [], failed: [], time: t4 + 600 },
  ]
  for (const rec of legacyRecords) rt.ledger.append(book, rec)
  await rt.ledger.written(book)

  const roomEvents = [
    ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-1123-a', inboxId: 'msg-1123-a', text: '11-23 status question', from: 1, anchor: 'anc-1123-a', time: t1 }),
    ...legacyRelayTurnEvents({ seqBase: 5, rpcId: 'rpc-1123-b', inboxId: 'msg-1123-b', text: '11-23 redacted formatting request', from: 3, anchor: 'anc-1123-b', time: t2 }),
    // Historical interrupted turn from v0.4.9 before the 11-30 completed legacy round (v0.4.9 wrote no cancelled tombstone)
    { seq: 9, type: 'user/message', time: t3, data: { id: 'msg-1125-int', content: [{ type: 'text', text: '11-25 aborted prompt' }], source: { kind: 'user', rpcId: 'rpc-1125-int' } } },
    { seq: 10, type: 'turn/end', time: t3 + 50, data: { reason: { kind: 'interrupted' } } },
    ...legacyRelayTurnEvents({ seqBase: 11, rpcId: 'rpc-1130', inboxId: 'msg-1130', text: '11-30 decision reply', from: 5, anchor: 'anc-1130', time: t4 }),
  ]

  // Legacy member part 2 events (no roomMessageIdentities / no ledgerDispatchSeqs) and fresh part 3
  const memberPart2Events = [
    { seq: 1, type: 'user/message', time: t1 + 100, data: { content: [{ type: 'text', text: '11-23 status question' }], source: { kind: 'ds-bot', role: 'room', roomId: room.id } } },
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    if (sid === 'm-b1-part2') return { status: 'ok', persisted: true, events: memberPart2Events }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  await delay(60)

  const pendingCreated = rt.ledger.records(book).filter(r => r.dispatch === 'pending')
  assert.equal(opened, 0, 'legacy v0.4.9 completed rounds must not open recovery rounds on upgrade')
  assert.deepEqual(pendingCreated, [], 'must not reconstruct dispatch:pending rows for settled v0.4.9 turns')
  assert.equal(delivered.length, 0, 'must not replay historical v0.4.9 user messages to member bots')
})

test('stale cold-reconstructed dispatch:pending row left by buggy v0.4.10 for an already-completed legacy v0.4.9 round is skipped and not replayed (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s2'
  const room = {
    id: 'r2',
    name: 'UpgradedFromBuggy0410',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-part3' },
    seen: { [admin.id]: 11 },
    seq: 409,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  rt.ledger.append(book, { event: 'anchor', id: 'anc-old', from: 10, time: tOld + 10 })
  rt.ledger.append(book, { seq: 10, who: 'User', text: 'Old 11-23 request', eventSeq: 1, eventSession: roomSid, session: true, time: tOld + 20 })
  rt.ledger.append(book, { seq: 11, who: 'Chief', botId: admin.id, text: 'Old reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 10, to: 11, passed: [], failed: [], time: tOld + 300 })
  // Buggy 0.4.10 falsely appended #409 with originTime + eventSeq + eventSession
  rt.ledger.append(book, {
    seq: 409,
    who: 'User',
    text: 'Old 11-23 request',
    rpcId: 'rpc-old-1123',
    messageId: 'msg-old-1123',
    eventSeq: 1,
    eventSession: roomSid,
    originTime: tOld,
    dispatch: 'pending',
    time: 1_733_920_000_000,
  })
  await rt.ledger.written(book)

  const roomEvents = legacyRelayTurnEvents({
    seqBase: 1,
    rpcId: 'rpc-old-1123',
    inboxId: 'msg-old-1123',
    text: 'Old 11-23 request',
    from: 10,
    anchor: 'anc-old',
    time: tOld,
  })
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  await delay(60)

  assert.equal(opened, 0, 'stale cold-reconstructed pending row already covered by legacy completed round must not open a round')
  assert.equal(delivered.length, 0, 'stale #409 must not be replayed to member bot')
})

test('deleted/re-imported ledger from room.log tail without event:round records never replays historical room session turns (#3719 / #3742)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s3'
  const tOld = 1_732_357_200_000
  const tTail = 1_733_800_000_000
  const room = {
    id: 'r3',
    name: 'ReimportedLedgerRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-live' },
    seen: { [admin.id]: 196 },
    seq: 196,
    // Simulates moving bot/ledger/group-r3.jsonl out of ledger/ and restarting:
    // rt.ledger.importer('group-', ...) seeds only room.log tail (seq 195..196, zero event:round/anchor records).
    log: [
      { seq: 195, who: 'User', text: 'Recent answered question', eventSeq: 9, eventSession: roomSid, session: true, time: tTail },
      { seq: 196, who: 'Chief', botId: admin.id, text: 'Recent answer', time: tTail + 500 },
    ],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const roomEvents = [
    // Ancient turn with relayFrom=10 (< minLedgerSeq=195)
    ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-ancient', inboxId: 'msg-ancient', text: 'Ancient 11-23 prompt', from: 10, anchor: 'anc-ancient', time: tOld }),
    // Ancient aborted turn strictly before the settled tail turn
    { seq: 5, type: 'user/message', time: tOld + 1000, data: { id: 'msg-aborted', content: [{ type: 'text', text: 'Old aborted prompt' }], source: { kind: 'user', rpcId: 'rpc-aborted' } } },
    { seq: 6, type: 'turn/end', time: tOld + 1100, data: { reason: { kind: 'error' } } },
    // Tail turn with relayFrom=195 already answered in room.log (seq 196 Bot reply & room.seen=196)
    ...legacyRelayTurnEvents({ seqBase: 9, rpcId: 'rpc-tail', inboxId: 'msg-tail', text: 'Recent answered question', from: 195, anchor: 'anc-tail', time: tTail }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  await delay(60)

  const book = `group-${room.id}`
  assert.equal(opened, 0, 're-imported room.log ledger must not replay historical session turns')
  assert.deepEqual(rt.ledger.records(book).filter(r => r.dispatch === 'pending'), [], 'must not append dispatch:pending for historical turns after ledger reset')
  assert.equal(delivered.length, 0, 'must not deliver historical turns after ledger reset')
})

test('legitimate cold crash recovery of an unsettled image-bearing native turn preserves image and file attachments end-to-end (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s4'
  const room = {
    id: 'r4',
    name: 'ImageRecoveryRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-img' },
    seen: { [admin.id]: 2 },
    seq: 2,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tCrash = 1_733_920_000_000
  // Earlier completed modern v0.4.10 round (already covered by userIdentities)
  rt.ledger.append(book, { event: 'anchor', id: 'anc-done', from: 1, time: tOld + 10 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Old completed turn', rpcId: 'rpc-done', messageId: 'msg-done', eventSeq: 1, eventSession: roomSid, session: true, time: tOld + 20 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Old reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, anchor: 'anc-done', userIdentities: ['rpc:rpc-done', 'msg:msg-done'], passed: [], failed: [], time: tOld + 300 })
  await rt.ledger.written(book)

  const imgAttachment = { attachmentId: 'att-img-3719', mimeType: 'image/png', name: 'readability.png' }
  const offloadedImg = { attachmentId: 'att-img-offloaded', mimeType: 'image/png', name: 'old.png' }
  const fileAttachment = { attachmentId: 'att-file-3719', mimeType: 'text/plain', name: 'notes.txt' }

  const roomEvents = [
    ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-done', inboxId: 'msg-done', text: 'Old completed turn', from: 1, anchor: 'anc-done', time: tOld }),
    // Genuinely unsettled crashed turn carrying an image block + file block (crashed before group_relay ran)
    {
      seq: 5,
      type: 'user/message',
      time: tCrash,
      data: {
        id: 'msg-crash-img',
        content: [
          { type: 'text', text: 'Please inspect this screenshot' },
          { type: 'image', attachment: imgAttachment },
          { type: 'image', attachment: offloadedImg, offloaded: true },
          { type: 'file', attachment: fileAttachment },
        ],
        source: { kind: 'user', rpcId: 'rpc-crash-img' },
      },
    },
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'should recover strictly the 1 unsettled crashed turn')
  await waitFor(() => delivered.length >= 1, 3000, 'member delivery of recovered image turn')

  const pendingRecords = rt.ledger.records(book).filter(r => r.dispatch === 'pending')
  assert.equal(pendingRecords.length, 1, 'only the unsettled crashed turn should be reconstructed')
  assert.equal(pendingRecords[0].rpcId, 'rpc-crash-img')
  assert.deepEqual(pendingRecords[0].images, [imgAttachment], 'reconstructed ledger record must preserve non-offloaded image attachments')
  assert.deepEqual(pendingRecords[0].files, [fileAttachment], 'reconstructed ledger record must preserve file attachments')

  assert.equal(delivered.length, 1, 'member must receive strictly the unsettled turn, not the earlier legacy round')
  assert.ok(delivered[0].text.includes('Please inspect this screenshot'))
  assert.deepEqual(delivered[0].images, [imgAttachment], 'member delivery must receive preserved image attachment')
  assert.deepEqual(delivered[0].files, [fileAttachment], 'member delivery must receive preserved file attachment')
})

test('image-bearing pending ledger recovery does not join an already-running round and delivers images in its own round (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s5'
  const room = {
    id: 'r5',
    name: 'ImageIsolationRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-iso' },
    seen: {},
    seq: 1,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const imgAttachment = { attachmentId: 'att-img-iso', mimeType: 'image/png', name: 'chart.png' }
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: 'Check this chart',
    images: [imgAttachment],
    rpcId: 'rpc-img-iso',
    messageId: 'msg-img-iso',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)

  rt.readSessionEvidence = async () => ({ status: 'ok', persisted: true, events: [] })

  // Simulate an active running round on the room (not starting, not closed, not aborted)
  const runningRoundKey = `active-${randomUUID()}`
  const fakeActiveRound = {
    roomId: room.id,
    starting: false,
    closed: false,
    slots: [],
    started: [],
    abort: new AbortController(),
    nudge: () => {},
  }
  rt.roomProgress.set(runningRoundKey, fakeActiveRound)

  const joined = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(joined, 0, 'image-bearing pending ledger record must not join an already-running round')
  assert.equal(fakeActiveRound.slots.length, 0, 'running round must not receive image-bearing recovered slot')

  // Once the running round finishes, recovery opens its own round and delivers the image attachment
  rt.roomProgress.delete(runningRoundKey)
  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened, 1, 'image-bearing pending ledger record should open its own round once room is idle')
  await waitFor(() => delivered.length >= 1, 3000, 'member delivery of isolated image round')
  assert.deepEqual(delivered[0].images, [imgAttachment], 'isolated recovered round must deliver preserved image attachment')
})

test('cross-part eventSeq collision after /new-part never lets a sessionless legacy ledger row swallow a new-part turn or close its pending dispatch (#3719)', async (t) => {
  const { rt, delivered } = makeHarness(t)
  await rt.load()

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const newPartSid = 'room-s6-part2'
  const room = {
    id: 'r6',
    name: 'MixedPartRoom',
    sessionId: newPartSid,
    parts: [{ sessionId: 'room-s6-part1', endedAt: 1_733_000_000_000 }],
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-p2' },
    seen: { [admin.id]: 4 },
    seq: 6,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  const book = `group-${room.id}`
  const tOld = 1_732_357_200_000
  const tNew = 1_733_920_000_000

  // Old part 1 legacy v0.4.9 round (seq 1..2): session:true user row has eventSeq: 1 and NO eventSession / NO rpcId / NO messageId.
  rt.ledger.append(book, { event: 'anchor', id: 'anc-old-p1', from: 1, time: tOld + 10 })
  rt.ledger.append(book, { seq: 1, who: 'User', text: 'Part 1 legacy prompt', eventSeq: 1, session: true, time: tOld + 20 })
  rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Part 1 legacy reply', time: tOld + 200 })
  rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: tOld + 300 })

  // Same-session legacy round in part 2 (seq 3..4) WITH matching eventSession: newPartSid (must stay covered).
  rt.ledger.append(book, { seq: 3, who: 'User', text: 'Part 2 already-settled legacy prompt', eventSeq: 9, eventSession: newPartSid, session: true, time: tOld + 1020 })
  rt.ledger.append(book, { seq: 4, who: 'Chief', botId: admin.id, text: 'Part 2 legacy reply', time: tOld + 1200 })
  rt.ledger.append(book, { event: 'round', from: 3, to: 4, passed: [], failed: [], time: tOld + 1300 })

  // Modern cold-reconstructed pending dispatch in part 2 whose eventSeq=2 collides with another sessionless legacy row if wildcarded;
  // here eventSeq=1 in newPartSid also collides directly with seq 1 above in pendingRoomLedgerDispatches!
  rt.ledger.append(book, {
    seq: 6,
    who: 'User',
    text: 'New part 2 pending dispatch at eventSeq 1',
    rpcId: 'rpc-p2-pending',
    messageId: 'msg-p2-pending',
    eventSeq: 1,
    eventSession: newPartSid,
    originTime: tNew + 5000,
    dispatch: 'pending',
    time: tNew + 5010,
  })
  await rt.ledger.written(book)

  const part2Events = [
    // Brand-new unsettled async relay turn in part 2 starting at ev.seq = 1 (collides with part 1's sessionless eventSeq: 1)
    ...legacyRelayTurnEvents({
      seqBase: 1,
      rpcId: 'rpc-p2-fresh',
      inboxId: 'msg-p2-fresh',
      text: 'Fresh part 2 unsettled turn at seq 1',
      from: 5,
      anchor: 'anc-p2-fresh',
      time: tNew,
    }),
    // Same-session legacy turn at ev.seq = 9 (matching eventSession: newPartSid, relayFrom intentionally outside 3..4 to pin eventSeq+eventSession match)
    ...legacyRelayTurnEvents({
      seqBase: 9,
      rpcId: 'rpc-p2-settled-legacy',
      inboxId: 'msg-p2-settled-legacy',
      text: 'Part 2 already-settled legacy prompt',
      from: 99,
      anchor: 'anc-unmatched',
      time: tOld + 1000,
    }),
  ]
  rt.readSessionEvidence = async (sid) => {
    if (sid === newPartSid) return { status: 'ok', persisted: true, events: part2Events }
    return { status: 'ok', persisted: true, events: [] }
  }

  const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.ok(opened >= 1, 'new-part turn colliding with sessionless legacy eventSeq must still be recovered')
  await waitFor(() => delivered.some(d => d.text.includes('Fresh part 2 unsettled turn at seq 1')), 3000, 'delivery of fresh part 2 turn')

  const records = rt.ledger.records(book)
  const freshPending = records.find(r => r.dispatch === 'pending' && r.rpcId === 'rpc-p2-fresh')
  assert.ok(freshPending, 'fresh part 2 turn at ev.seq=1 must be reconstructed as dispatch:pending')
  const falselySkippedSeq6 = records.find(r => r.event === 'dispatched' && r.targetSeq === 6 && r.skipped === 'legacy-round-completed')
  assert.equal(falselySkippedSeq6, undefined, 'part 2 pending dispatch at eventSeq=1 must not be skipped by sessionless legacy row')
  const settledLegacyReconstructed = records.find(r => r.dispatch === 'pending' && r.rpcId === 'rpc-p2-settled-legacy')
  assert.equal(settledLegacyReconstructed, undefined, 'same-session legacy row with matching eventSession must remain covered')
})

test('persisted v0.4.10 cold-reconstructed pending rows (vault-redacted/sessionless legacy, interrupted pre-relay legacy, and #3742 room.log re-import with only cleanFloor) are pruned while modern post-floor crashes still recover (#3719)', async (t) => {
  // Part A: upgraded v0.4.10 ledger already has persisted originTime pending rows for
  // (1) vault-redacted eventSeq:undefined legacy round, (2) pre-relay interrupted v0.4.9 turn,
  // and (3) sessionless legacy round — plus (4) a genuinely unsettled modern post-floor crash.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    t.after(() => ctx.dispose())
    await rt.load()

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s7a'
    const room = {
      id: 'r7a',
      name: 'PersistedDirty0410Room',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-7a' },
      seen: { [admin.id]: 4 },
      seq: 53,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const t1 = 1_732_357_200_000
    const t2 = 1_732_500_000_000
    const t3 = 1_732_957_200_000
    const t4 = 1_733_950_000_000

    // Legacy v0.4.9 rounds: Round 1 has vault-redacted session line (no eventSeq/eventSession);
    // Round 2 has sessionless session line (no eventSession).
    rt.ledger.append(book, { event: 'anchor', id: 'anc-vault', from: 1, time: t1 + 10 })
    rt.ledger.append(book, { seq: 1, who: 'User', text: 'Vault redacted prompt', session: true, time: t1 + 20 })
    rt.ledger.append(book, { seq: 2, who: 'Chief', botId: admin.id, text: 'Vault reply', time: t1 + 200 })
    rt.ledger.append(book, { event: 'round', from: 1, to: 2, passed: [], failed: [], time: t1 + 300 })

    rt.ledger.append(book, { event: 'anchor', id: 'anc-no-sid', from: 3, time: t3 + 10 })
    rt.ledger.append(book, { seq: 3, who: 'User', text: 'Early sessionless prompt', eventSeq: 9, session: true, time: t3 + 20 })
    rt.ledger.append(book, { seq: 4, who: 'Chief', botId: admin.id, text: 'Early reply', time: t3 + 200 })
    rt.ledger.append(book, { event: 'round', from: 3, to: 4, passed: [], failed: [], time: t3 + 300 })

    // Persisted v0.4.10 cold-reconstructed dirty pending rows (all carrying originTime)
    rt.ledger.append(book, {
      seq: 50,
      who: 'User',
      text: 'Vault redacted prompt',
      rpcId: 'rpc-vault',
      messageId: 'msg-vault',
      eventSeq: 1,
      eventSession: roomSid,
      originTime: t1,
      dispatch: 'pending',
      time: t4 - 300,
    })
    rt.ledger.append(book, {
      seq: 51,
      who: 'User',
      text: 'Interrupted pre-relay legacy prompt',
      rpcId: 'rpc-hist-abort',
      messageId: 'msg-hist-abort',
      eventSeq: 5,
      eventSession: roomSid,
      originTime: t2,
      dispatch: 'pending',
      time: t4 - 200,
    })
    rt.ledger.append(book, {
      seq: 52,
      who: 'User',
      text: 'Early sessionless prompt',
      rpcId: 'rpc-no-sid',
      messageId: 'msg-no-sid',
      eventSeq: 9,
      eventSession: roomSid,
      originTime: t3,
      dispatch: 'pending',
      time: t4 - 100,
    })
    // Legitimate modern post-floor crash (strictly after legacyFloor ev.seq=9)
    rt.ledger.append(book, {
      seq: 53,
      who: 'User',
      text: 'Modern unsettled crash after floor',
      rpcId: 'rpc-modern-crash',
      messageId: 'msg-modern-crash',
      eventSeq: 15,
      eventSession: roomSid,
      originTime: t4,
      dispatch: 'pending',
      time: t4 + 10,
    })
    await rt.ledger.written(book)

    const roomEvents = [
      ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-vault', inboxId: 'msg-vault', text: 'Vault redacted prompt', from: 1, anchor: 'anc-vault', time: t1 }),
      { seq: 5, type: 'user/message', time: t2, data: { id: 'msg-hist-abort', content: [{ type: 'text', text: 'Interrupted pre-relay legacy prompt' }], source: { kind: 'user', rpcId: 'rpc-hist-abort' } } },
      { seq: 6, type: 'turn/end', time: t2 + 50, data: { reason: { kind: 'interrupted' } } },
      ...legacyRelayTurnEvents({ seqBase: 9, rpcId: 'rpc-no-sid', inboxId: 'msg-no-sid', text: 'Early sessionless prompt', from: 3, anchor: 'anc-no-sid', time: t3 }),
      { seq: 15, type: 'user/message', time: t4, data: { id: 'msg-modern-crash', content: [{ type: 'text', text: 'Modern unsettled crash after floor' }], source: { kind: 'user', rpcId: 'rpc-modern-crash' } } },
    ]
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'only the modern post-floor crash should open a recovery round')
    await waitFor(() => delivered.length >= 1, 3000, 'delivery of modern post-floor crash')
    await delay(50)

    assert.equal(delivered.length, 1, 'none of the three persisted legacy dirty rows may be replayed')
    assert.ok(delivered[0].text.includes('Modern unsettled crash after floor'))
    const records = rt.ledger.records(book)
    for (const seq of [50, 51, 52]) {
      const skipped = records.find(r => r.event === 'dispatched' && r.targetSeq === seq && r.all === true && r.skipped === 'legacy-round-completed')
      assert.ok(skipped, `persisted legacy dirty row seq ${seq} must be marked skipped: legacy-round-completed`)
    }
    const falselySkippedModern = records.find(r => r.event === 'dispatched' && r.targetSeq === 53 && r.skipped === 'legacy-round-completed')
    assert.equal(falselySkippedModern, undefined, 'modern post-floor crash must not be skipped')
  }

  // Part B: #3742 room.log re-import with NO event:round, room.seen cleared (retireGroupSession),
  // only room.cleanFloor preserved, and persisted v0.4.10 dirty pending + supersede rows already on disk.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    t.after(() => ctx.dispose())
    await rt.load()

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    rt.state.bots = { [admin.id]: admin }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s7b'
    const tOld = 1_732_357_200_000
    const tTail = 1_733_800_000_000
    const room = {
      id: 'r7b',
      name: 'CleanFloorReimportedRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id],
      sessions: { [admin.id]: 'm-b1-7b' },
      // Simulates retireGroupSession clearing room.seen while retaining room.cleanFloor.
      seen: {},
      cleanFloor: { [admin.id]: 196 },
      seq: 199,
      log: [
        { seq: 195, who: 'User', text: 'Tail answered prompt', eventSeq: 9, eventSession: roomSid, session: true, time: tTail },
      ],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    rt.ledger.append(book, { seq: 195, who: 'User', text: 'Tail answered prompt', eventSeq: 9, eventSession: roomSid, session: true, time: tTail })
    // Buggy v0.4.10 already persisted dirty cold-reconstructed rows + session-claimed supersedes.
    for (const [seq, rpcId, messageId, eventSeq, text, originTime] of [
      [197, 'rpc-cf-ancient', 'msg-cf-ancient', 1, 'Ancient prompt before minSeq', tOld],
      [198, 'rpc-cf-error', 'msg-cf-error', 5, 'Errored pre-relay prompt', tOld + 1000],
      [199, 'rpc-cf-tail', 'msg-cf-tail', 9, 'Tail answered prompt', tTail],
    ]) {
      rt.ledger.append(book, {
        seq,
        who: 'User',
        text,
        rpcId,
        messageId,
        eventSeq,
        eventSession: roomSid,
        originTime,
        dispatch: 'pending',
        time: tTail + 5000 + seq,
      })
      rt.ledger.append(book, { event: 'supersede', targetSeq: seq, reason: 'session-claimed', time: tTail + 5100 + seq })
    }
    await rt.ledger.written(book)

    const roomEvents = [
      ...legacyRelayTurnEvents({ seqBase: 1, rpcId: 'rpc-cf-ancient', inboxId: 'msg-cf-ancient', text: 'Ancient prompt before minSeq', from: 10, anchor: 'anc-cf-10', time: tOld }),
      { seq: 5, type: 'user/message', time: tOld + 1000, data: { id: 'msg-cf-error', content: [{ type: 'text', text: 'Errored pre-relay prompt' }], source: { kind: 'user', rpcId: 'rpc-cf-error' } } },
      { seq: 6, type: 'turn/end', time: tOld + 1100, data: { reason: { kind: 'error' } } },
      ...legacyRelayTurnEvents({ seqBase: 9, rpcId: 'rpc-cf-tail', inboxId: 'msg-cf-tail', text: 'Tail answered prompt', from: 195, anchor: 'anc-cf-195', time: tTail }),
    ]
    rt.readSessionEvidence = async (sid) => {
      if (sid === roomSid) return { status: 'ok', persisted: true, events: roomEvents }
      return { status: 'ok', persisted: true, events: [] }
    }

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    await delay(60)

    assert.equal(opened, 0, 'cleanFloor-settled truncated ledger dirty rows must not open any recovery round')
    assert.equal(delivered.length, 0, 'cleanFloor-settled truncated ledger dirty rows must not replay')
    const records = rt.ledger.records(book)
    for (const seq of [197, 198, 199]) {
      const skipped = records.find(r => r.event === 'dispatched' && r.targetSeq === seq && r.all === true && r.skipped === 'legacy-round-completed')
      assert.ok(skipped, `cleanFloor truncated dirty row seq ${seq} must be marked skipped: legacy-round-completed`)
    }
  }
})

function attachDurableMemberDelivery(ctx, rt, delivered, { onDeliver } = {}) {
  const memberEvents = new Map()
  ctx.sessionPersistence = {
    open: async sid => ({
      read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }),
      close: async () => {},
    }),
  }
  rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    const ev = {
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
    }
    list.push(ev)
    memberEvents.set(args.sessionId, list)
    const live = ctx.agents.get(args.sessionId)
    if (live?._events) live._events.push(ev)
    if (typeof onDeliver === 'function') await onDeliver(args)
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('done'))
    return { ok: true }
  }
  return memberEvents
}

test('image-bearing recovery enforces FIFO prefix truncation, bidirectional isolation against running image rounds, and idle batch splitting (#3719)', async (t) => {
  // Part A: [imageA, plainB] without originTime:
  // 1) while a plain round is running, plainB must NOT jump ahead of head imageA;
  // 2) once idle, imageA starts in its own isolated round (not merged with plainB);
  // 3) while the imageA round is running, plainB cannot join it and neither leaks imageA to plainB.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    t.after(() => ctx.dispose())
    await rt.load()

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
    rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s8a'
    const room = {
      id: 'r8a',
      name: 'ImageFifoIsolationRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id, worker.id],
      sessions: { [admin.id]: 'm-b1-8a', [worker.id]: 'm-b2-8a' },
      seen: {},
      seq: 2,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const imgA = { attachmentId: 'att-img-fifo-a', mimeType: 'image/png', name: 'secret-a.png' }
    const now = Date.now()
    // Neither record has originTime (e.g. written by reconstructOrphanedLedgerDispatch).
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: '@Chief inspect secret image A',
      images: [imgA],
      rpcId: 'rpc-img-a',
      messageId: 'msg-img-a',
      dispatch: 'pending',
      time: now,
    })
    rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: '@Writer plain follow-up B',
      rpcId: 'rpc-plain-b',
      messageId: 'msg-plain-b',
      dispatch: 'pending',
      time: now + 10,
    })
    await rt.ledger.written(book)

    let releaseImageDelivery
    let signalImageDeliveryStarted
    const imageDeliveryStarted = new Promise((resolve) => { signalImageDeliveryStarted = resolve })
    attachDurableMemberDelivery(ctx, rt, delivered, {
      onDeliver: async () => {
        if (delivered.length === 1) {
          signalImageDeliveryStarted()
          await new Promise((res) => { releaseImageDelivery = res })
        }
      },
    })

    // 1. Plain running round: head imageA must block plainB from overtaking it.
    const plainRoundKey = `plain-${randomUUID()}`
    const fakePlainRound = {
      roomId: room.id,
      starting: false,
      closed: false,
      slots: [],
      started: [],
      abort: new AbortController(),
      nudge: () => {},
    }
    rt.roomProgress.set(plainRoundKey, fakePlainRound)

    const joinedWhilePlainRunning = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(joinedWhilePlainRunning, 0, 'plainB behind head imageA must not overtake imageA into running plain round')
    assert.equal(fakePlainRound.slots.length, 0, 'running plain round must stay untouched')
    rt.roomProgress.delete(plainRoundKey)

    // 2. Idle room: start imageA alone and pause delivery inside the running image round.
    const openedFirst = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(openedFirst, 1, 'idle [imageA, plainB] must split so only imageA starts first')
    await imageDeliveryStarted

    // 3. While imageA round is active, plainB must not join it via recovery (reverse isolation).
    const activeRound = [...rt.roomProgress.values()].find(r => r.roomId === room.id)
    assert.equal(activeRound?.hasImages, true, 'running image round must record hasImages: true')
    const joinedIntoImageRound = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(joinedIntoImageRound, 0, 'plainB must not join a running image-bearing round')
    assert.equal(delivered.length, 1, 'plainB must not be delivered while imageA round is active')
    assert.deepEqual(delivered[0].images, [imgA])

    // Release imageA round, wait for seq 1 dispatch seal & round cleanup, then verify plainB runs cleanly without leaking imgA.
    releaseImageDelivery()
    await waitFor(
      () => ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
        && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
      3000,
      'imageA round completion and dispatch seal',
    )
    await delay(30)
    if (delivered.length < 2) {
      const openedSecond = await rt.recoverPendingRoomLedgerDispatches(room.id)
      assert.equal(openedSecond, 1, 'plainB should open its own round once imageA round finishes')
    }
    await waitFor(() => delivered.length >= 2, 3000, 'delivery of plainB in separate round')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'plainB round completion')
    assert.equal(delivered[1].toId, worker.id)
    const thisRoundIdx = delivered[1].text.indexOf('This round so far')
    assert.notEqual(thisRoundIdx, -1, 'plainB prompt should include current-round section')
    const currentRoundSlice = delivered[1].text.slice(thisRoundIdx)
    assert.ok(currentRoundSlice.includes('plain follow-up B'), 'plainB must run in its own round')
    assert.equal(currentRoundSlice.includes('inspect secret image A'), false, 'imageA must not be in plainB current round')
    await ctx.dispose()
  }

  // Part B: Idle [plainA, imageB] without originTime must also split into separate rounds.
  {
    const { ctx, rt, delivered } = makeHarness(t)
    await rt.load()
    attachDurableMemberDelivery(ctx, rt, delivered)

    const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
    const worker = { id: 'b2', name: 'Writer', role: 'Writer', sessionId: 'b2-own' }
    rt.state.bots = { [admin.id]: admin, [worker.id]: worker }
    rt.state.mainBotId = admin.id

    const roomSid = 'room-s8b'
    const room = {
      id: 'r8b',
      name: 'IdlePlainThenImageRoom',
      sessionId: roomSid,
      admin: admin.id,
      mode: 'admin',
      members: [admin.id, worker.id],
      sessions: { [admin.id]: 'm-b1-8b', [worker.id]: 'm-b2-8b' },
      seen: {},
      seq: 2,
      log: [],
    }
    rt.state.rooms = { [room.id]: room }
    rt.indexSessions?.()

    const book = `group-${room.id}`
    const imgB = { attachmentId: 'att-img-idle-b', mimeType: 'image/png', name: 'chart-b.png' }
    const now = Date.now()
    rt.ledger.append(book, {
      seq: 1,
      who: 'User',
      text: '@Writer plain first A',
      rpcId: 'rpc-plain-first',
      messageId: 'msg-plain-first',
      dispatch: 'pending',
      time: now,
    })
    rt.ledger.append(book, {
      seq: 2,
      who: 'User',
      text: '@Chief image second B',
      images: [imgB],
      rpcId: 'rpc-img-second',
      messageId: 'msg-img-second',
      dispatch: 'pending',
      time: now + 10,
    })
    await rt.ledger.written(book)

    const opened = await rt.recoverPendingRoomLedgerDispatches(room.id)
    assert.equal(opened, 1, 'idle [plainA, imageB] must split so plainA runs without imageB')
    await waitFor(
      () => delivered.length >= 1
        && ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
        && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
      3000,
      'plainA delivery and finish',
    )
    assert.ok(delivered[0].text.includes('plain first A'))
    assert.deepEqual(delivered[0].images ?? [], [], 'plainA round must not include imageB')

    await delay(30)
    if (delivered.length < 2) {
      const openedSecond = await rt.recoverPendingRoomLedgerDispatches(room.id)
      assert.equal(openedSecond, 1, 'imageB should open in its own follow-up round')
    }
    await waitFor(() => delivered.length >= 2, 3000, 'delivery of imageB')
    await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'imageB round finish')
    assert.deepEqual(delivered[1].images, [imgB])
    await ctx.dispose()
  }
})

test('recovered logged image-only and file-bearing posts enrich room.log and member prompts with rt.imagesForGroup readings and fileLine summaries without duplicating existing text (#3719)', async (t) => {
  const { ctx, rt, delivered } = makeHarness(t)
  await rt.load()
  attachDurableMemberDelivery(ctx, rt, delivered)

  const admin = { id: 'b1', name: 'Chief', role: 'Admin', sessionId: 'b1-own' }
  rt.state.bots = { [admin.id]: admin }
  rt.state.mainBotId = admin.id

  const roomSid = 'room-s9'
  const room = {
    id: 'r9',
    name: 'EnrichRecoveredMediaRoom',
    sessionId: roomSid,
    admin: admin.id,
    mode: 'admin',
    members: [admin.id],
    sessions: { [admin.id]: 'm-b1-9' },
    seen: {},
    seq: 2,
    log: [],
  }
  rt.state.rooms = { [room.id]: room }
  rt.indexSessions?.()

  let imagesForGroupCalls = 0
  rt.imagesForGroup = async (attachments) => {
    imagesForGroupCalls += 1
    return attachments.map(att => `[Image ${att.name}, read by vision-mock:]\nScreenshot text for ${att.name}\n[End of image ${att.name}]`)
  }

  const book = `group-${room.id}`
  const img1 = { attachmentId: 'att-img-only-1', mimeType: 'image/png', name: 'error-dialog.png' }
  const file1 = { attachmentId: 'att-file-only-1', mimeType: 'application/pdf', name: 'report.pdf', bytes: 2048 }
  // 1. Image-only + file-bearing recovered post with empty raw text (must be enriched).
  rt.ledger.append(book, {
    seq: 1,
    who: 'User',
    text: '',
    images: [img1],
    files: [file1],
    rpcId: 'rpc-empty-media',
    messageId: 'msg-empty-media',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)

  const opened1 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened1, 1)
  await waitFor(
    () => delivered.length >= 1
      && ![...rt.roomProgress.values()].some(r => r.roomId === room.id)
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 1),
    3000,
    'delivery and seal of enriched image-only/file post',
  )

  assert.equal(imagesForGroupCalls, 1, 'rt.imagesForGroup must run once for recovered image-only post')
  assert.ok(delivered[0].text.includes('Screenshot text for error-dialog.png'), 'member prompt must receive image reading')
  assert.ok(delivered[0].text.includes('[File "report.pdf" (2048 bytes) attached]'), 'member prompt must receive fileLine summary')
  const logLine1 = room.log.find(line => line.seq === 1)
  assert.ok(logLine1?.text.includes('Screenshot text for error-dialog.png'), 'in-memory room.log must be updated with image reading')
  assert.ok(logLine1?.text.includes('[File "report.pdf" (2048 bytes) attached]'), 'in-memory room.log must be updated with fileLine summary')

  // 2. Post whose logged text already carries image reading and fileLine summary must NOT duplicate or re-call imagesForGroup.
  const img2 = { attachmentId: 'att-img-dup-2', mimeType: 'image/png', name: 'already.png' }
  const file2 = { attachmentId: 'att-file-dup-2', mimeType: 'text/plain', name: 'already.txt', bytes: 128 }
  const alreadyText = 'Check this\n[Image already.png attached]\n[File "already.txt" (128 bytes) attached]'
  rt.ledger.append(book, {
    seq: 2,
    who: 'User',
    text: alreadyText,
    images: [img2],
    files: [file2],
    rpcId: 'rpc-already-enriched',
    messageId: 'msg-already-enriched',
    dispatch: 'pending',
    time: Date.now() + 100,
  })
  await rt.ledger.written(book)
  await delay(30)

  const opened2 = await rt.recoverPendingRoomLedgerDispatches(room.id)
  assert.equal(opened2, 1)
  await waitFor(() => delivered.length >= 2, 3000, 'delivery of already-enriched post')
  await waitFor(() => ![...rt.roomProgress.values()].some(r => r.roomId === room.id), 3000, 'round 2 finish')

  assert.equal(imagesForGroupCalls, 1, 'already-enriched logged post must not re-invoke rt.imagesForGroup')
  const logLine2 = room.log.find(line => line.seq === 2)
  assert.equal(logLine2?.text, alreadyText, 'already-enriched room.log text must not duplicate summaries')
  await ctx.dispose()
})
