// Cross-machine team bridge (read-only discovery), step 1 of the A-track plan
// for issue #104 (user-approved 2026-12-10).
//
// What this module adds, and deliberately what it does not:
//   GET /dsbot-bridge/roster   → a pruned, safety-filtered mirror of the team:
//                                bots (stable id + current part session), rooms, revision,
//                                liveRevision (process-monotonic content epoch), fingerprint.
//   GET /dsbot-bridge/state    → same shape (alias kept so the API surface is stable).
//   ?virtualize=<serverId>     → server-side session-id virtualization: every session id in
//                                the answer is wrapped as `zr~<serverId>~<id>` before it
//                                leaves the host. This closes the gap a client-side
//                                `rewriteIds: true` deep scan cannot (ids present in the
//                                answer but absent from the request and the client's known
//                                list are left untouched by the bridge).
//   ?sinceRevision=<n>&sinceFingerprint=<hash> → unchanged:true only when the revision, the
//                                representation-level fingerprint (which covers the final
//                                virtualized output, host version/build and virtualize target)
//                                all match; revision alone returns the full snapshot.
//   Anything else              → 405 (read-only; the bridge never accepts writes).
//
// Safety model (closed by default):
//   * The bridge is opt-in: nothing is registered (no HTTP route, no zen-remote declaration)
//     unless `config.remoteBridge === true` AND `config.remoteBridgeToken` is a non-empty,
//     non-whitespace string. An enabled bridge without a valid token fails closed. There is
//     no credential-free path: loopback callers must present the same Bearer token as remote
//     callers (a same-machine reverse proxy, `ssh -L` tunnel, or any local process is not
//     treated as proof of identity).
//   * Every request is screened:
//       - browser `Origin` is always refused; loopback requests that carry proxy forwarding
//         headers or a foreign/missing Host are refused even with a token (call the bridge
//         directly; a local relay is not trusted to present a loopback socket);
//       - credentials in the URL query (token, api_key, apikey, access_token, auth, bearer,
//         key — case-insensitive) are refused with 400 so credentials never land in proxy logs;
//       - only `Authorization: Bearer <remoteBridgeToken>` is accepted (constant-time
//         compare); a stray non-Bearer Authorization header is a 400;
//       - failed/missing credentials are rate-limited per source address (10 failures per
//         60s sliding window → 429 with Retry-After).
//   * The roster is built from `state` + `rt.chatOf` + `rt.activityView()` directly — never
//     from `view()`/`live()`, whose surfaces carry secrets, capability libraries, approvals,
//     pairing state and request queues. The field list below is an allowlist.
//   * The zen-remote Plugin Bridge declaration is cooperative and fail-closed: when
//     dsh-zen-remote is not installed the `inject` never fires and nothing changes; when it
//     is installed, `scope: 'server'` routes additionally require the host owner's explicit
//     consent in the zen-remote settings (its own default-off switch).
//   * String fields are length-capped and control-character-stripped before they leave
//     (remote roster fields are data, never markup or instructions). Identifiers (bot id,
//     room id, server id, session id) are validated strictly instead of being silently
//     rewritten, so the producer never emits an entry its own consumer would reject.
import { mkdirSync, readFileSync, unlinkSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto'
import { isLoopbackHost } from './api/auth.js'
import { replaceFileSync, writeFileFlushedSync } from './files.js'

const BRIDGE_PATH = '/dsbot-bridge'
const BRIDGE_ORIGIN = 'http://bridge.invalid'
const PKG = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8'))
const PROTOCOL_VERSION = 1
const MAX_STRING = 300
const MAX_ID = 128
const MAX_SERVER_ID = 128
const AUTH_WINDOW_MS = 60_000
const AUTH_FAILURE_LIMIT = 10
const AUTH_CACHE_LIMIT = 1024
// Mirrors api/auth.js QUERY_SECRET_RE: credential-looking query parameter names are refused.
const QUERY_SECRET_RE = /^(?:token|api_key|apikey|access_token|auth|bearer|key)$/i
const PROXY_HEADERS = [
  'x-forwarded-for',
  'forwarded',
  'x-real-ip',
  'x-forwarded-host',
  'x-forwarded-proto',
  'via',
  'cf-connecting-ip',
  'true-client-ip',
]
const AVATAR_SHAPE = /^[a-z][\w-]{0,31}$/
// control characters (labels, not logs) and other characters that only make sense
// in a terminal.
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f]/g
const CONTROL_CHAR = new RegExp(CONTROL_CHARS.source)
// Bare DSH session ids follow the same shape as session-follow.js addressOf().
const SESSION_ID = /^[\w-]{1,128}$/
// dsh-zen-remote 2.4+ virtual id shape, tightened: the server segment cannot carry
// whitespace/tilde and the bare id must match the real DSH session id shape.
const VIRTUAL_ID = /^zr~([^~\s]{1,128})~([\w-]{1,128})$/
const VIRTUAL_PREFIX = /^zr~/

function clean(value) {
  const text = String(value ?? '').replace(CONTROL_CHARS, '').trim()
  return text.length > MAX_STRING ? text.slice(0, MAX_STRING) : text
}

const cleanOrDrop = (value) => {
  const text = clean(value)
  return text === '' ? undefined : text
}

// Non-cleaning validators shared by the producer (`rosterView`/`virtualizeRoster`) and the
// consumer (`createTeamIdentity`). Invalid identifiers are rejected/filtered, never
// silently trimmed or rewritten into a different namespace.
function validServerId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_SERVER_ID
    && value.trim() === value
    && !/\s/.test(value)
    && !value.includes('~')
    && !CONTROL_CHAR.test(value)
}

function validId(value) {
  return typeof value === 'string'
    && value.length > 0
    && value.length <= MAX_ID
    && value === value.trim()
    && !CONTROL_CHAR.test(value)
}

function isValidSessionId(value) {
  return typeof value === 'string' && SESSION_ID.test(value)
}

export class RemoteIdentityError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RemoteIdentityError'
    this.code = code
  }
}

// ---------------------------------------------------------------------------
// Roster: the read-only mirror. Allowlist fields only.
// ---------------------------------------------------------------------------

const botIsPrivate = (rt, bot) => bot?.private === true || bot?.privacy === true
  || (typeof bot?.id === 'string' && rt.isPrivate?.(bot.id) === true)

