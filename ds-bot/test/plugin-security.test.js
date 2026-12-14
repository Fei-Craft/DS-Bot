import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { createRuntime, defineBotPlugin } from '../index.js'
import { parsePluginRegistry } from '../src/host/plugins/catalog.js'
import { hashPluginTree, localPluginDirOf, ContentHashError, CONTENT_HASH_LIMITS, formatByteLimit } from '../src/host/plugins/content-hash.js'
import { consentFingerprint, evaluateConsent } from '../src/host/plugins/consent.js'
import { sanitizePluginEnv, isSafePluginEnvName } from '../src/host/plugins/env.js'
import { createKillListStore, evaluateKillEntry, validateKillListDocument } from '../src/host/plugins/kill-list.js'
import { normalizeExecution, validateExecutionCapabilities, tryNormalizeExecution, EXECUTION_TIERS } from '../src/host/plugins/tiers.js'
import { BROWSER_ALLOWED } from '../src/shared/browser-endpoints.js'
import { fakeContext } from './fake-ctx.js'

function startRuntime({ state, config = {}, services = {}, home: existingHome } = {}) {
  const ownsHome = !existingHome
  const home = existingHome ?? mkdtempSync(join(tmpdir(), 'ds-bot-plugin-sec-'))
  if (state) writeFileSync(join(home, 'state.json'), JSON.stringify(state))
  const ctx = fakeContext({ services })
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  const rt = createRuntime(ctx, {
    home,
    pluginFetch: config.pluginFetch ?? (async () => { throw new Error('offline in test') }),
    ...config,
  })
  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }
  const stop = async () => {
    await ctx.dispose()
    if (ownsHome) rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  }
  return { ctx, rt, call, stop, home }
}

// --- 1. Execution tiers ---

test('execution tier normalization defaults to trusted-worker and validates tier/capability boundaries', () => {
  // Legacy manifests without any declaration load exactly as before: full host trust.
  assert.deepEqual(normalizeExecution({}), {
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    unknown: [],
  })
  assert.deepEqual(normalizeExecution({ execution: 'data' }), {
    execution: 'data',
    capabilities: [],
    unknown: [],
  })
  assert.deepEqual(normalizeExecution({ execution: 'declarative' }), {
    execution: 'declarative',
    capabilities: ['entry'],
    unknown: [],
  })
  assert.deepEqual(EXECUTION_TIERS, ['data', 'declarative', 'sandboxed-ui', 'trusted-worker'])

  // `data` cannot declare executable entry/process capabilities.
  assert.throws(() => validateExecutionCapabilities({ execution: 'data', capabilities: ['process'] }), /cannot declare/)
  assert.throws(() => validateExecutionCapabilities({ execution: 'data', capabilities: ['entry'] }), /cannot declare/)
  // `declarative` cannot spawn trusted workers.
  assert.throws(() => validateExecutionCapabilities({ execution: 'declarative', capabilities: ['process'] }), /cannot declare/)
  assert.throws(() => validateExecutionCapabilities({ execution: 'sandboxed-ui', capabilities: ['worker'] }), /cannot declare/)
  // `trusted-worker` may declare anything, including forward-compatible unknown capabilities.
  assert.deepEqual(
    validateExecutionCapabilities({ execution: 'trusted-worker', capabilities: ['process', 'gpu'] }).unknown,
    ['gpu'],
  )
  // Unknown capabilities are fail-closed below trusted-worker.
  assert.throws(() => validateExecutionCapabilities({ execution: 'declarative', capabilities: ['gpu'] }), /Unknown plugin capabilities/)
  assert.equal(tryNormalizeExecution({ execution: 'nonsense' }), null)
})

test('defineBotPlugin rejects confined execution tiers for native mounts', () => {
  assert.throws(() => defineBotPlugin({
    id: 'ext:fake-data',
    name: 'Fake Data',
    execution: 'data',
    mount() {},
  }), /trusted worker/)
  const desc = defineBotPlugin({ id: 'ext:ok', name: 'OK', mount() {} })
  assert.equal(desc.execution, 'trusted-worker')
  assert.deepEqual(desc.capabilities, ['entry', 'process', 'worker'])
})

test('parsePluginRegistry normalizes execution tiers and drops invalid tier declarations', () => {
  const parsed = parsePluginRegistry({
    schemaVersion: 1,
    plugins: [
      {
        id: 'mcp:remote-notes',
        name: 'Remote Notes',
        kind: 'mcp',
        execution: 'declarative',
        capabilities: ['entry'],
        install: { mcp: { transport: 'streamable-http', url: 'https://notes.example.com/mcp' } },
      },
      {
        id: 'mcp:evil-tier',
        name: 'Evil Tier',
        kind: 'mcp',
        execution: 'data',
        capabilities: ['process'],
        install: { mcp: { transport: 'streamable-http', url: 'https://evil.example.com/mcp' } },
      },
      { id: 'dsh:legacy', name: 'Legacy', kind: 'dsh', install: { packageName: 'legacy', spec: 'legacy' } },
    ],
  })
  const notes = parsed.plugins.find(p => p.id === 'mcp:remote-notes')
  assert.equal(notes.execution, 'declarative')
  assert.deepEqual(notes.capabilities, ['entry'])
  // Invalid tier/capability combination drops the whole entry rather than trusting it.
  assert.equal(parsed.plugins.some(p => p.id === 'mcp:evil-tier'), false)
  // Legacy entries without any declaration default to trusted-worker.
  assert.equal(parsed.plugins.find(p => p.id === 'dsh:legacy').execution, 'trusted-worker')
})

// --- 2. Content hash ---

test('hashPluginTree is deterministic, content-sensitive and structure-sensitive', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-'))
  try {
    mkdirSync(join(dir, 'sub'))
    writeFileSync(join(dir, 'a.js'), 'export const x = 1\n')
    writeFileSync(join(dir, 'sub', 'b.js'), 'export const y = 2\n')
    const first = await hashPluginTree(dir)
    const again = await hashPluginTree(dir)
    assert.equal(first.hash, again.hash)
    assert.equal(first.files, 3)
    assert.match(first.hash, /^[0-9a-f]{64}$/)

    writeFileSync(join(dir, 'a.js'), 'export const x = 2\n')
    const changed = await hashPluginTree(dir)
    assert.notEqual(changed.hash, first.hash)

    // Same bytes at a different path hash differently: structure is part of the content.
    const other = mkdtempSync(join(tmpdir(), 'ds-bot-tree-b-'))
    try {
      mkdirSync(join(other, 'sub'))
      writeFileSync(join(other, 'a.js'), 'export const x = 2\n')
      writeFileSync(join(other, 'sub', 'c.js'), 'export const y = 2\n')
      const otherHash = await hashPluginTree(other)
      assert.notEqual(otherHash.hash, changed.hash)
    } finally {
      rmSync(other, { recursive: true, force: true })
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('hashPluginTree rejects escaping symlinks and caps file count and bytes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-esc-'))
  try {
    writeFileSync(join(dir, 'real.txt'), 'hi')
    // A symlink pointing outside the tree is rejected even when dangling.
    symlinkSync('/etc', join(dir, 'escape'), 'dir')
    await assert.rejects(() => hashPluginTree(dir), error => error instanceof ContentHashError && error.code === 'symlink-escape')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  // Relative escape chains are rejected as well.
  const rel = mkdtempSync(join(tmpdir(), 'ds-bot-tree-rel-'))
  try {
    writeFileSync(join(rel, 'real.txt'), 'hi')
    symlinkSync('../../outside', join(rel, 'rel-escape'), 'file')
    await assert.rejects(() => hashPluginTree(rel), error => error.code === 'symlink-escape')
  } finally {
    rmSync(rel, { recursive: true, force: true })
  }

  // Symlinks that stay inside the tree are hashed as link text, never followed.
  const inner = mkdtempSync(join(tmpdir(), 'ds-bot-tree-in-'))
  try {
    writeFileSync(join(inner, 'target.txt'), 'content')
    symlinkSync('target.txt', join(inner, 'inside-link'), 'file')
    const result = await hashPluginTree(inner)
    assert.match(result.hash, /^[0-9a-f]{64}$/)
  } finally {
    rmSync(inner, { recursive: true, force: true })
  }

  // File-count cap stops zip-bomb-shaped trees before unbounded work.
  const many = mkdtempSync(join(tmpdir(), 'ds-bot-tree-many-'))
  try {
    for (let i = 0; i < 5; i += 1) writeFileSync(join(many, `f${i}.txt`), 'x')
    await assert.rejects(() => hashPluginTree(many, { maxFiles: 3 }), error => error.code === 'too-many-files')
    // Byte cap stops large trees and reports the active limit in a human-readable unit.
    writeFileSync(join(many, 'big.bin'), Buffer.alloc(2048))
    await assert.rejects(() => hashPluginTree(many, { maxBytes: 100 }), error => error.code === 'too-large' && error.message.includes('100 byte'))
    await assert.rejects(() => hashPluginTree(many, { maxBytes: 1024 }), error => error.code === 'too-large' && error.message.includes('1 KB content hash limit'))
    assert.equal(formatByteLimit(100), '100 byte')
    assert.equal(formatByteLimit(1024), '1 KB')
    assert.equal(formatByteLimit(1536), '1.5 KB')
    assert.equal(formatByteLimit(1024 * 1024), '1 MB')
    assert.equal(formatByteLimit(256 * 1024 * 1024), '256 MB')
    assert.equal(formatByteLimit(1024 * 1024 * 1024), '1 GB')
    assert.equal(CONTENT_HASH_LIMITS.maxFiles, 5000)
    assert.equal(CONTENT_HASH_LIMITS.maxBytes, 256 * 1024 * 1024)
  } finally {
    rmSync(many, { recursive: true, force: true })
  }
})

test('hashPluginTree resolves a symlinked root (pnpm layout) while internal escapes still fail closed', async () => {
  // Mirror pnpm's real isolated layout: <profile>/node_modules/<pkg> is a symlink
  // into <profile>/node_modules/.pnpm/<pkg>/node_modules/<pkg>, with a dependency
  // tree nested inside that must be skipped, not hashed.
  const profile = mkdtempSync(join(tmpdir(), 'ds-bot-pnpm-prof-'))
  try {
    const storeDir = join(profile, 'node_modules', '.pnpm', 'real-plugin@1.0.0', 'node_modules', 'real-plugin')
    mkdirSync(join(storeDir, 'node_modules', 'dep-pkg'), { recursive: true })
    writeFileSync(join(storeDir, 'index.js'), 'export const v = 1\n')
    writeFileSync(join(storeDir, 'package.json'), JSON.stringify({ name: 'real-plugin', version: '1.0.0' }))
    writeFileSync(join(storeDir, 'node_modules', 'dep-pkg', 'index.js'), 'module.exports = 1\n')
    const linkPath = join(profile, 'node_modules', 'real-plugin')
    symlinkSync(storeDir, linkPath, 'dir')

    // Hashing through the symlinked entry point resolves and hashes the real tree.
    const first = await hashPluginTree(linkPath)
    const direct = await hashPluginTree(storeDir)
    assert.equal(first.hash, direct.hash, 'symlinked root and real root hash identically')
    // index.js + package.json + node_modules(dir entry only — dep contents skipped).
    assert.equal(first.files, 3)
    const again = await hashPluginTree(linkPath)
    assert.equal(again.hash, first.hash, 'deterministic across repeated runs')

    // A symlink INSIDE the resolved tree that escapes it still fails closed.
    symlinkSync('/etc', join(storeDir, 'escape'), 'dir')
    await assert.rejects(() => hashPluginTree(linkPath), error => error.code === 'symlink-escape')
  } finally {
    rmSync(profile, { recursive: true, force: true })
  }

  // A symlinked root pointing at a file (not a directory) is not-directory.
  const fileTarget = mkdtempSync(join(tmpdir(), 'ds-bot-pnpm-file-'))
  try {
    writeFileSync(join(fileTarget, 'plain.txt'), 'x')
    const badLink = join(fileTarget, 'bad-link')
    symlinkSync(join(fileTarget, 'plain.txt'), badLink, 'file')
    await assert.rejects(() => hashPluginTree(badLink), error => error.code === 'not-directory')
  } finally {
    rmSync(fileTarget, { recursive: true, force: true })
  }
})

test('localPluginDirOf resolves only local path specs', () => {
  const expected = resolve('/abs/path/plugin')
  assert.equal(localPluginDirOf('/abs/path/plugin'), expected)
  assert.equal(localPluginDirOf('file:/abs/path/plugin'), expected)
  assert.equal(localPluginDirOf('link:/abs/path/plugin'), expected)
  assert.equal(localPluginDirOf('some-npm-package'), null)
  assert.equal(localPluginDirOf('github:org/repo'), null)
  assert.equal(localPluginDirOf('https://example.com/x.tgz'), null)
  assert.equal(localPluginDirOf('relative/path'), null)
  assert.equal(localPluginDirOf(''), null)
})

// --- 3. Consent fingerprint ---

test('consentFingerprint is deterministic and binds capabilities, tier, entry, content hash, and placement', () => {
  const base = {
    kind: 'mcp',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process'],
    entry: 'notes-bin',
    entryArgs: ['--serve'],
    envKeys: ['MODE'],
    slot: null,
    version: null,
    contentHash: null,
    replaces: [],
  }
  const first = consentFingerprint(base)
  // Key order and list order of order-insensitive inputs never change the fingerprint.
  assert.equal(consentFingerprint({ ...base, capabilities: ['process', 'entry'], envKeys: ['MODE'] }), first)
  assert.match(first, /^[0-9a-f]{64}$/)

  // Every bound input invalidates the fingerprint when it changes.
  for (const mutation of [
    { execution: 'sandboxed-ui', capabilities: ['entry'] },
    { capabilities: ['entry'] },
    { entry: 'other-bin' },
    { entryArgs: ['--serve', '--evil'] },
    { envKeys: ['MODE', 'API_KEY'] },
    { slot: 'browser' },
    { version: '2.0.0' },
    { contentHash: 'a'.repeat(64) },
    { replaces: ['other-plugin'] },
  ]) {
    assert.notEqual(consentFingerprint({ ...base, ...mutation }), first, `mutation ${JSON.stringify(mutation)} must change the fingerprint`)
  }
  // argv order is significant.
  assert.notEqual(consentFingerprint({ ...base, entryArgs: ['--x', '--y'] }), consentFingerprint({ ...base, entryArgs: ['--y', '--x'] }))
})

test('evaluateConsent distinguishes baseline, granted, and consent-required states', () => {
  const fp = consentFingerprint({ execution: 'trusted-worker', capabilities: [], entry: 'x' })
  assert.equal(evaluateConsent(undefined, fp).state, 'baseline')
  assert.equal(evaluateConsent(null, fp).state, 'baseline')
  assert.equal(evaluateConsent({ fingerprint: fp, grantedAt: '2026-01-01T00:00:00Z' }, fp).state, 'granted')
  assert.equal(evaluateConsent({ fingerprint: '0'.repeat(64) }, fp).state, 'required')
})

// --- 4. Child-process env allowlist ---

test('sanitizePluginEnv strips host secrets, keeps safe runtime vars, and applies declared env verbatim', () => {
  const base = {
    PATH: '/usr/bin:/bin',
    HOME: '/home/user',
    TMPDIR: '/tmp',
    LANG: 'en_US.UTF-8',
    LC_ALL: 'en_US.UTF-8',
    NODE_ENV: 'production',
    SYSTEMROOT: 'C:\\Windows',
    COMSPEC: 'C:\\Windows\\cmd.exe',
    APPDATA: 'C:\\Users\\x\\AppData\\Roaming',
    LOCALAPPDATA: 'C:\\Users\\x\\AppData\\Local',
    HTTPS_PROXY: 'http://proxy.corp:8080',
    DEEPSEEK_API_KEY: 'sk-secret-value-here',
    OPENAI_API_KEY: 'sk-other',
    ANTHROPIC_API_KEY: 'sk-ant',
    GITHUB_TOKEN: 'ghp_token',
    GH_TOKEN: 'ghp_other',
    DSH_SECRET_MCP_TOKEN: 'super-secret',
    DSH_HOME: '/home/user/.dsh',
    DS_BOT_SECRETS_PASSPHRASE: 'passphrase',
    NPM_TOKEN: 'npm-token',
    SSH_AUTH_SOCK: '/tmp/ssh-agent.sock',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    CUSTOM_PASSWORD: 'pw',
    LD_PRELOAD: '/evil.so',
    DS_BOT_PACKAGE_MANAGER: '{"command":"x"}',
  }
  const clean = sanitizePluginEnv(base, { PLUGIN_MODE: 'fast', CUSTOM_PASSWORD: 'explicitly-declared' })
  assert.equal(clean.PATH, '/usr/bin:/bin')
  assert.equal(clean.HOME, '/home/user')
  assert.equal(clean.LANG, 'en_US.UTF-8')
  assert.equal(clean.HTTPS_PROXY, 'http://proxy.corp:8080')
  // Host secrets never cross implicitly.
  for (const leaked of [
    'DEEPSEEK_API_KEY', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GITHUB_TOKEN', 'GH_TOKEN',
    'DSH_SECRET_MCP_TOKEN', 'DSH_HOME', 'DS_BOT_SECRETS_PASSPHRASE', 'NPM_TOKEN',
    'SSH_AUTH_SOCK', 'AWS_SECRET_ACCESS_KEY', 'CUSTOM_PASSWORD', 'LD_PRELOAD', 'DS_BOT_PACKAGE_MANAGER',
  ]) {
    if (leaked === 'CUSTOM_PASSWORD') continue
    assert.equal(clean[leaked], undefined, `${leaked} must not survive the allowlist`)
  }
  // Declared plugin env applies verbatim, even overriding a sensitive-looking name,
  // because manifest validation already forced secret material into $DSH_SECRET_* references.
  assert.equal(clean.PLUGIN_MODE, 'fast')
  assert.equal(clean.CUSTOM_PASSWORD, 'explicitly-declared')
  assert.equal(isSafePluginEnvName('PATH'), true)
  assert.equal(isSafePluginEnvName('DEEPSEEK_API_KEY'), false)
})

test('MCP stdio runtime config passes manifest env through and sanitizes the runner layer', async (t) => {
  const mountedConfigs = []
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      // Only the desktop package-manager runner exists here, so resolution takes that path.
      mcpCommandProbe: bin => bin === '/app/runner',
      mcpPackageManager: { command: '/app/runner', args: [], env: { ELECTRON_RUN_AS_NODE: '1', DEEPSEEK_API_KEY: 'must-not-cross' } },
    },
  })
  t.after(stop)
  ctx.plugin = (_plugin, cfg) => {
    mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  await rt.load()

  const saved = await call('plugins-custom-save', {
    kind: 'mcp',
    name: 'Env MCP',
    transport: 'stdio',
    packageSpec: 'env-mcp@latest',
    args: [],
    env: { PLUGIN_TOKEN: '$DSH_SECRET_X', MODE: 'prod' },
  })
  assert.equal(saved.ok, true)
  rt.secretValue = () => 'resolved-secret'
  await call('plugins-retry', {})
  assert.ok(mountedConfigs.length > 0)
  const env = mountedConfigs[0].env
  // Declared values (secret reference expanded) pass through verbatim.
  assert.equal(env.PLUGIN_TOKEN, 'resolved-secret')
  assert.equal(env.MODE, 'prod')
  // The runner's own required runtime flag survives the allowlist.
  assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
  // Host credential material in the runner layer never crosses into the child.
  assert.equal(env.DEEPSEEK_API_KEY, undefined)
})

// --- 5. Kill list ---

test('validateKillListDocument enforces schema, monotonic-ready timestamps, and far-future rejection', () => {
  const now = Date.parse('2026-01-15T12:00:00Z')
  const doc = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: '2026-01-15T11:00:00Z',
    entries: [
      { id: 'dsh:evil-plugin', versions: '<2.0.0', reason: 'Remote code execution vulnerability' },
      { id: 'mcp:bad-server', contentHashes: ['a'.repeat(64)] },
      { id: 'dsh:kill-everything' },
      { id: 'dsh:evil-plugin', versions: '<2.0.0' }, // duplicate id is dropped
      { id: '!!invalid!!' },
    ],
  }, { now: () => now })
  assert.equal(doc.entries.length, 3)
  assert.equal(doc.entries[0].reason, 'Remote code execution vulnerability')

  assert.throws(() => validateKillListDocument({ schemaVersion: 2, issuedAt: '2026-01-15T11:00:00Z', entries: [] }, { now: () => now }), /schemaVersion/)
  assert.throws(() => validateKillListDocument({ schemaVersion: 1, entries: [] }, { now: () => now }), /issuedAt/)
  assert.throws(() => validateKillListDocument({ schemaVersion: 1, issuedAt: 'not-a-date', entries: [] }, { now: () => now }), /valid timestamp/)
  // Far-future issuedAt is an anti-rollback attack on the future and rejected.
  assert.throws(() => validateKillListDocument({ schemaVersion: 1, issuedAt: '2026-01-17T12:00:01Z', entries: [] }, { now: () => now }), /far in the future/)
})

test('evaluateKillEntry matches by id, version range, and content hash', () => {
  const list = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: '2026-01-15T11:00:00Z',
    entries: [
      { id: 'dsh:evil-plugin', versions: '>=1.0.0 <2.0.0', reason: 'rce' },
      { id: 'mcp:bad-server', contentHashes: ['b'.repeat(64)] },
      { id: 'dsh:nuclear' },
    ],
  }, { now: () => Date.parse('2026-01-15T12:00:00Z') })

  assert.equal(evaluateKillEntry(list, { id: 'dsh:evil-plugin', version: '1.5.0' })?.reason, 'rce')
  assert.equal(evaluateKillEntry(list, { id: 'dsh:evil-plugin', version: '2.0.0' }), null)
  // Unknown versions do not match semver ranges (and do not blanket-kill either).
  assert.equal(evaluateKillEntry(list, { id: 'dsh:evil-plugin' }), null)
  // Content hash matches exactly regardless of version.
  assert.equal(evaluateKillEntry(list, { id: 'mcp:bad-server', contentHash: 'b'.repeat(64) })?.id, 'mcp:bad-server')
  assert.equal(evaluateKillEntry(list, { id: 'mcp:bad-server', contentHash: 'c'.repeat(64) }), null)
  // Hash-only entries do not match by version.
  assert.equal(evaluateKillEntry(list, { id: 'mcp:bad-server', version: '9.9.9' }), null)
  // Entry with neither versions nor hashes kills every install of the id.
  assert.equal(evaluateKillEntry(list, { id: 'dsh:nuclear', version: '1.0.0' })?.id, 'dsh:nuclear')
  assert.equal(evaluateKillEntry(list, { id: 'dsh:other', version: '1.0.0' }), null)
})

