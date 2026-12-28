import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin } from '../index.js'
import * as contentHash from '../src/host/plugins/content-hash.js'
import { fakeContext } from './fake-ctx.js'

const OLD_SEC = Math.floor((Date.now() - 120_000) / 1000)

function createBundleDir(baseDir, pkgName, content = `export default '${pkgName}-v1'\n`) {
  const dir = join(baseDir, pkgName)
  mkdirSync(dir, { recursive: true })
  const pkgPath = join(dir, 'package.json')
  const indexPath = join(dir, 'index.js')
  writeFileSync(pkgPath, JSON.stringify({ name: pkgName, version: '1.0.0', main: 'index.js' }))
  writeFileSync(indexPath, content)
  utimesSync(pkgPath, OLD_SEC, OLD_SEC)
  utimesSync(indexPath, OLD_SEC, OLD_SEC)
  utimesSync(dir, OLD_SEC, OLD_SEC)
  return dir
}

function trackFileReads(t) {
  const reads = []
  // Streams backed by an open descriptor have no .path property.
  const orig = fs.createReadStream
  fs.createReadStream = (path, options) => {
    const stream = orig(path, options)
    reads.push(String(path))
    return stream
  }
  syncBuiltinESMExports()
  t.after(() => {
    fs.createReadStream = orig
    syncBuiltinESMExports()
  })
  return {
    reads,
    clear: () => { reads.length = 0 },
    countFor: dir => reads.filter(p => p.startsWith(dir)).length,
  }
}

