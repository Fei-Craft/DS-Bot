import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { partSwitchPauses } from '../src/client/team-core/roster.js'
import { fakeContext } from './fake-ctx.js'

const failureText = 'PART_SWITCH_PAUSE_3259_FAILURE: orphan retries must be bounded, pause retries must keep overflow and tool-history repair flags, blocked checks must be scoped to the paused part, room pauses must use active member sessions, and pending pause flushes must stay guarded until the required save resolves'

async function waitFor(predicate, timeoutMs = 5_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await new Promise(resolve => setTimeout(resolve, 15))
  }
  return predicate()
}

function makeFixture({ fail = {}, home: reuse, seed } = {}) {
  const rootDir = reuse === undefined
    ? realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-3259-')))
    : join(reuse, '..', '..')
  const home = reuse ?? join(rootDir, 'dsh', 'bot')
  const team = join(home, 'workspace')
  const project = join(rootDir, 'project')
  for (const dir of [team, project]) mkdirSync(dir, { recursive: true })
  if (reuse === undefined) {
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      mainBotIds: ['a'],
      workspaceId: 'w1',
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 },
        b: { id: 'b', name: 'Writer', role: 'Write', sessionId: 'b', createdAt: 2, workDir: project },
      },
      rooms: {},
      agents: {},
      exchanges: [],
      exchangeTurns: {},
      questions: {},
      prefs: {},
      revision: 0,
      ...seed,
    }))
  }

  const inboxPath = join(home, 'fake-inbox.json')
  const readInbox = () => {
    try { return JSON.parse(readFileSync(inboxPath, 'utf8')) } catch { return {} }
  }
  const saved = readInbox()
  const persist = (agents) => {
    const all = { ...saved }
    for (const [id, agent] of agents) all[id] = { nextStep: agent.inbox.nextStep, nextTurn: agent.inbox.nextTurn }
    writeFileSync(inboxPath, JSON.stringify(all))
  }

  const ctx = fakeContext({
    services: {
      sandboxPolicy: { resolve: () => ({ mode: 'workspace-write' }) },
      approval: { request: async () => 'allowed-once' },
    },
  })
  const warnings = []
  ctx.logger = {
    warn(...args) { warnings.push(args.map(String).join(' ')) },
    info() {},
  }
  const archived = []
  const cwds = new Map()
  const agents = new Map()
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      const calls = []
      const nextStep = [...saved[sessionId]?.nextStep ?? []]
      const nextTurn = [...saved[sessionId]?.nextTurn ?? []]
      const tools = new Map()
      agents.set(sessionId, {
        id: sessionId,
        session: {
          id: sessionId,
          seq: 0,
          header: { cwd: cwds.get(sessionId) ?? team },
          requestHeader: () => undefined,
          deriveMessages: () => [],
        },
        ctx: { tools: { register: (def) => { tools.set(def.name, def); return () => tools.delete(def.name) } } },
        tools,
        calls,
        status: 'idle',
        followup(message) { calls.push(['followup', message]); nextTurn.push(message); persist(agents) },
        steer(message) { calls.push(['steer', message]); nextStep.push(message); persist(agents) },
        inject(message) { calls.push(['inject', message]); nextStep.push(message); persist(agents) },
        send(message, target, wakeup) {
          ;(target === 'next-turn' ? nextTurn : nextStep).push(message)
          calls.push(['send', message, target, wakeup])
          persist(agents)
        },
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: {
          nextStep,
          nextTurn,
          prepend(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).unshift(message); persist(agents) },
          append(target, message) { ;(target === 'next-turn' ? nextTurn : nextStep).push(message); persist(agents) },
          remove(id) {
            for (const list of [nextStep, nextTurn]) {
              const at = list.findIndex(m => m.id === id)
              if (at !== -1) { list.splice(at, 1); persist(agents); return true }
            }
            return false
          },
        },
      })
    }
    return agents.get(sessionId)
  }

  let createdCount = 0
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      list: () => [{ id: 'w1', path: team }],
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async (sessionId, options) => { archived.push([sessionId, options]) },
    },
    sessionController: {
      create: async (options) => {
        if (typeof fail.onCreate === 'function') await fail.onCreate()
        const sessionId = `s${++createdCount}`
        cwds.set(sessionId, options.cwd ?? team)
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: {
      flush: async (session) => {
        if (typeof fail.onFlush === 'function') await fail.onFlush(session)
        if (fail.flush === true) throw new Error('transient flush error')
      },
    },
  })

  const rt = createRuntime(ctx, { home })
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const stop = async () => {
    await ctx.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
  return { ctx, rt, home, rootDir, archived, agentOf, state, fail, warnings, stop }
}