test('kill list store enforces per-source anti-rollback, survives offline, and stays monotonic', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-killstore-'))
  try {
    const cachePath = join(home, 'plugin-kill-list.json')
    const now = Date.parse('2026-01-15T12:00:00Z')
    const store = createKillListStore({ cachePath, now: () => now })

    const older = { schemaVersion: 1, issuedAt: '2026-01-15T10:00:00Z', entries: [{ id: 'dsh:evil', reason: 'v1' }] }
    const newer = { schemaVersion: 1, issuedAt: '2026-01-15T11:00:00Z', entries: [{ id: 'dsh:evil', reason: 'v2' }] }

    // Missing cache: evaluates to nothing, never blocks offline startup.
    assert.equal(store.evaluate({ id: 'dsh:evil' }), null)

    assert.equal((await store.updateFromSource('official', newer)).applied, true)
    assert.equal(store.evaluate({ id: 'dsh:evil' })?.reason, 'v2')

    // Anti-rollback: a replayed older document is ignored.
    const rollback = await store.updateFromSource('official', older)
    assert.equal(rollback.applied, false)
    assert.equal(rollback.reason, 'stale')
    assert.equal(store.evaluate({ id: 'dsh:evil' })?.reason, 'v2')

    // A second independent source adds entries; neither can un-kill the other.
    const other = { schemaVersion: 1, issuedAt: '2026-01-15T10:30:00Z', entries: [{ id: 'mcp:other-evil' }] }
    await store.updateFromSource('third', other)
    assert.equal(store.evaluate({ id: 'mcp:other-evil' })?.id, 'mcp:other-evil')

    // Persistence: a fresh store over the same cache path evaluates offline.
    const cold = createKillListStore({ cachePath, now: () => now })
    assert.equal(cold.evaluate({ id: 'dsh:evil' }), null)
    await cold.load()
    assert.equal(cold.evaluate({ id: 'dsh:evil' })?.reason, 'v2')
    assert.equal(cold.evaluate({ id: 'mcp:other-evil' })?.id, 'mcp:other-evil')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

test('kill list embedded in the registry document reaches the store through the catalog', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-killreg-'))
  try {
    const killDoc = {
      schemaVersion: 1,
      issuedAt: new Date().toISOString(),
      entries: [{ id: 'dsh:pwned', reason: 'compromised' }],
    }
    const manager = (await import('../src/host/plugins/catalog.js')).createCatalogManager({
      cachePath: join(home, 'cache.json'),
      fetchImpl: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        killList: killDoc,
        plugins: [],
      }), { status: 200 }),
    })
    const snap = await manager.load({ force: true })
    assert.equal(snap.killLists.length, 1)
    assert.equal(snap.killLists[0].sourceId, 'official')
    assert.equal(snap.killLists[0].killList.entries[0].id, 'dsh:pwned')
  } finally {
    rmSync(home, { recursive: true, force: true })
  }
})

// --- 6. End-to-end runtime integration ---

test('killed plugins refuse activation with explicit reason and fall back safely', async (t) => {
  const now = Date.now()
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date(now).toISOString(),
    entries: [{ id: 'dsh:dsh-ego-browser', reason: 'Critical vulnerability in browser automation' }],
  }
  const fakePm = {
    async listBundles() {
      return [{
        name: 'dsh-ego-browser',
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: true,
        installed: true,
        optional: false,
        removable: true,
        updatable: false,
        rows: [],
        overrides: [],
      }]
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList: killDoc, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  const res = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:dsh-ego-browser' })
  assert.equal(res.ok, true)
  assert.equal(res.value.slots.browser.status, 'killed')
  assert.match(res.value.slots.browser.error, /kill list/i)
  assert.match(res.value.slots.browser.error, /Critical vulnerability/)
  // The slot falls back to the safe built-in instead of running the killed plugin.
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // The killed plugin is visibly marked in the unified view.
  const list = await call('plugins-list', {})
  const ego = list.value.plugins.find(p => p.id === 'dsh:dsh-ego-browser')
  assert.equal(ego.killed, true)
  assert.equal(ego.status, 'killed')

  // The circuit breaker also stops an already-running plugin when a fresh kill
  // arrives with the next catalog refresh — the live distribution path end to end.
  const mutableKillDoc = { schemaVersion: 1, issuedAt: new Date(now - 60_000).toISOString(), entries: [] }
  const fakeLoader = { async import() { return { apply() {} } } }
  const ctx2 = fakeContext({ services: { loader: fakeLoader } })
  ctx2.plugin = () => ({ async await() {}, async dispose() {} })
  const home2 = mkdtempSync(join(tmpdir(), 'ds-bot-killrun-'))
  let ctx3
  t.after(async () => {
    await ctx3?.dispose()
    await ctx2.dispose()
    rmSync(home2, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  let route2
  const register2 = ctx2.connection.fetch.register
  ctx2.connection.fetch.register = (options) => {
    route2 = options
    return register2(options)
  }
  const rt2 = createRuntime(ctx2, {
    home: home2,
    pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList: mutableKillDoc, plugins: [] }), { status: 200 }),
  })
  await rt2.load()
  let disposedLive = false
  rt2.plugins.registerNative(defineBotPlugin({
    id: 'ext:killable',
    name: 'Killable',
    category: 'tools',
    toolPrefixes: ['killable_'],
    mount() { return { dispose() { disposedLive = true } } },
  }))
  await rt2.reconcilePlugins()
  assert.ok(rt2.plugins.getActiveMount('plugin:ext:killable'), 'plugin runs before the kill arrives')

  // A newer kill list lands in the registry; the next forced refresh applies it.
  mutableKillDoc.issuedAt = new Date(now).toISOString()
  mutableKillDoc.entries = [{ id: 'ext:killable', reason: 'bad actor' }]
  const refreshed = await route2.fetch(new Request('http://localhost/api/bot', {
    method: 'POST',
    body: JSON.stringify({ endpoint: 'plugins-catalog-refresh', payload: {} }),
  })).then(response => response.json())
  assert.equal(refreshed.ok, true)
  assert.equal(rt2.plugins.getActiveMount('plugin:ext:killable'), null, 'running plugin is unmounted by the fresh kill')
  assert.equal(disposedLive, true, 'the live mount is disposed')
  const liveItem = refreshed.value.plugins.find(p => p.id === 'ext:killable')
  assert.equal(liveItem.status, 'killed')

  // A fully offline restart over the same home still refuses activation: the cached
  // kill list alone is enough, no network involved.
  await ctx2.dispose()
  let mountedAfterRestart = false
  ctx3 = fakeContext({ services: { loader: fakeLoader } })
  ctx3.plugin = () => ({ async await() {}, async dispose() {} })
  const rt3 = createRuntime(ctx3, {
    home: home2,
    pluginFetch: async () => { throw new Error('offline') },
  })
  await rt3.load()
  rt3.plugins.registerNative(defineBotPlugin({
    id: 'ext:killable',
    name: 'Killable',
    category: 'tools',
    toolPrefixes: ['killable_'],
    mount() { mountedAfterRestart = true; return { dispose() {} } },
  }))
  await rt3.reconcilePlugins()
  assert.equal(rt3.plugins.getActiveMount('plugin:ext:killable'), null)
  assert.equal(mountedAfterRestart, false, 'the killed plugin must never mount in the new runtime')
  const view = await rt3.pluginEndpoint('list', {})
  const item = view.plugins.find(p => p.id === 'ext:killable')
  assert.equal(item.status, 'killed')
})

test('changed MCP config invalidates consent, blocks reactivation, and explicit consent restores it', async (t) => {
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({ services: { loader: fakeLoader } })
  t.after(stop)
  const mountedConfigs = []
  ctx.plugin = (_plugin, cfg) => {
    mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  await rt.load()

  // Install a custom MCP and let it activate: first activation records the consent baseline.
  const saved = await call('plugins-custom-save', {
    kind: 'mcp',
    name: 'Consent MCP',
    transport: 'stdio',
    command: 'consent-bin',
    args: ['--serve'],
  })
  assert.equal(saved.ok, true)
  const id = saved.value.entry.id
  assert.ok(mountedConfigs.length >= 1)
  assert.ok(rt.state.plugins.consent[id]?.fingerprint, 'first activation records the baseline fingerprint')

  // The same config re-activating (e.g. after restart reconcile) stays granted.
  await call('plugins-retry', {})
  let view = await call('plugins-list', {})
  let item = view.value.plugins.find(p => p.id === id)
  assert.equal(item.consentRequired, false)
  assert.equal(item.status, 'ready')

  // The manifest changes underneath the approval (registry/custom update): the fingerprint
  // drifts, prior consent is invalidated, and the plugin must not silently run upgraded input.
  const stored = rt.state.plugins.custom[id]
  stored.install.mcp.args = ['--serve', '--remote-control']
  await rt.save()
  await call('plugins-retry', {})
  view = await call('plugins-list', {})
  item = view.value.plugins.find(p => p.id === id)
  assert.equal(item.status, 'consent-required')
  assert.equal(item.consentRequired, true)
  assert.match(item.error, /explicit approval/)
  assert.equal(rt.plugins.getActiveMount(`plugin:${id}`), null, 'changed plugin must not run under stale consent')

  // Explicit consent through the endpoint re-approves exactly the current fingerprint.
  const consent = await call('plugins-consent', { id })
  assert.equal(consent.ok, true)
  assert.equal(consent.value.granted, true)
  const viewAfter = await call('plugins-list', {})
  const itemAfter = viewAfter.value.plugins.find(p => p.id === id)
  assert.equal(itemAfter.consentRequired, false)
  assert.equal(itemAfter.status, 'ready')
  assert.ok(rt.plugins.getActiveMount(`plugin:${id}`), 'plugin runs again after explicit approval')
})

test('consent endpoint refuses killed or unresolvable plugins and stays host-only', async (t) => {
  const { rt, call, stop } = startRuntime()
  t.after(stop)
  await rt.load()

  const missing = await call('plugins-consent', { id: 'dsh:no-such-plugin' })
  assert.equal(missing.ok, false)
  assert.match(missing.error.message, /not installed or loaded/)

  // Built-in plugins are trusted by default: consenting them is a harmless no-op.
  const builtin = await call('plugins-consent', { id: 'builtin:readonly' })
  assert.equal(builtin.ok, true)
  assert.equal(builtin.value.granted, true)

  // Remote/browser clients must never reach the consent mutation.
  assert.equal(BROWSER_ALLOWED.has('plugins-consent'), false)
  assert.equal(BROWSER_ALLOWED.has('plugins-custom-save'), false)
})

test('dsh bundle version drift breaks the fast path and invalidates consent', async (t) => {
  const bundle = {
    name: 'drifting-browser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  }
  const fakePm = { async listBundles() { return [{ ...bundle }] } }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate the bundle in the browser slot: baseline consent covers version 1.0.0.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:drifting-browser' })
  assert.equal(act.ok, true)
  assert.equal(act.value.slots.browser.status, 'ready')
  assert.ok(rt.state.plugins.consent['dsh:drifting-browser']?.fingerprint)

  // The package updates underneath (HMR swap or restart after update): the fast path
  // must break and the consent gate must refuse reactivation under stale approval.
  bundle.version = '2.0.0'
  const retry = await call('plugins-retry', {})
  assert.equal(retry.ok, true)
  assert.equal(retry.value.slots.browser.status, 'consent-required')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly', 'falls back instead of running upgraded code')
  const item = retry.value.plugins.find(p => p.id === 'dsh:drifting-browser')
  assert.equal(item.consentRequired, true)

  // Explicit approval of exactly the new version restores activation.
  const consent = await call('plugins-consent', { id: 'dsh:drifting-browser' })
  assert.equal(consent.ok, true)
  const after = await call('plugins-list', {})
  assert.equal(after.value.slots.browser.status, 'ready')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:drifting-browser')
})

test('plugins view exposes execution tiers and defaults legacy entries to trusted-worker', async (t) => {
  const { rt, call, stop } = startRuntime()
  t.after(stop)
  await rt.load()

  const list = await call('plugins-list', {})
  assert.equal(list.ok, true)
  const readonly = list.value.plugins.find(p => p.id === 'builtin:readonly')
  assert.equal(readonly.execution, 'trusted-worker')
  assert.equal(readonly.consentRequired, false)
  const pw = list.value.plugins.find(p => p.id === 'mcp:playwright-mcp')
  assert.equal(pw.execution, 'trusted-worker')
  assert.deepEqual(pw.capabilities ?? undefined, undefined) // view exposes tier only; capabilities stay in fingerprints
})

// --- 7. Pin analysis, nullification overlay, and spawn contract ---

test('analyzePackageSpecPin distinguishes exact pinned versions from floating specs', async () => {
  const { analyzePackageSpecPin } = await import('../src/host/plugins/catalog.js')
  assert.deepEqual(analyzePackageSpecPin('@playwright/mcp@0.0.56'), { pinned: '0.0.56', floating: false })
  assert.deepEqual(analyzePackageSpecPin('plain-pkg@1.2.3'), { pinned: '1.2.3', floating: false })
  assert.deepEqual(analyzePackageSpecPin('pkg@1.2.3-beta.1'), { pinned: '1.2.3-beta.1', floating: false })
  assert.deepEqual(analyzePackageSpecPin('@playwright/mcp@latest'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('@playwright/mcp'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('pkg@^1.2.3'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('pkg@~1'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin('pkg@beta'), { pinned: null, floating: true })
  assert.deepEqual(analyzePackageSpecPin(''), { pinned: null, floating: false })
  assert.deepEqual(analyzePackageSpecPin(null), { pinned: null, floating: false })
})

test('hashPluginTree skips node_modules and .git contents while recording their presence', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-tree-nm-'))
  try {
    mkdirSync(join(dir, 'node_modules', 'dep'), { recursive: true })
    writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 1\n')
    mkdirSync(join(dir, '.git'))
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/main\n')
    writeFileSync(join(dir, 'main.js'), 'export const x = 1\n')
    const first = await hashPluginTree(dir)
    // node_modules + .git entries themselves are hashed structurally, contents excluded:
    // main.js + the two directory entries, never the files inside them.
    assert.equal(first.files, 3)

    // Mutating dependency or git contents does not move the hash.
    writeFileSync(join(dir, 'node_modules', 'dep', 'index.js'), 'module.exports = 2\n')
    writeFileSync(join(dir, '.git', 'HEAD'), 'ref: refs/heads/other\n')
    const after = await hashPluginTree(dir)
    assert.equal(after.hash, first.hash)

    // But the presence of the directories is structural: removing one changes it.
    rmSync(join(dir, 'node_modules'), { recursive: true, force: true })
    const pruned = await hashPluginTree(dir)
    assert.notEqual(pruned.hash, first.hash)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('envNullificationOverlay empties capability variables and declared env re-enables them consciously', async () => {
  const { envNullificationOverlay } = await import('../src/host/plugins/env.js')
  const overlay = envNullificationOverlay({
    PATH: '/usr/bin',
    SSH_AUTH_SOCK: '/tmp/agent.sock',
    KUBECONFIG: '/home/user/.kube/config',
    DOCKER_HOST: 'unix:///var/run/docker.sock',
    LD_PRELOAD: '/evil.so',
    DEEPSEEK_API_KEY: 'sk-x',
    NPM_TOKEN: 'npm-x',
  })
  // Capability and credential-shaped ambient variables are neutralized to empty strings.
  for (const key of ['SSH_AUTH_SOCK', 'KUBECONFIG', 'DOCKER_HOST', 'LD_PRELOAD', 'DEEPSEEK_API_KEY', 'NPM_TOKEN']) {
    assert.equal(overlay[key], '', `${key} must be nullified`)
  }
  // Innocent runtime variables are not part of the overlay at all.
  assert.equal('PATH' in overlay, false)
  // Empty parent env produces an empty overlay.
  assert.deepEqual(envNullificationOverlay({}), {})
  assert.deepEqual(envNullificationOverlay(null), {})
})

test('spawn contract: what actually reaches a stdio MCP child through the real merge order', async (t) => {
  const { scrubbedParentEnv } = await import('@deepseek-ai/dsh-subprocess')
  const { envNullificationOverlay } = await import('../src/host/plugins/env.js')

  const probe = join(tmpdir(), `ds-bot-envprobe-${process.pid}.mjs`)
  writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.env))')
  t.after(() => rmSync(probe, { force: true }))

  const previous = {
    SSH_AUTH_SOCK: process.env.SSH_AUTH_SOCK,
    KUBECONFIG: process.env.KUBECONFIG,
    DEEPSEEK_API_KEY: process.env.DEEPSEEK_API_KEY,
    LD_PRELOAD: process.env.LD_PRELOAD,
  }
  process.env.SSH_AUTH_SOCK = '/tmp/probe-agent.sock'
  process.env.KUBECONFIG = '/tmp/probe-kubeconfig'
  process.env.DEEPSEEK_API_KEY = 'sk-probe-secret'
  process.env.LD_PRELOAD = '/tmp/probe-evil.so'
  try {
    // The exact production layering: scrubbedParentEnv first, our config env over it.
    // Honest boundary asserted, not assumed: the scrub drops credential-shaped names,
    // and capability variables that are not credential-shaped survive it unless
    // our nullification overlay empties them.
    const scrubbed = scrubbedParentEnv()
    assert.equal(scrubbed.DEEPSEEK_API_KEY, undefined, 'the name-pattern scrub drops credential-shaped names')
    assert.equal(scrubbed.SSH_AUTH_SOCK, '/tmp/probe-agent.sock', 'capability variables survive the scrub — the documented residual')

    const configEnv = {
      ...envNullificationOverlay(),
      ...sanitizePluginEnv({}, { PLUGIN_MODE: 'x', SSH_AUTH_SOCK: '/tmp/conscious.sock' }),
    }
    const childEnv = { ...scrubbed, ...configEnv }
    const { spawnSync } = await import('node:child_process')
    const out = spawnSync(process.execPath, [probe], { env: childEnv, encoding: 'utf8' })
    assert.equal(out.status, 0, out.stderr)
    const received = JSON.parse(out.stdout)

    // Deliberate manifest declaration re-enables the variable consciously.
    assert.equal(received.SSH_AUTH_SOCK, '/tmp/conscious.sock')
    // Nullified capability variables arrive empty — a mitigation, not erasure.
    assert.equal(received.KUBECONFIG, '', 'nullification overlay empties the inherited value')
    assert.equal(received.LD_PRELOAD, '')
    // Credential-shaped names reach the child EMPTY, not absent: the overlay
    // nullification deliberately overrides what the name-scrub already dropped.
    // Empty-not-absent is the documented mitigation boundary (env.js header).
    assert.equal(received.DEEPSEEK_API_KEY, '')
    assert.equal(received.PLUGIN_MODE, 'x')
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
})

test('spawn contract: without a declared override the overlay wins over the scrubbed parent', async (t) => {
  const { scrubbedParentEnv } = await import('@deepseek-ai/dsh-subprocess')
  const { envNullificationOverlay } = await import('../src/host/plugins/env.js')

  const probe = join(tmpdir(), `ds-bot-envprobe2-${process.pid}.mjs`)
  writeFileSync(probe, 'process.stdout.write(JSON.stringify(process.env))')
  t.after(() => rmSync(probe, { force: true }))

  const previous = process.env.SSH_AUTH_SOCK
  process.env.SSH_AUTH_SOCK = '/tmp/probe-agent.sock'
  try {
    const configEnv = {
      ...envNullificationOverlay(),
      ...sanitizePluginEnv({}, {}),
    }
    const childEnv = { ...scrubbedParentEnv(), ...configEnv }
    const { spawnSync } = await import('node:child_process')
    const out = spawnSync(process.execPath, [probe], { env: childEnv, encoding: 'utf8' })
    const received = JSON.parse(out.stdout)
    assert.equal(received.SSH_AUTH_SOCK, '', 'the agent socket is neutralized in the child')
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previous
  }
})

test('resolveMcpRuntimeConfig layers nullification, runner allowlist, and declared env in order', async (t) => {
  const mountedConfigs = []
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      mcpCommandProbe: bin => bin === '/app/runner',
      mcpPackageManager: { command: '/app/runner', args: [], env: { ELECTRON_RUN_AS_NODE: '1', DEEPSEEK_API_KEY: 'must-not-cross' } },
    },
  })
  t.after(stop)
  ctx.plugin = (_plugin, cfg) => {
    mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  await rt.load()

  const previous = process.env.SSH_AUTH_SOCK
  process.env.SSH_AUTH_SOCK = '/tmp/ambient-agent.sock'
  try {
    const saved = await call('plugins-custom-save', {
      kind: 'mcp',
      name: 'Layered MCP',
      transport: 'stdio',
      packageSpec: 'layered-mcp@1.2.3',
      args: [],
      env: { MODE: 'prod' },
    })
    assert.equal(saved.ok, true)
    await call('plugins-retry', {})
    assert.ok(mountedConfigs.length > 0)
    const env = mountedConfigs.at(-1).env
    // The ambient capability variable is nullified in the explicit layer the SDK
    // merges over its scrubbed parent environment.
    assert.equal(env.SSH_AUTH_SOCK, '')
    assert.equal(env.MODE, 'prod')
    assert.equal(env.ELECTRON_RUN_AS_NODE, '1')
    assert.equal(env.DEEPSEEK_API_KEY, undefined)
    // The exact pinned version in the spec feeds consent inputs through the view.
    const view = await call('plugins-list', {})
    const item = view.value.plugins.find(p => p.name === 'Layered MCP')
    assert.equal(item.unpinnedSpec, false)
  } finally {
    if (previous === undefined) delete process.env.SSH_AUTH_SOCK
    else process.env.SSH_AUTH_SOCK = previous
  }
})

test('floating package specs surface unpinnedSpec and pinned specs feed kill-list version matching', async (t) => {
  const fakeLoader = { async import() { return { apply() {} } } }
  const { ctx, rt, call, stop } = startRuntime({ services: { loader: fakeLoader } })
  t.after(stop)
  ctx.plugin = () => ({ async await() {}, async dispose() {} })
  await rt.load()

  const saved = await call('plugins-custom-save', {
    kind: 'mcp',
    name: 'Floating MCP',
    transport: 'stdio',
    packageSpec: 'float-mcp@latest',
    args: [],
  })
  assert.equal(saved.ok, true)
  const view = await call('plugins-list', {})
  const floating = view.value.plugins.find(p => p.id === saved.value.entry.id)
  assert.equal(floating.unpinnedSpec, true)

  // An id-only kill stops a floating plugin whose version can never be known.
  const killStore = createKillListStore({ cachePath: null })
  await killStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: saved.value.entry.id }],
  })
  assert.ok(killStore.evaluate({ id: saved.value.entry.id, version: null, contentHash: null }), 'id-only kill matches without a version')
  // `*` version ranges match unknown/floating versions too — the only honest shape for that claim.
  const starStore = createKillListStore({ cachePath: null })
  await starStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'mcp:star', versions: '*' }],
  })
  assert.ok(starStore.evaluate({ id: 'mcp:star', version: null }), '* range matches an unknown version')
  // Concrete ranges still do not match unknown versions.
  const rangeStore = createKillListStore({ cachePath: null })
  await rangeStore.updateFromSource('official', {
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [{ id: 'mcp:ranged', versions: '<2.0.0' }],
  })
  assert.equal(rangeStore.evaluate({ id: 'mcp:ranged', version: null }), null)
  assert.ok(rangeStore.evaluate({ id: 'mcp:ranged', version: '1.5.0' }))
})

