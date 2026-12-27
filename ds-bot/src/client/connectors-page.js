import { ExtensionDetail } from './extension-detail.js'
// Settings → Connectors. The catalog is a two-column grid of apps grouped by
// category, with category chips on top and the connected count at the right; the input
// over the page finds an app by name. A tile connects in place when nothing more is needed, and shows the
// sign-in it started; anything that needs a form or a choice opens the app's own
// view, which reuses the rows in connectors.js. Connected apps and the mailbox
// accounts have their own view.
import { Fragment, createElement as h, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { cancelSignInEpoch, cliSetupText, ConnectorMark, ConnectorRow, MailAccount, MailCatalogRow, MailPending, MailRules, AddMenu, openSignIn, SignInPanel, useAutoOpenCliSignIn } from './connectors.js'
import { isLocalAgentBot } from './bot-connectors.js'
import { BotAvatar } from './mark.js'
import { Switch } from './ui/controls.js'
import { useMorph } from './motion.js'
import { reserveWindow } from './open-window.js'
import { ChevronLeftIcon, ChevronRightIcon, CheckIcon, PlusIcon } from './icons.js'
import { hostText, t } from './i18n.js'

const ROUTE_STATE_TTL_MS = 5_000

function peekRouteState(routeStateRef, route) {
  const nav = routeStateRef?.current?.nav
  if (!nav) return null
  if (typeof nav.at === 'number' && Date.now() - nav.at > ROUTE_STATE_TTL_MS) return null
  if (nav.route !== route) return null
  return nav
}

const CATEGORIES = [['dev', 'Developer'], ['docs', 'Docs & files'], ['work', 'Work'], ['design', 'Design'], ['data', 'Data'], ['commerce', 'Commerce'], ['search', 'Search']]
const FEATURED = ['github', 'mail', 'notion', 'linear', 'feishu', 'context7']
const PREVIEW = 6

// The row that just turned ready plays one sweep; rows that load already
// connected stay still.
function useJustConnected(state) {
  const last = useRef(state)
  const [fresh, setFresh] = useState(false)
  useEffect(() => {
    const was = last.current
    last.current = state
    if (state !== 'ready' || was === 'ready') return undefined
    setFresh(true)
    const timer = setTimeout(() => setFresh(false), 1100)
    return () => clearTimeout(timer)
  }, [state])
  return fresh
}

function AppIcon({ app, size = 36 }) {
  return h('span', { className: 'bt-app-icon', style: { width: size, height: size } }, h(ConnectorMark, { connector: app }))
}

function tileStatus(app) {
  if (app.state === 'ready') return app.account ?? null
  if (app.state === 'connecting') {
    if (app.pending) return t('Waiting for sign-in…')
    return cliSetupText(app.cli?.setup) ?? t('Connecting…')
  }
  if ((app.state === 'off' || app.state === 'needs-sign-in') && app.auth?.allowlist && !app.auth.client?.id) return t('Remote MCP unavailable')
  if (app.state === 'needs-sign-in') return t('Sign in again')
  if (app.state === 'needs-client') return t('This service needs an app client ID')
  if (app.state === 'error') return t('Could not connect: {error}', { error: hostText(app.error ?? '') })
  return null
}

function AppTile({ app, actions, onOpen, showsSignIn, onSignIn, readOnly = false }) {
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState(null)
  const fresh = useJustConnected(app.state)
  const liveRef = useRef(true)
  useEffect(() => {
    liveRef.current = true
    return () => { liveRef.current = false }
  }, [])
  useAutoOpenCliSignIn(app, app.auth?.kind === 'cli' && showsSignIn)
  const run = (task, after, failed) => {
    setBusy(true); setError(null)
    return Promise.resolve(task).then(value => after?.(value), (failure) => { failed?.(failure); setError(failure?.message ?? String(failure)) }).finally(() => setBusy(false))
  }
  // Connects in place when no form is needed; a browser sign-in gets its window
  // inside the click so it is not blocked.
  const connect = () => {
    if (readOnly) return undefined
    const auth = app.auth ?? {}
    if (app.id === 'mail' || auth.kind === 'key' || (auth.kind === 'oauth' && auth.allowlist && !auth.client?.id) || (auth.kind === 'oauth' && auth.token && !auth.client?.id)) return onOpen()
    if (auth.kind === 'cli') {
      if (app.state === 'off' || app.mode === 'api' || app.mode === 'oauth') return onOpen()
      onSignIn()
      const win = reserveWindow()
      return void run(actions.connectorConnect(app.id, { mode: 'cli' }), view => openSignIn(win, app.id, view, () => liveRef.current), (failure) => { win.close(); onOpen(failure?.message ?? String(failure)) })
    }
    if (auth.kind === 'oauth') {
      onSignIn()
      const win = reserveWindow()
      return void run(actions.connectorConnect(app.id, {}), view => openSignIn(win, app.id, view, () => liveRef.current), () => win.close())
    }
    return void run(actions.connectorConnect(app.id, {}))
  }
  const ready = app.state === 'ready'
  const off = app.state === 'off'
  const allowlistBlocked = (off || app.state === 'needs-sign-in') && Boolean(app.auth?.allowlist && !app.auth.client?.id)
  const installingCli = app.state === 'connecting' && Boolean(app.cli?.setup) && !app.pending
  const status = error ? hostText(error) : tileStatus(app)
  const canRetry = app.state === 'error'
  const canCliSignIn = app.state === 'needs-sign-in' && app.auth?.kind === 'cli'
  const label = busy
    ? t('Connecting…')
    : ready
      ? t('Connected')
      : allowlistBlocked
        ? t('Open')
        : off
          ? t('Connect')
          : installingCli
            ? t('Cancel')
            : canRetry
              ? t('Try again')
              : app.state === 'needs-sign-in'
                ? t('Sign in again')
                : t('Open')
  const actionDisabled = busy || (readOnly && ((off && !allowlistBlocked) || canRetry || canCliSignIn || installingCli))
  const press = () => {
    if (actionDisabled) return undefined
    if (allowlistBlocked) return onOpen()
    if (off || canCliSignIn) return connect()
    if (installingCli) { cancelSignInEpoch(app.id); return void run(actions.connectorCancel(app.id)) }
    if (canRetry) {
      if (app.auth?.kind === 'cli') return connect()
      return void run(actions.connectorRetry(app.id), undefined, (failure) => onOpen(failure?.message ?? String(failure)))
    }
    return onOpen()
  }
  const signIn = showsSignIn ? app.pending?.kind : undefined
  const tile = useRef(null)
  useMorph(tile, signIn ?? '')
  return h('div', { ref: tile, className: 'bt-app', 'data-state': app.state, 'data-fresh': fresh ? '' : undefined, 'data-error': error ? '' : undefined, 'data-signing': signIn ? '' : undefined },
    h('button', { type: 'button', className: 'bt-app-main', onClick: () => onOpen() },
      h(AppIcon, { app }),
      h('span', { className: 'bt-app-text' },
        h('span', { className: 'bt-app-name' }, app.name, app.custom ? h('span', { className: 'bt-tag' }, t('Added')) : null),
        status ? h('span', { className: 'bt-app-status' }, status) : null)),
    signIn ? null : h('button', { type: 'button', className: ready ? 'bt-app-btn bt-app-btn-done' : 'bt-app-btn', disabled: actionDisabled, onClick: press },
      ready ? h(CheckIcon) : null, label),
    signIn ? h(SignInPanel, { connector: app, actions, run }) : null)
}

// An app can be listed in two sections. Only one tile draws the sign-in: the one
// that was clicked, or after a reload the first one on the page.
function Grid({ apps, actions, open, place = null, signInPlaces, readOnly = false }) {
  const homePlace = app => (FEATURED.includes(app.id) ? 'featured' : app.category)
  return h('div', { className: 'bt-app-grid' }, apps.map(app => h(AppTile, {
    key: app.id, app, actions, readOnly,
    onOpen: (initialError = null) => open(app.id, initialError),
    showsSignIn: place === null || place === (signInPlaces.current[app.id] ?? homePlace(app)),
    onSignIn: () => { signInPlaces.current[app.id] = place },
  })))
}

function Section({ title, apps, actions, open, onAll, place, signInPlaces, readOnly = false, tour = null }) {
  if (apps.length === 0) return null
  return h('section', { className: 'bt-app-section', 'data-tour': tour || undefined },
    h('div', { className: 'bt-app-section-head' },
      h('h3', null, title),
      onAll && apps.length > PREVIEW ? h('button', { type: 'button', className: 'bt-app-all', onClick: onAll }, t('See all')) : null),
    h(Grid, { apps: onAll ? apps.slice(0, PREVIEW) : apps, actions, open, place, signInPlaces, readOnly }))
}

function Subview({ title, onBack, rootRef, bare = false, children }) {
  return h('div', { ref: rootRef, className: 'bt-app-sub' },
    bare ? null : h('div', { className: 'bt-app-sub-head' },
      h('button', { type: 'button', className: 'bt-icon-btn', 'aria-label': t('Back'), onClick: onBack }, h(ChevronLeftIcon)),
      h('h3', null, title)),
    children)
}

function ConnectorBotsSection({ connector, bots, actions, run, readOnly = false }) {
  const [overrides, setOverrides] = useState({})
  const seqRef = useRef(0)
  const queueRef = useRef(Promise.resolve())
  const mountedRef = useRef(true)
  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])
  useEffect(() => { setOverrides({}) }, [connector.id])
  if (connector.state !== 'ready') return null
  const list = Array.isArray(bots) ? bots : []
  if (list.length === 0) return null
  const bridged = connector.bridged === true || connector.id === 'x'
  const eligible = bridged ? list : list.filter(bot => !isLocalAgentBot(bot))
  if (eligible.length === 0) return null
  const offFor = Array.isArray(connector.offFor) ? connector.offFor : []
  const toggleBot = (botId, checked) => {
    if (readOnly) return
    const seq = ++seqRef.current
    setOverrides(cur => ({ ...cur, [botId]: { enabled: checked, seq } }))
    const connectorId = connector.id
    const clear = () => {
      if (!mountedRef.current) return
      setOverrides((cur) => {
        if (cur[botId]?.seq !== seq) return cur
        const next = { ...cur }
        delete next[botId]
        return next
      })
    }
    const job = queueRef.current.then(
      () => run(actions.connectorSet(connectorId, { botId, enabled: checked })),
      () => run(actions.connectorSet(connectorId, { botId, enabled: checked })),
    )
    queueRef.current = job.finally(clear)
  }
  return h('section', { className: 'bt-set-section' },
    h('h3', null, t('Bots')),
    h('div', { className: 'bt-set-card' },
      eligible.map((bot) => {
        const enabled = Object.hasOwn(overrides, bot.id) ? overrides[bot.id].enabled : !offFor.includes(bot.id)
        return h('div', { key: bot.id, className: 'bt-set-row bt-conn-bot-row' },
          h(BotAvatar, { bot, size: 24, badge: false, live: false }),
          h('span', { className: 'bt-conn-bot-info' },
            h('span', { className: 'bt-conn-bot-name' }, bot.name),
            bot.role ? h('span', { className: 'bt-tag' }, bot.role) : null),
          h('span', { className: 'bt-set-control' },
            h(Switch, {
              label: bot.name,
              on: enabled,
              disabled: readOnly,
              onChange: checked => toggleBot(bot.id, checked),
            })))
      })))
}

