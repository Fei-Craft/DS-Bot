import { stripToolCallTags } from '../shared/assistant-text.js'

// Non-interleaved steps pool their reasoning and activity within each contiguous
// run between interleaved steps so neither drops nor duplicates across boundaries.
function reasoningRun(members, current) {
  const idx = members.findIndex(step => step.step === current.step)
  if (idx === -1) return [current]
  let start = idx
  while (start > 0 && !hasInterleavedBlocks(members[start - 1])) start -= 1
  let end = idx + 1
  while (end < members.length && !hasInterleavedBlocks(members[end])) end += 1
  return members.slice(start, end)
}

// Settled and live reasoning of every loaded step in a Turn, shown once on the last
// step that has reasoning: only steps with reasoning get a reasoning part to render
// it. Sitting under the Turn's tool lines keeps the row directly above the reply.
export function turnReasoning(steps, current) {
  if (hasInterleavedBlocks(current)) return ''
  const members = steps.length ? steps : [current]
  const run = reasoningRun(members, current)
  if (run.findLast(step => stepReasoning(step) !== '')?.step !== current.step) return ''
  return run.map(stepReasoning).filter(Boolean).join('\n\n')
}

// Local-agent activity lines across every loaded step in a Turn, collected once on
// the last step that has activity so a multi-step turn collapses into a single row.
export function turnActivity(steps, current) {
  if (hasInterleavedBlocks(current)) return []
  const members = steps.length ? steps : [current]
  const run = reasoningRun(members, current)
  if (run.findLast(step => stepActivity(step).length > 0)?.step !== current.step) return []
  return run.flatMap(stepActivity)
}

// Only the last step with visible thought prose in a Turn owns the Turn-wide
// settled thinking duration so split reasoning rows do not repeat the same total.
export function isLastReasoningStep(steps, current) {
  const members = steps.length ? steps : [current]
  return members.findLast(step => stepReasoning(step) !== '')?.step === current.step
}

// Whether `current` opens the Turn's reply in the chat: the first step with reply text,
// or — while the reasoning shows — the step that renders the Turn's reasoning or
// aggregated local-agent activity, whichever comes first.
export function opensReply(steps, current, withReasoning = true) {
  const members = steps.length ? steps : [current]
  if (!withReasoning) {
    return members.find(step => texts(step).length > 0)?.step === current.step
  }
  let idx = 0
  while (idx < members.length) {
    const step = members[idx]
    if (hasInterleavedBlocks(step)) {
      if (texts(step).length > 0 || stepReasoning(step) !== '' || stepActivity(step).length > 0) {
        return step.step === current.step
      }
      idx += 1
      continue
    }
    let end = idx + 1
    while (end < members.length && !hasInterleavedBlocks(members[end])) end += 1
    let firstText = -1
    let reasoner = -1
    let actor = -1
    for (let i = idx; i < end; i += 1) {
      if (firstText === -1 && texts(members[i]).length > 0) firstText = i
      if (stepReasoning(members[i]) !== '') reasoner = i
      if (stepActivity(members[i]).length > 0) actor = i
    }
    const opener = Math.min(
      firstText === -1 ? Infinity : firstText,
      reasoner === -1 ? Infinity : reasoner,
      actor === -1 ? Infinity : actor,
    )
    if (opener !== Infinity) return members[opener].step === current.step
    idx = end
  }
  return false
}

// A step still streaming reasoning with no reply text yet is thinking: the row
// counts its clock from `step.time`, the time its first visible chunk arrived.
// When `current` is provided, scope the lookup to `current`'s contiguous
// non-interleaved run so an earlier settled row never restarts ticking.
export const thinkingStep = (steps, current) => {
  const scope = current ? reasoningRun(steps.length ? steps : [current], current) : steps
  return scope.find(thinkingLive)
}

const thinkingLive = step => step.status === 'running' && texts(step).length === 0 && step.blocks.some(block => block.kind === 'reasoning')

const visibleText = text => stripToolCallTags(String(text ?? ''))

const texts = step => (step?.blocks ?? []).filter(block => block?.kind === 'text' && visibleText(block.text).trim() !== '')

// Reasoning can open with a `<signature>` block meant for the model, not the
// reader; DSH's chat hides it since 0.2.1-rc.5 and the Bot chat strips it the
// same way, keeping the raw record in the session.
const visibleReasoning = text => {
  if (text[0] !== '<') return text
  if ('<signature>'.startsWith(text)) return ''
  if (!text.startsWith('<signature>')) return text
  const end = text.indexOf('</signature>')
  return end === -1 ? '' : text.slice(end + '</signature>'.length).replace(/^(\r?\n)+/, '')
}

