// #3756: a Main Bot could not name an Agent preset when it created a Bot, though the
// create dialog and the external API could. `rt.createBot` already takes one and the
// roster already checks it; the tool only had to carry it.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

const ROSTER = [{ id: 'standard', name: 'Standard' }, { id: 'research', name: 'Research' }, { id: 'remote-node', name: 'Remote node' }]

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  prefs: { defaultBotPreset: 'research' },
  bots: {
    m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief', instructions: '', createdAt: 1 },
    b2: { id: 'b2', sessionId: 'b2', name: 'Writer', role: 'Writer', instructions: '', createdAt: 2 },
  },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

function start({ presets = ROSTER } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-create-preset-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  const services = {
    agentPresets: {
      list: async () => presets,
      presetForSession: () => null,
      serviceFor: () => undefined,
      acquireScope: async id => ({ key: { id }, [Symbol.asyncDispose]: async () => {} }),
      defaultId: 'standard',
    },
    systemPrompt: { assemble: async () => ({ sections: [{ name: 'harness:identity' }, { name: 'bot-identity' }] }) },
  }
  const ctx = fakeContext({ services })
  ctx.logger = { warn() {}, info() {} }
  // What each Session was created with, so a test can see the preset it runs on.
  const created = []
  const agents = new Map()
  let sessions = 0
  const agentOf = (sessionId) => {
    if (!agents.has(sessionId)) {
      agents.set(sessionId, {
        id: sessionId,
        session: { id: sessionId, header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] },
        ctx: { tools: { register: () => () => {}, restrict: () => {} }, on: () => () => {}, effect: () => {} },
        status: 'idle',
        followup() {},
        steer() {},
        inject() {},
        send() {},
        cancel() {},
        async whenIdle() {},
        async runMaintenance(fn) { return fn(AbortSignal.timeout(60_000)) },
        inbox: { nextStep: [], nextTurn: [], prepend() {}, append() {}, remove: () => false },
      })
    }
    return agents.get(sessionId)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: () => undefined,
      resolveByPath: async () => undefined,
      create: async path => ({ id: 'w-new', path }),
      archiveSession: async () => {},
      unarchiveSession: async () => {},
      attachSession: async () => {},
    },
    sessionController: {
      create: async (options) => {
        const sessionId = `s${++sessions}`
        created.push({ sessionId, ...options })
        return { sessionId }
      },
      resolveAgent: async sessionId => ({ agent: agentOf(sessionId) }),
      selectModel: async () => {},
      page: async () => ({ records: [], hasMore: false }),
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  const state = () => JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  const tool = (name, args, sessionId = 'm1') => rt.teamTools.find(d => d.name === name).execute(args, { agent: { id: sessionId } })
  const create = (args) => tool('create_bot', { name: 'Editor', role: 'Editor', instructions: 'Edit things.', ...args })
  const botNamed = name => Object.values(state().bots).find(bot => bot.name === name)
  const stop = async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { rt, ctx, created, state, tool, create, botNamed, stop }
}

test('create_bot carries the Agent preset the user named (#3756)', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.rt.load()

  const create = host.rt.teamTools.find(entry => entry.name === 'create_bot')
  assert.equal(Object.hasOwn(create.parameters.properties, 'agent_preset'), true, 'the model can name a preset at all')

  const answer = await host.create({ name: 'Named', agent_preset: 'remote-node' })
  assert.match(String(answer), /Created Named/)
  const bot = host.botNamed('Named')
  assert.equal(bot.agentPreset, 'remote-node', 'the named preset is stored')
  // A Bot's id is the id of its own Session.
  const session = host.created.find(entry => entry.sessionId === bot.id)
  assert.equal(session?.agentPreset, 'remote-node', 'the Session starts on it too')
})

test('without the argument a new Bot still inherits the user preset for new Bots (#3756)', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.rt.load()

  await host.create({ name: 'Inherited' })
  const bot = host.botNamed('Inherited')
  assert.equal(bot.agentPreset, 'research', 'the user default for new Bots still applies')
})

test('an unknown Agent preset is refused and leaves no half-made Bot (#3756)', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.rt.load()

  const answer = String(await host.create({ name: 'Broken', agent_preset: 'no-such-preset' }))
  assert.match(answer, /^Could not create the Bot: /)
  assert.match(answer, /no-such-preset/)
  assert.equal(host.botNamed('Broken'), undefined, 'no Bot is left behind')
})

test('an empty Agent preset is not the same as leaving it out (#3756)', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.rt.load()

  await host.create({ name: 'OnDefault', agent_preset: '' })
  const bot = host.botNamed('OnDefault')
  assert.equal(bot.agentPreset, undefined, 'no preset is stored, so the harness chooses')
  const session = host.created.find(entry => entry.sessionId === bot.id)
  assert.equal(session?.agentPreset, 'standard', 'the Session runs on the harness default, not the user one')
})

test('update_bot still cannot choose an Agent preset, by tool or by roster (#3756)', async (t) => {
  const host = start()
  t.after(host.stop)
  await host.rt.load()

  const update = host.rt.teamTools.find(entry => entry.name === 'update_bot')
  assert.equal(Object.hasOwn(update.parameters.properties, 'agent_preset'), false, 'the model cannot name a preset on update')
  await assert.rejects(
    () => host.rt.updateBot('b2', { agentPreset: 'research' }, 'm1'),
    /Only the user can choose the agent preset/,
  )
})
