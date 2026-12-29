import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { test } from 'node:test'
import { createApiRoutes } from '../src/host/api/routes.js'
import { createRunCoordinator } from '../src/host/api/runs.js'
import { fakeContext } from './fake-ctx.js'

function harness(t) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-api-input-'))
  let routes
  // Node's t.after hooks run FIFO: await async routes.dispose() before removing `home`.
  t.after(async () => {
    try {
      await routes?.dispose()
    } finally {
      rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
    }
  })
  const calls = []
  const bot = { id: 'b1', name: 'Worker' }
  const room = { id: 'r1', name: 'Team', members: [] }
  const rt = {
    home, ctx: {}, state: { bots: { b1: bot }, rooms: { r1: room } },
    botOf: () => bot, roomOf: () => room,
    chatPage: async (...args) => { calls.push(args); return { items: [] } },
    mobileEndpoint: async (...args) => { calls.push(args); return { items: [] } },
    goalControl: async (...args) => { calls.push(args); return {} },
    goalDraft: async (...args) => { calls.push(args); return {} },
  }
  const principal = {
    keyId: 'test', hasScope: () => true,
    assertBotAccess: () => ({ ok: true }), assertRoomAccess: () => ({ ok: true }),
  }
  routes = createApiRoutes(rt, { auth: {}, runs: {}, sseClients: new Set() })
  const request = async (path, body, type = 'application/json') => {
    const req = Readable.from(body === undefined ? [] : [Buffer.isBuffer(body) ? body : Buffer.from(JSON.stringify(body))])
    req.method = body === undefined ? 'GET' : 'POST'
    req.headers = { 'content-type': type }
    const res = { writeHead(status) { this.status = status }, end(data) { this.data = JSON.parse(data) } }
    await routes.handleV1(req, res, new URL(path, 'http://localhost'), principal, {})
    return res.data
  }
  return { routes, principal, calls, request }
}

test('API rejects malformed path escapes and invalid cursors before history dispatch', async t => {
  const { request, calls } = harness(t)
  for (const path of ['/v1/bots/%zz', '/v1/groups/%E0%A4%A/messages']) {
    await assert.rejects(() => request(path), error => error.status === 400)
  }
  for (const target of ['bots/b1', 'groups/r1']) {
    for (const cursor of ['', '{', 'null', '1', '"text"', '[]', '{}', '{"part":-1}', '{"part":0,"beforeSeq":"x"}', '{"part":0,"extra":1}']) {
      await assert.rejects(() => request(`/v1/${target}/messages?cursor=${encodeURIComponent(cursor)}`), error => error.status === 400)
    }
    await request(`/v1/${target}/messages?cursor=${encodeURIComponent('{"part":0,"beforeSeq":12}')}`)
    await request(`/v1/${target}/messages`)
  }
  assert.equal(calls.length, 4)
})

test('goal controls accept only supported fields and typed values', async t => {
  const { routes, principal, calls } = harness(t)
  for (const body of [{}, { action: 'start' }, { action: 'draft', text: '' }, { action: 'pause', goalId: 'g', stopWork: 'true' }, { action: 'resume', goalId: 'g', stopWork: true }, { action: 'stop', goalId: 'g', actorId: 'user' }]) {
    await assert.rejects(() => routes.service.controlGroupGoal(principal, 'r1', body), error => error.status === 400)
  }
  assert.equal(calls.length, 0)
  for (const body of [{ action: 'draft', text: 'Ship it' }, { action: 'pause', goalId: 'g', stopWork: true }, { action: 'resume', goalId: 'g' }, { action: 'stop', goalId: 'g' }, { action: 'clear', goalId: 'g' }]) {
    await routes.service.controlGroupGoal(principal, 'r1', body)
  }
  assert.equal(calls.length, 5)
  assert.deepEqual(calls[0][2], { via: 'api' }, 'goalDraft passes via: api')
  assert.deepEqual(calls[2][2], { via: 'api' }, 'goalControl resume passes via: api')
})

