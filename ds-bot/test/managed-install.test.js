import assert from 'node:assert/strict'
import { readdirSync, writeFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CONNECTOR_IDS } from '../src/host/capabilities.js'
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

test('linked ancestors share one managed store and source without allowing linked roots', async t => {
  const { root, home, open, candidate, store } = await fixture(t)
  const alias = join(home, 'alias')
  await symlink(home, alias, 'junction')
  const aliased = open({ root: join(alias, 'managed') })
  const input = await candidate('a')
  const [first, duplicate] = await Promise.all([
    aliased.install({ ...input, path: join(alias, 'a') }),
    store.install(input),
  ])
  assert.deepEqual(duplicate, first)
  assert.equal(first.sourcePath, input.path)
  assert.deepEqual(await aliased.recover(), [first])
  const linkedRoot = join(home, 'linked-managed')
  await symlink(root, linkedRoot, 'junction')
  await assert.rejects(open({ root: linkedRoot }).list(), /Unsafe managed plugin index/)
})

test('a connector registered later blocks runtime resolution without renaming the component on update', async t => {
  const { store, candidate } = await fixture(t)
  const name = 'managed-test-connector'
  const first = await store.install(await candidate('a', [name]))
  const original = item(first, name)
  assert.ok(await store.resolveComponent(original.key))
  CONNECTOR_IDS.add(name)
  t.after(() => CONNECTOR_IDS.delete(name))
  assert.equal(await store.resolveComponent(original.key), null)
  const updated = await store.install({ ...await candidate('a', [name], '2'), ...current(first) })
  assert.equal(item(updated, name).shortName, original.shortName)
  assert.equal(item(updated, name).conflict, 'connector')
  assert.equal(await store.resolveComponent(original.key), null)
})

test('mixed packages keep both components when a skill and server share an ID', async t => {
  const { candidate, store } = await fixture(t)
  const { path } = await candidate('mixed')
  const dir = join(path, 'skills', 'review')
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'SKILL.md'), '---\nname: review\ndescription: Review\n---\n')
  const { components } = await store.install(await preview(path))
  const skill = components.find(c => c.type === 'skill')
  const server = components.find(c => c.type === 'mcp')
  assert.equal(skill.shortName, 'review')
  assert.notEqual(server.shortName, skill.shortName)
  assert.equal(server.conflict, skill.key)
  assert.equal(await store.resolveComponent(server.key), null)
})

test('a hashed short name cannot hide a later connector or manual ID collision', async t => {
  const { open, candidate } = await fixture(t)
  const occupied = []
  const store = open({ occupied: () => occupied })
  const { components: [component] } = await store.install(await candidate('kit', ['ExampleTool']))
  assert.ok(await store.resolveComponent(component.key))
  occupied.push({ id: 'exampletool', owner: 'manual' })
  assert.equal(await store.resolveComponent(component.key), null)
  occupied.pop()
  CONNECTOR_IDS.add('exampletool')
  t.after(() => CONNECTOR_IDS.delete('exampletool'))
  assert.equal(await store.resolveComponent(component.key), null)
})

test('case-insensitive IDs are owned even when the first ID needs a hashed short name', async t => {
  const { store, candidate } = await fixture(t)
  const first = await store.install(await candidate('a', ['Review']))
  assert.match(item(first, 'Review').shortName, /^plugin-/)
  const second = await store.install(await candidate('b', ['review']))
  assert.equal(item(second, 'review').conflict, item(first, 'Review').key)
  assert.notEqual(item(second, 'review').shortName, 'review')
})

