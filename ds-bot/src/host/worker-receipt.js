import { stripReasoning, textOf } from './text.js'

const replaced = event => event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'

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

function trailingScriptSnapshot(event) {
  const blocks = event?.data?.message?.content ?? event?.data?.content
  if (!Array.isArray(blocks)) return undefined
  for (let i = blocks.length - 1; i >= 0; i -= 1) {
    const block = blocks[i]
    if (block?.type !== 'text' || typeof block.text !== 'string') continue
    const lines = block.text.trimEnd().split('\n')
    for (let j = lines.length - 1; j >= 0; j -= 1) {
      const line = lines[j].trim()
      if (!line) continue
      if (!line.startsWith('{') || !line.endsWith('}')) return undefined
      try {
        const parsed = JSON.parse(line)
        if (parsed && typeof parsed === 'object' && typeof parsed.toolCallId === 'string') return parsed
      } catch {
        return undefined
      }
      return undefined
    }
  }
  return undefined
}

function waitTargetCallId(rawArgs) {
  if (rawArgs && typeof rawArgs === 'object') {
    return typeof rawArgs.toolCallId === 'string' ? rawArgs.toolCallId : undefined
  }
  if (typeof rawArgs !== 'string') return undefined
  try {
    const parsed = JSON.parse(rawArgs)
    return typeof parsed?.toolCallId === 'string' ? parsed.toolCallId : undefined
  } catch {
    return undefined
  }
}

function backgroundScriptNoticeOf(event) {
  if (event?.type !== 'user/message') return undefined
  const source = event.data?.source
  if (source?.kind !== 'code-mode' || source?.backgroundScriptComplete !== true || typeof source?.toolCallId !== 'string') {
    return undefined
  }
  return { toolCallId: source.toolCallId, status: source.scriptStatus }
}

// Detached Code Mode scripts (`run_code` returning `status: "running"`) that were
// neither collected by `wait_for_script` nor delivered via an in-turn completion
// notice before `turn/end`.
function scanBackgroundScripts(turn) {
  const callNames = new Map()
  const waitTargets = new Map()
  const detached = new Set()
  const noticeCollected = new Set()
  const inTurnNoticeFailures = []
  for (const event of turn) {
    if (replaced(event)) continue
    const notice = backgroundScriptNoticeOf(event)
    if (notice !== undefined) {
      if (detached.delete(notice.toolCallId)) {
        noticeCollected.add(notice.toolCallId)
        if (notice.status !== 'completed') {
          inTurnNoticeFailures.push({ seq: event.seq, name: 'run_code', ok: false })
        }
      }
      continue
    }
    if (event.type === 'tool/call') {
      const id = event.data?.callId
      const name = event.data?.name
      if (id && name) callNames.set(id, name)
      if (id && name === 'wait_for_script') {
        const target = waitTargetCallId(event.data?.arguments)
        if (target) waitTargets.set(id, target)
      }
      continue
    }
    if (event.type !== 'tool/result') continue
    const id = callIdOf(event)
    const name = callNames.get(id) ?? event.data?.message?.toolName ?? event.data?.name ?? event.data?.toolName
    if (name === 'run_code') {
      const snap = trailingScriptSnapshot(event)
      if (snap?.status === 'running') detached.add(snap.toolCallId)
    } else if (name === 'wait_for_script') {
      const snap = trailingScriptSnapshot(event)
      if (snap?.status === 'running') continue
      const target = waitTargets.get(id)
      const collected = succeeded(event) || event.data?.error?.code === 'CODE_RUN_FAILED'
      if (!target || !collected) continue
      if (detached.has(target)) {
        detached.delete(target)
      } else {
        const matches = [...detached].filter(entry => entry.startsWith(target))
        if (matches.length === 1) detached.delete(matches[0])
      }
    }
  }
  return { detached, noticeCollected, inTurnNoticeFailures }
}

export const detachedScriptsOf = turn => scanBackgroundScripts(turn).detached

