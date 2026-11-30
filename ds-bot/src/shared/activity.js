// Tool name to a stable activity phrase key, shared by the host (which names the
// activity in `room-progress`) and the client (which turns the key into copy).
// Keys are the wire contract: add one here and the client copy table must follow.
import { clipCodePoints } from './clip-text.js'

export const ACTIVITY_KEYS = [
  'thinking', 'switch-folder', 'switch-part',
  'computer', 'search', 'web', 'shell', 'read', 'files', 'edit', 'image',
  'group', 'delegate', 'memory', 'working',
]

// The same order as the client's tool phrases, so a running tool reads the same
// wherever it is shown. First match wins.
const TOOL_KEYS = [
  [/^cua(_driver_native__|$)|^computer_/, 'computer'],
  [/web_?search|search_?web/i, 'search'],
  [/fetch|browse|browser|web/i, 'web'],
  [/shell|bash|pwsh|powershell|exec|command|terminal/i, 'shell'],
  [/^(read|view|cat)\b|read_/i, 'read'],
  [/grep|glob|list_dir|^ls$|find|search/i, 'files'],
  [/write|edit|patch|apply|replace/i, 'edit'],
  [/image|photo|draw/i, 'image'],
]

const TOOL_ALIASES = {
  group_relay: 'group',
  message_bot: 'delegate',
  delegate_work: 'delegate',
  ask_back: 'delegate',
  answer_work: 'delegate',
  note_bot: 'delegate',
  cancel_work: 'delegate',
  stop_bot: 'delegate',
  bot_remember: 'memory',
  remember: 'memory',
  bot_forget: 'memory',
  forget: 'memory',
  bot_recall: 'memory',
  recall: 'memory',
}

// `tool` is the running tool's name; no tool yet reads as thinking it over.
export function activityKeyOfTool(tool) {
  if (typeof tool !== 'string' || tool === '') return 'thinking'
  if (TOOL_ALIASES[tool] !== undefined) return TOOL_ALIASES[tool]
  for (const [pattern, key] of TOOL_KEYS) {
    if (pattern.test(tool)) return key
  }
  return 'working'
}

// A member switching folders or conversations has no tool of its own.
export function activityKeyOfWork(work) {
  if (work?.switching === true) return work.folder === true ? 'switch-folder' : 'switch-part'
  return activityKeyOfTool(typeof work === 'string' ? work : work?.tool)
}

// The first non-empty line of reasoning, at most `max` code points including the
// ellipsis. Code points, never UTF-16 units: a cut must not leave half a character.
export function thinkingSummary(raw, max = 40) {
  if (max < 1) return ''
  const first = String(raw ?? '').split(/\r?\n/).map(line => line.trim()).find(line => line !== '')
  if (first === undefined) return ''
  const chars = Array.from(first)
  if (chars.length <= max) return chars.join('')
  return `${clipCodePoints(first, max - 1)}…`
}
