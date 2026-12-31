// Movement runs on the shared springs. Only the transition shorthand is read; a fixed
// duration written as transition-duration is not seen.
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { test } from 'node:test'

// Movement that is not on a spring: exits that only fall away, and level meters that track sound.
const FIXED_MOVES = {
  'ds-bot/feedback.js': 1,
  'ds-bot/settings-intent.js': 1,
  'ds-bot/styles.js': 2,
  'ds-bot/voice-settings.js': 1,
  'ds-bot/ui/island.js': 1,
}

test('transitions of transform, scale, translate and rotate run on the shared springs', () => {
  const found = {}
  for (const [prefix, dir] of [['ds-bot', new URL('../src/client/', import.meta.url)], ['app', new URL('../../app/ui/src/', import.meta.url)]]) {
    for (const name of readdirSync(dir, { recursive: true }).filter(file => /\.(?:js|css)$/.test(file))) {
      // The fallback inside var() only runs where the shared sheet is missing. An interpolation
      // closes with a brace of its own, so it is folded away before the value is read.
      const text = readFileSync(new URL(name.replaceAll('\\', '/'), dir), 'utf8').replace(/var\((--[\w-]+),[^()]*\)/g, 'var($1)').replace(/\$\{[^{}]*\}/g, '$')
      const count = [...text.matchAll(/transition:([^;}`]*)/g)]
        .filter(([, value]) => /(?:^|[\s,])(?:transform|scale|translate|rotate) [\d.]+m?s\b/.test(value)).length
      if (count > 0) found[`${prefix}/${name.replaceAll('\\', '/')}`] = count
    }
  }
  assert.deepEqual(found, FIXED_MOVES)
})

test('the side panel slides on the same spring as the conversation margin and can turn around', () => {
  const css = readFileSync(new URL('../src/client/styles.js', import.meta.url), 'utf8')
  assert.match(css, /\.bt-panel\{[^\n]*transition:\$\{spring\(SPRING_SLIDE, 'width', 'transform'\)\}\}/)
  assert.match(css, /\[data-bt-center\]\{transition:margin-right \$\{SPRING_SLIDE\.duration\}/)
  assert.match(css, /@starting-style\{\.bt-panel\{transform:translateX\(100%\)\}\}/)
  assert.doesNotMatch(css, /\.bt-panel\{[^\n]*animation:/)
})

test('a panel called back while leaving lands again before the browser page is placed', () => {
  const source = readFileSync(new URL('../src/client/browser-pane.js', import.meta.url), 'utf8')
  assert.match(source, /if \(leaving\) \{ setLanded\(false\); return undefined \}/)
  assert.match(source, /if \(!leaving && event\.target === event\.currentTarget && event\.propertyName === 'transform'\) setLanded\(true\)/)
})
