import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { SHELL_CSS } from '../../src/client/styles.js'

const fixture = (layout, { updateButton = false, readOnly = false, dshClearance = false } = {}) => {
  const rail = layout === 'rail'
  const tile = rail
    ? '<button class="bt-row">Main</button>'
    : '<div class="bt-tile-wrap"><button class="bt-tile"><span style="height:60px"></span><span class="bt-tile-name">Main Bot</span><span class="bt-chip">Lead</span></button></div>'
  const extraStyle = dshClearance
    ? 'html[data-windows-titlebar] .bt-leftcol:not([data-left=rail]){padding-top:var(--bt-lc-clear)}'
    : ''
  const updateMarkup = updateButton ? '<button class="bt-round">Update</button>' : ''
  const readOnlyMarkup = !rail && readOnly
    ? '<div class="bt-hint bt-read-only" style="flex:none;min-height:61px">Read only workspace notice</div>'
    : ''
  return `<!doctype html><html data-windows-titlebar style="--bt-titlebar-h:52px;--bt-top-clearance:52px">
    <style>${SHELL_CSS}${extraStyle}</style>
    <div class="bt-leftcol" data-left="${layout}" style="width:${rail ? 88 : 280}px">
      <div class="bt-side${rail ? ' bt-rail' : ''}">
        ${rail ? `<div class="bt-rail-top">${updateMarkup}<button class="bt-round">Menu</button>${tile}<span class="bt-rail-sep"></span></div>` : `<div class="bt-side-top">DS Bot</div>${readOnlyMarkup}${tile}`}
        <div class="bt-list" role="region" aria-label="Bot list">
          ${Array.from({ length: 14 }, (_, i) => `<button class="bt-row">Bot ${i + 1}</button>`).join('')}
          <button class="bt-row" onclick="this.dataset.opened = 'true'">Group</button>
        </div>
        <div class="bt-leftcol-foot${rail ? ' bt-leftcol-foot-rail' : ''}">
          ${'<button class="bt-round">Tool</button>'.repeat(rail ? 4 : 2)}
        </div>
      </div>
    </div>`
}

test('short sidebars scroll to other conversations while normal-height sidebars keep the Main Bot pinned', async t => {
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  let browser
  try {
    browser = await chromium.launch({ headless: true, executablePath })
      .catch(error => { if (executablePath) throw error; return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error }) })
  } catch (error) {
    if (!process.env.CI && !executablePath && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the short sidebar regression')
      return
    }
    throw error
  }
  try {
    const page = await browser.newPage()
    for (const layout of ['open', 'drawer', 'rail']) {
      const width = layout === 'open' ? 1400 : 560
      await page.setViewportSize({ width, height: 580 })
      await page.setContent(fixture(layout))
      const list = page.getByRole('region', { name: 'Bot list' })
      const primary = page.getByRole('button', { name: layout === 'rail' ? 'Main' : 'Main Bot Lead', exact: true })
      const original = await primary.boundingBox()
      assert.ok(await list.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop }), layout)
      assert.deepEqual(await primary.boundingBox(), original, layout)

      for (const height of [420, 375, 361, 210]) {
        await page.setViewportSize({ width, height })
        await page.setContent(fixture(layout, {
          updateButton: layout === 'rail',
          readOnly: layout !== 'rail',
          dshClearance: layout !== 'rail',
        }))
        const sidebar = page.locator('.bt-side')
        assert.ok(await sidebar.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop }), `${layout}@${height}`)
        const group = page.getByRole('button', { name: 'Group', exact: true })
        await group.click({ timeout: 3000 })
        assert.equal(await group.getAttribute('data-opened'), 'true', `${layout}@${height}`)
      }
      if (layout === 'rail') {
        // Regression for the 481px-540px and 640px bands where fixed rail chrome +
        // .bt-list min-height used to overflow .bt-side or crush .bt-list to 0.
        const sidebar = page.locator('.bt-side')
        for (const [viewWidth, height] of [
          [560, 481], [560, 500], [560, 501], [560, 520], [560, 537], [560, 540], [560, 541], [560, 639], [560, 640], [560, 679], [560, 680],
          [1000, 481], [1000, 520], [1000, 540],
        ]) {
          await page.setViewportSize({ width: viewWidth, height })
          await page.setContent(fixture(layout, { updateButton: true }))
          const box = await list.boundingBox()
          assert.ok(box && box.height >= 48, `rail@${viewWidth}x${height} keeps a usable Bot list (${box?.height}px)`)
          assert.equal(await sidebar.evaluate(node => node.scrollHeight <= node.clientHeight), true, `rail@${viewWidth}x${height} never overflows .bt-side`)
          const before = await primary.boundingBox()
          assert.ok(await list.evaluate(node => { node.scrollTop = node.scrollHeight; return node.scrollTop }), `rail@${viewWidth}x${height} scrolls .bt-list`)
          assert.deepEqual(await primary.boundingBox(), before, `rail@${viewWidth}x${height} keeps Main Bot pinned`)
          const group = page.getByRole('button', { name: 'Group', exact: true })
          await group.click({ timeout: 3000 })
          assert.equal(await group.getAttribute('data-opened'), 'true', `rail@${viewWidth}x${height}`)
        }
      }
    }
  } finally {
    await browser.close()
  }
})
