// Local agent discovery, CLI logos, CLI pickers and the engine-switch confirmation shared
// by Create Bot, Bot details and Bot settings.
import { createElement as h, Fragment, useEffect, useRef, useState } from 'react'
import { agentAvatar, isLocalRoute, routeOf } from '../shared/agent-routes.js'
import { call } from './api.js'
import { runModeNotes } from './bot-draft.js'
import { CheckIcon } from './icons.js'
import { Segmented } from './motion.js'
import { t } from './i18n.js'

const MenuCaret = () => h('svg', { className: 'bt-model-caret', width: 12, height: 12, viewBox: '0 0 20 20', fill: 'none', stroke: 'currentColor', strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': true }, h('path', { d: 'M5.5 8l4.5 4.5L14.5 8' }))

const localModelLabel = model => (model.id === 'default' && isLocalRoute(model.ref) ? t('CLI default') : model.name)

// Stable invalidation key derived from live roster revision + local-agent catalog entries
// so open model pickers immediately reload when another client or external adoption
// disables, renames, adds, or removes a local-agent account.
export function localAgentsInvalidationKey(roster) {
  if (!roster || typeof roster !== 'object') return ''
  const rev = roster.revision ?? ''
  const seen = new Set()
  const parts = []
  for (const model of Array.isArray(roster.models) ? roster.models : []) {
    if (!isLocalRoute(model?.ref)) continue
    const entry = `${routeOf(model.ref)}:${model.providerName ?? ''}`
    if (seen.has(entry)) continue
    seen.add(entry)
    parts.push(entry)
  }
  return `${rev}#${parts.join('|')}`
}

// The CLIs found on this machine and the custom agents, read when the list is about to show.
export function useLocalAgents(wanted, invalidationKey = '') {
  const [view, setView] = useState(null)
  const [accounts, setAccounts] = useState(null)
  const [scanning, setScanning] = useState(false)
  const genRef = useRef(0)
  const load = (endpoint) => {
    const mine = ++genRef.current
    setScanning(true)
    return call(endpoint)
      .then((next) => {
        if (genRef.current !== mine) return
        setView(next)
        // Best-effort computer-only identity enrichment; silently ignored on paired remote devices.
        void call('local-agent-accounts').then(
          (rich) => { if (genRef.current === mine) setAccounts(rich) },
          () => {},
        )
      })
      .catch(() => { if (genRef.current === mine) setView(prev => prev ?? { detected: [], profiles: [], custom: [] }) })
      .finally(() => { if (genRef.current === mine) setScanning(false) })
  }
  useEffect(() => {
    if (wanted) void load('local-agents')
    return () => { genRef.current += 1 }
  }, [wanted, invalidationKey])
  const richByRoute = new Map()
  for (const item of (Array.isArray(accounts) ? accounts : (accounts?.accounts ?? []))) {
    const route = item?.route ?? (item?.profileId ? `${item.baseRoute}@${item.profileId}` : item?.baseRoute)
    if (typeof route === 'string' && route !== '') richByRoute.set(route, item)
  }
  const mapProfile = (profile) => {
    const rich = richByRoute.get(profile.route)
    return {
      route: profile.route,
      baseRoute: profile.baseRoute,
      profileId: profile.id,
      isProfile: true,
      name: profile.displayName ?? profile.name,
      version: profile.version,
      signIn: profile.signIn,
      signedIn: profile.signedIn,
      configDir: profile.configDir,
      accountLabel: rich?.accountLabel ?? null,
      plan: rich?.plan ?? null,
      cooldown: profile.cooldown ?? null,
    }
  }
  const agents = []
  const disabledRoutes = new Set(
    Array.isArray(view?.disabledRoutes)
      ? view.disabledRoutes.filter(route => typeof route === 'string' && route !== '')
      : [],
  )
  if (view !== null) {
    const allProfiles = view.profiles ?? []
    for (const profile of allProfiles) {
      if (profile?.enabled === false && typeof profile.route === 'string') disabledRoutes.add(profile.route)
    }
    const enabledProfiles = allProfiles.filter(profile => profile.available !== false && profile.enabled !== false)
    const placedProfiles = new Set()
    for (const agent of view.detected ?? []) {
      if (agent.enabled === false) {
        if (typeof agent.route === 'string') disabledRoutes.add(agent.route)
      } else {
        const rich = richByRoute.get(agent.route)
        agents.push({
          ...agent,
          name: agent.displayName ?? agent.name,
          accountLabel: rich?.accountLabel ?? null,
          plan: rich?.plan ?? null,
        })
      }
      for (const profile of enabledProfiles) {
        if (profile.baseRoute !== agent.route) continue
        placedProfiles.add(profile.route)
        agents.push(mapProfile(profile))
      }
    }
    for (const profile of enabledProfiles) {
      if (!placedProfiles.has(profile.route)) agents.push(mapProfile(profile))
    }
    for (const agent of view.custom ?? []) {
      if (agent.available !== false) {
        agents.push({ route: agent.route, name: agent.name, command: agent.command, args: agent.args, signedIn: null })
      }
    }
  }
  return { agents, disabledRoutes, known: view !== null, scanning, refresh: () => load('local-agent-refresh') }
}

// Strips a repeated CLI name ("codex-cli 0.166.0") and trailing build hash ("(91c3aec)")
// from a `--version` line so it sits cleanly beside the agent's name.
export const shortVersion = (version) => {
  if (!version) return ''
  // eslint-disable-next-line no-control-regex
  const clean = String(version).replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '').trim()
  if (/^(?:error|warn(?:ing)?):/iu.test(clean) || !/\d/.test(clean)) return ''
  return clean
    .replace(/\s*\([^)]*\)\s*$/u, '')
    .replace(/^[a-z][\w-]*\s+(?=v?\d)/iu, '')
    .trim()
}

