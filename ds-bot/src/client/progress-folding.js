import { messageSnippetMatcher, postHasMessageId, sessionEventMessageId } from './message-jump.js'
import { toolName } from './text.js'
import { CARD_TOOLS, EVENT_TOOLS, GAP_MS, isCua, walkCalls } from './transcript-compaction.js'

// A disclosure owns only its progress messages. Other rows keep their position,
// and no item can move across a user message, part, clock or unread divider.
function foldProgress(rows, progressKey, rowKey, isUnread, checkpoints) {
  const groups = new Map()
  let output = null
  let lastVisibleGroup = null
  let previousTime
  let unread = false
  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i]
    const unreadHere = !unread && isUnread(row)
    if (unreadHere) unread = true
    if (unreadHere || row.kind === 'user' || row.kind === 'answer' || row.kind === 'divider' || row.kind === 'part-start'
      || (Number.isFinite(row.time) && row.time - previousTime >= GAP_MS)) groups.clear()
    const end = row.endTime ?? row.end ?? row.time
    if (Number.isFinite(end)) previousTime = end
    const key = progressKey(row)
    if (key === null) {
      if (isAnswer(row) || row.kind === 'deliverables' || row.kind === 'changes' || checkpoints?.has(row)) groups.clear()
      // Silent work tools and hidden reasoning can sit between adjacent updates.
      else if (row.kind !== 'tool' && row.kind !== 'assistant') lastVisibleGroup = null
      output?.push(row)
      continue
    }
    output ??= rows.slice(0, i)
    let active = groups.get(key)
    // Measure pauses between this task's own updates, independent of the visible clock.
    if (!active || row.time - active.lastEnd >= GAP_MS) {
      const group = {
        kind: 'progress-group', key: `progress:${rowKey(row)}`, items: [],
        time: row.time, sessionId: row.sessionId, botId: row.botId, name: row.name, color: row.color,
      }
      active = { group, lastEnd: undefined }
      groups.set(key, active)
      output.push(group)
      lastVisibleGroup = group
    }
    const { group } = active
    group.items.push(row)
    if (Number.isFinite(end)) {
      active.lastEnd = end
      // The clock of an earlier disclosure must not advance past intervening rows.
      if (group === lastVisibleGroup) group[row.kind === 'post' ? 'end' : 'endTime'] = end
    }
    if (unreadHere) group.unreadHere = true
  }
  return output ?? rows
}

