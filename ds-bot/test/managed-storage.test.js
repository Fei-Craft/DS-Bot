import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, open as openFile, readFile, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { test } from 'node:test'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'

const current = record => ({ sourceId: record.sourceId, expectedGeneration: record.generation })
const change = (record, action, options) => ({ ...current(record), action, stop: async () => {},
  denied: () => false, terminated: () => false, ...options })

async function fixture(t) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-storage-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'managed')
  const open = options => createManagedInstallStore({ root, assertWritable() {}, ...options })
  const store = open()
  async function candidate(version, folder = 'source') {
    const path = join(home, folder)
    await mkdir(path, { recursive: true })
    const schema = 'https://agent-plugins.org/schemas/1.0.0/'
    await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit', version }))
    await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
      mcpServers: { review: { type: 'stdio', command: 'example' } } }))
    return { path, fingerprint: (await previewPluginDirectory(path)).fingerprint }
  }
  const first = await store.install(await candidate('1'))
  const key = first.components[0].key
  const grants = ['alice', 'bob'].map(id => ({ subject: { kind: 'bot', id }, component: key, revision: first.fingerprint,
    operation: 'connect', target: 'example', purpose: 'review', generation: first.generation + 1 }))
  const record = await store.setGrants({ ...current(first), grants })
  const data = join(root, 'data', createHash('sha256').update(JSON.stringify([first.sourceId, 'alice'])).digest('hex'))
  await mkdir(data, { recursive: true })
  await writeFile(join(data, 'history'), 'saved')
  return { root, store, open, candidate, key, record, data }
}

test('stop can resolve a component while the durable transition denies mounts and stale writers', async t => {
  const { root, store, open, candidate, key, record } = await fixture(t)
  const input = await candidate('2')
  const result = await store.change(change(record, 'update-managed', { ...input, async stop() {
    const [offline] = await open().list()
    assert.deepEqual(offline.grants, [])
    assert.ok(offline.generation > record.generation)
    assert.equal(await open().resolveComponent(key), null)
  } }))
  assert.equal(result.version, '2')
  assert.deepEqual(result.grants, [])
  await assert.rejects(store.setGrants({ ...current(record), grants: [] }), /Stale/)
  await rm(input.path, { recursive: true })
  assert.deepEqual(await open().resume(() => false), [result])
  assert.equal((await store.resolveComponent(key)).revision, input.fingerprint)
  assert.deepEqual((await readdir(root)).filter(n => n.startsWith('snapshot-')), [result.snapshot])
})

test('updates leave linked runtime entries untouched and purge rejects a linked data tree', async t => {
  const { root, data, open, record, candidate } = await fixture(t)
  const alias = join(root, '..', 'alias')
  await symlink(join(root, '..'), alias, 'junction')
  let hasFileSymlink = false
  try {
    await symlink(join(data, 'history'), join(data, 'history-link'))
    hasFileSymlink = true
  } catch (error) {
    if (process.platform !== 'win32' || error.code !== 'EPERM') throw error
  }
  await mkdir(join(data, 'linked-dir'))
  await symlink(join(data, 'linked-dir'), join(data, 'linked-dir-alias'), 'junction')
  const store = open({ root: join(alias, 'managed') })
  const updated = await store.change(change(record, 'update-managed', await candidate('2')))
  assert.equal(await readFile(join(data, 'history'), 'utf8'), 'saved')
  if (hasFileSymlink) assert.equal(await readFile(join(data, 'history-link'), 'utf8'), 'saved')
  assert.deepEqual(await readdir(join(data, 'linked-dir-alias')), [])
  assert.deepEqual((await readdir(root)).filter(n => n.startsWith('snapshot-')), [updated.snapshot])
  const dataRoot = join(root, 'data')
  const external = join(root, '..', 'external')
  await rename(dataRoot, external)
  await symlink(external, dataRoot, 'junction')
  await assert.rejects(store.change(change(updated, 'uninstall-managed', { purgeData: true })), /Unsafe managed data directory/)
  assert.equal(await readFile(join(external, basename(data), 'history'), 'utf8'), 'saved')
  await rm(dataRoot, { recursive: true })
  await rename(external, dataRoot)
  const [pending] = await store.list()
  await store.change(change(pending, 'retry-cleanup-managed'))
  await assert.rejects(readdir(data), { code: 'ENOENT' })
})

