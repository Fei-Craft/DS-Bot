// Host full-conversation export service for Bot chats, Group chats, and bulk workspace export.
// Uses real host contracts: `rt.chatPage(botId, cursor, false)` returning `{ sessionId, items, cursor }`
// and `rt.mobileEndpoint('room-chat', { roomId, cursor })` returning `{ roomId, items, cursor }`.
import { createZipBuffer } from './zip.js'
import {
  EXPORT_MIME,
  formatConversationExport,
  formatTimestamp,
  normalizeExportFormat,
  sanitizeExportSlug,
} from './chat-export-format.js'

const MAX_PAGES = 500

function extractText(item) {
  if (typeof item?.text === 'string') return item.text
  if (Array.isArray(item?.texts)) return item.texts.filter(t => typeof t === 'string').join('\n\n')
  if (typeof item?.content === 'string') return item.content
  if (Array.isArray(item?.content)) {
    return item.content
      .map(block => (typeof block === 'string' ? block : (block?.text ?? block?.content ?? '')))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function extractAnswerText(item) {
  if (typeof item?.text === 'string' && item.text.trim() !== '') return item.text
  if (Array.isArray(item?.questions) && item.questions.length > 0) {
    const answers = Array.isArray(item.answers) ? item.answers : []
    return item.questions.map((question) => {
      const answer = answers.find(entry => entry?.id === question?.id)
      const values = [
        ...(Array.isArray(answer?.selected) ? answer.selected : []),
        ...(typeof answer?.custom === 'string' && answer.custom !== '' ? [answer.custom] : []),
      ]
      return `[Answer to question card] ${question.question}\nAnswer: ${values.length > 0 ? values.join(', ') : '(skipped)'}`
    }).join('\n\n')
  }
  return extractText(item)
}

function normalizeBotItem(item, botName) {
  if (!item || typeof item !== 'object') return null
  const kind = item.kind
  if (kind === 'divider' || kind === 'event' || kind === 'view' || kind === 'closed' || kind === 'deliverables' || kind === 'relay') {
    return null
  }
  if (kind === 'user') {
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: extractText(item),
    }
  }
  if (kind === 'answer') {
    const text = extractAnswerText(item)
    if (!text) return null
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text,
    }
  }
  if (kind === 'bot' || kind === 'post') {
    return {
      role: 'assistant',
      speaker: item.name || item.speaker || botName || 'Bot',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: extractText(item),
    }
  }
  return null
}

function normalizeGroupItem(item, botsById) {
  if (!item || typeof item !== 'object') return null
  if (item.kind === 'event' || item.kind === 'divider' || item.kind === 'relay') return null
  if (item.kind === 'user') {
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: extractText(item),
    }
  }
  if (item.kind === 'bot' || item.kind === 'post') {
    const bot = item.botId ? botsById?.[item.botId] : undefined
    const speaker = item.name || bot?.name || item.botId || 'Bot'
    return {
      role: 'assistant',
      speaker: String(speaker),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: extractText(item),
    }
  }
  // Fallback for inline legacy `room.log` or raw ledger rows where `kind === undefined`:
  // rows without `botId`/`who`/`from` (or explicitly from User) are user messages (see groups.js).
  if (item.kind === undefined && typeof item.text === 'string') {
    const whoRaw = item.who ?? item.from ?? item.botId
    if (whoRaw === undefined || whoRaw === null || whoRaw === '' || whoRaw === 'User' || whoRaw === 'user') {
      return {
        role: 'user',
        speaker: 'User',
        timestamp: formatTimestamp(item.time ?? item.at ?? item.ts),
        text: item.text,
      }
    }
    const bot = (item.botId && botsById?.[item.botId]) || (whoRaw && botsById?.[whoRaw])
    return {
      role: 'assistant',
      speaker: String(item.name || bot?.name || whoRaw || 'Bot'),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts),
      text: item.text,
    }
  }
  return null
}

/**
 * Collect all messages for a single Bot across all conversation parts (oldest first).
 * Paginates backwards via `rt.chatPage(botId, cursor, false)` using `page.cursor`.
 */
export async function collectBotTranscript(rt, botId) {
  const bot = rt.botOf?.(botId) ?? rt.state?.bots?.[botId]
  if (!bot) throw new Error(`Unknown Bot "${botId}"`)

  const pages = []
  let cursor = undefined
  const seenCursors = new Set()
  if (typeof rt.chatPage === 'function') {
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const page = await rt.chatPage(bot.id, cursor, false)
      if (!page) break
      const items = Array.isArray(page.items) ? page.items : []
      if (items.length > 0) pages.push(items)
      if (page.cursor === null || page.cursor === undefined) break
      const cursorKey = JSON.stringify(page.cursor)
      if (seenCursors.has(cursorKey)) break
      seenCursors.add(cursorKey)
      cursor = page.cursor
    }
  }
  pages.reverse()
  const messages = pages
    .flat()
    .map(item => normalizeBotItem(item, bot.name || bot.id))
    .filter(Boolean)

  return {
    title: bot.name || bot.id,
    exportedAt: new Date().toISOString(),
    target: { id: bot.id, kind: 'bot', name: bot.name || bot.id },
    messages,
  }
}

