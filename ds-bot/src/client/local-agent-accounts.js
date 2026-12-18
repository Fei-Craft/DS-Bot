// Accounts on the Local agents page: each CLI's Global login and its named
// accounts, plus the official sign-in the CLI itself runs. The host starts the
// CLI's own login flow and hands back a cleaned challenge (link, code, expiry);
// no token or raw callback ever reaches this page.
import { createElement as h, useEffect, useRef, useState } from 'react'
import { AgentLogo, shortVersion } from './agent-cards.js'
import { ChevronDownIcon, ChevronUpIcon, CopyIcon, DotsIcon, DuplicateIcon, PencilIcon, RefreshIcon, ResetIcon, TrashIcon } from './icons.js'
import { Switch } from './ui/controls.js'
import { PopoverMenu, useAnchoredMenu } from './ui/popover.js'
import { call } from './api.js'
import { t } from './i18n.js'

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]'])

// The host already checks the link; a second check here keeps a bad value from becoming an href.
export function safeAuthUrl(value) {
  try {
    const url = new URL(String(value))
    if (url.username !== '' || url.password !== '') return null
    if (url.protocol === 'https:') return url.href
    if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return url.href
  } catch {}
  return null
}

const norm = value => String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-')
const SIGNED_IN = new Set(['signed-in', 'logged-in', 'ready'])
const SIGNED_OUT = new Set(['signed-out', 'not-signed-in', 'logged-out', 'needs-login', 'unauthenticated'])
const SIGNING_IN = new Set(['pending', 'signing-in', 'starting', 'waiting'])

// true, false, 'pending' or null (unknown). Unknown stays unknown, never "not signed in".
export function signedInOf(value) {
  if (value === true || value === false) return value
  const key = norm(value)
  if (SIGNED_IN.has(key)) return true
  if (SIGNED_OUT.has(key)) return false
  if (SIGNING_IN.has(key)) return 'pending'
  return null
}

export const routeOfAccount = account => account?.route
  ?? (account?.profileId ? `${account.baseRoute}@${account.profileId}` : account?.baseRoute)

const richOf = (accountsView) => {
  const list = Array.isArray(accountsView) ? accountsView : (accountsView?.accounts ?? [])
  const byRoute = new Map()
  for (const account of list) {
    const route = routeOfAccount(account)
    if (typeof route === 'string' && route !== '') byRoute.set(route, account)
  }
  return byRoute
}

const hasLogin = rich => Array.isArray(rich?.capabilities?.loginFlows) && rich.capabilities.loginFlows.length > 0

export function tightestQuotaSummary(quota) {
  if (quota?.status !== 'ok' || !Array.isArray(quota.groups)) return null
  let best = null
  for (const group of quota.groups) {
    for (const win of group?.windows ?? []) {
      if (win?.disabled === true) continue
      if (typeof win?.remainingFraction !== 'number' || !Number.isFinite(win.remainingFraction)) continue
      if (best === null || win.remainingFraction < best.remainingFraction) {
        best = {
          window: win.window ?? '',
          label: win.label ?? null,
          remainingFraction: win.remainingFraction,
          pct: Math.round(win.remainingFraction * 100),
          tone: win.remainingFraction === 0 ? 'danger' : win.remainingFraction <= 0.2 ? 'warn' : 'ok',
          stale: quota.stale === true,
        }
      }
    }
  }
  return best
}

function shortWindowLabel(summary) {
  if (!summary) return ''
  if (summary.label === 'Monthly spend') return t('Monthly spend')
  if (summary.label) return summary.label
  if (summary.window === '5h') return t('5h')
  if (summary.window === 'weekly') return t('Weekly')
  if (summary.window === 'monthly') return t('Monthly')
  return summary.window
}

