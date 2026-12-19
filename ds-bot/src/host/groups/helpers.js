import { mentionSpans, speakerOf } from '../../shared/mentions.js'
import { escapeRegExp, reminderPrompts, textOf } from '../text.js'
import { addressedMembers, explicitCallees, isCallRoute, isInviteRoute, isResultRoute, isVisibleRoute } from '../room-message.js'
import { MESSAGE_INLINE_MAX, ROOM_REPLY_TIMEOUT_MS, SOURCE_KIND } from '../constants.js'
import { createHash } from 'node:crypto'
import { viaOf } from '../../shared/im-platforms.js'
import { isScheduleChangeNotice } from '../schedules.js'
import { parseReplies, presentedFiles, relayRange } from '../../shared/group-replies.js'

export const ROOM_LOG_MAX = 60

export const ROOM_FIRST_LOOK = 12

export const ROOM_DELTA_MAX = 24

export const ROOM_EARLIER_MAX = 8

export const ROOM_READ_MAX = 30

export const BACKFILL_WINDOW = 5

export const CALLER_WORK_KIND = 'room_caller'

export const CALL_WORK_KIND = 'room_call'

export const CHAIN_WORK_KIND = 'room_chain'

export const REPORT_WORK_KIND = 'room_report'

export const TERMINAL_STATUSES = new Set(['done', 'failed', 'stopped'])

export const isPrivateBot = bot => bot?.private === true || bot?.privacy === true

export const roomChainWorkId = roomId => `rw_chain:${roomId}`

export const SHOWN_ONLY = new Set(['working', 'approval'])

export const KIND_RESIDUE = new Set(['done', 'stopped', 'cut', 'resumed', 'lookup'])

export const isLedgerLifecycleEvent = record => (
  record !== null
  && typeof record === 'object'
  && record.event !== undefined
  && record.kind === undefined
  && !Number.isInteger(record.seq)
)

export const memberLine = record => record !== undefined && record !== null && !isLedgerLifecycleEvent(record) && !SHOWN_ONLY.has(record.kind)

export const unseenWindow = (room, memberId) => {
  const seen = Number.isInteger(room.seen?.[memberId]) ? room.seen[memberId] : undefined
  const floor = Number.isInteger(room.cleanFloor?.[memberId]) ? room.cleanFloor[memberId] : undefined
  if (seen === undefined && floor === undefined) {
    return { all: room.log, lines: room.log.slice(-ROOM_FIRST_LOOK) }
  }
  const since = Math.max(seen ?? 0, floor ?? 0)
  const all = room.log.filter(line => line.seq > since && line.botId !== memberId)
  return { all, lines: all.slice(-ROOM_DELTA_MAX) }
}

export const unseenLines = (room, memberId) => unseenWindow(room, memberId).lines

export const goalNotice = (line) => {
  switch (line.event) {
    case 'draft': return 'The user asked for a goal for this group; the admin is aligning it with them.'
    case 'start': return `Goal "${line.title}" started with ${line.count} stages; stage 1 "${line.next ?? ''}" is current.`
    case 'pass': return line.next !== undefined
      ? `Goal "${line.title}": stage ${line.stage} of ${line.count} passed; stage ${line.stage + 1} "${line.next}" is current.`
      : `Goal "${line.title}": stage ${line.stage} of ${line.count} passed; every stage passed.`
    case 'rework': return `Goal "${line.title}": stage ${line.stage} was sent back: ${line.text ?? ''}`
    case 'revise': return `Goal "${line.title}" was changed: ${line.text ?? ''}`
    case 'pause': return line.text ? `Goal "${line.title}" is paused (${line.text}). Start no new stage work.` : `Goal "${line.title}" is paused. Start no new stage work.`
    case 'resume': return `Goal "${line.title}" is resumed.`
    case 'complete': return `Goal "${line.title}" is complete.`
    case 'stop': return `Goal "${line.title}" was stopped: ${line.text ?? ''}`
    default: return line.text ?? ''
  }
}

