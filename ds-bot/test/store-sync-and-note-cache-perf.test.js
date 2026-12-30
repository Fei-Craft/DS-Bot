import { Context } from '@deepseek-ai/cordis'
import { createTestAgent, mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { LlmAdapter } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import assert from 'node:assert/strict'
import { AsyncLocalStorage } from 'node:async_hooks'
import fs, { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { CATALOG_PACK_TOOLS, LAZY_MCP_TOOLS, VAULT_SHELL_TOOL } from '../src/host/constants.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { install as installParts } from '../src/host/parts.js'
import {
  MAX_NOTE_CACHE_BYTES,
  MAX_NOTE_CACHE_ENTRIES,
  STARTUP_NOTE_PRELOAD_PER_SERIES,
  install as installStore,
  segmentNoteFile,
} from '../src/host/store.js'
import { fakeContext } from './fake-ctx.js'

function patchFsSync(methods, observer) {
  const originals = {}
  for (const name of methods) {
    originals[name] = fs[name]
    fs[name] = function (...args) {
      observer(name, args[0])
      return originals[name].apply(this, args)
    }
  }
  syncBuiltinESMExports()
  return () => {
    for (const name of methods) fs[name] = originals[name]
    syncBuiltinESMExports()
  }
}

function patchFsp(method, wrap) {
  const original = fsp[method]
  fsp[method] = wrap(original)
  syncBuiltinESMExports()
  return () => {
    fsp[method] = original
    syncBuiltinESMExports()
  }
}

function createPerfHost(t, { botCount = 6, teamOverrides = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-store-sync-'))
  const bots = {}
  for (let i = 0; i < botCount; i += 1) {
    const id = `b${i}`
    bots[id] = {
      id,
      name: `Bot ${i}`,
      role: 'Worker',
      sessionId: id,
      createdAt: i + 1,
      packs: [],
    }
  }
  const team = {
    version: 1,
    mainBotIds: ['b0'],
    workspaceId: 'w1',
    bots,
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        members: ['b0', 'b1'],
        mode: 'admin',
        admin: 'b0',
        named: true,
        sessions: { b0: 'g-b0', b1: 'g-b1' },
        log: [],
        seq: 0,
        seen: {},
      },
    },
    agents: {
      classic1: { id: 'classic1', name: 'DSH', sessions: ['classic-s1'] },
    },
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    closedCards: {},
    closedCardSeqs: {},
    prefs: {},
    revision: 0,
    ...teamOverrides,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))

  const liveAgents = new Map()
  const scopedTools = new Map() // sessionId -> Set<name>
  const restrictedTools = new Map() // sessionId -> Set<name>
  const shadowedContexts = new Map() // sessionId -> Set<name>
  const archivedSet = new Set()
  const unarchived = []
  let schemaReads = 0
  let registerCalls = 0
  let restrictCalls = 0
  const globalTools = ['ask_user_question', 'subagent', 'mcp__notion__search', 'acme_ping', 'browser_handoff', 'schedule_create']

  const ensureAgent = (sessionId, { withRestrict = true, withSystemPrompt = true } = {}) => {
    if (liveAgents.has(sessionId)) return liveAgents.get(sessionId)
    const ownScoped = new Set()
    const ownDenied = new Set()
    const ownContexts = new Set()
    scopedTools.set(sessionId, ownScoped)
    restrictedTools.set(sessionId, ownDenied)
    shadowedContexts.set(sessionId, ownContexts)

    const toolsSvc = {
      register: (tool) => {
        registerCalls += 1
        ownScoped.add(tool.name)
        return () => { ownScoped.delete(tool.name) }
      },
      ...(withRestrict
        ? {
            restrict: (filter) => {
              restrictCalls += 1
              const denied = filter?.deny ?? []
              for (const name of denied) ownDenied.add(name)
              return () => { for (const name of denied) ownDenied.delete(name) }
            },
          }
        : {}),
    }
    const systemPromptSvc = withSystemPrompt
      ? {
          context: ({ name }) => {
            ownContexts.add(name)
            return () => { ownContexts.delete(name) }
          },
        }
      : undefined
    const agent = {
      id: sessionId,
      session: { id: sessionId, header: { cwd: '/team' }, requestHeader: () => undefined, deriveMessages: () => [] },
      ctx: {
        tools: toolsSvc,
        get: (name) => {
          if (name === 'tools') return toolsSvc
          if (name === 'systemPrompt') return systemPromptSvc
          return undefined
        },
        effect: execute => (typeof execute === 'function' ? execute() : undefined),
        on: () => () => {},
      },
      status: 'idle',
      followup() {},
      steer() {},
      inject() {},
      send() {},
      cancel() {},
      async whenIdle() {},
    }
    liveAgents.set(sessionId, agent)
    return agent
  }

  const ctx = fakeContext({
    services: {
      agents: {
        list: () => [...liveAgents.values()],
        get: id => liveAgents.get(id),
      },
    },
  })
  ctx.tools.schemas = undefined
  ctx.tools.getAll = (agent) => {
    schemaReads += 1
    const sid = agent?.session?.id ?? agent?.id
    const denied = sid ? (restrictedTools.get(sid) ?? new Set()) : new Set()
    const own = sid ? (scopedTools.get(sid) ?? new Set()) : new Set()
    const names = new Set()
    for (const name of globalTools) {
      if (!denied.has(name)) names.add(name)
    }
    for (const name of own) names.add(name)
    return [...names].map(name => ({ name }))
  }
  ctx.tools.definitions = (agent) => ctx.tools.getAll(agent)
  ctx.workspaceRegistry = {
    get archivedSessionIds() { return [...archivedSet] },
    get: id => (id === 'w1' ? { id: 'w1', path: '/team' } : undefined),
    list: () => [{ id: 'w1', path: '/team' }],
    resolveByPath: async () => undefined,
    create: async () => ({ id: 'w1', path: '/team' }),
    archiveSession: async (id) => { archivedSet.add(id) },
    unarchiveSession: async (id) => {
      unarchived.push(id)
      archivedSet.delete(id)
    },
  }
  ctx.sessionController = {
    create: async () => ({ sessionId: 'fresh' }),
    resolveAgent: async id => ({ agent: ensureAgent(id) }),
    selectModel: async () => {},
    page: async () => ({ records: [], hasMore: false }),
  }
  ctx.sessionTitle = { rename: async () => {} }
  ctx.sessions = { flush: async () => {} }
  ctx.llm = { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) }

  const rt = createRuntime(ctx, {
    home,
    memoryReview: false,
    browserExecutablePath: process.execPath,
  })

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const resetCounters = () => {
    schemaReads = 0
    registerCalls = 0
    restrictCalls = 0
  }

  return {
    home,
    ctx,
    rt,
    liveAgents,
    scopedTools,
    restrictedTools,
    archivedSet,
    unarchived,
    ensureAgent,
    resetCounters,
    getCounts: () => ({ schemaReads, registerCalls, restrictCalls }),
  }
}

