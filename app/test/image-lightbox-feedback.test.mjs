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
      "export { clearActionFeedback, getActionFeedbackSnapshot } from './ds-bot/src/client/action-feedback.js'",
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

const { ImageLightbox, ImageContextMenu, clearActionFeedback, getActionFeedbackSnapshot, ErrorToast } = mod.exports

const clickEl = (el) => {
  el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
}

test('ImageLightbox handleSave reports error alert when saveImageSource returns false', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearActionFeedback()

  const prevBridge = window.dsBotApp
  window.dsBotApp = {
    saveImage: async () => ({ ok: false, error: 'invalid-image' }),
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(ImageLightbox, {
          open: true,
          src: 'data:image/png;base64,iVBORw0KGgo=',
          alt: 'sample.png',
          onClose: () => {},
        }),
        React.createElement(ErrorToast, {
          useUi: pick => pick({ toast: null }),
          actions: { dismissToast() {}, openSettings() {} },
        }),
      ))
    })

    const saveLink = document.body.querySelector('.dsb-lightbox-save')
    assert.ok(saveLink, 'save link should render inside lightbox')

    await React.act(async () => {
      clickEl(saveLink)
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.equal(getActionFeedbackSnapshot()?.text, 'Could not save this file')
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" when save fails')
    assert.match(alert.textContent, /Could not save this file/)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    clearActionFeedback()
  }
})

test('ImageContextMenu runCopy reports error toast when copyImageSource returns false', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearActionFeedback()

  const prevBridge = window.dsBotApp
  const prevFetch = globalThis.fetch
  window.dsBotApp = null
  globalThis.fetch = async () => ({ ok: false })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(React.Fragment, null,
        React.createElement(ImageContextMenu, {
          menu: { x: 20, y: 20 },
          src: 'https://example.invalid/missing.png',
          filename: 'missing.png',
          onClose: () => {},
        }),
        React.createElement(ErrorToast, {
          useUi: pick => pick({ toast: null }),
          actions: { dismissToast() {}, openSettings() {} },
        }),
      ))
    })

    const copyItem = document.body.querySelector('[data-img-action="copy"]')
    assert.ok(copyItem, 'Copy image menu item should render')
    await React.act(async () => {
      clickEl(copyItem)
      await new Promise(resolve => setImmediate(resolve))
    })

    assert.equal(getActionFeedbackSnapshot()?.text, 'Copy failed')
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" for copy failure')
    assert.match(alert.textContent, /Copy failed/)
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    globalThis.fetch = prevFetch
    clearActionFeedback()
  }
})
