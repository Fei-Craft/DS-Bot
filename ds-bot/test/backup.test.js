import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync } from 'node:fs'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { readZipBuffer } from '../src/shared/zip.js'
import { decryptSecrets } from '../src/host/secrets-crypto.js'
import { STORAGE_MANIFEST } from '../src/host/storage-manifest.js'
import {
  createBackupArchive,
  restoreBackupArchive,
  checkBackupDeferral,
  sanitizeStateForBackup,
  selectPortableManifestEntries,
} from '../src/host/backup.js'
import {
  createLocalTarget,
  createWebdavTarget,
  createS3Target,
  pruneRetention,
} from '../src/host/backup-targets.js'
import {
  createBackupScheduler,
  nextAnchoredDelayMs,
} from '../src/host/backup-scheduler.js'

function makeTempHome() {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-backup-test-'))
  mkdirSync(join(dir, 'memory'), { recursive: true })
  mkdirSync(join(dir, 'learning'), { recursive: true })
  mkdirSync(join(dir, 'schedules'), { recursive: true })
  mkdirSync(join(dir, 'sessions'), { recursive: true })
  writeFileSync(join(dir, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-machine-alpha',
    bots: {
      'bot-a': { id: 'bot-a', name: 'Architect', role: 'Lead', model: 'deepseek-chat', parts: ['part-a'] },
    },
    rooms: {
      'room-1': { id: 'room-1', name: 'Design', members: ['bot-a'], parts: ['room-1'] },
    },
  }, null, 2))
  writeFileSync(join(dir, 'memory', 'MEMORY.md'), '# Shared Memory\n- Prefer atomic restores.\n')
  writeFileSync(join(dir, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [
      { id: 'sec-1', name: 'OPENAI_API_KEY', value: 'sk-test-secret-1234', scope: 'global' },
    ],
  }))
  // Rebuildable / non-portable files that MUST be excluded from backups:
  writeFileSync(join(dir, 'state.lock'), JSON.stringify({ pid: process.pid, token: 'own-tok', ts: Date.now() }))
  writeFileSync(join(dir, 'state.json.tmp'), 'partial')
  writeFileSync(join(dir, 'learning', 'memory.sqlite'), 'sqlite-index-cache')
  writeFileSync(join(dir, 'usage.sqlite'), 'usage-cache')
  return dir
}