export function AgentLogo({ route, name = '', size = 28, className = 'bt-cli-logo' }) {
  const logo = agentAvatar(route)?.image
  if (logo) return h('img', { className, src: logo, width: size, height: size, alt: '' })
  return h('span', { className: `${className} bt-cli-mono`, style: { width: size, height: size }, 'aria-hidden': true },
    (name.trim() || '?').slice(0, 2).toUpperCase())
}

const SIGNED_IN = { true: 'Signed in', false: 'Not signed in', null: 'Sign-in unknown' }

export const formatCooldownRemaining = (ms) => {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms <= 0) return 'now'
  const totalSeconds = Math.max(1, Math.ceil(ms / 1_000))
  if (totalSeconds < 60) return `${totalSeconds}s`
  const totalMinutes = Math.ceil(totalSeconds / 60)
  if (totalMinutes < 60) return `${totalMinutes}m`
  const hours = Math.floor(totalMinutes / 60)
  const minutes = totalMinutes % 60
  if (hours < 24) return minutes > 0 ? `${hours}h ${minutes}m` : `${hours}h`
  const days = Math.floor(hours / 24)
  const remHours = hours % 24
  return remHours > 0 ? `${days}d ${remHours}h` : `${days}d`
}

export const nextCooldownTickMs = (cooldownUntil, nowMs) => {
  const remaining = cooldownUntil - nowMs
  if (remaining <= 0) return nowMs
  const step = remaining <= 60_000 ? 1_000 : remaining < 24 * 60 * 60_000 ? 60_000 : 3_600_000
  const untilChange = ((remaining - 1) % step) + 1
  return nowMs + Math.min(remaining, untilChange)
}

export const liveCooldownOf = (cooldown, nowMs = Date.now()) => {
  if (cooldown?.coolingDown !== true) return null
  if (typeof cooldown.cooldownUntil === 'number' && Number.isFinite(cooldown.cooldownUntil)) {
    const remainingMs = cooldown.cooldownUntil - nowMs
    if (remainingMs <= 0) return null
    return { ...cooldown, remainingMs, remainingLabel: formatCooldownRemaining(remainingMs) }
  }
  return cooldown
}