function installUsablePreset(host, presetForSession = () => 'standard') {
  const get = host.ctx.get
  host.ctx.get = (name) => {
    if (name === 'agentPresets') {
      return {
        defaultId: 'standard',
        serviceFor: () => undefined,
        presetForSession,
        list: async () => [{ id: 'standard', name: 'Standard' }, { id: 'ptc', name: 'PTC' }, { id: 'other', name: 'Other' }],
        acquireScope: async id => ({ key: id }),
      }
    }
    if (name === 'systemPrompt') return { assemble: async () => ({ sections: [{ name: 'bot-identity', text: '' }] }) }
    return get(name)
  }
}

function requestError(host, agent, failure) {
  return host.ctx.listeners.get('agent/request-error').at(-1)({
    agent, failure, signal: AbortSignal.timeout(5_000),
  }, async () => 'next')
}

async function createPresetPause(host, { id = 'b', inputId = 'preset-input', text = 'Keep the parked request' } = {}) {
  await host.rt.load()
  const agent = host.agentOf(id)
  const failure = { code: 'REQUEST_TOO_LARGE', status: 413, message: 'request too large' }
  agent.status = 'running'
  const input = { id: inputId, role: 'user', content: [{ type: 'text', text }], source: { kind: 'user' } }
  agent.inbox.prepend('next-turn', input)
  const create = host.rt.createSession
  host.rt.createSession = async () => {
    throw Object.assign(new Error('Pick another preset in the Bot settings.'), { code: 'ds-bot/agent-preset-unusable' })
  }
  await requestError(host, agent, failure)
  const end = { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', failure } } }
  agent.session.seq = 1
  agent.session.eventAt = seq => seq === 0 ? end : undefined
  agent.status = 'idle'
  assert.ok(await waitFor(() => !host.rt.isSwitchingPart(id)), `${failureText}; preset pause did not settle`)
  host.rt.createSession = create
  return { agent, input }
}

test('3259 P1: precommit pause with an unarchivable fresh part bounds archive retries and saves', async (t) => {
  let archives = 0
  const host = makeFixture({
    seed: {
      switching: {
        b: {
          botId: 'b',
          freshId: 'old-fresh',
          attempts: 1,
          since: Date.now(),
          precommitPause: { reason: 'ds-bot/agent-preset-unusable', message: 'Pick another preset', keys: [] },
        },
      },
    },
  })
  t.after(host.stop)
  await host.rt.load()
  host.rt.botOf('b').failures = { b: { code: 'TURN_PAUSED_PART_SWITCH', message: 'Pick another preset', at: 1 } }
  await host.rt.save()
  host.ctx.workspaceRegistry.archiveSession = async (id) => {
    if (id === 'old-fresh') { archives += 1; throw new Error('busy') }
  }
  let saves = 0
  const save = host.rt.save
  host.rt.save = async (...args) => { saves += 1; return save(...args) }
  for (let i = 0; i < 8; i += 1) await host.rt.heldBack()
  const entry = host.rt.state.switching.b
  assert.equal(archives, 4, `${failureText}; paused fresh-part archive retries must stop at HELD_RETRY_MAX_ATTEMPTS`)
  assert.equal(entry?.stalled, true, `${failureText}; paused fresh-part archive failures must reach stalled`)
  assert.ok(entry?.precommitPause !== undefined, `${failureText}; pause metadata must remain for explicit recovery`)
  assert.equal(host.rt.botOf('b').failures?.b?.code, 'TURN_PAUSED_PART_SWITCH', failureText)
  assert.equal(host.rt.botOf('b').blocked, undefined, `${failureText}; bounded orphan cleanup must not block the Bot`)
  assert.ok(saves <= 4, `${failureText}; bounded retries must not keep rewriting state.json (saves=${saves})`)
  const archivesAtStall = archives
  const savesAtStall = saves
  await host.rt.heldBack()
  assert.equal(archives, archivesAtStall, `${failureText}; stalled precommit pause must not archive again automatically`)
  assert.equal(saves, savesAtStall, `${failureText}; stalled precommit pause must not save again`)
  host.ctx.workspaceRegistry.archiveSession = async () => {}
  await host.rt.recoverNewPart('b', 'b')
  assert.ok(await waitFor(() => host.rt.chatOf('b') !== 'b' && !host.rt.isSwitchingPart('b')), `${failureText}; explicit Continue must recover a stalled precommit pause`)
  assert.equal(host.rt.chatOf('b'), 's1', `${failureText}; Continue must create the fresh part`)
  assert.equal(host.rt.isPrecommitPaused('b'), false, `${failureText}; Continue recovery must clear the pause`)
  await host.rt.heldBack()
  assert.equal(host.rt.state.partSwitchOrphans?.['old-fresh'], undefined, `${failureText}; Continue recovery must leave the old fresh part retireable`)
})

test('3259 P1: pause-pending missing source with an unarchivable orphan stops retrying and clears the pending flush', async (t) => {
  let archives = 0
  let saves = 0
  const host = makeFixture({
    fail: { onFlush: () => { throw new Error('disk full') } },
  })
  t.after(host.stop)
  await host.rt.load()
  const agent = host.agentOf('b')
  agent.status = 'running'
  const input = { id: 'p1b-input', role: 'user', content: [{ type: 'text', text: 'Keep me' }], source: { kind: 'user' } }
  agent.inbox.prepend('next-turn', input)
  const create = host.rt.createSession
  host.rt.createSession = async () => 's1'
  const desired = host.rt.desiredModel
  host.rt.desiredModel = async (...args) => {
    if (host.rt.state.switching.b?.freshId === 's1') {
      throw Object.assign(new Error('Pick another preset in the Bot settings.'), { code: 'ds-bot/agent-preset-unusable' })
    }
    return desired(...args)
  }
  await requestError(host, agent, { code: 'REQUEST_TOO_LARGE', status: 413, message: 'request too large' })
  assert.ok(await waitFor(() => !host.rt.isSwitchingPart('b')), `${failureText}; pause-pending switch did not settle`)
  assert.equal(host.rt.state.switching.b?.freshId, 's1', `${failureText}; fresh part must be journaled before the pause flush fails`)
  assert.equal(host.rt.state.switching.b?.precommitPause, undefined, `${failureText}; pause must stay uncommitted while its flush fails`)
  assert.equal(host.rt.isPrecommitPaused('b'), true, failureText)
  host.rt.createSession = create
  host.ctx.workspaceRegistry.archiveSession = async (id) => {
    if (id === 's1') { archives += 1; throw new Error('busy') }
  }
  const resolve = host.ctx.sessionController.resolveAgent
  host.ctx.sessionController.resolveAgent = async (sessionId) => {
    if (sessionId === 'b') throw Object.assign(new Error('session not found'), { code: 'session/not-found' })
    return resolve(sessionId)
  }
  const save = host.rt.save
  host.rt.save = async (...args) => { saves += 1; return save(...args) }
  for (let i = 0; i < 8; i += 1) await host.rt.heldBack()
  assert.ok(archives <= 5, `${failureText}; pause-pending missing source orphan retries must be bounded (archives=${archives})`)
  assert.equal(host.rt.state.switching.b?.stalled, true, `${failureText}; pause-pending missing source must reach stalled`)
  assert.equal(host.rt.isPrecommitPaused('b'), false, `${failureText}; missing source must clear the pending pause flush`)
  assert.ok(saves <= 5, `${failureText}; bounded pause-pending retries must not keep saving (saves=${saves})`)
  const archivesAtStall = archives
  const savesAtStall = saves
  await host.rt.heldBack()
  assert.equal(archives, archivesAtStall, failureText)
  assert.equal(saves, savesAtStall, failureText)
})

test('3259 P1: orphan journal retries are bounded and exhaustion stops scheduling timers', async (t) => {
  const realSetTimeout = globalThis.setTimeout
  t.mock.timers.enable({ apis: ['setTimeout'], now: Date.now() })
  t.after(() => { t.mock.timers.reset(); globalThis.setTimeout = realSetTimeout })
  const delays = []
  const mockSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = (fn, ms, ...args) => {
    delays.push(ms)
    return mockSetTimeout(fn, ms, ...args)
  }
  let archives = 0
  const host = makeFixture({ seed: { partSwitchOrphans: { 'orphan-1': 'b' } } })
  t.after(host.stop)
  await host.rt.load()
  host.ctx.workspaceRegistry.archiveSession = async (id) => {
    if (id === 'orphan-1') { archives += 1; throw new Error('busy') }
  }
  for (let i = 0; i < 8; i += 1) await host.rt.heldBack()
  assert.equal(archives, 5, `${failureText}; orphan journal archive retries must stop after HELD_RETRY_MAX_ATTEMPTS`)
  assert.deepEqual(host.rt.state.partSwitchOrphans, { 'orphan-1': 'b' }, `${failureText}; exhausted orphan must stay journaled for explicit recovery`)
  assert.equal(host.warnings.filter(line => line.includes('stopping background orphan archive retries')).length, 1, `${failureText}; exhaustion must warn once`)
  assert.ok(delays.length >= 1, `${failureText}; first retry must have scheduled a heldBack timer`)
  const scheduledBeforeTick = delays.length
  t.mock.timers.tick(5_000)
  await new Promise(resolve => realSetTimeout(resolve, 30))
  assert.equal(archives, 5, `${failureText}; exhausted orphan must not archive on the fired retry timer`)
  assert.equal(delays.length, scheduledBeforeTick, `${failureText}; exhausted orphan must not schedule another heldBack timer`)
})

test('3259 P2: a settled precommit pause does not block global heldBack backoff reset', async (t) => {
  const realSetTimeout = globalThis.setTimeout
  const delays = []
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms === 5_000) delays.push(ms)
    return realSetTimeout(fn, ms, ...args)
  }
  t.after(() => { globalThis.setTimeout = realSetTimeout })
  let failArchive = true
  const host = makeFixture({
    seed: {
      switching: { b: { botId: 'b', precommitPause: { reason: 'ds-bot/agent-preset-unusable', message: 'Pick another preset', keys: [] } } },
    },
  })
  t.after(host.stop)
  await host.rt.load()
  host.ctx.workspaceRegistry.archiveSession = async () => {
    if (failArchive) throw new Error('busy')
  }
  host.rt.state.partSwitchOrphans = { 'orphan-a': 'b' }
  await host.rt.retirePartSwitchOrphans()
  assert.equal(delays.length, 1, `${failureText}; failing orphan archive must schedule the first retry timer`)
  failArchive = false
  await host.rt.retirePartSwitchOrphans()
  assert.equal(host.rt.state.partSwitchOrphans, undefined, failureText)
  await host.rt.heldBack()
  failArchive = true
  host.rt.state.partSwitchOrphans = { 'orphan-b': 'b' }
  await host.rt.retirePartSwitchOrphans()
  assert.equal(delays.length, 2, `${failureText}; settled precommit pause must not pin heldBack backoff or its timer`)
})

