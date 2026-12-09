import { createElement as h, useCallback, useEffect, useId, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { call } from '../../../ds-bot/src/client/api.js'
import { t } from '../../../ds-bot/src/client/i18n.js'
import { ChevronRightIcon, PeopleIcon } from '../../../ds-bot/src/client/icons.js'
import { useEscape } from '../../../ds-bot/src/client/overlay-hooks.js'
import { SelectMenu } from '../../../ds-bot/src/client/ui/controls.js'
import { canViewSubagent, subagentPath } from './classic-session-data.js'

export function useClassicTab() {
  const id = useId()
  const [tab, setTab] = useState('conversation')
  return {
    id, tab, setTab,
    panelProps: panel => ({
      id: `${id}-panel-${panel}`,
      role: 'tabpanel',
      'aria-labelledby': `${id}-tab-${panel}`,
    }),
  }
}

function useSettledCursor(data) {
  const cursor = useSyncExternalStore(data.cursor.subscribe, data.cursor.getSnapshot)
  const [settled, setSettled] = useState(cursor)
  useEffect(() => {
    const timer = setTimeout(() => setSettled(cursor), 300)
    return () => clearTimeout(timer)
  }, [cursor])
  return settled
}

export function ClassicSessionBar({ sessionId, data, tabs, viewedId, onSelect }) {
  const cursor = useSettledCursor(data)
  const [catalog, setCatalog] = useState(null)
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    const request = new AbortController()
    void call('session-subagents', { sessionId }, request.signal).then(value => {
      if (!request.signal.aborted && value?.sessionId === sessionId) setCatalog({ rows: value.descendants ?? [] })
    }, () => {
      if (!request.signal.aborted) setCatalog({ error: true })
    })
    return () => request.abort()
  }, [sessionId, cursor, refresh])

  const rows = catalog?.rows ?? []
  const selected = viewedId && rows.some(row => row.id === viewedId) ? viewedId : viewedId ? '#current' : ''
  const options = [['conversation', t('Conversation')], ['trace', t('Prompt trace')]]
  const selectTab = tab => {
    if (tab === 'trace' && viewedId) onSelect([])
    tabs.setTab(tab)
  }
  const navigate = event => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
    event.preventDefault()
    const target = event.key === 'Home' ? 'conversation' : event.key === 'End' ? 'trace'
      : tabs.tab === 'trace' ? 'conversation' : 'trace'
    selectTab(target)
    event.currentTarget.ownerDocument.getElementById(`${tabs.id}-tab-${target}`)?.focus()
  }
  const subagentOptions = useMemo(() => {
    const list = [{ value: '', label: t('Parent session') }]
    if (selected === '#current') {
      list.push({ value: '#current', label: t('Subagent session'), disabled: true })
    }
    for (const row of rows) {
      const status = row.status === 'running' ? t('Running') : row.status === 'inactive' ? t('Inactive') : t('Unavailable')
      const detail = row.external ? t('External') : status
      list.push({
        value: row.id,
        label: `${'\u00A0\u00A0'.repeat(Math.max(0, row.depth - 1))}${row.title || row.agentName || row.id} · ${detail}`,
        disabled: !canViewSubagent(row),
      })
    }
    if (!rows.length) {
      list.push({
        value: '__empty__',
        label: !catalog ? t('Loading…') : catalog.error ? t('Unavailable') : t('No subagents'),
        disabled: true,
      })
    }
    return list
  }, [rows, selected, catalog])

  const triggerRefresh = () => setRefresh(value => value + 1)

  return h('div', { className: 'dsb-classic-session-bar' },
    h('div', { className: 'dsb-classic-session-bar-inner' },
      h('div', { className: 'dsb-classic-tabs', role: 'tablist', 'aria-label': t('Session views') },
        options.map(([id, label]) => h('button', {
          key: id,
          type: 'button',
          role: 'tab',
          className: 'dsb-classic-tab',
          id: `${tabs.id}-tab-${id}`,
          'aria-selected': tabs.tab === id,
          'aria-controls': `${tabs.id}-panel-${id}`,
          tabIndex: tabs.tab === id ? 0 : -1,
          onClick: () => selectTab(id),
          onKeyDown: navigate,
        }, label))),
      h('div', {
        className: 'dsb-classic-subagent-pick',
        'data-empty': rows.length === 0 && !viewedId ? '' : undefined,
        onFocus: triggerRefresh,
        onPointerDown: triggerRefresh,
      },
      h('span', { className: 'dsb-classic-subagent-ico', 'aria-hidden': true }, h(PeopleIcon)),
      rows.length > 0 ? h('span', { className: 'dsb-classic-subagent-count', 'aria-hidden': true }, String(rows.length)) : null,
      h(SelectMenu, {
        value: selected,
        options: subagentOptions,
        variant: 'compact',
        className: 'dsb-classic-subagent-sel',
        'aria-label': t('Subagents'),
        onChange: id => {
          const path = id ? subagentPath(rows, id) : []
          if (id && path.length === 0) return
          onSelect(path)
          tabs.setTab('conversation')
        },
      }))))
}

