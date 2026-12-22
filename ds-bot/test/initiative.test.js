import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { comeBackText, INITIATIVE, ownTimeText, shortestWait } from '../src/host/initiative.js'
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
  const presets = []
  const steps = []
  const gate = {}
  const service = {
    catalog: () => ({ options: ['workspace-write', 'danger-full-access'].map(value => ({ value, name: value })), defaultPreset: 'workspace-write' }),
    resolve: name => ({ sandbox: name, approval: name === 'danger-full-access' ? 'never' : 'ask' }),
    current: () => 'workspace-write',
    set: (session, name) => { presets.push(`${session.id}=${name}`) },
  }
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        status: 'idle',
        session: { id: sessionId, header: {}, append() {}, emit() {}, requestHeader: () => undefined, deriveMessages: () => [] },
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
  const approval = { request: async () => 'denied', setPolicy: (agent, policy) => { presets.push(`${agent.id}:${policy}`) }, overrideOf: () => undefined }
  const sandboxPolicy = { resolve: () => ({ mode: 'workspace-write' }) }
  ctx.get = key => ({ agents, permissionPresets: service, approval, sandboxPolicy })[key]
  const rt = createRuntime(ctx, { home, initiativeTimes: { quietMs: 40, tickMs: 5, lostMs: 400, ...times } })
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
    emit(id, 'turn/start', { turn })
    emit(id, 'user/message', { turn, id: `m${seq}`, content: message.content, source: message.source })
    return turn
  }
  const say = (id, text, tool) => {
    if (tool) {
      emit(id, 'tool/call', { turn, callId: `c${seq}`, name: tool, input: {} })
      emit(id, 'tool/result', { turn, callId: `c${seq - 1}`, name: tool, content: textBlock('ok') })
    }
    if (text) emit(id, 'assistant/message', { turn, message: { role: 'assistant', content: textBlock(text) } })
  }
  const finish = (id, reason = { kind: 'completed' }) => { emit(id, 'turn/end', { turn, reason }); agentOf(id).status = 'idle' }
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
  const tool = rt.teamTools.find(entry => entry.name === 'come_back')
  const comeBack = (args, id = 'b') => tool.execute(args, { agent: agentOf(id) })
  return { rt, home, presets, gate, steps, started, until, open, say, end: finish, userWrites, worked, comeBack, emit, agentOf, close, bot: () => rt.botOf('b'), view: () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8')) }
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

test('Full access is held to review while nobody asked for the work, and comes back', async (t) => {
  await t.test('at the end of the turn', async (t) => {
    const host = await start(t, { bot: { permission: 'danger-full-access' } })
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    assert.equal(host.rt.presetFor(host.bot(), undefined), 'review')
    assert.equal(host.rt.presetFor(host.bot(), { permission: 'danger-full-access' }), 'danger-full-access')
    assert.deepEqual(host.presets.splice(0), ['b:ask'])
    host.open('b', host.started('own-time')[0].message); host.say('b', 'Done.', 'bash'); host.end('b')
    await host.until(() => host.presets.includes('b=danger-full-access'), 'the preset back')
    assert.equal(host.rt.presetFor(host.bot(), undefined), 'danger-full-access')
  })
  await t.test('as soon as the user joins', async (t) => {
    const host = await start(t, { bot: { permission: 'danger-full-access' } })
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    host.open('b', host.started('own-time')[0].message)
    host.presets.length = 0
    host.emit('b', 'user/message', { ...host.userWrites('b', 'Go ahead'), id: 'joined' })
    assert.equal(host.rt.presetFor(host.bot(), undefined), 'danger-full-access')
    await host.until(() => host.presets.includes('b=danger-full-access'), 'the preset back')
    host.end('b')
  })
  await t.test('a CLI goes back to its mode once a turn the user joined is over', async (t) => {
    const host = await start(t, { bot: { permission: 'danger-full-access' } })
    let mode = 'danger-full-access'
    const closed = []
    host.rt.localAgentLaunchPreset = () => mode
    host.rt.closeLocalAgentSession = async (id) => { closed.push(id); mode = host.rt.presetFor(host.bot(), undefined) === 'review' ? 'workspace-write' : host.rt.presetFor(host.bot(), undefined) }
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    assert.equal(mode, 'workspace-write')
    host.open('b', host.started('own-time')[0].message)
    host.emit('b', 'user/message', { ...host.userWrites('b', 'Go ahead'), id: 'joined' })
    await delay(20)
    assert.deepEqual(closed, ['b'], 'not restarted under the running turn')
    host.end('b')
    await host.until(() => closed.length === 2, 'the CLI started again')
    assert.equal(mode, 'danger-full-access')
  })
  await t.test('a change the user makes meanwhile stands', async (t) => {
    const host = await start(t, { bot: { permission: 'danger-full-access' } })
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    await host.rt.setPermission(host.bot(), 'workspace-write')
    assert.equal(host.rt.presetFor(host.bot(), undefined), 'workspace-write')
  })
  await t.test('other presets stay as they are', async (t) => {
    const host = await start(t, { bot: { permission: 'workspace-write' } })
    host.worked()
    await host.until(() => host.started('own-time').length === 1, 'own time')
    assert.deepEqual(host.presets, [])
  })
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
      // The Bot is held to review and its message is on the way when the user acts.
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
      assert.equal(host.rt.presetFor(host.bot(), undefined), 'danger-full-access')
    })
  }
})

