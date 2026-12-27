import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { mountAgentLoopTestDependencies } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { createRuntime } from '../index.js'
import { install } from '../src/host/capabilities.js'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { describeManagedMcp } from '../src/host/plugins/managed-mcp.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'
import { fakeContext } from './fake-ctx.js'

async function setup(t, hooks = {}) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-capabilities-'))
  const host = new Context()
  const calls = [], closed = []
  const client = {
    name: 'fixture-mcp', Config: Object.assign(config => config, { '~standard': { validate: value => ({ value }) } }), inject: ['tools', 'mcpResources'],
    apply(ctx, config) {
      const data = config.env.PLUGIN_DATA
      hooks.connected?.(config.env.FIXTURE_TOKEN)
      ctx.tools.register({
        name: 'mcp__managed__echo', description: 'Echo', parameters: { type: 'object' },
        async execute(args, { signal }) {
          calls.push([data, args])
          await hooks.execute?.(args, signal)
          return { content: [{ type: 'text', text: args.message }] }
        },
      })
      if (hooks.resources) {
        ctx.tools.register({ name: 'mcp__managed__list_resources', parameters: {}, execute() { assert.fail('Tool is not granted') } })
        ctx.mcpResources.register('managed', { request: query => query })
      }
      ctx.effect(() => async () => {
        await new Promise(resolve => setImmediate(resolve))
        await hooks.close?.()
        closed.push(data)
      })
    },
  }
  const loader = { import: async () => ({ default: client }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader, agents: new Map() } })
  t.after(async () => {
    await ctx.dispose()
    await host.fiber.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const path = join(home, 'source')
  const dir = join(path, 'skills', 'notes')
  await mkdir(dir, { recursive: true })
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(dir, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nScoped instructions')
  await mkdir(join(dir, 'references'))
  await writeFile(join(dir, 'references', 'guide.md'), 'Bundled guide')
  await writeFile(join(dir, 'references', 'raw.bin'), Buffer.from([255, 0, 128, 65]))
  if (hooks.scripts) {
    await mkdir(join(dir, 'scripts'), { recursive: true })
    await writeFile(join(dir, 'scripts', 'run.js'), 'throw new Error("unused")')
  }
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { demo: { type: 'stdio', command: 'node', args: [] } } }))
  const store = createManagedInstallStore({ root: join(home, 'store'), assertWritable() {} })
  const record = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
  const skill = record.components.find(c => c.type === 'skill')
  const server = record.components.find(c => c.type === 'mcp')
  const dataDirectory = (_, id) => join(home, 'data', id)
  const bots = {}, agents = {}, grants = []
  for (const id of ['alice', 'bob']) {
    bots[id] = { id, name: id, sessionId: id, capabilities: [], packs: [skill.shortName, server.shortName] }
    const subject = { kind: 'bot', id }
    const generation = record.generation + 1
    grants.push({ subject, generation, component: skill.key, revision: record.fingerprint,
      operation: 'skill.read', target: skill.key, purpose: 'skill.read' })
    const data = dataDirectory(record, id)
    await mkdir(data, { recursive: true })
    const summary = await describeManagedMcp(store, server.key, data, hooks.binding)
    for (const operation of ['connect', 'tools/list', 'tools/call:echo', ...(hooks.resources ? ['resources/list'] : [])]) {
      grants.push({ ...summary, subject, generation, operation })
    }
  }
  const { sourceId } = record
  await store.setGrants({ sourceId, expectedGeneration: record.generation, grants })
  const listeners = new Set()
  let records, pending
  const managed = {
    store, dataDirectory, records: () => records, terminated: () => hooks.terminated === true,
    async refresh() { records = await store.list(); return records },
    enabled: (item, key, id) => item.generation === records[0].generation && pending !== id &&
      item.grants.some(g => g.subject.id === id && g.component === key),
    subscribe(fn) { listeners.add(fn); return () => listeners.delete(fn) },
  }
  await managed.refresh()
  async function revoke(id) {
    pending = id
    const notify = () => Promise.all([...listeners].map(fn => fn(sourceId)))
    await notify()
    const current = records[0]
    await store.setGrants({ sourceId, expectedGeneration: current.generation,
      grants: current.grants.filter(g => g.subject.id !== id).map(g => ({ ...g, generation: current.generation + 1 })) })
    await managed.refresh()
    pending = undefined
    await notify()
  }
  await host.plugin(SkillRegistry).await()
  await host.inject({ skills: null }, context => {
    for (const id of ['alice', 'bob', 'group']) {
      const scope = {}, tools = new Map()
      const scoped = createScope(context, scope)
      const agentCtx = scoped.ctx.extend({ tools: { register(tool) {
        tools.set(tool.name, tool)
        return () => {
          tools.delete(tool.name)
          return hooks.unregister?.(tool.name)
        }
      } } })
      agents[id] = { id, session: { id, cwd: home }, ctx: agentCtx, tools,
        lookup: () => host.skills.get(skill.shortName, { scope, cwd: home }) }
    }
  }).await()
  const rooms = { room: { id: 'room', permission: 'read-only', members: ['alice'], sessions: { alice: 'group' } } }
  const savedListeners = new Set()
  const rt = {
    ctx, home, plugins: { managed }, state: { bots, rooms, capabilities: { items: {} } },
    groupOwners: new Map([['group', { roomId: 'room', botId: 'alice' }]]), taskOwners: new Map(),
    isBotSession: id => !!agents[id], selfOf: id => id === 'group' ? 'alice' : id, botOf: id => bots[id],
    roomOf: id => rooms[id], chatOf: id => id, groupSessionsOf: () => [], resolveAgent: async id => agents[id],
    readOnly: () => undefined, async load() {}, async loadSecrets() {}, warn: (...args) => t.diagnostic(args.join(' ')),
    requestActionApproval: async () => 'allowed-once',
    canUseSecret: () => !!hooks.binding, secretValue: () => hooks.secret?.(),
    onSecretsChanged: listener => { hooks.listen?.(listener) },
    onSaved: listener => { savedListeners.add(listener); return () => savedListeners.delete(listener) },
    capabilitiesStateSaved: () => { for (const listener of savedListeners) listener() },
  }
  install(rt)
  async function invalidate(conflict) {
    const current = records[0]
    if (conflict) {
      current.components.find(c => c.key === skill.key).conflict = 'occupied'
      current.grants = current.grants.filter(g => g.component !== skill.key)
    } else {
      await rm(dir, { recursive: true })
      const { fingerprint } = await previewPluginDirectory(path)
      const updated = await store.install({ sourceId, path, fingerprint, expectedGeneration: current.generation })
      assert.equal(updated.grants.length, 0)
      await managed.refresh()
      await Promise.all([...listeners].map(fn => fn(sourceId)))
      const summary = await describeManagedMcp(store, server.key, dataDirectory(updated, 'alice'))
      const grants = ['connect', 'tools/list', 'tools/call:echo'].map(operation => ({ ...summary, operation,
        subject: { kind: 'bot', id: 'alice' }, generation: updated.generation + 1 }))
      await store.setGrants({ sourceId, expectedGeneration: updated.generation, grants })
      await managed.refresh()
    }
    await Promise.all([...listeners].map(fn => fn(sourceId)))
  }
  return { rt, ...agents, bots, calls, closed, revoke, invalidate, data: id => dataDirectory(record, id),
    notes: skill.shortName, demo: server.shortName, echo: 'mcp__' + server.shortName + '__echo' }
}

