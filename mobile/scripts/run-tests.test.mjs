import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { buildNodeArgs, discoverTestFiles, hasPositionalTarget } from './run-tests.mjs'

describe('mobile/scripts/run-tests.mjs argument parsing', () => {
  it('treats space-separated and =-separated Node --test value flags as non-positional', () => {
    const valueFlagCases = [
      ['--test-skip-pattern', 'slow'],
      ['--test-skip-pattern=slow'],
      ['--test-name-pattern', 'sync'],
      ['--test-name-pattern=sync'],
      ['--test-isolation', 'none'],
      ['--test-isolation=none'],
      ['--test-coverage-include', 'src/**'],
      ['--test-coverage-include=src/**'],
      ['--test-coverage-exclude', '**/fixtures/**'],
      ['--test-coverage-exclude=**/fixtures/**'],
      ['--test-coverage-branches', '80'],
      ['--test-coverage-functions', '80'],
      ['--test-coverage-lines', '80'],
      ['--test-global-setup', 'setup.mjs'],
      ['--test-global-setup=setup.mjs'],
      ['--test-global-teardown', 'teardown.mjs'],
      ['--test-global-teardown=teardown.mjs'],
      ['--test-rerun-failures', 'state.json'],
      ['--test-reporter', 'spec', '--test-reporter-destination', 'stdout'],
      ['--test-shard', '1/2', '--test-concurrency', '2', '--test-timeout', '30000'],
    ]

    for (const args of valueFlagCases) {
      assert.equal(
        hasPositionalTarget(args),
        false,
        `expected ${JSON.stringify(args)} not to be treated as a positional target`,
      )
      const nodeArgs = buildNodeArgs(args)
      assert.ok(
        nodeArgs.includes('scripts/run-tests.test.mjs'),
        `expected discovered test files to be appended for ${JSON.stringify(args)}`,
      )
    }
  })

  it('detects positional targets alongside boolean and value flags', () => {
    assert.equal(hasPositionalTarget(['src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--test-only', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--test-skip-pattern', 'slow', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--test-skip-pattern=slow', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--', 'src/team/demo-link.test.ts']), true)
    assert.equal(hasPositionalTarget(['--']), false)

    const targeted = buildNodeArgs(['--test-skip-pattern', 'slow', 'src/team/demo-link.test.ts'])
    assert.deepEqual(targeted, [
      '--test',
      '--test-timeout=60000',
      '--test-force-exit',
      '--test-skip-pattern',
      'slow',
      'src/team/demo-link.test.ts',
    ])
  })

  it('fails fast when a space-separated value flag is missing its value', () => {
    assert.throws(
      () => hasPositionalTarget(['--test-skip-pattern']),
      /missing value for option --test-skip-pattern/,
    )
    assert.throws(
      () => buildNodeArgs(['--test-only', '--test-timeout']),
      /missing value for option --test-timeout/,
    )
  })

  it('recursively discovers tests under src/, plugins/, and scripts/', () => {
    const files = discoverTestFiles()
    assert.ok(files.some(f => f.startsWith('src/')), 'expected tests under src/')
    assert.ok(files.some(f => f.startsWith('plugins/')), 'expected tests under plugins/')
    assert.ok(files.includes('scripts/run-tests.test.mjs'), 'expected self-test under scripts/')
  })
})
