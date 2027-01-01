// Tests for the cross-machine read-only bridge (issue #104, A-track step 1).
// Covers: allowlist pruning, server-side virtualization, the stable identity map
// (unchanged idempotence, revision/liveRevision ordering, fingerprint checks, resync),
// the closed-by-default screened HTTP surface (opt-in + Bearer, query secrets, relay
// markers, failure rate limit), representation-level fingerprints and install gating.
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createServer } from 'node:http'

import {
  createBridgeHandler,
  createTeamIdentity,
  install as installRemoteBridge,
  rosterView,
  virtualizeRoster,
  RemoteIdentityError,
  tokenDigest,
  tokenMatches,
  validBridgeToken,
} from '../src/host/remote-bridge.js'

// Mirrors store.js: bots carry no `main` flag — main-bot membership lives in
// `mainBotIds`; `private` bots are filtered out of discovery.
const SAMPLE_STATE = () => ({
  revision: 7,
  workspaceId: 'ws-1',
  mainBotIds: ['chief'],
  bots: {
    chief: { id: 'chief', name: 'Chief', role: '总调度', appliedModel: 'glm53-flash' },
    dev: { id: 'dev', name: '开发', model: 'glm53-flash' },
    hidden: { id: 'hidden', name: '隐私', private: true },
  },
  rooms: { warroom: { id: 'warroom', name: '作战群', members: ['chief', 'dev'] } },
  chatOf: { chief: 'part-chief-2', dev: 'part-dev-1', hidden: 'part-hidden-1' },
  activity: { dev: 'working' },
})

const BRIDGE_CONFIG = { remoteBridge: true, remoteBridgeToken: 'bridge-secret' }
const AUTH_HEADERS = { authorization: 'Bearer bridge-secret' }

function fakeRt(state, { config = BRIDGE_CONFIG, failRoster = false, home, readOnly, loaded = true, saveResult } = {}) {
  const registered = { webServer: [], zenRemote: [] }
  const warned = []
  const effects = []
  const hooks = { load: [], adopted: [], lockTakeover: [] }
  const saves = []
  let isLoaded = loaded
  const ctx = {
    inject(names, fn) {
      if (names[0] === 'webServer') fn({ webServer: { register: rec => registered.webServer.push(rec) }, effect: execute => execute() })
      if (names[0] === 'zenRemote') registered.zenRemote.push(fn) // 只有装了 zen-remote 才触发
    },
    effect(execute, label) { effects.push({ execute, label }) },
    get: () => undefined,
  }
  const rt = {
    ctx,
    state,
    config,
    ...(home !== undefined ? { home } : {}),
    warn: (...args) => warned.push(args),
    chatOf: botId => state.chatOf?.[botId] ?? `part-${botId}`,
    sessionOfRoom: room => `room-part-${room.id}`,
    activityView: () => { if (failRoster) throw new Error('host state hiccup'); return state.activity ?? {} },
    isMain: botId => (state.mainBotIds ?? []).includes(botId),
    readOnly: () => (typeof readOnly === 'function' ? readOnly() : readOnly),
    hasLoaded: () => isLoaded,
    load: async () => {
      isLoaded = true
      for (const fn of hooks.load) await fn()
    },
    save: async () => {
      saves.push(state.revision)
      return typeof saveResult === 'function' ? saveResult() : saveResult
    },
    onLoad: fn => { hooks.load.push(fn); return () => {} },
    onAdopted: fn => { hooks.adopted.push(fn); return () => {} },
    onLockTakeover: fn => { hooks.lockTakeover.push(fn); return () => {} },
  }
  return { rt, registered, warned, effects, hooks, saves, setLoaded: value => { isLoaded = value } }
}

// True when `error` is a RemoteIdentityError carrying `code` (and optionally matching message).
const isCode = (code, pattern) => error => {
  assert.ok(error instanceof RemoteIdentityError)
  assert.equal(error.code, code)
  if (pattern !== undefined) assert.match(error.message, pattern)
  return true
}

// ---------------------------------------------------------------------------
// 1. roster view
// ---------------------------------------------------------------------------

test('roster view is an allowlist mirror driven by mainBotIds (bug④)', () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const roster = rosterView(rt)
  const json = JSON.stringify(roster)
  assert.equal(roster.revision, 7)
  assert.ok(Number.isInteger(roster.liveRevision))
  assert.equal(roster.bots.length, 2) // private Bot 被排除
  const dev = roster.bots.find(b => b.id === 'dev')
  assert.equal(dev.sessionId, 'part-dev-1')
  assert.equal(dev.activity, 'working')
  assert.equal(dev.model, 'glm53-flash') // bot.model 直取
  assert.equal(roster.bots.find(b => b.id === 'chief').main, true) // mainBotIds/isMain 驱动，非 bot.main
  assert.equal(roster.bots.find(b => b.id === 'chief').model, 'glm53-flash') // appliedModel 回退
  assert.equal(roster.rooms[0].sessionId, 'room-part-warroom')
  assert.equal(roster.host.app, 'ds-bot')
  for (const forbidden of ['secrets', 'secretRequests', 'connectorRequests', 'approvals',
    'questions', 'pairing', 'memory', 'capabilities', 'im', 'computer', 'phone', 'inbox', 'hidden']) {
    assert.equal(json.includes(`"${forbidden}"`), false, `roster must not carry "${forbidden}"`)
  }
})

test('roster visibility: private bots and stale ids leak neither bots nor mainBotIds/members', () => {
  const state = SAMPLE_STATE()
  state.mainBotIds = ['chief', 'hidden', 'ghost', '   '] // stale/private/invalid ids must not surface
  state.rooms.warroom.members = ['chief', 'dev', 'ghost', '   ', 'bad\u0007id']
  state.rooms.privateMember = { id: 'privateMember', name: 'Private member room', members: ['chief', 'hidden'] }
  state.rooms.hiddenOnly = { id: 'hiddenOnly', name: 'Hidden only room', members: ['hidden'] }
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  assert.deepEqual(roster.mainBotIds, ['chief'])
  assert.deepEqual(roster.rooms.map(room => room.id), ['warroom'], 'rooms involving a private Bot are hidden whole')
  assert.deepEqual(roster.rooms[0].members, ['chief', 'dev'])
})

test('roster hides privacy-flag/rt.isPrivate bots and privacy-scoped rooms without leaking them', () => {
  const state = SAMPLE_STATE()
  state.bots.flag = { id: 'flag', name: 'FlagPrivate', privacy: true }
  state.bots.scoped = { id: 'scoped', name: 'ScopedPrivate' }
  state.rooms.secretRoom = { id: 'secretRoom', name: 'Secret room', members: ['chief'] }
  state.rooms.withFlag = { id: 'withFlag', name: 'With flag', members: ['chief', 'flag'] }
  state.rooms.withScoped = { id: 'withScoped', name: 'With scoped', members: ['dev', 'scoped'] }
  const { rt } = fakeRt(state)
  rt.isPrivate = id => id === 'scoped' || id === 'secretRoom'
  const roster = rosterView(rt)
  assert.deepEqual(roster.bots.map(bot => bot.id).sort(), ['chief', 'dev'])
  assert.deepEqual(roster.rooms.map(room => room.id), ['warroom'])
  for (const hidden of ['FlagPrivate', 'ScopedPrivate', 'Secret room', 'With flag', 'With scoped', 'secretRoom']) {
    assert.equal(JSON.stringify(roster).includes(hidden), false, `roster must not leak ${hidden}`)
  }
})

test('activityView prototype-named bot ids do not leak inherited function text as activity', () => {
  const state = SAMPLE_STATE()
  state.bots.constructor = { id: 'constructor', name: 'Proto' }
  state.chatOf = { ...(state.chatOf ?? {}), constructor: 'part-constructor' }
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  const bot = roster.bots.find(entry => entry.id === 'constructor')
  assert.ok(bot, 'the bot id is still mirrored')
  assert.equal(Object.hasOwn(bot, 'activity'), false)
  assert.equal(JSON.stringify(roster).includes('function'), false)
})

test('roster strings are sanitized (control chars stripped, length capped) — S-07', () => {
  const state = SAMPLE_STATE()
  state.bots.dev.name = '开\u0007发\u001f\u001b[31m攻击'
  state.bots.dev.role = 'x'.repeat(400)
  state.workspaceId = '  ws\u0007-1  '
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  assert.equal(roster.bots.find(b => b.id === 'dev').name.includes('\u001b'), false)
  assert.equal(roster.bots.find(b => b.id === 'dev').name.includes('\u0007'), false)
  assert.equal(roster.bots.find(b => b.id === 'dev').role.length, 300)
  assert.equal(roster.workspaceId, 'ws-1')
})

