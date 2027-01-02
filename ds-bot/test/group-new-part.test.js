import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply } from '../index.js'
import { fakeContext } from './fake-ctx.js'

function makeSession(id, { messages = [], cwd = '/tmp/work' } = {}) {
  const events = []
  return {
    id,
    seq: messages.length,
    header: { cwd, config: { provider: 'deepseek', model: 'deepseek-chat' } },
    messages,
    deriveMessages() { return this.messages },
    requestHeader() { return this.header },
    snapshotEvents() { return events },
    append(event) { events.push(event) },
  }
}

function makeAgent(id, options = {}) {
  const session = makeSession(id, options)
  const agent = {
    id,
    status: options.status ?? 'idle',
    session,
    inbox: { nextStep: [], nextTurn: [], prepend() {}, remove() {} },
    followed: [],
    whenIdle: async () => {},
    async runMaintenance(fn) {
      return fn(new AbortController().signal)
    },
    followup(msg) { this.followed.push(msg) },
    send() {},
  }
  return agent
}

function baseTeam(extra = {}) {
  return {
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1, failures: { 'g-b1-1': { code: 'SERVER', consecutive: 1 } } },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
      b3: { id: 'b3', sessionId: 'dm-b3', name: 'Reviewer', role: 'QA', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'Launch',
        named: true,
        members: ['b1', 'b2', 'b3'],
        admin: 'b1',
        mode: 'admin',
        notice: 'Keep changes focused.',
        todos: [{ id: 't1', text: 'Ship #3446', done: false, createdAt: 1 }],
        seq: 12,
        log: [
          { seq: 11, who: 'User', text: 'Old sensitive context CANARY-OLD-11' },
          { seq: 12, who: 'Chief', botId: 'b1', text: 'Ack old context' },
        ],
        sessions: { b1: 'g-b1-1', b2: 'g-b2-1' },
        segments: {},
        seen: { b1: 12, b2: 10 },
      },
    },
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    switching: {},
    ...extra,
  }
}

function openGroupHost(t, team = baseTeam(), { beforeApply } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-group-new-part-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  beforeApply?.(home)
  const agents = new Map()
  const ctx = fakeContext({ services: { agents } })
  const archived = []
  let seqCounter = 0

  for (const room of Object.values(team.rooms ?? {})) {
    agents.set(room.sessionId ?? room.id, makeAgent(room.sessionId ?? room.id))
    for (const sid of Object.values(room.sessions ?? {})) {
      agents.set(sid, makeAgent(sid, { messages: [{ role: 'user', content: [{ type: 'text', text: 'earlier group turn' }] }] }))
    }
  }
  for (const bot of Object.values(team.bots ?? {})) {
    agents.set(bot.sessionId ?? bot.id, makeAgent(bot.sessionId ?? bot.id))
  }

  ctx.workspaceRegistry = {
    archivedSessionIds: archived,
    get: id => (agents.has(id) ? { id, archived: archived.includes(id) } : undefined),
    list: () => [...agents.keys()].map(id => ({ id, archived: archived.includes(id) })),
    resolveByPath: async path => ({ id: 'ws-1', path }),
    createSession: async (_title, opts = {}) => {
      const id = `fresh-${++seqCounter}`
      agents.set(id, makeAgent(id, { cwd: opts.cwd ?? '/tmp/work' }))
      return { id }
    },
    archiveSession: async (id) => { archived.push(id) },
    unarchiveSession: async () => {},
    renameSession: async () => {},
  }
  ctx.sessionController = {
    create: async (request = {}) => {
      const sessionId = `fresh-${++seqCounter}`
      agents.set(sessionId, makeAgent(sessionId, { cwd: request.cwd ?? '/tmp/work' }))
      return { sessionId }
    },
    resolveAgent: async (id) => {
      const agent = agents.get(id)
      if (!agent) return { error: { code: 'session/not-found', message: `session ${id} not found` } }
      return { agent }
    },
    selectModel: async () => {},
  }
  ctx.sessionTitle = {
    rename: async () => {},
  }
  ctx.sessions = {
    flush: async () => {},
  }

  const rt = apply(ctx, { home, github: false })
  const lifecycle = []
  const origClose = rt.closeLocalAgentSession
  const origForget = rt.forgetLocalAgentSession
  rt.closeLocalAgentSession = async (id) => {
    lifecycle.push(['close', id])
    return origClose?.(id)
  }
  rt.forgetLocalAgentSession = (id) => {
    lifecycle.push(['forget', id])
    return origForget?.(id)
  }
  rt.applyPermission = async () => {}

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  return { home, ctx, rt, agents, archived, lifecycle }
}

test('group-new-part rotates all idle members cleanly, anchors room.seen, preserves room state, and forgets local CLI threads', async (t) => {
  const { home, rt, agents, archived, lifecycle } = openGroupHost(t)
  const res = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(res.ok, true)
  const val = res.value
  assert.equal(val.roomId, 'r1')
  assert.equal(val.explicit, false)
  assert.deepEqual(val.skipped, [])
  assert.deepEqual(val.alreadyClean, [])
  assert.equal(val.switched.length, 3)

  const byBot = new Map(val.switched.map(entry => [entry.botId, entry]))
  assert.equal(byBot.get('b1').previousSessionId, 'g-b1-1')
  assert.match(byBot.get('b1').sessionId, /^fresh-/)
  assert.equal(byBot.get('b2').previousSessionId, 'g-b2-1')
  assert.match(byBot.get('b2').sessionId, /^fresh-/)
  // b3 had no session yet, but room.seq === 12 > seen; anchoring prevents pre-reset backfill.
  assert.equal(byBot.get('b3').sessionId, null)
  assert.equal(byBot.get('b3').anchored, true)

  // Old sessions archived and local-agent sessions closed + forgotten (clean thread across all 4 runtimes).
  assert.ok(archived.includes('g-b1-1'))
  assert.ok(archived.includes('g-b2-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === 'g-b1-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b1-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'close' && id === 'g-b2-1'))
  assert.ok(lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b2-1'))

  // No handoff package injected into fresh sessions (truly clean part).
  assert.deepEqual(agents.get(byBot.get('b1').sessionId).followed, [])
  assert.deepEqual(agents.get(byBot.get('b2').sessionId).followed, [])

  // Room state, history, notice, todos, and membership remain intact; room.seen anchored to room.seq.
  const room = rt.roomOf('r1')
  assert.equal(room.notice, 'Keep changes focused.')
  assert.equal(room.todos.length, 1)
  assert.equal(room.log.length, 2)
  assert.deepEqual(room.members, ['b1', 'b2', 'b3'])
  assert.equal(room.seen.b1, 12)
  assert.equal(room.seen.b2, 12)
  assert.equal(room.seen.b3, 12)
  assert.equal(room.segments.b1.at(-1)?.cleanPart, true)
  assert.equal(room.segments.b2.at(-1)?.cleanPart, true)
  assert.equal(rt.botOf('b1').failures, undefined, 'cleared failure record on rotated old group session')
  assert.equal(rt.groupOwners.get(byBot.get('b1').sessionId)?.botId, 'b1')
  assert.equal(rt.groupOwners.has('g-b1-1'), false)

  // Persisted state on disk matches live state.
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.sessions.b1, byBot.get('b1').sessionId)
  assert.equal(persisted.rooms.r1.sessions.b2, byBot.get('b2').sessionId)
  assert.equal(persisted.rooms.r1.seen.b1, 12)
  assert.equal(persisted.rooms.r1.seen.b2, 12)
  assert.equal(persisted.rooms.r1.seen.b3, 12)

  // Calling again immediately for b3 (no session, room.seen === room.seq) reports alreadyClean.
  const again = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b3'] })
  assert.equal(again.ok, true)
  assert.deepEqual(again.value.switched, [])
  assert.deepEqual(again.value.skipped, [])
  assert.deepEqual(again.value.alreadyClean, [{ botId: 'b3', name: 'Reviewer' }])
})

test('group-new-part with botIds rotates only specified members and deduplicates targets', async (t) => {
  const { rt } = openGroupHost(t)
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2', 'b2'] })
  assert.equal(res.ok, true)
  assert.equal(res.value.explicit, true)
  assert.equal(res.value.switched.length, 1)
  assert.equal(res.value.switched[0].botId, 'b2')
  const room = rt.roomOf('r1')
  assert.equal(room.sessions.b1, 'g-b1-1', 'untargted b1 session must remain untouched')
  assert.notEqual(room.sessions.b2, 'g-b2-1')
  assert.equal(room.seen.b2, 12)
  assert.equal(room.seen.b3, undefined, 'untargeted b3 seen cursor must remain untouched')
})

test('group-new-part skips busy members (running turn, active room slot, queued inbox) without interrupting work', async (t) => {
  const { rt, agents } = openGroupHost(t)
  // b1 is mid-turn; b2 has queued input; b3 is idle (unspoken with unseen room.seq=12).
  agents.get('g-b1-1').status = 'running'
  agents.get('g-b2-1').inbox.nextTurn.push({ id: 'm-queued', role: 'user', content: [{ type: 'text', text: 'queued' }] })

  const partial = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(partial.ok, true)
  assert.deepEqual(partial.value.switched.map(s => s.botId), ['b3'])
  assert.deepEqual(partial.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
  ])
  assert.equal(rt.roomOf('r1').sessions.b1, 'g-b1-1')
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')

  // Active roomProgress waiting slot also marks a member busy even when its DSH agent is idle.
  agents.get('g-b2-1').inbox.nextTurn.length = 0
  rt.roomProgress.set('round-1', { roomId: 'r1', slots: [{ id: 'b2', status: 'waiting' }] })
  const onlyBusy = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(onlyBusy.ok, true)
  assert.deepEqual(onlyBusy.value.switched, [])
  assert.deepEqual(onlyBusy.value.alreadyClean, [])
  assert.deepEqual(onlyBusy.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  rt.roomProgress.delete('round-1')

  // Once idle, b2 rotates cleanly.
  const nowIdle = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(nowIdle.ok, true)
  assert.equal(nowIdle.value.switched.length, 1)
  assert.equal(nowIdle.value.switched[0].botId, 'b2')
})

test('group-new-part handles brand-new empty rooms and recovers missing group sessions', async (t) => {
  const emptyTeam = baseTeam({
    rooms: {
      r1: {
        id: 'r1', sessionId: 'r1', name: 'Fresh', named: true,
        members: ['b1', 'b2'], admin: 'b1', mode: 'admin', notice: '',
        seq: 0, log: [], sessions: {}, segments: {}, seen: {},
      },
    },
  })
  const empty = openGroupHost(t, emptyTeam)
  const emptyRes = await empty.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(emptyRes.ok, true)
  assert.deepEqual(emptyRes.value.switched, [])
  assert.deepEqual(emptyRes.value.skipped, [])
  assert.deepEqual(emptyRes.value.alreadyClean.map(item => item.botId), ['b1', 'b2'])
  assert.deepEqual(empty.rt.roomOf('r1').sessions, {}, 'must not spawn unused sessions in an empty room')
  assert.equal(empty.rt.roomOf('r1').seen?.b1, 0, 'empty room must anchor seen=0 so first turn skips ownChatBrief')
  assert.equal(empty.rt.roomOf('r1').seen?.b2, 0, 'empty room must anchor seen=0 so first turn skips ownChatBrief')
  const persistedEmpty = JSON.parse(readFileSync(join(empty.home, 'state.json'), 'utf8'))
  assert.equal(persistedEmpty.rooms.r1.seen.b1, 0)
  assert.equal(persistedEmpty.rooms.r1.seen.b2, 0)

  // Missing session on disk is retired and anchored cleanly with post-commit teardown.
  const broken = openGroupHost(t)
  broken.agents.delete('g-b1-1')
  const recovered = await broken.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(recovered.ok, true)
  assert.equal(recovered.value.switched.length, 1)
  assert.equal(recovered.value.switched[0].botId, 'b1')
  assert.equal(recovered.value.switched[0].recovered, true)
  assert.equal(broken.rt.roomOf('r1').sessions.b1, undefined)
  assert.equal(broken.rt.roomOf('r1').seen.b1, 12)
  assert.equal(broken.rt.groupOwners.has('g-b1-1'), false)
  assert.ok(broken.lifecycle.some(([step, id]) => step === 'close' && id === 'g-b1-1'))
  assert.ok(broken.lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b1-1'))
  assert.ok(broken.archived.includes('g-b1-1'))

  // Corrupt session (`SessionFormatError` / `session/log_unreadable`) also recovers cleanly.
  const corrupt = openGroupHost(t)
  const origResolve = corrupt.ctx.sessionController.resolveAgent
  corrupt.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      const err = new Error('session log truncated')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve(id)
  }
  const corruptRes = await corrupt.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(corruptRes.ok, true)
  assert.equal(corruptRes.value.switched.length, 1)
  assert.equal(corruptRes.value.switched[0].botId, 'b2')
  assert.equal(corruptRes.value.switched[0].recovered, true)
  assert.equal(corrupt.rt.roomOf('r1').sessions.b2, undefined)
  assert.equal(corrupt.rt.roomOf('r1').seen.b2, 12)
  assert.ok(corrupt.lifecycle.some(([step, id]) => step === 'forget' && id === 'g-b2-1'))
})