test('use_pack scopes managed skills and deduplicates inherited MCP tools across packs', async t => {
  const { rt, alice, bob, bots, notes, demo, echo, calls, data, closed } = await setup(t)
  rt.state.capabilities.items.kit = { kind: 'pack', name: 'kit', items: [notes, demo] }
  bots.alice.packs.push('kit')
  assert.equal(await alice.lookup(), undefined)
  await rt.usePack('alice', 'kit')
  assert.match((await alice.lookup()).content, /Scoped instructions/)
  assert.equal(await bob.lookup(), undefined)
  assert.equal(bob.tools.size, 0)
  await rt.usePack('alice', demo)
  await rt.usePack('alice', notes)
  await rt.usePack('bob', demo)
  const resource = 'managed_skill__' + notes + '__read_resource'
  for (const agent of [alice, bob]) {
    assert.deepEqual([...agent.tools.keys()].sort(), (agent === alice ? [echo, resource] : [echo]).sort())
    await agent.tools.get(echo).execute({ message: agent.id }, { agent })
  }
  assert.deepEqual(calls, [[data('alice'), { message: 'alice' }], [data('bob'), { message: 'bob' }]])
  await rt.ctx.dispose()
  assert.deepEqual(closed.sort(), [data('alice'), data('bob')].sort())
  assert.equal(await alice.lookup(), undefined)
  assert.equal(alice.tools.size + bob.tools.size, 0)
})

