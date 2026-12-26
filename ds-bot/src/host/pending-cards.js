// Keep the oldest unanswered card in the original slot for single-card clients.
const slots = (state, kind) => kind === 'question' ? state.questions : state.views
const backlogKey = kind => kind === 'question' ? 'questionBacklog' : 'viewBacklog'
const own = (map, id) => map && Object.hasOwn(map, id) ? map[id] : undefined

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

export function putCard(rt, kind, sessionId, card, work) {
  const cards = pendingCards(rt.state, kind, sessionId)
  // Older cards have no workId in state.json. Their exact SQLite wait can
  // still identify the owner. Older standalone cards belong to the chat.
  if (work) {
    for (const [index, previous] of cards.entries()) {
      if (previous.workId !== undefined) continue
      const wait = rt.existingCoordDb?.()?.findUserQuestionWaitsByCard?.({
        cardKind: kind, cardId: previous.id, exactCardOnly: true,
      })?.[0]
      const workId = wait?.workId ?? (work.kind === 'foreground' ? work.workId : undefined)
      if (workId !== undefined) cards[index] = { ...previous, workId }
    }
    card.workId = work.workId
  }
  // Retries of one tool invocation keep the same answerable card. A new
  // invocation, even in the same work, cannot withdraw an earlier decision.
  const duplicate = card.callId && cards.find(previous => previous.workId === card.workId
    && (previous.callSessionId ?? sessionId) === sessionId && previous.callId === card.callId
    && (previous.callSeq !== undefined && card.callSeq !== undefined
      ? previous.callSeq === card.callSeq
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
    rt.coordDb.addWait({
      workId: work.workId,
      kind: 'user_question',
      targetId: `${kind}:${card.id}`,
      required: true,
      meta: { cardKind: kind, sessionId, callId: card.callId ?? null, ...details },
    })
  }
  writeCards(rt.state, kind, sessionId, [...cards, card])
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

export function restoreCard(rt, kind, sessionId, card, previousIds) {
  const cards = pendingCards(rt.state, kind, sessionId)
  if (cards.some(item => item.id === card.id)) return
  const position = cards.findLastIndex(item => previousIds.includes(item.id)) + 1
  cards.splice(position, 0, card)
  writeCards(rt.state, kind, sessionId, cards)
}

export function moveCards(state, kind, from, to) {
  const cards = pendingCards(state, kind, from)
  if (!cards.length || from === to) return
  const ids = new Set(cards.map(card => card.id))
  // API handoffs also need the original session for cards that have an
  // action ID but no tool call ID. Keep it through consecutive switches.
  const moved = cards.map(card => (card.callId || card.id) && !card.callSessionId ? { ...card, callSessionId: from } : card)
  writeCards(state, kind, to, [...moved, ...pendingCards(state, kind, to).filter(card => !ids.has(card.id))])
  writeCards(state, kind, from, [])
}