test('group-new-part respects round starting/inbox/fail-closed DB concurrency boundaries and aborts mid-switch races', async (t) => {
  const { ctx, rt, agents, archived } = openGroupHost(t)

  // 1. Round in `starting: true` marks all members busy for a bare rotation.
  rt.roomProgress.set('starting-1', { roomId: 'r1', slots: [], starting: true })
  const duringStart = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(duringStart.ok, true)
  assert.deepEqual(duringStart.value.switched, [])
  assert.deepEqual(duringStart.value.skipped.map(s => [s.botId, s.reason]), [['b1', 'busy'], ['b2', 'busy'], ['b3', 'busy']])
  rt.roomProgress.delete('starting-1')

  // 2. Queued post in `rt.roomInbox` marks members busy for a bare rotation.
  rt.roomInbox.set('r1', [{ text: 'incoming post' }])
  const duringInbox = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(duringInbox.ok, true)
  assert.equal(duringInbox.value.skipped.length, 3)
  assert.equal(duringInbox.value.skipped.every(item => item.reason === 'busy'), true)
  rt.roomInbox.delete('r1')

  // 3. Coordination DB query uses botId + limit: null and fails CLOSED on DB read error.
  const listCalls = []
  const origCoordDb = rt.coordDb
  const origExisting = rt.existingCoordDb
  const failingDb = {
    isClosed: () => false,
    listWorks: (opts) => {
      listCalls.push(opts)
      throw new Error('sqlite busy')
    },
  }
  rt.coordDb = failingDb
  rt.existingCoordDb = () => failingDb
  const dbErrRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(dbErrRes.ok, true)
  assert.deepEqual(dbErrRes.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'busy' }])
  assert.equal(listCalls[0].botId, 'b1')
  assert.equal(listCalls[0].limit, null)
  rt.coordDb = origCoordDb
  rt.existingCoordDb = origExisting

  // 4. Mid-switch race: a group round starts (`starting: true`) while `createSession` is awaiting.
  // `isGoneOrStale()` must abort the switch, archive the unused fresh session, and report busy.
  const origCreate = ctx.sessionController.create
  let createdFreshId
  ctx.sessionController.create = async (req) => {
    const out = await origCreate(req)
    createdFreshId = out.sessionId
    rt.roomProgress.set('race-round', { roomId: 'r1', slots: [], starting: true })
    return out
  }
  const raced = await rt.channelCall('group-new-part', { roomId: 'r1' })
  rt.roomProgress.delete('race-round')
  ctx.sessionController.create = origCreate
  assert.equal(raced.ok, true)
  assert.deepEqual(raced.value.switched, [])
  assert.deepEqual(raced.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
    { botId: 'b3', name: 'Reviewer', reason: 'busy' },
  ])
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1', 'raced member must keep its original session')
  assert.ok(archived.includes(createdFreshId), 'unused fresh session from aborted switch must be archived')
  assert.equal(agents.get('g-b2-1').status, 'idle')
})

test('group-new-part rolls back lost-session recovery on required save failure and isolates per-member errors', async (t) => {
  const { rt, agents, archived, lifecycle } = openGroupHost(t)
  agents.delete('g-b1-1')
  const origSave = rt.save
  let failNextSave = true
  rt.save = async (opts) => {
    if (failNextSave && opts?.required === true) {
      failNextSave = false
      const undo = opts.stage?.()
      undo?.()
      throw new Error('disk full')
    }
    return origSave(opts)
  }

  // b1's lost-session save fails and rolls back without tearing down b1; b2 still succeeds in the same batch!
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b2'] })
  rt.save = origSave
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'failed' }])
  assert.equal(res.value.switched.length, 1)
  assert.equal(res.value.switched[0].botId, 'b2')
  // b1 state was rolled back and teardown did NOT run.
  assert.equal(rt.roomOf('r1').sessions.b1, 'g-b1-1')
  assert.equal(rt.botOf('b1').failures?.['g-b1-1']?.code, 'SERVER')
  assert.equal(archived.includes('g-b1-1'), false, 'must not archive retired session when save failed')
  assert.equal(lifecycle.some(([, id]) => id === 'g-b1-1'), false, 'must not tear down local agent when save failed')
})

test('group-new-part checks group Session inbox, syncRename, cold-start ledger ahead, and cleanFloor across retireGroupSession', async (t) => {
  // 1. Queued message in the group Session's own inbox marks members busy for a bare rotation,
  //    but a targeted single-member rotation reads only the member's own activity.
  const inboxHost = openGroupHost(t)
  inboxHost.agents.get('r1').inbox.nextTurn.push({
    id: 'u-13',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '@Writer please check' }],
  })
  const bareInbox = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(bareInbox.ok, true)
  assert.deepEqual(bareInbox.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
    { botId: 'b3', name: 'Reviewer', reason: 'busy' },
  ])
  inboxHost.agents.get('r1').inbox.nextTurn.length = 0

  // 1b. Group Session actively running marks members busy for a bare rotation only.
  inboxHost.agents.get('r1').status = 'running'
  const bareRunning = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(bareRunning.ok, true)
  assert.deepEqual(bareRunning.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
    { botId: 'b3', name: 'Reviewer', reason: 'busy' },
  ])
  inboxHost.agents.get('r1').status = 'idle'
  inboxHost.rt.live.set('r1', { turn: 1 })
  const bareLiveTurn = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(bareLiveTurn.ok, true)
  assert.deepEqual(bareLiveTurn.value.skipped, [
    { botId: 'b1', name: 'Chief', reason: 'busy' },
    { botId: 'b2', name: 'Writer', reason: 'busy' },
    { botId: 'b3', name: 'Reviewer', reason: 'busy' },
  ])
  inboxHost.rt.live.delete('r1')

  // 2. Sessionless member anchoring always uses syncRename: true.
  const saveCalls = []
  const origSave = inboxHost.rt.save
  inboxHost.rt.save = async (opts) => {
    saveCalls.push(opts)
    return origSave(opts)
  }
  const anchorRes = await inboxHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b3'] })
  inboxHost.rt.save = origSave
  assert.equal(anchorRes.ok, true)
  assert.equal(anchorRes.value.switched[0].botId, 'b3')
  assert.equal(saveCalls.some(opts => opts?.required === true && opts?.syncRename === true), true, 'sessionless anchor must use required + syncRename')

  // 3. Cold start where disk group ledger leads room.seq (ledger has seq 13, state.json has seq 12):
  //    group-new-part reconciles ledger first so seen & cleanFloor anchor at 13, and cleanFloor survives retireGroupSession.
  const coldHost = openGroupHost(t, baseTeam(), {
    beforeApply(home) {
      const ledgerDir = join(home, 'ledger')
      mkdirSync(ledgerDir, { recursive: true })
      writeFileSync(
        join(ledgerDir, 'group-r1.jsonl'),
        `${JSON.stringify({ seq: 13, who: 'User', text: 'Pre-reset ledger line 13' })}\n`,
      )
    },
  })
  const coldRes = await coldHost.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b3'] })
  assert.equal(coldRes.ok, true)
  const coldRoom = coldHost.rt.roomOf('r1')
  assert.equal(coldRoom.seq, 13, 'ensureRoomLog must hydrate room.seq from disk ledger before anchoring')
  assert.equal(coldRoom.seen.b1, 13)
  assert.equal(coldRoom.cleanFloor.b1, 13)
  assert.equal(coldRoom.seen.b3, 13)
  assert.equal(coldRoom.cleanFloor.b3, 13)

  // Fault retirement via store.retireGroupSession deletes room.seen[b1], but room.cleanFloor[b1] stays intact.
  coldHost.rt.retireGroupSession(coldRoom, 'b1')
  assert.equal(coldRoom.seen.b1, undefined)
  assert.equal(coldRoom.cleanFloor.b1, 13, 'manual cleanFloor must survive fault retireGroupSession')
})

test('force new-part requires exactly one target and refuses when room is busy', async (t) => {
  const host = openGroupHost(t)
  // Force with no target or multiple targets is invalid.
  const bareForce = await host.rt.channelCall('group-new-part', { roomId: 'r1', force: true })
  assert.equal(bareForce.ok, false)
  assert.match(bareForce.error?.message ?? '', /exactly one target/)
  const multiForce = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b2'], force: true })
  assert.equal(multiForce.ok, false)
  assert.match(multiForce.error?.message ?? '', /exactly one target/)
  // Force while the room is coordinating is refused.
  host.rt.roomProgress.set('round-1', { roomId: 'r1', slots: [], starting: true })
  const roomBusyForce = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(roomBusyForce.ok, false)
  assert.match(roomBusyForce.error?.message ?? '', /coordinating/)
  host.rt.roomProgress.delete('round-1')
})

test('targeted single-member group-new-part rotates while room-level barriers are active', async (t) => {
  // Direct proof: a room-level busy signal does not freeze a targeted idle member.
  const host = openGroupHost(t)
  // Bypass host session-file validation for this fixture-only test.
  const origResolve = host.rt.resolveAgent
  host.rt.resolveAgent = async (id) => {
    const agent = host.agents.get(id)
    if (agent === undefined) throw Object.assign(new Error(`session ${id} not found`), { code: 'session/not-found' })
    return agent
  }
  host.agents.get('r1').inbox.nextTurn.push({
    id: 'u-t1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: '@Writer please check' }],
  })
  // The room Session is running too, not only queued: neither room-level state
  // belongs to the targeted member.
  host.agents.get('r1').status = 'running'
  host.rt.live.set('r1', { turn: 1, since: Date.now() })
  t.after(() => host.rt.live.delete('r1'))
  const targeted = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  host.rt.resolveAgent = origResolve
  assert.equal(targeted.ok, true)
  assert.equal(targeted.value.skipped.length, 0)
  assert.equal(targeted.value.switched.length, 1)
  assert.equal(targeted.value.switched[0].botId, 'b2')
  assert.match(targeted.value.switched[0].sessionId, /^fresh-/)
  assert.equal(targeted.value.switched[0].previousSessionId, 'g-b2-1')
  assert.equal(targeted.value.switched[0].recovered, undefined)
})

test('bare rotation keeps room-level barriers', async (t) => {
  const host = openGroupHost(t)
  host.agents.get('r1').inbox.nextTurn.push({
    id: 'u-t2',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'hello room' }],
  })
  const bare = await host.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(bare.ok, true)
  assert.equal(bare.value.skipped.length, 3)
  assert.equal(bare.value.skipped.every(item => item.reason === 'busy'), true)
})

function mockResolveInMemory(host) {
  const orig = host.rt.resolveAgent
  host.rt.resolveAgent = async (id) => {
    const agent = host.agents.get(id)
    if (agent === undefined) throw Object.assign(new Error(`session ${id} not found`), { code: 'session/not-found' })
    return agent
  }
  return () => { host.rt.resolveAgent = orig }
}

test('force stops a busy member, rotates, and keeps the recoverable queue out of the barrier set', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)

  // b2 is busy: a live turn on its member session.
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })
  // The member also holds queued input; force must not treat the recoverable queue as a barrier.
  host.agents.get('g-b2-1').inbox.nextStep.push({
    id: 'held-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'queued follow-up' }],
  })

  // Non-force rotation skips the busy member.
  const plain = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(plain.ok, true)
  assert.deepEqual(plain.value.switched, [])
  assert.deepEqual(plain.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])

  // stopMemberWork cancels the live turn asynchronously; emulate the cancellation
  // settling the turn before the idle-confirmation poll observes it.
  const origStop = host.rt.stopMemberWork
  let stopCalls = 0
  host.rt.stopMemberWork = async (roomId, botId) => {
    stopCalls += 1
    assert.equal(roomId, 'r1')
    assert.equal(botId, 'b2')
    host.rt.live.delete('g-b2-1')
    return true
  }
  t.after(() => { host.rt.stopMemberWork = origStop })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.equal(stopCalls, 1)
  assert.deepEqual(forced.value.skipped, [])
  assert.equal(forced.value.switched.length, 1)
  assert.equal(forced.value.switched[0].botId, 'b2')
  assert.match(forced.value.switched[0].sessionId, /^fresh-/)
  assert.equal(forced.value.switched[0].previousSessionId, 'g-b2-1')

  // The fresh current part holds no late arrivals from the cancelled turn: the held
  // queue stays in the retired part's inbox and the member cursor anchors at the
  // current room log head, so nothing the dead turn still settles can land in the
  // fresh part.
  const room = host.rt.roomOf('r1')
  const freshId = forced.value.switched[0].sessionId
  assert.equal(room.sessions.b2, freshId)
  assert.equal(host.agents.get(freshId).inbox.nextStep.length, 0, 'fresh part must not inherit the retired inbox')
  assert.equal(host.agents.get('g-b2-1').inbox.nextStep.length, 1, 'retired part keeps its recoverable queue')
  assert.equal(room.seen.b2, room.seq, 'member cursor anchors at the room log head')
  assert.equal(room.cleanFloor.b2, room.seq, 'manual cleanFloor anchors at the room log head')
})

test('force reports stop-unconfirmed when the turn never settles, and stop-failed when the stop call fails', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)

  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })

  // Stop call succeeds but the turn never settles: bounded wait expires -> stop-unconfirmed.
  const origStop = host.rt.stopMemberWork
  host.rt.stopMemberWork = async () => true
  t.after(() => { host.rt.stopMemberWork = origStop })

  const unconfirmed = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(unconfirmed.ok, true)
  assert.deepEqual(unconfirmed.value.switched, [])
  assert.deepEqual(unconfirmed.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-unconfirmed' }])
  assert.equal(host.rt.roomOf('r1').sessions.b2, 'g-b2-1', 'session must not rotate when stop is unconfirmed')

  // Stop call itself fails -> stop-failed.
  host.rt.stopMemberWork = async () => false
  const stopFailed = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(stopFailed.ok, true)
  assert.deepEqual(stopFailed.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-failed' }])
})

