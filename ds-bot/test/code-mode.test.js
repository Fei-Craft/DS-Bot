import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test as nodeTest } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { ToolBatchExecutionError, defineTool } from '@deepseek-ai/dsh-tools'
import { createScope } from '@deepseek-ai/dsh-scope'
import { renderPrompt } from '@deepseek-ai/dsh-system-prompt'
import { installBotCodeMode } from '../src/host/bot-code-mode.js'
import { fakeContext } from './fake-ctx.js'

const missingExecutors = ['@deepseek-ai/dsh-tool-executor-native', '@deepseek-ai/schemastery'].filter(name => {
  try {
    import.meta.resolve(name)
    return false
  } catch (error) {
    if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
    return true
  }
})
const skip = missingExecutors.length > 0 && `code-mode requires DSH >= 0.2.2-rc.1; host lacks ${missingExecutors.join(', ')}`
const test = (name, fn) => nodeTest(name, { skip }, fn)
const { mountAgentLoopTestDependencies, provideWorkingDirectoryFixture } = skip ? {} : await import('@deepseek-ai/dsh-agent-loop-testkit')
const [{ NativeToolExecutor }, { renderToolsSdk }, { CodeModeExecutor, Config, capResultText, renderCompactSdk }, codeMode] = skip
  ? [{}, {}, {}, {}]
  : await Promise.all([
    import('@deepseek-ai/dsh-tool-executor-native'),
    import('@deepseek-ai/dsh-tool-executor-ptc').catch(() => ({ renderToolsSdk: undefined })),
    import('../src/host/code-mode.js'),
    import('../code-mode.js'),
  ])

nodeTest('the main plugin loads without the optional code-mode entry', async () => {
  const plugin = await import('../plugin.js')
  assert.equal(typeof plugin.apply, 'function')
})

nodeTest('the code-mode entry loads or reports its minimum host and missing packages', async () => {
  if (!skip) {
    assert.equal(typeof codeMode.apply, 'function')
    return
  }
  await assert.rejects(import('../code-mode.js'), error => {
    assert.match(error.message, /code-mode requires DSH >= 0\.2\.2-rc\.1/)
    for (const name of missingExecutors) assert.ok(error.message.includes(name))
    assert.notEqual(error.code, 'ERR_MODULE_NOT_FOUND')
    return true
  })
})

nodeTest('the Bot team starts without Code Mode on a host that lacks its packages, and says why', () => {
  const script = `
    import { registerHooks } from 'node:module'
    registerHooks({
      resolve(name, context, next) {
        if (name === '@deepseek-ai/dsh-tool-executor-native') throw Object.assign(new Error('not installed'), { code: 'ERR_MODULE_NOT_FOUND' })
        return next(name, context)
      },
      load(url, context, next) {
        if (!url.endsWith('/ds-bot/index.js')) return next(url, context)
        return { format: 'module', shortCircuit: true, source: 'export const apply = () => { console.log("team started"); return { warn: (text, error) => console.log(text, error.message) } }' }
      },
    })
    const { apply } = await import(${JSON.stringify(new URL('../plugin.js', import.meta.url).href)})
    for (const enabled of [true, false]) await apply({ plugin() { console.log('code mode installed') } }, { codeMode: { enabled, mode: 'layered' } })
  `
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', new URL('./harness-resolve.mjs', import.meta.url).href, '--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  // Switched off for all, a Bot can still have a mode of its own, so it is said then too.
  assert.match(stdout, /^(?:team started\nds-bot: Code Mode is off, it could not load: .*missing packages: @deepseek-ai\/dsh-tool-executor-native.*\n){2}$/)
  assert.doesNotMatch(stdout, /code mode installed/)
})

test('the Bot team starts without Code Mode when the tool registry is of a newer DSH, and says why', () => {
  const script = `
    import { registerHooks } from 'node:module'
    registerHooks({
      load(url, context, next) {
        if (!url.endsWith('/ds-bot/index.js')) return next(url, context)
        return { format: 'module', shortCircuit: true, source: 'export const apply = () => ({ warn: (text, names) => console.log(text.replace("%s", names)) })' }
      },
    })
    const { apply } = await import(${JSON.stringify(new URL('../plugin.js', import.meta.url).href)})
    const tools = { setRoot() {}, selectRoot() {}, registered() {}, get() {}, getAll: () => new Map() }
    await apply({ plugin: plugin => plugin.apply({ tools }) }, {})
    await apply({ plugin: plugin => plugin.apply({ tools }) }, { codeMode: { enabled: false } })
  `
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', new URL('./harness-resolve.mjs', import.meta.url).href, '--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  assert.equal(stdout, 'ds-bot: Code Mode is off, the tool registry of this DSH has no setExecutor(), definitions(), executable()\n'.repeat(2))
})

test('a wrong Code Mode setting does not stop the Bot team', () => {
  const script = `
    import { registerHooks } from 'node:module'
    registerHooks({
      load(url, context, next) {
        if (!url.endsWith('/ds-bot/index.js')) return next(url, context)
        return { format: 'module', shortCircuit: true, source: 'export const apply = () => { console.log("team started"); return { warn: text => console.log(text) } }' }
      },
    })
    const { apply } = await import(${JSON.stringify(new URL('../plugin.js', import.meta.url).href)})
    for (const codeMode of [{ mode: 'off' }, { mode: 'nope' }, { enabled: false, mode: 'nope' }]) await apply({ plugin() { console.log('installed') } }, { codeMode })
  `
  const { status, stdout, stderr } = spawnSync(process.execPath, ['--import', new URL('./harness-resolve.mjs', import.meta.url).href, '--input-type=module', '-e', script], { encoding: 'utf8' })
  assert.equal(status, 0, stderr)
  const off = ['team started', 'ds-bot: Code Mode is off, it could not load: %s']
  assert.deepEqual(stdout.trim().split('\n'), ['team started', 'installed', ...off, ...off])
})

const fixture = JSON.parse(readFileSync(new URL('./fixtures/code-mode-tools.json', import.meta.url)))
const definitions = fixture.map(tool => ({ ...tool, output: { schema: tool.output, render: () => [] } }))

async function boot(t, config, dependencies) {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx, dependencies)
  await provideWorkingDirectoryFixture(ctx)
  const executor = new CodeModeExecutor(ctx, config)
  t.after(() => executor.dispose())
  const events = []
  const agent = { ctx, session: { id: 'code-mode-test', header: { cwd: process.cwd() }, append(type, data) { const event = { seq: events.length, type, data }; events.push(event); return event } } }
  const register = (name, execute = async () => 'ok', options = {}) => ctx.tools.register(defineTool({
    name, description: name, parameters: {},
    output: { schema: { type: 'string' }, render: (_args, value) => [{ type: 'text', text: value }] },
    execute,
  }), options)
  const run = (calls, options = {}) => executor.execute({ calls, agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal, ...options })
  return { ctx, executor, events, agent, register, run }
}

const call = (name, args = {}, id = name) => ({ type: 'tool-call', id, name, arguments: JSON.stringify(args) })
const program = code => call('run_code', { code, description: 'Test code mode' })
const content = result => result.results[0].result.content.map(block => block.text ?? '').join('\n')

