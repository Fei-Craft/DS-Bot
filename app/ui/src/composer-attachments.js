// Composer attachment staging, upload lifecycle, limits, drag/drop & clipboard paste hook.
import { useCallback, useEffect, useRef, useState } from 'react'
import { fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { hasEscapeLayer } from '../../../ds-bot/src/client/overlay-hooks.js'
import { foldPastedText, pastedName } from '../../../ds-bot/src/client/paste-card.js'
import { DELIVERY_PHASE } from '../../../ds-bot/src/client/rpc-error.js'
import { newSendRequestId } from '../../../ds-bot/src/client/send-request.js'
import { heldFailedUrls, inFlightUrls, revokeUrl } from './failed-send-bar.js'
import { createChunkLoader } from './retryable-lazy.js'
import { draftFilesOf, writeDraft } from './composer-draft-store.js'
import {
  DR_EDIT_SEQ_REF,
  DR_HYDRATED_CHAT_REF,
  DR_INPUT_ACTIONS,
  DR_QUOTES_REF,
  DR_TEXT_REF,
  DR_VIEW_REF,
} from './composer-tuple-indices.js'

const STAGED_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif'])
const IMAGE_MIME_BY_EXT = Object.freeze({
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
})
const UPLOAD_TRANSIENT_RETRY_DELAY_MS = 250
const FALLBACK_MAX_ATTACHMENT_BYTES = 16 * 1024 * 1024
// Fallback matching host STAGED_TOTAL_MAX (64 MB) when host limits are not yet hydrated.
const FALLBACK_MAX_BATCH_BYTES = 64 * 1024 * 1024

export const stagedByteCost = (size, isImage) => (isImage ? Math.ceil(size / 3) * 4 : size)
const posOr = (v, fallback) => (Number.isFinite(v) && v > 0 ? v : fallback)

export function attachmentLimitsOf(roster) {
  const raw = roster?.imageLimits
  return {
    maxImageBytes: posOr(raw?.maxImageBytes, FALLBACK_MAX_ATTACHMENT_BYTES),
    maxFileBytes: posOr(raw?.maxFileBytes, FALLBACK_MAX_ATTACHMENT_BYTES),
    maxBatchBytes: posOr(raw?.maxBatchBytes, FALLBACK_MAX_BATCH_BYTES),
    maxImagesPerMessage: posOr(raw?.maxImagesPerMessage, null),
    maxMessageImageBytes: posOr(raw?.maxMessageImageBytes, null),
    imageTypes: Array.isArray(raw?.mediaTypes) && raw.mediaTypes.length > 0 ? new Set(raw.mediaTypes) : STAGED_IMAGE_TYPES,
  }
}

function normalizeAttachmentMediaType(file) {
  const raw = typeof file?.type === 'string' ? file.type.split(';')[0].trim().toLowerCase() : ''
  if (raw !== '') return raw
  const name = typeof file?.name === 'string' ? file.name.trim() : ''
  const dot = name.lastIndexOf('.')
  if (dot > 0 && dot < name.length - 1) {
    const ext = name.slice(dot + 1).toLowerCase()
    if (Object.hasOwn(IMAGE_MIME_BY_EXT, ext)) return IMAGE_MIME_BY_EXT[ext]
  }
  return ''
}

function isTransientUploadFailure(error, signal) {
  if (!error || signal?.aborted) return false
  if (error.name === 'AbortError') return true
  if (error.transport === true) return true
  return error.code === 'bot/network' || error.code === 'bot/unavailable'
}

function makeUploadAbortError() {
  const err = new Error('Upload aborted')
  err.name = 'AbortError'
  return err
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

export function bytesToBase64(bytes) {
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

const loadComposerUpload = createChunkLoader(
  () => import('./composer-upload.js'),
  /\/composer-upload(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)
let composerUploadPromise = null
let composerUploadAttempt = 0
function ensureComposerUpload() {
  if (!composerUploadPromise) {
    const attempt = composerUploadAttempt
    composerUploadPromise = loadComposerUpload(attempt).catch((error) => {
      composerUploadPromise = null
      composerUploadAttempt += 1
      throw markPreSendFailure(error)
    })
  }
  return composerUploadPromise
}
const uploadHelpers = () => ({
  bytesToBase64,
  makeUploadAbortError,
  markPreSendFailure,
  stagedByteCost,
  fallbackMaxBatchBytes: FALLBACK_MAX_BATCH_BYTES,
})

export async function stageSingleAttachment(item, actions, opts = {}) {
  if (opts?.signal?.aborted) throw makeUploadAbortError()
  const mod = await ensureComposerUpload().catch((error) => {
    if (opts?.signal?.aborted) throw makeUploadAbortError()
    throw error
  })
  if (opts?.signal?.aborted) throw makeUploadAbortError()
  return mod.stageSingleAttachment(item, actions, opts, uploadHelpers())
}

export async function stageAttachmentItems(items, actions, opts = {}) {
  if (!Array.isArray(items) || items.length === 0) return { images: [], files: [], hadPreStaged: false, stagedById: new Map() }
  if (!opts.forceReupload && items.every(item => typeof item?.stagedId === 'string' && item.stagedId !== '')) {
    const maxBatch = opts.limits?.maxBatchBytes ?? FALLBACK_MAX_BATCH_BYTES
    const batchCost = items.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
    const imageItems = items.filter(item => item.isImage)
    const tooManyImages = Number.isFinite(opts.limits?.maxImagesPerMessage) && imageItems.length > opts.limits.maxImagesPerMessage
    const totalImgBytes = imageItems.reduce((sum, item) => sum + (Number.isFinite(item.size) ? item.size : 0), 0)
    const imagesTooLarge = Number.isFinite(opts.limits?.maxMessageImageBytes) && totalImgBytes > opts.limits.maxMessageImageBytes
    if (batchCost <= maxBatch && !tooManyImages && !imagesTooLarge) {
      const images = []
      const files = []
      const stagedById = new Map()
      for (const item of items) {
        if (item?.id) stagedById.set(item.id, item.stagedId)
        if (item.isImage) images.push(item.stagedId)
        else files.push(item.stagedId)
      }
      return { images, files, hadPreStaged: true, stagedById }
    }
  }
  const mod = await ensureComposerUpload()
  return mod.stageAttachmentItems(items, actions, opts, uploadHelpers())
}

/**
 * Extracts attachable files from a drop or paste `DataTransfer`, skipping directories
 * detected via `webkitGetAsEntry()?.isDirectory` so folders are never read as 0-byte files.
 */
export function extractDroppedFiles(dataTransfer) {
  if (!dataTransfer) return { files: [], skippedDirs: 0 }
  const files = []
  let skippedDirs = 0
  const items = dataTransfer.items ? Array.from(dataTransfer.items) : []
  if (items.length > 0) {
    let sawFileItem = false
    for (const item of items) {
      if (item?.kind !== 'file') continue
      sawFileItem = true
      if (typeof item.webkitGetAsEntry === 'function') {
        try {
          const entry = item.webkitGetAsEntry()
          if (entry?.isDirectory === true) {
            skippedDirs += 1
            continue
          }
        } catch { /* ignore unavailable entry */ }
      }
      if (typeof item.getAsFile === 'function') {
        const file = item.getAsFile()
        if (file) files.push(file)
      }
    }
    if (sawFileItem || skippedDirs > 0) return { files, skippedDirs }
  }
  return { files: dataTransfer.files ? Array.from(dataTransfer.files) : [], skippedDirs: 0 }
}

export function filesFromClipboard(clipboardData) {
  return extractDroppedFiles(clipboardData)
}

export function useComposerAttachments(rt, chat, io, addFilesRef) {
  const [sessionId, chatId, , chatKey, disabled] = chat
  const [actions, field, setError] = io
  const [attachments, setAttachments] = useState([])
  const [zoomedAttachment, setZoomedAttachment] = useState(null)

  const attachmentsRef = useRef(undefined)
  attachmentsRef.current = attachments
  const seqRef = useRef(0)
  const ownedUrlsRef = useRef(undefined)
  if (ownedUrlsRef.current === undefined) ownedUrlsRef.current = new Set()

  const uploadPromisesRef = useRef(undefined)
  if (uploadPromisesRef.current === undefined) uploadPromisesRef.current = new Map()
  const uploadControllersRef = useRef(undefined)
  if (uploadControllersRef.current === undefined) uploadControllersRef.current = new Map()
  const uploadResultsRef = useRef(undefined)
  if (uploadResultsRef.current === undefined) uploadResultsRef.current = new Map()
  const uploadTokensRef = useRef(undefined)
  if (uploadTokensRef.current === undefined) uploadTokensRef.current = new Map()

  const abortAllUploads = useCallback(() => {
    for (const ctrl of uploadControllersRef.current.values()) {
      try { ctrl.abort() } catch {}
    }
    uploadControllersRef.current.clear()
    uploadPromisesRef.current.clear()
    uploadResultsRef.current.clear()
    uploadTokensRef.current.clear()
  }, [])

  const abortUpload = useCallback((id) => {
    const ctrl = uploadControllersRef.current.get(id)
    if (ctrl) {
      uploadControllersRef.current.delete(id)
      try { ctrl.abort() } catch {}
    }
    uploadPromisesRef.current.delete(id)
    uploadResultsRef.current.delete(id)
    uploadTokensRef.current.delete(id)
  }, [])

  useEffect(() => {
    setZoomedAttachment(null)
  }, [chatKey])

  useEffect(() => {
    const owned = ownedUrlsRef.current
    const controllers = uploadControllersRef.current
    const promises = uploadPromisesRef.current
    const results = uploadResultsRef.current
    const tokens = uploadTokensRef.current
    return () => {
      for (const ctrl of controllers.values()) {
        try { ctrl.abort() } catch {}
      }
      controllers.clear()
      promises.clear()
      results.clear()
      tokens.clear()
      for (const url of owned) {
        if (!heldFailedUrls.has(url) && !inFlightUrls.has(url)) revokeUrl(url)
      }
      owned.clear()
    }
  }, [])

  const patchAttachment = useCallback((id, patch) => {
    if (!rt.mounted) return
    setAttachments((current) => {
      let changed = false
      const next = current.map((item) => {
        if (item.id !== id) return item
        changed = true
        return { ...item, ...patch }
      })
      if (changed) attachmentsRef.current = next
      return changed ? next : current
    })
  }, [rt])

  const startAttachmentUpload = useCallback((item) => {
    if (!item || !item.file) return undefined
    const uploadView = rt.drafts?.[DR_VIEW_REF]?.current
    const canStage = typeof actions?.uploadAttachment === 'function'
      || (item.isImage
        ? (typeof actions?.stageImage === 'function' || typeof fetch === 'function')
        : (typeof actions?.stageFile === 'function' || typeof fetch === 'function'))
    if (!canStage) return undefined
    abortUpload(item.id)
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    const attemptToken = Symbol('upload')
    if (controller) uploadControllersRef.current.set(item.id, controller)
    uploadTokensRef.current.set(item.id, attemptToken)
    uploadResultsRef.current.delete(item.id)
    patchAttachment(item.id, { status: 'uploading', progress: 15, uploadError: null, stagedId: null })
    const isCurrentAttempt = () => (
      !controller?.signal?.aborted
      && uploadTokensRef.current.get(item.id) === attemptToken
      && rt.drafts?.[DR_VIEW_REF]?.current === uploadView
    )
    const idempotencyKey = newSendRequestId()
    const runAttempt = async () => {
      const stageOnce = () => stageSingleAttachment(item, actions, {
        sessionId: rt.sessionId ?? '',
        idempotencyKey,
        signal: controller?.signal,
        onProgress: (progress) => {
          if (!isCurrentAttempt()) return
          patchAttachment(item.id, { status: 'uploading', progress })
        },
      })
      try {
        return await stageOnce()
      } catch (firstError) {
        if (!isCurrentAttempt() || !isTransientUploadFailure(firstError, controller?.signal)) {
          throw firstError
        }
        await waitAbortable(UPLOAD_TRANSIENT_RETRY_DELAY_MS, controller?.signal)
        if (!isCurrentAttempt()) throw makeUploadAbortError()
        patchAttachment(item.id, { status: 'uploading', progress: 15, uploadError: null, stagedId: null })
        return await stageOnce()
      }
    }
    let promise
    promise = runAttempt()
      .then((stagedId) => {
        if (!isCurrentAttempt()) return stagedId
        const settled = { status: 'ready', progress: 100, stagedId, uploadError: null }
        uploadResultsRef.current.set(item.id, settled)
        patchAttachment(item.id, settled)
        return stagedId
      })
      .catch((failure) => {
        if (!isCurrentAttempt()) {
          throw failure
        }
        const msg = failure?.name === 'AbortError'
          ? t('Upload failed')
          : (failure?.message || t('Upload failed'))
        const settled = { status: 'error', progress: 0, stagedId: null, uploadError: msg }
        uploadResultsRef.current.set(item.id, settled)
        patchAttachment(item.id, settled)
        throw failure
      })
      .finally(() => {
        if (uploadTokensRef.current.get(item.id) === attemptToken) {
          uploadTokensRef.current.delete(item.id)
        }
        if (uploadPromisesRef.current.get(item.id) === promise) {
          uploadPromisesRef.current.delete(item.id)
        }
        if (controller && uploadControllersRef.current.get(item.id) === controller) {
          uploadControllersRef.current.delete(item.id)
        }
      })
    uploadPromisesRef.current.set(item.id, promise)
    // Swallow unhandled rejection from eager background staging; error state renders per-item Retry.
    promise.catch(() => {})
    return promise
  }, [actions, abortUpload, patchAttachment, rt])

  const startAttachmentUploadRef = useRef(startAttachmentUpload)
  startAttachmentUploadRef.current = startAttachmentUpload

  const retryAttachment = useCallback((id) => {
    const target = (attachmentsRef.current ?? []).find(item => item.id === id)
    if (!target) return
    setError(null)
    startAttachmentUpload(target)
  }, [setError, startAttachmentUpload])

  const buildAttachmentEntries = useCallback((rawList, extraMeta = null) => {
    const limits = attachmentLimitsOf(rt.roster)
    const next = []
    const existing = attachmentsRef.current ?? []
    let usedCost = existing.reduce((sum, item) => sum + stagedByteCost(item.size, item.isImage), 0)
    let usedImages = existing.filter(item => item.isImage).length
    let usedImageBytes = existing.reduce((sum, item) => sum + (item.isImage && Number.isFinite(item.size) ? item.size : 0), 0)
    let oversizedBytes = 0
    let overBudgetBytes = 0
    let overImageCount = 0
    let overImageBytes = 0
    for (const entry of rawList) {
      const file = entry?.file ?? entry
      if (!file) continue
      const size = Number.isFinite(file.size) ? file.size : 0
      const mediaType = normalizeAttachmentMediaType(file)
      const isImage = limits.imageTypes.has(mediaType)
      const itemMax = isImage ? limits.maxImageBytes : limits.maxFileBytes
      if (size > itemMax) {
        oversizedBytes = itemMax
        continue
      }
      if (isImage) {
        if (limits.maxImagesPerMessage !== null && usedImages + 1 > limits.maxImagesPerMessage) {
          overImageCount = limits.maxImagesPerMessage
          continue
        }
        if (limits.maxMessageImageBytes !== null && usedImageBytes + size > limits.maxMessageImageBytes) {
          overImageBytes = limits.maxMessageImageBytes
          continue
        }
      }
      const cost = stagedByteCost(size, isImage)
      if (usedCost + cost > limits.maxBatchBytes) {
        overBudgetBytes = limits.maxBatchBytes
        continue
      }
      usedCost += cost
      if (isImage) {
        usedImages += 1
        usedImageBytes += size
      }
      const previewUrl = isImage && typeof URL?.createObjectURL === 'function' ? URL.createObjectURL(file) : null
      if (previewUrl) ownedUrlsRef.current.add(previewUrl)
      seqRef.current += 1
      const pastedText = extraMeta?.pastedText ?? entry?.pastedText
      next.push({
        id: `att-${seqRef.current}`,
        file,
        name: file.name || (isImage ? `image-${seqRef.current}.${mediaType.split('/')[1] || 'png'}` : `file-${seqRef.current}`),
        size,
        mediaType,
        isImage,
        previewUrl,
        status: 'ready',
        progress: 0,
        stagedId: null,
        uploadError: null,
        ...(pastedText ? { pastedText } : {}),
      })
    }
    return { next, oversizedBytes, overBudgetBytes, overImageCount, overImageBytes }
  }, [rt])

  const addFiles = useCallback((fileList, extraMeta = null) => {
    if (disabled) return
    const list = Array.from(fileList ?? []).filter(Boolean)
    const skippedDirs = Number.isFinite(extraMeta?.skippedDirs) ? extraMeta.skippedDirs : 0
    if (list.length === 0) {
      if (skippedDirs > 0) setError(t('Folders cannot be attached as files'))
      return
    }
    const { next, oversizedBytes, overBudgetBytes, overImageCount, overImageBytes } = buildAttachmentEntries(list, extraMeta)
    if (overImageCount > 0) setError(t('Too many images (max {count})', { count: overImageCount }))
    else if (overImageBytes > 0) setError(t('Images too large (max {size} total)', { size: fileSizeText(overImageBytes) }))
    else if (oversizedBytes > 0) setError(t('File too large (max {size})', { size: fileSizeText(oversizedBytes) }))
    else if (overBudgetBytes > 0) setError(t('File too large (max {size})', { size: fileSizeText(overBudgetBytes) }))
    else if (skippedDirs > 0) setError(t('Folders cannot be attached as files'))
    else if (next.length > 0) setError(null)
    if (next.length > 0) {
      if (rt.drafts?.[DR_EDIT_SEQ_REF]) rt.drafts[DR_EDIT_SEQ_REF].current += 1
      const merged = [...(attachmentsRef.current ?? []), ...next]
      attachmentsRef.current = merged
      setAttachments(merged)
      for (const item of next) startAttachmentUpload(item)
    }
  }, [disabled, buildAttachmentEntries, startAttachmentUpload, setError, rt])

  if (addFilesRef) addFilesRef.current = addFiles

  const removeAttachment = useCallback((id) => {
    if (rt.drafts?.[DR_EDIT_SEQ_REF]) rt.drafts[DR_EDIT_SEQ_REF].current += 1
    abortUpload(id)
    setZoomedAttachment(cur => (cur?.id === id ? null : cur))
    const current = attachmentsRef.current ?? []
    const target = current.find(item => item.id === id)
    if (target?.previewUrl) {
      ownedUrlsRef.current.delete(target.previewUrl)
      if (!heldFailedUrls.has(target.previewUrl) && !inFlightUrls.has(target.previewUrl)) revokeUrl(target.previewUrl)
    }
    const next = current.filter(item => item.id !== id)
    attachmentsRef.current = next
    if (chatId && rt.drafts?.[DR_HYDRATED_CHAT_REF]?.current === chatId) {
      writeDraft({
        chatId,
        part: sessionId,
        text: rt.drafts[DR_TEXT_REF].current,
        quotes: rt.drafts[DR_QUOTES_REF].current ?? [],
        files: draftFilesOf(next),
      })
    }
    setAttachments(next)
  }, [chatId, sessionId, abortUpload, rt])

  const putBackPaste = useCallback((item) => {
    if (!item?.pastedText) return
    const inputActions = rt.drafts?.[DR_INPUT_ACTIONS]
    inputActions?.insertText(item.pastedText, inputActions.captureInsertion())
    removeAttachment(item.id)
  }, [rt, removeAttachment])

  const onFilePick = (event) => {
    addFiles(event.target?.files)
    if (event.target) event.target.value = ''
  }

  const onPaste = (event) => {
    if (disabled) return
    const { files, skippedDirs } = filesFromClipboard(event.clipboardData)
    if (files.length > 0 || skippedDirs > 0) {
      addFiles(files, skippedDirs > 0 ? { skippedDirs } : null)
      const plain = typeof event.clipboardData?.getData === 'function' ? event.clipboardData.getData('text/plain') : ''
      if (!plain) event.preventDefault()
      return
    }
    const plain = typeof event.clipboardData?.getData === 'function' ? event.clipboardData.getData('text/plain') : ''
    const kept = foldPastedText(plain)
    if (kept !== null && typeof File === 'function') {
      event.preventDefault()
      const file = new File([kept], pastedName(kept), { type: 'text/plain' })
      addFiles([file], { pastedText: kept })
    }
  }

  // Document-level clipboard paste: allow Cmd/Ctrl+V for screenshots/files even when focus is on the transcript.
  const addFilesLatestRef = useRef(addFiles)
  addFilesLatestRef.current = addFiles
  useEffect(() => {
    if (disabled || typeof document === 'undefined' || typeof document.addEventListener !== 'function') return undefined
    const onDocPaste = (event) => {
      if (event.defaultPrevented) return
      const target = event.target
      if (target && target === field.current) return
      if (hasEscapeLayer() || Boolean(document.querySelector?.('[aria-modal="true"], [role="dialog"], [role="menu"]'))) return
      const activeEl = document.activeElement
      const checkEditable = (node) => {
        if (!node || node === document.body || node === document.documentElement) return false
        if (typeof node.closest !== 'function') return false
        return Boolean(node.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""], .dsb-term, .xterm'))
      }
      if (checkEditable(target) || (activeEl && activeEl !== field.current && checkEditable(activeEl))) return
      const { files, skippedDirs } = filesFromClipboard(event.clipboardData)
      if (files.length === 0 && skippedDirs === 0) return
      event.preventDefault()
      addFilesLatestRef.current?.(files, skippedDirs > 0 ? { skippedDirs } : null)
      field.current?.focus?.({ preventScroll: true })
    }
    document.addEventListener('paste', onDocPaste)
    return () => document.removeEventListener('paste', onDocPaste)
  }, [disabled, field])

  return [
    attachments,
    attachmentsRef,
    zoomedAttachment,
    setZoomedAttachment,
    removeAttachment,
    retryAttachment,
    putBackPaste,
    onFilePick,
    onPaste,
    setAttachments,
    seqRef,
    ownedUrlsRef,
    uploadPromisesRef,
    uploadResultsRef,
    uploadTokensRef,
    abortAllUploads,
    abortUpload,
    startAttachmentUpload,
    startAttachmentUploadRef,
    buildAttachmentEntries,
  ]
}
