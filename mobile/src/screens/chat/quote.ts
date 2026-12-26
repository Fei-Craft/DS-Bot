export interface DraftQuote {
  id: string
  quote: string
  note?: string
}

export function quoteMarkdown(text: string): string {
  return text.replace(/\r\n?/gu, '\n').split('\n').map(line => `> ${line}`).join('\n')
}

export function annotatedMessage(text: string, annotation = ''): string {
  return [quoteMarkdown(text), annotation.trim()].filter(Boolean).join('\n\n')
}

export function composeQuotedMessage(quotes: readonly DraftQuote[], text = ''): string {
  const parts = []
  for (const item of quotes) {
    const excerpt = item.quote.trim()
    if (excerpt !== '') parts.push(annotatedMessage(excerpt, item.note))
  }
  const body = text.trim()
  if (body !== '') parts.push(body)
  return parts.join('\n\n')
}

export function quotePreviewText(text: string, maxChars = 72): string {
  const compact = text.replace(/\s+/gu, ' ').trim()
  if (compact.length <= maxChars) return compact
  return `${compact.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`
}

const emptyQuotes: readonly DraftQuote[] = []
const drafts = new Map<string, readonly DraftQuote[]>()
const listeners = new Map<string, Set<() => void>>()
let nextId = 0

export function draftQuotesOf(chatKey: string): readonly DraftQuote[] {
  return drafts.get(chatKey) ?? emptyQuotes
}

function keepDraftQuotes(chatKey: string, quotes: readonly DraftQuote[]): void {
  if (quotes.length > 0) drafts.set(chatKey, quotes)
  else drafts.delete(chatKey)
  listeners.get(chatKey)?.forEach(listener => listener())
}

export function addDraftQuote(chatKey: string, text: string, annotation?: string): void {
  const quote = text.trim()
  if (quote === '') return
  const note = annotation?.trim()
  keepDraftQuotes(chatKey, [...draftQuotesOf(chatKey), { id: String(++nextId), quote, ...(note ? { note } : {}) }])
}

export function removeDraftQuote(chatKey: string, id: string): void {
  const quotes = draftQuotesOf(chatKey)
  const next = quotes.filter(item => item.id !== id)
  if (next.length !== quotes.length) keepDraftQuotes(chatKey, next)
}

export function clearDraftQuotes(chatKey: string): void {
  if (drafts.has(chatKey)) keepDraftQuotes(chatKey, emptyQuotes)
}

export function subscribeDraftQuotes(chatKey: string, listener: () => void): () => void {
  const set = listeners.get(chatKey) ?? new Set<() => void>()
  listeners.set(chatKey, set)
  set.add(listener)
  return () => {
    set.delete(listener)
    if (set.size === 0 && listeners.get(chatKey) === set) listeners.delete(chatKey)
  }
}
