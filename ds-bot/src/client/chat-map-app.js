// Thread Map Side App: an interactive branching conversation timeline & leftover
// to-do panel inside the unified right-hand sidebar (`BotPanel`).
// Shows the original starting problem, a continuous cubic-Bézier branch/merge graph
// aligned to measured row centers, click-to-jump transcript navigation, passive scroll
// position sync, and persisted follow-up to-dos (with composer draft insert and group sync).
import { createElement as h, Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { call } from './api.js'
import { hostText, language, t } from './i18n.js'
import { CheckIcon, ChevronDownIcon, ChevronRightIcon, CloseIcon, ListCheckIcon, PlusIcon, ThreadMapIcon } from './icons.js'
import { findMessageRow, highlightMessage } from './message-jump.js'
import { currentPart, turnOutlineOf } from './text.js'
import { Segmented } from './ui/controls.js'
import { applyBranchCollapse, computeFlowGraph, lineageOf } from '../shared/chat-map.js'

const SparkIcon = () => h('svg', { width: 13, height: 13, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M10 2.5l1.6 4.7 4.7 1.6-4.7 1.6L10 15.1l-1.6-4.7-4.7-1.6 4.7-1.6z' }),
  h('path', { d: 'M15.8 13.5l.6 1.8 1.8.6-1.8.6-.6 1.8-.6-1.8-1.8-.6 1.8-.6z' }))

const RefreshIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M15.5 10a5.5 5.5 0 1 1-1.55-3.82' }),
  h('path', { d: 'M15.5 3.6v3.4h-3.4' }))

const JumpArrowIcon = () => h('svg', { width: 12, height: 12, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.7, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M5.5 10h9M10.5 6l4 4-4 4' }))

const OriginMarkIcon = () => h('svg', { width: 14, height: 14, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.6, 'aria-hidden': true },
  h('circle', { cx: 10, cy: 10, r: 6.5 }),
  h('circle', { cx: 10, cy: 10, r: 2.2, fill: 'currentColor', stroke: 'none' }))

const SendDraftIcon = () => h('svg', { width: 12, height: 12, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.65, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('path', { d: 'M4 10h11M11 6l4 4-4 4' }))

const ShareGroupIcon = () => h('svg', { width: 12, height: 12, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.55, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
  h('circle', { cx: 7.5, cy: 7.5, r: 2.6 }),
  h('path', { d: 'M3 15.8c.5-2.3 2.2-3.7 4.5-3.7s4 1.4 4.5 3.7' }),
  h('path', { d: 'M13 6.2a2.4 2.4 0 0 1 0 4.3M14.5 12.6c1.2.5 2 1.6 2.3 3.2' }))

function formatTurnLabel(turn, endTurn) {
  if (!Number.isInteger(turn)) return ''
  if (Number.isInteger(endTurn) && endTurn > turn) return `T${turn}–${endTurn}`
  return `T${turn}`
}

function samePrefix(a, b) {
  const norm = s => String(s ?? '').replace(/…+$/, '').replace(/\s+/g, '').trim().toLowerCase()
  const na = norm(a)
  const nb = norm(b)
  if (!na || !nb) return false
  return na === nb || na.startsWith(nb) || nb.startsWith(na)
}

function formatShortTime(ms) {
  if (!Number.isFinite(ms)) return ''
  try {
    const d = new Date(ms)
    const hh = String(d.getHours()).padStart(2, '0')
    const mm = String(d.getMinutes()).padStart(2, '0')
    return `${hh}:${mm}`
  } catch { return '' }
}

/**
 * Passively tracks which turn number is closest to the upper-middle reading line
 * of the live chat transcript while the Thread Map tab is visible.
 */
function useActiveTranscriptTurn(sessionId, enabled) {
  const [activeTurn, setActiveTurn] = useState(null)
  useEffect(() => {
    if (!enabled || !sessionId || typeof document === 'undefined') {
      setActiveTurn(null)
      return undefined
    }
    let frame = 0
    const measure = () => {
      frame = 0
      const scroller = document.querySelector('[data-bt-scroll]')
      if (!scroller) return
      const box = scroller.getBoundingClientRect()
      const focusY = box.top + Math.min(box.height * 0.36, 260)
      const rows = scroller.querySelectorAll('[data-bt-message-turn]')
      let bestTurn = null
      let bestDist = Infinity
      for (const row of rows) {
        const turnAttr = row.getAttribute('data-bt-message-turn')
        const turn = Number(turnAttr)
        if (!Number.isInteger(turn)) continue
        const r = row.getBoundingClientRect()
        if (r.bottom < box.top || r.top > box.bottom) continue
        const dist = Math.abs(r.top - focusY)
        if (dist < bestDist) {
          bestDist = dist
          bestTurn = turn
        }
      }
      if (bestTurn !== null) {
        setActiveTurn(prev => (prev === bestTurn ? prev : bestTurn))
      }
    }
    const schedule = () => {
      if (!frame && typeof requestAnimationFrame === 'function') frame = requestAnimationFrame(measure)
    }
    const onScroll = (event) => {
      if (event?.target instanceof Element && !event.target.hasAttribute('data-bt-scroll')) return
      schedule()
    }
    document.addEventListener('scroll', onScroll, true)
    window.addEventListener('resize', schedule)
    schedule()
    return () => {
      if (frame && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame)
      document.removeEventListener('scroll', onScroll, true)
      window.removeEventListener('resize', schedule)
    }
  }, [sessionId, enabled])
  return activeTurn
}

function laneToneClass(lane) {
  if (lane === 1) return 'bt-cmap-lane-1'
  if (lane >= 2) return 'bt-cmap-lane-2'
  return 'bt-cmap-lane-0'
}

function FlowRailSvg({ graph, lineage, activeNodeId, inViewNodeId, selectedNodeId }) {
  if (graph.points.length === 0) return null
  const dimming = lineage !== null
  return h('svg', {
    className: 'bt-cmap-rail',
    width: graph.railWidth,
    height: graph.height,
    viewBox: `0 0 ${graph.railWidth} ${graph.height}`,
    'aria-hidden': true,
  },
  graph.edges.map((edge) => {
    const lit = !dimming || lineage.edgeIds.has(edge.id)
    const cls = [
      'bt-cmap-edge',
      `bt-cmap-edge-${edge.kind}`,
      laneToneClass(edge.lane),
      dimming ? (lit ? 'is-lit' : 'is-dim') : '',
    ].filter(Boolean).join(' ')
    return h('path', { key: edge.id, d: edge.d, className: cls })
  }),
  graph.stubs.map((stub) => {
    const lit = !dimming || lineage.nodeIds.has(stub.nodeId)
    const cls = [
      'bt-cmap-stub',
      laneToneClass(stub.lane),
      dimming ? (lit ? 'is-lit' : 'is-dim') : '',
    ].filter(Boolean).join(' ')
    return h('line', { key: stub.id, x1: stub.x, y1: stub.y1, x2: stub.x, y2: stub.y2, className: cls })
  }),
  graph.points.map((pt) => {
    const lit = !dimming || lineage.nodeIds.has(pt.id)
    const isNow = pt.id === inViewNodeId
    const isSelected = pt.id === selectedNodeId || pt.id === activeNodeId
    const groupCls = [
      'bt-cmap-pt',
      `bt-cmap-pt-${pt.kind}`,
      laneToneClass(pt.lane),
      dimming ? (lit ? 'is-lit' : 'is-dim') : '',
      isNow ? 'is-now' : '',
      isSelected ? 'is-selected' : '',
    ].filter(Boolean).join(' ')
    if (pt.kind === 'origin') {
      return h('g', { key: pt.id, className: groupCls },
        h('circle', { cx: pt.x, cy: pt.y, r: 8, className: 'bt-cmap-pt-halo' }),
        h('circle', { cx: pt.x, cy: pt.y, r: 4.5, className: 'bt-cmap-pt-fill' }),
        h('circle', { cx: pt.x, cy: pt.y, r: 1.6, className: 'bt-cmap-pt-core' }))
    }
    if (pt.kind === 'merge') {
      return h('g', { key: pt.id, className: groupCls },
        isNow || isSelected ? h('circle', { cx: pt.x, cy: pt.y, r: 8.5, className: 'bt-cmap-pt-ring' }) : null,
        h('circle', { cx: pt.x, cy: pt.y, r: 5, className: 'bt-cmap-pt-merge-outer' }),
        h('circle', { cx: pt.x, cy: pt.y, r: 2, className: 'bt-cmap-pt-merge-inner' }))
    }
    if (pt.kind === 'decision') {
      return h('g', { key: pt.id, className: groupCls },
        isNow || isSelected ? h('circle', { cx: pt.x, cy: pt.y, r: 8.5, className: 'bt-cmap-pt-ring' }) : null,
        h('rect', {
          x: pt.x - 3.6,
          y: pt.y - 3.6,
          width: 7.2,
          height: 7.2,
          rx: 1.2,
          transform: `rotate(45 ${pt.x} ${pt.y})`,
          className: 'bt-cmap-pt-fill',
        }))
    }
    if (pt.kind === 'open' || pt.status === 'open') {
      return h('g', { key: pt.id, className: groupCls },
        isNow || isSelected ? h('circle', { cx: pt.x, cy: pt.y, r: 8.5, className: 'bt-cmap-pt-ring' }) : null,
        h('circle', { cx: pt.x, cy: pt.y, r: 4.1, className: 'bt-cmap-pt-open' }))
    }
    return h('g', { key: pt.id, className: groupCls },
      isNow || isSelected ? h('circle', { cx: pt.x, cy: pt.y, r: 8, className: 'bt-cmap-pt-ring' }) : null,
      h('circle', { cx: pt.x, cy: pt.y, r: pt.status === 'active' ? 4.1 : 3.5, className: 'bt-cmap-pt-fill' }))
  }))
}

function FlowNodeRow({
  node,
  branch,
  mergedBranchLabels,
  isBranchHead,
  branchSize,
  hiddenCount,
  isCollapsed,
  linkedTodos,
  showPartTag,
  dimmed,
  isSelected,
  isInView,
  isExpanded,
  earlierHint,
  readOnly,
  todoBusy,
  onHover,
  onJump,
  onToggleExpand,
  onToggleCollapse,
  onOpenTodosForNode,
  onToggleTodo,
  onAskNode,
  onAddTodoFromNode,
  registerAnchor,
}) {
  const openLinked = linkedTodos.filter(item => !item.done)
  const turnLabel = formatTurnLabel(node.turn, node.endTurn)
  const timeLabel = formatShortTime(node.time)
  const isSide = (node.lane ?? 0) > 0
  const showBranchTag = Boolean(isSide && isBranchHead && branch?.label && !samePrefix(node.title, branch.label))
  const showCollapseBtn = isBranchHead && branchSize > 1
  const rowCls = [
    'bt-cmap-row',
    laneToneClass(node.lane),
    isSide ? 'is-side' : 'is-main',
    node.kind === 'merge' ? 'is-merge' : '',
    dimmed ? 'is-dim' : '',
    isSelected ? 'is-selected' : '',
    isInView ? 'is-now' : '',
  ].filter(Boolean).join(' ')

  return h('div', {
    role: 'listitem',
    className: rowCls,
    'data-node-id': node.id,
    'data-kind': node.kind,
    'data-lane': node.lane ?? 0,
    onMouseEnter: () => onHover(node.id),
    onMouseLeave: () => onHover(null),
  },
  h('div', { className: 'bt-cmap-row-main' },
    h('button', {
      type: 'button',
      className: 'bt-cmap-row-hit',
      'aria-current': isSelected || isInView ? 'location' : undefined,
      title: turnLabel ? t('Jump to {turn}', { turn: turnLabel }) : t('Jump to message'),
      onClick: () => onJump(node),
    },
    h('span', { className: 'bt-cmap-row-head' },
      h('span', { className: 'bt-cmap-dot-anchor', ref: el => registerAnchor(node.id, el), 'aria-hidden': true }),
      h('span', { className: 'bt-cmap-row-title' }, node.title),
      turnLabel ? h('span', { className: 'bt-cmap-turn', title: timeLabel || undefined },
        turnLabel,
        h('span', { className: 'bt-cmap-jump-ico', 'aria-hidden': true }, h(JumpArrowIcon))) : null),
    node.summary ? h('span', { className: 'bt-cmap-row-sum' }, node.summary) : null),
    h('button', {
      type: 'button',
      className: 'bt-cmap-expand-btn',
      'aria-expanded': isExpanded,
      'aria-label': isExpanded ? t('Hide node details') : t('Show node details'),
      title: isExpanded ? t('Hide details') : t('Details'),
      onClick: (event) => { event.stopPropagation(); onToggleExpand(node.id) },
    }, h(isExpanded ? ChevronDownIcon : ChevronRightIcon))),

  (showPartTag || node.speaker || mergedBranchLabels.length > 0 || showBranchTag || (isSide && node.status === 'open') || openLinked.length > 0 || showCollapseBtn)
    ? h('div', { className: 'bt-cmap-row-tags' },
        showPartTag ? h('span', { className: 'bt-cmap-tag' }, t('Part {n}', { n: (node.partIndex ?? 0) + 1 })) : null,
        node.speaker ? h('span', { className: 'bt-cmap-tag' }, node.speaker) : null,
        mergedBranchLabels.length > 0
          ? h('span', { className: 'bt-cmap-tag bt-cmap-tag-merge' },
              t('Merged {label}', { label: mergedBranchLabels.join(', ') }))
          : null,
        showBranchTag
          ? h('span', { className: `bt-cmap-tag bt-cmap-tag-branch ${laneToneClass(node.lane)}` }, branch.label)
          : null,
        isSide && node.status === 'open'
          ? h('span', { className: `bt-cmap-tag bt-cmap-tag-open ${laneToneClass(node.lane)}` }, t('Open branch'))
          : null,
        showCollapseBtn
          ? h('button', {
              type: 'button',
              className: 'bt-cmap-tag-btn',
              onClick: (event) => { event.stopPropagation(); onToggleCollapse(node.branchId) },
            }, isCollapsed
              ? t('+{count} hidden', { count: hiddenCount })
              : t('Fold {count}', { count: branchSize }))
          : null,
        openLinked.length > 0
          ? h('button', {
              type: 'button',
              className: 'bt-cmap-tag-btn bt-cmap-tag-todo',
              onClick: (event) => { event.stopPropagation(); onOpenTodosForNode(node.id) },
            }, h(ListCheckIcon), openLinked.length === 1 ? t('1 to-do') : t('{count} to-dos', { count: openLinked.length }))
          : null)
    : null,

  isExpanded
    ? h('div', { className: 'bt-cmap-detail' },
        node.snippet ? h('blockquote', { className: 'bt-cmap-snippet' }, node.snippet) : null,
        earlierHint ? h('p', { className: 'bt-cmap-earlier-note' }, t('This node is in an earlier part. Scroll up in the chat to load earlier messages.')) : null,
        linkedTodos.length > 0
          ? h('div', { className: 'bt-cmap-detail-todos' },
              linkedTodos.map(item => h('label', {
                key: item.id,
                className: 'bt-cmap-mini-todo',
                'data-checked': item.done || undefined,
              },
              h('input', {
                type: 'checkbox',
                className: 'bt-cmap-cb-in',
                checked: item.done === true,
                disabled: readOnly || todoBusy,
                onChange: () => onToggleTodo(item),
              }),
              h('span', { className: 'bt-cmap-cb', 'aria-hidden': true }, item.done ? h(CheckIcon) : null),
              h('span', { className: 'bt-cmap-mini-todo-text' }, item.text))))
          : null,
        h('div', { className: 'bt-cmap-detail-actions' },
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => onJump(node) }, t('Jump to chat')),
          !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => onAskNode(node) }, t('Add to chat')) : null,
          !readOnly ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: todoBusy, onClick: () => onAddTodoFromNode(node) }, t('Save as to-do')) : null))
    : null)
}

