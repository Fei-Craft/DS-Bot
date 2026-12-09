import { createElement as h, Fragment, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { maskSecrets } from '../shared/secret-mask.js'
import { isImeComposing } from './enter-key.js'
import { t } from './i18n.js'
import { ArrowUpIcon, CheckIcon, ChevronDownIcon, ChevronUpIcon, CloseIcon, GripIcon, PaperclipIcon, PencilIcon, QueueIcon, TrashIcon } from './icons.js'
import { reducedMotion, SPRING_LIST, SPRING_SHAPE } from './motion.js'
import { useEscape } from './overlay-hooks.js'

// The queue dock above the composer, drawn by DS Bot in place of the shell's own
// (same slot, same id 'queue'). The session inbox also queues the team's mail —
// requests, replies and reports a delivery sends with agent.followup arrive as
// kind 'bot' — but they are the Bot's incoming messages, not drafts of the user.
// The shell's dock draws every queued row as the user's own: a relay looked
// typed, and one tap on its edit, delete or steer controls rewrote or dropped a
// team's exchange (#663). Here only rows the user authored are listed; a Bot's
// deliveries still reach it, they just never sit in this dock.

// Kinds carrying the user's own queued sends: composer submissions, scheduled
// sends and an answer filed through a question card.
export const OWN_QUEUE_KINDS = new Set(['user', 'schedule', 'user-question-reply'])
// Kinds that may be reordered freely; `user-question-reply` stays pinned so
// DSH's question-reply lock tracking is never disrupted.
export const REORDERABLE_QUEUE_KINDS = new Set(['user', 'schedule'])

const EMPTY_QUEUE = []
const QUEUE_TEXT_FACTS = { collapseWhitespace: true, trimWhitespace: true }

export const isReorderableQueueRow = row => typeof row?.id === 'string' && row.id !== '' && REORDERABLE_QUEUE_KINDS.has(row?.source?.kind)

// Maps each reorderable row id to its contiguous reorderable index range `[start, end]`
// when that contiguous run has at least 2 rows (preventing drags across a pinned question reply).
export function reorderableBounds(rows) {
  const map = new Map()
  if (!Array.isArray(rows) || rows.length < 2) return map
  let index = 0
  while (index < rows.length) {
    if (!isReorderableQueueRow(rows[index])) {
      index += 1
      continue
    }
    const start = index
    while (index < rows.length && isReorderableQueueRow(rows[index])) index += 1
    const end = index - 1
    if (end - start >= 1) {
      const range = { start, end }
      for (let i = start; i <= end; i += 1) map.set(rows[i].id, range)
    }
  }
  return map
}

// Reorders contiguous reorderable runs of `rows` according to `order`, keeping pinned
// items in place and tolerating concurrently claimed or newly arrived rows.
export function reconcileQueueOrder(rows, order) {
  if (!Array.isArray(rows) || rows.length < 2 || !Array.isArray(order) || order.length < 2) return rows
  const rank = new Map(order.map((id, idx) => [id, idx]))
  const next = [...rows]
  let changed = false
  let index = 0
  while (index < rows.length) {
    if (!isReorderableQueueRow(rows[index])) {
      index += 1
      continue
    }
    const start = index
    while (index < rows.length && isReorderableQueueRow(rows[index])) index += 1
    const end = index - 1
    if (end - start < 1) continue
    const slice = rows.slice(start, end + 1)
    const sorted = slice
      .map((item, pos) => ({ item, pos, rank: rank.has(item.id) ? rank.get(item.id) : Number.MAX_SAFE_INTEGER }))
      .sort((a, b) => a.rank - b.rank || a.pos - b.pos)
      .map(entry => entry.item)
    for (let i = 0; i < sorted.length; i += 1) {
      if (sorted[i] !== rows[start + i]) changed = true
      next[start + i] = sorted[i]
    }
  }
  return changed ? next : rows
}

// Computes the full reorderable id order after moving `fromId` to index `toIndex`
// within its own contiguous reorderable segment, or `null` if invalid / unchanged.
export function moveQueueRow(rows, fromId, toIndex) {
  if (!Array.isArray(rows) || typeof fromId !== 'string' || !Number.isInteger(toIndex)) return null
  const bounds = reorderableBounds(rows)
  const range = bounds.get(fromId)
  if (!range || toIndex < range.start || toIndex > range.end) return null
  const fromIndex = rows.findIndex(item => item?.id === fromId)
  if (fromIndex < range.start || fromIndex > range.end || fromIndex === toIndex) return null
  const next = [...rows]
  const [moved] = next.splice(fromIndex, 1)
  next.splice(toIndex, 0, moved)
  return next.filter(isReorderableQueueRow).map(item => item.id)
}

const sameIdOrder = (a, b) => Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((id, index) => id === b[index])

export const queueRowText = (content) => (Array.isArray(content)
  ? content.filter(block => block?.type === 'text' && typeof block.text === 'string').map(block => block.text).join('')
  : '')

const textOf = content => (Array.isArray(content) && content.length > 0 && content.every(block => block?.type === 'text')
  ? content.map(block => block.text).join('')
  : null)

// Durable references carried by one queued row. Inbox projections are wire data,
// so a block without a reference is skipped rather than trusted.
function queueAttachments(content) {
  const attachments = []
  for (const block of Array.isArray(content) ? content : []) {
    if (block?.type === 'image' || block?.type === 'file') {
      if (block.attachment !== undefined) attachments.push({ type: block.type, attachment: block.attachment })
    }
  }
  return attachments
}

const fileSizeText = (bytes) => typeof bytes !== 'number' || !Number.isFinite(bytes) ? ''
  : bytes < 1024 ? `${bytes} B`
    : bytes < 1048576 ? `${(bytes / 1024).toFixed(1)} KB`
      : `${(bytes / 1048576).toFixed(1)} MB`

function WithdrawIcon() {
  return h('svg', { width: 15, height: 15, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.5, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true },
    h('path', { d: 'M7.5 6.5L4 10l3.5 3.5' }),
    h('path', { d: 'M4.5 10h7a4 4 0 0 1 0 8H9' }))
}

function QueueFile({ attachment, label }) {
  const size = fileSizeText(attachment.bytes)
  return h('span', { className: 'bt-queue-file', 'aria-label': label, title: attachment.name },
    h('span', { className: 'bt-queue-fileicon', 'aria-hidden': true }, h(PaperclipIcon)),
    h('span', { className: 'bt-queue-filename' }, attachment.name),
    size !== '' ? h('span', { className: 'bt-queue-filesize' }, size) : null)
}

// One durable queued image as a fixed-size thumbnail; a load failure keeps the
// empty placeholder.
function QueueThumb({ attachment, loadImage, label }) {
  const [url, setUrl] = useState(null)
  useEffect(() => {
    if (typeof loadImage !== 'function') return undefined
    let alive = true
    Promise.resolve(loadImage(attachment)).then((resolved) => { if (alive && resolved) setUrl(resolved) }, () => {})
    return () => { alive = false }
  }, [attachment, loadImage])
  return url === null
    ? h('span', { className: 'bt-queue-thumb', 'aria-hidden': true })
    : h('img', { className: 'bt-queue-thumb', src: url, alt: label })
}

// The row's content in the plain-text preview the dock draws; the user-text
// factory renders it when the shell provides one.
function Preview({ text, renderFactorySlot }) {
  const rendered = renderFactorySlot?.('conversation.user.text', { text, facts: QUEUE_TEXT_FACTS, interactive: false, ellipsis: true })
  return h('span', { className: 'bt-queue-preview', title: rendered ? undefined : (maskSecrets(text) || undefined) }, rendered ?? maskSecrets(text))
}

function EditField({ text, onChange, onSave, onCancel }) {
  const field = useRef(null)
  useEscape(onCancel, true, { priority: 20 })
  useEffect(() => {
    const node = field.current
    if (node === null) return
    node.focus()
    node.style.height = 'auto'
    node.style.height = `${node.scrollHeight}px`
  }, [text])
  return h('textarea', {
    ref: field,
    className: 'bt-queue-edit',
    value: text,
    rows: 1,
    'aria-label': t('Edit queued message'),
    onChange: event => onChange(event.target.value),
    onKeyDown: (event) => {
      if (isImeComposing(event)) return
      if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); onSave() }
    },
  })
}

