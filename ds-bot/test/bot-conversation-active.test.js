import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { build } from 'esbuild'
import * as cordis from '@deepseek-ai/cordis'
import { createSource } from '../src/client/team-core/roster.js'
import { BOT_ACTIVE_VIEW_TARGET, installBotConversationActive } from '../src/client/bot-conversation-active.js'

const { Context } = cordis

// Bundle real DSH `UiConversation` and `conversationPhase` from `dev/harness/node_modules`
// (keeping `@deepseek-ai/cordis` external so test `Context` shares the exact same runtime).
const dshBundle = await build({
  stdin: {
    contents: `
      export { UiConversation } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/conversation/assembly.ts'
      export { conversationPhase } from './dev/harness/node_modules/@deepseek-ai/dsh-client-ui-conversation/src/client/contract/snapshot.ts'
    `,
    resolveDir: fileURLToPath(new URL('..', import.meta.url)),
    loader: 'js',
  },
  bundle: true,
  format: 'cjs',
  platform: 'node',
  write: false,
  logLevel: 'silent',
  external: ['@deepseek-ai/cordis'],
  plugins: [{
    name: 'dsh-client-store-shim',
    setup(bundler) {
      bundler.onResolve({ filter: /^@deepseek-ai\/dsh-client-store$/ }, () => ({ path: 'store', namespace: 'dsh-store' }))
      bundler.onLoad({ filter: /.*/, namespace: 'dsh-store' }, () => ({
        contents: `
          export function notifySubscribers(listeners) {
            for (const fn of [...listeners]) fn()
          }
          export function createSnapshotStore(initial) {
            let value = initial
            const listeners = new Set()
            return {
              getSnapshot: () => value,
              subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
              set: (next) => {
                const resolved = typeof next === 'function' ? next(value) : next
                if (Object.is(resolved, value)) return
                value = resolved
                notifySubscribers(listeners)
              },
            }
          }
        `,
        loader: 'js',
      }))
    },
  }],
})
const dshModule = { exports: {} }
runInNewContext(dshBundle.outputFiles[0].text, {
  module: dshModule,
  exports: dshModule.exports,
  require: (id) => {
    if (id === '@deepseek-ai/cordis') return cordis
    throw new Error(`unexpected require: ${id}`)
  },
  queueMicrotask,
  console,
  setTimeout,
  clearTimeout,
})
const { UiConversation, conversationPhase } = dshModule.exports

const flushMicrotasks = () => new Promise(resolve => queueMicrotask(resolve))

// Mirrors DSH's `ConversationMainPanel.tsx:31-35` and `ConversationContent.tsx:69-144`
// to verify the exact `hero` / `inert` derivation against real `UiConversation` snapshots.
function dshComposerPosture({ sessionId, session, conversation, summaryBlank, workspaces }) {
  const shellPhase = session === undefined || conversation === undefined
    ? 'blank'
    : conversationPhase(session, conversation)
  const openState = session?.openState
  const settling = sessionId !== undefined && shellPhase === 'blank' && openState === 'loading' && summaryBlank !== true
  const hero = sessionId === undefined
    || (shellPhase === 'blank' && (openState === 'open' || summaryBlank === true))
  const phase = settling ? 'settling' : hero ? 'hero' : 'active'
  const sessionWorkspace = sessionId === undefined
    ? undefined
    : workspaces.items.find(ws => ws.sessionIds.includes(sessionId))
  const chipTitle = sessionId === undefined
    ? undefined
    : sessionWorkspace?.title ?? (workspaces.phase === 'ready' ? undefined : 'fallback')
  const inert = sessionId === undefined || (hero && chipTitle === undefined)
  return { shellPhase, settling, hero, phase, inert }
}

function makeFakeSessions(rootCtx) {
  const list = createSource({ ids: [], byId: {}, phase: 'ready' })
  const bindings = new Map()

  const addSession = (sessionId, {
    blank = true,
    openState = 'open',
    summaryBlank = blank,
    retain = true,
    cwd = '/tmp/custom-work-dir',
  } = {}) => {
    const sessionSource = createSource({
      sessionId,
      blank,
      awaitingFirstTurn: false,
      running: false,
      promptAttempted: false,
      openState,
      removed: false,
    })
    const eventSource = createSource({
      revision: 0,
      entries: [],
      hasMore: false,
      change: { kind: 'replace', entries: [] },
    })
    let binding
    if (retain) {
      const child = rootCtx.extend()
      binding = {
        sessionId,
        ctx: child,
        session: sessionSource,
        eventSource,
      }
      bindings.set(sessionId, binding)
    }
    list.set(prev => ({
      ...prev,
      ids: prev.ids.includes(sessionId) ? prev.ids : [...prev.ids, sessionId],
      byId: {
        ...prev.byId,
        [sessionId]: {
          id: sessionId,
          cwd,
          blank: summaryBlank,
          retainedBy: retain ? { mainView: 1 } : {},
        },
      },
    }))
    return { binding, sessionSource, eventSource }
  }

  const dropBinding = (sessionId) => {
    bindings.delete(sessionId)
    list.set(prev => ({
      ...prev,
      byId: prev.byId[sessionId]
        ? { ...prev.byId, [sessionId]: { ...prev.byId[sessionId], retainedBy: {} } }
        : prev.byId,
    }))
  }

  const sessions = {
    list,
    binding: id => bindings.get(id),
  }
  return { sessions, addSession, dropBinding, bindings }
}

