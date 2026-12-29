import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { createRuntime } from '../index.js'
import { errorCode } from '../src/host/errors.js'
import { fakeContext } from './fake-ctx.js'

async function setup(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-lifecycle-'))
  const host = new Context()
  const calls = [], closed = []
  const entered = Promise.withResolvers(), response = Promise.withResolvers()
  const closing = Promise.withResolvers(), cleanup = Promise.withResolvers()
  const client = {
    name: 'fixture-mcp', Config: Object.assign(config => config, { '~standard': { validate: value => ({ value }) } }), inject: ['tools'],
    apply(ctx, config) {
      const origin = config.transport === 'stdio' ? config.env.PLUGIN_DATA : config.transport
      ctx.tools.register({
        name: 'mcp__' + config.serverName + '__echo', description: 'Echo', parameters: { type: 'object' },
        async execute({ message }) {
          calls.push([origin, message])
          if (message === 'late') {
            entered.resolve()
            await response.promise
          }
          return { content: [{ type: 'text', text: message }] }
        },
      })
      ctx.effect(() => async () => {
        closing.resolve()
        await cleanup.promise
        closed.push(origin)
      })
    },
  }
  const loader = { import: async () => ({ default: client }), unwrapExports: exports => exports.default }
  const ctx = fakeContext({ services: { loader, agents: new Map() } })
  t.after(async () => {
    response.resolve()
    cleanup.resolve()
    await ctx.dispose()
    await host.fiber.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const bots = Object.fromEntries(['alice', 'bob'].map(id => [id, {
    id, name: id, sessionId: id, createdAt: 1, capabilities: [], packs: [],
  }]))
  await writeFile(join(home, 'state.json'), JSON.stringify({ version: 1, bots, mainBotIds: ['alice'],
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, questions: {}, revision: 1 }))
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, pluginFetch: async () => { throw new Error('offline') } })
  const agents = {}
  await host.plugin(SkillRegistry).await()
  await host.inject({ skills: null }, context => {
    for (const id of Object.keys(bots)) {
      const scope = {}, tools = new Map()
      const agentCtx = createScope(context, scope).ctx.extend({ tools: { register(tool) {
        tools.set(tool.name, tool)
        return () => tools.delete(tool.name)
      } } })
      agents[id] = { id, session: { id, cwd: home }, ctx: agentCtx, tools,
        lookup: name => host.skills.get(name, { scope, cwd: home }) }
    }
  }).await()
  rt.resolveAgent = async id => agents[id]
  rt.requestActionApproval = async () => 'allowed-once'
  await rt.load()
  const path = join(home, 'source')
  const dir = join(path, 'skills', 'notes')
  await mkdir(dir, { recursive: true })
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  const url = 'https://example.org/rpc'
  const edit = text => writeFile(join(dir, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\n' + text)
  await edit('First edition')
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'hooks.json'), '{}')
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json', mcpServers: {
    local: { type: 'stdio', command: 'node', args: [] }, remote: { type: 'streamable-http', url },
    bad: { type: 'stdio', command: 'node', url },
  } }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  assert.ok(preview.diagnostics.includes('Skipped invalid MCP server (bad)'))
  assert.ok(preview.diagnostics.includes('Skipped unsupported hooks.json'))
  const { managed: [initial] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  assert.deepEqual(initial.components.map(c => c.id).sort(), ['local', 'notes', 'remote'])
  let record = initial
  const scope = () => ({ sourceId: initial.sourceId, expectedGeneration: record.generation })
  const component = id => record.components.find(c => c.id === id)
  async function grant(botId, id) {
    const { key, type, shortName } = component(id)
    const body = { ...scope(), botId, component: key }
    const { target } = await rt.pluginEndpoint('describe-managed', body)
    if (id === 'remote') assert.equal(target, url)
    const operations = type === 'mcp' ? ['tools/call:echo'] : []
    const result = await rt.pluginEndpoint('grant-managed', { ...body, target, operations })
    record = result.managed[0]
    await rt.capabilityEndpoint('bot-capability', { name: shortName, botId, attached: true, mode: 'catalog' })
  }
  const review = change => rt.pluginEndpoint('preview-change-managed', { ...scope(), change })
  async function apply(change, { token }, purgeData = false) {
    const result = await rt.pluginEndpoint(change, { ...scope(), token, purgeData })
    record = result.managed[0]
    assert.equal(record.sourceId, initial.sourceId)
    assert.deepEqual(record.components.flatMap(c => c.grants), [])
    return record
  }
  return { rt, ...agents, grant, review, apply, edit, initial, calls, closed, entered, response, closing, cleanup,
    data: id => rt.plugins.managed.dataDirectory(initial, id), name: id => component(id).shortName }
}

