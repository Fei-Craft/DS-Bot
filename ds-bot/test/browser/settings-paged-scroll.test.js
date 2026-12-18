import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

// Real-Chromium interaction regression for the settings independent-page + boundary
// detent engine. The fixture mounts PagedScrollStage exactly the way settings.js does:
// one active sub-page in the stage at a time, `openSettings` switching the route.
const { outputFiles } = await build({
  stdin: {
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
    contents: `
      import { createElement as h, useEffect, useRef, useState } from 'react'
      import { createRoot } from 'react-dom/client'
      import { PagedScrollStage } from './src/client/settings-paged-scroll.js'
      import { SHELL_CSS, botOwnCss } from './src/client/styles.js'

      const PAGES = [
        ['bots', 'Bots'],
        ['groups', 'Group chats'],
        ['schedules', 'Scheduled tasks'],
      ]
      // Per-page content shapes: tall (scrollable), short (fits), and one with inner
      // scrollers + an in-flow overlay menu so hijack protection can be exercised.
      function PageContent({ pageKey }) {
        if (pageKey === 'schedules') {
          return h('div', { className: 'bt-set-section' },
            h('p', null, 'Short page content'),
            h('textarea', { id: 'inner-notes', defaultValue: 'line\\n'.repeat(60), style: { height: '90px', width: '100%' } }),
            h('div', { role: 'menu', id: 'inline-menu', style: { height: '70px', overflowY: 'auto', border: '1px solid gray' } },
              Array.from({ length: 30 }, (_, i) => h('div', { key: i, role: 'menuitem' }, 'Menu row ' + i))))
        }
        const rows = pageKey === 'groups' ? 8 : 60
        return h('div', { className: 'bt-set-section' },
          Array.from({ length: rows }, (_, i) => h('p', { key: i, style: { margin: '0 0 18px' } }, pageKey + ' row ' + i)))
      }

      function Fixture() {
        const scrollRef = useRef(null)
        const [currentKey, setCurrentKey] = useState('bots')
        const [flips, setFlips] = useState([])
        const [detent, setDetent] = useState(null)
        const openSettings = (key) => setCurrentKey(key)
        const step = (dir) => {
          const index = PAGES.findIndex(([key]) => key === currentKey)
          const next = PAGES[index + dir]
          if (!next) return false
          setFlips(list => [...list, currentKey + '>' + next[0]])
          openSettings(next[0])
          return true
        }
        // Expose a probe for the tests: current page, flip log, scroll metrics.
        useEffect(() => {
          window.__probe = () => ({
            page: currentKey,
            flips: [...flips],
            detent: detent ? { ...detent } : null,
            scrollTop: scrollRef.current ? scrollRef.current.scrollTop : -1,
            scrollHeight: scrollRef.current ? scrollRef.current.scrollHeight : -1,
            clientHeight: scrollRef.current ? scrollRef.current.clientHeight : -1,
          })
        })
        return h('div', { className: 'bt-ui-dialog bt-settings', style: { width: '760px', height: '480px', display: 'flex' } },
          h('main', { className: 'bt-settings-main', style: { width: '100%' } },
            h('div', { className: 'bt-settings-head' }, h('h2', null, 'Team')),
            h('div', { className: 'bt-settings-anchors-wrap', 'data-detent-dir': detent ? (detent.dir > 0 ? 'next' : 'prev') : undefined },
              h('div', { className: 'bt-settings-anchors', role: 'tablist' },
                PAGES.map(([key, label]) => {
                  const isTarget = detent?.targetKey === key
                  const progress = isTarget ? Math.max(0, Math.min(1, detent.progress ?? 0)) : 0
                  return h('button', {
                    key,
                    id: 'bt-anchor-' + key,
                    type: 'button',
                    role: 'tab',
                    className: 'bt-anchor',
                    'aria-selected': currentKey === key,
                    'data-detent-target': isTarget ? (detent.dir > 0 ? 'next' : 'prev') : undefined,
                    'data-detent-ready': isTarget && detent.ready ? '' : undefined,
                    style: isTarget ? { '--bt-detent-p': progress.toFixed(3) } : undefined,
                    onClick: () => openSettings(key),
                  }, label)
                }))),
            h(PagedScrollStage, {
              scrollRef,
              pages: PAGES,
              currentKey,
              scrollKey: currentKey,
              enabled: true,
              groupLabel: 'Team',
              onStep: step,
              onSelect: openSettings,
              onDetentChange: setDetent,
            },
              h('div', {
                key: currentKey,
                ref: scrollRef,
                role: 'tabpanel',
                className: 'bt-settings-scroll bt-settings-page bt-settings-parts',
                'data-page': currentKey,
              },
              h(PageContent, { pageKey: currentKey }))),
            h('output', { id: 'current-page' }, currentKey)))
      }

      const style = document.createElement('style')
      style.textContent = botOwnCss(SHELL_CSS)
      document.head.append(style)
      createRoot(document.getElementById('root')).render(h(Fixture))
    `,
  },
  bundle: true,
  format: 'iife',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
})