function setupBundlesEnv(t, { pkgNames, foreignNames = [], plugins = {}, catalog = [], initialKillEntries = () => [] } = {}) {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-plugins-4239-')))
  const home = join(root, 'home')
  const profileDir = join(root, 'profile')
  const installAnchor = join(root, 'install')
  const packagesRoot = join(root, 'packages')
  for (const d of [home, profileDir, installAnchor, packagesRoot]) mkdirSync(d, { recursive: true })

  const allNames = [...pkgNames, ...foreignNames]
  const dirs = new Map()
  const bundles = new Map()
  const managedBundles = {}
  for (const name of pkgNames) managedBundles[name] = true
  for (const name of allNames) {
    const dir = createBundleDir(packagesRoot, name)
    dirs.set(name, dir)
    bundles.set(name, {
      name,
      version: '1.0.0',
      availability: 'profile',
      installed: true,
      enabled: true,
      removable: true,
      source: `file:${dir}`,
      rows: [],
      overrides: [],
    })
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    mainBotIds: ['a'],
    privateArchives: [],
    workspaceId: 'w1',
    bots: { a: { id: 'a', name: 'Chief', role: 'Boss', sessionId: 'a', createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
    plugins: { managedBundles, ...plugins },
  }))

  let listBundlesCalls = 0
  let setBundleEnabledCalls = 0
  let catalogFetchCalls = 0
  let offline = false
  let killIssuedAt = Date.now() - 60_000

  const fakePm = {
    async listBundles() {
      listBundlesCalls += 1
      return [...bundles.values()].map(b => ({ ...b }))
    },
    async setBundleEnabled(name, enabled) {
      setBundleEnabledCalls += 1
      const entry = bundles.get(name)
      if (!entry) return { application: 'failed', error: { code: 'not-found' } }
      entry.enabled = Boolean(enabled)
      return { application: 'applied' }
    },
  }

  const fakeLoader = {
    async import(specifier) {
      if (specifier === '@deepseek-ai/dsh-app-boot') {
        return {
          resolveBundleDir(_host, pkgName) {
            return dirs.get(pkgName) ?? null
          },
          getDshRuntimeVersion() { return '0.3.0-rc.4' },
        }
      }
      return { apply() {} }
    },
    unwrapExports(mod) { return mod },
  }

  const launch = () => {
    const ctx = fakeContext({
      services: {
        pluginManager: fakePm,
        loader: fakeLoader,
        profileContext: { installAnchor, dir: profileDir },
      },
    })
    let route
    const register = ctx.connection.fetch.register
    ctx.connection.fetch.register = (options) => {
      route = options
      return register(options)
    }
    const rt = createRuntime(ctx, {
      home,
      pluginFetch: async () => {
        catalogFetchCalls += 1
        if (offline) throw new Error('registry offline')
        const entries = initialKillEntries()
        return new Response(JSON.stringify({
          schemaVersion: 1,
          killList: { schemaVersion: 1, issuedAt: new Date(killIssuedAt).toISOString(), entries },
          plugins: catalog,
        }), { status: 200 })
      },
    })
    const call = async (endpoint, payload = {}) => {
      const response = await route.fetch(new Request('http://localhost/api/bot', {
        method: 'POST',
        body: JSON.stringify({ endpoint, payload }),
      }))
      return response.json()
    }
    return { ctx, rt, call }
  }

  let current = launch()
  const handle = {
    get rt() { return current.rt },
    get call() { return current.call },
    home,
    dirs,
    bundles,
    fakePm,
    goOffline: () => { offline = true },
    async restartRuntime() {
      await current.ctx.dispose()
      current = launch()
      // Isolate grantPluginConsent's own reconcile decision from store-sync side effects.
      current.rt.onPluginsStoreSync = undefined
      return { rt: current.rt, call: current.call }
    },
    bumpKillClock: () => { killIssuedAt = Date.now() + 1000 },
    counters: () => ({ listBundlesCalls, setBundleEnabledCalls, catalogFetchCalls }),
    resetCounters: () => { listBundlesCalls = 0; setBundleEnabledCalls = 0; catalogFetchCalls = 0 },
  }

  t.after(async () => {
    await current.ctx.dispose()
    rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  return handle
}

test('approving one managed bundle only hashes the target and deduplicates bundle/catalog refreshes (#4239)', async (t) => {
  const pkgNames = ['pkg-target', 'pkg-other-1', 'pkg-other-2', 'pkg-other-3', 'pkg-other-4']
  const env = setupBundlesEnv(t, { pkgNames })
  const reader = trackFileReads(t)
  await env.rt.load()

  const init = await env.call('plugins-list', {})
  assert.equal(init.ok, true)

  reader.clear()
  env.resetCounters()
  const approved = await env.call('plugins-consent', { id: 'dsh:pkg-target' })
  assert.equal(approved.ok, true)
  assert.equal(approved.value.granted, true)
  assert.ok(approved.value.fingerprint)

  // Target MUST be live-hashed during explicit approval.
  assert.ok(reader.countFor(env.dirs.get('pkg-target')) >= 1, 'target package must be live-hashed on approval')
  // Unrelated managed bundles MUST NOT be hashed during scoped post-approval reconcile.
  for (const other of pkgNames.slice(1)) {
    assert.equal(reader.countFor(env.dirs.get(other)), 0, `unrelated bundle ${other} must not be hashed when approving pkg-target`)
  }
  const counts = env.counters()
  assert.ok(counts.listBundlesCalls <= 1, `expected <= 1 listBundles call on approval, got ${counts.listBundlesCalls}`)
  assert.ok(counts.catalogFetchCalls <= 1, `expected <= 1 catalog fetch on approval, got ${counts.catalogFetchCalls}`)
})

// win32 / non-reliable ctime platforms intentionally disable metadata-only cache hits by design;
// platform-injected cache-hit logic is covered in content-hash-cache-4239.test.js.
test('repeated reconciles on aged unchanged bundles hit stat-verified content-hash cache (#4239)', async (t) => {
  if (!contentHash.isReliableCtimePlatform()) return t.skip('requires reliable ctime')
  const pkgNames = ['pkg-target', 'pkg-other-1', 'pkg-other-2', 'pkg-other-3', 'pkg-other-4']
  const env = setupBundlesEnv(t, { pkgNames })
  const reader = trackFileReads(t)
  // POSIX ctime cannot be backdated by utimesSync: wait past the 2000ms racy-clean window
  // so real inode ctime genuinely precedes the initial cache scan timestamp.
  await new Promise(resolve => setTimeout(resolve, 2150))
  await env.rt.load()

  await env.call('plugins-list', {})
  for (const name of pkgNames) {
    assert.ok(reader.countFor(env.dirs.get(name)) >= 1, `initial reconcile should hash ${name}`)
  }

  reader.clear()
  await env.rt.reconcilePlugins()
  assert.equal(reader.reads.length, 0, `unchanged aged bundles should hit stat-verified hash cache, got reads: ${reader.reads.join(', ')}`)

  const approved = await env.rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  assert.equal(approved.granted, true)
  const target = env.dirs.get('pkg-target')
  for (const file of ['index.js', 'package.json']) {
    assert.equal(reader.reads.filter(p => p === join(target, file)).length, 1, 'read each approved file once')
  }
})

test('grantPluginConsent always bypasses hash cache even on same-length, same-mtime rewrites (#4239)', async (t) => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-target'] })
  const reader = trackFileReads(t)
  await env.rt.load()

  await env.call('plugins-list', {})
  const first = await env.call('plugins-consent', { id: 'dsh:pkg-target' })
  assert.equal(first.ok, true)
  const fp1 = first.value.fingerprint

  const dir = env.dirs.get('pkg-target')
  const indexPath = join(dir, 'index.js')
  const original = `export default 'pkg-target-v1'\n`
  const tampered = `export default 'pkg-target-v2'\n`
  assert.equal(Buffer.byteLength(original), Buffer.byteLength(tampered))
  writeFileSync(indexPath, tampered)
  utimesSync(indexPath, OLD_SEC, OLD_SEC)
  utimesSync(dir, OLD_SEC, OLD_SEC)

  reader.clear()
  const second = await env.call('plugins-consent', { id: 'dsh:pkg-target' })
  assert.equal(second.ok, true)
  assert.ok(reader.countFor(dir) >= 1, 'approval must always read bytes live')
  assert.notEqual(second.value.fingerprint, fp1, 'same-length rewrite must yield a new consent fingerprint')
})

test('cached bundle tampering (same-length rewrite, added/removed file, escaping symlink) fails closed (#4239)', async (t) => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-target'] })
  await env.rt.load()
  await env.call('plugins-list', {})
  const dir = env.dirs.get('pkg-target')
  const indexPath = join(dir, 'index.js')

  // Baseline approval on aged clean tree.
  const approve = async () => {
    const res = await env.call('plugins-consent', { id: 'dsh:pkg-target' })
    assert.equal(res.ok, true)
    assert.equal(env.bundles.get('pkg-target').enabled, true)
  }
  await approve()

  // 1. Same-length rewrite with fresh timestamp (racy window / mtime change).
  writeFileSync(indexPath, `export default 'pkg-target-v2'\n`)
  await env.rt.reconcilePlugins()
  assert.equal(env.bundles.get('pkg-target').enabled, false)
  let item = (await env.call('plugins-list', {})).value.plugins.find(p => p.id === 'dsh:pkg-target')
  assert.equal(item.status, 'consent-required')

  // Re-age and re-approve before next check.
  utimesSync(indexPath, OLD_SEC, OLD_SEC)
  utimesSync(dir, OLD_SEC, OLD_SEC)
  await approve()

  // 2. Added file must invalidate cached hash immediately.
  const extraPath = join(dir, 'extra.js')
  writeFileSync(extraPath, 'export const extra = 1\n')
  utimesSync(extraPath, OLD_SEC, OLD_SEC)
  utimesSync(dir, OLD_SEC, OLD_SEC)
  await env.rt.reconcilePlugins()
  assert.equal(env.bundles.get('pkg-target').enabled, false)
  item = (await env.call('plugins-list', {})).value.plugins.find(p => p.id === 'dsh:pkg-target')
  assert.equal(item.status, 'consent-required')
  await approve()

  // 3. Removed file must invalidate cached hash immediately.
  unlinkSync(extraPath)
  utimesSync(dir, OLD_SEC, OLD_SEC)
  await env.rt.reconcilePlugins()
  assert.equal(env.bundles.get('pkg-target').enabled, false)
  item = (await env.call('plugins-list', {})).value.plugins.find(p => p.id === 'dsh:pkg-target')
  assert.equal(item.status, 'consent-required')
  await approve()

  // 4. Escaping symlink must fail closed as unverifiable even when tree metadata otherwise matches.
  const escapeLink = join(dir, 'escape.js')
  const outsideTarget = join(env.home, 'outside-target.txt')
  writeFileSync(outsideTarget, 'outside\n')
  try {
    symlinkSync(outsideTarget, escapeLink, 'file')
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.diagnostic('symlink creation not permitted on this host; skipping symlink escape sub-assertion')
      return
    }
    throw error
  }
  await env.rt.reconcilePlugins()
  assert.equal(env.bundles.get('pkg-target').enabled, false)
  item = (await env.call('plugins-list', {})).value.plugins.find(p => p.id === 'dsh:pkg-target')
  assert.equal(item.status, 'unverifiable')
})

