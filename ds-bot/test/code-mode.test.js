import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolBatchExecutionError, defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { fakeContext } from './fake-ctx.js'

import { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture, registerTestAgent } from '@deepseek-ai/dsh-agent-loop-testkit'
import * as codeMode from '../code-mode.js'
import { renderToolsSdk } from '@deepseek-ai/dsh-tool-registry-ptc'
import { NativeToolRegistry, ToolStep } from '@deepseek-ai/dsh-tools/pipeline'
import { CodeModeRegistry, Config, capResultText, renderCompactSdk } from '../src/host/code-mode.js'
import { codeModeRegistries } from '../src/host/code-mode/registry-view.js'
import { openCoordinationDb } from '../src/host/coordination-db.js'
import { toolSchemasOf } from '../src/host/tools.js'
import { createTestSession } from './test-session.js'

test('the main plugin loads without the optional code-mode entry', async () => {
  const plugin = await import('../plugin.js')
  assert.equal(typeof plugin.apply, 'function')
  assert.equal(typeof codeMode.apply, 'function')
})

const currentCodeMode = (ctx, scope) => ctx.tools.get('run_code', scope)

const fixture = JSON.parse(readFileSync(new URL('./fixtures/code-mode-tools.json', import.meta.url)))
const definitions = fixture.map(tool => ({ ...tool, output: { schema: tool.output, render: () => [] } }))

async function boot(t, config, dependencies) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, dependencies)
  await provideWorkingDirectoryFixture(ctx)
  const events = []
  const agent = { ctx, session: { id: 'code-mode-test', header: { cwd: process.cwd() }, append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event } } }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  if (config !== undefined) await scope.ctx.plugin(codeMode, config)
  const register = (name, execute = async () => 'ok', options = {}) => ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
  }), options)
  const run = (calls, options = {}) => ctx.tools.execute({ calls, agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal, ...options })
  return { ctx, events, agent, register, run }
}

const call = (name, args = {}, id = name) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const program = code => call('run_code', { code, description: 'Test code mode' })
const content = result => result.results[0].result.content.map(block => block.text ?? '').join('\n')

test('code mode starts cleanly without ctx.ptcRuntime and registers the Bot team API with zero errors', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-startup-'))
  const ctx = fakeContext({ services: { tools: {}, systemPrompt: {} } })
  Object.assign(ctx.tools, { setRoot: () => () => {}, getAll: () => [], get: () => undefined })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  let route
  ctx.connection.fetch.register = definition => {
    if (definition.path === '/api/bot') route = definition
    return () => {}
  }
  ctx.plugin = async definition => {
    if (definition.inject.some(name => ctx.get(name) === undefined)) return
    await definition.apply(ctx)
  }
  const entry = await import('../plugin.js')
  await entry.apply(ctx, { home, diagnosticsFile: false, codeMode: { enabled: true } })
  assert.ok(route, 'the Bot team API must start without ctx.ptcRuntime')
  const response = await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint: 'diagnostics' }),
  }))
  const report = await response.json()
  assert.equal(report.ok, true)
  assert.match(report.value.markdown, /No host errors recorded/)
  assert.equal(ctx.registeredTools.has('run_code'), false)
})

test('a Router under a real PTC root can call Worker tools natively without changing the Direct root', async t => {
  const { PtcRuntime } = await import('@deepseek-ai/dsh-ptc-runtime')
  class TestRuntime extends PtcRuntime {
    language = 'typescript'
    isolation = 'test'
    get programFormat() { return 'function-body' }
    resolve(request) { return { ...request, cwd: process.cwd() } }
    async run() { assert.fail('Router must never enter the PTC runtime') }
  }
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await ctx.plugin(TestRuntime)
  await mountAgentLoopTestDependencies(ctx, { tools: { mode: 'ptc' } })
  await provideWorkingDirectoryFixture(ctx)
  const agent = { id: 'router', session: { id: 'router', header: { cwd: process.cwd() }, append() {} } }
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const ptc = ctx.tools.selectRoot(agent)
  const names = async () => (await ctx.systemPrompt.assemble({ agent, scope: agent })).tools.map(t => t.name)
  let peerTurn = false
  const rt = {
    isBotSession: () => true, onSaved: () => () => {},
    isRouterPrimarySession: (id, options) => id === agent.id && (!peerTurn || options?.includePeerTurns),
  }
  await ctx.plugin({
    inject: codeMode.inject,
    apply(child) { installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) }) },
  })
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(child) {
      child.tools.register(defineTool({
        name: 'worker_list', description: 'List Workers', parameters: {},
        output: { schema: { type: 'string' }, render: (_, value) => [{ type: 'text', text: value }] },
        execute: async () => 'listed',
      }))
    },
  })
  assert.deepEqual(await names(), ['run_code'])
  await rt.scopeCodeMode(agent)
  await rt.scopeCodeMode(agent)
  assert.deepEqual(await names(), ['worker_list'])
  assert.equal(ctx.tools.selectRoot(undefined), ptc)
  const result = await ctx.tools.execute({ calls: [call('worker_list')], agent, signal: new AbortController().signal })
  assert.equal(content(result), 'listed')
  peerTurn = true
  await rt.scopeCodeMode(agent)
  assert.equal(rt.codeModeFor(agent.id), 'off')
  assert.ok(ctx.tools.selectRoot(agent) instanceof NativeToolRegistry)
  const replacement = { id: agent.id, session: agent.session }
  const nextScope = createScope(ctx, replacement)
  replacement.ctx = nextScope.ctx
  t.after(() => nextScope.dispose())
  await rt.scopeCodeMode(replacement)
  assert.ok(ctx.tools.selectRoot(replacement) instanceof NativeToolRegistry)
  peerTurn = false
  rt.isRouterPrimarySession = () => false
  await rt.scopeCodeMode(replacement)
  assert.ok(ctx.tools.selectRoot(replacement) instanceof CodeModeRegistry)
  const restored = await ctx.systemPrompt.assemble({ agent: replacement, scope: replacement })
  assert.ok(restored.tools.some(tool => tool.name === 'tool_search'))
  const resynced = []
  rt.isRouterPrimarySession = id => id === replacement.id
  rt.syncScopedSession = id => resynced.push([id, ctx.tools.selectRoot(replacement) instanceof NativeToolRegistry])
  await rt.scopeCodeMode(replacement)
  assert.deepEqual(resynced, [[replacement.id, true]], 'reapply inherited masks after the native root is available')
})