test('failed update rechecks the old snapshot and filters concurrent denials per Bot', async t => {
  const { open, candidate, record, store } = await fixture(t)
  const failing = open({ occupied() { throw new Error('registry unavailable') } })
  await assert.rejects(failing.change(change(record, 'update-managed', { ...await candidate('2'),
    denied: grant => grant?.subject.id === 'alice' })), /registry unavailable/)
  const [prior] = await store.recover()
  assert.equal(prior.snapshot, record.snapshot)
  assert.ok(prior.generation > record.generation)
  assert.deepEqual(prior.grants, [{ ...record.grants[1], generation: prior.generation }])
  await assert.rejects(failing.change(change(prior, 'update-managed', { ...await candidate('3'), terminated: () => true })))
  assert.deepEqual((await store.list())[0].grants, [])
})

test('rollback does not restore grants from a damaged original snapshot', async t => {
  const { root, open, candidate, record, store } = await fixture(t)
  const failing = open({ occupied() { throw new Error('registry unavailable') } })
  await writeFile(join(root, record.snapshot, 'unexpected'), 'changed')
  await assert.rejects(failing.change(change(record, 'update-managed', await candidate('2'))), /registry unavailable/)
  const [prior] = await store.list()
  assert.equal(prior.snapshot, record.snapshot)
  assert.deepEqual(prior.grants, [])
})

test('failed stop stays disabled until retry and never restores grants', async t => {
  const { store, record, key } = await fixture(t)
  await assert.rejects(store.change(change(record, 'uninstall-managed', { async stop() { throw new Error('busy') } })), /busy/)
  const [pending] = await store.list()
  assert.ok(pending.pendingCleanup)
  assert.equal(await store.resolveComponent(key), null)
  const cleaned = await store.change(change(pending, 'retry-cleanup-managed'))
  assert.ok(!cleaned.pendingCleanup)
  assert.deepEqual(cleaned.grants, [])
})

test('tombstones reserve references, preserve data by default and release old snapshot ownership', async t => {
  const { store, root, candidate, record, data, key, open } = await fixture(t)
  const removed = await store.change(change(record, 'uninstall-managed'))
  assert.equal(removed.removed, true)
  assert.equal(await store.resolveComponent(key), null)
  assert.deepEqual(removed.tombstones, record.components)
  assert.equal(await readFile(join(data, 'history'), 'utf8'), 'saved')
  const reused = join(root, record.snapshot)
  await mkdir(reused)
  await writeFile(join(reused, 'other'), 'untouched')
  const other = await candidate('1', 'other')
  await assert.rejects(store.change(change(removed, 'restore-managed', other)))
  const [offline] = await store.list()
  const restored = await store.change(change(offline, 'restore-managed', await candidate('1')))
  assert.deepEqual(restored.components, record.components)
  assert.deepEqual(restored.grants, [])
  assert.equal(await readFile(join(reused, 'other'), 'utf8'), 'untouched')
  const warnings = []
  const restarted = open()
  assert.deepEqual(await restarted.resume(() => false, message => warnings.push(message)), [restored])
  assert.equal(await readFile(join(reused, 'other'), 'utf8'), 'untouched')
  assert.ok(warnings.some(message => message.includes('ownership')))
  await restarted.change(change(restored, 'uninstall-managed', { purgeData: true }))
  await assert.rejects(readdir(data), { code: 'ENOENT' })
})

