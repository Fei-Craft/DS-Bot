// The Local agents page: the agent CLIs found on this machine with their Global login
// and named accounts, and custom ACP agents the user added. A Bot runs on one of these
// when the user chooses it: on the Create Bot form, or later under Runs on in the Bot's
// settings.
import { createElement as h, useEffect, useId, useRef, useState } from 'react'
import { AgentLogo, shortVersion } from './agent-cards.js'
import { AccountRow, accountGroups, signedInOf } from './local-agent-accounts.js'
import { PlusIcon, TrashIcon } from './icons.js'
import { call } from './api.js'
import { dateLocale, t } from './i18n.js'
import { SelectMenu } from './ui/controls.js'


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

function ProfileForm({ initial, detected, submit, close }) {
  const [baseRoute, setBaseRoute] = useState(initial?.baseRoute ?? detected[0]?.route ?? '')
  const [name, setName] = useState(initial?.name ?? '')
  const [configDir, setConfigDir] = useState(initial?.customConfigDir ?? '')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const savingRef = useRef(false)
  const isEdit = Boolean(initial)
  const selectedBaseRoute = isEdit
    ? initial.baseRoute
    : (detected.some(item => item.route === baseRoute) ? baseRoute : (detected[0]?.route ?? ''))
  const canSave = !saving && (isEdit || selectedBaseRoute !== '')
  const save = () => {
    if (savingRef.current || !canSave) return
    savingRef.current = true
    setSaving(true)
    setError('')
    const payload = isEdit
      ? { route: initial.route, name, configDir: configDir.trim() === '' ? null : configDir.trim() }
      : { baseRoute: selectedBaseRoute, name, ...(configDir.trim() === '' ? {} : { configDir: configDir.trim() }) }
    submit(payload)
      .then(() => close())
      .catch((failure) => {
        savingRef.current = false
        setSaving(false)
        setError(failure?.message ?? String(failure))
      })
  }
  return h('div', { className: 'bt-set-form' },
    h('div', { className: 'bt-set-form-row' },
      isEdit
        ? h('label', { className: 'bt-set-field' },
          h('span', null, t('Agent')),
          h('input', { className: 'bt-input', value: detected.find(item => item.route === initial.baseRoute)?.name ?? initial.baseRoute, disabled: true }))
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
        h('input', { className: 'bt-input', value: name, autoFocus: true, disabled: saving, placeholder: 'Work', maxLength: 32, onChange: event => setName(event.target.value) }))),
    h('label', { className: 'bt-set-field' },
      h('span', null, t('Config folder')),
      h('input', { className: 'bt-input bt-la-code-input', value: configDir, disabled: saving, placeholder: t('Default folder'), spellCheck: false, onChange: event => setConfigDir(event.target.value) })),
    error ? h('div', { className: 'bt-error', role: 'alert' }, error) : null,
    h('div', { className: 'bt-set-actions bt-set-form-foot' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: saving, onClick: close }, t('Cancel')),
      h('button', { type: 'button', className: 'bt-send bt-soft-sm', disabled: !canSave, onClick: save }, saving ? t('Saving…') : t('Save'))))
}

// A detected agent's row: logo, name + version, path, and sign-in state. An agent that is
// already signed in or has no sign-in of its own shows no Sign in button; a CLI without a
// guided sign-in copies its command, and the copy result stays visible (#1083).
export function AgentSignInRow({ agent, account = null, ...rest }) {
  return h(AccountRow, {
    ...rest,
    account: account ?? {
      route: agent.route,
      isGlobal: true,
      title: agent.name,
      name: agent.name,
      version: agent.version,
      path: agent.path,
      signIn: agent.signIn,
      signedIn: signedInOf(agent.signedIn),
    },
  })
}

