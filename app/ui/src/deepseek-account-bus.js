// Minimal desktop DeepSeek account bus shared between eager deepseek-account.js
// and lazy sign-in surfaces without inflating cold-start JS.

const BUS_KEY = Symbol.for('ds-bot.desktopAccountBus')
const CRED = 'credential-stored'
const TERMINAL = /^(cancelled|failed|expired|succeeded)$/

export const accountBus = (globalThis[BUS_KEY] ??= {
  state: null,
  subs: new Set(),
  opened: new Set(),
  sup: new Set(),
  can: new Set(),
  epoch: 0,
  startSeq: 0,
  winSeq: 0,
  winId: null,
  inflight: new Set(),
  held: null,
  pending: null,
})

export const isTerminalPhase = phase => TERMINAL.test(phase ?? '')
export const hasLiveStart = () => accountBus.inflight.size > 0

export function hasNewerStart(seq) {
  if (accountBus.winSeq > seq) return true
  for (const s of accountBus.inflight) if (s > seq) return true
  return false
}

export function didStartProduce(tok, reply) {
  if (!reply || typeof reply !== 'object' || reply.available === false) return false
  if (reply.superseded === true || reply.view?.status === CRED) return true
  const att = reply.view?.attempt
  return Boolean(att?.id && !(att.id === tok.preId && isTerminalPhase(att.phase)))
}

export function isStartReplaced(tok, reply) {
  return reply?.superseded === true || accountBus.winSeq > tok.seq
}

export function isStartObsolete(tok, reply) {
  const repId = reply?.view?.attempt?.id ?? null
  return isStartReplaced(tok, reply)
    || accountBus.epoch !== tok.epoch
    || hasNewerStart(tok.seq)
    || Boolean(repId && accountBus.sup.has(repId))
}

export function trackAttemptId(set, id) {
  if (typeof id !== 'string' || !id || set.has(id)) return
  if (set.size >= 32) set.delete(set.values().next().value)
  set.add(id)
}

export function beginSignInStart() {
  accountBus.pending = null
  const seq = ++accountBus.startSeq
  accountBus.inflight.add(seq)
  return { seq, epoch: accountBus.epoch, preId: accountBus.state?.view?.attempt?.id ?? null }
}

export function settleSignInStart(tok, produced) {
  accountBus.inflight.delete(tok.seq)
  if (produced) {
    if (tok.seq > accountBus.winSeq) accountBus.winSeq = tok.seq
    if (accountBus.held && accountBus.held.seq <= tok.seq) accountBus.held = null
    return false
  }
  const h = accountBus.held
  if (h && !hasNewerStart(h.seq)) {
    accountBus.held = null
    if (accountBus.epoch === h.epoch) return Boolean(h.run())
  }
  return false
}

export function holdSignInStart(tok, run) {
  accountBus.inflight.delete(tok.seq)
  if (!hasNewerStart(tok.seq)) {
    if (accountBus.epoch === tok.epoch) run()
    return false
  }
  if (accountBus.winSeq > tok.seq || accountBus.epoch !== tok.epoch) return false
  if (!accountBus.held || tok.seq > accountBus.held.seq) {
    accountBus.held = { seq: tok.seq, epoch: tok.epoch, run }
  }
  return true
}

export function suppressAttempt(id) {
  trackAttemptId(accountBus.sup, id)
  if (accountBus.pending === id) accountBus.pending = null
}

export function subscribeDesktopAccountState(listener) {
  if (typeof listener !== 'function') return () => {}
  accountBus.subs.add(listener)
  return () => { accountBus.subs.delete(listener) }
}

export function publishDesktopAccountState(reply, meta = {}) {
  if (!reply || typeof reply !== 'object') return
  const prevView = accountBus.state?.view
  const prevId = prevView?.attempt?.id
  const nextView = reply.view
  const next = nextView?.attempt
  const nextId = next?.id
  const isTerminal = Boolean(next && isTerminalPhase(next.phase))
  const wasIn = prevView?.status === CRED
  const isIn = nextView?.status === CRED
  if (meta?.cancelId) suppressAttempt(meta.cancelId)
  if (meta?.startSeq > accountBus.winSeq) {
    accountBus.winSeq = meta.startSeq
    if (accountBus.held && accountBus.held.seq <= meta.startSeq) accountBus.held = null
  }
  if (isTerminal && nextId) trackAttemptId(accountBus.sup, nextId)
  if (prevId && ((isIn && !wasIn) || prevId !== nextId)) trackAttemptId(accountBus.sup, prevId)
  if (meta?.mutation === true || isIn !== wasIn) {
    accountBus.epoch += 1
    accountBus.pending = null
    accountBus.held = null
    accountBus.winId = null
  } else {
    if (meta?.startSeq && nextId && !isTerminal && !isIn) {
      accountBus.winId = nextId
    } else if (accountBus.winId && (nextId !== accountBus.winId || isTerminal || accountBus.sup.has(accountBus.winId))) {
      accountBus.winId = null
    }
    if (
      accountBus.pending
      && (!nextId || nextId !== accountBus.pending || isTerminal || accountBus.sup.has(accountBus.pending))
    ) {
      accountBus.pending = null
    }
  }
  accountBus.state = reply
  for (const listener of accountBus.subs) {
    try { listener(reply, meta) } catch {}
  }
}
