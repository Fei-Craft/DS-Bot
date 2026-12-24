// Real Chromium: material.css must paint the window's sidebar layers in opaque theme colors,
// not make chat rows translucent over native Mica/vibrancy or tinted backgrounds.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'

const appDir = fileURLToPath(new URL('..', import.meta.url))
const req = createRequire(join(appDir, 'package.json'))

function channelsOf(cssColor) {
  const hex = /^#([0-9a-f]{6})$/i.exec(cssColor)
  if (hex) {
    const value = Number.parseInt(hex[1], 16)
    return { r: (value >> 16) & 0xff, g: (value >> 8) & 0xff, b: value & 0xff, a: 1 }
  }
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:[,/\s]+([\d.]+))?\s*\)$/i.exec(cssColor)
  if (rgb) return { r: Number(rgb[1]), g: Number(rgb[2]), b: Number(rgb[3]), a: rgb[4] === undefined ? 1 : Number(rgb[4]) }
  const srgb = /^color\(srgb\s+([\d.]+)\s+([\d.]+)\s+([\d.]+)(?:\s*\/\s*([\d.]+))?\)$/i.exec(cssColor)
  if (srgb) return { r: Number(srgb[1]) * 255, g: Number(srgb[2]) * 255, b: Number(srgb[3]) * 255, a: srgb[4] === undefined ? 1 : Number(srgb[4]) }
  throw new Error(`unexpected computed color ${JSON.stringify(cssColor)}`)
}

test('real Chromium: material mode paints sidebar layers with opaque theme colors', async (t) => {
  let chromium
  try {
    ({ chromium } = req('playwright-core'))
  } catch {
    if (process.env.DSB_REQUIRE_BROWSER === '1') throw new Error('playwright-core missing')
    t.skip('playwright-core not installed')
    return
  }
  let browser
  try {
    browser = await chromium.launch({ headless: true })
  } catch (error) {
    if (process.env.DSB_REQUIRE_BROWSER === '1') throw error
    t.skip(`Chromium unavailable: ${error?.message ?? error}`)
    return
  }
  try {
    const materialCss = readFileSync(join(appDir, 'src/material.css'), 'utf8')
    const light = { sidebar: '#f7f7f7', main: '#fcfcfc' }
    const dark = { sidebar: '#1b1b1b', main: '#141414' }
    const scenarios = [
      {
        name: 'Bot expanded', palette: light,
        html: '<div class="dsb-frame" data-surface="bot"><div class="bt-leftcol" data-left="open"></div><main class="dsb-main"></main></div>',
        layers: { body: 'main', '.dsb-frame': 'sidebar', '.bt-leftcol': 'sidebar', '.dsb-main': 'main' },
      },
      {
        name: 'Bot rail', palette: light,
        html: '<div class="dsb-frame" data-surface="bot"><div class="bt-leftcol" data-left="rail"></div><main class="dsb-main"></main></div>',
        layers: { body: 'main', '.dsb-frame': 'sidebar', '.bt-leftcol': 'sidebar', '.dsb-main': 'main' },
      },
      {
        name: 'Bot expanded dark', palette: dark,
        html: '<div class="dsb-frame" data-surface="bot"><div class="bt-leftcol" data-left="open"></div><main class="dsb-main"></main></div>',
        layers: { body: 'main', '.dsb-frame': 'sidebar', '.bt-leftcol': 'sidebar', '.dsb-main': 'main' },
      },
      {
        name: 'Agent expanded', palette: light,
        html: '<div class="dsb-frame" data-surface="agent"><aside class="dsb-side"></aside><main class="dsb-main" data-classic></main></div>',
        layers: { body: 'main', '.dsb-frame': 'sidebar', '.dsb-side': 'sidebar', '.dsb-main': 'main' },
      },
      {
        name: 'Agent collapsed dark', palette: dark,
        html: '<div class="dsb-frame" data-surface="agent" data-collapsed=""><main class="dsb-main" data-classic></main></div>',
        layers: { body: 'main', '.dsb-frame': 'sidebar', '.dsb-main': 'main' },
      },
    ]
    for (const scenario of scenarios) {
      const page = await browser.newPage({ viewport: { width: 1320, height: 860 } })
      try {
        await page.setContent(`<!doctype html><html><head><style>
          html { background: rgb(255, 0, 255); }
          body { --bt-sidebar: ${scenario.palette.sidebar}; --bt-main: ${scenario.palette.main}; }
          ${materialCss}
        </style></head><body data-bt-material="on">${scenario.html}</body></html>`)
        const painted = await page.evaluate((selectors) => Object.fromEntries(selectors.map(selector => {
          const el = document.querySelector(selector)
          if (!el) return [selector, null]
          const cs = getComputedStyle(el)
          return [selector, { backgroundColor: cs.backgroundColor, backgroundImage: cs.backgroundImage }]
        })), Object.keys(scenario.layers))
        for (const [selector, layer] of Object.entries(scenario.layers)) {
          const paint = painted[selector]
          assert.ok(paint, `${scenario.name}: ${selector} exists`)
          assert.equal(paint.backgroundImage, 'none', `${scenario.name}: ${selector} uses a flat opaque fill`)
          const color = channelsOf(paint.backgroundColor)
          const expected = channelsOf(scenario.palette[layer])
          assert.equal(color.a, 1, `${scenario.name}: ${selector} must have alpha 1, got ${paint.backgroundColor}`)
          assert.ok(Math.abs(color.r - expected.r) <= 0.5 && Math.abs(color.g - expected.g) <= 0.5 && Math.abs(color.b - expected.b) <= 0.5,
            `${scenario.name}: ${selector} must paint ${scenario.palette[layer]}, got ${paint.backgroundColor}`)
        }
      } finally {
        await page.close()
      }
    }
  } finally {
    await browser.close()
  }
})
