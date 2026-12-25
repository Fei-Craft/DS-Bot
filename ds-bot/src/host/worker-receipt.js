import { realpath } from 'node:fs/promises'
import { relative } from 'node:path'
import { openFileWithinRoot, rootedAccessPath } from './safe-file.js'
import { stripReasoning, textOf } from './text.js'

const replaced = event => event.surfaceOp === 'replace' || event.surfaceOp?.op === 'replace'

// Keep the large transcript in DSH. Only an explicit inspection reads it.
// Never hand tool arguments, raw tool output or reasoning to the Router.
export function workerHistory(events, redact) {
  const lines = []
  for (const e of events) {
    if (replaced(e)) continue
    if (e.type === 'user/message' && e.data?.source?.role === 'worker') {
      lines.push({ role: 'request', text: redact(textOf(e.data.content)) })
    } else if (e.type === 'tool/call' && !['worker_report', 'worker_ask_router'].includes(e.data?.name)) {
      lines.push({ role: 'tool', text: redact(String(e.data?.name ?? '')) })
    } else if (e.type === 'assistant/message') {
      const text = stripReasoning(textOf(e.data?.message?.content)).trim()
      if (text) lines.push({ role: 'answer', text: redact(text) })
    }
  }
  return lines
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

// Exact distinct counts retain unique lines. Use the workspace text preview
// budget for verification, not as a limit on what a Worker can write.
const measurementBytes = 512 * 1024
const tooLarge = Symbol('oversized write')

async function matchesWrite(root, target, content, size) {
  const { handle, stat } = await openFileWithinRoot(root, target)
  try {
    if (stat.size !== size) return false
    const actual = Buffer.alloc(64 * 1024)
    const expected = Buffer.alloc(actual.length)
    const encoder = new TextEncoder()
    let offset = 0
    while (offset < content.length) {
      const { read, written } = encoder.encodeInto(content.slice(offset), expected)
      let filled = 0
      while (filled < written) {
        const { bytesRead } = await handle.read(actual, filled, written - filled, null)
        if (!bytesRead) return false
        filled += bytesRead
      }
      if (!actual.subarray(0, written).equals(expected.subarray(0, written))) return false
      offset += read
    }
    return (await handle.read(actual, 0, 1, null)).bytesRead === 0
  } finally {
    await handle.close()
  }
}

// Only measure a successful write from this run. A filename in model output
// alone never authorizes a read, and another writer's bytes cannot prove this run.
async function measureWrite(check, writes, workDir, isProtectedData) {
  const root = await realpath(workDir)
  for (const call of writes.reverse()) {
    // Escaped JSON may expand each input byte into a six-character escape.
    if (typeof call.arguments === 'string' && Buffer.byteLength(call.arguments) > 6 * measurementBytes) return tooLarge
    const args = typeof call.arguments === 'string' ? JSON.parse(call.arguments) : call.arguments
    if (typeof args?.file_path !== 'string' || typeof args.content !== 'string') continue
    const target = await rootedAccessPath(args.file_path, workDir, root)
    if (!target || (check && await rootedAccessPath(check.file, workDir, root) !== target)) continue
    if (await isProtectedData(target)) return
    const bytes = Buffer.byteLength(args.content)
    if (bytes > measurementBytes) return tooLarge
    if (!await matchesWrite(root, target, args.content, bytes)) return
    const file = relative(root, target)
    const unique = new Set()
    let lines = 0
    for (const [raw] of args.content.matchAll(/[^\n]+/g)) {
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw
      if (!line.trim()) continue
      lines++
      unique.add(line)
    }
    const metric = check?.metric ?? 'distinct_lines'
    return { file, bytes, lines, distinct: unique.size, count: metric === 'lines' ? lines : unique.size, metric }
  }
}

// Never infer a task from numbers in prose. A standalone quantity with an
// explicit unit can be contradicted by disk evidence; ambiguous units cannot.
function conflictsWithWrite(summary, measured) {
  const match = /^(\d+)\s+(bytes?|(?:distinct )?(?:non-empty )?(?:lines?|rows?))[.!]?$/i.exec(summary)
  if (!match) return false
  const unit = match[2].toLowerCase()
  const actual = unit.startsWith('byte') ? measured.bytes : unit.startsWith('distinct') ? measured.distinct : measured.lines
  return Number(match[1]) !== actual
}

export async function workerReceipt(turn, candidate, redact, { check, workDir, answerOnly } = {}, isProtectedData, job) {
  const end = turn.at(-1)?.data?.reason
  const clean = value => typeof value === 'string' ? redact(stripReasoning(value)).trim().slice(0, 1200) : ''
  // A failed command can be exactly why the Worker needs a decision. It
  // contradicts a success claim, not a question from a completed model turn.
  if (job && !(job.status === 'failed' && end?.kind === 'completed'
    && ['blocked', 'needs_input'].includes(candidate?.status) && clean(candidate.summary))) return job
  if (end?.kind !== 'completed') {
    if (end?.kind === 'error') return { status: 'failed', summary: clean(end.error?.code) || 'Worker failed' }
    return { status: 'needs_verification', summary: 'Execution interrupted. Check for partial changes before continuing.' }
  }
  const final = clean(textOf(turn.findLast(e => e.type === 'assistant/message' && !replaced(e))?.data?.message?.content))
  const summary = clean(candidate?.summary) || final
  const calls = new Map()
  const results = []
  const writes = []
  const dispatchRoots = new Set()
  let transports = 0
  for (const e of turn) {
    if (replaced(e)) continue
    if (e.type === 'tool/call' || e.type === 'tool/ptc-dispatch-start') {
      const id = e.data?.subCallId ?? e.data?.callId
      if (id) calls.set(id, e.data)
      continue
    }
    if (!['tool/result', 'tool/ptc-dispatch'].includes(e.type)) continue
    const msg = e.data?.message
    const callId = e.data?.subCallId ?? msg?.toolCallId ?? msg?.source?.callId ?? e.data?.callId
    const call = calls.get(callId)
    const name = call?.name ?? msg?.toolName ?? e.data?.name ?? e.data?.toolName
    const exit = msg?.details?.exitCode ?? e.data?.exitCode
    const ok = !(e.data?.error || msg?.isError || e.data?.isError || msg?.ok === false || e.data?.ok === false || (Number.isInteger(exit) && exit !== 0))
    // Count the nested operations, not their successful PTC transport, when
    // deciding whether the file was the only deliverable. Keep all evidence.
    if (e.type === 'tool/ptc-dispatch' && call?.rootCallId && call.rootCallId === e.data.rootCallId) {
      dispatchRoots.add(call.rootCallId)
    }
    if (ok && e.type === 'tool/result' && name === 'run_code' && dispatchRoots.delete(callId)) transports++
    if ((name === 'worker_report' || name === 'worker_ask_router') && (ok || candidate)) continue
    if (ok && call?.name === 'write') writes.push(call)
    results.push({ seq: e.seq, name, ok, ...(Number.isInteger(exit) ? { exit } : {}) })
  }
  const failures = results.filter(r => !r.ok)
  const trail = {
    tools: results.length, errors: failures.length + (job?.errors ?? 0), evidence: results,
    ...(job?.status === 'failed' ? { failedJobs: job.errors } : {}),
  }
  // Verifying bytes proves the write, not an analysis contained in that file.
  // Only a legacy explicit measurement or an unambiguous count-only answer
  // can be replaced with the measurement; prose stays attributed to the Worker.
  const explicit = Boolean(check)
  const infer = workDir && writes.length === 1 && results.length - transports === 1 && candidate?.status === 'completed'
  let observed
  if ((explicit || infer) && !['blocked', 'needs_input', 'failed'].includes(candidate?.status)) {
    const measured = await measureWrite(check, writes, workDir, isProtectedData).catch(() => undefined)
    // An inferred check is optional evidence, not a new requirement to read the file.
    if (measured === tooLarge || (!measured && explicit)) return {
      ...trail, status: 'needs_verification', summary: summary || 'No result was returned.', reported: true,
      gap: [clean(candidate?.gap), measured === tooLarge ? 'Output too large for automatic verification.'
        : 'Could not verify the output against a successful write in this run.'].filter(Boolean).join(' '),
    }
    if (measured) observed = { ...measured, file: clean(measured.file) }
    if (observed && (explicit || conflictsWithWrite(summary, observed))) {
      const { file, bytes, lines, distinct } = observed
      return {
        ...trail, status: failures.length || candidate?.status === 'partial' || clean(candidate?.gap) ? 'partial' : 'completed',
        summary: `${file}: ${bytes} bytes, ${lines} non-empty lines, ${distinct} distinct non-empty lines.`,
        artifacts: file, measured: observed, reported: false,
        ...(clean(candidate?.gap) ? { gap: clean(candidate.gap) } : {}),
      }
    }
  }
  const status = !summary ? 'needs_verification'
    : candidate?.status === 'needs_input' ? 'needs_input'
    : candidate?.status === 'blocked' ? 'blocked'
    : candidate?.status === 'failed' ? 'failed'
    : candidate?.status === 'partial' || failures.length || clean(candidate?.gap) ? 'partial'
    : answerOnly ? 'completed' : 'reported'
  const gap = [job?.summary, clean(candidate?.gap)].filter(Boolean).join(' ')
  const failedNames = [...new Set(failures.map(r => clean(r.name)).filter(Boolean))].join(', ')
  return {
    ...trail, status,
    summary: status === 'partial' && failures.length && !gap
      ? `Not confirmed: ${failedNames || 'a tool'} failed or was denied.`
      : summary || 'No result was returned. Check the execution before continuing.',
    ...(gap ? { gap } : {}),
    ...(observed ? { measured: observed } : {}),
    ...(candidate?.askRouter && status === 'blocked' ? { askRouter: true } : {}),
    ...(clean(candidate?.verification) ? { verification: clean(candidate.verification) } : {}),
    ...(clean(candidate?.artifacts) || observed ? { artifacts: clean(candidate?.artifacts) || observed.file } : {}),
    // A completed turn, even one with successful tools, is not proof of every claim.
    reported: true,
  }
}

export function compactResult(w) {
  const { summary, gap, verification, artifacts, tools, errors, reported } = w.report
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
    summary: short(summary, 420), gap: short(gap, 180), artifacts: short(artifacts, 120),
    worker_check: short(verification, 120), measured: w.report.measured && { ...w.report.measured, file: short(w.report.measured.file, 90) },
    confidence: w.report.confidence, reported, tool_results: tools, tool_errors: errors,
  }
}

export const workerEnvelope = w => JSON.stringify(compactResult(w))
