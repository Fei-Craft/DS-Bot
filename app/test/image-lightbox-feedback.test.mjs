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
      "export { downloadPreviewFile } from './app/ui/src/file-preview.js'",
      "export { ErrorToast } from './ds-bot/src/client/error-toast.js'",
      "export { reportDesktopActionError } from './ds-bot/src/client/action-feedback.js'",
      "export { clientErrors, clearClientErrors, noteClientError } from './ds-bot/src/client/diagnostics.js'",
    ].join('\n'),
    resolveDir: repoDir,
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'browser',
  write: false,
  logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const ReactDOM = await import('react-dom')
const mod = { exports: {} }
const fn = new Function('require', 'module', 'exports', outputFiles[0].text)
fn((id) => {
  if (id === 'react') return React
  if (id === 'react-dom') return ReactDOM
  if (id === '@deepseek-ai/dsh-client-ui-primitives') return { fileSizeText: () => '', MarkdownText: () => null, writeClipboard: async () => true }
  throw new Error(`unexpected require: ${id}`)
}, mod, mod.exports)

const { ImageLightbox, ImageContextMenu, downloadPreviewFile, ErrorToast, reportDesktopActionError, clientErrors, clearClientErrors, noteClientError } = mod.exports

const clickEl = (el) => {
  el.dispatchEvent(new window.Event('click', { bubbles: true, cancelable: true }))
}

function ToastHarness({ children }) {
  const [toast, setToast] = React.useState(null)
  const tokenRef = React.useRef(0)
  const actions = React.useMemo(() => ({
    reportError(err, where, opts) {
      noteClientError(where ?? 'action', err)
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

test('ImageLightbox handleSave preserves bridge.saveImage res.error in diagnostics while showing localized fallback toast', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const prevBridge = window.dsBotApp
  window.dsBotApp = {
    saveImage: async () => ({ ok: false, error: 'EACCES: permission denied' }),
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
          alt: 'readonly.png',
          onClose: () => {},
        }),
      ))
    })

    const saveLink = document.body.querySelector('.dsb-lightbox-save')
    await React.act(async () => {
      clickEl(saveLink)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert"')
    assert.match(alert.textContent, /Could not save this file/)
    const errors = clientErrors()
    assert.equal(errors.length, 1, `expected exactly one diagnostics entry (no duplicate fallback), got: ${JSON.stringify(errors)}`)
    assert.ok(
      errors.some(entry => entry.text.includes('image-save: EACCES: permission denied')),
      `expected diagnostics to preserve raw bridge.saveImage error, got: ${JSON.stringify(errors)}`,
    )
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    clearClientErrors()
  }
})

test('file-preview downloadPreviewFile handles Electron saveImage { ok: false }, canceled, and rejections without <a download> fallback', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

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

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null))
    })

    // 1. User cancels Save dialog -> silent no-op, no toast, no <a download>.
    window.dsBotApp = { saveImage: async () => ({ ok: false, canceled: true }) }
    await React.act(async () => {
      await downloadPreviewFile({ kind: 'image', name: 'preview.png', base64: 'iVBORw0KGgo=' })
    })
    assert.equal(container.querySelector('[role="alert"]'), null, 'canceled save must not show error toast')
    assert.equal(anchorClicks, 0, 'canceled save must not fall through to <a download>')

    // 2. Main process returns { ok: false, error } -> surfaces ErrorToast, preserves diagnostics, no <a download>.
    window.dsBotApp = { saveImage: async () => ({ ok: false, error: 'ENOSPC: no space left on device' }) }
    await React.act(async () => {
      await downloadPreviewFile({ kind: 'image', name: 'preview.png', base64: 'iVBORw0KGgo=' })
    })
    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'file-preview saveImage { ok: false } must surface ErrorToast')
    assert.match(alert.textContent, /Could not save this file/)
    assert.equal(anchorClicks, 0, 'file-preview must not fall through to <a download> on { ok: false }')
    assert.equal(clientErrors().length, 1, 'file-preview saveImage { ok: false, error } must log only one diagnostics entry')
    assert.ok(
      clientErrors().some(entry => entry.text.includes('image-save: ENOSPC: no space left on device')),
      'file-preview must preserve bridge.saveImage res.error in diagnostics',
    )

    // 3. Bridge rejects -> surfaces ErrorToast, preserves diagnostics, no <a download>.
    clearClientErrors()
    window.dsBotApp = { saveImage: async () => { throw new Error('EROFS: read-only file system') } }
    await React.act(async () => {
      await downloadPreviewFile({ kind: 'image', name: 'preview.png', base64: 'iVBORw0KGgo=' })
    })
    assert.ok(container.querySelector('[role="alert"]'), 'file-preview saveImage rejection must surface ErrorToast')
    assert.equal(anchorClicks, 0, 'file-preview must not fall through to <a download> on rejection')
    assert.equal(clientErrors().length, 1, 'file-preview saveImage rejection must log only one diagnostics entry')
    assert.ok(
      clientErrors().some(entry => entry.text.includes('image-save: EROFS: read-only file system')),
      'file-preview must preserve bridge.saveImage rejection error in diagnostics',
    )
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    document.createElement = prevCreateElement
    window.dsBotApp = prevBridge
    clearClientErrors()
  }
})