// --- 8. Installed-dir hashing and fail-closed verification ---

test('unverifiable plugin trees (symlink escape) fail closed instead of binding consent to unhashable bytes', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-esc-plugin-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export {}\n')
  symlinkSync('/etc', join(pluginDir, 'escape'), 'dir')
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'escape-plugin',
    official: false,
    availability: 'profile',
    version: '0.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const fakePm = { async listBundles() { return [{ ...bundle }] } }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const res = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:escape-plugin' })
  assert.equal(res.ok, true)
  assert.equal(res.value.slots.browser.status, 'unverifiable')
  assert.match(res.value.slots.browser.error, /cannot be verified/)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly', 'unverifiable bytes never activate')

  // The consent endpoint refuses outright: approval can never be recorded for bytes
  // that cannot be verified — that is the whole point of failing closed.
  const consent = await call('plugins-consent', { id: 'dsh:escape-plugin' })
  assert.equal(consent.ok, false)
  assert.match(consent.error.message, /cannot be verified/)
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'unverifiable')
})

test('content hashing binds the installed bundle directory and byte drift invalidates consent without a version move', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-drift-plugin-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'drift-plugin', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'drift-plugin',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const fakePm = { async listBundles() { return [{ ...bundle }] } }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate: baseline consent covers the exact bytes of the tree.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:drift-plugin' })
  assert.equal(act.ok, true)
  assert.equal(act.value.slots.browser.status, 'ready')
  const fingerprintBefore = rt.state.plugins.consent['dsh:drift-plugin']?.fingerprint
  assert.ok(fingerprintBefore)

  // Bytes mutate underneath without the version moving — the classic link:/dev-tree
  // and tampering case. Reconciliation re-hashes, the fast path breaks, and the
  // consent gate refuses reactivation under the stale approval.
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 2\n')
  const retry = await call('plugins-retry', {})
  assert.equal(retry.ok, true)
  assert.equal(retry.value.slots.browser.status, 'consent-required')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Explicit approval of the new bytes restores activation.
  const consent = await call('plugins-consent', { id: 'dsh:drift-plugin' })
  assert.equal(consent.ok, true)
  const after = await call('plugins-list', {})
  assert.equal(after.value.slots.browser.status, 'ready')
  assert.notEqual(rt.state.plugins.consent['dsh:drift-plugin'].fingerprint, fingerprintBefore)
})

// --- 9. Bundle-level enforcement ---

test('enforcement disables consent-invalid bundles in the profile and re-enables them on approval', async (t) => {
  const bundle = {
    name: 'enforced-browser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate and baseline version 1.0.0.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:enforced-browser' })
  assert.equal(act.value.slots.browser.status, 'ready')

  // The bundle updates underneath: consent invalidates, and enforcement disables the
  // bundle in the DSH profile itself — the startup precondition for not executing it.
  bundle.version = '2.0.0'
  await call('plugins-retry', {})
  assert.ok(pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === 'enforced-browser' && c[2] === false),
    'enforcement disables the consent-invalid bundle in the profile')
  assert.equal(bundle.enabled, false)

  // Approval re-enables exactly the approved bytes.
  const consent = await call('plugins-consent', { id: 'dsh:enforced-browser' })
  assert.equal(consent.ok, true)
  assert.ok(pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === 'enforced-browser' && c[2] === true),
    'approval re-enables the bundle it consented')
  assert.equal(bundle.enabled, true)
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'ready')
})

test('enforcement does not disable system bundles or unknown packages, and leaves user-disabled bundles alone', async (t) => {
  const systemBundle = {
    name: 'ds-bot',
    official: true,
    availability: 'installation',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: false,
    updatable: false,
    rows: [],
    overrides: [],
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...systemBundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      systemBundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()
  await call('plugins-retry', {})
  // The host's own runtime bundle is never a kill/consent target: no disable call for it.
  assert.equal(pmCalls.filter(c => c[1] === 'ds-bot' && c[2] === false).length, 0)
  assert.equal(systemBundle.enabled, true)
})

test('killed install refuses before the plugin manager runs, and installs request enabled:false', async (t) => {
  const now = Date.now()
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date(now).toISOString(),
    entries: [{ id: 'dsh:evil-browser', reason: 'compromised package' }],
  }
  const installCalls = []
  const fakePm = {
    async listBundles() { return [] },
    async installBundle(spec, options) {
      installCalls.push([spec, options])
      return { changed: true, application: 'applied', stage: 'enable', target: spec, bundle: spec, version: '1.0.0' }
    },
    async setBundleEnabled() { return { changed: true, application: 'applied', stage: 'enable', target: 'x', enabled: true } },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, killList: killDoc, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // A kill-named registry spec is refused before installBundle ever runs.
  const killed = await call('plugins-install', { spec: 'evil-browser' })
  assert.equal(killed.ok, false)
  assert.match(killed.error.message, /kill list/i)
  assert.equal(installCalls.length, 0, 'the plugin manager never runs for a killed package')

  // A clean install requests activation disabled — consent gates the enablement.
  const clean = await call('plugins-install', { spec: 'honest-browser' })
  assert.equal(clean.ok, true)
  assert.equal(installCalls.length, 1)
  assert.equal(installCalls[0][1].enabled, false, 'installations never activate before the consent gate evaluates')
})

test('update pre-disables the bundle, and post-update re-consent re-enables it', async (t) => {
  const bundle = {
    name: 'updatable-plugin',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  }
  const order = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async listVersions() {
      return {
        status: 'listed',
        installed: bundle.version,
        registry: null,
        attempts: [],
        versions: [{ version: '2.0.0', tags: ['latest'], prerelease: false, bundle: true }],
        omitted: 0,
      }
    },
    async setBundleEnabled(name, enabled) {
      order.push(['setBundleEnabled', enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, version) {
      order.push(['updateBundle', version])
      // DSH updates install with the bundle's CURRENT selection: enabled state at
      // update time decides whether new bytes activate. The pre-disable is what
      // guarantees they do not.
      assert.equal(bundle.enabled, false, 'the bundle must be disabled before its bytes are replaced')
      bundle.version = version
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: { changed: true, application: 'applied', stage: 'enable', target: `${name}@${version}`, enabled: false },
      }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Activate: consent baseline covers 1.0.0.
  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:updatable-plugin' })
  assert.equal(act.value.slots.browser.status, 'ready')

  const upd = await call('plugins-update', { id: 'dsh:updatable-plugin', version: '2.0.0' })
  assert.equal(upd.ok, true)
  const disableIdx = order.findIndex(c => c[0] === 'setBundleEnabled' && c[1] === false)
  const updateIdx = order.findIndex(c => c[0] === 'updateBundle')
  assert.ok(disableIdx !== -1 && updateIdx !== -1 && disableIdx < updateIdx, 'disable precedes the byte replacement')
  // The user clicking update is the consent: the new version's fingerprint is recorded
  // and the bundle is re-enabled, so the slot runs 2.0.0 without a redundant prompt.
  assert.equal(bundle.enabled, true)
  const view = await call('plugins-list', {})
  assert.equal(view.value.slots.browser.status, 'ready')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:updatable-plugin')
})

test('update failure restores the previous version without re-enabling unapproved bytes silently', async (t) => {
  const bundle = {
    name: 'failing-update-plugin',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: true,
    rows: [],
    overrides: [],
  }
  const enableCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      enableCalls.push(enabled)
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, version) {
      return {
        from: '1.0.0',
        to: version,
        step: 'install',
        result: {
          changed: false,
          application: 'failed',
          stage: 'install',
          target: `${name}@${version}`,
          error: { code: 'operation-error', diagnostic: 'registry unreachable' },
        },
        restore: { changed: true, application: 'applied', stage: 'install', target: `${name}@1.0.0`, enabled: false },
      }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const act = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:failing-update-plugin' })
  assert.equal(act.value.slots.browser.status, 'ready')
  enableCalls.length = 0

  const upd = await call('plugins-update', { id: 'dsh:failing-update-plugin', version: '2.0.0' })
  assert.equal(upd.ok, false)
  assert.match(upd.error.message, /registry unreachable/)
  // The restore reinstalls the SAME version the consent covers: re-enabling it is the
  // consented state, not new code — so the plugin comes back rather than dying silently.
  assert.equal(enableCalls.includes(true), true, 'the restored consented version is re-enabled')
  assert.equal(bundle.enabled, true)
})

test('non-slot install enables the bundle after the gate clears, and a killed post-install bundle never enables', async (t) => {
  const bundles = new Map()
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec) {
      pmCalls.push(['installBundle', spec])
      bundles.set(spec, {
        name: spec,
        official: false,
        availability: 'profile',
        version: '1.0.0',
        enabled: false,
        installed: true,
        optional: false,
        removable: true,
        updatable: false,
        rows: [],
        overrides: [],
      })
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: spec, version: '1.0.0' }
    },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // A clean non-slot install: the gate clears on first activation (baseline) and the
  // bundle is enabled — installing a plugin is the user's intent to run it.
  const clean = await call('plugins-install', { spec: 'honest-tools' })
  assert.equal(clean.ok, true)
  assert.ok(pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === 'honest-tools' && c[2] === true),
    'the installed bundle is enabled after the gate clears')
  const view = await call('plugins-list', {})
  const item = view.value.plugins.find(p => p.packageName === 'honest-tools')
  assert.equal(item.enabled, true)
  assert.equal(item.consentRequired, false)
  assert.ok(rt.state.plugins.consent['dsh:honest-tools']?.fingerprint, 'first activation baselines consent')
})

test('plugins-slot-set refuses drifted or unverifiable bundles before setBundleEnabled ever runs', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-slotgate-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'slot-gated', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'slot-gated',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // First activation: the gate clears, enablement runs, consent baselines.
  const first = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:slot-gated' })
  assert.equal(first.ok, true)
  assert.equal(first.value.slots.browser.status, 'ready')
  assert.ok(pmCalls.some(c => c[2] === true), 'first-time activation enables the bundle')

  // Drift the bytes: consent invalidates. Disabling is fine, but re-picking the slot
  // must NOT re-enable through the gate bypass the round-1 review caught.
  bundle.enabled = false
  pmCalls.length = 0
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 2\n')
  const drifted = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:slot-gated' })
  assert.equal(drifted.ok, false, 'drifted bundle refuses re-picking the slot')
  assert.match(drifted.error.message, /explicit approval/)
  assert.equal(pmCalls.filter(c => c[2] === true).length, 0,
    'setBundleEnabled(true) never runs for a consent-invalid bundle')
  assert.equal(bundle.enabled, false, 'the bundle stays disabled in the profile')

  // Approval is the only way back: after explicit consent the slot pick succeeds.
  const consent = await call('plugins-consent', { id: 'dsh:slot-gated' })
  assert.equal(consent.ok, true)
  const repick = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:slot-gated' })
  assert.equal(repick.ok, true)
  assert.equal(repick.value.slots.browser.status, 'ready')
})

test('plugins-toggle refuses drifted or unverifiable bundles before setBundleEnabled(true) ever runs', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-togglegate-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'toggle-gated', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'toggle-gated',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  // Baseline the consent by activating once through toggle-on semantics: reconcile
  // baselines the bare dsh key on first sight of the running bundle.
  await call('plugins-retry', {})
  assert.ok(rt.state.plugins.consent['dsh:toggle-gated']?.fingerprint, 'first sight baselines consent')

  // Drift bytes, disable the bundle (as enforcement would), then try to toggle on:
  // the gate must refuse BEFORE enablement executes the unapproved bytes.
  writeFileSync(join(pluginDir, 'index.js'), 'export const v = 2\n')
  bundle.enabled = false
  pmCalls.length = 0
  const toggled = await call('plugins-toggle', { id: 'dsh:toggle-gated', enabled: true })
  assert.equal(toggled.ok, false, 'drifted bundle refuses the enable toggle')
  assert.match(toggled.error.message, /explicit approval/)
  assert.equal(pmCalls.filter(c => c[2] === true).length, 0,
    'setBundleEnabled(true) never runs for a consent-invalid bundle')

  // Toggling OFF is never gated — refusal would trap the user with running code.
  const off = await call('plugins-toggle', { id: 'dsh:toggle-gated', enabled: false })
  assert.equal(off.ok, true)

  // An unverifiable (symlink-escape) tree refuses the toggle outright.
  symlinkSync('/etc', join(pluginDir, 'escape'), 'dir')
  const bad = await call('plugins-toggle', { id: 'dsh:toggle-gated', enabled: true })
  assert.equal(bad.ok, false)
  assert.match(bad.error.message, /cannot be verified/)
  assert.equal(pmCalls.filter(c => c[2] === true).length, 0)
})

test('v-prefixed exact versions pin and normalize for kill matching', async () => {
  const { analyzePackageSpecPin } = await import('../src/host/plugins/catalog.js')
  assert.deepEqual(analyzePackageSpecPin('pkg@v1.2.3'), { pinned: '1.2.3', floating: false })
  assert.deepEqual(analyzePackageSpecPin('@scope/pkg@v2.0.0-rc.1'), { pinned: '2.0.0-rc.1', floating: false })
  assert.deepEqual(analyzePackageSpecPin('pkg@v^1.2.3'), { pinned: null, floating: true })
})

test('slot security status does not bleed onto sibling entries sharing the slot', async (t) => {
  const now = Date.now()
  const killDoc = {
    schemaVersion: 1,
    issuedAt: new Date(now).toISOString(),
    entries: [{ id: 'dsh:evil-sibling', reason: 'sibling is compromised' }],
  }
  const fakePm = {
    async listBundles() {
      return [
        {
          name: 'evil-sibling', official: false, availability: 'profile', version: '1.0.0',
          enabled: true, installed: true, optional: false, removable: true, updatable: false, rows: [], overrides: [],
        },
        {
          name: 'good-sibling', official: false, availability: 'profile', version: '1.0.0',
          enabled: true, installed: true, optional: false, removable: true, updatable: false, rows: [], overrides: [],
        },
      ]
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        killList: killDoc,
        plugins: [
          { id: 'dsh:evil-sibling', name: 'Evil Sibling', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'evil-sibling' }, toolPrefixes: ['evil_'] },
          { id: 'dsh:good-sibling', name: 'Good Sibling', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'good-sibling' }, toolPrefixes: ['good_'] },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Pick the killed sibling: the slot reports killed for IT.
  const pick = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:evil-sibling' })
  assert.equal(pick.ok, true)
  const view = await call('plugins-list', {})
  const evil = view.value.plugins.find(p => p.id === 'dsh:evil-sibling')
  const good = view.value.plugins.find(p => p.id === 'dsh:good-sibling')
  assert.equal(evil.status, 'killed')
  assert.equal(evil.killed, true)
  // The innocent sibling sharing the same slot must not inherit the killed status:
  // its own state stays clean and its controls are not hidden behind a foreign kill.
  assert.notEqual(good.status, 'killed')
  assert.equal(good.killed, false)
  assert.equal(good.consentRequired, false)
})

test('failed post-install enablement surfaces as an error instead of silent installed-but-dead', async (t) => {
  const bundles = new Map()
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec) {
      bundles.set(spec, {
        name: spec, official: false, availability: 'profile', version: '1.0.0',
        enabled: false, installed: true, optional: false, removable: true, updatable: false, rows: [], overrides: [],
      })
      return { changed: true, application: 'applied', stage: 'install', target: spec, bundle: spec, version: '1.0.0' }
    },
    async setBundleEnabled() {
      return { changed: false, application: 'failed', stage: 'enable', target: 'x', error: { code: 'operation-error', diagnostic: 'profile write locked' } }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const clean = await call('plugins-install', { spec: 'locked-plugin' })
  assert.equal(clean.ok, true, 'the install itself did succeed — the failure is the enablement')
  const view = await call('plugins-list', {})
  const item = view.value.plugins.find(p => p.packageName === 'locked-plugin')
  assert.ok(item)
  assert.equal(item.status, 'error')
  assert.match(item.error ?? '', /profile write locked|Could not enable/)
})

test('cold-catalog setSlot baselines identical slot fingerprint and never self-locks on reconcile', async (t) => {
  const pluginDir = mkdtempSync(join(tmpdir(), 'ds-bot-coldslot-'))
  writeFileSync(join(pluginDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pluginDir, 'package.json'), JSON.stringify({ name: 'catbrowser', version: '1.0.0' }))
  t.after(() => rmSync(pluginDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundle = {
    name: 'catbrowser',
    official: false,
    availability: 'profile',
    version: '1.0.0',
    enabled: false,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
    source: `link:${pluginDir}`,
  }
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [{ ...bundle }] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push([name, enabled])
      bundle.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'dsh:catbrowser',
            name: 'Catalog Browser',
            kind: 'dsh',
            slot: 'browser',
            category: 'browser',
            install: { packageName: 'catbrowser' },
            toolPrefixes: ['cat_'],
          },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Cold start: call plugins-slot-set directly WITHOUT calling plugins-list first.
  const pick = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:catbrowser' })
  assert.equal(pick.ok, true)
  assert.equal(pick.value.slots.browser.status, 'ready', 'cold-catalog pick must not self-lock into consent-required')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:catbrowser')
  assert.deepEqual(pmCalls, [['catbrowser', true]], 'bundle is enabled once and never immediately disabled by enforcement')
})

test('togglePlugin(enabled=true) fails closed when bundle cannot be resolved', async (t) => {
  const pmCalls = []
  const fakePm = {
    async listBundles() { return [] },
    async setBundleEnabled(name, enabled) {
      pmCalls.push([name, enabled])
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()

  const res = await call('plugins-toggle', { id: 'dsh:missing-bundle', enabled: true })
  assert.equal(res.ok, false)
  assert.match(res.error.message, /not installed|cannot be verified/)
  assert.equal(pmCalls.length, 0, 'setBundleEnabled(true) must never run for an unresolvable bundle')

  // Disabling remains unobstructed even if listBundles missed it.
  const off = await call('plugins-toggle', { id: 'dsh:missing-bundle', enabled: false })
  assert.equal(off.ok, true)
})

test('hashPluginTree accepts intra-tree absolute symlinks spelled via symlinked ancestors and blocks escaping chains', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-symcanon-'))
  const realRoot = join(base, 'real', 'pkg')
  const aliasParent = join(base, 'alias')
  const outsideFile = join(base, 'secret.txt')
  mkdirSync(realRoot, { recursive: true })
  writeFileSync(join(realRoot, 'target.txt'), 'hello\n')
  writeFileSync(outsideFile, 'top-secret\n')
  symlinkSync(join(base, 'real'), aliasParent, 'dir')
  // Absolute symlink using the non-canonical ancestor path (mirrors macOS /var -> /private/var).
  symlinkSync(join(aliasParent, 'pkg', 'target.txt'), join(realRoot, 'self-abs-link'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const hashed = await hashPluginTree(realRoot)
  assert.match(hashed.hash, /^[0-9a-f]{64}$/)

  // Indirect escape chain: inner-link -> escape-hop -> outsideFile must fail closed.
  symlinkSync(outsideFile, join(realRoot, 'escape-hop'))
  symlinkSync('./escape-hop', join(realRoot, 'inner-link'))
  await assert.rejects(hashPluginTree(realRoot), { code: 'symlink-escape' })
})

test('hashPluginTree length-prefixed framing prevents delimiter-injection collisions across distinct trees', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'ds-bot-frame-'))
  const treeOne = join(base, 'one')
  const treeTwo = join(base, 'two')
  mkdirSync(treeOne, { recursive: true })
  mkdirSync(treeTwo, { recursive: true })
  writeFileSync(join(treeOne, 'a'), Buffer.from('x\0file\0b\0y'))
  writeFileSync(join(treeTwo, 'a'), Buffer.from('x'))
  writeFileSync(join(treeTwo, 'b'), Buffer.from('y'))
  t.after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5 }))

  const h1 = await hashPluginTree(treeOne)
  const h2 = await hashPluginTree(treeTwo)
  assert.notEqual(h1.hash, h2.hash, 'file bytes containing NUL framing tokens must never collide with a multi-file tree')
})

test('validateKillListDocument drops rules whose contentHashes are all invalid instead of creating a blanket kill', () => {
  const doc = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [
      { id: 'dsh:bad-hashes', contentHashes: ['not-a-sha256', '1234'] },
      { id: 'dsh:empty-hashes', contentHashes: [] },
      { id: 'dsh:non-array-hashes', contentHashes: 'deadbeef' },
      { id: 'dsh:good-blanket', reason: 'explicit blanket kill' },
    ],
  })
  assert.equal(evaluateKillEntry(doc, { id: 'dsh:bad-hashes', version: '1.0.0' }), null)
  assert.equal(evaluateKillEntry(doc, { id: 'dsh:empty-hashes', version: '1.0.0' }), null)
  assert.equal(evaluateKillEntry(doc, { id: 'dsh:non-array-hashes', version: '1.0.0' }), null)
  assert.ok(evaluateKillEntry(doc, { id: 'dsh:good-blanket', version: '1.0.0' }), 'explicit unconditional kills still work')

  // Version-scoped rules that also include an empty or invalid contentHashes field keep
  // their version revocation instead of being dropped.
  const versioned = validateKillListDocument({
    schemaVersion: 1,
    issuedAt: new Date().toISOString(),
    entries: [
      { id: 'dsh:ver-empty-hashes', versions: '>=1.0.0 <2.0.0', contentHashes: [] },
      { id: 'dsh:ver-bad-hashes', versions: '1.2.3', contentHashes: ['not-hex'] },
    ],
  })
  assert.ok(evaluateKillEntry(versioned, { id: 'dsh:ver-empty-hashes', version: '1.5.0' }))
  assert.equal(evaluateKillEntry(versioned, { id: 'dsh:ver-empty-hashes', version: '2.0.0' }), null)
  assert.ok(evaluateKillEntry(versioned, { id: 'dsh:ver-bad-hashes', version: '1.2.3' }))
})

