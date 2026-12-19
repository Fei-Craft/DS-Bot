import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import { install as installChannel } from '../src/host/channel.js'
import { install as installLiveVersions, LIVE_DOMAINS, REMOTE_EXCLUDED_LIVE_DOMAINS } from '../src/host/live-versions.js'
import { createTeamPull, createTeamStore, indexRoster, LIVE_ROSTER_FIELDS, mergeLiveRosterDelta } from '../src/client/team-core/index.js'

const PLUGIN = dirname(dirname(fileURLToPath(import.meta.url)))
const { outputFiles: sidebarBundle } = await build({
  stdin: { contents: "export { TeamSidebar } from './src/client/sidebar.js'", resolveDir: PLUGIN },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})
const sidebarReact = {
  createContext: (initial) => { const ctx = { value: initial }; ctx.Provider = ({ value, children }) => { ctx.value = value; return children }; return ctx },
  useContext: ctx => ctx.value,
  useCallback: fn => fn,
  useSyncExternalStore: (_subscribe, getSnapshot) => getSnapshot(),
  createElement: (type, props, ...children) => ({ type, props: { ...props, children } }),
  Fragment: Symbol('Fragment'),
  useEffect() {},
  useLayoutEffect() {},
  useState: initial => [initial, () => {}],
  useMemo: make => make(),
  useRef: current => ({ current }),
  useId: () => 'id',
}
const sidebarMod = { exports: {} }
runInNewContext(sidebarBundle[0].text, {
  module: sidebarMod,
  exports: sidebarMod.exports,
  window: { innerWidth: 1280, addEventListener() {}, removeEventListener() {} },
  setTimeout: () => 0,
  clearTimeout() {},
  document: { body: {}, documentElement: { hasAttribute: () => false }, querySelector: () => null, addEventListener() {}, removeEventListener() {} },
  require: name => (name === 'react' ? sidebarReact : name === 'react-dom' ? { createPortal: child => child } : {}),
})
const { TeamSidebar } = sidebarMod.exports

