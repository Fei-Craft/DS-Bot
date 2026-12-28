import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const PLUGIN = dirname(dirname(dirname(fileURLToPath(import.meta.url))))

async function loadClientCss() {
  const { outputFiles } = await build({
    stdin: {
      contents: [
        "export { SHELL_CSS } from './src/client/styles.js'",
        "export { CONTROLS_CSS } from './src/client/ui/controls.js'",
        "export { ISLAND_CSS } from './src/client/ui/island.js'",
        "export { BOT_SETTINGS_CSS } from './src/client/bot-settings.js'",
        "export { FOLDER_CSS } from './src/client/folder-menu.js'",
        "export { SIDEBAR_CSS } from './src/client/sidebar.js'",
        "export { THEME_CARD_CSS } from './src/client/theme-card.js'",
        "export { USAGE_CSS } from './src/client/usage-page.js'",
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
  const react = {
    createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ children }) => children; return ctx },
    useContext: ctx => ctx.value,
    useCallback: fn => fn,
    useSyncExternalStore: (_sub, get) => get(),
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: Symbol('Fragment'),
    memo: c => c,
    forwardRef: c => c,
    useEffect() {},
    useLayoutEffect() {},
    useState: initial => [initial, () => {}],
    useMemo: make => make(),
    useRef: current => ({ current }),
    useId: () => 'id',
  }
  const primitives = new Proxy({}, { get: () => () => null })
  const mod = { exports: {} }
  const req = (id) => {
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: x => x }
    if (id === '@deepseek-ai/dsh-client-ui-primitives') return primitives
    throw new Error(`unexpected require: ${id}`)
  }
  runInNewContext(`(function(require, module, exports){${outputFiles[0].text}})`, {
    console, setTimeout, clearTimeout, URL, URLSearchParams,
  })(req, mod, mod.exports)
  return mod.exports
}

const css = await loadClientCss()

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
<style>${css.SHELL_CSS}</style>
<style>${css.CONTROLS_CSS}</style>
<style>${css.ISLAND_CSS}</style>
<style>${css.BOT_SETTINGS_CSS}</style>
<style>${css.FOLDER_CSS}</style>
<style>${css.SIDEBAR_CSS}</style>
<style>${css.THEME_CARD_CSS}</style>
<style>${css.USAGE_CSS}</style>
<style>
  body { margin: 0; padding: 24px; background: var(--bt-main); color: var(--bt-ink); font-family: var(--bt-font); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(300px, 1fr)); gap: 20px; max-width: 960px; }
  .card { padding: 14px; border-radius: 12px; border: 1px solid var(--bt-line); background: var(--bt-card); display: flex; flex-direction: column; gap: 12px; }
  .card h3 { margin: 0; font-size: 12px; color: var(--bt-ink-2); }
  .card .bt-menu { position: relative; left: auto; top: auto; width: 200px; animation: none; }
  /* Simulate a 17px classic Windows/Linux vertical scrollbar inside a 200px menu. */
  #sec-menu-scroll { max-height: 110px; overflow-y: scroll; scrollbar-width: auto; }
  #sec-menu-scroll::-webkit-scrollbar { width: 17px; height: 17px; }
  #sec-menu-scroll::-webkit-scrollbar-thumb { background: var(--bt-line-2); }