// The legacy `local-agents` view says what is installed and which profiles exist; the
// `local-agent-accounts` view adds sign-in state, plan, folders and use counts. Without the
// rich view the page still shows the legacy rows with the copy-command sign-in.
export function accountGroups(view, accountsView) {
  const rich = richOf(accountsView)
  const profiles = view?.profiles ?? []
  const groups = []
  const seen = new Set()
  const named = (profile, agentName) => {
    const extra = rich.get(profile.route)
    const enabled = profile.enabled !== undefined ? profile.enabled !== false : extra?.enabled !== false
    const autoFailover = profile.autoFailover !== undefined ? profile.autoFailover !== false : extra?.autoFailover !== false
    return {
      route: profile.route,
      baseRoute: profile.baseRoute,
      isGlobal: false,
      title: profile.name,
      alias: null,
      name: agentName,
      version: profile.version,
      path: profile.path ?? null,
      configDir: extra?.configDir ?? profile.configDir ?? null,
      customConfigDir: extra?.customConfigDir ?? profile.customConfigDir ?? null,
      defaultConfigDir: extra?.defaultConfigDir ?? profile.defaultConfigDir ?? null,
      env: extra?.env ?? profile.env ?? {},
      label: extra?.accountLabel ?? profile.accountLabel ?? null,
      plan: extra?.plan ?? profile.plan ?? null,
      signIn: profile.signIn,
      signedIn: signedInOf(extra?.loginState ?? profile.signedIn),
      available: profile.available !== false,
      enabled,
      autoFailover,
      cooldown: profile.cooldown !== undefined ? profile.cooldown : (extra?.cooldown ?? null),
      canLogin: hasLogin(extra),
      canLogout: extra?.capabilities?.logout === true,
      refs: extra?.refs ?? null,
      profile,
    }
  }
  const summarizeGroup = (group) => {
    const enabledAccounts = group.accounts.filter(a => a.enabled !== false)
    const signedInCount = enabledAccounts.filter(a => a.signedIn === true).length
    const failoverPoolCount = enabledAccounts.filter(a => a.autoFailover !== false && a.signedIn === true).length
    return {
      ...group,
      multiAccount: group.canAdd || group.accounts.length > 1,
      enabledCount: enabledAccounts.length,
      signedInCount,
      failoverReady: failoverPoolCount >= 2,
    }
  }
  for (const agent of view?.detected ?? []) {
    seen.add(agent.route)
    const extra = rich.get(agent.route)
    // The rich view says whether this CLI can take named accounts right now (a Grok that is too
    // old cannot); the legacy flag decides only when the host sent no rich view.
    const allowsNamed = extra?.capabilities?.namedAccounts
    const alias = agent.alias !== undefined ? agent.alias : (extra?.alias ?? null)
    const enabled = agent.enabled !== undefined ? agent.enabled !== false : extra?.enabled !== false
    const autoFailover = agent.autoFailover !== undefined ? agent.autoFailover !== false : extra?.autoFailover !== false
    const canAdd = typeof allowsNamed === 'boolean' ? allowsNamed : agent.supportsProfiles === true
    groups.push(summarizeGroup({
      agent,
      installed: true,
      canAdd,
      canLogin: hasLogin(extra),
      accounts: [
        {
          route: agent.route,
          baseRoute: agent.route,
          isGlobal: true,
          title: alias || agent.name,
          alias,
          name: agent.name,
          version: agent.version,
          path: agent.path,
          configDir: extra?.configDir ?? agent.defaultConfigDir ?? null,
          customConfigDir: null,
          defaultConfigDir: extra?.defaultConfigDir ?? agent.defaultConfigDir ?? null,
          env: {},
          label: extra?.accountLabel ?? agent.accountLabel ?? null,
          plan: extra?.plan ?? agent.plan ?? null,
          signIn: agent.signIn,
          signInCheckable: agent.signInCheckable,
          signedIn: signedInOf(extra?.loginState ?? agent.signedIn),
          available: true,
          enabled,
          autoFailover,
          cooldown: agent.cooldown !== undefined ? agent.cooldown : (extra?.cooldown ?? null),
          canLogin: hasLogin(extra),
          canLogout: extra?.capabilities?.logout === true,
          refs: extra?.refs ?? null,
        },
        ...profiles.filter(profile => profile.baseRoute === agent.route).map(profile => named(profile, agent.name)),
      ],
    }))
  }
  // A profile whose CLI is no longer installed still has to stay editable and removable.
  for (const profile of profiles) {
    if (seen.has(profile.baseRoute)) continue
    seen.add(profile.baseRoute)
    const name = String(profile.displayName ?? profile.name).replace(/\s*\([^)]*\)\s*$/u, '')
    groups.push(summarizeGroup({
      agent: { route: profile.baseRoute, name, supportsProfiles: false },
      installed: false,
      canAdd: false,
      canLogin: false,
      accounts: profiles.filter(item => item.baseRoute === profile.baseRoute).map(item => named(item, name)),
    }))
  }
  return groups
}

