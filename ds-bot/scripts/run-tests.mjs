// Test runner for ds-bot unit and browser suites with scoped --test-force-exit.
// Non-allowlisted test files run without --test-force-exit so leaked handles fail CI.
// Usage: node scripts/run-tests.mjs [--dir test|test/browser] [--shard <i/n> | --test-shard=<i/n>] [--concurrency <n>] [--timeout <ms>] [--no-force-exit] [--list] [files...] [-- <extra node --test args>]
import { existsSync, globSync, readdirSync, statSync } from 'node:fs'
import { dirname, isAbsolute, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  computeDefaultTestConcurrency,
  hasTestConcurrencyArg,
  parseEnvConcurrency,
} from '../../scripts/run-node-tests.mjs'
import {
  ALLOWLIST_PATH,
  compareAscii,
  DEFAULT_SHARD_BUDGET_MS,
  DEFAULT_UNSHARDED_BUDGET_MS,
  isEntrypoint,
  parseNumericFlag,
  parseShardSpec,
  readForceExitAllowlist,
  runScopedTestBatches,
  selectShardFiles,
  splitByForceExitAllowlist,
} from './run-tests-shard.mjs'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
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
  '--test-concurrency',
  '--test-timeout',
  '--test-shard',
  '--concurrency',
  '--timeout',
  '--shard',
  '--dir',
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

export { ALLOWLIST_PATH, readForceExitAllowlist, splitByForceExitAllowlist }

export function normalizeTestPath(file, root = PLUGIN_ROOT) {
  const abs = resolve(root, file.split('\\').join('/'))
  const rel = relative(root, abs)
  if (isAbsolute(rel) || rel.startsWith('..')) return abs
  return rel.split('\\').join('/')
}

export function discoverTestsInDir(relDir = 'test', root = PLUGIN_ROOT) {
  const absDir = resolve(root, relDir.split('\\').join('/'))
  const entries = readdirSync(absDir, { withFileTypes: true })
    .filter(entry => entry.isFile() && entry.name.endsWith('.test.js'))
    .map(entry => ({
      file: normalizeTestPath(join(absDir, entry.name), root),
      size: statSync(join(absDir, entry.name)).size,
    }))
  entries.sort((a, b) => compareAscii(a.file, b.file))
  return entries
}

export function expandExplicitFiles(patterns, root = PLUGIN_ROOT) {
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
      const rel = relative(root, abs).split('\\').join('/')
      if (rel && !isAbsolute(rel) && !rel.startsWith('..')) {
        for (const entry of discoverTestsInDir(rel, root)) add(entry.file)
        continue
      }
    }
    add(raw)
  }
  return expanded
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
    } else if (!afterDoubleDash && arg === '--dir') {
      dir = argv[++i] ?? ''
    } else if (!afterDoubleDash && arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length)
    } else if (!afterDoubleDash && (arg === '--shard' || arg === '--test-shard')) {
      shard = parseShardSpec(argv[++i] ?? '')
    } else if (!afterDoubleDash && arg.startsWith('--shard=')) {
      shard = parseShardSpec(arg.slice('--shard='.length))
    } else if (!afterDoubleDash && arg.startsWith('--test-shard=')) {
      shard = parseShardSpec(arg.slice('--test-shard='.length))
    } else if (!afterDoubleDash && (arg === '--concurrency' || arg === '--test-concurrency')) {
      concurrency = parseNumericFlag(argv[++i])
    } else if (!afterDoubleDash && arg.startsWith('--concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--concurrency='.length))
    } else if (!afterDoubleDash && arg.startsWith('--test-concurrency=')) {
      concurrency = parseNumericFlag(arg.slice('--test-concurrency='.length))
    } else if (!afterDoubleDash && (arg === '--timeout' || arg === '--test-timeout')) {
      timeoutMs = parseNumericFlag(argv[++i])
    } else if (!afterDoubleDash && arg.startsWith('--timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--timeout='.length))
    } else if (!afterDoubleDash && arg.startsWith('--test-timeout=')) {
      timeoutMs = parseNumericFlag(arg.slice('--test-timeout='.length))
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

  if (!dir) throw new Error('Missing --dir value')
  dir = normalizeTestPath(dir) || '.'
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
    throw new Error(`Invalid timeout: ${String(timeoutMs)}`)
  }
  if (concurrency !== null && (!Number.isSafeInteger(concurrency) || concurrency < 1)) {
    throw new Error(`Invalid concurrency: ${String(concurrency)}`)
  }
  return { dir, shard, concurrency, timeoutMs, strict, listOnly, explicitFiles, extraArgs }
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
    console.error(`ds-bot/scripts/run-tests.mjs: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }

  let selected
  if (opts.explicitFiles.length > 0) {
    if (opts.shard) {
      console.error(
        `ds-bot/scripts/run-tests.mjs: --shard/--test-shard (${String(opts.shard.index)}/${String(opts.shard.total)}) cannot be combined with explicit test files`,
      )
      process.exit(2)
    }
    selected = expandExplicitFiles(opts.explicitFiles, PLUGIN_ROOT)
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

  if (selected.length === 0) {
    const detail = opts.shard
      ? `shard ${String(opts.shard.index)}/${String(opts.shard.total)} selected 0 test files`
      : 'selected 0 test files'
    console.error(`ds-bot/scripts/run-tests.mjs: warning: ${detail}; nothing to run`)
    return
  }

  const exitCode = runScopedTestBatches({
    clean,
    allowlisted,
    concurrency,
    timeoutMs: opts.timeoutMs,
    defaultBudgetMs: opts.shard ? DEFAULT_SHARD_BUDGET_MS : DEFAULT_UNSHARDED_BUDGET_MS,
    extraArgs: opts.extraArgs,
    label: 'ds-bot/scripts/run-tests.mjs',
  })
  process.exit(exitCode)
}

if (isEntrypoint(process.argv[1], import.meta.url)) {
  main(process.argv.slice(2))
}