for (const interrupted of [true, false]) {
  test((interrupted ? 'offline resume' : 'cleanup retry') + ' discards staged files and data copies together', async t => {
    const { root, open, candidate, record, store, data } = await fixture(t)
    let blocked = false
    const failing = open({
      occupied() {
        blocked = true
        throw new Error('registry unavailable')
      },
      assertWritable() {
        if (!blocked) return
        blocked = interrupted
        throw new Error('lost lease')
      },
    })
    const input = await candidate('2')
    await assert.rejects(failing.change(change(record, 'update-managed', input)))
    await rm(input.path, { recursive: true })
    const [pending] = await store.list()
    const discarded = pending.transition?.candidate ?? pending.pendingCleanup.discard
    await mkdir(join(root, discarded + '-data'))
    assert.ok((await readdir(root)).some(name => name.endsWith('-data')))
    assert.deepEqual(pending.grants, [])
    if (interrupted) await open().resume(() => false)
    else await store.change(change(pending, 'retry-cleanup-managed'))
    const [recovered] = await open().recover()
    assert.deepEqual(recovered.grants, [])
    assert.equal(recovered.snapshot, record.snapshot)
    assert.ok(!recovered.pendingCleanup)
    assert.deepEqual((await readdir(root)).filter(n => n.startsWith('snapshot-')), [record.snapshot])
    assert.equal(await readFile(join(data, 'history'), 'utf8'), 'saved')
  })
}

test('a legacy F record finds revoked Bot data but never claims a sibling installation', async t => {
  const { root, open, record, data } = await fixture(t)
  delete record.dataBots
  record.grants = []
  await writeFile(join(root, 'index.json'), JSON.stringify({ format: 1, records: [record] }))
  const other = join(root, 'data', 'unrelated')
  await mkdir(other)
  const store = open({ botIds: () => ['alice', 'bob'] })
  const [legacy] = await store.list()
  assert.deepEqual(legacy.dataBots, ['alice'])
  await store.change(change(legacy, 'uninstall-managed', { purgeData: true }))
  await assert.rejects(readdir(data), { code: 'ENOENT' })
  assert.deepEqual(await readdir(other), [])
})

test('runtime data can exceed the package file limit without invalidating a switch', async t => {
  const { store, record, candidate, data } = await fixture(t)
  const bytes = Buffer.alloc(8 * 1024 * 1024 + 1, 42)
  await writeFile(join(data, 'large'), bytes)
  const next = await store.change(change(record, 'update-managed', await candidate('2')))
  assert.equal(next.version, '2')
  assert.deepEqual(await readFile(join(data, 'large')), bytes)
})

test('startup preserves fallback copies when ownership, the lease or the committed snapshot is lost', async t => {
  const { root, open, store, record } = await fixture(t)
  const old = await mkdtemp(join(root, 'snapshot-'))
  const index = join(root, 'index.json')
  await assert.rejects(open({ assertWritable() { throw new Error('lost lease') } }).resume(() => false), /lost lease/)
  assert.deepEqual(await readdir(old), [])
  await rename(index, index + '.saved')
  assert.deepEqual(await store.resume(() => false), [])
  assert.deepEqual(await readdir(old), [])
  record.grants = []
  record.pendingCleanup = { discard: basename(old) }
  await writeFile(index, JSON.stringify({ format: 1, records: [record] }))
  await rm(join(root, record.snapshot), { recursive: true })
  const [pending] = await store.resume(() => false)
  assert.deepEqual(pending.pendingCleanup, record.pendingCleanup)
  assert.deepEqual(await readdir(old), [])
})

