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
          browserEnsure: () => {}, browserShow: () => {},
          closePanel: () => window.events.push('closed'),
          setPanelView: view => window.events.push(view),
        }
        const Panel = createBotPanel(() => new Promise(resolve => {
          window.finishLoad = () => resolve(builders)
        }))
        const Failed = createBotPanel(() => {
          window.attempts++
          return Promise.reject(new Error('unavailable'))
        })
        const empty = select => select({})
        function Frame({ open, stale, subject, fail }) {
          useEffect(() => { window.events.push(open ? 'mounted' : 'empty') }, [open])
          return h(fail ? Failed : Panel, {
            pane: { id: 'classic', view: 'workspace', collapseEmpty: stale }, room: 960,
            roster: { browser: true, byId: subject ? { classic: { id: 'classic', name: 'Bot' } } : {}, roomsById: {} }, actions,
            useBrowserTabs: select => select(stale ? { classic: { ids: ['kept'], active: 'kept' } } : {}), useBrowserPages: empty,
            workspace: {
              browserId: stale ? 'classic' : null,
              panel: stale ? { tabs: ['plugin:gone', 'preview:gone', 'changes'], tab: 'changes' } : open ? { tabs: ['files'], tab: 'files' } : null,
              hasSubjectDetails: subject, render: id => 'Workspace: ' + id,
            },
          })
        }
        window.events = []
        window.openPanel = (open, stale = false) => root.render(h(Frame, { open, stale }))
        window.restore = fail => {
          window.events = []
          window.attempts = 0
          root.render(h(Frame, { open: true, stale: true, subject: true, fail }))
        }
        window.openPanel(true)
      `,
    },
    bundle: true, platform: 'browser', write: false,
    alias: {
      react: root + '/node_modules/react',
      'react-dom': root + '/node_modules/react-dom',
      '@deepseek-ai/dsh-client-ui-primitives': root + '/test/fixtures/side-app/reader-browser-primitives.js',
    },
    plugins: [{
      name: 'record-details',
      setup(plugin) {
        plugin.onLoad({ filter: /details-drawer[.]js$/ }, () => ({
          contents: 'export function DetailsDrawer() { window.events.push("details"); return null }',
        }))
      },
    }],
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
  // A retained but unvisited browser must not reopen a temporary workspace
  // when every raw tab is filtered out by the loaded builders.
  await page.evaluate(() => { window.events = []; window.openPanel(true, true) })
  await page.waitForFunction(() => window.events.includes('closed') || window.events.includes('browser'))
  assert.deepEqual(await page.evaluate(() => window.events.filter(event => event !== 'mounted')), ['closed'])
  await page.evaluate(() => window.restore(false))
  await page.waitForFunction(() => window.events.includes('closed'))
  const resolved = await page.evaluate(() => window.events)
  await page.evaluate(() => window.restore(true))
  await page.waitForFunction(() => window.attempts === 3)
  await page.waitForFunction(() => window.events.includes('closed'))
  const exhausted = await page.evaluate(() => window.events)
  assert.deepEqual({ resolved, exhausted }, { resolved: ['closed'], exhausted: ['closed'] })
  assert.deepEqual(errors, [])
})
