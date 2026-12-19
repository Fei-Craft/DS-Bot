// Deterministic, size-balanced sharded runner for ds-bot unit tests.
// Usage: node scripts/run-tests-shard.mjs --shard <index>/<total> [--concurrency <n>] [--timeout <ms>] [--retries <n>] [--list] [-- <extra node --test args>]
import { spawnSync } from 'node:child_process'
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const PLUGIN_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_CONCURRENCY = 2
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_RETRIES = 0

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

function compareAscii(a, b) {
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

export function parseCliArgs(argv, env = process.env) {
  let shardRaw = env.TEST_SHARD || ''
  let concurrency = DEFAULT_CONCURRENCY
  let timeoutMs = env.TEST_TIMEOUT_MS ? Number(env.TEST_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS
  let retries = env.TEST_RETRIES ? Number(env.TEST_RETRIES) : DEFAULT_RETRIES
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
    } else if (arg === '--shard') {
      shardRaw = argv[++i] ?? ''
    } else if (arg.startsWith('--shard=')) {
      shardRaw = arg.slice('--shard='.length)
    } else if (arg === '--concurrency') {
      concurrency = Number(argv[++i])
    } else if (arg.startsWith('--concurrency=')) {
      concurrency = Number(arg.slice('--concurrency='.length))
    } else if (arg === '--timeout') {
      timeoutMs = Number(argv[++i])
    } else if (arg.startsWith('--timeout=')) {
      timeoutMs = Number(arg.slice('--timeout='.length))
    } else if (arg === '--retries') {
      retries = Number(argv[++i])
    } else if (arg.startsWith('--retries=')) {
      retries = Number(arg.slice('--retries='.length))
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
  return { index, total, concurrency, timeoutMs, retries, listOnly, extraArgs }
}

function normalizeMatchPath(rawPath) {
  const normalized = String(rawPath).replace(/\\/gu, '/').replace(/\/+/gu, '/')
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized
}

function unquoteYamlScalar(raw) {
  const trimmed = raw.trim()
  if (trimmed.length >= 2 && trimmed.startsWith("'") && trimmed.endsWith("'")) {
    return trimmed.slice(1, -1).replace(/''/gu, "'")
  }
  if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
    return trimmed.slice(1, -1).replace(/\\\\/gu, '\\').replace(/\\"/gu, '"')
  }
  return trimmed
}

/**
 * Extract the subset of `selectedFiles` that failed according to Node's TAP reporter output.
 * Preserves the deterministic ordering of `selectedFiles`.
 * @param {string} tapOutput
 * @param {string[]} selectedFiles
 * @param {string} [cwd]
 * @returns {string[]}
 */
export function parseFailedTestFiles(tapOutput, selectedFiles, cwd = PLUGIN_ROOT) {
  if (typeof tapOutput !== 'string' || tapOutput.length === 0 || selectedFiles.length === 0) {
    return []
  }
  const byExact = new Map()
  const bySuffix = []
  for (const file of selectedFiles) {
    const relNorm = normalizeMatchPath(file)
    const absNorm = normalizeMatchPath(resolve(cwd, file))
    byExact.set(relNorm, file)
    byExact.set(absNorm, file)
    bySuffix.push({ suffix: `/${relNorm}`, file })
  }

  const matchFile = (candidate) => {
    if (!candidate) return null
    const stripped = candidate.replace(/:\d+:\d+$/u, '')
    const norm = normalizeMatchPath(stripped)
    const direct = byExact.get(norm)
    if (direct) return direct
    for (const entry of bySuffix) {
      if (norm.endsWith(entry.suffix)) return entry.file
    }
    return null
  }

  const failed = new Set()
  let inFailedBlock = false
  let inYaml = false
  for (const line of tapOutput.split(/\r?\n/u)) {
    const notOk = /^\s*not ok \d+\s*(?:-\s*(.*))?$/u.exec(line)
    if (notOk) {
      inFailedBlock = true
      inYaml = false
      const matched = matchFile(notOk[1]?.trim())
      if (matched) failed.add(matched)
      continue
    }
    if (/^\s*ok \d+/u.test(line)) {
      inFailedBlock = false
      inYaml = false
      continue
    }
    if (!inFailedBlock) continue
    if (!inYaml && /^\s*---\s*$/u.test(line)) {
      inYaml = true
      continue
    }
    if (inYaml && /^\s*\.\.\.\s*$/u.test(line)) {
      inFailedBlock = false
      inYaml = false
      continue
    }
    if (inYaml) {
      const loc = /^\s*location:\s*(.+)$/u.exec(line)
      if (loc) {
        const matched = matchFile(unquoteYamlScalar(loc[1]))
        if (matched) failed.add(matched)
      }
    }
  }
  return selectedFiles.filter(file => failed.has(file))
}

function hasCustomReporterArg(extraArgs) {
  return extraArgs.some(arg => arg === '--test-reporter' || arg.startsWith('--test-reporter='))
}

function buildNodeTestArgs({ concurrency, timeoutMs, extraArgs, files, importModule, tapFile }) {
  const args = []
  if (importModule) {
    args.push('--import', importModule)
  }
  args.push(
    '--test',
    `--test-concurrency=${String(concurrency)}`,
    `--test-timeout=${String(timeoutMs)}`,
    '--test-force-exit',
  )
  if (tapFile) {
    if (!hasCustomReporterArg(extraArgs)) {
      args.push('--test-reporter=spec', '--test-reporter-destination=stdout')
    }
    args.push('--test-reporter=tap', `--test-reporter-destination=${tapFile}`)
  }
  args.push(...extraArgs, ...files)
  return args
}

/**
 * Execute a shard of test files with optional isolated sequential per-file retries on failure.
 */
export function runShardFiles(selected, {
  index = 1,
  total = 1,
  allCount = selected.length,
  concurrency = DEFAULT_CONCURRENCY,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  retries = DEFAULT_RETRIES,
  extraArgs = [],
  cwd = PLUGIN_ROOT,
  importModule = './test/harness-resolve.mjs',
  stdio = 'inherit',
  log = (msg) => console.error(msg),
  env = process.env,
} = {}) {
  const warnings = []
  const warn = (msg) => {
    warnings.push(msg)
    log(env?.GITHUB_ACTIONS === 'true' ? `::warning::${msg}` : msg)
  }

  log(
    `run-tests-shard: shard ${String(index)}/${String(total)} — running ${String(selected.length)}/${String(allCount)} test files (concurrency=${String(concurrency)}, timeout=${String(timeoutMs)}ms, retries=${String(retries)})`,
  )
  if (selected.length === 0) {
    return { status: 0, retriedFiles: [], recoveredFiles: [], failedFiles: [], warnings }
  }

  let tempDir = null
  let tapFile = null
  if (retries > 0) {
    tempDir = mkdtempSync(join(tmpdir(), 'dsb-shard-tap-'))
    tapFile = join(tempDir, 'results.tap')
  }

  try {
    const initialArgs = buildNodeTestArgs({
      concurrency,
      timeoutMs,
      extraArgs,
      files: selected,
      importModule,
      tapFile,
    })
    const initial = spawnSync(process.execPath, initialArgs, { cwd, stdio, env })
    if (initial.error) {
      log(`run-tests-shard: failed to spawn node: ${initial.error.message}`)
      return { status: 1, retriedFiles: [], recoveredFiles: [], failedFiles: [], warnings }
    }
    if (initial.signal) {
      log(`run-tests-shard: terminated by signal ${initial.signal}`)
      return { status: 1, retriedFiles: [], recoveredFiles: [], failedFiles: [], warnings }
    }
    if (initial.status === 0 || retries === 0) {
      return { status: initial.status ?? 1, retriedFiles: [], recoveredFiles: [], failedFiles: [], warnings }
    }

    let tapOutput = ''
    if (tapFile) {
      try {
        tapOutput = readFileSync(tapFile, 'utf8')
      } catch {
        tapOutput = ''
      }
    }
    const failingFiles = parseFailedTestFiles(tapOutput, selected, cwd)
    if (failingFiles.length === 0) {
      log('run-tests-shard: shard failed but no individual failing test files could be identified for retry; failing shard.')
      return { status: initial.status ?? 1, retriedFiles: [], recoveredFiles: [], failedFiles: [], warnings }
    }

    log(
      `run-tests-shard: initial run failed with ${String(failingFiles.length)} failing test file(s); retrying sequentially (up to ${String(retries)} attempt(s) each): ${failingFiles.join(', ')}`,
    )
    const recoveredFiles = []
    const persistentFailures = []

    for (const file of failingFiles) {
      let passedAttempt = 0
      for (let attempt = 1; attempt <= retries; attempt += 1) {
        log(`run-tests-shard: retrying ${file} (attempt ${String(attempt)}/${String(retries)})`)
        const retryArgs = buildNodeTestArgs({
          concurrency: 1,
          timeoutMs,
          extraArgs,
          files: [file],
          importModule,
          tapFile: null,
        })
        const retryRes = spawnSync(process.execPath, retryArgs, { cwd, stdio, env })
        if (!retryRes.error && !retryRes.signal && retryRes.status === 0) {
          passedAttempt = attempt
          break
        }
      }
      if (passedAttempt > 0) {
        recoveredFiles.push(file)
        warn(`run-tests-shard: FLAKY test file passed on retry ${String(passedAttempt)}/${String(retries)}: ${file}`)
      } else {
        persistentFailures.push(file)
        log(`run-tests-shard: test file failed after ${String(retries)} retry attempt(s): ${file}`)
      }
    }

    if (persistentFailures.length === 0) {
      warn(
        `run-tests-shard: shard ${String(index)}/${String(total)} passed after retrying ${String(recoveredFiles.length)} flaky file(s): ${recoveredFiles.join(', ')}`,
      )
      return { status: 0, retriedFiles: failingFiles, recoveredFiles, failedFiles: [], warnings }
    }

    log(`run-tests-shard: shard ${String(index)}/${String(total)} failed persistently in: ${persistentFailures.join(', ')}`)
    return { status: 1, retriedFiles: failingFiles, recoveredFiles, failedFiles: persistentFailures, warnings }
  } finally {
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  }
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

  const outcome = runShardFiles(selected, {
    index: opts.index,
    total: opts.total,
    allCount: allTests.length,
    concurrency: opts.concurrency,
    timeoutMs: opts.timeoutMs,
    retries: opts.retries,
    extraArgs: opts.extraArgs,
  })
  process.exit(outcome.status)
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2))
}
