import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))

function listJsFiles(dir, out = []) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) listJsFiles(full, out)
    else if (entry.name.endsWith('.js')) out.push(full)
  }
  return out
}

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

test('SHELL_CSS defines --bt-hit-min:28px and centralizes compact hit-target ::after expansion', () => {
  assert.match(css.SHELL_CSS, /--bt-hit-min:28px\b/, 'ui-standard.md §5 requires >= 28x28 hit targets')
  const centralized = css.SHELL_CSS.match(/:where\(([^)]+)\)::after\{content:"";position:absolute;top:50%;left:50%;width:max\(100%,var\(--bt-hit-min,28px\)\);height:max\(100%,var\(--bt-hit-min,28px\)\);transform:translate\(-50%,-50%\)\}/)
  assert.ok(centralized, 'SHELL_CSS should declare a single centralized :where(...)::after hit-target rule')
  const selectors = centralized[1].split(',').map(s => s.trim())
  for (const required of [
    '.bt-hit-target',
    '.bt-swatch',
    '.bt-us-swatch',
    '.bt-avedit-tab',
    '.bt-mini',
    '.bt-switch',
    '.bt-ui-search-clear',
    '.bt-folder-mode-switch',
    '.bt-folder-mode-done',
    '.bt-menu-color-dot',
  ]) {
    assert.ok(selectors.includes(required), `centralized hit-target rule must include ${required}`)
  }
  assert.ok(!selectors.includes('.bt-island-page-dot'), 'centralized hit-target rule must not include decorative .bt-island-page-dot')

  // Ensure component stylesheets do not copy-paste the ::after hit-target formula.
  for (const [name, sheet] of [
    ['CONTROLS_CSS', css.CONTROLS_CSS],
    ['BOT_SETTINGS_CSS', css.BOT_SETTINGS_CSS],
    ['FOLDER_CSS', css.FOLDER_CSS],
    ['SIDEBAR_CSS', css.SIDEBAR_CSS],
    ['USAGE_CSS', css.USAGE_CSS],
  ]) {
    assert.doesNotMatch(sheet, /var\(--bt-hit-min/, `${name} should rely on centralized SHELL_CSS hit-target rule`)
  }
})

