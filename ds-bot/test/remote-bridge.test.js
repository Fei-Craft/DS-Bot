// Tests for the cross-machine read-only bridge (issue #104, A-track step 1).
// Covers the review fixes: allowlist pruning, server-side virtualization, the
// stable identity map (unchanged idempotence, revision monotonicity), the
// screened HTTP surface (Bearer / loopback / relay markers), and install gating.
import assert from 'node:assert/strict'
import { test } from 'node:test'

import {
  createBridgeHandler,
  createTeamIdentity,
  install as installRemoteBridge,
  rosterView,
  virtualizeRoster,
  RemoteIdentityError,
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

function fakeRt(state, { config = {}, failRoster = false } = {}) {
  const registered = { webServer: [], zenRemote: [] }
  const warned = []
  const effects = []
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
    warn: (...args) => warned.push(args),
    chatOf: botId => state.chatOf?.[botId] ?? `part-${botId}`,
    sessionOfRoom: room => `room-part-${room.id}`,
    activityView: () => { if (failRoster) throw new Error('host state hiccup'); return state.activity ?? {} },
    isMain: botId => (state.mainBotIds ?? []).includes(botId),
  }
  return { rt, registered, warned, effects }
}

// 1. roster 裁剪：白名单字段、隐私 Bot 不可见、main 由 mainBotIds/isMain 驱动
test('roster view is an allowlist mirror driven by mainBotIds (bug④)', () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const roster = rosterView(rt)
  const json = JSON.stringify(roster)
  assert.equal(roster.revision, 7)
  assert.equal(roster.bots.length, 2) // private Bot 被排除
  const dev = roster.bots.find(b => b.id === 'dev')
  assert.equal(dev.sessionId, 'part-dev-1')
  assert.equal(dev.activity, 'working')
  assert.equal(dev.model, 'glm53-flash') // bot.model 直取
  assert.equal(roster.bots.find(b => b.id === 'chief').main, true) // mainBotIds/isMain 驱动，非 bot.main
  assert.equal(roster.bots.find(b => b.id === 'chief').model, 'glm53-flash') // appliedModel 回退
  assert.equal(roster.rooms[0].sessionId, 'room-part-warroom')
  for (const forbidden of ['secrets', 'secretRequests', 'connectorRequests', 'approvals',
    'questions', 'pairing', 'memory', 'capabilities', 'im', 'computer', 'phone', 'inbox', 'hidden']) {
    assert.equal(json.includes(`"${forbidden}"`), false, `roster must not carry "${forbidden}"`)
  }
})

test('roster visibility: private bots and stale ids leak neither bots nor mainBotIds/members', () => {
  const state = SAMPLE_STATE()
  state.mainBotIds = ['chief', 'hidden', 'ghost'] // stale/private ids must not surface
  state.rooms.warroom.members = ['chief', 'dev', 'hidden', 'ghost']
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  assert.deepEqual(roster.mainBotIds, ['chief'])
  assert.deepEqual(roster.rooms[0].members, ['chief', 'dev'])
})

test('roster strings are sanitized (control chars stripped, length capped) — S-07', () => {
  const state = SAMPLE_STATE()
  state.bots.dev.name = '开\u0007发\u001f\u001b[31m攻击'
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  assert.equal(roster.bots.find(b => b.id === 'dev').name.includes('\u001b'), false)
  assert.equal(roster.bots.find(b => b.id === 'dev').name.includes('\u0007'), false)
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

// 2. 服务端虚拟化
test('virtualize wraps session ids as zr~<server>~<id> (server-side, closes rewriteIds blind spot)', () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const roster = virtualizeRoster(rosterView(rt), '38')
  assert.equal(roster.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  assert.equal(roster.rooms[0].sessionId, 'zr~38~room-part-warroom')
  assert.equal(roster.bots.find(b => b.id === 'dev').id, 'dev') // bot id 不包壳：稳定身份
  const again = virtualizeRoster(roster, '38')
  assert.equal(again.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
})

test('virtualize rejects empty or tilde-carrying server ids (fail-closed)', () => {
  assert.throws(() => virtualizeRoster({ bots: [], rooms: [] }, ''))
  assert.throws(() => virtualizeRoster({ bots: [], rooms: [] }, 'a~b'))
})

// 3. 身份映射层
test('identity map resolves stable bot ids across part switches (F-07)', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, bots: [{ id: 'dev', sessionId: 'part-dev-1', name: '开发' }], rooms: [] })
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'part-dev-1', revision: 7, name: '开发' })
  const diff = identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'part-dev-3', name: '开发' }], rooms: [] })
  assert.deepEqual(diff.changed, ['dev'])
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'part-dev-3', revision: 8, name: '开发' })
  assert.throws(() => identity.resolveBot('38', 'dev', { expectRevision: 7 }), (error) => {
    assert.ok(error instanceof RemoteIdentityError)
    assert.equal(error.code, 'STALE')
    return true
  })
})