test('waitForSessionIdle polls with macrotasks when status is idle but a live turn remains', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)

  const agent = host.agents.get('g-b2-1')
  agent.status = 'idle'
  let whenIdleCalls = 0
  agent.whenIdle = async () => { whenIdleCalls += 1 }
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })

  const origStop = host.rt.stopMemberWork
  host.rt.stopMemberWork = async () => true
  t.after(() => { host.rt.stopMemberWork = origStop })

  let timerFired = false
  const probe = setTimeout(() => { timerFired = true }, 20)
  t.after(() => clearTimeout(probe))
  setTimeout(() => { host.rt.live.delete('g-b2-1') }, 80)

  const started = Date.now()
  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  const elapsed = Date.now() - started

  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.skipped, [])
  assert.equal(forced.value.switched.length, 1)
  assert.equal(forced.value.switched[0].botId, 'b2')
  assert.ok(whenIdleCalls < 10, `expected bounded whenIdle checks after idle confirmation, got ${whenIdleCalls}`)
  assert.equal(timerFired, true, 'a microtask spin would starve this macrotask timer')
  assert.ok(elapsed >= 50, 'idle confirmation must wait on macrotask polls, not resolve in a microtask storm')
  assert.ok(elapsed < 3500, `expected a short poll after the live turn dropped, took ${elapsed}ms`)
})

test('DM new-part force stops a busy chat and rotates; unconfirmed stop is refused without rotating', async (t) => {
  const host = openGroupHost(t)
  const { rt } = host

  // b2's private chat `dm-b2` is busy: a live turn is in flight. A plain manual
  // new-part is refused while the turn runs.
  rt.live.set('dm-b2', { turn: 3, since: Date.now() })
  await assert.rejects(
    rt.recoverNewPart('b2', 'dm-b2', { manual: true, force: false }),
    /finish/,
  )

  // Force path: stopChat cancels the turn; emulate the cancellation settling it
  // before the idle-confirmation poll observes the session.
  const origStop = rt.stopChat
  let stopCalls = 0
  rt.stopChat = async (botId) => {
    stopCalls += 1
    assert.equal(botId, 'b2')
    rt.live.delete('dm-b2')
    return true
  }
  t.after(() => { rt.stopChat = origStop })

  const moved = await rt.recoverNewPart('b2', 'dm-b2', { manual: true, force: true })
  assert.equal(stopCalls, 1)
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.botOf('b2').sessionId, moved.sessionId)
  // The clean part is anchored: the segment records cleanPart for the manual force rotation.
  const segments = rt.botOf('b2').segments ?? []
  assert.equal(segments.at(-1)?.cleanPart, true)

  // Unconfirmed stop: the turn never settles within the bounded window -> refused, no rotation.
  const host2 = openGroupHost(t)
  const rt2 = host2.rt
  rt2.live.set('dm-b2', { turn: 3, since: Date.now() })
  const origStop2 = rt2.stopChat
  rt2.stopChat = async () => true
  t.after(() => { rt2.stopChat = origStop2 })
  await assert.rejects(
    rt2.recoverNewPart('b2', 'dm-b2', { manual: true, force: true }),
    /did not stop in time/,
  )
  assert.equal(rt2.botOf('b2').sessionId, 'dm-b2', 'unconfirmed stop must not rotate the chat')

  // Stop failure surfaces as bot/stop-failed.
  rt2.stopChat = async () => false
  await assert.rejects(
    rt2.recoverNewPart('b2', 'dm-b2', { manual: true, force: true }),
    /could not be stopped/,
  )
})

test('DM force new part rotates an idle chat when the real stopChat returns false', async (t) => {
  const host = openGroupHost(t)
  const { rt } = host
  // FailureCell is shown after turn/end: no live turn, no subagents, agent idle.
  // The real stopChat returns false in that state and must not be stubbed to true.
  const origStop = rt.stopChat
  let stopCalls = 0
  rt.stopChat = async (botId) => {
    stopCalls += 1
    const stopped = await origStop(botId)
    assert.equal(stopped, false)
    return stopped
  }
  t.after(() => { rt.stopChat = origStop })

  const moved = await rt.recoverNewPart('b2', 'dm-b2', { manual: true, force: true })
  assert.equal(stopCalls, 0, 'an idle chat has nothing for stopChat to cancel')
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.botOf('b2').sessionId, moved.sessionId)
  assert.equal(rt.botOf('b2').segments?.at(-1)?.cleanPart, true)
})

test('DM force new part clears a non-idle agent, leftover jobs, and approvals without a live turn', async (t) => {
  const host = openGroupHost(t)
  const { rt, agents } = host
  const agent = agents.get('dm-b2')
  agent.status = 'running'
  let cancelled = 0
  agent.cancel = () => {
    cancelled += 1
    agent.status = 'idle'
  }
  let jobs = [{ id: 'job-1', status: 'running' }]
  const origJobs = rt.runningJobs
  rt.runningJobs = (id) => (id === 'dm-b2' ? jobs.filter(job => job.status === 'running' || job.status === 'stopping') : (origJobs?.(id) ?? []))
  const origStopJobs = rt.stopSessionJobs
  let jobStops = 0
  rt.stopSessionJobs = async (sessionId, reason, options) => {
    jobStops += 1
    assert.equal(sessionId, 'dm-b2')
    const result = await origStopJobs(sessionId, reason, options)
    jobs = []
    return result
  }
  let approvals = true
  const origWaits = rt.waitsForApproval
  rt.waitsForApproval = (id) => (id === 'dm-b2' ? approvals : origWaits?.(id) === true)
  const origCancel = rt.cancelApprovals
  let approvalCancels = 0
  rt.cancelApprovals = (sessionId, turn) => {
    approvalCancels += 1
    assert.equal(sessionId, 'dm-b2')
    approvals = false
    return origCancel?.(sessionId, turn)
  }
  const origStop = rt.stopChat
  const stopResults = []
  rt.stopChat = async (botId) => {
    const stopped = await origStop(botId)
    stopResults.push(stopped)
    return stopped
  }
  t.after(() => {
    rt.runningJobs = origJobs
    rt.stopSessionJobs = origStopJobs
    rt.waitsForApproval = origWaits
    rt.cancelApprovals = origCancel
    rt.stopChat = origStop
  })

  const moved = await rt.recoverNewPart('b2', 'dm-b2', { manual: true, force: true })
  assert.equal(cancelled, 1, 'a non-idle agent with no rt.live entry must be cancelled directly')
  assert.equal(jobStops, 1)
  assert.equal(approvalCancels, 1)
  assert.ok(stopResults.every(stopped => stopped === false), 'stopChat has no live turn to end and must not be stubbed to true')
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.botOf('b2').sessionId, moved.sessionId)
})

test('DM force new part refuses when leftover jobs survive the private stop', async (t) => {
  const host = openGroupHost(t)
  const { rt } = host
  const origJobs = rt.runningJobs
  rt.runningJobs = (id) => (id === 'dm-b2' ? [{ id: 'job-1', status: 'running' }] : (origJobs?.(id) ?? []))
  t.after(() => { rt.runningJobs = origJobs })
  const origStop = rt.stopChat
  rt.stopChat = async (botId) => origStop(botId)
  t.after(() => { rt.stopChat = origStop })

  await assert.rejects(
    rt.recoverNewPart('b2', 'dm-b2', { manual: true, force: true }),
    (error) => error?.code === 'bot/stop-unconfirmed',
  )
  assert.equal(rt.botOf('b2').sessionId, 'dm-b2', 'surviving live work must not rotate the chat')
})

test('force new part rotates an idle group member that only has queued input', async (t) => {
  const host = openGroupHost(t)
  const { rt, agents } = host
  const agent = agents.get('g-b2-1')
  agent.inbox.nextStep.push({
    id: 'held-1',
    role: 'user',
    source: { kind: 'user' },
    content: [{ type: 'text', text: 'queued follow-up' }],
  })
  assert.equal(rt.isRoomMemberSelfActive('r1', 'b2'), false)
  const origStop = rt.stopMemberWork
  let stopCalls = 0
  rt.stopMemberWork = async (...args) => {
    stopCalls += 1
    return origStop(...args)
  }
  t.after(() => { rt.stopMemberWork = origStop })

  const moved = await rt.recoverNewPart('b2', 'g-b2-1', { manual: true, force: true })
  assert.equal(stopCalls, 0, 'queued input alone is not a running turn for stopMemberWork')
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.roomOf('r1').sessions.b2, moved.sessionId)
  assert.equal(rt.roomOf('r1').segments.b2.at(-1)?.cleanPart, true)
})

test('recoverNewPart manual clean survives a room-level barrier and still aborts on the member own turn', async (t) => {
  const host = openGroupHost(t)
  const { rt, archived } = host
  rt.roomInbox.set('r1', [{ text: 'queued room post' }])
  t.after(() => rt.roomInbox.delete('r1'))
  assert.equal(rt.isRoomMemberActive('r1', 'b2'), true, 'queued room input is a room-level barrier')
  assert.equal(rt.isRoomMemberSelfActive('r1', 'b2'), false)

  const moved = await rt.recoverNewPart('b2', 'g-b2-1', { manual: true, clean: true })
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.roomOf('r1').sessions.b2, moved.sessionId)
  assert.equal(archived.includes(moved.sessionId), false, 'the fresh part must stay current across a room-level barrier')
  assert.ok(archived.includes('g-b2-1'))

  const host2 = openGroupHost(t)
  const origCreate = host2.ctx.sessionController.create
  let createdFreshId
  host2.ctx.sessionController.create = async (req) => {
    const out = await origCreate(req)
    createdFreshId = out.sessionId
    host2.rt.live.set('g-b2-1', { turn: 9, since: Date.now() })
    return out
  }
  t.after(() => {
    host2.ctx.sessionController.create = origCreate
    host2.rt.live.delete('g-b2-1')
  })
  await assert.rejects(
    host2.rt.recoverNewPart('b2', 'g-b2-1', { manual: true, clean: true }),
    /Could not start a new part right now/,
  )
  assert.equal(host2.rt.roomOf('r1').sessions.b2, 'g-b2-1', 'the member own turn must keep the original session')
  assert.ok(host2.archived.includes(createdFreshId), 'the unused fresh part must be archived')
})

test('force stops a member that is mid-turn without any room activity flags', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  // The member's own room flags are clear: no live turn, no queued post, no open
  // delegation. Only the DSH agent itself is still running. Real stopMemberWork
  // does not read agent.status, returns false, and never calls cancel.
  agent.status = 'running'
  let cancelled = 0
  agent.cancel = ({ kind } = {}) => {
    cancelled += 1
    assert.equal(kind, 'user')
    agent.status = 'idle'
  }
  assert.equal(host.rt.isRoomMemberSelfActive('r1', 'b2'), false)

  const origStop = host.rt.stopMemberWork
  const stopResults = []
  host.rt.stopMemberWork = async (...args) => {
    const stopped = await origStop(...args)
    stopResults.push(stopped)
    return stopped
  }
  const origJobs = host.rt.stopSessionJobs
  let forcedJobStops = 0
  host.rt.stopSessionJobs = async (sessionId, reason, options) => {
    if (reason === 'forced new part') forcedJobStops += 1
    return origJobs?.(sessionId, reason, options)
  }
  const origApprovals = host.rt.cancelApprovals
  let approvalCancels = 0
  host.rt.cancelApprovals = (sessionId, turn) => {
    if (sessionId === 'g-b2-1') approvalCancels += 1
    return origApprovals?.(sessionId, turn)
  }
  t.after(() => {
    host.rt.stopMemberWork = origStop
    host.rt.stopSessionJobs = origJobs
    host.rt.cancelApprovals = origApprovals
  })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.deepEqual(stopResults, [false], 'real stopMemberWork has no rt.live turn and returns false')
  assert.equal(cancelled, 1, 'a running agent with no rt.live entry must be cancelled directly')
  assert.equal(forcedJobStops, 1, 'leftover jobs are cleared even though stopMemberWork returned false')
  assert.equal(approvalCancels, 1, 'leftover approvals are cleared with the running agent')
  assert.deepEqual(forced.value.skipped, [])
  assert.equal(forced.value.switched.length, 1)
  assert.equal(forced.value.switched[0].botId, 'b2')
  assert.match(forced.value.switched[0].sessionId, /^fresh-/)
})

test('force does not sweep jobs or approvals of a newer turn after stopMemberWork returns', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  agent.status = 'running'
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })

  const origStop = host.rt.stopMemberWork
  const origJobs = host.rt.stopSessionJobs
  const origApprovals = host.rt.cancelApprovals
  const forcedJobStops = []
  const unscopedApprovalCancels = []
  host.rt.stopMemberWork = async () => {
    host.rt.live.delete('g-b2-1')
    agent.status = 'idle'
    return true
  }
  host.rt.stopSessionJobs = async (sessionId, reason, options) => {
    if (reason === 'forced new part') forcedJobStops.push({ sessionId, options })
    return origJobs?.(sessionId, reason, options)
  }
  host.rt.cancelApprovals = (sessionId, extra) => {
    if (sessionId === 'g-b2-1' && extra === undefined) unscopedApprovalCancels.push(true)
    return origApprovals?.(sessionId, extra)
  }
  t.after(() => {
    host.rt.stopMemberWork = origStop
    host.rt.stopSessionJobs = origJobs
    host.rt.cancelApprovals = origApprovals
  })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.deepEqual(forcedJobStops, [], 'a successful scoped stop must not sweep the whole session again')
  assert.equal(unscopedApprovalCancels.length, 0, 'a successful scoped stop must not unscoped-cancel approvals')
  assert.equal(forced.ok, true)
  assert.equal(forced.value.switched.length, 1)
  assert.equal(forced.value.switched[0].botId, 'b2')
})

