import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import { runInNewContext } from 'node:vm'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const ROOT = dirname(PLUGIN)

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { SIDE_APP_CSS } from './src/client/side-app-styles.js'",
      "export { PRIVACY_CSS } from './src/client/privacy-page.js'",
      "export { FEEDBACK_CSS } from './src/client/feedback.js'",
      "export { USER_MESSAGE_CSS } from './src/client/user-message.js'",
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

const mod = { exports: {} }
const noopReact = {
  createContext: value => ({ value, Provider: ({ children }) => children }),
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
  createElement: () => null,
  Fragment: Symbol('Fragment'),
  forwardRef: c => c,
  memo: c => c,
}
runInNewContext(outputFiles[0].text, {
  module: mod,
  exports: mod.exports,
  require: id => (id === 'react' ? noopReact : id === 'react-dom' ? { createPortal: x => x } : {}),
})

const { SIDE_APP_CSS, PRIVACY_CSS, FEEDBACK_CSS, USER_MESSAGE_CSS } = mod.exports

function ruleBody(css, selector) {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const match = css.match(new RegExp(`(?:^|\\n)${escaped}\\{([^}]*)\\}`))
  assert.ok(match, `expected CSS rule for ${selector}`)
  return match[1]
}

test('Reader Ask-Bot card uses border-box and clamps horizontally with 8px right margin', () => {
  const askRule = ruleBody(SIDE_APP_CSS, '.bt-sapp-ask')
  assert.match(askRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(askRule, /\bwidth\s*:\s*min\(320px,\s*calc\(100vw - 16px\)\)/)

  const readerSrc = readFileSync(join(PLUGIN, 'src/client/reader-app.js'), 'utf8')
  assert.match(readerSrc, /window\.innerWidth\s*-\s*320\s*-\s*8/)
  assert.match(readerSrc, /window\.innerWidth\s*-\s*node\.offsetWidth\s*-\s*8/)
  assert.match(readerSrc, /window\.innerHeight\s*-\s*node\.offsetHeight\s*-\s*8/)
})

test('Privacy dialog uses border-box, viewport-safe max-height, vertical scroll, and non-shrinking card', () => {
  const dialogRule = ruleBody(PRIVACY_CSS, '.bt-priv-dialog')
  assert.match(dialogRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(dialogRule, /\bwidth\s*:\s*min\(460px,\s*100%\)/)
  assert.match(dialogRule, /\bmax-height\s*:\s*min\(760px,\s*calc\(100% - 16px\)\)/)
  assert.match(dialogRule, /\boverflow-y\s*:\s*auto\b/)

  const cardRule = ruleBody(PRIVACY_CSS, '.bt-priv-card')
  assert.match(cardRule, /\bflex-shrink\s*:\s*0\b/)
})

test('Toast uses border-box and wraps long unbroken tokens anywhere', () => {
  const toastRule = ruleBody(FEEDBACK_CSS, '.bt-toast')
  assert.match(toastRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(toastRule, /\bmax-width\s*:\s*min\(560px,\s*calc\(100vw - 32px\)\)/)

  const textRule = ruleBody(FEEDBACK_CSS, '.bt-toast-text')
  assert.match(textRule, /\boverflow-wrap\s*:\s*anywhere\b/)
})

test('Web and desktop user attachment cards cap widths to 100% of their container', () => {
  const fileRule = ruleBody(USER_MESSAGE_CSS, '.bt-ufile')
  assert.match(fileRule, /\bwidth\s*:\s*240px\b/)
  assert.match(fileRule, /\bmax-width\s*:\s*100%(?:;|$)/)

  const imgBtnRule = ruleBody(USER_MESSAGE_CSS, '.bt-uimg-btn')
  assert.match(imgBtnRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(imgBtnRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)

  const imgRule = ruleBody(USER_MESSAGE_CSS, '.bt-uimg')
  assert.match(imgRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)

  const appCss = readFileSync(join(ROOT, 'app/ui/src/app.css'), 'utf8')
  const dsbBtnRule = ruleBody(appCss, '.dsb-uimg-btn')
  assert.match(dsbBtnRule, /\bbox-sizing\s*:\s*border-box\b/)
  assert.match(dsbBtnRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)

  const dsbImgRule = ruleBody(appCss, '.dsb-uimg')
  assert.match(dsbImgRule, /\bmax-width\s*:\s*min\(240px,\s*100%\)/)
})