test('a turn tried again stays the same turn: held, silent, then over', async (t) => {
  const host = await start(t, { bot: { permission: 'danger-full-access' } })
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  const { message } = host.started('own-time')[0]
  host.open('b', message)
  host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
  host.end('b')
  await host.until(() => host.started('own-time').length === 2, 'the second try')
  const again = host.started('own-time')[1].message
  assert.equal(again.source.retried, true)
  assert.equal(again.source.exchangeId, message.source.exchangeId)
  assert.notEqual(again.source.idempotencyKey, message.source.idempotencyKey)
  assert.equal(host.rt.presetFor(host.bot(), undefined), 'review')
  const turn = host.open('b', again)
  host.say('b', '[PASS]')
  host.end('b')
  assert.deepEqual(host.rt.state.exchangeTurns.b, [turn])
  assert.equal(host.bot().pace.turn, undefined)
  assert.equal(host.rt.presetFor(host.bot(), undefined), 'danger-full-access')
})

test('a turn tried again after the user joined is answered, not hidden, and still ends', async (t) => {
  const host = await start(t)
  host.worked()
  await host.until(() => host.started('own-time').length === 1, 'own time')
  const { message } = host.started('own-time')[0]
  host.open('b', message)
  host.emit('b', 'user/message', { ...host.userWrites('b', 'And this?'), id: 'joined' })
  host.say('b', '<tool_call>\n<function=bash>\n<parameter=command>ls</parameter>\n</function>\n</tool_call>')
  host.end('b')
  await host.until(() => host.started('retry').length === 1, 'the second try')
  const again = host.started('retry')[0].message
  assert.equal(again.source.exchangeId, message.source.exchangeId)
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
  host.rt.steerQueued = (id) => { steered.push(id); return { steered: 1 } }
  const queue = () => host.emit('b', 'agent/inbox/spliced', { inserted: [{ id: 'q', ...host.userWrites('b') }], removedCount: 0 })
  host.open('b', host.userWrites('b')); queue(); host.say('b', 'Done.', 'write'); host.end('b')
  await delay(10)
  assert.deepEqual(steered, [])
  await host.until(() => host.started('own-time').length === 1, 'own time')
  host.open('b', host.started('own-time')[0].message)
  queue()
  await host.until(() => steered.length === 1, 'the message brought forward')
  assert.deepEqual(steered, ['b'])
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
  assert.match(await host.comeBack({ in_minutes: 5, for: 'Look again' }), /in 60 min: Look again\. That is later than you asked: the user last wrote 10 h ago/)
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
  await second.until(() => second.presets.includes('b=danger-full-access'), 'the preset back after a restart')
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

test('a turn that could not start is given back, not lost', async (t) => {
  const host = await start(t, { refuse: true, bot: { permission: 'danger-full-access' } })
  host.worked()
  await host.until(() => host.presets.includes('b:ask'), 'a first try')
  await host.until(() => host.presets.includes('b=danger-full-access'), 'the preset back')
  await host.until(() => host.bot().pace.owed === true && host.bot().pace.turn === undefined, 'the turn given back')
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
  const pace = { userAt: 1, owed: true, next: { at: 9, for: 'x', setAt: 2, own: true }, turn: { kind: 'own-time', at: 3 } }
  assert.deepEqual(cleanPace(pace), pace)
})

test('the messages say what matters', () => {
  assert.match(ownTimeText(), /asked for nothing/)
  assert.match(ownTimeText(), /\[PASS\]/)
  assert.match(ownTimeText(), /undo it in one step/)
  assert.match(comeBackText({ for: 'See the build', setAt: 0 }, 90 * MINUTE), /^1\.5 h ago/)
})
