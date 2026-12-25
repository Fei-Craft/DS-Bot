// A Bot can update a view it already drew by calling show_view again with the same `view_id`.
// Within one turn those calls are one card: the first call draws it, with the newest content,
// and the later ones draw nothing. A later turn starts a card of its own, so what an earlier
// reply showed stays as it was.
//
// The card is saved in `state.resolvedViews[sessionId]` under the turn and the view id, and
// stays as long as the chat does. Its content is saved once an update needs it; until then the
// call that drew it has everything.
// Call ids do not name the card: some models use the same short ones again and again. Within
// a turn, the id and the step it ran in name one call.
export const placedViewKey = (turn, viewId) => `@${turn}:${viewId}`
const isPlacedKey = key => key.startsWith('@')

const placeOf = value => (Number.isInteger(value) ? value : 0)
const placedOf = (saved, key) => (saved !== undefined && Object.hasOwn(saved, key) ? saved[key] : undefined)

// What a show_view call draws: the saved view, null when it draws nothing, undefined when its
// own arguments count.
export function savedView(saved, { turn, step, viewId, baseRevision, callId }) {
  if (saved === undefined || saved === null || typeof saved !== 'object') return undefined
  const id = typeof viewId === 'string' ? viewId.trim() : ''
  const placed = id !== '' && Number.isInteger(turn) ? placedOf(saved, placedViewKey(turn, id)) : undefined
  if (placed === undefined) return placedOf(saved, callId)
  const base = placeOf(baseRevision)
  // A refused call and its retry can share the id and the revision, but not the step.
  const sameStep = !Number.isInteger(step) || !Number.isInteger(placed.step) || step === placed.step
  if (placed.base === base && placed.callId === callId && sameStep) return placed.view === undefined ? undefined : placed
  return placed.apart?.includes(base) ? placedOf(saved, callId) : null
}

// The saved views after a display-only call: its content goes to the card of this turn.
export function placeView(saved, { turn, step, viewId, baseRevision, callId, title, view }) {
  const key = placedViewKey(turn, viewId)
  const placed = placedOf(saved, key)
  const card = placed ?? { callId, base: placeOf(baseRevision), ...(Number.isInteger(step) ? { step } : {}) }
  const complete = placed === undefined && baseRevision === undefined
  return { ...saved, [key]: complete ? card : { ...card, title, view, interactive: false } }
}

// A call that waits for an answer keeps a card of its own, also when it updates a view.
export function keepViewApart(saved, { turn, viewId, baseRevision }) {
  const key = placedViewKey(turn, viewId)
  const placed = placedOf(saved, key)
  return placed === undefined ? saved : { ...saved, [key]: { ...placed, apart: [...(placed.apart ?? []), placeOf(baseRevision)] } }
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