function makeChannelHarness({ readOnly = undefined, speech = false, telemetryPrompt = false } = {}) {
  const counts = Object.create(null)
  const bumpCount = (name) => { counts[name] = (counts[name] ?? 0) + 1 }
  const resetCounts = () => { for (const k of Object.keys(counts)) counts[k] = 0 }

  let roValue = readOnly
  let speechController = speech ? {} : undefined
  let shouldPrompt = telemetryPrompt
  let workState = { 'bot-a': { sessionId: 'bot-a', since: 100 } }
  let activityState = { 'bot-a': 'working' }
  let approvalsState = [{ id: 'ap-1', botId: 'bot-a', tool: 'bash', alwaysAllow: true, answerable: true, at: 10 }]
  let botTailState = { 'bot-a': { lastAt: 1000, preview: 'Hello world', latestTurn: 1 } }
  let catalogState = [
    { ref: 'deepseek/v4', label: 'DeepSeek V4', needsKey: false },
    { ref: 'openai/gpt-5', label: 'GPT-5', needsKey: true },
  ]
  let defaultModelState = 'deepseek/v4'

  const savedListeners = new Set()
  const approvalListeners = new Set()
  const holdListeners = new Set()
  const inboxListeners = new Set()
  const disposers = []

  const state = {
    revision: 1,
    workspaceId: 'ws-1',
    mainBotIds: ['bot-a'],
    bots: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a', name: 'Chief', role: 'Lead', createdAt: 1 },
    },
    rooms: {},
    agents: {},
    sections: [],
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    views: {},
    resolvedViews: {},
    closedCards: {},
    secretRequests: {},
    connectorRequests: {},
    mailRequests: {},
    prefs: { theme: 'deepseek' },
    lastSeenVersion: '0.4.14',
  }

  let routeHandler
  const ctx = {
    get: (name) => (name === 'speechController' ? speechController : undefined),
    on: () => () => {},
    effect: (fn) => { const d = fn(); if (typeof d === 'function') disposers.push(d) },
    connection: {
      fetch: {
        register: (route) => {
          if (route.path === '/api/bot') routeHandler = route.fetch
          return () => {}
        },
      },
    },
  }

  const rt = {
    ctx,
    state,
    home: '/tmp/ds-bot-live-delta-test',
    dshHome: '/tmp/ds-bot-live-delta-dsh',
    teamTools: [],
    refresh: async () => {},
    bootstrap: async () => {},
    prepareStateCatalog: async () => {},
    loadSecrets: async () => {},
    load: async () => {},
    save: async () => {
      state.revision += 1
      for (const fn of savedListeners) fn()
    },
    onSaved: (fn) => { savedListeners.add(fn); return () => savedListeners.delete(fn) },
    onAdopted: () => () => {},
    onApproval: (fn) => { approvalListeners.add(fn); return () => approvalListeners.delete(fn) },
    onInboxChanged: (fn) => { inboxListeners.add(fn); return () => inboxListeners.delete(fn) },
    browserChannel: {
      holdSnapshot: () => { bumpCount('browserHolds'); return { 'bot-a': { by: 'bot', reason: 'login' } } },
      subscribeHolds: (fn) => { holdListeners.add(fn); return () => holdListeners.delete(fn) },
    },
    readOnly: () => roValue,
    cachedCatalog: () => catalogState,
    cachedDefault: () => defaultModelState,
    defaultRef: () => defaultModelState,
    permissionCatalog: () => null,
    chatOf: id => state.bots[id]?.sessionId ?? id,
    chatTail: (id) => { bumpCount('botTails'); return botTailState[id] },
    latestTurnOf: (id) => botTailState[id]?.latestTurn,
    sessionOfRoom: room => room.id,
    archivesView: () => [],
    capabilityLibraryView: () => [],
    secretStoreStatus: () => { bumpCount('secretStore'); return { mode: 'plaintext', locked: false, source: null } },
    secretsView: () => { bumpCount('secrets'); return [{ name: 'API_KEY', scope: 'all' }] },
    activityView: () => { bumpCount('activity'); return activityState },
    workView: () => { bumpCount('work'); return workState },
    agentWorkView: () => ({}),
    roomWorkView: () => ({}),
    roomDelegationsView: () => ({}),
    approvalsView: () => { bumpCount('approvals'); return approvalsState },
    waitingView: () => ({}),
    pausedWorksView: () => [],
    turnsView: () => ({}),
    steeredView: () => ({}),
    canBackgroundView: () => ({}),
    memoryNews: () => { bumpCount('memoryNews'); return {} },
    memoryReviews: () => { bumpCount('memoryReviews'); return 0 },
    learningView: () => { bumpCount('learning'); return {} },
    learningSettledView: () => { bumpCount('learningSettled'); return {} },
    connectorsView: () => { bumpCount('connectors'); return [{ id: 'github', connected: true }] },
    capabilityStatusesView: () => { bumpCount('capabilityStatuses'); return {} },
    phoneView: () => { bumpCount('phone'); return { on: false, devices: [] } },
    cloudAuthView: () => { bumpCount('cloudAuth'); return { signedIn: false, user: null } },
    apiView: () => { bumpCount('api'); return { enabled: false, tokens: [] } },
    imStatusView: () => { bumpCount('imStatus'); return {} },
    imViaView: () => { bumpCount('imVia'); return {} },
    apiViaView: () => { bumpCount('apiVia'); return {} },
    computerLive: () => { bumpCount('computerLive'); return {} },
    inboxView: () => { bumpCount('inbox'); return { count: 1, items: [{ id: 'approval:ap-1', kind: 'approval', group: 'decide', ref: 'ap-1', botId: 'bot-a' }] } },
    pluginsSummary: () => { bumpCount('plugins'); return { installed: 2, active: 2 } },
    userQuestionsView: () => { bumpCount('userQuestions'); return [{ id: 'q-1', sessionId: 'bot-a' }] },
    sessionQueuesView: () => { bumpCount('sessionQueues'); return { 'bot-a': [{ text: 'queued' }] } },
    telemetry: { shouldPromptNotice: () => shouldPrompt },
    currentReleaseVersion: () => '0.4.14',
    releaseNotesView: () => { bumpCount('releaseNotes'); return { current: '0.4.14', lastSeenVersion: '0.4.14', pending: [] } },
    sideAppOpensView: () => { bumpCount('sideAppOpens'); return { 'bot-a': { openId: 'o1' } } },
    corruptSessionsView: () => { bumpCount('corruptSessions'); return { 'bad-1': { status: 'repairable' } } },
    slimAvatars: out => out,
    browserEnabled: true,
    memoryEnabled: true,
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    phoneServe: () => {},
  }

  installLiveVersions(rt)
  installChannel(rt)

  const callState = async (payload = {}, { remote = false } = {}) => {
    if (remote) return rt.channelCall('state', payload, undefined, true)
    const req = new Request('http://localhost/api/bot', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ endpoint: 'state', payload }),
    })
    const res = await routeHandler(req)
    return res.json()
  }

  return {
    rt,
    state,
    counts,
    resetCounts,
    callState,
    setReadOnly: v => { roValue = v },
    setSpeech: v => { speechController = v ? {} : undefined },
    setTelemetryPrompt: v => { shouldPrompt = v },
    setWork: (next) => { workState = next; rt.bumpLive('work') },
    setBotTail: (botId, tail) => { botTailState[botId] = tail; rt.bumpLive('botTails') },
    setApprovals: (next) => { approvalsState = next; for (const fn of approvalListeners) fn() },
    setCatalog: (nextCatalog, nextDefault = defaultModelState) => { catalogState = nextCatalog; defaultModelState = nextDefault },
    dispose: () => { for (const d of disposers) d() },
  }
}

