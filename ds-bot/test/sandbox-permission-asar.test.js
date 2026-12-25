// Packaged Electron builds load sandbox-permission.js from app.asar.unpacked (#4688);
// the worker it spawns then reads sibling modules through the asar layer, so the
// --allow-fs-read list must cover the package dirs under app.asar too.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'

const QUICKJS_PACKAGES = [
  'quickjs-emscripten-core',
  '@jitl/quickjs-ng-wasmfile-release-sync',
  '@jitl/quickjs-ffi-types',
]

function stubPackage(nodeModules, name) {
  const dir = join(nodeModules, ...name.split('/'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name, main: 'index.js' }))
  writeFileSync(join(dir, 'index.js'), 'export default {}\n')
}

// A packaged resources tree: the sandbox module and its QuickJS deps live unpacked
// beside app.asar, and the module is imported from that unpacked location.
function packagedFixture() {
  // realpathSync so the fixture path and import.meta.dirname share one spelling on
  // macOS, where tmpdir() sits behind /var -> /private/var.
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'ds-bot-asar-'))
  const unpackedModules = join(root, 'resources', 'app.asar.unpacked', 'node_modules')
  const moduleDir = join(unpackedModules, 'ds-bot', 'src', 'host')
  mkdirSync(moduleDir, { recursive: true })
  cpSync(new URL('../src/host/sandbox-permission.js', import.meta.url), join(moduleDir, 'sandbox-permission.js'))
  for (const name of QUICKJS_PACKAGES) stubPackage(unpackedModules, name)
  return { root, url: pathToFileURL(join(moduleDir, 'sandbox-permission.js')).href }
}

test('the worker allowlist reads package dirs under app.asar when loaded from app.asar.unpacked', async () => {
  const { root, url } = packagedFixture()
  try {
    const { workerReadAllowArgs } = await import(url)
    const args = workerReadAllowArgs()
    assert.ok(args.includes(`--allow-fs-read=${join(root, 'resources', 'app.asar.unpacked', 'node_modules', 'ds-bot')}`))
    assert.ok(args.includes(`--allow-fs-read=${join(root, 'resources', 'app.asar.unpacked', 'node_modules')}`))
    assert.ok(args.includes(`--allow-fs-read=${join(root, 'resources', 'app.asar', 'node_modules', 'ds-bot')}`))
    assert.ok(args.includes(`--allow-fs-read=${join(root, 'resources', 'app.asar', 'node_modules')}`))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