test('3259 P2: Continue keeps overflow and tool-history repair flags for legacy paused records', async (t) => {
  {
    const host = makeFixture({
      seed: { switching: { b: { botId: 'b', precommitPause: { reason: 'generic', keys: [] } } } },
    })
    t.after(host.stop)
    await host.rt.load()
    const agent = host.agentOf('b')
    const end = { type: 'turn/end', data: { turn: 1, reason: { kind: 'error', failure: { code: 'REQUEST_TOO_LARGE', status: 413, message: 'request too large' } } } }
    agent.session.seq = 1
    agent.session.eventAt = seq => seq === 0 ? end : undefined
    const input = { id: 'continue-overflow', role: 'user', content: [{ type: 'text', text: 'Keep overflow input' }], source: { kind: 'user' } }
    agent.inbox.prepend('next-turn', input)
    await host.rt.recoverNewPart('b', 'b')
    assert.notEqual(host.rt.chatOf('b'), 'b', failureText)
    const segment = host.state().bots.b.segments?.at(-1)
    assert.equal(segment?.fallback, 'overflow', `${failureText}; Continue must keep the overflow flag on a paused retry`)
  }
  {
    const host = makeFixture({
      seed: { switching: { b: { botId: 'b', precommitPause: { reason: 'generic', keys: [] } } } },
    })
    t.after(host.stop)
    await host.rt.load()
    const agent = host.agentOf('b')
    agent.session.deriveMessages = () => [
      { role: 'assistant', content: [{ type: 'tool-call', id: 'orphan-call', name: 'read', arguments: '{}' }] },
      { role: 'user', content: [{ type: 'text', text: 'continue after malformed tool history' }] },
    ]
    const input = { id: 'continue-tools', role: 'user', content: [{ type: 'text', text: 'Keep tool repair input' }], source: { kind: 'user' } }
    agent.inbox.prepend('next-turn', input)
    await host.rt.recoverNewPart('b', 'b')
    assert.notEqual(host.rt.chatOf('b'), 'b', failureText)
    const segment = host.state().bots.b.segments?.at(-1)
    assert.equal(segment?.fallback, 'tool-history', `${failureText}; Continue must keep the tool-history repair flag on a paused retry`)
  }
})