test('unchanged state polls run zero subview rebuilds and zero JSON.stringify calls inside liveAnswer', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  // Initial delta-capable poll seeds liveVersions.
  const first = await harness.callState({ since: -1, models: '', liveVersions: {} })
  assert.equal(first.ok, true)
  assert.equal(first.value.liveDelta, true)
  assert.equal(Object.keys(first.value.liveVersions).length, LIVE_DOMAINS.length)
  for (const [domain, token] of Object.entries(first.value.liveVersions)) {
    assert.ok(token.startsWith(`${harness.rt.liveVersions.run}:`), `token for ${domain} must be prefixed with liveRun`)
  }

  harness.resetCounts()
  let stringifyCalls = 0
  const origStringify = JSON.stringify
  JSON.stringify = (...args) => {
    stringifyCalls += 1
    return origStringify(...args)
  }
  try {
    // Call channelCall directly so test Request/Response serialization is not counted.
    for (let i = 0; i < 50; i += 1) {
      const res = await harness.rt.channelCall('state', {
        since: first.value.revision,
        models: first.value.modelsKey,
        live: first.value.liveKey,
        liveVersions: first.value.liveVersions,
      })
      assert.equal(res.ok, true)
      assert.equal(res.value.unchanged, true)
      assert.equal(res.value.liveKey, first.value.liveKey)
      assert.equal(res.value.liveDelta, undefined)
    }
  } finally {
    JSON.stringify = origStringify
  }

  assert.equal(stringifyCalls, 0, 'unchanged state polls must run zero JSON.stringify calls')
  for (const [domain, count] of Object.entries(harness.counts)) {
    if (domain === 'memoryReviews') continue // O(1) integer probe
    assert.equal(count, 0, `unchanged state poll must not rebuild ${domain} (called ${count} times)`)
  }
})