function TodoRow({ item, isGroup, readOnly, busy, highlighted, onToggle, onRemove, onJump, onAsk, onSyncRoom }) {
  const turnLabel = Number.isInteger(item.turn) ? `T${item.turn}` : ''
  const isShared = item.source === 'room' || Boolean(item.syncedRoomTodoId)
  return h('div', {
    role: 'listitem',
    className: ['bt-cmap-todo', item.done ? 'is-done' : '', highlighted ? 'is-highlight' : ''].filter(Boolean).join(' '),
    'data-todo-id': item.id,
  },
  h('label', { className: 'bt-cmap-todo-check', 'data-checked': item.done || undefined },
    h('input', {
      type: 'checkbox',
      className: 'bt-cmap-cb-in',
      checked: item.done === true,
      disabled: readOnly || busy,
      'aria-label': item.done ? t('Mark incomplete: {text}', { text: item.text }) : t('Mark complete: {text}', { text: item.text }),
      onChange: () => onToggle(item),
    }),
    h('span', { className: 'bt-cmap-cb', 'aria-hidden': true }, item.done ? h(CheckIcon) : null)),
  h('div', { className: 'bt-cmap-todo-body' },
    h('span', { className: 'bt-cmap-todo-text' }, item.text),
    h('div', { className: 'bt-cmap-todo-meta' },
      turnLabel
        ? h('button', {
            type: 'button',
            className: 'bt-cmap-tag-btn',
            title: t('Jump to {turn}', { turn: turnLabel }),
            onClick: () => onJump(item),
          }, turnLabel)
        : null,
      isShared ? h('span', { className: 'bt-cmap-tag bt-cmap-tag-merge' }, t('Shared')) : null,
      item.source === 'user' ? h('span', { className: 'bt-cmap-tag' }, t('Manual')) : null)),
  h('div', { className: 'bt-cmap-todo-acts' },
    !readOnly && !item.done
      ? h('button', {
          type: 'button',
          className: 'bt-cmap-act',
          title: t('Add to chat'),
          'aria-label': t('Add to chat'),
          onClick: () => onAsk(item),
        }, h(SendDraftIcon))
      : null,
    !readOnly && isGroup && !isShared
      ? h('button', {
          type: 'button',
          className: 'bt-cmap-act',
          disabled: busy,
          title: t('Add to group to-dos'),
          'aria-label': t('Add to group to-dos'),
          onClick: () => onSyncRoom(item),
        }, h(ShareGroupIcon))
      : null,
    !readOnly
      ? h('button', {
          type: 'button',
          className: 'bt-cmap-act bt-cmap-act-del',
          disabled: busy,
          title: t('Remove to-do'),
          'aria-label': t('Remove to-do'),
          onClick: () => onRemove(item),
        }, h(CloseIcon))
      : null))
}

