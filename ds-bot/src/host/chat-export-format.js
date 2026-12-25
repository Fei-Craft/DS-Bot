// Pure conversation export formatters for Markdown (.md), JSON (.json), and Word (.docx).
import { buildConversationDocx } from './docx.js'

export const EXPORT_FORMATS = Object.freeze(['md', 'json', 'docx'])

export const EXPORT_MIME = Object.freeze({
  md: 'text/markdown; charset=utf-8',
  json: 'application/json; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  zip: 'application/zip',
})

export function normalizeExportFormat(raw) {
  const value = String(raw ?? 'md').trim().toLowerCase().replace(/^\./, '')
  if (value === 'markdown') return 'md'
  if (value === 'word') return 'docx'
  if (EXPORT_FORMATS.includes(value)) return value
  throw new Error(`Unsupported export format "${raw}". Expected md, json, or docx.`)
}

export function sanitizeExportSlug(raw, fallback = 'conversation') {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[<>:"/\\|?*]/g, '-')
    .replace(/[\s\p{Cc}]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 80)
  return cleaned || fallback
}

export function formatTimestamp(value) {
  if (value === undefined || value === null || value === '') return ''
  if (typeof value === 'number' && Number.isFinite(value)) {
    return new Date(value).toISOString()
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? String(value) : date.toISOString()
}

/**
 * Pure helper to extract normalized attachment descriptors from a host display/group item.
 */
export function extractItemAttachments(item) {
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

/**
 * Pure helper to extract normalized attachment descriptors from a DSH session message content array.
 */
export function extractContentAttachments(content) {
  if (!Array.isArray(content)) return []
  const attachments = []
  for (const block of content) {
    if (block?.type === 'image') {
      const att = block.attachment ?? {}
      attachments.push({
        kind: 'image',
        ...(att.name ? { name: String(att.name) } : {}),
        ...(att.mediaType || att.mime ? { mime: String(att.mediaType ?? att.mime) } : {}),
        ...(att.attachmentId ? { attachmentId: String(att.attachmentId) } : {}),
      })
    } else if (block?.type === 'file') {
      const att = block.attachment ?? {}
      attachments.push({
        kind: 'file',
        ...(att.name ? { name: String(att.name) } : {}),
        ...(att.path ? { path: String(att.path) } : {}),
        ...(Number.isFinite(att.bytes) ? { bytes: att.bytes } : {}),
        ...(att.attachmentId ? { attachmentId: String(att.attachmentId) } : {}),
      })
    }
  }
  return attachments
}

/**
 * Pure helper to filter and normalize a single raw group ledger or legacy `room.log` row.
 * Skips lifecycle records (`event`), superseded rows, `session: true` mirrors,
 * `eventSource: true` system rows, and non-user `kind` records.
 */
export function normalizeGroupLedgerRow(row, botsById = {}, supersededSeqs = null) {
  if (!row || typeof row.text !== 'string') return null
  if (row.event !== undefined) return null
  if (supersededSeqs && Number.isInteger(row.seq) && supersededSeqs.has(row.seq)) return null
  if (row.session === true) return null
  if (row.eventSource === true) return null
  if (row.kind !== undefined && row.kind !== 'user') return null

  const whoRaw = row.who ?? row.from ?? row.botId
  const isUser = row.kind === 'user'
    || whoRaw === undefined
    || whoRaw === null
    || whoRaw === ''
    || whoRaw === 'User'
    || whoRaw === 'user'
  const attachments = extractItemAttachments(row)
  if (isUser) {
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(row.time ?? row.at ?? row.ts),
      text: row.text,
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  const bot = (row.botId && botsById?.[row.botId]) || (whoRaw && botsById?.[whoRaw])
  return {
    role: 'assistant',
    speaker: String(row.name || bot?.name || whoRaw || 'Bot'),
    timestamp: formatTimestamp(row.time ?? row.at ?? row.ts),
    text: row.text,
    ...(attachments.length > 0 ? { attachments } : {}),
  }
}

/**
 * Pure helper to filter and normalize a list of raw group ledger or legacy `room.log` rows.
 */
export function normalizeGroupLedgerRows(rawRows, botsById = {}) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return []
  const supersededSeqs = new Set()
  for (const row of rawRows) {
    if (row?.event === 'supersede' && Number.isInteger(row.targetSeq)) {
      supersededSeqs.add(row.targetSeq)
    }
  }
  const messages = []
  for (const row of rawRows) {
    const normalized = normalizeGroupLedgerRow(row, botsById, supersededSeqs)
    if (normalized) messages.push(normalized)
  }
  return messages
}

export function formatConversationMarkdown(transcript) {
  const title = String(transcript?.title ?? 'Conversation')
  const exportedAt = String(transcript?.exportedAt ?? new Date().toISOString())
  const kind = transcript?.target?.kind ?? 'bot'
  const messages = Array.isArray(transcript?.messages) ? transcript.messages : []

  const lines = [
    `# ${title}`,
    '',
    `- **Type:** ${kind === 'group' ? 'Group chat' : 'Bot chat'}`,
    `- **Exported:** ${exportedAt}`,
    `- **Messages:** ${messages.length}`,
    '',
    '---',
    '',
  ]

  for (const msg of messages) {
    const speaker = String(msg?.speaker || msg?.role || 'Unknown')
    const ts = msg?.timestamp ? ` (${msg.timestamp})` : ''
    lines.push(`## ${speaker}${ts}`, '')
    const body = String(msg?.text ?? '').trimEnd()
    const attachments = Array.isArray(msg?.attachments) ? msg.attachments : []
    if (body) {
      lines.push(body, '')
    }
    if (attachments.length > 0) {
      for (const att of attachments) {
        const label = att?.name || att?.path || att?.attachmentId || 'attachment'
        const kindLabel = att?.kind === 'image' ? 'Image' : att?.kind === 'deliverable' ? 'Deliverable' : 'File'
        lines.push(`- [${kindLabel}] ${label}`)
      }
      lines.push('')
    } else if (!body) {
      lines.push('*(empty)*', '')
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}

export function formatConversationJson(transcript) {
  const payload = {
    format: 'ds-bot-conversation-v1',
    exportedAt: String(transcript?.exportedAt ?? new Date().toISOString()),
    target: {
      id: String(transcript?.target?.id ?? ''),
      kind: String(transcript?.target?.kind ?? 'bot'),
      name: String(transcript?.target?.name ?? transcript?.title ?? ''),
    },
    messageCount: Array.isArray(transcript?.messages) ? transcript.messages.length : 0,
    messages: (Array.isArray(transcript?.messages) ? transcript.messages : []).map((msg, index) => ({
      index,
      role: String(msg?.role ?? 'assistant'),
      speaker: String(msg?.speaker ?? msg?.role ?? 'Unknown'),
      ...(msg?.timestamp ? { timestamp: msg.timestamp } : {}),
      text: String(msg?.text ?? ''),
      ...(Array.isArray(msg?.attachments) && msg.attachments.length > 0 ? { attachments: msg.attachments } : {}),
    })),
  }
  return `${JSON.stringify(payload, null, 2)}\n`
}

/**
 * Format a normalized conversation transcript into `{ format, filename, mime, bytes, messageCount }`.
 */
export function formatConversationExport(transcript, rawFormat = 'md') {
  const format = normalizeExportFormat(rawFormat)
  const slug = sanitizeExportSlug(transcript?.title || transcript?.target?.name || transcript?.target?.id || 'conversation')
  const datePart = String(transcript?.exportedAt ?? new Date().toISOString()).slice(0, 10)
  const filename = `${slug}-${datePart}.${format}`
  const mime = EXPORT_MIME[format]

  let bytes
  if (format === 'md') {
    bytes = Buffer.from(formatConversationMarkdown(transcript), 'utf8')
  } else if (format === 'json') {
    bytes = Buffer.from(formatConversationJson(transcript), 'utf8')
  } else {
    bytes = buildConversationDocx(transcript)
  }

  return {
    format,
    filename,
    mime,
    bytes,
    messageCount: Array.isArray(transcript?.messages) ? transcript.messages.length : 0,
  }
}
