// Rarely-rendered transcript rows split out of eager session-chat.js so normal
// cold start only pays for user/assistant rows and loads compaction, trigger, event,
// context-injection, status, and model-retry rows on demand.
import { Component, Fragment, createElement as h, memo, useEffect, useMemo, useRef, useState } from 'react'
import { groupClassicTurnRows, splitClassicTrailingOpenTurn } from './classic-turn-groups.js'
import { call } from '../../../ds-bot/src/client/api.js'
import { ChangesCard } from '../../../ds-bot/src/client/changes-card.js'
import { isAuthLikeFailure } from '../../../ds-bot/src/client/diagnostics.js'
import { SaveFileAction } from '../../../ds-bot/src/client/file-save.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronDownIcon, ChevronRightIcon, FolderIcon, LayersIcon } from '../../../ds-bot/src/client/icons.js'
import { BotMark, RoomAvatar } from '../../../ds-bot/src/client/mark.js'
import { clockLabel, clockTitle, elapsedLabel, messageClock, selfStartLabel } from '../../../ds-bot/src/client/text.js'
import { EventGroup } from '../../../ds-bot/src/client/transcript-grouping.js'
import { FailureCell, failureText } from '../../../ds-bot/src/client/turn-error.js'
import { DeepView, DeepViewFileRows } from '../../../ds-bot/src/client/ui/deep-view.js'
import { Collapse, useScrollFade } from '../../../ds-bot/src/client/ui/popover.js'
import { DeliveredImage } from './delivered-image.js'

const rowKeyAttrs = (rowKey, sessionId) => (
  rowKey
    ? { 'data-bt-row-key': rowKey, ...(sessionId ? { 'data-bt-row-session': sessionId } : {}) }
    : null
)

export const CompactionRow = memo(function CompactionRow({ row, sessionId, rowKey }) {
  const [open, setOpen] = useState(false)
  const hasSummary = typeof row.summary === 'string' && row.summary !== ''
  const label = Number.isInteger(row.shadowedItemCount) && row.shadowedItemCount > 0
    ? t('{count} earlier messages compacted', { count: row.shadowedItemCount })
    : t('Conversation compacted')
  return h('div', { className: 'dsb-compaction', role: 'separator', 'data-open': open || undefined, ...rowKeyAttrs(rowKey, sessionId) },
    h('div', { className: 'dsb-compaction-bar' },
      hasSummary
        ? h('button', {
          type: 'button',
          className: 'dsb-compaction-pill',
          'aria-expanded': open,
          onClick: () => setOpen(value => !value),
        },
        h('span', null, label),
        h('span', { className: 'dsb-compaction-chev', 'aria-hidden': true }, h(ChevronRightIcon)))
        : h('span', { className: 'dsb-compaction-pill', 'data-static': '' }, label)),
    hasSummary
      ? h(Collapse, { open },
          open ? h(DeepView, { settled: true, className: 'dsb-compaction-summary', ariaLabel: label },
            h('div', { className: 'dsb-compaction-summary-text' }, row.summary)) : null)
      : null)
})