test('3259 P2: followPreset keeps persisted overflow and tool-history repair flags', async (t) => {
  {
    const host = makeFixture()
    t.after(host.stop)
    await createPresetPause(host)
    installUsablePreset(host, () => 'standard')
    await host.rt.updateBot('b', { agentPreset: 'ptc' })
    assert.ok(await waitFor(() => host.rt.chatOf('b') !== 'b' && !host.rt.isSwitchingPart('b')), `${failureText}; preset edit did not recover the overflow pause`)
    const segment = host.state().bots.b.segments?.at(-1)
    assert.equal(segment?.fallback, 'overflow', `${failureText}; followPreset must keep the persisted overflow flag`)
  }
  {
    const host = makeFixture({
      seed: { switching: { b: { botId: 'b', precommitPause: { reason: 'generic', keys: [] }, toolHistoryRepair: true } } },
    })
    t.after(host.stop)
    await host.rt.load()
    installUsablePreset(host, () => 'standard')
    await host.rt.updateBot('b', { agentPreset: 'ptc' })
    assert.ok(await waitFor(() => host.rt.chatOf('b') !== 'b' && !host.rt.isSwitchingPart('b')), `${failureText}; preset edit did not recover the tool-history pause`)
    const segment = host.state().bots.b.segments?.at(-1)
    assert.equal(segment?.fallback, 'tool-history', `${failureText}; followPreset must keep the persisted tool-history repair flag`)
  }
})