test('single volatile change transmits only changed domain keys and shrinks serialized payload bytes', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} })
  const clientVersions = { ...initial.value.liveVersions }

  // Baseline: legacy full 29-field response on a single work change.
  harness.setWork({ 'bot-a': { sessionId: 'bot-a', since: 200, tool: 'read' } })
  const legacyFull = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    live: initial.value.liveKey,
  })
  const fullBytes = Buffer.byteLength(JSON.stringify(legacyFull.value))

  // Delta client poll after the same work change:
  harness.resetCounts()
  const deltaRes = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    live: initial.value.liveKey,
    liveVersions: clientVersions,
  })
  assert.equal(deltaRes.ok, true)
  assert.equal(deltaRes.value.unchanged, true)
  assert.equal(deltaRes.value.liveDelta, true)
  assert.deepEqual(Object.keys(deltaRes.value.liveVersions), ['work'])
  assert.ok('work' in deltaRes.value)
  assert.equal('secrets' in deltaRes.value, false)
  assert.equal('connectors' in deltaRes.value, false)
  assert.equal('plugins' in deltaRes.value, false)
  assert.equal('botTails' in deltaRes.value, false)
  assert.equal('releaseNotes' in deltaRes.value, false)
  assert.equal(harness.counts.secrets ?? 0, 0)
  assert.equal(harness.counts.connectors ?? 0, 0)
  assert.equal(harness.counts.plugins ?? 0, 0)

  const deltaBytes = Buffer.byteLength(JSON.stringify(deltaRes.value))
  assert.ok(deltaBytes < fullBytes * 0.5, `expected delta payload (${deltaBytes}B) to be <50% of full payload (${fullBytes}B)`)

  // Single botTails change returns only botTails:
  Object.assign(clientVersions, deltaRes.value.liveVersions)
  harness.resetCounts()
  harness.setBotTail('bot-a', { lastAt: 2000, preview: 'Updated reply', latestTurn: 2 })
  const tailDelta = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    live: deltaRes.value.liveKey,
    liveVersions: clientVersions,
  })
  assert.equal(tailDelta.value.liveDelta, true)
  assert.deepEqual(Object.keys(tailDelta.value.liveVersions), ['botTails'])
  assert.deepEqual(tailDelta.value.botTails, { 'bot-a': { lastAt: 2000, preview: 'Updated reply', latestTurn: 2 } })
  assert.equal(harness.counts.work ?? 0, 0)
  assert.equal(harness.counts.secrets ?? 0, 0)
})

test('remote redaction excludes local domains and strips alwaysAllow on delta payloads', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} }, undefined, true)
  assert.equal(initial.ok, true)
  for (const excluded of REMOTE_EXCLUDED_LIVE_DOMAINS) {
    assert.equal(excluded in initial.value, false, `initial remote state must exclude ${excluded}`)
    assert.equal(excluded in initial.value.liveVersions, false, `initial remote liveVersions must exclude ${excluded}`)
  }
  assert.equal('alwaysAllow' in initial.value.work.approvals[0], false)

  // Bump both a local-only domain and work approvals with alwaysAllow: true.
  harness.rt.bumpLive('api', 'telemetryPrompt', 'releaseNotes', 'userQuestions', 'sessionQueues', 'sideAppOpens', 'corruptSessions')
  harness.setApprovals([{ id: 'ap-2', botId: 'bot-a', tool: 'write', alwaysAllow: true, answerable: true, at: 20 }])

  const delta = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    liveVersions: initial.value.liveVersions,
  }, undefined, true)
  assert.equal(delta.ok, true)
  assert.equal(delta.value.liveDelta, true)
  for (const excluded of REMOTE_EXCLUDED_LIVE_DOMAINS) {
    assert.equal(excluded in delta.value, false, `remote delta must exclude ${excluded}`)
    assert.equal(excluded in delta.value.liveVersions, false, `remote delta liveVersions must exclude ${excluded}`)
  }
  assert.equal(delta.value.work.approvals[0].id, 'ap-2')
  assert.equal('alwaysAllow' in delta.value.work.approvals[0], false, 'remote delta must strip alwaysAllow')
})

test('readOnly lock transitions and speech flag toggles update immediately without stale cache', async (t) => {
  const harness = makeChannelHarness({ readOnly: undefined, speech: false, telemetryPrompt: false })
  t.after(harness.dispose)

  const initial = await harness.rt.channelCall('state', { since: -1, models: '', liveVersions: {} })
  const versions = { ...initial.value.liveVersions }
  assert.equal(initial.value.readOnly, null)
  assert.equal(initial.value.speech, false)
  assert.equal(initial.value.telemetryPrompt, false)

  harness.setReadOnly('Another host holds the lock')
  harness.setSpeech(true)
  harness.setTelemetryPrompt(true)

  const delta = await harness.rt.channelCall('state', {
    since: initial.value.revision,
    models: initial.value.modelsKey,
    liveVersions: versions,
  })
  assert.equal(delta.value.liveDelta, true)
  assert.equal(delta.value.readOnly, 'Another host holds the lock')
  assert.equal(delta.value.speech, true)
  assert.equal(delta.value.telemetryPrompt, true)
})

