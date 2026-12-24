// Test runner for desktop app unit tests with scoped --test-force-exit.
// Non-allowlisted test files run without --test-force-exit so leaked handles fail CI.
// Usage: node scripts/run-tests.mjs [--no-force-exit] [--timeout <ms>] [--concurrency <n>] [--list] [files...] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
export const ALLOWLIST_PATH = join(APP_ROOT, 'test', 'force-exit-allowlist.json')
const DEFAULT_TIMEOUT_MS = 120_000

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

export function parseCliArgs(argv) {
  let strict = false
  let timeoutMs = DEFAULT_TIMEOUT_MS
  let concurrency = null
  let listOnly = false
  const explicitFiles = []
  const extraArgs = []

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--') {
      extraArgs.push(...argv.slice(i + 1))
      break
    }
    if (arg === '--no-force-exit' || arg === '--strict') {
      strict = true
    } else if (arg === '--list') {
      listOnly = true
    } else if (arg === '--timeout' || arg === '--test-timeout') {
      timeoutMs = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--timeout='.length))
    } else if (arg.startsWith('--test-timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--test-timeout='.length))
    } else if (arg === '--concurrency' || arg === '--test-concurrency') {
      concurrency = parseNumericFlag(argv[++i])
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--concurrency='.length))
    } else if (arg.startsWith('--test-concurrency=')) {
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

function runBatch(files, { forceExit, timeoutMs, concurrency, extraArgs }) {
  const nodeArgs = [
    '--import', './test/reset-env.mjs',
    '--test',
    `--test-timeout=${String(timeoutMs)}`,
  ]
  if (concurrency !== null) nodeArgs.push(`--test-concurrency=${String(concurrency)}`)
  if (forceExit) nodeArgs.push('--test-force-exit')
  nodeArgs.push(...extraArgs, ...files)

  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: APP_ROOT,
    stdio: 'inherit',
  })
  if (res.error) {
    console.error(`app/scripts/run-tests.mjs: failed to spawn node: ${res.error.message}`)
    return 1
  }
  if (res.signal) {
    console.error(`app/scripts/run-tests.mjs: terminated by signal ${res.signal}`)
    return 1
  }
  return res.status ?? 1
}

function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`app/scripts/run-tests.mjs: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  const selected = opts.explicitFiles.length > 0 ? opts.explicitFiles : discoverAppTests()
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

  let exitCode = 0
  if (clean.length > 0) {
    console.error(`app/scripts/run-tests.mjs: running ${String(clean.length)} test file(s) without --test-force-exit`)
    const status = runBatch(clean, {
      forceExit: false,
      timeoutMs: opts.timeoutMs,
      concurrency: opts.concurrency,
      extraArgs: opts.extraArgs,
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

  if (allowlisted.length > 0) {
    console.error(`app/scripts/run-tests.mjs: running ${String(allowlisted.length)} allowlisted legacy test file(s) with --test-force-exit`)
    const status = runBatch(allowlisted, {
      forceExit: true,
      timeoutMs: opts.timeoutMs,
      concurrency: opts.concurrency,
      extraArgs: opts.extraArgs,
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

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