test('W2-7: unrelated rt.save() skips hideBotUnusedTools, mask re-application, and schema reads on unchanged live agents', async (t) => {
  const host = createPerfHost(t, { botCount: 8 })
  const { rt } = host
  await rt.load()
  await rt.onPluginsStoreSync?.()
  await rt.adoptLiveWork?.({ lazy: true })

  // Active connector & plugin prefix rules previously forced O(live_agents) schema reads on EVERY rt.save().
  rt.connectorOffFor = botId => (botId === 'b1' ? ['mcp__notion__'] : [])
  rt.pluginDeniedRules = botId => (botId === 'b2'
    ? { prefixes: ['acme_'], exact: [], scopedDenied: new Set(), protectedTools: new Set() }
    : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })

  const codeModeCalls = []
  const shadowShellCalls = []
  rt.codeModeFor = id => (rt.isBotSession(id) ? (rt.botOf(rt.selfOf(id))?.codeMode ?? 'layered') : 'off')
  rt.scopeCodeMode = (agent) => { codeModeCalls.push(agent?.session?.id) }
  const origShadowShells = rt.shadowShells
  rt.shadowShells = (agent) => {
    shadowShellCalls.push(agent?.session?.id)
    return origShadowShells?.(agent) ?? []
  }

  // Mount live agents across bots, group sessions, classic DSH agent, and a plain non-team session.
  for (let i = 0; i < 8; i += 1) host.ensureAgent(`b${i}`)
  host.ensureAgent('g-b0')
  host.ensureAgent('g-b1')
  host.ensureAgent('classic-s1')
  host.ensureAgent('plain-unowned')

  // Initial forced sync establishes scoped tools, masks, and fingerprints for every live agent.
  rt.syncScopedTools({ force: true })
  assert.equal(host.restrictedTools.get('b1').has('mcp__notion__search'), true)
  assert.equal(host.restrictedTools.get('b2').has('acme_ping'), true)
  assert.equal(host.scopedTools.get('b0').has('create_bot'), true)
  assert.equal(host.scopedTools.get('b1').has('create_bot'), false)

  // Reset all spy counters and run 10 unrelated rt.save() mutations.
  codeModeCalls.length = 0
  shadowShellCalls.length = 0
  host.resetCounters()

  for (let i = 0; i < 10; i += 1) {
    rt.state.prefs.uiDensity = i % 2 === 0 ? 'compact' : 'comfortable'
    rt.state.closedCards.b0 = { [`call-${i}`]: 'dismissed' }
    rt.state.works[`w-${i}`] = { id: `w-${i}`, status: 'done' }
    await rt.save()
  }

  assert.deepEqual(codeModeCalls, [], 'unrelated rt.save() must not re-run scopeCodeMode on unchanged agents')
  assert.deepEqual(shadowShellCalls, [], 'unrelated rt.save() must not re-run shadowShells on unchanged agents')
  assert.deepEqual(host.getCounts(), { schemaReads: 0, registerCalls: 0, restrictCalls: 0 }, 'unrelated rt.save() must perform zero schema reads, registrations, or restrictions')

  // Explicit direct rt.syncScopedTools() (default force: true) still performs a full sync.
  rt.syncScopedTools()
  assert.equal(codeModeCalls.length, host.liveAgents.size, 'direct rt.syncScopedTools() defaults to force: true')

  // Explicit force: false skips unchanged agents cleanly.
  codeModeCalls.length = 0
  shadowShellCalls.length = 0
  host.resetCounters()
  rt.syncScopedTools({ force: false })
  assert.deepEqual(codeModeCalls, [])
  assert.deepEqual(shadowShellCalls, [])
  assert.deepEqual(host.getCounts(), { schemaReads: 0, registerCalls: 0, restrictCalls: 0 })
})

test('W2-7: every tool-affecting property immediately invalidates the fingerprint and updates masks on the next rt.save()', async (t) => {
  const host = createPerfHost(t, { botCount: 3 })
  const { rt } = host
  await rt.load()
  await rt.onPluginsStoreSync?.()
  await rt.adoptLiveWork?.({ lazy: true })

  let connectorOffForB1 = []
  let pluginBlockedForB1 = { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() }
  rt.connectorOffFor = botId => (botId === 'b1' ? connectorOffForB1 : [])
  rt.pluginDeniedRules = botId => (botId === 'b1' ? pluginBlockedForB1 : { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() })
  rt.codeModeFor = id => (rt.isBotSession(id) ? (rt.botOf(rt.selfOf(id))?.codeMode ?? 'off') : 'off')

  const codeModeCalls = []
  rt.scopeCodeMode = (agent) => { codeModeCalls.push(agent?.session?.id) }

  host.ensureAgent('b0')
  host.ensureAgent('b1')
  host.ensureAgent('b2')
  host.ensureAgent('g-b1')
  host.ensureAgent('w-b1')
  host.ensureAgent('classic-s1')
  rt.workerOwners.set('w-b1', { id: 'wrk-b1', botId: 'b1', sessionId: 'w-b1', status: 'running', model: 'api/m' })
  rt.syncScopedTools({ force: true })

  const clearSpies = () => {
    codeModeCalls.length = 0
    host.resetCounters()
  }

  // 1. isMain promotion & demotion on b1 (affects b1 and g-b1, NOT b0/b2/classic-s1).
  clearSpies()
  rt.state.mainBotIds.push('b1')
  await rt.save()
  assert.equal(host.scopedTools.get('b1').has('create_bot'), true, 'promoting b1 to main immediately mounts Main-only tools')
  assert.equal(codeModeCalls.includes('b1'), true)
  assert.equal(codeModeCalls.includes('b0'), false, 'unchanged b0 is not re-synced when b1 changes')
  assert.equal(codeModeCalls.includes('b2'), false, 'unchanged b2 is not re-synced when b1 changes')

  clearSpies()
  rt.state.mainBotIds = ['b0']
  await rt.save()
  assert.equal(host.scopedTools.get('b1').has('create_bot'), false, 'demoting b1 immediately disposes Main-only tools')

  // 2. codeMode change on b1.
  clearSpies()
  rt.state.bots.b1.codeMode = 'script'
  await rt.save()
  assert.deepEqual([...new Set(codeModeCalls)].sort(), ['b1', 'g-b1', 'w-b1'], 'codeMode change re-syncs only b1 sessions')

  clearSpies()
  rt.state.bots.b1.codeMode = 'off'
  await rt.save()
  assert.deepEqual([...new Set(codeModeCalls)].sort(), ['b1', 'g-b1', 'w-b1'])

  // 3. packs change on b1 (Workers execute catalog packs; Router primary keeps them off).
  clearSpies()
  assert.equal(host.scopedTools.get('w-b1').has(CATALOG_PACK_TOOLS[0]), false)
  rt.state.bots.b1.packs = ['analytics']
  await rt.save()
  assert.equal(host.scopedTools.get('w-b1').has(CATALOG_PACK_TOOLS[0]), true, 'adding pack immediately mounts catalog pack tools on Worker session')
  assert.equal(host.scopedTools.get('b1').has(CATALOG_PACK_TOOLS[0]), false, 'Router primary stays clean of Worker pack tools')
  assert.equal(codeModeCalls.includes('b0'), false)

  clearSpies()
  rt.state.bots.b1.packs = []
  await rt.save()
  assert.equal(host.scopedTools.get('w-b1').has(CATALOG_PACK_TOOLS[0]), false, 'removing pack immediately unmounts catalog pack tools on Worker session')

  // 4. plugins denial rule change on b1 (verified on Worker session where globals are not Router-masked).
  clearSpies()
  pluginBlockedForB1 = { prefixes: ['acme_'], exact: [], scopedDenied: new Set(), protectedTools: new Set() }
  await rt.save()
  assert.equal(host.restrictedTools.get('w-b1').has('acme_ping'), true, 'plugin rule change immediately masks acme_ping on b1 Worker')
  assert.equal(codeModeCalls.includes('b0'), false)

  clearSpies()
  pluginBlockedForB1 = { prefixes: [], exact: [], scopedDenied: new Set(), protectedTools: new Set() }
  await rt.save()
  assert.equal(host.restrictedTools.get('w-b1').has('acme_ping'), false, 'clearing plugin rule immediately lifts mask on b1 Worker')

  // 5. connectors offFor change on b1 (verified on Worker session).
  clearSpies()
  connectorOffForB1 = ['mcp__notion__']
  await rt.save()
  assert.equal(host.restrictedTools.get('w-b1').has('mcp__notion__search'), true, 'connector off immediately masks mcp__notion__search on b1 Worker')
  assert.equal(codeModeCalls.includes('b0'), false)

  clearSpies()
  connectorOffForB1 = []
  await rt.save()
  assert.equal(host.restrictedTools.get('w-b1').has('mcp__notion__search'), false, 'connector on immediately lifts mask on b1 Worker')

  // 6. private flag change on b1.
  clearSpies()
  rt.state.bots.b1.private = true
  await rt.save()
  assert.deepEqual([...new Set(codeModeCalls)].sort(), ['b1', 'g-b1', 'w-b1'], 'private flag change invalidates b1 fingerprint')

  // 7. mcpToolLoading pref change affects lazy MCP tools on Worker sessions.
  clearSpies()
  const hadLazyBefore = host.scopedTools.get('w-b1').has(LAZY_MCP_TOOLS[0])
  rt.state.prefs.mcpToolLoading = hadLazyBefore ? 'eager' : 'lazy'
  await rt.save()
  assert.equal(host.scopedTools.get('w-b1').has(LAZY_MCP_TOOLS[0]), !hadLazyBefore, 'mcpToolLoading pref change immediately toggles lazy MCP tools on Worker')

  // 8. session ownership rollover (b2 -> b2-part-2).
  host.ensureAgent('b2-part-2')
  clearSpies()
  rt.state.bots.b2.sessionId = 'b2-part-2'
  await rt.save()
  assert.equal(host.scopedTools.get('b2').size, 0, 'rotated-out session b2 is immediately unscoped')
  assert.equal(host.scopedTools.get('b2-part-2').has('list_bots'), true, 'new session b2-part-2 is immediately scoped')
  assert.equal(codeModeCalls.includes('b2'), true, 'rotated-out session runs scopeCodeMode teardown')
  assert.equal(codeModeCalls.includes('b0'), false, 'unchanged b0 is untouched during b2 rollover')

  // 9. new agent registration in agents.list() for an existing Bot/group session.
  rt.state.rooms.r1.members.push('b2')
  rt.state.rooms.r1.sessions.b2 = 'g-b2'
  await rt.save()
  clearSpies()
  host.ensureAgent('g-b2')
  await rt.save()
  assert.equal(host.scopedTools.get('g-b2').has('read_group_chat'), true, 'newly registered live group Router agent is immediately scoped on next rt.save()')
  assert.equal(host.scopedTools.get('g-b2').has('worker_start'), true)
  assert.equal(host.scopedTools.get('g-b2').has(VAULT_SHELL_TOOL), false, 'group Router session keeps vault shell off primary')
  assert.equal(codeModeCalls.includes('g-b2'), true)
  assert.equal(codeModeCalls.includes('b0'), false, 'existing unchanged agents are not re-synced when a new agent registers')

  // 10. archivedSessionIds external change still triggers restoreCurrent() on rt.save().
  host.unarchived.length = 0
  await rt.save()
  assert.deepEqual(host.unarchived, [], 'empty archivedSessionIds triggers zero unarchiveSession calls')

  host.archivedSet.add('b0')
  await rt.save()
  await rt.waitForRestore()
  assert.deepEqual(host.unarchived, ['b0'], 'live session added to archivedSessionIds is immediately restored on rt.save()')

  // 11. scopeCodeMode error prevents caching a stale fingerprint so the next save retries.
  let failOnce = true
  const retrySpy = []
  rt.scopeCodeMode = (agent) => {
    retrySpy.push(agent?.session?.id)
    if (failOnce && agent?.session?.id === 'b0') {
      failOnce = false
      throw new Error('transient code-mode error')
    }
  }
  await rt.save()
  assert.equal(retrySpy.includes('b0'), true)
  retrySpy.length = 0
  await rt.save()
  assert.deepEqual(retrySpy, ['b0'], 'only the failed agent retries on the next save')
  retrySpy.length = 0
  await rt.save()
  assert.deepEqual(retrySpy, [], 'once recovered cleanly, subsequent saves hit the fingerprint fast path')
})