test('mixed package update drains both Bots and rejects old approvals, replies and handles across reinstall', async t => {
  const { rt, alice, bob, grant, review, apply, edit, initial, calls, closed, entered, response, closing, cleanup, data, name } = await setup(t)
  await grant('alice', 'notes')
  await grant('alice', 'local')
  await grant('bob', 'local')
  await grant('bob', 'remote')
  const notes = name('notes'), local = name('local'), remote = name('remote')
  const echo = 'mcp__' + local + '__echo'
  await rt.usePack('alice', notes)
  assert.match((await alice.lookup(notes)).content, /First edition/)
  assert.equal(await bob.lookup(notes), undefined)
  for (const agent of [alice, bob]) {
    await rt.usePack(agent.id, local)
    await agent.tools.get(echo).execute({ message: agent.id }, { agent })
  }
  await rt.usePack('bob', remote)
  const http = bob.tools.get('mcp__' + remote + '__echo')
  await http.execute({ message: 'http' }, { agent: bob })
  assert.deepEqual([...alice.tools.keys()].sort(), ['managed_skill__' + notes.replaceAll('-', '_') + '__read_resource', echo].sort())
  assert.notEqual(data('alice'), data('bob'))
  const keep = join(data('bob'), 'keep')
  await writeFile(keep, 'persistent')
  const old = alice.tools.get(echo)
  await assert.rejects(old.execute({}, { agent: bob }))
  await edit('Second edition')
  const update = await review('update-managed')
  assert.deepEqual(update.bots.sort(), ['alice', 'bob'])
  assert.deepEqual(update.dataBots.sort(), ['alice', 'bob'])
  assert.equal(update.before.fingerprint, initial.fingerprint)
  assert.notEqual(update.after.fingerprint, initial.fingerprint)
  const late = assert.rejects(http.execute({ message: 'late' }, { agent: bob }))
  await Promise.race([entered.promise, late.then(() => assert.fail('Expected MCP dispatch'))])
  const asked = Promise.withResolvers(), approval = Promise.withResolvers()
  rt.requestActionApproval = async () => { asked.resolve(); return approval.promise }
  const pending = assert.rejects(old.execute({ message: 'blocked' }, { agent: alice }))
  await Promise.race([asked.promise, pending.then(() => assert.fail('Expected action approval'))])
  rt.requestActionApproval = async () => 'allowed-once'
  const changed = apply('update-managed', update)
  await Promise.race([closing.promise, changed.then(() => assert.fail('Update skipped cleanup'))])
  approval.resolve('allowed-once')
  response.resolve()
  assert.equal(alice.tools.size + bob.tools.size, 0)
  cleanup.resolve()
  const [updated] = await Promise.all([changed, late, pending])
  assert.deepEqual(closed.sort(), [data('alice'), data('bob'), 'streamable-http'].sort())
  assert.deepEqual(calls, [[data('alice'), 'alice'], [data('bob'), 'bob'], ['streamable-http', 'http'], ['streamable-http', 'late']])
  assert.notEqual(updated.fingerprint, initial.fingerprint)
  assert.equal(await alice.lookup(notes), undefined)
  await assert.rejects(rt.usePack('alice', notes))
  await grant('alice', 'notes')
  await grant('alice', 'local')
  await rt.usePack('alice', notes)
  assert.match((await alice.lookup(notes)).content, /Second edition/)
  await rt.usePack('alice', local)
  const current = alice.tools.get(echo)
  await current.execute({ message: 'updated' }, { agent: alice })
  await assert.rejects(old.execute({}, { agent: alice }))
  const removed = await apply('uninstall-managed', await review('uninstall-managed'))
  assert.equal(removed.removed, true)
  assert.equal(await alice.lookup(notes), undefined)
  assert.equal(alice.tools.size, 0)
  assert.equal(await readFile(keep, 'utf8'), 'persistent')
  const stale = { name: local, botId: 'alice' }
  await rt.capabilityEndpoint('capability-save', {
    name: 'unrelated', kind: 'skill', description: 'Still available', content: 'Independent instructions',
  })
  rt.state.capabilities.items.mixed = { kind: 'pack', name: 'mixed', items: [local, 'unrelated'] }
  rt.state.bots.alice.capabilities = [local, 'mixed']
  assert.deepEqual([...rt.expandCapabilities(rt.state.bots.alice.capabilities)], ['unrelated'])
  await rt.ensureCapabilities('alice')
  assert.equal(rt.capabilityStatusesView().alice.mixed?.state, 'ready')
  await assert.rejects(rt.capabilityEndpoint('bot-capability', { ...stale, attached: true }), /no longer installed/)
  await rt.capabilityEndpoint('bot-capability', { ...stale, attached: false })
  assert.ok(!rt.state.bots.alice.capabilities.includes(local))
  rt.state.bots.alice.capabilities = []
  const restore = await review('restore-managed')
  assert.deepEqual(restore.matches.sort(), [notes, local, remote].sort())
  const restored = await apply('restore-managed', restore)
  assert.equal(restored.removed, false)
  assert.equal(restored.fingerprint, updated.fingerprint)
  assert.ok(restored.generation > removed.generation)
  await assert.rejects(rt.usePack('alice', local))
  await grant('alice', 'local')
  await rt.usePack('alice', local)
  await assert.rejects(current.execute({}, { agent: alice }))
  await alice.tools.get(echo).execute({ message: 'restored' }, { agent: alice })
  assert.deepEqual(calls.at(-1), [data('alice'), 'restored'])
  assert.equal(bob.tools.size, 0)
  await apply('uninstall-managed', await review('uninstall-managed'), true)
  await assert.rejects(readFile(keep), { code: 'ENOENT' })
})