test('roster filters invalid ids/sessionIds and avatar shapes so its own consumer accepts the snapshot', () => {
  const state = SAMPLE_STATE()
  state.bots['   '] = { id: '   ', name: 'blank id' }
  state.bots.ctl = { id: 'b\u0007ad', name: 'ctl id' }
  state.bots.long = { id: 'x'.repeat(200), name: 'long id' }
  state.bots.badsess = { id: 'badsess', name: 'bad session' }
  state.bots.cat = { id: 'cat', name: 'Cat', avatar: { shape: 'cat-face_1' } }
  state.bots.ugly = { id: 'ugly', name: 'Ugly', avatar: { shape: 'NOT A SHAPE' } }
  state.chatOf.badsess = 'p1\n'
  state.rooms['\u00a0'] = { id: '\u00a0', name: 'nbsp room', members: [] }
  state.rooms.nosess = { id: 'nosess', name: 'no session', members: ['dev'] }
  const { rt } = fakeRt(state)
  rt.sessionOfRoom = room => (room.id === 'nosess' ? 'bad~session' : `room-part-${room.id}`)
  const roster = rosterView(rt)
  assert.deepEqual(roster.bots.map(b => b.id).sort(), ['cat', 'chief', 'dev', 'ugly'])
  assert.deepEqual(roster.bots.find(b => b.id === 'cat').avatar, { shape: 'cat-face_1' })
  assert.equal('avatar' in roster.bots.find(b => b.id === 'ugly'), false)
  assert.deepEqual(roster.rooms.map(r => r.id), ['warroom'])
  // The producer's own output must never make follow() reject the whole snapshot.
  const identity = createTeamIdentity()
  identity.follow('38', roster)
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-1')
})

test('roster excludes empty ids and rooms without a sessionId, and carries a content fingerprint', () => {
  const state = SAMPLE_STATE()
  state.bots.empty = { id: '', name: 'bad' }
  state.rooms.empty = { id: '', name: 'bad', members: [] }
  state.rooms.noSession = { id: 'noSession', name: 'No session', members: [] }
  const { rt } = fakeRt(state)
  rt.sessionOfRoom = room => (room.id === 'noSession' ? undefined : `room-part-${room.id}`)
  const roster = rosterView(rt)
  assert.equal(roster.bots.some(bot => bot.id === ''), false)
  assert.equal(roster.rooms.some(room => room.id === '' || room.id === 'noSession'), false)
  assert.match(roster.fingerprint, /^[0-9a-f]{64}$/)
})

test('roster omits blank optional fields and falls back to appliedModel when model is blank', () => {
  const state = SAMPLE_STATE()
  state.bots.blank = { id: 'blank', name: 'Blank', model: '', appliedModel: 'glm53-flash', role: '   ' }
  state.activity.blank = '   '
  state.bots.nomodel = { id: 'nomodel', name: 'No model', model: '  ', appliedModel: '' }
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  const blank = roster.bots.find(b => b.id === 'blank')
  assert.equal(blank.model, 'glm53-flash', 'blank model must fall back to appliedModel')
  assert.equal(Object.hasOwn(blank, 'role'), false, 'blank role must not expand to an undefined key')
  assert.equal(Object.hasOwn(blank, 'activity'), false, 'blank activity must not expand to an undefined key')
  const nomodel = roster.bots.find(b => b.id === 'nomodel')
  assert.equal(Object.hasOwn(nomodel, 'model'), false)
  // Explicit non-empty fields still come through.
  const dev = roster.bots.find(b => b.id === 'dev')
  assert.equal(dev.model, 'glm53-flash')
  assert.equal(dev.activity, 'working')
})

test('liveRevision advances only when roster content changes (same revision included)', () => {
  const state = SAMPLE_STATE()
  const { rt } = fakeRt(state)
  const first = rosterView(rt)
  const again = rosterView(rt)
  assert.equal(again.liveRevision, first.liveRevision)
  assert.equal(again.fingerprint, first.fingerprint)
  state.activity.dev = 'searching'
  const changed = rosterView(rt)
  assert.ok(changed.liveRevision > first.liveRevision)
  assert.notEqual(changed.fingerprint, first.fingerprint)
  assert.equal(changed.revision, 7)
})

// ---------------------------------------------------------------------------
// 2. server-side virtualization
// ---------------------------------------------------------------------------

test('virtualize wraps session ids as zr~<server>~<id> and recomputes the fingerprint', () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const bare = rosterView(rt)
  const roster = virtualizeRoster(bare, '38')
  assert.equal(roster.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  assert.equal(roster.rooms[0].sessionId, 'zr~38~room-part-warroom')
  assert.equal(roster.bots.find(b => b.id === 'dev').id, 'dev') // bot id 不包壳：稳定身份
  assert.notEqual(roster.fingerprint, bare.fingerprint, 'fingerprint must cover the virtualized representation')
  const again = virtualizeRoster(roster, '38')
  assert.equal(again.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  assert.equal(again.fingerprint, roster.fingerprint)
  // Another target server means another representation/fingerprint.
  const other = virtualizeRoster(bare, '99')
  assert.notEqual(other.fingerprint, roster.fingerprint)
})

test('virtualize rejects invalid server ids and malformed/nested/cross-server session ids (fail-closed)', () => {
  for (const bad of ['', 'a~b', ' 38 ', '38 ', '38\n', '3\u00008', 'a'.repeat(129), 'a b']) {
    assert.throws(() => virtualizeRoster({ bots: [], rooms: [] }, bad), isCode('BAD_SERVER'), `serverId ${JSON.stringify(bad)}`)
  }
  for (const sessionId of ['zr~38~zr~99~pX', 'p1\n', ' p1', 'p1 ', 'p~1', 'p1'.padEnd(129, 'x'), 'zr~38~bad id', 'zr~99~p1']) {
    assert.throws(() => virtualizeRoster({ bots: [{ sessionId }], rooms: [] }, '38'), isCode('BAD_ROSTER'), `sessionId ${JSON.stringify(sessionId)}`)
  }
  assert.throws(() => virtualizeRoster({ bots: [{ id: 'dev' }], rooms: [] }, '38'), isCode('BAD_ROSTER'))
})

// ---------------------------------------------------------------------------
// 3. identity map
// ---------------------------------------------------------------------------

test('identity map resolves stable bot ids across part switches (F-07)', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, bots: [{ id: 'dev', sessionId: 'part-dev-1', name: '开发' }], rooms: [] })
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'part-dev-1', revision: 7, name: '开发' })
  const diff = identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'part-dev-3', name: '开发' }], rooms: [] })
  assert.deepEqual(diff.changed, ['dev'])
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'part-dev-3', revision: 8, name: '开发' })
  assert.throws(() => identity.resolveBot('38', 'dev', { expectRevision: 7 }), isCode('STALE'))
})

test('follow() treats { unchanged: true } as idempotent only when revision AND followed fingerprint match', () => {
  const identity = createTeamIdentity()
  const followed = { revision: 7, liveRevision: 100, fingerprint: 'fp-1', bots: [{ id: 'dev', sessionId: 'p1', name: 'x' }], rooms: [] }
  identity.follow('38', followed)
  // 服务端 sinceRevision 命中时的应答形状：无 bots/rooms 字段
  const result = identity.follow('38', { unchanged: true, revision: 7, liveRevision: 100, fingerprint: 'fp-1' })
  assert.deepEqual(result, { changed: [], revision: 7 })
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p1', revision: 7, name: 'x' })
  // revision 不一致的 unchanged 应答是异常，拒绝而非清空
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 9, fingerprint: 'fp-1' }), isCode('BAD_ROSTER'))
  // 已跟随指纹不匹配 / 缺失指纹 / liveRevision 不匹配：不得当作已同步
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 7, liveRevision: 100, fingerprint: 'fp-2' }), isCode('BAD_ROSTER'))
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 7, liveRevision: 100 }), isCode('BAD_ROSTER'))
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 7, liveRevision: 101, fingerprint: 'fp-1' }), isCode('BAD_ROSTER'))
  assert.deepEqual(identity.resolveBot('38', 'dev').sessionId, 'p1')
})

test('follow() rejects non-array snapshots and handles revision rewinds by blocking resolve with a recovery path (bug⑤)', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, bots: [{ id: 'dev', sessionId: 'p9', name: 'x' }], rooms: [] })
  assert.throws(() => identity.follow('38', { revision: 10 }), isCode('BAD_ROSTER'))
  assert.throws(() => identity.follow('38', { revision: 10, bots: 'dev', rooms: [] }), isCode('BAD_ROSTER'))
  // 乱序旧快照 / 远端重置：拒绝倒退，并标记待重同步，旧 part 不可再解析
  assert.throws(
    () => identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'p8', name: 'x' }], rooms: [] }),
    isCode('STALE', /forget\("38"\).*re-discover/),
  )
  assert.equal(identity.revision('38'), 9)
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // 同一份旧快照重放也不能把待重同步状态清掉
  assert.throws(() => identity.follow('38', { revision: 9, bots: [{ id: 'dev', sessionId: 'p9', name: 'x' }], rooms: [] }), isCode('STALE'))
  // forget 后重新全量跟随是最小恢复路径
  identity.forget('38')
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('UNKNOWN_BOT'))
  identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'p8', name: 'x' }], rooms: [] })
  assert.deepEqual(identity.resolveBot('38', 'dev').sessionId, 'p8')
})

