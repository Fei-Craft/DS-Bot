import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { CONTENT_HASH_RACY_WINDOW_MS, createContentHashCache, hashPluginTree, isReliableCtimePlatform } from '../src/host/plugins/content-hash.js'

function trackReads(t) {
  const reads = []
  const orig = fs.ReadStream.prototype._construct
  fs.ReadStream.prototype._construct = function (cb) {
    reads.push(String(this.path))
    return orig.call(this, cb)
  }
  t.after(() => { fs.ReadStream.prototype._construct = orig })
  return { reads, clear: () => { reads.length = 0 } }
}

function makePkg(root, name, text = 'export default 1\n') {
  const dir = join(root, name)
  mkdirSync(dir, { recursive: true })
  const file = join(dir, 'index.js')
  writeFileSync(file, text)
  const st = statSync(file)
  const dirSt = statSync(dir)
  return { dir, file, newestTs: Math.max(st.mtimeMs, st.ctimeMs, dirSt.mtimeMs, dirSt.ctimeMs) }
}

test('createContentHashCache enforces exact Git racy-clean boundary on both mtimeMs and ctimeMs (#4239)', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-hash-cache-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const pkg = makePkg(root, 'pkg-a')
  const reader = trackReads(t)

  // Exact boundary: newestTs === cachedAt - racyWindowMs must stay racy (miss!).
  let clock = pkg.newestTs + CONTENT_HASH_RACY_WINDOW_MS
  const cache = createContentHashCache({ maxEntries: 4, racyWindowMs: CONTENT_HASH_RACY_WINDOW_MS, now: () => clock, platform: 'linux' })
  const first = await cache.getOrHash(pkg.dir)
  assert.equal(reader.reads.length, 1)

  reader.clear()
  clock += 10_000
  const second = await cache.getOrHash(pkg.dir)
  assert.equal(reader.reads.length, 1, 'entry cached at exact racy boundary must re-read bytes')
  assert.equal(second.hash, first.hash)

  // Now cachedAt is safely past newestTs + racyWindowMs: subsequent call hits cache (0 reads).
  reader.clear()
  const third = await cache.getOrHash(pkg.dir)
  assert.equal(reader.reads.length, 0, 'clean aged entry must hit cache without reading bytes')
  assert.equal(third.hash, first.hash)

  // bypassCache always re-reads bytes even when clean.
  reader.clear()
  const forced = await cache.getOrHash(pkg.dir, undefined, { bypassCache: true })
  assert.equal(reader.reads.length, 1, 'bypassCache must always read bytes live')
  assert.equal(forced.hash, first.hash)

  // Backdated mtime with same byte length still advances ctimeMs -> must miss and return new hash.
  // Only assert kernel-advanced ctimeMs on real POSIX hosts (Win32 ctime semantics differ).
  if (isReliableCtimePlatform()) {
    const oldSec = Math.floor((pkg.newestTs - 60_000) / 1000)
    writeFileSync(pkg.file, 'export default 2\n')
    utimesSync(pkg.file, oldSec, oldSec)
    utimesSync(pkg.dir, oldSec, oldSec)
    reader.clear()
    const tampered = await cache.getOrHash(pkg.dir)
    assert.equal(reader.reads.length, 1, 'ctimeMs change from backdated same-length rewrite must invalidate cache')
    assert.notEqual(tampered.hash, first.hash)
  }
})

