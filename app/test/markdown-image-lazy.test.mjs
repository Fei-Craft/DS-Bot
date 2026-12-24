import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
import { installMiniDom } from './mini-dom.mjs'

installMiniDom()
globalThis.IS_REACT_ACT_ENVIRONMENT = true

const appDir = fileURLToPath(new URL('..', import.meta.url))
const reactEntry = fileURLToPath(import.meta.resolve('react'))
const reactDomEntry = fileURLToPath(import.meta.resolve('react-dom'))
const reactDomClientEntry = fileURLToPath(import.meta.resolve('react-dom/client'))
const dir = mkdtempSync(join(tmpdir(), 'dsb-md-img-lazy-'))
after(() => { rmSync(dir, { recursive: true, force: true }) })

async function loadLazyWrapper() {
  const srcPath = fileURLToPath(new URL('../ui/src/lazy-client/markdown-image-lazy.js', import.meta.url))
  const rawSource = readFileSync(srcPath, 'utf8')
  const source = rawSource.replace(
    /load:\s*\(\)\s*=>\s*import\([^)]+\),/,
    'load: () => globalThis.__mdImgLazyLoad(),',
  )
  assert.notEqual(source, rawSource, 'test stub must replace dynamic import() in markdown-image-lazy.js')
  const { outputFiles } = await build({
    stdin: {
      contents: `${source}\nexport { createElement, act } from 'react'\nexport { createRoot } from 'react-dom/client'\n`,
      resolveDir: fileURLToPath(new URL('../ui/src/lazy-client/', import.meta.url)),
      loader: 'js',
    },
    bundle: true,
    format: 'esm',
    platform: 'browser',
    write: false,
    logLevel: 'silent',
    nodePaths: [join(appDir, 'node_modules')],
    plugins: [{
      name: 'md-img-lazy-stubs',
      setup(bundler) {
        bundler.onResolve({ filter: /^react$/ }, () => ({ path: reactEntry }))
        bundler.onResolve({ filter: /^react-dom$/ }, () => ({ path: reactDomEntry }))
        bundler.onResolve({ filter: /^react-dom\/client$/ }, () => ({ path: reactDomClientEntry }))
        bundler.onResolve({ filter: /dsh-primitives\.js$/ }, () => ({ path: 'dsh-primitives.js', namespace: 'md-img-stub' }))
        bundler.onLoad({ filter: /.*/, namespace: 'md-img-stub' }, () => ({
          contents: 'export const Button = ({ children }) => children; export const MarkdownText = ({ text }) => text',
          loader: 'js',
        }))
      },
    }],
  })
  const outPath = join(dir, `bundle-${Date.now()}-${Math.random().toString(16).slice(2)}.mjs`)
  writeFileSync(outPath, outputFiles[0].text)
  return import(pathToFileURL(outPath).href)
}

