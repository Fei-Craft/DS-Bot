// Cross-platform recursive test runner for mobile unit tests.
// Discovers all *.test.ts and *.test.js files under mobile/src/ and mobile/plugins/
// so new test files in any subdirectory are automatically executed by `npm test`.
import { spawnSync } from 'node:child_process'
import { existsSync, readdirSync } from 'node:fs'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const MOBILE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const DEFAULT_ROOTS = ['src', 'plugins']
const TEST_FILE_RE = /\.test\.(?:ts|js)$/u
const IGNORED_DIRS = new Set(['node_modules', '.git'])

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

/**
 * Recursively discover *.test.ts and *.test.js files under mobile/src and mobile/plugins.
 * Returns deterministic, ASCII-sorted POSIX-relative paths.
 * @param {string} [mobileRoot]
 * @param {string[]} [roots]
 * @returns {string[]}
 */
export function discoverMobileTestFiles(mobileRoot = MOBILE_ROOT, roots = DEFAULT_ROOTS) {
  const discovered = []

  const walk = (dir) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRS.has(entry.name)) continue
        walk(join(dir, entry.name))
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        const rel = relative(mobileRoot, join(dir, entry.name)).split('\\').join('/')
        discovered.push(rel)
      }
    }
  }

  for (const root of roots) {
    const absRoot = join(mobileRoot, root)
    if (existsSync(absRoot)) walk(absRoot)
  }

  discovered.sort(compareAscii)
  return discovered
}

/**
 * Split CLI arguments into flags and explicit test file paths.
 * @param {string[]} argv
 * @returns {{ listOnly: boolean, flags: string[], explicitFiles: string[] }}
 */
export function parseCliArgs(argv) {
  let listOnly = false
  const flags = []
  const explicitFiles = []
  let afterDoubleDash = false

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (!afterDoubleDash && arg === '--') {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && arg === '--list') {
      listOnly = true
      continue
    }
    if (NODE_VALUE_FLAGS.has(arg)) {
      const value = argv[++i]
      if (value === undefined) throw new Error(`Missing value for ${arg}`)
      flags.push(arg, value)
    } else if (arg.startsWith('-')) {
      flags.push(arg)
    } else {
      explicitFiles.push(arg)
    }
  }

  return { listOnly, flags, explicitFiles }
}

function main(argv) {
  let opts
  try {
    opts = parseCliArgs(argv)
  } catch (err) {
    console.error(`mobile/scripts/run-tests.mjs: ${err instanceof Error ? err.message : String(err)}`)
    process.exit(2)
  }
  const { listOnly, flags, explicitFiles } = opts
  const files = explicitFiles.length > 0 ? explicitFiles : discoverMobileTestFiles()

  if (files.length === 0) {
    console.error('mobile/scripts/run-tests.mjs: no *.test.ts or *.test.js files found under src/ or plugins/')
    process.exit(1)
  }

  if (listOnly) {
    for (const file of files) process.stdout.write(`${file}\n`)
    return
  }

  const res = spawnSync(process.execPath, ['--test', ...flags, ...files], {
    cwd: MOBILE_ROOT,
    stdio: 'inherit',
  })

  if (res.error) {
    console.error(`mobile/scripts/run-tests.mjs: failed to spawn node: ${res.error.message}`)
    process.exit(1)
  }
  if (res.signal) {
    console.error(`mobile/scripts/run-tests.mjs: terminated by signal ${res.signal}`)
    process.exit(1)
  }
  process.exit(res.status ?? 1)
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