test('revoke during action approval blocks forwarding and invalidates retained tools across remount', async t => {
  const { rt, alice, bob, notes, demo, echo, revoke, calls, data } = await setup(t)
  await rt.usePack('alice', notes)
  await rt.usePack('alice', demo)
  await rt.usePack('bob', demo)
  const resourceName = 'managed_skill__' + notes + '__read_resource'
  const resource = alice.tools.get(resourceName)
  assert.match((await alice.lookup()).resourceBase.description, new RegExp(resourceName))
  const args = { path: 'references/guide.md' }
  assert.deepEqual(await resource.execute(args, { agent: alice }), { text: 'Bundled guide' })
  const binary = await resource.execute({ path: 'references/raw.bin' }, { agent: alice })
  assert.deepEqual(Buffer.from(binary.base64, 'base64'), Buffer.from([255, 0, 128, 65]))
  await assert.rejects(resource.execute(args, { agent: bob }))
  const old = alice.tools.get(echo)
  const previous = bob.tools.get(echo)
  await assert.rejects(async () => old.execute({}, { agent: bob }))
  const started = Promise.withResolvers(), approval = Promise.withResolvers()
  rt.redactSecrets = value => value.replaceAll('known-sensitive-value', '[secret]')
  rt.requestActionApproval = async (request, evidence) => {
    assert.equal(request.callId, 'approval-call')
    assert.deepEqual(JSON.parse(evidence.managedArguments), {
      message: 'blocked', fields: { path: '/documents/report', token: '[secret]', note: 'contains [secret]' },
    })
    started.resolve()
    return approval.promise
  }
  const denied = assert.rejects(async () => old.execute({
    message: 'blocked', fields: { path: '/documents/report', token: 'masked', note: 'contains known-sensitive-value' },
  }, { agent: alice, callId: 'approval-call' }))
  await Promise.race([started.promise, denied.then(() => assert.fail('Expected action approval'))])
  rt.requestActionApproval = async () => 'allowed-once'
  const committed = revoke('alice')
  approval.resolve('allowed-once')
  await Promise.all([denied, committed])
  assert.equal(await alice.lookup(), undefined)
  assert.equal(alice.tools.size, 0)
  await assert.rejects(resource.execute(args, { agent: alice }))
  await assert.rejects(async () => old.execute({}, { agent: alice }))
  await assert.rejects(async () => previous.execute({}, { agent: bob }))
  await bob.tools.get(echo).execute({ message: 'live' }, { agent: bob })
  assert.deepEqual(calls, [[data('bob'), { message: 'live' }]])
})

test('mount approves discovery once and retains tools after a call is cancelled, denied or fails', async t => {
  const started = Promise.withResolvers()
  const { rt, alice, demo, echo, closed, calls } = await setup(t, {
    async execute({ message }, signal) {
      if (message === 'cancel') {
        started.resolve()
        await new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
      }
      if (message === 'error') throw new Error('tool failed')
    },
  })
  const approvals = []
  rt.requestActionApproval = async (_exec, { action }) => {
    approvals.push(action)
    return approvals.length === 4 ? 'denied' : 'allowed-once'
  }
  await rt.usePack('alice', demo)
  assert.deepEqual(approvals, ['connect', 'tools/list'])
  const tool = alice.tools.get(echo)
  const controller = new AbortController()
  const cancelled = assert.rejects(tool.execute({ message: 'cancel' }, { agent: alice, signal: controller.signal }))
  await Promise.race([started.promise, cancelled.then(() => assert.fail('Call never reached the tool'))])
  controller.abort()
  await cancelled
  await assert.rejects(tool.execute({ message: 'denied' }, { agent: alice }))
  await assert.rejects(tool.execute({ message: 'error' }, { agent: alice }))
  await tool.execute({ message: 'ok' }, { agent: alice })
  assert.equal(alice.tools.get(echo), tool)
  assert.deepEqual(closed, [])
  assert.deepEqual(calls.map(([, args]) => args.message), ['cancel', 'error', 'ok'])
})

