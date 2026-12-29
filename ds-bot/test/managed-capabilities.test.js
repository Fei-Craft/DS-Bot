import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { install as installPermissions } from '../src/host/permissions.js'
import { createRuntime } from '../index.js'
import { expandCapabilityNames, install } from '../src/host/capabilities.js'
import { addManagedCapabilities } from '../src/host/plugins/managed-mount.js'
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
      ctx.tools.register({
        name: 'mcp__' + config.serverName + '__echo', description: 'Echo', parameters: { type: 'object' },
        async execute(args, exec) {
          calls.push([data, args])
          await hooks.execute?.(args, exec)
          return { content: [{ type: 'text', text: args.message }] }
        },
      })
      if (hooks.resources) {
        ctx.tools.register({ name: 'mcp__' + config.serverName + '__list_resources', parameters: {}, execute() { assert.fail('Unauthorized tool should not be registered') } })
        ctx.tools.register({ name: 'mcp__' + config.serverName + '__read_resource', parameters: {}, execute() { assert.fail('Unauthorized tool should not be registered') } })
        ctx.mcpResources.register(config.serverName, { request: query => query })
      }
      hooks.start?.(ctx, config)
      ctx.effect(() => async () => {
        await new Promise(resolve => setImmediate(resolve))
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
  if (hooks.scripts) {
    await mkdir(join(dir, 'scripts'))
    await writeFile(join(dir, 'scripts', 'run.js'), 'throw Error()')
  }
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  const exe = process.platform === 'win32' ? 'fixture-mcp.exe' : 'fixture-mcp'
  await writeFile(join(path, exe), '#!/bin/sh\n', { mode: 0o755 })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(dir, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nScoped instructions')
  await mkdir(join(dir, 'references'))
  await writeFile(join(dir, 'references', 'guide.md'), 'bundled guide body')
  for (const [rel, body] of Object.entries(hooks.extraSkillFiles ?? {})) {
    const file = join(dir, rel)
    await mkdir(join(file, '..'), { recursive: true })
    await writeFile(file, body)
  }
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { demo: { type: 'stdio', command: './' + exe, args: [] } } }))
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
    const summary = await describeManagedMcp(store, server.key, data, hooks.binding?.(id))
    for (const operation of ['connect', 'tools/list', 'tools/call:echo', ...(hooks.resources ? ['resources/list', 'resources/read:file:///ok'] : []), ...hooks.operations ?? []]) {
      grants.push({ ...summary, subject, generation, operation })
    }
  }
  const { sourceId } = record
  await store.setGrants({ sourceId, expectedGeneration: record.generation, grants })
  const listeners = new Set()
  let records, pending
  const managed = {
    store, resolveDataDirectory: dataDirectory, records: () => records, terminated: () => hooks.terminated === true,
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
        return () => tools.delete(tool.name)
      } } })
      agents[id] = { id, session: { id, cwd: home }, ctx: agentCtx, tools,
        lookup: () => host.skills.get(skill.shortName, { scope, cwd: home }) }
    }
  }).await()
  const rooms = { room: { id: 'room', permission: 'read-only', members: ['alice'], sessions: { alice: 'group' } } }
  const rt = {
    ctx, home, plugins: { managed }, state: { bots, rooms, capabilities: { items: {} } },
    groupOwners: new Map([['group', { roomId: 'room', botId: 'alice' }]]), taskOwners: new Map(),
    isBotSession: id => !!agents[id], selfOf: id => id === 'group' ? 'alice' : id, botOf: id => bots[id],
    roomOf: id => rooms[id], chatOf: id => id, groupSessionsOf: () => [], resolveAgent: async id => agents[id],
    readOnly: () => undefined, async load() {}, async loadSecrets() {}, warn: (...args) => t.diagnostic(args.join(' ')),
    requestActionApproval: async () => 'allowed-once',
    ...hooks.runtime,
  }
  install(rt)
  return { rt, ...agents, bots, calls, closed, revoke, data: id => dataDirectory(record, id),
    notes: skill.shortName, demo: server.shortName, echo: 'mcp__' + server.shortName + '__echo' }
}

