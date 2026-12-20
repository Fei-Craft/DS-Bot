import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { parse } from 'acorn'
import { createRuntime } from '../index.js'
import { fakeContext as bootFakeContext } from './fake-ctx.js'
import * as store from '../src/host/store.js'
import * as approvals from '../src/host/approvals.js'
import { createPrefixTracker } from '../src/host/cache-prefix.js'
import { createApiRoutes, createBodyBudget, inFlightBodyBytesNow, readBodyBuffer } from '../src/host/api/routes.js'
import weixin from '../src/host/im/platforms/weixin.js'
import {
  createSearchDirCache,
  findExecutable,
  isBundledExecutable,
  refreshSearchDirs,
  resetSearchDirCache,
} from '../src/host/local-agents/discover.js'

function tempDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function fakeContext() {
  const disposers = []
  const listeners = new Map()
  return {
    on(event, fn) {
      let list = listeners.get(event)
      if (!list) {
        list = new Set()
        listeners.set(event, list)
      }
      list.add(fn)
      return () => list.delete(fn)
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) ?? []) fn(...args)
    },
    effect(fn) {
      const cleanup = fn()
      if (typeof cleanup === 'function') disposers.push(cleanup)
      return () => {
        const idx = disposers.indexOf(cleanup)
        if (idx >= 0) disposers.splice(idx, 1)
        if (typeof cleanup === 'function') cleanup()
      }
    },
    async dispose() {
      for (const fn of disposers.splice(0).reverse()) {
        await fn()
      }
      listeners.clear()
    },
    workspaceRegistry: {
      archiveSession: async () => {},
    },
  }
}

function makeStoreRuntime(t, opts = {}) {
  const home = tempDir(t, 'ds-bot-store-inv-')
  const ctx = fakeContext()
  const warnings = []
  const rt = {
    ctx,
    config: {},
    home,
    statePath: join(home, 'state.json'),
    defaults: { mainName: 'Chief', mainRole: 'Chief of Staff' },
    warn(...args) { warnings.push(args) },
    ...opts,
  }
  store.install(rt)
  t.after(() => ctx.dispose())
  return { rt, ctx, home, warnings }
}

test('store.js has zero upward rt.* references into higher-level host modules', () => {
  const src = readFileSync(new URL('../src/host/store.js', import.meta.url), 'utf8')
  const ast = parse(src, { ecmaVersion: 'latest', sourceType: 'module' })

  const allowedOwnOrBase = new Set([
    // Base fields initialized on `rt` by index.js / diagnostics.js before store.js installs
    'ctx', 'config', 'home', 'statePath', 'defaults', 'warn',
  ])

  // Collect everything store.js itself assigns onto `rt` via Object.assign(rt, { ... }) or rt.foo = ...
  function walk(node, visit) {
    if (!node || typeof node !== 'object') return
    visit(node)
    for (const value of Object.values(node)) {
      if (Array.isArray(value)) {
        for (const item of value) walk(item, visit)
      } else if (value && typeof value.type === 'string') {
        walk(value, visit)
      }
    }
  }

  walk(ast, (node) => {
    if (
      node.type === 'CallExpression'
      && node.callee?.type === 'MemberExpression'
      && node.callee.object?.name === 'Object'
      && node.callee.property?.name === 'assign'
      && node.arguments?.[0]?.name === 'rt'
    ) {
      for (const arg of node.arguments.slice(1)) {
        if (arg?.type === 'ObjectExpression') {
          for (const prop of arg.properties) {
            if (prop.type === 'Property' && !prop.computed && prop.key?.name) {
              allowedOwnOrBase.add(prop.key.name)
            }
          }
        }
      }
    }
  })

  const upwardReads = []
  walk(ast, (node) => {
    if (
      node.type === 'MemberExpression'
      && node.object?.type === 'Identifier'
      && node.object.name === 'rt'
    ) {
      if (!node.computed && node.property?.type === 'Identifier') {
        if (!allowedOwnOrBase.has(node.property.name)) {
          upwardReads.push(node.property.name)
        }
      } else if (node.computed) {
        const key = node.property?.type === 'Literal' ? String(node.property.value) : '<computed>'
        if (node.property?.type !== 'Literal' || !allowedOwnOrBase.has(key)) {
          upwardReads.push(`[${key}]`)
        }
      }
    } else if (
      node.type === 'VariableDeclarator'
      && node.id?.type === 'ObjectPattern'
      && node.init?.type === 'Identifier'
      && node.init.name === 'rt'
    ) {
      for (const prop of node.id.properties) {
        if (prop.type === 'RestElement') {
          upwardReads.push('{...rt}')
        } else if (prop.type === 'Property') {
          const key = !prop.computed && prop.key?.type === 'Identifier'
            ? prop.key.name
            : (prop.key?.type === 'Literal' ? String(prop.key.value) : '<computed>')
          if (!allowedOwnOrBase.has(key)) upwardReads.push(`{${key}}`)
        }
      }
    }
  })

  assert.deepEqual(
    upwardReads,
    [],
    `store.js must not reference higher-level rt.* members directly, found: ${upwardReads.join(', ')}`,
  )
})

