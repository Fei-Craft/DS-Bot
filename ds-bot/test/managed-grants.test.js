import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, stat, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createManagedGrants } from '../src/host/plugins/managed-grants.js'
import { fakeContext } from './fake-ctx.js'

test('only a local review of the exact managed target grants operations to a single Bot', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-grants-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  rt.state.bots.reader = { id: 'reader' }
  rt.state.bots.other = { id: 'other' }
  const path = join(home, 'source')
  await mkdir(path)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  const url = 'https://example.org/rpc'
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { demo: { type: 'streamable-http', url } } }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const component = record.components[0].key
  const body = { sourceId: record.sourceId, expectedGeneration: record.generation, component, botId: 'reader' }
  for (const action of ['describe', 'grant', 'revoke', 'disable']) {
    const result = await rt.channelCall('plugins-' + action + '-managed', body, undefined, true)
    assert.equal(result.error.code, 'bot/refused')
  }
  const summary = await rt.pluginEndpoint('describe-managed', body)
  assert.deepEqual(summary, { target: url, purpose: 'anonymous' })
  await assert.rejects(rt.pluginEndpoint('grant-managed', { ...body, target: 'other' }))
  await assert.rejects(rt.pluginEndpoint('grant-managed', { ...body, target: url, operations: ['tools/call:*'] }))
  const operations = ['tools/call:echo', 'resources/list', 'resources/read:file:///ok']
  const { managed: [first] } = await rt.pluginEndpoint('grant-managed', { ...body, target: url, operations })
  assert.deepEqual(first.components[0].grants, [{ botId: 'reader', operations: ['connect', 'tools/list', ...operations] }])
  const managed = rt.plugins.managed
  assert.equal(managed.enabled(first, component, 'other'), false)
  await assert.rejects(rt.pluginEndpoint('disable-managed', body))
  assert.equal(managed.enabled(first, component, 'reader'), true)
  const { managed: [both] } = await rt.pluginEndpoint('grant-managed', { ...body, target: url,
    expectedGeneration: first.generation, botId: 'other' })
  const readerDir = managed.dataDirectory(both, 'reader')
  const otherDir = managed.dataDirectory(both, 'other')
  await writeFile(join(otherDir, 'keep'), 'persistent')
  const revoke = rt.pluginEndpoint('revoke-managed', { ...body, expectedGeneration: both.generation })
  assert.equal(managed.enabled(both, component, 'reader'), false)
  assert.equal(managed.enabled(both, component, 'other'), true)
  const { managed: [remaining] } = await revoke
  await assert.rejects(stat(readerDir), { code: 'ENOENT' })
  assert.equal(managed.enabled(remaining, component, 'other'), true)
  await rt.pluginEndpoint('disable-managed', { sourceId: record.sourceId, expectedGeneration: remaining.generation })
  assert.ok((await stat(join(otherDir, 'keep'))).isFile())
  assert.deepEqual((await managed.store.list())[0].grants, [])
})

test('a revoke blocks during a grant write and retains the newly granted other Bot', async t => {
  const item = { key: 'key', type: 'skill' }
  const record = { sourceId: 'source', generation: 1, fingerprint: 'rev', components: [item],
    grants: [{ component: 'key', subject: { kind: 'bot', id: 'reader' } }] }
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  const store = { list: async () => [record], resolveComponent: async () => ({ revision: 'rev', generation: 1 }),
    async setGrants({ expectedGeneration, grants }) {
      entered.resolve()
      await release.promise
      return { ...record, generation: expectedGeneration + 1, grants }
    } }
  const rt = { ctx: { effect: setup => t.after(setup()) }, readOnly() {}, botOf: id => ({ id }),
    teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const body = { sourceId: 'source', expectedGeneration: 1, component: 'key' }
  const grant = endpoint('grant-managed', { ...body, botId: 'other', target: 'key' })
  await entered.promise
  managed.subscribe(() => cleanup.promise)
  const revoke = endpoint('revoke-managed', { ...body, botId: 'reader' })
  assert.equal(managed.enabled(record, 'key', 'reader'), false)
  release.resolve()
  await grant
  cleanup.resolve()
  const { managed: [result] } = await revoke
  assert.equal(result.generation, 3)
  assert.deepEqual(result.components[0].grants, [{ botId: 'other', operations: ['skill.read'] }])
})

test('failed persistence keeps the Bot blocked until the original denial is retried', async t => {
  const record = { sourceId: 'source', generation: 1, components: [{ key: 'key' }],
    grants: [{ component: 'key', subject: { kind: 'bot', id: 'reader' } }] }
  let fail = true
  const store = { list: async () => [record], async setGrants({ grants }) {
    if (fail) throw new Error('disk full')
    return { ...record, generation: 2, grants }
  } }
  const rt = { ctx: { effect: setup => t.after(setup()) }, readOnly() {}, botOf: id => ({ id }),
    teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const events = []
  const done = Promise.withResolvers()
  managed.subscribe(sourceId => {
    events.push([sourceId, managed.enabled(record, 'key', 'reader')])
    if (managed.records()[0].generation === 2) done.resolve()
  })
  assert.equal(managed.enabled(record, 'key', 'reader'), true)
  const result = endpoint('revoke-managed', { sourceId: 'source', expectedGeneration: 1, component: 'key', botId: 'reader' })
  assert.deepEqual(events, [['source', false]])
  await assert.rejects(result, { code: 'bot/refused' })
  await managed.refresh()
  assert.equal(managed.enabled(record, 'key', 'reader'), false)
  fail = false
  const timer = setTimeout(() => done.reject(new Error('retry timed out')), 5000)
  t.after(() => clearTimeout(timer))
  await done.promise
  assert.deepEqual(managed.records()[0].grants, [])
})