export const noticeText = (line) => {
  if (line.reason === 'missed') return `${(line.names ?? []).join(' and ')} did not answer within ${line.minutes} minutes, so this round moved on without it. If it is still working, it posts its result later as a late reply; if it is urgent, the user can write here or the admin can follow up.`
  if (line.reason === 'paused' && line.cause === 'no_progress') return `Paused: ${[line.from, ...(line.names ?? [])].filter(Boolean).join(' and ')} made no measurable progress across ${line.count ?? line.limit ?? 3} attempts. Waiting for the user to continue or adjust.`
  if (line.reason === 'paused' && line.idle && (line.names ?? []).length === 0) return `Paused: Bots here posted ${line.limit} status updates with no new work, the last from ${line.from ?? 'a member'}. Waiting for the user to continue.`
  if (line.reason === 'paused' && line.idle && line.cause === 'cycle') return `Paused: ${[line.from, ...(line.names ?? [])].filter(Boolean).join(' and ')} formed a wait cycle. Waiting for the user.`
  if (line.reason === 'paused') return `Paused: Bots waited on the same unresolved step without measurable progress. Waiting for the user to continue or stop.`
  if (line.reason === 'admin-passed') return `${(line.names ?? []).join(' and ') || 'The admin'} did not answer or delegate to anyone. The user can address a member with @Name.`
  if (line.reason === 'folder') return `The group's folder ${line.path} is gone, so its members work in the team workspace; set the group's folder again in the group's settings.`
  if (line.reason === 'goal') return goalNotice(line)
  if (line.reason === 'failed') return `${(line.names ?? []).join(' and ')} stopped: its model call failed (${line.detail}). What it was doing here is not finished; the user can switch its model in its settings or ask it to go on.`
  if (line.reason === 'helper-failed') return `${(line.names ?? []).join(' and ')}'s background helper did not finish: ${line.detail}. The work it was doing here is not finished; ask it to go on if it still matters.`
  return line.text ?? ''
}

export const presentedLine = file => `[Presented file ${file.path}${file.description ? `: ${file.description}` : ''}]`

export const lineText = (line, text = line.text) => {
  if (line.kind === 'lookup') return `[${speakerOf(line)} looked up its own chat${line.text ? ` for "${line.text}"` : ''}]`
  if (line.kind === 'resumed') return `[${speakerOf(line)}'s work here was cut off when DeepSeek Harness restarted; it is picking it back up and posts when done]`
  if (line.kind === 'cut') return `[${speakerOf(line)}'s work here was cut off by a restart again, so it stopped; ask it to go on if it still matters]`
  if (line.kind === 'stopped') return `[The user stopped ${speakerOf(line)}'s work here]`
  if (line.kind === 'done') return `[${speakerOf(line)} finished the work it was asked for]`
  if (line.kind === 'notice') return `[${noticeText(line)}]`
  const body = [text, ...(line.presented ?? []).map(presentedLine)].filter(Boolean).join('\n')
  return `${speakerOf(line)}: ${body}`
}

export const transcript = (lines, textOfLine = line => line.text, project = line => line) => lines.map(line => lineText(project(line), textOfLine(line))).join('\n')

export const stripOwnName = (name, text) => text.replace(new RegExp(`^\\s*\\**${escapeRegExp(name)}\\**\\s*[:：]\\s*`), '').trim()

export const isPass = text => text === '' || /^\s*[[【(（]\s*pass\s*[\]】)）]|^\s*pass\s*[.。!！]?\s*$/i.test(text)

export const lineWriteKeyOf = (roomId, seq) => `group-${roomId}:${seq}`

export const mentionsIn = (text, members, references = []) => {
  const found = []
  let all = false
  for (const span of mentionSpans(text, members, { references: references.flatMap(reference => reference.labels) })) {
    if (span.all) all = true
    else if (!found.includes(span.bot)) found.push(span.bot)
  }
  return { all, found }
}

export function mentionsOf(opener, everyone) {
  if (opener.route) {
    if (isVisibleRoute(opener.route)) return { all: false, found: [] }
    if (isCallRoute(opener.route) && !opener.mentions) {
      return { all: false, found: explicitCallees(opener.route, everyone, opener.botId) }
    }
    if (isResultRoute(opener.route) || isInviteRoute(opener.route)) {
      return { all: false, found: addressedMembers(opener.route, everyone, opener.botId) }
    }
  }
  const saved = opener?.mentions
  if (saved === undefined || !Array.isArray(saved.ids)) return undefined
  const byId = new Map(everyone.map(bot => [bot.id, bot]))
  const found = []
  for (const id of saved.ids) {
    const bot = byId.get(id)
    if (bot !== undefined && !found.includes(bot)) found.push(bot)
  }
  return { all: saved.all === true, found }
}

export const referenceNote = references => (references?.length
  ? `Conversations the user referenced in this round:\n\n${references.map(reference => reference.text).join('\n\n')}`
  : '')

export const ROOM_REPLY = 'Reply with your message for the group, no name prefix: in a discussion, one or two short messages. When you are asked to do something, call your first tool in the same step as your opening note — if you stop without a tool call, your turn ends and no work runs. The group does not wait for you and sees what you write while you work: say what you will do, write again only when something matters, and end with the result, never a promise to do it later. Reply [PASS] to stay silent when you have nothing new to add or the message is for someone else.'