const isAnswer = row => row.kind === 'assistant' && (row.texts?.length > 0 || row.images?.length > 0)
// Treat a linked deliverable like a file card, even when it was sent as Markdown.
const hasLink = text => /\]\(\s*\S/.test(text)
const isWorkTool = name => typeof name === 'string' && name !== ''
  && !CARD_TOOLS.has(name) && !EVENT_TOOLS.has(name) && !isCua(name)
  && name !== 'present' && name !== 'present_file'

// In a DM, a text-only assistant reply is ambiguous unless the same model step
// continues into tool work. Keep standalone replies and action lead-ins visible.
export function foldBotProgress(rows, events, firstUnreadKey, showThinking = false) {
  const completed = new Set()
  const eligibleText = new Set()
  const toolsByStep = new Map()
  const recordTool = (turn, step, name, call) => {
    if (!Number.isInteger(turn) || !Number.isInteger(step)) return
    // A script alone says nothing about the work. Its projected children carry
    // the actual tool names, including cards dispatched without a turn or step.
    if (name === 'run_code' && !call) return
    const key = `${turn}:${step}`
    const work = name === 'run_code' ? call.subCalls?.length > 0 : isWorkTool(name)
    toolsByStep.set(key, toolsByStep.get(key) !== false && work)
    return work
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
  const checkpoints = new Set()
  for (const row of rows) {
    if (isAnswer(row) && completed.has(row.turn)) lastReply.set(row.turn, row)
    if (row.kind === 'event' || row.kind === 'event-group') checkpoints.add(row)
    if (showThinking && row.kind === 'assistant' && (row.reasoning || row.activity?.length)) checkpoints.add(row)
    for (const item of row.kind === 'event-group' ? row.items : [row]) {
      if (item.kind !== 'tool') continue
      for (const call of walkCalls(item.block)) {
        if (!recordTool(item.turn, item.step, toolName(call), call)) checkpoints.add(row)
      }
    }
  }
  return foldProgress(rows, row => (
    row.kind === 'assistant' && row.texts?.length > 0 && eligibleText.has(row.seq) && !checkpoints.has(row)
    && !row.texts.some(hasLink)
    && row.seq < lastReply.get(row.turn)?.seq
    && toolsByStep.get(`${row.turn}:${row.step}`) === true ? row.turn : null
  ), row => row.key, row => row.unreadHere === true || (firstUnreadKey != null && row.key === firstUnreadKey), checkpoints)
}

function roomProgressKey(row) {
  const id = row.transcriptProgress?.id
  const botId = row.botId ?? row.reply?.botId
  return typeof id === 'string' && id !== '' && typeof botId === 'string'
    ? JSON.stringify([row.sessionId, botId, id])
    : null
}

export function foldRoomProgress(rows, rowKey, isUnread = () => false) {
  const complete = new Set()
  const eligible = new WeakMap()
  const checkpoints = new Set()
  const collect = row => {
    // Keep later updates below Worker dispatches and visible deliverables, including unmarked posts.
    if (row.kind === 'relay' && (row.reply?.kind === 'worker'
      || (row.reply?.kind === 'done' && row.reply.changes !== undefined))) checkpoints.add(row)
    if (row.kind === 'post' && (row.presented?.length || row.files?.length || row.images?.length
      || row.file || row.changes || row.claims || hasLink(row.text))) checkpoints.add(row)
    const key = roomProgressKey(row)
    if (key === null) return
    if (row.transcriptProgress.phase === 'complete') complete.add(key)
    if (row.kind === 'post' && row.transcriptProgress.phase === 'step' && complete.has(key)
      && typeof row.text === 'string' && row.text.trim() && !checkpoints.has(row)) {
      eligible.set(row, key)
    }
  }
  // Only earlier posts can fold. Quiet completion notices may already be
  // grouped with other events, each carrying its own Bot and exchange.
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]
    if (row.kind === 'event-group') row.items.forEach(collect)
    else collect(row)
  }
  return foldProgress(rows, row => eligible.get(row) ?? null, rowKey, isUnread, checkpoints)
}

export function progressContainsJump(items, jump, sessionId, visibleRows) {
  if (!jump || jump.role === 'prompt') return false
  const match = !jump.messageId && Number.isInteger(jump.turn) && messageSnippetMatcher(jump.snippet)
  if (!jump.messageId && !match) return false
  const matches = row => {
    const part = row.sessionId ?? sessionId
    if (part !== jump.sessionId && !jump.sessionIds?.includes(part)) return false
    if (!jump.messageId) return row.turn === jump.turn && match(row.texts?.join('') ?? row.text)
    return row.kind === 'assistant'
      ? sessionEventMessageId(row.seq) === jump.messageId
      : postHasMessageId(row, jump.messageId)
  }
  // A turn outline can quote text shared by a step and the visible answer.
  // Only an explicit event id disambiguates that hit in favor of the step.
  return items.some(matches) && (Boolean(jump.messageId)
    || !visibleRows?.some(row => row.kind === 'assistant' && matches(row)))
}

export function progressAnchorIndex(rows, key) {
  return rows.findIndex(row => row.kind === 'progress-group'
    && row.items.some(item => item.key === key || sessionEventMessageId(item.seq) === key))
}

// A post saved while work was live may now be inside a collapsed disclosure.
// Message ids can repeat across parts, so match the original session too.
export function roomProgressAnchor(rows, sessionId, anchor, node) {
  if (anchor.kind !== 'msg') return null
  const part = anchor.session ?? sessionId
  const group = rows.find(row => row.kind === 'progress-group' && (row.sessionId ?? sessionId) === part
    && row.items.some(item => postHasMessageId(item, anchor.key)))
  return group ? mountedProgressAnchor(node, group.key, part) : null
}

export function mountedProgressAnchor(flow, key, sessionId) {
  for (const el of flow.querySelectorAll('[data-bt-vrow], [data-bt-row-key]')) {
    if ((el.getAttribute('data-bt-vrow') ?? el.getAttribute('data-bt-row-key')) !== key) continue
    if (el.getAttribute('data-bt-row-session') !== sessionId) continue
    if (el.getBoundingClientRect().height > 0) return { found: true, el, offset: 0 }
  }
  return null
}

const progressFolding = { foldBotProgress, foldRoomProgress, progressContainsJump, progressAnchorIndex, roomProgressAnchor, mountedProgressAnchor }
export const useProgressFolding = () => progressFolding
