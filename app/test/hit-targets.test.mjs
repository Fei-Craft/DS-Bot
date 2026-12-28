import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { launchTestBrowser } from './helpers/test-browser.mjs'

const APP_ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
const appCss = readFileSync(join(APP_ROOT, 'ui', 'src', 'app.css'), 'utf8')
const startCss = readFileSync(join(APP_ROOT, 'src', 'start', 'start.css'), 'utf8')

async function loadComposerAttachments() {
  const { outputFiles } = await build({
    stdin: {
      contents: "export { ComposerAttachments } from './ui/src/composer-rails.js'",
      resolveDir: APP_ROOT,
      loader: 'js',
    },
    bundle: true,
    format: 'cjs',
    platform: 'browser',
    nodePaths: [join(APP_ROOT, 'node_modules')],
    write: false,
    logLevel: 'silent',
    external: ['react', 'react-dom'],
    plugins: [{
      name: 'hit-target-rails-stub',
      setup(bundler) {
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'ht-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'ht-stub' }, () => ({
          contents: `
            export const fileExtension = name => /\\.([^./\\\\]+)$/.exec(String(name ?? ''))?.[1] ?? ''
            export const fileSizeText = bytes => Number.isFinite(bytes) ? bytes + ' B' : ''
          `,
          loader: 'js',
        }))
      },
    }],
  })
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
    Fragment: Symbol('Fragment'),
    useEffect() {},
    useMemo: make => make(),
    useRef: current => ({ current }),
    useState: initial => [initial, () => {}],
  }
  const mod = { exports: {} }
  const req = (id) => {
    if (id === 'react') return react
    if (id === 'react-dom') return { createPortal: x => x }
    throw new Error(`unexpected require: ${id}`)
  }
  runInNewContext(`(function(require, module, exports){${outputFiles[0].text}})`, {
    console, setTimeout, clearTimeout,
  })(req, mod, mod.exports)
  return mod.exports.ComposerAttachments
}

const ComposerAttachments = await loadComposerAttachments()

function collectNodes(node, pred, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const item of node) collectNodes(item, pred, out)
    return out
  }
  if (pred(node)) out.push(node)
  if (node.props?.children) collectNodes(node.props.children, pred, out)
  return out
}

test('Desktop app CSS preserves attachment thumbnail clipping, whole-tile retry, and 28px terminal close hit target', () => {
  assert.match(appCss, /\.dsb-attach-thumb\{[^}]*overflow:hidden\b/)
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-retry\{position:absolute;inset:0;/)
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-x\{[^}]*z-index:1\b/)
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-x::after\{content:"";position:absolute;inset:-2px -2px -4px -4px\}/)
  assert.match(appCss, /\.dsb-attach-retry-btn\{[^}]*min-height:28px\b/)
  assert.match(appCss, /\.dsb-term-tab\{[^}]*gap:4px\b/)
  assert.match(appCss, /\.dsb-term-tab-x::after\{[^}]*var\(--bt-hit-min,28px\)/)
})

test('ComposerAttachments omits covered zoom button in error state so Tab order matches visible retry and remove actions', () => {
  const readyTree = ComposerAttachments({
    items: [{ id: 'a1', name: 'ok.png', isImage: true, previewUrl: 'blob:ok', status: 'ready' }],
    onRemove: () => {},
    onRetry: () => {},
    onZoom: () => {},
  })
  const readyButtons = collectNodes(readyTree, n => n.type === 'button').map(n => n.props?.className)
  assert.deepEqual(readyButtons, ['dsb-attach-thumb-btn', 'dsb-attach-x'])

  const errorTree = ComposerAttachments({
    items: [{ id: 'a2', name: 'fail.png', isImage: true, previewUrl: 'blob:fail', status: 'error', uploadError: 'Network error' }],
    onRemove: () => {},
    onRetry: () => {},
    onZoom: () => {},
  })
  const errorButtons = collectNodes(errorTree, n => n.type === 'button').map(n => n.props?.className)
  assert.deepEqual(errorButtons, ['dsb-attach-retry', 'dsb-attach-x'])
  const errorImgs = collectNodes(errorTree, n => n.type === 'img')
  assert.equal(errorImgs.length, 1, 'error thumbnail still renders the preview image')
})

