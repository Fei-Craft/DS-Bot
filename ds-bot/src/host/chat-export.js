// Host full-conversation export service for Bot chats, Group chats, and bulk workspace export.
import { createZipBuffer } from '../shared/zip.js'
import {
  EXPORT_MIME,
  formatConversationExport,
  formatTimestamp,
  normalizeExportFormat,
  sanitizeExportSlug,
} from '../shared/chat-export.js'

const MAX_PAGES = 200

function normalizeBotMessage(item, botName) {
  const role = item?.role === 'user' ? 'user' : 'assistant'
  const speaker = role === 'user' ? 'User' : (item?.speaker || botName || 'Bot')
  let text = ''
  if (typeof item?.text === 'string') {
    text = item.text
  } else if (typeof item?.content === 'string') {
    text = item.content
  } else if (Array.isArray(item?.content)) {
    text = item.content
      .map(block => (typeof block === 'string' ? block : (block?.text ?? block?.content ?? '')))
      .filter(Boolean)
      .join('\n')
  }
  return {
    role,
    speaker,
    timestamp: formatTimestamp(item?.at ?? item?.ts ?? item?.timestamp ?? item?.createdAt),
    text,
  }
}

function normalizeGroupEntry(entry, rosterById) {
  const whoRaw = entry?.who ?? entry?.from ?? entry?.sender ?? 'Unknown'
  const isUser = whoRaw === 'User' || whoRaw === 'user' || entry?.role === 'user'
  const bot = rosterById?.[whoRaw]
  const speaker = isUser ? 'User' : (bot?.name ?? String(whoRaw))
  const text = typeof entry?.text === 'string' ? entry.text : String(entry?.body ?? '')
  return {
    role: isUser ? 'user' : 'assistant',
    speaker,
    timestamp: formatTimestamp(entry?.at ?? entry?.ts ?? entry?.timestamp ?? entry?.time),
    text,
  }
}

/**
 * Collect all messages for a single Bot across all conversation parts (oldest first).
 */
export async function collectBotTranscript(rt, botId) {
  const bot = rt.botOf?.(botId) ?? rt.state?.bots?.[botId]
  if (!bot) throw new Error(`Unknown Bot "${botId}"`)

  const pages = []
  let cursor = undefined
  if (typeof rt.chatPage === 'function') {
    for (let i = 0; i < MAX_PAGES; i += 1) {
      const page = await rt.chatPage(bot.id, cursor, false)
      if (!page) break
      const items = Array.isArray(page.items)
        ? page.items
        : Array.isArray(page.messages)
          ? page.messages
          : []
      if (items.length > 0) pages.push(items)
      if (!page.older && !page.nextCursor) break
      cursor = page.older ?? page.nextCursor
      if (cursor === null || cursor === undefined) break
    }
  }
  pages.reverse()
  const messages = pages.flat().map(item => normalizeBotMessage(item, bot.name))

  return {
    title: bot.name || bot.id,
    exportedAt: new Date().toISOString(),
    target: { id: bot.id, kind: 'bot', name: bot.name || bot.id },
    messages,
  }
}

/**
 * Collect all messages for a single Group room from the ledger or inline room log.
 */
export async function collectGroupTranscript(rt, roomId) {
  const room = rt.roomOf?.(roomId) ?? rt.state?.rooms?.[roomId]
  if (!room) throw new Error(`Unknown group "${roomId}"`)

  let entries = []
  if (typeof rt.mobileEndpoint === 'function') {
    try {
      const page = await rt.mobileEndpoint('room-chat', { roomId: room.id, limit: 10_000 })
      if (Array.isArray(page?.entries)) entries = page.entries
      else if (Array.isArray(page?.items)) entries = page.items
    } catch { /* fall back to room.log */ }
  }
  if (entries.length === 0 && Array.isArray(room.log)) {
    entries = room.log
  }

  const botsById = rt.state?.bots ?? {}
  const messages = entries
    .filter(entry => entry && (typeof entry.text === 'string' || typeof entry.body === 'string'))
    .map(entry => normalizeGroupEntry(entry, botsById))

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