test('W2-7: noteCache enforces LRU entry bound, byte bound, MRU bump, oversized note bypass, and disk fallback', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-note-lru-'))
  const disposers = []
  const rt = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    },
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
  }
  installStore(rt)
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  // 1. Entry count bound (MAX_NOTE_CACHE_ENTRIES = 256) + MRU promotion on read hit.
  for (let i = 0; i < MAX_NOTE_CACHE_ENTRIES; i += 1) {
    assert.equal(await rt.writeSegmentNote(`entry-${i}`, `note-body-${i}`), true)
  }
  // Touch entry-0 so it moves from LRU to MRU before we push 10 more entries.
  assert.equal(rt.readSegmentNote('entry-0'), 'note-body-0')
  for (let i = MAX_NOTE_CACHE_ENTRIES; i < MAX_NOTE_CACHE_ENTRIES + 10; i += 1) {
    assert.equal(await rt.writeSegmentNote(`entry-${i}`, `note-body-${i}`), true)
  }

  const diskReads = []
  const restoreSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) diskReads.push(p)
  })
  try {
    // Promoted entry-0 and newest entry stay in cache (0 disk reads).
    assert.equal(rt.readSegmentNote('entry-0'), 'note-body-0')
    assert.equal(rt.readSegmentNote(`entry-${MAX_NOTE_CACHE_ENTRIES + 9}`), `note-body-${MAX_NOTE_CACHE_ENTRIES + 9}`)
    assert.equal(rt.readSegmentNote('entry-11'), 'note-body-11')
    assert.deepEqual(diskReads, [], 'MRU-promoted and recent entries must hit noteCache with zero disk reads')

    // Untouched oldest entries (entry-1 .. entry-10) were evicted and reload transparently from disk.
    assert.equal(rt.readSegmentNote('entry-1'), 'note-body-1')
    assert.equal(diskReads.length, 1, 'evicted entry falls back to disk transparently')
    // Second read of entry-1 hits the repopulated LRU cache.
    assert.equal(rt.readSegmentNote('entry-1'), 'note-body-1')
    assert.equal(diskReads.length, 1, 'repopulated entry hits cache on subsequent read')
  } finally {
    restoreSync()
  }

  // 2. Byte budget bound (MAX_NOTE_CACHE_BYTES = 4 MiB).
  const chunkSize = Math.floor(MAX_NOTE_CACHE_BYTES * 0.4) // ~1.6 MiB each -> at most 2 fit in 4 MiB
  const bigBody = tag => `${tag}:${'x'.repeat(chunkSize)}`
  for (let i = 0; i < 4; i += 1) {
    assert.equal(await rt.writeSegmentNote(`big-${i}`, bigBody(`BIG_${i}`)), true)
  }
  const bigDiskReads = []
  const restoreBig = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) bigDiskReads.push(p)
  })
  try {
    // Newest 2 (~3.2 MiB <= 4 MiB) fit in cache.
    assert.equal(rt.readSegmentNote('big-2'), bigBody('BIG_2'))
    assert.equal(rt.readSegmentNote('big-3'), bigBody('BIG_3'))
    assert.deepEqual(bigDiskReads, [], 'entries within byte budget stay cached')

    // Older 2 were evicted by byte cap and reload cleanly from disk.
    assert.equal(rt.readSegmentNote('big-0'), bigBody('BIG_0'))
    assert.equal(bigDiskReads.length, 1, 'byte-evicted entry falls back to disk transparently')
  } finally {
    restoreBig()
  }

  // 3. Single oversized note (> MAX_NOTE_CACHE_BYTES) bypasses cache without thrashing existing entries
  //    AND evicts any stale smaller cached entry for the same sid.
  assert.equal(await rt.writeSegmentNote('small-keep', 'KEEP_ME'), true)
  assert.equal(await rt.writeSegmentNote('replace-with-huge', 'OLD_SMALL'), true)
  assert.equal(rt.readSegmentNote('replace-with-huge'), 'OLD_SMALL')

  const hugeBody = `HUGE:${'z'.repeat(MAX_NOTE_CACHE_BYTES + 1024)}`
  assert.equal(await rt.writeSegmentNote('replace-with-huge', hugeBody), true)

  const hugeDiskReads = []
  const restoreHuge = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) hugeDiskReads.push(p)
  })
  try {
    assert.equal(rt.readSegmentNote('small-keep'), 'KEEP_ME')
    assert.deepEqual(hugeDiskReads, [], 'oversized write must not evict unrelated cached entries')

    assert.equal(rt.readSegmentNote('replace-with-huge'), hugeBody, 'oversized write must evict prior stale entry and return new body from disk')
    assert.equal(hugeDiskReads.length, 1)
    assert.equal(await rt.readSegmentNoteAsync('replace-with-huge'), hugeBody)
  } finally {
    restoreHuge()
  }
})

