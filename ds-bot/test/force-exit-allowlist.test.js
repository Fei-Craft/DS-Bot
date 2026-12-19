import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ALLOWLIST_PATH,
  normalizeTestPath,
  parseCliArgs,
  splitByForceExitAllowlist,
} from '../scripts/run-tests.mjs'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..')
const RUNNER_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'run-tests.mjs')

test('ds-bot force-exit allowlist is sorted, deduplicated, references existing tests, and never exceeds maxFiles', () => {
  const data = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'))
  assert.ok(Number.isSafeInteger(data.maxFiles) && data.maxFiles >= 0, 'maxFiles must be a non-negative integer')
  assert.ok(Array.isArray(data.files), 'files must be an array')
  assert.ok(
    data.files.length <= data.maxFiles,
    `allowlist grew past maxFiles (${data.files.length} > ${data.maxFiles}); fix leaks instead of adding entries`,
  )

  const seen = new Set()
  for (const file of data.files) {
    assert.equal(typeof file, 'string')
    assert.match(file, /^test\/(?:browser\/)?[^/]+\.test\.js$/u, `invalid allowlist entry: ${file}`)
    assert.ok(!seen.has(file), `duplicate allowlist entry: ${file}`)
    seen.add(file)
    assert.ok(existsSync(join(PLUGIN_ROOT, file)), `stale allowlist entry (file missing): ${file}`)
  }

  const sorted = [...data.files].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  assert.deepEqual(data.files, sorted, 'allowlist files must be sorted in ASCII order')
})

test('pull requests do not add new test files to ds-bot force-exit allowlist without approval', () => {
  if (process.env.FORCE_EXIT_ALLOWLIST_APPROVED === '1') return
  const baseRef = process.env.GITHUB_BASE_REF ? `origin/${process.env.GITHUB_BASE_REF}` : null
  if (!baseRef) return

  const show = spawnSync('git', ['show', `${baseRef}:ds-bot/test/force-exit-allowlist.json`], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
  })
  if (show.status !== 0) return

  const baseData = JSON.parse(show.stdout)
  const headData = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'))
  const baseSet = new Set(baseData.files ?? [])
  const added = (headData.files ?? []).filter(file => !baseSet.has(file))
  assert.deepEqual(
    added,
    [],
    `New test files cannot be added to ds-bot/test/force-exit-allowlist.json without explicit approval: ${added.join(', ')}`,
  )
})

test('ds-bot test runner splits allowlisted files and supports --no-force-exit strict mode', () => {
  const allowlist = new Set(['test/session-pool.test.js'])
  const files = ['test/constants.test.js', 'test/session-pool.test.js', 'test/z.test.js']

  assert.deepEqual(splitByForceExitAllowlist(files, allowlist), {
    clean: ['test/constants.test.js', 'test/z.test.js'],
    allowlisted: ['test/session-pool.test.js'],
  })
  assert.deepEqual(splitByForceExitAllowlist(files, allowlist, { strict: true }), {
    clean: files,
    allowlisted: [],
  })

  const parsed = parseCliArgs(['--no-force-exit', '--test-shard=2/3', '--timeout=5000', 'test/session-pool.test.js'])
  assert.equal(parsed.strict, true)
  assert.deepEqual(parsed.shard, { index: 2, total: 3 })
  assert.equal(parsed.timeoutMs, 5000)
  assert.deepEqual(parsed.explicitFiles, ['test/session-pool.test.js'])

  const externalPath = resolve(tmpdir(), 'dsb-outside-root.test.mjs')
  assert.equal(normalizeTestPath(externalPath), externalPath)
})

test('non-allowlisted ds-bot test fails if it leaves an open handle behind', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bot-leak-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const leakingFile = join(dir, 'leaking.test.mjs')
  writeFileSync(leakingFile, [
    "import { test } from 'node:test'",
    "test('leaks an unrefed interval', () => { setInterval(() => {}, 60_000) })",
    '',
  ].join('\n'))

  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT
  const res = spawnSync(process.execPath, [RUNNER_SCRIPT, '--timeout=1500', leakingFile], {
    cwd: PLUGIN_ROOT,
    env: childEnv,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(res.error, undefined, `runner spawn failed: ${res.error?.message}`)
  assert.notEqual(res.status, 0, 'non-allowlisted leaking test must fail without --test-force-exit')
})