const stepKey = step => `${step.turn}:${step.step}`

export function ClassicPromptTrace({ sessionId, data, active, panelProps }) {
  const cursor = useSettledCursor(data)
  const [beforeSeq, setBeforeSeq] = useState(undefined)
  const [choice, setChoice] = useState(null)
  const [trace, setTrace] = useState(null)
  const [pending, setPending] = useState(true)
  const [error, setError] = useState(false)
  const [refresh, setRefresh] = useState(0)
  const liveCursor = beforeSeq === undefined ? cursor : null
  useEffect(() => {
    if (!active) return undefined
    const request = new AbortController()
    setPending(true)
    setError(false)
    void call('session-trace', {
      sessionId,
      ...(choice ?? {}),
      ...(beforeSeq === undefined ? {} : { beforeSeq }),
    }, request.signal).then(value => {
      if (request.signal.aborted || value?.sessionId !== sessionId) return
      setTrace({ value, beforeSeq, choice })
      setPending(false)
    }, () => {
      if (request.signal.aborted) return
      setError(true)
      setPending(false)
    })
    return () => request.abort()
  }, [active, sessionId, choice, beforeSeq, liveCursor, refresh])

  const pageTo = seq => { setChoice(null); setBeforeSeq(seq) }
  const page = trace?.beforeSeq === beforeSeq ? trace?.value : null
  const { steps = [], nextBeforeSeq, selected, prompt } = page ?? {}
  const matchesSelection = page && (choice
    ? selected && stepKey(selected) === stepKey(choice)
    : trace?.choice === null)
  const loading = pending || !matchesSelection
  const pickedStep = choice ?? (beforeSeq === undefined ? null : selected)
  const stepOptions = [...steps].reverse()
  if (pickedStep && !steps.some(step => stepKey(step) === stepKey(pickedStep))) stepOptions.push(pickedStep)
  const labelOf = step => t('Turn {turn} · Step {step}', { turn: step.turn, step: step.step })
  const menuOptions = [
    { value: '', label: selected && !pickedStep && matchesSelection ? labelOf(selected) : t('Latest step') },
    ...stepOptions.map(step => ({ value: stepKey(step), label: labelOf(step) })),
  ]
  return h('section', { ...panelProps, hidden: !active, tabIndex: 0, className: 'dsb-classic-trace' },
    h('div', { className: 'dsb-classic-trace-inner' },
      h('header', { className: 'dsb-classic-trace-head' },
        h('div', { className: 'dsb-classic-trace-copy' },
          h('h2', null, t('Prompt trace')),
          h('p', null, t('Recorded prompt before provider formatting.'))),
        trace ? h('div', { className: 'dsb-classic-trace-controls' },
          stepOptions.length ? h(SelectMenu, {
            value: pickedStep ? stepKey(pickedStep) : '',
            options: menuOptions,
            disabled: pending,
            variant: 'compact',
            className: 'dsb-classic-trace-sel',
            'aria-label': t('Model step'),
            onChange: value => {
              if (value === '') { pageTo(undefined); return }
              const step = stepOptions.find(row => stepKey(row) === value)
              if (step) setChoice({ turn: step.turn, step: step.step })
            },
          }) : null,
          beforeSeq !== undefined ? h('button', { type: 'button', className: 'bt-soft-sm', disabled: pending, onClick: () => pageTo(undefined) }, t('Newest steps')) : null,
          nextBeforeSeq != null ? h('button', { type: 'button', className: 'bt-soft-sm', disabled: pending, onClick: () => pageTo(nextBeforeSeq) }, t('Older steps')) : null) : null),
      error ? h('p', { className: 'dsb-classic-trace-state is-error', role: 'alert' }, t('Couldn’t load the prompt trace.'), ' ',
        h('button', { type: 'button', className: 'bt-soft-sm', onClick: () => setRefresh(n => n + 1) }, t('Retry')))
        : loading ? h('p', { className: 'dsb-classic-trace-state', role: 'status' }, t('Loading…'))
          : !selected ? h('p', { className: 'dsb-classic-trace-state' }, t('No model steps recorded yet.'))
            : !prompt ? h('p', { className: 'dsb-classic-trace-state' }, t('This step’s prompt has not been recorded yet.')) : null,
      !error && matchesSelection && selected && prompt ? h(RecordedPrompt, { key: stepKey(selected), prompt }) : null))
}

