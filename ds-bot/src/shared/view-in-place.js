// A Bot can update a view it already drew by calling show_view again with the same `view_id`.
// Within one turn those calls are one card: the first call draws it, with the newest content,
// and the later ones draw nothing. A later turn starts a card of its own, so what an earlier
// reply showed stays as it was.
//
// The card is saved in `state.resolvedViews[sessionId]` under the turn and the view id, and
// stays as long as the chat does. Its content is saved once an update needs it; until then the
// call that drew it has everything.
//
// Call ids do not name a call: some models use the same short ones again and again. The step it
// ran in does, within its turn, and so does the time the log has for it, which is what DSH's own
// page knows of a settled call. Where neither is known the revision in its result stands in, or
// the one it updates if the result has none.
export const placedViewKey = (turn, viewId) => `@${turn}:${viewId}`
const isPlacedKey = key => key.startsWith('@')
export const savedCallKey = ({ turn, step, callId }) => (
  Number.isInteger(turn) && Number.isInteger(step) ? `${callId}@${turn}.${step}` : callId
)

const placeOf = value => (Number.isInteger(value) ? value : 0)
const ownOf = (saved, key) => (saved !== undefined && Object.hasOwn(saved, key) ? saved[key] : undefined)

const KNOWN_BY = ['step', 'callTime', 'revision']
const markOf = call => ({
  callId: call.callId, base: placeOf(call.baseRevision),
  ...Object.fromEntries(KNOWN_BY.filter(key => Number.isFinite(call[key])).map(key => [key, call[key]])),
})
const isCall = (mark, call) => {
  if (mark.callId !== call.callId) return false
  const known = KNOWN_BY.find(key => Number.isFinite(mark[key]) && Number.isFinite(call[key]))
  return known === undefined ? mark.base === placeOf(call.baseRevision) : mark[known] === call[known]
}

// The call that drew a card is in the log and has its revision in the result, so one of which
// nothing is known is another call: a refused one, or one still being written.
const drewIt = (mark, call) => isCall(mark, call)
  && (KNOWN_BY.some(key => Number.isFinite(call[key])) || !Number.isInteger(mark.revision))

// What a call tells the Bot about the view it drew, and the revision read back from it.
export const viewRevisionNote = (viewId, revision) => ` (view_id: ${viewId}, revision: ${revision})`
export function viewRevisionOf(text) {
  const found = /, revision: (\d+)\)\s*$/.exec(typeof text === 'string' ? text : '')
  return found === null ? undefined : Number(found[1])
}

// An update that names a revision the view is not at is refused, with one of these.
export const staleViewNote = (viewId, revision, baseRevision) => `View "${viewId}" is at revision ${revision}, not ${baseRevision}.`
export const unknownViewNote = (viewId, baseRevision) => `Unknown view_id "${viewId}" for base_revision ${baseRevision}.`
export const isViewRefusal = text => typeof text === 'string'
  && (/^View "[^]*" is at revision \d+, not \S+\.$/.test(text) || /^Unknown view_id "[^]*" for base_revision \S+\.$/.test(text))

// The content saved for one call, with the call and the view it belongs to.
export const savedCallView = (call, content) => ({ ...content, viewId: call.viewId, ...markOf(call) })

// Only a call that updates a view is saved by itself; any other one has the whole view in its
// arguments, and what is saved under its id is about another call.
function savedCall(saved, call, viewId) {
  const { turn, step, callId } = call
  if (call.baseRevision === undefined) return undefined
  const isOwn = entry => entry.viewId === viewId && entry.base === placeOf(call.baseRevision) && isCall(entry, call)
  const keys = Number.isInteger(turn) && !Number.isInteger(step)
    ? Object.keys(saved).filter(item => item.startsWith(`${callId}@${turn}.`)).reverse()
    : [savedCallKey(call)]
  const own = [...keys, callId].map(key => ownOf(saved, key)).find(entry => entry?.viewId !== undefined && isOwn(entry))
  if (own !== undefined) return own
  // Saved before the call was noted with it.
  const bare = ownOf(saved, callId)
  return bare?.viewId === undefined ? bare : undefined
}

const isApart = (placed, call) => placed?.apart?.some(mark => isCall(mark, call)) === true

// Which of the calls a page has of a view in a turn draws the card: the one that drew it or, if
// the page has lost that, the first one, a refused one only if there is no other.
export function drawingCall(saved, { turn, viewId }, calls) {
  const placed = ownOf(saved ?? {}, placedViewKey(turn, viewId))
  const own = calls.filter(call => !isApart(placed, call)).sort((a, b) => a.refused - b.refused || a.callTime - b.callTime)
  return own.find(call => isDrawn(placed) && !call.refused && drewIt(placed, call)) ?? own[0]
}

// What a show_view call draws: the saved view, null when it draws nothing, undefined when its
// own arguments count. `drawsView` is for a page that can have lost the call that drew the card:
// whether the card is drawn at this one.
export function savedView(saved, call) {
  if (saved === undefined || saved === null || typeof saved !== 'object') return call.refused ? null : undefined
  const id = typeof call.viewId === 'string' ? call.viewId.trim() : ''
  const placed = id !== '' && Number.isInteger(call.turn) ? ownOf(saved, placedViewKey(call.turn, id)) : undefined
  const isHere = call.drawsView !== undefined && isDrawn(placed) && !isApart(placed, call) ? call.drawsView : undefined
  if (call.refused && !(isHere && placed.view !== undefined)) return null
  if (placed === undefined) return savedCall(saved, call, id)
  if (isHere ?? drewIt(placed, call)) return placed.view === undefined ? undefined : placed
  return isApart(placed, call) ? savedCall(saved, call, id) : null
}

// The saved views after a display-only call: its content goes to the card of this turn. A card
// drawn while the turn was hidden from the user is not in the chat, so the first call after the
// user joined the turn draws one of its own.
export function placeView(saved, { turn, viewId, title, view, hidden = false, ...call }) {
  const key = placedViewKey(turn, viewId)
  const placed = ownOf(saved, key)
  const drawn = isDrawn(placed) && (hidden || placed.hidden !== true)
  const complete = !drawn && call.baseRevision === undefined
  const kept = drawn ? placed : placed?.apart === undefined ? {} : { apart: placed.apart }
  return { ...saved, [key]: { ...kept, ...(drawn ? {} : { ...markOf(call), ...(hidden ? { hidden: true } : {}) }), ...(complete ? {} : { title, view, interactive: false }) } }
}

// Whether a call of this turn drew the card; before that, calls kept apart can already be noted.
export const isDrawn = placed => placed?.callId !== undefined

// A call that waits for an answer keeps a card of its own, also when it updates a view, and also
// when the card it shares the view id with comes later.
export function keepViewApart(saved, { turn, viewId, ...call }) {
  const key = placedViewKey(turn, viewId)
  const placed = ownOf(saved, key)
  return { ...saved, [key]: { ...placed, apart: [...(placed?.apart ?? []), markOf(call)] } }
}

// Content saved for a single call only helps to draw it again, so the newest is kept. Cards are
// not counted: without its entry an old card would fall apart into one card per update.
export function trimSavedCalls(saved, max) {
  const calls = Object.keys(saved).filter(key => !isPlacedKey(key))
  if (calls.length <= max) return saved
  const kept = { ...saved }
  for (const key of calls.slice(0, calls.length - max)) delete kept[key]
  return kept
}
