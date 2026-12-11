// Settings → Team → Watches: manage persistent watches, inspect the event
// timeline (with internal vs external trust labels), and replay dead letters.
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import {
  BoltIcon,
  ChatsIcon,
  ChevronRightIcon,
  ClockIcon,
  CodeIcon,
  FolderIcon,
  GlobeIcon,
  ListCheckIcon,
  PencilIcon,
  PersonIcon,
  PlusIcon,
  RefreshIcon,
  ResumeIcon,
  SendIcon,
  ShieldIcon,
  TrashIcon,
} from './icons.js'
import { Segmented, SelectMenu, Switch } from './ui/controls.js'
import { dateLocale, hostText, t } from './i18n.js'
import {
  kindLabel,
  modeLabel,
  POLLING_KINDS,
  statusLabel,
  statusTone,
  WATCH_KINDS,
  WATCH_MODES,
  WatchIcon,
  watchSourceSummary,
  watchTargetLabel,
} from './events-format.js'
import {
  isEventsUnavailableError,
  removeWatchFromStore,
  targetKeyOf,
  upsertWatchInStore,
  useEventsStore,
} from './events-store.js'

const SESSION_EVENT_OPTIONS = [
  ['', 'Any update'],
  ['turn_completed', 'Reply completed'],
  ['turn_error', 'Turn error'],
  ['work_done', 'Work finished'],
]

const HTTP_MODE_OPTIONS = [
  ['change', 'On change'],
  ['status', 'Status code'],
  ['match', 'Match pattern'],
]

export function kindIcon(kind) {
  switch (kind) {
    case 'session': return h(PersonIcon)
    case 'room': return h(ChatsIcon)
    case 'work': return h(ListCheckIcon)
    case 'github': return h(CodeIcon)
    case 'http': return h(GlobeIcon)
    case 'folder': return h(FolderIcon)
    case 'mail': return h(SendIcon)
    case 'push': return h(BoltIcon)
    case 'watchdog': return h(ClockIcon)
    default: return h(WatchIcon)
  }
}

function formatStamp(raw) {
  if (raw === null || raw === undefined || raw === '') return ''
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw))
  if (!Number.isFinite(ms)) return String(raw)
  const diffSec = Math.round((Date.now() - ms) / 1000)
  if (diffSec >= 0 && diffSec < 60) return t('just now')
  if (diffSec >= 60 && diffSec < 3600) return t('{count}m ago', { count: Math.floor(diffSec / 60) })
  const now = new Date()
  const dt = new Date(ms)
  const sameDay = dt.getFullYear() === now.getFullYear()
    && dt.getMonth() === now.getMonth()
    && dt.getDate() === now.getDate()
  return new Intl.DateTimeFormat(dateLocale(), sameDay
    ? { hour: '2-digit', minute: '2-digit' }
    : { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }).format(dt)
}

function parseCsvList(raw) {
  return String(raw ?? '')
    .split(/[\s,]+/)
    .map(item => item.trim())
    .filter(Boolean)
}

function defaultTargetKey(start, roster) {
  if (typeof start === 'string' && (start.startsWith('bot:') || start.startsWith('room:'))) return start
  if (typeof start === 'string' && start !== '' && start !== 'new') {
    if (roster?.roomsById?.[start]) return `room:${start}`
    if (roster?.byId?.[start]) return `bot:${start}`
  }
  const firstBot = roster?.bots?.[0]?.id
  if (firstBot) return `bot:${firstBot}`
  const firstRoom = roster?.rooms?.[0]?.id
  return firstRoom ? `room:${firstRoom}` : ''
}

function targetFromKey(key) {
  if (typeof key !== 'string') return null
  if (key.startsWith('room:')) {
    const roomId = key.slice(5)
    return roomId ? { kind: 'room', roomId } : null
  }
  if (key.startsWith('bot:')) {
    const botId = key.slice(4)
    return botId ? { kind: 'bot', botId } : null
  }
  return null
}

function initialDraft(watch, start, roster) {
  const cfg = watch?.config && typeof watch.config === 'object' ? watch.config : {}
  const firstBot = roster?.bots?.[0]?.id ?? ''
  const firstRoom = roster?.rooms?.[0]?.id ?? ''
  return {
    name: watch?.name ?? '',
    kind: watch?.kind ?? 'github',
    targetKey: watch ? targetKeyOf(watch.target) : defaultTargetKey(start, roster),
    mode: watch?.mode ?? 'wake',
    persistent: watch ? watch.persistent !== false : true,
    enabled: watch ? watch.enabled !== false : true,
    intervalSec: String(watch?.intervalSec ?? 60),
    // Kind-specific fields
    sessionBotId: cfg.botId ?? firstBot,
    sessionEventType: Array.isArray(cfg.eventTypes) ? (cfg.eventTypes[0] ?? '') : (cfg.eventType ?? ''),
    roomId: cfg.roomId ?? firstRoom,
    mentionOnly: Boolean(cfg.mentionOnly),
    workId: cfg.workId ?? '',
    workStates: Array.isArray(cfg.states) ? cfg.states.join(', ') : '',
    githubRepo: cfg.repo ?? '',
    githubPr: cfg.prNumber !== undefined && cfg.prNumber !== null ? String(cfg.prNumber) : '',
    githubSignals: Array.isArray(cfg.signals) ? cfg.signals.join(', ') : 'ci, review',
    httpUrl: cfg.url ?? '',
    httpMode: cfg.mode ?? 'change',
    httpPattern: cfg.pattern ?? '',
    folderPath: cfg.path ?? '',
    folderGlob: cfg.glob ?? '',
    mailFrom: cfg.from ?? '',
    mailSubject: cfg.subject ?? '',
    mailFolder: cfg.folder ?? 'INBOX',
    pushTopic: cfg.topic ?? '',
    watchdogBotId: cfg.targetBotId ?? firstBot,
    watchdogTimeoutSec: String(cfg.timeoutSec ?? 300),
    watchdogCondition: cfg.condition ?? '',
  }
}

