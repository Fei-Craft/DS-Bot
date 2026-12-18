// The Local agents page: detected agent CLIs grouped with their Default login
// and named isolated accounts, plus custom ACP agents. Supports per-CLI account
// creation with Save & sign in, enable/disable switches, custom display names,
// environment variable overrides, failover priority ordering, cooldown reset,
// single-account refresh, and live quota summaries.
import { createElement as h, Fragment, useEffect, useMemo, useRef, useState } from 'react'
import { AgentLogo, formatCooldownRemaining, nextCooldownTickMs, shortVersion } from './agent-cards.js'
import { AccountRow, accountGroups, signedInOf, uniquePaths } from './local-agent-accounts.js'
import { CopyIcon, PlusIcon, TrashIcon } from './icons.js'
import { call } from './api.js'
import { t } from './i18n.js'
import { QuotaHoverRow, invalidateClientQuotas, useAutoQuotas } from './quota-strip.js'
import { SearchInput, SelectMenu, Switch } from './ui/controls.js'

const withLiveRemainingLabel = (cooldown, nowMs) => {
  if (cooldown?.coolingDown !== true) return cooldown
  if (typeof cooldown.cooldownUntil !== 'number' || !Number.isFinite(cooldown.cooldownUntil)) return cooldown
  const remainingMs = Math.max(0, cooldown.cooldownUntil - nowMs)
  const remainingLabel = formatCooldownRemaining(remainingMs)
  if (cooldown.remainingLabel === remainingLabel && cooldown.remainingMs === remainingMs) return cooldown
  return { ...cooldown, remainingMs, remainingLabel }
}

const reconcileCooldownWithQuota = (rawCooldown, quotaView, nowMs = Date.now()) => {
  // Always discard an already-expired cooldown first so stale chips clear at reset time.
  const cooldown = rawCooldown?.coolingDown === true
    && typeof rawCooldown.cooldownUntil === 'number'
    && rawCooldown.cooldownUntil <= nowMs
    ? null
    : rawCooldown
  if (quotaView?.status !== 'ok' || quotaView.stale === true) return withLiveRemainingLabel(cooldown, nowMs)
  const windows = []
  for (const group of quotaView.groups ?? []) {
    for (const win of group?.windows ?? []) {
      if (win?.disabled === true) continue
      if (typeof win?.remainingFraction === 'number' && Number.isFinite(win.remainingFraction)) {
        windows.push(win)
      }
    }
  }
  if (windows.length === 0) return withLiveRemainingLabel(cooldown, nowMs)
  const allDepleted = windows.every(win => win.remainingFraction <= 0)
  const allHealthy = windows.every(win => win.remainingFraction > 0)
  if (!allDepleted) {
    if (cooldown?.coolingDown === true) {
      if (cooldown.source === 'quota-probe') return null
      const sinceMs = typeof cooldown.exhaustedAt === 'number' ? cooldown.exhaustedAt : 0
      if (allHealthy && typeof quotaView.fetchedAt === 'number' && quotaView.fetchedAt > sinceMs) {
        return null
      }
    }
    return withLiveRemainingLabel(cooldown, nowMs)
  }
  // Mirror host QuotaFailoverPool.cooldownOf(): an unexpired runtime cooldown
  // stays authoritative (keeping Reset available) until it expires or is cleared.
  if (cooldown?.coolingDown === true
    && cooldown.source !== 'quota-probe'
    && (typeof cooldown.cooldownUntil !== 'number' || cooldown.cooldownUntil > nowMs)) {
    return withLiveRemainingLabel(cooldown, nowMs)
  }
  let earliestReset = null
  for (const win of windows) {
    if (typeof win.resetAt === 'number' && win.resetAt > nowMs) {
      if (earliestReset === null || win.resetAt < earliestReset) earliestReset = win.resetAt
    }
  }
  if (earliestReset !== null) {
    const remainingMs = earliestReset - nowMs
    return {
      coolingDown: true,
      exhaustedAt: quotaView.fetchedAt ?? nowMs,
      cooldownUntil: earliestReset,
      remainingMs,
      remainingLabel: formatCooldownRemaining(remainingMs),
      resetsAtKnown: true,
      source: 'quota-probe',
    }
  }
  return cooldown?.source === 'quota-probe' ? null : withLiveRemainingLabel(cooldown, nowMs)
}

const envObjectToRows = (env) => {
  if (!env || typeof env !== 'object') return []
  return Object.entries(env).map(([key, value], index) => ({
    id: `env-${index}-${key}`,
    key: String(key),
    value: String(value ?? ''),
  }))
}

function parseEnvRows(rows) {
  const out = {}
  const seen = new Set()
  for (const row of rows) {
    const key = String(row.key ?? '').trim()
    const value = String(row.value ?? '')
    if (key === '' && value.trim() === '') continue
    if (key === '') return { error: t('Environment variable name is required') }
    if (seen.has(key)) return { error: t('Duplicate environment variable: {key}', { key }) }
    seen.add(key)
    out[key] = value
  }
  return { env: out }
}

