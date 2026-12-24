import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { comeBackText, INITIATIVE, ownTimeText, shortestWait } from '../src/host/initiative.js'
import { REPLY_KIND, SOURCE_KIND } from '../src/host/constants.js'
import { cleanPace } from '../src/host/pace.js'
import { fakeContext } from './fake-ctx.js'

const MINUTE = 60_000
const textBlock = text => [{ type: 'text', text }]
const seedTeam = (bot = {}, prefs = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: '', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Writer', role: '', sessionId: 'b', createdAt: 2, ...bot },
  },
  rooms: { g: { id: 'g', name: 'Crew', members: ['a', 'b'], admin: 'a', sessions: { b: 'gb' }, log: [], seen: {}, createdAt: 3 } },
  agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs, revision: 0,
})

// A host on fake DSH services, with quick times. `home` starts it again on saved state.
async function start(t, { bot, prefs, home: at, times, refuse = false } = {}) {
  const home = at ?? mkdtempSync(join(tmpdir(), 'ds-bot-initiative-'))
  if (at === undefined) writeFileSync(join(home, 'state.json'), JSON.stringify(seedTeam(bot, prefs)))
  // What each Session runs on, as DSH keeps it, and every change to it.
  const presets = []
  const modes = new Map()
  const policies = new Map()
  const steps = []
  const gate = {}
  const service = {
    catalog: () => ({ options: ['workspace-write', 'danger-full-access'].map(value => ({ value, name: value })), defaultPreset: 'workspace-write' }),
    resolve: (name) => {
      if (!['read-only', 'workspace-write', 'danger-full-access'].includes(name)) throw new Error('no such preset')
      return { sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }
    },
    current: ({ id }) => (service.resolve(modes.get(id) ?? 'danger-full-access').approval === (policies.get(id) ?? 'never') ? modes.get(id) ?? 'danger-full-access' : 'custom'),
    set: (session, name) => {
      const { approval } = service.resolve(name)
      presets.push(`${session.id}=${name}`)
      modes.set(session.id, name)
      policies.set(session.id, approval)
    },
  }
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        status: 'idle',
        session: { id: sessionId, header: {}, append(type, data) { if (type === 'sandbox/mode') { modes.set(sessionId, data.mode); presets.push(`${sessionId}/${data.mode}`) } }, emit() {}, requestHeader: () => undefined, deriveMessages: () => [] },
        followup(message) { if (refuse) throw new Error('refused'); steps.push({ sessionId, message }) },
        steer() {}, inject() {}, cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], remove: () => false },
      })
    }
    return agents.get(sessionId)
  }
  const ctx = fakeContext()
  // As in Cordis, a listener that asks to go first does: the last one to ask is the first to run.
  const { on } = ctx
  ctx.on = (name, listener, options) => {
    const off = on(name, listener, options)
    if (options?.prepend) ctx.listeners.set(name, [listener, ...ctx.listeners.get(name).slice(0, -1)])
    return off
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: {
      create: async () => ({ sessionId: 's1' }), resolveAgent: async (sessionId) => { await gate.wait; return { agent: agentOf(sessionId) } },
      selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {}, messageProjections: [], get: id => agentOf(id).session },
  })
  const approval = { request: async () => 'denied', setPolicy: (agent, policy) => { policies.set(agent.id, policy); presets.push(`${agent.id}:${policy}`) }, overrideOf: session => policies.get(session.id) ?? 'never' }
  const sandboxPolicy = { resolve: ({ session }) => ({ mode: modes.get(session.id) ?? 'danger-full-access' }) }
  ctx.get = key => ({ agents, permissionPresets: service, approval, sandboxPolicy })[key]
  let route
  const { register } = ctx.connection.fetch
  ctx.connection.fetch.register = (options) => { route = options; return register(options) }
  const rt = createRuntime(ctx, { home, initiativeTimes: { quietMs: 40, tickMs: 5, lostMs: 400, ...times } })
  // What the windows are told of a Bot.
  const shown = async (id = 'b') => {
    const response = await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }) }))
    return (await response.json()).value.bots.find(bot => bot.id === id)
  }
  let closed = false
  const close = async () => { if (!closed) { closed = true; await ctx.dispose() } }
  t.after(async () => {
    await close()
    if (existsSync(home)) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()
  let seq = 0
  let turn = 0
  const emit = (id, type, data) => {
    seq += 1
    for (const listener of ctx.listeners.get('session/event') ?? []) listener(agentOf(id).session, { type, seq, time: Date.now(), data })
  }
  const open = (id, message) => {
    turn += 1
    agentOf(id).status = 'running'
    if (message.source.kind === 'tool-jobs') running.delete(/job (\S+)/.exec(message.content[0].text)[1])
    emit(id, 'turn/start', { turn })
    for (const listener of ctx.listeners.get('agent/inbox/claimed') ?? []) listener({ agent: agentOf(id), turn, message })
    emit(id, 'user/message', { turn, id: `m${seq}`, content: message.content, source: message.source })
    return turn
  }
  // Taken in with what opened the turn.
  const claim = (id, message) => { for (const listener of ctx.listeners.get('agent/inbox/claimed') ?? []) listener({ agent: agentOf(id), turn, message }) }
  const say = (id, text, tool) => {
    if (tool) {
      emit(id, 'tool/call', { turn, callId: `c${seq}`, name: tool, input: {} })
      emit(id, 'tool/result', { turn, callId: `c${seq - 1}`, name: tool, content: textBlock('ok') })
    }
    if (text) emit(id, 'assistant/message', { turn, message: { role: 'assistant', content: textBlock(text) } })
  }
  const finish = (id, reason = { kind: 'completed' }) => { emit(id, 'turn/end', { turn, reason }); agentOf(id).status = 'idle' }
  // The chat goes over to a new part, as `runSwitch` in parts.js ends the turn for it.
  const movesOn = (id) => { rt.live.get(id).switched = true; finish(id, { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/part' } }) }
  const userWrites = (id, text = 'Please do it') => ({ content: textBlock(text), source: { kind: 'user', rpcId: `r${seq}` } })
  const worked = (id = 'b') => { const own = open(id, userWrites(id)); say(id, 'Done.', 'write'); finish(id); return own }
  const started = role => steps.filter(({ message }) => message.source?.role === role)
  const until = async (ready, what) => {
    for (let i = 0; i < 300; i += 1) {
      const value = ready()
      if (value) return value
      await delay(5)
    }
    return assert.fail(`never happened: ${what}`)
  }
  // `script`: the call comes from that script, not from the turn that runs.
  const call = (name, args, id = 'b', script) => rt.teamTools.find(entry => entry.name === name).execute(args, { agent: agentOf(id), rootCallId: script })
  const comeBack = (args, id, script) => call('come_back', args, id, script)
  const guard = (name = 'schedule_create', args = {}, script) => ctx.guards.map(check => check({ agent: agentOf('b'), name, arguments: args, rootCallId: script })).find(Boolean)
  // A whole call as DSH runs it: the guards, the hooks around it, then the tool. `before` happens
  // right before the last hook, `during` while the tool runs. Tells whether it ran with full
  // access, and whether it has that once `during` is over.
  const runs = async (name, { script, before, during } = {}) => {
    const exec = { agent: agentOf('b'), name, arguments: {}, rootCallId: script }
    const refused = ctx.guards.map(check => check(exec)).find(Boolean)
    if (refused) return refused
    const hooks = [...ctx.listeners.get('tools/execute')]
    const next = async () => {
      if (hooks.length === 1) await before?.()
      if (hooks.length > 0) return hooks.shift()(exec, next)
      const full = rt.hasFullAccess(exec.agent)
      await during?.()
      return [full, rt.isFullAccessSession(exec.agent)]
    }
    return next()
  }
  // What DSH runs before each step and each tool call.
  const hook = async (event, payload) => {
    const list = ctx.listeners.get(event) ?? []
    const run = async i => (i < list.length ? list[i](payload, () => run(i + 1)) : entered)
    return run(0)
  }
  const entered = { kind: 'enter', messages: [] }
  const step = id => hook('agent/pre-step', { agent: agentOf(id), step: 1, messages: [], signal: AbortSignal.timeout(60_000) })
  const beforeTool = (id, name = 'bash') => hook('tools/pre-execute', { agent: agentOf(id), name, arguments: {} })
  const permission = (id = 'b') => rt.presetFor(rt.botOf(id), undefined, id)
  // A background command: started in the turn that runs, and what the Bot is told when it ends.
  const running = new Map()
  rt.runningJobs = id => [...running].filter(([, owner]) => owner === id).map(([jobId]) => ({ id: jobId, status: 'running' }))
  const job = (jobId, id = 'b', script) => {
    running.set(jobId, id)
    emit(id, 'job/registered', { owner: id, jobId, toolCall: { callId: `${jobId}-call`, rootCallId: script ?? `${jobId}-call` } })
    return { content: textBlock(`background job ${jobId} (bash: make) finished [status: completed]`), source: { kind: 'tool-jobs', form: 'notice' } }
  }
  // A script that goes on by itself, as `run_code` keeps it. `ends` is what the Bot is told then.
  const scripts = new Map()
  rt.runningScripts = id => [...scripts].filter(([, run]) => run.id === id).map(([toolCallId, run]) => ({ toolCallId, own: run.own, status: 'running' }))
  rt.isOwnScript = (id, callId) => (scripts.get(callId)?.id === id ? scripts.get(callId).own : undefined)
  const script = (callId, id = 'b') => {
    const own = rt.ownWork(id)
    scripts.set(callId, { id, own })
    return () => {
      scripts.delete(callId)
      return { content: textBlock(`[Background script ${callId} completed]`), source: { kind: 'code-mode', internal: true, ...(own ? { own } : {}) } }
    }
  }
  // A turn of its own: started here, and running from its first step.
  const ownTurn = async (id = 'b') => {
    worked(id)
    const { message } = await until(() => started('own-time').find(item => item.sessionId === id), 'own time')
    open(id, message)
    await step(id)
    return message
  }
  return { ctx, modes, policies, job, running, script, guard, runs, call, step, beforeTool, permission, ownTurn, rt, home, presets, gate, steps, started, until, open, claim, say, end: finish, movesOn, userWrites, worked, comeBack, emit, agentOf, close, shown, bot: () => rt.botOf('b'), view: () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')) }
}

test('a Bot gets one turn of its own after the user worked with it and left', async (t) => {
  const host = await start(t)
  host.worked()
  const [{ sessionId, message }] = await host.until(() => host.started('own-time').length > 0 && host.started('own-time'), 'own time')
  assert.equal(sessionId, 'b')
  assert.match(message.content[0].text, /^\[Your own time · nobody asked for anything\]\n/)
  host.open('b', message)
  host.say('b', 'The tests you skipped now pass.', 'bash')
  host.end('b')
  await delay(120)
  assert.equal(host.started('own-time').length, 1)
  assert.deepEqual(host.rt.state.exchangeTurns.b ?? [], [])
  // The next piece of work with the user earns the next one.
  host.worked()
  await host.until(() => host.started('own-time').length === 2, 'own time after more work')
})

test('a turn with nothing worth doing stays out of the chat', async (t) => {
  const host = await start(t)
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  const turn = host.open('b', host.started('own-time')[0].message)
  host.say('b', undefined, 'read')
  host.say('b', '[PASS]')
  host.end('b')
  assert.deepEqual(host.rt.state.exchangeTurns.b, [turn])
})

test('no turn of its own without work, when switched off, or while the user has something to answer', async (t) => {
  await t.test('only talk', async (t) => {
    const host = await start(t)
    host.open('b', host.userWrites('b', 'Thanks')); host.say('b', 'Any time.'); host.end('b')
    await delay(120)
    assert.equal(host.steps.length, 0)
  })
  await t.test('a scheduled reminder that did work', async (t) => {
    const host = await start(t)
    host.open('b', { content: textBlock('Check the file'), source: { kind: 'schedule' } }); host.say('b', 'Checked.', 'write'); host.end('b')
    await delay(120)
    assert.equal(host.bot().pace?.owed, undefined)
    assert.equal(host.started('own-time').length, 0)
  })
  await t.test('stopped by the user', async (t) => {
    const host = await start(t)
    host.open('b', host.userWrites('b')); host.say('b', 'On it.', 'write'); host.end('b', { kind: 'aborted', reason: { kind: 'user' } })
    await delay(120)
    assert.equal(host.steps.length, 0)
  })
  await t.test('off for the Bot', async (t) => {
    const host = await start(t, { bot: { initiative: false } })
    host.worked()
    await delay(120)
    assert.equal(host.steps.length, 0)
    assert.equal(host.bot().pace.owed, undefined)
  })
  await t.test('off for the team, on for the Bot', async (t) => {
    const host = await start(t, { bot: { initiative: true }, prefs: { initiative: false } })
    host.worked('a')
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    await delay(80)
    assert.deepEqual(host.steps.map(step => step.sessionId), ['b'])
  })
  await t.test('an open question', async (t) => {
    const host = await start(t)
    host.worked()
    host.rt.state.questions.b = { id: 'q1', question: 'Which one?', askedAt: 1 }
    await delay(120)
    assert.equal(host.steps.length, 0)
    delete host.rt.state.questions.b
    await host.until(() => host.started('own-time').length === 1, 'own time once answered')
  })
})

const FULL = { permission: 'danger-full-access' }

test('what nobody asked for runs on review where the Bot has Full access', async (t) => {
  await t.test('from the first step until the user writes', async (t) => {
    const host = await start(t, { bot: FULL })
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    host.open('b', host.started('own-time')[0].message)
    assert.deepEqual(host.presets.splice(0), ['b=workspace-write'], 'the model is told before its first step')
    await host.step('b')
    await host.beforeTool('b')
    assert.equal(host.permission(), 'review')
    assert.deepEqual(host.presets, [], 'written once, and never as a policy by itself: DSH tells the Bot that the user did that')
    host.say('b', 'Done.', 'bash'); host.end('b')
    await delay(0)
    assert.deepEqual(host.presets, ['b=danger-full-access'], 'and given back once it is over')
    assert.equal(host.bot().pace.held, undefined)
    await host.open('b', host.userWrites('b', 'Thanks, now ship it'))
    await host.step('b')
    assert.equal(host.permission(), 'danger-full-access')
    assert.equal(host.presets.length, 1)
    assert.equal(host.bot().pace.held, undefined)
  })
  await t.test('and from the next tool call when the user joins', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    host.presets.length = 0
    host.emit('b', 'user/message', { ...host.userWrites('b', 'Go ahead'), id: 'joined' })
    assert.equal(host.permission(), 'danger-full-access')
    await host.beforeTool('b')
    assert.deepEqual(host.presets, ['b=danger-full-access'])
  })
  await t.test('also after a restart', async (t) => {
    const first = await start(t, { bot: FULL })
    await first.ownTurn()
    await first.until(() => first.view().bots.b.pace?.held?.b === 'danger-full-access', 'saved')
    await first.close()
    const host = await start(t, { home: first.home, times: { quietMs: 60_000 } })
    host.modes.set('b', 'workspace-write')
    host.policies.set('b', 'ask')
    host.open('b', host.userWrites('b', 'Morning'))
    await host.step('b')
    assert.deepEqual(host.presets, ['b=danger-full-access'])
  })
  await t.test('also when the turn was lost', async (t) => {
    const host = await start(t, { bot: FULL, times: { lostMs: 30 } })
    await host.ownTurn()
    await host.step('b')
    assert.equal(host.modes.get('b'), 'workspace-write')
    host.rt.live.get('b').turn = undefined
    await host.until(() => host.bot().pace.turn === undefined, 'the turn given up')
    assert.equal(host.modes.get('b'), 'danger-full-access')
    assert.equal(host.bot().pace.held, undefined)
  })
  await t.test('but not while a script of that work still runs', async (t) => {
    const host = await start(t, { bot: FULL, times: { lostMs: 30 } })
    await host.ownTurn()
    host.script('s1')
    host.rt.live.get('b').turn = undefined
    await host.until(() => host.bot().pace.turn === undefined, 'the turn given up')
    assert.equal(host.modes.get('b'), 'workspace-write')
    assert.equal(host.guard('bash', {}, 's1'), undefined, 'the script goes on')
  })
  await t.test('in its own chat only', async (t) => {
    const host = await start(t, { bot: FULL })
    host.rt.chatOwners.set('job', 'b')
    host.rt.taskOwners.set('job', { botId: 'b', taskId: 't1' })
    await host.ownTurn()
    host.presets.length = 0
    assert.equal(host.permission(), 'review')
    assert.equal(host.rt.presetFor(host.bot(), undefined, 'job'), 'danger-full-access')
    assert.equal(host.rt.presetFor(host.bot(), host.rt.roomOf('g'), 'gb'), 'danger-full-access')
    await host.step('job')
    assert.deepEqual(host.presets, [])
  })
  await t.test('also when its turn starts long after it was sent', async (t) => {
    const host = await start(t, { bot: FULL, times: { lostMs: 30 } })
    host.worked()
    await host.until(() => host.started('own-time').length === 1 && host.bot().pace.turn === undefined, 'the turn given up')
    host.open('b', host.started('own-time')[0].message)
    await host.step('b')
    assert.equal(host.permission(), 'review')
    host.comeBack({ in_minutes: 5, for: 'Look again' })
    await host.until(() => host.bot().pace.next !== undefined, 'the return')
    host.end('b', { kind: 'aborted', reason: { kind: 'user' } })
    assert.equal(host.bot().pace.next, undefined, 'stopping it calls the return off')
  })
  await t.test('a change the user makes meanwhile stands', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    host.presets.length = 0
    await host.rt.setPermission(host.bot(), 'workspace-write')
    assert.equal(host.permission(), 'workspace-write')
    await host.step('b')
    assert.deepEqual(host.presets.filter(item => item.startsWith('b')), ['b=workspace-write'])
    assert.equal(host.bot().pace.held, undefined)
  })
  await t.test('also when the user picks Full access again meanwhile', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    host.presets.length = 0
    await host.rt.setPermission(host.bot(), 'danger-full-access')
    await host.step('b')
    assert.deepEqual(host.presets.filter(item => item.startsWith('b')), ['b=danger-full-access', 'b=workspace-write'])
  })
  await t.test('what the user made stricter by hand stays so', async (t) => {
    const host = await start(t, { bot: FULL })
    const now = () => [host.modes.get('b'), host.policies.get('b')]
    // Before: nothing is written, and its requests still go to the user.
    host.modes.set('b', 'read-only')
    host.policies.set('b', 'ask')
    await host.ownTurn()
    await host.beforeTool('b')
    assert.deepEqual(now(), ['read-only', 'ask'])
    assert.equal(host.rt.reviewedByModel(host.bot(), undefined, 'b'), false)
    host.end('b')
    await host.open('b', host.userWrites('b'))
    await host.beforeTool('b')
    assert.deepEqual(now(), ['read-only', 'ask'])
    host.end('b')
    // Full access that asks first comes back as just that.
    host.modes.set('b', 'danger-full-access')
    const open = async (own) => {
      await host.open('b', own ? { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'own-time', own: true, exchangeId: 'x' } } : host.userWrites('b'))
      await host.beforeTool('b')
    }
    await open(true)
    assert.deepEqual(now(), ['workspace-write', 'ask'])
    assert.equal(host.rt.reviewedByModel(host.bot(), undefined, 'b'), true)
    host.end('b')
    await open(false)
    assert.deepEqual(now(), ['danger-full-access', 'ask'])
    host.end('b')
    // Meanwhile.
    await open(true)
    host.modes.set('b', 'read-only')
    await host.beforeTool('b')
    assert.equal(host.rt.reviewedByModel(host.bot(), undefined, 'b'), false, 'what goes beyond that is for the user to allow')
    host.end('b')
    await open(false)
    assert.deepEqual(now(), ['read-only', 'ask'])
    assert.equal(host.bot().pace.held, undefined)
  })
  await t.test('also when it is the very sandbox it is held on, of which DSH notes only the command', async (t) => {
    const host = await start(t, { bot: FULL })
    let count = 0
    const picks = (args, { name = 'permission', kind = 'success' } = {}) => {
      const commandId = `c${count += 1}`
      host.emit('b', 'command/run', { commandId, name, args, source: { kind: 'user' } })
      host.emit('b', 'command/done', { commandId, kind })
    }
    const held = () => host.bot().pace.held?.b
    await host.ownTurn()
    // What is no such choice changes nothing, nor does one that is refused, as in every Bot's chat
    // unless the host is set up otherwise (agent-commands.js).
    for (const args of ['', undefined, 'no-such', 'danger-full-access']) picks(args)
    picks('workspace-write', { name: 'compact' })
    picks(' workspace-write ', { kind: 'error' })
    assert.equal(held(), 'danger-full-access')
    picks(' workspace-write ')
    assert.equal(held(), undefined)
    await host.until(() => host.view().bots.b.pace?.held === undefined, 'saved')
    host.presets.length = 0
    await host.beforeTool('b')
    assert.equal(host.rt.reviewedByModel(host.bot(), undefined, 'b'), false, 'what goes beyond that is for the user to allow')
    host.end('b')
    await host.open('b', host.userWrites('b'))
    await host.beforeTool('b')
    assert.deepEqual([host.modes.get('b'), host.presets], ['workspace-write', []], 'nothing is given back')
  })
  await t.test('and the host goes on when it cannot be held, but the turn does not', async (t) => {
    const host = await start(t, { bot: FULL })
    const get = host.ctx.get
    host.ctx.get = key => (key === 'sandboxPolicy' ? undefined : get(key))
    await host.open('b', { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'request', own: true, exchangeId: 'x' } })
    assert.equal(host.permission(), 'review')
    await assert.rejects(host.step('b'), /review is unavailable/)
    await assert.rejects(host.beforeTool('b'), /review is unavailable/)
  })
  await t.test('other presets stay as they are', async (t) => {
    const host = await start(t, { bot: { permission: 'workspace-write' } })
    host.modes.set('b', 'workspace-write')
    await host.ownTurn()
    assert.equal(host.permission(), 'workspace-write')
    assert.deepEqual(host.presets, [])
  })
  await t.test('Full access the user gave the chat by hand counts too, and comes back', async (t) => {
    for (const permission of ['workspace-write', undefined]) {
      const host = await start(t, { bot: { permission } })
      assert.deepEqual([host.modes.get('b'), host.permission()], [undefined, permission], 'the chat has full access, the Bot is not set to it')
      await host.ownTurn()
      assert.equal(host.modes.get('b'), 'workspace-write')
      assert.equal(host.permission(), 'review')
      assert.equal(host.rt.reviewedByModel(host.bot(), undefined, 'b'), true)
      // Given again in the middle of it.
      host.modes.set('b', 'danger-full-access')
      host.policies.set('b', 'never')
      await host.beforeTool('b')
      assert.equal(host.modes.get('b'), 'workspace-write')
      host.end('b')
      await delay(5)
      assert.deepEqual([host.modes.get('b'), host.policies.get('b')], ['danger-full-access', 'never'])
      assert.equal(host.permission(), permission)
      assert.equal(host.bot().pace.held, undefined)
    }
  })
  await t.test('also for a call right after the user saved the permission anew', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    await host.rt.setPermission(host.bot(), 'danger-full-access')
    assert.equal(host.modes.get('b'), 'danger-full-access')
    // What the reviewing model needs to know is gathered only where it is asked.
    const { reviewedByModel } = host.rt
    const asked = []
    host.rt.reviewedByModel = (...args) => { asked.push(reviewedByModel(...args)); return asked.at(-1) }
    await host.beforeTool('b')
    assert.equal(host.modes.get('b'), 'workspace-write')
    assert.ok(asked.length > 0)
    assert.ok(asked.every(Boolean), `each time: ${asked}`)
  })
  await t.test('and without a way to review it is not woken at all', async (t) => {
    const host = await start(t, { bot: { permission: 'workspace-write' } })
    host.agentOf('b')
    assert.doesNotThrow(() => host.rt.checkOwnWork(host.bot()))
    const { get } = host.ctx
    host.ctx.get = key => (key === 'permissionPresets' ? undefined : get(key))
    assert.throws(() => host.rt.checkOwnWork(host.bot()), /review is unavailable/)
    host.modes.set('b', 'workspace-write')
    assert.doesNotThrow(() => host.rt.checkOwnWork(host.bot()))
  })
})

