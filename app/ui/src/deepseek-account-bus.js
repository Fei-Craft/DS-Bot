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
  pending: null,
})

export const isTerminalPhase = phase => TERMINAL.test(phase ?? '')

export function trackAttemptId(set, id) {
  if (typeof id !== 'string' || !id || set.has(id)) return
  if (set.size >= 32) set.delete(set.values().next().value)
  set.add(id)
}

export function beginSignInStart() {
  accountBus.pending = null
  return { seq: ++accountBus.startSeq, epoch: accountBus.epoch, preId: accountBus.state?.view?.attempt?.id ?? null }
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
  if (isTerminal && nextId) trackAttemptId(accountBus.sup, nextId)
  if (prevId && ((isIn && !wasIn) || prevId !== nextId)) trackAttemptId(accountBus.sup, prevId)
  if (meta?.mutation === true || isIn !== wasIn) {
    accountBus.epoch += 1
    accountBus.pending = null
  } else if (
    accountBus.pending
    && (!nextId || nextId !== accountBus.pending || isTerminal || accountBus.sup.has(accountBus.pending))
  ) {
    accountBus.pending = null
  }
  accountBus.state = reply
  for (const listener of accountBus.subs) {
    try { listener(reply, meta) } catch {}
  }
}