test('external API view answer rejects and restores the view when sessions.flush returns false', async (t) => {
  const ctx = fakeContext()
  const agent = {
    id: 'b1',
    session: { id: 'b1' },
    followups: [],
    followupOptions: [],
    followup(message, options) {
      this.followups.push(message)
      this.followupOptions.push(options)
    },
  }
  const bot = { id: 'b1', name: 'Worker', sessionId: 'b1' }
  const state = { bots: { b1: bot }, rooms: {}, exchanges: [], works: {}, questions: {}, views: {} }
  let requestId
  let saves = 0
  let kicks = 0
  let flushResult = false
  const rt = {
    ctx,
    state,
    chatOf: id => state.bots[id]?.sessionId ?? id,
    botOf: id => state.bots[id],
    roomOf: () => undefined,
    own: (value, key) => value?.[key],
    groupOwners: new Map(),
    live: new Map(),
    chatOwners: new Map([['b1', 'b1']]),
    readOnly: () => undefined,
    warn: () => {},
    ensureCapabilities: async () => {},
    resolveAgent: async (id) => {
      assert.equal(id, 'b1')
      return agent
    },
    sendUser: async ({ content, requestId: rid, beforePrompt }) => {
      requestId = rid
      beforePrompt?.()
      agent.followup(content)
      return { ok: true }
    },
    save: async () => { saves += 1 },
    kickScheduler: async () => { kicks += 1 },
  }
  ctx.sessions = { flush: async () => flushResult }
  const auth = {
    acquireRunSlot: () => ({ ok: true, release() {} }),
    reloadTokensAsync: async () => {},
    audit: () => {},
  }
  const runs = createRunCoordinator(rt, auth)
  runs.attachListeners()
  t.after(async () => {
    runs.dispose()
    await ctx.dispose()
  })
  const principal = {
    keyId: 'k1',
    name: 'Test',
    scopes: ['read', 'message', 'card:respond'],
    hasScope: scope => ['read', 'message', 'card:respond'].includes(scope),
    assertBotAccess: () => ({ ok: true }),
    assertRoomAccess: () => ({ ok: true }),
    canAccessBot: () => true,
    canAccessRoom: () => true,
  }
  const started = await runs.startBotRun({ principal, bot, text: 'show a view' })
  const runId = started.run.runId
  state.views.b1 = {
    id: 'v_1',
    title: 'Confirm',
    callId: 'c1',
    view: { type: 'options', id: 'pick', options: [{ label: 'A' }, { label: 'B' }] },
  }
  const session = { id: 'b1' }
  const emit = (type, data) => {
    for (const listener of ctx.listeners.get('session/event') ?? []) {
      if (listener.length >= 2) listener(session, { type, data })
    }
  }
  emit('turn/start', { turn: 1 })
  emit('user/message', { source: { kind: 'user', rpcId: requestId }, seq: 1 })
  emit('turn/end', { turn: 1, reason: { kind: 'completed' } })
  const waiting = runs.getRunForPrincipal(runId, principal)
  assert.equal(waiting.ok, true)
  assert.equal(waiting.run.status, 'waiting_human')
  assert.equal(waiting.run.pendingAction?.kind, 'view')
  assert.equal(waiting.run.pendingAction?.actionId, 'v_1')

  const followupsBefore = agent.followups.length
  saves = 0
  kicks = 0
  await assert.rejects(
    () => runs.respondToRun(runId, principal, { actionId: 'v_1', action: 'pick', values: { selected: ['A'] } }),
    err => err?.code === 'session/flush-failed' && err?.delivered === true && err?.durable === false && err?.sessionId === 'b1',
  )
  assert.equal(state.views.b1?.id, 'v_1', 'failed flush must restore the pending view')
  assert.equal(saves, 0, 'failed flush must skip rt.save()')
  assert.equal(kicks, 0, 'failed flush must skip scheduler kick')
  assert.equal(agent.followups.length, followupsBefore + 1, 'reply was enqueued before flush returned false')
  assert.equal(agent.followupOptions.at(-1)?.idempotencyKey, 'card:view:b1:v_1')
  const stillWaiting = runs.getRunForPrincipal(runId, principal)
  assert.equal(stillWaiting.run.status, 'waiting_human', 'failed flush must keep the run waiting_human')
  assert.equal(stillWaiting.run.pendingAction?.actionId, 'v_1')

  flushResult = true
  const answered = await runs.respondToRun(runId, principal, { actionId: 'v_1', action: 'pick', values: { selected: ['A'] } })
  assert.equal(answered.ok, true)
  assert.equal(state.views.b1, undefined)
  assert.equal(saves, 1)
  assert.deepEqual(
    agent.followupOptions.slice(followupsBefore).map(options => options?.idempotencyKey),
    ['card:view:b1:v_1', 'card:view:b1:v_1'],
    'initial attempt and retry share the deterministic card idempotency key',
  )
})

test('upload image MIME comes from bytes, never client declarations', async t => {
  const { request } = harness(t)
  for (const [hex, mime] of [
    ['89504e470d0a1a0a', 'image/png'], ['ffd8ff', 'image/jpeg'],
    ['474946383961', 'image/gif'], ['524946460000000057454250', 'image/webp'],
    ['68656c6c6f', 'application/octet-stream'],
  ]) {
    const bytes = Buffer.from(hex, 'hex')
    const json = await request('/v1/uploads', { name: 'image.png', mime: 'image/png', data: bytes.toString('base64') })
    assert.equal(json.mime, mime)
    const raw = await request('/v1/uploads', bytes, 'image/jpeg')
    assert.equal(raw.mime, mime)
  }
})
