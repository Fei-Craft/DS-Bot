// Session user-attachment and assistant-image rendering split out of session-chat.js
// so cold start for text-only conversations stays lean.
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { fileExtension, fileSizeText } from '../../../ds-bot/src/client/dsh-primitives.js'
import { FileIcon, ImageIcon } from '../../../ds-bot/src/client/icons.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { buildImageUrl, previewImageCache } from './image-cache.js'
import { ImageContextMenu, ImageLightbox, defaultImageFilename } from './image-lightbox.js'

const imageCache = previewImageCache
const imageInflight = new Map()
const IMG_RETRY_DELAYS = [400, 1200, 3000]
const INLINE_IMAGE_MIME_RE = /^image\/[a-z\d.+-]+$/i

export function loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview = true, fresh = false } = {}) {
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const key = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:${preview ? 'p' : 'f'}`
  if (preview && !fresh && imageCache.has(key)) {
    return Promise.resolve(imageCache.get(key))
  }
  const existing = preview && !fresh ? imageInflight.get(key) : null
  if (existing) return existing
  const params = {
    sessionId,
    attachmentId,
    preview,
    ...(parent ? { parent } : {}),
    ...(mode ? { mode } : {}),
    ...(Array.isArray(ancestors) && ancestors.length > 0 ? { ancestors } : {}),
  }
  const promise = Promise.resolve(call('image', params))
    .then((res) => {
      if (!res?.mime || !res?.data) return null
      // Full-size images (`preview: false`) use a dedicated blob URL owned and revoked by
      // `ImageLightbox` on close/unmount; compact previews stay in the byte-budgeted LRU cache.
      const built = buildImageUrl(res.mime, res.data, { blob: !preview })
      if (!preview) return built.url
      if (imageInflight.get(key) !== promise) return imageCache.peek(key) ?? built.url
      return imageCache.set(key, built)
    })
    .catch(() => null)
    .finally(() => { if (preview && imageInflight.get(key) === promise) imageInflight.delete(key) })
  if (preview) imageInflight.set(key, promise)
  return promise
}

function UserImageThumb({ sessionId, parent, mode, ancestors, attachment }) {
  const name = attachment?.name || t('Image')
  const direct = attachment?.previewUrl ?? null
  const attachmentId = attachment?.attachmentId
  const ancKey = Array.isArray(ancestors) && ancestors.length > 0 ? ancestors.map(a => a.sessionId).join('>') : ''
  const cacheKey = `${sessionId}:${parent ?? ''}:${mode ?? ''}:${ancKey}:${attachmentId}:p`
  const cached = !direct && sessionId && attachmentId ? imageCache.peek(cacheKey) : null
  const [loaded, setLoaded] = useState(cached)
  const [directFailed, setDirectFailed] = useState(false)
  const [cycle, setCycle] = useState(0)
  const [zoomed, setZoomed] = useState(false)
  const [ctxMenu, setCtxMenu] = useState(null)
  const src = direct ? (directFailed ? null : direct) : loaded

  // A reused row (same domKey/key) must not keep a dead preview: a new cacheKey
  // resets to its own cached URL, and failed loads or <img> decode errors share
  // one bounded backoff budget — the host may still be inside its claim-to-commit window.
  const retryCountRef = useRef(0)
  const failedUrlRef = useRef(null)
  const freshLoadRef = useRef(false)
  const delayLoadRef = useRef(0)
  useEffect(() => {
    setLoaded(!direct && sessionId && attachmentId ? imageCache.peek(cacheKey) : null)
    setDirectFailed(false)
    setCycle(0)
    retryCountRef.current = 0
    failedUrlRef.current = null
    freshLoadRef.current = false
    delayLoadRef.current = 0
  }, [cacheKey, direct, sessionId, attachmentId])

  useEffect(() => {
    if (direct || !sessionId || !attachmentId) return undefined
    let alive = true
    let timer
    let release = () => {}
    const bind = (url) => {
      release()
      release = imageCache.acquire(cacheKey, url)
      setLoaded(url)
    }
    const fresh = freshLoadRef.current
    freshLoadRef.current = false
    const initialDelay = delayLoadRef.current
    delayLoadRef.current = 0
    if (!fresh) {
      const hit = imageCache.get(cacheKey)
      if (hit && hit !== failedUrlRef.current) {
        bind(hit)
        return () => { alive = false; release() }
      }
    }
    const tryLoad = (useFresh) => {
      void loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview: true, fresh: useFresh }).then((url) => {
        if (!alive) return
        if (url && url !== failedUrlRef.current) { bind(url); return }
        const n = retryCountRef.current
        if (n < IMG_RETRY_DELAYS.length) {
          retryCountRef.current = n + 1
          timer = setTimeout(() => { if (alive) tryLoad(true) }, IMG_RETRY_DELAYS[n])
        }
      })
    }
    if (initialDelay > 0) {
      timer = setTimeout(() => { if (alive) tryLoad(fresh) }, initialDelay)
    } else {
      tryLoad(fresh)
    }
    return () => { alive = false; clearTimeout(timer); release() }
  }, [direct, sessionId, parent, mode, ancestors, attachmentId, cacheKey, cycle])

  if (!src) {
    const retryable = !direct && !!sessionId && !!attachmentId
    return h(retryable ? 'button' : 'span', {
      ...(retryable ? {
        type: 'button',
        onClick: () => {
          retryCountRef.current = 0
          failedUrlRef.current = null
          freshLoadRef.current = true
          delayLoadRef.current = 0
          setCycle(c => c + 1)
        },
      } : {}),
      className: 'bt-ufile', title: name,
    },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(ImageIcon)),
      h('span', { className: 'bt-ufile-text' }, h('span', { className: 'bt-ufile-name' }, name)))
  }
  const loadFull = !direct && sessionId && attachmentId
    ? () => loadAttachmentImage(sessionId, attachmentId, { parent, mode, ancestors, preview: false })
    : undefined
  const downloadName = defaultImageFilename(src, name, attachment?.name)
  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'dsb-uimg-btn',
      title: name,
      'aria-label': name,
      onClick: () => setZoomed(true),
      onContextMenu: (event) => {
        event.preventDefault()
        event.stopPropagation()
        setCtxMenu({ x: event.clientX, y: event.clientY })
      },
    }, h('img', {
      className: 'dsb-uimg', src, alt: name, loading: 'lazy',
      onError: () => {
        if (direct) { setDirectFailed(true); return }
        failedUrlRef.current = src
        setLoaded(null)
        const n = retryCountRef.current
        if (n < IMG_RETRY_DELAYS.length) {
          retryCountRef.current = n + 1
          freshLoadRef.current = true
          delayLoadRef.current = IMG_RETRY_DELAYS[n]
          setCycle(c => c + 1)
        }
      },
    })),
    h(ImageContextMenu, { menu: ctxMenu, src, loadFull, filename: downloadName, onClose: () => setCtxMenu(null) }),
    h(ImageLightbox, { open: zoomed, src, loadFull, alt: name, downloadName, onClose: () => setZoomed(false) }))
}

export function UserAttachments({ attachments, sessionId, parent, mode, ancestors }) {
  if (!attachments || attachments.length === 0) return null
  return h('div', { className: 'bt-uattach' }, attachments.map((block, index) => {
    const file = block.attachment ?? {}
    if (block.type === 'image') {
      return h(UserImageThumb, { key: file.attachmentId ?? file.previewUrl ?? index, sessionId, parent, mode, ancestors, attachment: file })
    }
    const meta = [fileExtension(file.name)?.toUpperCase().slice(0, 8), fileSizeText(file.bytes)].filter(Boolean).join(' · ')
    const fallbackName = file.name || t('File')
    return h('span', { key: file.attachmentId ?? `${fallbackName}:${index}`, className: 'bt-ufile', title: fallbackName },
      h('span', { className: 'dsb-ufile-icon', 'aria-hidden': true }, h(FileIcon)),
      h('span', { className: 'bt-ufile-text' },
        h('span', { className: 'bt-ufile-name' }, fallbackName),
        meta ? h('span', { className: 'bt-ufile-meta' }, meta) : null))
  }))
}

export function AssistantImages({ images, sessionId, parent, mode, ancestors }) {
  const files = useMemo(() => {
    if (!Array.isArray(images) || images.length === 0) return []
    const out = []
    for (let index = 0; index < images.length; index += 1) {
      const block = images[index]
      if (block?.attachment) {
        out.push({ key: block.attachment.attachmentId ?? `asst-img:${index}`, file: block.attachment })
      } else if (
        typeof block?.data === 'string'
        && block.data !== ''
        && typeof block?.mediaType === 'string'
        && INLINE_IMAGE_MIME_RE.test(block.mediaType)
      ) {
        const previewUrl = buildImageUrl(block.mediaType, block.data, { blob: false }).url
        out.push({ key: `asst-inline:${index}:${block.name ?? ''}:${block.data.length}`, file: { name: block.name || t('Image'), previewUrl } })
      }
    }
    return out
  }, [images])
  if (files.length === 0) return null
  return h('div', { className: 'dsb-asst-images' }, files.map(({ key, file }) => h(UserImageThumb, {
    key,
    sessionId,
    parent,
    mode,
    ancestors,
    attachment: file,
  })))
}
