import { mentionSpans } from '../shared/mentions.js'

function draftBeforeCaret(box, start, draft) {
  if (typeof box.value === 'string') return box.value.slice(0, start ?? box.value.length)
  const fallback = () => (draft ?? box.innerText ?? box.textContent ?? '').slice(0, start).split('\n').at(-1)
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
  return range.toString()
}

export function insertComposerMention(box, inputActions, bot, bots, draft) {
  const at = inputActions.captureInsertion()
  const before = draftBeforeCaret(box, at?.start, draft)
  box.focus({ preventScroll: true })
  const mention = mentionSpans(before, bots).at(-1)
  const duplicate = mention?.bot?.id === bot.id && before.slice(mention.end).trim() === ''
  if (!duplicate) inputActions.insertText(`${before && !/\s$/.test(before) ? ' ' : ''}@${bot.name} `, at)
}
