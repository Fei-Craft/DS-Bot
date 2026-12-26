import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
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
  assert.doesNotMatch(css.ISLAND_CSS, /\.bt-island-page-dot\)::after/)
  assert.doesNotMatch(css.ISLAND_CSS, /\.bt-island-page-dot:focus-visible/)
})

test('Sidebar color dots use 14px gap for 30px pitch (>28px) and support both aria-pressed and aria-checked', () => {
  assert.match(css.SIDEBAR_CSS, /\.bt-menu-colors\{display:flex;align-items:center;gap:14px;padding:6px 8px\}/)
  assert.match(css.SIDEBAR_CSS, /\.bt-menu-color-dot:is\(\[aria-pressed=true\],\[aria-checked=true\]\)/)
})

test('Usage swatches use >= 12px gap so 18px swatches have 2px clearance at 28px hit size', () => {
  assert.match(css.USAGE_CSS, /\.bt-us-swatches\{[^}]*gap:12px\b/)
})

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