test('follow() treats { unchanged: true } as idempotent — the map is never wiped (bug⑤)', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 7, bots: [{ id: 'dev', sessionId: 'p1', name: 'x' }], rooms: [] })
  // 服务端 sinceRevision 命中时的应答形状：无 bots/rooms 字段
  const result = identity.follow('38', { unchanged: true, revision: 7 })
  assert.deepEqual(result, { changed: [], revision: 7 })
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p1', revision: 7, name: 'x' })
  // revision 不一致的 unchanged 应答是异常，拒绝而非清空
  assert.throws(() => identity.follow('38', { unchanged: true, revision: 9 }), (error) => error.code === 'BAD_ROSTER')
  assert.deepEqual(identity.resolveBot('38', 'dev').sessionId, 'p1')
})

test('follow() rejects non-array snapshots and revision rewinds (bug⑤)', () => {
  const identity = createTeamIdentity()
  identity.follow('38', { revision: 9, bots: [{ id: 'dev', sessionId: 'p9', name: 'x' }], rooms: [] })
  assert.throws(() => identity.follow('38', { revision: 10 }), (error) => error.code === 'BAD_ROSTER')
  assert.throws(() => identity.follow('38', { revision: 10, bots: 'dev', rooms: [] }), (error) => error.code === 'BAD_ROSTER')
  // 乱序旧快照：拒绝倒退，已跟随的新 part 不被回滚
  assert.throws(() => identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'p8', name: 'x' }], rooms: [] }), (error) => error.code === 'STALE')
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p9')
})

test('follow() validates input before touching teams and rejects bad revisions (review round 2)', () => {
  const identity = createTeamIdentity()
  // 负数/非整数 revision 一律 BAD_ROSTER
  assert.throws(() => identity.follow('38', { revision: -1, unchanged: true }), (error) => error.code === 'BAD_ROSTER')
  assert.throws(() => identity.follow('38', { revision: 1.5, bots: [], rooms: [] }), (error) => error.code === 'BAD_ROSTER')
  // 无效应答不得在 teams 里残留半初始化记录：随后正常 follow 应成功
  assert.throws(() => identity.follow('38', { revision: 5 }), (error) => error.code === 'BAD_ROSTER')
  identity.follow('38', { revision: 5, bots: [{ id: 'dev', sessionId: 'p5', name: 'x' }], rooms: [] })
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p5')
  // unchanged 但未做过全量发现 → BAD_ROSTER（不得凭空返回幂等）
  assert.throws(() => identity.follow('174', { unchanged: true, revision: 3 }), (error) => error.code === 'BAD_ROSTER')
  // revision 倒退拒绝
  assert.throws(() => identity.follow('38', { revision: 4, bots: [{ id: 'dev', sessionId: 'p4', name: 'x' }], rooms: [] }), (error) => error.code === 'STALE')
})

test('follow rejects malformed ids/sessionIds and duplicates without mutating the cache', () => {
  const identity = createTeamIdentity()
  identity.follow('38', {
    revision: 1,
    bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }],
    rooms: [{ id: 'r1', sessionId: 'rp1', name: 'R' }],
  })
  const badRosters = [
    { revision: 2, bots: [{ id: '', sessionId: 'p2', name: 'bad' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2' }, { id: 'dev', sessionId: 'p3' }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: undefined }], rooms: [] },
    { revision: 2, bots: [{ id: 'dev', sessionId: 'p2' }], rooms: [{ id: 'r1', sessionId: 'rp2' }, { id: 'r1', sessionId: 'rp3' }] },
    { revision: 2, bots: [null], rooms: [] },
  ]
  for (const bad of badRosters) {
    assert.throws(() => identity.follow('38', bad), error => error.code === 'BAD_ROSTER')
  }
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p1', revision: 1, name: 'D' })
  assert.deepEqual(identity.resolveRoom('38', 'r1'), { sessionId: 'rp1', revision: 1, name: 'R' })
})

test('follow same revision is idempotent or rejects conflicting content', () => {
  const identity = createTeamIdentity()
  const roster = { revision: 7, bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }], rooms: [] }
  identity.follow('38', roster)
  assert.deepEqual(identity.follow('38', roster), { changed: [], revision: 7 })
  assert.throws(
    () => identity.follow('38', { revision: 7, bots: [{ id: 'dev', sessionId: 'p2', name: 'D' }], rooms: [] }),
    error => error.code === 'BAD_ROSTER',
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p1')
})

