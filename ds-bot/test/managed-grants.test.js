import assert from 'node:assert/strict'
import { mkdir, mkdtemp, realpath, stat, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { createManagedGrants } from '../src/host/plugins/managed-grants.js'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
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
  const binding = { kind: 'connector', id: 'mail', field: 'Authorization', purpose: 'read' }
  await assert.rejects(rt.pluginEndpoint('describe-managed', { ...body, binding }), { code: 'bot/refused' })
  const summary = await rt.pluginEndpoint('describe-managed', body)
  assert.deepEqual(summary, { target: url, purpose: 'anonymous' })
  await assert.rejects(rt.pluginEndpoint('grant-managed', { ...body, target: 'other' }))
  await assert.rejects(rt.pluginEndpoint('grant-managed', { ...body, target: url, operations: ['tools/call:*'] }))
  await assert.rejects(rt.pluginEndpoint('grant-managed', { ...body, target: url, operations: ['tools/call:git.status'] }))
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

test('install replaces live MCP grants before cleanup even when an older refresh finishes late', { timeout: 15000 }, async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-replace-'))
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
  const install = async () => {
    const { preview, update } = await rt.pluginEndpoint('preview', { path })
    return rt.pluginEndpoint('install-managed', { ...update, path, fingerprint: preview.fingerprint })
  }
  const { managed: [first] } = await install()
  const component = first.components[0].key
  await rt.pluginEndpoint('grant-managed', { sourceId: first.sourceId, expectedGeneration: first.generation,
    component, botId: 'reader', target: url })
  const managed = rt.plugins.managed
  const [old] = await managed.store.list()
  assert.equal(managed.enabled(old, component, 'reader'), true)
  const snapshot = join(home, 'managed-plugins', old.snapshot)
  const stale = Promise.withResolvers()
  const list = managed.store.list
  managed.store.list = () => stale.promise
  const refresh = managed.refresh()
  managed.store.list = list
  const entered = Promise.withResolvers()
  const cleanup = Promise.withResolvers()
  const unsubscribe = managed.subscribe(id => {
    entered.resolve(id)
    return cleanup.promise
  })
  await writeFile(join(path, 'extra'), 'new revision')
  let finished = false
  const replacing = install().finally(() => { finished = true })
  try {
    assert.equal(await Promise.race([entered.promise, replacing]), old.sourceId)
    assert.equal(managed.enabled(old, component, 'reader'), false)
    stale.resolve([old])
    await refresh
    assert.equal(managed.records()[0].generation, old.generation + 1)
    assert.deepEqual(managed.records()[0].grants, [])
    assert.ok((await stat(snapshot)).isDirectory())
    assert.equal(finished, false)
  } finally {
    stale.resolve([old])
    cleanup.resolve()
    unsubscribe()
  }
  const { managed: [next] } = await replacing
  assert.equal(next.generation, old.generation + 1)
  await assert.rejects(stat(snapshot), { code: 'ENOENT' })
  assert.equal((await managed.store.recover())[0].fingerprint, next.fingerprint)
  const off = managed.subscribe(async () => { throw new Error('cleanup failure') })
  await writeFile(join(path, 'extra'), 'third revision')
  const receipt = await install()
  off()
  assert.equal(receipt.cleanupPending, true)
  const [committed] = await managed.store.recover()
  assert.equal(committed.generation, next.generation + 1)
  assert.equal(receipt.managed[0].fingerprint, committed.fingerprint)
  assert.equal(managed.records()[0].generation, committed.generation)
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

test('a stale denial stays active until retried against the current generation or satisfied on disk', async t => {
  const item = { key: 'key', type: 'skill' }
  const grant = { component: 'key', subject: { kind: 'bot', id: 'reader' } }
  let disk = { sourceId: 'source', generation: 1, fingerprint: 'rev', components: [item], grants: [grant] }
  const store = { list: async () => [disk], async setGrants({ expectedGeneration, grants }) {
    if (disk.generation !== expectedGeneration) throw Object.assign(new Error('Stale plugin generation'), { code: 'ESTALE' })
    return disk = { ...disk, generation: disk.generation + 1, grants }
  } }
  const rt = { ctx: { effect: setup => t.after(setup()) }, readOnly() {}, botOf: id => ({ id }),
    teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { endpoint, managed } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  await managed.refresh()
  const body = { sourceId: 'source', component: item.key, botId: 'reader' }
  disk = { ...disk, generation: 2 }
  await assert.rejects(endpoint('revoke-managed', { ...body, expectedGeneration: 1 }))
  assert.equal(managed.pending('source'), true)
  assert.equal(managed.enabled(disk, item.key, 'reader'), false)
  await endpoint('revoke-managed', { ...body, expectedGeneration: 2 })
  assert.equal(managed.pending('source'), false)
  assert.deepEqual(disk.grants, [])
  disk = { ...disk, generation: 4, grants: [grant] }
  await managed.refresh()
  disk = { ...disk, generation: 5, grants: [] }
  await assert.rejects(endpoint('revoke-managed', { ...body, expectedGeneration: 4 }))
  assert.equal(managed.pending('source'), false)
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
    const record = { sourceId: 'kit', generation: 2, fingerprint: 'v1', components: [{ key }],
      grants: ['reader', 'other'].map(id => ({ subject: { kind: 'bot', id }, component: key, generation: 2 })) }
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
      if (action === 'disable-managed') {
        await assert.rejects(endpoint('revoke-managed', { ...body, botId: 'other' }), /Stale/)
      }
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
  const record = { sourceId: 'kit', generation: 2, fingerprint: 'rev', components: [{ key: 'notes' }],
    grants: ['reader', 'other'].map(id => ({ component: 'notes', subject: { kind: 'bot', id } })) }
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

test('pending single-Bot revocation widens for sibling Bots and retries with a fresh lease after rotation', async t => {
  const record = { sourceId: 'kit', generation: 2, fingerprint: 'rev', components: [{ key: 'notes' }],
    grants: ['reader', 'other', 'third'].map(id => ({ component: 'notes', subject: { kind: 'bot', id }, generation: 2 })) }
  let currentLease = { id: 1 }
  let failOnce = true
  let disk = structuredClone(record)
  const usedLeases = []
  const factory = lease => ({
    list: async () => [disk],
    async setGrants(input) {
      usedLeases.push(lease)
      if (failOnce) {
        failOnce = false
        currentLease = { id: 2 } // Simulate write-lease rotation before the retry timer fires.
        throw new Error('transient disk error')
      }
      if (lease !== currentLease) throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
      disk = { ...disk, generation: input.expectedGeneration + 1, grants: input.grants }
      return disk
    },
  })
  const rt = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => currentLease, assertTeamWriteLease() {} }
  const { endpoint, managed, dispose } = createManagedGrants(rt, factory, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()

  // First revoke fails transiently and schedules the 1s timer; lease rotates before timer fires.
  const done = Promise.withResolvers()
  managed.subscribe(() => {
    if (managed.records()[0].generation === 3) done.resolve()
  })
  await assert.rejects(endpoint('revoke-managed', { sourceId: 'kit', expectedGeneration: 2, component: 'notes', botId: 'reader' }), /has not been saved/)
  assert.equal(managed.enabled(disk, 'notes', 'reader'), false)
  assert.equal(managed.enabled(disk, 'notes', 'other'), true)

  // Retry timer must re-read rt.teamWriteLease() (lease 2) instead of reusing stale lease 1.
  const timer = setTimeout(() => done.reject(new Error('retry timed out')), 5000)
  t.after(() => clearTimeout(timer))
  await done.promise
  assert.equal(usedLeases.at(-1), currentLease)
  assert.deepEqual(disk.grants.map(g => g.subject.id), ['other', 'third'])

  // Now fail revoking 'other' with ELOCKLOST, then widen with sibling revoke for 'third'.
  const gate = Promise.withResolvers()
  let mode = 'fail'
  const rt2 = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => currentLease, assertTeamWriteLease() {} }
  const factory2 = () => ({
    list: async () => [disk],
    async setGrants(input) {
      if (mode === 'fail') {
        mode = 'ok'
        throw Object.assign(new Error('lost'), { code: 'ELOCKLOST' })
      }
      if (mode === 'hold') await gate.promise
      disk = { ...disk, generation: input.expectedGeneration + 1, grants: input.grants }
      return disk
    },
  })
  const g2 = createManagedGrants(rt2, factory2, { load() {}, evaluate() {} })
  t.after(g2.dispose)
  await g2.managed.refresh()
  await assert.rejects(g2.endpoint('revoke-managed', { sourceId: 'kit', expectedGeneration: 3, component: 'notes', botId: 'other' }), /has not been saved/)
  assert.equal(g2.managed.enabled(disk, 'notes', 'other'), false)
  assert.equal(g2.managed.enabled(disk, 'notes', 'third'), true)

  // Sibling revoke widens the failed denial and persists removal of BOTH 'other' and 'third'.
  await g2.endpoint('revoke-managed', { sourceId: 'kit', expectedGeneration: 3, component: 'notes', botId: 'third' })
  assert.equal(g2.managed.pending('kit'), false)
  assert.deepEqual(disk.grants, [])
})

test('widening denial racing a plugin update releases pending instead of orphaning it', { timeout: 15000 }, async t => {
  const original = { sourceId: 'kit', generation: 2, fingerprint: 'rev-1',
    components: [{ key: 'notes', type: 'skill', id: 'notes', shortName: 'notes' }],
    grants: ['reader', 'other'].map(id => ({ component: 'notes', subject: { kind: 'bot', id }, operation: 'skill.read', generation: 2 })) }
  let disk = structuredClone(original)
  const writeStarted = Promise.withResolvers()
  const firstWrite = Promise.withResolvers()
  const store = {
    list: async () => [disk],
    async setGrants(input) {
      if (input.expectedGeneration === original.generation) {
        writeStarted.resolve()
        return firstWrite.promise
      }
      disk = { ...disk, generation: input.expectedGeneration + 1, grants: input.grants, fingerprint: 'rev-3' }
      return disk
    },
  }
  const rt = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const grants = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(grants.dispose)
  await grants.managed.refresh()

  const body = { sourceId: 'kit', expectedGeneration: original.generation, component: 'notes' }
  const first = assert.rejects(grants.endpoint('revoke-managed', { ...body, botId: 'reader' }))
  await writeStarted.promise
  const widened = grants.endpoint('revoke-managed', { ...body, botId: 'other' })
  const widenedOutcome = widened.then(() => 'committed', error => error.message)

  // Plugin update installs fingerprint rev-2 with fresh grants while both revokes overlap.
  disk = { ...structuredClone(original), generation: 3, fingerprint: 'rev-2', grants: [] }
  await grants.installed([disk], original)
  firstWrite.reject(Object.assign(new Error('stale generation'), { code: 'ESTALE' }))
  await first

  assert.equal(await widenedOutcome, 'Stale or pending managed plugin change')
  assert.equal(grants.managed.pending('kit'), false)
  assert.equal(grants.view()[0].components[0].reason, undefined)

  // Subsequent management calls are no longer locked out by the orphaned denial.
  const disabled = await grants.endpoint('disable-managed', { sourceId: 'kit', expectedGeneration: 3 })
  assert.equal(disabled.managed[0].components[0].reason, undefined)
})

test('failed grant-managed removes newly created managed plugin data directory', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-grant-orphan-'))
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
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const component = record.components[0].key
  const dir = rt.plugins.managed.dataDirectory(record, 'reader')

  await assert.rejects(rt.pluginEndpoint('grant-managed', {
    sourceId: record.sourceId, expectedGeneration: record.generation, component, botId: 'reader', target: 'https://wrong.example/rpc',
  }))
  await assert.rejects(stat(dir), { code: 'ENOENT' })
})

test('overlapping grant-managed loser does not remove shared data directory needed by winning commit', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-grant-race-'))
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
  const urlA = 'https://example.org/a'
  const urlB = 'https://example.org/b'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({
    $schema: schema + 'mcp.schema.json',
    mcpServers: {
      alpha: { type: 'streamable-http', url: urlA },
      beta: { type: 'streamable-http', url: urlB },
    },
  }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const alpha = record.components.find(c => c.id === 'alpha').key
  const beta = record.components.find(c => c.id === 'beta').key

  const baseStore = rt.plugins.managed.store
  const alphaDescribed = Promise.withResolvers()
  const releaseAlphaDescribe = Promise.withResolvers()
  const betaWriting = Promise.withResolvers()
  const releaseBetaWrite = Promise.withResolvers()
  const storeFactory = lease => {
    const writableStore = createManagedInstallStore({
      root: join(home, 'managed-plugins'),
      assertWritable: () => rt.assertTeamWriteLease(lease, 'managed plugin installation'),
    })
    return {
      ...baseStore,
      async resolveComponent(key, signal) {
        const result = await baseStore.resolveComponent(key, signal)
        if (key === alpha) {
          alphaDescribed.resolve()
          await releaseAlphaDescribe.promise
        }
        return result
      },
      async setGrants(input, signal) {
        betaWriting.resolve()
        await releaseBetaWrite.promise
        return writableStore.setGrants(input, signal)
      },
    }
  }
  const grants = createManagedGrants(rt, storeFactory, { load() {}, evaluate() {} })
  t.after(grants.dispose)
  await grants.managed.refresh()
  const dir = grants.managed.dataDirectory(record, 'reader')

  // Request 1 (alpha) creates the data directory in describe(), then pauses before acquiring granting.
  const loser = grants.endpoint('grant-managed', {
    sourceId: record.sourceId, expectedGeneration: record.generation, component: alpha, botId: 'reader', target: urlA,
  })
  await alphaDescribed.promise
  assert.ok((await stat(dir)).isDirectory())

  // Request 2 (beta) enters commit() and holds the write open.
  const winner = grants.endpoint('grant-managed', {
    sourceId: record.sourceId, expectedGeneration: record.generation, component: beta, botId: 'reader', target: urlB,
  })
  await betaWriting.promise

  // Release Request 1 so it hits granting.has(sourceId) and fails while Request 2 is still committing.
  releaseAlphaDescribe.resolve()
  await assert.rejects(loser, { code: 'bot/refused' })
  assert.ok((await stat(dir)).isDirectory())

  // Complete Request 2 and verify the shared data directory survived.
  releaseBetaWrite.resolve()
  const committed = await winner
  assert.equal(committed.managed[0].generation, record.generation + 1)
  assert.ok((await stat(dir)).isDirectory())
})

test('catalog refresh and custom MCP save do not silently shadow installed managed components', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-shadow-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  let catalogPayload = { version: 1, plugins: [] }
  const rt = createRuntime(ctx, {
    home,
    github: false,
    pluginFetch: async () => ({ ok: true, status: 200, headers: new Headers(), text: async () => JSON.stringify(catalogPayload) }),
  })
  await rt.load()
  rt.state.bots.reader = { id: 'reader' }
  const path = join(home, 'source')
  await mkdir(path)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { 'dsbp-foo': { type: 'streamable-http', url: 'https://example.org/rpc' } } }))
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  assert.equal(record.components[0].shortName, 'dsbp-foo')
  const key = record.components[0].key

  // A remote catalog refresh introducing an uninstalled MCP entry `mcp:foo` (`dsbp-foo`) must not break resolveComponent.
  catalogPayload = {
    version: 1,
    plugins: [{
      id: 'mcp:foo', name: 'Foo', kind: 'mcp', category: 'tools',
      install: { mcp: { transport: 'streamable-http', url: 'https://other.example/mcp' } },
    }],
  }
  await rt.pluginEndpoint('catalog-refresh', {})
  assert.ok(await rt.plugins.managed.store.resolveComponent(key))

  // Saving a custom MCP with name/slug `foo` must avoid colliding with `dsbp-foo` (auto-suffixes new ID).
  const saved = await rt.pluginEndpoint('custom-save', {
    kind: 'mcp', name: 'foo', slug: 'foo', mcp: { transport: 'streamable-http', url: 'https://custom.example/mcp' },
  })
  assert.notEqual(saved.entry.id, 'mcp:foo')
  assert.ok(await rt.plugins.managed.store.resolveComponent(key))

  // Explicit colliding edit ID must be refused.
  await assert.rejects(rt.pluginEndpoint('custom-save', {
    kind: 'mcp', id: 'mcp:foo', name: 'foo', mcp: { transport: 'streamable-http', url: 'https://custom.example/mcp' },
  }), { code: 'bot/refused' })

  // A runtime collision in manual capabilities surfaces as a conflict in plugins view.
  rt.state.capabilities.items['dsbp-foo'] = { kind: 'skill', name: 'dsbp-foo', content: 'manual' }
  const listed = await rt.pluginEndpoint('list', {})
  assert.equal(listed.managed[0].components[0].conflict, 'manual')
  assert.equal(listed.managed[0].components[0].reason, 'conflict')
})

