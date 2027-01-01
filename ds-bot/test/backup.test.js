import test from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { chmodSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync, readFileSync, existsSync, rmSync, statSync, utimesSync } from 'node:fs'
import http from 'node:http'
import { hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { zstdCompressSync } from 'node:zlib'
import { createZipBuffer, createZipFile, needsLocalZip64Header, normalizeZipPath, readZipBuffer, readZipFile, verifyZipFile, writeBufferChunk } from '../src/host/zip.js'
import { decryptSecrets, encryptSecrets, isEncryptedSecretsFile } from '../src/host/secrets-crypto.js'
import { redactor } from '../src/host/secrets-redact.js'
import { createRuntime } from '../index.js'
import { install as installStore, segmentNoteFile } from '../src/host/store.js'
import { install as installSecrets } from '../src/host/secrets.js'
import { fakeContext } from './fake-ctx.js'
import { STORAGE_MANIFEST } from '../src/host/storage-manifest.js'
import {
  createBackupArchive,
  encodeDshSegment,
  restoreBackupArchive,
  checkBackupDeferral,
  formatBackupFilename,
  mergeStates,
  moveDirWithExdevFallback,
  rollbackMergeFiles,
  sanitizeStateForBackup,
  selectPortableManifestEntries,
} from '../src/host/backup.js'
import {
  BACKUP_SECRET_NAMES,
  createLocalTarget,
  createWebdavTarget,
  createS3Target,
  pruneRetention,
  signAwsV4Request,
} from '../src/host/backup-targets.js'
import {
  MAX_RESTORE_ARCHIVE_BASE64_BYTES,
  backupRoutes,
  createBackupScheduler,
  install as installBackupScheduler,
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

test('checkBackupDeferral defers on active writer lock and allows own lock token', () => {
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
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('SQLite WAL-mode coordination.sqlite is snapshotted via VACUUM INTO and restores cleanly', async () => {
  const home = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-restore-wal-'))
  const dbPath = join(home, 'coordination.sqlite')
  const db = new DatabaseSync(dbPath)
  try {
    db.exec('PRAGMA journal_mode = WAL;')
    db.exec('CREATE TABLE tasks (id TEXT PRIMARY KEY, title TEXT NOT NULL);')
    db.exec("INSERT INTO tasks (id, title) VALUES ('t1', 'Snapshot consistency test');")
    // Leave WAL uncheckpointed while taking the backup.
    const archive = await createBackupArchive({ home, skipDeferralCheck: true })
    const entries = readZipBuffer(archive.buffer)
    assert.ok(entries.has('bot-home/coordination.sqlite'), 'coordination.sqlite must be backed up')
    assert.ok(!entries.has('bot-home/coordination.sqlite-wal'), 'WAL sidecar must not be copied raw')

    const res = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'replace',
    })
    assert.equal(res.ok, true)

    const restoredDb = new DatabaseSync(join(targetHome, 'coordination.sqlite'))
    try {
      const row = restoredDb.prepare('SELECT id, title FROM tasks WHERE id = ?').get('t1')
      assert.deepEqual({ ...row }, { id: 't1', title: 'Snapshot consistency test' })
    } finally {
      restoredDb.close()
    }
  } finally {
    db.close()
    rmSync(home, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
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
      readSecrets: () => ({}),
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

  for (const id of ['dsbot-dsh-home', 'dsbot-desktop-home']) {
    const entry = pkg.dsh.dataDirs.find(d => d.id === id)
    const botChild = entry.children.find(c => c.path === 'bot')
    assert.ok(botChild && Array.isArray(botChild.exclude), `${id} bot child must declare exclude list`)
    const excluded = new Set(botChild.exclude)
    // Sensitive / lock / rebuildable entries must be excluded
    for (const mustExclude of [
      'state.lock',
      'secrets.json',
      'logs',
      'usage.sqlite*',
      'chat-index.sqlite*',
      '.env',
      'api-tokens.json',
      'mcp.json',
      'phone.json',
      'dsh-remote-auth.json',
      'connectors',
      'secrets.json.*',
      '*.tmp',
      '*.tmp.*',
      '*.broken-*',
      '*.replaced-*',
      'secret-refs',
      'secret-files',
      'memory/pending.json',
      'announcements.json',
      'backups',
    ]) {
      assert.ok(excluded.has(mustExclude), `${id} dsh.dataDirs exclude missing "${mustExclude}"`)
    }
    // Core non-secret portable entries must NOT be excluded
    const secretOrLocalFiles = new Set([
      'secrets.json',
      '.env',
      'api-tokens.json',
      'api-token-usage.json',
      'mcp.json',
      'phone.json',
      'dsh-remote-auth.json',
      'connectors',
      'browser-profiles/*/cookies.json',
      'memory/pending.json',
    ])
    const manifestPortable = STORAGE_MANIFEST
      .filter(e => e.scope === 'bot-home' && e.moveWithData && !e.rebuildable && !secretOrLocalFiles.has(e.name))
      .map(e => e.name)
    for (const name of manifestPortable) {
      assert.ok(!excluded.has(name), `${id} dsh.dataDirs must not exclude portable entry "${name}"`)
    }
  }
})

test('replace restore preserves unbacked-up local/protected files and rolls back if dsh-home commit fails', async () => {
  const sourceDsh = mkdtempSync(join(tmpdir(), 'ds-bot-src-dsh-'))
  const sourceHome = join(sourceDsh, 'bot')
  const targetDsh = mkdtempSync(join(tmpdir(), 'ds-bot-tgt-dsh-'))
  const targetHome = join(targetDsh, 'bot')
  try {
    mkdirSync(join(sourceHome, 'memory'), { recursive: true })
    mkdirSync(join(sourceDsh, 'sessions', '_no-cwd', 'sess-1'), { recursive: true })
    writeFileSync(join(sourceHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-new': { id: 'bot-new', name: 'RestoredBot' } },
      rooms: {},
    }))
    writeFileSync(
      join(sourceDsh, 'sessions', '_no-cwd', 'sess-1', 'session.v4.jsonl'),
      `${JSON.stringify({ type: 'session', version: 4, id: 'sess-1', createdAt: 1736931600000 })}\n`,
    )

    mkdirSync(join(targetHome, 'secret-refs'), { recursive: true })
    mkdirSync(join(targetHome, 'secret-files'), { recursive: true })
    mkdirSync(join(targetHome, 'browser-profiles', 'bot-local'), { recursive: true })
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-local',
      bots: { 'bot-old': { id: 'bot-old', name: 'OldBot' } },
      rooms: {},
    }))
    writeFileSync(join(targetHome, 'secrets.json'), JSON.stringify({ version: 1, secrets: [{ name: 'KEEP', value: 'v1' }] }))
    writeFileSync(join(targetHome, '.env'), 'LOCAL_ONLY=1\n')
    writeFileSync(join(targetHome, 'api-tokens.json'), '{"tokens":[]}')
    writeFileSync(join(targetHome, 'api-endpoint.json'), '{"port":1234}')
    writeFileSync(join(targetHome, 'secret-refs', 'ref-1'), 'ref-data')
    writeFileSync(join(targetHome, 'secret-files', 'file-1'), 'file-data')
    writeFileSync(join(targetHome, 'browser-profiles', 'bot-local', 'cookies.json'), '[{"name":"sid"}]')

    const archive = await createBackupArchive({ home: sourceHome, dshHome: sourceDsh, skipDeferralCheck: true })

    // 1. Replace mode preserves local/protected files not in archive.
    const res = await restoreBackupArchive({
      home: targetHome,
      dshHome: targetDsh,
      archiveBuffer: archive.buffer,
      mode: 'replace',
    })
    assert.equal(res.ok, true)
    assert.ok(JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8')).bots['bot-new'])
    assert.equal(JSON.parse(readFileSync(join(targetHome, 'secrets.json'), 'utf8')).secrets[0].name, 'KEEP')
    assert.equal(readFileSync(join(targetHome, '.env'), 'utf8'), 'LOCAL_ONLY=1\n')
    assert.equal(readFileSync(join(targetHome, 'api-tokens.json'), 'utf8'), '{"tokens":[]}')
    assert.equal(existsSync(join(targetHome, 'api-endpoint.json')), false, 'transient api-endpoint.json must not be preserved on replace restore')
    assert.equal(readFileSync(join(targetHome, 'secret-refs', 'ref-1'), 'utf8'), 'ref-data')
    assert.equal(readFileSync(join(targetHome, 'secret-files', 'file-1'), 'utf8'), 'file-data')
    assert.equal(readFileSync(join(targetHome, 'browser-profiles', 'bot-local', 'cookies.json'), 'utf8'), '[{"name":"sid"}]')

    // 2. If dsh-home commit fails (e.g. dshHome is a regular file), bot-home rolls back to prior state.
    const blockerFile = join(targetDsh, 'not-a-dir')
    writeFileSync(blockerFile, 'blocker')
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-before-fail': { id: 'bot-before-fail', name: 'BeforeFail' } },
    }))
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        dshHome: blockerFile,
        archiveBuffer: archive.buffer,
        mode: 'replace',
      }),
    )
    const rolledBack = JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8'))
    assert.ok(rolledBack.bots['bot-before-fail'], 'bot-home must roll back when dsh-home commit fails')
  } finally {
    rmSync(sourceDsh, { recursive: true, force: true })
    rmSync(targetDsh, { recursive: true, force: true })
  }
})

test('readZipBuffer rejects ZIP bombs via maxOutputLength and rejects duplicate entry names', () => {
  // Build a highly compressible payload and forge uncompSize=1 in its central directory header.
  const big = Buffer.alloc(64 * 1024, 0x41)
  const zip = createZipBuffer([{ name: 'bomb.txt', data: big }])
  const forged = Buffer.from(zip)
  // Find central directory signature 0x02014b50 and overwrite uncompSize (offset +24) with 1.
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  const cdOff = forged.indexOf(cdSig)
  assert.ok(cdOff > 0)
  forged.writeUInt32LE(1, cdOff + 24)
  assert.throws(
    () => readZipBuffer(forged, { maxTotalBytes: 1024 }),
    /exceeds maximum uncompressed size/i,
  )

  // Duplicate central directory entry pointing to the same filename must be rejected.
  const single = createZipBuffer([{ name: 'manifest.json', data: '{}' }])
  const singleCdOff = single.indexOf(cdSig)
  const eocdSig = Buffer.from([0x50, 0x4b, 0x05, 0x06])
  const eocdOff = single.indexOf(eocdSig)
  const cdEntry = single.subarray(singleCdOff, eocdOff)
  const dupEocd = Buffer.from(single.subarray(eocdOff))
  dupEocd.writeUInt16LE(2, 8)
  dupEocd.writeUInt16LE(2, 10)
  dupEocd.writeUInt32LE(cdEntry.length * 2, 12)
  const dupZip = Buffer.concat([single.subarray(0, eocdOff), cdEntry, dupEocd])
  assert.throws(() => readZipBuffer(dupZip), /Duplicate ZIP entry/i)
})

test('createLocalTarget rejects path traversal and non-archive filenames', async () => {
  const dest = mkdtempSync(join(tmpdir(), 'ds-bot-local-safe-'))
  try {
    const target = createLocalTarget({ dir: dest })
    for (const bad of ['../secrets.json', 'sub/ds-bot-1.zip', 'ds-bot-../evil.zip', 'not-a-backup.txt', '..\\ds-bot-1.zip']) {
      await assert.rejects(() => target.download(bad), /Invalid backup archive filename/i)
      await assert.rejects(() => target.remove(bad), /Invalid backup archive filename/i)
      await assert.rejects(() => target.upload(bad, Buffer.from('x')), /Invalid backup archive filename/i)
    }
  } finally {
    rmSync(dest, { recursive: true, force: true })
  }
})

test('S3 SigV4 uses RFC 3986 encoding + ASCII sorting, validates protocol, and blocks cross-origin redirects', async () => {
  assert.throws(
    () => createS3Target({ endpoint: 'file:///etc/passwd', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's' }),
    /http:\/\/ or https:\/\//i,
  )

  const fixedNow = new Date('2026-01-01T00:00:00.000Z')
  const h1 = signAwsV4Request({
    method: 'GET',
    url: "https://s3.example.com/bucket?a=1&B=2&k=a'b(c)*!",
    region: 'us-east-1',
    accessKeyId: 'AKIA',
    secretAccessKey: 'SECRET',
    now: fixedNow,
  })
  const h2 = signAwsV4Request({
    method: 'GET',
    url: "https://s3.example.com/bucket?B=2&a=1&k=a'b(c)*!",
    region: 'us-east-1',
    accessKeyId: 'AKIA',
    secretAccessKey: 'SECRET',
    now: fixedNow,
  })
  assert.equal(h1.Authorization, h2.Authorization, 'SigV4 query sorting must be order-independent')

  // Cross-origin 3xx redirect must be blocked for both WebDAV and S3.
  const redirectFetch = async () => new Response(null, {
    status: 302,
    headers: { location: 'https://evil.example.net/steal' },
  })
  const webdav = createWebdavTarget({ url: 'https://dav.example.com/root', username: 'u', password: 'p', fetchImpl: redirectFetch })
  await assert.rejects(() => webdav.test(), /cross-origin redirect/i)

  const s3 = createS3Target({ endpoint: 'https://s3.example.com', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetchImpl: redirectFetch })
  await assert.rejects(() => s3.test(), /redirect/i)

  const sameOriginRedirectFetch = async () => new Response(null, {
    status: 307,
    headers: { location: 'https://s3.example.com/other-bucket' },
  })
  const s3Same = createS3Target({ endpoint: 'https://s3.example.com', bucket: 'b', accessKeyId: 'k', secretAccessKey: 's', fetchImpl: sameOriginRedirectFetch })
  await assert.rejects(() => s3Same.test(), /redirect/i)

  // Malformed percent-encoding in WebDAV PROPFIND href must not crash list().
  const badHrefFetch = async () => new Response(
    '<d:multistatus xmlns:d="DAV:"><d:response><d:href>/dav/%E0%A4%A</d:href></d:response><d:response><d:href>/dav/ds-bot-20260101-120000.zip</d:href><d:propstat><d:prop><d:getcontentlength>42</d:getcontentlength></d:prop></d:propstat></d:response></d:multistatus>',
    { status: 207 },
  )
  const webdavBad = createWebdavTarget({ url: 'https://dav.example.com/dav', fetchImpl: badHrefFetch })
  const listed = await webdavBad.list()
  assert.equal(listed.length, 1)
  assert.equal(listed[0].name, 'ds-bot-20260101-120000.zip')
})

test('createBackupArchive verifies archive passphrase when secrets.json is already encrypted at rest', async () => {
  const home = makeTempHome()
  try {
    const encrypted = encryptSecrets({ version: 1, secrets: [{ id: 's1', name: 'KEY', value: 'val' }] }, 'original-passphrase')
    writeFileSync(join(home, 'secrets.json'), JSON.stringify(encrypted, null, 2))

    await assert.rejects(
      () => createBackupArchive({ home, skipDeferralCheck: true, includeSecrets: true, passphrase: 'wrong-passphrase' }),
      /passphrase/i,
    )

    const ok = await createBackupArchive({ home, skipDeferralCheck: true, includeSecrets: true, passphrase: 'original-passphrase' })
    assert.equal(ok.verified, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('restore refuses empty passphrase for encrypted secrets, blocks live replace, and enforces privacy merge invariants', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-restore-guards-'))
  try {
    // 1. Archive with encrypted secrets must refuse restore when passphrase is omitted.
    const secArchive = await createBackupArchive({
      home: sourceHome,
      skipDeferralCheck: true,
      includeSecrets: true,
      passphrase: 'strong-passphrase-123',
    })
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: secArchive.buffer,
        mode: 'merge',
        passphrase: '',
      }),
      /passphrase/i,
    )

    // 2. Live host refuses replace mode; offline replace refuses active state.lock.
    const plainArchive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: plainArchive.buffer,
        mode: 'replace',
        liveHost: true,
      }),
      /offline|replace/i,
    )
    writeFileSync(join(targetHome, 'state.lock'), JSON.stringify({ host: 'other', pid: 99999, token: 'busy', ts: Date.now() }))
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: plainArchive.buffer,
        mode: 'replace',
      }),
      /running|writer|lock/i,
    )
    rmSync(join(targetHome, 'state.lock'), { force: true })

    // 3. Merge preserves privateArchives/deletedBots and rejects overlapping private folders.
    writeFileSync(join(sourceHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-priv-src': { id: 'bot-priv-src', name: 'SrcPriv', private: true, workDir: '/tmp/shared-proj/sub' },
      },
      rooms: {},
      privateArchives: [{ id: 'arch-src', name: 'ArchSrc', workDir: '/tmp/arch-src' }],
      deletedBots: { 'del-src': { id: 'del-src', name: 'OldSrc' } },
    }))
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-priv-local': { id: 'bot-priv-local', name: 'LocalPriv', private: true, workDir: '/tmp/shared-proj' },
      },
      rooms: {},
      privateArchives: [{ id: 'arch-local', name: 'ArchLocal', workDir: '/tmp/arch-local' }],
      deletedBots: { 'del-local': { id: 'del-local', name: 'OldLocal' } },
    }))
    const overlapArchive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: overlapArchive.buffer,
        mode: 'merge',
      }),
      /overlap|private/i,
    )

    // Non-overlapping private bots merge cleanly and preserve privateArchives + deletedBots.
    writeFileSync(join(sourceHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-priv-src': { id: 'bot-priv-src', name: 'SrcPriv', private: true, workDir: '/tmp/other-proj' },
      },
      rooms: {},
      privateArchives: [{ id: 'arch-src', name: 'ArchSrc', workDir: '/tmp/arch-src' }],
      deletedBots: { 'del-src': { id: 'del-src', name: 'OldSrc' } },
    }))
    const cleanArchive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    const mergeRes = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: cleanArchive.buffer,
      mode: 'merge',
    })
    assert.equal(mergeRes.ok, true)
    const mergedState = JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8'))
    assert.deepEqual(mergedState.privateArchives.map(a => a.id).sort(), ['arch-local', 'arch-src'])
    assert.ok(mergedState.deletedBots['del-local'])
    assert.ok(mergedState.deletedBots['del-src'])
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('S3 target paginates IsTruncated responses and decodes XML entities', async () => {
  let calls = 0
  const pagedFetch = async (url) => {
    calls++
    const parsed = new URL(url)
    const token = parsed.searchParams.get('continuation-token')
    if (!token) {
      return new Response(`<?xml version="1.0"?><ListBucketResult>
        <IsTruncated>true</IsTruncated>
        <NextContinuationToken>tok&amp;2</NextContinuationToken>
        <Contents><Key>ds-bot/ds-bot-20260101-010000.zip</Key><Size>10</Size><LastModified>2026-01-01T01:00:00.000Z</LastModified></Contents>
      </ListBucketResult>`, { status: 200 })
    }
    assert.equal(token, 'tok&2', 'NextContinuationToken XML entities must be decoded')
    return new Response(`<?xml version="1.0"?><ListBucketResult>
      <IsTruncated>false</IsTruncated>
      <Contents><Key>ds-bot/ds-bot-20260101-020000.zip</Key><Size>20</Size><LastModified>2026-01-01T02:00:00.000Z</LastModified></Contents>
    </ListBucketResult>`, { status: 200 })
  }
  const s3 = createS3Target({
    endpoint: 'https://s3.example.com',
    bucket: 'b',
    prefix: 'ds-bot',
    accessKeyId: 'AKIA',
    secretAccessKey: 'SECRET',
    fetchImpl: pagedFetch,
  })
  const listed = await s3.list()
  assert.equal(calls, 2)
  assert.equal(listed.length, 2)
  assert.equal(listed[0].name, 'ds-bot-20260101-020000.zip')
  assert.equal(listed[1].name, 'ds-bot-20260101-010000.zip')
})

test('backup scheduler enforces read-only function check, passphrase for includeSecrets, and safe archivePath', async () => {
  const home = makeTempHome()
  const dest = mkdtempSync(join(tmpdir(), 'ds-bot-sched-dest-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    let roReason = 'viewing-only'
    const scheduler = createBackupScheduler({
      home,
      isReadOnly: () => roReason !== undefined,
      readSecrets: () => ({}),
      writeSecret: () => {},
    })
    await assert.rejects(() => scheduler.saveConfig({ target: 'local', local: { dir: dest } }), /read-only/i)

    roReason = undefined
    await scheduler.saveConfig({ target: 'local', local: { dir: dest }, includeSecrets: true })
    // Manual run with includeSecrets=true and no passphrase must throw.
    await assert.rejects(() => scheduler.runBackup({ trigger: 'manual' }), /passphrase/i)
    // Scheduled run with includeSecrets=true and no passphrase records warning and skips secrets.
    const schedRes = await scheduler.runBackup({ trigger: 'scheduled' })
    assert.equal(schedRes.ok, true)
    assert.match(schedRes.warning || '', /passphrase/i)

    // archivePath outside local.dir / <home>/backups must be rejected.
    await assert.rejects(
      () => scheduler.restore({ archivePath: '/etc/passwd', mode: 'merge' }),
      /configured backup folder/i,
    )
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dest, { recursive: true, force: true })
  }
})

test('normalizeZipPath rejects nested Windows drive letters and restore rejects disallowed dsh-home entries', async () => {
  assert.throws(() => normalizeZipPath('bot-home/C:/evil.txt'), /drive letter/i)
  assert.throws(() => normalizeZipPath('dsh-home/D:foo/bar.txt'), /drive letter/i)
  assert.equal(normalizeZipPath('bot-home/memory/MEMORY.md'), 'bot-home/memory/MEMORY.md')

  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-allow-'))
  const targetHome = join(dshRoot, 'bot')
  mkdirSync(targetHome, { recursive: true })
  try {
    const baseState = JSON.stringify({ version: 1, bots: {}, rooms: {} })
    const manifest = JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 })

    // Disallowed dsh-home entry (not in STORAGE_MANIFEST portable dsh-home allowlist)
    const badDshZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/.credentials.yaml', data: 'api_key: stolen\n' },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badDshZip, mode: 'merge' }),
      /Disallowed dsh-home entry/i,
    )

    // Overlapping bot-home path smuggled under dsh-home/bot/
    const overlapDshZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/bot/secrets.json', data: '{"secrets":[]}' },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: overlapDshZip, mode: 'merge' }),
      /Disallowed dsh-home entry|overlaps bot-home/i,
    )

    // Manifest-approved dsh-home/sessions/... restores cleanly
    const sessionHeader = `${JSON.stringify({ type: 'session', version: 4, id: 'sess-1', createdAt: 1736931600000 })}\n`
    const goodDshZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-1/session.v4.jsonl', data: sessionHeader },
    ])
    const ok = await restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: goodDshZip, mode: 'merge' })
    assert.equal(ok.ok, true)
    assert.equal(existsSync(join(dshRoot, 'sessions', '_no-cwd', 'sess-1', 'session.v4.jsonl')), true)
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
  }
})

test('merge restore overwrites root state.json without clobbering nested state.json files', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-nested-state-'))
  try {
    mkdirSync(join(sourceHome, 'learning'), { recursive: true })
    writeFileSync(join(sourceHome, 'learning', 'state.json'), JSON.stringify({ from: 'archive' }))

    mkdirSync(join(targetHome, 'learning'), { recursive: true })
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-local',
      bots: { 'bot-local': { id: 'bot-local', name: 'LocalBot' } },
      rooms: {},
    }))
    writeFileSync(join(targetHome, 'learning', 'state.json'), JSON.stringify({ from: 'local-keep' }))

    const archive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    const res = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'merge',
    })
    assert.equal(res.ok, true)
    const rootState = JSON.parse(readFileSync(join(targetHome, 'state.json'), 'utf8'))
    assert.ok(rootState.bots['bot-a'], 'root state.json must be merged')
    assert.ok(rootState.bots['bot-local'], 'existing local bot must be preserved in root state.json')
    const nestedState = JSON.parse(readFileSync(join(targetHome, 'learning', 'state.json'), 'utf8'))
    assert.equal(nestedState.from, 'local-keep', 'nested learning/state.json must not be overwritten in merge mode')
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('createS3Target.uploadFile streams from disk with Content-Length and SigV4 hash', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'ds-bot-s3-stream-'))
  let seenLength = ''
  let seenHash = ''
  let received = Buffer.alloc(0)
  const server = http.createServer((req, res) => {
    seenLength = req.headers['content-length'] || ''
    seenHash = req.headers['x-amz-content-sha256'] || ''
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      received = Buffer.concat(chunks)
      res.writeHead(200)
      res.end()
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  try {
    const filePath = join(tmpDir, 'ds-bot-20260101-140000.zip')
    const payload = Buffer.alloc(128 * 1024, 0x5a)
    writeFileSync(filePath, payload)
    const { port } = server.address()
    const target = createS3Target({
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'my-backups',
      region: 'us-east-1',
      prefix: 'ds-bot',
      accessKeyId: 'AKIAEXAMPLE',
      secretAccessKey: 'SECRETEXAMPLEKEY',
      timeoutMs: 5000,
      transferTimeoutMs: 60_000,
    })
    assert.equal(typeof target.uploadFile, 'function')
    await target.uploadFile('ds-bot-20260101-140000.zip', filePath)
    assert.equal(Number(seenLength), payload.length)
    assert.match(seenHash, /^[0-9a-f]{64}$/)
    assert.deepEqual(received, payload)
  } finally {
    await new Promise(resolve => server.close(resolve))
    rmSync(tmpDir, { recursive: true, force: true })
  }
})

test('backup scheduler reschedules after overlapping manual run and reloads config after restore', async () => {
  const home = makeTempHome()
  const dest = mkdtempSync(join(tmpdir(), 'ds-bot-sched-reload-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({}),
      writeSecret: () => {},
    })
    await scheduler.saveConfig({
      target: 'local',
      local: { dir: dest },
      schedule: { enabled: true, interval: 'daily', retention: 5 },
    })

    // Create a backup containing retention: 5
    const backed = await scheduler.runBackup({ trigger: 'manual' })
    assert.equal(backed.ok, true)

    // Overlapping scheduled trigger while a manual backup is already running must still re-arm the timer.
    const [manualRes, skippedSchedRes] = await Promise.all([
      scheduler.runBackup({ trigger: 'manual' }),
      scheduler.runBackup({ trigger: 'scheduled' }),
    ])
    assert.equal(manualRes.ok, true)
    assert.equal(skippedSchedRes.ok, true)
    assert.ok(scheduler.status().scheduler.nextRunAt, 'scheduled timer must remain armed after overlapping run')

    // Verify restore reloads restored backup-config.json into memory and reconciles the schedule.
    const restoreHome = mkdtempSync(join(tmpdir(), 'ds-bot-sched-restore-home-'))
    try {
      const sched2 = createBackupScheduler({
        home: restoreHome,
        readSecrets: () => ({}),
        writeSecret: () => {},
      })
      await sched2.saveConfig({
        target: 'local',
        local: { dir: dest },
        schedule: { enabled: false, interval: 'weekly', retention: 3 },
      })
      // Remove local backup-config.json so merge restore brings in the archived one, then verify
      // in-memory reload while ensuring untrusted remote/local paths and auto-schedule stay disabled.
      rmSync(join(restoreHome, 'backup-config.json'), { force: true })
      const res = await sched2.restore({ filename: backed.entry.filename, mode: 'merge' })
      assert.equal(res.ok, true)
      const status = sched2.status()
      assert.equal(status.config.schedule.enabled, false, 'restored backup-config.json must not auto-activate schedule')
      assert.equal(status.config.target, 'local', 'restored backup-config.json must reset target to local')
      assert.equal(status.config.local.dir, join(restoreHome, 'backups'), 'restored backup-config.json must reset local.dir to target home')
      assert.equal(status.config.schedule.retention, 5, 'non-sensitive retention preference is preserved and reloaded')
      assert.equal(status.scheduler.nextRunAt, null, 'disabled schedule must not arm timer')
      sched2.dispose()
    } finally {
      rmSync(restoreHome, { recursive: true, force: true })
    }
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dest, { recursive: true, force: true })
  }
})

test('createZipFile rejects cleanly when output path cannot be opened', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-zip-err-'))
  try {
    // Passing an existing directory as outputPath triggers EISDIR error on the write stream.
    await assert.rejects(
      () => createZipFile(dir, [{ name: 'a.txt', data: Buffer.alloc(64 * 1024, 0x61) }]),
      (err) => err && (err.code === 'EISDIR' || /EISDIR|directory/i.test(String(err.message))),
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createBackupArchive writes outputPath atomically and leaves no leftover temp files', async () => {
  const home = makeTempHome()
  const outDir = mkdtempSync(join(tmpdir(), 'ds-bot-atomic-out-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const outPath = join(outDir, 'daily.zip')
    writeFileSync(outPath, 'previous-good-backup-sentinel')

    const res = await createBackupArchive({ home, outputPath: outPath })
    assert.equal(res.deferred, false)
    assert.equal(res.archivePath, outPath)
    assert.equal(res.verified, true)

    // No leftover .tmp staging files in output directory.
    const files = readdirSync(outDir)
    assert.deepEqual(files, ['daily.zip'])
    const entries = readZipBuffer(readFileSync(outPath))
    assert.ok(entries.has('manifest.json'))
    assert.ok(entries.has('bot-home/state.json'))
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(outDir, { recursive: true, force: true })
  }
})

test('restoreBackupArchive serializes concurrent restores and preserves live-PID stage directories', async () => {
  const srcA = makeTempHome()
  const srcB = makeTempHome()
  const dstParent = mkdtempSync(join(tmpdir(), 'ds-bot-concurrent-restore-'))
  const dstHome = join(dstParent, 'bot')
  try {
    rmSync(join(srcA, 'state.lock'), { force: true })
    rmSync(join(srcB, 'state.lock'), { force: true })
    writeFileSync(join(srcB, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-b',
      bots: { 'bot-b': { id: 'bot-b', name: 'Builder', role: 'Dev', model: 'deepseek-chat', parts: ['part-b'] } },
      rooms: {},
    }, null, 2))
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-local',
      bots: { 'bot-local': { id: 'bot-local', name: 'Local' } },
      rooms: {},
    }, null, 2))

    const archiveA = await createBackupArchive({ home: srcA })
    const archiveB = await createBackupArchive({ home: srcB })

    // Create a simulated active stage directory owned by this live PID (must be preserved)
    // and an orphaned stage directory owned by a dead PID (must be cleaned up).
    const homeBase = basename(dstHome)
    const liveStage = join(dirname(dstHome), `.${homeBase}.restore-${Date.now()}-${process.pid}-live01`)
    const deadStage = join(dirname(dstHome), `.${homeBase}.restore-1000-99999999-dead01`)
    mkdirSync(liveStage, { recursive: true })
    mkdirSync(deadStage, { recursive: true })
    writeFileSync(join(liveStage, '.ds-bot-restoring'), JSON.stringify({ pid: process.pid, host: hostname(), startedAt: Date.now() }))
    writeFileSync(join(deadStage, '.ds-bot-restoring'), JSON.stringify({ pid: 99999999, host: hostname(), startedAt: 1000 }))

    const order = []
    let releaseFirst
    const firstPaused = new Promise((r) => { releaseFirst = r })
    let firstEntered
    const waitFirstEntered = new Promise((r) => { firstEntered = r })

    const p1 = restoreBackupArchive({
      archiveBuffer: archiveA.buffer,
      home: dstHome,
      mode: 'merge',
      beforeSwapHook: async () => {
        order.push('a-start')
        firstEntered()
        await firstPaused
        order.push('a-end')
      },
    })

    await waitFirstEntered
    const p2 = restoreBackupArchive({
      archiveBuffer: archiveB.buffer,
      home: dstHome,
      mode: 'merge',
      beforeSwapHook: async () => {
        order.push('b-start')
      },
    })

    // Give p2 a tick to ensure it is queued behind p1 and did not enter beforeSwapHook yet.
    await new Promise(r => setTimeout(r, 30))
    assert.deepEqual(order, ['a-start'])
    releaseFirst()

    const [r1, r2] = await Promise.all([p1, p2])
    assert.deepEqual(r1.report.addedBots, ['bot-a'])
    assert.deepEqual(r2.report.addedBots, ['bot-b'])
    assert.deepEqual(order, ['a-start', 'a-end', 'b-start'])

    const finalState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.deepEqual(Object.keys(finalState.bots).sort(), ['bot-a', 'bot-b', 'bot-local'])
    assert.equal(existsSync(liveStage), true, 'live-PID stage directory must not be deleted by orphan cleanup')
    assert.equal(existsSync(deadStage), false, 'dead-PID stage directory must be cleaned up')
  } finally {
    rmSync(srcA, { recursive: true, force: true })
    rmSync(srcB, { recursive: true, force: true })
    rmSync(dstParent, { recursive: true, force: true })
  }
})