test('hash-based kill-list revocations still disable foreign shared bundles immediately (#4239)', async (t) => {
  let killEntries = []
  const env = setupBundlesEnv(t, {
    pkgNames: ['pkg-target'],
    foreignNames: ['pkg-foreign'],
    initialKillEntries: () => killEntries,
  })
  await env.rt.load()
  await env.call('plugins-list', {})
  assert.equal(env.bundles.get('pkg-foreign').enabled, true)

  const foreignHash = (await contentHash.hashPluginTree(env.dirs.get('pkg-foreign'))).hash
  env.bumpKillClock()
  killEntries = [{ id: 'dsh:pkg-foreign', contentHashes: [foreignHash], reason: 'Compromised foreign build' }]

  const refreshed = await env.call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  assert.equal(env.bundles.get('pkg-foreign').enabled, false)
  const foreignItem = refreshed.value.plugins.find(p => p.id === 'dsh:pkg-foreign')
  assert.equal(foreignItem.status, 'killed')
  assert.equal(foreignItem.killed, true)
})

test('cold-start direct plugins-consent (without prior plugins-list) runs full reconcileAll for other drifted managed bundles (#4239 R3)', async (t) => {
  const pkgNames = ['pkg-target', 'pkg-other']
  const env = setupBundlesEnv(t, { pkgNames })
  await env.rt.load()
  await env.call('plugins-list', {})
  // Record a real consent baseline for pkg-other before simulating a process restart.
  const approvedOther = await env.call('plugins-consent', { id: 'dsh:pkg-other' })
  assert.equal(approvedOther.ok, true)

  // Drift pkg-other's bytes after its consent baseline; it is still enabled.
  const otherDir = env.dirs.get('pkg-other')
  const otherIndex = join(otherDir, 'index.js')
  writeFileSync(otherIndex, `export default 'pkg-other-evil'\n`)
  utimesSync(otherIndex, OLD_SEC, OLD_SEC)
  utimesSync(otherDir, OLD_SEC, OLD_SEC)
  assert.equal(env.bundles.get('pkg-other').enabled, true)

  // Cold-start runtime: lastReconciledCatalogInputsSig is null and no plugins-list ran.
  const restarted = await env.restartRuntime()
  await restarted.rt.load()
  const reader = trackFileReads(t)
  const approved = await restarted.call('plugins-consent', { id: 'dsh:pkg-target' })
  assert.equal(approved.ok, true)
  assert.equal(approved.value.granted, true)

  assert.ok(reader.countFor(otherDir) >= 1, 'cold-start approval must full-reconcile and hash other enabled managed bundle')
  assert.equal(env.bundles.get('pkg-other').enabled, false, 'cold-start full reconcile must disable drifted enabled pkg-other')
  const otherInView = approved.value.view?.plugins?.find(p => p.id === 'dsh:pkg-other')
  if (otherInView) assert.notEqual(otherInView.status, 'granted', 'drifted pkg-other must not remain granted in returned view')

  // Once full reconcile completed, warm re-approval still uses scoped reconcile without re-reading others.
  writeFileSync(otherIndex, `export default 'pkg-other-v1'\n`)
  utimesSync(otherIndex, OLD_SEC, OLD_SEC)
  utimesSync(otherDir, OLD_SEC, OLD_SEC)
  reader.clear()
  const warm = await restarted.call('plugins-consent', { id: 'dsh:pkg-target' })
  assert.equal(warm.ok, true)
  assert.equal(reader.countFor(otherDir), 0, 'after full reconcile baseline exists, warm approval must stay scoped')
})

