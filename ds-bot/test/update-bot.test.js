import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', model: 'deepseek/v4', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: '写作', model: 'deepseek/v4', instructions: '', createdAt: 2 },
    b3: { id: 'b3', sessionId: 'b3', name: 'Coder', role: '代码', instructions: '', createdAt: 3 },
  },
  rooms: {
    r1: {
      id: 'r1', name: 'Launch', named: true, members: ['b2', 'b3'], admin: 'b3', mode: 'everyone', notice: '', sessions: { b3: 'g3' },
      seq: 0,
      log: [],
    },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

let rt
function start(team = TEAM, { resolveError } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-update-'))
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const sent = []
  const notes = []
  const renamed = []
  const agents = new Map()
  const agentFor = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        session: { id: sessionId, seq: 1 },
        followup: message => sent.push({ sessionId, message }),
        appendNote: message => notes.push({ sessionId, message }),
      })
    }
    return agents.get(sessionId)
  }
  for (const bot of Object.values(team.bots)) agentFor(bot.sessionId)
  const ctx = fakeContext({ services: { agents } })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        if (resolveError?.has?.(sessionId)) return { error: { code: 'session/not-found', message: `session "${sessionId}" not found` } }
        return { agent: agentFor(sessionId) }
      },
      selectModel: async () => {},
    },
    sessionTitle: { rename: async (session, title) => { renamed.push({ sessionId: session.id, title }) } },
    sessions: { flush: async () => {} },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  rt = createRuntime(ctx, { home })
  const tool = (name, args, sessionId) => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, tool, call, state, sent, notes, renamed, stop }
}

test('a Bot changes itself by leaving out bot, or by naming itself', async (t) => {
  const { tool, state, stop } = start()
  t.after(stop)
  assert.equal(await tool('update_bot', { name: 'King', instructions: 'Lead the team' }, 'b2'), 'Updated King.')
  const king = state().bots.b2
  assert.equal(king.name, 'King')
  assert.equal(king.instructions, 'Lead the team')
  // Its current name resolves to it again.
  assert.equal(await tool('update_bot', { bot: 'King', role: '掌门' }, 'b2'), 'Updated King.')
  assert.equal(state().bots.b2.role, '掌门')
})

test('a Bot cannot change another Bot; a Main Bot can', async (t) => {
  const { tool, state, stop } = start()
  t.after(stop)
  assert.match(await tool('update_bot', { bot: 'Chief', role: 'boss' }, 'b2'), /^Only a Main Bot can change another Bot/)
  assert.equal(state().bots.m1.role, 'Chief of Staff')
  assert.equal(await tool('update_bot', { bot: 'Writer', role: '主笔' }, 'm1'), 'Updated Writer.')
  assert.equal(state().bots.b2.role, '主笔')
  assert.match(await tool('update_bot', { bot: 'Nobody' }, 'm1'), /^No Bot named Nobody/)
})

test('a group Session changes its own Bot; a Session outside the team changes nothing', async (t) => {
  const { tool, state, stop } = start()
  t.after(stop)
  assert.equal(await tool('update_bot', { instructions: 'Ship the fix' }, 'g3'), 'Updated Coder.')
  assert.equal(state().bots.b3.instructions, 'Ship the fix')
  assert.equal(await tool('update_bot', { name: 'King' }, 'stranger'), 'Only Bots on the team can use update_bot.')
})

test('every Bot sees the update_bot rule in its team rules section', async (t) => {
  const { ctx, tool, stop } = start()
  t.after(stop)
  // The first load indexes the Sessions; without it selfOf finds no Bot.
  await tool('list_bots', {}, 'b2')
  const text = ctx.sections.get('bot-team-rules').text({ agent: { id: 'b2' } })
  assert.match(text, /update_bot changes your own settings/)
  assert.match(ctx.sections.get('bot-team-rules').text({ agent: { id: 'm1' } }), /update_bot changes your own settings/)
})