test('Start wizard CSS groups 28px hit targets, keeps vertical clearance in .card-scroll/.models/.opts, and avoids link/small active shrink', () => {
  assert.match(startCss, /\.card-scroll\{[^}]*padding:6px 4px;margin:-6px -4px\}/)
  assert.match(startCss, /\.more>\.models\{margin-top:6px\}/)
  assert.match(startCss, /\.more>\.opts\{margin-top:11px\}/)
  assert.match(startCss, /\.btn:not\(\[data-look=link\],\[data-look=small\]\):active\{scale:\.96\}/)
  assert.match(startCss, /:is\(\.opts label,\.btn\[data-look=link\]\)::after\{content:"";position:absolute;top:50%;left:50%;width:max\(100%,28px\);height:max\(100%,28px\);transform:translate\(-50%,-50%\)\}/)
})

const desktopHtml = `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<style>
  :root {
    --bt-main: #fff;
    --bt-card: #f7f7f8;
    --bt-hover: #eee;
    --bt-ink: #111;
    --bt-ink-2: #555;
    --bt-ink-3: #888;
    --bt-line: #ddd;
    --bt-accent: #4d6bfe;
    --bt-danger: #d93025;
    --bt-danger-soft: #fde8e6;
    --bt-knob: #fff;
    --bt-hit-min: 28px;
  }
  ${appCss}
  body { margin: 0; padding: 24px; background: var(--bt-main); color: var(--bt-ink); font-family: system-ui, sans-serif; }
  .dsb-attach-rail { align-items: flex-start; }
</style>
</head>
<body>
  <div class="dsb-term-tabs" style="padding:4px 0">
    <div class="dsb-term-tab" data-active>
      <button type="button" class="dsb-term-tab-btn" id="term-btn">bash</button>
      <button type="button" class="dsb-term-tab-x" id="term-x" aria-label="Close">&times;</button>
    </div>
  </div>
  <div class="dsb-attach-rail">
    <div class="dsb-attach-thumb" id="thumb-ready" data-status="ready">
      <button type="button" class="dsb-attach-thumb-btn" id="thumb-ready-btn" aria-label="photo.png">
        <img alt="photo.png" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='56'%3E%3Crect width='56' height='56' fill='%234d6bfe'/%3E%3C/svg%3E">
      </button>
      <button type="button" class="dsb-attach-x" id="thumb-ready-x" aria-label="Remove">&times;</button>
    </div>
    <div class="dsb-attach-thumb" id="thumb-err" data-status="error">
      <img alt="broken.png" src="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='56'%3E%3Crect width='56' height='56' fill='%23999'/%3E%3C/svg%3E">
      <button type="button" class="dsb-attach-retry" id="thumb-err-retry" aria-label="Retry upload">Retry</button>
      <button type="button" class="dsb-attach-x" id="thumb-err-x" aria-label="Remove">&times;</button>
    </div>
    <div class="dsb-attach-chip" data-status="error">
      <span class="dsb-attach-text"><span class="dsb-attach-name">report.pdf</span><span class="dsb-attach-meta">Upload failed</span></span>
      <button type="button" class="dsb-attach-retry-btn" id="chip-retry">Retry</button>
      <button type="button" class="dsb-attach-x" id="chip-x" aria-label="Remove">&times;</button>
    </div>
  </div>
</body>
</html>`

const startHtml = `<!doctype html>
<html data-start="">
<head>
<meta charset="utf-8">
<style>${startCss}</style>
<style>
  body { margin: 0; padding: 24px; display: flex; flex-direction: column; gap: 24px; }
  .card { position: relative; max-width: 480px; border: 1px solid var(--bt-line); border-radius: 12px; }
</style>
</head>
<body>
  <section class="card" data-kind="import" id="import-card">
    <div class="card-scroll">
      <h2 class="card-title">Import existing setup</h2>
      <div class="more">
        <p class="small ink model-row">
          <span>Model:</span>
          <button type="button" class="btn" data-look="link" id="start-link">Change model</button>
        </p>
        <ul class="models" id="start-models">
          <li><button type="button" class="btn" id="model-btn-0">deepseek-chat</button></li>
          <li><button type="button" class="btn" id="model-btn-1">deepseek-reasoner</button></li>
        </ul>
        <div class="opts">
          <label id="start-opt1"><input type="checkbox" id="start-cb1"> Auto-start</label>
          <label id="start-opt2"><input type="checkbox" id="start-cb2"> Keep tray icon</label>
        </div>
      </div>
    </div>
  </section>

  <section class="card" data-kind="newerUpdating" id="newer-card">
    <div class="card-scroll" id="newer-scroll">
      <h2 class="card-title">Updating</h2>
      <p class="lead">A newer version is downloading.</p>
      <p class="small"><span>Taking too long?</span> <button type="button" class="btn" data-look="link" id="manual-link">Download manually</button></p>
    </div>
  </section>

  <div class="place" id="start-place">
    <span class="place-text">~/.ds-bot</span>
    <button type="button" class="btn" data-look="small" id="start-small">Change location…</button>
  </div>
</body>
</html>`

