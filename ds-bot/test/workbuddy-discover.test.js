// Unit tests for the WorkBuddy discovery module: the Node runtime window, the
// external harness package discovery, the redacted product overlay derivation
// and the child environment hygiene. Everything here is a pure function with
// injected filesystem seams; no real desktop install is touched.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  WORKBUDDY_PACKAGE_PIN,
  ensureOverlay,
  findDesktopInstall,
  findHarnessInstall,
  nodeVersionOutOfWindow,
  overlayFromProduct,
  parseNodeVersionLine,
  resolveHarnessSetup,
  resolveNodeRuntime,
  validateOverlay,
  workbuddyChildEnv,
} from '../src/host/local-agents/workbuddy.js'

test('parseNodeVersionLine reads v-prefixed and bare versions', () => {
  assert.deepEqual(parseNodeVersionLine('v22.17.0'), { major: 22, minor: 17, patch: 0 })
  assert.deepEqual(parseNodeVersionLine('24.21.0'), { major: 24, minor: 21, patch: 0 })
  assert.equal(parseNodeVersionLine('not a version'), undefined)
})

test('the runtime window is 22.15 through 24.x, nothing else', () => {
  assert.equal(nodeVersionOutOfWindow({ major: 22, minor: 15, patch: 0 }), undefined)
  assert.equal(nodeVersionOutOfWindow({ major: 24, minor: 99, patch: 9 }), undefined)
  assert.equal(nodeVersionOutOfWindow({ major: 22, minor: 14, patch: 9 }), 'older')
  assert.equal(nodeVersionOutOfWindow({ major: 21, minor: 7, patch: 0 }), 'older')
  // A future PATH Node must be refused clearly, never silently tried.
  assert.equal(nodeVersionOutOfWindow({ major: 25, minor: 0, patch: 0 }), 'newer')
  assert.equal(nodeVersionOutOfWindow({ major: 26, minor: 10, patch: 0 }), 'newer')
})

test('a configured runtime outside the window is refused with guidance', async () => {
  const abs = process.platform === 'win32' ? 'C:\\tools\\node.exe' : '/opt/node/bin/node'
  const result = await resolveNodeRuntime({
    override: abs,
    env: {},
    versionOf: () => ({ major: 26, minor: 10, patch: 0 }),
  })
  assert.ok(result.error !== undefined)
  assert.match(result.error, /Node 22\.15–24\.x/)
  assert.match(result.error, /26\.10\.0/)
  assert.match(result.error, /DSH_WORKBUDDY_NODE/)
})

test('a configured runtime inside the window is accepted, electron flagged', async () => {
  const abs = process.platform === 'win32' ? 'C:\\tools\\electron.exe' : '/opt/node/electron'
  const result = await resolveNodeRuntime({
    override: abs,
    env: {},
    versionOf: () => ({ major: 22, minor: 17, patch: 0 }),
  })
  assert.equal(result.error, undefined)
  assert.equal(result.envPrefix.ELECTRON_RUN_AS_NODE, '1')
  assert.equal(result.source, 'configured')
})

test('a non-absolute runtime override is refused', async () => {
  const result = await resolveNodeRuntime({ override: 'node', env: {}, versionOf: () => undefined })
  assert.match(result.error ?? '', /absolute path/)
})

test('the host runtime is used when it sits inside the window', async () => {
  const result = await resolveNodeRuntime({
    env: {},
    probe: () => ({ file: '/host/node', envPrefix: {}, version: { major: 22, minor: 18, patch: 0 }, source: 'host-node' }),
  })
  assert.equal(result.error, undefined)
  assert.equal(result.source, 'host-node')
})

test('without any candidate the error names the requirement', async () => {
  const result = await resolveNodeRuntime({ env: {}, probe: () => undefined })
  assert.ok(result.error !== undefined)
  assert.match(result.error, /Node 22\.15–24\.x/)
})

