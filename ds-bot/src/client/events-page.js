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
import { CloseIcon } from './icons.js'
import { Segmented, SelectMenu, Switch } from './ui/controls.js'
import { dateLocale, hostText, t } from './i18n.js'
import {
  DEFAULT_GITHUB_WATCH,
  DEFAULT_ROOM_EVENTS,
  DEFAULT_SESSION_EVENTS,
  DEFAULT_WATCH_INTERVALS,
  DEFAULT_WORK_EVENTS,
  GITHUB_WATCH_OPTIONS,
  HTTP_METHOD_OPTIONS,
  HTTP_MODE_OPTIONS,
  isExternalEventTrust,
  kindLabel,
  modeLabel,
  POLLING_KINDS,
  ROOM_EVENT_OPTIONS,
  SESSION_EVENT_OPTIONS,
  WATCH_KINDS,
  WATCH_MODES,
  WatchIcon,
  watchSourceSummary,
  watchTargetLabel,
  WORK_EVENT_OPTIONS,
} from './events-format.js'
import {
  getEventsSnapshot,
  isEventsUnavailableError,
  removeWatchFromStore,
  targetKeyOf,
  upsertWatchInStore,
  useEventsStore,
} from './events-store.js'

const SESSION_EVENT_SET = new Set(SESSION_EVENT_OPTIONS.map(([id]) => id))
const ROOM_EVENT_SET = new Set(ROOM_EVENT_OPTIONS.map(([id]) => id))
const WORK_EVENT_SET = new Set(WORK_EVENT_OPTIONS.map(([id]) => id))
const GITHUB_WATCH_SET = new Set(GITHUB_WATCH_OPTIONS.map(([id]) => id))
const HTTP_MODE_SET = new Set(HTTP_MODE_OPTIONS.map(([id]) => id))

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
  return [...new Set(
    String(raw ?? '')
      .split(/[\s,]+/)
      .map(item => item.trim())
      .filter(Boolean),
  )]
}

function normalizeSelectedOptions(raw, allowedSet, fallback) {
  if (!Array.isArray(raw) || raw.length === 0) return [...fallback]
  const filtered = [...new Set(raw.map(String).filter(item => allowedSet.has(item)))]
  return filtered.length > 0 ? filtered : [...fallback]
}

function toggleOption(options, current, id) {
  const has = current.includes(id)
  const nextSet = new Set(current)
  if (has) nextSet.delete(id)
  else nextSet.add(id)
  return options.map(([optId]) => optId).filter(optId => nextSet.has(optId))
}

function parseIntInRange(raw, min, max) {
  const text = String(raw ?? '').trim()
  if (text === '') return null
  const num = Number(text)
  if (!Number.isFinite(num)) return null
  const rounded = Math.round(num)
  return rounded >= min && rounded <= max ? rounded : null
}

