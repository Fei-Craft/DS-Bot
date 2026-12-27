// Test runner for desktop app unit tests with scoped --test-force-exit and serialized browser suites.
// Non-allowlisted test files run without --test-force-exit so leaked handles fail CI.
// Chromium/Vite browser suites are separated and serialized (`--test-concurrency=1`) so launching
// multiple headless browsers and Vite builds concurrently does not starve runners.
// Default node flags: --import ./test/reset-env.mjs --test --test-timeout=120000
// Usage: node scripts/run-tests.mjs [--unit-only | --browser-only] [--no-force-exit] [--timeout <ms>] [--concurrency <n>] [--list] [files...] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { existsSync, globSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeDefaultTestConcurrency,
  hasTestConcurrencyArg,
  isCliEntrypoint,
  parseEnvConcurrency,
} from '../../scripts/run-node-tests.mjs'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const TEST_DIR = join(APP_ROOT, 'test')
const TEST_BROWSER_HELPER = join(TEST_DIR, 'helpers', 'test-browser.mjs')
export const ALLOWLIST_PATH = join(TEST_DIR, 'force-exit-allowlist.json')
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_RUN_BUDGET_MS = 10 * 60_000

const TEST_VALUE_FLAGS = new Set([
  '--experimental-test-isolation',
  '--experimental-test-tag-filter',
  '--test-concurrency',
  '--test-coverage-branches',
  '--test-coverage-exclude',
  '--test-coverage-functions',
  '--test-coverage-include',
  '--test-coverage-lines',
  '--test-global-setup',
  '--test-isolation',
  '--test-name-pattern',
  '--test-random-seed',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-rerun-failures',
  '--test-shard',
  '--test-skip-pattern',
  '--test-tag-filter',
  '--test-timeout',
])

