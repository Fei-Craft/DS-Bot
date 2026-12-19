// Test runner for ds-bot unit and browser suites with scoped --test-force-exit.
// Non-allowlisted test files run without --test-force-exit so leaked handles fail CI.
// Usage: node scripts/run-tests.mjs [--dir test|test/browser] [--shard <i/n> | --test-shard=<i/n>] [--concurrency <n>] [--timeout <ms>] [--no-force-exit] [--list] [files...] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  ALLOWLIST_PATH,
  parseShardSpec,
  readForceExitAllowlist,
  selectShardFiles,
  splitByForceExitAllowlist,
} from './run-tests-shard.mjs'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_TIMEOUT_MS = 120_000

export { ALLOWLIST_PATH, readForceExitAllowlist, splitByForceExitAllowlist }

function compareAscii(a, b) {
  return a < b ? -1 : a > b ? 1 : 0
}

export function normalizeTestPath(file, root = PLUGIN_ROOT) {
  const abs = resolve(root, file)
  const rel = relative(root, abs)
  if (isAbsolute(rel) || rel.startsWith('..')) return abs
  return rel.split('\\').join('/')
}

export function discoverTestsInDir(relDir = 'test', root = PLUGIN_ROOT) {
  const normalizedDir = relDir.split('\\').join('/').replace(/^\/+|\/+$/gu, '')
  const absDir = join(root, normalizedDir)
  const entries = readdirSync(absDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => ({
      file: `${normalizedDir}/${entry.name}`,
      size: statSync(join(absDir, entry.name)).size,
    }))
  entries.sort((a, b) => compareAscii(a.file, b.file))
  return entries
}

export function parseCliArgs(argv) {
  let dir = 'test'
  let shard = null
  let concurrency = null
  let timeoutMs = DEFAULT_TIMEOUT_MS
  let strict = false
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
    } else if (arg === '--dir') {
      dir = argv[++i] ?? ''
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length)
    } else if (arg === '--shard' || arg === '--test-shard') {
      shard = parseShardSpec(argv[++i] ?? '')
    } else if (arg.startsWith('--shard=')) {
      shard = parseShardSpec(arg.slice('--shard='.length))
    } else if (arg.startsWith('--test-shard=')) {
      shard = parseShardSpec(arg.slice('--test-shard='.length))
    } else if (arg === '--concurrency' || arg === '--test-concurrency') {
      concurrency = Number(argv[++i])
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = Number(arg.slice('--concurrency='.length))
    } else if (arg.startsWith('--test-concurrency=')) {
      concurrency = Number(arg.slice('--test-concurrency='.length))
    } else if (arg === '--timeout' || arg === '--test-timeout') {
      timeoutMs = Number(argv[++i])
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = Number(arg.slice('--timeout='.length))
    } else if (arg.startsWith('--test-timeout=')) {
      timeoutMs = Number(arg.slice('--test-timeout='.length))
    } else if (arg.startsWith('-')) {
      extraArgs.push(arg)
    } else {
      explicitFiles.push(normalizeTestPath(arg))
    }
  }

  if (!dir) throw new Error('Missing --dir value')
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Invalid timeout: ${String(timeoutMs)}`)
  }
  if (concurrency !== null && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    throw new Error(`Invalid concurrency: ${String(concurrency)}`)
  }
  return { dir, shard, concurrency, timeoutMs, strict, listOnly, explicitFiles, extraArgs }
}

function runBatch(files, { forceExit, concurrency, timeoutMs, extraArgs }) {
  const nodeArgs = [
    '--import', './test/harness-resolve.mjs',
    '--test',
    `--test-timeout=${String(timeoutMs)}`,
  ]
  if (concurrency !== null) nodeArgs.push(`--test-concurrency=${String(concurrency)}`)
  if (forceExit) nodeArgs.push('--test-force-exit')
  nodeArgs.push(...extraArgs, ...files)

  const res = spawnSync(process.execPath, nodeArgs, {
    cwd: PLUGIN_ROOT,
    stdio: 'inherit',
  })
  if (res.error) {
    console.error(`ds-bot/scripts/run-tests.mjs: failed to spawn node: ${res.error.message}`)
    return 1
  }
  if (res.signal) {
    console.error(`ds-bot/scripts/run-tests.mjs: terminated by signal ${res.signal}`)
    return 1
  }
  return res.status ?? 1
}

function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`ds-bot/scripts/run-tests.mjs: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  let selected
  if (opts.explicitFiles.length > 0) {
    selected = opts.explicitFiles
  } else {
    const discovered = discoverTestsInDir(opts.dir)
    if (discovered.length === 0) {
      console.error(`ds-bot/scripts/run-tests.mjs: no *.test.js files found in ${opts.dir}`)
      process.exit(1)
    }
    selected = opts.shard
      ? selectShardFiles(discovered, opts.shard.index, opts.shard.total)
      : discovered.map(entry => entry.file)
  }

  const allowlist = readForceExitAllowlist()
  const { clean, allowlisted } = splitByForceExitAllowlist(selected, allowlist, { strict: opts.strict })

  if (opts.listOnly) {
    for (const file of clean) process.stdout.write(`clean ${file}\n`)
    for (const file of allowlisted) process.stdout.write(`force-exit ${file}\n`)
    return
  }

  if (selected.length === 0) return

  let exitCode = 0
  if (clean.length > 0) {
    console.error(`ds-bot/scripts/run-tests.mjs: running ${String(clean.length)} test file(s) without --test-force-exit`)
    const status = runBatch(clean, {
      forceExit: false,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      extraArgs: opts.extraArgs,
    })
    if (status !== 0 && exitCode === 0) exitCode = status
  }

  if (allowlisted.length > 0) {
    console.error(`ds-bot/scripts/run-tests.mjs: running ${String(allowlisted.length)} allowlisted legacy test file(s) with --test-force-exit`)
    const status = runBatch(allowlisted, {
      forceExit: true,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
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