test('W2-7: startup preloadSegmentNotes only warms recent/active segments and lazy-loads older historical notes on demand', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-startup-preload-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })

  const expected = new Map()
  const addSeg = (sid, body = `Handover body for ${sid}`) => {
    expected.set(sid, body)
    writeFileSync(join(home, 'segment-notes', segmentNoteFile(sid)), body)
    return { sessionId: sid, endedAt: 1000, hasNote: true }
  }

  const b0Segs = Array.from({ length: 30 }, (_, i) => addSeg(`b0-seg-${i}`))
  const b1Segs = Array.from({ length: 25 }, (_, i) => addSeg(`b1-seg-${i}`))
  const activeTaskSegs = Array.from({ length: 6 }, (_, i) => addSeg(`b0-active-task-${i}`))
  const settledTaskSegs = Array.from({ length: 10 }, (_, i) => addSeg(`b0-done-task-${i}`))
  const roomParts = Array.from({ length: 20 }, (_, i) => addSeg(`r1-part-${i}`))
  const roomB0Segs = Array.from({ length: 20 }, (_, i) => addSeg(`r1-b0-seg-${i}`))

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b0'],
    bots: {
      b0: {
        id: 'b0',
        sessionId: 'b0-live',
        name: 'Chief',
        role: 'Lead',
        segments: b0Segs,
        tasks: [
          { id: 't-active', sessionId: 't-active-cur', status: 'running', segments: activeTaskSegs },
          { id: 't-done', sessionId: 't-done-cur', status: 'done', segments: settledTaskSegs },
        ],
      },
      b1: {
        id: 'b1',
        sessionId: 'b1-live',
        name: 'Writer',
        role: 'Write',
        segments: b1Segs,
      },
    },
    rooms: {
      r1: {
        id: 'r1',
        name: 'Ops',
        named: true,
        mode: 'everyone',
        admin: null,
        notice: '',
        members: ['b0', 'b1'],
        parts: roomParts,
        sessions: { b0: 'r1-b0-live' },
        segments: { b0: roomB0Segs },
      },
    },
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
  }))

  const asyncReadFiles = []
  const syncReadFiles = []
  const restoreAsync = patchFsp('readFile', original => async (path, ...args) => {
    const p = String(path ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) asyncReadFiles.push(p)
    return original(path, ...args)
  })
  const restoreSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) syncReadFiles.push(p)
  })

  const disposers = []
  const rt = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    },
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
  }
  installStore(rt)
  t.after(async () => {
    restoreAsync()
    restoreSync()
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  // Wait for the background startup microtask (`preloadSegmentNotes({ recentOnly: true })`) to settle.
  await rt.preloadSegmentNotes({ recentOnly: true })

  assert.deepEqual(syncReadFiles, [], 'startup must not synchronously read segment-notes')
  // 5 active series (b0, b1, active task, room parts, room b0 segments) * STARTUP_NOTE_PRELOAD_PER_SERIES (2) = 10 notes,
  // out of 111 total historical segment notes on disk!
  const expectedWarmIds = [
    'b0-seg-29', 'b0-seg-28',
    'b1-seg-24', 'b1-seg-23',
    'b0-active-task-5', 'b0-active-task-4',
    'r1-part-19', 'r1-part-18',
    'r1-b0-seg-19', 'r1-b0-seg-18',
  ]
  assert.equal(STARTUP_NOTE_PRELOAD_PER_SERIES, 2)
  assert.equal(asyncReadFiles.length, expectedWarmIds.length, `startup should preload only ${expectedWarmIds.length} recent notes, read ${asyncReadFiles.length}`)
  for (const sid of expectedWarmIds) {
    assert.equal(rt.readSegmentNote(sid), expected.get(sid))
  }
  assert.deepEqual(syncReadFiles, [], 'all warmed recent notes hit cache with zero sync disk reads')

  // Settled task notes and older historical bot/room notes were NOT eagerly loaded,
  // yet still load lazily on demand with exact fidelity.
  for (const coldSid of ['b0-seg-0', 'b1-seg-0', 'b0-done-task-9', 'r1-part-0', 'r1-b0-seg-0']) {
    const before = syncReadFiles.length
    assert.equal(rt.readSegmentNote(coldSid), expected.get(coldSid))
    assert.equal(syncReadFiles.length, before + 1, `cold historical note ${coldSid} loads lazily on demand`)
    // Second read hits cache.
    assert.equal(rt.readSegmentNote(coldSid), expected.get(coldSid))
    assert.equal(syncReadFiles.length, before + 1)
  }
})

test('W2-7: real DSH Cordis Agent preserves fingerprint stability while Classic adoption, local-model switch, and external tools/change invalidate', async (t) => {
  const host = createPerfHost(t, { botCount: 2 })
  const { rt } = host
  await rt.load()
  await rt.onPluginsStoreSync?.()
  await rt.adoptLiveWork?.({ lazy: true })

  // Mount a real DSH Cordis Context + real ToolsService + real SystemPromptService + real Agent!
  const cordisRoot = new Context()
  t.after(() => cordisRoot.fiber.dispose())
  await mountAgentLoopTestDependencies(cordisRoot)
  cordisRoot.tools.register({
    name: 'mcp__notion__search',
    description: 'Search Notion',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'ok',
  })
  class NoopAdapter extends LlmAdapter {
    async resolveModel(provider, id) { return { provider, id, name: id, inputModalities: ['text'], context: { contextWindow: 100_000 } } }
    async *stream() { yield { type: 'finish', reason: { kind: 'stop' } } }
  }
  cordisRoot.llm.registerAdapter(['w27-test'], new NoopAdapter())
  await mountAgentLoopTestHarness(cordisRoot)
  host.ctx.tools = cordisRoot.tools
  cordisRoot.on('tools/change', () => {
    for (const fn of host.ctx.listeners.get('tools/change') ?? []) fn()
  })

  const realAgent = await createTestAgent(cordisRoot, SessionId('b0'), { provider: 'w27-test', model: 'test' })
  host.liveAgents.set('b0', realAgent)
  host.ensureAgent('plain-classic-candidate')

  // Active connector prefix forces schema enumeration if hideBotUnusedTools re-runs!
  rt.connectorOffFor = botId => (botId === 'b0' ? ['mcp__notion__'] : [])

  const codeModeCalls = []
  const shadowShellCalls = []
  rt.codeModeFor = id => (rt.isBotSession(id) ? (rt.botOf(rt.selfOf(id))?.codeMode ?? 'off') : 'off')
  rt.scopeCodeMode = (agent) => { codeModeCalls.push(agent?.session?.id) }
  const origShadowShells = rt.shadowShells
  rt.shadowShells = (agent) => {
    shadowShellCalls.push(agent?.session?.id)
    return origShadowShells?.(agent) ?? []
  }

  rt.syncScopedTools({ force: true })
  const rawToolsOf = (agent) => (
    typeof cordisRoot.tools.getAll === 'function'
      ? cordisRoot.tools.getAll(agent)
      : cordisRoot.tools.definitions(agent)
  )
  const visible = () => new Set(rawToolsOf(realAgent).map(d => d.name))
  assert.equal(visible().has('create_bot'), true)
  assert.equal(visible().has('mcp__notion__search'), false)

  // Spy on real DSH ToolsService prototype getAll/definitions/schemas to prove zero schema reads on unrelated rt.save().
  // Registering tools above arms Computer Use's 50 ms `tools/change` debounce, whose refresh legitimately
  // enumerates schemas and can land while a save is still writing. Count only calls made in a save's own
  // async context, so that refresh is not blamed on the save while anything the save causes still is.
  const saveScope = new AsyncLocalStorage()
  const savedIn = []
  t.after(rt.onSaved(() => { savedIn.push(saveScope.getStore()) }))
  const saveAs = label => saveScope.run(label, () => rt.save())
  let protoEnumCalls = 0
  const countEnum = () => { if (saveScope.getStore() !== undefined) protoEnumCalls += 1 }
  const toolsProto = Object.getPrototypeOf(cordisRoot.tools)
  const origGetAll = toolsProto.getAll
  const origDefs = toolsProto.definitions
  const origSchemas = toolsProto.schemas
  if (typeof origGetAll === 'function') {
    toolsProto.getAll = function (...args) {
      countEnum()
      return origGetAll.apply(this, args)
    }
  }
  if (typeof origDefs === 'function') {
    toolsProto.definitions = function (...args) {
      countEnum()
      return origDefs.apply(this, args)
    }
  }
  if (typeof origSchemas === 'function') {
    toolsProto.schemas = function (...args) {
      countEnum()
      return origSchemas.apply(this, args)
    }
  }
  t.after(() => {
    if (origGetAll !== undefined) toolsProto.getAll = origGetAll
    if (origDefs !== undefined) toolsProto.definitions = origDefs
    if (origSchemas !== undefined) toolsProto.schemas = origSchemas
  })

  // Drain any save setup left queued: joining it would run the measured save outside its own context.
  await rt.save()

  // Unrelated rt.save() MUST hit the fast path even on a real DSH Cordis Agent!
  savedIn.length = 0
  codeModeCalls.length = 0
  shadowShellCalls.length = 0
  protoEnumCalls = 0
  rt.state.prefs.sidebarCollapsed = true
  await saveAs('unrelated')
  assert.deepEqual(savedIn, ['unrelated'], 'saved listeners must run in the measured save context')
  assert.deepEqual(codeModeCalls, [], 'real DSH Cordis agent must hit fingerprint fast path on unrelated rt.save()')
  assert.deepEqual(shadowShellCalls, [])
  assert.equal(protoEnumCalls, 0, 'real DSH ToolsService must see zero schema enumerations on unrelated rt.save()')

  // Classic DSH Agent adoption (`state.agents`) immediately invalidates plain-classic-candidate without touching b0.
  rt.state.agents.classic1.sessions.push('plain-classic-candidate')
  await rt.save()
  assert.deepEqual(shadowShellCalls, ['plain-classic-candidate'], 'Classic Agent session adoption attaches shadowShells immediately')
  assert.equal(codeModeCalls.includes('b0'), false, 'unchanged real Cordis agent b0 stays fast-pathed')

  // Switching b0 to a local-agent model ref immediately invalidates b0.
  codeModeCalls.length = 0
  protoEnumCalls = 0
  rt.state.bots.b0.model = 'local-claude-code/claude-sonnet-4-6'
  await saveAs('model-switch')
  assert.deepEqual(codeModeCalls, ['b0'], 'local-agent model switch immediately invalidates fingerprint')
  assert.ok(protoEnumCalls > 0, 'a save that re-masks an Agent must be counted, so the zero above is meaningful')

  // External tools/change invalidates fingerprint so next rt.save() re-checks cleanly.
  codeModeCalls.length = 0
  cordisRoot.tools.register({
    name: 'mcp__notion__pages',
    description: 'Notion pages',
    parameters: { type: 'object', properties: {} },
    output: { schema: { type: 'string' }, render: () => [] },
    execute: async () => 'ok',
  })
  await Promise.resolve()
  const listedAfter = typeof origGetAll === 'function'
    ? origGetAll.call(cordisRoot.tools, realAgent)
    : origDefs.call(cordisRoot.tools, realAgent)
  assert.equal(listedAfter.some(d => d.name === 'mcp__notion__pages'), false, 'newly registered off-connector tool is masked')
  await rt.save()
  assert.equal(codeModeCalls.includes('b0'), true, 'external tools/change invalidates fingerprint for next sync')
})