function AgentForm({ initial, submit, close }) {
  const [name, setName] = useState(initial?.name ?? '')
  const [command, setCommand] = useState(initial?.command ?? '')
  const [args, setArgs] = useState((initial?.args ?? []).join(' '))
  const [error, setError] = useState('')
  const save = () => {
    const payload = { name, command, args: args.split(/\s+/).filter(Boolean) }
    submit(payload).then(() => close()).catch(failure => setError(failure?.message ?? String(failure)))
  }
  return h('div', { className: 'bt-set-form' },
    h('label', { className: 'bt-set-field' }, h('span', null, t('Name')), h('input', { className: 'bt-input', value: name, autoFocus: true, onChange: event => setName(event.target.value) })),
    h('div', { className: 'bt-set-form-row' },
      h('label', { className: 'bt-set-field' }, h('span', null, t('Command')), h('input', { className: 'bt-input bt-la-code-input', value: command, placeholder: 'my-agent', spellCheck: false, onChange: event => setCommand(event.target.value) })),
      h('label', { className: 'bt-set-field' }, h('span', null, t('Arguments')), h('input', { className: 'bt-input bt-la-code-input', value: args, placeholder: 'acp', spellCheck: false, onChange: event => setArgs(event.target.value) }))),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', onClick: save }, t('Save'))))
}

function EnvVarsEditor({ rows, disabled, onChange }) {
  const nextIdRef = useRef(0)
  const addRow = () => {
    onChange(prev => [...prev, { id: `new-${++nextIdRef.current}`, key: '', value: '' }])
  }
  const updateRow = (id, patch) => {
    onChange(prev => prev.map(row => (row.id === id ? { ...row, ...patch } : row)))
  }
  const removeRow = (id) => {
    onChange(prev => prev.filter(row => row.id !== id))
  }
  return h('div', { className: 'bt-la-env-block' },
    h('div', { className: 'bt-la-env-head' },
      h('span', { className: 'bt-la-env-label' }, t('Environment variables')),
      h('button', {
        type: 'button',
        className: 'bt-soft bt-soft-sm bt-with-icon',
        disabled,
        onClick: addRow,
      }, h(PlusIcon), t('Add variable'))),
    rows.length > 0
      ? h('div', { className: 'bt-la-env-list' },
        rows.map(row => h('div', { key: row.id, className: 'bt-la-env-row' },
          h('input', {
            className: 'bt-input bt-la-code-input bt-la-env-key',
            value: row.key,
            disabled,
            placeholder: 'KEY',
            'aria-label': t('Variable name'),
            spellCheck: false,
            onChange: event => updateRow(row.id, { key: event.target.value }),
          }),
          h('input', {
            className: 'bt-input bt-la-code-input bt-la-env-val',
            value: row.value,
            disabled,
            placeholder: t('Value'),
            'aria-label': t('Variable value'),
            spellCheck: false,
            onChange: event => updateRow(row.id, { value: event.target.value }),
          }),
          h('button', {
            type: 'button',
            className: 'bt-icon-btn bt-danger',
            disabled,
            'aria-label': t('Remove variable'),
            onClick: () => removeRow(row.id),
          }, h(TrashIcon)))))
      : null)
}

function ProfileForm({ initial, duplicateFrom = null, presetBaseRoute = '', detected, canLoginByRoute = null, submit, close }) {
  const isEdit = Boolean(initial)
  const seedBase = initial?.baseRoute ?? duplicateFrom?.baseRoute ?? (presetBaseRoute || detected[0]?.route || '')
  const seedName = initial?.name ?? (duplicateFrom?.title ? `${duplicateFrom.title} copy`.slice(0, 32) : '')
  const initialDraftRef = useRef({
    name: seedName,
    configDir: (initial?.customConfigDir ?? '').trim(),
    envJson: JSON.stringify(initial?.env ?? {}),
    autoFailover: (initial?.autoFailover ?? duplicateFrom?.autoFailover) !== false,
  })
  const [baseRoute, setBaseRoute] = useState(seedBase)
  const [name, setName] = useState(seedName)
  const [configDir, setConfigDir] = useState(initial?.customConfigDir ?? '')
  const [envRows, setEnvRows] = useState(() => envObjectToRows(initial?.env ?? duplicateFrom?.env))
  const [autoFailover, setAutoFailover] = useState(initialDraftRef.current.autoFailover)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const savingRef = useRef(false)

  const selectedBaseRoute = isEdit
    ? initial.baseRoute
    : (detected.some(item => item.route === baseRoute) ? baseRoute : (detected[0]?.route ?? ''))
  const canSave = !saving && (isEdit || selectedBaseRoute !== '')
  const canSignInAfter = !isEdit && canLoginByRoute?.get(selectedBaseRoute) === true
  const folderPlaceholder = initial?.defaultConfigDir || t('Default folder')

  const save = ({ signInAfter = false } = {}) => {
    if (savingRef.current || !canSave) return
    const parsedEnv = parseEnvRows(envRows)
    if (parsedEnv.error) {
      setError(parsedEnv.error)
      return
    }
    savingRef.current = true
    setSaving(true)
    setError('')
    const trimmedDir = configDir.trim()
    const orig = initialDraftRef.current
    const payload = isEdit
      ? {
          route: initial.route,
          ...(name !== orig.name ? { name } : {}),
          ...(trimmedDir !== orig.configDir ? { configDir: trimmedDir === '' ? null : trimmedDir } : {}),
          ...(JSON.stringify(parsedEnv.env) !== orig.envJson ? { env: parsedEnv.env } : {}),
          ...(autoFailover !== orig.autoFailover ? { autoFailover } : {}),
        }
      : {
          baseRoute: selectedBaseRoute,
          name,
          ...(trimmedDir === '' ? {} : { configDir: trimmedDir }),
          ...(Object.keys(parsedEnv.env).length > 0 ? { env: parsedEnv.env } : {}),
          ...(autoFailover ? {} : { autoFailover: false }),
        }
    submit(payload, { signInAfter })
      .then(() => close())
      .catch((failure) => {
        savingRef.current = false
        setSaving(false)
        setError(failure?.message ?? String(failure))
      })
  }

  return h('div', { className: 'bt-set-form bt-la-form' },
    h('div', { className: 'bt-set-form-row' },
      isEdit || presetBaseRoute !== ''
        ? h('label', { className: 'bt-set-field' },
          h('span', null, t('Agent')),
          h('input', {
            className: 'bt-input',
            value: detected.find(item => item.route === selectedBaseRoute)?.name ?? selectedBaseRoute,
            disabled: true,
          }))
        : h('div', { className: 'bt-set-field' },
          h('span', null, t('Agent')),
          h(SelectMenu, {
            'aria-label': t('Agent'),
            value: selectedBaseRoute,
            disabled: saving || detected.length === 0,
            options: detected.map(agent => ({ value: agent.route, label: agent.name })),
            onChange: value => setBaseRoute(value),
          })),
      h('label', { className: 'bt-set-field' },
        h('span', null, t('Account name')),
        h('input', {
          className: 'bt-input',
          value: name,
          autoFocus: true,
          disabled: saving,
          placeholder: 'Work',
          maxLength: 32,
          onChange: event => setName(event.target.value),
          onKeyDown: (event) => {
            if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
              event.preventDefault()
              save({ signInAfter: canSignInAfter })
            }
          },
        }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Config folder')),
      h('input', {
        className: 'bt-input bt-la-code-input',
        value: configDir,
        disabled: saving,
        placeholder: folderPlaceholder,
        spellCheck: false,
        onChange: event => setConfigDir(event.target.value),
      })),
    h(EnvVarsEditor, { rows: envRows, disabled: saving, onChange: setEnvRows }),
    h('div', { className: 'bt-la-toggle-row' },
      h('span', { className: 'bt-la-toggle-label' }, t('Auto-failover on quota limit')),
      h(Switch, {
        on: autoFailover,
        label: t('Auto-failover on quota limit'),
        disabled: saving,
        onChange: setAutoFailover,
      })),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: close }, t('Cancel')),
      canSignInAfter
        ? [
            h('button', { key: 'save', type: 'button', className: 'bt-soft bt-soft-sm', disabled: !canSave, onClick: () => save({ signInAfter: false }) }, saving ? t('Saving…') : t('Save')),
            h('button', { key: 'save-login', type: 'button', className: 'bt-send bt-soft-sm', disabled: !canSave, onClick: () => save({ signInAfter: true }) }, saving ? t('Saving…') : t('Save & sign in')),
          ]
        : h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !canSave, onClick: () => save({ signInAfter: false }) }, saving ? t('Saving…') : t('Save'))))
}

