// Runs the desktop unit tests in parallel, then serializes the Chromium/Vite
// browser suites (`--test-concurrency=1`, matching ds-bot's `test:browser`) so
// launching multiple headless browsers and Vite builds concurrently does not
// starve runners or trip the per-file timeout.
import { spawnSync } from 'node:child_process'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const TEST_DIR = join(APP_ROOT, 'test')
const TEST_BROWSER_HELPER = join(TEST_DIR, 'helpers', 'test-browser.mjs')
const BASE_ARGS = ['--import', './test/reset-env.mjs', '--test', '--test-timeout=120000', '--test-force-exit']

const rawArgs = process.argv.slice(2)
const ALLOWED_FLAGS = new Set(['--browser-only', '--unit-only'])
const unknown = rawArgs.filter(arg => !ALLOWED_FLAGS.has(arg))
if (unknown.length > 0) {
  console.error(`Unknown argument(s): ${unknown.join(', ')}\nUsage: node scripts/run-tests.mjs [--unit-only | --browser-only]`)
  process.exit(2)
}
const args = new Set(rawArgs)
const browserOnly = args.has('--browser-only')
const unitOnly = args.has('--unit-only')
if (browserOnly && unitOnly) {
  console.error('Cannot pass both --browser-only and --unit-only')
  process.exit(2)
}

function importsTestBrowser(filePath, seen = new Set()) {
  if (seen.has(filePath)) return false
  seen.add(filePath)
  let source
  try { source = readFileSync(filePath, 'utf8') } catch { return false }
  const dir = dirname(filePath)
  const re = /\b(?:import|export)\b[^'"]*?from\s*['"](\.[^'"]+)['"]|\bimport\s*\(\s*['"](\.[^'"]+)['"]\s*\)|\bimport\s*['"](\.[^'"]+)['"]/gu
  for (const match of source.matchAll(re)) {
    const spec = match[1] || match[2] || match[3]
    const target = resolve(dir, spec)
    if (target === TEST_BROWSER_HELPER) return true
    if (target.startsWith(`${TEST_DIR}${sep}`) && importsTestBrowser(target, seen)) return true
  }
  return false
}

const allFiles = readdirSync(TEST_DIR)
  .filter(name => name.endsWith('.test.mjs'))
  .sort()

const unitFiles = []
const browserFiles = []
for (const name of allFiles) {
  const rel = `test/${name}`
  const isBrowserSuite = name !== 'test-browser.test.mjs' && importsTestBrowser(join(TEST_DIR, name))
  if (isBrowserSuite) browserFiles.push(rel)
  else unitFiles.push(rel)
}

function runBatch(files, extraArgs = []) {
  if (files.length === 0) return 0
  const result = spawnSync(process.execPath, [...BASE_ARGS, ...extraArgs, ...files], {
    cwd: APP_ROOT,
    stdio: 'inherit',
  })
  if (result.error) throw result.error
  return result.status ?? (result.signal ? 1 : 0)
}

if (!browserOnly) {
  const unitStatus = runBatch(unitFiles)
  if (unitStatus !== 0) process.exit(unitStatus)
}
if (!unitOnly) {
  const browserStatus = runBatch(browserFiles, ['--test-concurrency=1'])
  if (browserStatus !== 0) process.exit(browserStatus)
}
