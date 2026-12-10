// Cross-machine team bridge (read-only discovery), step 1 of the A-track plan in
// docs/跨机组队-开发方案-v0.1.md (issue #104, user-approved 2026-12-10).
//
// What this module adds, and deliberately what it does not:
//   GET /dsbot-bridge/roster   → a pruned, safety-filtered mirror of the team:
//                                bots (stable id + current part session), rooms, revision.
//   GET /dsbot-bridge/state    → same shape (alias kept so the API surface is stable).
//   ?virtualize=<serverId>     → server-side session-id virtualization: every session id in
//                                the answer is wrapped as `zr~<serverId>~<id>` before it
//                                leaves the host. This closes the gap a client-side
//                                `rewriteIds: true` deep scan cannot (ids present in the
//                                answer but absent from the request and the client's known
//                                list are left untouched by the bridge).
//   Anything else              → 405 (read-only; the bridge never accepts writes).
//
// Safety model:
//   * The roster is built from `state` + `rt.chatOf` + `rt.activityView()` directly — never
//     from `view()`/`live()`, whose surfaces carry secrets, capability libraries, approvals,
//     pairing state and request queues. The field list below is an allowlist.
//   * Loopback-only by default; a shared-token escape hatch exists for LAN deployments via
//     config.remoteBridgeToken. dsh-zen-remote forwards bridge requests as loopback HTTP on
//     the serving machine, so its authenticated peers work without a token.
//   * The zen-remote Plugin Bridge declaration is cooperative and fail-closed: when
//     dsh-zen-remote is not installed the `inject` never fires and nothing changes; when it
//     is installed, `scope: 'server'` routes additionally require the host owner's explicit
//     consent in the zen-remote settings (its own default-off switch).
//   * String fields are length-capped and control-character-stripped before they leave
//     (issue #104 S-07: remote roster fields are data, never markup or instructions).
import { readFileSync } from 'node:fs'

const BRIDGE_PATH = '/dsbot-bridge'
const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const PROTOCOL_VERSION = 1
const MAX_STRING = 300
const LOOPBACK = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

// Roster fields are labels, not logs: strip control characters by code point.
// (Implemented without an escape-literal regex so the source survives transports
// that rewrite backslash sequences — including JSON-based file uploads.)
const stripControls = (text) => Array.from(text)
  .filter(ch => {
    const c = ch.codePointAt(0)
    return c >= 32 && c !== 127 && (c < 0x80 || c > 0x9f)
  })
  .join('')

function clean(value, label) {
  const text = stripControls(String(value ?? '')).trim()
  if (text.length > MAX_STRING) return text.slice(0, MAX_STRING)
  if (text === '' && value !== undefined && value !== null && String(value).trim() === '') return ''
  return text
}

const cleanOrDrop = (value) => {
  const text = clean(value)
  return text === '' ? undefined : text
}

// ---------------------------------------------------------------------------
// Roster: the read-only mirror. Allowlist fields only.
// ---------------------------------------------------------------------------

function botEntry(rt, bot, activityView) {
  const partId = rt.chatOf(bot.id)
  const activity = activityView?.[bot.id]
  return {
    id: bot.id,
    name: clean(bot.name),
    ...(bot.role !== undefined ? { role: cleanOrDrop(bot.role) } : {}),
    ...(bot.model !== undefined ? { model: cleanOrDrop(bot.model) } : {}),
    ...(bot.avatar !== undefined ? { avatar: { shape: bot.avatar?.shape } } : {}),
    // The stable identity is `id`; `sessionId` is the bot's CURRENT conversation part and
    // changes on part switches — consumers must key on `id` and follow `revision`.
    sessionId: partId,
    ...(bot.main === true ? { main: true } : {}),
    ...(bot.private === true ? { private: true } : {}),
    ...(activity !== undefined ? { activity: cleanOrDrop(activity) } : {}),
  }
}

function roomEntry(rt, room) {
  return {
    id: room.id,
    name: clean(room.name),
    members: (room.members ?? []).filter(id => typeof id === 'string'),
    sessionId: rt.sessionOfRoom ? rt.sessionOfRoom(room) : undefined,
  }
}

// The answer. `prune` keeps this honest: adding a field here is a reviewed decision, not a
// side effect of `view()` growing.
export function rosterView(rt) {
  const state = rt.state ?? {}
  const activityView = typeof rt.activityView === 'function' ? rt.activityView() : {}
  return {
    protocolVersion: PROTOCOL_VERSION,
    revision: state.revision,
    ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
    host: {
      app: 'ds-bot',
      version: PKG.version,
      ...(process.env.DS_BOT_APP_VERSION ? { build: cleanOrDrop(process.env.DS_BOT_APP_VERSION) } : {}),
    },
    mainBotIds: (state.mainBotIds ?? []).filter(id => typeof id === 'string'),
    bots: Object.values(state.bots ?? {})
      .filter(bot => bot && typeof bot.id === 'string')
      .filter(bot => bot.private !== true) // S-11: private bots are not discoverable cross-machine in v1
      .map(bot => botEntry(rt, bot, activityView)),
    rooms: Object.values(state.rooms ?? {})
      .filter(room => room && typeof room.id === 'string')
      .map(room => roomEntry(rt, room)),
  }
}

