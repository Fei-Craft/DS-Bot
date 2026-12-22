import assert from 'node:assert/strict'
import { test } from 'node:test'
import { loadClientBundle } from './stateful-react.js'

async function loadShellCss() {
  const code = await loadClientBundle("export { SHELL_CSS } from './src/client/styles.js'")
  const mod = { exports: {} }
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => ({}))
  return mod.exports.SHELL_CSS
}

test('SHELL_CSS keeps collapsed sidebar toggle clickable over Inbox with flat header-aligned styling', async () => {
  const css = await loadShellCss()
  assert.match(css, /html\[data-windows-titlebar\]:not\(\[data-fullscreen\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-pane::before\{left:calc\(40px \+ var\(--bt-caption-start,0px\)\)\}/)
  assert.match(css, /html\[data-windows-titlebar\] body:has\(>\.bt-pane\)>\.bt-title-toggle\[data-left=hidden\]\{z-index:calc\(var\(--bt-z-pane\) \+ 1\)\}/)
  assert.match(css, /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-ib-pane\)>\.bt-title-toggle\[data-left=hidden\]\{left:16px;top:calc\(var\(--bt-chrome-top,0px\) \+ var\(--bt-top-clearance,0px\) \+ 17px\);width:28px;height:28px;z-index:calc\(var\(--bt-z-pane\) \+ 1\);border:0;background:transparent;color:var\(--bt-ink-2\)\}/)
  assert.match(css, /html:not\(\[data-windows-titlebar\]\) body:has\(>\.bt-title-toggle\[data-left=hidden\]\)>\.bt-ib-pane \.bt-ib-top\{padding-left:52px\}/)
})
