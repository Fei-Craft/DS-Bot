// Desktop-only lazy wrapper for text-annotation.js (~13 KB): keeps lightweight quote
// formatting helpers synchronous for composer-area.js while splitting TextSelectionAction
// into an on-demand chunk loaded only when the user selects message text.
import { createElement as h, Suspense } from 'react'
import { createChunkLoader, createRetryableLazy } from '../retryable-lazy.js'

const quoteMarkdown = text => text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')
const annotatedMessage = (text, annotation) => [quoteMarkdown(text), annotation.trim()].filter(Boolean).join('\n\n')

export function composeQuotedMessage(quotes, text = '') {
  const parts = []
  for (const item of Array.isArray(quotes) ? quotes : []) {
    const excerpt = typeof item?.quote === 'string' ? item.quote.trim() : ''
    if (excerpt === '') continue
    const note = typeof item?.note === 'string' ? item.note : ''
    parts.push(annotatedMessage(excerpt, note))
  }
  const body = typeof text === 'string' ? text.trim() : ''
  if (body !== '') parts.push(body)
  return parts.join('\n\n')
}

export function quotePreviewText(text, maxChars = 72) {
  const compact = String(text ?? '').replace(/\s+/gu, ' ').trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

const loadMod = createChunkLoader(
  () => import('../../../../ds-bot/src/client/text-annotation.js'),
  /\/text-annotation(?:-[^/?#]+)?\.js(?:$|[?#])/i,
)

const LazyTextSelectionAction = createRetryableLazy(loadMod, m => m.TextSelectionAction)

export function TextSelectionAction(props) {
  return h(Suspense, { fallback: null }, h(LazyTextSelectionAction, props))
}
