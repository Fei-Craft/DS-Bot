import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { chromium } from 'playwright-core'
import { RELEASE_NOTES } from '../../src/shared/release-notes.js'

const { outputFiles } = await build({
  stdin: {
    contents: "export { SHELL_CSS, botOwnCss } from './src/client/styles.js'; export { UI_CSS } from './src/client/ui/index.js'",
    resolveDir: fileURLToPath(new URL('../..', import.meta.url)),
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const module = { exports: {} }
runInNewContext(outputFiles[0].text, {
  module, exports: module.exports,
  require: () => ({ createContext: () => ({}) }),
})
const { SHELL_CSS, UI_CSS, botOwnCss } = module.exports

const entry = RELEASE_NOTES.find(r => r.version === '0.4.10')
const zh = entry.notes.zh
assert.equal(zh.items.length, 13, 'fixture is the real v0.4.10 13-item release')
assert.ok(zh.sponsor, 'v0.4.10 carries the ModelGo sponsor')

// Mirror ReleaseNotesDialog's structure after the pin: head / scrollable body
// (items only) / pinned sponsor / foot. Tokens come from the real stylesheets;
// --bt-* defaults are seeded the way the shell does (light values; dark via attr).
const fixtureHtml = `<!doctype html><style>
${botOwnCss(UI_CSS + SHELL_CSS)}
*{animation:none!important;transition:none!important}
:root{--bt-main:#fff;--bt-ink:#111;--bt-ink-2:#444;--bt-ink-3:#777;--bt-line:#e5e5e5;--bt-line-2:#d4d4d4;--bt-accent:#2563eb;--bt-sidebar:#f5f5f5;--bt-card:#fff;--bt-hover:#eee;--bt-font:system-ui,sans-serif;--bt-btn-shadow:none;--bt-z-modal:100}
body[data-ds-dark-theme]{--bt-main:#1c1c1e;--bt-ink:#f5f5f7;--bt-ink-2:#c7c7cc;--bt-ink-3:#98989f;--bt-line:#333;--bt-line-2:#48484a;--bt-sidebar:#2c2c2e}
body{margin:0}
</style>
<div class="bt-ui-dialog-mask" data-bt-dialog-mask="" data-variant="modal" data-scrim="blur">
  <div class="bt-rn-dialog" role="dialog" aria-modal="true">
    <div class="bt-rn-head"><span class="bt-rn-mark"></span><div class="bt-rn-head-copy"><h2 class="bt-rn-title">What's new in v0.4.10</h2><span class="bt-rn-sub">${entry.date}</span></div><button class="bt-icon-btn bt-rn-close">×</button></div>
    <div class="bt-rn-body">
      <section class="bt-rn-section" data-version="0.4.10">
        <p class="bt-rn-intro">${zh.intro}</p>
        <ul class="bt-rn-list">${zh.items.map(text => `<li class="bt-rn-item"><span class="bt-rn-dot"></span><span class="bt-rn-text">${text}</span></li>`).join('')}</ul>
      </section>
    </div>
    <aside class="bt-rn-sponsor" aria-label="Sponsored">
      <div class="bt-rn-sponsor-head"><span class="bt-rn-sponsor-logo"></span><span class="bt-rn-sponsor-title">${zh.sponsor.title}</span><span class="bt-tag bt-rn-sponsor-tag">Sponsored</span></div>
      <p class="bt-rn-sponsor-body">${zh.sponsor.body}</p>
      <div class="bt-rn-sponsor-actions"><button class="bt-soft bt-soft-sm bt-rn-sponsor-setup">Configure</button><a class="bt-rn-sponsor-link" href="${zh.sponsor.url}" target="_blank" rel="noopener noreferrer">Get API key</a></div>
    </aside>
    <div class="bt-rn-foot"><a class="bt-rn-link" href="https://example.com/releases" target="_blank" rel="noopener noreferrer">Full changelog</a><button class="bt-send bt-rn-ok">Got it</button></div>
  </div>
</div>`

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

test('release-notes sponsor card is pinned above the footer and fully visible without scrolling (13 items, standard + 720px viewports)', async (t) => {
  let browser
  try {
    browser = await launchBrowser()
  } catch (error) {
    if (!process.env.CI && /not found|doesn't exist|not installed/i.test(error.message)) {
      t.skip('Chromium or Chrome is required for the release-notes sponsor geometry regression')
      return
    }
    throw error
  }
  try {
    for (const viewport of [{ width: 1280, height: 900 }, { width: 1024, height: 720 }]) {
      const page = await browser.newPage({ viewport })
      try {
        await page.setContent(fixtureHtml)
        const geo = await page.evaluate(() => {
          const rect = sel => {
            const el = document.querySelector(sel)
            const r = el.getBoundingClientRect()
            return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height }
          }
          const body = document.querySelector('.bt-rn-body')
          return {
            dialog: rect('.bt-rn-dialog'),
            body: rect('.bt-rn-body'),
            clientHeight: body.clientHeight,
            scrollHeight: body.scrollHeight,
            sponsor: rect('.bt-rn-sponsor'),
            foot: rect('.bt-rn-foot'),
            sponsorInBody: Boolean(document.querySelector('.bt-rn-body .bt-rn-sponsor')),
            viewport: { width: innerWidth, height: innerHeight },
          }
        })
        const label = `${viewport.width}x${viewport.height}`
        assert.equal(geo.sponsorInBody, false, `${label}: sponsor must not live inside the scrollable body`)
        // Fully inside the dialog and the viewport, above the footer, below the body — no overlap.
        assert.ok(geo.sponsor.bottom <= geo.dialog.bottom + 0.5, `${label}: sponsor bottom ${geo.sponsor.bottom} within dialog bottom ${geo.dialog.bottom}`)
        assert.ok(geo.sponsor.top >= 0 && geo.sponsor.bottom <= geo.viewport.height, `${label}: sponsor fully in viewport`)
        assert.ok(geo.sponsor.bottom <= geo.foot.top + 0.5, `${label}: sponsor clears footer (bottom ${geo.sponsor.bottom} <= foot top ${geo.foot.top})`)
        assert.ok(geo.sponsor.top >= geo.body.bottom - 0.5, `${label}: sponsor starts at/after body bottom (no overlap with list)`)
        assert.ok(geo.body.height >= 120, `${label}: body keeps a readable height (${geo.body.height}px)`)
        if (viewport.height === 720) {
          assert.ok(geo.scrollHeight > geo.clientHeight, `${label}: 13 items overflow the body so it stays scrollable (scroll ${geo.scrollHeight} > client ${geo.clientHeight})`)
        }
      } finally { await page.close() }
    }
  } finally { await browser.close() }
})
