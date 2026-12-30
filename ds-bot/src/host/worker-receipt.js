import { stripReasoning, textOf } from './text.js'

export const RECEIPT_SUMMARY_MAX = 4000
export const RECEIPT_FIELD_MAX = 1200
export const INSPECT_DEFAULT_LIMIT = 20_000
export const INSPECT_MAX_LIMIT = 100_000

const replaced = event => event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'

function parseToolArgs(raw) {
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) return raw
  if (typeof raw !== 'string' || raw.trim() === '') return undefined
  try {
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : undefined
  } catch {
    return undefined
  }
}

// Whether a tool result reports success, for the receipt and the history alike.
const succeeded = ({ data }) => {
  const msg = data?.message
  const exit = msg?.details?.exitCode ?? data?.exitCode
  return !(data?.error || msg?.isError || data?.isError || msg?.ok === false || data?.ok === false || (Number.isInteger(exit) && exit !== 0))
}
const callIdOf = ({ data }) => data?.subCallId ?? data?.message?.toolCallId ?? data?.message?.source?.callId ?? data?.callId

// A script's nested call carries its arguments as an object, a model's own call as JSON.
export const argsText = args => (typeof args === 'string' ? args : JSON.stringify(args ?? {}))

// A local agent CLI runs its tools inside one model call. Its steps are lines of
// the reasoning, and a step that fails is named again.
const CLI_STEP = '▸ '
const CLI_FAILED = ' — failed'
export function addCliStep(steps, raw, redact = value => value) {
  // Hide secrets first: tidying the line could change one past recognition.
  const line = redact(String(raw ?? '').replace(/^\s*▸\s*/, '')).replaceAll('`', '').replace(/\s+/g, ' ').trim()
  const ok = !line.endsWith(CLI_FAILED)
  const note = (ok ? line : line.slice(0, -CLI_FAILED.length)).slice(0, 120)
  if (!note) return
  const started = ok ? undefined : steps.findLast(step => step.note === note && step.ok)
  if (started) started.ok = false
  else steps.push({ role: 'tool', text: note, note, ok })
}

// Keep the large transcript in DSH. Only an explicit inspection by the user reads it.
// A step names what it did (`describe`), never its raw arguments, output or reasoning.
export function workerHistory(events, redact, describe = () => ({})) {
  const lines = []
  const calls = new Map()
  // A script's nested calls stand for it, unless the script itself failed.
  const wrappers = new Set()
  for (const e of events) {
    if (replaced(e)) continue
    const at = Number.isFinite(e.time) ? { at: e.time } : {}
    if (e.type === 'user/message' && e.data?.source?.role === 'worker') {
      lines.push({ role: 'request', text: redact(textOf(e.data.content)), ...at })
    } else if (['tool/call', 'tool/ptc-dispatch-start'].includes(e.type) && !['worker_report', 'worker_ask_router'].includes(e.data?.name)) {
      const name = String(e.data?.name ?? '')
      const line = { role: 'tool', text: redact(name), ...at, ...describe({ name, args: argsText(e.data?.arguments) }) }
      calls.set(callIdOf(e), line)
      if (e.data?.rootCallId) wrappers.add(calls.get(e.data.rootCallId))
      lines.push(line)
    } else if (['tool/result', 'tool/ptc-dispatch'].includes(e.type)) {
      const line = calls.get(callIdOf(e))
      if (line) line.ok = succeeded(e)
    } else if (e.type === 'assistant/message') {
      let said = []
      const say = () => {
        const text = stripReasoning(textOf(said)).trim()
        said = []
        if (text) lines.push({ role: 'answer', text: redact(text), ...at })
      }
      for (const block of e.data?.message?.content ?? []) {
        if (block?.type !== 'reasoning') { said.push(block); continue }
        const steps = []
        for (const line of String(block.text ?? '').split('\n')) if (line.startsWith(CLI_STEP)) addCliStep(steps, line, redact)
        if (!steps.length) continue
        say()
        lines.push(...steps.map(step => ({ ...step, ...at })))
      }
      say()
    }
  }
  return lines.filter(line => !wrappers.has(line) || line.ok === false)
}