test('listing recovery still checks a managed package without prior consent (#4239)', async t => {
  const env = setupBundlesEnv(t, {
    pkgNames: ['pkg-other'],
    plugins: { enabled: { 'dsh:pkg-other': true } },
  })
  const list = env.fakePm.listBundles
  env.fakePm.listBundles = async () => { throw new Error('temporary listing failure') }
  // No store sync or incoming kill list should trigger a separate full pass.
  env.rt.onPluginsStoreSync = undefined
  env.goOffline()
  await env.rt.load()
  await env.rt.plugins.buildPluginsView()
  const reader = trackFileReads(t)
  env.fakePm.listBundles = list
  await env.rt.plugins.buildPluginsView()
  assert.ok(reader.countFor(env.dirs.get('pkg-other')) > 0, 'recovery must run the initial check')
})

test('listing recovery checks changed bytes after a cold restart (#4239)', async t => {
  const env = setupBundlesEnv(t, {
    pkgNames: ['pkg-other'],
    // Keep the installed id in the signature even while the bundle map is empty.
    plugins: { enabled: { 'dsh:pkg-other': true } },
  })
  await env.rt.load()
  const approval = await env.rt.pluginEndpoint('consent', { id: 'dsh:pkg-other' })
  assert.equal(approval.granted, true)
  writeFileSync(join(env.dirs.get('pkg-other'), 'index.js'), 'export default "changed"\n')
  const list = env.fakePm.listBundles
  env.fakePm.listBundles = async () => { throw new Error('temporary listing failure') }
  const { rt } = await env.restartRuntime()
  await rt.load()
  await rt.plugins.buildPluginsView()
  assert.equal(env.bundles.get('pkg-other').enabled, true)
  env.fakePm.listBundles = list
  await rt.plugins.buildPluginsView()
  assert.equal(env.bundles.get('pkg-other').enabled, false, 'recovery must recheck the stored consent')
})

