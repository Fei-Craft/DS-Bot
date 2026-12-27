// Desktop-only lazy wrapper for markdown-image.js so MarkdownImage (workspace
// image RPC loading, lightbox, and context menu) stays out of cold-start eager JS
// while sharing MarkdownImageSession and URL helpers synchronously.
// Uses purely inline <span> fallback/error markup and suppresses Retry inside <a>
// (`inLink`) so chunk failures never inject block <div> or nested <button> elements
// into inline Markdown paragraphs or links.
import { createElement as h, Suspense, useCallback, useEffect, useRef } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { ChatErrorBoundary } from '../error-boundary.js'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

export { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext } from '../markdown-image-context.js'

function fallbackLabel(alt, src) {
  const cleanAlt = typeof alt === 'string' ? alt.trim() : ''
  if (cleanAlt !== '') return cleanAlt
  if (typeof src === 'string' && src.trim() !== '') {
    const clean = src.trim().split(/[?#]/, 1)[0]
    let decoded = clean
    try { decoded = decodeURIComponent(clean) } catch { /* keep raw */ }
    const name = decoded.split(/[/\\]/).filter(Boolean).at(-1)
    if (name) return name
  }
  return t('Image unavailable')
}

function InlineImageFallback({
  alt,
  src,
  loading = false,
  inLink = false,
  notice = null,
  actionLabel = null,
  onAction = null,
}) {
  const label = notice
    || (loading
      ? (typeof alt === 'string' && alt.trim() !== '' ? alt.trim() : t('Loading image…'))
      : fallbackLabel(alt, src))
  const canAction = !loading && !inLink && typeof onAction === 'function'
  return h('span', {
    className: loading ? 'dsb-md-img-fallback is-loading' : 'dsb-md-img-fallback is-error',
    title: notice || src || label,
    'data-bt-img-pending': loading ? '' : undefined,
    'data-boundary': loading ? undefined : 'markdown-image',
  },
  h('span', {
    className: 'dsb-md-img-fallback-main',
    role: loading ? 'status' : 'img',
    'aria-label': label,
  },
  h('span', { className: 'dsb-md-img-fallback-label' }, label)),
  canAction
    ? h('button', {
      type: 'button',
      className: 'dsb-md-img-retry',
      onClick: onAction,
    }, actionLabel || t('Retry'))
    : null)
}

function LoadedSignal({ onLoaded }) {
  useEffect(() => {
    const id = setTimeout(() => { onLoaded?.() }, 0)
    return () => clearTimeout(id)
  }, [onLoaded])
  return null
}

class MarkdownImageErrorBoundary extends ChatErrorBoundary {
  render() {
    if (!this.state.failed) return super.render()
    const needsReload = (this.state.retryCount ?? 0) >= 1
    return h(InlineImageFallback, {
      alt: this.props.alt,
      src: this.props.src,
      inLink: Boolean(this.props.inLink),
      notice: this.state.reloadNotice,
      actionLabel: needsReload ? t('Reload window') : t('Retry'),
      onAction: needsReload ? this.reload : this.retry,
    })
  }
}

export function createMarkdownImageLazy({ load, chunkPattern, pick }) {
  let loadFailed = false
  const baseLoadMod = createChunkLoader(load, chunkPattern)
  const loadMod = (attempt = 0) => Promise.resolve()
    .then(() => baseLoadMod(attempt))
    .then(
      (mod) => { loadFailed = false; return mod },
      (err) => { loadFailed = true; throw err },
    )
  const LazyComponent = createRetryableLazy(loadMod, pick)
  const reset = () => {
    loadFailed = false
    LazyComponent.reset()
  }

  function LazyMarkdownImage(props) {
    const boundaryRef = useRef(null)
    const attemptedRef = useRef(false)
    const onLoaded = useCallback(() => { boundaryRef.current?.confirmRecovery?.() }, [])
    useEffect(() => () => {
      if (loadFailed) reset()
    }, [])
    if (loadFailed && !attemptedRef.current) reset()
    attemptedRef.current = true
    const loadingFallback = h(InlineImageFallback, {
      alt: props?.alt,
      src: props?.src,
      loading: true,
      inLink: Boolean(props?.inLink),
    })
    return h(
      MarkdownImageErrorBoundary,
      {
        ref: boundaryRef,
        name: 'markdown-image',
        alt: props?.alt,
        src: props?.src,
        inLink: Boolean(props?.inLink),
        deferRetryReset: true,
        onRetry: reset,
      },
      h(Suspense, { fallback: loadingFallback }, h(LazyComponent, props), h(LoadedSignal, { onLoaded })),
    )
  }
  LazyMarkdownImage.reset = reset
  return LazyMarkdownImage
}

export const MarkdownImage = createMarkdownImageLazy({
  load: () => import('../markdown-image.js'),
  chunkPattern: /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.MarkdownImage,
})
