// Test runner for desktop app unit tests with scoped --test-force-exit.
// Non-allowlisted test files run without --test-force-exit so leaked handles fail CI.
// Usage: node scripts/run-tests.mjs [--no-force-exit] [--timeout <ms>] [--concurrency <n>] [--list] [files...] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeDefaultTestConcurrency,
  hasTestConcurrencyArg,
  parseEnvConcurrency,
} from '../../scripts/run-node-tests.mjs'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ALLOWLIST_PATH = join(APP_ROOT, 'test', 'force-exit-allowlist.json')
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_RUN_BUDGET_MS = 10 * 60_000

const NODE_VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-rerun-failures',
  '--test-global-setup',
  '--test-concurrency',
  '--test-timeout',
  '--test-shard',
  '--concurrency',
  '--timeout',
  '--import',
  '--require',
  '-r',
  '--conditions',
  '-C',
  '--loader',
  '--experimental-loader',
  '--env-file',
  '--env-file-if-exists',
])

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function normalizeTestPath(file, root = APP_ROOT) {
  const abs = resolve(root, file)
  const rel = relative(root, abs)
  if (isAbsolute(rel) || rel.startsWith('..')) return abs
  return rel.split('\\').join('/')
}

export function readForceExitAllowlist(allowlistPath = ALLOWLIST_PATH) {
  const parsed = JSON.parse(readFileSync(allowlistPath, 'utf8'))
  if (!parsed || !Array.isArray(parsed.files)) {
    throw new Error(`Invalid force-exit allowlist format at ${allowlistPath}`)
  }
  return new Set(parsed.files.map(f => String(f).split('\\').join('/')))
}

export function discoverAppTests(testDir = join(APP_ROOT, 'test')) {
  return readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => `test/${entry.name}`)
    .sort(compareAscii)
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

function parseNumericFlag(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') return Number.NaN
  return Number(raw)
}

function escapeWorkflowCommandData(value) {
  return String(value).replace(/%/gu, '%25').replace(/\r/gu, '%0D').replace(/\n/gu, '%0A')
}

export function formatFailureAnnotation(msg, env = process.env) {
  return env.GITHUB_ACTIONS === 'true' ? `::error::${escapeWorkflowCommandData(msg)}` : msg
}

export function computeSpawnTimeoutMs(fileCount, timeoutMs, concurrency = null, capMs = DEFAULT_RUN_BUDGET_MS) {
  const safeFiles = Math.max(1, fileCount)
  const effConcurrency = concurrency !== null && concurrency > 0 ? concurrency : 1
  const waves = Math.ceil(safeFiles / effConcurrency)
  const graceMs = Math.min(30_000, Math.max(1_000, Math.ceil(timeoutMs * 0.25)))
  const scaled = timeoutMs * waves + graceMs
  return safeFiles === 1 ? scaled : Math.min(Math.max(capMs, timeoutMs + graceMs), scaled)
}

export function expandExplicitFiles(patterns, root = APP_ROOT) {
  const expanded = []
  const seen = new Set()
  const add = (file) => {
    const normalized = normalizeTestPath(file, root)
    if (!seen.has(normalized)) {
      seen.add(normalized)
      expanded.push(normalized)
    }
  }

  for (const raw of patterns) {
    if (/[*?[\]{}]/u.test(raw)) {
      const matches = globSync(raw, { cwd: root })
        .filter((entry) => {
          const abs = resolve(root, entry)
          return existsSync(abs) && statSync(abs).isFile()
        })
        .map(entry => normalizeTestPath(entry, root))
        .sort(compareAscii)
      if (matches.length > 0) {
        for (const match of matches) add(match)
        continue
      }
    }
    const abs = resolve(root, raw)
    if (existsSync(abs) && statSync(abs).isDirectory()) {
      for (const entry of readdirSync(abs, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.test.mjs')) {
          add(join(abs, entry.name))
        }
      }
      continue
    }
    add(raw)
  }
  return expanded
}