test('store.js lifecycle registries enforce deterministic order, error isolation, and teardown cleanup', async (t) => {
  const { rt, ctx, warnings } = makeStoreRuntime(t)
  await rt.load()

  // 1. onStoreSync + onSessionsIndexed + onCardClosed + onStop + onSessionCleanup
  const events = []
  const offSync1 = rt.onStoreSync(() => { events.push('sync:1') })
  rt.onStoreSync(() => {
    events.push('sync:boom')
    throw new Error('sync listener exploded')
  })
  rt.onStoreSync(() => { events.push('sync:2') })

  const offCard1 = rt.onCardClosed((id) => { events.push(`card1:${id}`) })
  rt.onCardClosed(() => { throw new Error('card listener exploded') })
  rt.onCardClosed((id) => { events.push(`card2:${id}`) })

  const offStop1 = rt.onStop(() => { events.push('stop:1') })
  rt.onStop(() => { throw new Error('stop listener exploded') })
  rt.onStop(() => { events.push('stop:2') })

  const offCleanup = rt.onSessionCleanup((sessionId) => { events.push(`cleanup:${sessionId}`) })
  const offDropped = rt.onGroupSessionDropped((payload) => {
    events.push(`dropped:${payload.phase}:${payload.botId}:${payload.room?.id}:${payload.sessionId}`)
  })
  const offRetired = rt.onGroupSessionRetired((payload) => {
    events.push(`retired:${payload.botId}:${payload.room?.id}:${payload.sessionId}`)
  })

  // Trigger onCardClosed via rt.closeCard
  rt.closeCard('sess-1', { callId: 'card-1' }, 'dismissed')
  assert.deepEqual(events.slice(0, 2), ['card1:sess-1', 'card2:sess-1'])
  offCard1()
  events.length = 0
  rt.closeCard('sess-2', { callId: 'card-2' }, 'dismissed')
  assert.deepEqual(events, ['card2:sess-2'])

  // Re-subscribing inside a listener callback must not fire twice in the same round.
  events.length = 0
  let resubCalls = 0
  let offResub = () => {}
  const resubListener = () => {
    resubCalls += 1
    offResub()
    offResub = rt.onCardClosed(resubListener)
  }
  offResub = rt.onCardClosed(resubListener)
  rt.closeCard('sess-resub', { callId: 'card-resub' }, 'dismissed')
  assert.equal(resubCalls, 1)
  offResub()

  // Trigger onSessionCleanup + onGroupSessionDropped + onGroupSessionRetired
  events.length = 0
  rt.state.bots.b1 = { id: 'b1', name: 'Bot 1', sessionId: 'sess-b1' }
  const room = { id: 'r1', name: 'Room 1', members: ['b1'], sessions: { b1: 'sess-g1' }, segments: {}, parts: [] }
  rt.state.rooms.r1 = room
  rt.dropGroupSession(room, 'b1')
  assert.deepEqual(events, [
    'dropped:before:b1:r1:sess-g1',
    'cleanup:sess-g1',
    'dropped:after:b1:r1:sess-g1',
  ])

  events.length = 0
  room.sessions.b1 = 'sess-g2'
  rt.retireGroupSession(room, 'b1')
  assert.deepEqual(events, [
    'retired:b1:r1:sess-g2',
  ])

  // Trigger onStoreSync via refresh after another host takes the lock and bumps state
  events.length = 0
  offSync1()
  writeFileSync(join(rt.home, 'state.lock'), JSON.stringify({ pid: process.pid + 999_999, host: 'other-host', at: Date.now() }))
  const raw = JSON.parse(readFileSync(rt.statePath, 'utf8'))
  raw.revision = (raw.revision ?? 0) + 5
  raw.prefs = { ...(raw.prefs ?? {}), testSync: true }
  writeFileSync(rt.statePath, JSON.stringify(raw))
  await rt.refresh()
  assert.deepEqual(events, ['sync:boom', 'sync:2'])

  // Unsubscribe and dispose: onStop fires during teardown with error isolation,
  // and no further notifications fire afterwards.
  offCleanup()
  offDropped()
  offRetired()
  events.length = 0
  await ctx.dispose()
  assert.deepEqual(events, ['stop:1', 'stop:2'])
  offStop1()

  // Error isolation logged warnings for each throwing listener
  assert.ok(warnings.length >= 3, `expected at least 3 isolated warnings, got ${warnings.length}`)

  events.length = 0
  rt.closeCard('sess-after-dispose', { callId: 'card-3' }, 'dismissed')
  assert.deepEqual(events, [])
})

