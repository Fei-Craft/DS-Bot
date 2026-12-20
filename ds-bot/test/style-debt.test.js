import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { test } from 'node:test'
import { RADII, checks, findStyles, lowered, readDebt } from '../scripts/style-debt.mjs'

const REPO = resolve(import.meta.dirname, '..', '..')
const found = findStyles()
const debt = readDebt()

function displayPath(file) {
  if (file.startsWith('app/') || file.startsWith('ds-bot/')) return file
  if (file.startsWith('deep-view/')) return `ds-bot/src/${file}`
  return `ds-bot/src/client/${file}`
}

// One line per file and value whose count differs from test/style-debt.json.
function drift(kind, actual = found, baseline = debt) {
  const lines = []
  for (const file of new Set([...Object.keys(actual[kind] ?? {}), ...Object.keys(baseline[kind] ?? {})])) {
    const now = actual[kind]?.[file] ?? {}
    const was = baseline[kind]?.[file] ?? {}
    for (const value of new Set([...Object.keys(now), ...Object.keys(was)])) {
      const more = (now[value] ?? 0) - (was[value] ?? 0)
      const label = displayPath(file)
      if (more > 0) lines.push(`${label}: ${value}, ${more} new`)
      if (more < 0) lines.push(`${label}: ${value}, ${-more} gone; run node scripts/style-debt.mjs --write`)
    }
  }
  return lines
}

function check(kind, advice) {
  const lines = drift(kind)
  assert.equal(lines.length, 0, `${lines.join('\n')}\n${advice}`)
}

test('colors come from the --bt-* variables', () => {
  check('colors', 'Use a --bt-* variable. A new color becomes a variable first, in themes.js or in the base sheet of styles.js.')
})

test('corner radii stay on the steps', () => {
  check('radii', `Round corners with one of ${RADII.join(' ')}, or with a variable.`)
})

test('springs come from motion.js', () => {
  check('springs', 'Use a spring that motion.js exports, or add the new one there.')
})

test('stylesheet curves stay frozen', () => {
  check('curves', 'Use a SPRING_* constant from motion.js (or ease/ease-out) instead of raw cubic-bezier() in CSS.')
})

test('!important counts only ever go down', () => {
  check('importants', 'Remove the !important instead of adding one; the counts in test/style-debt.json are a freeze, not a budget.')
})

test('z-index comes from the LAYER ladder', () => {
  check('layerSpecks', 'Use a --bt-z-* token from ui/layers.js instead of a numeric z-index >= 45.')
})

test('the checks catch what they look for and pass what they allow', () => {
  assert.deepEqual(checks.colors('x.js', '.a{color:#12AB56;background:rgba(1, 2, 3, .5);box-shadow:0 1px 2px rgba(0,0,0,.1)}'), ['#12ab56', 'rgba(1,2,3,.5)'])
  assert.deepEqual(checks.colors('x.js', '.a{border:1px solid Red;fill:oklch(60% .2 20);stroke:currentColor;color:var(--bt-green)}'), ['oklch(60% .2 20)', 'red'])
  assert.deepEqual(checks.colors('x.js', "const bot = { color: 'gray' }"), [])
  assert.deepEqual(checks.colors('styles.js', 'body{--bt-x:#fff}\nbody[data-ds-dark-theme]{--bt-x:white}'), [])
  assert.deepEqual(checks.colors('styles.js', '.a{--bt-x:#fff}'), ['#fff'])
  assert.deepEqual(checks.colors('x.js', 'body{--bt-x:#fff}'), ['#fff'])
  assert.deepEqual(checks.colors('x.js', '.m{mask-image:linear-gradient(to top,transparent,#000 calc(100% - 8px))}'), [])
  assert.deepEqual(checks.colors('x.js', '<mask id="m"><g stroke="#000"/></mask><g fill="#000"/>'), ['#000'])
  assert.deepEqual(checks.colors('x.js', '.a{background:linear-gradient(#000,#fff)}'), ['#000', '#fff'])
  assert.deepEqual(checks.colors('themes.js', "const ink = '#123456'"), [])
  assert.deepEqual(checks.radii('x.js', '.a{border-radius:12px 9px;border-top-left-radius:5px!important}'), ['9px', '5px'])
  assert.deepEqual(checks.radii('x.js', "h('i', { style: { borderRadius: 999 } }), h('b', { style: { 'borderRadius': 7 } })"), ['7px'])
  assert.deepEqual(checks.radii('x.js', "node.style.borderRadius = '3px'; node.style.setProperty('border-radius', '5px')"), ['3px', '5px'])
  assert.deepEqual(checks.radii('x.js', '.a{border-radius:var(--r, 3px) 50%}'), [])
  assert.deepEqual(checks.springs('x.js', 'const GLIDE = springEasing(\n  1000,\n  63,\n)'), ['springEasing(1000,63,)'])
  assert.deepEqual(checks.springs('motion.js', 'export const SPRING = springEasing(400, 31.2)'), [])
  assert.deepEqual(checks.curves('app/ui/src/app.css', '.a{transition:transform .2s cubic-bezier(.2,0,0,1)}'), ['cubic-bezier(.2,0,0,1)'])
  assert.deepEqual(checks.curves('x.js', 'const s = "cubic-bezier(.2,0,0,1)"'), [])
  assert.deepEqual(checks.importants('x.js', '.a{color:red!important;top:0 !important}'), ['!important', '!important'])
  assert.deepEqual(checks.layerSpecks('app/ui/src/app.css', '.a{z-index:90}'), ['z-index:90'])
  assert.deepEqual(checks.layerSpecks('app/ui/src/app.css', '.a{z-index:var(--bt-z-lightbox)}'), [])
  assert.deepEqual(checks.layerSpecks('x.js', 'const s = { zIndex: 1100 }'), ['zIndex:1100'])
  assert.deepEqual(checks.layerSpecks('ui/layers.js', 'z-index:1000'), [])
})