test('ImageLightbox with open=true and empty src does not increment openLightboxCount or hide Details CTA', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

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
        React.createElement(ImageLightbox, {
          open: true,
          src: '',
          alt: 'empty.png',
          onClose: () => {},
        }),
        React.createElement(ImageContextMenu, {
          menu: { x: 20, y: 20 },
          src: 'https://example.invalid/missing.png',
          filename: 'missing.png',
          onClose: () => {},
        }),
      ))
    })

    assert.equal(document.body.querySelector('.dsb-lightbox'), null, 'empty-src ImageLightbox should not render')
    const copyItem = document.body.querySelector('[data-img-action="copy"]')
    assert.ok(copyItem)
    await React.act(async () => {
      clickEl(copyItem)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert"')
    assert.ok(alert.querySelector('.bt-toast-link'), 'Details CTA must stay visible when ImageLightbox has empty src and renders nothing')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    globalThis.fetch = prevFetch
    clearClientErrors()
  }
})

test('ImageLightbox and ImageContextMenu preserve native bridge.copyImage error in diagnostics once without double-logging', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const prevBridge = window.dsBotApp
  const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const prevClipboardItem = globalThis.ClipboardItem
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: undefined })

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. bridge.copyImage returns { ok: false, error: 'unsupported-image' } and browser clipboard unavailable.
    window.dsBotApp = {
      copyImage: async () => ({ ok: false, error: 'unsupported-image' }),
    }
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, { key: 'case-1' },
        React.createElement(ImageLightbox, {
          open: true,
          src: 'data:image/png;base64,iVBORw0KGgo=',
          alt: 'sample.png',
          onClose: () => {},
        }),
      ))
    })

    const copyBtn = document.body.querySelector('.dsb-lightbox-copy')
    assert.ok(copyBtn, 'lightbox copy button should render')
    await React.act(async () => {
      clickEl(copyBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" on copy failure')
    assert.match(alert.textContent, /Copy failed/)
    assert.equal(clientErrors().length, 1, 'native copyImage { ok: false, error } must log only one diagnostics entry')
    assert.ok(
      clientErrors().some(entry => entry.text.includes('image-copy: unsupported-image')),
      'diagnostics must preserve bridge.copyImage res.error',
    )

    // 2. bridge.copyImage rejects and browser clipboard fails -> ImageContextMenu preserves rejection once.
    clearClientErrors()
    window.dsBotApp = {
      copyImage: async () => { throw new Error('clipboard-busy') },
    }
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, { key: 'case-2' },
        React.createElement(ImageContextMenu, {
          menu: { x: 20, y: 20 },
          src: 'data:image/png;base64,iVBORw0KGgo=',
          filename: 'sample.png',
          onClose: () => {},
        }),
      ))
    })

    const menuCopyBtn = document.body.querySelector('[data-img-action="copy"]')
    assert.ok(menuCopyBtn, 'context menu copy item should render')
    await React.act(async () => {
      clickEl(menuCopyBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(clientErrors().length, 1, 'native copyImage rejection must log only one diagnostics entry')
    assert.ok(
      clientErrors().some(entry => entry.text.includes('image-copy: clipboard-busy')),
      'diagnostics must preserve bridge.copyImage rejection message',
    )

    // 3. bridge.copyImage fails, but browser clipboard fallback succeeds -> no error logged or toasted.
    clearClientErrors()
    globalThis.ClipboardItem = class ClipboardItem { constructor(data) { this.data = data } }
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { write: async () => {} },
    })
    window.dsBotApp = {
      copyImage: async () => ({ ok: false, error: 'unsupported-image' }),
    }
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, { key: 'case-3' },
        React.createElement(ImageContextMenu, {
          menu: { x: 20, y: 20 },
          src: 'data:image/png;base64,iVBORw0KGgo=',
          filename: 'sample.png',
          onClose: () => {},
        }),
      ))
    })

    const fallbackCopyBtn = document.body.querySelector('[data-img-action="copy"]')
    assert.ok(fallbackCopyBtn)
    await React.act(async () => {
      clickEl(fallbackCopyBtn)
      await new Promise(resolve => setImmediate(resolve))
    })
    assert.equal(clientErrors().length, 0, 'successful browser clipboard fallback must not log native bridge error')
    assert.equal(container.querySelector('[role="alert"]'), null, 'successful fallback must not show ErrorToast')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    if (prevClipboard) Object.defineProperty(navigator, 'clipboard', prevClipboard)
    else delete navigator.clipboard
    globalThis.ClipboardItem = prevClipboardItem
    clearClientErrors()
  }
})