test('replacing the source after update preview cannot install unreviewed content', async t => {
  const { rt, alice, grant, review, apply, edit, initial, name } = await setup(t)
  await grant('alice', 'notes')
  await rt.usePack('alice', name('notes'))
  await edit('Reviewed')
  const update = await review('update-managed')
  await edit('Replacement')
  await assert.rejects(apply('update-managed', update), { code: 'bot/refused' })
  const [saved] = await rt.plugins.managed.store.list()
  assert.equal(saved.fingerprint, initial.fingerprint)
  assert.ok(saved.generation > initial.generation + 1)
  assert.equal(saved.grants.length, 1)
  assert.equal(saved.grants[0].generation, saved.generation)
  await rt.usePack('alice', name('notes'))
  assert.match((await alice.lookup(name('notes'))).content, /First edition/)
})

test('revocation during a failed switch survives rollback while the other Bot keeps its own grant', async t => {
  const { rt, grant, review, edit, initial } = await setup(t)
  await grant('alice', 'notes')
  await grant('bob', 'notes')
  const managed = rt.plugins.managed
  const [record] = managed.records()
  const component = record.components.find(c => c.id === 'notes').key
  const scope = { sourceId: initial.sourceId, expectedGeneration: record.generation }
  await edit('Candidate')
  const { token } = await review('update-managed')
  const drain = Promise.withResolvers()
  const unsubscribe = managed.subscribe(() => drain.promise)
  const update = assert.rejects(rt.pluginEndpoint('update-managed', { ...scope, token }), { code: 'bot/refused' })
  assert.equal(managed.enabled(record, component, 'alice'), false)
  const revocation = rt.pluginEndpoint('revoke-managed', { ...scope, component, botId: 'alice' })
  await edit('Unreviewed replacement')
  unsubscribe()
  drain.resolve()
  await update
  await revocation
  const [saved] = await managed.store.list()
  assert.equal(saved.fingerprint, initial.fingerprint)
  assert.equal(managed.enabled(saved, component, 'alice'), false)
  assert.equal(managed.enabled(saved, component, 'bob'), true)
  assert.equal(managed.enabled(record, component, 'bob'), false)
  await assert.rejects(rt.pluginEndpoint('update-managed', { ...scope, token }))
})