export function useCopySignIn(command) {
  const [note, setNote] = useState(null)
  const copy = () => {
    const done = copied => setNote({ copied, command })
    try {
      const writing = navigator.clipboard?.writeText(command)
      if (writing === undefined) { done(false); return }
      void Promise.resolve(writing).then(() => done(true), () => done(false))
    } catch {
      done(false)
    }
  }
  const message = note === null ? null : h('span', {
    className: note.copied ? 'bt-note bt-la-note' : 'bt-note bt-la-note bt-danger',
    role: note.copied ? 'status' : 'alert',
  }, note.copied
    ? t('Sign-in command copied. Run it in a terminal: {command}', { command: note.command })
    : t('Could not copy the sign-in command. Run this in a terminal: {command}', { command: note.command }))
  return { copy, message }
}

const STAGE = {
  done: ['complete', 'completed', 'done', 'success', 'signed-in'],
  failed: ['failed', 'error'],
  cancelled: ['cancelled', 'canceled'],
  expired: ['expired', 'timeout', 'timed-out'],
  waiting: ['waiting', 'pending'],
}
// `starting`, `waiting` and `submitting` are the only states of a sign-in that is still going on.
// `idle` (the host holds no run) and anything the page does not know are ended, never "waiting".
const stageOf = (challenge) => {
  if (challenge === null) return 'starting'
  const key = norm(challenge.state)
  if (key === 'starting' || key === 'submitting' || key === 'idle') return key
  for (const stage of ['done', 'failed', 'cancelled', 'expired', 'waiting']) if (STAGE[stage].includes(key)) return stage
  return 'unknown'
}
const RUNNING = new Set(['starting', 'waiting', 'submitting'])

