import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, rename, stat, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createManagedGrants } from '../src/host/plugins/managed-grants.js'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'
import { fakeContext } from './fake-ctx.js'

const skillGrant = (id, component, revision, generation) => ({
  subject: { kind: 'bot', id }, component, revision, generation,
  operation: 'skill.read', target: component, purpose: 'skill.read',
})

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
  await assert.rejects(rt.pluginEndpoint('describe-managed', { ...body, operations: ['tools/call:admin.reset'] }))
  await assert.rejects(rt.pluginEndpoint('describe-managed', { ...body, operations: ['tools/call:' + 'a'.repeat(64)] }))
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

test('managed stdio review and revocation use canonical data under a linked home', async t => {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'managed-grants-'))
  const realHome = join(base, 'team')
  const home = join(base, 'alias')
  await mkdir(realHome)
  await symlink(realHome, home, 'junction')
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(base, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  rt.state.bots.reader = { id: 'reader' }
  const path = join(home, 'source')
  await mkdir(path)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { demo: { type: 'stdio', command: 'node', cwd: '${PLUGIN_DATA}' } } }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const body = { sourceId: record.sourceId, expectedGeneration: record.generation, component: record.components[0].key, botId: 'reader' }
  const { target } = await rt.pluginEndpoint('describe-managed', body)
  const data = join(realHome, 'managed-plugins', 'data')
  const dir = await realpath(data)
  assert.equal(JSON.parse(target)[2], JSON.parse(target)[3])
  assert.equal(JSON.parse(target)[3].startsWith(dir), true)
  const { managed: [granted] } = await rt.pluginEndpoint('grant-managed', { ...body, target })
  const resolved = await rt.plugins.managed.resolveDataDirectory(granted, 'reader')
  assert.equal(resolved, JSON.parse(target)[3])
  await rt.pluginEndpoint('revoke-managed', { ...body, expectedGeneration: granted.generation })
  await assert.rejects(stat(resolved), { code: 'ENOENT' })
  const outside = join(base, 'outside')
  await mkdir(outside)
  await rm(data, { recursive: true })
  await symlink(outside, data, 'junction')
  const [revoked] = await rt.plugins.managed.store.list()
  await assert.rejects(rt.pluginEndpoint('describe-managed', { ...body, expectedGeneration: revoked.generation }), /Managed plugin authorization unavailable/)
})