test('failed cleanup keeps grants blocked, then local retry and a new review allow uninstall', async t => {
  const { rt, grant, review, initial } = await setup(t)
  await grant('alice', 'notes')
  const managed = rt.plugins.managed
  const scope = () => ({ sourceId: initial.sourceId, expectedGeneration: managed.records()[0].generation })
  const { token } = await review('uninstall-managed')
  for (const action of ['preview-change', 'update', 'uninstall', 'restore', 'retry-cleanup']) {
    const result = await rt.channelCall('plugins-' + action + '-managed', { ...scope(), token }, undefined, true)
    assert.equal(result.error.code, 'bot/refused')
  }
  await assert.rejects(rt.pluginEndpoint('update-managed', { ...scope(), token }))
  const unsubscribe = managed.subscribe(() => { throw new Error('busy') })
  await assert.rejects(rt.pluginEndpoint('uninstall-managed', { ...scope(), token }))
  unsubscribe()
  const [blocked] = await managed.store.list()
  assert.ok(blocked.pendingCleanup)
  assert.deepEqual(blocked.grants, [])
  const { managed: [clean] } = await rt.pluginEndpoint('retry-cleanup-managed', scope())
  assert.equal(clean.pendingCleanup, false)
  await assert.rejects(rt.pluginEndpoint('uninstall-managed', { ...scope(), token }))
  const fresh = await rt.pluginEndpoint('preview-change-managed', { ...scope(), change: 'uninstall-managed' })
  const removal = rt.pluginEndpoint('uninstall-managed', { ...scope(), token: fresh.token })
  const disable = rt.pluginEndpoint('disable-managed', scope())
  await removal
  await disable
  assert.equal(managed.pending(initial.sourceId), false)
  assert.equal(managed.records()[0].removed, true)
})

test('ELOCKLOST classifies as bot/read-only and sibling Bot grants/revokes keep unaffected mounts alive', async t => {
  assert.equal(errorCode(Object.assign(new Error('lost lock'), { code: 'ELOCKLOST' })), 'bot/read-only')
  const { rt, alice, grant, initial, closed, name } = await setup(t)
  await grant('alice', 'local')
  await grant('bob', 'local')
  const local = name('local')
  const echo = 'mcp__' + local + '__echo'
  await rt.usePack('alice', local)
  assert.equal(alice.tools.has(echo), true)
  const beforeClosed = closed.length

  // Revoking Bob's grant on the same package bumps generation but must NOT tear down Alice's mount.
  const record = rt.plugins.managed.records()[0]
  const component = record.components.find(c => c.id === 'local').key
  const afterRevoke = await rt.pluginEndpoint('revoke-managed', {
    sourceId: initial.sourceId, expectedGeneration: record.generation, component, botId: 'bob',
  })
  assert.equal(closed.length, beforeClosed, 'revoking Bob must not close Alice mount')
  assert.equal(alice.tools.has(echo), true)
  await alice.tools.get(echo).execute({ message: 'still-live' }, { agent: alice })

  // Granting Bob another component in the same package also keeps Alice's live mount intact.
  const notesComp = afterRevoke.managed[0].components.find(c => c.id === 'notes').key
  await rt.pluginEndpoint('grant-managed', {
    sourceId: initial.sourceId, expectedGeneration: afterRevoke.managed[0].generation,
    component: notesComp, botId: 'bob', target: notesComp,
  })
  assert.equal(closed.length, beforeClosed, 'granting Bob notes must not close Alice local mount')
  await alice.tools.get(echo).execute({ message: 'after-sibling-grant' }, { agent: alice })
})