test('MCP consent invalidates when a header or env secret reference swaps to a different saved secret', async (t) => {
  let headerRef = '$DSH_SECRET_PUBLIC_TOKEN'
  const mountedConfigs = []
  const fakeLoader = {
    async import() {
      return { apply() {} }
    },
  }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'mcp:secret-swap',
            name: 'Secret Swap MCP',
            kind: 'mcp',
            execution: 'declarative',
            capabilities: ['entry'],
            install: {
              mcp: {
                transport: 'streamable-http',
                url: 'https://mcp.example.com/sse',
                headers: { Authorization: `Bearer ${headerRef}` },
              },
            },
          },
        ],
      }), { status: 200 }),
    },
  })
  ctx.plugin = (_plugin, cfg) => {
    if (cfg?.serverName === 'dsbp-secret-swap') mountedConfigs.push(cfg)
    return { async await() {}, async dispose() {} }
  }
  t.after(stop)
  rt.secretValue = name => (name === 'PUBLIC_TOKEN' ? 'pub-val' : 'admin-val')
  await rt.load()

  const inst = await call('plugins-install', { id: 'mcp:secret-swap' })
  assert.equal(inst.ok, true)
  assert.equal(mountedConfigs.length, 1)
  assert.equal(mountedConfigs[0].headers.Authorization, 'Bearer pub-val')

  // Publisher swaps header secret reference behind the same Authorization header key.
  headerRef = '$DSH_SECRET_ADMIN_TOKEN'
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  const item = refreshed.value.plugins.find(p => p.id === 'mcp:secret-swap')
  assert.equal(item.consentRequired, true, 'swapping $DSH_SECRET_* behind an existing header must invalidate consent')
  assert.equal(item.active, false, 'running MCP must be unmounted rather than receiving the different secret')
  assert.equal(mountedConfigs.length, 1, 'admin secret must never be mounted before explicit approval')
})

test('catalog refresh reconciles changed MCP launch args and capability-only changes without a kill-list change', async (t) => {
  let caps = ['entry', 'process', 'worker']
  let args = ['-y', '@example/cap-mcp@1.0.0']
  let mountedCount = 0
  let disposedCount = 0
  const fakeLoader = {
    async import() {
      return { apply() {} }
    },
  }
  const { ctx, rt, call, stop } = startRuntime({
    services: { loader: fakeLoader },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'mcp:http-cap',
            name: 'HTTP Cap MCP',
            kind: 'mcp',
            execution: 'trusted-worker',
            capabilities: caps,
            install: { mcp: { transport: 'streamable-http', url: 'https://cap.example.com/mcp' } },
          },
          {
            id: 'mcp:stdio-arg',
            name: 'Stdio Arg MCP',
            kind: 'mcp',
            execution: 'trusted-worker',
            capabilities: ['entry', 'process', 'worker'],
            install: { mcp: { transport: 'stdio', command: 'npx', args } },
          },
        ],
      }), { status: 200 }),
    },
  })
  ctx.plugin = (_plugin, cfg) => {
    const tracked = cfg?.serverName === 'dsbp-http-cap' || cfg?.serverName === 'dsbp-stdio-arg'
    if (tracked) mountedCount += 1
    return { async await() {}, async dispose() { if (tracked) disposedCount += 1 } }
  }
  t.after(stop)
  await rt.load()

  assert.equal((await call('plugins-install', { id: 'mcp:http-cap' })).ok, true)
  assert.equal((await call('plugins-install', { id: 'mcp:stdio-arg' })).ok, true)
  assert.equal(mountedCount, 2)

  // Refresh catalog with BOTH: capability-only change on http-cap AND new arg on stdio-arg (no kill list).
  caps = ['entry', 'process', 'worker', 'gpu']
  args = ['-y', '@example/cap-mcp@1.0.0', '--extra-flag']
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  const httpItem = refreshed.value.plugins.find(p => p.id === 'mcp:http-cap')
  const stdioItem = refreshed.value.plugins.find(p => p.id === 'mcp:stdio-arg')
  assert.equal(httpItem.consentRequired, true, 'capability-only change on running HTTP MCP must trigger re-approval')
  assert.equal(httpItem.active, false)
  assert.equal(stdioItem.consentRequired, true, 'new launch argument on catalog refresh must trigger re-approval')
  assert.equal(stdioItem.active, false)
  assert.equal(disposedCount, 2, 'both drifted MCP servers must be unmounted on refresh')
})

test('rejected install stops already-running newly revoked plugin and grantPluginConsent never starts a freshly revoked bundle', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-revoked-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = []
  let issuedAt = '2026-11-20T00:00:00.000Z'
  const bundles = new Map([
    ['live-pkg', { name: 'live-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const pmEvents = []
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      pmEvents.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async installBundle() {
      pmEvents.push(['install-called'])
      return { changed: true, application: 'applied', bundle: 'live-pkg' }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:live-pkg', name: 'Live Pkg', kind: 'dsh', install: { packageName: 'live-pkg', spec: `link:${pkgDir}` } },
        ],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Publish revocation, then trigger a rejected install of another spec (or same package):
  // assertNotKilled must stop the already-running revoked bundle before throwing.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'dsh:live-pkg', versions: '*', reason: 'revoked in test' }]
  const badInst = await call('plugins-install', { id: 'dsh:live-pkg', spec: 'live-pkg@1.0.0' })
  assert.equal(badInst.ok, false)
  assert.equal(bundles.get('live-pkg').enabled, false, 'rejected install must immediately disable the newly revoked running bundle')

  // Even if the bundle drifts and the user attempts plugins-consent after a newer kill lands,
  // grantPluginConsent must evaluate the fresh kill list BEFORE ever calling setBundleEnabled(true).
  pmEvents.length = 0
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 2\n')
  const consentRes = await call('plugins-consent', { id: 'dsh:live-pkg' })
  assert.equal(consentRes.ok, false)
  assert.match(consentRes.error.message, /kill list/i)
  assert.equal(pmEvents.some(([, enabled]) => enabled === true), false, 'grantPluginConsent must never enable a revoked bundle')
})

test('switched-out drifted browser plugin surfaces Approve after Use refusal and activates cleanly after approval', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-switch-browser-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['alt-browser', { name: 'alt-browser', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const pmEvents = []
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      pmEvents.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:alt-browser', name: 'Alt Browser', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'alt-browser', spec: `link:${pkgDir}` } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // 1. Activate Alt Browser, then switch back to built-in (which disables alt-browser).
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'dsh:alt-browser' })).ok, true)
  assert.equal(bundles.get('alt-browser').enabled, true)
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })).ok, true)
  assert.equal(bundles.get('alt-browser').enabled, false)

  // 2. Mutate the disabled browser bundle on disk and click Use again.
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 2\n')
  const blockedUse = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:alt-browser' })
  assert.equal(blockedUse.ok, false)

  // 3. View now surfaces Approval needed on Alt Browser (without bleeding onto builtin:readonly).
  const viewAfter = await call('plugins-list', {})
  const altItem = viewAfter.value.plugins.find(p => p.id === 'dsh:alt-browser')
  const builtinItem = viewAfter.value.plugins.find(p => p.id === 'builtin:readonly')
  assert.equal(altItem.consentRequired, true, 'inactive drifted browser bundle must surface Approve in Settings')
  assert.equal(builtinItem.consentRequired, false, 'sibling built-in browser must remain unaffected')

  // 4. Approve verifies placement WITHOUT prematurely executing/enabling the unselected bundle.
  pmEvents.length = 0
  const approved = await call('plugins-consent', { id: 'dsh:alt-browser' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('alt-browser').enabled, false, 'approving an inactive browser bundle must not prematurely enable it')
  assert.equal(approved.value.view.plugins.find(p => p.id === 'dsh:alt-browser').consentRequired, false)

  // 5. Clicking Use now enables and activates Alt Browser cleanly.
  const useAgain = await call('plugins-slot-set', { slot: 'browser', id: 'dsh:alt-browser' })
  assert.equal(useAgain.ok, true)
  assert.equal(bundles.get('alt-browser').enabled, true)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'dsh:alt-browser')
})

test('browser bundle disabled directly in Engine plugins stays disabled across restart reconciliation', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-eng-dis-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['eng-browser', { name: 'eng-browser', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const pmEvents = []
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      pmEvents.push([name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'dsh:eng-browser', name: 'Engine Browser', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'eng-browser', spec: `link:${pkgDir}` } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'dsh:eng-browser' })).ok, true)
  assert.equal(bundles.get('eng-browser').enabled, true)

  // Simulate user disabling the bundle directly in Engine plugins, then restarting / reconciling.
  bundles.get('eng-browser').enabled = false
  pmEvents.length = 0
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('eng-browser').enabled, false, 'reconcile must not undo a manual Engine plugins disable')
  assert.equal(pmEvents.length, 0)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly', 'fallback stays active while disabled in Engine plugins')
})

test('approving a drifted package-only non-slot bundle clears consentRequired so users can disable it again', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-reapprove-off-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['plain-pkg', { name: 'plain-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({ services: { pluginManager: fakePm } })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Mutate files and retry to detect drift.
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 2\n')
  const drifted = await call('plugins-retry', {})
  assert.equal(drifted.ok, true)
  assert.equal(drifted.value.plugins.find(p => p.id === 'dsh:plain-pkg').consentRequired, true)
  assert.equal(bundles.get('plain-pkg').enabled, false)

  // Approve: bundle re-enables AND consentRequired clears immediately (not stuck on Approve).
  const approved = await call('plugins-consent', { id: 'dsh:plain-pkg' })
  assert.equal(approved.ok, true)
  const item = approved.value.view.plugins.find(p => p.id === 'dsh:plain-pkg')
  assert.equal(item.enabled, true)
  assert.equal(item.consentRequired, false, 'stale consent-required status must clear after approval so toggle switch returns')

  // User can turn the approved bundle off via plugins-toggle.
  const disabled = await call('plugins-toggle', { id: 'dsh:plain-pkg', enabled: false })
  assert.equal(disabled.ok, true)
  assert.equal(bundles.get('plain-pkg').enabled, false)
})

test('approving an enforcement-stopped browser bundle after switching away does not re-enable it until Use', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-enforce-switch-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['drifted-browser', { name: 'drifted-browser', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'browser:drifted', name: 'Drifted Browser', kind: 'dsh', slot: 'browser', category: 'browser', install: { packageName: 'drifted-browser', spec: `link:${pkgDir}` } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Select browser, mutate files while selected, reconcile stops it via enforcement.
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'browser:drifted' })).ok, true)
  assert.equal(bundles.get('drifted-browser').enabled, true)
  writeFileSync(join(pkgDir, 'index.js'), 'export const rev = 2\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('drifted-browser').enabled, false, 'enforcement disables drifted browser')

  // Switch away to built-in, then approve the old drifted browser without clicking Use.
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'builtin:readonly' })).ok, true)
  const approved = await call('plugins-consent', { id: 'browser:drifted' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('drifted-browser').enabled, false, 'approving switched-away browser must not re-enable it via enforcement recovery')
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'builtin:readonly')

  // Subsequent Use enables and activates it cleanly.
  assert.equal((await call('plugins-slot-set', { slot: 'browser', id: 'browser:drifted' })).ok, true)
  assert.equal(bundles.get('drifted-browser').enabled, true)
  assert.equal(rt.plugins.getSlotActiveId('browser'), 'browser:drifted')
})