test('readZipFile cleans up streams when DEFLATE data is corrupt or consumer aborts early', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-zip-fd-'))
  try {
    const zipPath = join(dir, 'sample.zip')
    const payload = Buffer.from('A'.repeat(4096), 'utf8')
    await createZipFile(zipPath, [{ name: 'big.txt', data: payload, compress: true }])

    // 1. Consumer aborts mid-stream without exhausting chunks — must propagate error and close stream cleanly.
    await assert.rejects(
      () => readZipFile(zipPath, async ({ chunks }) => {
        for await (const chunk of chunks) {
          assert.ok(chunk.length > 0)
          throw new Error('simulated consumer abort')
        }
      }),
      /simulated consumer abort/,
    )

    // 2. Corrupt DEFLATE payload bytes — must reject cleanly without leaking streams.
    const corrupted = Buffer.from(readFileSync(zipPath))
    const dataOffset = 30 + 'big.txt'.length
    corrupted[dataOffset] ^= 0xff
    corrupted[dataOffset + 1] ^= 0xff
    const corruptPath = join(dir, 'corrupt.zip')
    writeFileSync(corruptPath, corrupted)
    await assert.rejects(() => readZipFile(corruptPath, null))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unencrypted backup excludes .env, api-tokens, mcp, phone, connectors, browser cookies, and backups/', async () => {
  const home = makeTempHome()
  try {
    writeFileSync(join(home, '.env'), 'DEEPSEEK_API_KEY=sk-live-env\n')
    writeFileSync(join(home, 'api-tokens.json'), JSON.stringify({ tokens: [{ hash: 'abc' }] }))
    writeFileSync(join(home, 'mcp.json'), JSON.stringify({ servers: { s1: { token: 'mcp-tok' } } }))
    writeFileSync(join(home, 'phone.json'), JSON.stringify({ token: 'relay-tok' }))
    writeFileSync(join(home, 'dsh-remote-auth.json'), JSON.stringify({ accessToken: 'dsh-tok' }))
    mkdirSync(join(home, 'connectors', 'x', 'grok'), { recursive: true })
    writeFileSync(join(home, 'connectors', 'x', 'grok', 'auth.json'), '{"key":"connector-secret"}')
    mkdirSync(join(home, 'browser-profiles', 'default'), { recursive: true })
    writeFileSync(join(home, 'browser-profiles', 'default', 'cookies.json'), '[{"name":"sid","value":"cookie-secret"}]')
    writeFileSync(join(home, 'browser-profiles', 'default', 'prefs.json'), '{"locale":"en"}')
    mkdirSync(join(home, 'backups'), { recursive: true })
    writeFileSync(join(home, 'backups', 'ds-bot-2026-01-01-000000.zip'), 'old-archive')

    const archive = await createBackupArchive({ home, skipDeferralCheck: true })
    const entries = readZipBuffer(archive.buffer)
    for (const forbidden of [
      'bot-home/.env',
      'bot-home/api-tokens.json',
      'bot-home/mcp.json',
      'bot-home/phone.json',
      'bot-home/dsh-remote-auth.json',
      'bot-home/connectors/x/grok/auth.json',
      'bot-home/browser-profiles/default/cookies.json',
      'bot-home/backups/ds-bot-2026-01-01-000000.zip',
    ]) {
      assert.equal(entries.has(forbidden), false, `unencrypted backup must exclude ${forbidden}`)
    }
    assert.equal(entries.has('bot-home/browser-profiles/default/prefs.json'), true, 'non-cookie browser profile files stay portable')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('replace restore preserves <bot-home>/backups/ and does not attach stale SQLite WAL/SHM to restored coordination.sqlite', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-replace-wal-backups-'))
  const srcDb = new DatabaseSync(join(sourceHome, 'coordination.sqlite'))
  const oldDb = new DatabaseSync(join(targetHome, 'coordination.sqlite'))
  try {
    srcDb.exec('PRAGMA journal_mode = WAL;')
    srcDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);')
    srcDb.exec("INSERT INTO items (id, val) VALUES ('restored', 'from-archive');")

    oldDb.exec('PRAGMA journal_mode = WAL;')
    oldDb.exec('CREATE TABLE items (id TEXT PRIMARY KEY, val TEXT NOT NULL);')
    oldDb.exec("INSERT INTO items (id, val) VALUES ('stale', 'from-old-wal');")
    // Ensure stale -wal/-shm sidecars exist in targetHome before replace restore.
    writeFileSync(join(targetHome, 'coordination.sqlite-wal'), Buffer.from('stale-wal-bytes'))
    writeFileSync(join(targetHome, 'coordination.sqlite-shm'), Buffer.from('stale-shm-bytes'))

    const backupsDir = join(targetHome, 'backups')
    mkdirSync(backupsDir, { recursive: true })
    const archivePath = join(backupsDir, 'ds-bot-2026-01-01-000000.zip')
    await createBackupArchive({ home: sourceHome, skipDeferralCheck: true, outputPath: archivePath })
    writeFileSync(join(backupsDir, 'ds-bot-older.zip'), 'older-backup')

    oldDb.close()

    const res = await restoreBackupArchive({
      home: targetHome,
      archivePath,
      mode: 'replace',
    })
    assert.equal(res.ok, true)
    assert.equal(existsSync(archivePath), true, 'replace restore must preserve <bot-home>/backups/ including source archive')
    assert.equal(readFileSync(join(backupsDir, 'ds-bot-older.zip'), 'utf8'), 'older-backup')
    assert.equal(existsSync(join(targetHome, 'coordination.sqlite-wal')), false, 'stale -wal must not be copied onto restored coordination.sqlite')
    assert.equal(existsSync(join(targetHome, 'coordination.sqlite-shm')), false, 'stale -shm must not be copied onto restored coordination.sqlite')

    const verifyDb = new DatabaseSync(join(targetHome, 'coordination.sqlite'))
    try {
      const rows = verifyDb.prepare('SELECT id, val FROM items ORDER BY id').all().map(r => ({ ...r }))
      assert.deepEqual(rows, [{ id: 'restored', val: 'from-archive' }])
    } finally {
      verifyDb.close()
    }
  } finally {
    try { srcDb.close() } catch { /* already closed */ }
    try { oldDb.close() } catch { /* already closed */ }
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('merge restore fails cleanly without overwriting when existing state.json is corrupt', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-merge-corrupt-'))
  try {
    const corruptRaw = '{ not valid json'
    writeFileSync(join(targetHome, 'state.json'), corruptRaw)
    const archive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })

    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, archiveBuffer: archive.buffer, mode: 'merge' }),
      /existing state\.json could not be read or parsed/i,
    )
    assert.equal(readFileSync(join(targetHome, 'state.json'), 'utf8'), corruptRaw, 'corrupt state.json must not be overwritten in merge mode')
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('orphan restore stage cleanup falls back to mtime when meta.startedAt is null or empty string', async () => {
  const sourceHome = makeTempHome()
  const dstParent = mkdtempSync(join(tmpdir(), 'ds-bot-stage-meta-'))
  const dstHome = join(dstParent, 'bot')
  try {
    mkdirSync(dstHome, { recursive: true })
    const homeBase = basename(dstHome)
    const nullStage = join(dstParent, `.${homeBase}.restore-${Date.now()}-11111-null01`)
    const emptyStage = join(dstParent, `.${homeBase}.restore-${Date.now()}-22222-empty01`)
    mkdirSync(nullStage, { recursive: true })
    mkdirSync(emptyStage, { recursive: true })
    // Foreign host with null / empty startedAt — fresh mtime must keep both within grace period.
    writeFileSync(join(nullStage, '.ds-bot-restoring'), JSON.stringify({ pid: 11111, host: 'other-host', startedAt: null }))
    writeFileSync(join(emptyStage, '.ds-bot-restoring'), JSON.stringify({ pid: 22222, host: 'other-host', startedAt: '' }))

    const archive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    const res = await restoreBackupArchive({ home: dstHome, archiveBuffer: archive.buffer, mode: 'merge' })
    assert.equal(res.ok, true)
    assert.equal(existsSync(nullStage), true, 'fresh stage with startedAt: null must fall back to mtime and survive grace window')
    assert.equal(existsSync(emptyStage), true, 'fresh stage with startedAt: "" must fall back to mtime and survive grace window')
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(dstParent, { recursive: true, force: true })
  }
})

test('restoreBackupArchive validates incomingState structure before mutating disk state', async () => {
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-validate-state-'))
  try {
    const manifest = JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 })
    const badStates = [
      { label: 'array', data: '[]', pattern: /must be a JSON object/i },
      { label: 'bad version', data: JSON.stringify({ version: 2, bots: {}, rooms: {} }), pattern: /unsupported state\.json version/i },
      { label: 'missing version', data: JSON.stringify({ bots: {}, rooms: {} }), pattern: /unsupported state\.json version/i },
      { label: 'bots array', data: JSON.stringify({ version: 1, bots: [], rooms: {} }), pattern: /"bots" must be an object/i },
      { label: 'rooms string', data: JSON.stringify({ version: 1, bots: {}, rooms: 'bad' }), pattern: /"rooms" must be an object/i },
      { label: 'mainBotIds object', data: JSON.stringify({ version: 1, bots: {}, rooms: {}, mainBotIds: {} }), pattern: /"mainBotIds" must be an array/i },
    ]
    for (const tc of badStates) {
      const zip = createZipBuffer([
        { name: 'manifest.json', data: manifest },
        { name: 'bot-home/state.json', data: tc.data },
      ])
      await assert.rejects(
        () => restoreBackupArchive({ home: targetHome, archiveBuffer: zip, mode: 'merge' }),
        tc.pattern,
        `expected restore to reject invalid incomingState (${tc.label})`,
      )
    }
    assert.equal(existsSync(join(targetHome, 'state.json')), false, 'invalid incomingState must not write state.json')
  } finally {
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('merge restore merges encrypted secrets.json into plaintext or matching encrypted local vaults', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-merge-secrets-'))
  const passphrase = 'merge-secrets-passphrase'
  try {
    writeFileSync(join(sourceHome, 'secrets.json'), JSON.stringify({
      version: 1,
      secrets: [
        { name: 'SHARED_KEY', value: 'archive-shared-val', scope: 'all' },
        { name: 'ARCHIVE_ONLY', value: 'archive-only-val', scope: 'all' },
      ],
    }))
    const archive = await createBackupArchive({
      home: sourceHome,
      includeSecrets: true,
      passphrase,
      skipDeferralCheck: true,
    })

    // 1. Merge into existing plaintext local secrets.json preserves local values & plaintext mode.
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(targetHome, 'secrets.json'), JSON.stringify({
      version: 1,
      secrets: [
        { name: 'SHARED_KEY', value: 'local-shared-val', scope: 'all' },
        { name: 'LOCAL_ONLY', value: 'local-only-val', scope: 'all' },
      ],
    }))

    let reloadArgs = null
    const mergedPlain = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'merge',
      passphrase,
      reloadHost: async (args) => { reloadArgs = args },
    })
    assert.equal(mergedPlain.ok, true)
    assert.equal(mergedPlain.report.secretsRestored, true)
    assert.ok(
      mergedPlain.report.warnings.some(w => /encrypted secrets\.json.*plaintext/i.test(w)),
      'merging encrypted archive secrets into a plaintext local vault must emit a clear warning',
    )
    assert.deepEqual(reloadArgs, { secretsRestored: true, passphrase })

    const diskPlain = JSON.parse(readFileSync(join(targetHome, 'secrets.json'), 'utf8'))
    assert.equal(isEncryptedSecretsFile(diskPlain), false, 'plaintext local vault must stay plaintext after merge')
    const byName = new Map(diskPlain.secrets.map(s => [s.name, s.value]))
    assert.equal(byName.get('SHARED_KEY'), 'local-shared-val', 'existing local secret must not be overwritten')
    assert.equal(byName.get('LOCAL_ONLY'), 'local-only-val')
    assert.equal(byName.get('ARCHIVE_ONLY'), 'archive-only-val', 'non-colliding archive secret must be merged')

    // 2. Merge into existing encrypted local secrets.json with matching passphrase stays encrypted.
    const encryptedLocal = encryptSecrets({
      version: 1,
      secrets: [{ name: 'LOCAL_ENC', value: 'enc-local-val', scope: 'all' }],
    }, passphrase)
    writeFileSync(join(targetHome, 'secrets.json'), JSON.stringify(encryptedLocal))
    const mergedEnc = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'merge',
      passphrase,
    })
    assert.equal(mergedEnc.ok, true)
    assert.equal(mergedEnc.report.warnings.length, 0, 'merging into an encrypted local vault must not emit a plaintext warning')
    const diskEnc = JSON.parse(readFileSync(join(targetHome, 'secrets.json'), 'utf8'))
    assert.equal(isEncryptedSecretsFile(diskEnc), true, 'encrypted local vault must remain encrypted after merge')
    const decryptedMerged = decryptSecrets(diskEnc, passphrase)
    const encByName = new Map(decryptedMerged.secrets.map(s => [s.name, s.value]))
    assert.equal(encByName.get('LOCAL_ENC'), 'enc-local-val')
    assert.equal(encByName.get('ARCHIVE_ONLY'), 'archive-only-val')

    // 3. Merge into encrypted local secrets.json with mismatched passphrase fails cleanly without overwriting.
    const otherEncrypted = encryptSecrets({
      version: 1,
      secrets: [{ name: 'OTHER_ENC', value: 'keep-me', scope: 'all' }],
    }, 'different-local-passphrase')
    const rawOther = JSON.stringify(otherEncrypted)
    writeFileSync(join(targetHome, 'secrets.json'), rawOther)
    await assert.rejects(
      () => restoreBackupArchive({
        home: targetHome,
        archiveBuffer: archive.buffer,
        mode: 'merge',
        passphrase,
      }),
      /did not unlock the local vault/i,
    )
    assert.equal(readFileSync(join(targetHome, 'secrets.json'), 'utf8'), rawOther, 'mismatched encrypted local secrets.json must stay untouched')
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('live host backup-restore reloads encrypted secrets.json into secrets vault via reloadSecretsFromDisk', async (t) => {
  const sourceHome = makeTempHome()
  const liveHome = mkdtempSync(join(tmpdir(), 'ds-bot-live-secrets-restore-'))
  const passphrase = 'live-restore-passphrase'
  t.after(() => {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(liveHome, { recursive: true, force: true })
  })

  writeFileSync(join(sourceHome, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [{ name: 'RESTORED_API_KEY', value: 'super-secret-restored-value', scope: 'all' }],
  }))
  const archive = await createBackupArchive({
    home: sourceHome,
    includeSecrets: true,
    passphrase,
    skipDeferralCheck: true,
  })

  const ctx = fakeContext()
  ctx.workspaceRegistry = { resolveByPath: async () => ({ id: 'ws-live-test' }) }
  t.after(async () => { await ctx.dispose?.() })
  const rt = createRuntime(ctx, { home: liveHome })
  await rt.load()
  await rt.loadSecrets()
  assert.equal(rt.secretValue('RESTORED_API_KEY'), undefined)

  // Restore archive (with encrypted secrets.json) into live host without prior secrets.json.
  const res = await rt.backupEndpoint('backup-restore', {
    archiveBase64: archive.buffer.toString('base64'),
    mode: 'merge',
    passphrase,
  })
  assert.equal(res.ok, true)
  assert.equal(res.report.secretsRestored, true)
  assert.equal(rt.secretStoreStatus().mode, 'encrypted')
  assert.equal(rt.secretStoreStatus().locked, false, 'restored encrypted vault must be unlocked with provided passphrase')
  assert.equal(rt.secretValue('RESTORED_API_KEY'), 'super-secret-restored-value', 'restored secret must be live in memory after reload')
})

test('normalizeZipPath rejects Windows trailing dots/spaces, colons (ADS), control chars, and reserved device names', () => {
  assert.throws(() => normalizeZipPath('dsh-home/sessions/.. /evil.txt'), /trailing dot or space/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/note. '), /trailing dot or space/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/note.'), /trailing dot or space/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/note.md:ads'), /colon/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/CON'), /reserved Windows device/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/nul.txt'), /reserved Windows device/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/COM1.md'), /reserved Windows device/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/LPT9'), /reserved Windows device/i)
  assert.throws(() => normalizeZipPath('bot-home/memory/bad\x07name.md'), /control character/i)
  assert.equal(normalizeZipPath('bot-home/memory/notes.v1.md'), 'bot-home/memory/notes.v1.md')
})

test('restore rejects mismatched manifest format/version, case aliases, and disallowed bot-home entries', async () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-strict-restore-'))
  const targetHome = join(dshRoot, 'bot')
  mkdirSync(targetHome, { recursive: true })
  try {
    const baseState = JSON.stringify({ version: 1, bots: {}, rooms: {} })
    const validManifest = JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 })

    // Wrong format with version 1 must be rejected (|| not &&).
    const badFormatZip = createZipBuffer([
      { name: 'manifest.json', data: JSON.stringify({ format: 'wrong-format', version: 1 }) },
      { name: 'bot-home/state.json', data: baseState },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badFormatZip, mode: 'merge' }),
      /Unsupported backup archive format/i,
    )

    // Wrong version with valid format must be rejected.
    const badVersionZip = createZipBuffer([
      { name: 'manifest.json', data: JSON.stringify({ format: 'ds-bot-backup-v1', version: 2 }) },
      { name: 'bot-home/state.json', data: baseState },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badVersionZip, mode: 'merge' }),
      /Unsupported backup archive format/i,
    )

    // Case alias Secrets.json must be rejected.
    const caseAliasZip = createZipBuffer([
      { name: 'manifest.json', data: validManifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'bot-home/Secrets.json', data: JSON.stringify({ version: 1, secrets: [] }) },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: caseAliasZip, mode: 'merge' }),
      /Invalid case alias/i,
    )

    // Disallowed sensitive files under bot-home/ (.env, connectors, cookies.json) must be rejected.
    for (const badPath of [
      'bot-home/.env',
      'bot-home/connectors/x/auth.json',
      'bot-home/api-tokens.json',
      'bot-home/browser-profiles/default/cookies.json',
      'bot-home/arbitrary-injected.txt',
    ]) {
      const badZip = createZipBuffer([
        { name: 'manifest.json', data: validManifest },
        { name: 'bot-home/state.json', data: baseState },
        { name: badPath, data: 'evil' },
      ])
      await assert.rejects(
        () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badZip, mode: 'merge' }),
        /Disallowed bot-home entry/i,
        `expected restore to reject ${badPath}`,
      )
    }
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
  }
})

test('offline merge restore rejects active foreign state.lock and fresh target rolls back bot-home on dsh-home failure', async () => {
  const sourceHome = makeTempHome()
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-lock-rollback-'))
  const lockedHome = join(dshRoot, 'locked-bot')
  const freshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-fresh-rollback-'))
  const freshHome = join(freshRoot, 'bot')
  try {
    mkdirSync(lockedHome, { recursive: true })
    // Foreign host lock with recent mtime -> active writer.
    writeFileSync(join(lockedHome, 'state.lock'), JSON.stringify({ host: 'other-host.local', pid: 99999, token: 'foreign' }))
    const archive = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })

    await assert.rejects(
      () => restoreBackupArchive({ home: lockedHome, dshHome: dshRoot, archiveBuffer: archive.buffer, mode: 'merge' }),
      (err) => err?.code === 'bot/active-writer',
    )

    // Fresh target (hadExistingHome === false): make dsh-home/sessions a regular file so dsh-home commit fails.
    const zipWithSession = createZipBuffer([
      { name: 'manifest.json', data: JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 }) },
      { name: 'bot-home/state.json', data: JSON.stringify({ version: 1, bots: {}, rooms: {} }) },
      { name: 'dsh-home/sessions/_no-cwd/s1/session.v4.jsonl', data: `${JSON.stringify({ type: 'session', version: 4, id: 's1', createdAt: 1736931600000 })}\n` },
    ])
    writeFileSync(join(freshRoot, 'sessions'), 'blocking-file-not-dir')
    await assert.rejects(
      () => restoreBackupArchive({ home: freshHome, dshHome: freshRoot, archiveBuffer: zipWithSession, mode: 'replace' }),
    )
    assert.equal(existsSync(freshHome), false, 'newly created bot-home must be rolled back when dsh-home commit fails')
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(freshRoot, { recursive: true, force: true })
  }
})

