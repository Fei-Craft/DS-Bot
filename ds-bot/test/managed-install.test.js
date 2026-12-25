import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'managed')
  const open = options => createManagedInstallStore({ root, assertWritable() {}, ...options })
  async function candidate(folder, names = ['review'], version = '1', name = 'kit') {
    const path = join(home, folder)
    await mkdir(path, { recursive: true })
    const schema = 'https://agent-plugins.org/schemas/1.0.0/'
    await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name, version }))
    await writeFile(join(path, 'mcp.json'), JSON.stringify({
      $schema: schema + 'mcp.schema.json',
      mcpServers: Object.fromEntries(names.map(id => [id, { type: 'stdio', command: 'example', args: ['${PLUGIN_DATA}'] }])),
    }))
    return preview(path)
  }
  return { root, home, open, candidate, store: open() }
}

async function preview(path) {
  return { path, fingerprint: (await previewPluginDirectory(path)).fingerprint }
}

const current = record => ({ sourceId: record.sourceId, expectedGeneration: record.generation })
const item = (record, id) => record.components.find(c => c.id === id)
const grant = record => ({
  subject: { kind: 'bot', id: 'reader' }, component: record.components[0].key, revision: record.fingerprint,
  operation: 'call', target: 'example', purpose: 'review', generation: record.generation + 1,
})