test('code mode starts cleanly without ctx.ptcRuntime and registers the Bot team API with zero errors', async t => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-code-mode-startup-'))
  const ctx = fakeContext({ services: { tools: {}, systemPrompt: {} } })
  Object.assign(ctx.tools, { setExecutor: () => () => {}, definitions: () => [], executable: () => undefined })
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
  const ptc = ctx.tools.selectExecutor(agent)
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
  assert.equal(ctx.tools.selectExecutor(undefined), ptc)
  const result = await ctx.tools.execute({ calls: [call('worker_list')], agent, signal: new AbortController().signal })
  assert.equal(content(result), 'listed')
  peerTurn = true
  await rt.scopeCodeMode(agent)
  assert.equal(rt.codeModeFor(agent.id), 'off')
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const replacement = { id: agent.id, session: agent.session }
  const nextScope = createScope(ctx, replacement)
  replacement.ctx = nextScope.ctx
  t.after(() => nextScope.dispose())
  await rt.scopeCodeMode(replacement)
  assert.ok(ctx.tools.selectExecutor(replacement) instanceof NativeToolExecutor)
  peerTurn = false
  rt.isRouterPrimarySession = () => false
  await rt.scopeCodeMode(replacement)
  assert.ok(ctx.tools.selectExecutor(replacement) instanceof CodeModeExecutor)
  const restored = await ctx.systemPrompt.assemble({ agent: replacement, scope: replacement })
  assert.ok(restored.tools.some(tool => tool.name === 'tool_search'))
  const resynced = []
  rt.isRouterPrimarySession = id => id === replacement.id
  rt.syncScopedSession = id => resynced.push([id, ctx.tools.selectExecutor(replacement) instanceof NativeToolExecutor])
  await rt.scopeCodeMode(replacement)
  assert.deepEqual(resynced, [[replacement.id, true]], 'reapply inherited masks after the native root is available')
})

test('the Bot switch scopes code-mode to owned Bot Agents and restores native execution on removal or unload', async t => {
  const { ctx, agent, register } = await boot(t)
  const fallback = ctx.tools.selectExecutor(agent)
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
  assert.equal(ctx.tools.selectExecutor(outsider), fallback)
  assert.equal(ctx.tools.selectExecutor(agent), fallback)
  // Relay-only group room sessions stay on the ordinary native executor.
  rt.scopeCodeMode(groupRoom)
  assert.equal(ctx.tools.selectExecutor(groupRoom), fallback)
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  const executor = ctx.tools.selectExecutor(agent)
  rt.scopeCodeMode(agent)
  assert.equal(ctx.tools.selectExecutor(agent), executor)
  assert.equal(ctx.tools.selectExecutor(undefined), fallback)
  const prompt = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(prompt.tools.map(tool => tool.name).sort(), ['run_code', 'tool_search', 'wait_for_script'])
  owned.add('missing-scope')
  assert.throws(() => rt.scopeCodeMode({ ctx, session: { id: 'missing-scope' } }), /Agent registration scope/)
  owned.delete('missing-scope')
  // Losing Bot ownership restores native execution on the same live Session.
  owned.clear()
  await rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const nativePrompt = await ctx.systemPrompt.assemble({ scope: agent })
  assert.deepEqual(nativePrompt.tools.map(tool => tool.name), ['read'])
  assert.equal(nativePrompt.sections.some(section => section.name === 'tools:code-mode'), false)
  const afterRemove = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterRemove), 'ok')
  // Re-acquiring Bot ownership re-mounts CodeModeExecutor on the same live Session.
  owned.add(agent.session.id)
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  // Unloading the plugin restores native execution on the same live Session.
  await fiber.dispose()
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const afterUnload = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterUnload), 'ok')
  assert.equal(rt.scopeCodeMode, undefined)
  // Reloading code-mode cleanly takes over again from the restored native fallback.
  const reloaded = mount()
  await reloaded
  rt.scopeCodeMode(agent)
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  await reloaded.dispose()
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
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
  assert.ok(ctx.tools.selectExecutor(oldAgent) instanceof CodeModeExecutor)
  // A newer Agent for the same Session replaces the old scope without throwing.
  assert.doesNotThrow(() => rt.scopeCodeMode(newAgent))
  const newExec = ctx.tools.selectExecutor(newAgent)
  assert.ok(newExec instanceof CodeModeExecutor)
  // Delayed disposal of the old Agent must not tear down the newer Agent's scope.
  ctx.emit('agent/disposed', { agent: oldAgent })
  assert.equal(ctx.tools.selectExecutor(newAgent), newExec)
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
    const batch = await ctx.tools.selectExecutor(agent).execute({
      calls: [{ type: 'tool-call', id: `names-${off}`, name: 'run_code', arguments: JSON.stringify({ code: 'return ALL_TOOLS.map(tool => tool.name)' }) }],
      agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal,
    })
    return batch.results[0].result.content[0].text
  }
  // What `use_pack` adds to its answer.
  const packText = () => host.codeModeDeltaFor(agent.session.id, ctx.tools.schemas(agent).filter(tool => tool.name.startsWith('mcp__')))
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
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)
  // Fire-and-forget release (as in sync / hideBotUnusedTools) must not produce an unhandled rejection.
  owned.clear()
  void rt.scopeCodeMode(agent)
  await new Promise(resolve => setTimeout(resolve, 25))
  assert.equal(disposeCalled, true)
  assert.equal(unhandled.length, 0)
  assert.ok(warnings.some(msg => msg.includes('dispose boom')))
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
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
  assert.ok(ctx.tools.selectExecutor(agent) instanceof CodeModeExecutor)

  // Switch live Bot from layered -> off while scope.dispose() is still blocked.
  mode = 'off'
  const switching = rt.scopeCodeMode(agent)
  // Allow Cordis's single microtask fiber activation to mount the native fallback while
  // scope.dispose() is STILL blocked on disposeGate (eliminating the async dispose gap).
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const midSwitch = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(midSwitch), 'ok')

  // Release scope.dispose() and verify the native executor stays mounted and healthy.
  releaseDispose()
  await switching
  assert.ok(ctx.tools.selectExecutor(agent) instanceof NativeToolExecutor)
  const afterSwitch = await ctx.tools.execute({ calls: [call('read')], agent, signal: new AbortController().signal })
  assert.equal(content(afterSwitch), 'ok')
})