function registerDummyChatView(uiConversation) {
  return uiConversation.views.register({
    target: 'chat',
    create: () => ({
      empty: { order: [] },
      replace: () => ({ order: [] }),
      apply: () => ({ order: [] }),
    }),
    isActive: () => false,
  })
}

test('blank Bot session with custom workDir (no DSH workspace) stays active and non-inert after /new-part', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const workspaces = { phase: 'ready', items: [{ workspaceId: 'ws-team', title: 'DS Bot', sessionIds: ['main-bot'] }] }
  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-1', sessionId: 'part-2', parts: ['bot-1'], name: 'CustomBot' }],
    rooms: [],
    byId: {
      'bot-1': { id: 'bot-1', sessionId: 'part-2', parts: ['bot-1'], name: 'CustomBot' },
      'part-2': { id: 'bot-1', sessionId: 'part-2', parts: ['bot-1'], name: 'CustomBot' },
    },
    roomsById: {},
    agentOf: {},
  })

  // Without the fix, a blank custom-workDir part is forced into inert workspace-picker mode.
  const { binding: part2 } = addSession('part-2', { blank: true, summaryBlank: true, openState: 'open' })
  const convBefore = uiConversation.binding(part2)
  convBefore.activate('chat')
  const before = dshComposerPosture({
    sessionId: 'part-2',
    session: part2.session.getSnapshot(),
    conversation: convBefore.snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(before.phase, 'hero')
  assert.equal(before.inert, true, 'baseline reproduces the DSH inert workspace-trigger lock')

  // Installing bot-conversation-active immediately transitions the blank Bot part to active / non-inert.
  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  await flushMicrotasks()

  const after = dshComposerPosture({
    sessionId: 'part-2',
    session: part2.session.getSnapshot(),
    conversation: convBefore.snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(convBefore.snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(after.shellPhase, 'active')
  assert.equal(after.hero, false)
  assert.equal(after.phase, 'active')
  assert.equal(after.inert, false)

  // Leaving Bot mode (disposing the conversation group) restores native DSH blank/hero behavior.
  dispose()
  await flushMicrotasks()

  const afterAgentMode = dshComposerPosture({
    sessionId: 'part-2',
    session: part2.session.getSnapshot(),
    conversation: convBefore.snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(convBefore.snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  assert.equal(afterAgentMode.phase, 'hero')
  assert.equal(afterAgentMode.inert, true)
})

test('activates newly retained blank Bot and group parts synchronously, while never touching Classic Agent sessions', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [{ id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a'], name: 'A' }],
    rooms: [{ id: 'room-1', sessionId: 'room-1-p2', name: 'Group' }],
    byId: {
      'bot-a': { id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a'], name: 'A' },
      'bot-a-p2': { id: 'bot-a', sessionId: 'bot-a-p2', parts: ['bot-a'], name: 'A' },
    },
    roomsById: {
      'room-1': { id: 'room-1', sessionId: 'room-1-p2', name: 'Group' },
      'room-1-p2': { id: 'room-1', sessionId: 'room-1-p2', name: 'Group' },
    },
    agentOf: { 'agent-blank': 'agent-1' },
  })
  const workspaces = { phase: 'ready', items: [] }

  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // 1. Blank Bot new part opened AFTER install activates synchronously on the retain tick.
  const { binding: botBinding } = addSession('bot-a-p2', { blank: true, summaryBlank: true, openState: 'cold' })
  const botPosture = dshComposerPosture({
    sessionId: 'bot-a-p2',
    session: botBinding.session.getSnapshot(),
    conversation: uiConversation.binding(botBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(botPosture.phase, 'active')
  assert.equal(botPosture.inert, false)

  // 2. Blank Group part is also kept active and non-inert.
  const { binding: roomBinding } = addSession('room-1-p2', { blank: true, summaryBlank: true, openState: 'open' })
  const roomPosture = dshComposerPosture({
    sessionId: 'room-1-p2',
    session: roomBinding.session.getSnapshot(),
    conversation: uiConversation.binding(roomBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(roomPosture.phase, 'active')
  assert.equal(roomPosture.inert, false)

  // 3. Classic Agent blank session without a workspace stays untouched as a workspace trigger.
  const { binding: agentBinding } = addSession('agent-blank', { blank: true, summaryBlank: true, openState: 'open' })
  const agentPosture = dshComposerPosture({
    sessionId: 'agent-blank',
    session: agentBinding.session.getSnapshot(),
    conversation: uiConversation.binding(agentBinding).snapshot.getSnapshot(),
    summaryBlank: true,
    workspaces,
  })
  assert.equal(agentPosture.phase, 'hero')
  assert.equal(agentPosture.inert, true)
})

test('cold-reload ordering: activates once roster hydrates, and preserves settling for non-blank loading sessions', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession, dropBinding } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({ ready: false, bots: [], rooms: [], byId: {}, roomsById: {}, agentOf: {} })
  const workspaces = { phase: 'ready', items: [] }

  // Session already mounted before roster hydrates.
  const { binding: blankPart } = addSession('bot-reload', { blank: true, summaryBlank: true, openState: 'open' })
  const { binding: historyPart, sessionSource: historySession } = addSession('bot-history', {
    blank: true,
    summaryBlank: false,
    openState: 'loading',
  })
  const { binding: stalePart, sessionSource: staleSession } = addSession('bot-stale', {
    blank: true,
    summaryBlank: false,
    openState: 'loading',
  })

  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // Roster arrives after mount.
  roster.set({
    ready: true,
    bots: [
      { id: 'bot-reload', sessionId: 'bot-reload', name: 'Reload' },
      { id: 'bot-history', sessionId: 'bot-history', name: 'History' },
      { id: 'bot-stale', sessionId: 'bot-stale', name: 'Stale' },
    ],
    rooms: [],
    byId: {
      'bot-reload': { id: 'bot-reload', sessionId: 'bot-reload', name: 'Reload' },
      'bot-history': { id: 'bot-history', sessionId: 'bot-history', name: 'History' },
      'bot-stale': { id: 'bot-stale', sessionId: 'bot-stale', name: 'Stale' },
    },
    roomsById: {},
    agentOf: {},
  })
  await flushMicrotasks()

  // Blank session is active immediately.
  assert.equal(
    dshComposerPosture({
      sessionId: 'bot-reload',
      session: blankPart.session.getSnapshot(),
      conversation: uiConversation.binding(blankPart).snapshot.getSnapshot(),
      summaryBlank: true,
      workspaces,
    }).inert,
    false,
  )

  // Non-blank loading session keeps DSH's `settling` phase while loading.
  const loadingPosture = dshComposerPosture({
    sessionId: 'bot-history',
    session: historyPart.session.getSnapshot(),
    conversation: uiConversation.binding(historyPart).snapshot.getSnapshot(),
    summaryBlank: false,
    workspaces,
  })
  assert.equal(loadingPosture.phase, 'settling')

  // Once history finishes loading as non-blank, it stays naturally active without our target.
  historySession.set(prev => ({ ...prev, openState: 'open', blank: false }))
  assert.equal(uiConversation.binding(historyPart).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)

  // A session whose stale summary said `blank: false` but opened as truly blank is caught on settle.
  staleSession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(stalePart).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(
    dshComposerPosture({
      sessionId: 'bot-stale',
      session: stalePart.session.getSnapshot(),
      conversation: uiConversation.binding(stalePart).snapshot.getSnapshot(),
      summaryBlank: false,
      workspaces,
    }).inert,
    false,
  )

  // Releasing and re-retaining a session with a new binding activates the new binding cleanly.
  dropBinding('bot-reload')
  const { binding: retainedAgain } = addSession('bot-reload', { blank: true, summaryBlank: true, openState: 'open' })
  assert.notEqual(retainedAgain, blankPart)
  assert.equal(uiConversation.binding(retainedAgain).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
})

test('cold retain race preserves settling for non-blank sessions, catches cold->loading->open blanks, and rebinds coalesced binding replacements', async (t) => {
  const ctx = new Context()
  t.after(() => ctx.fiber.dispose())
  const { sessions, addSession, bindings } = makeFakeSessions(ctx)
  const uiConversation = new UiConversation(ctx, sessions)
  const disposeChat = registerDummyChatView(uiConversation)
  t.after(() => disposeChat())

  const roster = createSource({
    ready: true,
    bots: [
      { id: 'bot-cold-history', sessionId: 'bot-cold-history', name: 'ColdHistory' },
      { id: 'bot-cold-stale', sessionId: 'bot-cold-stale', name: 'ColdStale' },
      { id: 'bot-coalesced', sessionId: 'bot-coalesced', name: 'Coalesced' },
    ],
    rooms: [],
    byId: {
      'bot-cold-history': { id: 'bot-cold-history', sessionId: 'bot-cold-history', name: 'ColdHistory' },
      'bot-cold-stale': { id: 'bot-cold-stale', sessionId: 'bot-cold-stale', name: 'ColdStale' },
      'bot-coalesced': { id: 'bot-coalesced', sessionId: 'bot-coalesced', name: 'Coalesced' },
    },
    roomsById: {},
    agentOf: {},
  })
  const workspaces = { phase: 'ready', items: [] }

  const dispose = installBotConversationActive({ uiConversation, sessions, roster })
  t.after(() => dispose())

  // 1. Real DSH retain ordering: retainScope notifies sessions.list while session is still
  // `openState: 'cold'` and `blank: true` before `open()` moves it to `'loading'`.
  const { binding: coldHist, sessionSource: coldHistSession } = addSession('bot-cold-history', {
    blank: true,
    summaryBlank: false,
    openState: 'cold',
  })
  assert.equal(uiConversation.binding(coldHist).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  coldHistSession.set(prev => ({ ...prev, openState: 'loading', blank: true }))
  const settlingPosture = dshComposerPosture({
    sessionId: 'bot-cold-history',
    session: coldHist.session.getSnapshot(),
    conversation: uiConversation.binding(coldHist).snapshot.getSnapshot(),
    summaryBlank: false,
    workspaces,
  })
  assert.equal(settlingPosture.phase, 'settling', 'non-blank history session keeps DSH settling phase')
  coldHistSession.set(prev => ({ ...prev, openState: 'open', blank: false }))
  assert.equal(uiConversation.binding(coldHist).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)

  // 2. Stale-summary blank session observed in `cold` with `blank: false` watches across
  // `cold -> loading -> open` and activates once settled blank.
  const { binding: coldStale, sessionSource: coldStaleSession } = addSession('bot-cold-stale', {
    blank: false,
    summaryBlank: false,
    openState: 'cold',
  })
  assert.equal(uiConversation.binding(coldStale).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  coldStaleSession.set(prev => ({ ...prev, openState: 'loading', blank: true }))
  assert.equal(uiConversation.binding(coldStale).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), false)
  coldStaleSession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(coldStale).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
  assert.equal(
    dshComposerPosture({
      sessionId: 'bot-cold-stale',
      session: coldStale.session.getSnapshot(),
      conversation: uiConversation.binding(coldStale).snapshot.getSnapshot(),
      summaryBlank: false,
      workspaces,
    }).inert,
    false,
  )

  // 3. Coalesced binding replacement for the same sessionId unsubscribes the old binding
  // and subscribes the replacement binding without an intervening `undefined` sync tick.
  let oldListenerCount = 0
  const oldSessionBase = createSource({
    sessionId: 'bot-coalesced',
    blank: false,
    awaitingFirstTurn: false,
    running: false,
    promptAttempted: false,
    openState: 'loading',
    removed: false,
  })
  const oldSession = {
    getSnapshot: () => oldSessionBase.getSnapshot(),
    set: next => oldSessionBase.set(next),
    subscribe: (fn) => {
      oldListenerCount += 1
      const off = oldSessionBase.subscribe(fn)
      return () => {
        oldListenerCount -= 1
        off()
      }
    },
  }
  const oldBinding = {
    sessionId: 'bot-coalesced',
    ctx: ctx.extend(),
    session: oldSession,
    eventSource: createSource({ revision: 0, entries: [], hasMore: false, change: { kind: 'replace', entries: [] } }),
  }
  bindings.set('bot-coalesced', oldBinding)
  sessions.list.set(prev => ({
    ...prev,
    ids: [...prev.ids, 'bot-coalesced'],
    byId: {
      ...prev.byId,
      'bot-coalesced': { id: 'bot-coalesced', cwd: '/tmp/custom', blank: false, retainedBy: { mainView: 1 } },
    },
  }))
  assert.equal(oldListenerCount, 1, 'old loading binding is subscribed')

  // Replace directly with a new binding for the same sessionId in one list tick (no undefined gap).
  const { binding: newBinding, sessionSource: newSession } = addSession('bot-coalesced', {
    blank: false,
    summaryBlank: false,
    openState: 'loading',
  })
  assert.notEqual(newBinding, oldBinding)
  assert.equal(oldListenerCount, 0, 'superseded binding subscription was cleaned up')

  // Settling the replacement binding as blank activates the new binding cleanly.
  newSession.set(prev => ({ ...prev, openState: 'open', blank: true }))
  assert.equal(uiConversation.binding(newBinding).snapshot.getSnapshot().activeTargets.has(BOT_ACTIVE_VIEW_TARGET), true)
})

test('degrades cleanly to a no-op when uiConversation.views is unavailable', () => {
  const dispose = installBotConversationActive({
    uiConversation: {},
    sessions: { list: createSource({ byId: {} }), binding: () => undefined },
    roster: createSource({ ready: true, bots: [], rooms: [], byId: {}, roomsById: {} }),
  })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
})