test('script Skills mount before a turn and recheck live Full access on reads', async t => {
  const { rt, alice, bots, notes } = await setup(t, { scripts: true })
  const services = { agents: {}, permissionPresets: {
    current: () => bots.alice.permission, resolve: sandbox => ({ sandbox, approval: 'never' }),
  } }
  const get = rt.ctx.get.bind(rt.ctx)
  rt.ctx.get = key => services[key] ?? get(key)
  let turn
  services.agents.turnBoundaryOf = () => ({ openTurnStartSeq: turn })
  rt.chatOwners = new Map([['alice', 'alice']])
  bots.alice.permission = 'danger-full-access'
  installPermissions(rt)
  assert.equal(rt.isFullAccessSession(alice), false)
  await rt.usePack('alice', notes)
  assert.ok(!(await alice.lookup())?.content)
  turn = 1
  assert.match((await alice.lookup()).content, /Scoped instructions/)
  bots.alice.permission = 'read-only'
  assert.ok(!(await alice.lookup())?.content)
})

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
  for (const agent of [alice, bob]) {
    const expectedTools = agent.id === 'alice' ? [echo, 'managed_skill__' + notes + '__read_resource'].sort() : [echo]
    assert.deepEqual([...agent.tools.keys()].sort(), expectedTools)
    await agent.tools.get(echo).execute({ message: agent.id }, { agent })
  }
  assert.deepEqual(calls, [[data('alice'), { message: 'alice' }], [data('bob'), { message: 'bob' }]])
  await rt.ctx.dispose()
  assert.deepEqual(closed.sort(), [data('alice'), data('bob')].sort())
  assert.equal(await alice.lookup(), undefined)
  assert.equal(alice.tools.size + bob.tools.size, 0)
})

test('tool unregistrars that already disposed with INACTIVE_EFFECT do not poison managed cleanup', async t => {
  const { rt, alice, demo, echo, revoke } = await setup(t)
  await rt.usePack('alice', demo)
  assert.equal(alice.tools.has(echo), true)
  const register = alice.ctx.tools.register.bind(alice.ctx.tools)
  alice.ctx.tools.register = tool => {
    register(tool)
    return () => {
      alice.tools.delete(tool.name)
      throw Object.assign(new Error('scope is inactive'), { code: 'INACTIVE_EFFECT' })
    }
  }
  // Remount once with the failing remover installed, then revoke.
  await rt.usePack('alice', demo)
  await revoke('alice')
  assert.equal(alice.tools.size, 0)
})

test('managed skill exposes a session tool to read bundled reference resources', async t => {
  const { rt, alice, notes } = await setup(t)
  await rt.usePack('alice', notes)
  const resourceToolName = 'managed_skill__' + notes.replaceAll('-', '_') + '__read_resource'
  const resourceTool = alice.tools.get(resourceToolName)
  assert.ok(resourceTool, 'skill resource tool must be registered in the Bot session')
  assert.deepEqual(await resourceTool.execute({ path: 'references/guide.md' }, { agent: alice }), { text: 'bundled guide body' })
  assert.match((await alice.lookup()).resourceBase.description, new RegExp(resourceToolName))
  await assert.rejects(resourceTool.execute({ path: '../plugin.json' }, { agent: alice }))
})

test('managed MCP mount approves tools/list once and cards show redacted args and callId', async t => {
  const cards = []
  const { rt, alice, demo, echo, calls } = await setup(t, {
    runtime: { requestActionApproval: async (request, evidence) => { cards.push([request, evidence]); return 'allowed-once' } },
  })
  await rt.usePack('alice', demo)
  assert.deepEqual(cards.map(([, evidence]) => evidence.action), ['connect', 'tools/list'])
  const sampleSecret = ['fixture', 'arg', 'redaction', 'sample'].join('-')
  await alice.tools.get(echo).execute({ message: 'hi', token: sampleSecret }, { agent: alice, callId: 'call-args-1' })
  const [request, evidence] = cards.at(-1)
  assert.equal(request.callId, 'call-args-1')
  assert.equal(evidence.action, 'tools/call:echo')
  const shown = JSON.parse(evidence.managedArguments)
  assert.equal(shown.message, 'hi')
  assert.equal(shown.token, '[secret]')
  assert.equal(calls.at(-1)[1].token, sampleSecret)
})