function botEntry(rt, bot, activityView, mainBotIds) {
  const partId = rt.chatOf(bot.id)
  const activity = activityView && Object.hasOwn(activityView, bot.id) ? activityView[bot.id] : undefined
  const shape = cleanOrDrop(bot.avatar?.shape)
  // Clean first, then include a key only when it still has a value: an empty/whitespace
  // model falls back to appliedModel (and vice versa), and blank role/activity never
  // expand into explicit `undefined` fields that JSON would silently drop anyway.
  const role = cleanOrDrop(bot.role)
  const model = cleanOrDrop(bot.model) ?? cleanOrDrop(bot.appliedModel)
  const act = cleanOrDrop(activity)
  // The stable identity is `bot.id`; `sessionId` is the bot's CURRENT conversation
  // part and changes on part switches — consumers must key on `id` and follow
  // `revision`. Main-bot membership lives in `state.mainBotIds` (see store.js),
  // never on the bot record itself.
  return {
    id: bot.id,
    name: clean(bot.name),
    ...(role !== undefined ? { role } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(shape !== undefined && AVATAR_SHAPE.test(shape) ? { avatar: { shape } } : {}),
    sessionId: partId,
    ...(mainBotIds.includes(bot.id) || rt.isMain?.(bot.id) === true ? { main: true } : {}),
    ...(act !== undefined ? { activity: act } : {}),
  }
}

function roomEntry(rt, room) {
  return {
    id: room.id,
    name: clean(room.name),
    members: (Array.isArray(room.members) ? room.members : []).filter(id => validId(id)),
    sessionId: rt.sessionOfRoom ? rt.sessionOfRoom(room) : undefined,
  }
}

// Content digest over the output representation the caller actually receives:
// virtualized or bare sessionIds, host version/build, liveRevision, activity/name/model/
// members and the virtualize target. Both `sinceRevision` and this digest must match before
// the bridge answers `unchanged`, so a bare/virtualized switch or a host version/build
// change cannot be mistaken for "nothing changed".
function rosterFingerprint(roster, virtualize = null) {
  const canonical = {
    protocolVersion: roster.protocolVersion ?? null,
    revision: roster.revision ?? null,
    incarnation: roster.incarnation ?? null,
    liveRevision: roster.liveRevision ?? null,
    virtualize: virtualize ?? null,
    workspaceId: roster.workspaceId ?? null,
    host: roster.host ?? null,
    mainBotIds: roster.mainBotIds ?? [],
    bots: (roster.bots ?? []).map(bot => ({
      id: bot.id,
      name: bot.name,
      role: bot.role ?? null,
      model: bot.model ?? null,
      avatar: bot.avatar ?? null,
      sessionId: bot.sessionId ?? null,
      main: bot.main === true,
      activity: bot.activity ?? null,
    })),
    rooms: (roster.rooms ?? []).map(room => ({
      id: room.id,
      name: room.name,
      members: room.members ?? [],
      sessionId: room.sessionId ?? null,
    })),
  }
  return createHash('sha256').update(JSON.stringify(canonical)).digest('hex')
}

// Process-monotonic live epoch: `state.revision` only advances when the host saves, while
// sessionId/activity/name/privacy can change before that write. The epoch advances whenever
// the roster content digest changes; across host restarts the persisted incarnation below
// is the primary ordering key, so a wall-clock rollback cannot hide a newer snapshot.
const liveStates = new WeakMap()
let liveCounter = 0

function nextLiveRevision() {
  liveCounter = Math.max(liveCounter + 1, Date.now())
  return liveCounter
}

function liveRevisionFor(rt, digest) {
  const previous = liveStates.get(rt)
  if (previous !== undefined && previous.digest === digest) return previous.liveRevision
  const liveRevision = nextLiveRevision()
  liveStates.set(rt, { digest, liveRevision })
  return liveRevision
}

// Host incarnation (generation counter): persisted under state.remoteBridge AND in a
// small remote-bridge state file next to it so every process start / plugin reload
// increments it, even when the wall clock is rolled back (NTP correction, VM snapshot
// restore, container clock) or the team state file is deleted/reset. Consumers order
// snapshots by (incarnation, liveRevision): a newer incarnation is a newer generation
// regardless of its liveRevision, while liveRevision only orders snapshots within the
// same incarnation. Only deleting both persisted copies resets the generation, which
// consumers treat as a rewind (STALE until allowRewind/forget).
const INCARNATION_FILE = 'remote-bridge-state.json'
const incarnationByRt = new WeakMap()
const incarnationPersisted = new WeakSet()

function readIncarnationFile(rt) {
  if (typeof rt.home !== 'string' || rt.home === '') return 0
  try {
    const parsed = JSON.parse(readFileSync(join(rt.home, INCARNATION_FILE), 'utf8'))
    return Number.isInteger(parsed?.incarnation) && parsed.incarnation >= 0 ? parsed.incarnation : 0
  } catch { return 0 }
}

function writeIncarnationFile(rt, incarnation) {
  if (typeof rt.home !== 'string' || rt.home === '') return false
  const target = join(rt.home, INCARNATION_FILE)
  const temp = `${target}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`
  try {
    mkdirSync(rt.home, { recursive: true })
    writeFileFlushedSync(temp, JSON.stringify({ version: 1, incarnation }), { encoding: 'utf8' })
    // Atomic publish: a crash mid-write leaves the previous generation file intact
    // (writeFileSync in place could truncate it and reset the generation).
    replaceFileSync(temp, target)
    return true
  } catch {
    try { unlinkSync(temp) } catch { /* never created or already renamed */ }
    /* state.remoteBridge + rt.save remains the secondary persistence path */
    return false
  }
}

function bumpIncarnation(rt) {
  const cached = incarnationByRt.get(rt)
  if (cached !== undefined) return cached
  const state = rt.state !== null && typeof rt.state === 'object' ? rt.state : undefined
  const record = state?.remoteBridge !== null && typeof state?.remoteBridge === 'object' ? state.remoteBridge : undefined
  const storedState = Number.isInteger(record?.incarnation) && record.incarnation >= 0 ? record.incarnation : 0
  const next = Math.max(storedState, readIncarnationFile(rt)) + 1
  // A read-only host (another writer holds the team lock, or the state file was
  // written by a newer DS Bot) must not modify the team state or its side file.
  // The incarnation is still computed in memory so roster ordering stays meaningful.
  if (rt.readOnly?.() === undefined) {
    if (state !== undefined) state.remoteBridge = { ...(record ?? {}), incarnation: next }
    writeIncarnationFile(rt, next)
  }
  incarnationByRt.set(rt, next)
  return next
}

async function persistIncarnation(rt, { allowLoad = true } = {}) {
  if (allowLoad && incarnationByRt.get(rt) === undefined
    && typeof rt.hasLoaded === 'function' && !rt.hasLoaded() && typeof rt.load === 'function') {
    try { await rt.load() } catch { /* fall through to the current in-memory state */ }
  }
  // The load may have discovered another host's lock or a file written by a newer
  // DS Bot (making this host read-only): re-check AFTER loading before any write.
  if (rt.readOnly?.() !== undefined) return incarnationByRt.get(rt)
  const incarnation = bumpIncarnation(rt)
  if (incarnationPersisted.has(rt)) return incarnation
  if (typeof rt.save !== 'function') {
    incarnationPersisted.add(rt)
    return incarnation
  }
  try {
    const result = await rt.save()
    // A skipped save (read-only/stuck store, or an adopted state superseding the
    // write) did not persist state.remoteBridge. Leave the bookmark unset so a
    // later persist retries instead of trusting a write that never happened.
    if (result?.skipped === undefined) incarnationPersisted.add(rt)
  } catch { /* a failed save stays unmarked and is retried by the next persist */ }
  return incarnation
}

// Adopting another host's state (or its lock being taken over) replaces
// state.remoteBridge from what is on disk and changes who may write, so the
// cached incarnation bookkeeping is stale. Recompute a fresh generation from the
// adopted state/file and save it again. Both hooks may fire in the same turn, so
// coalesce them into one microtask.
const repersistQueued = new WeakSet()
function scheduleIncarnationRepersist(rt) {
  if (repersistQueued.has(rt)) return
  repersistQueued.add(rt)
  queueMicrotask(() => {
    repersistQueued.delete(rt)
    incarnationByRt.delete(rt)
    incarnationPersisted.delete(rt)
    void persistIncarnation(rt, { allowLoad: false }).catch(() => {})
  })
}

// The answer. `prune` keeps this honest: adding a field here is a reviewed decision, not a
// side effect of `view()` growing.
export function rosterView(rt) {
  const state = rt.state ?? {}
  const activityView = typeof rt.activityView === 'function' ? rt.activityView() : {}
  const mainBotIds = (Array.isArray(state.mainBotIds) ? state.mainBotIds : []).filter(id => validId(id))
  const allBots = Object.values(state.bots ?? {}).filter(bot => bot && typeof bot === 'object')
  // Match every host privacy marker: legacy private, privacy flag and rt.isPrivate.
  const privateIds = new Set(allBots.filter(bot => botIsPrivate(rt, bot)).map(bot => bot.id))
  const bots = allBots
    .filter(bot => validId(bot.id))
    .filter(bot => !botIsPrivate(rt, bot)) // private bots are not discoverable cross-machine
    .map(bot => botEntry(rt, bot, activityView, mainBotIds))
    // Producer/consumer consistency: entries whose sessionId the identity map would reject
    // are never emitted (they would make the whole snapshot fail BAD_ROSTER).
    .filter(bot => isValidSessionId(bot.sessionId))
  // Visibility consistency: ids left over from manual edits (deleted or private
  // bots) must not leak through mainBotIds or room membership either.
  const visibleIds = new Set(bots.map(bot => bot.id))
  const rooms = Object.values(state.rooms ?? {})
    .filter(room => room && typeof room === 'object' && validId(room.id))
    // A room that involves a private Bot (or is itself privacy-scoped) is hidden
    // whole — keeping the room with members stripped still leaked its name and
    // live sessionId across the bridge.
    .filter(room => {
      if (rt.isPrivate?.(room.id) === true) return false
      if (!Array.isArray(room.members)) return true
      return !room.members.some(id => privateIds.has(id) || (typeof id === 'string' && rt.isPrivate?.(id) === true))
    })
    .map(room => roomEntry(rt, room))
    .filter(room => isValidSessionId(room.sessionId))
    .map(room => ({ ...room, members: room.members.filter(id => visibleIds.has(id)) }))
  const workspaceId = cleanOrDrop(state.workspaceId)
  const build = cleanOrDrop(process.env.DS_BOT_APP_VERSION)
  const incarnation = bumpIncarnation(rt)
  const base = {
    protocolVersion: PROTOCOL_VERSION,
    revision: state.revision,
    incarnation,
    ...(workspaceId !== undefined ? { workspaceId } : {}),
    host: {
      app: 'ds-bot',
      version: clean(PKG.version),
      ...(build !== undefined ? { build } : {}),
    },
    mainBotIds: mainBotIds.filter(id => visibleIds.has(id)),
    bots,
    rooms,
  }
  const digest = createHash('sha256').update(JSON.stringify(base)).digest('hex')
  const liveRevision = liveRevisionFor(rt, digest)
  const roster = {
    protocolVersion: base.protocolVersion,
    revision: base.revision,
    incarnation,
    liveRevision,
    ...(base.workspaceId !== undefined ? { workspaceId: base.workspaceId } : {}),
    host: base.host,
    mainBotIds: base.mainBotIds,
    bots: base.bots,
    rooms: base.rooms,
  }
  return { ...roster, fingerprint: rosterFingerprint(roster, null) }
}

// ---------------------------------------------------------------------------
// Server-side session-id virtualization (`?virtualize=<serverId>`)
// ---------------------------------------------------------------------------

export function virtualizeRoster(roster, serverId) {
  if (!validServerId(serverId)) {
    throw new RemoteIdentityError('BAD_SERVER', 'virtualize server id must be non-empty, without whitespace, control characters or "~", and at most 128 characters')
  }
  const wrap = value => {
    if (typeof value !== 'string' || value === '') {
      throw new RemoteIdentityError('BAD_ROSTER', 'roster entries need a non-empty string sessionId to virtualize')
    }
    if (VIRTUAL_PREFIX.test(value)) {
      const match = VIRTUAL_ID.exec(value)
      if (!match || match[1] !== serverId) {
        throw new RemoteIdentityError('BAD_ROSTER', `session id "${value}" is malformed or virtualized for another server; use its own server id`)
      }
      return value
    }
    if (!isValidSessionId(value)) {
      throw new RemoteIdentityError('BAD_ROSTER', `session id "${value}" is not a valid bare session id`)
    }
    return `zr~${serverId}~${value}`
  }
  const bots = (roster.bots ?? []).map(bot => ({ ...bot, sessionId: wrap(bot.sessionId) }))
  const rooms = (roster.rooms ?? []).map(room => ({ ...room, sessionId: wrap(room.sessionId) }))
  const wrapped = { ...roster, bots, rooms }
  // Recompute over the final (virtualized) representation; the fingerprint therefore covers
  // the virtualize target and the host fields too.
  return { ...wrapped, fingerprint: rosterFingerprint(wrapped, serverId) }
}

// The identity map stores bare session ids so a virtualized and a bare roster
// of the same team produce the same state and diff. A `zr~` id must name the
// server it was followed for; anything else is a malformed or cross-server id.
// Bare ids must match the real DSH session id shape (no nested zr~, newline,
// whitespace, tilde or control characters).
function normalizeSessionId(serverId, value) {
  if (typeof value !== 'string' || value === '') {
    throw new RemoteIdentityError('BAD_ROSTER', 'roster entries must carry a non-empty sessionId')
  }
  if (VIRTUAL_PREFIX.test(value)) {
    const match = VIRTUAL_ID.exec(value)
    if (!match || match[1] !== serverId) {
      throw new RemoteIdentityError('BAD_ROSTER', `sessionId "${value}" is not virtualized for server "${serverId}"`)
    }
    return match[2]
  }
  if (!isValidSessionId(value)) {
    throw new RemoteIdentityError('BAD_ROSTER', `sessionId "${value}" is not a valid bare session id`)
  }
  return value
}

function virtualSessionId(serverId, sessionId, virtualize) {
  if (!validServerId(serverId)) {
    throw new RemoteIdentityError('BAD_SERVER', 'serverId must be non-empty, without whitespace, control characters or "~", and at most 128 characters')
  }
  if (!isValidSessionId(sessionId)) {
    throw new RemoteIdentityError('BAD_ROSTER', `sessionId "${sessionId}" is not a valid bare session id`)
  }
  return virtualize === true ? `zr~${serverId}~${sessionId}` : sessionId
}

// ---------------------------------------------------------------------------
// Identity map: stable {serverId, botId} keys over changing part session ids.
// Consumed by the controlling side (and by tests). Mapping failures throw —
// guessing an id is the one unrecoverable mistake here: a wrong guess routes a
// message into an archived conversation part.
// ---------------------------------------------------------------------------

const normalizedIncarnation = value => Number.isInteger(value) && value >= 0 ? value : undefined

// Lexicographic ordering of (incarnation, liveRevision): a newer incarnation is a
// newer generation regardless of its liveRevision (host restart + clock rollback),
// while liveRevision only orders snapshots once the incarnations match (or both
// sides are legacy snapshots carrying none). Returns 1/0/-1, or null when the two
// sides cannot be compared (missing ordering fields).
function compareGeneration(aInc, aLive, bInc, bLive) {
  if (aInc !== undefined && bInc !== undefined) {
    if (aInc !== bInc) return aInc > bInc ? 1 : -1
    if (aLive !== undefined && bLive !== undefined) return aLive === bLive ? 0 : (aLive > bLive ? 1 : -1)
    return null
  }
  if (aInc !== undefined) return 1
  if (bInc !== undefined) return -1
  if (aLive !== undefined && bLive !== undefined) return aLive === bLive ? 0 : (aLive > bLive ? 1 : -1)
  return null
}

export function createTeamIdentity() {
  /** serverId → { revision, incarnation, liveRevision, fingerprint, bots: Map, rooms: Map, stale, staleReason, staleKind, staleFloorIncarnation, staleFloorLiveRevision } */
  const teams = new Map()

  const snapshotOf = serverId => {
    let team = teams.get(serverId)
    if (team === undefined) {
      team = {
        revision: -1, incarnation: undefined, liveRevision: undefined, fingerprint: undefined, bots: new Map(), rooms: new Map(),
        stale: false, staleReason: undefined, staleKind: undefined, staleFloorIncarnation: undefined, staleFloorLiveRevision: undefined,
      }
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
      if (!validId(bot.id)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'every bot entry needs a valid non-empty string id')
      }
      if (typeof bot.name !== 'string') {
        throw new RemoteIdentityError('BAD_ROSTER', `bot "${bot.id}" must carry a string name`)
      }
      if (bots.has(bot.id)) throw new RemoteIdentityError('BAD_ROSTER', `duplicate bot id "${bot.id}"`)
      bots.set(bot.id, { sessionId: normalizeSessionId(serverId, bot.sessionId), name: bot.name })
    }
    const rooms = new Map()
    for (const room of roster.rooms) {
      if (!room || typeof room !== 'object' || Array.isArray(room)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'every room entry must be an object')
      }
      if (!validId(room.id)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'every room entry needs a valid non-empty string id')
      }
      if (typeof room.name !== 'string') {
        throw new RemoteIdentityError('BAD_ROSTER', `room "${room.id}" must carry a string name`)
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

  // Ordering for a barrier (incarnation, liveRevision) pair. A pair carrying an
  // incarnation outranks one without; otherwise present components outrank
  // missing ones and values compare numerically. Pairs are compared as a whole:
  // taking a per-dimension max would combine one incarnation's counter with
  // another generation's live epoch (e.g. inc 2 with the pre-restart
  // liveRevision), trapping every snapshot of the new incarnation behind an
  // unreachable floor.
  const compareBarrierPair = (aInc, aLive, bInc, bLive) => {
    const aHasInc = Number.isInteger(aInc)
    const bHasInc = Number.isInteger(bInc)
    if (aHasInc !== bHasInc) return aHasInc ? 1 : -1
    if (aHasInc && aInc !== bInc) return aInc > bInc ? 1 : -1
    const aHasLive = Number.isInteger(aLive)
    const bHasLive = Number.isInteger(bLive)
    if (aHasLive !== bHasLive) return aHasLive ? 1 : -1
    if (aHasLive && aLive !== bLive) return aLive > bLive ? 1 : -1
    return 0
  }

  const markStale = (team, reason, { kind = 'conflict', floorLiveRevision, floorIncarnation } = {}) => {
    team.stale = true
    team.staleReason = reason
    team.staleKind = kind
    // The barrier is ONE lexicographic (incarnation, liveRevision) pair kept as
    // the maximum over the existing barrier, the followed generation and the
    // snapshot that triggered this call. Both fields always move together.
    let inc = normalizedIncarnation(team.staleFloorIncarnation)
    let live = Number.isInteger(team.staleFloorLiveRevision) ? team.staleFloorLiveRevision : undefined
    for (const [cInc, cLive] of [[team.incarnation, team.liveRevision], [floorIncarnation, floorLiveRevision]]) {
      if (!Number.isInteger(cInc) && !Number.isInteger(cLive)) continue
      if (compareBarrierPair(cInc, cLive, inc, live) > 0) {
        inc = Number.isInteger(cInc) ? cInc : undefined
        live = Number.isInteger(cLive) ? cLive : undefined
      }
    }
    team.staleFloorIncarnation = Number.isInteger(inc) ? inc : undefined
    team.staleFloorLiveRevision = Number.isInteger(live) ? live : undefined
  }

  // Whether a snapshot is strictly beyond the stale barrier. A higher incarnation
  // always clears a conflict/rewind barrier (even if its wall-clock liveRevision
  // went backwards); within the same incarnation a higher liveRevision is required.
  const beyondStaleFloor = (team, rosterInc, rosterLive) => {
    const floorInc = team.staleFloorIncarnation
    const floorLive = team.staleFloorLiveRevision
    if (!Number.isInteger(floorInc) && !Number.isInteger(floorLive)) return true
    if (Number.isInteger(floorInc)) {
      if (rosterInc === undefined) return false
      if (rosterInc !== floorInc) return rosterInc > floorInc
      if (Number.isInteger(floorLive)) return rosterLive !== undefined && rosterLive > floorLive
      return true
    }
    return rosterLive !== undefined && rosterLive > floorLive
  }

  const resyncMessage = (serverId, team) => `team "${serverId}" is awaiting resynchronization (${team.staleReason ?? 'snapshot conflict'}); re-follow a newer full snapshot or call forget(${JSON.stringify(serverId)}) then re-discover`

  const accept = (team, roster, next) => {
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
    team.incarnation = normalizedIncarnation(roster.incarnation)
    team.liveRevision = Number.isInteger(roster.liveRevision) ? roster.liveRevision : undefined
    team.fingerprint = typeof roster.fingerprint === 'string' && roster.fingerprint !== '' ? roster.fingerprint : undefined
    team.stale = false
    team.staleReason = undefined
    team.staleKind = undefined
    team.staleFloorIncarnation = undefined
    team.staleFloorLiveRevision = undefined
    return { changed, revision: roster.revision }
  }

  return {
    /** Follow one roster answer. Returns the changed bot ids (part moves, renames, joins). */
    follow(serverId, roster, options = {}) {
      if (!validServerId(serverId)) {
        throw new RemoteIdentityError('BAD_SERVER', 'serverId must be non-empty, without whitespace, control characters or "~", and at most 128 characters')
      }
      if (!roster || typeof roster !== 'object' || !Number.isInteger(roster.revision) || roster.revision < 0) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster must carry a non-negative integer revision')
      }
      const allowRewind = options?.allowRewind === true
      const rosterInc = normalizedIncarnation(roster.incarnation)
      if (roster.incarnation !== undefined && rosterInc === undefined) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster incarnation must be a non-negative integer')
      }
      const rosterLive = Number.isInteger(roster.liveRevision) ? roster.liveRevision : undefined
      const rosterFp = typeof roster.fingerprint === 'string' && roster.fingerprint !== '' ? roster.fingerprint : undefined
      // An `{ unchanged: true }` answer carries no members by shape — replaying it
      // must match both the followed revision AND the followed representation
      // fingerprint (and incarnation/live epoch when both sides carry one); never
      // fall through to the diff, whose removal sweep would wipe the map.
      if (roster.unchanged === true) {
        const existing = teams.get(serverId)
        if (existing === undefined || existing.revision !== roster.revision) {
          throw new RemoteIdentityError('BAD_ROSTER', `unchanged answer claims revision ${roster.revision} but the followed team is at ${existing?.revision ?? 'nothing'}`)
        }
        if (existing.stale) throw new RemoteIdentityError('STALE', resyncMessage(serverId, existing))
        if (rosterFp === undefined || existing.fingerprint === undefined || existing.fingerprint !== rosterFp) {
          throw new RemoteIdentityError('BAD_ROSTER', `unchanged answer does not match the fingerprint of the followed snapshot for "${serverId}"; fetch a full roster and follow it`)
        }
        if (rosterInc !== undefined && existing.incarnation !== undefined && rosterInc !== existing.incarnation) {
          throw new RemoteIdentityError('BAD_ROSTER', `unchanged answer claims incarnation ${rosterInc} but the followed snapshot is at ${existing.incarnation}; fetch a full roster and follow it`)
        }
        if (rosterLive !== undefined && existing.liveRevision !== undefined && rosterLive !== existing.liveRevision) {
          throw new RemoteIdentityError('BAD_ROSTER', `unchanged answer claims liveRevision ${rosterLive} but the followed snapshot is at ${existing.liveRevision}; fetch a full roster and follow it`)
        }
        return { changed: [], revision: roster.revision }
      }
      if (!Array.isArray(roster.bots) || !Array.isArray(roster.rooms)) {
        throw new RemoteIdentityError('BAD_ROSTER', 'roster must carry bots and rooms arrays')
      }
      // Validate every entry, id uniqueness, name type and sessionId shape before touching
      // `teams`: an invalid answer must not leave a snapshot or wipe a member.
      const next = normalizeEntries(serverId, roster)
      const team = snapshotOf(serverId)
      if (team.revision >= 0) {
        // (incarnation, liveRevision): newer incarnation is a newer generation
        // regardless of liveRevision; liveRevision orders within one incarnation.
        const cmp = compareGeneration(rosterInc, rosterLive, team.incarnation, team.liveRevision)
        // A persisted revision rewind (remote reinstalled/reset/restored from an old
        // backup) is never silently rewound: mark the cache as awaiting resync so
        // resolveBot/resolveRoom stop handing out archived part ids, and name the
        // recovery path explicitly.
        if (roster.revision < team.revision) {
          if (allowRewind) return accept(team, roster, next)
          // A strictly older live epoch alongside a lower revision within the SAME
          // incarnation is a delayed in-flight poll from before the last normal
          // save: ignore it instead of poisoning a healthy cache. A lower
          // incarnation or a higher/missing live epoch can be a reset/rewind, so it
          // must raise the barrier instead of being ignored.
          const sameGeneration = rosterInc === team.incarnation
            || (rosterInc === undefined && team.incarnation === undefined)
          const delayed = sameGeneration && rosterLive !== undefined
            && Number.isInteger(team.liveRevision) && rosterLive < team.liveRevision
          if (team.stale) {
            // The reset snapshot itself cannot be accepted while stale, but when it
            // is not the older delayed poll it must raise the stale floor so a
            // later pre-reset snapshot (e.g. rev8/live101 after a rev2/live5000
            // reset) cannot clear the barrier and overwrite the cache.
            if (!delayed) {
              markStale(team, `roster revision rewound from ${team.revision} to ${roster.revision}`, { kind: 'rewind', floorLiveRevision: rosterLive, floorIncarnation: rosterInc })
            }
            throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
          }
          if (delayed) return { changed: [], revision: team.revision }
          markStale(team, `roster revision rewound from ${team.revision} to ${roster.revision}`, { kind: 'rewind', floorLiveRevision: rosterLive, floorIncarnation: rosterInc })
          throw new RemoteIdentityError('STALE', `roster revision ${roster.revision} is older than the followed ${team.revision}; the remote team was reset or restored from an older backup — call forget(${JSON.stringify(serverId)}) then re-discover, or pass { allowRewind: true } to accept the reset snapshot`)
        }
        if (roster.revision === team.revision) {
          const identical = sameMembers(team.bots, next.bots) && sameMembers(team.rooms, next.rooms)
          if (team.stale) {
            if (allowRewind) return accept(team, roster, next)
            // A rewind barrier must never be cleared by a delayed pre-reset
            // snapshot at the same persisted revision, even when its live epoch
            // is higher than the followed one. A strictly newer incarnation is a
            // new generation and may recover it; only forget/allowRewind recovers
            // a same-generation rewind barrier.
            if (team.staleKind === 'rewind' && (team.incarnation !== undefined || team.staleFloorIncarnation !== undefined)) {
              const rewindInc = team.incarnation ?? team.staleFloorIncarnation
              if (rosterInc === undefined || rosterInc <= rewindInc) throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
            } else if (team.staleKind === 'rewind') {
              throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
            }
            if (!beyondStaleFloor(team, rosterInc, rosterLive) || cmp !== 1) throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
            return accept(team, roster, next)
          }
          if (identical) {
            if (cmp === -1) {
              // Out-of-order replay of an older snapshot with identical content: keep the
              // followed generation/live epoch/fingerprint, never move them backwards.
              return { changed: [], revision: roster.revision }
            }
            if (cmp === 1) {
              // A newer incarnation (host restart, even with a rolled-back wall
              // clock) or a newer liveRevision within this incarnation: adopt it
              // (and the new representation fingerprint) without wiping members.
              team.incarnation = rosterInc
              if (rosterLive !== undefined) team.liveRevision = rosterLive
              if (rosterFp !== undefined) team.fingerprint = rosterFp
              return { changed: [], revision: roster.revision }
            }
            // Idempotent confirmation of the same content; adopt the new representation
            // fingerprint / live epoch (bare ↔ virtualized, or a fresh live epoch). Never
            // mix a newer fingerprint with an older liveRevision: once the team has a live
            // epoch, an answer without one cannot advance its representation.
            if (rosterLive !== undefined || team.liveRevision === undefined) {
              if (rosterLive !== undefined) team.liveRevision = rosterLive
              if (rosterInc !== undefined) team.incarnation = rosterInc
              if (rosterFp !== undefined) team.fingerprint = rosterFp
            }
            return { changed: [], revision: roster.revision }
          }
          // Same persisted revision, different content. The host can change live fields
          // before its async save bumps state.revision; (incarnation, liveRevision) orders those.
          if (cmp === 1) return accept(team, roster, next)
          if (cmp === -1) {
            throw new RemoteIdentityError('STALE', `roster snapshot (incarnation ${rosterInc ?? 'none'}, liveRevision ${rosterLive ?? 'none'}) is older than the followed (incarnation ${team.incarnation ?? 'none'}, liveRevision ${team.liveRevision ?? 'none'}) at revision ${roster.revision}; the snapshot is out of order — re-read the roster and follow the newest snapshot`)
          }
          // Equal generation/live epoch with different content, or no ordering info at
          // all: a conflict. Mark for resync so resolve* cannot keep returning the old part.
          markStale(team, `same-revision snapshot conflict at revision ${roster.revision}`, { kind: 'conflict', floorLiveRevision: rosterLive, floorIncarnation: rosterInc })
          // A content conflict is an ordering/resync condition, same as a rewind:
          // report STALE so callers handle both with one recovery path.
          throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
        }
        // roster.revision > team.revision: a newer persisted snapshot — accept (and clear
        // any stale marker from a previous conflict/rewind), unless it still sits at or
        // below the stale barrier (incarnation/live floor), or is a delayed pre-reset
        // poll that moved live backwards within the same generation.
        if (team.stale && !allowRewind) {
          if (team.staleKind === 'rewind') {
            // Same rule as the same-revision branch: a rewind barrier is recovered
            // only by a strictly newer incarnation (or forget/allowRewind). Even
            // when the followed snapshot was legacy (no incarnation), the barrier's
            // incarnation floor still blocks same-generation snapshots.
            const rewindInc = team.incarnation ?? team.staleFloorIncarnation
            if (rewindInc !== undefined && (rosterInc === undefined || rosterInc <= rewindInc)) {
              throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
            }
          }
          if (!beyondStaleFloor(team, rosterInc, rosterLive)) throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
        }
        if (cmp === -1) {
          // A delayed snapshot from before an accepted reset/restart (higher persisted
          // revision but older generation or older live epoch) must not overwrite the
          // reset cache.
          return { changed: [], revision: team.revision }
        }
      }
      return accept(team, roster, next)
    },

    /** Resolve a bot's current part session. Throws instead of guessing. */
    resolveBot(serverId, botId, { expectRevision, virtualize } = {}) {
      const team = teams.get(serverId)
      if (team !== undefined && team.stale) throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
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
      if (team !== undefined && team.stale) throw new RemoteIdentityError('STALE', resyncMessage(serverId, team))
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

    liveRevision(serverId) {
      return teams.get(serverId)?.liveRevision ?? -1
    },

    forget(serverId) {
      teams.delete(serverId)
    },
  }
}