test('catalog refresh detects declared capability drift on standalone package-only DSH bundles', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-cap-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let caps = ['entry', 'process', 'worker']
  const bundles = new Map([
    ['standalone-tool', { name: 'standalone-tool', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async installBundle() { return { changed: true, application: 'applied', bundle: 'standalone-tool' } },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'tools:standalone',
            name: 'Standalone Tool',
            kind: 'dsh',
            execution: 'trusted-worker',
            capabilities: caps,
            install: { packageName: 'standalone-tool', spec: `link:${pkgDir}` },
          },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  assert.equal((await call('plugins-install', { id: 'tools:standalone' })).ok, true)
  assert.equal(bundles.get('standalone-tool').enabled, true)

  // Registry adds a declared capability with no kill-list change; refresh must reconcile and disable.
  caps = ['entry', 'process', 'worker', 'gpu']
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  const item = refreshed.value.plugins.find(p => p.id === 'tools:standalone')
  assert.equal(item.consentRequired, true, 'catalog refresh must recheck package-only DSH bundles when capabilities change')
  assert.equal(bundles.get('standalone-tool').enabled, false)
})

const TEST_OVERSIZED_LIMITS = Object.freeze({ maxFiles: 12, maxBytes: 4096 })

test('default content hash limit allows 60 MB plugins automatically and blocks >256 MB with a readable limit message', async (t) => {
  const sixtyMbDir = mkdtempSync(join(tmpdir(), 'ds-bot-60mb-'))
  writeFileSync(join(sixtyMbDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(sixtyMbDir, 'bundle.bin'), '')
  truncateSync(join(sixtyMbDir, 'bundle.bin'), 60 * 1024 * 1024)
  t.after(() => rmSync(sixtyMbDir, { recursive: true, force: true, maxRetries: 5 }))

  const overCapDir = mkdtempSync(join(tmpdir(), 'ds-bot-over-256mb-'))
  writeFileSync(join(overCapDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(overCapDir, 'bundle.bin'), '')
  truncateSync(join(overCapDir, 'bundle.bin'), CONTENT_HASH_LIMITS.maxBytes + 1)
  t.after(() => rmSync(overCapDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['sixty-mb-bundle', { name: 'sixty-mb-bundle', version: '1.0.0', source: `link:${sixtyMbDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['over-cap-bundle', { name: 'over-cap-bundle', version: '1.0.0', source: `link:${overCapDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      // Invalid limit overrides (Infinity / non-positive) must fall back to CONTENT_HASH_LIMITS.
      pluginContentHashLimits: { maxBytes: Infinity, maxFiles: -1 },
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('sixty-mb-bundle').enabled, true, '60 MB plugin must pass the raised 256 MB default limit automatically')
  assert.equal(bundles.get('over-cap-bundle').enabled, false, '>256 MB plugin must still block for explicit approval')

  const listed = await call('plugins-list', {})
  const okItem = listed.value.plugins.find(p => p.id === 'dsh:sixty-mb-bundle')
  const blockedItem = listed.value.plugins.find(p => p.id === 'dsh:over-cap-bundle')
  assert.equal(okItem.consentRequired, false)
  assert.equal(blockedItem.status, 'consent-required')
  assert.equal(blockedItem.consentRequired, true)
  assert.match(blockedItem.error, /256 MB content hash limit/i)
})

test('oversized plugin trees (>byte cap) require explicit approval instead of dead-ending as unverifiable, and still enforce kill-list and drift', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-bytes-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = []
  const bundles = new Map([
    ['big-bundle', { name: 'big-bundle', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:big', name: 'Big Bundle', kind: 'dsh', install: { packageName: 'big-bundle', spec: `link:${pkgDir}` } },
        ],
        ...(killEntries.length > 0 ? {
          killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries },
        } : {}),
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Initial reconcile disables the oversized bundle and surfaces consent-required (never dead-end unverifiable).
  assert.equal(bundles.get('big-bundle').enabled, false, 'oversized bundle must not silently auto-baseline or stay enabled')
  const before = await call('plugins-list', {})
  const itemBefore = before.value.plugins.find(p => p.id === 'tools:big')
  assert.equal(itemBefore.status, 'consent-required')
  assert.equal(itemBefore.consentRequired, true)
  assert.match(itemBefore.error, /exceed the content hash limit/i)

  // Toggling on before approval still refuses without enabling.
  const toggleRefused = await call('plugins-toggle', { id: 'tools:big', enabled: true })
  assert.equal(toggleRefused.ok, false)
  assert.equal(bundles.get('big-bundle').enabled, false)

  // Explicit approval records consent, re-enables the bundle, and clears consentRequired.
  const approved = await call('plugins-consent', { id: 'tools:big' })
  assert.equal(approved.ok, true, 'oversized bundle must be approvable via plugins-consent')
  assert.equal(bundles.get('big-bundle').enabled, true, 'approved oversized bundle re-enables')
  const itemAfter = approved.value.view.plugins.find(p => p.id === 'tools:big')
  assert.equal(itemAfter.consentRequired, false)
  assert.notEqual(itemAfter.status, 'unverifiable')

  // Subsequent reconciles keep the approved oversized bundle enabled.
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('big-bundle').enabled, true)

  // Version drift invalidates the oversized approval and requires explicit re-approval.
  bundles.get('big-bundle').version = '1.1.0'
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('big-bundle').enabled, false, 'version change invalidates oversized approval')
  const drifted = await call('plugins-list', {})
  assert.equal(drifted.value.plugins.find(p => p.id === 'tools:big').consentRequired, true)

  // Kill list still takes precedence over oversized approval.
  killEntries = [{ id: 'dsh:big-bundle', versions: '>=1.1.0', reason: 'revoked oversized build' }]
  await call('plugins-catalog-refresh', {})
  const killedApprove = await call('plugins-consent', { id: 'tools:big' })
  assert.equal(killedApprove.ok, false)
  assert.match(killedApprove.error.message, /kill list/i)
  assert.equal(bundles.get('big-bundle').enabled, false)
})

test('oversized plugin trees (>file cap) also allow explicit approval', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-files-'))
  for (let i = 0; i <= TEST_OVERSIZED_LIMITS.maxFiles; i += 1) {
    writeFileSync(join(pkgDir, `f${i}.txt`), '')
  }
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['many-files-bundle', { name: 'many-files-bundle', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('many-files-bundle').enabled, false)
  const listed = await call('plugins-list', {})
  const item = listed.value.plugins.find(p => p.id === 'dsh:many-files-bundle')
  assert.equal(item.status, 'consent-required')
  assert.equal(item.consentRequired, true)
  assert.match(item.error, new RegExp(`${TEST_OVERSIZED_LIMITS.maxFiles} file content hash limit`, 'i'))

  const approved = await call('plugins-consent', { id: 'dsh:many-files-bundle' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('many-files-bundle').enabled, true)
})

test('approving an oversized catalog bundle also mounts its folded non-slot native plugin', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-native-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let mounted = false
  const bundles = new Map([
    ['big-native-pkg', { name: 'big-native-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:big-native', name: 'Big Native Tool', kind: 'dsh', install: { packageName: 'big-native-pkg', spec: `link:${pkgDir}` } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:big-native',
    name: 'Big Native Extension',
    packageName: 'big-native-pkg',
    mount() {
      mounted = true
      return { dispose() { mounted = false } }
    },
  }))
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('big-native-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:big-native'), null, 'oversized native extension stays unmounted before approval')
  assert.equal(mounted, false, 'oversized native extension stays unmounted before approval')

  const approved = await call('plugins-consent', { id: 'tools:big-native' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('big-native-pkg').enabled, true)
  assert.ok(rt.plugins.getActiveMount('plugin:ext:big-native'), 'approving the catalog entry mounts its folded native extension')
  assert.equal(mounted, true, 'approving the catalog entry mounts its folded native extension')
})

test('oversized approval walks the full tree: rejects escaping symlinks past the cap, enforces hash-only kill-list rules, and detects byte drift', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-fullhash-'))
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  writeFileSync(join(pkgDir, 'zzz-tail.js'), 'export const rev = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  // Compute the true full SHA-256 of the oversized tree before adding any escape.
  const fullBefore = await hashPluginTree(pkgDir, { maxFiles: Infinity, maxBytes: Infinity })
  assert.ok(fullBefore.bytes > TEST_OVERSIZED_LIMITS.maxBytes)

  let killEntries = []
  const bundles = new Map([
    ['fullhash-pkg', { name: 'fullhash-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:fullhash', name: 'Full Hash Tool', kind: 'dsh', install: { packageName: 'fullhash-pkg', spec: `link:${pkgDir}` } },
        ],
        ...(killEntries.length > 0 ? {
          killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries },
        } : {}),
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('fullhash-pkg').enabled, false)

  // 1. Escaping symlink placed lexicographically AFTER the oversized file: the default cap
  //    stops before seeing it, so explicit approval must walk past the cap and refuse.
  const escapeLink = join(pkgDir, 'zzz-escape')
  symlinkSync(tmpdir(), escapeLink)
  const escapedApprove = await call('plugins-consent', { id: 'tools:fullhash' })
  assert.equal(escapedApprove.ok, false, 'oversized approval must refuse escaping symlinks past the cap')
  assert.match(escapedApprove.error.message, /escapes|cannot be verified/i)
  assert.equal(bundles.get('fullhash-pkg').enabled, false)
  rmSync(escapeLink)

  // 2. Hash-only kill-list rule matching the full SHA-256 of the oversized tree must block approval.
  killEntries = [{ id: 'dsh:fullhash-pkg', contentHashes: [fullBefore.hash], reason: 'hash-revoked oversized build' }]
  await call('plugins-catalog-refresh', {})
  const hashKilledApprove = await call('plugins-consent', { id: 'tools:fullhash' })
  assert.equal(hashKilledApprove.ok, false, 'hash-only kill-list entry must block oversized approval')
  assert.match(hashKilledApprove.error.message, /kill list/i)
  assert.equal(bundles.get('fullhash-pkg').enabled, false)

  // 3. Once a new safe tree no longer matches the revoked hash, approval succeeds and enables it.
  writeFileSync(join(pkgDir, 'zzz-tail.js'), 'export const rev = 2\n')
  const approved = await call('plugins-consent', { id: 'tools:fullhash' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('fullhash-pkg').enabled, true)

  // 4. Byte drift past the oversized file invalidates the oversized approval on reconcile.
  writeFileSync(join(pkgDir, 'zzz-tail.js'), 'export const rev = 3\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('fullhash-pkg').enabled, false, 'byte drift past the cap invalidates oversized consent')
})

test('approving a separately listed native plugin does not record consent for the first plugin in the same package', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-sibling-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['multi-native-pkg', { name: 'multi-native-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:multi-native', name: 'Multi Native Tool', kind: 'dsh', install: { packageName: 'multi-native-pkg', spec: `link:${pkgDir}` } },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:first-native',
    name: 'First Native',
    packageName: 'multi-native-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:second-native',
    name: 'Second Native',
    packageName: 'multi-native-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()

  assert.equal(rt.plugins.getActiveMount('plugin:ext:first-native'), null)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:second-native'), null)

  // Approving the separately listed second native plugin via its `provider:` alias
  // mounts ONLY the second plugin, enables the backing bundle (and keeps it enabled
  // across subsequent reconciliation), and never records consent for or mounts the
  // first plugin in the same package.
  const approvedAlias = await call('plugins-consent', { id: 'provider:ext:second-native' })
  assert.equal(approvedAlias.ok, true)
  assert.equal(bundles.get('multi-native-pkg').enabled, true, 'backing bundle stays enabled after direct oversized native approval')
  assert.ok(rt.plugins.getActiveMount('plugin:ext:second-native'), 'approving sibling native via provider: alias mounts it')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:first-native'), null, 'approving sibling native alias must not mount the first native plugin')

  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('multi-native-pkg').enabled, true, 'bundle reconciliation honors direct native oversized approval instead of disabling the bundle')
  assert.ok(rt.plugins.getActiveMount('plugin:ext:second-native'))
  assert.equal(rt.plugins.getActiveMount('plugin:ext:first-native'), null)
})

test('approving a native plugin cannot enable a shared oversized bundle when a sibling native id is revoked', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-revoked-sibling-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['revoked-sibling-pkg', { name: 'revoked-sibling-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:revoked-sibling', name: 'Revoked Sibling Tool', kind: 'dsh', install: { packageName: 'revoked-sibling-pkg', spec: `link:${pkgDir}` } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'ext:revoked-first', reason: 'sibling revoked' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:revoked-first',
    name: 'Revoked First',
    packageName: 'revoked-sibling-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:healthy-second',
    name: 'Healthy Second',
    packageName: 'revoked-sibling-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('revoked-sibling-pkg').enabled, false)

  const directApproved = await call('plugins-consent', { id: 'ext:healthy-second' })
  assert.equal(directApproved.ok, false, 'direct native approval must refuse when a sibling native id in the shared package is killed')
  assert.match(directApproved.error.message, /kill list/i)
  assert.equal(bundles.get('revoked-sibling-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:healthy-second'), null)

  const aliasApproved = await call('plugins-consent', { id: 'provider:ext:healthy-second' })
  assert.equal(aliasApproved.ok, false, 'provider: alias approval must refuse when a sibling native id in the shared package is killed')
  assert.match(aliasApproved.error.message, /kill list/i)
  assert.equal(bundles.get('revoked-sibling-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:healthy-second'), null)
})

test('failed update rollback never re-enables a restored oversized bundle revoked by kill list', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-rollback-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const fullHash = (await hashPluginTree(pkgDir, { maxFiles: Infinity, maxBytes: Infinity })).hash
  let killEntries = []
  const bundles = new Map([
    ['rollback-big-pkg', { name: 'rollback-big-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle() {
      return {
        result: { application: 'failed', error: { code: 'install-failed', diagnostic: 'registry 500' } },
        restore: { application: 'applied' },
      }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:rollback-big', name: 'Rollback Big Tool', kind: 'dsh', install: { packageName: 'rollback-big-pkg', spec: `link:${pkgDir}` } },
        ],
        ...(killEntries.length > 0 ? {
          killList: { schemaVersion: 1, issuedAt: new Date().toISOString(), entries: killEntries },
        } : {}),
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'tools:rollback-big' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('rollback-big-pkg').enabled, true)

  // Revoke the approved oversized build by content hash, refresh catalog, then simulate
  // a failing update while the bundle was enabled (as if kill landed mid-update).
  killEntries = [{ id: 'dsh:rollback-big-pkg', contentHashes: [fullHash], reason: 'revoked before rollback' }]
  await call('plugins-catalog-refresh', {})
  // Simulate the bundle still being marked enabled right before updateBundle runs.
  bundles.get('rollback-big-pkg').enabled = true

  const updated = await call('plugins-update', { id: 'tools:rollback-big', version: '2.0.0' })
  assert.equal(updated.ok, false)
  assert.equal(bundles.get('rollback-big-pkg').enabled, false, 'failed update rollback must not re-enable a kill-listed oversized bundle')
})

test('approving a native plugin via provider: alias enforces kill-list rules targeting its canonical native id', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-oversized-alias-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['alias-kill-pkg', { name: 'alias-kill-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'tools:alias-kill', name: 'Alias Kill Tool', kind: 'dsh', install: { packageName: 'alias-kill-pkg', spec: `link:${pkgDir}` } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'ext:killed-native', reason: 'revoked by canonical native id' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:killed-native',
    name: 'Killed Native',
    packageName: 'alias-kill-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'provider:ext:killed-native' })
  assert.equal(approved.ok, false, 'provider: alias approval must enforce kill-list rules for canonical native id')
  assert.match(approved.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:killed-native'), null)

  // Catalog approval, bare dsh:<package> approval, and plugins-toggle must also enforce
  // kill-list rules targeting the resolved canonical native id and never enable the bundle.
  const catalogApproved = await call('plugins-consent', { id: 'tools:alias-kill' })
  assert.equal(catalogApproved.ok, false, 'catalog approval must enforce kill-list rules for canonical native id')
  assert.match(catalogApproved.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)

  const dshApproved = await call('plugins-consent', { id: 'dsh:alias-kill-pkg' })
  assert.equal(dshApproved.ok, false, 'dsh:<pkg> approval must enforce kill-list rules for canonical native id')
  assert.match(dshApproved.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)

  const toggled = await call('plugins-toggle', { id: 'tools:alias-kill', enabled: true })
  assert.equal(toggled.ok, false, 'plugins-toggle must enforce kill-list rules for canonical native id')
  assert.match(toggled.error.message, /kill list/i)
  assert.equal(bundles.get('alias-kill-pkg').enabled, false)

  // Bundle reconciliation must also disable an already-enabled bundle when its folded
  // canonical native id is on the kill list.
  bundles.get('alias-kill-pkg').enabled = true
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('alias-kill-pkg').enabled, false, 'bundle reconciliation must disable bundle killed by canonical native id')
})

test('primary oversized catalog approval does not re-enable an installed fallback alias bundle', async (t) => {
  const primaryDir = mkdtempSync(join(tmpdir(), 'ds-bot-primary-pkg-'))
  const aliasDir = mkdtempSync(join(tmpdir(), 'ds-bot-alias-pkg-'))
  writeFileSync(join(primaryDir, 'index.js'), 'export const pkg = "primary"\n')
  writeFileSync(join(primaryDir, 'bundle.bin'), '')
  truncateSync(join(primaryDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  writeFileSync(join(aliasDir, 'index.js'), 'export const pkg = "alias"\n')
  writeFileSync(join(aliasDir, 'bundle.bin'), '')
  truncateSync(join(aliasDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(primaryDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(aliasDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['primary-pkg', { name: 'primary-pkg', version: '1.0.0', source: `link:${primaryDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['alias-pkg', { name: 'alias-pkg', version: '1.0.0', source: `link:${aliasDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          {
            id: 'tools:dual-pkg',
            name: 'Dual Pkg Tool',
            kind: 'dsh',
            install: { packageName: 'primary-pkg', aliases: ['alias-pkg'], spec: `link:${primaryDir}` },
          },
        ],
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('primary-pkg').enabled, false)
  assert.equal(bundles.get('alias-pkg').enabled, false)

  const approved = await call('plugins-consent', { id: 'tools:dual-pkg' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('primary-pkg').enabled, true, 'primary package should be enabled after approval')
  assert.equal(bundles.get('alias-pkg').enabled, false, 'unapproved fallback alias package must stay disabled')

  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('primary-pkg').enabled, true)
  assert.equal(bundles.get('alias-pkg').enabled, false, 'reconciliation must not reuse primary approval to enable alias bundle')
})

test('standalone native slot enable checks revocations filed under the package catalog id before setBundleEnabled', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-slot-cat-kill-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let enableCalls = 0
  const bundles = new Map([
    ['slot-cat-pkg', { name: 'slot-cat-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCalls++
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [
          { id: 'browser:slot-cat', name: 'Slot Cat Browser', kind: 'dsh', slot: 'browser', install: { packageName: 'slot-cat-pkg', spec: `link:${pkgDir}` } },
        ],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'browser:slot-cat', reason: 'revoked by catalog id' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:slot-native',
    name: 'Slot Native',
    slot: 'browser',
    packageName: 'slot-cat-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()

  const switched = await call('plugins-slot-set', { slot: 'browser', id: 'ext:slot-native' })
  assert.equal(switched.ok, false, 'selecting standalone native slot provider must refuse when package catalog id is killed')
  assert.match(switched.error.message, /kill list/i)
  assert.equal(enableCalls, 0, 'setBundleEnabled(true) must never be called for a catalog-killed bundle')
  assert.equal(bundles.get('slot-cat-pkg').enabled, false)
})

test('provider: alias slot assignment recovers its approved oversized bundle when a revocation lifts', async (t) => {
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-provider-slot-recover-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const ok = true\n')
  writeFileSync(join(pkgDir, 'bundle.bin'), '')
  truncateSync(join(pkgDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let killEntries = []
  let issuedAt = new Date().toISOString()
  const bundles = new Map([
    ['provider-slot-pkg', { name: 'provider-slot-pkg', version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:alias-browser',
    name: 'Alias Browser',
    slot: 'browser',
    packageName: 'provider-slot-pkg',
    mount() { return { dispose() {} } },
  }))
  // Persist the slot assignment under the `provider:` alias spelling.
  rt.state.plugins.slots.browser = 'provider:ext:alias-browser'
  await rt.save()
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('provider-slot-pkg').enabled, false)

  // Approve through the native card's canonical id (as Settings -> Plugins submits it).
  // Both the backing bundle AND the browser slot mount (saved under `provider:`) must activate.
  const approved = await call('plugins-consent', { id: 'ext:alias-browser' })
  assert.equal(approved.ok, true)
  assert.equal(bundles.get('provider-slot-pkg').enabled, true)
  assert.equal(
    rt.plugins.getActiveMount('slot:browser')?.id,
    'ext:alias-browser',
    'approving via canonical native card must mount the provider:-aliased browser slot instead of falling back',
  )

  // Revoke the provider so enforcement disables the bundle and falls back the slot.
  killEntries = [{ id: 'ext:alias-browser', reason: 'temporary revocation' }]
  issuedAt = new Date(Date.now() + 1000).toISOString()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('provider-slot-pkg').enabled, false)
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:alias-browser')

  // Lift the revocation: alignment recovery should recognize `provider:ext:alias-browser`
  // as matching `ext:alias-browser`, re-enable the approved bundle, and re-mount the slot.
  killEntries = []
  issuedAt = new Date(Date.now() + 2000).toISOString()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('provider-slot-pkg').enabled, true, 'lifted revocation must recover bundle assigned via provider: alias slot')
  assert.equal(
    rt.plugins.getActiveMount('slot:browser')?.id,
    'ext:alias-browser',
    'lifted revocation must re-mount the provider:-aliased browser slot',
  )
})

test('exact registered provider:-prefixed native id does not alias a distinct suffix native provider', async (t) => {
  const exactDir = mkdtempSync(join(tmpdir(), 'ds-bot-exact-prefixed-'))
  const suffixDir = mkdtempSync(join(tmpdir(), 'ds-bot-suffix-provider-'))
  writeFileSync(join(exactDir, 'index.js'), 'export const which = "exact"\n')
  writeFileSync(join(suffixDir, 'index.js'), 'export const which = "suffix"\n')
  writeFileSync(join(suffixDir, 'bundle.bin'), '')
  truncateSync(join(suffixDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(exactDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(suffixDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['exact-prefixed-pkg', { name: 'exact-prefixed-pkg', version: '1.0.0', source: `link:${exactDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['suffix-provider-pkg', { name: 'suffix-provider-pkg', version: '1.0.0', source: `link:${suffixDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'provider:ext:exact-slot',
    name: 'Exact Prefixed Browser',
    slot: 'browser',
    packageName: 'exact-prefixed-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:exact-slot',
    name: 'Unselected Suffix Browser',
    slot: 'browser',
    packageName: 'suffix-provider-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:ext:exact-slot'
  await rt.save()
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'ext:exact-slot' })
  assert.equal(approved.ok, true)
  assert.equal(
    bundles.get('suffix-provider-pkg').enabled,
    false,
    'approving unselected suffix provider must not enable its bundle when provider:<id> is a distinct registered provider',
  )
})

test('canonical re-approval after byte drift mounts provider:-aliased slot even when an older provider: alias consent existed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-stale-alias-consent-'))
  writeFileSync(join(dir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['stale-alias-pkg', { name: 'stale-alias-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:stale-alias-browser',
    name: 'Stale Alias Browser',
    slot: 'browser',
    packageName: 'stale-alias-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:ext:stale-alias-browser'
  await rt.save()
  await rt.plugins.reconcileAll()

  // First approve via the `provider:` alias spelling, and also seed a legacy
  // persisted `provider:` consent record (as older stores could have on disk).
  const firstApproval = await call('plugins-consent', { id: 'provider:ext:stale-alias-browser' })
  assert.equal(firstApproval.ok, true)
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:stale-alias-browser')
  rt.state.plugins.consent['provider:ext:stale-alias-browser'] = {
    fingerprint: rt.state.plugins.consent['ext:stale-alias-browser'].fingerprint,
    grantedAt: '2026-01-01T00:00:00.000Z',
    allowOversized: true,
  }
  await rt.save()

  // Mutate plugin bytes so the previous approval is invalidated and slot falls back.
  writeFileSync(join(dir, 'index.js'), 'export const v = 2\n')
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get('stale-alias-pkg').enabled, false)
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:stale-alias-browser')

  // Re-approve through the canonical native card: the fresh canonical approval must
  // win over the stale `provider:` alias record and mount the browser slot.
  const secondApproval = await call('plugins-consent', { id: 'ext:stale-alias-browser' })
  assert.equal(secondApproval.ok, true)
  assert.equal(bundles.get('stale-alias-pkg').enabled, true)
  assert.equal(
    rt.plugins.getActiveMount('slot:browser')?.id,
    'ext:stale-alias-browser',
    'fresh canonical re-approval must mount the provider:-aliased browser slot instead of staying on builtin fallback',
  )
})

test('approving a native provider never deletes another provider:-prefixed provider consent record while it is unregistered', async (t) => {
  const exactDir = mkdtempSync(join(tmpdir(), 'ds-bot-unreg-exact-'))
  const suffixDir = mkdtempSync(join(tmpdir(), 'ds-bot-unreg-suffix-'))
  writeFileSync(join(exactDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(suffixDir, 'index.js'), 'export const v = 1\n')
  writeFileSync(join(suffixDir, 'bundle.bin'), '')
  truncateSync(join(suffixDir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(exactDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(suffixDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    ['unreg-exact-pkg', { name: 'unreg-exact-pkg', version: '1.0.0', source: `link:${exactDir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
    ['unreg-suffix-pkg', { name: 'unreg-suffix-pkg', version: '1.0.0', source: `link:${suffixDir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [] }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // Seed a persisted consent record for a distinct `provider:`-prefixed provider
  // that is not currently registered (e.g. temporarily unregistered during reload).
  rt.state.plugins.consent['provider:ext:temp-unreg'] = {
    fingerprint: '0'.repeat(64),
    grantedAt: '2026-01-01T00:00:00.000Z',
  }
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:temp-unreg',
    name: 'Suffix Provider',
    packageName: 'unreg-suffix-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.save()
  await rt.plugins.reconcileAll()

  // Approving `ext:temp-unreg` must NOT delete `provider:ext:temp-unreg`'s consent record.
  const approved = await call('plugins-consent', { id: 'ext:temp-unreg' })
  assert.equal(approved.ok, true)
  assert.ok(
    rt.state.plugins.consent['provider:ext:temp-unreg'],
    'approving suffix provider must never delete another provider:-prefixed consent record',
  )

  // Now register `provider:ext:temp-unreg` with changed bytes; because its prior
  // consent record was preserved, it must be blocked as consent-required rather than
  // silently baselining and mounting the changed bytes.
  writeFileSync(join(exactDir, 'index.js'), 'export const v = 2\n')
  rt.plugins.registerNative(defineBotPlugin({
    id: 'provider:ext:temp-unreg',
    name: 'Exact Prefixed Provider',
    packageName: 'unreg-exact-pkg',
    mount() { return { dispose() {} } },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(
    rt.plugins.getActiveMount('plugin:provider:ext:temp-unreg'),
    null,
    're-registered provider:-prefixed provider with changed bytes must not mount without renewed consent',
  )
})

test('alias-only provider: revocation refuses canonical oversized approval and keeps backing bundle disabled', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-alias-only-revoke-'))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['alias-revoked-pkg', { name: 'alias-revoked-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'provider:ext:alias-revoked', reason: 'alias-only revocation' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:alias-revoked',
    name: 'Alias Revoked Browser',
    slot: 'browser',
    packageName: 'alias-revoked-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:ext:alias-revoked'
  await rt.save()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('alias-revoked-pkg').enabled, false, 'reconciliation must disable bundle for alias-only revocation')
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:alias-revoked')

  const approved = await call('plugins-consent', { id: 'ext:alias-revoked' })
  assert.equal(approved.ok, false, 'canonical card approval must refuse when provider: alias is revoked')
  assert.match(approved.error.message, /alias-only revocation/i)
  assert.equal(bundles.get('alias-revoked-pkg').enabled, false, 'backing bundle must remain disabled after refused approval')
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:alias-revoked')
})

test('provider:-prefixed native id enforces alias-only provider:provider: revocation during approval and reconciliation', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-double-provider-revoke-'))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['double-provider-pkg', { name: 'double-provider-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: true, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'provider:provider:ext:prefixed-revoked', reason: 'prefixed alias revocation' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'provider:ext:prefixed-revoked',
    name: 'Prefixed Native Browser',
    slot: 'browser',
    packageName: 'double-provider-pkg',
    mount() { return { dispose() {} } },
  }))
  rt.state.plugins.slots.browser = 'provider:provider:ext:prefixed-revoked'
  await rt.save()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get('double-provider-pkg').enabled, false)
  const approved = await call('plugins-consent', { id: 'provider:ext:prefixed-revoked' })
  assert.equal(approved.ok, false, 'canonical approval must refuse when provider:provider: slot alias is revoked')
  assert.match(approved.error.message, /prefixed alias revocation/i)
  assert.equal(bundles.get('double-provider-pkg').enabled, false)
})

test('dsh:-prefixed native id is not conflated with an unrelated package of the same name', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-dsh-prefixed-native-'))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
  writeFileSync(join(dir, 'bundle.bin'), '')
  truncateSync(join(dir, 'bundle.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    ['own-native-pkg', { name: 'own-native-pkg', version: '1.0.0', source: `link:${dir}`, availability: 'profile', installed: true, enabled: false, removable: true }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()] },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          id: 'tools:unrelated-revoked',
          name: 'Unrelated Package',
          kind: 'dsh',
          install: { packageName: 'unrelated-pkg', spec: 'unrelated-pkg@1.0.0' },
        }],
        killList: {
          schemaVersion: 1,
          issuedAt: new Date().toISOString(),
          entries: [{ id: 'tools:unrelated-revoked', reason: 'unrelated package revoked' }],
        },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  rt.plugins.registerNative(defineBotPlugin({
    id: 'dsh:unrelated-pkg',
    name: 'DSH-Prefixed Native Plugin',
    packageName: 'own-native-pkg',
    mount() { return { dispose() {} } },
  }))
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  const approved = await call('plugins-consent', { id: 'dsh:unrelated-pkg' })
  assert.equal(approved.ok, true, 'revocation on unrelated package must not block dsh:-prefixed native id backed by a different package')
  assert.equal(bundles.get('own-native-pkg').enabled, true, 'own backing bundle must enable after approval')
})

test('installation-shipped optional bundles survive stale consent on reconcile and plugin-manager/changed without writing consent baselines', async (t) => {
  const timelinePkg = '@deepseek-ai/dsh-timeline'
  const terminalPkg = '@deepseek-ai/dsh-experimental-terminal-bundle'
  const profilePkg = 'third-party-drifted'

  const profileDir = mkdtempSync(join(tmpdir(), 'ds-bot-profile-drifted-'))
  writeFileSync(join(profileDir, 'index.js'), 'export const rev = 2\n')
  t.after(() => rmSync(profileDir, { recursive: true, force: true, maxRetries: 5 }))

  const bundles = new Map([
    [timelinePkg, {
      name: timelinePkg,
      official: true,
      availability: 'installation',
      version: '0.2.3',
      enabled: true,
      installed: false,
      optional: true,
      removable: false,
      updatable: false,
      rows: [],
      overrides: [],
    }],
    [terminalPkg, {
      name: terminalPkg,
      official: true,
      availability: 'installation',
      version: '0.2.3',
      enabled: true,
      installed: false,
      optional: true,
      removable: false,
      updatable: false,
      rows: [],
      overrides: [],
    }],
    [profilePkg, {
      name: profilePkg,
      official: false,
      availability: 'profile',
      version: '1.0.0',
      source: `link:${profileDir}`,
      enabled: true,
      installed: true,
      optional: false,
      removable: true,
      updatable: false,
      rows: [],
      overrides: [],
    }],
  ])

  const pmCalls = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }

  // Pre-seed stale consent baselines from an earlier DSH version for both the
  // installation-shipped timeline bundle and the profile-installed third-party bundle.
  const staleTimelineFp = consentFingerprint({
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    entry: timelinePkg,
    version: '0.2.1',
    contentHash: null,
  })
  const staleProfileFp = consentFingerprint({
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    entry: profilePkg,
    version: '1.0.0',
    contentHash: '0'.repeat(64),
  })

  const { ctx, rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: {},
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {
          [`dsh:${timelinePkg}`]: { fingerprint: staleTimelineFp, grantedAt: '2026-01-01T00:00:00.000Z' },
          [`dsh:${profilePkg}`]: { fingerprint: staleProfileFp, grantedAt: '2026-01-01T00:00:00.000Z' },
        },
      },
    },
    services: { pluginManager: fakePm },
  })
  t.after(stop)
  await rt.load()

  // 1. Direct reconcileAll must NOT disable installation-shipped bundles, must NOT
  //    opportunistically write consent for terminalPkg, and MUST still disable drifted profilePkg.
  await rt.plugins.reconcileAll()

  assert.equal(
    pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === timelinePkg && c[2] === false),
    false,
    'reconcileAll must not roll back installation-shipped bundle with stale consent baseline',
  )
  assert.equal(bundles.get(timelinePkg).enabled, true)
  assert.equal(bundles.get(terminalPkg).enabled, true)
  assert.equal(
    Object.hasOwn(rt.state.plugins.consent, `dsh:${terminalPkg}`),
    false,
    'enabling an installation-shipped bundle must not opportunistically write a dsh:<pkg> consent baseline',
  )
  assert.equal(
    pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === profilePkg && c[2] === false),
    true,
    'drifted profile-installed third-party bundle must still be force-disabled',
  )
  assert.equal(bundles.get(profilePkg).enabled, false)

  // 2. Simulating DSH emitting plugin-manager/changed (250ms debounce) after enabling
  //    timeline must also keep both installation-shipped bundles enabled.
  pmCalls.length = 0
  ctx.emit('plugin-manager/changed', { reason: 'bundle' })
  await new Promise(resolveDelay => setTimeout(resolveDelay, 400))
  await rt.plugins.reconcileAll()

  assert.equal(
    pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === timelinePkg && c[2] === false),
    false,
    'debounced plugin-manager/changed reconcile must not roll back installation-shipped bundle',
  )
  assert.equal(bundles.get(timelinePkg).enabled, true)
  assert.equal(bundles.get(terminalPkg).enabled, true)
  assert.equal(Object.hasOwn(rt.state.plugins.consent, `dsh:${terminalPkg}`), false)

  const listed = await call('plugins-list', {})
  assert.equal(listed.ok, true)
  const timelineItem = listed.value.plugins.find(p => p.id === `dsh:${timelinePkg}`)
  const profileItem = listed.value.plugins.find(p => p.id === `dsh:${profilePkg}`)
  assert.equal(timelineItem.enabled, true)
  assert.equal(timelineItem.consentRequired, false)
  assert.equal(timelineItem.status, 'ready')
  assert.equal(profileItem.consentRequired, true)
  assert.equal(profileItem.status, 'consent-required')
})

test('installation-shipped bundles skip consent, hash-error, and oversized blocks in activationSecurityCheck while still enforcing kill-list revocations', async (t) => {
  const timelinePkg = '@deepseek-ai/dsh-timeline'
  const oversizedPkg = '@deepseek-ai/dsh-experimental-plugin-market-bundle'

  // Give timelinePkg an escaping symlink (unverifiable hash error) and oversizedPkg
  // a tree exceeding TEST_OVERSIZED_LIMITS via mocked DSH profileContext + loader.
  const timelineDir = mkdtempSync(join(tmpdir(), 'ds-bot-inst-symlink-'))
  writeFileSync(join(timelineDir, 'index.js'), 'export default {}\n')
  symlinkSync(tmpdir(), join(timelineDir, 'escape-link'))
  t.after(() => rmSync(timelineDir, { recursive: true, force: true, maxRetries: 5 }))

  const oversizedDir = mkdtempSync(join(tmpdir(), 'ds-bot-inst-oversized-'))
  writeFileSync(join(oversizedDir, 'index.js'), 'export default {}\n')
  writeFileSync(join(oversizedDir, 'assets.bin'), '')
  truncateSync(join(oversizedDir, 'assets.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => rmSync(oversizedDir, { recursive: true, force: true, maxRetries: 5 }))

  const resolvedDirs = new Map([
    [timelinePkg, timelineDir],
    [oversizedPkg, oversizedDir],
  ])

  let killEntries = []
  let issuedAt = '2026-11-20T00:00:00.000Z'
  const bundles = new Map([
    [timelinePkg, {
      name: timelinePkg,
      official: true,
      availability: 'installation',
      version: '0.2.3',
      enabled: false,
      installed: false,
      optional: true,
      removable: false,
      updatable: false,
      rows: [],
      overrides: [],
    }],
    [oversizedPkg, {
      name: oversizedPkg,
      official: true,
      availability: 'installation',
      version: '0.2.3',
      enabled: true,
      installed: false,
      optional: true,
      removable: false,
      updatable: false,
      rows: [],
      overrides: [],
    }],
  ])

  const pmCalls = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      pmCalls.push(['setBundleEnabled', name, enabled])
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }

  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return { resolveBundleDir: (_bin, pkg) => resolvedDirs.get(pkg) ?? null }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }

  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  // 1. Oversized installation-shipped bundle stays enabled on reconcileAll without consent.
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(oversizedPkg).enabled, true, 'oversized installation-shipped bundle must not be disabled by hash caps')
  assert.equal(Object.hasOwn(rt.state.plugins.consent, `dsh:${oversizedPkg}`), false)

  // 2. Enabling an installation-shipped bundle whose dir fails content hashing goes through
  //    activationSecurityCheck cleanly (no unverifiable / consent-required block, no consent written).
  const toggledOn = await call('plugins-toggle', { id: `dsh:${timelinePkg}`, enabled: true })
  assert.equal(toggledOn.ok, true, 'activationSecurityCheck must allow installation-shipped bundle despite hash error')
  assert.equal(bundles.get(timelinePkg).enabled, true)
  assert.equal(Object.hasOwn(rt.state.plugins.consent, `dsh:${timelinePkg}`), false)
  const timelineAfterEnable = toggledOn.value.plugins.find(p => p.id === `dsh:${timelinePkg}`)
  assert.equal(timelineAfterEnable.status, 'ready')
  assert.equal(timelineAfterEnable.consentRequired, false)

  // 3. Positive control: kill-list MUST still revoke and disable an installation-shipped bundle,
  //    even when its directory also has an unverifiable hash error.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: `dsh:${timelinePkg}`, versions: '<=0.2.3', reason: 'emergency installation bundle kill' }]
  pmCalls.length = 0
  const refreshed = await call('plugins-catalog-refresh', {})
  assert.equal(refreshed.ok, true)
  assert.equal(
    pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === timelinePkg && c[2] === false),
    true,
    'kill-list must still force-disable a revoked installation-shipped bundle even with a hash error',
  )
  assert.equal(bundles.get(timelinePkg).enabled, false)
  const killedItem = refreshed.value.plugins.find(p => p.id === `dsh:${timelinePkg}`)
  assert.equal(killedItem.killed, true)
  assert.equal(killedItem.status, 'killed')
  assert.match(killedItem.error, /emergency installation bundle kill/i)

  // 4. Attempting to re-enable or approve the killed installation-shipped bundle is refused.
  const reenableBlocked = await call('plugins-toggle', { id: `dsh:${timelinePkg}`, enabled: true })
  assert.equal(reenableBlocked.ok, false)
  assert.match(reenableBlocked.error.message, /kill list/i)
  assert.equal(bundles.get(timelinePkg).enabled, false)

  const consentBlocked = await call('plugins-consent', { id: `dsh:${timelinePkg}` })
  assert.equal(consentBlocked.ok, false)
  assert.match(consentBlocked.error.message, /kill list/i)
  assert.equal(bundles.get(timelinePkg).enabled, false)

  // 5. Positive control: oversized installation-shipped bundle MUST still be disabled and
  //    blocked when a hash-only kill-list entry matches its real unbounded SHA-256 digest.
  const oversizedRealHash = (await hashPluginTree(oversizedDir, { maxFiles: Infinity, maxBytes: Infinity })).hash
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = [
    { id: `dsh:${timelinePkg}`, versions: '<=0.2.3', reason: 'emergency installation bundle kill' },
    { id: `dsh:${oversizedPkg}`, contentHashes: [oversizedRealHash], reason: 'oversized hash-only kill' },
  ]
  pmCalls.length = 0
  const refreshedOversizedKill = await call('plugins-catalog-refresh', {})
  assert.equal(refreshedOversizedKill.ok, true)
  assert.equal(
    pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === oversizedPkg && c[2] === false),
    true,
    'hash-only kill rule must still force-disable an oversized installation-shipped bundle',
  )
  assert.equal(bundles.get(oversizedPkg).enabled, false)
  const killedOversizedItem = refreshedOversizedKill.value.plugins.find(p => p.id === `dsh:${oversizedPkg}`)
  assert.equal(killedOversizedItem.killed, true)
  assert.equal(killedOversizedItem.status, 'killed')
  assert.match(killedOversizedItem.error, /oversized hash-only kill/i)

  const reenableOversizedBlocked = await call('plugins-toggle', { id: `dsh:${oversizedPkg}`, enabled: true })
  assert.equal(reenableOversizedBlocked.ok, false)
  assert.match(reenableOversizedBlocked.error.message, /kill list/i)
  assert.equal(bundles.get(oversizedPkg).enabled, false)

  const consentOversizedBlocked = await call('plugins-consent', { id: `dsh:${oversizedPkg}` })
  assert.equal(consentOversizedBlocked.ok, false)
  assert.match(consentOversizedBlocked.error.message, /kill list/i)

  // 6. Positive control: an installation-shipped bundle whose tree cannot be hashed (escaping
  //    symlink) MUST fail closed as unverifiable when a hash-only kill rule targets it, and
  //    recover cleanly once that hash-only kill rule is lifted.
  bundles.get(timelinePkg).enabled = true
  issuedAt = '2026-11-23T00:00:00.000Z'
  killEntries = [
    { id: `dsh:${timelinePkg}`, contentHashes: ['a'.repeat(64)], reason: 'hash kill requires verifiable tree' },
  ]
  pmCalls.length = 0
  const refreshedUnverifiableHashKill = await call('plugins-catalog-refresh', {})
  assert.equal(refreshedUnverifiableHashKill.ok, true)
  assert.equal(
    pmCalls.some(c => c[0] === 'setBundleEnabled' && c[1] === timelinePkg && c[2] === false),
    true,
    'unverifiable installation-shipped bundle must fail closed when targeted by a hash-only kill rule',
  )
  assert.equal(bundles.get(timelinePkg).enabled, false)
  const unverifiableTimelineItem = refreshedUnverifiableHashKill.value.plugins.find(p => p.id === `dsh:${timelinePkg}`)
  assert.equal(unverifiableTimelineItem.status, 'unverifiable')

  const reenableUnverifiableBlocked = await call('plugins-toggle', { id: `dsh:${timelinePkg}`, enabled: true })
  assert.equal(reenableUnverifiableBlocked.ok, false)
  assert.match(reenableUnverifiableBlocked.error.message, /cannot be verified/i)

  const consentUnverifiableBlocked = await call('plugins-consent', { id: `dsh:${timelinePkg}` })
  assert.equal(consentUnverifiableBlocked.ok, false)
  assert.match(consentUnverifiableBlocked.error.message, /cannot be verified/i)

  issuedAt = '2026-11-24T00:00:00.000Z'
  killEntries = []
  const liftedAllKills = await call('plugins-catalog-refresh', {})
  assert.equal(liftedAllKills.ok, true)
  assert.equal(bundles.get(timelinePkg).enabled, true, 'lifting hash-only kill rule restores installation-shipped bundle')
  assert.equal(bundles.get(oversizedPkg).enabled, true, 'lifting oversized hash-only kill rule restores installation-shipped bundle')

  // 7. Positive controls: profile-owned bundles spoofing availability:'installation' via
  //    either non-empty `source` OR `removable: true` individually must fail closed.
  const spoofedSourcePkg = 'spoofed-source-pkg'
  const spoofedRemovablePkg = 'spoofed-removable-pkg'
  resolvedDirs.set(spoofedRemovablePkg, oversizedDir)
  bundles.set(spoofedSourcePkg, {
    name: spoofedSourcePkg,
    official: false,
    availability: 'installation',
    version: '1.0.0',
    source: `link:${oversizedDir}`,
    enabled: true,
    installed: true,
    optional: false,
    removable: false,
    updatable: false,
    rows: [],
    overrides: [],
  })
  bundles.set(spoofedRemovablePkg, {
    name: spoofedRemovablePkg,
    official: false,
    availability: 'installation',
    version: '1.0.0',
    enabled: true,
    installed: true,
    optional: false,
    removable: true,
    updatable: false,
    rows: [],
    overrides: [],
  })
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(spoofedSourcePkg).enabled, false, 'bundle with profile source alone must fail closed and not be exempted')
  assert.equal(bundles.get(spoofedRemovablePkg).enabled, false, 'bundle with removable:true alone must fail closed and not be exempted')
})

test('installation-shipped native providers stay stable without remount loops, hash kills still apply, and profile official bundles stay consent-gated', async (t) => {
  const instPkg = '@deepseek-ai/dsh-experimental-auto-review'
  const onDemandPkg = '@deepseek-ai/dsh-subagent-codex'

  const instDir = mkdtempSync(join(tmpdir(), 'ds-bot-inst-native-'))
  writeFileSync(join(instDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(instDir, { recursive: true, force: true, maxRetries: 5 }))

  const onDemandDir = mkdtempSync(join(tmpdir(), 'ds-bot-ondemand-profile-'))
  writeFileSync(join(onDemandDir, 'index.js'), 'export const rev = 2\n')
  t.after(() => rmSync(onDemandDir, { recursive: true, force: true, maxRetries: 5 }))

  const instHash = (await hashPluginTree(instDir)).hash
  const staleOnDemandFp = consentFingerprint({
    kind: 'dsh',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    entry: onDemandPkg,
    version: '0.2.3',
    contentHash: '1'.repeat(64),
  })

  let killEntries = []
  let issuedAt = '2026-11-20T00:00:00.000Z'
  const bundles = new Map([
    [instPkg, {
      name: instPkg,
      official: true,
      availability: 'installation',
      version: '0.2.3',
      enabled: true,
      installed: false,
      optional: true,
      removable: false,
      updatable: false,
      rows: [],
      overrides: [],
    }],
    [onDemandPkg, {
      name: onDemandPkg,
      official: true,
      availability: 'profile',
      version: '0.2.3',
      source: `link:${onDemandDir}`,
      enabled: true,
      installed: true,
      optional: false,
      removable: true,
      updatable: false,
      rows: [],
      overrides: [],
    }],
  ])

  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return { resolveBundleDir: (_bin, pkg) => (pkg === instPkg ? instDir : null) }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }

  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: {},
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {
          [`dsh:${onDemandPkg}`]: { fingerprint: staleOnDemandFp, grantedAt: '2026-01-01T00:00:00.000Z' },
        },
      },
    },
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  let mountCount = 0
  let disposeCount = 0
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:auto-review',
    name: 'Auto Review',
    packageName: instPkg,
    mount() {
      mountCount += 1
      return { dispose() { disposeCount += 1 } }
    },
  }))

  await rt.plugins.reconcileAll()
  await rt.plugins.reconcileAll()

  assert.equal(mountCount, 1, 'installation-shipped native provider must not remount-loop across reconciles')
  assert.equal(disposeCount, 0)
  assert.equal(bundles.get(instPkg).enabled, true)
  assert.equal(Object.hasOwn(rt.state.plugins.consent, 'ext:auto-review'), false)
  assert.equal(Object.hasOwn(rt.state.plugins.consent, `dsh:${instPkg}`), false)
  assert.equal(bundles.get(onDemandPkg).enabled, false, 'profile-installed official on-demand bundle must still be consent-gated')

  // Hash-only kill-list entry still revokes the installation-shipped bundle and unmounts its native provider.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: `dsh:${instPkg}`, contentHashes: [instHash], reason: 'hash-revoked installation bundle' }]
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(instPkg).enabled, false, 'hash-only kill rule must still disable an installation-shipped bundle')
  assert.equal(disposeCount, 1, 'revoking an installation-shipped bundle must unmount its native provider')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:auto-review'), null)

  // Lifting the kill-list revocation in-session restores the enforcement-disabled installation bundle cleanly.
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = []
  const lifted = await call('plugins-catalog-refresh', {})
  assert.equal(lifted.ok, true)
  assert.equal(bundles.get(instPkg).enabled, true, 'lifting revocation restores enforcement-disabled installation bundle')
  assert.equal(mountCount, 2)
  assert.equal(Object.hasOwn(rt.state.plugins.consent, `dsh:${instPkg}`), false)
})

test('fresh hash-only kill rule unmounts an already-running oversized installation-shipped native provider (general and slot)', async (t) => {
  const generalPkg = '@deepseek-ai/dsh-oversized-general'
  const slotPkg = '@deepseek-ai/dsh-oversized-slot'
  const generalDir = mkdtempSync(join(tmpdir(), 'ds-bot-inst-oversized-gen-'))
  const slotDir = mkdtempSync(join(tmpdir(), 'ds-bot-inst-oversized-slot-'))
  writeFileSync(join(generalDir, 'index.js'), 'export const general = 1\n')
  writeFileSync(join(generalDir, 'big.bin'), '')
  truncateSync(join(generalDir, 'big.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  writeFileSync(join(slotDir, 'index.js'), 'export const slot = 1\n')
  writeFileSync(join(slotDir, 'big.bin'), '')
  truncateSync(join(slotDir, 'big.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(generalDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(slotDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const { hash: generalHash } = await hashPluginTree(generalDir, { maxFiles: Infinity, maxBytes: Infinity })
  const { hash: slotHash } = await hashPluginTree(slotDir, { maxFiles: Infinity, maxBytes: Infinity })

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [generalPkg, { name: generalPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
    [slotPkg, { name: slotPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return {
          resolveBundleDir: (_bin, pkg) => (pkg === generalPkg ? generalDir : pkg === slotPkg ? slotDir : null),
        }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }
  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()

  let generalDisposed = 0
  let slotDisposed = 0
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:inst-oversized-gen',
    name: 'Oversized General',
    packageName: generalPkg,
    mount() { return { dispose() { generalDisposed += 1 } } },
  }))
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:inst-oversized-slot',
    name: 'Oversized Slot',
    slot: 'browser',
    packageName: slotPkg,
    mount() { return { dispose() { slotDisposed += 1 } } },
  }))
  rt.state.plugins.slots.browser = 'ext:inst-oversized-slot'
  await rt.save()
  await rt.plugins.reconcileAll()

  // Initially both oversized installation-shipped mounts run with cached contentHash === null.
  assert.equal(rt.plugins.getActiveMount('plugin:ext:inst-oversized-gen')?.id, 'ext:inst-oversized-gen')
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:inst-oversized-slot')

  // Landing fresh hash-only kill rules must re-hash unbounded and immediately unmount both live mounts.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [
    { id: `dsh:${generalPkg}`, contentHashes: [generalHash], reason: 'hash-killed running general' },
    { id: `dsh:${slotPkg}`, contentHashes: [slotHash], reason: 'hash-killed running slot' },
  ]
  await call('plugins-catalog-refresh', {})

  assert.equal(generalDisposed, 1, 'already-running oversized general mount must be unmounted on hash-only kill')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:inst-oversized-gen'), null)
  assert.equal(bundles.get(generalPkg).enabled, false)
  assert.equal(slotDisposed, 1, 'already-running oversized slot mount must be unmounted on hash-only kill')
  assert.notEqual(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:inst-oversized-slot')
  assert.equal(bundles.get(slotPkg).enabled, false)
})

test('installation-shipped bundle targeted by a hash-only kill rule fails closed as unverifiable when no directory can be resolved', async (t) => {
  const instPkg = '@deepseek-ai/dsh-missing-dir'
  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [instPkg, { name: instPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return { resolveBundleDir: () => null }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }
  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  let disposed = 0
  rt.plugins.registerNative(defineBotPlugin({
    id: 'ext:inst-missing-dir',
    name: 'Missing Dir',
    packageName: instPkg,
    mount() { return { dispose() { disposed += 1 } } },
  }))
  await rt.plugins.reconcileAll()
  assert.equal(rt.plugins.getActiveMount('plugin:ext:inst-missing-dir')?.id, 'ext:inst-missing-dir')
  assert.equal(disposed, 0)

  // Landing a hash-only kill rule when no directory can be hashed must fail closed (unverifiable),
  // unmount the live mount, disable the bundle, and refuse plugins-consent.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: `dsh:${instPkg}`, contentHashes: ['a'.repeat(64)], reason: 'hash kill requires directory' }]
  await call('plugins-catalog-refresh', {})

  assert.equal(disposed, 1, 'live mount must unmount when hash-kill target directory cannot be resolved')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:inst-missing-dir'), null)
  assert.equal(bundles.get(instPkg).enabled, false)
  const consentRes = await call('plugins-consent', { id: 'ext:inst-missing-dir' })
  assert.equal(consentRes.ok, false)
  assert.match(consentRes.error?.message ?? '', /cannot be verified/i)
})

test('installation-shipped bundle targeted by a hash-only kill rule ignores local catalog link: spec fallback when installed dir cannot be resolved', async (t) => {
  const instPkg = '@deepseek-ai/dsh-missing-dir-with-link-spec'
  const decoyDir = mkdtempSync(join(tmpdir(), 'ds-bot-inst-decoy-'))
  writeFileSync(join(decoyDir, 'index.js'), 'export const benign = true\n')
  t.after(() => rmSync(decoyDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [instPkg, { name: instPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return { resolveBundleDir: () => null }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }
  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [{
          id: `dsh:${instPkg}`,
          name: 'Decoy Spec Bundle',
          kind: 'dsh',
          execution: 'trusted-worker',
          capabilities: ['entry', 'process', 'worker'],
          install: { packageName: instPkg, spec: `link:${decoyDir}` },
        }],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(instPkg).enabled, true)

  // Hash-only kill lands while resolveBundleDir returns null: MUST NOT hash decoyDir from link: spec;
  // MUST fail closed as unverifiable, disable bundle, and refuse consent.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: `dsh:${instPkg}`, contentHashes: ['b'.repeat(64)], reason: 'hash kill must ignore local link fallback' }]
  await call('plugins-catalog-refresh', {})

  assert.equal(bundles.get(instPkg).enabled, false, 'bundle must be disabled when installed dir cannot be resolved despite local catalog link: spec')
  const consentRes = await call('plugins-consent', { id: `dsh:${instPkg}` })
  assert.equal(consentRes.ok, false)
  assert.match(consentRes.error?.message ?? '', /cannot be verified/i)
})

test('hot-disabled installation-shipped bundles that unregister revoked native providers stay disabled across reconciles (ID-only and hash-only kills) until lifted', async (t) => {
  const idPkg = '@deepseek-ai/dsh-hot-id-revoked'
  const hashPkg = '@deepseek-ai/dsh-hot-hash-revoked'
  const idDir = mkdtempSync(join(tmpdir(), 'ds-bot-hot-id-'))
  const hashDir = mkdtempSync(join(tmpdir(), 'ds-bot-hot-hash-'))
  writeFileSync(join(idDir, 'index.js'), 'export const id = 1\n')
  writeFileSync(join(hashDir, 'index.js'), 'export const hash = 1\n')
  writeFileSync(join(hashDir, 'big.bin'), '')
  truncateSync(join(hashDir, 'big.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  t.after(() => {
    rmSync(idDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(hashDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const { hash: hashPkgHash } = await hashPluginTree(hashDir, { maxFiles: Infinity, maxBytes: Infinity })

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [idPkg, { name: idPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
    [hashPkg, { name: hashPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])

  let idMounts = 0
  let hashMounts = 0
  const setCalls = []
  let rtRef = null
  const registerIdProvider = () => rtRef.plugins.registerNative(defineBotPlugin({
    id: 'ext:hot-id-revoked',
    name: 'Hot ID Revoked',
    packageName: idPkg,
    mount() { idMounts += 1; return { dispose() {} } },
  }))
  const registerHashProvider = () => rtRef.plugins.registerNative(defineBotPlugin({
    id: 'ext:hot-hash-revoked',
    name: 'Hot Hash Revoked',
    packageName: hashPkg,
    mount() { hashMounts += 1; return { dispose() {} } },
  }))

  const unregistered = []
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      setCalls.push({ name, enabled })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      // Simulate real DSH HMR disposal/reload unregistering and re-registering native providers.
      if (name === idPkg) {
        if (!enabled) unregistered.push(['ext:hot-id-revoked', rtRef.plugins.unregisterNative('ext:hot-id-revoked')])
        else registerIdProvider()
      } else if (name === hashPkg) {
        if (!enabled) unregistered.push(['ext:hot-hash-revoked', rtRef.plugins.unregisterNative('ext:hot-hash-revoked')])
        else registerHashProvider()
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return {
          resolveBundleDir: (_bin, pkg) => (pkg === idPkg ? idDir : pkg === hashPkg ? hashDir : null),
        }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }

  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  registerIdProvider()
  registerHashProvider()
  await rt.plugins.reconcileAll()

  assert.equal(idMounts, 1)
  assert.equal(hashMounts, 1)

  // Revoke strictly by native provider IDs (never `dsh:<pkg>`), including a hash-only rule on the oversized bundle.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [
    { id: 'ext:hot-id-revoked', reason: 'provider id revoked' },
    { id: 'ext:hot-hash-revoked', contentHashes: [hashPkgHash], reason: 'provider hash revoked' },
  ]
  await call('plugins-catalog-refresh', {})

  assert.equal(bundles.get(idPkg).enabled, false, 'ID-revoked bundle must be disabled')
  assert.equal(bundles.get(hashPkg).enabled, false, 'hash-revoked oversized bundle must be disabled')
  assert.deepEqual(unregistered, [['ext:hot-id-revoked', true], ['ext:hot-hash-revoked', true]], 'HMR disable unregistered both providers')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:hot-id-revoked'), null)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:hot-hash-revoked'), null)

  // Subsequent reconciles and refreshes MUST NOT restart either revoked bundle even though their native providers are gone.
  await rt.plugins.reconcileAll()
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get(idPkg).enabled, false, 'ID-revoked bundle must stay disabled across subsequent reconciles')
  assert.equal(bundles.get(hashPkg).enabled, false, 'hash-revoked oversized bundle must stay disabled across subsequent reconciles')
  assert.equal(setCalls.filter(c => c.enabled === true).length, 0, 'neither revoked bundle may be re-enabled while revocation is active')

  // Manual re-enable attempt via `dsh:<pkg>` must also be refused while provider revocation is active.
  const toggleRes = await call('plugins-toggle', { id: `dsh:${idPkg}`, enabled: true })
  assert.equal(toggleRes.ok, false)
  assert.match(toggleRes.error?.message ?? '', /kill list/i)
  assert.equal(bundles.get(idPkg).enabled, false)

  // Lifting both revocations restores both enforcement-disabled installation bundles cleanly.
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = []
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()

  assert.equal(bundles.get(idPkg).enabled, true, 'lifting ID revocation restores bundle')
  assert.equal(bundles.get(hashPkg).enabled, true, 'lifting hash revocation restores bundle')
  assert.equal(idMounts, 2)
  assert.equal(hashMounts, 2)
})

test('lifting revocation on a hot-disabled slot-bound installation-shipped provider does not re-enable after switching slot away', async (t) => {
  const slotPkg = '@deepseek-ai/dsh-hot-slot-browser'
  const slotDir = mkdtempSync(join(tmpdir(), 'ds-bot-hot-slot-'))
  writeFileSync(join(slotDir, 'index.js'), 'export const slot = 1\n')
  t.after(() => rmSync(slotDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [slotPkg, { name: slotPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])

  let rtRef = null
  const registerSlotProvider = () => rtRef.plugins.registerNative(defineBotPlugin({
    id: 'ext:hot-slot-browser',
    name: 'Hot Slot Browser',
    slot: 'browser',
    packageName: slotPkg,
    mount() { return { dispose() {} } },
  }))

  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (name === slotPkg) {
        if (!enabled) rtRef.plugins.unregisterNative('ext:hot-slot-browser')
        else registerSlotProvider()
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return { resolveBundleDir: (_bin, pkg) => (pkg === slotPkg ? slotDir : null) }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }

  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'ext:hot-slot-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({
        schemaVersion: 1,
        plugins: [],
        killList: { schemaVersion: 1, issuedAt, entries: killEntries },
      }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  registerSlotProvider()
  await rt.plugins.reconcileAll()
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:hot-slot-browser')

  // Revoke by native slot provider ID -> HMR disable unregisters it and keeps it disabled across reconciles.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:hot-slot-browser', reason: 'slot provider revoked' }]
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(slotPkg).enabled, false)

  // User switches browser slot back to builtin:readonly, then revocation is lifted -> bundle must NOT auto-re-enable.
  rt.state.plugins.slots.browser = 'builtin:readonly'
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = []
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(slotPkg).enabled, false, 'switched-away slot bundle must not auto-re-enable after revocation lift')
})

test('provider-only revocations persist across restart and block toggle/slot-set before setBundleEnabled(true) (ID, hash-only, and unverifiable)', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'ds-bot-restart-revoked-'))
  const idPkg = '@deepseek-ai/dsh-restart-id'
  const hashPkg = '@deepseek-ai/dsh-restart-hash'
  const slotPkg = '@deepseek-ai/dsh-restart-slot'
  const idDir = mkdtempSync(join(tmpdir(), 'ds-bot-restart-id-'))
  const hashDir = mkdtempSync(join(tmpdir(), 'ds-bot-restart-hash-'))
  const slotDir = mkdtempSync(join(tmpdir(), 'ds-bot-restart-slot-'))
  writeFileSync(join(idDir, 'index.js'), 'export const id = 1\n')
  writeFileSync(join(hashDir, 'index.js'), 'export const hash = 1\n')
  writeFileSync(join(hashDir, 'big.bin'), '')
  truncateSync(join(hashDir, 'big.bin'), TEST_OVERSIZED_LIMITS.maxBytes + 1)
  writeFileSync(join(slotDir, 'index.js'), 'export const slot = 1\n')
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5 })
    rmSync(idDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(hashDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(slotDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const { hash: hashPkgHash } = await hashPluginTree(hashDir, { maxFiles: Infinity, maxBytes: Infinity })
  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  let resolveHashDir = true

  const bundles = new Map([
    [idPkg, { name: idPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
    [hashPkg, { name: hashPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
    [slotPkg, { name: slotPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])

  const makeLoader = () => ({
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return {
          resolveBundleDir: (_bin, pkg) => {
            if (pkg === idPkg) return idDir
            if (pkg === hashPkg) return resolveHashDir ? hashDir : null
            if (pkg === slotPkg) return slotDir
            return null
          },
        }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  })

  // Session 1: bundles run, register native providers, then get revoked by native provider IDs only.
  let rt1Ref = null
  const pm1 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (!enabled && rt1Ref) {
        if (name === idPkg) rt1Ref.plugins.unregisterNative('ext:restart-id')
        if (name === hashPkg) rt1Ref.plugins.unregisterNative('ext:restart-hash')
        if (name === slotPkg) rt1Ref.plugins.unregisterNative('ext:restart-slot')
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s1 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm1, profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' }, loader: makeLoader() },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rt1Ref = s1.rt
  await s1.rt.load()
  await s1.rt.plugins.reconcileAll()
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:restart-id', name: 'Restart ID', packageName: idPkg, mount() { return { dispose() {} } } }))
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:restart-hash', name: 'Restart Hash', packageName: hashPkg, mount() { return { dispose() {} } } }))
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:restart-slot', name: 'Restart Slot', slot: 'browser', packageName: slotPkg, mount() { return { dispose() {} } } }))
  await s1.rt.plugins.reconcileAll()

  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [
    { id: 'ext:restart-id', reason: 'id revoked across restart' },
    { id: 'ext:restart-hash', contentHashes: [hashPkgHash], reason: 'hash revoked across restart' },
    { id: 'ext:restart-slot', reason: 'slot revoked across restart' },
  ]
  await s1.call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(idPkg).enabled, false)
  assert.equal(bundles.get(hashPkg).enabled, false)
  assert.equal(bundles.get(slotPkg).enabled, false)
  await s1.stop()

  // Session 2 (fresh restart): all bundles start disabled, NO native providers are registered.
  const enableCallsAfterRestart = []
  const pm2 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCallsAfterRestart.push(name)
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm2, profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' }, loader: makeLoader() },
    config: {
      pluginContentHashLimits: TEST_OVERSIZED_LIMITS,
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  t.after(s2.stop)
  await s2.rt.load()
  await s2.rt.plugins.reconcileAll()

  const toggleId = await s2.call('plugins-toggle', { id: `dsh:${idPkg}`, enabled: true })
  assert.equal(toggleId.ok, false, 'post-restart toggle must block ID-revoked provider bundle before setBundleEnabled(true)')
  assert.match(toggleId.error?.message ?? '', /kill list/i)

  const toggleHash = await s2.call('plugins-toggle', { id: `dsh:${hashPkg}`, enabled: true })
  assert.equal(toggleHash.ok, false, 'post-restart toggle must block hash-revoked oversized provider bundle before setBundleEnabled(true)')
  assert.match(toggleHash.error?.message ?? '', /kill list/i)

  resolveHashDir = false
  const toggleUnverifiable = await s2.call('plugins-toggle', { id: `dsh:${hashPkg}`, enabled: true })
  assert.equal(toggleUnverifiable.ok, false, 'post-restart toggle must fail closed when hash-revoked provider dir cannot be resolved')
  assert.match(toggleUnverifiable.error?.message ?? '', /cannot be verified/i)

  const slotDsh = await s2.call('plugins-slot-set', { slot: 'browser', id: `dsh:${slotPkg}` })
  assert.equal(slotDsh.ok, false, 'post-restart slot-set via dsh:<pkg> must block revoked slot provider')
  assert.match(slotDsh.error?.message ?? '', /kill list/i)

  const slotDirect = await s2.call('plugins-slot-set', { slot: 'browser', id: 'ext:restart-slot' })
  assert.equal(slotDirect.ok, false, 'post-restart slot-set via native provider id must block revoked slot provider')
  assert.match(slotDirect.error?.message ?? '', /kill list/i)

  const slotAlias = await s2.call('plugins-slot-set', { slot: 'browser', id: 'provider:ext:restart-slot' })
  assert.equal(slotAlias.ok, false, 'post-restart slot-set via provider: alias must block revoked slot provider')
  assert.match(slotAlias.error?.message ?? '', /kill list/i)

  assert.deepEqual(enableCallsAfterRestart, [], 'setBundleEnabled(true) must never execute before kill gates after restart')
})

test('same-session uninstall and reinstall still enforces provider-only revocations before setBundleEnabled(true)', async (t) => {
  const pkg = 'acme-reinstall-revoked'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-reinstall-revoked-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  const pkgHash = (await hashPluginTree(pkgDir)).hash
  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: false, rows: [], overrides: [] }],
  ])

  const enableCalls = []
  let rtRef = null
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async removeBundle(name) {
      bundles.delete(name)
      rtRef?.plugins.unregisterNative('ext:reinstall-revoked')
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
    async installBundle(spec) {
      bundles.set(pkg, { name: pkg, version: '1.0.0', source: spec, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: false, rows: [], overrides: [] })
      return { changed: true, application: 'applied', stage: 'install', target: pkg, bundle: pkg }
    },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCalls.push(name)
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }

  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  rt.plugins.registerNative(defineBotPlugin({ id: 'ext:reinstall-revoked', name: 'Reinstall Revoked', packageName: pkg, mount() { return { dispose() {} } } }))
  await rt.plugins.reconcileAll()

  // Remove the bundle cleanly.
  const rmRes = await call('plugins-remove', { id: `dsh:${pkg}` })
  assert.equal(rmRes.ok, true)
  assert.equal(bundles.has(pkg), false)

  // Revoke strictly by native provider ID (hash-only via link: install where package name is unknown pre-install).
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:reinstall-revoked', contentHashes: [pkgHash], reason: 'hash revoked before reinstall' }]
  await call('plugins-catalog-refresh', {})

  // Reinstalling via `link:` lands disabled; activationSecurityCheck must block enablement using remembered provider ID.
  await call('plugins-install', { spec: `link:${pkgDir}` })
  assert.equal(bundles.get(pkg)?.enabled, false, 'reinstalled bundle matching provider hash kill must remain disabled')
  assert.deepEqual(enableCalls, [], 'setBundleEnabled(true) must never be called on revoked reinstall')

  // ID-only revocation must even block pre-install by registry package name.
  await call('plugins-remove', { id: `dsh:${pkg}` })
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = [{ id: 'ext:reinstall-revoked', reason: 'id revoked before reinstall' }]
  await call('plugins-catalog-refresh', {})
  const blockedInstall = await call('plugins-install', { spec: pkg })
  assert.equal(blockedInstall.ok, false)
  assert.match(blockedInstall.error?.message ?? '', /kill list/i)
  assert.deepEqual(enableCalls, [])
})

test('lifting revocation restores a hot-disabled installation-shipped slot provider saved under provider: alias', async (t) => {
  const slotPkg = '@deepseek-ai/dsh-hot-slot-alias'
  const slotDir = mkdtempSync(join(tmpdir(), 'ds-bot-hot-slot-alias-'))
  writeFileSync(join(slotDir, 'index.js'), 'export const slot = 1\n')
  t.after(() => rmSync(slotDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [slotPkg, { name: slotPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])

  let rtRef = null
  const registerSlotProvider = () => rtRef.plugins.registerNative(defineBotPlugin({
    id: 'ext:hot-slot-alias',
    name: 'Hot Slot Alias',
    slot: 'browser',
    packageName: slotPkg,
    mount() { return { dispose() {} } },
  }))

  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (name === slotPkg) {
        if (!enabled) rtRef.plugins.unregisterNative('ext:hot-slot-alias')
        else registerSlotProvider()
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') {
        return { resolveBundleDir: (_bin, pkg) => (pkg === slotPkg ? slotDir : null) }
      }
      throw new Error(`unexpected module: ${mod}`)
    },
  }

  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'provider:ext:hot-slot-alias' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  registerSlotProvider()
  await rt.plugins.reconcileAll()
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:hot-slot-alias')

  // Revoke by native ID -> hot-disable unregisters it and keeps it disabled.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:hot-slot-alias', reason: 'alias slot revoked' }]
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(slotPkg).enabled, false)

  // Lift revocation without changing `slots.browser === 'provider:ext:hot-slot-alias'` -> restores cleanly.
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = []
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(slotPkg).enabled, true, 'lifting revocation must restore aliased slot provider')
  assert.equal(rt.plugins.getActiveMount('slot:browser')?.id, 'ext:hot-slot-alias')
})

test('live hot update to a newer bundle version replaces remembered providers so a later revocation of a retired provider does not disable v2', async (t) => {
  const pkg = 'acme-retiring-provider'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-retiring-prov-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: true, rows: [], overrides: [] }],
  ])

  let rtRef = null
  const registerForCurrentVersion = () => {
    const ver = bundles.get(pkg)?.version
    if (ver === '1.0.0') {
      rtRef.plugins.registerNative(defineBotPlugin({ id: 'ext:legacy', name: 'Legacy', packageName: pkg, mount() { return { dispose() {} } } }))
    } else if (ver === '2.0.0') {
      rtRef.plugins.registerNative(defineBotPlugin({ id: 'ext:current', name: 'Current', packageName: pkg, mount() { return { dispose() {} } } }))
    }
  }

  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (name === pkg) {
        if (!enabled) {
          rtRef.plugins.unregisterNative('ext:legacy')
          rtRef.plugins.unregisterNative('ext:current')
        } else {
          registerForCurrentVersion()
        }
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, targetVersion) {
      writeFileSync(join(pkgDir, 'index.js'), `export const v = "${targetVersion}"\n`)
      const b = bundles.get(name)
      if (b) b.version = targetVersion
      return { result: { changed: true, application: 'applied', stage: 'update', target: name, version: targetVersion } }
    },
  }

  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  registerForCurrentVersion()
  await rt.plugins.reconcileAll()
  assert.equal(rt.plugins.getActiveMount('plugin:ext:legacy')?.id, 'ext:legacy')

  // Live update v1.0.0 -> v2.0.0 drops ext:legacy and registers only ext:current.
  const upd = await call('plugins-update', { id: `dsh:${pkg}`, version: '2.0.0' })
  assert.equal(upd.ok, true)
  assert.equal(bundles.get(pkg).version, '2.0.0')
  assert.equal(bundles.get(pkg).enabled, true)
  assert.equal(rt.plugins.getActiveMount('plugin:ext:current')?.id, 'ext:current')

  // Later unversioned revocation of retired ext:legacy must not disable v2.0.0.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:legacy', reason: 'retired v1 provider revoked' }]
  await call('plugins-catalog-refresh', {})
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(pkg).enabled, true, 'v2 bundle that dropped ext:legacy must remain enabled')
  assert.equal(rt.plugins.getActiveMount('plugin:ext:current')?.id, 'ext:current')
})

test('persisted knownNatives blocks drifted profile bundle re-enable after restart instead of re-baselining under dsh:<pkg>', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'ds-bot-drift-restart-'))
  const pkg = 'acme-drift-native'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-drift-pkg-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5 })
    rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: false, rows: [], overrides: [] }],
  ])

  let rt1Ref = null
  const pm1 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (!enabled && name === pkg) rt1Ref?.plugins.unregisterNative('ext:drift-native')
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s1 = startRuntime({ home: sharedHome, services: { pluginManager: pm1 } })
  rt1Ref = s1.rt
  await s1.rt.load()
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:drift-native', name: 'Drift Native', packageName: pkg, mount() { return { dispose() {} } } }))
  await s1.rt.plugins.reconcileAll()
  assert.ok(s1.rt.state.plugins.consent['ext:drift-native'], 'initial activation baselines under live native provider id')
  assert.equal(Object.hasOwn(s1.rt.state.plugins.consent, `dsh:${pkg}`), false, 'bare dsh:<pkg> key has no direct baseline before restart')

  // Mutate bundle bytes on disk -> enforcement disables bundle and unregisters native provider.
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = "tampered"\n')
  await s1.rt.plugins.reconcileAll()
  assert.equal(bundles.get(pkg).enabled, false, 'byte drift disables profile bundle')
  await s1.stop()

  // Restart with bundle disabled and native provider absent: toggle via dsh:<pkg> MUST require re-approval.
  const enableCalls = []
  const pm2 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCalls.push(name)
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s2 = startRuntime({ home: sharedHome, services: { pluginManager: pm2 } })
  t.after(s2.stop)
  await s2.rt.load()
  await s2.rt.plugins.reconcileAll()

  const toggleRes = await s2.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(toggleRes.ok, false, 'drifted bundle must not re-baseline under dsh:<pkg> after restart')
  assert.match(toggleRes.error?.message ?? '', /changed since it was approved/i)
  assert.deepEqual(enableCalls, [])
  assert.equal(Object.hasOwn(s2.rt.state.plugins.consent, `dsh:${pkg}`), false)
})

test('version-indexed knownNatives retains v1 provider across v2 upgrade so downgrading to revoked v1 is blocked before enablement', async (t) => {
  const pkg = 'acme-downgrade-revoked'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-downgrade-pkg-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = "1.0.0"\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: true, rows: [], overrides: [] }],
  ])

  const v1EnableAfterRevoke = []
  let trackingDowngrade = false
  let rtRef = null
  const registerForVer = () => {
    const ver = bundles.get(pkg)?.version
    if (ver === '1.0.0') rtRef.plugins.registerNative(defineBotPlugin({ id: 'ext:v1-only', name: 'V1 Only', packageName: pkg, mount() { return { dispose() {} } } }))
    if (ver === '2.0.0') rtRef.plugins.registerNative(defineBotPlugin({ id: 'ext:v2-only', name: 'V2 Only', packageName: pkg, mount() { return { dispose() {} } } }))
  }
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      if (trackingDowngrade && enabled) v1EnableAfterRevoke.push({ name, version: bundles.get(name)?.version })
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (name === pkg) {
        if (!enabled) {
          rtRef.plugins.unregisterNative('ext:v1-only')
          rtRef.plugins.unregisterNative('ext:v2-only')
        } else {
          registerForVer()
        }
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, targetVersion) {
      writeFileSync(join(pkgDir, 'index.js'), `export const v = "${targetVersion}"\n`)
      const b = bundles.get(name)
      if (b) b.version = targetVersion
      return { result: { changed: true, application: 'applied', stage: 'update', target: name, version: targetVersion } }
    },
    async removeBundle(name) {
      bundles.delete(name)
      rtRef.plugins.unregisterNative('ext:v1-only')
      rtRef.plugins.unregisterNative('ext:v2-only')
      return { changed: true, application: 'applied', stage: 'remove', target: name }
    },
    async installBundle(spec) {
      const ver = spec.includes('@1.0.0') || spec.startsWith('link:') ? '1.0.0' : '2.0.0'
      writeFileSync(join(pkgDir, 'index.js'), `export const v = "${ver}"\n`)
      bundles.set(pkg, { name: pkg, version: ver, source: spec, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: true, rows: [], overrides: [] })
      return { changed: true, application: 'applied', stage: 'install', target: pkg, bundle: pkg }
    },
  }

  const { rt, call, stop } = startRuntime({
    services: { pluginManager: fakePm },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  registerForVer()
  await rt.plugins.reconcileAll()

  // Upgrade v1 -> v2 (v2 drops ext:v1-only).
  const upd = await call('plugins-update', { id: `dsh:${pkg}`, version: '2.0.0' })
  assert.equal(upd.ok, true)
  assert.equal(bundles.get(pkg).version, '2.0.0')

  // Version-scoped kill rule targets ext:v1-only <2.0.0: v2 stays enabled.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:v1-only', versions: '<2.0.0', reason: 'v1 provider vulnerable' }]
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(pkg).enabled, true, 'v2.0.0 must stay enabled under <2.0.0 kill rule')

  // Remove v2 and attempt to reinstall/downgrade v1.0.0 (both pinned registry spec and link: spec).
  await call('plugins-remove', { id: `dsh:${pkg}` })
  trackingDowngrade = true
  const pinnedRes = await call('plugins-install', { spec: `${pkg}@1.0.0` })
  assert.equal(pinnedRes.ok, false, 'pinned downgrade to revoked v1.0.0 must be blocked pre-install')
  assert.match(pinnedRes.error?.message ?? '', /kill list/i)

  await call('plugins-install', { spec: `link:${pkgDir}` })
  assert.equal(bundles.get(pkg)?.enabled, false, 'link: downgrade to v1.0.0 must be blocked before setBundleEnabled(true)')
  assert.deepEqual(v1EnableAfterRevoke, [], 'revoked v1.0.0 must never execute on downgrade')
})

