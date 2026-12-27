// Deterministic, size-balanced sharded runner for ds-bot unit tests.
// Usage: node scripts/run-tests-shard.mjs --shard <index>/<total> [--concurrency <n>] [--timeout <ms>] [--retries <n>] [--no-force-exit] [--list] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ALLOWLIST_PATH = join(PLUGIN_ROOT, 'test', 'force-exit-allowlist.json')
const DEFAULT_CONCURRENCY = 2
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_BATCH_TIMEOUT_MS = 10 * 60_000
export const DEFAULT_SHARD_BUDGET_MS = 20 * 60_000
export const DEFAULT_UNSHARDED_BUDGET_MS = 30 * 60_000
const DEFAULT_RETRIES = 0

/**
 * Node `--test-reporter` generator that emits one unique file path per failing test file.
 * Used internally when `--retries > 0` so only failing files are retried sequentially.
 */
export default async function* failedFilesReporter(source) {
  const detailsMode = process.env.DSB_SHARD_REPORT_MODE === 'details'
  const failed = new Set()
  let detailCount = 0
  for await (const event of source) {
    if (event?.type !== 'test:fail') continue
    if (detailsMode) {
      if (detailCount >= 5) continue
      const err = event.data?.details?.error
      const rawMsg = err?.cause?.message || err?.message || err?.failureType || ''
      const firstLine = String(rawMsg).split(/\r?\n/u)[0].trim()
      const name = typeof event.data?.name === 'string' ? event.data.name.trim() : ''
      const summary = name && firstLine ? `${name}: ${firstLine}` : (name || firstLine)
      if (summary && !failed.has(summary)) {
        failed.add(summary)
        detailCount += 1
        yield `${summary}\n`
      }
      continue
    }
    if (typeof event.data?.file === 'string' && event.data.file.length > 0) {
      if (!failed.has(event.data.file)) {
        failed.add(event.data.file)
        yield `${event.data.file}\n`
      }
    }
  }
}

/**
 * Parse a 1-based shard specifier like "1/4".
 * @param {string} raw
 * @returns {{ index: number, total: number }}
 */