test('conflict components become non-mountable placeholders that expand without throwing', () => {
  const managed = { records: () => [{ sourceId: 's1', packageId: 'kit', generation: 2, grants: [],
    components: [{ key: 'k1', shortName: 'notes', type: 'skill', id: 'notes', conflict: 'mcp:notes' }], tombstones: [] }] }
  const lib = addManagedCapabilities({ other: { kind: 'skill', name: 'other' } }, managed)
  assert.equal(lib.notes.managed.removed, true)
  assert.deepEqual([...expandCapabilityNames(['notes', 'other'], lib)], ['other'])
  assert.deepEqual([...expandCapabilityNames(['kit'], { ...lib, kit: { kind: 'pack', name: 'kit', items: ['notes'] } })], [])
})

test('resource wrappers ignore ungranted same-name tools but keep an authorized tool', async t => {
  const { rt, alice, demo } = await setup(t, {
    operations: ['resources/list', 'resources/read:file:///ok', 'tools/call:read_resource'],
    start(ctx, config) {
      for (const name of ['list_resources', 'read_resource']) {
        ctx.tools.register({ name: 'mcp__' + config.serverName + '__' + name, description: 'server tool',
          parameters: {}, execute: async () => 'server ' + name })
      }
      ctx.mcpResources.register(config.serverName, { request: async query => query.method })
    },
  })
  await rt.usePack('alice', demo)
  const prefix = 'mcp__' + demo + '__'
  assert.equal(await alice.tools.get(prefix + 'list_resources').execute({}, { agent: alice }), 'resources/list')
  assert.equal(await alice.tools.get(prefix + 'read_resource').execute({ uri: 'file:///ok' }, { agent: alice }), 'server read_resource')
})

test('managed credentials remount only the Bot using the changed binding', async t => {
  const secrets = new Map([['ALICE_KEY', 'fixture-1'], ['BOB_KEY', 'fixture-2'], ['UNUSED', 'fixture-3']])
  let changed
  const { rt, alice, bob, demo, echo, closed, data } = await setup(t, {
    binding: id => ({ kind: 'secret', id: id.toUpperCase() + '_KEY', field: 'MY_TOKEN', purpose: 'fixture' }),
    runtime: {
      canUseSecret: (name, botId) => name === botId.toUpperCase() + '_KEY',
      secretValue: name => secrets.get(name),
      onSecretsChanged: listener => { changed = listener },
    },
  })
  await rt.usePack('alice', demo)
  await rt.usePack('bob', demo)
  const first = alice.tools.get(echo)
  const other = bob.tools.get(echo)
  assert.ok(first && other)
  secrets.set('UNUSED', 'fixture-4')
  changed()
  await rt.ensureCapabilities('alice')
  assert.equal(alice.tools.get(echo), first)
  secrets.set('ALICE_KEY', 'fixture-5')
  changed()
  await rt.ensureCapabilities('alice')
  await rt.ensureCapabilities('bob')
  assert.ok(alice.tools.get(echo))
  assert.notEqual(alice.tools.get(echo), first)
  assert.equal(bob.tools.get(echo), other)
  assert.deepEqual(closed, [data('alice')])
  await assert.rejects(first.execute({}, { agent: alice }))
})