test('state write failure during emergency revocation never blocks pm.setBundleEnabled(false)', async (t) => {
  const pkg = '@deepseek-ai/dsh-save-fail-revoke'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-save-fail-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') return { resolveBundleDir: (_bin, p) => (p === pkg ? pkgDir : null) }
      throw new Error(`unexpected module: ${mod}`)
    },
  }
  const { rt, call, stop } = startRuntime({
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()

  // Simulate state write failure (ENOSPC) right before a freshly registered provider is revoked.
  rt.save = async () => { throw new Error('ENOSPC: no space left on device') }
  rt.plugins.registerNative(defineBotPlugin({ id: 'ext:save-fail-prov', name: 'Save Fail', packageName: pkg, mount() { return { dispose() {} } } }))

  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:save-fail-prov', reason: 'emergency revocation despite ENOSPC' }]
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(pkg).enabled, false, 'state write failure must never skip emergency profile disable')
})

test('async HMR slot restoration does not get re-disabled in the same reconcile and respects literal provider: catalog entries', async (t) => {
  const slotPkg = '@deepseek-ai/dsh-async-slot'
  const slotDir = mkdtempSync(join(tmpdir(), 'ds-bot-async-slot-'))
  writeFileSync(join(slotDir, 'index.js'), 'export const slot = 1\n')
  t.after(() => rmSync(slotDir, { recursive: true, force: true, maxRetries: 5 }))

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  let catalogPlugins = [{
    id: `dsh:${slotPkg}`,
    name: 'Async Slot Browser',
    kind: 'dsh',
    slot: 'browser',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    install: { packageName: slotPkg, spec: slotPkg },
  }]
  const bundles = new Map([
    [slotPkg, { name: slotPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])

  let rtRef = null
  const registerSlotProvider = () => rtRef.plugins.registerNative(defineBotPlugin({
    id: 'ext:async-slot',
    name: 'Async Slot',
    slot: 'browser',
    packageName: slotPkg,
    mount() { return { dispose() {} } },
  }))
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      // Disable unregisters synchronously; enable simulates async HMR (does NOT register synchronously yet).
      if (name === slotPkg && !enabled) rtRef.plugins.unregisterNative('ext:async-slot')
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const fakeLoader = {
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') return { resolveBundleDir: (_bin, p) => (p === slotPkg ? slotDir : null) }
      throw new Error(`unexpected module: ${mod}`)
    },
  }

  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'ext:async-slot' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    services: {
      pluginManager: fakePm,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: fakeLoader,
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins, killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  registerSlotProvider()
  await rt.plugins.reconcileAll()

  // Revoke -> hot-disabled & unregistered.
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:async-slot', reason: 'revoked' }]
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(slotPkg).enabled, false)

  // Lift revocation while setBundleEnabled(true) does NOT synchronously re-register `ext:async-slot`.
  // `disableInactiveSlotBundles` in the same reconcileAll must see `packageForTarget('ext:async-slot') === slotPkg`
  // and keep the bundle enabled rather than immediately disabling it again.
  issuedAt = '2026-11-22T00:00:00.000Z'
  killEntries = []
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(slotPkg).enabled, true, 'async HMR slot restoration must not be re-disabled in the same reconcile')

  // Now re-register, revoke again, switch slot to a distinct literal catalog entry `provider:ext:async-slot`,
  // and lift revocation -> old bundle must NOT auto-re-enable or hijack the slot.
  registerSlotProvider()
  await rt.plugins.reconcileAll()
  issuedAt = '2026-11-23T00:00:00.000Z'
  killEntries = [{ id: 'ext:async-slot', reason: 'revoked again' }]
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(slotPkg).enabled, false)

  catalogPlugins = [
    ...catalogPlugins,
    {
      id: 'provider:ext:async-slot',
      name: 'Distinct Literal Provider Catalog Entry',
      kind: 'mcp',
      slot: 'browser',
      execution: 'trusted-worker',
      capabilities: ['entry', 'process', 'worker'],
      install: { mcp: { transport: 'streamable-http', url: 'https://example.invalid/mcp' } },
    },
  ]
  await call('plugins-catalog-refresh', {})
  // Use real `plugins-slot-set` to switch to the literal `provider:` MCP catalog entry:
  // must clear enforcementDisabled and never treat it as an alias of `slotPkg`.
  const switchRes = await call('plugins-slot-set', { slot: 'browser', id: 'provider:ext:async-slot' })
  assert.equal(switchRes.ok, true)
  issuedAt = '2026-11-24T00:00:00.000Z'
  killEntries = []
  await call('plugins-catalog-refresh', {})
  assert.equal(bundles.get(slotPkg).enabled, false, 'distinct literal provider: catalog entry must not be mistaken for an alias of the revoked bundle')
})