test('a rotated managed secret replaces the existing MCP connection', async t => {
  const connected = []
  let secret = 'before', changed
  const { rt, alice, demo, echo } = await setup(t, {
    binding: { kind: 'secret', id: 'token', field: 'FIXTURE_TOKEN', purpose: 'lookup' },
    secret: () => secret, connected: value => connected.push(value), listen: listener => { changed = listener },
  })
  await rt.usePack('alice', demo)
  const old = alice.tools.get(echo)
  secret = 'after'
  changed()
  await rt.scheduleCapabilitiesReconcile()
  assert.deepEqual(connected, ['before', 'after'])
  assert.notEqual(alice.tools.get(echo), old)
  await assert.rejects(old.execute({}, { agent: alice }))
})

test('an ungranted MCP tool does not hide a granted resource action', async t => {
  const { rt, alice, demo } = await setup(t, { resources: true })
  await rt.usePack('alice', demo)
  const list = alice.tools.get('mcp__' + demo + '__list_resources')
  assert.deepEqual(await list.execute({ cursor: 'next' }, { agent: alice }), { method: 'resources/list', cursor: 'next' })
})

test('both capability attachment routes wait for managed records at startup', async t => {
  const { rt, notes, demo } = await setup(t)
  const managed = rt.plugins.managed
  const records = managed.records()
  let available = false
  rt.save = async () => {}
  managed.records = () => available ? records : []
  managed.ready = async () => { available = true }
  assert.equal((await rt.capabilityEndpoint('bot-capability', { botId: 'alice', name: notes, attached: true })).changed, true)
  available = false
  assert.equal((await rt.changeCapabilityAttachment('attach', { name: demo }, 'alice')).changed, true)
})

test('read-only group cannot mount a managed MCP granted for the same Bot in private', async t => {
  const { rt, alice, group, bots, demo, echo } = await setup(t)
  bots.alice.capabilities = [demo]
  bots.alice.packs = []
  await rt.ensureCapabilities('alice')
  await rt.ensureCapabilities('group')
  assert.ok(alice.tools.has(echo))
  assert.equal(group.tools.size, 0)
})

