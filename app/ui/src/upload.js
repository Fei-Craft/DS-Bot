import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'
import { fileSizeText } from './image-cache.js'

const GATEWAY_TRANSPORT_CODES = new Set(['gateway/internal', 'gateway/timeout', 'gateway/unavailable'])
const DEFAULT_STALL_TIMEOUT_MS = 30_000
// After the request body is completely transmitted, allow the host's 120s file staging budget plus margin.
const DEFAULT_RESPONSE_TIMEOUT_MS = 125_000
const UPLOAD_TRANSIENT_RETRY_DELAY_MS = 250
const FALLBACK_MAX_BATCH_BYTES = 64 * 1024 * 1024
const stagedByteCost = (size, isImage) => (isImage ? Math.ceil(size / 3) * 4 : size)

function makeUploadAbortError() {
  const err = new Error('Upload aborted')
  err.name = 'AbortError'
  return err
}

function isTransientUploadFailure(error, signal) {
  if (!error || signal?.aborted) return false
  if (error.name === 'AbortError') return true
  if (error.transport === true) return true
  return error.code === 'bot/network' || error.code === 'bot/unavailable'
}

function waitAbortable(ms, signal) {
  if (signal?.aborted) return Promise.reject(makeUploadAbortError())
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(makeUploadAbortError())
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener?.('abort', onAbort)
      resolve()
    }, ms)
    timer?.unref?.()
    signal?.addEventListener?.('abort', onAbort, { once: true })
  })
}

/**
 * Uploads one raw binary attachment to `POST api/bot/upload` with real XHR upload progress,
 * stall-timeout protection, and AbortSignal support, avoiding base64-in-JSON memory expansion
 * for large files.
 * @param {Blob|File} file
 * @param {{ isImage?: boolean, mediaType?: string, name?: string, sessionId?: string, idempotencyKey?: string, onProgress?: (pct: number) => void, signal?: AbortSignal, stallTimeoutMs?: number, responseTimeoutMs?: number }} [options]
 * @returns {Promise<{ id: string }>}
 */
