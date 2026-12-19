import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Arch } from 'electron-builder'
import { archProblem, beforePack, officeRuntimeRequest } from '../scripts/before-pack.mjs'
import { DS_BOT_GENERATED_BUNDLES, syncDsBotBundles } from '../scripts/build-ds-bot.mjs'
import { runtimeTarget } from '../scripts/prepare-runtime.mjs'

test('a build for the architecture of this Node goes on', async () => {
  assert.equal(archProblem({ target: 'arm64', platform: 'darwin', host: 'arm64' }), undefined)
  assert.equal(archProblem({ target: 'x64', platform: 'win32', host: 'x64' }), undefined)
  const asked = []
  const packager = { projectDir: 'app-dir', appInfo: { version: '0.0.0' } }
  await beforePack({ arch: Arch[process.arch], electronPlatformName: process.platform, packager }, async (request) => { asked.push(request) }, () => true)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].target, runtimeTarget(process.platform, process.arch))
  assert.equal(asked[0].output, join('app-dir', 'build', 'runtime'))
  await assert.rejects(
    beforePack({ arch: Arch[process.arch], electronPlatformName: process.platform, packager }, async () => {}, () => false),
    /ui\/dist\/index\.html.*missing/,
  )
})

test('a build for another architecture stops and says where to build it', async () => {
  assert.equal(archProblem({ target: 'x64', platform: 'darwin', host: 'arm64' }),
    'This Node runs on arm64, so npm installed arm64 native modules, and an x64 app with them would not start. Install the dependencies and build on an Intel Mac, or under Rosetta with an x64 Node.')
  assert.match(archProblem({ target: 'arm64', platform: 'darwin', host: 'x64' }), /build on a Mac with Apple silicon\.$/)
  assert.match(archProblem({ target: 'x64', platform: 'win32', host: 'arm64' }), /build with an x64 Node\.$/)
  assert.match(archProblem({ target: 'universal', platform: 'darwin', host: 'arm64' }), /Build one app per architecture\./)
  const other = process.arch === 'x64' ? 'arm64' : 'x64'
  await assert.rejects(beforePack({ arch: Arch[other], electronPlatformName: process.platform }), new RegExp(`an ${other} app with them would not start`))
})

test('a requested universal build stops before packing either architecture', async () => {
  // electron-builder's MacPackager.doUniversalPack packs x64 then arm64: the hook sees a concrete
  // arch each time, and the universal request only shows in packager.packagerOptions.targets.
  const packager = { packagerOptions: { targets: new Map([[{ nodeName: 'darwin' }, new Map([[Arch.universal, ['dmg']]])]]) } }
  await assert.rejects(beforePack({ arch: Arch.x64, electronPlatformName: 'darwin', packager }), /Build one app per architecture\./)
  await assert.rejects(beforePack({ arch: Arch.arm64, electronPlatformName: 'darwin', packager }), /Build one app per architecture\./)
})

test('electron-builder runs the check before it packs', () => {
  assert.match(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'), /^beforePack: \.\/scripts\/before-pack\.mjs$/m)
})

test('the Office payload goes next to the asar for a platform the lock pins', () => {
  const request = officeRuntimeRequest({ arch: Arch.x64, electronPlatformName: 'win32', packager: { projectDir: 'app-dir', appInfo: { version: '9.9.9' } } })
  assert.equal(request.target, 'win-x64')
  assert.equal(request.version, '9.9.9')
  assert.equal(request.output, join('app-dir', 'build', 'runtime'))
  assert.throws(() => officeRuntimeRequest({ arch: Arch.arm64, electronPlatformName: 'win32', packager: { projectDir: 'app-dir' } }), /No Office runtime payload for win32 arm64/)
  assert.match(readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8'), /from: build\/runtime\/primary-runtime\r?\n\s+to: primary-runtime/u)
})

test('beforePack stops when built ds-bot bundles are missing from node_modules/ds-bot', async () => {
  const packager = { projectDir: 'app-dir', appInfo: { version: '0.0.0' } }
  await assert.rejects(
    beforePack(
      { arch: Arch[process.arch], electronPlatformName: process.platform, packager },
      async () => {},
      path => path === join('app-dir', 'ui', 'dist', 'index.html'),
    ),
    /Built ds-bot bundle\(s\) missing from node_modules\/ds-bot:.*office\.js/,
  )
})

test('syncDsBotBundles copies built bundles into an install-links copy and skips symlinks', () => {
  const work = mkdtempSync(join(tmpdir(), 'ds-bot-sync-'))
  try {
    const dsBotDir = join(work, 'ds-bot')
    const copiedDir = join(work, 'app', 'node_modules', 'ds-bot')
    const symlinkDir = join(work, 'app-link', 'node_modules', 'ds-bot')
    mkdirSync(dsBotDir, { recursive: true })
    mkdirSync(copiedDir, { recursive: true })
    mkdirSync(join(work, 'app-link', 'node_modules'), { recursive: true })
    for (const relPath of DS_BOT_GENERATED_BUNDLES) {
      const full = join(dsBotDir, relPath)
      mkdirSync(join(full, '..'), { recursive: true })
      writeFileSync(full, `// ${relPath}\n`)
    }
    const copied = syncDsBotBundles({ dsBotDir, installedDir: copiedDir })
    assert.deepEqual(copied, DS_BOT_GENERATED_BUNDLES)
    for (const relPath of DS_BOT_GENERATED_BUNDLES) {
      assert.equal(readFileSync(join(copiedDir, relPath), 'utf8'), `// ${relPath}\n`)
    }
    symlinkSync(dsBotDir, symlinkDir, 'dir')
    assert.deepEqual(syncDsBotBundles({ dsBotDir, installedDir: symlinkDir }), [])
    assert.deepEqual(syncDsBotBundles({ dsBotDir, installedDir: join(work, 'missing') }), [])
  } finally {
    rmSync(work, { recursive: true, force: true })
  }
})