test('runtime smoke: grants stay with the recipient across group tasks, delegation and rollover', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-runtime-'))
  const host = new Context()
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await host.fiber.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const bots = Object.fromEntries(['chief', 'reader'].map(id => [id, {
    id, name: id, sessionId: id, createdAt: 1, capabilities: [], packs: [],
  }]))
  await writeFile(join(home, 'state.json'), JSON.stringify({ version: 1, bots, mainBotIds: ['chief'],
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, revision: 1 }))
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, pluginFetch: async () => { throw new Error('offline') } })
  const agents = new Map()
  await mountAgentLoopTestDependencies(host)
  await host.plugin(SkillRegistry).await()
  await host.inject({ skills: null, tools: null }, context => {
    for (const id of ['chief', 'reader', 'delegated', 'copy', 'next']) {
      const agent = { id, session: { id, cwd: home },
        lookup: name => host.skills.get(name, { scope: agent, cwd: home }) }
      agent.ctx = createScope(context, agent).ctx
      agents.set(id, agent)
    }
  }).await()
  rt.resolveAgent = async id => agents.get(id)
  await rt.load()
  const path = join(home, 'source')
  await mkdir(join(path, 'skills', 'notes'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
  }))
  await writeFile(join(path, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\nallowed-tools: Bash\n---\nScoped only')
  await mkdir(join(path, 'skills', 'notes', 'references'))
  await writeFile(join(path, 'skills', 'notes', 'references', 'guide.md'), 'Bundled guide')
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const { key, shortName: name } = record.components[0]
  const scope = { sourceId: record.sourceId, expectedGeneration: record.generation, component: key, botId: 'reader' }
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name, bot: 'reader' }, 'chief'), /grant/)
  const { managed: [live] } = await rt.pluginEndpoint('grant-managed', { ...scope, target: key })
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name }, 'chief'), /grant/)
  await rt.capabilityEndpoint('bot-capability', { name, botId: 'reader', attached: true, mode: 'catalog' })
  const lookup = id => agents.get(id).lookup(name)
  await rt.usePack('reader', name)
  assert.match((await lookup('reader')).content, /Scoped only/)
  const resource = 'managed_skill__' + name + '__read_resource'
  assert.ok(host.tools.schemas(agents.get('reader')).some(tool => tool.name === resource))
  assert.ok(!host.tools.schemas(agents.get('chief')).some(tool => tool.name === resource))
  rt.botOf('chief').packs = [name]
  rt.chatOwners.set('copy', 'chief')
  rt.taskOwners.set('copy', { botId: 'chief', taskId: 'other' })
  await assert.rejects(rt.usePack('copy', name), /grant/)
  assert.equal(await lookup('copy'), undefined)
  rt.chatOwners.set('delegated', 'reader')
  rt.taskOwners.set('delegated', { botId: 'reader', taskId: 'task', roomId: 'room' })
  rt.state.rooms.room = { id: 'room', permission: 'read-only', members: ['reader'] }
  await rt.usePack('delegated', name)
  assert.match((await lookup('delegated')).content, /Scoped only/)
  rt.chatOwners.delete('reader')
  rt.pastOwners.set('reader', { botId: 'reader' })
  rt.chatOwners.set('next', 'reader')
  rt.botOf('reader').sessionId = 'next'
  assert.equal(await lookup('reader'), undefined)
  await rt.usePack('next', name)
  assert.match((await lookup('next')).content, /Scoped only/)
  const disable = () => rt.pluginEndpoint('disable-managed', { sourceId: live.sourceId, expectedGeneration: live.generation })
  const check = rt.assertTeamWriteLease
  rt.assertTeamWriteLease = (lease, context) => {
    if (context === 'managed plugin installation') throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
    return check(lease, context)
  }
  await assert.rejects(disable(), /has not been saved/)
  rt.assertTeamWriteLease = check
  await rt.plugins.managed.refresh()
  assert.equal(await lookup('next'), undefined)
  assert.equal(await lookup('delegated'), undefined)
  await assert.rejects(rt.usePack('next', name), /grant/)
  await disable()
  assert.ok(!host.tools.schemas(agents.get('next')).some(tool => tool.name === resource))
  assert.equal(await lookup('next'), undefined)
  assert.equal(await lookup('delegated'), undefined)
})

test('a queued use_pack cannot outlive the generation captured before resolving its Agent', async t => {
  const { rt, alice, notes, revoke } = await setup(t)
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  rt.resolveAgent = async () => {
    entered.resolve()
    return release.promise
  }
  const pending = rt.usePack('alice', notes)
  await entered.promise
  await revoke('alice')
  release.resolve(alice)
  await assert.rejects(pending, /expired/)
  assert.equal(await alice.lookup(), undefined)
  assert.equal(rt.hasLoadedPacks('alice'), false)
})

test('withdrawal drops a late MCP response and unregisters while its operation is running', async t => {
  const entered = Promise.withResolvers(), release = Promise.withResolvers()
  const { rt, alice, echo, demo, revoke, calls } = await setup(t, {
    execute() { entered.resolve(); return release.promise },
  })
  await rt.usePack('alice', demo)
  const old = alice.tools.get(echo)
  const response = assert.rejects(old.execute({ message: 'late' }, { agent: alice }))
  await entered.promise
  const closing = revoke('alice')
  assert.equal(alice.tools.size, 0)
  release.resolve()
  await Promise.all([response, closing])
  await assert.rejects(old.execute({}, { agent: alice }))
  assert.equal(calls.length, 1)
})

test('live policy rejects private sharing, termination and missing Agent scope before dispatch', async t => {
  const hooks = {}
  const { rt, alice, bots, demo, echo, calls, notes, group } = await setup(t, hooks)
  bots.alice.private = true
  await rt.usePack('group', notes)
  assert.equal(await group.lookup(), undefined)
  await rt.usePack('alice', demo)
  assert.equal(alice.tools.size, 0)
  bots.alice.private = false
  await rt.usePack('alice', demo)
  const tool = alice.tools.get(echo)
  assert.ok(tool)
  hooks.terminated = true
  await assert.rejects(tool.execute({}, { agent: alice }))
  assert.deepEqual(calls, [])
  hooks.terminated = false
  group.ctx = rt.ctx
  await rt.usePack('group', notes)
  assert.equal(await group.lookup(), undefined)
})