export function uploadAttachment(file, { isImage = false, mediaType = '', name = '', sessionId = '', idempotencyKey = '', onProgress, signal, stallTimeoutMs = DEFAULT_STALL_TIMEOUT_MS, responseTimeoutMs = DEFAULT_RESPONSE_TIMEOUT_MS } = {}) {
  const makeAbort = () => {
    const err = new Error('Upload aborted')
    err.name = 'AbortError'
    return err
  }
  if (signal?.aborted) return Promise.reject(makeAbort())
  if (typeof globalThis.XMLHttpRequest !== 'function') {
    return Promise.reject(Object.assign(new Error('Binary upload unavailable'), { code: 'bot/upload-unavailable' }))
  }
  const effectiveStallMs = Number.isFinite(stallTimeoutMs) && stallTimeoutMs > 0 ? stallTimeoutMs : DEFAULT_STALL_TIMEOUT_MS
  const effectiveResponseMs = Number.isFinite(responseTimeoutMs) && responseTimeoutMs > 0
    ? Math.max(responseTimeoutMs, effectiveStallMs)
    : Math.max(DEFAULT_RESPONSE_TIMEOUT_MS, effectiveStallMs)
  return new Promise((resolve, reject) => {
    const xhr = new globalThis.XMLHttpRequest()
    let settled = false
    let stallTimer = null
    let lastLoaded = -1
    let bodySent = false
    const clearStallTimer = () => {
      if (stallTimer !== null) {
        clearTimeout(stallTimer)
        stallTimer = null
      }
    }
    const finish = (fn) => {
      if (settled) return
      settled = true
      clearStallTimer()
      signal?.removeEventListener?.('abort', onAbort)
      fn()
    }
    const rejectTimeout = () => {
      finish(() => {
        try { xhr.abort() } catch { /* ignore */ }
        reject(Object.assign(new Error(t('Lost connection while waiting for a response.')), {
          code: 'bot/network',
          transport: true,
          timeout: true,
          phase: DELIVERY_PHASE.NOT_DELIVERED,
        }))
      })
    }
    const armStallTimer = (ms = effectiveStallMs) => {
      clearStallTimer()
      stallTimer = setTimeout(rejectTimeout, ms)
      stallTimer?.unref?.()
    }
    const onAbort = () => {
      finish(() => {
        try { xhr.abort() } catch { /* ignore */ }
        reject(makeAbort())
      })
    }
    signal?.addEventListener?.('abort', onAbort, { once: true })
    xhr.open('POST', 'api/bot/upload', true)
    xhr.setRequestHeader('X-Upload-Kind', isImage ? 'image' : 'file')
    if (name) xhr.setRequestHeader('X-File-Name', encodeURIComponent(name))
    const contentType = mediaType || file?.type || 'application/octet-stream'
    xhr.setRequestHeader('X-Media-Type', contentType)
    if (sessionId) xhr.setRequestHeader('X-Session-Id', sessionId)
    if (idempotencyKey) xhr.setRequestHeader('X-Upload-Idempotency-Key', idempotencyKey)
    if (xhr.upload) {
      xhr.upload.onprogress = (event) => {
        if (settled) return
        if (Number.isFinite(event.loaded) && event.loaded > lastLoaded) {
          lastLoaded = event.loaded
          if (!bodySent) armStallTimer(effectiveStallMs)
        }
        if (event.lengthComputable && event.total > 0) {
          const pct = Math.max(5, Math.min(95, Math.round((event.loaded / event.total) * 95)))
          onProgress?.(pct)
        }
      }
      xhr.upload.onload = () => {
        if (settled || bodySent) return
        bodySent = true
        armStallTimer(effectiveResponseMs)
      }
    }
    xhr.onload = () => {
      let body = null
      const rawText = typeof xhr.responseText === 'string' ? xhr.responseText : ''
      if (rawText.trim() !== '') {
        try {
          const parsed = JSON.parse(rawText)
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) body = parsed
        } catch {
          body = null
        }
      }
      if (xhr.status === 404 || xhr.status === 405) {
        finish(() => reject(Object.assign(new Error(`HTTP ${xhr.status}`), { code: 'bot/upload-unavailable', status: xhr.status })))
        return
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        if (body?.ok === true && typeof body.value?.id === 'string' && body.value.id !== '') {
          onProgress?.(100)
          finish(() => resolve(body.value))
          return
        }
        const hasStructuredError = body?.ok === false
          && body?.error !== null
          && typeof body?.error === 'object'
          && !Array.isArray(body.error)
          && typeof body.error.code === 'string'
          && body.error.code !== ''
        if (!hasStructuredError) {
          // A truncated or malformed HTTP 2xx body means the transfer/response broke in flight;
          // upload runs before `send`, so delivery phase remains `not-delivered`.
          finish(() => reject(Object.assign(new Error(t('Lost connection while waiting for a response.')), {
            code: 'bot/network',
            status: xhr.status,
            transport: true,
            phase: DELIVERY_PHASE.NOT_DELIVERED,
          })))
          return
        }
        const code = body.error.code
        const msg = body.error.message || `HTTP ${xhr.status}`
        const transport = GATEWAY_TRANSPORT_CODES.has(code)
        finish(() => reject(Object.assign(new Error(msg), {
          code,
          status: xhr.status,
          ...(transport ? { transport: true } : {}),
          phase: DELIVERY_PHASE.NOT_DELIVERED,
        })))
        return
      }
      const msg = body?.error?.message || `HTTP ${xhr.status}`
      const code = body?.error?.code || (xhr.status >= 500 || xhr.status === 408 ? `HTTP_${xhr.status}` : 'bot/error')
      const transport = xhr.status >= 500 || xhr.status === 408 || GATEWAY_TRANSPORT_CODES.has(code)
      finish(() => reject(Object.assign(new Error(msg), {
        code,
        status: xhr.status,
        ...(transport ? { transport: true } : {}),
        phase: DELIVERY_PHASE.NOT_DELIVERED,
      })))
    }
    const rejectNetwork = () => {
      finish(() => reject(Object.assign(new Error('Upload failed'), {
        code: 'bot/network',
        transport: true,
        phase: DELIVERY_PHASE.NOT_DELIVERED,
      })))
    }
    xhr.onerror = rejectNetwork
    xhr.ontimeout = rejectTimeout
    xhr.onabort = () => {
      // Only treat as intentional AbortError when the caller's signal was aborted; an unsolicited
      // browser/OS XHR abort (e.g. sleep/wake or dropped connection) is a retryable transport error.
      if (signal?.aborted) {
        finish(() => reject(makeAbort()))
      } else {
        rejectNetwork()
      }
    }
    armStallTimer()
    try {
      xhr.send(file)
    } catch (err) {
      finish(() => reject(err))
    }
  })
}

