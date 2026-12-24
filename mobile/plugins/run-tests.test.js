import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { discoverMobileTestFiles, parseCliArgs } from '../scripts/run-tests.mjs'

const MOBILE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const RUNNER_SCRIPT = join(MOBILE_ROOT, 'scripts', 'run-tests.mjs')

test('parseCliArgs keeps NODE_VALUE_FLAGS values out of explicitFiles', () => {
  const namePatternOnly = parseCliArgs(['--test-name-pattern', 'foo'])
  assert.deepEqual(namePatternOnly.explicitFiles, [])
  assert.deepEqual(namePatternOnly.flags, ['--test-name-pattern', 'foo'])

  const namePatternWithFile = parseCliArgs(['--test-name-pattern', 'foo', 'plugins/run-tests.test.js'])
  assert.deepEqual(namePatternWithFile.explicitFiles, ['plugins/run-tests.test.js'])
  assert.deepEqual(namePatternWithFile.flags, ['--test-name-pattern', 'foo'])

  const afterDoubleDash = parseCliArgs(['--', '--test-name-pattern', 'foo', 'plugins/run-tests.test.js'])
  assert.deepEqual(afterDoubleDash.explicitFiles, ['plugins/run-tests.test.js'])
  assert.deepEqual(afterDoubleDash.flags, ['--test-name-pattern', 'foo'])

  assert.throws(() => parseCliArgs(['--test-name-pattern']), /Missing value for --test-name-pattern/u)
})

test('discoverMobileTestFiles recursively finds *.test.ts and *.test.js across src/ and plugins/ in sorted order', () => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-mobile-discover-'))
  try {
    mkdirSync(join(dir, 'src', 'screens', 'nested'), { recursive: true })
    mkdirSync(join(dir, 'src', 'node_modules', 'pkg'), { recursive: true })
    mkdirSync(join(dir, 'plugins'), { recursive: true })

    writeFileSync(join(dir, 'src', 'screens', 'Settings.tsx'), 'export {}\n')
    writeFileSync(join(dir, 'src', 'screens', 'Settings.test.ts'), 'export {}\n')
    writeFileSync(join(dir, 'src', 'screens', 'nested', 'Deep.test.ts'), 'export {}\n')
    writeFileSync(join(dir, 'src', 'node_modules', 'pkg', 'ignored.test.ts'), 'export {}\n')
    writeFileSync(join(dir, 'plugins', 'alpha.test.js'), 'export {}\n')
    writeFileSync(join(dir, 'plugins', 'helper.js'), 'export {}\n')

    const discovered = discoverMobileTestFiles(dir)
    assert.deepEqual(discovered, [
      'plugins/alpha.test.js',
      'src/screens/Settings.test.ts',
      'src/screens/nested/Deep.test.ts',
    ])
  } finally {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })
  }
})

test('mobile/scripts/run-tests.mjs --list discovers repo tests deterministically', () => {
  const res = spawnSync(process.execPath, [RUNNER_SCRIPT, '--list'], {
    cwd: MOBILE_ROOT,
    encoding: 'utf8',
  })
  assert.equal(res.status, 0, res.stderr)
  const listed = res.stdout.trim().split(/\r?\n/u).filter(Boolean)
  assert.ok(listed.length > 50, `expected >50 mobile test files, got ${listed.length}`)
  assert.ok(listed.includes('plugins/run-tests.test.js'))
  assert.ok(listed.includes('src/ui/tokens.test.ts'))
  const sorted = [...listed].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
  assert.deepEqual(listed, sorted)
})
