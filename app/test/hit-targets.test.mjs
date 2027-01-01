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
const realStartHtml = readFileSync(join(APP_ROOT, 'src', 'start', 'start.html'), 'utf8')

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
  assert.match(appCss, /\.dsb-attach-thumb \.dsb-attach-x:focus-visible\{outline-offset:-2px\}/)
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

const VOID_TAGS = new Set(['img', 'input', 'br', 'hr', 'meta', 'link'])
function escAttr(val) {
  return String(val).replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}
function renderTreeToHtml(node) {
  if (node == null || typeof node === 'boolean') return ''
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  }
  if (Array.isArray(node)) return node.map(renderTreeToHtml).join('')
  if (typeof node.type === 'function') return renderTreeToHtml(node.type(node.props ?? {}))
  if (typeof node.type === 'symbol') return renderTreeToHtml(node.props?.children)
  const tag = node.type
  const props = node.props ?? {}
  let attrs = ''
  for (const [key, val] of Object.entries(props)) {
    if (key === 'children' || key === 'key' || key === 'ref' || val == null || val === false || typeof val === 'function') continue
    if (key === 'style' && typeof val === 'object') {
      const cssText = Object.entries(val).map(([k, v]) => `${k.replace(/[A-Z]/g, m => `-${m.toLowerCase()}`)}:${v}`).join(';')
      attrs += ` style="${escAttr(cssText)}"`
      continue
    }
    const name = key === 'className' ? 'class' : key === 'tabIndex' ? 'tabindex' : key
    attrs += val === true ? ` ${name}` : ` ${name}="${escAttr(val)}"`
  }
  if (VOID_TAGS.has(tag)) return `<${tag}${attrs}>`
  return `<${tag}${attrs}>${renderTreeToHtml(props.children)}</${tag}>`
}

const renderedAttachRailHtml = renderTreeToHtml(ComposerAttachments({
  items: [
    {
      id: 'a-ready',
      name: 'photo.png',
      isImage: true,
      previewUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='56'%3E%3Crect width='56' height='56' fill='%234d6bfe'/%3E%3C/svg%3E",
      status: 'ready',
    },
    {
      id: 'a-err',
      name: 'broken.png',
      isImage: true,
      previewUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='56' height='56'%3E%3Crect width='56' height='56' fill='%23999'/%3E%3C/svg%3E",
      status: 'error',
      uploadError: 'Network error',
    },
    {
      id: 'a-chip',
      name: 'report.pdf',
      isImage: false,
      size: 2048,
      status: 'error',
      uploadError: 'Upload failed',
    },
  ],
  onRemove: () => {},
  onRetry: () => {},
  onZoom: () => {},
}))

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
  ${renderedAttachRailHtml}
