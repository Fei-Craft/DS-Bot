import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  BYTES_PER_WORKER,
  buildNodeTestArgs,
  computeDefaultTestConcurrency,
  hasTestConcurrencyArg,
  parseEnvConcurrency,
  runNodeTests,
} from '../../scripts/run-node-tests.mjs'

const __dirname = dirname(fileURLToPath(import.meta.url))
const PLUGIN_ROOT = resolve(__dirname, '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..')
const LAUNCHER = join(REPO_ROOT, 'scripts', 'run-node-tests.mjs')
const GiB = 1024 ** 3

test('computeDefaultTestConcurrency scales cleanly with RAM, CPU count, and platform without hardcoding machine profiles', () => {
  assert.equal(BYTES_PER_WORKER, 5 * GiB)

  // Common macOS / Linux laptop & workstation profiles.
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 8, totalmem: 16 * GiB, platform: 'darwin' }), 3)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 10, totalmem: 24 * GiB, platform: 'darwin' }), 4)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 12, totalmem: 32 * GiB, platform: 'darwin' }), 6)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 16, totalmem: 50 * GiB, platform: 'linux' }), 10)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 16, totalmem: 64 * GiB, platform: 'linux' }), 12)

  // CPU-bound hosts (e.g. 4-vCPU 16 GiB GitHub runner or 8-vCPU 64 GiB server).
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 16 * GiB, platform: 'linux' }), 3)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 8, totalmem: 64 * GiB, platform: 'linux' }), 7)

  // Low-RAM and single/dual-core floors.
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 8 * GiB, platform: 'linux' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 4 * GiB, platform: 'linux' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 2, totalmem: 24 * GiB, platform: 'linux' }), 1)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 1, totalmem: 64 * GiB, platform: 'linux' }), 1)

  // Windows caps at Math.min(2, cpus) to avoid NTFS contention.
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 16, totalmem: 64 * GiB, platform: 'win32' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 4, totalmem: 16 * GiB, platform: 'win32' }), 2)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 2, totalmem: 16 * GiB, platform: 'win32' }), 1)
  assert.equal(computeDefaultTestConcurrency({ availableParallelism: 1, totalmem: 16 * GiB, platform: 'win32' }), 1)
})

test('parseEnvConcurrency accepts positive integers, ignores empty values, and rejects malformed values', () => {
  assert.equal(parseEnvConcurrency({}), null)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: '' }), null)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: '   ' }), null)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: '1' }), 1)
  assert.equal(parseEnvConcurrency({ DSB_TEST_CONCURRENCY: ' 6 ' }), 6)

  for (const bad of ['0', '-2', '1.5', 'abc', '4workers', 'Infinity']) {
    assert.throws(() => parseEnvConcurrency({ DSB_TEST_CONCURRENCY: bad }), /Invalid DSB_TEST_CONCURRENCY/u)
  }
})