function markPreSendFailure(error) {
  if (!error || typeof error !== 'object' || error.name === 'AbortError') return error
  if (error.phase === DELIVERY_PHASE.NOT_DELIVERED) return error
  try {
    error.phase = DELIVERY_PHASE.NOT_DELIVERED
    return error
  } catch {
    return Object.assign(new Error(error.message ?? String(error)), {
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.status !== undefined ? { status: error.status } : {}),
      ...(error.transport !== undefined ? { transport: error.transport } : {}),
      ...(error.details !== undefined ? { details: error.details } : {}),
      cause: error,
      phase: DELIVERY_PHASE.NOT_DELIVERED,
    })
  }
}

function bytesToBase64(bytes) {
  if (typeof globalThis.btoa === 'function') {
    const CHUNK = 0x2000
    let binary = ''
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode(...bytes.subarray(i, i + CHUNK))
    }
    return globalThis.btoa(binary)
  }
  if (typeof globalThis.Buffer === 'function') {
    return globalThis.Buffer.from(bytes).toString('base64')
  }
  return ''
}

async function fileToBase64(file, signal) {
  if (signal?.aborted) throw makeUploadAbortError()
  if (typeof file?.arrayBuffer === 'function') {
    const buf = await file.arrayBuffer()
    if (signal?.aborted) throw makeUploadAbortError()
    return bytesToBase64(new Uint8Array(buf))
  }
  if (typeof globalThis.FileReader === 'function') {
    return new Promise((resolve, reject) => {
      const reader = new globalThis.FileReader()
      const onAbort = () => {
        try { reader.abort() } catch {}
        reject(makeUploadAbortError())
      }
      signal?.addEventListener?.('abort', onAbort, { once: true })
      reader.onload = () => {
        signal?.removeEventListener?.('abort', onAbort)
        if (signal?.aborted) { reject(makeUploadAbortError()); return }
        const result = String(reader.result ?? '')
        const comma = result.indexOf(',')
        resolve(comma >= 0 ? result.slice(comma + 1) : result)
      }
      reader.onerror = () => {
        signal?.removeEventListener?.('abort', onAbort)
        reject(reader.error ?? new Error(t('Failed to read file')))
      }
      reader.readAsDataURL(file)
    })
  }
  return ''
}