function GroupHead({ agent, installed, canAdd, readOnly, onAdd }) {
  const version = shortVersion(agent.version)
  return h('div', { className: 'bt-set-row bt-la-row' },
    h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
    h('div', { className: 'bt-set-copy bt-la-copy' },
      h('span', { className: 'bt-la-head' },
        h('span', { className: 'bt-la-name' }, agent.name),
        version ? h('span', { className: 'bt-la-ver' }, version) : null),
      agent.path ? h('span', { className: 'bt-la-path' }, agent.path) : null),
    installed && canAdd ? h('div', { className: 'bt-set-control bt-la-actions' },
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: readOnly, 'aria-label': t('Add account'), onClick: onAdd }, h(PlusIcon), t('Add account'))) : null)
}

function QuotaPanel({ result, loading, refresh, id }) {
  const locale = dateLocale()
  const datetime = new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short' })
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumSignificantDigits: 3 })
  const time = (label, at) => h('time', { dateTime: new Date(at).toISOString() }, t(label, { time: datetime.format(at) }))
  const failed = result?.status === 'error'
  return h('div', { id, className: 'bt-la-quota', hidden: result === null && !loading },
    h('div', { className: 'bt-la-quota-head' },
      h('div', { className: 'bt-set-hint', role: 'status' },
        loading ? t('Checking quota…')
          : result?.status === 'unsupported'
            ? (result.unsupportedReason === 'unavailable' ? t('Quota is unavailable.') : t('Quota is not supported.'))
            : result?.fetchedAt != null ? time('Last checked: {time}', result.fetchedAt)
              : null),
      h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: loading, onClick: refresh },
        failed ? t('Try again') : t('Refresh quota'))),
    !loading && failed ? h('div', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not check quota.')) : null,
    !loading && result?.status === 'ok'
      ? result.groups.length === 0
        ? h('div', { className: 'bt-set-hint' }, t('No quota data reported.'))
        : result.groups.map(({ label, description, windows }, index) => h('div', { key: index, className: 'bt-la-quota-group' },
            h('h4', { className: 'bt-la-quota-label' }, label ?? t('Unnamed model')),
            description ? h('div', { className: 'bt-set-hint' }, description) : null,
            h('ul', { className: 'bt-la-quota-windows' }, windows.map(({ window, remainingFraction, resetAt, disabled }, at) => h('li', { key: at },
              h('span', null, window === 'weekly' ? t('Weekly quota') : window === '5h' ? t('5-hour quota') : window),
              h('span', { className: !disabled && remainingFraction === 0 ? 'bt-danger' : undefined },
                disabled ? t('Quota disabled') : remainingFraction === null ? t('Remaining quota unknown')
                  : remainingFraction === 0 ? t('Quota exhausted') : t('{percent} remaining', { percent: percent.format(remainingFraction) })),
              resetAt != null ? h('span', { className: 'bt-set-hint' }, time('Resets: {time}', resetAt)) : null)))))
      : null)
}

// Quota is read from the CLI's own login, so its button sits on the Global row.
function QuotaRow({ agent, render }) {
  const id = useId()
  const [result, setResult] = useState(null)
  const [loading, setLoading] = useState(false)
  const pending = useRef(false)
  const open = loading || result !== null
  const check = async (refresh = false) => {
    if (pending.current) return
    pending.current = true
    setLoading(true)
    try {
      setResult(await call('local-agent-quota', { route: agent.route, ...(refresh ? { refresh: true } : {}) }))
    } catch {
      setResult({ status: 'error' })
    } finally {
      pending.current = false
      setLoading(false)
    }
  }
  return h('div', null,
    render(h('button', {
      type: 'button', className: 'bt-soft bt-soft-sm', disabled: loading,
      'aria-controls': id, 'aria-expanded': open,
      onClick: () => { if (open) setResult(null); else void check() },
    }, open ? t('Hide quota') : t('View quota'))),
    h(QuotaPanel, { result, loading, id, refresh: () => void check(true) }))
}

