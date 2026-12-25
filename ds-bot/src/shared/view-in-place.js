// A Bot can update a view it already drew by calling show_view again with the same `view_id`.
// Within one turn those calls are one card: the first call draws it, with the newest content,
// and the later ones draw nothing. A later turn starts a card of its own, so what an earlier
// reply showed stays as it was.
//
// The card is saved in `state.resolvedViews[sessionId]` under the turn and the view id, and
// stays as long as the chat does. Its content is saved once an update needs it; until then the
// call that drew it has everything.
// Call ids do not name a call: some models use the same short ones again and again. The id with
// the turn and the step it ran in does. DSH's own page does not tell the step of a settled call;
// there the revision in its result stands in for it, or the one it updates if the result has none.
export const placedViewKey = (turn, viewId) => `@${turn}:${viewId}`
const isPlacedKey = key => key.startsWith('@')
export const savedCallKey = ({ turn, step, callId }) => (
  Number.isInteger(turn) && Number.isInteger(step) ? `${callId}@${turn}.${step}` : callId
)

const placeOf = value => (Number.isInteger(value) ? value : 0)
const ownOf = (saved, key) => (saved !== undefined && Object.hasOwn(saved, key) ? saved[key] : undefined)

const markOf = ({ step, revision, baseRevision, callId }) => ({
  callId, base: placeOf(baseRevision), ...(Number.isInteger(step) ? { step } : {}), ...(Number.isInteger(revision) ? { revision } : {}),
})
const isCall = (mark, call) => {
  if (mark.callId !== call.callId) return false
  const known = ['step', 'revision'].find(key => Number.isInteger(mark[key]) && Number.isInteger(call[key]))
  return known === undefined ? mark.base === placeOf(call.baseRevision) : mark[known] === call[known]
}

// The call that drew a card has its revision in the result, so one that settled without any
// (`revision: null`) is another call, a refused one.
const drewIt = (mark, call) => isCall(mark, call)
  && !(call.revision === null && !Number.isInteger(call.step) && Number.isInteger(mark.revision))

// What a call tells the Bot about the view it drew, and the revision read back from it.
export const viewRevisionNote = (viewId, revision) => ` (view_id: ${viewId}, revision: ${revision})`
export function viewRevisionOf(text) {
  const found = /, revision: (\d+)\)\s*$/.exec(typeof text === 'string' ? text : '')
  return found === null ? undefined : Number(found[1])
}

// Only a call that updates a view is saved by itself; any other one has the whole view in its
// arguments, and what is saved under its id is about another call.
function savedCall(saved, call) {
  const { turn, step, callId } = call
  if (call.baseRevision === undefined) return undefined
  const key = Number.isInteger(turn) && !Number.isInteger(step)
    ? Object.keys(saved).findLast(item => item.startsWith(`${callId}@${turn}.`)) ?? callId
    : savedCallKey(call)
  return ownOf(saved, key) ?? ownOf(saved, callId)
}

// What a show_view call draws: the saved view, null when it draws nothing, undefined when its
// own arguments count.
export function savedView(saved, call) {
  if (saved === undefined || saved === null || typeof saved !== 'object') return undefined
  const id = typeof call.viewId === 'string' ? call.viewId.trim() : ''
  const placed = id !== '' && Number.isInteger(call.turn) ? ownOf(saved, placedViewKey(call.turn, id)) : undefined
  if (placed === undefined) return savedCall(saved, call)
  if (drewIt(placed, call)) return placed.view === undefined ? undefined : placed
  return placed.apart?.some(mark => isCall(mark, call)) ? savedCall(saved, call) : null
}

// The saved views after a display-only call: its content goes to the card of this turn.
export function placeView(saved, { turn, viewId, title, view, ...call }) {
  const key = placedViewKey(turn, viewId)
  const placed = ownOf(saved, key)
  const drawn = isDrawn(placed)
  const complete = !drawn && call.baseRevision === undefined
  return { ...saved, [key]: { ...placed, ...(drawn ? {} : markOf(call)), ...(complete ? {} : { title, view, interactive: false }) } }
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