test('createContentHashCache bounds LRU size, honors invalidate/clear, and rejects escaping symlinks (#4239)', async (t) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-hash-lru-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const a = makePkg(root, 'a', 'export default "a"\n')
  const b = makePkg(root, 'b', 'export default "b"\n')
  const c = makePkg(root, 'c', 'export default "c"\n')
  const newestAll = Math.max(a.newestTs, b.newestTs, c.newestTs)
  const reader = trackReads(t)
  const cache = createContentHashCache({ maxEntries: 2, racyWindowMs: CONTENT_HASH_RACY_WINDOW_MS, now: () => newestAll + 10_000, platform: 'linux' })

  await cache.getOrHash(a.dir)
  await cache.getOrHash(b.dir)
  assert.equal(cache.size(), 2)

  // Touch `a` so `b` becomes LRU.
  reader.clear()
  await cache.getOrHash(a.dir)
  assert.equal(reader.reads.length, 0)

  // Inserting `c` must evict `b`, keeping `a` and `c`.
  await cache.getOrHash(c.dir)
  assert.equal(cache.size(), 2)
  reader.clear()
  await cache.getOrHash(a.dir)
  assert.equal(reader.reads.length, 0, 'MRU entry `a` should remain cached')
  await cache.getOrHash(b.dir)
  assert.equal(reader.reads.length, 1, 'LRU entry `b` should have been evicted')

  await cache.invalidate(b.dir)
  assert.equal(cache.size(), 1)
  cache.clear()
  assert.equal(cache.size(), 0)

  // Symlink escape must still fail closed even when directory was cached.
  const expected = await hashPluginTree(a.dir)
  const cached = await cache.getOrHash(a.dir)
  assert.equal(cached.hash, expected.hash)
  const outsideTarget = join(root, 'outside.txt')
  writeFileSync(outsideTarget, 'outside\n')
  try {
    symlinkSync(outsideTarget, join(a.dir, 'escape.js'), 'file')
  } catch (error) {
    if (error.code === 'EPERM' || error.code === 'EACCES') {
      t.diagnostic('symlink creation not permitted on this host; skipping symlink escape sub-assertion')
      return
    }
    throw error
  }
  await assert.rejects(() => cache.getOrHash(a.dir), err => err.code === 'symlink-escape')
})

test('non-reliable ctime platforms (win32 / unknown) never hit metadata-only cache while POSIX keeps hits (#4239 R3)', async (t) => {
  assert.equal(isReliableCtimePlatform('darwin'), true)
  assert.equal(isReliableCtimePlatform('linux'), true)
  assert.equal(isReliableCtimePlatform('win32'), false)
  assert.equal(isReliableCtimePlatform('unknown-platform'), false)

  const root = realpathSync.native(mkdtempSync(join(tmpdir(), 'ds-bot-hash-platform-')))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  for (const platform of ['win32', 'unknown-platform']) {
    const pkg = makePkg(root, `pkg-${platform}`, 'export default "v1"\n')
    const reader = trackReads(t)
    const clockRef = { t: pkg.newestTs + 10_000 }
    const cache = createContentHashCache({ maxEntries: 4, racyWindowMs: CONTENT_HASH_RACY_WINDOW_MS, now: () => clockRef.t, platform })

    const first = await cache.getOrHash(pkg.dir)
    assert.equal(reader.reads.length, 1)

    // Even with identical metaSig and well outside racyWindowMs, non-reliable ctime must re-read bytes.
    clockRef.t += 10_000
    reader.clear()
    const second = await cache.getOrHash(pkg.dir)
    assert.equal(reader.reads.length, 1, `platform ${platform} must not serve metadata-only cache hit`)
    assert.equal(second.hash, first.hash)
    assert.equal(cache.size(), 0, `platform ${platform} must not retain metadata-only cache entries`)

    // Same-length overwrite + mtime backdate still returns live bytes hash, never a stale cached hash.
    const oldSec = Math.floor((pkg.newestTs - 60_000) / 1000)
    writeFileSync(pkg.file, 'export default "v2"\n')
    utimesSync(pkg.file, oldSec, oldSec)
    utimesSync(pkg.dir, oldSec, oldSec)
    reader.clear()
    const third = await cache.getOrHash(pkg.dir)
    assert.equal(reader.reads.length, 1, `platform ${platform} must read live bytes after backdated rewrite`)
    assert.notEqual(third.hash, first.hash)
  }

  // POSIX platforms keep stat-verified cache hits and performance behavior.
  for (const platform of ['darwin', 'linux']) {
    const pkg = makePkg(root, `pkg-posix-${platform}`, 'export default "posix"\n')
    const reader = trackReads(t)
    const clockRef = { t: pkg.newestTs + 10_000 }
    const cache = createContentHashCache({ maxEntries: 4, racyWindowMs: CONTENT_HASH_RACY_WINDOW_MS, now: () => clockRef.t, platform })
    const first = await cache.getOrHash(pkg.dir)
    assert.equal(reader.reads.length, 1)
    reader.clear()
    const second = await cache.getOrHash(pkg.dir)
    assert.equal(reader.reads.length, 0, `platform ${platform} should keep stat-verified cache hit`)
    assert.equal(second.hash, first.hash)
    assert.equal(cache.size(), 1)
  }
})