test('a Bot that must not work by itself is not promised a return in work a teammate began', async (t) => {
  const host = await start(t, { bot: { initiative: false } })
  const ask = own => ({ content: textBlock('Check the build'), source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'a', exchangeId: `x${own}`, ...(own ? { own } : {}) } })
  host.open('b', ask(true))
  await assert.rejects(host.comeBack({ in_minutes: 10, for: 'See the build' }), /^Error: Not set: .*Finish it now/)
  assert.equal(host.bot().pace.next, undefined)
  assert.equal(await host.comeBack({ in_minutes: 0 }), 'You had no return set.')
  host.end('b')
  host.open('b', ask(false))
  assert.match(await host.comeBack({ in_minutes: 10, for: 'See the build' }), /^You will be back at/)
  host.end('b')
  await delay(30)
  assert.equal(host.bot().pace.next.for, 'See the build', 'and that one stays')
})

test('what takes long to prepare is not taken for lost', async (t) => {
  const host = await start(t, { times: { lostMs: 20 } })
  const save = host.rt.save
  host.rt.save = async () => { await delay(150); return save() }
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  await host.until(() => host.bot().pace.turn === undefined, 'given up once it was sent and did not run')
})

test('work the Bot began by itself stays its own when it goes on later', async (t) => {
  await t.test('a command that ends wakes it on review, and its return is its own', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    const ends = host.job('j1')
    host.say('b', 'Building.', 'bash'); host.end('b')
    await host.open('b', ends)
    assert.equal(host.permission(), 'review')
    await host.comeBack({ in_minutes: 5, for: 'See the build' })
    assert.equal(host.bot().pace.next.own, true)
    host.end('b')
    assert.equal(host.bot().pace.begun, undefined, 'it is over')
  })
  await t.test('also when the user has written since, but not what the user then has it do', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    const before = host.job('before')
    host.emit('b', 'user/message', { ...host.userWrites('b', 'And build it'), id: 'joined' })
    const after = host.job('after')
    host.end('b')
    await host.open('b', before)
    assert.equal(host.permission(), 'review')
    host.end('b')
    await host.open('b', after)
    assert.equal(host.permission(), 'danger-full-access')
    await host.comeBack({ in_minutes: 5, for: 'See the build' })
    assert.equal(host.bot().pace.next.own, undefined)
  })
  await t.test('also when a restart cuts off the turn that started it', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    // What was to be saved so far is, so only the command itself can have it saved again.
    await host.rt.save()
    const ends = host.job('j1')
    const saved = () => JSON.parse(readFileSync(join(host.home, 'state.json'), 'utf8'))
    await host.until(() => saved().bots.b.pace.begun?.includes('j1'), 'the command noted')
    writeFileSync(join(host.home, 'cut-off.json'), JSON.stringify(saved()))
    await host.close()
    writeFileSync(join(host.home, 'state.json'), readFileSync(join(host.home, 'cut-off.json')))
    const again = await start(t, { home: host.home })
    await again.open('b', ends)
    assert.equal(again.permission(), 'review')
  })
  await t.test('what the user set up runs as the user set it up, and so does what it starts', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    const server = host.job('server')
    host.end('b')
    assert.equal(host.permission(), 'danger-full-access')
    await host.open('b', { content: textBlock('Send the report'), source: { kind: 'schedule' } })
    assert.equal(host.permission(), 'danger-full-access')
    const report = host.job('report')
    host.end('b')
    await host.open('b', report)
    assert.equal(host.permission(), 'danger-full-access')
    host.end('b')
    for (const role of ['come-back', 'event']) {
      await host.open('b', { content: textBlock('Back'), source: { kind: SOURCE_KIND, role, exchangeId: role } })
      assert.equal(host.permission(), 'danger-full-access', role)
      host.end('b')
    }
    await host.open('b', server)
    assert.equal(host.permission(), 'review')
  })
  await t.test('what comes in while it works does not change whose turn it is', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    const ends = host.job('j1')
    host.end('b')
    const turn = host.open('b', { content: textBlock('Send the report'), source: { kind: 'schedule' } })
    await delay(1)
    for (const claimed of host.ctx.listeners.get('agent/inbox/claimed')) claimed({ agent: host.agentOf('b'), turn, message: ends })
    assert.equal(host.permission(), 'danger-full-access')
  })
  await t.test('only what can still wake it is kept', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    for (const id of ['done', 'waiting', 'runs']) host.job(id)
    const waiting = { content: textBlock('background job waiting (bash: make) finished [status: completed]'), source: { kind: 'tool-jobs', form: 'notice' } }
    host.running.delete('done'); host.running.delete('waiting')
    host.agentOf('b').inbox.nextStep.push(waiting)
    host.end('b')
    assert.deepEqual(host.bot().pace.begun, ['waiting', 'runs'])
  })
  await t.test('also when its end came in to a part of the chat that is over', async (t) => {
    const host = await start(t, { bot: { ...FULL, segments: [{ sessionId: 'old' }] } })
    await host.ownTurn()
    const ends = host.job('j1')
    host.running.delete('j1')
    host.agentOf('old').inbox.nextTurn.push(ends)
    host.end('b')
    host.agentOf('old').inbox.nextTurn.pop()
    host.open('b', ends)
    assert.equal(host.permission(), 'review')
  })
  await t.test('a teammate\'s answer to what it handed on', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' })
    host.end('b')
    const { message } = await host.until(() => host.steps.find(item => item.sessionId === 'a'), 'the request')
    host.open('a', message); host.say('a', 'Tidy now.'); host.end('a')
    const reply = await host.until(() => host.steps.find(item => item.sessionId === 'b' && item.message.source.role === 'reply'), 'the result')
    await host.open('b', reply.message)
    assert.equal(host.permission(), 'review')
  })
  await t.test('a teammate\'s question about it, and the answer it gets', async (t) => {
    const host = await start(t, { bot: FULL })
    host.rt.botOf('a').permission = 'danger-full-access'
    const steps = (id, role) => host.steps.find(item => item.sessionId === id && item.message.source.role === role)
    await host.ownTurn()
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' })
    host.end('b')
    await host.open('a', (await host.until(() => steps('a', 'request'), 'the request')).message)
    await host.call('ask_back', { question: 'Which notes?' }, 'a')
    host.end('a')
    await host.open('b', (await host.until(() => steps('b', 'ask_back'), 'the question')).message)
    assert.equal(host.permission(), 'review')
    await host.call('answer_work', { answer: 'The ones from May' })
    host.end('b')
    await host.open('a', (await host.until(() => steps('a', 'answer'), 'the answer')).message)
    assert.equal(host.permission('a'), 'review')
  })
  await t.test('but it does not answer for the user what came up in their work', async (t) => {
    const host = await start(t, { bot: FULL, times: { quietMs: 60_000 } })
    host.rt.botOf('a').permission = 'danger-full-access'
    const steps = (id, role) => host.steps.find(item => item.sessionId === id && item.message.source.role === role)
    const answer = args => host.call('answer_work', { answer: 'Delete them', ...args })
    host.open('b', host.userWrites('b'))
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' })
    host.end('b')
    await host.open('a', (await host.until(() => steps('a', 'request'), 'the request')).message)
    await host.call('ask_back', { question: 'Keep the old ones?' }, 'a')
    host.end('a')
    // The Bot leaves it to the user, and is at something of its own when it comes back to it.
    await host.open('b', (await host.until(() => steps('b', 'ask_back'), 'the question')).message)
    host.end('b')
    const [{ work }] = host.rt.needInputWorksFor('b')
    host.open('b', { content: textBlock('Your own time'), source: { kind: SOURCE_KIND, role: 'own-time', own: true, exchangeId: 'x1' } })
    for (const args of [{}, { work_id: work.ref }]) await assert.rejects(answer(args), /^Error: Not answered: this was handed on for what the user asked for/)
    await delay(20)
    assert.equal(host.rt.needInputWorksFor('b').length, 1)
    assert.equal(steps('a', 'answer'), undefined)
    // Once they say so, it does.
    host.open('b', host.userWrites('b', 'Delete them'))
    await answer()
    await host.open('a', (await host.until(() => steps('a', 'answer'), 'the answer')).message)
    assert.equal(host.permission('a'), 'danger-full-access')
  })
  await t.test('a result nobody asked for, taken in with one the user asked for', async (t) => {
    const host = await start(t, { bot: FULL })
    const results = []
    for (const [own, goal] of [[true, 'Tidy the notes'], [false, 'Check the numbers']]) {
      if (own) await host.ownTurn()
      else host.open('b', { content: textBlock('Send the report'), source: { kind: 'schedule' } })
      await host.call('delegate_work', { to: 'Chief', goal })
      host.end('b')
      const call = host.rt.coordDb.listCalls({ limit: null }).find(item => item.meta.own === (own ? true : undefined))
      results.push({ kind: 'result', callId: call.callId, payload: { role: 'reply' } })
    }
    const work = { kind: 'foreground', botId: 'b', workId: 'fg:b' }
    assert.deepEqual(results.map(message => host.rt.tellsOfOwnWork(work, message)), [true, false])
    // What the user writes later is about something else, for all the host can tell.
    host.open('b', host.userWrites('b'))
    assert.equal(host.rt.tellsOfOwnWork(work, results[0]), true)
  })
  await t.test('and it leaves nothing on a teammate once that is done', async (t) => {
    const host = await start(t, { bot: FULL })
    host.rt.botOf('a').permission = 'danger-full-access'
    const ask = own => ({ content: textBlock('Tidy the notes'), source: { kind: SOURCE_KIND, role: 'request', senderSessionId: 'b', exchangeId: `x${own}`, ...(own ? { own } : {}) } })
    await host.open('a', ask(true))
    assert.equal(host.permission('a'), 'review')
    host.end('a')
    assert.equal(host.permission('a'), 'danger-full-access')
    host.open('a', ask(false))
    const ends = host.job('j1', 'a')
    host.end('a')
    await host.open('a', ends)
    assert.equal(host.permission('a'), 'danger-full-access')
  })
  await t.test('and it is over when its second try is called off, without touching what runs by then', async (t) => {
    for (const next of [false, true]) {
      const host = await start(t)
      host.rt.botOf('a').permission = 'danger-full-access'
      let asked = 0
      host.rt.rotateCoordRetryDelivery = () => { asked += 1; return false }
      const claim = { coordWorkId: 'w1', coordClaimToken: 'c1', coordDeliveryKey: 'd1' }
      const request = exchangeId => ({ content: textBlock('Tidy the notes'), source: { kind: SOURCE_KIND, role: 'request', own: true, senderSessionId: 'b', exchangeId, ...claim } })
      host.open('a', request('x1'))
      assert.equal(host.permission('a'), 'review')
      host.say('a', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
      host.end('a')
      assert.equal(host.permission('a'), 'review', 'still the same work')
      if (next) host.open('a', request('x2'))
      await host.until(() => asked === 1, 'the second try called off')
      await delay(5)
      assert.equal(host.permission('a'), next ? 'review' : 'danger-full-access')
      assert.equal(host.started('retry').length, 0)
    }
  })
  await t.test('what a restart cut off goes on as what it was', async (t) => {
    for (const own of [true, false]) {
      const first = await start(t, { bot: FULL })
      if (own) await first.ownTurn()
      else first.open('b', first.userWrites('b'))
      await first.rt.save()
      await first.close()
      const host = await start(t, { home: first.home, times: { quietMs: 60_000 } })
      await host.open('b', { content: textBlock('Go on'), source: { kind: SOURCE_KIND, role: 'resume', resumed: true, exchangeId: 'r' } })
      assert.equal(host.permission(), own ? 'review' : 'danger-full-access')
    }
  })
  await t.test('also when the user wrote before it goes on', async (t) => {
    for (const own of [true, undefined]) {
      const host = await start(t, { bot: FULL })
      host.open('b', host.userWrites('b')); host.end('b')
      await host.open('b', { content: textBlock('Go on'), source: { kind: SOURCE_KIND, role: 'resume', resumed: true, ...(own ? { own } : {}), exchangeId: 'r' } })
      assert.equal(host.permission(), own ? 'review' : 'danger-full-access')
    }
  })
  await t.test('what is tried again with nothing new to say, too', async (t) => {
    for (const own of [true, undefined]) {
      const host = await start(t, { bot: FULL, times: { quietMs: 60_000 } })
      host.rt.config.coordTransientRetryDelaysMs = [5]
      const sent = () => host.steps.filter(item => item.sessionId === 'b')
      host.open('a', own ? { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'own-time', own, exchangeId: 'x1' } } : host.userWrites('a'))
      await host.call('delegate_work', { to: 'Writer', goal: 'Check the links' }, 'a')
      host.end('a')
      host.open('b', (await host.until(() => sent()[0], 'the request')).message)
      host.end('b', { kind: 'error', error: { code: 'HTTP_429', status: 429, message: 'rate limited' } })
      const { message } = await host.until(() => sent()[1], 'the second try')
      assert.equal(message.content[0].text, '(continue work)')
      assert.equal(message.source.own, own)
      host.open('b', message)
      assert.equal(host.permission(), own ? 'review' : 'danger-full-access')
    }
  })
  await t.test('what moves to a new part of the chat goes on as what it is by then', async (t) => {
    for (const joined of [false, true]) {
      const host = await start(t, { bot: FULL })
      const message = await host.ownTurn()
      if (joined) host.emit('b', 'user/message', { ...host.userWrites('b', 'Go ahead'), id: 'joined' })
      host.movesOn('b')
      await host.open('b', { content: textBlock('Go on'), source: { ...message.source, handoff: true, resume: true } })
      assert.equal(host.permission(), joined ? 'danger-full-access' : 'review')
      assert.equal(host.bot().pace.turn?.exchangeId, message.source.exchangeId, 'not over yet')
      // The chat is moving on again when it ends: that is not this turn's doing.
      host.rt.isSwitchingPart = () => true
      host.end('b')
      assert.equal(host.bot().pace.turn, undefined, 'over there')
      assert.equal(host.rt.ownWork('b'), false)
    }
  })
  await t.test('what the user answers on a card counts as what they write', async (t) => {
    const host = await start(t, { bot: FULL })
    const answer = { content: textBlock('Yes'), source: { kind: REPLY_KIND, callId: 'c' } }
    const own = { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'reply', own: true, exchangeId: 'x' } }
    for (const listener of host.ctx.listeners.get('agent/inbox/claimed')) for (const message of [own, answer]) listener({ agent: host.agentOf('b'), turn: 1, message })
    await delay(0)
    assert.equal(host.permission(), 'danger-full-access')
  })
  await t.test('a message DSH names no turn for', async (t) => {
    const host = await start(t, { bot: FULL })
    for (const claimed of host.ctx.listeners.get('agent/inbox/claimed')) claimed({ agent: host.agentOf('b'), message: host.userWrites('b') })
    assert.equal(host.permission(), 'danger-full-access')
  })
  await t.test('a teammate it hands work to was not asked by the user either', async (t) => {
    const host = await start(t, { bot: FULL })
    host.rt.botOf('a').permission = 'danger-full-access'
    await host.ownTurn()
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' })
    const { message } = await host.until(() => host.steps.find(item => item.sessionId === 'a'), 'the request')
    assert.equal(message.source.own, true)
    await host.open('a', message)
    assert.equal(host.permission('a'), 'review')
  })
  await t.test('a request on the user\'s behalf is asked for', async (t) => {
    const host = await start(t, { bot: FULL })
    host.rt.botOf('a').permission = 'danger-full-access'
    host.open('b', host.userWrites('b'))
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' })
    const { message } = await host.until(() => host.steps.find(item => item.sessionId === 'a'), 'the request')
    assert.equal(message.source.own, undefined)
    await host.open('a', message)
    assert.equal(host.permission('a'), 'danger-full-access')
  })
  await t.test('it says nothing to others in the user\'s name', async (t) => {
    const { X_TOOL_NAMES } = await import('../src/host/connectors/x/index.js')
    // The rest only reads. A bookmark nobody else sees, and it can be taken back.
    const speaks = X_TOOL_NAMES.filter(name => !/^x_(get|search)_|^x_bookmark_post$/.test(name))
    assert.equal(speaks.length, 5)
    const host = await start(t)
    await host.ownTurn()
    for (const name of X_TOOL_NAMES) {
      if (speaks.includes(name)) assert.match(host.guard(name), /^The user has not asked for this, so nothing goes out in their name/, name)
      else assert.equal(host.guard(name), undefined, name)
    }
    host.end('b')
    host.open('b', host.userWrites('b', 'Post it'))
    for (const name of speaks) assert.equal(host.guard(name), undefined, name)
  })
  await t.test('it leaves the team and its groups as they are, and sets up no schedule', async (t) => {
    const host = await start(t)
    const { guard } = host
    const TEAM = [
      'create_bot', 'update_bot', 'stop_bot', 'create_group', 'update_group', 'delete_group', 'delete_section',
      'save_capability', 'delete_capability', 'attach_capability', 'detach_capability', 'post_to_group',
    ].map(name => [name, { intent: 'notice' }])
    for (const [name, looks] of [['group_goal', 'show'], ['group_todo', 'list']]) {
      const { action } = host.rt.teamTools.find(tool => tool.name === name).parameters.properties
      for (const each of action.enum) if (each !== looks) TEAM.push([name, { action: each }])
    }
    assert.ok(TEAM.length > 24)
    for (const [name] of TEAM) assert.ok(host.rt.teamTools.some(tool => tool.name === name), `${name} is a tool`)
    await host.ownTurn()
    for (const [name, args] of TEAM) assert.match(guard(name, args) ?? '', /the team, its groups and what they share stay as they are/, `${name} ${args.action ?? ''}`)
    for (const [name, action] of [['group_goal', 'show'], ['group_todo', 'list'], ['delegate_work'], ['ask_user'], ['list_bots']]) assert.equal(guard(name, { action }), undefined, name)
    assert.match(guard(), /come_back/)
    assert.match(guard('schedule_edit', { action: 'delete', id: 's' }), /come_back/)
    for (const name of ['watch', 'unwatch']) assert.match(guard(name, { kind: 'github' }), /come_back/, `${name} would wake it as if the user had asked`)
    assert.match(guard('subagent'), /do not start subagents/, 'nothing it could leave running unmarked')
    host.end('b')
    host.open('b', host.userWrites('b'))
    for (const [name, args] of [['schedule_create', {}], ['watch', { kind: 'github' }], ...TEAM]) assert.equal(guard(name, args), undefined, name)
  })
  await t.test('and what the team and other Bots remember', async (t) => {
    const host = await start(t, { times: { quietMs: 60_000 } })
    const remember = (scope, name = 'bot_remember') => host.call(name, { text: `Ships on Fridays (${scope})`, entry: 'Ships', scope }, 'a')
    host.open('a', { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'own-time', own: true, exchangeId: 'x' } })
    assert.equal(host.rt.ownWork('a'), true)
    for (const scope of ['team', host.bot().name]) {
      await assert.rejects(remember(scope), /stays as it is/, scope)
      await assert.rejects(remember(scope, 'bot_forget'), /stays as it is/, scope)
    }
    assert.match(await remember('own'), /your memory/)
    host.end('a')
    await delay(5)
    host.open('a', host.userWrites('a'))
    for (const scope of ['team', host.bot().name]) assert.doesNotMatch(await remember(scope), /stays as it is/)
  })
  await t.test('a busy teammate with Full access takes it up in its own chat afterwards, still under review', async (t) => {
    const host = await start(t)
    host.rt.botOf('a').permission = 'danger-full-access'
    host.open('a', host.userWrites('a', 'Write the notes'))
    assert.equal(host.permission('a'), 'danger-full-access')
    await host.ownTurn()
    await host.call('delegate_work', { to: 'Chief', goal: 'Check the links' })
    await delay(30)
    assert.equal(host.permission('a'), 'danger-full-access', 'not while the user\'s work runs')
    host.say('a', 'Written.'); host.end('a')
    const { message, sessionId } = await host.until(() => host.steps.find(item => item.message.source?.role === 'request'), 'the request')
    assert.equal(sessionId, host.rt.chatOf('a'))
    assert.equal(host.rt.taskOwners.size, 0)
    host.open('a', message)
    assert.equal(host.permission('a'), 'review')
    host.end('a')
    await delay(5)
    assert.equal(host.permission('a'), 'danger-full-access')
  })
  await t.test('it calls off only what it handed on itself', async (t) => {
    const host = await start(t, { times: { quietMs: 60_000 } })
    const handOn = goal => host.call('delegate_work', { to: 'Chief', goal })
    const open = () => host.rt.openWorksBetween('b', 'a').length
    const asks = { content: textBlock('Check the links'), source: { kind: 'bot', role: 'request', own: true, senderSessionId: 'a', exchangeId: 'x1' } }
    host.open('b', host.userWrites('b'))
    await handOn('Check the numbers')
    host.end('b')
    await delay(5)
    host.open('b', asks)
    assert.match(await host.call('cancel_work', { target: 'Chief' }), /^Not cancelled: this was handed on for what the user asked for/)
    assert.equal(open(), 1)
    await handOn('Check the links')
    assert.equal(open(), 2)
    assert.match(await host.call('cancel_work', { target: 'Chief' }), /^Cancelled #?\S+ silently/)
    assert.equal(open(), 1)
    host.end('b')
    await delay(5)
    host.open('b', host.userWrites('b'))
    assert.match(await host.call('cancel_work', { target: 'Chief' }), /^Cancelled /)
    assert.equal(open(), 0)
  })
  await t.test('nor what another Bot handed on by itself', async (t) => {
    const host = await start(t, { times: { quietMs: 60_000 } })
    const third = await host.rt.createBot({ name: 'Third', description: 'Checks' })
    const alone = (id, exchangeId) => host.open(id, { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'own-time', own: true, exchangeId } })
    alone('b', 'x1')
    await host.call('delegate_work', { to: 'Third', goal: 'Check the links' })
    const open = () => host.rt.openWorksBetween('b', third.id).length
    assert.equal(open(), 1)
    host.end('b')
    alone('a', 'x2')
    assert.match(await host.call('cancel_work', { target: 'Third' }, 'a'), /^Not cancelled/)
    assert.equal(open(), 1)
    host.end('a')
    await delay(5)
    host.open('a', host.userWrites('a'))
    assert.match(await host.call('cancel_work', { target: 'Third' }, 'a'), /^Cancelled /)
    assert.equal(open(), 0)
  })
})