test('follow() supports an explicit { allowRewind: true } reset baseline', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, liveRevision: 500, bots: [{ id: 'dev', sessionId: 'p9', name: 'x' }], rooms: [{ id: 'r1', sessionId: 'rp9', name: 'R' }] })
  assert.throws(() => identity.follow('38', { revision: 2, liveRevision: 5001, bots: [{ id: 'dev', sessionId: 'p2', name: 'x' }], rooms: [] }), isCode('STALE'))
  assert.throws(() => identity.resolveRoom('38', 'r1'), isCode('STALE'))
  const reset = identity.follow('38', { revision: 2, liveRevision: 5001, bots: [{ id: 'dev', sessionId: 'p2', name: 'x' }], rooms: [] }, { allowRewind: true })
  assert.deepEqual(reset, { changed: ['dev'], revision: 2 })
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p2', revision: 2, name: 'x' })
  assert.throws(() => identity.resolveRoom('38', 'r1'), isCode('UNKNOWN_ROOM'))
})

test('a rewind STALE barrier is not cleared by a delayed pre-reset same-revision snapshot', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, liveRevision: 1000, bots: [{ id: 'dev', sessionId: 'part-old-9', name: 'Dev' }], rooms: [] })
  assert.throws(
    () => identity.follow('38', { revision: 2, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'part-new-2', name: 'Dev' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  // Delayed pre-reset snapshots at the old revision with a higher live epoch must not clear it.
  for (const liveRevision of [1001, 1002]) {
    assert.throws(
      () => identity.follow('38', { revision: 9, liveRevision, bots: [{ id: 'dev', sessionId: 'part-old-9', name: 'Dev' }], rooms: [] }),
      isCode('STALE'),
    )
  }
  assert.throws(() => identity.follow('38', { revision: 9, liveRevision: 1003, bots: [{ id: 'dev', sessionId: 'part-old-9', name: 'Dev' }], rooms: [{ id: 'r1', sessionId: 'rp-old', name: 'R' }] }), isCode('STALE'))
  assert.throws(() => identity.follow('38', { revision: 10, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'part-old-10', name: 'Dev' }], rooms: [] }), isCode('STALE'), 'a snapshot at/below the stale live floor cannot clear the barrier')
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  identity.follow('38', { revision: 10, liveRevision: 5001, bots: [{ id: 'dev', sessionId: 'part-new-10', name: 'Dev' }], rooms: [] })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-new-10')
})

test('a higher revision without liveRevision cannot clear a stale floor', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, liveRevision: 1000, bots: [{ id: 'dev', sessionId: 'part-old-9', name: 'Dev' }], rooms: [] })
  assert.throws(
    () => identity.follow('38', { revision: 2, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'part-new-2', name: 'Dev' }], rooms: [] }),
    isCode('STALE'),
  )
  assert.throws(
    () => identity.follow('38', { revision: 11, bots: [{ id: 'dev', sessionId: 'part-old-11', name: 'Dev' }], rooms: [] }),
    isCode('STALE'),
  )
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
})

test('a delayed snapshot from before an accepted reset does not overwrite the reset cache', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, liveRevision: 1000, bots: [{ id: 'dev', sessionId: 'p9', name: 'D' }], rooms: [] })
  identity.follow('38', { revision: 2, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }, { allowRewind: true })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p2')
  assert.deepEqual(
    identity.follow('38', { revision: 9, liveRevision: 1000, bots: [{ id: 'dev', sessionId: 'p9', name: 'D' }], rooms: [] }),
    { changed: [], revision: 2 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p2')
  assert.deepEqual(
    identity.follow('38', { revision: 3, liveRevision: 5001, bots: [{ id: 'dev', sessionId: 'p3', name: 'D' }], rooms: [] }),
    { changed: ['dev'], revision: 3 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p3')
})

test('an identical snapshot without liveRevision does not mix representation state', () => {
  const identity = createTeamIdentity()
  const first = { revision: 7, liveRevision: 101, fingerprint: 'fp-101', bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] }
  identity.follow('38', first)
  assert.deepEqual(
    identity.follow('38', { revision: 7, fingerprint: 'fp-100', bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] }),
    { changed: [], revision: 7 },
  )
  assert.deepEqual(identity.follow('38', { unchanged: true, revision: 7, liveRevision: 101, fingerprint: 'fp-101' }), { changed: [], revision: 7 })
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 7, liveRevision: 101, fingerprint: 'fp-100' }), isCode('BAD_ROSTER'))
})

test('a delayed older poll from before a normal save is ignored instead of poisoning the cache', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, liveRevision: 1000, bots: [{ id: 'dev', sessionId: 'p7', name: 'Dev' }], rooms: [] })
  identity.follow('38', { revision: 8, liveRevision: 1001, bots: [{ id: 'dev', sessionId: 'p8', name: 'Dev' }], rooms: [] })
  // Poll A (from before the save) arrives late: ignored, the healthy cache survives.
  assert.deepEqual(
    identity.follow('38', { revision: 7, liveRevision: 1000, bots: [{ id: 'dev', sessionId: 'p7', name: 'Dev' }], rooms: [] }),
    { changed: [], revision: 8 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p8')
  assert.equal(identity.revision('38'), 8)
  // A real reset (newer live epoch) still marks stale.
  assert.throws(() => identity.follow('38', { revision: 2, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'p2', name: 'Dev' }], rooms: [] }), isCode('STALE'))
})

test('follow() validates input before touching teams and rejects bad revisions (review round 2)', () => {
  const identity = createTeamIdentity()
  // 负数/非整数 revision 一律 BAD_ROSTER
  assert.throws(() => identity.follow('38', { revision: -1, unchanged: true }), isCode('BAD_ROSTER'))
  assert.throws(() => identity.follow('38', { revision: 1.5, bots: [], rooms: [] }), isCode('BAD_ROSTER'))
  // 无效应答不得在 teams 里残留半初始化记录：随后正常 follow 应成功
  assert.throws(() => identity.follow('38', { revision: 5 }), isCode('BAD_ROSTER'))
  identity.follow('38', { revision: 5, bots: [{ id: 'dev', sessionId: 'p5', name: 'x' }], rooms: [] })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p5')
  // unchanged 但未做过全量发现 → BAD_ROSTER（不得凭空返回幂等）
  assert.throws(() => identity.follow('174', { unchanged: true, revision: 3, fingerprint: 'f' }), isCode('BAD_ROSTER'))
  // invalid server ids never create a team entry
  for (const bad of ['', ' 38 ', '38\n', 'a~b', 'a b', 'x'.repeat(129)]) {
    assert.throws(() => identity.follow(bad, { revision: 1, bots: [], rooms: [] }), isCode('BAD_SERVER'), JSON.stringify(bad))
  }
  assert.equal(identity.revision(' 38 '), -1)
})

test('follow rejects malformed ids/sessionIds/names and duplicates without mutating the cache', () => {
  const identity = createTeamIdentity()
  identity.follow('38', {
    revision: 1,
    bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }],
    rooms: [{ id: 'r1', sessionId: 'rp1', name: 'R' }],
  })
  const badRosters = [
    { revision: 2, bots: [{ id: '', sessionId: 'p2', name: 'bad' }], rooms: [] },
    { revision: 2, bots: [{ id: '   ', sessionId: 'p2', name: 'blank' }], rooms: [] },
    { revision: 2, bots: [{ id: 'b\u0007ad', sessionId: 'p2', name: 'ctl' }], rooms: [] },
    { revision: 2, bots: [{ id: 'x'.repeat(129), sessionId: 'p2', name: 'long' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }, { id: 'dev', sessionId: 'p3', name: 'D' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: undefined, name: 'D' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p1\n', name: 'D' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p~1', name: 'D' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'zr~38~zr~99~pX', name: 'D' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p'.padEnd(129, 'x'), name: 'D' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2' }], rooms: [] }, // name missing
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2', name: { label: 'D' } }], rooms: [] }, // name non-string
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2', name: [] }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [{ id: 'r1', sessionId: 'rp2' }, { id: 'r1', sessionId: 'rp3', name: 'R' }] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [{ id: 'r2', sessionId: 'rp2', name: { x: 1 } }] },
    { revision: 2, bots: [null], rooms: [] },
  ]
  for (const bad of badRosters) {
    assert.throws(() => identity.follow('38', bad), error => error.code === 'BAD_ROSTER', JSON.stringify(bad))
  }
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p1', revision: 1, name: 'D' })
  assert.deepEqual(identity.resolveRoom('38', 'r1'), { sessionId: 'rp1', revision: 1, name: 'R' })
})

test('identical JSON snapshots replay idempotently even with non-string names rejected up front', () => {
  const identity = createTeamIdentity()
  const text = JSON.stringify({ revision: 7, bots: [{ id: 'dev', sessionId: 'p1', name: { label: 'D' } }], rooms: [] })
  assert.throws(() => identity.follow('38', JSON.parse(text)), isCode('BAD_ROSTER'))
  // Proper snapshots are content-idempotent across JSON.parse boundaries.
  const good = JSON.stringify({ revision: 7, liveRevision: 10, fingerprint: 'f7', bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] })
  identity.follow('38', JSON.parse(good))
  assert.deepEqual(identity.follow('38', JSON.parse(good)), { changed: [], revision: 7 })
})

