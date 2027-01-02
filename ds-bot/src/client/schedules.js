// Scheduled tasks: Settings → Scheduled tasks, a Bot's card in its settings, and the
// line in its details panel. DSH runs the tasks (see src/host/schedules.js); a task
// sends its prompt to the Bot's chat when it is due.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { BotAvatar, RoomAvatar } from './mark.js'
import { ClockIcon, CodeIcon, PauseIcon, PencilIcon, PlusIcon, RefreshIcon, ResumeIcon, TrashIcon } from './icons.js'
import { Segmented, reducedMotion } from './motion.js'
import { SelectMenu } from './select-menu.js'
import { dateLocale, hostText, t } from './i18n.js'

const POLL_MS = 30_000
const PENDING_POLL_MS = 1_000

// One view for every surface that shows tasks; each asks again when it mounts.
let shared = null
let publishSeq = 0
let pollEpoch = 0
const listeners = new Set()
const rescheduleListeners = new Set()
function publish(view) {
  publishSeq += 1
  shared = view
  for (const listener of listeners) listener(view)
  for (const listener of rescheduleListeners) listener(view)
}
export function useSchedulesState(actions) {
  const [view, setView] = useState(shared)
  const [error, setError] = useState('')
  const loadRef = useRef(null)
  useEffect(() => {
    listeners.add(setView)
    let stopped = false
    let inFlight = false
    let timer
    const schedule = (nextView) => {
      clearTimeout(timer)
      if (stopped || (typeof document !== 'undefined' && document.hidden)) return
      timer = setTimeout(load, nextView?.pending === true ? PENDING_POLL_MS : POLL_MS)
    }
    const onPublish = (nextView) => {
      if (!stopped && !inFlight && nextView?.pending === true) schedule(nextView)
    }
    rescheduleListeners.add(onPublish)
    const load = () => {
      if (stopped || inFlight) return
      if (typeof document !== 'undefined' && document.hidden) return
      inFlight = true
      const seq = publishSeq
      const epoch = pollEpoch
      let latest = shared
      Promise.resolve(actions.schedules?.())
        .then((next) => {
          if (stopped) return
          setError('')
          if (next !== undefined && publishSeq === seq && epoch === pollEpoch) {
            latest = next
            publish(next)
          } else {
            latest = shared
          }
        })
        .catch((failure) => {
          if (!stopped && publishSeq === seq && epoch === pollEpoch) setError(hostText(failure?.message ?? String(failure)))
          latest = shared
        })
        .finally(() => { inFlight = false; schedule(latest) })
    }
    loadRef.current = load
    const onVisibility = () => {
      if (document.hidden) clearTimeout(timer)
      else if (!stopped) load()
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisibility)
    load()
    return () => {
      stopped = true
      loadRef.current = null
      clearTimeout(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisibility)
      listeners.delete(setView)
      rescheduleListeners.delete(onPublish)
    }
  }, [])
  return { view, error, retry: () => { setError(''); loadRef.current?.() } }
}
export function useSchedules(actions) {
  return useSchedulesState(actions).view
}