test('hasTestConcurrencyArg detects both = and space-separated forms while ignoring values of other flags and args after --', () => {
  assert.equal(hasTestConcurrencyArg(['--test', 'test/*.test.js']), false)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-concurrency=3', 'test/*.test.js']), true)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-concurrency', '3', 'test/*.test.js']), true)
  assert.equal(hasTestConcurrencyArg(['--test', 'test/*.test.js', '--test-concurrency=2']), true)
  assert.equal(hasTestConcurrencyArg(['--test', '--test-name-pattern', '--test-concurrency', 'test/*.test.js']), false)
  assert.equal(hasTestConcurrencyArg(['--test', '--', '--test-concurrency=3']), false)
})

test('buildNodeTestArgs injects computed concurrency, honors DSB_TEST_CONCURRENCY, and never duplicates explicit --test-concurrency', () => {
  const sys24 = { availableParallelism: 10, totalmem: 24 * GiB, platform: 'darwin' }

  // Default injection preserves --import, timeout, force-exit, and glob ordering.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/harness-resolve.mjs', '--test', '--test-timeout=120000', '--test-force-exit', 'test/*.test.js'],
      { env: {}, system: sys24 },
    ),
    ['--import', './test/harness-resolve.mjs', '--test', '--test-concurrency=4', '--test-timeout=120000', '--test-force-exit', 'test/*.test.js'],
  )

  // DSB_TEST_CONCURRENCY overrides computed default.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/reset-env.mjs', '--test', '--test-force-exit', 'test/*.test.mjs'],
      { env: { DSB_TEST_CONCURRENCY: '7' }, system: sys24 },
    ),
    ['--import', './test/reset-env.mjs', '--test', '--test-concurrency=7', '--test-force-exit', 'test/*.test.mjs'],
  )

  // Explicit CLI --test-concurrency=... (even passed after the glob as in `npm test -- --test-concurrency=2`)
  // wins over DSB_TEST_CONCURRENCY, is NOT duplicated, and is hoisted before positionals so Node honors it.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/harness-resolve.mjs', '--test', '--test-force-exit', 'test/*.test.js', '--test-concurrency=2', '--test-name-pattern', 'memory'],
      { env: { DSB_TEST_CONCURRENCY: '7' }, system: sys24 },
    ),
    ['--import', './test/harness-resolve.mjs', '--test', '--test-force-exit', '--test-concurrency=2', '--test-name-pattern', 'memory', 'test/*.test.js'],
  )

  // Explicit space-separated `--test-concurrency 5` is also detected and preserved.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--test', 'test/a.test.js', '--test-concurrency', '5'],
      { env: { DSB_TEST_CONCURRENCY: '7' }, system: sys24 },
    ),
    ['--test', '--test-concurrency', '5', 'test/a.test.js'],
  )

  // Adds `--test` automatically if omitted, and preserves `--` separator.
  assert.deepEqual(
    buildNodeTestArgs(
      ['--import', './test/reset-env.mjs', '--', 'test/a.test.mjs'],
      { env: {}, system: sys24 },
    ),
    ['--import', './test/reset-env.mjs', '--test', '--test-concurrency=4', '--', 'test/a.test.mjs'],
  )
})

test('runNodeTests delegates cleanly to spawnImpl and CLI executes real node --test runs with exit propagation', (t) => {
  const seen = []
  const stubRes = runNodeTests(['--test', 'test/sample.test.js'], {
    env: { DSB_TEST_CONCURRENCY: '3' },
    spawnImpl: (exe, args, opts) => {
      seen.push({ exe, args, opts })
      return { status: 0, signal: null }
    },
  })
  assert.equal(stubRes.status, 0)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].exe, process.execPath)
  assert.deepEqual(seen[0].args, ['--test', '--test-concurrency=3', 'test/sample.test.js'])

  // End-to-end execution against a tiny temp test file.
  const dir = mkdtempSync(join(tmpdir(), 'dsb-launcher-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5 }))
  const passFile = join(dir, 'ok.test.mjs')
  const failFile = join(dir, 'fail.test.mjs')
  writeFileSync(passFile, "import { test } from 'node:test'; import assert from 'node:assert/strict'; test('passes', () => { assert.equal(1 + 1, 2) })\n")
  writeFileSync(failFile, "import { test } from 'node:test'; import assert from 'node:assert/strict'; test('fails', () => { assert.equal(1, 2) })\n")

  // Strip parent test runner context so the nested `node --test` owns its own exit code.
  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT

  const ok = spawnSync(process.execPath, [LAUNCHER, '--test', '--test-timeout=30000', passFile], {
    encoding: 'utf8',
    env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' },
  })
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`)

  const failed = spawnSync(process.execPath, [LAUNCHER, '--test', '--test-timeout=30000', failFile], {
    encoding: 'utf8',
    env: { ...childEnv, DSB_TEST_CONCURRENCY: '2' },
  })
  assert.notEqual(failed.status, 0, `expected failing test exit status != 0, stdout=${failed.stdout}\nstderr=${failed.stderr}`)

  const invalidEnv = spawnSync(process.execPath, [LAUNCHER, '--test', passFile], {
    encoding: 'utf8',
    env: { ...childEnv, DSB_TEST_CONCURRENCY: 'bogus' },
  })
  assert.equal(invalidEnv.status, 2)
  assert.match(invalidEnv.stderr, /Invalid DSB_TEST_CONCURRENCY/u)
})

test('ds-bot/package.json and app/package.json wire npm test through scripts/run-node-tests.mjs with exact preloads and globs', () => {
  const dsBotPkg = JSON.parse(readFileSync(join(PLUGIN_ROOT, 'package.json'), 'utf8'))
  const appPkg = JSON.parse(readFileSync(join(REPO_ROOT, 'app', 'package.json'), 'utf8'))

  assert.equal(
    dsBotPkg.scripts.test,
    'node ../scripts/run-node-tests.mjs --import ./test/harness-resolve.mjs --test --test-timeout=120000 --test-force-exit "test/*.test.js"',
  )
  assert.equal(
    appPkg.scripts.test,
    'node ../scripts/run-node-tests.mjs --import ./test/reset-env.mjs --test --test-timeout=120000 --test-force-exit "test/*.test.mjs"',
  )
})
