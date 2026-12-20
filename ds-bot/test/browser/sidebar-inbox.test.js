import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { loadClientBundle, makeStatefulReact } from '../stateful-react.js'

test('the collapsed sidebar toggle stays clickable above the Inbox (#4117)', async (t) => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  const browser = await chromium.launch({ headless: true, executablePath }).catch(error => {
    if (executablePath) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  })
  t.after(() => browser.close())
  const code = await loadClientBundle(`
    export { SHELL_CSS } from './src/client/styles.js'
    export { INBOX_CSS } from './src/client/inbox.js'
    export { LAYER_CSS } from './src/client/ui/layers.js'
    export { DIALOG_CSS } from './src/client/ui/dialog.js'
  `)
  const mod = { exports: {} }
  const { React } = makeStatefulReact()
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => React)
  const { LAYER_CSS, SHELL_CSS, INBOX_CSS, DIALOG_CSS } = mod.exports
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })

  for (const [os, captionStart] of [['windows', 0], ['macos', 76]]) {
    await page.setContent(`<!doctype html><html data-windows-titlebar style="--bt-titlebar-h:52px;--bt-caption-start:${captionStart}px">
      <head><style>${LAYER_CSS + SHELL_CSS + INBOX_CSS + DIALOG_CSS}</style></head>
      <body data-bt-os="${os}">
        <button class="bt-title-toggle" data-left="wide">Toggle sidebar</button>
        <div class="bt-pane bt-ib-pane" style="left:260px"></div>
      </body></html>`)
    await page.evaluate(() => {
      const toggle = document.querySelector('.bt-title-toggle')
      const inbox = document.querySelector('.bt-ib-pane')
      toggle.addEventListener('click', () => {
        const hidden = toggle.dataset.left !== 'hidden'
        toggle.dataset.left = hidden ? 'hidden' : 'wide'
        inbox.style.left = hidden ? '0px' : '260px'
      })
    })

    const toggle = page.getByRole('button', { name: 'Toggle sidebar' })
    const inbox = page.locator('.bt-ib-pane')
    await toggle.click()
    assert.equal(await inbox.evaluate(node => node.getBoundingClientRect().left), 0, os)
    assert.deepEqual(await inbox.evaluate(node => {
      const band = getComputedStyle(node, '::before')
      return [band.left, band.right, band.getPropertyValue('app-region')]
    }), [`${captionStart + 40}px`, '0px', 'drag'], os)
    await toggle.click({ timeout: 1500 })
    assert.equal(await inbox.evaluate(node => node.getBoundingClientRect().left), 260, os)
    assert.equal(await inbox.evaluate(node => getComputedStyle(node, '::before').left), '0px', os)

    await toggle.click()
    for (const layer of ['CONSOLE', 'PALETTE', 'MODAL']) {
      const hit = await toggle.evaluate((button, layer) => {
        const mask = document.createElement('div')
        mask.className = 'bt-ui-dialog-mask'
        mask.dataset.layer = layer
        document.body.append(mask)
        const rect = button.getBoundingClientRect()
        const covered = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2) === mask
        mask.remove()
        return covered
      }, layer)
      assert.ok(hit, `${os}: ${layer} still covers the toggle`)
    }
  }
})