export function useLiveCooldownNow(cooldowns) {
  const [tickNow, setTickNow] = useState(() => Date.now())
  const currentNow = Math.max(tickNow, Date.now())
  let earliest = null
  for (const cd of cooldowns ?? []) {
    if (cd?.coolingDown === true && typeof cd.cooldownUntil === 'number' && Number.isFinite(cd.cooldownUntil) && cd.cooldownUntil > currentNow) {
      const tickAt = nextCooldownTickMs(cd.cooldownUntil, currentNow)
      if (earliest === null || tickAt < earliest) earliest = tickAt
    }
  }
  useEffect(() => {
    if (earliest === null) return undefined
    const delay = Math.min(Math.max(50, earliest - Date.now() + 50), 2_147_483_647)
    const timer = setTimeout(() => setTickNow(Date.now()), delay)
    return () => clearTimeout(timer)
  }, [earliest])
  return currentNow
}

function cliMeta(agent, nowMs) {
  const liveCd = liveCooldownOf(agent.cooldown, nowMs)
  if (liveCd !== null) {
    const cd = t('Cooldown {time}', { time: liveCd.remainingLabel ?? '' }).trim()
    const extra = [cd, agent.accountLabel].filter(Boolean).join(' · ')
    return h('span', { className: 'bt-cli-meta', 'data-state': 'cooldown' },
      h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), extra)
  }
  if (agent.signedIn === true || agent.signedIn === false || agent.signIn) {
    const extra = [t(SIGNED_IN[agent.signedIn]), agent.accountLabel, agent.plan].filter(Boolean).join(' · ')
    return h('span', { className: 'bt-cli-meta', 'data-state': String(agent.signedIn) },
      h('i', { className: 'bt-cli-dot', 'aria-hidden': true }), extra)
  }
  const detail = shortVersion(agent.version) || [agent.command, ...(agent.args ?? [])].filter(Boolean).join(' ')
  return detail ? h('span', { className: 'bt-cli-meta' }, detail) : null
}

function CliCard({ agent, selected, onPick, actions, nowMs }) {
  const [copied, setCopied] = useState(false)
  const copySignIn = () => {
    void navigator.clipboard?.writeText(agent.signIn)?.catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }
  const canOpenSettings = agent.signedIn === false && !agent.signIn && Boolean(actions?.openSettings)
  return h('div', { className: agent.isProfile ? 'bt-cli bt-cli-profile' : 'bt-cli', 'data-selected': selected ? '' : undefined },
    h('button', { type: 'button', className: 'bt-cli-pick', 'aria-pressed': selected, onClick: onPick },
      h(AgentLogo, { route: agent.route, name: agent.name, size: 28 }),
      h('span', { className: 'bt-cli-copy' },
        h('span', { className: 'bt-cli-name' }, agent.name),
        cliMeta(agent, nowMs)),
      selected ? h('span', { className: 'bt-cli-check', 'aria-hidden': true }, h(CheckIcon)) : null),
    agent.signedIn === false && agent.signIn
      ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-cli-login', title: t('Copies the sign-in command'), onClick: copySignIn }, copied ? t('Copied') : t('Sign in'))
      : canOpenSettings
        ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm bt-cli-login', onClick: () => actions.openSettings('local-agents') }, t('Sign in'))
        : null)
}

// The cards, or what to do when this machine has none.
export function CliList({ agents, known, scanning, refresh, selected, onPick, actions }) {
  const nowMs = useLiveCooldownNow((agents ?? []).map(agent => agent?.cooldown))
  if (!known) return h('div', { className: 'bt-cli-none' }, h('div', { className: 'bt-empty' }, t('Looking for agent CLIs…')))
  if (agents.length === 0) {
    return h('div', { className: 'bt-cli-none' },
      h('div', { className: 'bt-empty' }, scanning ? t('Looking for agent CLIs…') : t('No agent CLIs found')),
      h('div', { className: 'bt-cli-none-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: scanning, onClick: refresh }, t('Refresh')),
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => actions.openSettings?.('local-agents') }, t('Local agents'))))
  }
  return h('div', { className: 'bt-cli-list' }, agents.map(agent => h(CliCard, {
    key: agent.route, agent, selected: selected === agent.route, onPick: () => onPick(agent), actions, nowMs,
  })))
}

