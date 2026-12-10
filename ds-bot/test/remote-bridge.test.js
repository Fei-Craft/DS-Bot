// Tests for the cross-machine read-only bridge (issue #104, A-track step 1).
// L0 coverage: identity mapping, protocol shape, pruning, virtualization,
// read-only enforcement and auth surface. Fully offline; no real hosts.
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

const BOT = (id, extra = {}) => ({ id, name: `Bot-${id}`, ...extra })

function fakeRt(state, { config = {} } = {}) {
  const registered = { webServer: [], zenRemote: [] }
  const warned = []
  const ctx = {
    inject(names, fn) {
      if (names[0] === 'webServer') fn({ webServer: { register: rec => registered.webServer.push(rec) }, effect: (execute) => execute() })
      if (names[0] === 'zenRemote') registered.zenRemote.push(fn) // 只有装了 zen-remote 才触发
    },
    effect() {},
    get: () => undefined,
  }
  const rt = {
    ctx,
    state,
    config,
    warn: (...args) => warned.push(args),
    chatOf: botId => state.chatOf?.[botId] ?? `part-${botId}`,
    sessionOfRoom: room => `room-part-${room.id}`,
    activityView: () => state.activity ?? {},
  }
  return { rt, registered, warned }
}

const SAMPLE_STATE = () => ({
  revision: 7,
  workspaceId: 'ws-1',
  mainBotIds: ['chief'],
  bots: {
    chief: BOT('chief', { main: true, model: 'glm53-flash', role: '总调度' }),
    dev: BOT('dev', { role: '开发' }),
    hidden: BOT('hidden', { private: true }),
  },
  rooms: { warroom: { id: 'warroom', name: '作战群', members: ['chief', 'dev'] } },
  chatOf: { chief: 'part-chief-2', dev: 'part-dev-1', hidden: 'part-hidden-1' },
  activity: { dev: 'working' },
})

// 1. roster 裁剪：白名单字段、隐私 Bot 不可见、控制字符清理
test('roster view is an allowlist mirror: no secrets/approvals/pairing ever leave', () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const roster = rosterView(rt)
  const json = JSON.stringify(roster)
  // 结构
  assert.equal(roster.revision, 7)
  assert.equal(roster.protocolVersion, 1)
  assert.equal(roster.bots.length, 2) // private Bot 被排除
  assert.equal(roster.bots.find(b => b.id === 'dev').sessionId, 'part-dev-1')
  assert.equal(roster.bots.find(b => b.id === 'dev').activity, 'working')
  assert.equal(roster.bots.find(b => b.id === 'chief').main, true)
  assert.equal(roster.rooms[0].sessionId, 'room-part-warroom')
  // S 系列红线：敏感面零泄漏
  for (const forbidden of ['secrets', 'secretRequests', 'connectorRequests', 'approvals',
    'questions', 'pairing', 'memory', 'capabilities', 'im', 'computer', 'phone', 'inbox']) {
    assert.equal(json.includes(`"${forbidden}"`), false, `roster must not carry "${forbidden}"`)
  }
})

test('roster strings are sanitized (control chars stripped, length capped) — S-07', () => {
  const state = SAMPLE_STATE()
  const bell = String.fromCharCode(7)
  const esc = String.fromCharCode(27)
  state.bots.dev.name = `开${bell}发${esc}[31m攻击`
  const { rt } = fakeRt(state)
  const roster = rosterView(rt)
  assert.equal(roster.bots.find(b => b.id === 'dev').name.includes(esc), false)
  assert.equal(roster.bots.find(b => b.id === 'dev').name.includes(bell), false)
})

// 2. 服务端虚拟化：zr~ 壳、幂等、非法参数
test('virtualize wraps session ids as zr~<server>~<id> (server-side, closes rewriteIds blind spot)', () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const roster = virtualizeRoster(rosterView(rt), '38')
  assert.equal(roster.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  assert.equal(roster.rooms[0].sessionId, 'zr~38~room-part-warroom')
  assert.equal(roster.bots.find(b => b.id === 'dev').id, 'dev') // bot id 不包壳：稳定身份
  // 幂等：已虚拟形态不再二次包壳
  const again = virtualizeRoster(roster, '38')
  assert.equal(again.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
})

test('virtualize rejects empty or tilde-carrying server ids (fail-closed)', () => {
  assert.throws(() => virtualizeRoster({ bots: [], rooms: [] }, ''))
  assert.throws(() => virtualizeRoster({ bots: [], rooms: [] }, 'a~b'))
})

// 3. 身份映射层：稳定键 + revision 跟随 + 显式报错
test('identity map resolves stable bot ids across part switches (F-07)', () => {
  const identity = createTeamIdentity()
  const rosterA = { revision: 7, bots: [{ id: 'dev', sessionId: 'part-dev-1', name: '开发' }], rooms: [] }
  identity.follow('38', rosterA)
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'part-dev-1', revision: 7, name: '开发' })
  // 远端 part 切换：revision 8，sessionId 变化 → resolve 得到新 part，稳定 bot id 不失效
  const rosterB = { revision: 8, bots: [{ id: 'dev', sessionId: 'part-dev-3', name: '开发' }], rooms: [] }
  const diff = identity.follow('38', rosterB)
  assert.deepEqual(diff.changed, ['dev'])
  assert.deepEqual(identity.resolveBot('38', 'dev'), { sessionId: 'part-dev-3', revision: 8, name: '开发' })
  // 旧 revision 期望 → STALE（绝不静默错投）
  assert.throws(() => identity.resolveBot('38', 'dev', { expectRevision: 7 }), (error) => {
    assert.ok(error instanceof RemoteIdentityError)
    assert.equal(error.code, 'STALE')
    return true
  })
})

