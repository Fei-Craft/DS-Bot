// Turn-anchored Worker receipt synthesis, objective tool-outcome counting,
// read-only transcript extraction, and UTF-8 byte-bounded Router envelopes.
import { truncateUtf8Bytes } from './handoff-budget.js'
import { stripReasoning, textOf } from './text.js'

export const MAX_SUMMARY_BYTES = 480
export const MAX_ARTIFACT_BYTES = 240
export const MAX_ARTIFACT_ITEMS = 12
export const MAX_VERIFICATION_BYTES = 220
export const MAX_VERIFICATION_ITEMS = 8
export const MAX_OPEN_ISSUE_BYTES = 220
export const MAX_OPEN_ISSUES = 6
export const MAX_QUESTION_BYTES = 360
export const MAX_ENVELOPE_BYTES = 2048

const cleanLine = (value, maxBytes, redact) => {
  if (typeof value !== 'string') return ''
  const raw = stripReasoning(value).replace(/\r\n/g, '\n').trim()
  if (!raw) return ''
  const safe = typeof redact === 'function' ? redact(raw) : raw
  return truncateUtf8Bytes(safe, maxBytes)
}

export function normalizeArtifacts(raw, redact) {
  const out = []
  if (typeof raw === 'string') {
    const detail = cleanLine(raw, MAX_ARTIFACT_BYTES, redact)
    if (detail) out.push({ detail })
    return out
  }
  if (!Array.isArray(raw)) return out
  for (const item of raw.slice(0, MAX_ARTIFACT_ITEMS)) {
    if (typeof item === 'string') {
      const detail = cleanLine(item, MAX_ARTIFACT_BYTES, redact)
      if (detail) out.push({ detail })
    } else if (item && typeof item === 'object') {
      const path = typeof item.path === 'string' ? cleanLine(item.path, 200, redact) : undefined
      const label = typeof item.label === 'string' ? cleanLine(item.label, 80, redact) : undefined
      const detail = cleanLine(item.detail ?? item.summary ?? '', MAX_ARTIFACT_BYTES, redact)
      if (path || label || detail) {
        out.push({
          ...(path ? { path } : {}),
          ...(label ? { label } : {}),
          ...(detail ? { detail } : {}),
        })
      }
    }
  }
  return out
}

export function normalizeStringList(raw, maxItems, maxBytes, redact) {
  if (typeof raw === 'string') {
    const one = cleanLine(raw, maxBytes, redact)
    return one ? [one] : []
  }
  if (!Array.isArray(raw)) return []
  return raw
    .slice(0, maxItems)
    .map(item => cleanLine(String(item ?? ''), maxBytes, redact))
    .filter(Boolean)
}

// Extract only the turn corresponding to this runId so replayed CLI history
// or late turn/end events from an earlier run can never close the active run.
export function workerTurn(events, runId) {
  if (!Array.isArray(events) || !runId) return undefined
  const at = events.findLastIndex(e => e?.type === 'user/message' && e.data?.source?.idempotencyKey === runId)
  if (at < 0) return undefined
  const end = events.findIndex((e, i) => i > at && (e?.type === 'turn/end' || e?.type === 'turn/start'))
  if (end < 0 || events[end]?.type !== 'turn/end') return undefined
  return events.slice(at, end + 1)
}

// Read-only transcript extraction for the Worker inspector (never leaks raw tool outputs or secrets).
export function workerHistory(events, redact) {
  const safe = text => (typeof redact === 'function' ? redact(text) : text)
  const rows = []
  for (const e of events ?? []) {
    if (!e || typeof e !== 'object') continue
    if (e.type === 'user/message' && e.data?.source?.role === 'worker') {
      const text = cleanLine(textOf(e.data?.content), 600, safe)
      if (text) rows.push({ kind: 'request', text, time: e.timestamp ?? e.time })
    } else if (e.type === 'tool/call' && e.data?.name !== 'worker_report' && e.data?.name !== 'worker_ask_router') {
      rows.push({ kind: 'tool', name: safe(String(e.data?.name ?? 'tool')), status: 'call', time: e.timestamp ?? e.time })
    } else if ((e.type === 'tool/result' || e.type === 'tool/ptc-dispatch') && e.surfaceOp !== 'replace' && e.surfaceOp?.op !== 'replace') {
      const msg = e.data?.message
      const name = safe(String(msg?.toolName ?? e.data?.name ?? e.data?.toolName ?? 'tool'))
      if (name === 'worker_report' || name === 'worker_ask_router') continue
      const failed = Boolean(e.data?.error || msg?.isError || e.data?.isError || msg?.ok === false || e.data?.ok === false)
      rows.push({ kind: 'tool', name, status: failed ? 'error' : 'done', time: e.timestamp ?? e.time })
    } else if (e.type === 'assistant/message') {
      const text = cleanLine(textOf(e.data?.message?.content), 600, safe)
      if (text) rows.push({ kind: 'assistant', text, time: e.timestamp ?? e.time })
    }
  }
  return rows
}