export function parseShardSpec(raw) {
  if (typeof raw !== 'string') {
    throw new Error('Missing shard specifier; expected <index>/<total> (for example 1/4)')
  }
  const match = /^\s*(\d+)\s*\/\s*(\d+)\s*$/u.exec(raw)
  if (match === null) {
    throw new Error(`Invalid shard specifier "${raw}"; expected <index>/<total> (for example 1/4)`)
  }
  const index = Number(match[1])
  const total = Number(match[2])
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Invalid shard total "${match[2]}"; must be a positive integer`)
  }
  if (!Number.isSafeInteger(index) || index < 1 || index > total) {
    throw new Error(`Invalid shard index "${match[1]}"; must be between 1 and ${String(total)}`)
  }
  return { index, total }
}

export function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

/**
 * Partition test entries into `total` deterministic, weight-balanced buckets using LPT scheduling.
 * Each entry may be a filename string or `{ file, size }`.
 * @param {Array<string | { file: string, size?: number }>} entries
 * @param {number} total
 * @returns {string[][]}
 */
export function partitionTestFiles(entries, total) {
  if (!Number.isSafeInteger(total) || total < 1) {
    throw new Error(`Invalid shard total ${String(total)}`)
  }
  const normalized = entries.map((entry) => {
    if (typeof entry === 'string') return { file: entry, size: 1 }
    const size = Number.isFinite(entry?.size) && entry.size >= 0 ? entry.size : 1
    return { file: String(entry.file), size }
  })
  normalized.sort((a, b) => (b.size - a.size) || compareAscii(a.file, b.file))

  const buckets = Array.from({ length: total }, () => ({ weight: 0, files: [] }))
  for (const item of normalized) {
    let best = 0
    for (let i = 1; i < buckets.length; i += 1) {
      if (buckets[i].weight < buckets[best].weight) best = i
    }
    buckets[best].files.push(item.file)
    buckets[best].weight += item.size
  }

  return buckets.map(bucket => bucket.files.sort(compareAscii))
}

/**
 * Select the files belonging to 1-based shard `index` of `total`.
 */
export function selectShardFiles(entries, index, total) {
  const { index: validIndex, total: validTotal } = parseShardSpec(`${String(index)}/${String(total)}`)
  return partitionTestFiles(entries, validTotal)[validIndex - 1]
}

export function discoverTopLevelTests(testDir = join(PLUGIN_ROOT, 'test')) {
  const entries = readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => ({
      file: `test/${entry.name}`,
      size: statSync(join(testDir, entry.name)).size,
    }))
  entries.sort((a, b) => compareAscii(a.file, b.file))
  return entries
}

export function readForceExitAllowlist(allowlistPath = ALLOWLIST_PATH) {
  const parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'))
  if (!parsed || !Array.isArray(parsed.files)) {
    throw new Error(`Invalid force-exit allowlist format at ${allowlistPath}`)
  }
  return new Set(parsed.files.map(f => String(f).split('\\').join('/')))
}

export function splitByForceExitAllowlist(files, allowlist, { strict = false } = {}) {
  if (strict) return { clean: [...files], allowlisted: [] }
  const clean = []
  const allowlisted = []
  for (const file of files) {
    if (allowlist.has(file)) allowlisted.push(file)
    else clean.push(file)
  }
  return { clean, allowlisted }
}

export function parseNumericFlag(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return Number.NaN
  return Number(raw)
}

export function parseCliArgs(argv, env = process.env) {
  let shardRaw = env.TEST_SHARD || ''
  let concurrency = DEFAULT_CONCURRENCY
  let timeoutMs = env.TEST_SHARD_TIMEOUT_MS ? parseNumericFlag(env.TEST_SHARD_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
  let retries = env.TEST_SHARD_RETRIES ? parseNumericFlag(env.TEST_SHARD_RETRIES) : DEFAULT_RETRIES
  let strict = false
  let listOnly = false
  const extraArgs = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1))
      break
    }
    if (arg === '--list') {
      listOnly = true
    } else if (arg === '--no-force-exit' || arg === '--strict') {
      strict = true
    } else if (arg === '--shard') {
      shardRaw = argv[++i] ?? ''
    } else if (arg.startsWith('--shard=')) {
      shardRaw = arg.slice('--shard='.length)
    } else if (arg === '--concurrency') {
      concurrency = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--concurrency='.length))
    } else if (arg === '--timeout') {
      timeoutMs = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--timeout='.length))
    } else if (arg === '--retries') {
      retries = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--retries=')) {
      retries = parseNumericFlag(arg.slice('--retries='.length))
    } else {
      throw new Error(`Unknown option: ${arg}`)
    }
  }

  const { index, total } = parseShardSpec(shardRaw)
  if (!Number.isSafeInteger(concurrency) || concurrency < 1) {
    throw new Error(`Invalid concurrency: ${String(concurrency)}`)
  }
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Invalid timeout: ${String(timeoutMs)}`)
  }
  if (!Number.isSafeInteger(retries) || retries < 0) {
    throw new Error(`Invalid retries: ${String(retries)}`)
  }
  return { index, total, concurrency, timeoutMs, retries, strict, listOnly, extraArgs }
}

function normalizePathKey(filePath, cwd) {
  // The child reporter can spell a symlinked working directory by its
  // physical path. Keep full file identity and the original CLI arguments.
  let abs = resolve(cwd, filePath)
  try {
    abs = realpathSync.native(abs)
  } catch {
    // A test can remove its own file. Only an exact path can match then.
  }
  return process.platform === 'win32' ? abs.toLowerCase() : abs
}

function hasReporterArg(args) {
  return args.some(arg => arg === '--test-reporter' || arg.startsWith('--test-reporter='))
}

function readRecordedFailedFiles(reportPath, selected, cwd) {
  if (!existsSync(reportPath)) return { matched: [], unmatched: [] }
  const lines = readFileSync(reportPath, 'utf8')
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  const byKey = new Map(selected.map(file => [normalizePathKey(file, cwd), file]))
  const matchedSet = new Set()
  const unmatched = []
  for (const rawFile of lines) {
    const key = normalizePathKey(rawFile, cwd)
    const canonical = byKey.get(key)
    if (canonical) matchedSet.add(canonical)
    else unmatched.push(rawFile)
  }
  const matched = selected.filter(file => matchedSet.has(file))
  return { matched, unmatched }
}

