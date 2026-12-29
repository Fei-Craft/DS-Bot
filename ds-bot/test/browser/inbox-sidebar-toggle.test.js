import assert from 'node:assert/strict'
import { test } from 'node:test'
import { chromium } from 'playwright-core'
import { SHELL_CSS } from '../../src/client/styles.js'
import { LAYER_CSS } from '../../src/client/ui/layers.js'
import { loadClientBundle, makeStatefulReact } from '../stateful-react.js'

async function loadInboxCss() {
  const code = await loadClientBundle("export { INBOX_CSS } from './src/client/inbox.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(
    mod,
    mod.exports,
    id => (id === 'react-dom' ? { createPortal: el => el } : harness.React),
  )
  return mod.exports.INBOX_CSS
}

async function launchBrowser() {
  const options = {
    headless: true,
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true }).catch(() => { throw error })
  }
}

test('collapsed sidebar toggle stays clickable over non-modal panes without covering Create Bot back button', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the sidebar toggle stacking check')
      return
    }
    throw error
  }
  t.after(() => browser.close())

  const inboxCss = await loadInboxCss()
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } })
  const baseStyles = `<style>${LAYER_CSS}\n${SHELL_CSS}\n${inboxCss}\nbody{margin:0;padding:0;}</style>`

  // 1. Non-titlebar Inbox: expand toggle sits above .bt-ib-pane and receives pointer hits.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane bt-ib-pane" style="left:0">
      <div class="bt-ib-page" role="dialog" aria-modal="true">
        <header class="bt-ib-top"><div class="bt-ib-top-in"><div class="bt-ib-head-row"><h1>Inbox</h1></div></div></header>
      </div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const inboxCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const r = toggle.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { z: getComputedStyle(toggle).zIndex, hitId: hit?.id ?? null }
  })
  assert.equal(inboxCheck.z, '46')
  assert.equal(inboxCheck.hitId, 'toggle')

  // 2. Non-titlebar ExchangeDialog (non-modal .bt-pane): expand toggle lifts above pane and receives hits.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane bt-exchange" style="left:0">
      <div class="bt-dialog" role="dialog">
        <div class="bt-head"><span class="bt-pill">Bot A ⇄ Bot B</span></div>
      </div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const exchangeCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const r = toggle.getBoundingClientRect()
    const hit = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)
    return { z: getComputedStyle(toggle).zIndex, hitId: hit?.id ?? null }
  })
  assert.equal(exchangeCheck.z, '46')
  assert.equal(exchangeCheck.hitId, 'toggle')

  // 3. Non-titlebar CreateBot (blocking aria-modal .bt-pane): toggle stays below pane; Back button receives clicks.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane" style="left:0">
      <div class="bt-create" role="dialog" aria-modal="true">
        <div class="bt-create-head">
          <button type="button" id="back" class="bt-icon-btn" aria-label="Back to new chat" style="width:28px;height:28px">←</button>
          <span class="bt-create-title">Create Bot</span>
          <button type="button" id="close" class="bt-icon-btn" aria-label="Close" style="width:28px;height:28px">×</button>
        </div>
      </div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const createBotCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const back = document.getElementById('back')
    const br = back.getBoundingClientRect()
    const tr = toggle.getBoundingClientRect()
    return {
      toggleZ: getComputedStyle(toggle).zIndex,
      backHitId: document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)?.id ?? null,
      togglePointHitId: document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2)?.id ?? null,
    }
  })
  assert.equal(createBotCheck.toggleZ, '30', 'blocking aria-modal pane must keep non-titlebar toggle below pane')
  assert.equal(createBotCheck.backHitId, 'back', 'Create Bot back button must receive pointer clicks without obstruction')
  assert.notEqual(createBotCheck.togglePointHitId, 'toggle', 'toggle must not intercept clicks over blocking Create Bot modal')

  // 4. Non-titlebar NewChat (blocking aria-modal .bt-pane): toggle stays below pane and does not cover To: header.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane" style="left:0">
      <div class="bt-newchat" role="dialog" aria-modal="true">
        <div class="bt-to-wrap"><div class="bt-to"><span id="to-label" class="bt-to-label">To:</span><input aria-label="Recipient" /></div></div>
      </div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const newChatCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const toLabel = document.getElementById('to-label')
    const lr = toLabel.getBoundingClientRect()
    return {
      toggleZ: getComputedStyle(toggle).zIndex,
      toHitId: document.elementFromPoint(lr.left + lr.width / 2, lr.top + lr.height / 2)?.id ?? null,
    }
  })
  assert.equal(newChatCheck.toggleZ, '30')
  assert.equal(newChatCheck.toHitId, 'to-label')

  // 5. Frameless titlebar mode: toggle lives in titlebar band above CreateBot caption band; both remain clickable.
  await page.setContent(`<!doctype html><html data-windows-titlebar style="--bt-titlebar-h:40px;--bt-chrome-top:0px;--bt-caption-start:0px"><head>${baseStyles}</head><body>
    <div class="bt-pane" style="left:0">
      <div class="bt-create" role="dialog" aria-modal="true">
        <div class="bt-create-head">
          <button type="button" id="back" class="bt-icon-btn" aria-label="Back to new chat" style="width:28px;height:28px">←</button>
          <span class="bt-create-title">Create Bot</span>
          <button type="button" id="close" class="bt-icon-btn" aria-label="Close" style="width:28px;height:28px">×</button>
        </div>
      </div>
    </div>
    <button type="button" id="toggle" class="bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const titlebarCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const back = document.getElementById('back')
    const tr = toggle.getBoundingClientRect()
    const br = back.getBoundingClientRect()
    return {
      toggleZ: getComputedStyle(toggle).zIndex,
      toggleHitId: document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2)?.id ?? null,
      backHitId: document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)?.id ?? null,
    }
  })
  assert.equal(titlebarCheck.toggleZ, '46')
  assert.equal(titlebarCheck.toggleHitId, 'toggle')
  assert.equal(titlebarCheck.backHitId, 'back')

  // 6. Non-titlebar Inbox with a nested non-leaving unportaled aria-modal dialog:
  //    toggle stays below .bt-ib-pane (z=30) and must not intercept pointer hits;
  //    once the nested dialog is marked data-leaving, toggle lifts back to z=46.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane bt-ib-pane" style="left:0">
      <div class="bt-ib-page" role="dialog" aria-modal="true">
        <header class="bt-ib-top"><div class="bt-ib-top-in"><div class="bt-ib-head-row"><h1>Inbox</h1></div></div></header>
      </div>
      <div id="nested-modal" role="dialog" aria-modal="true" style="position:absolute;inset:0;background:rgba(0,0,0,.3)"></div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const nestedModalCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const modal = document.getElementById('nested-modal')
    const r = toggle.getBoundingClientRect()
    const active = {
      z: getComputedStyle(toggle).zIndex,
      hitId: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id ?? null,
    }
    modal.setAttribute('data-leaving', 'true')
    const leaving = {
      z: getComputedStyle(toggle).zIndex,
      hitId: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id ?? null,
    }
    return { active, leaving }
  })
  assert.equal(nestedModalCheck.active.z, '30', 'nested non-leaving aria-modal inside .bt-ib-pane must keep toggle at z-index 30')
  assert.notEqual(nestedModalCheck.active.hitId, 'toggle', 'toggle must not intercept pointer hits over nested aria-modal in .bt-ib-pane')
  assert.equal(nestedModalCheck.leaving.z, '46', 'leaving nested modal must allow toggle to lift back over .bt-ib-pane')
  assert.equal(nestedModalCheck.leaving.hitId, 'toggle')

  // 7. Non-titlebar Inbox with a nested non-leaving unportaled role="alertdialog":
  //    toggle stays below .bt-ib-pane (z=30) and must not intercept pointer hits.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane bt-ib-pane" style="left:0">
      <div class="bt-ib-page" role="dialog" aria-modal="true">
        <header class="bt-ib-top"><div class="bt-ib-top-in"><div class="bt-ib-head-row"><h1>Inbox</h1></div></div></header>
      </div>
      <div id="nested-alert" role="alertdialog" style="position:absolute;inset:0;background:rgba(0,0,0,.3)"></div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const nestedAlertCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const r = toggle.getBoundingClientRect()
    return {
      z: getComputedStyle(toggle).zIndex,
      hitId: document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)?.id ?? null,
    }
  })
  assert.equal(nestedAlertCheck.z, '30', 'nested non-leaving alertdialog inside .bt-ib-pane must keep toggle at z-index 30')
  assert.notEqual(nestedAlertCheck.hitId, 'toggle', 'toggle must not intercept pointer hits over nested alertdialog in .bt-ib-pane')

  // 8. Non-titlebar Inbox coexisting with a sibling blocking CreateBot .bt-pane:
  //    .bt-ib-pane presence must not override the blocking-modal guard; toggle stays at z=30
  //    and Create Bot's Back button receives clicks unobstructed.
  await page.setContent(`<!doctype html><html><head>${baseStyles}</head><body>
    <div class="bt-pane bt-ib-pane" style="left:0">
      <div class="bt-ib-page" role="dialog" aria-modal="true">
        <header class="bt-ib-top"><div class="bt-ib-top-in"><div class="bt-ib-head-row"><h1>Inbox</h1></div></div></header>
      </div>
    </div>
    <div class="bt-pane" style="left:0">
      <div class="bt-create" role="dialog" aria-modal="true">
        <div class="bt-create-head">
          <button type="button" id="back" class="bt-icon-btn" aria-label="Back to new chat" style="width:28px;height:28px">←</button>
          <span class="bt-create-title">Create Bot</span>
          <button type="button" id="close" class="bt-icon-btn" aria-label="Close" style="width:28px;height:28px">×</button>
        </div>
      </div>
    </div>
    <button type="button" id="toggle" class="bt-round bt-title-toggle" data-left="hidden" aria-label="Expand sidebar">T</button>
  </body></html>`)

  const siblingCreateBotCheck = await page.evaluate(() => {
    const toggle = document.getElementById('toggle')
    const back = document.getElementById('back')
    const br = back.getBoundingClientRect()
    const tr = toggle.getBoundingClientRect()
    return {
      toggleZ: getComputedStyle(toggle).zIndex,
      backHitId: document.elementFromPoint(br.left + br.width / 2, br.top + br.height / 2)?.id ?? null,
      togglePointHitId: document.elementFromPoint(tr.left + tr.width / 2, tr.top + tr.height / 2)?.id ?? null,
    }
  })
  assert.equal(siblingCreateBotCheck.toggleZ, '30', 'sibling blocking CreateBot .bt-pane alongside .bt-ib-pane must keep toggle at z-index 30')
  assert.equal(siblingCreateBotCheck.backHitId, 'back', 'Create Bot back button must remain clickable when .bt-ib-pane is also mounted')
  assert.notEqual(siblingCreateBotCheck.togglePointHitId, 'toggle', 'toggle must not intercept pointer hits over sibling Create Bot modal')
})