test('approvals.js delegates group session drop/retire through rt.cancelApprovals and unsubscribes on teardown', () => {
  const ctx = fakeContext()
  const dropListeners = new Set()
  const retireListeners = new Set()
  const rt = {
    ctx,
    warn() {},
    botOf: () => undefined,
    selfOf: id => id,
    notifyCardClosed() {},
    onGroupSessionDropped: (fn) => { dropListeners.add(fn); return () => dropListeners.delete(fn) },
    onGroupSessionRetired: (fn) => { retireListeners.add(fn); return () => retireListeners.delete(fn) },
  }
  approvals.install(rt)

  // Wrap rt.cancelApprovals (mirrors computer/index.js or #4298 registerApprovalSource)
  const baseCancel = rt.cancelApprovals
  const seen = []
  rt.cancelApprovals = (sid, turnOrOptions) => {
    const base = baseCancel(sid, turnOrOptions)
    seen.push(`wrapped:${sid}`)
    return base
  }

  for (const fn of dropListeners) fn({ phase: 'before', sessionId: 's-before' })
  for (const fn of dropListeners) fn({ phase: 'after', sessionId: 's-drop' })
  for (const fn of retireListeners) fn({ sessionId: 's-retire' })
  assert.deepEqual(seen, ['wrapped:s-drop', 'wrapped:s-retire'])

  ctx.dispose()
  assert.equal(dropListeners.size, 0)
  assert.equal(retireListeners.size, 0)
})

test('cache-prefix createPrefixTracker isolates concurrent runtimes and clears state on dispose', () => {
  const trackerA = createPrefixTracker()
  const trackerB = createPrefixTracker()

  trackerA.noteSentRequest('sess-shared', {
    provider: 'openai',
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'hello from A' }],
  })

  assert.equal(trackerA.stats().sessions, 1)
  assert.equal(trackerB.stats().sessions, 0)

  trackerA.dispose()
  assert.equal(trackerA.stats().sessions, 0)
  assert.equal(trackerA.stats().retentionRoutes, 0)
})

test('api/routes.js body budget is scoped per runtime instance without cross-runtime interference', async () => {
  const budgetA = createBodyBudget()
  const budgetB = createBodyBudget()

  const baselineGlobal = inFlightBodyBytesNow()

  // Hold an in-flight streaming request in budgetA at 90 bytes against a 100-byte limit.
  let finishA
  const reqA = new Readable({ read() {} })
  reqA.headers = { 'content-length': '90' }
  const readA = readBodyBuffer(reqA, 1024, { budgetLimit: 100, budget: budgetA })
  reqA.push(Buffer.alloc(90, 65))

  assert.equal(inFlightBodyBytesNow(budgetA), 90)
  assert.equal(inFlightBodyBytesNow(budgetB), 0)
  assert.equal(inFlightBodyBytesNow(), baselineGlobal + 90)

  // A second request on budgetA exceeding 100 bytes MUST be rejected with 429.
  const reqA2 = Readable.from([Buffer.alloc(20, 66)])
  reqA2.headers = { 'content-length': '20' }
  await assert.rejects(
    readBodyBuffer(reqA2, 1024, { budgetLimit: 100, budget: budgetA }),
    err => err?.status === 429 && err?.code === 'api/payload-budget-exceeded',
  )

  // Meanwhile, budgetB is completely unaffected and accepts 90 bytes cleanly!
  const reqB = Readable.from([Buffer.alloc(90, 67)])
  reqB.headers = { 'content-length': '90' }
  const bufB = await readBodyBuffer(reqB, 1024, { budgetLimit: 100, budget: budgetB })
  assert.equal(bufB.length, 90)
  assert.equal(inFlightBodyBytesNow(budgetB), 0)

  // Finish reqA and verify both budgets and global counter settle back to baseline.
  reqA.push(null)
  finishA = await readA
  assert.equal(finishA.length, 90)
  assert.equal(inFlightBodyBytesNow(budgetA), 0)
  assert.equal(inFlightBodyBytesNow(), baselineGlobal)

  // createApiRoutes exposes distinct budgets per runtime instance.
  const routes1 = createApiRoutes({ home: tmpdir(), state: { bots: {}, rooms: {} } })
  const routes2 = createApiRoutes({ home: tmpdir(), state: { bots: {}, rooms: {} } })
  assert.notEqual(routes1.bodyBudget, routes2.bodyBudget)
  assert.equal(routes1.inFlightBodyBytesNow(), 0)
  assert.equal(routes2.inFlightBodyBytesNow(), 0)
  await routes1.dispose()
  await routes2.dispose()
})

