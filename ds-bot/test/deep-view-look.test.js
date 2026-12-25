import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { VIEW_KEYS } from '../src/deep-view/view-keys.js'
import { uiEn, uiZh } from '../src/deep-view/copy.js'
import { mathStyles } from '../src/deep-view/react/math-styles.js'
import { richStyles } from '../src/deep-view/react/rich-styles.js'
import { themeStyles } from '../src/deep-view/react/theme-styles.js'
import { viewStyles } from '../src/deep-view/react/view-styles.js'
import { ZH } from '../src/client/locales/zh.js'

// Deep View cards sit in the conversation next to every other card, so they take their
// colours from the app theme and stay still once drawn (docs/design/ui-standard.md).
const SHEETS = { mathStyles, richStyles, themeStyles, viewStyles }

test('Deep View styles take every colour from the theme', () => {
  for (const [name, css] of Object.entries(SHEETS)) {
    // A literal is fine as the fallback of a token, and white is the knob of a control.
    const literals = [...css.replace(/var\(--[\w-]+,\s*#[0-9a-f]{3,8}\)/gi, '').matchAll(/#[0-9a-f]{3,8}\b/gi)].map(m => m[0])
    assert.deepEqual(literals.filter(hex => !/^#fff(fff)?$/i.test(hex)), [], name)
  }
})

test('only loading placeholders and directed flow edges keep moving', () => {
  const endless = Object.values(SHEETS).flatMap(css => [...css.matchAll(/animation:\s*([\w-]+)[^;}]*\binfinite\b/g)].map(m => m[1]))
  assert.deepEqual([...new Set(endless)].sort(), ['dvui-flow-dash', 'dvui-shimmer'])
})

test('every string the Deep View engine draws has English and Chinese copy', () => {
  const dir = new URL('../src/deep-view/react/', import.meta.url)
  const drawn = readdirSync(dir).filter(file => file.endsWith('.jsx'))
    .flatMap(file => [...readFileSync(new URL(file, dir), 'utf8').matchAll(/\bt\(\s*(['"`])(.*?)\1/g)].map(m => m[2]))
  assert.ok(drawn.length > 40)
  const missing = [...new Set(drawn)].filter(key => {
    const id = VIEW_KEYS[key] ?? key
    return !(uiEn[id] && uiZh[id]) && !ZH[key]
  })
  assert.deepEqual(missing, [])
})
