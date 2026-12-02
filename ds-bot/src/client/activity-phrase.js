// What a member is doing, as words: the phrase key comes from the host through
// `room-progress`, the copy lives here beside the tool mapping it mirrors.
import { t } from './i18n.js'
import { ACTIVITY_KEYS } from '../shared/activity.js'

const TEXT = {
  thinking: 'Thinking about it',
  'switch-folder': 'Switching working folder',
  'switch-part': 'Moving to a fresh conversation',
  computer: 'Using the computer',
  search: 'Searching online',
  web: 'Reading a page',
  shell: 'Running shell commands',
  read: 'Opening a file',
  files: 'Looking through files',
  edit: 'Writing changes',
  image: 'Working on an image',
  group: 'Posting in the group',
  delegate: 'Delegating to another Bot',
  memory: 'Saving to memory',
  working: 'On it',
}

export { ACTIVITY_KEYS }

// The key as a sentence, or '' when there is nothing worth saying.
export function activityText(key, translate = t) {
  const text = TEXT[key]
  return text === undefined ? '' : translate(text)
}

// What the bar draws: one chip per speaking member, in the order they started.
// The same member appearing in two rounds keeps the first entry.
export function chipsOf(entries, roster) {
  const seen = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    for (const id of entry?.speaking ?? []) {
      if (seen.has(id)) continue
      const info = entry?.speakingInfo?.[id] ?? {}
      const bot = roster?.byId?.[id]
      seen.set(id, {
        botId: id,
        bot: bot ?? { id, name: id, color: 'gray' },
        since: Number.isFinite(info.since) ? info.since : 0,
        activity: typeof info.activity === 'string' ? info.activity : '',
        thinking: typeof info.thinking === 'string' ? info.thinking : '',
      })
    }
  }
  return [...seen.values()].sort((a, b) => (a.since || Number.MAX_SAFE_INTEGER) - (b.since || Number.MAX_SAFE_INTEGER))
}

// The chips a bar shows: more than three members fold to the first two and a count.
export const CHIP_LIMIT = 3
export function visibleChips(chips, expanded = false) {
  const all = Array.isArray(chips) ? chips : []
  if (expanded || all.length <= CHIP_LIMIT) return { shown: all, hidden: 0 }
  return { shown: all.slice(0, 2), hidden: all.length - 2 }
}