const probe = page => page.evaluate(() => window.__probe())
const detent = page => page.locator('.bt-paged-detent')
const activePanel = page => page.locator('.bt-settings-scroll[data-page]')

// Dispatches one cancelable wheel event of `deltaY` at `target` (default the panel
// itself). Synthetic events are non-scrolling, which is exactly what boundary-detent
// charging needs: the page stays clamped at its edge while the engine decides.
async function push(page, deltaY, { times = 1, gapMs = 45, selector = null, x = 200, y = 200 } = {}) {
  await page.evaluate(async ({ deltaY, times, gapMs, selector, x, y }) => {
    const panel = document.querySelector('.bt-settings-scroll')
    const target = selector ? document.querySelector(selector) : panel
    const fire = () => {
      const event = new WheelEvent('wheel', {
        deltaY, deltaX: 0, deltaMode: 0, bubbles: true, cancelable: true,
        clientX: x, clientY: y,
      })
      target.dispatchEvent(event)
    }
    for (let i = 0; i < times; i += 1) {
      fire()
      if (i + 1 < times) await new Promise(resolve => setTimeout(resolve, gapMs))
    }
  }, { deltaY, times, gapMs, selector, x, y })
}

// A trackpad-style flick: many small deltas in a dense continuous stream. This is
// deliberately different from discrete mouse notches (large deltas, wide gaps): the
// engine must absorb the continuous stream's inertia tail at the boundary, while
// discrete notches are intentional input that may charge the detent.
async function scrollPanelToBottom(page) {
  const box = await activePanel(page).boundingBox()
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
  for (let i = 0; i < 85; i += 1) {
    await page.mouse.wheel(0, 34)
    await page.waitForTimeout(8)
  }
  await page.waitForFunction(() => {
    const el = document.querySelector('.bt-settings-scroll')
    return el.scrollHeight - el.clientHeight - el.scrollTop < 2
  })
}

async function launch(t) {
  let browser
  const executablePath = process.env.BROWSER_EXECUTABLE_PATH
  try {
    browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) })
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      browser = await chromium.launch({ channel: 'chrome', headless: true }).catch(() => {
        t.skip('Chromium or Chrome is required for the paged scroll regression')
        return null
      })
      if (!browser) return null
    } else throw error
  }
  t.after(() => browser.close())
  return browser
}

async function openFixture(t, { reducedMotion = 'reduce' } = {}) {
  const browser = await launch(t)
  if (!browser) return null
  const page = await browser.newPage({ viewport: { width: 900, height: 620 }, reducedMotion })
  page.setDefaultTimeout(4000)
  await page.setContent('<div id="root"></div>')
  await page.addScriptTag({ content: outputFiles[0].text })
  await page.locator('.bt-settings-scroll[data-page="bots"]').waitFor()
  return page
}

