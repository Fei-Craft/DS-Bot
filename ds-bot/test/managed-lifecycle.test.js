import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { createScope } from '@deepseek-ai/dsh-scope'
import { SkillRegistry } from '@deepseek-ai/dsh-skill'
import { createRuntime } from '../index.js'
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
        name: 'mcp__managed__echo', description: 'Echo', parameters: { type: 'object' },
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
  assert.equal(alice.tools.size, 1)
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

test('a template-only package restores its stable key and never grants execution', async t => {
  const { rt } = await setup(t)
  const path = join(rt.home, 'templates')
  const preset = 'com.github.fei-craft.ds-bot/presets/reviewer.json'
  await mkdir(join(path, 'com.github.fei-craft.ds-bot', 'presets'), { recursive: true })
  await writeFile(join(path, preset), JSON.stringify({ role: 'Reviewer' }))
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json',
    name: 'templates', extensions: { 'com.github.fei-craft.ds-bot': { presets: [preset] } },
  }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  assert.deepEqual(preview.components, [{ type: 'preset', id: 'reviewer', dependencies: [] }])
  let { managed } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  let record = managed.find(r => r.packageId === 'templates')
  const [{ key, shortName }] = record.components
  const scope = () => ({ sourceId: record.sourceId, expectedGeneration: record.generation })
  const store = rt.plugins.managed.store
  assert.equal((await store.resolveComponent(key)).component.key, key)
  for (const action of ['grant-managed', 'describe-managed', 'revoke-managed']) {
    await assert.rejects(rt.pluginEndpoint(action, { ...scope(), component: key, botId: 'alice' }), { code: 'bot/refused' })
  }
  await assert.rejects(rt.usePack('alice', shortName))
  rt.botOf('alice').botTemplate = { key }
  for (const action of ['uninstall-managed', 'restore-managed']) {
    const { token, bots } = await rt.pluginEndpoint('preview-change-managed', { ...scope(), change: action })
    assert.deepEqual(bots, ['alice'])
    ;({ managed } = await rt.pluginEndpoint(action, { ...scope(), token }))
    record = managed.find(r => r.packageId === 'templates')
    if (action === 'uninstall-managed') {
      assert.equal(await store.resolveComponent(key), null)
      assert.equal(record.tombstones[0].key, key)
    } else {
      assert.equal((await store.resolveComponent(key)).component.key, key)
      assert.deepEqual(record.components[0].grants, [])
    }
  }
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