</style>
</head>
<body>
<div class="grid">
  <section class="card">
    <h3>Swatches &amp; Custom Swatch</h3>
    <div class="bt-swatches" id="swatches">
      <button type="button" class="bt-swatch" id="sw1" style="background:#4d6bfe" aria-pressed="true"></button>
      <button type="button" class="bt-swatch" id="sw2" style="background:#00c972"></button>
      <label class="bt-swatch bt-swatch-custom" id="sw-custom"><input type="color" id="sw-custom-input" value="#ff5eb1"></label>
    </div>
    <div class="bt-us-swatches" id="us-swatches">
      <button type="button" class="bt-swatch bt-us-swatch" id="us1" style="background:#4d6bfe"></button>
      <button type="button" class="bt-swatch bt-us-swatch" id="us2" style="background:#ff9800"></button>
      <button type="button" class="bt-swatch bt-us-swatch" id="us3" style="background:#00c972"></button>
    </div>
  </section>

  <section class="card">
    <h3>Avatar Tabs, Mini Button, Switch &amp; Search Clear</h3>
    <div class="bt-avedit-tabs" id="avedit-tabs" style="align-self:flex-start">
      <button type="button" class="bt-avedit-tab" id="avtab1" aria-selected="true">Shape</button>
      <button type="button" class="bt-avedit-tab" id="avtab2">Color</button>
    </div>
    <div style="display:flex;align-items:center;gap:16px">
      <button type="button" class="bt-mini" id="mini-btn">Reset</button>
      <button type="button" class="bt-switch" id="switch-btn" role="switch" aria-checked="true"><span class="bt-switch-knob"></span></button>
    </div>
    <div class="bt-ui-search" style="width:220px">
      <input class="bt-ui-search-input" value="hello">
      <button type="button" class="bt-ui-search-clear" id="search-clear" aria-label="Clear">&times;</button>
    </div>
  </section>

  <section class="card">
    <h3>Sidebar Section Menu Color Dots (200px menu)</h3>
    <div class="bt-menu" id="sec-menu" role="menu">
      <div class="bt-menu-sub-head">Section color</div>
      <div class="bt-menu-colors" id="menu-colors">
        <button type="button" class="bt-menu-color-dot" id="mc0" aria-checked="true" style="background:var(--bt-hover)"></button>
        <button type="button" class="bt-menu-color-dot" id="mc1" style="background:#4d6bfe"></button>
        <button type="button" class="bt-menu-color-dot" id="mc2" style="background:#ff9800"></button>
        <button type="button" class="bt-menu-color-dot" id="mc3" style="background:#00c972"></button>
        <button type="button" class="bt-menu-color-dot" id="mc4" style="background:#a97efe"></button>
        <button type="button" class="bt-menu-color-dot" id="mc5" style="background:#ff5eb1"></button>
      </div>
      <div class="bt-folder-mode">
        <div class="bt-folder-mode-left">
          <span class="bt-folder-mode-label">Mode</span>
          <button type="button" class="bt-folder-mode-switch" id="fm-switch" role="switch" aria-checked="true"><span class="bt-switch-knob"></span></button>
        </div>
        <button type="button" class="bt-folder-mode-done" id="fm-done">Done</button>
      </div>
    </div>
  </section>

  <section class="card">
    <h3>200px Menu with Classic 17px Vertical Scrollbar &amp; DynamicIsland Dots</h3>
    <div class="bt-menu" id="sec-menu-scroll" role="menu">
      <div class="bt-menu-sub-head">Section color</div>
      <div class="bt-menu-colors" id="menu-colors-scroll">
        <button type="button" class="bt-menu-color-dot" id="mcs0" aria-checked="true" style="background:var(--bt-hover)"></button>
        <button type="button" class="bt-menu-color-dot" id="mcs1" style="background:#4d6bfe"></button>
        <button type="button" class="bt-menu-color-dot" id="mcs2" style="background:#ff9800"></button>
        <button type="button" class="bt-menu-color-dot" id="mcs3" style="background:#00c972"></button>
        <button type="button" class="bt-menu-color-dot" id="mcs4" style="background:#a97efe"></button>
        <button type="button" class="bt-menu-color-dot" id="mcs5" style="background:#ff5eb1"></button>
      </div>
      <div style="height:120px"></div>
    </div>
    <div class="bt-island-pager" id="island-pager">
      <button type="button" class="bt-island-page-btn" id="island-prev" aria-label="Previous">&lsaquo;</button>
      <span class="bt-island-page-dots" id="island-dots" aria-hidden="true">
        <button type="button" tabindex="-1" class="bt-island-page-dot" data-active="true"></button>
        <button type="button" tabindex="-1" class="bt-island-page-dot"></button>
        <button type="button" tabindex="-1" class="bt-island-page-dot"></button>
        <button type="button" tabindex="-1" class="bt-island-page-dot"></button>
        <button type="button" tabindex="-1" class="bt-island-page-dot"></button>
      </span>
      <span class="bt-island-page-num">1/5</span>
      <button type="button" class="bt-island-page-btn" id="island-next" aria-label="Next">&rsaquo;</button>
    </div>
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

      // Check 28x28 hit area around center of each control (13.4px from center inside 28px box).
      const check28 = (id, { expectId = id, skipSides = [] } = {}) => {
        const el = document.getElementById(id)
        if (!el) { failures.push(`missing #${id}`); return }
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
        'sw1', 'sw2',
        'us1', 'us2', 'us3',
        'avtab1', 'avtab2',
        'mini-btn', 'switch-btn', 'search-clear',
        'mc0', 'mc1', 'mc2', 'mc3', 'mc4', 'mc5',
        'mcs0', 'mcs1', 'mcs2', 'mcs3', 'mcs4', 'mcs5',
        'fm-switch', 'fm-done',
      ]) {
        check28(id)
      }
      // Custom swatch input covers 28x28 centered on #sw-custom.
      check28('sw-custom', { expectId: 'sw-custom-input' })

      // DynamicIsland aria-hidden pagination dots must remain compact (5 dots <= 60px wide).
      const dotsR = document.getElementById('island-dots').getBoundingClientRect()
      if (dotsR.width > 60) failures.push(`#island-dots too wide: ${dotsR.width.toFixed(1)}px (expected <= 60px)`)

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
    const settleMs = Math.ceil(css.SPRING_TAP.duration) + 30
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
        edgeClickFailures.push(`#${id} shrunk on :active (scale=${activeMotion.scale})`)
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