test('STORAGE_MANIFEST portable filter excludes secrets by default, lock files, and rebuildable caches', async () => {
  const home = makeTempHome()
  try {
    const { portable } = selectPortableManifestEntries({ includeSessions: true, includeSecrets: false })
    const names = new Set(portable.map(e => e.name))
    assert.ok(names.has('state.json'))
    assert.ok(names.has('memory'))
    assert.ok(names.has('backup-config.json'))
    assert.ok(!names.has('secrets.json'))
    assert.ok(!names.has('state.lock'))
    assert.ok(!names.has('usage.sqlite'))

    const archive = await createBackupArchive({ home, skipDeferralCheck: true })
    assert.equal(archive.deferred, false)
    assert.ok(Buffer.isBuffer(archive.buffer))
    const entries = readZipBuffer(archive.buffer)

    assert.ok(entries.has('manifest.json'))
    assert.ok(entries.has('bot-home/state.json'))
    assert.ok(entries.has('bot-home/memory/MEMORY.md'))
    assert.ok(!entries.has('bot-home/secrets.json'), 'secrets.json must be excluded by default')
    assert.ok(!entries.has('bot-home/state.lock'), 'state.lock must never be backed up')
    assert.ok(!entries.has('bot-home/state.json.tmp'), 'temp files must never be backed up')
    assert.ok(!entries.has('bot-home/learning/memory.sqlite'), 'rebuildable SQLite index must be excluded')
    assert.ok(!entries.has('bot-home/usage.sqlite'), 'usage cache must be excluded')

    const backedUpState = JSON.parse(entries.get('bot-home/state.json').toString('utf8'))
    assert.equal(backedUpState.workspaceId, undefined, 'workspaceId must be stripped from exported state.json')
    assert.equal(Object.keys(backedUpState.bots).length, 1)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('sanitizeStateForBackup strips workspaceId without mutating source', () => {
  const original = { version: 1, workspaceId: 'ws-123', bots: { b1: { id: 'b1' } } }
  const { state: clean } = sanitizeStateForBackup(original)
  assert.equal(clean.workspaceId, undefined)
  assert.equal(original.workspaceId, 'ws-123')
})

test('opt-in encrypted secrets round-trip requires matching passphrase', async () => {
  const home = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-restore-sec-'))
  try {
    await assert.rejects(
      () => createBackupArchive({ home, skipDeferralCheck: true, includeSecrets: true, passphrase: 'short' }),
      /at least 8/i,
    )

    const archive = await createBackupArchive({
      home,
      skipDeferralCheck: true,
      includeSecrets: true,
      passphrase: 'correct horse battery staple',
    })
    const entries = readZipBuffer(archive.buffer)
    assert.ok(entries.has('bot-home/secrets.json'), 'encrypted secrets envelope must be present')
    const envelope = JSON.parse(entries.get('bot-home/secrets.json').toString('utf8'))
    assert.equal(envelope.encrypted, true, 'secrets.json in archive must be encrypted, never plaintext')
    assert.equal(envelope.OPENAI_API_KEY, undefined)

    // Wrong passphrase must fail
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: archive.buffer,
        mode: 'replace',
        passphrase: 'wrong passphrase here',
        ensureWorkspace: () => 'ws-machine-beta',
      }),
      /passphrase|decrypt/i,
    )

    // Correct passphrase restores secrets and rebinds workspaceId
    const res = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'replace',
      passphrase: 'correct horse battery staple',
      ensureWorkspace: () => 'ws-machine-beta',
    })
    assert.equal(res.ok, true)
    assert.equal(res.report.workspaceId, 'ws-machine-beta')
    assert.equal(res.report.secretsRestored, true)

    const restoredEnvelope = JSON.parse(readFileSync(join(targetHome, 'secrets.json'), 'utf8'))
    assert.equal(restoredEnvelope.encrypted, true, 'restored secrets.json stays encrypted at rest')
    const decrypted = decryptSecrets(restoredEnvelope, 'correct horse battery staple')
    assert.equal(decrypted.secrets[0].name, 'OPENAI_API_KEY')
    assert.equal(decrypted.secrets[0].value, 'sk-test-secret-1234')
    const restoredState = JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8'))
    assert.equal(restoredState.workspaceId, 'ws-machine-beta')
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('restore supports merge mode and rebinds workspaceId via ensureWorkspace', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-restore-merge-'))
  try {
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-local-existing',
      bots: {
        'bot-local': { id: 'bot-local', name: 'LocalBot', role: 'Helper', parts: ['part-local'] },
      },
      rooms: {},
    }, null, 2))

    const archive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    const res = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'merge',
      ensureWorkspace: () => 'ws-rebound-local',
    })
    assert.equal(res.ok, true)
    assert.equal(res.report.mode, 'merge')
    assert.equal(res.report.workspaceId, 'ws-rebound-local')
    assert.deepEqual(res.report.addedBots, ['bot-a'])

    const merged = JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8'))
    assert.equal(merged.workspaceId, 'ws-local-existing', 'merge mode preserves the local machine workspaceId')
    const botIds = Object.keys(merged.bots).sort()
    assert.deepEqual(botIds, ['bot-a', 'bot-local'])

    // Fresh machine without workspaceId rebinds via ensureWorkspace
    const freshHome = mkdtempSync(join(tmpdir(), 'ds-bot-restore-fresh-'))
    try {
      const freshRes = await restoreBackupArchive({
        home: freshHome,
        archiveBuffer: archive.buffer,
        mode: 'merge',
        ensureWorkspace: () => 'ws-rebound-fresh',
      })
      assert.equal(freshRes.report.workspaceId, 'ws-rebound-fresh')
      const freshState = JSON.parse(readFileSync(join(freshHome, 'state.json'), 'utf8'))
      assert.equal(freshState.workspaceId, 'ws-rebound-fresh')
    } finally {
      rmSync(freshHome, { recursive: true, force: true })
    }
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('restore rolls back atomically when beforeSwapHook throws', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-restore-rollback-'))
  try {
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-keep',
      bots: { 'bot-original': { id: 'bot-original', name: 'KeepMe' } },
    }))
    const archive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })

    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: archive.buffer,
        mode: 'replace',
        ensureWorkspace: () => 'ws-new',
        beforeSwapHook: () => { throw new Error('simulated disk error') },
      }),
      /simulated disk error/,
    )

    const intact = JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8'))
    assert.ok(intact.bots['bot-original'], 'original state.json must remain intact on failed swap')
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('checkBackupDeferral defers on active writer lock and active SQLite WAL', () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-defer-'))
  try {
    // Active writer lock held by another host/process with different token
    writeFileSync(join(home, 'state.lock'), JSON.stringify({ host: 'other-host', pid: 99999, token: 'other-writer', ts: Date.now() }))
    const d1 = checkBackupDeferral({ home, ownLockToken: 'my-token' })
    assert.equal(d1.deferred, true)
    assert.match(d1.reason, /writer|lock/i)

    // Own lock token does not defer
    const d2 = checkBackupDeferral({ home, ownLockToken: 'other-writer' })
    assert.equal(d2.deferred, false)

    // Active SQLite WAL file just modified defers backup
    writeFileSync(join(home, 'coordination.sqlite-wal'), Buffer.alloc(4096, 1))
    const d3 = checkBackupDeferral({ home, ownLockToken: 'other-writer' })
    assert.equal(d3.deferred, true)
    assert.match(d3.reason, /wal/i)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('nextAnchoredDelayMs and retention pruning work deterministically', async () => {
  const base = new Date(2026, 0, 1, 10, 15, 0, 0).getTime()
  const delay12h = nextAnchoredDelayMs({ interval: '12h', anchorHour: 2, anchorMinute: 0 }, base)
  assert.equal(delay12h, (3 * 60 + 45) * 60 * 1000, 'next 12h anchor from 10:15 should be 14:00 (3h45m)')

  const delayDaily = nextAnchoredDelayMs({ interval: 'daily', anchorHour: 2, anchorMinute: 0 }, base)
  assert.equal(delayDaily, (15 * 60 + 45) * 60 * 1000, 'next daily 02:00 anchor from 10:15 should be 15h45m')

  const stored = [
    { name: 'ds-bot-20260101-010000.zip', mtimeMs: 1000 },
    { name: 'ds-bot-20260101-020000.zip', mtimeMs: 2000 },
    { name: 'ds-bot-20260101-030000.zip', mtimeMs: 3000 },
    { name: 'ds-bot-20260101-040000.zip', mtimeMs: 4000 },
  ]
  const removed = []
  await pruneRetention({
    list: async () => stored,
    remove: async (name) => { removed.push(name) },
    maxBackups: 2,
  })
  assert.deepEqual(removed, ['ds-bot-20260101-020000.zip', 'ds-bot-20260101-010000.zip'])
})

test('local target and scheduler run backup, verify, and enforce maxBackups retention', async () => {
  const home = makeTempHome()
  const dest = mkdtempSync(join(tmpdir(), 'ds-bot-local-dest-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const target = createLocalTarget({ dir: dest })
    const testRes = await target.test()
    assert.equal(testRes.ok, true)

    let clockMs = Date.UTC(2026, 0, 1, 1, 0, 0)
    const scheduler = createBackupScheduler({
      home,
      nowFn: () => clockMs,
      readSecret: () => null,
      writeSecret: () => {},
    })
    await scheduler.saveConfig({
      target: 'local',
      local: { dir: dest },
      schedule: { enabled: false, interval: 'daily', retention: 2 },
    })

    const r1 = await scheduler.runBackup()
    assert.equal(r1.ok, true)
    clockMs = Date.UTC(2026, 0, 1, 2, 0, 0)
    const r2 = await scheduler.runBackup()
    assert.equal(r2.ok, true)
    clockMs = Date.UTC(2026, 0, 1, 3, 0, 0)
    const r3 = await scheduler.runBackup()
    assert.equal(r3.ok, true)

    const files = await target.list()
    assert.equal(files.length, 2, 'retention=2 must prune oldest backup')
    assert.ok(files.every(f => existsSync(join(dest, f.name))))
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dest, { recursive: true, force: true })
  }
})

test('WebDAV target uploads, lists, downloads, and deletes over HTTP Basic Auth', async () => {
  const store = new Map()
  let lastAuth = ''
  const server = http.createServer((req, res) => {
    lastAuth = req.headers.authorization || ''
    const urlPath = (req.url || '/').replace(/^\/dav\/?/, '')
    if (req.method === 'OPTIONS') {
      res.writeHead(200, { Allow: 'OPTIONS, GET, PUT, DELETE, PROPFIND, MKCOL' })
      res.end()
      return
    }
    if (req.method === 'MKCOL') {
      res.writeHead(201)
      res.end()
      return
    }
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        store.set(urlPath, Buffer.concat(chunks))
        res.writeHead(201)
        res.end()
      })
      return
    }
    if (req.method === 'GET') {
      const buf = store.get(urlPath)
      if (!buf) { res.writeHead(404); res.end(); return }
      res.writeHead(200)
      res.end(buf)
      return
    }
    if (req.method === 'DELETE') {
      store.delete(urlPath)
      res.writeHead(204)
      res.end()
      return
    }
    if (req.method === 'PROPFIND') {
      const items = [...store.entries()].map(([name, buf]) => `
        <d:response>
          <d:href>/dav/${name}</d:href>
          <d:propstat><d:prop>
            <d:getcontentlength>${buf.length}</d:getcontentlength>
            <d:getlastmodified>${new Date().toUTCString()}</d:getlastmodified>
          </d:prop></d:propstat>
        </d:response>`).join('')
      res.writeHead(207, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0"?><d:multistatus xmlns:d="DAV:">${items}</d:multistatus>`)
      return
    }
    res.writeHead(405)
    res.end()
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const target = createWebdavTarget({
      url: `http://127.0.0.1:${port}/dav`,
      username: 'alice',
      password: 'secret-password',
    })
    assert.equal((await target.test()).ok, true)
    assert.equal(lastAuth, `Basic ${Buffer.from('alice:secret-password').toString('base64')}`)

    const payload = Buffer.from('zip-payload-bytes')
    await target.upload('ds-bot-20260101-120000.zip', payload)
    const listed = await target.list()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, 'ds-bot-20260101-120000.zip')

    const downloaded = await target.download('ds-bot-20260101-120000.zip')
    assert.deepEqual(downloaded, payload)

    await target.remove('ds-bot-20260101-120000.zip')
    assert.equal((await target.list()).length, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('S3 target signs requests with AWS SigV4 and supports test, upload, list, download, remove', async () => {
  const objects = new Map()
  let seenAuth = ''
  const server = http.createServer((req, res) => {
    seenAuth = req.headers.authorization || ''
    const parsed = new URL(req.url, 'http://127.0.0.1')
    const parts = parsed.pathname.replace(/^\/+/, '').split('/')
    const key = parts.slice(1).join('/')

    if (req.method === 'HEAD') {
      res.writeHead(200)
      res.end()
      return
    }
    if (req.method === 'PUT') {
      const chunks = []
      req.on('data', c => chunks.push(c))
      req.on('end', () => {
        objects.set(key, Buffer.concat(chunks))
        res.writeHead(200)
        res.end()
      })
      return
    }
    if (req.method === 'GET' && parsed.searchParams.get('list-type') === '2') {
      const contents = [...objects.entries()].map(([k, buf]) => `
        <Contents>
          <Key>${k}</Key>
          <Size>${buf.length}</Size>
          <LastModified>${new Date().toISOString()}</LastModified>
        </Contents>`).join('')
      res.writeHead(200, { 'Content-Type': 'application/xml' })
      res.end(`<?xml version="1.0"?><ListBucketResult>${contents}</ListBucketResult>`)
      return
    }
    if (req.method === 'GET') {
      const buf = objects.get(key)
      if (!buf) { res.writeHead(404); res.end(); return }
      res.writeHead(200)
      res.end(buf)
      return
    }
    if (req.method === 'DELETE') {
      objects.delete(key)
      res.writeHead(204)
      res.end()
      return
    }
    res.writeHead(405)
    res.end()
  })

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = server.address()
    const target = createS3Target({
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'my-backups',
      region: 'us-east-1',
      prefix: 'ds-bot',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLEKEY',
    })
    assert.equal((await target.test()).ok, true)
    assert.match(seenAuth, /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/\d{8}\/us-east-1\/s3\/aws4_request/)

    const payload = Buffer.from('s3-zip-content')
    await target.upload('ds-bot-20260101-130000.zip', payload)
    const listed = await target.list()
    assert.equal(listed.length, 1)
    assert.equal(listed[0].name, 'ds-bot-20260101-130000.zip')

    const got = await target.download('ds-bot-20260101-130000.zip')
    assert.deepEqual(got, payload)

    await target.remove('ds-bot-20260101-130000.zip')
    assert.equal((await target.list()).length, 0)
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

test('ds-bot/package.json dsh.dataDirs aligns with STORAGE_MANIFEST portable paths', () => {
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'))
  assert.equal(pkg.dsh?.dataDirsVersion, 1)
  assert.ok(Array.isArray(pkg.dsh?.dataDirs), 'package.json must declare dsh.dataDirs array')
  const ids = pkg.dsh.dataDirs.map(d => d.id)
  assert.ok(ids.includes('dsbot-dsh-home'))
  assert.ok(ids.includes('dsbot-desktop-home'))

  const dshEntry = pkg.dsh.dataDirs.find(d => d.id === 'dsbot-dsh-home')
  const botChild = dshEntry.children.find(c => c.path === 'bot')
  assert.ok(botChild && Array.isArray(botChild.exclude), 'dsh.dataDirs bot child must declare exclude list')
  const excluded = new Set(botChild.exclude)
  // Sensitive / lock / rebuildable entries must be excluded
  for (const mustExclude of ['state.lock', 'secrets.json', 'logs', 'usage.sqlite*', 'chat-index.sqlite*', '.env']) {
    assert.ok(excluded.has(mustExclude), `dsh.dataDirs exclude missing "${mustExclude}"`)
  }
  // Core non-secret portable entries must NOT be excluded
  const secretOrLocalFiles = new Set(['secrets.json', '.env', 'api-tokens.json', 'api-token-usage.json', 'browser-profiles/*/cookies.json'])
  const manifestPortable = STORAGE_MANIFEST
    .filter(e => e.scope === 'bot-home' && e.moveWithData && !e.rebuildable && !secretOrLocalFiles.has(e.name))
    .map(e => e.name)
  for (const name of manifestPortable) {
    assert.ok(!excluded.has(name), `dsh.dataDirs must not exclude portable entry "${name}"`)
  }
})
