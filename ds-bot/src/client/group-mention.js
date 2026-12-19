import { mentionSpans } from '../shared/mentions.js'

// A rich editor's own children that each start a line.
const BLOCK = new Set(['P', 'DIV', 'LI', 'BLOCKQUOTE', 'PRE', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'TR'])

// The draft before the caret, as the host reads it. Whether the click would repeat a
// mention already typed is decided on this text, so both composers agree.
function draftBeforeCaret(box, start, draft) {
  if (typeof box.value === 'string') return box.value.slice(0, start ?? box.value.length)
  const text = draft ?? box.innerText ?? box.textContent ?? ''
  const fallback = () => (Number.isInteger(start) ? text.slice(0, start) : '')
  if (Number.isInteger(start) && box.ownerDocument.activeElement !== box) return fallback()
  const selection = box.ownerDocument.getSelection()
  if (!selection?.rangeCount) return fallback()
  const range = selection.getRangeAt(0).cloneRange()
  if (!box.contains(range.startContainer)) return fallback()
  const container = range.startContainer
  if (container === box && typeof draft === 'string' && Number.isInteger(start)) return fallback()
  let line = container === box ? box.childNodes[range.startOffset - 1] : container
  if (!line) return ''
  while (line.parentNode && line.parentNode !== box) line = line.parentNode
  range.setEnd(container, range.startOffset)
  range.setStartBefore(line)
  const before = []
  for (const child of box.childNodes) {
    if (child === line) break
    before.push(child.textContent ?? '', BLOCK.has(child.nodeName) ? '\n' : '')
  }
  before.push(range.toString())
  return before.join('')
}

export function insertComposerMention(box, inputActions, bot, bots, draft) {
  const at = inputActions.captureInsertion()
  const before = draftBeforeCaret(box, at?.start, draft)
  box.focus({ preventScroll: true })
  const duplicate = mentionSpans(before, bots).some(span => span.bot?.id === bot.id)
  if (!duplicate) inputActions.insertText(`${before && !/\s$/.test(before) ? ' ' : ''}@${bot.name} `, at)
}