function RowButton({ label, title, disabled, onClick, children }) {
  return h('button', { type: 'button', className: 'bt-queue-action', 'aria-label': label, title: title ?? label, disabled, onClick }, children)
}

// Shared queue-dock presenter used by both the DSH plugin QueueDock and the desktop
// app's DesktopQueueDock so defaults, labels, keyboard handling, and row states stay aligned.
export function QueueDockPresenter({
  queue,
  pendingQueue = EMPTY_QUEUE,
  running = false,
  queueMutable = true,
  updateQueue,
  onReorder = null,
  loadImage,
  renderFactorySlot,
  actions,
  onWithdraw = null,
  className = 'bt-queue-dock',
  actionsClassName = 'bt-queue-actions',
}) {
  const rowCount = queue.length + pendingQueue.length
  const [editing, setEditing] = useState(null)
  const [busy, setBusy] = useState(null)
  const [collapsed, setCollapsed] = useState(true)
  const [draggingId, setDraggingId] = useState(null)
  const [draftOrder, setDraftOrder] = useState(null)
  const [optimisticOrder, setOptimisticOrder] = useState(null)
  const listId = useId()
  const listRef = useRef(null)
  const dragRef = useRef(undefined)
  const dragCleanupRef = useRef(undefined)
  const optimisticTimerRef = useRef(undefined)
  const rowTopsRef = useRef(undefined)
  const reorderSeqRef = useRef(0)
  const pendingFocusIdRef = useRef(undefined)
  const moveDragRef = useRef(undefined)
  const endDragRef = useRef(undefined)
  const cancelDragRef = useRef(undefined)

  const activeOrder = draftOrder ?? optimisticOrder
  const displayedQueue = useMemo(
    () => (activeOrder ? reconcileQueueOrder(queue, activeOrder) : queue),
    [queue, activeOrder],
  )
  const bounds = useMemo(() => reorderableBounds(displayedQueue), [displayedQueue])
  const canReorder = queueMutable && typeof onReorder === 'function' && bounds.size >= 2
  const showGrips = canReorder && editing === null
  const orderKey = displayedQueue.map(row => row.id).join('\u0000')

  const displayedQueueRef = useRef(displayedQueue)
  displayedQueueRef.current = displayedQueue
  const boundsRef = useRef(bounds)
  boundsRef.current = bounds

  const detachDragListeners = () => {
    const cleanup = dragCleanupRef.current
    dragCleanupRef.current = undefined
    if (typeof cleanup === 'function') cleanup()
  }

  const clearOptimisticTimer = () => {
    if (optimisticTimerRef.current !== undefined) {
      clearTimeout(optimisticTimerRef.current)
      optimisticTimerRef.current = undefined
    }
  }

  const cancelDrag = () => {
    const state = dragRef.current
    detachDragListeners()
    if (!state) return
    dragRef.current = undefined
    try { state.handle?.releasePointerCapture?.(state.pointerId) } catch { /* capture already released */ }
    if (state.node) state.node.style.translate = ''
    setDraggingId(null)
    setDraftOrder(null)
  }

  useEscape(cancelDrag, draggingId !== null, { priority: 25 })

  useEffect(() => () => {
    detachDragListeners()
    clearOptimisticTimer()
  }, [])

  useEffect(() => {
    if (rowCount === 0 && !collapsed) setCollapsed(true)
    if (editing !== null && (!queueMutable || !queue.some(row => row.id === editing.id))) setEditing(null)
    if (draggingId !== null && (!canReorder || editing !== null || !queue.some(row => row.id === draggingId))) {
      cancelDrag()
    }
  }, [canReorder, collapsed, draggingId, editing, queue, queueMutable, rowCount])

  useEffect(() => {
    if (optimisticOrder === null) return
    const liveIds = queue.filter(isReorderableQueueRow).map(row => row.id)
    const reconciledIds = reconcileQueueOrder(queue, optimisticOrder).filter(isReorderableQueueRow).map(row => row.id)
    if (liveIds.length < 2 || sameIdOrder(liveIds, reconciledIds)) {
      clearOptimisticTimer()
      setOptimisticOrder(null)
    }
  }, [optimisticOrder, queue])

  const interactionActive = queueMutable && (editing !== null || busy !== null || draggingId !== null)
  const expanded = !collapsed || interactionActive
  const listVisible = rowCount === 1 || (rowCount > 1 && expanded)

  const positionDragged = () => {
    const state = dragRef.current
    if (!state?.node) return
    state.node.style.translate = `0 ${state.startTop + state.dy - state.node.offsetTop}px`
  }

  useLayoutEffect(() => {
    positionDragged()
    if (!listVisible) {
      rowTopsRef.current = undefined
      pendingFocusIdRef.current = undefined
      return
    }
    const container = listRef.current
    if (!container || typeof container.querySelectorAll !== 'function') {
      rowTopsRef.current = undefined
      return
    }
    const nextTops = new Map()
    const animateSiblings = rowTopsRef.current !== undefined && !reducedMotion()
    for (const node of container.querySelectorAll('[data-queue-id]')) {
      const id = node?.dataset?.queueId
      if (typeof id !== 'string' || id === '') continue
      const top = node.offsetTop
      if (typeof top !== 'number' || !Number.isFinite(top)) continue
      nextTops.set(id, top)
      if (!animateSiblings || node === dragRef.current?.node) continue
      const before = rowTopsRef.current.get(id)
      if (before !== undefined && Math.abs(before - top) > 0.5 && typeof node.animate === 'function') {
        node.animate(
          [{ transform: `translateY(${before - top}px)` }, { transform: 'none' }],
          { duration: SPRING_LIST.duration, easing: SPRING_LIST.easing },
        )
      }
    }
    rowTopsRef.current = nextTops
    const focusId = pendingFocusIdRef.current
    if (focusId !== undefined) {
      pendingFocusIdRef.current = undefined
      for (const node of container.querySelectorAll('[data-queue-id]')) {
        if (node?.dataset?.queueId === focusId) {
          node.querySelector?.('.bt-queue-drag')?.focus?.()
          break
        }
      }
    }
  }, [orderKey, draggingId, rowCount, listVisible])

  if (rowCount === 0) return null
  const applyAction = async (itemId, action, failure) => {
    setBusy(itemId)
    try {
      const result = await updateQueue(itemId, action)
      // A row the Agent already claimed converges by itself — it left the queue,
      // or goes with the next turn either way.
      if (result && result.ok === false) {
        if (result.error?.code !== 'session/queue-item-not-found'
          && result.error?.code !== 'session/steer-unavailable') {
          actions?.reportError?.(new Error(failure), 'queue')
        }
        return { settled: result.error?.code === 'session/queue-item-not-found' || result.error?.code === 'session/steer-unavailable', accepted: false }
      }
      return { settled: true, accepted: result?.accepted !== false }
    } catch {
      actions?.reportError?.(new Error(failure), 'queue')
      return { settled: false, accepted: false }
    } finally {
      setBusy(current => current === itemId ? null : current)
    }
  }
  const commitReorder = async (nextOrder) => {
    if (typeof onReorder !== 'function' || !Array.isArray(nextOrder) || nextOrder.length < 2) return
    const seq = ++reorderSeqRef.current
    clearOptimisticTimer()
    setOptimisticOrder(nextOrder)
    setDraftOrder(null)
    setBusy('reorder')
    const failure = t('Couldn’t reorder the queued messages. Try again.')
    let applied = false
    try {
      const result = await onReorder(nextOrder)
      if (result && (result.ok === false || result.accepted === false)) {
        const code = result.error?.code ?? result.code
        if (code !== 'session/queue-item-not-found') {
          actions?.reportError?.(new Error(failure), 'queue')
        }
      } else if (result?.changed !== false) {
        applied = true
      }
    } catch {
      actions?.reportError?.(new Error(failure), 'queue')
    } finally {
      if (reorderSeqRef.current === seq) {
        if (!applied) {
          setOptimisticOrder(null)
        } else {
          // Keep the optimistic order until the live queue projection converges (avoiding
          // snap-back flicker in DSH plugin mode), with a safety ceiling so it never sticks.
          optimisticTimerRef.current = setTimeout(() => {
            optimisticTimerRef.current = undefined
            if (reorderSeqRef.current === seq) setOptimisticOrder(null)
          }, 4000)
        }
      }
      setBusy(current => current === 'reorder' ? null : current)
    }
  }
  const startDrag = (event, row) => {
    if (!showGrips || busy !== null || event.button !== 0) return
    if (!boundsRef.current.has(row.id)) return
    const node = event.currentTarget.closest('[data-queue-id]')
    const list = listRef.current
    if (!node || !list) return
    event.preventDefault()
    detachDragListeners()
    try { event.currentTarget.setPointerCapture?.(event.pointerId) } catch { /* pointer capture unsupported */ }
    const initialIds = displayedQueueRef.current.filter(isReorderableQueueRow).map(item => item.id)
    dragRef.current = {
      id: row.id,
      handle: event.currentTarget,
      pointerId: event.pointerId,
      node,
      startY: event.clientY,
      startTop: node.offsetTop,
      startScrollTop: list.scrollTop,
      dy: 0,
      initialIds,
      currentIds: initialIds,
    }
    // Listen on the owning document (not just the grip button) because Chromium drops
    // element pointer capture when React reorders a dragged `<li>` downward in the DOM.
    const doc = event.currentTarget.ownerDocument ?? (typeof document !== 'undefined' ? document : null)
    const target = doc ?? (typeof window !== 'undefined' ? window : null)
    if (target && typeof target.addEventListener === 'function') {
      const onPointerMove = (moveEvent) => {
        if (dragRef.current && moveEvent.pointerId === dragRef.current.pointerId) moveDragRef.current?.(moveEvent)
      }
      const onPointerUp = (upEvent) => {
        if (dragRef.current && upEvent.pointerId === dragRef.current.pointerId) endDragRef.current?.()
      }
      const onPointerCancel = (cancelEvent) => {
        if (dragRef.current && cancelEvent.pointerId === dragRef.current.pointerId) cancelDragRef.current?.()
      }
      target.addEventListener('pointermove', onPointerMove)
      target.addEventListener('pointerup', onPointerUp)
      target.addEventListener('pointercancel', onPointerCancel)
      dragCleanupRef.current = () => {
        target.removeEventListener('pointermove', onPointerMove)
        target.removeEventListener('pointerup', onPointerUp)
        target.removeEventListener('pointercancel', onPointerCancel)
      }
    }
    setDraggingId(row.id)
  }
  const moveDrag = (event) => {
    const state = dragRef.current
    if (!state) return
    const list = listRef.current
    state.dy = (event.clientY - state.startY) + ((list?.scrollTop ?? 0) - state.startScrollTop)
    const range = boundsRef.current.get(state.id)
    if (!range || !list || typeof list.querySelectorAll !== 'function') {
      positionDragged()
      return
    }
    const nodes = [...list.querySelectorAll('[data-queue-id]')]
    const from = nodes.indexOf(state.node)
    if (from < range.start || from > range.end) {
      positionDragged()
      return
    }
    const center = state.startTop + state.dy + state.node.offsetHeight / 2
    let to = from
    for (let index = range.start; index <= range.end && index < nodes.length; index += 1) {
      const sibling = nodes[index]
      if (sibling === state.node) continue
      const middle = sibling.offsetTop + sibling.offsetHeight / 2
      if (index < from && center < middle) to = Math.min(to, index)
      if (index > from && center > middle) to = Math.max(to, index)
    }
    if (to !== from) {
      const nextOrder = moveQueueRow(displayedQueueRef.current, state.id, to)
      if (nextOrder !== null) {
        state.currentIds = nextOrder
        setDraftOrder(nextOrder)
        return
      }
    }
    positionDragged()
  }
  const endDrag = () => {
    const state = dragRef.current
    detachDragListeners()
    if (!state) return
    dragRef.current = undefined
    try { state.handle?.releasePointerCapture?.(state.pointerId) } catch { /* capture already released */ }
    const node = state.node
    const offset = state.startTop + state.dy - node.offsetTop
    node.style.translate = ''
    if (Math.abs(offset) > 0.5 && !reducedMotion() && typeof node.animate === 'function') {
      node.animate([{ translate: `0 ${offset}px` }, { translate: '0 0' }], { duration: SPRING_SHAPE.duration, easing: SPRING_SHAPE.easing })
    }
    setDraggingId(null)
    if (!sameIdOrder(state.currentIds, state.initialIds)) {
      void commitReorder(state.currentIds)
    } else {
      setDraftOrder(null)
    }
  }
  moveDragRef.current = moveDrag
  endDragRef.current = endDrag
  cancelDragRef.current = cancelDrag
  const keyboardMove = (row, delta) => {
    if (!showGrips || busy !== null || draggingId !== null) return
    const current = displayedQueueRef.current
    const from = current.findIndex(item => item.id === row.id)
    if (from < 0) return
    const nextOrder = moveQueueRow(current, row.id, from + delta)
    if (nextOrder === null) return
    pendingFocusIdRef.current = row.id
    void commitReorder(nextOrder)
  }
  const withdrawRow = async (row) => {
    const text = queueRowText(row.content)
    const outcome = await applyAction(row.id, { kind: 'remove' }, t('Couldn’t delete the queued message — it may have started already.'))
    if (outcome.accepted && text !== '') onWithdraw?.(text)
  }
  const saveEdit = async () => {
    if (editing === null || editing.text.trim() === '') return
    const outcome = await applyAction(editing.id, { kind: 'edit', content: [{ type: 'text', text: editing.text }] }, t('Couldn’t edit the queued message — it may have started already.'))
    if (outcome.settled) setEditing(null)
  }
  return h('div', { className, 'data-queue-dock': '' },
    h('div', { className: 'bt-queue-panel' },
      rowCount > 1 && h('button', { type: 'button', className: 'bt-queue-head', 'aria-controls': listId, 'aria-expanded': expanded, disabled: interactionActive, onClick: () => setCollapsed(value => !value) },
        h('span', { className: 'bt-queue-lead', 'aria-hidden': true }, h(QueueIcon)),
        h('span', { className: 'bt-queue-count' }, t('{n} queued messages', { n: rowCount })),
        !listVisible && pendingQueue.length > 0 && h('span', { className: 'bt-queue-status', role: 'status' }, t('Sending…')),
        h('span', { className: 'bt-queue-chev', 'aria-hidden': true }, expanded ? h(ChevronDownIcon) : h(ChevronUpIcon))),
      h('ul', {
        ref: listRef,
        id: listId,
        className: 'bt-queue-list',
        hidden: !listVisible,
        'data-dragging': draggingId !== null ? '' : undefined,
        'data-has-grips': showGrips ? '' : undefined,
      },
        listVisible && displayedQueue.map((row) => {
          const attachments = queueAttachments(row.content)
          const text = textOf(row.content)
          const plain = queueRowText(row.content)
          const canWithdraw = plain.trim() !== '' && attachments.length === 0
          const rowDraggable = showGrips && bounds.has(row.id)
          const isDragging = draggingId === row.id
          return h('li', {
            key: row.id,
            className: 'bt-queue-row',
            'data-queue-id': row.id,
            'data-reorderable': rowDraggable ? '' : undefined,
            'data-dragging': isDragging ? '' : undefined,
          },
            rowCount === 1 && h('span', { className: 'bt-queue-lead', 'aria-hidden': true }, h(QueueIcon)),
            rowDraggable && h('button', {
              type: 'button',
              className: 'bt-queue-drag',
              'aria-label': t('Reorder queued message'),
              'aria-disabled': busy !== null ? 'true' : undefined,
              title: t('Drag to reorder'),
              onPointerDown: event => startDrag(event, row),
              onKeyDown: (event) => {
                if (event.key === 'ArrowUp') { event.preventDefault(); keyboardMove(row, -1) }
                if (event.key === 'ArrowDown') { event.preventDefault(); keyboardMove(row, 1) }
              },
            }, h(GripIcon)),
            editing?.id === row.id
              ? h(EditField, { text: editing.text, onChange: next => setEditing({ id: row.id, text: next }), onSave: saveEdit, onCancel: () => setEditing(null) })
              : h(Fragment, null,
                attachments.length > 0 && h('span', { className: 'bt-queue-attachments' },
                  attachments.map((item, index) => item.type === 'image'
                    ? h(QueueThumb, { key: `${item.attachment.attachmentId ?? index}:${index}`, attachment: item.attachment, loadImage, label: t('Queued image') })
                    : h(QueueFile, { key: `${item.attachment.attachmentId ?? item.attachment.name}:${item.attachment.name}:${index}`, attachment: item.attachment, label: t('Queued file {name}', { name: item.attachment.name }) }))),
                h(Preview, { text: plain, renderFactorySlot })),
            queueMutable && h('div', { className: actionsClassName },
              editing?.id === row.id
                ? h(Fragment, null,
                  h(RowButton, { label: t('Save queued message'), disabled: busy !== null || editing.text.trim() === '', onClick: saveEdit }, h(CheckIcon)),
                  h(RowButton, { label: t('Cancel editing'), disabled: busy !== null, onClick: () => setEditing(null) }, h(CloseIcon)))
                : h(Fragment, null,
                  typeof onWithdraw === 'function' && h(RowButton, { label: t('Withdraw to input'), title: canWithdraw ? t('Withdraw to input') : t('Contains non-text content'), disabled: busy !== null || draggingId !== null || !canWithdraw, onClick: () => { void withdrawRow(row) } }, h(WithdrawIcon)),
                  h(RowButton, { label: t('Edit queued message'), title: text === null ? t('Contains non-text content, so editing is not supported yet') : undefined, disabled: busy !== null || draggingId !== null || text === null, onClick: () => { if (text !== null) setEditing({ id: row.id, text }) } }, h(PencilIcon)),
                  h(RowButton, { label: t('Delete queued message'), disabled: busy !== null || draggingId !== null, onClick: () => { void applyAction(row.id, { kind: 'remove' }, t('Couldn’t delete the queued message — it may have started already.')) } }, h(TrashIcon)),
                  h(RowButton, { label: t('Steer queued message'), title: running ? undefined : t('Only while a turn is running'), disabled: busy !== null || draggingId !== null || !running, onClick: () => { void applyAction(row.id, { kind: 'steer' }, t('Couldn’t steer the queued message. Try again.')) } }, h(ArrowUpIcon)))))
        }),
        listVisible && pendingQueue.map(submission => h('li', { key: submission.requestId, className: 'bt-queue-row bt-queue-pending' },
          rowCount === 1 && h('span', { className: 'bt-queue-lead', 'aria-hidden': true }, h(QueueIcon)),
          submission.attachments.length > 0 && h('span', { className: 'bt-queue-attachments' },
            submission.attachments.map((attachment, index) => attachment.type === 'image'
              ? h('img', { key: `${attachment.value.previewUrl}:${index}`, className: 'bt-queue-thumb', src: attachment.value.previewUrl, alt: t('Queued image') })
              : h(QueueFile, { key: `${attachment.value.attachmentId ?? attachment.value.name}:${attachment.value.name}:${index}`, attachment: attachment.value, label: t('Queued file {name}', { name: attachment.value.name }) }))),
          h(Preview, { text: submission.text, renderFactorySlot }),
          h('span', { className: 'bt-queue-status', role: 'status' }, t('Sending…')),
          queueMutable && h('div', { className: actionsClassName },
            typeof onWithdraw === 'function' && h(RowButton, { label: t('Withdraw to input'), title: t('Sending…'), disabled: true }, h(WithdrawIcon)),
            h(RowButton, { label: t('Edit queued message'), title: t('Sending…'), disabled: true }, h(PencilIcon)),
            h(RowButton, { label: t('Delete queued message'), title: t('Sending…'), disabled: true }, h(TrashIcon)),
            h(RowButton, { label: t('Steer queued message'), title: t('Sending…'), disabled: true }, h(ArrowUpIcon))))))))
}

