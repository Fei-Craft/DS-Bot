import { sessionEventMessageId } from './message-jump.js'
import { CARD_TOOLS, EVENT_TOOLS } from './transcript-compaction.js'

// A disclosure owns only its progress messages. Other rows keep their position,
// and a real user message or a part divider always ends the visible segment.
function foldProgress(rows, progressKey, rowKey, firstUnreadKey) {
  const groups = new Map()
  let output = null
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    if (row.kind === 'user' || row.kind === 'divider' || row.kind === 'part-start') groups.clear()
    const key = progressKey(row)
    if (key === null) {
      output?.push(row)
      continue
    }
    output ??= rows.slice(0, i)
    let group = groups.get(key)
    if (!group) {
      group = {
        kind: 'progress-group', key: `progress:${rowKey(row)}`, items: [],
        time: row.time, sessionId: row.sessionId, botId: row.botId, name: row.name, color: row.color,
      }
      groups.set(key, group)
      output.push(group)
    }
    group.items.push(row)
    if (firstUnreadKey != null && row.key === firstUnreadKey) group.unreadHere = true
  }
  return output ?? rows
}

const isAnswer = row => row.kind === 'assistant' && (row.texts?.length > 0 || row.images?.length > 0)
// Treat a linked deliverable like a file card, even when it was sent as Markdown.
const hasLink = text => /\]\(\s*\S/.test(text)
const isWorkTool = name => typeof name === 'string' && name !== ''
  && !CARD_TOOLS.has(name) && !EVENT_TOOLS.has(name)
  && name !== 'present' && name !== 'present_file'

// In a DM, a text-only assistant reply is ambiguous unless the same model step
// continues into tool work. Keep standalone replies and action lead-ins visible.
export function foldBotProgress(rows, events, firstUnreadKey) {
  const completed = new Set()
  const eligibleText = new Set()
  const toolsByStep = new Map()
  const recordTool = (turn, step, name) => {
    if (!Number.isInteger(turn) || !Number.isInteger(step)) return
    const key = `${turn}:${step}`
    toolsByStep.set(key, toolsByStep.get(key) !== false && isWorkTool(name))
  }
  for (const event of events) {
    const { turn, step, message, reason, name } = event.data ?? {}
    if (event.type === 'turn/start') completed.delete(turn)
    else if (event.type === 'turn/end') {
      if (reason?.kind === 'completed') completed.add(turn)
      else completed.delete(turn)
    } else if (event.type === 'tool/call') recordTool(turn, step, name)
    else if (event.type === 'assistant/message' && Array.isArray(message?.content)) {
      if (message.content.every(block => ['text', 'reasoning', 'tool-call'].includes(block?.type))) {
        eligibleText.add(event.seq)
      }
      for (const block of message.content) {
        if (block?.type === 'tool-call') recordTool(turn, step, block.name)
      }
    }
  }
  const lastReply = new Map()
  for (const row of rows) {
    if (isAnswer(row) && completed.has(row.turn)) lastReply.set(row.turn, row)
  }
  return foldProgress(rows, row => (
    row.kind === 'assistant' && row.texts?.length > 0 && eligibleText.has(row.seq)
    && !row.texts.some(hasLink)
    && row.seq < lastReply.get(row.turn)?.seq
    && toolsByStep.get(`${row.turn}:${row.step}`) === true ? row.turn : null
  ), row => row.key, firstUnreadKey)
}

function roomProgressKey(row) {
  const id = row.transcriptProgress?.id
  const botId = row.botId ?? row.reply?.botId
  return typeof id === 'string' && id !== '' && typeof botId === 'string'
    ? JSON.stringify([row.sessionId, botId, id])
    : null
}

export function foldRoomProgress(rows, rowKey) {
  const complete = new Set()
  const eligible = new WeakMap()
  // Look backward so a completion only folds progress published before it.
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]
    const key = roomProgressKey(row)
    if (key === null) continue
    if (row.transcriptProgress.phase === 'complete') complete.add(key)
    if (row.kind === 'post' && row.transcriptProgress.phase === 'step' && complete.has(key)
      && typeof row.text === 'string' && row.text.trim() && !row.presented?.length
      && !hasLink(row.text)
      && !row.files?.length && !row.images?.length && !row.file && !row.changes && !row.claims) {
      eligible.set(row, key)
    }
  }
  return foldProgress(rows, row => eligible.get(row) ?? null, rowKey)
}

export function progressContainsJump(items, jump, sessionId) {
  if (!jump || jump.role === 'prompt') return false
  return items.some(row => {
    const part = row.sessionId ?? sessionId
    if (part !== jump.sessionId && !jump.sessionIds?.includes(part)) return false
    return jump.messageId
      ? (row.kind === 'assistant' ? sessionEventMessageId(row.seq) : row.messageId) === jump.messageId
      : Number.isInteger(jump.turn) && row.turn === jump.turn
  })
}

export function progressAnchorIndex(rows, key) {
  return rows.findIndex(row => row.kind === 'progress-group'
    && row.items.some(item => item.key === key || sessionEventMessageId(item.seq) === key))
}

export function mountedProgressAnchor(flow, key) {
  const el = Array.from(flow.children ?? []).find(child => child.getAttribute?.('data-bt-vrow') === key)
  return el?.getBoundingClientRect().height > 0 ? { found: true, el, offset: 0 } : null
}

const progressFolding = { foldBotProgress, foldRoomProgress, progressContainsJump, progressAnchorIndex, mountedProgressAnchor }
export const useProgressFolding = () => progressFolding
