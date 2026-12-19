// Scope: parses static relative ESM imports/re-exports plus string-literal dynamic `import('./...')`.
// Non-literal dynamic imports (e.g. template literals) and bare package specifiers are outside this static graph.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { join, resolve } from 'node:path'
import { formatCycle, scanModuleCycles } from '../../ds-bot/scripts/host-cycles.mjs'

const REPO_ROOT = resolve(import.meta.dirname, '..', '..')
const PLUGIN_ROOT = join(REPO_ROOT, 'ds-bot')
const FRONTEND_ROOTS = [
  join(PLUGIN_ROOT, 'src', 'client'),
  join(REPO_ROOT, 'app', 'ui', 'src'),
]
const DESKTOP_MAIN_ROOTS = [
  join(REPO_ROOT, 'app', 'src'),
]

test('frontend module graph (ds-bot/src/client + app/ui/src) has zero static import cycles', () => {
  const report = scanModuleCycles({ roots: FRONTEND_ROOTS, baseDir: REPO_ROOT, pluginDir: PLUGIN_ROOT, includeDynamic: false })
  assert.ok(report.files.length >= 250, `expected >= 250 frontend modules, got ${report.files.length}`)
  assert.equal(
    report.cycles.length,
    0,
    `Circular static frontend imports detected:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})

test('frontend module graph (static + literal dynamic import) has zero cycles', () => {
  const report = scanModuleCycles({ roots: FRONTEND_ROOTS, baseDir: REPO_ROOT, pluginDir: PLUGIN_ROOT, includeDynamic: true })
  assert.equal(
    report.cycles.length,
    0,
    `Circular frontend imports (including literal dynamic import) detected:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})

test('desktop main module graph (app/src) has zero static import cycles', () => {
  const report = scanModuleCycles({ roots: DESKTOP_MAIN_ROOTS, baseDir: REPO_ROOT, pluginDir: PLUGIN_ROOT, includeDynamic: false })
  assert.ok(report.files.includes('app/src/updates.mjs'), 'expected app/src/updates.mjs in scanned graph')
  assert.ok(report.files.includes('app/src/updater-channel-provider.mjs'), 'expected app/src/updater-channel-provider.mjs in scanned graph')
  assert.ok(report.files.includes('app/src/update-version.mjs'), 'expected app/src/update-version.mjs in scanned graph')
  assert.equal(
    report.cycles.length,
    0,
    `Circular static desktop main imports detected:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})

test('desktop main module graph (app/src, static + literal dynamic import) has zero cycles', () => {
  const report = scanModuleCycles({ roots: DESKTOP_MAIN_ROOTS, baseDir: REPO_ROOT, pluginDir: PLUGIN_ROOT, includeDynamic: true })
  assert.equal(
    report.cycles.length,
    0,
    `Circular desktop main imports (including literal dynamic import) detected:\n${report.cycles.map(c => `  - ${formatCycle(c)}`).join('\n')}`,
  )
})
