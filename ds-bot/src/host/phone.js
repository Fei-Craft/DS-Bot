// Phone link: the computer's end of the DS Bot phone app. A paired phone calls the same
// api/bot endpoints as this window, end to end encrypted through a Relay Server that only
// forwards (link/). The computer only connects out, so it needs no open port.
//
// phone.json keeps this computer's identity key, its Server token and the paired phones.
// Only the dsh that owns the team runs the link: two would push each other off the Server.
import { randomBytes } from 'node:crypto'
import { lookup as dnsLookup } from 'node:dns/promises'
import { chmodSync, mkdirSync, readFileSync, rmSync } from 'node:fs'
import { request as httpRequest } from 'node:http'
import { request as httpsRequest } from 'node:https'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  CHANNEL_ID_RE,
  DeviceRegistry,
  DirectHostLink,
  HostLinkHub,
  LINK_PATH,
  MAX_HOST_CHANNELS,
  deviceIdFor,
  generateKeyPair,
  isPublicIpAddress,
  isUrgentNoticeKind,
  isValidPushEndpoint,
  pairingUri,
  randomToken,
  sealPushEnvelope,
  withBinary,
} from '../../link.js'
import {
  DEFAULT_DIRECT_PORT,
  DEFAULT_SSH_PORT,
  DEFAULT_SSH_REMOTE_PORT,
  DEFAULT_TAILSCALE_SERVE_PORT,
  buildSshCommands,
  extractSshHostname,
  isOwnLoopbackTarget,
  normalizePort,
  normalizeWsServerUrl,
  probeDirectLan,
  probeSsh,
  probeTailscale,
  testRelayServer,
  validateIdentityFile,
  validateSshTarget,
} from './phone-transports.js'
import {
  HostChannelRegistry,
  channelSecretKey,
  createCustomRelayProvider,
  createDirectLanProvider,
  createOfficialRelayProvider,
  createPresetChannelProvider,
  createSshProvider,
  createTailscaleProvider,
  declaredSecretFieldKeys,
  deleteChannelSecrets,
  describeProvider,
  inspectChannelSecretsSync,
  readChannelSecret,
  writeChannelSecret,
} from './phone-channels/index.js'
import { validateChannelProvider } from './plugins/channel-sdk.js'
import { sanitizePluginEnv } from './plugins/env.js'
import { replaceFileSync, syncDirRequiredSync, syncDirSync, writeFileFlushedSync } from './files.js'
import { BROWSER_AGENT_ENDPOINTS, BROWSER_ALLOWED } from '../shared/browser-endpoints.js'
import {
  DEFAULT_CLOUD_AUTH_ISSUER,
  canSendCloudTokenToRelay,
  isOfficialRelayUrl,
  isRelayTrustedForIssuer,
  normalizeStrictIssuer,
  relayAuthInfoUrl,
} from '../shared/cloud-auth-issuer.js'
import { ACCENT_INKS, legacyAccent } from '../shared/inks.js'
import { computerOnlyError, unclassifiedRemoteError } from '../shared/remote-endpoints.js'

const RAW_BYTES = Symbol.for('dsbot.host.rawBytes')

const FILE = 'phone.json'
const PHONE_MODES = new Set(['official', 'custom-relay', 'tailscale', 'ssh'])
const AUTH_INFO_CACHE_MS = 30_000
const AUTH_INFO_TIMEOUT_MS = 5_000
const STREAM_COALESCE_MS = 50
const STREAM_COALESCE_MAX_CHARS = 4096
const MAX_PUSH_QUEUE = 16
const PUSH_TIMEOUT_MS = 5_000
const PUSH_TEXT_MAX_BYTES = 600
const PUSH_NAME_MAX_BYTES = 120
const PUSH_HOST_MAX_BYTES = 80
const RELAY_DIAG_COOLDOWN_MS = 5 * 60_000
export const DEFAULT_SERVER = `wss://relay.dsbot.app${LINK_PATH}`
export { BROWSER_AGENT_ENDPOINTS, BROWSER_ALLOWED, canSendCloudTokenToRelay, isRelayTrustedForIssuer, relayAuthInfoUrl }

async function fetchIssuerTrustedRelays(authIssuer, { fetchFn = fetch, cache, now = () => Date.now() } = {}) {
  const key = `trusted:${authIssuer}`
  if (cache) {
    const cached = cache.get(key)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.relays
  }
  try {
    const res = await fetchFn(`${authIssuer}/v1/providers`, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const relays = Array.isArray(json?.trustedRelays)
        ? json.trustedRelays.map(entry => normalizeStrictIssuer(entry)).filter(Boolean)
        : []
      cache?.set(key, { at: now(), relays })
      return relays
    }
  } catch { /* fail closed: no extra trusted relays */ }
  return []
}

export async function resolveRelayCloudIssuer(rawUrl, { fetchFn = fetch, bypassCache = false, cache, now = () => Date.now(), sessionIssuer } = {}) {
  const infoUrl = relayAuthInfoUrl(rawUrl)
  if (!infoUrl) return null
  const normalizedSession = sessionIssuer !== undefined ? normalizeStrictIssuer(sessionIssuer) : null
  if (sessionIssuer !== undefined && normalizedSession === null) return null
  const cacheKey = normalizedSession ? `${infoUrl}|${normalizedSession}` : infoUrl
  if (!bypassCache && cache) {
    const cached = cache.get(cacheKey)
    if (cached && now() - cached.at < AUTH_INFO_CACHE_MS) return cached.issuer
  }
  try {
    const res = await fetchFn(infoUrl, {
      headers: { accept: 'application/json' },
      signal: AbortSignal.timeout(AUTH_INFO_TIMEOUT_MS),
    })
    if (res.ok) {
      const json = await res.json().catch(() => null)
      const mode = json?.authMode === 'required' || json?.authMode === 'optional' ? json.authMode : 'off'
      const advertisedIssuer = mode === 'off' ? null : normalizeStrictIssuer(json?.authIssuer)
      let trustedIssuer = null
      if (advertisedIssuer !== null && (normalizedSession === null || advertisedIssuer === normalizedSession)) {
        if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer)) {
          trustedIssuer = advertisedIssuer
        } else {
          // Relay claims an issuer on a different origin/host: verify directly with the
          // authoritative issuer's /v1/providers trustedRelays list before trusting it.
          const relays = await fetchIssuerTrustedRelays(advertisedIssuer, { fetchFn, cache, now })
          if (isRelayTrustedForIssuer(rawUrl, advertisedIssuer, relays)) {
            trustedIssuer = advertisedIssuer
          }
        }
      }
      cache?.set(cacheKey, { at: now(), issuer: trustedIssuer })
      return trustedIssuer
    }
    if (res.status === 404 || res.status === 405) {
      await res.body?.cancel?.().catch(() => {})
      const fallback = isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)
        ? DEFAULT_CLOUD_AUTH_ISSUER
        : null
      cache?.set(cacheKey, { at: now(), issuer: fallback })
      return fallback
    }
  } catch { /* fall through to fail-closed / official-relay fallback */ }
  if (isOfficialRelayUrl(rawUrl) && (normalizedSession === null || normalizedSession === DEFAULT_CLOUD_AUTH_ISSUER)) {
    return DEFAULT_CLOUD_AUTH_ISSUER
  }
  return null
}

function trimUtf8(value, maxBytes) {
  const str = String(value ?? '')
  if (Buffer.byteLength(str, 'utf8') <= maxBytes) return str
  let out = ''
  let used = 0
  for (const ch of str) {
    const bytes = Buffer.byteLength(ch, 'utf8')
    if (used + bytes > maxBytes) break
    out += ch
    used += bytes
  }
  return out
}

export async function resolveVerifiedPushAddresses(hostname, lookupFn = dnsLookup) {
  const entries = await lookupFn(hostname, { all: true, verbatim: true })
  if (!Array.isArray(entries) || entries.length === 0) return []
  if (!entries.every(entry => isPublicIpAddress(entry.address))) {
    throw new Error('Push endpoint resolved to a non-public address')
  }
  return entries.map(({ address, family }) => ({ address, family }))
}

async function postUnifiedPush(endpoint, bodyText, urgency, signal, allowLoopbackHttp, lookupFn = dnsLookup) {
  if (!isValidPushEndpoint(endpoint, { allowLoopbackHttp })) return { status: 0 }
  const parsed = new URL(endpoint)
  const isLoopbackTest = allowLoopbackHttp && parsed.protocol === 'http:'
  const hostBare = parsed.hostname.startsWith('[') && parsed.hostname.endsWith(']')
    ? parsed.hostname.slice(1, -1)
    : parsed.hostname
  let resolvedList
  if (isLoopbackTest) {
    resolvedList = [{ address: hostBare === 'localhost' ? '127.0.0.1' : hostBare, family: hostBare.includes(':') ? 6 : 4 }]
  } else {
    resolvedList = await resolveVerifiedPushAddresses(hostBare, lookupFn)
    if (resolvedList.length === 0) return { status: 0 }
  }

  const body = Buffer.from(bodyText, 'utf8')
  const transport = parsed.protocol === 'https:' ? httpsRequest : httpRequest
  const combined = AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)])
  return new Promise((resolve, reject) => {
    if (combined.aborted) { reject(new Error('Push aborted')); return }
    const req = transport(parsed, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': String(body.byteLength),
        ttl: '86400',
        urgency,
      },
      // Return every verified public IP when Node requests `{ all: true }` so Happy Eyeballs
      // can fall back from IPv6 to IPv4 on dual-stack hosts without risking DNS rebinding.
      lookup: (_host, opts, cb) => {
        if (typeof opts === 'function') { opts(null, resolvedList[0].address, resolvedList[0].family); return }
        if (opts && opts.all) { cb(null, resolvedList.map(entry => ({ ...entry }))); return }
        cb(null, resolvedList[0].address, resolvedList[0].family)
      },
    }, (res) => {
      const status = res.statusCode ?? 0
      let settled = false
      const done = () => {
        if (settled) return
        settled = true
        resolve({ status })
      }
      res.resume()
      res.once('end', done)
      res.once('close', done)
      res.once('error', done)
    })
    const onAbort = () => { req.destroy(new Error('Push aborted')) }
    combined.addEventListener('abort', onAbort, { once: true })
    req.once('close', () => combined.removeEventListener('abort', onAbort))
    req.once('error', reject)
    req.end(body)
  })
}

// Standalone DS Bot Desktop App runs its own isolated `ds-bot` profile (`config.ownWindow`
// or `DS_BOT_APP=1` positively bound to `profileContext.name === 'ds-bot'`), so its Classic
// DSH Agent mode belongs to DS Bot itself rather than an external host DSH installation.
// A child DSH process launched from a DS Bot Desktop terminal can inherit `DS_BOT_APP=1`
// under a shared/non-`ds-bot` profile (e.g. `desktop` or `default`), so bare `DS_BOT_APP=1`
// without positive `ds-bot` profile proof fails closed to plugin mode.
export function isDesktopAppHost(rt, env = process.env) {
  if (rt?.config?.ownWindow === true) return true
  if (rt?.config?.ownWindow === false) return false
  if (env?.DS_BOT_APP !== '1') return false
  let profileName
  try {
    profileName = typeof rt?.ctx?.get === 'function' ? rt.ctx.get('profileContext')?.name : undefined
  } catch {
    profileName = undefined
  }
  return profileName === 'ds-bot'
}