function GlobalAccountForm({ account, submit, close }) {
  const initialDraftRef = useRef({
    alias: (account.alias ?? '').trim(),
    autoFailover: account.autoFailover !== false,
  })
  const [alias, setAlias] = useState(account.alias ?? '')
  const [autoFailover, setAutoFailover] = useState(initialDraftRef.current.autoFailover)
  const [copied, setCopied] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const savingRef = useRef(false)

  const copyDir = () => {
    if (!account.configDir) return
    try {
      void Promise.resolve(navigator.clipboard?.writeText(account.configDir)).then(() => {
        setCopied(true)
        setTimeout(() => setCopied(false), 1600)
      }, () => {})
    } catch {}
  }

  const save = () => {
    if (savingRef.current || saving) return
    savingRef.current = true
    setSaving(true)
    setError('')
    const trimmedAlias = alias.trim()
    const orig = initialDraftRef.current
    submit({
      route: account.route,
      ...(trimmedAlias !== orig.alias ? { name: trimmedAlias } : {}),
      ...(autoFailover !== orig.autoFailover ? { autoFailover } : {}),
    })
      .then(() => close())
      .catch((failure) => {
        savingRef.current = false
        setSaving(false)
        setError(failure?.message ?? String(failure))
      })
  }

  return h('div', { className: 'bt-set-form bt-la-form' },
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Display name')),
      h('input', {
        className: 'bt-input',
        value: alias,
        autoFocus: true,
        disabled: saving,
        placeholder: account.name,
        maxLength: 32,
        onChange: event => setAlias(event.target.value),
        onKeyDown: (event) => {
          if (event.key === 'Enter' && !event.nativeEvent?.isComposing) {
            event.preventDefault()
            save()
          }
        },
      })),
    account.configDir
      ? h('div', { className: 'bt-set-field' },
        h('span', null, t('Config folder')),
        h('div', { className: 'bt-la-readonly-path' },
          h('code', { className: 'bt-la-path', title: account.configDir }, account.configDir),
          h('button', {
            type: 'button',
            className: 'bt-icon-btn',
            title: copied ? t('Copied') : t('Copy config folder'),
            'aria-label': copied ? t('Copied') : t('Copy config folder'),
            onClick: copyDir,
          }, h(CopyIcon))))
      : null,
    h('div', { className: 'bt-la-toggle-row' },
      h('span', { className: 'bt-la-toggle-label' }, t('Auto-failover on quota limit')),
      h(Switch, {
        on: autoFailover,
        label: t('Auto-failover on quota limit'),
        disabled: saving,
        onChange: setAutoFailover,
      })),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: saving, onClick: save }, saving ? t('Saving…') : t('Save'))))
}