export async function stageSingleAttachment(item, actions, { sessionId = '', idempotencyKey = '', onProgress, signal } = {}) {
  if (signal?.aborted) throw makeUploadAbortError()
  if (typeof actions?.uploadAttachment === 'function') {
    onProgress?.(5)
    try {
      const staged = await actions.uploadAttachment(item.file, {
        isImage: item.isImage,
        mediaType: item.mediaType,
        name: item.name,
        sessionId,
        ...(idempotencyKey ? { idempotencyKey } : {}),
        onProgress,
        signal,
      })
      if (signal?.aborted) throw makeUploadAbortError()
      onProgress?.(100)
      return staged.id
    } catch (error) {
      if (error?.name === 'AbortError' || signal?.aborted) throw makeUploadAbortError()
      if (error?.code !== 'bot/upload-unavailable') throw markPreSendFailure(error)
      // Older hosts without POST /api/bot/upload fall back cleanly to base64 JSON RPC.
    }
  }
  onProgress?.(20)
  try {
    const base64 = await fileToBase64(item.file, signal)
    if (signal?.aborted) throw makeUploadAbortError()
    onProgress?.(65)
    if (item.isImage) {
      const staged = await (typeof actions?.stageImage === 'function'
        ? actions.stageImage(item.mediaType, base64, item.name, signal)
        : call('stage-image', { mediaType: item.mediaType, data: base64, name: item.name }, signal))
      if (signal?.aborted) throw makeUploadAbortError()
      onProgress?.(100)
      return staged.id
    }
    const staged = await (typeof actions?.stageFile === 'function'
      ? actions.stageFile(item.name, base64, item.mediaType, signal)
      : call('stage-file', { name: item.name, data: base64, mediaType: item.mediaType }, signal))
    if (signal?.aborted) throw makeUploadAbortError()
    onProgress?.(100)
    return staged.id
  } catch (error) {
    if (error?.name === 'AbortError' || signal?.aborted) throw makeUploadAbortError()
    throw markPreSendFailure(error)
  }
}

export async function stageAttachmentItems(items, actions, { forceReupload = false, pendingUploads = null, limits = null, sessionId = '' } = {}) {
  if (!Array.isArray(items) || items.length === 0) return { images: [], files: [], hadPreStaged: false, stagedById: new Map() }
  const maxBatch = limits?.maxBatchBytes ?? FALLBACK_MAX_BATCH_BYTES
  const batchCost = items.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
  if (batchCost > maxBatch) {
    throw markPreSendFailure(new Error(t('File too large (max {size})', { size: fileSizeText(maxBatch) })))
  }
  const imageItems = items.filter(item => item.isImage)
  if (Number.isFinite(limits?.maxImagesPerMessage) && imageItems.length > limits.maxImagesPerMessage) {
    throw markPreSendFailure(new Error(t('Too many images (max {count})', { count: limits.maxImagesPerMessage })))
  }
  if (Number.isFinite(limits?.maxMessageImageBytes)) {
    const totalImgBytes = imageItems.reduce((sum, item) => sum + (Number.isFinite(item.size) ? item.size : 0), 0)
    if (totalImgBytes > limits.maxMessageImageBytes) {
      throw markPreSendFailure(new Error(t('Images too large (max {size} total)', { size: fileSizeText(limits.maxMessageImageBytes) })))
    }
  }
  const images = []
  const files = []
  const stagedById = new Map()
  let hadPreStaged = false
  for (const item of items) {
    let stagedId = !forceReupload && typeof item.stagedId === 'string' && item.stagedId !== '' ? item.stagedId : null
    if (stagedId) hadPreStaged = true
    if (!stagedId && !forceReupload && pendingUploads?.has?.(item.id)) {
      try {
        stagedId = await pendingUploads.get(item.id)
        if (stagedId) hadPreStaged = true
      } catch {
        stagedId = null
      }
    }
    if (!stagedId) {
      stagedId = await stageSingleAttachment(item, actions, { sessionId })
    }
    if (stagedId && item?.id) stagedById.set(item.id, stagedId)
    if (item.isImage) images.push(stagedId)
    else files.push(stagedId)
  }
  return { images, files, hadPreStaged, stagedById }
}

export async function stageSingleAttachmentWithRetry(item, actions, {
  sessionId = '',
  idempotencyKey = '',
  signal,
  onProgress,
  isCurrentAttempt = () => true,
  onRetry,
} = {}) {
  const stageOnce = () => stageSingleAttachment(item, actions, {
    sessionId,
    idempotencyKey,
    signal,
    onProgress,
  })
  try {
    return await stageOnce()
  } catch (firstError) {
    if (!isCurrentAttempt() || !isTransientUploadFailure(firstError, signal)) {
      throw firstError
    }
    await waitAbortable(UPLOAD_TRANSIENT_RETRY_DELAY_MS, signal)
    if (!isCurrentAttempt()) throw makeUploadAbortError()
    onRetry?.()
    return await stageOnce()
  }
}