function ConnectedSummary({ apps, count, onClick }) {
  if (count === 0) return null
  return h('button', { type: 'button', className: 'bt-app-summary', onClick },
    h('span', { className: 'bt-app-stack' }, apps.slice(0, 3).map(app => h(AppIcon, { key: app.id, app, size: 22 }))),
    t('{count} connected', { count }), h(ChevronRightIcon))
}

function viewFromRoute(route, extra = null) {
  if (!route) return null
  if (route === 'connected') return 'connected'
  if (route === 'custom') return { kind: 'custom', name: extra?.name ?? '', url: extra?.url ?? '' }
  if (route.startsWith('app:')) return { app: route.slice(4), ...(extra?.initialError ? { initialError: extra.initialError } : {}) }
  return null
}

function routeFromView(next) {
  if (next === null || next === undefined) return null
  if (next === 'connected') return 'connected'
  if (next === 'custom' || next?.kind === 'custom') return 'custom'
  if (next?.app) return `app:${next.app}`
  return null
}

// `only`: one app by itself, for the Settings input; what it takes to connect opens in place.
// `start`: the app a deep link opens straight away.
export function ConnectorsPage({ roster, actions, start, route = null, routeStateRef = null, only = null }) {
  const readOnly = Boolean(roster?.readOnly)
  const useSettingsRoute = only === null && typeof actions?.openSettings === 'function'
  const routed = route !== null && route !== ''
  const [category, setCategory] = useState('')
  const [localView, setLocalView] = useState(() => (typeof start === 'string' && start ? { app: start } : null))
  const [routeExtra, setRouteExtra] = useState(() => (routed ? peekRouteState(routeStateRef, route) : null))
  const [error, setError] = useState(null)
  const signInPlaces = useRef({})
  const rootRef = useRef(null)
  const savedScroll = useRef(null)
  const scrollIntent = useRef(null)
  useEffect(() => {
    if (!routed) {
      setRouteExtra(null)
      if (routeStateRef?.current) routeStateRef.current.nav = null
      return
    }
    const next = peekRouteState(routeStateRef, route)
    if (routeStateRef?.current) routeStateRef.current.nav = null
    setRouteExtra(prev => next ?? (prev?.route === route ? prev : null))
  }, [routed, route, routeStateRef])
  const view = routed ? viewFromRoute(route, routeExtra) : localView
  const scrollBox = () => rootRef.current?.closest?.('.bt-settings-scroll') ?? null
  useLayoutEffect(() => {
    const intent = scrollIntent.current
    if (!intent) return
    scrollIntent.current = null
    const box = scrollBox()
    if (!box) return
    const part = rootRef.current?.closest?.('[data-part]')
    const top = intent.kind === 'restore' && typeof intent.top === 'number'
      ? intent.top
      : (!part || part.previousElementSibling === null
        ? 0
        : part.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop)
    const clamped = Math.max(0, top)
    if (typeof box.scrollTo === 'function') box.scrollTo({ top: clamped, behavior: 'auto' })
    else box.scrollTop = clamped
  }, [view, category])
  const enterView = (next) => {
    const targetRoute = routeFromView(next)
    if (useSettingsRoute && targetRoute) {
      if (routeStateRef?.current) {
        if (!routed) routeStateRef.current.scrollTop = scrollBox()?.scrollTop ?? null
        if (typeof next === 'object' && next !== null && (next.initialError || next.name || next.url)) {
          routeStateRef.current.nav = {
            route: targetRoute,
            at: Date.now(),
            ...(next.initialError ? { initialError: next.initialError } : {}),
            ...(next.name ? { name: next.name } : {}),
            ...(next.url ? { url: next.url } : {}),
          }
        } else {
          routeStateRef.current.nav = null
        }
      }
      actions.openSettings('connectors', targetRoute)
      return
    }
    if (localView === null) savedScroll.current = scrollBox()?.scrollTop ?? null
    scrollIntent.current = { kind: 'top' }
    setLocalView(next)
  }
  const selectCategory = (next) => {
    if (next !== category) scrollIntent.current = { kind: 'top' }
    setCategory(next)
  }
  const run = (task, onDone) => Promise.resolve(task).then((value) => { setError(null); onDone?.(value) }, failure => setError(failure?.message ?? String(failure)))
  const data = roster?.connectors ?? { connectors: [], mail: { accounts: [], google: false } }
  const mail = data.mail ?? { accounts: [] }
  const accounts = mail.accounts ?? []
  const mailbox = {
    id: 'mail', name: t('Mailbox'), category: 'work', about: t('QQ, 163, 126, Gmail, iCloud, and other IMAP mail'),
    state: accounts.length > 0 ? 'ready' : (mail.pending?.length ?? 0) > 0 ? 'connecting' : 'off',
    account: accounts.length === 1 ? accounts[0].address : accounts.length > 1 ? t('{count} accounts', { count: accounts.length }) : null,
  }
  const apps = [mailbox, ...(data.connectors ?? []).filter(c => c.id !== 'mail')]
  const connected = apps.filter(app => app.state !== 'off' || app.pending)
  const marks = [...accounts.map(account => ({ id: `mail-${account.provider}`, name: account.address })), ...connected.filter(app => app.id !== 'mail')]
  const count = accounts.length + connected.filter(app => app.id !== 'mail').length
  const open = (id, initialError = null) => enterView({ app: id, ...(typeof initialError === 'string' && initialError !== '' ? { initialError } : {}) })
  const back = () => {
    if (routed && useSettingsRoute) {
      actions.openSettings('connectors')
      return
    }
    scrollIntent.current = { kind: 'restore', top: savedScroll.current }
    savedScroll.current = null
    setLocalView(null)
  }
  const banner = error ? h('div', { className: 'bt-connector-error bt-connector-banner', role: 'alert' }, hostText(error)) : null

  const mailCard = () => h('div', { className: 'bt-set-card bt-connectors-card' },
    accounts.map(account => h(MailAccount, { key: account.id, account, actions, run, readOnly })),
    (mail.pending ?? []).map(p => h(MailPending, { key: p.address ?? 'google', pending: p })),
    h(MailCatalogRow, { mail, actions, readOnly }),
    h(MailRules, { mail, bots: roster?.bots, actions, run, readOnly }))
  if (only !== null && (view?.kind ?? view) !== 'custom') {
    const app = apps.find(entry => entry.id === only)
    if (!app) return null
    return h('div', { ref: rootRef, className: 'bt-app-only' }, banner, only === 'mail' ? mailCard() : h('div', { className: 'bt-set-card bt-connectors-card' },
      h(ConnectorRow, { connector: app, actions, readOnly, onUseLocal: ({ name, url }) => enterView({ kind: 'custom', name, url }) })))
  }
  if (view?.app === 'mail') return h(Subview, { title: t('Mailbox'), onBack: back, rootRef, bare: routed }, banner, mailCard())
  const shown = view?.app ? apps.find(app => app.id === view.app) : null
  if (shown) {
    const description = shown.about ? h('p', { className: 'bt-app-about' }, t(shown.about)) : null
    const settings = h(Fragment, null,
      h(ConnectorRow, {
        connector: shown,
        actions,
        readOnly,
        detail: true,
        initialError: view.initialError ?? null,
        onUseLocal: ({ name, url }) => enterView({ kind: 'custom', name, url }),
      }),
      h(ConnectorBotsSection, { connector: shown, bots: roster?.bots, actions, run, readOnly }))
    return h(Subview, { title: shown.name, onBack: back, rootRef, bare: routed }, banner,
      shown.mcp === true ? h(ExtensionDetail, {
        key: shown.id,
        initialTab: shown.state === 'ready' && !view.initialError ? 'overview' : 'settings',
        overview: h('div', { className: 'bt-plg-detail-overview' },
          description,
          h('span', { className: 'bt-plg-note' }, t(shown.state === 'ready' ? 'Connected' : shown.state === 'off' ? 'Not connected' : shown.state === 'connecting' ? 'Connecting…' : 'Unavailable'))),
        settings,
        review: shown.custom || shown.state !== 'off' ? { kind: 'mcp', id: shown.id } : null,
        readOnly,
      }) : settings)
  }
  if (view === 'connected') {
    const rows = connected.filter(app => app.id !== 'mail')
    return h(Subview, { title: t('Connected'), onBack: back, rootRef, bare: routed }, banner,
      h('div', { className: 'bt-set-card bt-connectors-card' },
        count === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No connectors connected'))) : null,
        rows.map(app => h(ConnectorRow, { key: app.id, connector: app, actions, readOnly })),
        accounts.map(account => h(MailAccount, { key: account.id, account, actions, run, readOnly })),
        (mail.pending ?? []).map(p => h(MailPending, { key: p.address ?? 'google', pending: p })),
        h(MailRules, { mail, bots: roster?.bots, actions, run, readOnly })))
  }
  if (view === 'custom' || view?.kind === 'custom') {
    return h(Subview, { title: t('Other MCP server'), onBack: back, rootRef, bare: routed }, banner,
      h('div', { className: 'bt-set-card bt-connectors-card' }, h(AddMenu, {
        key: `${view?.name ?? ''}:${view?.url ?? ''}`,
        actions,
        run,
        initialKind: 'url',
        initialName: view?.name ?? '',
        initialUrl: view?.url ?? '',
        onCancel: back,
        readOnly,
      })))
  }

  const inCategory = id => apps.filter(app => app.category === id)
  let body
  if (category !== '') {
    body = h(Grid, { apps: inCategory(category), actions, open, signInPlaces, readOnly })
  } else {
    const featured = FEATURED.map(id => apps.find(app => app.id === id)).filter(Boolean)
    // A recommended app is not listed a second time under its category.
    const rest = id => inCategory(id).filter(app => !featured.includes(app))
    body = [
      h(Section, { key: 'featured', place: 'featured', signInPlaces, readOnly, title: t('Recommended'), apps: featured, actions, open, tour: 'conn-grid' }),
      ...CATEGORIES.map(([id, label]) => h(Section, { key: id, place: id, signInPlaces, readOnly, title: t(label), apps: rest(id), actions, open, onAll: () => selectCategory(id) })),
      // An added server has no catalog category. Without its own section a new OAuth
      // entry, which stays off until its sign-in finishes, would be on neither the
      // default page nor Connected, leaving Connect and Remove out of reach.
      h(Section, { key: 'custom', place: 'custom', signInPlaces, readOnly, title: t('Other MCP server'), apps: inCategory('custom'), actions, open, onAll: () => selectCategory('custom') }),
    ]
  }
  return h('div', { ref: rootRef, className: 'bt-apps' },
    banner,
    h('div', { className: 'bt-app-bar' },
      h('div', { className: 'bt-app-chips', role: 'group', 'aria-label': t('Category') },
        [['', 'All'], ...CATEGORIES].map(([id, label]) => h('button', { key: id || 'all', type: 'button', 'aria-pressed': category === id, onClick: () => selectCategory(id) }, t(label)))),
      h('div', { className: 'bt-app-bar-end' },
        h(ConnectedSummary, { apps: marks, count, onClick: () => enterView('connected') }),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', 'data-tour': 'conn-custom', disabled: readOnly, onClick: () => { if (!readOnly) enterView('custom') } }, h(PlusIcon), t('Custom')))),
    body)
}

export const CONNECTORS_PAGE_CSS = `
.bt-apps{display:flex;flex-direction:column;gap:14px;container-type:inline-size}
.bt-app-bar{display:flex;align-items:center;gap:8px 16px}
.bt-app-bar-end{flex:none;display:flex;align-items:center;gap:8px;margin-left:auto}
.bt-app-summary{flex:none;display:inline-flex;align-items:center;gap:6px;height:28px;padding:0 10px 0 6px;border:0;border-radius:999px;background:none;color:var(--bt-ink-2);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease}
.bt-app-summary:hover{background:var(--bt-hover)}
.bt-app-summary svg{width:12px;height:12px}
.bt-app-stack{display:inline-flex}
.bt-app-stack .bt-app-icon{border-radius:6px;box-shadow:0 0 0 1.5px var(--bt-main)}
.bt-app-stack .bt-app-icon+.bt-app-icon{margin-left:-6px}
.bt-app-stack .bt-app-icon svg,.bt-app-stack .bt-connector-mono{width:13px;height:13px;font-size:9px}
.bt-app-chips{display:flex;flex-wrap:wrap;gap:6px}
.bt-app-chips button{height:28px;padding:0 12px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-chips button:hover{background:var(--bt-active)}
.bt-app-chips button[aria-pressed=true]{background:var(--bt-ink);color:var(--bt-main)}
.bt-app-section{display:flex;flex-direction:column;gap:4px;margin-top:6px}
.bt-app-section-head{display:flex;align-items:center;justify-content:space-between;min-height:28px}
.bt-app-section-head h3{margin:0;font-size:14px;line-height:20px;font-weight:600}
.bt-app-all{display:inline-flex;align-items:center;min-height:28px;border:0;border-radius:6px;background:none;padding:0 8px;margin-right:-8px;color:var(--bt-ink-3);font:inherit;font-size:12px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-all:hover{color:var(--bt-ink);background:var(--bt-hover)}
.bt-app-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px;align-items:start}
@container (max-width:520px){.bt-app-grid{grid-template-columns:minmax(0,1fr)}}
.bt-app{position:relative;display:flex;align-items:center;gap:10px;min-height:60px;padding:10px 12px;border:.5px solid var(--bt-glass-rim);border-radius:12px;background:var(--bt-card);box-shadow:var(--bt-card-shadow);box-sizing:border-box;transition:border-color .14s ease,background-color .14s ease}
.bt-app:hover{border-color:var(--bt-line-2);background:color-mix(in srgb,var(--bt-hover) 45%,var(--bt-card))}
.bt-app-main{flex:1;min-width:0;display:flex;align-items:center;gap:12px;padding:0;border:0;background:none;color:inherit;font:inherit;text-align:left;cursor:pointer}
.bt-app-icon{--bt-mark-ink:var(--bt-ink);flex:none;display:inline-flex;align-items:center;justify-content:center;border-radius:10px;background:var(--bt-card);box-shadow:inset 0 0 0 .5px var(--bt-line-2)}
.bt-app-icon svg{width:22px;height:22px}
.bt-app-text{min-width:0;display:flex;flex-direction:column;gap:1px}
.bt-app-name{display:inline-flex;align-items:center;gap:6px;font-size:14px;line-height:20px;color:var(--bt-ink);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-app-status{font-size:12px;line-height:16px;color:var(--bt-ink-3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.bt-app[data-state=error] .bt-app-status,.bt-app[data-error] .bt-app-status{color:var(--bt-danger)}
.bt-app-btn{flex:none;display:inline-flex;align-items:center;justify-content:center;gap:4px;min-width:72px;height:28px;padding:0 14px;border:0;border-radius:999px;background:var(--bt-hover);color:var(--bt-ink);font:inherit;font-size:13px;cursor:pointer;transition:background-color .12s ease,color .12s ease}
.bt-app-btn:hover:not(:disabled){background:var(--bt-active)}
.bt-app-btn:disabled{opacity:.5;cursor:default}
.bt-app-btn svg{width:13px;height:13px}
.bt-app-btn-done{background:none;color:var(--bt-ink-2);box-shadow:inset 0 0 0 1px var(--bt-line)}
.bt-app-icon svg{transition:filter .6s ease,opacity .6s ease}
.bt-app:not([data-state=ready]) .bt-app-icon svg{filter:grayscale(1);opacity:.5}
.bt-app[data-fresh] .bt-app-icon{animation:bt-app-pop .5s cubic-bezier(.3,1.5,.5,1)}
.bt-app[data-fresh]::after{content:"";position:absolute;inset:0;pointer-events:none;background:linear-gradient(105deg,transparent 28%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 44%,color-mix(in srgb,var(--bt-ink) 2%,transparent) 50%,color-mix(in srgb,var(--bt-ink) 7%,transparent) 56%,transparent 72%);background-size:300% 100%;border-radius:inherit;animation:bt-app-shine .9s cubic-bezier(.25,.8,.3,1) both}
.bt-app[data-fresh] .bt-app-btn-done{animation:bt-app-done .4s ease-out}
@keyframes bt-app-pop{0%{transform:scale(.86)}55%{transform:scale(1.07)}100%{transform:scale(1)}}
@keyframes bt-app-shine{0%{background-position:100% 0}100%{background-position:0 0}}
@keyframes bt-app-done{0%{opacity:.4;transform:scale(.94)}100%{opacity:1;transform:none}}
.bt-app[data-signing]{flex-wrap:wrap;padding-bottom:12px}
.bt-app[data-signing] .bt-app-main{flex-basis:100%;min-height:39px}
.bt-app[data-signing] .bt-connector-form{flex:1 0 100%;min-width:0;padding-left:0}
.bt-app[data-signing] .bt-connector-form-row{justify-content:flex-end}
.bt-app[data-signing] .bt-connector-form-row>.bt-connector-wait{flex-basis:100%}
.bt-app-empty{margin:24px 0;text-align:center;font-size:13px;color:var(--bt-ink-3)}
.bt-app-sub{display:flex;flex-direction:column;gap:16px;container-type:inline-size}
.bt-app-sub-head{display:flex;align-items:center;gap:4px;margin-left:-10px}
.bt-app-sub-head h3{margin:0;font-size:14px;line-height:20px;font-weight:600}
.bt-conn-detail{display:flex;flex-direction:column;gap:16px}
.bt-conn-hero{display:flex;align-items:center;gap:14px;padding:4px 2px}
.bt-conn-hero-icon{--bt-mark-ink:var(--bt-ink);flex:none;width:44px;height:44px;border-radius:12px;background:var(--bt-card);border:.5px solid var(--bt-line-2);box-shadow:var(--bt-card-shadow);display:inline-flex;align-items:center;justify-content:center;color:var(--bt-ink)}
.bt-conn-hero-icon svg{width:24px;height:24px;transition:filter .3s ease,opacity .3s ease}
.bt-conn-hero:not([data-state=ready]) .bt-conn-hero-icon svg{filter:grayscale(1);opacity:.6}
.bt-conn-hero-copy{flex:1;min-width:0;display:flex;flex-direction:column;gap:2px}
.bt-conn-hero-head{display:flex;align-items:center;gap:6px;min-width:0}
.bt-conn-hero-name{font-size:16px;line-height:22px;font-weight:600;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-conn-hero-about{margin:0;font-size:13px;line-height:18px;color:var(--bt-ink-2);text-wrap:pretty}
.bt-conn-hero-meta{display:flex;align-items:center;gap:6px;margin-top:2px;min-width:0;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-conn-hero-meta[data-state=ready]{color:var(--bt-ink-2)}
.bt-conn-hero-meta[data-state=error]{color:var(--bt-danger)}
.bt-conn-hero-status{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-conn-hero-meta[data-state=error] .bt-conn-hero-status{white-space:normal}
.bt-conn-dot{flex:none;width:7px;height:7px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-conn-dot[data-state=ready]{background:var(--bt-green)}
.bt-conn-dot[data-state=error]{background:var(--bt-danger)}
.bt-conn-dot[data-state=needs-sign-in],.bt-conn-dot[data-state=needs-client]{background:var(--bt-star)}
.bt-conn-dot[data-state=off]{background:none;box-shadow:inset 0 0 0 1.5px var(--bt-ink-3)}
.bt-conn-dot[data-state=connecting]{background:var(--bt-accent);animation:bt-conn-breathe 1.4s ease-in-out infinite}
@keyframes bt-conn-breathe{50%{opacity:.35}}
.bt-conn-hero-actions{flex:none;display:inline-flex;align-items:center;gap:8px}
@container (max-width:460px){.bt-conn-hero{flex-wrap:wrap}.bt-conn-hero-actions{flex-basis:100%;justify-content:flex-end;padding-top:4px}}
.bt-conn-panel-card .bt-connector-form{padding:14px 16px}
.bt-conn-panel-card .bt-connector-device-panel{gap:10px}
.bt-conn-panel-card .bt-connector-code{font-size:17px;line-height:22px;padding:6px 14px}
.bt-conn-error{padding:10px 14px;border-radius:12px;background:var(--bt-danger-soft);color:var(--bt-danger);font-size:12px;line-height:17px}
.bt-conn-bot-row{gap:12px;flex-direction:row;align-items:center}
.bt-conn-bot-info{flex:1;min-width:0;display:flex;align-items:center;gap:8px}
.bt-conn-bot-name{font-size:13px;line-height:18px;color:var(--bt-ink);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-connector-mark{--bt-mark-ink:var(--bt-ink)}
[data-bt-effects=off] .bt-app,[data-bt-effects=off] .bt-app *,[data-bt-effects=off] .bt-app::after,[data-bt-effects=off] .bt-conn-dot{animation:none!important;transition:none!important}
@media (prefers-reduced-motion:reduce){.bt-app[data-fresh]::after,.bt-app[data-fresh] .bt-app-icon,.bt-app[data-fresh] .bt-app-btn-done,.bt-conn-dot{animation:none}}
`
