// Per-chat sent-message recall history for composer ArrowUp / ArrowDown navigation.
// Mirrors DSH 0.3.0's shell-like prompt recall while strictly protecting unfinished drafts
// and allowing native vertical cursor movement inside multiline inputs.
import { HEADER } from '../../../ds-bot/src/client/text.js'

const MAX_CHATS = 64
const MAX_ENTRIES = 50
const MAX_REQ_IDS = 128

const historyByChat = new Map()
const seededChats = new Set()
const seenReqByChat = new Map()

const normalizeEntry = (text) => {
  if (typeof text !== 'string') return ''
  const t = text.trim()
  return t && !HEADER.test(t) ? t : ''
}

function touchChat(chatKey, entries) {
  historyByChat.delete(chatKey)
  historyByChat.set(chatKey, entries)
  while (historyByChat.size > MAX_CHATS) {
    const oldest = historyByChat.keys().next().value
    if (oldest === undefined) break
    historyByChat.delete(oldest)
    seededChats.delete(oldest)
    seenReqByChat.delete(oldest)
  }
}

function noteRequestId(chatKey, requestId) {
  const key = typeof requestId === 'string' ? requestId.trim() : ''
  if (!key) return false
  let set = seenReqByChat.get(chatKey)
  if (!set) seenReqByChat.set(chatKey, (set = new Set()))
  if (set.has(key)) return true
  set.add(key)
  if (set.size > MAX_REQ_IDS) set.delete(set.values().next().value)
  return false
}

const appendDeduped = (base, entry) => (
  base.at(-1) === entry
    ? base
    : (base.length >= MAX_ENTRIES ? [...base.slice(base.length - MAX_ENTRIES + 1), entry] : [...base, entry])
)

export function seedSentHistory(chatKey, texts) {
  if (!chatKey || !Array.isArray(texts) || seededChats.has(chatKey)) return
  seededChats.add(chatKey)
  let seeded = []
  for (const text of texts) {
    const entry = normalizeEntry(text)
    if (entry) seeded = appendDeduped(seeded, entry)
  }
  for (const entry of historyByChat.get(chatKey) ?? []) seeded = appendDeduped(seeded, entry)
  if (seeded.length) touchChat(chatKey, seeded)
}

export function recordSentMessage(chatKey, text, { initial = false, requestId = '' } = {}) {
  if (!chatKey || (initial && seededChats.has(chatKey))) return
  const entry = normalizeEntry(text)
  if (!entry || noteRequestId(chatKey, requestId)) return
  const existing = historyByChat.get(chatKey)
  if (existing) {
    if (initial && existing.includes(entry)) return touchChat(chatKey, existing)
    return touchChat(chatKey, appendDeduped(existing, entry))
  }
  touchChat(chatKey, [entry])
}

export const getSentHistory = chatKey => (chatKey ? historyByChat.get(chatKey) ?? [] : [])

export function clearSentHistory(chatKey) {
  if (chatKey === undefined) {
    historyByChat.clear()
    seededChats.clear()
    seenReqByChat.clear()
    return
  }
  historyByChat.delete(chatKey)
  seededChats.delete(chatKey)
  seenReqByChat.delete(chatKey)
}

export function isCaretOnFirstLine(text, pos) {
  const s = typeof text === 'string' ? text : ''
  const c = Math.max(0, Math.min(s.length, Number.isFinite(pos) ? pos : 0))
  return c === 0 || s.lastIndexOf('\n', c - 1) < 0
}

export function isCaretOnLastLine(text, pos) {
  const s = typeof text === 'string' ? text : ''
  const c = Math.max(0, Math.min(s.length, Number.isFinite(pos) ? pos : s.length))
  return s.indexOf('\n', c) < 0
}

export function stepComposerHistory({ key, text, selectionStart, selectionEnd, history, cursor }) {
  if ((key !== 'ArrowUp' && key !== 'ArrowDown') || !Array.isArray(history) || !history.length) return null
  const cur = typeof text === 'string' ? text : ''
  const start = Number.isFinite(selectionStart) ? selectionStart : cur.length
  const end = Number.isFinite(selectionEnd) ? selectionEnd : start
  if (start !== end) return null

  const active = Number.isInteger(cursor) && cursor >= 0 && cursor < history.length && history[cursor] === cur ? cursor : -1
  if (active === -1) {
    if (key !== 'ArrowUp' || cur !== '') return null
    const nextText = history.at(-1)
    return { text: nextText, cursor: history.length - 1, caret: nextText.length }
  }
  if (key === 'ArrowUp') {
    if (!isCaretOnFirstLine(cur, start) || active === 0) return null
    const nextText = history[active - 1]
    return { text: nextText, cursor: active - 1, caret: nextText.length }
  }
  if (!isCaretOnLastLine(cur, start)) return null
  if (active < history.length - 1) {
    const nextText = history[active + 1]
    return { text: nextText, cursor: active + 1, caret: nextText.length }
  }
  return { text: '', cursor: -1, caret: 0 }
}