/**
 * Collect all messages for a single Group room across all parts (oldest first).
 * Paginates backwards via `rt.mobileEndpoint('room-chat', { roomId, cursor })` using `page.cursor`.
 */
export async function collectGroupTranscript(rt, roomId) {
  const room = rt.roomOf?.(roomId) ?? rt.state?.rooms?.[roomId]
  if (!room) throw new Error(`Unknown group "${roomId}"`)

  const pages = []
  if (typeof rt.mobileEndpoint === 'function') {
    let cursor = undefined
    const seenCursors = new Set()
    try {
      for (let i = 0; i < MAX_PAGES; i += 1) {
        const body = cursor === undefined ? { roomId: room.id } : { roomId: room.id, cursor }
        const page = await rt.mobileEndpoint('room-chat', body)
        if (!page) break
        const items = Array.isArray(page.items) ? page.items : []
        if (items.length > 0) pages.push(items)
        if (page.cursor === null || page.cursor === undefined) break
        const cursorKey = JSON.stringify(page.cursor)
        if (seenCursors.has(cursorKey)) break
        seenCursors.add(cursorKey)
        cursor = page.cursor
      }
    } catch { /* fall back to room.log if mobileEndpoint fails */ }
  }

  let rawItems
  if (pages.length > 0) {
    pages.reverse()
    rawItems = pages.flat()
  } else if (Array.isArray(room.log)) {
    rawItems = room.log
  } else {
    rawItems = []
  }

  const botsById = rt.state?.bots ?? {}
  const messages = rawItems
    .map(item => normalizeGroupItem(item, botsById))
    .filter(Boolean)

  return {
    title: room.name || room.id,
    exportedAt: new Date().toISOString(),
    target: { id: room.id, kind: 'group', name: room.name || room.id },
    messages,
  }
}

/**
 * Export one Bot, one Group, or `'all'` conversations in `md`, `json`, or `docx` format.
 */
export async function exportConversation(rt, { targetId = 'all', kind = 'auto', format = 'md' } = {}) {
  const normalizedFormat = normalizeExportFormat(format)

  if (targetId === 'all' || kind === 'all') {
    const bots = Object.values(rt.state?.bots ?? {})
    const rooms = Object.values(rt.state?.rooms ?? {})
    const zipEntries = []
    let totalMessages = 0
    const usedNames = new Set()

    const uniqueName = (prefix, filename) => {
      let candidate = `${prefix}/${filename}`
      let idx = 2
      while (usedNames.has(candidate)) {
        const dot = filename.lastIndexOf('.')
        candidate = dot > 0
          ? `${prefix}/${filename.slice(0, dot)}-${idx}${filename.slice(dot)}`
          : `${prefix}/${filename}-${idx}`
        idx += 1
      }
      usedNames.add(candidate)
      return candidate
    }

    for (const bot of bots) {
      const transcript = await collectBotTranscript(rt, bot.id)
      const formatted = formatConversationExport(transcript, normalizedFormat)
      totalMessages += formatted.messageCount
      zipEntries.push({ name: uniqueName('bots', formatted.filename), data: formatted.bytes })
    }
    for (const room of rooms) {
      const transcript = await collectGroupTranscript(rt, room.id)
      const formatted = formatConversationExport(transcript, normalizedFormat)
      totalMessages += formatted.messageCount
      zipEntries.push({ name: uniqueName('groups', formatted.filename), data: formatted.bytes })
    }

    const datePart = new Date().toISOString().slice(0, 10)
    const zipBuffer = createZipBuffer(zipEntries)
    return {
      format: normalizedFormat,
      filename: `ds-bot-conversations-${datePart}.zip`,
      mime: EXPORT_MIME.zip,
      bytes: zipBuffer,
      byteLength: zipBuffer.length,
      messageCount: totalMessages,
      conversationCount: bots.length + rooms.length,
    }
  }

  let resolvedKind = kind
  if (resolvedKind === 'auto') {
    if (rt.state?.rooms && Object.hasOwn(rt.state.rooms, targetId)) resolvedKind = 'group'
    else if (rt.state?.bots && Object.hasOwn(rt.state.bots, targetId)) resolvedKind = 'bot'
    else throw new Error(`Conversation "${targetId}" not found`)
  }

  const transcript = resolvedKind === 'group'
    ? await collectGroupTranscript(rt, targetId)
    : await collectBotTranscript(rt, targetId)
  const formatted = formatConversationExport(transcript, normalizedFormat)
  return {
    ...formatted,
    byteLength: formatted.bytes.length,
    conversationCount: 1,
    slug: sanitizeExportSlug(transcript.title),
  }
}