const noSessions = () => ''
const noStatus = () => false

export function ChatMapView({ subject, roster, actions, visible = true, useSessions = noSessions, useSessionStatus = noStatus }) {
  const bot = roster?.byId?.[subject]
  const room = roster?.roomsById?.[subject]
  const isGroup = room !== undefined
  const scopeId = bot?.id ?? room?.id ?? subject
  const activeSessionId = bot ? currentPart(bot) : (room ? (room.sessionId ?? room.id) : subject)
  const readOnly = Boolean(roster?.readOnly)

  // Subscribe softly to turn count + running edge so the map stays aware of new replies.
  const turnSignal = useSessions((list) => {
    const outline = list ? turnOutlineOf(list, activeSessionId) : null
    const count = Array.isArray(outline) ? outline.length : 0
    const replies = Array.isArray(outline) ? outline.reduce((sum, entry) => sum + (entry?.response ? 1 : 0), 0) : 0
    return `${count}:${replies}`
  })
  const running = useSessionStatus(map => map?.get?.(activeSessionId)?.running === true)
  const roomSeq = room?.seq ?? 0
  const roomTodoSig = isGroup ? (room?.todos ?? []).map(item => `${item.id}:${item.done ? 1 : 0}`).join(',') : ''

  const [tab, setTab] = useState('flow')
  const [range, setRange] = useState('current')
  const [state, setState] = useState({
    loading: true,
    analyzing: false,
    map: null,
    staleCount: 0,
    hasEarlierParts: false,
    partCount: 1,
    error: null,
  })
  const [hoveredNodeId, setHoveredNodeId] = useState(null)
  const [hoveredBranchId, setHoveredBranchId] = useState(null)
  const [selectedNodeId, setSelectedNodeId] = useState(null)
  const [expandedNodeId, setExpandedNodeId] = useState(null)
  const [earlierHintNodeId, setEarlierHintNodeId] = useState(null)
  const [collapsedBranches, setCollapsedBranches] = useState(() => new Set())
  const [todoDraft, setTodoDraft] = useState('')
  const [todoFilterNodeId, setTodoFilterNodeId] = useState(null)
  const [todoPending, setTodoPending] = useState(0)
  const todoBusy = todoPending > 0

  const listRef = useRef(null)
  const anchorRefs = useRef(new Map())
  const [rowCenters, setRowCenters] = useState(() => Object.create(null))
  const mountedRef = useRef(true)
  const reqGenRef = useRef(0)
  const analyzeGenRef = useRef(0)
  const todoGenRef = useRef(0)
  const loadAbortRef = useRef(null)
  const activeKey = `${scopeId ?? ''}\0${activeSessionId ?? ''}\0${range}`
  const activeKeyRef = useRef(activeKey)
  activeKeyRef.current = activeKey

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      loadAbortRef.current?.abort()
    }
  }, [])

  // Reset per-conversation UI selections when switching Bot / group.
  useEffect(() => {
    setHoveredNodeId(null)
    setHoveredBranchId(null)
    setSelectedNodeId(null)
    setExpandedNodeId(null)
    setEarlierHintNodeId(null)
    setCollapsedBranches(new Set())
    setTodoDraft('')
    setTodoFilterNodeId(null)
    analyzeGenRef.current += 1
    setRange('current')
    setState(prev => ({ ...prev, loading: true, analyzing: false, error: null }))
  }, [scopeId])

  const loadMap = useCallback(async (targetRange = range, { silent = false } = {}) => {
    if (!scopeId) return
    const targetKey = `${scopeId}\0${activeSessionId ?? ''}\0${targetRange}`
    const gen = ++reqGenRef.current
    loadAbortRef.current?.abort()
    const controller = typeof AbortController === 'function' ? new AbortController() : null
    loadAbortRef.current = controller
    if (!silent) setState(prev => ({ ...prev, loading: prev.map === null || prev.map.scopeId !== scopeId, error: null }))
    try {
      const res = await call('chat-map-read', { sessionId: activeSessionId, range: targetRange }, controller?.signal)
      if (!mountedRef.current || gen !== reqGenRef.current || activeKeyRef.current !== targetKey) return
      setState({
        loading: false,
        analyzing: res?.analyzing === true,
        map: res?.map ?? null,
        staleCount: Number.isFinite(res?.staleCount) ? res.staleCount : 0,
        hasEarlierParts: res?.hasEarlierParts === true,
        partCount: Number.isInteger(res?.partCount) ? res.partCount : 1,
        error: typeof res?.lastError === 'string' && res.lastError ? res.lastError : null,
      })
    } catch (error) {
      if (error?.name === 'AbortError') return
      if (!mountedRef.current || gen !== reqGenRef.current || activeKeyRef.current !== targetKey) return
      setState(prev => ({ ...prev, loading: false, error: hostText(error?.message ?? String(error)) }))
    }
  }, [scopeId, activeSessionId, range])

  const lastImmediateKeyRef = useRef('')
  useEffect(() => {
    if (!visible) return undefined
    const silent = state.map !== null && state.map.scopeId === scopeId && state.map.scopeRange === range && lastImmediateKeyRef.current === activeKey
    lastImmediateKeyRef.current = activeKey
    if (!silent) {
      void loadMap(range, { silent: false })
      return () => { loadAbortRef.current?.abort() }
    }
    const timer = setTimeout(() => { void loadMap(range, { silent: true }) }, 120)
    return () => {
      clearTimeout(timer)
      loadAbortRef.current?.abort()
    }
  }, [visible, activeKey, scopeId, activeSessionId, range, turnSignal, running, roomSeq, roomTodoSig, loadMap])

  const runAnalyze = useCallback(async () => {
    if (readOnly || !activeSessionId) return
    const targetKey = activeKeyRef.current
    const gen = ++reqGenRef.current
    const analyzeGen = ++analyzeGenRef.current
    loadAbortRef.current?.abort()
    setState(prev => ({ ...prev, analyzing: true, error: null }))
    try {
      const res = await call('chat-map-analyze', { sessionId: activeSessionId, range, lang: language() })
      if (!mountedRef.current || activeKeyRef.current !== targetKey || analyzeGen !== analyzeGenRef.current) return
      if (res?.cancelled) {
        setState(prev => ({ ...prev, analyzing: false }))
        return
      }
      // Advance reqGenRef so any earlier in-flight loadMap cannot clobber the fresh AI map.
      reqGenRef.current = Math.max(reqGenRef.current, gen) + 1
      setState({
        loading: false,
        analyzing: false,
        map: res?.map ?? null,
        staleCount: Number.isFinite(res?.staleCount) ? res.staleCount : 0,
        hasEarlierParts: res?.hasEarlierParts === true,
        partCount: Number.isInteger(res?.partCount) ? res.partCount : 1,
        error: null,
      })
    } catch (error) {
      if (!mountedRef.current || activeKeyRef.current !== targetKey || analyzeGen !== analyzeGenRef.current) return
      setState(prev => ({ ...prev, analyzing: false, error: hostText(error?.message ?? String(error)) }))
    }
  }, [readOnly, activeSessionId, range])

  const cancelAnalyze = useCallback(async () => {
    const targetKey = activeKeyRef.current
    const cancelGen = ++analyzeGenRef.current
    try { await call('chat-map-cancel', { sessionId: activeSessionId, range }) } catch { /* ignore */ }
    if (mountedRef.current && activeKeyRef.current === targetKey && cancelGen === analyzeGenRef.current) {
      setState(prev => ({ ...prev, analyzing: false }))
    }
  }, [activeSessionId, range])

  const mutateTodo = useCallback(async (payload) => {
    if (readOnly || !activeSessionId) return false
    const targetKey = activeKeyRef.current
    const todoGen = ++todoGenRef.current
    setTodoPending(count => count + 1)
    try {
      const req = { sessionId: activeSessionId, range, ...payload }
      const res = typeof actions?.chatMapTodo === 'function'
        ? await actions.chatMapTodo(req)
        : await call('chat-map-todo', req)
      if (!mountedRef.current || activeKeyRef.current !== targetKey) return true
      if (todoGen === todoGenRef.current && Array.isArray(res?.todos)) {
        reqGenRef.current += 1
        loadAbortRef.current?.abort()
        setState(prev => (prev.map ? { ...prev, error: null, map: { ...prev.map, todos: res.todos } } : prev))
      }
      return true
    } catch (error) {
      if (mountedRef.current && activeKeyRef.current === targetKey) {
        setState(prev => ({ ...prev, error: hostText(error?.message ?? String(error)) }))
      }
      return false
    } finally {
      if (mountedRef.current) setTodoPending(count => Math.max(0, count - 1))
    }
  }, [readOnly, activeSessionId, range, actions])

  const map = state.map
  const allNodes = Array.isArray(map?.nodes) ? map.nodes : []
  const allBranches = Array.isArray(map?.branches) ? map.branches : []
  const branchById = useMemo(() => new Map(allBranches.map(b => [b.id, b])), [allBranches])
  const allTodos = Array.isArray(map?.todos) ? map.todos : []
  const openTodos = useMemo(() => allTodos.filter(item => !item.done), [allTodos])
  const doneTodos = useMemo(() => allTodos.filter(item => item.done), [allTodos])

  const todosByNode = useMemo(() => {
    const grouped = new Map()
    for (const item of allTodos) {
      if (!item.nodeId) continue
      const bucket = grouped.get(item.nodeId) ?? []
      bucket.push(item)
      grouped.set(item.nodeId, bucket)
    }
    return grouped
  }, [allTodos])

  const { visibleNodes, hiddenCountByHead, branchSizes } = useMemo(
    () => applyBranchCollapse(allNodes, collapsedBranches),
    [allNodes, collapsedBranches],
  )

  const branchHeadId = useMemo(() => {
    const heads = new Map()
    for (const node of visibleNodes) {
      if (node.branchId && node.branchId !== 'main' && !heads.has(node.branchId)) {
        heads.set(node.branchId, node.id)
      }
    }
    return heads
  }, [visibleNodes])

  const openBranchSet = useMemo(() => new Set(
    allBranches.filter(b => b.id !== 'main' && b.status === 'open').map(b => b.id),
  ), [allBranches])

  const activeTurn = useActiveTranscriptTurn(activeSessionId, visible && tab === 'flow' && allNodes.length > 0)
  const inViewNodeId = useMemo(() => {
    if (!Number.isInteger(activeTurn) || visibleNodes.length === 0) return null
    const exact = visibleNodes.find(node => node.isCurrentPart !== false && Number.isInteger(node.turn)
      && (node.turn === activeTurn || (Number.isInteger(node.endTurn) && activeTurn >= node.turn && activeTurn <= node.endTurn)))
    if (exact) return exact.id
    let closest = null
    for (const node of visibleNodes) {
      if (node.isCurrentPart !== false && Number.isInteger(node.turn) && node.turn <= activeTurn) {
        closest = node.id
      }
    }
    return closest
  }, [activeTurn, visibleNodes])

  const registerAnchor = useCallback((id, el) => {
    if (el) anchorRefs.current.set(id, el)
    else anchorRefs.current.delete(id)
  }, [])

  const measureCenters = useCallback(() => {
    const container = listRef.current
    if (!container) return
    const containerRect = container.getBoundingClientRect?.()
    if (!containerRect) return
    const next = Object.create(null)
    let changed = false
    for (const node of visibleNodes) {
      const el = anchorRefs.current.get(node.id)
      if (!el) continue
      const r = el.getBoundingClientRect()
      const y = Math.round((r.top + r.height / 2 - containerRect.top) * 2) / 2
      next[node.id] = y
    }
    setRowCenters((prev) => {
      const prevKeys = Object.keys(prev)
      const nextKeys = Object.keys(next)
      if (prevKeys.length !== nextKeys.length) changed = true
      else {
        for (const k of nextKeys) {
          if (Math.abs((prev[k] ?? -999) - next[k]) >= 0.5) { changed = true; break }
        }
      }
      return changed ? next : prev
    })
  }, [visibleNodes])

  useLayoutEffect(() => {
    if (tab !== 'flow' || !visible) return undefined
    measureCenters()
    const container = listRef.current
    if (!container || typeof ResizeObserver !== 'function') return undefined
    const ro = new ResizeObserver(() => measureCenters())
    ro.observe(container)
    return () => ro.disconnect()
  }, [tab, visible, measureCenters, expandedNodeId, earlierHintNodeId, collapsedBranches])

  const graph = useMemo(
    () => computeFlowGraph(visibleNodes, rowCenters, { openBranches: openBranchSet }),
    [visibleNodes, rowCenters, openBranchSet],
  )

  const focusNodeId = useMemo(() => {
    if (hoveredNodeId) return hoveredNodeId
    if (hoveredBranchId) {
      if (hoveredBranchId === 'main') return visibleNodes.filter(n => n.branchId === 'main').at(-1)?.id ?? null
      return visibleNodes.filter(n => n.branchId === hoveredBranchId).at(-1)?.id ?? null
    }
    return null
  }, [hoveredNodeId, hoveredBranchId, visibleNodes])

  const lineage = useMemo(
    () => (focusNodeId ? lineageOf(visibleNodes, graph.edges, focusNodeId) : null),
    [visibleNodes, graph.edges, focusNodeId],
  )

  // Detect if the latest turn is currently detoured on an unmerged side branch.
  const latestNode = allNodes.at(-1) ?? null
  const activeDetourBranch = latestNode && latestNode.branchId !== 'main'
    ? (branchById.get(latestNode.branchId) ?? null)
    : null

  const jumpToAnchor = useCallback((anchor, nodeId = null) => {
    if (!anchor) return
    if (nodeId) setSelectedNodeId(nodeId)
    const targetSession = anchor.sessionId || activeSessionId
    const isCurrent = targetSession === activeSessionId
    const groupSessionIds = isGroup
      ? [...new Set([room?.sessionId, room?.id, ...(room?.ownParts ?? [])].filter(Boolean))]
      : undefined
    const jumpSpec = {
      sessionId: targetSession,
      ...(Number.isInteger(anchor.turn) ? { turn: anchor.turn } : {}),
      ...(anchor.messageId ? { messageId: anchor.messageId } : {}),
      snippet: anchor.snippet ?? '',
      role: anchor.role === 'response' ? 'response' : 'prompt',
      ...(isGroup ? { group: true, sessionIds: groupSessionIds } : {}),
    }

    if (!isCurrent && typeof document !== 'undefined') {
      const mountedRow = findMessageRow(document, jumpSpec)
      if (mountedRow) {
        highlightMessage(mountedRow)
        setEarlierHintNodeId(null)
        return
      }
      const resolvedNodeId = nodeId
        ?? allNodes.find(n => n.sessionId === targetSession && Number.isInteger(anchor.turn) && n.turn === anchor.turn)?.id
        ?? null
      if (resolvedNodeId) {
        setTab('flow')
        setTodoFilterNodeId(null)
        setExpandedNodeId(resolvedNodeId)
        setEarlierHintNodeId(resolvedNodeId)
      } else {
        setState(prev => ({ ...prev, error: t('This node is in an earlier part. Scroll up in the chat to load earlier messages.') }))
      }
      return
    }
    setEarlierHintNodeId(null)
    if (typeof actions?.openSession === 'function') {
      actions.openSession(activeSessionId, {
        ...(Number.isInteger(anchor.turn) ? { turn: anchor.turn } : {}),
        ...(anchor.messageId ? { messageId: anchor.messageId } : {}),
        snippet: anchor.snippet ?? '',
        role: anchor.role === 'response' ? 'response' : 'prompt',
        ...(isGroup ? { group: true, sessionIds: groupSessionIds } : {}),
      })
    }
    if (typeof document !== 'undefined' && document.querySelector('.bt-panel[data-overlay]')) {
      actions?.closeOverlay?.()
    }
  }, [activeSessionId, isGroup, room, actions, allNodes])

  const insertDraft = useCallback((text) => {
    if (!text) return
    actions?.draftInsert?.(activeSessionId, text)
    if (typeof document !== 'undefined' && document.querySelector('.bt-panel[data-overlay]')) {
      actions?.closeOverlay?.()
    }
  }, [actions, activeSessionId])

  const handleAddTodoSubmit = async (event) => {
    event?.preventDefault?.()
    const text = todoDraft.trim()
    if (!text || todoBusy || readOnly) return
    const ok = await mutateTodo({ action: 'add', text })
    if (ok && mountedRef.current) {
      setTodoDraft(prev => (prev.trim() === text ? '' : prev))
    }
  }

  const toggleCollapseBranch = (branchId) => {
    setCollapsedBranches((prev) => {
      const next = new Set(prev)
      if (next.has(branchId)) next.delete(branchId)
      else next.add(branchId)
      return next
    })
  }

  const sideBranches = allBranches.filter(b => b.id !== 'main')
  const showLegend = sideBranches.length > 0
  const hasNodes = allNodes.length > 0
  const isAi = map?.mode === 'ai'
  const showOriginSummary = Boolean(
    map?.origin?.summary
    && map.origin.summary.trim() !== ''
    && !samePrefix(map.origin.title, map.origin.summary),
  )

  const filteredOpenTodos = todoFilterNodeId
    ? openTodos.filter(item => item.nodeId === todoFilterNodeId)
    : openTodos
  const filteredDoneTodos = todoFilterNodeId
    ? doneTodos.filter(item => item.nodeId === todoFilterNodeId)
    : doneTodos
  const filterNode = todoFilterNodeId ? allNodes.find(n => n.id === todoFilterNodeId) : null

  return h('div', { className: 'bt-sapp bt-cmap', 'data-mode': map?.mode ?? 'empty' },
    // Toolbar reusing canonical Segmented control and Side App bar rhythm.
    h('div', { className: 'bt-sapp-bar bt-cmap-bar' },
      h(Segmented, {
        className: 'bt-sapp-seg',
        label: t('Thread map view'),
        value: tab,
      },
      h('button', {
        key: 'flow',
        type: 'button',
        'aria-pressed': tab === 'flow',
        onClick: () => { setTab('flow'); setTodoFilterNodeId(null) },
      }, t('Flow')),
      h('button', {
        key: 'todos',
        type: 'button',
        'aria-pressed': tab === 'todos',
        onClick: () => setTab('todos'),
      }, t('To-dos'), openTodos.length > 0 ? h('span', { className: 'bt-sapp-count' }, openTodos.length) : null)),
      state.hasEarlierParts
        ? h('button', {
            type: 'button',
            className: 'bt-cmap-scope',
            'aria-pressed': range === 'all',
            title: range === 'all' ? t('Showing all parts ({count})', { count: state.partCount }) : t('Showing current part only'),
            onClick: () => setRange(prev => (prev === 'all' ? 'current' : 'all')),
          }, range === 'all' ? t('All parts') : t('This part'))
        : null,
      h('div', { className: 'bt-cmap-bar-end' },
        state.analyzing
          ? h('button', {
              type: 'button',
              className: 'bt-cmap-ai-btn is-busy',
              onClick: cancelAnalyze,
            }, h('span', { className: 'bt-cmap-spin', 'aria-hidden': true }), t('Cancel'))
          : (!readOnly && hasNodes
              ? (isAi && state.staleCount === 0
                  ? h('button', {
                      type: 'button',
                      className: 'bt-icon-btn',
                      title: t('Re-analyze with AI'),
                      'aria-label': t('Re-analyze with AI'),
                      onClick: runAnalyze,
                    }, h(RefreshIcon))
                  : h('button', {
                      type: 'button',
                      className: 'bt-cmap-ai-btn is-accent',
                      title: isAi ? t('Update map with AI') : t('Analyze branches and to-dos with AI'),
                      onClick: runAnalyze,
                    },
                    h(SparkIcon),
                    isAi ? t('Update') : t('Analyze'),
                    isAi && state.staleCount > 0 ? h('span', { className: 'bt-cmap-ai-badge' }, state.staleCount) : null))
              : null))),

    // Quiet single-line status bar when informative.
    state.error
      ? h('div', { className: 'bt-sapp-status bt-cmap-status', 'data-status': 'error', role: 'alert' },
          h('span', { className: 'bt-cmap-status-msg' }, state.error),
          !readOnly && hasNodes
            ? h('button', { type: 'button', className: 'bt-sapp-retry', onClick: runAnalyze }, t('Retry'))
            : null)
      : state.analyzing
        ? h('div', { className: 'bt-sapp-status bt-cmap-status', role: 'status' },
            h('span', { className: 'bt-shimmer bt-cmap-status-msg' }, t('Analyzing branches and follow-ups…')))
        : (hasNodes && isAi && state.staleCount > 0
            ? h('div', { className: 'bt-sapp-status bt-cmap-status' },
                h('span', { className: 'bt-cmap-status-msg' },
                  state.staleCount === 1 ? t('1 new turn since last analysis') : t('{count} new turns since last analysis', { count: state.staleCount })),
                !readOnly ? h('button', { type: 'button', className: 'bt-sapp-retry', onClick: runAnalyze }, t('Update')) : null)
            : (hasNodes && !isAi
                ? h('div', { className: 'bt-sapp-status bt-cmap-status' },
                    h('span', { className: 'bt-cmap-status-msg' }, t('Quick outline')),
                    h('span', { className: 'bt-sapp-status-note' },
                      t('{turns} turns', { turns: map?.sourceTurnCount ?? allNodes.length })))
                : null)),

    // Main body
    state.loading && !map
      ? h('div', { className: 'bt-cmap-skel', 'aria-busy': true },
          h('div', { className: 'bt-cmap-skel-card' }),
          [0, 1, 2, 3].map(idx => h('div', { key: idx, className: 'bt-cmap-skel-row' },
            h('span', { className: 'bt-cmap-skel-dot' }),
            h('span', { className: 'bt-cmap-skel-lines' },
              h('span', { className: 'bt-cmap-skel-bar', style: { width: `${68 - idx * 7}%` } }),
              h('span', { className: 'bt-cmap-skel-bar is-sub', style: { width: `${46 + (idx % 2) * 18}%` } })))))
      : tab === 'flow'
        ? (!hasNodes
            ? h('div', { className: 'bt-sapp-empty bt-cmap-empty' },
                h('span', { className: 'bt-cmap-empty-mark', 'aria-hidden': true }, h(ThreadMapIcon)),
                h('div', { className: 'bt-sapp-empty-title' }, t('No timeline yet')),
                h('div', { className: 'bt-sapp-empty-note' }, t('Send a message and Thread map will track the starting goal, side branches, and follow-up to-dos.')))
            : h(Fragment, null,
                // Pinned original problem anchor so long chats never lose sight of where they started.
                map?.origin
                  ? h('div', { className: 'bt-cmap-origin-wrap' },
                      h('button', {
                        type: 'button',
                        className: 'bt-cmap-origin',
                        title: t('Jump to opening message'),
                        onClick: () => jumpToAnchor(map.origin, map.origin.nodeId),
                      },
                      h('div', { className: 'bt-cmap-origin-top' },
                        h('span', { className: 'bt-cmap-origin-label' }, h(OriginMarkIcon), t('Started with')),
                        Number.isInteger(map.origin.turn)
                          ? h('span', { className: 'bt-cmap-turn' }, `T${map.origin.turn}`, h('span', { className: 'bt-cmap-jump-ico', 'aria-hidden': true }, h(JumpArrowIcon)))
                          : null),
                      h('div', { className: 'bt-cmap-origin-title' }, map.origin.title),
                      showOriginSummary ? h('div', { className: 'bt-cmap-origin-sum' }, map.origin.summary) : null),
                      activeDetourBranch
                        ? h('button', {
                            type: 'button',
                            className: `bt-cmap-detour ${laneToneClass(activeDetourBranch.lane)}`,
                            onClick: () => jumpToAnchor(latestNode, latestNode.id),
                          },
                          h('span', { className: 'bt-cmap-detour-dot', 'aria-hidden': true }),
                          h('span', { className: 'bt-cmap-detour-text' },
                            t('Detoured on {label}', { label: activeDetourBranch.label })),
                          h('span', { className: 'bt-cmap-detour-go', 'aria-hidden': true }, h(JumpArrowIcon)))
                        : null,
                      showLegend
                        ? h('div', { className: 'bt-cmap-legend', role: 'group', 'aria-label': t('Branches') },
                            allBranches.map((branch) => {
                              const headId = branch.id === 'main' ? allNodes[0]?.id : branchHeadId.get(branch.id)
                              const headNode = allNodes.find(n => n.id === headId)
                              return h('button', {
                                key: branch.id,
                                type: 'button',
                                className: [
                                  'bt-cmap-bchip',
                                  laneToneClass(branch.lane),
                                  hoveredBranchId === branch.id ? 'is-hover' : '',
                                ].filter(Boolean).join(' '),
                                'data-status': branch.status,
                                onMouseEnter: () => setHoveredBranchId(branch.id),
                                onMouseLeave: () => setHoveredBranchId(null),
                                onClick: () => {
                                  if (headNode) jumpToAnchor(headNode, headNode.id)
                                },
                              },
                              h('span', { className: 'bt-cmap-bchip-dot', 'aria-hidden': true }),
                              h('span', { className: 'bt-cmap-bchip-label' }, branch.id === 'main' ? t('Main') : branch.label),
                              branch.status === 'merged' ? h('span', { className: 'bt-cmap-bchip-mark', 'aria-hidden': true }, h(CheckIcon)) : null)
                            }))
                        : null)
                  : null,

                // Scrollable flowchart area
                h('div', { className: 'bt-cmap-scroll' },
                  h('div', {
                    ref: listRef,
                    className: 'bt-cmap-flow',
                    style: { '--bt-cmap-rail-w': `${graph.railWidth}px` },
                  },
                  h(FlowRailSvg, {
                    graph,
                    lineage,
                    activeNodeId: hoveredNodeId,
                    inViewNodeId,
                    selectedNodeId,
                  }),
                  h('div', { className: 'bt-cmap-list', role: 'list', 'aria-label': t('Conversation timeline') },
                    visibleNodes.map((node) => {
                      const mergeIds = Array.isArray(node.mergeFromBranchIds) && node.mergeFromBranchIds.length > 0
                        ? node.mergeFromBranchIds
                        : (node.mergeFromBranchId ? [node.mergeFromBranchId] : [])
                      const mergedLabels = mergeIds
                        .map(bid => branchById.get(bid)?.label)
                        .filter(Boolean)
                      const isHead = node.branchId !== 'main' && branchHeadId.get(node.branchId) === node.id
                      const bSize = branchSizes.get(node.branchId) ?? 1
                      const hiddenCount = hiddenCountByHead.get(node.id) ?? 0
                      const dimmed = lineage !== null && !lineage.nodeIds.has(node.id)
                      return h(FlowNodeRow, {
                        key: node.id,
                        node,
                        branch: branchById.get(node.branchId) ?? null,
                        mergedBranchLabels: mergedLabels,
                        isBranchHead: isHead,
                        branchSize: bSize,
                        hiddenCount,
                        isCollapsed: collapsedBranches.has(node.branchId),
                        linkedTodos: todosByNode.get(node.id) ?? [],
                        showPartTag: range === 'all' && state.hasEarlierParts && node.isCurrentPart === false,
                        dimmed,
                        isSelected: selectedNodeId === node.id,
                        isInView: inViewNodeId === node.id,
                        isExpanded: expandedNodeId === node.id,
                        earlierHint: earlierHintNodeId === node.id,
                        readOnly,
                        todoBusy,
                        onHover: setHoveredNodeId,
                        onJump: target => jumpToAnchor(target, target.id),
                        onToggleExpand: (id) => {
                          setEarlierHintNodeId(null)
                          setExpandedNodeId(prev => (prev === id ? null : id))
                        },
                        onToggleCollapse: toggleCollapseBranch,
                        onOpenTodosForNode: (id) => {
                          setTodoFilterNodeId(id)
                          setTab('todos')
                        },
                        onToggleTodo: item => void mutateTodo({
                          action: 'toggle',
                          id: item.id,
                          text: item.text,
                          source: item.source,
                          nodeId: item.nodeId,
                          turn: item.turn,
                          anchorSessionId: item.sessionId,
                          messageId: item.messageId,
                          snippet: item.snippet,
                          syncedRoomTodoId: item.syncedRoomTodoId,
                        }),
                        onAskNode: target => insertDraft(t('Follow up on "{title}": ', { title: target.title })),
                        onAddTodoFromNode: target => void mutateTodo({
                          action: 'add',
                          text: target.title,
                          nodeId: target.id,
                          turn: target.turn,
                          anchorSessionId: target.sessionId,
                          messageId: target.messageId,
                          snippet: target.snippet,
                        }),
                        registerAnchor,
                      })
                    })))),

                // Compact sticky footer teaser for unresolved to-dos.
                openTodos.length > 0
                  ? h('button', {
                      type: 'button',
                      className: 'bt-cmap-foot',
                      onClick: () => { setTodoFilterNodeId(null); setTab('todos') },
                    },
                    h('span', { className: 'bt-cmap-foot-ico', 'aria-hidden': true }, h(ListCheckIcon)),
                    h('span', { className: 'bt-cmap-foot-count' },
                      openTodos.length === 1 ? t('1 open to-do') : t('{count} open to-dos', { count: openTodos.length })),
                    h('span', { className: 'bt-cmap-foot-preview' }, openTodos[0].text),
                    h('span', { className: 'bt-cmap-foot-go', 'aria-hidden': true }, h(ChevronRightIcon)))
                  : null))
        : // To-dos tab
          h('div', { className: 'bt-cmap-todos-wrap' },
            !readOnly
              ? h('form', { className: 'bt-cmap-add', onSubmit: handleAddTodoSubmit },
                  h('input', {
                    type: 'text',
                    className: 'bt-cmap-add-in',
                    value: todoDraft,
                    maxLength: 180,
                    placeholder: t('Add a follow-up to-do…'),
                    'aria-label': t('Add a follow-up to-do'),
                    onChange: event => setTodoDraft(event.target.value),
                  }),
                  h('button', {
                    type: 'submit',
                    className: 'bt-cmap-add-btn',
                    disabled: todoBusy || todoDraft.trim() === '',
                    'aria-label': t('Add to-do'),
                  }, h(PlusIcon)))
              : null,
            filterNode
              ? h('div', { className: 'bt-cmap-filter-bar' },
                  h('span', { className: 'bt-cmap-filter-label' }, t('Filtered by {title}', { title: filterNode.title })),
                  h('button', {
                    type: 'button',
                    className: 'bt-sapp-retry',
                    onClick: () => setTodoFilterNodeId(null),
                  }, t('Show all')))
              : null,
            h('div', { className: 'bt-cmap-scroll bt-cmap-todo-scroll' },
              filteredOpenTodos.length === 0 && filteredDoneTodos.length === 0
                ? h('div', { className: 'bt-sapp-empty bt-cmap-empty' },
                    h('span', { className: 'bt-cmap-empty-mark', 'aria-hidden': true }, h(ListCheckIcon)),
                    h('div', { className: 'bt-sapp-empty-title' }, t('No leftover to-dos')),
                    h('div', { className: 'bt-sapp-empty-note' }, !isAi && hasNodes
                      ? t('Run AI analysis to catch open items buried in replies, or add one above.')
                      : t('Open questions and follow-up tasks from this chat appear here.')))
                : h(Fragment, null,
                    filteredOpenTodos.length > 0
                      ? h('div', { className: 'bt-cmap-todo-sec' },
                          h('div', { className: 'bt-cmap-todo-head' },
                            h('span', null, t('Open')),
                            h('span', { className: 'bt-cmap-todo-num' }, filteredOpenTodos.length)),
                          h('div', { className: 'bt-cmap-todo-list', role: 'list' },
                            filteredOpenTodos.map(item => h(TodoRow, {
                              key: item.id,
                              item,
                              isGroup,
                              readOnly,
                              busy: todoBusy,
                              highlighted: todoFilterNodeId !== null && item.nodeId === todoFilterNodeId,
                              onToggle: entry => void mutateTodo({
                                action: 'toggle',
                                id: entry.id,
                                text: entry.text,
                                source: entry.source,
                                nodeId: entry.nodeId,
                                turn: entry.turn,
                                anchorSessionId: entry.sessionId,
                                messageId: entry.messageId,
                                snippet: entry.snippet,
                                syncedRoomTodoId: entry.syncedRoomTodoId,
                              }),
                              onRemove: entry => void mutateTodo({
                                action: 'remove',
                                id: entry.id,
                                text: entry.text,
                                source: entry.source,
                                syncedRoomTodoId: entry.syncedRoomTodoId,
                              }),
                              onJump: entry => jumpToAnchor(entry, entry.nodeId),
                              onAsk: entry => insertDraft(t('Follow up on: {text}', { text: entry.text })),
                              onSyncRoom: entry => void mutateTodo({
                                action: 'sync-room',
                                id: entry.id,
                                text: entry.text,
                                done: entry.done,
                                nodeId: entry.nodeId,
                                turn: entry.turn,
                                anchorSessionId: entry.sessionId,
                                messageId: entry.messageId,
                                snippet: entry.snippet,
                              }),
                            }))))
                      : null,
                    filteredDoneTodos.length > 0
                      ? h('div', { className: 'bt-cmap-todo-sec is-done-sec' },
                          h('div', { className: 'bt-cmap-todo-head' },
                            h('span', null, t('Done')),
                            h('span', { className: 'bt-cmap-todo-num' }, filteredDoneTodos.length),
                            !readOnly && !todoFilterNodeId
                              ? h('button', {
                                  type: 'button',
                                  className: 'bt-cmap-clear-btn',
                                  disabled: todoBusy,
                                  onClick: () => void mutateTodo({ action: 'clear-done' }),
                                }, t('Clear done'))
                              : null),
                          h('div', { className: 'bt-cmap-todo-list', role: 'list' },
                            filteredDoneTodos.map(item => h(TodoRow, {
                              key: item.id,
                              item,
                              isGroup,
                              readOnly,
                              busy: todoBusy,
                              highlighted: false,
                              onToggle: entry => void mutateTodo({
                                action: 'toggle',
                                id: entry.id,
                                text: entry.text,
                                source: entry.source,
                                nodeId: entry.nodeId,
                                turn: entry.turn,
                                anchorSessionId: entry.sessionId,
                                messageId: entry.messageId,
                                snippet: entry.snippet,
                                syncedRoomTodoId: entry.syncedRoomTodoId,
                              }),
                              onRemove: entry => void mutateTodo({
                                action: 'remove',
                                id: entry.id,
                                text: entry.text,
                                source: entry.source,
                                syncedRoomTodoId: entry.syncedRoomTodoId,
                              }),
                              onJump: entry => jumpToAnchor(entry, entry.nodeId),
                              onAsk: entry => insertDraft(t('Follow up on: {text}', { text: entry.text })),
                              onSyncRoom: entry => void mutateTodo({
                                action: 'sync-room',
                                id: entry.id,
                                text: entry.text,
                                done: entry.done,
                                nodeId: entry.nodeId,
                                turn: entry.turn,
                                anchorSessionId: entry.sessionId,
                                messageId: entry.messageId,
                                snippet: entry.snippet,
                              }),
                            }))))
                      : null))))
}