test('legacy directory installs once across concurrent writers and recovers offline with nested resources', async t => {
  const { root, candidate, store, open } = await fixture(t)
  const { path } = await candidate('a')
  const skill = join(path, 'skills', 'notes')
  await mkdir(join(skill, 'refs'), { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\n')
  await writeFile(join(skill, 'refs', 'guide'), 'original')
  const input = await preview(path)
  const [a, b] = await Promise.all([store.install(input), open().install(input)])
  assert.deepEqual(a, b)
  assert.deepEqual(a.grants, [])
  assert.deepEqual(item(a, 'review').dependencies, ['PLUGIN_DATA'])
  assert.equal(item(a, 'notes').owner, a.sourceId)
  await rm(path, { recursive: true })
  assert.deepEqual(await open().recover(), [a])
  const asset = join(root, a.snapshot, 'skills', 'notes', 'refs', 'guide')
  assert.equal(await readFile(asset, 'utf8'), 'original')
  await writeFile(asset, 'tampered')
  await assert.rejects(open().recover(), /snapshot changed/)
})

test('preview mismatch, replaced directory and empty package cannot publish a record', async t => {
  const { candidate, store, home } = await fixture(t)
  const input = await candidate('a')
  await writeFile(join(input.path, 'extra'), 'changed')
  await assert.rejects(store.install(input), /changed since preview/)
  await rename(input.path, join(home, 'moved'))
  await symlink(join(home, 'moved'), input.path, 'junction')
  await assert.rejects(store.install(input), /links|directory/)
  await assert.rejects(store.install(await candidate('empty', [])), /No usable/)
  assert.deepEqual(await store.list(), [])
})

test('cross-type component IDs reserve distinct names before commit', async t => {
  const { candidate, store } = await fixture(t)
  const { path } = await candidate('a', ['notes'])
  const skill = join(path, 'skills', 'notes')
  await mkdir(skill, { recursive: true })
  await writeFile(join(skill, 'SKILL.md'), '---\nname: notes\ndescription: Notes\n---\n')
  const result = await store.install(await preview(path))
  assert.equal(result.components.length, 2)
  assert.equal(new Set(result.components.map(c => c.shortName)).size, 2)
  assert.deepEqual(result.components.map(c => Boolean(c.conflict)).sort(), [false, true])
})

test('symlinked ancestors work for preview and recovery but linked roots and descendants are rejected', async t => {
  const { home, root, open, candidate } = await fixture(t)
  await mkdir(join(home, 'real'))
  await symlink(join(home, 'real'), join(home, 'alias'), 'junction')
  const source = await candidate('alias/source')
  const store = open({ root: join(home, 'alias', 'managed') })
  const canonical = open({ root: join(home, 'real', 'managed') })
  const direct = await preview(join(home, 'real', 'source'))
  const [record, same] = await Promise.all([store.install(source), canonical.install(direct)])
  assert.deepEqual(same, record)
  assert.deepEqual(await store.recover(), [record])
  await symlink(join(home, 'real', 'managed'), root, 'junction')
  await assert.rejects(open().recover(), /directory without links/)
  const snapshot = join(home, 'real', 'managed', record.snapshot)
  await rename(snapshot, snapshot + '-moved')
  await symlink(snapshot + '-moved', snapshot, 'junction')
  await assert.rejects(store.recover(), /directory without links/)
})

test('commit failure after staging removes the candidate and preserves the previous selection and grants', async t => {
  const { root, open, candidate, store } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const approved = await store.setGrants({ ...current(first), grants: [grant(first)] })
  const files = await readdir(root)
  const failing = open({ occupied: async () => { throw new Error('registry unavailable') } })
  const input = { ...await candidate('a', ['next'], '2'), ...current(approved) }
  await assert.rejects(failing.install(input), /registry unavailable/)
  assert.deepEqual(await readdir(root), files)
  const broken = open({ assertWritable() {
    if (readdirSync(root).some(name => name.startsWith('index.json.'))) throw new Error('lost lease')
  } })
  await assert.rejects(broken.install(input), /lost lease/)
  assert.deepEqual(await readdir(root), files)
  assert.deepEqual(await open().recover(), [approved])
})

test('failed replacement cleanup preserves both snapshots and leaves the new selection committed', async t => {
  const { root, store, candidate } = await fixture(t)
  const old = await store.install(await candidate('a'))
  const input = { ...await candidate('a', ['next'], '2'), ...current(old) }
  const failure = new Error('cleanup pending')
  const receipt = await store.install(input, undefined, async () => { throw failure })
  assert.equal(receipt.cleanupPending, true)
  assert.equal(receipt.generation, old.generation + 1)
  const [next] = await store.recover()
  assert.equal(next.fingerprint, input.fingerprint)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', old.snapshot, next.snapshot].sort())
})

test('distinct sources, reserved names, case collisions and reordered manifests preserve ownership', async t => {
  const { open, candidate } = await fixture(t)
  const store = open({ occupied: () => [{ type: 'skill', id: 'manual', owner: 'manual' }] })
  const [a, b] = await Promise.all([store.install(await candidate('a', ['review', 'mail', 'manual', 'other'])),
    store.install(await candidate('b', ['review', 'Review', 'usable']))])
  assert.notEqual(a.sourceId, b.sourceId)
  assert.equal(item(a, 'mail').conflict, 'connector')
  assert.equal(item(a, 'manual').conflict, 'manual')
  assert.equal(item(b, 'review').conflict, item(a, 'review').key)
  assert.equal(item(b, 'Review').conflict, item(a, 'review').key)
  assert.equal(item(b, 'usable').conflict, null)
  const names = [...a.components, ...b.components].map(c => c.shortName.toLowerCase())
  assert.equal(new Set(names).size, names.length)
  const reordered = await store.install({ ...await candidate('a', ['other', 'manual', 'mail', 'review'], '2'), ...current(a) })
  for (const c of a.components) assert.deepEqual(item(reordered, c.id), c)
  assert.deepEqual((await open().list()).find(r => r.sourceId === b.sourceId), b)
})

test('removed references stay reserved, returning components keep identity and require fresh approval', async t => {
  const { store, candidate } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const approved = await store.setGrants({ ...current(first), grants: [grant(first)] })
  const next = await candidate('a', ['next'], '2')
  await assert.rejects(store.install(next), /original/)
  const changed = await store.install({ ...next, ...current(approved) })
  assert.deepEqual(changed.grants, [])
  assert.deepEqual(changed.tombstones, first.components)
  const other = await store.install(await candidate('b'))
  assert.equal(other.components[0].conflict, first.components[0].key)
  assert.equal(await store.resolveComponent(first.components[0].key), null)
  assert.equal(await store.resolveComponent(other.components[0].key), null)
  const restored = await store.install({ ...await candidate('a'), ...current(changed) })
  assert.deepEqual(restored.components, first.components)
  assert.deepEqual(restored.grants, [])
  assert.equal((await store.resolveComponent(first.components[0].key)).revision, restored.fingerprint)
  assert.ok(restored.generation > approved.generation)
  await assert.rejects(store.setGrants({ ...current(approved), grants: approved.grants }), /Stale/)
})

test('migration binds the original record, requires confirmation and discards old approval even for identical bytes', async t => {
  const { store, candidate } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const approved = await store.setGrants({ ...current(first), grants: [grant(first)] })
  const moved = { ...await candidate('b'), ...current(approved) }
  await assert.rejects(store.install(moved), /migration/)
  await assert.rejects(store.install({ ...await candidate('c', ['review'], '1', 'different'), ...current(approved), confirmMigration: true }), /identity/)
  const result = await store.install({ ...moved, confirmMigration: true })
  assert.equal(result.sourceId, first.sourceId)
  assert.deepEqual(result.grants, [])
  assert.equal(result.sourcePath, moved.path)
  assert.deepEqual(await store.recover(), [result])
})

test('grants bind a live component and revision and concurrent decisions cannot overwrite each other', async t => {
  const { store, candidate, open } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const scope = grant(first)
  for (const change of [{ revision: 'stale' }, { component: 'review' }, { generation: 1 }]) {
    await assert.rejects(store.setGrants({ ...current(first), grants: [{ ...scope, ...change }] }), /Invalid/)
  }
  const request = { ...current(first), grants: [scope] }
  const results = await Promise.allSettled([store.setGrants(request), open().setGrants(request)])
  assert.deepEqual(results.map(result => result.status).sort(), ['fulfilled', 'rejected'])
  const won = results.find(result => result.status === 'fulfilled')
  assert.equal(results.find(result => result.status === 'rejected').reason.code, 'ESTALE')
  const revoked = await store.setGrants({ ...current(won.value), grants: [] })
  assert.deepEqual(await open().recover(), [revoked])
  assert.deepEqual((await store.install(await candidate('a'))).grants, [])
})

test('revoking one grant persists even when the snapshot cannot be verified', async t => {
  const { root, candidate, store, open } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const reader = grant(first)
  const other = { ...reader, subject: { kind: 'bot', id: 'other' } }
  const approved = await store.setGrants({ ...current(first), grants: [reader, other] })
  const path = join(root, first.snapshot, 'mcp.json')
  const original = await readFile(path)
  await writeFile(path, '{}')
  const retained = { ...other, generation: approved.generation + 1 }
  await assert.rejects(store.setGrants({ ...current(approved), grants: [{ ...retained, operation: 'new' }] }), /snapshot changed/)
  const revoked = await store.setGrants({ ...current(approved), grants: [retained] })
  await writeFile(path, original)
  assert.deepEqual(await open().recover(), [revoked])
  assert.deepEqual(revoked.grants, [retained])
})

test('a second preview after staging detects a resource changed during the transaction', async t => {
  const { root, candidate, open } = await fixture(t)
  const input = await candidate('a')
  let count = 0
  const store = open({ assertWritable() {
    if (++count === 2) writeFileSync(join(input.path, 'replaced'), 'later')
  } })
  await assert.rejects(store.install(input), /changed since preview/)
  assert.deepEqual(await readdir(root), [])
})

test('a damaged snapshot needs the original record for repair and loses all grants', async t => {
  const { store, candidate, root } = await fixture(t)
  const input = await candidate('a')
  const first = await store.install(input)
  const approved = await store.setGrants({ ...current(first), grants: [grant(first)] })
  await rm(join(root, first.snapshot), { recursive: true })
  await assert.rejects(store.install(input))
  await assert.rejects(store.install({ ...input, ...current(first) }), /Stale/)
  const repaired = await store.install({ ...input, ...current(approved) })
  assert.equal(repaired.sourceId, first.sourceId)
  assert.deepEqual(repaired.grants, [])
  assert.deepEqual(await store.recover(), [repaired])
})