// Only read the turn that consumed this delivery. A CLI can replay older turns on
// resume, and a late turn/end from before a revision must not close the new one.
export function workerTurn(events, runId) {
  const at = events.findLastIndex(e => e.type === 'user/message' && !replaced(e) && e.data?.source?.idempotencyKey === runId)
  if (at < 0) return undefined
  const end = events.findIndex((e, i) => i > at && (e.type === 'turn/end' || e.type === 'turn/start'))
  if (end < 0 || events[end].type !== 'turn/end') return undefined
  return events.slice(at, end + 1)
}

// Settled turn when available; otherwise the still-running turn for this delivery.
export function workerCurrentTurn(events, runId) {
  const settled = workerTurn(events, runId)
  if (settled) return settled
  const at = events.findLastIndex(e => e.type === 'user/message' && !replaced(e) && e.data?.source?.idempotencyKey === runId)
  if (at < 0) return undefined
  const nextStart = events.findIndex((e, i) => i > at && e.type === 'turn/start')
  return nextStart < 0 ? events.slice(at) : events.slice(at, nextStart)
}

// A successful shell tool result can be just a job handle. Its terminal
// event may arrive after turn/end, or be absent after a crash.
export function workerJobOutcome(turn, events) {
  const pending = new Set()
  for (const event of turn) {
    if (event.type === 'job/registered' && event.data?.jobId) pending.add(event.data.jobId)
  }
  if (!pending.size) return
  let failed = 0
  let uncertain = false
  // The launch result only proves acceptance. A job can finish while the
  // model is still composing its answer, as well as after turn/end.
  for (let i = events.lastIndexOf(turn[0]) + 1; i < events.length && pending.size; i++) {
    const { type, data } = events[i]
    if (type !== 'job/settled' || !pending.delete(data?.jobId)) continue
    if (data.producerReported === false || data.cause === 'teardown') uncertain = true
    else if (data.status !== 'completed' || (Number.isInteger(data.exitCode) && data.exitCode !== 0)) failed++
  }
  if (pending.size || uncertain) return { status: 'needs_verification', summary: 'Background command outcome unavailable. Check existing effects before continuing.' }
  if (failed) return { status: 'failed', errors: failed, summary: 'A background command failed or was interrupted.' }
}

// A CLI says what it is about to do in the same message as its conclusion, which follows its last step.
const closingText = (content) => {
  const blocks = Array.isArray(content) ? content : []
  const last = blocks.findLastIndex(block => block?.type === 'reasoning' && String(block.text ?? '').split('\n').some(line => line.startsWith(CLI_STEP)))
  return textOf(blocks.slice(last + 1)) || textOf(blocks)
}