test('the Bot switch scopes code-mode to owned Bot Agents and restores native execution on removal or unload', async t => {
  const { ctx, agent, register } = await boot(t)
  const fallback = undefined
  const owned = new Set([agent.session.id])
  const botScope = createScope(ctx, agent)
  agent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  const outsider = { session: { id: 'ordinary' } }
  const outsiderScope = createScope(ctx, outsider)
  outsider.ctx = outsiderScope.ctx
  t.after(() => outsiderScope.dispose())
  const groupRoom = { session: { id: 'group-room' } }
  const groupRoomScope = createScope(ctx, groupRoom)
  groupRoom.ctx = groupRoomScope.ctx
  t.after(() => groupRoomScope.dispose())
  register('read')
  let rt
  const mount = () => ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = { ctx: child, isBotSession: id => owned.has(id), roomOf: id => id === 'group-room' ? {} : undefined, onSaved: () => () => {} }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) })
    },
  })
  const fiber = mount()
  await fiber
  assert.doesNotThrow(() => rt.scopeCodeMode(undefined))
  rt.scopeCodeMode(outsider)
  assert.equal(currentCodeMode(ctx, outsider), fallback)
  assert.equal(currentCodeMode(ctx, agent), fallback)
  // Relay-only group room sessions stay on the ordinary native executor.
  rt.scopeCodeMode(groupRoom)
  assert.equal(currentCodeMode(ctx, groupRoom), fallback)
  rt.scopeCodeMode(agent)
  assert.ok(currentCodeMode(ctx, agent) !== undefined)
  const executor = currentCodeMode(ctx, agent)
  rt.scopeCodeMode(agent)
  assert.equal(currentCodeMode(ctx, agent), executor)
  assert.equal(currentCodeMode(ctx, undefined), fallback)
  const prompt = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(prompt.tools.map(tool => tool.name).sort(), ['run_code', 'tool_search', 'wait_for_script'])
  owned.add('missing-scope')
  assert.throws(() => rt.scopeCodeMode({ ctx, session: { id: 'missing-scope' } }), /Agent registration scope/)
  owned.delete('missing-scope')
  // Losing Bot ownership restores native execution on the same live Session.
  owned.clear()
  await rt.scopeCodeMode(agent)
  assert.ok(currentCodeMode(ctx, agent) === undefined)
  const nativePrompt = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(nativePrompt.tools.map(tool => tool.name), ['read'])
  assert.equal(nativePrompt.sections.some(section => section.name === 'tools:code-mode'), false)
  const afterRemove = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterRemove), 'ok')
  // Re-acquiring Bot ownership re-mounts CodeModeRegistry on the same live Session.
  owned.add(agent.session.id)
  rt.scopeCodeMode(agent)
  assert.ok(currentCodeMode(ctx, agent) !== undefined)
  // Unloading the plugin restores native execution on the same live Session.
  await fiber.dispose()
  assert.ok(currentCodeMode(ctx, agent) === undefined)
  const afterUnload = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterUnload), 'ok')
  assert.equal(rt.scopeCodeMode, undefined)
  // Reloading code-mode cleanly takes over again from the restored native fallback.
  const reloaded = mount()
  await reloaded
  rt.scopeCodeMode(agent)
  assert.ok(currentCodeMode(ctx, agent) !== undefined)
  await reloaded.dispose()
  assert.ok(currentCodeMode(ctx, agent) === undefined)
})

test('replacement Agents before disposal and delayed old agent/disposed events preserve the newer scope', async t => {
  const { ctx, register } = await boot(t)
  register('read')
  const makeAgent = (id) => {
    const agent = { session: { id } }
    const scope = createScope(ctx, agent)
    agent.ctx = scope.ctx
    t.after(() => scope.dispose())
    return agent
  }
  const oldAgent = makeAgent('bot-1')
  const newAgent = makeAgent('bot-1')
  let rt
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = { ctx: child, isBotSession: id => id === 'bot-1', onSaved: () => () => {} }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  rt.scopeCodeMode(oldAgent)
  assert.ok(currentCodeMode(ctx, oldAgent) !== undefined)
  // A newer Agent for the same Session replaces the old scope without throwing.
  assert.doesNotThrow(() => rt.scopeCodeMode(newAgent))
  const newExec = currentCodeMode(ctx, newAgent)
  assert.ok(newExec !== undefined)
  // Delayed disposal of the old Agent must not tear down the newer Agent's scope.
  ctx.emit('agent/disposed', { agent: oldAgent })
  assert.equal(currentCodeMode(ctx, newAgent), newExec)
  // Disposing the current Agent cleans up its scope without error.
  ctx.emit('agent/disposed', { agent: newAgent })
})

test('Bot code-mode omits an agent-scoped MCP tool while its connector prefix is disabled', async t => {
  const { ctx, agent } = await boot(t)
  const botScope = createScope(ctx, agent)
  agent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  const name = 'mcp__shared__search'
  const register = (child, toolName) => child.tools.register(defineTool({
    name: toolName, description: toolName, parameters: {},
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'ok',
  }))
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(child) {
      register(child, name)
      register(child, 'mcp__unrelated__search')
    },
  })
  let prefixes = []
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      const rt = {
        ctx: child, isBotSession: id => id === agent.session.id,
        selfOf: () => 'bot', connectorOffFor: () => prefixes, onSaved: () => () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({}) })
      rt.scopeCodeMode(agent)
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  const assemble = () => ctx.systemPrompt.assemble({ agent, scope: agent })
  const sdk = prompt => prompt.sections.find(section => section.name === 'tools:code-mode').text
  assert.match(sdk(await assemble()), /mcp\.shared/)
  prefixes = ['mcp__shared__']
  const disabled = await assemble()
  assert.match(sdk(disabled), /mcp\.unrelated/)
  assert.doesNotMatch(sdk(disabled), /mcp\.shared/)
  assert.equal(disabled.tools.some(tool => tool.name === name), false)
})

test('a Bot in Code Mode is not told of the tools of a plugin that is off for it', async t => {
  const { ctx, agent } = await boot(t)
  const botScope = createScope(ctx, agent)
  agent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(child) {
      for (const name of ['mcp__notes__search', 'mcp__unrelated__search']) {
        child.tools.register(defineTool({
          name, description: name, parameters: {},
          output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
          execute: async () => 'ok',
        }))
      }
    },
  })
  let off = false
  let host
  const asked = []
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      const rt = {
        ctx: child, isBotSession: id => id === agent.session.id, selfOf: () => 'bot', onSaved: () => () => {},
        pluginToolBlockerFor: botId => { asked.push(botId); return name => off && name.startsWith('mcp__notes__') },
      }
      host = rt
      installBotCodeMode(rt, { ctx: child, plugin: codeMode, config: Config({ mode: 'layered' }) })
      rt.scopeCodeMode(agent)
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  const promptOf = async () => (await ctx.systemPrompt.assemble({ agent, scope: agent })).sections
  const sdkOf = sections => sections.find(section => section.name === 'tools:code-mode').text
  const names = async () => {
    const batch = await codeModeRegistries.get(ctx.tools.get('run_code', agent)).execute({
      calls: [{ type: 'tool-call', id: `names-${off}`, name: 'run_code', arguments: JSON.stringify({ code: 'return ALL_TOOLS.map(tool => tool.name)' }) }],
      agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
    })
    return batch.results[0].result.content[0].text
  }
  // What `use_pack` adds to its answer.
  const packText = () => host.codeModeDeltaFor(agent.session.id, toolSchemasOf(ctx, agent).filter(tool => tool.name.startsWith('mcp__')))
  const before = sdkOf(await promptOf())
  assert.match(packText(), /notes/)
  assert.match(before, /mcp\.notes/)
  assert.match(await names(), /mcp__notes__search/)

  off = true
  assert.match(await names(), /mcp__unrelated__search/)
  assert.doesNotMatch(await names(), /mcp__notes__search/)
  assert.match(packText(), /unrelated/)
  assert.doesNotMatch(packText(), /notes/)
  const sections = await promptOf()
  // The prompt the provider has cached stays; the change is told after it.
  assert.equal(sdkOf(sections), before)
  assert.match(sections.find(section => section.name === 'mcp:__dsbot_added_tools__').text, /mcp__notes__search|mcp\.notes/)
  assert.deepEqual([...new Set(asked)], ['bot'])
})

test('releaseEntry catches scope.dispose rejections, logs via rt.warn, and avoids unhandled rejections', async t => {
  const { ctx, register } = await boot(t)
  register('read')
  const agent = { session: { id: 'bot-dispose-fail' } }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  const owned = new Set(['bot-dispose-fail'])
  const warnings = []
  const unhandled = []
  const onUnhandled = reason => unhandled.push(reason)
  process.on('unhandledRejection', onUnhandled)
  t.after(() => process.off('unhandledRejection', onUnhandled))
  let rt
  let disposeCalled = false
  const plugin = {
    ...codeMode,
    apply(scopeCtx, config, options) {
      codeMode.apply(scopeCtx, config, options)
      const origDispose = scopeCtx.fiber.dispose.bind(scopeCtx.fiber)
      scopeCtx.fiber.dispose = async () => {
        disposeCalled = true
        await origDispose()
        throw new Error('dispose boom')
      }
    },
  }
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => owned.has(id),
        onSaved: () => () => {},
        warn: (...args) => warnings.push(args.join(' ')),
      }
      installBotCodeMode(rt, { ctx: child, plugin, config: Config({}) })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  rt.scopeCodeMode(agent)
  assert.ok(currentCodeMode(ctx, agent) !== undefined)
  // Fire-and-forget release (as in sync / hideBotUnusedTools) must not produce an unhandled rejection.
  owned.clear()
  void rt.scopeCodeMode(agent)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(disposeCalled, true)
  assert.equal(unhandled.length, 0)
  assert.ok(warnings.some(msg => msg.includes('dispose boom')))
  assert.ok(currentCodeMode(ctx, agent) === undefined)
})

