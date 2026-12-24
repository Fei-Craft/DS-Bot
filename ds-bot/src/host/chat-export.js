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

const DEFAULT_MAX_PAGES = 10_000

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

function extractAttachments(item) {
  const attachments = []
  if (Array.isArray(item?.imageRefs) && item.imageRefs.length > 0) {
    for (const ref of item.imageRefs) {
      attachments.push({
        kind: 'image',
        ...(ref?.name ? { name: String(ref.name) } : {}),
        ...(ref?.mime ? { mime: String(ref.mime) } : {}),
        ...(ref?.attachmentId ? { attachmentId: String(ref.attachmentId) } : {}),
      })
    }
  } else if (Array.isArray(item?.images) && item.images.length > 0) {
    for (const ref of item.images) {
      if (!ref || typeof ref !== 'object') continue
      attachments.push({
        kind: 'image',
        ...(ref.name ? { name: String(ref.name) } : {}),
        ...(ref.mime || ref.mimeType ? { mime: String(ref.mime || ref.mimeType) } : {}),
        ...(ref.attachmentId ? { attachmentId: String(ref.attachmentId) } : {}),
      })
    }
  } else if (Number.isInteger(item?.images) && item.images > 0) {
    for (let i = 0; i < item.images; i += 1) {
      attachments.push({ kind: 'image', name: `image-${i + 1}` })
    }
  }
  if (Array.isArray(item?.fileRefs)) {
    for (const ref of item.fileRefs) {
      attachments.push({
        kind: 'file',
        ...(ref?.name ? { name: String(ref.name) } : {}),
        ...(ref?.path ? { path: String(ref.path) } : {}),
        ...(Number.isFinite(ref?.bytes) ? { bytes: ref.bytes } : {}),
        ...(ref?.attachmentId ? { attachmentId: String(ref.attachmentId) } : {}),
      })
    }
  }
  if (item?.file && typeof item.file === 'object') {
    attachments.push({
      kind: 'file',
      ...(item.file.name ? { name: String(item.file.name) } : {}),
      ...(item.file.path ? { path: String(item.file.path) } : {}),
      ...(Number.isFinite(item.file.bytes) ? { bytes: item.file.bytes } : {}),
      ...(item.file.attachmentId ? { attachmentId: String(item.file.attachmentId) } : {}),
    })
  }
  const deliverableList = [
    ...(Array.isArray(item?.files) ? item.files : []),
    ...(Array.isArray(item?.presented) ? item.presented : []),
  ]
  for (const file of deliverableList) {
    if (!file || typeof file !== 'object') continue
    attachments.push({
      kind: item?.kind === 'deliverables' || Array.isArray(item?.presented) ? 'deliverable' : 'file',
      ...(file.name ? { name: String(file.name) } : {}),
      ...(file.path ? { path: String(file.path) } : {}),
      ...(Number.isFinite(file.bytes) ? { bytes: file.bytes } : {}),
      ...(file.mime ? { mime: String(file.mime) } : {}),
    })
  }
  return attachments
}