const localZone = () => Intl.DateTimeFormat().resolvedOptions().timeZone
// The time of day as the service keeps it, HH:mm:ss.SSS: whole minutes show as HH:mm, and a
// task set to a second past the minute keeps its seconds, so the row says when it fires.
const clock = (time) => {
  const text = String(time ?? '')
  const [, minutes, seconds] = /^(\d\d:\d\d)(?::(\d\d))?/.exec(text) ?? []
  if (minutes === undefined) return text.slice(0, 5)
  return seconds === undefined || seconds === '00' ? minutes : `${minutes}:${seconds}`
}
const when = (ms, options) => new Intl.DateTimeFormat(dateLocale(), options).format(ms)
function dayAndTime(ms) {
  const sameYear = new Date(ms).getFullYear() === new Date().getFullYear()
  return when(ms, { ...(sameYear ? {} : { year: 'numeric' }), month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' })
}
function weekdayNames(days) {
  const names = days.map(day => when(Date.UTC(2024, 0, day), { weekday: 'short', timeZone: 'UTC' }))
  return names.join(dateLocale().startsWith('zh') || dateLocale().startsWith('ja') ? '、' : ', ')
}
function everyText(seconds) {
  if (seconds % 86400 === 0) return seconds === 86400 ? t('Every day') : t('Every {count} days', { count: seconds / 86400 })
  if (seconds % 3600 === 0) return seconds === 3600 ? t('Every hour') : t('Every {count} hours', { count: seconds / 3600 })
  if (seconds % 60 !== 0) return t('Every {count} seconds', { count: seconds })
  return t('Every {count} minutes', { count: seconds / 60 })
}

// How often a task runs, in the user's words.
export function timingText(task) {
  const zone = task.timeZone && task.timeZone !== localZone() ? ` (${task.timeZone})` : ''
  switch (task.kind) {
    case 'after':
    case 'at': return t('Once, {time}', { time: dayAndTime(Date.parse(task.scheduledAt)) })
    case 'every': return everyText(task.everySeconds)
    case 'daily': return `${t('Every day at {time}', { time: clock(task.time) })}${zone}`
    case 'weekly': {
      const days = (task.weekdays ?? []).join()
      const text = days === '1,2,3,4,5' ? t('Every weekday at {time}', { time: clock(task.time) })
        : days === '6,7' ? t('Every weekend at {time}', { time: clock(task.time) })
          : days === '1,2,3,4,5,6,7' ? t('Every day at {time}', { time: clock(task.time) })
            : t('Every {days} at {time}', { days: weekdayNames(task.weekdays ?? []), time: clock(task.time) })
      return `${text}${zone}`
    }
    case 'cron': return `${t('On the schedule {expression}', { expression: task.expression })}${zone}`
    case 'rrule': return t('Custom schedule')
    default: return ''
  }
}
export const nextText = (task) => {
  if (task.state === 'overdue' || (task.state === undefined && task.status === 'active' && Date.parse(task.scheduledAt) <= Date.now())) return t('Overdue: {time}', { time: dayAndTime(Date.parse(task.scheduledAt)) })
  if (task.status === 'paused') return t('Paused')
  return task.status === 'active' ? t('Next: {time}', { time: dayAndTime(Date.parse(task.scheduledAt)) }) : t('Finished')
}

// A one-time task whose time has passed has nothing to resume to, so it is not paused
// either: it could only be deleted afterwards.
const lateOnce = task => (task.kind === 'at' || task.kind === 'after') && Date.parse(task.scheduledAt) <= Date.now()
const canPauseTask = task => (task.status === 'active' || task.status === 'paused') && !lateOnce(task)
const canEditTask = task => task.mode !== 'script' && task.canEdit !== false && (task.status === 'active' || task.status === 'paused')

function formatCheckOutcome(result) {
  if (!result) return ''
  const ms = Number.isFinite(result.durationMs) ? ` · ${result.durationMs} ms` : ''
  if (result.outcome === 'noop') {
    return `${t('No action needed · 0 tokens')}${result.summary ? ` · ${result.summary}` : ''}${ms}`
  }
  if (result.outcome === 'triggered') {
    const label = result.dryRun ? t('Would wake Bot') : t('Woke Bot')
    return `${label}${result.summary ? `: ${result.summary}` : ''}${ms}`
  }
  if (result.outcome === 'busy') return t('Check is already running')
  if (result.error) return hostText(result.error)
  return ''
}

function scriptHintParts(task) {
  if (task.mode !== 'script') return []
  const parts = []
  if ((task.checkCount ?? 0) > 0) {
    parts.push(t('Checked {checked} · Woke {triggered}', { checked: task.checkCount, triggered: task.triggerCount ?? 0 }))
  }
  if (task.pausedReason === 'error_limit') {
    parts.push(t('Paused after repeated errors'))
  }
  return parts
}

function TaskRow({ task, actions, onView, showBot, roster, canPause, canEdit }) {
  const readOnly = Boolean(roster?.readOnly)
  const isScript = task.mode === 'script'
  const [confirming, setConfirming] = useState(false)
  const [expanded, setExpanded] = useState(false)
  const [busy, setBusy] = useState(false)
  const [running, setRunning] = useState(false)
  const [runNote, setRunNote] = useState(null)
  const [editTask, setEditTask] = useState(null)
  const [editRefresh, setEditRefresh] = useState(null)
  const taskButton = useRef(null)
  const editButton = useRef(null)
  const editAccess = useRef(0)
  const canKeepDraft = canEdit && !readOnly && canEditTask(task)
  const editAccessAtRender = editAccess.current
  useEffect(() => {
    if (canKeepDraft) return
    editAccess.current += 1
    setEditTask(null)
    setEditRefresh(null)
  }, [canKeepDraft])
  const closeEdit = () => {
    setEditTask(null)
    const returnFocus = editRefresh?.pending ? taskButton.current : (editButton.current ?? taskButton.current)
    returnFocus?.focus()
  }
  const canApplyEditResult = () => editAccessAtRender === editAccess.current
    && shared?.canEdit === true && shared.tasks.some(item => item.id === task.id && canEditTask(item))
  const finishEdit = (next, requestSeq) => {
    if (!canApplyEditResult()) return
    closeEdit()
    if (publishSeq === requestSeq) {
      onView(next)
      return
    }
    // Re-read instead of replacing newer permissions or another row's save.
    void refreshEdit(editTask.updatedAt ?? null, 'saved')
  }
  const refreshEdit = async (revision, mode = 'conflict') => {
    setEditRefresh({ revision, pending: true })
    // A poll started before this save or conflict may still return the old revision.
    pollEpoch += 1
    const seq = publishSeq
    try {
      const result = await actions.schedules()
      if (!canApplyEditResult()) return
      const freshRead = publishSeq === seq
      const next = freshRead ? result : shared
      if (!next?.available) throw new Error(t('Scheduled tasks are off'))
      const current = next.tasks.find(item => item.id === task.id)
      if (current === undefined || !canEditTask(current) || next.canEdit !== true) {
        if (freshRead) onView(next)
        return
      }
      if ((current.updatedAt ?? null) === revision) throw new Error('Reload the task before editing it.')
      if (freshRead) onView(next)
      if (mode === 'reopen') {
        setEditTask(current)
        setEditRefresh(null)
      } else {
        setEditRefresh(mode === 'saved' ? null : { revision })
      }
    } catch (failure) {
      if (canApplyEditResult()) setEditRefresh({ revision, error: hostText(failure?.message ?? String(failure)) })
    }
  }
  const openEdit = () => {
    if (editTask !== null || readOnly || editRefresh?.pending) return
    setConfirming(false)
    if (editRefresh === null) setEditTask(task)
    else void refreshEdit(editRefresh.revision, 'reopen')
  }
  useEffect(() => {
    if (!confirming) return undefined
    const timer = setTimeout(() => setConfirming(false), 3000)
    return () => clearTimeout(timer)
  }, [confirming])
  const remove = () => {
    if (readOnly) return
    if (!confirming) { setConfirming(true); return }
    setBusy(true)
    void actions.scheduleDelete(task.sessionId, task.id).then(onView, () => setBusy(false))
  }
  const [failed, setFailed] = useState('')
  const toggle = () => {
    if (readOnly) return
    setBusy(true)
    setFailed('')
    void actions.schedulePause(task.sessionId, task.id, task.status !== 'active').then((next) => { setBusy(false); onView(next) }, (failure) => {
      setBusy(false)
      setFailed(hostText(failure?.message ?? String(failure)))
      // The task may have ended or changed meanwhile: show it as it is now.
      void actions.schedules?.().then(onView, () => {})
    })
  }
  const runNow = () => {
    if (readOnly || !isScript || running || typeof actions.scheduleRun !== 'function') return
    setRunning(true)
    setFailed('')
    setRunNote(null)
    void actions.scheduleRun(task.id, false).then((payload) => {
      setRunning(false)
      if (payload?.view !== undefined) onView(payload.view)
      const outcome = payload?.result
      if (outcome?.outcome === 'error') {
        setFailed(formatCheckOutcome(outcome))
      } else if (outcome) {
        setRunNote({ kind: outcome.outcome, text: formatCheckOutcome(outcome) })
      }
    }, (failure) => {
      setRunning(false)
      setFailed(hostText(failure?.message ?? String(failure)))
    })
  }
  const pausable = (canPause || isScript) && canPauseTask(task)
  const editable = !isScript && canEdit && canEditTask(task)
  const room = task.roomId ? roster.roomsById[task.roomId] : undefined
  const hintLine = [timingText(task), room ? t('in {name}', { name: room.name }) : '', ...scriptHintParts(task)].filter(Boolean).join(' · ')
  const refreshAlert = editRefresh?.error ? h('div', { className: 'bt-set-row bt-task-failed', role: 'alert' },
    h('span', { className: 'bt-danger bt-set-hint' }, editRefresh.error),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly,
      onClick: () => { void refreshEdit(editRefresh.revision, editTask === null ? 'reopen' : 'conflict') },
    }, t('Retry'))) : null
  // The reason a pause or resume failed goes on a line of its own: not inside the row's
  // expand button, and not dimmed with a paused row.
  return h(Fragment, null, h('div', { className: 'bt-set-row bt-task', 'data-done': task.status === 'active' ? undefined : '', 'data-busy': busy || undefined },
    showBot ? h(BotAvatar, { bot: roster.byId[task.botId], size: 28, badge: false, live: false }) : null,
    h('button', { ref: taskButton, type: 'button', className: 'bt-set-copy bt-task-copy', 'aria-expanded': expanded || undefined, onClick: () => setExpanded(open => !open) },
      h('span', { className: 'bt-task-title-line' },
        h('span', { className: 'bt-task-title' }, task.title),
        isScript ? h('span', { className: 'bt-task-badge' }, h(CodeIcon), t('Check script')) : null),
      h('span', { className: 'bt-set-hint' }, hintLine),
      isScript
        ? (!expanded
            ? (task.lastError
                ? h('span', { className: 'bt-danger bt-task-prompt' }, task.lastError.split(/\r?\n/, 1)[0])
                : task.lastSummary
                  ? h('span', { className: 'bt-task-prompt' }, task.lastSummary)
                  : null)
            : null)
        : (task.prompt && task.prompt !== task.title ? h('span', { className: 'bt-task-prompt', 'data-open': expanded || undefined }, task.prompt) : null)),
    h('span', { className: 'bt-task-next', 'data-state': task.state === 'overdue' || task.pausedReason === 'error_limit' ? 'overdue' : undefined }, nextText(task)),
    isScript && typeof actions.scheduleRun === 'function' ? h('button', {
      type: 'button', className: 'bt-mini bt-task-remove bt-task-run', disabled: busy || running || readOnly,
      'aria-label': t('Run check now'), title: t('Run check now'), onClick: runNow,
    }, h(RefreshIcon)) : null,
    editable ? h('button', {
      ref: editButton, type: 'button', className: 'bt-mini bt-task-remove', disabled: busy || readOnly || (editTask === null && editRefresh?.pending),
      'aria-expanded': editTask !== null, 'aria-label': t('Edit task'), title: t('Edit task'),
      onClick: openEdit,
    }, h(PencilIcon)) : null,
    pausable ? h('button', {
      type: 'button', className: 'bt-mini bt-task-remove bt-task-pause', disabled: busy || readOnly || editTask !== null,
      'aria-label': task.status === 'active' ? t('Pause task') : t('Resume task'), title: task.status === 'active' ? t('Pause task') : t('Resume task'), onClick: toggle,
    }, task.status === 'active' ? h(PauseIcon) : h(ResumeIcon)) : null,
    h('button', {
      type: 'button', className: 'bt-mini bt-task-remove', 'data-confirm': confirming || undefined, disabled: busy || readOnly || editTask !== null,
      'aria-label': confirming ? t('Click again to delete') : t('Delete task'), title: confirming ? undefined : t('Delete task'), onClick: remove,
    }, confirming ? t('Delete') : h(TrashIcon))),
  isScript && expanded ? h('div', { className: 'bt-set-row bt-task-script-detail' },
    task.lastSummary ? h('span', { className: 'bt-set-hint' }, `${t('Last check')}: ${task.lastSummary}`) : null,
    task.lastError ? h('span', { className: 'bt-danger bt-set-hint' }, `${t('Last error')}: ${task.lastError}`) : null,
    task.script ? h('pre', { className: 'bt-task-code-preview' }, task.script) : null) : null,
  runNote ? h('div', { className: 'bt-set-row bt-task-outcome', 'data-kind': runNote.kind }, h('span', { className: 'bt-set-hint' }, runNote.text)) : null,
  failed ? h('div', { className: 'bt-set-row bt-task-failed', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, failed)) : null,
  editTask !== null && canKeepDraft ? h(TaskForm, {
    roster, actions, task: editTask, onCancel: closeEdit, onDone: finishEdit,
    blocked: editRefresh !== null,
    onConflict: () => { if (canApplyEditResult()) void refreshEdit(editTask.updatedAt ?? null) },
    refreshAlert,
  }) : canKeepDraft ? refreshAlert : null)
}