// Models offered under one local CLI route: whatever the host already knows for it,
// falling back to its CLI default so the user can pick immediately before probing finishes.
export function localAgentModelsFor(rosterModels, agent) {
  const list = (rosterModels ?? []).filter(model => routeOf(model.ref) === agent.route)
  if (list.length > 0) return list
  return [{
    ref: `${agent.route}/default`,
    id: 'default',
    name: 'CLI default',
    provider: agent.route,
    providerName: agent.name,
  }]
}

// Keeps the Bot's current local CLI visible while the async local-agents scan is still in flight,
// and appends any already-registered CLI routes present in roster.models.
export function mergeLocalAgents(agents, rosterModels, currentEngine, disabledRoutes = null) {
  const seen = new Set()
  const out = []
  for (const agent of agents ?? []) {
    if (!agent?.route || seen.has(agent.route)) continue
    seen.add(agent.route)
    out.push(agent)
  }
  const isDisabled = route => disabledRoutes != null && typeof disabledRoutes.has === 'function' && disabledRoutes.has(route)
  const fallbackRoutes = new Map()
  for (const model of rosterModels ?? []) {
    const route = routeOf(model?.ref)
    if (!isLocalRoute(model?.ref) || seen.has(route) || fallbackRoutes.has(route)) continue
    const disabled = isDisabled(route)
    if (disabled && route !== currentEngine) continue
    fallbackRoutes.set(route, { route, name: model.providerName ?? route, signedIn: null, ...(disabled ? { enabled: false } : {}) })
  }
  if (currentEngine && isLocalRoute(currentEngine) && !seen.has(currentEngine) && !fallbackRoutes.has(currentEngine)) {
    const disabled = isDisabled(currentEngine)
    fallbackRoutes.set(currentEngine, { route: currentEngine, name: currentEngine, signedIn: null, ...(disabled ? { enabled: false } : {}) })
  }
  for (const entry of fallbackRoutes.values()) out.push(entry)
  return out
}

// Filters local CLIs and their models by a free-text query (all tokens must match).
// Matching a CLI's name or route keeps all of its models; otherwise only matched models stay.
export function filterLocalAgents(agents, rosterModels, query) {
  const tokens = typeof query === 'string' ? query.trim().toLowerCase().split(/\s+/).filter(Boolean) : []
  const result = []
  for (const agent of agents ?? []) {
    const models = localAgentModelsFor(rosterModels, agent)
    if (tokens.length === 0) {
      result.push({ agent, models })
      continue
    }
    const agentHay = `${agent.name ?? ''} ${agent.route ?? ''} ${agent.accountLabel ?? ''} ${agent.plan ?? ''}`.toLowerCase()
    if (tokens.every(token => agentHay.includes(token))) {
      result.push({ agent, models })
      continue
    }
    const matched = models.filter((model) => {
      const hay = `${agentHay} ${model.name ?? ''} ${localModelLabel(model) ?? ''} ${model.ref ?? ''} ${model.providerName ?? ''}`.toLowerCase()
      return tokens.every(token => hay.includes(token))
    })
    if (matched.length > 0) result.push({ agent, models: matched })
  }
  return result
}

const NO_MANUAL = {}

function CliGroupSignIn({ command }) {
  const [copied, setCopied] = useState(false)
  const copy = (event) => {
    event.stopPropagation()
    void navigator.clipboard?.writeText(command)?.catch(() => {})
    setCopied(true)
    setTimeout(() => setCopied(false), 1600)
  }
  return h('button', {
    type: 'button', className: 'bt-mini bt-cli-menu-login',
    title: t('Copies the sign-in command'),
    onClick: copy,
  }, copied ? t('Copied') : t('Sign in'))
}