test('force does not sweep leftovers when stopMemberWork fails closed on a live turn', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  agent.status = 'running'

  const origJobs = host.rt.stopSessionJobs
  const origApprovals = host.rt.cancelApprovals
  const forcedJobStops = []
  host.rt.stopMemberWork = async () => {
    host.rt.live.set('g-b2-1', { turn: 8, since: Date.now() })
    agent.status = 'running'
    return false
  }
  host.rt.stopSessionJobs = async (sessionId, reason, options) => {
    if (reason === 'forced new part') forcedJobStops.push({ sessionId, options })
    return origJobs?.(sessionId, reason, options)
  }
  host.rt.cancelApprovals = (sessionId, extra) => origApprovals?.(sessionId, extra)
  t.after(() => {
    host.rt.stopSessionJobs = origJobs
    host.rt.cancelApprovals = origApprovals
  })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.deepEqual(forcedJobStops, [], 'stop-failed must not cancel the live turn\'s jobs first')
  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.switched, [])
  assert.deepEqual(forced.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-failed' }])
  assert.equal(host.rt.roomOf('r1').sessions.b2, 'g-b2-1')
})

test('force new part does not park the group goal when stopping one member', async (t) => {
  const team = baseTeam()
  team.rooms.r1.goal = {
    id: 'goal-1',
    revision: 1,
    status: 'active',
    title: 'Ship it',
    objective: 'Ship',
    acceptance: 'done',
    stages: [],
    current: 0,
    nudges: 0,
  }
  const host = openGroupHost(t, team)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  agent.status = 'running'
  agent.cancel = ({ kind } = {}) => {
    assert.equal(kind, 'user')
    agent.status = 'idle'
  }

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.equal(forced.value.switched.length, 1)
  assert.notEqual(host.rt.roomOf('r1').goal.idle, true, 'rotating one failed member must not idle the group goal')
})

test('stopMemberWork still parks the group goal on a direct member stop', async (t) => {
  const team = baseTeam()
  team.rooms.r1.goal = {
    id: 'goal-1',
    revision: 1,
    status: 'active',
    title: 'Ship it',
    objective: 'Ship',
    acceptance: 'done',
    stages: [],
    current: 0,
    nudges: 0,
  }
  const host = openGroupHost(t, team)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  agent.status = 'running'
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })
  agent.cancel = () => {
    agent.status = 'idle'
    host.rt.live.delete('g-b2-1')
  }

  assert.equal(await host.rt.stopMemberWork('r1', 'b2'), true)
  assert.equal(host.rt.roomOf('r1').goal.idle, true, 'an explicit member stop still parks the active goal')
})

test('recoverNewPart force cancels a running group member when real stopMemberWork returns false', async (t) => {
  const host = openGroupHost(t)
  const { rt, agents } = host
  const agent = agents.get('g-b2-1')
  agent.status = 'running'
  let cancelled = 0
  agent.cancel = ({ kind } = {}) => {
    cancelled += 1
    assert.equal(kind, 'user')
    agent.status = 'idle'
  }
  const origStop = rt.stopMemberWork
  const stopResults = []
  rt.stopMemberWork = async (...args) => {
    const stopped = await origStop(...args)
    stopResults.push(stopped)
    return stopped
  }
  t.after(() => { rt.stopMemberWork = origStop })

  const moved = await rt.recoverNewPart('b2', 'g-b2-1', { manual: true, force: true })
  assert.deepEqual(stopResults, [false])
  assert.equal(cancelled, 1)
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.roomOf('r1').sessions.b2, moved.sessionId)
  assert.equal(agent.status, 'idle')
})

test('force does not report stop-failed when the member turn ends during stopMemberWork load', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  agent.status = 'running'
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })

  const origStop = host.rt.stopMemberWork
  const origLoad = host.rt.load.bind(host.rt)
  const stopResults = []
  host.rt.stopMemberWork = async (...args) => {
    const previous = host.rt.load
    host.rt.load = async () => {
      const loaded = await origLoad()
      // The in-flight turn ends in the await before stopMemberWork snapshots rt.live.
      host.rt.live.delete('g-b2-1')
      agent.status = 'idle'
      return loaded
    }
    try {
      const stopped = await origStop(...args)
      stopResults.push(stopped)
      return stopped
    } finally {
      host.rt.load = previous
    }
  }
  t.after(() => { host.rt.stopMemberWork = origStop })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.deepEqual(stopResults, [false], 'a turn that ends during load is not a failed stop')
  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.skipped, [])
  assert.equal(forced.value.switched.length, 1)
  assert.equal(forced.value.switched[0].botId, 'b2')
  assert.match(forced.value.switched[0].sessionId, /^fresh-/)
})

test('DM force new part does not report stop-failed when the turn ends during stopChat load', async (t) => {
  const host = openGroupHost(t)
  const { rt, agents } = host
  const agent = agents.get('dm-b2')
  agent.status = 'running'
  rt.live.set('dm-b2', { turn: 3, since: Date.now() })
  const origStop = rt.stopChat
  const origLoad = rt.load.bind(rt)
  const stopResults = []
  rt.stopChat = async (botId) => {
    const previous = rt.load
    rt.load = async () => {
      const loaded = await origLoad()
      rt.live.delete('dm-b2')
      agent.status = 'idle'
      return loaded
    }
    try {
      const stopped = await origStop(botId)
      stopResults.push(stopped)
      return stopped
    } finally {
      rt.load = previous
    }
  }
  t.after(() => { rt.stopChat = origStop })

  const moved = await rt.recoverNewPart('b2', 'dm-b2', { manual: true, force: true })
  assert.deepEqual(stopResults, [false])
  assert.match(moved.sessionId, /^fresh-/)
  assert.equal(rt.botOf('b2').sessionId, moved.sessionId)
})

test('force reports stop-failed when stopMemberWork throws, even if the member looks idle afterwards', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const agent = host.agents.get('g-b2-1')
  agent.status = 'running'
  let cancelled = 0
  agent.cancel = () => { cancelled += 1 }
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })
  host.rt.stopMemberWork = async () => {
    host.rt.live.delete('g-b2-1')
    agent.status = 'idle'
    throw new Error('stop exploded')
  }

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.switched, [])
  assert.deepEqual(forced.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-failed' }])
  assert.equal(cancelled, 0, 'a thrown stop is not treated as an already-idle false result')
  assert.equal(host.rt.roomOf('r1').sessions.b2, 'g-b2-1')
})

test('group force new part reports stop-unconfirmed when live work survives the member stop', async (t) => {
  const host = openGroupHost(t)
  const { rt } = host
  const origJobs = rt.runningJobs
  rt.runningJobs = (id) => (id === 'g-b2-1' ? [{ id: 'job-1', status: 'running' }] : (origJobs?.(id) ?? []))
  t.after(() => { rt.runningJobs = origJobs })
  const origStop = rt.stopMemberWork
  rt.stopMemberWork = async () => true
  t.after(() => { rt.stopMemberWork = origStop })

  await assert.rejects(
    rt.recoverNewPart('b2', 'g-b2-1', { manual: true, force: true }),
    (error) => error?.code === 'bot/stop-unconfirmed',
  )
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1', 'surviving live work must not rotate the member')

  const host2 = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host2)
  t.after(restoreResolve)
  const origJobs2 = host2.rt.runningJobs
  host2.rt.runningJobs = (id) => (id === 'g-b2-1' ? [{ id: 'job-1', status: 'running' }] : (origJobs2?.(id) ?? []))
  t.after(() => { host2.rt.runningJobs = origJobs2 })
  const origStop2 = host2.rt.stopMemberWork
  host2.rt.stopMemberWork = async () => true
  t.after(() => { host2.rt.stopMemberWork = origStop2 })

  const forced = await host2.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.switched, [])
  assert.deepEqual(forced.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-unconfirmed' }])
  assert.equal(host2.rt.roomOf('r1').sessions.b2, 'g-b2-1')
})

test('force stops a member carrying live jobs even when its room activity flags are clear', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  // A background job is live activity the member-level room check does not read:
  // only the wider force trigger catches it before the fresh part is made.
  const origJobs = host.rt.runningJobs
  host.rt.runningJobs = id => (id === 'g-b2-1' ? ['job-1'] : [])
  t.after(() => { host.rt.runningJobs = origJobs })
  assert.equal(host.rt.isRoomMemberSelfActive('r1', 'b2'), false)

  const origStop = host.rt.stopMemberWork
  let stopCalls = 0
  host.rt.stopMemberWork = async () => {
    stopCalls += 1
    host.rt.runningJobs = () => []
    return true
  }
  t.after(() => { host.rt.stopMemberWork = origStop })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.equal(stopCalls, 1, 'live background work must be stopped before rotating')
  assert.deepEqual(forced.value.skipped, [])
  assert.equal(forced.value.switched.length, 1)
  assert.equal(forced.value.switched[0].botId, 'b2')
})

test('force refuses when a room-level barrier appears while the member is stopping', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  host.rt.live.set('g-b2-1', { turn: 7, since: Date.now() })

  const origStop = host.rt.stopMemberWork
  host.rt.stopMemberWork = async () => {
    host.rt.live.delete('g-b2-1')
    // A user post lands in the room while the stop is settling: the forced
    // rotation must re-check room coordination and refuse instead of tearing it.
    host.rt.roomInbox.set('r1', [{ text: 'late post' }])
    return true
  }
  t.after(() => {
    host.rt.stopMemberWork = origStop
    host.rt.roomInbox.delete('r1')
  })

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, false)
  assert.equal(forced.error.code, 'bot/room-busy')
  assert.equal(host.rt.roomOf('r1').sessions.b2, 'g-b2-1', 'a late room post must not be rotated over')
})

test('force fails closed when the coordination database cannot be read', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  mkdirSync(join(host.home, 'coordination.sqlite'), { recursive: true })
  t.after(() => rmSync(join(host.home, 'coordination.sqlite'), { recursive: true, force: true }))

  const forced = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.switched, [])
  // The member reads as active because the state cannot be verified, and the stop
  // itself cannot be confirmed without the DB: fail closed either way, never rotate.
  assert.deepEqual(forced.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-failed' }])
  assert.equal(host.rt.roomOf('r1').sessions.b2, 'g-b2-1', 'unverifiable coordination state must not rotate')
})

test('force reports stop-failed for an unresolved busy member instead of throwing', async (t) => {
  const { home, agents, rt } = openGroupHost(t)
  agents.delete('g-b2-1')
  mkdirSync(join(home, 'coordination.sqlite'), { recursive: true })
  t.after(() => rmSync(join(home, 'coordination.sqlite'), { recursive: true, force: true }))

  const forced = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(forced.ok, true)
  assert.deepEqual(forced.value.switched, [])
  assert.deepEqual(forced.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-failed' }])
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')
})

test('targeted new-part survives a room-level barrier mid-switch but aborts on the member own activity', async (t) => {
  const host = openGroupHost(t)
  const restoreResolve = mockResolveInMemory(host)
  t.after(restoreResolve)
  const origCreate = host.ctx.sessionController.create
  host.ctx.sessionController.create = async (req) => {
    const out = await origCreate(req)
    // Room-level post appears while the fresh part is being created: a targeted
    // single-member rotation does not read it as the member's own activity.
    host.rt.roomInbox.set('r1', [{ text: 'room post' }])
    return out
  }
  t.after(() => {
    host.ctx.sessionController.create = origCreate
    host.rt.roomInbox.delete('r1')
  })
  const targeted = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(targeted.ok, true)
  assert.deepEqual(targeted.value.skipped, [])
  assert.equal(targeted.value.switched.length, 1)
  assert.equal(targeted.value.switched[0].botId, 'b2')

  // The same mid-switch race with the member's own live turn must abort: a slot
  // or turn claimed while the fresh part is created never lands in a torn part.
  const host2 = openGroupHost(t)
  const restore2 = mockResolveInMemory(host2)
  t.after(restore2)
  const origCreate2 = host2.ctx.sessionController.create
  let createdFreshId
  host2.ctx.sessionController.create = async (req) => {
    const out = await origCreate2(req)
    createdFreshId = out.sessionId
    host2.rt.live.set('g-b2-1', { turn: 9, since: Date.now() })
    return out
  }
  t.after(() => {
    host2.ctx.sessionController.create = origCreate2
    host2.rt.live.delete('g-b2-1')
  })
  const aborted = await host2.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(aborted.ok, true)
  assert.deepEqual(aborted.value.switched, [])
  assert.deepEqual(aborted.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
  assert.equal(host2.rt.roomOf('r1').sessions.b2, 'g-b2-1', 'aborted targeted switch must keep the original session')
  assert.ok(host2.archived.includes(createdFreshId), 'unused fresh part from the aborted targeted switch must be archived')
})

test('corrupt/missing group session recovery keeps team/vault ownership, blocks Classic restore, retries archive, and fails closed on SQLite open failure', async (t) => {
  const { home, ctx, rt, archived } = openGroupHost(t)
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      const err = new Error('corrupt session log')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve(id)
  }
  let failArchiveOnce = true
  const origArchive = ctx.workspaceRegistry.archiveSession
  ctx.workspaceRegistry.archiveSession = async (id, opts) => {
    if (id === 'g-b2-1' && failArchiveOnce) {
      failArchiveOnce = false
      throw new Error('transient archive busy')
    }
    return origArchive(id, opts)
  }

  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(res.ok, true)
  assert.equal(res.value.switched[0].botId, 'b2')
  assert.equal(res.value.switched[0].recovered, true)

  // 1. Old corrupt session stays owned by team & group vault, recorded in room.segments, and never leaks into Classic archived-list/unarchive.
  assert.equal(rt.isTeamSession('g-b2-1'), true, 'retired corrupt session must stay a team session')
  assert.ok(rt.groupVaultMask('g-b2-1') !== undefined, 'retired corrupt session must keep groupVaultMask')
  assert.ok(rt.roomOf('r1').segments.b2.some(seg => seg.sessionId === 'g-b2-1' && seg.corrupt === true))
  assert.equal(rt.state.switching['g-b2-1']?.archiveOnly, true, 'transient archive failure must retain retryable switching record')

  // 2. Retrying heldBack archives g-b2-1 and clears switching record, while Classic restore stays blocked.
  archived.push('classic-1')
  await rt.heldBack()
  assert.ok(archived.includes('g-b2-1'), 'heldBack must retry and archive retired corrupt session')
  assert.equal(rt.state.switching['g-b2-1'], undefined)
  const archivedList = await rt.channelCall('engine-archived-list', {})
  assert.equal(archivedList.ok, true)
  assert.equal(archivedList.value.sessions.some(item => item.id === 'classic-1'), true, 'real archived Classic session must be listed')
  assert.equal(archivedList.value.sessions.some(item => item.id === 'g-b2-1'), false, 'retired group segment must never appear in Classic archived-list')
  const unarchiveAttempt = await rt.channelCall('engine-archived-unarchive', { sessionId: 'g-b2-1' })
  assert.equal(unarchiveAttempt.ok, false)
  assert.match(unarchiveAttempt.error.message, /cannot be restored into Classic mode/)

  // 3. Real SQLite open failure (`coordination.sqlite` is an unopenable directory) fails CLOSED.
  mkdirSync(join(home, 'coordination.sqlite'), { recursive: true })
  const openFailRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(openFailRes.ok, true)
  assert.deepEqual(openFailRes.value.switched, [])
  assert.deepEqual(openFailRes.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'busy' }])

  // 4. Member removed mid-resolve is reported in skipped (never silently omitted).
  rmSync(join(home, 'coordination.sqlite'), { recursive: true, force: true })
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b1-1') {
      rt.roomOf('r1').members = rt.roomOf('r1').members.filter(m => m !== 'b1')
    }
    return origResolve(id)
  }
  const goneRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  assert.equal(goneRes.ok, true)
  assert.deepEqual(goneRes.value.switched, [])
  assert.deepEqual(goneRes.value.skipped, [{ botId: 'b1', name: 'Chief', reason: 'failed' }])
})