const pad = number => String(number).padStart(2, '0')
function localDateTime(date) {
  const year = String(date.getFullYear()).padStart(4, '0')
  const seconds = date.getSeconds()
  return `${year}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}${seconds === 0 ? '' : `:${pad(seconds)}`}`
}
function inAnHour() {
  const date = new Date(Date.now() + 3600_000)
  date.setMinutes(0, 0, 0)
  return localDateTime(date)
}
const KINDS = [['at', 'Once'], ['daily', 'Every day'], ['weekly', 'Every week'], ['every', 'Repeat']]
const UNITS = [['minutes', 1, 'minutes'], ['hours', 60, 'hours'], ['days', 1440, 'days']]
const asMinutes = (count, unit) => Math.round(Number(count) * UNITS.find(([id]) => id === unit)[1])

function initialTiming(task, scriptOnly = false) {
  let kind = task?.kind === 'after' ? 'at' : (task?.kind ?? (scriptOnly ? 'every' : 'daily'))
  const scheduled = kind === 'at' ? new Date(task.scheduledAt) : null
  const interval = task?.everySeconds >= 60
    ? UNITS.findLast(([, minutes]) => task.everySeconds % (minutes * 60) === 0) : undefined
  if (!KINDS.some(([id]) => id === kind)
    || (scheduled !== null && !Number.isFinite(scheduled.getTime()))
    || ((kind === 'daily' || kind === 'weekly') && /\.\d*[1-9]/.test(task?.time ?? ''))) kind = null
  // Preserve existing second-based intervals until the user picks a replacement.
  if (task !== undefined && kind === 'every' && interval === undefined) kind = 'keep'
  return {
    kind,
    at: kind === 'at' ? localDateTime(scheduled) : inAnHour(),
    time: clock(task?.time ?? '09:00'),
    weekdays: task?.weekdays ?? [1, 2, 3, 4, 5],
    count: interval === undefined ? (scriptOnly ? 5 : 1) : task.everySeconds / (interval[1] * 60),
    unit: interval?.[0] ?? (scriptOnly ? 'minutes' : 'hours'),
  }
}