test('a Bot has no turn of its own while a teammate still works for it', async (t) => {
  const host = await start(t)
  host.open('b', host.userWrites('b'))
  await host.call('delegate_work', { to: 'Chief', goal: 'Check the numbers' })
  host.say('b', 'Handed on.', 'write'); host.end('b')
  await delay(120)
  assert.equal(host.started('own-time').length, 0)
  const { message } = host.steps.find(item => item.sessionId === 'a')
  host.open('a', message); host.say('a', 'They add up.'); host.end('a')
  await host.until(() => host.steps.some(item => item.sessionId === 'b' && item.message.source.role === 'reply'), 'the result')
  host.open('b', host.steps.find(item => item.sessionId === 'b').message); host.say('b', 'All good.'); host.end('b')
  await host.until(() => host.started('own-time').length === 1, 'own time once it is back')
})

test('a user who writes, or switches it off, while the Bot is being woken gets no turn of its own', async (t) => {
  for (const [name, act, owed] of [
    ['writes', host => host.open('b', host.userWrites('b', 'One more thing')), undefined],
    ['switches it off', host => host.rt.updateBot('b', { initiative: false }), undefined],
  ]) {
    await t.test(name, async (t) => {
      const host = await start(t, { bot: { permission: 'danger-full-access' } })
      const { deliver } = host.rt
      let open
      let waking = false
      // The Bot's message is on the way when the user acts.
      host.rt.deliver = (options) => {
        host.gate.wait = new Promise((resolve) => { open = resolve })
        waking = true
        return deliver(options)
      }
      host.worked()
      await host.until(() => waking, 'the Bot being woken')
      await act(host)
      host.gate.wait = undefined
      open()
      await host.until(() => host.bot().pace.turn === undefined, 'the turn called off')
      await delay(60)
      assert.equal(host.started('own-time').length, 0)
      assert.equal(host.bot().pace.owed, owed)
      assert.equal(host.permission(), 'danger-full-access')
      assert.deepEqual(host.presets, [])
    })
  }
})

