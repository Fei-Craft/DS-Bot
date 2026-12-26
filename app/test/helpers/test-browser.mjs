// The Chromium the desktop browser tests drive: BROWSER_EXECUTABLE_PATH when set, else
// Playwright's own build, else an installed Chrome-compatible browser.
// Without any of them a local run may skip. CI must not: a skipped test there still reports green.
import { chromium } from 'playwright-core'
import { findSystemChromiumExecutable } from '../../../ds-bot/src/host/browser/executable.js'

export const NO_TEST_BROWSER = 'No Chromium for the browser tests. Run "npx playwright-core install --only-shell chromium" in app/.'

const isMissing = error => /executable doesn't exist|not found|not installed/i.test(error.message)

// Returns null only when a local run has no browser. Every other launch failure throws.
export async function launchTestBrowser({
  env = process.env,
  launch = options => chromium.launch(options),
  findSystemBrowser = findSystemChromiumExecutable,
} = {}) {
  const executablePath = env.BROWSER_EXECUTABLE_PATH
  if (executablePath) return launch({ headless: true, executablePath })
  try {
    return await launch({ headless: true })
  } catch (error) {
    if (!isMissing(error)) throw error
    const systemBrowser = findSystemBrowser()
    if (systemBrowser) return launch({ headless: true, executablePath: systemBrowser })
    if (env.CI || env.DSB_REQUIRE_BROWSER === '1') throw new Error(NO_TEST_BROWSER, { cause: error })
    return null
  }
}
