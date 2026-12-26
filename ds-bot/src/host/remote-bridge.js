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
//   ?sinceRevision=<n>&sinceFingerprint=<hash> → unchanged:true only when both
//                                match the current roster; revision alone returns
//                                the full snapshot (live fields may change first).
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
import { createHash, timingSafeEqual } from 'node:crypto'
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

// A stable content digest over every field a bridge consumer may cache or use as
// identity. `state.revision` increments asynchronously at save time, while
// sessionId/name/privacy/activity can change before that write; comparing this
// digest together with the revision ensures `sinceRevision` never claims
// `unchanged` for a different roster.
function rosterFingerprint(roster) {
  const canonical = {
    protocolVersion: roster.protocolVersion,
    revision: roster.revision,
    workspaceId: roster.workspaceId ?? null,
    mainBotIds: roster.mainBotIds,
    bots: roster.bots.map(bot => ({
      id: bot.id,
      name: bot.name,
      role: bot.role ?? null,
      model: bot.model ?? null,
      avatar: bot.avatar ?? null,
      sessionId: bot.sessionId ?? null,
      main: bot.main === true,
      activity: bot.activity ?? null,
    })),
    rooms: roster.rooms.map(room => ({
      id: room.id,
      name: room.name,
      members: room.members,
      sessionId: room.sessionId ?? null,
    })),
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

// The answer. `prune` keeps this honest: adding a field here is a reviewed decision, not a
// side effect of `view()` growing.
export function rosterView(rt) {
  const state = rt.state ?? {}
  const activityView = typeof rt.activityView === 'function' ? rt.activityView() : {}
  const mainBotIds = (state.mainBotIds ?? []).filter(id => typeof id === 'string')
  const bots = Object.values(state.bots ?? {})
    .filter(bot => bot && typeof bot.id === 'string' && bot.id !== '')
    .filter(bot => bot.private !== true) // private bots are not discoverable cross-machine
    .map(bot => botEntry(rt, bot, activityView, mainBotIds))
    .filter(bot => typeof bot.sessionId === 'string' && bot.sessionId !== '')
  // Visibility consistency: ids left over from manual edits (deleted or private
  // bots) must not leak through mainBotIds or room membership either.
  const visibleIds = new Set(bots.map(bot => bot.id))
  const rooms = Object.values(state.rooms ?? {})
    .filter(room => room && typeof room.id === 'string' && room.id !== '')
    .map(room => roomEntry(rt, room))
    .filter(room => typeof room.sessionId === 'string' && room.sessionId !== '')
    .map(room => ({ ...room, members: room.members.filter(id => visibleIds.has(id)) }))
  const roster = {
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
    rooms,
  }
  return { ...roster, fingerprint: rosterFingerprint(roster) }
}

// ---------------------------------------------------------------------------
// Server-side session-id virtualization (`?virtualize=<serverId>`)
// ---------------------------------------------------------------------------

const VIRTUAL_ID = /^zr~([^~]+)~(.*)$/ // dsh-zen-remote 2.4+ virtual id shape
const VIRTUAL_PREFIX = /^zr~/

export function virtualizeRoster(roster, serverId) {
  const id = clean(serverId)
  if (id === '' || id.includes('~')) {
    throw new Error('virtualize server id must be a non-empty string without "~"')
  }
  const wrap = value => {
    if (typeof value !== 'string' || value === '') return value
    if (VIRTUAL_PREFIX.test(value)) {
      const match = VIRTUAL_ID.exec(value)
      if (!match || match[1] !== id || match[2] === '') {
        throw new Error(`session id "${value}" is virtualized for another server; use its own server id`)
      }
      return value
    }
    return `zr~${id}~${value}`
  }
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

// The identity map stores bare session ids so a virtualized and a bare roster
// of the same team produce the same state and diff. A `zr~` id must name the
// server it was followed for; anything else is a malformed or cross-server id.
function normalizeSessionId(serverId, value) {
  if (typeof value !== 'string' || value === '') {
    throw new RemoteIdentityError('BAD_ROSTER', 'roster entries must carry a non-empty sessionId')
  }
  if (VIRTUAL_PREFIX.test(value)) {
    const match = VIRTUAL_ID.exec(value)
    if (!match || match[1] !== serverId || match[2] === '') {
      throw new RemoteIdentityError('BAD_ROSTER', `sessionId "${value}" is not virtualized for server "${serverId}"`)
    }
    return match[2]
  }
  return value
}

function virtualSessionId(serverId, sessionId, virtualize) {
  return virtualize === true ? `zr~${serverId}~${sessionId}` : sessionId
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

  const normalizeEntries = (serverId, roster) => {
    const bots = new Map()
    for (const bot of roster.bots) {
      if (!bot || typeof bot !== 'object' || Array.isArray(bot)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'every bot entry must be an object')
      }
      if (typeof bot.id !== 'string' || bot.id.trim() === '') {
        throw new RemoteIdentityError('BAD_ROSTER', 'every bot entry needs a non-empty string id')
      }
      if (bots.has(bot.id)) throw new RemoteIdentityError('BAD_ROSTER', `duplicate bot id "${bot.id}"`)
      bots.set(bot.id, { sessionId: normalizeSessionId(serverId, bot.sessionId), name: bot.name })
    }
    const rooms = new Map()
    for (const room of roster.rooms) {
      if (!room || typeof room !== 'object' || Array.isArray(room)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'every room entry must be an object')
      }
      if (typeof room.id !== 'string' || room.id.trim() === '') {
        throw new RemoteIdentityError('BAD_ROSTER', 'every room entry needs a non-empty string id')
      }
      if (rooms.has(room.id)) throw new RemoteIdentityError('BAD_ROSTER', `duplicate room id "${room.id}"`)
      rooms.set(room.id, { sessionId: normalizeSessionId(serverId, room.sessionId), name: room.name })
    }
    return { bots, rooms }
  }

  const sameMembers = (known, next) => {
    if (known.size !== next.size) return false
    for (const [id, entry] of next) {
      const old = known.get(id)
      if (old === undefined || old.sessionId !== entry.sessionId || old.name !== entry.name) return false
    }
    return true
  }

  return {
    /** Follow one roster answer. Returns the changed bot ids (part moves, renames, joins). */
    follow(serverId, roster) {
      if (typeof serverId !== 'string' || serverId === '') throw new RemoteIdentityError('BAD_SERVER', 'serverId is required')
      if (!roster || typeof roster !== 'object' || !Number.isInteger(roster.revision) || roster.revision < 0) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster must carry a non-negative integer revision')
      }
      // An `{ unchanged: true }` answer carries no members by shape — replaying it
      // must match the followed revision and never fall through to the diff, whose
      // removal sweep would wipe the map.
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
      // Validate every entry, id uniqueness and sessionId shape before touching
      // `teams`: an invalid answer must not leave a snapshot or wipe a member.
      const next = normalizeEntries(serverId, roster)
      const team = snapshotOf(serverId)
      // An out-of-order answer (reconnect race, concurrent discovery) must never
      // roll a bot's session id back to an archived part.
      if (team.revision >= 0 && roster.revision < team.revision) {
        throw new RemoteIdentityError('STALE', `roster revision ${roster.revision} is older than the followed ${team.revision}; forget(${JSON.stringify(serverId)}) and re-discover instead of rewinding`)
      }
      // A same-revision full snapshot is either the exact followed content
      // (idempotent) or a conflict; never let an out-of-order snapshot overwrite
      // a newer session id under the old revision.
      if (team.revision === roster.revision) {
        if (!sameMembers(team.bots, next.bots) || !sameMembers(team.rooms, next.rooms)) {
          throw new RemoteIdentityError('BAD_ROSTER', `roster revision ${roster.revision} conflicts with the followed snapshot; re-discover after the host saves the next revision`)
        }
        return { changed: [], revision: roster.revision }
      }
      const changed = []
      for (const [botId, entry] of next.bots) {
        const known = team.bots.get(botId)
        if (known === undefined || known.sessionId !== entry.sessionId || known.name !== entry.name) changed.push(botId)
      }
      for (const botId of team.bots.keys()) {
        if (!next.bots.has(botId)) changed.push(botId)
      }
      team.bots = next.bots
      team.rooms = next.rooms
      team.revision = roster.revision
      return { changed, revision: roster.revision }
    },

    /** Resolve a bot's current part session. Throws instead of guessing. */
    resolveBot(serverId, botId, { expectRevision, virtualize } = {}) {
      const team = teams.get(serverId)
      const known = team?.bots.get(botId)
      if (team === undefined || known === undefined) {
        throw new RemoteIdentityError('UNKNOWN_BOT', `bot "${botId}" is not in the followed roster of "${serverId}" — re-run discovery instead of guessing`)
      }
      if (expectRevision !== undefined && team.revision !== expectRevision) {
        throw new RemoteIdentityError('STALE', `revision moved (${expectRevision} → ${team.revision}); re-read the roster before sending`)
      }
      return { sessionId: virtualSessionId(serverId, known.sessionId, virtualize), revision: team.revision, name: known.name }
    },

    resolveRoom(serverId, roomId, { expectRevision, virtualize } = {}) {
      const team = teams.get(serverId)
      const known = team?.rooms.get(roomId)
      if (team === undefined || known === undefined) {
        throw new RemoteIdentityError('UNKNOWN_ROOM', `room "${roomId}" is not in the followed roster of "${serverId}"`)
      }
      if (expectRevision !== undefined && team.revision !== expectRevision) {
        throw new RemoteIdentityError('STALE', `revision moved (${expectRevision} → ${team.revision}); re-read the roster before sending`)
      }
      return { sessionId: virtualSessionId(serverId, known.sessionId, virtualize), revision: team.revision, name: known.name }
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
      // would both become 0 and collide with a fresh host's revision 0. The
      // content fingerprint must match too: live fields (sessionId, privacy,
      // activity) can change before `state.revision` is saved, so revision
      // equality alone cannot prove `unchanged`.
      const rawSince = url.searchParams.get('sinceRevision')
      const sinceRevision = rawSince !== null && rawSince.trim() !== '' ? Number(rawSince) : NaN
      const rawSinceFingerprint = url.searchParams.get('sinceFingerprint')
      const sinceFingerprint = rawSinceFingerprint !== null && rawSinceFingerprint.trim() !== '' ? rawSinceFingerprint.trim() : ''
      const unchanged = Number.isFinite(sinceRevision) && sinceRevision === roster.revision
        && sinceFingerprint !== '' && sinceFingerprint === roster.fingerprint
      writeJson(res, 200, unchanged ? { unchanged: true, revision: roster.revision, fingerprint: roster.fingerprint } : roster)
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