test('findHarnessInstall locates the package under an install prefix', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-wb-inst-'))
  try {
    const packageRoot = join(root, 'node_modules', '@tencent-ai', 'agent-harness')
    mkdirSync(join(packageRoot, 'lib', 'server'), { recursive: true })
    mkdirSync(join(packageRoot, 'lib', 'transport'), { recursive: true })
    writeFileSync(join(packageRoot, 'lib', 'server', 'public.js'), '')
    writeFileSync(join(packageRoot, 'lib', 'transport', 'stdio.js'), '')
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ version: WORKBUDDY_PACKAGE_PIN }))
    const found = findHarnessInstall({ override: root, env: {} })
    assert.ok(found !== undefined)
    assert.equal(found.pinned, true)
    assert.equal(found.version, WORKBUDDY_PACKAGE_PIN)
    assert.equal(found.source, 'configured')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('findHarnessInstall returns undefined without the required entrypoints', () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-wb-inst-'))
  try {
    mkdirSync(join(root, 'node_modules', '@tencent-ai', 'agent-harness'), { recursive: true })
    assert.equal(findHarnessInstall({ override: root, env: {} }), undefined)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('findDesktopInstall picks the highest version directory with a product.json', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-wb-desk-'))
  try {
    for (const version of ['5.11.0', '5.12.3']) {
      mkdirSync(join(base, 'WorkBuddy', 'versions', version, 'resources', 'app.asar.unpacked', 'cli'), { recursive: true })
    }
    writeFileSync(join(base, 'WorkBuddy', 'versions', '5.12.3', 'resources', 'app.asar.unpacked', 'cli', 'product.json'), '{}')
    writeFileSync(join(base, 'WorkBuddy', 'versions', '5.11.0', 'resources', 'app.asar.unpacked', 'cli', 'product.json'), '{}')
    const found = findDesktopInstall('WorkBuddy', { roots: [base] })
    assert.ok(found !== undefined)
    assert.equal(found.version, '5.12.3')
    const none = findDesktopInstall('WorkBuddyAI', { roots: [base] })
    assert.equal(none, undefined)
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test('the overlay keeps client-facing identity keys only', () => {
  const overlay = overlayFromProduct({
    productName: 'WorkBuddy',
    applicationName: 'WorkBuddy',
    productVersion: '5.12.3',
    networkEnvironment: 'public',
    deploymentType: 'saas',
    endpoint: 'https://www.workbuddy.cn',
    authentication: { type: 'account-scoped-external-link', id: 'workbuddy-desktop' },
    prompts: { system: 'secret prompt asset that must not cross' },
    models: [{ id: 'internal model table' }],
    dataFolderName: '.workbuddy',
  })
  assert.equal(validateOverlay(overlay), undefined)
  assert.equal(overlay.productName, 'WorkBuddy')
  assert.equal(overlay.endpoint, 'https://www.workbuddy.cn')
  assert.equal(overlay.prompts, undefined, 'prompt assets must never cross into the overlay')
  assert.equal(overlay.models, undefined)
  assert.equal(overlay.dataFolderName, undefined)
  assert.equal(overlay.schemaVersion, 1)
  assert.equal(overlay.kind, 'overlay')
})

test('validateOverlay rejects incomplete identity', () => {
  assert.match(validateOverlay({}) ?? '', /schemaVersion/)
  assert.match(validateOverlay({ schemaVersion: 1, kind: 'overlay' }) ?? '', /productName/)
  assert.equal(validateOverlay({
    schemaVersion: 1, kind: 'overlay', productName: 'x', applicationName: 'y', productVersion: '1', networkEnvironment: 'public', deploymentType: 'saas',
  }), undefined)
})

test('resolveHarnessSetup reports the first missing piece as a stage error', async () => {
  const missingPackage = await resolveHarnessSetup('workbuddy-desktop', {
    env: {},
    configDir: join(tmpdir(), 'dsb-cfg-x'),
    probe: () => ({ file: '/host/node', envPrefix: {}, version: { major: 22, minor: 17, patch: 0 }, source: 'host-node' }),
    exists: () => false,
    probeOnly: true,
    roots: [],
  })
  assert.equal(missingPackage.stage, 'package')
  assert.match(missingPackage.error ?? '', /@tencent-ai\/agent-harness/)
  assert.match(missingPackage.error ?? '', /never|not installed|not found/i)
})

test('resolveHarnessSetup refuses when no desktop or overlay is available', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-wb-inst-'))
  try {
    const packageRoot = join(root, 'node_modules', '@tencent-ai', 'agent-harness')
    mkdirSync(join(packageRoot, 'lib', 'server'), { recursive: true })
    mkdirSync(join(packageRoot, 'lib', 'transport'), { recursive: true })
    writeFileSync(join(packageRoot, 'lib', 'server', 'public.js'), '')
    writeFileSync(join(packageRoot, 'lib', 'transport', 'stdio.js'), '')
    writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ version: WORKBUDDY_PACKAGE_PIN }))
    const result = await resolveHarnessSetup('workbuddy-desktop', {
      env: {},
      configDir: join(tmpdir(), 'dsb-cfg-x'),
      packageOverride: root,
      probe: () => ({ file: '/host/node', envPrefix: {}, version: { major: 22, minor: 17, patch: 0 }, source: 'host-node' }),
      probeOnly: true,
      roots: [],
    })
    assert.equal(result.stage, 'overlay')
    assert.match(result.error ?? '', /not found/i)
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('the child environment strips product overrides and credentials', () => {
  const env = workbuddyChildEnv({
    PATH: '/usr/bin',
    CODEBUDDY_API_KEY: 'secret-that-must-not-cross',
    CODEBUDDY_AUTH_TOKEN: 'secret-that-must-not-cross',
    CODEBUDDY_CONFIG_DIR: '/foreign/config',
    ACC_PRODUCT_CONFIG: '{}',
    ACC_PRODUCT_CONFIG_V2: '{}',
    SANDBOX_CENTER_IPC_ADDRESS: 'pipe',
    TEMP: '/foreign/temp',
    TMP: '/foreign/tmp',
  }, { configDir: '/profile/config', tempDir: '/profile/tmp' })
  assert.equal(env.PATH, '/usr/bin')
  assert.equal(env.CODEBUDDY_API_KEY, undefined)
  assert.equal(env.CODEBUDDY_AUTH_TOKEN, undefined)
  assert.equal(env.ACC_PRODUCT_CONFIG, undefined)
  assert.equal(env.ACC_PRODUCT_CONFIG_V2, undefined)
  assert.equal(env.SANDBOX_CENTER_IPC_ADDRESS, undefined)
  // The harness env validation refuses CODEBUDDY_CONFIG_DIR: it must not be
  // set for the child at all — the isolated config dir travels as argv.
  assert.equal(env.CODEBUDDY_CONFIG_DIR, undefined, 'CODEBUDDY_CONFIG_DIR must never cross into the child')
  assert.equal(env.TEMP, '/profile/tmp')
  assert.equal(env.TMP, '/profile/tmp')
  assert.equal(env.CODEBUDDY_DISABLE_FILE_LOGS, '1')
})

test('the managed overlay carries the source digest and cleans stale copies', async () => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-wb-desk-'))
  const managed = mkdtempSync(join(tmpdir(), 'dsb-wb-mng-'))
  try {
    const cliDir = join(base, 'WorkBuddy', 'versions', '5.12.3', 'resources', 'app.asar.unpacked', 'cli')
    mkdirSync(cliDir, { recursive: true })
    const product = {
      productName: 'WorkBuddy', applicationName: 'WorkBuddy', productVersion: '5.12.3',
      networkEnvironment: 'public', deploymentType: 'saas', endpoint: 'https://www.workbuddy.cn',
      authentication: { type: 'account-scoped-external-link', id: 'workbuddy-desktop' },
    }
    writeFileSync(join(cliDir, 'product.json'), JSON.stringify(product))
    const { ensureOverlay } = await import('../src/host/local-agents/workbuddy.js')
    const install = { install: join(base, 'WorkBuddy'), version: '5.12.3', productJson: join(cliDir, 'product.json') }
    const first = ensureOverlay('workbuddy-desktop', { env: {}, managedDir: managed, install })
    assert.equal(first.error, undefined)
    assert.equal(first.source, 'managed')
    assert.match(first.path ?? '', /workbuddy-desktop-5\.12\.3-[0-9a-f]{16}\.overlay\.json$/)
    const written = JSON.parse(readFileSync(first.path, 'utf8'))
    assert.equal(written.applicationName, 'WorkBuddy')
    // A second derivation reuses the same file; a changed source writes a new
    // one and removes the stale copy.
    const second = ensureOverlay('workbuddy-desktop', { env: {}, managedDir: managed, install })
    assert.equal(second.path, first.path)
    writeFileSync(join(cliDir, 'product.json'), JSON.stringify({ ...product, productVersion: '5.12.4' }))
    const third = ensureOverlay('workbuddy-desktop', { env: {}, managedDir: managed, install: { ...install, version: '5.12.4' } })
    assert.notEqual(third.path, first.path)
    assert.equal((await import('node:fs')).existsSync(first.path), false, 'the stale overlay of the same product is removed')
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(managed, { recursive: true, force: true })
  }
})

// A synthetic install tree: the harness package inside <root>/node_modules
// and a desktop product.json under <root>/<DesktopFolder>/versions/.
function syntheticInstall(root, { version = '5.12.3', packageVersion = WORKBUDDY_PACKAGE_PIN } = {}) {
  const packageRoot = join(root, 'harness-root', 'node_modules', '@tencent-ai', 'agent-harness')
  mkdirSync(join(packageRoot, 'lib', 'server'), { recursive: true })
  mkdirSync(join(packageRoot, 'lib', 'transport'), { recursive: true })
  writeFileSync(join(packageRoot, 'lib', 'server', 'public.js'), '')
  writeFileSync(join(packageRoot, 'lib', 'transport', 'stdio.js'), '')
  writeFileSync(join(packageRoot, 'package.json'), JSON.stringify({ version: packageVersion }))
  const cliDir = join(root, 'desktop', 'WorkBuddy', 'versions', version, 'resources', 'app.asar.unpacked', 'cli')
  mkdirSync(cliDir, { recursive: true })
  writeFileSync(join(cliDir, 'product.json'), JSON.stringify({
    productName: 'WorkBuddy', applicationName: 'WorkBuddy', productVersion: version,
    networkEnvironment: 'public', deploymentType: 'saas', endpoint: 'https://www.workbuddy.cn',
    authentication: { type: 'account-scoped-external-link', id: 'workbuddy-desktop' },
  }))
  return { harnessRoot: join(root, 'harness-root'), desktopRoot: join(root, 'desktop'), productJson: join(cliDir, 'product.json') }
}

const hostProbe22 = () => ({ file: '/host/node', envPrefix: {}, version: { major: 22, minor: 17, patch: 0 }, source: 'host-node' })

test('probeHarnessRoute finds a servable route end to end', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-wb-probe-'))
  try {
    const { harnessRoot, desktopRoot } = syntheticInstall(root)
    const { probeHarnessRoute } = await import('../src/host/local-agents/workbuddy.js')
    const probe = await probeHarnessRoute('workbuddy-desktop', {
      env: { DSH_WORKBUDDY_HARNESS: harnessRoot },
      probe: hostProbe22,
      roots: [desktopRoot],
    })
    assert.ok(probe !== undefined, 'the route must probe as servable when runtime, package and overlay all resolve')
    assert.equal(probe.version, WORKBUDDY_PACKAGE_PIN)
    assert.equal(probe.pinned, true)
    assert.equal(probe.productVersion, '5.12.3')
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('probeHarnessRoute is undefined when any piece is missing, without writing anything', async () => {
  const root = mkdtempSync(join(tmpdir(), 'dsb-wb-probe-'))
  const managed = mkdtempSync(join(tmpdir(), 'dsb-wb-mng-'))
  try {
    const { probeHarnessRoute } = await import('../src/host/local-agents/workbuddy.js')
    // Nothing installed at all.
    assert.equal(await probeHarnessRoute('workbuddy-desktop', { env: {}, managedDir: managed, probe: hostProbe22, roots: [] }), undefined)
    // Package present but desktop missing.
    const { harnessRoot } = syntheticInstall(root)
    assert.equal(await probeHarnessRoute('workbuddy-desktop', { env: { DSH_WORKBUDDY_HARNESS: harnessRoot }, managedDir: managed, probe: hostProbe22, roots: [] }), undefined)
    // Runtime outside the window: refused even when everything else resolves.
    assert.equal(await probeHarnessRoute('workbuddy-desktop', {
      env: { DSH_WORKBUDDY_HARNESS: harnessRoot },
      managedDir: managed,
      probe: () => undefined,
      roots: [join(root, 'desktop')],
    }), undefined)
    // probeOnly must not write the managed overlay.
    const entries = (await import('node:fs')).readdirSync(managed)
    assert.deepEqual(entries, [], 'a probe never writes into the managed directory')
  } finally {
    rmSync(root, { recursive: true, force: true })
    rmSync(managed, { recursive: true, force: true })
  }
})

test('a configured runtime override reports the version its executable probes', async () => {
  const abs = process.execPath
  const result = await resolveNodeRuntime({ override: abs, env: {} })
  const version = parseNodeVersionLine(process.versions.node)
  if (nodeVersionOutOfWindow(version) === undefined) {
    assert.deepEqual(result.version, version)
    assert.equal(result.source, 'configured')
  } else {
    assert.ok(result.error?.includes(`v${process.versions.node}`))
  }
})

test('a user-supplied overlay must be absolute and valid', () => {
  const relative = ensureOverlay('workbuddy-desktop', { env: { DSH_WORKBUDDY_CN_OVERLAY: 'overlay.json' } })
  assert.match(relative.error ?? '', /absolute path/)
  const dir = mkdtempSync(join(tmpdir(), 'dsb-wb-ovl-'))
  try {
    const file = join(dir, 'overlay.json')
    writeFileSync(file, JSON.stringify({ schemaVersion: 1, kind: 'overlay', productName: 'WorkBuddy', applicationName: 'WorkBuddy', productVersion: '1', networkEnvironment: 'public', deploymentType: 'saas' }))
    const supplied = ensureOverlay('workbuddy-desktop', { env: { DSH_WORKBUDDY_CN_OVERLAY: file } })
    assert.equal(supplied.error, undefined)
    assert.equal(supplied.source, 'configured')
    assert.equal(supplied.path, file)
    const wrongEdition = ensureOverlay('workbuddy-desktop-ai', { env: { DSH_WORKBUDDY_AI_OVERLAY: file } })
    assert.match(wrongEdition.error ?? '', /applicationName must be "workbuddy-ai"/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('the managed overlay cleanup keeps the other product and removes only its own stale copies', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-wb-desk-'))
  const managed = mkdtempSync(join(tmpdir(), 'dsb-wb-mng-'))
  try {
    const cliDir = join(base, 'WorkBuddy', 'versions', '5.12.3', 'resources', 'app.asar.unpacked', 'cli')
    mkdirSync(cliDir, { recursive: true })
    writeFileSync(join(cliDir, 'product.json'), JSON.stringify({
      productName: 'WorkBuddy', applicationName: 'WorkBuddy', productVersion: '5.12.3',
      networkEnvironment: 'public', deploymentType: 'saas',
    }))
    const targetDir = join(managed, 'workbuddy')
    mkdirSync(targetDir, { recursive: true })
    // workbuddy-desktop is a prefix of workbuddy-desktop-ai: the international
    // product's own overlay must survive the Chinese product's cleanup.
    const aiCopy = join(targetDir, 'workbuddy-desktop-ai-5.12.3-0123456789abcdef.overlay.json')
    const staleCn = join(targetDir, 'workbuddy-desktop-5.12.0-fedcba9876543210.overlay.json')
    const inFlightTmp = join(targetDir, 'workbuddy-desktop-5.12.3-abcdef0123456789.overlay.json.99999.aabbcc.tmp')
    writeFileSync(aiCopy, '{}')
    writeFileSync(staleCn, '{}')
    writeFileSync(inFlightTmp, '{"partial":true}')
    const install = { install: join(base, 'WorkBuddy'), version: '5.12.3', productJson: join(cliDir, 'product.json') }
    const result = ensureOverlay('workbuddy-desktop', { env: {}, managedDir: managed, install })
    assert.equal(result.error, undefined)
    assert.equal(existsSync(aiCopy), true, 'the other product keeps its managed overlay')
    assert.equal(existsSync(staleCn), false, "this product's own stale copy is still removed")
    assert.equal(existsSync(inFlightTmp), true, 'concurrent writer .tmp files must not be deleted by stale cleanup')
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(managed, { recursive: true, force: true })
  }
})

test('the child environment gets its own temp dir, loopback proxy exemption and host version', () => {
  const env = workbuddyChildEnv({
    PATH: '/usr/bin',
    HTTP_PROXY: 'http://proxy.invalid:8080',
    NO_PROXY: 'example.com',
  }, { configDir: '/profile/config', tempDir: '/profile/tmp', hostVersion: '9.9.9' })
  assert.equal(env.TMPDIR, '/profile/tmp', 'macOS and Linux read TMPDIR first')
  assert.equal(env.DSH_VERSION, '9.9.9')
  // Windows carries one effective spelling, POSIX carries both.
  const exempt = [env.NO_PROXY, env.no_proxy].filter(value => typeof value === 'string').join(' ')
  assert.match(exempt, /example\.com/, 'the existing exclusion survives')
  assert.match(exempt, /127\.0\.0\.1/)
  assert.match(exempt, /localhost/)
  assert.match(exempt, /::1/)
  assert.equal(workbuddyChildEnv({ PATH: '/usr/bin' }, { configDir: '/profile/config', tempDir: '/profile/tmp', hostVersion: '' }).DSH_VERSION, undefined)
})

test('resolveNodeRuntime respects an aborted signal in defaultVersionOf', async () => {
  const controller = new AbortController()
  controller.abort()
  const result = await resolveNodeRuntime({ override: process.execPath, env: {}, signal: controller.signal })
  assert.match(result.error ?? '', /did not report a version/)
})

test('ensureOverlay validates cached overlay JSON and rewrites corrupt files atomically', () => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-wb-ovl-atom-'))
  const managed = mkdtempSync(join(tmpdir(), 'dsb-wb-ovl-mng-'))
  try {
    const cliDir = join(base, 'WorkBuddy', 'versions', '5.12.3', 'resources', 'app.asar.unpacked', 'cli')
    mkdirSync(cliDir, { recursive: true })
    writeFileSync(join(cliDir, 'product.json'), JSON.stringify({
      productName: 'WorkBuddy', applicationName: 'WorkBuddy', productVersion: '5.12.3',
      networkEnvironment: 'public', deploymentType: 'saas',
    }))
    const install = { install: join(base, 'WorkBuddy'), version: '5.12.3', productJson: join(cliDir, 'product.json') }
    const first = ensureOverlay('workbuddy-desktop', { env: {}, managedDir: managed, install })
    assert.equal(first.error, undefined)

    // Corrupt the cached file on disk (simulating a truncated half-write) and
    // verify ensureOverlay detects it and rewrites a valid overlay atomically.
    writeFileSync(first.path, '{"schemaVersion":1,"kind":"over')
    const repaired = ensureOverlay('workbuddy-desktop', { env: {}, managedDir: managed, install })
    assert.equal(repaired.error, undefined)
    assert.equal(repaired.path, first.path)
    const parsed = JSON.parse(readFileSync(repaired.path, 'utf8'))
    assert.equal(parsed.applicationName, 'WorkBuddy')
    assert.equal(parsed.kind, 'overlay')

    // If atomic rename fails, no stray temp file stays behind.
    writeFileSync(first.path, '{corrupt')
    const failed = ensureOverlay('workbuddy-desktop', {
      env: {},
      managedDir: managed,
      install,
      rename: () => { throw new Error('disk full') },
    })
    assert.match(failed.error ?? '', /disk full/)
    const leftovers = readdirSync(join(managed, 'workbuddy')).filter(name => name.endsWith('.tmp'))
    assert.deepEqual(leftovers, [], 'failed atomic overlay write must clean up its temp file')
  } finally {
    rmSync(base, { recursive: true, force: true })
    rmSync(managed, { recursive: true, force: true })
  }
})