test('virtualized and bare session ids normalize into one identity namespace', () => {
  const identity = createTeamIdentity()
  const bare = {
    revision: 7,
    bots: [{ id: 'dev', sessionId: 'p1', name: 'D' }],
    rooms: [{ id: 'r1', sessionId: 'rp1', name: 'R' }],
  }
  identity.follow('38', virtualizeRoster(bare, '38'))
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'p1', revision: 7, name: 'D' })
  assert.deepEqual(identity.resolveBot('38', 'dev', { virtualize: true }), { sessionId: 'zr~38~p1', revision: 7, name: 'D' })
  assert.deepEqual(identity.resolveRoom('38', 'r1', { virtualize: true }), { sessionId: 'zr~38~rp1', revision: 7, name: 'R' })
  assert.deepEqual(identity.follow('38', bare), { changed: [], revision: 7 })
  assert.throws(
    () => identity.follow('38', { revision: 8, bots: [{ id: 'dev', sessionId: 'zr~99~p1', name: 'D' }], rooms: [] }),
    error => error.code === 'BAD_ROSTER',
  )
  assert.equal(identity.resolveBot('38', 'dev').sessionId, 'p1')
  assert.throws(() => virtualizeRoster({ bots: [{ sessionId: 'zr~99~x' }], rooms: [] }, '38'))
})

test('identity map refuses unknown bots/rooms instead of guessing (F-06)', () => {
  const identity = createTeamIdentity()
  assert.throws(() => identity.resolveBot('38', 'ghost'), (error) => error.code === 'UNKNOWN_BOT')
  identity.follow('38', { revision: 1, bots: [{ id: 'dev', sessionId: 'p1', name: 'x' }], rooms: [{ id: 'r1', sessionId: 'rp1', name: 'y' }] })
  assert.throws(() => identity.resolveBot('38', 'dev', { expectRevision: 2 }), (error) => error.code === 'STALE')
  // resolveRoom 与 resolveBot 对称的版本校验（评审 nits）
  assert.deepEqual(identity.resolveRoom('38', 'r1', { expectRevision: 1 }).sessionId, 'rp1')
  assert.throws(() => identity.resolveRoom('38', 'r1', { expectRevision: 2 }), (error) => error.code === 'STALE')
  identity.forget('38')
  assert.throws(() => identity.resolveRoom('38', 'r1'), (error) => error.code === 'UNKNOWN_ROOM')
})

// 4. HTTP 面
function callHandler(rt, { method = 'GET', url = '/dsbot-bridge/roster', remoteAddress = '127.0.0.1', headers: passedHeaders = {} }) {
  const handler = createBridgeHandler(rt)
  const req = { method, url, socket: { remoteAddress }, headers: { host: '127.0.0.1', ...passedHeaders } }
  const res = { status: undefined, body: undefined, hdr: undefined }
  res.writeHead = (status, h) => { res.status = status; res.hdr = h }
  res.end = (body) => { res.body = JSON.parse(body) }
  return Promise.resolve(handler(req, res)).then(() => res)
}

test('bridge serves GET roster on clean loopback; refuses writes (405) and unknown routes (404)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const ok = await callHandler(rt, { url: '/dsbot-bridge/roster' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.bots.length, 2)
  assert.equal(ok.hdr['x-dsbot-bridge'], 'read-only')
  const write = await callHandler(rt, { method: 'POST', url: '/dsbot-bridge/roster' })
  assert.equal(write.status, 405)
  const missing = await callHandler(rt, { url: '/dsbot-bridge/secret' })
  assert.equal(missing.status, 404)
})

