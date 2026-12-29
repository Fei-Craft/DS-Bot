import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createManagedGrants } from '../src/host/plugins/managed-grants.js'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { stagePlugin } from '../src/host/plugins/managed-snapshot.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-recovery-'))
  t.after(() => rm(home, { recursive: true, force: true, maxRetries: 5 }))
  const root = join(home, 'managed-plugins')
  const store = createManagedInstallStore({ root, assertWritable() {} })
  const path = join(home, 'source')
  await mkdir(path)
  const schema = 'https://agent-plugins.org/schemas/1.0.0/'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { review: { type: 'stdio', command: 'example' } } }))
  const { fingerprint } = await previewPluginDirectory(path)
  const first = await store.install({ path, fingerprint })
  const component = first.components[0].key
  const grants = ['alice', 'bob'].map(id => ({ subject: { kind: 'bot', id }, component, revision: fingerprint,
    operation: 'connect', target: 'example', purpose: 'review', generation: first.generation + 1 }))
  const sourceId = first.sourceId
  const record = await store.setGrants({ sourceId, expectedGeneration: first.generation, grants })
  const rt = { home, readOnly() {}, botOf: id => ({ id }), teamWriteLease: () => ({}), assertTeamWriteLease() {} }
  const { managed, endpoint, dispose } = createManagedGrants(rt, () => store, { load() {}, evaluate() {} })
  t.after(dispose)
  await managed.refresh()
  const data = managed.dataDirectory(record, 'alice')
  await mkdir(data, { recursive: true })
  await writeFile(join(data, 'history'), 'saved')
  const body = { sourceId, expectedGeneration: record.generation, component, botId: 'alice' }
  return { root, store, path, record, data, managed, endpoint, body }
}

test('data staging skips a directory link while package staging rejects it', async t => {
  const { root, path, data } = await fixture(t)
  await symlink(path, join(data, 'link'), 'junction')
  const copy = await mkdtemp(join(root, 'copy-'))
  await stagePlugin(data, copy, undefined, { data: true })
  assert.deepEqual(await readdir(copy), ['history'])
  assert.equal(await readFile(join(copy, 'history'), 'utf8'), 'saved')
  await assert.rejects(stagePlugin(data, await mkdtemp(join(root, 'stage-'))), /Unsafe plugin entry/)
})

test('failed update preserves live data and revalidates prior grants', async t => {
  const { store, path, record, data, endpoint, body } = await fixture(t)
  await mkdir(join(data, ...Array(33).fill('d')), { recursive: true })
  const { token } = await endpoint('preview-change-managed', { ...body, change: 'update-managed' })
  // Mutate the source after preview so update-managed fails and rolls back cleanly.
  await writeFile(join(path, 'changed'), 'mismatch')
  await assert.rejects(endpoint('update-managed', { ...body, token }), { code: 'bot/refused' })
  const [current] = await store.list()
  assert.equal(current.snapshot, record.snapshot)
  assert.equal(current.generation, record.generation + 1)
  assert.deepEqual(current.grants, record.grants.map(g => ({ ...g, generation: current.generation })))
  assert.equal(await readFile(join(data, 'history'), 'utf8'), 'saved')
})

test('corrupt snapshots allow strict grant reductions but no new access', async t => {
  const { root, store, record, managed, endpoint, body } = await fixture(t)
  await writeFile(join(root, record.snapshot, 'plugin.json'), '{}')
  const changed = { ...record.grants[0], target: 'different', generation: record.generation + 1 }
  await assert.rejects(store.setGrants({ ...body, grants: [changed] }))
  await endpoint('revoke-managed', body)
  assert.deepEqual((await store.list())[0].grants.map(g => g.subject.id), ['bob'])
  assert.equal(managed.pending(body.sourceId), false)
})

test('failed partial revoke blocks access without retrying a corrupt snapshot and allows reviewed uninstall', async t => {
  const { root, store, record, managed, endpoint, body } = await fixture(t)
  await writeFile(join(root, record.snapshot, 'plugin.json'), '{}')
  t.mock.timers.enable({ apis: ['setTimeout'] })
  const writes = t.mock.method(store, 'setGrants', async () => { throw new Error('Permanent failure') })
  await assert.rejects(endpoint('revoke-managed', body), { code: 'bot/refused' })
  t.mock.timers.tick(5000)
  assert.equal(writes.mock.callCount(), 1)
  assert.equal(managed.enabled(record, body.component, 'alice'), false)
  const review = await endpoint('preview-change-managed', { ...body, change: 'uninstall-managed' })
  assert.equal(review.before, null)
  const { managed: [removed] } = await endpoint('uninstall-managed', { ...body, token: review.token })
  assert.equal(removed.removed, true)
  assert.equal(managed.pending(body.sourceId), false)
})

test('partial revoke retries transient storage errors and keeps the other grant', async t => {
  const { store, managed, endpoint, body } = await fixture(t)
  t.mock.timers.enable({ apis: ['setTimeout'] })
  t.mock.method(store, 'setGrants', async () => { throw Object.assign(new Error('busy'), { code: 'EBUSY' }) }, { times: 1 })
  await assert.rejects(endpoint('revoke-managed', body), { code: 'bot/refused' })
  const saved = Promise.withResolvers()
  managed.subscribe(() => saved.resolve())
  t.mock.timers.tick(1000)
  await saved.promise
  assert.equal(managed.pending(body.sourceId), false)
  assert.deepEqual((await store.list())[0].grants.map(g => g.subject.id), ['bob'])
})