test('backup scheduler enforces minimum intervalMs floor and rejects embedded URL credentials', async () => {
  assert.equal(nextAnchoredDelayMs({ intervalMs: 1 }), 60_000)
  assert.equal(nextAnchoredDelayMs({ intervalMs: 500 }), 60_000)
  assert.equal(nextAnchoredDelayMs({ intervalMs: 120_000 }), 120_000)

  assert.throws(
    () => createWebdavTarget({ url: 'https://user:pass@dav.example.com/backups' }),
    /embedded credentials/i,
  )
  assert.throws(
    () => createS3Target({
      endpoint: 'https://key:secret@s3.example.com',
      bucket: 'team',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
    }),
    /embedded credentials/i,
  )

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sched-bounds-'))
  try {
    writeFileSync(join(home, 'backup-config.json'), JSON.stringify({
      version: 1,
      schedule: { enabled: false, interval: 'daily', intervalMs: 1 },
    }))
    const scheduler = createBackupScheduler({ home })
    assert.equal(scheduler.status().config.schedule.intervalMs, 60_000)
    await assert.rejects(
      () => scheduler.saveConfig({ webdav: { url: 'https://alice:pw@dav.example.com/path' } }),
      /embedded credentials/i,
    )
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { endpoint: 'https://ak:sk@s3.example.com' } }),
      /embedded credentials/i,
    )
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('S3 prefix rejects dot segments, empty segments, backslashes, and NUL bytes', async () => {
  for (const bad of ['..', 'a/../b', './ds-bot', 'ds-bot/.', 'a//b', 'a\\b', 'a\x00b']) {
    assert.throws(
      () => createS3Target({
        endpoint: 'https://s3.example.com',
        bucket: 'team',
        prefix: bad,
        accessKeyId: 'AKIA',
        secretAccessKey: 'SECRET',
      }),
      /prefix/i,
      `expected createS3Target to reject prefix ${JSON.stringify(bad)}`,
    )
  }

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-s3-prefix-'))
  try {
    const scheduler = createBackupScheduler({ home })
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { prefix: 'team/../escape' } }),
      /prefix/i,
    )
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('privacy overlap guard checks privateArchives archivePath and pairwise archive overlaps', async () => {
  const sourceHome = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-priv-arch-'))
  try {
    // 1. Archive archivePath overlapping another private archive's archivePath.
    writeFileSync(join(sourceHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {},
      rooms: {},
      privateArchives: [{ id: 'arch-src', name: 'SrcArch', archivePath: '/tmp/vault/sub' }],
    }))
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {},
      rooms: {},
      privateArchives: [{ id: 'arch-local', name: 'LocalArch', archivePath: '/tmp/vault' }],
    }))
    const archive1 = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, archiveBuffer: archive1.buffer, mode: 'merge' }),
      /overlap|private/i,
    )

    // 2. Private archive workDir overlapping a private bot's workDir.
    writeFileSync(join(sourceHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {},
      rooms: {},
      privateArchives: [{ id: 'arch-src-2', name: 'SrcArch2', archivePath: '/tmp/bot-space/nested' }],
    }))
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-p': { id: 'bot-p', name: 'PrivBot', private: true, workDir: '/tmp/bot-space' } },
      rooms: {},
      privateArchives: [],
    }))
    const archive2 = await createBackupArchive({ home: sourceHome, skipDeferralCheck: true })
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, archiveBuffer: archive2.buffer, mode: 'merge' }),
      /overlap|private/i,
    )
  } finally {
    rmSync(sourceHome, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('checkBackupDeferral honors released locks, pidStart, 60s stale window, and fresh corrupt locks', () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-lock-defer-'))
  const lockPath = join(home, 'state.lock')
  try {
    // 1. Explicitly released lock must NOT defer.
    writeFileSync(lockPath, JSON.stringify({ host: 'other-host', pid: 99999, token: 'rel', released: true }))
    assert.equal(checkBackupDeferral({ home }).deferred, false)

    // 2. Fresh corrupt lock (< 60s) must defer conservatively.
    writeFileSync(lockPath, '{not-valid-json')
    const corruptFresh = checkBackupDeferral({ home })
    assert.equal(corruptFresh.deferred, true)
    assert.match(corruptFresh.detail || corruptFresh.reason || '', /unreadable|corrupt|lock/i)

    // 3. Stale corrupt lock (> 60s) must NOT defer.
    const oldTime = new Date(Date.now() - 120_000)
    utimesSync(lockPath, oldTime, oldTime)
    assert.equal(checkBackupDeferral({ home }).deferred, false)

    // 4. Same-host lock with current PID + mismatched pidStart after 60s must NOT defer (PID recycled).
    writeFileSync(lockPath, JSON.stringify({
      host: hostname(),
      pid: process.pid,
      pidStart: 'definitely-not-this-process-start',
      token: 'recycled',
    }))
    utimesSync(lockPath, oldTime, oldTime)
    assert.equal(checkBackupDeferral({ home }).deferred, false)

    // 5. Foreign-host lock aged 70s (> 60s LOCK_STALE_MS) must NOT defer.
    writeFileSync(lockPath, JSON.stringify({ host: 'other-host', pid: 99999, token: 'stale-foreign' }))
    const seventySecAgo = new Date(Date.now() - 70_000)
    utimesSync(lockPath, seventySecAgo, seventySecAgo)
    assert.equal(checkBackupDeferral({ home }).deferred, false)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('Chromium profile Cookies and Login Data are excluded from backups and rejected on restore', async () => {
  const home = makeTempHome()
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-chrome-restore-'))
  try {
    mkdirSync(join(home, 'browser-profiles', 'bot-a', 'Default', 'Network'), { recursive: true })
    writeFileSync(join(home, 'browser-profiles', 'bot-a', 'Default', 'Cookies'), 'sqlite-cookies')
    writeFileSync(join(home, 'browser-profiles', 'bot-a', 'Default', 'Cookies-journal'), 'sqlite-journal')
    writeFileSync(join(home, 'browser-profiles', 'bot-a', 'Default', 'Network', 'Cookies'), 'net-cookies')
    writeFileSync(join(home, 'browser-profiles', 'bot-a', 'Default', 'Login Data'), 'login-db')
    writeFileSync(join(home, 'browser-profiles', 'bot-a', 'Default', 'Preferences'), '{"ok":true}')

    const archive = await createBackupArchive({ home, skipDeferralCheck: true })
    const entries = readZipBuffer(archive.buffer)
    const keys = [...entries.keys()]
    assert.ok(keys.includes('bot-home/browser-profiles/bot-a/Default/Preferences'))
    assert.ok(!keys.some(k => /Cookies|Login Data/i.test(k)), `cookie/login files must be excluded: ${keys.join(', ')}`)

    // Restore must also reject crafted archives containing Chromium Cookies or Login Data.
    for (const badPath of [
      'bot-home/browser-profiles/bot-a/Default/Cookies',
      'bot-home/browser-profiles/bot-a/Default/Network/Cookies-wal',
      'bot-home/browser-profiles/bot-a/Default/Login Data',
    ]) {
      const badZip = createZipBuffer([
        { name: 'manifest.json', data: JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 }) },
        { name: 'bot-home/state.json', data: JSON.stringify({ version: 1, bots: {}, rooms: {} }) },
        { name: badPath, data: 'secret' },
      ])
      await assert.rejects(
        () => restoreBackupArchive({ home: targetHome, archiveBuffer: badZip, mode: 'merge' }),
        /Disallowed bot-home entry/i,
      )
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('backup scheduler clamps anchorDayOfWeek, keeps config consistent on write failure, and isolates prune errors', async () => {
  // 1. Out-of-range anchorDayOfWeek / anchorHour / anchorMinute must never produce negative delays.
  const now = new Date('2026-01-15T12:00:00Z').getTime()
  const delayNeg = nextAnchoredDelayMs({ interval: 'weekly', anchorDayOfWeek: -5, anchorHour: -2, anchorMinute: -10 }, now)
  const delayHigh = nextAnchoredDelayMs({ interval: 'weekly', anchorDayOfWeek: 99, anchorHour: 99, anchorMinute: 99 }, now)
  assert.ok(delayNeg >= 1000 && delayNeg <= 7 * 86_400_000 + 1000)
  assert.ok(delayHigh >= 1000 && delayHigh <= 7 * 86_400_000 + 1000)

  // 2. saveConfig clamps anchor fields and serializes concurrent writes cleanly.
  const home = makeTempHome()
  try {
    const scheduler = createBackupScheduler({ home })
    await Promise.all([
      scheduler.saveConfig({ schedule: { anchorDayOfWeek: -3, anchorHour: 30, anchorMinute: 90 } }),
      scheduler.saveConfig({ schedule: { retention: 12 } }),
    ])
    const cfg = scheduler.status().config
    assert.equal(cfg.schedule.anchorDayOfWeek, 0)
    assert.equal(cfg.schedule.anchorHour, 23)
    assert.equal(cfg.schedule.anchorMinute, 59)
    assert.equal(cfg.schedule.retention, 12)
    scheduler.dispose()

    // 3. If persistConfig fails (e.g. backup-config.json is a directory), in-memory config is NOT mutated.
    const badHome = mkdtempSync(join(tmpdir(), 'ds-bot-bad-persist-'))
    try {
      const s2 = createBackupScheduler({ home: badHome })
      mkdirSync(join(badHome, 'backup-config.json'), { recursive: true })
      const beforeTarget = s2.status().config.target
      await assert.rejects(() => s2.saveConfig({ target: 'webdav', webdav: { url: 'https://dav.example.com' } }))
      assert.equal(s2.status().config.target, beforeTarget, 'in-memory config must remain unchanged when persistConfig fails')
      s2.dispose()
    } finally {
      rmSync(badHome, { recursive: true, force: true })
    }

    // 4. Retention pruning failure after successful upload must NOT fail runBackup.
    rmSync(join(home, 'state.lock'), { force: true })
    let uploaded = false
    const flakyFetch = async (url, init = {}) => {
      if (init.method === 'PUT') {
        uploaded = true
        return new Response('', { status: 201 })
      }
      if (init.method === 'PROPFIND') {
        return new Response('server error', { status: 500 })
      }
      return new Response('', { status: 200 })
    }
    const s3 = createBackupScheduler({
      home,
      fetchImpl: flakyFetch,
      readSecrets: () => ({ webdavPassword: 'pw', s3AccessKey: '', s3SecretKey: '' }),
    })
    await s3.saveConfig({ target: 'webdav', webdav: { url: 'https://dav.example.com/root', username: 'u' } })
    const res = await s3.runBackup({ trigger: 'manual' })
    assert.equal(uploaded, true)
    assert.equal(res.ok, true)
    assert.match(res.warning || '', /Retention pruning failed/i)
    assert.equal(s3.status().config.history[0].verified, true)
    s3.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('scheduler.restore waits for in-flight backup and host expands ~ in local.dir and archivePath', async () => {
  const home = makeTempHome()
  rmSync(join(home, 'state.lock'), { force: true })
  const dshHome = mkdtempSync(join(tmpdir(), 'ds-bot-tilde-dsh-'))
  const fakeHome = mkdtempSync(join(tmpdir(), 'ds-bot-tilde-home-'))
  const origHome = process.env.HOME
  const origUserProfile = process.env.USERPROFILE
  try {
    // 1. Create a valid archive to restore while a slow backup is running.
    const seedArchive = await createBackupArchive({ home, dshHome, skipDeferralCheck: true })
    assert.equal(seedArchive.deferred, false)
    const archiveBase64 = seedArchive.buffer.toString('base64')

    const timeline = []
    let markUploadStarted
    let releaseUpload
    const uploadStarted = new Promise((resolveStart) => {
      markUploadStarted = resolveStart
    })
    const uploadGate = new Promise((resolveGate) => {
      releaseUpload = resolveGate
    })
    const slowFetch = async (_url, init = {}) => {
      if (init.method === 'PUT') {
        markUploadStarted()
        await uploadGate
        timeline.push('backup-upload-finished')
        return new Response('', { status: 201 })
      }
      if (init.method === 'PROPFIND') {
        return new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>', { status: 207 })
      }
      return new Response('', { status: 200 })
    }

    const s1 = createBackupScheduler({
      home,
      dshHome,
      fetchImpl: slowFetch,
      readSecrets: () => ({ webdavPassword: 'pw', s3AccessKey: '', s3SecretKey: '' }),
      reloadHost: async () => {
        timeline.push('restore-reload')
      },
    })
    await s1.saveConfig({ target: 'webdav', webdav: { url: 'https://dav.example.com/root', username: 'u' } })
    const backupPromise = s1.runBackup({ trigger: 'manual' })
    await uploadStarted
    assert.equal(s1.status().scheduler.running, true)

    const restorePromise = s1.restore({ archiveBase64, mode: 'merge' })
    // Yield a few ticks; restore must not run reloadHost until in-flight backup settles.
    await new Promise(r => setTimeout(r, 25))
    assert.deepEqual(timeline, [])

    releaseUpload()
    const [backupRes, restoreRes] = await Promise.all([backupPromise, restorePromise])
    assert.equal(backupRes.ok, true)
    assert.equal(restoreRes.ok, true)
    assert.deepEqual(timeline, ['backup-upload-finished', 'restore-reload'])
    s1.dispose()

    // 2. Host expands ~/... in createLocalTarget and scheduler archivePath/allowedRoots.
    process.env.HOME = fakeHome
    process.env.USERPROFILE = fakeHome
    const localTarget = createLocalTarget({ dir: '~/my-backups' })
    const tested = await localTarget.test()
    assert.equal(tested.detail, join(fakeHome, 'my-backups'))

    const s2 = createBackupScheduler({ home, dshHome })
    await s2.saveConfig({ target: 'local', local: { dir: '~/my-backups' } })
    const localRes = await s2.runBackup({ trigger: 'manual' })
    assert.equal(localRes.ok, true)
    assert.equal(localRes.entry.location, join(fakeHome, 'my-backups', localRes.entry.filename))
    const restoredFromTilde = await s2.restore({
      archivePath: `~/my-backups/${localRes.entry.filename}`,
      mode: 'merge',
    })
    assert.equal(restoredFromTilde.ok, true)
    s2.dispose()
  } finally {
    if (origHome === undefined) delete process.env.HOME
    else process.env.HOME = origHome
    if (origUserProfile === undefined) delete process.env.USERPROFILE
    else process.env.USERPROFILE = origUserProfile
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
    rmSync(fakeHome, { recursive: true, force: true })
  }
})

test('backup scheduler serializes runBackup after in-flight restore and pauses schedule timer during restore', async () => {
  const home = makeTempHome()
  const dshHome = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-restore-mutex-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const seedArchive = await createBackupArchive({ home, dshHome, skipDeferralCheck: true })
    assert.equal(seedArchive.deferred, false)
    const archiveBase64 = seedArchive.buffer.toString('base64')

    const timeline = []
    let markReloadEntered
    let releaseReload
    const reloadEntered = new Promise((resolveStart) => {
      markReloadEntered = resolveStart
    })
    const reloadGate = new Promise((resolveGate) => {
      releaseReload = resolveGate
    })

    const scheduler = createBackupScheduler({
      home,
      dshHome,
      fetchImpl: async (_url, init = {}) => {
        if (init.method === 'PUT') {
          timeline.push('backup-upload-started')
          return new Response('', { status: 201 })
        }
        if (init.method === 'PROPFIND') {
          return new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>', { status: 207 })
        }
        return new Response('', { status: 200 })
      },
      readSecrets: () => ({ webdavPassword: 'pw', s3AccessKey: '', s3SecretKey: '' }),
      reloadHost: async () => {
        timeline.push('restore-reload-entered')
        markReloadEntered()
        await reloadGate
        timeline.push('restore-reload-finished')
      },
    })

    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.example.com/root', username: 'u' },
      schedule: { enabled: true, interval: 'daily', retention: 5 },
    })
    assert.equal(scheduler.status().scheduler.active, true, 'timer armed before restore')

    const restorePromise = scheduler.restore({ archiveBase64, mode: 'merge' })
    await reloadEntered
    // While restore is running, scheduled timer must be paused.
    assert.equal(scheduler.status().scheduler.active, false, 'timer must be paused during restore')

    // Trigger manual backup while restore is still inside reloadHost.
    const backupPromise = scheduler.runBackup({ trigger: 'manual', overrideTarget: 'webdav' })
    await new Promise(r => setTimeout(r, 25))
    assert.deepEqual(timeline, ['restore-reload-entered'], 'backup must not run while restore is in progress')

    releaseReload()
    const [restoreRes, backupRes] = await Promise.all([restorePromise, backupPromise])
    assert.equal(restoreRes.ok, true)
    assert.equal(backupRes.ok, true)
    assert.deepEqual(timeline, [
      'restore-reload-entered',
      'restore-reload-finished',
      'backup-upload-started',
    ])

    // Verify failed restore also re-arms an enabled schedule in finally.
    await scheduler.saveConfig({
      target: 'local',
      schedule: { enabled: true, interval: 'daily', retention: 5 },
    })
    assert.equal(scheduler.status().scheduler.active, true)
    await assert.rejects(() => scheduler.restore({ archiveBase64: Buffer.from('not-a-zip').toString('base64') }))
    assert.equal(scheduler.status().scheduler.active, true, 'timer must be re-armed after failed restore')
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dshHome, { recursive: true, force: true })
  }
})

test('normalizeZipPath allows POSIX colons when strictWindows is false and enforces them when strictWindows is true', () => {
  assert.equal(
    normalizeZipPath('bot-home/plugin-data/plugin:v1/state.json', { strictWindows: false }),
    'bot-home/plugin-data/plugin:v1/state.json',
  )
  assert.throws(
    () => normalizeZipPath('bot-home/plugin-data/plugin:v1/state.json', { strictWindows: true }),
    /disallowed colon/i,
  )
})

test('backup requires state.json, excludes memory/pending.json and *.partial, and backs up dsh-home/attachments', async () => {
  const emptyHome = mkdtempSync(join(tmpdir(), 'ds-bot-no-state-'))
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-attach-dsh-'))
  const srcHome = join(dshRoot, 'bot')
  try {
    await assert.rejects(
      () => createBackupArchive({ home: emptyHome, dshHome: emptyHome, skipDeferralCheck: true }),
      /state\.json/i,
    )

    mkdirSync(join(srcHome, 'memory'), { recursive: true })
    mkdirSync(join(dshRoot, 'attachments'), { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(srcHome, 'memory', 'MEMORY.md'), '# ok\n')
    writeFileSync(join(srcHome, 'memory', 'pending.json'), '{"secret":"unencrypted"}')
    writeFileSync(join(srcHome, 'memory', 'draft.partial'), 'partial-temp')
    writeFileSync(join(dshRoot, 'attachments', 'att-1.bin'), 'hello-attachment')

    const archive = await createBackupArchive({ home: srcHome, dshHome: dshRoot, skipDeferralCheck: true })
    const entries = readZipBuffer(archive.buffer)
    assert.ok(entries.has('bot-home/memory/MEMORY.md'))
    assert.ok(!entries.has('bot-home/memory/pending.json'), 'memory/pending.json must be excluded')
    assert.ok(!entries.has('bot-home/memory/draft.partial'), '*.partial must be excluded')
    assert.ok(entries.has('dsh-home/attachments/att-1.bin'), 'dsh-home/attachments must be backed up')
  } finally {
    rmSync(emptyHome, { recursive: true, force: true })
    rmSync(dshRoot, { recursive: true, force: true })
  }
})

test('restore enforces canonical DSH session layout/headers and atomically swaps sessions in replace mode', async () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-sess-strict-'))
  const targetHome = join(dshRoot, 'bot')
  mkdirSync(targetHome, { recursive: true })
  const manifest = JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 })
  const baseState = JSON.stringify({ version: 1, bots: {}, rooms: {} })
  try {
    // 1. Non-canonical depth-2 session path must be rejected.
    const badDepthZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/sess-1/session.v4.jsonl', data: `${JSON.stringify({ type: 'session', version: 4, id: 'sess-1' })}\n` },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badDepthZip, mode: 'merge' }),
      /Invalid dsh-home\/sessions layout/i,
    )

    // 2. Mismatched header id must be rejected.
    const badIdZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-1/session.v4.jsonl', data: `${JSON.stringify({ type: 'session', version: 4, id: 'other-id' })}\n` },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badIdZip, mode: 'merge' }),
      /does not match directory/i,
    )

    // 3. Retired sandboxMode field must be rejected.
    const retiredFieldZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-1/session.v4.jsonl', data: `${JSON.stringify({ type: 'session', version: 4, id: 'sess-1', sandboxMode: 'off' })}\n` },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: retiredFieldZip, mode: 'merge' }),
      /retired policy baseline fields/i,
    )

    // 4. Replace mode atomically removes stale sessions not in the archive.
    mkdirSync(join(dshRoot, 'sessions', '_no-cwd', 'stale-sess'), { recursive: true })
    writeFileSync(join(dshRoot, 'sessions', '_no-cwd', 'stale-sess', 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', version: 4, id: 'stale-sess' })}\n`)
    writeFileSync(join(targetHome, 'state.json'), baseState)
    const cleanZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/fresh-sess/session.v4.jsonl', data: `${JSON.stringify({ type: 'session', version: 4, id: 'fresh-sess' })}\n` },
    ])
    const res = await restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: cleanZip, mode: 'replace' })
    assert.equal(res.ok, true)
    assert.equal(existsSync(join(dshRoot, 'sessions', '_no-cwd', 'fresh-sess', 'session.v4.jsonl')), true)
    assert.equal(existsSync(join(dshRoot, 'sessions', '_no-cwd', 'stale-sess')), false, 'stale session must be removed in replace mode')
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
  }
})

test('readZipFile and readZipBuffer skip Windows backslash-terminated directory entries', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-zip-bs-'))
  try {
    // Use same-length placeholder chars then patch raw ZIP entry names to Windows backslash dirs
    // (ZIP CRC32 covers file payload only, not filename bytes).
    const rawZip = Buffer.from(createZipBuffer([
      { name: 'folderX', data: Buffer.alloc(0) },
      { name: 'folder/nestedX', data: Buffer.alloc(0) },
      { name: 'folder/nested/note.txt', data: Buffer.from('hello') },
    ]))
    const patchBytes = (buf, fromStr, toStr) => {
      const from = Buffer.from(fromStr, 'utf8')
      const to = Buffer.from(toStr, 'utf8')
      let idx = 0
      while ((idx = buf.indexOf(from, idx)) !== -1) {
        to.copy(buf, idx)
        idx += to.length
      }
    }
    patchBytes(rawZip, 'folder/nestedX', 'folder\\nested\\')
    patchBytes(rawZip, 'folderX', 'folder\\')
    const zipPath = join(dir, 'win-dirs.zip')
    writeFileSync(zipPath, rawZip)

    const fromBuf = readZipBuffer(rawZip)
    assert.deepEqual([...fromBuf.keys()], ['folder/nested/note.txt'])
    assert.equal(fromBuf.get('folder/nested/note.txt').toString('utf8'), 'hello')

    const seen = []
    await readZipFile(zipPath, async (entry) => {
      const bufs = []
      for await (const c of entry.chunks) bufs.push(c)
      seen.push({ name: entry.name, text: Buffer.concat(bufs).toString('utf8') })
    })
    assert.deepEqual(seen, [{ name: 'folder/nested/note.txt', text: 'hello' }])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backup excludes non-canonical session repair artifacts and OS junk, and formatBackupFilename avoids collisions', async () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-sess-junk-'))
  const srcHome = join(dshRoot, 'bot')
  const dstDsh = mkdtempSync(join(tmpdir(), 'ds-bot-sess-junk-dst-'))
  const dstHome = join(dstDsh, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    const sessDir = join(dshRoot, 'sessions', '_no-cwd', 'sess-ok')
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(join(sessDir, 'session.v4.jsonl'), `${JSON.stringify({ type: 'session', version: 4, id: 'sess-ok' })}\n`)
    writeFileSync(join(sessDir, 'session.v4.jsonl.corrupt-1700000000.bak'), 'corrupt-tail')
    writeFileSync(join(sessDir, '.DS_Store'), 'mac-junk')
    writeFileSync(join(dshRoot, 'sessions', '.DS_Store'), 'mac-junk-root')
    writeFileSync(join(dshRoot, 'sessions', '_no-cwd', 'Thumbs.db'), 'win-junk')

    const archive = await createBackupArchive({ home: srcHome, dshHome: dshRoot, skipDeferralCheck: true })
    const entries = readZipBuffer(archive.buffer)
    assert.ok(entries.has('dsh-home/sessions/_no-cwd/sess-ok/session.v4.jsonl'))
    assert.ok(!entries.has('dsh-home/sessions/_no-cwd/sess-ok/session.v4.jsonl.corrupt-1700000000.bak'))
    assert.ok(!entries.has('dsh-home/sessions/_no-cwd/sess-ok/.DS_Store'))
    assert.ok(!entries.has('dsh-home/sessions/.DS_Store'))
    assert.ok(!entries.has('dsh-home/sessions/_no-cwd/Thumbs.db'))

    const restored = await restoreBackupArchive({ home: dstHome, dshHome: dstDsh, archiveBuffer: archive.buffer, mode: 'replace' })
    assert.equal(restored.ok, true)
    assert.ok(existsSync(join(dstDsh, 'sessions', '_no-cwd', 'sess-ok', 'session.v4.jsonl')))

    const sameTime = new Date('2026-04-05T12:34:56.789Z')
    const f1 = formatBackupFilename(sameTime)
    const f2 = formatBackupFilename(sameTime)
    const f3 = formatBackupFilename(new Date('2026-04-05T12:34:56.790Z'))
    assert.notEqual(f1, f2, 'consecutive filenames at identical timestamp must not collide')
    assert.match(f1, /^ds-bot-2026-04-05-123456-789(?:-\d+)?-[0-9a-f]{6}\.zip$/)
    assert.match(f2, /^ds-bot-2026-04-05-123456-789-\d+-[0-9a-f]{6}\.zip$/)
    assert.match(f3, /^ds-bot-2026-04-05-123456-790-[0-9a-f]{6}\.zip$/)
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
    rmSync(dstDsh, { recursive: true, force: true })
  }
})

test('restoreBackupArchive serializes secrets merge+reload under withSecretsLock and rolls back cleanly on dsh-home conflict', async () => {
  const srcHome = makeTempHome()
  const dstHome = makeTempHome()
  rmSync(join(dstHome, 'state.lock'), { force: true })
  try {
    const archive = await createBackupArchive({
      home: srcHome,
      dshHome: srcHome,
      includeSecrets: true,
      passphrase: 'lock-passphrase-123',
      skipDeferralCheck: true,
    })

    const events = []
    const res = await restoreBackupArchive({
      home: dstHome,
      dshHome: dstHome,
      archiveBuffer: archive.buffer,
      mode: 'merge',
      passphrase: 'lock-passphrase-123',
      withSecretsLock: async (fn) => {
        events.push('lock-enter')
        try {
          return await fn()
        } finally {
          events.push('lock-exit')
        }
      },
      reloadHost: async () => {
        events.push('reload')
      },
    })
    assert.equal(res.ok, true)
    assert.deepEqual(events, ['lock-enter', 'reload', 'lock-exit'])

    const rbDsh = mkdtempSync(join(tmpdir(), 'ds-bot-rb-dsh-'))
    const rbHome = join(rbDsh, 'bot')
    mkdirSync(join(rbHome, 'memory'), { recursive: true })
    writeFileSync(join(rbHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(rbHome, 'memory', 'MEMORY.md'), '# Shared Memory\n- Prefer atomic restores.\n')
    try {
      const rbZip = createZipBuffer([
        { name: 'manifest.json', data: JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 }) },
        { name: 'bot-home/state.json', data: JSON.stringify({ version: 1, bots: {}, rooms: {} }) },
        { name: 'bot-home/memory/MEMORY.md', data: '# updated\n' },
        { name: 'dsh-home/sessions/_no-cwd/s1/session.v4.jsonl', data: `${JSON.stringify({ type: 'session', version: 4, id: 's1' })}\n` },
      ])
      writeFileSync(join(rbDsh, 'sessions'), 'not-a-directory')

      await assert.rejects(
        () => restoreBackupArchive({ home: rbHome, dshHome: rbDsh, archiveBuffer: rbZip, mode: 'merge' }),
        /not a directory|ENOTDIR|EEXIST|EISDIR/i,
      )
      assert.equal(readFileSync(join(rbHome, 'memory', 'MEMORY.md'), 'utf8'), '# Shared Memory\n- Prefer atomic restores.\n')
    } finally {
      rmSync(rbDsh, { recursive: true, force: true })
    }
  } finally {
    rmSync(srcHome, { recursive: true, force: true })
    rmSync(dstHome, { recursive: true, force: true })
  }
})

test('backup scheduler snapshots secrets alongside config and cancels pending queued work on dispose()', async () => {
  const home = makeTempHome()
  rmSync(join(home, 'state.lock'), { force: true })
  try {
    writeFileSync(join(home, 'backup-config.json'), JSON.stringify({
      version: 1,
      target: 'webdav',
      webdav: { url: 'https://dav.example.test/backups/', username: 'alice' },
      includeSessions: false,
      schedule: { enabled: false, retention: 0 },
    }))
    let currentPass = 'initial-pass'
    let releaseUpload = null
    const authHeaders = []
    const sched = createBackupScheduler({
      home,
      dshHome: home,
      readSecrets: () => ({ webdavPassword: currentPass }),
      fetchImpl: async (_url, opts) => {
        if (opts?.method === 'PUT') {
          authHeaders.push(opts.headers?.Authorization ?? opts.headers?.authorization ?? '')
          currentPass = 'mutated-pass'
          await new Promise(resolve => { releaseUpload = resolve })
          return { ok: true, status: 201, text: async () => '' }
        }
        return { ok: true, status: 207, text: async () => '<d:multistatus/>' }
      },
    })

    const p1 = sched.runBackup({ manual: true })
    while (!releaseUpload) {
      await new Promise(resolve => setTimeout(resolve, 10))
    }
    // Queue a restore behind the in-flight backup on opQueue, then dispose().
    const pQueuedRestore = sched.restore({ archiveBuffer: Buffer.from('unused'), mode: 'merge' })
    const disposePromise = sched.dispose()
    // Any new saveConfig after dispose() must also reject immediately.
    const pSaveAfterDispose = sched.saveConfig({ target: 'local', local: { dir: join(home, 'backups') } })

    releaseUpload()
    const [r1, rRestore, rSave] = await Promise.allSettled([p1, pQueuedRestore, pSaveAfterDispose])
    await disposePromise

    assert.equal(r1.status, 'fulfilled')
    assert.equal(authHeaders.length, 1)
    assert.equal(authHeaders[0], `Basic ${Buffer.from('alice:initial-pass').toString('base64')}`)
    assert.equal(rRestore.status, 'rejected')
    assert.match(rRestore.reason?.message ?? '', /disposed/i)
    assert.equal(rSave.status, 'rejected')
    assert.match(rSave.reason?.message ?? '', /disposed/i)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('restore validates multi-frame zstd session logs and every JSONL event row', async () => {
  const dshRoot = mkdtempSync(join(tmpdir(), 'ds-bot-session-multiframe-'))
  const targetHome = join(dshRoot, 'bot')
  mkdirSync(targetHome, { recursive: true })
  try {
    const manifest = JSON.stringify({ format: 'ds-bot-backup-v1', version: 1 })
    const baseState = JSON.stringify({ version: 1, bots: {}, rooms: {} })
    const headerLine = `${JSON.stringify({ type: 'session', version: 4, id: 'sess-mf', createdAt: 1736931600000 })}\n`
    const validEventLine = `${JSON.stringify({
      seq: 0,
      type: 'user/message',
      time: 1736931600001,
      data: { content: [{ type: 'text', text: 'hello' }] },
    })}\n`
    const frame0 = zstdCompressSync(Buffer.from(headerLine, 'utf8'))
    const frame1 = zstdCompressSync(Buffer.from(validEventLine, 'utf8'))

    // 1. Multi-frame zstd with truncated trailing zstd frame must be rejected.
    const truncatedTail = Buffer.concat([frame0, frame1.subarray(0, Math.max(1, frame1.length - 5))])
    const truncatedZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-mf/session.v4.jsonl.zstd', data: truncatedTail },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: truncatedZip, mode: 'merge' }),
      /Invalid session log/i,
    )

    // 2. Multi-frame zstd with corrupt JSON event row in a later frame must be rejected.
    const badJsonFrame = zstdCompressSync(Buffer.from('{not valid json\n', 'utf8'))
    const badJsonZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-mf/session.v4.jsonl.zstd', data: Buffer.concat([frame0, badJsonFrame]) },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badJsonZip, mode: 'merge' }),
      /Invalid session log.*unparsable JSON/i,
    )

    // 3. Multi-frame zstd with invalid event envelope (frameIssues) must be rejected.
    const badEnvelopeFrame = zstdCompressSync(Buffer.from(`${JSON.stringify({ type: 'user/message' })}\n`, 'utf8'))
    const badEnvelopeZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-mf/session.v4.jsonl.zstd', data: Buffer.concat([frame0, badEnvelopeFrame]) },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badEnvelopeZip, mode: 'merge' }),
      /Invalid session log.*envelope/i,
    )

    // 4. Plain JSONL with corrupt non-tail event line must be rejected.
    const badPlainZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-mf/session.v4.jsonl', data: `${headerLine}{corrupt\n${validEventLine}` },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: badPlainZip, mode: 'merge' }),
      /Invalid session log/i,
    )

    // 5. Valid multi-frame zstd log restores cleanly.
    const validZip = createZipBuffer([
      { name: 'manifest.json', data: manifest },
      { name: 'bot-home/state.json', data: baseState },
      { name: 'dsh-home/sessions/_no-cwd/sess-mf/session.v4.jsonl.zstd', data: Buffer.concat([frame0, frame1]) },
    ])
    const res = await restoreBackupArchive({ home: targetHome, dshHome: dshRoot, archiveBuffer: validZip, mode: 'merge' })
    assert.equal(res.ok, true)
    assert.equal(existsSync(join(dshRoot, 'sessions', '_no-cwd', 'sess-mf', 'session.v4.jsonl.zstd')), true)
  } finally {
    rmSync(dshRoot, { recursive: true, force: true })
  }
})

test('runBackup queues manual backups with different passphrase or overrideTarget instead of coalescing with in-flight scheduled backup', async () => {
  const home = makeTempHome()
  const localDest = mkdtempSync(join(tmpdir(), 'ds-bot-queue-local-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    writeFileSync(
      join(home, 'secrets.json'),
      JSON.stringify({ version: 1, secrets: [{ name: 'API_KEY', value: 'top-secret' }] }),
    )

    let releaseFirstUpload
    const firstUploadStarted = new Promise((resolve) => {
      releaseFirstUpload = resolve
    })
    let unblockFirstUpload
    const firstUploadGate = new Promise((resolve) => {
      unblockFirstUpload = resolve
    })
    let putCount = 0

    const fetchImpl = async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase()
      if (method === 'PUT') {
        putCount += 1
        if (putCount === 1) {
          releaseFirstUpload()
          await firstUploadGate
        }
        return new Response('', { status: 201 })
      }
      if (method === 'PROPFIND') {
        return new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>', { status: 207 })
      }
      return new Response('', { status: 200 })
    }

    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({ webdavPassword: 'dav-password' }),
      fetchImpl,
    })

    await scheduler.saveConfig({
      target: 'webdav',
      local: { dir: localDest },
      webdav: { url: 'https://dav.example.com/backups/', username: 'alice' },
      includeSecrets: true,
      schedule: { enabled: false, retention: 10 },
    })

    // 1. Start a scheduled backup (no passphrase -> skips secrets.json) and pause it mid-upload.
    const schedPromise = scheduler.runBackup({ trigger: 'scheduled' })
    await firstUploadStarted
    assert.equal(scheduler.status().scheduler.running, true)

    // 2. While scheduled backup is in flight, trigger manual backups with passphrase and overrideTarget.
    //    Also trigger an identical manual backup to verify identical manual calls still coalesce.
    const manualWithPassPromise = scheduler.runBackup({
      trigger: 'manual',
      passphrase: 'strong-pass-123',
    })
    const manualWithPassDuplicate = scheduler.runBackup({
      trigger: 'manual',
      passphrase: 'strong-pass-123',
    })

    const manualLocalOverridePromise = scheduler.runBackup({
      trigger: 'manual',
      passphrase: 'strong-pass-123',
      overrideTarget: 'local',
    })

    unblockFirstUpload()
    const [schedRes, manualRes, manualDupRes, localRes] = await Promise.all([
      schedPromise,
      manualWithPassPromise,
      manualWithPassDuplicate,
      manualLocalOverridePromise,
    ])

    assert.equal(schedRes.ok, true)
    assert.equal(schedRes.entry.trigger, 'scheduled')
    assert.equal(schedRes.entry.includesSecrets, false)
    assert.match(schedRes.warning ?? '', /skipped secrets\.json/i)

    assert.equal(manualRes.ok, true)
    assert.equal(manualRes, manualDupRes, 'identical concurrent manual backups must coalesce onto the same result')
    assert.equal(manualRes.entry.trigger, 'manual')
    assert.equal(manualRes.entry.target, 'webdav')
    assert.equal(manualRes.entry.includesSecrets, true)
    assert.notEqual(manualRes.entry.filename, schedRes.entry.filename)
    assert.equal(putCount, 2, 'coalesced duplicate manual backup must not trigger a third WebDAV upload')

    assert.equal(localRes.ok, true)
    assert.equal(localRes.entry.trigger, 'manual')
    assert.equal(localRes.entry.target, 'local')
    assert.equal(localRes.entry.includesSecrets, true)
    assert.equal(existsSync(join(localDest, localRes.entry.filename)), true)

    assert.equal(scheduler.status().scheduler.running, false)
    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(localDest, { recursive: true, force: true })
  }
})

