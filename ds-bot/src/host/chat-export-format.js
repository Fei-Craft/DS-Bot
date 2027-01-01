// Pure conversation export formatters for Markdown (.md), JSON (.json), and Word (.docx).
import { buildConversationDocx } from './docx.js'
import { readViewReply, viewReplyText } from '../deep-view/core.js'

export function readReply(text) {
  let value
  try { value = JSON.parse(text) } catch { return undefined }
  if (value?.kind === 'answer_to_pending_handoff') {
    if (typeof value.callId !== 'string' || typeof value.reason !== 'string') return undefined
    return {
      handoff: {
        callId: value.callId,
        reason: value.reason,
        note: typeof value.note === 'string' ? value.note : '',
        outcome: value.outcome === 'skipped' || value.outcome === 'returned' ? value.outcome : 'done',
      },
    }
  }
  const viewReplyData = readViewReply(text)
  if (viewReplyData !== undefined) {
    return typeof value.issueReportResult === 'string' ? { ...viewReplyData, issueReportResult: value.issueReportResult } : viewReplyData
  }
  const questions = Array.isArray(value?.questions)
    ? value.questions.filter(item => typeof item?.id === 'string' && typeof item.question === 'string')
    : []
  if (questions.length === 0) return undefined
  const answers = (Array.isArray(value.answers) ? value.answers : [])
    .filter(item => typeof item?.id === 'string' && Array.isArray(item.selected))
  return { questions, answers }
}

export function replyText(text) {
  const reply = readReply(text)
  if (reply === undefined) return text
  if (reply.handoff !== undefined) {
    const { reason, note, outcome } = reply.handoff
    return `[Browser handoff] ${note === '' ? reason : `${reason} — ${note}`}\nAnswer: ${outcome}`
  }
  if (reply.views !== undefined) {
    const answer = viewReplyText(text)
    return reply.issueReportResult === undefined ? answer : `${answer}\n${reply.issueReportResult}`
  }
  return reply.questions.map((question) => {
    const answer = reply.answers.find(item => item.id === question.id)
    const values = [...(answer?.selected ?? []), ...(answer?.custom ? [answer.custom] : [])]
    return `[Answer to question card] ${question.question}\nAnswer: ${values.length > 0 ? values.join(', ') : '(skipped)'}`
  }).join('\n\n')
}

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

function basenameOfPath(rawPath) {
  if (typeof rawPath !== 'string' || rawPath.trim() === '') return ''
  const parts = rawPath.replace(/\\/g, '/').split('/').filter(Boolean)
  return parts.length > 0 ? parts[parts.length - 1] : ''
}