// ---------------------------------------------------------------------------
// HTTP surface (GET-only, opt-in, Bearer token required for every caller)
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

// Constant-time comparison over fixed-width SHA-256 digests: hashing both sides first
// hides the raw token length from the comparison (no length side channel), then
// timingSafeEqual compares equal-length 32-byte buffers. Presented must be non-empty.
export function tokenDigest(value) {
  return createHash('sha256').update(Buffer.from(String(value ?? ''), 'utf8')).digest()
}
export function tokenMatches(presented, expected) {
  const presentedBytes = Buffer.from(String(presented ?? ''), 'utf8')
  const expectedBytes = Buffer.from(String(expected ?? ''), 'utf8')
  if (presentedBytes.length === 0 || expectedBytes.length === 0) return false
  return timingSafeEqual(tokenDigest(presented), tokenDigest(expected))
}

const loopbackHostHeader = (host) => typeof host === 'string' && isLoopbackHost(host)

// Peer-address loopback test, aligned with the Host check: strip the IPv4-mapped IPv6
// prefix / brackets, then treat 127.0.0.0/8 (not just .1) and ::1 as loopback. The same
// isLoopbackHost helper powers both decisions.
// Minimum bridge token length: short secrets make the per-address rate limit the
// only barrier, so an enabled bridge refuses to mount/answer with a weak token.
export const MIN_BRIDGE_TOKEN_CHARS = 12
export function validBridgeToken(value) {
  if (typeof value !== 'string') return null
  const token = value.trim()
  return token.length >= MIN_BRIDGE_TOKEN_CHARS ? token : null
}