const SCRIPT_PLACEHOLDER = 'const res = await tools.web_fetch({ url: "https://example.com/status" });\nif (!res.body.content.includes("ERROR")) return null;\nreturn "Service check failed — inspect latest status.";'

function TaskForm({ roster, actions, start, canPrompt = true, canScript = false, task, onDone, onCancel, blocked = false, onConflict, refreshAlert }) {
  // A task goes to a Bot's chat or to a group chat, where it reads as your message.
  const [mode, setMode] = useState(() => (!canPrompt && canScript ? 'script' : 'prompt'))
  const [target, setTarget] = useState(start ?? roster.bots[0]?.id ?? '')
  const [initial] = useState(() => initialTiming(task, !canPrompt && canScript))
  const [title, setTitle] = useState(task?.title ?? '')
  const [prompt, setPrompt] = useState(task?.prompt ?? '')
  const [script, setScript] = useState('')
  const [kindTouched, setKindTouched] = useState(false)
  const [kind, setKind] = useState(initial.kind)
  const [at, setAt] = useState(initial.at)
  const [time, setTime] = useState(initial.time)
  const [weekdays, setWeekdays] = useState(initial.weekdays)
  const [count, setCount] = useState(initial.count)
  const [unit, setUnit] = useState(initial.unit)
  const [busy, setBusy] = useState(false)
  const [testing, setTesting] = useState(false)
  const [testResult, setTestResult] = useState(null)
  const [error, setError] = useState('')
  const locked = busy || blocked
  const formRef = useRef(null)
  useEffect(() => { formRef.current?.scrollIntoView?.({ block: 'nearest', behavior: reducedMotion() ? 'auto' : 'smooth' }) }, [])
  const switchMode = (nextMode) => {
    setMode(nextMode)
    setError('')
    setTestResult(null)
    if (!kindTouched) {
      if (nextMode === 'script') {
        setKind('every')
        setCount(5)
        setUnit('minutes')
      } else {
        setKind('daily')
      }
    }
  }
  const editing = task !== undefined
  const clockTime = kind === 'daily' || kind === 'weekly'
  const timeZone = task?.timeZone ?? localZone()
  const minutes = asMinutes(count, unit)
  const atInput = at.replace(/(:\d\d):00$/, '$1')
  const atDate = kind === 'at' ? new Date(at) : null
  // Date shifts a nonexistent wall time forward through a daylight-saving gap.
  const validAt = atDate === null || (Number.isFinite(atDate.getTime()) && localDateTime(atDate) === atInput)
  const invalidTime = kind === 'at' && at !== '' && !validAt
  const whenChanged = kind !== initial.kind
    || (kind === 'at' && atInput !== initial.at)
    || (kind === 'every' && minutes !== asMinutes(initial.count, initial.unit))
    || (clockTime && clock(time) !== initial.time)
    || (kind === 'weekly' && weekdays.join() !== initial.weekdays.join())
  const titleChanged = editing && title.trim() !== (task.title ?? '').trim()
  const promptChanged = editing && prompt.trim() !== (task.prompt ?? '').trim()
  const validDays = kind !== 'weekly' || weekdays.length > 0
  const validEvery = kind !== 'every' || (editing && !whenChanged)
    || (Number.isInteger(minutes) && Number(count) >= 1 && minutes <= 7 * 24 * 60)
  const hasChanges = editing ? titleChanged || promptChanged || whenChanged : Boolean(target)
  const valid = hasChanges && (editing && !titleChanged || title.trim() !== '')
    && (editing && !promptChanged || (mode === 'script' ? script.trim() !== '' : prompt.trim() !== ''))
    && validAt && validDays && validEvery && (!clockTime || time !== '')
  const timing = () => {
    if (atDate !== null) return { kind, at: atDate.toISOString() }
    if (kind === 'every') return { kind, minutes }
    return { kind, time, timeZone, ...(kind === 'weekly' ? { weekdays } : {}) }
  }
  const testScript = () => {
    if (testing || !target || script.trim() === '' || typeof actions.scheduleTest !== 'function') return
    setTesting(true)
    setError('')
    setTestResult(null)
    void actions.scheduleTest({ target, title: title.trim() || 'Check draft', script, prompt })
      .then((payload) => {
        setTesting(false)
        const outcome = payload?.result
        if (!outcome) return
        if (outcome.outcome === 'error') {
          setError(formatCheckOutcome(outcome))
        } else {
          setTestResult({ kind: outcome.outcome, text: formatCheckOutcome({ ...outcome, dryRun: true }) })
        }
      }, (failure) => {
        setTesting(false)
        setError(hostText(failure?.message ?? String(failure)))
      })
  }
  const submit = (event) => {
    event.preventDefault()
    if (locked || !valid) return
    setBusy(true)
    setError('')
    const requestSeq = publishSeq
    const update = editing
      ? actions.scheduleEdit({
          sessionId: task.sessionId, id: task.id, expectedUpdatedAt: task.updatedAt ?? null,
          ...(titleChanged ? { title } : {}), ...(promptChanged ? { prompt } : {}), ...(whenChanged ? { when: timing() } : {}),
        })
      : actions.scheduleCreate(mode === 'script' ? { mode: 'script', target, title, script, prompt, when: timing() } : { target, title, prompt, when: timing() })
    void update.then(next => onDone(next, requestSeq), (failure) => {
      if (editing && failure?.code === 'bot/conflict') {
        setError(t('The task changed. Close the editor and open it again.'))
        onConflict()
      } else {
        setError(hostText(failure?.message ?? String(failure)))
      }
      setBusy(false)
    })
  }
  const toggleDay = day => setWeekdays(days => (days.includes(day) ? days.filter(item => item !== day) : [...days, day].sort()))
  const targetName = editing ? (roster.roomsById?.[task.roomId]?.name ?? roster.byId?.[task.botId]?.name) : undefined
  return h('form', { ref: formRef, className: 'bt-set-card bt-task-form', 'data-edit': editing || undefined, 'aria-label': editing ? t('Edit task') : undefined, onSubmit: submit },
    !editing && canPrompt && canScript ? h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Mode'))),
      h(Segmented, { label: t('Mode'), value: mode }, [
        h('button', { key: 'prompt', type: 'button', 'aria-pressed': mode === 'prompt', onClick: () => switchMode('prompt') }, t('Prompt')),
        h('button', { key: 'script', type: 'button', 'aria-pressed': mode === 'script', onClick: () => switchMode('script') }, t('Check script')),
      ])) : null,
    h('div', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Send to'))),
      editing ? h('span', { className: 'bt-set-hint' }, targetName) : h(SelectMenu, {
        className: 'bt-task-bot',
        'aria-label': t('Send to'),
        value: target,
        options: [
          { group: t('Bots'), options: roster.bots.map(bot => ({ value: bot.id, label: bot.name })) },
          ...(roster.rooms.length > 0 ? [{ group: t('Group chats'), options: roster.rooms.map(room => ({ value: room.id, label: room.name })) }] : []),
        ],
        onChange: setTarget,
      })),
    h('label', { className: 'bt-set-row bt-bs-row' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Name'))),
      h('input', { className: 'bt-bs-input', value: title, maxLength: 120, placeholder: mode === 'script' ? t('Check CI status') : t('Morning briefing'), readOnly: locked, autoFocus: true, onChange: event => setTitle(event.target.value) })),
    mode === 'script'
      ? h(Fragment, null,
          h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Check script'))),
            h('textarea', {
              className: 'bt-bs-input bt-bs-area bt-task-code',
              value: script,
              rows: 5,
              spellCheck: false,
              placeholder: SCRIPT_PLACEHOLDER,
              onChange: event => setScript(event.target.value),
            })),
          h('label', { className: 'bt-set-row bt-bs-row' },
            h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('Fallback prompt'))),
            h('input', { className: 'bt-bs-input', value: prompt, placeholder: t('Optional, used if script returns true'), onChange: event => setPrompt(event.target.value) })))
      : h('label', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
          h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('What to do'))),
          h('textarea', { className: 'bt-bs-input bt-bs-area', value: prompt, rows: 3, readOnly: locked, placeholder: t('Sum up what changed since yesterday and what needs me today.'), onChange: event => setPrompt(event.target.value) })),
    h('div', { className: 'bt-set-row bt-bs-row bt-bs-stack' },
      h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-bs-label' }, t('When'))),
      kind === null ? h('span', { className: 'bt-set-hint' }, timingText(task)) : h(Fragment, null,
        h(Segmented, { label: t('When'), value: kind },
          initial.kind === 'keep' ? h('button', { type: 'button', disabled: locked, 'aria-pressed': kind === 'keep', onClick: () => setKind('keep') }, timingText(task)) : null,
          KINDS.map(([id, label]) => h('button', { key: id, type: 'button', disabled: locked, 'aria-pressed': kind === id, onClick: () => { setKindTouched(true); setKind(id) } }, t(label)))),
        h('div', { key: kind, className: 'bt-task-when bt-veil' },
          kind === 'at' ? h('input', { className: 'bt-input', type: 'datetime-local', value: at, step: editing ? 1 : undefined, readOnly: locked, 'aria-label': t('Date and time'), 'aria-invalid': invalidTime || undefined, onChange: event => setAt(event.target.value) }) : null,
          invalidTime ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, t('This time does not exist in your time zone.')) : null,
          kind === 'weekly' ? h('div', { className: 'bt-task-days', role: 'group', 'aria-label': t('Days') }, [1, 2, 3, 4, 5, 6, 7].map(day => h('button', {
            key: day, type: 'button', className: 'bt-task-day', disabled: locked, 'aria-pressed': weekdays.includes(day), onClick: () => toggleDay(day),
          }, when(Date.UTC(2024, 0, day), { weekday: 'narrow', timeZone: 'UTC' })))) : null,
          clockTime ? h('input', { className: 'bt-input bt-task-time', type: 'time', value: time, step: editing ? 1 : undefined, readOnly: locked, 'aria-label': t('Time'), onChange: event => setTime(event.target.value) }) : null,
          editing && clockTime && timeZone !== localZone() ? h('span', { className: 'bt-set-hint' }, timeZone) : null,
          kind === 'every' ? h(Fragment, null,
            h('span', { className: 'bt-task-every' }, t('Every')),
            h('input', { className: 'bt-input bt-task-count', type: 'number', min: 1, value: count, readOnly: locked, 'aria-label': t('How many'), onChange: event => setCount(event.target.value) }),
            h(SelectMenu, {
              className: 'bt-task-unit',
              'aria-label': t('Unit'),
              value: unit,
              disabled: locked,
              options: UNITS.map(([id, , label]) => ({ value: id, label: t(label) })),
              onChange: setUnit,
            })) : null))),
    testResult ? h('div', { className: 'bt-set-row bt-task-outcome', 'data-kind': testResult.kind }, h('span', { className: 'bt-set-hint' }, testResult.text)) : null,
    error ? h('div', { className: 'bt-set-row', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, error)) : null,
    refreshAlert,
    h('div', { className: 'bt-set-row bt-task-foot' },
      mode === 'script' && typeof actions.scheduleTest === 'function'
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy || testing || !target || script.trim() === '', onClick: testScript }, testing ? t('Testing…') : t('Test check'))
        : null,
      editing ? h('span', { className: 'bt-set-hint bt-task-edit-note' }, t('Changes apply to future runs.')) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy && editing, onClick: onCancel }, t('Cancel')),
      h('button', { type: 'submit', className: 'bt-send bt-soft-sm', disabled: locked || !valid },
        editing ? (busy ? t('Saving…') : t('Save changes')) : (busy ? t('Creating…') : t('Create task')))))
}

