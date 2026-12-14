import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

test('Back to DS Bot gets its own row only in the expanded Agent footer (#3920)', async t => {
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  })
  t.after(() => browser.close())
  const page = await browser.newPage()
  // DSH renders the slot with display:contents. The desktop app mounts the button directly.
  await page.setContent(`<!doctype html><style>
    footer {display:flex;width:264px}
  </style>
  <footer id="solo"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="shared"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="rail" style="width:56px"><div data-slot="sidebar.footer.action" style="display:contents"></div></footer>
  <footer id="desktop"></footer>`)
  const { outputFiles } = await build({
    stdin: {
      resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
      contents: `
        import { createElement as h, Fragment } from 'react'
        import { createRoot } from 'react-dom/client'
        import { BotReturn, RETURN_CSS } from './src/client/sidebar.js'
        import { DSH_RETURN_CSS } from './src/client/styles-dsh.js'
        import { installCompiledStyles, RETURN_TOKENS } from './src/client/styles.js'
        installCompiledStyles(RETURN_TOKENS + RETURN_CSS + DSH_RETURN_CSS, 'return')
        for (const footer of document.querySelectorAll('footer')) {
          const button = h(BotReturn, {
            wide: footer.id !== 'rail', useSurface: select => select({ mode: 'agent' }),
            useRoster: select => select({ ready: false }), actions: {},
          })
          const extra = footer.id === 'shared' ? h('button', null, 'Remote') : null
          createRoot(footer.firstElementChild ?? footer).render(h(Fragment, null, button, extra))
        }
      `,
    },
    bundle: true, write: false, platform: 'browser', format: 'iife',
    external: ['@deepseek-ai/dsh-client-ui-primitives'], banner: { js: 'var require = () => ({});' },
  })
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.waitForFunction(() => document.querySelectorAll('.bt-return').length === 4)
  const box = selector => page.locator(selector).boundingBox()
  const solo = await box('#solo .bt-return')
  assert.equal(solo.width, (await box('#solo')).width)
  assert.ok((await box('#shared')).y > solo.y + solo.height, 'leave space before the account row')
  for (const width of [264, 148]) {
    await page.locator('#shared').evaluate((el, px) => { el.style.width = px + 'px' }, width)
    const button = await box('#shared .bt-return')
    assert.equal(button.width, width)
    assert.ok((await box('#shared button:last-child')).y > button.y + button.height, 'leave space before the next plugin')
  }
  assert.ok((await box('#rail .bt-return')).width < (await box('#rail')).width)
  assert.ok((await box('#desktop .bt-return')).width < (await box('#desktop')).width)
})