test('unsupported directory sync is a no-op while real sync errors still gate deletion until resume', { skip: process.platform === 'win32' }, async t => {
  const { root, store, record, candidate, open } = await fixture(t)
  await store.install(await candidate('1', 'other'))
  const handle = await openFile(root, 'r')
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const sync = prototype.sync
  let code = 'EINVAL'
  const failure = t.mock.method(prototype, 'sync', async function () {
    if (!(await this.stat()).isDirectory()) return sync.call(this)
    throw Object.assign(new Error('directory sync failed'), { code })
  })
  // Unsupported directory fsync (NFS/FUSE EINVAL) must not block update or cleanup.
  const updated = await store.change(change(record, 'update-managed', await candidate('2')))
  assert.equal(updated.pendingCleanup, undefined)
  assert.deepEqual(updated.grants, [])
  const old = join(root, record.snapshot)
  await assert.rejects(readdir(old), { code: 'ENOENT' })
  failure.mock.restore()

  // A real fsync error on pending deletion still gates removal and can be resumed later.
  const orphan = await mkdtemp(join(root, 'snapshot-'))
  await writeFile(join(orphan, 'keep'), 'old')
  const [currentRecord] = await store.list()
  currentRecord.pendingCleanup = { discard: basename(orphan) }
  currentRecord.grants = []
  await writeFile(join(root, 'index.json'), JSON.stringify({ format: 1, records: [currentRecord] }))
  const failSync = t.mock.method(prototype, 'sync', async function () {
    if (!(await this.stat()).isDirectory()) return sync.call(this)
    throw Object.assign(new Error('disk IO error'), { code: 'EIO' })
  })
  const warnings = []
  const [pending] = await open().resume(() => false, message => warnings.push(message))
  assert.equal(pending.pendingCleanup?.discard, basename(orphan))
  assert.ok(warnings.some(message => message.includes('cleanup remains pending')))
  assert.ok((await readdir(orphan)).includes('keep'))
  failSync.mock.restore()
  const [restored] = await open().resume(() => false)
  assert.equal(restored.pendingCleanup, undefined)
  assert.deepEqual(restored.grants, [])
  await assert.rejects(readdir(orphan), { code: 'ENOENT' })
})

test('startup reports a failed cleanup index write and retries without resurrecting grants', async t => {
  const { root, record, store, open } = await fixture(t)
  record.grants = []
  record.pendingCleanup = {}
  await writeFile(join(root, 'index.json'), JSON.stringify({ format: 1, records: [record] }))
  let checks = 0
  const failing = open({ assertWritable() {
    if (++checks > 1) throw Object.assign(new Error('index write failed'), { code: 'EIO' })
  } })
  await assert.rejects(failing.resume(() => false), { code: 'EIO' })
  assert.deepEqual(await store.list(), [record])
  const [clean] = await open().resume(() => false)
  assert.equal(clean.pendingCleanup, undefined)
  assert.deepEqual(clean.grants, [])
})

test('post-rename directory sync error preserves published install snapshot and does not roll back committed uninstall', { skip: process.platform === 'win32' }, async t => {
  const { root, record, store, candidate, open } = await fixture(t)
  const handle = await openFile(root, 'r')
  const rootStat = await handle.stat()
  const prototype = Object.getPrototypeOf(handle)
  await handle.close()
  const sync = prototype.sync
  let failDirSync = true
  const mocked = t.mock.method(prototype, 'sync', async function () {
    if (failDirSync) {
      const st = await this.stat()
      if (st.isDirectory() && st.dev === rootStat.dev && st.ino === rootStat.ino) {
        throw Object.assign(new Error('dir sync EIO'), { code: 'EIO' })
      }
    }
    return sync.call(this)
  })
  try {
    // 1. Fresh install: staging succeeds, rename succeeds, post-rename syncDir(root) throws -> snapshot must NOT be deleted!
    const fresh = await candidate('1', 'freshpkg')
    await assert.rejects(open().install(fresh), { code: 'EIO' })
    const rowsAfterInstall = await store.list()
    const publishedInstall = rowsAfterInstall.find(r => r.sourcePath === fresh.path)
    assert.ok(publishedInstall, 'index already published freshpkg')
    assert.ok((await readdir(join(root, publishedInstall.snapshot))).includes('plugin.json'), 'published snapshot must stay intact')

    // 2. Uninstall: prepare commits cleanly, then post-rename syncDir(root) on the final removed:true commit throws -> must NOT roll back!
    failDirSync = false
    await assert.rejects(open().change({
      action: 'uninstall-managed', sourceId: record.sourceId, path: record.sourcePath,
      expectedGeneration: record.generation, terminated: () => false, denied: () => false,
      stop: async () => { failDirSync = true },
    }), { code: 'EIO' })
    const rowsAfterUninstall = await store.list()
    const publishedUninstall = rowsAfterUninstall.find(r => r.sourceId === record.sourceId)
    assert.equal(publishedUninstall.removed, true, 'published uninstall must not be rolled back after rename')
    assert.deepEqual(publishedUninstall.grants, [])
  } finally {
    failDirSync = false
    mocked.mock.restore()
  }
})

