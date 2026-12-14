import { mentionSpans } from '../shared/mentions.js'

function draftBeforeCaret(box, start) {
  if (typeof box.value === 'string') return box.value.slice(0, start ?? box.value.length)
  const selection = box.ownerDocument.getSelection()
  if (!selection?.rangeCount) return null
  const range = selection.getRangeAt(0).cloneRange()
  if (!box.contains(range.startContainer)) return null
  let line = range.startContainer
  while (line.parentNode && line.parentNode !== box) line = line.parentNode
  if (line === box) return ''
  range.setEnd(range.startContainer, range.startOffset)
  range.setStartBefore(line)
  return range.toString()
}

export function insertComposerMention(box, inputActions, bot, bots) {
  const at = inputActions.captureInsertion()
  const retained = draftBeforeCaret(box, at?.start)
  box.focus({ preventScroll: true })
  const before = retained ?? draftBeforeCaret(box, at?.start) ?? ''
  const mention = mentionSpans(before, bots).at(-1)
  const duplicate = mention?.bot?.id === bot.id && before.slice(mention.end).trim() === ''
  if (!duplicate) inputActions.insertText(`${before && !/\s$/.test(before) ? ' ' : ''}@${bot.name} `, at)
}
