// Lazy attachment staging pipeline split out of eager composer-area.js so cold start
// skips upload fallback / FileReader base64 encoding until a user actually sends or attaches.
import { call } from '../../../ds-bot/src/client/api.js'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'

const FALLBACK_MAX_BATCH_BYTES = 64 * 1024 * 1024
const stagedByteCost = (size, isImage) => (isImage ? Math.ceil(size / 3) * 4 : size)

function makeUploadAbortError() {
  const err = new Error('Upload aborted')
  err.name = 'AbortError'
  return err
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