export function remoteAccessError(device, endpoint, { allowBrowserAgents = false } = {}) {
  if (device === undefined) return { code: 'bot/refused', message: 'This device is not paired', details: {} }
  // Pairing, Session logs and external API tokens had their own messages before the
  // classification moved into shared/remote-endpoints.js; browsers keep seeing them.
  if (endpoint.startsWith('phone-') || endpoint.startsWith('session-') || endpoint.startsWith('api-')) return computerOnlyError(endpoint)
  if (device.kind !== 'phone' && (!BROWSER_ALLOWED.has(endpoint) || (!allowBrowserAgents && BROWSER_AGENT_ENDPOINTS.has(endpoint)))) {
    return { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
  }
  return computerOnlyError(endpoint) ?? unclassifiedRemoteError(endpoint)
}

// Paired browsers may never target unadopted standalone DSH sessions; in plugin mode
// (non-desktop-app hosts), they are also isolated from Classic DSH Agent chats, media,
// approvals/cards, and state/feed events.
const BROWSER_DENIED = { code: 'bot/refused', message: 'Not available from a browser. Use the phone app or the computer.', details: {} }
const BROWSER_PLUGIN_HIDDEN_CAPABILITIES = new Set(['agents', 'stop-agent'])
const invalid = message => Object.assign(new Error(message), { code: 'bot/invalid' })

const REMOTE_LOCAL_FIELDS = [
  'api',
  'telemetryPrompt',
  'releaseNotes',
  'announcements',
  'userQuestions',
  'sessionQueues',
  'sideAppOpens',
  'corruptSessions',
  'cloudAuth',
  'resolvedViews',
  'resolvedViewsRev',
]
const REMOTE_PHONE_LOCAL_FIELDS = [
  'pairing',
  'customServer',
  'ssh',
  'probe',
  'tailscale',
  'listening',
  'diagnostic',
  'channels',
  'availableProviders',
]
const BROWSER_SESSION_CARD_MAPS = ['questions', 'views', 'closedCards', 'closedCardSeqs']
export const STATE_VIEW_ENDPOINTS = new Set([
  'state',
  'pin-order',
  'delete-bot',
  'private-release',
  'set-main',
  'remove-agent',
  'section-order',
  'section-delete',
  'delete-room',
  'goal-draft',
  'goal-control',
  'task-note',
  'task-cancel',
])
const BROWSER_SESSION_ENDPOINTS = new Set([
  'send',
  'stop-agent',
  'image',
  'file-download',
  'markdown-image',
  'file-text',
  'answer-question',
  'dismiss-question',
  'view-reply',
  'dismiss-view',
  'btw-delete',
  'side-new',
  'side-ask',
  'schedule-delete',
  'schedule-pause',
])
const BROWSER_SCALAR_ID_FIELDS = [
  'sessionId',
  'ownerSessionId',
  'chatId',
  'roomId',
  'botId',
  'agentId',
  'parent',
  'target',
  'questionId',
  'viewId',
  'id',
]
const BROWSER_ITEM_ID_FIELDS = ['botId', 'sessionId', 'ownerSessionId', 'chatId', 'roomId', 'agentId', 'id']
const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const isNonNullNonString = value => value !== undefined && value !== null && typeof value !== 'string'
function loadErrorCode(error) {
  if (typeof error?.code === 'string' && error.code.startsWith('bot/')) return error.code
  if (error instanceof TypeError || error instanceof ReferenceError || error instanceof RangeError
    || error instanceof SyntaxError || (typeof error?.code === 'string' && /^E[A-Z_]+$/.test(error.code))) {
    return 'bot/internal'
  }
  return 'bot/refused'
}

function collectStateTeamIds(state) {
  const ids = new Set()
  if (Array.isArray(state?.bots)) {
    for (const bot of state.bots) {
      if (!bot || typeof bot !== 'object') continue
      if (typeof bot.id === 'string' && bot.id !== '') ids.add(bot.id)
      if (typeof bot.sessionId === 'string' && bot.sessionId !== '') ids.add(bot.sessionId)
      if (Array.isArray(bot.parts)) {
        for (const sid of bot.parts) if (typeof sid === 'string' && sid !== '') ids.add(sid)
      }
      if (Array.isArray(bot.tasks)) {
        for (const task of bot.tasks) {
          if (typeof task?.sessionId === 'string' && task.sessionId !== '') ids.add(task.sessionId)
        }
      }
    }
  }
  if (Array.isArray(state?.rooms)) {
    for (const room of state.rooms) {
      if (!room || typeof room !== 'object') continue
      if (typeof room.id === 'string' && room.id !== '') ids.add(room.id)
      if (typeof room.sessionId === 'string' && room.sessionId !== '') ids.add(room.sessionId)
      for (const list of [room.ownParts, room.parts]) {
        if (!Array.isArray(list)) continue
        for (const sid of list) if (typeof sid === 'string' && sid !== '') ids.add(sid)
      }
      if (room.memberSessions && typeof room.memberSessions === 'object') {
        for (const sid of Object.values(room.memberSessions)) {
          if (typeof sid === 'string' && sid !== '') ids.add(sid)
        }
      }
    }
  }
  return ids
}

function collectStateBotIds(state) {
  const ids = new Set()
  if (Array.isArray(state?.bots)) {
    for (const bot of state.bots) {
      if (typeof bot?.id === 'string' && bot.id !== '') ids.add(bot.id)
    }
  }
  return ids
}

function collectStateRoomIds(state) {
  const ids = new Set()
  if (Array.isArray(state?.rooms)) {
    for (const room of state.rooms) {
      if (typeof room?.id === 'string' && room.id !== '') ids.add(room.id)
    }
  }
  return ids
}

function isBrowserApprovalAllowed(entry, { allowBrowserAgents = false, isAgent, isAllowedTeamSession, isKnownBot }) {
  if (!entry || typeof entry !== 'object') return false
  const botId = typeof entry.botId === 'string' ? entry.botId.trim() : ''
  const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
  const ownerSessionId = typeof entry.ownerSessionId === 'string' ? entry.ownerSessionId.trim() : ''
  const effectiveSessionId = ownerSessionId !== '' ? ownerSessionId : sessionId

  if (botId === '') {
    if (!allowBrowserAgents) return false
    // Standalone DS Bot Desktop App: allow approvals belonging to a registered DS Bot
    // Classic DSH Agent (or a subagent whose ownerSessionId is a registered Agent session),
    // while continuing to refuse unadopted standalone DSH sessions.
    return effectiveSessionId !== '' && isAgent(effectiveSessionId)
  }

  if (isKnownBot !== undefined && isKnownBot(botId) !== true) return false

  // A Bot-attributed approval must never target a Classic DSH Agent session.
  if ((sessionId !== '' && isAgent(sessionId)) || (ownerSessionId !== '' && isAgent(ownerSessionId))) {
    return false
  }

  // Bot subagent approvals run in a child `sessionId` not directly indexed in team maps,
  // while `ownerSessionId` names the owning team parent session (approvals.js:ownerAt).
  if (effectiveSessionId !== '' && isAllowedTeamSession !== undefined && isAllowedTeamSession(effectiveSessionId) !== true) {
    return false
  }
  return true
}

function omitKeys(record, predicate) {
  if (!record || typeof record !== 'object' || Array.isArray(record)) return { changed: false, value: record }
  let changed = false
  const out = {}
  for (const [key, val] of Object.entries(record)) {
    if (predicate(key)) {
      changed = true
      continue
    }
    out[key] = val
  }
  return { changed, value: changed ? out : record }
}

export function remoteState(state, { browser = false, allowBrowserAgents = false, isAgentSession, isAgentId, isTeamSession, isKnownBot, isKnownRoom } = {}) {
  if (!state || typeof state !== 'object') return state
  let next = state
  const ensureCopy = () => {
    if (next === state) next = { ...state }
  }
  if (!browser && ACCENT_INKS.includes(next.prefs?.accent)) {
    ensureCopy()
    next.prefs = { ...next.prefs, accent: legacyAccent(next.prefs.accent) }
  }
  for (const field of REMOTE_LOCAL_FIELDS) {
    if (Object.hasOwn(next, field)) {
      ensureCopy()
      delete next[field]
    }
  }
  if (next.phone && typeof next.phone === 'object') {
    let phoneChanged = false
    const phone = { ...next.phone }
    const hadDiagnostic = Object.hasOwn(phone, 'diagnostic')
    for (const field of REMOTE_PHONE_LOCAL_FIELDS) {
      if (Object.hasOwn(phone, field)) {
        delete phone[field]
        phoneChanged = true
      }
    }
    // `phone.error` mirrors local transport diagnostics (which may include private custom relay
    // hostnames, internal IPs, or close reasons); omit it from remote state whenever `diagnostic`
    // was stripped, and always strip non-enum `errorCode` values regardless of `diagnostic`.
    if (hadDiagnostic && Object.hasOwn(phone, 'error')) {
      delete phone.error
      phoneChanged = true
    }
    if (Object.hasOwn(phone, 'errorCode') && (typeof phone.errorCode !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(phone.errorCode))) {
      delete phone.errorCode
      phoneChanged = true
    }
    if (phoneChanged) {
      ensureCopy()
      next.phone = phone
    }
  }
  const agentSessionIds = new Set()
  const agentIds = new Set()
  if (browser && Array.isArray(next.agents)) {
    for (const agent of next.agents) {
      if (typeof agent?.id === 'string' && agent.id !== '') agentIds.add(agent.id)
      if (Array.isArray(agent?.sessions)) {
        for (const sid of agent.sessions) {
          if (typeof sid === 'string' && sid !== '') agentSessionIds.add(sid)
        }
      }
    }
    if (!allowBrowserAgents && next.agents.length > 0) {
      ensureCopy()
      next.agents = []
    }
  }
  const isAgent = browser
    ? (id) => typeof id === 'string' && id !== '' && (agentSessionIds.has(id) || isAgentSession?.(id) === true)
    : () => false
  const isRegisteredAgentKey = browser
    ? (id) => typeof id === 'string' && id !== '' && (
        agentSessionIds.has(id) || isAgentSession?.(id) === true
        || agentIds.has(id) || isAgentId?.(id) === true
      )
    : () => false
  const stateTeamIds = browser && typeof isTeamSession !== 'function' && (Array.isArray(next.bots) || Array.isArray(next.rooms))
    ? collectStateTeamIds(next)
    : undefined
  const stateBotIds = browser && typeof isKnownBot !== 'function' && Array.isArray(next.bots)
    ? collectStateBotIds(next)
    : undefined
  const stateRoomIds = browser && typeof isKnownRoom !== 'function' && Array.isArray(next.rooms)
    ? collectStateRoomIds(next)
    : undefined
  const isAllowedTeamSession = browser
    ? (typeof isTeamSession === 'function'
        ? isTeamSession
        : (stateTeamIds !== undefined ? (id) => stateTeamIds.has(id) : undefined))
    : undefined
  const isKnownTeamBot = browser
    ? (typeof isKnownBot === 'function'
        ? isKnownBot
        : (stateBotIds !== undefined ? (id) => stateBotIds.has(id) : undefined))
    : undefined
  const isKnownTeamRoom = browser
    ? (typeof isKnownRoom === 'function'
        ? isKnownRoom
        : (stateRoomIds !== undefined ? (id) => stateRoomIds.has(id) : undefined))
    : undefined
  const omitForBrowser = browser
    ? (allowBrowserAgents
        ? (id) => !isAgent(id) && isAllowedTeamSession !== undefined && isAllowedTeamSession(id) !== true
        : (id) => isAgent(id) || (isAllowedTeamSession !== undefined && isAllowedTeamSession(id) !== true))
    : () => false
  const hasTeamOwnership = isKnownTeamBot !== undefined || isKnownTeamRoom !== undefined || isAllowedTeamSession !== undefined
  if (browser && isPlainObject(next.activity)) {
    const filteredActivity = omitKeys(next.activity, (key) => (
      allowBrowserAgents
        ? (hasTeamOwnership && !(
            isRegisteredAgentKey(key)
            || isKnownTeamBot?.(key) === true
            || isKnownTeamRoom?.(key) === true
            || isAllowedTeamSession?.(key) === true
          ))
        : (isRegisteredAgentKey(key)
            || (hasTeamOwnership && !(
              isKnownTeamBot?.(key) === true
              || isKnownTeamRoom?.(key) === true
              || isAllowedTeamSession?.(key) === true
            )))
    ))
    if (filteredActivity.changed) {
      ensureCopy()
      next.activity = filteredActivity.value
    }
  }
  if (browser) {
    for (const mapKey of BROWSER_SESSION_CARD_MAPS) {
      const filtered = omitKeys(next[mapKey], omitForBrowser)
      if (filtered.changed) {
        ensureCopy()
        next[mapKey] = filtered.value
      }
    }
    if (Array.isArray(next.approvalReviews)) {
      const filteredReviews = next.approvalReviews.filter(entry => {
        if (!entry || typeof entry !== 'object') return false
        const botId = typeof entry.botId === 'string' ? entry.botId.trim() : ''
        const roomId = typeof entry.roomId === 'string' ? entry.roomId.trim() : ''
        const sessionId = typeof entry.sessionId === 'string' ? entry.sessionId.trim() : ''
        const ownerSessionId = typeof entry.ownerSessionId === 'string' ? entry.ownerSessionId.trim() : ''
        if ((sessionId !== '' && isAgent(sessionId)) || (ownerSessionId !== '' && isAgent(ownerSessionId))) {
          return false
        }
        const effectiveSessionId = ownerSessionId !== '' ? ownerSessionId : sessionId
        if (effectiveSessionId !== '' && isAllowedTeamSession !== undefined && isAllowedTeamSession(effectiveSessionId) !== true) {
          return false
        }
        if (botId !== '' && !isRegisteredAgentKey(botId) && (isKnownTeamBot === undefined || isKnownTeamBot(botId) === true)) return true
        if (roomId !== '' && !isRegisteredAgentKey(roomId) && (isKnownTeamRoom === undefined || isKnownTeamRoom(roomId) === true)) return true
        return false
      })
      if (filteredReviews.length !== next.approvalReviews.length) {
        ensureCopy()
        next.approvalReviews = filteredReviews
      }
    }
  }
  if (next.work && typeof next.work === 'object') {
    let work = next.work
    const ensureWorkCopy = () => {
      if (work === next.work) work = { ...next.work }
    }
    if (browser && !allowBrowserAgents && work.agents && typeof work.agents === 'object' && Object.keys(work.agents).length > 0) {
      ensureWorkCopy()
      work.agents = {}
    }
    if (browser) {
      for (const mapKey of ['turns', 'steered']) {
        const filtered = omitKeys(work[mapKey], omitForBrowser)
        if (filtered.changed) {
          ensureWorkCopy()
          work[mapKey] = filtered.value
        }
      }
    }
    if (Array.isArray(work.approvals)) {
      let approvalsChanged = false
      const approvals = []
      for (const entry of work.approvals) {
        if (browser && !isBrowserApprovalAllowed(entry, {
          allowBrowserAgents,
          isAgent,
          isAllowedTeamSession,
          isKnownBot: isKnownTeamBot,
        })) {
          approvalsChanged = true
          continue
        }
        if (entry && Object.hasOwn(entry, 'alwaysAllow')) {
          const { alwaysAllow: _, ...rest } = entry
          approvals.push(rest)
          approvalsChanged = true
        } else {
          approvals.push(entry)
        }
      }
      if (approvalsChanged) {
        ensureWorkCopy()
        work.approvals = approvals
      }
    }
    if (work !== next.work) {
      ensureCopy()
      next.work = work
    }
  }
  return next
}

function remoteFolders(value) {
  if (!value || typeof value !== 'object' || !Object.hasOwn(value, 'data')) return value
  const copy = { ...value }
  delete copy.data
  return copy
}

export function sanitizeUsageForBrowser(view, { forceRecomputeMeta = false, agentsExcluded = false } = {}) {
  if (!isPlainObject(view) || !Array.isArray(view.owners) || !Array.isArray(view.rows)) return view
  const ownerMap = new Map()
  const owners = []
  const keptOwnerKeys = new Set()
  for (let i = 0; i < view.owners.length; i += 1) {
    const entry = view.owners[i]
    if (entry?.kind === 'agent' || (typeof entry?.key === 'string' && entry.key.startsWith('agent:'))) continue
    ownerMap.set(i, owners.length)
    owners.push(entry)
    if (typeof entry?.key === 'string' && entry.key !== '') keptOwnerKeys.add(entry.key)
  }
  const strippedAgents = owners.length !== view.owners.length
  const initialModelKeys = new Set(
    Array.isArray(view.models)
      ? view.models.map(entry => entry?.key).filter(key => typeof key === 'string' && key !== '')
      : [],
  )
  const focusInvalid = typeof view.metaFocus === 'string' && (
    view.metaFocus.startsWith('owner:agent:')
    || (!agentsExcluded && (
      (view.metaFocus.startsWith('owner:') && !keptOwnerKeys.has(view.metaFocus.slice('owner:'.length)))
      || (view.metaFocus.startsWith('model:')
        && Array.isArray(view.models)
        && !initialModelKeys.has(view.metaFocus.slice('model:'.length))
        && !(isPlainObject(view.modelTotals) && Object.hasOwn(view.modelTotals, view.metaFocus.slice('model:'.length))))
    ))
  )
  if (!strippedAgents && !focusInvalid && !forceRecomputeMeta) return view
  const rows = []
  const usedModels = new Set()
  const usedKinds = new Set()
  for (const row of view.rows) {
    if (!Array.isArray(row)) continue
    const nextOwner = ownerMap.get(row[1])
    if (nextOwner === undefined) continue
    const nextRow = row.slice()
    nextRow[1] = nextOwner
    rows.push(nextRow)
    if (Number.isInteger(nextRow[2])) usedModels.add(nextRow[2])
    if (Number.isInteger(nextRow[3])) usedKinds.add(nextRow[3])
  }
  let models = view.models
  if (Array.isArray(view.models)) {
    const modelMap = new Map()
    const nextModels = []
    for (let i = 0; i < view.models.length; i += 1) {
      if (!usedModels.has(i)) continue
      modelMap.set(i, nextModels.length)
      nextModels.push(view.models[i])
    }
    models = nextModels
    for (const row of rows) {
      if (modelMap.has(row[2])) row[2] = modelMap.get(row[2])
    }
  }
  let kinds = view.kinds
  if (Array.isArray(view.kinds)) {
    const kindMap = new Map()
    const nextKinds = []
    for (let i = 0; i < view.kinds.length; i += 1) {
      if (!usedKinds.has(i)) continue
      kindMap.set(i, nextKinds.length)
      nextKinds.push(view.kinds[i])
    }
    kinds = nextKinds
    for (const row of rows) {
      if (kindMap.has(row[3])) row[3] = kindMap.get(row[3])
    }
  }
  const keptModelKeys = new Set(
    Array.isArray(models)
      ? models.map(entry => entry?.key).filter(key => typeof key === 'string' && key !== '')
      : [],
  )
  const sanitized = {
    ...view,
    owners,
    models,
    kinds,
    rows,
  }
  // Defense-in-depth when sanitizing an unfiltered view that still included agent rows or
  // an agent/stripped focus: recomputation here is intentionally fail-closed and scoped to
  // the queried `rows` window (clearing metaFocus whenever it points at a stripped owner
  // or model). Normal browser callers pass `excludeAgents: true` into `usageView` whenever
  // `!allowBrowserAgents()` so full 52-week non-agent metadata is filtered at the source.
  const recomputeMeta = strippedAgents || focusInvalid || forceRecomputeMeta
  if (recomputeMeta && ('dailyTotals' in view || 'activeDays' in view || 'modelTotals' in view || 'firstHour' in view || 'metaFocus' in view)) {
    let nextMetaFocus = view.metaFocus ?? null
    if (typeof nextMetaFocus === 'string') {
      if (nextMetaFocus.startsWith('owner:')) {
        const key = nextMetaFocus.slice('owner:'.length)
        if (key.startsWith('agent:') || !keptOwnerKeys.has(key)) nextMetaFocus = null
      } else if (nextMetaFocus.startsWith('model:')) {
        const key = nextMetaFocus.slice('model:'.length)
        if (!keptModelKeys.has(key)) nextMetaFocus = null
      }
    }
    const focusOwnerIdx = typeof nextMetaFocus === 'string' && nextMetaFocus.startsWith('owner:')
      ? owners.findIndex(entry => entry?.key === nextMetaFocus.slice('owner:'.length))
      : -1
    const focusModelIdx = typeof nextMetaFocus === 'string' && nextMetaFocus.startsWith('model:') && Array.isArray(models)
      ? models.findIndex(entry => entry?.key === nextMetaFocus.slice('model:'.length))
      : -1
    const dailyTotals = Object.create(null)
    const activeDays = new Set()
    const modelTotals = Object.create(null)
    let firstHour = null
    for (const row of rows) {
      const hour = typeof row[0] === 'string' ? row[0] : ''
      const total = (Number(row[4]) || 0) + (Number(row[5]) || 0) + (Number(row[6]) || 0) + (Number(row[7]) || 0)
      if (hour !== '' && (firstHour === null || hour < firstHour)) firstHour = hour
      if (Array.isArray(models) && Number.isInteger(row[2])) {
        const modelKey = models[row[2]]?.key
        if (typeof modelKey === 'string' && modelKey !== '') {
          modelTotals[modelKey] = (modelTotals[modelKey] ?? 0) + total
        }
      }
      if (focusOwnerIdx >= 0 && row[1] !== focusOwnerIdx) continue
      if (focusModelIdx >= 0 && row[2] !== focusModelIdx) continue
      if (total > 0 && hour.length >= 10) {
        const day = hour.slice(0, 10)
        activeDays.add(day)
        dailyTotals[day] = (dailyTotals[day] ?? 0) + total
      }
    }
    if ('dailyTotals' in view) sanitized.dailyTotals = dailyTotals
    if ('activeDays' in view) sanitized.activeDays = [...activeDays].sort()
    if ('modelTotals' in view) sanitized.modelTotals = modelTotals
    if ('firstHour' in view) sanitized.firstHour = firstHour
    if ('metaFocus' in view) sanitized.metaFocus = nextMetaFocus
  }
  return sanitized
}

export function phoneRoutes(rt) {
  const readOnlySet = new Set(['phone-probe', 'phone-test', 'phone-channel-test', 'link-channels'])
  const forward = (endpoint) => ({
    readOnly: readOnlySet.has(endpoint),
    handler: async ({ body }) => await rt.phoneEndpoint(endpoint, body),
  })
  return {
    'phone-set': forward('phone-set'),
    'phone-pair': forward('phone-pair'),
    'phone-pair-cancel': forward('phone-pair-cancel'),
    'phone-remove': forward('phone-remove'),
    'phone-probe': forward('phone-probe'),
    'phone-test': forward('phone-test'),
    'phone-channel-add': forward('phone-channel-add'),
    'phone-channel-update': forward('phone-channel-update'),
    'phone-channel-remove': forward('phone-channel-remove'),
    'phone-channel-reorder': forward('phone-channel-reorder'),
    'phone-channel-test': forward('phone-channel-test'),
    'link-channels': forward('link-channels'),
  }
}

const LEGACY_MODE_TO_TYPE = Object.freeze({
  official: 'builtin:official-relay',
  'custom-relay': 'builtin:custom-relay',
  tailscale: 'builtin:tailscale',
  ssh: 'builtin:ssh',
})
const TYPE_TO_LEGACY_MODE = Object.freeze({
  'builtin:official-relay': 'official',
  'builtin:custom-relay': 'custom-relay',
  'builtin:tailscale': 'tailscale',
  'builtin:ssh': 'ssh',
})
const LEGACY_MODE_TYPES = new Set(Object.values(LEGACY_MODE_TO_TYPE))
const LEGACY_MODE_DEFAULTS = Object.freeze({
  'builtin:direct-lan': { id: 'direct-lan', label: 'Local network (LAN)', priority: 10 },
  'builtin:tailscale': { id: 'tailscale', label: 'Tailscale', priority: 20 },
  'builtin:ssh': { id: 'ssh', label: 'SSH tunnel', priority: 30 },
  'builtin:custom-relay': { id: 'custom-relay', label: 'Custom relay', priority: 40 },
  'builtin:official-relay': { id: 'official-relay', label: 'Official relay', priority: 50 },
})
const STOP_ALL_TIMEOUT_MS = 5_000
const CHANNEL_LABEL_MAX = 80
function hasControlChar(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code < 0x20 || code === 0x7f) return true
  }
  return false
}

function normalizeLegacyTailscaleConfig(raw) {
  const ts = raw && typeof raw === 'object' ? raw : {}
  const useServe = ts.useServe !== false
  return {
    useServe,
    servePort: Number.isInteger(ts.servePort) ? ts.servePort : DEFAULT_TAILSCALE_SERVE_PORT,
    localPort: Number.isInteger(ts.localPort) ? ts.localPort : (useServe ? 0 : DEFAULT_DIRECT_PORT),
    publicUrl: typeof ts.publicUrl === 'string' ? ts.publicUrl : '',
  }
}

function normalizeLegacySshConfig(raw) {
  const cfg = raw && typeof raw === 'object' ? raw : {}
  const managed = cfg.managed === true
  return {
    managed,
    target: typeof cfg.target === 'string' ? cfg.target : '',
    sshPort: Number.isInteger(cfg.sshPort) ? cfg.sshPort : DEFAULT_SSH_PORT,
    identityFile: typeof cfg.identityFile === 'string' ? cfg.identityFile : '',
    remoteBind: cfg.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1',
    remotePort: Number.isInteger(cfg.remotePort) ? cfg.remotePort : DEFAULT_SSH_REMOTE_PORT,
    localPort: Number.isInteger(cfg.localPort) ? cfg.localPort : (managed ? 0 : DEFAULT_DIRECT_PORT),
    publicUrl: typeof cfg.publicUrl === 'string' ? cfg.publicUrl : '',
  }
}

/**
 * Lossless in-memory migration of `phone.json` v1 -> v2.
 * Preserves legacy `mode`, `server`, `tailscale`, `ssh`, `identity`, `accessToken`,
 * `devices`, and `tailscaleServeOwned` without losing any inactive configuration.
 */
export function migratePhoneData(rawInput) {
  const raw = rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput) ? rawInput : {}
  if (!Array.isArray(raw.devices)) raw.devices = []
  if (raw.version === 2 && Array.isArray(raw.channels)) {
    const clean = []
    const seenIds = new Set()
    for (let i = 0; i < raw.channels.length; i += 1) {
      const entry = raw.channels[i]
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue
      if (typeof entry.id !== 'string' || !CHANNEL_ID_RE.test(entry.id) || seenIds.has(entry.id)) continue
      if (typeof entry.type !== 'string' || entry.type.trim() === '') continue
      seenIds.add(entry.id)
      clean.push({
        id: entry.id,
        type: entry.type,
        ...(typeof entry.pluginId === 'string' && entry.pluginId.trim() !== '' ? { pluginId: entry.pluginId.trim() } : {}),
        label: typeof entry.label === 'string' && entry.label.trim() !== '' ? entry.label.trim().slice(0, CHANNEL_LABEL_MAX) : entry.id,
        enabled: entry.enabled === true,
        priority: Number.isFinite(entry.priority) ? Math.trunc(entry.priority) : (i + 1) * 10,
        config: isPlainObject(entry.config) ? { ...entry.config } : {},
        ...(Array.isArray(entry.secretFields)
          ? { secretFields: [...new Set(entry.secretFields.filter(key => typeof key === 'string' && key.trim() !== ''))] }
          : {}),
      })
    }
    clean.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
    raw.channels = clean
    raw.channelSyncVersion = Number.isInteger(raw.channelSyncVersion) && raw.channelSyncVersion > 0 ? raw.channelSyncVersion : 1
    return raw
  }

  const activeMode = PHONE_MODES.has(raw.mode)
    ? raw.mode
    : (typeof raw.server === 'string' && raw.server.trim() !== '' && raw.server !== DEFAULT_SERVER ? 'custom-relay' : 'official')

  const channels = []
  if ((raw.tailscale && typeof raw.tailscale === 'object') || activeMode === 'tailscale') {
    channels.push({
      id: 'tailscale',
      type: 'builtin:tailscale',
      label: 'Tailscale',
      enabled: activeMode === 'tailscale',
      priority: 20,
      config: normalizeLegacyTailscaleConfig(raw.tailscale),
    })
  }
  if ((raw.ssh && typeof raw.ssh === 'object') || activeMode === 'ssh') {
    channels.push({
      id: 'ssh',
      type: 'builtin:ssh',
      label: 'SSH tunnel',
      enabled: activeMode === 'ssh',
      priority: 30,
      config: normalizeLegacySshConfig(raw.ssh),
    })
  }
  const savedServer = typeof raw.server === 'string' ? raw.server : ''
  if ((savedServer !== '' && savedServer !== DEFAULT_SERVER) || activeMode === 'custom-relay') {
    channels.push({
      id: 'custom-relay',
      type: 'builtin:custom-relay',
      label: 'Custom relay',
      enabled: activeMode === 'custom-relay',
      priority: 40,
      config: { server: savedServer === DEFAULT_SERVER ? '' : savedServer },
    })
  }
  channels.push({
    id: 'official-relay',
    type: 'builtin:official-relay',
    label: 'Official relay',
    enabled: activeMode === 'official',
    priority: 50,
    config: {},
  })

  raw.version = 2
  raw.channels = channels
  raw.channelSyncVersion = Number.isInteger(raw.channelSyncVersion) && raw.channelSyncVersion > 0 ? raw.channelSyncVersion : 1
  delete raw.mode
  delete raw.server
  delete raw.tailscale
  delete raw.ssh
  return raw
}