// A local agent's own tool calls ride its reasoning as lines that start with
// "▸ ". They collapse into one activity row for the turn when thinking is shown,
// and feed the live activity indicator while the step is still running.
const ACTIVITY = '▸ '
const IGNORED_ACTIVITY = new Set(['userMessage', 'user_message', 'developerMessage', 'developer_message', 'contextCompaction', 'context_compaction'])
const isActivity = line => line.startsWith(ACTIVITY)

// New Codex activity lines are already unwrapped on the host by `codex.js`
// `unwrapShellCommand`. Client-side cleanup only strips legacy absolute-path
// login-shell wrappers (e.g. `/bin/zsh -lc ...`) so an already-unwrapped nested
// command like `sh -c "echo hi"` is never stripped a second time.
export function cleanActivityLine(raw) {
  const text = String(raw ?? '').trim()
  if (text === '' || IGNORED_ACTIVITY.has(text)) return ''
  const match = /^\/\S+\/(?:ba|z|da|k)?sh\s+-[a-z]*c\s+([\s\S]+)$/i.exec(text)
  if (!match) return text
  const body = match[1].trim()
  if ((body.startsWith('"') && body.endsWith('"')) || (body.startsWith("'") && body.endsWith("'"))) {
    const quote = body[0]
    const inner = body.slice(1, -1)
    return quote === '"' ? inner.replace(/\\(["\\$`])/g, '$1') : inner.replace(/'\\''/g, "'")
  }
  return body
}

const reasoningText = step => step.blocks.filter(block => block.kind === 'reasoning').map(block => visibleReasoning(block.text)).join('\n')
const stepReasoning = step => reasoningText(step).split('\n').filter(line => !isActivity(line)).join('\n').trim()
export const stepActivity = step => reasoningText(step).split('\n').filter(isActivity).map(line => cleanActivityLine(line.slice(ACTIVITY.length))).filter(Boolean)

// The latest in-flight CLI activity of a running step: present only while the trailing
// non-empty block is reasoning and its last non-empty visible line is an activity line,
// so the live indicator steps aside as soon as thought prose or reply text resumes.
export function stepLiveActivity(step) {
  const blocks = step?.blocks ?? []
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (block?.kind === 'tool-call') return undefined
    if (block?.kind === 'text') {
      if (visibleText(block.text).trim() !== '') return undefined
      continue
    }
    if (block?.kind !== 'reasoning') continue
    const lines = visibleReasoning(String(block.text ?? '')).split('\n').map(line => line.trim()).filter(Boolean)
    for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex -= 1) {
      const line = lines[lineIndex]
      if (!isActivity(line)) return undefined
      const cleaned = cleanActivityLine(line.slice(ACTIVITY.length))
      if (cleaned !== '') return cleaned
    }
  }
  return undefined
}

export function stepSegments(step) {
  const segments = []
  for (const block of step?.blocks ?? []) {
    if (block?.kind === 'text') {
      const cleanedText = visibleText(block.text)
      if (cleanedText.trim() === '') continue
      const last = segments.at(-1)
      if (last?.kind === 'text') last.texts.push(cleanedText)
      else segments.push({ kind: 'text', texts: [cleanedText] })
    } else if (block?.kind === 'reasoning') {
      const raw = visibleReasoning(String(block.text ?? ''))
      if (raw.trim() === '') continue
      const lines = raw.split('\n')
      const activity = []
      const thoughtLines = []
      let tailKind = null
      for (const line of lines) {
        if (isActivity(line)) {
          const cleaned = cleanActivityLine(line.slice(ACTIVITY.length))
          if (cleaned !== '') {
            activity.push(cleaned)
            tailKind = 'activity'
          }
        } else {
          thoughtLines.push(line)
          if (line.trim() !== '') tailKind = 'thought'
        }
      }
      const thought = thoughtLines.join('\n').trim()
      if (activity.length === 0 && thought === '') continue
      const last = segments.at(-1)
      if (last?.kind === 'process') {
        last.activity.push(...activity)
        if (thought) last.thought = last.thought ? `${last.thought}\n\n${thought}` : thought
        if (tailKind) last.tailKind = tailKind
      } else {
        segments.push({ kind: 'process', activity, thought, tailKind })
      }
    }
  }
  return segments
}

// True when a local agent CLI spoke a text block first and then ran tools or
// thoughts inside the same step, so blocks must render in chronological order.
export function hasInterleavedBlocks(step) {
  let seenText = false
  for (const seg of stepSegments(step)) {
    if (seg.kind === 'text') seenText = true
    else if (seenText && seg.kind === 'process') return true
  }
  return false
}