test('releaseEntry mounts native fallback immediately after disposeSync without an async fail-closed gap', async t => {
  const { ctx, register } = await boot(t)
  register('read')
  const agent = { session: { id: 'bot-no-gap' } }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  let mode = 'layered'
  let releaseDispose
  const disposeGate = new Promise(resolve => { releaseDispose = resolve })
  const plugin = {
    ...codeMode,
    apply(scopeCtx, config, options) {
      const executor = codeMode.apply(scopeCtx, config, options)
      const origDispose = scopeCtx.fiber.dispose.bind(scopeCtx.fiber)
      scopeCtx.fiber.dispose = async () => {
        await disposeGate
        return origDispose()
      }
      return executor
    },
  }
  let rt
  const fiber = ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      rt = {
        ctx: child,
        isBotSession: id => id === 'bot-no-gap',
        selfOf: id => id,
        botOf: () => ({ id: 'bot-no-gap', codeMode: mode }),
        onSaved: () => () => {},
        warn: () => {},
      }
      installBotCodeMode(rt, { ctx: child, plugin, config: Config({}) })
    },
  })
  await fiber
  t.after(() => fiber.dispose())
  rt.scopeCodeMode(agent)
  assert.ok(currentCodeMode(ctx, agent) !== undefined)

  // Switch live Bot from layered -> off while scope.dispose() is still blocked.
  mode = 'off'
  const switching = rt.scopeCodeMode(agent)
  // Allow Cordis's single microtask fiber activation to mount the native fallback while
  // scope.dispose() is STILL blocked on disposeGate (eliminating the async dispose gap).
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(currentCodeMode(ctx, agent), undefined)
  const midSwitch = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(midSwitch), 'ok')

  // Release scope.dispose() and verify the native executor stays mounted and healthy.
  releaseDispose()
  await switching
  assert.equal(currentCodeMode(ctx, agent), undefined)
  const afterSwitch = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterSwitch), 'ok')
})

// The first config is what a profile row that sets something else leaves, as the Docker image's
// row does: it replaces the whole config of the shipped row.
for (const [what, codeModeConfig, expectedOn] of [
  ['a config that does not name it', {}, true],
  ['a legacy mode string', { codeMode: { mode: 'hybrid' } }, true],
  ['legacy mode off', { codeMode: { mode: 'off' } }, false],
  ['it on', { codeMode: { enabled: true } }, true],
  ['it off', { codeMode: { enabled: false } }, false],
]) test(`Code Mode with ${what}: plugin.js mounts code-mode directly on Bot Agents without ptcRuntime and restores native execution on unload`, async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-plugin-'))
  const root = new Context()
  t.after(async () => { await root.fiber.dispose(); rmSync(home, { recursive: true, force: true }) })
  await mountAgentLoopTestDependencies(root)
  await provideWorkingDirectoryFixture(root)
  root.tools.register(defineTool({
    name: 'read', description: 'read', parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'ok',
  }))
  const routerAgent = { id: 'a', session: { id: 'a', header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] }, status: 'idle', followup() {}, steer() {}, inject() {}, cancel() {}, async whenIdle() {}, inbox: { nextStep: [], nextTurn: [], remove() {} } }
  const botAgent = { id: 'w1', session: { id: 'w1', header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] }, status: 'idle', followup() {}, steer() {}, inject() {}, cancel() {}, async whenIdle() {}, inbox: { nextStep: [], nextTurn: [], remove() {} } }
  let routerScope
  let botScope
  await root.plugin({
    inject: ['tools', 'systemPrompt'],
    apply(loopCtx) {
      routerScope = createScope(loopCtx, routerAgent)
      botScope = createScope(loopCtx, botAgent)
    },
  })
  routerAgent.ctx = routerScope.ctx
  botAgent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  t.after(() => routerScope.dispose())
  await registerTestAgent(root, routerAgent)
  await registerTestAgent(root, botAgent)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: {
      a: {
        id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', model: 'deepseek/chat', createdAt: 1,
      },
    },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const seedDb = openCoordinationDb({ home })
  const { worker } = seedDb.workers.accept({ botId: 'a', title: 'Background run', input: ['Run check'], model: 'deepseek/chat' }, 'seed-w1')
  seedDb.workers.change(worker, ['queued'], { sessionId: 'w1', status: 'running' })
  seedDb.close()
  let route
  for (const [svc, impl] of Object.entries({
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async sid => ({ agent: sid === 'a' ? routerAgent : botAgent }), selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
    sessionTitle: { rename: async () => {} },
    workspaceRegistry: { get: () => undefined, list: () => [], resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    connection: { fetch: { register: def => { if (def.path === '/api/bot') route = def; return () => {} } } },
  })) {
    if (root.get(svc) === undefined) { root.provide(svc); root.set(svc, impl) }
  }
  const entry = await import('../plugin.js')
  const botFiber = root.plugin(entry, { home, diagnosticsFile: false, github: false, workspace: home, ...codeModeConfig })
  await botFiber
  for (let i = 0; i < 50 && route === undefined; i++) await new Promise(resolve => setTimeout(resolve, 20))
  assert.ok(route)
  const checkTeam = async () => (await route.fetch(new Request('http://localhost/api/bot', {
    method: 'POST', body: JSON.stringify({ endpoint: 'state', payload: {} }),
  }))).json()
  assert.equal((await checkTeam()).ok, true)
  // Router primary sessions stay native (never mount CodeModeRegistry); execution sessions mount CodeModeRegistry directly.
  assert.equal(currentCodeMode(root, routerAgent), undefined, 'Router primary session stays on native router tools')
  if (!expectedOn) {
    await new Promise(resolve => setTimeout(resolve, 100))
    assert.ok(currentCodeMode(root, botAgent) === undefined)
  } else {
    for (let i = 0; i < 50 && currentCodeMode(root, botAgent) === undefined; i++) await new Promise(resolve => setTimeout(resolve, 20))
    const mounted = currentCodeMode(root, botAgent)
    assert.ok(mounted !== undefined)
    assert.ok(codeModeRegistries.get(mounted) instanceof CodeModeRegistry)
  }
  // Disposing the Bot plugin restores native execution cleanly on the live Agent.
  await botFiber.dispose()
  assert.ok(currentCodeMode(root, botAgent) === undefined)
  const res = await root.tools.execute({ calls: [call('read')], agent: botAgent, signal: new AbortController().signal })
  assert.equal(content(res), 'ok')
})

test('hideBotUnusedTools isolates scopeCodeMode errors without aborting team tool scoping or masks', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-isolate-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const ctx = fakeContext({ services: { tools: {}, systemPrompt: {} } })
  t.after(() => ctx.dispose())
  ctx.tools.schemas = () => [{ name: 'ask_user_question' }]
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: { get: () => undefined, list: () => [], resolveByPath: async () => undefined, create: async path => ({ id: 'w1', path }), archiveSession: async () => {} },
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({}), selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const { createRuntime } = await import('../index.js')
  const rt = createRuntime(ctx, { home, diagnosticsFile: false, github: false })
  await rt.load()
  const registered = []
  const restricted = []
  const agent = {
    id: 'a',
    session: { id: 'a', header: { cwd: home } },
    ctx: {
      tools: {
        register: def => { registered.push(def.name); return () => {} },
        restrict: filter => { restricted.push(...(filter.deny ?? [])); return () => {} },
      },
      effect: fn => fn?.(),
      on: () => () => {},
    },
  }
  const warned = []
  rt.warn = (...args) => warned.push(args.join(' '))
  rt.scopeCodeMode = () => { throw new Error('scope boom') }
  assert.doesNotThrow(() => rt.hideBotUnusedTools(agent))
  assert.ok(warned.some(msg => msg.includes('scope boom')))
  assert.ok(registered.includes('list_bots'), 'team tools must still be registered')
  assert.ok(restricted.includes('ask_user_question'), 'hidden tools must still be restricted')
})

