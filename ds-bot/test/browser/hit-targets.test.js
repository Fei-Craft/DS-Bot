import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'

const PLUGIN = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const ROOT = dirname(PLUGIN)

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
        "export { USAGE_CSS } from './src/client/usage-page.js'",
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
const appCss = readFileSync(join(ROOT, 'app', 'ui', 'src', 'app.css'), 'utf8')
const startCss = readFileSync(join(ROOT, 'app', 'src', 'start', 'start.css'), 'utf8')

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
<style>${css.USAGE_CSS}</style>
<style>${appCss}</style>
<style>
  body { margin: 0; padding: 24px; background: var(--bt-main); color: var(--bt-ink); font-family: var(--bt-font); }
  .grid { display: grid; grid-template-columns: repeat(2, minmax(300px, 1fr)); gap: 20px; max-width: 960px; }
  .card { padding: 14px; border-radius: 12px; border: 1px solid var(--bt-line); background: var(--bt-card); display: flex; flex-direction: column; gap: 12px; }
  .card h3 { margin: 0; font-size: 12px; color: var(--bt-ink-2); }
  .card .bt-menu { position: relative; left: auto; top: auto; width: 200px; animation: none; }
  .card .dsb-attach-rail { align-items: flex-start; }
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
    <h3>DynamicIsland Compact Dots &amp; Terminal Tab Close</h3>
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
    <div class="dsb-term-tabs" style="padding:4px 0">
      <div class="dsb-term-tab" data-active>
        <button type="button" class="dsb-term-tab-btn" id="term-btn">bash</button>
        <button type="button" class="dsb-term-tab-x" id="term-x" aria-label="Close">&times;</button>
      </div>
    </div>
  </section>

  <section class="card">
    <h3>Attachment Thumbnails (Ready &amp; Error) &amp; File Chip</h3>
    <div class="dsb-attach-rail">
      <div class="dsb-attach-thumb" id="thumb-ready" data-status="ready">
        <button type="button" class="dsb-attach-thumb-btn" id="thumb-ready-btn" aria-label="photo.png">
          <img alt="photo.png" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='56'%3E%3Crect width='56' height='56' fill='%234d6bfe'/%3E%3C/svg%3E">
        </button>
        <button type="button" class="dsb-attach-x" id="thumb-ready-x" aria-label="Remove">&times;</button>
      </div>
      <div class="dsb-attach-thumb" id="thumb-err" data-status="error">
        <button type="button" class="dsb-attach-thumb-btn" id="thumb-err-btn" aria-label="broken.png">
          <img alt="broken.png" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='56'%3E%3Crect width='56' height='56' fill='%23999'/%3E%3C/svg%3E">
        </button>
        <button type="button" class="dsb-attach-retry" id="thumb-err-retry" aria-label="Retry upload">Retry</button>
        <button type="button" class="dsb-attach-x" id="thumb-err-x" aria-label="Remove">&times;</button>
      </div>
      <div class="dsb-attach-chip" data-status="error">
        <span class="dsb-attach-text"><span class="dsb-attach-name">report.pdf</span><span class="dsb-attach-meta">Upload failed</span></span>
        <button type="button" class="dsb-attach-retry-btn" id="chip-retry">Retry</button>
        <button type="button" class="dsb-attach-x" id="chip-x" aria-label="Remove">&times;</button>
      </div>
    </div>
  </section>
</div>
</body>
</html>`

const startHtml = `<!doctype html>
<html data-start="">
<head>
<meta charset="utf-8">
<style>${startCss}</style>
<style>body { margin: 0; padding: 24px; }</style>
</head>
<body>
<div class="card" data-kind="import" style="max-width:480px">
  <div class="more">
    <div class="model-row">
      <span>Model:</span>
      <button type="button" class="btn" data-look="link" id="start-link">Pick model</button>
    </div>
    <div class="opts">
      <label id="start-opt1"><input type="checkbox" id="start-cb1"> Auto-start</label>
      <label id="start-opt2"><input type="checkbox" id="start-cb2"> Keep tray icon</label>
    </div>
  </div>