const NODE_VALUE_FLAGS = new Set([
  ...TEST_VALUE_FLAGS,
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

const normalizeFlag = flag => (flag.startsWith('--') ? `--${flag.slice(2).replaceAll('_', '-')}` : flag)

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

export function discoverAppTests(testDir = TEST_DIR) {
  return readdirSync(testDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.mjs'))
    .map(entry => `test/${entry.name}`)
    .sort(compareAscii)
}

function importsTestBrowser(filePath, testDir = TEST_DIR, helperPath = TEST_BROWSER_HELPER, seen = new Set()) {
  if (seen.has(filePath)) return false
  seen.add(filePath)
  let source
  try { source = readFileSync(filePath, 'utf8') } catch { return false }
  const dir = dirname(filePath)
  const re = /\b(?:import|export)\b[^'"]*?from\s*['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)|\bimport\s*['"](\.[^'"]+)['"]/gu
  for (const match of source.matchAll(re)) {
    const spec = match[1] || match[2] || match[3]
    const target = resolve(dir, spec)
    if (target === helperPath) return true
    if (target.startsWith(`${testDir}${sep}`) && importsTestBrowser(target, testDir, helperPath, seen)) return true
  }
  return false
}

export function classifyTestFiles(testDir = TEST_DIR, helperPath = join(testDir, 'helpers', 'test-browser.mjs')) {
  const resolvedTestDir = resolve(testDir)
  const resolvedHelperPath = resolve(helperPath)
  const allFiles = readdirSync(resolvedTestDir)
    .filter(name => name.endsWith('.test.mjs'))
    .sort()
  const unitFiles = []
  const browserFiles = []
  for (const name of allFiles) {
    const rel = `test/${name}`
    const isBrowserSuite = name !== 'test-browser.test.mjs' && importsTestBrowser(join(resolvedTestDir, name), resolvedTestDir, resolvedHelperPath)
    if (isBrowserSuite) browserFiles.push(rel)
    else unitFiles.push(rel)
  }
  return { unitFiles, browserFiles }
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

function validateSharedBatchFlags(extraArgs, { browserOnly, unitOnly, explicitFiles }) {
  if (browserOnly && unitOnly) {
    throw new Error('Cannot pass both --browser-only and --unit-only')
  }
  if ((browserOnly || unitOnly) && explicitFiles.length > 0) {
    throw new Error(`Unsupported argument "${explicitFiles[0]}".\nUsage: node scripts/run-tests.mjs [--unit-only | --browser-only] [--test-* flags]\nRun a single file directly with: node --import ./test/reset-env.mjs --test <file>`)
  }
  if (browserOnly || unitOnly || explicitFiles.length > 0) return

  let hasFileReporterDest = false
  let hasRerunFailures = false
  let hasCoverage = false
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]
    const eqIdx = arg.indexOf('=')
    const flagName = normalizeFlag(eqIdx === -1 ? arg : arg.slice(0, eqIdx))
    if (flagName === '--test-rerun-failures') hasRerunFailures = true
    if (flagName === '--experimental-test-coverage' || flagName.startsWith('--test-coverage-')) hasCoverage = true
    if (eqIdx === -1 && NODE_VALUE_FLAGS.has(flagName)) {
      const value = extraArgs[i + 1]
      if (flagName === '--test-reporter-destination' && value !== 'stdout' && value !== 'stderr') {
        hasFileReporterDest = true
      }
      i += 1
    } else if (eqIdx !== -1 && flagName === '--test-reporter-destination') {
      const value = arg.slice(eqIdx + 1)
      if (value !== 'stdout' && value !== 'stderr') hasFileReporterDest = true
    }
  }
  if (hasFileReporterDest) {
    throw new Error('Cannot share a file --test-reporter-destination across both unit and browser batches; pass --unit-only or --browser-only with separate output files')
  }
  if (hasRerunFailures) {
    throw new Error('Cannot share --test-rerun-failures across both unit and browser batches; pass --unit-only or --browser-only with separate state files')
  }
  if (hasCoverage) {
    throw new Error('Cannot combine --experimental-test-coverage / --test-coverage-* across both unit and browser batches; pass --unit-only or --browser-only')
  }
}

export function parseRunTestsArgs(rawArgs) {
  let browserOnly = false
  let unitOnly = false
  const passThroughArgs = []
  let hasFileReporterDest = false
  let hasRerunFailures = false
  let hasCoverage = false
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i]
    if (arg === '--browser-only') {
      browserOnly = true
      continue
    }
    if (arg === '--unit-only') {
      unitOnly = true
      continue
    }
    const eqIdx = arg.indexOf('=')
    const flagName = normalizeFlag(eqIdx === -1 ? arg : arg.slice(0, eqIdx))
    const isAllowedTestFlag = flagName.startsWith('--test-') || flagName.startsWith('--experimental-test-')
    if (arg === '--' || !isAllowedTestFlag) {
      throw new Error(`Unsupported argument "${arg}".\nUsage: node scripts/run-tests.mjs [--unit-only | --browser-only] [--test-* flags]\nRun a single file directly with: node --import ./test/reset-env.mjs --test <file>`)
    }
    if (flagName === '--test-rerun-failures') hasRerunFailures = true
    if (flagName === '--experimental-test-coverage' || flagName.startsWith('--test-coverage-')) hasCoverage = true
    if (eqIdx === -1 && TEST_VALUE_FLAGS.has(flagName)) {
      if (i + 1 >= rawArgs.length) {
        throw new Error(`Option "${arg}" requires a value`)
      }
      const value = rawArgs[i + 1]
      if (flagName === '--test-reporter-destination' && value !== 'stdout' && value !== 'stderr') {
        hasFileReporterDest = true
      }
      passThroughArgs.push(arg, value)
      i += 1
      continue
    }
    if (eqIdx !== -1 && flagName === '--test-reporter-destination') {
      const value = arg.slice(eqIdx + 1)
      if (value !== 'stdout' && value !== 'stderr') hasFileReporterDest = true
    }
    passThroughArgs.push(arg)
  }
  if (browserOnly && unitOnly) {
    throw new Error('Cannot pass both --browser-only and --unit-only')
  }
  if (hasFileReporterDest && !browserOnly && !unitOnly) {
    throw new Error('Cannot share a file --test-reporter-destination across both unit and browser batches; pass --unit-only or --browser-only with separate output files')
  }
  if (hasRerunFailures && !browserOnly && !unitOnly) {
    throw new Error('Cannot share --test-rerun-failures across both unit and browser batches; pass --unit-only or --browser-only with separate state files')
  }
  if (hasCoverage && !browserOnly && !unitOnly) {
    throw new Error('Cannot combine --experimental-test-coverage / --test-coverage-* across both unit and browser batches; pass --unit-only or --browser-only')
  }
  return { browserOnly, unitOnly, passThroughArgs }
}

export function buildBrowserBatchArgs(passThroughArgs, browserOnly = false) {
  if (browserOnly && hasTestConcurrencyArg(passThroughArgs)) {
    return passThroughArgs
  }
  const stripped = []
  for (let i = 0; i < passThroughArgs.length; i += 1) {
    const arg = passThroughArgs[i]
    const eqIdx = arg.indexOf('=')
    const flagName = normalizeFlag(eqIdx === -1 ? arg : arg.slice(0, eqIdx))
    if (flagName === '--test-concurrency') {
      if (eqIdx === -1 && i + 1 < passThroughArgs.length) i += 1
      continue
    }
    stripped.push(arg)
    if (eqIdx === -1 && TEST_VALUE_FLAGS.has(flagName) && i + 1 < passThroughArgs.length) {
      stripped.push(passThroughArgs[i + 1])
      i += 1
    }
  }
  return ['--test-concurrency=1', ...stripped]
}