test('group-new-part enforces read-only window and input validation, and recoverNewPart accepts idle group member sessions', async (t) => {
  const { rt, agents } = openGroupHost(t)

  // Invalid inputs fail cleanly with structured error codes.
  assert.equal((await rt.channelCall('group-new-part', { roomId: '' })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'no-such-room' })).error.code, 'bot/not-found')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'r1', botIds: [] })).error.code, 'bot/invalid')
  assert.equal((await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['unknown-bot'] })).error.code, 'bot/invalid')

  // Direct recoverNewPart with manual+clean also supports a group member's current session when idle.
  const direct = await rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true })
  assert.match(direct.sessionId, /^fresh-/)
  assert.equal(rt.roomOf('r1').sessions.b1, direct.sessionId)
  assert.equal(rt.roomOf('r1').seen.b1, 12)

  // Direct recoverNewPart rejects busy group member.
  agents.get('g-b2-1').status = 'running'
  await assert.rejects(rt.recoverNewPart('b2', 'g-b2-1', { manual: true, clean: true }), /Wait for the current turn to finish/)

  // Read-only window refuses group-new-part at the channel registry boundary.
  rt.readOnly = () => 'The team is open elsewhere'
  const ro = await rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(ro.ok, false)
  assert.equal(ro.error.code, 'bot/read-only')
})

test('force new-part recovers a lost or corrupt group member session even when member self-activity was active', async (t) => {
  const { ctx, rt, archived } = openGroupHost(t)
  const origResolve = ctx.sessionController.resolveAgent
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      const err = new Error('corrupt session log')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve(id)
  }
  let selfActive = true
  const origSelfActive = rt.isRoomMemberSelfActive
  rt.isRoomMemberSelfActive = (roomId, botId) => (roomId === 'r1' && botId === 'b2' ? selfActive : origSelfActive(roomId, botId))
  const origStop = rt.stopMemberWork
  let stopCalls = 0
  rt.stopMemberWork = async (roomId, botId, opts) => {
    stopCalls += 1
    assert.deepEqual(opts, { parkGoal: false })
    if (roomId === 'r1' && botId === 'b2') {
      selfActive = false
      return true
    }
    return origStop(roomId, botId, opts)
  }
  t.after(() => {
    rt.isRoomMemberSelfActive = origSelfActive
    rt.stopMemberWork = origStop
  })

  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(res.ok, true)
  assert.equal(stopCalls, 1)
  assert.equal(res.value.switched.length, 1)
  assert.equal(res.value.switched[0].botId, 'b2')
  assert.equal(res.value.switched[0].recovered, true)
  assert.deepEqual(res.value.skipped, [])
  assert.equal(rt.roomOf('r1').sessions.b2, undefined)
  assert.ok(rt.roomOf('r1').segments.b2.some(seg => seg.sessionId === 'g-b2-1' && seg.corrupt === true))
  assert.ok(archived.includes('g-b2-1'))
})

test('force group-new-part post-stop recheck reports bot/room-busy and stop-unconfirmed accurately', async (t) => {
  const host1 = openGroupHost(t)
  const restore1 = mockResolveInMemory(host1)
  t.after(restore1)
  let roomBusy = false
  let selfActive1 = true
  host1.rt.isRoomBusy = () => roomBusy
  host1.rt.isRoomMemberSelfActive = (_roomId, botId) => botId === 'b2' && selfActive1
  host1.rt.stopMemberWork = async () => {
    selfActive1 = false
    roomBusy = true
    return true
  }
  const busyRoomRes = await host1.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(busyRoomRes.ok, false)
  assert.equal(busyRoomRes.error.code, 'bot/room-busy')

  const host2 = openGroupHost(t)
  const restore2 = mockResolveInMemory(host2)
  t.after(restore2)
  host2.rt.isRoomBusy = () => false
  host2.rt.isRoomMemberSelfActive = (_roomId, botId) => botId === 'b2'
  host2.rt.stopMemberWork = async () => true
  const unconfirmedRes = await host2.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(unconfirmedRes.ok, true)
  assert.deepEqual(unconfirmedRes.value.switched, [])
  assert.deepEqual(unconfirmedRes.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-unconfirmed' }])

  // When needsForceStop is false (idle member), room coordination or round.starting beginning
  // during resolveAgent must still reject with bot/room-busy rather than rotating or misreporting stop-unconfirmed.
  const host3 = openGroupHost(t)
  const restore3 = mockResolveInMemory(host3)
  t.after(restore3)
  let roomBusy3 = false
  let stopCalls3 = 0
  host3.rt.isRoomBusy = () => roomBusy3
  host3.rt.isRoomMemberSelfActive = () => false
  host3.rt.stopMemberWork = async () => { stopCalls3 += 1; return true }
  const origResolve3 = host3.rt.resolveAgent
  host3.rt.resolveAgent = async (sid) => {
    const ag = await origResolve3(sid)
    if (sid === 'g-b2-1') roomBusy3 = true
    return ag
  }
  const idleRoomBusyRes = await host3.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(idleRoomBusyRes.ok, false)
  assert.equal(idleRoomBusyRes.error.code, 'bot/room-busy')
  assert.equal(stopCalls3, 0, 'idle member must not invoke stopMemberWork')
  assert.equal(host3.rt.roomOf('r1').sessions.b2, 'g-b2-1', 'session must not rotate while group coordinates')

  const host4 = openGroupHost(t)
  const restore4 = mockResolveInMemory(host4)
  t.after(restore4)
  host4.rt.isRoomBusy = () => false
  host4.rt.isRoomMemberSelfActive = () => false
  const origResolve4 = host4.rt.resolveAgent
  host4.rt.resolveAgent = async (sid) => {
    const ag = await origResolve4(sid)
    if (sid === 'g-b2-1') host4.rt.roomProgress.set('round-starting', { roomId: 'r1', starting: true })
    return ag
  }
  const startingRes = await host4.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(startingRes.ok, false)
  assert.equal(startingRes.error.code, 'bot/room-busy', 'isRoomStarting on force path must report bot/room-busy, not stop-unconfirmed')
})

test('group-new-part refuses to retire a healthy group session on loose corrupt/missing text or cross-session corrupt code', async (t) => {
  const { ctx, rt, archived } = openGroupHost(t)
  const origResolve = ctx.sessionController.resolveAgent
  let eventsCalls = 0
  ctx.sessionController.events = async ({ address }) => {
    assert.equal(address.sessionId, 'g-b2-1')
    eventsCalls += 1
    return { cursor: 1, records: [], hasMore: false }
  }

  const cases = [
    new Error('startup plugin threw SessionFormatError while booting'),
    new Error('Session backend not found'),
    Object.assign(new Error('stored session "s-other" is corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION', sessionId: 's-other' }),
  ]

  for (const injected of cases) {
    ctx.sessionController.resolveAgent = async (id) => {
      if (id === 'g-b2-1') throw injected
      return origResolve(id)
    }
    const beforeCalls = eventsCalls
    const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
    assert.equal(res.ok, true)
    assert.deepEqual(res.value.switched, [], `must not retire healthy g-b2-1 for: ${injected.message}`)
    assert.deepEqual(res.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'failed' }])
    assert.equal(eventsCalls, beforeCalls + 1, `must passively verify g-b2-1 for: ${injected.message}`)
    assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')
    assert.equal(archived.includes('g-b2-1'), false)
    assert.equal((rt.roomOf('r1').segments?.b2 ?? []).some(seg => seg.sessionId === 'g-b2-1'), false)
  }

  // P1-2: A readable group session that is temporarily in workspaceRegistry.archivedSessionIds
  // (e.g. during startup unarchive) must still run the passive probe and refuse retirement as missing.
  archived.push('g-b2-1')
  ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      throw Object.assign(new Error('session "g-b2-1" is no longer resumable'), { code: 'session/not-found', archived: true })
    }
    return origResolve(id)
  }
  const beforeArchivedCalls = eventsCalls
  const archivedRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(archivedRes.ok, true)
  assert.deepEqual(archivedRes.value.switched, [], 'readable archived group session must not be retired as missing')
  assert.deepEqual(archivedRes.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'failed' }])
  assert.equal(eventsCalls, beforeArchivedCalls + 1, 'archived group session must run passive events probe')
  assert.equal(rt.roomOf('r1').sessions.b2, 'g-b2-1')
  assert.equal((rt.roomOf('r1').segments?.b2 ?? []).some(seg => seg.sessionId === 'g-b2-1'), false)
})