// One item renders directly; several default to a collapsible count header; an
// empty queue renders nothing. Rows still in flight show a sending state with
// disabled actions until their queue rows arrive.
export function QueueDock({ sessionId, useSession, useProjection, updateQueue, onReorder = null, loadImage, renderFactorySlot, actions }) {
  const inbox = useProjection?.('inbox')
  const pendingSubmissions = useSession?.((s) => s.pendingSubmissions) ?? EMPTY_QUEUE
  const queue = useMemo(() => {
    const rows = (inbox?.['next-turn'] ?? EMPTY_QUEUE).filter(row => OWN_QUEUE_KINDS.has(row.source?.kind))
    const inChat = new Set(pendingSubmissions.filter(item => item.placement === 'transcript').map(item => item.requestId))
    return inChat.size === 0 ? rows : rows.filter(({ source }) => source === null || typeof source !== 'object' || !('rpcId' in source) || !inChat.has(source.rpcId))
  }, [inbox, pendingSubmissions])
  const pendingQueue = useMemo(() => {
    const admitted = new Set(queue.flatMap(({ source }) => (source !== null && typeof source === 'object' && 'rpcId' in source) ? [source.rpcId] : []))
    return pendingSubmissions.filter(submission => submission.placement === 'queued' && !admitted.has(submission.requestId))
  }, [pendingSubmissions, queue])
  const running = useSession?.((s) => s.running) === true
  const queueMutable = useSession?.((s) => s.subagent === null || s.subagent === undefined || s.subagent.address?.mode === 'continuable') ?? true
  const reorder = onReorder ?? (sessionId && typeof actions?.reorderSessionQueue === 'function'
    ? order => actions.reorderSessionQueue(sessionId, order)
    : null)
  if (queue.length + pendingQueue.length === 0) return null
  return h(QueueDockPresenter, {
    queue,
    pendingQueue,
    running,
    queueMutable,
    updateQueue,
    onReorder: reorder,
    loadImage,
    renderFactorySlot,
    actions,
  })
}

