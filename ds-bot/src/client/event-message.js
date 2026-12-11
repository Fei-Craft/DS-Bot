// Conversation event row renderer for `role: 'event'` turns in both DSH and Desktop transcripts.
// Uses the native `.bt-event` transcript vocabulary (never a user bubble or bespoke `.bt-q` card)
// and clearly separates internal events from untrusted external sources.
import { createElement as h } from 'react'
import { ChevronRightIcon, ShieldIcon } from './icons.js'
import { t } from './i18n.js'
import { clockLabel, contentText, messageClock } from './text.js'
import { kindLabel, WatchIcon } from './events-format.js'

const EXTERNAL_SOURCE_KINDS = new Set(['github', 'http', 'mail', 'push'])

function cleanRawText(raw) {
  const text = String(raw ?? '').trim()
  if (text === '') return ''
  return text.replace(/^\[Event[^\]]*\]\s*/i, '').trim()
}

export function parseEventTrigger(source = {}, content = null) {
  const src = source && typeof source === 'object' ? source : {}
  const env = (src.event && typeof src.event === 'object' ? src.event : null)
    ?? (src.envelope && typeof src.envelope === 'object' ? src.envelope : null)
    ?? {}
  const rawText = typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? contentText(content)
      : (typeof src.text === 'string' ? src.text : '')
  const cleaned = cleanRawText(rawText)
  const lines = cleaned ? cleaned.split('\n').map(l => l.trim()).filter(Boolean) : []

  const sourceKind = String(env.source?.kind ?? src.source?.kind ?? src.sourceKind ?? src.watchKind ?? '').trim()
  const sourceName = String(env.source?.name ?? src.source?.name ?? src.sourceName ?? src.watchName ?? '').trim()
  const actor = String(env.source?.actor ?? src.source?.actor ?? src.actor ?? '').trim()
  const rawTrust = env.trust ?? src.trust
  const actorTrusted = env.source?.actorTrusted ?? src.source?.actorTrusted ?? src.actorTrusted
  const isExternal = rawTrust === 'external_untrusted'
    || actorTrusted === false
    || (rawTrust !== 'internal' && EXTERNAL_SOURCE_KINDS.has(sourceKind))

  const title = String(env.title ?? src.title ?? lines[0] ?? t('Event')).trim() || t('Event')
  const explicitSummary = String(env.summary ?? src.summary ?? '').trim()
  const fallbackSummary = lines.length > 1 ? lines[1] : ''
  const summary = explicitSummary || (fallbackSummary !== title ? fallbackSummary : '')
  const rawBody = env.body ?? src.body
  const body = rawBody !== undefined && rawBody !== null && String(rawBody).trim() !== ''
    ? (typeof rawBody === 'string' ? rawBody.trim() : JSON.stringify(rawBody, null, 2))
    : (lines.length > 1 ? cleaned : '')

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
  const event = rawEvent && typeof rawEvent === 'object'
    ? rawEvent
    : (source && typeof source === 'object' ? parseEventTrigger(source, content) : null)
  if (!event || typeof event !== 'object') return null
  const isExternal = event.trust === 'external_untrusted'
  const trust = isExternal ? 'external_untrusted' : 'internal'
  const sourceText = [
    event.sourceKind ? kindLabel(event.sourceKind) : '',
    event.sourceName || '',
  ].filter(Boolean).join(' · ')
  const metaParts = [
    event.eventType,
    event.actor ? `${t('Actor')}: ${event.actor}` : '',
    event.watchId ? `${t('Watch')}: ${event.watchId}` : '',
  ].filter(Boolean)
  const hasDetail = Boolean(event.body) || metaParts.length > 0 || isExternal
  const hasTime = Number.isFinite(time)

  const head = h('span', { className: 'bt-ev-msg-head' },
    h('span', { className: 'bt-ev-msg-top' },
      h('span', { className: 'bt-ev-trust', 'data-trust': trust },
        isExternal ? h(ShieldIcon) : h(WatchIcon),
        isExternal ? t('External source') : t('Internal event')),
      sourceText ? h('span', { className: 'bt-ev-msg-source' }, sourceText) : null,
      h('span', { className: 'bt-ev-msg-title' }, event.title),
      hasTime ? h('span', { className: 'bt-ev-msg-time', title: clockLabel(time) }, messageClock(time)) : null,
      hasDetail ? h('span', { className: 'bt-ev-msg-chev', 'aria-hidden': true }, h(ChevronRightIcon)) : null),
    event.summary ? h('span', { className: 'bt-ev-msg-summary' }, event.summary) : null)

  if (!hasDetail) {
    return h('div', {
      className: 'bt-event bt-ev-msg',
      'data-event-msg': '',
      'data-trust': trust,
    }, head)
  }

  return h('details', {
    className: 'bt-event bt-ev-msg',
    'data-event-msg': '',
    'data-trust': trust,
  },
  h('summary', { className: 'bt-ev-msg-trigger' }, head),
  h('div', { className: 'bt-ev-msg-detail' },
    isExternal
      ? h('div', { className: 'bt-ev-msg-warn' }, h(ShieldIcon), t('Untrusted external content'))
      : null,
    metaParts.length > 0 ? h('div', { className: 'bt-ev-msg-meta' }, metaParts.join(' · ')) : null,
    event.body ? h('pre', { className: 'bt-ev-msg-body' }, event.body) : null,
    typeof actions?.openSettings === 'function'
      ? h('div', { className: 'bt-ev-msg-foot' },
          h('button', {
            type: 'button',
            className: 'bt-ev-msg-link',
            onClick: () => actions.openSettings('events'),
          }, t('Open Watches')))
      : null))
}