test('independent pages render in isolation and scroll without cross-talk', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    assert.equal(await page.locator('.bt-set-section').count() >= 1, true)
    assert.equal((await probe(page)).page, 'bots')
    // The tall Bots page scrolls down normally, no detent appears mid-page.
    const box = await activePanel(page).boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    await page.mouse.wheel(0, 400)
    await page.waitForTimeout(120)
    const mid = await probe(page)
    assert.ok(mid.scrollTop > 100, `the page scrolled (scrollTop=${mid.scrollTop})`)
    assert.equal(mid.page, 'bots', 'no flip happens mid-page')
    assert.equal(await detent(page).count(), 0, 'no detent cue mid-page')
    assert.deepEqual(mid.flips, [])
    // Sibling pages never mount alongside: only one tabpanel exists.
    assert.equal(await page.locator('[role="tabpanel"]').count(), 1)
  } finally { await page.close() }
})

test('the inertia tail at the boundary is absorbed: a fast flick to the bottom does not flip', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await scrollPanelToBottom(page)
    // The fast flick already delivered boundary wheel events inside the settle window.
    // Give any residual tail time to play out: the page must stay put.
    await page.waitForTimeout(450)
    const after = await probe(page)
    assert.equal(after.page, 'bots', `inertia must not flip the page, got ${after.page}`)
    assert.deepEqual(after.flips, [])
  } finally { await page.close() }
})

test('pushing past the bottom detent after settling charges the cue, top tab, and page rail, then flips', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await scrollPanelToBottom(page)
    // Let the gesture fully settle past gestureGapMs + edgeSettleMs.
    await page.waitForTimeout(320)
    // The flick's momentum was absorbed by the latch; the first push after the pause
    // is the deliberate restart and charges the detent immediately.
    await push(page, 55)
    await page.waitForTimeout(60)
    assert.equal(await detent(page).count(), 1, 'the detent cue appears while charging')
    assert.equal(await detent(page).getAttribute('data-edge'), 'bottom')
    const label = await detent(page).locator('.bt-paged-detent-target').innerText()
    assert.equal(label, 'Group chats', 'the cue names the next sub-page')
    // Top sub-tab bar and right page rail stay in sync with the detent state.
    assert.equal(await page.locator('#bt-anchor-groups').getAttribute('data-detent-target'), 'next', 'target top tab reflects incoming flip')
    assert.equal(await page.locator('.bt-paged-rail').getAttribute('data-charging'), 'next', 'right page rail enters charging state')
    assert.equal(await page.locator('.bt-paged-rail-gap[data-charging="next"]').count(), 1, 'gap between current and next segment charges')
    assert.equal(await page.locator('.bt-paged-rail-item[data-page="groups"]').getAttribute('data-detent-target'), 'next')
    assert.equal(await page.locator('.bt-settings-stage').getAttribute('data-detent-dir'), 'next', 'stage carries subtle edge damping direction')
    // Keep pushing: progress grows, then the threshold flips the page.
    await push(page, 55)
    await page.waitForTimeout(60)
    const first = await probe(page)
    assert.equal(first.page, 'bots', 'still charging below the threshold')
    await push(page, 55)
    await page.waitForFunction(() => window.__probe().page === 'groups', null, { timeout: 2000 })
    const flipped = await probe(page)
    assert.equal(flipped.page, 'groups')
    assert.deepEqual(flipped.flips, ['bots>groups'])
    assert.equal(await page.locator('#bt-anchor-groups').getAttribute('data-detent-target'), null, 'detent highlight clears after flip')
    assert.equal(await page.locator('.bt-paged-rail-item[data-page="groups"]').getAttribute('data-active'), '', 'rail highlights the newly active page')
    // The new page opens cleanly at its top.
    assert.ok(flipped.scrollTop <= 1, `new page starts at top (scrollTop=${flipped.scrollTop})`)
    assert.equal((await flipped.scrollHeight) <= (await flipped.clientHeight) + 1, true, 'groups is the short page')
  } finally { await page.close() }
})

