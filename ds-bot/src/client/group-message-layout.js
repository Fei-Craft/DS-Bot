import { syncHostAncestors } from './chat-room.js'
import { t } from './i18n.js'

const CHAIN_BREAK_SEL = '.bt-group-msg, .bt-umsg, .bt-urow, [data-bt-flow-kind=user], [data-bt-flow-kind=command-input], .bt-q-inline, .bt-event, .bt-event-group, .bt-time-sep, .bt-new-sep, .bt-part-line, .bt-btw-card, .bt-learn-card'

export function syncGroupChains(flow) {
  const items = [...flow.querySelectorAll(CHAIN_BREAK_SEL)].filter(el => !el.closest('.bt-event-group-list'))
  for (let i = 0; i < items.length; i += 1) {
    const curr = items[i]
    if (!curr.classList.contains('bt-group-msg')) continue
    const prev = items[i - 1]
    const next = items[i + 1]
    const botId = curr.dataset.botId
    const chainPrev = Boolean(botId && prev?.classList.contains('bt-group-msg') && prev.dataset.botId === botId)
    const chainNext = Boolean(botId && next?.classList.contains('bt-group-msg') && next.dataset.botId === botId)
    if (chainPrev) curr.dataset.chainPrev = ''; else delete curr.dataset.chainPrev
    if (chainNext) curr.dataset.chainNext = ''; else delete curr.dataset.chainNext
    // Only stamp host ancestors when the turn wrapper is missing `data-bt-group-key`
    // (avoid O(M^2) full-scroller queries across every existing message on each append).
    let turn = curr.closest('[data-bt-group-key]')
    if (!turn) {
      syncHostAncestors(curr)
      turn = curr.closest('[data-bt-group-key]')
    }
    if (turn) {
      if (chainPrev) turn.dataset.btChainPrev = ''; else delete turn.dataset.btChainPrev
      if (chainNext) turn.dataset.btChainNext = ''; else delete turn.dataset.btChainNext
    }
  }
}

// The host's checks on a final reply, as lines under it. A marker only tells the
// reader; it never asks the Bot to do anything again.
export function claimLines(claims) {
  if (claims === undefined || claims === null) return []
  const lines = []
  if (claims.inProgress === true) {
    lines.push({
      kind: 'inProgress',
      text: t('No background work detected'),
      detail: t('DS Bot has no recorded tool call or active background task for this reply.'),
    })
  }
  for (const path of claims.missingFiles ?? []) lines.push({ kind: 'file', text: t('File not found: {path}', { path }) })
  return lines
}