function parsePrNumbers(raw) {
  const tokens = parseCsvList(raw).map(item => item.replace(/^#/, ''))
  const nums = []
  for (const token of tokens) {
    if (!/^\d+$/.test(token)) return null
    const n = Number(token)
    if (!Number.isSafeInteger(n) || n <= 0) return null
    if (!nums.includes(n)) nums.push(n)
  }
  return nums
}

function parseStatusCodes(raw) {
  const tokens = parseCsvList(raw)
  const nums = []
  for (const token of tokens) {
    if (!/^\d{3}$/.test(token)) return null
    const n = Number(token)
    if (n < 100 || n > 599) return null
    if (!nums.includes(n)) nums.push(n)
  }
  return nums
}

function isValidGithubRepo(raw) {
  const repo = String(raw ?? '').trim()
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return false
  const [owner, name] = repo.split('/')
  return owner !== '.' && owner !== '..' && name !== '.' && name !== '..'
}

function isValidHttpUrl(raw) {
  const trimmed = String(raw ?? '').trim()
  if (!trimmed) return false
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

function parseWorkTarget(raw, existingCfg = {}) {
  const clean = String(raw ?? '').trim().replace(/^#/, '')
  if (!clean) return {}
  if (/^W\d+$/i.test(clean)) {
    const workRef = clean.toUpperCase()
    const keepId = existingCfg.workId && String(existingCfg.workRef ?? '').toUpperCase() === workRef
      ? existingCfg.workId
      : ''
    return {
      workRef,
      ...(keepId ? { workId: keepId } : {}),
    }
  }
  return { workId: clean }
}

function pickPreserved(cfg, keys) {
  if (!cfg || typeof cfg !== 'object') return {}
  const out = {}
  for (const key of keys) {
    if (cfg[key] !== undefined) out[key] = cfg[key]
  }
  return out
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
  const pushMatch = cfg.match && typeof cfg.match === 'object' ? cfg.match : cfg
  const kind = watch?.kind ?? 'github'
  const firstBot = roster?.bots?.[0]?.id ?? ''
  const firstRoom = roster?.rooms?.[0]?.id ?? ''
  const githubPrs = Array.isArray(cfg.prNumbers) && cfg.prNumbers.length > 0
    ? cfg.prNumbers.join(', ')
    : (cfg.prNumber !== undefined && cfg.prNumber !== null ? String(cfg.prNumber) : '')
  const httpExpectedStatus = Array.isArray(cfg.expectedStatus) && cfg.expectedStatus.length > 0
    ? cfg.expectedStatus.join(', ')
    : (cfg.expectedStatus !== undefined && cfg.expectedStatus !== null ? String(cfg.expectedStatus) : '')
  return {
    name: watch?.name ?? '',
    kind,
    targetKey: watch ? targetKeyOf(watch.target) : defaultTargetKey(start, roster),
    mode: watch?.mode ?? 'wake',
    persistent: watch ? watch.persistent !== false : true,
    enabled: watch ? watch.enabled !== false : true,
    intervalSec: String(watch?.intervalSec ?? DEFAULT_WATCH_INTERVALS[kind] ?? 60),
    // Kind-specific fields aligned with backend `probes.js`, `internal.js`, and `router.js`.
    sessionBotId: cfg.botId ?? firstBot,
    sessionEvents: normalizeSelectedOptions(cfg.events, SESSION_EVENT_SET, DEFAULT_SESSION_EVENTS),
    sessionIgnoreSelf: cfg.ignoreSelf !== false,
    roomId: cfg.roomId ?? firstRoom,
    roomEvents: normalizeSelectedOptions(cfg.events, ROOM_EVENT_SET, DEFAULT_ROOM_EVENTS),
    roomIgnoreSelf: cfg.ignoreSelf !== false,
    workRef: cfg.workRef ?? cfg.workId ?? '',
    workEvents: normalizeSelectedOptions(cfg.events, WORK_EVENT_SET, DEFAULT_WORK_EVENTS),
    workStaleAfterSec: String(cfg.staleAfterSec ?? 300),
    githubRepo: cfg.repo ?? '',
    githubPrs,
    githubWatch: normalizeSelectedOptions(cfg.watch, GITHUB_WATCH_SET, DEFAULT_GITHUB_WATCH),
    httpUrl: cfg.url ?? '',
    httpMethod: String(cfg.method ?? 'GET').toUpperCase() === 'HEAD' ? 'HEAD' : 'GET',
    httpMode: HTTP_MODE_SET.has(cfg.mode) ? cfg.mode : 'both',
    httpExpectedStatus,
    folderPath: cfg.path ?? '',
    folderExtensions: Array.isArray(cfg.extensions) ? cfg.extensions.join(', ') : '',
    folderIgnore: Array.isArray(cfg.ignore) ? cfg.ignore.join(', ') : '',
    folderMaxDepth: String(cfg.maxDepth ?? 6),
    folderMaxFiles: String(cfg.maxFiles ?? 2000),
    mailFrom: cfg.from ?? '',
    mailSubject: cfg.subject ?? '',
    mailFolder: cfg.folder ?? 'INBOX',
    mailUnreadOnly: cfg.unreadOnly !== false,
    pushSourceId: pushMatch.sourceId ?? '',
    pushThreadKey: pushMatch.threadKey ?? '',
    pushEventTypes: Array.isArray(pushMatch.eventTypes) ? pushMatch.eventTypes.join(', ') : '',
    pushKeywords: Array.isArray(pushMatch.keywords) ? pushMatch.keywords.join(', ') : '',
    watchdogBotId: watch ? (cfg.botId ?? cfg.targetBotId ?? '') : firstBot,
    watchdogWorkRef: cfg.workRef ?? cfg.workId ?? '',
    watchdogStaleAfterSec: String(cfg.staleAfterSec ?? cfg.timeoutSec ?? 300),
  }
}

function buildConfig(draft, existingWatch = null) {
  const existingCfg = existingWatch && existingWatch.kind === draft.kind && existingWatch.config && typeof existingWatch.config === 'object'
    ? existingWatch.config
    : {}
  const shared = pickPreserved(existingCfg, ['fastPath', 'mandate'])
  switch (draft.kind) {
    case 'session':
      return {
        ...shared,
        botId: draft.sessionBotId,
        events: [...draft.sessionEvents],
        ignoreSelf: Boolean(draft.sessionIgnoreSelf),
      }
    case 'room':
      return {
        ...shared,
        roomId: draft.roomId,
        events: [...draft.roomEvents],
        ignoreSelf: Boolean(draft.roomIgnoreSelf),
      }
    case 'work': {
      const workTarget = parseWorkTarget(draft.workRef, existingCfg)
      const staleAfterSec = parseIntInRange(draft.workStaleAfterSec, 1, 86_400) ?? 300
      return {
        ...shared,
        ...workTarget,
        events: [...draft.workEvents],
        ...(draft.workEvents.includes('stale') ? { staleAfterSec } : {}),
      }
    }
    case 'github': {
      const prNumbers = parsePrNumbers(draft.githubPrs) ?? []
      return {
        ...shared,
        ...pickPreserved(existingCfg, ['apiBase', 'tokenSecret', 'approvedOrigin', 'secretApprovedBy', 'maxPrs', 'ignoreActors', 'ignoreSelf', 'includeCommitStatus']),
        repo: draft.githubRepo.trim(),
        watch: [...draft.githubWatch],
        prNumbers,
      }
    }
    case 'http': {
      const statusCodes = parseStatusCodes(draft.httpExpectedStatus) ?? []
      const nextUrl = draft.httpUrl.trim()
      let sameOrigin = false
      if (existingCfg.url) {
        try {
          const prevOrigin = new URL(String(existingCfg.url).trim()).origin
          const nextOrigin = new URL(nextUrl).origin
          sameOrigin = prevOrigin !== 'null' && prevOrigin === nextOrigin
        } catch {
          sameOrigin = false
        }
      }
      const preservedKeys = sameOrigin
        ? ['headers', 'authSecret', 'approvedOrigin', 'secretApprovedBy', 'maxBodyBytes']
        : ['maxBodyBytes']
      return {
        ...shared,
        ...pickPreserved(existingCfg, preservedKeys),
        url: nextUrl,
        method: draft.httpMethod === 'HEAD' ? 'HEAD' : 'GET',
        mode: HTTP_MODE_SET.has(draft.httpMode) ? draft.httpMode : 'both',
        expectedStatus: statusCodes.length > 0 ? statusCodes : null,
      }
    }
    case 'folder': {
      const extensions = [...new Set(
        parseCsvList(draft.folderExtensions)
          .map(ext => ext.toLowerCase())
          .map(ext => (ext.startsWith('.') ? ext : `.${ext}`)),
      )]
      const ignore = parseCsvList(draft.folderIgnore)
      const maxDepth = parseIntInRange(draft.folderMaxDepth, 1, 12) ?? 6
      const maxFiles = parseIntInRange(draft.folderMaxFiles, 10, 10_000) ?? 2000
      return {
        ...shared,
        ...pickPreserved(existingCfg, ['maxVisitedEntries', 'maxWalkMs']),
        path: draft.folderPath.trim(),
        extensions,
        ignore,
        maxDepth,
        maxFiles,
      }
    }
    case 'mail':
      return {
        ...shared,
        ...pickPreserved(existingCfg, ['account', 'limit']),
        ...(draft.mailFrom.trim() !== '' ? { from: draft.mailFrom.trim() } : {}),
        ...(draft.mailSubject.trim() !== '' ? { subject: draft.mailSubject.trim() } : {}),
        folder: draft.mailFolder.trim() || 'INBOX',
        ...((!draft.mailUnreadOnly || existingCfg.unreadOnly !== undefined) ? { unreadOnly: Boolean(draft.mailUnreadOnly) } : {}),
      }
    case 'push': {
      const prevMatch = existingCfg.match && typeof existingCfg.match === 'object' ? existingCfg.match : {}
      const sourceId = draft.pushSourceId.trim()
      const threadKey = draft.pushThreadKey.trim()
      const eventTypes = parseCsvList(draft.pushEventTypes)
      const keywords = parseCsvList(draft.pushKeywords)
      return {
        ...shared,
        ...pickPreserved(existingCfg, ['speculative']),
        match: {
          ...pickPreserved(prevMatch, ['sourceKind', 'actorsAllow']),
          ...(sourceId !== '' ? { sourceId } : {}),
          ...(threadKey !== '' ? { threadKey } : {}),
          ...(eventTypes.length > 0 ? { eventTypes } : {}),
          ...(keywords.length > 0 ? { keywords } : {}),
        },
      }
    }
    case 'watchdog': {
      const workTarget = parseWorkTarget(draft.watchdogWorkRef, existingCfg)
      const staleAfterSec = parseIntInRange(draft.watchdogStaleAfterSec, 1, 86_400) ?? 300
      return {
        ...shared,
        ...(draft.watchdogBotId ? { botId: draft.watchdogBotId } : {}),
        ...workTarget,
        staleAfterSec,
      }
    }
    default:
      return {}
  }
}

function isConfigValid(draft) {
  switch (draft.kind) {
    case 'session':
      return draft.sessionBotId !== '' && draft.sessionEvents.length > 0
    case 'room':
      return draft.roomId !== '' && draft.roomEvents.length > 0
    case 'work':
      return draft.workRef.trim().replace(/^#/, '') !== ''
        && draft.workEvents.length > 0
        && (!draft.workEvents.includes('stale') || parseIntInRange(draft.workStaleAfterSec, 1, 86_400) !== null)
    case 'github':
      return isValidGithubRepo(draft.githubRepo)
        && draft.githubWatch.length > 0
        && parsePrNumbers(draft.githubPrs) !== null
    case 'http':
      return isValidHttpUrl(draft.httpUrl)
        && HTTP_MODE_SET.has(draft.httpMode)
        && parseStatusCodes(draft.httpExpectedStatus) !== null
    case 'folder':
      return draft.folderPath.trim() !== ''
        && parseIntInRange(draft.folderMaxDepth, 1, 12) !== null
        && parseIntInRange(draft.folderMaxFiles, 10, 10_000) !== null
    case 'mail':
      return draft.mailFrom.trim() !== '' || draft.mailSubject.trim() !== '' || draft.mailFolder.trim() !== ''
    case 'push':
      return draft.pushSourceId.trim() !== ''
        || draft.pushThreadKey.trim() !== ''
        || parseCsvList(draft.pushEventTypes).length > 0
        || parseCsvList(draft.pushKeywords).length > 0
    case 'watchdog':
      return parseIntInRange(draft.watchdogStaleAfterSec, 1, 86_400) !== null
    default:
      return true
  }
}

function ToggleChips({ label, options, value, disabled = false, onChange }) {
  return h('div', { className: 'bt-ev-field' },
    h('span', { className: 'bt-bs-label' }, label),
    h('div', { className: 'bt-ev-filters bt-ev-chips', role: 'group', 'aria-label': label },
      options.map(([id, text]) => {
        const selected = value.includes(id)
        return h('button', {
          key: id,
          type: 'button',
          className: 'bt-ev-filter',
          'data-option': id,
          'aria-pressed': selected,
          disabled,
          onClick: () => onChange(toggleOption(options, value, id)),
        }, t(text))
      })))
}

function WatchForm({ watch = null, start, roster, actions, readOnly = false, onSaved, onCancel }) {
  const [draft, setDraft] = useState(() => initialDraft(watch, start, roster))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const formRef = useRef(null)

  const set = patch => setDraft(prev => ({ ...prev, ...patch }))
  const targetOptions = useMemo(() => {
    const groups = []
    if (draft.mode === 'notify') {
      groups.push({ group: t('User'), options: [{ value: '', label: t('User inbox') }] })
    }
    if ((roster?.bots?.length ?? 0) > 0) {
      groups.push({ group: t('Bots'), options: roster.bots.map(bot => ({ value: `bot:${bot.id}`, label: bot.name })) })
    }
    if ((roster?.rooms?.length ?? 0) > 0) {
      groups.push({ group: t('Group chats'), options: roster.rooms.map(room => ({ value: `room:${room.id}`, label: room.name })) })
    }
    return groups
  }, [draft.mode, roster?.bots, roster?.rooms])

  const botOptions = useMemo(
    () => (roster?.bots ?? []).map(bot => ({ value: bot.id, label: bot.name })),
    [roster?.bots],
  )
  const watchdogBotOptions = useMemo(
    () => [{ value: '', label: t('Any Bot') }, ...botOptions],
    [botOptions],
  )
  const roomOptions = useMemo(
    () => (roster?.rooms ?? []).map(room => ({ value: room.id, label: room.name })),
    [roster?.rooms],
  )

  const target = targetFromKey(draft.targetKey)
  const needsInterval = POLLING_KINDS.has(draft.kind) || (draft.kind === 'work' && draft.workEvents.includes('stale'))
  const minInterval = draft.kind === 'watchdog' || draft.kind === 'work' ? 2 : 5
  const maxInterval = draft.kind === 'watchdog' || draft.kind === 'work' ? 3_600 : 86_400
  const intervalNum = parseIntInRange(draft.intervalSec, minInterval, maxInterval)
  const validInterval = !needsInterval || intervalNum !== null
  const validTarget = target !== null || draft.mode === 'notify'
  const canSubmit = !busy && !readOnly && draft.name.trim() !== '' && validTarget && isConfigValid(draft) && validInterval

  const changeKind = (nextKind) => {
    setDraft((prev) => {
      const prevDefault = String(DEFAULT_WATCH_INTERVALS[prev.kind] ?? 60)
      const nextDefault = String(DEFAULT_WATCH_INTERVALS[nextKind] ?? 60)
      return {
        ...prev,
        kind: nextKind,
        ...(prev.intervalSec === prevDefault ? { intervalSec: nextDefault } : {}),
      }
    })
  }

  const changeMode = (nextMode) => {
    setDraft(prev => ({
      ...prev,
      mode: nextMode,
      ...(nextMode !== 'notify' && prev.targetKey === '' ? { targetKey: defaultTargetKey(start, roster) } : {}),
    }))
  }

  const submit = (event) => {
    event.preventDefault()
    if (!canSubmit || typeof actions?.eventsWatchSave !== 'function') return
    setBusy(true)
    setError('')
    const payload = {
      ...(watch?.id ? { id: watch.id } : {}),
      name: draft.name.trim(),
      kind: draft.kind,
      enabled: watch?.id ? watch.enabled !== false : draft.enabled,
      persistent: draft.persistent,
      mode: draft.mode,
      target,
      ...(needsInterval ? { intervalSec: intervalNum } : {}),
      config: buildConfig(draft, watch),
    }
    void Promise.resolve(actions.eventsWatchSave(payload)).then(
      (res) => {
        if (mountedRef.current) setBusy(false)
        if (res?.watch) upsertWatchInStore(res.watch)
        onSaved?.(res?.watch ?? null)
      },
      (failure) => {
        if (!mountedRef.current) return
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const kindFields = () => {
    switch (draft.kind) {
      case 'session':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'session' },
            h('div', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Watched Bot')),
              h(SelectMenu, {
                'aria-label': t('Watched Bot'),
                value: draft.sessionBotId,
                options: botOptions,
                disabled: readOnly,
                onChange: sessionBotId => set({ sessionBotId }),
              })),
            h('div', { className: 'bt-ev-field bt-ev-field-inline' },
              h('span', { className: 'bt-bs-label' }, t('Ignore self')),
              h(Switch, { on: draft.sessionIgnoreSelf, label: t('Ignore self'), disabled: readOnly, onChange: sessionIgnoreSelf => set({ sessionIgnoreSelf }) }))),
          h(ToggleChips, {
            label: t('Events'),
            options: SESSION_EVENT_OPTIONS,
            value: draft.sessionEvents,
            disabled: readOnly,
            onChange: sessionEvents => set({ sessionEvents }),
          }))
      case 'room':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'room' },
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
              h('span', { className: 'bt-bs-label' }, t('Ignore self')),
              h(Switch, { on: draft.roomIgnoreSelf, label: t('Ignore self'), disabled: readOnly, onChange: roomIgnoreSelf => set({ roomIgnoreSelf }) }))),
          h(ToggleChips, {
            label: t('Events'),
            options: ROOM_EVENT_OPTIONS,
            value: draft.roomEvents,
            disabled: readOnly,
            onChange: roomEvents => set({ roomEvents }),
          }))
      case 'work':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'work' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Work ID')),
              h('input', {
                className: 'bt-input',
                value: draft.workRef,
                placeholder: 'W12',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ workRef: event.target.value }),
              })),
            draft.workEvents.includes('stale')
              ? h('label', { className: 'bt-ev-field' },
                  h('span', { className: 'bt-bs-label' }, t('Stale after (seconds)')),
                  h('input', {
                    className: 'bt-input',
                    type: 'number',
                    min: 1,
                    max: 86_400,
                    value: draft.workStaleAfterSec,
                    disabled: readOnly,
                    onChange: event => set({ workStaleAfterSec: event.target.value }),
                  }))
              : h('div', { className: 'bt-ev-field' })),
          h(ToggleChips, {
            label: t('Events'),
            options: WORK_EVENT_OPTIONS,
            value: draft.workEvents,
            disabled: readOnly,
            onChange: workEvents => set({ workEvents }),
          }))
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
              h('span', { className: 'bt-bs-label' }, t('PR numbers')),
              h('input', {
                className: 'bt-input',
                value: draft.githubPrs,
                placeholder: '123, 456',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ githubPrs: event.target.value }),
              }))),
          h(ToggleChips, {
            label: t('Signals'),
            options: GITHUB_WATCH_OPTIONS,
            value: draft.githubWatch,
            disabled: readOnly,
            onChange: githubWatch => set({ githubWatch }),
          }))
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
          h('div', { className: 'bt-set-form-row' },
            h('div', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Method')),
              h(SelectMenu, {
                'aria-label': t('Method'),
                value: draft.httpMethod,
                options: HTTP_METHOD_OPTIONS.map(([id, label]) => ({ value: id, label })),
                disabled: readOnly,
                onChange: httpMethod => set({ httpMethod }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Expected status')),
              h('input', {
                className: 'bt-input',
                value: draft.httpExpectedStatus,
                placeholder: '200, 204',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ httpExpectedStatus: event.target.value }),
              }))))
      case 'folder':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'folder' },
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
              h('span', { className: 'bt-bs-label' }, t('File extensions')),
              h('input', {
                className: 'bt-input',
                value: draft.folderExtensions,
                placeholder: '.md, .ts',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ folderExtensions: event.target.value }),
              }))),
          h('div', { className: 'bt-ev-form-row-3' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Ignore')),
              h('input', {
                className: 'bt-input',
                value: draft.folderIgnore,
                placeholder: 'dist, tmp',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ folderIgnore: event.target.value }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Folder depth')),
              h('input', {
                className: 'bt-input',
                type: 'number',
                min: 1,
                max: 12,
                value: draft.folderMaxDepth,
                disabled: readOnly,
                onChange: event => set({ folderMaxDepth: event.target.value }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Max files')),
              h('input', {
                className: 'bt-input',
                type: 'number',
                min: 10,
                max: 10_000,
                value: draft.folderMaxFiles,
                disabled: readOnly,
                onChange: event => set({ folderMaxFiles: event.target.value }),
              }))))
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
          h('div', { className: 'bt-set-form-row' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Mailbox folder')),
              h('input', {
                className: 'bt-input',
                value: draft.mailFolder,
                placeholder: 'INBOX',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ mailFolder: event.target.value }),
              })),
            h('div', { className: 'bt-ev-field bt-ev-field-inline' },
              h('span', { className: 'bt-bs-label' }, t('Unread only')),
              h(Switch, { on: draft.mailUnreadOnly, label: t('Unread only'), disabled: readOnly, onChange: mailUnreadOnly => set({ mailUnreadOnly }) }))))
      case 'push':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'push' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Source ID')),
              h('input', {
                className: 'bt-input',
                value: draft.pushSourceId,
                placeholder: 'deploy-hook',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ pushSourceId: event.target.value }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Thread key')),
              h('input', {
                className: 'bt-input',
                value: draft.pushThreadKey,
                placeholder: 'release/main',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ pushThreadKey: event.target.value }),
              }))),
          h('div', { className: 'bt-set-form-row' },
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Event types')),
              h('input', {
                className: 'bt-input',
                value: draft.pushEventTypes,
                placeholder: 'deploy.failed, alert',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ pushEventTypes: event.target.value }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Keywords')),
              h('input', {
                className: 'bt-input',
                value: draft.pushKeywords,
                placeholder: 'error, timeout',
                disabled: readOnly,
                spellCheck: false,
                onChange: event => set({ pushKeywords: event.target.value }),
              }))))
      case 'watchdog':
        return h(Fragment, null,
          h('div', { className: 'bt-set-form-row', 'data-watch-config': 'watchdog' },
            h('div', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Watched Bot')),
              h(SelectMenu, {
                'aria-label': t('Watched Bot'),
                value: draft.watchdogBotId,
                options: watchdogBotOptions,
                disabled: readOnly,
                onChange: watchdogBotId => set({ watchdogBotId }),
              })),
            h('label', { className: 'bt-ev-field' },
              h('span', { className: 'bt-bs-label' }, t('Stale after (seconds)')),
              h('input', {
                className: 'bt-input',
                type: 'number',
                min: 1,
                max: 86_400,
                value: draft.watchdogStaleAfterSec,
                disabled: readOnly,
                onChange: event => set({ watchdogStaleAfterSec: event.target.value }),
              }))),
          h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Work ID')),
            h('input', {
              className: 'bt-input',
              value: draft.watchdogWorkRef,
              placeholder: 'W12',
              disabled: readOnly,
              spellCheck: false,
              onChange: event => set({ watchdogWorkRef: event.target.value }),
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
          maxLength: 100,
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
          disabled: readOnly || Boolean(watch),
          onChange: changeKind,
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
            onClick: () => changeMode(id),
          }, t(label)))))),
    kindFields(),
    h('div', { className: 'bt-set-form-row bt-ev-form-opts' },
      needsInterval
        ? h('label', { className: 'bt-ev-field' },
            h('span', { className: 'bt-bs-label' }, t('Interval (seconds)')),
            h('input', {
              className: 'bt-input',
              type: 'number',
              min: minInterval,
              max: maxInterval,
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
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(timer)
  }, [confirming])

  const locked = readOnly || busy || polling

  const toggle = (nextEnabled) => {
    if (locked || typeof actions?.eventsWatchToggle !== 'function') return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsWatchToggle(watch.id, nextEnabled)).then(
      (res) => {
        if (res?.watch && getEventsSnapshot().watches.some(w => w.id === watch.id)) {
          upsertWatchInStore(res.watch)
        }
        if (!mountedRef.current) return
        setBusy(false)
      },
      (failure) => {
        if (!mountedRef.current) return
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const resume = () => {
    if (locked || typeof actions?.eventsWatchResume !== 'function') return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsWatchResume(watch.id)).then(
      (res) => {
        if (res?.watch && getEventsSnapshot().watches.some(w => w.id === watch.id)) {
          upsertWatchInStore(res.watch)
        }
        if (!mountedRef.current) return
        setBusy(false)
      },
      (failure) => {
        if (!mountedRef.current) return
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const poll = () => {
    if (locked || typeof actions?.eventsWatchPoll !== 'function') return
    setConfirming(false)
    setPolling(true)
    setError('')
    setFeedback(null)
    void Promise.resolve(actions.eventsWatchPoll(watch.id)).then(
      (res) => {
        if (res?.watch && getEventsSnapshot().watches.some(w => w.id === watch.id)) {
          upsertWatchInStore(res.watch)
        }
        if (!mountedRef.current) return
        setPolling(false)
        if (res?.ok === false) {
          const detail = res.error ?? res.reason
          setError(detail ? hostText(String(detail)) : t('Check failed'))
          return
        }
        if (res?.skipped) {
          setFeedback(typeof res.skipped === 'string'
            ? t('Check skipped ({reason})', { reason: res.skipped })
            : t('Check skipped'))
          return
        }
        const emitted = Number(res?.emitted ?? 0)
        setFeedback(emitted === 1 ? t('Triggered 1 event') : emitted > 1 ? t('Triggered {count} events', { count: emitted }) : t('No new events'))
      },
      (failure) => {
        if (!mountedRef.current) return
        setPolling(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const remove = () => {
    if (locked || typeof actions?.eventsWatchDelete !== 'function') return
    if (!confirming) { setConfirming(true); return }
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsWatchDelete(watch.id)).then(
      () => { removeWatchFromStore(watch.id) },
      (failure) => {
        if (!mountedRef.current) return
        setBusy(false)
        setConfirming(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const source = watchSourceSummary(watch, roster)
  const targetName = watchTargetLabel(watch.target, roster)
  const targetInSource = Boolean(targetName) && (source === targetName || source.startsWith(`${targetName} · `))
  const lastAt = formatStamp(watch.lastEventAt)
  const sourceBase = source || kindLabel(watch.kind)
  const routePart = targetName && !targetInSource ? `${sourceBase} → ${targetName}` : sourceBase
  const metaParts = [routePart, lastAt].filter(Boolean)

  return h(Fragment, null,
    h('div', {
      className: 'bt-set-row bt-ev-row',
      'data-watch-id': watch.id,
      'data-status': watch.status,
      'data-busy': busy || undefined,
    },
    h('span', { className: 'bt-ev-kind-ico', 'data-status': watch.status, 'aria-hidden': true },
      kindIcon(watch.kind)),
    h('span', { className: 'bt-set-copy bt-ev-copy' },
      h('span', { className: 'bt-ev-title-line' },
        h('span', { className: 'bt-ev-name' }, watch.name),
        watch.status === 'active' || watch.status === 'paused' || watch.status === 'error'
          ? h('span', { className: 'bt-ev-dot', 'data-status': watch.status, 'aria-hidden': true })
          : null),
      h('span', { className: 'bt-set-hint bt-ev-meta' }, metaParts.join(' · ')),
      watch.status === 'paused' && watch.pauseReason
        ? h('span', { className: 'bt-ev-note', 'data-tone': 'warn' }, watch.pauseReason)
        : watch.lastError
          ? h('span', { className: 'bt-ev-note', 'data-tone': 'error' }, watch.lastError)
          : null,
      feedback ? h('span', { className: 'bt-set-hint bt-ev-feedback' }, feedback) : null),
    h('span', { className: 'bt-ev-actions' },
      watch.status === 'paused' || watch.status === 'error'
        ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: locked,
            onClick: resume,
          }, h(ResumeIcon), t('Resume'))
        : h(Switch, {
            on: watch.enabled === true,
            label: watch.enabled ? t('Disable watch') : t('Enable watch'),
            disabled: locked,
            onChange: toggle,
          }),
      h('button', {
        type: 'button',
        className: 'bt-mini bt-ev-act-btn',
        disabled: locked,
        'data-spinning': polling || undefined,
        'aria-label': t('Check now'),
        title: t('Check now'),
        onClick: poll,
      }, h(RefreshIcon)),
      h('button', {
        type: 'button',
        className: 'bt-mini bt-ev-act-btn',
        disabled: locked,
        'aria-label': t('Edit watch'),
        title: t('Edit watch'),
        onClick: () => { if (!locked) onEdit(watch) },
      }, h(PencilIcon)),
      h('button', {
        type: 'button',
        className: 'bt-mini bt-ev-act-btn bt-ev-del-btn',
        'data-confirm': confirming || undefined,
        disabled: locked,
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
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const toggle = () => {
    const next = !open
    setOpen(next)
    if (next && detail === null && !loading && typeof actions?.eventsRead === 'function') {
      setLoading(true)
      setLoadError('')
      void Promise.resolve(actions.eventsRead(item.id)).then(
        (res) => {
          if (!mountedRef.current) return
          setLoading(false)
          if (res?.event) setDetail(res.event)
        },
        (failure) => {
          if (!mountedRef.current) return
          setLoading(false)
          setLoadError(hostText(failure?.message ?? String(failure)))
        },
      )
    }
  }

  const env = detail ?? item
  const isExternal = isExternalEventTrust(env)
  const trustTone = isExternal ? 'external_untrusted' : 'internal'
  const sourceLabel = [
    env.source?.name || (env.source?.kind ? kindLabel(env.source.kind) : ''),
    env.eventType || '',
  ].filter(Boolean).join(' · ')
  const targetName = watchTargetLabel(env.target, roster)
  const routeLine = targetName ? (sourceLabel ? `${sourceLabel} → ${targetName}` : `→ ${targetName}`) : sourceLabel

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
        h('span', { className: 'bt-ev-name' }, env.title || env.eventType || t('Event'))),
      env.summary ? h('span', { className: 'bt-set-hint bt-ev-tl-summary' }, env.summary) : null,
      routeLine ? h('span', { className: 'bt-set-hint bt-ev-meta' }, routeLine) : null),
    h('span', { className: 'bt-ev-tl-trail' },
      h('span', { className: 'bt-ev-trust', 'data-trust': trustTone },
        isExternal ? h(ShieldIcon) : null,
        isExternal ? t('External source') : t('Internal event')),
      h('span', { className: 'bt-ev-stamp' }, formatStamp(env.createdAt)))),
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
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const env = item.event ?? item.envelope ?? null
  const sourceKind = String(env?.source?.kind ?? item.source?.kind ?? item.sourceKind ?? item.watchKind ?? '').trim()
  const sourceName = String(env?.source?.name ?? item.source?.name ?? item.sourceName ?? item.watchName ?? '').trim()
  const isExternal = isExternalEventTrust({
    trust: env?.trust ?? item.trust,
    actorTrusted: env?.source?.actorTrusted ?? item.source?.actorTrusted ?? item.actorTrusted,
    sourceKind,
  })
  const title = [
    env?.title,
    item.title,
    item.summary,
    item.watchName,
    sourceKind ? kindLabel(sourceKind) : '',
    item.eventType,
    item.id,
  ].find(value => typeof value === 'string' && value.trim() !== '') || String(item.id ?? '')
  const rawSummary = env?.summary ?? item.summary ?? ''
  const summary = rawSummary && rawSummary !== title ? rawSummary : ''
  const primaryReason = item.error ?? item.reason ?? item.pauseReason ?? item.lastError ?? ''
  const pauseNote = item.pauseReason && item.pauseReason !== primaryReason ? item.pauseReason : ''
  const reason = [primaryReason, pauseNote].filter(Boolean).join(' · ')
  const attempts = Number(item.attempts ?? item.retryCount ?? 0)
  const targetName = watchTargetLabel(item.target ?? env?.target, roster)
  const sourceLabel = sourceName && sourceName !== title
    ? (sourceKind && sourceName !== kindLabel(sourceKind) ? `${kindLabel(sourceKind)} · ${sourceName}` : sourceName)
    : (sourceKind ? kindLabel(sourceKind) : '')
  const headPart = [sourceLabel, item.mode ? modeLabel(item.mode) : ''].filter(Boolean).join(' · ')
  const routePart = targetName ? (headPart ? `${headPart} → ${targetName}` : `→ ${targetName}`) : headPart
  const metaParts = [
    routePart,
    attempts > 0 ? t('{count} attempts', { count: attempts }) : '',
    formatStamp(item.time ?? item.failedAt ?? item.updatedAt ?? item.createdAt),
  ].filter(Boolean)

  const replay = () => {
    if (readOnly || busy || typeof actions?.eventsDlqReplay !== 'function') return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.eventsDlqReplay(item.id)).then(
      (res) => {
        if (!mountedRef.current) return
        setBusy(false)
        if (res?.replayed === true) {
          onReplayed?.(item.id)
          return
        }
        const detail = res?.error || res?.reason
        setError(detail
          ? hostText(String(detail))
          : (res?.outcome
              ? t('Event was not replayed ({outcome})', { outcome: String(res.outcome) })
              : t('Event could not be replayed')))
      },
      (failure) => {
        if (!mountedRef.current) return
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      },
    )
  }

  return h(Fragment, null,
    h('div', { className: 'bt-set-row bt-ev-dlq-row', 'data-dlq-id': item.id, 'data-trust': isExternal ? 'external_untrusted' : 'internal', 'data-busy': busy || undefined },
      h('span', { className: 'bt-set-copy bt-ev-copy' },
        h('span', { className: 'bt-ev-title-line' },
          h('span', { className: 'bt-ev-name' }, title)),
        summary ? h('span', { className: 'bt-set-hint bt-ev-tl-summary' }, summary) : null,
        reason ? h('span', { className: 'bt-ev-note', 'data-tone': 'error' }, reason) : null,
        metaParts.length > 0 ? h('span', { className: 'bt-set-hint bt-ev-meta' }, metaParts.join(' · ')) : null),
      h('span', { className: 'bt-ev-dlq-trail' },
        isExternal ? h('span', { className: 'bt-ev-trust', 'data-trust': 'external_untrusted' }, h(ShieldIcon), t('External source')) : null,
        h('button', {
          type: 'button',
          className: 'bt-soft bt-soft-sm bt-with-icon',
          disabled: busy || readOnly,
          onClick: replay,
        }, h(RefreshIcon), busy ? t('Replaying…') : t('Replay')))),
    error ? h('div', { className: 'bt-set-row bt-ev-row-err', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, error)) : null)
}

export function EventsPage({ roster, actions, start = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const store = useEventsStore(actions)
  const isFilterStart = typeof start === 'string' && (start.startsWith('bot:') || start.startsWith('room:'))
  const [ownerFilter, setOwnerFilter] = useState(() => (isFilterStart ? start : null))
  const [tab, setTab] = useState('watches')
  const [adding, setAdding] = useState(() => start === 'new' && !readOnly)
  const [editingId, setEditingId] = useState(null)
  const editing = useMemo(
    () => (editingId ? (store.watches ?? []).find(w => w.id === editingId) ?? null : null),
    [editingId, store.watches],
  )
  useEffect(() => {
    if (editingId !== null && editing === null) setEditingId(null)
  }, [editingId, editing])

  const [events, setEvents] = useState([])
  const [eventsLoaded, setEventsLoaded] = useState(false)
  const [eventsError, setEventsError] = useState('')
  const [kindFilter, setKindFilter] = useState('all')

  const [dlq, setDlq] = useState([])
  const [dlqLoaded, setDlqLoaded] = useState(false)
  const [dlqError, setDlqError] = useState('')
  const [dlqNotice, setDlqNotice] = useState('')

  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  const formSessionRef = useRef(0)
  const timelineReqRef = useRef(0)
  const dlqReqRef = useRef(0)
  const prevStartRef = useRef(start)
  useEffect(() => {
    if (prevStartRef.current === start) return
    prevStartRef.current = start
    formSessionRef.current += 1
    setEditingId(null)
    if (typeof start === 'string' && (start.startsWith('bot:') || start.startsWith('room:'))) {
      setOwnerFilter(start)
      setAdding(false)
      setTab('watches')
    } else if (start === 'new') {
      setOwnerFilter(null)
      setAdding(!readOnly)
      setTab('watches')
    } else {
      setOwnerFilter(null)
      setAdding(false)
    }
  }, [start, readOnly])

  const openNewForm = () => {
    formSessionRef.current += 1
    setEditingId(null)
    setAdding(true)
  }
  const openEditForm = (targetWatch) => {
    formSessionRef.current += 1
    setAdding(false)
    setEditingId(targetWatch.id)
  }
  const closeForm = () => {
    formSessionRef.current += 1
    setAdding(false)
    setEditingId(null)
  }

  const loadTimeline = () => {
    if (typeof actions?.eventsList !== 'function') return
    const reqId = ++timelineReqRef.current
    setEventsError('')
    void Promise.resolve(actions.eventsList({ limit: 50 })).then(
      (res) => {
        if (!mountedRef.current || timelineReqRef.current !== reqId) return
        setEvents(Array.isArray(res?.events) ? res.events : [])
        setEventsLoaded(true)
      },
      (failure) => {
        if (!mountedRef.current || timelineReqRef.current !== reqId) return
        setEventsLoaded(true)
        setEventsError(isEventsUnavailableError(failure)
          ? t('Watches are not enabled on this host')
          : hostText(failure?.message ?? String(failure)))
      },
    )
  }

  const loadDlq = () => {
    if (typeof actions?.eventsDlqList !== 'function') return
    const reqId = ++dlqReqRef.current
    setDlqError('')
    void Promise.resolve(actions.eventsDlqList({ limit: 50 })).then(
      (res) => {
        if (!mountedRef.current || dlqReqRef.current !== reqId) return
        setDlq(Array.isArray(res?.items) ? res.items : [])
        setDlqLoaded(true)
      },
      (failure) => {
        if (!mountedRef.current || dlqReqRef.current !== reqId) return
        setDlqLoaded(true)
        setDlqError(isEventsUnavailableError(failure)
          ? t('Watches are not enabled on this host')
          : hostText(failure?.message ?? String(failure)))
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

  const activeKindFilter = kindFilter === 'all' || timelineKinds.includes(kindFilter) ? kindFilter : 'all'

  const visibleEvents = useMemo(
    () => (activeKindFilter === 'all' ? events : events.filter(ev => ev?.source?.kind === activeKindFilter)),
    [events, activeKindFilter],
  )

  const handleRefresh = () => {
    void store.refresh()
    if (tab === 'timeline') loadTimeline()
    if (tab === 'dlq') loadDlq()
  }

  const ownerLabel = useMemo(() => {
    if (!ownerFilter) return ''
    if (ownerFilter.startsWith('room:')) {
      const id = ownerFilter.slice(5)
      return roster?.roomsById?.[id]?.name ?? id
    }
    if (ownerFilter.startsWith('bot:')) {
      const id = ownerFilter.slice(4)
      return roster?.byId?.[id]?.name ?? id
    }
    return ''
  }, [ownerFilter, roster?.byId, roster?.roomsById])

  const head = h(Fragment, null,
    h('div', { className: 'bt-la-sec-head bt-ev-head' },
      h('h3', null, t('Watches')),
      !store.unavailable
        ? h('div', { className: 'bt-actions' },
            ownerFilter
              ? h('button', {
                  type: 'button',
                  className: 'bt-ev-owner-chip',
                  'aria-label': t('Show all'),
                  title: t('Show all'),
                  onClick: () => setOwnerFilter(null),
                }, ownerLabel || t('Show all'), h(CloseIcon))
              : null,
            h('button', {
              type: 'button',
              className: 'bt-mini bt-ev-act-btn bt-ev-refresh-btn',
              'aria-label': t('Refresh'),
              title: t('Refresh'),
              onClick: handleRefresh,
            }, h(RefreshIcon)),
            tab === 'watches' && !adding && !editing && filteredWatches.length > 0
              ? h('button', {
                  type: 'button',
                  className: 'bt-soft bt-soft-sm bt-with-icon',
                  disabled: readOnly,
                  onClick: () => { if (!readOnly) openNewForm() },
                }, h(PlusIcon), t('New watch'))
              : null)
        : null),
    !store.unavailable
      ? h('div', { className: 'bt-ev-subnav' },
          h(Segmented, { label: t('Watches view'), value: tab }, [
            h('button', { key: 'watches', type: 'button', 'aria-pressed': tab === 'watches', onClick: () => setTab('watches') },
              filteredWatches.length > 0 ? t('Watches ({count})', { count: filteredWatches.length }) : t('Watches')),
            h('button', { key: 'timeline', type: 'button', 'aria-pressed': tab === 'timeline', onClick: () => setTab('timeline') }, t('Timeline')),
            h('button', { key: 'dlq', type: 'button', 'aria-pressed': tab === 'dlq', onClick: () => setTab('dlq') },
              dlq.length > 0 ? t('Dead letters ({count})', { count: dlq.length }) : t('Dead letters')),
          ]))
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
        h('span', { className: 'bt-ev-empty-title' }, t('Watches are not enabled on this host')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void store.refresh() }, t('Retry'))))
  }

  return h('section', { className: 'bt-set-section bt-ev-section' },
    head,
    tab === 'watches'
      ? (store.error && store.watches.length === 0 && !adding && !editing
          ? h('div', { className: 'bt-set-card bt-ev-empty' },
              h('span', { className: 'bt-ev-empty-mark', 'aria-hidden': true }, h(WatchIcon)),
              h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, store.error),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void store.refresh() }, t('Retry')))
          : h(Fragment, null,
              store.error
                ? h('div', { className: 'bt-set-card' },
                    h('div', { className: 'bt-set-row', role: 'alert' },
                      h('span', { className: 'bt-danger bt-set-hint' }, store.error),
                      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void store.refresh() }, t('Retry'))))
                : null,
              (adding || editing) && !readOnly
                ? (() => {
                    const activeFormSession = formSessionRef.current
                    return h(WatchForm, {
                      key: editing?.id ?? 'new',
                      watch: editing,
                      start: ownerFilter ?? start,
                      roster,
                      actions,
                      readOnly,
                      onSaved: () => {
                        if (formSessionRef.current !== activeFormSession) return
                        closeForm()
                      },
                      onCancel: closeForm,
                    })
                  })()
                : null,
              filteredWatches.length === 0
                ? (!adding && !editing
                    ? h('div', { className: 'bt-set-card bt-ev-empty' },
                        h('span', { className: 'bt-ev-empty-mark', 'aria-hidden': true }, h(WatchIcon)),
                        h('span', { className: 'bt-ev-empty-title' }, t('No watches yet.')),
                        h('button', {
                          type: 'button',
                          className: 'bt-soft bt-soft-sm bt-with-icon',
                          disabled: readOnly,
                          onClick: () => { if (!readOnly) openNewForm() },
                        }, h(PlusIcon), t('New watch')))
                    : null)
                : h('div', { className: 'bt-set-card' },
                    filteredWatches.map(watch => h(WatchRow, {
                      key: watch.id,
                      watch,
                      roster,
                      actions,
                      readOnly,
                      onEdit: openEditForm,
                    })))))
      : null,
    tab === 'timeline'
      ? h(Fragment, null,
          timelineKinds.length > 1
            ? h('div', { className: 'bt-ev-filters', role: 'group', 'aria-label': t('Filter by source') },
                h('button', { type: 'button', className: 'bt-ev-filter', 'aria-pressed': activeKindFilter === 'all', onClick: () => setKindFilter('all') }, t('All')),
                timelineKinds.map(kind => h('button', {
                  key: kind,
                  type: 'button',
                  className: 'bt-ev-filter',
                  'aria-pressed': activeKindFilter === kind,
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
                ? h('div', { className: 'bt-set-card bt-ev-empty' },
                    h('span', { className: 'bt-ev-empty-mark', 'aria-hidden': true }, h(WatchIcon)),
                    h('span', { className: 'bt-ev-empty-title' }, t('No events recorded yet.')))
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
                ? h('div', { className: 'bt-set-card bt-ev-empty' },
                    h('span', { className: 'bt-ev-empty-mark', 'aria-hidden': true }, h(WatchIcon)),
                    h('span', { className: 'bt-ev-empty-title' }, t('No dead letters.')))
                : h('div', { className: 'bt-set-card' },
                    dlq.map(item => h(DeadLetterRow, {
                      key: item.id,
                      item,
                      roster,
                      actions,
                      readOnly,
                      onReplayed: (replayedId) => {
                        dlqReqRef.current += 1
                        setDlq(prev => prev.filter(entry => entry.id !== replayedId))
                        setDlqNotice(t('Event replayed'))
                      },
                    }))))
      : null)
}

export const EVENTS_CSS = `
.bt-ev-section{display:flex;flex-direction:column;gap:12px;--bt-ev-warn-bar:color-mix(in srgb,var(--bt-star) 72%,var(--bt-warn))}
body[data-ds-dark-theme] .bt-ev-section{--bt-ev-warn-bar:color-mix(in srgb,var(--bt-warn) 78%,transparent)}
.bt-ev-head{flex-wrap:wrap;gap:8px 12px}
.bt-ev-subnav{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px}
.bt-ev-owner-chip{display:inline-flex;align-items:center;gap:5px;height:28px;padding:0 8px 0 10px;border:0;border-radius:999px;background:var(--bt-accent-soft);color:color-mix(in srgb,var(--bt-accent) 55%,var(--bt-ink));font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .12s ease}
body[data-ds-dark-theme] .bt-ev-owner-chip{color:color-mix(in srgb,var(--bt-accent) 42%,var(--bt-ink))}
.bt-ev-owner-chip:hover{background:color-mix(in srgb,var(--bt-accent) 22%,transparent)}
.bt-ev-owner-chip svg{width:12px;height:12px;opacity:.72}
.bt-ev-empty{align-items:center;gap:10px;padding:34px 20px;text-align:center}
.bt-ev-empty>*+*{border-top:0}
.bt-ev-empty-mark{width:38px;height:38px;border-radius:50%;corner-shape:round;background:var(--bt-hover);display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink-3)}
.bt-ev-empty-mark svg{width:18px;height:18px}
.bt-ev-empty-title{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink-2)}
.bt-ev-row{gap:12px;align-items:center;transition:background-color .12s ease}
.bt-ev-row:hover{background:color-mix(in srgb,var(--bt-hover) 55%,transparent)}
.bt-ev-row[data-status=disabled] .bt-ev-name,.bt-ev-row[data-status=completed] .bt-ev-name{color:var(--bt-ink-2)}
.bt-ev-row[data-status=disabled] .bt-ev-kind-ico,.bt-ev-row[data-status=completed] .bt-ev-kind-ico{opacity:.55}
.bt-ev-row[data-busy]{opacity:.45}
.bt-ev-kind-ico{flex:none;width:32px;height:32px;border-radius:8px;background:var(--bt-hover);color:var(--bt-ink-2);display:inline-flex;align-items:center;justify-content:center}
.bt-ev-kind-ico svg{width:15px;height:15px}
.bt-ev-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-ev-dot[data-status=active]{background:var(--bt-green)}
.bt-ev-dot[data-status=paused]{background:var(--bt-ev-warn-bar)}
.bt-ev-dot[data-status=error]{background:var(--bt-danger)}
.bt-ev-copy{min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-ev-title-line{display:flex;align-items:center;gap:7px;min-width:0}
.bt-ev-name{font-size:13px;line-height:18px;font-weight:500;color:var(--bt-ink);overflow-wrap:anywhere}
.bt-ev-meta{overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-ev-note{font-size:12px;line-height:16px;overflow-wrap:anywhere}
.bt-ev-note[data-tone=warn]{color:var(--bt-warn)}
.bt-ev-note[data-tone=error]{color:var(--bt-danger)}
.bt-ev-feedback{color:var(--bt-accent)}
.bt-ev-actions{flex:none;display:inline-flex;align-items:center;gap:4px}
@media (hover:hover) and (pointer:fine){
  .bt-ev-actions .bt-ev-act-btn{opacity:.56;transition:opacity .12s ease,background-color .12s ease,color .12s ease}
  .bt-ev-row:hover .bt-ev-act-btn,.bt-ev-row:focus-within .bt-ev-act-btn,.bt-ev-row[data-busy] .bt-ev-act-btn,.bt-ev-row .bt-ev-act-btn[data-spinning],.bt-ev-row .bt-ev-act-btn[data-confirm]{opacity:1}
}
.bt-ev-act-btn{display:inline-flex;align-items:center;justify-content:center;min-width:28px;height:28px;padding:0;border-radius:8px;color:var(--bt-ink-3)}
.bt-ev-act-btn:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink)}
.bt-ev-act-btn svg{width:14px;height:14px}
.bt-ev-act-btn[data-spinning] svg{animation:bt-plg-spin .8s linear infinite}
.bt-ev-refresh-btn{opacity:1}
.bt-ev-del-btn:hover:not(:disabled){background:var(--bt-danger-soft);color:var(--bt-danger)}
.bt-ev-del-btn[data-confirm]{min-width:auto;padding:0 9px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:12px;font-weight:500}
.bt-ev-row-err{padding-top:6px;padding-bottom:8px}
.bt-ev-form{gap:12px;padding:16px 18px}
.bt-intent .bt-set-card.bt-ev-form{margin:4px 0 8px;border:.5px solid var(--bt-line-2);border-radius:12px;background:color-mix(in srgb,var(--bt-ink) 2.2%,var(--bt-card));box-shadow:var(--bt-card-shadow)}
.bt-intent .bt-set-card.bt-ev-form>*+*{border-image:none}
.bt-ev-form>*+*{border-top:0}
.bt-ev-form .bt-ev-field{display:flex;flex-direction:column;gap:5px;min-width:0}
.bt-ev-form .bt-ev-field-inline{flex-direction:row;align-items:center;justify-content:space-between;align-self:end;min-height:34px;padding-top:0}
.bt-ev-form .bt-input,.bt-ev-form .bt-sel{width:100%;max-width:none;height:34px;box-sizing:border-box;flex:none;margin:0}
.bt-ev-form .bt-seg{height:34px}
.bt-ev-form-opts{align-items:end}
.bt-ev-form-row-3{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:10px}
.bt-ev-form .bt-set-form-foot{margin-top:4px;padding-top:12px;border-top:.5px solid var(--bt-line)}
.bt-ev-chips{padding-top:2px}
.bt-ev-filters{display:flex;flex-wrap:wrap;gap:6px}
.bt-ev-filter{height:28px;padding:0 11px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-ev-filter:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-ev-filter[aria-pressed=true]{background:var(--bt-accent-soft);color:color-mix(in srgb,var(--bt-accent) 55%,var(--bt-ink));box-shadow:inset 0 0 0 .5px color-mix(in srgb,var(--bt-accent) 32%,transparent)}
body[data-ds-dark-theme] .bt-ev-filter[aria-pressed=true]{color:color-mix(in srgb,var(--bt-accent) 42%,var(--bt-ink))}
.bt-ev-tl-row{width:100%;border:0;background:none;font:inherit;text-align:left;cursor:pointer;gap:10px;align-items:flex-start;transition:background-color .12s ease}
.bt-ev-tl-row:hover{background:color-mix(in srgb,var(--bt-hover) 55%,transparent)}
.bt-ev-tl-chev{flex:none;width:16px;height:18px;display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink-3);transition:transform .14s ease}
.bt-ev-tl-chev[data-open]{transform:rotate(90deg)}
.bt-ev-tl-summary{display:-webkit-box;-webkit-line-clamp:1;-webkit-box-orient:vertical;overflow:hidden}
.bt-ev-tl-trail{flex:none;display:inline-flex;align-items:center;gap:10px;padding-top:1px}
.bt-ev-stamp{flex:none;font-size:11.5px;line-height:18px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-ev-tl-detail{position:relative;flex-direction:column;align-items:stretch;gap:8px;padding:10px 16px 12px 42px;background:color-mix(in srgb,var(--bt-ink) 2%,transparent)}
.bt-ev-tl-detail[data-trust=external_untrusted]{background:color-mix(in srgb,var(--bt-star) 2.8%,transparent)}
body[data-ds-dark-theme] .bt-ev-tl-detail[data-trust=external_untrusted]{background:color-mix(in srgb,var(--bt-warn) 3.5%,transparent)}
.bt-ev-tl-detail[data-trust=external_untrusted]::before{content:"";position:absolute;left:16px;top:10px;bottom:10px;width:2px;border-radius:999px;background:var(--bt-ev-warn-bar);pointer-events:none}
.bt-ev-kv{display:grid;grid-template-columns:auto minmax(0,1fr);gap:3px 12px;margin:0;font-size:12px;line-height:16px}
.bt-ev-kv dt{color:var(--bt-ink-3)}
.bt-ev-kv dd{margin:0;color:var(--bt-ink-2);font-family:var(--bt-mono);font-size:11.5px;overflow-wrap:anywhere;user-select:text}
.bt-ev-body{margin:0;padding:8px 10px;border-radius:8px;background:color-mix(in srgb,var(--bt-ink) 4%,transparent);color:var(--bt-ink);font-family:var(--bt-mono);font-size:11.5px;line-height:17px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:220px;overflow:auto;user-select:text}
.bt-ev-dlq-row{gap:12px;align-items:center}
.bt-ev-dlq-row .bt-ev-copy{gap:3px}
.bt-ev-dlq-trail{flex:none;display:inline-flex;align-items:center;gap:10px}
.bt-ev-dlq-notice{padding:0 2px;color:var(--bt-green)}
.bt-ev-trust{flex:none;display:inline-flex;align-items:center;gap:4px;font-size:11px;line-height:15px;font-weight:400;white-space:nowrap;color:var(--bt-ink-3);background:none;padding:0;box-shadow:none}
.bt-ev-trust svg{width:11px;height:11px;flex:none}
.bt-ev-trust[data-trust=external_untrusted]{padding:2px 7px;border-radius:999px;background:color-mix(in srgb,var(--bt-star) 13%,transparent);color:var(--bt-warn);font-weight:500}
body[data-ds-dark-theme] .bt-ev-trust[data-trust=external_untrusted]{background:color-mix(in srgb,var(--bt-warn) 13%,transparent)}
@media (max-width:600px){
  .bt-ev-form .bt-ev-field-inline{align-self:stretch;padding-top:2px}
  .bt-ev-form-row-3{grid-template-columns:1fr}
  .bt-ev-tl-trail,.bt-ev-dlq-trail{flex-direction:column;align-items:flex-end;gap:4px}
}
@media (prefers-reduced-motion:reduce){
  .bt-ev-act-btn[data-spinning] svg{animation:none}
  .bt-ev-tl-chev{transition:none}
}
`