test('DynamicIsland keeps aria-hidden pagination dots compact without stretching gap', () => {
  assert.match(css.ISLAND_CSS, /:where\(\.bt-island-page-dots\)\{display:inline-flex;align-items:center;gap:4px;padding:0 2px\}/)
  assert.doesNotMatch(css.ISLAND_CSS, /\.bt-island-page-dot\b[^{]*::after/)
  assert.doesNotMatch(css.SHELL_CSS, /\.bt-island-page-dot\b[^{]*::after/)
  assert.doesNotMatch(css.ISLAND_CSS, /\.bt-island-page-dot\b[^{]*:focus-visible/)
})

test('Compact 28px ::after controls do not shrink on :active press', () => {
  const scale90 = css.SHELL_CSS.match(/:is\(([^)]+)\):active:not\(:disabled\)\{scale:var\(--bt-press-icon\)\}/)
  const scale96 = css.SHELL_CSS.match(/:is\(([^)]+)\):active:not\(:disabled\)\{scale:var\(--bt-press\)\}/)
  assert.ok(scale90 && scale96, 'SHELL_CSS active scale rules should be present')
  for (const cls of ['.bt-swatch', '.bt-mini', '.bt-avedit-tab']) {
    assert.ok(!scale90[1].split(',').includes(cls), `${cls} must not apply active scale:var(--bt-press-icon)`)
    assert.ok(!scale96[1].split(',').includes(cls), `${cls} must not apply active scale:var(--bt-press)`)
  }
  assert.doesNotMatch(css.THEME_CARD_CSS, /\.bt-swatch:active\{[^}]*scale[:(]/, 'THEME_CARD_CSS must not shrink .bt-swatch on :active')
})

test('Sidebar color dots fit 200px menu with classic vertical scrollbar and match aria-pressed', () => {
  assert.match(css.SIDEBAR_CSS, /\.bt-menu-colors\{display:flex;align-items:center;gap:13px;padding:6px 3px\}/)
  assert.match(css.SIDEBAR_CSS, /\.bt-menu-color-dot\[aria-pressed=true\]/)
  assert.doesNotMatch(css.SIDEBAR_CSS, /\.bt-menu-color-dot[^\n]*aria-checked/)
})

test('Usage swatches use >= 12px gap so 18px swatches have 2px clearance at 28px hit size', () => {
  assert.match(css.USAGE_CSS, /\.bt-us-swatches\{[^}]*gap:12px\b/)
})

function splitTopLevelCommas(sel) {
  const out = []
  let depth = 0
  let start = 0
  for (let i = 0; i < sel.length; i++) {
    const ch = sel[i]
    if (ch === '(') depth++
    else if (ch === ')' && depth > 0) depth--
    else if (ch === ',' && depth === 0) {
      out.push(sel.slice(start, i))
      start = i + 1
    }
  }
  out.push(sel.slice(start))
  return out
}

function findMatchingParen(str, openIdx) {
  let depth = 0
  for (let i = openIdx; i < str.length; i++) {
    if (str[i] === '(') depth++
    else if (str[i] === ')') {
      depth--
      if (depth === 0) return i
    }
  }
  return -1
}

function stripParensAndBrackets(str) {
  let out = ''
  let parenDepth = 0
  let bracketDepth = 0
  for (let i = 0; i < str.length; i++) {
    const ch = str[i]
    if (ch === '(') parenDepth++
    else if (ch === ')' && parenDepth > 0) parenDepth--
    else if (ch === '[' && parenDepth === 0) bracketDepth++
    else if (ch === ']' && parenDepth === 0 && bracketDepth > 0) bracketDepth--
    else if (parenDepth === 0 && bracketDepth === 0) out += ch
  }
  return out
}

function expandFunctionalSelectors(part, out = []) {
  const trimmed = part.trim()
  if (!trimmed || /::[a-z-]+$/i.test(stripParensAndBrackets(trimmed))) return out
  out.push(trimmed)
  // Expand top-level :where(...) / :is(...) groups (and recurse into nested ones) when the suffix after `)`
  // has no top-level combinator or pseudo-element (e.g. `:is(.bt-swatch,:not(.x)):hover` or `.card :where(.bt-swatch)[aria-pressed=true]`).
  // Skipping depth > 0 prevents expanding `:is(...)` nested inside `:not(...)` or `:has(...)`.
  let depth = 0
  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]
    if (ch === '(') { depth++; continue }
    if (ch === ')') { if (depth > 0) depth--; continue }
    if (depth !== 0 || ch !== ':') continue
    const m = /^:(?:where|is)\(/.exec(trimmed.slice(i))
    if (!m) continue
    const openIdx = i + m[0].length - 1
    const closeIdx = findMatchingParen(trimmed, openIdx)
    if (closeIdx === -1) continue
    const tail = stripParensAndBrackets(trimmed.slice(closeIdx + 1))
    if (!/::|[\s>+~]/.test(tail)) {
      const inner = trimmed.slice(openIdx + 1, closeIdx)
      for (const innerPart of splitTopLevelCommas(inner)) {
        expandFunctionalSelectors(innerPart, out)
      }
    }
    i = closeIdx
  }
  return out
}

// Static literal guard over ds-bot/src/client/*.js CSS strings: catches direct, multiline, nested, and
// mid-selector :where()/:is() rules declaring non-relative position on centralized hit-target classes,
// while ignoring matches inside `:not(...)` / attribute values and whitespace inside functional pseudo-classes.
// Note: dynamic JS template interpolation of `position` declarations is outside static regex scope and
// is covered at runtime by ds-bot/test/browser/hit-targets.test.js asserting getComputedStyle(el).position === 'relative'
// for every centralized class under the full client CSS cascade.
function findPositionOverrides(src, centralizedClasses) {
  const hits = []
  const posDeclRe = /([^{};`]+)\{([^{}]*position\s*:\s*(?:static|absolute|fixed|sticky)\b[^{}]*)\}/g
  for (const m of src.matchAll(posDeclRe)) {
    const sel = m[1].trim()
    const decl = m[2].trim()
    const candidates = []
    for (const rawPart of splitTopLevelCommas(sel)) {
      expandFunctionalSelectors(rawPart, candidates)
    }
    for (const cls of centralizedClasses) {
      const clsRe = new RegExp(`\\.${cls}(?![a-z0-9_-])`, 'g')
      const targetsSelf = candidates.some((part) => {
        const topLevel = stripParensAndBrackets(part)
        for (const cm of topLevel.matchAll(clsRe)) {
          const tail = topLevel.slice(cm.index + cls.length + 1)
          if (!/::|[\s>+~]/.test(tail)) return true
        }
        return false
      })
      if (targetsSelf) hits.push(`${sel}{${decl}}`)
    }
  }
  return hits
}

test('findPositionOverrides catches multiline, comma whitespace, nested/mid-selector :where/:is, and parameterized :not() without false positives', () => {
  const classes = ['bt-swatch', 'bt-mini']
  assert.equal(findPositionOverrides('.bt-swatch,\n.bt-other{position:absolute}', classes).length, 1)
  assert.equal(findPositionOverrides('.bt-swatch , .bt-other{position:fixed}', classes).length, 1)
  assert.equal(findPositionOverrides('.bt-swatch, .bt-other::after{position:sticky}', classes).length, 1)
  assert.equal(findPositionOverrides(':where(.bt-swatch , .bt-other):hover{position:static}', classes).length, 1)
  assert.equal(findPositionOverrides(':is(.bt-swatch,:not(.x)){position:absolute}', classes).length, 1)
  assert.equal(findPositionOverrides('.card :where(.bt-swatch)[aria-pressed=true]{position:fixed}', classes).length, 1)
  assert.equal(findPositionOverrides('.bt-swatch:not(.a, .b){position:absolute}', classes).length, 1)
  assert.equal(findPositionOverrides('.bt-swatch:not(.a .b){position:absolute}', classes).length, 1)
  assert.equal(findPositionOverrides(':is(.bt-swatch):not(.a, .b){position:absolute}', classes).length, 1)
  assert.equal(findPositionOverrides('.bt-swatch[data-label="a b"]{position:fixed}', classes).length, 1)
  assert.equal(findPositionOverrides('.foo:not(.bt-swatch){position:absolute}', classes).length, 0)
  assert.equal(findPositionOverrides('.foo:not(:is(.bt-swatch)){position:absolute}', classes).length, 0)
  assert.equal(findPositionOverrides('.bt-swatch:not(.a) .child{position:absolute}', classes).length, 0)
  assert.equal(findPositionOverrides('.bt-swatch:not(.a)::after{position:absolute}', classes).length, 0)
  assert.equal(findPositionOverrides(':where(.bt-swatch,.bt-mini)::after{position:absolute}', classes).length, 0)
  assert.equal(findPositionOverrides(':is(.bt-swatch,.bt-mini) .child{position:absolute}', classes).length, 0)
})

test('Full client CSS cascade does not override centralized :where(...) hit-target ::after or position:relative', () => {
  const centralizedClasses = [
    'bt-hit-target',
    'bt-swatch',
    'bt-us-swatch',
    'bt-avedit-tab',
    'bt-mini',
    'bt-switch',
    'bt-ui-search-clear',
    'bt-folder-mode-switch',
    'bt-folder-mode-done',
    'bt-menu-color-dot',
  ]
  const clientFiles = listJsFiles(join(PLUGIN, 'src', 'client'))
  const conflicts = []
  for (const file of clientFiles) {
    const src = readFileSync(file, 'utf8')
    const rel = file.slice(PLUGIN.length + 1)
    for (const cls of centralizedClasses) {
      // Any ::after rule targeting a centralized class must only be the canonical :where(...) rule in styles.js
      // or the intentional .bt-swatch-custom::after{content:none} override.
      const afterRe = new RegExp(`\\.${cls}(?![a-z0-9_-])[^{};]*::after\\s*\\{[^}]*\\}`, 'g')
      for (const m of src.matchAll(afterRe)) {
        const snippet = m[0]
        const isCanonical = rel === join('src', 'client', 'styles.js') && snippet.includes('var(--bt-hit-min,28px)')
        if (!isCanonical) conflicts.push(`${rel}: competing ::after rule: ${snippet}`)
      }
    }
    // Guard against overriding position:relative (static/absolute/fixed/sticky) on a centralized hit-target class itself
    // (excluding pseudo-elements such as ::after/::before and descendant/sibling combinators).
    for (const hit of findPositionOverrides(src, centralizedClasses)) {
      conflicts.push(`${rel}: non-relative position override: ${hit}`)
    }
  }
  assert.deepEqual(conflicts, [], `Found CSS cascade conflicts with centralized :where(...) hit targets:\n${conflicts.join('\n')}`)

  // Verify SectionMenu renders at most 6 color dots (None + <= 5 SECTION_COLORS) so 200px menus never overflow.
  const ctxMenuSrc = readFileSync(join(PLUGIN, 'src', 'client', 'context-menu.js'), 'utf8')
  const colorMatch = ctxMenuSrc.match(/const SECTION_COLORS\s*=\s*\[([^\]]+)\]/)
  assert.ok(colorMatch, 'context-menu.js should define SECTION_COLORS')
  const colorCount = colorMatch[1].split(',').map(s => s.trim()).filter(Boolean).length
  assert.ok(colorCount <= 5, `SECTION_COLORS has ${colorCount} entries; <= 5 is required to fit 200px .bt-menu with 17px classic scrollbar`)
})
