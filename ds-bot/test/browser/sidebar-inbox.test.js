import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

async function launchBrowser(t) {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  try {
    return await chromium.launch({ headless: true, executablePath }).catch(error => {
      if (executablePath || !/not found|doesn't exist|not installed/i.test(error.message)) throw error
      return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
    })
  } catch (error) {
    if (!process.env.CI && !executablePath && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the sidebar pane regression')
      return undefined
    }
    throw error
  }
}

async function fixtureScript() {
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      contents: `
        import { createElement as h, useSyncExternalStore } from 'react'
        import { createPortal } from 'react-dom'
        import { createRoot } from 'react-dom/client'
        import { frameLayout } from './src/client/frame-layout.js'
        import { InboxPane, INBOX_CSS } from './src/client/inbox.js'
        import { NewChat } from './src/client/new-chat.js'
        import { TitleToggle } from './src/client/sidebar.js'
        import { SHELL_CSS } from './src/client/styles.js'
        import { createTeamStore } from './src/client/team-core/store.js'
        import { UI_CSS } from './src/client/ui/index.js'

        const saved = new Map()
        const storage = {
          getItem: key => saved.get(key) ?? null,
          setItem: (key, value) => saved.set(key, value),
          removeItem: key => saved.delete(key),
        }
        const store = createTeamStore({ storage })
        store.setSidebarWidth(280)
        if (!document.documentElement.hasAttribute('data-windows-titlebar')) store.toggleLeftHidden()
        const actions = { closeInbox() {}, closeOverlay() {} }
        const Pane = document.body.dataset.pane === 'inbox' ? InboxPane : NewChat

        function Fixture() {
          const pref = useSyncExternalStore(store.sidebarPref.subscribe, store.sidebarPref.getSnapshot)
          const layout = frameLayout({ viewport: innerWidth, sidebarWidth: store.layout.getSnapshot().width, pref })
          return h('div', null,
            h(TitleToggle, { hidden: layout.left === 'hidden', mode: layout.left, onToggle: () => store.toggleLeftHidden() }),
            createPortal(h(Pane, { paneLeft: layout.column, mode: 'chat', modal: true, roster: store.roster.getSnapshot(), actions }), document.body))
        }

        const style = document.createElement('style')
        style.textContent = UI_CSS + SHELL_CSS + INBOX_CSS + '*{animation:none!important;transition:none!important}'
        document.head.append(style)
        createRoot(document.getElementById('root')).render(h(Fixture))
      `,
    },
    bundle: true, format: 'iife', platform: 'browser', write: false, logLevel: 'silent',
    alias: {
      '@deepseek-ai/dsh-client-ui-primitives': fileURLToPath(new URL('../fixtures/side-app/reader-browser-primitives.js', import.meta.url)),
      '@deepseek-ai/dsh-llm/assistant-stream': fileURLToPath(import.meta.resolve('@deepseek-ai/dsh-llm/assistant-stream')),
    },
  })
  return outputFiles[0].text
}

test('the collapsed sidebar toggle stays accessible above pane overlays (#4117)', { timeout: 30_000 }, async (t) => {
  const browser = await launchBrowser(t)
  if (!browser) return
  t.after(() => browser.close())
  const script = await fixtureScript()

  for (const [os, captionStart, pane, heading] of [
    ['windows', 0, 'inbox'],
    ['macos', 76, 'inbox'],
    ['windows', 0, 'new-chat'],
    ['web', 0, 'inbox', 'h1'],
    ['web', 0, 'new-chat', '.bt-to-label'],
  ]) {
    await t.test(`${os}: ${pane}`, async () => {
      const titlebar = os !== 'web'
      const page = await browser.newPage({ viewport: { width: titlebar ? 1280 : 720, height: 800 } })
      page.setDefaultTimeout(2500)
      try {
        await page.route('http://sidebar.test/', route => route.fulfill({
          contentType: 'text/html',
          body: `<!doctype html><html ${titlebar ? 'data-windows-titlebar' : ''} style="--bt-titlebar-h:52px;--bt-caption-start:${captionStart}px">
            <body data-bt-os="${os}" data-pane="${pane}"><div id="root"></div></body></html>`,
        }))
        await page.goto('http://sidebar.test/')
        await page.addScriptTag({ content: script })
        const expand = page.getByRole('button', { name: 'Expand sidebar' })
        const collapse = page.getByRole('button', { name: 'Collapse sidebar' })
        const overlay = page.locator('body > .bt-pane')
        if (titlebar) await collapse.click()
        await expand.waitFor()
        assert.equal(await overlay.evaluate(node => node.getBoundingClientRect().left), 0)
        if (titlebar) {
          assert.deepEqual(await overlay.evaluate(node => {
            const band = getComputedStyle(node, '::before')
            return [band.left, band.right, band.getPropertyValue('app-region')]
          }), [`${captionStart + 40}px`, '0px', 'drag'])
        } else {
          const [label, opener] = await Promise.all([overlay.locator(heading).boundingBox(), expand.boundingBox()])
          assert.ok(label.x >= opener.x + opener.width, 'the heading starts beyond the sidebar opener')
        }

        for (const layer of ['CONSOLE', 'PALETTE', 'MODAL']) {
          const hit = await expand.evaluate((button, layer) => {
            const mask = document.createElement('div')
            mask.className = 'bt-ui-dialog-mask'
            mask.dataset.layer = layer
            document.body.append(mask)
            const rect = button.getBoundingClientRect()
            const covered = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === mask
            mask.remove()
            return covered
          }, layer)
          assert.ok(hit, `${layer} still covers the toggle`)
        }

        await expand.click()
        assert.equal(await overlay.evaluate(node => node.getBoundingClientRect().left), 280)
        if (titlebar) {
          assert.equal(await overlay.evaluate(node => getComputedStyle(node, '::before').left), '0px')
        }
      } finally {
        await page.close()
      }
    })
  }
})