export function parseCliArgs(argv) {
  let strict = false
  let browserOnly = false
  let unitOnly = false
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
    const eqIdx = arg.indexOf('=')
    const normalizedFlag = normalizeFlag(eqIdx === -1 ? arg : arg.slice(0, eqIdx))

    if (!afterDoubleDash && (arg === '--no-force-exit' || arg === '--strict')) {
      strict = true
    } else if (!afterDoubleDash && arg === '--browser-only') {
      browserOnly = true
    } else if (!afterDoubleDash && arg === '--unit-only') {
      unitOnly = true
    } else if (!afterDoubleDash && arg === '--list') {
      listOnly = true
    } else if (!afterDoubleDash && (arg === '--timeout' || normalizedFlag === '--test-timeout') && eqIdx === -1) {
      timeoutMs = parseNumericFlag(argv[++i])
    } else if (!afterDoubleDash && arg.startsWith('--timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--timeout='.length))
    } else if (!afterDoubleDash && normalizedFlag === '--test-timeout' && eqIdx !== -1) {
      timeoutMs = parseNumericFlag(arg.slice(eqIdx + 1))
    } else if (!afterDoubleDash && (arg === '--concurrency' || normalizedFlag === '--test-concurrency') && eqIdx === -1) {
      concurrency = parseNumericFlag(argv[++i])
    } else if (!afterDoubleDash && arg.startsWith('--concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--concurrency='.length))
    } else if (!afterDoubleDash && normalizedFlag === '--test-concurrency' && eqIdx !== -1) {
      concurrency = parseNumericFlag(arg.slice(eqIdx + 1))
    } else if (eqIdx === -1 && NODE_VALUE_FLAGS.has(normalizedFlag)) {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}: option "${arg}" requires a value`)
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
  validateSharedBatchFlags(extraArgs, { browserOnly, unitOnly, explicitFiles })
  return { strict, browserOnly, unitOnly, timeoutMs, concurrency, listOnly, explicitFiles, extraArgs }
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
  deadlineMs = null,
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
  const runDeadlineMs = deadlineMs !== null
    ? deadlineMs
    : (effectiveBudgetMs === null ? null : now + effectiveBudgetMs)
  let cleanDeadlineMs = runDeadlineMs
  const remainingBudgetMs = runDeadlineMs === null ? null : Math.max(0, runDeadlineMs - now)
  if (remainingBudgetMs !== null && clean.length > 0 && allowlisted.length > 0) {
    const allowlistedReserveMs = Math.min(
      Math.floor(remainingBudgetMs * 0.3),
      Math.max(timeoutMs + 30_000, allowlisted.length * 60_000),
    )
    cleanDeadlineMs = now + Math.max(1_000, remainingBudgetMs - allowlistedReserveMs)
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

  const allowlist = readForceExitAllowlist()

  if (opts.explicitFiles.length > 0) {
    const selected = expandExplicitFiles(opts.explicitFiles, APP_ROOT)
    if (selected.length === 0) {
      console.error('app/scripts/run-tests.mjs: no test files found')
      process.exit(1)
    }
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

  const { unitFiles, browserFiles } = classifyTestFiles()
  const runUnits = !opts.browserOnly && unitFiles.length > 0
  const runBrowsers = !opts.unitOnly && browserFiles.length > 0

  if (!runUnits && !runBrowsers) {
    console.error('app/scripts/run-tests.mjs: no test files found')
    process.exit(1)
  }

  if (opts.listOnly) {
    const selected = [
      ...(runUnits ? unitFiles : []),
      ...(runBrowsers ? browserFiles : []),
    ]
    const { clean, allowlisted } = splitByForceExitAllowlist(selected, allowlist, { strict: opts.strict })
    for (const file of clean) process.stdout.write(`clean ${file}\n`)
    for (const file of allowlisted) process.stdout.write(`force-exit ${file}\n`)
    return
  }

  const totalBudgetMs = resolveRunBudgetMs()
  const sharedDeadlineMs = Date.now() + totalBudgetMs
  let exitCode = 0

  if (runUnits) {
    const { clean, allowlisted } = splitByForceExitAllowlist(unitFiles, allowlist, { strict: opts.strict })
    const status = runAppBatches({
      clean,
      allowlisted,
      timeoutMs: opts.timeoutMs,
      concurrency,
      extraArgs: opts.extraArgs,
      runBudgetMs: totalBudgetMs,
      deadlineMs: sharedDeadlineMs,
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

  if (runBrowsers) {
    const { clean, allowlisted } = splitByForceExitAllowlist(browserFiles, allowlist, { strict: opts.strict })
    const browserExplicitConcurrency = opts.browserOnly && opts.concurrency !== null ? opts.concurrency : null
    const browserExtraArgs = browserExplicitConcurrency !== null
      ? opts.extraArgs
      : buildBrowserBatchArgs(opts.extraArgs, opts.browserOnly)
    const status = runAppBatches({
      clean,
      allowlisted,
      timeoutMs: opts.timeoutMs,
      concurrency: browserExplicitConcurrency,
      extraArgs: browserExtraArgs,
      runBudgetMs: totalBudgetMs,
      deadlineMs: sharedDeadlineMs,
      label: 'app/scripts/run-tests.mjs (browser)',
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

  process.exit(exitCode)
}

if (isCliEntrypoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2))
}