test('large managed calls use the complete redacted snapshot or refuse oversized evidence', async t => {
  const { rt, alice, demo, echo, calls } = await setup(t)
  await rt.usePack('alice', demo)
  const cards = []
  const args = { token: 'fixture-hidden', message: 'x'.repeat(6000) + 'inspect this operation' + 'y'.repeat(6000),
    headers: { Authorization: 'fixture-hidden', 'X-API-Key': 'fixture-hidden', Cookie: 'fixture-hidden' },
    nested: [{ apiKey: 'fixture-hidden', note: 'known-value' }] }
  const original = structuredClone(args)
  rt.redactSecrets = text => text.replaceAll('known-value', '[secret]')
  rt.requestActionApproval = async (_, evidence) => {
    assert.doesNotMatch(JSON.stringify(evidence), /fixture-hidden|known-value/)
    cards.push(JSON.parse(evidence.managedArguments))
    if (cards.length === 1) return 'denied'
    args.message = 'changed during approval'
    args.nested[0].note = 'changed too'
    return 'allowed-once'
  }
  const tool = alice.tools.get(echo)
  await assert.rejects(tool.execute(args, { agent: alice }))
  assert.equal(calls.length, 0)
  await tool.execute(args, { agent: alice })
  assert.deepEqual(cards[0], cards[1])
  assert.deepEqual(cards[1], { token: '[secret]', message: original.message,
    headers: { Authorization: '[secret]', 'X-API-Key': '[secret]', Cookie: '[secret]' },
    nested: [{ apiKey: '[secret]', note: '[secret]' }] })
  assert.deepEqual(calls[0][1], original)
  await assert.rejects(tool.execute({ message: '界'.repeat(22000) }, { agent: alice }))
  assert.equal(cards.length, 2)
  assert.equal(calls.length, 1)
})

test('string group ownership enforces room read-only and private skill restrictions', async t => {
  const { rt, bots, group, demo, notes } = await setup(t)
  rt.groupOwners.set('group', 'room')
  await rt.usePack('group', demo)
  assert.equal(group.tools.size, 0)
  bots.alice.private = true
  await rt.usePack('group', notes)
  assert.equal(await group.lookup(), undefined)
})

test('a new part waits for the previous MCP process to release Bot data', async t => {
  const started = Promise.withResolvers(), finish = Promise.withResolvers()
  let launches = 0
  const { rt, alice, group, demo, echo } = await setup(t, {
    connected() { launches++ },
    close() { started.resolve(); return finish.promise },
  })
  await rt.usePack('alice', demo)
  const old = alice.tools.get(echo)
  rt.groupOwners.delete('group')
  rt.isBotSession = id => id !== 'alice'
  const replacement = rt.usePack('group', demo)
  try {
    await Promise.race([started.promise, replacement.then(() => assert.fail('started before release'))])
    assert.equal(launches, 1)
    await assert.rejects(old.execute({}, { agent: alice }))
  } finally { finish.resolve() }
  await replacement
  assert.equal(launches, 2)
  assert.ok(group.tools.has(echo))
})

test('inactive or failed unregister is consumed once and does not block other removers or reconnect', async t => {
  const removed = []
  const { rt, alice, demo, echo, closed, revoke } = await setup(t, {
    resources: true,
    async unregister(name) {
      removed.push(name)
      if (name === echo) throw Object.assign(new Error('inactive'), { code: 'INACTIVE_EFFECT' })
      throw new Error('already removed')
    },
  })
  await rt.usePack('alice', demo)
  const old = alice.tools.get(echo)
  await revoke('alice')
  assert.equal(alice.tools.size, 0)
  assert.equal(closed.length, 1)
  assert.deepEqual(removed.sort(), [echo, 'mcp__' + demo + '__list_resources'].sort())
  await assert.rejects(old.execute({}, { agent: alice }))
  await rt.ctx.dispose()
  assert.equal(removed.length, 2)
})