function isLoopbackPeer(address) {
  let value = String(address ?? '').trim().toLowerCase()
  if (value.startsWith('[') && value.endsWith(']')) value = value.slice(1, -1)
  // Dotted IPv4-mapped IPv6: ::ffff:127.x.x.x
  if (value.startsWith('::ffff:')) {
    const mapped = value.slice('::ffff:'.length)
    if (/^\d+\.\d+\.\d+\.\d+$/.test(mapped)) return isLoopbackHost(mapped)
  }
  if (isLoopbackHost(value)) return true
  if (!value.includes(':')) return false
  // Expand an IPv6 address (including ::1, 0:0:0:0:0:0:0:1 and hex-mapped
  // ::ffff:7f00:1) into its eight 16-bit groups and recognize the loopback and
  // IPv4-mapped 127.0.0.0/8 ranges.
  const halves = value.split('::')
  if (halves.length > 2) return false
  const head = halves[0] === '' ? [] : halves[0].split(':')
  const tail = halves.length === 2 && halves[1] !== '' ? halves[1].split(':') : []
  const missing = 8 - head.length - tail.length
  if (halves.length === 1 ? head.length !== 8 : missing < 0) return false
  const groups = []
  for (const part of [...head, ...Array(halves.length === 2 ? missing : 0).fill('0'), ...tail]) {
    if (!/^[0-9a-f]{1,4}$/.test(part)) return false
    groups.push(Number.parseInt(part, 16))
  }
  if (groups.length !== 8) return false
  const zeroPrefix = groups.slice(0, 5).every(group => group === 0)
  if (zeroPrefix && groups[5] === 0 && groups[6] === 0 && groups[7] === 1) return true
  if (zeroPrefix && groups[5] === 0xffff) return (groups[6] >> 8) === 127
  return false
}