test('an instructions change lands as a non-waking note in the Bot chat', async (t) => {
  const { call, tool, sent, notes, stop } = start()
  t.after(stop)
  assert.equal((await call('update-bot', { id: 'b2', instructions: 'Ship the fix' })).ok, true)
  // Let the asynchronous note delivery run.
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notes.length, 1)
  assert.equal(notes[0].sessionId, 'b2')
  const text = notes[0].message.content[0].text
  assert.match(text, /profile was updated/)
  assert.match(text, /Ship the fix/)
  // A patch that changes nothing sends no message.
  await call('update-bot', { id: 'b2', instructions: 'Ship the fix' })
  await call('update-bot', { id: 'b2', color: 'red' })
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notes.length, 1)

  // A Bot editing itself in its own chat just got the tool result; no second
  // turn queues for it. The same edit from a group Session still reaches it.
  assert.equal(await tool('update_bot', { instructions: 'Own fix' }, 'b2'), 'Updated Writer.')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notes.length, 1)
  assert.equal(await tool('update_bot', { instructions: 'From the group' }, 'g3'), 'Updated Coder.')
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notes.length, 2)
  assert.equal(notes[1].sessionId, 'b3')
  assert.ok(notes.every(({ message }) => message.source.silent === true && message.source.role === 'update'))
  assert.equal(sent.length, 0)
})

test('a Bot whose greeting is still held gets no notice before its model pick', async (t) => {
  const team = JSON.parse(JSON.stringify(TEAM))
  delete team.bots.b3.model
  team.bots.b3.kickoff = { text: 'Greet the user.', from: null }
  const { call, sent, notes, stop } = start(team)
  t.after(stop)
  assert.equal((await call('update-bot', { id: 'b3', instructions: 'Ship the fix' })).ok, true)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(sent.length, 0)
  assert.equal(notes.length, 0)
})

test('a role label over 24 characters is refused with its limit, and nothing changes', async (t) => {
  const { tool, state, stop } = start()
  t.after(stop)
  const tools = rt.teamTools
  for (const name of ['create_bot', 'update_bot']) {
    assert.match(tools.find(d => d.name === name).parameters.properties.role.description, /at most 24 characters/)
    assert.doesNotMatch(tools.find(d => d.name === name).parameters.properties.role.description, /two-to-four/i)
  }
  const long = 'Independent Code Reviewer & QA'
  assert.equal(await tool('update_bot', { bot: 'Writer', role: long, instructions: 'Review every PR' }, 'm1'), `Could not update the Bot: the role label "${long}" is 30 characters long; a role label is at most 24. Nothing was changed.`)
  assert.equal(state().bots.b2.role, '写作')
  assert.equal(state().bots.b2.instructions, '')
  assert.equal(await tool('create_bot', { name: 'Reviewer', role: long, instructions: 'Review every PR' }, 'm1'), `Could not create the Bot: the role label "${long}" is 30 characters long; a role label is at most 24.`)
  assert.equal(Object.values(state().bots).some(bot => bot.name === 'Reviewer'), false)
  assert.equal(await tool('update_bot', { bot: 'Writer', role: `  ${'x'.repeat(24)}  ` }, 'm1'), 'Updated Writer.')
  assert.equal(state().bots.b2.role, 'x'.repeat(24))
})

test('renaming a group chat also retitles its member worker Sessions, tolerating missing ones (#4432)', async (t) => {
  const team = JSON.parse(JSON.stringify(TEAM))
  team.rooms.r1.sessions = { b2: 'g2-missing', b3: 'g3' }
  const { call, renamed, stop } = start(team, { resolveError: new Set(['g2-missing']) })
  t.after(stop)
  const res = await call('update-room', { id: 'r1', name: 'Shipped' })
  assert.equal(res.ok, true)
  assert.deepEqual(renamed, [
    { sessionId: 'r1', title: 'Shipped' },
    { sessionId: 'g3', title: 'Coder · Shipped' },
  ])
})