for (const conflict of [false, true]) test(`${conflict ? 'conflicted' : 'removed'} managed reference stays detachable without blocking other mounts`, async t => {
  const { rt, alice, bots, notes, demo, echo, invalidate } = await setup(t)
  rt.save = async () => {}
  rt.state.capabilities.items.kit = { kind: 'pack', name: 'kit', items: [notes, demo] }
  bots.alice.capabilities = [notes]
  bots.alice.packs = ['kit']
  bots.bob.packs = [notes]
  await rt.ensureCapabilities('alice')
  const old = alice.tools.get('managed_skill__' + notes + '__read_resource')
  assert.ok(old)
  await rt.usePack('alice', 'kit')
  const oldTool = alice.tools.get(echo)
  assert.ok(oldTool)
  alice.status = 'running'
  await invalidate(conflict)
  if (!conflict) await assert.rejects(oldTool.execute({}, { agent: alice }))
  await assert.rejects(old.execute({ path: 'references/guide.md' }, { agent: alice }))
  assert.equal(await alice.lookup(), undefined)
  assert.deepEqual([...rt.expandCapabilities([notes, 'kit'])], [demo])
  await rt.usePack('alice', 'kit')
  assert.ok(alice.tools.has(echo))
  assert.equal(rt.capabilitiesReady('alice'), true)
  await assert.rejects(rt.usePack('bob', notes))
  assert.equal((await rt.capabilityEndpoint('bot-capability', { botId: 'alice', name: notes, attached: false })).changed, true)
  assert.equal((await rt.changeCapabilityAttachment('detach', { name: notes }, 'bob')).changed, true)
  await assert.rejects(rt.changeCapabilityAttachment('attach', { name: notes }, 'alice'))
  assert.deepEqual(rt.state.capabilities.items.kit.items, [notes, demo])
  assert.throws(() => rt.expandCapabilities(['unknown-manual']), /No capability/)
})

for (const conflict of [false, true]) test(`all-unavailable catalog pack after ${conflict ? 'conflict' : 'removal'} is not an empty pack`, async t => {
  const { rt, alice, bob, bots, notes, demo, invalidate } = await setup(t)
  rt.save = async () => {}
  const pack = (name, items) => ({ name, items, kind: 'pack' })
  rt.state.capabilities.items = { lost: pack('lost', [notes]), empty: pack('empty', []), mixed: pack('mixed', [notes, demo]) }
  bots.alice.packs = ['lost', 'empty', 'mixed']
  bots.bob.packs = ['lost']
  const catalog = () => rt.ctx.sections.get('feature-packs').text({ agent: alice })
  assert.match(catalog(), /- lost:/)
  await rt.usePack('alice', 'lost')
  assert.equal(rt.loadedPacksOf('alice').has('lost'), true)
  alice.status = 'running'
  await invalidate(conflict)
  await assert.rejects(rt.usePack('bob', 'lost'), /unavailable/i)
  assert.equal(rt.hasLoadedPacks(bob.id), false)
  assert.equal(rt.hasLoadedPacks(alice.id), false)
  assert.equal(rt.loadedPackStatusesOf(alice.id).has('lost'), false)
  const view = rt.capabilityLibraryView()
  assert.deepEqual(view.filter(item => item.catalogUnavailable).map(item => item.name).sort(), ['lost', notes].sort())
  assert.doesNotMatch(catalog(), /- lost:/)
  assert.match(catalog(), /- mixed: Includes demo/)
  assert.match(catalog(), /- empty:/)
  assert.equal(await rt.usePack('alice', 'empty'), 'empty: ready (empty pack)')
  assert.equal(rt.loadedPackStatusesOf('alice').get('empty').state, 'ready')
  assert.equal((await rt.changeCapabilityAttachment('detach', { name: 'lost' }, 'alice')).changed, true)
  assert.deepEqual(rt.state.capabilities.items.lost.items, [notes])
})

test('live managed MCP subprocess is torn down on Bot privacy escalation or read-only downgrade', async t => {
  const { rt, alice, bots, demo, echo, closed, data } = await setup(t)
  bots.alice.capabilities = [demo]
  bots.alice.packs = []
  await rt.ensureCapabilities('alice')
  const tool = alice.tools.get(echo)
  assert.ok(tool)
  assert.equal(closed.length, 0)

  // Escalate Bot to private: capabilitiesStateSaved triggers reconcile and tears down the live mount.
  bots.alice.private = true
  rt.capabilitiesStateSaved()
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(alice.tools.has(echo), false)
  assert.deepEqual(closed, [data('alice')])
  await assert.rejects(tool.execute({ message: 'blocked' }, { agent: alice }))

  // Restore non-private, remount, then downgrade Bot to read-only.
  bots.alice.private = false
  rt.capabilitiesStateSaved()
  await rt.scheduleCapabilitiesReconcile()
  const remounted = alice.tools.get(echo)
  assert.ok(remounted)

  bots.alice.permission = 'read-only'
  rt.capabilitiesStateSaved()
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(alice.tools.has(echo), false)
  assert.deepEqual(closed, [data('alice'), data('alice')])
  await assert.rejects(remounted.execute({ message: 'blocked' }, { agent: alice }))
})