function isPrivateQueue(roster, sessionId) {
  if (!roster.ready || !sessionId) return false
  if (roster.rooms?.some(room => room.id === sessionId || room.sessionId === sessionId
    || room.ownParts?.includes(sessionId) || room.parts?.includes(sessionId))) return false
  const bot = roster.byId?.[sessionId]
  if (bot?.tasks?.some(task => task.roomId != null
    && (task.sessionId === sessionId || task.parts?.includes(sessionId)))) return false
  return bot !== undefined || roster.agentOf?.[sessionId] !== undefined
}

export function SessionQueueDock(props) {
  const { sessionId, useRoster, useSessionQueues, useSession, updateQueue, onReorder = null, loadImage, renderFactorySlot, actions } = props
  const parent = useSession(s => s.subagent?.address?.parentSessionId)
  const privateQueue = useRoster(roster => isPrivateQueue(roster, parent ?? sessionId))
  const queue = useSessionQueues(queues => queues?.[sessionId]) ?? EMPTY_QUEUE
  const running = useSession(s => s.running) === true
  const queueMutable = useSession(s => s.subagent == null || s.subagent.address?.mode === 'continuable')
  const reorder = onReorder ?? (sessionId && typeof actions?.reorderSessionQueue === 'function'
    ? order => actions.reorderSessionQueue(sessionId, order)
    : null)
  if (privateQueue) return h(QueueDock, props)
  if (queue.length === 0) return null
  return h(QueueDockPresenter, { queue, running, queueMutable, updateQueue, onReorder: reorder, loadImage, renderFactorySlot, actions })
}

