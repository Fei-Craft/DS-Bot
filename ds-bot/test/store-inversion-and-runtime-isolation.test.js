import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import test from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext as bootFakeContext } from './fake-ctx.js'
import * as mcpLazy from '../src/host/mcp-lazy.js'
import { createPrefixTracker, isSessionPrefixWarm } from '../src/host/cache-prefix.js'
import { createApiRoutes, createBodyBudget, inFlightBodyBytesNow, readBodyBuffer } from '../src/host/api/routes.js'
import weixin from '../src/host/im/platforms/weixin.js'
import {
  createSearchDirCache,
  findExecutable,
  isBundledExecutable,
  refreshSearchDirs,
  resetSearchDirCache,
} from '../src/host/local-agents/discover.js'
import { convertOfficeToPdf } from '../src/host/workspace-panel.js'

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

test('cache-prefix createPrefixTracker isolates concurrent runtimes and clears state on dispose', () => {
  const trackerA = createPrefixTracker()
  const trackerB = createPrefixTracker()
  const now = Date.now()
  const routeMessage = { source: { provider: 'openai', model: 'gpt-4o-dispose-test' } }

  // Populate sentBySession, retentionByRoute (via an expiry sample), and cacheReadsByRoute (via cacheReadTokens > 0) on trackerA.
  const msgs1 = [{ role: 'user', content: 'hello from A' }]
  const msgs2 = [...msgs1, { role: 'assistant', content: 'reply 1' }, { role: 'user', content: 'turn 2' }]
  const msgs3 = [...msgs2, { role: 'assistant', content: 'reply 2' }, { role: 'user', content: 'turn 3' }]
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs1 }, { now: now - 30 * 60 * 1000, atSeq: 1 })
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs2 }, { now: now - 15 * 60 * 1000, atSeq: 3 })
  trackerA.noteSentRequest('sess-shared', { provider: 'openai', model: 'gpt-4o-dispose-test', messages: msgs3 }, { now: now - 10 * 60 * 1000, atSeq: 5 })

  const events = [
    { type: 'system/message', time: now - 32 * 60 * 1000 },
    { type: 'step/start', time: now - 30 * 60 * 1000 },
    { type: 'assistant/message', time: now - 29 * 60 * 1000, data: { message: routeMessage, usage: { inputTokens: 12_000, cacheReadTokens: 0 } } },
    { type: 'step/start', time: now - 15 * 60 * 1000 },
    { type: 'assistant/message', time: now - 14 * 60 * 1000, data: { message: routeMessage, usage: { inputTokens: 12_000, cacheReadTokens: 0 } } },
    { type: 'step/start', time: now - 10 * 60 * 1000 },
    { type: 'assistant/message', time: now - 9 * 60 * 1000, data: { message: routeMessage, usage: { inputTokens: 12_000, cacheReadTokens: 4_000 } } },
  ]
  trackerA.observeCacheRetention({
    id: 'sess-shared',
    seq: events.length,
    eventAt: seq => events[seq],
  })

  const statsABefore = trackerA.stats()
  const statsBBefore = trackerB.stats()
  assert.equal(statsABefore.sessions, 1)
  assert.equal(statsABefore.retentionRoutes, 1)
  assert.equal(statsABefore.cacheReadRoutes, 1)
  assert.ok(statsABefore.sendSeq > 0)
  assert.equal(statsBBefore.sessions, 0)
  assert.equal(statsBBefore.retentionRoutes, 0)
  assert.equal(statsBBefore.cacheReadRoutes, 0)

  trackerA.dispose()
  const statsAAfter = trackerA.stats()
  assert.equal(statsAAfter.sessions, 0)
  assert.equal(statsAAfter.pendingReal, 0)
  assert.equal(statsAAfter.pendingStone, 0)
  assert.equal(statsAAfter.retentionRoutes, 0)
  assert.equal(statsAAfter.cacheReadRoutes, 0)
  assert.equal(statsAAfter.sendSeq, 0)
  assert.equal(statsAAfter.bytes, 0)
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

