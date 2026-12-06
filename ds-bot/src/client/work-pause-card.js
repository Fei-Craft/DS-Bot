import { createElement as h, useId, useRef, useState } from 'react'
import { hostText, t } from './i18n.js'
import { TURN_PAUSED_PART_SWITCH } from '../shared/failure-recovery.js'
import { ViewCard } from './ui/card.js'

// -------------------------------------------------------------------------
// Paused Bot-to-Bot work card: shown above the composer (and inside the Bot
// exchange dialog) when a delegation or ask_back hit a loop checkpoint.
// Nothing is dropped: Continue runs the held call verbatim; Cancel closes it.

const EMPTY = []

function titleFor(work, fromName, toName) {
  if (work.kind === 'ask_back') {
    return t('Paused question from {from} to {to}', { from: toName, to: fromName })
  }
  return t('Paused delegation from {from} to {to}', { from: fromName, to: toName })
}

function reasonFor(work) {
  switch (work.reason) {
    case 'idle_loop':
      return t('Went back and forth without running work tools')
    case 'ask_back_limit':
      return t('Asked back {count} times without resolving', { count: work.rounds ?? 2 })
    case 'rework_limit':
      return t('Repeated {count} consecutive hand-offs since your last message', { count: work.bounces ?? 4 })
    default:
      return t('Paused for your decision')
  }
}

export function WorkPauseCard({ work, roster, actions, inline = false, showViewChat = false }) {
  const [closed, setClosed] = useState(false)
  const busyRef = useRef(false)
  const titleId = useId()
  const fromName = roster.byId[work.from]?.name ?? work.fromName ?? t('a Bot')
  const toName = roster.byId[work.to]?.name ?? work.toName ?? t('a Bot')
  const refTag = work.ref ? `#${work.ref}` : ''
  const detail = work.kind === 'ask_back' ? (work.question || work.goal) : work.goal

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
    title: [refTag ? h('span', { key: 'ref', className: 'bt-tag', style: { marginRight: '6px' } }, refTag) : null, titleFor(work, fromName, toName)],
    detail: reasonFor(work),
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

// Mounted in conversation.input.dock: surfaces paused Bot-to-Bot works involving the open Bot.
export function WorkPauseDock({ sessionId, useRoster, useWork, actions }) {
  const roster = useRoster(value => value)
  const paused = useWork(state => state.paused ?? EMPTY)
  const bot = roster.byId[sessionId]
  if (!bot || paused.length === 0) return null
  const own = paused.filter(item => item.from === bot.id || item.to === bot.id)
  if (own.length === 0) return null
  return h('div', null, own.map(item => h(WorkPauseCard, {
    key: item.id,
    work: item,
    roster,
    actions,
    inline: false,
    showViewChat: true,
  })))
}

// A create failure can stop before DSH emits a failed-turn row. Read the Bot's
// persisted pause directly so the recovery action survives a reload.
export function PartSwitchPauseDock({ sessionId, useRoster, actions }) {
  const roster = useRoster(value => value)
  const bot = roster.byId?.[sessionId]
  const room = roster.roomsById?.[sessionId]
  const entries = room === undefined
    ? (bot === undefined ? [] : [[bot, sessionId]])
    : (room.members ?? []).flatMap(id => {
        const member = roster.byId?.[id]
        return member === undefined ? [] : (room.parts ?? []).map(partId => [member, partId])
      })
  return entries.map(([owner, partId]) => {
    const failure = owner.failures?.[partId]
    if (failure?.code !== TURN_PAUSED_PART_SWITCH) return null
    return h(PartSwitchPauseCard, { key: `${partId}:${failure.at}`, owner, partId, failure, readOnly: roster.readOnly, actions })
  })
}

function PartSwitchPauseCard({ owner, partId, failure, readOnly, actions }) {
  const [busy, setBusy] = useState(false)
  return h(ViewCard, {
    mode: 'dock',
    title: owner.name,
    detail: hostText(failure.message),
    buttons: readOnly ? [] : [{
      key: 'continue',
      label: t('Continue'),
      variant: 'primary',
      disabled: busy,
      onClick() {
        if (busy) return
        setBusy(true)
        void Promise.resolve().then(() => actions.resume(owner.id, partId))
          .catch(error => actions.reportError?.(error, 'part-switch-pause'))
          .finally(() => setBusy(false))
      },
    }],
  })
}