test('Code Mode exposes control-plane tools plus run_code, wait_for_script, and tool_search and validates Config defaults', async t => {
  const env = await boot(t, {})
  for (const { name } of definitions) env.register(name)
  const topNames = env.ctx.tools.getAll(env.agent).map(tool => tool.name)
  assert.ok(topNames.includes('run_code'))
  assert.ok(topNames.includes('wait_for_script'))
  assert.ok(topNames.includes('tool_search'))
  assert.ok(topNames.includes('ask_user_question') || topNames.includes('todo_write') || topNames.includes('skill'))
  assert.ok(!topNames.includes('read'), 'hot data tool must not be exposed top-level')
  assert.ok(!(await env.ctx.systemPrompt.assemble({ scope: env.agent })).sections.some(section => section.name === 'tools:ptc-only'))
  const defaults = Config({})
  assert.equal(defaults.sharedTextBudget, 65536)
  assert.equal(defaults.toolEchoBudget, 32768)
  assert.equal(defaults.foregroundWaitMs, 250000)
  assert.equal(defaults.lockPrefix, true)
  for (const config of [{ maxResultChars: 0 }, { maxResultChars: 255 }, { maxResultChars: 1.5 }]) {
    assert.throws(() => Config(config))
  }
  // describe() must not duplicate meta-tools when caller passes a tool list that already includes them.
  const reg = codeModeRegistries.get(currentCodeMode(env.ctx, env.agent))
  const described = reg.describe([
    { name: 'ask_user', description: 'ask', parameters: {} },
    { name: 'read', description: 'read', parameters: {} },
    { name: 'run_code', description: 'run', parameters: {} },
    { name: 'wait_for_script', description: 'wait', parameters: {} },
    { name: 'tool_search', description: 'search', parameters: {} },
  ])
  assert.deepEqual(described.schemas.map(s => s.name), ['ask_user', 'run_code', 'wait_for_script', 'tool_search'])
})

test('Code Mode preserves hidden registered names for toolOrder without exposing their schemas', async t => {
  const { ctx, agent, register } = await boot(t, undefined, { systemPrompt: { toolOrder: ['restricted', 'inactive', 'run_code', '<unlisted-tools>'] } })
  register('ask_user')
  register('restricted')
  register('inactive', undefined, { when: () => false })
  const scope = createScope(ctx, agent)
  t.after(() => scope.dispose())
  await scope.ctx.plugin(codeMode, {})
  await scope.ctx.plugin({ inject: ['tools'], apply(ctx) { ctx.tools.restrict({ deny: ['restricted', 'inactive'] }) } })
  const toolStep = ToolStep.capture(ctx.tools, agent)
  const assembled = await ctx.systemPrompt.assemble({ scope: agent, toolStep })
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code', 'ask_user', 'tool_search', 'wait_for_script'])
})


test('an unselected Code Mode executor does not make run_code a known native tool', async t => {
  const { ctx, agent } = await boot(t, undefined, { systemPrompt: { toolOrder: ['run_code', '<unlisted-tools>'] } })
  await assert.rejects(ctx.systemPrompt.assemble({ scope: agent }), /toolOrder lists unregistered tool "run_code"/)
})

test('compact SDK is smaller than stock on the same 23 tool schemas', () => {
  assert.equal(fixture.length, 23)
  const stock = renderToolsSdk ? renderToolsSdk(fixture) : undefined
  const compact = renderCompactSdk(definitions)
  if (stock) {
    assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(stock) * 0.65, 'SDK must stay compact')
  }
  assert.ok(!compact.includes('ToolOutputMap'))
  assert.ok(!compact.includes('Record<string, JsonValue>'))
  assert.ok(compact.includes('declare const tools:'))
  assert.ok(compact.includes('// @input:'))
  const extra = [
    ...definitions,
    { name: 'mcp__catalog__lookup', description: 'Look up an item', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { name: 'delegate_work', parameters: { type: 'object' } },
  ]
  const extraSdk = renderCompactSdk(extra)
  assert.ok(extraSdk.includes('mcp.catalog'))
  assert.ok(extraSdk.includes('lookup'))
  assert.ok(!extraSdk.includes('delegate_work('))
  const native = [{ name: 'read', description: 'UNIQUE_DESCRIPTION', parameters: { type: 'object', properties: { UNIQUE_ARGUMENT: { type: 'string' } } } }]
  const singleSdk = renderCompactSdk(native)
  assert.ok(singleSdk.includes('read(') && singleSdk.includes('UNIQUE_ARGUMENT?: string') && singleSdk.includes('Promise<string>'))
  assert.ok(singleSdk.includes('UNIQUE_DESCRIPTION'))
  assert.ok(!renderCompactSdk([]).includes('read('))
})

test('SDK preserves whitespace inside enum values, constants and quoted property names', () => {
  const tools = [{
    name: 'read',
    parameters: {
      type: 'object',
      properties: {
        'two  words': { type: 'string', enum: ['left  right', '  padded   value  '] },
        constant: { type: 'string', const: 'keep   these  spaces' },
        nested: { type: 'array', items: { type: 'string', const: 'nested  literal' } },
      },
      required: ['two  words', 'constant', 'nested'],
      additionalProperties: false,
    },
  }]
  const sdk = renderCompactSdk(tools)
  for (const literal of ['two  words', 'left  right', '  padded   value  ', 'keep   these  spaces', 'nested  literal']) {
    assert.ok(sdk.includes(JSON.stringify(literal)), `preserves ${JSON.stringify(literal)}`)
  }
})

test('mounted executor assembles only the compact SDK, without stock PTC sections or instructions', async t => {
  const { ctx, agent, register } = await boot(t)
  register('read')
  register('ask_user')
  const scope = createScope(ctx, agent)
  t.after(() => scope.dispose())
  await scope.ctx.plugin(codeMode, {})
  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(assembled.sections.filter(section => section.name.startsWith('tools:')).map(section => section.name), ['tools:code-mode'])
  const prompt = renderPrompt(assembled)
  assert.ok(prompt.includes('declare const tools:'))
  assert.ok(!prompt.replaceAll('`', '').includes('run_code is the only tool you can call directly'))
  assert.ok(!prompt.includes('ToolOutputMap'))
  assert.deepEqual(
    assembled.tools.map(tool => tool.name).sort(),
    ['ask_user', 'run_code', 'tool_search', 'wait_for_script'],
  )
})

test('cap keeps a Unicode head and tail, reports the exact omission and respects the total budget', () => {
  for (const text of ['', 'short', 'a'.repeat(8000)]) assert.equal(capResultText(text, 8000), text)
  for (const text of ['H'.repeat(1500) + 'T'.repeat(1500), '😀'.repeat(1200), 'a'.repeat(10000)]) {
    const capped = capResultText(text, 256)
    assert.equal(Array.from(capped).length, 256)
    const marker = capped.match(/\n\[code-mode: (\d+) characters omitted\.[^\n]+\]\n/)
    assert.ok(marker)
    assert.equal(Number(marker[1]), Array.from(text).length - (Array.from(capped).length - marker[0].length))
    assert.ok(capped.startsWith(Array.from(text)[0]))
    assert.ok(capped.endsWith(Array.from(text).at(-1)))
    assert.ok(!capped.includes('\uFFFD'))
  }
})