test('weixin.js QR login state is isolated per runtime via env.logins and clears on dispose', async () => {
  const loginsA = new Map()
  const loginsB = new Map()
  const mockFetch = async (url) => {
    if (String(url).includes('get_bot_qrcode')) {
      return new Response(JSON.stringify({ qrcode: 'qr-token-1', qrcode_img_content: 'qr-img-1' }), { status: 200 })
    }
    return new Response(JSON.stringify({ status: 'wait' }), { status: 200 })
  }

  const started = await weixin.loginStart({ fetch: mockFetch, config: {}, logins: loginsA })
  assert.equal(loginsA.size, 1)
  assert.equal(loginsB.size, 0)

  // Runtime B must NOT see Runtime A's loginId.
  const waitB = await weixin.loginWait(started.loginId, { fetch: mockFetch, config: {}, logins: loginsB })
  assert.deepEqual(waitB, { status: 'expired' })

  // Runtime A sees its own loginId as waiting.
  const waitA = await weixin.loginWait(started.loginId, { fetch: mockFetch, config: {}, logins: loginsA })
  assert.deepEqual(waitA, { status: 'waiting' })

  // Clearing Runtime A's login store (as im/index.js teardown does) invalidates it.
  loginsA.clear()
  const waitAfterClear = await weixin.loginWait(started.loginId, { fetch: mockFetch, config: {}, logins: loginsA })
  assert.deepEqual(waitAfterClear, { status: 'expired' })
})

test('workspace-panel.js has no module-level mutable activeOfficeConversions singleton', () => {
  const src = readFileSync(new URL('../src/host/workspace-panel.js', import.meta.url), 'utf8')
  assert.equal(
    /^\s*let\s+activeOfficeConversions\b/m.test(src),
    false,
    'activeOfficeConversions must be scoped inside install(rt), not at module scope',
  )
})

test('local-agents/discover.js createSearchDirCache isolates search directory caches', async () => {
  const cacheA = createSearchDirCache()
  const cacheB = createSearchDirCache()

  await refreshSearchDirs({
    force: true,
    platform: 'win32',
    cache: cacheA,
    scanBundled: async () => ({ codex: 'C:\\Apps\\Codex\\codex.exe' }),
  })

  assert.equal(isBundledExecutable('codex', 'C:\\Apps\\Codex\\codex.exe', { cache: cacheA }), true)
  assert.equal(isBundledExecutable('codex', 'C:\\Apps\\Codex\\codex.exe', { cache: cacheB }), false)
  assert.equal(
    findExecutable('codex', {
      platform: 'win32',
      env: { PATH: '' },
      isFile: p => p === 'C:\\Apps\\Codex\\codex.exe',
      cache: cacheA,
    }),
    'C:\\Apps\\Codex\\codex.exe',
  )
  assert.equal(
    findExecutable('codex', {
      platform: 'win32',
      env: { PATH: '' },
      isFile: p => p === 'C:\\Apps\\Codex\\codex.exe',
      cache: cacheB,
    }),
    undefined,
  )

  resetSearchDirCache(cacheA)
  assert.equal(isBundledExecutable('codex', 'C:\\Apps\\Codex\\codex.exe', { cache: cacheA }), false)
})

test('concurrent createRuntime() instances have isolated prefixTracker and clean teardown', async (t) => {
  const homeA = tempDir(t, 'ds-bot-rt-a-')
  const homeB = tempDir(t, 'ds-bot-rt-b-')
  const ctxA = bootFakeContext()
  const ctxB = bootFakeContext()
  t.after(async () => {
    await ctxA.dispose()
    await ctxB.dispose()
  })

  const rtA = createRuntime(ctxA, { home: homeA })
  const rtB = createRuntime(ctxB, { home: homeB })

  assert.ok(rtA.prefixTracker, 'rtA must have a runtime-scoped prefixTracker')
  assert.ok(rtB.prefixTracker, 'rtB must have a runtime-scoped prefixTracker')
  assert.notEqual(rtA.prefixTracker, rtB.prefixTracker)

  rtA.prefixTracker.noteSentRequest('s-concurrent', {
    provider: 'openai',
    model: 'gpt-4o',
    messages: [{ role: 'user', content: 'isolated' }],
  })
  assert.equal(rtA.prefixTracker.stats().sessions, 1)
  assert.equal(rtB.prefixTracker.stats().sessions, 0)

  await ctxA.dispose()
  assert.equal(rtA.prefixTracker.stats().sessions, 0)
})