function formatAttachmentFallbackText(attachments) {
  return attachments.map((att) => {
    const label = att.name || att.path || att.attachmentId || 'attachment'
    const kindLabel = att.kind === 'image' ? 'Image' : att.kind === 'deliverable' ? 'Deliverable' : 'File'
    return `[${kindLabel}: ${label}]`
  }).join('\n')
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
  if (kind === 'divider' || kind === 'event' || kind === 'view' || kind === 'closed' || kind === 'relay') {
    return null
  }
  if (kind === 'deliverables') {
    const attachments = extractAttachments(item)
    if (attachments.length === 0) return null
    return {
      role: 'assistant',
      speaker: item.name || item.speaker || botName || 'Bot',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: formatAttachmentFallbackText(attachments),
      attachments,
    }
  }
  if (kind === 'user') {
    const text = extractText(item)
    const attachments = extractAttachments(item)
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: text || (attachments.length > 0 ? formatAttachmentFallbackText(attachments) : ''),
      ...(attachments.length > 0 ? { attachments } : {}),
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
    const text = extractText(item)
    const attachments = extractAttachments(item)
    return {
      role: 'assistant',
      speaker: item.name || item.speaker || botName || 'Bot',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: text || (attachments.length > 0 ? formatAttachmentFallbackText(attachments) : ''),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  return null
}

function normalizeGroupItem(item, botsById) {
  if (!item || typeof item !== 'object') return null
  if (item.kind === 'event' || item.kind === 'divider' || item.kind === 'relay') return null
  if (item.kind === 'deliverables') {
    const attachments = extractAttachments(item)
    if (attachments.length === 0) return null
    const bot = item.botId ? botsById?.[item.botId] : undefined
    return {
      role: 'assistant',
      speaker: String(item.name || bot?.name || item.botId || 'Bot'),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: formatAttachmentFallbackText(attachments),
      attachments,
    }
  }
  if (item.kind === 'user') {
    const text = extractText(item)
    const attachments = extractAttachments(item)
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: text || (attachments.length > 0 ? formatAttachmentFallbackText(attachments) : ''),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  if (item.kind === 'bot' || item.kind === 'post') {
    const bot = item.botId ? botsById?.[item.botId] : undefined
    const speaker = item.name || bot?.name || item.botId || 'Bot'
    const text = extractText(item)
    const attachments = extractAttachments(item)
    return {
      role: 'assistant',
      speaker: String(speaker),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: text || (attachments.length > 0 ? formatAttachmentFallbackText(attachments) : ''),
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  // Fallback for inline legacy `room.log` or raw ledger rows where `kind === undefined`:
  // rows without `botId`/`who`/`from` (or explicitly from User) are user messages (see groups.js).
  if (item.kind === undefined && typeof item.text === 'string') {
    const whoRaw = item.who ?? item.from ?? item.botId
    const attachments = extractAttachments(item)
    if (whoRaw === undefined || whoRaw === null || whoRaw === '' || whoRaw === 'User' || whoRaw === 'user') {
      return {
        role: 'user',
        speaker: 'User',
        timestamp: formatTimestamp(item.time ?? item.at ?? item.ts),
        text: item.text,
        ...(attachments.length > 0 ? { attachments } : {}),
      }
    }
    const bot = (item.botId && botsById?.[item.botId]) || (whoRaw && botsById?.[whoRaw])
    return {
      role: 'assistant',
      speaker: String(item.name || bot?.name || whoRaw || 'Bot'),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts),
      text: item.text,
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  return null
}

/**
 * Collect all messages for a single Bot across all conversation parts (oldest first).
 * Paginates backwards via `rt.chatPage(botId, cursor, false)` using `page.cursor`.
 */
export async function collectBotTranscript(rt, botId, { maxPages = DEFAULT_MAX_PAGES } = {}) {
  const bot = rt.botOf?.(botId) ?? rt.state?.bots?.[botId]
  if (!bot) throw new Error(`Unknown Bot "${botId}"`)

  const pages = []
  let cursor = undefined
  const seenCursors = new Set()
  if (typeof rt.chatPage === 'function') {
    let exhausted = false
    for (let i = 0; i < maxPages; i += 1) {
      const page = await rt.chatPage(bot.id, cursor, false)
      if (!page) break
      const items = Array.isArray(page.items) ? page.items : []
      if (items.length > 0) pages.push(items)
      if (page.cursor === null || page.cursor === undefined) break
      const cursorKey = JSON.stringify(page.cursor)
      if (seenCursors.has(cursorKey)) break
      seenCursors.add(cursorKey)
      cursor = page.cursor
      if (i === maxPages - 1) exhausted = true
    }
    if (exhausted) {
      throw new Error(`Bot "${bot.name || bot.id}" export exceeded pagination safety limit (${maxPages} pages); refusing to return a truncated transcript.`)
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
export async function collectGroupTranscript(rt, roomId, { maxPages = DEFAULT_MAX_PAGES } = {}) {
  const room = rt.roomOf?.(roomId) ?? rt.state?.rooms?.[roomId]
  if (!room) throw new Error(`Unknown group "${roomId}"`)

  let rawItems
  if (typeof rt.mobileEndpoint === 'function') {
    const pages = []
    let cursor = undefined
    const seenCursors = new Set()
    let exhausted = false
    for (let i = 0; i < maxPages; i += 1) {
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
      if (i === maxPages - 1) exhausted = true
    }
    if (exhausted) {
      throw new Error(`Group "${room.name || room.id}" export exceeded pagination safety limit (${maxPages} pages); refusing to return a truncated transcript.`)
    }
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
export async function exportConversation(rt, { targetId = 'all', kind = 'auto', format = 'md', maxPages = DEFAULT_MAX_PAGES } = {}) {
  const normalizedFormat = normalizeExportFormat(format)

  if (targetId === 'all' || kind === 'all') {
    const bots = Object.values(rt.state?.bots ?? {})
    const rooms = Object.values(rt.state?.rooms ?? {})
    const zipEntries = []
    const errors = []
    let totalMessages = 0
    let exportedCount = 0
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
      try {
        const transcript = await collectBotTranscript(rt, bot.id, { maxPages })
        const formatted = formatConversationExport(transcript, normalizedFormat)
        totalMessages += formatted.messageCount
        exportedCount += 1
        zipEntries.push({ name: uniqueName('bots', formatted.filename), data: formatted.bytes })
      } catch (error) {
        errors.push({ id: bot.id, name: bot.name || bot.id, kind: 'bot', error: error?.message ?? String(error) })
      }
    }
    for (const room of rooms) {
      try {
        const transcript = await collectGroupTranscript(rt, room.id, { maxPages })
        const formatted = formatConversationExport(transcript, normalizedFormat)
        totalMessages += formatted.messageCount
        exportedCount += 1
        zipEntries.push({ name: uniqueName('groups', formatted.filename), data: formatted.bytes })
      } catch (error) {
        errors.push({ id: room.id, name: room.name || room.id, kind: 'group', error: error?.message ?? String(error) })
      }
    }

    if (errors.length > 0) {
      zipEntries.push({
        name: '_export-errors.json',
        data: Buffer.from(`${JSON.stringify({ errors }, null, 2)}\n`, 'utf8'),
      })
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
      conversationCount: exportedCount,
      ...(errors.length > 0 ? { errors } : {}),
    }
  }

  let resolvedKind = kind
  if (resolvedKind === 'auto') {
    if (rt.state?.rooms && Object.hasOwn(rt.state.rooms, targetId)) resolvedKind = 'group'
    else if (rt.state?.bots && Object.hasOwn(rt.state.bots, targetId)) resolvedKind = 'bot'
    else throw new Error(`Conversation "${targetId}" not found`)
  }

  const transcript = resolvedKind === 'group'
    ? await collectGroupTranscript(rt, targetId, { maxPages })
    : await collectBotTranscript(rt, targetId, { maxPages })
  const formatted = formatConversationExport(transcript, normalizedFormat)
  return {
    ...formatted,
    byteLength: formatted.bytes.length,
    conversationCount: 1,
    slug: sanitizeExportSlug(transcript.title),
  }
}
