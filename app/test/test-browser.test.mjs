import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'
import { launchTestBrowser } from './helpers/test-browser.mjs'

const missing = () => { throw new Error("browserType.launch: Executable doesn't exist at /none/chrome-headless-shell") }
const noSystemBrowser = () => null

test('a missing browser skips locally and fails in CI', async () => {
  const options = { launch: missing, findSystemBrowser: noSystemBrowser }
  assert.equal(await launchTestBrowser({ ...options, env: {} }), null)
  await assert.rejects(launchTestBrowser({ ...options, env: { CI: 'true' } }), /playwright-core install/)
  await assert.rejects(launchTestBrowser({ ...options, env: { DSB_REQUIRE_BROWSER: '1' } }), /playwright-core install/)
})

test('a browser that is present but cannot start fails everywhere', async () => {
  const crash = () => { throw new Error('browserType.launch: Target page, context or browser has been closed') }
  await assert.rejects(launchTestBrowser({ env: {}, launch: crash, findSystemBrowser: noSystemBrowser }), /has been closed/)
  await assert.rejects(launchTestBrowser({ env: { BROWSER_EXECUTABLE_PATH: '/none' }, launch: missing }), /doesn't exist/)
})

test('an installed browser stands in when Playwright has none', async () => {
  const launch = async options => { if (!options.executablePath) missing(); return options.executablePath }
  assert.equal(await launchTestBrowser({ env: { CI: 'true' }, launch, findSystemBrowser: () => '/usr/bin/google-chrome' }), '/usr/bin/google-chrome')
})

test('every desktop browser test launches through the shared helper, so none can skip in CI', () => {
  const dir = new URL('./', import.meta.url)
  const direct = readdirSync(dir)
    .filter(name => name.endsWith('.test.mjs'))
    .filter(name => /\bchromium\s*\.\s*launch\w*\s*\(/u.test(readFileSync(new URL(name, dir), 'utf8')))
  assert.deepEqual(direct, [])
})
