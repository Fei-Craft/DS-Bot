// Pure quote and annotation formatting helpers shared by text-annotation.js
// and the desktop lazy wrapper (single source of truth, zero UI imports).

export const quoteMarkdown = text => text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')

export const annotatedMessage = (text, annotation) => [quoteMarkdown(text), annotation.trim()].filter(Boolean).join('\n\n')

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