test('--write only lowers the list', () => {
  const listed = { colors: { 'a.js': { '#111': 2, '#222': 1 }, 'b.js': { '#333': 1 } }, radii: {}, springs: {} }
  const now = { colors: { 'a.js': { '#111': 1, '#444': 3 }, 'c.js': { '#555': 1 } }, radii: { 'a.js': { '9px': 1 } }, springs: {} }
  assert.deepEqual(lowered(listed, now), { colors: { 'a.js': { '#111': 1 } }, radii: {}, springs: {} })
})

test('guardrail catches new hardcoded colors in app/ui/src, deep-view, app/src/start, and app/src while stripping only the first managed block', () => {
  const root = mkdtempSync(join(tmpdir(), 'ds-bot-style-debt-'))
  try {
    const appUi = mkdtempSync(join(root, 'app-ui-'))
    const deepView = mkdtempSync(join(root, 'deep-view-'))
    const appStart = mkdtempSync(join(root, 'app-start-'))
    const appSrc = mkdtempSync(join(root, 'app-src-'))
    writeFileSync(join(appUi, 'sample.js'), 'const css = "/* tokens */ .x { color: #123456; } /* /tokens */"\n')
    writeFileSync(join(deepView, 'card.js'), 'const css = ".y { background: #654321; }"\n')
    writeFileSync(join(deepView, 'vendor.generated.js'), 'const css = ".z { color: #abcdef; }"\n')
    writeFileSync(join(appStart, 'boot.html'), '<style>.s { color: #fedcba; }</style>\n')
    // Non-managed CSS file with /* tokens */ markers must NOT be stripped.
    writeFileSync(join(appSrc, 'card.css'), [
      '/* tokens */',
      '.hand { color: #112233; }',
      '/* /tokens */',
    ].join('\n'))
    // Managed page-card.css: first tokens/springs blocks are stripped.
    writeFileSync(join(appSrc, 'page-card.css'), [
      '/* tokens */',
      ':root { --bt-accent: #4d6bfe; }',
      '/* /tokens */',
      '/* springs */',
      ':root { --spring-shape: linear(0, 1); }',
      '/* /springs */',
      '.managed { color: #223344; }',
    ].join('\n'))
    // Managed start.css: only the FIRST tokens block is stripped; a second block must still be scanned.
    writeFileSync(join(appStart, 'start.css'), [
      '/* tokens */',
      ':root { --bt-accent: #4d6bfe; }',
      '/* /tokens */',
      '/* tokens */',
      '.sneaky { color: #ff00ff; }',
      '/* /tokens */',
    ].join('\n'))

    const scanned = findStyles({
      client: null,
      appUi,
      deepView,
      appStart,
      appSrc,
    })
    const emptyDebt = { colors: {}, radii: {}, springs: {}, curves: {}, importants: {}, layerSpecks: {} }
    const lines = drift('colors', scanned, emptyDebt).sort()
    assert.deepEqual(lines, [
      'app/src/card.css: #112233, 1 new',
      'app/src/page-card.css: #223344, 1 new',
      'app/src/start/boot.html: #fedcba, 1 new',
      'app/src/start/start.css: #ff00ff, 1 new',
      'app/ui/src/sample.js: #123456, 1 new',
      'ds-bot/src/deep-view/card.js: #654321, 1 new',
    ])
    assert.deepEqual(scanned.springs, {})
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test('dsh-client-bridge and deep-view accent tokens bind to theme variables', () => {
  const bridge = readFileSync(join(REPO, 'app', 'ui', 'src', 'dsh-client-bridge.js'), 'utf8')
  assert.equal(bridge.includes('--bt-ok'), false, 'dsh-client-bridge.js must not reference undefined --bt-ok')
  assert.match(bridge, /--dsw-alias-label-primary-foreground:\s*var\(--bt-accent-ink\);/)
  assert.match(bridge, /--dsw-alias-switch-thumb:\s*var\(--bt-accent-ink\);/)

  const themeStyles = readFileSync(join(REPO, 'ds-bot', 'src', 'deep-view', 'react', 'theme-styles.js'), 'utf8')
  assert.match(themeStyles, /--dvui-accent-fg:\s*var\(--bt-accent,\s*var\(--dv-accent,\s*#2563eb\)\);/)
  assert.match(themeStyles, /--dvui-accent-fg:\s*var\(--bt-accent,\s*var\(--dv-accent,\s*#60a5fa\)\);/)
  assert.match(themeStyles, /--dvui-radius-card:\s*12px;/)

  const deepViewStyles = readFileSync(join(REPO, 'ds-bot', 'src', 'deep-view', 'styles.js'), 'utf8')
  assert.match(deepViewStyles, /--dvui-accent-fg:\s*var\(--bt-accent,\s*var\(--dv-accent,\s*#60a5fa\)\);/)
})