test('W2-7: full preloadSegmentNotes caps reads at MAX_NOTE_CACHE_ENTRIES prioritizing every Bot latest notes, and handles concurrent oversized write race', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-preload-cap-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })

  const expected = new Map()
  const makeSegs = (prefix, count) => Array.from({ length: count }, (_, i) => {
    const sid = `${prefix}-${i}`
    const body = `body:${sid}`
    expected.set(sid, body)
    writeFileSync(join(home, 'segment-notes', segmentNoteFile(sid)), body)
    return { sessionId: sid, endedAt: i + 1, hasNote: true }
  })

  // 3 bots * 120 segments = 360 > MAX_NOTE_CACHE_ENTRIES (256).
  const bots = {
    b0: { id: 'b0', sessionId: 'b0-cur', name: 'B0', segments: makeSegs('b0', 120) },
    b1: { id: 'b1', sessionId: 'b1-cur', name: 'B1', segments: makeSegs('b1', 120) },
    b2: { id: 'b2', sessionId: 'b2-cur', name: 'B2', segments: makeSegs('b2', 120) },
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b0'],
    bots,
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
  }))

  let asyncReads = 0
  const restoreAsync = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path ?? '').startsWith(join(home, 'segment-notes'))) asyncReads += 1
    return original(path, ...args)
  })
  const disposers = []
  const rt = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    },
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
  }
  installStore(rt)
  t.after(async () => {
    restoreAsync()
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  await rt.preloadSegmentNotes({ recentOnly: true })
  const count = await rt.preloadSegmentNotes()
  assert.ok(asyncReads <= MAX_NOTE_CACHE_ENTRIES, `total disk reads (${asyncReads}) must not exceed MAX_NOTE_CACHE_ENTRIES (${MAX_NOTE_CACHE_ENTRIES})`)
  assert.ok(count <= MAX_NOTE_CACHE_ENTRIES)

  // Every Bot's latest 2 notes must be present in cache with zero sync reads!
  const syncReads = []
  const restoreSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) syncReads.push(p)
  })
  try {
    for (const sid of ['b0-119', 'b0-118', 'b1-119', 'b1-118', 'b2-119', 'b2-118']) {
      assert.equal(rt.readSegmentNote(sid), expected.get(sid))
    }
    assert.deepEqual(syncReads, [], 'latest notes across every Bot stay resident in bounded LRU after full preload')
  } finally {
    restoreSync()
  }

  // Concurrent readSegmentNoteAsync + oversized writeSegmentNote resolves with new huge content (never undefined).
  const raceSid = 'race-oversized'
  const racePath = join(home, 'segment-notes', segmentNoteFile(raceSid))
  writeFileSync(racePath, 'INITIAL_SMALL')
  let entered
  let unblock
  const atRead = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { unblock = resolve })
  let pausedOnce = false
  const restoreRace = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path) === racePath && !pausedOnce) {
      pausedOnce = true
      entered()
      await gate
    }
    return original(path, ...args)
  })
  const hugeBody = `OVERSIZED_RACE:${'q'.repeat(MAX_NOTE_CACHE_BYTES + 2048)}`
  try {
    const reading = rt.readSegmentNoteAsync(raceSid)
    await atRead
    const writing = rt.writeSegmentNote(raceSid, hugeBody)
    unblock()
    const [readResult, writeOk] = await Promise.all([reading, writing])
    assert.equal(writeOk, true)
    assert.equal(readResult, hugeBody, 'concurrent readSegmentNoteAsync behind oversized write returns new oversized body')
  } finally {
    unblock?.()
    restoreRace()
  }
})

test('W2-7: repeated overviewOwnChat across >260 completed parts with external notes uses bounded async reads with zero readFileSync and preserves hot recent noteCache entries', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-overview-async-notes-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })

  const COMPLETED_PARTS = MAX_NOTE_CACHE_ENTRIES + 14 // 270 > 256
  const segments = []
  const expectedNotes = new Map()
  for (let i = 0; i < COMPLETED_PARTS; i += 1) {
    const sid = `b0-part-${i}`
    const body = `Summary for part ${i}: finished milestone M-${i}`
    expectedNotes.set(sid, body)
    writeFileSync(join(home, 'segment-notes', segmentNoteFile(sid)), body)
    segments.push({ sessionId: sid, startedAt: (i + 1) * 1000, endedAt: (i + 1) * 1000 + 500, hasNote: true })
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b0'],
    bots: {
      b0: {
        id: 'b0',
        sessionId: 'b0-live',
        name: 'Archivist',
        role: 'Lead',
        createdAt: 1,
        segments,
      },
    },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
  }))

  const ctx = fakeContext()
  ctx.sessionController = {
    page: async () => ({ records: [], hasMore: false }),
  }
  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    warn: (...args) => assert.fail(`unexpected warn: ${args.join(' ')}`),
  }
  installStore(rt)
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)

  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  await rt.preloadSegmentNotes({ recentOnly: true })

  const hotRecentIds = [`b0-part-${COMPLETED_PARTS - 1}`, `b0-part-${COMPLETED_PARTS - 2}`]
  const notesPrefix = join(home, 'segment-notes')
  const syncReads = []
  let asyncReads = 0
  let inFlight = 0
  let maxInFlight = 0

  const restoreSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(notesPrefix)) syncReads.push(p)
  })
  const restoreAsync = patchFsp('readFile', original => async (path, ...args) => {
    const p = String(path ?? '')
    const isNote = p.startsWith(notesPrefix)
    if (isNote) {
      asyncReads += 1
      inFlight += 1
      if (inFlight > maxInFlight) maxInFlight = inFlight
    }
    try {
      return await original(path, ...args)
    } finally {
      if (isNote) inFlight -= 1
    }
  })

  try {
    // Request the full overview TWICE over 270 completed parts (> MAX_NOTE_CACHE_ENTRIES).
    const first = await rt.overviewOwnChat('b0')
    const second = await rt.overviewOwnChat('b0')

    assert.equal(syncReads.length, 0, `neither overview may read segment notes synchronously, saw ${syncReads.length}`)
    assert.ok(asyncReads > 0, 'uncached historical notes should be read asynchronously')
    assert.ok(maxInFlight <= 8, `overview note read concurrency must stay bounded (<= 8), observed ${maxInFlight}`)

    for (const summary of [first, second]) {
      assert.equal(summary.parts.length, COMPLETED_PARTS + 1)
      for (let i = 0; i < COMPLETED_PARTS; i += 1) {
        const part = summary.parts[i]
        assert.equal(part.hasNote, true, `part ${i + 1} must report hasNote: true`)
        assert.equal(part.notePreview, `Summary for part ${i}: finished milestone M-${i}`)
      }
      assert.equal(summary.parts[COMPLETED_PARTS].endedAt, undefined)
      assert.equal(summary.parts[COMPLETED_PARTS].hasNote, false)
    }

    // Hot recent notes preloaded before the overviews MUST remain resident in noteCache
    // (0 synchronous disk reads) — bulk overview scans must not evict hotter recent entries!
    for (const hotSid of hotRecentIds) {
      assert.equal(rt.readSegmentNote(hotSid), expectedNotes.get(hotSid))
    }
    assert.equal(syncReads.length, 0, 'hot recent notes must remain cached after repeated >256-part overviews')
  } finally {
    restoreAsync()
    restoreSync()
  }

  // Joining an in-flight { populateCache: false } read with a normal { populateCache: true }
  // read upgrades the shared read so the cache is populated cleanly without duplicating I/O.
  const upgradeSid = 'b0-part-5'
  const upgradePath = join(home, 'segment-notes', segmentNoteFile(upgradeSid))
  let readStarted
  let releaseRead
  const startedPromise = new Promise(resolve => { readStarted = resolve })
  const gatePromise = new Promise(resolve => { releaseRead = resolve })
  let upgradeReadCount = 0
  const restoreUpgradeAsync = patchFsp('readFile', original => async (path, ...args) => {
    if (String(path) === upgradePath) {
      upgradeReadCount += 1
      readStarted()
      await gatePromise
    }
    return original(path, ...args)
  })
  const syncAfterUpgrade = []
  const restoreUpgradeSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(notesPrefix)) syncAfterUpgrade.push(p)
  })
  try {
    const bypassRead = rt.readSegmentNoteAsync(upgradeSid, { populateCache: false })
    await startedPromise
    const cachingRead = rt.readSegmentNoteAsync(upgradeSid)
    releaseRead()
    const [a, b] = await Promise.all([bypassRead, cachingRead])
    assert.equal(a, expectedNotes.get(upgradeSid))
    assert.equal(b, expectedNotes.get(upgradeSid))
    assert.equal(upgradeReadCount, 1, 'concurrent reads share a single disk read')
    assert.equal(rt.readSegmentNote(upgradeSid), expectedNotes.get(upgradeSid))
    assert.deepEqual(syncAfterUpgrade, [], 'upgraded concurrent read populates noteCache')
  } finally {
    releaseRead?.()
    restoreUpgradeAsync()
    restoreUpgradeSync()
  }
})