test('a revoke blocks during a grant write and retains the newly granted other Bot', async t => {
  const item = { key: 'key', type: 'skill' }
  const record = { sourceId: 'source', generation: 1, fingerprint: 'rev', components: [item],
    grants: [skillGrant('reader', 'key', 'rev', 1)] }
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
  const record = { sourceId: 'source', generation: 1, fingerprint: 'rev', components: [{ key: 'key', type: 'skill' }],
    grants: [skillGrant('reader', 'key', 'rev', 1)] }
  let fail = true
  const store = { list: async () => [record], async setGrants({ grants }) {
    if (fail) throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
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

for (const action of ['revoke-managed', 'disable-managed']) {
  test('createRuntime retries ' + action + ' after ELOCKLOST with a fresh lease', async t => {
    const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-retry-'))
    const ctx = fakeContext()
    t.after(async () => {
      await ctx.dispose()
      await rm(home, { recursive: true, force: true, maxRetries: 5 })
    })
    const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
    await rt.load()
    rt.state.bots.reader = { id: 'reader' }
    const path = join(home, 'source')
    await mkdir(join(path, 'skills', 'notes'), { recursive: true })
    await writeFile(join(path, 'plugin.json'), JSON.stringify({
      $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
    }))
    await writeFile(join(path, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nRead')
    const { preview } = await rt.pluginEndpoint('preview', { path })
    const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
    const component = record.components[0].key
    const scope = { sourceId: record.sourceId, component, botId: 'reader' }
    await rt.pluginEndpoint('grant-managed', { ...scope, expectedGeneration: 1, target: component })
    const managed = rt.plugins.managed
    const check = rt.assertTeamWriteLease
    let lost
    rt.assertTeamWriteLease = (lease, context) => {
      if (context === 'managed plugin installation') {
        lost ??= lease
        if (lease === lost) throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
      }
      return check(lease, context)
    }
    const body = { ...(action === 'revoke-managed' ? scope : { sourceId: scope.sourceId }), expectedGeneration: 2 }
    const disk = async () => (await managed.store.list()).map(r => [r.grants.length, r.generation])
    await assert.rejects(rt.pluginEndpoint(action, body), /has not been saved/)
    await managed.refresh()
    assert.deepEqual(await disk(), [[1, 2]])
    assert.equal(managed.enabled(managed.records()[0], component, 'reader'), false)
    await rt.pluginEndpoint(action, body)
    assert.deepEqual(await disk(), [[0, 3]])
    assert.equal(managed.pending(scope.sourceId), false)
    await assert.rejects(rt.pluginEndpoint(action, body), /Stale/)
  })
}

for (const action of ['revoke-managed', 'disable-managed']) {
  test(action + ' holds the denial through repeated lease loss and concurrent retries', async t => {
    const key = 'notes'
    const record = { sourceId: 'kit', generation: 2, fingerprint: 'v1', components: [{ key, type: 'skill' }],
      grants: ['reader', 'other'].map(id => skillGrant(id, key, 'v1', 2)) }
    const rt = { ctx: { effect: setup => t.after(setup()) }, readOnly() {}, botOf: id => ({ id }),
      teamWriteLease: () => ({}), assertTeamWriteLease() {} }
    const leases = new Set()
    const gate = Promise.withResolvers()
    const factory = lease => ({ list: async () => [record], async setGrants(input) {
      assert.equal(input.expectedGeneration, 2)
      assert.ok(!leases.has(lease))
      leases.add(lease)
      if (leases.size < 3) throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
      await gate.promise
      return { ...record, grants: input.grants, generation: 3 }
    } })
    const { endpoint, managed } = createManagedGrants(rt, factory, { load() {}, evaluate() {} })
    await managed.refresh()
    const body = { sourceId: 'kit', expectedGeneration: 2, component: key, botId: 'reader' }
    const allowed = id => managed.enabled(record, key, id)
    for (let i = 0; i < 2; i++) {
      await assert.rejects(endpoint(action, body), /has not been saved/)
      await managed.refresh()
      assert.equal(allowed('reader'), false)
      assert.equal(allowed('other'), action === 'revoke-managed')
      await assert.rejects(endpoint('grant-managed', body), /Stale/)
      await assert.rejects(endpoint('revoke-managed', { ...body, botId: 'other' }), /Stale/)
      await assert.rejects(endpoint(action, { ...body, expectedGeneration: 1 }), /Stale/)
    }
    const retry = endpoint(action, body)
    await assert.rejects(endpoint(action, body), /Stale/)
    assert.equal(allowed('reader'), false)
    gate.resolve()
    await retry
    assert.equal(leases.size, 3)
    assert.equal(managed.pending('kit'), false)
    assert.deepEqual(managed.records()[0].grants.map(g => [g.subject.id, g.generation]),
      action === 'disable-managed' ? [] : [['other', 3]])
  })
}

test('package disable supersedes a failed revoke without reopening either Bot or losing cleanup', async () => {
  const record = { sourceId: 'kit', generation: 2, fingerprint: 'rev', components: [{ key: 'notes', type: 'skill' }],
    grants: ['reader', 'other'].map(id => skillGrant(id, 'notes', 'rev', 2)) }
  const rt = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  let attempts = 0
  const store = { list: async () => [record], async setGrants({ grants }) {
    if (++attempts === 1) throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
    assert.deepEqual(grants, [])
    return { ...record, grants, generation: 3 }
  } }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const cleanup = Promise.withResolvers()
  const events = []
  managed.subscribe(() => {
    events.push(['reader', 'other'].map(id => managed.enabled(record, 'notes', id)))
    if (events.length === 1) return cleanup.promise
  })
  const body = { sourceId: 'kit', expectedGeneration: 2 }
  await assert.rejects(endpoint('revoke-managed', { ...body, component: 'notes', botId: 'reader' }), /has not been saved/)
  const retry = endpoint('disable-managed', body)
  await assert.rejects(endpoint('disable-managed', body), /Stale/)
  assert.deepEqual(events, [[false, true], [false, false]])
  assert.equal(managed.pending('kit'), true)
  cleanup.resolve()
  await retry
  assert.deepEqual(events.at(-1), [false, false])
  assert.equal(managed.pending('kit'), false)
})

test('managed ready refreshes read-only windows and resumes once per write lease after lock takeover', async () => {
  let readOnlyState = 'lock-held'
  let lease = { epoch: 1, serial: 1, access: 'locked' }
  let current = []
  let lists = 0
  let resumes = 0
  const store = {
    list: async () => { lists += 1; return current },
    resume: async () => { resumes += 1; return current },
  }
  const rt = {
    readOnly: () => readOnlyState,
    home: '/nonexistent-managed-grants-home',
    teamWriteLease: () => (readOnlyState === undefined ? lease : undefined),
    botOf: id => ({ id }),
  }
  const { managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  try {
    await managed.ready()
    assert.equal(lists, 1, 'absent dir in read-only window must still read disk')
    assert.equal(resumes, 0)
    current = [{ sourceId: 'pkg-1' }]
    await managed.ready()
    assert.equal(managed.records().length, 1, 'read-only ready sees plugins installed by the primary')
    readOnlyState = undefined
    await managed.ready()
    assert.equal(resumes, 1, 'lock takeover runs resume once')
    assert.equal(managed.ready(), undefined, 'same write lease avoids repeating writable recovery')
    assert.equal(resumes, 1)
    // Losing and re-acquiring state.lock advances the lease serial and must re-run resume().
    lease = { epoch: 2, serial: 2, access: 'locked' }
    await managed.ready()
    assert.equal(resumes, 2, 're-acquired write lease must re-run resume()')
  } finally {
    dispose()
  }
})

test('a transient denial write retries only twice and remains blocked afterwards', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const record = { sourceId: 'kit', generation: 1, fingerprint: 'rev', components: [{ key: 'notes', type: 'skill' }],
    grants: [skillGrant('reader', 'notes', 'rev', 1)] }
  const rt = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  let attempts = 0
  const store = { list: async () => [record], async setGrants() {
    attempts++
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' })
  } }
  const { endpoint, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  await assert.rejects(endpoint('disable-managed', { sourceId: 'kit', expectedGeneration: 1 }), /has not been saved/)
  for (let i = 0; i < 5; i++) {
    t.mock.timers.tick(1000)
    await Promise.resolve()
  }
  assert.equal(attempts, 3)
  assert.equal(managed.pending('kit'), true)
  assert.equal(managed.enabled(record, 'notes', 'reader'), false)
})

test('read-only listing does not consume writable recovery', async () => {
  let readOnly = true
  const rt = { readOnly: () => readOnly ? 'locked' : undefined, teamWriteLease: () => ({}) }
  const events = []
  const factory = lease => ({
    async list() { events.push('list'); return [] },
    async resume() { assert.ok(lease); events.push('resume'); return [] },
  })
  const { managed } = createManagedGrants(rt, factory, { load() {}, evaluate() {} })
  await managed.ready()
  readOnly = false
  await managed.ready()
  assert.equal(managed.ready(), undefined)
  await managed.refresh()
  assert.deepEqual(events, ['list', 'resume', 'list'])
})

test('refresh rebases an unsaved denial and retains grants made by another writer', async () => {
  const rt = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  let disk = { sourceId: 'kit', generation: 1, fingerprint: 'rev', components: [{ key: 'notes', type: 'skill' }],
    grants: [skillGrant('reader', 'notes', 'rev', 1)] }
  const writes = []
  const store = { list: async () => [disk], async setGrants(input) {
    writes.push(input)
    if (writes.length === 1) throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
    assert.equal(input.expectedGeneration, disk.generation)
    return (disk = { ...disk, generation: disk.generation + 1, grants: input.grants })
  } }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const body = { sourceId: 'kit', expectedGeneration: 1, component: 'notes', botId: 'reader' }
  await assert.rejects(endpoint('revoke-managed', body), /has not been saved/)
  disk = { ...disk, generation: 2, grants: ['reader', 'other'].map(id => skillGrant(id, 'notes', 'rev', 2)) }
  assert.equal(managed.enabled(disk, 'notes', 'reader'), false)
  await managed.refresh()
  assert.deepEqual(writes[1], { sourceId: 'kit', expectedGeneration: 2, grants: [skillGrant('other', 'notes', 'rev', 3)] })
  assert.equal(managed.pending('kit'), false)
  assert.equal(managed.enabled(disk, 'notes', 'reader'), false)
  assert.equal(managed.enabled(disk, 'notes', 'other'), true)
})

test('a failed lifecycle read gives waiting denials the same conservative record as the view', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-grant-read-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const rt = { home, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const record = { sourceId: 'kit', packageId: 'kit', snapshot: 'snapshot-unused', tombstones: [],
    generation: 1, fingerprint: 'rev', components: [{ key: 'notes', type: 'skill' }], grants: [skillGrant('reader', 'notes', 'rev', 1)] }
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let unreadable = false
  const store = {
    async list() { if (unreadable) throw new Error('read failed'); return [record] },
    async change() { entered.resolve(); await gate.promise; throw new Error('change failed') },
    async setGrants() { assert.fail('cannot write using the old generation') },
  }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const body = { sourceId: 'kit', expectedGeneration: 1 }
  const { token } = await endpoint('preview-change-managed', { ...body, change: 'uninstall-managed' })
  const uninstall = assert.rejects(endpoint('uninstall-managed', { ...body, token }), /change failed/)
  await entered.promise
  const waiting = assert.rejects(endpoint('disable-managed', body), /has not been saved/)
  unreadable = true
  gate.resolve()
  await Promise.all([uninstall, waiting])
  assert.equal(managed.records()[0].pendingCleanup, true)
  assert.deepEqual(managed.records()[0].grants, [])
  assert.equal(managed.pending('kit'), true)
})

test('corrupt snapshot stops denial retries but still permits a reviewed uninstall', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-grant-corrupt-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const path = join(home, 'source')
  await mkdir(join(path, 'skills', 'notes'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
  }))
  await writeFile(join(path, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nRead')
  const root = join(home, 'managed-plugins')
  const store = createManagedInstallStore({ root, assertWritable() {} })
  const first = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
  const key = first.components[0].key
  const record = await store.setGrants({ sourceId: first.sourceId, expectedGeneration: 1,
    grants: ['reader', 'other'].map(id => skillGrant(id, key, first.fingerprint, 2)) })
  const rt = { home, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  let attempts = 0
  const { endpoint, managed, dispose } = createManagedGrants(rt, () => ({ ...store, setGrants() {
    attempts++
    throw new Error('snapshot corrupt')
  } }), { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  await writeFile(join(root, record.snapshot, 'tampered'), 'changed')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const body = { sourceId: first.sourceId, expectedGeneration: 2 }
  await assert.rejects(endpoint('revoke-managed', { ...body, component: key, botId: 'reader' }), /has not been saved/)
  t.mock.timers.tick(5000)
  assert.equal(attempts, 1)
  assert.equal(managed.pending(first.sourceId), true)
  assert.equal(managed.enabled(record, key, 'reader'), false)
  const review = await endpoint('preview-change-managed', { ...body, change: 'uninstall-managed' })
  assert.equal(review.before, null)
  assert.equal(managed.pending(first.sourceId), true)
  await endpoint('uninstall-managed', { ...body, token: review.token })
  assert.equal(managed.pending(first.sourceId), false)
  const [removed] = await store.list()
  assert.equal(removed.removed, true)
  assert.deepEqual(removed.grants, [])
})

test('writable host startup recovers offline without a plugin page and never reconstructs revoked grants', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-startup-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(home, 'managed-plugins')
  const store = createManagedInstallStore({ root, assertWritable() {} })
  async function install(name) {
    const path = join(home, name)
    const dir = join(path, 'skills', name)
    await mkdir(dir, { recursive: true })
    await writeFile(join(path, 'plugin.json'), JSON.stringify({ name, $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json' }))
    await writeFile(join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: Notes\n---\nOffline`)
    const record = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
    await rm(path, { recursive: true })
    return store.setGrants({ sourceId: record.sourceId, expectedGeneration: 1,
      grants: [skillGrant('reader', record.components[0].key, record.fingerprint, 2)] })
  }
  const first = await install('notes')
  const revoked = await store.setGrants({ sourceId: first.sourceId, expectedGeneration: 2, grants: [] })
  const broken = await install('broken')
  const orphan = await mkdtemp(join(root, 'snapshot-'))
  const unrelated = join(root, 'snapshot-keep-me')
  await mkdir(unrelated)
  async function restart() {
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
    const warnings = []
    rt.warn = message => warnings.push(message)
    try {
      await rt.load()
      // Store sync is fire-and-forget and can start inside createRuntime.
      for (let i = 0; i < 500 && !rt.plugins.managed.records().length; i++) {
        await new Promise(resolve => setTimeout(resolve, 10))
      }
      return { records: rt.plugins.managed.records(), warnings }
    } finally {
      await ctx.dispose()
    }
  }
  const clean = await restart()
  assert.deepEqual(clean.records, [revoked, broken])
  assert.ok((await stat(orphan)).isDirectory())
  assert.ok(clean.warnings.some(message => message.includes('ownership')))
  assert.ok((await stat(unrelated)).isDirectory())
  const retained = await mkdtemp(join(root, 'snapshot-'))
  await rm(join(root, revoked.snapshot), { recursive: true })
  await writeFile(join(root, broken.snapshot, 'plugin.json'), '{}')
  const failed = await restart()
  assert.equal(failed.warnings.filter(message => message.includes('managed plugin snapshot')).length, 2)
  assert.deepEqual(failed.records[0], revoked)
  assert.deepEqual(failed.records[1].grants, [])
  assert.equal(failed.records[1].generation, broken.generation + 1)
  assert.ok((await stat(retained)).isDirectory())
  assert.deepEqual(await store.list(), failed.records)
})

test('install-managed stays visible under concurrent stale refresh, cleans failed grant dir, and supports HTTP secret binding', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-install-sync-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  rt.state.bots.reader = { id: 'reader' }
  const path = join(home, 'source')
  await mkdir(path)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  const url = 'https://example.org/rpc'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { demo: { type: 'streamable-http', url } } }))

  // Start a stale refresh that resolves after install-managed commits.
  const stale = Promise.withResolvers()
  const originalList = rt.plugins.managed.store.list
  rt.plugins.managed.store.list = () => stale.promise
  const inflightRefresh = rt.plugins.managed.refresh()
  rt.plugins.managed.store.list = originalList

  const { preview } = await rt.pluginEndpoint('preview', { path })
  const installed = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  assert.equal(installed.managed.length, 1)
  stale.resolve([])
  await inflightRefresh
  assert.equal(rt.plugins.managed.records().length, 1)

  const record = installed.managed[0]
  const component = record.components[0].key
  const dir = rt.plugins.managed.dataDirectory(record, 'reader')

  // Failed grant-managed must clean up newly created empty data directory.
  await assert.rejects(rt.pluginEndpoint('grant-managed', {
    sourceId: record.sourceId, expectedGeneration: record.generation, component, botId: 'reader', target: 'https://wrong.example/rpc',
  }))
  await assert.rejects(stat(dir), { code: 'ENOENT' })

  // End-to-end HTTP secret binding via pluginEndpoint('grant-managed').
  const binding = { kind: 'secret', id: 'token', field: 'Authorization', purpose: 'lookup' }
  const summary = await rt.pluginEndpoint('describe-managed', {
    sourceId: record.sourceId, expectedGeneration: record.generation, component, botId: 'reader', binding,
  })
  assert.equal(summary.target, url)
  const granted = await rt.pluginEndpoint('grant-managed', {
    sourceId: record.sourceId, expectedGeneration: record.generation, component, botId: 'reader', binding, target: url,
  })
  assert.equal(granted.managed[0].generation, record.generation + 1)
  assert.ok((await stat(dir)).isDirectory())
})

test('same-source grants.install drains before cleanup and syncs memory when post-commit cleanup fails', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-install-fail-sync-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(home, 'managed-plugins')
  const store = createManagedInstallStore({ root, assertWritable() {} })
  const path = join(home, 'source')
  await mkdir(path)
  const schema = 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ name: 'kit', version: '1', $schema: schema }))
  const skillDir = join(path, 'skills', 'notes')
  await mkdir(skillDir, { recursive: true })
  await writeFile(join(skillDir, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nBody')
  const first = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
  const key = first.components[0].key
  const approved = await store.setGrants({ sourceId: first.sourceId, expectedGeneration: first.generation,
    grants: [skillGrant('reader', key, first.fingerprint, first.generation + 1)] })

  const rt = { home, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { install, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  assert.equal(managed.records()[0].grants.length, 1)

  // Make the old snapshot a linked path so post-commit cleanup refuses to delete it.
  const old = join(root, first.snapshot)
  const moved = join(home, 'moved-snapshot')
  await rename(old, moved)
  await symlink(moved, old, 'junction')
  let drainSawOldSnapshot = false
  const unsubscribe = managed.subscribe(async () => {
    if (await stat(old).then(() => true, () => false)) drainSawOldSnapshot = true
  })
  t.after(unsubscribe)

  await writeFile(join(path, 'plugin.json'), JSON.stringify({ name: 'kit', version: '2', $schema: schema }))
  const fingerprint = (await previewPluginDirectory(path)).fingerprint
  await assert.rejects(install({ path, fingerprint, sourceId: first.sourceId, expectedGeneration: approved.generation }, {}),
    /Unsafe managed data directory/)
  assert.equal(drainSawOldSnapshot, true)
  const inMemory = managed.records()[0]
  assert.equal(inMemory.generation, approved.generation + 1)
  assert.deepEqual(inMemory.grants, [])
  assert.equal(inMemory.pendingCleanup.discard, first.snapshot)
  assert.equal(managed.pending(first.sourceId), false)
})

test('overlapping failed grant requests remove a directory one of them created', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-dir-holders-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  rt.state.bots.reader = { id: 'reader' }
  const path = join(home, 'holder-source')
  await mkdir(path)
  const url = 'https://example.org/rpc'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.1.0/plugin.schema.json', name: 'kit',
  }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.1.0/mcp.schema.json',
    mcpServers: { demo: { type: 'streamable-http', url } },
  }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const dir = rt.plugins.managed.dataDirectory(record, 'reader')

  // Wrap grants.store through a fresh managed-grants pair with gated resolveComponent.
  const enteredA = Promise.withResolvers()
  const releaseA = Promise.withResolvers()
  let firstResolve = true
  const store = rt.plugins.managed.store
  const wrapped = { ...store, resume: undefined, async resolveComponent(...args) {
    if (firstResolve) {
      firstResolve = false
      enteredA.resolve()
      await releaseA.promise
    }
    return store.resolveComponent(...args)
  } }
  const plainRt = { home, load: async () => {}, readOnly: () => undefined, botOf: id => ({ id }),
    teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { endpoint, managed, dispose } = createManagedGrants(plainRt, () => wrapped, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  const body = { sourceId: record.sourceId, expectedGeneration: record.generation,
    component: record.components[0].key, botId: 'reader' }
  const grantA = assert.rejects(endpoint('grant-managed', { ...body, target: 'https://wrong.example/a' }))
  await enteredA.promise
  // B enters while A holds the data dir; B gets EEXIST (created: false) and fails first.
  await assert.rejects(endpoint('grant-managed', { ...body, target: 'https://wrong.example/b' }))
  releaseA.resolve()
  await grantA
  await assert.rejects(stat(dir), { code: 'ENOENT' })
})

test('ready() resumes after writable lock takeover when managed-plugins was absent at construction and retries failed resume', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-takeover-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(home, 'managed-plugins')
  const store = createManagedInstallStore({ root, assertWritable() {} })
  let readOnly = true
  let resumeCalls = 0
  let failResume = false
  const wrapped = { ...store, async resume(...args) {
    resumeCalls++
    if (failResume) throw Object.assign(new Error('EIO'), { code: 'EIO' })
    return store.resume(...args)
  } }
  const rt = { home, readOnly: () => readOnly ? 'locked' : undefined, botOf: id => ({ id }),
    teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { managed, dispose } = createManagedGrants(rt, () => wrapped, { load() {}, evaluate() {} })
  t.after(dispose)
  assert.equal(resumeCalls, 0)

  // Another window installs after our construction-time existsSync check.
  const path = join(home, 'source')
  await mkdir(join(path, 'skills', 'notes'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1' }))
  await writeFile(join(path, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nBody')
  const installed = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
  const key = installed.components[0].key
  await store.setGrants({ sourceId: installed.sourceId, expectedGeneration: installed.generation,
    grants: [skillGrant('reader', key, installed.fingerprint, installed.generation + 1)] })

  // Lock takeover without reload must run resume().
  readOnly = false
  await managed.ready()
  assert.equal(resumeCalls, 1)
  assert.equal(managed.records().length, 1)
  assert.equal(managed.enabled(managed.records()[0], key, 'reader'), true)

  // Simulate a later lock loss + recovery failure: source identity stays, access stays disabled.
  readOnly = true
  await managed.refresh()
  readOnly = false
  failResume = true
  await managed.refresh()
  assert.equal(managed.records().length, 1)
  assert.equal(managed.enabled(managed.records()[0], key, 'reader'), false)
  failResume = false
  await managed.ready()
  assert.equal(managed.enabled(managed.records()[0], key, 'reader'), true)
})

test('single-Bot revoke waiting on an unreadable failed change does not wipe sibling grants on retry', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-revoke-retry-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const rt = { home, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const grants = ['reader', 'other'].map(id => skillGrant(id, 'notes', 'rev', 1))
  const record = { sourceId: 'kit', packageId: 'kit', snapshot: 'snapshot-unused', tombstones: [],
    generation: 1, fingerprint: 'rev', components: [{ key: 'notes', type: 'skill' }], grants }
  const gate = Promise.withResolvers()
  const entered = Promise.withResolvers()
  let unreadable = false
  const written = []
  const store = {
    async list() { if (unreadable) throw new Error('read failed'); return [record] },
    async change() { entered.resolve(); await gate.promise; throw new Error('change failed') },
    async setGrants(input) { written.push(input); return { ...record, generation: 2, grants: input.grants } },
  }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const body = { sourceId: 'kit', expectedGeneration: 1, component: 'notes' }
  const { token } = await endpoint('preview-change-managed', { ...body, change: 'uninstall-managed' })
  const uninstall = assert.rejects(endpoint('uninstall-managed', { ...body, token }), /change failed/)
  await entered.promise
  const waiting = assert.rejects(endpoint('revoke-managed', { ...body, botId: 'reader' }), /has not been saved/)
  unreadable = true
  gate.resolve()
  await Promise.all([uninstall, waiting])
  unreadable = false
  await endpoint('revoke-managed', { ...body, botId: 'reader' })
  assert.equal(written.length, 1)
  assert.deepEqual(written[0].grants.map(g => g.subject.id), ['other'])
  assert.equal(managed.pending('kit'), false)
})

test('install-managed on an already-registered source folder returns a localized-guidance refusal', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-dup-install-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  const path = join(home, 'dup-source')
  await mkdir(path)
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit',
  }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/mcp.schema.json',
    mcpServers: { demo: { type: 'streamable-http', url: 'https://example.org/rpc' } },
  }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const body = { path, fingerprint: preview.fingerprint }
  const { managed } = await rt.pluginEndpoint('install-managed', body)
  const failure = await rt.channelCall('plugins-install-managed', body, undefined, false)
  assert.equal(failure.ok, false)
  assert.equal(failure.error.code, 'bot/refused')
  assert.match(failure.error.message, /Open Installed plugins to update or restore/)
  assert.deepEqual(rt.plugins.managed.records().map(r => r.sourceId), [managed[0].sourceId])
})

test('preview-change-managed rejects symlink-redirected sourcePath', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-review-canon-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  const parent = join(home, 'dir-a')
  const alt = join(home, 'dir-b')
  const source = join(parent, 'kit')
  const altSource = join(alt, 'kit')
  await mkdir(join(source, 'skills', 'notes'), { recursive: true })
  await mkdir(join(altSource, 'skills', 'notes'), { recursive: true })
  const schema = 'https://agent-plugins.org/schemas/1.0.0/'
  for (const dir of [source, altSource]) {
    await writeFile(join(dir, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit', version: '1' }))
    await writeFile(join(dir, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nBody')
  }
  const { preview } = await rt.pluginEndpoint('preview', { path: source })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path: source, fingerprint: preview.fingerprint })

  // Replace parent directory with a symlink/junction pointing to alt.
  await rm(parent, { recursive: true, force: true })
  await symlink(alt, parent, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(
    rt.pluginEndpoint('preview-change-managed', {
      sourceId: record.sourceId, expectedGeneration: record.generation, change: 'update-managed',
    }),
    /source path changed|links|directory/i,
  )
})

test('install(sourceId) acquires granting/changing barrier before Phase 1 and reloads/notifies on failure', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-install-barrier-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  let disk = {
    sourceId: 's1', sourcePath: join(home, 'src'), packageId: 'kit', version: '1', fingerprint: 'fp1',
    generation: 1, snapshot: 'snapshot-aaaaaa', components: [{ key: 'k1', type: 'skill', id: 'notes', shortName: 'notes', conflict: null }],
    tombstones: [], grants: [{ component: 'k1', revision: 'fp1', generation: 1, subject: { kind: 'bot', id: 'reader' }, operation: 'skill.read', target: 'k1', purpose: 'skill.read' }],
  }
  const entered = Promise.withResolvers()
  const releaseInstall = Promise.withResolvers()
  const store = {
    list: async () => [disk],
    async install() {
      entered.resolve()
      await releaseInstall.promise
      disk = { ...disk, generation: 2, grants: [], pendingCleanup: { discard: 'snapshot-aaaaaa', discardBackup: true } }
      throw new Error('simulated post-commit failure before stop')
    },
    async setGrants() {
      throw new Error('concurrent grant must be blocked by granting barrier')
    },
  }
  const rt = { home, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { install, endpoint, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  const notifications = []
  managed.subscribe(sourceId => { notifications.push([sourceId, managed.records()[0].generation]) })

  const installing = install({ sourceId: 's1', path: disk.sourcePath, fingerprint: 'fp2', expectedGeneration: 1 }, {})
  await entered.promise
  assert.equal(managed.pending('s1'), true, 'barrier must be active before Phase 1 yields')
  await assert.rejects(
    endpoint('grant-managed', { sourceId: 's1', expectedGeneration: 1, component: 'k1', botId: 'reader', target: 'k1' }),
    { code: 'bot/refused' },
  )
  releaseInstall.resolve()
  await assert.rejects(installing, /simulated post-commit failure/)
  assert.equal(managed.records()[0].generation, 2, 'finally must reload G+1 disk state even when stop never ran')
  assert.deepEqual(managed.records()[0].grants, [])
  assert.ok(notifications.some(([id, gen]) => id === 's1' && gen === 2), 'finally must notify listeners')
})

test('readRecords keeps resume() revocations across concurrent epoch bump and endpoint fails closed on resumeFailed', async t => {
  const s1 = {
    sourceId: 's1', sourcePath: '/s1', packageId: 'k1', version: '1', fingerprint: 'fp1',
    generation: 1, snapshot: 'snapshot-111111', components: [{ key: 'c1', type: 'skill', id: 'a', shortName: 'a', conflict: null }],
    tombstones: [], grants: [],
  }
  const s2Initial = {
    sourceId: 's2', sourcePath: '/s2', packageId: 'k2', version: '1', fingerprint: 'fp2',
    generation: 1, snapshot: 'snapshot-222222', components: [{ key: 'c2', type: 'skill', id: 'b', shortName: 'b', conflict: null }],
    tombstones: [], grants: [{ component: 'c2', revision: 'fp2', generation: 1, subject: { kind: 'bot', id: 'reader' }, operation: 'skill.read', target: 'c2', purpose: 'skill.read' }],
  }
  let disk = [structuredClone(s1), structuredClone(s2Initial)]
  let resumeMode = 'fail'
  const resumeStarted = Promise.withResolvers()
  const finishResume = Promise.withResolvers()
  const store = {
    list: async () => structuredClone(disk),
    resolveComponent: async key => ({ component: { key, type: 'skill' }, generation: disk[0].generation, revision: disk[0].fingerprint }),
    async resume() {
      if (resumeMode === 'fail') throw new Error('disk unavailable')
      resumeStarted.resolve()
      await finishResume.promise
      // Resume strips s2's tampered grants and bumps s2.generation on disk.
      disk[1] = { ...disk[1], generation: 2, grants: [] }
      return structuredClone(disk)
    },
    async setGrants({ sourceId, grants }) {
      const idx = disk.findIndex(r => r.sourceId === sourceId)
      disk[idx] = { ...disk[idx], generation: disk[idx].generation + 1, grants }
      return structuredClone(disk[idx])
    },
  }
  const rt = { home: '/tmp', readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {}, warn() {} }
  const { endpoint, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)

  // Path B: startup resume failure leaves resumeFailed=true; grant-managed must fail closed.
  await managed.refresh()
  await assert.rejects(
    endpoint('grant-managed', { sourceId: 's1', expectedGeneration: 1, component: 'c1', botId: 'reader', target: 'c1' }),
    /recovery failed/i,
  )

  // Path A: resume() runs concurrently with an epoch bump on s1; s2's disk revocation must NOT be dropped.
  resumeMode = 'hold'
  const notifications = []
  managed.subscribe(sourceId => notifications.push(sourceId))
  const refreshing = managed.refresh()
  await resumeStarted.promise
  // Simulate concurrent write on s1 bumping epoch while resume() is in flight.
  await endpoint('revoke-managed', { sourceId: 's1', expectedGeneration: 1, component: 'c1', botId: 'reader' })
  finishResume.resolve()
  await refreshing
  const liveS2 = managed.records().find(r => r.sourceId === 's2')
  assert.equal(liveS2.generation, 2, 's2 revocation from resume() must land in memory despite concurrent epoch bump')
  assert.deepEqual(liveS2.grants, [])
  assert.equal(managed.enabled(liveS2, 'c2', 'reader'), false)
  assert.ok(notifications.includes('s2'))
})

test('change() catches post-change notify rejection without masking committed result', async t => {
  let disk = {
    sourceId: 's1', sourcePath: '/s1', packageId: 'kit', version: '1', fingerprint: 'fp1',
    generation: 1, snapshot: 'snapshot-aaaaaa', components: [], tombstones: [], grants: [], pendingCleanup: {},
  }
  const store = {
    list: async () => [structuredClone(disk)],
    async change() {
      disk = { ...disk, generation: 2 }
      delete disk.pendingCleanup
      return structuredClone(disk)
    },
  }
  const warnings = []
  const rt = { home: '/tmp', readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {}, warn: (...args) => warnings.push(args) }
  const { endpoint, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  let calls = 0
  managed.subscribe(async () => {
    if (++calls === 2) throw new Error('post-change subscriber boom')
  })
  const result = await endpoint('retry-cleanup-managed', { sourceId: 's1', expectedGeneration: 1 })
  assert.equal(result.managed[0].generation, 2)
  assert.ok(warnings.length >= 1)
})

test('rolled-back uninstall after failed denial clears pending when generation advances without blocked grants', async t => {
  let disk = {
    sourceId: 's1', sourcePath: '/s1', packageId: 'kit', version: '1', fingerprint: 'fp1',
    generation: 2, snapshot: 'snapshot-aaaaaa',
    components: [{ key: 'c1', type: 'skill', id: 'notes', shortName: 'notes', conflict: null }],
    tombstones: [],
    grants: [skillGrant('botA', 'c1', 'fp1', 2), skillGrant('botB', 'c1', 'fp1', 2)],
  }
  let failSetGrants = true
  const store = {
    list: async () => [structuredClone(disk)],
    async setGrants({ grants, expectedGeneration }) {
      if (failSetGrants) throw Object.assign(new Error('io'), { code: 'EIO' })
      assert.equal(expectedGeneration, disk.generation)
      disk = { ...disk, generation: disk.generation + 1, grants }
      return structuredClone(disk)
    },
    async change({ denied }) {
      // Simulate a rolled-back uninstall that bumped generation to 3, stripped botA via denied(),
      // kept botB alive, and left removed: false with no transition/pendingCleanup.
      disk = {
        ...disk,
        generation: disk.generation + 1,
        removed: false,
        grants: disk.grants.filter(g => !denied(g)).map(g => ({ ...g, generation: disk.generation + 1 })),
      }
      throw new Error('rolled back before publish')
    },
  }
  const rt = { home: '/tmp', readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {}, warn() {} }
  const { endpoint, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()

  await assert.rejects(
    endpoint('revoke-managed', { sourceId: 's1', expectedGeneration: 2, component: 'c1', botId: 'botA' }),
    /has not been saved/,
  )
  assert.equal(managed.pending('s1'), true)
  const preview = await endpoint('preview-change-managed', { sourceId: 's1', expectedGeneration: 2, change: 'uninstall-managed' })
  await assert.rejects(
    endpoint('uninstall-managed', { sourceId: 's1', expectedGeneration: 2, token: preview.token }),
    /Managed plugin change failed/,
  )
  // Pending must be cleared so remaining live grant on botB can still be revoked at generation 3.
  assert.equal(managed.pending('s1'), false)
  assert.equal(managed.records()[0].generation, 3)
  failSetGrants = false
  const after = await endpoint('revoke-managed', { sourceId: 's1', expectedGeneration: 3, component: 'c1', botId: 'botB' })
  assert.equal(after.managed[0].generation, 4)
  assert.deepEqual(after.managed[0].components[0].grants, [])
})

test('install duplicate source precheck normalizes symlink paths via realpath', { skip: process.platform === 'win32' }, async t => {
  const base = await mkdtemp(join(await realpath(tmpdir()), 'managed-grants-symlink-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const pkgDir = join(base, 'pkg')
  await mkdir(join(pkgDir, 'skills', 'demo'), { recursive: true })
  await writeFile(join(pkgDir, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json',
    name: 'symlink-kit',
  }))
  await writeFile(join(pkgDir, 'skills', 'demo', 'SKILL.md'), '---\nname: demo\ndescription: Demo\n---\nBody\n')
  const aliasDir = join(base, 'pkg-alias')
  await symlink(pkgDir, aliasDir)
  const store = createManagedInstallStore({ root: join(base, 'store'), assertWritable() {} })
  const rt = { home: base, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {}, warn() {} }
  const { install, managed, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  const preview = await previewPluginDirectory(pkgDir)
  await install({ path: pkgDir, fingerprint: preview.fingerprint }, {})
  assert.equal(managed.records().length, 1)
  await assert.rejects(
    install({ path: aliasDir, fingerprint: preview.fingerprint }, {}),
    /already registered/i,
  )
})