// Expandable CLI groups inside the unified ModelMenu's Local agents tab.
export function LocalAgentMenuList({ agents, disabledRoutes, known, scanning, refresh, rosterModels, current, currentEngine, query = '', opening = 0, readingRoute = '', onExpand, onPick, actions, onClose }) {
  const [state, setState] = useState({ opening, manual: NO_MANUAL })
  const expandedRef = useRef('')
  const merged = mergeLocalAgents(agents, rosterModels, currentEngine, disabledRoutes)
  const nowMs = useLiveCooldownNow(merged.map(agent => agent?.cooldown))
  const trimmed = typeof query === 'string' ? query.trim() : ''
  const filtering = trimmed.length > 0
  const groups = merged.length > 0 ? filterLocalAgents(merged, rosterModels, trimmed) : []
  const manual = state.opening === opening ? state.manual : NO_MANUAL
  const autoExpandedRoute = !filtering && !currentEngine && groups.length === 1 && manual[groups[0].agent.route] === undefined
    ? groups[0].agent.route
    : undefined
  useEffect(() => {
    if (!autoExpandedRoute) return
    const key = `${opening}:${autoExpandedRoute}`
    if (expandedRef.current === key) return
    expandedRef.current = key
    onExpand?.(autoExpandedRoute)
  }, [opening, autoExpandedRoute])
  if (!known && merged.length === 0) {
    return h('div', { className: 'bt-model-none', role: 'status' }, t('Looking for agent CLIs…'))
  }
  if (merged.length === 0) {
    return h('div', { className: 'bt-cli-none bt-cli-none-menu' },
      h('div', { className: 'bt-empty' }, scanning ? t('Looking for agent CLIs…') : t('No agent CLIs found')),
      h('div', { className: 'bt-cli-none-actions' },
        h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: scanning, onClick: refresh }, t('Refresh')),
        actions?.openSettings ? h('button', { type: 'button', className: 'bt-soft bt-soft-sm', onClick: () => { onClose?.(); actions.openSettings('local-agents') } }, t('Local agents')) : null))
  }
  if (groups.length === 0) {
    return h('div', { className: 'bt-model-none', role: 'status' }, t('No matching local agents.'))
  }
  const toggle = (route, open) => {
    const next = !open
    setState(previous => ({
      opening,
      manual: { ...(previous.opening === opening ? previous.manual : NO_MANUAL), [route]: next },
    }))
    if (next) onExpand?.(route)
  }
  const openOf = (route) => {
    if (filtering) return true
    if (manual[route] !== undefined) return manual[route]
    if (currentEngine) return route === currentEngine
    return groups.length === 1
  }
  return groups.map(({ agent, models }) => {
    const open = openOf(agent.route)
    const disabled = agent.enabled === false || (disabledRoutes != null && typeof disabledRoutes.has === 'function' && disabledRoutes.has(agent.route))
    const statusLabel = disabled ? t('Disabled') : (agent.signedIn === true || agent.signedIn === false ? t(SIGNED_IN[agent.signedIn]) : '')
    const liveCd = disabled ? null : liveCooldownOf(agent.cooldown, nowMs)
    const cooldownLabel = liveCd !== null
      ? t('Cooldown {time}', { time: liveCd.remainingLabel ?? '' }).trim()
      : ''
    const menuSub = disabled ? t('Disabled') : (cooldownLabel || agent.accountLabel || '')
    const warnSub = disabled || Boolean(cooldownLabel)
    return h(Fragment, { key: `cli:${agent.route}` },
      h('div', { className: agent.isProfile ? 'bt-cli-group-row bt-cli-group-profile' : 'bt-cli-group-row' },
        filtering
          ? h('div', { className: 'bt-model-group bt-cli-group-head', role: 'presentation' },
              h(AgentLogo, { route: agent.route, name: agent.name, size: 16, className: 'bt-cli-menu-logo' }),
              h('span', { className: 'bt-menu-label' }, agent.name),
              menuSub ? h('span', { className: warnSub ? 'bt-cli-menu-sub bt-cli-menu-warn' : 'bt-cli-menu-sub', title: menuSub }, menuSub) : null,
              !disabled && statusLabel ? h('span', { className: 'bt-cli-menu-dot', 'data-state': String(agent.signedIn), title: statusLabel, 'aria-label': statusLabel }) : null)
          : h('button', {
              type: 'button', role: 'menuitem',
              className: 'bt-model-group bt-model-group-toggle bt-cli-group-toggle',
              'aria-expanded': open, 'data-open': open ? '' : undefined,
              onClick: () => toggle(agent.route, open),
            },
            h(MenuCaret),
            h(AgentLogo, { route: agent.route, name: agent.name, size: 16, className: 'bt-cli-menu-logo' }),
            h('span', { className: 'bt-menu-label' }, agent.name),
            menuSub ? h('span', { className: warnSub ? 'bt-cli-menu-sub bt-cli-menu-warn' : 'bt-cli-menu-sub', title: menuSub }, menuSub) : null,
            !disabled && statusLabel ? h('span', { className: 'bt-cli-menu-dot', 'data-state': String(agent.signedIn), title: statusLabel, 'aria-label': statusLabel }) : null),
        !disabled && agent.signedIn === false && agent.signIn
          ? h(CliGroupSignIn, { command: agent.signIn })
          : !disabled && agent.signedIn === false && actions?.openSettings
            ? h('button', {
              type: 'button', className: 'bt-mini bt-cli-menu-login',
              onClick: (event) => { event.stopPropagation(); onClose?.(); actions.openSettings('local-agents') },
            }, t('Sign in'))
            : null),
      open ? h(Fragment, null,
        models.map(model => h('button', {
          key: model.ref, type: 'button', role: 'menuitemradio',
          className: 'bt-cli-model-item',
          disabled,
          'aria-checked': model.ref === current, 'aria-description': model.ref,
          onClick: disabled ? undefined : () => onPick(model.ref, { agent }),
        },
        h('span', { className: 'bt-menu-label' }, localModelLabel(model)),
        h('span', { className: 'bt-model-tick', 'aria-hidden': true }, model.ref === current ? h(CheckIcon) : null))),
        readingRoute === agent.route ? h('div', { className: 'bt-model-none bt-cli-reading', role: 'status' }, t('Reading models…')) : null) : null)
  })
}