// Settings has no schedule service to show: either the DSH schedule plugin is off
// (and can be enabled directly on DSH 0.2.2+), waiting for a restart, failed to start,
// or needs the older DSH Plugins page to turn on Automation tasks.
function AutomationOff({ view, actions, readOnly, onEnabled, onRetry }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const restartRequired = view?.restartRequired === true
  const canEnable = !restartRequired && view?.canEnable === true && typeof actions.scheduleEnable === 'function'
  const failed = view?.reason === 'error'
  const lockedDisabled = !restartRequired && !canEnable && view?.reason === 'disabled'
  const enable = () => {
    if (busy || !canEnable || readOnly) return
    setBusy(true)
    setError('')
    void Promise.resolve(actions.scheduleEnable())
      .then((next) => {
        setBusy(false)
        if (next?.error) setError(hostText(next.error))
        if (next !== undefined) onEnabled?.(next)
      }, (failure) => {
        setBusy(false)
        setError(hostText(failure?.message ?? String(failure)))
      })
  }
  if (restartRequired) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks are off')),
      h('span', { className: 'bt-set-hint' }, t('Restart DS Bot for scheduled tasks to take effect.')))
  }
  if (canEnable) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks are off')),
      h('span', { className: 'bt-set-hint' }, t('Turn on scheduled tasks to run prompts automatically on a schedule.')),
      error ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, error) : null,
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', 'data-tour': 'open-plugins', disabled: busy || readOnly, onClick: enable }, busy ? t('Turning on…') : t('Turn on scheduled tasks')))
  }
  if (failed) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks failed to start')),
      h('span', { className: 'bt-set-hint' }, t('Restart DS Bot, or refresh status after fixing the issue.')),
      view?.error ? h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, hostText(view.error)) : null,
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => onRetry?.() }, t('Refresh status')))
  }
  if (lockedDisabled) {
    return h('div', { className: 'bt-set-card bt-task-off' },
      h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
      h('span', { className: 'bt-task-off-title' }, t('Scheduled tasks are off')),
      h('span', { className: 'bt-set-hint' }, t('Scheduled tasks cannot be changed here.')))
  }
  return h('div', { className: 'bt-set-card bt-task-off' },
    h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
    h('span', { className: 'bt-task-off-title' }, t('Turn on Automation tasks in DSH')),
    h('span', { className: 'bt-set-hint' }, t('Switch on Automation tasks on the Plugins page in Settings.')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', 'data-tour': 'open-plugins', onClick: () => actions.openSettings('dsh', 'plugins') }, t('Open Plugins')))
}

// A plain `start` opens the create form for that Bot or group chat; the
// `bot:<id>`/`room:<id>` form asks for just that owner's tasks, which is how a
// Bot's own view gets here.
export function SchedulesPage({ roster, actions, start, onDismissTour = null, onLocalSubview = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const { view, error: loadError, retry } = useSchedulesState(actions)
  // "Show all" lifts the owner filter here: Settings keeps one Scheduled tasks page per
  // visit, so a route back to the same page would not reach it.
  const [owner, setOwner] = useState(() => (start?.startsWith('bot:') ? start.slice(4) : start?.startsWith('room:') ? start.slice(5) : null))
  // `start` is either a Bot or group chat id (open the form for it) or a `bot:` / `room:`
  // filter; the form only ever gets a plain id, so a lifted filter leaves it unset.
  const filter = start?.startsWith('bot:') || start?.startsWith('room:')
  const [adding, setAdding] = useState(Boolean(start) && !filter && !readOnly)
  useEffect(() => {
    if (!onLocalSubview) return undefined
    onLocalSubview('schedules', adding)
    return () => onLocalSubview('schedules', false)
  }, [onLocalSubview, adding])
  if (view === null) {
    if (loadError) {
      return h('div', { className: 'bt-set-card bt-task-off' },
        h('span', { className: 'bt-task-off-mark' }, h(ClockIcon)),
        h('span', { className: 'bt-danger bt-set-hint', role: 'alert' }, loadError),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: retry }, t('Retry')))
    }
    return h('div', { className: 'bt-set-hint' }, t('Loading…'))
  }
  const hasAnyService = view.available === true || view.scriptAvailable === true || (view.tasks?.length ?? 0) > 0
  if (!hasAnyService) {
    if (view.pending === true) return h('div', { className: 'bt-set-hint' }, t('Starting scheduled tasks…'))
    return h(AutomationOff, { view, actions, readOnly, onEnabled: publish, onRetry: retry })
  }
  const shown = next => { publish(next); setAdding(false) }
  const byChat = [
    ...roster.bots.map(bot => [bot.id, h(BotAvatar, { bot, size: 18, badge: false, live: false }), bot.name, view.tasks.filter(task => task.botId === bot.id)]),
    ...roster.rooms.map(room => [room.id, h(RoomAvatar, { room, roster, size: 18 }), room.name, view.tasks.filter(task => task.botId === undefined && task.roomId === room.id)]),
  ].filter(([id, , , tasks]) => tasks.length > 0 && (owner === null || id === owner))
  const canCreate = view.available === true || view.scriptAvailable === true
  const addBar = adding ? null : h('div', { className: 'bt-actions' },
    canCreate ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'new-task', disabled: readOnly, onClick: () => { if (!readOnly) { onDismissTour?.(); setAdding(true) } } }, h(PlusIcon), t('New task')) : null,
    owner !== null ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => setOwner(null) }, t('Show all')) : null)
  return [
    !view.available && !adding ? h(AutomationOff, { key: 'off', view, actions, readOnly, onEnabled: publish, onRetry: retry }) : null,
    adding && canCreate && !readOnly ? h(TaskForm, {
      key: 'form',
      roster,
      actions,
      start: owner ?? (filter ? undefined : start),
      canPrompt: view.available === true,
      canScript: view.scriptAvailable === true,
      onDone: shown,
      onCancel: () => setAdding(false),
    }) : null,
    byChat.length === 0
      ? (!adding ? h('section', { key: 'none', className: 'bt-set-section' },
          h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Scheduled tasks · {count}', { count: 0 })), addBar)) : null)
      : byChat.map(([id, avatar, name, tasks], index) => h('section', { key: id, className: 'bt-set-section' },
          index === 0
            ? h('div', { className: 'bt-la-sec-head' }, h('h3', { className: 'bt-task-head' }, avatar, name), addBar)
            : h('h3', { className: 'bt-task-head' }, avatar, name),
          h('div', { className: 'bt-set-card' }, tasks.map(task => h(TaskRow, { key: task.id, task, actions, roster, canPause: view.canPause === true, canEdit: view.canEdit === true && typeof actions.scheduleEdit === 'function', onView: publish }))))),
  ]
}

// A Bot's tasks in its settings form, with the way to add one.
export function BotSchedules({ bot, roster, actions }) {
  const view = useSchedules(actions)
  const [enabling, setEnabling] = useState(false)
  const [enableError, setEnableError] = useState('')
  if (view === null) return null
  const hasAnyService = view.available === true || view.scriptAvailable === true || (view.tasks?.length ?? 0) > 0
  const tasks = hasAnyService ? view.tasks.filter(task => task.botId === bot.id) : []
  const readOnly = Boolean(roster?.readOnly)
  const restartRequired = !hasAnyService && view.restartRequired === true
  const pending = !hasAnyService && view.pending === true
  const canEnable = !hasAnyService && !restartRequired && !pending && view.canEnable === true && typeof actions.scheduleEnable === 'function'
  const lockedDisabled = !hasAnyService && !restartRequired && !pending && !canEnable && view.reason === 'disabled'
  const enable = () => {
    if (enabling || !canEnable || readOnly) return
    setEnabling(true)
    setEnableError('')
    void Promise.resolve(actions.scheduleEnable())
      .then((next) => {
        setEnabling(false)
        if (next?.error) setEnableError(hostText(next.error))
        if (next !== undefined) publish(next)
      }, (failure) => {
        setEnabling(false)
        setEnableError(hostText(failure?.message ?? String(failure)))
      })
  }
  return h('section', { className: 'bt-set-section' },
    h('h3', null, t('Scheduled tasks')),
    h('div', { className: 'bt-set-card' },
      !hasAnyService
        ? [
            h('div', { key: 'off', className: 'bt-set-row bt-bs-row' },
              h('span', { className: 'bt-set-copy' }, h('span', { className: 'bt-set-hint' },
                pending ? t('Starting scheduled tasks…')
                  : restartRequired ? t('Restart DS Bot for scheduled tasks to take effect.')
                    : canEnable || lockedDisabled ? t('Scheduled tasks are off')
                      : view.reason === 'error' ? t('Scheduled tasks failed to start')
                        : t('Switch on Automation tasks on the Plugins page in Settings.'))),
              pending || restartRequired || lockedDisabled
                ? null
                : canEnable
                  ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: enabling || readOnly, onClick: enable }, enabling ? t('Turning on…') : t('Turn on scheduled tasks'))
                  : view.reason === 'error'
                    ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('schedules', bot.id) }, t('Scheduled tasks'))
                    : h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings('dsh', 'plugins') }, t('Open Plugins'))),
            enableError ? h('div', { key: 'err', className: 'bt-set-row bt-task-failed', role: 'alert' }, h('span', { className: 'bt-danger bt-set-hint' }, enableError)) : null,
          ]
        : [
            ...tasks.map(task => h(TaskRow, { key: task.id, task, actions, roster, canPause: view.canPause === true, canEdit: view.canEdit === true && typeof actions.scheduleEdit === 'function', onView: publish })),
            h('button', { key: 'new', type: 'button', className: 'bt-set-row bt-bs-row bt-gs-add', disabled: readOnly, onClick: () => { if (!readOnly) actions.openSettings('schedules', bot.id) } }, h(PlusIcon), t('New task')),
          ]))
}

