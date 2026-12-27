// Desktop-only lazy wrapper for markdown-image.js so MarkdownImage (workspace
// image RPC loading, lightbox, and context menu) stays out of cold-start eager JS
// while sharing MarkdownImageSession and URL helpers synchronously.
// Uses purely inline <span> fallback/error markup and suppresses Retry inside <a>
// (`inLink`) so chunk failures never inject block <div> or nested <button> elements
// into inline Markdown paragraphs or links.
import { Component, createElement as h, Fragment, Suspense, useEffect, useRef } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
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

function InlineImageFallback({ alt, src, loading = false, inLink = false, onRetry }) {
  const label = loading
    ? (typeof alt === 'string' && alt.trim() !== '' ? alt.trim() : t('Loading image…'))
    : fallbackLabel(alt, src)
  const canRetry = !loading && !inLink && typeof onRetry === 'function'
  return h('span', {
    className: loading ? 'dsb-md-img-fallback is-loading' : 'dsb-md-img-fallback is-error',
    title: src || label,
    'data-bt-img-pending': loading ? '' : undefined,
    'data-boundary': loading ? undefined : 'markdown-image',
  },
  h('span', {
    className: 'dsb-md-img-fallback-main',
    role: loading ? 'status' : 'img',
    'aria-label': label,
  },
  h('span', { className: 'dsb-md-img-fallback-label' }, label)),
  canRetry
    ? h('button', {
      type: 'button',
      className: 'dsb-md-img-retry',
      onClick: onRetry,
    }, t('Retry'))
    : null)
}

class MarkdownImageErrorBoundary extends Component {
  constructor(props) {
    super(props)
    this.state = { failed: false, remountNonce: 0 }
    this.retry = this.retry.bind(this)
  }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  retry() {
    this.props.onRetry?.()
    this.setState(prev => ({ failed: false, remountNonce: prev.remountNonce + 1 }))
  }

  render() {
    if (!this.state.failed) {
      return this.state.remountNonce > 0
        ? h(Fragment, { key: this.state.remountNonce }, this.props.children)
        : this.props.children
    }
    return h(InlineImageFallback, {
      alt: this.props.alt,
      src: this.props.src,
      inLink: Boolean(this.props.inLink),
      onRetry: this.retry,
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
    const attemptedRef = useRef(false)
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
      { alt: props?.alt, src: props?.src, inLink: Boolean(props?.inLink), onRetry: reset },
      h(Suspense, { fallback: loadingFallback }, h(LazyComponent, props)),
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