export const SessionEventRow = memo(function SessionEventRow({ row, selfId, sessionId, roster, actions, classic = false, rowKey }) {
  const rowAttr = rowKeyAttrs(rowKey, sessionId)
  switch (row.eventKind) {
    case 'update': return h('div', { className: 'bt-event', ...rowAttr }, t('Profile updated'))
    case 'resume': return h('div', { className: 'bt-event', ...rowAttr }, t('Picked up its work after a restart'))
    case 'retry': return h('div', { className: 'bt-event', ...rowAttr }, t('Asked to make the tool call it wrote as text'))
    case 'continue': return h('div', { className: 'bt-event', ...rowAttr }, t('Went on after the failed turn'))
    case 'own-time':
    case 'come-back': return h('div', { className: 'bt-event', ...rowAttr }, selfStartLabel(row.eventKind, row.text))
    case 'schedule': {
      const label = row.text ? t('Scheduled task: {text}', { text: row.text }) : t('Routine started')
      const body = typeof row.fullText === 'string' ? row.fullText.trim() : ''
      if (!classic || body === '') return h('div', { className: 'bt-event', ...rowAttr }, label)
      return h('details', { className: 'dsb-trigger-row dsb-schedule-trigger', 'data-turn-trigger': 'schedule', ...rowAttr },
        h('summary', { className: 'dsb-trigger-head' },
          h('span', { className: 'dsb-trigger-title' }, label),
          Number.isFinite(row.time) ? h('span', { className: 'dsb-trigger-time', title: clockTitle(row.time) }, messageClock(row.time)) : null,
          h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
        h('div', { className: 'dsb-trigger-body' }, body))
    }
    case 'report': {
      const room = roster.roomsById?.[row.roomId]
      return h('div', { className: 'bt-event', ...rowAttr },
        h('span', null, t('Replies from')),
        room ? h('button', { type: 'button', onClick: () => actions.openSession(room.id) }, h(RoomAvatar, { room, roster, size: 16 }), room.name) : h('span', null, t('a group chat')))
    }
    case 'request':
    case 'reply':
    case 'stopped':
    case 'cancelled':
    case 'note':
    case 'ask_back':
    case 'answer': {
      const sender = roster.byId?.[row.botId] ?? { id: row.botId, name: row.name ?? t('a Bot'), color: 'gray' }
      const prefix = {
        stopped: t('Stopped by'),
        cancelled: t('Cancelled by'),
        note: t('Note from'),
        ask_back: t('Question from'),
        answer: t('Answer from'),
        reply: t('Reply from'),
      }[row.eventKind] ?? t('Message from')
      return h('div', { className: 'bt-event', ...rowAttr },
        h('button', { type: 'button', className: 'bt-event-whole', title: sender.name, onClick: () => { if (selfId && sender.id) actions.openExchange(selfId, sender.id) } },
          h('span', null, prefix), h(BotMark, { bot: sender, size: 16 }), h('span', { className: 'bt-event-name' }, sender.name)))
    }
    default: return null
  }
})

export const SessionEventGroupRow = memo(function SessionEventGroupRow({ groupKey, rowKey, items, roster, sessionId, actions, align = 'start', children }) {
  return h(EventGroup, { groupKey, items, roster, sessionId, actions, align, dataAttrs: rowKeyAttrs(rowKey, sessionId) }, children)
})

function triggerTitle(row) {
  switch (row.triggerKind) {
    case 'continue': return t('Continued')
    case 'goal': return t('Goal update')
    case 'github': return t('GitHub event')
    case 'webhook': return t('Webhook event')
    case 'job': return t('Background job update')
    case 'plugin': return t('Plugin trigger')
    case 'team': return t('Team message')
    case 'agent': return t('Agent message')
    case 'subagent': {
      switch (row.stopReason) {
        case 'completed': return t('Subagent completed')
        case 'aborted': return t('Subagent stopped')
        case 'error': return t('Subagent failed')
        case 'max-tokens': return t('Subagent reached output limit')
        case 'refusal': return t('Subagent refused')
        default: return t('Subagent finished')
      }
    }
    default: return t('Triggered turn')
  }
}

export const TurnTriggerRow = memo(function TurnTriggerRow({ row, sessionId, rowKey }) {
  const title = triggerTitle(row)
  const rowAttr = rowKeyAttrs(rowKey, sessionId)
  if (row.compact) {
    return h('div', { className: 'dsb-trigger-compact', 'data-turn-trigger': row.triggerKind, role: 'status', ...rowAttr }, title)
  }
  const body = typeof row.text === 'string' ? row.text.trim() : ''
  const hasTime = Number.isFinite(row.time)
  return h('details', { className: 'dsb-trigger-row', 'data-turn-trigger': row.triggerKind, ...rowAttr },
    h('summary', { className: 'dsb-trigger-head' },
      h('span', { className: 'dsb-trigger-title' }, title),
      hasTime ? h('span', { className: 'dsb-trigger-time', title: clockTitle(row.time) }, messageClock(row.time)) : null,
      h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
    body !== '' ? h('div', { className: 'dsb-trigger-body' }, body) : null)
})

export const ContextInjectionRow = memo(function ContextInjectionRow({ row, sessionId, rowKey }) {
  const role = row.producer?.role === 'recall' ? 'recall' : 'inject'
  const label = row.producer?.label || row.source?.kind || ''
  const title = role === 'recall' ? t('Recalled context') : t('Injected context')
  const body = typeof row.text === 'string' ? row.text.trim() : ''
  return h('details', { className: 'dsb-ctx-row', 'data-context-role': role, 'data-context-source': label || undefined, ...rowKeyAttrs(rowKey, sessionId) },
    h('summary', { className: 'dsb-ctx-head' },
      h('span', { className: 'dsb-ctx-lead', 'aria-hidden': true },
        h('span', { className: 'dsb-ctx-ico' }, h(LayersIcon)),
        h('span', { className: 'dsb-trigger-chev' }, h(ChevronRightIcon))),
      h('span', { className: 'dsb-ctx-title' }, title),
      label ? h('span', { className: 'dsb-ctx-sep', 'aria-hidden': true }) : null,
      label ? h('span', { className: 'dsb-ctx-source' }, label) : null),
    body !== '' ? h('div', { className: 'dsb-ctx-body' }, body) : null)
})

export const TurnStatusRow = memo(function TurnStatusRow({ row, sessionId, rowKey }) {
  const rowAttr = rowKeyAttrs(rowKey, sessionId)
  if (row.statusKind === 'max-tokens') {
    return h('div', { className: 'dsb-turn-status is-warn', 'data-turn-status': 'max-tokens', role: 'status', ...rowAttr },
      h('span', { className: 'dsb-turn-status-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-turn-status-text' }, t('Output token limit reached — send "continue" to resume')))
  }
  if (row.statusKind === 'aborted') {
    return h('div', { className: 'dsb-turn-status is-stopped', 'data-turn-status': 'aborted', role: 'status', ...rowAttr },
      h('span', { className: 'dsb-turn-status-dot', 'aria-hidden': true }),
      h('span', { className: 'dsb-turn-status-text' }, t('Stopped')))
  }
  return null
})

function retrySeconds(ms) {
  return Math.max(1, Math.ceil(Math.max(0, ms) / 1000))
}

function sanitizedRetryFailure(failure) {
  if (!failure || typeof failure !== 'object') return typeof failure === 'string' ? failure : ''
  if (failure.code === 'AUTH') return t('Authentication failed')
  return failure.message || failure.code || ''
}

export const ModelRetryRow = memo(function ModelRetryRow({ row, sessionId, rowKey }) {
  const current = row.current ?? row.attempts?.[row.attempts.length - 1]
  const delayMs = Number.isFinite(current?.delayMs) ? Math.max(0, current.delayMs) : 0
  const active = current?.retryState === 'scheduled'
  const deadline = useMemo(
    () => (Number.isFinite(current?.nextAt) ? current.nextAt : Date.now() + delayMs),
    [current?.nextAt, delayMs, current?.seq],
  )
  const [remainingSeconds, setRemainingSeconds] = useState(() => retrySeconds(deadline - Date.now()))

  useEffect(() => {
    setRemainingSeconds(retrySeconds(deadline - Date.now()))
    if (!active) return undefined
    let timer = 0
    const doc = typeof document === 'undefined' ? null : document
    const stop = () => {
      if (timer) {
        clearInterval(timer)
        timer = 0
      }
    }
    const tickCountdown = () => {
      const next = retrySeconds(deadline - Date.now())
      setRemainingSeconds(prev => (prev === next ? prev : next))
      return next
    }
    const start = () => {
      if (timer) return
      if (tickCountdown() <= 1) return
      timer = setInterval(() => {
        if (doc?.hidden === true || tickCountdown() <= 1) stop()
      }, 250)
    }
    const onVisibility = () => {
      if (doc?.hidden === true) {
        stop()
      } else {
        start()
      }
    }
    if (doc?.hidden !== true) start()
    doc?.addEventListener?.('visibilitychange', onVisibility)
    return () => {
      doc?.removeEventListener?.('visibilitychange', onVisibility)
      stop()
    }
  }, [active, deadline])

  if (!current) return null
  const attempt = current.retry ?? 1
  const maxLabel = current.mode === 'normal' && Number.isInteger(current.maxRetries) ? String(current.maxRetries) : '∞'
  const seconds = active ? remainingSeconds : retrySeconds(delayMs)
  const summaryText = active
    ? t('Retrying ({attempt}/{max}) in {seconds}s…', { attempt, max: maxLabel, seconds })
    : current.retryState === 'cancelled'
      ? t('Retry cancelled ({attempt}/{max})', { attempt, max: maxLabel })
      : t('Retried ({attempt}/{max}) after {seconds}s', { attempt, max: maxLabel, seconds })
  const failureDetail = sanitizedRetryFailure(current.failure)

  return h('details', {
    className: 'dsb-retry-row',
    'data-active': active ? '' : undefined,
    'data-retry-state': current.retryState,
    ...rowKeyAttrs(rowKey, sessionId),
  },
  h('summary', { className: 'dsb-retry-summary' },
    h('span', { className: 'dsb-retry-dot', 'aria-hidden': true }),
    h('span', { className: 'dsb-retry-text', role: 'status' }, summaryText),
    h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
  h('div', { className: 'dsb-retry-details' },
    h('div', { className: 'dsb-retry-detail' },
      h('span', { className: 'dsb-retry-label' }, t('Delay')),
      h('span', null, `${Math.round(delayMs)} ms`)),
    failureDetail ? h('div', { className: 'dsb-retry-detail' },
      h('span', { className: 'dsb-retry-label' }, t('Reason')),
      h('span', null, failureDetail)) : null))
})

export const TurnErrorRow = memo(function TurnErrorRow({ row, bot, sessionId, useRoster, useTurnClock, actions, rowKey }) {
  const repeatCount = Number.isInteger(row.repeatCount) && row.repeatCount > 1 ? row.repeatCount : 1
  if (typeof useRoster === 'function' && typeof useTurnClock === 'function') {
    return h(FailureCell, {
      node: { data: { ...row.error, turn: row.turn, ...(repeatCount > 1 ? { repeatCount } : {}) } },
      sessionId,
      useRoster,
      useTurnClock,
      actions,
      dataAttrs: rowKeyAttrs(rowKey, sessionId),
    })
  }
  const code = row.error?.code ?? ''
  const text = failureText(code, { name: bot?.name ?? t('This Bot'), provider: t('The model service'), status: row.error?.status })
  const title = isAuthLikeFailure(code, row.error?.status) ? code : (row.error?.message || code || undefined)
  const repeatLabel = repeatCount > 1 ? t('Repeated {count} times', { count: repeatCount }) : ''
  return h('div', { className: 'bt-fail', 'data-settled': '', role: 'status', title, ...rowKeyAttrs(rowKey, sessionId) },
    h('div', { className: 'bt-fail-head' },
      h('span', { className: 'bt-fail-dot', 'aria-hidden': true }),
      h('span', { className: 'bt-fail-text' }, text),
      repeatCount > 1
        ? h('span', { className: 'bt-fail-count', title: repeatLabel },
            h('span', { 'aria-hidden': true }, `×${repeatCount}`),
            h('span', { className: 'bt-sr' }, repeatLabel))
        : null))
})

const COLLAPSED_DELIVERABLES = 4

const OpenExternalDeliverableIcon = () => h('svg', {
  width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor',
  strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true,
}, h('path', { d: 'M11 4h5v5' }), h('path', { d: 'M16 4l-7 7' }), h('path', { d: 'M15 11.5V15a1.5 1.5 0 0 1-1.5 1.5h-8A1.5 1.5 0 0 1 4 15V6.5A1.5 1.5 0 0 1 5.5 5H9' }))

export const DeliverablesRow = memo(function DeliverablesRow({ row, sessionId, cwd, onOpenFile, onRevealFolder, actions, rowKey }) {
  const files = Array.isArray(row.files) ? row.files : []
  if (files.length === 0) return null

  const openExternal = (filePath) => {
    if (!sessionId || !filePath) return
    void call('workspace-open', {
      sessionId,
      path: filePath,
      action: 'open',
      ...(cwd ? { expectedRoot: cwd } : {}),
    }).catch(() => { actions?.notice?.(t('Could not open this file')) })
  }

  const revealInFolder = (filePath) => {
    if (!filePath) return
    if (sessionId) {
      void call('workspace-open', {
        sessionId,
        path: filePath,
        action: 'reveal',
        ...(cwd ? { expectedRoot: cwd } : {}),
      }).catch(() => {
        if (typeof onRevealFolder === 'function') onRevealFolder(filePath)
        else actions?.notice?.(t('Could not reveal this file'))
      })
      return
    }
    onRevealFolder?.(filePath)
  }

  const items = files.map((file, index) => {
    const fileIndex = Number.isInteger(file.index) ? file.index : index
    const name = String(file.path ?? '').split(/[\\/]/).filter(Boolean).at(-1) || file.path
    const actionUrl = sessionId && Number.isInteger(row.seq)
      ? `present://file?sessionId=${encodeURIComponent(sessionId)}&seq=${row.seq}&index=${fileIndex}`
      : ''
    return {
      key: `${sessionId}:${row.seq}:${fileIndex}:${file.path}`,
      name,
      path: file.path,
      description: file.description || '',
      actionUrl,
      image: Boolean(actionUrl && /\.(?:png|jpe?g|gif|webp)$/i.test(name)),
    }
  })

  const rowActions = (item) => [
    (sessionId || typeof onRevealFolder === 'function')
      ? {
          key: 'reveal',
          dataAction: 'reveal',
          label: t('Reveal in folder'),
          icon: h(FolderIcon),
          onClick: () => revealInFolder(item.path),
        }
      : null,
    sessionId
      ? {
          key: 'open-external',
          dataAction: 'open-external',
          label: t('Open externally'),
          icon: h(OpenExternalDeliverableIcon),
          onClick: () => openExternal(item.path),
        }
      : null,
    item.actionUrl
      ? { key: 'save', render: () => h(SaveFileAction, { actionUrl: item.actionUrl }) }
      : null,
  ]

  return h(DeepViewFileRows, {
    files: items,
    collapseAt: COLLAPSED_DELIVERABLES,
    ariaLabel: t('Delivered files'),
    dataAttrs: rowKeyAttrs(rowKey, sessionId) ?? (sessionId ? { 'data-bt-row-session': sessionId } : null),
    onOpen: typeof onOpenFile === 'function' ? item => onOpenFile(item.path) : null,
    actions: rowActions,
    renderImage: (item, card) => h(DeliveredImage, {
      key: item.key,
      card,
      actionUrl: item.actionUrl,
      name: item.name,
      description: item.description,
    }),
  })
})

const SESSION_CHANGES_CACHE_MAX = 128
const sessionChangesCache = new Map()
const sessionChangesInflight = new Map()

function readCachedSessionChanges(key) {
  if (!sessionChangesCache.has(key)) return undefined
  const value = sessionChangesCache.get(key)
  sessionChangesCache.delete(key)
  sessionChangesCache.set(key, value)
  return value
}

function writeCachedSessionChanges(key, value) {
  if (sessionChangesCache.has(key)) sessionChangesCache.delete(key)
  sessionChangesCache.set(key, value)
  if (sessionChangesCache.size > SESSION_CHANGES_CACHE_MAX) {
    const oldest = sessionChangesCache.keys().next().value
    if (oldest !== undefined) sessionChangesCache.delete(oldest)
  }
}

export const SessionChangesRow = memo(function SessionChangesRow({ row, sessionId, actions, showGroupTime = false, rowKey }) {
  const cacheKey = sessionId && Number.isInteger(row.seq) ? `${sessionId}:${row.seq}` : ''
  const [changes, setChanges] = useState(() => (cacheKey ? (readCachedSessionChanges(cacheKey) ?? null) : null))
  useEffect(() => {
    if (!cacheKey) return undefined
    const cached = readCachedSessionChanges(cacheKey)
    if (cached !== undefined) {
      setChanges(cached)
      return undefined
    }
    let alive = true
    let pending = sessionChangesInflight.get(cacheKey)
    if (!pending) {
      pending = Promise.resolve(call('workspace-changes', { sessionId, seq: row.seq }))
        .then((res) => {
          if (!Array.isArray(res?.files) || res.files.length === 0) return null
          return {
            sessionId,
            seq: row.seq,
            turn: res.turn,
            total: res.total,
            added: res.added,
            deleted: res.deleted,
            files: res.files.map((file, idx) => ({
              index: Number.isInteger(file.index) ? file.index : idx,
              path: file.display ?? file.path,
              rawPath: file.path,
              added: file.added,
              deleted: file.deleted,
              ...(file.binary === true ? { binary: true } : {}),
              ...(file.oversized === true ? { oversized: true } : {}),
            })),
          }
        })
        .catch(() => null)
        .finally(() => { sessionChangesInflight.delete(cacheKey) })
      sessionChangesInflight.set(cacheKey, pending)
    }
    void pending.then((next) => {
      if (next !== null) writeCachedSessionChanges(cacheKey, next)
      if (alive && next !== null) setChanges(next)
    })
    return () => { alive = false }
  }, [cacheKey, sessionId, row.seq])
  if (!changes) return null
  const hasGroupTime = showGroupTime && Number.isFinite(row.groupTime)
  const rowAttr = rowKeyAttrs(rowKey, sessionId)
  if (!hasGroupTime) return h(ChangesCard, { changes, actions, dataAttrs: rowAttr })
  return h('div', {
    className: 'dsb-changes-group',
    title: clockLabel(row.groupTime),
    'data-attached': row.attachedToAssistant ? '' : undefined,
    ...rowAttr,
  }, h(ChangesCard, { changes, actions }))
})

export const TurnProcessBar = memo(function TurnProcessBar({ group, overrides, children }) {
  const autoOpen = Boolean(group.running || group.errored)
  const [local, setLocal] = useState(null)
  const open = (overrides ? overrides.get(group.key) : local?.open) ?? autoOpen
  const toggle = () => {
    overrides?.set(group.key, !open)
    setLocal({ open: !open })
  }
  const bodyRef = useRef(null)
  const duration = !group.running && !group.errored && Number.isFinite(group.durationMs) && group.durationMs > 0
    ? elapsedLabel(Math.max(1000, group.durationMs))
    : ''
  const primaryLabel = group.running
    ? t('Working…')
    : (group.stopped ? t('Stopped') : (group.failed || group.errored ? t('Failed') : t('Completed')))

  useScrollFade(bodyRef, { axis: 'y', active: open, syncKey: `${group.turn}:${group.rows?.length ?? 0}` })

  return h('div', {
    className: 'dsb-turn-proc',
    'data-turn-process': String(group.turn),
    'data-open': open ? '' : undefined,
    'data-running': group.running ? '' : undefined,
    'data-errored': group.errored ? '' : undefined,
  },
  h('button', {
    type: 'button',
    className: 'dsb-turn-proc-head',
    'aria-expanded': open,
    onClick: toggle,
  },
  group.running ? h('span', { className: 'dsb-turn-proc-dot', 'aria-hidden': true }) : null,
  h('span', { className: 'dsb-turn-proc-label' }, primaryLabel),
  duration ? h('span', { className: 'dsb-turn-proc-time' }, duration) : null,
  h('span', { className: 'dsb-turn-proc-chev', 'aria-hidden': true }, h(ChevronDownIcon))),
  h(Collapse, { open }, open ? h('div', { ref: bodyRef, className: 'dsb-turn-proc-body' }, children) : null))
})

const CLASSIC_TIME_SEPARATOR_GAP_MS = 18e5

function projectClassicRows(source, isVisible, initialTime) {
  let prevTime = initialTime
  let visibleCount = 0
  const rows = []
  const hidden = []
  const clocks = new Map()
  for (const segment of groupClassicTurnRows(source)) {
    const grouped = segment.kind === 'turn-process'
    const row = grouped ? segment : segment.row
    const visible = grouped ? row.rows.some(isVisible) : isVisible(row)
    if (visible) visibleCount += 1
    if (!visible && (grouped || row.kind === 'assistant')) {
      // A saved anchor can still refer to a loaded row that has no height in this view.
      hidden.push(row)
      continue
    }

    let firstTime
    let endTime = prevTime
    for (const step of grouped ? row.rows : [row]) {
      if (step.kind === 'part-start') { endTime = undefined; continue }
      // The changes card may be empty until its own data arrives.
      if (step.kind === 'changes' || (step.kind === 'assistant' && !isVisible(step))) continue
      if (firstTime === undefined && Number.isFinite(step.time)) firstTime = step.time
      const stepEnd = Number.isFinite(step.endTime) ? step.endTime : step.time
      if (Number.isFinite(stepEnd)) endTime = stepEnd
    }
    const pause = firstTime !== undefined
      && (prevTime === undefined || firstTime - prevTime >= CLASSIC_TIME_SEPARATOR_GAP_MS)
    if (pause) clocks.set(row.key, firstTime)
    rows.push(row)
    prevTime = endTime
  }
  return { rows, hidden, clocks, visibleCount, endTime: prevTime }
}

// Prepending steps inside a clipped process can move them without moving the transcript.
const processFits = body => body.scrollHeight <= body.clientHeight + 1

function findClassicRow(flow, key) {
  return Array.from(flow?.children ?? []).find(el => (el.dataset.btVrow ?? el.dataset.btClassicRow) === key)
}

function pageRowTop(key, anchor) {
  const top = anchor.rowViewportTop ?? anchor.viewportTop
  // A step's internal offset has no counterpart in the folded process header.
  return top < 0 && key.startsWith('turn-process:') && anchor.rowKey && !anchor.rowKey.startsWith('turn-process:') ? 0 : top
}

// Only committed transitions need a layout read. React takes the snapshot
// while the old process steps and their neighbours are still mounted.
class ClassicPageSnapshot extends Component {
  getSnapshotBeforeUpdate() { return this.props.page?.capture() ?? null }
  componentDidMount() { this.bindPage() }
  componentDidUpdate(_prev, _state, snapshot) { this.bindPage(snapshot) }
  bindPage(snapshot) {
    if (!this.props.page && this.props.canRestorePage) return
    this.cancel()
    this.props.page?.setSnapshot(snapshot, (node, callback) => {
      // After leaving virtualization, native anchoring may pick a different
      // row as intrinsic heights settle. Give it back once alignment ends.
      if (!this.restoreAnchoring) {
        const previous = node.style.overflowAnchor
        node.style.overflowAnchor = 'none'
        this.restoreAnchoring = () => { node.style.overflowAnchor = previous }
      }
      this.frame = requestAnimationFrame(() => {
        this.frame = null
        callback()
        if (this.frame == null) this.cancel()
      })
    })
  }
  cancel() {
    if (this.frame != null) cancelAnimationFrame(this.frame)
    this.frame = null
    this.restoreAnchoring?.()
    this.restoreAnchoring = null
  }
  componentWillUnmount() { this.cancel() }
  render() { return null }
}

export function prepareClassicTranscript(committed, liveTurn, isVisible) {
  const { settled, trailing } = splitClassicTrailingOpenTurn(committed, liveTurn)
  const timeline = projectClassicRows(settled, isVisible)
  const rows = timeline.rows
  const locate = (key, previousRows, nextRows) => {
    const index = nextRows.findIndex(row => row.key === key)
    if (index >= 0) return index
    // Prepending part of a turn may join a process group to an earlier group.
    const before = previousRows.find(row => row.key === key)
    const keys = new Set(before?.rows?.map(row => row.key) ?? [key])
    return nextRows.findIndex(row => keys.has(row.key) || row.rows?.some(step => keys.has(step.key)))
  }
  return {
    settled: rows,
    clocks: timeline.clocks,
    projectLive: live => projectClassicRows([...trailing, ...live], isVisible, timeline.endTime),
    resolveMissingAnchor(anchor, sessionId, matches, scroller, layout, originTop, gap) {
      const virtual = anchor.kind === 'vrow'
      const session = virtual ? anchor.rowSession || anchor.msgSession : anchor.session
      if ((!virtual && anchor.kind !== 'msg') || (session && session !== sessionId)) return null
      const msgKey = virtual && (!anchor.msgSession || anchor.msgSession === sessionId) && anchor.msgKey
      const match = row => matches(row, anchor.key) || (msgKey && matches(row, msgKey))
      if (timeline.hidden.some(row => match(row) || row.rows?.some(match))) return { found: false, collapsed: true }
      const index = rows.findIndex(row => row.kind === 'turn-process' && row.rows.some(match))
      if (index < 0) return null
      const flow = scroller?.querySelector?.('[data-bt-flow]')
      if (!flow) return null
      // The exact message is absent. Restore the group's header, including
      // when a shorter reloaded history has no virtual spacers.
      const el = findClassicRow(flow, rows[index].key)
      if (el?.getBoundingClientRect().height > 0) return { found: true, el, offset: 0 }
      return layout ? { found: true, top: originTop(scroller, flow, gap) + layout.offsets[index] } : null
    },
    planPage(previous, { sessionId, headSeq, showThinking, virtualActive, liveRows = [] }, anchor, scrollerRef, captureViewportAnchor) {
      if (previous?.sessionId !== sessionId) return null
      // Grouping can shorten the fallback transcript without ever opening a virtual window.
      if (!virtualActive && !previous.virtualActive && !previous.ungrouped) return null
      const prepended = headSeq !== null && headSeq < previous.headSeq
      if (previous.virtualActive && virtualActive && !prepended && previous.showThinking === showThinking) return null
      // A turn can move into the live tail as the virtual window closes.
      const anchorRows = virtualActive ? rows : [...rows, ...liveRows]
      let index = anchor?.rowKey ? locate(anchor.rowKey, previous.rows, anchorRows) : -1
      const rowViewportTop = index >= 0 ? pageRowTop(anchorRows[index].key, anchor) : 0
      const useSuccessor = index < 0 && anchor?.rowKey
      let precedingBottom
      const intervening = []
      if (useSuccessor) {
        // A thinking-only row can disappear. Keep its successor in the window
        // so the pre-commit snapshot can restore its exact screen position.
        const start = previous.rows.findIndex(row => row.key === anchor.rowKey)
        const remaining = new Map(anchorRows.map((row, i) => [row.key, i]))
        precedingBottom = anchor.rowViewportBottom
        for (let i = start + 1; start >= 0 && i < previous.rows.length; i += 1) {
          index = remaining.get(previous.rows[i].key) ?? -1
          if (index >= 0 && isVisible(anchorRows[index])) break
          // Another removed row separates the successor from the measured edge.
          if (index < 0) precedingBottom = undefined
          else intervening.push(anchorRows[index].key)
          index = -1
        }
      }
      // When all visible rows disappear, the successor has no screen position
      // to preserve. Align it to the top unless the snapshot finds a visible row.
      const successor = useSuccessor && index >= 0 ? this.pageAnchor(anchorRows[index].key, { rowViewportTop }) : null
      // On chunk recovery the snapshot component mounts for the first time.
      let snapshot = previous.ungrouped && index >= 0 && !useSuccessor ? this.pageAnchor(anchorRows[index].key, anchor) : null
      let schedule
      return {
        position: index >= 0 ? { index, rowViewportTop } : null,
        capture: () => this.capturePageAnchor(scrollerRef?.current, null, previous.rows, captureViewportAnchor, anchorRows),
        setSnapshot(value, requestFrame) {
          // On first mount there is no pre-commit DOM snapshot. Keep the fallback anchor.
          if (value !== undefined) snapshot = value
          schedule = requestFrame
        },
        // A hidden seat has no pre-commit geometry. Keep the last visible
        // row in the window and measure it as soon as the seat has a box.
        onReveal: (node, flow, applyScrollDrift, finish) => {
          const observer = new ResizeObserver(() => {
            if (!node.clientHeight || !node.clientWidth) return
            observer.disconnect()
            let top = rowViewportTop
            let key = anchorRows[index].key
            if (Number.isFinite(precedingBottom)) {
              const nextTop = precedingBottom + (Number.parseFloat(getComputedStyle(flow).rowGap) || 0)
              if (nextTop < node.clientHeight) {
                top = nextTop
                // A part divider or turn card can occupy the gap even though it
                // isn't a message. Anchor the first one that actually has a box.
                key = intervening.find(k => findClassicRow(flow, k)?.getBoundingClientRect().height > 0) ?? key
              }
            }
            const restored = this.pageAnchor(key, { ...anchor, rowViewportTop: top })
              .restore(node, flow, applyScrollDrift, schedule)
            finish(restored)
          })
          observer.observe(node)
          return () => observer.disconnect()
        },
        restore: (...args) => (snapshot ?? successor)?.restore(...args, schedule),
      }
    },
    capturePageAnchor(scroller, flow, previousRows, captureViewportAnchor, anchorRows = rows) {
      let processBody
      let anchor = captureViewportAnchor(scroller, flow ?? scroller?.querySelector?.('[data-bt-flow]'), body => {
        if (!processFits(body)) return false
        processBody = body
        return true
      })
      const rowEl = anchor?.rowEl ?? anchor?.el
      const key = rowEl?.dataset?.btVrow ?? rowEl?.dataset?.btClassicRow
      if (!key) return null
      let index = locate(key, previousRows, anchorRows)
      if (index < 0) {
        // Hiding thinking can remove the entire process. Keep the next visible row at its own offset.
        const viewport = scroller.getBoundingClientRect()
        for (let el = rowEl.nextElementSibling; el; el = el.nextElementSibling) {
          const rect = el.getBoundingClientRect()
          if (rect.top >= viewport.bottom) break
          if (rect.height <= 0 || rect.bottom <= viewport.top) continue
          const nextKey = el.dataset.btVrow ?? el.dataset.btClassicRow
          if (!nextKey) continue
          index = anchorRows.findIndex(row => row.key === nextKey)
          if (index < 0) continue
          anchor = { el, viewportTop: rect.top - viewport.top }
          break
        }
        if (index < 0) return null
      }
      return this.pageAnchor(anchorRows[index].key, anchor, processBody)
    },
    pageAnchor(anchorKey, anchor, processBody) {
      const rowViewportTop = pageRowTop(anchorKey, anchor)
      return {
        restore(node, nextFlow, applyScrollDrift, schedule) {
          const row = findClassicRow(nextFlow, anchorKey)
          if (!row) return false
          // A prepend can remove the old first row's time separator. Keep the
          // message itself in place without tracking a scrollable process step.
          const message = !anchor.rowEl && anchorKey === anchor.rowKey && !anchorKey.startsWith('turn-process:')
            && anchor.msgViewportTop < node.clientHeight && row.querySelector('[data-bt-message-id]')
          const keepMessage = message && message.dataset.btMessageId === anchor.msgKey
          // The new page can turn a previously fitting process into a separate scroll area.
          const keepInner = row.contains(anchor.el) && (!processBody || processFits(processBody))
          const target = keepMessage ? message : (keepInner ? anchor.el : row)
          const viewportTop = keepMessage ? anchor.msgViewportTop : (keepInner ? anchor.viewportTop : rowViewportTop)
          const session = row.dataset.btRowSession
          let stableFrames = 0
          const align = remaining => {
            const rect = target.getBoundingClientRect()
            if (rect.height <= 0) return false
            // A process can also shrink in place while keeping its key.
            const pastProcess = target === row && anchorKey.startsWith('turn-process:') && -viewportTop >= rect.height
            const drift = rect.top - node.getBoundingClientRect().top - (pastProcess ? 0 : viewportTop)
            if (Math.abs(drift) > 0.5) {
              applyScrollDrift(node, drift)
              stableFrames = 0
            } else {
              stableFrames += 1
            }
            // Leaving the virtual window restores content-visibility: auto.
            // Let intrinsic heights settle, but never undo a subsequent scroll.
            if (schedule && remaining > 0 && stableFrames < 3) {
              const top = node.scrollTop
              schedule(node, () => {
                if (target.isConnected && row.dataset.btClassicRow === anchorKey
                  && row.dataset.btRowSession === session && node.scrollTop === top) align(remaining - 1)
              })
            }
            return true
          }
          return align(row.dataset.btClassicRow ? 12 : 0)
        },
      }
    },
  }
}

function renderClassicGrouped(rows, clocks, props, renderRows, overrides, wrapMode) {
  const render = (items, inProcess) => renderRows({
    ...props, rows: items, inProcess, timeSeparators: false,
  })
  return rows.flatMap(row => {
    const grouped = row.kind === 'turn-process'
    const content = render(grouped ? row.rows : [row], grouped)
    if (content.length === 0) return []
    const rendered = grouped
      ? [h(TurnProcessBar, { key: `${props.sessionId}:${row.key}`, group: row, overrides }, content)]
      : content
    const clock = clocks?.get(row.key)
    if (clock !== undefined) {
      const separator = h('div', { key: `${row.key}:clock`, className: 'bt-time-sep', role: 'separator' }, clockLabel(clock))
      const afterUnread = typeof rendered[0]?.key === 'string' && rendered[0].key.endsWith(':new')
      rendered.splice(afterUnread ? 1 : 0, 0, separator)
    }
    return [h('div', {
      key: row.key,
      className: 'dsb-vrow',
      'data-bt-vrow': wrapMode === 'committed' ? row.key : undefined,
      'data-bt-row-key': grouped && wrapMode !== 'committed' ? row.key : undefined,
      'data-bt-row-session': props.sessionId,
      'data-bt-classic-row': wrapMode !== 'committed' ? row.key : undefined,
      'data-vkind': row.kind === 'user' ? 'u' : (row.kind === 'part-start' ? 'earlier' : undefined),
    }, ...rendered)]
  })
}

export const ClassicGroupedRows = memo(function ClassicGroupedRows({
  page,
  canRestorePage,
  visibleCommitted,
  committedClocks,
  live,
  liveClocks,
  baseRowProps,
  rowProps,
  overrides,
  virtualActive,
  bottomSpacer,
  renderRows,
}) {
  const committedElements = useMemo(() => renderClassicGrouped(
    visibleCommitted, committedClocks, baseRowProps, renderRows, overrides, virtualActive ? 'committed' : 'classic',
  ), [baseRowProps, visibleCommitted, committedClocks, overrides, virtualActive, renderRows])
  // Keep the same keyed wrapper when a streamed tool becomes a committed row.
  const liveElements = renderClassicGrouped(live, liveClocks, rowProps, renderRows, overrides, virtualActive ? 'live' : 'classic')
  return h(Fragment, null,
    h(ClassicPageSnapshot, { key: `snapshot:${baseRowProps.sessionId}`, page, canRestorePage }),
    ...committedElements, ...bottomSpacer, ...liveElements)
})