// ---------------------------------------------------------------------------
// Server-side session-id virtualization (`?virtualize=<serverId>`)
// ---------------------------------------------------------------------------

const VIRTUAL_ID = /^zr~[^~]+~.+$/ // dsh-zen-remote 2.4+ virtual id shape

export function virtualizeRoster(roster, serverId) {
  const id = clean(serverId)
  if (id === '' || id.includes('~')) {
    throw new Error('virtualize server id must be a non-empty string without "~"')
  }
  const wrap = value => (typeof value === 'string' && value !== '' && !VIRTUAL_ID.test(value)
    ? `zr~${id}~${value}`
    : value)
  return {
    ...roster,
    bots: (roster.bots ?? []).map(bot => ({
      ...bot,
      sessionId: wrap(bot.sessionId),
    })),
    rooms: (roster.rooms ?? []).map(room => ({
      ...room,
      sessionId: wrap(room.sessionId),
    })),
  }
}

// ---------------------------------------------------------------------------
// Identity map: stable {serverId, botId} keys over changing part session ids.
// Consumed by the controlling side (and by tests). Mapping failures throw —
// guessing an id is the one unrecoverable mistake here (docs/跨机组队-开发方案-v0.1.md §4).
// ---------------------------------------------------------------------------

export class RemoteIdentityError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RemoteIdentityError'
    this.code = code
  }
}

export function createTeamIdentity() {
  /** serverId → { revision, bots: Map<botId, {sessionId, name}>, rooms: Map<roomId, {sessionId, name}> } */
  const teams = new Map()

  const snapshotOf = serverId => {
    let team = teams.get(serverId)
    if (team === undefined) {
      team = { revision: -1, bots: new Map(), rooms: new Map() }
      teams.set(serverId, team)
    }
    return team
  }

  return {
    /** Follow one roster answer. Returns the changed bot ids (part moves, renames, joins). */
    follow(serverId, roster) {
      if (typeof serverId !== 'string' || serverId === '') throw new RemoteIdentityError('BAD_SERVER', 'serverId is required')
      if (!roster || typeof roster !== 'object' || !Number.isFinite(roster.revision)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster must carry a numeric revision')
      }
      const team = snapshotOf(serverId)
      const changed = []
      const seenBots = new Set()
      for (const bot of roster.bots ?? []) {
        if (typeof bot?.id !== 'string' || bot.id === '') continue
        seenBots.add(bot.id)
        const known = team.bots.get(bot.id)
        if (known === undefined || known.sessionId !== bot.sessionId || known.name !== bot.name) {
          changed.push(bot.id)
        }
        team.bots.set(bot.id, { sessionId: bot.sessionId, name: bot.name })
      }
      for (const botId of [...team.bots.keys()]) {
        if (!seenBots.has(botId)) {
          team.bots.delete(botId)
          changed.push(botId)
        }
      }
      const seenRooms = new Set()
      for (const room of roster.rooms ?? []) {
        if (typeof room?.id !== 'string' || room.id === '') continue
        seenRooms.add(room.id)
        team.rooms.set(room.id, { sessionId: room.sessionId, name: room.name })
      }
      for (const roomId of [...team.rooms.keys()]) {
        if (!seenRooms.has(roomId)) team.rooms.delete(roomId)
      }
      team.revision = roster.revision
      return { changed, revision: roster.revision }
    },

    /** Resolve a bot's current part session. Throws instead of guessing. */
    resolveBot(serverId, botId, { expectRevision } = {}) {
      const team = teams.get(serverId)
      const known = team?.bots.get(botId)
      if (team === undefined || known === undefined) {
        throw new RemoteIdentityError('UNKNOWN_BOT', `bot "${botId}" is not in the followed roster of "${serverId}" — re-run discovery instead of guessing`)
      }
      if (expectRevision !== undefined && team.revision !== expectRevision) {
        throw new RemoteIdentityError('STALE', `revision moved (${expectRevision} → ${team.revision}); re-read the roster before sending`)
      }
      return { sessionId: known.sessionId, revision: team.revision, name: known.name }
    },

    resolveRoom(serverId, roomId) {
      const team = teams.get(serverId)
      const known = team?.rooms.get(roomId)
      if (team === undefined || known === undefined) {
        throw new RemoteIdentityError('UNKNOWN_ROOM', `room "${roomId}" is not in the followed roster of "${serverId}"`)
      }
      return { sessionId: known.sessionId, revision: team.revision, name: known.name }
    },

    revision(serverId) {
      return teams.get(serverId)?.revision ?? -1
    },

    forget(serverId) {
      teams.delete(serverId)
    },
  }
}