</div>
</body>
</html>`

test('compact UI hit targets reach 28x28px without neighbor overlap or clipping', async (t) => {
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
        'fm-switch', 'fm-done',
        'term-x',
      ]) {
        check28(id)
      }
      // Custom swatch input covers 28x28 centered on #sw-custom.
      check28('sw-custom', { expectId: 'sw-custom-input' })

      // Terminal tab button & close button must not overlap at the seam.
      const termBtnR = document.getElementById('term-btn').getBoundingClientRect()
      const termBtnEdge = hitAt(termBtnR.right - 1, termBtnR.top + termBtnR.height / 2)
      if (!termBtnEdge || !termBtnEdge.closest('#term-btn')) {
        failures.push(`#term-btn right edge stolen by ${termBtnEdge?.id || termBtnEdge?.className}`)
      }

      // DynamicIsland aria-hidden pagination dots must remain compact (5 dots <= 60px wide).
      const dotsR = document.getElementById('island-dots').getBoundingClientRect()
      if (dotsR.width > 60) failures.push(`#island-dots too wide: ${dotsR.width.toFixed(1)}px (expected <= 60px)`)

      // Sidebar 200px menu color dots must not overflow horizontally.
      const menuEl = document.getElementById('sec-menu')
      if (menuEl.scrollWidth > menuEl.clientWidth) {
        failures.push(`#sec-menu horizontal overflow: scrollWidth=${menuEl.scrollWidth} > clientWidth=${menuEl.clientWidth}`)
      }

      // Attachment thumbnail (ready): overflow:hidden preserved, .dsb-attach-x hits full 28x28 top-right quadrant.
      const thumbReady = document.getElementById('thumb-ready')
      if (getComputedStyle(thumbReady).overflow !== 'hidden') {
        failures.push(`#thumb-ready overflow is ${getComputedStyle(thumbReady).overflow}, expected hidden`)
      }
      const tr = thumbReady.getBoundingClientRect()
      const readyXPoints = [
        [tr.right - 14, tr.top + 2],
        [tr.right - 2, tr.top + 14],
        [tr.right - 27, tr.top + 2],
        [tr.right - 2, tr.top + 27],
        [tr.right - 27, tr.top + 27],
      ]
      for (const [x, y] of readyXPoints) {
        const hit = hitAt(x, y)
        if (!hit || !hit.closest('#thumb-ready-x')) {
          failures.push(`#thumb-ready-x clipped/missed at (${x.toFixed(1)},${y.toFixed(1)}) -> ${hit?.id || hit?.className}`)
        }
      }
      // Ready thumbnail bottom-left still zooms cleanly.
      const readyZoomHit = hitAt(tr.left + 10, tr.bottom - 10)
      if (!readyZoomHit || !readyZoomHit.closest('#thumb-ready-btn')) {
        failures.push(`#thumb-ready-btn zoom blocked at bottom-left by ${readyZoomHit?.id || readyZoomHit?.className}`)
      }

      // Attachment thumbnail (error): whole-tile retry covers tile while top-right 28x28 still hits remove.
      const te = document.getElementById('thumb-err').getBoundingClientRect()
      const errRetryHit = hitAt(te.left + 12, te.bottom - 12)
      if (!errRetryHit || !errRetryHit.closest('#thumb-err-retry')) {
        failures.push(`#thumb-err-retry missed at bottom-left -> ${errRetryHit?.id || errRetryHit?.className}`)
      }
      const errRetryTopLeft = hitAt(te.left + 12, te.top + 12)
      if (!errRetryTopLeft || !errRetryTopLeft.closest('#thumb-err-retry')) {
        failures.push(`#thumb-err-retry missed at top-left -> ${errRetryTopLeft?.id || errRetryTopLeft?.className}`)
      }
      const errXHit = hitAt(te.right - 4, te.top + 4)
      if (!errXHit || !errXHit.closest('#thumb-err-x')) {
        failures.push(`#thumb-err-x blocked by retry overlay -> ${errXHit?.id || errXHit?.className}`)
      }

      // File chip retry button height >= 28px.
      const chipRetryR = document.getElementById('chip-retry').getBoundingClientRect()
      if (chipRetryR.height < 28) {
        failures.push(`#chip-retry height ${chipRetryR.height.toFixed(1)}px < 28px`)
      }

      return { failures, dotsWidth: dotsR.width }
    })

    if (process.env.HIT_TARGET_SCREENSHOT) {
      await page.screenshot({ path: process.env.HIT_TARGET_SCREENSHOT, fullPage: true })
    }

    assert.deepEqual(mainResult.failures, [], `Main UI hit-target failures:\n${mainResult.failures.join('\n')}`)

    // Verify standalone start wizard CSS (.btn[data-look=link] and .opts label at 28x28 with zero vertical overlap).
    await page.setContent(startHtml, { waitUntil: 'load' })
    const startFailures = await page.evaluate(() => {
      const failures = []
      const hitAt = (x, y) => document.elementFromPoint(x, y)
      for (const id of ['start-link', 'start-opt1', 'start-opt2']) {
        const el = document.getElementById(id)
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const halfW = Math.max(r.width / 2, 14) - 0.6
        const halfH = Math.max(r.height / 2, 14) - 0.6
        for (const [side, x, y] of [
          ['left', cx - halfW, cy],
          ['right', cx + halfW, cy],
          ['top', cx, cy - halfH],
          ['bottom', cx, cy + halfH],
        ]) {
          const hit = hitAt(x, y)
          if (!hit || !hit.closest(`#${id}`)) {
            failures.push(`#${id} ${side} (${x.toFixed(1)},${y.toFixed(1)}) hit ${hit ? `${hit.tagName}#${hit.id}` : 'null'}`)
          }
        }
      }
      return failures
    })
    assert.deepEqual(startFailures, [], `Start wizard hit-target failures:\n${startFailures.join('\n')}`)
  } finally {
    await browser.close()
  }
})
