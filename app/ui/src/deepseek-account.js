// DeepSeek account sign-in bridge for the desktop window's own interface.
// Uses only the host's public `engine-account-*` endpoints and exposes the exact
// `signInEntry` / `canSignIn` / `accountT` contract shared views (`AccountLauncher`,
// `FailureCell`, `ModelChoiceDock`, `DeepSeekSignIn`) expect.
import { language, t } from '../../../ds-bot/src/client/i18n.js'
import { createSource } from '../../../ds-bot/src/client/sources.js'
import {
  accountBus,
  beginSignInStart,
  didStartProduce,
  hasLiveStart,
  hasNewerStart,
  holdSignInStart,
  isStartReplaced,
  isTerminalPhase,
  publishDesktopAccountState,
  settleSignInStart,
  subscribeDesktopAccountState,
  suppressAttempt,
  trackAttemptId,
} from './deepseek-account-bus.js'
import { DesktopDeepSeekSignInModal } from './deepseek-account-modal.js'

export { publishDesktopAccountState, subscribeDesktopAccountState }

const CRED = 'credential-stored'
const ACCOUNT_COPY = {
  signOut: () => t('Sign out'),
  signOutDescription: () => t('Sign out of your DeepSeek account?'),
  signOutRunningDescription: () => t('Some Bots are still working. Signing out will stop them.'),
  signOutUnknownDescription: () => t('Signing out may stop running work.'),
}

const accountPayload = () => ({ locale: language(), timezoneOffsetSeconds: -new Date().getTimezoneOffset() * 60 })
const defaultLoadOpen = () => import('./deepseek-account-open.js')