test('list_capabilities omits packs whose managed members are all uninstalled from use_pack catalog while keeping empty packs', async t => {
  const { rt, alice, grant, review, apply, name } = await setup(t)
  await grant('alice', 'notes')
  const notes = name('notes')
  await rt.capabilityEndpoint('capability-save', { name: 'notes-pack', kind: 'pack', description: 'Managed notes pack', items: [notes] })
  await rt.capabilityEndpoint('capability-save', { name: 'empty-pack', kind: 'pack', description: 'Intentionally empty pack', items: [] })
  await rt.capabilityEndpoint('bot-capability', { name: 'notes-pack', botId: 'alice', attached: true, mode: 'catalog' })
  await rt.capabilityEndpoint('bot-capability', { name: 'empty-pack', botId: 'alice', attached: true, mode: 'catalog' })

  const listTool = rt.teamTools.find(def => def.name === 'list_capabilities')
  assert.ok(listTool)
  const before = await listTool.execute({ bot: 'alice' }, { agent: alice })
  assert.match(before, /In catalog \(use_pack\):[\s\S]*- notes-pack/)
  assert.match(before, /In catalog \(use_pack\):[\s\S]*- empty-pack/)

  await apply('uninstall-managed', await review('uninstall-managed'))
  const after = await listTool.execute({ bot: 'alice' }, { agent: alice })
  const catalogSection = after.split('Unavailable in catalog (detach or restore):')[0]
  assert.doesNotMatch(catalogSection, /- notes-pack/, 'uninstalled managed pack must not be advertised under use_pack')
  assert.match(catalogSection, /In catalog \(use_pack\):[\s\S]*- empty-pack/, 'intentionally empty pack stays callable')
  assert.match(after, /Unavailable in catalog \(detach or restore\):[\s\S]*- notes-pack/, 'unavailable pack remains visible for detach/restore')
})

test('managed-grants runs resume on read-only takeover, notifies on uncontended resume revocation, aligns view conflicts, and refreshes published first installs', async t => {
  const { createManagedGrants } = await import('../src/host/plugins/managed-grants.js')
  let readOnlyReason = 'another window owns lock'
  let lease = { epoch: 1, serial: 1, access: 'read-write' }
  let resumed = 0
  const notified = []
  let disk = [{
    sourceId: 'src-1', sourcePath: '/pkg', packageId: 'pkg', version: '1', fingerprint: 'fp-1', generation: 1,
    components: [{ key: 'k1', type: 'skill', id: 'raw-foo', shortName: 'pkg-deadbeef', conflict: null }],
    tombstones: [], dataBots: [], grants: [{ component: 'k1', subject: { kind: 'bot', id: 'alice' }, operation: 'skill.read', generation: 1 }],
  }]
  const store = {
    list: async () => structuredClone(disk),
    resume: async () => {
      resumed += 1
      disk = [{ ...disk[0], generation: 2, grants: [] }]
      return structuredClone(disk)
    },
    install: async () => {
      disk = [...disk, {
        sourceId: 'src-2', sourcePath: '/pkg2', packageId: 'pkg2', version: '1', fingerprint: 'fp-2', generation: 1,
        components: [{ key: 'k2', type: 'skill', id: 'other', shortName: 'other', conflict: null }],
        tombstones: [], dataBots: [], grants: [],
      }]
      throw Object.assign(new Error('post-rename syncDir failed'), { published: true })
    },
    resolveComponent: async () => ({ component: disk[0].components[0], revision: disk[0].fingerprint, generation: disk[0].generation }),
  }
  const rt = {
    readOnly: () => readOnlyReason,
    teamWriteLease: () => lease,
    assertTeamWriteLease() {},
    botOf: id => ({ id }),
    load: async () => {},
  }
  const occupied = () => [{ id: 'raw-foo', owner: 'manual' }]
  const g = createManagedGrants(rt, () => store, { load: async () => {}, evaluate: () => false }, occupied)
  t.after(g.dispose)
  g.managed.subscribe(id => { notified.push(id) })

  // 1. Read-only startup reads list() without resume(), and view() checks shortName (not raw id) matching resolveComponent().
  // Also verify calling managed.ready() / refresh() from inside a change listener never deadlocks on `loading`.
  let reentrantDone = false
  const offReentrant = g.managed.subscribe(async () => {
    await g.managed.ready()
    await g.managed.refresh()
    reentrantDone = true
  })
  await g.managed.refresh()
  offReentrant()
  assert.equal(reentrantDone, true, 'subscriber calling managed.ready()/refresh() during read-only refresh must not deadlock')
  assert.equal(resumed, 0)
  assert.equal(g.view()[0].components[0].conflict, null, 'view() must align with resolveComponent() on hashed shortName')

  // 2. Takeover to writable triggers resume() via endpoint() even though hasRead is already true, and notifies subscribers on uncontended revocation!
  readOnlyReason = undefined
  await assert.rejects(g.endpoint('describe-managed', { sourceId: 'src-1', expectedGeneration: 1, component: 'k1', botId: 'alice' }), /Stale or pending/)
  assert.equal(resumed, 1, 'endpoint() must run write-lease resume() on read-only -> writable takeover')
  assert.ok(notified.includes('src-1'), 'uncontended readRecords() must notify subscribers when resume() revokes grants')
  assert.equal(g.managed.records()[0].generation, 2)

  // 3. First-install post-rename syncDir error with failure.published refreshes in-memory records from disk.
  await assert.rejects(g.install({ path: '/pkg2' }, lease), /post-rename syncDir failed/)
  assert.equal(g.managed.records().some(r => r.sourceId === 'src-2'), true, 'published first install must sync into records')
})

