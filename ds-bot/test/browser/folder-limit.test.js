import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('the folder limit stays visible until a selection is removed (#4033)', async t => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  }).catch(error => {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  })
  t.after(() => browser.close())
  const page = await browser.newPage({ viewport: { width: 800, height: 540 }, reducedMotion: 'reduce' })
  await page.setContent('<!doctype html><div id="root"></div>')
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      contents: `
        import { createElement as h } from 'react'
        import { createRoot } from 'react-dom/client'
        import { FolderMenu, FOLDER_CSS } from './src/client/folder-menu.js'
        import { MODEL_CSS } from './src/client/model-menu.js'
        import { SHELL_CSS, installCompiledStyles } from './src/client/styles.js'
        installCompiledStyles(SHELL_CSS + MODEL_CSS + FOLDER_CSS, 'folders')
        const folders = Array.from({ length: 24 }, (_, i) => '/Project-' + (i + 1))
        createRoot(document.getElementById('root')).render(h(FolderMenu, {
          group: true, multiple: true, value: folders[0], extraDirs: folders.slice(1, 9),
          actions: {
            folders: async () => ({ folders }),
            folderList: async () => ({ path: '/Other', entries: [{ name: 'Child', path: '/Other/Child' }] }),
          }, onCommit() {},
        }))
      `,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    external: ['@deepseek-ai/dsh-client-ui-primitives'], banner: { js: 'var require = () => ({});' },
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.locator('.bt-folder-trigger').click()
  const menu = page.locator('.bt-folder-menu')
  const row = n => menu.getByRole('menuitemcheckbox').filter({ hasText: 'Project-' + n }).first()
  const next = row(10)
  await next.evaluate(el => el.scrollIntoView({ block: 'center' }))
  assert.equal(await next.isDisabled(), true)
  const hint = menu.locator('.bt-folder-limit')
  const bounds = await menu.boundingBox()
  const box = await hint.boundingBox()
  assert.ok(box.y >= bounds.y && box.y + box.height <= bounds.y + bounds.height)
  // A wrapped notice can be taller than the space reserved for two lines.
  await hint.evaluate(el => { el.style.fontSize = '20px'; el.style.lineHeight = '26px' })
  await next.evaluate(el => el.scrollIntoView({ block: 'end' }))
  const tall = await hint.boundingBox()
  const item = await next.boundingBox()
  assert.ok(tall.height > 60)
  assert.ok(item.y + item.height <= tall.y + 1, 'the notice must not cover the scrolled row')
  await next.hover()
  assert.notEqual(await next.evaluate(el => getComputedStyle(el).cursor), 'pointer')
  await row(9).click()
  await hint.waitFor({ state: 'hidden' })
  assert.equal(await next.isEnabled(), true)
  await next.click()
  assert.equal(await next.getAttribute('aria-checked'), 'true')
  await hint.waitFor()

  await menu.getByRole('menuitem', { name: /Browse folders/ }).click()
  for (const selector of ['.bt-folder-pick-toggle', '.bt-folder-use']) {
    const button = menu.locator(selector)
    await button.waitFor()
    assert.equal(await button.isDisabled(), true)
    assert.equal(await button.evaluate(el => getComputedStyle(el).opacity), '0.6')
  }
  await hint.waitFor()
})