test('an older package cannot take a folded ID from the component it conflicts with', async t => {
  const { store, candidate } = await fixture(t)
  let a = await store.install(await candidate('a', ['notes']))
  let b = await store.install(await candidate('b', ['Review']))
  const owner = item(b, 'Review')
  assert.match(owner.shortName, /^plugin-/)

  a = await store.install({ ...await candidate('a', ['notes', 'review'], '2'), ...current(a) })
  assert.equal(item(a, 'review').conflict, owner.key)
  b = await store.install({ ...await candidate('b', ['Review'], '2'), ...current(b) })
  assert.deepEqual(item(b, 'Review'), owner)
  a = await store.install({ ...await candidate('a', ['notes', 'review'], '3'), ...current(a) })
  assert.equal(item(a, 'review').conflict, owner.key)

  b = await store.install({ ...await candidate('b', ['other'], '3'), ...current(b) })
  assert.deepEqual(b.tombstones, [owner])
  a = await store.install({ ...await candidate('a', ['notes', 'review'], '4'), ...current(a) })
  assert.equal(item(a, 'review').conflict, owner.key)
  b = await store.install({ ...await candidate('b', ['Review'], '4'), ...current(b) })
  assert.deepEqual(item(b, 'Review'), owner)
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
  const won = results.filter(result => result.status === 'fulfilled')
  const lost = results.filter(result => result.status === 'rejected')
  assert.equal(won.length, 1)
  assert.equal(lost.length, 1)
  assert.match(lost[0].reason.message, /Stale/)
  const revoked = await store.setGrants({ ...current(won[0].value), grants: [] })
  assert.deepEqual(await open().recover(), [revoked])
  assert.deepEqual((await store.install(await candidate('a'))).grants, [])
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

test('grant publication returns the visible generation when directory sync fails, including revocation', async t => {
  const { store, open, candidate } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const failing = open({ syncIndexDirectory: async () => { throw new Error('directory sync failed') } })
  let previous = first
  for (const grants of [[grant(first)], []]) {
    const request = { ...current(previous), grants }
    const result = await failing.setGrants(request)
    assert.equal(result.durabilityPending, true)
    assert.equal(result.generation, previous.generation + 1)
    const [visible] = await store.list()
    assert.deepEqual(result, { ...visible, durabilityPending: true })
    assert.deepEqual(visible.grants, grants)
    await assert.rejects(store.setGrants(request), /Stale/)
    previous = visible
  }
  assert.deepEqual(await store.recover(), [previous])
})

test('explicit unchanged repair refreshes conflicts without reviving grants or replacing the snapshot', async t => {
  const { open, candidate } = await fixture(t)
  const occupied = []
  const store = open({ occupied: () => occupied })
  const input = await candidate('a', ['review', 'notes'])
  const first = await store.install(input)
  const approved = await store.setGrants({ ...current(first), grants: [grant(first), { ...grant(first), component: item(first, 'notes').key }] })
  occupied.push({ id: 'review', owner: 'manual' })
  assert.deepEqual(await store.install(input), approved)
  const blocked = await store.install({ ...input, ...current(approved) })
  assert.equal(item(blocked, 'review').conflict, 'manual')
  assert.equal(blocked.generation, approved.generation + 1)
  assert.equal(blocked.snapshot, approved.snapshot)
  assert.deepEqual(blocked.grants, [{ ...approved.grants[1], generation: blocked.generation }])
  assert.deepEqual(await open().list(), [blocked])
  assert.deepEqual(await store.install({ ...input, ...current(blocked) }), blocked)
  occupied.pop()
  const available = await store.install({ ...input, ...current(blocked) })
  assert.deepEqual(available.components, first.components)
  assert.equal(available.grants.length, 1)
  assert.equal(available.grants[0].component, item(first, 'notes').key)
  assert.deepEqual(await store.recover(), [available])
})

test('directory flush failure after publication reports the current generation and keeps both snapshots', async t => {
  const { root, candidate, store, open } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const input = { ...await candidate('a', ['next'], '2'), ...current(first) }
  const failing = open({ syncIndexDirectory: async () => { throw new Error('directory flush failed') } })
  const published = await failing.install(input)
  assert.equal(published.durabilityPending, true)
  assert.equal(published.generation, first.generation + 1)
  const [visible] = await open().list()
  assert.equal(visible.generation, published.generation)
  assert.equal(visible.fingerprint, input.fingerprint)
  await assert.rejects(failing.install(input), /Stale plugin generation/)
  const retry = { ...input, ...current(visible) }
  assert.deepEqual(await failing.install(retry), published)
  await assert.rejects(failing.recover(), /directory flush failed/)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', first.snapshot, visible.snapshot].sort())
  assert.deepEqual(await store.install(retry), visible)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', visible.snapshot].sort())
})

test('updates retire snapshots and recovery removes only unreferenced snapshot directories', async t => {
  const { store, candidate, root, home } = await fixture(t)
  assert.deepEqual(await store.recover(), [])
  const first = await store.install(await candidate('a'))
  const updated = await store.install({ ...await candidate('a', ['next'], '2'), ...current(first) })
  assert.deepEqual((await readdir(root)).sort(), ['index.json', updated.snapshot].sort())
  await mkdir(join(root, 'snapshot-orphan'))
  assert.deepEqual(await store.install(await candidate('a', ['next'], '2')), updated)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', updated.snapshot].sort())
  await mkdir(join(root, 'snapshot-orphan'))
  await mkdir(join(root, 'unrelated'))
  await symlink(home, join(root, 'snapshot-linked'), 'junction')
  assert.deepEqual(await store.recover(), [updated])
  assert.deepEqual((await readdir(root)).sort(), ['index.json', updated.snapshot, 'snapshot-linked', 'unrelated'].sort())
})

test('snapshot verification rejects executable-bit changes and permits explicit repair', { skip: process.platform === 'win32' }, async t => {
  const { store, candidate, root } = await fixture(t)
  const { path } = await candidate('a')
  await writeFile(join(path, 'tool'), 'utility')
  await chmod(join(path, 'tool'), 0o700)
  const input = await preview(path)
  const first = await store.install(input)
  await chmod(join(root, first.snapshot, 'tool'), 0o600)
  await assert.rejects(store.resolveComponent(first.components[0].key), /snapshot changed/)
  const repaired = await store.install({ ...input, ...current(first) })
  assert.equal(repaired.components[0].key, first.components[0].key)
  assert.deepEqual(await store.recover(), [repaired])
})

test('post-rename directory sync failure preserves published snapshot and skips cleanup until durable', async t => {
  const { root, candidate, store, open } = await fixture(t)
  const first = await store.install(await candidate('a'))
  const input = { ...await candidate('a', ['next'], '2'), ...current(first) }
  const failing = open({ syncIndexDirectory: async () => { throw new Error('directory flush failed') } })
  const published = await failing.install(input)
  assert.equal(published.durabilityPending, true)
  assert.equal(published.generation, first.generation + 1)
  const [visible] = await open().list()
  assert.equal(visible.snapshot, published.snapshot)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', first.snapshot, visible.snapshot].sort())
  const granted = await failing.setGrants({ ...current(visible), grants: [grant(visible)] })
  assert.equal(granted.durabilityPending, true)
  assert.equal(granted.generation, visible.generation + 1)
  await assert.rejects(failing.recover(), /directory flush failed/)
  assert.deepEqual(await store.recover(), [(await open().list())[0]])
  assert.deepEqual((await readdir(root)).sort(), ['index.json', visible.snapshot].sort())
})

test('recovery cleans crash-orphaned index temp files and tolerates unsupported dir fsync', async t => {
  const { root, candidate, open } = await fixture(t)
  const posixNoDirSync = open({ syncIndexDirectory: async () => false, platform: 'linux' })
  const first = await posixNoDirSync.install(await candidate('a'))
  const second = await posixNoDirSync.install({ ...await candidate('a', ['next'], '2'), ...current(first) })
  const orphanTemp = join(root, 'index.json.11111111-2222-3333-4444-555555555555')
  await writeFile(orphanTemp, '{"partial":true}')
  await mkdir(join(root, 'snapshot-orphan'))
  assert.deepEqual(await posixNoDirSync.recover(), [second])
  // On POSIX without dir fsync, crash-orphaned index temp files are still removed
  // while superseded/unreferenced snapshots stay intact until sync is confirmed.
  assert.deepEqual((await readdir(root)).sort(), ['index.json', first.snapshot, second.snapshot, 'snapshot-orphan'].sort())
  const winNoDirSync = open({ syncIndexDirectory: async () => false, platform: 'win32' })
  await writeFile(orphanTemp, '{"partial":true}')
  assert.deepEqual(await winNoDirSync.recover(), [second])
  assert.deepEqual((await readdir(root)).sort(), ['index.json', second.snapshot].sort())
})

test('generation overflow is rejected via nextPluginGeneration with bot/refused code', async t => {
  const { store, candidate, root } = await fixture(t)
  const input = await candidate('a')
  const first = await store.install(input)
  const index = join(root, 'index.json')
  const parsed = JSON.parse(await readFile(index, 'utf8'))
  parsed.records[0].generation = Number.MAX_SAFE_INTEGER
  await writeFile(index, JSON.stringify(parsed))
  await assert.rejects(
    store.setGrants({ sourceId: first.sourceId, expectedGeneration: Number.MAX_SAFE_INTEGER, grants: [] }),
    error => error instanceof RangeError && error.code === 'bot/refused' && /Invalid or exhausted plugin generation/.test(error.message),
  )
})

test('setGrants rechecks occupied names and connector IDs before persisting grants', async t => {
  const { open, candidate } = await fixture(t)
  const occupied = []
  const store = open({ occupied: () => occupied })
  const first = await store.install(await candidate('a', ['review']))
  occupied.push({ id: 'review', owner: 'manual' })
  await assert.rejects(
    store.setGrants({ ...current(first), grants: [grant(first)] }),
    { code: 'bot/refused', message: /conflicted/ },
  )
  occupied.pop()
  CONNECTOR_IDS.add('review')
  t.after(() => CONNECTOR_IDS.delete('review'))
  await assert.rejects(
    store.setGrants({ ...current(first), grants: [grant(first)] }),
    { code: 'bot/refused', message: /conflicted/ },
  )
})

test('first install flushes both managed-plugins root and its parent directory before clearing durabilityPending', async t => {
  const { root, candidate, open } = await fixture(t)
  const synced = []
  let failParent = true
  const store = open({
    syncIndexDirectory: async dir => {
      synced.push(dir)
      if (failParent && dir !== root) throw new Error('parent sync failed')
      return true
    },
  })
  const input = await candidate('a')
  const first = await store.install(input)
  assert.equal(first.durabilityPending, true)
  assert.equal(synced.length, 2)
  assert.equal(synced[0], root)
  assert.notEqual(synced[1], root)
  failParent = false
  const retry = await store.install({ ...input, ...current(first) })
  assert.equal(retry.durabilityPending, undefined)

  // On POSIX, unsupported directory sync (`false`) accepts the publish without deleting
  // superseded fallback snapshots in either install or recovery until sync succeeds.
  const posixUnsupported = open({ syncIndexDirectory: async () => false, platform: 'linux' })
  const v2 = await posixUnsupported.install({ ...await candidate('a', ['review', 'notes'], '2'), ...current(retry) })
  assert.equal(v2.durabilityPending, undefined)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', retry.snapshot, v2.snapshot].sort())
  assert.deepEqual(await posixUnsupported.recover(), [v2])
  assert.deepEqual((await readdir(root)).sort(), ['index.json', retry.snapshot, v2.snapshot].sort())

  // Once directory sync is confirmed (`true`), recovery retires the superseded snapshot.
  assert.deepEqual(await open({ syncIndexDirectory: async () => true, platform: 'linux' }).recover(), [v2])
  assert.deepEqual((await readdir(root)).sort(), ['index.json', v2.snapshot].sort())

  // On Windows, `syncDir` always returns `false` (documented platform exception), so cleanup still proceeds.
  const winStore = open({ syncIndexDirectory: async () => false, platform: 'win32' })
  const v3 = await winStore.install({ ...await candidate('a', ['review', 'notes', 'extra'], '3'), ...current(v2) })
  assert.equal(v3.durabilityPending, undefined)
  assert.deepEqual((await readdir(root)).sort(), ['index.json', v3.snapshot].sort())
  await mkdir(join(root, 'snapshot-win001'))
  assert.deepEqual(await winStore.recover(), [v3])
  assert.deepEqual((await readdir(root)).sort(), ['index.json', v3.snapshot].sort())
})