test('a return goes to a messaging chat only while that is where it was set and where the user last wrote', async (t) => {
  for (const [set, later, expected] of [['im', 'im', 'k'], ['im', undefined, undefined], [undefined, 'im', undefined], ['im', 'other', undefined]]) {
    const host = await start(t, { times: { minWaitMs: 0 } })
    const from = where => () => (where === undefined ? undefined : { connId: 'c', chatKey: where === 'im' ? 'k' : 'k2' })
    host.rt.captureImOrigin = from(set)
    host.open('b', host.userWrites('b', 'Watch the build'))
    await host.comeBack({ in_minutes: 0.002, for: 'See the build' })
    host.end('b')
    host.rt.captureImOrigin = from(later)
    host.open('b', host.userWrites('b', 'And this?')); host.say('b', 'Sure.'); host.end('b')
    const { message } = (await host.until(() => host.started('come-back')[0], 'the return'))
    assert.equal(message.source.imOrigin?.chatKey, expected, `${set} then ${later}`)
  }
})

test('a turn tried again stays the same turn: held, silent, then over', async (t) => {
  const host = await start(t, { bot: { permission: 'danger-full-access' } })
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  const { message } = host.started('own-time')[0]
  const first = host.open('b', message)
  host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
  host.end('b')
  await host.until(() => host.started('own-time').length === 2, 'the second try')
  const again = host.started('own-time')[1].message
  assert.equal(again.source.retried, true)
  assert.equal(again.source.exchangeId, message.source.exchangeId)
  assert.notEqual(again.source.idempotencyKey, message.source.idempotencyKey)
  const turn = host.open('b', again)
  assert.equal(host.permission(), 'review')
  host.say('b', '[PASS]')
  host.end('b')
  assert.deepEqual(host.rt.state.exchangeTurns.b, [first, turn])
  assert.equal(host.bot().pace.turn, undefined)
})