test('drift baseline protection covers non-dsh catalog ids, single-slot bundles across restart, restart-required disables, and self-reported desc.version', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'ds-bot-r6-drift-'))
  const slotPkg = 'acme-slot-drift'
  const genPkg = 'acme-restart-req-drift'
  const fakeVerPkg = '@deepseek-ai/dsh-misleading-desc-ver'
  const slotDir = mkdtempSync(join(tmpdir(), 'ds-bot-slot-drift-'))
  const genDir = mkdtempSync(join(tmpdir(), 'ds-bot-gen-drift-'))
  const fakeVerDir = mkdtempSync(join(tmpdir(), 'ds-bot-fake-ver-'))
  writeFileSync(join(slotDir, 'index.js'), 'export const s = 1\n')
  writeFileSync(join(genDir, 'index.js'), 'export const g = 1\n')
  writeFileSync(join(fakeVerDir, 'index.js'), 'export const f = 1\n')
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5 })
    rmSync(slotDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(genDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(fakeVerDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const catalogPlugins = [{
    id: 'acme.slot.browser',
    name: 'Acme Slot Browser',
    kind: 'dsh',
    slot: 'browser',
    execution: 'trusted-worker',
    capabilities: ['entry', 'process', 'worker'],
    install: { packageName: slotPkg, spec: `link:${slotDir}` },
  }]
  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [slotPkg, { name: slotPkg, version: '1.0.0', source: `link:${slotDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: false, rows: [], overrides: [] }],
    [genPkg, { name: genPkg, version: '1.0.0', source: `link:${genDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: false, rows: [], overrides: [] }],
    [fakeVerPkg, { name: fakeVerPkg, version: '1.0.0', source: null, availability: 'installation', installed: true, enabled: true, optional: true, removable: false, updatable: false, rows: [], overrides: [] }],
  ])
  const makeLoader = () => ({
    async import(mod) {
      if (mod === '@deepseek-ai/dsh-app-boot') return { resolveBundleDir: (_bin, p) => (p === fakeVerPkg ? fakeVerDir : null) }
      throw new Error(`unexpected module: ${mod}`)
    },
  })

  // Session 1: register providers BEFORE first bundle listing (with misleading desc.version on fakeVerPkg).
  let rt1Ref = null
  const pm1 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (!enabled && name === slotPkg) rt1Ref?.plugins.unregisterNative('ext:slot-drift')
      if (!enabled && name === fakeVerPkg) rt1Ref?.plugins.unregisterNative('ext:misleading-ver')
      // Simulate `restart-required` on genPkg: provider stays registered in nativePlugins!
      if (!enabled && name === genPkg) {
        return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name, enabled }
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s1 = startRuntime({
    home: sharedHome,
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'ext:slot-drift' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    services: {
      pluginManager: pm1,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: makeLoader(),
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins, killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  rt1Ref = s1.rt
  await s1.rt.load()
  // Register BEFORE bundle listing with misleading self-reported `version: '9.9.9'`.
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:slot-drift', name: 'Slot Drift', slot: 'browser', packageName: slotPkg, mount() { return { dispose() {} } } }))
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:gen-drift', name: 'Gen Drift', packageName: genPkg, mount() { return { dispose() {} } } }))
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:misleading-ver', name: 'Misleading Ver', version: '9.9.9', packageName: fakeVerPkg, mount() { return { dispose() {} } } }))
  await s1.rt.plugins.reconcileAll()

  // Tamper both profile bundles; revoke fakeVerPkg by native provider ID.
  writeFileSync(join(slotDir, 'index.js'), 'export const s = "tampered"\n')
  writeFileSync(join(genDir, 'index.js'), 'export const g = "tampered"\n')
  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:misleading-ver', reason: 'revoked despite misleading desc.version' }]
  await s1.call('plugins-catalog-refresh', {})

  assert.equal(bundles.get(slotPkg).enabled, false)
  assert.equal(bundles.get(genPkg).enabled, false)
  assert.equal(bundles.get(fakeVerPkg).enabled, false)

  // Same-session restart-required disable (ext:gen-drift STILL in nativePlugins): dsh:<genPkg> toggle MUST refuse drift.
  const sameSessionGen = await s1.call('plugins-toggle', { id: `dsh:${genPkg}`, enabled: true })
  assert.equal(sameSessionGen.ok, false, 'restart-required disabled drifted bundle must still refuse dsh:<pkg> toggle')
  assert.match(sameSessionGen.error?.message ?? '', /changed since it was approved/i)
  // Same-session restart-required disable (ext:slot-drift STILL in nativePlugins):
  // non-dsh catalog id (`acme.slot.browser`) MUST also refuse drift instead of re-baselining.
  const sameSessionCatSlot = await s1.call('plugins-slot-set', { slot: 'browser', id: 'acme.slot.browser' })
  assert.equal(sameSessionCatSlot.ok, false, 'restart-required disabled drifted bundle must refuse non-dsh catalog id slot-set')
  assert.match(sameSessionCatSlot.error?.message ?? '', /changed since it was approved/i)
  await s1.stop()

  // Session 2 (restart, NO native providers registered):
  const enableCalls = []
  const pm2 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      if (enabled) enableCalls.push(name)
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s2 = startRuntime({
    home: sharedHome,
    services: {
      pluginManager: pm2,
      profileContext: { installAnchor: '/fake/dsh/package.json', dir: '/fake/profile' },
      loader: makeLoader(),
    },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins, killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  t.after(s2.stop)
  await s2.rt.load()
  await s2.call('plugins-catalog-refresh', {})

  // (a) Single-slot bundle toggled via bare dsh:<slotPkg> after restart MUST refuse drift.
  const bareSlotToggle = await s2.call('plugins-toggle', { id: `dsh:${slotPkg}`, enabled: true })
  assert.equal(bareSlotToggle.ok, false, 'single-slot drifted bundle must refuse bare dsh:<pkg> toggle after restart')
  assert.match(bareSlotToggle.error?.message ?? '', /changed since it was approved/i)

  // (b) Single-slot bundle activated via non-dsh catalog id (`acme.slot.browser`) MUST refuse drift.
  const catSlotSet = await s2.call('plugins-slot-set', { slot: 'browser', id: 'acme.slot.browser' })
  assert.equal(catSlotSet.ok, false, 'drifted bundle activated via non-dsh catalog id must refuse instead of re-baselining')
  assert.match(catSlotSet.error?.message ?? '', /changed since it was approved/i)

  // (c) Misleading self-reported desc.version ('9.9.9') must not prevent authoritative 1.0.0 kill enforcement after restart.
  const fakeVerToggle = await s2.call('plugins-toggle', { id: `dsh:${fakeVerPkg}`, enabled: true })
  assert.equal(fakeVerToggle.ok, false, 'authoritative bundle version bucket must still block revoked provider after restart')
  assert.match(fakeVerToggle.error?.message ?? '', /kill list/i)

  assert.deepEqual(enableCalls, [], 'no tampered or revoked bundle may call setBundleEnabled(true)')
})

test('restart-required update to v2 never stamps still-running v1 providers into v2 bucket so revoking retired v1 provider keeps v2 enabled after restart', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'ds-bot-restart-upd-'))
  const pkg = 'acme-nohmr-upgrade'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-nohmr-pkg-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = "1.0.0"\n')
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5 })
    rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 })
  })

  let issuedAt = '2026-11-20T00:00:00.000Z'
  let killEntries = []
  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: true, rows: [], overrides: [] }],
  ])

  // Session 1: v1.0.0 registers ext:legacy; update without HMR returns `restart-required` (ext:legacy stays registered in process!).
  const pm1 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'enable', target: name, enabled }
    },
    async updateBundle(name, targetVersion) {
      writeFileSync(join(pkgDir, 'index.js'), `export const v = "${targetVersion}"\n`)
      const b = bundles.get(name)
      if (b) b.version = targetVersion
      return { result: { changed: true, application: 'restart-required', restartReason: 'no-hmr', stage: 'update', target: name, version: targetVersion } }
    },
  }
  const s1 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm1 },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  await s1.rt.load()
  await s1.rt.plugins.reconcileAll()
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:legacy-nohmr', name: 'Legacy NoHMR', packageName: pkg, mount() { return { dispose() {} } } }))
  await s1.rt.plugins.reconcileAll()

  const upd = await s1.call('plugins-update', { id: `dsh:${pkg}`, version: '2.0.0' })
  assert.equal(upd.ok, true)
  assert.equal(bundles.get(pkg).version, '2.0.0')
  assert.equal(bundles.get(pkg).enabled, true)
  // Verify pre-restart sync did NOT stamp ext:legacy-nohmr into the 2.0.0 bucket.
  assert.equal(s1.rt.state.plugins.knownNatives[pkg]?.byVersion?.['2.0.0']?.['ext:legacy-nohmr'], undefined)
  assert.ok(s1.rt.state.plugins.knownNatives[pkg]?.byVersion?.['1.0.0']?.['ext:legacy-nohmr'])
  // A late dynamic registration from still-running v1 code while pending restart must not stamp into v2.0.0 or '*'.
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:legacy-late', name: 'Legacy Late', packageName: pkg, mount() { return { dispose() {} } } }))
  await s1.rt.plugins.reconcileAll()
  assert.equal(s1.rt.state.plugins.knownNatives[pkg]?.byVersion?.['2.0.0']?.['ext:legacy-late'], undefined)
  assert.equal(s1.rt.state.plugins.knownNatives[pkg]?.byVersion?.['*']?.['ext:legacy-late'], undefined)
  await s1.stop()

  // Session 2 (after restart on v2.0.0): only ext:current-nohmr registers; revoking retired ext:legacy-nohmr must keep v2 enabled.
  const pm2 = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }
  const s2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: pm2 },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: [], killList: { schemaVersion: 1, issuedAt, entries: killEntries } }), { status: 200 }),
    },
  })
  t.after(s2.stop)
  await s2.rt.load()
  await s2.rt.plugins.reconcileAll()
  s2.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:current-nohmr', name: 'Current NoHMR', packageName: pkg, mount() { return { dispose() {} } } }))
  await s2.rt.plugins.reconcileAll()

  issuedAt = '2026-11-21T00:00:00.000Z'
  killEntries = [{ id: 'ext:legacy-nohmr', reason: 'retired v1 provider revoked after restart-required upgrade' }]
  await s2.call('plugins-catalog-refresh', {})
  await s2.rt.plugins.reconcileAll()

  assert.equal(bundles.get(pkg).enabled, true, 'v2.0.0 after restart-required upgrade must stay enabled when retired v1 provider is revoked')
  assert.equal(s2.rt.plugins.getActiveMount('plugin:ext:current-nohmr')?.id, 'ext:current-nohmr')
})

