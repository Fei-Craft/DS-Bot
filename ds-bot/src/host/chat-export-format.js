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