test('control-plane direct calls and nested program calls use the real policy pipeline and durable logs', async t => {
  const { ctx, register, run, events } = await boot(t, {})
  const seen = []
  register('ask_user', async () => 'answered')
  register('read', async () => 'hello')
  ctx.on('tools/pre-execute', async (exec, next) => { seen.push([exec.name, Boolean(exec.parent)]); return next() })
  const native = await run([call('ask_user')])
  assert.equal(content(native), 'answered')
  const nested = await run([program('return await tools.read({})')])
  assert.match(content(nested), /^hello\n\[Script completed/)
  assert.deepEqual(seen, [['ask_user', false], ['run_code', false], ['read', true]])
  assert.ok(events.some(event => event.type === 'tool/ptc-dispatch' && event.data.name === 'read'))
  ctx.tools.guard(exec => exec.name === 'read' ? 'read denied' : undefined)
  assert.match(content(await run([program('return await tools.read({})')])), /read denied/)
})

test('program bindings exclude control-plane tools, respect step admission and observe cancellation', async t => {
  const { ctx, agent, register, run } = await boot(t, {})
  let calls = 0
  register('delegate_work', async () => { calls++; return 'sent' })
  register('read', async () => { calls++; return 'read' })
  await agent.ctx.plugin({ inject: ['tools'], apply(child) { child.tools.restrict({ deny: ['read'] }) } })
  const toolStep = ToolStep.capture(ctx.tools, agent)
  assert.match(content(await run([program('return await tools.delegate_work({})')])), /top-level tool/)
  assert.match(content(await run([program('return await tools.read({})')], { toolStep })), /Unknown tool binding/)
  const cancelled = await run([call('delegate_work'), program('return await tools.delegate_work({})')], { signal: AbortSignal.abort() })
  assert.ok(cancelled.results.every(item => item.result.isError))
  assert.equal(calls, 0)
})

test('program output and errors are capped before recording while intermediates remain usable', async t => {
  const { register, run, events } = await boot(t, { maxResultChars: 256 })
  register('read', async () => 'x'.repeat(12000))
  assert.match(content(await run([program('const r = await tools.read({}); return r.length')])), /^12000\n\[Script completed/)
  const result = await run([program('return await tools.read({})')])
  // The closing line names the log file, so how much of the limit is used depends on that path.
  assert.ok(Array.from(content(result)).length <= 256)
  assert.match(content(result), /^x{40,}\n+\[.*(?:bytes cut|characters omitted)/)
  const logged = events.filter(event => event.type === 'tool/result').at(-1)
  assert.deepEqual(logged.data.message.content, result.results[0].result.content)
  const failure = await run([program('throw new Error("x".repeat(12000))')])
  assert.equal(failure.results[0].result.isError, true)
  assert.ok(Array.from(content(failure)).length <= 256)
  assert.match(content(await run([program('')])), /Script body is empty/)
  assert.match(content(await run([program('const x = 1')])), /^\[Script completed · .* · 0 calls/)
})

test('mixed batches retain direct/program/direct order and direct results are not capped', async t => {
  const { register, run } = await boot(t, { maxResultChars: 256 })
  register('ask_user', async () => 'x'.repeat(400))
  const result = await run([call('ask_user', {}, 'a'), program('return "middle"'), call('ask_user', {}, 'b')])
  assert.deepEqual(result.results.map(item => item.callId), ['a', 'run_code', 'b'])
  assert.equal(result.results[0].result.content[0].text.length, 400)
  assert.equal(result.results[1].result.content[0].text, 'middle')
})

test('pre-dispatch denials and post-policy replacements are capped without bypassing policy', async t => {
  const { ctx, run, events } = await boot(t, { maxResultChars: 256 })
  const unguard = ctx.tools.guard(exec => exec.name === 'run_code' ? 'denied '.repeat(1000) : undefined)
  const denied = await run([program('return "never"')])
  assert.equal(denied.results[0].result.isError, true)
  assert.equal(Array.from(content(denied)).length, 256)
  assert.equal(events.at(-1).data.message.content[0].text, content(denied))
  unguard()
  ctx.on('tools/post-execute', async (exec, _result, next) => exec.name === 'run_code' ? { kind: 'accept', value: { logs: ['safe '.repeat(1000)] } } : next())
  const replaced = await run([program('return "original"')])
  assert.match(content(replaced), /^safe /)
  assert.ok(!content(replaced).includes('original'))
  assert.equal(Array.from(content(replaced)).length, 256)
  assert.deepEqual(await run([]), { results: [], additionalContexts: [], concluded: false })
})

test('execute enforces RangeError, wraps scheduler failures in ToolBatchExecutionError, and leaves no dangling tool/call', async t => {
  const { agent, events, run, register } = await boot(t, {})
  // Invalid maxParallelToolCalls throws bare RangeError before any tool/call is logged.
  await assert.rejects(run([program('return 1')], { maxParallelToolCalls: 0 }), error => error instanceof RangeError)
  await assert.rejects(run([], { maxParallelToolCalls: -1 }), error => error instanceof RangeError)
  assert.equal(events.length, 0, 'pre-validation failure must not leave a dangling tool/call')

  // Unexpected pipeline scheduler failure is wrapped in ToolBatchExecutionError with original cause.
  const rootCause = new Error('scheduler exploded')
  register('read')
  agent.session.append = () => { throw rootCause }
  await assert.rejects(run([program('return 1')]), error => {
    assert.ok(error instanceof ToolBatchExecutionError)
    assert.equal(error.cause, rootCause)
    return true
  })
})

test('capResultText clamps tiny budgets, cleans nested descriptions, and filters hidden tools', async t => {
  assert.equal(capResultText('a'.repeat(100), 20).length, 20)
  assert.equal(capResultText('abc', 0), '')
  const nestedSchema = [{
    name: 'read',
    parameters: {
      type: 'object',
      $defs: { item: { type: 'string', description: 'SECRET_DEF_DESC' } },
      properties: { pair: { type: 'array', prefixItems: [{ type: 'string', description: 'SECRET_PREFIX_DESC' }] } },
    },
  }]
  const sdk = renderCompactSdk(nestedSchema)
  assert.ok(!sdk.includes('SECRET_DEF_DESC'))
  assert.ok(!sdk.includes('SECRET_PREFIX_DESC'))

  // filterTools omits hidden tools from both SDK text and program bindings.
  const { ctx, agent, register } = await boot(t)
  register('read', async () => 'ok')
  register('grep', async () => 'hidden')
  register('create_bot', async () => 'admin-only')
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const hidden = new Set(['grep', 'create_bot'])
  await scope.ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      codeMode.apply(child, {}, { filterTools: tools => tools.filter(tool => !hidden.has(tool.name)) })
    },
  })
  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  const section = assembled.sections.find(s => s.name === 'tools:code-mode')
  assert.ok(section.text.includes('read('))
  assert.ok(!section.text.includes('grep('))
  assert.ok(!section.text.includes('create_bot('))
  const denied = await ctx.tools.execute({
    calls: [program('return await tools.grep({})')],
    agent,
    signal: new AbortController().signal,
  })
  assert.match(content(denied), /Unknown tool binding/)
})

test('a tool that is hidden from a Bot cannot be called directly either', async t => {
  const hidden = new Set(['create_bot'])
  const { ctx, agent, register } = await boot(t)
  const ran = []
  register('read', async () => { ran.push('read'); return 'ok' })
  register('create_bot', async () => { ran.push('create_bot'); return 'made' })
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  await scope.ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      codeMode.apply(child, {}, { filterTools: tools => tools.filter(tool => !hidden.has(tool.name)) })
    },
  })
  const run = name => ctx.tools.execute({ calls: [call(name)], agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal })
  const denied = await run('create_bot')
  assert.equal(denied.results[0].result.isError, true)
  assert.match(content(denied), /create_bot/)
  const directRead = await run('read')
  // Non-control tools are program bindings, not direct entries.
  assert.equal(directRead.results[0].result.isError, true)
  assert.match(content(directRead), /run_code/)
  assert.deepEqual(ran, [])
})