const expiryOf = (challenge) => {
  const value = challenge?.expiresAt
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string') {
    const parsed = Date.parse(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return null
}
const clock = (ms) => {
  const total = Math.max(0, Math.ceil(ms / 1000))
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, '0')}`
}

const hintOf = (challenge) => {
  if (challenge?.acceptsCode === true) return t('Open the page, sign in, then paste the code here.')
  switch (norm(challenge?.flow)) {
    case 'device': return t('Open the page and enter the code.')
    default: return t('Finish signing in in your browser.')
  }
}

// The CLI's own sign-in, shown under the account's row. The host owns the process: closing the
// panel waits for the host to confirm the stop, so nothing is left running in the background.
function LoginPanel({ account, replacing = false, onClose, onDone }) {
  const [challenge, setChallenge] = useState(null)
  const [error, setError] = useState('')
  const [cancelError, setCancelError] = useState('')
  const [cancelling, setCancelling] = useState(false)
  const [code, setCode] = useState('')
  const [submitting, setSubmitting] = useState(false)
  const [now, setNow] = useState(() => Date.now())
  // The status reads kept failing. The sign-in itself may still be running, so `active` stays
  // set and closing the panel still asks the host to stop it.
  const [lost, setLost] = useState(false)
  // `attempt` numbers each sign-in run; an answer that belongs to an earlier run is dropped.
  const live = useRef({ active: false, closed: false, attempt: 0, polling: false, misses: 0, cancelling: false, stopping: undefined })
  const panel = useRef(null)
  const route = account.route
  const stage = stageOf(challenge)
  const expiresAt = expiryOf(challenge)
  const timedOut = stage === 'waiting' && expiresAt !== null && expiresAt <= now
  const shown = timedOut ? 'expired' : stage
  const waiting = !lost && RUNNING.has(shown)

  const adopt = (next, attempt) => {
    if (live.current.closed || attempt !== live.current.attempt || next === null || typeof next !== 'object') return
    const nextStage = stageOf(next)
    // An unknown state may still be a live run, so closing asks the host to stop it.
    live.current.active = RUNNING.has(nextStage) || nextStage === 'unknown'
    live.current.misses = 0
    setLost(false)
    setChallenge(next)
    if (nextStage === 'done') onDone()
  }
  // Resolves true once the host has confirmed the stop (or there was nothing to stop).
  // One cancel at a time: a second ask joins the one already on its way.
  const cancelHost = () => {
    if (!live.current.active) return Promise.resolve(true)
    if (live.current.stopping === undefined) {
      live.current.stopping = call('local-agent-login-cancel', { route }).then(
        () => { live.current.active = false; live.current.stopping = undefined; return true },
        () => { live.current.stopping = undefined; return false },
      )
    }
    return live.current.stopping
  }
  const begin = () => {
    const attempt = ++live.current.attempt
    setError('')
    setCancelError('')
    // A run that is still going stops before the next one starts; if it cannot be stopped, no
    // new one starts.
    void cancelHost().then((stopped) => {
      if (live.current.closed || attempt !== live.current.attempt) return undefined
      if (!stopped) { setCancelError(t('Could not cancel sign-in. Try again.')); return undefined }
      setCode('')
      setChallenge(null)
      setLost(false)
      setSubmitting(false)
      live.current.misses = 0
      live.current.polling = false
      live.current.active = true
      return call('local-agent-login-begin', { route }).then(
        next => adopt(next, attempt),
        (failure) => {
          if (live.current.closed || attempt !== live.current.attempt) return
          live.current.active = false
          setError(failure?.message ?? t('Could not start sign-in.'))
        },
      )
    })
  }
  // Cancel and Esc close the panel only after the host says the sign-in is stopped.
  const cancel = () => {
    if (live.current.cancelling) return
    live.current.cancelling = true
    setCancelling(true)
    setCancelError('')
    void cancelHost().then((stopped) => {
      live.current.cancelling = false
      if (live.current.closed) return
      setCancelling(false)
      if (stopped) onClose()
      else setCancelError(t('Could not cancel sign-in. Try again.'))
    })
  }

  useEffect(() => {
    panel.current?.focus()
    begin()
    return () => { live.current.closed = true; void cancelHost() }
  }, [])
  useEffect(() => {
    if (!waiting) return undefined
    const poll = setInterval(() => {
      if (live.current.polling) return
      const mine = live.current.attempt
      live.current.polling = true
      call('local-agent-login-status', { route }).then(next => adopt(next, mine), () => {
        if (live.current.closed || mine !== live.current.attempt) return
        live.current.misses += 1
        if (live.current.misses >= 3) setLost(true)
      }).finally(() => { if (mine === live.current.attempt) live.current.polling = false })
    }, 2000)
    const tick = setInterval(() => setNow(Date.now()), 1000)
    return () => { clearInterval(poll); clearInterval(tick) }
  }, [waiting])
  useEffect(() => { if (shown === 'expired') void cancelHost() }, [shown])

  const submit = () => {
    const value = code.trim()
    if (value === '' || submitting) return
    const mine = live.current.attempt
    setSubmitting(true)
    setError('')
    call('local-agent-login-submit', { route, code: value }).then(
      (next) => { if (mine === live.current.attempt) setCode(''); adopt(next, mine) },
      (failure) => { if (mine === live.current.attempt && !live.current.closed) setError(failure?.message ?? t('Sign-in failed')) },
    ).finally(() => { if (mine === live.current.attempt && !live.current.closed) setSubmitting(false) })
  }

  const url = challenge?.url === undefined || challenge?.url === null ? null : safeAuthUrl(challenge.url)
  const hint = hintOf(challenge)
  const ended = shown === 'idle' || shown === 'unknown'
  const failure = shown === 'failed' || lost || ended || (error !== '' && challenge === null)
  const retry = failure || shown === 'expired' || shown === 'cancelled'
  const detail = typeof challenge?.error === 'string' ? challenge.error.slice(0, 200) : ''

  let body
  if (retry) {
    body = h('div', { className: 'bt-la-login-line', role: 'alert' }, shown === 'expired' ? t('Sign-in timed out')
      : shown === 'cancelled' ? t('Sign-in was cancelled')
        : lost ? t('Could not check sign-in status.')
          : shown === 'idle' ? t('Sign-in is no longer active.')
            : shown === 'unknown' ? t('Sign-in status is unknown.') : (error || detail || t('Sign-in failed')))
  } else if (shown === 'done') {
    body = h('div', { className: 'bt-la-login-line', role: 'status' }, t('Signed in'))
  } else if (challenge === null) {
    body = h('div', { className: 'bt-la-login-line', role: 'status' }, t('Starting sign-in…'))
  } else {
    body = [
      h('div', { key: 'hint', className: 'bt-la-login-line' }, hint),
      url === null
        ? h('div', { key: 'bad', className: 'bt-error', role: 'alert' }, t('The sign-in link was not recognized.'))
        : h('div', { key: 'link', className: 'bt-la-login-link' },
          h('a', { className: 'bt-soft bt-soft-sm', href: url, target: '_blank', rel: 'noopener noreferrer' }, t('Open sign-in page')),
          h('span', { className: 'bt-la-path', title: url }, url)),
      challenge.userCode
        ? h('div', { key: 'code', className: 'bt-la-login-code' },
          h('span', { className: 'bt-note' }, t('Your code')),
          h('code', { className: 'bt-la-usercode' }, String(challenge.userCode)))
        : null,
      challenge.acceptsCode === true
        ? h('div', { key: 'paste', className: 'bt-la-login-paste' },
          h('input', {
            className: 'bt-input bt-la-code-input',
            value: code,
            disabled: submitting,
            placeholder: t('Authorization code'),
            'aria-label': t('Authorization code'),
            spellCheck: false,
            autoComplete: 'off',
            onChange: event => setCode(event.target.value),
            onKeyDown: (event) => { if (event.key === 'Enter') { event.preventDefault(); submit() } },
          }),
          h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: submitting || code.trim() === '', onClick: submit }, t('Submit code')))
        : null,
      error !== '' ? h('div', { key: 'error', className: 'bt-error', role: 'alert' }, error) : null,
      h('div', { key: 'wait', className: 'bt-note', role: 'status' },
        expiresAt === null ? t('Waiting for sign-in…') : `${t('Waiting for sign-in…')} ${t('Expires in {time}', { time: clock(expiresAt - now) })}`),
    ]
  }

  return h('div', {
    ref: panel,
    tabIndex: -1,
    className: 'bt-la-login',
    role: 'group',
    'aria-label': t('Sign in'),
    'aria-busy': cancelling,
    onKeyDown: (event) => { if (event.key === 'Escape') { event.stopPropagation(); cancel() } },
  },
  replacing && !retry && shown !== 'done'
    ? h('div', { className: 'bt-note bt-danger', role: 'status' }, t('Finishing sign-in ends and clears the CLI sessions on this account: Bots, group chats, tasks, Classic and archived sessions.'))
    : null,
  body,
  cancelError !== '' ? h('div', { className: 'bt-error', role: 'alert' }, cancelError) : null,
  h('div', { className: 'bt-set-actions bt-set-form-foot' },
    // Until the host confirms the stop, the only way out is to retry the stop.
    cancelError !== ''
      ? h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: cancelling, onClick: cancel }, t('Try again'))
      : [
        retry ? h('button', { key: 'again', type: 'button', className: 'bt-send bt-soft-sm', disabled: cancelling, onClick: begin }, t('Try again')) : null,
        h('button', { key: 'close', type: 'button', className: 'bt-soft bt-soft-sm', disabled: cancelling, onClick: shown === 'done' ? onClose : cancel }, retry || shown === 'done' ? t('Close') : t('Cancel')),
      ]))
}

const usesOf = (refs) => {
  if (refs === null || refs === undefined) return ''
  return [['Bots', refs.bots], ['Group chats', refs.rooms], ['Classic sessions', refs.classic], ['Archived sessions', refs.archived]]
    .filter(([, count]) => Number(count) > 0)
    .map(([label, count]) => `${t(label)} ${count}`)
    .join(' · ')
}

const compactUsesOf = (refs) => {
  if (refs === null || refs === undefined) return ''
  const parts = []
  if (Number(refs.bots) > 0) parts.push(`${t('Bots')} ${refs.bots}`)
  if (Number(refs.rooms) > 0) parts.push(`${t('Group chats')} ${refs.rooms}`)
  return parts.join(' · ')
}

export function uniquePaths(list) {
  const seen = new Set()
  const out = []
  for (const raw of list) {
    const value = typeof raw === 'string' ? raw.trim() : ''
    if (value !== '' && !seen.has(value)) {
      seen.add(value)
      out.push(value)
    }
  }
  return out
}

function AccountMoreMenuTrigger({ items, disabled }) {
  const menu = useAnchoredMenu(188, 'right')
  return h('span', { className: 'bt-la-more-wrap' },
    h('button', {
      ref: menu.button,
      type: 'button',
      className: 'bt-icon-btn bt-la-more-btn',
      disabled,
      'aria-label': t('More actions'),
      'aria-haspopup': 'menu',
      'aria-expanded': menu.isOpen,
      onClick: (event) => {
        event.stopPropagation()
        if (menu.isOpen) menu.close()
        else menu.open()
      },
    }, h(DotsIcon)),
    h(PopoverMenu, {
      menuRef: menu.menu,
      place: menu.shownPlace,
      leaving: menu.leaving,
      label: t('Account actions'),
    }, items.map(item => h('button', {
      key: item.key,
      type: 'button',
      role: 'menuitem',
      onClick: (event) => {
        event.stopPropagation()
        menu.close()
        item.action()
        if (item.restoreFocus !== false) menu.button.current?.focus?.()
      },
    }, h(item.icon), h('span', { className: 'bt-menu-label' }, item.label)))))
}

function AccountMoreMenu({ account, disabled, onEditGlobal, onDuplicate, onMoveUp, onMoveDown, onClearCooldown, onCopyPath }) {
  const items = []
  if (onEditGlobal) items.push({ key: 'edit', label: t('Edit'), icon: PencilIcon, action: onEditGlobal, restoreFocus: false })
  if (onDuplicate) items.push({ key: 'dup', label: t('Duplicate'), icon: DuplicateIcon, action: onDuplicate, restoreFocus: false })
  if (onMoveUp) items.push({ key: 'up', label: t('Move up'), icon: ChevronUpIcon, action: onMoveUp })
  if (onMoveDown) items.push({ key: 'down', label: t('Move down'), icon: ChevronDownIcon, action: onMoveDown })
  if (onClearCooldown && account.cooldown?.coolingDown === true && account.cooldown?.source !== 'quota-probe') {
    items.push({ key: 'reset-cd', label: t('Reset cooldown'), icon: ResetIcon, action: onClearCooldown })
  }
  if (onCopyPath && account.configDir) {
    items.push({ key: 'copy-path', label: t('Copy config folder'), icon: CopyIcon, action: onCopyPath })
  }
  if (items.length === 0) return null
  return h(AccountMoreMenuTrigger, { items, disabled })
}

// One account's row: who it is, whether it is signed in, and what can be done with it.
// A CLI with no guided sign-in keeps the copy-command button.
export function AccountRow({
  account,
  grouped = false,
  readOnly = false,
  quota = null,
  refreshing = false,
  autoOpenLogin = false,
  onAutoLoginConsumed,
  quotaAction = null,
  addAction = null,
  armedRemove = false,
  referencesLoading = false,
  referencesUnknown = false,
  armedLogout = false,
  onEdit,
  onRemove,
  onLogout,
  onToggleEnabled,
  onRefreshAccount,
  onClearCooldown,
  onDuplicate,
  onMoveUp,
  onMoveDown,
  onBlurRemove,
  onChanged,
  onLoginOpenChange,
}) {
  const [open, setOpen] = useState(false)
  const [copiedPath, setCopiedPath] = useState(false)
  // Focus goes back to the Sign in button when the panel closes.
  const signButton = useRef(null)
  const wasOpen = useRef(false)
  const onLoginOpenRef = useRef(onLoginOpenChange)
  onLoginOpenRef.current = onLoginOpenChange
  const named = account.profile !== undefined
  const present = account.available !== false
  const enabled = account.enabled !== false
  const guided = present && account.canLogin === true
  const effectiveOpen = open && !readOnly

  useEffect(() => {
    if (autoOpenLogin && guided && !readOnly && !open) {
      setOpen(true)
      onAutoLoginConsumed?.()
    }
  }, [autoOpenLogin, guided, readOnly, open])

  useEffect(() => {
    if (wasOpen.current && !effectiveOpen && !readOnly) signButton.current?.focus()
    if (wasOpen.current !== effectiveOpen) onLoginOpenRef.current?.(effectiveOpen)
    wasOpen.current = effectiveOpen
  }, [effectiveOpen, readOnly])
  useEffect(() => () => { if (wasOpen.current) onLoginOpenRef.current?.(false) }, [])

  const { copy, message } = useCopySignIn(account.signIn)
  const copyConfigDir = account.configDir ? () => {
    try {
      void Promise.resolve(navigator.clipboard?.writeText(account.configDir)).then(() => {
        setCopiedPath(true)
        setTimeout(() => setCopiedPath(false), 1800)
      }, () => {})
    } catch {}
  } : null

  const version = grouped ? '' : shortVersion(account.version)
  const canCopy = present && !guided && Boolean(account.signIn) && account.signedIn !== true
  // A CLI with no sign-in check cannot answer, so say unknown instead of leaving the
  // row looking signed out (#2648). A check that answered null still means signed out.
  const status = !present ? t('Not installed')
    : !enabled ? t('Disabled')
      : account.signedIn === true ? t('Signed in')
        : account.signedIn === false ? t('Not signed in')
          : account.signedIn === 'pending' ? t('Signing in…')
            : account.signInCheckable === false ? t('Sign-in unknown') : null
  const signLabel = account.signedIn === true ? t('Sign in again') : t('Sign in')
  const uses = usesOf(account.refs)
  const compactUses = compactUsesOf(account.refs)
  const envCount = account.env && typeof account.env === 'object' ? Object.keys(account.env).length : 0
  const cliTag = !grouped && named && account.name && account.title !== account.name ? account.name : null
  const failoverNote = account.autoFailover === false ? t('Failover off') : null
  const envNote = envCount > 0 ? t('{count} env', { count: envCount }) : null
  const person = [cliTag, account.label, account.plan, compactUses, envNote, failoverNote].filter(Boolean).join(' · ')
  const busy = readOnly || open
  const displayTitle = grouped && account.isGlobal
    ? (account.alias || t('Default'))
    : account.title
  const showDefaultBadge = grouped && account.isGlobal && Boolean(account.alias)
  const cooldown = account.cooldown?.coolingDown === true ? account.cooldown : null
  const quotaSummary = enabled ? tightestQuotaSummary(quota ?? account.quota) : null
  const rowClasses = ['bt-set-row', 'bt-la-row', grouped ? 'bt-la-grouped-row' : '', !enabled ? 'bt-la-row-disabled' : ''].filter(Boolean).join(' ')

  const row = h('div', { key: 'row', className: rowClasses, 'data-disabled': !enabled ? 'true' : undefined },
    !grouped ? h(AgentLogo, { route: account.route, name: account.name, size: 32, className: 'bt-cli-logo bt-la-logo' }) : null,
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, displayTitle),
        showDefaultBadge ? h('span', { className: 'bt-la-tag' }, t('Default')) : null,
        version ? h('span', { className: 'bt-la-ver', title: version }, version) : null,
        quotaSummary !== null
          ? h('span', {
            className: 'bt-la-chip',
            'data-tone': quotaSummary.tone,
            title: t('Remaining quota'),
          }, `${shortWindowLabel(quotaSummary)} ${quotaSummary.pct}%`.trim())
          : null,
        cooldown !== null
          ? h('span', { className: 'bt-la-chip bt-la-chip-cd', 'data-tone': 'warn' },
            t('Cooldown {time}', { time: cooldown.remainingLabel ?? '' }).trim(),
            onClearCooldown && !readOnly
              ? h('button', {
                type: 'button',
                className: 'bt-la-chip-act',
                disabled: busy,
                onClick: (event) => { event.stopPropagation(); onClearCooldown() },
              }, t('Reset'))
              : null)
          : null),
      person !== '' ? h('span', { className: 'bt-la-sub' }, person) : null,
      copiedPath ? h('span', { className: 'bt-note bt-la-note', role: 'status' }, t('Config folder copied')) : null,
      armedRemove && uses !== '' ? h('span', { className: 'bt-note bt-la-note bt-danger', role: 'alert' }, t('Still used by {uses}. They will need another account.', { uses })) : null,
      armedRemove && uses === '' && referencesLoading ? h('span', { className: 'bt-note bt-la-note', role: 'status' }, t('Checking account usage…')) : null,
      armedRemove && uses === '' && !referencesLoading && referencesUnknown ? h('span', { className: 'bt-note bt-la-note bt-danger', role: 'alert' }, t('Account usage could not be checked. Bots using it will need another account.')) : null,
      armedLogout && account.profile === undefined ? h('span', { className: 'bt-note bt-la-note bt-danger', role: 'alert' }, t('This also signs {agent} out in your terminal.', { agent: account.name })) : null,
      message),
    status !== null || guided || canCopy || named || onEdit || onToggleEnabled || onRefreshAccount || quotaAction !== null || addAction !== null ? h('div', { className: 'bt-set-control bt-la-actions' },
      status !== null ? h('span', { className: 'bt-la-state', 'data-state': String(present && enabled ? account.signedIn : false) },
        h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), status) : null,
      guided && enabled ? h('button', { ref: signButton, type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: () => { if (!busy) setOpen(true) } }, signLabel) : null,
      canCopy && enabled ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', title: t('Copies the sign-in command'), onClick: copy }, t('Sign in')) : null,
      guided && account.canLogout && account.signedIn === true ? h('button', {
        type: 'button',
        className: armedLogout ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm',
        disabled: busy,
        onClick: onLogout,
        onBlur: onBlurRemove,
      }, armedLogout ? t('Sign out?') : t('Sign out')) : null,
      addAction,
      quotaAction,
      onRefreshAccount && present && enabled ? h('button', {
        type: 'button',
        className: 'bt-icon-btn bt-la-refresh-btn',
        disabled: busy || refreshing,
        'data-spinning': refreshing ? 'true' : undefined,
        title: t('Refresh account'),
        'aria-label': t('Refresh account'),
        onClick: (event) => { event.stopPropagation(); onRefreshAccount() },
      }, h(RefreshIcon)) : null,
      named && onEdit ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onEdit }, t('Edit')) : null,
      named ? h('button', {
        type: 'button',
        disabled: busy,
        'aria-disabled': !busy && armedRemove && referencesLoading ? 'true' : undefined,
        className: armedRemove ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
        'aria-label': armedRemove ? t('Click again to remove') : t('Remove'),
        onClick: (event) => {
          if (armedRemove && referencesLoading) {
            event?.preventDefault?.()
            return
          }
          onRemove?.(event)
        },
        onBlur: onBlurRemove,
      }, armedRemove ? t('Remove?') : h(TrashIcon)) : null,
      h(AccountMoreMenu, {
        account,
        disabled: busy,
        onEditGlobal: !named ? onEdit : undefined,
        onDuplicate,
        onMoveUp,
        onMoveDown,
        onClearCooldown,
        onCopyPath: copyConfigDir,
      }),
      onToggleEnabled && present ? h(Switch, {
        on: enabled,
        label: enabled ? t('Disable account') : t('Enable account'),
        disabled: busy,
        onChange: next => onToggleEnabled(next),
      }) : null) : null)
  if (!open || readOnly) return row
  const close = () => setOpen(false)
  return [
    row,
    h(LoginPanel, { key: 'login', account, replacing: account.signedIn === true, onClose: close, onDone: () => { close(); onChanged?.() } }),
  ]
}
