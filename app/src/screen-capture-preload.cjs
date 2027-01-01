// Minimal sandboxed preload for the screen-capture region overlay window.
// Only exposes the narrow IPC bridge required to receive the frozen display
// snapshot and send back selection confirm/cancel events.
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('screenCaptureOverlay', {
  onInit: (listener) => {
    if (typeof listener !== 'function') return () => {}
    const handler = (_event, payload) => { listener(payload) }
    ipcRenderer.on('ds-bot:screen-capture:init', handler)
    return () => { ipcRenderer.removeListener('ds-bot:screen-capture:init', handler) }
  },
  onClear: (listener) => {
    if (typeof listener !== 'function') return () => {}
    const handler = () => { listener() }
    ipcRenderer.on('ds-bot:screen-capture:clear', handler)
    return () => { ipcRenderer.removeListener('ds-bot:screen-capture:clear', handler) }
  },
  ready: () => { ipcRenderer.send('ds-bot:screen-capture:ready') },
  previewReady: () => { ipcRenderer.send('ds-bot:screen-capture:preview-ready') },
  focusDisplay: () => { ipcRenderer.send('ds-bot:screen-capture:active-display') },
  confirm: (rect) => { ipcRenderer.send('ds-bot:screen-capture:confirm', rect) },
  cancel: () => { ipcRenderer.send('ds-bot:screen-capture:cancel') },
  reportError: (reason) => { ipcRenderer.send('ds-bot:screen-capture:error', reason) },
})
