// Desktop-only lazy wrapper for markdown-image.js so cold start never downloads or parses
// workspace/remote Markdown image rendering until a message actually renders an image.
import { createElement as h } from 'react'
import { t } from '../../../../ds-bot/src/client/i18n.js'
import { createCompactLazy } from './compact-lazy.js'
export {
  MarkdownImageSession,
  isLocalMarkdownImage,
  normalizeMarkdownImageContext,
  resolveMarkdownImagePath,
} from '../markdown-image-context.js'

function fallbackLabel(alt, src) {
  if (alt !== '') return alt
  if (src !== '') {
    const clean = src.split(/[?#]/, 1)[0]
    let decoded = clean
    try { decoded = decodeURIComponent(clean) } catch { /* keep raw */ }
    const name = decoded.split(/[/\\]/).filter(Boolean).at(-1)
    if (name) return name
  }
  return t('Image unavailable')
}

function renderMarkdownImageFallback(props, loading) {
  const alt = typeof props?.alt === 'string' ? props.alt.trim() : ''
  const src = typeof props?.src === 'string' ? props.src.trim() : ''
  const label = loading ? (alt || t('Loading image…')) : fallbackLabel(alt, src)
  return h('span', {
    className: loading ? 'dsb-md-img-fallback is-loading' : 'dsb-md-img-fallback is-error',
    title: src || label,
    'data-bt-img-pending': loading ? '' : undefined,
  },
  h('span', {
    className: 'dsb-md-img-fallback-main',
    role: loading ? 'status' : 'img',
    'aria-label': label,
  },
  h('span', { className: 'dsb-md-img-fallback-label' }, label)))
}

export const MarkdownImage = createCompactLazy({
  name: 'markdown-image',
  load: () => import('../markdown-image.js'),
  chunkPattern: /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.MarkdownImage,
  getFallback: props => renderMarkdownImageFallback(props, true),
  getErrorFallback: props => renderMarkdownImageFallback(props, false),
  getResetKey: props => props?.src ?? '',
  isFallbackOnly: props => Boolean(props?.inLink),
})