// A successful shell tool result or detached Code Mode script can be just a job
// handle. Its terminal event may arrive after turn/end, or be absent after a crash.
export function workerJobOutcome(turn, events, scriptOutcome) {
  const pending = new Set()
  for (const event of turn) {
    if (event.type === 'job/registered' && event.data?.jobId) pending.add(event.data.jobId)
  }
  const detachedScripts = detachedScriptsOf(turn)
  if (!pending.size && !detachedScripts.size) return
  let failedJobs = 0
  let uncertainJobs = false
  // The launch result only proves acceptance. A job can finish while the
  // model is still composing its answer, as well as after turn/end.
  for (let i = events.lastIndexOf(turn[0]) + 1; i < events.length && pending.size; i++) {
    const { type, data } = events[i]
    if (type !== 'job/settled' || !pending.delete(data?.jobId)) continue
    if (data.producerReported === false || data.cause === 'teardown') uncertainJobs = true
    else if (data.status !== 'completed' || (Number.isInteger(data.exitCode) && data.exitCode !== 0)) failedJobs++
  }
  let failedScripts = 0
  let uncertainScripts = false
  for (const toolCallId of detachedScripts) {
    const outcome = scriptOutcome?.(toolCallId)
    if (!outcome || typeof outcome.status !== 'string') uncertainScripts = true
    else if (outcome.status !== 'completed') failedScripts++
  }
  if (pending.size || uncertainJobs || uncertainScripts) {
    const summary = !pending.size && !uncertainJobs
      ? 'Background script outcome unavailable. Check existing effects before continuing.'
      : 'Background command outcome unavailable. Check existing effects before continuing.'
    return { status: 'needs_verification', summary }
  }
  const failed = failedJobs + failedScripts
  if (failed) {
    const summary = failedScripts > 0 && failedJobs === 0
      ? 'A background script failed or was interrupted.'
      : 'A background command failed or was interrupted.'
    return { status: 'failed', errors: failed, summary }
  }
}

// A CLI says what it is about to do in the same message as its conclusion, which follows its last step.
const closingText = (content) => {
  const blocks = Array.isArray(content) ? content : []
  const last = blocks.findLastIndex(block => block?.type === 'reasoning' && String(block.text ?? '').split('\n').some(line => line.startsWith(CLI_STEP)))
  return textOf(blocks.slice(last + 1)) || textOf(blocks)
}

function detachedScriptSummary({ detached, noticeCollected }, scriptOutcome, clean) {
  if (typeof scriptOutcome !== 'function') return undefined
  if (detached.size === 0 && noticeCollected.size === 0) return undefined
  const outputs = []
  const fallbackOutputs = []
  const errors = []
  const logPaths = []
  const seenLogs = new Set()
  const addLog = (outcome) => {
    if (typeof outcome.logPath === 'string' && outcome.logPath.trim() && !seenLogs.has(outcome.logPath)) {
      seenLogs.add(outcome.logPath)
      logPaths.push(outcome.logPath)
    }
  }
  for (const toolCallId of detached) {
    const outcome = scriptOutcome(toolCallId)
    if (!outcome) continue
    if (outcome.status === 'completed') {
      const text = clean(outcome.output)
      if (text) outputs.push(text)
    } else if (outcome.error) {
      const errText = clean(typeof outcome.error === 'string' ? outcome.error : (outcome.error?.message ?? String(outcome.error)))
      if (errText) errors.push(errText)
    }
    addLog(outcome)
  }
  for (const toolCallId of noticeCollected) {
    const outcome = scriptOutcome(toolCallId)
    if (!outcome) continue
    if (outcome.status === 'completed') {
      const text = clean(outcome.output)
      if (text) fallbackOutputs.push(text)
    }
    addLog(outcome)
  }
  return { outputs, fallbackOutputs, errors, logPaths }
}

function mergeSummaryWithScriptOutput(baseSummary, scriptOutput, { limit = 1200, dedupe = true } = {}) {
  if (!scriptOutput) return baseSummary
  const labeled = `Background script output:\n${scriptOutput}`
  if (!baseSummary) return labeled.slice(0, limit)
  if (dedupe && baseSummary.includes(scriptOutput)) return baseSummary
  const combined = `${baseSummary}\n\n${labeled}`
  if (combined.length <= limit) return combined
  // Preserve the post-turn script output even when the earlier progress summary was long.
  const clippedOutput = labeled.length > Math.floor(limit * 0.75)
    ? `${labeled.slice(0, Math.floor(limit * 0.75) - 1)}…`
    : labeled
  const baseBudget = limit - clippedOutput.length - 3
  if (baseBudget <= 20) return clippedOutput
  const clippedBase = baseSummary.length > baseBudget ? `${baseSummary.slice(0, baseBudget)}…` : baseSummary
  return `${clippedBase}\n\n${clippedOutput}`
}