test('a hard flick on a page too short to scroll never flips or charges by itself', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    // groups fits without scrolling: sh == ch, every input lands on both boundaries.
    await page.locator('#bt-anchor-groups').click()
    await page.waitForFunction(() => window.__probe().page === 'groups')
    const metrics = await probe(page)
    assert.ok(metrics.scrollHeight - metrics.clientHeight < 2, 'groups must be non-scrollable for this test')
    // Trackpad-style dense flick straight at the boundary: no scroll events ever fire.
    const box = await activePanel(page).boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    for (let i = 0; i < 40; i += 1) {
      await page.mouse.wheel(0, 34)
      await page.waitForTimeout(8)
    }
    await page.waitForTimeout(500)
    const after = await probe(page)
    assert.equal(after.page, 'groups', `a flick on a short page must not flip, got ${after.page}`)
    assert.deepEqual(after.flips, [])
    assert.equal(await detent(page).count(), 0, 'the flick never even shows the charge cue')
    // The user then deliberately pushes after the pause: charging engages normally.
    await push(page, 105)
    await page.waitForTimeout(170)
    await push(page, 105)
    await page.waitForFunction(() => window.__probe().page === 'schedules', null, { timeout: 2000 })
    assert.deepEqual((await probe(page)).flips, ['groups>schedules'], 'deliberate pushes after the pause still flip')
  } finally { await page.close() }
})

test('the post-flip cooldown absorbs the continuing gesture so pages cannot be chain-skipped', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await scrollPanelToBottom(page)
    await page.waitForTimeout(420)
    // Deliberate pushes past the settled flick charge and flip (threshold needs two events).
    await push(page, 105)
    await page.waitForTimeout(170)
    await push(page, 105)
    await page.waitForTimeout(60)
    await push(page, 105)
    await page.waitForFunction(() => window.__probe().page === 'groups', null, { timeout: 2000 })
    // The same gesture keeps firing on the freshly mounted short page (always at boundary).
    await push(page, 105, { times: 2, gapMs: 40 })
    await page.waitForTimeout(150)
    const state = await probe(page)
    assert.equal(state.page, 'groups', `cooldown must block the chain flip, got ${state.page}`)
    assert.deepEqual(state.flips, ['bots>groups'])
    // After the gesture fully ends past the cooldown, a fresh push is absorbed once as
    // the first touch, and the restarted pushes flip normally.
    await page.waitForTimeout(1100)
    await push(page, 105)
    await page.waitForTimeout(170)
    await push(page, 105)
    await page.waitForTimeout(60)
    await push(page, 105)
    await page.waitForFunction(() => window.__probe().page === 'schedules', null, { timeout: 2000 })
    const later = await probe(page)
    assert.equal(later.page, 'schedules', 'a fresh gesture after cooldown flips normally')
  } finally { await page.close() }
})

test('pushing past the top detent flips back to the previous page', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await page.locator('#bt-anchor-groups').click()
    await page.waitForFunction(() => window.__probe().page === 'groups')
    // groups is short: atTop and atBottom both true. The first upward push is absorbed
    // as the first touch on this non-scrolling page; only the next pushes charge.
    await push(page, -105)
    await page.waitForTimeout(170)
    assert.equal(await detent(page).count(), 0, 'the first touch is absorbed even on a short page')
    await push(page, -105)
    await page.waitForTimeout(60)
    assert.equal(await detent(page).count(), 1)
    assert.equal(await detent(page).getAttribute('data-edge'), 'top')
    assert.equal(await detent(page).locator('.bt-paged-detent-target').innerText(), 'Bots')
    await push(page, -105)
    await page.waitForFunction(() => window.__probe().page === 'bots', null, { timeout: 2000 })
    assert.deepEqual((await probe(page)).flips, ['groups>bots'])
  } finally { await page.close() }
})

