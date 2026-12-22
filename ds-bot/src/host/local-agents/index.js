// Local agents: ordinary Bots whose model route is a local agent CLI (Devin
// CLI, Claude Code, Codex, ACP agents). install() scans for the CLIs, registers
// one DSH LLM adapter for the routes it found, keeps the custom agents and the
// Session→CLI-session map in state, and serves the Settings page.
import { existsSync, mkdtempSync, rmdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { satisfies } from 'semver'
import { serviceOf } from '../services.js'
import { splitRef } from '../text.js'
import { output, toolSchemasByName, toolSchemasOf } from '../tools.js'
import { LocalAgentAdapter } from './adapter.js'
import { AcpEngine } from './acp.js'
import { CodexEngine } from './codex.js'
import { ClaudeEngine } from './claude.js'
import { ACCOUNT_ADAPTERS, AccountManager, accountIdOf } from './accounts.js'
import {
  ENGINES,
  customRoute,
  defaultProfileDir,
  engineOf as engineSpecOf,
  cliStartFolder,
  ensureProfileDir,
  globalProfileDirsFor,
  grokSocketIsolationAvailable,
  isLocalAgentRoute,
  isValidProfileId,
  MIN_GROK_SOCKET_VERSION,
  MODES,
  profileRoute,
  signInFor,
  signedInFor,
  splitProfileRoute,
  supportsProfiles,
  supportsSecretEnv,
  validateCustom,
  validateGlobalConfig,
  validateProfile,
  validateProfileDirUnique,
} from './engines.js'
import { findEngineExecutable, findExecutable, probeEnv, probeSignIn, probeVersion, refreshSearchDirs } from './discover.js'
import { QuotaFailoverPool, baseRouteOf, formatCooldownRemaining } from './failover.js'
import { QuotaProbes, parseClaudeRateLimitEvent, parseCodexRateLimits, unsupportedQuota } from './quota.js'

const SIGNED_IN_TTL_MS = 60_000
const SIGNED_IN_RETRY_MS = 20_000
const VERSION_FAIL_TTL_MS = 30_000
// Bridged DSH tools still execute in the calling Session under its normal guards.
const BRIDGED_SCHEDULE_TOOLS = ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit']
const BRIDGED_HARNESS_TOOLS = [...BRIDGED_SCHEDULE_TOOLS, 'plugin_manager', 'present']
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

const ACCOUNT_CHANNEL_ROUTES = Object.freeze({
  'local-agent-accounts': { readOnly: true },
  'local-agent-account-refresh': {},
  'local-agent-cooldown-clear': {},
  'local-agent-global-update': {},
  'local-agent-profile-reorder': {},
  'local-agent-login-status': { readOnly: true },
  'local-agent-login-begin': {},
  'local-agent-login-submit': {},
  'local-agent-login-cancel': {},
  'local-agent-logout': {},
})

export function localAgentAccountRoutes(rt) {
  return Object.fromEntries(Object.entries(ACCOUNT_CHANNEL_ROUTES).map(([endpoint, options]) => [endpoint, {
    ...options,
    handler: async ({ body, remote }) => {
      await rt.load()
      return await rt.localAgentsEndpoint(endpoint, body, { remote })
    },
  }]))
}
const FORBIDDEN_WINDOW_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const safeWindowKey = value => typeof value === 'string' && value !== '' && !FORBIDDEN_WINDOW_KEYS.has(value)
const supportsQuota = (quota, version) => quota !== undefined
  && (quota.minVersion === undefined
    || satisfies(/\d+\.\d+\.\d+(?:-[\w.-]+)?/.exec(version ?? '')?.[0] ?? '', `>=${quota.minVersion}`))

export function parseCliSemver(raw) {
  if (typeof raw !== 'string') return undefined
  const match = /(\d+)\.(\d+)(?:\.(\d+))?/.exec(raw)
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3] ?? 0) }
}

// Capability detection for native CLI session fork based on probed CLI version:
// - Codex app-server v2 supports `thread/fork` (>= 0.80.0)
// - Claude Code supports `--resume <id> --fork-session` (>= 2.0.0)
// - ACP has no standard session fork RPC
export function versionSupportsFork(kind, version) {
  const semver = parseCliSemver(version)
  if (semver === undefined) return false
  if (kind === 'codex') return semver.major > 0 || semver.minor >= 80
  if (kind === 'claude') return semver.major >= 2
  return false
}

// The preset a Session runs on: its group's, else its Bot's, else DSH's default — the one
// a Bot without a preset of its own is shown with (permissions.js keeps it applied to the
// Session). A hard-coded workspace-write made a local agent open in a stricter mode than
// the setting the user saw, so its tool calls went through the CLI's permission prompt
// instead of the mode they asked for (#1539).
export function presetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  // Approval review is DS Bot's own policy, not a sandbox preset: the Session
  // runs on workspace-write while the review policy does the asking.
  const permission = room?.permission ?? bot?.permission
    // A Session with no Bot whose preset cannot be read runs read-only: the
    // profile default may grant more than the Session's own settings allow.
    ?? (bot === undefined && room === undefined ? ownPresetOf(rt, sessionId) ?? 'read-only' : undefined)
    ?? rt.permissionCatalog?.()?.defaultPreset ?? 'workspace-write'
  return permission === 'review' ? 'workspace-write' : permission
}

// A Session with no Bot that runs read-only, by its own preset or that fallback,
// holds it only if the CLI takes the mode, so its turns need the mode.
function requiredPresetOf(rt, sessionId) {
  const bot = rt.botOf(rt.selfOf(sessionId))
  const room = rt.roomOf(rt.groupOwners.get(sessionId)?.roomId ?? rt.taskOwners?.get(sessionId)?.roomId)
  return bot === undefined && room === undefined && presetOf(rt, sessionId) === 'read-only' ? 'read-only' : undefined
}

// A Session with no Bot keeps the preset the user picked on it in DSH, read as
// the sandbox it writes through. Full access that still asks (Auto review)
// runs on the workspace sandbox, so the CLI's prompts reach DSH's approval.
function ownPresetOf(rt, sessionId) {
  const service = rt.ctx?.get?.('permissionPresets')
  const session = rt.ctx?.get?.('agents')?.get?.(sessionId)?.session
  if (service === undefined || session === undefined) return undefined
  let spec
  try {
    spec = service.resolve(service.current(session))
  } catch {
    // A custom knob mix resolves to no preset: presetOf then runs read-only.
    return undefined
  }
  if (MODES[spec?.sandbox] === undefined) return undefined
  return spec.sandbox === 'danger-full-access' && spec.approval !== 'never' ? 'workspace-write' : spec.sandbox
}

const spawnEngineWithHooks = (kind, route, spec, hooks) => (kind === 'acp' ? new AcpEngine(route, spec, { findExecutable })
  : kind === 'codex' ? new CodexEngine(route, spec, { findExecutable, ...hooks })
    : new ClaudeEngine(route, spec, { findExecutable, ...hooks }))