test('Desktop shell and start wizard hit targets reach 28x28px without overlap, clipping, or active-press shrink', async (t) => {
  const browser = await launchTestBrowser()
  if (!browser) {
    t.skip('Chromium is not available locally')
    return
  }
  try {
    const page = await browser.newPage({ viewport: { width: 900, height: 760 } })
    await page.setContent(desktopHtml, { waitUntil: 'load' })

    const desktopFailures = await page.evaluate(() => {
      const failures = []
      const hitAt = (x, y) => document.elementFromPoint(x, y)

      // Terminal tab close button 28x28 + seam with tab button.
      const termX = document.getElementById('term-x')
      const txr = termX.getBoundingClientRect()
      const tcx = txr.left + txr.width / 2
      const tcy = txr.top + txr.height / 2
      for (const [side, x, y] of [
        ['left', tcx - 13.4, tcy],
        ['right', tcx + 13.4, tcy],
        ['top', tcx, tcy - 13.4],
        ['bottom', tcx, tcy + 13.4],
      ]) {
        const hit = hitAt(x, y)
        if (!hit || !hit.closest('#term-x')) failures.push(`#term-x ${side} hit ${hit?.id || hit?.className}`)
      }
      const termBtnR = document.getElementById('term-btn').getBoundingClientRect()
      const termBtnEdge = hitAt(termBtnR.right - 1, termBtnR.top + termBtnR.height / 2)
      if (!termBtnEdge || !termBtnEdge.closest('#term-btn')) {
        failures.push(`#term-btn right edge stolen by ${termBtnEdge?.id || termBtnEdge?.className}`)
      }

      // Ready thumbnail: overflow:hidden, unclipped 28x28 remove, bottom-left zooms.
      const thumbReady = document.getElementById('thumb-ready')
      if (getComputedStyle(thumbReady).overflow !== 'hidden') {
        failures.push(`#thumb-ready overflow=${getComputedStyle(thumbReady).overflow}, expected hidden`)
      }
      const tr = thumbReady.getBoundingClientRect()
      for (const [x, y] of [
        [tr.right - 14, tr.top + 2],
        [tr.right - 2, tr.top + 14],
        [tr.right - 27, tr.top + 2],
        [tr.right - 2, tr.top + 27],
        [tr.right - 27, tr.top + 27],
      ]) {
        const hit = hitAt(x, y)
        if (!hit || !hit.closest('#thumb-ready-x')) failures.push(`#thumb-ready-x missed at (${x.toFixed(1)},${y.toFixed(1)})`)
      }
      const readyZoom = hitAt(tr.left + 10, tr.bottom - 10)
      if (!readyZoom || !readyZoom.closest('#thumb-ready-btn')) failures.push('#thumb-ready-btn zoom blocked')

      // Error thumbnail: only Retry + Remove are focusable, whole-tile retry works, top-right hits remove.
      const errFocusable = [...document.querySelectorAll('#thumb-err button, #thumb-err [tabindex]')].map(el => el.id)
      if (JSON.stringify(errFocusable) !== JSON.stringify(['thumb-err-retry', 'thumb-err-x'])) {
        failures.push(`#thumb-err focusable order=${JSON.stringify(errFocusable)}, expected ["thumb-err-retry","thumb-err-x"]`)
      }
      const te = document.getElementById('thumb-err').getBoundingClientRect()
      for (const [label, x, y] of [
        ['bottom-left', te.left + 12, te.bottom - 12],
        ['top-left', te.left + 12, te.top + 12],
      ]) {
        const hit = hitAt(x, y)
        if (!hit || !hit.closest('#thumb-err-retry')) failures.push(`#thumb-err-retry missed at ${label}`)
      }
      const errX = hitAt(te.right - 4, te.top + 4)
      if (!errX || !errX.closest('#thumb-err-x')) failures.push('#thumb-err-x blocked by retry overlay')

      // File chip retry button height >= 28px.
      const chipRetryR = document.getElementById('chip-retry').getBoundingClientRect()
      if (chipRetryR.height < 28) failures.push(`#chip-retry height ${chipRetryR.height.toFixed(1)}px < 28px`)

      return failures
    })
    assert.deepEqual(desktopFailures, [], `Desktop hit-target failures:\n${desktopFailures.join('\n')}`)

    // Start wizard: expanded .models under Change model link + bottom link inside .card-scroll.
    await page.setContent(startHtml, { waitUntil: 'load' })
    const startFailures = await page.evaluate(() => {
      const failures = []
      const hitAt = (x, y) => document.elementFromPoint(x, y)
      for (const id of ['start-link', 'start-opt1', 'start-opt2', 'manual-link']) {
        const el = document.getElementById(id)
        const r = el.getBoundingClientRect()
        const cx = r.left + r.width / 2
        const cy = r.top + r.height / 2
        const halfW = Math.max(r.width / 2, 14) - 0.6
        const halfH = Math.max(r.height / 2, 14) - 0.6
        for (const [side, x, y] of [
          ['left', cx - halfW, cy],
          ['right', cx + halfW, cy],
          ['top', cx, cy - halfH],
          ['bottom', cx, cy + halfH],
        ]) {
          const hit = hitAt(x, y)
          if (!hit || !hit.closest(`#${id}`)) {
            failures.push(`#${id} ${side} (${x.toFixed(1)},${y.toFixed(1)}) hit ${hit ? `${hit.tagName}#${hit.id}` : 'null'}`)
          }
        }
      }
      // First model button's top 1px aligned with #start-link must hit #model-btn-0, not #start-link.
      const linkR = document.getElementById('start-link').getBoundingClientRect()
      const model0R = document.getElementById('model-btn-0').getBoundingClientRect()
      const modelTopHit = hitAt(linkR.left + linkR.width / 2, model0R.top + 0.5)
      if (!modelTopHit || !modelTopHit.closest('#model-btn-0')) {
        failures.push(`#model-btn-0 top edge stolen by ${modelTopHit?.id || modelTopHit?.className}`)
      }
      // .card-scroll must not clip or create 1px vertical scroll overflow from #manual-link's 28px ::after.
      const scrollEl = document.getElementById('newer-scroll')
      if (scrollEl.scrollHeight > scrollEl.clientHeight) {
        failures.push(`#newer-scroll vertical overflow: scrollHeight=${scrollEl.scrollHeight} > clientHeight=${scrollEl.clientHeight}`)
      }
      return failures
    })

    // Verify outer-edge press on #start-link and #start-small delivers click without :active shrink.
    const springTapMs = await page.evaluate(() => {
      const raw = getComputedStyle(document.documentElement).getPropertyValue('--spring-tap-ms').trim()
      const val = parseFloat(raw)
      if (!Number.isFinite(val)) return 290
      return raw.endsWith('ms') ? val : raw.endsWith('s') ? val * 1000 : val
    })
    const settleMs = Math.ceil(springTapMs) + 30
    for (const [id, pointFor] of [
      ['start-link', r => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 - 13.2 })],
      ['start-small', r => ({ x: r.left + 1, y: r.top + r.height / 2 })],
    ]) {
      const pt = await page.evaluate((targetId) => {
        const el = document.getElementById(targetId)
        window.__edgeClicked = false
        el.addEventListener('click', () => { window.__edgeClicked = true }, { once: true })
        const r = el.getBoundingClientRect()
        return { left: r.left, top: r.top, width: r.width, height: r.height }
      }, id)
      const { x, y } = pointFor(pt)
      await page.mouse.move(x, y)
      await page.mouse.down()
      // Wait past start.css --spring-tap-ms so any regressed :active scale transition settles before mouseup.
      await page.waitForTimeout(settleMs)
      const activeScale = await page.evaluate(targetId => getComputedStyle(document.getElementById(targetId)).scale, id)
      await page.mouse.up()
      const clicked = await page.evaluate(() => window.__edgeClicked)
      if (activeScale !== 'none') startFailures.push(`#${id} shrunk on :active (scale=${activeScale})`)
      if (!clicked) startFailures.push(`#${id} dropped outer-edge click at (${x.toFixed(1)},${y.toFixed(1)})`)
    }

    assert.deepEqual(startFailures, [], `Start wizard hit-target failures:\n${startFailures.join('\n')}`)
  } finally {
    await browser.close()
  }
})
