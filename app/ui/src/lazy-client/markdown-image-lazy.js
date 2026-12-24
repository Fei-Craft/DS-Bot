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

function markdownImageFallback(props) {
  const alt = typeof props?.alt === 'string' ? props.alt.trim() : ''
  const src = typeof props?.src === 'string' ? props.src.trim() : ''
  const label = alt || t('Loading image…')
  return h('span', {
    className: 'dsb-md-img-fallback is-loading',
    title: src || label,
    'data-bt-img-pending': '',
  },
  h('span', {
    className: 'dsb-md-img-fallback-main',
    role: 'status',
    'aria-label': label,
  },
  h('span', { className: 'dsb-md-img-fallback-label' }, label)))
}

export const MarkdownImage = createCompactLazy({
  name: 'markdown-image',
  load: () => import('../markdown-image.js'),
  chunkPattern: /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.MarkdownImage,
  getFallback: markdownImageFallback,
})