test('policy-ineligible hidden group session does not poison Bot-level capability status', async t => {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-group-status-'))
  const ctx = fakeContext()
  t.after(async () => {
    await ctx.dispose()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home, github: false, pluginFetch: async () => { throw new Error('offline') } })
  await rt.load()
  const path = join(home, 'source')
  await mkdir(join(path, 'skills', 'notes'), { recursive: true })
  await writeFile(join(path, 'plugin.json'), JSON.stringify({
    $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'kit', version: '1',
  }))
  await writeFile(join(path, 'skills', 'notes', 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\nRead')
  const { preview } = await rt.pluginEndpoint('preview', { path })
  const { managed: [record] } = await rt.pluginEndpoint('install-managed', { path, fingerprint: preview.fingerprint })
  const component = record.components[0].key
  const dmSessionId = 'dm-alice'
  const groupSessionId = 'grp-ro-alice'
  // Private Bot: managed skill is eligible in DM, but policy-ineligible in group sessions.
  rt.state.bots.alice = { id: 'alice', name: 'Alice', sessionId: dmSessionId, permission: 'workspace-write', private: true, capabilities: ['notes'] }
  rt.state.rooms.ro = { id: 'ro', name: 'ReadOnly', permission: 'read-only', members: ['alice'], sessions: { alice: groupSessionId } }
  rt.chatOwners.set(dmSessionId, 'alice')
  rt.groupOwners.set(groupSessionId, { botId: 'alice', roomId: 'ro' })
  await rt.pluginEndpoint('grant-managed', {
    sourceId: record.sourceId, expectedGeneration: 1, component, botId: 'alice', target: component,
  })
  const dmTools = { register: () => () => {} }
  const { Context } = await import('@deepseek-ai/cordis')
  const { createScope } = await import('@deepseek-ai/dsh-scope')
  const { SkillRegistry } = await import('@deepseek-ai/dsh-skill')
  const host = new Context()
  await host.plugin(SkillRegistry).await()
  host.provide('tools'); host.set('tools', dmTools)
  let dmScope, groupScope
  await host.inject({ skills: null, tools: null }, scoped => {
    dmScope = createScope(scoped, { id: dmSessionId })
    groupScope = createScope(scoped, { id: groupSessionId })
  }).await()
  t.after(async () => { await host.fiber.dispose() })
  const dmAgent = { session: { id: dmSessionId, cwd: home }, ctx: dmScope.ctx }
  const groupAgent = { session: { id: groupSessionId, cwd: home }, ctx: groupScope.ctx }
  rt.resolveAgent = async id => (id === dmSessionId ? dmAgent : id === groupSessionId ? groupAgent : undefined)
  // Mount DM first -> ready; then reconcile policy-ineligible group session -> session-only error.
  await rt.ensureCapabilities(dmSessionId)
  assert.deepEqual(rt.capabilityStatusesView().alice.notes, { state: 'ready' })
  await rt.ensureCapabilities(groupSessionId)
  // Unfiltered Bot-level view stays ready (group session policy denial is session-only).
  assert.deepEqual(rt.capabilityStatusesView().alice.notes, { state: 'ready' })
  // Session-filtered view for the group still surfaces the error without internal flags.
  assert.deepEqual(
    rt.capabilityStatusesView(new Map([['alice', new Set([groupSessionId])]])).alice.notes,
    { state: 'error', error: 'Managed capability unavailable for this session' },
  )
})

test('concurrent refresh across epoch++ and ESTALE during install upgrade does not strand pending denial', async t => {
  const original = {
    sourceId: 'kit', generation: 1, fingerprint: 'rev-1',
    components: [{ key: 'notes', type: 'skill', id: 'notes', shortName: 'notes' }],
    grants: [{ component: 'notes', subject: { kind: 'bot', id: 'reader' }, operation: 'skill.read', generation: 1 }],
  }
  let disk = structuredClone(original)
  let listCall = 0
  const staleList = Promise.withResolvers()
  const writeStarted = Promise.withResolvers()
  const writeHold = Promise.withResolvers()
  const store = {
    async list() {
      listCall += 1
      if (listCall === 2) return staleList.promise
      return [disk]
    },
    async setGrants() {
      writeStarted.resolve()
      return writeHold.promise
    },
  }
  const rt = { readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const grants = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(grants.dispose)
  await grants.managed.refresh()

  // Start a slow refresh at epoch 0, then revoke + concurrent upgrade to rev-2 with empty grants.
  const slowRefresh = grants.managed.refresh()
  const revoke = assert.rejects(grants.endpoint('revoke-managed', { sourceId: 'kit', expectedGeneration: 1, component: 'notes', botId: 'reader' }))
  await writeStarted.promise
  disk = { ...structuredClone(original), generation: 2, fingerprint: 'rev-2', grants: [] }
  await grants.installed([disk], original)
  writeHold.reject(Object.assign(new Error('stale'), { code: 'ESTALE' }))
  staleList.resolve([structuredClone(original)])
  await Promise.all([slowRefresh, revoke])
  assert.equal(grants.managed.pending('kit'), false, 'superseded denial must clear from pending immediately')
})

test('private Bots are refused when describing or granting managed MCP components', async t => {
  const original = {
    sourceId: 'kit', generation: 1, fingerprint: 'rev-1',
    components: [{ key: 'mcp-key', type: 'mcp', id: 'demo', shortName: 'demo', conflict: null }],
    grants: [],
  }
  const store = {
    async list() { return [original] },
    async resolveComponent() { throw new Error('must not resolve or create data dir for private Bot MCP') },
    async setGrants() { throw new Error('must not persist grant for private Bot MCP') },
  }
  const rt = {
    readOnly() {},
    botOf: id => ({ id, private: id === 'secret-bot' }),
    teamWriteLease: () => ({}),
    assertTeamWriteLease() {},
  }
  const grants = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(grants.dispose)
  await grants.managed.refresh()
  const base = { sourceId: 'kit', expectedGeneration: 1, component: 'mcp-key', botId: 'secret-bot', operations: ['tools/list'] }
  await assert.rejects(grants.endpoint('describe-managed', base), /refused|denied|allowed|Managed/i)
  await assert.rejects(grants.endpoint('grant-managed', { ...base, target: 'https://example.org/mcp' }), /refused|denied|allowed|Managed/i)
})