test('legacy mode-agnostic executable snapshot fingerprint strips grants on resume and allows update review migration', { skip: process.platform === 'win32' }, async t => {
  const { chmod } = await import('node:fs/promises')
  const { reviewManagedChange } = await import('../src/host/plugins/managed-review.js')
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-legacy-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  const root = join(home, 'managed-plugins')
  const open = () => createManagedInstallStore({ root, assertWritable() {} })
  const store = open()
  const pkgPath = join(home, 'execpkg')
  await mkdir(pkgPath, { recursive: true })
  const schema = 'https://agent-plugins.org/schemas/1.0.0/'
  await writeFile(join(pkgPath, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'execpkg', version: '1' }))
  await writeFile(join(pkgPath, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json',
    mcpServers: { execreview: { type: 'stdio', command: 'example' } } }))
  const bin = join(pkgPath, 'runner')
  await writeFile(bin, '#!/bin/sh\necho ok\n')
  await chmod(bin, 0o700)
  const withLegacy = await previewPluginDirectory(pkgPath, undefined, undefined, { includeLegacy: true })
  assert.notEqual(withLegacy.fingerprint, withLegacy.legacyFingerprint)

  const installed = await store.install({ path: pkgPath, fingerprint: withLegacy.fingerprint })
  assert.equal(installed.components[0].conflict, null)
  // Rewrite index.json with the legacy pre-exec-bit digest and a grant to simulate an upgrade from an older DS Bot.
  const rows = await store.list()
  const target = rows.find(r => r.sourceId === installed.sourceId)
  target.fingerprint = withLegacy.legacyFingerprint
  target.grants = [{
    component: target.components[0].key, revision: withLegacy.legacyFingerprint, generation: target.generation,
    subject: { kind: 'bot', id: 'reader' }, operation: 'connect', target: 'example', purpose: 'execreview',
  }]
  await writeFile(join(root, 'index.json'), JSON.stringify({ format: 1, records: rows }))

  // Startup resume strips grants (legacy digest never authorizes execution) and emits migration warning.
  const warnings = []
  const resumed = await open().resume(() => false, msg => warnings.push(msg))
  const migrated = resumed.find(r => r.sourceId === installed.sourceId)
  assert.deepEqual(migrated.grants, [])
  assert.ok(warnings.some(msg => msg.includes('legacy fingerprint')))

  // Update review recognizes legacyFingerprint so user can migrate without uninstalling.
  const rt = { home, state: { bots: {} } }
  const review = await reviewManagedChange(rt, migrated, 'update-managed', () => false)
  assert.equal(review.after.fingerprint, withLegacy.fingerprint)
  const updated = await store.change({
    action: 'update-managed', sourceId: migrated.sourceId, path: migrated.sourcePath,
    expectedGeneration: migrated.generation, fingerprint: review.after.fingerprint,
    terminated: () => false, denied: () => false, stop: async () => {},
  })
  assert.equal(updated.fingerprint, withLegacy.fingerprint)
})