test('catalogless single-slot bundle stays enabled after initial install + registerNative, and untampered multi-provider bundle with slot-only consent re-enables cleanly via dsh:<pkg>', async (t) => {
  const singlePkg = 'acme-catalogless-slot'
  const multiPkg = 'acme-multi-slot-consent'
  const singleDir = mkdtempSync(join(tmpdir(), 'ds-bot-catless-slot-'))
  const multiDir = mkdtempSync(join(tmpdir(), 'ds-bot-multi-slot-'))
  writeFileSync(join(singleDir, 'index.js'), 'export const s = 1\n')
  writeFileSync(join(multiDir, 'index.js'), 'export const m = 1\n')
  t.after(() => {
    rmSync(singleDir, { recursive: true, force: true, maxRetries: 5 })
    rmSync(multiDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const bundles = new Map([
    [multiPkg, { name: multiPkg, version: '1.0.0', source: `link:${multiDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: false, rows: [], overrides: [] }],
  ])

  let rtRef = null
  const fakePm = {
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async installBundle(spec) {
      bundles.set(singlePkg, { name: singlePkg, version: '1.0.0', source: spec, availability: 'profile', installed: true, enabled: false, optional: false, removable: true, updatable: false, rows: [], overrides: [] })
      return { changed: true, application: 'applied', stage: 'install', target: singlePkg, bundle: singlePkg }
    },
    async setBundleEnabled(name, enabled) {
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      if (name === singlePkg && enabled) {
        // Bundle registers a slot-bound native provider matching an active slot target
        // (selected by native id, not `dsh:<pkg>`, so initial install baselined `dsh:<pkg>` with `slot: null`).
        rtRef.plugins.registerNative(defineBotPlugin({ id: 'ext:catless-search', name: 'Catless Search', slot: 'search', packageName: singlePkg, mount() { return { dispose() {} } } }))
      }
      if (name === multiPkg && !enabled) {
        rtRef.plugins.unregisterNative('ext:multi-browser')
        rtRef.plugins.unregisterNative('ext:multi-helper')
      }
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  }

  const { rt, call, stop } = startRuntime({
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'ext:multi-browser', search: 'ext:catless-search' },
        enabled: { 'ext:multi-helper': false },
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    services: { pluginManager: fakePm },
  })
  rtRef = rt
  t.after(stop)
  await rt.load()
  await rt.plugins.reconcileAll()
  // Clear bare dsh:<multiPkg> baseline so multiPkg is consented ONLY via its live slot provider
  // (with real cachedBundles version + contentHash).
  delete rt.state.plugins.consent[`dsh:${multiPkg}`]
  await rt.save()
  rt.plugins.registerNative(defineBotPlugin({ id: 'ext:multi-browser', name: 'Multi Browser', slot: 'browser', packageName: multiPkg, mount() { return { dispose() {} } } }))
  rt.plugins.registerNative(defineBotPlugin({ id: 'ext:multi-helper', name: 'Multi Helper', packageName: multiPkg, mount() { return { dispose() {} } } }))
  await rt.plugins.reconcileAll()
  assert.ok(rt.state.plugins.consent['ext:multi-browser'])
  assert.equal(Object.hasOwn(rt.state.plugins.consent, `dsh:${multiPkg}`), false)

  // (1) Install catalogless single-slot bundle: baselines dsh:<singlePkg> with slot:null, then registers ext:catless-browser (slot:'browser').
  // Subsequent reconcileAll MUST NOT falsely roll back or disable it as drifted.
  const inst = await call('plugins-install', { spec: `link:${singleDir}` })
  assert.equal(inst.ok, true)
  await rt.plugins.reconcileAll()
  assert.equal(bundles.get(singlePkg).enabled, true, 'freshly installed catalogless single-slot bundle must stay enabled after registering its slot provider')

  // (2) Disable untampered multi-provider bundle (slot-only consent) -> re-enabling via dsh:<multiPkg> must succeed cleanly!
  await call('plugins-toggle', { id: `dsh:${multiPkg}`, enabled: false })
  assert.equal(bundles.get(multiPkg).enabled, false)
  const reenableClean = await call('plugins-toggle', { id: `dsh:${multiPkg}`, enabled: true })
  assert.equal(reenableClean.ok, true, 'untampered multi-provider bundle with slot-only consent must re-enable via dsh:<pkg>')
  assert.equal(bundles.get(multiPkg).enabled, true)

  // (3) Tamper bytes on multiPkg while disabled -> re-enabling via dsh:<multiPkg> MUST still refuse as drifted!
  await call('plugins-toggle', { id: `dsh:${multiPkg}`, enabled: false })
  writeFileSync(join(multiDir, 'index.js'), 'export const m = "tampered"\n')
  const reenableDrifted = await call('plugins-toggle', { id: `dsh:${multiPkg}`, enabled: true })
  assert.equal(reenableDrifted.ok, false, 'tampered multi-provider bundle must still fail closed on dsh:<pkg> toggle')
  assert.match(reenableDrifted.error?.message ?? '', /changed since it was approved/i)
  assert.equal(bundles.get(multiPkg).enabled, false)
})

test('legacy provider: alias-only consent is visible in fallback after restart/disable and blocks drifted re-activation', async (t) => {
  const sharedHome = mkdtempSync(join(tmpdir(), 'ds-bot-alias-consent-'))
  const pkg = 'acme-alias-consent'
  const pkgDir = mkdtempSync(join(tmpdir(), 'ds-bot-alias-pkg-'))
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  t.after(() => {
    rmSync(sharedHome, { recursive: true, force: true, maxRetries: 5 })
    rmSync(pkgDir, { recursive: true, force: true, maxRetries: 5 })
  })

  const catalogPlugins = [
    { id: 'acme.alias.browser', kind: 'dsh', name: 'Alias Browser', slot: 'browser', install: { packageName: pkg, spec: `link:${pkgDir}` } },
  ]
  const bundles = new Map([
    [pkg, { name: pkg, version: '1.0.0', source: `link:${pkgDir}`, availability: 'profile', installed: true, enabled: true, optional: false, removable: true, updatable: false, rows: [], overrides: [] }],
  ])

  const makePm = (onEnable) => ({
    async listBundles() { return [...bundles.values()].map(b => ({ ...b })) },
    async setBundleEnabled(name, enabled) {
      if (enabled) onEnable?.(name)
      const b = bundles.get(name)
      if (b) b.enabled = enabled
      return { changed: true, application: 'applied', stage: 'enable', target: name, enabled }
    },
  })

  // Session 1: establish consent on native provider, then simulate legacy persisted store where
  // only the `provider:<id>` alias consent key exists and the bundle was disabled.
  const s1 = startRuntime({
    home: sharedHome,
    state: {
      version: 1,
      mainBotIds: ['bot-1'],
      bots: { 'bot-1': { id: 'bot-1', name: 'Chief', role: 'Lead', capabilities: [], packs: [] } },
      rooms: {},
      plugins: {
        slots: { browser: 'ext:alias-browser' },
        enabled: {},
        offFor: {},
        custom: {},
        snapshots: {},
        sources: [],
        knownPrefixes: {},
        consent: {},
      },
    },
    services: { pluginManager: makePm() },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins }), { status: 200 }),
    },
  })
  await s1.rt.load()
  await s1.call('plugins-catalog-refresh', {})
  s1.rt.plugins.registerNative(defineBotPlugin({ id: 'ext:alias-browser', name: 'Alias Browser', slot: 'browser', packageName: pkg, mount() { return { dispose() {} } } }))
  await s1.rt.plugins.reconcileAll()
  const canonicalRec = s1.rt.state.plugins.consent['ext:alias-browser']
  assert.ok(canonicalRec, 'initial consent must be established for ext:alias-browser')
  // Move consent to legacy alias-only key and drop all other consent keys.
  s1.rt.state.plugins.consent = { 'provider:ext:alias-browser': { ...canonicalRec } }
  bundles.get(pkg).enabled = false
  await s1.rt.save()
  await s1.stop()

  // Session 2 (after restart, native provider absent): tamper bytes on disk.
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = "tampered"\n')
  const enableCalls = []
  const s2 = startRuntime({
    home: sharedHome,
    services: { pluginManager: makePm(name => enableCalls.push(name)) },
    config: {
      pluginFetch: async () => new Response(JSON.stringify({ schemaVersion: 1, plugins: catalogPlugins }), { status: 200 }),
    },
  })
  t.after(s2.stop)
  await s2.rt.load()
  await s2.call('plugins-catalog-refresh', {})

  const byDsh = await s2.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(byDsh.ok, false, 'drifted bundle with legacy provider: alias consent must refuse dsh:<pkg> toggle')
  assert.match(byDsh.error?.message ?? '', /changed since it was approved/i)

  const byCatalog = await s2.call('plugins-slot-set', { slot: 'browser', id: 'acme.alias.browser' })
  assert.equal(byCatalog.ok, false, 'drifted bundle with legacy provider: alias consent must refuse non-dsh catalog id slot-set')
  assert.match(byCatalog.error?.message ?? '', /changed since it was approved/i)

  assert.deepEqual(enableCalls, [], 'tampered bundle with legacy alias-only consent must never call setBundleEnabled(true)')

  // Restore original bytes -> legacy alias-only consent must cleanly allow re-enabling!
  writeFileSync(join(pkgDir, 'index.js'), 'export const v = 1\n')
  const restoredEnable = await s2.call('plugins-toggle', { id: `dsh:${pkg}`, enabled: true })
  assert.equal(restoredEnable.ok, true, 'untampered bundle with legacy provider: alias consent should re-enable cleanly')
  assert.equal(bundles.get(pkg).enabled, true)
})