test('workspace-panel.js scopes office conversion concurrency state per runtime without module-level counters', async () => {
  const src = readFileSync(new URL('../src/host/workspace-panel.js', import.meta.url), 'utf8')
  const allowedLazyProbeCaches = new Set([
    'cachedKoffi',
    'cachedDarwinProbe',
    'cachedWinProbe',
    'cachedWinOpener',
  ])
  const topLevelMutables = []
  for (const line of src.split('\n')) {
    const match = line.match(/^(?:export\s+)?(?:let|var)\s+([A-Za-z_$][\w$]*)\b/)
    if (match && !allowedLazyProbeCaches.has(match[1])) {
      topLevelMutables.push(match[1])
    }
  }
  assert.deepEqual(
    topLevelMutables,
    [],
    `workspace-panel.js must not declare module-level mutable runtime state (found: ${topLevelMutables.join(', ')})`,
  )

  // Behavioral isolation: saturating runtime A's officeConversionState returns 'busy',
  // while runtime B's independent officeConversionState is not blocked as 'busy'
  // (it proceeds past the concurrency gate and either fails on the missing file or
  // reports 'unavailable' if libreoffice-kit is absent, always settling active back to 0).
  const stateA = { active: 2 }
  const stateB = { active: 0 }
  const resA = await convertOfficeToPdf('/nonexistent/file.doc', '.doc', undefined, null, stateA)
  assert.equal(resA.status, 'unavailable')
  assert.equal(resA.reason, 'busy')

  let resB
  let errB
  try {
    resB = await convertOfficeToPdf('/nonexistent/file.doc', '.doc', undefined, null, stateB)
  } catch (err) {
    errB = err
  }
  if (errB) {
    assert.equal(errB.code, 'ENOENT', 'runtime B proceeded past concurrency gate to open the input file')
  } else {
    assert.notEqual(resB.reason, 'busy', 'runtime B must not be blocked by runtime A office conversion concurrency')
  }
  assert.equal(stateB.active, 0, 'runtime B active conversion count must settle back to 0')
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

test('mcp-lazy.js uses rt.prefixTracker.isSessionPrefixWarm instead of module-level defaultPrefixTracker', () => {
  const trackerCold = createPrefixTracker()
  const trackerWarm = createPrefixTracker()
  const routeProvider = 'openai'
  const routeModel = 'mcp-lazy-prefix-isolation-model'
  const now = Date.now()
  const tenMin = 10 * 60 * 1000

  // Record 2 route expiries (RETENTION_MIN_EXPIRIES = 2) strictly on trackerCold.
  const probeSessionId = 'sess-mcp-lazy-probe'
  const routeMessage = { source: { provider: routeProvider, model: routeModel } }
  const probeEvents = [
    { type: 'system/message', time: now - 40 * 60 * 1000 },
    { type: 'step/start', time: now - 38 * 60 * 1000 },
    {
      type: 'assistant/message',
      time: now - 37 * 60 * 1000,
      data: {
        message: routeMessage,
        usage: { inputTokens: 12_000, cacheReadTokens: 0 },
      },
    },
    { type: 'step/start', time: now - 25 * 60 * 1000 },
    {
      type: 'assistant/message',
      time: now - 24 * 60 * 1000,
      data: {
        message: routeMessage,
        usage: { inputTokens: 12_000, cacheReadTokens: 0 },
      },
    },
    { type: 'step/start', time: now - 12 * 60 * 1000 },
    {
      type: 'assistant/message',
      time: now - 11 * 60 * 1000,
      data: {
        message: routeMessage,
        usage: { inputTokens: 12_000, cacheReadTokens: 0 },
      },
    },
  ]
  const msgs1 = [{ role: 'user', content: 'turn-1' }]
  const msgs2 = [...msgs1, { role: 'assistant', content: 'reply-1' }, { role: 'user', content: 'turn-2' }]
  const msgs3 = [...msgs2, { role: 'assistant', content: 'reply-2' }, { role: 'user', content: 'turn-3' }]
  trackerCold.noteSentRequest(probeSessionId, { provider: routeProvider, model: routeModel, messages: msgs1 }, { now: now - 38 * 60 * 1000, atSeq: 1 })
  trackerCold.noteSentRequest(probeSessionId, { provider: routeProvider, model: routeModel, messages: msgs2 }, { now: now - 25 * 60 * 1000, atSeq: 3 })
  trackerCold.noteSentRequest(probeSessionId, { provider: routeProvider, model: routeModel, messages: msgs3 }, { now: now - 12 * 60 * 1000, atSeq: 5 })
  trackerCold.observeCacheRetention({
    id: probeSessionId,
    seq: probeEvents.length,
    eventAt: seq => probeEvents[seq],
  })

  // Target session whose last turn was 15 minutes ago on the same route:
  // cold in trackerCold, but still warm in trackerWarm and module-level defaultPrefixTracker.
  const targetSession = {
    id: 'bot-a',
    seq: 2,
    surface: { nodes: [0, 1] },
    eventAt: (seq) => {
      if (seq === 0) return { type: 'system/message' }
      if (seq === 1) {
        return {
          type: 'assistant/message',
          time: now - tenMin - 5 * 60 * 1000,
          data: {
            message: routeMessage,
            usage: { inputTokens: 12_000, cacheReadTokens: 0 },
          },
        }
      }
      return undefined
    },
  }
  assert.equal(trackerCold.isSessionPrefixWarm(targetSession), false, 'trackerCold must mark route cold after observed expiries')
  assert.equal(trackerWarm.isSessionPrefixWarm(targetSession), true, 'trackerWarm must remain warm without route expiries')
  assert.equal(isSessionPrefixWarm(targetSession), true, 'defaultPrefixTracker must remain warm (untouched by trackerCold)')

  const makeLazyRt = (prefixTracker) => {
    const ctx = fakeContext()
    const rt = {
      ctx,
      teamTools: [],
      prefixTracker,
      isBotSession: id => id === 'bot-a',
      selfOf: () => 'bot-a',
      botOf: () => ({ id: 'bot-a' }),
    }
    mcpLazy.install(rt)
    return { rt, ctx }
  }

  const coreTool = { name: 'read', description: 'Read file', parameters: { type: 'object', properties: {} } }
  const mcpTool = { name: 'mcp__github__ping', description: 'Ping', parameters: { type: 'object', properties: {} } }
  const metaPair = [
    { name: 'mcp_search', description: 'Search MCP', parameters: { type: 'object', properties: {} } },
    { name: 'mcp_call', description: 'Call MCP', parameters: { type: 'object', properties: {} } },
  ]
  const agent = { id: 'bot-a', session: targetSession }

  // Runtime with cold prefixTracker: must immediately retire 0-MCP grace on step 2 (Path 1 & Path 2).
  const { rt: rtCold, ctx: ctxCold } = makeLazyRt(trackerCold)
  const assembleCtx1Cold = { agent, scope: agent }
  const slot1Cold = rtCold.beginLazyMcpAssembly(assembleCtx1Cold)
  rtCold.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair, mcpTool], slot1Cold)
  const folded1Cold = rtCold.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, ...metaPair], sections: [] }, assembleCtx1Cold)
  assert.ok(folded1Cold.sections?.some(s => s.name === mcpLazy.LAZY_MCP_CATALOG_SECTION), 'step 1 must latch rtCold')

  const slot2Cold = rtCold.beginLazyMcpAssembly({ agent, scope: agent })
  const keptCold = rtCold.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair], slot2Cold)
  assert.deepEqual(
    keptCold.map(tool => tool.name),
    ['read'],
    'cold rt.prefixTracker must retire 0-MCP grace immediately instead of reading warm defaultPrefixTracker',
  )

  // Path 2 (direct foldLazyMcpAssembly without claimed snapshot) also retires immediately on cold rt.prefixTracker.
  const latchedColdPath2 = rtCold.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, mcpTool], sections: [] })
  assert.ok(latchedColdPath2.sections?.some(s => s.name === mcpLazy.LAZY_MCP_CATALOG_SECTION), 'Path 2 step 1 must latch rtCold')
  const foldedColdPath2 = rtCold.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, ...metaPair], sections: [] })
  assert.deepEqual(
    foldedColdPath2.tools.map(tool => tool.name),
    ['read'],
    'Path 2 foldLazyMcpAssembly must also consult rt.prefixTracker and retire 0-MCP grace on cold wakeup',
  )

  // Runtime with warm prefixTracker: keeps 0-MCP grace active on step 2.
  const { rt: rtWarm, ctx: ctxWarm } = makeLazyRt(trackerWarm)
  const assembleCtx1Warm = { agent, scope: agent }
  const slot1Warm = rtWarm.beginLazyMcpAssembly(assembleCtx1Warm)
  rtWarm.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair, mcpTool], slot1Warm)
  const folded1Warm = rtWarm.foldLazyMcpAssembly(agent, 'bot-a', { tools: [coreTool, ...metaPair], sections: [] }, assembleCtx1Warm)
  assert.ok(folded1Warm.sections?.some(s => s.name === mcpLazy.LAZY_MCP_CATALOG_SECTION), 'step 1 must latch rtWarm')

  const slot2Warm = rtWarm.beginLazyMcpAssembly({ agent, scope: agent })
  const keptWarm = rtWarm.filterLazyMcpDefinitions('bot-a', [coreTool, ...metaPair], slot2Warm)
  assert.deepEqual(
    keptWarm.map(tool => tool.name),
    ['read', 'mcp_search', 'mcp_call'],
    'warm rt.prefixTracker keeps 0-MCP grace active during transient disconnect',
  )

  ctxCold.dispose()
  ctxWarm.dispose()
  trackerCold.dispose()
  trackerWarm.dispose()
})
