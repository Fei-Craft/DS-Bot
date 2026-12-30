// Host full-conversation export service for Bot chats, Group chats, and bulk workspace export.
// Uses real host contracts: `rt.chatPage(botId, cursor, false)` returning `{ sessionId, items, cursor }`
// and `rt.mobileEndpoint('room-chat', { roomId, cursor })` returning `{ roomId, items, cursor }`.
import { createZipBuffer } from './zip.js'
import { redactDeep } from './secrets-redact.js'
import {
  EXPORT_MIME,
  extractItemAttachments,
  formatConversationExport,
  formatTimestamp,
  normalizeExportFormat,
  normalizeGroupLedgerRow,
  normalizeGroupLedgerRows,
  sanitizeExportSlug,
} from './chat-export-format.js'

const DEFAULT_MAX_PAGES = 10_000

function buildRoomRedactors(rt) {
  const mask = typeof rt?.roomFileTextMask === 'function' ? rt.roomFileTextMask() : undefined
  if (typeof mask !== 'function') {
    return { redactText: null, redactAttachmentMeta: null }
  }
  return {
    redactText: value => (typeof value === 'string' ? mask(value) : value),
    redactAttachmentMeta: (file) => {
      if (!file || typeof file !== 'object') return file
      const {
        attachmentId: _attachmentId,
        sessionId: _sessionId,
        mediaType: _mediaType,
        mime: _mime,
        mimeType: _mimeType,
        kind: _kind,
        ...display
      } = file
      const masked = redactDeep(display, mask)
      return masked === display ? file : { ...file, ...masked }
    },
  }
}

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

async function resolveLongTextAndAttachments(rt, item, fallbackText, baseAttachments, { applyRoomMask = false } = {}) {
  const longFile = item?.whole?.file
    ?? (item?.file && typeof item.file === 'object' ? item.file : null)
    ?? (item?.whole && typeof item.whole === 'object' && (item.whole.attachmentId || item.whole.path || item.whole.name) ? item.whole : null)
  if (!longFile || typeof longFile !== 'object') {
    return { text: fallbackText, attachments: baseAttachments }
  }
  let resolvedText = fallbackText
  let isWhole = false
  if (typeof rt?.fileText === 'function') {
    try {
      const mask = applyRoomMask ? rt.roomFileTextMask?.() : undefined
      const full = mask !== undefined
        ? await rt.fileText(longFile, Infinity, mask)
        : await rt.fileText(longFile, Infinity)
      const fullText = typeof full === 'string' ? full : (typeof full?.text === 'string' ? full.text : '')
      if (fullText.length > 0) {
        resolvedText = fullText
        isWhole = typeof full === 'string' || full?.whole !== false
        if (isWhole) {
          return { text: resolvedText, attachments: baseAttachments }
        }
      }
    } catch { /* fall back to preview + attachment */ }
  }
  const alreadyIncluded = baseAttachments.some(
    att => (longFile.attachmentId && att.attachmentId === longFile.attachmentId)
      || (longFile.name && att.name === longFile.name),
  )
  const attachments = alreadyIncluded
    ? baseAttachments
    : [
        ...baseAttachments,
        {
          kind: 'file',
          ...(longFile.name ? { name: String(longFile.name) } : {}),
          ...(longFile.path ? { path: String(longFile.path) } : {}),
          ...(Number.isFinite(longFile.bytes) ? { bytes: longFile.bytes } : {}),
          ...(longFile.attachmentId ? { attachmentId: String(longFile.attachmentId) } : {}),
        },
      ]
  return { text: resolvedText, attachments }
}

function dedupeUserItemsByRequestId(items) {
  const indexByRequestId = new Map()
  const out = []
  const isPendingInbox = item => typeof item?.id === 'string' && item.id.startsWith('inbox:')
  for (const item of items) {
    const rid = item?.kind === 'user' && typeof item.requestId === 'string' ? item.requestId.trim() : ''
    if (rid === '') {
      out.push(item)
      continue
    }
    const existingIdx = indexByRequestId.get(rid)
    if (existingIdx === undefined) {
      indexByRequestId.set(rid, out.length)
      out.push(item)
      continue
    }
    const existing = out[existingIdx]
    const preferIncoming = (isPendingInbox(existing) && !isPendingInbox(item))
      || (existing?.durable !== true && item?.durable === true)
    if (preferIncoming) {
      out[existingIdx] = item
    }
  }
  return out
}