export function createBridgeHandler(rt, options = {}) {
  const clock = typeof options.now === 'function' ? options.now : Date.now
  const compareTokens = typeof options.compareTokens === 'function' ? options.compareTokens : tokenMatches
  // Per-source-address sliding-window failure tracker (mirrors api/auth.js
  // AUTH_WINDOW_MS/AUTH_FAILURE_LIMIT). Kept per handler (the handler is mounted once).
  const authAttempts = new Map()
  const pruneAttempts = (now) => {
    for (const [address, times] of authAttempts) {
      const live = times.filter(at => now - at < AUTH_WINDOW_MS)
      if (live.length === 0) authAttempts.delete(address)
      else authAttempts.set(address, live)
    }
  }
  const authRateLimited = (address, now) => {
    const times = authAttempts.get(address)
    if (!times || times.length < AUTH_FAILURE_LIMIT) return null
    return Math.max(1, AUTH_WINDOW_MS - (now - (times[0] ?? now)))
  }
  const recordAuthFailure = (address, now) => {
    pruneAttempts(now)
    const times = authAttempts.get(address) ?? []
    if (!authAttempts.has(address) && authAttempts.size >= AUTH_CACHE_LIMIT) {
      authAttempts.delete(authAttempts.keys().next().value)
    }
    times.push(now)
    authAttempts.set(address, times)
  }

  function screenRequest(req, url) {
    /** undefined = pass; otherwise { status, body, headers? } */
    const cfg = rt.config ?? {}
    // Closed by default: the handler itself fails closed too (the route is only mounted
    // when install() sees the same two conditions), so a direct call can never reach the
    // roster without an explicit opt-in and a valid token.
    if (cfg.remoteBridge !== true) {
      return { status: 403, body: { error: 'disabled', message: 'The remote bridge is closed by default; set remoteBridge: true and remoteBridgeToken to enable it.' } }
    }
    const token = validBridgeToken(cfg.remoteBridgeToken)
    if (token === null) {
      return { status: 403, body: { error: 'misconfigured', message: 'remoteBridge is enabled but remoteBridgeToken is missing or invalid; the bridge fails closed.' } }
    }
    for (const name of url.searchParams.keys()) {
      if (QUERY_SECRET_RE.test(name)) {
        return { status: 400, body: { error: 'token-in-query', message: 'Send the bridge token as `Authorization: Bearer <token>`; query credentials leak into proxy logs.' } }
      }
    }
    const headers = req.headers ?? {}
    // A browser `Origin` header is refused in every mode — it is how a cross-site page
    // reaches a same-machine API, with or without a token. Simple cross-site GETs omit
    // Origin but carry Sec-Fetch-Site; reject those before they can exhaust the auth
    // failure rate limit for loopback callers.
    const fetchSite = typeof headers['sec-fetch-site'] === 'string' ? headers['sec-fetch-site'].trim().toLowerCase() : ''
    if (headers.origin !== undefined || fetchSite === 'cross-site' || fetchSite === 'same-site') {
      return { status: 403, body: { error: 'cross-origin', message: 'The bridge refuses browser cross-origin requests; call it from the same machine or a paired client.' } }
    }
    const remoteAddress = String(req.socket?.remoteAddress ?? '')
    const loopbackPeer = isLoopbackPeer(remoteAddress)
    // A loopback socket is not identity: a browser relayed through DNS rebinding or a
    // local reverse proxy shows up as loopback with one of these markers. Even with a
    // token, such a relayed loopback request is refused — call the bridge directly.
    const relayMarkers = PROXY_HEADERS.some(name => headers[name] !== undefined)
      || !loopbackHostHeader(headers.host)
    if (loopbackPeer && relayMarkers) {
      return { status: 403, body: { error: 'proxied-loopback', message: 'A loopback request carrying a proxy forwarding header or foreign Host is refused; call the bridge directly with Authorization: Bearer <token>.' } }
    }
    const now = clock()
    pruneAttempts(now)
    const retryAfterMs = authRateLimited(remoteAddress, now)
    if (retryAfterMs !== null) {
      return {
        status: 429,
        headers: { 'retry-after': String(Math.ceil(retryAfterMs / 1000)) },
        body: { error: 'auth-rate-limited', message: 'Too many failed authentication attempts; retry later.', retryAfterMs },
      }
    }
    const authorization = typeof headers.authorization === 'string' ? headers.authorization.trim() : ''
    // Any Authorization header that is not a Bearer credential is a caller mistake, not a
    // wrong token. (Without a valid configured token the bridge already failed closed.)
    if (authorization !== '' && !/^Bearer\s+/i.test(authorization)) {
      // A malformed scheme is still a failed credential: count it toward the per-address
      // limit and answer 400 (429 once the window is exhausted, enforced above).
      recordAuthFailure(remoteAddress, now)
      return { status: 400, body: { error: 'bad-authorization', message: 'Use `Authorization: Bearer <token>`.' } }
    }
    const presented = authorization.replace(/^Bearer\s+/i, '').trim()
    if (presented === '' || !compareTokens(presented, token)) {
      recordAuthFailure(remoteAddress, now)
      return { status: 401, body: { error: 'unauthorized', message: 'Missing or wrong Bearer token.' } }
    }
    return undefined
  }

  return async function bridgeHandler(req, res) {
    try {
      // A malformed request URL (not starting with "/", control chars, protocol-relative or
      // backslash-smuggled host) is a client mistake, not a host failure: answer 400 instead
      // of the generic 500. A leading "//" is a protocol-relative URL and rejected up front.
      const rawUrl = String(req.url ?? '/')
      if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
        writeJson(res, 400, { error: 'bad-request', message: 'The bridge only answers same-origin paths.' })
        return
      }
      let url
      try {
        url = new URL(rawUrl, BRIDGE_ORIGIN)
      } catch {
        writeJson(res, 400, { error: 'bad-request', message: 'Malformed request URL.' })
        return
      }
      // `new URL` treats "/\evil.test/..." as protocol-relative; require that the parsed URL
      // stayed on the fixed bridge origin (this also covers backslash-smuggled hosts).
      if (url.origin !== BRIDGE_ORIGIN) {
        writeJson(res, 400, { error: 'bad-request', message: 'The bridge only answers same-origin paths.' })
        return
      }
      if (!url.pathname.startsWith(`${BRIDGE_PATH}/`) && url.pathname !== BRIDGE_PATH) {
        writeJson(res, 404, { error: 'not-found' })
        return
      }
      // Run the fail-closed screen before the method check: disabled/misconfigured
      // hosts, query credentials, cross-origin requests and rate limits must be
      // refused identically for every HTTP method.
      const screened = screenRequest(req, url)
      if (screened !== undefined) {
        writeJson(res, screened.status, screened.body, screened.headers)
        return
      }
      if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
        writeJson(res, 405, { error: 'read-only', message: 'the bridge serves GET discovery only; writes are refused by design' }, { allow: 'GET' })
        return
      }
      const route = url.pathname.slice(BRIDGE_PATH.length).replace(/\/+$/, '')
      // Only the two declared discovery routes are served; the bare prefix
      // (/dsbot-bridge or /dsbot-bridge/) and every other path are 404.
      if (route !== '/roster' && route !== '/state') {
        writeJson(res, 404, { error: 'not-found', message: `unknown bridge route ${route}` })
        return
      }
      // A headless host (no browser has polled yet) or the read-only follower of a
      // two-process setup only sees disk state after a refresh — without this, the
      // bridge would answer an empty roster or a stale privacy state.
      await rt.refresh?.()
      // Make sure the incarnation counter is persisted before the first answer;
      // a crash before this write could otherwise reuse the same epoch.
      await persistIncarnation(rt)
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
      // representation-level fingerprint must match too: live fields (sessionId,
      // privacy, activity), host version/build and the virtualize target are covered,
      // so revision equality alone cannot prove `unchanged`.
      const rawSince = url.searchParams.get('sinceRevision')
      const sinceRevision = rawSince !== null && rawSince.trim() !== '' ? Number(rawSince) : NaN
      const rawSinceFingerprint = url.searchParams.get('sinceFingerprint')
      const sinceFingerprint = rawSinceFingerprint !== null && rawSinceFingerprint.trim() !== '' ? rawSinceFingerprint.trim() : ''
      const unchanged = Number.isFinite(sinceRevision) && sinceRevision === roster.revision
        && sinceFingerprint !== '' && sinceFingerprint === roster.fingerprint
      writeJson(res, 200, unchanged
        ? { unchanged: true, revision: roster.revision, incarnation: roster.incarnation, liveRevision: roster.liveRevision, fingerprint: roster.fingerprint }
        : roster)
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
        // The refusal guard sits inside setup too: a Cordis effect may run its setup
        // later than this inject callback, so an outer catch alone would miss a throw
        // from zenRemote.bridge at that later point.
        try {
          const dispose = zenRemote.bridge(declaration)
          return typeof dispose === 'function' ? dispose : undefined
        } catch (error) {
          // A zen-remote version that rejects the declaration must not break the host.
          rt.warn?.('ds-bot: zen-remote bridge declaration refused: %s', error?.message ?? error)
          return undefined
        }
      }, 'ds-bot: zen-remote bridge declaration')
    } catch (error) {
      // Registration itself failing must not break the host either.
      rt.warn?.('ds-bot: zen-remote bridge declaration refused: %s', error?.message ?? error)
    }
  })
}