test('online merge restore fences state.json merge+commit+reload under store.withStateWriteLock without clobbering concurrent saves', async (t) => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  const disposers = []
  t.after(async () => {
    await Promise.allSettled(disposers.splice(0).map(fn => fn()))
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  })

  // Create source backup archive with bot-archive + memory/notes.md.
  mkdirSync(join(srcHome, 'memory'), { recursive: true })
  writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-src',
    mainBotIds: ['bot-archive'],
    bots: {
      'bot-archive': { id: 'bot-archive', name: 'Archive Bot' },
    },
    rooms: {},
    revision: 3,
  }))
  writeFileSync(join(srcHome, 'memory', 'notes.md'), '# archive memory\n')
  const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })
  assert.equal(backup.verified, true)

  // Boot a real store.js instance on dstHome with bot-local.
  mkdirSync(dstHome, { recursive: true })
  writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
    version: 1,
    workspaceId: 'ws-dst',
    mainBotIds: ['bot-local'],
    bots: {
      'bot-local': { id: 'bot-local', name: 'Local Bot' },
    },
    rooms: {},
    revision: 5,
  }))
  const rt = {
    ctx: {
      effect(execute) {
        const dispose = execute()
        if (typeof dispose === 'function') disposers.push(dispose)
      },
      provide() {},
    },
    home: dstHome,
    statePath: join(dstHome, 'state.json'),
    autoRoomName: () => 'Room',
    retitleRoom: async () => {},
    warn: () => {},
  }
  installStore(rt)
  await rt.load()

  // Queue an in-flight save BEFORE restore starts; the state write fence must drain it
  // before reading existingState so bot-inflight is preserved in the merged snapshot.
  rt.state.bots['bot-inflight'] = { id: 'bot-inflight', name: 'In-flight Bot' }
  const inflightSave = rt.save({ required: true })

  let midRestoreSave = null
  const restorePromise = restoreBackupArchive({
    archiveBuffer: backup.buffer,
    home: dstHome,
    dshHome: dstRoot,
    mode: 'merge',
    liveHost: true,
    withStateLock: fn => rt.withStateWriteLock(fn),
    reloadHost: async () => {
      await rt.reloadStateFromDisk()
    },
    beforeSwapHook: async () => {
      // Simulate a concurrent store.save() firing during the merge commit window.
      rt.state.bots['bot-mid-restore'] = { id: 'bot-mid-restore', name: 'Mid-restore Bot' }
      midRestoreSave = rt.save({ required: true })
      // Attach a rejection handler immediately so if the fenced save settles with ELOCKLOST
      // while restoreBackupArchive is still cleaning up its staging directory in `finally`,
      // Node does not report an unhandled rejection before `assert.rejects()` runs below.
      midRestoreSave.catch(() => {})
      // Yield a tick to verify the queued save stays fenced behind withStateWriteLock.
      await new Promise(r => setTimeout(r, 25))
    },
  })

  await inflightSave
  const res = await restorePromise
  assert.equal(res.ok, true)
  assert.equal(res.warnings, undefined, 'reloadHost inside withStateWriteLock must succeed without deadlock or warnings')

  // The mid-restore required save must reject with ELOCKLOST once reloadStateFromDisk bumps lockEpoch,
  // instead of racing with or overwriting the restored state.json.
  assert.ok(midRestoreSave, 'beforeSwapHook should have triggered midRestoreSave')
  await assert.rejects(() => midRestoreSave, (err) => err?.code === 'ELOCKLOST')

  // Verify both disk state.json and in-memory rt.state contain bot-local, bot-inflight, and bot-archive.
  const onDisk = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
  assert.ok(onDisk.bots['bot-local'], 'existing local bot preserved')
  assert.ok(onDisk.bots['bot-inflight'], 'in-flight save before restore must not be clobbered')
  assert.ok(onDisk.bots['bot-archive'], 'archived bot merged into state.json')
  assert.equal(onDisk.bots['bot-mid-restore'], undefined, 'superseded mid-restore save must not overwrite restored state')
  assert.ok(rt.state.bots['bot-local'])
  assert.ok(rt.state.bots['bot-inflight'])
  assert.ok(rt.state.bots['bot-archive'])
  assert.equal(readFileSync(join(dstHome, 'memory', 'notes.md'), 'utf8'), '# archive memory\n')

  // Subsequent store.save() after restore must succeed cleanly (seen stamp & lockEpoch stay consistent).
  rt.state.bots['bot-post-restore'] = { id: 'bot-post-restore', name: 'Post-restore Bot' }
  await rt.save({ required: true })
  const afterPostSave = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
  assert.ok(afterPostSave.bots['bot-post-restore'])
  assert.ok(afterPostSave.bots['bot-archive'])
})

test('restoreBackupArchive acquires withSecretsLock outside withStateLock to preserve global lock ordering', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-s': { id: 'bot-s', name: 'Secret Bot' } },
      rooms: {},
      revision: 1,
    }))
    writeFileSync(join(srcHome, 'secrets.json'), JSON.stringify({
      version: 1,
      secrets: [{ name: 'API_KEY', value: 'secret-val-123' }],
    }))
    const backup = await createBackupArchive({
      home: srcHome,
      dshHome: srcRoot,
      includeSecrets: true,
      passphrase: 'strong-passphrase-123',
      skipDeferralCheck: true,
    })

    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-dst': { id: 'bot-dst', name: 'Dst Bot' } },
      rooms: {},
      revision: 1,
    }))

    const events = []
    const res = await restoreBackupArchive({
      archiveBuffer: backup.buffer,
      home: dstHome,
      dshHome: dstRoot,
      mode: 'merge',
      passphrase: 'strong-passphrase-123',
      liveHost: true,
      withSecretsLock: async (fn) => {
        events.push('secrets:enter')
        try {
          return await fn()
        } finally {
          events.push('secrets:exit')
        }
      },
      withStateLock: async (fn) => {
        events.push('state:enter')
        try {
          return await fn()
        } finally {
          events.push('state:exit')
        }
      },
      reloadHost: async () => {
        events.push('reload')
      },
    })
    assert.equal(res.ok, true)
    assert.deepEqual(events, ['secrets:enter', 'state:enter', 'reload', 'state:exit', 'secrets:exit'])
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('offline replace aborts before directory swap if copying state.lock into staging fails', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-new': { id: 'bot-new', name: 'New Bot' } },
      rooms: {},
      revision: 2,
    }))
    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })

    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-orig': { id: 'bot-orig', name: 'Original Bot' } },
      rooms: {},
      revision: 1,
    }))

    await assert.rejects(
      () => restoreBackupArchive({
        archiveBuffer: backup.buffer,
        home: dstHome,
        dshHome: dstRoot,
        mode: 'replace',
        beforeSwapHook: async ({ stageBotDir }) => {
          // Force copyFile(existingLockPath, join(stageBotDir, 'state.lock')) to fail with EISDIR.
          mkdirSync(join(stageBotDir, 'state.lock'), { recursive: true })
        },
      }),
      (err) => err?.code === 'bot/lock-copy-failed' && /state\.lock/i.test(err.message),
    )

    // Original home must remain untouched in place and no .pre-restore-* directory should be created.
    const onDisk = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.ok(onDisk.bots['bot-orig'], 'original state.json must remain intact')
    assert.equal(onDisk.bots['bot-new'], undefined)
    const preRestoreDirs = readdirSync(dstRoot).filter(n => n.startsWith('.bot.pre-restore-'))
    assert.deepEqual(preRestoreDirs, [], 'directory swap must not start when state.lock copy fails')
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('offline replace preserves backupOldDir and surfaces rollbackBackupDir if resolvedHome is concurrently recreated during swap', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-new': { id: 'bot-new', name: 'New Bot' } },
      rooms: {},
      revision: 2,
    }))
    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })

    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-orig': { id: 'bot-orig', name: 'Original Bot' } },
      rooms: {},
      revision: 1,
    }))

    let capturedError = null
    try {
      await restoreBackupArchive({
        archiveBuffer: backup.buffer,
        home: dstHome,
        dshHome: dstRoot,
        mode: 'replace',
        afterBackupOldHomeHook: async () => {
          // Simulate another host starting in the brief rename window and creating a non-empty dstHome.
          mkdirSync(dstHome, { recursive: true })
          writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
            version: 1,
            bots: { 'bot-concurrent': { id: 'bot-concurrent', name: 'Concurrent Host Bot' } },
            rooms: {},
            revision: 1,
          }))
          writeFileSync(join(dstHome, 'state.lock'), JSON.stringify({
            pid: process.pid + 999,
            host: 'other-host',
            token: 'test-concurrent-token',
            since: Date.now(),
          }))
        },
      })
    } catch (err) {
      capturedError = err
    }

    assert.ok(capturedError, 'replace restore must reject when swap collides with concurrently recreated home')
    assert.equal(capturedError.code, 'bot/swap-conflict')
    assert.ok(capturedError.rollbackBackupDir && existsSync(capturedError.rollbackBackupDir), 'backupOldDir must be preserved and reported on error')

    // Original data must be intact in backupOldDir.
    const preservedState = JSON.parse(readFileSync(join(capturedError.rollbackBackupDir, 'state.json'), 'utf8'))
    assert.ok(preservedState.bots['bot-orig'], 'original state.json must be preserved in backupOldDir')

    // Concurrently created home directory must not be clobbered or deleted.
    const concurrentState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.ok(concurrentState.bots['bot-concurrent'], 'concurrently created home must not be overwritten')
    const concurrentLock = JSON.parse(readFileSync(join(dstHome, 'state.lock'), 'utf8'))
    assert.equal(concurrentLock.token, 'test-concurrent-token', 'concurrent host lock must not be deleted by offlineLock.release()')
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('offline replace rolls back backupOldDir cleanly when stageBotDir swap fails without conflict', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-new': { id: 'bot-new', name: 'New Bot' } },
      rooms: {},
      revision: 2,
    }))
    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })

    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-orig': { id: 'bot-orig', name: 'Original Bot' } },
      rooms: {},
      revision: 1,
    }))

    await assert.rejects(
      () => restoreBackupArchive({
        archiveBuffer: backup.buffer,
        home: dstHome,
        dshHome: dstRoot,
        mode: 'replace',
        afterBackupOldHomeHook: async ({ stageBotDir }) => {
          // Force rename(stageBotDir, resolvedHome) to fail with ENOENT.
          rmSync(stageBotDir, { recursive: true, force: true })
        },
      }),
      /ENOENT/i,
    )

    const onDisk = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.ok(onDisk.bots['bot-orig'], 'original home must be restored from backupOldDir')
    assert.equal(readdirSync(dstRoot).filter(n => n.startsWith('.bot.pre-restore-')).length, 0)
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('readZipFile and readZipBuffer enforce per-entry uncompSize cap and unencrypted STORE size equality', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-zip-cap-'))
  const cdSig = Buffer.from([0x50, 0x4b, 0x01, 0x02])
  try {
    // 1. Forged DEFLATE entry: declares uncompSize=1 while inflating to 256 KiB under large global budget.
    const bigDeflate = createZipBuffer([{ name: 'bomb.txt', data: Buffer.alloc(256 * 1024, 0x41), compress: true }])
    const forgedDeflate = Buffer.from(bigDeflate)
    const defCdOff = forgedDeflate.indexOf(cdSig)
    assert.ok(defCdOff > 0)
    forgedDeflate.writeUInt32LE(1, defCdOff + 24)
    const defPath = join(dir, 'forged-deflate.zip')
    writeFileSync(defPath, forgedDeflate)

    let yieldedDeflateBytes = 0
    await assert.rejects(
      () => readZipFile(defPath, async ({ chunks }) => {
        for await (const chunk of chunks) {
          yieldedDeflateBytes += chunk.length
        }
      }),
      /ZIP entry bomb\.txt exceeds maximum uncompressed size \(1 bytes\)/i,
    )
    assert.equal(yieldedDeflateBytes, 0, 'no oversized chunk may be yielded to consumer before per-entry cap triggers')

    assert.throws(
      () => readZipBuffer(forgedDeflate),
      /ZIP entry bomb\.txt exceeds maximum uncompressed size \(1 bytes\)/i,
    )

    // 2. Forged unencrypted STORE entry: compSize=4096 but uncompSize=1 must fail before invoking onEntry.
    const bigStore = createZipBuffer([{ name: 'store-bomb.bin', data: Buffer.alloc(4096, 0x42), compress: false }])
    const forgedStore = Buffer.from(bigStore)
    const storeCdOff = forgedStore.indexOf(cdSig)
    assert.ok(storeCdOff > 0)
    forgedStore.writeUInt32LE(1, storeCdOff + 24)
    const storePath = join(dir, 'forged-store.zip')
    writeFileSync(storePath, forgedStore)

    let storeCallbackCalled = false
    await assert.rejects(
      () => readZipFile(storePath, async ({ chunks }) => {
        storeCallbackCalled = true
        for await (const chunk of chunks) void chunk
      }),
      /ZIP entry size mismatch for store-bomb\.bin/i,
    )
    assert.equal(storeCallbackCalled, false, 'unencrypted STORE compSize!==uncompSize must reject before calling onEntry')

    assert.throws(
      () => readZipBuffer(forgedStore),
      /ZIP entry size mismatch for store-bomb\.bin/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('saveConfig rolls back secret even when writeSecret/deleteSecret fails after mutating secrets.json', async () => {
  const home = makeTempHome()
  try {
    const vault = new Map([
      [BACKUP_SECRET_NAMES.webdavPassword, 'old-webdav-pass'],
      [BACKUP_SECRET_NAMES.s3AccessKey, 'old-s3-ak'],
    ])
    let failOnWrite = true
    let failOnDelete = false

    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({
        webdavPassword: vault.get(BACKUP_SECRET_NAMES.webdavPassword) ?? '',
        s3AccessKey: vault.get(BACKUP_SECRET_NAMES.s3AccessKey) ?? '',
        s3SecretKey: vault.get(BACKUP_SECRET_NAMES.s3SecretKey) ?? '',
      }),
      writeSecret: async (name, value) => {
        // Simulate secret-set writing secrets.json before a subsequent rt.save() throws ELOCKLOST.
        vault.set(name, value)
        if (failOnWrite && name === BACKUP_SECRET_NAMES.s3SecretKey) {
          failOnWrite = false
          throw Object.assign(new Error('lock lost during rt.save'), { code: 'ELOCKLOST' })
        }
      },
      deleteSecret: async (name) => {
        vault.delete(name)
        if (failOnDelete && name === BACKUP_SECRET_NAMES.webdavPassword) {
          failOnDelete = false
          throw Object.assign(new Error('lock lost during rt.save'), { code: 'ELOCKLOST' })
        }
      },
    })

    // 1. writeSecret writes new webdavPassword, new s3AccessKey, and brand-new s3SecretKey,
    //    then throws ELOCKLOST on s3SecretKey after mutating vault.
    //    All three must be rolled back: webdavPassword & s3AccessKey restored, s3SecretKey deleted.
    await assert.rejects(
      () => scheduler.saveConfig({
        target: 's3',
        s3: { endpoint: 'https://s3.example.com', bucket: 'team' },
        webdavPassword: 'new-webdav-pass',
        s3AccessKey: 'new-s3-ak',
        s3SecretKey: 'new-s3-sk',
      }),
      /lock lost during rt\.save/,
    )
    assert.equal(vault.get(BACKUP_SECRET_NAMES.webdavPassword), 'old-webdav-pass')
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3AccessKey), 'old-s3-ak')
    assert.equal(vault.has(BACKUP_SECRET_NAMES.s3SecretKey), false, 'brand-new secret written before ELOCKLOST must be deleted on rollback')
    assert.equal(scheduler.status().config.target, 'local', 'in-memory config must remain unchanged')

    // 2. deleteSecret removes webdavPassword from vault, then throws ELOCKLOST.
    //    webdavPassword must be restored to its previous value on rollback.
    failOnDelete = true
    await assert.rejects(
      () => scheduler.saveConfig({
        target: 'webdav',
        webdavPassword: null,
      }),
      /lock lost during rt\.save/,
    )
    assert.equal(vault.get(BACKUP_SECRET_NAMES.webdavPassword), 'old-webdav-pass', 'deleted secret must be restored when deleteSecret fails after mutation')
    assert.equal(scheduler.status().config.target, 'local')

    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('manual backup success immediately reconciles pending retry and defer timers', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sched-manual-reconcile-'))
  try {
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    const now = Date.UTC(2026, 4, 5, 10, 0, 0)
    let readOnly = false
    let failRemote = true
    const scheduler = createBackupScheduler({
      home,
      isReadOnly: () => readOnly,
      retryDelaysMs: [5_000],
      deferDelayMs: 4_000,
      nowFn: () => now,
      fetchImpl: async (url, init) => {
        if (failRemote) throw new Error('simulated webdav outage')
        const method = init?.method ?? 'GET'
        if (method === 'PUT' || method === 'MKCOL') return new Response(null, { status: 201 })
        if (method === 'PROPFIND') {
          return new Response('<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>', { status: 207 })
        }
        return new Response(null, { status: 200 })
      },
    })
    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.example.com/backups/', username: 'u' },
      schedule: { enabled: true, interval: 'daily', anchorHour: 2, anchorMinute: 0 },
    })

    // 1. Scheduled backup fails -> arms 5s retry timer.
    await assert.rejects(() => scheduler.runBackup({ trigger: 'scheduled' }), /simulated webdav outage/)
    assert.equal(scheduler.status().scheduler.consecutiveFailures, 1)
    assert.equal(scheduler.status().scheduler.nextRunAt, now + 5_000)

    // Manual backup succeeds -> resets failures AND replaces pending retry timer with anchored schedule.
    failRemote = false
    const manualAfterRetry = await scheduler.runBackup({ trigger: 'manual' })
    assert.equal(manualAfterRetry.ok, true)
    assert.equal(scheduler.status().scheduler.consecutiveFailures, 0)
    assert.ok(
      scheduler.status().scheduler.nextRunAt > now + 60_000,
      `expected retry timer to be replaced by anchored schedule, got nextRunAt=${scheduler.status().scheduler.nextRunAt}`,
    )

    // 2. Scheduled backup defers -> arms 4s defer timer.
    readOnly = true
    const deferred = await scheduler.runBackup({ trigger: 'scheduled' })
    assert.equal(deferred.deferred, true)
    assert.equal(scheduler.status().scheduler.nextRunAt, now + 4_000)

    // Manual backup succeeds once writable -> replaces pending defer timer with anchored schedule.
    readOnly = false
    const manualAfterDefer = await scheduler.runBackup({ trigger: 'manual' })
    assert.equal(manualAfterDefer.ok, true)
    assert.ok(
      scheduler.status().scheduler.nextRunAt > now + 60_000,
      `expected defer timer to be replaced by anchored schedule, got nextRunAt=${scheduler.status().scheduler.nextRunAt}`,
    )

    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('readZipFile and readZipBuffer reject central directory entries whose variable fields exceed central directory bounds', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-zip-cd-bounds-'))
  try {
    const valid = createZipBuffer([{ name: 'note.txt', data: Buffer.from('hello') }])
    const eocdOffset = valid.length - 22
    const centralOffset = valid.readUInt32LE(eocdOffset + 16)

    // Inflate commentLen on the last central directory entry so 46 + nameLen + extraLen + commentLen > centralSize.
    const corrupt = Buffer.from(valid)
    corrupt.writeUInt16LE(10, centralOffset + 32)

    assert.throws(
      () => readZipBuffer(corrupt),
      /truncated central directory entry/i,
    )

    const zipPath = join(dir, 'corrupt-cd.zip')
    writeFileSync(zipPath, corrupt)
    await assert.rejects(
      () => readZipFile(zipPath),
      /truncated central directory entry/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('assertNoPrivacyOverlaps rejects overlaps involving bot.tasks[*].workDir and task extraDirs', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-privacy-tasks-'))
  try {
    const privateDir = join(dir, 'private-p')
    const privateSub = join(privateDir, 'sub')
    const privateTaskDir = join(dir, 'private-task')
    const publicDir = join(dir, 'public-b')
    mkdirSync(privateSub, { recursive: true })
    mkdirSync(privateTaskDir, { recursive: true })
    mkdirSync(publicDir, { recursive: true })

    // 1. Incoming non-private Bot task.workDir overlaps local private Bot workDir.
    const localWithPrivate = {
      version: 1,
      bots: {
        'bot-p': { id: 'bot-p', name: 'PrivateP', private: true, workDir: privateDir },
      },
      rooms: {},
      privateArchives: [],
    }
    const incomingTaskOverlap = {
      version: 1,
      bots: {
        'bot-b': {
          id: 'bot-b',
          name: 'PublicB',
          workDir: publicDir,
          tasks: [{ id: 't1', workDir: privateSub }],
        },
      },
      rooms: {},
    }
    assert.throws(
      () => mergeStates(localWithPrivate, incomingTaskOverlap),
      /Privacy conflict/i,
    )

    // 2. Incoming non-private Bot task.extraDirs overlaps local private Bot workDir.
    const incomingTaskExtraOverlap = {
      version: 1,
      bots: {
        'bot-b': {
          id: 'bot-b',
          name: 'PublicB',
          workDir: publicDir,
          tasks: [{ id: 't2', workDir: publicDir, extraDirs: [privateDir] }],
        },
      },
      rooms: {},
    }
    assert.throws(
      () => mergeStates(localWithPrivate, incomingTaskExtraOverlap),
      /Privacy conflict/i,
    )

    // 3. Reverse: incoming private Bot workDir overlaps local non-private Bot task.workDir.
    const localWithPublicTask = {
      version: 1,
      bots: {
        'bot-b': {
          id: 'bot-b',
          name: 'PublicB',
          workDir: publicDir,
          tasks: [{ id: 't3', workDir: privateDir }],
        },
      },
      rooms: {},
    }
    const incomingPrivate = {
      version: 1,
      bots: {
        'bot-p': { id: 'bot-p', name: 'PrivateP', private: true, workDir: privateDir },
      },
      rooms: {},
    }
    assert.throws(
      () => mergeStates(localWithPublicTask, incomingPrivate),
      /Privacy conflict/i,
    )

    // 4. Private Bot task.workDir is itself protected against non-private Bots.
    const localWithPrivateTask = {
      version: 1,
      bots: {
        'bot-p': {
          id: 'bot-p',
          name: 'PrivateP',
          private: true,
          workDir: privateDir,
          tasks: [{ id: 'tp1', workDir: privateTaskDir }],
        },
      },
      rooms: {},
    }
    const incomingHitsPrivateTask = {
      version: 1,
      bots: {
        'bot-b': { id: 'bot-b', name: 'PublicB', workDir: privateTaskDir },
      },
      rooms: {},
    }
    assert.throws(
      () => mergeStates(localWithPrivateTask, incomingHitsPrivateTask),
      /Privacy conflict/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mergeStates ignores and restoreBackupArchive rejects __proto__/constructor/prototype keys', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-proto-guard-'))
  try {
    const local = {
      version: 1,
      bots: { 'bot-1': { id: 'bot-1', name: 'One' } },
      rooms: {},
      capabilities: { items: {} },
      deletedBots: {},
    }
    const malicious = JSON.parse(JSON.stringify({
      version: 1,
      bots: { 'bot-2': { id: 'bot-2', name: 'Two' } },
      rooms: {},
      capabilities: { items: {} },
      deletedBots: {},
    }).replace('"bot-2"', '"__proto__":{"private":true},"constructor":{"private":true},"prototype":{"private":true},"bot-2"'))

    const merged = mergeStates(local, malicious)
    assert.equal(Object.getPrototypeOf(merged.state.bots), Object.prototype)
    assert.equal(Object.hasOwn(merged.state.bots, '__proto__'), false)
    assert.equal(Object.hasOwn(merged.state.bots, 'constructor'), false)
    assert.equal(Object.hasOwn(merged.state.bots, 'prototype'), false)
    assert.equal(Object.hasOwn(merged.state.bots, 'bot-2'), true)
    assert.equal(({}).private, undefined)

    // Full restoreBackupArchive rejects an archive containing __proto__ in state.json.
    const manifest = { version: 1, format: 'ds-bot-backup-v1', createdAt: new Date().toISOString(), entries: [] }
    const badZip = createZipBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      {
        name: 'bot-home/state.json',
        data: Buffer.from('{"version":1,"bots":{"__proto__":{"private":true}},"rooms":{}}'),
      },
    ])
    const restoreHome = join(dir, 'home')
    mkdirSync(restoreHome, { recursive: true })
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: badZip, home: restoreHome, mode: 'merge' }),
      /forbidden key "__proto__"/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('backup-test route is marked readOnly: false and manual backup failure does not increment consecutiveFailures', async () => {
  const routes = backupRoutes({ backupEndpoint: async () => ({ ok: true }) })
  assert.equal(routes['backup-test'].readOnly, false)

  const home = mkdtempSync(join(tmpdir(), 'ds-bot-sched-manual-fail-'))
  try {
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    const now = Date.UTC(2026, 4, 5, 10, 0, 0)
    const scheduler = createBackupScheduler({
      home,
      retryDelaysMs: [5_000],
      nowFn: () => now,
      fetchImpl: async () => {
        throw new Error('simulated remote failure')
      },
    })
    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.example.com/backups/', username: 'u' },
      schedule: { enabled: true, interval: 'daily', anchorHour: 2, anchorMinute: 0 },
    })

    // Repeated manual failures must not increment consecutiveFailures or consume scheduled retries.
    await assert.rejects(() => scheduler.runBackup({ trigger: 'manual' }), /simulated remote failure/)
    await assert.rejects(() => scheduler.runBackup({ trigger: 'manual' }), /simulated remote failure/)
    assert.equal(scheduler.status().scheduler.consecutiveFailures, 0)

    // Subsequent scheduled failure still gets its first retry backoff slot.
    await assert.rejects(() => scheduler.runBackup({ trigger: 'scheduled' }), /simulated remote failure/)
    assert.equal(scheduler.status().scheduler.consecutiveFailures, 1)
    assert.equal(scheduler.status().scheduler.nextRunAt, now + 5_000)

    scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('moveDirWithExdevFallback falls back to copy + atomic rename on EXDEV', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-exdev-test-'))
  try {
    const src = join(dir, 'src-sessions')
    const dst = join(dir, 'dst-sessions')
    mkdirSync(join(src, '_no-cwd', 's1'), { recursive: true })
    writeFileSync(join(src, '_no-cwd', 's1', 'session.v4.jsonl'), '{"type":"session"}\n')

    const result = await moveDirWithExdevFallback(src, dst, {
      removeSrc: true,
      renameImpl: async () => {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
      },
    })

    assert.deepEqual(result, { fallbackUsed: true, srcRemoved: true })
    assert.equal(existsSync(src), false)
    assert.equal(
      readFileSync(join(dst, '_no-cwd', 's1', 'session.v4.jsonl'), 'utf8'),
      '{"type":"session"}\n',
    )
    const leftovers = readdirSync(dir).filter(n => n.includes('.exdev-'))
    assert.deepEqual(leftovers, [])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('moveDirWithExdevFallback surfaces source removal failure via callback and console.warn', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-exdev-rm-fail-'))
  try {
    const src1 = join(dir, 'src-1')
    const dst1 = join(dir, 'dst-1')
    mkdirSync(src1, { recursive: true })
    writeFileSync(join(src1, 'session.v4.jsonl'), '{"type":"session"}\n')

    const reported = []
    const res1 = await moveDirWithExdevFallback(src1, dst1, {
      removeSrc: true,
      renameImpl: async () => {
        throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
      },
      rmImpl: async () => {
        throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
      },
      onSrcRemoveError: (err, leftoverPath) => {
        reported.push({ code: err.code, leftoverPath })
      },
    })

    assert.equal(res1.fallbackUsed, true)
    assert.equal(res1.srcRemoved, false)
    assert.equal(res1.srcRemoveError?.code, 'EBUSY')
    assert.deepEqual(reported, [{ code: 'EBUSY', leftoverPath: src1 }])
    assert.equal(existsSync(src1), true)
    assert.equal(readFileSync(join(dst1, 'session.v4.jsonl'), 'utf8'), '{"type":"session"}\n')

    // Without onSrcRemoveError callback, logs a console.warn with the leftover path.
    const src2 = join(dir, 'src-2')
    const dst2 = join(dir, 'dst-2')
    mkdirSync(src2, { recursive: true })
    writeFileSync(join(src2, 'session.v4.jsonl'), '{"type":"session"}\n')

    const warnings = []
    const origWarn = console.warn
    console.warn = (...args) => warnings.push(args.join(' '))
    try {
      const res2 = await moveDirWithExdevFallback(src2, dst2, {
        removeSrc: true,
        renameImpl: async () => {
          throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' })
        },
        rmImpl: async () => {
          throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' })
        },
      })
      assert.equal(res2.fallbackUsed, true)
      assert.equal(res2.srcRemoved, false)
      assert.equal(res2.srcRemoveError?.code, 'EACCES')
    } finally {
      console.warn = origWarn
    }

    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /Failed to remove source directory/)
    assert.ok(warnings[0].includes(src2))
    assert.match(warnings[0], /EACCES/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('rollbackMergeFiles forwards EXDEV source removal errors into warnings', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-rb-exdev-warn-'))
  try {
    const backupCopy = join(dir, 'merge-rollback', 'sess-dir-0')
    const dstPath = join(dir, 'dsh-home', 'sessions', 'grp', 'sess-1')
    mkdirSync(backupCopy, { recursive: true })
    writeFileSync(join(backupCopy, 'session.v4.jsonl'), '{"type":"session"}\n')

    const reportWarnings = []
    const loggedWarnings = []
    const origWarn = console.warn
    console.warn = (...args) => loggedWarnings.push(args.join(' '))
    try {
      const rb = await rollbackMergeFiles(
        [{ isDirMove: true, dstPath, backupCopy }],
        {
          warnings: reportWarnings,
          moveDirImpl: (src, dst, opts) => moveDirWithExdevFallback(src, dst, {
            ...opts,
            renameImpl: async () => {
              throw Object.assign(new Error('EXDEV: cross-device link not permitted'), { code: 'EXDEV' })
            },
            rmImpl: async () => {
              throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' })
            },
          }),
        },
      )
      assert.equal(rb.ok, true)
      assert.deepEqual(rb.failures, [])
    } finally {
      console.warn = origWarn
    }

    assert.equal(readFileSync(join(dstPath, 'session.v4.jsonl'), 'utf8'), '{"type":"session"}\n')
    assert.equal(reportWarnings.length, 1)
    assert.match(reportWarnings[0], /Failed to remove rollback backup directory/)
    assert.ok(reportWarnings[0].includes(backupCopy))
    assert.match(reportWarnings[0], /EBUSY/)
    assert.equal(loggedWarnings.length, 1)
    assert.ok(loggedWarnings[0].includes(backupCopy))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('mergeStates prunes private and missing Bot keys from room sessions/segments/memberDirs and assertNoPrivacyOverlaps rejects them on replace', async () => {
  const localState = {
    version: 1,
    workspaceId: 'ws-local',
    mainBotIds: ['bot-pub'],
    bots: {
      'bot-pub': { id: 'bot-pub', name: 'Public', workDir: '/tmp/pub' },
      'bot-priv': { id: 'bot-priv', name: 'SecretBot', private: true, workDir: '/tmp/secret-priv' },
    },
    rooms: {},
    privateArchives: [],
  }
  const incomingState = {
    version: 1,
    mainBotIds: ['bot-pub'],
    bots: {
      'bot-pub': { id: 'bot-pub', name: 'Public', workDir: '/tmp/pub' },
      'bot-priv': { id: 'bot-priv', name: 'OldPublicName', workDir: '/tmp/other' },
    },
    rooms: {
      'room-1': {
        id: 'room-1',
        name: 'Team Room',
        members: ['bot-pub', 'bot-priv', 'bot-deleted'],
        admin: 'bot-priv',
        sessions: { 'bot-pub': 's-pub', 'bot-priv': 's-priv', 'bot-deleted': 's-del', 'bot-ghost': 's-ghost' },
        segments: { 'bot-pub': ['seg-pub'], 'bot-priv': ['seg-priv'], 'bot-deleted': ['seg-del'] },
        memberDirs: { 'bot-pub': '/tmp/pub-dir', 'bot-priv': '/tmp/not-overlapping', 'bot-deleted': '/tmp/del-dir' },
        cleanFloor: { 'bot-pub': 1, 'bot-priv': 2, 'bot-deleted': 3 },
        cleanFloorGaps: { 'bot-pub': [], 'bot-priv': [1] },
        seen: { 'bot-pub': 5, 'bot-priv': 6, 'bot-deleted': 7 },
        seenGaps: { 'bot-pub': [], 'bot-priv': [2] },
      },
    },
  }

  const { state: merged } = mergeStates(localState, incomingState)
  const room = merged.rooms['room-1']
  assert.deepEqual(room.members, ['bot-pub'])
  assert.equal(room.admin, undefined)
  assert.deepEqual(Object.keys(room.sessions), ['bot-pub'])
  assert.deepEqual(Object.keys(room.segments), ['bot-pub'])
  assert.deepEqual(Object.keys(room.memberDirs), ['bot-pub'])
  assert.deepEqual(Object.keys(room.cleanFloor), ['bot-pub'])
  assert.deepEqual(Object.keys(room.cleanFloorGaps), ['bot-pub'])
  assert.deepEqual(Object.keys(room.seen), ['bot-pub'])
  assert.deepEqual(Object.keys(room.seenGaps), ['bot-pub'])

  // In replace / fresh-merge mode where room.members is empty, assertNoPrivacyOverlaps must still
  // reject private Bot references lingering in room.sessions, room.segments, or room.memberDirs.
  const targetHome = mkdtempSync(join(tmpdir(), 'ds-bot-priv-room-sessions-'))
  try {
    const manifest = JSON.stringify({
      format: 'ds-bot-backup-v1',
      version: 1,
      createdAt: new Date().toISOString(),
      entries: ['bot-home/state.json'],
      botCount: 1,
      roomCount: 1,
    })
    for (const field of ['sessions', 'segments', 'memberDirs']) {
      const craftedState = {
        version: 1,
        bots: {
          'bot-priv': { id: 'bot-priv', name: 'SecretBot', private: true, workDir: '/tmp/secret-only' },
        },
        rooms: {
          'room-crafted': {
            id: 'room-crafted',
            name: 'Crafted Group',
            members: [],
            [field]: { 'bot-priv': field === 'segments' ? ['seg-1'] : 'val-1' },
          },
        },
      }
      const zipBuf = createZipBuffer([
        { name: 'manifest.json', data: manifest },
        { name: 'bot-home/state.json', data: JSON.stringify(craftedState) },
      ])
      await assert.rejects(
        () => restoreBackupArchive({ home: targetHome, archiveBuffer: zipBuf, mode: 'replace' }),
        new RegExp(`Privacy conflict.*${field}`, 'i'),
      )
    }
  } finally {
    rmSync(targetHome, { recursive: true, force: true })
  }
})

test('writeBufferChunk rejects immediately on errored/destroyed streams and rejects on close before drain', async () => {
  // 1. Already-errored stream rejects with the stream's error instead of hanging.
  const enospc = Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' })
  const erroredStream = Object.assign(new EventEmitter(), {
    errored: enospc,
    destroyed: true,
    write() {
      return false
    },
  })
  await assert.rejects(
    () => writeBufferChunk(erroredStream, Buffer.from('chunk')),
    /ENOSPC/,
  )

  // 2. Destroyed/closed stream without errored rejects immediately.
  const destroyedStream = Object.assign(new EventEmitter(), {
    errored: null,
    destroyed: true,
    write() {
      return false
    },
  })
  await assert.rejects(
    () => writeBufferChunk(destroyedStream, Buffer.from('chunk')),
    /closed before write completed/i,
  )

  // 3. Stream returning backpressure (false) that emits 'close' without 'drain' rejects instead of hanging.
  const closingStream = Object.assign(new EventEmitter(), {
    errored: null,
    destroyed: false,
    write() {
      queueMicrotask(() => {
        this.destroyed = true
        this.emit('close')
      })
      return false
    },
  })
  await assert.rejects(
    () => writeBufferChunk(closingStream, Buffer.from('chunk')),
    /closed before write completed/i,
  )
})

test('replace restore moves <home>/backups via same-filesystem rename (zero-copy) and rolls back cleanly on swap or dsh failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-backups-rename-'))
  try {
    const srcHome = makeTempHome()
    const dshHome = join(root, 'dsh-home')
    const targetHome = join(root, 'bot-home')
    mkdirSync(join(targetHome, 'backups'), { recursive: true })
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      workspaceId: 'ws-orig',
      mainBotIds: ['orig-bot'],
      bots: { 'orig-bot': { id: 'orig-bot', name: 'Original' } },
      rooms: {},
    }))
    const existingBackupFile = join(targetHome, 'backups', 'old-archive.zip')
    writeFileSync(existingBackupFile, 'existing-historical-archive-payload')
    const origIno = statSync(existingBackupFile).ino

    try {
      rmSync(join(srcHome, 'state.lock'), { force: true })
      const archivePath = join(root, 'src-backup.zip')
      const created = await createBackupArchive({ home: srcHome, outputPath: archivePath })
      assert.equal(created.verified, true)

      // 1. Simulated swapError via afterBackupOldHomeHook must roll back <home>/backups with same inode.
      await assert.rejects(
        () => restoreBackupArchive({
          home: targetHome,
          dshHome,
          archivePath,
          mode: 'replace',
          afterBackupOldHomeHook: async ({ stageBotDir, backupOldDir }) => {
            // Verify backups was moved into stageBotDir/backups (not duplicated in backupOldDir).
            assert.equal(existsSync(join(stageBotDir, 'backups', 'old-archive.zip')), true)
            assert.equal(existsSync(join(backupOldDir, 'backups')), false)
            assert.equal(statSync(join(stageBotDir, 'backups', 'old-archive.zip')).ino, origIno)
            throw new Error('simulated swap failure')
          },
        }),
        /simulated swap failure/,
      )
      assert.equal(existsSync(existingBackupFile), true)
      assert.equal(readFileSync(existingBackupFile, 'utf8'), 'existing-historical-archive-payload')
      assert.equal(statSync(existingBackupFile).ino, origIno)

      // 2. Simulated dshError (dsh-home/sessions is a file, not a directory) must also roll back <home>/backups.
      const badDshRoot = join(root, 'bad-dsh')
      mkdirSync(badDshRoot, { recursive: true })
      writeFileSync(join(badDshRoot, 'sessions'), 'not-a-directory')
      const zipWithSession = createZipBuffer([
        {
          name: 'manifest.json',
          data: JSON.stringify({
            format: 'ds-bot-backup-v1',
            version: 1,
            createdAt: new Date().toISOString(),
            entries: ['bot-home/state.json', 'dsh-home/sessions/_no-cwd/sess-1/session.v4.jsonl'],
            botCount: 1,
            roomCount: 0,
          }),
        },
        {
          name: 'bot-home/state.json',
          data: JSON.stringify({ version: 1, bots: { b1: { id: 'b1', name: 'B1' } }, rooms: {} }),
        },
        {
          name: 'dsh-home/sessions/_no-cwd/sess-1/session.v4.jsonl',
          data: `${JSON.stringify({ type: 'session', version: 4, id: 'sess-1', timestamp: 1700000000000 })}\n`,
        },
      ])
      await assert.rejects(
        () => restoreBackupArchive({
          home: targetHome,
          dshHome: badDshRoot,
          archiveBuffer: zipWithSession,
          mode: 'replace',
        }),
        /not a directory/i,
      )
      assert.equal(existsSync(existingBackupFile), true)
      assert.equal(readFileSync(existingBackupFile, 'utf8'), 'existing-historical-archive-payload')
      assert.equal(statSync(existingBackupFile).ino, origIno)

      // 3. Successful replace restore preserves <home>/backups via zero-copy rename (same inode).
      const okRes = await restoreBackupArchive({
        home: targetHome,
        dshHome,
        archivePath,
        mode: 'replace',
      })
      assert.equal(okRes.ok, true)
      assert.equal(existsSync(existingBackupFile), true)
      assert.equal(readFileSync(existingBackupFile, 'utf8'), 'existing-historical-archive-payload')
      assert.equal(statSync(existingBackupFile).ino, origIno)
    } finally {
      rmSync(srcHome, { recursive: true, force: true })
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('replace restore excludes rebuildable caches, transient files, and unbacked-up coordination.sqlite* while preserving allowlisted local entries', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-isolation-'))
  try {
    const srcHome = join(root, 'src-bot')
    const targetHome = join(root, 'target-bot')
    mkdirSync(srcHome, { recursive: true })
    mkdirSync(targetHome, { recursive: true })

    // Team B archive intentionally omits coordination.sqlite (e.g. older/empty archive).
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-b': { id: 'bot-b', name: 'TeamB' } },
      rooms: {},
    }))
    const archive = await createBackupArchive({ home: srcHome, skipDeferralCheck: true })

    // Existing Team A home contains both allowlisted local entries and rebuildable/transient/coordination files.
    writeFileSync(join(targetHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-a': { id: 'bot-a', name: 'TeamA' } },
      rooms: {},
    }))
    // Allowlisted local-only credential/identity/config entries:
    writeFileSync(join(targetHome, '.env'), 'LOCAL_KEY=keep\n')
    writeFileSync(join(targetHome, 'secrets.json'), JSON.stringify({ version: 1, secrets: [{ name: 'S', value: '1' }] }))
    writeFileSync(join(targetHome, 'api-tokens.json'), '{"tokens":["t1"]}')
    writeFileSync(join(targetHome, 'mcp.json'), '{"legacy":true}')
    writeFileSync(join(targetHome, 'phone.json'), '{"hostId":"h1"}')
    writeFileSync(join(targetHome, 'dsh-remote-auth.json'), '{"token":"r1"}')
    writeFileSync(join(targetHome, 'backup-config.json'), '{"version":1,"target":"local"}')
    mkdirSync(join(targetHome, 'connectors', 'x'), { recursive: true })
    writeFileSync(join(targetHome, 'connectors', 'x', 'auth.json'), '{"ok":true}')
    mkdirSync(join(targetHome, 'secret-refs'), { recursive: true })
    writeFileSync(join(targetHome, 'secret-refs', 'ref-1'), 'ref-val')
    mkdirSync(join(targetHome, 'secret-files'), { recursive: true })
    writeFileSync(join(targetHome, 'secret-files', 'sf-1'), 'sf-val')

    // Rebuildable caches, transient files, and Team A coordination.sqlite* (must NOT survive replace):
    mkdirSync(join(targetHome, 'chat-tails'), { recursive: true })
    writeFileSync(join(targetHome, 'chat-tails', 'bot-a.json'), '{"tail":"team-a-secret"}')
    writeFileSync(join(targetHome, 'chat-index.sqlite'), 'fts5-team-a')
    writeFileSync(join(targetHome, 'chat-index.sqlite-wal'), 'fts5-wal')
    writeFileSync(join(targetHome, 'chat-index.sqlite-shm'), 'fts5-shm')
    writeFileSync(join(targetHome, 'usage.sqlite'), 'usage-team-a')
    writeFileSync(join(targetHome, 'usage.sqlite-wal'), 'usage-wal')
    writeFileSync(join(targetHome, 'ocr.json'), '{"digest":"team-a"}')
    mkdirSync(join(targetHome, 'logs'), { recursive: true })
    writeFileSync(join(targetHome, 'logs', 'diagnostics.jsonl'), '{"msg":"team-a"}\n')
    mkdirSync(join(targetHome, 'chat-map'), { recursive: true })
    writeFileSync(join(targetHome, 'chat-map', 'map.json'), '{"team":"a"}')
    writeFileSync(join(targetHome, 'api-endpoint.json'), '{"port":9999}')
    writeFileSync(join(targetHome, 'inflight.json'), '{"inflight":true}')
    writeFileSync(join(targetHome, 'update.json'), '{"pending":true}')
    writeFileSync(join(targetHome, 'coordination.sqlite'), 'coord-team-a')
    writeFileSync(join(targetHome, 'coordination.sqlite-wal'), 'coord-wal')
    writeFileSync(join(targetHome, 'coordination.sqlite-shm'), 'coord-shm')

    const res = await restoreBackupArchive({
      home: targetHome,
      archiveBuffer: archive.buffer,
      mode: 'replace',
    })
    assert.equal(res.ok, true)

    // Allowlisted entries preserved:
    assert.equal(readFileSync(join(targetHome, '.env'), 'utf8'), 'LOCAL_KEY=keep\n')
    assert.equal(JSON.parse(readFileSync(join(targetHome, 'secrets.json'), 'utf8')).secrets[0].name, 'S')
    assert.equal(readFileSync(join(targetHome, 'api-tokens.json'), 'utf8'), '{"tokens":["t1"]}')
    assert.equal(readFileSync(join(targetHome, 'mcp.json'), 'utf8'), '{"legacy":true}')
    assert.equal(readFileSync(join(targetHome, 'phone.json'), 'utf8'), '{"hostId":"h1"}')
    assert.equal(readFileSync(join(targetHome, 'dsh-remote-auth.json'), 'utf8'), '{"token":"r1"}')
    assert.equal(readFileSync(join(targetHome, 'backup-config.json'), 'utf8'), '{"version":1,"target":"local"}')
    assert.equal(readFileSync(join(targetHome, 'connectors', 'x', 'auth.json'), 'utf8'), '{"ok":true}')
    assert.equal(readFileSync(join(targetHome, 'secret-refs', 'ref-1'), 'utf8'), 'ref-val')
    assert.equal(readFileSync(join(targetHome, 'secret-files', 'sf-1'), 'utf8'), 'sf-val')

    // Rebuildable caches, transient files, and unbacked-up coordination.sqlite* MUST be gone:
    for (const stale of [
      'chat-tails',
      'chat-index.sqlite',
      'chat-index.sqlite-wal',
      'chat-index.sqlite-shm',
      'usage.sqlite',
      'usage.sqlite-wal',
      'ocr.json',
      'logs',
      'chat-map',
      'api-endpoint.json',
      'inflight.json',
      'update.json',
      'coordination.sqlite',
      'coordination.sqlite-wal',
      'coordination.sqlite-shm',
    ]) {
      assert.equal(existsSync(join(targetHome, stale)), false, `${stale} must not be preserved on replace restore`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('scheduled backup overlapping a failing manual backup runs independently and schedules retry backoff on target failure', async () => {
  const home = makeTempHome()
  const dest = mkdtempSync(join(tmpdir(), 'ds-bot-sched-no-coalesce-'))
  try {
    rmSync(join(home, 'state.lock'), { force: true })

    // 1. With includeSecrets=true, a manual backup with empty passphrase fails validation,
    //    while an overlapping scheduled backup must NOT inherit that failure and must complete unattended.
    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({}),
      writeSecret: () => {},
    })
    await scheduler.saveConfig({
      target: 'local',
      local: { dir: dest },
      includeSecrets: true,
      schedule: { enabled: true, interval: 'daily', retention: 5 },
    })

    const manualPromise = scheduler.runBackup({ trigger: 'manual', passphrase: '' })
    const scheduledPromise = scheduler.runBackup({ trigger: 'scheduled' })

    await assert.rejects(() => manualPromise, /passphrase/i)
    const schedRes = await scheduledPromise
    assert.equal(schedRes.ok, true, 'scheduled backup must succeed unattended instead of inheriting manual failure')
    assert.match(schedRes.warning ?? '', /skipped secrets\.json/i)
    assert.ok(scheduler.status().scheduler.nextRunAt, 'scheduled timer must remain armed')
    await scheduler.dispose()

    // 2. When a remote target fails transiently during an overlapping manual + scheduled run,
    //    the scheduled run must enter retry backoff (not jump to the next daily anchor).
    const nowMs = Date.UTC(2026, 0, 15, 10, 0, 0)
    const retryScheduler = createBackupScheduler({
      home,
      readSecrets: () => ({ DS_BOT_BACKUP_WEBDAV_PASSWORD: 'pw' }),
      writeSecret: () => {},
      nowFn: () => nowMs,
      retryDelaysMs: [120_000, 300_000],
      fetchImpl: async () => {
        throw new Error('simulated transient network error')
      },
    })
    await retryScheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.example.test/backups', username: 'u' },
      includeSecrets: false,
      schedule: { enabled: true, interval: 'daily', retention: 5 },
    })

    const failManual = retryScheduler.runBackup({ trigger: 'manual' })
    const failScheduled = retryScheduler.runBackup({ trigger: 'scheduled' })
    await assert.rejects(() => failManual, /simulated transient network error/i)
    await assert.rejects(() => failScheduled, /simulated transient network error/i)

    const nextRun = retryScheduler.status().scheduler.nextRunAt
    assert.ok(typeof nextRun === 'number', 'retry timer must be armed')
    assert.equal(nextRun - nowMs, 120_000, 'scheduled backup must enter retry backoff instead of jumping to next daily anchor')
    await retryScheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
    rmSync(dest, { recursive: true, force: true })
  }
})

test('createLocalTarget upload and uploadFile clean up temporary .tmp files on failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-local-tmp-cleanup-'))
  const srcDir = mkdtempSync(join(tmpdir(), 'ds-bot-local-tmp-src-'))
  try {
    const target = createLocalTarget({ dir })
    const filename = 'ds-bot-2026-01-15-000000.zip'
    // Pre-create a non-empty directory at `dest` so replaceFile(temp, dest) fails.
    mkdirSync(join(dir, filename), { recursive: true })
    writeFileSync(join(dir, filename, 'blocker'), 'x')

    await assert.rejects(() => target.upload(filename, Buffer.from('payload')))
    assert.deepEqual(
      readdirSync(dir).filter(name => name.endsWith('.tmp')),
      [],
      'upload() must remove orphaned .tmp file on failure',
    )

    const srcFile = join(srcDir, 'archive.zip')
    writeFileSync(srcFile, 'payload-file')
    await assert.rejects(() => target.uploadFile(filename, srcFile))
    assert.deepEqual(
      readdirSync(dir).filter(name => name.endsWith('.tmp')),
      [],
      'uploadFile() must remove orphaned .tmp file on failure',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
    rmSync(srcDir, { recursive: true, force: true })
  }
})

test('assertNoPrivacyOverlaps protects private Bot extraDirs against non-private Bots, rooms, and other private Bots', async () => {
  const localState = {
    version: 1,
    bots: {
      'priv-a': {
        id: 'priv-a',
        name: 'Private A',
        private: true,
        workDir: '/safe/a',
        extraDirs: ['/shared/private-extra'],
      },
    },
    rooms: {},
  }

  // 1. Non-private Bot overlapping private Bot extraDirs (merge)
  assert.throws(
    () => mergeStates(localState, {
      version: 1,
      bots: {
        'pub-b': { id: 'pub-b', name: 'Public B', workDir: '/shared/private-extra/sub' },
      },
      rooms: {},
    }),
    /Privacy conflict/i,
  )

  // 2. Group room overlapping private Bot extraDirs (merge)
  assert.throws(
    () => mergeStates(localState, {
      version: 1,
      bots: {},
      rooms: {
        'room-r': { id: 'room-r', name: 'Room R', workDir: '/safe/room', extraDirs: ['/shared/private-extra/nested'] },
      },
    }),
    /Privacy conflict/i,
  )

  // 3. Another private Bot whose extraDirs overlap private Bot A's extraDirs (replace restore)
  const dstRoot = mkdtempSync(join(tmpdir(), 'ds-bot-priv-extradirs-'))
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(dstHome, { recursive: true })
    const badArchive = createZipBuffer([
      {
        name: 'manifest.json',
        data: JSON.stringify({
          version: 1,
          format: 'ds-bot-backup-v1',
          includesSessions: false,
          includesSecrets: false,
          encryptionScope: 'none',
          entries: [],
        }),
      },
      {
        name: 'bot-home/state.json',
        data: JSON.stringify({
          version: 1,
          bots: {
            'priv-a': { id: 'priv-a', name: 'Private A', private: true, workDir: '/safe/a', extraDirs: ['/shared/private-extra'] },
            'priv-c': { id: 'priv-c', name: 'Private C', private: true, workDir: '/safe/c', extraDirs: ['/shared/private-extra/sub'] },
          },
          rooms: {},
        }),
      },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: badArchive, home: dstHome, dshHome: dstRoot, mode: 'replace' }),
      /Privacy conflict/i,
    )
  } finally {
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('replace restore rollback removes newly moved dsh-home/sessions when no prior sessions dir existed', async () => {
  const srcRoot = mkdtempSync(join(tmpdir(), 'ds-bot-rb-nosess-src-'))
  const dstRoot = mkdtempSync(join(tmpdir(), 'ds-bot-rb-nosess-dst-'))
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-new': { id: 'bot-new', name: 'New Bot' } },
      rooms: {},
    }))
    const sessDir = join(srcRoot, 'sessions', '_no-cwd', 'sess-new-1')
    mkdirSync(sessDir, { recursive: true })
    writeFileSync(
      join(sessDir, 'session.v4.jsonl'),
      `${JSON.stringify({ type: 'session', version: 4, id: 'sess-new-1', createdAt: 1736931600000 })}\n`,
    )
    mkdirSync(join(srcRoot, 'attachments'), { recursive: true })
    writeFileSync(join(srcRoot, 'attachments', 'doc.txt'), 'hello attachment')

    const backup = await createBackupArchive({
      home: srcHome,
      dshHome: srcRoot,
      includeSessions: true,
      skipDeferralCheck: true,
    })

    // Destination has an existing bot-home, NO sessions/ directory, and a regular file at
    // dshHome/attachments so committing dsh-home/attachments/ fails after sessions/ is moved.
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-orig': { id: 'bot-orig', name: 'Original Bot' } },
      rooms: {},
    }))
    writeFileSync(join(dstRoot, 'attachments'), 'blocker-file-not-a-dir')

    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: backup.buffer, home: dstHome, dshHome: dstRoot, mode: 'replace' }),
    )

    assert.equal(existsSync(join(dstRoot, 'sessions')), false, 'newly moved dsh-home/sessions must be removed on rollback')
    const restoredState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.ok(restoredState.bots['bot-orig'], 'pre-restore bot-home/state.json must be rolled back')
    assert.equal(restoredState.bots['bot-new'], undefined)
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('secrets withSecretsWriteLock uses AsyncLocalStorage so concurrent reloadSecretsFromDisk serializes behind mutate()', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-als-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {}, revision: 1 }))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [{ name: 'INITIAL_KEY', value: 'initial-val-123' }],
  }))

  const ctx = fakeContext()
  t.after(async () => { await ctx.dispose() })
  t.after(() => { rmSync(home, { recursive: true, force: true }) })
  const rt = createRuntime(ctx, { home })
  installStore(rt)
  installSecrets(rt)
  await rt.ready

  const events = []
  let releaseBarrier
  const barrier = new Promise((resolve) => { releaseBarrier = resolve })
  let enteredLock
  const lockEntered = new Promise((resolve) => { enteredLock = resolve })

  const lockPromise = rt.withSecretsWriteLock(async () => {
    events.push('lock:start')
    enteredLock()
    await barrier
    // Nested reload inside the same async context must NOT deadlock.
    await rt.reloadSecretsFromDisk()
    events.push('lock:nested-reload-done')
    events.push('lock:end')
  })

  await lockEntered
  // Unrelated concurrent caller must wait for withSecretsWriteLock to complete.
  const concurrentReload = rt.reloadSecretsFromDisk().then(() => {
    events.push('concurrent-reload:done')
  })

  await new Promise(r => setTimeout(r, 30))
  assert.deepEqual(events, ['lock:start'], 'concurrent reloadSecretsFromDisk must not bypass mutate() while withSecretsWriteLock is active')

  releaseBarrier()
  await Promise.all([lockPromise, concurrentReload])
  assert.deepEqual(events, ['lock:start', 'lock:nested-reload-done', 'lock:end', 'concurrent-reload:done'])
})