test('renaming a Bot also retitles its member worker Session in named groups (#4432)', async (t) => {
  const { call, renamed, stop } = start()
  t.after(stop)
  const res = await call('update-bot', { id: 'b3', name: 'Builder' })
  assert.equal(res.ok, true)
  assert.deepEqual(renamed, [
    { sessionId: 'b3', title: 'Builder' },
    { sessionId: 'g3', title: 'Builder · Launch' },
  ])
})

test('renaming a group or Bot retitles live member Sessions without waking hibernated ones, and syncs cold ones on resume (#4432)', async (t) => {
  const team = JSON.parse(JSON.stringify(TEAM))
  team.rooms.r1.sessions = { b2: 'g2-cold', b3: 'g3-live' }
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-update-live-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const renamed = []
  const titles = new Map([
    ['r1', 'Launch'],
    ['g2-cold', 'Writer · Launch'],
    ['g3-live', 'Coder · Launch'],
  ])
  const liveAgents = new Map([
    ['r1', { session: { id: 'r1', seq: 1 } }],
    ['b3', { session: { id: 'b3', seq: 1 } }],
    ['g3-live', { session: { id: 'g3-live', seq: 1 } }],
  ])
  let resumeCalls = 0
  const agents = {
    get: id => liveAgents.get(id),
    resume: async () => { resumeCalls += 1; throw new Error('must not wake cold member session') },
  }
  const ctx = fakeContext({ services: { agents } })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        const existing = liveAgents.get(sessionId)
        if (existing) return { agent: existing }
        resumeCalls += 1
        return { error: { code: 'session/not-found', message: `cold ${sessionId}` } }
      },
      selectModel: async () => {},
    },
    sessionTitle: {
      get: session => (titles.has(session.id) ? { title: titles.get(session.id) } : undefined),
      rename: async (session, title) => {
        titles.set(session.id, title)
        renamed.push({ sessionId: session.id, title })
      },
    },
    sessions: { get: id => liveAgents.get(id)?.session, flush: async () => {} },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const runtime = createRuntime(ctx, { home })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const res = await call('update-room', { id: 'r1', name: 'Shipped' })
  assert.equal(res.ok, true)
  assert.equal(resumeCalls, 0, 'update-room must not wake hibernated member worker Sessions')
  assert.deepEqual(renamed, [
    { sessionId: 'r1', title: 'Shipped' },
    { sessionId: 'g3-live', title: 'Coder · Shipped' },
  ])

  // Later, when the hibernated member Session wakes via agent/created, its stale title syncs automatically.
  await ctx.emitAsync('agent/created', { agent: { session: { id: 'g2-cold', seq: 1 } } })
  assert.deepEqual(renamed.at(-1), { sessionId: 'g2-cold', title: 'Writer · Shipped' })
  // Already-synced Session does not trigger redundant rename on a subsequent resume.
  const countAfterSync = renamed.length
  await ctx.emitAsync('agent/created', { agent: { session: { id: 'g2-cold', seq: 1 } } })
  assert.equal(renamed.length, countAfterSync)

  // Startup stale unnamed-room repair also retitles live member Sessions without waking cold ones.
  const staleTeam = JSON.parse(JSON.stringify(TEAM))
  staleTeam.rooms.r1 = {
    ...staleTeam.rooms.r1,
    named: false,
    name: 'You, OldWriter, OldCoder',
    sessions: { b2: 'g2-cold', b3: 'g3-live' },
  }
  const staleHome = mkdtempSync(join(tmpdir(), 'ds-bot-stale-repair-'))
  writeFileSync(join(staleHome, 'state.json'), JSON.stringify(staleTeam))
  const staleRenamed = []
  let staleResumeCalls = 0
  const staleLive = new Map([
    ['r1', { session: { id: 'r1', seq: 1 } }],
    ['g3-live', { session: { id: 'g3-live', seq: 1 } }],
  ])
  const staleCtx = fakeContext({
    services: {
      agents: {
        get: id => staleLive.get(id),
        resume: async () => { staleResumeCalls += 1; throw new Error('must not wake cold member session on startup') },
      },
    },
  })
  Object.assign(staleCtx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    sessionController: {
      resolveAgent: async (sessionId) => (staleLive.has(sessionId) ? { agent: staleLive.get(sessionId) } : { error: { code: 'session/not-found', message: 'cold' } }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async (session, title) => { staleRenamed.push({ sessionId: session.id, title }) } },
    sessions: { get: id => staleLive.get(id)?.session, flush: async () => {} },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const staleRt = createRuntime(staleCtx, { home: staleHome })
  t.after(async () => {
    await staleCtx.dispose()
    rmSync(staleHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await staleRt.load()
  // Allow background non-awaited retitleRoom from store.js to settle.
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(staleResumeCalls, 0, 'startup stale room repair must not wake cold member Sessions')
  assert.deepEqual(staleRenamed, [
    { sessionId: 'r1', title: 'You, Writer, Coder' },
    { sessionId: 'g3-live', title: 'Coder · You, Writer, Coder' },
  ])

  // Read-only host takeover: a member Session resumed while read-only skips renaming,
  // then syncs its title when the host takes over write ownership without waking cold peers.
  const roHome = mkdtempSync(join(tmpdir(), 'ds-bot-takeover-title-'))
  const roTeam = JSON.parse(JSON.stringify(TEAM))
  roTeam.rooms.r1 = { ...roTeam.rooms.r1, name: 'Shipped', sessions: { b2: 'g2-resumed', b3: 'g3-cold' } }
  writeFileSync(join(roHome, 'state.json'), JSON.stringify(roTeam))
  writeFileSync(join(roHome, 'state.lock'), JSON.stringify({ pid: process.pid, host: 'other', at: Date.now() }))
  const roTitles = new Map([['g2-resumed', 'Writer · Launch']])
  const roRenamed = []
  let roResumeCalls = 0
  const roLive = new Map([['g2-resumed', { id: 'g2-resumed', session: { id: 'g2-resumed', seq: 1 } }]])
  const roCtx = fakeContext({
    services: {
      agents: {
        get: id => roLive.get(id),
        resume: async () => { roResumeCalls += 1; throw new Error('must not wake cold member on takeover') },
      },
    },
  })
  Object.assign(roCtx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    sessionController: { resolveAgent: async () => ({ error: { code: 'session/not-found', message: 'cold' } }), selectModel: async () => {} },
    sessionTitle: {
      get: session => (roTitles.has(session.id) ? { title: roTitles.get(session.id) } : undefined),
      rename: async (session, title) => { roTitles.set(session.id, title); roRenamed.push({ sessionId: session.id, title }) },
    },
    sessions: { get: id => roLive.get(id)?.session, flush: async () => {} },
    workspaceRegistry: { archiveSession: async () => {} },
  })
  const roRt = createRuntime(roCtx, { home: roHome })
  t.after(async () => {
    await roCtx.dispose()
    rmSync(roHome, { recursive: true, force: true, maxRetries: 5 })
  })
  await roRt.load()
  assert.notEqual(roRt.readOnly(), undefined, 'lock owned by other host starts read-only')
  await roCtx.emitAsync('agent/created', { agent: roLive.get('g2-resumed') })
  assert.deepEqual(roRenamed, [], 'read-only host must not rename member Session on resume')
  rmSync(join(roHome, 'state.lock'), { force: true })
  await roRt.refresh()
  assert.equal(roRt.readOnly(), undefined)
  assert.equal(roResumeCalls, 0)
  assert.deepEqual(roRenamed, [{ sessionId: 'g2-resumed', title: 'Writer · Shipped' }])
  assert.equal(typeof runtime.retitleRoom, 'function')
})