export function createDesktopAccountBridge({ call, after, work, refreshModels, loadOpen = defaultLoadOpen }) {
  const bridgeId = Symbol()
  const safeLoad = () => Promise.resolve().then(loadOpen).catch(() => null)
  const syncModels = () => { void Promise.resolve(refreshModels?.()).catch(() => {}) }
  const account = createSource({ available: null, view: null })
  const theme = createSource({ dark: typeof document !== 'undefined' && document.body?.hasAttribute?.('data-ds-dark-theme') === true })
  const slots = {}
  let rev = 0
  const snap = () => account.getSnapshot()
  const bump = () => { rev += 1; slots.s = null }
  const markCancel = id => { suppressAttempt(id); trackAttemptId(accountBus.can, id) }

  const runFetch = (slot, details, onReply) => {
    if (slots[slot]) return slots[slot]
    const startedAt = rev
    const startedSeq = accountBus.startSeq
    const pending = Promise.resolve(call('engine-account-state', { details, ...accountPayload() }))
      .then(r => (startedAt === rev && (startedSeq === accountBus.startSeq || !hasLiveStart() || r?.view?.status === CRED) ? onReply(r) : snap()))
      .catch(snap)
      .finally(() => { if (slots[slot] === pending) slots[slot] = null })
    return (slots[slot] = pending)
  }

  const applyReply = (reply, { broadcast = true, skipDetails = false, mutation = false, cancelId, startSeq } = {}) => {
    if (!reply || typeof reply !== 'object') return snap()
    const next = { available: reply.available !== false, view: reply.view ?? null }
    const prev = snap()
    const changed = prev.available !== next.available || JSON.stringify(prev.view) !== JSON.stringify(next.view)
    const becameIn = prev.view?.status !== CRED && next.view?.status === CRED
    if (changed) account.set(next)
    if (broadcast && (changed || mutation || cancelId || startSeq || !accountBus.state)) {
      publishDesktopAccountState(reply, { source: bridgeId, mutation, cancelId, startSeq })
    }
    if (becameIn) {
      syncModels()
      if (!skipDetails && !next.view?.profile && !next.view?.balance) {
        void runFetch('d', true, r => applyReply(r, { skipDetails: true }))
      }
    }
    return next
  }

  const refresh = () => runFetch('s', false, applyReply)

  const subscribeExternal = () => subscribeDesktopAccountState((reply, meta) => {
    if (meta?.source === bridgeId) return
    bump()
    applyReply(reply, { broadcast: false })
  })

  const startSignIn = async ({ isIntentValid, onPromote } = {}) => {
    const tok = beginSignInStart()
    bump()
    const origin = typeof window !== 'undefined' && /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(window.location?.origin ?? '') ? window.location.origin : undefined
    let reply
    try {
      reply = await call('engine-account-signin', { ...(origin && { callbackOrigin: origin }), loginSource: 'desktop', ...accountPayload() })
    } catch (error) {
      settleSignInStart(tok, false)
      throw error
    }
    const cancelOrphan = (att, id) => {
      if (id && reply.view?.status !== CRED && !isTerminalPhase(att.phase) && !accountBus.can.has(id)) {
        markCancel(id)
        void Promise.resolve(call('engine-account-cancel', { attemptId: id })).then((res) => {
          const cur = accountBus.state?.view?.attempt
          const rId = res?.view?.attempt?.id
          if (cur?.id === id && !isTerminalPhase(cur.phase) && accountBus.epoch === tok.epoch && (!rId || rId === id)) {
            bump()
            applyReply(res, { cancelId: id })
          }
        }).catch(() => {})
      }
    }
    const finish = (promoted = false) => {
      const att = reply?.view?.attempt
      const id = att?.id
      const produced = didStartProduce(tok, reply)
      const replacedOnBus = isStartReplaced(tok, reply)
      if (isIntentValid && !isIntentValid()) {
        const didPromote = settleSignInStart(tok, false)
        const liveCurId = accountBus.state?.view?.attempt?.id
        const liveReplaced = isStartReplaced(tok, reply)
        if (!liveReplaced && !hasNewerStart(tok.seq) && !didPromote && !hasLiveStart() && (!id || id !== accountBus.winId)) {
          cancelOrphan(att, id)
        } else if (id && id !== liveCurId && liveReplaced) {
          suppressAttempt(id)
        }
        return true
      }
      if (!produced) {
        const didPromote = settleSignInStart(tok, false)
        if (!didPromote && !hasLiveStart() && !replacedOnBus && accountBus.epoch === tok.epoch) {
          bump()
          applyReply(reply)
        }
        return didPromote || replacedOnBus
      }
      if (replacedOnBus || accountBus.epoch !== tok.epoch || (id && accountBus.sup.has(id))) {
        settleSignInStart(tok, false)
        if (replacedOnBus) {
          const liveCurId = accountBus.state?.view?.attempt?.id
          if (id && id !== liveCurId) suppressAttempt(id)
          bump()
          void refresh()
        }
        return true
      }
      if (!promoted && hasNewerStart(tok.seq)) {
        holdSignInStart(tok, () => {
          if (!finish(true)) {
            onPromote?.(reply)
            return true
          }
          return false
        })
        return true
      }
      settleSignInStart(tok, true)
      bump()
      applyReply(reply, { startSeq: tok.seq })
      return false
    }
    return finish(false) ? { ...reply, stale: true } : reply
  }

  const runMutation = async (endpoint, payload, startEpoch, targetId, applyMeta) => {
    const [reply, ops] = await Promise.all([call(endpoint, payload), safeLoad()])
    if (ops) return ops.reconcileMut(startEpoch, targetId, reply, applyReply, refresh, bump, applyMeta)
    bump()
    if (accountBus.epoch === startEpoch && !accountBus.state?.view?.attempt?.id) applyReply(reply, applyMeta)
    else await refresh()
    return reply
  }

  const cancelSignIn = (attemptId) => {
    markCancel(attemptId)
    return runMutation('engine-account-cancel', { attemptId }, accountBus.epoch, attemptId, { cancelId: attemptId })
  }

  const signOut = async () => {
    const reply = await runMutation('engine-account-signout', accountPayload(), ++accountBus.epoch, undefined, { mutation: true })
    syncModels()
    return typeof after === 'function' ? after(Promise.resolve(reply)) : reply
  }

  const hasRunningAccountTasks = async () => ['bots', 'rooms', 'agents', 'turns'].some(k => Object.keys(work?.getSnapshot?.()?.[k] ?? {}).length > 0)

  // Keep one stable entry reference so `useMemo(() => entry.inject(), [entry])` in shared
  // views (`AccountLauncher`, `FailureCell`) never re-subscribes on unrelated re-renders.
  const ops = { hooks: { account, theme }, refresh, startSignIn, cancelSignIn, signOut, hasRunningAccountTasks }
  const entry = { component: DesktopDeepSeekSignInModal, inject: () => ops }

  return {
    account,
    refresh,
    signInEntry: () => (snap().available === false ? null : entry),
    canSignIn: () => snap().available !== false,
    accountT: () => key => ACCOUNT_COPY[key]?.() ?? key,
    subscribeExternal,
  }
}