export const ROOM_REPLY_COMPACT = 'Reply for the group (no name prefix; [PASS] to stay silent).'

export const ROOM_CALLS = 'Use delegate_work to assign tasks to group members; their results return to you automatically once finished. Plain "@Name" in your message text is display-only and never wakes or delegates to other members.'

export const slotLabel = (slot, self) => {
  if (slot.status === 'speaking') return slot === self ? `${slot.name} (you, now)` : `${slot.name} (answering now)`
  if (slot.status === 'posted') return `${slot.name} (posted)`
  if (slot.status === 'passed') return `${slot.name} (passed)`
  if (slot.status === 'missed') return `${slot.name} (no answer)`
  if (slot.status === 'working') return `${slot.name} (working on it; posts when done)`
  if (slot.status === 'waiting-approval') return `${slot.name} (waiting for the user's approval; posts when done)`
  if (slot.status === 'waiting-answer') return `${slot.name} (waiting for the user's answer; posts when answered)`
  if (slot.status === 'failed') return `${slot.name} (could not answer: error)`
  if (slot.status === 'left') return `${slot.name} (left the group)`
  return slot.name
}

export const adminNote = room => [
  'You are this group\'s admin.',
  room.mode === 'admin' ? 'Plain messages come to you first: answer them, or assign tasks to members with delegate_work.' : '',
  'When the user asks, change the group with update_group.',
  'When the user wants this group to reach a goal, set it with group_goal: align with the user first (goal-grill skill), then start it.',
].filter(Boolean).join(' ')

export const roomKickoff = language => `The user just created this group and has not written yet. Greet the user in one short message and ask what they want this group to work on. Do not delegate to members yet, and do not reply [PASS]. No name prefix. Write in ${language ?? 'the user\'s language if known; otherwise Chinese'}.`

export const lostSession = error => error?.code === 'session/not-found' || /\bis corrupt\b|\bcorrupt session log\b/i.test(String(error?.message ?? ''))

export const fileLine = file => `[File "${file.name}" (${file.bytes} bytes) attached]`

export const lineOverflow = line => {
  if (line?.files?.length !== 1 || typeof line.botId !== 'string' || line.kind !== undefined) return undefined
  const [file] = line.files
  if (line.overflow === true || /^\[A long message: \d+ characters\. Its start is below; all of it is in the attached file\. Read the file before you act on it\./.test(line.text)) return file
  // Legacy Bot posts can lose the preview marker; their linked file still has the overflow writer's name and size.
  if (file.bytes > MESSAGE_INLINE_MAX && /^Post from .*\.txt$/su.test(file.name)) return file
}

export const POST_HEADER = /^\[Group post from (?:[^\r\n]*\]\r?\n|[^\]\r\n]*\])/

export const digestOf = text => createHash('sha256').update(String(text ?? '')).digest('hex').slice(0, 16)

export function legacyNoticeRecord(reply, time) {
  const botId = reply.botId
  if (reply.kind === 'goal') {
    const { who: _who, kind: _kind, seq: _seq, time: _time, about: _about, botId: _botId, name: _name, color: _color, ...fields } = reply
    return { who: 'DS Bot', kind: 'notice', reason: 'goal', ...fields, ...time }
  }
  if (reply.kind === 'paused') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'paused',
      ...(reply.idle !== undefined ? { idle: reply.idle } : {}),
      ...(reply.name ? { from: reply.name } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.count !== undefined ? { count: reply.count } : {}),
      ...(reply.limit !== undefined ? { limit: reply.limit } : {}),
      ...(Array.isArray(reply.names) ? { names: reply.names } : {}),
      ...time,
    }
  }
  if (reply.kind === 'failed') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'failed',
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.code !== undefined ? { code: reply.code } : {}),
      ...(reply.status !== undefined ? { status: reply.status } : {}),
      ...(reply.text !== undefined ? { message: reply.text, detail: reply.text } : {}),
      ...time,
    }
  }
  if (reply.kind === 'helper-failed') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'helper-failed',
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.stopReason ? { stopReason: reply.stopReason } : {}),
      ...(reply.helper ? { helper: reply.helper } : {}),
      ...(reply.text !== undefined ? { detail: reply.text } : {}),
      ...time,
    }
  }
  if (reply.kind === 'missed' || reply.kind === 'admin-passed') {
    return {
      who: 'DS Bot', kind: 'notice', reason: reply.kind,
      ...(reply.name ? { names: [reply.name] } : {}),
      ...(botId ? { about: botId } : {}),
      ...(reply.kind === 'missed' ? { minutes: reply.minutes ?? Math.round(ROOM_REPLY_TIMEOUT_MS / 60000) } : {}),
      ...time,
    }
  }
  if (reply.kind === 'folder') {
    return {
      who: 'DS Bot', kind: 'notice', reason: 'folder',
      ...(reply.path ? { path: reply.path } : {}),
      ...(reply.text !== undefined ? { text: reply.text } : {}),
      ...time,
    }
  }
  return {
    who: 'DS Bot', kind: 'notice', reason: reply.kind,
    ...(reply.name ? { names: [reply.name] } : {}),
    ...(botId ? { about: botId } : {}),
    ...(reply.text !== undefined ? { text: reply.text } : {}),
    ...time,
  }
}

