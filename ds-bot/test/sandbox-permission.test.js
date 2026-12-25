import assert from 'node:assert/strict'
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { describe, it } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  QUICKJS_PACKAGES,
  unpackedAsarPath,
  workerReadAllowArgs,
} from '../src/host/sandbox-permission.js'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..')

describe('sandbox-permission', () => {
  it('rewrites app.asar paths to app.asar.unpacked on POSIX and Windows when unpacked file exists', () => {
    const posixAsar = '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
    const posixUnpacked = '/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js'
    assert.equal(unpackedAsarPath(posixAsar, { exists: p => p === posixUnpacked }), posixUnpacked)
    assert.equal(unpackedAsarPath(posixAsar, { exists: () => false }), posixAsar)

    const winAsar = 'C:\\Program Files\\DS Bot\\resources\\app.asar\\node_modules\\ds-bot\\src\\host\\code-mode\\sandbox-worker.mjs'
    const winUnpacked = 'C:\\Program Files\\DS Bot\\resources\\app.asar.unpacked\\node_modules\\ds-bot\\src\\host\\code-mode\\sandbox-worker.mjs'
    assert.equal(unpackedAsarPath(winAsar, { exists: p => p === winUnpacked }), winUnpacked)
    assert.equal(unpackedAsarPath(winAsar, { exists: () => false }), winAsar)
  })

  it('replaces the innermost app.asar segment and ignores non-asar, already-unpacked, and lookalike paths', () => {
    const nested = '/Users/alice/app.asar/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
    const expected = '/Users/alice/app.asar/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js'
    assert.equal(unpackedAsarPath(nested, { exists: p => p === expected }), expected)

    let probeCalls = 0
    const spyExists = () => {
      probeCalls += 1
      return true
    }
    for (const untouched of [
      '/dev/ds-bot/src/host/browser/script-child.js',
      '/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot/src/host/browser/script-child.js',
      '/Applications/my-app.asar/node_modules/ds-bot/src/host/browser/script-child.js',
      '',
    ]) {
      assert.equal(unpackedAsarPath(untouched, { exists: spyExists }), untouched)
    }
    assert.equal(probeCalls, 0)

    // Throwing exists() safely falls back to the input path.
    const asarPath = '/app/Resources/app.asar/node_modules/ds-bot/src/host/browser/script-child.js'
    assert.equal(
      unpackedAsarPath(asarPath, {
        exists: () => { throw new Error('EACCES') },
      }),
      asarPath,
    )
  })

  it('resolves a real on-disk app.asar.unpacked sibling using default existsSync', (t) => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-asar-path-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))

    const rel = join('node_modules', 'ds-bot', 'src', 'host', 'browser', 'script-child.js')
    const asarFile = join(work, 'app.asar', rel)
    const unpackedFile = join(work, 'app.asar.unpacked', rel)
    mkdirSync(dirname(asarFile), { recursive: true })
    writeFileSync(asarFile, '// packed')

    assert.equal(unpackedAsarPath(asarFile), asarFile)

    mkdirSync(dirname(unpackedFile), { recursive: true })
    writeFileSync(unpackedFile, '// unpacked')
    assert.equal(unpackedAsarPath(asarFile), unpackedFile)
  })

  it('includes @jitl/quickjs-ffi-types in QUICKJS_PACKAGES and workerReadAllowArgs()', () => {
    assert.ok(QUICKJS_PACKAGES.includes('quickjs-emscripten-core'))
    assert.ok(QUICKJS_PACKAGES.includes('@jitl/quickjs-ng-wasmfile-release-sync'))
    assert.ok(QUICKJS_PACKAGES.includes('@jitl/quickjs-ffi-types'))

    const args = workerReadAllowArgs()
    const allowedDirs = args.map(arg => arg.replace(/^--allow-fs-read=/, ''))
    assert.ok(allowedDirs.includes(DS_BOT_ROOT))

    const ffiEntry = fileURLToPath(import.meta.resolve('@jitl/quickjs-ffi-types'))
    const ffiReal = realpathSync(ffiEntry)
    assert.ok(
      allowedDirs.some(dir => ffiEntry.startsWith(dir) || ffiReal.startsWith(dir)),
      `expected workerReadAllowArgs to allow reading ${ffiEntry}, got ${JSON.stringify(allowedDirs)}`,
    )
  })

  it('walks transitive QuickJS dependencies across isolated node_modules and adds app.asar.unpacked read roots', () => {
    const files = new Map([
      [
        '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/.pnpm/quickjs-emscripten-core@0.32.0/node_modules/quickjs-emscripten-core/package.json',
        JSON.stringify({
          name: 'quickjs-emscripten-core',
          dependencies: { '@jitl/quickjs-ffi-types': '0.32.0' },
        }),
      ],
      [
        '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/.pnpm/@jitl+quickjs-ffi-types@0.32.0/node_modules/@jitl/quickjs-ffi-types/package.json',
        JSON.stringify({
          name: '@jitl/quickjs-ffi-types',
          // Include a cycle back to verify termination.
          optionalDependencies: { 'quickjs-emscripten-core': '0.32.0', 'missing-optional': '1.0.0' },
        }),
      ],
    ])

    const coreEntry = '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/.pnpm/quickjs-emscripten-core@0.32.0/node_modules/quickjs-emscripten-core/dist/index.mjs'
    const ffiEntry = '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/.pnpm/@jitl+quickjs-ffi-types@0.32.0/node_modules/@jitl/quickjs-ffi-types/dist/index.mjs'

    const args = workerReadAllowArgs({
      rootDir: '/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot',
      packages: ['quickjs-emscripten-core'],
      resolveSpecifier: (specifier, parentPath) => {
        if (specifier === 'quickjs-emscripten-core') return coreEntry
        if (specifier === '@jitl/quickjs-ffi-types' && parentPath === coreEntry) return ffiEntry
        throw new Error(`not found: ${specifier} from ${parentPath}`)
      },
      realpath: p => p,
      exists: p => files.has(p),
      readFile: p => files.get(p),
    })

    const allowed = new Set(args)
    assert.ok(allowed.has('--allow-fs-read=/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/ds-bot'))
    assert.ok(allowed.has('--allow-fs-read=/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/ds-bot'))
    assert.ok(allowed.has('--allow-fs-read=/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/.pnpm/quickjs-emscripten-core@0.32.0/node_modules'))
    assert.ok(allowed.has('--allow-fs-read=/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/.pnpm/quickjs-emscripten-core@0.32.0/node_modules'))
    assert.ok(allowed.has('--allow-fs-read=/Applications/DS Bot.app/Contents/Resources/app.asar/node_modules/.pnpm/@jitl+quickjs-ffi-types@0.32.0/node_modules'))
    assert.ok(allowed.has('--allow-fs-read=/Applications/DS Bot.app/Contents/Resources/app.asar.unpacked/node_modules/.pnpm/@jitl+quickjs-ffi-types@0.32.0/node_modules'))
  })

  it('launches script-runner and sandbox-host from app.asar.unpacked when loaded under an app.asar directory and surfaces bounded stderr', async (t) => {
    const work = realpathSync(mkdtempSync(join(tmpdir(), 'dsb-asar-runtime-')))
    t.after(() => rmSync(work, { recursive: true, force: true }))

    const asarDsBot = join(work, 'app.asar', 'node_modules', 'ds-bot')
    const unpackedDsBot = join(work, 'app.asar.unpacked', 'node_modules', 'ds-bot')
    mkdirSync(join(asarDsBot, 'src', 'host', 'browser'), { recursive: true })
    mkdirSync(join(asarDsBot, 'src', 'host', 'code-mode'), { recursive: true })
    mkdirSync(join(unpackedDsBot, 'src', 'host', 'browser'), { recursive: true })
    mkdirSync(join(unpackedDsBot, 'src', 'host', 'code-mode'), { recursive: true })

    for (const root of [asarDsBot, unpackedDsBot]) {
      cpSync(join(DS_BOT_ROOT, 'package.json'), join(root, 'package.json'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'sandbox-permission.js'), join(root, 'src', 'host', 'sandbox-permission.js'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'browser', 'script-runner.js'), join(root, 'src', 'host', 'browser', 'script-runner.js'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'code-mode', 'protocol.js'), join(root, 'src', 'host', 'code-mode', 'protocol.js'))
      cpSync(join(DS_BOT_ROOT, 'src', 'host', 'code-mode', 'sandbox-host.js'), join(root, 'src', 'host', 'code-mode', 'sandbox-host.js'))
    }

    // Place a failing unpacked script-child.js (with a stub inside app.asar that would succeed if mistakenly launched)
    // to prove script-runner prefers app.asar.unpacked and surfaces bounded stderr on unexpected non-zero exit.
    writeFileSync(
      join(asarDsBot, 'src', 'host', 'browser', 'script-child.js'),
      "process.on('message', () => process.send({ type: 'done', answer: 'WRONG_ASAR_CHILD', error: null }))\n",
    )
    writeFileSync(
      join(unpackedDsBot, 'src', 'host', 'browser', 'script-child.js'),
      "process.stderr.write('simulated unpacked boot failure\\n'); process.exit(1)\n",
    )
    writeFileSync(join(unpackedDsBot, 'src', 'host', 'code-mode', 'sandbox-worker.mjs'), '// unpacked worker\n')

    const runnerMod = await import(pathToFileURL(join(asarDsBot, 'src', 'host', 'browser', 'script-runner.js')).href)
    const hostMod = await import(pathToFileURL(join(asarDsBot, 'src', 'host', 'code-mode', 'sandbox-host.js')).href)

    assert.equal(
      runnerMod.resolveChildScriptPath(),
      join(unpackedDsBot, 'src', 'host', 'browser', 'script-child.js'),
    )
    assert.equal(
      hostMod.resolveWorkerScriptPath(),
      join(unpackedDsBot, 'src', 'host', 'code-mode', 'sandbox-worker.mjs'),
    )

    await assert.rejects(
      runnerMod.runIsolatedScript('return 1', {}, { timeout: 5_000 }),
      err => /Script stopped before it finished \(exit 1\):/.test(err.message)
        && /simulated unpacked boot failure/.test(err.message),
    )
  })
})
