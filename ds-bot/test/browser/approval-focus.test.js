import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('approval Enter shortcut requires card focus, including after expanding scrollable JSON', async t => {
  const { outputFiles } = await build({
    stdin: { resolveDir: fileURLToPath(new URL('../..', import.meta.url)), contents: `
      import { createElement as h } from 'react'
      import { createRoot } from 'react-dom/client'
      import { ToolApprovalCard } from './src/client/approval-card.js'
      import { DEEP_VIEW_CSS } from './src/client/ui/deep-view.js'
      document.head.appendChild(document.createElement('style')).textContent = DEEP_VIEW_CSS
      window.answers = []
      const code = JSON.stringify(Array.from({ length: 160 }, (_, i) => i), null, 2)
      createRoot(document.body.appendChild(document.createElement('main'))).render(h(ToolApprovalCard, {
        approval: { id: 'managed', tool: 'plugin_manager', detail: { code } }, shortcuts: true,
        onAnswer: answer => window.answers.push(answer),
      }))` },
    bundle: true, write: false, platform: 'browser',
  })
  const browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ channel: 'chrome', headless: true }))
  t.after(() => browser.close())
  t.diagnostic(browser.version())
  const page = await browser.newPage()
  page.setDefaultTimeout(5000)
  await page.addScriptTag({ content: outputFiles[0].text })
  const card = page.locator('[data-approval-card]')
  const toggle = card.locator('.dsb-tool-fold')
  await toggle.focus()
  await page.keyboard.press('Enter')
  await card.locator('[aria-expanded=true]').waitFor()
  await page.keyboard.press('Shift+Tab')
  assert.ok(await card.locator('pre').evaluate(el => el === document.activeElement && el.scrollHeight > el.clientHeight))
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.answers), [])
  await card.getByRole('button', { name: /Reject/ }).focus()
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.answers), ['reject'])
  await page.reload()
  await page.addScriptTag({ content: outputFiles[0].text })
  await card.focus()
  await page.keyboard.press('Enter')
  assert.deepEqual(await page.evaluate(() => window.answers), ['allow'])
})