test('ImageLightbox handleCopy settling after close/reopen does not flash stale Copied state', async () => {
  const prevBridge = window.dsBotApp
  let resolveCopy
  window.dsBotApp = {
    copyImage: () => new Promise((resolve) => { resolveCopy = resolve }),
  }

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    const renderLightbox = (open) => React.createElement(ToastHarness, null,
      React.createElement(ImageLightbox, {
        open,
        src: 'data:image/png;base64,iVBORw0KGgo=',
        alt: 'sample.png',
        onClose: () => {},
      }),
    )

    await React.act(async () => { root.render(renderLightbox(true)) })
    const copyBtn = document.body.querySelector('.dsb-lightbox-copy')
    assert.ok(copyBtn, 'lightbox copy button should render')

    // Start async copy, then close and reopen before it settles.
    await React.act(async () => { clickEl(copyBtn) })
    await React.act(async () => { root.render(renderLightbox(false)) })
    await React.act(async () => { root.render(renderLightbox(true)) })

    // Settle the stale copy from the previous open session.
    await React.act(async () => {
      resolveCopy({ ok: true })
      await new Promise(resolve => setImmediate(resolve))
    })

    const reopenedCopyBtn = document.body.querySelector('.dsb-lightbox-copy')
    assert.ok(reopenedCopyBtn)
    assert.equal(reopenedCopyBtn.textContent, 'Copy image', 'stale copy settlement after close/reopen must not flash Copied')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    clearClientErrors()
  }
})

test('ImageLightbox handleSave deduplicates synchronous double-clicks with savingRef', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const prevBridge = window.dsBotApp
  let saveCalls = 0
  let resolveSave
  window.dsBotApp = {
    saveImage: () => {
      saveCalls += 1
      return new Promise((resolve) => { resolveSave = resolve })
    },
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

    // Trigger two synchronous clicks before React can re-render.
    await React.act(async () => {
      clickEl(saveLink)
      clickEl(saveLink)
    })
    assert.equal(saveCalls, 1, 'synchronous double-click must only invoke saveImage once')

    await React.act(async () => {
      resolveSave({ ok: true })
      await new Promise(resolve => setImmediate(resolve))
    })

    // After the first save finishes, a subsequent click should be allowed again.
    await React.act(async () => {
      clickEl(saveLink)
    })
    assert.equal(saveCalls, 2, 'subsequent save click after settlement should invoke saveImage again')
    await React.act(async () => {
      resolveSave({ ok: true })
      await new Promise(resolve => setImmediate(resolve))
    })
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    clearClientErrors()
  }
})