// Extract the full, untruncated Worker output from the turn so worker_inspect can
// page through verbatim deliverables without losing content to receipt caps.
const EN_ACK_CLAUSES = [
  /^(?:all\s+)?(?:done|finished|completed?|ok(?:ay)?)$/,
  /^(?:(?:i\s+have|i've|now|just)\s+)?(?:reported|submitted|sent)(?:\s+(?:the\s+)?(?:report|results?|summary|findings|status|update|work|task))?(?:\s+(?:above|back|now))?(?:\s+to\s+(?:the\s+)?router)?$/,
  /^(?:now|let\s+me|i\s+will|i'll|i\s+am|i'm)\s+(?:now\s+)?(?:report|reporting|submit|submitting|send|sending)(?:\s+(?:the\s+)?(?:report|results?|summary|findings|status|update))?(?:\s+(?:above|back|now))?(?:\s+to\s+(?:the\s+)?router)?$/,
]
const CJK_ACK_TOKENS = [
  '已向主助手汇报', '已向路由汇报', '已向router汇报',
  '已完成', '已结束', '已提交', '已汇报', '已发送', '已上报',
  '正在汇报', '现在汇报', '汇报完毕', '好的', '并已',
  '完成', '提交', '汇报', '发送', '结果', '完毕', '好', '并', '了',
]
const CJK_CONTINUATION_ONLY = new Set(['并已', '并', '了', '结果', '完毕'])

function isCjkAckClause(clause) {
  if (!clause) return false
  let pos = 0
  let started = false
  while (pos < clause.length) {
    let matched = ''
    for (const token of CJK_ACK_TOKENS) {
      if (!started && CJK_CONTINUATION_ONLY.has(token)) continue
      if (clause.startsWith(token, pos)) {
        matched = token
        break
      }
    }
    if (!matched) return false
    started = true
    pos += matched.length
  }
  return started
}

function isClosingAck(text) {
  const trimmed = text.trim()
  if (!trimmed || trimmed.includes('\n') || trimmed.length > 120) return false
  const clauses = trimmed
    .toLowerCase()
    .split(/\s*[.,!;，。！？；]+\s*|\s+and\s+/)
    .map(part => part.trim())
    .filter(Boolean)
  if (clauses.length === 0 || clauses.length > 4) return false
  return clauses.every(clause => isCjkAckClause(clause) || EN_ACK_CLAUSES.some(re => re.test(clause)))
}

function extractFullOutputParts(turn, candidate, redact = value => value, { fallbackSummary } = {}) {
  const preserve = value => {
    if (typeof value !== 'string') return ''
    const text = redact(stripReasoning(value))
    return text.trim() === '' ? '' : text
  }
  const reportCalls = new Map()
  let lastReportText = ''
  let lastReportIndex = -1
  if (Array.isArray(turn)) {
    for (let i = 0; i < turn.length; i++) {
      const e = turn[i]
      if (replaced(e)) continue
      if ((e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start')
        && (e.data?.name === 'worker_report' || e.data?.name === 'worker_ask_router')) {
        const id = e.data?.subCallId ?? e.data?.callId
        if (id) reportCalls.set(id, { index: i, name: e.data.name, args: e.data.arguments })
      } else if (['tool/result', 'tool/ptc-dispatch'].includes(e.type)) {
        const call = reportCalls.get(callIdOf(e))
        if (!call || !succeeded(e)) continue
        const parsed = parseToolArgs(call.args)
        const raw = call.name === 'worker_ask_router' ? parsed?.question : parsed?.summary
        const text = preserve(raw)
        if (text) {
          lastReportText = text
          lastReportIndex = call.index
        }
      }
    }
  }
  const directReportText = preserve(candidate?.summary) || lastReportText
  const fallbackText = !directReportText ? preserve(fallbackSummary) : ''
  const reportText = directReportText || fallbackText
  const usedFallbackSummary = Boolean(fallbackText)
  const answerOf = event => preserve(closingText(event?.data?.message?.content))
  const lastAssistantIndex = Array.isArray(turn)
    ? turn.findLastIndex(e => e.type === 'assistant/message' && !replaced(e))
    : -1
  // When a succeeded worker_report exists, only accept an assistant/message from the same
  // step (`stepAnswer`) or after the report (`lastAssistantIndex > lastReportIndex`), never
  // earlier tool-narration prose from preceding steps.
  const lastAnswer = lastAssistantIndex >= 0 && (lastReportIndex < 0 || lastAssistantIndex > lastReportIndex)
    ? answerOf(turn[lastAssistantIndex])
    : ''
  let stepAnswer = ''
  if (Array.isArray(turn) && lastReportIndex > 0) {
    for (let i = lastReportIndex - 1; i >= 0; i--) {
      const e = turn[i]
      if (replaced(e)) continue
      if (e.type === 'assistant/message') {
        const candidateStep = answerOf(e)
        const trimmedStep = candidateStep.trim()
        // Brief single-line text emitted immediately before a succeeding worker_report in
        // the same step is routine tool-call narration ("I will submit the summary...");
        // retain only multi-line or long substantive deliverables from the pre-report text.
        if (trimmedStep.includes('\n') || trimmedStep.length > 160) {
          stepAnswer = candidateStep
        }
        break
      }
      if (['tool/result', 'tool/ptc-dispatch', 'user/message'].includes(e.type)) break
    }
  }
  const bestAnswer = stepAnswer.length >= lastAnswer.length ? stepAnswer : lastAnswer
  const reportTrim = reportText.trim()
  const answerTrim = bestAnswer.trim()
  let fullOutput
  let hasUnreportedAnswer = false
  if (!reportText) {
    fullOutput = bestAnswer
  } else if (!bestAnswer) {
    fullOutput = reportText
  } else if (reportTrim.includes(answerTrim)) {
    fullOutput = reportText
  } else if (answerTrim.includes(reportTrim)) {
    if (answerTrim.length > reportTrim.length) {
      let residual = answerTrim
      if (answerTrim.startsWith(reportTrim)) {
        residual = answerTrim.slice(reportTrim.length).replace(/^[\s.,!;，。！？；:-]+/, '')
      } else if (answerTrim.endsWith(reportTrim)) {
        residual = answerTrim.slice(0, answerTrim.length - reportTrim.length).replace(/[\s.,!;，。！？；:-]+$/, '')
      }
      if (residual.length > 0 && !isClosingAck(residual)) {
        fullOutput = bestAnswer
        hasUnreportedAnswer = true
      } else {
        fullOutput = reportText
      }
    } else {
      fullOutput = reportText
    }
  } else if (isClosingAck(answerTrim)) {
    fullOutput = reportText
  } else {
    fullOutput = `${reportText}\n\n${bestAnswer}`
    hasUnreportedAnswer = true
  }
  return { fullOutput, hasUnreportedAnswer, usedFallbackSummary }
}

export function workerFullOutputDetail(turn, candidate, redact = value => value, options) {
  const { fullOutput, usedFallbackSummary } = extractFullOutputParts(turn, candidate, redact, options)
  return { fullOutput, usedFallbackSummary }
}

export function workerFullOutput(turn, candidate, redact = value => value, options) {
  return extractFullOutputParts(turn, candidate, redact, options).fullOutput
}

// The host observes execution. Conclusions, checks and artifact references
// belong to the Worker, not to an interpretation of its tool arguments.
export function workerReceipt(turn, candidate, redact, { answerOnly, job } = {}) {
  const end = turn.at(-1)?.data?.reason
  const normalize = value => typeof value === 'string' ? redact(stripReasoning(value)).trim() : ''
  const clean = (value, max = RECEIPT_FIELD_MAX) => normalize(value).slice(0, max)
  // A failed command can be exactly why the Worker needs a decision. It
  // contradicts a success claim, not a question from a completed model turn.
  const waiting = job?.status === 'failed' && end?.kind === 'completed'
    && ['blocked', 'needs_input'].includes(candidate?.status) && clean(candidate.summary, RECEIPT_SUMMARY_MAX)
  if (end?.kind !== 'completed') {
    if (job) return job
    if (end?.kind === 'error') return { status: 'failed', summary: clean(end.error?.code) || 'Worker failed' }
    return { status: 'needs_verification', summary: 'Execution interrupted. Check for partial changes before continuing.' }
  }
  const { fullOutput, hasUnreportedAnswer } = extractFullOutputParts(turn, candidate, redact)
  const finalRaw = normalize(closingText(turn.findLast(e => e.type === 'assistant/message' && !replaced(e))?.data?.message?.content))
  const summaryRaw = normalize(candidate?.summary) || finalRaw
  const summary = summaryRaw.slice(0, RECEIPT_SUMMARY_MAX)
  const calls = new Map()
  const results = []
  const dispatchRoots = new Set()
  for (const e of turn) {
    if (replaced(e)) continue
    if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start') {
      const id = e.data?.subCallId ?? e.data?.callId
      if (id) calls.set(id, e.data.name)
      continue
    }
    if (!['tool/result', 'tool/ptc-dispatch'].includes(e.type)) continue
    const msg = e.data?.message
    const callId = callIdOf(e)
    const name = calls.get(callId) ?? msg?.toolName ?? e.data?.name ?? e.data?.toolName
    const exit = msg?.details?.exitCode ?? e.data?.exitCode
    const ok = succeeded(e)
    // Count nested operations once, but never drop a failing script wrapper.
    if (e.type === 'tool/ptc-dispatch' && e.data?.rootCallId) dispatchRoots.add(e.data.rootCallId)
    if (ok && e.type === 'tool/result' && name === 'run_code' && dispatchRoots.has(callId)) continue
    if (ok && (name === 'worker_report' || name === 'worker_ask_router')) continue
    results.push({ seq: e.seq, name, ok, ...(Number.isInteger(exit) ? { exit } : {}) })
  }
  const failures = results.filter(r => !r.ok)
  let gap = [waiting && job.summary, clean(candidate?.gap)].filter(Boolean).join(' ')
  const artifacts = clean(candidate?.artifacts)
  const verification = clean(candidate?.verification)
  const status = job && !waiting ? job.status
    : !summary ? 'needs_verification'
    : candidate?.status === 'needs_input' ? 'needs_input'
    : candidate?.status === 'blocked' ? 'blocked'
    : candidate?.status === 'failed' ? 'failed'
    : candidate?.status === 'partial' || failures.length || gap ? 'partial'
    : answerOnly ? 'completed' : 'reported'
  if (failures.length && !gap) {
    const failedNames = [...new Set(failures.map(r => clean(r.name)).filter(Boolean))].join(', ')
    gap = `Not confirmed: ${failedNames || 'a tool'} failed or was denied.`
  }
  const jobOverridesSummary = Boolean(job && !waiting)
  const fullChars = Math.max(summaryRaw.length, fullOutput.length)
  const truncated = !jobOverridesSummary && Boolean(summary)
    && (summaryRaw.length > summary.length || (hasUnreportedAnswer && fullOutput.trim().length > summary.length))
  return {
    status, tools: results.length, errors: failures.length + (job?.errors ?? 0), evidence: results,
    ...(job?.status === 'failed' ? { failedJobs: job.errors } : {}),
    summary: jobOverridesSummary ? job.summary : summary || 'No result was returned. Check the execution before continuing.',
    ...(truncated ? { truncated: true, fullChars } : {}),
    ...(gap ? { gap } : {}),
    ...(candidate?.askRouter && status === 'blocked' ? { askRouter: true } : {}),
    ...(verification ? { verification } : {}),
    ...(artifacts ? { artifacts } : {}),
    reported: !!summary && (!job || !!waiting),
  }
}

export function compactResult(w) {
  const { summary, gap, verification, artifacts, tools, errors, reported, truncated: reportTruncated, fullChars } = w.report
  // The full receipt stays accessible through worker_inspect. Keep each field
  // independently so a long summary cannot crowd out a failure or an open issue.
  const short = (text, budget = 150) => {
    if (!text) return undefined
    if (Buffer.byteLength(JSON.stringify(text)) <= budget) return text
    let value = ''
    let remaining = budget - 5
    for (const ch of text) {
      remaining -= Buffer.byteLength(JSON.stringify(ch)) - 2
      if (remaining < 0) break
      value += ch
    }
    return `${value}...`
  }
  const shortSummary = short(summary, 420)
  const truncated = reportTruncated === true || (Boolean(summary) && shortSummary !== summary)
  const full_chars = truncated ? Math.max(Number.isInteger(fullChars) ? fullChars : 0, summary?.length ?? 0) : undefined
  return {
    worker_id: w.id, title: short(w.title, 90), revision: w.revision, status: w.status,
    ...(w.edits?.length ? { queued_edits: w.edits.length } : {}),
    summary: shortSummary,
    ...(truncated ? { truncated: true, full_chars } : {}),
    gap: short(gap, 180), artifacts: short(artifacts, 120),
    worker_check: short(verification, 120),
    // Older SQLite receipts may still include an independently measured artifact.
    measured: w.report.measured && { ...w.report.measured, file: short(w.report.measured.file, 90) },
    confidence: w.report.confidence, reported, tool_results: tools, tool_errors: errors,
  }
}

export const workerEnvelope = w => JSON.stringify(compactResult(w))