// Synthesize an objective, bounded WorkerResult from the real DSH turn events
// and any candidate report submitted via worker_report / worker_ask_router.
export function workerReceipt(turn, candidate, redact, { userStopped = false } = {}) {
  const safe = text => (typeof redact === 'function' ? redact(text) : text)
  const end = turn?.at(-1)?.data?.reason

  const calls = new Map()
  const toolLog = []
  for (const e of turn ?? []) {
    if (e?.type === 'tool/call' || e?.type === 'tool/ptc-dispatch-start') {
      const id = e.data?.subCallId ?? e.data?.callId
      if (id) calls.set(id, e.data)
      continue
    }
    if (!['tool/result', 'tool/ptc-dispatch'].includes(e?.type) || e.surfaceOp === 'replace' || e.surfaceOp?.op === 'replace') continue
    const msg = e.data?.message
    const call = calls.get(e.data?.subCallId ?? msg?.toolCallId ?? msg?.source?.callId ?? e.data?.callId)
    const name = call?.name ?? msg?.toolName ?? e.data?.name ?? e.data?.toolName
    if (name === 'worker_report' || name === 'worker_ask_router') continue
    const ok = !(e.data?.error || msg?.isError || e.data?.isError || msg?.ok === false || e.data?.ok === false)
    toolLog.push({ seq: e.seq, name: safe(String(name ?? 'tool')), ok })
  }
  const failures = toolLog.filter(r => !r.ok)
  const meta = { tools: toolLog.length, errors: failures.length, updatedAt: Date.now() }

  if (end?.kind !== 'completed') {
    if (end?.kind === 'error') {
      const code = cleanLine(String(end.error?.code ?? end.code ?? 'WORKER_TURN_ERROR'), 80, safe) || 'WORKER_TURN_ERROR'
      const msg = cleanLine(String(end.error?.message ?? end.message ?? ''), MAX_SUMMARY_BYTES, safe)
      return {
        ...meta,
        status: 'failed',
        errorCode: code,
        summary: msg || `Worker failed (${code}).`,
        structured: false,
      }
    }
    if (end?.kind === 'aborted' && userStopped) {
      return {
        ...meta,
        status: 'stopped',
        summary: 'Stopped. Earlier changes were not undone.',
        structured: false,
      }
    }
    return {
      ...meta,
      status: 'needs_verification',
      summary: 'Execution was interrupted before completion. Inspect for partial changes before continuing.',
      structured: false,
    }
  }

  const lastAssistant = turn.findLast(e => e?.type === 'assistant/message')
  const rawFinal = textOf(lastAssistant?.data?.message?.content)
  const cleanedFinal = rawFinal.replace(/```[\s\S]*?```/g, '[code block]').replace(/\s+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  const finalSummary = cleanLine(cleanedFinal, MAX_SUMMARY_BYTES, safe)
  const candidateSummary = cleanLine(candidate?.summary, MAX_SUMMARY_BYTES, safe)
  const summary = candidateSummary || finalSummary
  const structured = Boolean(candidate)

  const artifacts = normalizeArtifacts(candidate?.artifacts, safe)
  const verification = normalizeStringList(candidate?.verification, MAX_VERIFICATION_ITEMS, MAX_VERIFICATION_BYTES, safe)
  const openIssues = normalizeStringList(candidate?.open_issues ?? candidate?.openIssues ?? candidate?.gap, MAX_OPEN_ISSUES, MAX_OPEN_ISSUE_BYTES, safe)
  const question = cleanLine(candidate?.question, MAX_QUESTION_BYTES, safe)
  const options = Array.isArray(candidate?.options)
    ? candidate.options.slice(0, 6).map(item => cleanLine(String(item ?? ''), 80, safe)).filter(Boolean)
    : []

  let status
  if (candidate?.status === 'needs_input') {
    status = 'needs_input'
  } else if (candidate?.status === 'failed') {
    status = 'failed'
  } else if (candidate?.status === 'blocked') {
    status = 'blocked'
  } else if (!summary) {
    status = 'needs_verification'
  } else if (candidate?.status === 'partial' || failures.length > 0 || openIssues.length > 0) {
    status = 'partial'
  } else {
    status = 'completed'
  }

  const failedNames = [...new Set(failures.map(r => r.name).filter(Boolean))].join(', ')
  if (failures.length > 0 && openIssues.length === 0) {
    openIssues.push(`Tool error(s) observed during execution: ${failedNames || 'unknown tool'}`)
  }

  const truncated = !candidateSummary && Buffer.byteLength(cleanedFinal, 'utf8') > MAX_SUMMARY_BYTES
  return {
    ...meta,
    status,
    summary: summary || 'Worker completed without visible output. Inspect before continuing.',
    ...(artifacts.length > 0 ? { artifacts } : {}),
    ...(verification.length > 0 ? { verification } : {}),
    ...(openIssues.length > 0 ? { openIssues } : {}),
    ...(question ? { question } : {}),
    ...(options.length > 0 ? { options } : {}),
    structured,
    ...(truncated ? { truncated: true } : {}),
  }
}

// Per-field independently UTF-8 byte-bounded envelope so a long summary never
// crowds out a pending question, tool error, or open issue.
export function formatWorkerEnvelope(worker) {
  const report = worker?.report ?? {}
  const bound = (text, maxBytes) => (text ? truncateUtf8Bytes(String(text), maxBytes) : '')
  const lines = [
    `[Worker ${worker.id} · ${bound(worker.title, 120)} · ${worker.status}${worker.revision > 1 ? ` · rev ${worker.revision}` : ''}]`,
    `Executor: ${worker.model} (${worker.engine === 'local_cli' ? 'local CLI' : 'DSH'})${worker.profileId ? ` [profile:${worker.profileId}]` : ''}${Number.isFinite(report.tools) ? ` · tools=${report.tools}, errors=${report.errors ?? 0}` : ''}`,
  ]
  if (report.summary) lines.push(`Summary: ${bound(report.summary, 480)}`)
  if (Array.isArray(report.artifacts) && report.artifacts.length > 0) {
    const items = report.artifacts.slice(0, 6).map((art) => {
      const head = art.path || art.label || ''
      return bound(`${head}${head && art.detail ? ': ' : ''}${art.detail ?? ''}`.trim(), 120)
    })
    lines.push(`Artifacts: ${items.join(' ; ')}`)
  }
  if (Array.isArray(report.verification) && report.verification.length > 0) {
    lines.push(`Verification: ${bound(report.verification.slice(0, 4).join(' ; '), 280)}`)
  }
  if (Array.isArray(report.openIssues) && report.openIssues.length > 0) {
    lines.push(`Open issues: ${bound(report.openIssues.slice(0, 3).join(' ; '), 280)}`)
  }
  const question = worker.pendingQuestion?.question || report.question
  if (question) {
    lines.push(`Needs input: ${bound(question, MAX_QUESTION_BYTES)}`)
    const opts = worker.pendingQuestion?.options ?? report.options
    if (Array.isArray(opts) && opts.length > 0) {
      lines.push(`Options: ${bound(opts.join(' | '), 180)}`)
    }
  }
  if (worker.error?.message && !report.summary?.includes(worker.error.message)) {
    lines.push(`Error (${worker.error.code || 'ERROR'}): ${bound(worker.error.message, 200)}`)
  }
  if (report.truncated) {
    lines.push(`Note: Full log archived; call worker_inspect(worker_id="${worker.id}") for details.`)
  }
  return truncateUtf8Bytes(lines.join('\n'), MAX_ENVELOPE_BYTES)
}
