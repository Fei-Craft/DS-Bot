// What DSH's own page knows of a call. That page keeps one row per call id: a later call with an
// id takes over the row of the earlier one, where that one was, and a settled row tells only the
// time its call started. So the call that drew a card can be gone from the page, and a row can sit
// in an earlier turn than its call. DS Bot's own chats keep every call, and have no `pageChat`.
import { useMemo, useSyncExternalStore } from 'react'
import { drawingCall, isViewRefusal, viewRevisionOf } from '../shared/view-in-place.js'
import { contentText, toolArgs, toolName } from './text.js'
import { walkCalls } from './transcript-compaction.js'

// When the log has the call. A call still being written has no entry yet.
export const callTimeOf = call => (call.kind === 'tool-result' || call.phase === 'result' ? call.callTime : call.phase === 'start' ? call.time : undefined) ?? undefined

export const isRefusedCall = call => (call.kind === 'tool-result' || call.phase === 'result') && isViewRefusal(contentText(call.content))

const NEVER = () => () => {}

function usePage(actions, sessionId, read) {
  const chat = useMemo(() => actions?.pageChat?.(sessionId), [actions, sessionId])
  const subscribe = useMemo(() => (chat === undefined ? NEVER : listener => chat.subscribe(listener)), [chat])
  const get = () => {
    const page = chat?.getSnapshot()
    return page === undefined || page === null ? undefined : read(page)
  }
  return useSyncExternalStore(subscribe, get, get)
}

const rowTurn = node => node?.location?.turn?.turn

// The turn a call ran in: the one its row sits in, unless the call started outside it.
function turnAt(page, time, turn) {
  const turns = page.timeline?.turns
  if (!Number.isFinite(time) || turns === undefined) return turn
  const { start, end } = turns.get(turn) ?? {}
  if (start?.time <= time && time <= end?.time) return turn
  let found
  for (const each of turns.values()) {
    if (each.start?.time <= time && !(each.turn < found)) found = each.turn
  }
  return found ?? turn
}

export const usePageTurn = (actions, sessionId, node) => usePage(actions, sessionId, page => turnAt(page, node?.data?.root ? callTimeOf(node.data.root) : undefined, rowTurn(node)))

// The show_view calls of a row, and of the page. A row and the page's list of them are replaced
// when they change, so each is read once, however many cells ask while a reply streams.
const once = (read, known = new WeakMap()) => (key) => {
  if (!known.has(key)) known.set(key, read(key))
  return known.get(key)
}
const rowViews = once(node => walkCalls(node.data?.root)
  .filter(call => toolName(call) === 'show_view' && callTimeOf(call) !== undefined)
  .map(call => ({ callId: call.callId, callTime: callTimeOf(call), revision: viewRevisionOf(contentText(call.content)), row: rowTurn(node), viewId: toolArgs(call).text('view_id')?.trim(), refused: isRefusedCall(call) })))
const pageViews = once(nodes => nodes.filter(node => node.kind === 'tool-call' && node.visibility !== 'hidden').flatMap(rowViews))

// Whether the card of a view is drawn at this call. Undefined where every call has a row.
export function useDrawsView(actions, sessionId, { callId, callTime, turn, viewId }, saved) {
  return usePage(actions, sessionId, (page) => {
    if (callTime === undefined || viewId === undefined) return undefined
    const calls = pageViews(page.nodes.values()).filter(call => call.viewId === viewId && turnAt(page, call.callTime, call.row) === turn)
    const drawing = drawingCall(saved, { turn, viewId }, calls)
    return drawing === undefined ? undefined : drawing.callId === callId && drawing.callTime === callTime
  })
}