test('virtualized and bare session ids normalize into one identity namespace', () => {
  const identity = createTeamIdentity()
  const bare = {
    revision: 7,
    bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }],
    rooms: [{ id: 'r1', sessionId: 'rp1', name: 'R' }],
  }
  const virtual = virtualizeRoster(bare, '38')
  identity.follow('38', virtual)
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p1', revision: 7, name: 'D' })
  assert.deepEqual(identity.resolveBot('38', 'dev', { virtualize: true }), { sessionId: 'zr~38~p1', revision: 7, name: 'D' })
  assert.deepEqual(identity.resolveRoom('38', 'r1', { virtualize: true }), { sessionId: 'zr~38~rp1', revision: 7, name: 'R' })
  // Switching representation at the same revision/content is an idempotent confirmation.
  assert.deepEqual(identity.follow('38', bare), { changed: [], revision: 7 })
  assert.throws(
    () => identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'zr~99~p1', name: 'D' }], rooms: [] }),
    error => error.code === 'BAD_ROSTER',
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p1')
  assert.throws(() => virtualizeRoster({ bots: [{ sessionId: 'zr~99~x' }], rooms: [] }, '38'), isCode('BAD_ROSTER'))
})

test('follow same-revision live changes advance by monotonic liveRevision; out-of-order snapshots are rejected', () => {
  const identity = createTeamIdentity()
  const first = { revision: 7, liveRevision: 100, fingerprint: 'fp-1', bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] }
  identity.follow('38', first)
  assert.equal(identity.liveRevision('38'), 100)
  // Host changed the part before its async save bumped state.revision.
  const moved = { revision: 7, liveRevision: 101, fingerprint: 'fp-2', bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }
  assert.deepEqual(identity.follow('38', moved), { changed: ['dev'], revision: 7 })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p2')
  assert.equal(identity.liveRevision('38'), 101)
  // An older in-flight snapshot must not roll the part back.
  assert.throws(() => identity.follow('38', first), isCode('STALE'))
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p2')
  assert.equal(identity.liveRevision('38'), 101)
  // unchanged with the new fingerprint works; the old one is rejected.
  assert.deepEqual(identity.follow('38', { unchanged: true, revision: 7, liveRevision: 101, fingerprint: 'fp-2' }), { changed: [], revision: 7 })
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 7, liveRevision: 101, fingerprint: 'fp-1' }), isCode('BAD_ROSTER'))
})

test('follow same-revision conflict marks the team stale and blocks resolve/unchanged until a newer snapshot or forget', () => {
  const identity = createTeamIdentity()
  identity.follow('38', {
    revision: 7,
    liveRevision: 100,
    fingerprint: 'fp-1',
    bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }],
    rooms: [{ id: 'r1', sessionId: 'rp1', name: 'R' }],
  })
  // Same live epoch but different content (or no ordering info) is a conflict.
  assert.throws(
    () => identity.follow('38', { revision: 7, liveRevision: 100, fingerprint: 'fp-x', bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\).*re-discover/),
  )
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE', /forget\("38"\)/))
  assert.throws(() => identity.resolveRoom('38', 'r1'), isCode('STALE'))
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 7, liveRevision: 100, fingerprint: 'fp-x' }), isCode('STALE'))
  // Replaying the old identical snapshot does not clear the stale marker.
  assert.throws(
    () => identity.follow('38', { revision: 7, liveRevision: 100, fingerprint: 'fp-1', bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [{ id: 'r1', sessionId: 'rp1', name: 'R' }] }),
    isCode('STALE'),
  )
  // A strictly newer live snapshot clears stale and is resolvable again.
  assert.deepEqual(
    identity.follow('38', { revision: 7, liveRevision: 101, fingerprint: 'fp-3', bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    { changed: ['dev'], revision: 7 },
  )
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p2', revision: 7, name: 'D' })
  // Without liveRevision ordering info, a same-revision conflict is also stale, and a
  // higher persisted revision recovers it.
  const legacy = createTeamIdentity()
  legacy.follow('38', { revision: 8, fingerprint: 'a', bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] })
  assert.throws(() => legacy.follow('38', { revision: 8, fingerprint: 'b', bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }), isCode('STALE', /forget\("38"\).*re-discover/))
  assert.throws(() => legacy.resolveBot('38', 'dev'), isCode('STALE'))
  legacy.follow('38', { revision: 9, fingerprint: 'c', bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] })
  assert.equal(legacy.resolveBot('38', 'dev').sessionId, 'p2')
})

test('identity map refuses unknown bots/rooms instead of guessing (F-06)', () => {
  const identity = createTeamIdentity()
  assert.throws(() => identity.resolveBot('38', 'ghost'), error => error.code === 'UNKNOWN_BOT')
  identity.follow('38', { revision: 1, bots: [{ id: 'dev', sessionId: 'p1', name: 'x' }], rooms: [{ id: 'r1', sessionId: 'rp1', name: 'y' }] })
  assert.throws(() => identity.resolveBot('38', 'dev', { expectRevision: 2 }), error => error.code === 'STALE')
  // resolveRoom 与 resolveBot 对称的版本校验（评审 nits）
  assert.deepEqual(identity.resolveRoom('38', 'r1', { expectRevision: 1 }).sessionId, 'rp1')
  assert.throws(() => identity.resolveRoom('38', 'r1', { expectRevision: 2 }), error => error.code === 'STALE')
  identity.forget('38')
  assert.throws(() => identity.resolveRoom('38', 'r1'), error => error.code === 'UNKNOWN_ROOM')
})

// ---------------------------------------------------------------------------
// 4. HTTP surface
// ---------------------------------------------------------------------------

function makeCaller(rt, options) {
  const handler = createBridgeHandler(rt, options)
  return async function call({ method = 'GET', url = '/dsbot-bridge/roster', remoteAddress = '127.0.0.1', headers: passedHeaders = {} } = {}) {
    const req = { method, url, socket: { remoteAddress }, headers: { host: '127.0.0.1', ...passedHeaders } }
    const res = { status: undefined, body: undefined, hdr: undefined }
    res.writeHead = (status, h) => { res.status = status; res.hdr = h }
    res.end = (body) => { res.body = JSON.parse(body) }
    await handler(req, res)
    return res
  }
}

test('bridge is closed by default; enabling it requires remoteBridge: true plus a valid remoteBridgeToken', async () => {
  for (const config of [{}, { remoteBridge: false, remoteBridgeToken: 'bridge-secret' }, { remoteBridge: true }, { remoteBridge: true, remoteBridgeToken: '' }, { remoteBridge: true, remoteBridgeToken: '   ' }, { remoteBridge: true, remoteBridgeToken: 42 }, { remoteBridge: 'yes', remoteBridgeToken: 'bridge-secret' }, { remoteBridge: true, remoteBridgeToken: 'a' }, { remoteBridge: true, remoteBridgeToken: 'x'.repeat(11) }]) {
    const { rt } = fakeRt(SAMPLE_STATE(), { config })
    const res = await makeCaller(rt)({ headers: AUTH_HEADERS })
    assert.equal(res.status, 403, `${JSON.stringify(config)} must fail closed`)
    assert.equal(res.body.bots, undefined)
  }
})

test('with opt-in + token every caller (loopback included) needs Bearer; writes, unknown routes, refresh and errors behave', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const call = makeCaller(rt)
  // Loopback is no longer credential-free.
  assert.equal((await call()).status, 401)
  assert.equal((await call({ headers: { authorization: 'Bearer wrong' } })).status, 401)
  const ok = await call({ headers: AUTH_HEADERS })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.bots.length, 2)
  assert.equal(ok.hdr['x-dsbot-bridge'], 'read-only')
  assert.equal((await call({ headers: { authorization: 'bearer bridge-secret' } })).status, 200) // RFC 9110 scheme is case-insensitive
  // Non-loopback with the token is the one external channel.
  assert.equal((await call({ remoteAddress: '192.168.1.5', headers: AUTH_HEADERS })).status, 200)
  // Writes and unknown routes.
  assert.equal((await call({ method: 'POST', headers: AUTH_HEADERS })).status, 405)
  // Screening runs before the method check: a cross-origin/disabled POST is refused
  // with the screen's status, not a 405 that bypassed the guards.
  assert.equal((await call({ method: 'POST', headers: { ...AUTH_HEADERS, origin: 'https://evil.test' } })).status, 403)
  assert.equal((await call({ method: 'POST', headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await call({ url: '/dsbot-bridge/secret', headers: AUTH_HEADERS })).status, 404)
  // Only the two declared discovery routes exist: the bare prefix is 404 too.
  assert.equal((await call({ url: '/dsbot-bridge', headers: AUTH_HEADERS })).status, 404)
  assert.equal((await call({ url: '/dsbot-bridge/', headers: AUTH_HEADERS })).status, 404)
  assert.equal((await call({ url: '/dsbot-bridge/roster/', headers: AUTH_HEADERS })).status, 200)
  // A non-Bearer Authorization header is a caller mistake (400), not a wrong token.
  assert.equal((await call({ headers: { authorization: 'Basic Ym9ndXM=' } })).status, 400)
  assert.equal((await call({ headers: { authorization: 'Token bridge-secret' } })).status, 400)
  // Refresh runs before reading; failures answer 500 JSON without echoing internals.
  let refreshed = 0
  rt.refresh = async () => { refreshed += 1 }
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 200)
  assert.equal(refreshed, 1)
  rt.refresh = async () => { throw new Error('disk busy') }
  const failed = await call({ headers: AUTH_HEADERS })
  assert.equal(failed.status, 500)
  assert.equal(failed.body.error, 'internal')
  const { rt: failRt } = fakeRt(SAMPLE_STATE(), { failRoster: true })
  const broken = await makeCaller(failRt)({ headers: AUTH_HEADERS })
  assert.equal(broken.status, 500)
  assert.equal(JSON.stringify(broken.body).includes('hiccup'), false)
})