test('3259 P2: followPreset scopes bot.blocked to the paused part and room', async (t) => {
  const host = makeFixture()
  t.after(host.stop)
  await createPresetPause(host)
  installUsablePreset(host, () => 'standard')
  const bot = host.rt.botOf('b')
  bot.blocked = { code: 'TURN_PAUSED_LOOP', sessionId: 'b', at: 1 }
  await host.rt.save()
  await host.rt.updateBot('b', { agentPreset: 'ptc' })
  await new Promise(resolve => setTimeout(resolve, 150))
  assert.equal(host.rt.chatOf('b'), 'b', `${failureText}; a block on the paused part itself must still stop automatic preset recovery`)
  assert.ok(host.rt.state.switching.b?.precommitPause !== undefined, failureText)
  bot.blocked = { code: 'TURN_PAUSED_LOOP', sessionId: 'other-session', roomId: 'other-room', at: 2 }
  await host.rt.save()
  await host.rt.updateBot('b', { agentPreset: 'other' })
  assert.ok(await waitFor(() => host.rt.chatOf('b') !== 'b' && !host.rt.isSwitchingPart('b'), 2_000), `${failureText}; a block on another conversation must not stop preset recovery for this paused part`)
})

test('3259 P2: pending pause flush stays guarded until the required save resolves', async (t) => {
  let failFlush = true
  const host = makeFixture({ fail: { onFlush: () => { if (failFlush) throw new Error('disk full') } } })
  t.after(host.stop)
  await host.rt.load()
  const agent = host.agentOf('b')
  agent.status = 'running'
  const input = { id: 'p25-input', role: 'user', content: [{ type: 'text', text: 'Keep during save' }], source: { kind: 'user' } }
  agent.inbox.prepend('next-turn', input)
  host.rt.createSession = async () => {
    throw Object.assign(new Error('Pick another preset in the Bot settings.'), { code: 'ds-bot/agent-preset-unusable' })
  }
  await requestError(host, agent, { code: 'REQUEST_TOO_LARGE', status: 413, message: 'request too large' })
  assert.ok(await waitFor(() => !host.rt.isSwitchingPart('b')), failureText)
  assert.equal(host.rt.state.switching.b?.precommitPause, undefined, `${failureText}; pause must remain uncommitted while its flush fails`)
  assert.equal(host.rt.isPrecommitPaused('b'), true, `${failureText}; a failed pause flush must leave a pending pause`)
  host.rt.botOf('b').blocked = { code: 'PART_SWITCH_FAILED', sessionId: 'b', at: 1 }
  await host.rt.save()
  agent.status = 'idle'
  failFlush = false
  const saveEntered = Promise.withResolvers()
  const releaseSave = Promise.withResolvers()
  const realSave = host.rt.save
  let gateArmed = true
  host.rt.save = async (...args) => {
    if (gateArmed && args[0]?.required === true && host.rt.state.switching.b?.precommitPause !== undefined) {
      gateArmed = false
      saveEntered.resolve()
      await releaseSave.promise
      return realSave(...args)
    }
    return realSave(...args)
  }
  const retry = host.rt.heldBack()
  let caught
  try {
    await saveEntered.promise
    await assert.rejects(host.rt.recoverNewPart('b', 'b'), /Waiting for the current input to be saved/, `${failureText}; concurrent recovery must wait while the pause save is in flight`)
    assert.equal(host.rt.isPrecommitPaused('b'), true, `${failureText}; pending pause flush must stay active during the required save`)
  } catch (error) {
    caught = error
  } finally {
    releaseSave.resolve()
  }
  await retry.catch(() => {})
  if (caught !== undefined) throw caught
  assert.ok(host.rt.state.switching.b?.precommitPause !== undefined, `${failureText}; pause must commit after the required save resolves`)
  assert.equal(host.state().bots.b.blocked, undefined, `${failureText}; committing the pause must clear its own PART_SWITCH_FAILED block`)
  await assert.rejects(host.rt.recoverNewPart('b', 'b'), /Could not start a new part right now/, `${failureText}; a completed save must clear the pending pause flush guard`)
})

test('3259 P2: partSwitchPauses uses active room member sessions and deduplicates legacy room parts', () => {
  const failure = { code: 'TURN_PAUSED_PART_SWITCH', message: 'paused', at: 1 }
  const bot = { id: 'b', name: 'Writer', failures: { 'member-active': failure, 'member-stale': failure } }
  const roster = {
    byId: { b: bot },
    roomsById: {
      room: { id: 'room', sessionId: 'room-2', members: ['b'], memberSessions: { b: 'member-active' }, parts: ['member-active', 'member-stale', 'member-active'] },
    },
  }
  assert.deepEqual(partSwitchPauses(roster, 'room-2').map(entry => entry.partId), ['member-active'], `${failureText}; room pauses must follow active member sessions`)
  const legacy = {
    byId: { b: bot },
    roomsById: { room: { id: 'room', members: ['b'], parts: ['member-active', 'member-active'] } },
  }
  assert.deepEqual(partSwitchPauses(legacy, 'room').map(entry => entry.partId), ['member-active'], `${failureText}; legacy room fixtures must deduplicate parts`)
})