test('group-new-part (live-session moveOn, sessionless, missing-session) and contentBlocked switch exclude pre-reset logged seq 3 while preserving deferred seq 2 across restart', async (t) => {
  const imgDeferred = { attachmentId: 'att-img-np-2', mimeType: 'image/png', name: 'np-deferred.png' }
  const team = baseTeam({
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
      b3: { id: 'b3', sessionId: 'dm-b3', name: 'Reviewer', role: 'QA', instructions: '', createdAt: 1 },
      b4: {
        id: 'b4',
        sessionId: 'dm-b4',
        name: 'Scout',
        role: 'Ops',
        instructions: '',
        createdAt: 1,
        failures: { 'g-b4-1': { code: 'INPUT_CONTENT_BLOCKED', consecutive: 1 } },
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'DeferredGapNewPart',
        named: true,
        members: ['b1', 'b2', 'b3', 'b4'],
        admin: 'b1',
        mode: 'admin',
        seq: 3,
        log: [
          { seq: 1, who: 'User', text: '@Chief pre-reset opener 1' },
          { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-LOGGED-REPLY-3' },
        ],
        // b1: live session (moveOn manualClean); b2: sessionless; b3: missing session; b4: live session (contentBlocked).
        sessions: { b1: 'g-b1-1', b3: 'g-b3-missing', b4: 'g-b4-1' },
        segments: {},
        seen: { b1: 1 },
      },
    },
  })

  const { home, ctx, rt, agents } = openGroupHost(t, team, {
    beforeApply(dir) {
      const ledgerDir = join(dir, 'ledger')
      mkdirSync(ledgerDir, { recursive: true })
      const now = Date.now()
      const lines = [
        { seq: 1, who: 'User', text: '@Chief pre-reset opener 1', rpcId: 'rpc-np-1', messageId: 'msg-np-1', dispatch: 'pending', time: now },
        { event: 'dispatched', targetSeq: 1, all: true, time: now + 2 },
        { seq: 2, who: 'User', text: '@Chief DEFERRED-PENDING-SEQ-2', images: [imgDeferred], rpcId: 'rpc-np-2', messageId: 'msg-np-2', dispatch: 'pending', time: now + 5 },
        { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-LOGGED-REPLY-3', time: now + 10 },
      ]
      writeFileSync(join(ledgerDir, 'group-r1.jsonl'), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
    },
  })

  // Remove b3's agent so b3 exercises the missing-session retirement path in recoverGroupNewPart.
  agents.delete('g-b3-missing')
  ctx.sessionController.events = async ({ address }) => {
    if (address.sessionId === 'g-b3-missing') {
      throw Object.assign(new Error('session missing'), { code: 'session/not-found' })
    }
    return { cursor: 1, records: [], hasMore: false }
  }

  const delivered = []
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
    setImmediate(() => rt.roomWaiters.get(args.exchangeId)?.resolve('ok'))
    return { ok: true }
  }

  const room = rt.roomOf('r1')
  rt.ensureRoomLog(room)
  assert.deepEqual(rt.roomCursorSnapshot(room), { watermark: 3, gaps: [2] })

  // 1. Run `/new-part` for b1 (live session), b2 (sessionless), and b3 (missing session).
  const res = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1', 'b2', 'b3'] })
  assert.equal(res.ok, true)
  assert.deepEqual(res.value.skipped, [])
  assert.equal(res.value.switched.length, 3)

  for (const botId of ['b1', 'b2', 'b3']) {
    assert.equal(room.seen[botId], 3, `${botId} room.seen must anchor at logged seq 3`)
    assert.deepEqual(room.seenGaps?.[botId], [2], `${botId} room.seenGaps must preserve withheld seq 2`)
    assert.equal(room.cleanFloor?.[botId], 3, `${botId} room.cleanFloor must anchor at logged seq 3`)
    assert.deepEqual(room.cleanFloorGaps?.[botId], [2], `${botId} room.cleanFloorGaps must preserve withheld seq 2`)
  }

  // 2. Run `contentBlocked` clean switch for b4 (`moveOn` with contentBlocked: true).
  const blockedRes = await rt.recoverNewPart('b4', 'g-b4-1')
  assert.match(blockedRes.sessionId, /^fresh-/)
  assert.equal(room.seen.b4, 3, 'contentBlocked switch must anchor room.seen at logged seq 3')
  assert.deepEqual(room.seenGaps?.b4, [2], 'contentBlocked switch must preserve withheld seq 2 in room.seenGaps')

  // Verify persistence in state.json AND that channel room view strips internal cursor/gap fields.
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.seen.b1, 3)
  assert.deepEqual(persisted.rooms.r1.seenGaps.b1, [2])
  assert.equal(persisted.rooms.r1.cleanFloor.b2, 3)
  assert.deepEqual(persisted.rooms.r1.cleanFloorGaps.b2, [2])
  assert.equal(persisted.rooms.r1.seen.b4, 3)
  assert.deepEqual(persisted.rooms.r1.seenGaps.b4, [2])

  const stateRes = await rt.channelCall('state', {})
  assert.equal(stateRes.ok, true)
  const roomView = stateRes.value.rooms.find(entry => entry.id === 'r1')
  assert.ok(roomView, 'room view must include r1')
  assert.equal('seen' in roomView, false, 'room view must omit internal seen')
  assert.equal('seenGaps' in roomView, false, 'room view must omit internal seenGaps')
  assert.equal('cleanFloor' in roomView, false, 'room view must omit internal cleanFloor')
  assert.equal('cleanFloorGaps' in roomView, false, 'room view must omit internal cleanFloorGaps')

  // Calling `/new-part` again for sessionless b2 while seq 2 is STILL withheld reports alreadyClean.
  const repeatClean = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(repeatClean.ok, true)
  assert.deepEqual(repeatClean.value.switched, [])
  assert.deepEqual(repeatClean.value.alreadyClean, [{ botId: 'b2', name: 'Writer' }])
  assert.deepEqual(room.seenGaps?.b2, [2])

  // Verify fault retireGroupSession clears seen + seenGaps while preserving cleanFloor + cleanFloorGaps.
  rt.retireGroupSession(room, 'b1')
  assert.equal(room.seen.b1, undefined)
  assert.equal(room.seenGaps?.b1, undefined)
  assert.equal(room.cleanFloor?.b1, 3)
  assert.deepEqual(room.cleanFloorGaps?.b1, [2])
  await rt.save()

  const waitUntil = async (fn, label) => {
    const end = Date.now() + 5000
    while (Date.now() < end) {
      if (fn()) return
      await new Promise(r => setTimeout(r, 15))
    }
    assert.fail(`timed out waiting for ${label}`)
  }

  // 3. Recover deferred seq 2 for b1 (whose live session underwent /new-part + fault retireGroupSession,
  //    leaving only cleanFloor=3 + cleanFloorGaps=[2]): b1 must receive seq 2 without replaying seq 3.
  const book = 'group-r1'
  const openedSeq2 = await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(openedSeq2, 1, 'isolated deferred seq 2 must open in its own round')
  await waitUntil(
    () => delivered.length >= 1
      && !rt.roomActive('r1')
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === 2),
    'seq 2 recovery round',
  )
  assert.equal(delivered[0].toId, 'b1')
  assert.ok(delivered[0].text.includes('DEFERRED-PENDING-SEQ-2'), 'b1 must receive recovered seq 2')
  assert.deepEqual(delivered[0].images, [imgDeferred])
  assert.equal(delivered[0].text.includes('PRE-RESET-LOGGED-REPLY-3'), false, 'b1 after live-session /new-part + retire must NOT replay pre-reset seq 3')

  // 4. Now append a new post-reset message after seq 2 settled (using room.seq + 1 so it does not
  //    collide with b1's reply seq!) addressed to b2 (sessionless), b3 (retired missing), and b4
  //    (contentBlocked): ALL THREE must see recovered seq 2 + imgDeferred, and NONE may replay seq 3!
  const postResetSeq = room.seq + 1
  rt.ledger.append(book, {
    seq: postResetSeq,
    who: 'User',
    text: '@Writer @Reviewer @Scout post-reset turn after seq 2',
    rpcId: 'rpc-np-post',
    messageId: 'msg-np-post',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)
  const openedPost = await rt.recoverPendingRoomLedgerDispatches('r1')
  assert.equal(openedPost, 1)
  await waitUntil(
    () => delivered.length >= 4
      && !rt.roomActive('r1')
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === postResetSeq),
    'post-reset delivery to b2, b3, b4',
  )
  for (const botId of ['b2', 'b3', 'b4']) {
    const turn = delivered.find(d => d.toId === botId)
    assert.ok(turn, `${botId} must receive post-reset turn`)
    assert.ok(turn.text.includes('DEFERRED-PENDING-SEQ-2'), `${botId} must see recovered deferred seq 2 after /new-part or contentBlocked switch`)
    assert.deepEqual(turn.images, [imgDeferred], `${botId} must receive recovered seq 2 attachment`)
    assert.equal(turn.text.includes('PRE-RESET-LOGGED-REPLY-3'), false, `${botId} must NOT replay pre-reset logged seq 3`)
    assert.equal(room.seenGaps?.[botId], undefined, `${botId} seenGaps must clear after consuming seq 2`)
  }

  // Follow-up turn for b2 must NOT replay seq 2 once consumed from seenGaps.
  const secondPostSeq = room.seq + 1
  rt.ledger.append(book, {
    seq: secondPostSeq,
    who: 'User',
    text: '@Writer second post-reset turn',
    rpcId: 'rpc-np-post-2',
    messageId: 'msg-np-post-2',
    dispatch: 'pending',
    time: Date.now(),
  })
  await rt.ledger.written(book)
  assert.equal(await rt.recoverPendingRoomLedgerDispatches('r1'), 1)
  await waitUntil(
    () => delivered.filter(d => d.toId === 'b2').length >= 2
      && !rt.roomActive('r1')
      && rt.ledger.records(book).some(r => r.event === 'dispatched' && r.targetSeq === secondPostSeq),
    'second post-reset delivery to b2',
  )
  const writerTurn2 = delivered.filter(d => d.toId === 'b2')[1]
  assert.equal(writerTurn2.text.includes('DEFERRED-PENDING-SEQ-2'), false, 'b2 must not replay seq 2 after clearing seenGaps')
  assert.equal(writerTurn2.text.includes('PRE-RESET-LOGGED-REPLY-3'), false, 'b2 must never replay pre-reset seq 3')

  // 5. Verify second `/new-part` on a sessionless member clears a now-visible gap even if room.seq did not advance.
  const clearGapBot = { id: 'b5', sessionId: 'dm-b5', name: 'Archivist', role: 'Notes', instructions: '', createdAt: 1 }
  rt.state.bots.b5 = clearGapBot
  room.members.push('b5')
  room.seen.b5 = room.seq
  room.cleanFloor.b5 = room.seq
  room.seenGaps = { b5: [2] }
  room.cleanFloorGaps = { b5: [2] }
  const clearRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b5'] })
  assert.equal(clearRes.ok, true)
  assert.equal(
    clearRes.value.switched.length,
    1,
    `sessionless /new-part must clear a now-visible deferred gap even when room.seq did not advance (got=${JSON.stringify(clearRes.value)})`,
  )
  assert.equal(clearRes.value.switched[0].anchored, true)
  assert.equal(room.seenGaps?.b5, undefined)
  assert.equal(room.cleanFloorGaps?.b5, undefined)
})