function RecordedPrompt({ prompt }) {
  const { header, messages, omitted, system } = prompt
  const incomplete = omitted.header || omitted.system || omitted.messages > 0
  return h('div', { className: 'dsb-classic-trace-list' },
    incomplete ? h('p', { className: 'dsb-classic-trace-notice' }, t('Some prompt data was omitted because of size limits.')) : null,
    header ? h('details', { className: 'dsb-classic-trace-entry' },
      h('summary', null,
        h('span', { className: 'dsb-classic-trace-role' }, t('Request configuration')),
        h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
      h('pre', null, JSON.stringify(header, null, 2))) : null,
    system && !messages.some(message => message.id === system.id) ? h('details', { className: 'dsb-classic-trace-entry' },
      h('summary', null,
        h('span', { className: 'dsb-classic-trace-role' }, t('System prompt')),
        h('span', { className: 'dsb-trigger-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
      renderPromptBlocks(system.content)) : null,
    messages.map((message, index) => h('article', {
      key: message.id ?? index,
      className: 'dsb-classic-trace-entry',
    }, h('h3', { className: 'dsb-classic-trace-role' }, message.role), renderPromptBlocks(message.content))))
}

const renderPromptBlocks = blocks => blocks?.map((block, i) => h('pre', { key: i }, block.type === 'text' ? block.text : JSON.stringify(block, null, 2)))

export function ClassicStatsFooter({ data }) {
  const stats = useSyncExternalStore(data.stats.subscribe, data.stats.getSnapshot)
  const [open, setOpen] = useState(false)
  const footerRef = useRef(null)
  const close = useCallback(() => setOpen(false), [])
  useEscape(close, open, { priority: 25 })
  useEffect(() => {
    if (!open || typeof document === 'undefined') return undefined
    const onDown = (event) => {
      if (footerRef.current && event.target && footerRef.current.contains(event.target)) return
      close()
    }
    document.addEventListener('mousedown', onDown)
    return () => document.removeEventListener('mousedown', onDown)
  }, [open, close])

  const { tokenUsage, contextPressure, sessionStats } = stats?.values ?? {}
  const number = (n, digits = 0) => Number.isFinite(n) ? n.toLocaleString(undefined, { maximumFractionDigits: digits }) : '—'
  const duration = ms => Number.isFinite(ms) ? `${number(ms / 1000, 2)} s` : '—'
  const average = sessionStats?.ttftSteps > 0 ? sessionStats.ttftMs / sessionStats.ttftSteps : null
  const metrics = [
    ['Uncached input', number(tokenUsage?.uncachedInputTokens)],
    ['Output tokens', number(tokenUsage?.outputTokens)],
    ['Cache read', number(tokenUsage?.cacheReadTokens)],
    ['Cache write', number(tokenUsage?.cacheWriteTokens)],
    ['Context window', Number.isFinite(contextPressure?.percent) ? `${number(contextPressure.percent)}%` : '—'],
    ['Model time', duration(sessionStats?.llmMs)],
    ['Tool time', duration(sessionStats?.toolMs)],
    ['Avg. first token', duration(average)],
  ]
  const hasActivity = (tokenUsage?.uncachedInputTokens ?? 0) > 0
    || (tokenUsage?.outputTokens ?? 0) > 0
    || (tokenUsage?.cacheReadTokens ?? 0) > 0
    || (sessionStats?.llmMs ?? 0) > 0
    || (sessionStats?.toolMs ?? 0) > 0
  const summaryBits = []
  if (hasActivity) {
    if (Number.isFinite(tokenUsage?.uncachedInputTokens)) summaryBits.push([t('Uncached input'), number(tokenUsage.uncachedInputTokens)])
    if (Number.isFinite(tokenUsage?.outputTokens)) summaryBits.push([t('Output tokens'), number(tokenUsage.outputTokens)])
    if (Number.isFinite(tokenUsage?.cacheReadTokens) && tokenUsage.cacheReadTokens > 0) summaryBits.push([t('Cache read'), number(tokenUsage.cacheReadTokens)])
    if (Number.isFinite(sessionStats?.llmMs)) summaryBits.push([t('Model time'), duration(sessionStats.llmMs)])
  }

  return h('footer', { ref: footerRef, className: 'dsb-classic-stats', 'aria-label': t('Session statistics'), 'data-open': open ? '' : undefined },
    h('button', {
      type: 'button',
      className: 'dsb-classic-stats-summary',
      'aria-expanded': open,
      onClick: () => setOpen(v => !v),
    },
    summaryBits.length > 0
      ? summaryBits.map(([label, value], index) => h('span', { key: label, className: 'dsb-classic-stats-bit' },
        index > 0 ? h('span', { className: 'dsb-classic-stats-sep', 'aria-hidden': true }, '·') : null,
        h('span', { className: 'dsb-classic-stats-k' }, label),
        h('span', { className: 'dsb-classic-stats-v' }, value)))
      : h('span', { className: 'dsb-classic-stats-empty' }, t('Session statistics')),
    h('span', { className: 'dsb-classic-stats-chev', 'aria-hidden': true }, h(ChevronRightIcon))),
    h('dl', { className: 'dsb-classic-stats-grid', 'aria-hidden': !open || undefined },
      metrics.map(([label, value]) => h('div', { key: label }, h('dt', null, t(label)), h('dd', null, value)))))
}