</body>
</html>`

// Inline start.css into the real start.html and strip CSP/start.js so page.setContent() applies the real stylesheet at 720x540.
const startHtml = realStartHtml
  .replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')
  .replace('<link rel="stylesheet" href="start.css">', `<style>${startCss}</style>`)
  .replace('<script type="module" src="start.js"></script>', '')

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

      // Assign stable IDs onto the real ComposerAttachments DOM nodes.
      const thumbReady = document.querySelector('.dsb-attach-thumb[data-status="ready"]')
      const thumbErr = document.querySelector('.dsb-attach-thumb[data-status="error"]')
      const chipErr = document.querySelector('.dsb-attach-chip[data-status="error"]')
      if (!thumbReady || !thumbErr || !chipErr) {
        return ['missing rendered ComposerAttachments elements']
      }
      thumbReady.id = 'thumb-ready'
      thumbReady.querySelector('.dsb-attach-thumb-btn').id = 'thumb-ready-btn'
      thumbReady.querySelector('.dsb-attach-x').id = 'thumb-ready-x'
      thumbErr.id = 'thumb-err'
      thumbErr.querySelector('.dsb-attach-retry').id = 'thumb-err-retry'
      thumbErr.querySelector('.dsb-attach-x').id = 'thumb-err-x'
      chipErr.querySelector('.dsb-attach-retry-btn').id = 'chip-retry'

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

      // Ready thumbnail: overflow:hidden, 28x28 top-right remove quadrant (outer 10px corner follows tile border-radius), bottom-left zooms.
      if (getComputedStyle(thumbReady).overflow !== 'hidden') {
        failures.push(`#thumb-ready overflow=${getComputedStyle(thumbReady).overflow}, expected hidden`)
      }
      const tr = thumbReady.getBoundingClientRect()
      for (const [x, y] of [
        [tr.right - 14, tr.top + 2],
        [tr.right - 2, tr.top + 14],
        [tr.right - 4, tr.top + 4],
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

    // Keyboard focus on thumbnail close button uses inset outline-offset (-2px) so overflow:hidden never clips it.
    await page.locator('#thumb-ready-btn').focus()
    await page.keyboard.press('Tab')
    const thumbXFocus = await page.evaluate(() => {
      const el = document.activeElement
      const cs = el ? getComputedStyle(el) : null
      return {
        id: el?.id ?? '',
        matchesFocusVisible: Boolean(el?.matches(':focus-visible')),
        outlineStyle: cs?.outlineStyle ?? '',
        outlineWidth: cs?.outlineWidth ?? '',
        outlineOffset: cs?.outlineOffset ?? '',
      }
    })
    assert.equal(thumbXFocus.id, 'thumb-ready-x', 'Tab from #thumb-ready-btn should focus #thumb-ready-x')
    assert.equal(thumbXFocus.matchesFocusVisible, true, '#thumb-ready-x should match :focus-visible on keyboard Tab')
    assert.equal(thumbXFocus.outlineStyle, 'solid', '#thumb-ready-x should render a solid focus ring')
    assert.equal(thumbXFocus.outlineWidth, '2px', '#thumb-ready-x focus ring width should be 2px')
    assert.equal(thumbXFocus.outlineOffset, '-2px', '#thumb-ready-x focus ring should be inset (-2px) inside overflow:hidden thumbnail')

    // Real start.html at the real 720x540 start window viewport.
    await page.setViewportSize({ width: 720, height: 540 })
    await page.setContent(startHtml, { waitUntil: 'load' })
    const startFailures = await page.evaluate(() => {
      const failures = []
      const hitAt = (x, y) => document.elementFromPoint(x, y)
      const check28 = (el, label) => {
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
          if (!hit || !el.contains(hit)) {
            failures.push(`${label} ${side} (${x.toFixed(1)},${y.toFixed(1)}) hit ${hit ? `${hit.tagName}#${hit.id}.${hit.className}` : 'null'}`)
          }
        }
      }

      document.documentElement.dataset.start = ''
      document.documentElement.dataset.up = ''
      document.documentElement.dataset.sheet = 'open'

      // 1) Import card with .more open at 720x540: body fits the sheet without scroll overflow.
      const importCard = document.querySelector('section.card[data-kind="import"]')
      importCard.hidden = false
      importCard.querySelector('.card-title').textContent = 'Import existing setup'
      const more = importCard.querySelector('.more')
      more.hidden = false
      more.querySelector('[data-t^="card.import.extra"]').textContent = 'Copy your previous bots and settings.'
      more.querySelector('[data-t="card.import.model"]').textContent = 'Model: deepseek-chat'
      const changeModelBtn = more.querySelector('[data-act="toggleModels"]')
      changeModelBtn.id = 'start-link'
      changeModelBtn.textContent = 'Change model'
      const [opt1, opt2] = more.querySelectorAll('.opts label')
      opt1.id = 'start-opt1'
      opt1.querySelector('span').textContent = 'Regenerate'
      opt2.id = 'start-opt2'
      opt2.querySelector('span').textContent = 'Skip workspace'
      more.querySelector('[data-t="note.copyLater"]').textContent = 'You can also import later in Settings.'
      importCard.querySelector('[data-detail="copy"]').textContent = 'Copy'
      importCard.querySelector('[data-detail="skip"]').textContent = 'Skip'
      importCard.querySelector('[data-act="toggleMore"] span').textContent = 'Less'

      const importScroll = importCard.querySelector('.card-scroll')
      if (importScroll.scrollHeight > importScroll.clientHeight) {
        failures.push(`import card .card-scroll overflowed at 720x540 with .more open: ${importScroll.scrollHeight} > ${importScroll.clientHeight}`)
      }
      check28(changeModelBtn, '#start-link')
      check28(opt1, '#start-opt1')
      check28(opt2, '#start-opt2')

      // Expand .models and verify first model button's top edge is not stolen by Change model's 28px ::after.
      const modelsUl = more.querySelector('.models')
      modelsUl.hidden = false
      modelsUl.innerHTML = '<li><button type="button" class="btn" id="model-btn-0">deepseek-chat</button></li><li><button type="button" class="btn" id="model-btn-1">deepseek-reasoner</button></li>'
      const linkR = changeModelBtn.getBoundingClientRect()
      const model0R = document.getElementById('model-btn-0').getBoundingClientRect()
      const modelTopHit = hitAt(linkR.left + linkR.width / 2, model0R.top + 0.5)
      if (!modelTopHit || !modelTopHit.closest('#model-btn-0')) {
        failures.push(`#model-btn-0 top edge stolen by ${modelTopHit?.id || modelTopHit?.className}`)
      }

      // 2) newerUpdating card: bottom link's 28px ::after must not clip or cause vertical scroll overflow in .card-scroll.
      importCard.hidden = true
      const newerCard = document.querySelector('section.card[data-kind="newerUpdating"]')
      newerCard.hidden = false
      newerCard.querySelector('.card-title').textContent = 'Updating'
      newerCard.querySelector('.lead').textContent = 'A newer version is downloading.'
      newerCard.querySelector('[data-t="card.update.slow"]').textContent = 'Taking too long?'
      const manualLink = newerCard.querySelector('[data-act="manualDownload"]')
      manualLink.id = 'manual-link'
      manualLink.textContent = 'Download manually'
      newerCard.querySelector('[data-detail="skip"]').textContent = 'Skip'
      check28(manualLink, '#manual-link')
      const newerScroll = newerCard.querySelector('.card-scroll')
      if (newerScroll.scrollHeight > newerScroll.clientHeight) {
        failures.push(`newerUpdating .card-scroll vertical overflow: scrollHeight=${newerScroll.scrollHeight} > clientHeight=${newerScroll.clientHeight}`)
      }

      // 3) failed card with .banner-down downloading link and disclose link using long Chinese copy.
      newerCard.hidden = true
      const failedCard = document.querySelector('section.card[data-kind="failed"]')
      failedCard.hidden = false
      failedCard.querySelector('.lead').textContent = '启动核心服务失败，已检测到新版本可用于修复当前启动异常。'
      failedCard.querySelector('.do').textContent = '建议先等待更新包下载完成，或展开详细信息并复制诊断日志后重试。'
      const banner = failedCard.querySelector('.banner')
      banner.hidden = false
      banner.querySelector('.banner-row .lead').textContent = '发现新版本 v1.2.0，正在后台获取安装包'
      banner.querySelector('[data-u="available"]').hidden = true
      banner.querySelector('[data-u="installing"]').hidden = true
      banner.querySelector('[data-u="failed"]').hidden = true
      const bannerDown = banner.querySelector('.banner-down')
      bannerDown.hidden = false
      bannerDown.querySelector('[data-t="card.update.downloading"]').textContent = '正在下载更新 42%（18.4 / 43.8 MB）'
      bannerDown.querySelector('[data-t="card.update.slow"]').textContent = '下载太慢？'
      const failedManualLink = bannerDown.querySelector('[data-act="manualDownload"]')
      failedManualLink.textContent = '前往浏览器手动下载安装包'
      failedCard.querySelector('[data-main]').textContent = '重新启动'
      failedCard.querySelector('[data-act="copyDetails"]').textContent = '复制详情'
      failedCard.querySelector('[data-act="saveLog"]').textContent = '保存日志'
      const failedDisclose = failedCard.querySelector('[data-act="toggleDetails"]')
      failedDisclose.querySelector('span').textContent = '展开详细信息'
      check28(failedManualLink, 'failed .banner-down manualDownload')
      check28(failedDisclose, 'failed disclose toggleDetails')
      const failedScroll = failedCard.querySelector('.card-scroll')
      if (failedScroll.scrollHeight > failedScroll.clientHeight) {
        failures.push(`failed card .card-scroll overflowed at 720x540: ${failedScroll.scrollHeight} > ${failedScroll.clientHeight}`)
      }

      // Restore newerUpdating for the edge-press test below, and unhide .footrow .place for data-look="small".
      failedCard.hidden = true
      newerCard.hidden = false
      const place = document.querySelector('footer.footrow .place')
      place.hidden = false
      place.querySelector('.place-text').textContent = '~/.ds-bot'
      const startSmall = place.querySelector('button[data-look="small"]')
      startSmall.id = 'start-small'
      startSmall.textContent = 'Change location…'

      return failures
    })

    // Verify outer-edge press on #manual-link and #start-small delivers click without :active shrink.
    const springTapMs = await page.evaluate(() => {
      const raw = getComputedStyle(document.documentElement).getPropertyValue('--spring-tap-ms').trim()
      const val = parseFloat(raw)
      if (!Number.isFinite(val)) return 290
      return raw.endsWith('ms') ? val : raw.endsWith('s') ? val * 1000 : val
    })
    const settleMs = Math.ceil(springTapMs) + 30
    for (const [id, pointFor] of [
      ['manual-link', r => ({ x: r.left + r.width / 2, y: r.top + r.height / 2 - 13.2 })],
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

    // 4) Short-window 720x500 (@media (max-height:520px)) check with Chinese/long copy on import & failed cards.
    await page.setViewportSize({ width: 720, height: 500 })
    const shortViewportFailures = await page.evaluate(() => {
      const failures = []
      const hitAt = (x, y) => document.elementFromPoint(x, y)
      const check28 = (el, label) => {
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
          if (!hit || !el.contains(hit)) {
            failures.push(`720x500 ${label} ${side} (${x.toFixed(1)},${y.toFixed(1)}) hit ${hit ? `${hit.tagName}#${hit.id}.${hit.className}` : 'null'}`)
          }
        }
      }
      document.querySelector('section.card[data-kind="newerUpdating"]').hidden = true
      const importCard = document.querySelector('section.card[data-kind="import"]')
      importCard.hidden = false
      importCard.querySelector('.more .models').hidden = true
      importCard.querySelector('.card-title').textContent = '从已有配置导入你的助手与设置'
      importCard.querySelector('[data-t^="card.import.extra"]').textContent = '复制之前的助手记忆、模型配置和常用工作区偏好设置。'
      importCard.querySelector('[data-t="card.import.model"]').textContent = '当前默认模型：deepseek-chat'
      const changeModelBtn = importCard.querySelector('[data-act="toggleModels"]')
      changeModelBtn.textContent = '更换默认模型'
      const [opt1, opt2] = importCard.querySelectorAll('.opts label')
      opt1.querySelector('span').textContent = '重新生成本地密钥'
      opt2.querySelector('span').textContent = '跳过工作区文件'
      check28(changeModelBtn, 'import changeModel')
      check28(opt1, 'import opt1')
      check28(opt2, 'import opt2')
      check28(importCard.querySelector('[data-act="toggleMore"]'), 'import toggleMore')

      importCard.hidden = true
      const failedCard = document.querySelector('section.card[data-kind="failed"]')
      failedCard.hidden = false
      check28(failedCard.querySelector('.banner-down [data-act="manualDownload"]'), 'failed manualDownload')
      check28(failedCard.querySelector('[data-act="toggleDetails"]'), 'failed toggleDetails')
      return failures
    })
    startFailures.push(...shortViewportFailures)

    assert.deepEqual(startFailures, [], `Start wizard hit-target failures:\n${startFailures.join('\n')}`)
  } finally {
    await browser.close()
  }
})