export const RunModeSwitch = ({ mode, setMode }) => h(Segmented, { label: t('Engine'), value: mode },
  h('button', { type: 'button', 'aria-pressed': mode === 'model', onClick: () => setMode('model') }, t('Model API')),
  h('button', { type: 'button', 'aria-pressed': mode === 'local', onClick: () => setMode('local') }, t('Local agent')))

export const ReadingModels = () => h('span', { className: 'bt-loading' },
  h('i', { className: 'bt-loading-spin', 'aria-hidden': true }), t('Reading models…'))

function describeTarget(target, roster, agent) {
  if (!target) return { name: '', provider: '' }
  const served = (roster?.models ?? []).find(model => model.ref === target)
  const [provider, ...rest] = String(target).split('/')
  const name = served ? localModelLabel(served) : (rest.join('/') === 'default' && isLocalRoute(target) ? t('CLI default') : rest.join('/'))
  const providerLabel = agent?.name ?? served?.providerName ?? provider
  return { name, provider: providerLabel }
}

// Inline confirmation shown whenever a model pick moves the Bot across engines
// (built-in model <-> local CLI, or CLI A <-> CLI B).
export function EngineSwitchConfirm({ bot, roster, target, agent, busy = false, compact = false, onConfirm, onCancel }) {
  if (!target) return null
  const local = isLocalRoute(target)
  const info = describeTarget(target, roster, agent)
  const summary = [info.provider, info.name].filter(Boolean).join(' · ')
  return h('div', {
    className: 'bt-runmode-confirm', role: 'group',
    'aria-label': t('Change what {name} runs on?', { name: bot.name }),
  },
  compact
    ? h('div', { className: 'bt-runmode-head' },
        h('div', { className: 'bt-runmode-title' }, t('Change what {name} runs on?', { name: bot.name })),
        summary ? h('div', { className: 'bt-runmode-target' },
          local ? h(AgentLogo, { route: routeOf(target), name: info.provider, size: 16, className: 'bt-runmode-logo' }) : null,
          h('span', { className: 'bt-runmode-target-text' }, summary)) : null)
    : h('div', { className: 'bt-runmode-head' },
        local ? h(AgentLogo, { route: routeOf(target), name: info.provider, size: 22, className: 'bt-runmode-logo' }) : null,
        h('div', { className: 'bt-runmode-heading' },
          h('div', { className: 'bt-runmode-title' }, t('Change what {name} runs on?', { name: bot.name })),
          summary ? h('div', { className: 'bt-runmode-target' }, summary) : null)),
  h('ul', { className: 'bt-runmode-notes' }, runModeNotes({ bot, roster, target, agent }).map(note => h('li', { key: note }, note))),
  h('div', { className: 'bt-runmode-actions' },
    h('button', { type: 'button', className: 'bt-send bt-runmode-go', disabled: busy, onClick: onConfirm }, busy ? t('Switching…') : t('Change and start a new part')),
    h('button', { type: 'button', className: 'bt-soft bt-soft-sm', disabled: busy, onClick: onCancel }, t('Cancel'))))
}

