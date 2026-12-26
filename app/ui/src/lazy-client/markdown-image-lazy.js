// Desktop-only lazy wrapper for markdown-image.js so MarkdownImage (workspace
// image RPC loading, lightbox, and context menu) stays out of cold-start eager JS
// while sharing MarkdownImageSession and URL helpers synchronously.
import { createCompactLazy } from './compact-lazy.js'

export { MarkdownImageSession, isLocalMarkdownImage, normalizeMarkdownImageContext } from '../markdown-image-context.js'

export const MarkdownImage = createCompactLazy({
  name: 'markdown-image',
  load: () => import('../markdown-image.js'),
  chunkPattern: /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.MarkdownImage,
})
