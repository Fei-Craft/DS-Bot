import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'
import React from 'react'
import { createRoot } from 'react-dom/client'
import { installMiniDom } from './mini-dom.mjs'

const repoDir = fileURLToPath(new URL('../..', import.meta.url))

const { outputFiles } = await build({
  stdin: {
    contents: [
      "export { ImageLightbox, ImageContextMenu } from './app/ui/src/image-lightbox.js'",
      "export { ErrorToast } from './ds-bot/src/client/error-toast.js'",
    ].join('\n'),
    resolveDir: repoDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom'],
})

const ReactDOM = await import('react-dom')
const mod = { exports: {} }
const fn = new Function('require', 'module', 'exports', outputFiles[0].text)
fn((id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return ReactDOM
  throw new Error(`unexpected require: ${id}`)
}, mod, mod.exports)

const { ImageLightbox, ImageContextMenu, ErrorToast } = mod.exports

const clickEl = (el) => {
  el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
}

function ToastHarness({ children }) {
  const [toast, setToast] = React.useState(null)
  const tokenRef = React.useRef(0)
  const actions = React.useMemo(() => ({
    reportError(err, _where, opts) {
      tokenRef.current = Math.max(Date.now(), tokenRef.current + 1)
      setToast({
        text: err?.message ?? String(err),
        token: tokenRef.current,
        ...(opts?.persistent ? { persistent: true } : {}),
        ...(opts?.action !== undefined ? { action: opts.action } : {}),
      })
    },
    dismissToast(token) {
      setToast(curr => (curr && (token === undefined || curr.token === token) ? null : curr))
    },
    openSettings() {},
  }), [])
  const useUi = pick => pick({ toast })
  return React.createElement(React.Fragment, null, children, React.createElement(ErrorToast, { useUi, actions }))
}

test('ImageLightbox handleSave reports error alert via single ErrorToast channel when saveImageSource returns false', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const prevBridge = window.dsBotApp
  window.dsBotApp = {
    saveImage: async () => ({ ok: false, error: 'invalid-image' }),
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null,
        React.createElement(ImageLightbox, {
          open: true,
          src: 'data:image/png;base64,iVBORw0KGgo=',
          alt: 'sample.png',
          onClose: () => {},
        }),
      ))
    })

    const saveLink = document.body.querySelector('.dsb-lightbox-save')
    assert.ok(saveLink, 'save link should render inside lightbox')

    await React.act(async () => {
      clickEl(saveLink)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" when save fails')
    assert.match(alert.textContent, /Could not save this file/)
    assert.equal(alert.querySelector('.bt-toast-link'), null, 'Lightbox error toast must not show Details button that opens Settings behind the lightbox')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
  }
})

test('ImageContextMenu runCopy reports error toast via single ErrorToast channel when copyImageSource returns false', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const prevBridge = window.dsBotApp
  const prevFetch = globalThis.fetch
  window.dsBotApp = null
  globalThis.fetch = async () => ({ ok: false })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null,
        React.createElement(ImageContextMenu, {
          menu: { x: 20, y: 20 },
          src: 'https://example.invalid/missing.png',
          filename: 'missing.png',
          onClose: () => {},
        }),
      ))
    })

    const copyItem = document.body.querySelector('[data-img-action="copy"]')
    assert.ok(copyItem, 'Copy image menu item should render')
    await React.act(async () => {
      clickEl(copyItem)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" for copy failure')
    assert.match(alert.textContent, /Copy failed/)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    globalThis.fetch = prevFetch
  }
})