export function install(rt, {
  probeSignIn: checkSignIn = probeSignIn,
  probeVersion: checkVersion = probeVersion,
  findExecutable: locateExecutable = findExecutable,
  refreshSearchDirs: refreshDirs = refreshSearchDirs,
  now = Date.now,
  platform = process.platform,
} = {}) {
  const { ctx, state } = rt
  const ownOf = (object, key) => (typeof rt.own === 'function'
    ? rt.own(object, key)
    : (object != null && Object.hasOwn(object, key) ? object[key] : undefined))
  // state.localAgents is replaced by the state load after install; read it
  // each time instead of holding the pre-load object.
  const store = () => {
    const live = state.localAgents ??= { custom: [], profiles: [], globals: {}, retiredProfiles: [], sessions: {}, windows: {} }
    live.custom ??= []
    live.profiles ??= []
    if (!live.globals || typeof live.globals !== 'object' || Array.isArray(live.globals)) live.globals = {}
    live.retiredProfiles ??= []
    live.sessions ??= {}
    if (!live.windows || typeof live.windows !== 'object' || Array.isArray(live.windows)) live.windows = {}
    return live
  }
  const dropPersistedWindows = (route) => {
    if (!safeWindowKey(route)) return
    const windows = store().windows
    if (Object.hasOwn(windows, route)) delete windows[route]
  }

  const pendingProfileAdds = new Set()
  const pendingConfigUpdates = new Set()
  const configGates = new Map() // route -> Set<{ resolve }>
  const gateConfigRoute = (route) => {
    let waiters = configGates.get(route)
    if (waiters === undefined) {
      waiters = new Set()
      configGates.set(route, waiters)
    }
    const deferred = Promise.withResolvers()
    waiters.add(deferred)
    let released = false
    return () => {
      if (released) return
      released = true
      waiters.delete(deferred)
      if (waiters.size === 0) configGates.delete(route)
      deferred.resolve()
    }
  }
  const hasConfigGate = route => (configGates.get(route)?.size ?? 0) > 0
  const waitConfigGate = async (route) => {
    const waiters = configGates.get(route)
    if (waiters === undefined || waiters.size === 0) return
    await Promise.all([...waiters].map(entry => entry.promise))
  }
  const routeConfigGen = new Map()
  const bumpRouteConfigGen = (route) => {
    routeConfigGen.set(route, (routeConfigGen.get(route) ?? 0) + 1)
  }
  const visibleProfiles = () => (pendingProfileAdds.size === 0
    ? store().profiles
    : store().profiles.filter(profile => !pendingProfileAdds.has(profileRoute(profile?.baseRoute, profile?.id))))
  const customAgents = () => store().custom
  const profiles = () => visibleProfiles()
  const globalsMap = () => store().globals
  const globalConfigOf = (baseRoute) => {
    const cfg = ownOf(globalsMap(), baseRoute)
    return cfg !== undefined && cfg !== null && typeof cfg === 'object' && !Array.isArray(cfg) ? cfg : {}
  }
  const profileEntryOf = (route) => {
    const split = splitProfileRoute(route)
    if (split === null) return undefined
    return visibleProfiles().find(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
  }
  const isRouteEnabled = (route) => {
    if (Object.hasOwn(ENGINES, route)) return globalConfigOf(route).enabled !== false
    if (splitProfileRoute(route) !== null) {
      const profile = profileEntryOf(route)
      return profile !== undefined && profile.enabled !== false
    }
    return store().custom.some(agent => customRoute(agent.id) === route)
  }
  const isRouteFailoverEnabled = (route) => {
    if (Object.hasOwn(ENGINES, route)) return globalConfigOf(route).autoFailover !== false
    const profile = profileEntryOf(route)
    if (profile !== undefined) return profile.autoFailover !== false
    return true
  }
  const customRouteId = () => store().custom.map(agent => customRoute(agent.id))
  const profileRouteId = () => visibleProfiles()
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && supportsProfiles(profile.baseRoute) && isValidProfileId(profile?.id))
    .map(profile => profileRoute(profile.baseRoute, profile.id))
  const allRoutes = () => [...Object.keys(ENGINES), ...profileRouteId(), ...customRouteId()]

  // Only CLIs found on this machine get a route; the scan result feeds the page.
  const found = new Map()
  const quotaProbes = new QuotaProbes(now)
  const quotaFailover = new QuotaFailoverPool({ now })
  // Isolated probe state per profile route (`route -> { signedIn, signedInAt, signInProbe, signInEpoch, signInAbort }`).
  const profileProbes = new Map()
  let nextProbeEpoch = 0
  let disposed = false
  const clearProfileProbe = (route) => {
    const pState = profileProbes.get(route)
    pState?.signInAbort?.abort()
    profileProbes.delete(route)
    quotaProbes.invalidate(route, { dropLastGood: true })
    quotaFailover.clear(route)
  }
  const clearEngineProfileProbes = (baseRoute) => {
    for (const route of profileProbes.keys()) {
      if (splitProfileRoute(route)?.baseRoute === baseRoute) clearProfileProbe(route)
    }
  }
  async function scan(options) {
    await refreshDirs(options)
    if (disposed) return []
    for (const route of Object.keys(ENGINES)) {
      const spec = ENGINES[route]
      const path = findEngineExecutable(spec, locateExecutable)
      const prev = found.get(route)
      if (prev?.path === path) continue
      quotaProbes.invalidate(route)
      prev?.versionAbort?.abort()
      prev?.signInAbort?.abort()
      if (path === undefined) {
        found.delete(route)
        clearEngineProfileProbes(route)
      } else {
        found.set(route, { route, name: spec.name, path, version: undefined, signIn: signInFor(spec, path, { platform }) })
      }
    }
    applyRoutes()
    void ensureGrokProfileVersion()?.catch?.(() => {})
    return [...found.values()]
  }
  const ensureGrokProfileVersion = () => {
    const grokEntry = found.get('local-grok-cli')
    if (grokEntry === undefined || grokEntry.version !== undefined) return undefined
    const hasGrokProfile = visibleProfiles().some(profile => profile?.baseRoute === 'local-grok-cli')
    if (!hasGrokProfile) return undefined
    return probeEntryVersion(grokEntry)
  }
  async function probeEntryVersion(entry, { force = false } = {}) {
    if (entry === undefined) return
    if (!force && entry.version !== undefined) return
    if (!force && entry.versionFailedAt !== undefined && now() - entry.versionFailedAt < VERSION_FAIL_TTL_MS) return
    if (force || entry.versionProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.versionEpoch = epoch
      entry.versionAbort?.abort()
      const controller = new AbortController()
      entry.versionAbort = controller
      const spec = ENGINES[entry.route]
      const probe = Promise.resolve()
        .then(() => checkVersion(entry.path, spec.version ?? ['--version'], probeEnv(spec.env ?? {}), { signal: controller.signal }))
        .catch(() => undefined)
        .then((result) => {
          if (entry.versionEpoch !== epoch || entry.versionProbe !== probe || found.get(entry.route) !== entry) return
          if (result?.version !== undefined) {
            entry.version = result.version
            entry.supportsFork = versionSupportsFork(spec.kind, result.version)
            delete entry.versionFailedAt
          } else {
            if (force) {
              entry.version = undefined
              entry.supportsFork = false
            }
            entry.versionFailedAt = now()
          }
        })
        .finally(() => {
          if (entry.versionProbe === probe) {
            delete entry.versionProbe
            delete entry.versionAbort
          }
        })
      entry.versionProbe = probe
    }
    while (entry.versionProbe !== undefined) {
      await entry.versionProbe
    }
  }
  async function probeVersions({ force = false } = {}) {
    await Promise.all([...found.values()].map(entry => probeEntryVersion(entry, { force })))
  }
  async function probeCandidateProfileSignIn(profile) {
    if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) return null
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    if (baseFound === undefined || !supportsProfiles(profile.baseRoute)) return null
    const spec = engineSpecOf(route, [], [profile], { home: rt.home })
    const check = signedInFor(spec, baseFound.path, { platform })
    if (check === undefined) return null
    return await Promise.resolve()
      .then(() => checkSignIn(baseFound.path, check, { extraEnv: spec.env, isolated: true, platform }))
      .catch(() => null)
  }

  async function probeProfileSignIn(profile, { force = false } = {}) {
    if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) return
    const route = profileRoute(profile.baseRoute, profile.id)
    if (pendingConfigUpdates.has(route)) return
    const baseFound = found.get(profile.baseRoute)
    if (baseFound === undefined || !supportsProfiles(profile.baseRoute)) {
      clearProfileProbe(route)
      return
    }
    const configGen = routeConfigGen.get(route) ?? 0
    const spec = engineSpecOf(route, [], [profile], { home: rt.home })
    let entry = profileProbes.get(route)
    if (entry === undefined) {
      entry = {}
      profileProbes.set(route, entry)
    }
    const check = signedInFor(spec, baseFound.path, { platform })
    if (check === undefined) {
      if ((routeConfigGen.get(route) ?? 0) === configGen && !pendingConfigUpdates.has(route)) {
        entry.signedIn = null
      }
      return
    }
    if (!force) {
      const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
      if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
    }
    if (force || entry.signInProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.signInEpoch = epoch
      entry.signInAbort?.abort()
      const controller = new AbortController()
      entry.signInAbort = controller
      const probe = Promise.resolve()
        .then(() => checkSignIn(baseFound.path, check, { extraEnv: spec.env, isolated: true, platform, signal: controller.signal }))
        .catch(() => null)
        .then((result) => {
          if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || profileProbes.get(route) !== entry) return
          if ((routeConfigGen.get(route) ?? 0) !== configGen || pendingConfigUpdates.has(route)) return
          entry.signedIn = result
          entry.signedInAt = now()
        })
        .finally(() => {
          if (entry.signInProbe === probe) {
            delete entry.signInProbe
            delete entry.signInAbort
          }
        })
      entry.signInProbe = probe
    }
    while (entry.signInProbe !== undefined) {
      await entry.signInProbe
    }
  }

  async function probeEntrySignIn(entry, { force = false } = {}) {
    if (entry === undefined) return
    const check = signedInFor(ENGINES[entry.route], entry.path, { platform })
    if (check === undefined) {
      entry.signedIn = null
      return
    }
    if (!force) {
      const ttl = entry.signedIn === null ? SIGNED_IN_RETRY_MS : SIGNED_IN_TTL_MS
      if (entry.signedIn !== undefined && now() - entry.signedInAt < ttl) return
    }
    if (force || entry.signInProbe === undefined) {
      const epoch = ++nextProbeEpoch
      entry.signInEpoch = epoch
      entry.signInAbort?.abort()
      const controller = new AbortController()
      entry.signInAbort = controller
      const probe = Promise.resolve()
        .then(() => checkSignIn(entry.path, check, { platform, signal: controller.signal }))
        .catch(() => null)
        .then((result) => {
          if (entry.signInEpoch !== epoch || entry.signInProbe !== probe || found.get(entry.route) !== entry) return
          entry.signedIn = result
          entry.signedInAt = now()
        })
        .finally(() => {
          if (entry.signInProbe === probe) {
            delete entry.signInProbe
            delete entry.signInAbort
          }
        })
      entry.signInProbe = probe
    }
    while (entry.signInProbe !== undefined) {
      await entry.signInProbe
    }
  }

  // Asked only when the list of CLIs is about to show, never at start or for a menu.
  async function probeSignIns({ force = false } = {}) {
    await Promise.all([
      ...[...found.values()].map(entry => probeEntrySignIn(entry, { force })),
      ...visibleProfiles().map(profile => probeProfileSignIn(profile, { force })),
    ])
  }
  const disabledRoutes = () => {
    const disabled = new Set()
    const globals = globalsMap()
    for (const route of Object.keys(ENGINES)) {
      if (globals[route]?.enabled === false) disabled.add(route)
    }
    for (const profile of visibleProfiles()) {
      if (ENGINES[profile?.baseRoute] !== undefined && isValidProfileId(profile?.id) && profile.enabled === false) {
        disabled.add(profileRoute(profile.baseRoute, profile.id))
      }
    }
    for (const ref of usedRefs()) {
      const provider = splitRef(ref)?.provider
      if (provider !== undefined && isLocalAgentRoute(provider) && !isRouteEnabled(provider)) {
        disabled.add(provider)
      }
    }
    return [...disabled]
  }
  // A signed-out CLI or a slow one never holds back the list for long: each check is bounded.
  async function freshList({ forceSignIn = false, forceVersion = forceSignIn, remote = false } = {}) {
    await Promise.all([probeVersions({ force: forceVersion }), probeSignIns({ force: forceSignIn })])
    return {
      available: supported(),
      detected: detected(),
      profiles: profilesView({ remote }),
      custom: customView(),
      disabledRoutes: disabledRoutes(),
    }
  }

  let configLock = Promise.resolve()
  const withConfigLock = (fn) => {
    const run = configLock.then(fn, fn)
    configLock = run.then(() => undefined, () => undefined)
    return run
  }
  const sameEngineCandidates = (requestedRoute) => {
    const baseRoute = baseRouteOf(requestedRoute)
    if (baseRoute === null) return [requestedRoute]
    if (!isRouteEnabled(requestedRoute)) return []
    if (!isRouteFailoverEnabled(requestedRoute)) {
      return registeredRoutes.has(requestedRoute) ? [requestedRoute] : []
    }
    const baseEntry = found.get(baseRoute)
    if (baseEntry === undefined) return [requestedRoute]
    const canJoinPool = (candidate) => {
      if (!registeredRoutes.has(candidate)) return false
      if (!isRouteEnabled(candidate)) return false
      if (candidate === requestedRoute) return true
      return isRouteFailoverEnabled(candidate)
    }
    const pool = []
    if (canJoinPool(baseRoute)) pool.push(baseRoute)
    const grokIsolated = baseRoute !== 'local-grok-cli' || grokSocketIsolationAvailable(baseEntry.version)
    if (grokIsolated) {
      for (const profile of visibleProfiles()) {
        if (profile?.baseRoute !== baseRoute || !isValidProfileId(profile?.id)) continue
        if (!supportsProfiles(baseRoute)) continue
        const route = profileRoute(baseRoute, profile.id)
        if (canJoinPool(route)) pool.push(route)
      }
    }
    const at = pool.indexOf(requestedRoute)
    if (at > 0) {
      pool.splice(at, 1)
      pool.unshift(requestedRoute)
    }
    return pool.length > 0 ? pool : [requestedRoute]
  }
  const signInStateOf = (route) => {
    const split = splitProfileRoute(route)
    if (split !== null) return profileProbes.get(route)?.signedIn ?? null
    return found.get(route)?.signedIn ?? null
  }
  const isRouteRunnable = (route) => {
    if (typeof route !== 'string' || route === '') return false
    if (!registeredRoutes.has(route) || !isRouteEnabled(route)) return false
    const spec = adapter.specOf(route)
    if (spec === undefined || findEngineExecutable(spec, locateExecutable) === undefined) return false
    if (spec.profile === true && spec.id === 'grok-cli' && !grokSocketIsolationAvailable(found.get(spec.baseRoute)?.version)) {
      return false
    }
    return true
  }
  let manager
  let managerDisposePromise
  let adoptionEpoch = 0
  const disposeLocalAgentAccounts = () => (managerDisposePromise ??= Promise.resolve(manager?.dispose?.()))
  rt.stopLocalAgentAccounts = disposeLocalAgentAccounts
  const isRouteParked = candidate => manager?.isRouteParked?.(candidate) === true
  const captureWriteLease = ({ allowWhileStopping = false } = {}) => {
    const hasLeaseApi = typeof rt.teamWriteLease === 'function'
    const lease = hasLeaseApi ? rt.teamWriteLease({ allowWhileStopping }) : undefined
    if (hasLeaseApi && lease === undefined) {
      throw Object.assign(new Error('This host does not hold the team write lease; retry the change.'), { code: 'ELOCKLOST' })
    }
    return {
      lease,
      hasLeaseApi,
      allowWhileStopping,
      localAgentsRef: rt.state.localAgents,
    }
  }
  const assertWriteLease = (captured, { allowWhileStopping = captured?.allowWhileStopping === true } = {}) => {
    if (captured.hasLeaseApi) {
      if (captured.lease === undefined) {
        throw Object.assign(new Error('This host does not hold the team write lease; retry the change.'), { code: 'ELOCKLOST' })
      }
      if (typeof rt.assertTeamWriteLease === 'function') {
        rt.assertTeamWriteLease(captured.lease, undefined, { allowWhileStopping })
      } else if (typeof rt.teamWriteLease === 'function' && rt.teamWriteLease({ allowWhileStopping }) !== captured.lease) {
        throw Object.assign(new Error('Bot team state changed during this update; retry the change.'), { code: 'ELOCKLOST' })
      }
    }
    if (rt.state.localAgents !== captured.localAgentsRef) {
      throw Object.assign(new Error('Bot team state was reloaded during this update; retry the change.'), { code: 'ELOCKLOST' })
    }
  }

  const unblockSameEngineBots = (route, { includeQuota = true, includeSignIn = false, includeDisabled = false, trustSameRouteSignIn = false } = {}) => {
    if (disposed || rt.readOnly?.() !== undefined) return
    if (!isRouteEnabled(route)) return
    const baseRoute = baseRouteOf(route)
    if (baseRoute === null) return
    const lifted = Object.values(state.bots ?? {}).filter((bot) => {
      const blocked = bot?.blocked
      if (blocked == null) return false
      const canRunBlockedProvider = () => {
        if (!isRouteEnabled(blocked.provider)) return false
        if (blocked.provider !== route
          && !(isRouteFailoverEnabled(blocked.provider) && isRouteFailoverEnabled(route))) {
          return false
        }
        const selected = quotaFailover.selectRoute(blocked.provider, {
          candidates: sameEngineCandidates(blocked.provider),
          hasRouteGate: candidate => adapter.hasRouteGate(candidate),
          isRouteParked,
          signInState: signInStateOf,
          peekQuota: candidate => quotaProbes.peek(candidate),
        })
        return selected?.route != null && isRouteRunnable(selected.route)
      }
      if (includeQuota && blocked.code === 'LOCAL_AGENT_QUOTA' && baseRouteOf(blocked.provider) === baseRoute) {
        return canRunBlockedProvider()
      }
      if (includeSignIn && blocked.code === 'LOCAL_AGENT_SIGNIN' && baseRouteOf(blocked.provider) === baseRoute) {
        if (trustSameRouteSignIn && blocked.provider === route) return true
        return canRunBlockedProvider()
      }
      if (includeDisabled && blocked.code === 'LOCAL_AGENT_MISSING' && baseRouteOf(blocked.provider) === baseRoute) {
        return canRunBlockedProvider()
      }
      return false
    })
    if (lifted.length === 0) return
    for (const bot of lifted) delete bot.blocked
    void rt.save?.().catch(() => {})
    for (const bot of lifted) {
      void rt.releaseKickoff?.(bot)?.catch?.(error => rt.warn?.('ds-bot: greeting of %s not sent again: %s', bot.name, error))
    }
  }

  const onQuotaUpdate = (route, payload) => {
    if (disposed || typeof route !== 'string' || route === '') return
    const baseRoute = splitProfileRoute(route)?.baseRoute ?? route
    const kind = ENGINES[baseRoute]?.kind
    let view = null
    if (kind === 'codex') {
      const parsed = parseCodexRateLimits(payload, { source: 'live', ignoreNonMain: true })
      if (parsed?.status === 'ok' && parsed.groups[0]?.windows?.length > 0) {
        view = quotaProbes.ingestLive(route, parsed.groups[0].windows, { planType: parsed.planType ?? null })
      }
    } else if (kind === 'claude') {
      const windows = parseClaudeRateLimitEvent(payload)
      if (windows !== null && windows.length > 0) {
        view = quotaProbes.ingestLive(route, windows)
      }
    }
    if (view !== null && quotaFailover.observeQuota(route, view)) {
      unblockSameEngineBots(route, { includeQuota: true, includeSignIn: true, includeDisabled: true })
    }
  }
  const spawnEngine = (kind, route, spec) => spawnEngineWithHooks(kind, route, spec, { onQuotaUpdate })

  const adapter = new LocalAgentAdapter({
    rt,
    home: rt.home,
    customAgents,
    profiles,
    globals: globalsMap,
    findExecutable,
    spawnEngine,
    versionForBase: baseRoute => found.get(baseRoute)?.version,
    isRouteParked,
    isConfigGated: route => hasConfigGate(route),
    resolveQuotaRoute: (requestedRoute, opts = {}) => {
      if (!isRouteEnabled(requestedRoute)) {
        return {
          route: null,
          switched: false,
          allExhausted: false,
          poolSize: 0,
          earliestResetAt: null,
          fromCooldown: null,
        }
      }
      return quotaFailover.selectRoute(requestedRoute, {
        ...opts,
        candidates: sameEngineCandidates(requestedRoute),
        hasRouteGate: candidate => adapter.hasRouteGate(candidate),
        isRouteParked: candidate => (typeof opts.isRouteParked === 'function' ? opts.isRouteParked(candidate) : adapter.deps.isRouteParked?.(candidate) === true),
        signInState: signInStateOf,
        peekQuota: candidate => quotaProbes.peek(candidate),
      })
    },
    onQuotaExhausted: (route, { error } = {}) => {
      if (disposed || typeof route !== 'string' || route === '') return
      quotaFailover.markExhausted(route, { error, quotaView: quotaProbes.peek(route) })
      quotaProbes.invalidate(route, { dropLastGood: false })
      void readRouteQuota(route, { refresh: true }).catch(() => {})
    },
    onSignInRequired: (route) => {
      if (disposed || typeof route !== 'string' || route === '') return
      const split = splitProfileRoute(route)
      if (split !== null) {
        profileProbes.get(route)?.signInAbort?.abort()
        profileProbes.set(route, { signedIn: false, signedInAt: now() })
      } else {
        const entry = found.get(route)
        if (entry !== undefined) {
          entry.signInEpoch = ++nextProbeEpoch
          entry.signInAbort?.abort()
          delete entry.signInProbe
          delete entry.signInAbort
          entry.signedIn = false
          entry.signedInAt = now()
        }
      }
      manager?.clearIdentityCache(route)
      quotaProbes.invalidate(route, { dropLastGood: true })
      quotaFailover.clearCooldown(route)
    },
    onQuotaHealthy: (route, { generation } = {}) => {
      if (disposed || typeof route !== 'string' || route === '') return
      quotaFailover.markHealthy(route, { generation })
    },
    quotaEpochOf: route => quotaFailover.generationOf(route),
    onQuotaFailover: ({ sessionId, requestedRoute, fromRoute, toRoute, fromCooldown, error, reason, armedForNextTurn, silent = false }) => {
      if (disposed) return
      const fromName = adapter.providerInfo(fromRoute)?.name ?? fromRoute
      const toName = adapter.providerInfo(toRoute)?.name ?? toRoute
      if (!armedForNextTurn) {
        quotaFailover.recordSessionFailover(sessionId, {
          requestedRoute,
          activeRoute: toRoute,
          fromRoute,
          cooldownUntil: fromCooldown?.cooldownUntil ?? null,
        })
      }
      if (silent) return
      const cooldownMs = fromCooldown?.cooldownUntil !== undefined && fromCooldown.cooldownUntil !== null
        ? Math.max(0, fromCooldown.cooldownUntil - now())
        : 0
      const cooldownNote = cooldownMs > 0 ? `, cooldown ${formatCooldownRemaining(cooldownMs)}` : ''
      const effectiveReason = reason ?? (fromCooldown != null || error?.code === 'LOCAL_AGENT_QUOTA'
        ? 'quota'
        : (error?.code === 'LOCAL_AGENT_SIGNIN' ? 'sign-in' : 'quota'))
      const reasonText = effectiveReason === 'sign-in'
        ? 'is not signed in'
        : (effectiveReason === 'unavailable' ? 'is unavailable' : `reached quota${cooldownNote}`)
      const statusText = armedForNextTurn
        ? `${fromName} ${reasonText}; next turn will automatically switch to ${toName}`
        : `Switched to ${toName} (${fromName} ${reasonText})`
      rt.warn?.('ds-bot: local-agent failover on %s: %s', sessionId, statusText)
      rt.noteLocalAgentEvent?.(sessionId, { type: 'status', text: statusText })
    },
    formatQuotaExhausted: (requestedRoute, { triedRoutes, error } = {}) => {
      const baseRoute = baseRouteOf(requestedRoute)
      const candidates = sameEngineCandidates(requestedRoute)
      let earliestResetAt = null
      for (const candidate of candidates) {
        if (signInStateOf(candidate) === false || isRouteParked(candidate)) continue
        const active = quotaFailover.cooldownOf(candidate, { quotaView: quotaProbes.peek(candidate) })
        if (active?.cooldownUntil !== undefined && active.cooldownUntil !== null) {
          if (earliestResetAt === null || active.cooldownUntil < earliestResetAt) earliestResetAt = active.cooldownUntil
        }
      }
      const triedNames = [...(triedRoutes ?? [])].map(route => adapter.providerInfo(route)?.name ?? route)
      return quotaFailover.formatAllExhaustedMessage({
        engineName: ENGINES[baseRoute]?.name ?? baseRoute ?? requestedRoute,
        triedNames,
        earliestResetAt,
        lastMessage: error?.message ?? '',
      })
    },
    prepareSecretEnvForSession: (sessionId, signal) => rt.prepareSecretEnvForSession?.(sessionId, signal),
    secretEnvForSession: sessionId => rt.secretEnvForSession?.(sessionId),
    isGroupSession: sessionId => rt.isGroupSession?.(sessionId) === true,
    boundRouteFor: (sessionId) => {
      const bot = rt.botOf?.(rt.selfOf?.(sessionId))
      if (bot === undefined) return undefined
      const ref = bot.model ?? bot.appliedModel
      const provider = ref === undefined ? undefined : splitRef(ref)?.provider
      return provider !== undefined && isLocalAgentRoute(provider) ? provider : null
    },
    boundModelFor: (sessionId) => {
      const bot = rt.botOf?.(rt.selfOf?.(sessionId))
      const ref = bot?.model ?? bot?.appliedModel
      const parts = ref === undefined ? undefined : splitRef(ref)
      return parts !== undefined && isLocalAgentRoute(parts.provider) ? parts.model : undefined
    },
    usedModels: route => usedRefs().map(ref => splitRef(ref)).filter(used => used?.provider === route).map(used => used.model),
    record: sessionId => store().sessions[sessionId],
    saveRecord: (sessionId, record) => {
      store().sessions[sessionId] = record
      noteKnownRouteSession(String(sessionId), record)
      if (typeof record?.route === 'string' && record.route !== '') {
        const trackers = routeSessionTrackers.get(record.route)
        if (trackers !== undefined) {
          for (const map of trackers) map.set(String(sessionId), record.cliSessionId)
        }
      }
      void rt.save().catch(() => {})
    },
    recordUsage: entry => rt.recordUsage?.(entry),
    savedWindow: (route, model) => {
      if (!safeWindowKey(route) || !safeWindowKey(model)) return undefined
      const byRoute = ownOf(store().windows, route)
      if (!byRoute || typeof byRoute !== 'object' || Array.isArray(byRoute)) return undefined
      return ownOf(byRoute, model)
    },
    saveWindow: (route, model, size) => {
      if (!safeWindowKey(route) || !safeWindowKey(model)) return
      const windows = store().windows
      let byRoute = ownOf(windows, route)
      if (!byRoute || typeof byRoute !== 'object' || Array.isArray(byRoute)) {
        byRoute = Object.create(null)
        windows[route] = byRoute
      }
      if (ownOf(byRoute, model) === size) return
      byRoute[model] = size
      rt.contextRuntime?.clearWindowCache?.()
      void rt.save().catch(() => {})
    },
    // A change that rides along with the next save: the CLI reports its context on
    // every model call.
    patchRecord: (sessionId, patch) => {
      const record = store().sessions[sessionId]
      if (record !== undefined) Object.assign(record, patch)
    },
    presetFor: sessionId => presetOf(rt, sessionId),
    requiredPresetFor: sessionId => requiredPresetOf(rt, sessionId),
    freshMemoryView: sessionId => rt.freshMemoryView?.(sessionId),
    onCompaction: (sessionId, info) => {
      rt.contextRuntime?.bumpEpoch(sessionId, info?.reason ?? 'cli-compaction')
      if (info?.reason === 'resume-dropped' && Number.isInteger(info?.compactions)) {
        rt.contextRuntime?.setCliCompactions(sessionId, info.compactions)
      }
      rt.renewMemory?.(sessionId)
    },
    switchOnResumeLost: sessionId => rt.isBotSession?.(sessionId) === true && rt.readOnly?.() === undefined,
    cwdFor: async (sessionId, session) => {
      // A configured folder can be gone (deleted, or a drive that is not mounted); the CLI then
      // cannot start there, so fall back to where this Session really is, then to the team folder.
      try {
        const found = await cliStartFolder({
          sessionId,
          session,
          resolveSession: async id => (await rt.resolveAgent(id)).session,
          readSessionHeader: rt.readSessionHeader,
          sessionFolder: rt.sessionFolder,
          isFolder: rt.isFolder,
          fallbacks: [rt.teamFolder?.(), tmpdir()],
        })
        return found ?? rt.teamFolder?.() ?? tmpdir()
      } catch {
        return rt.teamFolder?.() ?? tmpdir()
      }
    },
    extraDirsFor: sessionId => rt.extraDirsOfSession?.(sessionId) ?? [],
    probeCwd: () => mkdtempSync(join(tmpdir(), 'dsb-probe-')),
    ptcRuntime: () => serviceOf(ctx, 'ptcRuntime') ?? ctx.get?.('ptcRuntime'),
    toolsFor: (options, sessionId = options?.sessionId) => {
      // Close the coalesced tools/change mask window before reading live schemas
      // so a tools/list during a burst cannot leak connector-off tools (#3000).
      rt.flushPendingToolMasks?.()
      // DS Bot's own team tools cross the bridge; the CLI keeps its own. DSH's
      // schedule tools ride along too: they are not team tools (they belong to the
      // harness preset), but without them the CLI finds no scheduling tool in the
      // MCP catalog at all and falls back on its own native scheduler — invisible
      // to the user's team — exactly what the bridge instructions forbid.
      // Read live scoped schemas from the active Agent when available so
      // `notifications/tools/list_changed` immediately serves fresh tools/list
      // without waiting for the next adapter.stream() turn.
      const names = new Set([...rt.teamTools.map(def => def.name), 'approve_agent_action', ...BRIDGED_HARNESS_TOOLS])
      const liveAgent = sessionId === undefined ? undefined : ctx.get?.('agents')?.get?.(sessionId)
      const live = liveAgent === undefined ? undefined : toolSchemasOf(ctx, liveAgent)
      if (live !== undefined) return live.filter(tool => names.has(tool.name))
      // Under a PTC root whose bulk enumeration returns only `run_code` (or throws),
      // probe the registry per bridged tool name so Agent-scoped registrations and
      // restrictions remain authoritative (#2553).
      if (liveAgent !== undefined) {
        const probed = toolSchemasByName(ctx, liveAgent, names)
        if (probed !== undefined && probed.length > 0) return probed
      }
      const fromOptions = (options?.tools ?? []).filter(tool => names.has(tool.name))
      if (fromOptions.length > 0) return fromOptions
      // Last resort under a PTC-only stream (`options.tools === [run_code]`) when
      // the host cannot enumerate or look up bound tools by name: project the Bot's
      // currently scoped team/local-agent tools directly.
      const ptcOnly = Array.isArray(options?.tools) && options.tools.some(tool => tool?.name === 'run_code')
      if (ptcOnly && sessionId !== undefined && typeof rt.scopedToolsOf === 'function') {
        return rt.scopedToolsOf(sessionId).filter(tool => names.has(tool.name))
      }
      return []
    },
  })

  let registration
  let registeredRoutes = new Set()
  const llm = () => serviceOf(ctx, 'llm')
  const supported = () => typeof llm()?.registerAdapter === 'function'
  const usedRefs = () => [...new Set(Object.values(state.bots ?? {}).flatMap(bot => [bot.model, bot.appliedModel]).filter(Boolean))]
  // A route a Bot runs on stays registered when its CLI goes away: the turn then fails
  // with the repair card, and nothing moves the Bot to another run mode by itself.
  const activeGlobalRoutes = () => [...found.keys()].filter(route => isRouteEnabled(route))
  const activeProfileRoutes = () => profileRouteId().filter(route => found.has(splitProfileRoute(route).baseRoute) && isRouteEnabled(route))
  const servedRoutes = () => [...new Set([...activeGlobalRoutes(), ...activeProfileRoutes(), ...customRouteId(), ...usedRefs().map(ref => splitRef(ref)?.provider).filter(isLocalAgentRoute)])]
  function applyRoutes() {
    if (!supported()) return
    const candidates = servedRoutes()
    if (registration === undefined && candidates.length === 0) return
    const taken = new Set(llm().listProviders().map(provider => provider.id).filter(route => !registeredRoutes.has(route)))
    const routes = candidates.filter(route => {
      if (!taken.has(route)) return true
      rt.warn?.('ds-bot: skipping local agent route "%s": another adapter is registered', route)
      return false
    })
    // The initial registration needs at least one provider; an empty replace
    // is legal and keeps the adapter registered with zero routes.
    if (registration === undefined) {
      if (routes.length === 0) return
      registration = llm().registerAdapter(routes, adapter)
    } else registration.replace(routes)
    registeredRoutes = new Set(routes)
  }
  const snapshotRouteSignatures = () => {
    const signatures = new Map()
    const globals = globalsMap()
    for (const route of Object.keys(ENGINES)) {
      const alias = typeof globals[route]?.name === 'string' && globals[route].name.trim() !== ''
        ? globals[route].name.trim()
        : null
      signatures.set(route, {
        identitySig: JSON.stringify({ kind: 'global' }),
        enabled: globals[route]?.enabled !== false,
        displayName: alias,
        profileDir: null,
      })
    }
    for (const profile of visibleProfiles()) {
      if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) continue
      const route = profileRoute(profile.baseRoute, profile.id)
      const spec = engineSpecOf(route, [], [profile], { home: rt.home, globals })
      const envEntries = Object.entries(profile.env ?? {}).sort(([a], [b]) => a.localeCompare(b))
      signatures.set(route, {
        identitySig: JSON.stringify({
          kind: 'profile',
          profileDir: spec?.profileDir ?? null,
          env: envEntries,
        }),
        enabled: profile.enabled !== false,
        displayName: typeof profile.name === 'string' ? profile.name.trim() : null,
        profileDir: spec?.profileDir ?? null,
      })
    }
    return signatures
  }
  const snapshotAllRouteSessions = () => {
    const byRoute = new Map()
    for (const [sid, rec] of Object.entries(store().sessions ?? {})) {
      if (typeof rec?.route !== 'string' || rec.route === '') continue
      let map = byRoute.get(rec.route)
      if (map === undefined) {
        map = new Map()
        byRoute.set(rec.route, map)
      }
      map.set(sid, rec.cliSessionId)
    }
    return byRoute
  }
  let adoptedRouteSignatures = snapshotRouteSignatures()
  let knownRouteSessions = snapshotAllRouteSessions()
  const pendingStaleAdoptedSessions = new Map() // route -> Map<sessionId, cliSessionId>
  const routeSessionTrackers = new Map() // route -> Set<Map<sessionId, cliSessionId>>
  const trackRouteSessions = (route) => {
    const snapshot = snapshotRouteSessions(route)
    let set = routeSessionTrackers.get(route)
    if (set === undefined) {
      set = new Set()
      routeSessionTrackers.set(route, set)
    }
    set.add(snapshot)
    return {
      sessions: snapshot,
      stop: () => {
        const cur = routeSessionTrackers.get(route)
        if (cur === undefined) return
        cur.delete(snapshot)
        if (cur.size === 0) routeSessionTrackers.delete(route)
      },
    }
  }
  const noteKnownRouteSession = (sid, record) => {
    for (const map of knownRouteSessions.values()) map.delete(sid)
    if (typeof record?.route === 'string' && record.route !== '') {
      let map = knownRouteSessions.get(record.route)
      if (map === undefined) {
        map = new Map()
        knownRouteSessions.set(record.route, map)
      }
      map.set(sid, record.cliSessionId)
    }
  }
  const syncAdoptedRouteSignatures = () => {
    adoptedRouteSignatures = snapshotRouteSignatures()
    knownRouteSessions = snapshotAllRouteSessions()
  }
  // Custom agents hold a route whether or not their command resolves yet; a
  // missing one fails at prompt time with a typed error.
  try { applyRoutes() } catch (error) { rt.warn?.('ds-bot: initial local agent registration failed: %s', error) }
  const initialScan = scan().catch(error => rt.warn?.('ds-bot: initial local agent scan failed: %s', error))
  // Custom agents arrive with the state load; their routes register then too.
  void rt.load?.().then(() => {
    if (!disposed) {
      syncAdoptedRouteSignatures()
      applyRoutes()
      void ensureGrokProfileVersion()?.catch?.(() => {})
    }
  }).catch(() => {})
  const offSecretsChanged = rt.onSecretsChanged?.(() => {
    if (!disposed) void adapter.secretsChanged?.().catch(() => {})
  })
  const onLocalAgentsStoreSync = () => {
    if (!disposed) manager?.cancelStaleLeaseLogins?.()
  }
  rt.onLocalAgentsStoreSync = onLocalAgentsStoreSync
  let staleFlushTimer
  let staleFlushInFlight = false
  const schedulePendingStaleFlush = (delayMs = 0) => {
    if (disposed || pendingStaleAdoptedSessions.size === 0) return
    if (staleFlushTimer !== undefined) {
      if (delayMs > 0) return
      clearTimeout(staleFlushTimer)
      staleFlushTimer = undefined
    }
    staleFlushTimer = setTimeout(() => {
      staleFlushTimer = undefined
      void flushPendingStaleAdoptedSessions()
    }, delayMs)
    staleFlushTimer.unref?.()
  }
  const flushPendingStaleAdoptedSessions = async () => {
    if (disposed || staleFlushInFlight || pendingStaleAdoptedSessions.size === 0) return
    if (rt.readOnly?.() !== undefined) return
    staleFlushInFlight = true
    try {
      const leaseState = captureWriteLease()
      const toFlush = []
      for (const [route, staleMap] of pendingStaleAdoptedSessions) {
        for (const [sid, staleCliId] of staleMap) toFlush.push([route, sid, staleCliId])
      }
      if (toFlush.length === 0) return
      let committed = false
      const result = await rt.save?.({
        required: true,
        ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
        stage: () => {
          assertWriteLease(leaseState)
          const sessions = store().sessions
          const removed = []
          for (const [route, sid, staleCliId] of toFlush) {
            const rec = sessions[sid]
            if (rec !== undefined && rec.route === route && rec.cliSessionId === staleCliId) {
              removed.push([sid, rec])
              delete sessions[sid]
            }
          }
          return () => {
            for (const [sid, rec] of removed) {
              if (!Object.hasOwn(sessions, sid)) sessions[sid] = rec
            }
          }
        },
        commit: () => {
          assertWriteLease(leaseState)
          const sessions = store().sessions
          for (const [route, sid, staleCliId] of toFlush) {
            const rec = sessions[sid]
            if (rec !== undefined && rec.route === route && rec.cliSessionId === staleCliId) {
              delete sessions[sid]
            }
          }
          committed = true
        },
      })
      if (result?.skipped !== undefined) {
        if (!disposed && rt.readOnly?.() === undefined) schedulePendingStaleFlush(50)
        return
      }
      if (!committed) {
        const sessions = store().sessions
        for (const [route, sid, staleCliId] of toFlush) {
          const rec = sessions[sid]
          if (rec !== undefined && rec.route === route && rec.cliSessionId === staleCliId) {
            delete sessions[sid]
          }
        }
      }
      for (const [route, sid, staleCliId] of toFlush) {
        const staleMap = pendingStaleAdoptedSessions.get(route)
        if (staleMap?.get(sid) === staleCliId) {
          staleMap.delete(sid)
          if (staleMap.size === 0) pendingStaleAdoptedSessions.delete(route)
        }
      }
    } catch {
      if (!disposed && pendingStaleAdoptedSessions.size > 0 && rt.readOnly?.() === undefined) {
        schedulePendingStaleFlush(50)
      }
    } finally {
      staleFlushInFlight = false
      if (!disposed && pendingStaleAdoptedSessions.size > 0 && rt.readOnly?.() === undefined && staleFlushTimer === undefined) {
        schedulePendingStaleFlush(50)
      }
    }
  }
  const offAdopted = rt.onAdopted?.(() => {
    adoptionEpoch += 1
    adapter.dropWindows()
    rt.contextRuntime?.clearWindowCache?.()
    const prevSignatures = adoptedRouteSignatures
    const prevSessionsByRoute = knownRouteSessions
    const nextSignatures = snapshotRouteSignatures()
    adoptedRouteSignatures = nextSignatures
    let routesChangedOnAdopt = false
    const clearSignInProbeOnly = (route) => {
      const pState = profileProbes.get(route)
      if (pState !== undefined) {
        pState.signInAbort?.abort()
        profileProbes.delete(route)
      }
      const baseEntry = found.get(route)
      if (baseEntry !== undefined) {
        baseEntry.signInEpoch = ++nextProbeEpoch
        baseEntry.signInAbort?.abort()
        delete baseEntry.signInProbe
        delete baseEntry.signInAbort
        delete baseEntry.signedIn
        delete baseEntry.signedInAt
      }
    }
    for (const route of new Set([...prevSignatures.keys(), ...nextSignatures.keys(), ...profileProbes.keys()])) {
      const prev = prevSignatures.get(route)
      const next = nextSignatures.get(route)
      const identityChanged = (prev?.identitySig !== next?.identitySig) || (profileProbes.has(route) && next === undefined)
      const enabledChanged = !identityChanged && prev !== undefined && next !== undefined && prev.enabled !== next.enabled
      const displayChanged = !identityChanged && !enabledChanged && prev !== undefined && next !== undefined && prev.displayName !== next.displayName
      const profileDirChanged = prev !== undefined && next !== undefined && prev.profileDir !== next.profileDir
      if (profileDirChanged) {
        const prevSessions = prevSessionsByRoute.get(route)
        if (prevSessions !== undefined && prevSessions.size > 0) {
          const sessions = store().sessions
          let staleMap = pendingStaleAdoptedSessions.get(route)
          for (const [sid, rec] of Object.entries(sessions)) {
            if (rec?.route === route && prevSessions.has(sid) && rec?.cliSessionId === prevSessions.get(sid)) {
              if (staleMap === undefined) {
                staleMap = new Map()
                pendingStaleAdoptedSessions.set(route, staleMap)
              }
              staleMap.set(sid, rec.cliSessionId)
            }
          }
        }
      }
      if (identityChanged) {
        routesChangedOnAdopt = true
        bumpRouteConfigGen(route)
        if (profileProbes.has(route)) clearProfileProbe(route)
        clearSignInProbeOnly(route)
        manager?.clearIdentityCache(route)
        quotaProbes.invalidate(route, { dropLastGood: true })
        quotaFailover.clear(route)
      } else if (enabledChanged) {
        routesChangedOnAdopt = true
        bumpRouteConfigGen(route)
        clearSignInProbeOnly(route)
        quotaProbes.invalidate(route, { dropLastGood: false })
      } else if (displayChanged) {
        routesChangedOnAdopt = true
      }
    }
    if (pendingStaleAdoptedSessions.size > 0) {
      const sessions = store().sessions
      for (const [route, staleMap] of [...pendingStaleAdoptedSessions.entries()]) {
        for (const [sid, staleCliId] of [...staleMap.entries()]) {
          const rec = sessions[sid]
          if (rec !== undefined && rec.route === route && rec.cliSessionId === staleCliId) {
            delete sessions[sid]
          } else {
            // Already deleted or replaced by a fresher cliSessionId / route on disk.
            staleMap.delete(sid)
          }
        }
        if (staleMap.size === 0) pendingStaleAdoptedSessions.delete(route)
      }
    }
    knownRouteSessions = snapshotAllRouteSessions()
    manager?.cancelStaleLeaseLogins?.()
    adapter.invalidateStaleRoutes()
    applyRoutes()
    void ensureGrokProfileVersion()?.catch?.(() => {})
    if (routesChangedOnAdopt) {
      void rt.catalog?.({ fresh: true }).catch(() => {})
    }
    if (pendingStaleAdoptedSessions.size > 0 && rt.readOnly?.() === undefined) {
      // Defer past store.js's active `adopting` barrier so `save({ required: true, lease })`
      // acquires the post-adoption write lease and retries cleanly if transiently busy.
      schedulePendingStaleFlush(0)
    }
  })
  // The callback returns the disposer: running adapter.dispose() inside the
  // setup would leave the adapter disposed from the moment it installs.
  ctx.effect(() => async () => {
    disposed = true
    clearTimeout(staleFlushTimer)
    staleFlushTimer = undefined
    if (rt.onLocalAgentsStoreSync === onLocalAgentsStoreSync) delete rt.onLocalAgentsStoreSync
    offSecretsChanged?.()
    offAdopted?.()
    for (const entry of found.values()) {
      entry.versionAbort?.abort()
      entry.signInAbort?.abort()
    }
    for (const entry of profileProbes.values()) {
      entry.signInAbort?.abort()
    }
    profileProbes.clear()
    for (const waiters of configGates.values()) {
      for (const entry of waiters) entry.resolve()
    }
    configGates.clear()
    quotaFailover.clearAll()
    registration?.()
    // The manager's verdict decides whether shutdown was clean: a login child
    // or a close-started cleanup that could not be proven finished is a
    // shutdown failure, not a detail. The other teardowns still run to
    // completion first — the failure is reported after everything settleable
    // has settled (Hiro round-3 P1).
    const [scanResult, managerResult, quotaResult, adapterResult] = await Promise.allSettled([initialScan, disposeLocalAgentAccounts(), quotaProbes.dispose(), adapter.dispose()])
    if (rt.stopLocalAgentAccounts === disposeLocalAgentAccounts) rt.stopLocalAgentAccounts = undefined
    for (const result of [scanResult, quotaResult, adapterResult]) {
      if (result.status === 'rejected') rt.warn?.('ds-bot: local agents teardown failed: %s', result.reason)
    }
    if (managerResult.status === 'rejected') {
      rt.warn?.('ds-bot: account manager teardown failed: %s', managerResult.reason)
      throw managerResult.reason
    }
    if (managerResult.value?.settled === false) {
      const count = managerResult.value.remaining
      rt.warn?.('ds-bot: %d login child process(es) or cleanup(s) could not be proven finished during shutdown', count)
      throw new Error(`ds-bot: local agents shutdown incomplete: ${count} login child process(es) or cleanup(s) unproven`)
    }
  }, 'ds-bot: local agents')

  // ---------------------------------------------------------------------------
  // Helpers the rest of the host asks.

  const isLocalAgentRef = ref => isLocalAgentRoute(splitRef(ref)?.provider ?? '')
  // What a ref runs on: the local agent's route, or 'model' for DS Bot's own models.
  // Two refs with the same answer share a conversation; two with different ones never do.
  const engineOf = (ref) => {
    if (!ref) return undefined
    return isLocalAgentRef(ref) ? splitRef(ref).provider : 'model'
  }
  // The model the Bot asked for decides, not the one last applied, which lags behind it.
  const engineOfBot = bot => engineOf(bot?.model ?? bot?.appliedModel)
  const localAgentOf = (bot) => {
    const ref = bot?.model ?? bot?.appliedModel
    return ref !== undefined && isLocalAgentRef(ref) ? ref : undefined
  }
  const isLocalAgentSession = (sessionId) => {
    const bot = rt.botOf(rt.selfOf(sessionId))
    return bot !== undefined && localAgentOf(bot) !== undefined
  }

  // Honest execution boundaries for the coordination scheduler (`dsh-adapter.js`):
  // local CLIs own their internal tool loop, cannot be mid-turn forked to background,
  // and serialize per CLI session — without locking the shared workspace folder so
  // multiple local CLI Bots can work concurrently in the same team folder.
  const localAgentCapability = (botOrId) => {
    const bot = typeof botOrId === 'string'
      ? (rt.botOf?.(botOrId) ?? rt.botOf?.(rt.selfOf?.(botOrId)))
      : botOrId
    const ref = localAgentOf(bot)
    if (ref === undefined) {
      return {
        isLocalAgent: false,
        route: null,
        engineKind: null,
        executionKind: 'dsh',
        supportsD1D4: true,
        supportsSteer: true,
        serialPerSession: false,
        allowForkHandoff: true,
        exclusiveWorkspace: false,
        cwdPerProcess: false,
        supportsSecretEnv: true,
      }
    }
    const route = splitRef(ref)?.provider ?? null
    const baseRoute = route ? (splitProfileRoute(route)?.baseRoute ?? route) : null
    const spec = baseRoute ? engineSpecOf(baseRoute, customAgents()) : undefined
    const engineKind = spec?.kind ?? null
    // Codex (`turn/steer`) and Claude Code (`stream-json` stdin) accept mid-turn steer;
    // ACP engines process one prompt at a time and queue follow-ups as the next turn.
    const supportsSteer = engineKind === 'codex' || engineKind === 'claude'
    return {
      isLocalAgent: true,
      route,
      engineKind,
      executionKind: 'local_cli',
      supportsD1D4: false,
      supportsSteer,
      serialPerSession: true,
      allowForkHandoff: false,
      // Kept false intentionally so multiple local CLI Bots can work concurrently in a shared folder.
      exclusiveWorkspace: false,
      cwdPerProcess: spec?.cwdPerProcess === true,
      supportsSecretEnv: supportsSecretEnv(spec),
    }
  }

  // ---------------------------------------------------------------------------
  // approve_agent_action: the CLI's permission prompts arrive through it as an
  // ordinary approval card. It stays off rt.teamTools (the catalog every Bot
  // gets): it joins a local-agent Bot's scope, and is global below for every
  // other Session on a local route.

  rt.localAgentTools = [defineTool({
    name: 'approve_agent_action',
    description: 'Ask the user to approve an action you want to take: running a command, changing files, or reaching the network. The agent runtime asks this on your behalf when its own permission system wants a decision.',
    parameters: {
      action: { type: 'string', required: true, description: 'What the action does, in one line' },
      detail: { type: 'string', description: 'The exact command, paths, or arguments, when it helps the decision' },
    },
    output,
    localAgentOnly: true,
    async execute(args, exec) {
      if (exec.signal?.aborted) {
        adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, 'deny')
        return JSON.stringify({ decision: 'deny' })
      }
      if (rt.isFullAccessSession?.(exec.agent)) {
        adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, 'allow')
        return JSON.stringify({ decision: 'allow' })
      }
      const approval = ctx.get?.('approval')
      if (approval === undefined || exec.agent?.session === undefined) return 'denied: approvals are not available here'
      const text = `${args.action}${args.detail ? `\n${args.detail}` : ''}`
      const request = {
        agent: exec.agent,
        toolName: exec.name,
        ...(exec.callId !== undefined ? { callId: exec.callId } : {}),
        reason: text.slice(0, 500),
        displayReason: { en: text.slice(0, 500) },
        ...(exec.signal ? { signal: exec.signal } : {}),
      }
      const evidence = adapter.approvalEvidence(exec.agent.session.id, exec.callId)
        ?? (exec.rootCallId !== undefined ? adapter.approvalEvidence(exec.agent.session.id, exec.rootCallId) : undefined)
      const outcome = await (rt.requestActionApproval
        ? rt.requestActionApproval(request, evidence, { allowFullAccess: true })
        : approval.request(request))
      // The adapter decides the CLI's option from this structured result;
      // only an explicit {"decision":"allow"} counts. Report it in-process too:
      // under PTC the text DSH hands back is run_code's rendered output, not
      // this value, so parsing display text would turn an allow into a denial.
      const decision = outcome === 'allowed-once' ? 'allow' : 'deny'
      adapter.recordApprovalDecision(exec.agent?.session?.id, exec.rootCallId ?? exec.callId, decision)
      return JSON.stringify({ decision })
    },
  })]

  // Any Session can pick a local route, but a Bot's scope is the only one
  // tools.js gives approve_agent_action. Every other Session gets it globally
  // on the steps that run on a local route, so its CLI's prompts are asked.
  // DSH 0.3.0 removed `tools.register(def, { when })`; use a scoped `tools.include`
  // source when available so `approve_agent_action` never leaks into non-local sessions.
  const tools = ctx.get?.('tools')
  const approveTool = rt.localAgentTools[0]
  if (typeof tools?.include === 'function') {
    const isLocalNonBot = (scope) => {
      const agent = scope?.session !== undefined ? scope : undefined
      if (agent === undefined || rt.isBotSession?.(agent.session?.id) === true) return false
      const provider = agent.session?.requestHeader?.()?.config?.provider ?? agent.options?.provider
      return isLocalAgentRoute(provider)
    }
    ctx.effect(() => tools.include({
      get: (name, scope) => (name === approveTool.name && isLocalNonBot(scope) ? approveTool : undefined),
      getAll: scope => (isLocalNonBot(scope) ? [approveTool] : []),
    }), 'ds-bot: local agent approvals')
  } else if (typeof tools?.register === 'function') {
    ctx.effect(() => tools.register(approveTool, {
      when: ({ agent, modelSelection }) => isLocalAgentRoute(modelSelection?.provider) && rt.isBotSession?.(agent?.session?.id) !== true,
    }), 'ds-bot: local agent approvals')
  }

  // ---------------------------------------------------------------------------
  // The Settings page's endpoints.

  const detected = () => [...found.values()].filter(entry => registeredRoutes.has(entry.route) || !isRouteEnabled(entry.route)).map(entry => {
    const quota = quotaProbes.peek(entry.route)
    const gCfg = globalConfigOf(entry.route)
    const alias = typeof gCfg.name === 'string' && gCfg.name.trim() !== '' ? gCfg.name.trim() : null
    const enabled = gCfg.enabled !== false
    const autoFailover = gCfg.autoFailover !== false
    return {
      route: entry.route, name: entry.name, alias,
      displayName: alias ? `${entry.name} (${alias})` : entry.name,
      path: entry.path, version: entry.version ?? null, signIn: entry.signIn,
      signedIn: entry.signedIn ?? null, supportsProfiles: supportsProfiles(entry.route),
      enabled, autoFailover,
      // Whether this CLI has a sign-in check at all. Without one, `signedIn` stays null
      // and the page says "Sign-in unknown" instead of reading null as "not signed in" (#2648).
      signInCheckable: signedInFor(ENGINES[entry.route], entry.path, { platform }) !== undefined,
      supportsQuota: enabled && supportsQuota(ENGINES[entry.route]?.quota, entry.version),
      quota,
      cooldown: quotaFailover.statusOf(entry.route, { quotaView: quota }),
      configGen: routeConfigGen.get(entry.route) ?? 0,
    }
  })
  const profileViewOf = (profile, { remote = false } = {}) => {
    const route = profileRoute(profile.baseRoute, profile.id)
    const baseFound = found.get(profile.baseRoute)
    const spec = engineSpecOf(route, [], [profile], { home: rt.home, globals: globalsMap() })
    const pState = profileProbes.get(route)
    const enabled = profile.enabled !== false
    const autoFailover = profile.autoFailover !== false
    const available = Boolean(baseFound && (registeredRoutes.has(route) || !enabled))
    const quota = quotaProbes.peek(route)
    const envKeys = Object.keys(profile.env ?? {})
    return {
      id: profile.id,
      baseRoute: profile.baseRoute,
      route,
      name: profile.name,
      displayName: spec?.name ?? `${ENGINES[profile.baseRoute]?.name ?? profile.baseRoute} (${profile.name})`,
      ...(remote
        ? { envCount: envKeys.length, signIn: null }
        : {
            configDir: spec?.profileDir ?? profile.configDir ?? null,
            customConfigDir: profile.configDir ?? null,
            env: profile.env ?? {},
            signIn: signInFor(spec, baseFound?.path, { platform }),
          }),
      enabled,
      autoFailover,
      available,
      path: baseFound?.path ?? null,
      version: baseFound?.version ?? null,
      signedIn: baseFound ? (pState?.signedIn ?? null) : null,
      supportsQuota: enabled && available && supportsQuota(spec?.quota, baseFound?.version),
      quota,
      cooldown: quotaFailover.statusOf(route, { quotaView: quota }),
      configGen: routeConfigGen.get(route) ?? 0,
    }
  }
  const profilesView = ({ remote = false } = {}) => visibleProfiles()
    .filter(profile => ENGINES[profile?.baseRoute] !== undefined && isValidProfileId(profile?.id))
    .map(profile => profileViewOf(profile, { remote }))
  const customView = () => store().custom.map(agent => ({ ...agent, route: customRoute(agent.id), available: registeredRoutes.has(customRoute(agent.id)) }))

  const findProfile = (body) => {
    if (typeof body?.route === 'string' && body.route.trim() !== '') {
      const split = splitProfileRoute(body.route.trim())
      if (split === null) return { index: -1, entry: undefined }
      const index = store().profiles.findIndex(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
      return { index, entry: index === -1 ? undefined : store().profiles[index] }
    }
    const baseRoute = typeof body?.baseRoute === 'string' ? body.baseRoute.trim() : ''
    const id = typeof body?.id === 'string' ? body.id.trim() : ''
    if (baseRoute === '' || id === '') return { index: -1, entry: undefined }
    const index = store().profiles.findIndex(profile => profile?.baseRoute === baseRoute && profile?.id === id)
    return { index, entry: index === -1 ? undefined : store().profiles[index] }
  }

  const snapshotRouteSessions = (route) => {
    const out = new Map()
    for (const [sessionId, record] of Object.entries(store().sessions ?? {})) {
      if (record?.route === route) out.set(sessionId, record.cliSessionId)
    }
    return out
  }

  const hasMatchingRouteSessions = (route, targetSessions) => {
    if (!(targetSessions instanceof Map) || targetSessions.size === 0) return false
    for (const [sessionId, record] of Object.entries(store().sessions ?? {})) {
      if (record?.route === route && targetSessions.has(sessionId) && record.cliSessionId === targetSessions.get(sessionId)) {
        return true
      }
    }
    return false
  }

  const clearRouteSessions = (route, targetSessions = null) => {
    const sessions = store().sessions
    for (const [sessionId, record] of Object.entries(sessions)) {
      if (record?.route !== route) continue
      if (targetSessions instanceof Map) {
        if (!targetSessions.has(sessionId) || record.cliSessionId !== targetSessions.get(sessionId)) continue
      }
      delete sessions[sessionId]
      knownRouteSessions.get(route)?.delete(sessionId)
    }
  }

  // Collects active, retired, and Bot-referenced profile IDs for a base CLI route
  // so removing and recreating a profile never silently rebinds an existing Bot.
  const reservedProfileIds = (baseRoute) => {
    const activeIds = new Set(
      store().profiles
        .filter(profile => profile?.baseRoute === baseRoute && typeof profile.id === 'string')
        .map(profile => profile.id),
    )
    const retiredOrReferencedIds = new Set()
    for (const route of store().retiredProfiles) {
      const split = splitProfileRoute(route)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    for (const ref of usedRefs()) {
      const split = splitProfileRoute(splitRef(ref)?.provider)
      if (split?.baseRoute === baseRoute) retiredOrReferencedIds.add(split.profileId)
    }
    const allIds = new Set([...activeIds, ...retiredOrReferencedIds])
    return { activeIds, retiredOrReferencedIds, allIds }
  }

  // One CLI's models: the first look starts that CLI, later ones read what it said.
  const localAgentModels = route => (registeredRoutes.has(route) ? adapter.probeModels(route) : Promise.resolve([]))
  const localAgentWorkspaceModels = (route, model, cwd, options) => {
    if (!registeredRoutes.has(route) || !adapter.specOf(route)?.modelScopedThoughtLevels) return undefined
    return adapter.modelsInWorkspace(route, model, cwd ?? rt.teamFolder?.() ?? tmpdir(), options)
  }

  const resolveQuotaTarget = (route) => {
    if (typeof route !== 'string' || route === '') return null
    if (Object.hasOwn(ENGINES, route)) {
      const spec = ENGINES[route]
      return spec?.quota === undefined ? null : { route, baseRoute: route, spec, isProfile: false }
    }
    const split = splitProfileRoute(route)
    if (split === null) return null
    const spec = engineSpecOf(route, [], visibleProfiles(), { home: rt.home })
    if (spec?.quota === undefined) return null
    return { route, baseRoute: split.baseRoute, spec, isProfile: true }
  }

  async function readRouteQuota(route, { refresh = false } = {}) {
    if (typeof route !== 'string' || route === '') return unsupportedQuota('engine')
    await initialScan
    const target = resolveQuotaTarget(route)
    if (target === null) return unsupportedQuota('engine')
    const entry = found.get(target.baseRoute)
    if (disposed || entry === undefined || !registeredRoutes.has(route) || !isRouteEnabled(route) || adapter.hasRouteGate(route)) {
      return unsupportedQuota('unavailable')
    }
    const signedIn = target.isProfile ? profileProbes.get(route)?.signedIn : entry.signedIn
    if (signedIn === false) {
      quotaProbes.invalidate(route, { dropLastGood: true })
      return unsupportedQuota('not-signed-in')
    }
    const gen = routeConfigGen.get(route) ?? 0
    const quota = target.spec.quota
    const view = await quotaProbes.read(route, {
      refresh,
      async probe(signal) {
        signal.throwIfAborted()
        if (adapter.hasRouteGate(route) || (routeConfigGen.get(route) ?? 0) !== gen) {
          return { status: 'stale' }
        }
        let detectedVersion = entry.version
        if (quota.minVersion !== undefined) {
          // An older CLI may treat an unknown slash command as a model prompt.
          const version = await checkVersion(entry.path, target.spec.version ?? ['--version'], probeEnv(target.spec.env ?? {}), { signal })
          signal.throwIfAborted()
          if (!version?.ok || !supportsQuota(quota, version.version)) {
            return { status: 'unsupported', unsupportedReason: 'version' }
          }
          detectedVersion = version.version
        }
        if (adapter.hasRouteGate(route) || !isRouteEnabled(route) || (routeConfigGen.get(route) ?? 0) !== gen) {
          return { status: 'stale' }
        }
        const probed = await quota.probe(entry.path, {
          signal,
          env: target.spec.env ?? {},
          version: detectedVersion,
          ...(target.spec.socketDir ? { socketDir: target.spec.socketDir } : {}),
          readLive: target.spec.kind === 'codex'
            ? (sig) => adapter.readLiveQuota(route, { signal: sig })
            : undefined,
        })
        if (adapter.hasRouteGate(route) || (routeConfigGen.get(route) ?? 0) !== gen) {
          return { status: 'stale' }
        }
        return probed
      },
    })
    // Never call quotaProbes.invalidate(route) when gen moved on: a newer config
    // generation may already have its own in-flight probe that must not be aborted.
    if ((routeConfigGen.get(route) ?? 0) !== gen || adapter.hasRouteGate(route)) {
      return unsupportedQuota('unavailable')
    }
    if (quotaFailover.observeQuota(route, view)) {
      unblockSameEngineBots(route, { includeQuota: true, includeSignIn: true, includeDisabled: true })
    }
    return view
  }

  const quotaEligibleRoutes = () => {
    const routes = []
    for (const entry of found.values()) {
      if (isRouteEnabled(entry.route) && registeredRoutes.has(entry.route) && supportsQuota(ENGINES[entry.route]?.quota, entry.version)) {
        routes.push(entry.route)
      }
    }
    for (const profile of visibleProfiles()) {
      if (ENGINES[profile?.baseRoute] === undefined || !isValidProfileId(profile?.id)) continue
      if (profile.enabled === false) continue
      const route = profileRoute(profile.baseRoute, profile.id)
      const baseFound = found.get(profile.baseRoute)
      const spec = engineSpecOf(route, [], [profile], { home: rt.home, globals: globalsMap() })
      if (baseFound !== undefined && registeredRoutes.has(route) && supportsQuota(spec?.quota, baseFound.version)) {
        routes.push(route)
      }
    }
    return routes
  }

  async function localAgentsEndpoint(endpoint, body, { remote = false } = {}) {
    switch (endpoint) {
      case 'local-agents': {
        await scan()
        return freshList({ remote })
      }
      case 'local-agent-refresh': {
        adapter.dropModelCache()
        manager.clearIdentityCache()
        await scan({ force: true })
        await rt.catalog?.({ fresh: true })
        const list = await freshList({ forceSignIn: true, forceVersion: true, remote })
        for (const agent of list.detected) {
          // Quota probe invalidation and runtime cooldown clearing are computer-only;
          // a paired remote device refreshing CLI status must not wipe cached quota
          // exhaustion or unblock quota-blocked Bots.
          if (!remote) {
            quotaProbes.invalidate(agent.route, { dropLastGood: agent.signedIn === false })
            if (agent.signedIn === true || agent.signedIn === false) quotaFailover.clearCooldown(agent.route)
          }
          agent.quota = quotaProbes.peek(agent.route)
          agent.cooldown = quotaFailover.statusOf(agent.route, { quotaView: agent.quota })
          if (agent.signedIn === true && agent.cooldown?.coolingDown !== true) {
            unblockSameEngineBots(agent.route, {
              includeQuota: !remote,
              includeSignIn: isRouteRunnable(agent.route) && !adapter.hasRouteGate(agent.route),
              includeDisabled: true,
            })
          }
        }
        for (const profile of list.profiles) {
          if (!remote) {
            quotaProbes.invalidate(profile.route, { dropLastGood: profile.signedIn === false })
            if (profile.signedIn === true || profile.signedIn === false) quotaFailover.clearCooldown(profile.route)
          }
          profile.quota = quotaProbes.peek(profile.route)
          profile.cooldown = quotaFailover.statusOf(profile.route, { quotaView: profile.quota })
          if (profile.signedIn === true && profile.cooldown?.coolingDown !== true) {
            unblockSameEngineBots(profile.route, {
              includeQuota: !remote,
              includeSignIn: isRouteRunnable(profile.route) && !adapter.hasRouteGate(profile.route),
              includeDisabled: true,
            })
          }
        }
        return list
      }
      case 'local-agent-models': {
        const models = await localAgentModels(String(body.route ?? ''))
        await rt.catalog?.({ fresh: true })
        return models
      }
      case 'local-agent-quota': {
        const route = typeof body?.route === 'string' ? body.route : ''
        return readRouteQuota(route, { refresh: body?.refresh === true })
      }
      case 'local-agent-quotas': {
        if (body?.cachedOnly === true) {
          await initialScan
          const routes = Array.isArray(body?.routes)
            ? [...new Set(body.routes.filter(route => typeof route === 'string' && route !== ''))]
            : quotaEligibleRoutes()
          const quotas = {}
          const configGens = {}
          for (const route of routes) {
            quotas[route] = quotaProbes.peek(route)
            configGens[route] = routeConfigGen.get(route) ?? 0
          }
          return { quotas, configGens }
        }
        await scan()
        await Promise.all([probeVersions(), probeSignIns()])
        const routes = Array.isArray(body?.routes)
          ? [...new Set(body.routes.filter(route => typeof route === 'string' && route !== ''))]
          : quotaEligibleRoutes()
        const configGens = {}
        const entries = await Promise.all(routes.map(async (route) => {
          const genBefore = routeConfigGen.get(route) ?? 0
          const view = await readRouteQuota(route, { refresh: body?.refresh === true })
          const genAfter = routeConfigGen.get(route) ?? 0
          if (genBefore === genAfter) configGens[route] = genAfter
          return [route, view]
        }))
        return { quotas: Object.fromEntries(entries), configGens }
      }
      case 'local-agent-add': {
        const clean = validateCustom(body)
        await refreshSearchDirs()
        if (findExecutable(clean.command) === undefined && !clean.command.includes('/') && !clean.command.includes('\\')) {
          throw new Error(`No program named ${clean.command} was found`)
        }
        const entry = { id: `agent-${Date.now().toString(36)}`, ...clean }
        store().custom.push(entry)
        applyRoutes()
        await rt.save()
        return { ...entry, route: customRoute(entry.id) }
      }
      case 'local-agent-update': {
        const entry = store().custom.find(agent => agent.id === body.id)
        if (entry === undefined) throw new Error('Unknown agent')
        const prevSupportsSecretEnv = entry.supportsSecretEnv === true
        const clean = validateCustom({
          name: body.name ?? entry.name,
          command: body.command ?? entry.command,
          args: body.args ?? entry.args,
          supportsSecretEnv: body.supportsSecretEnv,
        })
        const route = customRoute(entry.id)
        const launchChanged = clean.command !== entry.command || JSON.stringify(clean.args) !== JSON.stringify(entry.args ?? [])
        // Changing how a custom ACP agent launches invalidates any prior
        // secret-env opt-in unless the caller explicitly passes `supportsSecretEnv: true`.
        if (!launchChanged && body.supportsSecretEnv === undefined && prevSupportsSecretEnv) {
          clean.supportsSecretEnv = true
        }
        const secretEnvChanged = prevSupportsSecretEnv !== (clean.supportsSecretEnv === true)
        Object.assign(entry, clean)
        if (clean.supportsSecretEnv !== true) delete entry.supportsSecretEnv
        adapter.dropModelCache(route)
        if (launchChanged) {
          dropPersistedWindows(route)
          adapter.dropWindows(route)
          rt.contextRuntime?.clearWindowCache?.()
        }
        if (launchChanged || secretEnvChanged) {
          await adapter.closeRoute(
            route,
            secretEnvChanged ? 'the local agent secret environment setting changed' : 'the local agent launch configuration changed',
            { preservePendingCalls: true },
          )
        }
        await rt.save()
        return { ...entry, route }
      }
      case 'local-agent-remove': {
        const at = store().custom.findIndex(agent => agent.id === body.id)
        if (at === -1) throw new Error('Unknown agent')
        const [removed] = store().custom.splice(at, 1)
        const route = customRoute(removed.id)
        dropPersistedWindows(route)
        adapter.dropModelCache(route)
        adapter.dropWindows(route)
        rt.contextRuntime?.clearWindowCache?.()
        applyRoutes()
        await adapter.closeRoute(route, 'the local agent was removed', { code: 'LOCAL_AGENT_MISSING' })
        await rt.save()
        return customView()
      }
      case 'local-agent-profile-add':
        if (remote && (body?.configDir !== undefined || body?.env !== undefined)) {
          throw Object.assign(
            new Error('Profile config folder and environment overrides can only be set on this computer'),
            { code: 'bot/refused' },
          )
        }
        return withConfigLock(async () => {
          const leaseState = captureWriteLease()
          const baseRoute = String(body?.baseRoute ?? '').trim()
          const { activeIds, retiredOrReferencedIds, allIds } = reservedProfileIds(baseRoute)
          const clean = validateProfile(body ?? {}, { existingIds: allIds })
          if (activeIds.has(clean.id)) throw invalid(`A profile with ID "${clean.id}" already exists for ${ENGINES[clean.baseRoute].name}`)
          if (retiredOrReferencedIds.has(clean.id)) {
            throw invalid(`Profile ID "${clean.id}" for ${ENGINES[clean.baseRoute].name} was previously removed or is still referenced by a Bot; choose a different ID`)
          }
          // A named Grok account is only as isolated as the `--leader-socket`
          // flag behind it; creating one on a CLI without the evidence would
          // build an account whose sessions silently share the global leader.
          if (clean.baseRoute === 'local-grok-cli') {
            await scan()
            await probeVersions()
            assertWriteLease(leaseState)
            const version = found.get(clean.baseRoute)?.version
            if (!grokSocketIsolationAvailable(version)) {
              throw invalid(`A named Grok account needs Grok ${MIN_GROK_SOCKET_VERSION} or newer; this installation cannot isolate the leader socket a profile depends on`)
            }
          }
          assertWriteLease(leaseState)
          const managed = clean.configDir === undefined
          const dir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
          validateProfileDirUnique(clean.baseRoute, dir, store().profiles, { home: rt.home })
          const createdManagedDir = managed && !existsSync(dir)
          ensureProfileDir(dir, { managed })
          const addedRoute = profileRoute(clean.baseRoute, clean.id)
          pendingProfileAdds.add(addedRoute)
          let committed = false
          try {
            if (!found.has(clean.baseRoute)) await scan()
            assertWriteLease(leaseState)
            const [, candidateSignedIn] = await Promise.all([probeVersions(), probeCandidateProfileSignIn(clean)])
            const publishAddedProbe = () => {
              bumpRouteConfigGen(addedRoute)
              clearProfileProbe(addedRoute)
              profileProbes.set(addedRoute, { signedIn: candidateSignedIn, signedInAt: now() })
            }
            assertWriteLease(leaseState)
            // Transactional save: stage -> snapshot -> revert happens synchronously
            // inside store.js before any disk I/O, and commit() publishes clean ONLY
            // after the atomic rename succeeds (failing closed if the write lock was lost).
            await rt.save({
              required: true,
              ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
              stage: () => {
                assertWriteLease(leaseState)
                store().profiles.push(clean)
                return () => {
                  const at = store().profiles.indexOf(clean)
                  if (at !== -1) store().profiles.splice(at, 1)
                }
              },
              commit: () => {
                assertWriteLease(leaseState)
                store().profiles.push(clean)
                publishAddedProbe()
                committed = true
              },
            })
            if (!committed) {
              if (!store().profiles.includes(clean)) store().profiles.push(clean)
              publishAddedProbe()
              committed = true
            }
          } catch (error) {
            const at = store().profiles.indexOf(clean)
            if (at !== -1) store().profiles.splice(at, 1)
            clearProfileProbe(addedRoute)
            manager.clearIdentityCache(addedRoute)
            if (createdManagedDir) {
              try { rmdirSync(dir) } catch { /* leave non-empty or already removed dir untouched */ }
            }
            throw error
          } finally {
            pendingProfileAdds.delete(addedRoute)
          }
          syncAdoptedRouteSignatures()
          applyRoutes()
          await rt.catalog?.({ fresh: true }).catch(() => {})
          if (clean.enabled !== false && profileProbes.get(addedRoute)?.signedIn !== false) {
            unblockSameEngineBots(addedRoute, { includeQuota: true, includeSignIn: true, includeDisabled: true })
          }
          return profileViewOf(clean, { remote })
        })
      case 'local-agent-profile-update':
        if (remote && (body?.configDir !== undefined || body?.env !== undefined)) {
          throw Object.assign(
            new Error('Profile config folder and environment overrides can only be changed on this computer'),
            { code: 'bot/refused' },
          )
        }
        return withConfigLock(async () => {
          const leaseState = captureWriteLease()
          const { entry } = findProfile(body)
          if (entry === undefined) throw new Error('Unknown profile')
          const route = profileRoute(entry.baseRoute, entry.id)
          const prevDir = entry.configDir ?? defaultProfileDir(rt.home, entry.baseRoute, entry.id)
          const prevEnv = JSON.stringify(entry.env ?? {})
          const prevEnabled = entry.enabled !== false
          const prevAutoFailover = entry.autoFailover !== false
          const nextConfigDir = body?.configDir === undefined ? entry.configDir : body.configDir
          const nextEnv = body?.env === undefined ? entry.env : body.env
          const nextEnabled = body?.enabled === undefined ? entry.enabled : (body.enabled === false ? false : undefined)
          const nextAutoFailover = body?.autoFailover === undefined ? entry.autoFailover : (body.autoFailover === false ? false : undefined)
          const clean = validateProfile({
            id: entry.id,
            baseRoute: entry.baseRoute,
            name: body?.name ?? entry.name,
            configDir: nextConfigDir,
            env: nextEnv,
            enabled: nextEnabled,
            autoFailover: nextAutoFailover,
          })
          const managed = clean.configDir === undefined
          const newDir = clean.configDir ?? defaultProfileDir(rt.home, clean.baseRoute, clean.id)
          validateProfileDirUnique(clean.baseRoute, newDir, store().profiles, { home: rt.home, ignoreId: entry.id })
          const dirChanged = newDir !== prevDir
          const configChanged = dirChanged || JSON.stringify(clean.env ?? {}) !== prevEnv
          const enabledNow = clean.enabled !== false
          const enabledChanged = enabledNow !== prevEnabled
          const autoFailoverNow = clean.autoFailover !== false
          const autoFailoverEnabled = !prevAutoFailover && autoFailoverNow
          const release = adapter.gateRoute(route)
          const releaseConfigGate = gateConfigRoute(route)
          const snapshot = {
            name: entry.name,
            configDir: entry.configDir,
            hadConfigDir: Object.hasOwn(entry, 'configDir'),
            env: entry.env,
            hadEnv: Object.hasOwn(entry, 'env'),
            enabled: entry.enabled,
            hadEnabled: Object.hasOwn(entry, 'enabled'),
            autoFailover: entry.autoFailover,
            hadAutoFailover: Object.hasOwn(entry, 'autoFailover'),
          }
          const applyNextEntry = (target) => {
            target.name = clean.name
            if (clean.configDir !== undefined) target.configDir = clean.configDir
            else delete target.configDir
            if (clean.env !== undefined && Object.keys(clean.env).length > 0) target.env = clean.env
            else delete target.env
            if (clean.enabled === false) target.enabled = false
            else delete target.enabled
            if (clean.autoFailover === false) target.autoFailover = false
            else delete target.autoFailover
          }
          const restoreEntry = (target) => {
            target.name = snapshot.name
            if (snapshot.hadConfigDir) target.configDir = snapshot.configDir
            else delete target.configDir
            if (snapshot.hadEnv) target.env = snapshot.env
            else delete target.env
            if (snapshot.hadEnabled) target.enabled = snapshot.enabled
            else delete target.enabled
            if (snapshot.hadAutoFailover) target.autoFailover = snapshot.autoFailover
            else delete target.autoFailover
          }
          let unblockAfterRelease = false
          const blocksConcurrentProbe = configChanged || (enabledChanged && enabledNow)
          if (blocksConcurrentProbe) pendingConfigUpdates.add(route)
          try {
            await manager.cancelLogin(route, { cancelPending: false })
            try {
              await manager.healRoute(route)
            } catch (error) {
              throw Object.assign(
                new Error(`the profile update cannot start until the earlier session cleanup is saved; retry the update`),
                { code: 'bot/invalid', cause: error },
              )
            }
            assertWriteLease(leaseState)
            ensureProfileDir(newDir, { managed })
            const candidateEntry = { ...entry }
            applyNextEntry(candidateEntry)
            let candidateSignedIn
            let hasCandidateSignedIn = false
            if (configChanged) {
              bumpRouteConfigGen(route)
              quotaProbes.invalidate(route, { dropLastGood: true })
              await adapter.closeRoute(route, 'the local agent configuration changed', { code: 'LOCAL_AGENT_EXIT' })
              if (enabledNow) {
                candidateSignedIn = await probeCandidateProfileSignIn(candidateEntry)
                hasCandidateSignedIn = true
              }
            } else if (enabledChanged && enabledNow) {
              candidateSignedIn = await probeCandidateProfileSignIn(candidateEntry)
              hasCandidateSignedIn = true
            }
            assertWriteLease(leaseState)
            const publishCommittedProbe = () => {
              if (!configChanged && !hasCandidateSignedIn) return
              bumpRouteConfigGen(route)
              if (configChanged) {
                clearProfileProbe(route)
                manager.clearIdentityCache(route)
              } else {
                profileProbes.get(route)?.signInAbort?.abort()
                profileProbes.delete(route)
              }
              if (hasCandidateSignedIn) {
                profileProbes.set(route, { signedIn: candidateSignedIn, signedInAt: now() })
              }
            }
            const applyCommittedChanges = () => {
              applyNextEntry(entry)
              if (configChanged) dropPersistedWindows(route)
              if (dirChanged) clearRouteSessions(route)
              publishCommittedProbe()
            }
            let committed = false
            await rt.save({
              required: true,
              ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
              stage: () => {
                assertWriteLease(leaseState)
                applyNextEntry(entry)
                const windows = store().windows
                const hadWindow = configChanged && safeWindowKey(route) && Object.hasOwn(windows, route)
                const prevWindow = hadWindow ? windows[route] : undefined
                if (hadWindow) delete windows[route]
                const removedSessions = []
                if (dirChanged) {
                  const sessions = store().sessions
                  for (const [sid, rec] of Object.entries(sessions)) {
                    if (rec?.route === route) {
                      removedSessions.push([sid, rec])
                      delete sessions[sid]
                    }
                  }
                }
                return () => {
                  restoreEntry(entry)
                  if (hadWindow && !Object.hasOwn(windows, route)) {
                    windows[route] = prevWindow
                  }
                  if (removedSessions.length > 0) {
                    const sessions = store().sessions
                    for (const [sid, rec] of removedSessions) {
                      if (!Object.hasOwn(sessions, sid)) sessions[sid] = rec
                    }
                  }
                }
              },
              commit: () => {
                assertWriteLease(leaseState)
                applyCommittedChanges()
                committed = true
              },
            })
            if (!committed) {
              assertWriteLease(leaseState)
              applyCommittedChanges()
            }
            if (!configChanged && enabledChanged && !enabledNow) {
              bumpRouteConfigGen(route)
              await adapter.closeRoute(route, 'the local agent account was disabled', { code: 'LOCAL_AGENT_MISSING' })
              quotaProbes.invalidate(route)
            }
            if (configChanged) {
              adapter.dropWindows(route)
              rt.contextRuntime?.clearWindowCache?.()
            }
            syncAdoptedRouteSignatures()
            if (enabledChanged) applyRoutes()
            await rt.catalog?.({ fresh: true }).catch(() => {})
            if ((enabledChanged && enabledNow) || (autoFailoverEnabled && enabledNow) || (configChanged && enabledNow && candidateSignedIn === true)) {
              unblockAfterRelease = true
            }
          } catch (error) {
            if (store().profiles.includes(entry)) restoreEntry(entry)
            if (enabledChanged) applyRoutes()
            throw error
          } finally {
            if (blocksConcurrentProbe) pendingConfigUpdates.delete(route)
            releaseConfigGate()
            if (typeof release === 'function') release()
          }
          if (unblockAfterRelease) {
            if (entry.baseRoute === 'local-grok-cli') await ensureGrokProfileVersion()?.catch?.(() => {})
            const signedInNow = profileProbes.get(route)?.signedIn
            const runnable = quotaFailover.selectRoute(route, {
              candidates: sameEngineCandidates(route),
              hasRouteGate: candidate => adapter.hasRouteGate(candidate),
              isRouteParked,
              signInState: signInStateOf,
              peekQuota: candidate => quotaProbes.peek(candidate),
            })
            if (runnable?.route != null && isRouteRunnable(runnable.route)) {
              unblockSameEngineBots(route, {
                includeQuota: autoFailoverEnabled || signedInNow !== false,
                includeSignIn: true,
                includeDisabled: enabledChanged && enabledNow,
              })
            }
          }
          return profileViewOf(entry, { remote })
        })
      case 'local-agent-profile-remove':
        return withConfigLock(async () => {
          const leaseState = captureWriteLease()
          const { entry } = findProfile(body)
          if (entry === undefined) throw new Error('Unknown profile')
          const route = profileRoute(entry.baseRoute, entry.id)
          const assertExpectedRefs = () => {
            if (!body?.expectedRefs || typeof body.expectedRefs !== 'object') return
            const actualRefs = accountRefsOf(route)
            const exp = body.expectedRefs
            const changed = actualRefs.bots !== Number(exp.bots ?? 0)
              || actualRefs.rooms !== Number(exp.rooms ?? 0)
              || actualRefs.classic !== Number(exp.classic ?? 0)
              || actualRefs.archived !== Number(exp.archived ?? 0)
            if (changed) {
              throw Object.assign(
                new Error('Account usage changed before removal; review the updated references and confirm again.'),
                { code: 'bot/conflict', refs: actualRefs },
              )
            }
          }
          assertExpectedRefs()
          const release = adapter.gateRoute(route)
          const releaseConfigGate = gateConfigRoute(route)
          pendingConfigUpdates.add(route)
          try {
            await manager.cancelLogin(route, { cancelPending: false })
            try {
              await manager.healRoute(route)
            } catch (error) {
              throw Object.assign(
                new Error(`the profile cannot be removed until the earlier session cleanup is saved; retry the removal`),
                { code: 'bot/invalid', cause: error },
              )
            }
            assertWriteLease(leaseState)
            const existsNow = store().profiles.some(profile => profile?.baseRoute === entry.baseRoute && profile?.id === entry.id)
            if (!existsNow) throw new Error('Unknown profile')
            bumpRouteConfigGen(route)
            await adapter.closeRoute(route, 'the local agent profile was removed', { code: 'LOCAL_AGENT_MISSING' })
            assertWriteLease(leaseState)
            const applyRemoval = () => {
              const idx = store().profiles.findIndex(profile => profile?.baseRoute === entry.baseRoute && profile?.id === entry.id)
              if (idx !== -1) store().profiles.splice(idx, 1)
              const retired = store().retiredProfiles
              if (!retired.includes(route)) retired.push(route)
              dropPersistedWindows(route)
              clearRouteSessions(route)
            }
            let committed = false
            await rt.save({
              required: true,
              ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
              stage: () => {
                assertWriteLease(leaseState)
                assertExpectedRefs()
                const list = store().profiles
                const idx = list.findIndex(profile => profile?.baseRoute === entry.baseRoute && profile?.id === entry.id)
                const removedEntry = idx !== -1 ? list.splice(idx, 1)[0] : undefined
                const retired = store().retiredProfiles
                const addedRetired = !retired.includes(route)
                if (addedRetired) retired.push(route)
                const windows = store().windows
                const hadWindow = safeWindowKey(route) && Object.hasOwn(windows, route)
                const prevWindow = hadWindow ? windows[route] : undefined
                if (hadWindow) delete windows[route]
                const sessions = store().sessions
                const removedSessions = []
                for (const [sid, rec] of Object.entries(sessions)) {
                  if (rec?.route === route) {
                    removedSessions.push([sid, rec])
                    delete sessions[sid]
                  }
                }
                return () => {
                  if (removedEntry !== undefined && !list.includes(removedEntry)) {
                    list.splice(Math.min(idx, list.length), 0, removedEntry)
                  }
                  if (addedRetired) {
                    const at = retired.indexOf(route)
                    if (at !== -1) retired.splice(at, 1)
                  }
                  if (hadWindow && !Object.hasOwn(windows, route)) {
                    windows[route] = prevWindow
                  }
                  if (removedSessions.length > 0) {
                    for (const [sid, rec] of removedSessions) {
                      if (!Object.hasOwn(sessions, sid)) sessions[sid] = rec
                    }
                  }
                }
              },
              beforeCommit: () => {
                assertWriteLease(leaseState)
                assertExpectedRefs()
              },
              commit: () => {
                assertWriteLease(leaseState)
                assertExpectedRefs()
                applyRemoval()
                committed = true
              },
            })
            if (!committed) {
              assertWriteLease(leaseState)
              assertExpectedRefs()
              applyRemoval()
            }
            adapter.dropWindows(route)
            rt.contextRuntime?.clearWindowCache?.()
            clearProfileProbe(route)
            manager.clearIdentityCache(route)
            quotaProbes.invalidate(route, { dropLastGood: true })
            syncAdoptedRouteSignatures()
            applyRoutes()
            await rt.catalog?.({ fresh: true }).catch(() => {})
          } finally {
            pendingConfigUpdates.delete(route)
            releaseConfigGate()
            release()
          }
          return profilesView({ remote })
        })
      case 'local-agent-profile-reorder':
        return withConfigLock(async () => {
          const leaseState = captureWriteLease()
          const baseRoute = String(body?.baseRoute ?? '').trim()
          if (ENGINES[baseRoute] === undefined) throw invalid('Choose a built-in local agent')
          const list = store().profiles
          const matching = list.filter(profile => profile?.baseRoute === baseRoute)
          const moveId = typeof body?.id === 'string' ? body.id.trim() : ''
          const delta = Number.isInteger(body?.delta) ? body.delta : null
          let ordered
          if (moveId !== '' && delta !== null) {
            const index = matching.findIndex(profile => profile.id === moveId)
            if (index === -1) throw invalid(`Unknown profile ID "${moveId}"`)
            const target = Math.max(0, Math.min(matching.length - 1, index + delta))
            if (target === index) return profilesView({ remote })
            ordered = [...matching]
            const [moved] = ordered.splice(index, 1)
            ordered.splice(target, 0, moved)
          } else {
            const ids = Array.isArray(body?.ids) ? body.ids.map(id => String(id ?? '').trim()) : null
            if (ids === null || ids.length === 0) throw invalid('Profile order list is required')
            if (matching.length !== ids.length) throw invalid('Profile order must include every account for this agent')
            const byId = new Map(matching.map(profile => [profile.id, profile]))
            const seen = new Set()
            ordered = []
            for (const id of ids) {
              if (seen.has(id) || !byId.has(id)) throw invalid(`Unknown or duplicate profile ID "${id}"`)
              seen.add(id)
              ordered.push(byId.get(id))
            }
          }
          const prevMatching = matching
          const applyOrder = (items) => {
            let cursor = 0
            for (let i = 0; i < list.length; i += 1) {
              if (list[i]?.baseRoute === baseRoute && cursor < items.length) {
                list[i] = items[cursor++]
              }
            }
          }
          let committed = false
          await rt.save({
            required: true,
            ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
            stage: () => {
              assertWriteLease(leaseState)
              applyOrder(ordered)
              return () => applyOrder(prevMatching)
            },
            commit: () => {
              assertWriteLease(leaseState)
              applyOrder(ordered)
              committed = true
            },
          })
          if (!committed) {
            assertWriteLease(leaseState)
            applyOrder(ordered)
          }
          return profilesView({ remote })
        })
      case 'local-agent-global-update':
        return withConfigLock(async () => {
          const leaseState = captureWriteLease()
          const route = String(body?.route ?? '').trim()
          if (ENGINES[route] === undefined) throw invalid('Choose a built-in local agent')
          const prevEntry = ownOf(globalsMap(), route)
          const prevHad = Object.hasOwn(globalsMap(), route)
          const prevEnabled = prevEntry?.enabled !== false
          const prevAutoFailover = prevEntry?.autoFailover !== false
          const merged = {
            name: body?.name === undefined ? prevEntry?.name : body.name,
            enabled: body?.enabled === undefined ? prevEntry?.enabled : body.enabled,
            autoFailover: body?.autoFailover === undefined ? prevEntry?.autoFailover : body.autoFailover,
          }
          const clean = validateGlobalConfig(route, merged)
          const enabledNow = clean.enabled !== false
          const enabledChanged = enabledNow !== prevEnabled
          const autoFailoverNow = clean.autoFailover !== false
          const autoFailoverEnabled = !prevAutoFailover && autoFailoverNow
          const release = adapter.gateRoute(route)
          const releaseConfigGate = gateConfigRoute(route)
          const applyGlobal = (hasVal, val) => {
            if (hasVal) globalsMap()[route] = val
            else delete globalsMap()[route]
          }
          const hasNext = Object.keys(clean).length > 0
          let unblockAfterRelease = false
          try {
            if (enabledChanged && !enabledNow) {
              await manager.cancelLogin(route, { cancelPending: false })
            }
            try {
              await manager.healRoute(route)
            } catch (error) {
              throw Object.assign(
                new Error(`the account update cannot start until the earlier session cleanup is saved; retry the update`),
                { code: 'bot/invalid', cause: error },
              )
            }
            assertWriteLease(leaseState)
            if (enabledChanged && enabledNow) {
              await probeEntrySignIn(found.get(route), { force: true })
            }
            assertWriteLease(leaseState)
            // Transactional save: globalsMap()[route] stays isolated until atomic rename
            // commits, so unrelated concurrent saves cannot flush an uncommitted edit.
            let committed = false
            await rt.save({
              required: true,
              ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
              stage: () => {
                assertWriteLease(leaseState)
                applyGlobal(hasNext, clean)
                return () => applyGlobal(prevHad, prevEntry)
              },
              commit: () => {
                assertWriteLease(leaseState)
                applyGlobal(hasNext, clean)
                committed = true
              },
            })
            if (!committed) {
              assertWriteLease(leaseState)
              applyGlobal(hasNext, clean)
            }
            if (enabledChanged && !enabledNow) {
              bumpRouteConfigGen(route)
              await adapter.closeRoute(route, 'the local agent account was disabled', { code: 'LOCAL_AGENT_MISSING' })
              quotaProbes.invalidate(route)
            }
            syncAdoptedRouteSignatures()
            applyRoutes()
            await rt.catalog?.({ fresh: true }).catch(() => {})
            if ((enabledChanged && enabledNow) || (autoFailoverEnabled && enabledNow)) unblockAfterRelease = true
          } finally {
            releaseConfigGate()
            if (typeof release === 'function') release()
          }
          if (unblockAfterRelease) {
            if (route === 'local-grok-cli') await ensureGrokProfileVersion()?.catch?.(() => {})
            const signedInNow = found.get(route)?.signedIn
            const runnable = quotaFailover.selectRoute(route, {
              candidates: sameEngineCandidates(route),
              hasRouteGate: candidate => adapter.hasRouteGate(candidate),
              isRouteParked,
              signInState: signInStateOf,
              peekQuota: candidate => quotaProbes.peek(candidate),
            })
            if (runnable?.route != null && isRouteRunnable(runnable.route)) {
              unblockSameEngineBots(route, {
                includeQuota: autoFailoverEnabled || signedInNow !== false,
                includeSignIn: true,
                includeDisabled: enabledChanged && enabledNow,
              })
            }
          }
          const alias = typeof clean.name === 'string' && clean.name.trim() !== '' ? clean.name.trim() : null
          const baseName = ENGINES[route].name
          return {
            route,
            alias,
            displayName: alias ? `${baseName} (${alias})` : baseName,
            enabled: enabledNow,
            autoFailover: clean.autoFailover !== false,
          }
        })
      case 'local-agent-accounts': {
        await scan()
        await Promise.all([probeVersions(), probeSignIns()])
        return await accountsView()
      }
      case 'local-agent-account-refresh': {
        const route = String(body?.route ?? '').trim()
        if (route === '') throw invalid('A local agent route is required')
        await scan()
        const split = splitProfileRoute(route)
        if (split !== null) {
          const entry = profileEntryOf(route)
          if (entry === undefined) throw Object.assign(new Error(`Unknown local agent ${route}`), { code: 'bot/not-found' })
          await Promise.all([
            probeEntryVersion(found.get(split.baseRoute)),
            probeProfileSignIn(entry, { force: true }),
          ])
        } else if (ENGINES[route] !== undefined) {
          const entry = found.get(route)
          if (entry === undefined) throw Object.assign(new Error(`${ENGINES[route].name} is not installed`), { code: 'bot/not-found' })
          await Promise.all([
            probeEntryVersion(entry, { force: true }),
            probeEntrySignIn(entry, { force: true }),
          ])
        } else {
          throw Object.assign(new Error(`Unknown local agent ${route}`), { code: 'bot/not-found' })
        }
        const refreshGen = routeConfigGen.get(route) ?? 0
        manager.clearIdentityCache(route)
        const signedIn = signInStateOf(route)
        quotaProbes.invalidate(route, { dropLastGood: signedIn === false })
        if (signedIn === false) quotaFailover.clearCooldown(route)
        if (signedIn === true) {
          unblockSameEngineBots(route, {
            includeQuota: isRouteRunnable(route),
            includeSignIn: true,
            includeDisabled: true,
          })
        }
        let identity = signedIn === true && !pendingConfigUpdates.has(route)
          ? await manager.readAccountIdentity(route, { force: true }).catch(() => null)
          : null
        if ((routeConfigGen.get(route) ?? 0) !== refreshGen) identity = null
        await rt.catalog?.({ fresh: true }).catch(() => {})
        return accountViewOf(route, identity)
      }
      case 'local-agent-cooldown-clear': {
        const route = String(body?.route ?? '').trim()
        if (route === '' || (!Object.hasOwn(ENGINES, route) && profileEntryOf(route) === undefined)) {
          throw Object.assign(new Error(`Unknown local agent ${route}`), { code: 'bot/not-found' })
        }
        // Only clear runtime cooldowns; never drop quota-probe readings that reflect
        // real exhausted quota windows reported by the provider, and preserve warm
        // failover session affinity so an active backup conversation is not churned.
        if (baseRouteOf(route) === 'local-grok-cli') {
          await ensureGrokProfileVersion()?.catch?.(() => {})
        }
        quotaFailover.clearCooldown(route)
        const remainingCooldown = quotaFailover.statusOf(route, { quotaView: quotaProbes.peek(route) })
        const cleared = remainingCooldown?.coolingDown !== true
        if (cleared) unblockSameEngineBots(route, { includeQuota: true, includeSignIn: true, includeDisabled: true })
        return { route, ok: cleared, cooldown: remainingCooldown }
      }
      case 'local-agent-login-begin':
        return manager.beginLogin(String(body?.route ?? ''))
      case 'local-agent-login-status':
        return manager.loginStatus(String(body?.route ?? ''))
      case 'local-agent-login-submit':
        return manager.submitLoginCode(String(body?.route ?? ''), body?.code)
      case 'local-agent-login-cancel':
        return manager.cancelLogin(String(body?.route ?? ''))
      case 'local-agent-logout':
        return manager.logout(String(body?.route ?? ''))
      default:
        throw new Error(`Unknown endpoint ${endpoint}`)
    }
  }

  // ---------------------------------------------------------------------------
  // The account center. Login/logout run through the per-account mutex; the
  // identity behind a route changing closes the route and drops every persisted
  // CLI session of it, so the new account never continues the old one's threads.

  // The identity behind this route changed (fresh login completed, or logout):
  // close live processes with an explicit error and clear the route's persisted
  // sessions — private, group, task, Classic and restorable archived alike.
  // `outcome.signedIn` seeds the probe answer with what the login/logout itself
  // already established, so the view flips immediately instead of waiting on a
  // probe TTL or re-asking a probe that cannot tell.
  async function invalidateRouteIdentity(route, outcome) {
    const hasEpochChanged = () => outcome?.expectedStateEpoch !== undefined && outcome.expectedStateEpoch !== adoptionEpoch
    const currentScopedTargets = () => (outcome?.targetSessions instanceof Map
      ? outcome.targetSessions
      : (hasEpochChanged() && outcome?.baselineSessions instanceof Map ? outcome.baselineSessions : null))
    const currentEffectiveSignedIn = () => (hasEpochChanged() ? undefined : outcome?.signedIn)
    const configChangedAfterAdoption = () => {
      if (!hasEpochChanged()) return false
      if (outcome.expectedConfigFingerprint === undefined) return false
      const specNow = adapter.specOf(route)
      return specNow === undefined || manager.fingerprintOf(specNow) !== outcome.expectedConfigFingerprint
    }
    const noSessionsToDeleteAfterAdoption = () => {
      if (!hasEpochChanged()) return false
      const targets = currentScopedTargets()
      return targets !== null && !hasMatchingRouteSessions(route, targets)
    }
    const refreshLiveSignInOnly = async () => {
      bumpRouteConfigGen(route)
      manager.clearIdentityCache(route)
      quotaProbes.invalidate(route, { dropLastGood: true })
      quotaFailover.clear(route)
      const split = splitProfileRoute(route)
      if (split !== null) {
        profileProbes.get(route)?.signInAbort?.abort()
        profileProbes.delete(route)
        const entry = store().profiles.find(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
        if (entry !== undefined) await probeProfileSignIn(entry, { force: true }).catch(() => {})
      } else {
        const entry = found.get(route)
        if (entry !== undefined) {
          entry.signInEpoch = ++nextProbeEpoch
          entry.signInAbort?.abort()
          delete entry.signInProbe
          delete entry.signInAbort
          delete entry.signedIn
          delete entry.signedInAt
          await probeEntrySignIn(entry, { force: true }).catch(() => {})
        }
      }
      await rt.catalog?.({ fresh: true }).catch(() => {})
    }
    if (configChangedAfterAdoption()) return
    if (noSessionsToDeleteAfterAdoption()) {
      await refreshLiveSignInOnly()
      return
    }
    const allowWhileStopping = outcome?.allowWhileDisposing === true || disposed
    const isDisposing = () => disposed || manager?.disposed === true
    const leaseState = captureWriteLease({ allowWhileStopping })
    const readOnlyReason = rt.readOnly?.()
    if (readOnlyReason !== undefined) {
      throw Object.assign(
        new Error(`This host cannot save account cleanup: ${readOnlyReason}`),
        { targetSessions: currentScopedTargets() ?? snapshotRouteSessions(route) },
      )
    }
    const preCloseTargets = snapshotRouteSessions(route)
    // Order matters: closing first lets an in-flight turn's rollback rewrite
    // its persisted record, and the transactional session clear afterwards
    // removes the final version of it. Clearing first would leave that
    // rollback-written record — carrying the old account's cliSessionId —
    // behind (Hiro P1-3).
    await adapter.closeRoute(route, 'the account on this route changed', { code: 'LOCAL_AGENT_EXIT' })
    if (configChangedAfterAdoption()) return
    if (noSessionsToDeleteAfterAdoption()) {
      if (!isDisposing()) await refreshLiveSignInOnly()
      return
    }
    const scopedTargets = currentScopedTargets()
    const capturedTargets = scopedTargets ?? (hasEpochChanged() ? preCloseTargets : snapshotRouteSessions(route))
    const effectiveSignedIn = currentEffectiveSignedIn()
    bumpRouteConfigGen(route)
    manager.clearIdentityCache(route)
    quotaProbes.invalidate(route, { dropLastGood: true })
    quotaFailover.clear(route)
    if (!isDisposing()) {
      const split = splitProfileRoute(route)
      if (split !== null) {
        clearProfileProbe(route)
        if (typeof effectiveSignedIn === 'boolean') {
          profileProbes.set(route, { signedIn: effectiveSignedIn, signedInAt: now() })
        } else {
          const entry = store().profiles.find(profile => profile?.baseRoute === split.baseRoute && profile?.id === split.profileId)
          if (entry !== undefined) await probeProfileSignIn(entry, { force: true }).catch(() => {})
        }
      } else {
        // Base routes hold no probe entry beyond the inventory TTL; dropping the
        // cached answer makes the next view re-probe.
        const entry = found.get(route)
        if (entry !== undefined) {
          entry.signInEpoch = ++nextProbeEpoch
          entry.signInAbort?.abort()
          delete entry.signInProbe
          delete entry.signInAbort
          delete entry.signedIn
          delete entry.signedInAt
          if (typeof effectiveSignedIn === 'boolean') {
            entry.signedIn = effectiveSignedIn
            entry.signedInAt = now()
          } else {
            await probeEntrySignIn(entry, { force: true }).catch(() => {})
          }
        }
      }
    }
    if (configChangedAfterAdoption()) return
    if (noSessionsToDeleteAfterAdoption()) {
      if (!isDisposing()) await rt.catalog?.({ fresh: true }).catch(() => {})
      return
    }
    try {
      assertWriteLease(leaseState, { allowWhileStopping })
      // The invalidation is not done until the dropped sessions are durably on
      // disk under the captured write lease. Read-only / lock-lost / adopted
      // hosts must reject so the route gate stays parked until cleanup persists.
      let committed = false
      await rt.save({
        required: true,
        requireDurable: true,
        ...(allowWhileStopping ? { allowWhileStopping: true } : {}),
        ...(leaseState.lease !== undefined ? { lease: leaseState.lease } : {}),
        stage: () => {
          assertWriteLease(leaseState, { allowWhileStopping })
          const activeTargets = currentScopedTargets()
          const sessions = store().sessions
          const removed = []
          for (const [sid, rec] of Object.entries(sessions)) {
            if (rec?.route !== route) continue
            if (activeTargets !== null && (!activeTargets.has(sid) || rec.cliSessionId !== activeTargets.get(sid))) continue
            removed.push([sid, rec])
            delete sessions[sid]
          }
          return () => {
            for (const [sid, rec] of removed) {
              if (!Object.hasOwn(sessions, sid)) sessions[sid] = rec
            }
          }
        },
        commit: () => {
          assertWriteLease(leaseState, { allowWhileStopping })
          clearRouteSessions(route, currentScopedTargets())
          committed = true
        },
      })
      if (!committed) {
        assertWriteLease(leaseState, { allowWhileStopping })
        clearRouteSessions(route, currentScopedTargets())
      }
    } catch (error) {
      if (error && typeof error === 'object' && !(error.targetSessions instanceof Map)) {
        error.targetSessions = currentScopedTargets() ?? capturedTargets
      }
      throw error
    }
    if (!isDisposing()) {
      await rt.catalog?.({ fresh: true }).catch(() => {})
      if (currentEffectiveSignedIn() === true) {
        unblockSameEngineBots(route, { includeQuota: false, includeSignIn: true, includeDisabled: true, trustSameRouteSignIn: true })
      }
    }
  }

  manager = new AccountManager({
    findExecutable,
    scan,
    specForRoute: route => adapter.specOf(route),
    executableForBase: baseRoute => found.get(baseRoute)?.path,
    invalidateRoute: (route, outcome) => invalidateRouteIdentity(route, outcome),
    // The adapter's identity-change gate: held from the moment a login exits
    // successfully (or a logout starts) until the invalidation has persisted,
    // so no model session ever crosses into the old account's threads.
    holdRoute: route => adapter.gateRoute(route),
    onRouteParked: route => adapter.notifyRouteParked(route),
    onLoginComplete: route => unblockSameEngineBots(route, { includeQuota: true, includeSignIn: true, includeDisabled: true }),
    stateEpoch: () => adoptionEpoch,
    captureWriteLease: () => {
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) {
        throw Object.assign(new Error(`This host is read-only: ${readOnly}`), { code: 'bot/read-only' })
      }
      return captureWriteLease()
    },
    assertWriteLease: (captured) => {
      const readOnly = rt.readOnly?.()
      if (readOnly !== undefined) {
        throw Object.assign(new Error(`This host is read-only: ${readOnly}`), { code: 'bot/read-only' })
      }
      if (captured !== undefined) assertWriteLease(captured)
    },
    snapshotRouteSessions,
    trackRouteSessions,
    hasMatchingRouteSessions,
    hasConfigGate,
    waitConfigGate,
    versionForBase: baseRoute => found.get(baseRoute)?.version,
    warn: (...args) => rt.warn?.(...args),
    probeSignIn: checkSignIn,
    platform,
  })

  // Every reference a route has: the Bots bound to it (each counts once, however
  // many private/group/task sessions it owns), the rooms those Bots are in, the
  // Classic sessions, and the restorable archived sessions that still hold a CLI
  // thread of it. Counts feed the delete confirmation; they never block removal.
  function accountRefsOf(route) {
    const botIds = new Set()
    for (const bot of Object.values(state.bots ?? {})) {
      for (const ref of [bot?.model, bot?.appliedModel]) {
        if (splitRef(ref)?.provider === route) botIds.add(bot.id)
      }
    }
    const isTeamSession = id => (typeof rt.isTeamSession === 'function'
      ? rt.isTeamSession(id)
      : rt.selfOf?.(id) !== undefined
        || rt.roomOf?.(id) !== undefined
        || rt.pastOwners?.has?.(id) === true)
    const privateArchiveIds = new Set()
    for (const archive of state.privateArchives ?? []) {
      if (typeof archive?.id === 'string') privateArchiveIds.add(archive.id)
      for (const sid of archive?.sessionIds ?? []) {
        if (typeof sid === 'string') privateArchiveIds.add(sid)
      }
    }
    const archivedRaw = serviceOf(ctx, 'workspaceRegistry')?.archivedSessionIds
    const restorableArchived = new Set()
    if (Array.isArray(archivedRaw) || archivedRaw instanceof Set) {
      for (const sid of archivedRaw) {
        if (typeof sid === 'string' && sid !== '' && !isTeamSession(sid) && !privateArchiveIds.has(sid)) {
          restorableArchived.add(sid)
        }
      }
    }
    const classicIds = new Set()
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sid of agent?.sessions ?? []) {
        if (typeof sid === 'string' && sid !== '') classicIds.add(sid)
      }
    }
    let classic = 0
    let archived = 0
    const roomIds = new Set()
    for (const [sid, record] of Object.entries(store().sessions)) {
      if (record?.route !== route) continue
      if (classicIds.has(sid)) {
        classic += 1
      } else if (restorableArchived.has(sid)) {
        archived += 1
      } else {
        // Active Bot/room session currently held on this account via warm failover:
        // count its owning Bot (and room, if applicable) so removal confirmation
        // reflects active failover impact on backup accounts.
        const ownerBot = rt.selfOf?.(sid)
        if (typeof ownerBot === 'string' && ownerBot !== '' && state.bots?.[ownerBot] !== undefined) {
          botIds.add(ownerBot)
        }
        const ownerRoomId = rt.groupOwners?.get?.(sid)?.roomId ?? rt.taskOwners?.get?.(sid)?.roomId
        if (typeof ownerRoomId === 'string' && ownerRoomId !== '' && state.rooms?.[ownerRoomId] !== undefined) {
          roomIds.add(ownerRoomId)
        }
      }
    }
    for (const [roomId, room] of Object.entries(state.rooms ?? {})) {
      if ((room?.members ?? []).some(id => botIds.has(id))) roomIds.add(room?.id ?? roomId)
    }
    const bots = botIds.size
    const rooms = roomIds.size
    // `total` covers every reference class: the delete confirmation reads it as
    // the size of what removal touches, rooms included even though they derive
    // from the same bots.
    return { bots, rooms, classic, archived, total: bots + rooms + classic + archived }
  }

  function accountLoginStateOf(route) {
    // A live login run is what the user is watching right now: the row shows
    // pending until the terminal state settles the probe answer.
    const run = manager.runs.get(route)
    if (run !== undefined && !run.done) return 'pending'
    const split = splitProfileRoute(route)
    if (split !== null) {
      if (!found.has(split.baseRoute)) return 'unknown'
      const probe = profileProbes.get(route)
      return probe?.signedIn === true ? 'signed-in' : probe?.signedIn === false ? 'signed-out' : 'unknown'
    }
    const entry = found.get(route)
    return entry?.signedIn === true ? 'signed-in' : entry?.signedIn === false ? 'signed-out' : 'unknown'
  }

  function accountViewOf(route, identity = null) {
    const spec = engineSpecOf(route, customAgents(), visibleProfiles(), { home: rt.home, globals: globalsMap() })
    if (spec === undefined) return undefined
    const split = splitProfileRoute(route)
    const isGlobal = split === null
    const baseRoute = split?.baseRoute ?? route
    const baseFound = found.get(baseRoute)
    const adapterDef = ACCOUNT_ADAPTERS[spec.id]
    const capabilities = adapterDef !== undefined
      ? adapterDef.capabilities({ version: baseFound?.version, isGlobal })
      : {
          globalLogin: typeof spec.signIn === 'string',
          namedAccounts: supportsProfiles(baseRoute),
          loginFlows: [],
          logout: false,
          quota: false,
          notes: [],
        }
    const executable = baseFound?.path
    const defaultConfigDir = isGlobal
      ? (globalProfileDirsFor(baseRoute, {})[0] ?? null)
      : (rt.home ? defaultProfileDir(rt.home, split.baseRoute, split.profileId) : null)
    let configDir = null
    if (spec.profile === true) configDir = spec.profileDir ?? null
    else if (executable !== undefined || spec.defaultConfigDir !== undefined) {
      configDir = defaultConfigDir
    }
    const profile = split === null
      ? undefined
      : visibleProfiles().find(entry => entry?.baseRoute === split.baseRoute && entry?.id === split.profileId)
    const gCfg = isGlobal ? globalConfigOf(baseRoute) : {}
    const alias = isGlobal && typeof gCfg.name === 'string' && gCfg.name.trim() !== '' ? gCfg.name.trim() : null
    const enabled = isGlobal ? gCfg.enabled !== false : profile?.enabled !== false
    const autoFailover = isGlobal ? gCfg.autoFailover !== false : profile?.autoFailover !== false
    const run = manager.runs.get(route)
    const loginState = accountLoginStateOf(route)
    return {
      id: accountIdOf(route),
      route,
      baseRoute,
      cli: ENGINES[baseRoute]?.name ?? spec.name,
      cliId: spec.id ?? null,
      profileId: split?.profileId ?? null,
      label: isGlobal ? (alias ?? 'Global') : profile?.name ?? split?.profileId ?? null,
      alias,
      displayName: spec.name,
      isGlobal,
      enabled,
      autoFailover,
      configDir,
      customConfigDir: isGlobal ? null : (profile?.configDir ?? null),
      defaultConfigDir,
      env: isGlobal ? {} : (profile?.env ?? {}),
      refs: accountRefsOf(route),
      loginState,
      accountLabel: loginState === 'signed-in' ? (identity?.accountLabel ?? null) : null,
      plan: loginState === 'signed-in' ? (identity?.plan ?? null) : null,
      capabilities,
      version: baseFound?.version ?? null,
      available: Boolean(baseFound && (registeredRoutes.has(route) || !enabled)),
      signIn: signInFor(spec, executable, { platform }),
      cooldown: quotaFailover.statusOf(route, { quotaView: quotaProbes.peek(route) }),
      ...(run !== undefined ? { login: manager.snapshotOf(run) } : {}),
    }
  }

  async function accountsView() {
    // Every account the user configured is listed, including the named accounts
    // of a CLI that is currently missing: the row reads unavailable instead of
    // pretending the account never existed.
    const routes = []
    for (const route of Object.keys(ENGINES)) {
      if (found.has(route)) routes.push(route)
      for (const profile of visibleProfiles()) {
        if (profile?.baseRoute !== route || !isValidProfileId(profile?.id)) continue
        if (!supportsProfiles(route)) continue
        routes.push(profileRoute(route, profile.id))
      }
    }
    const accounts = (await Promise.all(routes.map(async (route) => {
      const loginState = accountLoginStateOf(route)
      const identity = loginState === 'signed-in'
        ? await manager.readAccountIdentity(route).catch(() => null)
        : null
      return accountViewOf(route, identity)
    }))).filter(Boolean)
    return {
      accounts,
      generatedAt: now(),
    }
  }

  // Cleans up a forgotten or archived session's live CLI handle and persisted record.
  function forgetLocalAgentSession(sessionId, { persist = true } = {}) {
    if (typeof sessionId !== 'string' || sessionId === '') return false
    quotaFailover.clearSessionFailover(sessionId)
    void adapter.closeSession(sessionId, 'session forgotten').catch(() => {})
    const sessions = store().sessions
    if (!Object.hasOwn(sessions, sessionId)) return false
    delete sessions[sessionId]
    if (persist && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return true
  }

  // Holds restorable sessions across the brief window between leaving `state.bots`/`state.rooms`
  // and landing in `workspaceRegistry.archivedSessionIds` while `archiveBotMemory`/`archiveRoomMemory`
  // triggers `pruneSnapshots()`.
  const retainedDuringArchive = new Map()
  function retainLocalAgentSession(sessionId) {
    if (typeof sessionId !== 'string' || sessionId === '') return () => {}
    retainedDuringArchive.set(sessionId, (retainedDuringArchive.get(sessionId) ?? 0) + 1)
    let released = false
    return () => {
      if (released) return
      released = true
      const next = (retainedDuringArchive.get(sessionId) ?? 1) - 1
      if (next <= 0) retainedDuringArchive.delete(sessionId)
      else retainedDuringArchive.set(sessionId, next)
    }
  }

  // Prunes orphaned `state.localAgents.sessions` entries whose DS Bot sessions are no
  // longer live and cannot be restored from Archived Sessions (retired Bot parts, settled
  // tasks, private deleted Bots, or physically deleted sessions). Active Classic chats and
  // restorable archived sessions keep their CLI thread bindings so restore keeps continuity.
  function pruneLocalAgentSessions(liveIds) {
    if (!(liveIds instanceof Set)) return 0
    const sessions = store().sessions
    const isTeamSession = id => (typeof rt.isTeamSession === 'function'
      ? rt.isTeamSession(id)
      : rt.selfOf?.(id) !== undefined
        || rt.botOf?.(id) !== undefined
        || rt.roomOf?.(id) !== undefined
        || rt.pastOwners?.has?.(id) === true)
    const privateArchiveIds = new Set()
    for (const archive of state.privateArchives ?? []) {
      if (typeof archive?.id === 'string') privateArchiveIds.add(archive.id)
      for (const sid of archive?.sessionIds ?? []) {
        if (typeof sid === 'string') privateArchiveIds.add(sid)
      }
    }
    const archivedRaw = serviceOf(ctx, 'workspaceRegistry')?.archivedSessionIds
    const restorableArchived = new Set()
    if (Array.isArray(archivedRaw) || archivedRaw instanceof Set) {
      for (const sid of archivedRaw) {
        if (typeof sid === 'string' && sid !== '' && !isTeamSession(sid) && !privateArchiveIds.has(sid)) {
          restorableArchived.add(sid)
        }
      }
    }
    const classicAgentIds = new Set()
    for (const agent of Object.values(state.agents ?? {})) {
      for (const sid of agent?.sessions ?? []) {
        if (typeof sid === 'string' && sid !== '') classicAgentIds.add(sid)
      }
    }
    let removed = 0
    for (const sid of Object.keys(sessions)) {
      if (
        liveIds.has(sid)
        || classicAgentIds.has(sid)
        || rt.agentOf?.(sid) !== undefined
        || restorableArchived.has(sid)
        || (retainedDuringArchive.get(sid) ?? 0) > 0
      ) {
        continue
      }
      void adapter.closeSession(sid, 'session pruned').catch(() => {})
      delete sessions[sid]
      removed += 1
    }
    if (removed > 0 && rt.readOnly?.() === undefined) void rt.save().catch(() => {})
    return removed
  }

  const localAgentSupportsFork = (route) => {
    if (typeof route !== 'string' || route === '') return false
    if (adapter.isForkUnsupported(route)) return false
    const baseRoute = splitProfileRoute(route)?.baseRoute ?? route
    return found.get(baseRoute)?.supportsFork === true
  }

  // On-demand version probe for one route when starting a fork-eligible task,
  // reusing the cached/in-flight probe so native forks work immediately after restart
  // without waiting for Settings -> Local agents to be opened.
  async function ensureLocalAgentForkCapability(route) {
    if (typeof route !== 'string' || route === '' || adapter.isForkUnsupported(route)) return false
    await initialScan.catch(() => {})
    const baseRoute = splitProfileRoute(route)?.baseRoute ?? route
    const entry = found.get(baseRoute)
    if (entry === undefined) return false
    if (entry.supportsFork !== undefined) return entry.supportsFork === true
    await probeEntryVersion(entry).catch(() => {})
    return !adapter.isForkUnsupported(route) && entry.supportsFork === true
  }

  Object.assign(rt, {
    isLocalAgentRoute, isLocalAgentRef, engineOf, engineOfBot, localAgentOf, isLocalAgentSession,
    localAgentCapability,
    localAgentRoutes: allRoutes, localAgentsEndpoint, localAgentModels, localAgentWorkspaceModels,
    localAgentSessionCwd: (sessionId, route) => adapter.sessionCwd(sessionId, route),
    withLocalAgentWorkspaceModels: (...args) => adapter.withWorkspaceModels(...args),
    isLocalAgentAvailable: route => registeredRoutes.has(route),
    isLocalAgentEnabled: (route) => {
      if (!isRouteEnabled(route)) return false
      const spec = adapter.specOf(route)
      return spec !== undefined && spec.enabled !== false
    },
    isLocalAgentInstalled(route) {
      const spec = registeredRoutes.has(route) ? adapter.specOf(route) : undefined
      return spec !== undefined && findEngineExecutable(spec, locateExecutable) !== undefined
    },
    localAgentSupportsFork,
    ensureLocalAgentForkCapability,
    forkLocalAgentSession: (fromSessionId, toSessionId, options) => adapter.forkSession(fromSessionId, toSessionId, options),
    forgetLocalAgentSession,
    pruneLocalAgentSessions,
    retainLocalAgentSession,
    engineNameOf: ref => (isLocalAgentRef(ref) ? adapter.providerInfo(splitRef(ref).provider).name : `the model ${ref}`),
    closeLocalAgentSession: (sessionId, reason) => adapter.closeSession(sessionId, reason),
    hasWarmLocalAgentSession: sessionId => adapter.hasWarmSession(sessionId),
    localAgentLaunchPreset: sessionId => adapter.live.get(String(sessionId))?.preset,
    // The parts module's view of a CLI session's context, and the requests it makes of
    // the CLI when the conversation grows long: condense, write the handoff note, and
    // answer the context steward when the team has no model of its own.
    localAgentContext: sessionId => adapter.contextOf(String(sessionId)),
    localAgentCompact: (sessionId, signal) => adapter.compact(String(sessionId), signal),
    localAgentNote: (sessionId, text, signal, options) => adapter.note(String(sessionId), text, signal, options),
    localAgentAsk: (sessionId, request) => adapter.ask(String(sessionId), request),
    notifyLocalAgentToolsChanged: sessionId => adapter.notifyToolsChanged(sessionId),
    localAgentBadge: (ref) => {
      const provider = splitRef(ref)?.provider
      return provider !== undefined && isLocalAgentRoute(provider) ? provider : undefined
    },
  })
}