test('revision change with matching modelsKey omits models while client pull preserves roster.models', async (t) => {
  const harness = makeChannelHarness()
  t.after(harness.dispose)

  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {}, removeItem: () => {} } })
  const responses = []
  const { pull } = createTeamPull({
    call: async (_endpoint, payload) => {
      const res = await harness.rt.channelCall('state', payload)
      responses.push(res.value)
      return res.value
    },
    store,
  })

  // Initial pull includes full models catalog.
  assert.equal(await pull(), true)
  assert.equal(Array.isArray(responses[0].models), true)
  assert.equal(store.roster.getSnapshot().models.length, 2)
  assert.equal(store.roster.getSnapshot().models[0].ref, 'deepseek/v4')

  // Revision bump with unchanged modelsKey omits `models` from wire payload, but client preserves it.
  await harness.rt.save()
  assert.equal(await pull(), true)
  assert.equal('models' in responses[1], false, 'revision-only state response must omit unchanged models')
  assert.equal(store.roster.getSnapshot().revision, 2)
  assert.equal(store.roster.getSnapshot().models.length, 2)
  assert.equal(store.roster.getSnapshot().models[0].ref, 'deepseek/v4')

  // When modelsKey actually changes, host sends updated models and client updates them.
  harness.setCatalog([{ ref: 'deepseek/v5', label: 'DeepSeek V5', needsKey: false }], 'deepseek/v5')
  assert.equal(await pull(), true)
  assert.equal(Array.isArray(responses[2].models), true)
  assert.equal(store.roster.getSnapshot().models.length, 1)
  assert.equal(store.roster.getSnapshot().models[0].ref, 'deepseek/v5')
})

test('client pull merges liveDelta without scanning or deep-diffing unchanged LIVE_ROSTER_FIELDS', async () => {
  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {} } })
  const sentPayloads = []
  const replies = [
    {
      revision: 1,
      modelsKey: 'm1',
      liveKey: 'run-1:1',
      liveDelta: true,
      liveVersions: { botTails: 'run-1:1', secrets: 'run-1:1', connectors: 'run-1:1', work: 'run-1:1' },
      bots: [{ id: 'bot-a', sessionId: 'bot-a', parts: ['bot-a'] }],
      rooms: [],
      agents: [],
      sections: [],
      models: [{ ref: 'deepseek/v4' }],
      secrets: [{ name: 'TOKEN' }],
      connectors: [{ id: 'gh' }],
      botTails: { 'bot-a': { lastAt: 10, preview: 'Initial' } },
      work: { bots: {}, approvals: [] },
    },
    {
      revision: 1,
      unchanged: true,
      liveKey: 'run-1:2',
      liveDelta: true,
      liveVersions: { botTails: 'run-1:2' },
      botTails: { 'bot-a': { lastAt: 20, preview: 'Delta update' } },
    },
  ]

  const { pull } = createTeamPull({
    call: async (_endpoint, payload) => {
      sentPayloads.push(payload)
      return replies.shift()
    },
    store,
  })

  assert.equal(await pull(), true)
  assert.deepEqual(sentPayloads[0].liveVersions, {})

  // Install a getter trap on an unchanged LIVE_ROSTER_FIELDS entry to prove
  // mergeLiveRosterDelta never reads or deep-diffs omitted fields!
  const current = store.roster.getSnapshot()
  let secretsAccessed = false
  const trapped = { ...current }
  Object.defineProperty(trapped, 'secrets', {
    enumerable: true,
    configurable: true,
    get() {
      secretsAccessed = true
      return current.secrets
    },
  })
  const merged = mergeLiveRosterDelta({ botTails: { 'bot-a': { lastAt: 20, preview: 'Delta update' } } }, trapped)
  assert.equal(secretsAccessed, false, 'mergeLiveRosterDelta must not read omitted LIVE_ROSTER_FIELDS')
  assert.deepEqual(merged, { botTails: { 'bot-a': { lastAt: 20, preview: 'Delta update' } } })

  // Second pull sends applied liveVersions and updates only botTails.
  const prevSecrets = store.roster.getSnapshot().secrets
  const prevConnectors = store.roster.getSnapshot().connectors
  assert.equal(await pull(), true)
  assert.deepEqual(sentPayloads[1].liveVersions, { botTails: 'run-1:1', secrets: 'run-1:1', connectors: 'run-1:1', work: 'run-1:1' })
  assert.deepEqual(store.roster.getSnapshot().botTails, { 'bot-a': { lastAt: 20, preview: 'Delta update' } })
  assert.equal(store.roster.getSnapshot().secrets, prevSecrets, 'unchanged secrets reference must stay intact')
  assert.equal(store.roster.getSnapshot().connectors, prevConnectors, 'unchanged connectors reference must stay intact')
  assert.ok(LIVE_ROSTER_FIELDS.length >= 23)
})