test('ImageContextMenu suppresses Details CTA when ImageLightbox opens while async loadFull/copy is in flight', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const prevBridge = window.dsBotApp
  const prevFetch = globalThis.fetch
  window.dsBotApp = null
  globalThis.fetch = async () => ({ ok: false })

  let resolveLoadFull
  const loadFull = () => new Promise((resolve) => { resolveLoadFull = resolve })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const renderTree = ({ menuOpen, lightboxOpen }) => root.render(
      React.createElement(ToastHarness, null,
        React.createElement(ImageContextMenu, {
          menu: menuOpen ? { x: 20, y: 20 } : null,
          src: 'https://example.invalid/thumb.png',
          loadFull,
          filename: 'thumb.png',
          onClose: () => {},
        }),
        React.createElement(ImageLightbox, {
          open: lightboxOpen,
          src: 'https://example.invalid/thumb.png',
          alt: 'thumb.png',
          onClose: () => {},
        }),
      ),
    )

    await React.act(async () => { renderTree({ menuOpen: true, lightboxOpen: false }) })
    const copyItem = document.body.querySelector('[data-img-action="copy"]')
    assert.ok(copyItem, 'Copy image menu item should render')

    // Start async copy from non-lightbox context menu.
    await React.act(async () => { clickEl(copyItem) })

    // User opens the lightbox before loadFull/copy finishes and fails.
    await React.act(async () => { renderTree({ menuOpen: false, lightboxOpen: true }) })
    await React.act(async () => {
      resolveLoadFull('https://example.invalid/full.png')
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" for copy failure')
    assert.match(alert.textContent, /Copy failed/)
    assert.equal(alert.querySelector('.bt-toast-link'), null, 'Details CTA must be suppressed when a lightbox opened before the error toast emitted')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    globalThis.fetch = prevFetch
  }
})

test('ImageLightbox handleSave reports error alert without <a download> fallback when Electron saveImage rejects', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const prevBridge = window.dsBotApp
  const prevCreateElement = document.createElement.bind(document)
  let anchorClicks = 0
  document.createElement = (tag, ...rest) => {
    const el = prevCreateElement(tag, ...rest)
    if (String(tag).toLowerCase() === 'a') {
      const origClick = typeof el.click === 'function' ? el.click.bind(el) : null
      el.click = (...args) => {
        anchorClicks += 1
        return origClick?.(...args)
      }
    }
    return el
  }
  window.dsBotApp = {
    saveImage: async () => { throw new Error('EACCES: permission denied') },
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null,
        React.createElement(ImageLightbox, {
          open: true,
          src: 'data:image/png;base64,iVBORw0KGgo=',
          alt: 'locked.png',
          onClose: () => {},
        }),
      ))
    })

    const saveLink = document.body.querySelector('.dsb-lightbox-save')
    assert.ok(saveLink, 'save link should render inside lightbox')

    await React.act(async () => {
      clickEl(saveLink)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" when bridge.saveImage rejects')
    assert.match(alert.textContent, /Could not save this file/)
    assert.equal(anchorClicks, 0, 'Electron mode must not fall through to <a download> on saveImage rejection')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    document.createElement = prevCreateElement
    window.dsBotApp = prevBridge
  }
})

test('ImageLightbox handleSave reports error alert without <a download> fallback when Electron image fetch fails', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true

  const prevBridge = window.dsBotApp
  const prevFetch = globalThis.fetch
  const prevCreateElement = document.createElement.bind(document)
  let anchorClicks = 0
  document.createElement = (tag, ...rest) => {
    const el = prevCreateElement(tag, ...rest)
    if (String(tag).toLowerCase() === 'a') {
      const origClick = typeof el.click === 'function' ? el.click.bind(el) : null
      el.click = (...args) => {
        anchorClicks += 1
        return origClick?.(...args)
      }
    }
    return el
  }
  let saveCalls = 0
  window.dsBotApp = {
    saveImage: async () => { saveCalls += 1; return { ok: true } },
  }
  globalThis.fetch = async () => ({ ok: false })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null,
        React.createElement(ImageLightbox, {
          open: true,
          src: 'https://example.invalid/revoked.png',
          alt: 'revoked.png',
          onClose: () => {},
        }),
      ))
    })

    const saveLink = document.body.querySelector('.dsb-lightbox-save')
    assert.ok(saveLink, 'save link should render inside lightbox')

    await React.act(async () => {
      clickEl(saveLink)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" when resolveImageData fails in Electron mode')
    assert.match(alert.textContent, /Could not save this file/)
    assert.equal(saveCalls, 0, 'bridge.saveImage should not be invoked when image bytes could not be resolved')
    assert.equal(anchorClicks, 0, 'Electron mode must not fall through to <a download> when image fetch fails')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    document.createElement = prevCreateElement
    window.dsBotApp = prevBridge
    globalThis.fetch = prevFetch
  }
})