// The details panel's line: the Bot's next tasks, or how to add one.
export function ScheduleSummary({ bot, actions }) {
  const view = useSchedules(actions)
  const hasAnyService = view?.available === true || view?.scriptAvailable === true || (view?.tasks?.length ?? 0) > 0
  const tasks = hasAnyService ? view.tasks.filter(task => task.botId === bot.id && task.status === 'active') : []
  const offLabel = view?.pending ? t('Starting scheduled tasks…')
    : view?.restartRequired ? t('Restart DS Bot for scheduled tasks to take effect.')
      : view?.canEnable || view?.reason === 'disabled' ? t('Scheduled tasks are off')
        : view?.reason === 'error' ? t('Scheduled tasks failed to start')
          : t('Switch on Automation tasks on the Plugins page in Settings.')
  return h('div', null,
    h('div', { className: 'bt-section-title' }, tasks.length === 0 ? t('Scheduled tasks') : t('Scheduled tasks · {count}', { count: tasks.length })),
    tasks.length === 0
      ? h('button', { type: 'button', className: 'bt-more', onClick: () => actions.openSettings('schedules', bot.id) }, view !== null && !hasAnyService ? offLabel : t('No scheduled tasks yet. Add one'))
      : h('div', { className: 'bt-task-list' }, tasks.slice(0, 3).map(task => h('button', { key: task.id, type: 'button', className: 'bt-task-line', onClick: () => actions.openSettings('schedules', `bot:${bot.id}`) },

          task.mode === 'script' ? h(CodeIcon) : h(ClockIcon), h('span', { className: 'bt-task-line-title' }, task.title), h('span', { className: 'bt-task-line-when' }, timingText(task))))))
}