test('group-new-part deferred seenGaps/cleanFloorGaps persist across restart and exclude pre-reset seq 3 even BEFORE seq 2 recovers', async (t) => {
  const imgDeferred = { attachmentId: 'att-img-np-r2', mimeType: 'image/png', name: 'np-restart-2.png' }
  const home = mkdtempSync(join(tmpdir(), 'dsb-group-new-part-restart-'))
  const bootedHosts = []
  t.after(async () => {
    for (const host of bootedHosts) {
      await host.ctx.dispose().catch(() => {})
    }
    rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
  })

  const initialTeam = baseTeam({
    bots: {
      b1: { id: 'b1', sessionId: 'dm-b1', name: 'Chief', role: 'Lead', instructions: '', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'dm-b2', name: 'Writer', role: 'Docs', instructions: '', createdAt: 1 },
    },
    rooms: {
      r1: {
        id: 'r1',
        sessionId: 'r1',
        name: 'RestartGapRoom',
        named: true,
        members: ['b1', 'b2'],
        admin: 'b1',
        mode: 'admin',
        seq: 3,
        log: [
          { seq: 1, who: 'User', text: '@Chief opener 1' },
          { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-RESTART-REPLY-3' },
        ],
        sessions: { b1: 'g-b1-r1' },
        segments: {},
        seen: { b1: 1 },
      },
    },
  })
  writeFileSync(join(home, 'state.json'), JSON.stringify(initialTeam))
  const ledgerDir = join(home, 'ledger')
  mkdirSync(ledgerDir, { recursive: true })
  const now = Date.now()
  writeFileSync(join(ledgerDir, 'group-r1.jsonl'), `${[
    { seq: 1, who: 'User', text: '@Chief opener 1', rpcId: 'rpc-npr-1', messageId: 'msg-npr-1', dispatch: 'pending', time: now },
    { event: 'dispatched', targetSeq: 1, all: true, time: now + 1 },
    { seq: 2, who: 'User', text: '@Chief DEFERRED-RESTART-SEQ-2', images: [imgDeferred], rpcId: 'rpc-npr-2', messageId: 'msg-npr-2', dispatch: 'pending', time: now + 2 },
    { seq: 3, who: 'Chief', botId: 'b1', text: 'PRE-RESET-RESTART-REPLY-3', time: now + 3 },
  ].map(l => JSON.stringify(l)).join('\n')}\n`)

  const boot = () => {
    const agents = new Map()
    const ctx = fakeContext({ services: { agents } })
    let seqCounter = 0
    const persistedState = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
    for (const room of Object.values(persistedState.rooms ?? {})) {
      agents.set(room.sessionId ?? room.id, makeAgent(room.sessionId ?? room.id))
      for (const sid of Object.values(room.sessions ?? {})) agents.set(sid, makeAgent(sid))
    }
    for (const bot of Object.values(persistedState.bots ?? {})) {
      agents.set(bot.sessionId ?? bot.id, makeAgent(bot.sessionId ?? bot.id))
    }
    ctx.workspaceRegistry = {
      archivedSessionIds: [],
      get: id => (agents.has(id) ? { id, archived: false } : undefined),
      list: () => [...agents.keys()].map(id => ({ id, archived: false })),
      resolveByPath: async path => ({ id: 'ws-1', path }),
      createSession: async (_title, opts = {}) => {
        const id = `fresh-${++seqCounter}`
        agents.set(id, makeAgent(id, { cwd: opts.cwd ?? '/tmp/work' }))
        return { id }
      },
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      renameSession: async () => {},
    }
    ctx.sessionController = {
      create: async (request = {}) => {
        const sessionId = `fresh-${++seqCounter}`
        agents.set(sessionId, makeAgent(sessionId, { cwd: request.cwd ?? '/tmp/work' }))
        return { sessionId }
      },
      resolveAgent: async (id) => {
        const agent = agents.get(id)
        if (!agent) return { error: { code: 'session/not-found', message: `session ${id} not found` } }
        return { agent }
      },
      selectModel: async () => {},
    }
    ctx.sessionTitle = { rename: async () => {} }
    ctx.sessions = { flush: async () => {} }
    const rt = apply(ctx, { home, github: false })
    rt.applyPermission = async () => {}
    const host = { ctx, rt, agents }
    bootedHosts.push(host)
    return host
  }

  // Host 1: run `/new-part` for sessionless b2 while seq 2 is deferred behind logged seq 3, then dispose.
  const h1 = boot()
  const res1 = await h1.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(res1.ok, true)
  assert.equal(res1.value.switched.length, 1)
  await h1.ctx.dispose()

  // Host 2 (real restart on same home): verify persisted seenGaps/cleanFloorGaps and pre-recovery isolation.
  const h2 = boot()
  const delivered = []
  const memberEvents = new Map()
  h2.ctx.sessionPersistence = {
    open: async sid => ({ read: async () => ({ events: [...(memberEvents.get(sid) ?? [])] }), close: async () => {} }),
  }
  h2.rt.readSessionEvidence = async sid => ({ status: 'ok', persisted: true, events: [...(memberEvents.get(sid) ?? [])] })
  h2.rt.deliver = async (args) => {
    delivered.push(args)
    const list = memberEvents.get(args.sessionId) ?? []
    list.push({
      seq: list.length + 1,
      type: 'user/message',
      time: Date.now(),
      data: {
        content: [{ type: 'text', text: args.text }],
        source: { kind: 'bot', role: 'room', roomId: args.roomId, ledgerDispatchSeqs: args.ledgerDispatchSeqs, roomMessageIdentities: args.roomMessageIdentities },
      },
    })
    memberEvents.set(args.sessionId, list)
    setImmediate(() => h2.rt.roomWaiters.get(args.exchangeId)?.resolve('ok'))
    return { ok: true }
  }

  const room2 = h2.rt.roomOf('r1')
  h2.rt.ensureRoomLog(room2)
  assert.equal(room2.seen.b2, 3)
  assert.deepEqual(room2.seenGaps?.b2, [2])
  assert.equal(room2.cleanFloor?.b2, 3)
  assert.deepEqual(room2.cleanFloorGaps?.b2, [2])
  assert.deepEqual(h2.rt.roomCursorSnapshot(room2), { watermark: 3, gaps: [2] })

  // Trigger a preempting bot invite to b2 WHILE seq 2 is STILL withheld: b2 must NOT replay
  // pre-reset seq 3, must NOT leak seq 2, and must keep [2] in room2.seenGaps.b2.
  const fakeKey = 'closed-restart-np'
  h2.rt.roomProgress.set(fakeKey, { roomId: 'r1', starting: false, closed: true, slots: [], started: [], abort: new AbortController(), nudge: () => {} })
  const { agent: roomAgent } = await h2.ctx.sessionController.resolveAgent('r1')
  const relay = h2.rt.teamTools.find(tool => tool.name === 'group_relay')
  h2.rt.roomInbox.set('r1', [
    { botId: 'b1', text: '@Writer PRE-RECOVERY-CHECK-4', route: { kind: 'invite', to: ['b2'] } },
    { text: '@Chief DEFERRED-RESTART-SEQ-2', rpcId: 'rpc-npr-2', messageId: 'msg-npr-2' },
  ])
  await relay.execute({ roundId: 'restart-pre-seq2' }, { agent: roomAgent })
  h2.rt.roomProgress.delete(fakeKey)

  assert.equal(await h2.rt.recoverPendingRoomLedgerDispatches('r1'), 1)
  const waitUntil = async (fn, label) => {
    const end = Date.now() + 5000
    while (Date.now() < end) {
      if (fn()) return
      await new Promise(r => setTimeout(r, 15))
    }
    assert.fail(`timed out waiting for ${label}`)
  }
  await waitUntil(
    () => delivered.some(d => d.toId === 'b2')
      && delivered.some(d => d.toId === 'b1')
      && !h2.rt.roomActive('r1')
      && h2.rt.ledger.records('group-r1').some(r => r.event === 'dispatched' && r.targetSeq === 2),
    'pre-recovery bot invite followed by seq 2 recovery',
  )
  const b2PreRecovery = delivered.find(d => d.toId === 'b2')
  assert.ok(b2PreRecovery.text.includes('PRE-RECOVERY-CHECK-4'))
  assert.equal(b2PreRecovery.text.includes('PRE-RESET-RESTART-REPLY-3'), false, 'after restart, b2 must NOT replay pre-reset seq 3 before seq 2 recovers')
  assert.equal(b2PreRecovery.text.includes('DEFERRED-RESTART-SEQ-2'), false, 'b2 must NOT leak withheld seq 2 before seq 2 starts')
  assert.deepEqual(b2PreRecovery.images ?? [], [])

  // Now that seq 2 has recovered, a follow-up turn for b2 MUST include seq 2 + imgDeferred and still NOT seq 3.
  const nextSeq = room2.seq + 1
  h2.rt.ledger.append('group-r1', {
    seq: nextSeq, who: 'User', text: '@Writer POST-RECOVERY-AFTER-RESTART', rpcId: 'rpc-npr-post', messageId: 'msg-npr-post', dispatch: 'pending', time: Date.now(),
  })
  await h2.rt.ledger.written('group-r1')
  assert.equal(await h2.rt.recoverPendingRoomLedgerDispatches('r1'), 1)
  await waitUntil(
    () => delivered.filter(d => d.toId === 'b2').length >= 2 && !h2.rt.roomActive('r1'),
    'post-recovery b2 turn after restart',
  )
  const b2PostRecovery = delivered.filter(d => d.toId === 'b2')[1]
  assert.ok(b2PostRecovery.text.includes('DEFERRED-RESTART-SEQ-2'), 'after restart + recovery, b2 must see deferred seq 2 via persisted seenGaps')
  assert.deepEqual(b2PostRecovery.images, [imgDeferred])
  assert.equal(b2PostRecovery.text.includes('PRE-RESET-RESTART-REPLY-3'), false)
  assert.equal(room2.seenGaps?.b2, undefined)
})

test('roomCursorSnapshot is side-effect-free on persisted cursor gaps so recoverGroupNewPart persists stale-gap cleanup and rolls back cleanly on save failure', async (t) => {
  const now = Date.now()
  const team = baseTeam()
  team.rooms.r1.sessions = { b1: 'g-b1-1' }
  team.rooms.r1.seen = { b1: 1 }
  team.rooms.r1.seq = 3
  team.rooms.r1.log = [
    { seq: 1, who: 'User', text: '@Chief initial 1', time: now - 30 },
    { seq: 3, who: 'Chief', botId: 'b1', text: 'logged reply 3', time: now - 10 },
  ]
  const { rt, home, agents } = openGroupHost(t, team, {
    beforeApply(dir) {
      const ledgerDir = join(dir, 'ledger')
      mkdirSync(ledgerDir, { recursive: true })
      const lines = [
        { seq: 1, who: 'User', text: '@Chief initial 1', session: true, time: now - 30 },
        { seq: 2, who: 'User', text: '@Chief deferred pending 2', rpcId: 'rpc-se-2', messageId: 'msg-se-2', dispatch: 'pending', time: now - 20 },
        { seq: 3, who: 'Chief', botId: 'b1', text: 'logged reply 3', time: now - 10 },
      ]
      writeFileSync(join(ledgerDir, 'group-r1.jsonl'), `${lines.map(l => JSON.stringify(l)).join('\n')}\n`)
    },
  })
  const room = rt.roomOf('r1')
  rt.ensureRoomLog(room)
  assert.deepEqual(rt.roomCursorSnapshot(room), { watermark: 3, gaps: [2] })

  // Anchor sessionless b2 while seq 2 is deferred: persists seenGaps & cleanFloorGaps = [2].
  const anchorRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(anchorRes.ok, true)
  assert.equal(room.seen.b2, 3)
  assert.deepEqual(room.seenGaps?.b2, [2])
  assert.equal(room.cleanFloor?.b2, 3)
  assert.deepEqual(room.cleanFloorGaps?.b2, [2])

  // Record gap [2] on b1 as well so we can verify rejected recoverNewPart also does not mutate gaps.
  rt.advanceRoomCursor(room, 'b1', undefined, { cleanFloor: true })
  assert.deepEqual(room.seenGaps?.b1, [2])
  assert.deepEqual(room.cleanFloorGaps?.b1, [2])
  await rt.save()

  // Now mark seq 2 terminally cancelled in the ledger (without calling backfillSettledDeferredRoomLog).
  rt.ledger.append('group-r1', {
    event: 'dispatched', targetSeq: 2, all: true, cancelled: true, rpcId: 'rpc-se-2', messageId: 'msg-se-2', time: now,
  })
  await rt.ledger.written('group-r1')

  // 1. roomCursorSnapshot must exclude cancelled seq 2 AND must NOT mutate persisted room cursor maps.
  assert.deepEqual(
    rt.roomCursorSnapshot(room),
    { watermark: 3, gaps: [] },
    'roomCursorSnapshot must exclude cancelled seq 2 from returned gaps',
  )
  assert.deepEqual(room.seenGaps?.b2, [2], 'roomCursorSnapshot must not mutate room.seenGaps in place')
  assert.deepEqual(room.cleanFloorGaps?.b2, [2], 'roomCursorSnapshot must not mutate room.cleanFloorGaps in place')
  assert.deepEqual(room.seenGaps?.b1, [2], 'roomCursorSnapshot must not mutate b1 room.seenGaps in place')

  // 2. Rejected recoverNewPart (busy member) must leave room cursor maps untouched.
  agents.get('g-b1-1').status = 'running'
  await assert.rejects(
    () => rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true }),
    /Wait for the current turn to finish/,
  )
  agents.get('g-b1-1').status = 'idle'
  assert.deepEqual(room.seenGaps?.b1, [2], 'rejected recoverNewPart must leave room.seenGaps untouched')
  assert.deepEqual(room.cleanFloorGaps?.b1, [2], 'rejected recoverNewPart must leave room.cleanFloorGaps untouched')

  // 3. Failed save during recoverGroupNewPart stale-gap pruning must roll back cursor maps cleanly.
  const origSave = rt.save
  let failNextRequired = true
  rt.save = async (opts) => {
    if (failNextRequired && opts?.required === true) {
      failNextRequired = false
      const undo = opts.stage?.()
      undo?.()
      throw new Error('simulated save failure during stale-gap prune')
    }
    return origSave(opts)
  }
  const failedRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  rt.save = origSave
  assert.equal(failedRes.ok, true)
  assert.deepEqual(failedRes.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'failed' }])
  assert.deepEqual(room.seenGaps?.b2, [2], 'rolled-back recoverGroupNewPart must restore room.seenGaps')
  assert.deepEqual(room.cleanFloorGaps?.b2, [2], 'rolled-back recoverGroupNewPart must restore room.cleanFloorGaps')

  // 4. Successful recoverGroupNewPart detects prunesStaleGap and persists cleaned gaps to state.json.
  const cleanRes = await rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
  assert.equal(cleanRes.ok, true)
  assert.equal(cleanRes.value.alreadyClean.some(entry => entry.botId === 'b2'), true)
  assert.equal(room.seenGaps?.b2, undefined, 'recoverGroupNewPart must prune stale gap from room.seenGaps')
  assert.equal(room.cleanFloorGaps?.b2, undefined, 'recoverGroupNewPart must prune stale gap from room.cleanFloorGaps')
  const persisted = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(persisted.rooms.r1.seenGaps?.b2, undefined, 'pruned b2 seenGaps must be persisted to state.json')
  assert.equal(persisted.rooms.r1.cleanFloorGaps?.b2, undefined, 'pruned b2 cleanFloorGaps must be persisted to state.json')
})

test('real stopMemberWork recovers a lost/corrupt group member session once its live turn clears, and fails closed if still live', async (t) => {
  // Case 1: real stopMemberWork + real isRoomMemberSelfActive; g-b2-1 is corrupt AND has a live turn
  // that clears shortly after stopMemberWork runs -> must NOT stop at stop-failed, must recover g-b2-1.
  const host1 = openGroupHost(t)
  const origResolve1 = host1.ctx.sessionController.resolveAgent
  let resolveHit = 0
  host1.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      resolveHit += 1
      if (resolveHit === 2) {
        // Second call is inside real stopMemberWork: simulate the in-flight turn settling shortly after.
        setTimeout(() => host1.rt.live.delete('g-b2-1'), 30)
      }
      const err = new Error('corrupt session log')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve1(id)
  }
  host1.rt.live.set('g-b2-1', { turn: 1, since: Date.now() })
  const res1 = await host1.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(res1.ok, true)
  assert.equal(res1.value.switched.length, 1, `expected lost-session recovery after live turn cleared, got=${JSON.stringify(res1.value)}`)
  assert.equal(res1.value.switched[0].botId, 'b2')
  assert.equal(res1.value.switched[0].recovered, true)
  assert.deepEqual(res1.value.skipped, [])
  assert.equal(host1.rt.roomOf('r1').sessions.b2, undefined)
  assert.ok(host1.archived.includes('g-b2-1'))

  // Case 2: real stopMemberWork + real isRoomMemberSelfActive; live turn stays stuck -> must fail closed
  // with stop-unconfirmed (and keep room.sessions.b2 intact) rather than rotating.
  const host2 = openGroupHost(t)
  const origResolve2 = host2.ctx.sessionController.resolveAgent
  host2.ctx.sessionController.resolveAgent = async (id) => {
    if (id === 'g-b2-1') {
      const err = new Error('corrupt session log')
      err.name = 'SessionFormatError'
      err.code = 'session/log_unreadable'
      throw err
    }
    return origResolve2(id)
  }
  host2.rt.live.set('g-b2-1', { turn: 1, since: Date.now() })
  const res2 = await host2.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
  assert.equal(res2.ok, true)
  assert.deepEqual(res2.value.switched, [])
  assert.deepEqual(res2.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'stop-unconfirmed' }])
  assert.equal(host2.rt.roomOf('r1').sessions.b2, 'g-b2-1')
})

test('recoverNewPart force throws bot/stop-unconfirmed when member self-activity persists after stop', async (t) => {
  const host = openGroupHost(t)
  const restore = mockResolveInMemory(host)
  t.after(restore)
  host.rt.isRoomBusy = () => false
  host.rt.isRoomMemberSelfActive = (_roomId, botId) => botId === 'b2'
  host.rt.stopMemberWork = async () => true
  await assert.rejects(
    () => host.rt.recoverNewPart('b2', 'g-b2-1', { manual: true, clean: true, force: true }),
    (err) => err?.code === 'bot/stop-unconfirmed',
  )
})