export function install(rt) {
  const { ctx } = rt
  const cfg = rt.config ?? {}
  // One switch, checked once: the bridge is closed by default. With remoteBridge not
  // explicitly true the host neither registers the HTTP route nor declares the
  // zen-remote bridge. Enabling it requires a valid token; a missing/blank/non-string
  // token fails closed (nothing is registered) instead of exposing a token-free route.
  if (cfg.remoteBridge !== true) return
  const token = validBridgeToken(cfg.remoteBridgeToken)
  if (token === null) {
    rt.warn?.('ds-bot: remote bridge is enabled but remoteBridgeToken is missing or invalid; the bridge stays unmounted')
    return
  }

  const handler = createBridgeHandler(rt)
  // Persist the incremented incarnation as soon as the store has loaded, so a
  // restart cannot reuse the previous generation even if no request arrives yet.
  if (typeof rt.onLoad === 'function') {
    rt.onLoad(() => persistIncarnation(rt, { allowLoad: false }))
  }
  // Adopting another host's state replaces state.remoteBridge and a lock
  // takeover changes which host may persist it: re-assert a fresh incarnation
  // afterwards so the side file and the saved state cannot drift apart.
  if (typeof rt.onAdopted === 'function') {
    rt.onAdopted(() => scheduleIncarnationRepersist(rt))
  }
  if (typeof rt.onLockTakeover === 'function') {
    rt.onLockTakeover(() => scheduleIncarnationRepersist(rt))
  }

  const attachWebServer = (sub) => {
    const webServer = sub.webServer ?? sub.get?.('webServer')
    if (typeof webServer?.register !== 'function') return
    sub.effect(() => webServer.register({
      kind: 'prefix',
      path: BRIDGE_PATH,
      // The bridge enforces its own Bearer token + screenRequest on every call; DSH's
      // default route auth would otherwise reject the Bearer contract before we see it.
      auth: 'anonymous',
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
