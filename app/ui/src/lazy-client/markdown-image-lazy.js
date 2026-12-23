// Desktop-only lazy wrapper for markdown-image.js so cold start never downloads or parses
// workspace/remote Markdown image rendering until a message actually renders an image.
import { createCompactLazy } from './compact-lazy.js'
export {
  MarkdownImageSession,
  isLocalMarkdownImage,
  normalizeMarkdownImageContext,
  resolveMarkdownImagePath,
} from '../markdown-image-context.js'

export const MarkdownImage = createCompactLazy({
  name: 'markdown-image',
  load: () => import('../markdown-image.js'),
  chunkPattern: /\/markdown-image(?:-[^/?#]+)?\.js(?:$|[?#])/i,
  pick: m => m.MarkdownImage,
})
