import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  ALLOWLIST_PATH,
  discoverTestsInDir,
  expandExplicitFiles,
  normalizeTestPath,
  parseCliArgs,
  splitByForceExitAllowlist,
} from '../scripts/run-tests.mjs'
import {
  DEFAULT_SHARD_BUDGET_MS,
  DEFAULT_UNSHARDED_BUDGET_MS,
  computeSpawnTimeoutMs,
  formatFailureAnnotation,
  resolveRunBudgetMs,
  runScopedTestBatches,
  runShardFiles,
} from '../scripts/run-tests-shard.mjs'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const REPO_ROOT = resolve(PLUGIN_ROOT, '..')
const RUNNER_SCRIPT = join(PLUGIN_ROOT, 'scripts', 'run-tests.mjs')
const ALLOWLIST_REL_PATH = 'ds-bot/test/force-exit-allowlist.json'
const INITIAL_MAX_FILES = 20

function resolveGuardBaseRef(repoRoot, githubBaseRef) {
  if (!githubBaseRef) return null
  const mergeParent = spawnSync('git', ['rev-parse', '--verify', '--quiet', 'HEAD^2'], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  if (!mergeParent.error && mergeParent.status === 0) return 'HEAD^1'
  return `origin/${githubBaseRef}`
}

function readBaseAllowlistFromGit(repoRoot, baseRef, relPath) {
  const verify = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${baseRef}^{commit}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(verify.error, undefined, `git rev-parse failed: ${verify.error?.message}`)
  assert.equal(
    verify.status,
    0,
    `Base ref ${baseRef} is not available locally; fetch origin/${baseRef.replace(/^origin\//u, '')} so the force-exit allowlist guard cannot silently skip`,
  )

  const lsTree = spawnSync('git', ['ls-tree', '--name-only', baseRef, '--', relPath], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(lsTree.error, undefined, `git ls-tree failed: ${lsTree.error?.message}`)
  assert.equal(lsTree.status, 0, `git ls-tree failed for ${baseRef}:${relPath}: ${lsTree.stderr}`)
  if (!lsTree.stdout.trim()) return null

  const show = spawnSync('git', ['show', `${baseRef}:${relPath}`], {
    cwd: repoRoot,
    encoding: 'utf8',
  })
  assert.equal(show.error, undefined, `git show failed: ${show.error?.message}`)
  assert.equal(show.status, 0, `git show failed for ${baseRef}:${relPath}: ${show.stderr}`)
  return JSON.parse(show.stdout)
}

function assertNoAddedAllowlistEntries(baseData, headData) {
  if (baseData === null) {
    const headFiles = headData.files ?? []
    assert.ok(
      Number.isSafeInteger(headData.maxFiles) && headData.maxFiles <= INITIAL_MAX_FILES,
      `Initial ${ALLOWLIST_REL_PATH} maxFiles (${String(headData.maxFiles)}) cannot exceed ${String(INITIAL_MAX_FILES)} without explicit approval`,
    )
    assert.ok(
      headFiles.length <= INITIAL_MAX_FILES,
      `Initial ${ALLOWLIST_REL_PATH} cannot exceed ${String(INITIAL_MAX_FILES)} files without explicit approval (got ${String(headFiles.length)})`,
    )
    return
  }
  assert.ok(
    Number.isSafeInteger(headData.maxFiles) && headData.maxFiles <= baseData.maxFiles,
    `${ALLOWLIST_REL_PATH} maxFiles cannot be increased without explicit approval (${String(baseData.maxFiles)} -> ${String(headData.maxFiles)})`,
  )
  const baseSet = new Set(baseData.files ?? [])
  const added = (headData.files ?? []).filter(file => !baseSet.has(file))
  assert.deepEqual(
    added,
    [],
    `New test files cannot be added to ${ALLOWLIST_REL_PATH} without explicit approval: ${added.join(', ')}`,
  )
}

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
  const baseRef = resolveGuardBaseRef(REPO_ROOT, process.env.GITHUB_BASE_REF)
  if (!baseRef) return

  const baseData = readBaseAllowlistFromGit(REPO_ROOT, baseRef, ALLOWLIST_REL_PATH)
  const headData = JSON.parse(readFileSync(ALLOWLIST_PATH, 'utf8'))
  assertNoAddedAllowlistEntries(baseData, headData)
})