test('a turn of its own that moves to a new part before its first step begins there, not with the handover', async (t) => {
  const host = await start(t, { bot: { permission: 'danger-full-access' } })
  const message = await host.ownTurn()
  host.movesOn('b')
  host.open('b', { content: textBlock('What was said so far'), source: { kind: SOURCE_KIND, role: 'handoff', handoff: true, exchangeId: 'over' } })
  host.end('b')
  assert.equal(host.bot().pace.turn?.exchangeId, message.source.exchangeId)
  const first = host.open('b', message)
  assert.equal(host.permission(), 'review')
  host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
  host.end('b')
  await host.until(() => host.started('own-time').length === 2, 'the second try')
  const turn = host.open('b', host.started('own-time')[1].message)
  host.say('b', '[PASS]')
  host.end('b')
  assert.deepEqual(host.rt.state.exchangeTurns.b.slice(-2), [first, turn])
  assert.equal(host.bot().pace.turn, undefined)
})

test('a turn tried again after the user joined is answered, not hidden, and still ends', async (t) => {
  const host = await start(t)
  host.rt.captureImOrigin = () => ({ connId: 'c', chatKey: 'first' })
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  const { message } = host.started('own-time')[0]
  assert.equal(message.source.imOrigin.chatKey, 'first')
  host.open('b', message)
  host.emit('b', 'user/message', { ...host.userWrites('b', 'And this?'), id: 'joined' })
  host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
  host.end('b')
  await host.until(() => host.started('retry').length === 1, 'the second try')
  const again = host.started('retry')[0].message
  assert.equal(again.source.exchangeId, message.source.exchangeId)
  assert.equal(again.source.imOrigin, undefined, 'what was joined from elsewhere goes back to no messaging chat')
  host.open('b', again); host.say('b', 'Here it is.'); host.end('b')
  assert.equal(host.bot().pace.turn, undefined)
})

test('when the user last wrote, and from where, is kept for the next start', async (t) => {
  const host = await start(t, { times: { quietMs: 60_000 } })
  const saved = () => host.view().bots.b.pace ?? {}
  const talk = () => { host.open('b', host.userWrites('b', 'Thanks')); host.say('b', 'Any time.'); host.end('b') }
  host.rt.captureImOrigin = () => ({ connId: 'c', chatKey: 'k' })
  talk()
  await host.until(() => saved().imOrigin?.chatKey === 'k' && saved().userAt === host.bot().pace.userAt, 'the first message saved')
  const before = saved().userAt
  await delay(5)
  host.rt.captureImOrigin = () => undefined
  talk()
  await host.until(() => saved().userAt > before && saved().imOrigin === undefined, 'the second message saved')
})

test('what the user writes into a turn of the Bot\'s own is brought forward', async (t) => {
  const host = await start(t)
  const steered = []
  host.rt.steerQueued = (id, _ids, { kinds }) => { steered.push(id); assert.deepEqual([...kinds], ['user', REPLY_KIND]); return { steered: 1 } }
  const queue = () => host.emit('b', 'agent/inbox/spliced', { inserted: [{ id: 'q', ...host.userWrites('b') }], removedCount: 0 })
  host.open('b', host.userWrites('b')); queue(); host.say('b', 'Done.', 'write'); host.end('b')
  await delay(10)
  assert.deepEqual(steered, [])
  await host.until(() => host.started('own-time').length === 1, 'own time')
  host.open('b', host.started('own-time')[0].message)
  queue()
  await host.until(() => steered.length === 1, 'the message brought forward')
  assert.deepEqual(steered, ['b'])
  // Also when a command of that turn ends later and wakes the Bot to go on.
  const ends = host.job('j1')
  host.say('b', 'Building.', 'bash'); host.end('b')
  host.open('b', ends)
  queue()
  await host.until(() => steered.length === 2, 'the later message brought forward')
  host.emit('b', 'agent/inbox/spliced', { inserted: [{ id: 'a', content: textBlock('Yes'), source: { kind: REPLY_KIND, callId: 'c' } }], removedCount: 0 })
  await host.until(() => steered.length === 3, 'an answer on a card, too')
})

test('work nobody asked for leaves the return set for the user alone', async (t) => {
  const host = await start(t, { times: { quietMs: 60_000 } })
  const asks = exchangeId => ({ content: textBlock('Check the links'), source: { kind: 'bot', role: 'request', own: true, senderSessionId: 'a', exchangeId } })
  host.open('b', host.userWrites('b'))
  await host.comeBack({ in_minutes: 60, for: 'Check the build' })
  host.end('b')
  const set = structuredClone(host.bot().pace.next)
  await delay(5)
  host.open('b', asks('x1'))
  assert.equal(host.rt.ownWork('b'), true)
  await assert.rejects(host.comeBack({ in_minutes: 0 }), /what the user asked for \(Check the build\)/)
  await assert.rejects(host.comeBack({ in_minutes: 5, for: 'Check the links' }), /Go on with this then too/)
  assert.deepEqual(host.bot().pace.next, set)
  // The user joins: the work is theirs from here on, and so is the return.
  host.emit('b', 'user/message', { ...host.userWrites('b', 'Leave the build'), id: 'joined' })
  await host.comeBack({ in_minutes: 0 })
  assert.equal(host.bot().pace.next, undefined)
  host.end('b')
  // One of its own it may move and call off.
  await delay(5)
  host.open('b', asks('x2'))
  await host.comeBack({ in_minutes: 5, for: 'Check the links' })
  await host.comeBack({ in_minutes: 9, for: 'Check them again' })
  assert.equal(host.bot().pace.next.for, 'Check them again')
  await host.comeBack({ in_minutes: 0 })
  assert.equal(host.bot().pace.next, undefined)
})

test('the end of a command the user stopped leaves the Bot as the user set it', async (t) => {
  const host = await start(t, { bot: { permission: 'danger-full-access' } })
  await host.ownTurn()
  const ends = host.job('j1')
  host.say('b', 'Building.', 'bash'); host.end('b')
  host.rt.suppressToolJobs('b')
  host.open('b', ends)
  assert.equal(host.permission(), 'review')
  // Over before anything else gets a turn, which must not bring it back either.
  host.end('b', { kind: 'aborted', reason: { kind: 'hook', reason: 'ds-bot/stopped' } })
  await delay(5)
  assert.equal(host.rt.ownWork('b'), false)
  assert.equal(host.permission(), 'danger-full-access')
  assert.equal(host.bot().pace.held, undefined)
})

test('what starts in the chat while the Bot is being woken goes first, and the Bot\'s turn comes after it', async (t) => {
  for (const kind of ['own-time', 'come-back']) {
    const host = await start(t)
    const { deliver } = host.rt
    let open
    host.rt.deliver = (options) => {
      if (open === undefined) host.gate.wait = new Promise((resolve) => { open = resolve })
      return deliver(options)
    }
    if (kind === 'own-time') host.worked()
    else {
      host.open('b', host.userWrites('b'))
      await host.comeBack({ in_minutes: 60, for: 'See the build' })
      host.end('b')
      host.bot().pace.next.at = Date.now()
    }
    await host.until(() => open !== undefined, 'the Bot being woken')
    host.open('b', { content: textBlock('Weekly report'), source: { kind: 'schedule' } })
    host.gate.wait = undefined
    open()
    await host.until(() => host.bot().pace.turn === undefined, 'the turn put back')
    await delay(60)
    assert.equal(host.started(kind).length, 0, 'not into the turn that runs')
    host.say('b', 'The report.'); host.end('b')
    await host.until(() => host.started(kind).length === 1, `${kind} afterwards`)
  }
})

test('a turn of its own that came in together with something else is over with it', async (t) => {
  const host = await start(t, { bot: { permission: 'danger-full-access' }, times: { lostMs: 60_000 } })
  host.worked()
  const { message } = await host.until(() => host.started('own-time')[0], 'own time')
  const first = { content: textBlock('The links are fine'), source: { kind: 'bot', role: 'reply', exchangeId: 'x1', senderSessionId: 'a' } }
  host.open('b', first)
  for (const listener of host.ctx.listeners.get('agent/inbox/claimed')) listener({ agent: host.agentOf('b'), turn: host.rt.live.get('b').turn, message })
  assert.equal(host.permission(), 'review')
  // It moves to a new part of the chat in the middle, under the exchange it was given.
  host.movesOn('b')
  assert.notEqual(host.bot().pace.turn, undefined)
  host.open('b', { ...first, source: { ...first.source, handoff: true, resume: true } })
  host.say('b', 'Good.'); host.end('b')
  assert.equal(host.bot().pace.turn, undefined)
})

test('Full access comes back also when the permission is changed meanwhile and that writes nothing', async (t) => {
  for (const how of ['replaced by a newer change', 'refused']) {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    assert.equal(host.modes.get('b'), 'workspace-write')
    if (how === 'refused') {
      const service = host.ctx.get('permissionPresets')
      const { set } = service
      service.set = () => { throw new Error('not now') }
      await assert.rejects(host.rt.setPermission(host.bot(), 'danger-full-access'), /not now/)
      service.set = set
    } else {
      const { resolveAgent } = host.rt
      let release
      const held = new Promise((resolve) => { release = resolve })
      host.rt.resolveAgent = async (id) => {
        host.rt.resolveAgent = resolveAgent
        await held
        return resolveAgent(id)
      }
      const older = host.rt.setPermission(host.bot(), 'danger-full-access')
      await host.rt.setPermission(host.bot(), 'danger-full-access')
      await host.step('b')
      assert.equal(host.modes.get('b'), 'workspace-write', 'held anew')
      release()
      await older
    }
    assert.equal(host.permission(), 'review')
    assert.equal(host.rt.reviewedByModel(host.bot(), undefined, 'b'), true, 'still reviewed by the model')
    host.say('b', 'Tidied.', 'write'); host.end('b')
    await delay(5)
    assert.equal(host.modes.get('b'), 'danger-full-access', how)
    assert.equal(host.bot().pace.held, undefined)
  }
})

test('a turn the user joined is kept as theirs at once, and has their permission without another step', async (t) => {
  for (const permission of ['danger-full-access', 'workspace-write']) {
    const host = await start(t, { bot: { permission } })
    await host.ownTurn()
    await host.rt.save()
    const saved = () => host.view().bots.b.pace
    assert.deepEqual([saved().alone, saved().turn.joined], [true, undefined])
    host.emit('b', 'user/message', { id: 'u1', ...host.userWrites('b', 'Do the tables too') })
    await delay(5)
    if (permission === 'danger-full-access') assert.equal(host.modes.get('b'), permission)
    await host.until(() => saved().alone === undefined && saved().turn.joined === true, `it saved, on ${permission}`)
  }
})

