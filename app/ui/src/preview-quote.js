export function previewQuoteFile(excerpt) {
  const { text, source, location } = excerpt ?? {}
  if (typeof text !== 'string' || !text.trim() || typeof source !== 'string' || !source.trim()) return null
  const content = `Source: ${source}${location ? ` (${location})` : ''}\n\n${text.trim()}`
  return {
    file: new File([content], 'Preview quote.txt', { type: 'text/plain' }),
    text: content,
  }
}

export function pdfPreviewSelection(stage, selection, url) {
  if (!selection?.rangeCount) return null
  const text = selection.toString().trim()
  if (!text) return null
  const { startContainer, endContainer } = selection.getRangeAt(0)
  if (!stage.contains(startContainer) || !stage.contains(endContainer)) return null
  const pageOf = (node) => {
    const element = node.nodeType === 1 ? node : node.parentElement
    return Number(element?.closest('.page[data-page-number]')?.dataset.pageNumber)
  }
  const first = pageOf(startContainer)
  const last = pageOf(endContainer)
  return first > 0 && last >= first ? { url, text, first, last } : null
}
