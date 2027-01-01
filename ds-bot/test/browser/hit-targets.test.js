import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const PLUGIN = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const pluginRequire = createRequire(import.meta.url)
const React = pluginRequire('react')
const { renderToStaticMarkup } = pluginRequire('react-dom/server')

async function loadClientModules() {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { SHELL_CSS } from './src/client/styles.js'",
        "export { UI_CSS, Switch, SearchInput, IslandPager } from './src/client/ui/index.js'",
        "export { BOT_SETTINGS_CSS } from './src/client/bot-settings.js'",
        "export { FOLDER_CSS } from './src/client/folder-menu.js'",
        "export { SIDEBAR_CSS } from './src/client/sidebar.js'",
        "export { ContextMenu } from './src/client/context-menu.js'",
        "export { APPEARANCE_PAGE_CSS } from './src/client/appearance-page.js'",
        "export { AccentSwatches } from './src/client/theme-card.js'",
        "export { SETTINGS_INTENT_CSS } from './src/client/settings-intent.js'",
        "export { USAGE_CSS, ModelColorSwatches } from './src/client/usage-page.js'",
        "export { SPRING_TAP } from './src/client/springs.js'",
      ].join('\n'),
      resolveDir: PLUGIN,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
  })
  const primitives = new Proxy({}, { get: () => () => null })
  const mod = { exports: {} }
  const req = (id) => {
    if (id === 'react') return React
    if (id === 'react-dom') return { createPortal: x => x }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${id}`)
  }
  runInNewContext(`(function(require, module, exports){${outputFiles[0].text}})`, {
    console, setTimeout, clearTimeout, URL, URLSearchParams,
  })(req, mod, mod.exports)
  return mod.exports
}

const client = await loadClientModules()

const renderedSwatchesHtml = renderToStaticMarkup(
  React.createElement(client.AccentSwatches, { value: null, fallback: '#4d6bfe', pick: () => {} }),
)
const renderedModelSwatchesHtml = renderToStaticMarkup(
  React.createElement(client.ModelColorSwatches, { value: null, defaultInk: 'deepseek', onPick: () => {} }),
)
const renderedSectionMenuHtml = renderToStaticMarkup(
  React.createElement(client.ContextMenu, {
    menu: { kind: 'section', id: 's1', x: 0, y: 0 },
    roster: { sections: [{ id: 's1', name: 'Work', color: null }], bots: [], rooms: [], byId: {}, roomsById: {} },
    actions: { closeMenu: () => {} },
  }),
)
const renderedSwitchHtml = renderToStaticMarkup(
  React.createElement(client.Switch, { on: true, onChange: () => {}, label: 'Toggle' }),
)
const renderedSearchHtml = renderToStaticMarkup(
  React.createElement(client.SearchInput, { value: 'hello', onChange: () => {}, placeholder: 'Search' }),
)
const renderedIslandPagerHtml = renderToStaticMarkup(
  React.createElement(client.IslandPager, {
    count: 5,
    index: 0,
    onStep: () => {},
    onSelect: () => {},
  }),
)

async function launchBrowser() {
  const options = {
    headless: true,
    args: ['--no-sandbox'],
    ...(process.env.BROWSER_EXECUTABLE_PATH ? { executablePath: process.env.BROWSER_EXECUTABLE_PATH } : {}),
  }
  try {
    return await chromium.launch(options)
  } catch (error) {
    if (process.env.BROWSER_EXECUTABLE_PATH) throw error
    return chromium.launch({ channel: 'chrome', headless: true, args: ['--no-sandbox'] }).catch(() => { throw error })
  }
}

const mainHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>${client.SHELL_CSS}</style>
<style>${client.UI_CSS}</style>
<style>${client.BOT_SETTINGS_CSS}</style>
<style>${client.FOLDER_CSS}</style>
<style>${client.SIDEBAR_CSS}</style>
<style>${client.APPEARANCE_PAGE_CSS}</style>
<style>${client.SETTINGS_INTENT_CSS}</style>
<style>${client.USAGE_CSS}</style>
<style>
  body { margin: 0; padding: 24px; background: var(--bt-main); color: var(--bt-ink); font-family: var(--bt-font); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(300px, 1fr)); gap: 20px; max-width: 960px; }
  .card { padding: 14px; border-radius: 12px; border: 1px solid var(--bt-line); background: var(--bt-card); display: flex; flex-direction: column; gap: 12px; }
  .card h3 { margin: 0; font-size: 12px; color: var(--bt-ink-2); }
  .card .bt-menu { position: relative; left: auto; top: auto; width: 200px; animation: none; }
  /* Simulate a 17px classic Windows/Linux vertical scrollbar inside a 200px menu. */
  #sec-menu-scroll-host .bt-menu { max-height: 110px; overflow-y: scroll; scrollbar-width: auto; }
  #sec-menu-scroll-host .bt-menu::-webkit-scrollbar { width: 17px; height: 17px; }
  #sec-menu-scroll-host .bt-menu::-webkit-scrollbar-thumb { background: var(--bt-line-2); }
</style>
</head>
<body>
<div class="grid">
  <section class="card">
    <h3>Swatches &amp; Model Swatches (real AccentSwatches &amp; ModelColorSwatches)</h3>
    <div id="swatches-host">${renderedSwatchesHtml}</div>
    <div id="us-swatches-host">${renderedModelSwatchesHtml}</div>
  </section>

  <section class="card">
    <h3>Avatar Tabs, Mini Button, Switch &amp; Search Clear (real Switch &amp; SearchInput)</h3>
    <div class="bt-avedit-tabs" id="avedit-tabs" style="align-self:flex-start">
      <button type="button" class="bt-avedit-tab" id="avtab1" aria-selected="true">Shape</button>
      <button type="button" class="bt-avedit-tab" id="avtab2">Color</button>
    </div>
    <div style="display:flex;align-items:center;gap:16px">
      <button type="button" class="bt-mini" id="mini-btn">Reset</button>
      <div id="switch-host">${renderedSwitchHtml}</div>
      <button type="button" class="bt-hit-target" id="hit-target-btn" style="width:16px;height:16px;padding:0;border:0;border-radius:4px;background:var(--bt-hover)"></button>
    </div>
    <div id="search-host" style="width:220px">${renderedSearchHtml}</div>
  </section>

  <section class="card">
    <h3>Sidebar Section Menu Color Dots (real SectionMenu in 200px menu)</h3>
    <div id="sec-menu-host">${renderedSectionMenuHtml}</div>
    <div class="bt-folder-mode">
      <div class="bt-folder-mode-left">
        <span class="bt-folder-mode-label">Mode</span>
        <button type="button" class="bt-folder-mode-switch" id="fm-switch" role="switch" aria-checked="true"><span class="bt-switch-knob"></span></button>
      </div>
      <button type="button" class="bt-folder-mode-done" id="fm-done">Done</button>
    </div>
  </section>

  <section class="card">
    <h3>200px Menu with Classic 17px Vertical Scrollbar &amp; DynamicIsland Dots (real SectionMenu &amp; IslandPager)</h3>
    <div id="sec-menu-scroll-host">${renderedSectionMenuHtml}</div>
    <div id="island-host">${renderedIslandPagerHtml}</div>
  </section>
</div>
</body>
</html>`

test('ds-bot compact UI hit targets reach 28x28px without neighbor overlap, clipping, or active-press shrink', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the hit-target browser check')
      return
    }
    throw error
  }
  try {
    const page = await browser.newPage({ viewport: { width: 1020, height: 780 } })
    await page.setContent(mainHtml, { waitUntil: 'load' })
    await page.evaluate(() => Promise.all(document.getAnimations().map(a => a.finished)))

    const mainResult = await page.evaluate(() => {
      const failures = []
      const hitAt = (x, y) => document.elementFromPoint(x, y)

      // Assign stable IDs to real rendered component nodes for probing.
      const swatchBtns = [...document.querySelectorAll('#swatches-host button.bt-swatch')]
      swatchBtns.forEach((btn, i) => { btn.id = `sw${i + 1}` })
      const swCustom = document.querySelector('#swatches-host .bt-swatch-custom')
      if (swCustom) {
        swCustom.id = 'sw-custom'
        const inp = swCustom.querySelector('input[type="color"]')
        if (inp) inp.id = 'sw-custom-input'
      }
      const usSwatchBtns = [...document.querySelectorAll('#us-swatches-host button.bt-us-swatch')]
      usSwatchBtns.forEach((btn, i) => { btn.id = `us${i + 1}` })
      if (usSwatchBtns.length < 11) {
        failures.push(`ModelColorSwatches rendered ${usSwatchBtns.length} swatch buttons (expected >= 11 including default)`)
      }
      const usCustom = document.querySelector('#us-swatches-host .bt-swatch-custom.bt-us-swatch')
      if (usCustom) {
        usCustom.id = 'us-custom'
        const inp = usCustom.querySelector('input[type="color"]')
        if (inp) inp.id = 'us-custom-input'
      }
      const secMenu = document.querySelector('#sec-menu-host .bt-menu')
      if (secMenu) secMenu.id = 'sec-menu'
      const mcDots = [...document.querySelectorAll('#sec-menu-host .bt-menu-color-dot')]
      mcDots.forEach((btn, i) => { btn.id = `mc${i}` })
      if (mcDots.length !== 6) failures.push(`#sec-menu rendered ${mcDots.length} color dots (expected 6)`)
      const secMenuScroll = document.querySelector('#sec-menu-scroll-host .bt-menu')
      if (secMenuScroll) {
        secMenuScroll.id = 'sec-menu-scroll'
        // Scroll the real menu so the color-dot row is in view inside the 110px scrollable container.
        const row = secMenuScroll.querySelector('.bt-menu-colors')
        if (row) row.scrollIntoView({ block: 'center' })
      }
      const mcsDots = [...document.querySelectorAll('#sec-menu-scroll-host .bt-menu-color-dot')]
      mcsDots.forEach((btn, i) => { btn.id = `mcs${i}` })
      if (mcsDots.length !== 6) failures.push(`#sec-menu-scroll rendered ${mcsDots.length} color dots (expected 6)`)
      const swBtn = document.querySelector('#switch-host .bt-switch')
      if (swBtn) swBtn.id = 'switch-btn'
      const searchClear = document.querySelector('#search-host .bt-ui-search-clear')
      if (searchClear) searchClear.id = 'search-clear'
      const islandDots = document.querySelector('#island-host .bt-island-page-dots')
      if (islandDots) islandDots.id = 'island-dots'

      // Verify full CSS cascade did not override centralized :where(...) position:relative or ::after 28x28 size.
      const check28 = (id, { expectId = id, checkPseudo = true, skipSides = [] } = {}) => {
        const el = document.getElementById(id)
        if (!el) { failures.push(`missing #${id}`); return }
        if (checkPseudo) {
          const cs = getComputedStyle(el)
          if (cs.position !== 'relative') {
            failures.push(`#${id} position=${cs.position}, expected relative under full cascade`)
          }
          const after = getComputedStyle(el, '::after')
          const aw = parseFloat(after.width)
          const ah = parseFloat(after.height)
          if (after.content !== '""' || !(aw >= 27.9) || !(ah >= 27.9)) {
            failures.push(`#${id} ::after content=${after.content} size=${after.width}x${after.height} (< 28x28)`)
          }
        }
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const halfW = Math.max(r.width / 2, 14) - 0.6
        const halfH = Math.max(r.height / 2, 14) - 0.6
        const probes = [
          ['center', cx, cy],
          ['left', cx - halfW, cy],
          ['right', cx + halfW, cy],
          ['top', cx, cy - halfH],
          ['bottom', cx, cy + halfH],
        ]
        for (const [side, x, y] of probes) {
          if (skipSides.includes(side)) continue
          const hit = hitAt(x, y)
          const ok = hit && (hit.id === expectId || hit.closest(`#${expectId}`))
          if (!ok) failures.push(`#${id} ${side} (${x.toFixed(1)},${y.toFixed(1)}) hit ${hit ? `${hit.tagName}#${hit.id}.${hit.className}` : 'null'}`)
        }
      }

      for (const id of [
        'hit-target-btn',
        ...swatchBtns.map(b => b.id),
        ...usSwatchBtns.map(b => b.id),
        'avtab1', 'avtab2',
        'mini-btn', 'switch-btn', 'search-clear',
        ...mcDots.map(b => b.id),
        ...mcsDots.map(b => b.id),
        'fm-switch', 'fm-done',
      ]) {
        check28(id)
      }
      // Custom swatch inputs cover 28x28 centered on #sw-custom and #us-custom (::after intentionally disabled).
      check28('sw-custom', { expectId: 'sw-custom-input', checkPseudo: false })
      check28('us-custom', { expectId: 'us-custom-input', checkPseudo: false })

      // Verify SectionMenu color dot selected ring matches real aria-pressed="true" output.
      const mc0Style = getComputedStyle(document.getElementById('mc0'))
      const mc1Style = getComputedStyle(document.getElementById('mc1'))
      if (mc0Style.outlineStyle !== 'solid' || mc0Style.outlineWidth !== '2px') {
        failures.push(`#mc0 aria-pressed="true" outline=${mc0Style.outlineWidth} ${mc0Style.outlineStyle} (expected 2px solid)`)
      }
      if (mc1Style.outlineStyle !== 'none') {
        failures.push(`#mc1 unselected outline=${mc1Style.outlineStyle} (expected none)`)
      }

      // DynamicIsland aria-hidden pagination dots must render all 5 dots and remain compact (<= 60px wide).
      const dotsEl = document.getElementById('island-dots')
      const dotCount = dotsEl ? dotsEl.querySelectorAll('.bt-island-page-dot').length : 0
      if (dotCount !== 5) failures.push(`#island-dots rendered ${dotCount} dots (expected 5)`)
      const dotsR = dotsEl ? dotsEl.getBoundingClientRect() : { width: 0 }
      if (!(dotsR.width > 0) || dotsR.width > 60) {
        failures.push(`#island-dots width=${dotsR.width.toFixed(1)}px (expected > 0 and <= 60px)`)
      }
      if (swBtn && swBtn.getAttribute('aria-checked') !== 'true') {
        failures.push(`#switch-btn aria-checked=${swBtn.getAttribute('aria-checked')} (expected true)`)
      }

      // Sidebar 200px menu color dots must not overflow horizontally, even with a 17px classic vertical scrollbar.
      for (const menuId of ['sec-menu', 'sec-menu-scroll']) {
        const menuEl = document.getElementById(menuId)
        if (menuEl.scrollWidth > menuEl.clientWidth) {
          failures.push(`#${menuId} horizontal overflow: scrollWidth=${menuEl.scrollWidth} > clientWidth=${menuEl.clientWidth}`)
        }
      }

      return { failures, dotsWidth: dotsR.width }
    })

    // Verify outer-edge pointer press (mousedown + mouseup) delivers click without :active shrinking the 28px box.
    const settleMs = Math.ceil(client.SPRING_TAP.duration) + 30
    const edgeClickFailures = []
    for (const id of ['sw2', 'mini-btn', 'avtab2']) {
      const point = await page.evaluate((elId) => {
        const el = document.getElementById(elId)
        window.__clicked = false
        el.addEventListener('click', () => { window.__clicked = true }, { once: true })
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        // Probe near the outer edge of the 28px hit target (13.4px from center on the expanded axis).
        const x = r.width < 28 ? cx - 13.2 : cx
        const y = r.height < 28 ? cy - 13.2 : cy
        return { x, y }
      }, id)
      await page.mouse.move(point.x, point.y)
      await page.mouse.down()
      // Wait past SPRING_TAP.duration so any regressed :active scale/transform transition settles before mouseup.
      await page.waitForTimeout(settleMs)
      const activeMotion = await page.evaluate((elId) => {
        const cs = getComputedStyle(document.getElementById(elId))
        return { scale: cs.scale, transform: cs.transform }
      }, id)
      await page.mouse.up()
      const clicked = await page.evaluate(() => window.__clicked)
      if (activeMotion.scale !== 'none') {
        const parts = activeMotion.scale.trim().split(/\s+/).map(Number)
        if (parts.some(n => !Number.isFinite(n) || n < 1 - 1e-3)) {
          edgeClickFailures.push(`#${id} shrunk on :active (scale=${activeMotion.scale})`)
        }
      }
      const m = activeMotion.transform.match(/^matrix\(([^)]+)\)$/)
      if (m) {
        const [a, b, c, d] = m[1].split(',').map(Number)
        if (Math.hypot(a, b) < 1 - 1e-3 || Math.hypot(c, d) < 1 - 1e-3) {
          edgeClickFailures.push(`#${id} shrunk on :active (transform=${activeMotion.transform})`)
        }
      }
      if (!clicked) edgeClickFailures.push(`#${id} dropped outer-edge click at (${point.x.toFixed(1)},${point.y.toFixed(1)}) during :active press`)
    }

    if (process.env.HIT_TARGET_SCREENSHOT) {
      await page.screenshot({ path: process.env.HIT_TARGET_SCREENSHOT, fullPage: true })
    }

    assert.deepEqual(
      [...mainResult.failures, ...edgeClickFailures],
      [],
      `ds-bot UI hit-target failures:\n${[...mainResult.failures, ...edgeClickFailures].join('\n')}`,
    )
  } finally {
    await browser.close()
  }
})