// A detected agent's row: logo, name + version, path, and sign-in state. An agent that is
// already signed in or has no sign-in of its own shows no Sign in button; a CLI without a
// guided sign-in copies its command, and the copy result stays visible (#1083).
export function AgentSignInRow({ agent, account = null, ...rest }) {
  const resolved = account ?? {
    route: agent.route,
    isGlobal: true,
    title: agent.name,
    name: agent.name,
    version: agent.version,
    path: agent.path,
    signIn: agent.signIn,
    signInCheckable: agent.signInCheckable,
    signedIn: signedInOf(agent.signedIn),
  }
  const paths = uniquePaths([resolved.path, resolved.configDir])
  const row = h(AccountRow, { ...rest, account: resolved })
  return paths.length > 0 ? h(QuotaHoverRow, { supportsQuota: false, paths }, row) : row
}

function CustomAgentRow({ agent, readOnly, armed, onEdit, onRemove, onBlurRemove }) {
  const command = [agent.command, ...(agent.args ?? [])].join(' ').trim()
  const row = h('div', { className: 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' }, h('span', { className: 'bt-la-name' }, agent.name))),
    h('div', { className: 'bt-set-control bt-la-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: onEdit }, t('Edit')),
      h('button', {
        type: 'button',
        disabled: readOnly,
        className: armed ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
        'aria-label': armed ? t('Click again to remove') : t('Remove'),
        onClick: onRemove,
        onBlur: onBlurRemove,
      }, armed ? t('Remove?') : h(TrashIcon))))
  return h(QuotaHoverRow, { supportsQuota: false, paths: uniquePaths([command]) }, row)
}

function quotaEligibleRoutesOf(viewData) {
  if (!viewData || viewData.available === false) return []
  const routes = []
  const detectedByRoute = new Map()
  for (const agent of (viewData.detected ?? [])) {
    if (!agent?.route) continue
    detectedByRoute.set(agent.route, agent)
    if (agent.enabled !== false && agent.supportsQuota === true && agent.signedIn !== false) routes.push(agent.route)
  }
  for (const profile of (viewData.profiles ?? [])) {
    if (!profile?.route || profile.enabled === false || profile.supportsQuota !== true || profile.signedIn === false) continue
    if (profile.baseRoute && !detectedByRoute.has(profile.baseRoute)) continue
    routes.push(profile.route)
  }
  return routes
}

function matchesAccountQuery(group, account, tokens) {
  if (tokens.length === 0) return true
  const hay = [
    group.agent?.name,
    group.agent?.route,
    account.title,
    account.alias,
    account.label,
    account.plan,
    account.route,
    account.configDir,
  ].filter(Boolean).join(' ').toLowerCase()
  return tokens.every(token => hay.includes(token))
}

export function LocalAgentsPage({ run, readOnly = false, invalidationKey = '' }) {
  const [view, setView] = useState(null)
  // null | 'new' | 'profile:new' | 'profile:new:<baseRoute>' | 'profile:dup:<route>' | 'profile:<route>' | 'global:<route>' | custom.id
  const [editSession, setEditSession] = useState(null)
  const [armedRemove, setArmedRemove] = useState(null) // custom.id | 'profile:' + route | 'logout:' + route
  const [failed, setFailed] = useState(false)
  const [loginOpenRoutes, setLoginOpenRoutes] = useState(() => new Set())
  const [refreshingRoutes, setRefreshingRoutes] = useState(() => new Set())
  const [autoLoginRoute, setAutoLoginRoute] = useState(null)
  const [query, setQuery] = useState('')
  const [accounts, setAccounts] = useState(null)
  const [accountsError, setAccountsError] = useState(false)
  const [accountsLoading, setAccountsLoading] = useState(false)
  const [accountsUnsupported, setAccountsUnsupported] = useState(false)
  const [checkingRemoveRoute, setCheckingRemoveRoute] = useState(null)
  const editTokenRef = useRef(0)
  const editing = editSession?.key ?? null
  const activeEditToken = editSession?.token ?? 0
  const openEdit = (key) => {
    const token = ++editTokenRef.current
    setEditSession({ key, token })
  }
  const closeEditFor = token => () => {
    setEditSession(current => (current?.token === token ? null : current))
  }
  const accountsSeq = useRef(0)
  const loadSeq = useRef(0)
  const latestViewRef = useRef(null)
  const latestLoadPromiseRef = useRef(null)
  const droppedRoutesRef = useRef(new Set())
  const routeConfigGenRef = useRef(new Map())
  const refreshRoutesRef = useRef(null)

  // Only a host that does not know the endpoint falls back to the copy-command sign-in; any
  // other failure is shown, so a CLI with guided sign-in is never quietly downgraded.
  const loadAccounts = () => {
    const mine = ++accountsSeq.current
    setAccountsLoading(true)
    return call('local-agent-accounts').then((next) => {
      if (mine !== accountsSeq.current) return
      setAccounts(next)
      setAccountsError(false)
      setAccountsUnsupported(false)
      setAccountsLoading(false)
    }, (failure) => {
      if (mine !== accountsSeq.current) return
      setAccounts(null)
      const unsupported = failure?.code === 'bot/not-found' || failure?.code === 'HTTP_404'
      setAccountsUnsupported(unsupported)
      setAccountsError(!unsupported)
      setAccountsLoading(false)
    })
  }
  const load = (endpoint) => {
    const mine = ++loadSeq.current
    setFailed(false)
    let loaded = null
    const task = run(call(endpoint).then((next) => {
      loaded = next
      if (mine !== loadSeq.current) return next
      latestViewRef.current = next
      droppedRoutesRef.current.clear()
      const prevGens = routeConfigGenRef.current
      const nextGens = new Map()
      const changedQuotaRoutes = []
      const refetchQuotaRoutes = []
      for (const entry of [...(next?.detected ?? []), ...(next?.profiles ?? [])]) {
        if (typeof entry?.route !== 'string' || entry.route === '') continue
        if (typeof entry.configGen === 'number') {
          nextGens.set(entry.route, entry.configGen)
          if (prevGens.has(entry.route) && prevGens.get(entry.route) !== entry.configGen) {
            changedQuotaRoutes.push(entry.route)
            if (entry.enabled !== false && entry.signedIn !== false && entry.supportsQuota === true) {
              refetchQuotaRoutes.push(entry.route)
            }
          }
        }
      }
      routeConfigGenRef.current = nextGens
      if (changedQuotaRoutes.length > 0) {
        invalidateClientQuotas(changedQuotaRoutes)
        if (refetchQuotaRoutes.length > 0) refreshRoutesRef.current?.(refetchQuotaRoutes, false)
      }
      setView(next)
      setFailed(false)
      void loadAccounts()
      return next
    }, (err) => {
      if (mine === loadSeq.current) setFailed(true)
      throw err
    })).then((ok) => {
      if (!ok) return null
      if (mine === loadSeq.current) return loaded
      const latest = latestLoadPromiseRef.current
      if (latest && latest !== task) return latest.then(newer => newer ?? latestViewRef.current ?? loaded)
      return latestViewRef.current ?? loaded
    })
    latestLoadPromiseRef.current = task
    return task
  }
  useEffect(() => { void load('local-agents') }, [invalidationKey, readOnly])

  const groups = useMemo(() => (view && view.available !== false ? accountGroups(view, accounts) : []), [view, accounts])
  const addableAgents = useMemo(
    () => groups.filter(group => group.installed && group.canAdd).map(group => group.agent),
    [groups],
  )
  const canLoginByRoute = useMemo(() => {
    const map = new Map()
    for (const group of groups) {
      if (group.canLogin) map.set(group.agent.route, true)
    }
    return map
  }, [groups])

  const totalAccounts = useMemo(
    () => groups.reduce((sum, group) => sum + group.accounts.length, 0),
    [groups],
  )
  const hasNamedProfiles = useMemo(
    () => groups.some(group => group.accounts.length > 1),
    [groups],
  )
  const showSearch = totalAccounts >= 5 || hasNamedProfiles || query.trim() !== ''
  const queryTokens = useMemo(
    () => query.trim().toLowerCase().split(/\s+/).filter(Boolean),
    [query],
  )

  // Prefetch quotas for every signed-in enabled quota-capable account as soon as
  // Settings → Models → Local agents loads.
  const { quotaRoutes, initialQuotas } = useMemo(() => {
    const routes = []
    const initial = {}
    for (const group of groups) {
      for (const account of group.accounts) {
        if (account.enabled === false) continue
        const profile = account.profile
        const supportsQuota = account.isGlobal
          ? group.agent.supportsQuota === true
          : account.available !== false && profile?.supportsQuota === true
        if (!supportsQuota || account.signedIn === false) continue
        routes.push(account.route)
        const snap = account.isGlobal ? (group.agent.quota ?? null) : (profile?.quota ?? null)
        if (snap !== null) initial[account.route] = snap
      }
    }
    return { quotaRoutes: routes, initialQuotas: initial }
  }, [groups])

  const { quotas, loadingByRoute, refreshOne, refreshRoutes } = useAutoQuotas(quotaRoutes, initialQuotas)
  refreshRoutesRef.current = refreshRoutes
  const [cooldownNow, setCooldownNow] = useState(() => Date.now())
  const currentNow = Math.max(cooldownNow, Date.now())
  const nextCooldownTick = useMemo(() => {
    let earliest = null
    for (const group of groups) {
      for (const account of group.accounts) {
        const eff = reconcileCooldownWithQuota(account.cooldown, quotas[account.route] ?? null, currentNow)
        if (eff?.coolingDown === true && typeof eff.cooldownUntil === 'number' && eff.cooldownUntil > currentNow) {
          const tickAt = nextCooldownTickMs(eff.cooldownUntil, currentNow)
          if (earliest === null || tickAt < earliest) earliest = tickAt
        }
      }
    }
    return earliest
  }, [groups, quotas, currentNow])

  useEffect(() => {
    if (nextCooldownTick === null) return undefined
    const delay = Math.min(Math.max(50, nextCooldownTick - Date.now() + 50), 2_147_483_647)
    const timer = setTimeout(() => setCooldownNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [nextCooldownTick])

  const refresh = () => {
    if (readOnly) return Promise.resolve(null)
    return load('local-agent-refresh').then((next) => {
      if (next === null) return null
      const dropped = droppedRoutesRef.current
      const freshRoutes = quotaEligibleRoutesOf(next).filter(route => !dropped.has(route))
      invalidateClientQuotas([...new Set([...quotaRoutes, ...freshRoutes, ...dropped])])
      refreshRoutes(freshRoutes, true)
      return next
    })
  }

  const reloadAfterAccountChange = (route, { refetch = true } = {}) => {
    if (refetch) droppedRoutesRef.current.delete(route)
    else droppedRoutesRef.current.add(route)
    invalidateClientQuotas([route])
    return load('local-agents').then((next) => {
      if (next !== null && refetch && !droppedRoutesRef.current.has(route) && quotaEligibleRoutesOf(next).includes(route)) {
        refreshRoutes([route], true)
      }
      return next
    })
  }

  const refreshSingleAccount = (account) => {
    if (readOnly || refreshingRoutes.has(account.route)) return
    setRefreshingRoutes((prev) => {
      const next = new Set(prev)
      next.add(account.route)
      return next
    })
    void run(call('local-agent-account-refresh', { route: account.route }))
      .then((ok) => {
        if (ok) return reloadAfterAccountChange(account.route, { refetch: true })
        return null
      })
      .finally(() => {
        setRefreshingRoutes((prev) => {
          if (!prev.has(account.route)) return prev
          const next = new Set(prev)
          next.delete(account.route)
          return next
        })
      })
  }

  const toggleAccountEnabled = (account, nextEnabled) => {
    if (readOnly) return
    const endpoint = account.isGlobal ? 'local-agent-global-update' : 'local-agent-profile-update'
    void run(call(endpoint, { route: account.route, enabled: nextEnabled })).then((ok) => {
      if (ok) void reloadAfterAccountChange(account.route, { refetch: nextEnabled })
    })
  }

  const clearCooldown = (account) => {
    if (readOnly) return
    void run(call('local-agent-cooldown-clear', { route: account.route })).then((ok) => {
      if (ok) void reloadAfterAccountChange(account.route, { refetch: true })
    })
  }

  const moveProfile = (group, profileId, delta) => {
    if (readOnly || queryTokens.length > 0) return
    if (typeof profileId !== 'string' || profileId === '' || !Number.isInteger(delta) || delta === 0) return
    void run(call('local-agent-profile-reorder', { baseRoute: group.agent.route, id: profileId, delta })).then((ok) => {
      if (ok) void load('local-agents')
    })
  }

  const handleProfileAdd = (payload, { signInAfter = false } = {}) => call('local-agent-profile-add', payload).then((created) => {
    if (signInAfter && typeof created?.route === 'string' && created.route !== '') {
      setQuery('')
      setAutoLoginRoute(created.route)
    }
    return load('local-agents')
  })

  if (view === null) {
    return h('section', { className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' }, h('h3', null, t('Detected agents'))),
      h('div', { className: 'bt-set-card' },
        failed
          ? h('div', { className: 'bt-set-row' },
              h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load local agents.')),
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void load('local-agents') }, t('Try again')))
          : h('div', { className: 'bt-set-row' },
              h('span', { className: 'bt-set-hint', role: 'status' }, t('Checking local agents…')))))
  }
  if (view.available === false) return h('p', { className: 'bt-set-hint' }, t('This DSH cannot register local agent routes.'))

  // The first click arms, the second acts; leaving the button disarms.
  const confirmed = (key) => {
    if (readOnly) return false
    if (armedRemove !== key) { setArmedRemove(key); return false }
    setArmedRemove(null)
    return true
  }
  const disarm = (key) => { if (armedRemove === key) setArmedRemove(null) }

  const renderAccountRow = (group, account, { grouped = false, namedIndex = -1, namedCount = 0 } = {}) => {
    const profile = account.profile
    const key = profile === undefined ? null : `profile:${account.route}`
    const globalEditKey = profile === undefined ? `global:${account.route}` : null
    if (key !== null && editing === key && !readOnly) {
      return h(ProfileForm, {
        key,
        initial: profile,
        detected: [group.agent],
        canLoginByRoute,
        close: closeEditFor(activeEditToken),
        submit: payload => call('local-agent-profile-update', payload).then(() => reloadAfterAccountChange(account.route)),
      })
    }
    if (globalEditKey !== null && editing === globalEditKey && !readOnly) {
      return h(GlobalAccountForm, {
        key: globalEditKey,
        account,
        close: closeEditFor(activeEditToken),
        submit: payload => call('local-agent-global-update', payload).then(() => reloadAfterAccountChange(account.route)),
      })
    }
    const logoutKey = `logout:${account.route}`
    const supportsQuota = account.enabled !== false && (account.isGlobal
      ? group.agent.supportsQuota === true
      : account.available !== false && profile?.supportsQuota === true) && account.signedIn !== false
    const liveQuota = supportsQuota ? (quotas[account.route] ?? null) : null
    const effectiveCooldown = reconcileCooldownWithQuota(account.cooldown, liveQuota, currentNow)
    const effectiveAccount = effectiveCooldown === account.cooldown
      ? account
      : { ...account, cooldown: effectiveCooldown }
    const refsLoading = checkingRemoveRoute === account.route || (accountsLoading && account.refs == null)
    const refsUnknown = !refsLoading && account.refs == null
    const row = h(AccountRow, {
      key: account.route,
      account: effectiveAccount,
      grouped,
      readOnly,
      quota: liveQuota,
      refreshing: refreshingRoutes.has(account.route),
      autoOpenLogin: autoLoginRoute === account.route,
      onAutoLoginConsumed: () => setAutoLoginRoute(prev => (prev === account.route ? null : prev)),
      armedRemove: key !== null && armedRemove === key,
      referencesLoading: refsLoading,
      referencesUnknown: refsUnknown,
      armedLogout: armedRemove === logoutKey,
      onEdit: !readOnly ? () => { setArmedRemove(null); openEdit(key ?? globalEditKey) } : undefined,
      onRemove: key !== null ? () => {
        if (armedRemove === key) {
          if (refsLoading) return
          if (confirmed(key)) {
            const payload = {
              route: account.route,
              ...(account.refs != null ? { expectedRefs: account.refs } : {}),
            }
            void run(call('local-agent-profile-remove', payload)).then((ok) => {
              if (ok) void reloadAfterAccountChange(account.route, { refetch: false })
              else if (!accountsUnsupported) {
                setArmedRemove(key)
                setCheckingRemoveRoute(account.route)
                void loadAccounts().finally(() => {
                  setCheckingRemoveRoute(cur => (cur === account.route ? null : cur))
                })
              }
            })
          }
          return
        }
        setArmedRemove(key)
        if (!accountsUnsupported) {
          setCheckingRemoveRoute(account.route)
          void loadAccounts().finally(() => {
            setCheckingRemoveRoute(cur => (cur === account.route ? null : cur))
          })
        }
      } : undefined,
      onLogout: () => { if (confirmed(logoutKey)) void run(call('local-agent-logout', { route: account.route })).then((ok) => { if (ok) void reloadAfterAccountChange(account.route, { refetch: false }) }) },
      onToggleEnabled: !readOnly ? (next => toggleAccountEnabled(account, next)) : undefined,
      onRefreshAccount: !readOnly && accounts !== null ? (() => refreshSingleAccount(account)) : undefined,
      onClearCooldown: !readOnly && effectiveCooldown?.coolingDown === true && effectiveCooldown?.source !== 'quota-probe'
        ? (() => clearCooldown(effectiveAccount))
        : undefined,
      onDuplicate: !readOnly && profile !== undefined && group.canAdd ? (() => { setArmedRemove(null); openEdit(`profile:dup:${account.route}`) }) : undefined,
      onMoveUp: !readOnly && queryTokens.length === 0 && profile !== undefined && namedIndex > 0 ? (() => moveProfile(group, profile.id, -1)) : undefined,
      onMoveDown: !readOnly && queryTokens.length === 0 && profile !== undefined && namedIndex >= 0 && namedIndex < namedCount - 1 ? (() => moveProfile(group, profile.id, 1)) : undefined,
      onBlurRemove: () => { disarm(key); disarm(logoutKey) },
      onChanged: () => { void reloadAfterAccountChange(account.route) },
      onLoginOpenChange: (isOpen) => setLoginOpenRoutes((prev) => {
        const has = prev.has(account.route)
        if (isOpen === has) return prev
        const next = new Set(prev)
        if (isOpen) next.add(account.route)
        else next.delete(account.route)
        return next
      }),
    })
    const paths = uniquePaths([account.path, account.configDir])
    if (!supportsQuota && paths.length === 0) return row
    return h(QuotaHoverRow, {
      key: account.route,
      route: account.route,
      supportsQuota,
      initialQuota: account.isGlobal ? (group.agent.quota ?? null) : (profile?.quota ?? null),
      quota: liveQuota,
      loading: supportsQuota ? loadingByRoute[account.route] === true : false,
      onRefresh: supportsQuota ? () => { void Promise.resolve(refreshOne(account.route)).then(() => load('local-agents')) } : undefined,
      paths,
      disabled: loginOpenRoutes.has(account.route),
    }, row)
  }

  const renderGroupCard = (group) => {
    const version = shortVersion(group.agent.version)
    const addKey = `profile:new:${group.agent.route}`
    const namedAccounts = group.accounts.filter(item => !item.isGlobal && item.profile)
    const dupMatch = typeof editing === 'string' && editing.startsWith('profile:dup:')
      ? group.accounts.find(item => `profile:dup:${item.route}` === editing)
      : null
    const summaryParts = [
      group.accounts.length > 1 ? t('{count} accounts', { count: group.accounts.length }) : null,
      group.failoverReady ? t('Auto-failover') : null,
    ].filter(Boolean).join(' · ')

    return h('div', { key: `group:${group.agent.route}`, className: 'bt-set-card bt-la-group' },
      h('div', { className: 'bt-la-group-head' },
        h(AgentLogo, { route: group.agent.route, name: group.agent.name, size: 24, className: 'bt-cli-logo bt-la-group-logo' }),
        h('div', { className: 'bt-la-group-title' },
          h('span', { className: 'bt-la-group-name' }, group.agent.name),
          version ? h('span', { className: 'bt-la-ver', title: version }, version) : null,
          summaryParts ? h('span', { className: 'bt-la-group-meta' }, summaryParts) : null),
        group.canAdd && editing !== addKey && !dupMatch
          ? h('button', {
            type: 'button',
            className: 'bt-soft bt-soft-sm bt-with-icon',
            disabled: readOnly,
            'aria-label': t('Add account'),
            onClick: () => { if (!readOnly) { setArmedRemove(null); openEdit(addKey) } },
          }, h(PlusIcon), t('Add account'))
          : null),
      h('div', { className: 'bt-la-group-body' },
        group.accounts.map((account) => {
          const namedIndex = !account.isGlobal && account.profile
            ? namedAccounts.findIndex(item => item.route === account.route)
            : -1
          return renderAccountRow(group, account, { grouped: true, namedIndex, namedCount: namedAccounts.length })
        }),
        editing === addKey && !readOnly && group.canAdd
          ? h(ProfileForm, {
            key: addKey,
            presetBaseRoute: group.agent.route,
            detected: addableAgents,
            canLoginByRoute,
            close: closeEditFor(activeEditToken),
            submit: handleProfileAdd,
          })
          : null,
        dupMatch && !readOnly && group.canAdd
          ? h(ProfileForm, {
            key: `dup:${dupMatch.route}`,
            duplicateFrom: dupMatch,
            presetBaseRoute: group.agent.route,
            detected: addableAgents,
            canLoginByRoute,
            close: closeEditFor(activeEditToken),
            submit: handleProfileAdd,
          })
          : null))
  }

  // Partition unfiltered groups into stable outer cards first so filtering out
  // a preceding single-account CLI never changes a sibling card's React key or
  // unmounts an account row with an active LoginPanel or an unsaved edit/add form.
  const isAccountPinned = account => loginOpenRoutes.has(account.route)
    || editing === `profile:${account.route}`
    || editing === `global:${account.route}`
    || editing === `profile:dup:${account.route}`
  const orderedBlocks = []
  let simpleRun = []
  const flushSimpleRun = () => {
    if (simpleRun.length === 0) return
    const batch = simpleRun
    simpleRun = []
    const cardKey = `simple:${batch[0].agent.route}`
    const filteredBatch = queryTokens.length === 0
      ? batch
      : batch
        .map(group => ({
          ...group,
          accounts: group.accounts.filter(account => isAccountPinned(account) || matchesAccountQuery(group, account, queryTokens)),
        }))
        .filter(group => group.accounts.length > 0)
    if (filteredBatch.length === 0) return
    orderedBlocks.push(h('div', { key: cardKey, className: 'bt-set-card' },
      filteredBatch.map(group => h(Fragment, { key: group.agent.route },
        group.accounts.map(account => renderAccountRow(group, account, { grouped: false }))))))
  }
  for (const group of groups) {
    if (group.multiAccount) {
      flushSimpleRun()
      const addingInGroup = editing === `profile:new:${group.agent.route}`
      const filteredGroup = queryTokens.length === 0
        ? group
        : {
          ...group,
          accounts: group.accounts.filter(account => isAccountPinned(account) || matchesAccountQuery(group, account, queryTokens)),
        }
      if (filteredGroup.accounts.length > 0 || addingInGroup) orderedBlocks.push(renderGroupCard(filteredGroup))
    } else {
      simpleRun.push(group)
    }
  }
  flushSimpleRun()

  return [
    h('section', { key: 'found', className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Detected agents')),
        h('div', { className: 'bt-la-sec-actions' },
          addableAgents.length > 0 && editing !== 'profile:new'
            ? h('button', {
              type: 'button',
              className: 'bt-soft bt-soft-sm bt-with-icon',
              disabled: readOnly,
              'aria-label': t('Add account'),
              onClick: () => { if (!readOnly) { setArmedRemove(null); openEdit('profile:new') } },
            }, h(PlusIcon), t('Add account'))
            : null,
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: refresh }, t('Refresh')))),
      showSearch
        ? h(SearchInput, {
          value: query,
          onChange: setQuery,
          placeholder: t('Filter accounts…'),
          label: t('Filter accounts'),
          className: 'bt-la-search',
        })
        : null,
      accountsError
        ? h('div', { className: 'bt-set-card' },
          h('div', { className: 'bt-set-row' },
            h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load account details.')),
            h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void loadAccounts() }, t('Try again'))))
        : null,
      editing === 'profile:new' && !readOnly && addableAgents.length > 0
        ? h('div', { className: 'bt-set-card' },
          h(ProfileForm, {
            key: 'profile:new',
            detected: addableAgents,
            canLoginByRoute,
            close: closeEditFor(activeEditToken),
            submit: handleProfileAdd,
          }))
        : null,
      groups.length === 0 && editing !== 'profile:new'
        ? h('div', { className: 'bt-set-card' },
          h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No agent CLIs found'))))
        : null,
      groups.length > 0 && orderedBlocks.length === 0 && editing !== 'profile:new'
        ? h('div', { className: 'bt-set-card' },
          h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No matching accounts.'))))
        : null,
      orderedBlocks.length > 0
        ? h('div', { className: 'bt-la-groups' }, orderedBlocks)
        : null),
    h('section', { key: 'custom', className: 'bt-set-section' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Custom agents')),
        editing === 'new' ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: readOnly, 'aria-label': t('Add agent'), 'data-tour': 'la-add', onClick: () => { if (!readOnly) { setArmedRemove(null); openEdit('new') } } }, h(PlusIcon), t('Add agent'))),
      h('div', { className: 'bt-set-card' },
        view.custom.length === 0 && editing !== 'new'
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No custom agents yet.')))
          : null,
        view.custom.map(agent => (editing === agent.id && !readOnly
          ? h(AgentForm, { key: agent.id, initial: agent, close: closeEditFor(activeEditToken), submit: payload => call('local-agent-update', { id: agent.id, ...payload }).then(() => load('local-agents')) })
          : h(CustomAgentRow, {
            key: agent.id,
            agent,
            readOnly,
            armed: armedRemove === agent.id,
            onEdit: () => { if (!readOnly) { setArmedRemove(null); openEdit(agent.id) } },
            onRemove: () => {
              if (readOnly) return
              if (armedRemove !== agent.id) { setArmedRemove(agent.id); return }
              setArmedRemove(null)
              void run(call('local-agent-remove', { id: agent.id })).then(() => load('local-agents'))
            },
            onBlurRemove: () => { if (armedRemove === agent.id) setArmedRemove(null) },
          }))),
        editing === 'new'
          ? h(AgentForm, { key: 'new', close: closeEditFor(activeEditToken), submit: payload => call('local-agent-add', payload).then(() => load('local-agents')) })
          : null)),
  ]
}