test('W2-7: >4 MiB preloadSegmentNotes (full & recentOnly) keeps hottest recent notes at MRU tail and stops once byte budget is reached', async (t) => {
  // 1) Full preload over >4 MiB payload (<= 256 entries): 2 Bots * 5 notes * 700 KiB = 7 MiB > 4 MiB.
  //    Latest 2 notes per Bot (4 * 700 KiB = 2.8 MiB) must survive at MRU tail and never be
  //    evicted by older historical notes; lower-priority waves past the 4 MiB cap are not read.
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-preload-4mb-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })

  const noteBytes = 700 * 1024 // 700 KiB
  const expected = new Map()
  const makeLargeSegs = (prefix, count) => Array.from({ length: count }, (_, i) => {
    const sid = `${prefix}-seg-${i}`
    const header = `LARGE:${sid}:`
    const body = header + 'a'.repeat(noteBytes - header.length)
    expected.set(sid, body)
    writeFileSync(join(home, 'segment-notes', segmentNoteFile(sid)), body)
    return { sessionId: sid, endedAt: i + 1, hasNote: true }
  })

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b0'],
    bots: {
      b0: { id: 'b0', sessionId: 'b0-cur', name: 'B0', segments: makeLargeSegs('b0', 5) },
      b1: { id: 'b1', sessionId: 'b1-cur', name: 'B1', segments: makeLargeSegs('b1', 5) },
    },
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
  }))

  const disposers = []
  const rt = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    },
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
  }
  installStore(rt)
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  await rt.load()
  await rt.preloadSegmentNotes({ recentOnly: true })
  await rt.preloadSegmentNotes()

  const syncReads = []
  const restoreSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(home, 'segment-notes'))) syncReads.push(p)
  })
  try {
    // All 4 hot recent notes (depth-0 and depth-1 for b0 & b1 = 2.8 MiB) must stay cached!
    for (const hotSid of ['b0-seg-4', 'b1-seg-4', 'b0-seg-3', 'b1-seg-3']) {
      assert.equal(rt.readSegmentNote(hotSid), expected.get(hotSid))
    }
    assert.deepEqual(syncReads, [], 'hot recent notes must remain cached after >4 MiB full preload')

    // Cold read of an evicted historical note (700 KiB) must evict an older preloaded note first,
    // keeping hottest depth-0 notes (`b0-seg-4`, `b1-seg-4`) resident!
    const coldSid = 'b0-seg-0'
    assert.equal(rt.readSegmentNote(coldSid), expected.get(coldSid))
    const readsAfterCold = syncReads.length
    assert.equal(rt.readSegmentNote('b0-seg-4'), expected.get('b0-seg-4'))
    assert.equal(rt.readSegmentNote('b1-seg-4'), expected.get('b1-seg-4'))
    assert.equal(syncReads.length, readsAfterCold, 'hottest depth-0 notes sit at MRU tail and survive next cold eviction')
  } finally {
    restoreSync()
  }

  // 2) recentOnly preload where depth-0 (4 * 800 KiB = 3.2 MiB) + depth-1 (3.2 MiB) > 4 MiB:
  //    depth-1 notes must NEVER evict depth-0 hottest notes!
  const homeRecent = mkdtempSync(join(tmpdir(), 'dsb-cw-preload-recent-4mb-'))
  mkdirSync(join(homeRecent, 'segment-notes'), { recursive: true })
  const recentBytes = 800 * 1024
  const recentExpected = new Map()
  const recentBots = {}
  for (let b = 0; b < 4; b += 1) {
    const id = `b${b}`
    const segs = [0, 1].map((i) => {
      const sid = `${id}-r-${i}`
      const header = `RECENT:${sid}:`
      const body = header + 'z'.repeat(recentBytes - header.length)
      recentExpected.set(sid, body)
      writeFileSync(join(homeRecent, 'segment-notes', segmentNoteFile(sid)), body)
      return { sessionId: sid, endedAt: i + 1, hasNote: true }
    })
    recentBots[id] = { id, sessionId: `${id}-cur`, name: id, segments: segs }
  }
  writeFileSync(join(homeRecent, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    mainBotIds: ['b0'],
    bots: recentBots,
    rooms: {},
    agents: {},
    sections: [],
    capabilities: { items: {} },
    exchanges: [],
    exchangeTurns: {},
    prefs: {},
  }))
  const recentDisposers = []
  const rtRecent = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') recentDisposers.push(d)
      },
    },
    home: homeRecent,
    statePath: join(homeRecent, 'state.json'),
    warn: () => {},
  }
  installStore(rtRecent)
  t.after(async () => {
    await Promise.allSettled(recentDisposers.map(fn => fn()))
    rmSync(homeRecent, { recursive: true, force: true, maxRetries: 5 })
  })
  await rtRecent.load()
  await rtRecent.preloadSegmentNotes({ recentOnly: true })

  const recentSyncReads = []
  const restoreRecentSync = patchFsSync(['readFileSync'], (_method, target) => {
    const p = String(target ?? '')
    if (p.startsWith(join(homeRecent, 'segment-notes'))) recentSyncReads.push(p)
  })
  try {
    for (let b = 0; b < 4; b += 1) {
      const hottest = `b${b}-r-1`
      assert.equal(rtRecent.readSegmentNote(hottest), recentExpected.get(hottest))
    }
    assert.deepEqual(recentSyncReads, [], 'depth-0 hottest notes must never be evicted by depth-1 notes during >4 MiB recentOnly preload')
  } finally {
    restoreRecentSync()
  }
})