export const SCHEDULE_CSS = `
.bt-task{gap:10px}
.bt-task[data-done]{opacity:.6}
.bt-task[data-busy]{opacity:.4}
.bt-task-title-line{display:flex;align-items:center;flex-wrap:wrap;gap:6px}
.bt-task-title{font-size:13px;line-height:18px;font-weight:500;overflow-wrap:anywhere}
.bt-task-badge{display:inline-flex;align-items:center;gap:4px;padding:1px 6px;border-radius:999px;border:.5px solid var(--bt-line-2);background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px;line-height:15px;font-weight:500;white-space:nowrap}
.bt-task-badge svg{width:11px;height:11px;flex:none}
.bt-task-code{font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;line-height:17px}
.bt-task-script-detail{flex-direction:column;align-items:stretch;gap:6px;padding-top:6px;padding-bottom:10px}
.bt-task-code-preview{margin:0;padding:8px 10px;border-radius:8px;border:.5px solid var(--bt-line);background:var(--bt-hover);color:var(--bt-ink);font-family:ui-monospace,SFMono-Regular,Menlo,Monaco,Consolas,monospace;font-size:12px;line-height:16px;white-space:pre-wrap;overflow-wrap:anywhere;max-height:180px;overflow:auto;user-select:text}
.bt-task-outcome{padding-top:6px;padding-bottom:8px}
.bt-task-outcome[data-kind=triggered] .bt-set-hint{color:var(--bt-ink)}
.bt-task-prompt{font-size:12px;line-height:16px;color:var(--bt-ink-2);display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden}
.bt-task-prompt[data-open]{display:block;-webkit-line-clamp:unset;overflow:visible;overflow-wrap:anywhere;white-space:pre-wrap}
.bt-task-copy{padding:0;border:0;background:none;font:inherit;text-align:left;cursor:pointer}
.bt-task-next{flex:none;font-size:12px;line-height:16px;color:var(--bt-ink-3);font-variant-numeric:tabular-nums;white-space:nowrap}
.bt-task-next[data-state=overdue]{color:var(--bt-danger)}
.bt-task-remove{display:inline-flex;align-items:center;justify-content:center;min-width:26px;height:26px;color:var(--bt-ink-3)}
.bt-task-remove svg{width:14px;height:14px}
.bt-task-remove[data-confirm]{background:color-mix(in srgb,var(--bt-danger) 10%,transparent);color:var(--bt-danger)}
.bt-task-head{display:flex;align-items:center;gap:6px}
.bt-task-form{animation:bt-q-in var(--bt-spring-shape),bt-veil-in .2s ease-out}
.bt-set-card>.bt-task-form[data-edit]{border-inline:0;border-bottom:0;border-radius:0;box-shadow:none}
.bt-task-edit-note{margin-inline-end:auto}
.bt-task-form .bt-bs-input:not(.bt-bs-area){flex:0 1 320px;max-width:58%}
.bt-sel.bt-task-bot{width:auto;min-width:min(220px,58%);max-width:58%}
.bt-task-when{display:flex;align-items:center;flex-wrap:wrap;gap:10px;padding-top:4px}
.bt-task-when .bt-input{width:auto;height:34px}
.bt-task-time{min-width:116px}
.bt-task-count{width:76px!important}
.bt-task-unit{width:auto;height:34px}
.bt-task-every{font-size:13px;color:var(--bt-ink-2)}
.bt-task-days{display:flex;gap:6px}
.bt-task-day{width:32px;height:32px;border-radius:50%;border:.5px solid var(--bt-line-2);background:var(--bt-hover);color:var(--bt-ink-2);font:inherit;font-size:12px;font-weight:500;cursor:pointer;transition:background-color .14s ease,color .14s ease,border-color .14s ease}
.bt-task-day:hover{background:var(--bt-active);color:var(--bt-ink)}
.bt-task-day[aria-pressed=true]{background:var(--bt-user);border-color:var(--bt-user);color:var(--bt-user-ink)}
.bt-task-foot{justify-content:flex-end;gap:8px}
.bt-task-foot .bt-send{height:28px;font-size:12px}
.bt-task-off{align-items:center;gap:8px;padding:28px 20px;text-align:center}
.bt-task-off>*+*{border-top:0}
.bt-task-off-mark{width:44px;height:44px;border-radius:50%;background:var(--bt-hover);display:flex;align-items:center;justify-content:center;color:var(--bt-ink-2)}
.bt-task-off-mark svg{width:20px;height:20px}
.bt-task-off-title{font-size:14px;line-height:20px;font-weight:600}
.bt-task-off .bt-set-hint{max-width:380px}
.bt-task-list{display:flex;flex-direction:column;gap:2px}
.bt-task-line{display:flex;align-items:center;gap:8px;width:100%;min-width:0;padding:6px 8px;border:0;border-radius:8px;background:none;color:var(--bt-ink);font:inherit;font-size:13px;text-align:left;cursor:pointer;transition:background-color .12s ease}
.bt-task-line:hover{background:var(--bt-hover)}
.bt-task-line svg{flex:none;color:var(--bt-ink-3)}
.bt-task-line-title{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-task-line-when{flex:none;font-size:12px;color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-task-form{animation:none}}
@container (max-width:440px){
  .bt-task-form .bt-bs-input:not(.bt-bs-area){flex:none;width:100%;min-width:0;max-width:100%}
  .bt-sel.bt-task-bot{min-width:0;max-width:100%;width:100%}
}
@media (max-width:768px){
  .bt-task-form .bt-bs-input:not(.bt-bs-area){flex:none;width:100%;min-width:0;max-width:100%}
  .bt-sel.bt-task-bot{min-width:0;max-width:100%;width:100%}
}
/* Phone-width viewports: the form's fixed minimums would overflow; let the
   fields wrap and share the row. */
@media (max-width:640px){
  .bt-task-time{min-width:0;flex:1 1 110px}
  .bt-task-count{width:auto!important;flex:1 1 72px}
}
`