function escapeWorkflowCommandData(value) {
  return String(value).replace(/%/gu, '%25').replace(/\r/gu, '%0D').replace(/\n/gu, '%0A')
}

function formatFlakeWarning(file, attempt, maxRetries, env = process.env, label = 'run-tests-shard') {
  const msg = `${label}: flaky test passed on retry (attempt ${String(attempt)}/${String(maxRetries)}): ${file}`
  return env.GITHUB_ACTIONS === 'true' ? `::warning::${escapeWorkflowCommandData(msg)}` : `warning: ${msg}`
}

export function formatFailureAnnotation(msg, env = process.env) {
  return env.GITHUB_ACTIONS === 'true' ? `::error::${escapeWorkflowCommandData(msg)}` : msg
}

export function resolveRunBudgetMs(env = process.env, defaultBudgetMs = DEFAULT_SHARD_BUDGET_MS) {
  const raw = env.TEST_RUN_BUDGET_MS || env.TEST_SHARD_BATCH_TIMEOUT_MS
  if (!raw) return defaultBudgetMs
  const parsed = parseNumericFlag(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : defaultBudgetMs
}

export function computeSpawnTimeoutMs(fileCount, timeoutMs, concurrency = null, capMs = DEFAULT_BATCH_TIMEOUT_MS) {
  const safeFiles = Math.max(1, fileCount)
  const effConcurrency = concurrency !== null && concurrency > 0 ? concurrency : 1
  const waves = Math.ceil(safeFiles / effConcurrency)
  const graceMs = Math.min(30_000, Math.max(1_000, Math.ceil(timeoutMs * 0.25)))
  const scaled = timeoutMs * waves + graceMs
  return safeFiles === 1 ? scaled : Math.min(Math.max(capMs, timeoutMs + graceMs), scaled)
}

const TREE_WATCHDOG_SCRIPT = `
const { spawn, spawnSync } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const spec = JSON.parse(process.env.DSB_TREE_RUN_SPEC || '{}');
const childEnv = { ...process.env };
delete childEnv.DSB_TREE_RUN_SPEC;
const child = spawn(spec.command, spec.args, {
  cwd: process.cwd(),
  env: childEnv,
  stdio: 'inherit',
  detached: process.platform !== 'win32',
});
let timedOut = false;
let killTimer = null;
const killTree = (sig) => {
  if (!Number.isInteger(child.pid) || child.pid <= 0) return;
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    return;
  }
  try {
    process.kill(-child.pid, sig);
    return;
  } catch {}
  try { child.kill(sig); } catch {}
};
const writeResult = (data) => {
  try { writeFileSync(spec.statusFile, JSON.stringify(data)); } catch {}
};
const timeoutTimer = setTimeout(() => {
  timedOut = true;
  killTree('SIGTERM');
  killTimer = setTimeout(() => killTree('SIGKILL'), 500);
  killTimer.unref?.();
}, spec.timeoutMs);
const forward = (sig) => { killTree(sig); };
process.on('SIGINT', () => forward('SIGINT'));
process.on('SIGTERM', () => forward('SIGTERM'));
child.on('error', (err) => {
  clearTimeout(timeoutTimer);
  if (killTimer) clearTimeout(killTimer);
  writeResult({ error: { code: err.code || '', message: err.message } });
  process.exit(1);
});
child.on('close', (code, signal) => {
  clearTimeout(timeoutTimer);
  if (killTimer) clearTimeout(killTimer);
  writeResult({ status: code, signal, timedOut });
  process.exit(0);
});
`.trim()

function spawnSyncWithTreeKill(command, args, { cwd, env, stdio = 'inherit', timeout }) {
  if (!Number.isSafeInteger(timeout) || timeout <= 0) {
    return spawnSync(command, args, { cwd, env, stdio })
  }
  const statusDir = mkdtempSync(join(tmpdir(), 'dsb-shard-tree-'))
  const statusFile = join(statusDir, 'status.json')
  try {
    const res = spawnSync(process.execPath, ['-e', TREE_WATCHDOG_SCRIPT], {
      cwd,
      env: {
        ...env,
        DSB_TREE_RUN_SPEC: JSON.stringify({ command, args, timeoutMs: timeout, statusFile }),
      },
      stdio,
      timeout: timeout + 15_000,
    })
    if (existsSync(statusFile)) {
      const parsed = JSON.parse(readFileSync(statusFile, 'utf8'))
      if (parsed.timedOut) {
        return {
          status: null,
          signal: null,
          error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
        }
      }
      if (parsed.error) {
        return {
          status: null,
          signal: null,
          error: Object.assign(new Error(parsed.error.message || 'spawn error'), {
            code: parsed.error.code || undefined,
          }),
        }
      }
      return { status: parsed.status ?? null, signal: parsed.signal ?? null, error: undefined }
    }
    return res
  } finally {
    try { rmSync(statusDir, { recursive: true, force: true }) } catch {}
  }
}

/**
 * Execute a list of test files and, when `retries > 0`, sequentially retry only
 * the files that failed in the initial run.
 */
export function runShardFiles({
  files,
  forceExit = false,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnTimeoutMs = null,
  deadlineMs = null,
  runBudgetMs = null,
  defaultBudgetMs = DEFAULT_SHARD_BUDGET_MS,
  retries = DEFAULT_RETRIES,
  extraArgs = [],
  cwd = PLUGIN_ROOT,
  importModule = './test/harness-resolve.mjs',
  env = process.env,
  log = line => console.error(line),
  label = 'run-tests-shard',
}) {
  if (files.length === 0) return { status: 0, flaked: [], failed: [] }

  const batchCapMs = Number.isSafeInteger(runBudgetMs) && runBudgetMs > 0
    ? runBudgetMs
    : resolveRunBudgetMs(env, defaultBudgetMs)
  const remainingBudgetMs = () => (deadlineMs === null ? null : Math.max(0, deadlineMs - Date.now()))
  const baseInitialTimeoutMs = Number.isSafeInteger(spawnTimeoutMs) && spawnTimeoutMs > 0
    ? spawnTimeoutMs
    : (forceExit ? batchCapMs : computeSpawnTimeoutMs(files.length, timeoutMs, concurrency, batchCapMs))
  const initialRemaining = remainingBudgetMs()
  if (initialRemaining !== null && initialRemaining <= 0) {
    log(formatFailureAnnotation(`${label}: skipped batch because shared run budget was exhausted`, env))
    return { status: 1, flaked: [], failed: [...files] }
  }
  const initialSpawnTimeoutMs = initialRemaining === null
    ? baseInitialTimeoutMs
    : Math.max(1, Math.min(baseInitialTimeoutMs, initialRemaining))

  const baseArgs = []
  if (importModule) baseArgs.push('--import', importModule)
  baseArgs.push('--test')

  let reportDir = null
  let reportPath = null
  try {
    const reporterArgs = []
    if (retries > 0) {
      reportDir = mkdtempSync(join(tmpdir(), 'dsb-shard-report-'))
      reportPath = join(reportDir, 'failed-files.txt')
      if (!hasReporterArg(extraArgs)) {
        reporterArgs.push('--test-reporter=spec', '--test-reporter-destination=stdout')
      }
      reporterArgs.push(`--test-reporter=${import.meta.url}`, `--test-reporter-destination=${reportPath}`)
    }

    const initialArgs = [
      ...baseArgs,
      `--test-timeout=${String(timeoutMs)}`,
    ]
    if (concurrency !== null) initialArgs.push(`--test-concurrency=${String(concurrency)}`)
    if (forceExit) initialArgs.push('--test-force-exit')
    initialArgs.push(...reporterArgs, ...extraArgs, ...files)

    const initialRes = spawnSyncWithTreeKill(process.execPath, initialArgs, {
      cwd,
      env: { ...env, DSB_SHARD_REPORT_MODE: 'files' },
      stdio: 'inherit',
      timeout: initialSpawnTimeoutMs,
    })
    if (initialRes.error) {
      const msg = initialRes.error.code === 'ETIMEDOUT'
        ? `${label}: batch timed out after ${String(initialSpawnTimeoutMs)}ms (possible leaked open handle)`
        : `${label}: failed to spawn node: ${initialRes.error.message}`
      log(formatFailureAnnotation(msg, env))
      return { status: 1, flaked: [], failed: [...files] }
    }
    if (initialRes.signal) {
      log(formatFailureAnnotation(`${label}: terminated by signal ${initialRes.signal}`, env))
      return { status: 1, flaked: [], failed: [...files] }
    }
    const initialStatus = initialRes.status ?? 1
    if (initialStatus === 0 || retries === 0) {
      return { status: initialStatus, flaked: [], failed: initialStatus === 0 ? [] : [...files] }
    }

    const { matched, unmatched } = readRecordedFailedFiles(reportPath, files, cwd)
    if (matched.length === 0 || unmatched.length > 0) {
      log(formatFailureAnnotation(
        `${label}: initial run failed (exit ${String(initialStatus)}) without a complete failing-file list (matched=${String(matched.length)}, unmatched=${String(unmatched.length)}); refusing to retry`,
        env,
      ))
      return { status: initialStatus, flaked: [], failed: [...files] }
    }

    log(
      `${label}: retrying ${String(matched.length)} failing test file(s) sequentially (up to ${String(retries)} retr${retries === 1 ? 'y' : 'ies'} each)`,
    )
    const flaked = []
    const stillFailed = []
    for (let fileIdx = 0; fileIdx < matched.length; fileIdx += 1) {
      const file = matched[fileIdx]
      let passed = false
      let lastFailureSummary = ''
      for (let attempt = 1; attempt <= retries; attempt += 1) {
        const retryRem = remainingBudgetMs()
        if (retryRem !== null && retryRem <= 0) {
          lastFailureSummary = 'shared run budget exhausted before retry'
          break
        }
        const baseRetryTimeoutMs = Number.isSafeInteger(spawnTimeoutMs) && spawnTimeoutMs > 0
          ? spawnTimeoutMs
          : (forceExit ? batchCapMs : computeSpawnTimeoutMs(1, timeoutMs, 1, batchCapMs))
        const attemptTimeoutMs = retryRem === null
          ? baseRetryTimeoutMs
          : Math.max(1, Math.min(baseRetryTimeoutMs, retryRem))

        log(`${label}: retry ${String(attempt)}/${String(retries)} — ${file}`)
        const retryDetailsPath = join(reportDir, `retry-details-${String(fileIdx)}-${String(attempt)}.txt`)
        const retryReporterArgs = []
        if (!hasReporterArg(extraArgs)) {
          retryReporterArgs.push('--test-reporter=spec', '--test-reporter-destination=stdout')
        }
        retryReporterArgs.push(`--test-reporter=${import.meta.url}`, `--test-reporter-destination=${retryDetailsPath}`)
        const retryArgs = [
          ...baseArgs,
          '--test-concurrency=1',
          `--test-timeout=${String(timeoutMs)}`,
        ]
        if (forceExit) retryArgs.push('--test-force-exit')
        retryArgs.push(...retryReporterArgs, ...extraArgs, file)
        const retryRes = spawnSyncWithTreeKill(process.execPath, retryArgs, {
          cwd,
          env: { ...env, DSB_SHARD_REPORT_MODE: 'details' },
          stdio: 'inherit',
          timeout: attemptTimeoutMs,
        })
        if (!retryRes.error && !retryRes.signal && retryRes.status === 0) {
          passed = true
          flaked.push(file)
          log(formatFlakeWarning(file, attempt, retries, env, label))
          break
        }
        if (existsSync(retryDetailsPath)) {
          const lines = readFileSync(retryDetailsPath, 'utf8')
            .split(/\r?\n/u)
            .map(line => line.trim())
            .filter(Boolean)
          if (lines.length > 0) {
            lastFailureSummary = lines.join(' | ').slice(0, 500)
          }
        }
        if (!lastFailureSummary && retryRes.error) {
          lastFailureSummary = retryRes.error.code === 'ETIMEDOUT'
            ? `timed out after ${String(attemptTimeoutMs)}ms (possible leaked open handle)`
            : `spawn error: ${retryRes.error.message}`
        } else if (!lastFailureSummary && retryRes.signal) {
          lastFailureSummary = `terminated by signal ${retryRes.signal}`
        }
      }
      if (!passed) {
        stillFailed.push(file)
        const detailSuffix = lastFailureSummary ? ` — ${lastFailureSummary}` : ''
        log(formatFailureAnnotation(`${label}: persistent failure after ${String(retries)} retr${retries === 1 ? 'y' : 'ies'}: ${file}${detailSuffix}`, env))
      }
    }

    if (stillFailed.length > 0) {
      return { status: 1, flaked, failed: stillFailed }
    }
    return { status: 0, flaked, failed: [] }
  } finally {
    if (reportDir) {
      try { rmSync(reportDir, { recursive: true, force: true }) } catch {}
    }
  }
}

export function runScopedTestBatches({
  clean,
  allowlisted,
  concurrency = null,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  spawnTimeoutMs = null,
  runBudgetMs = null,
  defaultBudgetMs = DEFAULT_SHARD_BUDGET_MS,
  retries = DEFAULT_RETRIES,
  extraArgs = [],
  cwd = PLUGIN_ROOT,
  importModule = './test/harness-resolve.mjs',
  env = process.env,
  log = line => console.error(line),
  label = 'run-tests-shard',
}) {
  const effectiveBudgetMs = Number.isSafeInteger(runBudgetMs) && runBudgetMs > 0
    ? runBudgetMs
    : (Number.isSafeInteger(spawnTimeoutMs) && spawnTimeoutMs > 0
      ? null
      : resolveRunBudgetMs(env, defaultBudgetMs))
  const now = Date.now()
  const runDeadlineMs = effectiveBudgetMs === null ? null : now + effectiveBudgetMs
  let cleanDeadlineMs = runDeadlineMs
  if (effectiveBudgetMs !== null && clean.length > 0 && allowlisted.length > 0) {
    const allowlistedReserveMs = Math.min(
      Math.floor(effectiveBudgetMs * 0.3),
      Math.max(timeoutMs + 30_000, allowlisted.length * 120_000),
    )
    cleanDeadlineMs = now + Math.max(1_000, effectiveBudgetMs - allowlistedReserveMs)
  }

  let exitCode = 0
  if (clean.length > 0) {
    log(`${label}: running ${String(clean.length)} test file(s) without --test-force-exit`)
    const outcome = runShardFiles({
      files: clean,
      forceExit: false,
      concurrency,
      timeoutMs,
      spawnTimeoutMs,
      deadlineMs: cleanDeadlineMs,
      runBudgetMs: effectiveBudgetMs,
      defaultBudgetMs,
      retries,
      extraArgs,
      cwd,
      importModule,
      env,
      log,
      label,
    })
    if (outcome.status !== 0 && exitCode === 0) exitCode = outcome.status
  }

  if (allowlisted.length > 0) {
    log(`${label}: running ${String(allowlisted.length)} allowlisted legacy test file(s) with --test-force-exit`)
    const outcome = runShardFiles({
      files: allowlisted,
      forceExit: true,
      concurrency,
      timeoutMs,
      spawnTimeoutMs,
      deadlineMs: runDeadlineMs,
      runBudgetMs: effectiveBudgetMs,
      defaultBudgetMs,
      retries,
      extraArgs,
      cwd,
      importModule,
      env,
      log,
      label,
    })
    if (outcome.status !== 0 && exitCode === 0) exitCode = outcome.status
  }

  return exitCode
}

export function isEntrypoint(argvPath, moduleUrl) {
  if (!argvPath) return false
  const a = resolve(argvPath)
  const b = fileURLToPath(moduleUrl)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`run-tests-shard: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  const allTests = discoverTopLevelTests()
  if (allTests.length === 0) {
    console.error('run-tests-shard: no top-level test files found')
    process.exit(1)
  }
  const selected = selectShardFiles(allTests, opts.index, opts.total)
  if (opts.listOnly) {
    for (const file of selected) process.stdout.write(`${file}\n`)
    return
  }

  console.error(
    `run-tests-shard: shard ${String(opts.index)}/${String(opts.total)} — running ${String(selected.length)}/${String(allTests.length)} test files (concurrency=${String(opts.concurrency)}, timeout=${String(opts.timeoutMs)}ms, retries=${String(opts.retries)})`,
  )
  if (selected.length === 0) {
    console.error(
      `run-tests-shard: warning: shard ${String(opts.index)}/${String(opts.total)} selected 0 test files; nothing to run`,
    )
    return
  }

  const allowlist = readForceExitAllowlist()
  const { clean, allowlisted } = splitByForceExitAllowlist(selected, allowlist, { strict: opts.strict })

  const exitCode = runScopedTestBatches({
    clean,
    allowlisted,
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    extraArgs: opts.extraArgs,
    label: 'run-tests-shard',
  })
  process.exit(exitCode)
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2))
}