test('allowlist git base-ref reader fails loudly on missing ref, skips initial introduction, and catches swapped entries', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bot-allowlist-git-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const gitEnv = {
    ...process.env,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_TERMINAL_PROMPT: '0',
  }
  const git = (args) => {
    const res = spawnSync('git', ['-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
      env: gitEnv,
    })
    assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`)
    return res.stdout.trim()
  }

  git(['init', '-b', 'dev'])
  git(['config', 'user.email', 'test@example.com'])
  git(['config', 'user.name', 'Test'])
  writeFileSync(join(dir, 'README.md'), 'init\n')
  git(['add', '.'])
  git(['commit', '-m', 'base without allowlist'])
  const shaWithout = git(['rev-parse', 'HEAD'])

  assert.throws(
    () => readBaseAllowlistFromGit(dir, 'origin/dev', ALLOWLIST_REL_PATH),
    /Base ref origin\/dev is not available locally/u,
  )

  git(['update-ref', 'refs/remotes/origin/dev', shaWithout])
  assert.equal(readBaseAllowlistFromGit(dir, 'origin/dev', ALLOWLIST_REL_PATH), null)

  const allowlistFile = join(dir, ALLOWLIST_REL_PATH)
  mkdirSync(dirname(allowlistFile), { recursive: true })
  writeFileSync(allowlistFile, JSON.stringify({ maxFiles: 1, files: ['test/a.test.js'] }))
  git(['add', '.'])
  git(['commit', '-m', 'add allowlist'])
  const shaWith = git(['rev-parse', 'HEAD'])
  git(['update-ref', 'refs/remotes/origin/dev', shaWith])

  const baseData = readBaseAllowlistFromGit(dir, 'origin/dev', ALLOWLIST_REL_PATH)
  assert.deepEqual(baseData.files, ['test/a.test.js'])
  assert.doesNotThrow(() => assertNoAddedAllowlistEntries(null, { maxFiles: INITIAL_MAX_FILES, files: [] }))
  assert.throws(
    () => assertNoAddedAllowlistEntries(null, { maxFiles: INITIAL_MAX_FILES + 1, files: [] }),
    /maxFiles/u,
  )
  assert.doesNotThrow(() => assertNoAddedAllowlistEntries(baseData, { maxFiles: 1, files: [] }))
  assert.throws(
    () => assertNoAddedAllowlistEntries(baseData, { maxFiles: 2, files: ['test/a.test.js'] }),
    /maxFiles/u,
  )
  assert.throws(
    () => assertNoAddedAllowlistEntries(baseData, { maxFiles: 1, files: ['test/b.test.js'] }),
    /test\/b\.test\.js/u,
  )

  // On a PR merge commit, resolveGuardBaseRef must anchor to HEAD^1 rather than a newer
  // origin/dev tip that later removed an allowlist entry after the merge ref was created.
  git(['checkout', '-b', 'pr-branch'])
  writeFileSync(join(dir, 'README.md'), 'pr change\n')
  git(['add', '.'])
  git(['commit', '-m', 'pr commit'])
  const prSha = git(['rev-parse', 'HEAD'])

  git(['checkout', 'dev'])
  git(['merge', '--no-ff', prSha, '-m', 'simulated PR merge'])
  const mergeSha = git(['rev-parse', 'HEAD'])

  git(['checkout', '-b', 'dev-later', shaWith])
  writeFileSync(allowlistFile, JSON.stringify({ maxFiles: 0, files: [] }))
  git(['add', '.'])
  git(['commit', '-m', 'later removal on dev'])
  const newerDevSha = git(['rev-parse', 'HEAD'])
  git(['update-ref', 'refs/remotes/origin/dev', newerDevSha])
  git(['checkout', '--detach', mergeSha])

  assert.equal(resolveGuardBaseRef(dir, 'dev'), 'HEAD^1')
  const mergeBaseData = readBaseAllowlistFromGit(dir, 'HEAD^1', ALLOWLIST_REL_PATH)
  assert.deepEqual(mergeBaseData.files, ['test/a.test.js'])
  assert.doesNotThrow(() => assertNoAddedAllowlistEntries(mergeBaseData, { maxFiles: 1, files: ['test/a.test.js'] }))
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

  assert.throws(() => parseCliArgs(['--timeout=']), /Invalid timeout: NaN/u)
  assert.throws(() => parseCliArgs(['--timeout', '   ']), /Invalid timeout: NaN/u)
  assert.throws(() => parseCliArgs(['--concurrency=']), /Invalid concurrency: NaN/u)
  assert.throws(() => parseCliArgs(['--concurrency', '   ']), /Invalid concurrency: NaN/u)

  const namePatternOnly = parseCliArgs(['--test-name-pattern', 'foo'])
  assert.deepEqual(namePatternOnly.explicitFiles, [])
  assert.deepEqual(namePatternOnly.extraArgs, ['--test-name-pattern', 'foo'])

  const namePatternWithFile = parseCliArgs(['--test-name-pattern', 'foo', 'test/session-pool.test.js'])
  assert.deepEqual(namePatternWithFile.explicitFiles, ['test/session-pool.test.js'])
  assert.deepEqual(namePatternWithFile.extraArgs, ['--test-name-pattern', 'foo'])

  const boolFlagWithFile = parseCliArgs(['--test-only', 'test/session-pool.test.js'])
  assert.deepEqual(boolFlagWithFile.explicitFiles, ['test/session-pool.test.js'])
  assert.deepEqual(boolFlagWithFile.extraArgs, ['--test-only'])

  const afterDoubleDash = parseCliArgs(['--', '--test-name-pattern', 'foo', 'test/session-pool.test.js'])
  assert.deepEqual(afterDoubleDash.explicitFiles, ['test/session-pool.test.js'])
  assert.deepEqual(afterDoubleDash.extraArgs, ['--test-name-pattern', 'foo'])

  const afterDoubleDashTimeout = parseCliArgs(['--', '--test-timeout', '5000', '--test-shard', '1/2', 'test/session-pool.test.js'])
  assert.deepEqual(afterDoubleDashTimeout.explicitFiles, ['test/session-pool.test.js'])
  assert.deepEqual(afterDoubleDashTimeout.extraArgs, ['--test-timeout', '5000', '--test-shard', '1/2'])

  assert.throws(() => parseCliArgs(['--test-name-pattern']), /Missing value for --test-name-pattern/u)

  const externalPath = resolve(tmpdir(), 'dsb-outside-root.test.mjs')
  assert.equal(normalizeTestPath(externalPath), externalPath)

  const expanded = expandExplicitFiles(['test/force-exit-*.test.js'], PLUGIN_ROOT)
  assert.deepEqual(expanded, ['test/force-exit-allowlist.test.js'])
  assert.equal(resolveRunBudgetMs({}, DEFAULT_UNSHARDED_BUDGET_MS), DEFAULT_UNSHARDED_BUDGET_MS)
  assert.equal(resolveRunBudgetMs({}, DEFAULT_SHARD_BUDGET_MS), DEFAULT_SHARD_BUDGET_MS)
  assert.equal(resolveRunBudgetMs({ TEST_RUN_BUDGET_MS: '45000' }, DEFAULT_SHARD_BUDGET_MS), 45_000)

  // Non-canonical --dir forms (e.g. ./test, ./test/browser/, test\\browser) must normalize to
  // canonical POSIX paths so allowlist entries match reliably.
  assert.equal(parseCliArgs(['--dir', './test']).dir, 'test')
  assert.equal(parseCliArgs(['--dir=./test/browser/']).dir, 'test/browser')
  assert.equal(parseCliArgs(['--dir', 'test\\browser']).dir, 'test/browser')
  assert.equal(parseCliArgs(['--dir', '.']).dir, '.')

  const discoveredFromDotSlash = discoverTestsInDir('./test', PLUGIN_ROOT).map(entry => entry.file)
  assert.ok(discoveredFromDotSlash.includes('test/session-pool.test.js'))
  assert.ok(!discoveredFromDotSlash.some(file => file.startsWith('./')))
  const splitFromDotSlash = splitByForceExitAllowlist(discoveredFromDotSlash, allowlist)
  assert.deepEqual(splitFromDotSlash.allowlisted, ['test/session-pool.test.js'])
  assert.ok(!splitFromDotSlash.clean.includes('test/session-pool.test.js'))

  const { NODE_TEST_CONTEXT: _ignoredCtx, ...cleanEnv } = process.env
  const listRes = spawnSync(process.execPath, [RUNNER_SCRIPT, '--dir', './test', '--list'], {
    cwd: PLUGIN_ROOT,
    env: cleanEnv,
    encoding: 'utf8',
    timeout: 15_000,
  })
  assert.equal(listRes.status, 0, `expected --dir ./test --list to succeed: ${listRes.stderr}`)
  assert.ok(
    listRes.stdout.split(/\r?\n/u).includes('force-exit test/session-pool.test.js'),
    'expected --dir ./test --list to classify test/session-pool.test.js as force-exit',
  )

  const shardWithExplicitRes = spawnSync(
    process.execPath,
    [RUNNER_SCRIPT, '--test-shard=1/2', 'test/force-exit-allowlist.test.js'],
    {
      cwd: PLUGIN_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 15_000,
    },
  )
  assert.equal(shardWithExplicitRes.status, 2)
  assert.match(shardWithExplicitRes.stderr, /cannot be combined with explicit test files/u)

  const emptyShardRes = spawnSync(
    process.execPath,
    [RUNNER_SCRIPT, '--dir', 'test/browser', '--shard', '99/100'],
    {
      cwd: PLUGIN_ROOT,
      env: cleanEnv,
      encoding: 'utf8',
      timeout: 15_000,
    },
  )
  assert.equal(emptyShardRes.status, 0)
  assert.match(emptyShardRes.stderr, /warning: shard 99\/100 selected 0 test files; nothing to run/u)
})

test('non-allowlisted ds-bot test runs without --test-force-exit so open handles keep the process alive', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bot-leak-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const markerFile = join(dir, 'handle-ran.txt')
  const leakingFile = join(dir, 'leaking.test.mjs')
  writeFileSync(leakingFile, [
    "import { writeFileSync } from 'node:fs'",
    "import { test } from 'node:test'",
    `const markerFile = ${JSON.stringify(markerFile)}`,
    "test('leaves a refd timer open after test completes', () => {",
    '  setTimeout(() => {',
    "    writeFileSync(markerFile, 'open-handle-survived')",
    '    process.exitCode = 1',
    '  }, 400)',
    '})',
    '',
  ].join('\n'))

  const childEnv = { ...process.env }
  delete childEnv.NODE_TEST_CONTEXT
  const res = spawnSync(process.execPath, [RUNNER_SCRIPT, '--timeout=15000', leakingFile], {
    cwd: PLUGIN_ROOT,
    env: childEnv,
    encoding: 'utf8',
    timeout: 30_000,
  })
  assert.equal(res.error, undefined, `runner spawn failed: ${res.error?.message}`)
  assert.equal(existsSync(markerFile), true, 'open handle should keep the process alive when --test-force-exit is not passed')
  assert.notEqual(res.status, 0, 'non-allowlisted test should not be force-exited before open handles settle')
})

test('runShardFiles emits ::error:: annotation for persistent failures in GitHub Actions', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-shard-err-ann-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  writeFileSync(join(dir, 'always-fail.test.js'), [
    "import assert from 'node:assert/strict'",
    "import { test } from 'node:test'",
    "test('fails persistently', () => { assert.fail('boom') })",
    '',
  ].join('\n'))

  const { NODE_TEST_CONTEXT: _ignored, ...cleanEnv } = process.env
  const logs = []
  const outcome = runShardFiles({
    files: ['always-fail.test.js'],
    concurrency: 1,
    timeoutMs: 30_000,
    retries: 1,
    cwd: dir,
    importModule: null,
    env: { ...cleanEnv, GITHUB_ACTIONS: 'true' },
    log: line => logs.push(line),
  })
  assert.notEqual(outcome.status, 0)
  assert.deepEqual(outcome.failed, ['always-fail.test.js'])
  assert.ok(
    logs.some(
      line => line.startsWith('::error::')
        && line.includes('persistent failure')
        && line.includes('always-fail.test.js')
        && line.includes('fails persistently: boom'),
    ),
    `expected ::error:: persistent failure annotation with subtest details, got:\n${logs.join('\n')}`,
  )
  assert.equal(
    formatFailureAnnotation('100% fail\r\nline 2', { GITHUB_ACTIONS: 'true' }),
    '::error::100%25 fail%0D%0Aline 2',
  )
  assert.equal(
    formatFailureAnnotation('100% fail\nline 2', {}),
    '100% fail\nline 2',
  )
})

test('runScopedTestBatches enforces bounded spawnSync timeout and still runs allowlisted batch', (t) => {
  assert.equal(computeSpawnTimeoutMs(1, 120_000, 1), 150_000)
  assert.equal(computeSpawnTimeoutMs(100, 120_000, 2, 600_000), 600_000)

  const dir = mkdtempSync(join(tmpdir(), 'dsb-shard-timeout-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const allowlistRanMarker = join(dir, 'allowlist-ran.txt')
  writeFileSync(join(dir, 'hung-clean.test.js'), [
    "import { test } from 'node:test'",
    "test('leaks permanent interval', () => {",
    '  setInterval(() => {}, 60_000)',
    '})',
    '',
  ].join('\n'))
  writeFileSync(join(dir, 'ok-allowlisted.test.js'), [
    "import { writeFileSync } from 'node:fs'",
    "import { test } from 'node:test'",
    `const marker = ${JSON.stringify(allowlistRanMarker)}`,
    "test('runs even after clean batch times out', () => {",
    "  writeFileSync(marker, 'ran')",
    '})',
    '',
  ].join('\n'))

  const { NODE_TEST_CONTEXT: _ignored, ...cleanEnv } = process.env
  const logs = []
  const exitCode = runScopedTestBatches({
    clean: ['hung-clean.test.js'],
    allowlisted: ['ok-allowlisted.test.js'],
    concurrency: 1,
    timeoutMs: 10_000,
    spawnTimeoutMs: 1_200,
    retries: 0,
    cwd: dir,
    importModule: null,
    env: { ...cleanEnv, GITHUB_ACTIONS: 'true' },
    log: line => logs.push(line),
  })
  assert.notEqual(exitCode, 0)
  assert.ok(
    logs.some(line => line.startsWith('::error::') && line.includes('batch timed out')),
    `expected ::error:: batch timed out annotation, got:\n${logs.join('\n')}`,
  )
  assert.equal(existsSync(allowlistRanMarker), true, 'allowlisted batch must still run after clean batch times out')
})

test('runShardFiles resets inherited DSB_SHARD_REPORT_MODE=details on initial runs and respects shared runBudgetMs', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-shard-env-'))
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }))

  const attemptFile = join(dir, 'attempts.txt')
  writeFileSync(join(dir, 'flaky.test.js'), [
    "import assert from 'node:assert/strict'",
    "import { appendFileSync, existsSync } from 'node:fs'",
    "import { test } from 'node:test'",
    `const marker = ${JSON.stringify(attemptFile)}`,
    "test('fails once then passes on retry', () => {",
    '  const first = !existsSync(marker)',
    "  appendFileSync(marker, 'x')",
    "  if (first) assert.fail('transient')",
    '})',
    '',
  ].join('\n'))

  const { NODE_TEST_CONTEXT: _ignored, ...cleanEnv } = process.env
  const logs = []
  const outcome = runShardFiles({
    files: ['flaky.test.js'],
    concurrency: 1,
    timeoutMs: 30_000,
    retries: 1,
    cwd: dir,
    importModule: null,
    env: { ...cleanEnv, DSB_SHARD_REPORT_MODE: 'details' },
    log: line => logs.push(line),
  })
  assert.equal(outcome.status, 0, `nested retry should not be broken by inherited DSB_SHARD_REPORT_MODE=details:\n${logs.join('\n')}`)
  assert.deepEqual(outcome.flaked, ['flaky.test.js'])

  // Exhausted shared runBudgetMs skips subsequent batches cleanly instead of stacking timeouts.
  const skippedLogs = []
  const skippedOutcome = runShardFiles({
    files: ['flaky.test.js'],
    concurrency: 1,
    timeoutMs: 30_000,
    deadlineMs: Date.now() - 10,
    retries: 0,
    cwd: dir,
    importModule: null,
    env: cleanEnv,
    log: line => skippedLogs.push(line),
  })
  assert.equal(skippedOutcome.status, 1)
  assert.ok(skippedLogs.some(line => line.includes('shared run budget was exhausted')))
})

test('runShardFiles kills grandchild processes on batch timeout and isolates retry details across flaked files', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-shard-tree-kill-'))
  const pidFile = join(dir, 'grandchild.pid')
  t.after(() => {
    if (existsSync(pidFile)) {
      const pid = Number(readFileSync(pidFile, 'utf8').trim())
      if (Number.isInteger(pid) && pid > 0) {
        try { process.kill(pid, 'SIGKILL') } catch {}
      }
    }
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  })

  writeFileSync(join(dir, 'spawns-grandchild.test.js'), [
    "import { spawn } from 'node:child_process'",
    "import { writeFileSync } from 'node:fs'",
    "import { test } from 'node:test'",
    `const pidFile = ${JSON.stringify(pidFile)}`,
    "test('spawns grandchild and hangs', () => {",
    "  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60000)'], { stdio: 'ignore' })",
    '  writeFileSync(pidFile, String(child.pid))',
    '  setInterval(() => {}, 60_000)',
    '})',
    '',
  ].join('\n'))

  const { NODE_TEST_CONTEXT: _ignored, ...cleanEnv } = process.env
  const logs = []
  const outcome = runShardFiles({
    files: ['spawns-grandchild.test.js'],
    concurrency: 1,
    timeoutMs: 10_000,
    spawnTimeoutMs: 1_200,
    retries: 0,
    cwd: dir,
    importModule: null,
    env: cleanEnv,
    log: line => logs.push(line),
  })
  assert.notEqual(outcome.status, 0)
  assert.equal(existsSync(pidFile), true, 'grandchild should have started before timeout')
  const grandchildPid = Number(readFileSync(pidFile, 'utf8').trim())
  assert.ok(Number.isInteger(grandchildPid) && grandchildPid > 0)
  assert.throws(
    () => process.kill(grandchildPid, 0),
    (err) => err && (err.code === 'ESRCH' || err.code === 'EPERM'),
    `expected grandchild process ${String(grandchildPid)} to be terminated on batch timeout`,
  )

  // Ensure a flaked first file does not collide with retry-details of a subsequent failing file.
  const flakeMarker = join(dir, 'flake-once.txt')
  writeFileSync(join(dir, 'a-flaky.test.js'), [
    "import assert from 'node:assert/strict'",
    "import { appendFileSync, existsSync } from 'node:fs'",
    "import { test } from 'node:test'",
    `const marker = ${JSON.stringify(flakeMarker)}`,
    "test('flaky first file', () => {",
    '  const first = !existsSync(marker)',
    "  appendFileSync(marker, 'x')",
    "  if (first) assert.fail('stale-first-error')",
    '})',
    '',
  ].join('\n'))
  writeFileSync(join(dir, 'b-fails.test.js'), [
    "import assert from 'node:assert/strict'",
    "import { test } from 'node:test'",
    "test('second file persistent error', () => {",
    "  assert.fail('real-second-error')",
    '})',
    '',
  ].join('\n'))

  const retryLogs = []
  const retryOutcome = runShardFiles({
    files: ['a-flaky.test.js', 'b-fails.test.js'],
    concurrency: 1,
    timeoutMs: 30_000,
    retries: 1,
    cwd: dir,
    importModule: null,
    env: { ...cleanEnv, GITHUB_ACTIONS: 'true' },
    log: line => retryLogs.push(line),
  })
  assert.notEqual(retryOutcome.status, 0)
  assert.deepEqual(retryOutcome.flaked, ['a-flaky.test.js'])
  assert.deepEqual(retryOutcome.failed, ['b-fails.test.js'])
  assert.ok(
    retryLogs.some(line => line.includes('b-fails.test.js') && line.includes('real-second-error')),
    `expected second file failure details in logs, got:\n${retryLogs.join('\n')}`,
  )
})
