import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const APP_CSS = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
const APP_JS = readFileSync(new URL('../ui/src/app.js', import.meta.url), 'utf8')
const TEXT_JS = readFileSync(new URL('../../ds-bot/src/client/text.js', import.meta.url), 'utf8')

test('app.css applies persistent default underlines to markdown and code URL links while excluding button/card/mention/image anchors', () => {
  assert.match(TEXT_JS, /export const MENTION_ORIGIN = 'https:\/\/bots\.local\/'/)
  assert.match(APP_CSS, /\.md_markdown a\{[^}]*text-decoration:underline;text-underline-offset:2px;text-decoration-thickness:1px/)
  assert.match(APP_CSS, /\.md_markdown a:is\(\[role=button\],\[class\*="btn"\],\[class\*="card"\],\[href\^="https:\/\/bots\.local\/"\]\),\.md_markdown a:has\(>img:only-child,>\.dsb-md-img-fallback:only-child,>\.bt-md-img-pending:only-child,>\.bt-md-img-fallback:only-child\)\{text-decoration:none\}/)
  assert.match(APP_JS, /const anchor = `:is\(\.bt-bubble,\.bt-ububble\) a\[href="\$\{MENTION_ORIGIN\}\$\{bot\.id\}"\]`/)
  assert.match(APP_CSS, /\.md_markdown a\.dsb-code-url\{[^}]*text-decoration:underline;text-underline-offset:2px;text-decoration-thickness:1px/)
  assert.match(APP_CSS, /\.dsb-classic-chat \.dsb-tool:not\(\[data-phase=preparing\]\):not\(\[data-phase=start\]\):not\(\[data-error\]\) \.dsb-tool-dot:is\(\[data-state=ok\],\[data-state=muted\]\)\{display:none\}/)
  assert.match(APP_CSS, /@keyframes dsb-tool-pulse\{0%,100%\{opacity:1\}50%\{opacity:\.35\}\}/)
  assert.match(APP_CSS, /body\[data-bt-effects=off\] :is\([^)]*\.dsb-pending-dot[^)]*\.dsb-retry-row\[data-active\] \.dsb-retry-dot[^)]*\)\{animation:none\}/)
  assert.match(APP_CSS, /body\[data-bt-effects=reduced\] :is\([^)]*\.dsb-pending-dot[^)]*\.dsb-retry-row\[data-active\] \.dsb-retry-dot[^)]*\)\{animation:none\}/)
  assert.match(APP_CSS, /@media \(prefers-reduced-motion:reduce\)\{[^\n]*\.dsb-pending-dot,[^\n]*\.dsb-retry-row\[data-active\] \.dsb-retry-dot[^\n]*\{animation:none\}\}/)
})