function buildConfig(draft) {
  switch (draft.kind) {
    case 'session':
      return {
        botId: draft.sessionBotId,
        ...(draft.sessionEventType ? { eventTypes: [draft.sessionEventType] } : {}),
      }
    case 'room':
      return {
        roomId: draft.roomId,
        mentionOnly: Boolean(draft.mentionOnly),
      }
    case 'work': {
      const states = parseCsvList(draft.workStates)
      return {
        workId: draft.workId.trim().replace(/^#/, ''),
        ...(states.length > 0 ? { states } : {}),
      }
    }
    case 'github': {
      const prRaw = draft.githubPr.trim().replace(/^#/, '')
      const prNum = prRaw !== '' && /^\d+$/.test(prRaw) ? Number(prRaw) : undefined
      const signals = parseCsvList(draft.githubSignals)
      return {
        repo: draft.githubRepo.trim(),
        ...(prNum !== undefined ? { prNumber: prNum } : {}),
        ...(signals.length > 0 ? { signals } : {}),
      }
    }
    case 'http':
      return {
        url: draft.httpUrl.trim(),
        mode: draft.httpMode || 'change',
        ...(draft.httpMode === 'match' && draft.httpPattern.trim() !== '' ? { pattern: draft.httpPattern.trim() } : {}),
      }
    case 'folder':
      return {
        path: draft.folderPath.trim(),
        ...(draft.folderGlob.trim() !== '' ? { glob: draft.folderGlob.trim() } : {}),
      }
    case 'mail':
      return {
        ...(draft.mailFrom.trim() !== '' ? { from: draft.mailFrom.trim() } : {}),
        ...(draft.mailSubject.trim() !== '' ? { subject: draft.mailSubject.trim() } : {}),
        folder: draft.mailFolder.trim() || 'INBOX',
      }
    case 'push':
      return {
        topic: draft.pushTopic.trim(),
      }
    case 'watchdog': {
      const timeoutSec = Math.max(10, Math.round(Number(draft.watchdogTimeoutSec) || 300))
      return {
        ...(draft.watchdogBotId ? { targetBotId: draft.watchdogBotId } : {}),
        timeoutSec,
        ...(draft.watchdogCondition.trim() !== '' ? { condition: draft.watchdogCondition.trim() } : {}),
      }
    }
    default:
      return {}
  }
}

function isConfigValid(draft) {
  switch (draft.kind) {
    case 'session': return draft.sessionBotId !== ''
    case 'room': return draft.roomId !== ''
    case 'work': return draft.workId.trim() !== ''
    case 'github': return draft.githubRepo.trim() !== ''
    case 'http': return draft.httpUrl.trim() !== ''
    case 'folder': return draft.folderPath.trim() !== ''
    case 'mail': return draft.mailFrom.trim() !== '' || draft.mailSubject.trim() !== '' || draft.mailFolder.trim() !== ''
    case 'push': return draft.pushTopic.trim() !== ''
    case 'watchdog': return Number.isFinite(Number(draft.watchdogTimeoutSec)) && Number(draft.watchdogTimeoutSec) >= 10
    default: return true
  }
}

function WatchForm({ watch = null, start, roster, actions, readOnly = false, onSaved, onCancel }) {
  const [draft, setDraft] = useState(() => initialDraft(watch, start, roster))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const formRef = useRef(null)

  const set = patch => setDraft(prev => ({ ...prev, ...patch }))
  const targetOptions = useMemo(() => {
    const groups = []
    if ((roster?.bots?.length ?? 0) > 0) {
      groups.push({ group: t('Bots'), options: roster.bots.map(bot => ({ value: `bot:${bot.id}`, label: bot.name })) })
    }
    if ((roster?.rooms?.length ?? 0) > 0) {
      groups.push({ group: t('Group chats'), options: roster.rooms.map(room => ({ value: `room:${room.id}`, label: room.name })) })
    }
    return groups
  }, [roster?.bots, roster?.rooms])

  const botOptions = useMemo(
    () => (roster?.bots ?? []).map(bot => ({ value: bot.id, label: bot.name })),
    [roster?.bots],
  )
  const roomOptions = useMemo(
    () => (roster?.rooms ?? []).map(room => ({ value: room.id, label: room.name })),
    [roster?.rooms],
  )

  const target = targetFromKey(draft.targetKey)
  const needsInterval = POLLING_KINDS.has(draft.kind)
  const intervalNum = Number(draft.intervalSec)
  const validInterval = !needsInterval || (Number.isFinite(intervalNum) && intervalNum >= 5)
  const canSubmit = !busy && !readOnly && draft.name.trim() !== '' && target !== null && isConfigValid(draft) && validInterval

  const submit = (event) => {
    event.preventDefault()
    if (!canSubmit || typeof actions?.eventsWatchSave !== 'function') return
    setBusy(true)
    setError('')
    const payload = {
      ...(watch?.id ? { id: watch.id } : {}),
      name: draft.name.trim(),
      kind: draft.kind,
      enabled: draft.enabled,
      persistent: draft.persistent,
      mode: draft.mode,
      target,
      ...(needsInterval ? { intervalSec: Math.round(intervalNum) } : {}),
      config: buildConfig(draft),
    }
    void Promise.resolve(actions.eventsWatchSave(payload)).then(
      (res) => {
        setBusy(false)
        if (res?.watch) upsertWatchInStore(res.watch)
        onSaved?.(res?.watch ?? null)
      },
      (failure) => {
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const kindFields = () => {
    switch (draft.kind) {
      case 'session':
        return h('div', { className: 'bt-set-form-row', 'data-watch-config': 'session' },
          h('div', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Watched Bot')),
            h(SelectMenu, {
              'aria-label': t('Watched Bot'),
              value: draft.sessionBotId,
              options: botOptions,
              disabled: readOnly,
              onChange: sessionBotId => set({ sessionBotId }),
            })),
          h('div', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Event')),
            h(SelectMenu, {
              'aria-label': t('Event'),
              value: draft.sessionEventType,
              options: SESSION_EVENT_OPTIONS.map(([id, label]) => ({ value: id, label: t(label) })),
              disabled: readOnly,
              onChange: sessionEventType => set({ sessionEventType }),
            })))
      case 'room':
        return h('div', { className: 'bt-set-form-row', 'data-watch-config': 'room' },
          h('div', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Group chat')),
            h(SelectMenu, {
              'aria-label': t('Group chat'),
              value: draft.roomId,
              options: roomOptions,
              disabled: readOnly || roomOptions.length === 0,
              onChange: roomId => set({ roomId }),
            })),
          h('div', { className: 'bt-ev-field bt-ev-field-inline' },
            h('span', { className: 'bt-bs-label' }, t('Mentions only')),
            h(Switch, { on: draft.mentionOnly, label: t('Mentions only'), disabled: readOnly, onChange: mentionOnly => set({ mentionOnly }) })))
      case 'work':
        return h('div', { className: 'bt-set-form-row', 'data-watch-config': 'work' },
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Work ID')),
            h('input', {
              className: 'bt-input',
              value: draft.workId,
              placeholder: 'W12',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ workId: event.target.value }),
            })),
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('States')),
            h('input', {
              className: 'bt-input',
              value: draft.workStates,
              placeholder: 'completed, failed',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ workStates: event.target.value }),
            })))
      case 'github':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'github' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Repository')),
              h('input', {
                className: 'bt-input',
                value: draft.githubRepo,
                placeholder: 'owner/repo',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ githubRepo: event.target.value }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('PR number')),
              h('input', {
                className: 'bt-input',
                value: draft.githubPr,
                placeholder: '123',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ githubPr: event.target.value }),
              }))),
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Signals')),
            h('input', {
              className: 'bt-input',
              value: draft.githubSignals,
              placeholder: 'ci, review, mergeable',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ githubSignals: event.target.value }),
            })))
      case 'http':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'http' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('URL')),
              h('input', {
                className: 'bt-input',
                value: draft.httpUrl,
                placeholder: 'https://example.com/status',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ httpUrl: event.target.value }),
              })),
            h('div', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Check mode')),
              h(SelectMenu, {
                'aria-label': t('Check mode'),
                value: draft.httpMode,
                options: HTTP_MODE_OPTIONS.map(([id, label]) => ({ value: id, label: t(label) })),
                disabled: readOnly,
                onChange: httpMode => set({ httpMode }),
              }))),
          draft.httpMode === 'match'
            ? h('label', { className: 'bt-ev-field' },
                h('span', { className: 'bt-bs-label' }, t('Pattern')),
                h('input', {
                  className: 'bt-input',
                  value: draft.httpPattern,
                  placeholder: 'ERROR|degraded',
                  disabled: readOnly,
                  spellCheck: false,
                  onChange: event => set({ httpPattern: event.target.value }),
                }))
            : null)
      case 'folder':
        return h('div', { className: 'bt-set-form-row', 'data-watch-config': 'folder' },
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Folder path')),
            h('input', {
              className: 'bt-input',
              value: draft.folderPath,
              placeholder: '/path/to/folder',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ folderPath: event.target.value }),
            })),
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Pattern')),
            h('input', {
              className: 'bt-input',
              value: draft.folderGlob,
              placeholder: '**/*.md',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ folderGlob: event.target.value }),
            })))
      case 'mail':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'mail' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('From')),
              h('input', {
                className: 'bt-input',
                value: draft.mailFrom,
                placeholder: 'alerts@example.com',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ mailFrom: event.target.value }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Subject')),
              h('input', {
                className: 'bt-input',
                value: draft.mailSubject,
                placeholder: 'Build failed',
                disabled: readOnly,
                onChange: event => set({ mailSubject: event.target.value }),
              }))),
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Mailbox folder')),
            h('input', {
              className: 'bt-input',
              value: draft.mailFolder,
              placeholder: 'INBOX',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ mailFolder: event.target.value }),
            })))
      case 'push':
        return h('label', { className: 'bt-ev-field', 'data-watch-config': 'push' },
          h('span', { className: 'bt-bs-label' }, t('Topic')),
          h('input', {
            className: 'bt-input',
            value: draft.pushTopic,
            placeholder: 'deploy-hook',
            disabled: readOnly,
            spellCheck: false,
            onChange: event => set({ pushTopic: event.target.value }),
          }))
      case 'watchdog':
        return h('div', { className: 'bt-set-form-row', 'data-watch-config': 'watchdog' },
          h('div', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Watched Bot')),
            h(SelectMenu, {
              'aria-label': t('Watched Bot'),
              value: draft.watchdogBotId,
              options: botOptions,
              disabled: readOnly,
              onChange: watchdogBotId => set({ watchdogBotId }),
            })),
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Timeout (seconds)')),
            h('input', {
              className: 'bt-input',
              type: 'number',
              min: 10,
              value: draft.watchdogTimeoutSec,
              disabled: readOnly,
              onChange: event => set({ watchdogTimeoutSec: event.target.value }),
            })))
      default:
        return null
    }
  }

  return h('form', { ref: formRef, className: 'bt-set-card bt-set-form bt-ev-form', 'data-watch-form': '', onSubmit: submit },
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-ev-field' },
        h('span', { className: 'bt-bs-label' }, t('Name')),
        h('input', {
          className: 'bt-input',
          value: draft.name,
          maxLength: 120,
          placeholder: t('PR CI status'),
          autoFocus: true,
          disabled: readOnly,
          onChange: event => set({ name: event.target.value }),
        })),
      h('div', { className: 'bt-ev-field' },
        h('span', { className: 'bt-bs-label' }, t('Watch type')),
        h(SelectMenu, {
          'aria-label': t('Watch type'),
          value: draft.kind,
          options: WATCH_KINDS.map(([id, label]) => ({ value: id, label: t(label) })),
          disabled: readOnly,
          onChange: kind => set({ kind }),
        }))),
    h('div', { className: 'bt-set-form-row' },
      h('div', { className: 'bt-ev-field' },
        h('span', { className: 'bt-bs-label' }, t('Send to')),
        h(SelectMenu, {
          'aria-label': t('Send to'),
          value: draft.targetKey,
          options: targetOptions,
          disabled: readOnly,
          onChange: targetKey => set({ targetKey }),
        })),
      h('div', { className: 'bt-ev-field' },
        h('span', { className: 'bt-bs-label' }, t('Delivery mode')),
        h(Segmented, { label: t('Delivery mode'), value: draft.mode },
          WATCH_MODES.map(([id, label]) => h('button', {
            key: id,
            type: 'button',
            'aria-pressed': draft.mode === id,
            disabled: readOnly,
            onClick: () => set({ mode: id }),
          }, t(label)))))),
    kindFields(),
    h('div', { className: 'bt-set-form-row bt-ev-form-opts' },
      needsInterval
        ? h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Interval (seconds)')),
            h('input', {
              className: 'bt-input',
              type: 'number',
              min: 5,
              value: draft.intervalSec,
              disabled: readOnly,
              onChange: event => set({ intervalSec: event.target.value }),
            }))
        : h('div', { className: 'bt-ev-field' }),
      h('div', { className: 'bt-ev-field bt-ev-field-inline' },
        h('span', { className: 'bt-bs-label' }, t('Keep watching')),
        h(Switch, { on: draft.persistent, label: t('Keep watching'), disabled: readOnly, onChange: persistent => set({ persistent }) }))),
    error ? h('div', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: onCancel }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: !canSubmit },
        busy ? t('Saving…') : (watch ? t('Save watch') : t('Create watch')))))
}