// The first config is what a profile row that sets something else leaves, as the Docker image's
// row does: it replaces the whole config of the shipped row.
for (const [what, codeModeConfig, expected] of [
  ['a config that does not name it', {}, 'layered'],
  ['another mode chosen', { codeMode: { mode: 'hybrid' } }, 'hybrid'],
  ['it on', { codeMode: { enabled: true } }, 'layered'],
  ['it off', { codeMode: { enabled: false } }, 'off'],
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
  const botAgent = { id: 'a', session: { id: 'a', header: { cwd: home }, requestHeader: () => undefined, deriveMessages: () => [] }, status: 'idle', followup() {}, steer() {}, inject() {}, cancel() {}, async whenIdle() {}, inbox: { nextStep: [], nextTurn: [], remove() {} } }
  let botScope
  await root.plugin({ inject: ['tools', 'systemPrompt'], apply(loopCtx) { botScope = createScope(loopCtx, botAgent) } })
  botAgent.ctx = botScope.ctx
  t.after(() => botScope.dispose())
  root.agents.register(botAgent)
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {}, revision: 0,
  }))
  let route
  for (const [svc, impl] of Object.entries({
    sessionController: { create: async () => ({ sessionId: 's1' }), resolveAgent: async () => ({ agent: botAgent }), selectModel: async () => {}, page: async () => ({ records: [], hasMore: false }) },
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
  // CodeModeExecutor mounts immediately on Bot Agents without needing ctx.ptcRuntime.
  for (let i = 0; i < 50 && !(root.tools.selectExecutor(botAgent) instanceof CodeModeExecutor); i++) await new Promise(resolve => setTimeout(resolve, 20))
  const executor = root.tools.selectExecutor(botAgent)
  assert.equal(executor instanceof CodeModeExecutor ? executor.config.mode : 'off', expected)
  // Disposing the Bot plugin restores native execution cleanly on the live Agent.
  await botFiber.dispose()
  assert.ok(root.tools.selectExecutor(botAgent) instanceof NativeToolExecutor)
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

test('hybrid describes native tools plus run_code and wait_for_script; code-only describes only run_code and wait_for_script', async t => {
  const hybrid = await boot(t, { mode: 'hybrid' })
  assert.deepEqual(
    hybrid.executor.describe(definitions).schemas.map(tool => tool.name),
    [...fixture.map(tool => tool.name), 'run_code', 'wait_for_script'],
  )
  const only = await boot(t, { mode: 'code-only' })
  assert.deepEqual(only.executor.describe(definitions).schemas.map(tool => tool.name), ['run_code', 'wait_for_script'])
  assert.deepEqual(only.executor.describe([]).schemas.map(tool => tool.name), ['run_code', 'wait_for_script'])
  assert.ok(!hybrid.executor.sections.some(section => section.name === 'tools:ptc-only'))
  const defaults = Config({})
  assert.equal(defaults.mode, 'layered')
  assert.equal(defaults.sharedTextBudget, 65536)
  assert.equal(defaults.toolEchoBudget, 32768)
  assert.equal(defaults.foregroundWaitMs, 250000)
  assert.equal(defaults.foldMcpInHybrid, true)
  for (const config of [{ mode: 'wrong' }, { maxResultChars: 0 }, { maxResultChars: 255 }, { maxResultChars: 1.5 }]) {
    assert.throws(() => Config(config))
  }
})

test('hybrid preserves hidden registered names for toolOrder without exposing their schemas', async t => {
  const { ctx, agent, register } = await boot(t, {}, { systemPrompt: { toolOrder: ['restricted', 'inactive', 'run_code', '<unlisted-tools>'] } })
  register('read')
  register('restricted')
  register('inactive', undefined, { when: () => false })
  const scope = createScope(ctx, agent)
  t.after(() => scope.dispose())
  await scope.ctx.plugin(codeMode, { mode: 'hybrid' })
  await scope.ctx.plugin({ inject: ['tools'], apply(ctx) { ctx.tools.restrict({ deny: ['restricted'] }) } })
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  t.after(() => toolSet.dispose())
  const assembled = await ctx.systemPrompt.assemble({ scope: agent, toolSet })
  assert.deepEqual(assembled.tools.map(tool => tool.name), ['run_code', 'read', 'wait_for_script'])
})

test('hybrid unions explicit knownNames from native executor with run_code and wait_for_script', async t => {
  const { executor } = await boot(t, { mode: 'hybrid' })
  executor.native.describe = () => ({ schemas: [], knownNames: ['hidden', 'shared'] })
  assert.deepEqual(executor.describe([]).knownNames, ['hidden', 'shared', 'run_code', 'wait_for_script'])
})

test('an unselected hybrid executor does not make run_code a known native tool', async t => {
  const { ctx, agent } = await boot(t, {}, { systemPrompt: { toolOrder: ['run_code', '<unlisted-tools>'] } })
  await assert.rejects(ctx.systemPrompt.assemble({ scope: agent }), /toolOrder lists unregistered tool "run_code"/)
})

test('compact SDK is smaller than stock on the same 23 tool schemas', () => {
  assert.equal(fixture.length, 23)
  const stock = renderToolsSdk ? renderToolsSdk(fixture) : undefined
  for (const mode of ['hybrid', 'script', 'code-only']) {
    const compact = renderCompactSdk(definitions, mode)
    if (stock) {
      assert.ok(Buffer.byteLength(compact) < Buffer.byteLength(stock) * 0.65, `${mode} SDK must stay compact`)
    }
    assert.ok(!compact.includes('ToolOutputMap'))
    assert.ok(!compact.includes('Record<string, JsonValue>'))
    assert.ok(compact.includes('declare const tools:'))
    assert.ok(compact.includes('// @input:'))
    // Hybrid keeps these at top level; the other modes have no other way to call them.
    assert.equal(compact.includes('subagent('), mode !== 'hybrid')
    assert.equal(compact.includes('workflow('), mode !== 'hybrid')
  }
  const extra = [
    ...definitions,
    { name: 'mcp__catalog__lookup', description: 'Look up an item', parameters: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] } },
    { name: 'delegate_work', parameters: { type: 'object' } },
  ]
  const extraSdk = renderCompactSdk(extra, 'hybrid')
  assert.ok(extraSdk.includes('mcp: {'))
  assert.ok(extraSdk.includes('catalog: {'))
  assert.ok(extraSdk.includes('lookup('))
  assert.ok(!extraSdk.includes('delegate_work'))
  const native = [{ name: 'read', description: 'UNIQUE_DESCRIPTION', parameters: { type: 'object', properties: { UNIQUE_ARGUMENT: { type: 'string' } } } }]
  const hybrid = renderCompactSdk(native, 'hybrid')
  assert.ok(hybrid.includes('read(') && hybrid.includes('UNIQUE_ARGUMENT?: string') && hybrid.includes('Promise<string>'))
  assert.ok(!hybrid.includes('UNIQUE_DESCRIPTION'))
  assert.ok(!renderCompactSdk([], 'hybrid').includes('read('))
})

test('code-only SDK preserves whitespace inside enum values, constants and quoted property names', () => {
  const tools = [{
    name: 'mcp__example',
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
  const sdk = renderCompactSdk(tools, 'code-only')
  for (const literal of ['two  words', 'left  right', '  padded   value  ', 'keep   these  spaces', 'nested  literal']) {
    assert.ok(sdk.includes(JSON.stringify(literal)), `preserves ${JSON.stringify(literal)}`)
  }
})

test('both mounted executors assemble only the compact SDK, without stock PTC sections or instructions', async t => {
  for (const mode of ['hybrid', 'code-only']) {
    const { ctx, agent, register } = await boot(t)
    register('read')
    const scope = createScope(ctx, agent)
    t.after(() => scope.dispose())
    await scope.ctx.plugin(codeMode, { mode })
    const assembled = await ctx.systemPrompt.assemble({ scope: agent })
    assert.deepEqual(assembled.sections.filter(section => section.name.startsWith('tools:')).map(section => section.name), ['tools:code-mode'])
    const prompt = renderPrompt(assembled)
    assert.ok(prompt.includes('declare const tools:'))
    assert.ok(!prompt.replaceAll('`', '').includes('run_code is the only tool you can call directly'))
    assert.ok(!prompt.includes('ToolOutputMap'))
    assert.deepEqual(
      assembled.tools.map(tool => tool.name).sort(),
      mode === 'hybrid' ? ['read', 'run_code', 'wait_for_script'] : ['run_code', 'wait_for_script'],
    )
  }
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

test('hybrid native calls and nested program calls use the real policy pipeline and durable logs', async t => {
  const { ctx, register, run, events } = await boot(t)
  const seen = []
  register('read', async () => 'hello')
  ctx.on('tools/pre-execute', async (exec, next) => { seen.push([exec.name, Boolean(exec.parent)]); return next() })
  const native = await run([call('read')])
  assert.equal(content(native), 'hello')
  const nested = await run([program('return await tools.read({})')])
  assert.match(content(nested), /^hello\n\[Script completed/)
  assert.deepEqual(seen, [['read', false], ['run_code', false], ['read', true]])
  assert.ok(events.some(event => event.type === 'tool/ptc-dispatch' && event.data.name === 'read'))
  ctx.tools.guard(exec => exec.name === 'read' ? 'read denied' : undefined)
  assert.match(content(await run([program('return await tools.read({})')])), /read denied/)
})

test('program bindings exclude native-only tools, respect step admission and observe cancellation', async t => {
  const { ctx, agent, register, run } = await boot(t)
  let calls = 0
  register('delegate_work', async () => { calls++; return 'sent' })
  register('read', async () => { calls++; return 'read' }, { when: () => false })
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  t.after(() => toolSet.dispose())
  assert.match(content(await run([program('return await tools.delegate_work({})')])), /top-level tool/)
  assert.match(content(await run([program('return await tools.read({})')], { toolSet })), /Unknown tool binding/)
  const cancelled = await run([call('delegate_work'), program('return await tools.delegate_work({})')], { signal: AbortSignal.abort() })
  assert.ok(cancelled.results.every(item => item.result.isError))
  assert.equal(calls, 0)
})

test('code-only exposes native-only capabilities inside code, but refuses direct calls', async t => {
  const { register, run } = await boot(t, { mode: 'code-only' })
  register('delegate_work', async () => 'sent')
  assert.match(content(await run([program('return await tools.delegate_work({})')])), /^sent\n\[Script completed/)
  assert.ok((await run([call('delegate_work')])).results[0].result.isError)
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

test('mixed batches retain native/program/native order and native results are not capped', async t => {
  const { register, run } = await boot(t, { maxResultChars: 256 })
  register('read', async () => 'x'.repeat(400))
  const result = await run([call('read', {}, 'a'), program('return "middle"'), call('read', {}, 'b')])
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
  const { executor, events, run } = await boot(t)
  // Invalid maxParallelToolCalls throws bare RangeError before any tool/call is logged.
  await assert.rejects(run([program('return 1')], { maxParallelToolCalls: 0 }), error => error instanceof RangeError)
  await assert.rejects(run([], { maxParallelToolCalls: -1 }), error => error instanceof RangeError)
  assert.equal(events.length, 0, 'pre-validation failure must not leave a dangling tool/call')

  // Unexpected pipeline scheduler failure is wrapped in ToolBatchExecutionError with original cause.
  const rootCause = new Error('scheduler exploded')
  const origPrepare = executor.pipeline.prepare.bind(executor.pipeline)
  executor.pipeline.prepare = async () => { throw rootCause }
  await assert.rejects(run([program('return 1')]), error => {
    assert.ok(error instanceof ToolBatchExecutionError)
    assert.equal(error.cause, rootCause)
    return true
  })
  executor.pipeline.prepare = origPrepare
})

test('capResultText clamps tiny budgets, cleans nested descriptions, and code-only filters hidden tools', async t => {
  assert.equal(capResultText('a'.repeat(100), 20).length, 20)
  assert.equal(capResultText('abc', 0), '')
  const nestedSchema = [{
    name: 'mcp__tuple',
    parameters: {
      type: 'object',
      $defs: { item: { type: 'string', description: 'SECRET_DEF_DESC' } },
      properties: { pair: { type: 'array', prefixItems: [{ type: 'string', description: 'SECRET_PREFIX_DESC' }] } },
    },
  }]
  const sdk = renderCompactSdk(nestedSchema, 'code-only')
  assert.ok(!sdk.includes('SECRET_DEF_DESC'))
  assert.ok(!sdk.includes('SECRET_PREFIX_DESC'))

  // code-only with filterTools omits hidden tools from both SDK text and program bindings.
  const { ctx, agent, register } = await boot(t)
  register('read', async () => 'ok')
  register('subagent', async () => 'hidden')
  register('create_bot', async () => 'admin-only')
  const scope = createScope(ctx, agent)
  agent.ctx = scope.ctx
  t.after(() => scope.dispose())
  const hidden = new Set(['subagent', 'create_bot'])
  await scope.ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      codeMode.apply(child, { mode: 'code-only' }, { filterTools: tools => tools.filter(tool => !hidden.has(tool.name)) })
    },
  })
  const assembled = await ctx.systemPrompt.assemble({ scope: agent })
  const section = assembled.sections.find(s => s.name === 'tools:code-mode')
  assert.ok(section.text.includes('read('))
  assert.ok(!section.text.includes('subagent('))
  assert.ok(!section.text.includes('create_bot('))
  const denied = await ctx.tools.execute({
    calls: [program('return await tools.subagent({})')],
    agent,
    signal: new AbortController().signal,
  })
  assert.match(content(denied), /Unknown tool binding/)
})

test('a tool that is hidden from a Bot cannot be called directly either', async t => {
  const hidden = new Set(['create_bot'])
  for (const mode of ['layered', 'script', 'hybrid']) {
    const { ctx, agent, register } = await boot(t)
    const ran = []
    register('read', async () => { ran.push('read'); return 'ok' })
    register('create_bot', async () => { ran.push('create_bot'); return 'made' })
    const executor = new CodeModeExecutor(ctx, { mode }, { filterTools: tools => tools.filter(tool => !hidden.has(tool.name)) })
    t.after(() => executor.dispose())
    const run = name => executor.execute({ calls: [call(name)], agent, log: { turn: 1, step: 1 }, signal: new AbortController().signal })
    const denied = await run('create_bot')
    assert.equal(denied.results[0].result.isError, true, mode)
    assert.match(content(denied), /create_bot/)
    assert.match(content(await run('read')), /^ok/)
    assert.deepEqual(ran, ['read'], mode)
  }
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
  const executor = new CodeModeExecutor(ctx, { mode: 'hybrid' })
  t.after(() => executor.dispose())
  const session = ctx.sessions.create('a', { meta: { cwd: teamDir } })
  const agent = { id: 'a', ctx, session }
  // 1. Isolated QuickJS-ng WASM sandbox calls nested tool cleanly.
  const ok = await executor.execute({
    calls: [program("const text = await tools.read({ file_path: 'open.txt' }); return text.toUpperCase()")],
    agent,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(ok.results[0].result.isError, false, content(ok))
  assert.match(content(ok), /^CONTENT:OPEN\.TXT\n\[Script completed/)

  // 2. Direct node:fs read of a private Bot's file inside run_code is blocked by privacy.js before execution.
  const blockedDirect = await executor.execute({
    calls: [program(`const fs = await import('node:fs'); return fs.readFileSync(${JSON.stringify(join(diaryDir, 'secret.txt'))}, 'utf8')`)],
    agent,
    log: { turn: 1, step: 2 },
    signal: new AbortController().signal,
  })
  assert.equal(blockedDirect.results[0].result.isError, true)
  assert.match(content(blockedDirect), /private Bot/)
  assert.ok(!content(blockedDirect).includes('top-secret-diary-entry'))

  // 3. Nested tools.read of a private Bot's file via obfuscated path is still blocked by privacy.js on nested dispatch.
  const blockedNested = await executor.execute({
    calls: [program(`const p = [${JSON.stringify(diaryDir.slice(0, -3))}, ${JSON.stringify(diaryDir.slice(-3))}, '/secret.txt'].join(''); return await tools.read({ file_path: p })`)],
    agent,
    log: { turn: 1, step: 3 },
    signal: new AbortController().signal,
  })
  assert.equal(blockedNested.results[0].result.isError, true)
  assert.match(content(blockedNested), /private Bot/)
})

for (const mode of ['code-only', 'layered']) test(`${mode} mode excludes browser_exec from program bindings and guides direct calls to browser_* helpers`, async (t) => {
  const { register, run } = await boot(t, { mode })
  register('browser_exec', async () => 'ran')
  register('browser_snapshot', async () => 'snap')

  const nested = await run([program('return JSON.stringify({ keys: Object.keys(tools), hasSnap: typeof tools.browser_snapshot })')])
  assert.equal(nested.results[0].result.isError, false, content(nested))
  assert.doesNotMatch(content(nested), /"browser_exec"/)
  assert.match(content(nested), /"hasSnap":"function"/)

  const direct = await run([call('browser_exec', { script: 'return 1' }, 'call-direct-exec')])
  assert.equal(direct.results[0].result.isError, true)
  assert.match(content(direct), /bound browser_\* tools/)
  assert.doesNotMatch(content(direct), /tools\.browser_exec/)
})

test('background scripts keep calling step-admitted tools after toolSet.dispose() across all three transition modes', async t => {
  const waitFor = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  for (const transition of ['startInBackground', 'timeout', 'user_steer']) {
    const notices = []
    let releaseGate
    const gateStarted = Promise.withResolvers()
    const gate = new Promise(resolve => { releaseGate = resolve })
    const config = transition === 'timeout'
      ? { mode: 'hybrid', foregroundWaitMs: 1_000, dryRunPreflight: false }
      : { mode: 'hybrid', foregroundWaitMs: 60_000, dryRunPreflight: false }
    const { ctx, agent, executor, register, run } = await boot(t, config)
    // Use real ScriptRunManager callback wiring for background completion notices.
    executor.manager.onBackgroundComplete = payload => { notices.push(payload) }

    let whenFlag = true
    register('mcp__bg__gate', async () => {
      gateStarted.resolve()
      await gate
      return 'gate-open'
    })
    register('read', async () => 'after-dispose-read')
    register('web_search', async () => 'after-dispose-search', { when: () => whenFlag })
    register('mcp__bg__never_admitted', async () => 'nope', { when: () => false })
    agent.inbox = { nextStep: [], nextTurn: [] }

    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
    whenFlag = false

    const code = [
      ...(transition === 'startInBackground' ? ['// @script: {"startInBackground": true}'] : []),
      'await tools.mcp.bg.gate({})',
      'const readVal = await tools.read({})',
      'const searchVal = await tools.web_search({})',
      'text(JSON.stringify({ readVal, searchVal }))',
    ].join('\n')

    const callId = `bg-${transition}`
    const runPromise = run([call('run_code', { code, description: transition }, callId)], { toolSet, log: { turn: 1, step: 1 } })

    if (transition !== 'startInBackground') {
      await gateStarted.promise
    }
    if (transition === 'user_steer') {
      const steerMsg = { id: `steer-${transition}`, role: 'user', content: [{ type: 'text', text: '先处理这条' }], source: { kind: 'user' } }
      agent.inbox.nextStep.push(steerMsg)
      ctx.emit('agent/inbox/inserted', { agent, message: steerMsg })
    }

    const returned = await runPromise
    assert.equal(returned.results[0].result.isError, false, `${transition}: ${content(returned)}`)
    assert.match(content(returned), /"status":"running"/, transition)
    if (transition === 'user_steer') {
      assert.match(content(returned), /"yieldedBy":"user_steer"/, transition)
    }

    // Mirror dsh-agent-loop's finally block: dispose the step toolSet right after run_code returns.
    toolSet.dispose()
    assert.equal(toolSet.view(agent).size, 0, `${transition}: disposed toolSet must return empty view`)

    releaseGate()
    await waitFor(() => notices.length === 1, `${transition} background completion notice`)
    assert.equal(notices[0].status, 'completed', `${transition}: ${notices[0].error ?? ''}`)
    const body = notices[0].blocks.map(b => b.text ?? '').join('\n')
    assert.match(body, /"readVal":"after-dispose-read"/, transition)
    assert.match(body, /"searchVal":"after-dispose-search"/, transition)
  }
})

test('background scripts cannot call hidden, connector-disabled, unloaded, replaced, restricted, guarded, or never-admitted tools after toolSet.dispose()', async t => {
  const waitFor = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  const hidden = new Set()
  const disabledPrefixes = []
  const notices = []
  let guardDenied = false
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const { ctx, agent, executor, register, run } = await boot(t, { mode: 'hybrid', foregroundWaitMs: 60_000, dryRunPreflight: false })
  executor.filterTools = tools => tools.filter(tool => !hidden.has(tool.name))
  executor.filterConnectorTools = tools => (
    disabledPrefixes.length === 0
      ? tools
      : tools.filter(tool => !disabledPrefixes.some(prefix => tool.name.startsWith(prefix)))
  )
  executor.manager.onBackgroundComplete = payload => { notices.push(payload) }

  register('mcp__bg__gate', async () => { await gate; return 'go' })
  register('mcp__bg__alive', async () => 'still-ok')
  register('mcp__bg__hide', async () => 'should-be-hidden')
  register('mcp__conn__op', async () => 'connector-should-be-off')
  const unloadDef = defineTool({
    name: 'mcp__plug__unload',
    description: 'unloadable',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'unloaded-should-not-run',
  })
  const unregisterUnload = ctx.tools.register(unloadDef)
  const replaceDef = defineTool({
    name: 'mcp__plug__replace',
    description: 'replaceable',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'old-should-not-run',
  })
  const unregisterReplace = ctx.tools.register(replaceDef)
  register('mcp__plug__restrict', async () => 'restricted-should-not-run')
  register('mcp__plug__guarded', async () => 'guarded-should-not-run')
  register('mcp__plug__unadmitted', async () => 'never-admitted', { when: () => false })

  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  ctx.tools.guard(exec => (guardDenied && exec.name === 'mcp__plug__guarded' ? 'guard denied in background' : undefined))

  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  const probeCalls = [
    'const out = {}',
    'await tools.mcp.bg.gate({})',
    'out.alive = await tools.mcp.bg.alive({})',
    'const unadmittedName = "un" + "admitted"',
    'for (const [k, fn] of [',
    '  ["hide", () => tools.mcp.bg.hide({})],',
    '  ["conn", () => tools.mcp.conn.op({})],',
    '  ["unload", () => tools.mcp.plug.unload({})],',
    '  ["replace", () => tools.mcp.plug.replace({})],',
    '  ["restrict", () => tools.mcp.plug.restrict({})],',
    '  ["guarded", () => tools.mcp.plug.guarded({})],',
    '  ["unadmitted", () => tools.mcp.plug[unadmittedName]({})],',
    ']) {',
    '  try { out[k] = { ok: await fn() } } catch (e) { out[k] = { err: String(e?.message ?? e) } }',
    '}',
    'out.hasUnadmittedKey = Object.keys(tools.mcp.plug).includes("unadmitted")',
    'text(JSON.stringify(out))',
  ].join('\n')

  const started = await run([call('run_code', {
    code: `// @script: {"startInBackground": true}\n${probeCalls}`,
  }, 'bg-revocation')], { toolSet, log: { turn: 1, step: 1 } })
  assert.equal(started.results[0].result.isError, false, content(started))

  toolSet.dispose()

  // Apply every revocation after toolSet.dispose().
  hidden.add('mcp__bg__hide')
  disabledPrefixes.push('mcp__conn__')
  unregisterUnload()
  unregisterReplace()
  ctx.tools.register(defineTool({
    name: 'mcp__plug__replace',
    description: 'replaced',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'new-should-not-run',
  }))
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(scopedCtx) { scopedCtx.tools.restrict({ deny: ['mcp__plug__restrict'] }) },
  })
  guardDenied = true

  releaseGate()
  await waitFor(() => notices.length === 1, 'revocation background completion notice')
  assert.equal(notices[0].status, 'completed', notices[0].error ?? '')
  const parsed = JSON.parse(notices[0].blocks.find(b => b.text?.trim().startsWith('{')).text)
  assert.equal(parsed.alive, 'still-ok')
  for (const key of ['hide', 'conn', 'unload', 'replace', 'restrict', 'guarded', 'unadmitted']) {
    assert.equal(typeof parsed[key]?.err, 'string', `${key} must be denied: ${JSON.stringify(parsed[key])}`)
  }
  assert.match(parsed.guarded.err, /guard denied in background/)
  assert.match(parsed.unadmitted.err, /Unknown tool binding/)
  assert.equal(parsed.hasUnadmittedKey, false)
})

test('tool removed and re-registered with the same object reference cannot resurrect in an open or disposed background run', async t => {
  const waitFor = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  const notices = []
  const noticeReady = Promise.withResolvers()
  let releaseGate1
  let releaseGate2
  const gate1 = new Promise(resolve => { releaseGate1 = resolve })
  const gate2 = new Promise(resolve => { releaseGate2 = resolve })
  const { ctx, agent, executor, register, run } = await boot(t, { mode: 'hybrid', foregroundWaitMs: 60_000, dryRunPreflight: false })
  executor.manager.onBackgroundComplete = payload => {
    notices.push(payload)
    noticeReady.resolve(payload)
  }

  const aliveRan = Promise.withResolvers()
  register('mcp__bg__gate1', async () => { await gate1; return 'g1' })
  register('mcp__bg__gate2', async () => { await gate2; return 'g2' })
  register('mcp__bg__alive', async () => { aliveRan.resolve(); return 'alive' })
  const sameDef = defineTool({
    name: 'mcp__bg__flappy',
    description: 'flappy',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'flappy-ran',
  })
  const openDef = defineTool({
    name: 'mcp__bg__open_removed',
    description: 'open removed',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => 'open-removed-ran',
  })
  let unregister = ctx.tools.register(sameDef)
  let unregisterOpen = ctx.tools.register(openDef)
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })

  // Direct programToolSet check: tool removed while the step is open cannot resurrect after dispose.
  const directSet = executor.programToolSet({ agent, toolSet }, { mode: 'hybrid' })
  assert.equal(directSet.view(agent).has('mcp__bg__open_removed'), true)
  unregisterOpen()
  assert.equal(directSet.view(agent).has('mcp__bg__open_removed'), false)
  unregisterOpen = ctx.tools.register(openDef)
  t.after(() => unregisterOpen())

  const started = await run([call('run_code', {
    code: [
      '// @script: {"startInBackground": true}',
      'const out = {}',
      'await tools.mcp.bg.gate1({})',
      'out.aliveAfterDispose = await tools.mcp.bg.alive({})',
      'await tools.mcp.bg.gate2({})',
      'try { out.flappy = { ok: await tools.mcp.bg.flappy({}) } } catch (e) { out.flappy = { err: String(e?.message ?? e) } }',
      'text(JSON.stringify(out))',
    ].join('\n'),
  }, 'bg-no-resurrect')], { toolSet, log: { turn: 1, step: 1 } })
  assert.equal(started.results[0].result.isError, false, content(started))

  toolSet.dispose()
  assert.equal(directSet.view(agent).has('mcp__bg__open_removed'), false, 'open-step removal must not resurrect after dispose')
  // Unregister flappy before gate1 releases so the alive check observes flappy absent and prunes it.
  unregister()
  releaseGate1()
  const race = await Promise.race([
    aliveRan.promise.then(() => 'alive'),
    noticeReady.promise.then(n => `ended:${n.status}:${n.error ?? ''}`),
  ])
  assert.equal(race, 'alive', `script ended before alive check ran (${race})`)
  // Re-register the exact same definition object before gate2 releases.
  unregister = ctx.tools.register(sameDef)
  t.after(() => unregister())
  releaseGate2()

  await waitFor(() => notices.length === 1, 'no-resurrect notice')
  assert.equal(notices[0].status, 'completed', notices[0].error ?? '')
  const parsed = JSON.parse(notices[0].blocks.find(b => b.text?.trim().startsWith('{')).text)
  assert.equal(parsed.aliveAfterDispose, 'alive')
  assert.equal(typeof parsed.flappy?.err, 'string', `flappy must not resurrect: ${JSON.stringify(parsed.flappy)}`)
})

test('toolSet already disposed before run_code starts does not admit any tools', async t => {
  const { ctx, agent, register, run } = await boot(t, { mode: 'hybrid', dryRunPreflight: false })
  register('read', async () => 'should-not-run')
  const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  toolSet.dispose()
  const res = await run([program('return await tools.read({})')], { toolSet, log: { turn: 1, step: 1 } })
  assert.equal(res.results[0].result.isError, true)
  assert.match(content(res), /Unknown tool binding/)
})

test('same-object unregister/re-register and restrict/unrestrict between dispose and first lookup cannot resurrect tools, and pruners are released', async t => {
  const waitFor = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  await mountAgentLoopTestDependencies(ctx)
  await provideWorkingDirectoryFixture(ctx)

  const events = []
  const agent = {
    id: 'scoped-bg',
    ctx,
    session: {
      id: 'scoped-bg',
      header: { cwd: process.cwd() },
      append(type, data) {
        const event = { seq: events.length, type, data }
        events.push(event)
        return event
      },
    },
  }
  const agentScope = createScope(ctx, agent)
  agent.ctx = agentScope.ctx
  t.after(() => agentScope.dispose())
  const executorScope = createScope(ctx, agent)
  t.after(() => executorScope.dispose())
  let scopedExecutor
  await executorScope.ctx.plugin({
    inject: codeMode.inject,
    apply(child) {
      scopedExecutor = codeMode.apply(child, { mode: 'hybrid', foregroundWaitMs: 60_000, dryRunPreflight: false })
    },
  })
  const notices = []
  scopedExecutor.manager.onBackgroundComplete = payload => { notices.push(payload) }

  const makeTool = (name, result) => defineTool({
    name,
    description: name,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => result,
  })
  const sameDef = makeTool('mcp__bg__flappy', 'flappy-should-not-run')
  const restrDef = makeTool('mcp__bg__restr', 'restr-should-not-run')
  const aliveDef = makeTool('mcp__bg__alive', 'alive-ok')
  const gateStarted = Promise.withResolvers()
  let releaseGate
  const gate = new Promise(resolve => { releaseGate = resolve })
  const gateDef = defineTool({
    name: 'mcp__bg__gate',
    description: 'gate',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute: async () => { gateStarted.resolve(); await gate; return 'gate-done' },
  })

  let unregFlappy = ctx.tools.register(sameDef)
  const unregRestr = ctx.tools.register(restrDef)
  const unregAlive = ctx.tools.register(aliveDef)
  const unregGate = ctx.tools.register(gateDef)
  t.after(() => { unregFlappy(); unregRestr(); unregAlive(); unregGate() })

  // 1. Direct programToolSet check with zero intervening view() calls after dispose().
  const directToolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  const directSet = scopedExecutor.programToolSet({ agent, toolSet: directToolSet }, { mode: 'hybrid' })
  assert.deepEqual([...directSet.view(agent).keys()].sort(), ['mcp__bg__alive', 'mcp__bg__flappy', 'mcp__bg__gate', 'mcp__bg__restr'])
  directToolSet.dispose()
  assert.equal(directToolSet.view(agent).size, 0)
  unregFlappy()
  unregFlappy = ctx.tools.register(sameDef)
  let liftRestrict
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(c) { liftRestrict = c.tools.restrict({ deny: ['mcp__bg__restr'] }) },
  })
  liftRestrict()
  const unregExtra = ctx.tools.register(makeTool('mcp__bg__extra', 'extra'))
  t.after(() => unregExtra())
  // First view() after dispose(): both flappy and restr must be gone; alive must remain.
  const afterView = directSet.view(agent)
  assert.equal(afterView.has('mcp__bg__flappy'), false, 'same-object re-register must not resurrect')
  assert.equal(afterView.has('mcp__bg__restr'), false, 'restrict/unrestrict must not resurrect')
  assert.equal(afterView.has('mcp__bg__alive'), true, 'unrelated tool change must keep alive tool')
  directSet.dispose()
  assert.equal(directSet.view(agent).size, 0)
  assert.equal(scopedExecutor.liveToolPruners.size, 0)

  // 2. Full background run_code check: tools/change fires between dispose and the script's calls.
  const bgToolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
  const started = await scopedExecutor.execute({
    calls: [call('run_code', {
      code: [
        '// @script: {"startInBackground": true}',
        'const out = {}',
        'await tools.mcp.bg.gate({})',
        'for (const [k, fn] of [',
        '  ["flappy", () => tools.mcp.bg.flappy({})],',
        '  ["restr", () => tools.mcp.bg.restr({})],',
        '  ["alive", () => tools.mcp.bg.alive({})],',
        ']) {',
        '  try { out[k] = { ok: await fn() } } catch (e) { out[k] = { err: String(e?.message ?? e) } }',
        '}',
        'text(JSON.stringify(out))',
      ].join('\n'),
    }, 'bg-zero-view-gap')],
    agent,
    toolSet: bgToolSet,
    log: { turn: 1, step: 1 },
    signal: new AbortController().signal,
  })
  assert.equal(started.results[0].result.isError, false, content(started))
  await gateStarted.promise
  assert.equal(scopedExecutor.liveToolPruners.size, 1)

  bgToolSet.dispose()
  unregFlappy()
  unregFlappy = ctx.tools.register(sameDef)
  let liftBgRestrict
  await agent.ctx.plugin({
    inject: ['tools'],
    apply(c) { liftBgRestrict = c.tools.restrict({ deny: ['mcp__bg__restr'] }) },
  })
  liftBgRestrict()
  releaseGate()

  await waitFor(() => notices.length === 1, 'zero-view-gap background notice')
  assert.equal(notices[0].status, 'completed', notices[0].error ?? '')
  const parsed = JSON.parse(notices[0].blocks.find(b => b.text?.trim().startsWith('{')).text)
  assert.equal(typeof parsed.flappy?.err, 'string', `flappy must not resurrect: ${JSON.stringify(parsed.flappy)}`)
  assert.equal(typeof parsed.restr?.err, 'string', `restr must not resurrect: ${JSON.stringify(parsed.restr)}`)
  assert.equal(parsed.alive?.ok, 'alive-ok')
  assert.equal(scopedExecutor.liveToolPruners.size, 0, 'pruner must be released when background script finishes')

  // 3. Preflight-rejected run_code must also release its pruner immediately.
  const preflightFail = await scopedExecutor.execute({
    calls: [program('return await tools.nonexistent_tool({})')],
    agent,
    log: { turn: 1, step: 2 },
    signal: new AbortController().signal,
  })
  assert.equal(preflightFail.results[0].result.isError, true)
  assert.equal(scopedExecutor.liveToolPruners.size, 0, 'pruner must be released when preflight fails')
})

test('dispose during dryRunScript keeps tools/change active on hot switch, blocks orphaned runs after manager.disposeAll(), and isolates throwing pruners', async t => {
  const waitFor = async (predicate, label, timeoutMs = 5_000) => {
    const deadline = Date.now() + timeoutMs
    while (Date.now() < deadline) {
      if (predicate()) return
      await new Promise(resolve => setTimeout(resolve, 15))
    }
    throw new Error(`Timed out waiting for ${label}`)
  }

  const makeTool = (name, execute) => defineTool({
    name,
    description: name,
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: v }] },
    execute,
  })

  // 1. Hot mode switch during async dryRunScript keeps tools/change pruning alive until run settles.
  {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await provideWorkingDirectoryFixture(ctx)
    const dryStarted = Promise.withResolvers()
    let releaseDry
    const dryGate = new Promise(resolve => { releaseDry = resolve })
    const fakePool = {
      async runDryRun() {
        dryStarted.resolve()
        await dryGate
        return { ok: true }
      },
      run() { throw new Error('unexpected workerPool.run call') },
      dispose() {},
    }
    const { ScriptRunManager } = await import('../src/host/code-mode/manager.js')
    const { ScriptWorkerPool } = await import('../src/host/code-mode/sandbox-host.js')
    const realPool = new ScriptWorkerPool({ idleTtlMs: 1_000 })
    t.after(() => realPool.dispose())
    fakePool.run = opts => realPool.run(opts)
    const notices = []
    const sharedManager = new ScriptRunManager({
      foregroundWaitMs: 60_000,
      onBackgroundComplete: payload => { notices.push(payload) },
    })
    t.after(() => sharedManager.disposeAll())
    const executor = new CodeModeExecutor(ctx, { mode: 'hybrid', dryRunPreflight: true }, {
      workerPool: fakePool,
      manager: sharedManager,
    })
    const sameDef = makeTool('mcp__dry__flappy', async () => 'flappy-should-not-run')
    let unregFlappy = ctx.tools.register(sameDef)
    const unregAlive = ctx.tools.register(makeTool('mcp__dry__alive', async () => 'alive-ok'))
    t.after(() => { unregFlappy(); unregAlive() })
    const agent = { id: 'dry-hot', ctx, session: { id: 'dry-hot', header: { cwd: process.cwd() }, append: () => ({ seq: 0 }) } }
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })

    let settledFlag = false
    void executor.settled.then(() => { settledFlag = true })

    const execPromise = executor.execute({
      calls: [call('run_code', {
        code: [
          '// @script: {"startInBackground": true}',
          'const out = {}',
          'try { out.flappy = { ok: await tools.mcp.dry.flappy({}) } } catch (e) { out.flappy = { err: String(e?.message ?? e) } }',
          'out.alive = await tools.mcp.dry.alive({})',
          'text(JSON.stringify(out))',
        ].join('\n'),
      }, 'dry-hot-1')],
      agent,
      toolSet,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    })

    await dryStarted.promise
    // Hot switch disposes executor while dryRunScript is suspended and liveApprovalHooks is empty.
    executor.dispose()
    assert.equal(settledFlag, false, 'executor.settled must wait for in-flight dry-run script')
    assert.equal(executor.livePendingRuns.size, 1)
    assert.equal(executor.liveToolPruners.size, 1)

    // Unregister and re-register the exact same def while tools/change must still be attached.
    unregFlappy()
    unregFlappy = ctx.tools.register(sameDef)
    releaseDry()

    const started = await execPromise
    assert.equal(started.results[0].result.isError, false, content(started))
    toolSet.dispose()

    await waitFor(() => notices.length === 1, 'dry-run hot-switch completion notice')
    assert.equal(notices[0].status, 'completed', notices[0].error ?? '')
    const parsed = JSON.parse(notices[0].blocks.find(b => b.text?.trim().startsWith('{')).text)
    assert.equal(typeof parsed.flappy?.err, 'string', `flappy must stay pruned across hot switch: ${JSON.stringify(parsed.flappy)}`)
    assert.equal(parsed.alive, 'alive-ok')
    await executor.settled
    assert.equal(executor.livePendingRuns.size, 0)
    assert.equal(executor.liveToolPruners.size, 0)
  }

  // 2. Switching mode -> off (manager.disposeAll()) during dryRunScript prevents launching an orphaned run.
  {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await provideWorkingDirectoryFixture(ctx)
    const dryStarted = Promise.withResolvers()
    let releaseDry
    const dryGate = new Promise(resolve => { releaseDry = resolve })
    const fakePool = {
      async runDryRun() {
        dryStarted.resolve()
        await dryGate
        return { ok: true }
      },
      run() { throw new Error('orphaned script must never start after manager.disposeAll()') },
      dispose() {},
    }
    const { ScriptRunManager } = await import('../src/host/code-mode/manager.js')
    const manager = new ScriptRunManager({ foregroundWaitMs: 60_000 })
    const executor = new CodeModeExecutor(ctx, { mode: 'hybrid', dryRunPreflight: true }, {
      workerPool: fakePool,
      manager,
    })
    ctx.tools.register(makeTool('mcp__dry__alive', async () => 'nope'))
    const agent = { id: 'dry-off', ctx, session: { id: 'dry-off', header: { cwd: process.cwd() }, append: () => ({ seq: 0 }) } }
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
    t.after(() => toolSet.dispose())

    const execPromise = executor.execute({
      calls: [call('run_code', { code: '// @script: {"startInBackground": true}\nreturn await tools.mcp.dry.alive({})' }, 'dry-off-1')],
      agent,
      toolSet,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    })
    await dryStarted.promise
    manager.disposeAll()
    executor.dispose()
    releaseDry()

    const res = await execPromise
    assert.equal(res.results[0].result.isError, true)
    assert.match(content(res), /disposed/)
    assert.equal(manager.hasRunning('dry-off'), false)
    await executor.settled
    assert.equal(executor.livePendingRuns.size, 0)
    assert.equal(executor.liveToolPruners.size, 0)
  }

  // 3. Throwing pruner does not block sibling pruners or escape tools/change, and throwing lookup fails closed.
  {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await provideWorkingDirectoryFixture(ctx)
    const executor = new CodeModeExecutor(ctx, { mode: 'hybrid', dryRunPreflight: false })
    t.after(() => executor.dispose())
    const boom = () => { throw new Error('pruner boom') }
    executor.liveToolPruners.add(boom)
    const sameDef = makeTool('mcp__iso__flappy', async () => 'nope')
    let unregFlappy = ctx.tools.register(sameDef)
    const unregAlive = ctx.tools.register(makeTool('mcp__iso__alive', async () => 'ok'))
    t.after(() => { unregFlappy(); unregAlive() })
    const agent = { id: 'iso-agent', ctx, session: { id: 'iso-agent', header: { cwd: process.cwd() }, append: () => ({ seq: 0 }) } }
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
    const pSet = executor.programToolSet({ agent, toolSet }, { mode: 'hybrid' })
    assert.equal(pSet.view(agent).has('mcp__iso__flappy'), true)
    toolSet.dispose()

    // unregister emits tools/change; boom runs first and throws, yet pSet must still prune flappy.
    assert.doesNotThrow(() => unregFlappy())
    unregFlappy = ctx.tools.register(sameDef)
    assert.equal(pSet.view(agent).has('mcp__iso__flappy'), false, 'sibling pruner must run even when an earlier pruner throws')
    assert.equal(pSet.view(agent).has('mcp__iso__alive'), true)

    // Throwing tools.get inside pruneCaptured fails closed.
    const origGet = ctx.tools.get
    ctx.tools.get = (name, scope) => {
      if (name === 'mcp__iso__alive') throw new Error('scope disposed')
      return origGet.call(ctx.tools, name, scope)
    }
    try {
      assert.equal(pSet.view(agent).has('mcp__iso__alive'), false)
    } finally {
      ctx.tools.get = origGet
      executor.liveToolPruners.delete(boom)
      pSet.dispose()
    }
  }

  // 4. Hot-switch dispose() while run_code is queued behind an earlier batch call refuses to start on a detached executor.
  {
    const ctx = new Context()
    t.after(() => ctx.fiber.dispose())
    await mountAgentLoopTestDependencies(ctx)
    await provideWorkingDirectoryFixture(ctx)
    let dryRunCalls = 0
    let runCalls = 0
    const fakePool = {
      async runDryRun() { dryRunCalls += 1; return { ok: true } },
      run() { runCalls += 1; throw new Error('must not start script on disposed executor') },
      dispose() {},
    }
    const { ScriptRunManager } = await import('../src/host/code-mode/manager.js')
    const sharedManager = new ScriptRunManager({ foregroundWaitMs: 60_000 })
    t.after(() => sharedManager.disposeAll())
    const executor = new CodeModeExecutor(ctx, { mode: 'hybrid', dryRunPreflight: true }, {
      workerPool: fakePool,
      manager: sharedManager,
    })
    const firstStarted = Promise.withResolvers()
    let releaseFirst
    const firstGate = new Promise(resolve => { releaseFirst = resolve })
    ctx.tools.register(makeTool('first_tool', async () => {
      firstStarted.resolve()
      await firstGate
      return 'first-ok'
    }))
    ctx.tools.register(makeTool('mcp__queued__target', async () => 'nope'))
    const agent = { id: 'queued-hot', ctx, session: { id: 'queued-hot', header: { cwd: process.cwd() }, append: () => ({ seq: 0 }) } }
    const toolSet = await ctx.tools.resolve({ agent, modelSelection: {}, signal: new AbortController().signal })
    t.after(() => toolSet.dispose())

    const batchPromise = executor.execute({
      calls: [
        call('first_tool', {}, 'first-1'),
        call('run_code', { code: 'return await tools.mcp.queued.target({})' }, 'queued-rc-1'),
      ],
      agent,
      toolSet,
      log: { turn: 1, step: 1 },
      signal: new AbortController().signal,
    })
    await firstStarted.promise
    // Hot switch disposes executor while sharedManager stays live and run_code has not entered execute().
    executor.dispose()
    assert.equal(sharedManager.disposed, false)
    await executor.settled
    releaseFirst()

    const res = await batchPromise
    assert.equal(res.results[0].result.isError, false)
    assert.equal(res.results[1].result.isError, true)
    assert.match(content({ results: [res.results[1]] }), /disposed/)
    assert.equal(dryRunCalls, 0)
    assert.equal(runCalls, 0)
    assert.equal(sharedManager.hasRunning('queued-hot'), false)
    assert.equal(executor.livePendingRuns.size, 0)
    assert.equal(executor.liveToolPruners.size, 0)
  }
})