test('scripted managed Skill mounts on idle Full-access Bot and follows live standing policy', async t => {
  let openTurn = false
  let localAgent = false
  const { rt, alice, bots, notes } = await setup(t, { scripts: true })
  bots.alice.permission = 'danger-full-access'
  // Mirror DSH: default isFullAccessSession requires an open turn; requireTurn:false reflects standing policy.
  rt.isFullAccessSession = (_agent, { requireTurn = true } = {}) =>
    (openTurn || requireTurn === false) && !localAgent && bots.alice.permission === 'danger-full-access'
  bots.alice.capabilities = [notes]
  bots.alice.packs = []
  await rt.ensureCapabilities('alice')
  assert.ok(await alice.lookup(), 'scripted skill mounts as Always-on while the session has no open turn')
  assert.equal(rt.capabilityStatusesView().alice?.[notes]?.state, 'ready')

  openTurn = true
  await rt.scheduleCapabilitiesReconcile()
  openTurn = false
  await rt.scheduleCapabilitiesReconcile()
  assert.ok(await alice.lookup(), 'scripted skill survives turn/end reconcile without dropping into error')
  assert.equal(rt.capabilityStatusesView().alice?.[notes]?.state, 'ready')

  localAgent = true
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(await alice.lookup(), undefined, 'local-agent sessions never load script-enabled skills')
  localAgent = false
  await rt.scheduleCapabilitiesReconcile()
  assert.ok(await alice.lookup(), 'skill remounts once standing Full-access policy returns')

  bots.alice.permission = 'workspace-write'
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(await alice.lookup(), undefined, 'downgrading Bot permission blocks script-enabled skill')
})

test('cold-start catalog-only Bot awaits managed.ready, resolver errors fail closed, and pack edits keep existing unavailable children', async t => {
  const { rt, alice, bots, notes, demo, invalidate } = await setup(t)
  rt.save = async () => {}
  const catalog = () => rt.ctx.sections.get('feature-packs').text({ agent: alice })
  // 1. Cold-start catalog-only Bot (bot.packs non-empty, bot.capabilities empty) must await managed.ready().
  let readyCalls = 0
  rt.plugins.managed.ready = async () => { readyCalls += 1 }
  bots.alice.capabilities = []
  bots.alice.packs = [notes]
  await rt.ensureCapabilities('alice')
  assert.ok(readyCalls >= 1, 'ensureCapabilities must await managed.ready() for catalog-only Bots')
  assert.match(catalog(), new RegExp(`- ${notes}:`))

  // 2. Unrecognized permission preset throw in managedSession fails closed instead of crashing reconcile.
  bots.alice.capabilities = [demo]
  bots.alice.permission = 'removed-preset'
  const origGet = rt.ctx.get
  rt.ctx.get = key => (key === 'permissionPresets' ? { resolve: () => { throw new Error('unknown preset') } } : origGet?.call(rt.ctx, key))
  await rt.scheduleCapabilitiesReconcile()
  assert.equal(rt.capabilityStatusesView().alice?.[demo]?.state, 'error')
  assert.equal(alice.tools.size, 0)
  rt.ctx.get = origGet
  bots.alice.permission = undefined

  // 3. Editing a pack that already contains an unavailable managed child may retain it, but cannot add a new unavailable child.
  await rt.capabilityEndpoint('capability-save', { kind: 'pack', name: 'kept', description: 'v1', items: [notes] })
  await invalidate(true)
  const saved = await rt.capabilityEndpoint('capability-save', { kind: 'pack', name: 'kept', description: 'v2', items: [notes] })
  assert.equal(saved.description, 'v2')
  assert.deepEqual(saved.items, [notes])
  await assert.rejects(
    rt.capabilityEndpoint('capability-save', { kind: 'pack', name: 'fresh-bad', description: 'bad', items: [notes] }),
    /Packs can include only saved MCP servers and skills/,
  )
})