function redactAttachments(attachments, { redactText = null, redactAttachmentMeta = null } = {}) {
  if (!Array.isArray(attachments) || attachments.length === 0) return attachments
  if (typeof redactAttachmentMeta !== 'function' && typeof redactText !== 'function') return attachments
  return attachments.map((att) => {
    if (typeof redactAttachmentMeta === 'function') {
      const masked = redactAttachmentMeta(att)
      if (masked && typeof masked === 'object') return masked
    }
    if (typeof redactText !== 'function') return att
    const next = { ...att }
    if (typeof next.name === 'string' && next.name !== '') next.name = redactText(next.name)
    if (typeof next.path === 'string' && next.path !== '') next.path = redactText(next.path)
    if (typeof next.description === 'string' && next.description !== '') next.description = redactText(next.description)
    return next
  })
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
        ...(ref?.mime || ref?.mediaType ? { mime: String(ref.mime || ref.mediaType) } : {}),
        ...(ref?.attachmentId ? { attachmentId: String(ref.attachmentId) } : {}),
      })
    }
  } else if (Array.isArray(item?.images) && item.images.length > 0) {
    for (const ref of item.images) {
      if (!ref || typeof ref !== 'object') continue
      const src = ref.attachment && typeof ref.attachment === 'object' ? ref.attachment : ref
      attachments.push({
        kind: 'image',
        ...(src.name ? { name: String(src.name) } : {}),
        ...(src.mime || src.mimeType || src.mediaType ? { mime: String(src.mime || src.mimeType || src.mediaType) } : {}),
        ...(src.attachmentId ? { attachmentId: String(src.attachmentId) } : {}),
      })
    }
  } else if (Number.isInteger(item?.images) && item.images > 0) {
    for (let i = 0; i < item.images; i += 1) {
      attachments.push({ kind: 'image', name: `image-${i + 1}` })
    }
  }
  if (Array.isArray(item?.fileRefs)) {
    for (const ref of item.fileRefs) {
      const name = ref?.name ? String(ref.name) : basenameOfPath(ref?.path)
      attachments.push({
        kind: 'file',
        ...(name ? { name } : {}),
        ...(ref?.path ? { path: String(ref.path) } : {}),
        ...(Number.isFinite(ref?.bytes) ? { bytes: ref.bytes } : {}),
        ...(ref?.mime || ref?.mediaType ? { mime: String(ref.mime || ref.mediaType) } : {}),
        ...(ref?.attachmentId ? { attachmentId: String(ref.attachmentId) } : {}),
      })
    }
  }
  if (item?.file && typeof item.file === 'object') {
    const name = item.file.name ? String(item.file.name) : basenameOfPath(item.file.path)
    attachments.push({
      kind: 'file',
      ...(name ? { name } : {}),
      ...(item.file.path ? { path: String(item.file.path) } : {}),
      ...(Number.isFinite(item.file.bytes) ? { bytes: item.file.bytes } : {}),
      ...(item.file.mime || item.file.mediaType ? { mime: String(item.file.mime || item.file.mediaType) } : {}),
      ...(item.file.attachmentId ? { attachmentId: String(item.file.attachmentId) } : {}),
    })
  }
  const filesAreDeliverables = item?.kind === 'deliverables'
    || item?.kind === 'bot'
    || item?.kind === 'post'
  if (Array.isArray(item?.files)) {
    for (const rawFile of item.files) {
      if (!rawFile || typeof rawFile !== 'object') continue
      const file = rawFile.attachment && typeof rawFile.attachment === 'object' ? rawFile.attachment : rawFile
      const name = file.name ? String(file.name) : basenameOfPath(file.path)
      const mime = file.mime || file.mimeType || file.mediaType
      attachments.push({
        kind: filesAreDeliverables ? 'deliverable' : 'file',
        ...(name ? { name } : {}),
        ...(file.path ? { path: String(file.path) } : {}),
        ...(Number.isFinite(file.bytes) ? { bytes: file.bytes } : {}),
        ...(mime ? { mime: String(mime) } : {}),
        ...(file.attachmentId ? { attachmentId: String(file.attachmentId) } : {}),
        ...(file.sessionId ? { sessionId: String(file.sessionId) } : {}),
        ...(Number.isInteger(file.seq) ? { seq: file.seq } : {}),
        ...(Number.isInteger(file.index) ? { index: file.index } : {}),
      })
    }
  }
  if (Array.isArray(item?.presented)) {
    for (const file of item.presented) {
      if (!file || typeof file !== 'object') continue
      const name = file.name ? String(file.name) : basenameOfPath(file.path)
      const mime = file.mime || file.mimeType || file.mediaType
      attachments.push({
        kind: 'deliverable',
        ...(name ? { name } : {}),
        ...(file.path ? { path: String(file.path) } : {}),
        ...(file.description ? { description: String(file.description) } : {}),
        ...(Number.isFinite(file.bytes) ? { bytes: file.bytes } : {}),
        ...(mime ? { mime: String(mime) } : {}),
        ...(file.attachmentId ? { attachmentId: String(file.attachmentId) } : {}),
        ...(file.sessionId ? { sessionId: String(file.sessionId) } : {}),
        ...(Number.isInteger(file.seq) ? { seq: file.seq } : {}),
        ...(Number.isInteger(file.index) ? { index: file.index } : {}),
      })
    }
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
 * Skips lifecycle records (`event`), superseded rows, `session: true` mirrors (unless `keepSessionMirrors` is set),
 * `eventSource: true` system rows, and non-user `kind` records.
 */
export function normalizeGroupLedgerRow(row, botsById = {}, supersededSeqs = null, {
  keepSessionMirrors = false,
  redactText = null,
  redactAttachmentMeta = null,
} = {}) {
  if (!row || typeof row.text !== 'string') return null
  if (row.event !== undefined) return null
  if (supersededSeqs && Number.isInteger(row.seq) && supersededSeqs.has(row.seq)) return null
  if (!keepSessionMirrors && row.session === true) return null
  if (row.eventSource === true) return null
  if (row.kind !== undefined && row.kind !== 'user') return null

  const whoRaw = row.who ?? row.from ?? row.botId
  const isUser = row.kind === 'user'
    || whoRaw === undefined
    || whoRaw === null
    || whoRaw === ''
    || whoRaw === 'User'
    || whoRaw === 'user'
  const text = typeof redactText === 'function' ? redactText(row.text) : row.text
  const attachments = redactAttachments(extractItemAttachments(row), { redactText, redactAttachmentMeta })
  if (isUser) {
    return {
      role: 'user',
      speaker: 'User',
      timestamp: formatTimestamp(row.time ?? row.at ?? row.ts),
      text,
      ...(attachments.length > 0 ? { attachments } : {}),
    }
  }
  const bot = (row.botId && botsById?.[row.botId]) || (whoRaw && botsById?.[whoRaw])
  return {
    role: 'assistant',
    speaker: String(row.name || bot?.name || whoRaw || 'Bot'),
    timestamp: formatTimestamp(row.time ?? row.at ?? row.ts),
    text,
    ...(attachments.length > 0 ? { attachments } : {}),
  }
}

/**
 * Pure helper to filter and normalize a list of raw group ledger or legacy `room.log` rows.
 */
export function normalizeGroupLedgerRows(rawRows, botsById = {}, {
  keepSessionMirrors = false,
  redactText = null,
  redactAttachmentMeta = null,
} = {}) {
  if (!Array.isArray(rawRows) || rawRows.length === 0) return []
  const supersededSeqs = new Set()
  const primaryRpcIds = new Set()
  const primaryMessageIds = new Set()
  const primaryEventKeys = new Set()
  for (const row of rawRows) {
    if (row?.event === 'supersede' && Number.isInteger(row.targetSeq)) {
      supersededSeqs.add(row.targetSeq)
    }
  }
  if (keepSessionMirrors) {
    for (const row of rawRows) {
      if (!row || row.event !== undefined || row.session === true) continue
      if (Number.isInteger(row.seq) && supersededSeqs.has(row.seq)) continue
      if (typeof row.rpcId === 'string' && row.rpcId) primaryRpcIds.add(row.rpcId)
      if (typeof row.messageId === 'string' && row.messageId) primaryMessageIds.add(row.messageId)
      if (typeof row.eventSession === 'string' && Number.isInteger(row.eventSeq)) {
        primaryEventKeys.add(`${row.eventSession}:${row.eventSeq}`)
      }
    }
  }
  const messages = []
  for (const row of rawRows) {
    if (keepSessionMirrors && row?.session === true) {
      if ((typeof row.rpcId === 'string' && primaryRpcIds.has(row.rpcId))
        || (typeof row.messageId === 'string' && primaryMessageIds.has(row.messageId))
        || (typeof row.eventSession === 'string' && Number.isInteger(row.eventSeq)
          && primaryEventKeys.has(`${row.eventSession}:${row.eventSeq}`))) {
        continue
      }
    }
    const normalized = normalizeGroupLedgerRow(row, botsById, supersededSeqs, {
      keepSessionMirrors,
      redactText,
      redactAttachmentMeta,
    })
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