test('W2-7: readSegmentNoteAsync closes microtask upgrade window between { populateCache: false } and { populateCache: true }', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-microtask-upgrade-'))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  const sid = 'micro-upgrade-seg'
  const expectedBody = 'Handover note across settlement microtask boundary'
  const notePath = join(home, 'segment-notes', segmentNoteFile(sid))
  writeFileSync(notePath, expectedBody)

  const disposers = []
  const rt = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    },
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
  }
  installStore(rt)
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })

  const deferred = Promise.withResolvers()
  let intercepted = false
  const restoreAsync = patchFsp('readFile', original => (path, ...args) => {
    if (String(path) === notePath && !intercepted) {
      intercepted = true
      return deferred.promise
    }
    return original(path, ...args)
  })
  const syncReads = []
  const restoreSync = patchFsSync(['readFileSync'], (_method, target) => {
    if (String(target) === notePath) syncReads.push(target)
  })
  try {
    // Caller A starts a non-caching read; Caller B is queued directly on the underlying
    // readFile promise so it runs on the exact microtask right after the inner async IIFE
    // settles (where an outer `.finally()` would not yet have deleted `noteReads`).
    const pA = rt.readSegmentNoteAsync(sid, { populateCache: false })
    let pB
    const queued = deferred.promise.then(() => {
      pB = rt.readSegmentNoteAsync(sid, { populateCache: true })
    })
    deferred.resolve(expectedBody)
    await queued
    const [resA, resB] = await Promise.all([pA, pB])
    assert.equal(resA, expectedBody)
    assert.equal(resB, expectedBody)
    assert.equal(rt.readSegmentNote(sid), expectedBody)
    assert.deepEqual(syncReads, [], 'Caller B must populate noteCache even across the settlement microtask boundary')
  } finally {
    deferred.resolve(expectedBody)
    restoreAsync()
    restoreSync()
  }
})

test('W2-7: transient tool enumeration failure sets prefixMaskIncomplete so next rt.save() retries prefix masking, and Set-based plugin rules invalidate identically to Array rules', async (t) => {
  const host = createPerfHost(t, { botCount: 4 })
  const { rt } = host
  await rt.load()
  await rt.onPluginsStoreSync?.()
  await rt.adoptLiveWork?.({ lazy: true })

  // b0..b2 are non-Router local-agent Bots (only connector/plugin prefix rules apply);
  // b3 is a unified Router Bot (routerGlobalMaskIncomplete also retries once enumeration recovers).
  for (const id of ['b0', 'b1', 'b2']) rt.state.bots[id].model = 'local-codex-cli/default'
  for (let i = 0; i < 4; i += 1) host.ensureAgent(`b${i}`)

  // 1) Transient enumeration failure (`rawServed === undefined`) with active connector & plugin prefixes.
  let enumAvailable = false
  const origGetAll = host.ctx.tools.getAll
  host.ctx.tools.getAll = (agent) => {
    if (!enumAvailable) return undefined
    return origGetAll(agent)
  }
  host.ctx.tools.definitions = agent => host.ctx.tools.getAll(agent)

  let pluginRulesForB2 = { prefixes: new Set(['acme_']), exact: new Set(), scopedDenied: new Set(), protectedTools: new Set() }
  rt.connectorOffFor = botId => (botId === 'b1' ? ['mcp__notion__'] : [])
  rt.pluginDeniedRules = botId => (botId === 'b2'
    ? pluginRulesForB2
    : { prefixes: new Set(), exact: new Set(), scopedDenied: new Set(), protectedTools: new Set() })

  const codeModeCalls = []
  rt.codeModeFor = () => 'off'
  rt.scopeCodeMode = (agent) => { codeModeCalls.push(agent?.session?.id) }

  rt.syncScopedTools({ force: true })
  assert.equal(host.restrictedTools.get('b1').has('mcp__notion__search'), false, 'connector prefix could not expand while enumeration was unavailable')
  assert.equal(host.restrictedTools.get('b2').has('acme_ping'), false, 'plugin prefix could not expand while enumeration was unavailable')

  // Enumeration recovers WITHOUT emitting `tools/change`; next unrelated `rt.save()` MUST retry b1, b2, and Router b3 (not clean non-Router b0)!
  enumAvailable = true
  codeModeCalls.length = 0
  rt.state.prefs.sidebarCollapsed = true
  await rt.save()
  assert.equal(host.restrictedTools.get('b1').has('mcp__notion__search'), true, 'rt.save() retries connector prefix mask once enumeration recovers')
  assert.equal(host.restrictedTools.get('b2').has('acme_ping'), true, 'rt.save() retries plugin prefix mask once enumeration recovers')
  assert.equal(host.restrictedTools.get('b3').has('acme_ping'), true, 'rt.save() retries Router global mask once enumeration recovers')
  assert.equal(codeModeCalls.includes('b0'), false, 'clean non-Router bot b0 with no incomplete prefix mask stays fast-pathed')

  // Once prefix masking succeeded, subsequent unrelated rt.save() hits fast path cleanly for ALL bots!
  codeModeCalls.length = 0
  host.resetCounters()
  rt.state.prefs.sidebarCollapsed = false
  await rt.save()
  assert.deepEqual(codeModeCalls, [], 'all bots return to fast path after prefix masking completes')
  assert.deepEqual(host.getCounts(), { schemaReads: 0, registerCalls: 0, restrictCalls: 0 })

  // 2) Set-based plugin rules (`prefixes` and `exact` as Sets) invalidate fingerprint identically to Arrays.
  pluginRulesForB2 = { prefixes: new Set(['acme_']), exact: new Set(['mcp__notion__search']), scopedDenied: new Set(), protectedTools: new Set() }
  await rt.save()
  assert.equal(host.restrictedTools.get('b2').has('acme_ping'), true)
  assert.equal(host.restrictedTools.get('b2').has('mcp__notion__search'), true, 'Set-based exact plugin deny rule invalidates fingerprint and masks tool')

  // Switching to an equivalent Array representation produces the exact same fingerprint (0 re-sync).
  codeModeCalls.length = 0
  host.resetCounters()
  pluginRulesForB2 = { prefixes: ['acme_'], exact: ['mcp__notion__search'], scopedDenied: new Set(), protectedTools: new Set() }
  await rt.save()
  assert.deepEqual(codeModeCalls, [], 'equivalent Array and Set plugin rules share identical fingerprint')
  assert.deepEqual(host.getCounts(), { schemaReads: 0, registerCalls: 0, restrictCalls: 0 })

  // Clearing Set rules immediately invalidates fingerprint and lifts denials.
  pluginRulesForB2 = { prefixes: new Set(), exact: new Set(), scopedDenied: new Set(), protectedTools: new Set() }
  await rt.save()
  assert.equal(host.restrictedTools.get('b2').has('acme_ping'), false, 'clearing Set-based prefix rule lifts mask')
  assert.equal(host.restrictedTools.get('b2').has('mcp__notion__search'), false, 'clearing Set-based exact rule lifts mask')
})