export const QUEUE_CSS = `
.bt-queue-dock{box-sizing:border-box;width:calc(100% - var(--bt-composer-side,0px) - var(--bt-composer-side,0px) - var(--bt-composer-dock-inset,0px) - var(--bt-composer-dock-inset,0px));max-width:calc(var(--bt-composer-max-w,748px) - var(--bt-composer-dock-inset,0px) - var(--bt-composer-dock-inset,0px));margin:0 auto calc(0px - var(--bt-composer-gap,8px) - 3px);padding:0 var(--bt-composer-dock-inset,0px);flex:none}
.bt-queue-panel{position:relative;isolation:isolate;width:100%;padding:2px 0;border-radius:var(--dsw-radius-lg,14px) var(--dsw-radius-lg,14px) 0 0;overflow:hidden}
.bt-queue-panel:before{z-index:-1;border-radius:inherit;background:var(--dsw-specific-menu,var(--bt-main));backdrop-filter:var(--dsw-menu-backdrop-filter,none);content:"";pointer-events:none;position:absolute;inset:0}
.bt-queue-panel:after{border:.5px solid var(--bt-line-2);border-bottom:none;border-radius:inherit;content:"";pointer-events:none;position:absolute;inset:0}
.bt-queue-head{box-sizing:border-box;width:100%;height:36px;border:0;border-radius:var(--dsw-radius-md,10px);background:none;color:var(--bt-ink);text-align:left;font:inherit;cursor:pointer;display:flex;align-items:center;gap:10px;padding:4px 12px}
.bt-queue-head:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-queue-head:disabled{cursor:default}
.bt-queue-lead{color:var(--bt-ink-3);flex:none;display:grid;place-items:center}
.bt-queue-count{min-width:0;flex:auto;font-size:13px;font-weight:500;line-height:24px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-queue-chev{width:14px;height:14px;color:var(--bt-ink-3);flex:none;display:grid;place-items:center}
.bt-queue-list{max-height:180px;margin:0;padding:0;list-style:none;overflow-y:auto}
.bt-queue-list[data-dragging]{user-select:none;-webkit-user-select:none}
.bt-queue-row{position:relative;box-sizing:border-box;min-height:36px;width:100%;border-radius:var(--dsw-radius-md,10px);display:flex;align-items:center;gap:10px;padding:4px 5px 4px 12px}
.bt-queue-row+.bt-queue-row{box-shadow:inset 0 1px 0 var(--bt-line)}
.bt-queue-row[data-reorderable]{padding-left:7px;gap:6px}
.bt-queue-list[data-has-grips] .bt-queue-row:not([data-reorderable]){padding-left:37px}
.bt-queue-row[data-dragging]{z-index:2;background:var(--bt-card,var(--dsw-specific-menu,var(--bt-main)));box-shadow:0 0 0 .5px var(--bt-line-2),0 8px 18px -4px rgba(0,0,0,.18),0 2px 6px -2px rgba(0,0,0,.1)}
.bt-queue-row[data-dragging]+.bt-queue-row{box-shadow:none}
.bt-queue-drag{flex:none;width:24px;height:28px;border:0;border-radius:6px;background:none;color:var(--bt-ink-3);opacity:.85;cursor:grab;display:grid;place-items:center;padding:0;touch-action:none;transition:opacity .12s ease,background .12s ease,color .12s ease}
.bt-queue-row:hover .bt-queue-drag,.bt-queue-drag:focus-visible,.bt-queue-row[data-dragging] .bt-queue-drag{opacity:1}
.bt-queue-drag:hover{background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-queue-drag:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-queue-drag[aria-disabled="true"]{cursor:default;opacity:.35}
.bt-queue-row[data-dragging] .bt-queue-drag{cursor:grabbing;background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-queue-attachments{flex:none;min-width:0;max-width:55%;display:flex;gap:4px;overflow:hidden}
.bt-queue-pending .bt-queue-attachments{flex-shrink:1}
.bt-queue-file{box-sizing:border-box;height:24px;min-width:74px;flex:0 180px;border:.5px solid var(--bt-line);border-radius:var(--dsw-radius-sm,6px);background:var(--bt-main);display:inline-flex;align-items:center;gap:4px;padding:0 6px;overflow:hidden}
.bt-queue-fileicon{flex:none;width:16px;height:16px;color:var(--bt-ink-3);display:inline-flex}
.bt-queue-filename{min-width:0;flex:auto;font-size:13px;line-height:18px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-queue-filesize{flex:none;font-size:10px;color:var(--bt-ink-3);white-space:nowrap}
.bt-queue-thumb{width:24px;height:24px;border:.5px solid var(--bt-line);border-radius:var(--dsw-radius-xs,4px);background:var(--bt-main);object-fit:cover}
.bt-queue-preview{min-width:0;flex:auto;font-size:13px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-queue-edit{min-width:0;flex:auto;box-sizing:border-box;border:0;outline:none;resize:none;background:none;color:var(--bt-ink);font:inherit;font-size:13px;line-height:20px;max-height:120px;padding:4px 0}
.bt-queue-actions{flex:none;display:flex;align-items:center;gap:10px}
.bt-queue-status{flex:none;font-size:13px;color:var(--bt-ink-3);white-space:nowrap}
.bt-queue-action{width:28px;height:28px;border:0;border-radius:999px;background:none;color:var(--bt-ink-3);cursor:pointer;display:grid;place-items:center;padding:0}
.bt-queue-action:hover:not(:disabled){background:var(--bt-hover);color:var(--bt-ink-2)}
.bt-queue-action:focus-visible{outline:2px solid var(--bt-accent);outline-offset:-2px}
.bt-queue-action:disabled{cursor:default;opacity:.45}
`