test('MarkdownImage lazy wrapper renders accessible loading placeholder with alt/default label while chunk is pending and swaps once loaded', async () => {
  const { MarkdownImage, createElement: h, act, createRoot } = await loadLazyWrapper()
  let resolveChunk
  globalThis.__mdImgLazyLoad = () => new Promise((resolve) => { resolveChunk = resolve })

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)

  try {
    await act(async () => {
      root.render(h('div', null,
        h(MarkdownImage, { src: 'plot.png', alt: '  Revenue chart  ' }),
        h(MarkdownImage, { src: 'empty-alt.png', alt: '   ' }),
      ))
    })

    const fallbacks = host.querySelectorAll('.dsb-md-img-fallback')
    assert.equal(fallbacks.length, 2, 'both pending images render loading fallback placeholders')
    assert.ok(fallbacks[0].className.split(' ').includes('is-loading'), 'first fallback has is-loading class')
    assert.equal(fallbacks[0].getAttribute('title'), 'plot.png')
    assert.equal(fallbacks[0].hasAttribute('data-bt-img-pending'), true)
    const status0 = fallbacks[0].querySelector('[role="status"]')
    assert.ok(status0, 'first fallback exposes role="status"')
    assert.equal(status0.getAttribute('aria-label'), 'Revenue chart')
    assert.equal(fallbacks[0].querySelector('.dsb-md-img-fallback-label')?.textContent, 'Revenue chart')

    assert.ok(fallbacks[1].className.split(' ').includes('is-loading'), 'second fallback has is-loading class')
    assert.equal(fallbacks[1].getAttribute('title'), 'empty-alt.png')
    assert.equal(fallbacks[1].hasAttribute('data-bt-img-pending'), true)
    const status1 = fallbacks[1].querySelector('[role="status"]')
    assert.ok(status1, 'second fallback exposes role="status"')
    assert.equal(status1.getAttribute('aria-label'), 'Loading image…')
    assert.equal(fallbacks[1].querySelector('.dsb-md-img-fallback-label')?.textContent, 'Loading image…')

    await act(async () => {
      resolveChunk({
        MarkdownImage: ({ src, alt }) => h('img', { className: 'loaded-md-img', src, alt }),
      })
    })

    assert.equal(host.querySelectorAll('.dsb-md-img-fallback').length, 0, 'fallbacks clear once chunk resolves')
    const imgs = host.querySelectorAll('.loaded-md-img')
    assert.equal(imgs.length, 2, 'loaded MarkdownImage renders in place of fallbacks')
    assert.equal(imgs[0].getAttribute('src'), 'plot.png')
    assert.equal(imgs[0].getAttribute('alt'), '  Revenue chart  ')
  } finally {
    await act(async () => { root.unmount() })
    host.remove()
  }
})