test('W2-7: readSegmentNoteAsync drains all back-to-back noteOps and never overwrites cache with stale content', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-cw-note-back2back-'))
  const disposers = []
  const rt = {
    ctx: {
      effect: (fn) => {
        const d = fn()
        if (typeof d === 'function') disposers.push(d)
      },
    },
    home,
    statePath: join(home, 'state.json'),
    warn: () => {},
  }
  installStore(rt)
  t.after(async () => {
    await Promise.allSettled(disposers.map(fn => fn()))
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await rt.load()

  // Scenario A: w1 in flight -> r1 starts awaiting noteOps -> w2 queued before w1 settles ->
  // w1 settles (skips cache because seq moved) -> w3 queued before w2 settles ->
  // r1 & r2 must drain through w3 without reading stale v1 from disk or overwriting cache.
  const sidA = 'b2b-chain-seg'
  const notePathA = join(home, 'segment-notes', segmentNoteFile(sidA))
  const gateW1 = Promise.withResolvers()
  const gateW2 = Promise.withResolvers()
  const gateW3 = Promise.withResolvers()
  const startedW1 = Promise.withResolvers()
  const startedW2 = Promise.withResolvers()
  const startedW3 = Promise.withResolvers()
  let readFileCallsA = 0

  const restoreWrite = patchFsp('writeFile', original => async (path, data, ...rest) => {
    if (String(path).startsWith(`${notePathA}.`)) {
      if (data === 'note-v1') {
        startedW1.resolve()
        await gateW1.promise
      } else if (data === 'note-v2') {
        startedW2.resolve()
        await gateW2.promise
      } else if (data === 'note-v3') {
        startedW3.resolve()
        await gateW3.promise
      }
    }
    return original(path, data, ...rest)
  })
  const restoreRead = patchFsp('readFile', original => async (path, ...rest) => {
    if (String(path) === notePathA) readFileCallsA += 1
    return original(path, ...rest)
  })

  try {
    const w1 = rt.writeSegmentNote(sidA, 'note-v1')
    await startedW1.promise
    // r1 arrives while w1 is in flight and sidA is not yet cached.
    const r1 = rt.readSegmentNoteAsync(sidA)
    // Back-to-back w2 is queued BEFORE w1 completes.
    const w2 = rt.writeSegmentNote(sidA, 'note-v2')
    gateW1.resolve()
    assert.equal(await w1, true)
    await startedW2.promise
    // While w2 is paused (disk still has 'note-v1', cache is empty), r1 must NOT have
    // fallen through to readFile 'note-v1' and cache it.
    const r2 = rt.readSegmentNoteAsync(sidA)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(readFileCallsA, 0, 'readers must stay in drain loop while w2 is still queued')

    // Enqueue a third back-to-back write w3 before releasing w2.
    const w3 = rt.writeSegmentNote(sidA, 'note-v3')
    gateW2.resolve()
    assert.equal(await w2, true)
    await startedW3.promise
    gateW3.resolve()
    const [ok3, got1, got2] = await Promise.all([w3, r1, r2])
    assert.equal(ok3, true)
    assert.equal(got1, 'note-v3')
    assert.equal(got2, 'note-v3')
    assert.equal(readFileCallsA, 0, 'drained readers served directly from w3 cache without stale disk read')
  } finally {
    gateW1.resolve()
    gateW2.resolve()
    gateW3.resolve()
    restoreWrite()
    restoreRead()
  }

  const syncReadsA = []
  const restoreSyncA = patchFsSync(['readFileSync'], (_method, target) => {
    if (String(target) === notePathA) syncReadsA.push(target)
  })
  try {
    assert.equal(rt.readSegmentNote(sidA), 'note-v3')
    assert.deepEqual(syncReadsA, [], 'noteCache retains latest v3 with zero stale overwrite')
  } finally {
    restoreSyncA()
  }

  // Scenario B: readSegmentNoteAsync is ALREADY mid-readFile('note-v0') when back-to-back
  // wA ('note-vA') + wB (>4 MiB uncached 'big-vB') land; the stale v0 read must drain both
  // writes, re-read big-vB from disk, and NEVER populate noteCache with v0 or vA.
  const sidB = 'b2b-midread-seg'
  const notePathB = join(home, 'segment-notes', segmentNoteFile(sidB))
  mkdirSync(join(home, 'segment-notes'), { recursive: true })
  writeFileSync(notePathB, 'note-v0')
  const bigVB = `BIG-VB:${'q'.repeat(MAX_NOTE_CACHE_BYTES + 64)}`
  const gateRead1 = Promise.withResolvers()
  const read1Started = Promise.withResolvers()
  const gateWA = Promise.withResolvers()
  const startedWA = Promise.withResolvers()
  let readCountB = 0

  const restoreReadB = patchFsp('readFile', original => async (path, ...rest) => {
    if (String(path) === notePathB) {
      readCountB += 1
      if (readCountB === 1) {
        read1Started.resolve()
        await gateRead1.promise
        return 'note-v0'
      }
    }
    return original(path, ...rest)
  })
  const restoreWriteB = patchFsp('writeFile', original => async (path, data, ...rest) => {
    if (String(path).startsWith(`${notePathB}.`) && data === 'note-vA') {
      startedWA.resolve()
      await gateWA.promise
    }
    return original(path, data, ...rest)
  })
  try {
    const rMid = rt.readSegmentNoteAsync(sidB)
    await read1Started.promise
    const wA = rt.writeSegmentNote(sidB, 'note-vA')
    await startedWA.promise
    const wB = rt.writeSegmentNote(sidB, bigVB)
    // Release the stale v0 read while wA and wB are still in flight.
    gateRead1.resolve()
    await new Promise(resolve => setImmediate(resolve))
    gateWA.resolve()
    const [okA, okB, gotMid] = await Promise.all([wA, wB, rMid])
    assert.equal(okA, true)
    assert.equal(okB, true)
    assert.equal(gotMid, bigVB, 'in-flight reader drains back-to-back writes and returns latest >4 MiB note')
    assert.equal(rt.readSegmentNote(sidB), bigVB, 'stale v0/vA was never cached over uncached >4 MiB write')
  } finally {
    gateRead1.resolve()
    gateWA.resolve()
    restoreReadB()
    restoreWriteB()
  }

  // Scenario C: even when an older version is already cached, readSegmentNoteAsync waits
  // for a queued writeSegmentNote rather than returning the stale cached version.
  const sidC = 'b2b-cached-update-seg'
  const notePathC = join(home, 'segment-notes', segmentNoteFile(sidC))
  assert.equal(await rt.writeSegmentNote(sidC, 'cached-v1'), true)
  const gateWC = Promise.withResolvers()
  const startedWC = Promise.withResolvers()
  const restoreWriteC = patchFsp('writeFile', original => async (path, data, ...rest) => {
    if (String(path).startsWith(`${notePathC}.`) && data === 'cached-v2') {
      startedWC.resolve()
      await gateWC.promise
    }
    return original(path, data, ...rest)
  })
  try {
    const wC = rt.writeSegmentNote(sidC, 'cached-v2')
    await startedWC.promise
    const rC = rt.readSegmentNoteAsync(sidC)
    gateWC.resolve()
    const [okC, gotC] = await Promise.all([wC, rC])
    assert.equal(okC, true)
    assert.equal(gotC, 'cached-v2', 'async reader awaits queued update even when v1 was cached')
    assert.equal(rt.readSegmentNote(sidC), 'cached-v2')
  } finally {
    gateWC.resolve()
    restoreWriteC()
  }
})

test('W2-7: router/worker mode transitions, router global mask recovery, and async scopeCodeMode rejections invalidate sync fingerprint', async (t) => {
  const host = createPerfHost(t, { botCount: 2 })
  const { rt } = host
  await rt.load()
  await rt.onPluginsStoreSync?.()
  await rt.adoptLiveWork?.({ lazy: true })

  host.ensureAgent('b0')
  host.ensureAgent('b1')

  let enumAvailable = true
  const origGetAll = host.ctx.tools.getAll
  host.ctx.tools.getAll = (agent) => (enumAvailable ? origGetAll(agent) : undefined)
  host.ctx.tools.definitions = agent => host.ctx.tools.getAll(agent)

  const routerBots = new Set()
  rt.isRouterPrimarySession = id => routerBots.has(id)
  rt.workerToolAllowed = (id, name) => (!routerBots.has(id) || name === 'ask_user_question')

  let failAsyncCodeMode = false
  let scopeCalls = 0
  rt.codeModeFor = () => 'off'
  rt.scopeCodeMode = (agent) => {
    if (agent?.session?.id === 'b1') {
      scopeCalls += 1
      if (failAsyncCodeMode) {
        failAsyncCodeMode = false
        return Promise.reject(new Error('transient async scope failure'))
      }
    }
    return undefined
  }

  rt.syncScopedTools({ force: true })
  assert.equal(host.restrictedTools.get('b0').has('acme_ping'), false)

  // 1) Enabling router mode while enumeration is unavailable invalidates b0's fingerprint
  //    and marks routerGlobalMaskIncomplete so the next rt.save() retries once enumeration recovers.
  enumAvailable = false
  routerBots.add('b0')
  rt.botOf('b0').workMode = 'router'
  await rt.save()
  assert.equal(host.restrictedTools.get('b0').has('acme_ping'), false, 'cannot enumerate arbitrary global tools while enumeration is unavailable')

  enumAvailable = true
  rt.state.prefs.sidebarCollapsed = true
  await rt.save()
  assert.equal(host.restrictedTools.get('b0').has('acme_ping'), true, 'rt.save() retries router global tool masking once enumeration recovers')

  // Once router masking succeeds, subsequent unrelated rt.save() fast-paths cleanly.
  host.resetCounters()
  rt.state.prefs.sidebarCollapsed = false
  await rt.save()
  assert.deepEqual(host.getCounts(), { schemaReads: 0, registerCalls: 0, restrictCalls: 0 })

  // 2) Asynchronous scopeCodeMode rejection invalidates b1 so the next rt.save() retries b1.
  scopeCalls = 0
  failAsyncCodeMode = true
  rt.syncScopedTools({ force: true })
  assert.equal(scopeCalls, 1)
  await new Promise(resolve => setImmediate(resolve))
  rt.state.prefs.sidebarCollapsed = true
  await rt.save()
  assert.equal(scopeCalls, 2, 'async scopeCodeMode rejection invalidated b1 fingerprint so next rt.save() retried it')
})