// ---------------------------------------------------------------------------
// HTTP surface (GET-only, loopback-or-token)
// ---------------------------------------------------------------------------

function writeJson(res, status, body, extraHeaders = {}) {
  const payload = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
    'x-dsbot-bridge': 'read-only',
    ...extraHeaders,
  })
  res.end(payload)
}

export function createBridgeHandler(rt, { liveActivity } = {}) {
  return async function bridgeHandler(req, res) {
    const url = new URL(req.url ?? '/', 'http://bridge.invalid')
    if (!url.pathname.startsWith(`${BRIDGE_PATH}/`) && url.pathname !== BRIDGE_PATH) {
      writeJson(res, 404, { error: 'not-found' })
      return
    }
    if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
      writeJson(res, 405, { error: 'read-only', message: 'the bridge serves GET discovery only; writes are refused by design' }, { allow: 'GET' })
      return
    }
    // Loopback by default; token only as the LAN escape hatch the owner opted into.
    const remoteAddress = String(req.socket?.remoteAddress ?? '')
    const token = rt.config?.remoteBridgeToken
    const loopback = LOOPBACK.has(remoteAddress)
    const tokenOk = typeof token === 'string' && token !== '' && url.searchParams.get('token') === token
    if (!loopback && !tokenOk) {
      writeJson(res, 403, { error: 'forbidden', message: 'bridge answers loopback requests only (or with a configured token)' })
      return
    }
    const route = url.pathname.slice(BRIDGE_PATH.length).replace(/\/+$/, '')
    if (route !== '/roster' && route !== '/state' && route !== '') {
      writeJson(res, 404, { error: 'not-found', message: `unknown bridge route ${route}` })
      return
    }
    let roster = rosterView(rt)
    const virtualizeParam = url.searchParams.get('virtualize')
    if (virtualizeParam !== null) {
      try {
        roster = virtualizeRoster(roster, virtualizeParam)
      } catch (error) {
        writeJson(res, 400, { error: 'bad-virtualize', message: String(error.message ?? error) })
        return
      }
    }
    const sinceRevision = Number(url.searchParams.get('sinceRevision'))
    const unchanged = Number.isFinite(sinceRevision) && sinceRevision === roster.revision
    writeJson(res, 200, unchanged ? { unchanged: true, revision: roster.revision } : roster)
  }
}

// ---------------------------------------------------------------------------
// dsh-zen-remote 3.x Plugin Bridge declaration (cooperative; fail-closed).
// docs/plugin-bridge.md: the declaration must match on both ends (plugin name, exact
// version, declaration digest); `scope: 'server'` additionally needs the host owner's
// explicit consent switch in zen-remote's settings, so exposure stays an owner decision.
// When dsh-zen-remote is absent the inject never fires and this module costs nothing.
// ---------------------------------------------------------------------------

function declareZenRemoteBridge(ctx, rt) {
  const declaration = {
    plugin: PKG.name,
    version: PKG.version,
    routes: [
      { path: '/dsbot-bridge/roster', scope: 'server', methods: ['GET'] },
      { path: '/dsbot-bridge/state', scope: 'server', methods: ['GET'] },
    ],
  }
  ctx.inject(['zenRemote'], (service) => {
    try {
      const zenRemote = service?.zenRemote ?? service
      if (typeof zenRemote?.bridge !== 'function') return
      const dispose = zenRemote.bridge(declaration)
      if (typeof dispose === 'function') ctx.effect(() => dispose, 'ds-bot: zen-remote bridge declaration')
    } catch (error) {
      // A zen-remote version that rejects the declaration must not break the host.
      rt.warn?.('ds-bot: zen-remote bridge declaration refused: %s', error?.message ?? error)
    }
  })
}

export function install(rt) {
  const { ctx } = rt
  const handler = createBridgeHandler(rt)

  const attachWebServer = (sub) => {
    const webServer = sub.webServer ?? sub.get?.('webServer')
    if (typeof webServer?.register !== 'function') return
    sub.effect(() => webServer.register({
      kind: 'prefix',
      path: BRIDGE_PATH,
      handler,
    }), 'ds-bot: remote bridge route')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['webServer'], attachWebServer)
  } else if (ctx.get?.('webServer') !== undefined) {
    attachWebServer({ webServer: ctx.get('webServer'), effect: (execute, label) => ctx.effect(execute, label) })
  }

  if (rt.config?.remoteBridge !== false && typeof ctx.inject === 'function') {
    declareZenRemoteBridge(ctx, rt)
  }

  // Testable seams without a full runtime.
  rt.remoteBridgeView = rosterView
  rt.remoteBridgeHandler = handler
}
