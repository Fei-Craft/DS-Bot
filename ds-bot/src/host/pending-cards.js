// Keep the oldest unanswered card in the original slot for single-card clients.
const slots = (state, kind) => kind === 'question' ? state.questions : state.views
const backlogKey = kind => kind === 'question' ? 'questionBacklog' : 'viewBacklog'
const own = (map, id) => map && Object.hasOwn(map, id) ? map[id] : undefined

const submitting = new WeakMap()

export function* submittingCards(state, sessionId) {
  for (const entry of submitting.get(state)?.values() ?? []) {
    if (sessionId === undefined || entry.sessionId === sessionId) yield entry.card
  }
}

export function pendingCards(state, kind, sessionId) {
  const head = own(slots(state, kind), sessionId)
  if (!head) return []
  const queue = own(state[backlogKey(kind)], sessionId)
  return Array.isArray(queue) ? [head, ...queue.filter(card => typeof card?.id === 'string')] : [head]
}

export function* pendingCardEntries(state, kind) {
  for (const sessionId of Object.keys(slots(state, kind) ?? {})) {
    for (const card of pendingCards(state, kind, sessionId)) yield [sessionId, card]
  }
}

function writeCards(state, kind, sessionId, cards) {
  const map = state[kind === 'question' ? 'questions' : 'views'] ??= {}
  const key = backlogKey(kind)
  if (cards.length) map[sessionId] = cards[0]
  else delete map[sessionId]
  if (cards.length > 1) (state[key] ??= {})[sessionId] = cards.slice(1)
  else if (state[key]) delete state[key][sessionId]
}

// Within the same transaction that closed the wait, requeue only if no
// required waits remain and a real waking message is waiting in the inbox.
// The caller kicks the scheduler only after the transaction commits.
export function requeueAfterCard(db, workId) {
  if (db.listWaits({ workId, status: 'open', limit: 20 }).some(item => item.required)) return false
  const work = db.getWork(workId)
  if (work?.status !== 'waiting' && work?.status !== 'idle') return false
  if (!db.listInbox(workId, { unreadOnly: true, includeNotes: false, limit: 1 }).length) return false
  return db.requeueInterruptedWork(workId, { reason: 'pending_inbox_after_user_question' })?.requeued === true
}

export function putCard(rt, kind, sessionId, card, work, stageWait) {
  const cards = pendingCards(rt.state, kind, sessionId)
  // Backfill only from evidence about this card, never from the next
  // caller. A closed exact wait takes precedence over a reused call id.
  if (work) {
    for (const [index, previous] of cards.entries()) {
      if (previous.workId !== undefined) continue
      const db = rt.existingCoordDb?.()
      const key = { cardKind: kind, cardId: previous.id }
      const exact = db?.findUserQuestionWaitsByCard?.({ ...key, exactCardOnly: true, includeClosed: true }) ?? []
      const matches = exact.length || !previous.callId ? exact
        : db?.findUserQuestionWaitsByCard?.({ ...key, callId: previous.callId }) ?? []
      if (matches.length === 1 && matches[0].workId) cards[index] = { ...previous, workId: matches[0].workId }
    }
    card.workId = work.workId
  }
  // Retries of one tool invocation keep the same answerable card. A new
  // invocation, even in the same work, cannot withdraw an earlier decision.
  const duplicate = card.callId && cards.find(previous => previous.workId === card.workId
    && (previous.callSessionId ?? sessionId) === sessionId && previous.callId === card.callId
    && (previous.callSeq !== undefined || card.callSeq !== undefined
      ? previous.callSeq === card.callSeq
      : previous.callTime !== undefined || card.callTime !== undefined
        ? previous.callTime === card.callTime
        : previous.question === card.question && previous.title === card.title && previous.detail === card.detail
        && previous.multiSelect === card.multiSelect && previous.allowCustom === card.allowCustom
        && previous.issueDraft === card.issueDraft && JSON.stringify(previous.options ?? previous.view) === JSON.stringify(card.options ?? card.view)))
  if (duplicate) return duplicate
  if (card.imOrigin === undefined) {
    const origin = !work || work.kind === 'foreground' ? rt.captureImOrigin?.(sessionId) : rt.coordWorkImOrigin?.(work)
    card.imOrigin = origin ?? null
  }
  if (work) {
    // Register the exact owner before publishing an answerable card.
    const details = kind === 'question' ? { questionId: card.id, question: card.question } : { viewId: card.id, title: card.title }
    const wait = {
      workId: work.workId,
      kind: 'user_question',
      targetId: `${kind}:${card.id}`,
      required: true,
      meta: { cardKind: kind, sessionId, callId: card.callId ?? null, ...details },
    }
    if (stageWait) stageWait(wait)
    else rt.coordDb.addWait(wait)
  }
  writeCards(rt.state, kind, sessionId, [...cards, card])
  if (!stageWait && kind === 'question' && card.imOrigin === null && (!work || work.kind === 'foreground')) {
    rt.questionImWithheld?.(sessionId, card, { atCreation: true })
  }
  return card
}

export function removeCard(state, kind, sessionId, card) {
  const cards = pendingCards(state, kind, sessionId)
  const position = cards.findIndex(item => item.id === card.id)
  if (position < 0) return []
  cards.splice(position, 1)
  writeCards(state, kind, sessionId, cards)
  return cards.slice(0, position).map(item => item.id)
}

// Keep a claim out of the answerable queue but visible to part switches
// and API dispatch snapshots until its asynchronous delivery settles.
export function claimCard(rt, kind, sessionId, card) {
  const { state } = rt
  let active = submitting.get(state)
  if (!active) submitting.set(state, active = new Set())
  const prior = removeCard(state, kind, sessionId, card)
  // A sibling that was claimed earlier is temporarily missing from
  // removeCard's snapshot. Recover their relative order from its own
  // snapshot, so completion order cannot reorder failed submissions.
  for (const other of active) {
    if (other.kind === kind && other.sessionId === sessionId && !other.prior.includes(card.id)) prior.push(other.card.id)
  }
  const claim = { kind, sessionId, card, prior }
  active.add(claim)
  const owner = rt.selfOf?.(sessionId)
  const original = slots(state, kind)
  return (restore = false) => {
    if (!active.delete(claim) || !restore || slots(state, kind) !== original) return
    const target = claim.sessionId
    if (target === sessionId && owner !== undefined && rt.selfOf?.(target) !== owner) return
    const cards = pendingCards(state, kind, target)
    if (cards.some(item => item.id === card.id)) return
    const position = cards.findLastIndex(item => prior.includes(item.id)) + 1
    cards.splice(position, 0, target === sessionId ? card : movedCard(card, sessionId))
    writeCards(state, kind, target, cards)
  }
}

function movedCard(card, from) {
  return !card.callSessionId ? { ...card, callSessionId: from } : card
}

export function moveCards(state, kind, from, to) {
  if (from === to) return
  for (const claim of submitting.get(state) ?? []) {
    if (claim.kind === kind && claim.sessionId === from) claim.sessionId = to
  }
  const cards = pendingCards(state, kind, from)
  if (!cards.length) return
  const ids = new Set(cards.map(card => card.id))
  // API handoffs also need the original session for cards that have an
  // action ID but no tool call ID. Keep it through consecutive switches.
  const moved = cards.map(card => movedCard(card, from))
  writeCards(state, kind, to, [...moved, ...pendingCards(state, kind, to).filter(card => !ids.has(card.id))])
  writeCards(state, kind, from, [])
}