export const AGENT_CARDS_CSS = `
.bt-cli-list{display:flex;flex-direction:column;gap:8px}
.bt-cli{display:flex;align-items:center;gap:4px;padding:5px 6px 5px 8px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-card);transition:background-color .12s ease,box-shadow .12s ease}
.bt-cli:hover{background:var(--bt-hover)}
.bt-cli[data-selected]{box-shadow:inset 0 0 0 1.5px var(--bt-accent)}
.bt-cli-pick{display:flex;align-items:center;gap:10px;flex:1;min-width:0;min-height:42px;padding:2px 4px;border:0;border-radius:8px;background:none;color:var(--bt-ink);font:inherit;text-align:left;cursor:pointer}
.bt-cli-pick:focus-visible{outline:2px solid var(--bt-accent);outline-offset:1px}
.bt-cli-logo{flex:none;width:28px;height:28px;border-radius:8px;box-shadow:0 0 0 .5px var(--bt-line-2);object-fit:cover}
.bt-cli-mono{display:inline-flex;align-items:center;justify-content:center;background:var(--bt-hover);color:var(--bt-ink-2);font-size:11px;font-weight:600}
.bt-cli-copy{display:flex;flex:1;flex-direction:column;min-width:0}
.bt-cli-name{font-size:13px;line-height:18px;font-weight:500;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-cli-meta{display:inline-flex;align-items:center;gap:5px;font-size:12px;line-height:16px;color:var(--bt-ink-2)}
.bt-cli-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3)}
.bt-cli-meta[data-state=true] .bt-cli-dot{background:var(--bt-green)}
.bt-cli-meta[data-state=cooldown] .bt-cli-dot{background:var(--bt-warn)}
.bt-cli-profile{margin-left:16px}
.bt-cli-menu-sub{flex:0 1 auto;min-width:0;max-width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;line-height:16px;color:var(--bt-ink-3);font-weight:400}
.bt-cli-menu-warn{color:var(--bt-warn)}
.bt-cli-group-profile>.bt-cli-group-toggle,.bt-cli-group-profile>.bt-cli-group-head{padding-left:18px}
.bt-cli-check{flex:none;display:inline-flex;width:16px;height:16px;color:var(--bt-accent)}
.bt-cli-login{flex:none;margin-right:2px}
.bt-cli-none{display:flex;flex-direction:column;align-items:center;gap:10px;padding:20px 12px;border:1px dashed var(--bt-line-2);border-radius:12px;background:var(--bt-card)}
.bt-cli-none-menu{padding:14px 10px;border:0;background:transparent}
.bt-cli-none .bt-empty{padding:0}
.bt-cli-none-actions{display:flex;flex-wrap:wrap;justify-content:center;gap:8px}
.bt-field-label .bt-loading{display:inline-flex;align-items:center;gap:6px;margin-left:8px;font-weight:400;color:var(--bt-ink-3)}
.bt-loading-spin{flex:none;width:10px;height:10px;border-radius:50%;border:1.5px solid var(--bt-line-2);border-top-color:var(--bt-ink-3);animation:bt-model-spin .7s linear infinite}
.bt-cli-group-row{display:flex;align-items:center;gap:4px;min-width:0}
.bt-cli-group-toggle,.bt-cli-group-head{flex:1;min-width:0;display:flex;align-items:center;gap:6px}
.bt-cli-menu-logo{flex:none;width:16px;height:16px;border-radius:4px;box-shadow:0 0 0 .5px var(--bt-line-2);object-fit:cover;font-size:8px}
.bt-cli-menu-dot{flex:none;width:6px;height:6px;border-radius:50%;corner-shape:round;background:var(--bt-ink-3);margin-right:2px}
.bt-cli-menu-dot[data-state=true]{background:var(--bt-green)}
.bt-cli-menu-dot[data-state=false]{background:var(--bt-warn)}
.bt-cli-menu-login{flex:none;min-height:22px;padding:0 6px}
.bt-menu button.bt-cli-model-item{padding-left:28px}
.bt-cli-reading{padding:4px 8px 6px 28px;font-size:12px;line-height:16px;color:var(--bt-ink-3)}
.bt-runmode{display:flex;flex-direction:column;gap:12px;padding:0 12px 12px}
.bt-runmode-confirm{display:flex;flex-direction:column;align-items:stretch;gap:8px;padding:12px;border:1px solid var(--bt-line);border-radius:12px;background:var(--bt-hover)}
.bt-runmode-head{display:flex;align-items:center;gap:8px;min-width:0}
.bt-runmode-logo{flex:none;width:22px;height:22px;border-radius:6px;box-shadow:0 0 0 .5px var(--bt-line-2);object-fit:cover;font-size:10px}
.bt-runmode-heading{display:flex;flex-direction:column;min-width:0;gap:1px}
.bt-runmode-title{font-size:13px;line-height:18px;font-weight:600;color:var(--bt-ink)}
.bt-runmode-target{font-size:12px;line-height:16px;color:var(--bt-ink-2);overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-runmode-notes{display:flex;flex-direction:column;gap:4px;margin:0;padding:0 0 0 16px;font-size:12px;line-height:17px;color:var(--bt-ink-2)}
.bt-runmode-actions{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding-top:2px}
.bt-runmode-go{height:28px;min-width:0;padding:0 12px;font-size:12px;font-weight:500}
.bt-runmode.bt-runmode-drawer{gap:0;padding:0}
.bt-runmode-drawer>.bt-runmode-confirm{gap:10px;padding:14px 16px 16px;border:0;border-radius:0;background:color-mix(in srgb,var(--bt-hover) 55%,transparent)}
.bt-runmode-drawer .bt-runmode-head{flex-direction:column;align-items:stretch;gap:5px}
.bt-runmode-drawer .bt-runmode-logo{width:16px;height:16px;border-radius:4px;font-size:8px}
.bt-runmode-drawer .bt-runmode-title{line-height:19px;text-wrap:pretty}
.bt-runmode-drawer .bt-runmode-target{display:flex;align-items:center;gap:6px;font-weight:500;overflow:visible;white-space:normal}
.bt-runmode-drawer .bt-runmode-target-text{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.bt-runmode-drawer .bt-runmode-notes{gap:5px;padding-left:14px;line-height:18px;text-wrap:pretty}
.bt-runmode-drawer .bt-runmode-notes li::marker{color:var(--bt-ink-3)}
@media (prefers-reduced-motion:reduce){.bt-loading-spin{animation-duration:2s}}
`