test('reversing direction while charging cancels the flip', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await scrollPanelToBottom(page)
    await page.waitForTimeout(320)
    await push(page, 60)
    await page.waitForTimeout(140)
    await push(page, 60)
    await page.waitForTimeout(60)
    assert.equal(await detent(page).count(), 1, 'charging shows the cue')
    assert.equal(await page.locator('#bt-anchor-groups').getAttribute('data-detent-target'), 'next')
    await push(page, -120)
    await page.waitForTimeout(140)
    assert.equal(await detent(page).count(), 0, 'the reverse cancels and hides the cue')
    assert.equal(await page.locator('#bt-anchor-groups').getAttribute('data-detent-target'), null, 'reversing clears the top tab highlight')
    await push(page, 60, { times: 2, gapMs: 40 })
    await page.waitForTimeout(200)
    assert.equal((await probe(page)).page, 'bots', 'a cancelled charge never completes the flip later')
  } finally { await page.close() }
})

test('inner scroll containers keep their own wheel input and never trigger the detent', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await page.locator('#bt-anchor-schedules').click()
    await page.waitForFunction(() => window.__probe().page === 'schedules')
    // Wheel hard downward inside the textarea: it scrolls, no detent appears.
    const area = page.locator('#inner-notes')
    const box = await area.boundingBox()
    await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2)
    for (let i = 0; i < 6; i += 1) {
      await page.mouse.wheel(0, 160)
      await page.waitForTimeout(30)
    }
    const scrolled = await area.evaluate(node => node.scrollTop)
    assert.ok(scrolled > 0, `the textarea scrolled internally (scrollTop=${scrolled})`)
    assert.equal((await probe(page)).page, 'schedules')
    // Even synthetic pushes targeted inside the textarea are treated as inner input.
    await push(page, 105, { times: 3, gapMs: 40, selector: '#inner-notes' })
    await page.waitForTimeout(120)
    assert.equal((await probe(page)).page, 'schedules', 'inner wheel input never charges the flip')
    assert.equal(await detent(page).count(), 0)
  } finally { await page.close() }
})

test('wheel input over an in-flow overlay menu never charges the detent', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    await page.locator('#bt-anchor-schedules').click()
    await page.waitForFunction(() => window.__probe().page === 'schedules')
    await push(page, 105, { times: 3, gapMs: 40, selector: '#inline-menu' })
    await page.waitForTimeout(150)
    assert.equal((await probe(page)).page, 'schedules', 'overlay wheel input stays local')
    assert.equal(await detent(page).count(), 0)
  } finally { await page.close() }
})

test('tab clicks and right page rail clicks switch pages directly with no detent involvement', async (t) => {
  const page = await openFixture(t)
  if (!page) return
  try {
    assert.equal(await page.locator('.bt-paged-rail-item').count(), 3, 'rail renders one segment per sub-page')
    assert.equal(await page.locator('.bt-paged-rail-item[data-active]').getAttribute('data-page'), 'bots')
    await page.locator('.bt-paged-rail-item[data-page="groups"]').click()
    await page.waitForFunction(() => window.__probe().page === 'groups')
    assert.equal(await page.locator('.bt-paged-rail-item[data-active]').getAttribute('data-page'), 'groups')
    assert.deepEqual((await probe(page)).flips, [], 'rail clicks switch directly without scroll flips')
    await page.locator('#bt-anchor-schedules').click()
    await page.waitForFunction(() => window.__probe().page === 'schedules')
    assert.equal(await page.locator('[role="tabpanel"]').count(), 1)
    assert.equal(await activePanel(page).getAttribute('data-page'), 'schedules')
    assert.deepEqual((await probe(page)).flips, [], 'tab switches are not scroll flips')
    // The first page of the row cannot flip backwards past its top edge.
    await page.locator('#bt-anchor-bots').click()
    await page.waitForFunction(() => window.__probe().page === 'bots')
    await push(page, -105, { times: 3, gapMs: 40 })
    await page.waitForTimeout(150)
    assert.equal((await probe(page)).page, 'bots', 'no sibling before the first page: nothing happens')
    assert.equal(await detent(page).count(), 0, 'no phantom cue at a dead end')
  } finally { await page.close() }
})
