// Recursively discover and execute all mobile test files under src/, plugins/, and scripts/
// with a bounded per-test timeout and forced exit so hung handles cannot stall CI.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOBILE_ROOT = resolve(import.meta.dirname, '..')
export const SEARCH_DIRS = ['src', 'plugins', 'scripts']
const TEST_FILE_RE = /\.test\.(?:ts|tsx|js|mjs)$/u

export const VALUE_FLAGS = new Set([
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-reporter',
  '--test-reporter-destination',
  '--test-shard',
  '--test-concurrency',
  '--test-timeout',
  '--test-isolation',
  '--test-coverage-branches',
  '--test-coverage-functions',
  '--test-coverage-lines',
  '--test-coverage-include',
  '--test-coverage-exclude',
  '--test-global-setup',
  '--test-global-teardown',
  '--test-rerun-failures',
  '--import',
  '--require',
  '-r',
  '--conditions',
  '-C',
  '--loader',
  '--env-file',
  '--env-file-if-exists',
])

export const BOOLEAN_FLAGS = new Set([
  '--test-only',
  '--test-force-exit',
  '--test-update-snapshots',
  '--experimental-test-coverage',
  '--experimental-test-module-mocks',
  '--experimental-test-snapshots',
  '--watch',
  '-w',
  '--watch-preserve-output',
  '--trace-warnings',
  '--trace-deprecation',
  '--throw-deprecation',
  '--pending-deprecation',
  '--trace-uncaught',
  '--enable-source-maps',
  '--expose-gc',
  '--inspect',
  '--inspect-brk',
  '--inspect-wait',
])

function collectTests(dir, rootDir, out) {
  if (!existsSync(dir)) return
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue
    const full = join(dir, entry.name)
    if (entry.isDirectory()) {
      collectTests(full, rootDir, out)
    } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
      out.push(relative(rootDir, full).split('\\').join('/'))
    }
  }
}

export function hasPositionalTarget(extraArgs) {
  for (let i = 0; i < extraArgs.length; i += 1) {
    const arg = extraArgs[i]
    if (arg === '--') return i + 1 < extraArgs.length
    if (arg.startsWith('-')) {
      const eq = arg.indexOf('=')
      const flagName = eq === -1 ? arg : arg.slice(0, eq)
      if (eq === -1) {
        if (VALUE_FLAGS.has(flagName)) {
          if (i + 1 >= extraArgs.length) {
            throw new Error(`run-tests: missing value for option ${flagName}`)
          }
          i += 1
        } else if (
          !BOOLEAN_FLAGS.has(flagName) &&
          !flagName.startsWith('--no-') &&
          i + 1 < extraArgs.length &&
          !extraArgs[i + 1].startsWith('-') &&
          !TEST_FILE_RE.test(extraArgs[i + 1])
        ) {
          // Conservatively treat unlisted Node CLI flags (e.g. --title, --input-type,
          // --watch-path, --disable-warning) as value-taking when followed by a non-test-file
          // argument so their value is not mistaken for a positional test target.
          i += 1
        }
      }
    } else {
      return true
    }
  }
  return false
}

export function discoverTestFiles(rootDir = MOBILE_ROOT) {
  const testFiles = []
  for (const dir of SEARCH_DIRS) collectTests(join(rootDir, dir), rootDir, testFiles)
  testFiles.sort()
  return testFiles
}

export function buildNodeArgs(extraArgs, rootDir = MOBILE_ROOT) {
  const positional = hasPositionalTarget(extraArgs)
  const testFiles = positional ? [] : discoverTestFiles(rootDir)
  if (!positional && testFiles.length === 0) {
    throw new Error('run-tests: no mobile test files discovered under src/, plugins/, or scripts/')
  }
  return ['--test', '--test-timeout=60000', '--test-force-exit', ...extraArgs, ...testFiles]
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let nodeArgs
  try {
    nodeArgs = buildNodeArgs(process.argv.slice(2), MOBILE_ROOT)
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err))
    process.exit(1)
  }
  const result = spawnSync(process.execPath, nodeArgs, {
    cwd: MOBILE_ROOT,
    stdio: 'inherit',
  })
  if (result.error) {
    console.error(`run-tests: ${result.error.message}`)
    process.exit(1)
  }
  process.exit(result.status ?? 1)
}
