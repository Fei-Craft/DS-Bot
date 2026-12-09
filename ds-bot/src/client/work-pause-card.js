import { createElement as h, useId, useRef, useState } from 'react'
import { t } from './i18n.js'
import { ViewCard } from './ui/card.js'

// -------------------------------------------------------------------------
// Paused Bot-to-Bot work card: shown above the composer (and inside the Bot
// exchange dialog) when a delegation or ask_back hit a loop checkpoint.
// Nothing is dropped: Continue runs the held call verbatim; Cancel closes it.

const EMPTY = []

const DELIVERY_INTERRUPTED_REASONS = new Set([
  'interrupted_delivery',
  'yielded_before_restart',
  'claimed_before_restart',
  'yielded_after_restart',
  'delivery_adoption_failed',
  'delivery_state_ambiguous',
  'delivery_attempt_unpersisted',
  'parked_delivery_missing_from_inbox',
  'queued_delivery_adopt_failed',
])

function resolveParty(id, fallback, roster) {
  if (!id && !fallback) return null
  return roster?.byId?.[id]?.name ?? fallback ?? t('a Bot')
}

export function pauseTitleFor(work, roster) {
  const fromName = resolveParty(work.from, work.fromName, roster)
  const toName = resolveParty(work.to, work.toName, roster)
  if (work.kind === 'ask_back' && fromName) {
    return t('Paused question from {from} to {to}', { from: toName ?? t('a Bot'), to: fromName })
  }
  if (fromName) {
    return t('Paused delegation from {from} to {to}', { from: fromName, to: toName ?? t('a Bot') })
  }
  if (toName) {
    return t('Paused task for {to}', { to: toName })
  }
  return t('Paused task')
}

export function pauseMetaFor(work, roster) {
  const fromName = resolveParty(work.from, work.fromName, roster)
  const toName = resolveParty(work.to, work.toName, roster)
  if (fromName) return `${fromName} → ${toName ?? t('a Bot')}`
  return toName ?? ''
}

export function pauseReasonFor(work) {
  const code = work.code ?? work.detail?.code
  const timeoutMs = work.timeoutMs ?? work.detail?.timeoutMs
  if (DELIVERY_INTERRUPTED_REASONS.has(work.reason)) {
    return t('Delivery was interrupted; status unclear')
  }
  switch (work.reason) {
    case 'idle_loop':
      return t('Went back and forth without running work tools')
    case 'ask_back_limit':
      return t('Asked back {count} times without resolving', { count: work.rounds ?? 2 })
    case 'rework_limit':
      return t('Repeated {count} consecutive hand-offs since your last message', { count: work.bounces ?? 4 })
    case 'no_progress':
      return typeof work.bounces === 'number' && work.bounces > 0
        ? t('Repeated {count} times without progress', { count: work.bounces })
        : t('Repeated without progress')
    case 'delivery_status_unreadable':
      if (code === 'coordination/dispatch-timeout') {
        return typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
          ? t('Timed out checking task status ({seconds}s)', { seconds: Math.max(1, Math.round(timeoutMs / 1000)) })
          : t('Timed out checking task status')
      }
      return t('Could not read task status')
    case 'session_log_corrupt':
      return t('Session log looks damaged')
    case 'delivery_history_truncated':
      return t('History too long to confirm whether delivery ran')
    case 'interrupted_tools':
      return t('Tool call was interrupted')
    case 'interrupted_turn':
      return t('Reply was interrupted')
    case 'repeated_restart_interruption':
      return t('Interrupted by repeated restarts')
    case 'linked_task_needs_verification':
      return t('Linked task needs confirmation')
    default:
      return t('Paused for your decision')
  }
}

export function WorkPauseCard({ work, roster, actions, inline = false, showViewChat = false }) {
  const [closed, setClosed] = useState(false)
  const busyRef = useRef(false)
  const titleId = useId()
  const refTag = work.ref ? `#${work.ref}` : ''
  const rawDetail = work.kind === 'ask_back' ? (work.question || work.goal) : work.goal
  const detail = typeof rawDetail === 'string' ? rawDetail.trim() : ''

  const run = (fn) => {
    if (busyRef.current) return
    busyRef.current = true
    setClosed(true)
    void Promise.resolve().then(fn).catch((error) => {
      setClosed(false)
      actions.reportError?.(error, 'work-pause')
    }).finally(() => { busyRef.current = false })
  }

  return h(ViewCard, {
    mode: inline ? 'inline' : 'dock',
    className: 'bt-work-pause',
    titleId,
    hidden: closed,
    title: [refTag ? h('span', { key: 'ref', className: 'bt-tag', style: { marginRight: '6px' } }, refTag) : null, pauseTitleFor(work, roster)],
    detail: pauseReasonFor(work),
    headMeta: detail ? h('div', { className: 'bt-work-pause-goal' }, detail) : null,
    buttons: [
      { key: 'cancel', label: t('Cancel'), variant: 'secondary', onClick: () => run(() => actions.cancelWork?.(work.id)) },
      showViewChat && work.from && work.to
        ? { key: 'view', label: t('View chat'), variant: 'secondary', onClick: () => actions.openExchange?.(work.from, work.to) }
        : null,
      { key: 'resume', label: t('Continue'), variant: 'primary', onClick: () => run(() => actions.resumeWork?.(work.id)) },
    ],
  })
}

// Mounted in conversation.input.dock: surfaces paused works involving the open Bot.
export function WorkPauseDock({ sessionId, useRoster, useWork, actions }) {
  const roster = useRoster(value => value)
  const paused = useWork(state => state.paused ?? EMPTY)
  const bot = roster.byId[sessionId]
  if (!bot || paused.length === 0) return null
  const own = paused.filter(item => item.from === bot.id || item.to === bot.id)
  if (own.length === 0) return null
  const className = own.length > 1 ? 'bt-work-pause-dock bt-work-pause-dock-scroll' : 'bt-work-pause-dock'
  return h('div', { className }, own.map(item => h(WorkPauseCard, {
    key: item.id,
    work: item,
    roster,
    actions,
    inline: false,
    showViewChat: true,
  })))
}