test('without presets to give Full access back by, work nobody asked for does not run on it', async (t) => {
  const host = await start(t, { bot: { permission: 'danger-full-access' } })
  const { get } = host.ctx
  host.ctx.get = key => (key === 'permissionPresets' ? undefined : get(key))
  host.worked()
  await host.until(() => host.bot().pace.owed === true && host.bot().pace.turn === undefined, 'own time put back')
  await delay(60)
  assert.equal(host.started('own-time').length, 0)
  host.open('b', { content: textBlock('Check the links'), source: { kind: 'bot', role: 'request', own: true, senderSessionId: 'a', exchangeId: 'x1' } })
  await assert.rejects(host.beforeTool('b'), /review is unavailable/)
  assert.deepEqual([host.modes.get('b'), host.policies.get('b')], [undefined, undefined], 'and nothing is left changed')
  host.end('b')
  host.open('b', host.userWrites('b'))
  await host.beforeTool('b')
})

test('a return of its own that is switched off while the Bot is being woken is not put back', async (t) => {
  for (const writes of [false, true]) {
    const host = await start(t)
    await host.ownTurn()
    await host.comeBack({ in_minutes: 60, for: 'See the build' })
    host.end('b')
    const { deliver } = host.rt
    let open
    let waking = false
    host.rt.deliver = (options) => {
      host.gate.wait = new Promise((resolve) => { open = resolve })
      waking = true
      return deliver(options)
    }
    host.bot().pace.next.at = Date.now()
    await host.until(() => waking, 'the Bot being woken')
    host.bot().initiative = false
    // Their words make the turn theirs, not what it was set for.
    if (writes) host.open('b', host.userWrites('b', 'One more thing'))
    const { pace } = host.bot()
    const put = []
    host.bot().pace = new Proxy(pace, { set: (target, key, value) => { put.push(key); target[key] = value; return true } })
    host.gate.wait = undefined
    open()
    await host.until(() => host.bot().pace.turn === undefined, 'the turn called off')
    await delay(30)
    assert.deepEqual(put.filter(key => key === 'next' || key === 'owed'), [])
    assert.equal(host.started('come-back').length, 0)
  }
})

test('a script keeps whose it is after the turn that started it', async (t) => {
  await t.test('while the chat is at rest it stays under review, and what it comes back with is the Bot\'s own', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    const ends = host.script('s1')
    host.say('b', 'Measuring.', 'run_code'); host.end('b')
    await delay(10)
    await host.beforeTool('b')
    assert.equal(host.modes.get('b'), 'workspace-write')
    assert.equal(host.policies.get('b'), 'ask')
    assert.equal(host.guard('bash', {}, 's1'), undefined)
    assert.match(host.guard('create_group', {}, 's1'), /stay as they are/)
    await host.open('b', ends())
    await host.step('b')
    assert.equal(host.modes.get('b'), 'workspace-write')
    await host.comeBack({ in_minutes: 5, for: 'See the numbers' })
    assert.equal(host.bot().pace.next.own, true)
    host.end('b')
    await delay(10)
    assert.equal(host.modes.get('b'), 'danger-full-access', 'given back once it is all over')
    assert.equal(host.bot().pace.alone, undefined)
  })
  await t.test('the user gets their permission back at once, and the script does not get it', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    host.script('s1'); host.end('b')
    await host.open('b', host.userWrites('b', 'Deploy it'))
    await host.beforeTool('b')
    assert.equal(host.modes.get('b'), 'danger-full-access')
    assert.match(host.guard('bash', {}, 's1'), /this chat has gone on with full access/)
    assert.equal(host.guard('bash'), undefined)
    host.script('s2')
    assert.equal(host.guard('bash', {}, 's2'), undefined, 'started for the user')
    host.end('b')
    await delay(10)
    await host.beforeTool('b')
    assert.match(host.guard('bash', {}, 's1'), /this chat has gone on with full access/, 'nor afterwards')
  })
  await t.test('the same when the user joins the turn it runs in', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    host.script('s1')
    host.emit('b', 'user/message', { ...host.userWrites('b', 'And deploy it'), id: 'joined' })
    await host.beforeTool('b')
    assert.equal(host.modes.get('b'), 'danger-full-access')
    assert.match(host.guard('bash', {}, 's1'), /this chat has gone on with full access/)
  })
  await t.test('without Full access it goes on beside the user\'s work, still as its own', async (t) => {
    const host = await start(t, { bot: { permission: 'workspace-write' } })
    host.modes.set('b', 'workspace-write'); host.policies.set('b', 'ask')
    await host.ownTurn()
    host.script('s1'); host.end('b')
    await host.open('b', host.userWrites('b', 'Deploy it'))
    assert.equal(host.guard('bash', {}, 's1'), undefined)
    assert.match(host.guard('create_group', {}, 's1'), /stay as they are/)
    assert.match(host.guard('schedule_create', {}, 's1'), /come_back/)
    assert.equal(host.guard('create_group'), undefined)
    host.job('fromScript', 'b', 's1')
    host.job('fromUser')
    assert.deepEqual(host.bot().pace.begun, ['fromScript'])
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' }, 'b', 's1')
    const { message } = await host.until(() => host.steps.find(item => item.sessionId === 'a'), 'the request')
    assert.equal(message.source.own, true)
    await host.comeBack({ in_minutes: 5, for: 'See the numbers' }, 'b', 's1')
    assert.equal(host.bot().pace.next.own, true)
    await host.comeBack({ in_minutes: 5, for: 'See the deploy' })
    assert.equal(host.bot().pace.next.own, undefined)
    await assert.rejects(host.comeBack({ in_minutes: 0 }, 'b', 's1'), /what the user asked for/)
  })
  await t.test('when the chat moves to a new part at rest, what comes in there with the handover says who asked', async (t) => {
    const handover = { content: textBlock('What was said so far'), source: { kind: SOURCE_KIND, role: 'handoff', handoff: true, exchangeId: 'over' } }
    for (const [what, message, own] of [
      ['a schedule', { content: textBlock('Check the file'), source: { kind: 'schedule' } }, false],
      ['the user', host => host.userWrites('b'), false],
      ['own work', { content: textBlock('Check the links'), source: { kind: SOURCE_KIND, role: 'request', own: true, senderSessionId: 'a', exchangeId: 'x1' } }, true],
      ['nothing else', undefined, true],
    ]) {
      const host = await start(t, { bot: FULL, times: { quietMs: 60_000 } })
      // The script ended with the old part, so nothing came back from it.
      host.bot().pace = { alone: true }
      host.open('b', handover)
      if (message !== undefined) host.claim('b', typeof message === 'function' ? message(host) : message)
      await host.step('b')
      assert.equal(host.rt.ownWork('b'), own, what)
      host.end('b')
      assert.equal(host.rt.ownWork('b'), false, `${what}, once it is over`)
    }
  })
  await t.test('and it ends where it is when the chat goes on in a new part', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    host.script('s1')
    host.rt.chatOwners.delete('b')
    host.rt.pastOwners.set('b', { botId: 'b' })
    for (const name of ['bash', 'come_back', 'schedule_create', 'create_group']) assert.match(host.guard(name, {}, 's1'), /so this script ends here/, name)
    host.rt.initiativeBegan('b', 'late', 's1')
    assert.equal(host.bot().pace.begun, undefined)
    assert.equal(host.guard('bash', {}, 'other'), undefined, 'one that ran for the user is not held up')
  })
  await t.test('while one runs for the user, the Bot starts nothing of its own', async (t) => {
    const host = await start(t, { bot: FULL })
    host.open('b', host.userWrites('b'))
    const ends = host.script('s1')
    host.say('b', 'It runs.', 'write'); host.end('b')
    await delay(120)
    assert.equal(host.started('own-time').length, 0)
    const now = Date.now()
    host.bot().pace.next = { at: now, for: 'My own look', setAt: now, own: true }
    await delay(60)
    assert.equal(host.started('come-back').length, 0)
    delete host.bot().pace.next.own
    await host.until(() => host.started('come-back').length === 1, 'what the user asked for comes all the same')
    host.open('b', host.started('come-back')[0].message); host.end('b')
    ends()
    await host.until(() => host.started('own-time').length === 1, 'own time once it is over')
  })
  await t.test('nor takes up what another Bot hands on by itself', async (t) => {
    const host = await start(t, { bot: FULL, times: { quietMs: 60_000 } })
    host.rt.schedulerRetryInitialMs = 10
    host.rt.schedulerRetryMaxMs = 20
    const requests = () => host.steps.filter(item => item.sessionId === 'b' && item.message.source.role === 'request')
    const handOn = async (own, goal) => {
      host.open('a', own ? { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'own-time', own, exchangeId: 'x1' } } : host.userWrites('a'))
      await host.call('delegate_work', { to: 'Writer', goal }, 'a')
      host.end('a')
    }
    host.open('b', host.userWrites('b'))
    const ends = host.script('s1')
    host.end('b')
    await handOn(true, 'Check the links')
    await delay(80)
    assert.equal(requests().length, 0)
    assert.equal(host.permission(), 'danger-full-access')
    await handOn(false, 'Check the numbers')
    await host.until(() => requests().length === 1, 'what the user asked for')
    assert.equal(requests()[0].message.source.own, undefined)
    host.open('b', requests()[0].message); host.end('b')
    ends()
    await host.until(() => requests().length === 2, 'the rest once it is over')
    assert.equal(requests()[1].message.source.own, true)
    // Work taken up again has nothing new to say, and what was asked for does not wait for the rest.
    host.open('b', requests()[1].message); host.end('b')
    host.open('b', host.userWrites('b'))
    host.script('s2')
    const [owned, asked] = [true, undefined].map(own => host.rt.coordDb.listCalls({ limit: null }).find(call => call.meta.own === own))
    const waits = (work, ...unread) => {
      const inbox = t.mock.method(host.rt.coordDb, 'listInbox', () => unread)
      try { return host.rt.ownWorkWaits(work, 'b') } finally { inbox.mock.restore() }
    }
    for (const [call, held] of [[owned, true], [asked, false]]) assert.equal(waits({ kind: 'delegated', workId: call.childWorkId }), held)
    const foreground = { kind: 'foreground', workId: 'fg:b' }
    const [mine, theirs] = [owned, asked].map(call => ({ kind: 'result', callId: call.callId, payload: {} }))
    assert.deepEqual([waits(foreground), waits(foreground, mine), waits(foreground, theirs), waits(foreground, mine, theirs)], [false, true, false, false])
  })
  await t.test('nor the result of what it handed on itself', async (t) => {
    const host = await start(t, { bot: FULL })
    host.rt.schedulerRetryInitialMs = 10
    host.rt.schedulerRetryMaxMs = 20
    const steps = (id, role) => host.steps.find(item => item.sessionId === id && item.message.source.role === role)
    await host.ownTurn()
    await host.call('delegate_work', { to: 'Chief', goal: 'Tidy the notes' })
    host.end('b')
    host.open('b', host.userWrites('b'))
    const ends = host.script('s1')
    host.end('b')
    await host.open('a', (await host.until(() => steps('a', 'request'), 'the request')).message)
    host.say('a', 'Tidied.'); host.end('a')
    await delay(80)
    assert.equal(steps('b', 'reply'), undefined)
    ends()
    assert.equal((await host.until(() => steps('b', 'reply'), 'the result')).message.source.own, true)
  })
  await t.test('and does not hold back what the user asked for that comes in with it', async (t) => {
    const host = await start(t, { bot: FULL, times: { quietMs: 60_000 } })
    host.rt.schedulerRetryInitialMs = 10
    host.rt.schedulerRetryMaxMs = 20
    const taken = role => host.steps.filter(item => item.message.source.role === role)
    const unread = () => host.rt.coordDb.listInbox('fg:b', { unreadOnly: true, includeNotes: false, limit: null }).length
    const own = { content: textBlock('x'), source: { kind: SOURCE_KIND, role: 'own-time', own: true, exchangeId: 'x1' } }
    for (const [opens, goal] of [[own, 'Tidy the notes'], [host.userWrites('b'), 'Check the numbers']]) {
      host.open('b', opens)
      await host.call('delegate_work', { to: 'Chief', goal })
      host.end('b')
    }
    host.open('b', host.userWrites('b'))
    const ends = host.script('s1')
    for (const [i, answer] of ['Tidied.', 'They add up.'].entries()) {
      host.open('a', (await host.until(() => taken('request')[i], 'a request')).message)
      host.say('a', answer); host.end('a')
    }
    await host.until(() => unread() === 2, 'both results')
    // A card the user answered goes first: a call waits for it.
    host.rt.coordDb.receiveMessage({ workId: 'fg:b', kind: 'answer', dedupKey: 'card', senderAddress: 'user', payload: { role: 'secret', callId: 'call-1', text: 'Saved API_KEY' } })
    host.end('b')
    const [card] = await host.until(() => taken('secret').length > 0 && taken('secret'), 'the answered card')
    assert.equal(taken('reply').length, 0)
    host.open('b', card.message); host.end('b')
    const [first] = await host.until(() => taken('reply').length > 0 && taken('reply'), 'what the user asked for')
    assert.match(first.message.content[0].text, /They add up/)
    assert.doesNotMatch(first.message.content[0].text, /Tidied/)
    assert.equal(first.message.source.own, undefined)
    host.open('b', first.message)
    await host.step('b')
    assert.equal(host.modes.get('b') ?? 'danger-full-access', 'danger-full-access')
    host.end('b')
    await delay(80)
    assert.deepEqual([taken('reply').length, unread()], [1, 1])
    ends()
    const second = await host.until(() => taken('reply')[1], 'the rest once it is over')
    assert.match(second.message.content[0].text, /Tidied/)
    assert.doesNotMatch(second.message.content[0].text, /They add up/)
    assert.equal(second.message.source.own, true)
    host.open('b', second.message); host.end('b')
    await delay(80)
    assert.deepEqual([taken('reply').length, unread()], [2, 0])
  })
  await t.test('and keeps the full access it was started with, which is not for the Bot to use', async (t) => {
    const { presetOf } = await import('../src/host/local-agents/index.js')
    const host = await start(t, { bot: FULL })
    const waits = /A script still runs here for what the user asked for/
    await host.ownTurn()
    const command = host.job('job1')
    host.end('b')
    host.open('b', host.userWrites('b'))
    const ends = host.script('s1')
    await host.step('b')
    host.end('b')
    host.presets.length = 0
    host.open('b', command)
    await host.step('b')
    assert.equal(host.rt.ownWork('b'), true)
    await host.beforeTool('b')
    assert.deepEqual([host.presets, host.modes.get('b'), host.policies.get('b')], [[], 'danger-full-access', 'never'])
    assert.equal(host.guard('bash', {}, 's1'), undefined)
    for (const name of ['bash', 'write', 'run_code', 'approve_agent_action']) assert.match(host.guard(name), waits, name)
    assert.equal(host.guard('come_back'), undefined)
    // A CLI has a mode of its own, and tools no guard sees.
    assert.equal(presetOf(host.rt, 'b'), 'workspace-write')
    ends()
    await host.beforeTool('b')
    assert.equal(host.modes.get('b'), 'workspace-write')
    assert.equal(host.guard('bash'), undefined)
    host.end('b')
    await delay(0)
    assert.equal(host.modes.get('b'), 'danger-full-access')
    assert.equal(presetOf(host.rt, 'b'), 'danger-full-access')
  })
  await t.test('while a chat without full access has nothing to keep from the Bot', async (t) => {
    const host = await start(t, { bot: { permission: 'workspace-write' } })
    host.modes.set('b', 'workspace-write')
    host.policies.set('b', 'ask')
    await host.ownTurn()
    const command = host.job('job1')
    host.end('b')
    host.open('b', host.userWrites('b'))
    host.script('s1')
    host.end('b')
    host.open('b', command)
    await host.step('b')
    assert.equal(host.rt.ownWork('b'), true)
    assert.equal(host.guard('bash'), undefined)
    assert.deepEqual([host.presets, host.modes.get('b')], [[], 'workspace-write'])
  })
  await t.test('a call on its way when the chat goes back to full access does not get it', async (t) => {
    const late = /the chat went back to full access before it ran/
    for (const script of [undefined, 's1']) {
      const host = await start(t, { bot: FULL })
      const writes = async () => { host.emit('b', 'user/message', { ...host.userWrites('b', 'And now?') }); await delay(0) }
      const raises = () => host.rt.setPermission(host.bot(), 'danger-full-access')
      await host.ownTurn()
      if (script) host.script(script)
      assert.deepEqual(await host.runs('bash', { script }), [false, false])
      await assert.rejects(host.runs('bash', { script, before: raises }), late)
      assert.equal(host.modes.get('b'), 'danger-full-access')
      await host.step('b')
      assert.equal(host.modes.get('b'), 'workspace-write')
      // One that runs already keeps what it started with, and what it asks for later is not waved through.
      assert.deepEqual(await host.runs('bash', { script, during: writes }), [false, false])
      assert.equal(host.modes.get('b'), 'danger-full-access')
      assert.deepEqual(await host.runs('bash'), [true, true], 'the user is back')
    }
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    await assert.rejects(host.runs('bash', { before: async () => { host.emit('b', 'user/message', { ...host.userWrites('b', 'And now?') }); await delay(0) } }), late)
  })
  await t.test('and one that runs for the user stays theirs when work of the Bot\'s own comes in all the same', async (t) => {
    const host = await start(t, { bot: FULL })
    await host.ownTurn()
    const command = host.job('job1')
    host.end('b')
    host.open('b', host.userWrites('b'))
    host.script('s1')
    host.end('b')
    host.open('b', command)
    await host.step('b')
    assert.equal(host.rt.ownWork('b'), true)
    for (const name of ['create_group', 'schedule_create']) {
      assert.equal(host.guard(name, {}, 's1'), undefined, name)
      assert.notEqual(host.guard(name), undefined, name)
    }
    await host.comeBack({ in_minutes: 5, for: 'See the deploy' }, 'b', 's1')
    assert.equal(host.bot().pace.next.own, undefined)
    host.job('fromScript', 'b', 's1')
    assert.equal(host.bot().pace.begun?.includes('fromScript') ?? false, false)
  })
})