export function LocalAgentsPage({ run, readOnly = false }) {
  const [view, setView] = useState(null)
  const [editing, setEditing] = useState(null) // 'new' | custom.id | 'profile:new:' + base route | 'profile:' + route
  const [armedRemove, setArmedRemove] = useState(null) // custom.id | 'profile:' + route | 'logout:' + route
  const [failed, setFailed] = useState(false)
  const [accounts, setAccounts] = useState(null)
  const [accountsError, setAccountsError] = useState(false)
  const accountsSeq = useRef(0)
  // run() reports a failure and resolves to whether it worked, so the page's
  // data is taken from the call itself.
  // Only a host that does not know the endpoint falls back to the copy-command sign-in; any
  // other failure is shown, so a CLI with guided sign-in is never quietly downgraded.
  const loadAccounts = () => {
    const mine = ++accountsSeq.current
    return call('local-agent-accounts').then((next) => {
      if (mine !== accountsSeq.current) return
      setAccounts(next)
      setAccountsError(false)
    }, (failure) => {
      if (mine !== accountsSeq.current) return
      setAccounts(null)
      setAccountsError(failure?.code !== 'bot/not-found' && failure?.code !== 'HTTP_404')
    })
  }
  const load = (endpoint) => {
    setFailed(false)
    return run(call(endpoint).then((next) => {
      setView(next)
      setFailed(false)
      void loadAccounts()
    }, (err) => { setFailed(true); throw err }))
  }
  const refresh = () => load('local-agent-refresh')
  useEffect(() => { void load('local-agents') }, [])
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
  const groups = accountGroups(view, accounts)
  const reload = () => { void load('local-agents') }
  // The first click arms, the second acts; leaving the button disarms.
  const confirmed = (key) => {
    if (readOnly) return false
    if (armedRemove !== key) { setArmedRemove(key); return false }
    setArmedRemove(null)
    return true
  }
  const disarm = (key) => { if (armedRemove === key) setArmedRemove(null) }
  const accountRows = (group, account) => {
    const profile = account.profile
    const key = profile === undefined ? null : `profile:${account.route}`
    if (key !== null && editing === key && !readOnly) {
      return h(ProfileForm, {
        key,
        initial: profile,
        detected: [group.agent],
        close: () => setEditing(null),
        submit: payload => call('local-agent-profile-update', payload).then(() => load('local-agents')),
      })
    }
    const logoutKey = `logout:${account.route}`
    const row = quotaAction => h(AccountRow, {
      key: account.route,
      account,
      grouped: true,
      readOnly,
      quotaAction,
      armedRemove: key !== null && armedRemove === key,
      armedLogout: armedRemove === logoutKey,
      onEdit: () => { if (!readOnly) { setArmedRemove(null); setEditing(key) } },
      onRemove: () => { if (confirmed(key)) void run(call('local-agent-profile-remove', { route: account.route })).then(reload) },
      onLogout: () => { if (confirmed(logoutKey)) void run(call('local-agent-logout', { route: account.route })).then(reload) },
      onBlurRemove: () => { disarm(key); disarm(logoutKey) },
      onChanged: reload,
    })
    return account.isGlobal && group.agent.supportsQuota === true
      ? h(QuotaRow, { key: account.route, agent: group.agent, render: row })
      : row()
  }
  const renderGroup = (group) => {
    const { agent } = group
    // A CLI with only its Global login and no way to add accounts stays one plain row.
    if (group.installed && group.accounts.length === 1 && !group.canAdd) {
      const [account] = group.accounts
      const row = quotaAction => h(AgentSignInRow, {
        key: agent.route,
        agent,
        account: { ...account, title: agent.name },
        readOnly,
        quotaAction,
        armedLogout: armedRemove === `logout:${account.route}`,
        onLogout: () => { if (confirmed(`logout:${account.route}`)) void run(call('local-agent-logout', { route: account.route })).then(reload) },
        onBlurRemove: () => disarm(`logout:${account.route}`),
        onChanged: reload,
      })
      return agent.supportsQuota === true ? h(QuotaRow, { key: agent.route, agent, render: row }) : row()
    }
    const addKey = `profile:new:${agent.route}`
    return [
      h(GroupHead, {
        key: `head:${agent.route}`,
        agent,
        installed: group.installed,
        canAdd: group.canAdd && editing !== addKey,
        readOnly,
        onAdd: () => { if (!readOnly) { setArmedRemove(null); setEditing(addKey) } },
      }),
      ...group.accounts.map(account => accountRows(group, account)),
      editing === addKey && !readOnly
        ? h(ProfileForm, {
          key: addKey,
          detected: [agent],
          close: () => setEditing(null),
          submit: payload => call('local-agent-profile-add', payload).then(() => load('local-agents')),
        })
        : null,
    ]
  }
  return [
    h('section', { key: 'found', className: 'bt-set-section', 'data-tour': 'la-detected' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Detected agents')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: refresh }, t('Refresh'))),
      h('div', { className: 'bt-set-card' },
        accountsError ? h('div', { className: 'bt-set-row' },
          h('span', { className: 'bt-set-hint bt-danger', role: 'alert' }, t('Could not load account details.')),
          h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => void loadAccounts() }, t('Try again'))) : null,
        groups.length === 0 ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No agent CLIs found'))) : null,
        groups.map(renderGroup))),
    h('section', { key: 'custom', className: 'bt-set-section' },
      h('div', { className: 'bt-la-sec-head' },
        h('h3', null, t('Custom agents')),
        editing === 'new' ? null : h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-with-icon', disabled: readOnly, 'aria-label': t('Add agent'), 'data-tour': 'la-add', onClick: () => { if (!readOnly) { setArmedRemove(null); setEditing('new') } } }, h(PlusIcon), t('Add agent'))),
      h('div', { className: 'bt-set-card' },
        view.custom.length === 0 && editing !== 'new'
          ? h('div', { className: 'bt-set-row' }, h('span', { className: 'bt-set-hint' }, t('No custom agents yet.')))
          : null,
        view.custom.map(agent => (editing === agent.id && !readOnly
          ? h(AgentForm, { key: agent.id, initial: agent, close: () => setEditing(null), submit: payload => call('local-agent-update', { id: agent.id, ...payload }).then(() => load('local-agents')) })
          : h('div', { key: agent.id, className: 'bt-set-row bt-la-row' },
            h(AgentLogo, { route: agent.route, name: agent.name, size: 32, className: 'bt-cli-logo bt-la-logo' }),
            h('div', { className: 'bt-set-copy bt-la-copy' },
              h('span', { className: 'bt-la-head' }, h('span', { className: 'bt-la-name' }, agent.name)),
              h('span', { className: 'bt-la-path' }, [agent.command, ...(agent.args ?? [])].join(' '))),
            h('div', { className: 'bt-set-control bt-la-actions' },
              h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: readOnly, onClick: () => { if (!readOnly) { setArmedRemove(null); setEditing(agent.id) } } }, t('Edit')),
              h('button', {
                type: 'button',
                disabled: readOnly,
                className: armedRemove === agent.id ? 'bt-soft bt-soft-sm bt-danger bt-la-armed' : 'bt-soft bt-soft-sm bt-danger',
                'aria-label': armedRemove === agent.id ? t('Click again to remove') : t('Remove'),
                onClick: () => {
                  if (readOnly) return
                  if (armedRemove !== agent.id) { setArmedRemove(agent.id); return }
                  setArmedRemove(null)
                  void run(call('local-agent-remove', { id: agent.id })).then(() => load('local-agents'))
                },
                onBlur: () => { if (armedRemove === agent.id) setArmedRemove(null) },
              }, armedRemove === agent.id ? t('Remove?') : h(TrashIcon)))))),
        editing === 'new'
          ? h(AgentForm, { key: 'new', close: () => setEditing(null), submit: payload => call('local-agent-add', payload).then(() => load('local-agents')) })
          : null)),
  ]
}