test('credential-looking query parameters are rejected case-insensitively (400, nothing leaked)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const call = makeCaller(rt)
  for (const name of ['token', 'TOKEN', 'Token', 'access_token', 'api_key', 'apiKey', 'apikey', 'auth', 'bearer', 'key']) {
    const res = await call({ url: `/dsbot-bridge/roster?${name}=bridge-secret`, headers: AUTH_HEADERS })
    assert.equal(res.status, 400, `query param ${name}`)
    assert.equal(res.body.error, 'token-in-query')
    assert.equal(res.body.bots, undefined)
  }
  // A non-secret query parameter is fine.
  assert.equal((await call({ url: '/dsbot-bridge/roster?sinceRevision=', headers: AUTH_HEADERS })).status, 200)
})

test('loopback relays, proxy headers and cross-origin are refused even with a valid token; non-loopback Bearer passes', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const call = makeCaller(rt)
  assert.equal((await call({ headers: { ...AUTH_HEADERS, origin: 'https://evil.test' } })).status, 403)
  // Simple cross-site GETs omit Origin but carry Sec-Fetch-Site; rejected before rate limiting.
  assert.equal((await call({ headers: { ...AUTH_HEADERS, 'sec-fetch-site': 'cross-site' } })).status, 403)
  assert.equal((await call({ headers: { ...AUTH_HEADERS, 'sec-fetch-site': 'same-site' } })).status, 403)
  assert.equal((await call({ headers: { ...AUTH_HEADERS, 'sec-fetch-site': 'same-origin' } })).status, 200)
  for (const markers of [
    { 'x-forwarded-for': '1.2.3.4' },
    { forwarded: 'for=1.2.3.4' },
    { 'x-real-ip': '1.2.3.4' },
    { 'x-forwarded-host': 'evil.test' },
    { 'x-forwarded-proto': 'https' },
    { via: '1.1 nginx' },
    { 'cf-connecting-ip': '1.2.3.4' },
    { 'true-client-ip': '1.2.3.4' },
    { host: 'attacker.example' },
    { host: undefined },
    { host: 'localhost@other-host' },
    { host: '127.0.0.1@other-host' },
    { host: '[::1]evil' },
    { host: '[::1]:bad' },
    { host: 'localhost:65536' },
  ]) {
    const res = await call({ headers: { ...AUTH_HEADERS, ...markers } })
    assert.equal(res.status, 403, `expected 403 for ${JSON.stringify(markers)}`)
  }
  // 干净回环（含端口/本机名/IPv6 带端口）带 Bearer 放行
  assert.equal((await call({ headers: { ...AUTH_HEADERS, host: '127.0.0.1:1933' } })).status, 200)
  assert.equal((await call({ headers: { ...AUTH_HEADERS, host: 'localhost' } })).status, 200)
  assert.equal((await call({ headers: { ...AUTH_HEADERS, host: '[::1]:1933' } })).status, 200)
  // A real LAN client (non-loopback peer) with the token is allowed even behind its own Host/proxy headers.
  assert.equal((await call({ remoteAddress: '192.168.1.5', headers: { ...AUTH_HEADERS, host: 'dsbot.lan:1933', 'x-forwarded-for': '192.168.1.9' } })).status, 200)
  // Loopback peers cover the whole 127.0.0.0/8 range (and IPv4-mapped IPv6 / ::1), so
  // 127.0.0.2 with a forwarding header or foreign Host is refused just like 127.0.0.1.
  for (const remoteAddress of ['127.0.0.2', '127.4.5.6', '::ffff:127.0.0.2', '::1', '::ffff:7f00:1', '0:0:0:0:0:0:0:1']) {
    assert.equal((await call({ remoteAddress, headers: { ...AUTH_HEADERS, 'x-forwarded-for': '1.2.3.4' } })).status, 403, `${remoteAddress} forwarded`)
    assert.equal((await call({ remoteAddress, headers: { ...AUTH_HEADERS, host: 'evil.test' } })).status, 403, `${remoteAddress} foreign host`)
    assert.equal((await call({ remoteAddress, headers: AUTH_HEADERS })).status, 200, `${remoteAddress} clean`)
  }
})

test('failed token attempts are rate-limited per source address (429 + Retry-After), and recover after the window', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  let now = 1_000_000
  const call = makeCaller(rt, { now: () => now })
  for (let i = 0; i < 10; i += 1) {
    const res = await call({ headers: { authorization: `Bearer wrong-${i}` } })
    assert.equal(res.status, 401, `attempt ${i + 1}`)
  }
  const limited = await call({ headers: AUTH_HEADERS })
  assert.equal(limited.status, 429)
  assert.equal(limited.body.error, 'auth-rate-limited')
  assert.match(String(limited.hdr['retry-after']), /^\d+$/)
  // Another source address is unaffected.
  assert.equal((await call({ remoteAddress: '192.168.1.5', headers: AUTH_HEADERS })).status, 200)
  // A missing token counts as a failed attempt too.
  const other = '192.168.1.6'
  for (let i = 0; i < 10; i += 1) assert.equal((await call({ remoteAddress: other })).status, 401)
  assert.equal((await call({ remoteAddress: other, headers: AUTH_HEADERS })).status, 429)
  // Sliding window expiry clears the limit.
  now += 60_001
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 200)
  // Cross-site simple GETs (no Origin, Sec-Fetch-Site: cross-site) are refused by the
  // screen and never consume the loopback auth-failure budget.
  for (let i = 0; i < 12; i += 1) {
    assert.equal((await call({ headers: { 'sec-fetch-site': 'cross-site' } })).status, 403)
  }
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 200)
})

test('malformed Authorization schemes also count toward the failure limit (400, then 429 + Retry-After)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  let now = 2_000_000
  const call = makeCaller(rt, { now: () => now })
  for (let i = 0; i < 10; i += 1) {
    const res = await call({ headers: { authorization: 'Basic Ym9ndXM=' } })
    assert.equal(res.status, 400, `attempt ${i + 1}`)
    assert.equal(res.body.error, 'bad-authorization')
  }
  const limited = await call({ headers: { authorization: 'Token bridge-secret' } })
  assert.equal(limited.status, 429)
  assert.equal(limited.body.error, 'auth-rate-limited')
  assert.match(String(limited.hdr['retry-after']), /^\d+$/)
  // The valid token is rate-limited from that address too until the window expires.
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 429)
  now += 60_001
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 200)
})

test('Bearer comparison hashes fixed-width SHA-256 digests before the constant-time compare', async () => {
  // Direct guard on the comparison primitive: every length hashes to a 32-byte digest,
  // so timingSafeEqual never sees the raw token length, and only an exact match passes.
  for (const value of ['', 'x', 'bridge-secret', 'x'.repeat(200)]) {
    const digest = tokenDigest(value)
    assert.ok(Buffer.isBuffer(digest))
    assert.equal(digest.length, 32, `digest width for ${value.length} chars`)
  }
  assert.equal(tokenMatches('bridge-secret', 'bridge-secret'), true)
  assert.equal(tokenMatches('bridge-secret', 'bridge-secre'), false)
  assert.equal(tokenMatches('x', 'x'.repeat(200)), false)
  assert.equal(tokenMatches('', ''), false)
  assert.equal(tokenMatches('a', ''), false)

  const { rt } = fakeRt(SAMPLE_STATE())
  const call = makeCaller(rt)
  for (const wrong of ['x', 'bridge-secre', 'x'.repeat(200)]) {
    const res = await call({ headers: { authorization: `Bearer ${wrong}` } })
    assert.equal(res.status, 401, wrong)
  }
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 200)
})

test('bridge tokens must be at least 12 trimmed characters', () => {
  assert.equal(validBridgeToken('a'), null)
  assert.equal(validBridgeToken('x'.repeat(11)), null)
  assert.equal(validBridgeToken(42), null)
  assert.equal(validBridgeToken('123456789012'), '123456789012')
  assert.equal(validBridgeToken('  bridge-secret  '), 'bridge-secret')
})

test('the handler authenticates through the injected token comparator', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const calls = []
  const call = makeCaller(rt, {
    compareTokens: (presented, expected) => { calls.push([presented, expected]); return presented === expected },
  })
  assert.equal((await call({ headers: AUTH_HEADERS })).status, 200)
  assert.deepEqual(calls, [['bridge-secret', 'bridge-secret']])
  assert.equal((await call({ headers: { authorization: 'Bearer wrong' } })).status, 401)
  assert.deepEqual(calls.at(-1), ['wrong', 'bridge-secret'])
})

test('malformed request URLs answer 400, including URL-parse failures and backslash-smuggled hosts', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const call = makeCaller(rt)
  assert.equal((await call({ url: 'http://evil.test/dsbot-bridge/roster', headers: AUTH_HEADERS })).status, 400)
  assert.equal((await call({ url: '//evil.test/dsbot-bridge/roster', headers: AUTH_HEADERS })).status, 400)
  // `new URL('/\\', base)` throws → the catch branch answers 400.
  assert.equal((await call({ url: '/\\', headers: AUTH_HEADERS })).status, 400)
  // `new URL('/\\evil.test/dsbot-bridge/roster', base)` would parse a foreign host; the
  // origin check answers 400 instead of serving the route.
  assert.equal((await call({ url: '/\\evil.test/dsbot-bridge/roster', headers: AUTH_HEADERS })).status, 400)
  const weird = await call({ url: '/dsbot-bridge/roster%', headers: AUTH_HEADERS })
  assert.notEqual(weird.status, 500, 'a decodable odd path is routed normally, never a 500')
})