export function parseCliArgs(argv) {
  let strict = false
  let timeoutMs = DEFAULT_TIMEOUT_MS
  let concurrency = null
  let listOnly = false
  const explicitFiles = []
  const extraArgs = []
  let afterDoubleDash = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && (arg === '--no-force-exit' || arg === '--strict')) {
      strict = true
    } else if (!afterDoubleDash && arg === '--list') {
      listOnly = true
    } else if (!afterDoubleDash && (arg === '--timeout' || arg === '--test-timeout')) {
      timeoutMs = parseNumericFlag(argv[++i])
    } else if (!afterDoubleDash && arg.startsWith('--timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--timeout='.length))
    } else if (!afterDoubleDash && arg.startsWith('--test-timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--test-timeout='.length))
    } else if (!afterDoubleDash && (arg === '--concurrency' || arg === '--test-concurrency')) {
      concurrency = parseNumericFlag(argv[++i])
    } else if (!afterDoubleDash && arg.startsWith('--concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--concurrency='.length))
    } else if (!afterDoubleDash && arg.startsWith('--test-concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--test-concurrency='.length))
    } else if (NODE_VALUE_FLAGS.has(arg)) {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      extraArgs.push(arg, value)
    } else if (arg.startsWith('-')) {
      extraArgs.push(arg)
    } else {
      explicitFiles.push(normalizeTestPath(arg))
    }
  }

  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Invalid timeout: ${String(timeoutMs)}`)
  }
  if (concurrency !== null && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    throw new Error(`Invalid concurrency: ${String(concurrency)}`)
  }
  return { strict, timeoutMs, concurrency, listOnly, explicitFiles, extraArgs }
}

function resolveRunBudgetMs(env = process.env, defaultBudgetMs = DEFAULT_RUN_BUDGET_MS) {
  const raw = env.APP_TEST_BATCH_TIMEOUT_MS || env.TEST_RUN_BUDGET_MS || env.TEST_SHARD_BATCH_TIMEOUT_MS
  if (!raw) return defaultBudgetMs
  const parsed = parseNumericFlag(raw)
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : defaultBudgetMs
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
  const statusDir = mkdtempSync(join(tmpdir(), 'dsb-app-tree-'))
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

function runBatch(files, {
  forceExit,
  timeoutMs,
  concurrency,
  extraArgs,
  spawnTimeoutMs = null,
  deadlineMs = null,
  runBudgetMs = null,
  cwd = APP_ROOT,
  importModule = './test/reset-env.mjs',
  env = process.env,
  log = line => console.error(line),
  label = 'app/scripts/run-tests.mjs',
}) {
  const batchCapMs = Number.isSafeInteger(runBudgetMs) && runBudgetMs > 0
    ? runBudgetMs
    : resolveRunBudgetMs(env)
  const baseTimeoutMs = Number.isSafeInteger(spawnTimeoutMs) && spawnTimeoutMs > 0
    ? spawnTimeoutMs
    : (forceExit ? batchCapMs : computeSpawnTimeoutMs(files.length, timeoutMs, concurrency, batchCapMs))
  const remaining = deadlineMs === null ? null : Math.max(0, deadlineMs - Date.now())
  if (remaining !== null && remaining <= 0) {
    log(formatFailureAnnotation(`${label}: skipped batch because shared run budget was exhausted`, env))
    return 1
  }
  const effectiveTimeoutMs = remaining === null
    ? baseTimeoutMs
    : Math.max(1, Math.min(baseTimeoutMs, remaining))

  const nodeArgs = []
  if (importModule) nodeArgs.push('--import', importModule)
  nodeArgs.push('--test', `--test-timeout=${String(timeoutMs)}`)
  if (concurrency !== null) nodeArgs.push(`--test-concurrency=${String(concurrency)}`)
  if (forceExit) nodeArgs.push('--test-force-exit')
  nodeArgs.push(...extraArgs, ...files)

  const res = spawnSyncWithTreeKill(process.execPath, nodeArgs, {
    cwd,
    env,
    stdio: 'inherit',
    timeout: effectiveTimeoutMs,
  })
  if (res.error) {
    const msg = res.error.code === 'ETIMEDOUT'
      ? `${label}: batch timed out after ${String(effectiveTimeoutMs)}ms (possible leaked open handle)`
      : `${label}: failed to spawn node: ${res.error.message}`
    log(formatFailureAnnotation(msg, env))
    return 1
  }
  if (res.signal) {
    log(formatFailureAnnotation(`${label}: terminated by signal ${res.signal}`, env))
    return 1
  }
  return res.status ?? 1
}

export function runAppBatches({
  clean,
  allowlisted,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  concurrency = null,
  extraArgs = [],
  spawnTimeoutMs = null,
  runBudgetMs = null,
  cwd = APP_ROOT,
  importModule = './test/reset-env.mjs',
  env = process.env,
  log = line => console.error(line),
  label = 'app/scripts/run-tests.mjs',
}) {
  const effectiveBudgetMs = Number.isSafeInteger(runBudgetMs) && runBudgetMs > 0
    ? runBudgetMs
    : (Number.isSafeInteger(spawnTimeoutMs) && spawnTimeoutMs > 0 ? null : resolveRunBudgetMs(env))
  const now = Date.now()
  const runDeadlineMs = effectiveBudgetMs === null ? null : now + effectiveBudgetMs
  let cleanDeadlineMs = runDeadlineMs
  if (effectiveBudgetMs !== null && clean.length > 0 && allowlisted.length > 0) {
    const allowlistedReserveMs = Math.min(
      Math.floor(effectiveBudgetMs * 0.3),
      Math.max(timeoutMs + 30_000, allowlisted.length * 60_000),
    )
    cleanDeadlineMs = now + Math.max(1_000, effectiveBudgetMs - allowlistedReserveMs)
  }

  let exitCode = 0
  if (clean.length > 0) {
    log(`${label}: running ${String(clean.length)} test file(s) without --test-force-exit`)
    const status = runBatch(clean, {
      forceExit: false,
      timeoutMs,
      concurrency,
      extraArgs,
      spawnTimeoutMs,
      deadlineMs: cleanDeadlineMs,
      runBudgetMs: effectiveBudgetMs,
      cwd,
      importModule,
      env,
      log,
      label,
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

  if (allowlisted.length > 0) {
    log(`${label}: running ${String(allowlisted.length)} allowlisted legacy test file(s) with --test-force-exit`)
    const status = runBatch(allowlisted, {
      forceExit: true,
      timeoutMs,
      concurrency,
      extraArgs,
      spawnTimeoutMs,
      deadlineMs: runDeadlineMs,
      runBudgetMs: effectiveBudgetMs,
      cwd,
      importModule,
      env,
      log,
      label,
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

  return exitCode
}

export function resolveDefaultConcurrency(opts, env = process.env, system) {
  if (opts.concurrency !== null) return opts.concurrency
  if (hasTestConcurrencyArg(opts.extraArgs ?? [])) return null
  return parseEnvConcurrency(env) ?? computeDefaultTestConcurrency(system)
}

function main(argv) {
  let opts
  let concurrency
  try {
    opts = parseCliArgs(argv)
    concurrency = resolveDefaultConcurrency(opts)
  } catch (err) {
    console.error(`app/scripts/run-tests.mjs: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  const selected = opts.explicitFiles.length > 0
    ? expandExplicitFiles(opts.explicitFiles, APP_ROOT)
    : discoverAppTests()
  if (selected.length === 0) {
    console.error('app/scripts/run-tests.mjs: no test files found')
    process.exit(1)
  }

  const allowlist = readForceExitAllowlist()
  const { clean, allowlisted } = splitByForceExitAllowlist(selected, allowlist, { strict: opts.strict })

  if (opts.listOnly) {
    for (const file of clean) process.stdout.write(`clean ${file}\n`)
    for (const file of allowlisted) process.stdout.write(`force-exit ${file}\n`)
    return
  }

  const exitCode = runAppBatches({
    clean,
    allowlisted,
    timeoutMs: opts.timeoutMs,
    concurrency,
    extraArgs: opts.extraArgs,
  })
  process.exit(exitCode)
}

function isEntrypoint(argvPath, moduleUrl) {
  if (!argvPath) return false
  const a = resolve(argvPath)
  const b = fileURLToPath(moduleUrl)
  return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2))
}