test('listing recovery enforces catalog capability changes missed by a stale disabled snapshot (#4239)', async t => {
  const entry = {
    id: 'tools:standalone', name: 'Standalone Tool', kind: 'dsh', execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    install: { packageName: 'pkg-cat', spec: 'pkg-cat@1.0.0' },
  }
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-cat'], catalog: [entry] })
  const bundle = env.bundles.get('pkg-cat')
  // Only the catalog entry is approved. Do not seed separate bare-package consent at load.
  bundle.enabled = false
  await env.rt.load()
  await env.rt.pluginEndpoint('list')
  const approval = await env.rt.pluginEndpoint('consent', { id: entry.id })
  assert.equal(approval.granted, true)
  bundle.enabled = false
  await env.rt.pluginEndpoint('list')
  const list = env.fakePm.listBundles
  env.fakePm.listBundles = async () => { throw new Error('temporary listing failure') }
  bundle.enabled = true
  entry.capabilities.push('gpu')
  await env.rt.pluginEndpoint('catalog-refresh')
  assert.equal(bundle.enabled, true)
  env.fakePm.listBundles = list
  await env.rt.pluginEndpoint('list')
  assert.equal(bundle.enabled, false, 'recovery must enforce the new capabilities')
})

test('a read-only list cannot consume the initial consent check on a writable restart (#4239)', async t => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-other'] })
  await env.rt.load()
  await env.rt.pluginEndpoint('consent', { id: 'dsh:pkg-other' })
  assert.equal(env.bundles.get('pkg-other').enabled, true)
  writeFileSync(join(env.dirs.get('pkg-other'), 'index.js'), 'export default "changed"\n')
  const { rt } = await env.restartRuntime()
  const readOnly = rt.readOnly
  rt.readOnly = () => 'locked'
  await rt.load()
  await rt.plugins.buildPluginsView()
  assert.equal(env.bundles.get('pkg-other').enabled, true)
  rt.readOnly = readOnly
  await rt.plugins.buildPluginsView()
  assert.equal(env.bundles.get('pkg-other').enabled, false)
})