test('QuickJS-ng WASM sandbox executes programs and honors privacy.js isolation', async t => {
  const rootDir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-real-ptc-')))
  const dshHome = join(rootDir, 'dsh')
  const botHome = join(dshHome, 'bot')
  const teamDir = join(botHome, 'workspace')
  const diaryDir = join(rootDir, 'diary')
  for (const dir of [teamDir, diaryDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(join(diaryDir, 'secret.txt'), 'top-secret-diary-entry')
  const privateId = 'd1a40000-1111-4222-8333-444444444444'
  writeFileSync(join(botHome, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: {
      a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1, workDir: teamDir },
      [privateId]: { id: privateId, name: 'Diary', role: 'Notes', sessionId: privateId, createdAt: 2, workDir: diaryDir, private: true },
    },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  const privacy = await import('../src/host/privacy.js')
  const ctx = new Context()
  t.after(async () => {
    await ctx.fiber.dispose()
    rmSync(rootDir, { recursive: true, force: true, maxRetries: 5 })
  })
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx, { initial: teamDir })
  const state = JSON.parse(readFileSync(join(botHome, 'state.json'), 'utf8'))
  const rt = {
    ctx,
    dshHome,
    home: botHome,
    statePath: join(botHome, 'state.json'),
    state,
    botOf: id => state.bots[id],
    selfOf: id => (id in state.bots ? id : undefined),
    chatOf: id => state.bots[id]?.sessionId ?? id,
    groupSessionsOf: () => [],
    teamFolder: () => teamDir,
    defaultTeamFolder: () => teamDir,
    workDirOf: ({ botId }) => state.bots[botId]?.workDir ?? teamDir,
    sessionFolder: session => session?.header?.cwd ?? teamDir,
    realBeyond: async path => { try { return realpathSync.native(path) } catch { return path } },
    findBot: ref => Object.values(state.bots).find(bot => bot.id === ref || bot.name.toLowerCase() === ref.toLowerCase()),
    resolveAgent: async () => undefined,
  }
  privacy.install(rt)
  ctx.tools.register(defineTool({
    name: 'read',
    description: 'read',
    parameters: { file_path: { type: 'string', required: true } },
    output: { schema: { type: 'string' }, render: (_a, value) => [{ type: 'text', text: value }] },
    execute: async args => `content:${args.file_path}`,
  }))
  const session = await createTestSession(t, 'a', { meta: { cwd: teamDir } })
  const agent = { id: 'a', session }
  const scope = createScope(ctx, agent)
  t.after(() => scope.dispose())
  agent.ctx = scope.ctx
  await scope.ctx.plugin(codeMode, {})
  // 1. Isolated QuickJS-ng WASM sandbox calls nested tool cleanly.
  const ok = await ctx.tools.execute({
    calls: [program("const text = await tools.read({ file_path: 'open.txt' }); return text.toUpperCase()")],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(ok.results[0].result.isError, false, content(ok))
  assert.match(content(ok), /^CONTENT:OPEN\.TXT\n\[Script completed/)

  // 2. Direct node:fs read of a private Bot's file inside run_code is blocked by privacy.js before execution.
  const blockedDirect = await ctx.tools.execute({
    calls: [program(`const fs = await import('node:fs'); return fs.readFileSync(${JSON.stringify(join(diaryDir, 'secret.txt'))}, 'utf8')`)],
    agent,
    log: { turn: 1, step: 2 },
    signal: new AbortController().signal,
  })
  assert.equal(blockedDirect.results[0].result.isError, true)
  assert.match(content(blockedDirect), /private Bot/)
  assert.ok(!content(blockedDirect).includes('top-secret-diary-entry'))

  // 3. Nested tools.read of a private Bot's file via obfuscated path is still blocked by privacy.js on nested dispatch.
  const blockedNested = await ctx.tools.execute({
    calls: [program(`const p = [${JSON.stringify(diaryDir.slice(0, -3))}, ${JSON.stringify(diaryDir.slice(-3))}, '/secret.txt'].join(''); return await tools.read({ file_path: p })`)],
    agent,
    log: { turn: 1, step: 3 },
    signal: new AbortController().signal,
  })
  assert.equal(blockedNested.results[0].result.isError, true)
  assert.match(content(blockedNested), /private Bot/)
})

test('code mode excludes browser_exec from program bindings and guides direct calls to browser_* helpers', async (t) => {
  const { register, run } = await boot(t, {})
  register('browser_exec', async () => 'ran')
  register('browser_snapshot', async () => 'snap')

  const nested = await run([program('return JSON.stringify({ keys: Object.keys(tools), hasSnap: typeof tools.browser_snapshot })')])
  assert.equal(nested.results[0].result.isError, false, content(nested))
  assert.doesNotMatch(content(nested), /"browser_exec"/)
  assert.match(content(nested), /"hasSnap":"function"/)

  const direct = await run([call('browser_exec', { script: 'return 1' }, 'call-direct-exec')])
  assert.equal(direct.results[0].result.isError, true)
  assert.match(content(direct), /unknown tool "browser_exec"[\s\S]*run_code|bound browser_\* tools/)
  assert.doesNotMatch(content(direct), /tools\.browser_exec/)
})

test('Worker Code Mode store persists across restarts for follow-ups and cleans up on worker-retired or orphan prune', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-worker-store-'))
  const db = openCoordinationDb({ home })
  const cleanups = []
  try {
    const { worker } = db.workers.accept({ botId: 'b1', title: 'Analyze', input: ['Analyze'], model: 'api/m' }, 'k-store')
    const running = db.workers.change(worker, ['queued'], { status: 'running', sessionId: 'ws-1' })

    const storeFile = join(home, 'script-stores', `worker-${worker.id}.json`)
    const orphanFile = join(home, 'script-stores', 'worker-orphaned-id.json')
    const liveLogDir = join(home, 'script-logs', running.sessionId)
    const orphanLogDir = join(home, 'script-logs', 'ws-orphaned-session')

    const mountSession = async (label, { coordDb = db, includeWorkerOwner = true, mountAgent = true, hasExistingCoordDb } = {}) => {
      const ctx = new Context()
      await mountAgentLoopTestDependencies(ctx)
      await provideWorkingDirectoryFixture(ctx, { initial: home })
      const session = await createTestSession(t, running.sessionId, { meta: { cwd: home } })
      const agent = { id: running.sessionId, session }
      const scope = createScope(ctx, agent)
      cleanups.push(async () => {
        await scope.dispose()
        await ctx.fiber.dispose()
      })
      agent.ctx = scope.ctx
      const releaseHooks = new Set()
      const savedHooks = new Set()
      const rt = {
        ctx,
        home,
        state: { bots: { b1: { id: 'b1', sessionId: 'b1', model: 'api/m' } }, rooms: {} },
        workerOwners: new Map(includeWorkerOwner ? [[running.sessionId, running]] : []),
        chatOwners: new Map([['b1', 'b1']]),
        groupOwners: new Map(),
        taskOwners: new Map(),
        pastOwners: new Map(),
        existingCoordDb: () => coordDb,
        ...(hasExistingCoordDb ? { hasExistingCoordDb } : {}),
        hasLoaded: () => true,
        readOnly: () => undefined,
        isBotSession: id => id === running.sessionId || id === 'b1',
        isRouterPrimarySession: id => id === 'b1',
        selfOf: id => (id === running.sessionId || id === 'b1' ? 'b1' : undefined),
        botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
        hiddenToolsFor: () => new Set(),
        connectorOffFor: () => [],
        onSaved: fn => { savedHooks.add(fn); return () => savedHooks.delete(fn) },
        onLoad: fn => { fn(); return () => {} },
        onSessionReleased: fn => { releaseHooks.add(fn); return () => releaseHooks.delete(fn) },
        releaseSession: (sid, meta) => Promise.all([...releaseHooks].map(fn => fn(sid, meta))),
        triggerSave: () => { for (const fn of savedHooks) fn() },
      }
      await ctx.plugin({
        name: 'test-worker-code-mode',
        inject: codeMode.inject,
        apply(child) {
          installBotCodeMode(rt, { ctx: child, plugin: codeMode, defaultEnabled: true })
        },
      })
      if (mountAgent) rt.scopeCodeMode(agent)
      const execScript = (script, callId) => ctx.tools.execute({
        calls: [program(script, callId)],
        agent,
        log: { turn: 1, step: 1 },
        signal: new AbortController().signal,
      })
      return { ctx, agent, rt, execScript, label }
    }

    // 1. First session saves state via store('results', ...) -> persisted to worker-<id>.json on disk.
    const first = await mountSession('before-restart')
    const saved = await first.execScript("store('results', { total: 42, items: ['a', 'b'] }); return 'saved'", 'c-save')
    assert.equal(saved.results[0].result.isError, false, content(saved))
    assert.equal(existsSync(storeFile), true, 'Worker store must persist to disk under worker-<id>.json')

    // Seed live Worker script-logs alongside an orphan store and orphan script-log directory.
    writeFileSync(orphanFile, JSON.stringify({ entries: {} }))
    mkdirSync(liveLogDir, { recursive: true })
    writeFileSync(join(liveLogDir, 'c-save.log'), 'spilled worker output')
    mkdirSync(orphanLogDir, { recursive: true })
    writeFileSync(join(orphanLogDir, 'orphan.log'), 'orphan output')

    // When coordDb is unavailable (including cold startup before workerOwners is populated,
    // or a throwing/closed DB even if hasExistingCoordDb() reports false during shutdown while
    // coordination.sqlite exists on disk), neither worker-*.json nor script-logs/<ws> may be deleted.
    const noDb = await mountSession('before-coord-db', {
      coordDb: null,
      includeWorkerOwner: false,
      mountAgent: false,
      hasExistingCoordDb: () => false,
    })
    noDb.rt.triggerSave()
    await noDb.rt.releaseSession(running.sessionId, { reason: 'bot-deleted' })
    assert.equal(existsSync(storeFile), true, 'live Worker store must not be deleted while coordDb is unavailable')
    assert.equal(existsSync(orphanFile), true, 'worker-*.json files must wait until coordDb is available before pruning')
    assert.equal(existsSync(liveLogDir), true, 'live Worker script-logs must not be deleted while coordDb is unavailable')
    assert.equal(existsSync(orphanLogDir), true, 'script-logs prune must wait until coordDb is available')

    const throwingDb = await mountSession('throwing-coord-db', {
      coordDb: { workers: { list() { throw new Error('SQLITE_BUSY') } } },
      includeWorkerOwner: false,
      mountAgent: false,
    })
    throwingDb.rt.triggerSave()
    assert.equal(existsSync(liveLogDir), true, 'live Worker script-logs must survive SQLITE_BUSY during prune')

    // 2. Simulated restart (brand-new installBotCodeMode & sessionStores map with coordDb loaded):
    //    startup prune keeps live Worker store & script-logs, removes orphans, and follow-up loads saved state!
    const restarted = await mountSession('after-restart')
    assert.equal(existsSync(storeFile), true, 'live Worker store must survive startup pruning')
    assert.equal(existsSync(orphanFile), false, 'orphaned Worker store must be pruned once coordDb is loaded')
    assert.equal(existsSync(liveLogDir), true, 'live Worker script-logs must survive startup pruning once coordDb is loaded')
    assert.equal(existsSync(orphanLogDir), false, 'orphaned script-logs must be pruned once coordDb is loaded')
    const loaded = await restarted.execScript("return JSON.stringify(load('results'))", 'c-load')
    assert.equal(loaded.results[0].result.isError, false, content(loaded))
    assert.match(content(loaded), /\{"total":42,"items":\["a","b"\]\}/)

    // 3. Retiring the Worker removes its durable store file cleanly.
    await restarted.rt.releaseSession(running.sessionId, { reason: 'worker-retired' })
    assert.equal(existsSync(storeFile), false, 'worker-retired release must delete worker-<id>.json')
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
    db.close()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('group Worker Code Mode routes store, logs, notices, and outcomes through rt.redactWorkerText', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-group-worker-redact-'))
  const ctx = new Context()
  const cleanups = []
  try {
    const workerId = 'wrk-group-1'
    const run1 = { id: workerId, botId: 'b1', roomId: 'r1', sessionId: 'ws-g-1', status: 'running' }
    const run2 = { id: workerId, botId: 'b1', roomId: 'r1', sessionId: 'ws-g-2', status: 'running' }
    const workerOwners = new Map([[run1.sessionId, run1]])
    const capturedOpts = new Map()
    const notices = []
    const workerRedactCalls = []
    const plainRedactCalls = []
    const releasedListeners = []
    let vaultLocked = false
    const fakePlugin = {
      apply(_scopeCtx, _config, options) {
        const sid = options.manager ? [...capturedOpts.keys()].length === 0 ? run1.sessionId : run2.sessionId : 'unknown'
        capturedOpts.set(sid, options)
        return { disposeSync() {}, settled: Promise.resolve() }
      },
    }
    const rt = {
      ctx,
      home,
      state: { bots: { b1: { id: 'b1', sessionId: 'b1', model: 'api/m' } }, rooms: {} },
      workerOwners,
      chatOwners: new Map([['b1', 'b1']]),
      groupOwners: new Map(),
      taskOwners: new Map(),
      pastOwners: new Map(),
      hasLoaded: () => true,
      readOnly: () => undefined,
      groupVaultUnavailable: () => vaultLocked,
      isBotSession: id => workerOwners.has(id) || id === 'b1',
      isRouterPrimarySession: id => id === 'b1',
      selfOf: id => (workerOwners.has(id) || id === 'b1' ? 'b1' : undefined),
      botOf: id => (id === 'b1' ? rt.state.bots.b1 : undefined),
      hiddenToolsFor: () => new Set(),
      connectorOffFor: () => [],
      onSaved: () => () => {},
      onSessionReleased: fn => { releasedListeners.push(fn); return () => {} },
      redactSecrets: text => {
        plainRedactCalls.push(text)
        return String(text).replaceAll('sk-group-secret', '[secret:NAMED]')
      },
      redactWorkerText: (sid, text) => {
        workerRedactCalls.push({ sid, text })
        const w = workerOwners.get(sid)
        if (w?.roomId && vaultLocked) return text === '' ? '' : '[hidden until vault unlocks]'
        return w?.roomId
          ? String(text).replaceAll('sk-group-secret', '[secret]').replaceAll('GROUP_PRIVATE_KEY', '[secret]')
          : String(text).replaceAll('sk-group-secret', '[secret:NAMED]')
      },
    }
    await ctx.plugin({
      name: 'test-group-worker-redact',
      apply(child) {
        installBotCodeMode(rt, { ctx: child, plugin: fakePlugin, defaultEnabled: true })
      },
    })
    cleanups.push(() => ctx.fiber.dispose())

    const makeAgent = (sid) => {
      const agent = {
        id: sid,
        status: 'running',
        session: { id: sid },
        inject(msg) { notices.push({ sid, msg }) },
      }
      const scope = createScope(ctx, agent)
      agent.ctx = scope.ctx
      cleanups.push(() => scope.dispose())
      return agent
    }

    const agent1 = makeAgent(run1.sessionId)
    rt.scopeCodeMode(agent1)
    const opts1 = capturedOpts.get(run1.sessionId)
    assert.ok(opts1, 'plugin.apply options captured for run1')

    // 1. plugin.apply redactSecrets uses anonymous group vault redaction.
    assert.equal(opts1.redactSecrets('token=sk-group-secret name=GROUP_PRIVATE_KEY'), 'token=[secret] name=[secret]')
    // 2. ScriptSessionStore persists group-redacted values.
    const tx1 = opts1.sessionStore.beginTransaction()
    tx1.set('k1', 'val=sk-group-secret GROUP_PRIVATE_KEY')
    tx1.commit()
    assert.equal(opts1.sessionStore.get('k1'), 'val=[secret] [secret]')
    // 3. Background completion redacts both stored outcome and live notice via redactWorkerText.
    opts1.onBackgroundComplete({
      sessionId: run1.sessionId,
      toolCallId: 'c-bg',
      status: 'failed',
      blocks: [{ type: 'text', text: 'out sk-group-secret GROUP_PRIVATE_KEY' }],
      closingLine: '[Script failed]',
      error: 'err sk-group-secret GROUP_PRIVATE_KEY',
      logPath: '/tmp/g.log',
    })
    const outcome = rt.codeModeScriptOutcome(run1.sessionId, 'c-bg')
    assert.equal(outcome.output, 'out [secret] [secret]')
    assert.equal(outcome.error, 'err [secret] [secret]')
    assert.equal(notices.length, 1)
    assert.deepEqual(notices[0].msg.source, {
      kind: 'code-mode',
      internal: true,
      backgroundScriptComplete: true,
      toolCallId: 'c-bg',
      scriptStatus: 'failed',
    })
    assert.doesNotMatch(JSON.stringify(notices[0].msg), /sk-group-secret|GROUP_PRIVATE_KEY|\[secret:NAMED\]/)

    // 3b. Transient release ('idle-unload') or agent/disposed must retain completed Worker
    //     script outcomes until permanent retirement ('worker-retired') so reconcileWorkers
    //     still receives the terminal result instead of degrading to needs_verification.
    for (const listener of releasedListeners) await listener(run1.sessionId, { agent: agent1, reason: 'idle-unload' })
    assert.equal(rt.codeModeScriptOutcome(run1.sessionId, 'c-bg')?.status, 'failed', 'idle-unload keeps settled Worker outcome')
    ctx.emit('agent/disposed', { agent: agent1 })
    assert.equal(rt.codeModeScriptOutcome(run1.sessionId, 'c-bg')?.status, 'failed', 'transient agent/disposed keeps settled Worker outcome')

    // 4. Follow-up on a rotated Worker sessionId still applies group redaction on the reused durable store.
    workerOwners.delete(run1.sessionId)
    workerOwners.set(run2.sessionId, run2)
    const agent2 = makeAgent(run2.sessionId)
    rt.scopeCodeMode(agent2)
    const opts2 = capturedOpts.get(run2.sessionId)
    assert.equal(opts2.sessionStore, opts1.sessionStore, 'follow-up reuses worker-<id> durable store')
    const tx2 = opts2.sessionStore.beginTransaction()
    tx2.set('k2', 'follow=sk-group-secret GROUP_PRIVATE_KEY')
    tx2.commit()
    assert.equal(opts2.sessionStore.get('k2'), 'follow=[secret] [secret]')

    // 5. While the secrets vault is locked (`groupVaultUnavailable() === true`),
    //    group Worker store mutations must be rejected BEFORE commit so the display
    //    placeholder `[hidden until vault unlocks]` can never collapse object keys
    //    or overwrite existing persisted state, while display redaction stays active.
    const txSeed = opts2.sessionStore.beginTransaction()
    txSeed.set('progress', { done: 1, remaining: 9 })
    txSeed.commit()
    assert.deepEqual(opts2.sessionStore.get('progress'), { done: 1, remaining: 9 })

    vaultLocked = true
    assert.equal(opts2.redactSecrets('visible while locked'), '[hidden until vault unlocks]')
    const txOverwrite = opts2.sessionStore.beginTransaction()
    assert.throws(
      () => txOverwrite.set('progress', { done: 3, remaining: 7 }),
      /vault is locked/i,
      'locked vault must reject group Worker store writes before redacting keys',
    )
    txOverwrite.rollback()
    const txDelete = opts2.sessionStore.beginTransaction()
    assert.throws(
      () => txDelete.delete('progress'),
      /vault is locked/i,
      'locked vault must reject group Worker store deletes',
    )
    txDelete.rollback()
    assert.deepEqual(opts2.sessionStore.get('progress'), { done: 1, remaining: 9 }, 'in-memory entry must remain intact')
    opts2.sessionStore.reload()
    assert.deepEqual(opts2.sessionStore.get('progress'), { done: 1, remaining: 9 }, 'persisted entry on disk must remain intact')

    vaultLocked = false
    const txAfterUnlock = opts2.sessionStore.beginTransaction()
    txAfterUnlock.set('progress', { done: 3, remaining: 7 })
    txAfterUnlock.commit()
    assert.deepEqual(opts2.sessionStore.get('progress'), { done: 3, remaining: 7 }, 'writes resume normally after vault unlock')

    assert.equal(plainRedactCalls.length, 0, 'group Worker paths must not bypass rt.redactWorkerText')
    assert.ok(workerRedactCalls.some(c => c.sid === run2.sessionId), 'reused store updates sessionId for follow-up redaction')

    for (const listener of releasedListeners) await listener(run1.sessionId, { agent: agent1, reason: 'worker-retired' })
    assert.equal(rt.codeModeScriptOutcome(run1.sessionId, 'c-bg'), undefined, 'worker-retired clears Worker script outcomes')
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
})

test('store.js clears legacy per-Bot bot.codeMode overrides and roster.js enforces single default-on host policy', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-cm-migrate-'))
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['b1'],
    revision: 1,
    bots: {
      b1: { id: 'b1', sessionId: 'b1', name: 'One', role: '', instructions: '', codeMode: 'hybrid', createdAt: 1 },
      b2: { id: 'b2', sessionId: 'b2', name: 'Two', role: '', instructions: '', codeMode: 'script', createdAt: 2 },
      b3: { id: 'b3', sessionId: 'b3', name: 'Three', role: '', instructions: '', codeMode: 'code-only', createdAt: 3 },
      b4: { id: 'b4', sessionId: 'b4', name: 'Four', role: '', instructions: '', codeMode: 'layered', createdAt: 4 },
      b5: { id: 'b5', sessionId: 'b5', name: 'Five', role: '', instructions: '', codeMode: 'off', createdAt: 5 },
      b6: { id: 'b6', sessionId: 'b6', name: 'Six', role: '', instructions: '', codeMode: false, createdAt: 6 },
      b7: { id: 'b7', sessionId: 'b7', name: 'Seven', role: '', instructions: '', codeMode: 'bogus', createdAt: 7 },
      b8: { id: 'b8', sessionId: 'b8', name: 'Eight', role: '', instructions: '', codeMode: 'on', createdAt: 8 },
    },
    rooms: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
  }))
  const { createRuntime } = await import('../index.js')
  const ctx = fakeContext()
  t.after(() => ctx.dispose())
  const rt = createRuntime(ctx, { home, diagnosticsFile: false, github: false })
  await rt.load()

  // All legacy persisted per-Bot overrides are stripped so no Bot is stranded off or defeats host config.codeMode.enabled: false.
  for (const id of ['b1', 'b2', 'b3', 'b4', 'b5', 'b6', 'b7', 'b8']) {
    assert.equal('codeMode' in rt.state.bots[id], false, `${id} should inherit host default`)
  }

  // roster.updateBot tolerates legacy active/reset values by clearing bot.codeMode, and explicitly rejects per-Bot off/invalid values.
  for (const compat of [true, 'on', null, '', 'layered', 'hybrid', 'script', 'code-only']) {
    await rt.updateBot('b1', { codeMode: compat })
    assert.equal('codeMode' in rt.state.bots.b1, false)
  }
  for (const rejected of [false, 'off', 'invalid']) {
    await assert.rejects(
      () => rt.updateBot('b1', { codeMode: rejected }),
      /config\.codeMode\.enabled: false/,
    )
  }
  await assert.rejects(() => rt.updateBot('b1', { codeMode: false }, 'b2'), /Only the user can change code mode/)
})






