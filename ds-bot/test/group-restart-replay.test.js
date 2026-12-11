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