test('restoreBackupArchive validates manifest secrets metadata and warns on replace plaintext downgrade', async () => {
  const dstRoot = mkdtempSync(join(tmpdir(), 'ds-bot-secrets-manifest-'))
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(dstHome, { recursive: true })
    const encryptedLocal = encryptSecrets({ version: 1, secrets: [{ name: 'LOCAL_KEY', value: 'local-secret-123' }] }, 'local-vault-passphrase')
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(dstHome, 'secrets.json'), JSON.stringify(encryptedLocal, null, 2))

    const plainSecrets = JSON.stringify({ version: 1, secrets: [{ name: 'PLAIN_KEY', value: 'plain-val-123' }] })
    const minimalState = JSON.stringify({ version: 1, bots: { 'b1': { id: 'b1', name: 'B1' } }, rooms: {} })

    // 1. Archive with includesSecrets: false but containing bot-home/secrets.json -> rejected
    const spoofedExcluded = createZipBuffer([
      {
        name: 'manifest.json',
        data: JSON.stringify({ version: 1, format: 'ds-bot-backup-v1', includesSecrets: false, encryptionScope: 'none', entries: [] }),
      },
      { name: 'bot-home/state.json', data: minimalState },
      { name: 'bot-home/secrets.json', data: plainSecrets },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: spoofedExcluded, home: dstHome, dshHome: dstRoot, mode: 'replace' }),
      /includesSecrets is not true/i,
    )

    // 2. Archive with encryptionScope: 'secrets-only' but plaintext secrets.json -> rejected
    const spoofedScope = createZipBuffer([
      {
        name: 'manifest.json',
        data: JSON.stringify({ version: 1, format: 'ds-bot-backup-v1', includesSecrets: true, encryptionScope: 'secrets-only', entries: [] }),
      },
      { name: 'bot-home/state.json', data: minimalState },
      { name: 'bot-home/secrets.json', data: plainSecrets },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: spoofedScope, home: dstHome, dshHome: dstRoot, mode: 'replace' }),
      /plaintext while manifest\.encryptionScope is "secrets-only"/i,
    )

    // 3. Archive with includesSecrets: true, encryptionScope: 'none', plaintext secrets.json on replace over encrypted local vault -> warns
    const plainReplaceArchive = createZipBuffer([
      {
        name: 'manifest.json',
        data: JSON.stringify({ version: 1, format: 'ds-bot-backup-v1', includesSecrets: true, encryptionScope: 'none', entries: [] }),
      },
      { name: 'bot-home/state.json', data: minimalState },
      { name: 'bot-home/secrets.json', data: plainSecrets },
    ])
    const res = await restoreBackupArchive({ archiveBuffer: plainReplaceArchive, home: dstHome, dshHome: dstRoot, mode: 'replace' })
    assert.equal(res.ok, true)
    assert.ok(
      res.report.warnings.some(w => /Plaintext secrets\.json.*replaced an encrypted local secrets\.json/i.test(w)),
      `expected plaintext downgrade warning, got: ${JSON.stringify(res.report.warnings)}`,
    )
  } finally {
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('WebDAV and S3 XML entity decoding avoids double-unescaping and out-of-range RangeError', async () => {
  const davXml = `<?xml version="1.0" encoding="utf-8"?>
<d:multistatus xmlns:d="DAV:">
  <d:response>
    <d:href>/backups/ds-bot-2026-01-15-000000-&#x26;lt;-&#x110000;.zip</d:href>
    <d:propstat><d:prop>
      <d:getcontentlength>123</d:getcontentlength>
      <d:getlastmodified>Thu, 15 Jan 2026 00:00:00 GMT</d:getlastmodified>
    </d:prop></d:propstat>
  </d:response>
</d:multistatus>`
  const dav = createWebdavTarget({
    url: 'https://dav.example.test/backups',
    username: 'u',
    password: 'p',
    fetchImpl: async () => new Response(davXml, { status: 207 }),
  })
  const davList = await dav.list()
  assert.equal(davList.length, 1)
  assert.equal(davList[0].name, 'ds-bot-2026-01-15-000000-&lt;-&#x110000;.zip')

  const s3Xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>false</IsTruncated>
  <Contents>
    <Key>backups/ds-bot-2026-01-15-000000-&#x26;lt;-&#x110000;.zip</Key>
    <Size>456</Size>
    <LastModified>2026-01-15T00:00:00.000Z</LastModified>
  </Contents>
</ListBucketResult>`
  const s3 = createS3Target({
    endpoint: 'https://s3.example.test',
    bucket: 'my-bucket',
    prefix: 'backups',
    region: 'us-east-1',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    fetchImpl: async () => new Response(s3Xml, { status: 200 }),
  })
  const s3List = await s3.list()
  assert.equal(s3List.length, 1)
  assert.equal(s3List[0].name, 'ds-bot-2026-01-15-000000-&lt;-&#x110000;.zip')
})

test('mergeStates preserves exchangeTurns, contextParts, closedCards, and closedCardSeqs for newly merged Bots and rooms', () => {
  const local = {
    version: 1,
    workspaceId: 'local-ws',
    mainBotIds: ['bot-local'],
    bots: {
      'bot-local': { id: 'bot-local', name: 'Local', sessionId: 'sess-local' },
      'bot-priv': { id: 'bot-priv', name: 'Private', private: true, workDir: '/tmp/ds-bot-priv-merge-test', sessionId: 'sess-priv' },
    },
    rooms: {},
    exchangeTurns: {
      'sess-local': [1],
      'sess-collide': [99],
    },
    contextParts: {
      'sess-local': { gen: 1 },
      'sess-collide': { gen: 99 },
    },
    closedCards: {
      'sess-local': { c1: 'ok' },
    },
    closedCardSeqs: {
      'sess-local': { 'c1@1': 'ok' },
    },
  }
  const incoming = {
    version: 1,
    bots: {
      'bot-local': { id: 'bot-local', name: 'IncomingLocal', sessionId: 'sess-skipped' },
      'bot-new': {
        id: 'bot-new',
        name: 'Merged',
        sessionId: 'sess-new',
        segments: [{ sessionId: 'sess-new-seg' }, { sessionId: 'sess-collide' }],
        tasks: [{ id: 't1', sessionId: 'sess-task', segments: [{ sessionId: 'sess-task-seg' }] }],
      },
    },
    rooms: {
      'room-new': {
        id: 'room-new',
        name: 'NewRoom',
        sessionId: 'sess-room',
        members: ['bot-new', 'bot-priv'],
        parts: [{ sessionId: 'sess-room-part' }],
        sessions: { 'bot-new': 'sess-room-bot', 'bot-priv': 'sess-room-priv' },
        segments: { 'bot-new': [{ sessionId: 'sess-room-bot-seg' }], 'bot-priv': [{ sessionId: 'sess-room-priv-seg' }] },
      },
    },
    exchangeTurns: {
      'sess-new': [2, 4],
      'sess-new-seg': [7],
      'sess-task': [3],
      'sess-task-seg': [5],
      'sess-room': [6],
      'sess-room-part': [8],
      'sess-room-bot': [9],
      'sess-room-bot-seg': [10],
      'sess-collide': [123],
      'sess-skipped': [55],
      'sess-room-priv': [66],
      'sess-room-priv-seg': [67],
    },
    contextParts: {
      'sess-new': { gen: 2 },
      'sess-collide': { gen: 123 },
      'sess-skipped': { gen: 55 },
    },
    closedCards: {
      'sess-new': { cardA: 'answered' },
      'sess-skipped': { cardSkip: 'nope' },
    },
    closedCardSeqs: {
      'sess-new': { 'cardA@12': 'answered' },
      'sess-skipped': { 'cardSkip@1': 'nope' },
    },
  }

  const { state: merged } = mergeStates(local, incoming)

  assert.deepEqual(merged.exchangeTurns['sess-local'], [1])
  assert.deepEqual(merged.exchangeTurns['sess-new'], [2, 4])
  assert.deepEqual(merged.exchangeTurns['sess-new-seg'], [7])
  assert.deepEqual(merged.exchangeTurns['sess-task'], [3])
  assert.deepEqual(merged.exchangeTurns['sess-task-seg'], [5])
  assert.deepEqual(merged.exchangeTurns['sess-room'], [6])
  assert.deepEqual(merged.exchangeTurns['sess-room-part'], [8])
  assert.deepEqual(merged.exchangeTurns['sess-room-bot'], [9])
  assert.deepEqual(merged.exchangeTurns['sess-room-bot-seg'], [10])
  // Colliding local key must be preserved, not overwritten:
  assert.deepEqual(merged.exchangeTurns['sess-collide'], [99])
  // Skipped bot & pruned private-bot room sessions must not be copied:
  assert.equal(Object.hasOwn(merged.exchangeTurns, 'sess-skipped'), false)
  assert.equal(Object.hasOwn(merged.exchangeTurns, 'sess-room-priv'), false)
  assert.equal(Object.hasOwn(merged.exchangeTurns, 'sess-room-priv-seg'), false)

  assert.deepEqual(merged.contextParts['sess-new'], { gen: 2 })
  assert.deepEqual(merged.contextParts['sess-collide'], { gen: 99 })
  assert.equal(Object.hasOwn(merged.contextParts, 'sess-skipped'), false)

  assert.deepEqual(merged.closedCards['sess-new'], { cardA: 'answered' })
  assert.equal(Object.hasOwn(merged.closedCards, 'sess-skipped'), false)

  assert.deepEqual(merged.closedCardSeqs['sess-new'], { 'cardA@12': 'answered' })
  assert.equal(Object.hasOwn(merged.closedCardSeqs, 'sess-skipped'), false)
})

test('testConnection does not leak stored WebDAV password or S3 keys when overriding to a different origin', async () => {
  const home = makeTempHome()
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const seenAuthHeaders = []
    const fetchImpl = async (url, init) => {
      seenAuthHeaders.push({ url: String(url), auth: init?.headers?.Authorization ?? init?.headers?.authorization ?? null })
      return new Response('', { status: 207 })
    }
    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({
        webdavPassword: 'super-secret-dav-pass',
        s3AccessKey: 'AKIA_SAVED',
        s3SecretKey: 'SECRET_SAVED',
      }),
      writeSecret: () => {},
      fetchImpl,
    })
    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav-a.example/backups', username: 'alice' },
      s3: { endpoint: 'https://s3-a.example', bucket: 'bkt', region: 'us-east-1' },
    })

    // 1. Same origin override (different path): stored password IS reused.
    seenAuthHeaders.length = 0
    await scheduler.testConnection({ target: 'webdav', webdav: { url: 'https://dav-a.example/other' } })
    assert.equal(seenAuthHeaders.length, 1)
    assert.equal(
      seenAuthHeaders[0].auth,
      `Basic ${Buffer.from('alice:super-secret-dav-pass').toString('base64')}`,
    )

    // 2. Different origin override without webdavPassword: stored password MUST NOT be sent.
    seenAuthHeaders.length = 0
    await scheduler.testConnection({ target: 'webdav', webdav: { url: 'https://dav-b.example/backups' } })
    assert.equal(seenAuthHeaders.length, 1)
    assert.notEqual(
      seenAuthHeaders[0].auth,
      `Basic ${Buffer.from('alice:super-secret-dav-pass').toString('base64')}`,
    )
    assert.equal(
      seenAuthHeaders[0].auth,
      `Basic ${Buffer.from('alice:').toString('base64')}`,
    )

    // 3. Different origin override WITH explicit webdavPassword: uses explicit password.
    seenAuthHeaders.length = 0
    await scheduler.testConnection({
      target: 'webdav',
      webdav: { url: 'https://dav-b.example/backups' },
      webdavPassword: 'new-host-password',
    })
    assert.equal(
      seenAuthHeaders[0].auth,
      `Basic ${Buffer.from('alice:new-host-password').toString('base64')}`,
    )

    // 4. Different S3 endpoint origin without explicit keys: stored S3 keys MUST NOT be reused.
    await assert.rejects(
      () => scheduler.testConnection({ target: 's3', s3: { endpoint: 'https://s3-b.example', bucket: 'bkt' } }),
      /S3 access key and secret key are required/i,
    )

    await scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('backup-restore endpoint rejects unknown restore mode values instead of coercing to merge', async () => {
  const home = makeTempHome()
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const archive = await createBackupArchive({ home, includeSessions: false })
    const rt = {
      ctx: fakeContext(),
      home,
      dshHome: join(home, 'dsh'),
      state: { version: 1, bots: {}, rooms: {} },
      readOnly: () => undefined,
      secretEndpoint: () => ({ secrets: [] }),
    }
    installBackupScheduler(rt)
    try {
      for (const badMode of ['overwrite', 'replce', '']) {
        await assert.rejects(
          () => rt.backupEndpoint('backup-restore', {
            archiveBase64: archive.buffer.toString('base64'),
            mode: badMode,
          }),
          /Invalid restore mode/i,
        )
      }
    } finally {
      await rt.backupScheduler.dispose()
    }
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('createS3Target.list throws an explicit error when listing remains truncated after 100 pages', async () => {
  let pageCalls = 0
  const s3 = createS3Target({
    endpoint: 'https://s3.example.test',
    bucket: 'my-bucket',
    prefix: 'backups',
    region: 'us-east-1',
    accessKeyId: 'ak',
    secretAccessKey: 'sk',
    fetchImpl: async () => {
      pageCalls += 1
      const xml = `<?xml version="1.0" encoding="UTF-8"?>
<ListBucketResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">
  <IsTruncated>true</IsTruncated>
  <NextContinuationToken>tok-${pageCalls}</NextContinuationToken>
  <Contents>
    <Key>backups/ds-bot-2026-01-15-000000-${String(pageCalls).padStart(4, '0')}.zip</Key>
    <Size>128</Size>
    <LastModified>2026-01-15T00:00:00.000Z</LastModified>
  </Contents>
</ListBucketResult>`
      return new Response(xml, { status: 200 })
    },
  })
  await assert.rejects(
    () => s3.list(),
    /S3 list truncated after 100 pages/i,
  )
  assert.equal(pageCalls, 100)
})

test('needsLocalZip64Header promotes near-4GiB deflated files to Zip64 local header version', () => {
  const UINT32_MAX = 0xffffffff
  const METHOD_STORE = 0
  const METHOD_DEFLATE = 8
  assert.equal(needsLocalZip64Header(1024, METHOD_DEFLATE), false)
  assert.equal(needsLocalZip64Header(UINT32_MAX - 2 * 1024 * 1024, METHOD_DEFLATE), false)
  // Within DEFLATE expansion margin of UINT32_MAX -> must advertise Zip64 (versionNeeded = 45)
  assert.equal(needsLocalZip64Header(UINT32_MAX - 1024, METHOD_DEFLATE), true)
  assert.equal(needsLocalZip64Header(UINT32_MAX - 512 * 1024, METHOD_DEFLATE), true)
  // Stored files cannot expand, so below UINT32_MAX does not need Zip64
  assert.equal(needsLocalZip64Header(UINT32_MAX - 1024, METHOD_STORE), false)
  assert.equal(needsLocalZip64Header(UINT32_MAX, METHOD_STORE), true)
})

test('saveConfig clears saved WebDAV/S3 credentials on origin change and preserves them on same-origin edits', async () => {
  const home = makeTempHome()
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const vault = new Map([
      [BACKUP_SECRET_NAMES.webdavPassword, 'provider-a-pass'],
      [BACKUP_SECRET_NAMES.s3AccessKey, 'AKIA_PROVIDER_A'],
      [BACKUP_SECRET_NAMES.s3SecretKey, 'SECRET_PROVIDER_A'],
    ])
    const seenAuthHeaders = []
    let failDeleteSecret = false
    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({
        webdavPassword: vault.get(BACKUP_SECRET_NAMES.webdavPassword) ?? '',
        s3AccessKey: vault.get(BACKUP_SECRET_NAMES.s3AccessKey) ?? '',
        s3SecretKey: vault.get(BACKUP_SECRET_NAMES.s3SecretKey) ?? '',
      }),
      writeSecret: async (name, value) => {
        vault.set(name, value)
      },
      deleteSecret: async (name) => {
        vault.delete(name)
        if (failDeleteSecret && name === BACKUP_SECRET_NAMES.s3SecretKey) {
          failDeleteSecret = false
          throw Object.assign(new Error('simulated delete failure'), { code: 'ELOCKLOST' })
        }
      },
      fetchImpl: async (url, init) => {
        seenAuthHeaders.push({ url: String(url), auth: init?.headers?.Authorization ?? init?.headers?.authorization ?? null })
        return new Response('', { status: 207 })
      },
    })

    // Seed initial config with explicit credentials on provider A.
    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.provider-a.example/ds-bot', username: 'alice' },
      webdavPassword: 'provider-a-pass',
      s3: { endpoint: 'https://s3.provider-a.example', bucket: 'bkt', region: 'us-east-1' },
      s3AccessKey: 'AKIA_PROVIDER_A',
      s3SecretKey: 'SECRET_PROVIDER_A',
    })
    assert.equal(vault.get(BACKUP_SECRET_NAMES.webdavPassword), 'provider-a-pass')
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3AccessKey), 'AKIA_PROVIDER_A')
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3SecretKey), 'SECRET_PROVIDER_A')

    // 1. Same-origin path change preserves saved WebDAV password.
    await scheduler.saveConfig({
      webdav: { url: 'https://dav.provider-a.example/ds-bot-v2' },
    })
    assert.equal(vault.get(BACKUP_SECRET_NAMES.webdavPassword), 'provider-a-pass')

    // 2. Origin change without new password deletes saved WebDAV password and prevents leaking it in testConnection.
    const afterWebdavOriginChange = await scheduler.saveConfig({
      webdav: { url: 'https://dav.provider-b.example/ds-bot' },
    })
    assert.equal(vault.has(BACKUP_SECRET_NAMES.webdavPassword), false)
    assert.equal(afterWebdavOriginChange.credentials.hasWebdavPassword, false)
    seenAuthHeaders.length = 0
    await scheduler.testConnection({ target: 'webdav', webdav: { url: 'https://dav.provider-b.example/ds-bot' } })
    assert.equal(seenAuthHeaders.length, 1)
    assert.equal(seenAuthHeaders[0].auth, `Basic ${Buffer.from('alice:').toString('base64')}`)

    // 3. Origin change WITH explicit replacement password writes the new password.
    await scheduler.saveConfig({
      webdav: { url: 'https://dav.provider-c.example/ds-bot' },
      webdavPassword: 'provider-c-pass',
    })
    assert.equal(vault.get(BACKUP_SECRET_NAMES.webdavPassword), 'provider-c-pass')

    // 4. Failed S3 origin change rolls back deleted S3 keys.
    failDeleteSecret = true
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { endpoint: 'https://s3.provider-b.example' } }),
      /simulated delete failure/,
    )
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3AccessKey), 'AKIA_PROVIDER_A')
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3SecretKey), 'SECRET_PROVIDER_A')

    // 5. Successful S3 origin change without new keys deletes both saved S3 keys.
    const afterS3OriginChange = await scheduler.saveConfig({
      s3: { endpoint: 'https://s3.provider-b.example' },
    })
    assert.equal(vault.has(BACKUP_SECRET_NAMES.s3AccessKey), false)
    assert.equal(vault.has(BACKUP_SECRET_NAMES.s3SecretKey), false)
    assert.equal(afterS3OriginChange.credentials.hasS3AccessKey, false)
    assert.equal(afterS3OriginChange.credentials.hasS3SecretKey, false)

    await scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('createBackupArchive skips and restoreBackupArchive rejects .sqlite-journal sidecar files in portable directories', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(join(srcHome, 'plugin-data'), { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(srcHome, 'plugin-data', 'keep.json'), '{"ok":true}')
    writeFileSync(join(srcHome, 'plugin-data', 'cache.sqlite'), 'db')
    writeFileSync(join(srcHome, 'plugin-data', 'cache.sqlite-wal'), 'wal')
    writeFileSync(join(srcHome, 'plugin-data', 'cache.sqlite-shm'), 'shm')
    writeFileSync(join(srcHome, 'plugin-data', 'cache.sqlite-journal'), 'journal')

    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })
    const entryPaths = backup.manifest.entries.map(e => e.path)
    assert.ok(entryPaths.includes('bot-home/plugin-data/keep.json'))
    assert.equal(entryPaths.some(p => p.includes('cache.sqlite')), false, 'sqlite and all sidecars including -journal must be excluded')

    // Crafted archive containing a .sqlite-journal file must be rejected on restore.
    const manifest = { version: 1, format: 'ds-bot-backup-v1', createdAt: new Date().toISOString(), entries: [] }
    const badZip = createZipBuffer([
      { name: 'manifest.json', data: Buffer.from(JSON.stringify(manifest)) },
      { name: 'bot-home/state.json', data: Buffer.from(JSON.stringify({ version: 1, bots: {}, rooms: {} })) },
      { name: 'bot-home/plugin-data/stale.sqlite-journal', data: Buffer.from('stale-journal') },
    ])
    mkdirSync(dstHome, { recursive: true })
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: badZip, home: dstHome, dshHome: dstRoot, mode: 'merge' }),
      /Disallowed bot-home entry in backup archive: bot-home\/plugin-data\/stale\.sqlite-journal/i,
    )
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('mergeStates preserves session metadata for task.inheritedSegments', () => {
  const local = {
    version: 1,
    bots: { 'bot-local': { id: 'bot-local', name: 'Local', sessionId: 'sess-local' } },
    rooms: {},
    exchangeTurns: { 'sess-local': [1] },
    contextParts: {},
    closedCards: {},
    closedCardSeqs: {},
  }
  const incoming = {
    version: 1,
    bots: {
      'bot-task': {
        id: 'bot-task',
        name: 'TaskBot',
        sessionId: 'sess-bot',
        tasks: [
          {
            id: 'task-1',
            sessionId: 'sess-task-cur',
            inheritedSegments: [{ sessionId: 'sess-task-inherited' }],
            segments: [{ sessionId: 'sess-task-seg' }],
          },
        ],
      },
    },
    rooms: {},
    exchangeTurns: {
      'sess-task-inherited': [11, 12],
      'sess-task-seg': [13],
    },
    contextParts: {
      'sess-task-inherited': { gen: 4 },
    },
    closedCards: {
      'sess-task-inherited': { cardInherited: 'closed' },
    },
    closedCardSeqs: {
      'sess-task-inherited': { 'cardInherited@5': 'closed' },
    },
  }

  const { state: merged } = mergeStates(local, incoming)
  assert.deepEqual(merged.exchangeTurns['sess-task-inherited'], [11, 12])
  assert.deepEqual(merged.exchangeTurns['sess-task-seg'], [13])
  assert.deepEqual(merged.contextParts['sess-task-inherited'], { gen: 4 })
  assert.deepEqual(merged.closedCards['sess-task-inherited'], { cardInherited: 'closed' })
  assert.deepEqual(merged.closedCardSeqs['sess-task-inherited'], { 'cardInherited@5': 'closed' })
})

test('saveConfig fails closed on WebDAV/S3 origin change when secrets vault is locked', async () => {
  const home = makeTempHome()
  try {
    let locked = false
    const secretStore = new Map()
    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => (locked ? {} : {
        webdavPassword: secretStore.get(BACKUP_SECRET_NAMES.webdavPassword) ?? '',
        s3AccessKey: secretStore.get(BACKUP_SECRET_NAMES.s3AccessKey) ?? '',
        s3SecretKey: secretStore.get(BACKUP_SECRET_NAMES.s3SecretKey) ?? '',
      }),
      writeSecret: async (name, value) => {
        if (locked) throw new Error('The secrets store is locked.')
        secretStore.set(name, value)
      },
      deleteSecret: async (name) => {
        if (locked) throw new Error('The secrets store is locked.')
        secretStore.delete(name)
      },
      isSecretsLocked: () => locked,
    })

    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav.provider-a.example/ds-bot', username: 'alice' },
      webdavPassword: 'secret-a',
      s3: { endpoint: 'https://s3.provider-a.example', bucket: 'b', region: 'us-east-1' },
      s3AccessKey: 'ak-a',
      s3SecretKey: 'sk-a',
    })

    // Lock the vault (in-memory secrets cleared, secretValue returns undefined).
    locked = true

    // Changing WebDAV origin without new credentials must fail closed and NOT persist origin B.
    await assert.rejects(
      () => scheduler.saveConfig({ webdav: { url: 'https://dav.provider-b.example/ds-bot' } }),
      err => err?.code === 'bot/secrets-locked' && /WebDAV.*locked/i.test(err.message),
    )
    assert.equal(scheduler.status().config.webdav.url, 'https://dav.provider-a.example/ds-bot')
    assert.equal(JSON.parse(readFileSync(join(home, 'backup-config.json'), 'utf8')).webdav.url, 'https://dav.provider-a.example/ds-bot')

    // Changing S3 origin without both new credentials must also fail closed.
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { endpoint: 'https://s3.provider-b.example' } }),
      err => err?.code === 'bot/secrets-locked' && /S3.*locked/i.test(err.message),
    )
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { endpoint: 'https://s3.provider-b.example' }, s3AccessKey: 'ak-b' }),
      err => err?.code === 'bot/secrets-locked',
    )
    assert.equal(scheduler.status().config.s3.endpoint, 'https://s3.provider-a.example')

    // Same-origin path edit or non-origin schedule toggle must still succeed while locked.
    const sameOrigin = await scheduler.saveConfig({
      webdav: { url: 'https://dav.provider-a.example/ds-bot-v2' },
      schedule: { enabled: false },
    })
    assert.equal(sameOrigin.config.webdav.url, 'https://dav.provider-a.example/ds-bot-v2')

    // Explicit credential deletion while locked must also fail closed via install(rt) deleteSecret.
    const rt = {
      home,
      dshHome: dirname(home),
      ctx: { effect: () => {} },
      state: { bots: {}, rooms: {} },
      load: async () => {},
      loadSecrets: async () => {},
      secretValue: () => undefined,
      secretStoreStatus: () => ({ mode: 'encrypted', locked: true, source: null }),
      secretEndpoint: async (ep) => {
        throw new Error(`Locked vault rejected ${ep}`)
      },
      readOnly: () => undefined,
      homeLockToken: () => 'tok-1',
    }
    installBackupScheduler(rt)
    await assert.rejects(
      () => rt.backupEndpoint('backup-config', { webdav: { url: 'https://dav.provider-c.example/ds-bot' } }),
      err => err?.code === 'bot/secrets-locked',
    )
    await assert.rejects(
      () => rt.backupEndpoint('backup-config', { webdavPassword: null }),
      /Locked vault rejected secret-delete/i,
    )
    await rt.backupScheduler.dispose()
    await scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('createBackupArchive and restoreBackupArchive handle recoverable tail truncation consistently and mark fatal session corruption unverified', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(srcHome, { recursive: true })
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))

    const headerLine = id => `${JSON.stringify({ type: 'session', version: 4, id, createdAt: 1736931600000 })}\n`
    const validEventLine = `${JSON.stringify({
      seq: 0,
      type: 'user/message',
      time: 1736931600001,
      data: { content: [{ type: 'text', text: 'hello' }] },
    })}\n`

    // 1. Recoverable JSONL tail truncation + recoverable Zstd tail truncation (>=1 complete event):
    // both createBackupArchive and restoreBackupArchive tolerate with warnings and stay verified/restorable.
    const plainDir = join(srcRoot, 'sessions', '_no-cwd', 'sess-jsonl-tail')
    mkdirSync(plainDir, { recursive: true })
    writeFileSync(join(plainDir, 'session.v4.jsonl'), `${headerLine('sess-jsonl-tail')}${validEventLine}{"seq":1,"type":"partial`)

    const zstdDir = join(srcRoot, 'sessions', '_no-cwd', 'sess-zstd-tail')
    mkdirSync(zstdDir, { recursive: true })
    const f0 = zstdCompressSync(Buffer.from(headerLine('sess-zstd-tail'), 'utf8'))
    const f1 = zstdCompressSync(Buffer.from(validEventLine, 'utf8'))
    const f2 = zstdCompressSync(Buffer.from(validEventLine, 'utf8'))
    writeFileSync(
      join(zstdDir, 'session.v4.jsonl.zstd'),
      Buffer.concat([f0, f1, f2.subarray(0, Math.max(1, f2.length - 5))]),
    )

    const recoverableBackup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })
    assert.equal(recoverableBackup.verified, true, 'recoverable tail truncation must remain verified and restorable')
    assert.ok(Array.isArray(recoverableBackup.warnings) && recoverableBackup.warnings.length >= 2)
    assert.ok(recoverableBackup.warnings.some(w => /jsonl-tail-truncated/i.test(w)))
    assert.ok(recoverableBackup.warnings.some(w => /zstd-tail-corrupt/i.test(w)))

    const restored = await restoreBackupArchive({
      home: dstHome,
      dshHome: dstRoot,
      archiveBuffer: recoverableBackup.buffer,
      mode: 'merge',
    })
    assert.equal(restored.ok, true)
    assert.equal(existsSync(join(dstRoot, 'sessions', '_no-cwd', 'sess-jsonl-tail', 'session.v4.jsonl')), true)
    assert.equal(existsSync(join(dstRoot, 'sessions', '_no-cwd', 'sess-zstd-tail', 'session.v4.jsonl.zstd')), true)
    assert.ok(restored.warnings.some(w => /jsonl-tail-truncated/i.test(w)))
    assert.ok(restored.warnings.some(w => /zstd-tail-corrupt/i.test(w)))

    // 2. Fatal session log corruption (unrestorable): createBackupArchive must mark verified: false.
    const fatalDir = join(srcRoot, 'sessions', '_no-cwd', 'sess-fatal')
    mkdirSync(fatalDir, { recursive: true })
    writeFileSync(join(fatalDir, 'session.v4.jsonl'), `${headerLine('sess-fatal')}{not-valid-json\n${validEventLine}`)

    const fatalBackup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })
    assert.equal(fatalBackup.verified, false, 'backup containing a fatally corrupt session log must NOT be marked verified')
    assert.ok(Array.isArray(fatalBackup.warnings) && fatalBackup.warnings.some(w => /Invalid session log.*sess-fatal/i.test(w)))

    await assert.rejects(
      () => restoreBackupArchive({ home: dstHome, dshHome: dstRoot, archiveBuffer: fatalBackup.buffer, mode: 'merge' }),
      /Invalid session log.*sess-fatal/i,
    )
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('install(rt) propagates rt.homeLockToken so live backups recognize own state.lock after hostname change', async () => {
  const root = makeTempHome()
  const home = join(root, 'bot')
  const backupDir = join(root, 'backups')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    // Simulate a state.lock acquired before the OS hostname changed (host !== hostname()).
    const ownToken = 'live-lock-token-abc'
    writeFileSync(
      join(home, 'state.lock'),
      JSON.stringify({ pid: process.pid, host: 'renamed-previous-host.local', token: ownToken, since: Date.now() }),
    )

    const rt = {
      home,
      dshHome: root,
      ctx: { effect: () => {} },
      state: { bots: {}, rooms: {} },
      load: async () => {},
      loadSecrets: async () => {},
      secretValue: () => undefined,
      secretStoreStatus: () => ({ mode: 'plaintext', locked: false, source: null }),
      readOnly: () => undefined,
      homeLockToken: () => ownToken,
    }
    installBackupScheduler(rt)
    await rt.backupEndpoint('backup-config', { target: 'local', local: { dir: backupDir } })
    const result = await rt.backupEndpoint('backup-now', {})
    assert.equal(result.ok, true, 'backup-now must recognize own lock via homeLockToken even when hostname changed')
    assert.equal(result.deferred, false)
    await rt.backupScheduler.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('saveConfig rejects unparseable or non-http(s) WebDAV/S3 URLs before origin-change credential clearing', async () => {
  const home = makeTempHome()
  try {
    rmSync(join(home, 'state.lock'), { force: true })
    const deleted = []
    const vault = new Map()
    const scheduler = createBackupScheduler({
      home,
      readSecrets: () => ({
        webdavPassword: vault.get(BACKUP_SECRET_NAMES.webdavPassword) ?? '',
        s3AccessKey: vault.get(BACKUP_SECRET_NAMES.s3AccessKey) ?? '',
        s3SecretKey: vault.get(BACKUP_SECRET_NAMES.s3SecretKey) ?? '',
      }),
      writeSecret: async (name, val) => { vault.set(name, val) },
      deleteSecret: async (name) => { deleted.push(name); vault.delete(name) },
    })

    await scheduler.saveConfig({
      target: 'webdav',
      webdav: { url: 'https://dav-a.example/backups', username: 'alice' },
      webdavPassword: 'saved-dav-pass',
      s3: { endpoint: 'https://s3-a.example', bucket: 'bkt', region: 'us-east-1' },
      s3AccessKey: 'AKIA_SAVED',
      s3SecretKey: 'SECRET_SAVED',
    })
    assert.deepEqual(deleted, [])

    // Unparseable WebDAV URL must fail before effectivePatchVal and NOT clear saved password.
    await assert.rejects(
      () => scheduler.saveConfig({ webdav: { url: 'not a valid url' } }),
      /Invalid WebDAV server URL/i,
    )
    // Unsupported WebDAV protocol must also fail without clearing saved password.
    await assert.rejects(
      () => scheduler.saveConfig({ webdav: { url: 'ftp://dav-b.example/backups' } }),
      /must use http:\/\/ or https:\/\//i,
    )
    assert.equal(vault.get(BACKUP_SECRET_NAMES.webdavPassword), 'saved-dav-pass')
    assert.equal(scheduler.status().config.webdav.url, 'https://dav-a.example/backups')

    // Unparseable and non-http(s) S3 endpoint must fail without clearing saved S3 keys.
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { endpoint: 'https://[invalid-host' } }),
      /Invalid S3 endpoint URL/i,
    )
    await assert.rejects(
      () => scheduler.saveConfig({ s3: { endpoint: 'file:///tmp/bucket' } }),
      /must use http:\/\/ or https:\/\//i,
    )
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3AccessKey), 'AKIA_SAVED')
    assert.equal(vault.get(BACKUP_SECRET_NAMES.s3SecretKey), 'SECRET_SAVED')
    assert.equal(scheduler.status().config.s3.endpoint, 'https://s3-a.example')
    assert.deepEqual(deleted, [])

    await scheduler.dispose()
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('createS3Target listUrl encodes query parameters with RFC 3986 (%20, not +) in canonical SigV4 order', async () => {
  const seenRequests = []
  const s3 = createS3Target({
    endpoint: 'https://s3.example.test',
    bucket: 'my-bucket',
    prefix: "my backups/team (1)'s",
    region: 'us-east-1',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'SECRETEXAMPLE',
    fetchImpl: async (url, init) => {
      seenRequests.push({ url: String(url), headers: init?.headers ?? {} })
      if (seenRequests.length === 1) {
        return new Response('<ListBucketResult><IsTruncated>true</IsTruncated><NextContinuationToken>page 2+token</NextContinuationToken></ListBucketResult>', { status: 200 })
      }
      return new Response('<ListBucketResult><IsTruncated>false</IsTruncated></ListBucketResult>', { status: 200 })
    },
  })

  await s3.list()
  assert.equal(seenRequests.length, 2)
  const firstQuery = seenRequests[0].url.split('?')[1] ?? ''
  assert.equal(firstQuery.includes('+'), false, `wire query string must not encode spaces as '+': ${firstQuery}`)
  assert.equal(
    firstQuery,
    'delimiter=%2F&list-type=2&prefix=my%20backups%2Fteam%20%281%29%27s%2F',
    `expected canonical RFC 3986 query string on first page, got: ${firstQuery}`,
  )
  const secondQuery = seenRequests[1].url.split('?')[1] ?? ''
  assert.equal(
    secondQuery,
    'continuation-token=page%202%2Btoken&delimiter=%2F&list-type=2&prefix=my%20backups%2Fteam%20%281%29%27s%2F',
    `expected canonical RFC 3986 query string on paginated request, got: ${secondQuery}`,
  )
})

