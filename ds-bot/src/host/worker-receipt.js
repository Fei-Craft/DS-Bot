import { stripReasoning, textOf } from './text.js'

// Keep the large transcript in DSH. Only an explicit inspection reads it.
// Never hand tool arguments, raw tool output or reasoning to the Router.
export function workerHistory(events, redact) {
  const lines = []
  for (const e of events) {
    if (e.type === 'user/message' && e.data?.source?.role === 'worker') {
      lines.push({ role: 'request', text: redact(textOf(e.data.content)) })
    } else if (e.type === 'tool/call' && e.data?.name !== 'worker_report') {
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
  const at = events.findLastIndex(e => e.type === 'user/message' && e.data?.source?.idempotencyKey === runId)
  if (at < 0) return undefined
  const end = events.findIndex((e, i) => i > at && (e.type === 'turn/end' || e.type === 'turn/start'))
  if (end < 0 || events[end].type !== 'turn/end') return undefined
  return events.slice(at, end + 1)
}

export function workerReceipt(turn, candidate, redact) {
  const end = turn.at(-1)?.data?.reason
  const clean = value => typeof value === 'string' ? redact(stripReasoning(value)).trim() : ''
  if (end?.kind !== 'completed') {
    if (end?.kind === 'error') return { status: 'failed', summary: clean(end.error?.code) || 'Worker failed' }
    return { status: 'needs_verification', summary: 'Execution interrupted. Check for partial changes before continuing.' }
  }
  const final = clean(textOf(turn.findLast(e => e.type === 'assistant/message')?.data?.message?.content))
  const summary = clean(candidate?.summary) || final
  const calls = new Map(turn.filter(e => e.type === 'tool/call').map(e => [e.data.callId, e.data.name]))
  const results = []
  for (const e of turn) {
    if (e.type !== 'tool/result' || e.surfaceOp === 'replace' || e.surfaceOp?.op === 'replace') continue
    const msg = e.data?.message
    const name = calls.get(msg?.toolCallId ?? msg?.source?.callId ?? e.data?.callId) ?? msg?.toolName
    if (name === 'worker_report') continue
    results.push({ seq: e.seq, name, ok: !(e.data?.error || msg?.isError || e.data?.isError || msg?.ok === false) })
  }
  const failures = results.filter(r => !r.ok)
  const status = !summary ? 'needs_verification'
    : candidate?.status === 'needs_input' ? 'needs_input'
    : candidate?.status === 'failed' ? 'failed'
    : candidate?.status === 'partial' || failures.length ? 'partial'
    : 'completed'
  return {
    status,
    summary: summary || 'No result was returned. Check the execution before continuing.',
    ...(clean(candidate?.gap) ? { gap: clean(candidate.gap) } : {}),
    ...(clean(candidate?.verification) ? { verification: clean(candidate.verification) } : {}),
    ...(clean(candidate?.artifacts) ? { artifacts: clean(candidate.artifacts) } : {}),
    tools: results.length,
    errors: failures.length,
    evidence: results,
    // A completed turn, even one with successful tools, is not proof of every claim.
    reported: true,
  }
}

export function workerEnvelope(w) {
  const { summary, gap, verification, artifacts, tools, errors, reported } = w.report
  // The full receipt stays accessible through worker_inspect. Keep each field
  // independently so a long summary cannot crowd out a failure or an open issue.
  const short = text => text && (text.length > 360 ? `${text.slice(0, 360)}... [worker_inspect]` : text)
  return JSON.stringify({
    worker_id: w.id, title: short(w.title), revision: w.revision, status: w.status,
    summary: short(summary), gap: short(gap), artifacts: short(artifacts),
    worker_check: short(verification), reported, tool_results: tools, tool_errors: errors,
  })
}