function WatchRow({ watch, roster, actions, readOnly, onEdit }) {
  const [busy, setBusy] = useState(false)
  const [polling, setPolling] = useState(false)
  const [confirming, setConfirming] = useState(false)
  const [feedback, setFeedback] = useState(null)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(timer)
  }, [confirming])

  const toggle = (nextEnabled) => {
    if (readOnly || busy || typeof actions?.eventsWatchToggle !== 'function') return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsWatchToggle(watch.id, nextEnabled)).then(
      (res) => {
        setBusy(false)
        if (res?.watch) upsertWatchInStore(res.watch)
      },
      (failure) => {
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const resume = () => {
    if (readOnly || busy || typeof actions?.eventsWatchResume !== 'function') return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsWatchResume(watch.id)).then(
      (res) => {
        setBusy(false)
        if (res?.watch) upsertWatchInStore(res.watch)
      },
      (failure) => {
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const poll = () => {
    if (readOnly || busy || polling || typeof actions?.eventsWatchPoll !== 'function') return
    setPolling(true)
    setError('')
    setFeedback(null)
    void Promise.resolve(actions.eventsWatchPoll(watch.id)).then(
      (res) => {
        setPolling(false)
        if (res?.watch) upsertWatchInStore(res.watch)
        const emitted = Number(res?.emitted ?? 0)
        setFeedback(emitted === 1 ? t('Triggered 1 event') : emitted > 1 ? t('Triggered {count} events', { count: emitted }) : t('No new events'))
      },
      (failure) => {
        setPolling(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const remove = () => {
    if (readOnly || busy || typeof actions?.eventsWatchDelete !== 'function') return
    if (!confirming) { setConfirming(true); return }
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsWatchDelete(watch.id)).then(
      () => { removeWatchFromStore(watch.id) },
      (failure) => {
        setBusy(false)
        setConfirming(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const tone = statusTone(watch.status)
  const source = watchSourceSummary(watch, roster)
  const targetName = watchTargetLabel(watch.target, roster)
  const hits = Number(watch.hitCount ?? 0)
  const lastAt = formatStamp(watch.lastEventAt)
  const metaParts = [
    kindLabel(watch.kind),
    source,
    targetName ? `→ ${targetName}` : '',
    hits === 1 ? t('1 hit') : hits > 1 ? t('{count} hits', { count: hits }) : '',
    lastAt ? t('Last {time}', { time: lastAt }) : '',
  ].filter(Boolean)

  return h(Fragment, null,
    h('div', {
      className: 'bt-set-row bt-ev-row',
      'data-watch-id': watch.id,
      'data-status': watch.status,
      'data-busy': busy || undefined,
    },
    h('span', { className: 'bt-ev-kind-ico', 'data-status': watch.status, 'aria-hidden': true },
      kindIcon(watch.kind),
      h('span', { className: 'bt-ev-dot', 'data-status': watch.status })),
    h('span', { className: 'bt-set-copy bt-ev-copy' },
      h('span', { className: 'bt-ev-title-line' },
        h('span', { className: 'bt-ev-name' }, watch.name),
        h('span', { className: 'bt-tag bt-ev-status-tag', 'data-tone': tone }, statusLabel(watch.status)),
        watch.mode ? h('span', { className: 'bt-ev-chip' }, modeLabel(watch.mode)) : null,
        watch.persistent === false ? h('span', { className: 'bt-ev-chip' }, t('One-shot')) : null),
      h('span', { className: 'bt-set-hint bt-ev-meta' }, metaParts.join(' · ')),
      watch.status === 'paused' && watch.pauseReason
        ? h('span', { className: 'bt-ev-note', 'data-tone': 'warn' }, watch.pauseReason)
        : watch.lastError
          ? h('span', { className: 'bt-ev-note', 'data-tone': 'error' }, watch.lastError)
          : null,
      feedback ? h('span', { className: 'bt-set-hint bt-ev-feedback' }, feedback) : null),
    h('span', { className: 'bt-ev-actions' },
      watch.status === 'paused'
        ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: busy || readOnly,
            onClick: resume,
          }, h(ResumeIcon), t('Resume'))
        : h(Switch, {
            on: watch.enabled === true,
            label: watch.enabled ? t('Disable watch') : t('Enable watch'),
            disabled: busy || readOnly,
            onChange: toggle,
          }),
      h('button', {
        type: 'button',
        className: 'bt-mini bt-ev-act-btn',
        disabled: busy || polling || readOnly,
        'data-spinning': polling || undefined,
        'aria-label': t('Check now'),
        title: t('Check now'),
        onClick: poll,
      }, h(RefreshIcon)),
      h('button', {
        type: 'button',
        className: 'bt-mini bt-ev-act-btn',
        disabled: busy || readOnly,
        'aria-label': t('Edit watch'),
        title: t('Edit watch'),
        onClick: () => onEdit(watch),
      }, h(PencilIcon)),
      h('button', {
        type: 'button',
        className: 'bt-mini bt-ev-act-btn bt-ev-del-btn',
        'data-confirm': confirming || undefined,
        disabled: busy || readOnly,
        'aria-label': confirming ? t('Click again to delete') : t('Delete watch'),
        title: confirming ? undefined : t('Delete watch'),
        onClick: remove,
      }, confirming ? t('Delete') : h(TrashIcon)))),
    error ? h('div', { className: 'bt-set-row bt-ev-row-err', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, error)) : null)
}

function TimelineRow({ item, roster, actions }) {
  const [open, setOpen] = useState(false)
  const [detail, setDetail] = useState(null)
  const [loading, setLoading] = useState(false)
  const [loadError, setLoadError] = useState('')

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next && detail === null && !loading && typeof actions?.eventsRead === 'function') {
      setLoading(true)
      setLoadError('')
      void Promise.resolve(actions.eventsRead(item.id)).then(
        (res) => {
          setLoading(false)
          if (res?.event) setDetail(res.event)
        },
        (failure) => {
          setLoading(false)
          setLoadError(hostText(failure?.message ?? String(failure)))
        },
      )
    }
  }

  const env = detail ?? item
  const isExternal = env.trust === 'external_untrusted' || env.source?.actorTrusted === false
  const trustTone = isExternal ? 'external_untrusted' : 'internal'
  const sourceLabel = [
    env.source?.name || (env.source?.kind ? kindLabel(env.source.kind) : ''),
    env.eventType || '',
  ].filter(Boolean).join(' · ')
  const targetName = watchTargetLabel(env.target, roster)

  return h(Fragment, null,
    h('button', {
      type: 'button',
      className: 'bt-set-row bt-ev-tl-row',
      'aria-expanded': open,
      'data-event-id': item.id,
      'data-trust': trustTone,
      onClick: toggle,
    },
    h('span', { className: 'bt-ev-tl-chev', 'data-open': open || undefined, 'aria-hidden': true }, h(ChevronRightIcon)),
    h('span', { className: 'bt-set-copy bt-ev-copy' },
      h('span', { className: 'bt-ev-title-line' },
        h('span', { className: 'bt-ev-trust', 'data-trust': trustTone },
          isExternal ? h(ShieldIcon) : null,
          isExternal ? t('External source') : t('Internal event')),
        h('span', { className: 'bt-ev-name' }, env.title || env.eventType || t('Event'))),
      env.summary ? h('span', { className: 'bt-set-hint bt-ev-tl-summary' }, env.summary) : null,
      h('span', { className: 'bt-set-hint bt-ev-meta' }, [sourceLabel, targetName ? `→ ${targetName}` : ''].filter(Boolean).join(' · '))),
    h('span', { className: 'bt-ev-stamp' }, formatStamp(env.createdAt))),
    open
      ? h('div', { className: 'bt-set-row bt-ev-tl-detail', 'data-trust': trustTone },
          loading ? h('span', { className: 'bt-set-hint' }, t('Loading…')) : null,
          loadError ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, loadError) : null,
          h('dl', { className: 'bt-ev-kv' },
            env.eventType ? h(Fragment, null, h('dt', null, t('Event')), h('dd', null, env.eventType)) : null,
            env.source?.kind ? h(Fragment, null, h('dt', null, t('Source')), h('dd', null, [env.source.kind, env.source.name, env.source.actor].filter(Boolean).join(' · '))) : null,
            h('dt', null, t('Trust')),
            h('dd', null, isExternal ? t('External source (untrusted)') : t('Internal event')),
            env.threadKey ? h(Fragment, null, h('dt', null, t('Thread')), h('dd', null, env.threadKey)) : null,
            env.entityKey ? h(Fragment, null, h('dt', null, t('Entity')), h('dd', null, env.entityKey)) : null,
            env.watchId ? h(Fragment, null, h('dt', null, t('Watch')), h('dd', null, env.watchId)) : null),
          env.body ? h('pre', { className: 'bt-ev-body' }, typeof env.body === 'string' ? env.body : JSON.stringify(env.body, null, 2)) : null)
      : null)
}

function DeadLetterRow({ item, roster, actions, readOnly, onReplayed }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const env = item.event ?? item.envelope ?? item
  const isExternal = env?.trust === 'external_untrusted' || env?.source?.actorTrusted === false
  const title = env?.title ?? item.title ?? item.eventType ?? item.id
  const reason = item.error ?? item.reason ?? item.lastError ?? ''
  const attempts = Number(item.attempts ?? item.retryCount ?? 0)
  const targetName = watchTargetLabel(item.target ?? env?.target, roster)
  const metaParts = [
    env?.source?.name || (env?.source?.kind ? kindLabel(env.source.kind) : ''),
    targetName ? `→ ${targetName}` : '',
    attempts > 0 ? t('{count} attempts', { count: attempts }) : '',
    formatStamp(item.failedAt ?? item.updatedAt ?? item.createdAt),
  ].filter(Boolean)

  const replay = () => {
    if (readOnly || busy || typeof actions?.eventsDlqReplay !== 'function') return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsDlqReplay(item.id)).then(
      () => {
        setBusy(false)
        onReplayed?.(item.id)
      },
      (failure) => {
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  return h(Fragment, null,
    h('div', { className: 'bt-set-row bt-ev-dlq-row', 'data-dlq-id': item.id, 'data-busy': busy || undefined },
      h('span', { className: 'bt-set-copy bt-ev-copy' },
        h('span', { className: 'bt-ev-title-line' },
          isExternal ? h('span', { className: 'bt-ev-trust', 'data-trust': 'external_untrusted' }, h(ShieldIcon), t('External source')) : null,
          h('span', { className: 'bt-ev-name' }, title)),
        reason ? h('span', { className: 'bt-ev-note', 'data-tone': 'error' }, reason) : null,
        metaParts.length > 0 ? h('span', { className: 'bt-set-hint bt-ev-meta' }, metaParts.join(' · ')) : null),
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-with-icon',
        disabled: busy || readOnly,
        onClick: replay,
      }, h(RefreshIcon), busy ? t('Replaying…') : t('Replay'))),
    error ? h('div', { className: 'bt-set-row bt-ev-row-err', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, error)) : null)
}

export function EventsPage({ roster, actions, start = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const store = useEventsStore(actions)
  const isFilterStart = typeof start === 'string' && (start.startsWith('bot:') || start.startsWith('room:'))
  const [ownerFilter, setOwnerFilter] = useState(() => (isFilterStart ? start : null))
  const [tab, setTab] = useState('watches')
  const [adding, setAdding] = useState(() => start === 'new' && !readOnly)
  const [editing, setEditing] = useState(null)

  const [events, setEvents] = useState([])
  const [eventsLoaded, setEventsLoaded] = useState(false)
  const [eventsError, setEventsError] = useState('')
  const [kindFilter, setKindFilter] = useState('all')

  const [dlq, setDlq] = useState([])
  const [dlqLoaded, setDlqLoaded] = useState(false)
  const [dlqError, setDlqError] = useState('')
  const [dlqNotice, setDlqNotice] = useState('')

  const loadTimeline = () => {
    if (typeof actions?.eventsList !== 'function') return
    setEventsError('')
    void Promise.resolve(actions.eventsList({ limit: 50 })).then(
      (res) => {
        setEvents(Array.isArray(res?.events) ? res.events : [])
        setEventsLoaded(true)
      },
      (failure) => {
        setEventsLoaded(true)
        if (!isEventsUnavailableError(failure)) setEventsError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const loadDlq = () => {
    if (typeof actions?.eventsDlqList !== 'function') return
    setDlqError('')
    void Promise.resolve(actions.eventsDlqList({ limit: 50 })).then(
      (res) => {
        setDlq(Array.isArray(res?.items) ? res.items : [])
        setDlqLoaded(true)
      },
      (failure) => {
        setDlqLoaded(true)
        if (!isEventsUnavailableError(failure)) setDlqError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  useEffect(() => {
    if (store.unavailable) return
    if (tab === 'timeline' && !eventsLoaded) loadTimeline()
    if (tab === 'dlq' && !dlqLoaded) loadDlq()
  }, [tab, store.unavailable, eventsLoaded, dlqLoaded])

  const filteredWatches = useMemo(() => {
    const list = store.watches ?? []
    if (!ownerFilter) return list
    return list.filter(w => targetKeyOf(w.target) === ownerFilter)
  }, [store.watches, ownerFilter])

  const timelineKinds = useMemo(() => {
    const seen = new Set()
    for (const ev of events) {
      if (ev?.source?.kind) seen.add(ev.source.kind)
    }
    return [...seen]
  }, [events])

  const visibleEvents = useMemo(
    () => (kindFilter === 'all' ? events : events.filter(ev => ev?.source?.kind === kindFilter)),
    [events, kindFilter],
  )

  const handleRefresh = () => {
    void store.refresh()
    if (tab === 'timeline') loadTimeline()
    if (tab === 'dlq') loadDlq()
  }

  const head = h('div', { className: 'bt-la-sec-head bt-ev-head' },
    h('div', { className: 'bt-ev-head-left' },
      h('h3', null, t('Watches')),
      !store.unavailable
        ? h(Segmented, { label: t('Watches view'), value: tab }, [
            h('button', { key: 'watches', type: 'button', 'aria-pressed': tab === 'watches', onClick: () => setTab('watches') },
              filteredWatches.length > 0 ? t('Watches ({count})', { count: filteredWatches.length }) : t('Watches')),
            h('button', { key: 'timeline', type: 'button', 'aria-pressed': tab === 'timeline', onClick: () => setTab('timeline') }, t('Timeline')),
            h('button', { key: 'dlq', type: 'button', 'aria-pressed': tab === 'dlq', onClick: () => setTab('dlq') },
              dlq.length > 0 ? t('Dead letters ({count})', { count: dlq.length }) : t('Dead letters')),
          ])
        : null),
    !store.unavailable
      ? h('div', { className: 'bt-actions' },
          ownerFilter
            ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setOwnerFilter(null) }, t('Show all'))
            : null,
          h('button', {
            type: 'button',
            className: 'bt-mini bt-ev-act-btn',
            'aria-label': t('Refresh'),
            title: t('Refresh'),
            onClick: handleRefresh,
          }, h(RefreshIcon)),
          tab === 'watches' && !adding && !editing
            ? h('button', {
                type: 'button',
                className: 'bt-soft bt-soft-sm bt-with-icon',
                disabled: readOnly,
                onClick: () => { if (!readOnly) { setEditing(null); setAdding(true) } },
              }, h(PlusIcon), t('New watch'))
            : null)
      : null)

  if (!store.loaded) {
    return h('section', { className: 'bt-set-section bt-ev-section' },
      head,
      h('div', { className: 'bt-set-card' },
        h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…')))))
  }

  if (store.unavailable) {
    return h('section', { className: 'bt-set-section bt-ev-section', 'data-events-unavailable': '' },
      head,
      h('div', { className: 'bt-set-card bt-ev-empty' },
        h('span', { className: 'bt-ev-empty-mark', 'aria-hidden': true }, h(WatchIcon)),
        h('span', { className: 'bt-ev-empty-title' }, t('Watches are not enabled on this host'))))
  }

  if (store.error && store.watches.length === 0) {
    return h('section', { className: 'bt-set-section bt-ev-section' },
      head,
      h('div', { className: 'bt-set-card bt-ev-empty' },
        h('span', { className: 'bt-ev-empty-mark', 'aria-hidden': true }, h(WatchIcon)),
        h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, store.error),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void store.refresh() }, t('Retry'))))
  }

  return h('section', { className: 'bt-set-section bt-ev-section' },
    head,
    tab === 'watches'
      ? h(Fragment, null,
          (adding || editing) && !readOnly
            ? h(WatchForm, {
                key: editing?.id ?? 'new',
                watch: editing,
                start: ownerFilter ?? start,
                roster,
                actions,
                readOnly,
                onSaved: () => { setAdding(false); setEditing(null) },
                onCancel: () => { setAdding(false); setEditing(null) },
              })
            : null,
          filteredWatches.length === 0
            ? (!adding && !editing
                ? h('div', { className: 'bt-set-card' },
                    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No watches yet.'))))
                : null)
            : h('div', { className: 'bt-set-card' },
                filteredWatches.map(watch => h(WatchRow, {
                  key: watch.id,
                  watch,
                  roster,
                  actions,
                  readOnly,
                  onEdit: (targetWatch) => { setAdding(false); setEditing(targetWatch) },
                }))))
      : null,
    tab === 'timeline'
      ? h(Fragment, null,
          timelineKinds.length > 1
            ? h('div', { className: 'bt-ev-filters', role: 'group', 'aria-label': t('Filter by source') },
                h('button', { type: 'button', className: 'bt-ev-filter', 'aria-pressed': kindFilter === 'all', onClick: () => setKindFilter('all') }, t('All')),
                timelineKinds.map(kind => h('button', {
                  key: kind,
                  type: 'button',
                  className: 'bt-ev-filter',
                  'aria-pressed': kindFilter === kind,
                  onClick: () => setKindFilter(kind),
                }, kindLabel(kind))))
            : null,
          eventsError
            ? h('div', { className: 'bt-set-card' },
                h('div', { className: 'bt-set-row', role: 'alert' },
                  h('span', { className: 'bt-danger bt-set-hint' }, eventsError),
                  h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: loadTimeline }, t('Retry'))))
            : !eventsLoaded
              ? h('div', { className: 'bt-set-card' },
                  h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))))
              : visibleEvents.length === 0
                ? h('div', { className: 'bt-set-card' },
                    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No events recorded yet.'))))
                : h('div', { className: 'bt-set-card' },
                    visibleEvents.map(item => h(TimelineRow, { key: item.id, item, roster, actions }))))
      : null,
    tab === 'dlq'
      ? h(Fragment, null,
          dlqNotice ? h('div', { className: 'bt-set-hint bt-ev-dlq-notice', role: 'status' }, dlqNotice) : null,
          dlqError
            ? h('div', { className: 'bt-set-card' },
                h('div', { className: 'bt-set-row', role: 'alert' },
                  h('span', { className: 'bt-danger bt-set-hint' }, dlqError),
                  h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: loadDlq }, t('Retry'))))
            : !dlqLoaded
              ? h('div', { className: 'bt-set-card' },
                  h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('Loading…'))))
              : dlq.length === 0
                ? h('div', { className: 'bt-set-card' },
                    h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No dead letters.'))))
                : h('div', { className: 'bt-set-card' },
                    dlq.map(item => h(DeadLetterRow, {
                      key: item.id,
                      item,
                      roster,
                      actions,
                      readOnly,
                      onReplayed: (replayedId) => {
                        setDlq(prev => prev.filter(entry => entry.id !== replayedId))
                        setDlqNotice(t('Event replayed'))
                      },
                    }))))
      : null)
}

export const EVENTS_CSS = `
.bt-ev-section{display:flex;flex-direction:column;gap:10px}
.bt-ev-head{flex-wrap:wrap;gap:8px 12px}
.bt-ev-head-left{display:flex;align-items:center;flex-wrap:wrap;gap:10px;min-width:0}
.bt-ev-empty{align-items:center;gap:8px;padding:28px 20px;text-align:center}
.bt-ev-empty>*+*{border-top:0}
.bt-ev-empty-mark{width:40px;height:40px;border-radius:50%;corner-shape:round;background:var(--bt-hover);display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink-2)}
.bt-ev-empty-mark svg{width:18px;height:18px}
.bt-ev-empty-title{font-size:13.5px;line-height:20px;font-weight:500;color:var(--bt-ink-2)}
.bt-ev-row{gap:10px;align-items:center}
.bt-ev-row[data-status=disabled],.bt-ev-row[data-status=completed]{opacity:.68}
.bt-ev-row[data-busy]{opacity:.45}
.bt-ev-kind-ico{position:relative;flex:none;width:30px;height:30px;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center}
.bt-ev-kind-ico svg{width:15px;height:15px}
.bt-ev-dot{position:absolute;right:-2px;bottom:-2px;width:8px;height:8px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3);box-shadow:0 0 0 2px var(--bt-card)}
.bt-ev-dot[data-status=active]{background:var(--bt-green)}
.bt-ev-dot[data-status=paused]{background:var(--bt-warn)}
.bt-ev-dot[data-status=error]{background:var(--bt-danger)}
.bt-ev-copy{min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-ev-title-line{display:flex;align-items:center;flex-wrap:wrap;gap:6px;min-width:0}
.bt-ev-name{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-ev-status-tag[data-tone=good]{background:color-mix(in srgb,var(--bt-green) 14%,transparent);color:var(--bt-green)}
.bt-ev-status-tag[data-tone=muted]{background:var(--bt-hover);color:var(--bt-ink-3)}
.bt-ev-chip{display:inline-flex;align-items:center;padding:1px 6px;border-radius:999px;border:.5px solid var(--bt-line-2);background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px;line-height:15px;font-weight:500;white-space:nowrap}
.bt-ev-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ev-note{font-size:12px;line-height:16px;overflow-wrap:anywhere}
.bt-ev-note[data-tone=warn]{color:var(--bt-warn)}
.bt-ev-note[data-tone=error]{color:var(--bt-danger)}
.bt-ev-feedback{color:var(--bt-accent)}
.bt-ev-actions{flex:none;display:inline-flex;align-items:center;gap:4px}
.bt-ev-act-btn{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:26px;color:var(--bt-ink-3)}
.bt-ev-act-btn svg{width:14px;height:14px}
.bt-ev-act-btn[data-spinning] svg{animation:bt-plg-spin .8s linear infinite}
.bt-ev-del-btn[data-confirm]{padding:0 8px;background:color-mix(in srgb,var(--bt-danger) 12%,transparent);color:var(--bt-danger)}
.bt-ev-row-err{padding-top:6px;padding-bottom:8px}
.bt-ev-form>*+*{border-top:0}
.bt-ev-form .bt-ev-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.bt-ev-form .bt-ev-field-inline{flex-direction:row;align-items:center;justify-content:space-between;padding-top:22px}
.bt-ev-form .bt-input,.bt-ev-form .bt-sel{width:100%;max-width:none;height:34px;box-sizing:border-box;flex:none;margin:0}
.bt-ev-form .bt-seg{height:34px}
.bt-ev-form-opts{align-items:center}
.bt-ev-filters{display:flex;flex-wrap:wrap;gap:6px}
.bt-ev-filter{height:26px;padding:0 10px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-ev-filter:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-ev-filter[aria-pressed=true]{background:var(--bt-ink);color:var(--bt-main)}
.bt-ev-tl-row{width:100%;border:0;background:none;font:inherit;text-align:left;cursor:pointer;gap:8px;align-items:flex-start;transition:background-color .12s ease}
.bt-ev-tl-row:hover{background:color-mix(in srgb,var(--bt-hover) 65%,transparent)}
.bt-ev-tl-chev{flex:none;width:16px;height:18px;display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink-3);transition:transform .14s ease}
.bt-ev-tl-chev[data-open]{transform:rotate(90deg)}
.bt-ev-tl-summary{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.bt-ev-stamp{flex:none;font-size:11.5px;line-height:18px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ev-tl-detail{flex-direction:column;align-items:stretch;gap:8px;padding:10px 16px 12px 38px;background:color-mix(in srgb,var(--bt-hover) 45%,transparent)}
.bt-ev-tl-detail[data-trust=external_untrusted]{background:color-mix(in srgb,var(--bt-warn) 6%,var(--bt-card))}
.bt-ev-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 12px;margin:0;font-size:12px;line-height:16px}
.bt-ev-kv dt{color:var(--bt-ink-3)}
.bt-ev-kv dd{margin:0;color:var(--bt-ink-2);font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;overflow-wrap:anywhere;user-select:text}
.bt-ev-body{margin:0;padding:8px 10px;border-radius:8px;border:.5px solid var(--bt-line);background:var(--bt-card);color:var(--bt-ink);font-family:var(--bt-mono,ui-monospace,SFMono-Regular,Menlo,Consolas,monospace);font-size:11.5px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;user-select:text}
.bt-ev-dlq-row{gap:10px;align-items:center}
.bt-ev-dlq-notice{padding:0 2px;color:var(--bt-green)}
.bt-ev-trust{flex:none;display:inline-flex;align-items:center;gap:4px;padding:1px 7px;border-radius:999px;font-size:11px;line-height:15px;font-weight:500;white-space:nowrap;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-ev-trust svg{width:11px;height:11px;flex:none}
.bt-ev-trust[data-trust=external_untrusted]{background:color-mix(in srgb,var(--bt-warn) 16%,transparent);color:var(--bt-warn);box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--bt-warn) 35%,transparent)}
@media (max-width:600px){
  .bt-ev-form .bt-ev-field-inline{padding-top:4px}
}
@media (prefers-reduced-motion:reduce){
  .bt-ev-act-btn[data-spinning] svg{animation:none}
  .bt-ev-tl-chev{transition:none}
}
`