test('MarkdownImage lazy wrapper switches placeholder to error semantics on chunk load failure and recovers on Retry', async () => {
  const { MarkdownImage, createElement: h, act, createRoot } = await loadLazyWrapper()
  let calls = 0
  globalThis.__mdImgLazyLoad = async () => {
    calls += 1
    if (calls === 1) throw new Error('chunk load failed')
    return {
      MarkdownImage: ({ src, alt }) => h('img', { className: 'recovered-md-img', src, alt }),
    }
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const origError = console.error
  console.error = () => {}

  try {
    await act(async () => {
      root.render(h('div', null,
        h(MarkdownImage, { src: 'diagram.png', alt: 'System diagram' }),
        h(MarkdownImage, { src: 'charts/plot%20v1.png?cache=1', alt: '   ' }),
        h(MarkdownImage, { src: '', alt: '' }),
      ))
    })

    const fallbacks = host.querySelectorAll('.dsb-md-img-fallback')
    assert.equal(fallbacks.length, 3, 'all failed images render error fallback placeholders')

    for (const fb of fallbacks) {
      const classes = fb.className.split(' ')
      assert.ok(classes.includes('is-error'), 'failed fallback switches to is-error class')
      assert.equal(classes.includes('is-loading'), false, 'failed fallback drops is-loading class')
      assert.equal(fb.hasAttribute('data-bt-img-pending'), false, 'failed fallback drops data-bt-img-pending')
      assert.equal(fb.querySelector('[role="status"]'), null, 'failed fallback does not expose role="status"')
      assert.ok(fb.querySelector('[role="img"]'), 'failed fallback exposes role="img"')
    }

    assert.equal(fallbacks[0].querySelector('[role="img"]')?.getAttribute('aria-label'), 'System diagram')
    assert.equal(fallbacks[0].querySelector('.dsb-md-img-fallback-label')?.textContent, 'System diagram')
    assert.equal(fallbacks[0].getAttribute('title'), 'diagram.png')

    assert.equal(fallbacks[1].querySelector('[role="img"]')?.getAttribute('aria-label'), 'plot v1.png')
    assert.equal(fallbacks[1].querySelector('.dsb-md-img-fallback-label')?.textContent, 'plot v1.png')
    assert.equal(fallbacks[1].getAttribute('title'), 'charts/plot%20v1.png?cache=1')

    assert.equal(fallbacks[2].querySelector('[role="img"]')?.getAttribute('aria-label'), 'Image unavailable')
    assert.equal(fallbacks[2].querySelector('.dsb-md-img-fallback-label')?.textContent, 'Image unavailable')
    assert.equal(fallbacks[2].getAttribute('title'), 'Image unavailable')

    const alerts = host.querySelectorAll('[role="alert"]')
    assert.equal(alerts.length, 3, 'compact error boundary renders alongside each fallback')
    assert.equal(alerts[0].getAttribute('data-boundary'), 'markdown-image')
    const retryBtn = alerts[0].querySelector('button')
    assert.ok(retryBtn, 'compact error boundary offers Retry button')

    await act(async () => {
      retryBtn.dispatchEvent({ type: 'click', bubbles: true })
    })

    assert.equal(calls, 2, 'Retry re-invokes chunk loader once')
    assert.equal(host.querySelectorAll('.dsb-md-img-fallback').length, 0, 'all sibling error fallbacks clear after one Retry succeeds')
    assert.equal(host.querySelectorAll('[role="alert"]').length, 0, 'all sibling compact error alerts clear after one Retry succeeds')
    const imgs = host.querySelectorAll('.recovered-md-img')
    assert.equal(imgs.length, 3, 'all sibling MarkdownImage instances recover together on a single Retry')
    assert.equal(imgs[0].getAttribute('src'), 'diagram.png')
    assert.equal(imgs[1].getAttribute('src'), 'charts/plot%20v1.png?cache=1')
    assert.equal(imgs[2].getAttribute('alt'), '')
  } finally {
    console.error = origError
    await act(async () => { root.unmount() })
    host.remove()
  }
})

test('MarkdownImage lazy wrapper resets failed boundary when src prop changes and avoids resetting resolved chunk on single-instance error Retry', async () => {
  const { MarkdownImage, createElement: h, act, createRoot } = await loadLazyWrapper()
  let calls = 0
  let failSrc = 'broken.png'
  globalThis.__mdImgLazyLoad = async () => {
    calls += 1
    if (calls === 1) throw new Error('chunk load failed')
    return {
      MarkdownImage: ({ src, alt }) => {
        if (src === failSrc) throw new Error('single image render failed')
        return h('img', { className: 'ok-md-img', src, alt })
      },
    }
  }

  const host = document.createElement('div')
  document.body.appendChild(host)
  const root = createRoot(host)
  const origError = console.error
  console.error = () => {}

  try {
    await act(async () => {
      root.render(h('div', null,
        h(MarkdownImage, { src: 'first.png', alt: 'First' }),
      ))
    })
    assert.equal(host.querySelectorAll('[role="alert"]').length, 1, 'initial chunk failure enters error boundary')

    // Changing src resets the failed boundary and retries loading the chunk.
    await act(async () => {
      root.render(h('div', null,
        h(MarkdownImage, { src: 'second.png', alt: 'Second' }),
        h(MarkdownImage, { src: 'broken.png', alt: 'Broken' }),
      ))
    })
    assert.equal(calls, 2, 'src change triggers fresh chunk load after prior chunk failure')
    assert.equal(host.querySelectorAll('.ok-md-img').length, 1, 'healthy sibling renders normally')
    assert.equal(host.querySelectorAll('[role="alert"]').length, 1, 'only the throwing image enters error boundary')

    // Retrying the single throwing instance must NOT reset the already-loaded chunk.
    failSrc = null
    const retryBtn = host.querySelector('[role="alert"]')?.querySelector('button')
    assert.ok(retryBtn, 'throwing image renders compact Retry button')
    await act(async () => {
      retryBtn.dispatchEvent({ type: 'click', bubbles: true })
    })
    assert.equal(calls, 2, 'single-instance render Retry does not re-fetch an already-loaded chunk')
    assert.equal(host.querySelectorAll('.ok-md-img').length, 2, 'both images render after single-instance Retry')
  } finally {
    console.error = origError
    await act(async () => { root.unmount() })
    host.remove()
  }
})
