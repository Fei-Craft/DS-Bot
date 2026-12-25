// A Bot can update a view it already drew by calling show_view again with the same `view_id`.
// Within one turn those calls are one card: the first call draws it, with the newest content,
// and the later ones draw nothing. A later turn starts a card of its own, so what an earlier
// reply showed stays as it was.
//
// The content is saved in `state.resolvedViews[sessionId]` under the turn and the view id.
// Call ids do not name the card: some models use the same short ones again and again.
export const placedViewKey = (turn, viewId) => `@${turn}:${viewId}`

const placeOf = value => (Number.isInteger(value) ? value : 0)

// What a show_view call draws: the saved view when it is the call that holds the card, null
// when the card is further up, undefined when nothing is saved and its own arguments count.
export function placedView(saved, { turn, viewId, baseRevision, callId }) {
  const id = typeof viewId === 'string' ? viewId.trim() : ''
  if (id === '' || !Number.isInteger(turn) || saved === null || typeof saved !== 'object') return undefined
  const key = placedViewKey(turn, id)
  const placed = Object.hasOwn(saved, key) ? saved[key] : undefined
  if (placed === undefined) return undefined
  const base = placeOf(baseRevision)
  if (placed.base === base && placed.callId === callId) return placed
  return placed.apart?.includes(base) ? undefined : null
}

// The saved views after a display-only call: its content goes to the card of this turn.
export function placeView(saved, { turn, viewId, baseRevision, callId, title, view }) {
  const key = placedViewKey(turn, viewId)
  const { [key]: placed, ...rest } = saved ?? {}
  return { ...rest, [key]: { callId, base: placeOf(baseRevision), ...placed, title, view, interactive: false } }
}

// A call that waits for an answer keeps a card of its own, also when it updates a view.
export function keepViewApart(saved, { turn, viewId, baseRevision }) {
  const key = placedViewKey(turn, viewId)
  const placed = saved !== undefined && Object.hasOwn(saved, key) ? saved[key] : undefined
  return placed === undefined ? saved : { ...saved, [key]: { ...placed, apart: [...(placed.apart ?? []), placeOf(baseRevision)] } }
}