async function normalizeBotItem(rt, item, botName) {
  if (!item || typeof item !== 'object') return null
  const kind = item.kind
  if (kind === 'divider' || kind === 'event' || kind === 'view' || kind === 'closed' || kind === 'relay') {
    return null
  }
  if (kind === 'deliverables') {
    const attachments = extractItemAttachments(item)
    if (attachments.length === 0) return null
    return {
      role: 'assistant',
      speaker: item.name || item.speaker || botName || 'Bot',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: '',
      attachments,
    }
  }
  if (kind === 'user') {
    const baseText = extractText(item)
    const baseAttachments = extractItemAttachments(item)
    const { text, attachments } = await resolveLongTextAndAttachments(rt, item, baseText, baseAttachments)
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text,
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
    const baseText = extractText(item)
    const baseAttachments = extractItemAttachments(item)
    const { text, attachments } = await resolveLongTextAndAttachments(rt, item, baseText, baseAttachments)
    return {
      role: 'assistant',
      speaker: item.name || item.speaker || botName || 'Bot',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  return null
}

async function normalizeGroupItem(rt, item, botsById, redactors = null) {
  if (!item || typeof item !== 'object') return null
  if (item.kind === 'event' || item.kind === 'divider' || item.kind === 'relay') return null
  if (item.kind === 'deliverables') {
    const attachments = extractItemAttachments(item)
    if (attachments.length === 0) return null
    const bot = item.botId ? botsById?.[item.botId] : undefined
    return {
      role: 'assistant',
      speaker: String(item.name || bot?.name || item.botId || 'Bot'),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text: '',
      attachments,
    }
  }
  if (item.kind === 'user') {
    const baseText = extractText(item)
    const baseAttachments = extractItemAttachments(item)
    const { text, attachments } = await resolveLongTextAndAttachments(rt, item, baseText, baseAttachments, { applyRoomMask: true })
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  if (item.kind === 'bot' || item.kind === 'post') {
    const bot = item.botId ? botsById?.[item.botId] : undefined
    const speaker = item.name || bot?.name || item.botId || 'Bot'
    const baseText = extractText(item)
    const baseAttachments = extractItemAttachments(item)
    const { text, attachments } = await resolveLongTextAndAttachments(rt, item, baseText, baseAttachments, { applyRoomMask: true })
    return {
      role: 'assistant',
      speaker: String(speaker),
      timestamp: formatTimestamp(item.time ?? item.at ?? item.ts ?? item.timestamp),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  // Fallback for inline legacy `room.log` or raw ledger rows where `kind === undefined`.
  if (item.kind === undefined) {
    const { redactText, redactAttachmentMeta } = redactors ?? buildRoomRedactors(rt)
    return normalizeGroupLedgerRow(item, botsById, null, { redactText, redactAttachmentMeta })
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
      const page = await rt.chatPage(bot.id, cursor, false, { deliverables: true })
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
  const messages = []
  for (const item of dedupeUserItemsByRequestId(pages.flat())) {
    const msg = await normalizeBotItem(rt, item, bot.name || bot.id)
    if (msg) messages.push(msg)
  }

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
      const body = cursor === undefined
        ? { roomId: room.id, strictHistory: true }
        : { roomId: room.id, cursor, strictHistory: true }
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
    rawItems = dedupeUserItemsByRequestId(pages.flat())
  } else if (Array.isArray(room.log)) {
    rawItems = room.log
  } else {
    rawItems = []
  }

  const botsById = rt.state?.bots ?? {}
  const roomRedactors = buildRoomRedactors(rt)
  let messages
  if (typeof rt.mobileEndpoint === 'function') {
    messages = []
    for (const item of rawItems) {
      const msg = await normalizeGroupItem(rt, item, botsById, roomRedactors)
      if (msg) messages.push(msg)
    }
  } else {
    // Legacy `room.log` fallback: preserve non-duplicate `session: true` rows (user questions / external posts).
    messages = normalizeGroupLedgerRows(rawItems, botsById, {
      keepSessionMirrors: true,
      redactText: roomRedactors.redactText,
      redactAttachmentMeta: roomRedactors.redactAttachmentMeta,
    })
  }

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