test('sinceRevision: absent/empty means full answer even at revision 0 (bug③)', async () => {
  const state = SAMPLE_STATE()
  state.revision = 0
  const { rt } = fakeRt(state)
  const call = makeCaller(rt)
  const full = await call({ headers: AUTH_HEADERS })
  assert.equal(full.body.unchanged, undefined)
  assert.ok(Array.isArray(full.body.bots))
  const emptyParam = await call({ url: '/dsbot-bridge/roster?sinceRevision=', headers: AUTH_HEADERS })
  assert.equal(emptyParam.body.unchanged, undefined)
  const hit = await call({ url: `/dsbot-bridge/roster?sinceRevision=0&sinceFingerprint=${full.body.fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(hit.body.unchanged, true)
  assert.equal(hit.body.fingerprint, full.body.fingerprint)
  assert.equal(hit.body.liveRevision, full.body.liveRevision)
  // A revision alone cannot prove unchanged: live fields can move before save.
  const revisionOnly = await call({ url: '/dsbot-bridge/roster?sinceRevision=0', headers: AUTH_HEADERS })
  assert.equal(revisionOnly.body.unchanged, undefined)
  assert.ok(Array.isArray(revisionOnly.body.bots))
})

test('sinceRevision + fingerprint detects live activity changes at the same revision', async () => {
  const state = SAMPLE_STATE()
  const { rt } = fakeRt(state)
  const call = makeCaller(rt)
  const full = await call({ headers: AUTH_HEADERS })
  const fingerprint = full.body.fingerprint
  const hit = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(hit.body.unchanged, true)
  assert.equal(hit.body.fingerprint, fingerprint)
  state.activity.dev = 'searching'
  const changed = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(changed.body.unchanged, undefined)
  assert.notEqual(changed.body.fingerprint, fingerprint)
  assert.ok(changed.body.liveRevision > full.body.liveRevision)
  assert.equal(changed.body.bots.find(bot => bot.id === 'dev').activity, 'searching')
  // The new fingerprint/liveRevision are accepted on the next poll.
  const hit2 = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${changed.body.fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(hit2.body.unchanged, true)
})

test('fingerprint covers the virtualize representation and host build; unchanged never crosses representations', async () => {
  const state = SAMPLE_STATE()
  const { rt } = fakeRt(state)
  const call = makeCaller(rt)
  const bare = await call({ headers: AUTH_HEADERS })
  assert.equal(bare.status, 200)
  const f0 = bare.body.fingerprint
  // Bare fingerprint reused on a virtualized request must not be reported unchanged.
  const v38 = await call({ url: `/dsbot-bridge/roster?virtualize=38&sinceRevision=7&sinceFingerprint=${f0}`, headers: AUTH_HEADERS })
  assert.equal(v38.body.unchanged, undefined)
  assert.equal(v38.body.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  assert.notEqual(v38.body.fingerprint, f0)
  // Same representation hits.
  const v38hit = await call({ url: `/dsbot-bridge/roster?virtualize=38&sinceRevision=7&sinceFingerprint=${v38.body.fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(v38hit.body.unchanged, true)
  // Different virtualize target is a different representation.
  const v99 = await call({ url: `/dsbot-bridge/roster?virtualize=99&sinceRevision=7&sinceFingerprint=${v38.body.fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(v99.body.unchanged, undefined)
  assert.notEqual(v99.body.fingerprint, v38.body.fingerprint)
  assert.equal(v99.body.bots.find(b => b.id === 'dev').sessionId, 'zr~99~part-dev-1')
  // Bare again with the virtualized fingerprint is a full answer, not unchanged.
  const bareAgain = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${v38.body.fingerprint}`, headers: AUTH_HEADERS })
  assert.equal(bareAgain.body.unchanged, undefined)
  // Host build changes invalidate the fingerprint even with the same revision.
  const previousBuild = process.env.DS_BOT_APP_VERSION
  try {
    process.env.DS_BOT_APP_VERSION = 'build-1'
    const built = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${f0}`, headers: AUTH_HEADERS })
    assert.equal(built.body.unchanged, undefined)
    assert.equal(built.body.host.build, 'build-1')
    assert.notEqual(built.body.fingerprint, f0)
    process.env.DS_BOT_APP_VERSION = 'build-2'
    const rebuilt = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${built.body.fingerprint}`, headers: AUTH_HEADERS })
    assert.equal(rebuilt.body.unchanged, undefined)
    assert.equal(rebuilt.body.host.build, 'build-2')
    assert.notEqual(rebuilt.body.fingerprint, built.body.fingerprint)
    const builtHit = await call({ url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${rebuilt.body.fingerprint}`, headers: AUTH_HEADERS })
    assert.equal(builtHit.body.unchanged, true)
  } finally {
    if (previousBuild === undefined) delete process.env.DS_BOT_APP_VERSION
    else process.env.DS_BOT_APP_VERSION = previousBuild
  }
})

test('bridge virtualize param wraps ids; bad param → 400', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const call = makeCaller(rt)
  const wrapped = await call({ url: '/dsbot-bridge/state?virtualize=38', headers: AUTH_HEADERS })
  assert.equal(wrapped.status, 200)
  assert.equal(wrapped.body.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  for (const bad of ['a~b', '', ' 38 ', '38\u0000', 'a b']) {
    const res = await call({ url: `/dsbot-bridge/state?virtualize=${encodeURIComponent(bad)}`, headers: AUTH_HEADERS })
    assert.equal(res.status, 400, `virtualize=${JSON.stringify(bad)}`)
  }
  // A raw percent-encoded NUL decodes into the parameter and is rejected the same way.
  assert.equal((await call({ url: '/dsbot-bridge/state?virtualize=38%00', headers: AUTH_HEADERS })).status, 400)
})

test('createBridgeHandler + createTeamIdentity integrate end-to-end over a real HTTP server', async () => {
  const state = SAMPLE_STATE()
  const { rt } = fakeRt(state)
  const server = createServer(createBridgeHandler(rt))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const base = `http://127.0.0.1:${port}`
  try {
    // Unauthenticated real request is refused.
    assert.equal((await fetch(`${base}/dsbot-bridge/roster`)).status, 401)
    const bareRes = await fetch(`${base}/dsbot-bridge/roster`, { headers: AUTH_HEADERS })
    assert.equal(bareRes.status, 200)
    const bare = await bareRes.json()
    assert.ok(bare.bots.some(b => b.id === 'dev'))
    const identity = createTeamIdentity()
    identity.follow('38', bare)
    assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-1')
    // A virtualized response can also be followed; identity stays bare and resolves both ways.
    const virtRes = await fetch(`${base}/dsbot-bridge/roster?virtualize=38`, { headers: AUTH_HEADERS })
    assert.equal(virtRes.status, 200)
    const virt = await virtRes.json()
    assert.equal(virt.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
    const identity2 = createTeamIdentity()
    identity2.follow('38', virt)
    assert.equal(identity2.resolveBot('38', 'dev').sessionId, 'part-dev-1')
    assert.equal(identity2.resolveBot('38', 'dev', { virtualize: true }).sessionId, 'zr~38~part-dev-1')
    // Poll with the virtualized fingerprint: unchanged, then a live change at the same revision.
    const hitRes = await fetch(`${base}/dsbot-bridge/roster?virtualize=38&sinceRevision=7&sinceFingerprint=${virt.fingerprint}`, { headers: AUTH_HEADERS })
    const hit = await hitRes.json()
    assert.equal(hit.unchanged, true)
    assert.deepEqual(identity2.follow('38', hit), { changed: [], revision: 7 })
    state.activity.dev = 'searching'
    const movedRes = await fetch(`${base}/dsbot-bridge/roster?virtualize=38&sinceRevision=7&sinceFingerprint=${virt.fingerprint}`, { headers: AUTH_HEADERS })
    const moved = await movedRes.json()
    assert.equal(moved.unchanged, undefined)
    assert.ok(moved.liveRevision > virt.liveRevision)
    const diff = identity2.follow('38', moved)
    assert.deepEqual(diff, { changed: [], revision: 7 })
    assert.equal(identity2.resolveBot('38', 'dev', { virtualize: true }).sessionId, 'zr~38~part-dev-1')
  } finally {
    await new Promise(resolve => server.close(resolve))
  }
})

// ---------------------------------------------------------------------------
// 5. install gating and zen-remote declaration
// ---------------------------------------------------------------------------

test('install registers route + declaration only when explicitly enabled with a valid token; dispose semantics hold (review safety ④, CX67X)', () => {
  const on = fakeRt(SAMPLE_STATE())
  installRemoteBridge(on.rt)
  assert.equal(on.registered.webServer.length, 1)
  assert.equal(on.registered.webServer[0].kind, 'prefix')
  assert.equal(on.registered.webServer[0].path, '/dsbot-bridge')
  assert.equal(on.registered.webServer[0].auth, 'anonymous', 'the bridge handles its own Bearer auth behind DSH web auth')
  assert.equal(on.registered.zenRemote.length, 1)

  // Nit 回归（round 2 / CX67X）：正常注入路径——bridge(declaration) 恰好调用一次，
  // dispose 不在挂载瞬间被误触发，只在执行 sub.effect 返回的清理回调后触发。
  const disposals = []
  const bridgeCalls = []
  const subEffects = []
  const sub = {
    zenRemote: { bridge: (d) => { bridgeCalls.push(d); return () => disposals.push('bridge') } },
    effect: (setup, label) => { const cleanup = setup(); subEffects.push({ cleanup, label }) },
  }
  on.registered.zenRemote[0](sub)
  assert.equal(bridgeCalls.length, 1, 'the declaration is registered exactly once at injection')
  assert.deepEqual(bridgeCalls[0].routes.map(r => r.path), ['/dsbot-bridge/roster', '/dsbot-bridge/state'])
  assert.deepEqual(disposals, [], 'dispose must not fire while the bridge is mounted')
  subEffects[0].cleanup()
  assert.deepEqual(disposals, ['bridge'])

  // Default-off and fail-closed configs register neither a route nor a declaration.
  for (const config of [{}, { remoteBridge: false }, { remoteBridge: true }, { remoteBridge: true, remoteBridgeToken: '' }, { remoteBridge: true, remoteBridgeToken: '   ' }, { remoteBridge: true, remoteBridgeToken: 42 }, { remoteBridge: true, remoteBridgeToken: 'short' }, { remoteBridge: true, remoteBridgeToken: 'x'.repeat(11) }]) {
    const off = fakeRt(SAMPLE_STATE(), { config })
    installRemoteBridge(off.rt)
    assert.equal(off.registered.webServer.length, 0, JSON.stringify(config))
    assert.equal(off.registered.zenRemote.length, 0, JSON.stringify(config))
  }
  // Opt-in without a valid token is warned about (and stays unmounted).
  const misconfigured = fakeRt(SAMPLE_STATE(), { config: { remoteBridge: true } })
  installRemoteBridge(misconfigured.rt)
  assert.equal(misconfigured.warned.length, 1)
  assert.match(String(misconfigured.warned[0][0]), /remoteBridgeToken/)
})

test('zen-remote refusing the declaration must not break the host (fail-closed, warned)', () => {
  const { rt, registered, warned } = fakeRt(SAMPLE_STATE())
  installRemoteBridge(rt)
  const zenRemote = { bridge: () => { throw new Error('version mismatch') } }
  registered.zenRemote[0]({ zenRemote, effect: setup => setup() })
  assert.equal(warned.length, 1)
  assert.match(String(warned[0][1]), /version mismatch/)
})

test('zen-remote refusal during a deferred Cordis setup is caught by the setup callback itself', () => {
  const { rt, registered, warned } = fakeRt(SAMPLE_STATE())
  installRemoteBridge(rt)
  let setup
  const sub = {
    zenRemote: { bridge: () => { throw new Error('late refusal') } },
    // Cordis may defer running the setup until the fiber is mounted later.
    effect: (fn, label) => { setup = { fn, label } },
  }
  registered.zenRemote[0](sub)
  assert.equal(warned.length, 0, 'registration itself succeeds before setup runs')
  assert.equal(typeof setup.fn, 'function')
  assert.doesNotThrow(() => setup.fn())
  assert.equal(warned.length, 1)
  assert.match(String(warned[0][1]), /late refusal/)
})

// ---- 2026-12-31 review round: host incarnation & stale floor ----

test('roster carries a persisted incarnation that increments across host restarts', () => {
  const state = SAMPLE_STATE()
  const host1 = fakeRt(state)
  const first = rosterView(host1.rt)
  assert.ok(Number.isInteger(first.incarnation) && first.incarnation >= 1)
  assert.equal(state.remoteBridge.incarnation, first.incarnation)
  const again = rosterView(host1.rt)
  assert.equal(again.incarnation, first.incarnation, 'same host runtime reuses its incarnation')
  assert.equal(again.liveRevision, first.liveRevision)
  const host2 = fakeRt(state)
  const second = rosterView(host2.rt)
  assert.equal(second.incarnation, first.incarnation + 1, 'a restart increments the incarnation')
  assert.notEqual(second.fingerprint, first.fingerprint, 'the fingerprint covers the incarnation')
})

test('a newer incarnation is accepted after a host restart even when the wall clock rolls back', async (t) => {
  const state = SAMPLE_STATE()
  const realNow = Date.now
  t.after(() => { Date.now = realNow })
  // Fresh module instances simulate a real host process restart (a new liveCounter).
  const host1Module = await import('../src/host/remote-bridge.js?clock-rollback-restart-1')
  Date.now = () => 5_000_000
  const first = host1Module.rosterView(fakeRt(state).rt)
  const identity = createTeamIdentity()
  identity.follow('38', first)
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-1')

  Date.now = () => 1_000_000 // clock rolled back across the restart
  state.chatOf.dev = 'part-dev-2'
  const host2Module = await import('../src/host/remote-bridge.js?clock-rollback-restart-2')
  const second = host2Module.rosterView(fakeRt(state).rt)
  assert.equal(second.incarnation, first.incarnation + 1)
  assert.equal(second.revision, first.revision)
  assert.ok(second.liveRevision < first.liveRevision, 'the new host wall clock went backwards')
  // Same revision, new incarnation, lower liveRevision: accepted as the newer generation.
  assert.deepEqual(identity.follow('38', second), { changed: ['dev'], revision: second.revision })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-2')
  // The previous incarnation is older even though its liveRevision is higher: it cannot roll the cache back.
  assert.throws(() => identity.follow('38', first), isCode('STALE'))
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-2')
  // A delayed old-incarnation snapshot with a higher revision is ignored instead of overwriting the new cache.
  assert.deepEqual(
    identity.follow('38', { ...first, revision: first.revision + 1 }),
    { changed: [], revision: second.revision },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-2')

  // A later save on the new incarnation is accepted even though its liveRevision is still below the old wall clock.
  Date.now = () => 900_000
  state.chatOf.dev = 'part-dev-3'
  state.revision = 8
  const host3Module = await import('../src/host/remote-bridge.js?clock-rollback-restart-3')
  const third = host3Module.rosterView(fakeRt(state).rt)
  assert.equal(third.incarnation, second.incarnation + 1)
  assert.ok(third.liveRevision < first.liveRevision)
  assert.deepEqual(identity.follow('38', third), { changed: ['dev'], revision: 8 })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-3')
})

test('a team state reset keeps the incarnation monotonic and needs an explicit rewind without allowing delayed old snapshots back in', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bridge-reset-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const mod = await import('../src/host/remote-bridge.js?state-reset-incarnation')
  const state1 = SAMPLE_STATE()
  const first = mod.rosterView(fakeRt(state1, { home }).rt)
  assert.equal(first.incarnation, 1)
  const identity = createTeamIdentity()
  identity.follow('38', first)
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-1')

  // The team state file was deleted/reset (no remoteBridge, revision 0, new session ids),
  // while the bridge state file under home survives and keeps the generation monotonic.
  const state2 = SAMPLE_STATE()
  state2.revision = 0
  state2.chatOf.dev = 'part-dev-reset'
  const reset = mod.rosterView(fakeRt(state2, { home }).rt)
  assert.equal(reset.incarnation, 2, 'the bridge state file keeps the incarnation monotonic across a team state reset')
  assert.equal(reset.revision, 0)
  assert.equal(state2.remoteBridge.incarnation, 2)
  // A revision rewind is still a rewind (STALE) even though the incarnation went up.
  assert.throws(() => identity.follow('38', reset), isCode('STALE', /forget\("38"\)/))
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // A delayed pre-reset snapshot (even with a higher revision) cannot clear the rewind barrier.
  assert.throws(() => identity.follow('38', { ...first, revision: first.revision + 1 }), isCode('STALE', /forget\("38"\)/))
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // Explicit allowRewind recovers the reset baseline.
  assert.deepEqual(identity.follow('38', reset, { allowRewind: true }), { changed: ['dev'], revision: 0 })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-reset')
  // After allowRewind the old incarnation is older and is ignored rather than rolling the reset cache back.
  assert.deepEqual(identity.follow('38', first), { changed: [], revision: 0 })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'part-dev-reset')
  // forget + re-discover is the other recovery path.
  const recovered = createTeamIdentity()
  recovered.follow('38', first)
  recovered.forget('38')
  recovered.follow('38', reset)
  assert.equal(recovered.resolveBot('38', 'dev').sessionId, 'part-dev-reset')
})

test('a reset snapshot while already stale raises the stale floor so a delayed pre-reset snapshot cannot clear it', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, liveRevision: 100, bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] })
  // Same-revision content conflict: stale with floor liveRevision=100.
  assert.throws(
    () => identity.follow('38', { revision: 7, liveRevision: 100, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // The reset snapshot (rev2/live5000) is rejected while stale but must raise the floor to 5000.
  assert.throws(
    () => identity.follow('38', { revision: 2, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'p-new-2', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  // A delayed pre-reset snapshot (rev8/live101) must not clear the barrier or overwrite the cache.
  assert.throws(
    () => identity.follow('38', { revision: 8, liveRevision: 101, bots: [{ id: 'dev', sessionId: 'p-old-8', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // forget + re-discover the reset snapshot recovers.
  identity.forget('38')
  identity.follow('38', { revision: 2, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'p-new-2', name: 'D' }], rooms: [] })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p-new-2')
})

test('the stale floor records the incarnation: a delayed same-incarnation snapshot cannot clear it while a new incarnation can', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, incarnation: 1, liveRevision: 100, bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] })
  assert.throws(
    () => identity.follow('38', { revision: 7, incarnation: 1, liveRevision: 100, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  assert.throws(
    () => identity.follow('38', { revision: 2, incarnation: 1, liveRevision: 5000, bots: [{ id: 'dev', sessionId: 'p-reset', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  // Delayed pre-reset snapshot in the same incarnation is still trapped behind the floor.
  assert.throws(
    () => identity.follow('38', { revision: 8, incarnation: 1, liveRevision: 101, bots: [{ id: 'dev', sessionId: 'p-old-8', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // A newer host incarnation is a new generation and can clear the rewind barrier even with a rolled-back liveRevision.
  assert.deepEqual(
    identity.follow('38', { revision: 8, incarnation: 2, liveRevision: 50, bots: [{ id: 'dev', sessionId: 'p-new', name: 'D' }], rooms: [] }),
    { changed: ['dev'], revision: 8 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p-new')
})

// ---- 2027-01-01 review round: barrier pair, read-only persistence, adopt/lock takeover ----

test('a stale barrier compares (incarnation, liveRevision) as one lexicographic pair', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, incarnation: 1, liveRevision: 5_000_000, bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] })
  // A restarted host with a rolled-back clock rewinds the revision: the barrier
  // must record the new generation pair (inc 2, live 1_000_000), never inc 2
  // combined with the old generation's live epoch (5_000_000).
  assert.throws(
    () => identity.follow('38', { revision: 2, incarnation: 2, liveRevision: 1_000_000, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  // A later snapshot of the SAME new incarnation that exceeds its own live floor is accepted.
  assert.deepEqual(
    identity.follow('38', { revision: 10, incarnation: 2, liveRevision: 1_000_005, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    { changed: ['dev'], revision: 10 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p2')
  // A delayed pre-restart generation (even at a higher revision) is ignored instead of overwriting the cache.
  assert.deepEqual(
    identity.follow('38', { revision: 11, incarnation: 1, liveRevision: 5_000_001, bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] }),
    { changed: [], revision: 10 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p2')
})

test('a rewind barrier raised from a legacy snapshot still blocks same-incarnation snapshots at a higher revision', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, liveRevision: 100, bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] })
  // Legacy followed snapshot (no incarnation), then a generation-carrying rewind.
  assert.throws(
    () => identity.follow('38', { revision: 2, incarnation: 5, liveRevision: 50, bots: [{ id: 'dev', sessionId: 'p-reset', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  // Higher revision, same incarnation as the barrier: must NOT clear the barrier.
  assert.throws(
    () => identity.follow('38', { revision: 8, incarnation: 5, liveRevision: 60, bots: [{ id: 'dev', sessionId: 'p-old-8', name: 'D' }], rooms: [] }),
    isCode('STALE', /forget\("38"\)/),
  )
  assert.throws(() => identity.resolveBot('38', 'dev'), isCode('STALE'))
  // Only a strictly newer incarnation (or forget/allowRewind) recovers it.
  assert.deepEqual(
    identity.follow('38', { revision: 9, incarnation: 6, liveRevision: 10, bots: [{ id: 'dev', sessionId: 'p-new', name: 'D' }], rooms: [] }),
    { changed: ['dev'], revision: 9 },
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p-new')
})

test('a read-only host keeps incarnation ordering in memory without touching state or the bridge state file', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bridge-ro-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = SAMPLE_STATE()
  const host = fakeRt(state, { home, loaded: false, readOnly: 'another dsh holds the team lock' })
  installRemoteBridge(host.rt)
  assert.equal(host.hooks.load.length, 1, 'install registers an onLoad persist hook')
  await host.rt.load()
  assert.equal(state.remoteBridge, undefined, 'read-only host must not modify state.remoteBridge')
  assert.equal(existsSync(join(home, 'remote-bridge-state.json')), false, 'read-only host must not write the state file')
  assert.equal(host.saves.length, 0, 'read-only host must not call save()')
  // rosterView still returns an in-memory incarnation for ordering.
  const roster = rosterView(host.rt)
  assert.ok(Number.isInteger(roster.incarnation) && roster.incarnation >= 1)
  assert.equal(roster.incarnation, 1, 'computed from the readable on-disk/state generation without writing')
})

test('persistIncarnation re-checks read-only after load and writes nothing when the store turns read-only', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bridge-ro-after-load-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = SAMPLE_STATE()
  let isLoaded = false
  const host = fakeRt(state, { home, loaded: false, readOnly: () => undefined })
  host.rt.hasLoaded = () => isLoaded
  host.rt.load = async () => {
    isLoaded = true
    // The load discovers a newer DS Bot wrote the state file → host is read-only now.
    host.rt.readOnly = () => 'state file was written by a newer DS Bot'
    for (const fn of host.hooks.load) await fn()
  }
  installRemoteBridge(host.rt)
  await host.rt.load()
  assert.equal(state.remoteBridge, undefined, 'read-only after load must not mutate state')
  assert.equal(existsSync(join(home, 'remote-bridge-state.json')), false, 'read-only after load must not write the file')
  assert.equal(host.saves.length, 0, 'read-only after load must not save')
})

test('onLoad persists the incarnation and a skipped save stays unpersisted until a later persist retries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bridge-skipped-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = SAMPLE_STATE()
  let mode = 'skip'
  const host = fakeRt(state, { home, loaded: false, saveResult: () => (mode === 'skip' ? { skipped: 'another dsh holds the team lock', epoch: 1, durable: false } : { epoch: 1, durable: false }) })
  installRemoteBridge(host.rt)
  await host.rt.load()
  assert.equal(state.remoteBridge.incarnation, 1)
  assert.equal(host.saves.length, 1, 'onLoad persisted (or attempted) once')
  assert.equal(mode, 'skip')
  const fileAfterSkip = JSON.parse(readFileSync(join(home, 'remote-bridge-state.json'), 'utf8'))
  assert.equal(fileAfterSkip.incarnation, 1, 'the side file is written atomically before save')

  // Same incarnation is reused; because the save was skipped, a later persist retries.
  mode = 'ok'
  await host.rt.load()
  assert.equal(host.saves.length, 2, 'skipped save must not mark the incarnation as persisted')
  assert.equal(state.remoteBridge.incarnation, 1, 'the incarnation is not bumped again on retry')

  // After a successful save the bookmark holds and further persists do not save.
  await host.rt.load()
  assert.equal(host.saves.length, 2, 'a persisted incarnation is not saved again')
})

test('adopt and lock takeover re-persist a fresh incarnation after state.remoteBridge is replaced', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bridge-adopt-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = SAMPLE_STATE()
  const host = fakeRt(state, { home, loaded: false })
  installRemoteBridge(host.rt)
  assert.equal(host.hooks.adopted.length, 1, 'install subscribes to onAdopted')
  assert.equal(host.hooks.lockTakeover.length, 1, 'install subscribes to onLockTakeover')
  await host.rt.load()
  assert.equal(state.remoteBridge.incarnation, 1)
  const savesAfterLoad = host.saves.length

  // Another host's state is adopted and overwrites state.remoteBridge (here: drops it).
  delete state.remoteBridge
  for (const fn of host.hooks.adopted) fn({ migrated: false })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(Number.isInteger(state.remoteBridge?.incarnation) && state.remoteBridge.incarnation >= 2, 'adopt re-persisted a fresh incarnation into state')
  assert.ok(host.saves.length > savesAfterLoad, 'adopt scheduled a save')
  assert.equal(JSON.parse(readFileSync(join(home, 'remote-bridge-state.json'), 'utf8')).incarnation, state.remoteBridge.incarnation)

  // A lock takeover also re-persists (state replaced by the adopted file again).
  delete state.remoteBridge
  const savesBeforeTakeover = host.saves.length
  for (const fn of host.hooks.lockTakeover) fn({ locked: true, ready: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(Number.isInteger(state.remoteBridge?.incarnation) && state.remoteBridge.incarnation >= 3, 'lock takeover re-persisted a fresh incarnation')
  assert.ok(host.saves.length > savesBeforeTakeover, 'lock takeover scheduled a save')
})

test('adopt/lock takeover events in the same turn coalesce into one re-persist', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-bridge-adopt-coalesce-'))
  t.after(() => rmSync(home, { recursive: true, force: true }))
  const state = SAMPLE_STATE()
  const host = fakeRt(state, { home, loaded: false })
  installRemoteBridge(host.rt)
  await host.rt.load()
  const savesBefore = host.saves.length
  delete state.remoteBridge
  for (const fn of host.hooks.adopted) fn({ migrated: false })
  for (const fn of host.hooks.lockTakeover) fn({ locked: true, ready: true })
  await new Promise(resolve => setTimeout(resolve, 10))
  assert.equal(state.remoteBridge.incarnation, 2, 'one microtask bumps once')
  assert.equal(host.saves.length, savesBefore + 1, 'one coalesced save')
})