test('identity map refuses unknown bots/rooms instead of guessing (F-06, mapping rule)', () => {
  const identity = createTeamIdentity()
  assert.throws(() => identity.resolveBot('38', 'ghost'), (error) => {
    assert.equal(error.code, 'UNKNOWN_BOT')
    return true
  })
  identity.follow('38', { revision: 1, bots: [{ id: 'dev', sessionId: 'p1', name: 'x' }], rooms: [] })
  identity.forget('38')
  assert.throws(() => identity.resolveBot('38', 'dev'), (error) => error.code === 'UNKNOWN_BOT')
  assert.throws(() => identity.follow('', { revision: 1 }), (error) => error.code === 'BAD_SERVER')
  assert.throws(() => identity.follow('38', {}), (error) => error.code === 'BAD_ROSTER')
})

// 4. HTTP 面：只读、鉴权、虚拟化参数、304 语义
function fakeRes() {
  const res = { status: undefined, body: undefined, headers: {} }
  res.writeHead = (status, headers) => { res.status = status; res.headers = headers }
  res.end = (body) => { res.body = JSON.parse(body) }
  return res
}

function callHandler(rt, { method = 'GET', url = '/dsbot-bridge/roster', remoteAddress = '127.0.0.1' }) {
  const handler = createBridgeHandler(rt)
  const req = { method, url, socket: { remoteAddress } }
  const res = fakeRes()
  return Promise.resolve(handler(req, res)).then(() => res)
}

test('bridge serves GET roster, refuses writes (405) and unknown routes (404)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const ok = await callHandler(rt, { url: '/dsbot-bridge/roster' })
  assert.equal(ok.status, 200)
  assert.equal(ok.body.bots.length, 2)
  assert.equal(ok.headers['x-dsbot-bridge'], 'read-only')
  const write = await callHandler(rt, { method: 'POST', url: '/dsbot-bridge/roster' })
  assert.equal(write.status, 405)
  assert.equal(write.headers.allow, 'GET')
  const missing = await callHandler(rt, { url: '/dsbot-bridge/secret' })
  assert.equal(missing.status, 404)
})

test('bridge answers loopback only; token is the explicit LAN escape hatch (S-09)', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const lan = await callHandler(rt, { remoteAddress: '192.168.1.5' })
  assert.equal(lan.status, 403)
  const { rt: rtWithToken } = fakeRt(SAMPLE_STATE(), { config: { remoteBridgeToken: 'shared-secret' } })
  const lanWithToken = await callHandler(rtWithToken, { remoteAddress: '192.168.1.5', url: '/dsbot-bridge/roster?token=wrong' })
  assert.equal(lanWithToken.status, 403)
  const lanOk = await callHandler(rtWithToken, { remoteAddress: '192.168.1.5', url: '/dsbot-bridge/roster?token=shared-secret' })
  assert.equal(lanOk.status, 200)
})

test('bridge virtualize param wraps ids; bad param → 400; sinceRevision → unchanged', async () => {
  const { rt } = fakeRt(SAMPLE_STATE())
  const wrapped = await callHandler(rt, { url: '/dsbot-bridge/state?virtualize=38' })
  assert.equal(wrapped.status, 200)
  assert.equal(wrapped.body.bots.find(b => b.id === 'dev').sessionId, 'zr~38~part-dev-1')
  const bad = await callHandler(rt, { url: '/dsbot-bridge/state?virtualize=a~b' })
  assert.equal(bad.status, 400)
  const same = await callHandler(rt, { url: '/dsbot-bridge/roster?sinceRevision=7' })
  assert.equal(same.body.unchanged, true)
  const moved = await callHandler(rt, { url: '/dsbot-bridge/roster?sinceRevision=6' })
  assert.equal(moved.body.unchanged, undefined)
})

// 5. 安装：webServer 注册 + zen-remote 协作声明（fail-closed）
test('install registers a prefix route and declares bridge routes to zen-remote when present', () => {
  const { rt, registered } = fakeRt(SAMPLE_STATE())
  installRemoteBridge(rt)
  // webServer 路由：prefix /dsbot-bridge
  assert.equal(registered.webServer.length, 1)
  assert.equal(registered.webServer[0].kind, 'prefix')
  assert.equal(registered.webServer[0].path, '/dsbot-bridge')
  // 未装 zen-remote（fake inject 只在服务存在时触发）→ 声明回调从未执行，零影响
  assert.equal(registered.zenRemote.length, 1) // 回调被记录，但——
  // 手动触发：装了 zen-remote 后声明形状正确
  const declarations = []
  const zenRemote = { bridge: (d) => { declarations.push(d); return () => {} } }
  registered.zenRemote[0]({ zenRemote })
  assert.equal(declarations.length, 1)
  assert.equal(declarations[0].plugin, 'ds-bot')
  assert.equal(typeof declarations[0].version, 'string')
  assert.ok(declarations[0].version.length > 0)
  assert.deepEqual(declarations[0].routes.map(r => `${r.path} ${r.methods.join(',')}`),
    ['/dsbot-bridge/roster GET', '/dsbot-bridge/state GET'])
  assert.ok(declarations[0].routes.every(r => r.scope === 'server'))
})

test('zen-remote refusing the declaration must not break the host (fail-closed, warned)', () => {
  const { rt, registered, warned } = fakeRt(SAMPLE_STATE())
  installRemoteBridge(rt)
  const zenRemote = { bridge: () => { throw new Error('version mismatch') } }
  registered.zenRemote[0]({ zenRemote })
  assert.equal(warned.length, 1)
  assert.match(String(warned[0][1]), /version mismatch/)
})
