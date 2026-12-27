import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const appCss = readFileSync(join(APP_ROOT, 'ui', 'src', 'app.css'), 'utf8')
const startCss = readFileSync(join(APP_ROOT, 'src', 'start', 'start.css'), 'utf8')

test('Desktop app CSS preserves attachment thumbnail clipping, whole-tile retry, and 28px terminal close hit target', () => {
  assert.match(appCss, /\.dsb-attach-thumb\{[^}]*overflow:hidden\b/)
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-retry\{position:absolute;inset:0;/)
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-x\{[^}]*z-index:1\b/)
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-x::after\{content:"";position:absolute;inset:-2px -2px -4px -4px\}/)
  assert.match(appCss, /\.dsb-attach-retry-btn\{[^}]*min-height:28px\b/)
  assert.match(appCss, /\.dsb-term-tab\{[^}]*gap:4px\b/)
  assert.match(appCss, /\.dsb-term-tab-x::after\{[^}]*var\(--bt-hit-min,28px\)/)
})

test('Start wizard CSS groups 28px hit targets and prevents vertical overlap in .more > .opts', () => {
  assert.match(startCss, /\.more>\.opts\{margin-top:11px\}/)
  assert.match(startCss, /:is\(\.opts label,\.btn\[data-look=link\]\)::after\{content:"";position:absolute;top:50%;left:50%;width:max\(100%,28px\);height:max\(100%,28px\);transform:translate\(-50%,-50%\)\}/)
})