test('relay markers and foreign Host break the credential-free loopback pass (review safety ③, round 2: anchored isLoopbackHost)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  for (const markers of [
    { origin: 'https://evil.test' },                 // DNS rebinding / cross-origin probe
    { 'x-forwarded-for': '1.2.3.4' },                // local reverse proxy relay
    { forwarded: 'for=1.2.3.4' },
    { 'x-real-ip': '1.2.3.4' },
    { host: 'attacker.example' },                    // foreign Host header
    { host: undefined },                             // missing Host header entirely
    { host: 'localhost@other-host' },                // suffix smuggling (round 2)
    { host: '127.0.0.1@other-host' },
    { host: '[::1]evil' },
    { host: '[::1]:bad' },
    { host: 'localhost:65536' },                     // invalid port
  ]) {
    const headers = { host: '127.0.0.1', ...markers }
    const res = await callHandler(rt, { headers })
    assert.equal(res.status, 403, `expected 403 for ${JSON.stringify(markers)}`)
  }
  // 干净回环（含端口/本机名/IPv6 带端口）放行
  assert.equal((await callHandler(rt, { headers: { host: '127.0.0.1:1933' } })).status, 200)
  assert.equal((await callHandler(rt, { headers: { host: 'localhost' } })).status, 200)
  assert.equal((await callHandler(rt, { headers: { host: '[::1]:1933' } })).status, 200)
})

test('a configured remoteBridgeToken screens even loopback and only accepts Bearer (review safety ①②)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE(), { config: { remoteBridgeToken: 'bridge-secret' } })
  // 配置了 token：回环也必须带凭据
  const bare = await callHandler(rt, {})
  assert.equal(bare.status, 401)
  // Query token 明确拒绝（不入代理日志）
  const inQuery = await callHandler(rt, { url: '/dsbot-bridge/roster?token=bridge-secret' })
  assert.equal(inQuery.status, 400)
  // Bearer 正确/错误（大小写不敏感前缀，RFC 9110）
  const good = await callHandler(rt, { headers: { authorization: 'Bearer bridge-secret' } })
  assert.equal(good.status, 200)
  const lower = await callHandler(rt, { headers: { authorization: 'bearer bridge-secret' } })
  assert.equal(lower.status, 200)
  const bad = await callHandler(rt, { headers: { authorization: 'Bearer wrong' } })
  assert.equal(bad.status, 401)
  // 浏览器 Origin 即使带正确 token 也拒绝（跨站页面不得触达本机 API）
  const crossOrigin = await callHandler(rt, { headers: { authorization: 'Bearer bridge-secret', origin: 'https://evil.test' } })
  assert.equal(crossOrigin.status, 403)
  // 非回环 + Bearer 正确 → 放行（token 是唯一的外部通道）
  const lan = await callHandler(rt, { remoteAddress: '192.168.1.5', headers: { authorization: 'Bearer bridge-secret' } })
  assert.equal(lan.status, 200)
  // 未配置 token 时带 Bearer → 明确报错
  const { rt: rtNoToken } = fakeRt(SAMPLE_STATE())
  const stray = await callHandler(rtNoToken, { headers: { authorization: 'Bearer whatever' } })
  assert.equal(stray.status, 400)
})

test('remoteBridgeToken fails closed on empty-string and non-string values (review round 2)', async () => {
  for (const badConfig of [{ remoteBridgeToken: '' }, { remoteBridgeToken: true }, { remoteBridgeToken: 42 }]) {
    const { rt } = fakeRt(SAMPLE_STATE(), { config: badConfig })
    const res = await callHandler(rt, {})
    assert.equal(res.status, 401, `${JSON.stringify(badConfig)} must fail closed`)
  }
})

test('the handler refreshes host state before reading the roster (review round 2,必修3)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  let refreshed = 0
  rt.refresh = async () => { refreshed += 1 }
  const res = await callHandler(rt, { url: '/dsbot-bridge/roster' })
  assert.equal(res.status, 200)
  assert.equal(refreshed, 1, 'roster reads must follow a state refresh')
  // refresh 失败 → 500 JSON（不悬挂、不假成功）
  rt.refresh = async () => { throw new Error('disk busy') }
  const failed = await callHandler(rt, { url: '/dsbot-bridge/roster' })
  assert.equal(failed.status, 500)
  assert.equal(failed.body.error, 'internal')
})

test('malformed request URLs answer 400 (review round 2, 改进③)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const absolute = await callHandler(rt, { url: 'http://evil.test/dsbot-bridge/roster' })
  assert.equal(absolute.status, 400)
  const weird = await callHandler(rt, { url: '/dsbot-bridge/roster%' })
  assert.notEqual(weird.status, 500, 'a decodable odd path is routed normally, never a 500')
})