test('a return can be called off or replaced until the Bot is awake for it, not after', async (t) => {
  const { initiativeRoutes } = await import('../src/host/initiative.js')
  const waking = async (t) => {
    const host = await start(t)
    host.open('b', host.userWrites('b'))
    await host.comeBack({ in_minutes: 60, for: 'See the build' })
    host.end('b')
    let open
    host.gate.wait = new Promise((resolve) => { open = resolve })
    const at = Date.now() - 1
    host.bot().pace.next.at = at
    await host.until(() => host.bot().pace.turn !== undefined, 'the Bot being woken')
    const cancel = at => initiativeRoutes(host.rt)['come-back-cancel'].handler({ body: { botId: 'b', at } })
    return { host, at, cancel, goOn: async () => { host.gate.wait = undefined; open(); await delay(60) } }
  }
  await t.test('by the user', async (t) => {
    const { host, at, cancel, goOn } = await waking(t)
    const shown = await host.shown()
    assert.deepEqual(shown.comeBack, { at, for: 'See the build' }, 'it stays in sight for as long as they can')
    assert.equal(shown.pace, undefined)
    await cancel(at - 1)
    assert.notEqual(host.bot().pace.turn, undefined, 'they saw another one')
    await cancel(at)
    assert.equal((await host.shown()).comeBack, undefined)
    await goOn()
    assert.equal(host.started('come-back').length, 0)
    assert.deepEqual([host.bot().pace.turn, host.bot().pace.next], [undefined, undefined])
  })
  await t.test('by the Bot', async (t) => {
    const { host, goOn } = await waking(t)
    assert.match(await host.comeBack({ in_minutes: 0 }), /^Called off the return .*See the build/)
    await goOn()
    assert.equal(host.started('come-back').length, 0)
  })
  await t.test('for another one', async (t) => {
    const { host, goOn } = await waking(t)
    assert.match(await host.comeBack({ in_minutes: 60, for: 'See the tests' }), /It replaces the return .*See the build/)
    await goOn()
    assert.equal(host.started('come-back').length, 0)
    assert.equal(host.bot().pace.next.for, 'See the tests')
  })
  await t.test('not once it is awake', async (t) => {
    const { host, at, cancel, goOn } = await waking(t)
    // Its message is in the chat, and still being written down.
    let written
    host.ctx.sessions.flush = () => new Promise((resolve) => { written = resolve })
    await goOn()
    const { message } = await host.until(() => written !== undefined && host.started('come-back')[0], 'the Bot awake')
    await cancel(at)
    assert.equal(host.bot().pace.turn?.exchangeId, message.source.exchangeId)
    assert.equal((await host.shown()).comeBack, undefined)
    written()
  })
})

test('stopping work nobody asked for calls off its own return, not one it had before', async (t) => {
  const host = await start(t, { times: { quietMs: 60_000 } })
  const stop = () => host.end('b', { kind: 'aborted', reason: { kind: 'user' } })
  const asks = { content: textBlock('Check the links'), source: { kind: 'bot', role: 'request', own: true, senderSessionId: 'a', exchangeId: 'x1' } }
  host.open('b', host.userWrites('b'))
  await host.comeBack({ in_minutes: 60, for: 'Check the build' })
  host.end('b')
  await delay(5)
  host.open('b', asks)
  assert.equal(host.rt.ownWork('b'), true)
  stop()
  assert.equal(host.bot().pace.next?.for, 'Check the build')
  delete host.bot().pace.next
  await delay(5)
  host.open('b', { ...asks, source: { ...asks.source, exchangeId: 'x2' } })
  await host.comeBack({ in_minutes: 60, for: 'Check the links again' })
  host.end('b', { kind: 'aborted', reason: { kind: 'hook', reason: 'deepseek-account/signed-out' } })
  assert.equal(host.bot().pace.next?.for, 'Check the links again', 'nobody stopped it')
  await delay(5)
  host.open('b', { ...asks, source: { ...asks.source, exchangeId: 'x3' } })
  await host.call('come_back', { in_minutes: 60, for: 'Check the links again' })
  stop()
  assert.equal(host.bot().pace.next, undefined)
})