test('TeamSidebar narrows useRoster selectors and skips re-renders on unrelated live roster fields', () => {
  const store = createTeamStore({ storage: { getItem: () => null, setItem: () => {} } })
  store.roster.set(indexRoster({
    revision: 1,
    mainBotId: 'bot-a',
    mainBotIds: ['bot-a'],
    bots: [{ id: 'bot-a', sessionId: 'bot-a', name: 'Chief', parts: ['bot-a'] }],
    rooms: [],
    agents: [],
    sections: [],
    secrets: [{ name: 'A' }],
    connectors: [],
    plugins: { installed: 1 },
    botTails: { 'bot-a': { lastAt: 10, preview: 'hi' } },
  }))

  // Capture every selector passed to useRoster during TeamSidebar render.
  const selectors = []
  const useRoster = (selector) => {
    selectors.push(selector)
    return selector(store.roster.getSnapshot())
  }
  const useUi = selector => selector(store.ui.getSnapshot())
  const useSessions = selector => selector({ ids: [], byId: {} })
  const useRegistry = selector => selector({})
  const useUpdate = selector => selector({ available: false, phase: 'idle' })

  const tree = TeamSidebar({
    wide: true,
    hideTitleToggle: true,
    useRoster,
    useUi,
    useSessions,
    useRegistry,
    useUpdate,
    useActivity: selector => selector({}),
    useWork: selector => selector({ bots: {}, approvals: [] }),
    useMemoryNews: selector => selector({}),
    useLive: selector => selector({}),
    useFrame: selector => selector({ viewport: 1280, sidebarWidth: 260, collapsedWidth: 0 }),
    useSidebarPref: selector => selector('open'),
    actions: {},
  })
  assert.ok(tree !== null && typeof tree === 'object')
  assert.ok(selectors.length > 0, 'TeamSidebar must call useRoster')

  const before = store.roster.getSnapshot()
  const beforeValues = selectors.map(fn => fn(before))

  // Mutating unrelated live fields must leave every single TeamSidebar selector output identical (Object.is).
  const afterUnrelated = {
    ...before,
    secrets: [{ name: 'A' }, { name: 'B' }],
    connectors: [{ id: 'github' }],
    plugins: { installed: 3 },
    imStatus: { tg: { state: 'ok' } },
    speech: true,
    releaseNotes: { current: '0.4.15', pending: ['0.4.15'] },
    corruptSessions: { x: { status: 'repairable' } },
  }
  const afterUnrelatedValues = selectors.map(fn => fn(afterUnrelated))
  for (let i = 0; i < selectors.length; i += 1) {
    assert.equal(Object.is(beforeValues[i], afterUnrelatedValues[i]), true, `selector #${i} must not change on unrelated live fields`)
  }

  // Mutating a sidebar-relevant field (`botTails`) must trigger at least one selector change.
  const afterRelevant = { ...before, botTails: { 'bot-a': { lastAt: 20, preview: 'new' } } }
  const relevantChanged = selectors.some((fn, i) => !Object.is(beforeValues[i], fn(afterRelevant)))
  assert.equal(relevantChanged, true, 'sidebar-relevant botTails change must trigger a selector update')
})

test('regression guard: channel.js liveAnswer() must not revert to full-object JSON.stringify polling', () => {
  const src = readFileSync(new URL('../src/host/channel.js', import.meta.url), 'utf8')
  const start = src.indexOf('const liveAnswer =')
  assert.ok(start !== -1, 'liveAnswer definition must exist in channel.js')
  const slice = src.slice(start, start + 1200)
  assert.equal(slice.includes('JSON.stringify'), false, 'liveAnswer() must not call JSON.stringify on state polls')
})
