import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'

import { launchTestBrowser, NO_TEST_BROWSER } from './helpers/test-browser.mjs'

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))))
const APP_ROOT = join(REPO_ROOT, 'app')

async function loadClientStyles() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { CONVERSATION_CSS, SHELL_CSS } from '../ds-bot/src/client/styles.js'",
      resolveDir: APP_ROOT,
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
  })
  const mod = { exports: {} }
  const reactStub = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    useCallback: fn => fn,
    useEffect() {},
    useLayoutEffect() {},
    useRef: current => ({ current }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
  }
  runInNewContext(outputFiles[0].text, {
    module: mod,
    exports: mod.exports,
    require: name => (name === 'react' ? reactStub : name === 'react-dom' ? { createPortal: node => node } : {}),
  })
  return mod.exports
}

const { CONVERSATION_CSS, SHELL_CSS } = await loadClientStyles()

const APP_CSS = readFileSync(new URL('../ui/src/app.css', import.meta.url), 'utf8')
const COMPOSER_CLASSIC_CSS = readFileSync(new URL('../ui/src/composer-classic.css', import.meta.url), 'utf8')
const MESSAGE_PARITY_CSS = readFileSync(new URL('../ui/src/message-parity.css', import.meta.url), 'utf8')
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

test('computed styles apply persistent underlines to markdown/code links while excluding mentions, image-only, button, and card anchors', async (t) => {
  const browser = await launchTestBrowser()
  if (!browser) {
    t.skip(NO_TEST_BROWSER)
    return
  }
  try {
    const page = await browser.newPage({ viewport: { width: 800, height: 600 } })
    try {
      const appCss = APP_CSS.replace(/^@import[^\n]*\n/, '')
      await page.setContent(`<!doctype html><html><head><meta charset="utf-8"></head><body>
        <div class="bt-bubble">
          <div class="md_markdown">
            <p><a id="prose-link" href="https://example.com/docs">Docs</a></p>
            <p><a id="code-url" class="dsb-code-url" href="https://example.com/api"><code>https://example.com/api</code></a></p>
            <p><a id="mention-bubble" href="https://bots.local/bot-1">@Bot</a></p>
            <p><a id="img-only" href="https://example.com/img"><img alt="preview" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="></a></p>
            <p><a id="img-fallback" href="https://example.com/img"><span class="dsb-md-img-fallback">Fallback</span></a></p>
            <p><a id="img-pending" href="https://example.com/img"><span class="bt-md-img-pending">Loading</span></a></p>
            <p><a id="img-bt-fallback" href="https://example.com/img"><span class="bt-md-img-fallback">Fallback</span></a></p>
            <p><a id="img-with-text" href="https://example.com/img"><img alt="" src="data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw=="><span>Caption</span></a></p>
            <p><a id="role-btn" role="button" href="https://example.com/act">Action</a></p>
            <p><a id="class-btn" class="custom-btn" href="https://example.com/act">Button</a></p>
            <p><a id="class-card" class="preview-card" href="https://example.com/card">Card</a></p>
          </div>
        </div>
        <div class="bt-ububble">
          <div class="md_markdown">
            <p><a id="user-prose-link" href="https://example.com/user">User link</a></p>
            <p><a id="mention-ububble" href="https://bots.local/bot-2">@Bot2</a></p>
          </div>
        </div>
        <span id="pending-dot" class="dsb-pending-dot"></span>
        <div class="dsb-retry-row" data-active="1"><span id="retry-dot" class="dsb-retry-dot"></span></div>
      </body></html>`)
      // Load stylesheets in the exact order main.js loads them.
      await page.addStyleTag({ content: appCss })
      await page.addStyleTag({ content: COMPOSER_CLASSIC_CSS })
      await page.addStyleTag({ content: MESSAGE_PARITY_CSS })
      await page.addStyleTag({ content: SHELL_CSS + CONVERSATION_CSS })

      const styles = await page.evaluate(() => {
        const readLink = id => {
          const cs = getComputedStyle(document.getElementById(id))
          return { line: cs.textDecorationLine, offset: cs.textUnderlineOffset }
        }
        return {
          proseLink: readLink('prose-link'),
          codeUrl: readLink('code-url'),
          userProseLink: readLink('user-prose-link'),
          imgWithText: readLink('img-with-text'),
          mentionBubble: readLink('mention-bubble'),
          mentionUbubble: readLink('mention-ububble'),
          imgOnly: readLink('img-only'),
          imgFallback: readLink('img-fallback'),
          imgPending: readLink('img-pending'),
          imgBtFallback: readLink('img-bt-fallback'),
          roleBtn: readLink('role-btn'),
          classBtn: readLink('class-btn'),
          classCard: readLink('class-card'),
          pendingAnimFull: getComputedStyle(document.getElementById('pending-dot')).animationName,
          retryAnimFull: getComputedStyle(document.getElementById('retry-dot')).animationName,
        }
      })

      assert.equal(styles.proseLink.line, 'underline')
      assert.equal(styles.proseLink.offset, '2px')
      assert.equal(styles.codeUrl.line, 'underline')
      assert.equal(styles.codeUrl.offset, '2px')
      assert.equal(styles.userProseLink.line, 'underline')
      assert.equal(styles.imgWithText.line, 'underline')

      assert.equal(styles.mentionBubble.line, 'none')
      assert.equal(styles.mentionUbubble.line, 'none')
      assert.equal(styles.imgOnly.line, 'none')
      assert.equal(styles.imgFallback.line, 'none')
      assert.equal(styles.imgPending.line, 'none')
      assert.equal(styles.imgBtFallback.line, 'none')
      assert.equal(styles.roleBtn.line, 'none')
      assert.equal(styles.classBtn.line, 'none')
      assert.equal(styles.classCard.line, 'none')

      assert.equal(styles.pendingAnimFull, 'dsb-tool-pulse')
      assert.equal(styles.retryAnimFull, 'dsb-tool-pulse')

      for (const effects of ['reduced', 'off']) {
        const anims = await page.evaluate(mode => {
          document.body.dataset.btEffects = mode
          return {
            pending: getComputedStyle(document.getElementById('pending-dot')).animationName,
            retry: getComputedStyle(document.getElementById('retry-dot')).animationName,
          }
        }, effects)
        assert.equal(anims.pending, 'none', `pending dot should not animate when data-bt-effects=${effects}`)
        assert.equal(anims.retry, 'none', `retry dot should not animate when data-bt-effects=${effects}`)
      }

      await page.evaluate(() => { delete document.body.dataset.btEffects })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      const reducedAnims = await page.evaluate(() => ({
        pending: getComputedStyle(document.getElementById('pending-dot')).animationName,
        retry: getComputedStyle(document.getElementById('retry-dot')).animationName,
      }))
      assert.equal(reducedAnims.pending, 'none')
      assert.equal(reducedAnims.retry, 'none')
    } finally {
      await page.close()
    }
  } finally {
    await browser.close()
  }
})