test('in-flight read-only refresh coalescing runs writable resume on lease takeover and install() fails closed when post-publish list() fails', async t => {
  const { createManagedGrants } = await import('../src/host/plugins/managed-grants.js')
  let readOnlyReason = 'another window owns lock'
  let lease = { epoch: 2, serial: 1, access: 'read-write' }
  let resumed = 0
  let listGate = Promise.withResolvers()
  let failList = false
  let disk = [{
    sourceId: 'src-a', sourcePath: '/pkg-a', packageId: 'pkg-a', version: '1', fingerprint: 'fp-1', generation: 1,
    components: [{ key: 'ka', type: 'skill', id: 'demo', shortName: 'demo', conflict: null }],
    tombstones: [], dataBots: [], grants: [{ component: 'ka', subject: { kind: 'bot', id: 'alice' }, operation: 'skill.read', generation: 1 }],
    transition: { kind: 'update' },
  }]
  const store = {
    list: async () => {
      if (failList) throw new Error('disk unreadable')
      if (listGate) { const gate = listGate; listGate = null; await gate.promise }
      return structuredClone(disk)
    },
    resume: async () => {
      resumed += 1
      disk = [{ ...disk[0], generation: 2, transition: undefined, grants: [{ ...disk[0].grants[0], generation: 2 }] }]
      return structuredClone(disk)
    },
    install: async () => {
      throw Object.assign(new Error('syncDir failed after rename'), { published: true })
    },
  }
  const rt = {
    readOnly: () => readOnlyReason,
    teamWriteLease: () => lease,
    assertTeamWriteLease() {},
    botOf: id => ({ id }),
  }
  const g = createManagedGrants(rt, () => store, { load: async () => {}, evaluate: () => false }, () => [])
  t.after(g.dispose)

  // Start read-only refresh; while list() is in flight, acquire the write lease and call refresh() again.
  const firstRefresh = g.managed.refresh()
  readOnlyReason = undefined
  const takeoverRefresh = g.managed.refresh()
  assert.equal(g.managed.enabled(disk[0], 'ka', 'alice'), false, 'enabled() fails closed before write-lease resume completes')
  listGate.resolve()
  await Promise.all([firstRefresh, takeoverRefresh])
  assert.equal(resumed, 1, 'writable refresh arriving during read-only refresh must chain store.resume()')
  assert.equal(g.managed.records()[0].generation, 2)
  assert.equal(g.managed.enabled(g.managed.records()[0], 'ka', 'alice'), true)

  // view() reports pending reason when record.transition is set even without pendingCleanup.
  const gTrans = createManagedGrants(
    { readOnly: () => 'ro', teamWriteLease: () => lease, botOf: id => ({ id }) },
    () => ({ list: async () => [{ ...disk[0], transition: { kind: 'update' }, pendingCleanup: undefined }] }),
    { load: async () => {}, evaluate: () => false },
    () => [],
  )
  t.after(gTrans.dispose)
  await gTrans.managed.refresh()
  assert.equal(gTrans.view()[0].components[0].reason, 'pending', 'record.transition sets component reason to pending')

  // Known sourceId install() throwing with failure.published when store.list() fails must fail closed in memory.
  failList = true
  await assert.rejects(g.install({ sourceId: 'src-a', path: '/pkg-a', expectedGeneration: 2 }, lease), /syncDir failed after rename/)
  const after = g.managed.records().find(r => r.sourceId === 'src-a')
  assert.deepEqual(after.grants, [], 'post-publish list() failure must clear in-memory grants')
  assert.equal(after.pendingCleanup, true, 'post-publish list() failure must mark record pendingCleanup')
  assert.equal(g.managed.enabled(after, 'ka', 'alice'), false)
})
