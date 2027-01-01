// Shared queue-row sanitization for host session-controls, phone link, remote RPC,
// and mobile clients. Pure ESM with zero Node or DSH dependencies.

// Kinds carrying the user's own queued sends: composer submissions, scheduled
// sends, and an answer filed through a question card. Internal peer-Bot relay
// rows (`kind: 'bot'`) are never exposed to queue docks.
export const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])

function serializeAttachment(attachment) {
  return {
    ...(typeof attachment.attachmentId === 'string' ? { attachmentId: attachment.attachmentId } : {}),
    ...(typeof attachment.name === 'string' ? { name: attachment.name } : {}),
    ...(typeof attachment.bytes === 'number' && Number.isFinite(attachment.bytes) ? { bytes: attachment.bytes } : {}),
    ...(typeof attachment.mimeType === 'string' ? { mimeType: attachment.mimeType } : {}),
  }
}

function serializeContent(content) {
  if (!Array.isArray(content)) return []
  const out = []
  for (const block of content) {
    if (!block || typeof block !== 'object') continue
    if (block.type === 'text' && typeof block.text === 'string') {
      out.push({ type: 'text', text: block.text })
    } else if ((block.type === 'image' || block.type === 'file') && block.attachment !== null && typeof block.attachment === 'object') {
      out.push({ type: block.type, attachment: serializeAttachment(block.attachment) })
    }
  }
  return out
}

function serializeSource(source) {
  if (!source || typeof source !== 'object') return { kind: 'unknown' }
  return {
    kind: typeof source.kind === 'string' ? source.kind : 'unknown',
    ...(typeof source.rpcId === 'string' ? { rpcId: source.rpcId } : {}),
    ...(typeof source.callId === 'string' ? { callId: source.callId } : {}),
  }
}

export function serializeQueueRows(nextTurn, project = message => message) {
  if (!Array.isArray(nextTurn) || nextTurn.length === 0) return []
  const out = []
  for (const queued of nextTurn) {
    if (!queued || typeof queued !== 'object' || typeof queued.id !== 'string') continue
    if (!OWN_QUEUE_KINDS.has(queued.source?.kind)) continue
    const message = project(queued)
    out.push({
      id: message.id,
      content: serializeContent(message.content),
      source: serializeSource(message.source),
      ...(queued.moving === true ? { moving: true } : {}),
    })
  }
  return out
}

export function sanitizeSessionQueues(rawQueues, { browser = false, isAgentSession } = {}) {
  if (!rawQueues || typeof rawQueues !== 'object' || Array.isArray(rawQueues)) return {}
  const out = {}
  for (const [sessionId, rows] of Object.entries(rawQueues)) {
    if (browser && isAgentSession?.(sessionId) === true) continue
    const filtered = serializeQueueRows(rows)
    if (filtered.length > 0) out[sessionId] = filtered
  }
  return out
}
