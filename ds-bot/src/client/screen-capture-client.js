import { t } from './i18n.js'

export function captureResultToFile(result) {
  if (!result || result.ok !== true || typeof File !== 'function') return null
  let bytes = null
  if (result.bytes instanceof Uint8Array) {
    bytes = result.bytes
  } else if (result.bytes instanceof ArrayBuffer) {
    bytes = new Uint8Array(result.bytes)
  } else if (ArrayBuffer.isView(result.bytes)) {
    bytes = new Uint8Array(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength)
  } else if (typeof result.base64 === 'string' && result.base64 !== '' && typeof atob === 'function') {
    const bin = atob(result.base64)
    bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i += 1) bytes[i] = bin.charCodeAt(i)
  }
  if (!bytes || bytes.length === 0) return null
  const name = typeof result.name === 'string' && result.name.trim() !== '' ? result.name.trim() : 'screenshot.png'
  const type = typeof result.mime === 'string' && result.mime.trim() !== '' ? result.mime.trim() : 'image/png'
  return new File([bytes], name, { type })
}

export async function runScreenCapture({ onFile, fileInput, onError, onFinally } = {}) {
  try {
    const capture = typeof window !== 'undefined' ? window.dsBotApp?.captureScreen : null
    if (typeof capture !== 'function') return
    const result = await capture({
      labels: {
        instruction: t('Drag to select a region · Esc to cancel'),
        cancel: t('Cancel'),
        confirm: t('Confirm'),
      },
    })
    if (!result || result.canceled || result.busy) return
    if (!result.ok) {
      onError?.(result.error === 'permission-denied'
        ? t('Screen Recording permission is required. Enable DS Bot in System Settings > Privacy & Security > Screen Recording.')
        : t('Couldn’t capture screen'))
      return
    }
    const file = captureResultToFile(result)
    if (!file) {
      onError?.(t('Couldn’t capture screen'))
      return
    }
    if (typeof onFile === 'function') {
      onFile(file)
    } else if (typeof fileInput === 'function' && typeof DataTransfer === 'function') {
      const input = fileInput()
      if (!input) return
      const dt = new DataTransfer()
      dt.items.add(file)
      input.files = dt.files
      input.dispatchEvent(new Event('change', { bubbles: true }))
    }
  } catch {
    onError?.(t('Couldn’t capture screen'))
  } finally {
    onFinally?.()
  }
}