test('stopping a return that went on in a new part of the chat calls off what it planned', async (t) => {
  const host = await start(t)
  host.open('b', host.userWrites('b'))
  await host.comeBack({ in_minutes: 1, for: 'Check the build' })
  host.end('b')
  host.bot().pace.next.at = Date.now()
  const { message } = await host.until(() => host.started('come-back')[0], 'the return')
  host.open('b', message)
  await host.comeBack({ in_minutes: 60, for: 'Check it again' })
  assert.equal(host.bot().pace.next.own, undefined)
  await delay(5)
  // The chat moves on in the middle: the same message opens a turn there.
  host.open('b', message)
  host.end('b', { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(host.bot().pace.next, undefined)
})

test('stopping what goes on from the Bot\'s own turn calls off the return set there', async (t) => {
  const host = await start(t)
  await host.ownTurn()
  await host.comeBack({ in_minutes: 60, for: 'See the build' })
  const ends = host.job('j1')
  host.say('b', 'Building.', 'bash'); host.end('b')
  host.open('b', ends)
  host.end('b', { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(host.bot().pace.next, undefined)
})

test('come_back sets one return, says what it replaced, and can call it off', async (t) => {
  const host = await start(t)
  host.open('b', host.userWrites('b'))
  assert.match(await host.comeBack({ in_minutes: 30, for: 'See if the build passed' }), /in 30 min: See if the build passed\./)
  const { at } = host.bot().pace.next
  assert.ok(Math.abs(at - Date.now() - 30 * MINUTE) < 5_000)
  assert.match(await host.comeBack({ in_minutes: 5, for: 'Read the review' }), /It replaces the return at .* \(See if the build passed\)/)
  assert.equal(host.bot().pace.next.for, 'Read the review')
  assert.equal(host.bot().pace.next.own, undefined)
  assert.match(await host.comeBack({ in_minutes: 0 }), /Called off the return at .* \(Read the review\)/)
  assert.equal(host.bot().pace.next, undefined)
  assert.equal(await host.comeBack({ in_minutes: 0 }), 'You had no return set.')
  await assert.rejects(host.comeBack({ in_minutes: 5 }), /what you will do/)
  await assert.rejects(host.comeBack({ in_minutes: -1, for: 'x' }), /how many minutes/)
  await assert.rejects(host.comeBack({ in_minutes: 5, for: 'x' }, 'gb'), /your own chat/)
})

test('returns are spaced out the longer the user is away, and the Bot is told', async (t) => {
  assert.equal(shortestWait(0), INITIATIVE.minWaitMs)
  assert.equal(shortestWait(60 * MINUTE), 6 * MINUTE)
  assert.equal(shortestWait(24 * 60 * MINUTE), 144 * MINUTE)
  const host = await start(t)
  host.open('b', host.userWrites('b'))
  host.bot().pace.userAt = Date.now() - 10 * 60 * MINUTE
  assert.match(await host.comeBack({ in_minutes: 5, for: 'Look again' }), /in 60 min: Look again\. That is later than you asked: the user has not written here for 10 h/)
  assert.doesNotMatch(await host.comeBack({ in_minutes: 90, for: 'Look again' }), /later than you asked/)
})

test('a due return wakes the Bot in its chat, before any time of its own', async (t) => {
  const host = await start(t)
  host.open('b', host.userWrites('b')); host.say('b', 'Waiting for the build.', 'bash')
  await host.comeBack({ in_minutes: 1, for: 'See if the build passed' })
  host.end('b')
  await delay(120)
  assert.equal(host.steps.length, 0, 'own time waits for the return')
  host.bot().pace.next.at = Date.now() - 1
  await host.until(() => host.started('come-back').length === 1, 'the return')
  const { message } = host.started('come-back')[0]
  assert.equal(message.source.note, 'See if the build passed')
  assert.match(message.content[0].text, /^\[You are back, as you set\]\n1 min ago you set this return: See if the build passed/)
  assert.doesNotMatch(message.content[0].text, /has not asked/)
  host.open('b', message); host.say('b', 'The build passed.', 'bash'); host.end('b')
  await host.until(() => host.started('own-time').length === 1, 'own time afterwards')
  // Switched off for the Bot: what it planned by itself goes.
  host.open('b', host.started('own-time')[0].message)
  await host.comeBack({ in_minutes: 1, for: 'Look at the review' })
  assert.equal(host.bot().pace.next.own, true)
  host.end('b')
  host.bot().initiative = false
  await host.until(() => host.bot().pace.next === undefined, 'its own plan dropped')
})

test('a return the user asked for runs with own work switched off, and waits while the Bot works', async (t) => {
  const host = await start(t, { bot: { initiative: false } })
  host.open('b', host.userWrites('b'))
  await host.comeBack({ in_minutes: 1, for: 'See if the build passed' })
  host.bot().pace.next.at = Date.now() - 1
  await delay(60)
  assert.equal(host.steps.length, 0)
  host.end('b')
  await host.until(() => host.started('come-back').length === 1, 'the return')
})

test('stopping a turn of the Bot\'s own calls off what it planned from there', async (t) => {
  const host = await start(t)
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  host.open('b', host.started('own-time')[0].message)
  await host.comeBack({ in_minutes: 10, for: 'Look again' })
  host.end('b', { kind: 'aborted', reason: { kind: 'user' } })
  assert.equal(host.bot().pace.next, undefined)
  assert.equal(host.bot().pace.turn, undefined)
})

test('a restart gives back what was due, and what it cut off', async (t) => {
  const first = await start(t, { bot: { permission: 'danger-full-access' } })
  first.worked()
  await first.until(() => first.started('own-time').length === 1, 'own time')
  first.open('b', first.started('own-time')[0].message)
  first.end('b', { kind: 'aborted', reason: { kind: 'disposed' } })
  assert.equal(first.bot().pace.turn.kind, 'own-time')
  await first.close()
  const second = await start(t, { home: first.home })
  await second.until(() => second.started('own-time').length === 1, 'own time again')
  second.open('b', second.started('own-time')[0].message)
  await second.comeBack({ in_minutes: 1, for: 'Look again' })
  second.end('b')
  second.bot().pace.next.at = Date.now() - 1
  await second.until(() => second.started('come-back').length === 1, 'the return')
  assert.match(second.started('come-back')[0].message.content[0].text, /still has not asked for this/)
  await second.close()
  const third = await start(t, { home: first.home })
  await third.until(() => third.started('come-back').length === 1, 'the return again')
})

test('a return the user joined is not given back by a restart', async (t) => {
  const first = await start(t)
  first.open('b', first.userWrites('b'))
  await first.comeBack({ in_minutes: 1, for: 'See if the build passed' })
  first.end('b')
  first.bot().pace.next.at = Date.now() - 1
  await first.until(() => first.started('come-back').length === 1, 'the return')
  first.open('b', first.started('come-back')[0].message)
  first.emit('b', 'user/message', { ...first.userWrites('b', 'And?'), id: 'joined' })
  first.end('b', { kind: 'aborted', reason: { kind: 'disposed' } })
  await first.rt.save()
  await first.close()
  const second = await start(t, { home: first.home, times: { quietMs: 60_000 } })
  await delay(60)
  assert.equal(second.started('come-back').length, 0)
  assert.equal(second.bot().pace.next, undefined)
})

test('the user\'s work earns own time also when its turn had to be tried again', async (t) => {
  const host = await start(t)
  host.open('b', host.userWrites('b'))
  host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
  host.end('b')
  await host.until(() => host.started('retry').length === 1, 'the second try')
  host.open('b', host.started('retry')[0].message)
  host.say('b', 'Done.', 'write')
  host.end('b')
  await host.until(() => host.started('own-time').length === 1, 'own time')
})

test('what the Bot found nothing worth doing in leaves no line in the history', async (t) => {
  const host = await start(t)
  host.worked()
  const { message } = (await host.until(() => host.started('own-time').length === 1 && host.started('own-time'), 'own time'))[0]
  const turn = host.open('b', message)
  const events = [{ type: 'turn/start', seq: 1, time: 1, data: { turn } }, { type: 'user/message', seq: 2, time: 2, data: message }]
  assert.deepEqual(host.rt.displayItems('b', events).map(item => item.role), ['own-time'])
  host.say('b', '[PASS]')
  host.end('b')
  assert.deepEqual(host.rt.displayItems('b', events), [])
})

test('a turn of its own that changed a file is there for the user to see, however it ends', async (t) => {
  const changes = (host, turn) => host.emit('b', 'workspace/changes', { turn })
  for (const [name, change, hidden] of [
    ['only looked', () => {}, true],
    ['announced before the end', (host, turn, end) => { changes(host, turn); end() }, false],
    ['announced after the end', (host, turn, end) => { end(); changes(host, turn) }, false],
    ['by a CLI', (host) => { host.rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Edit notes.md' }) }, false],
    ['a CLI that only read', (host) => { host.rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Read notes.md' }) }, true],
    ['a CLI that failed to', (host) => { host.rt.noteLocalAgentEvent('b', { type: 'activity', text: '▸ Edit notes.md', failed: true }) }, true],
  ]) {
    const host = await start(t)
    host.worked()
    const { message } = await host.until(() => host.started('own-time')[0], 'own time')
    const turn = host.open('b', message)
    let over = false
    const end = () => { if (!over) { over = true; host.say('b', '[PASS]', 'bash'); host.end('b') } }
    change(host, turn, end)
    end()
    assert.equal(host.rt.state.exchangeTurns.b?.includes(turn) === true, hidden, name)
  }
})

test('a turn of its own that is tried again leaves nothing when there was nothing, and what it changed otherwise', async (t) => {
  for (const changed of [undefined, 'at once', 'late']) {
    const host = await start(t)
    host.worked()
    const { message } = await host.until(() => host.started('own-time')[0], 'own time')
    const first = host.open('b', message)
    if (changed === 'at once') host.emit('b', 'workspace/changes', { turn: first })
    host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
    host.end('b')
    if (changed === 'late') host.emit('b', 'workspace/changes', { turn: first })
    const again = (await host.until(() => host.started('own-time')[1], 'the second try')).message
    const second = host.open('b', again)
    host.say('b', '[PASS]'); host.end('b')
    assert.deepEqual(host.rt.state.exchangeTurns.b, changed === undefined ? [first, second] : [second], changed)
  }
})

test('a Bot the user never wrote to also looks less often the longer it is left alone', async (t) => {
  const host = await start(t)
  host.open('b', { content: textBlock('Time to look'), source: { kind: 'schedule' } })
  assert.match(await host.comeBack({ in_minutes: 1, for: 'See the build' }), /in 1 min:/)
  assert.ok(host.bot().pace.userAt > 0)
  host.bot().pace.userAt -= 10 * 60 * MINUTE
  assert.match(await host.comeBack({ in_minutes: 1, for: 'See the build' }), /in 60 min:/)
})

test('a turn that could not start is given back, not lost', async (t) => {
  const host = await start(t, { refuse: true, bot: { permission: 'danger-full-access' } })
  const { deliver } = host.rt
  const tries = []
  host.rt.deliver = (options) => {
    const { turn, owed } = host.bot().pace
    tries.push([turn?.kind, owed])
    return deliver(options)
  }
  host.worked()
  await host.until(() => tries.length > 0, 'a first try')
  assert.deepEqual(tries[0], ['own-time', undefined])
  await host.until(() => host.bot().pace.owed === true && host.bot().pace.turn === undefined, 'the turn given back')
  assert.deepEqual(host.presets, [], 'nothing ran, so nothing is held')
})

test('only the user switches it, and the user can call off the return they see', async (t) => {
  const host = await start(t)
  await assert.rejects(host.rt.updateBot('b', { initiative: false }, 'a'), /Only the user/)
  await assert.rejects(host.rt.updateBot('b', { initiative: 'no' }), /on, off, or null/)
  await host.rt.updateBot('b', { initiative: false })
  assert.equal(host.bot().initiative, false)
  await host.rt.updateBot('b', { initiative: null })
  assert.equal(Object.hasOwn(host.bot(), 'initiative'), false)
  const { initiativeRoutes } = await import('../src/host/initiative.js')
  const cancel = initiativeRoutes(host.rt)['come-back-cancel'].handler
  host.bot().pace = { next: { at: 5, for: 'x', setAt: 1 } }
  await cancel({ body: { botId: 'b', at: 4 } })
  assert.equal(host.bot().pace.next.at, 5)
  await cancel({ body: { botId: 'b', at: 5 } })
  assert.equal(host.bot().pace.next, undefined)
  await assert.rejects(cancel({ body: { botId: 'nobody' } }), /Choose a Bot/)
})

test('a saved pace is read back, and what cannot be read is dropped', () => {
  assert.equal(cleanPace('x'), undefined)
  assert.equal(cleanPace([]), undefined)
  assert.deepEqual(cleanPace({ userAt: 'x', owed: 'yes', next: { at: 1 }, turn: { kind: 'other' } }), {})
  assert.deepEqual(cleanPace({ alone: 1, begun: ['j', 3], held: { b: 'custom', c: 2 } }), { begun: ['j'], held: { b: 'custom' } })
  const pace = { userAt: 1, owed: true, alone: true, begun: ['j1'], held: { b: 'danger-full-access' }, next: { at: 9, for: 'x', setAt: 2, own: true }, turn: { kind: 'own-time', exchangeId: 'x', at: 3, own: true } }
  assert.deepEqual(cleanPace(pace), pace)
  const turn = { kind: 'come-back', exchangeId: 'x', at: 3, back: { at: 9, for: 'x', setAt: 2 } }
  assert.deepEqual(cleanPace({ turn }), { turn })
  for (const broken of [{ exchangeId: 1 }, { at: 'x' }, { back: { at: 9, for: '' } }, { back: null }]) assert.deepEqual(cleanPace({ turn: { ...turn, ...broken } }), {}, JSON.stringify(broken))
})

test('the messages say what matters', () => {
  assert.match(ownTimeText(), /asked for nothing/)
  assert.match(ownTimeText(), /\[PASS\]/)
  assert.match(ownTimeText(), /undo it in one step/)
  assert.match(comeBackText({ for: 'See the build', setAt: 0 }, 90 * MINUTE), /^1\.5 h ago/)
})

test('a row of the sidebar never shows what the host tells a Bot that wakes by itself', async () => {
  const { previewOf } = await import('../src/client/text.js')
  const list = turnOutline => ({ projectionsBySession: { b: { values: { turnOutline } } } })
  const talk = { turn: 1, prompt: 'Build it', response: 'Built.' }
  for (const prompt of ['[Your own time · nobody asked for anything]\nThe user has stepped away', '[You are back, as you set]\n5 min ago you set this return']) {
    assert.equal(previewOf(list([talk, { turn: 2, prompt }]), 'b'), 'Built.')
    assert.equal(previewOf(list([talk, { turn: 2, prompt, response: 'The links work.' }]), 'b'), 'The links work.')
  }
  for (const prompt of ['And now ship it', '[You are back from vacation] And now ship it', '[Your own time] is what I call it']) {
    assert.equal(previewOf(list([talk, { turn: 2, prompt }]), 'b'), prompt)
  }
})
