// Conversation event renderer for `role: 'event'` turns in both DSH and Desktop transcripts.
// Uses the canonical settled `DeepView` card (title, detail, meta, badge, expandable body)
// and clearly separates internal events from untrusted external sources.
import { createElement as h, Fragment, useState } from 'react'
import { ShieldIcon } from './icons.js'
import { DeepView, DeepViewActions, DeepViewCode } from './ui/deep-view.js'
import { t } from './i18n.js'
import { clockLabel, contentText, messageClock } from './text.js'
import { isExternalEventTrust, kindLabel, WatchIcon } from './events-format.js'

const EVENT_FRAME_LINE_RE = /^\[(?:(?:External|Internal)\s+)?Event\b[^\]]*\]$|^\[Trust boundary:[^\]]*\]$|^\[Speculative mode:[^\]]*\]$/i
const EXTERNAL_FRAME_RE = /^\[External\s+Event\b|^\[Trust boundary:(?!\s*internal\b)/i
const INTERNAL_FRAME_RE = /^\[Internal\s+Event\b|^\[Trust boundary:\s*internal\b/i

function parseEnvelopeText(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return { title: '', summary: '', lines: [], body: '', hasStructuredHeader: false, frameTrust: undefined }
  const rawLines = text.split(/\r?\n/)
  let idx = 0
  let hasStructuredHeader = false
  let frameTrust
  const inspectFrameTrust = (line) => {
    if (EXTERNAL_FRAME_RE.test(line)) frameTrust = 'external_untrusted'
    else if (frameTrust !== 'external_untrusted' && INTERNAL_FRAME_RE.test(line)) frameTrust = 'internal'
  }
  while (idx < rawLines.length) {
    const trimmed = rawLines[idx].trim()
    if (trimmed === '') { idx += 1; continue }
    if (EVENT_FRAME_LINE_RE.test(trimmed)) {
      inspectFrameTrust(trimmed)
      hasStructuredHeader = true
      idx += 1
      continue
    }
    const inlineFrame = /^\[(?:(?:External|Internal)\s+)?Event[^\]]*\]\s+(.+)$/i.exec(trimmed)
    if (inlineFrame) {
      inspectFrameTrust(trimmed)
      rawLines[idx] = inlineFrame[1]
      hasStructuredHeader = true
    }
    break
  }
  let parsedTitle = ''
  let parsedSummary = ''
  while (idx < rawLines.length) {
    const trimmed = rawLines[idx].trim()
    if (trimmed === '') { idx += 1; continue }
    const titleMatch = /^Title:\s*(.+)$/i.exec(trimmed)
    if (titleMatch && !parsedTitle) {
      parsedTitle = titleMatch[1].trim()
      hasStructuredHeader = true
      idx += 1
      continue
    }
    const summaryMatch = /^Summary:\s*(.+)$/i.exec(trimmed)
    if (summaryMatch && !parsedSummary) {
      parsedSummary = summaryMatch[1].trim()
      hasStructuredHeader = true
      idx += 1
      continue
    }
    break
  }
  const body = rawLines.slice(idx).join('\n').trim()
  const lines = body ? body.split(/\r?\n/).map(l => l.trim()).filter(Boolean) : []
  return { title: parsedTitle, summary: parsedSummary, lines, body, hasStructuredHeader, frameTrust }
}

export function parseEventTrigger(source = {}, content = null) {
  const rawSrc = source && typeof source === 'object' ? source : {}
  const nestedTrigger = rawSrc.source && typeof rawSrc.source === 'object'
    && (rawSrc.source.role === 'event' || rawSrc.source.kind === 'bot' || rawSrc.source.kind === 'event')
    ? rawSrc.source
    : null
  const src = nestedTrigger
    ? { ...rawSrc, ...nestedTrigger, source: nestedTrigger.source }
    : rawSrc
  const env = (src.event && typeof src.event === 'object' ? src.event : null)
    ?? (src.envelope && typeof src.envelope === 'object' ? src.envelope : null)
    ?? {}
  const rawText = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? contentText(content)
      : (typeof src.text === 'string' ? src.text : '')
  const parsed = parseEnvelopeText(rawText)

  const sourceKind = String(env.source?.kind ?? src.source?.kind ?? src.sourceKind ?? src.watchKind ?? '').trim()
  const sourceName = String(env.source?.name ?? src.source?.name ?? src.sourceName ?? src.watchName ?? '').trim()
  const actor = String(env.source?.actor ?? src.source?.actor ?? src.actor ?? '').trim()
  const rawTrust = env.trust ?? src.trust
  const actorTrusted = env.source?.actorTrusted ?? src.source?.actorTrusted ?? src.actorTrusted
  const isExternal = isExternalEventTrust({ trust: rawTrust, actorTrusted, sourceKind })
    || parsed.frameTrust === 'external_untrusted'

  const explicitTitle = String(env.title ?? src.title ?? '').trim()
  const explicitSummary = String(env.summary ?? src.summary ?? '').trim()
  const title = explicitTitle || parsed.title || explicitSummary || parsed.summary || parsed.lines[0] || t('Event')
  const fallbackSummary = parsed.summary || (parsed.lines.length > 1 ? parsed.lines[1] : '')
  const summary = explicitSummary || (fallbackSummary !== title ? fallbackSummary : '')
  const rawBody = env.body ?? src.body
  const body = rawBody !== undefined && rawBody !== null && String(rawBody).trim() !== ''
    ? (typeof rawBody === 'string' ? rawBody.trim() : JSON.stringify(rawBody, null, 2))
    : (parsed.hasStructuredHeader ? parsed.body : (parsed.lines.length > 1 ? parsed.body : ''))

  return {
    id: String(env.id ?? src.eventId ?? '').trim(),
    watchId: String(env.watchId ?? src.watchId ?? '').trim(),
    eventType: String(env.eventType ?? src.eventType ?? '').trim(),
    sourceKind,
    sourceName,
    actor,
    trust: isExternal ? 'external_untrusted' : 'internal',
    title,
    summary: summary === title ? '' : summary,
    body: body === title || body === summary ? '' : body,
  }
}

export function EventMessageRow({ event: rawEvent, source, content, time, actions }) {
  const [open, setOpen] = useState(false)
  const event = rawEvent && typeof rawEvent === 'object'
    ? rawEvent
    : (source && typeof source === 'object' ? parseEventTrigger(source, content) : null)
  if (!event || typeof event !== 'object') return null
  const isExternal = isExternalEventTrust(event)
  const trust = isExternal ? 'external_untrusted' : 'internal'
  const sourceName = event.sourceName || (event.sourceKind ? kindLabel(event.sourceKind) : '')
  const metaRows = [
    event.eventType ? [t('Event'), event.eventType] : null,
    event.actor ? [t('Actor'), event.actor] : null,
    event.watchId ? [t('Watch'), event.watchId] : null,
  ].filter(Boolean)
  const hasDetail = Boolean(event.body) || metaRows.length > 0 || isExternal
  const canOpenSettings = typeof actions?.openSettings === 'function'
  const detail = event.summary || sourceName
    ? h('span', { className: 'bt-ev-msg-sub' },
        sourceName ? h('span', { className: 'bt-ev-msg-src' }, sourceName) : null,
        sourceName && event.summary ? h('span', { className: 'bt-ev-msg-sep', 'aria-hidden': true }, ' · ') : null,
        event.summary ? h('span', { className: 'bt-ev-msg-sum' }, event.summary) : null)
    : null

  return h('div', { className: 'bt-q-inline bt-ev-msg-inline' },
    h(DeepView, {
      settled: true,
      className: 'bt-ev-msg',
      role: 'group',
      ariaLabel: event.title,
      icon: h(isExternal ? ShieldIcon : WatchIcon),
      title: event.title,
      detail,
      headMeta: Number.isFinite(time)
        ? h('span', {
            className: 'bt-ev-msg-time',
            title: clockLabel(time),
          }, messageClock(time))
        : null,
      badge: h('span', {
        className: 'bt-q-badge bt-ev-msg-badge',
        'data-trust': trust,
        'data-tone': isExternal ? 'warn' : undefined,
      }, isExternal ? t('External source') : t('Internal event')),
      expandable: hasDetail,
      open,
      onToggle: hasDetail ? () => setOpen(value => !value) : null,
      showBody: open,
      dataAttrs: { 'data-event-msg': '', 'data-trust': trust },
    },
    isExternal
      ? h('div', { className: 'bt-ev-msg-warn' }, h(ShieldIcon), t('Untrusted external content'))
      : null,
    metaRows.length > 0
      ? h('dl', { className: 'bt-ev-msg-kv' },
          metaRows.map(([k, v]) => h(Fragment, { key: k }, h('dt', null, k), h('dd', null, v))))
      : null,
    event.body ? h(DeepViewCode, { label: null, text: event.body, foldLines: 10, foldChars: 900, copyable: true }) : null,
    canOpenSettings
      ? h(DeepViewActions, {
          className: 'bt-ev-msg-foot',
          actions: [{
            key: 'watches',
            label: t('Open Watches'),
            variant: 'secondary',
            onClick: () => actions.openSettings('events'),
          }],
        })
      : null))
}
