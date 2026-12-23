import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

// Exercise the desktop wrapper and the shared panel's fallback effects together.
// Classic has no Details view. Losing a pending tab would close the whole panel.
test('Classic keeps a pending workspace until its last tab really disappears', async (t) => {
  const root = fileURLToPath(new URL('../..', import.meta.url))
  const bundle = await build({
    stdin: {
      resolveDir: root,
      contents: `
        import { createElement as h, useEffect } from 'react'
        import { createRoot } from 'react-dom/client'
        import { createBotPanel } from '../app/ui/src/lazy-client/browser-pane.js'
        import * as builders from '../app/ui/src/right-panel-tabs.js'
        const root = createRoot(document.getElementById('root'))
        const actions = {
          closePanel: () => window.events.push('closed'),
          setPanelView: view => window.events.push(view),
        }
        const Panel = createBotPanel(() => new Promise(resolve => {
          window.finishLoad = () => resolve(builders)
        }))
        const empty = select => select({})
        function Frame({ open }) {
          useEffect(() => { window.events.push(open ? 'mounted' : 'empty') }, [open])
          return h(Panel, {
            pane: { id: 'classic', view: 'workspace' }, room: 960,
            roster: { byId: {}, roomsById: {} }, actions,
            useBrowserTabs: empty, useBrowserPages: empty,
            workspace: {
              panel: open ? { tabs: ['files'], tab: 'files' } : null,
              hasSubjectDetails: false, render: id => 'Workspace: ' + id,
            },
          })
        }
        window.events = []
        window.openPanel = open => root.render(h(Frame, { open }))
        window.openPanel(true)
      `,
    },
    bundle: true, platform: 'browser', write: false,
    alias: {
      react: root + '/node_modules/react',
      'react-dom': root + '/node_modules/react-dom',
      '@deepseek-ai/dsh-client-ui-primitives': root + '/test/fixtures/side-app/reader-browser-primitives.js',
    },
    define: { 'process.env.NODE_ENV': '"test"' },
  })
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: bundle.outputFiles[0].text })
  await page.waitForFunction(() => window.events.includes('mounted') && !!window.finishLoad)
  assert.deepEqual(await page.evaluate(() => window.events), ['mounted'])
  assert.equal(await page.locator('.bt-panel-workspace').textContent(), 'Workspace: files')
  await page.evaluate(() => window.finishLoad())
  await page.waitForSelector('.bt-panel [role="tab"] svg')
  assert.deepEqual(await page.evaluate(() => window.events), ['mounted'])
  await page.evaluate(() => window.openPanel(false))
  await page.waitForFunction(() => window.events.includes('empty'))
  assert.ok((await page.evaluate(() => window.events)).includes('closed'))
  assert.deepEqual(errors, [])
})