export function extractGroupSessionLines(events, botNameOf = () => undefined) {
  const lines = []
  const relayCalls = new Set()
  for (const event of events) {
    if (event?.type === 'user/message') {
      const source = event.data?.source
      const content = Array.isArray(event.data?.content) ? event.data.content : []
      const files = content.filter(block => block?.type === 'file' && block.attachment !== undefined).map(block => block.attachment)
      const time = Number.isFinite(event.time) ? { time: event.time } : {}
      if (source?.kind === 'user') {
        const text = [textOf(content), ...files.map(fileLine)].filter(Boolean).join('\n')
        const via = viaOf(source)
        const rpcId = typeof source.rpcId === 'string' && source.rpcId.trim() !== '' ? source.rpcId.trim() : undefined
        lines.push({ who: 'User', text, ...(files.length > 0 ? { files } : {}), ...(via === undefined ? {} : { via }), ...(rpcId === undefined ? {} : { rpcId }), ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === 'schedule') {
        // An administrative [SCHEDULE CHANGE] sync declares itself "not a delivery of the
        // task and needs no action". History recorded before the admission gate must never
        // backfill into the room transcript: reminderPrompts finds no prompt in it and the
        // fallback would echo the raw notice verbatim. Genuine [SCHEDULE REMINDER] deliveries
        // still project their prompts. Same matcher as the admission gate in schedules.js —
        // parts.js reuses it for part handoff too; schedules.js never imports groups.js, so
        // this reuse closes no import cycle.
        if (isScheduleChangeNotice({ source, content })) continue
        const prompts = reminderPrompts(textOf(content))
        const text = prompts.length > 0 ? prompts.join('\n') : textOf(content)
        lines.push({ who: 'User', schedule: true, text, ...time, ...(Number.isInteger(event.seq) ? { eventSeq: event.seq } : {}), ...(typeof event.data?.id === 'string' ? { messageId: event.data.id } : {}) })
      } else if (source?.kind === SOURCE_KIND && source.role === 'post') {
        if (source.logged !== undefined || source.failed !== undefined || source.resumed === true || source.stopped === true || source.done === true || source.resumedPause === true) continue
        const raw = textOf(content).replace(POST_HEADER, '')
        const text = [raw, ...files.map(fileLine)].filter(Boolean).join('\n')
        const presented = presentedFiles(source.presented)
        const botId = source.senderSessionId
        const who = source.senderName ?? botNameOf(botId) ?? 'Bot'
        lines.push({ who, ...(botId ? { botId } : {}), text, ...(files.length > 0 ? { files } : {}), ...(source.externalPost === true && Number.isInteger(source.length) ? { overflow: true } : {}), ...(presented.length > 0 ? { presented } : {}), ...(source.duration === undefined ? {} : { duration: source.duration }), ...time })
      }
      continue
    }
    if (event?.type === 'tool/call') {
      const name = event.data?.name
      if (name === 'group_relay' || (name === 'run_code' && String(event.data?.arguments ?? '').includes('group_relay'))) {
        if (event.data?.callId !== undefined) relayCalls.add(event.data.callId)
      }
      continue
    }
    if (event?.type !== 'tool/result') continue
    const callId = event.data?.message?.toolCallId
    if (!relayCalls.has(callId)) continue
    relayCalls.delete(callId)
    const raw = textOf(event.data?.message?.content)
    if (relayRange(raw) !== undefined) continue
    const parsed = parseReplies(raw)
    if (parsed.broken) lines.push({ gap: true })
    for (const reply of parsed.replies) {
      if (!reply || typeof reply !== 'object' || reply.kind === 'working' || reply.kind === 'approval') continue
      const time = Number.isFinite(reply.time) ? { time: reply.time } : {}
      if (reply.kind === 'user') {
        const rpcId = typeof reply.requestId === 'string' && reply.requestId.trim() !== ''
          ? reply.requestId.trim()
          : (typeof reply.rpcId === 'string' && reply.rpcId.trim() !== '' ? reply.rpcId.trim() : undefined)
        lines.push({ who: 'User', text: reply.text ?? '', ...(reply.via ? { via: reply.via } : {}), ...(rpcId === undefined ? {} : { rpcId }), ...time })
      } else if (reply.kind === undefined) {
        const botId = reply.botId
        const who = reply.name ?? botNameOf(botId) ?? 'Bot'
        const presented = presentedFiles(reply.presented)
        lines.push({ who, ...(botId ? { botId } : {}), text: reply.text ?? '', ...(presented.length > 0 ? { presented } : {}), ...time })
      } else if (reply.kind === 'lookup' || reply.kind === 'done' || reply.kind === 'stopped' || reply.kind === 'cut' || reply.kind === 'resumed') {
        const botId = reply.botId
        const who = reply.name ?? botNameOf(botId) ?? 'Bot'
        lines.push({ who, ...(botId ? { botId } : {}), kind: reply.kind, text: reply.text ?? '', ...time })
      } else {
        lines.push(legacyNoticeRecord(reply, time))
      }
    }
    if (parsed.broken) lines.push({ gap: true })
  }
  return lines
}

export function sameSessionLine(a, b) {
  if (a?.gap === true || b?.gap === true) return false
  if ((a.kind ?? undefined) !== (b.kind ?? undefined)) return false
  if (a.kind !== undefined) {
    if (a.kind === 'notice' && a.reason !== b.reason) return false
    return a.botId === undefined || b.botId === undefined || a.botId === b.botId
  }
  const userA = a.botId === undefined && a.who === 'User'
  const userB = b.botId === undefined && b.who === 'User'
  if (userA !== userB) return false
  if (!userA && a.botId !== undefined && b.botId !== undefined && a.botId !== b.botId) return false
  if (!userA && (a.botId === undefined || b.botId === undefined) && a.who !== b.who) return false
  const textA = String(a.text ?? '')
  const textB = String(b.text ?? '')
  if (textA === textB) return true
  if (textA !== '' && textB !== '') return textA.startsWith(textB) || textB.startsWith(textA)
  return userA && textA === '' && b.images !== undefined
}

export function alignGroupSessionLines(sessionLines, kept) {
  if (sessionLines.length === 0) return []
  const sorted = [...kept].filter(record => Number.isInteger(record?.seq)).sort((a, b) => a.seq - b.seq)
  if (sorted.length === 0) {
    const end = sessionLines.findIndex(line => line.gap === true)
    const prefix = end === -1 ? sessionLines : sessionLines.slice(0, end)
    return prefix.map((line, index) => ({ ...line, seq: index + 1 }))
  }
  const oldestSeq = sorted[0].seq
  const anchors = [0]
  const firstMessage = sorted.findIndex(line => line.kind === undefined)
  if (firstMessage > 0) anchors.push(firstMessage)
  for (const anchor of anchors) {
    const win = Math.min(BACKFILL_WINDOW, sorted.length - anchor)
    if (win <= 0) continue
    const candidates = []
    for (let idx = 0; idx <= sessionLines.length - win; idx += 1) {
      let ok = true
      for (let offset = 0; offset < win; offset += 1) {
        if (!sameSessionLine(sessionLines[idx + offset], sorted[anchor + offset])) { ok = false; break }
      }
      if (ok) candidates.push(idx)
    }
    if (candidates.length === 0) continue
    const target = sorted[anchor]
    const best = candidates.reduce((pick, idx) => {
      const dist = Math.abs(idx - (target.seq - 1))
      const pickDist = Math.abs(pick - (target.seq - 1))
      if (dist !== pickDist) return dist < pickDist ? idx : pick
      const gap = Math.abs((sessionLines[idx].time ?? 0) - (target.time ?? 0))
      const pickGap = Math.abs((sessionLines[pick].time ?? 0) - (target.time ?? 0))
      return gap < pickGap ? idx : pick
    })
    const recovered = []
    for (let i = best - 1; i >= 0; i -= 1) {
      if (sessionLines[i]?.gap === true) break
      const seq = target.seq - (best - i)
      if (seq >= 1 && seq < oldestSeq) recovered.push({ ...sessionLines[i], seq })
    }
    return recovered.reverse()
  }
  return undefined
}