export function install(rt, {
  fetchFn,
  probeTailscaleFn,
  probeSshFn,
  execFileFn,
  spawnFn,
  sshReadyGraceMs,
  createSocketFn = rt.config?.phoneCreateSocket,
  relayRetryMs,
  relayDiagCooldownMs = RELAY_DIAG_COOLDOWN_MS,
  relayDiagStableOnlineMs = 30_000,
  channelRetryBaseMs = 5_000,
  channelRetryMaxMs = 30_000,
  networkInterfacesFn,
  directLanRefreshMs,
  directListenerFactory,
} = {}) {
  const path = join(rt.home, FILE)
  let data
  let registry
  let hub = null
  const channelRuntimes = new Map()
  let feedUntap = null
  let serve = null
  let pairing = null
  let blocked
  let readyCount = 0
  let probeSnapshot = null
  let probeInFlight = null
  let liveSyncVersion = 1
  let lastBroadcastChannelsKey = ''
  let listenerSeq = 0
  let disposed = false
  let stopAllGen = 0
  let suppressSecretReconcile = 0
  const removingChannelIds = new Set()
  const pushQueues = new Map()
  const pushDraining = new Set()
  let pushAbort = new AbortController()
  const authInfoCache = new Map()
  const channelRegistry = new HostChannelRegistry()
  // In-memory version of each device's push registration, deviceId → { version, endpoint }.
  // A push delivery to a rotated-away endpoint can finish after the phone registered its
  // new one, so a 404/410 only evicts when the live registration still is the version the
  // request went out with. Kept out of phone.json: a registration loaded from disk lazily
  // gets the next version on first use, which is fine because nothing older is in flight.
  const pushRegistrations = new Map()
  let pushVersionCounter = 0

  const pushVersionFor = (device) => {
    const known = pushRegistrations.get(device.deviceId)
    if (known !== undefined && known.endpoint === device.push.endpoint) return known
    const fresh = { version: ++pushVersionCounter, endpoint: device.push.endpoint }
    pushRegistrations.set(device.deviceId, fresh)
    return fresh
  }

  const hasPushDevices = () => registry?.list().some(entry => entry.kind === 'phone' && entry.push !== undefined) === true

  const clearPushQueue = (deviceId) => {
    pushQueues.delete(deviceId)
  }

  const deliverPush = async (device, notice, urgency, signal) => {
    const registration = device.push
    const sentWith = registration === undefined ? undefined : pushVersionFor(device)
    const hostIdentity = identity()
    const boot = rt.noticeCursor?.()?.boot
    const compactNotice = {
      ...notice,
      name: trimUtf8(notice.name, PUSH_NAME_MAX_BYTES),
      text: trimUtf8(notice.text, PUSH_TEXT_MAX_BYTES),
      ...(notice.title !== undefined ? { title: trimUtf8(notice.title, PUSH_NAME_MAX_BYTES) } : {}),
    }
    const envelope = sealPushEnvelope(hostIdentity.privateKey, hostIdentity.publicKey, device.identityKey, {
      hostName: trimUtf8(hostname(), PUSH_HOST_MAX_BYTES),
      ...(typeof boot === 'string' ? { boot } : {}),
      notice: compactNotice,
    })
    if (registration?.kind === 'unifiedpush') {
      const bodyText = JSON.stringify(envelope)
      let status = 0
      if (typeof rt.pushFetch === 'function') {
        const response = await rt.pushFetch(registration.endpoint, {
          method: 'POST',
          headers: { 'content-type': 'application/json', ttl: '86400', urgency },
          body: bodyText,
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(PUSH_TIMEOUT_MS)]),
        })
        status = response.status
        await response.body?.cancel?.().catch(() => {})
      } else {
        const res = await postUnifiedPush(
          registration.endpoint,
          bodyText,
          urgency,
          signal,
          rt.pushAllowLoopbackHttp === true,
          rt.pushLookup ?? dnsLookup,
        )
        status = res.status
      }
      if (status === 404 || status === 410) {
        // The endpoint answered Gone, but this delivery may have started before the phone
        // rotated or dropped its subscription: a newer registration must survive the late
        // answer. Evict only when the live registration still is the version and endpoint
        // this request went out with, and leave the queue alone when it is not.
        const current = registry?.list().find(entry => entry.deviceId === device.deviceId)
        const live = current?.push === undefined ? undefined : pushRegistrations.get(device.deviceId)
        if (live !== undefined && live.version === sentWith.version && live.endpoint === sentWith.endpoint && current.push.endpoint === sentWith.endpoint) {
          registry?.setPush(device.deviceId, undefined)
          pushRegistrations.delete(device.deviceId)
          clearPushQueue(device.deviceId)
          reconcileFeed()
        }
      }
    }
  }

  const drainPushQueue = (deviceId) => {
    if (pushDraining.has(deviceId)) return
    pushDraining.add(deviceId)
    void (async () => {
      try {
        while (true) {
          const queue = pushQueues.get(deviceId)
          if (!queue || queue.length === 0) {
            pushQueues.delete(deviceId)
            return
          }
          const item = queue.shift()
          const current = registry?.list().find(entry => entry.deviceId === deviceId)
          if (current?.push === undefined || hub === null || !data?.on || blocked !== undefined) {
            pushQueues.delete(deviceId)
            return
          }
          const connectedNow = new Set(hub.connectedDevices())
          if (connectedNow.has(deviceId)) continue
          try {
            await deliverPush(current, item.notice, item.urgency, pushAbort.signal)
          } catch {
            /* offline push is best-effort; notices endpoint catches up on reconnect */
          }
        }
      } finally {
        pushDraining.delete(deviceId)
      }
    })()
  }

  const enqueueOfflinePushes = (notice) => {
    if (hub === null || !data?.on || blocked !== undefined || notice === null || typeof notice !== 'object') return
    const connectedNow = new Set(hub.connectedDevices())
    const urgency = isUrgentNoticeKind(notice.kind) ? 'high' : 'normal'
    for (const device of registry?.list() ?? []) {
      if (device.kind !== 'phone' || device.push === undefined || connectedNow.has(device.deviceId)) continue
      let queue = pushQueues.get(device.deviceId)
      if (queue === undefined) {
        queue = []
        pushQueues.set(device.deviceId, queue)
      }
      if (queue.length >= MAX_PUSH_QUEUE) {
        const dropIndex = queue.findIndex(entry => entry.urgency !== 'high')
        queue.splice(dropIndex >= 0 ? dropIndex : 0, 1)
      }
      queue.push({ notice, urgency })
      drainPushQueue(device.deviceId)
    }
  }

  const lookupDevice = (deviceId) => (
    typeof deviceId === 'string' && deviceId !== ''
      ? registry?.list().find(entry => entry.deviceId === deviceId)
      : undefined
  )
  const allowBrowserAgents = () => isDesktopAppHost(rt)
  const isAgentSession = (raw) => {
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (trimmed === '') return false
    if (rt.agentOf?.(raw) !== undefined || (trimmed !== raw && rt.agentOf?.(trimmed) !== undefined)) return true
    const agents = rt.state?.agents
    if (isPlainObject(agents)) {
      for (const agent of Object.values(agents)) {
        if (!agent || typeof agent !== 'object') continue
        if (Array.isArray(agent.sessions) && (agent.sessions.includes(raw) || (trimmed !== raw && agent.sessions.includes(trimmed)))) return true
      }
    }
    return false
  }
  const isAgentId = (raw) => {
    if (typeof raw !== 'string') return false
    const trimmed = raw.trim()
    if (trimmed === '') return false
    if (rt.agentById?.(raw) !== undefined || (trimmed !== raw && rt.agentById?.(trimmed) !== undefined)) return true
    const agents = rt.state?.agents
    if (!isPlainObject(agents)) return false
    if (Object.hasOwn(agents, raw) || (trimmed !== raw && Object.hasOwn(agents, trimmed))) return true
    for (const agent of Object.values(agents)) {
      if (agent && typeof agent === 'object' && (agent.id === raw || agent.id === trimmed)) return true
    }
    return false
  }
  const isAgentTarget = (raw) => isAgentSession(raw) || isAgentId(raw)
  const hasTeamOwnershipIndex = () => typeof rt.botOf === 'function' && typeof rt.roomOf === 'function'
  const isTeamChatTarget = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '' || isAgentTarget(raw)) return false
    return rt.botOf?.(id) !== undefined
      || rt.chatOwners?.has?.(id) === true
      || rt.selfOf?.(id) !== undefined
      || rt.roomOf?.(id) !== undefined
      || rt.roomOwners?.has?.(id) === true
      || rt.pastOwners?.has?.(id) === true
      || rt.taskOwners?.has?.(id) === true
  }
  const isTeamSession = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    if (id === '' || isAgentTarget(raw)) return false
    if (isTeamChatTarget(id) || rt.groupOwners?.has?.(id) === true) return true
    const switching = rt.state?.switching && Object.hasOwn(rt.state.switching, id) ? rt.state.switching[id] : undefined
    return switching !== undefined && (
      (typeof switching.botId === 'string' && switching.botId.trim() !== '')
      || (typeof switching.roomId === 'string' && switching.roomId.trim() !== '')
    )
  }
  const isKnownBot = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    return id !== '' && !isAgentTarget(raw) && rt.botOf?.(id) !== undefined
  }
  const isKnownRoom = (raw) => {
    const id = typeof raw === 'string' ? raw.trim() : ''
    return id !== '' && !isAgentTarget(raw) && rt.roomOf?.(id) !== undefined
  }
  const isBrowserAllowedSession = (raw) => isTeamSession(raw) || (allowBrowserAgents() && isAgentSession(raw))
  const isBrowserAllowedChatTarget = (raw) => isTeamChatTarget(raw) || (allowBrowserAgents() && isAgentSession(raw))
  const isBrowserDeniedSession = (raw) => {
    if (!allowBrowserAgents() && isAgentTarget(raw)) return true
    if (!hasTeamOwnershipIndex()) return false
    return !isBrowserAllowedSession(raw)
  }
  const isBrowserDeniedChatTarget = (raw) => {
    if (!allowBrowserAgents() && isAgentTarget(raw)) return true
    if (!hasTeamOwnershipIndex()) return false
    return !isBrowserAllowedChatTarget(raw)
  }
  const remoteStateOpts = (browser) => ({
    browser,
    allowBrowserAgents: browser && allowBrowserAgents(),
    isAgentSession,
    isAgentId,
    ...(hasTeamOwnershipIndex() ? { isTeamSession, isKnownBot, isKnownRoom } : {}),
  })

  const sanitizeHelloForBrowser = (value) => {
    if (allowBrowserAgents() || !isPlainObject(value) || !Array.isArray(value.capabilities)) return value
    return {
      ...value,
      capabilities: value.capabilities.filter(cap => !BROWSER_PLUGIN_HIDDEN_CAPABILITIES.has(cap)),
    }
  }

  // Per-device visibility gate for every feed event sent to a non-phone (browser) device.
  // Returning `undefined` causes `HostTunnelController.emit` to skip that tunnel completely
  // without encoding or transmitting any frame.
  const browserFeedPayload = (event, payload) => {
    if (event === 'link-channels') return undefined
    const agentsAllowed = allowBrowserAgents()
    if (event === 'live') return remoteState(payload, remoteStateOpts(true))
    if (event === 'hello') return sanitizeHelloForBrowser(payload)
    if (event === 'revision') return payload
    if (event === 'room') {
      const roomId = typeof payload?.roomId === 'string' ? payload.roomId.trim() : ''
      if (roomId === '' || isAgentTarget(roomId)) return undefined
      if (hasTeamOwnershipIndex() && rt.roomOf?.(roomId) === undefined) return undefined
      return payload
    }
    if (event === 'send-confirmed') {
      if (isBrowserDeniedChatTarget(payload?.sessionId)) return undefined
      if (typeof payload?.chatId === 'string' && payload.chatId.trim() !== '') {
        if (!agentsAllowed && isAgentTarget(payload.chatId)) return undefined
        if (hasTeamOwnershipIndex() && !isBrowserAllowedChatTarget(payload.chatId) && !(agentsAllowed && isAgentId(payload.chatId))) return undefined
      }
      return payload
    }
    if (event === 'stream' || event === 'message') {
      if (!payload || typeof payload !== 'object') return undefined
      if (!agentsAllowed && (isAgentTarget(payload.sessionId)
        || isAgentTarget(payload.ownerSessionId)
        || isAgentTarget(payload.chatId)
        || isAgentTarget(payload.botId)
        || isAgentTarget(payload.agentId))) {
        return undefined
      }
      if (hasTeamOwnershipIndex()) {
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        if (sid === '' || !isBrowserAllowedSession(sid)) return undefined
        if (typeof payload.botId === 'string' && payload.botId.trim() !== '' && !isKnownBot(payload.botId)) return undefined
        if (typeof payload.agentId === 'string' && payload.agentId.trim() !== '' && !(agentsAllowed && isAgentId(payload.agentId))) return undefined
      } else if (event === 'stream') {
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        if (sid === '') return undefined
      }
      return payload
    }
    if (event === 'notice') {
      if (!payload || typeof payload !== 'object') return undefined
      if (!agentsAllowed && (isAgentTarget(payload.sessionId)
        || isAgentTarget(payload.ownerSessionId)
        || isAgentTarget(payload.chatId)
        || isAgentTarget(payload.botId)
        || isAgentTarget(payload.agentId))) {
        return undefined
      }
      if (hasTeamOwnershipIndex()) {
        const ownerSid = typeof payload.ownerSessionId === 'string' ? payload.ownerSessionId.trim() : ''
        const sid = typeof payload.sessionId === 'string' ? payload.sessionId.trim() : ''
        const chatId = typeof payload.chatId === 'string' ? payload.chatId.trim() : ''
        const botId = typeof payload.botId === 'string' ? payload.botId.trim() : ''
        const roomId = typeof payload.roomId === 'string' ? payload.roomId.trim() : ''
        const agentId = typeof payload.agentId === 'string' ? payload.agentId.trim() : ''
        if (botId !== '' && !isKnownBot(botId)) return undefined
        if (roomId !== '' && rt.roomOf?.(roomId) === undefined) return undefined
        if (agentId !== '' && !(agentsAllowed && isAgentId(agentId))) return undefined
        if (ownerSid !== '') {
          if (!isBrowserAllowedSession(ownerSid)) return undefined
        } else if (sid !== '') {
          if (!isBrowserAllowedSession(sid)) {
            // Subagent approval notices carry the subagent child `sessionId`; admit only
            // when a matching browser-allowed approval exists for that Bot (or for a
            // registered Classic DSH Agent on a standalone desktop app host).
            const matchesAllowedSubagentApproval = payload.kind === 'approval'
              && (rt.approvalsView?.() ?? []).some(entry => (
                entry?.sessionId === sid
                && (botId === '' ? (entry?.botId === undefined && agentsAllowed) : entry?.botId === botId)
                && isBrowserApprovalAllowed(entry, {
                  allowBrowserAgents: agentsAllowed,
                  isAgent: isAgentSession,
                  isAllowedTeamSession: isTeamSession,
                  isKnownBot,
                })
              ))
            if (!matchesAllowedSubagentApproval) return undefined
          }
        } else if (chatId !== '') {
          if (!isBrowserAllowedSession(chatId)) return undefined
        } else if (botId === '' && roomId === '' && !(agentsAllowed && agentId !== '' && isAgentId(agentId))) {
          return undefined
        }
      }
      return payload
    }
    if (payload && typeof payload === 'object') {
      if (!agentsAllowed && (isAgentTarget(payload.sessionId)
        || isAgentTarget(payload.ownerSessionId)
        || isAgentTarget(payload.chatId)
        || isAgentTarget(payload.botId)
        || isAgentTarget(payload.agentId))) {
        return undefined
      }
      if (hasTeamOwnershipIndex()) {
        const effectiveSid = [payload.ownerSessionId, payload.sessionId, payload.chatId]
          .find(val => typeof val === 'string' && val.trim() !== '')
        if (effectiveSid !== undefined && !isBrowserAllowedSession(effectiveSid)) return undefined
      }
    }
    return payload
  }

  const emitFeed = (running, event, payload) => {
    running.emit(event, undefined, (targetDeviceId) => {
      const target = lookupDevice(targetDeviceId)
      if (target === undefined) return undefined
      if (target.kind === 'phone') {
        return event === 'live' ? remoteState(payload, remoteStateOpts(false)) : payload
      }
      return browserFeedPayload(event, payload)
    })
  }

  const streamBuffers = new Map()
  let streamFlushTimer = null
  const clearStreamBuffers = () => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    streamBuffers.clear()
  }
  const flushStreamKey = (running, key) => {
    const entry = streamBuffers.get(key)
    if (entry === undefined) return
    streamBuffers.delete(key)
    if (streamBuffers.size === 0 && streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    if (hub === running && readyCount > 0) emitFeed(running, 'stream', entry)
  }
  const flushAllStreams = (running) => {
    if (streamFlushTimer !== null) {
      clearTimeout(streamFlushTimer)
      streamFlushTimer = null
    }
    if (streamBuffers.size === 0) return
    const pending = [...streamBuffers.values()]
    streamBuffers.clear()
    if (hub !== running || readyCount <= 0) return
    for (const entry of pending) emitFeed(running, 'stream', entry)
  }

  // Forwards one feed event to the connected devices. Live rapid stream deltas are
  // coalesced per attempt (see the flush helpers above); replayed frames bypass the
  // buffers because they carry the accumulated text as one snapshot, and buffering
  // them behind live deltas would corrupt the rebuild.
  const forwardFeedEvent = (running, event, payload, { coalesce = true } = {}) => {
    if (event === 'terminal' || event === 'terminal-exit' || event === 'jobs' || event === 'workspace-changed') return
    if (readyCount > 0) {
      if (coalesce && event === 'stream'
        && payload !== null
        && typeof payload === 'object'
        && payload.phase === undefined
        && typeof payload.text === 'string'
        && typeof payload.sessionId === 'string'
        && typeof payload.attemptId === 'string') {
        const key = `${payload.sessionId}\0${payload.attemptId}`
        const existing = streamBuffers.get(key)
        if (existing !== undefined) {
          existing.text += payload.text
          if (existing.text.length >= STREAM_COALESCE_MAX_CHARS) flushStreamKey(running, key)
        } else {
          streamBuffers.set(key, { ...payload })
          if (payload.text.length >= STREAM_COALESCE_MAX_CHARS) {
            flushStreamKey(running, key)
          } else if (streamFlushTimer === null) {
            streamFlushTimer = setTimeout(() => flushAllStreams(running), STREAM_COALESCE_MS)
            streamFlushTimer.unref?.()
          }
        }
      } else {
        if (coalesce && event === 'stream' && payload && typeof payload.sessionId === 'string' && typeof payload.attemptId === 'string') {
          flushStreamKey(running, `${payload.sessionId}\0${payload.attemptId}`)
        } else if (coalesce && (event === 'message' || event === 'room')) {
          flushAllStreams(running)
        }
        emitFeed(running, event, payload)
      }
    }
    if (event === 'notice') enqueueOfflinePushes(payload)
  }

  const reconcileFeed = (replay = false) => {
    const running = hub
    const active = running !== null && data?.on === true && blocked === undefined
    const wantFeed = active && (readyCount > 0 || hasPushDevices())
    if (wantFeed && feedUntap === null && typeof rt.feedTap === 'function') {
      feedUntap = rt.feedTap((event, payload) => forwardFeedEvent(running, event, payload))
    } else if (!wantFeed && feedUntap !== null) {
      clearStreamBuffers()
      feedUntap()
      feedUntap = null
    }
    // A device that (re)connects mid-turn missed the stream frames already published.
    // Replaying the feed opening re-sends the accumulated reply text to every connected
    // device; the ones already tracking it rebuild the same text, the newcomer catches up.
    // Pending coalesced live deltas flush first and the replay bypasses the buffers:
    // its `start` frame resets the client's accumulation and its text frame carries the
    // full snapshot, so a buffered partial delta must never land after it.
    if (replay && active && readyCount > 0 && typeof rt.replayFeed === 'function') {
      flushAllStreams(running)
      rt.replayFeed((event, payload) => forwardFeedEvent(running, event, payload, { coalesce: false }))
    }
  }

  const read = () => {
    if (data !== undefined) return data
    let parsed
    try { parsed = JSON.parse(readFileSync(path, 'utf8')) } catch { parsed = {} }
    data = migratePhoneData(parsed)
    liveSyncVersion = Math.max(liveSyncVersion, data.channelSyncVersion || 1)
    registry = new DeviceRegistry(data.devices, (devices) => { data.devices = devices; write() })
    return data
  }
  // Revocations whose disk write failed stay owed: the device is already out of
  // the in-memory registry (and its tunnel is dropped) but the pre-failure
  // phone.json still carries it, so a restart would re-pair it. The endpoint
  // can retry the persistence of exactly these ids, and any successful write —
  // of any change — persists the same memory state and clears the debt. The
  // entry keeps a snapshot of the revoked device so the device list can keep
  // showing it (disconnected) while the revocation is unproven: revocation is
  // retryable exactly as long as the user can still see and remove the device.
  const unpersistedRevocations = new Map()
  // The write running inside a revocation is a security-critical durability
  // barrier, not an ordinary flush: a power loss before the rename's entry is
  // proven durable can bring back the pre-revocation phone.json and RE-GRANT
  // access to the revoked device. Ordinary configuration or pairing writes
  // stay lenient (the change is the truth on disk the moment the atomic
  // rename lands; only its power-loss window is unproven), but a write that
  // carries a revocation must surface an unproven flush as a failure so the
  // revocation stays visible and retryable instead of looking done.
  let revokingWrite = false
  const write = () => {
    try {
      mkdirSync(rt.home, { recursive: true })
      // Unique random suffix: a leftover temp from a dead process is never
      // truncated/reused, so the 0600 create-mode always applies to a freshly
      // created file.
      const temp = `${path}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`
      try {
        // Flushed before the rename publishes it: after a crash or power loss, a
        // renamed phone.json whose bytes never reached the disk can come back empty,
        // and an empty file reads as an unconfigured link that silently forgets every
        // paired phone (#2238).
        writeFileFlushedSync(temp, `${JSON.stringify(data, null, 2)}\n`, { mode: 0o600 })
        chmodSync(temp, 0o600)
        replaceFileSync(temp, path)
      } catch (error) {
        try { rmSync(temp, { force: true }) } catch {}
        throw error
      }
      // The rename is already published, so a directory-fsync failure can never
      // un-publish it: it only means the new pairing/revocation may reappear or
      // vanish after a power loss before the next write flushes the directory.
      // The owed revocations settle ONLY behind the proven flush — never behind
      // the rename alone: a power loss inside that window resurrects the
      // pre-revocation phone.json and re-grants the revoked device access, so
      // the revocation must stay visible and retryable until the directory
      // itself is proven flushed.
      if (revokingWrite) {
        // The write carrying a revocation is a strict durability barrier: it
        // throws on POSIX when the flush fails or cannot even be attempted
        // (EINVAL), and Windows degrades to the documented no-op. The caller
        // keeps the revocation in effect (disconnected, blocked) and records
        // the owed persistence while surfacing the retryable failure — success
        // is only ever reported behind the flush that genuinely ran.
        syncDirRequiredSync(rt.home)
        unpersistedRevocations.clear()
        return
      }
      try {
        // An ordinary write stays lenient — the change is already the truth on
        // disk and throwing here would report a failure for a write that is
        // already published — but it still settles owed revocations only when
        // its flush genuinely ran: the published memory state and the durable
        // memory state are only the same thing behind the proven barrier.
        const proven = syncDirSync(rt.home)
        if (proven === true || process.platform === 'win32') unpersistedRevocations.clear()
      } catch (error) {
        rt.warn?.('ds-bot: phone.json is written but its directory could not be flushed, so a power loss before the next write may lose this change: %s', error)
      }
    } finally {
      rt.bumpLive?.('phone')
    }
  }
  const findChannelByType = (type) => (data?.channels ?? []).find(entry => entry.type === type)
  const findChannelById = (id) => (data?.channels ?? []).find(entry => entry.id === id)
  const sortedChannels = () => [...(data?.channels ?? [])].sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const enabledChannels = () => sortedChannels().filter(entry => entry.enabled === true)

  const primaryLegacyEntry = () => {
    const enabled = enabledChannels()
    const enabledLegacy = enabled.find(entry => Object.hasOwn(TYPE_TO_LEGACY_MODE, entry.type))
    if (enabledLegacy !== undefined) return enabledLegacy
    if (enabled.length > 0) return enabled[0]
    const anyLegacy = sortedChannels().find(entry => Object.hasOwn(TYPE_TO_LEGACY_MODE, entry.type))
    return anyLegacy
  }

  const effectiveMode = () => {
    const primary = primaryLegacyEntry()
    if (primary !== undefined && Object.hasOwn(TYPE_TO_LEGACY_MODE, primary.type)) {
      return TYPE_TO_LEGACY_MODE[primary.type]
    }
    return 'official'
  }
  const tailscaleConfig = () => normalizeLegacyTailscaleConfig(findChannelByType('builtin:tailscale')?.config)
  const sshConfig = () => normalizeLegacySshConfig(findChannelByType('builtin:ssh')?.config)
  const customRelayServer = () => {
    const server = findChannelByType('builtin:custom-relay')?.config?.server
    return typeof server === 'string' ? server : ''
  }

  const runtimeFor = (channelId) => channelRuntimes.get(channelId)

  const serverUrlForEntry = (entry) => {
    if (!entry) return DEFAULT_SERVER
    const runtime = runtimeFor(entry.id)
    const liveEndpoint = runtime?.rawEndpoints?.find(t => t?.driver === 'ws-link' && typeof t.dial?.url === 'string')?.dial?.url
    if (liveEndpoint) return liveEndpoint
    if (entry.type === 'builtin:official-relay') return DEFAULT_SERVER
    if (entry.type === 'builtin:custom-relay') return typeof entry.config?.server === 'string' ? entry.config.server : ''
    if (entry.type === 'builtin:tailscale') {
      const ts = normalizeLegacyTailscaleConfig(entry.config)
      if (ts.publicUrl) return ts.publicUrl
      const detected = probeSnapshot?.tailscale
      if (ts.useServe && detected?.dnsName) {
        return ts.servePort === 443
          ? `wss://${detected.dnsName}${LINK_PATH}`
          : `wss://${detected.dnsName}:${ts.servePort}${LINK_PATH}`
      }
      if (!ts.useServe && detected?.ip) {
        const port = runtime?.listening?.port ?? ts.localPort
        return port > 0 ? `ws://${detected.ip}:${port}${LINK_PATH}` : ''
      }
      return ''
    }
    if (entry.type === 'builtin:ssh') {
      const ssh = normalizeLegacySshConfig(entry.config)
      if (ssh.publicUrl) return ssh.publicUrl
      if (ssh.managed) {
        if (ssh.remoteBind === '0.0.0.0') {
          const host = extractSshHostname(ssh.target)
          return host ? `ws://${host}:${ssh.remotePort}${LINK_PATH}` : ''
        }
        return ''
      }
      const port = runtime?.listening?.port ?? ssh.localPort
      return port > 0 ? `ws://127.0.0.1:${port}${LINK_PATH}` : ''
    }
    return ''
  }

  const serverUrl = () => {
    const primary = primaryLegacyEntry()
    if (!primary) return DEFAULT_SERVER
    return serverUrlForEntry(primary)
  }

  const runProbe = async () => {
    if (probeInFlight !== null) return probeInFlight
    probeInFlight = (async () => {
      const [tailscale, ssh] = await Promise.all([
        (probeTailscaleFn ?? probeTailscale)(execFileFn ? { execFileFn } : undefined),
        (probeSshFn ?? probeSsh)(execFileFn ? { execFileFn } : undefined),
      ])
      const directLan = probeDirectLan(networkInterfacesFn ? { networkInterfacesFn } : undefined)
      probeSnapshot = { tailscale, ssh, directLan, checkedAt: Date.now() }
      return probeSnapshot
    })().finally(() => {
      probeInFlight = null
    })
    return probeInFlight
  }

  const identity = () => {
    const keys = data.identity
    try {
      if (keys && deviceIdFor(keys.publicKey) === keys.deviceId && typeof keys.privateKey === 'string' && typeof data.accessToken === 'string') return keys
    } catch { /* a broken key is made again */ }
    const fresh = generateKeyPair()
    data.identity = { deviceId: deviceIdFor(fresh.publicKey), ...fresh }
    data.accessToken = randomToken()
    data.devices = []
    registry = new DeviceRegistry([], (devices) => { data.devices = devices; write() })
    write()
    return data.identity
  }

  const publicIdentity = () => {
    const keys = identity()
    return { deviceId: keys.deviceId, publicKey: keys.publicKey, privateKey: '' }
  }

  // A phone may call every endpoint but these: pairing stays on the computer.
  // When the call carries `state` (the payload the phone would send `state`) and
  // it moved the team, the reply carries the new state too — one round trip
  // through the relay instead of waiting for the revision event and a read.
  const hasInvalidTargetShape = (endpoint, payload) => {
    if (payload === undefined || payload === null) return false
    if (!isPlainObject(payload)) return true
    for (const field of BROWSER_SCALAR_ID_FIELDS) {
      if (isNonNullNonString(payload[field])) return true
    }
    if (payload.file !== undefined && payload.file !== null) {
      if (!isPlainObject(payload.file)) return true
      if (isNonNullNonString(payload.file.sessionId) || isNonNullNonString(payload.file.ownerSessionId)) return true
    } else if (endpoint === 'file-text' && payload.file === null) {
      return true
    }
    if (payload.items !== undefined && payload.items !== null) {
      if (!Array.isArray(payload.items)) return true
      for (const item of payload.items) {
        if (typeof item === 'string') continue
        if (!isPlainObject(item)) return true
        for (const field of BROWSER_ITEM_ID_FIELDS) {
          if (isNonNullNonString(item[field])) return true
        }
      }
    }
    if (payload.ancestors !== undefined && payload.ancestors !== null) {
      if (!Array.isArray(payload.ancestors)) return true
      for (const hop of payload.ancestors) {
        if (typeof hop === 'string') continue
        if (!isPlainObject(hop)) return true
        if (isNonNullNonString(hop.sessionId) || isNonNullNonString(hop.parent)) return true
      }
    }
    return false
  }
  const payloadTargetsAgent = (payload) => {
    if (!isPlainObject(payload)) return false
    if (isAgentTarget(payload.sessionId)
      || isAgentTarget(payload.ownerSessionId)
      || isAgentTarget(payload.chatId)
      || isAgentTarget(payload.parent)
      || isAgentTarget(payload.botId)
      || isAgentTarget(payload.target)
      || isAgentTarget(payload.agentId)
      || isAgentTarget(payload.file?.sessionId)
      || isAgentTarget(payload.file?.ownerSessionId)) {
      return true
    }
    if (Array.isArray(payload.items)) {
      for (const item of payload.items) {
        if (typeof item === 'string') {
          if (isAgentTarget(item)) return true
        } else if (isPlainObject(item)
          && (isAgentTarget(item.botId)
            || isAgentTarget(item.sessionId)
            || isAgentTarget(item.ownerSessionId)
            || isAgentTarget(item.chatId)
            || isAgentTarget(item.agentId))) {
          return true
        }
      }
    }
    if (Array.isArray(payload.ancestors)) {
      for (const hop of payload.ancestors) {
        if (typeof hop === 'string' ? isAgentTarget(hop) : isAgentTarget(hop?.sessionId)) return true
      }
    }
    return false
  }
  const agentCardDenied = (endpoint, payload) => {
    if (endpoint === 'answer-question' || endpoint === 'dismiss-question') {
      const cardId = typeof payload?.questionId === 'string' && payload.questionId !== ''
        ? payload.questionId
        : (typeof payload?.id === 'string' ? payload.id : '')
      if (cardId !== '') {
        for (const [sid, card] of Object.entries(rt.state?.questions ?? {})) {
          if (card?.id === cardId && isBrowserDeniedSession(sid)) return true
        }
      }
    }
    if (endpoint === 'view-reply' || endpoint === 'dismiss-view') {
      const cardId = typeof payload?.viewId === 'string' && payload.viewId !== ''
        ? payload.viewId
        : (typeof payload?.id === 'string' ? payload.id : '')
      if (cardId !== '') {
        for (const [sid, card] of Object.entries(rt.state?.views ?? {})) {
          if (card?.id === cardId && isBrowserDeniedSession(sid)) return true
        }
      }
    }
    return false
  }
  const agentApprovalDenied = (endpoint, payload) => {
    if (endpoint !== 'approval-answer') return false
    const id = String(payload?.id ?? '')
    if (id === '') return false
    const entry = rt.approvalById?.(id) ?? rt.approvalsView?.()?.find(item => item.id === id)
    if (entry === undefined) return false
    return !isBrowserApprovalAllowed(entry, {
      allowBrowserAgents: allowBrowserAgents(),
      isAgent: isAgentSession,
      ...(hasTeamOwnershipIndex() ? { isAllowedTeamSession: isTeamSession, isKnownBot } : {}),
    })
  }
  const hasParentArg = payload => payload?.parent !== undefined && payload?.parent !== null && String(payload.parent).trim() !== ''
  const agentAccessError = (device, endpoint, payload) => {
    if (endpoint === 'approval-answer' && payload?.choice === 'always') {
      return { code: 'bot/refused', message: 'Always allow is available on the computer', details: {} }
    }
    if (endpoint === 'computer-app-answer' && payload?.answer === 'full') {
      return { code: 'bot/refused', message: 'Full access is available on the computer', details: {} }
    }
    if (endpoint === 'image' && hasParentArg(payload)) {
      return device.kind !== 'phone'
        ? BROWSER_DENIED
        : { code: 'bot/refused', message: 'Session logs are read on the computer', details: {} }
    }
    if (device.kind !== 'phone') {
      const agentsAllowed = allowBrowserAgents()
      if (hasInvalidTargetShape(endpoint, payload)
        || (!agentsAllowed && payloadTargetsAgent(payload))
        || agentApprovalDenied(endpoint, payload)
        || agentCardDenied(endpoint, payload)) {
        return BROWSER_DENIED
      }
      // Browsers may never target unadopted standalone DSH sessions; in plugin mode
      // they are also restricted from Classic DSH Agent sessions and Classic subagents.
      if (BROWSER_SESSION_ENDPOINTS.has(endpoint) && hasTeamOwnershipIndex()) {
        if (typeof payload?.sessionId === 'string' && payload.sessionId.trim() !== '') {
          const allowed = endpoint === 'send'
            ? isBrowserAllowedChatTarget(payload.sessionId)
            : isBrowserAllowedSession(payload.sessionId)
          if (!allowed) return BROWSER_DENIED
        }
        if (typeof payload?.ownerSessionId === 'string' && payload.ownerSessionId.trim() !== ''
          && !isBrowserAllowedSession(payload.ownerSessionId)) {
          return BROWSER_DENIED
        }
        if (endpoint === 'file-text'
          && typeof payload?.file?.sessionId === 'string'
          && payload.file.sessionId.trim() !== ''
          && !isBrowserAllowedSession(payload.file.sessionId)) {
          return BROWSER_DENIED
        }
        if (endpoint === 'file-text'
          && typeof payload?.file?.ownerSessionId === 'string'
          && payload.file.ownerSessionId.trim() !== ''
          && !isBrowserAllowedSession(payload.file.ownerSessionId)) {
          return BROWSER_DENIED
        }
      }
    }
    return undefined
  }
  const callBot = async (params, signal, deviceId, { binary, supportsBinary = false } = {}) => {
    const endpoint = String(params?.endpoint ?? '')
    const agentsAllowed = allowBrowserAgents()
    // Fail closed if the calling device is missing, unknown, or was revoked.
    let device = lookupDevice(deviceId)
    const remoteDenied = remoteAccessError(device, endpoint, { allowBrowserAgents: agentsAllowed })
    if (remoteDenied !== undefined) return { ok: false, error: remoteDenied }
    try {
      await rt.load?.()
    } catch (error) {
      return {
        ok: false,
        error: {
          code: loadErrorCode(error),
          message: error?.message ?? String(error),
          details: error?.details && typeof error.details === 'object' ? error.details : {},
        },
      }
    }
    // Re-check device membership after awaiting load() so a revocation during the
    // async yield cannot proceed with a stale device snapshot.
    device = lookupDevice(deviceId)
    const recheckDenied = remoteAccessError(device, endpoint, { allowBrowserAgents: allowBrowserAgents() })
    if (recheckDenied !== undefined) return { ok: false, error: recheckDenied }
    const agentDenied = agentAccessError(device, endpoint, params?.payload)
    if (agentDenied !== undefined) return { ok: false, error: agentDenied }
    const browser = device.kind !== 'phone'
    if (endpoint === 'push-register') {
      const payload = params?.payload ?? {}
      if (payload?.kind !== 'unifiedpush') {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push kind must be unifiedpush', details: {} } }
      }
      if (!isValidPushEndpoint(payload?.endpoint, { allowLoopbackHttp: rt.pushAllowLoopbackHttp === true })) {
        return { ok: false, error: { code: 'bot/invalid', message: 'Push endpoint must be a valid https:// URL', details: {} } }
      }
      registry.setPush(device.deviceId, { kind: 'unifiedpush', endpoint: payload.endpoint, updatedAt: Date.now() })
      pushRegistrations.set(device.deviceId, { version: ++pushVersionCounter, endpoint: payload.endpoint })
      reconcileFeed()
      // Notices queued before this registration may have been waiting on a delivery that
      // the old endpoint never finished; the new endpoint can carry them now.
      drainPushQueue(device.deviceId)
      return { ok: true, value: { registered: true, kind: 'unifiedpush' } }
    }
    if (endpoint === 'push-unregister') {
      registry.setPush(device.deviceId, undefined)
      pushRegistrations.delete(device.deviceId)
      clearPushQueue(device.deviceId)
      reconcileFeed()
      return { ok: true, value: { registered: false } }
    }
    const wanted = params?.state !== null && typeof params?.state === 'object' && !Array.isArray(params.state) ? params.state : undefined
    const before = rt.state.revision
    const browserAgentsAllowed = allowBrowserAgents()
    let answer = await serve(endpoint, params?.payload ?? null, signal, {
      deviceId: device.deviceId,
      ...(binary !== undefined ? { binary } : {}),
      supportsBinary,
      ...(browser ? { browser: true, allowBrowserAgents: browserAgentsAllowed } : {}),
    })
    // Re-evaluate browser agent access AFTER awaiting `serve(...)`: if access was revoked
    // mid-flight during a `usage` RPC, re-query with `allowBrowserAgents: false` so `usageView`
    // filters out agent sessions at the source (including 52-week `includeMeta` summaries even
    // when the queried rows window has zero agent rows); if re-query fails, force fail-closed
    // metadata recomputation in `sanitizeUsageForBrowser`.
    const browserAgentsStillAllowed = browser ? allowBrowserAgents() : false
    let forceUsageMetaRecompute = false
    if (browser && browserAgentsAllowed && !browserAgentsStillAllowed && endpoint === 'usage' && answer?.ok === true && isPlainObject(answer.value)) {
      const requery = await serve(endpoint, params?.payload ?? null, signal, {
        deviceId: device.deviceId,
        ...(binary !== undefined ? { binary } : {}),
        supportsBinary,
        browser: true,
        allowBrowserAgents: false,
      })
      if (requery?.ok === true && isPlainObject(requery.value)) {
        answer = requery
      } else {
        forceUsageMetaRecompute = true
      }
    }
    const result = STATE_VIEW_ENDPOINTS.has(endpoint) && answer?.ok === true && isPlainObject(answer.value)
      ? { ...answer, value: remoteState(answer.value, remoteStateOpts(browser)) }
      : endpoint === 'folders' && answer?.ok === true
        ? { ...answer, value: remoteFolders(answer.value) }
        : browser && endpoint === 'hello' && answer?.ok === true && isPlainObject(answer.value)
          ? { ...answer, value: sanitizeHelloForBrowser(answer.value) }
          : browser && !browserAgentsStillAllowed && endpoint === 'usage' && answer?.ok === true && isPlainObject(answer.value)
            ? { ...answer, value: sanitizeUsageForBrowser(answer.value, { forceRecomputeMeta: forceUsageMetaRecompute, agentsExcluded: !forceUsageMetaRecompute }) }
            : browser && endpoint === 'notices' && answer?.ok === true && isPlainObject(answer.value) && Array.isArray(answer.value.notices)
              ? {
                  ...answer,
                  value: {
                    ...answer.value,
                    notices: answer.value.notices.filter(entry => browserFeedPayload('notice', entry) !== undefined),
                  },
                }
              : answer
    const rawBytes = supportsBinary && result?.ok === true && result.value?.[RAW_BYTES] instanceof Uint8Array
      ? result.value[RAW_BYTES]
      : undefined
    const wrap = (payload) => (rawBytes !== undefined ? withBinary(payload, rawBytes) : payload)
    if (wanted === undefined || result?.ok !== true || rt.state.revision === before) return wrap(result)
    const state = await serve('state', wanted, signal, { deviceId: device.deviceId }).then(answer => (answer?.ok === true ? answer.value : undefined), () => undefined)
    return wrap(state === undefined ? result : { ...result, state: remoteState(state, remoteStateOpts(browser)) })
  }

  const MAX_RELAY_DIAG_DEDUP_KEYS = 16
  const RELAY_DIAG_SKIP_AUTH_CODES = new Set([
    'ACCOUNT_AUTH_REQUIRED',
    'ACCOUNT_AUTH_INVALID',
    'ACCOUNT_AUTH_EXPIRED',
  ])
  const escapeRegExp = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  const redactTruncatedCustomPrefix = (text, candidates) => {
    if (!text.includes('…') || candidates.length === 0) return text
    return text.replace(/([A-Za-z0-9_.:/\[\]%-]{4,})…/g, (match, token) => {
      const lower = token.toLowerCase()
      for (const candidate of candidates) {
        if (candidate.startsWith(lower)) return '[custom-relay]…'
      }
      return match
    })
  }
  const redactCustomRelayHost = (text, rawUrl) => {
    if (typeof text !== 'string' || text === '' || isOfficialRelayUrl(rawUrl)) return text
    try {
      const parsed = new URL(rawUrl)
      const rawHostBare = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      const hostBare = rawHostBare.replace(/\.+$/, '')
      if (hostBare === '') return text
      const isLoopback = hostBare === 'localhost' || hostBare === '127.0.0.1' || hostBare === '::1'
      const isIpv6 = hostBare.includes(':')
      const isMultiLabel = isIpv6 || hostBare.includes('.')

      const hostForms = new Set([parsed.hostname])
      if (rawHostBare !== parsed.hostname.toLowerCase()) hostForms.add(rawHostBare)
      if (hostBare !== parsed.hostname.toLowerCase()) hostForms.add(hostBare)
      const orderedHosts = [...hostForms].filter(Boolean).sort((a, b) => b.length - a.length)
      const hostAlt = orderedHosts.map(escapeRegExp).join('|')

      const encodedHostForms = new Set(orderedHosts)
      for (const hostForm of orderedHosts) {
        try {
          const encoded = encodeURIComponent(hostForm)
          if (encoded !== hostForm) encodedHostForms.add(encoded)
        } catch {}
      }
      const orderedEncodedHosts = [...encodedHostForms].filter(Boolean).sort((a, b) => b.length - a.length)
      const encodedHostAlt = orderedEncodedHosts.map(escapeRegExp).join('|')

      const rawPath = parsed.pathname.replace(/\/+$/, '')
      const defaultLinkPath = LINK_PATH.replace(/\/+$/, '')
      const customPaths = new Set()
      const addCustomPath = (candidate) => {
        const clean = typeof candidate === 'string' ? candidate.replace(/\/+$/, '') : ''
        if (clean === '' || clean === '/' || clean === defaultLinkPath || clean === '/v1' || clean === '/api') return
        customPaths.add(clean)
        try {
          const decoded = decodeURIComponent(clean)
          if (decoded !== clean && decoded !== '' && decoded !== '/' && decoded !== defaultLinkPath && decoded !== '/v1' && decoded !== '/api') {
            customPaths.add(decoded)
          }
        } catch {}
      }
      if (rawPath !== '' && rawPath !== defaultLinkPath) {
        addCustomPath(rawPath)
        if (rawPath.endsWith(defaultLinkPath)) {
          addCustomPath(rawPath.slice(0, -defaultLinkPath.length))
        }
      }
      const orderedPaths = [...customPaths].sort((a, b) => b.length - a.length)
      const encodedPaths = new Set()
      for (const pathCandidate of orderedPaths) {
        try {
          const encoded = encodeURIComponent(pathCandidate)
          if (encoded !== pathCandidate) encodedPaths.add(encoded)
        } catch {}
      }
      const orderedEncodedPaths = [...encodedPaths].sort((a, b) => b.length - a.length)
      const encodedDefaultLinkPath = encodeURIComponent(defaultLinkPath)

      const urlPathPart = '(?:\\/(?:[^\\s?#"\'`<>()[\\]{}.,;!?]|[.,;!?](?=[^\\s?#"\'`<>()[\\]{}]))*)'
      const urlEndBoundary = '(?=$|[\\s?#"\'`<>()[\\]{},;!?]|\\.(?=$|[\\s"\'`<>()[\\]{}]))'
      const encodedUrlPathChar = '(?:%(?!(?:3[BbCcEeFf]|2[023679Cc]|0[9AaDd]|5[Dd]|7[Dd]))[0-9A-Fa-f]{2}|[^\\s?#&"\'`<>()[\\]{}%.,;!?]|[.,;!?](?=[^\\s?#&"\'`<>()[\\]{}]))'
      const encodedUrlPathPart = `(?:(?:%2F|\\/)${encodedUrlPathChar}*)`
      const encodedUrlEndBoundary = '(?=$|[\\s?#&"\'`<>()[\\]{},;!?]|%(?:3[BbCcEeFf]|2[023679Cc]|0[9AaDd]|5[Dd]|7[Dd])|\\.(?=$|[\\s"\'`<>()[\\]{}]))'
      const pathEndBoundary = '(?=$|[/&\\s?#"\'`<>),;:}\\]]|\\.(?=$|[\\s"\'`<>),;:}\\]]))'
      const encodedPathEndBoundary = '(?=$|[/&\\s?#"\'`<>),;:}\\]]|%(?:2[023679CF]|3[ABCEF]|0[9AD]|5D|7D)|\\.(?=$|[\\s"\'`<>),;:}\\]]))'
      const encodedStandaloneLeft = '(?:(?<=^|[\\s"\'`([{:;,=\\]&?])|(?<=%[0-9A-Fa-f]{2}))'

      let out = text

      if (isLoopback) {
        if (orderedPaths.length === 0) return out
        // Loopback exempts the local host itself, but private custom path prefixes
        // (e.g. `ws://127.0.0.1:8787/private-org/v1/link`) must still be redacted.
        for (const pathCandidate of orderedPaths) {
          const hostPathRe = new RegExp(`((?:${hostAlt})(?::\\d{1,5})?)${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
          out = out.replace(hostPathRe, '$1/[custom-relay]')
        }
        for (const encodedPath of orderedEncodedPaths) {
          const encHostPathRe = new RegExp(`((?:${encodedHostAlt})(?:(?::|%3A)\\d{1,5})?)${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
          out = out.replace(encHostPathRe, '$1%2F[custom-relay]')
        }
        for (const pathCandidate of orderedPaths) {
          const pathRe = new RegExp(`(?<=^|[\\s"'\`([{:;,=\\]])${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
          out = out.replace(pathRe, '[custom-relay]')
        }
        for (const encodedPath of orderedEncodedPaths) {
          const encPathRe = new RegExp(`${encodedStandaloneLeft}${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
          out = out.replace(encPathRe, '[custom-relay]')
        }
        out = redactTruncatedCustomPrefix(out, [
          ...orderedPaths.map(p => p.toLowerCase()),
          ...orderedEncodedPaths.map(p => p.toLowerCase()),
        ])
        return out
      }

      // 1. Full custom relay URLs (`scheme://[userinfo@]host[:port][/path...]` and percent-encoded forms).
      const urlRe = new RegExp(
        `\\b(?:wss?|https?):\\/\\/(?:[^\\s/?#"\`<>']+@)?(?:${hostAlt})(?::\\d{1,5})?(?:${urlPathPart}|${urlEndBoundary})`,
        'gi',
      )
      out = out.replace(urlRe, '[custom-relay]')
      const encodedUrlLeft = '(?:(?<![A-Za-z0-9_])|(?<=%[0-9A-Fa-f]{2}))'
      const encodedUrlRe = new RegExp(
        `${encodedUrlLeft}(?:wss?|https?)%3A%2F%2F(?:(?:%(?!2[0237F]|3[CcEeFf]|0[9AD])[0-9A-Fa-f]{2}|[^\\s/?#&"\`<>'%@])*(?:@|%40))?(?:${encodedHostAlt})(?:(?::|%3A)\\d{1,5})?(?:${encodedUrlPathPart}|${encodedUrlEndBoundary})`,
        'gi',
      )
      out = out.replace(encodedUrlRe, '[custom-relay]')

      // 2. Explicit `host:port` (including unbracketed IPv6 `fd00::5:8443`, percent-encoded ports) and `host/path` forms.
      const hostLeft = isIpv6
        ? '(?:(?<![0-9A-Fa-f:])|(?<=%[0-9A-Fa-f]{2}))'
        : '(?:(?<![A-Za-z0-9_.-])|(?<=%[0-9A-Fa-f]{2}))'
      const bracketedHostLeft = '(?:(?<![A-Za-z0-9_.:-])|(?<=%[0-9A-Fa-f]{2}))'
      const hostPortTargets = new Set()
      if (parsed.port) {
        hostPortTargets.add(parsed.host)
        if (rawHostBare !== parsed.hostname.toLowerCase()) hostPortTargets.add(`${rawHostBare}:${parsed.port}`)
        if (hostBare !== parsed.hostname.toLowerCase()) hostPortTargets.add(`${hostBare}:${parsed.port}`)
      }
      for (const target of [...hostPortTargets].sort((a, b) => b.length - a.length)) {
        const left = target.startsWith('[') ? bracketedHostLeft : hostLeft
        const targetRe = new RegExp(`${left}${escapeRegExp(target)}${urlPathPart}?(?![0-9A-Za-z_])`, 'gi')
        out = out.replace(targetRe, '[custom-relay]')
      }
      const anyPortRe = new RegExp(`${hostLeft}(?:${encodedHostAlt})(?::|%3A)\\d{1,5}(?:${urlPathPart}|${encodedUrlPathPart})?(?![0-9A-Za-z_])`, 'gi')
      out = out.replace(anyPortRe, '[custom-relay]')

      const hostPathCandidates = orderedPaths.length > 0 ? [...orderedPaths, defaultLinkPath] : [defaultLinkPath]
      for (const pathCandidate of hostPathCandidates) {
        const hostPathRe = new RegExp(`${hostLeft}(?:${hostAlt})${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
        out = out.replace(hostPathRe, '[custom-relay]')
      }
      const encodedHostPathCandidates = orderedEncodedPaths.length > 0
        ? [...orderedEncodedPaths, encodedDefaultLinkPath]
        : [encodedDefaultLinkPath]
      for (const encodedPath of encodedHostPathCandidates) {
        const encHostPathRe = new RegExp(`${hostLeft}(?:${encodedHostAlt})${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
        out = out.replace(encHostPathRe, '[custom-relay]')
      }

      // 3. Standalone non-default custom path and prefix (literal and percent-encoded, e.g. `/private-org`, `%2Fprivate-org`).
      for (const pathCandidate of orderedPaths) {
        const pathRe = new RegExp(`(?<=^|[\\s"'\`([{:;,=\\]])${escapeRegExp(pathCandidate)}${pathEndBoundary}`, 'gi')
        out = out.replace(pathRe, '[custom-relay]')
      }
      for (const encodedPath of orderedEncodedPaths) {
        const encPathRe = new RegExp(`${encodedStandaloneLeft}${escapeRegExp(encodedPath)}${encodedPathEndBoundary}`, 'gi')
        out = out.replace(encPathRe, '[custom-relay]')
      }

      // 4. Bare hostname: boundary-aware anywhere for multi-label FQDNs/IPs;
      // for single-label hostnames (e.g. `server`), require an explicit DNS/network/host
      // marker so ordinary English prose like "The Server did not answer" stays intact.
      if (isMultiLabel) {
        const bareRight = isIpv6 ? '(?![0-9A-Fa-f:])' : '(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])'
        for (const hostForm of orderedEncodedHosts) {
          const left = hostForm.startsWith('[') ? bracketedHostLeft : hostLeft
          const right = hostForm.endsWith(']') || hostForm.toLowerCase().endsWith('%5d') ? '(?![0-9A-Za-z_:])' : bareRight
          out = out.replace(new RegExp(`${left}${escapeRegExp(hostForm)}${right}`, 'gi'), '[custom-relay]')
        }
      } else {
        const contextualRe = new RegExp(
          `(?<=\\b(?:ENOTFOUND|EAI_AGAIN|EAI_NONAME|EAI_NODATA|EAI_FAIL|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|host|hostname|servername|address)(?:[:=][ \\t]*|[ \\t]+|%20|%3A|%3D))(?:${hostAlt})(?![A-Za-z0-9_-]|\\.[A-Za-z0-9_-])`,
          'gi',
        )
        out = out.replace(contextualRe, '[custom-relay]')
      }

      // 5. Defense-in-depth for externally truncated strings ending in `…`.
      const fullCleanUrl = `${parsed.protocol}//${parsed.host}${parsed.pathname}`
      const prefixCandidates = [
        ...orderedPaths.map(p => p.toLowerCase()),
        ...orderedEncodedPaths.map(p => p.toLowerCase()),
        ...(isMultiLabel ? orderedEncodedHosts.map(h => h.toLowerCase()) : []),
        ...(isMultiLabel ? [...hostPortTargets].map(h => h.toLowerCase()) : []),
        fullCleanUrl.toLowerCase(),
        encodeURIComponent(fullCleanUrl).toLowerCase(),
      ]
      out = redactTruncatedCustomPrefix(out, prefixCandidates)
      if (!isMultiLabel && hostPortTargets.size > 0 && out.includes('…')) {
        const singleLabelHostPorts = [
          ...[...hostPortTargets].map(h => h.toLowerCase()),
          ...[...hostPortTargets].map(h => encodeURIComponent(h).toLowerCase()),
        ]
        out = out.replace(/([A-Za-z0-9_.-]+(?::|%3[Aa])[0-9]{0,5})…/g, (match, token) => {
          const lower = token.toLowerCase()
          for (const candidate of singleLabelHostPorts) {
            if (candidate.startsWith(lower)) return '[custom-relay]…'
          }
          return match
        })
      }

      return out
    } catch {
      const trimmed = typeof rawUrl === 'string' ? rawUrl.trim() : ''
      if (trimmed === '') return text
      const sanitizedRaw = trimmed.replace(/\b([a-z][a-z0-9+.-]{1,30}:\/\/)[^\s/?#"'`<>]+@/gi, '$1[hidden]@')
      let out = text
      for (const candidate of new Set([trimmed, sanitizedRaw])) {
        if (candidate.length < 4) continue
        out = out.replace(new RegExp(escapeRegExp(candidate), 'gi'), '[custom-relay]')
      }
      return out
    }
  }
  const relayTargetLabel = (rawUrl, fallbackUrl) => {
    const candidate = rawUrl || fallbackUrl || ''
    if (isOfficialRelayUrl(candidate)) return fallbackUrl || DEFAULT_SERVER
    try {
      const parsed = new URL(candidate)
      const hostBare = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase()
      if (hostBare === 'localhost' || hostBare === '127.0.0.1' || hostBare === '::1') {
        const rawPath = parsed.pathname.replace(/\/+$/, '')
        const defaultLinkPath = LINK_PATH.replace(/\/+$/, '')
        if (rawPath === '' || rawPath === '/' || rawPath === defaultLinkPath) {
          return `${parsed.protocol}//${parsed.host}${parsed.pathname}`
        }
        return `${parsed.protocol}//${parsed.host}/[custom-relay]`
      }
      return `custom relay (${parsed.protocol.replace(/:$/, '')})`
    } catch {
      return 'custom relay'
    }
  }
  const redactSecretText = (text) => {
    if (typeof text !== 'string' || text === '') return text
    return typeof rt.redactSecrets === 'function' ? rt.redactSecrets(text) : text
  }

  const recordRelayDiagnostic = (diagnostic, targetServer, dedupMap, cooldownMs = relayDiagCooldownMs) => {
    if (!diagnostic || typeof diagnostic !== 'object') return
    if (typeof diagnostic.code === 'string' && RELAY_DIAG_SKIP_AUTH_CODES.has(diagnostic.code)) return
    const now = Date.now()
    const key = JSON.stringify([
      diagnostic.kind ?? '',
      diagnostic.code ?? '',
      diagnostic.detail ?? '',
      diagnostic.closeCode ?? '',
      diagnostic.closeReason ?? '',
      diagnostic.wasClean ?? null,
      diagnostic.accepted ? 1 : 0,
      diagnostic.message ?? '',
    ])
    const prev = dedupMap.get(key)
    if (prev !== undefined && now - prev.at < cooldownMs) {
      prev.suppressed += 1
      return
    }
    const repeatSuffix = prev !== undefined && prev.suppressed > 0
      ? ` (repeated ${prev.suppressed + 1} times)`
      : ''
    dedupMap.delete(key)
    dedupMap.set(key, { at: now, suppressed: 0 })
    while (dedupMap.size > MAX_RELAY_DIAG_DEDUP_KEYS) {
      const oldest = dedupMap.keys().next().value
      if (oldest === undefined) break
      dedupMap.delete(oldest)
    }

    const stage = diagnostic.accepted ? 'connected' : 'handshake'
    const target = relayTargetLabel(targetServer, diagnostic.url)
    const message = redactSecretText(redactCustomRelayHost(diagnostic.message, targetServer))
    const detail = diagnostic.detail !== undefined
      ? redactSecretText(redactCustomRelayHost(diagnostic.detail, targetServer))
      : undefined
    const detailSuffix = detail && !message.toLowerCase().includes(detail.toLowerCase())
      ? ` (${detail})`
      : ''
    const meta = [target]
    if (diagnostic.closeCode !== undefined) meta.push(`code=${diagnostic.closeCode}`)
    if (diagnostic.wasClean !== undefined) meta.push(`clean=${diagnostic.wasClean}`)
    const action = diagnostic.kind === 'close' ? 'closed' : 'failed'
    const text = `relay ${stage} ${action} (${meta.join(', ')}): ${message}${detailSuffix}${repeatSuffix}`
    const rawCode = diagnostic.code
      ?? (diagnostic.closeCode !== undefined ? `WS_CLOSE_${diagnostic.closeCode}` : 'RELAY_CONNECT_FAILED')
    const code = redactSecretText(redactCustomRelayHost(rawCode, targetServer))
    const closeReason = diagnostic.closeReason !== undefined
      ? redactSecretText(redactCustomRelayHost(diagnostic.closeReason, targetServer))
      : undefined
    rt.noteFailure?.({
      level: 'warn',
      source: 'host',
      where: 'phone-relay',
      code,
      text,
      stage,
      ...(detail !== undefined && detail !== '' ? { detail } : {}),
      ...(diagnostic.closeCode !== undefined ? { closeCode: diagnostic.closeCode } : {}),
      ...(closeReason !== undefined ? { closeReason } : {}),
      ...(diagnostic.wasClean !== undefined ? { wasClean: diagnostic.wasClean } : {}),
    })
  }

  const secretStore = {
    loadSecrets: () => rt.loadSecrets?.(),
    secretStoreStatus: () => rt.secretStoreStatus?.(),
    secretValue: (name) => rt.secretValue?.(name),
    secretEndpoint: (ep, body) => rt.secretEndpoint?.(ep, body),
  }

  const readServeOwnedByPort = () => {
    const raw = data?.tailscaleServeOwned
    const map = {}
    if (raw === null || typeof raw !== 'object') return map
    const addEntry = (portKey, targets) => {
      const p = Number(portKey)
      if (!Number.isInteger(p) || p < 1 || p > 65535 || !Array.isArray(targets)) return
      const clean = [...new Set(targets.map(t => (typeof t === 'string' ? t.trim() : '')).filter(isOwnLoopbackTarget))]
      if (clean.length > 0) map[String(p)] = clean
    }
    if (raw.byPort !== null && typeof raw.byPort === 'object') {
      for (const [portKey, targets] of Object.entries(raw.byPort)) addEntry(portKey, targets)
    } else {
      addEntry(raw.servePort, raw.targets)
    }
    return map
  }

  const serveOwnedStore = {
    getPreviousTargets: (servePort) => readServeOwnedByPort()[String(servePort)] ?? [],
    persistForPort: (servePort, targets) => {
      try {
        const portKey = String(servePort)
        const nextMap = readServeOwnedByPort()
        const clean = Array.isArray(targets)
          ? [...new Set(targets.map(t => (typeof t === 'string' ? t.trim() : '')).filter(isOwnLoopbackTarget))]
          : []
        if (clean.length === 0) {
          if (!(portKey in nextMap) && data.tailscaleServeOwned === undefined) return
          delete nextMap[portKey]
          if (Object.keys(nextMap).length === 0) delete data.tailscaleServeOwned
          else data.tailscaleServeOwned = { byPort: nextMap }
          write()
        } else {
          nextMap[portKey] = clean
          data.tailscaleServeOwned = { byPort: nextMap }
          write()
        }
      } catch { /* best-effort: losing the record only costs crash recovery */ }
    },
  }

  const resolveCloudTokenForRelay = async (targetServer, opts) => {
    const view = rt.cloudAuthView?.()
    if (!view?.signedIn || !view.issuer) return undefined
    const expectedIssuer = await resolveRelayCloudIssuer(targetServer, {
      fetchFn: fetchFn ?? fetch,
      bypassCache: opts?.forceRefresh === true,
      cache: authInfoCache,
      sessionIssuer: view.issuer,
    })
    if (!expectedIssuer || expectedIssuer !== view.issuer) return undefined
    return rt.cloudAuthToken?.({ ...opts, issuer: expectedIssuer })
  }

  const ensureHub = () => {
    read()
    const keys = identity()
    if (hub !== null && hub.hostDeviceId === keys.deviceId && hub.hostPublicKey === keys.publicKey) {
      return hub
    }
    if (hub !== null) {
      hub.stopAll('CHANNEL_STOPPED')
      hub = null
    }
    const created = new HostLinkHub({
      identity: keys,
      name: hostname(),
      admits: (deviceId, key) => registry.admits(deviceId, key),
      authorize: (deviceId, key, hello) => registry.authorize(deviceId, key, hello),
      handle: (method, params, request) => method === 'bot'
        ? callBot(params, request.signal, request.deviceId, { binary: request.binary, supportsBinary: request.supportsBinary === true })
        : Promise.reject(Object.assign(new Error(`Unknown method ${method}`), { code: 'METHOD_NOT_FOUND' })),
      onReadyCount: (count) => {
        if (hub !== created) return
        const joined = count > readyCount
        readyCount = count
        if (count <= 0) clearStreamBuffers()
        reconcileFeed(joined)
        rt.notifyLive?.('phone')
      },
      onDeviceConnected: ({ replacedChannelId }) => {
        if (hub !== created) return
        if (replacedChannelId !== undefined) reconcileFeed(true)
        rt.notifyLive?.('phone')
      },
    })
    hub = created
    return created
  }

  // Least-privilege acceptor exposed to channel providers (never leaks privateKey or DeviceRegistry).
  const hubAcceptor = Object.freeze({
    get hostDeviceId() { return ensureHub().hostDeviceId },
    get hostPublicKey() { return ensureHub().hostPublicKey },
    acceptCarrierSession(carrier) { return ensureHub().acceptCarrierSession(carrier) },
  })

  const createLocalDirectListener = async ({ host = '127.0.0.1', port = 0, channelId, onStatus } = {}) => {
    read()
    const rawHost = String(host ?? '127.0.0.1').trim()
    const bareHost = rawHost.startsWith('[') && rawHost.endsWith(']') ? rawHost.slice(1, -1) : rawHost
    if (bareHost === '' || bareHost === '0.0.0.0' || bareHost === '::') {
      throw new Error('Direct listener must bind to a specific interface IP, never 0.0.0.0 or ::')
    }
    const normalizedPort = normalizePort(port, 0, { min: 1, max: 65535, allowZero: true })
    const effectiveChannelId = typeof channelId === 'string' && channelId.trim() !== ''
      ? channelId.trim()
      : `local-direct-${++listenerSeq}`
    ensureHub()
    if (typeof directListenerFactory === 'function') {
      return await directListenerFactory({
        host: bareHost,
        port: normalizedPort,
        hub: hubAcceptor,
        channelId: effectiveChannelId,
        onStatus,
      })
    }
    const direct = new DirectHostLink({
      host: bareHost,
      port: normalizedPort,
      identity: publicIdentity(),
      name: hostname(),
      hub: hubAcceptor,
      channelId: effectiveChannelId,
      ...(typeof onStatus === 'function' ? { onStatus } : {}),
    })
    direct.start()
    try {
      await direct.waitOnline(10_000)
    } catch (error) {
      await direct.stop().catch(() => {})
      throw error
    }
    return {
      host: direct.listeningHost ?? bareHost,
      port: direct.listeningPort ?? normalizedPort,
      stop: () => direct.stop(),
    }
  }

  // Register all 5 built-in HostChannelProviders on the same SPI used by plugins.
  const relayProviderDeps = {
    defaultServer: DEFAULT_SERVER,
    getHostIdentity: () => publicIdentity(),
    getAccessToken: () => {
      identity()
      return data.accessToken
    },
    getHostName: () => hostname(),
    fetchFn,
    createSocketFn,
    relayRetryMs,
    relayDiagCooldownMs,
    relayDiagStableOnlineMs,
    resolveCloudToken: resolveCloudTokenForRelay,
    onRelayDiagnostic: recordRelayDiagnostic,
    redactCustomRelayHost,
    redactSecrets: redactSecretText,
    clearAuthInfoCache: () => authInfoCache.clear(),
  }
  channelRegistry.registerProvider(createDirectLanProvider({
    ...(networkInterfacesFn ? { networkInterfacesFn } : {}),
    ...(directLanRefreshMs !== undefined ? { refreshMs: directLanRefreshMs } : {}),
  }), { builtin: true })
  channelRegistry.registerProvider(createTailscaleProvider({
    probeTailscaleFn,
    execFileFn,
    runProbe,
    getProbeSnapshot: () => probeSnapshot,
    serveOwnedStore,
  }), { builtin: true })
  channelRegistry.registerProvider(createSshProvider({
    probeSshFn,
    spawnFn,
    sshReadyGraceMs,
    fetchFn,
  }), { builtin: true })
  channelRegistry.registerProvider(createCustomRelayProvider(relayProviderDeps), { builtin: true })
  channelRegistry.registerProvider(createOfficialRelayProvider(relayProviderDeps), { builtin: true })

  const buildLinkChannelsSnapshot = ({ persistVersion = false } = {}) => {
    read()
    const channels = channelRegistry.projectAll(sortedChannels(), (id) => {
      const runtime = channelRuntimes.get(id)
      if (!runtime) return undefined
      return {
        rawEndpoints: runtime.rawEndpoints,
        status: runtime.status,
      }
    })
    const version = Math.max(data.channelSyncVersion || 1, liveSyncVersion)
    if (persistVersion && version > (data.channelSyncVersion || 0)) {
      data.channelSyncVersion = version
      try { write() } catch {}
    }
    return {
      version,
      channels,
    }
  }

  const broadcastLinkChannelsIfChanged = () => {
    if (data === undefined) return
    const channels = channelRegistry.projectAll(sortedChannels(), (id) => {
      const runtime = channelRuntimes.get(id)
      if (!runtime) return undefined
      return {
        rawEndpoints: runtime.rawEndpoints,
        status: runtime.status,
      }
    })
    const key = JSON.stringify(channels)
    if (key === lastBroadcastChannelsKey) return
    lastBroadcastChannelsKey = key
    liveSyncVersion = Math.max(liveSyncVersion + 1, data.channelSyncVersion || 1)
    if (hub === null || readyCount <= 0) return
    if (liveSyncVersion > (data.channelSyncVersion || 0)) {
      data.channelSyncVersion = liveSyncVersion
      try { write() } catch {}
    }
    const snapshot = { version: liveSyncVersion, channels }
    hub.emit('link-channels', undefined, (deviceId) => (
      lookupDevice(deviceId)?.kind === 'phone' ? snapshot : undefined
    ))
  }

  const ensureChannelRuntime = (id, type) => {
    let runtime = channelRuntimes.get(id)
    if (runtime === undefined) {
      runtime = {
        id,
        type,
        configKey: null,
        generation: 0,
        instance: null,
        unsubChange: null,
        disposers: [],
        abortController: null,
        stopTail: Promise.resolve(),
        activeStop: null,
        retryTimer: null,
        retryDelayMs: channelRetryBaseMs,
        retrying: false,
        status: 'off',
        error: undefined,
        errorCode: undefined,
        authError: undefined,
        diagnostic: undefined,
        listening: undefined,
        rawEndpoints: [],
      }
      channelRuntimes.set(id, runtime)
    } else {
      runtime.type = type
    }
    return runtime
  }

  const clearChannelRetry = (runtime) => {
    if (runtime.retryTimer !== null) {
      clearTimeout(runtime.retryTimer)
      runtime.retryTimer = null
    }
  }

  const scheduleChannelRetry = (runtime, myGen) => {
    // Do not cancel an already-armed retry timer (e.g., from periodic phoneView()/state polls).
    if (runtime.retryTimer !== null) return
    const wait = runtime.retryDelayMs
    runtime.retryDelayMs = Math.min(runtime.retryDelayMs * 2, channelRetryMaxMs)
    runtime.retryTimer = setTimeout(() => {
      runtime.retryTimer = null
      if (disposed || runtime.generation !== myGen || !data?.on) return
      runtime.retrying = true
      runtime.configKey = null
      reconcile()
    }, wait)
    runtime.retryTimer.unref?.()
  }

  const redactDiagnosticValue = (value, depth = 0) => {
    if (depth > 4) return value
    if (typeof value === 'string') return redactSecretText(value)
    if (Array.isArray(value)) return value.map(item => redactDiagnosticValue(item, depth + 1))
    if (value && typeof value === 'object') {
      const out = {}
      for (const [k, v] of Object.entries(value)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
        out[k] = redactDiagnosticValue(v, depth + 1)
      }
      return out
    }
    return value
  }

  const assertLoopbackListenerHost = (rawHost) => {
    const trimmed = String(rawHost ?? '127.0.0.1').trim()
    const bareHost = trimmed.startsWith('[') && trimmed.endsWith(']') ? trimmed.slice(1, -1) : trimmed
    if (bareHost !== '127.0.0.1' && bareHost !== '::1') {
      throw new Error('Plugin local direct listener must bind to a loopback address (127.0.0.1 or ::1)')
    }
    return bareHost
  }

  const wrapListenerWithMemoizedStop = (listener, activeListeners = null) => {
    let stopPromise = null
    const stop = () => {
      if (stopPromise === null) {
        activeListeners?.delete(stop)
        stopPromise = Promise.resolve().then(() => listener.stop())
      }
      return stopPromise
    }
    activeListeners?.add(stop)
    return { host: listener.host, port: listener.port, stop }
  }

  const syncRuntimeFromInstance = (runtime, instance, myGen) => {
    if (runtime.generation !== myGen || runtime.instance !== instance) return
    let nextStatus
    try {
      nextStatus = instance.status?.() ?? { state: 'off' }
    } catch (error) {
      nextStatus = { state: 'error', error: error?.message ?? String(error) }
    }
    const rawState = typeof nextStatus.state === 'string' ? nextStatus.state : 'off'
    runtime.status = rawState
    runtime.error = typeof nextStatus.error === 'string' ? redactSecretText(nextStatus.error) : undefined
    runtime.errorCode = typeof nextStatus.errorCode === 'string' ? nextStatus.errorCode : undefined
    runtime.authError = typeof nextStatus.authError === 'string' ? redactSecretText(nextStatus.authError) : undefined
    runtime.diagnostic = nextStatus.diagnostic && typeof nextStatus.diagnostic === 'object'
      ? redactDiagnosticValue(nextStatus.diagnostic)
      : undefined
    runtime.listening = nextStatus.listening && typeof nextStatus.listening === 'object'
      ? { host: nextStatus.listening.host, port: nextStatus.listening.port }
      : undefined
    try {
      const targets = instance.endpoints?.()
      runtime.rawEndpoints = Array.isArray(targets) ? targets : []
    } catch {
      runtime.rawEndpoints = []
    }
    if (rawState === 'online') {
      runtime.retryDelayMs = channelRetryBaseMs
      clearChannelRetry(runtime)
    } else if ((rawState === 'offline' || rawState === 'error') && nextStatus.retryable === true && runtime.retryTimer === null) {
      scheduleChannelRetry(runtime, myGen)
    }
  }

  const stopChannelRuntime = (id, { resetRetry = true, dropTunnels = true, nextStatus = 'off', nextError = undefined } = {}) => {
    const runtime = channelRuntimes.get(id)
    if (runtime === undefined) return Promise.resolve()
    runtime.generation += 1
    runtime.retrying = false
    clearChannelRetry(runtime)
    if (resetRetry) runtime.retryDelayMs = channelRetryBaseMs
    const prevAbort = runtime.abortController
    const prevInstance = runtime.instance
    const prevUnsub = runtime.unsubChange
    const prevDisposers = runtime.disposers.splice(0)
    runtime.abortController = null
    runtime.instance = null
    runtime.unsubChange = null
    runtime.configKey = null
    runtime.status = nextStatus
    runtime.error = nextError
    runtime.errorCode = undefined
    runtime.authError = undefined
    runtime.diagnostic = undefined
    runtime.listening = undefined
    runtime.rawEndpoints = []
    try { prevUnsub?.() } catch {}
    try { prevAbort?.abort() } catch {}
    // Drop active tunnels immediately so disabling/killing/uninstalling a channel plugin
    // does not leave live sessions open while async instance teardown settles.
    if (dropTunnels) hub?.dropChannelTunnels(id, 'CHANNEL_STOPPED')
    const next = runtime.stopTail.then(async () => {
      try { await prevInstance?.stop?.() } catch {}
      for (const fn of prevDisposers.reverse()) {
        try { await fn() } catch {}
      }
      if (dropTunnels) hub?.dropChannelTunnels(id, 'CHANNEL_STOPPED')
    }).then(() => undefined, () => undefined)
    runtime.stopTail = next
    runtime.activeStop = next
    void next.finally(() => {
      if (runtime.activeStop === next) runtime.activeStop = null
    })
    return next
  }

  const stopAll = ({ resetRetry = true } = {}) => {
    const myStopGen = ++stopAllGen
    const stops = []
    for (const id of Array.from(channelRuntimes.keys())) {
      stops.push(stopChannelRuntime(id, { resetRetry, dropTunnels: true }))
    }
    readyCount = 0
    pushAbort.abort()
    pushAbort = new AbortController()
    pushQueues.clear()
    feedUntap?.()
    feedUntap = null
    clearStreamBuffers()
    // Drop live tunnels immediately on stopAll entry so active sessions do not linger during async stop.
    hub?.stopAll('CHANNEL_STOPPED')
    const settleStops = Promise.allSettled(stops)
    const bounded = Promise.race([
      settleStops,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, STOP_ALL_TIMEOUT_MS)
        timer.unref?.()
      }),
    ]).then(() => {
      // Sweep any straggler tunnels only if phone access was not re-enabled while tearing down.
      if (myStopGen === stopAllGen) {
        hub?.stopAll('CHANNEL_STOPPED')
      }
      rt.bumpLive?.('phone')
    })
    rt.bumpLive?.('phone')
    return bounded
  }

  const channelConfigKey = (entry, provider) => {
    const secretFields = declaredSecretFieldKeys(provider)
    const secretInfo = inspectChannelSecretsSync(secretStore, entry.id, secretFields)
    return JSON.stringify([entry.type, entry.config, secretInfo.digest])
  }

  const startChannelRuntime = (entry, provider, myKey) => {
    const runtime = ensureChannelRuntime(entry.id, entry.type)
    const myGen = ++runtime.generation
    clearChannelRetry(runtime)
    runtime.configKey = myKey
    const abortController = new AbortController()
    runtime.abortController = abortController
    const secretFields = declaredSecretFieldKeys(provider)
    const hasSecrets = secretFields.length > 0

    let validatedConfig
    try {
      validatedConfig = provider.validateConfig(entry.config ?? {})
    } catch (error) {
      runtime.status = 'error'
      runtime.error = redactSecretText(error?.message ?? String(error))
      runtime.rawEndpoints = []
      rt.notifyLive?.('phone')
      broadcastLinkChannelsIfChanged()
      return
    }

    const isBuiltinProvider = channelRegistry.isBuiltin(entry.type)

    const createContext = () => {
      const activeListeners = new Set()
      runtime.disposers.push(async () => {
        const stops = [...activeListeners]
        activeListeners.clear()
        await Promise.allSettled(stops.map(fn => fn()))
      })
      return {
        channelId: entry.id,
        hub: hubAcceptor,
        async createLocalDirectListener(opts = {}) {
          const bindHost = isBuiltinProvider
            ? opts?.host
            : assertLoopbackListenerHost(opts?.host)
          const listener = await createLocalDirectListener({
            host: bindHost,
            port: opts?.port,
            channelId: entry.id,
            ...(typeof opts?.onStatus === 'function' ? { onStatus: opts.onStatus } : {}),
          })
          return wrapListenerWithMemoizedStop(listener, activeListeners)
        },
        getSecret: (fieldKey) => readChannelSecret(secretStore, entry.id, fieldKey),
        sanitizeChildEnv: (declaredEnv) => sanitizePluginEnv(process.env, declaredEnv),
        pluginDataDir: () => join(rt.home, 'channel-data', entry.id),
        onDispose: (fn) => {
          if (typeof fn === 'function') runtime.disposers.push(fn)
        },
        log: {
          info: (msg, ...args) => rt.ctx?.logger?.info?.(msg, ...args),
          warn: (msg, ...args) => rt.warn?.(msg, ...args),
        },
      }
    }

    const launchInstance = () => {
      if (disposed || runtime.generation !== myGen || abortController.signal.aborted) return
      let instance
      try {
        instance = provider.create(createContext(), validatedConfig)
      } catch (error) {
        const leakedDisposers = runtime.disposers.splice(0)
        if (leakedDisposers.length > 0) {
          const cleanup = runtime.stopTail.then(async () => {
            for (const fn of leakedDisposers.reverse()) {
              try { await fn() } catch {}
            }
          }).then(() => undefined, () => undefined)
          runtime.stopTail = cleanup
          runtime.activeStop = cleanup
          void cleanup.finally(() => {
            if (runtime.activeStop === cleanup) runtime.activeStop = null
          })
        }
        runtime.status = 'error'
        runtime.error = redactSecretText(error?.message ?? String(error))
        runtime.rawEndpoints = []
        scheduleChannelRetry(runtime, myGen)
        rt.notifyLive?.('phone')
        broadcastLinkChannelsIfChanged()
        return
      }
      runtime.instance = instance
      runtime.unsubChange = instance.onChange?.(() => {
        if (disposed || runtime.generation !== myGen || runtime.instance !== instance) return
        syncRuntimeFromInstance(runtime, instance, myGen)
        rt.notifyLive?.('phone')
        broadcastLinkChannelsIfChanged()
      }) ?? null

      runtime.status = 'connecting'
      runtime.error = undefined
      runtime.errorCode = undefined
      runtime.authError = undefined
      runtime.diagnostic = undefined

      const startResult = Promise.resolve().then(() => instance.start(abortController.signal))
      // Pull any synchronous state updates made inside start() (e.g., HostLink starting synchronously).
      syncRuntimeFromInstance(runtime, instance, myGen)
      reconcileFeed()

      void startResult
        .then(() => {
          if (disposed || runtime.generation !== myGen || runtime.instance !== instance) return
          syncRuntimeFromInstance(runtime, instance, myGen)
          reconcileFeed()
          rt.notifyLive?.('phone')
          broadcastLinkChannelsIfChanged()
        })
        .catch((error) => {
          if (disposed || runtime.generation !== myGen || runtime.instance !== instance) return
          const prevUnsub = runtime.unsubChange
          const prevDisposers = runtime.disposers.splice(0)
          runtime.unsubChange = null
          runtime.instance = null
          try { prevUnsub?.() } catch {}
          runtime.status = 'error'
          runtime.error = redactSecretText(error?.message ?? String(error))
          runtime.errorCode = undefined
          runtime.authError = undefined
          runtime.diagnostic = undefined
          runtime.listening = undefined
          runtime.rawEndpoints = []
          // Serialize failed-start teardown (stop + onDispose) onto stopTail/activeStop so
          // subsequent retries or config updates never overlap cleanup or leak disposers.
          const cleanup = runtime.stopTail.then(async () => {
            try { await instance.stop?.() } catch {}
            for (const fn of prevDisposers.reverse()) {
              try { await fn() } catch {}
            }
            hub?.dropChannelTunnels(entry.id, 'CHANNEL_STOPPED')
          }).then(() => undefined, () => undefined)
          runtime.stopTail = cleanup
          runtime.activeStop = cleanup
          void cleanup.finally(() => {
            if (runtime.activeStop === cleanup) runtime.activeStop = null
          })
          scheduleChannelRetry(runtime, myGen)
          rt.notifyLive?.('phone')
          broadcastLinkChannelsIfChanged()
        })
    }

    if (hasSecrets) {
      runtime.status = 'connecting'
      runtime.error = undefined
      const secretJob = runtime.stopTail.then(async () => {
        if (disposed || runtime.generation !== myGen || abortController.signal.aborted) return
        try {
          await rt.loadSecrets?.()
          if (disposed || runtime.generation !== myGen || abortController.signal.aborted) return
          // Refresh configKey with the loaded secret digest so the next reconcile()/phoneView()
          // does not observe a pre-load -> post-load mismatch and restart a healthy channel.
          runtime.configKey = channelConfigKey(entry, provider)
          if (rt.secretStoreStatus?.()?.locked === true) {
            runtime.status = 'vault-locked'
            runtime.error = 'Unlock Secrets vault to start this channel'
            runtime.rawEndpoints = []
            rt.notifyLive?.('phone')
            broadcastLinkChannelsIfChanged()
            return
          }
          launchInstance()
        } catch (error) {
          if (disposed || runtime.generation !== myGen || abortController.signal.aborted) return
          runtime.status = 'error'
          runtime.error = redactSecretText(error?.message ?? String(error))
          runtime.errorCode = undefined
          runtime.authError = undefined
          runtime.diagnostic = undefined
          runtime.listening = undefined
          runtime.rawEndpoints = []
          scheduleChannelRetry(runtime, myGen)
          rt.notifyLive?.('phone')
          broadcastLinkChannelsIfChanged()
        }
      })
      runtime.stopTail = secretJob.then(() => undefined, () => undefined)
      return
    }

    const pendingStop = runtime.activeStop
    if (pendingStop === null) {
      launchInstance()
      return
    }
    runtime.status = 'connecting'
    const chained = pendingStop.then(() => {
      if (disposed || runtime.generation !== myGen || abortController.signal.aborted) return
      launchInstance()
    })
    runtime.stopTail = chained.then(() => undefined, () => undefined)
  }

  const reconcile = () => {
    read()
    const enabled = enabledChannels()
    const hasRelayOnlyNeed = enabled.length > 0
      && enabled.every(entry => entry.type === 'builtin:official-relay' || entry.type === 'builtin:custom-relay')
    const nextBlocked = !data.on ? undefined
      : rt.readOnly() !== undefined ? 'Another dsh has this Bot team open, so phones connect to that one'
        : hasRelayOnlyNeed && typeof WebSocket !== 'function' && !createSocketFn ? 'This dsh runs on a Node without WebSocket'
          : undefined
    if (nextBlocked !== blocked) {
      blocked = nextBlocked
      rt.bumpLive?.('phone')
    }
    const want = data.on === true && serve !== null && blocked === undefined
    if (!want) {
      if (channelRuntimes.size > 0 || readyCount > 0) {
        let hadActive = false
        for (const runtime of channelRuntimes.values()) {
          if (runtime.instance !== null || runtime.configKey !== null || runtime.status !== 'off') {
            hadActive = true
            break
          }
        }
        if (hadActive) {
          void stopAll()
          broadcastLinkChannelsIfChanged()
        }
      }
      return
    }

    // Invalidate any earlier in-flight stopAll() post-teardown hub sweep now that phone access is active.
    stopAllGen += 1
    ensureHub()
    const configuredIds = new Set(data.channels.map(entry => entry.id))
    // Stop runtimes whose entries were removed from phone.json.
    for (const id of Array.from(channelRuntimes.keys())) {
      if (!configuredIds.has(id) && !removingChannelIds.has(id)) {
        void stopChannelRuntime(id)
        channelRuntimes.delete(id)
      }
    }

    for (const entry of sortedChannels()) {
      if (removingChannelIds.has(entry.id)) continue
      const runtime = channelRuntimes.get(entry.id)
      if (!entry.enabled) {
        if (runtime && (runtime.instance !== null || runtime.configKey !== null || runtime.status !== 'off')) {
          void stopChannelRuntime(entry.id, { nextStatus: 'off' })
        }
        continue
      }
      const provider = channelRegistry.getProvider(entry.type)
      if (provider === undefined) {
        if (runtime && (runtime.instance !== null || runtime.configKey !== null)) {
          void stopChannelRuntime(entry.id, { nextStatus: 'unavailable', nextError: 'Channel provider is unavailable' })
        } else {
          const r = ensureChannelRuntime(entry.id, entry.type)
          r.status = 'unavailable'
          r.error = 'Channel provider is unavailable'
          r.rawEndpoints = []
        }
        continue
      }

      const nextKey = channelConfigKey(entry, provider)
      if (runtime !== undefined && runtime.configKey === nextKey && runtime.status !== 'unavailable') {
        continue
      }
      const isScheduledRetry = runtime?.retrying === true
      if (runtime !== undefined) runtime.retrying = false
      if (runtime !== undefined && (runtime.instance !== null || runtime.configKey !== null)) {
        void stopChannelRuntime(entry.id, { resetRetry: !isScheduledRetry })
      }
      startChannelRuntime(entry, provider, nextKey)
    }
    reconcileFeed()
    broadcastLinkChannelsIfChanged()
  }

  rt.phoneOnCloudAuthChanged = () => {
    authInfoCache.clear()
    if (!data?.on || blocked !== undefined) return
    for (const entry of enabledChannels()) {
      const provider = channelRegistry.getProvider(entry.type)
      const runtime = channelRuntimes.get(entry.id)
      if (!provider || !runtime?.instance) continue
      if (provider.usesCloudAuth === true) {
        runtime.instance.reconnectNow?.()
        continue
      }
      // Custom relays only reconnect on cloud auth changes if this channel actually uses
      // cloud auth (active binding/authError, or verified issuer match on sign-in) so
      // non-cloud relays, direct-lan, Tailscale, SSH, and third-party plugins stay untouched.
      if (entry.type === 'builtin:custom-relay') {
        if (runtime.instance.hasActiveCloudAuthBinding?.() === true) {
          runtime.instance.reconnectNow?.()
          continue
        }
        const targetServer = runtime.instance.targetServer?.()
        const view = rt.cloudAuthView?.()
        if (targetServer && view?.signedIn && view.issuer && canSendCloudTokenToRelay(targetServer)) {
          const myGen = runtime.generation
          void resolveRelayCloudIssuer(targetServer, {
            fetchFn: fetchFn ?? fetch,
            bypassCache: true,
            cache: authInfoCache,
            sessionIssuer: view.issuer,
          }).then((expectedIssuer) => {
            if (disposed || runtime.generation !== myGen) return
            if (expectedIssuer && expectedIssuer === view.issuer) {
              runtime.instance?.reconnectNow?.()
            }
          }).catch(() => {})
        }
      }
    }
  }

  const aggregatedStatus = () => {
    if (!data.on || blocked !== undefined) return 'off'
    const enabled = enabledChannels()
    if (enabled.length === 0) return 'off'
    let sawConnecting = false
    let sawOffline = false
    for (const entry of enabled) {
      const st = channelRuntimes.get(entry.id)?.status ?? 'off'
      if (st === 'online') return 'online'
      if (st === 'connecting') sawConnecting = true
      else if (st === 'offline' || st === 'error' || st === 'vault-locked' || st === 'unavailable') sawOffline = true
    }
    if (sawConnecting) return 'connecting'
    if (sawOffline) return 'offline'
    return 'off'
  }

  rt.sweepPhonePairing = () => {
    reconcile()
    if (pairing !== null && !registry.pairingOpen()) {
      pairing = null
      rt.bumpLive?.('phone')
    }
  }

  rt.phoneView = () => {
    reconcile()
    if (pairing !== null && !registry.pairingOpen()) pairing = null
    const ordered = sortedChannels()
    const enabled = ordered.filter(entry => entry.enabled === true)
    const mode = effectiveMode()
    const ts = tailscaleConfig()
    const ssh = sshConfig()
    const connected = new Set(hub?.connectedDevices() ?? [])
    const connectedByChannel = hub?.connectedDeviceChannels() ?? new Map()

    // Pull fresh status from live instances before rendering view.
    for (const entry of ordered) {
      const runtime = channelRuntimes.get(entry.id)
      if (runtime?.instance) {
        syncRuntimeFromInstance(runtime, runtime.instance, runtime.generation)
      }
    }

    const primary = primaryLegacyEntry()
    const primaryRuntime = primary ? channelRuntimes.get(primary.id) : undefined
    const status = aggregatedStatus()

    const authRuntime = enabled
      .map(entry => channelRuntimes.get(entry.id))
      .find(runtime => runtime?.authError !== undefined)
    const authError = blocked === undefined ? authRuntime?.authError : undefined
    const authRequired = authError === 'ACCOUNT_AUTH_REQUIRED' || authError === 'ACCOUNT_AUTH_INVALID'

    const activeListeningRuntime = enabled
      .map(entry => channelRuntimes.get(entry.id))
      .find(runtime => runtime?.listening !== undefined)

    const errorRuntime = status === 'online'
      ? undefined
      : (primaryRuntime?.error !== undefined ? primaryRuntime : enabled.map(entry => channelRuntimes.get(entry.id)).find(r => r?.error !== undefined))

    const reason = blocked ?? errorRuntime?.error
    const linkErrorVisible = blocked === undefined
    const diagRuntime = primaryRuntime?.diagnostic !== undefined
      ? primaryRuntime
      : enabled.map(entry => channelRuntimes.get(entry.id)).find(r => r?.diagnostic !== undefined)
    const rawDiag = linkErrorVisible ? diagRuntime?.diagnostic : undefined
    const diagnostic = rawDiag ? {
      kind: rawDiag.kind,
      accepted: rawDiag.accepted,
      at: rawDiag.at,
      ...(rawDiag.code !== undefined ? { code: rawDiag.code } : {}),
      ...(rawDiag.detail !== undefined ? { detail: rawDiag.detail } : {}),
      ...(rawDiag.closeCode !== undefined ? { closeCode: rawDiag.closeCode } : {}),
      ...(rawDiag.closeReason !== undefined ? { closeReason: rawDiag.closeReason } : {}),
      ...(rawDiag.wasClean !== undefined ? { wasClean: rawDiag.wasClean } : {}),
    } : undefined

    const errorCodeRuntime = primaryRuntime?.errorCode !== undefined
      ? primaryRuntime
      : enabled.map(entry => channelRuntimes.get(entry.id)).find(r => r?.errorCode !== undefined)

    const sshRuntime = findChannelByType('builtin:ssh') ? channelRuntimes.get(findChannelByType('builtin:ssh').id) : undefined
    const effectivePort = sshRuntime?.listening?.port || (ssh.localPort > 0 ? ssh.localPort : DEFAULT_DIRECT_PORT)

    const webSupported = enabled.some(entry => channelRegistry.getProvider(entry.type)?.supportsWebRemote === true)

    const channelsView = ordered.map((entry, idx) => {
      const provider = channelRegistry.getProvider(entry.type)
      const runtime = channelRuntimes.get(entry.id)
      const secretFields = [...new Set([...declaredSecretFieldKeys(provider), ...(entry.secretFields ?? [])])]
      const secretInspection = secretFields.length > 0
        ? inspectChannelSecretsSync(secretStore, entry.id, secretFields)
        : null
      const channelStatus = !data.on || blocked !== undefined
        ? 'off'
        : !entry.enabled
          ? 'off'
          : provider === undefined
            ? 'unavailable'
            : (runtime?.status ?? 'off')
      const projectedEndpoints = provider !== undefined
        ? channelRegistry.projectEndpoints(
            { ...entry, priority: Number.isFinite(entry.priority) ? entry.priority : (idx + 1) * 10 },
            runtime?.rawEndpoints ?? [],
            channelStatus === 'online',
          )
        : []
      return {
        id: entry.id,
        type: entry.type,
        ...(entry.pluginId ? { pluginId: entry.pluginId } : {}),
        label: entry.label,
        enabled: entry.enabled === true,
        priority: entry.priority,
        config: { ...entry.config },
        ...(secretInspection !== null ? { secretStatus: secretInspection.statuses } : {}),
        status: channelStatus,
        ...(runtime?.error !== undefined && channelStatus !== 'off' ? { error: runtime.error } : {}),
        ...(runtime?.errorCode !== undefined && channelStatus !== 'off' ? { errorCode: runtime.errorCode } : {}),
        ...(runtime?.authError !== undefined && channelStatus !== 'off' ? { authError: runtime.authError } : {}),
        ...(runtime?.listening !== undefined ? { listening: { ...runtime.listening } } : {}),
        endpoints: projectedEndpoints,
        supportsWebRemote: provider?.supportsWebRemote === true,
        usesCloudAuth: provider?.usesCloudAuth === true,
      }
    })

    return {
      mode,
      server: serverUrl(),
      customServer: customRelayServer(),
      on: data.on === true,
      status,
      webSupported,
      ...(activeListeningRuntime?.listening !== undefined
        ? { listening: { ...activeListeningRuntime.listening } }
        : {}),
      tailscale: ts,
      ssh: {
        ...ssh,
        commands: buildSshCommands({
          localPort: effectivePort,
          remoteBind: ssh.remoteBind,
          remotePort: ssh.remotePort,
          target: ssh.target,
          sshPort: ssh.sshPort,
          identityFile: ssh.identityFile,
          hostLabel: hostname(),
        }),
      },
      channels: channelsView,
      availableProviders: channelRegistry.listProviders().map(provider => describeProvider(provider, {
        builtin: channelRegistry.isBuiltin(provider.type),
        pluginId: channelRegistry.pluginIdOf(provider.type),
      })),
      ...(probeSnapshot !== null ? { probe: probeSnapshot } : {}),
      ...(authRequired ? { authRequired: true } : {}),
      ...(authError ? { authError } : {}),
      ...(linkErrorVisible && errorCodeRuntime?.errorCode ? { errorCode: errorCodeRuntime.errorCode } : {}),
      ...(reason === undefined ? {} : { error: reason }),
      ...(diagnostic === undefined ? {} : { diagnostic }),
      phones: [
        ...registry.list().map(({ deviceId, name, pairedAt, kind, push }) => ({
          id: deviceId,
          name,
          pairedAt,
          kind,
          connected: connected.has(deviceId),
          ...(connectedByChannel.has(deviceId) ? { channelId: connectedByChannel.get(deviceId) } : {}),
          ...(push !== undefined ? { push: { kind: push.kind } } : {}),
        })),
        ...[...unpersistedRevocations.entries()]
          .filter(([deviceId]) => !registry.list().some(entry => entry.deviceId === deviceId))
          .map(([deviceId, snapshot]) => ({
            id: deviceId,
            name: snapshot?.name ?? '',
            pairedAt: snapshot?.pairedAt ?? 0,
            kind: snapshot?.kind ?? 'phone',
            connected: false,
            revoking: true,
          })),
      ],
      pairing,
    }
  }

  const upsertLegacyChannel = (type, patchConfig) => {
    const defaults = LEGACY_MODE_DEFAULTS[type]
    const provider = channelRegistry.getProvider(type)
    let entry = findChannelByType(type)
    if (entry === undefined) {
      entry = {
        id: defaults.id,
        type,
        label: defaults.label,
        enabled: false,
        priority: defaults.priority,
        config: provider ? provider.validateConfig(patchConfig ?? {}) : (patchConfig ? { ...patchConfig } : {}),
      }
      data.channels.push(entry)
      data.channels.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      return entry
    }
    if (patchConfig !== undefined) {
      entry.config = provider ? provider.validateConfig(patchConfig) : { ...patchConfig }
    }
    return entry
  }

  const generateChannelId = (type) => {
    const base = String(type)
      .replace(/^(?:builtin|plugin):/, '')
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, '-')
      .replace(/^[^a-z0-9]+/, '')
      .slice(0, 48) || 'channel'
    if (!findChannelById(base) && CHANNEL_ID_RE.test(base)) return base
    for (let i = 2; i < 1000; i += 1) {
      const candidate = `${base.slice(0, 56)}-${i}`
      if (!findChannelById(candidate) && CHANNEL_ID_RE.test(candidate)) return candidate
    }
    return `ch-${randomBytes(4).toString('hex')}`
  }

  const extractAndValidateChannelPayload = (provider, rawConfig, rawSecrets, existingConfig = {}) => {
    const secretFields = declaredSecretFieldKeys(provider)
    const secretFieldSet = new Set(secretFields)
    const nonSecret = { ...(isPlainObject(existingConfig) ? existingConfig : {}) }
    const secretUpdates = new Map()

    if (isPlainObject(rawConfig)) {
      for (const [k, v] of Object.entries(rawConfig)) {
        if (secretFieldSet.has(k)) {
          secretUpdates.set(k, v)
        } else {
          nonSecret[k] = v
        }
      }
    }
    if (isPlainObject(rawSecrets)) {
      for (const [k, v] of Object.entries(rawSecrets)) {
        if (secretFieldSet.has(k)) secretUpdates.set(k, v)
      }
    }

    let validated
    try {
      validated = provider.validateConfig(nonSecret)
    } catch (error) {
      throw invalid(error?.message ?? String(error))
    }
    const cleanConfig = isPlainObject(validated) ? { ...validated } : {}
    // Defense-in-depth: never let any declared secret field land in phone.json plaintext.
    for (const secretKey of secretFields) delete cleanConfig[secretKey]
    return { cleanConfig, secretFields, secretUpdates }
  }

  let channelMutationTail = Promise.resolve()
  const serializeChannelMutation = (fn) => {
    const run = channelMutationTail.then(fn, fn)
    channelMutationTail = run.then(() => undefined, () => undefined)
    return run
  }

  const applyChannelSecretUpdates = async (channelId, label, secretUpdates, writtenFields = null) => {
    for (const [fieldKey, rawVal] of secretUpdates.entries()) {
      if (rawVal === null || rawVal === '') {
        await deleteChannelSecrets(secretStore, channelId, [fieldKey])
      } else if (typeof rawVal === 'string') {
        await writeChannelSecret(secretStore, channelId, fieldKey, rawVal, { label })
        writtenFields?.push(fieldKey)
      }
    }
  }

  const restoreChannelSecrets = async (channelId, label, prevSecretValues) => {
    for (const [fieldKey, prevVal] of prevSecretValues.entries()) {
      if (typeof prevVal === 'string' && prevVal.length > 0) {
        await writeChannelSecret(secretStore, channelId, fieldKey, prevVal, { label })
      } else {
        await deleteChannelSecrets(secretStore, channelId, [fieldKey])
      }
    }
  }

  rt.phoneEndpoint = async (endpoint, body = {}) => {
    read()
    switch (endpoint) {
      case 'link-channels': {
        reconcile()
        return buildLinkChannelsSnapshot({ persistVersion: true })
      }
      case 'phone-set': {
        await serializeChannelMutation(async () => {
          read()
          const beforeUrl = serverUrl()
          const beforeMode = effectiveMode()
          let targetMode
          let channelsChanged = false

          if (body.mode !== undefined) {
            const nextMode = String(body.mode)
            if (!PHONE_MODES.has(nextMode)) throw invalid('Unknown phone connection mode')
            targetMode = nextMode
          }
          if (body.server !== undefined) {
            let normalized
            try { normalized = normalizeWsServerUrl(body.server) } catch (error) { throw invalid(error.message) }
            upsertLegacyChannel('builtin:custom-relay', { server: normalized === DEFAULT_SERVER ? '' : normalized })
            channelsChanged = true
            if (body.mode === undefined) {
              targetMode = normalized === '' || normalized === DEFAULT_SERVER ? 'official' : 'custom-relay'
            }
          }
          if (body.tailscale !== undefined && body.tailscale !== null && typeof body.tailscale === 'object') {
            const prev = tailscaleConfig()
            const patch = body.tailscale
            const nextUseServe = patch.useServe !== undefined ? patch.useServe === true : prev.useServe
            let publicUrl = prev.publicUrl
            if (patch.publicUrl !== undefined) {
              try { publicUrl = normalizeWsServerUrl(patch.publicUrl) } catch (error) { throw invalid(error.message) }
            }
            let servePort = prev.servePort
            let localPort = prev.localPort
            if (patch.localPort === undefined && prev.useServe === true && nextUseServe === false && localPort === 0) {
              localPort = DEFAULT_DIRECT_PORT
            }
            try {
              if (patch.servePort !== undefined) servePort = normalizePort(patch.servePort, DEFAULT_TAILSCALE_SERVE_PORT, { min: 1, max: 65535 })
              if (patch.localPort !== undefined) localPort = normalizePort(patch.localPort, nextUseServe ? 0 : DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
            } catch (error) { throw invalid(error.message) }
            upsertLegacyChannel('builtin:tailscale', {
              useServe: nextUseServe,
              servePort,
              localPort,
              publicUrl,
            })
            channelsChanged = true
          }
          if (body.ssh !== undefined && body.ssh !== null && typeof body.ssh === 'object') {
            const prev = sshConfig()
            const patch = body.ssh
            const nextManaged = patch.managed !== undefined ? patch.managed === true : prev.managed
            let target = prev.target
            let identityFile = prev.identityFile
            let publicUrl = prev.publicUrl
            let sshPort = prev.sshPort
            let remotePort = prev.remotePort
            let localPort = prev.localPort
            if (patch.localPort === undefined && prev.managed === true && nextManaged === false && localPort === 0) {
              localPort = DEFAULT_DIRECT_PORT
            }
            try {
              if (patch.target !== undefined) target = validateSshTarget(patch.target)
              if (patch.identityFile !== undefined) identityFile = validateIdentityFile(patch.identityFile)
              if (patch.publicUrl !== undefined) publicUrl = normalizeWsServerUrl(patch.publicUrl)
              if (patch.sshPort !== undefined) sshPort = normalizePort(patch.sshPort, DEFAULT_SSH_PORT, { min: 1, max: 65535 })
              if (patch.remotePort !== undefined) remotePort = normalizePort(patch.remotePort, DEFAULT_SSH_REMOTE_PORT, { min: 1024, max: 65535 })
              if (patch.localPort !== undefined) localPort = normalizePort(patch.localPort, nextManaged ? 0 : DEFAULT_DIRECT_PORT, { min: 1024, max: 65535, allowZero: true })
            } catch (error) { throw invalid(error.message) }
            upsertLegacyChannel('builtin:ssh', {
              managed: nextManaged,
              target,
              sshPort,
              identityFile,
              remoteBind: patch.remoteBind !== undefined ? (patch.remoteBind === '0.0.0.0' ? '0.0.0.0' : '127.0.0.1') : prev.remoteBind,
              remotePort,
              localPort,
              publicUrl,
            })
            channelsChanged = true
          }
          if (targetMode !== undefined) {
            const targetType = LEGACY_MODE_TO_TYPE[targetMode]
            const targetEntry = upsertLegacyChannel(targetType)
            for (const entry of data.channels) {
              if (LEGACY_MODE_TYPES.has(entry.type)) {
                entry.enabled = entry.id === targetEntry.id
              }
            }
            channelsChanged = true
          }
          if (body.on !== undefined) data.on = body.on === true
          if (channelsChanged) {
            data.channelSyncVersion = Math.max((data.channelSyncVersion || 1) + 1, liveSyncVersion + 1)
          }
          if (beforeUrl !== serverUrl() || beforeMode !== effectiveMode()) {
            pairing = null
            registry?.closePairing()
          }
          identity()
          write()
        })
        break
      }
      case 'phone-channel-add': {
        const requestedAddId = body.id !== undefined ? String(body.id).trim() : ''
        if (requestedAddId !== '' && removingChannelIds.has(requestedAddId)) {
          throw invalid('Channel removal is already in progress')
        }
        await serializeChannelMutation(async () => {
          read()
          const type = typeof body.type === 'string' ? body.type.trim() : ''
          const provider = channelRegistry.getProvider(type)
          if (provider === undefined) throw invalid('Unknown channel provider type')
          if (provider.multiInstance !== true && data.channels.some(entry => entry.type === type)) {
            throw invalid(`A ${provider.name} channel is already configured`)
          }
          if (data.channels.length >= MAX_HOST_CHANNELS) {
            throw invalid(`At most ${MAX_HOST_CHANNELS} channels can be configured`)
          }
          const id = body.id !== undefined ? String(body.id).trim() : generateChannelId(type)
          if (!CHANNEL_ID_RE.test(id)) throw invalid('Invalid channel id')
          if (removingChannelIds.has(id)) throw invalid('Channel removal is already in progress')
          if (findChannelById(id) !== undefined) throw invalid(`Channel "${id}" already exists`)
          const rawLabel = body.label !== undefined ? String(body.label).trim() : provider.name
          if (rawLabel === '' || rawLabel.length > CHANNEL_LABEL_MAX || hasControlChar(rawLabel)) {
            throw invalid('Invalid channel label')
          }
          const { cleanConfig, secretFields, secretUpdates } = extractAndValidateChannelPayload(
            provider,
            body.config,
            body.secrets,
            {},
          )
          const maxPriority = data.channels.reduce((acc, item) => Math.max(acc, item.priority ?? 0), 0)
          const priority = Number.isInteger(body.priority)
            ? body.priority
            : (Number.isInteger(provider.defaultPriority) ? provider.defaultPriority : maxPriority + 10)
          const effectivePluginId = typeof body.pluginId === 'string' && body.pluginId.trim() !== ''
            ? body.pluginId.trim()
            : (channelRegistry.pluginIdOf(type) ?? '')
          const entry = {
            id,
            type,
            ...(effectivePluginId !== '' ? { pluginId: effectivePluginId } : {}),
            label: rawLabel,
            enabled: body.enabled !== false,
            priority,
            config: cleanConfig,
            ...(secretFields.length > 0 ? { secretFields } : {}),
          }
          const writtenSecretFields = []
          if (secretUpdates.size > 0) {
            await rt.loadSecrets?.()
            if (rt.secretStoreStatus?.()?.locked === true) {
              throw invalid('Unlock Secrets vault before adding a channel with secrets')
            }
            if (removingChannelIds.has(id)) throw invalid('Channel removal is already in progress')
            if (findChannelById(id) !== undefined) throw invalid(`Channel "${id}" already exists`)
            if (provider.multiInstance !== true && data.channels.some(item => item.type === type)) {
              throw invalid(`A ${provider.name} channel is already configured`)
            }
            if (data.channels.length >= MAX_HOST_CHANNELS) {
              throw invalid(`At most ${MAX_HOST_CHANNELS} channels can be configured`)
            }
            suppressSecretReconcile += 1
            try {
              await applyChannelSecretUpdates(id, rawLabel, secretUpdates, writtenSecretFields)
            } catch (error) {
              if (writtenSecretFields.length > 0) {
                await deleteChannelSecrets(secretStore, id, writtenSecretFields).catch(() => {})
              }
              throw error
            } finally {
              suppressSecretReconcile -= 1
            }
          }
          const prevChannels = data.channels.map(item => ({
            ...item,
            config: { ...item.config },
            ...(Array.isArray(item.secretFields) ? { secretFields: [...item.secretFields] } : {}),
          }))
          const prevSyncVersion = data.channelSyncVersion
          data.channels.push(entry)
          data.channels.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
          data.channelSyncVersion = Math.max((data.channelSyncVersion || 1) + 1, liveSyncVersion + 1)
          try {
            identity()
            write()
          } catch (error) {
            data.channels = prevChannels
            data.channelSyncVersion = prevSyncVersion
            if (writtenSecretFields.length > 0) {
              suppressSecretReconcile += 1
              try {
                await deleteChannelSecrets(secretStore, id, writtenSecretFields).catch(() => {})
              } finally {
                suppressSecretReconcile -= 1
              }
            }
            throw error
          }
        })
        break
      }
      case 'phone-channel-update': {
        const requestedUpdateId = typeof body.id === 'string' ? body.id.trim() : ''
        if (removingChannelIds.has(requestedUpdateId)) {
          throw invalid('Channel removal is already in progress')
        }
        await serializeChannelMutation(async () => {
          read()
          const id = requestedUpdateId
          if (removingChannelIds.has(id)) throw invalid('Channel removal is already in progress')
          const entry = findChannelById(id)
          if (entry === undefined) throw invalid('Unknown channel')
          const provider = channelRegistry.getProvider(entry.type)
          const beforeUrl = serverUrl()
          let nextLabel = entry.label
          if (body.label !== undefined) {
            nextLabel = String(body.label).trim()
            if (nextLabel === '' || nextLabel.length > CHANNEL_LABEL_MAX || hasControlChar(nextLabel)) {
              throw invalid('Invalid channel label')
            }
          }
          const nextEnabled = body.enabled !== undefined ? body.enabled === true : entry.enabled
          const nextPriority = Number.isInteger(body.priority) ? body.priority : entry.priority
          let validatedPayload = null
          if (body.config !== undefined || body.secrets !== undefined) {
            if (provider === undefined) throw invalid('Channel provider is unavailable')
            let configPatch = body.config
            if (isPlainObject(configPatch) && configPatch.localPort === undefined && entry.config?.localPort === 0) {
              if (entry.type === 'builtin:tailscale' && entry.config?.useServe !== false && configPatch.useServe === false) {
                configPatch = { ...configPatch, localPort: DEFAULT_DIRECT_PORT }
              } else if (entry.type === 'builtin:ssh' && entry.config?.managed === true && configPatch.managed === false) {
                configPatch = { ...configPatch, localPort: DEFAULT_DIRECT_PORT }
              }
            }
            validatedPayload = extractAndValidateChannelPayload(
              provider,
              configPatch,
              body.secrets,
              entry.config,
            )
          }
          const hasSecretUpdates = validatedPayload !== null && validatedPayload.secretUpdates.size > 0
          const prevSecretValues = new Map()
          const prevSecretLabel = entry.label
          if (hasSecretUpdates) {
            await rt.loadSecrets?.()
            if (rt.secretStoreStatus?.()?.locked === true) {
              throw invalid('Unlock Secrets vault before updating channel secrets')
            }
            if (removingChannelIds.has(id) || findChannelById(id) === undefined) {
              throw invalid('Channel was removed during update')
            }
            for (const fieldKey of validatedPayload.secretUpdates.keys()) {
              const vaultKey = channelSecretKey(id, fieldKey)
              prevSecretValues.set(fieldKey, secretStore.secretValue(vaultKey))
            }
          }
          suppressSecretReconcile += 1
          try {
            if (hasSecretUpdates) {
              try {
                await applyChannelSecretUpdates(id, nextLabel, validatedPayload.secretUpdates)
              } catch (error) {
                await restoreChannelSecrets(id, prevSecretLabel, prevSecretValues).catch(() => {})
                throw error
              }
            }
            const liveEntry = removingChannelIds.has(id) ? undefined : findChannelById(id)
            if (liveEntry === undefined) {
              if (hasSecretUpdates && !removingChannelIds.has(id) && findChannelById(id) === undefined) {
                await deleteChannelSecrets(secretStore, id, [...validatedPayload.secretUpdates.keys()]).catch(() => {})
              }
              throw invalid('Channel was removed during update')
            }
            const prevChannels = data.channels.map(item => ({
              ...item,
              config: { ...item.config },
              ...(Array.isArray(item.secretFields) ? { secretFields: [...item.secretFields] } : {}),
            }))
            const prevSyncVersion = data.channelSyncVersion
            liveEntry.label = nextLabel
            liveEntry.enabled = nextEnabled
            liveEntry.priority = nextPriority
            if (validatedPayload !== null) {
              liveEntry.config = validatedPayload.cleanConfig
              const mergedSecretFields = [...new Set([...(liveEntry.secretFields ?? []), ...validatedPayload.secretFields])]
              if (mergedSecretFields.length > 0) liveEntry.secretFields = mergedSecretFields
            }
            data.channels.sort((a, b) => a.priority - b.priority || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
            data.channelSyncVersion = Math.max((data.channelSyncVersion || 1) + 1, liveSyncVersion + 1)
            try {
              identity()
              write()
            } catch (error) {
              data.channels = prevChannels
              data.channelSyncVersion = prevSyncVersion
              if (hasSecretUpdates) {
                await restoreChannelSecrets(id, prevSecretLabel, prevSecretValues).catch(() => {})
              }
              throw error
            }
          } finally {
            suppressSecretReconcile -= 1
          }
          if (beforeUrl !== serverUrl()) {
            pairing = null
            registry?.closePairing()
          }
        })
        break
      }
      case 'phone-channel-remove': {
        const requestedRemoveId = typeof body.id === 'string' ? body.id.trim() : ''
        if (removingChannelIds.has(requestedRemoveId)) {
          throw invalid('Channel removal is already in progress')
        }
        await serializeChannelMutation(async () => {
          read()
          const id = requestedRemoveId
          if (removingChannelIds.has(id)) throw invalid('Channel removal is already in progress')
          const entry = findChannelById(id)
          if (entry === undefined) throw invalid('Unknown channel')
          const provider = channelRegistry.getProvider(entry.type)
          const exactSecretFields = [...new Set([
            ...declaredSecretFieldKeys(provider),
            ...(Array.isArray(entry.secretFields) ? entry.secretFields : []),
          ])]
          const prevSecretValues = new Map()
          const prevSecretLabel = entry.label
          if (exactSecretFields.length > 0) {
            await rt.loadSecrets?.()
            if (rt.secretStoreStatus?.()?.locked === true) {
              throw invalid('Unlock Secrets vault before removing a channel with stored secrets')
            }
            for (const fieldKey of exactSecretFields) {
              const vaultKey = channelSecretKey(id, fieldKey)
              prevSecretValues.set(fieldKey, secretStore.secretValue(vaultKey))
            }
          }
          removingChannelIds.add(id)
          suppressSecretReconcile += 1
          let rollbackNeedsReconcile = false
          try {
            await stopChannelRuntime(id)
            const idx = data.channels.findIndex(item => item.id === id)
            if (idx < 0) throw invalid('Unknown channel')
            const prevChannels = data.channels.map(item => ({
              ...item,
              config: { ...item.config },
              ...(Array.isArray(item.secretFields) ? { secretFields: [...item.secretFields] } : {}),
            }))
            const prevSyncVersion = data.channelSyncVersion
            data.channels.splice(idx, 1)
            data.channelSyncVersion = Math.max((data.channelSyncVersion || 1) + 1, liveSyncVersion + 1)
            // Persist phone.json BEFORE deleting Vault secrets so a disk write failure (ENOSPC/EACCES)
            // never destroys stored secrets for a channel that remains configured on disk.
            try {
              write()
            } catch (error) {
              data.channels = prevChannels
              data.channelSyncVersion = prevSyncVersion
              rollbackNeedsReconcile = true
              throw error
            }
            channelRuntimes.delete(id)
            if (exactSecretFields.length > 0) {
              try {
                await deleteChannelSecrets(secretStore, id, exactSecretFields)
              } catch (error) {
                // Restore any secrets that were deleted before the failure, then roll back phone.json.
                await restoreChannelSecrets(id, prevSecretLabel, prevSecretValues).catch(() => {})
                data.channels = prevChannels
                data.channelSyncVersion = prevSyncVersion
                rollbackNeedsReconcile = true
                try {
                  write()
                } catch (rollbackWriteErr) {
                  throw Object.assign(
                    new Error(`Failed to remove channel secrets (${error?.message ?? String(error)}); rollback write also failed (${rollbackWriteErr?.message ?? String(rollbackWriteErr)})`),
                    { cause: error },
                  )
                }
                throw error
              }
            }
            pairing = null
            registry?.closePairing()
          } finally {
            suppressSecretReconcile -= 1
            removingChannelIds.delete(id)
            if (rollbackNeedsReconcile) reconcile()
          }
        })
        break
      }
      case 'phone-channel-reorder': {
        await serializeChannelMutation(async () => {
          read()
          const ids = body.ids
          if (!Array.isArray(ids) || ids.length === 0) throw invalid('Channel order must be a non-empty list of ids')
          const seen = new Set()
          const reordered = []
          for (const rawId of ids) {
            const id = typeof rawId === 'string' ? rawId.trim() : ''
            if (id === '' || seen.has(id)) throw invalid('Duplicate or invalid channel id in reorder list')
            const entry = findChannelById(id)
            if (entry === undefined) throw invalid(`Unknown channel "${id}"`)
            seen.add(id)
            reordered.push(entry)
          }
          for (const entry of sortedChannels()) {
            if (!seen.has(entry.id)) reordered.push(entry)
          }
          const prevChannels = data.channels.map(item => ({
            ...item,
            config: { ...item.config },
            ...(Array.isArray(item.secretFields) ? { secretFields: [...item.secretFields] } : {}),
          }))
          const prevSyncVersion = data.channelSyncVersion
          reordered.forEach((entry, idx) => { entry.priority = (idx + 1) * 10 })
          data.channels = reordered
          data.channelSyncVersion = Math.max((data.channelSyncVersion || 1) + 1, liveSyncVersion + 1)
          try {
            write()
          } catch (error) {
            data.channels = prevChannels
            data.channelSyncVersion = prevSyncVersion
            throw error
          }
        })
        break
      }
      case 'phone-channel-test': {
        const id = typeof body.id === 'string' ? body.id.trim() : ''
        if (id !== '') {
          const entry = findChannelById(id)
          if (entry === undefined) throw invalid('Unknown channel')
          const provider = channelRegistry.getProvider(entry.type)
          if (provider === undefined) return { ok: false, error: 'Channel provider is unavailable' }
          const runtime = channelRuntimes.get(id)
          const hasDraftConfig = isPlainObject(body.config)
          if (!hasDraftConfig && typeof runtime?.instance?.test === 'function') {
            return await runtime.instance.test()
          }
          const isBuiltinProvider = channelRegistry.isBuiltin(entry.type)
          const tempDisposers = []
          const activeListeners = new Set()
          tempDisposers.push(async () => {
            const stops = [...activeListeners]
            activeListeners.clear()
            await Promise.allSettled(stops.map(fn => fn()))
          })
          const tempCtx = {
            channelId: entry.id,
            hub: hubAcceptor,
            async createLocalDirectListener(opts = {}) {
              const bindHost = isBuiltinProvider
                ? opts?.host
                : assertLoopbackListenerHost(opts?.host)
              const listener = await createLocalDirectListener({
                host: bindHost,
                port: opts?.port,
                channelId: entry.id,
                ...(typeof opts?.onStatus === 'function' ? { onStatus: opts.onStatus } : {}),
              })
              return wrapListenerWithMemoizedStop(listener, activeListeners)
            },
            getSecret: (fieldKey) => readChannelSecret(secretStore, entry.id, fieldKey),
            sanitizeChildEnv: (declaredEnv) => sanitizePluginEnv(process.env, declaredEnv),
            pluginDataDir: () => join(rt.home, 'channel-data', entry.id),
            onDispose: (fn) => { if (typeof fn === 'function') tempDisposers.push(fn) },
            log: { info: () => {}, warn: () => {} },
          }
          let validated
          if (hasDraftConfig) {
            validated = extractAndValidateChannelPayload(provider, body.config, undefined, entry.config ?? {}).cleanConfig
          } else {
            validated = provider.validateConfig(entry.config ?? {})
          }
          let tempInstance = null
          try {
            tempInstance = provider.create(tempCtx, validated)
            if (typeof tempInstance.test === 'function') return await tempInstance.test()
            if (typeof provider.probe === 'function') {
              const probed = await provider.probe()
              return { ok: probed?.available === true, message: probed?.detail, ...(probed?.meta ? { meta: probed.meta } : {}) }
            }
            return { ok: runtime?.status === 'online', status: runtime?.status ?? 'off', ...(runtime?.error ? { error: runtime.error } : {}) }
          } finally {
            try { await tempInstance?.stop?.() } catch {}
            for (const fn of tempDisposers.reverse()) {
              try { await fn() } catch {}
            }
          }
        }
        const type = typeof body.type === 'string' ? body.type.trim() : ''
        const provider = channelRegistry.getProvider(type)
        if (provider === undefined) throw invalid('Unknown channel provider type')
        if (typeof provider.probe === 'function') {
          const probed = await provider.probe()
          return { ok: probed?.available === true, message: probed?.detail, ...(probed?.meta ? { meta: probed.meta } : {}) }
        }
        return { ok: true }
      }
      case 'phone-probe': {
        await runProbe()
        if (data.on && blocked === undefined) {
          for (const entry of enabledChannels()) {
            const runtime = channelRuntimes.get(entry.id)
            if (runtime && (runtime.status === 'offline' || runtime.status === 'error')
              && (entry.type === 'builtin:tailscale' || entry.type === 'builtin:ssh' || entry.type === 'builtin:direct-lan')) {
              void stopChannelRuntime(entry.id)
            }
          }
        }
        rt.bumpLive?.('phone')
        break
      }
      case 'phone-test': {
        const target = body.server !== undefined ? String(body.server) : (customRelayServer() || DEFAULT_SERVER)
        return await testRelayServer(target, { fetchFn: fetchFn ?? fetch })
      }
      case 'phone-pair': {
        reconcile()
        const status = aggregatedStatus()
        if (!data.on || blocked !== undefined || status !== 'online') {
          const primary = primaryLegacyEntry()
          const primaryRuntime = primary ? channelRuntimes.get(primary.id) : undefined
          const errRuntime = primaryRuntime?.error !== undefined
            ? primaryRuntime
            : enabledChannels().map(e => channelRuntimes.get(e.id)).find(r => r?.error !== undefined)
          throw invalid(blocked ?? errRuntime?.error ?? 'Turn on phone access first')
        }
        const snapshot = buildLinkChannelsSnapshot()
        const onlineDescriptors = snapshot.channels.filter(ch => ch.hostOnline === true)
        const onlineWs = onlineDescriptors.filter(ch => ch.driver === 'ws-link' && typeof ch.dial?.url === 'string' && ch.dial.url !== '')
        if (onlineWs.length === 0) {
          const sshEntry = enabledChannels().find(entry => entry.type === 'builtin:ssh')
          if (sshEntry) {
            const ssh = normalizeLegacySshConfig(sshEntry.config)
            if (ssh.managed && ssh.remoteBind === '127.0.0.1' && !ssh.publicUrl) {
              throw invalid('Enter a wss:// Public address (e.g. behind Nginx or Caddy) before pairing')
            }
          }
          if (onlineDescriptors.length > 0) {
            const { code, expiresAt } = registry.openPairing()
            const v2Channels = onlineDescriptors.slice(0, 6).map(({ id, type, label, driver, scope, dial, priority }) => ({
              id, type, label, driver, scope, dial, priority,
            }))
            pairing = {
              uri: pairingUri({
                server: '',
                channels: v2Channels,
                hostDeviceId: data.identity.deviceId,
                hostKey: data.identity.publicKey,
                code,
                name: hostname(),
              }),
              expiresAt,
            }
            rt.bumpLive?.('phone')
            break
          }
          throw invalid('No remote address is ready yet')
        }

        // Choose the most broadly reachable online `ws-link` as `server` — preferring
        // `builtin:official-relay` and other public WAN relays over Tailnet-only `*.ts.net`
        // Serve URLs so off-Tailnet phones and legacy clients ignoring `alt` always pair
        // cleanly without losing `official-relay` to the 2-alt / 420-char QR budget.
        const primaryPhoneCh = onlineWs.find(ch => ch.type === 'builtin:official-relay')
          ?? onlineWs.find(ch => ch.scope === 'wan' && ch.type !== 'builtin:tailscale')
          ?? onlineWs.find(ch => ch.scope === 'wan')
          ?? onlineWs[0]
        const altUrls = []
        for (const ch of onlineWs) {
          if (ch.dial.url === primaryPhoneCh.dial.url || altUrls.includes(ch.dial.url)) continue
          altUrls.push(ch.dial.url)
        }
        const webChannel = onlineWs.find(ch => ch.capabilities?.webRemote === true)
        const { code, browserCode, expiresAt } = registry.openPairing()
        const baseOffer = {
          hostDeviceId: data.identity.deviceId,
          hostKey: data.identity.publicKey,
          name: hostname(),
        }
        pairing = {
          uri: pairingUri({
            ...baseOffer,
            server: primaryPhoneCh.dial.url,
            ...(altUrls.length > 0 ? { alt: altUrls } : {}),
            code,
          }),
          // Browser pairing stays single-origin, strictly free of `alt`, and emitted ONLY when
          // an online `supportsWebRemote: true` channel exists.
          ...(webChannel !== undefined
            ? { browserUri: pairingUri({ ...baseOffer, server: webChannel.dial.url, code: browserCode, device: 'browser' }) }
            : {}),
          expiresAt,
        }
        rt.bumpLive?.('phone')
        break
      }
      case 'phone-pair-cancel':
        registry.closePairing()
        pairing = null
        rt.bumpLive?.('phone')
        break
      case 'phone-remove': {
        const id = String(body.id ?? '')
        let diskError
        let removed = false
        const snapshotBeforeRevoke = registry.list().find(entry => entry.deviceId === id) ?? null
        revokingWrite = true
        try {
          removed = registry.revoke(id) === true
        } catch (error) {
          diskError = error
          removed = true
          unpersistedRevocations.set(id, unpersistedRevocations.get(id) ?? snapshotBeforeRevoke)
        } finally {
          revokingWrite = false
          rt.bumpLive?.('phone')
        }
        if (!removed && unpersistedRevocations.has(id)) {
          revokingWrite = true
          try {
            write()
            removed = true
          } catch (error) {
            diskError = error
            removed = true
          } finally {
            revokingWrite = false
          }
        }
        if (!removed) throw invalid('This phone is not paired')
        pushRegistrations.delete(id)
        clearPushQueue(id)
        hub?.disconnect(id)
        reconcileFeed()
        if (diskError !== undefined) throw diskError
        break
      }
      default:
        throw invalid(`Unknown endpoint ${endpoint}`)
    }
    return rt.phoneView()
  }

  // Minimal multi-channel control surface for host plugins & tests.
  // Never exposes `identity.privateKey` or `DeviceRegistry`.
  rt.phoneChannels = Object.freeze({
    registerProvider: (provider, opts = {}) => channelRegistry.registerProvider(provider, {
      builtin: false,
      ...(typeof opts?.pluginId === 'string' && opts.pluginId.trim() !== '' ? { pluginId: opts.pluginId.trim() } : {}),
    }),
    unregisterProvider: (type) => channelRegistry.unregisterProvider(type),
    getProvider: (type) => channelRegistry.getProvider(type),
    listProviders: () => channelRegistry.listProviders(),
    describeProviders: () => channelRegistry.listProviders().map(provider => describeProvider(provider, {
      builtin: channelRegistry.isBuiltin(provider.type),
      pluginId: channelRegistry.pluginIdOf(provider.type),
    })),
    projectEndpoints: (channelEntry, rawTargets, hostOnline) => channelRegistry.projectEndpoints(channelEntry, rawTargets, hostOnline),
    createLocalDirectListener: (opts) => createLocalDirectListener(opts),
    createPresetProvider: (preset, meta = {}) => createPresetChannelProvider(preset, { ...relayProviderDeps, ...meta }),
    getHubAcceptor: () => hubAcceptor,
  })

  // Provide the `connect` category plugin host context (mirroring browser-plugins.js's
  // `registerSlotContext('browser', ...)`) so Tier-2 channel plugins can register providers,
  // bind loopback listeners onto the shared HostLinkHub, and sanitize child process env
  // strictly via `sanitizePluginEnv` (never mixing `envNullificationOverlay`).
  rt.plugins?.registerCategoryContext?.('connect', (_rt, descriptor, host) => {
    const activeListeners = new Set()
    host.onDispose?.(async () => {
      const stops = [...activeListeners]
      activeListeners.clear()
      await Promise.allSettled(stops.map(fn => fn()))
    })
    return {
      registerChannelProvider(provider) {
        validateChannelProvider(provider)
        const rawUnregister = channelRegistry.registerProvider(provider, {
          builtin: false,
          pluginId: descriptor?.id ?? null,
        })
        let unregistered = false
        const dispose = () => {
          if (unregistered) return
          unregistered = true
          rawUnregister()
        }
        host.onDispose?.(dispose)
        return dispose
      },
      async createLocalDirectListener(opts = {}) {
        const bareHost = assertLoopbackListenerHost(opts?.host)
        const normalizedPort = normalizePort(opts?.port, 0, { min: 1, max: 65535, allowZero: true })
        // Always stamp a plugin-scoped unique channelId on HostLinkHub so a plugin
        // cannot spoof another channel's namespace or connectedDeviceChannels() entry.
        const safePlugin = String(descriptor?.id ?? 'connect').replace(/[^a-z0-9._-]/gi, '_').slice(0, 48) || 'connect'
        const channelId = `plugin:${safePlugin}:${++listenerSeq}`
        const listener = await createLocalDirectListener({
          host: bareHost,
          port: normalizedPort,
          channelId,
          ...(typeof opts?.onStatus === 'function' ? { onStatus: opts.onStatus } : {}),
        })
        return wrapListenerWithMemoizedStop(listener, activeListeners)
      },
      sanitizeChildEnv(declaredEnv) {
        return sanitizePluginEnv(process.env, declaredEnv)
      },
    }
  })

  // channel.js hands over its endpoint handler once it has one.
  rt.phoneServe = (handle) => {
    serve = handle
    rt.ctx.effect(() => {
      disposed = false
      const offRegistry = channelRegistry.onChange(() => {
        if (!disposed) {
          reconcile()
          rt.notifyLive?.('phone')
        }
      })
      const offSecrets = rt.onSecretsChanged?.(() => {
        if (!disposed && suppressSecretReconcile === 0) {
          reconcile()
          rt.notifyLive?.('phone')
        }
      })
      void rt.load().then(reconcile, () => {})
      return () => {
        disposed = true
        offRegistry?.()
        offSecrets?.()
        return stopAll()
      }
    }, 'ds-bot: phone link')
  }
}