test('revoke during action approval blocks forwarding and keeps sibling Bot mounts live', async t => {
  const { rt, alice, bob, notes, demo, echo, revoke, calls, closed, data } = await setup(t)
  await rt.usePack('alice', notes)
  await rt.usePack('alice', demo)
  await rt.usePack('bob', demo)
  const old = alice.tools.get(echo)
  const previous = bob.tools.get(echo)
  await assert.rejects(async () => old.execute({}, { agent: bob }))
  const started = Promise.withResolvers(), approval = Promise.withResolvers()
  rt.requestActionApproval = async () => {
    started.resolve()
    return approval.promise
  }
  const denied = assert.rejects(async () => old.execute({ message: 'blocked' }, { agent: alice }))
  await Promise.race([started.promise, denied.then(() => assert.fail('Expected action approval'))])
  rt.requestActionApproval = async () => 'allowed-once'
  const committed = revoke('alice')
  approval.resolve('allowed-once')
  await Promise.all([denied, committed])
  assert.equal(await alice.lookup(), undefined)
  assert.equal(alice.tools.size, 0)
  await assert.rejects(async () => old.execute({}, { agent: alice }))
  // Revoking Alice must not tear down Bob's unaffected mount or close Bob's handle.
  assert.equal(bob.tools.get(echo), previous)
  assert.deepEqual(closed, [data('alice')])
  await previous.execute({ message: 'live' }, { agent: bob })
  assert.deepEqual(calls, [[data('bob'), { message: 'live' }]])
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

test('cancelling one managed call preserves the mount and other active calls', async t => {
  const entered = Promise.withResolvers(), sibling = Promise.withResolvers()
  const explicitlyCancelled = new AbortController()
  const { rt, alice, echo, demo, closed } = await setup(t, {
    execute(args, { signal }) {
      if (args.message === 'sibling') return sibling.promise.then(() => signal.throwIfAborted())
      if (args.message !== 'cancel') return
      entered.resolve()
      return new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
    },
  })
  await rt.usePack('alice', demo)
  const tool = alice.tools.get(echo)
  const pending = assert.rejects(tool.execute({ message: 'cancel' }, { agent: alice, signal: explicitlyCancelled.signal }))
  const other = tool.execute({ message: 'sibling' }, { agent: alice })
  await entered.promise
  explicitlyCancelled.abort()
  await pending
  sibling.resolve()
  assert.equal((await other).content[0].text, 'sibling')
  await assert.rejects(tool.execute({ message: 'never' }, { agent: alice, signal: explicitlyCancelled.signal }))
  assert.equal((await tool.execute({ message: 'next' }, { agent: alice })).content[0].text, 'next')
  assert.equal(alice.tools.get(echo), tool)
  assert.deepEqual(closed, [])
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
    rooms: { room: { id: 'room', permission: 'read-only', members: ['reader'], sessionId: 'room-chat', sessions: { reader: 'room-reader' } } },
    agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, revision: 1 }))
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, pluginFetch: async () => { throw new Error('offline') } })
  const agents = new Map()
  await host.plugin(SkillRegistry).await()
  await host.inject({ skills: null }, context => {
    for (const id of ['chief', 'reader', 'delegated', 'copy', 'next']) {
      const scope = {}
      agents.set(id, { id, session: { id, cwd: home }, ctx: createScope(context, scope).ctx,
        lookup: name => host.skills.get(name, { scope, cwd: home }) })
    }
  }).await()
  rt.resolveAgent = async id => agents.get(id)
  await rt.load()
  assert.deepEqual(rt.groupOwners.get('room-reader'), { botId: 'reader', roomId: 'room' })
  assert.equal(rt.roomOwners.get('room-chat'), 'room')
  const path = join(home, 'source')
  await mkdir(join(path, 'skills', 'notes'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
  }))
  await writeFile(join(path, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\nallowed-tools: Bash\n---\nScoped only')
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

test('unauthorized MCP list_resources/read_resource tools do not mask authorized resource helpers', async t => {
  const { rt, alice, demo } = await setup(t, { resources: true })
  await rt.usePack('alice', demo)
  const list = alice.tools.get('mcp__' + demo + '__list_resources')
  const read = alice.tools.get('mcp__' + demo + '__read_resource')
  assert.ok(list)
  assert.ok(read)
  assert.deepEqual(await list.execute({ cursor: 'c1' }, { agent: alice }), { method: 'resources/list', cursor: 'c1' })
  assert.deepEqual(await read.execute({ uri: 'file:///ok' }, { agent: alice }), { method: 'resources/read', uri: 'file:///ok' })
})

test('string group ownership enforces room read-only MCP and private skill restrictions', async t => {
  const { rt, bots, group, demo, notes } = await setup(t)
  rt.groupOwners.set('group', 'room')
  await rt.usePack('group', demo)
  assert.equal(group.tools.size, 0)
  bots.alice.private = true
  await rt.usePack('group', notes)
  assert.equal(await group.lookup(), undefined)
})

test('idle Full-access Bot mounts managed skill with scripts/ across idle gaps', async t => {
  let fullAccessStanding = true
  let inTurn = false
  const { rt, alice, notes } = await setup(t, {
    extraSkillFiles: { 'scripts/run.sh': '#!/bin/sh\necho hi\n' },
    runtime: {
      isFullAccessSession: (_agent, opts) => (fullAccessStanding && (opts?.requireTurn === false || opts?.mountingSkill === true || inTurn)),
    },
  })
  await rt.usePack('alice', notes)
  assert.equal(await alice.lookup(), undefined)
  inTurn = true
  assert.match((await alice.lookup()).content, /Scoped instructions/)
  // Standing policy revoking Full-access takes effect dynamically.
  fullAccessStanding = false
  assert.equal(await alice.lookup(), undefined)
})

test('addManagedCapabilities never leaks removed preset tombstones and botTemplateRoutes awaits rt.load()', async () => {
  const { addManagedCapabilities } = await import('../src/host/plugins/managed-mount.js')
  const { botTemplateRoutes, assertBotTemplate } = await import('../src/host/bot-templates.js')

  // 1. Preset tombstones must never appear in the Capability Library.
  const library = addManagedCapabilities({}, {
    records: () => [{
      sourceId: 's1',
      packageId: 'pkg',
      generation: 3,
      components: [],
      tombstones: [
        { key: 'k-preset', shortName: 'plugin-0123456789abcdef', type: 'preset', id: 'writer' },
        { key: 'k-skill', shortName: 'notes', type: 'skill', id: 'notes' },
      ],
    }],
  })
  assert.equal(Object.hasOwn(library, 'plugin-0123456789abcdef'), false, 'preset tombstone must not leak into Capability Library')
  assert.equal(library.notes?.kind, 'skill')
  assert.equal(library.notes?.managed?.removed, true)

  // 2. All three botTemplateRoutes handlers must call rt.load() before reading/mutating rt.state.
  let loads = 0
  let saves = 0
  let resolveOpts
  const fakeRt = {
    state: { prefs: {} },
    load: async () => { loads += 1; fakeRt.state.prefs = { defaultBotTemplate: 'k-preset' } },
    save: async () => { saves += 1 },
    botOf: () => undefined,
    plugins: { managed: { ready: async () => {}, records: () => [], pending: () => false, terminated: () => false } },
    resolveModel: async (ref, opts) => { resolveOpts = opts; return ref },
  }
  const routes = botTemplateRoutes(fakeRt)
  const listed = await routes['bot-templates'].handler({ remote: false })
  assert.equal(loads, 1)
  assert.equal(listed.defaultKey, 'k-preset')
  await assert.rejects(routes['preview-bot-template'].handler({ remote: false, body: { botId: 'missing', key: 'k-preset' } }), /Unknown Bot/)
  assert.equal(loads, 2)
  assert.equal(await routes['default-bot-template'].handler({ remote: false, body: { choice: null } }), true)
  assert.equal(loads, 3)
  assert.equal(saves, 1)
  assert.equal(fakeRt.state.prefs.defaultBotTemplate, undefined)

  // 3. assertBotTemplate reuses resolveComponent definitions/preview without double-hashing
  //    and passes { fresh: false, allowFailedProvider: true } to rt.resolveModel().
  const def = { title: 'Writer', role: 'Write', instructions: 'Be clear', model: 'test/model' }
  const record = { sourceId: 's1', packageId: 'pkg', generation: 1, fingerprint: 'fp-1', components: [{ key: 'k-preset', type: 'preset', id: 'writer' }] }
  fakeRt.plugins.managed = {
    ready: async () => {},
    records: () => [record],
    pending: () => false,
    terminated: () => false,
    store: {
      resolveComponent: async (_key, _sig, opts) => {
        assert.equal(opts?.collectDefinitions, true)
        return {
          directory: '/nonexistent-never-rehashed',
          component: record.components[0],
          revision: 'fp-1',
          generation: 1,
          preview: { fingerprint: 'fp-1' },
          definitions: new Map([['writer', def]]),
        }
      },
    },
  }
  await assertBotTemplate(fakeRt, { id: 'b1', botTemplate: { key: 'k-preset', model: 'test/model', requires: [] } })
  assert.equal(resolveOpts?.fresh, false)
  assert.equal(resolveOpts?.allowFailedProvider, true)
})
