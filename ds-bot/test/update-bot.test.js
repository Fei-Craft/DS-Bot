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
function start(team = TEAM, { presets = false, onResolveAgent } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-update-'))
  if (!existsSync(join(home, 'state.json'))) writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const sent = []
  const notes = []
  const permissionWrites = []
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
  const services = { agents }
  if (presets) {
    const allowed = ['read-only', 'workspace-write', 'danger-full-access']
    services.permissionPresets = {
      catalog: () => ({ options: allowed.map(value => ({ value, name: value })), defaultOptions: [], defaultPreset: 'workspace-write' }),
      resolve: (name) => {
        if (!allowed.includes(name)) throw new Error(`unknown preset "${name}"`)
        return { sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }
      },
      set: (session, name) => { permissionWrites.push(`${session.id}=${name}`) },
    }
  }
  const ctx = fakeContext({ services })
  Object.assign(ctx, {
    llm: {
      listProviders: () => [{ id: 'deepseek', name: 'DeepSeek' }],
      listModels: async () => [{ id: 'v4' }],
      resolveModelInfo: async () => ({}),
    },
    sessionController: {
      resolveAgent: async (sessionId) => {
        if (typeof onResolveAgent === 'function') await onResolveAgent(sessionId)
        return { agent: agentFor(sessionId) }
      },
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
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
  return { ctx, tool, call, state, sent, notes, permissionWrites, home, stop }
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

test('update-bot permission change succeeds when store adopts state during async preparation (#2561)', async (t) => {
  let triggered = false
  let homeDir
  const { call, state, permissionWrites, home, stop } = start(TEAM, {
    presets: true,
    onResolveAgent: async (sessionId) => {
      if (triggered || sessionId !== 'b3') return
      triggered = true
      // Simulate a lock reclaim + external state.json reload replacing state.bots object references
      // while prepareBotPermission awaits resolveAgent (store.adopt() rebuilds state.bots).
      const onDisk = JSON.parse(readFileSync(join(homeDir, 'state.json'), 'utf8'))
      onDisk.revision = (onDisk.revision ?? 1) + 1
      writeFileSync(join(homeDir, 'state.json'), JSON.stringify(onDisk))
      rmSync(join(homeDir, 'state.lock'), { force: true })
      await rt.refresh()
    },
  })
  homeDir = home
  t.after(stop)

  await rt.load()
  const beforeRef = rt.botOf('b3')
  const res = await call('update-bot', { id: 'b3', permission: 'danger-full-access' })
  assert.equal(triggered, true, 'expected store.adopt() reload during prepareBotPermission')
  assert.notEqual(rt.botOf('b3'), beforeRef, 'expected state.bots[b3] object reference to be replaced by adopt()')
  assert.equal(res.ok, true, `expected update-bot to succeed across adopt, got ${JSON.stringify(res)}`)
  assert.equal(res.value.permission, 'danger-full-access')
  assert.equal(rt.botOf('b3').permission, 'danger-full-access')
  assert.equal(state().bots.b3.permission, 'danger-full-access')
  assert.deepEqual(permissionWrites, ['b3=danger-full-access', 'g3=danger-full-access'])
})

test('update-bot still rejects with Unknown Bot and never resurrects a Bot deleted during async preparation (#2561)', async (t) => {
  let triggered = false
  const { call, state, permissionWrites, stop } = start(TEAM, {
    presets: true,
    onResolveAgent: async (sessionId) => {
      if (triggered || sessionId !== 'b2') return
      triggered = true
      delete rt.state.bots.b2
    },
  })
  t.after(stop)

  const res = await call('update-bot', { id: 'b2', permission: 'danger-full-access' })
  assert.equal(triggered, true)
  assert.equal(res.ok, false)
  assert.match(res.error?.message ?? '', /Unknown Bot/)
  assert.equal(rt.botOf('b2'), undefined)
  assert.equal(state().bots.b2?.permission, undefined)
  assert.deepEqual(permissionWrites, [])
})

test('update-bot re-validates engine switch constraints after store.adopt() mid-update (#2561)', async (t) => {
  let triggered = false
  let homeDir
  const { call, tool, state, home, stop } = start(TEAM, {
    presets: true,
    onResolveAgent: async (sessionId) => {
      if (triggered || sessionId !== 'b2') return
      triggered = true
      const onDisk = JSON.parse(readFileSync(join(homeDir, 'state.json'), 'utf8'))
      onDisk.revision = (onDisk.revision ?? 1) + 1
      onDisk.bots.b2.model = 'claude/sonnet'
      writeFileSync(join(homeDir, 'state.json'), JSON.stringify(onDisk))
      rmSync(join(homeDir, 'state.lock'), { force: true })
      await rt.refresh()
    },
  })
  homeDir = home
  t.after(stop)
  await rt.load()
  rt.engineOf = ref => (String(ref ?? '').startsWith('claude/') ? 'claude' : 'model')
  rt.engineOfBot = bot => rt.engineOf(bot.model ?? bot.appliedModel)

  // Non-user Main Bot attempting to set a model while adopt switched b2 onto a local agent must be refused.
  const mainReply = await tool('update_bot', { bot: 'Writer', name: 'Writer2', model: 'deepseek/v4' }, 'm1')
  assert.equal(triggered, true)
  assert.match(mainReply, /Only the user can change what Writer runs on/)
  assert.equal(state().bots.b2.model, 'claude/sonnet')
  assert.equal(state().bots.b2.name, 'Writer')

  // User clearing model on a Bot adopted onto a local agent must also be refused before committing.
  triggered = false
  const onDisk2 = JSON.parse(readFileSync(join(homeDir, 'state.json'), 'utf8'))
  onDisk2.revision = (onDisk2.revision ?? 1) + 1
  onDisk2.bots.b2.model = 'deepseek/v4'
  writeFileSync(join(homeDir, 'state.json'), JSON.stringify(onDisk2))
  rmSync(join(homeDir, 'state.lock'), { force: true })
  await rt.refresh()

  const clearRes = await call('update-bot', { id: 'b2', name: 'Writer3', model: '' })
  assert.equal(triggered, true)
  assert.equal(clearRes.ok, false)
  assert.match(clearRes.error?.message ?? '', /runs on a local agent and keeps a model of it/)
  assert.equal(state().bots.b2.model, 'claude/sonnet')

  // Updating effort when adopt switches b2 to a different model must be rejected instead of committing stale effortId.
  triggered = false
  rt.resolveEffort = async (_ref, level) => String(level)
  const onDisk3 = JSON.parse(readFileSync(join(homeDir, 'state.json'), 'utf8'))
  onDisk3.revision = (onDisk3.revision ?? 1) + 1
  onDisk3.bots.b2.model = 'deepseek/v4'
  writeFileSync(join(homeDir, 'state.json'), JSON.stringify(onDisk3))
  rmSync(join(homeDir, 'state.lock'), { force: true })
  await rt.refresh()

  const effortRes = await call('update-bot', { id: 'b2', name: 'Writer4', effort: 'high' })
  assert.equal(triggered, true)
  assert.equal(effortRes.ok, false)
  assert.match(effortRes.error?.message ?? '', /model changed while editing the Bot/)
  assert.equal(state().bots.b2.effort, undefined)
})
