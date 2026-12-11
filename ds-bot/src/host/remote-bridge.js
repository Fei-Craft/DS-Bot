// Cross-machine team bridge (read-only discovery), step 1 of the A-track plan
// for issue #104 (user-approved 2026-12-10).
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
//   * Discovery answers carry the team's composition and current part sessions, which is
//     exactly what a remote-bridge attacker wants — so the HTTP surface is closed by
//     default and every request is screened:
//       - loopback requests without an `Origin`/proxy/foreign-`Host` header (the shapes a
//         browser-side DNS-rebinding or local reverse-proxy relay takes, per the host's
//         DNS-rebinding guards in `src/host/api/auth.js`) may pass without a token;
//       - anything else needs `Authorization: Bearer <remoteBridgeToken>` (constant-time
//         compare); a token in the URL query is refused so credentials never land in
//         proxy logs;
//       - when the owner configures `remoteBridgeToken`, the credential is required even
//         from loopback — configuring it means "screen everything".
//   * The zen-remote Plugin Bridge declaration is cooperative and fail-closed: when
//     dsh-zen-remote is not installed the `inject` never fires and nothing changes; when it
//     is installed, `scope: 'server'` routes additionally require the host owner's explicit
//     consent in the zen-remote settings (its own default-off switch).
//   * String fields are length-capped and control-character-stripped before they leave
//     (remote roster fields are data, never markup or instructions).
import { readFileSync } from 'node:fs'
import { timingSafeEqual } from 'node:crypto'
import { isLoopbackHost } from './api/auth.js'

const BRIDGE_PATH = '/dsbot-bridge'
const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const PROTOCOL_VERSION = 1
const MAX_STRING = 300
const LOOPBACK_REMOTE = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])
const PROXY_HEADERS = ['x-forwarded-for', 'forwarded', 'x-real-ip']

// control characters (labels, not logs) and other characters that only make sense
// in a terminal.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g

function clean(value) {
  const text = String(value ?? '').replace(CONTROL_CHARS, '').trim()
  return text.length > MAX_STRING ? text.slice(0, MAX_STRING) : text
}

const cleanOrDrop = (value) => {
  const text = clean(value)
  return text === '' ? undefined : text
}

// ---------------------------------------------------------------------------
// Roster: the read-only mirror. Allowlist fields only.
// ---------------------------------------------------------------------------