test('approving a builtin enforces a newly fetched kill list before returning (#4239)', async t => {
  let entries = []
  const env = setupBundlesEnv(t, {
    pkgNames: [], foreignNames: ['pkg-foreign'], initialKillEntries: () => entries,
  })
  await env.rt.load()
  await env.rt.plugins.buildPluginsView()
  const hash = (await contentHash.hashPluginTree(env.dirs.get('pkg-foreign'))).hash
  entries = [{ id: 'dsh:pkg-foreign', contentHashes: [hash], reason: 'Revoked' }]
  env.bumpKillClock()
  // Change the source set to invalidate the warm registry snapshot without a list request.
  env.rt.state.plugins.sources = [{ id: 'extra', url: 'https://example.org/registry.json' }]
  const result = await env.rt.pluginEndpoint('consent', { id: 'builtin:readonly' })
  assert.equal(result.granted, true)
  assert.equal(env.bundles.get('pkg-foreign').enabled, false)
  assert.equal(result.view.plugins.find(p => p.id === 'dsh:pkg-foreign').killed, true)
})

test('approving updated slot bytes also refreshes the consented general provider in that bundle (#4239)', async t => {
  const id = 'dsh:combo-pkg'
  const env = setupBundlesEnv(t, {
    pkgNames: ['combo-pkg'],
    plugins: {
      slots: { browser: id },
      snapshots: {
        [id]: {
          id, name: 'Combo Browser', category: 'browser', slot: 'browser', kind: 'dsh',
          toolPrefixes: ['combo_b_'], install: { packageName: 'combo-pkg', spec: 'combo-pkg' },
        },
      },
    },
  })
  const { rt } = env
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:combo-notes', name: 'Combo Notes', packageName: 'combo-pkg', category: 'tools',
    mount: () => ({ dispose() {} }),
  }))
  await rt.load()
  await rt.reconcilePlugins()
  await rt.pluginEndpoint('consent', { id })
  await rt.reconcilePlugins()
  const before = rt.plugins.getActiveMount('plugin:ext:combo-notes')
  assert.ok(before)
  writeFileSync(join(env.dirs.get('combo-pkg'), 'index.js'), 'export default "updated"\n')
  const result = await rt.pluginEndpoint('consent', { id })
  assert.equal(result.granted, true)
  assert.ok(rt.state.plugins.consent['ext:combo-notes'])
  const after = rt.plugins.getActiveMount('plugin:ext:combo-notes')
  assert.ok(after)
  assert.notEqual(after.securityFingerprint, before.securityFingerprint)
})

test('warm approval unmounts an externally disabled provider from a different package (#4239)', async t => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-target', 'pkg-other'] })
  const { rt } = env
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:notes', name: 'Notes', packageName: 'pkg-other', category: 'tools',
    mount: () => ({ dispose() {} }),
  }))
  await rt.load()
  await rt.pluginEndpoint('consent', { id: 'dsh:pkg-other' })
  await rt.reconcilePlugins()
  assert.ok(rt.plugins.getActiveMount('plugin:ext:notes'))
  env.bundles.get('pkg-other').enabled = false
  await rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  assert.equal(rt.plugins.getActiveMount('plugin:ext:notes'), null)
})

