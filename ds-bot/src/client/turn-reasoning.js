// Settled and live reasoning of every loaded step in a Turn, shown once on the last
// step that has reasoning: only steps with reasoning get a reasoning part to render
// it. Sitting under the Turn's tool lines keeps the row directly above the reply.
export function turnReasoning(steps, current) {
  const members = steps.length ? steps : [current]
  if (members.findLast(step => stepReasoning(step) !== '')?.step !== current.step) return ''
  return members.map(stepReasoning).filter(Boolean).join('\n\n')
}

// Local-agent activity lines across every loaded step in a Turn, collected once on
// the last step that has activity so a multi-step turn collapses into a single row.
export function turnActivity(steps, current) {
  const members = steps.length ? steps : [current]
  if (members.findLast(step => stepActivity(step).length > 0)?.step !== current.step) return []
  return members.flatMap(stepActivity)
}

// Every activity line of a Turn, wherever it rides: the unified tool summary needs
// the whole Turn on each cell so its model and title stay identical while it streams.
export function turnActivities(steps, current) {
  const members = steps.length ? steps : [current]
  return members.flatMap(stepActivity)
}

// DSH's process grouping splits a step into a `reasoning` seat and a `response`
// seat only when it has a non-empty reasoning block; a text-only step has just the
// response seat. The summary follows that split exactly.
const hasReasoningPart = step => (step?.blocks ?? []).some(block =>
  block?.kind === 'reasoning' && String(block.text ?? '').trim() !== '')
export const stepHasReasoningPart = hasReasoningPart

// The one step of a Turn that carries the merged tool summary: the first loaded
// step with visible prose or reasoning, so a native-tool Turn that answers with
// plain text still draws the summary on that reply's own step. Falls back to the
// current cell when no step has loaded content yet.
export function summaryCarrierStep(steps, current) {
  const members = steps.length ? steps : [current]
  return members.find(step => hasReasoningPart(step) || texts(step).length > 0) ?? current ?? members[0]
}

// Whether this cell is the summary's single seat. A carrier with a reasoning part
// draws the row on that seat, so its `response` seat must not draw a duplicate; a
// text-only carrier has no reasoning seat, so its response seat must draw it.
export function summaryShowsOn(steps, current, groupPart) {
  const carrier = summaryCarrierStep(steps, current)
  if (carrier === undefined || carrier.step !== current.step) return false
  return groupPart !== 'response' || !hasReasoningPart(carrier)
}

// Flatten one Turn's native tool rows (`{ root }` from the chat snapshot's
// `tool-call` source, or a bare call tree) into the summary's input records,
// merging a repeated `callId` onto its first position and latest state. PTC
// sub-calls are visited depth-first in their dispatch order.
export function collectTurnToolCalls(entries) {
  const records = []
  const byCallId = new Map()
  for (const entry of Array.isArray(entries) ? entries : []) {
    const root = entry !== null && typeof entry === 'object' && entry.root !== undefined ? entry.root : entry
    for (const call of flattenToolCalls(root)) {
      const callId = typeof call.callId === 'string' ? call.callId : ''
      const name = typeof call.name === 'string' && call.name !== ''
        ? call.name
        : (typeof call.call?.name === 'string' ? call.call.name : '')
      const settled = call.kind === 'tool-result' || call.phase === 'result'
      const failed = call.isError === true || call.failed === true
      const existing = callId === '' ? undefined : byCallId.get(callId)
      if (existing !== undefined) {
        if (name !== '') existing.name = name
        existing.settled = settled
        existing.failed = failed
        continue
      }
      const record = { callId, name, settled, failed, order: records.length }
      records.push(record)
      if (callId !== '') byCallId.set(callId, record)
    }
  }
  return records
}

function flattenToolCalls(root) {
  const out = []
  const seen = new Set()
  const stack = [root]
  while (stack.length > 0) {
    const call = stack.pop()
    if (call === null || typeof call !== 'object' || seen.has(call)) continue
    seen.add(call)
    out.push(call)
    const children = Array.isArray(call.subCalls) ? call.subCalls : []
    for (let index = children.length - 1; index >= 0; index -= 1) stack.push(children[index])
  }
  return out
}

// Whether `current` opens the Turn's reply in the chat: the first step with reply text,
// or — while the reasoning shows — the step that renders the Turn's reasoning,
// aggregated local-agent activity, or unified tool summary, whichever comes first.
// A 4th arg (even undefined) means the caller uses the unified summary path, so
// filtered raw activity lines must not be treated as the reply opener.
export function opensReply(steps, current, withReasoning = true, summaryStep) {
  const members = steps.length ? steps : [current]
  const reasoner = withReasoning ? members.findLast(step => stepReasoning(step) !== '') : undefined
  const actor = arguments.length >= 4
    ? undefined
    : (withReasoning ? members.findLast(step => stepActivity(step).length > 0) : undefined)
  return members.find(step => texts(step).length > 0 || step === reasoner || step === actor || step === summaryStep)?.step === current.step
}

// A step still streaming reasoning with no reply text yet is thinking: the row
// counts its clock from `step.time`, the time its first visible chunk arrived.
export const thinkingStep = steps => steps.find(thinkingLive)

const thinkingLive = step => step.status === 'running' && texts(step).length === 0 && step.blocks.some(block => block.kind === 'reasoning')

const texts = step => step.blocks.filter(block => block.kind === 'text' && block.text.trim() !== '')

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
const isActivity = line => line.startsWith(ACTIVITY)
const reasoningText = step => step.blocks.filter(block => block.kind === 'reasoning').map(block => visibleReasoning(block.text)).join('\n')
const stepReasoning = step => reasoningText(step).split('\n').filter(line => !isActivity(line)).join('\n').trim()
export const stepActivity = step => reasoningText(step).split('\n').filter(isActivity).map(line => line.slice(ACTIVITY.length).trim()).filter(Boolean)

// The latest in-flight CLI activity of a running step: present only while the trailing
// non-empty block is reasoning and its last non-empty line is an activity line, so the
// live indicator steps aside as soon as thought prose or reply text resumes.
export function stepLiveActivity(step) {
  const blocks = step?.blocks ?? []
  for (let index = blocks.length - 1; index >= 0; index -= 1) {
    const block = blocks[index]
    if (block?.kind === 'tool-call') return undefined
    if (block?.kind === 'text') {
      if (String(block.text ?? '').trim() !== '') return undefined
      continue
    }
    if (block?.kind !== 'reasoning') continue
    const lines = visibleReasoning(String(block.text ?? '')).split('\n').map(line => line.trim()).filter(Boolean)
    if (lines.length === 0) continue
    const last = lines.at(-1)
    return isActivity(last) ? last.slice(ACTIVITY.length).trim() || undefined : undefined
  }
  return undefined
}
