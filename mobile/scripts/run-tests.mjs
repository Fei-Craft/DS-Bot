// Recursively discover and execute all mobile test files under src/ and plugins/
// with a bounded per-test timeout and forced exit so hung handles cannot stall CI.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'

const MOBILE_ROOT = resolve(import.meta.dirname, '..')
const SEARCH_DIRS = ['src', 'plugins']
const TEST_FILE_RE = /\.test\.(?:ts|tsx|js|mjs)$/u

function collectTests(dir, out) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectTests(full, out)
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(relative(MOBILE_ROOT, full).split('\\').join('/'))
    }
  }
}

const extraArgs = process.argv.slice(2)
const VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-concurrency',
  '--test-timeout',
])

let hasPositionalTarget = false
for (let i = 0; i < extraArgs.length; i += 1) {
  const arg = extraArgs[i]
  if (arg === '--') {
    if (i + 1 < extraArgs.length) hasPositionalTarget = true
    break
  }
  if (arg.startsWith('-')) {
    const flagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg
    if (VALUE_FLAGS.has(flagName) && !arg.includes('=')) i += 1
  } else {
    hasPositionalTarget = true
  }
}

const testFiles = []
if (!hasPositionalTarget) {
  for (const dir of SEARCH_DIRS) collectTests(join(MOBILE_ROOT, dir), testFiles)
  testFiles.sort()
  if (testFiles.length === 0) {
    console.error('run-tests: no mobile test files discovered under src/ or plugins/')
    process.exit(1)
  }
}

const nodeArgs = ['--test', '--test-timeout=60000', '--test-force-exit', ...extraArgs, ...testFiles]
const result = spawnSync(process.execPath, nodeArgs, {
  cwd: MOBILE_ROOT,
  stdio: 'inherit',
})
if (result.error) {
  console.error(`run-tests: ${result.error.message}`)
  process.exit(1)
}
process.exit(result.status ?? 1)