function botEntry(rt, bot, activityView, mainBotIds) {
  const partId = rt.chatOf(bot.id)
  const activity = activityView?.[bot.id]
  // The stable identity is `bot.id`; `sessionId` is the bot's CURRENT conversation
  // part and changes on part switches — consumers must key on `id` and follow
  // `revision`. Main-bot membership lives in `state.mainBotIds` (see store.js),
  // never on the bot record itself.
  return {
    id: bot.id,
    name: clean(bot.name),
    ...(bot.role !== undefined ? { role: cleanOrDrop(bot.role) } : {}),
    ...(bot.model !== undefined || bot.appliedModel !== undefined
      ? { model: cleanOrDrop(bot.model ?? bot.appliedModel) }
      : {}),
    ...(bot.avatar !== undefined ? { avatar: { shape: bot.avatar?.shape } } : {}),
    sessionId: partId,
    ...(mainBotIds.includes(bot.id) || rt.isMain?.(bot.id) === true ? { main: true } : {}),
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
  const mainBotIds = (state.mainBotIds ?? []).filter(id => typeof id === 'string')
  const bots = Object.values(state.bots ?? {})
    .filter(bot => bot && typeof bot.id === 'string')
    .filter(bot => bot.private !== true) // private bots are not discoverable cross-machine
    .map(bot => botEntry(rt, bot, activityView, mainBotIds))
  // Visibility consistency: ids left over from manual edits (deleted or private
  // bots) must not leak through mainBotIds or room membership either.
  const visibleIds = new Set(bots.map(bot => bot.id))
  return {
    protocolVersion: PROTOCOL_VERSION,
    revision: state.revision,
    ...(state.workspaceId ? { workspaceId: state.workspaceId } : {}),
    host: {
      app: 'ds-bot',
      version: PKG.version,
      ...(process.env.DS_BOT_APP_VERSION ? { build: cleanOrDrop(process.env.DS_BOT_APP_VERSION) } : {}),
    },
    mainBotIds: mainBotIds.filter(id => visibleIds.has(id)),
    bots,
    rooms: Object.values(state.rooms ?? {})
      .filter(room => room && typeof room.id === 'string')
      .map(room => ({ ...roomEntry(rt, room), members: roomEntry(rt, room).members.filter(id => visibleIds.has(id)) })),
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
// guessing an id is the one unrecoverable mistake here: a wrong guess routes a
// message into an archived conversation part.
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
      if (!roster || typeof roster !== 'object' || !Number.isInteger(roster.revision) || roster.revision < 0) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster must carry a non-negative integer revision')
      }
      // Validate everything before touching `teams`: an invalid answer must not
      // leave a half-initialized snapshot behind. An `{ unchanged: true }` answer
      // carries no members by shape — replaying it must match the followed
      // revision and never fall through to the diff, whose removal sweep would
      // wipe the map.
      if (roster.unchanged === true) {
        const existing = teams.get(serverId)
        if (existing === undefined || existing.revision !== roster.revision) {
          throw new RemoteIdentityError('BAD_ROSTER', `unchanged answer claims revision ${roster.revision} but the followed team is at ${existing?.revision ?? 'nothing'}`)
        }
        return { changed: [], revision: roster.revision }
      }
      if (!Array.isArray(roster.bots) || !Array.isArray(roster.rooms)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster must carry bots and rooms arrays')
      }
      const team = snapshotOf(serverId)
      // An out-of-order answer (reconnect race, concurrent discovery) must never
      // roll a bot's session id back to an archived part.
      if (team.revision >= 0 && roster.revision < team.revision) {
        throw new RemoteIdentityError('STALE', `roster revision ${roster.revision} is older than the followed ${team.revision}; re-discover instead of rewinding`)
      }
      const changed = []
      const seenBots = new Set()
      for (const bot of roster.bots) {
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
      for (const room of roster.rooms) {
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

    resolveRoom(serverId, roomId, { expectRevision } = {}) {
      const team = teams.get(serverId)
      const known = team?.rooms.get(roomId)
      if (team === undefined || known === undefined) {
        throw new RemoteIdentityError('UNKNOWN_ROOM', `room "${roomId}" is not in the followed roster of "${serverId}"`)
      }
      if (expectRevision !== undefined && team.revision !== expectRevision) {
        throw new RemoteIdentityError('STALE', `revision moved (${expectRevision} → ${team.revision}); re-read the roster before sending`)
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
// HTTP surface (GET-only, screened loopback or Bearer token)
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

// Constant-time comparison once both sides are equal-length buffers (mirrors
// `src/host/api/auth.js`); a length mismatch returns false without leaking where
// the difference is.
function tokenMatches(presented, expected) {
  const a = Buffer.from(String(presented ?? ''), 'utf8')
  const b = Buffer.from(String(expected ?? ''), 'utf8')
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b)
}

const loopbackHostHeader = (host) => typeof host === 'string' && isLoopbackHost(host)

function screenRequest(req, url, cfg) {
  /** undefined = pass; otherwise { status, body } */
  const headers = req.headers ?? {}
  // `!= null` (not truthiness) decides whether token auth is ON: an empty-string or
  // non-string value must fail closed, never degrade back to credential-free loopback.
  const tokenConfigured = cfg?.remoteBridgeToken !== undefined && cfg?.remoteBridgeToken !== null
  const token = tokenConfigured && typeof cfg.remoteBridgeToken === 'string' && cfg.remoteBridgeToken.trim() !== ''
    ? cfg.remoteBridgeToken.trim()
    : null
  const remoteAddress = String(req.socket?.remoteAddress ?? '')
  const loopbackPeer = LOOPBACK_REMOTE.has(remoteAddress)
  // A browser relayed through DNS rebinding or a local reverse proxy shows up as
  // loopback with one of these markers; none of them may ride a credential-free
  // discovery request. A browser `Origin` header is refused in every mode — it is
  // how a cross-site page reaches a same-machine API, with or without a token.
  const relayMarkers = headers.origin !== undefined
    || PROXY_HEADERS.some(name => headers[name] !== undefined)
    || !loopbackHostHeader(headers.host)
  if (url.searchParams.has('token')) {
    return { status: 400, body: { error: 'token-in-query', message: 'Send the bridge token as `Authorization: Bearer <token>`; query tokens leak into proxy logs.' } }
  }
  if (headers.origin !== undefined) {
    return { status: 403, body: { error: 'cross-origin', message: 'The bridge refuses browser cross-origin requests; call it from the same machine or a paired client.' } }
  }
  const authorization = typeof headers.authorization === 'string' ? headers.authorization.trim() : ''
  const presented = /^Bearer\s+/i.test(authorization) ? authorization.replace(/^Bearer\s+/i, '').trim() : ''
  if (tokenConfigured) {
    // An owner-configured token screens every request, loopback included; an
    // invalid configuration value fails closed instead of degrading to none.
    if (token === null || !tokenMatches(presented, token)) {
      return { status: 401, body: { error: 'unauthorized', message: 'Missing or wrong Bearer token.' } }
    }
    return undefined
  }
  if (!loopbackPeer || relayMarkers) {
    return { status: 403, body: { error: 'forbidden', message: 'The bridge answers credential-free only for same-machine loopback clients; configure remoteBridgeToken for anything else.' } }
  }
  // Any Authorization header without a configured token is a configuration
  // mistake on the caller's side — not just Bearer ones.
  if (authorization !== '') {
    return { status: 400, body: { error: 'token-without-config', message: 'No remoteBridgeToken is configured; drop the Authorization header.' } }
  }
  return undefined
}

export function createBridgeHandler(rt) {
  return async function bridgeHandler(req, res) {
    try {
      // A malformed request URL (not starting with "/", control chars) is a client
      // mistake, not a host failure: answer 400 instead of the generic 500. A
      // leading "//" is a protocol-relative URL and rejected with the same brush.
      const rawUrl = String(req.url ?? '/')
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
        writeJson(res, 400, { error: 'bad-request', message: 'The bridge only answers same-origin paths.' })
        return
      }
      let url
      try {
        url = new URL(rawUrl, 'http://bridge.invalid')
      } catch {
        writeJson(res, 400, { error: 'bad-request', message: 'Malformed request URL.' })
        return
      }
      if (!url.pathname.startsWith(`${BRIDGE_PATH}/`) && url.pathname !== BRIDGE_PATH) {
        writeJson(res, 404, { error: 'not-found' })
        return
      }
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        writeJson(res, 405, { error: 'read-only', message: 'the bridge serves GET discovery only; writes are refused by design' }, { allow: 'GET' })
        return
      }
      const screened = screenRequest(req, url, rt.config)
      if (screened !== undefined) {
        writeJson(res, screened.status, screened.body)
        return
      }
      const route = url.pathname.slice(BRIDGE_PATH.length).replace(/\/+$/, '')
      if (route !== '/roster' && route !== '/state' && route !== '') {
        writeJson(res, 404, { error: 'not-found', message: `unknown bridge route ${route}` })
        return
      }
      // A headless host (no browser has polled yet) or the read-only follower of a
      // two-process setup only sees disk state after a refresh — without this, the
      // bridge would answer an empty roster or a stale privacy state.
      await rt.refresh?.()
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
      // Only a present, non-empty parameter counts: `Number(null)`/`Number('')`
      // would both become 0 and collide with a fresh host's revision 0.
      const rawSince = url.searchParams.get('sinceRevision')
      const sinceRevision = rawSince !== null && rawSince.trim() !== '' ? Number(rawSince) : NaN
      const unchanged = Number.isFinite(sinceRevision) && sinceRevision === roster.revision
      writeJson(res, 200, unchanged ? { unchanged: true, revision: roster.revision } : roster)
    } catch (error) {
      // A host-state hiccup must answer as JSON, never as a hung or cut socket —
      // and never with a second write head once the answer already started.
      rt.warn?.('ds-bot: remote bridge request failed: %s', error?.message ?? error)
      if (res.headersSent) { res.destroy?.(); return }
      writeJson(res, 500, { error: 'internal', message: 'The host could not build the roster right now; retry shortly.' })
    }
  }
}

// ---------------------------------------------------------------------------
// dsh-zen-remote 3.x Plugin Bridge declaration (cooperative; fail-closed).
// The declaration must match on both ends (plugin name, exact version, declaration
// digest); `scope: 'server'` routes additionally need the host owner's explicit
// consent switch in zen-remote's settings, so exposure stays an owner decision.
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
  ctx.inject(['zenRemote'], (sub) => {
    try {
      const zenRemote = sub?.zenRemote ?? sub
      if (typeof zenRemote?.bridge !== 'function') return
      // Cordis `effect(setup, label)` runs `setup()` once at registration and keeps
      // its return value as the fiber's cleanup — so the registration itself has to
      // happen inside the setup callback, with the dispose handed back as its result.
      // Registering `dispose` as the setup (or wrapping it in `() => dispose`) would
      // either revoke the declaration the instant it is mounted or never clean it up.
      sub.effect(() => {
        const dispose = zenRemote.bridge(declaration)
        return typeof dispose === 'function' ? dispose : undefined
      }, 'ds-bot: zen-remote bridge declaration')
    } catch (error) {
      // A zen-remote version that rejects the declaration must not break the host.
      rt.warn?.('ds-bot: zen-remote bridge declaration refused: %s', error?.message ?? error)
    }
  })
}

export function install(rt) {
  const { ctx } = rt
  // One switch, checked once: with remoteBridge disabled the host neither
  // registers the HTTP route nor declares the zen-remote bridge.
  if (rt.config?.remoteBridge === false) return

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

  if (typeof ctx.inject === 'function') {
    declareZenRemoteBridge(ctx, rt)
  }
}