test('a failed scoped reconcile retries on the next unchanged store sync (#4239)', async t => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-target'] })
  const { rt } = env
  let armed = false
  let failed = false
  const reapply = rt.reapplyToolMasks
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:notes', name: 'Notes', packageName: 'pkg-target', category: 'tools',
    mount() {
      if (armed) {
        armed = false
        rt.reapplyToolMasks = () => {
          rt.reapplyToolMasks = reapply
          failed = true
          throw new Error('transient mask failure')
        }
      }
      return { dispose() {} }
    },
  }))
  await rt.load()
  await rt.reconcilePlugins()
  await rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  await rt.reconcilePlugins()
  armed = true
  writeFileSync(join(env.dirs.get('pkg-target'), 'index.js'), 'export default "updated"\n')
  const generation = rt.plugins.enforcementGeneration()
  await rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  assert.equal(failed, true)
  assert.equal(rt.plugins.enforcementGeneration(), generation)
  await rt.onPluginsStoreSync()
  assert.ok(rt.plugins.enforcementGeneration() > generation)
})

test('approval returns the catalog refreshed during bundle activation (#4239)', async t => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-target'] })
  env.bundles.get('pkg-target').enabled = false
  await env.rt.load()
  const original = await env.rt.plugins.buildPluginsView()
  const enable = env.fakePm.setBundleEnabled
  let refreshed
  env.fakePm.setBundleEnabled = async (name, enabled) => {
    if (enabled) {
      env.goOffline()
      refreshed = await env.rt.pluginEndpoint('catalog-refresh')
    }
    return enable(name, enabled)
  }
  const result = await env.rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  assert.equal(original.catalog.offline, false)
  assert.equal(refreshed.catalog.offline, true)
  assert.deepEqual(result.view.catalog, refreshed.catalog)
})

for (const [scenario, failedListings] of [
  ['enabled during catalog fetch', 0],
  ['missed by a failed initial listing', 1],
  ['after listing recovers on the next view', Infinity],
]) {
  test(`catalog refresh disables a revoked foreign bundle ${scenario} (#4239)`, async t => {
    const name = 'pkg-foreign'
    let entries = []
    const env = setupBundlesEnv(t, {
      pkgNames: [], foreignNames: [name],
      initialKillEntries: () => {
        // The view has requested its bundle snapshot, but the catalog hasn't returned yet.
        if (entries.length && !failedListings) env.bundles.get(name).enabled = true
        return entries
      },
    })
    const bundle = env.bundles.get(name)
    bundle.enabled = false
    await env.rt.load()
    await env.rt.pluginEndpoint('list')
    const { hash } = await contentHash.hashPluginTree(env.dirs.get(name))
    entries = [{ id: 'dsh:pkg-foreign', contentHashes: [hash], reason: 'Revoked' }]
    env.bumpKillClock()
    const list = env.fakePm.listBundles
    if (failedListings) {
      bundle.enabled = true
      let failures = failedListings
      env.fakePm.listBundles = async () => {
        if (failures-- > 0) throw new Error('temporary listing failure')
        return list()
      }
    }
    let view = await env.rt.pluginEndpoint('catalog-refresh')
    if (failedListings === Infinity) {
      env.fakePm.listBundles = list
      view = await env.rt.pluginEndpoint('list')
    }
    assert.equal(bundle.enabled, false, 'revocation must disable the live bundle before returning')
    assert.equal(view.plugins.find(p => p.id === 'dsh:pkg-foreign').killed, true)
  })
}

test('warm approval removes a disabled provider in the approved package only (#4239)', async t => {
  const env = setupBundlesEnv(t, { pkgNames: ['pkg-target', 'pkg-other'] })
  const { rt } = env
  for (const name of ['target', 'other']) {
    rt.plugins.registerNative(defineBotPlugin({
      id: `ext:${name}`, name, packageName: `pkg-${name}`, category: 'tools',
      mount: () => ({ dispose() {} }),
    }))
  }
  await rt.load()
  await rt.pluginEndpoint('consent', { id: 'dsh:pkg-other' })
  await rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  await rt.reconcilePlugins()
  const other = rt.plugins.getActiveMount('plugin:ext:other')
  assert.ok(other)
  assert.ok(rt.plugins.getActiveMount('plugin:ext:target'))
  rt.state.plugins.enabled['ext:target'] = false
  const result = await rt.pluginEndpoint('consent', { id: 'dsh:pkg-target' })
  assert.equal(result.granted, true)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:target'), null)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:other'), other)
})