test('sinceRevision: absent/empty means full answer even at revision 0 (bug③)', async () => {
  const state = SAMPLE_STATE()
  state.revision = 0
  const { rt } = fakeRt(state)
  const full = await callHandler(rt, { url: '/dsbot-bridge/roster' })
  assert.equal(full.body.unchanged, undefined)
  assert.ok(Array.isArray(full.body.bots))
  const emptyParam = await callHandler(rt, { url: '/dsbot-bridge/roster?sinceRevision=' })
  assert.equal(emptyParam.body.unchanged, undefined)
  const hit = await callHandler(rt, { url: `/dsbot-bridge/roster?sinceRevision=0&sinceFingerprint=${full.body.fingerprint}` })
  assert.equal(hit.body.unchanged, true)
  // A revision alone cannot prove unchanged: live fields can move before save.
  const revisionOnly = await callHandler(rt, { url: '/dsbot-bridge/roster?sinceRevision=0' })
  assert.equal(revisionOnly.body.unchanged, undefined)
  assert.ok(Array.isArray(revisionOnly.body.bots))
})

test('sinceRevision + fingerprint detects live activity changes at the same revision', async () => {
  const state = SAMPLE_STATE()
  const { rt } = fakeRt(state)
  const full = await callHandler(rt, { url: '/dsbot-bridge/roster' })
  const fingerprint = full.body.fingerprint
  const hit = await callHandler(rt, { url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${fingerprint}` })
  assert.equal(hit.body.unchanged, true)
  assert.equal(hit.body.fingerprint, fingerprint)
  state.activity.dev = 'searching'
  const changed = await callHandler(rt, { url: `/dsbot-bridge/roster?sinceRevision=7&sinceFingerprint=${fingerprint}` })
  assert.equal(changed.body.unchanged, undefined)
  assert.notEqual(changed.body.fingerprint, fingerprint)
  assert.equal(changed.body.bots.find(bot => bot.id === 'dev').activity, 'searching')
})

test('roster build failure answers 500 JSON instead of hanging (review improvement ②)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE(), { failRoster: true })
  const res = await callHandler(rt, {})
  assert.equal(res.status, 500)
  assert.equal(res.body.error, 'internal')
  assert.equal(JSON.stringify(res.body).includes('hiccup'), false, 'internal error text is not echoed')
})

test('bridge virtualize param wraps ids; bad param → 400', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const wrapped = await callHandler(rt, { url: '/dsbot-bridge/state?virtualize=38' })
  assert.equal(wrapped.status, 200)
  assert.equal(wrapped.body.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  const bad = await callHandler(rt, { url: '/dsbot-bridge/state?virtualize=a~b' })
  assert.equal(bad.status, 400)
})

// 5. 安装门控与 zen-remote 声明
test('install registers route + declaration; the remoteBridge=false switch gates both (review safety ④)', () => {
  const on = fakeRt(SAMPLE_STATE())
  installRemoteBridge(on.rt)
  assert.equal(on.registered.webServer.length, 1)
  assert.equal(on.registered.webServer[0].kind, 'prefix')
  assert.equal(on.registered.webServer[0].path, '/dsbot-bridge')
  assert.equal(on.registered.zenRemote.length, 1)

  // Nit 回归（round 2）：正常注入路径——bridge(declaration) 恰好调用一次，
  // dispose 不在挂载瞬间被误触发，只在执行 sub.effect 返回的清理回调后触发。
  const disposals = []
  const bridgeCalls = []
  const sub = {
    zenRemote: { bridge: (d) => { bridgeCalls.push(d); return () => disposals.push('bridge') } },
    effect: (setup, label) => { const cleanup = setup(); subEffects.push({ cleanup, label }) },
  }
  const subEffects = []
  on.registered.zenRemote[0](sub)
  assert.equal(bridgeCalls.length, 1, 'the declaration is registered exactly once at injection')
  assert.deepEqual(disposals, [], 'dispose must not fire while the bridge is mounted')
  subEffects[0].cleanup()
  assert.deepEqual(disposals, ['bridge'])

  const off = fakeRt(SAMPLE_STATE(), { config: { remoteBridge: false } })
  installRemoteBridge(off.rt)
  assert.equal(off.registered.webServer.length, 0)
  assert.equal(off.registered.zenRemote.length, 0)
})

test('zen-remote refusing the declaration must not break the host (fail-closed, warned)', () => {
  const { rt, registered, warned } = fakeRt(SAMPLE_STATE())
  installRemoteBridge(rt)
  const zenRemote = { bridge: () => { throw new Error('version mismatch') } }
  registered.zenRemote[0]({ zenRemote, effect: setup => setup() })
  assert.equal(warned.length, 1)
  assert.match(String(warned[0][1]), /version mismatch/)
})