// The host observes execution. Conclusions, checks and artifact references
// belong to the Worker, not to an interpretation of its tool arguments.
export function workerReceipt(turn, candidate, redact, { answerOnly, job, scriptOutcome } = {}) {
  const end = turn.at(-1)?.data?.reason
  const clean = value => typeof value === 'string' ? redact(stripReasoning(value)).trim().slice(0, 1200) : ''
  // A failed command can be exactly why the Worker needs a decision. It
  // contradicts a success claim, not a question from a completed model turn.
  const waiting = job?.status === 'failed' && end?.kind === 'completed'
    && ['blocked', 'needs_input'].includes(candidate?.status) && clean(candidate.summary)
  if (end?.kind !== 'completed') {
    if (job) return job
    if (end?.kind === 'error') return { status: 'failed', summary: clean(end.error?.code) || 'Worker failed' }
    return { status: 'needs_verification', summary: 'Execution interrupted. Check for partial changes before continuing.' }
  }
  const final = clean(closingText(turn.findLast(e => e.type === 'assistant/message' && !replaced(e))?.data?.message?.content))
  const scriptScan = scanBackgroundScripts(turn)
  const scriptInfo = detachedScriptSummary(scriptScan, scriptOutcome, clean)
  const baseSummary = clean(candidate?.summary) || final
  const hasWorkerConclusion = Boolean(baseSummary)
  const scriptOutputText = scriptInfo?.outputs.join('\n\n') ?? ''
  const fallbackScriptOutputText = [...(scriptInfo?.outputs ?? []), ...(scriptInfo?.fallbackOutputs ?? [])].join('\n\n')
  const summary = hasWorkerConclusion
    ? mergeSummaryWithScriptOutput(baseSummary, scriptOutputText)
    : mergeSummaryWithScriptOutput('No result was returned. Check the execution before continuing.', fallbackScriptOutputText, { dedupe: false })
  const calls = new Map()
  const results = []
  const dispatchRoots = new Set()
  const { inTurnNoticeFailures } = scriptScan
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
  for (const failure of inTurnNoticeFailures) results.push(failure)
  const failures = results.filter(r => !r.ok)
  const scriptError = job?.status === 'failed' && scriptInfo?.errors.length
    ? scriptInfo.errors.join('; ').slice(0, 600)
    : ''
  // Preserve the Worker's own decision context (`candidate.gap`) first so long
  // script diagnostics can never crowd it out of `report.gap` or `compactResult`.
  const candidateGap = clean(candidate?.gap)
  let gap = [
    candidateGap,
    waiting ? job.summary : '',
    !waiting && scriptError ? scriptError : '',
  ].filter(Boolean).join(' ').slice(0, 1200)
  const baseArtifacts = clean(candidate?.artifacts)
  const extraLogs = (scriptInfo?.logPaths ?? [])
    .map(p => `\`${redact(p).replaceAll('`', '')}\``)
    .filter(line => !baseArtifacts.includes(line))
  const artifacts = [baseArtifacts, ...extraLogs].filter(Boolean).join('\n').slice(0, 1200)
  const verification = clean(candidate?.verification)
  const status = job && !waiting ? job.status
    : !hasWorkerConclusion ? 'needs_verification'
    : candidate?.status === 'needs_input' ? 'needs_input'
    : candidate?.status === 'blocked' ? 'blocked'
    : candidate?.status === 'failed' ? 'failed'
    : candidate?.status === 'partial' || failures.length || gap ? 'partial'
    : answerOnly ? 'completed' : 'reported'
  if (failures.length && !gap) {
    const failedNames = [...new Set(failures.map(r => clean(r.name)).filter(Boolean))].join(', ')
    gap = `Not confirmed: ${failedNames || 'a tool'} failed or was denied.`
  }
  return {
    status, tools: results.length, errors: failures.length + (job?.errors ?? 0), evidence: results,
    ...(job?.status === 'failed' ? { failedJobs: job.errors } : {}),
    summary: job && !waiting ? job.summary : summary,
    ...(gap ? { gap } : {}),
    ...(scriptError ? { scriptError } : {}),
    ...(candidate?.askRouter && status === 'blocked' ? { askRouter: true } : {}),
    ...(verification ? { verification } : {}),
    ...(artifacts ? { artifacts } : {}),
    reported: hasWorkerConclusion && (!job || !!waiting),
  }
}

export function compactResult(w) {
  const { summary, gap, scriptError, verification, artifacts, tools, errors, reported } = w.report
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
  return {
    worker_id: w.id, title: short(w.title, 90), revision: w.revision, status: w.status,
    ...(w.edits?.length ? { queued_edits: w.edits.length } : {}),
    summary: short(summary, 420), gap: short(gap, 180),
    ...(scriptError ? { script_error: short(scriptError, 180) } : {}),
    artifacts: short(artifacts, 120),
    worker_check: short(verification, 120),
    // Older SQLite receipts may still include an independently measured artifact.
    measured: w.report.measured && { ...w.report.measured, file: short(w.report.measured.file, 90) },
    confidence: w.report.confidence, reported, tool_results: tools, tool_errors: errors,
  }
}

export const workerEnvelope = w => JSON.stringify(compactResult(w))