test('private-chat force recoverNewPart with delegated waiting-work fails with delegated message without sweeping leftovers', async (t) => {
  const host = openGroupHost(t)
  const restore = mockResolveInMemory(host)
  t.after(restore)
  const bot = host.rt.botOf('b1')
  bot.failures = { 'dm-b1': { code: 'LOCAL_AGENT_ERROR', consecutive: 1 } }
  const origCoord = host.rt.existingCoordDb
  host.rt.existingCoordDb = () => ({
    isClosed: () => false,
    getWorkBySessionId: sid => (sid === 'dm-b1' ? { workId: 'w-delegated', status: 'waiting' } : undefined),
    getForegroundWork: () => undefined,
    listWaits: ({ workId }) => (workId === 'w-delegated' ? [{ waitId: 'wait-1', kind: 'call', required: true, status: 'open' }] : []),
  })
  let sweptJobs = 0
  let sweptApprovals = 0
  const origStopJobs = host.rt.stopSessionJobs
  const origCancelApprovals = host.rt.cancelApprovals
  host.rt.stopSessionJobs = async (...args) => { sweptJobs += 1; return origStopJobs?.(...args) }
  host.rt.cancelApprovals = (...args) => { sweptApprovals += 1; return origCancelApprovals?.(...args) }
  t.after(() => {
    host.rt.existingCoordDb = origCoord
    host.rt.stopSessionJobs = origStopJobs
    host.rt.cancelApprovals = origCancelApprovals
  })

  await assert.rejects(
    () => host.rt.recoverNewPart('b1', 'dm-b1', { manual: true, clean: true, force: true }),
    /Wait for the delegated work to finish before starting a new part/,
  )
  assert.equal(sweptJobs, 0, 'delegated-work-only force attempt must not sweep session jobs')
  assert.equal(sweptApprovals, 0, 'delegated-work-only force attempt must not cancel approvals')
})

test('targeted non-force group-new-part guards round.starting on sessionless and lost-session members, and bare startSwitch guards room activity at entry', async (t) => {
  const team = baseTeam()
  team.rooms.r1.sessions = { b1: 'g-b1-1', b2: 'g-b2-missing' }
  team.rooms.r1.members = ['b1', 'b2', 'b3']
  team.bots.b3 = { id: 'b3', sessionId: 'dm-b3', name: 'Scout', role: 'Ops', instructions: '', createdAt: 1 }
  team.rooms.r1.seq = 5
  const host = openGroupHost(t, team)
  host.agents.delete('g-b2-missing')
  host.ctx.sessionController.events = async ({ address }) => {
    if (address.sessionId === 'g-b2-missing') throw Object.assign(new Error('missing'), { code: 'session/not-found' })
    return { cursor: 1, records: [], hasMore: false }
  }

  // round.starting === true must block targeted non-force /new-part for both sessionless (b3) and lost (b2) members.
  host.rt.roomProgress.set('round-opening', { roomId: 'r1', starting: true, closed: false, slots: [], started: [] })
  try {
    const resSessionless = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b3'] })
    assert.equal(resSessionless.ok, true)
    assert.deepEqual(resSessionless.value.switched, [])
    assert.deepEqual(resSessionless.value.skipped, [{ botId: 'b3', name: 'Scout', reason: 'busy' }])
    assert.equal(host.rt.roomOf('r1').seen?.b3, undefined)

    const resLost = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'] })
    assert.equal(resLost.ok, true)
    assert.deepEqual(resLost.value.switched, [])
    assert.deepEqual(resLost.value.skipped, [{ botId: 'b2', name: 'Writer', reason: 'busy' }])
    assert.equal(host.rt.roomOf('r1').sessions.b2, 'g-b2-missing')
  } finally {
    host.rt.roomProgress.delete('round-opening')
  }

  // Bare (non-targeted) group /new-part aborts at startSwitch entry without allocating a fresh session
  // if room-level activity turns busy between memberBusy check and startSwitch.
  const hostBare = openGroupHost(t)
  let createCalls = 0
  const origCreate = hostBare.ctx.sessionController.create
  hostBare.ctx.sessionController.create = async (...args) => { createCalls += 1; return origCreate(...args) }
  let activeCalls = 0
  const origActive = hostBare.rt.isRoomMemberActive
  hostBare.rt.isRoomMemberActive = (roomId, botId, opts) => {
    activeCalls += 1
    // Pass the first check in recoverGroupNewPart, then flip busy before startSwitch entry guard runs.
    if (roomId === 'r1' && botId === 'b1' && activeCalls > 1) return true
    return origActive(roomId, botId, opts)
  }
  hostBare.rt.isRoomMemberSelfActive = () => false
  const bareRes = await hostBare.rt.channelCall('group-new-part', { roomId: 'r1' })
  assert.equal(bareRes.ok, true)
  assert.ok(bareRes.value.skipped.some(entry => entry.botId === 'b1'))
  assert.equal(createCalls, 1, 'only b2 should allocate a fresh session; b1 must abort at startSwitch entry without creating one')
})

test('recoverNewPart for a group member shares groupNewPartLocks and blocks force recovery while room is starting', async (t) => {
  const host = openGroupHost(t)
  // 1. While round.starting is true, FailureCell force recovery via recoverNewPart must reject with bot/room-busy.
  host.rt.roomProgress.set('round-starting', { roomId: 'r1', starting: true, closed: false, slots: [], started: [] })
  try {
    await assert.rejects(
      host.rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true, force: true }),
      err => err?.code === 'bot/room-busy',
    )
  } finally {
    host.rt.roomProgress.delete('round-starting')
  }

  // 2. While recoverGroupNewPart holds groupNewPartLocks for r1:b1, concurrent recoverNewPart on g-b1-1 must be rejected.
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const origResolve = host.rt.resolveAgent
  host.rt.resolveAgent = async (id, ...rest) => {
    if (id === 'g-b1-1') {
      entered.resolve()
      await gate.promise
    }
    return origResolve(id, ...rest)
  }
  const groupSwitch = host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b1'] })
  await entered.promise
  await assert.rejects(
    host.rt.recoverNewPart('b1', 'g-b1-1', { manual: true, clean: true, force: true }),
    /already moving to a new part/,
  )
  gate.resolve()
  const res = await groupSwitch
  assert.equal(res.ok, true)
  assert.equal(res.value.switched.length, 1)
})

test('recoverGroupNewPart force refuses bot/room-busy before stopMemberWork when isRoomStarting is true', async (t) => {
  const host = openGroupHost(t)
  let stopCalls = 0
  const origStop = host.rt.stopMemberWork
  host.rt.stopMemberWork = async (...args) => {
    stopCalls += 1
    return origStop(...args)
  }
  t.after(() => { host.rt.stopMemberWork = origStop })

  // 1. Entry guard when round.starting is already true
  host.rt.roomProgress.set('round-starting-entry', { roomId: 'r1', starting: true, closed: false, slots: [], started: [] })
  try {
    const res = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
    assert.equal(res.ok, false)
    assert.equal(res.error?.code, 'bot/room-busy')
    assert.equal(stopCalls, 0, 'must reject before stopping member when room is starting')
  } finally {
    host.rt.roomProgress.delete('round-starting-entry')
  }

  // 2. Race guard when round.starting flips true while awaiting resolveAgent
  const origResolve = host.rt.resolveAgent
  host.rt.live.set('g-b2-1', { turn: 4, since: Date.now() })
  host.rt.resolveAgent = async (id, ...rest) => {
    const agent = await origResolve(id, ...rest)
    if (id === 'g-b2-1') {
      host.rt.roomProgress.set('round-starting-race', { roomId: 'r1', starting: true, closed: false, slots: [], started: [] })
    }
    return agent
  }
  try {
    const res = await host.rt.channelCall('group-new-part', { roomId: 'r1', botIds: ['b2'], force: true })
    assert.equal(res.ok, false)
    assert.equal(res.error?.code, 'bot/room-busy')
    assert.equal(stopCalls, 0, 'must re-check isRoomStarting immediately before stopMemberForForce')
  } finally {
    host.rt.resolveAgent = origResolve
    host.rt.live.delete('g-b2-1')
    host.rt.roomProgress.delete('round-starting-race')
  }
})

test('private-chat force recoverNewPart serializes concurrent calls and fences post-stop leftover sweeps', async (t) => {
  const host = openGroupHost(t)
  const dmId = host.rt.chatOf('b2')
  const dmAgent = host.agents.get(dmId)
  // 1. Concurrent force recoverNewPart calls on the same DM bot are serialized by privateNewPartLocks.
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  const origResolve = host.rt.resolveAgent
  let firstCall = true
  host.rt.resolveAgent = async (id, ...rest) => {
    if (id === dmId && firstCall) {
      firstCall = false
      entered.resolve()
      await gate.promise
    }
    return origResolve(id, ...rest)
  }
  const first = host.rt.recoverNewPart('b2', dmId, { manual: true, clean: true, force: true })
  await entered.promise
  await assert.rejects(
    host.rt.recoverNewPart('b2', dmId, { manual: true, clean: true, force: true }),
    /already moving to a new part/,
  )
  gate.resolve()
  const moved = await first
  assert.match(moved.sessionId, /^fresh-/)
  host.rt.resolveAgent = origResolve

  // 2. When stopChat settles true and a newer DM turn starts before continuation resumes,
  //    stopPrivateChatForForce must not cancel the newer turn or run an unscoped leftover sweep.
  const host2 = openGroupHost(t)
  const dm2 = host2.rt.chatOf('b2')
  const dmAgent2 = host2.agents.get(dm2)
  let cancelCalls = 0
  let jobSweeps = 0
  let approvalCancels = 0
  dmAgent2.status = 'running'
  dmAgent2.cancel = () => { cancelCalls += 1 }
  host2.rt.live.set(dm2, { turn: 1, since: Date.now() })
  host2.rt.stopChat = async () => {
    // Old turn stopped cleanly, then a newer turn immediately started on the same session.
    host2.rt.live.set(dm2, { turn: 2, since: Date.now() })
    dmAgent2.status = 'running'
    return true
  }
  host2.rt.stopSessionJobs = async () => { jobSweeps += 1 }
  host2.rt.cancelApprovals = () => { approvalCancels += 1 }
  await assert.rejects(
    host2.rt.recoverNewPart('b2', dm2, { manual: true, clean: true, force: true }),
    err => err?.code === 'bot/stop-unconfirmed',
  )
  assert.equal(cancelCalls, 0, 'must not cancel a newer post-stop live turn')
  assert.equal(jobSweeps, 0, 'must not run an unscoped job sweep after scoped stopChat succeeded')
  assert.equal(approvalCancels, 0, 'must not run an unscoped approval cancel after scoped stopChat succeeded')
  host2.rt.live.delete(dm2)
  void dmAgent
})

test('private-chat force recoverNewPart stops pre-existing chat-owned background jobs without killing post-snapshot jobs', async (t) => {
  // 1. Live turn + pre-existing background job: stopChat stops the turn and scoped stopSessionJobs
  //    kills the snapshotted job so force recovery opens a fresh part instead of stop-unconfirmed.
  const host = openGroupHost(t)
  const dmId = host.rt.chatOf('b2')
  const dmAgent = host.agents.get(dmId)
  const running = new Set(['job-pre'])
  const stopJobCalls = []
  dmAgent.status = 'running'
  host.rt.live.set(dmId, { turn: 1, since: Date.now() })
  host.rt.runningJobs = sid => (sid === dmId ? [...running].map(id => ({ id })) : [])
  host.rt.stopChat = async () => {
    host.rt.live.delete(dmId)
    dmAgent.status = 'idle'
    return true
  }
  host.rt.stopSessionJobs = async (sid, reason, opts) => {
    stopJobCalls.push({ sid, reason, jobIds: opts?.jobIds ? [...opts.jobIds] : undefined })
    for (const id of opts?.jobIds ?? [...running]) running.delete(id)
    return true
  }
  const moved = await host.rt.recoverNewPart('b2', dmId, { manual: true, clean: true, force: true })
  assert.match(moved.sessionId, /^fresh-/)
  assert.deepEqual(stopJobCalls, [{ sid: dmId, reason: 'forced new part', jobIds: ['job-pre'] }])
  assert.equal(running.size, 0)

  // 2. Live turn + pre-existing job-pre + post-snapshot job-post started during stopChat:
  //    only job-pre is killed; job-post survives and triggers bot/stop-unconfirmed.
  const host2 = openGroupHost(t)
  const dm2 = host2.rt.chatOf('b2')
  const dmAgent2 = host2.agents.get(dm2)
  const running2 = new Set(['job-pre'])
  const stopJobCalls2 = []
  dmAgent2.status = 'running'
  host2.rt.live.set(dm2, { turn: 1, since: Date.now() })
  host2.rt.runningJobs = sid => (sid === dm2 ? [...running2].map(id => ({ id })) : [])
  host2.rt.stopChat = async () => {
    host2.rt.live.delete(dm2)
    dmAgent2.status = 'idle'
    running2.add('job-post')
    return true
  }
  host2.rt.stopSessionJobs = async (sid, reason, opts) => {
    stopJobCalls2.push({ sid, reason, jobIds: opts?.jobIds ? [...opts.jobIds] : undefined })
    for (const id of opts?.jobIds ?? [...running2]) running2.delete(id)
    return true
  }
  await assert.rejects(
    host2.rt.recoverNewPart('b2', dm2, { manual: true, clean: true, force: true }),
    err => err?.code === 'bot/stop-unconfirmed',
  )
  assert.deepEqual(stopJobCalls2, [{ sid: dm2, reason: 'forced new part', jobIds: ['job-pre'] }])
  assert.deepEqual([...running2], ['job-post'], 'job started after pre-stop snapshot must not be killed')
})