test('copyImageSourceInternal captures browser clipboard error into diagnostics when native bridge is unavailable', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const prevBridge = window.dsBotApp
  const prevClipboard = Object.getOwnPropertyDescriptor(navigator, 'clipboard')
  const prevClipboardItem = globalThis.ClipboardItem

  window.dsBotApp = null
  globalThis.ClipboardItem = class ClipboardItem { constructor(data) { this.data = data } }
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: {
      write: async () => {
        const err = new Error('Write permission denied')
        err.name = 'NotAllowedError'
        throw err
      },
    },
  })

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

    const copyBtn = document.body.querySelector('.dsb-lightbox-copy')
    assert.ok(copyBtn, 'copy button should render inside lightbox')

    await React.act(async () => {
      clickEl(copyBtn)
      await new Promise(resolve => setImmediate(resolve))
    })

    const alert = container.querySelector('[role="alert"]')
    assert.ok(alert, 'ErrorToast should render role="alert" when browser clipboard fails')
    assert.match(alert.textContent, /Copy failed/)

    const errors = clientErrors()
    assert.equal(errors.length, 1, 'browser clipboard failure should be logged once without duplicate fallback entry')
    assert.match(errors[0].text, /image-copy:.*Write permission denied/, 'diagnostics must retain underlying browser clipboard error message')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    window.dsBotApp = prevBridge
    if (prevClipboard) Object.defineProperty(navigator, 'clipboard', prevClipboard)
    else delete navigator.clipboard
    globalThis.ClipboardItem = prevClipboardItem
    clearClientErrors()
  }
})

test('opening ImageLightbox reactively hides default Details CTA on an already-visible ErrorToast and restores it on close', async () => {
  installMiniDom()
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  clearClientErrors()

  const container = document.createElement('div')
  document.body.appendChild(container)
  const root = createRoot(container)
  try {
    // 1. Mount ToastHarness with ImageLightbox closed and emit an error toast -> Details CTA is shown.
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null,
        React.createElement(ImageLightbox, {
          open: false,
          src: 'data:image/png;base64,iVBORw0KGgo=',
          alt: 'sample.png',
          onClose: () => {},
        }),
      ))
    })
    await React.act(async () => {
      reportDesktopActionError(new Error('Copy failed'), { where: 'image-copy', fallback: 'Copy failed' })
    })
    const toastBefore = container.querySelector('[role="alert"]')
    assert.ok(toastBefore, 'toast should be visible before lightbox opens')
    assert.ok(toastBefore.querySelector('.bt-toast-link'), 'Details CTA should render when lightbox is closed')

    // 2. Open ImageLightbox while toast is still visible -> Details CTA must disappear immediately.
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
    const toastDuring = container.querySelector('[role="alert"]')
    assert.ok(toastDuring, 'toast should remain visible above lightbox')
    assert.equal(toastDuring.querySelector('.bt-toast-link'), null, 'Details CTA must hide reactively when ImageLightbox opens')

    // 3. Close ImageLightbox while toast is still visible -> Details CTA is restored.
    await React.act(async () => {
      root.render(React.createElement(ToastHarness, null,
        React.createElement(ImageLightbox, {
          open: false,
          src: 'data:image/png;base64,iVBORw0KGgo=',
          alt: 'sample.png',
          onClose: () => {},
        }),
      ))
    })
    const toastAfter = container.querySelector('[role="alert"]')
    assert.ok(toastAfter?.querySelector('.bt-toast-link'), 'Details CTA should reappear after ImageLightbox closes')
  } finally {
    await React.act(async () => { root.unmount() })
    container.remove()
    clearClientErrors()
  }
})



