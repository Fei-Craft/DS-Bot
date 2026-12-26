// `only`: the words that let what a watch sees through. In a busy place, a repository's issues or a
// mailbox, everything would wake the Bot, one whole turn each time, and most of it is not its
// business. What has none of the words wakes nobody. It is set aside on the watch (`aside`), and
// its title comes along with the next thing that wakes the Bot: this watch, or its own look
// (initiative.js). So a word too few makes something late and never loses it.
import { sanitizeFrameField } from './envelope.js'

// The parameter of the `watch` tool.
export const ONLY_PARAM = { type: 'array', items: { type: 'string' }, description: 'Wake only for what has one of these words in its title, text, author or labels. For a place where much comes in that is not your business, such as the issues of a busy repository or a mailbox: give every word people use for yours, in each language they write there. The rest wakes nobody and is not lost: you get its titles with the next thing that wakes you.' }

// How many titles one message brings along. Of older ones only the number is told.
export const ASIDE_KEPT = 100
const TITLE_MAX = 160
const STARTS_LATIN = /^[a-z0-9]/
const LATIN = /[a-z0-9]/

// Several words in one entry are several words.
export const wordsOf = raw => [...new Set([raw].flat()
  .filter(entry => typeof entry === 'string')
  .flatMap(entry => entry.toLowerCase().split(/[,，、;；\n]/))
  .map(word => word.trim()).filter(Boolean))]

// A Latin word counts from its start on, so "ios" is not found in "scenarios". Other scripts do not
// put spaces between words, so there it counts anywhere.
function hasWord(text, word) {
  const latin = STARTS_LATIN.test(word)
  for (let at = text.indexOf(word); at !== -1; at = text.indexOf(word, at + 1)) {
    if (!latin || at === 0 || !LATIN.test(text[at - 1])) return true
  }
  return false
}

export function getsThrough(only, event) {
  if (!Array.isArray(only) || only.length === 0) return true
  const text = [event.title, event.summary, event.body, event.source?.actor, ...(Array.isArray(event.meta?.labels) ? event.meta.labels : [])]
    .filter(part => typeof part === 'string').join('\n').toLowerCase()
  return only.some(word => hasWord(text, word))
}

export function cleanAside(raw) {
  const items = (Array.isArray(raw?.items) ? raw.items : [])
    .filter(item => typeof item?.key === 'string' && typeof item.title === 'string')
    .map(({ key, title }) => ({ key, title }))
  const more = Number.isInteger(raw?.more) && raw.more > 0 ? raw.more : 0
  return items.length === 0 && more === 0 ? undefined : { items, ...(more > 0 ? { more } : {}) }
}

// What an event is about. One that only names where it comes from, as a folder does and a sender
// that gives no thread, is about something else each time.
const keyOf = ({ entityKey, source, id, title }) => String(entityKey && ![source?.id, `${source?.kind}:${source?.id}`].includes(entityKey) ? entityKey : id || title)

// The latest word on each thing, oldest first.
export function putAside(aside, event, kept = ASIDE_KEPT) {
  const items = [...withoutEvent(aside, event)?.items ?? [], { key: keyOf(event), title: sanitizeFrameField(event.summary || event.title || event.eventType, TITLE_MAX) }]
  const over = Math.max(0, items.length - kept)
  return cleanAside({ items: items.slice(over), more: (aside?.more ?? 0) + over })
}

export function withoutEvent(aside, event) {
  const about = keyOf(event)
  return aside?.items.some(({ key }) => key === about) ? cleanAside({ ...aside, items: aside.items.filter(({ key }) => key !== about) }) : aside
}

// What is left once `shown` was told. Something newer about the same thing stays. What was pushed
// out meanwhile counts as older, and was told all the same.
export function withoutItems(aside, shown) {
  if (aside === undefined) return undefined
  const pushedOut = aside.more > 0 ? shown.items.filter(({ key }) => !aside.items.some(item => item.key === key)).length : 0
  const told = ({ key, title }) => shown.items.some(item => item.key === key && item.title === title)
  return cleanAside({ items: aside.items.filter(item => !told(item)), more: (aside.more ?? 0) - (shown.more ?? 0) - pushedOut })
}

export const asideCount = aside => (aside?.items.length ?? 0) + (aside?.more ?? 0)

export const asideLines = aside => [
  ...aside.items.map(({ title }) => `- ${title}`),
  ...(aside.more > 0 ? [`- and ${aside.more} older`] : []),
]