test('backup temp archive, local upload, and WebDAV/S3 downloadToFile enforce 0700/0600 POSIX permissions', async () => {
  if (process.platform === 'win32') return
  const root = makeTempHome()
  const home = join(root, 'bot')
  const localOutDir = join(root, 'local-backups')
  const dlDir = join(root, 'dl')
  let tempDirToClean = ''
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))

    const res = await createBackupArchive({
      home,
      dshHome: root,
      keepTempFile: true,
      skipDeferralCheck: true,
    })
    assert.ok(res.tempDir, 'keepTempFile should return private tempDir')
    tempDirToClean = res.tempDir
    assert.equal(dirname(res.archivePath), res.tempDir)
    assert.equal(statSync(res.tempDir).mode & 0o777, 0o700)
    assert.equal(statSync(res.archivePath).mode & 0o777, 0o600)

    const localTarget = createLocalTarget({ dir: localOutDir })
    const uploaded = await localTarget.uploadFile(res.filename, res.archivePath)
    assert.equal(statSync(uploaded.location).mode & 0o777, 0o600)

    const archiveBytes = readFileSync(res.archivePath)
    const dav = createWebdavTarget({
      url: 'https://dav.example.test/backups',
      username: 'u',
      password: 'p',
      fetchImpl: async () => new Response(archiveBytes, { status: 200 }),
    })
    const davDest = join(dlDir, 'dav.zip')
    await dav.downloadToFile(res.filename, davDest)
    assert.equal(statSync(davDest).mode & 0o777, 0o600)

    const s3 = createS3Target({
      endpoint: 'https://s3.example.test',
      bucket: 'b',
      prefix: 'p/',
      region: 'us-east-1',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
      fetchImpl: async () => new Response(archiveBytes, { status: 200 }),
    })
    const s3Dest = join(dlDir, 's3.zip')
    await s3.downloadToFile(res.filename, s3Dest)
    assert.equal(statSync(s3Dest).mode & 0o777, 0o600)
  } finally {
    if (tempDirToClean) rmSync(tempDirToClean, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test('readZipFile rejects archives whose central directory size exceeds maxCentralSize before allocating', async () => {
  const dir = makeTempHome()
  try {
    // 70 KiB payload + 22-byte EOCD claiming centralOffset = 0, centralSize = 70000, entryCount = 0.
    // With maxEntries = 1, maxCentralSize = max(64 KiB, 512) = 65536 bytes, so 70000 must be rejected.
    const fakeCentralSize = 70_000
    const buf = Buffer.alloc(fakeCentralSize + 22, 0)
    const eocdOffset = fakeCentralSize
    buf.writeUInt32LE(0x06054b50, eocdOffset)
    buf.writeUInt16LE(0, eocdOffset + 8)
    buf.writeUInt16LE(0, eocdOffset + 10)
    buf.writeUInt32LE(fakeCentralSize, eocdOffset + 12)
    buf.writeUInt32LE(0, eocdOffset + 16)
    buf.writeUInt16LE(0, eocdOffset + 20)
    const zipPath = join(dir, 'huge-cd.zip')
    writeFileSync(zipPath, buf)

    await assert.rejects(
      () => readZipFile(zipPath, async () => {}, { maxEntries: 1 }),
      /central directory size exceeds limit/i,
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('createBackupArchive rejects whitespace-only passphrase when includeSecrets is true', async () => {
  const root = makeTempHome()
  const home = join(root, 'bot')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(home, 'secrets.json'), JSON.stringify({ version: 1, secrets: [{ name: 'K', value: 'V' }] }))

    await assert.rejects(
      () => createBackupArchive({
        home,
        dshHome: root,
        includeSecrets: true,
        passphrase: '        ',
        skipDeferralCheck: true,
      }),
      /empty or whitespace-only/i,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('preserveLocalFilesForReplace propagates non-ENOENT readdir errors on browser cookie directories', async () => {
  if (process.platform === 'win32' || process.getuid?.() === 0) return
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  const unreadableDir = join(dstHome, 'browser-profiles', 'p1', 'Default')
  try {
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })

    mkdirSync(unreadableDir, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { keep: { id: 'keep', name: 'Keep' } },
      rooms: {},
    }))
    writeFileSync(join(unreadableDir, 'Cookies'), 'cookie-data')
    chmodSync(unreadableDir, 0o000)

    await assert.rejects(
      () => restoreBackupArchive({
        archiveBuffer: backup.buffer,
        home: dstHome,
        dshHome: dstRoot,
        mode: 'replace',
      }),
      /EACCES|EPERM|permission denied/i,
    )
    // Existing home must remain intact because replace aborted before swap.
    const stillThere = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.ok(stillThere.bots.keep)
  } finally {
    try { chmodSync(unreadableDir, 0o700) } catch { /* ignore */ }
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('validateIncomingState and assertNoPrivacyOverlaps reject mismatched bot.id/room.id spoofing private bot directories', async () => {
  const secretDir = join(tmpdir(), `ds-bot-priv-spoof-${Date.now()}`)
  const dstRoot = makeTempHome()
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(dstHome, { recursive: true })
    const localState = {
      version: 1,
      bots: {
        'priv-1': { id: 'priv-1', name: 'Private Bot', private: true, workDir: secretDir },
      },
      rooms: {},
    }
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify(localState))

    // 1. Direct mergeStates must catch spoofed bot.id matching priv-1 via map-key privacy check.
    const spoofedIncoming = {
      version: 1,
      bots: {
        'pub-spoof': { id: 'priv-1', name: 'Spoofed Public', private: false, workDir: secretDir },
      },
      rooms: {},
    }
    assert.throws(
      () => mergeStates(localState, spoofedIncoming),
      /Privacy conflict/i,
      'assertNoPrivacyOverlaps must use bots map key rather than trusting bot.id',
    )

    // 2. Full restoreBackupArchive must reject mismatched bot.id in validateIncomingState.
    const badBotArchive = createZipBuffer([
      { name: 'manifest.json', data: JSON.stringify({ version: 1, format: 'ds-bot-backup-v1' }) },
      { name: 'bot-home/state.json', data: JSON.stringify(spoofedIncoming) },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: badBotArchive, home: dstHome, dshHome: dstRoot, mode: 'merge' }),
      /mismatched id/i,
    )

    // 3. Full restoreBackupArchive must also reject mismatched room.id in validateIncomingState.
    const badRoomArchive = createZipBuffer([
      { name: 'manifest.json', data: JSON.stringify({ version: 1, format: 'ds-bot-backup-v1' }) },
      {
        name: 'bot-home/state.json',
        data: JSON.stringify({
          version: 1,
          bots: {},
          rooms: { 'room-a': { id: 'room-b', name: 'Bad Room', members: [] } },
        }),
      },
    ])
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: badRoomArchive, home: dstHome, dshHome: dstRoot, mode: 'merge' }),
      /mismatched id/i,
    )
  } finally {
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('backup-scheduler skips upload and pruneRetention when archive is unverified, preserving valid historical backups', async () => {
  const root = makeTempHome()
  const home = join(root, 'bot')
  const backupDir = join(root, 'backups')
  try {
    mkdirSync(home, { recursive: true })
    mkdirSync(backupDir, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))

    const scheduler = createBackupScheduler({
      home,
      dshHome: root,
      isReadOnly: () => false,
      warn: () => {},
    })
    await scheduler.saveConfig({
      target: 'local',
      local: { dir: backupDir },
      schedule: { retention: 1 },
    })

    // 1. Run a valid backup first — should upload and appear in history and backupDir.
    const first = await scheduler.runBackup({ trigger: 'manual' })
    assert.equal(first.ok, true)
    assert.equal(first.entry.verified, true)
    const filesAfterFirst = readdirSync(backupDir).filter(f => f.endsWith('.zip'))
    assert.equal(filesAfterFirst.length, 1)
    const validArchiveName = filesAfterFirst[0]

    // 2. Introduce a fatally corrupt session log so the next backup is unverified.
    const badSessDir = join(root, 'sessions', '_no-cwd', 'sess-fatal')
    mkdirSync(badSessDir, { recursive: true })
    writeFileSync(join(badSessDir, 'session.v4.jsonl'), 'corrupt non-json header\n')

    const second = await scheduler.runBackup({ trigger: 'scheduled' })
    assert.equal(second.ok, false)
    assert.equal(second.entry.verified, false)
    assert.equal(second.entry.location, '')
    assert.deepEqual(second.pruned, [])
    assert.match(second.warning, /not uploaded/i)

    // 3. The valid historical backup must still exist on disk and remain in history; unverified archive must not be uploaded.
    const filesAfterSecond = readdirSync(backupDir).filter(f => f.endsWith('.zip'))
    assert.deepEqual(filesAfterSecond, [validArchiveName], 'unverified backup must not upload or prune valid historical backups')
    const st = scheduler.status()
    assert.equal(st.config.lastBackup.status, 'unverified')
    assert.equal(st.config.history.length, 1)
    assert.equal(st.config.history[0].filename, validArchiveName)

    scheduler.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createBackupArchive excludes non-canonical-case sensitive browser files matching restore case-insensitive rules', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(join(srcHome, 'browser-profiles', 'bot1', 'default'), { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(srcHome, 'browser-profiles', 'bot1', 'COOKIES.JSON'), 'secret-cookies')
    writeFileSync(join(srcHome, 'browser-profiles', 'bot1', 'default', 'cookies'), 'sqlite-cookies')
    writeFileSync(join(srcHome, 'browser-profiles', 'bot1', 'default', 'Preferences'), '{"ok":true}')

    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })
    const entryPaths = backup.manifest.entries.map(e => e.path)
    assert.equal(entryPaths.some(p => /cookies/i.test(p)), false, 'non-canonical-case cookie files must be excluded from backup')
    assert.ok(entryPaths.includes('bot-home/browser-profiles/bot1/default/Preferences'))

    // Must restore cleanly without rejecting its own archive.
    mkdirSync(dstHome, { recursive: true })
    const restored = await restoreBackupArchive({ archiveBuffer: backup.buffer, home: dstHome, dshHome: dstRoot, mode: 'merge' })
    assert.ok(restored.report.restoredFiles >= 1)
    assert.equal(existsSync(join(dstHome, 'browser-profiles', 'bot1', 'default', 'Preferences')), true)
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('createBackupArchive preserves *.sqlite/*.lock user attachments and warns when skipping plugin-data *.sqlite/*.lock', async () => {
  const srcRoot = makeTempHome()
  const dstRoot = makeTempHome()
  const srcHome = join(srcRoot, 'bot')
  const dstHome = join(dstRoot, 'bot')
  try {
    mkdirSync(join(srcRoot, 'attachments'), { recursive: true })
    mkdirSync(join(srcHome, 'plugin-data'), { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(srcRoot, 'attachments', 'data.sqlite'), 'user-attachment-sqlite')
    writeFileSync(join(srcRoot, 'attachments', 'build.lock'), 'user-attachment-lock')
    writeFileSync(join(srcHome, 'plugin-data', 'keep.json'), '{"ok":true}')
    writeFileSync(join(srcHome, 'plugin-data', 'cache.sqlite'), 'plugin-db')
    writeFileSync(join(srcHome, 'plugin-data', 'worker.lock'), 'plugin-lock')

    const backup = await createBackupArchive({ home: srcHome, dshHome: srcRoot, skipDeferralCheck: true })
    const entryPaths = backup.manifest.entries.map(e => e.path)
    assert.ok(entryPaths.includes('dsh-home/attachments/data.sqlite'), 'user attachment .sqlite must be backed up')
    assert.ok(entryPaths.includes('dsh-home/attachments/build.lock'), 'user attachment .lock must be backed up')
    assert.equal(entryPaths.includes('bot-home/plugin-data/cache.sqlite'), false)
    assert.equal(entryPaths.includes('bot-home/plugin-data/worker.lock'), false)
    assert.ok(Array.isArray(backup.warnings))
    assert.ok(backup.warnings.some(w => w.includes('bot-home/plugin-data/cache.sqlite')), 'must warn when skipping plugin-data .sqlite')
    assert.ok(backup.warnings.some(w => w.includes('bot-home/plugin-data/worker.lock')), 'must warn when skipping plugin-data .lock')

    mkdirSync(dstHome, { recursive: true })
    await restoreBackupArchive({ archiveBuffer: backup.buffer, home: dstHome, dshHome: dstRoot, mode: 'merge' })
    assert.equal(readFileSync(join(dstRoot, 'attachments', 'data.sqlite'), 'utf8'), 'user-attachment-sqlite')
    assert.equal(readFileSync(join(dstRoot, 'attachments', 'build.lock'), 'utf8'), 'user-attachment-lock')
  } finally {
    rmSync(srcRoot, { recursive: true, force: true })
    rmSync(dstRoot, { recursive: true, force: true })
  }
})

test('mergeStates preserves local deletedBots on container shape mismatch and copies object-shaped bot.tasks sessions', () => {
  // 1. Local object map + incoming array preserves local tombstones and merges incoming ones.
  const mergedObjBase = mergeStates(
    {
      version: 1,
      bots: {},
      rooms: {},
      deletedBots: { 'local-del': { id: 'local-del', deletedAt: 100 } },
    },
    {
      version: 1,
      bots: {
        'bot-new': {
          id: 'bot-new',
          name: 'Bot New',
          tasks: {
            t1: {
              id: 't1',
              sessionId: 'sess-task-obj',
              inheritedSegments: [{ sessionId: 'sess-task-inh' }],
              segments: [{ sessionId: 'sess-task-seg' }],
            },
          },
        },
      },
      rooms: {},
      deletedBots: ['inc-del-str', { id: 'inc-del-obj', deletedAt: 200 }],
      exchangeTurns: {
        'sess-task-obj': [1],
        'sess-task-inh': [2],
        'sess-task-seg': [3],
      },
      closedCards: {
        'sess-task-obj': ['c1'],
      },
    },
  )
  assert.equal(Array.isArray(mergedObjBase.state.deletedBots), false)
  assert.deepEqual(mergedObjBase.state.deletedBots['local-del'], { id: 'local-del', deletedAt: 100 })
  assert.deepEqual(mergedObjBase.state.deletedBots['inc-del-str'], { id: 'inc-del-str' })
  assert.deepEqual(mergedObjBase.state.deletedBots['inc-del-obj'], { id: 'inc-del-obj', deletedAt: 200 })
  assert.deepEqual(mergedObjBase.state.exchangeTurns['sess-task-obj'], [1])
  assert.deepEqual(mergedObjBase.state.exchangeTurns['sess-task-inh'], [2])
  assert.deepEqual(mergedObjBase.state.exchangeTurns['sess-task-seg'], [3])
  assert.deepEqual(mergedObjBase.state.closedCards['sess-task-obj'], ['c1'])

  // 2. Local array + incoming object map preserves local array tombstones and merges incoming ones.
  const mergedArrBase = mergeStates(
    {
      version: 1,
      bots: {},
      rooms: {},
      deletedBots: ['local-arr-del'],
    },
    {
      version: 1,
      bots: {},
      rooms: {},
      deletedBots: { 'inc-map-del': { deletedAt: 300 } },
    },
  )
  assert.equal(Array.isArray(mergedArrBase.state.deletedBots), true)
  assert.equal(mergedArrBase.state.deletedBots[0], 'local-arr-del')
  assert.deepEqual(mergedArrBase.state.deletedBots[1], { id: 'inc-map-del', deletedAt: 300 })
})

test('redactor anonymous mode redacts short multiline trimmed and withoutTrailingNewlines variants', () => {
  const redact = redactor(
    [
      { name: 'PIN', value: 'ab\n' },
      { name: 'PAD', value: '  x\n' },
      { name: 'TWO', value: 'a\nb\n' },
    ],
    { anonymous: true },
  )
  assert.equal(redact('pin is ab and full ab\n'), 'pin is [secret] and full [secret]')
  assert.equal(redact('val x here'), 'val [secret] here')
  assert.equal(redact('crlf a\r\nb end'), 'crlf [secret] end')
})

test('createZipBuffer/readZipBuffer enforce explicit ZIP32 bounds and backup-scheduler caps archiveBase64 size', async () => {
  // 1. createZipBuffer rejects > 65,535 entries with an explicit ZIP32 error (not RangeError).
  const fakeTooMany = Array.from({ length: 0x10000 })
  assert.throws(
    () => createZipBuffer(fakeTooMany),
    /exceeds 65,535-entry ZIP32 limit/i,
  )

  // 2. readZipBuffer explicitly rejects Zip64 EOCD sentinels.
  const z64Sentinel = Buffer.alloc(22, 0)
  z64Sentinel.writeUInt32LE(0x06054b50, 0)
  z64Sentinel.writeUInt16LE(0xffff, 8)
  z64Sentinel.writeUInt16LE(0xffff, 10)
  z64Sentinel.writeUInt32LE(0xffffffff, 12)
  z64Sentinel.writeUInt32LE(0xffffffff, 16)
  assert.throws(
    () => readZipBuffer(z64Sentinel),
    /ZIP64 archives are not supported by readZipBuffer/i,
  )

  // 3. backup-scheduler restore enforces the 25 MB server-side base64 cap before decoding.
  const root = makeTempHome()
  const home = join(root, 'bot')
  try {
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    const scheduler = createBackupScheduler({
      home,
      dshHome: root,
      isReadOnly: () => false,
      warn: () => {},
    })
    const oversizedChars = Math.ceil((MAX_RESTORE_ARCHIVE_BASE64_BYTES + 3) / 3) * 4
    const oversizedBase64 = 'A'.repeat(oversizedChars)
    await assert.rejects(
      () => scheduler.restore({ archiveBase64: oversizedBase64, mode: 'merge' }),
      err => err?.code === 'bot/archive-too-large' && /25 MB/i.test(err.message),
    )
    scheduler.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('merge restore rejects private flag conflicts on colliding Bot IDs and skips staged files of skippedBots/skippedRooms', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-merge-skip-isolation-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    mkdirSync(join(srcHome, 'memory', 'bots', 'bot-b'), { recursive: true })
    mkdirSync(join(srcHome, 'memory', 'bots', 'bot-c'), { recursive: true })
    mkdirSync(join(srcHome, 'memory', 'groups', 'room-r'), { recursive: true })
    mkdirSync(join(srcHome, 'script-stores'), { recursive: true })
    mkdirSync(join(srcHome, 'browser-profiles', 'bot-b'), { recursive: true })
    mkdirSync(join(srcHome, 'browser-downloads', 'bot-b'), { recursive: true })
    mkdirSync(join(srcHome, 'ledger'), { recursive: true })
    mkdirSync(join(srcHome, 'segment-notes'), { recursive: true })
    mkdirSync(join(srcHome, 'resolved-views'), { recursive: true })
    mkdirSync(join(srcHome, 'script-logs', 'sess-b'), { recursive: true })
    mkdirSync(join(srcHome, 'script-logs', 'sess-c'), { recursive: true })
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-b'), { recursive: true })
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-r'), { recursive: true })
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-c'), { recursive: true })

    // 1. Archive where bot-b is private=true while local bot-b is non-private: MUST reject merge.
    const privateConflictState = {
      version: 1,
      bots: {
        'bot-b': { id: 'bot-b', name: 'Private B', private: true, workDir: join(root, 'priv-b'), sessionId: 'sess-b' },
        'bot-c': { id: 'bot-c', name: 'Added C', sessionId: 'sess-c' },
      },
      rooms: {},
    }
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify(privateConflictState, null, 2))
    writeFileSync(join(srcHome, 'memory', 'bots', 'bot-b', 'MEMORY.md'), 'TOP SECRET PRIVATE MEMORY')
    writeFileSync(join(srcHome, 'memory', 'bots', 'bot-c', 'MEMORY.md'), 'PUBLIC C MEMORY')
    writeFileSync(join(srcHome, 'script-stores', 'bot-bot-b.json'), '{"secret":"private-store"}')
    writeFileSync(join(srcHome, 'script-stores', 'bot-bot-c.json'), '{"ok":"c-store"}')
    writeFileSync(join(srcHome, 'browser-profiles', 'bot-b', 'prefs.json'), '{"profile":"private"}')
    writeFileSync(join(srcHome, 'browser-downloads', 'bot-b', 'dl.txt'), 'private-dl')
    writeFileSync(join(srcHome, 'segment-notes', 'sess-b.md'), 'private handover')
    writeFileSync(join(srcHome, 'resolved-views', 'sess-b.json'), '{"view":"private"}')
    writeFileSync(join(srcHome, 'script-logs', 'sess-b', 'run.log'), 'private log')
    writeFileSync(join(srcHome, 'script-logs', 'sess-c', 'run.log'), 'c log')
    writeFileSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-b', 'session.v4.jsonl'), '{"type":"session","version":4,"id":"sess-b"}\n')
    writeFileSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-c', 'session.v4.jsonl'), '{"type":"session","version":4,"id":"sess-c"}\n')

    const conflictArchive = await createBackupArchive({ home: srcHome, dshHome: srcDsh })

    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-b': { id: 'bot-b', name: 'Local Public B', private: false, sessionId: 'local-sess-b' } },
      rooms: { 'room-r': { id: 'room-r', name: 'Local Room R', members: ['bot-b'], sessions: { 'bot-b': 'local-sess-r' } } },
    }, null, 2))

    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: conflictArchive.buffer, home: dstHome, dshHome: dstDsh, mode: 'merge' }),
      /Privacy conflict while merging backup/i,
    )
    assert.equal(existsSync(join(dstHome, 'memory', 'bots', 'bot-b', 'MEMORY.md')), false)
    assert.equal(existsSync(join(dstHome, 'script-stores', 'bot-bot-b.json')), false)

    // 2. Archive where colliding bot-b (non-private) and room-r are skipped, while bot-c is added:
    //    staged files for skipped bot-b and room-r MUST NOT be copied into dstHome/dstDsh.
    const samePrivacyState = {
      version: 1,
      bots: {
        'bot-b': { id: 'bot-b', name: 'Archive Public B', private: false, sessionId: 'sess-b' },
        'bot-c': { id: 'bot-c', name: 'Added C', sessionId: 'sess-c' },
      },
      rooms: {
        'room-r': { id: 'room-r', name: 'Archive Room R', members: ['bot-b'], sessions: { 'bot-b': 'sess-r' } },
      },
    }
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify(samePrivacyState, null, 2))
    writeFileSync(join(srcHome, 'memory', 'groups', 'room-r', 'MEMORY.md'), 'ARCHIVE ROOM MEMORY')
    writeFileSync(join(srcHome, 'ledger', 'group-room-r.jsonl'), '{"text":"archive room"}\n')
    writeFileSync(join(srcHome, 'script-stores', 'group-room-r-bot-b.json'), '{"room":"archive"}')
    writeFileSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-r', 'session.v4.jsonl'), '{"type":"session","version":4,"id":"sess-r"}\n')

    const mergeArchive = await createBackupArchive({ home: srcHome, dshHome: srcDsh })
    const res = await restoreBackupArchive({ archiveBuffer: mergeArchive.buffer, home: dstHome, dshHome: dstDsh, mode: 'merge' })
    assert.equal(res.ok, true)
    assert.deepEqual(res.report.addedBots, ['bot-c'])
    assert.deepEqual(res.report.skippedBots, ['bot-b'])
    assert.deepEqual(res.report.skippedRooms, ['room-r'])

    // Added bot-c files MUST be copied:
    assert.equal(readFileSync(join(dstHome, 'memory', 'bots', 'bot-c', 'MEMORY.md'), 'utf8'), 'PUBLIC C MEMORY')
    assert.equal(readFileSync(join(dstHome, 'script-stores', 'bot-bot-c.json'), 'utf8'), '{"ok":"c-store"}')
    assert.equal(existsSync(join(dstHome, 'script-logs', 'sess-c', 'run.log')), true)
    assert.equal(existsSync(join(dstDsh, 'sessions', '_no-cwd', 'sess-c', 'session.v4.jsonl')), true)

    // Skipped bot-b and room-r files MUST NOT be copied:
    for (const leaked of [
      join(dstHome, 'memory', 'bots', 'bot-b', 'MEMORY.md'),
      join(dstHome, 'script-stores', 'bot-bot-b.json'),
      join(dstHome, 'browser-profiles', 'bot-b', 'prefs.json'),
      join(dstHome, 'browser-downloads', 'bot-b', 'dl.txt'),
      join(dstHome, 'segment-notes', 'sess-b.md'),
      join(dstHome, 'resolved-views', 'sess-b.json'),
      join(dstHome, 'script-logs', 'sess-b', 'run.log'),
      join(dstDsh, 'sessions', '_no-cwd', 'sess-b', 'session.v4.jsonl'),
      join(dstHome, 'memory', 'groups', 'room-r', 'MEMORY.md'),
      join(dstHome, 'ledger', 'group-room-r.jsonl'),
      join(dstHome, 'script-stores', 'group-room-r-bot-b.json'),
      join(dstDsh, 'sessions', '_no-cwd', 'sess-r', 'session.v4.jsonl'),
    ]) {
      assert.equal(existsSync(leaked), false, `skipped entity file must not be copied: ${leaked}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('backup with encrypted at-rest secrets.json succeeds with distinct archive passphrase via vaultPassphrase and scheduler readDecryptedSecrets', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-separate-archive-pass-'))
  try {
    const home = join(root, 'bot')
    const backupDir = join(root, 'backups')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))

    const vaultPass = 'vault-master-pass-1234'
    const archivePass = 'portable-archive-pass-9876'
    const plaintextSecrets = {
      version: 1,
      secrets: [{ name: 'API_KEY', value: 'sk-separate-pass-test', purpose: 'test', scope: 'all' }],
    }
    writeFileSync(join(home, 'secrets.json'), JSON.stringify(encryptSecrets(plaintextSecrets, vaultPass), null, 2))

    // 1. Direct createBackupArchive with vaultPassphrase !== passphrase
    const direct = await createBackupArchive({
      home,
      dshHome: root,
      includeSecrets: true,
      passphrase: archivePass,
      vaultPassphrase: vaultPass,
    })
    assert.equal(direct.verified, true)
    assert.equal(direct.manifest.includesSecrets, true)
    const directFiles = readZipBuffer(direct.buffer)
    const directSecrets = JSON.parse(directFiles.get('bot-home/secrets.json').toString('utf8'))
    assert.equal(isEncryptedSecretsFile(directSecrets), true)
    const decryptedDirect = decryptSecrets(directSecrets, archivePass)
    assert.equal(decryptedDirect.secrets[0].value, 'sk-separate-pass-test')
    assert.throws(() => decryptSecrets(directSecrets, vaultPass))

    // 2. Scheduler with unlocked vault (readDecryptedSecrets) and separate archive passphrase
    const scheduler = createBackupScheduler({
      home,
      dshHome: root,
      readDecryptedSecrets: () => plaintextSecrets,
      warn: () => {},
    })
    await scheduler.saveConfig({
      target: 'local',
      local: { dir: backupDir },
      includeSecrets: true,
    })
    const runRes = await scheduler.runBackup({ trigger: 'manual', passphrase: archivePass })
    assert.equal(runRes.ok, true)
    const uploadedBuf = readFileSync(join(backupDir, runRes.entry.filename))
    const schedSecrets = JSON.parse(readZipBuffer(uploadedBuf).get('bot-home/secrets.json').toString('utf8'))
    assert.equal(decryptSecrets(schedSecrets, archivePass).secrets[0].value, 'sk-separate-pass-test')
    await scheduler.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createBackupArchive snapshots SQLite WAL database with busy_timeout and recovers uncheckpointed offline WAL without -shm', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-wal-offline-recovery-'))
  try {
    const srcDir = join(root, 'live')
    const home = join(root, 'bot')
    mkdirSync(srcDir, { recursive: true })
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))

    const liveDbPath = join(srcDir, 'coordination.sqlite')
    const db = new DatabaseSync(liveDbPath)
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id INTEGER PRIMARY KEY, val TEXT); INSERT INTO items VALUES (1, \'base\');')
    db.close()

    const db2 = new DatabaseSync(liveDbPath)
    db2.exec('PRAGMA wal_autocheckpoint = 0; INSERT INTO items VALUES (2, \'from-wal\');')
    // Copy .sqlite and -wal WITHOUT -shm to simulate post-crash offline WAL state
    writeFileSync(join(home, 'coordination.sqlite'), readFileSync(liveDbPath))
    if (existsSync(`${liveDbPath}-wal`)) {
      writeFileSync(join(home, 'coordination.sqlite-wal'), readFileSync(`${liveDbPath}-wal`))
    }
    db2.close()
    assert.equal(existsSync(join(home, 'coordination.sqlite-shm')), false)

    const archive = await createBackupArchive({ home, dshHome: root, includeSessions: false })
    assert.equal(archive.verified, true)
    const snapBuf = readZipBuffer(archive.buffer).get('bot-home/coordination.sqlite')
    assert.ok(snapBuf && snapBuf.length > 0)
    const verifyPath = join(root, 'verify.sqlite')
    writeFileSync(verifyPath, snapBuf)
    const checkDb = new DatabaseSync(verifyPath, { readOnly: true })
    try {
      const rows = checkDb.prepare('SELECT id, val FROM items ORDER BY id').all()
      assert.deepEqual(rows.map(r => ({ id: r.id, val: r.val })), [
        { id: 1, val: 'base' },
        { id: 2, val: 'from-wal' },
      ])
    } finally {
      checkDb.close()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('failed offline replace restore on non-existent home cleans up .pre-restore sibling directory', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-fresh-replace-cleanup-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-1'), { recursive: true })
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(srcDsh, 'sessions', '_no-cwd', 'sess-1', 'session.v4.jsonl'), '{"type":"session","version":4,"id":"sess-1"}\n')
    const archive = await createBackupArchive({ home: srcHome, dshHome: srcDsh })

    const targetDsh = join(root, 'target-dsh')
    const targetHome = join(targetDsh, 'bot') // intentionally does NOT exist yet
    mkdirSync(targetDsh, { recursive: true })
    // Place a regular file at targetDsh/sessions so dsh-home sessions commit throws!
    writeFileSync(join(targetDsh, 'sessions'), 'not-a-directory')

    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: archive.buffer, home: targetHome, dshHome: targetDsh, mode: 'replace' }),
      /not a directory/i,
    )
    assert.equal(existsSync(targetHome), false, 'fresh targetHome must be cleaned up on failed replace restore')
    const leakedPreRestore = readdirSync(targetDsh).filter(name => name.includes('.pre-restore-'))
    assert.deepEqual(leakedPreRestore, [], 'must not leak .pre-restore-* directory after failed fresh replace restore')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('backup-scheduler re-asserts write lease after awaits and inside replaceFile for backup-config.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-config-lease-'))
  try {
    const home = join(root, 'bot')
    const backupDir = join(root, 'backups')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))
    writeFileSync(join(home, 'backup-config.json'), JSON.stringify({ version: 1, target: 'local', local: { dir: backupDir } }, null, 2))

    let leaseHeld = true
    const storedSecrets = new Map()
    const scheduler = createBackupScheduler({
      home,
      dshHome: root,
      readSecrets: () => ({ webdavPassword: storedSecrets.get(BACKUP_SECRET_NAMES.webdavPassword) ?? '' }),
      writeSecret: async (name, val) => {
        storedSecrets.set(name, val)
        // Simulate losing write lease during async secret write!
        leaseHeld = false
      },
      deleteSecret: async (name) => {
        storedSecrets.delete(name)
      },
      assertWriteLease: () => {
        if (!leaseHeld) {
          throw Object.assign(new Error('Write lease lost'), { code: 'ELOCKLOST' })
        }
      },
      warn: () => {},
    })

    await assert.rejects(
      () => scheduler.saveConfig({
        target: 'webdav',
        webdav: { url: 'https://dav.example.test/backups', username: 'u' },
        webdavPassword: 'secret-password',
      }),
      err => err?.code === 'ELOCKLOST',
    )
    // backup-config.json on disk MUST NOT have been overwritten after lease loss:
    const onDisk = JSON.parse(readFileSync(join(home, 'backup-config.json'), 'utf8'))
    assert.equal(onDisk.target, 'local')
    // Mutated secret must have been rolled back:
    assert.equal(storedSecrets.has(BACKUP_SECRET_NAMES.webdavPassword), false)
    await scheduler.dispose()
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('merge restore preserves state maps and isolates skipped files for first-part Bots and Rooms without explicit sessionId', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-first-part-sid-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    mkdirSync(join(srcHome, 'resolved-views'), { recursive: true })
    mkdirSync(join(srcHome, 'segment-notes'), { recursive: true })
    mkdirSync(join(srcHome, 'script-logs', 'bot-collide'), { recursive: true })
    mkdirSync(join(srcHome, 'script-logs', 'bot-new'), { recursive: true })
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'bot-collide'), { recursive: true })
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', 'bot-new'), { recursive: true })

    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-collide': { id: 'bot-collide', name: 'Archive Collide' },
        'bot-new': { id: 'bot-new', name: 'Archive New' },
      },
      rooms: {
        'room-new': { id: 'room-new', name: 'Archive Room', members: ['bot-new'] },
      },
      exchangeTurns: {
        'bot-new': { hidden: ['turn-1'] },
        'room-new': { hidden: ['room-turn-1'] },
        'bot-collide': { hidden: ['collide-turn'] },
      },
      contextParts: {
        'bot-new': [{ id: 'cp-1' }],
        'room-new': [{ id: 'cp-room-1' }],
      },
      closedCards: {
        'bot-new': { 'card-1': true },
        'room-new': { 'rcard-1': true },
      },
      closedCardSeqs: {
        'bot-new': 7,
        'room-new': 3,
      },
    }))
    writeFileSync(join(srcHome, 'resolved-views', 'bot-collide.json'), '{"leaked":true}')
    writeFileSync(join(srcHome, 'resolved-views', 'bot-new.json'), '{"added":true}')
    writeFileSync(join(srcHome, 'segment-notes', 'bot-collide.md'), 'leaked note')
    writeFileSync(join(srcHome, 'segment-notes', 'bot-new.md'), 'added note')
    writeFileSync(join(srcHome, 'script-logs', 'bot-collide', 'run.log'), 'leaked log')
    writeFileSync(join(srcHome, 'script-logs', 'bot-new', 'run.log'), 'added log')
    writeFileSync(join(srcDsh, 'sessions', '_no-cwd', 'bot-collide', 'session.v4.jsonl'), '{"type":"session","version":4,"id":"bot-collide"}\n')
    writeFileSync(join(srcDsh, 'sessions', '_no-cwd', 'bot-new', 'session.v4.jsonl'), '{"type":"session","version":4,"id":"bot-new"}\n')

    const archive = await createBackupArchive({ home: srcHome, dshHome: srcDsh })

    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-collide': { id: 'bot-collide', name: 'Local Collide' },
      },
      rooms: {},
    }))

    const res = await restoreBackupArchive({ archiveBuffer: archive.buffer, home: dstHome, dshHome: dstDsh, mode: 'merge' })
    assert.deepEqual(res.report.addedBots, ['bot-new'])
    assert.deepEqual(res.report.skippedBots, ['bot-collide'])
    assert.deepEqual(res.report.addedRooms, ['room-new'])

    const mergedState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.deepEqual(mergedState.exchangeTurns['bot-new'], { hidden: ['turn-1'] })
    assert.deepEqual(mergedState.exchangeTurns['room-new'], { hidden: ['room-turn-1'] })
    assert.equal(mergedState.exchangeTurns['bot-collide'], undefined)
    assert.deepEqual(mergedState.contextParts['bot-new'], [{ id: 'cp-1' }])
    assert.deepEqual(mergedState.contextParts['room-new'], [{ id: 'cp-room-1' }])
    assert.deepEqual(mergedState.closedCards['bot-new'], { 'card-1': true })
    assert.deepEqual(mergedState.closedCards['room-new'], { 'rcard-1': true })
    assert.equal(mergedState.closedCardSeqs['bot-new'], 7)
    assert.equal(mergedState.closedCardSeqs['room-new'], 3)

    // Added first-part Bot files must be copied:
    assert.equal(existsSync(join(dstHome, 'resolved-views', 'bot-new.json')), true)
    assert.equal(existsSync(join(dstHome, 'segment-notes', 'bot-new.md')), true)
    assert.equal(existsSync(join(dstHome, 'script-logs', 'bot-new', 'run.log')), true)
    assert.equal(existsSync(join(dstDsh, 'sessions', '_no-cwd', 'bot-new', 'session.v4.jsonl')), true)

    // Colliding skipped first-part Bot files must NOT leak into local workspace:
    assert.equal(existsSync(join(dstHome, 'resolved-views', 'bot-collide.json')), false)
    assert.equal(existsSync(join(dstHome, 'segment-notes', 'bot-collide.md')), false)
    assert.equal(existsSync(join(dstHome, 'script-logs', 'bot-collide', 'run.log')), false)
    assert.equal(existsSync(join(dstDsh, 'sessions', '_no-cwd', 'bot-collide', 'session.v4.jsonl')), false)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('merge restore skip filter excludes encodeDshSegment session dirs and ~rest handover notes', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-encoded-sid-skip-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    const encodedSid = 'bot:colliding~seg'
    const encodedDir = encodeDshSegment(encodedSid)
    assert.notEqual(encodedDir, encodedSid)
    mkdirSync(join(srcHome, 'segment-notes'), { recursive: true })
    mkdirSync(join(srcDsh, 'sessions', '_no-cwd', encodedDir), { recursive: true })

    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-x': { id: 'bot-x', name: 'Archive X', sessionId: encodedSid },
      },
      rooms: {},
    }))
    const baseNoteFile = segmentNoteFile(encodedSid)
    const restNoteFile = segmentNoteFile(`${encodedSid}~rest`)
    writeFileSync(join(srcHome, 'segment-notes', baseNoteFile), 'leaked segment note')
    writeFileSync(join(srcHome, 'segment-notes', restNoteFile), 'leaked rest handover note')
    writeFileSync(
      join(srcDsh, 'sessions', '_no-cwd', encodedDir, 'session.v4.jsonl'),
      `${JSON.stringify({ type: 'session', version: 4, id: encodedSid })}\n`,
    )

    const archive = await createBackupArchive({ home: srcHome, dshHome: srcDsh })

    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: {
        'bot-x': { id: 'bot-x', name: 'Local X', sessionId: 'local-session-x' },
      },
      rooms: {},
    }))

    const res = await restoreBackupArchive({ archiveBuffer: archive.buffer, home: dstHome, dshHome: dstDsh, mode: 'merge' })
    assert.deepEqual(res.report.skippedBots, ['bot-x'])
    assert.equal(existsSync(join(dstDsh, 'sessions', '_no-cwd', encodedDir)), false, 'encoded session dir for skipped Bot must not leak')
    assert.equal(existsSync(join(dstHome, 'segment-notes', baseNoteFile)), false)
    assert.equal(existsSync(join(dstHome, 'segment-notes', restNoteFile)), false, '~rest handover note for skipped Bot must not leak')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('merge restore merges encrypted archive secrets into encrypted local vault with distinct passphrase via vault callbacks or vaultPassphrase', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-merge-distinct-pass-'))
  try {
    const vaultPass = 'local-vault-passphrase-1'
    const archivePass = 'separate-archive-passphrase-2'

    // Source archive with encrypted secrets under archivePass:
    const srcHome = join(root, 'src-bot')
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-arch': { id: 'bot-arch', name: 'Archive Bot' } },
      rooms: {},
    }))
    writeFileSync(join(srcHome, 'secrets.json'), JSON.stringify({
      version: 1,
      secrets: [{ name: 'ARCHIVE_TOKEN', value: 'arch-val-123', scope: [] }],
    }))
    const archive = await createBackupArchive({
      home: srcHome,
      dshHome: root,
      includeSessions: false,
      includeSecrets: true,
      passphrase: archivePass,
    })

    // 1. Live unlocked vault callbacks (readDecryptedSecrets + encryptVaultSecrets):
    const dstLive = join(root, 'dst-live')
    mkdirSync(dstLive, { recursive: true })
    writeFileSync(join(dstLive, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-local': { id: 'bot-local', name: 'Local Bot' } },
      rooms: {},
    }))
    const localPayload = {
      version: 1,
      secrets: [{ name: 'LOCAL_TOKEN', value: 'local-val-999', scope: [] }],
    }
    writeFileSync(join(dstLive, 'secrets.json'), JSON.stringify(encryptSecrets(localPayload, vaultPass), null, 2))

    let reloadCalledWith = null
    const liveRes = await restoreBackupArchive({
      archiveBuffer: archive.buffer,
      home: dstLive,
      dshHome: root,
      mode: 'merge',
      passphrase: archivePass,
      readDecryptedSecrets: () => structuredClone(localPayload),
      encryptVaultSecrets: payload => encryptSecrets(payload, vaultPass),
      reloadHost: (opts) => { reloadCalledWith = opts },
    })
    assert.equal(liveRes.report.secretsRestored, true)
    assert.equal(reloadCalledWith?.secretsRestored, true)
    const liveMergedDisk = JSON.parse(readFileSync(join(dstLive, 'secrets.json'), 'utf8'))
    assert.equal(isEncryptedSecretsFile(liveMergedDisk), true)
    const liveDecrypted = decryptSecrets(liveMergedDisk, vaultPass)
    assert.deepEqual(liveDecrypted.secrets.map(s => s.name).sort(), ['ARCHIVE_TOKEN', 'LOCAL_TOKEN'])

    // 2. Programmatic / CLI vaultPassphrase:
    const dstCli = join(root, 'dst-cli')
    mkdirSync(dstCli, { recursive: true })
    writeFileSync(join(dstCli, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-local': { id: 'bot-local', name: 'Local Bot' } },
      rooms: {},
    }))
    writeFileSync(join(dstCli, 'secrets.json'), JSON.stringify(encryptSecrets(localPayload, vaultPass), null, 2))

    const cliRes = await restoreBackupArchive({
      archiveBuffer: archive.buffer,
      home: dstCli,
      dshHome: root,
      mode: 'merge',
      passphrase: archivePass,
      vaultPassphrase: vaultPass,
    })
    assert.equal(cliRes.report.secretsRestored, true)
    const cliMergedDisk = JSON.parse(readFileSync(join(dstCli, 'secrets.json'), 'utf8'))
    assert.equal(isEncryptedSecretsFile(cliMergedDisk), true)
    const cliDecrypted = decryptSecrets(cliMergedDisk, vaultPass)
    assert.deepEqual(cliDecrypted.secrets.map(s => s.name).sort(), ['ARCHIVE_TOKEN', 'LOCAL_TOKEN'])
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createZipFile streaming Zip64 local header includes 20-byte Zip64 extra field before 24-byte data descriptor', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-zip64-local-extra-'))
  try {
    const srcFile = join(root, 'payload.txt')
    const zipPath = join(root, 'out.zip')
    const content = 'streaming zip64 local header verification payload '.repeat(20)
    writeFileSync(srcFile, content, 'utf8')

    await createZipFile(zipPath, [{ name: 'payload.txt', filePath: srcFile }], { forceLocalZip64: true })

    const raw = readFileSync(zipPath)
    // Local file header signature + versionNeeded=45 + flags with DATA_DESCRIPTOR_FLAG + extraLen=20:
    assert.equal(raw.readUInt32LE(0), 0x04034b50)
    assert.equal(raw.readUInt16LE(4), 45)
    assert.equal((raw.readUInt16LE(6) & 0x0008) !== 0, true)
    const nameLen = raw.readUInt16LE(26)
    const extraLen = raw.readUInt16LE(28)
    assert.equal(extraLen, 20)

    const extraOffset = 30 + nameLen
    assert.equal(raw.readUInt16LE(extraOffset), 0x0001)
    assert.equal(raw.readUInt16LE(extraOffset + 2), 16)
    assert.equal(raw.readBigUInt64LE(extraOffset + 4), 0n)
    assert.equal(raw.readBigUInt64LE(extraOffset + 12), 0n)

    // Verify readZipFile roundtrip extracts exact content:
    const extracted = new Map()
    await readZipFile(zipPath, async ({ name, chunks }) => {
      const bufs = []
      for await (const c of chunks) bufs.push(c)
      extracted.set(name, Buffer.concat(bufs).toString('utf8'))
    })
    assert.equal(extracted.size, 1)
    assert.equal(extracted.get('payload.txt'), content)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rebindWorkspaceOnDisk checks write lease, cleans up temp files, and records warning on failure', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-rebind-lease-'))
  try {
    const srcHome = join(root, 'src-bot')
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { 'bot-1': { id: 'bot-1', name: 'One' } },
      rooms: {},
    }))
    const archive = await createBackupArchive({ home: srcHome, dshHome: root, includeSessions: false })

    const dstHome = join(root, 'dst-bot')
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({ version: 1, bots: {}, rooms: {} }))

    let leaseHeld = true
    const res = await restoreBackupArchive({
      archiveBuffer: archive.buffer,
      home: dstHome,
      dshHome: root,
      mode: 'merge',
      beforeSwapHook: () => {
        if (!leaseHeld) {
          throw Object.assign(new Error('Write lease lost before rebind'), { code: 'ELOCKLOST' })
        }
      },
      ensureWorkspace: async () => {
        // Commit succeeded; simulate write lease loss before rebindWorkspaceOnDisk writes state.json:
        leaseHeld = false
        return 'ws-rebound-new'
      },
    })

    assert.equal(res.committed, true)
    assert.ok(res.warnings?.some(w => w.includes('Write lease lost before rebind')), 'expected rebind warning when lease is lost')
    const diskState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.equal(diskState.workspaceId, undefined, 'state.json must not be overwritten after lease loss')
    const leftovers = readdirSync(dstHome).filter(f => f.includes('.ws-') && f.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'no orphaned .ws-*.tmp file may remain')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createS3Target.list fails closed when IsTruncated=true lacks NextContinuationToken', async () => {
  const target = createS3Target({
    endpoint: 'https://s3.example.test',
    bucket: 'backups',
    region: 'us-east-1',
    prefix: 'ds-bot/',
    accessKeyId: 'AKIA_TEST',
    secretAccessKey: 'SECRET_TEST',
    fetchImpl: async () => new Response(
      '<?xml version="1.0" encoding="UTF-8"?>'
      + '<ListBucketResult>'
      + '<IsTruncated>true</IsTruncated>'
      + '<Contents><Key>ds-bot/ds-bot-backup-2026-01-01T00-00-00Z.zip</Key><Size>123</Size><LastModified>2026-01-01T00:00:00.000Z</LastModified></Contents>'
      + '</ListBucketResult>',
      { status: 200, headers: { 'content-type': 'application/xml' } },
    ),
  })
  await assert.rejects(
    () => target.list(),
    /IsTruncated=true without NextContinuationToken/i,
  )
})

test('offline replace restore preserves unbacked-up default team workspace across swap and rollback', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-workspace-'))
  try {
    const dshHome = join(root, 'dsh')
    const home = join(dshHome, 'bot')
    mkdirSync(join(home, 'workspace', 'proj'), { recursive: true })
    mkdirSync(join(home, 'backups'), { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      bots: { a: { id: 'a', name: 'Alpha', sessionId: 'sess-a' } },
      rooms: {},
    }, null, 2))
    writeFileSync(join(home, 'workspace', 'proj', 'deliverable.txt'), 'user deliverable v1')
    writeFileSync(join(home, 'backups', 'ds-bot-2026-01-01-000000.zip'), 'old-backup')

    const backup = await createBackupArchive({ home, dshHome })
    assert.equal(backup.manifest.entries.some(e => e.path.startsWith('bot-home/workspace/')), false)

    // Mutate workspace after backup to prove replace keeps live local workspace files.
    writeFileSync(join(home, 'workspace', 'proj', 'deliverable.txt'), 'user deliverable v2 (unbacked up)')

    // 1. Rollback on swap failure preserves workspace back in <home>/workspace.
    await assert.rejects(
      () => restoreBackupArchive({
        archiveBuffer: backup.buffer,
        home,
        dshHome,
        mode: 'replace',
        afterBackupOldHomeHook: async () => {
          throw new Error('simulated swap failure')
        },
      }),
      /simulated swap failure/,
    )
    assert.equal(readFileSync(join(home, 'workspace', 'proj', 'deliverable.txt'), 'utf8'), 'user deliverable v2 (unbacked up)')
    assert.equal(readFileSync(join(home, 'backups', 'ds-bot-2026-01-01-000000.zip'), 'utf8'), 'old-backup')

    // 2. Successful replace restore preserves both <home>/workspace and <home>/backups.
    const res = await restoreBackupArchive({
      archiveBuffer: backup.buffer,
      home,
      dshHome,
      mode: 'replace',
    })
    assert.equal(res.ok, true)
    assert.equal(readFileSync(join(home, 'workspace', 'proj', 'deliverable.txt'), 'utf8'), 'user deliverable v2 (unbacked up)')
    assert.equal(readFileSync(join(home, 'backups', 'ds-bot-2026-01-01-000000.zip'), 'utf8'), 'old-backup')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('privacy checks reject folderless private Bots and private Bots overlapping default team workspace', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-privacy-team-ws-'))
  try {
    const teamWs = join(root, 'team-work')
    const localState = {
      version: 1,
      bots: {
        pub: { id: 'pub', name: 'PublicBot' }, // inherits team workspace
      },
      rooms: {},
    }

    // Folderless private Bot rejected by mergeStates
    assert.throws(
      () => mergeStates(localState, {
        version: 1,
        bots: { priv: { id: 'priv', name: 'NoDirPriv', private: true } },
        rooms: {},
      }, { teamWorkspace: teamWs }),
      /must specify a non-empty workDir/i,
    )

    // Private Bot overlapping team workspace rejected when non-private Bot inherits team workspace
    assert.throws(
      () => mergeStates(localState, {
        version: 1,
        bots: { priv: { id: 'priv', name: 'OverlapPriv', private: true, workDir: join(teamWs, 'sub') } },
        rooms: {},
      }, { teamWorkspace: teamWs }),
      /Privacy conflict/i,
    )

    // Room with undefined workDir inherits team workspace and rejects overlapping private Bot
    assert.throws(
      () => mergeStates({
        version: 1,
        bots: { pub: { id: 'pub', name: 'PublicBot', workDir: join(root, 'other') } },
        rooms: { r1: { id: 'r1', name: 'DefaultRoom', members: ['pub'] } },
      }, {
        version: 1,
        bots: { priv: { id: 'priv', name: 'RoomOverlapPriv', private: true, workDir: teamWs } },
        rooms: {},
      }, { teamWorkspace: teamWs }),
      /Privacy conflict/i,
    )

    // Restore rejects archive containing private Bot overlapping default <home>/workspace
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    mkdirSync(srcHome, { recursive: true })
    mkdirSync(dstHome, { recursive: true })
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { pub: { id: 'pub', name: 'PublicBot' } },
      rooms: {},
    }, null, 2))
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { priv: { id: 'priv', name: 'BadPriv', private: true, workDir: join(dstHome, 'workspace') } },
      rooms: {},
    }, null, 2))
    const archive = await createBackupArchive({ home: srcHome, dshHome: srcDsh })
    await assert.rejects(
      () => restoreBackupArchive({ archiveBuffer: archive.buffer, home: dstHome, dshHome: dstDsh, mode: 'merge' }),
      /Privacy conflict/i,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('backup scheduler does not advance in-memory config when persistConfig or write lease fails in recordRun', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-persist-fail-'))
  try {
    const dshHome = join(root, 'dsh')
    const home = join(dshHome, 'bot')
    const outDir = join(root, 'out')
    mkdirSync(home, { recursive: true })
    writeFileSync(join(home, 'state.json'), JSON.stringify({
      version: 1,
      bots: { a: { id: 'a', name: 'Alpha' } },
      rooms: {},
    }, null, 2))

    let leaseLost = false
    const warnings = []
    const scheduler = createBackupScheduler({
      home,
      dshHome,
      assertWriteLease: (ctx) => {
        if (leaseLost) throw new Error(`lease lost during ${ctx}`)
      },
      warn: (...args) => warnings.push(args.join(' ')),
    })
    try {
      await scheduler.saveConfig({ target: 'local', local: { dir: outDir } })
      // Simulate lease loss right before recordRun persists backup history
      leaseLost = true
      const runRes = await scheduler.runBackup({ trigger: 'manual' })
      assert.equal(runRes.ok, true)
      assert.equal(scheduler.status().config.lastBackup, null)
      assert.deepEqual(scheduler.status().config.history, [])
      assert.equal(warnings.length > 0, true)
    } finally {
      scheduler.dispose()
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('fetchNoCrossOriginRedirect cancels intermediate 3xx response bodies on WebDAV redirects', async () => {
  let canceledCount = 0
  let calls = 0
  const target = createWebdavTarget({
    url: 'https://dav.example.com/start',
    username: 'u',
    password: 'p',
    fetchImpl: async (url) => {
      calls += 1
      if (calls === 1) {
        return {
          status: 302,
          ok: false,
          headers: new Headers({ location: 'https://dav.example.com/final/' }),
          body: { cancel: async () => { canceledCount += 1 } },
        }
      }
      assert.equal(url, 'https://dav.example.com/final/')
      return {
        status: 207,
        ok: true,
        headers: new Headers(),
        text: async () => '<?xml version="1.0"?><d:multistatus xmlns:d="DAV:"></d:multistatus>',
      }
    },
  })
  const items = await target.list()
  assert.deepEqual(items, [])
  assert.equal(canceledCount, 1)

  // Also cancels 3xx body before throwing on cross-origin redirect
  let crossCanceled = 0
  const crossTarget = createWebdavTarget({
    url: 'https://dav.example.com/start',
    fetchImpl: async () => ({
      status: 302,
      ok: false,
      headers: new Headers({ location: 'https://evil.example.org/steal' }),
      body: { cancel: async () => { crossCanceled += 1 } },
    }),
  })
  await assert.rejects(() => crossTarget.list(), /blocked cross-origin redirect/i)
  assert.equal(crossCanceled, 1)
})

test('readZipFile and readZipBuffer explicitly reject encrypted ZIP entries before decompression', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-encrypted-zip-'))
  try {
    const rawZip = createZipBuffer([{ name: 'secret.txt', data: 'hello world '.repeat(20) }])
    // Flip ENCRYPTED_FLAG (0x0001) in the local file header (offset 6)
    const patched = Buffer.from(rawZip)
    patched.writeUInt16LE(patched.readUInt16LE(6) | 0x0001, 6)
    const zipPath = join(root, 'encrypted.zip')
    writeFileSync(zipPath, patched)

    assert.throws(() => readZipBuffer(patched), /Unsupported encrypted ZIP entry: secret\.txt/i)
    await assert.rejects(
      () => readZipFile(zipPath, async () => {}),
      /Unsupported encrypted ZIP entry: secret\.txt/i,
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('rebindWorkspaceOnDisk awaits async beforeSwapHook rejection instead of swallowing it', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-async-hook-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    mkdirSync(srcHome, { recursive: true })
    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { a: { id: 'a', name: 'Alpha' } },
      rooms: {},
    }, null, 2))
    const backup = await createBackupArchive({ home: srcHome, dshHome: srcDsh })

    let hookCalls = 0
    const res = await restoreBackupArchive({
      archiveBuffer: backup.buffer,
      home: dstHome,
      dshHome: dstDsh,
      mode: 'replace',
      ensureWorkspace: async () => 'ws-rebound-async',
      beforeSwapHook: async () => {
        hookCalls += 1
        // 1st call: main swap; 2nd call: before reading state in rebind; 3rd call: right before replaceFile
        if (hookCalls >= 3) {
          throw new Error('async write lease lost before rebind replace')
        }
      },
    })
    assert.equal(res.ok, true)
    assert.equal(
      res.warnings?.some(w => /async write lease lost before rebind replace/i.test(w)),
      true,
    )
    const diskState = JSON.parse(readFileSync(join(dstHome, 'state.json'), 'utf8'))
    assert.equal(diskState.workspaceId, undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('merge restore preserves script-stores for newly added room whose ID shares prefix with a skipped room', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-merge-room-prefix-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    mkdirSync(join(srcHome, 'script-stores'), { recursive: true })
    mkdirSync(join(dstHome, 'script-stores'), { recursive: true })

    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { b1: { id: 'b1', name: 'LocalBot' } },
      rooms: { roomA: { id: 'roomA', name: 'Local Room A', members: ['b1'] } },
    }, null, 2))

    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { b1: { id: 'b1', name: 'ArchiveBot' }, b2: { id: 'b2', name: 'NewBot' } },
      rooms: {
        roomA: { id: 'roomA', name: 'Archive Room A', members: ['b1', 'b2'] },
        'roomA-sub': { id: 'roomA-sub', name: 'New Room A Sub', members: ['b2'] },
      },
    }, null, 2))
    writeFileSync(join(srcHome, 'script-stores', 'group-roomA-b2.json'), JSON.stringify({ from: 'skipped-roomA' }))
    writeFileSync(join(srcHome, 'script-stores', 'group-roomA-sub-b2.json'), JSON.stringify({ from: 'added-roomA-sub' }))
    writeFileSync(join(srcHome, 'script-stores', 'group-roomA-sub-oldMember.json'), JSON.stringify({ from: 'added-roomA-sub-historical' }))

    const backup = await createBackupArchive({ home: srcHome, dshHome: srcDsh, includeSessions: false })
    const res = await restoreBackupArchive({
      archiveBuffer: backup.buffer,
      home: dstHome,
      dshHome: dstDsh,
      mode: 'merge',
    })
    assert.equal(res.ok, true)
    assert.deepEqual(res.report.skippedRooms, ['roomA'])
    assert.deepEqual(res.report.addedRooms, ['roomA-sub'])

    assert.equal(existsSync(join(dstHome, 'script-stores', 'group-roomA-b2.json')), false, 'skipped roomA script store must not be copied')
    assert.equal(
      JSON.parse(readFileSync(join(dstHome, 'script-stores', 'group-roomA-sub-b2.json'), 'utf8')).from,
      'added-roomA-sub',
      'added roomA-sub member script store must be preserved',
    )
    assert.equal(
      JSON.parse(readFileSync(join(dstHome, 'script-stores', 'group-roomA-sub-oldMember.json'), 'utf8')).from,
      'added-roomA-sub-historical',
      'added roomA-sub historical script store must not be skipped by roomA prefix',
    )
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('offline replace restore preserves existing local backup-config.json even when archive contains backup-config.json', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-replace-bcfg-'))
  try {
    const srcDsh = join(root, 'src-dsh')
    const srcHome = join(srcDsh, 'bot')
    const dstDsh = join(root, 'dst-dsh')
    const dstHome = join(dstDsh, 'bot')
    const freshDsh = join(root, 'fresh-dsh')
    const freshHome = join(freshDsh, 'bot')
    mkdirSync(srcHome, { recursive: true })
    mkdirSync(dstHome, { recursive: true })

    writeFileSync(join(srcHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { a: { id: 'a', name: 'ArchiveBot' } },
      rooms: {},
    }, null, 2))
    writeFileSync(join(srcHome, 'backup-config.json'), JSON.stringify({
      version: 1,
      target: 's3',
      s3: { endpoint: 'https://archive-s3.example.test', bucket: 'arch', region: 'us-east-1' },
      schedule: { enabled: true, interval: 'daily', retention: 7 },
    }, null, 2))

    const localCfg = {
      version: 1,
      target: 'webdav',
      webdav: { url: 'https://local-dav.example.test/ds-bot', username: 'alice' },
      schedule: { enabled: true, interval: '12h', retention: 14 },
    }
    writeFileSync(join(dstHome, 'state.json'), JSON.stringify({
      version: 1,
      bots: { old: { id: 'old', name: 'OldBot' } },
      rooms: {},
    }, null, 2))
    writeFileSync(join(dstHome, 'backup-config.json'), JSON.stringify(localCfg, null, 2))

    const backup = await createBackupArchive({ home: srcHome, dshHome: srcDsh, includeSessions: false })

    // 1. Replace into existing home preserves local backup-config.json verbatim.
    const res1 = await restoreBackupArchive({
      archiveBuffer: backup.buffer,
      home: dstHome,
      dshHome: dstDsh,
      mode: 'replace',
    })
    assert.equal(res1.ok, true)
    const preserved = JSON.parse(readFileSync(join(dstHome, 'backup-config.json'), 'utf8'))
    assert.deepEqual(preserved, localCfg)

    // 2. Replace into fresh home (no local backup-config.json) writes sanitized disabled archive copy.
    const res2 = await restoreBackupArchive({
      archiveBuffer: backup.buffer,
      home: freshHome,
      dshHome: freshDsh,
      mode: 'replace',
    })
    assert.equal(res2.ok, true)
    const sanitized = JSON.parse(readFileSync(join(freshHome, 'backup-config.json'), 'utf8'))
    assert.equal(sanitized.target, 'local')
    assert.equal(sanitized.schedule.enabled, false)
    assert.equal(sanitized.schedule.retention, 7)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('createZipFile streams async iterable entries and invokes cleanup immediately after each entry', async () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-zip-stream-clean-'))
  try {
    const outZip = join(root, 'streamed.zip')
    const events = []
    let activeTempFiles = 0
    let maxActiveTempFiles = 0

    async function* generateEntries() {
      for (let i = 1; i <= 3; i += 1) {
        const tmpFile = join(root, `snap-${i}.txt`)
        writeFileSync(tmpFile, `session payload ${i}`.repeat(100))
        activeTempFiles += 1
        maxActiveTempFiles = Math.max(maxActiveTempFiles, activeTempFiles)
        events.push(`yield:${i}`)
        yield {
          name: `dsh-home/sessions/grp/s${i}/session.v4.jsonl`,
          filePath: tmpFile,
          cleanup: () => {
            rmSync(tmpFile, { force: true })
            activeTempFiles -= 1
            events.push(`clean:${i}`)
          },
        }
      }
      yield { name: 'manifest.json', data: Buffer.from('{"ok":true}\n') }
    }

    const res = await createZipFile(outZip, generateEntries())
    assert.equal(res.entryCount, 4)
    assert.equal(activeTempFiles, 0)
    assert.equal(maxActiveTempFiles, 1, 'only one temporary snapshot file should exist at a time during ZIP streaming')
    assert.deepEqual(events, ['yield:1', 'clean:1', 'yield:2', 'clean:2', 'yield:3', 'clean:3'])
    const verified = await verifyZipFile(outZip)
    assert.equal(verified.ok, true)
    assert.equal(verified.entryCount, 4)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})












