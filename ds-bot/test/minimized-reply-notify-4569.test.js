import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { runInNewContext } from 'node:vm'
import { buildSync } from 'esbuild'
import { watchBotCompletions } from '../src/client/bot-completions.js'
import { selectTrayBots } from '../src/client/tray-status.js'
import { badgeOf, notificationRows } from '../src/client/notify.js'
import {
  createFeedController,
  createSessionStore,
  createTeamStore,
  indexRoster,
} from '../src/client/team-core/index.js'

function makeStorage() {
  const map = new Map()
  return {
    getItem: k => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: k => map.delete(k),
  }
}

function withDocument(doc, fn) {
  const prevDesc = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', { value: doc, configurable: true, writable: true })
  try {
    return fn()
  } finally {
    if (prevDesc) Object.defineProperty(globalThis, 'document', prevDesc)
    else delete globalThis.document
  }
}

function setup({ shownId = 'b1', rooms = [], isCovered } = {}) {
  const store = createTeamStore({ storage: makeStorage() })
  store.roster.set(indexRoster({
    revision: 1,
    bots: [{ id: 'b1', name: 'Alpha', sessionId: 'b1', parts: ['b1'] }],
    rooms,
  }))
  const sessionStore = createSessionStore({ store, isCovered })
  let emit
  const feed = createFeedController({
    store,
    sessionStore,
    isCovered,
    openFeed: (cb) => { emit = cb; return () => {} },
  })
  const stop = feed.start()
  if (shownId) sessionStore.show(shownId)
  return { store, sessionStore, emit, stop }
}

const unwatched = [
  ['document.hidden=true', { hidden: true, visibilityState: 'hidden', hasFocus: () => false }],
  ['document.hidden=true only', { hidden: true, visibilityState: 'visible', hasFocus: () => true }],
  ['visibilityState=hidden only', { hidden: false, visibilityState: 'hidden', hasFocus: () => true }],
  ['unfocused visible window', { hidden: false, visibilityState: 'visible', hasFocus: () => false }],
]

const watcherCode = buildSync({
  entryPoints: [fileURLToPath(new URL('../src/client/notification-watcher.js', import.meta.url))],
  bundle: true, write: false, platform: 'browser', format: 'cjs', external: ['react'],
}).outputFiles[0].text

// Keep hook refs between the initial snapshot and the incoming reply.
function mountWatcher(document, shell, actions) {
  const refs = []
  let cursor = 0
  const react = {
    useRef: current => (refs[cursor++] ??= { current }),
    useState: initial => [initial(), () => {}],
    useEffect: effect => effect(),
  }
  const mod = { exports: {} }
  runInNewContext(watcherCode, { module: mod, exports: mod.exports, require: () => react, window: { dsBotApp: shell }, document })
  const list = { byId: { b1: { id: 'b1', retainedBy: { mainView: 1 } } } }
  const roster = { bots: [{ id: 'b1', name: 'Alpha' }] }
  return (completionUnread) => {
    cursor = 0
    mod.exports.NotificationWatcher({
      useSessions: select => select(list),
      useRoster: select => select(roster),
      useSessionStatus: select => select(new Map([['b1', { completionUnread }]])),
      actions,
    })
  }
}

test('#4569: NotificationWatcher only silences an active reply in a visible, focused window', () => {
  const visible = { hidden: false, visibilityState: 'visible', hasFocus: () => true }
  for (const [label, doc] of [...unwatched, ['visible and focused', visible]]) {
    const notices = []
    const render = mountWatcher(doc, { notify: notice => notices.push(notice.sessionId) })
    render(false)
    render(true)
    assert.deepEqual(notices, doc === visible ? [] : ['b1'], label)
  }
})

test('#4569: a focused but covered chat notifies once for an unread reply', () => {
  const notices = []
  let covered = false
  const render = mountWatcher({ hasFocus: () => true }, { notify: note => notices.push(note.sessionId) }, {
    chatCovered: () => covered,
  })
  render(false)
  covered = true
  render(true)
  render(true)
  covered = false
  render(true)
  assert.deepEqual(notices, ['b1'])
})

test('#4569: shell notifications select the destination before dismissing Settings or Memory', () => {
  for (const target of ['b2', 'b1', 'lost']) {
    let open
    const calls = []
    const render = mountWatcher({}, { onOpenSession: fn => { open = fn } }, {
      openSession: id => { calls.push(id); return id !== 'lost' },
      closeSettings: () => calls.push('settings'),
      closeMemory: () => calls.push('memory'),
    })
    render(false)
    open(target)
    assert.deepEqual(calls, target === 'lost' ? [target] : [target, 'settings', 'memory'])
  }
})

test('Issue #4569: active 1:1 Bot reply marks completionUnread when window is hidden or unfocused', () => {
  for (const [label, doc] of unwatched) {
    const { store, sessionStore, emit, stop } = setup({ shownId: 'b1' })
    try {
      withDocument(doc, () => {
        emit('message', {
          sessionId: 'b1',
          item: { kind: 'bot', text: `reply ${label}`, seq: 1, turn: 0, time: 100 },
        })
      })
      const after = sessionStore.status.getSnapshot().get('b1')
      assert.equal(after?.completionUnread, true, `${label}: active chat reply must set completionUnread`)
      const rows = notificationRows({ roster: store.roster.getSnapshot(), statuses: sessionStore.status.getSnapshot() })
      assert.equal(badgeOf(rows), 1, `${label}: badge count must reflect unread reply`)
      // Replayed seq must never re-mark after clearing unread.
      sessionStore.setStatus('b1', { completionUnread: false })
      withDocument(doc, () => {
        emit('message', {
          sessionId: 'b1',
          item: { kind: 'bot', text: `reply ${label}`, seq: 1, turn: 0, time: 100 },
        })
      })
      assert.equal(sessionStore.status.getSnapshot().get('b1')?.completionUnread, false, `${label}: replay must stay silent`)
    } finally {
      stop()
    }
  }
})

test('Issue #4569: active group notice marks completionUnread when hidden or unfocused while ignoring replays', () => {
  const { sessionStore, emit, stop } = setup({
    shownId: 'r1',
    rooms: [{ id: 'r1', name: 'Ops', sessionId: 'r1', members: ['b1'] }],
  })
  try {
    withDocument({ hidden: true, visibilityState: 'hidden', hasFocus: () => false }, () => {
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'ops update', seq: 5, turn: 1, time: 200 })
    })
    assert.equal(sessionStore.status.getSnapshot().get('r1')?.completionUnread, true)

    sessionStore.setStatus('r1', { completionUnread: false })
    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => false }, () => {
      // Same seq is a replay -> stays silent.
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'ops update', seq: 5, turn: 1, time: 200 })
    })
    assert.equal(sessionStore.status.getSnapshot().get('r1')?.completionUnread, false)

    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => false }, () => {
      // New seq while visible but unfocused -> marks unread.
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'ops update 2', seq: 6, turn: 2, time: 201 })
    })
    assert.equal(sessionStore.status.getSnapshot().get('r1')?.completionUnread, true)
  } finally {
    stop()
  }
})

test('Issue #4569: visible focused uncovered active chat stays read', () => {
  const { sessionStore, emit, stop } = setup({
    shownId: 'b1',
    rooms: [{ id: 'r1', name: 'Ops', sessionId: 'r1', members: ['b1'] }],
  })
  try {
    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => true }, () => {
      emit('message', {
        sessionId: 'b1',
        item: { kind: 'bot', text: 'seen live', seq: 1, turn: 0, time: 100 },
      })
    })
    assert.notEqual(sessionStore.status.getSnapshot().get('b1')?.completionUnread, true)

    sessionStore.show('r1')
    withDocument({ hidden: false, visibilityState: 'visible', hasFocus: () => true }, () => {
      emit('notice', { kind: 'group', roomId: 'r1', botId: 'b1', text: 'seen live', seq: 1, turn: 0, time: 101 })
    })
    assert.notEqual(sessionStore.status.getSnapshot().get('r1')?.completionUnread, true)
  } finally {
    stop()
  }
})

test('Issue #4569: an unwatched main view keeps its sidebar dot and badge across a session switch', () => {
  const doc = Object.assign(new EventTarget(), { hidden: true, hasFocus: () => true })
  withDocument(doc, () => {
    const { store, sessionStore, emit, stop } = setup()
    const { roster, ui, botCompletions } = store
    const { sessions, status, show } = sessionStore
    const unwatch = watchBotCompletions({ roster, ui, sessions, statuses: status, unread: botCompletions })
    const indicators = () => {
      const data = { roster: roster.getSnapshot(), statuses: status.getSnapshot(), completions: botCompletions.getSnapshot() }
      return [badgeOf(notificationRows(data)), selectTrayBots(data)[0].state, data.completions.b1]
    }
    try {
      emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'hidden', seq: 1, turn: 0 } })
      assert.deepEqual(indicators(), [1, 'unread', true], 'the retained view is not being watched')
      show('other')
      doc.hidden = false
      doc.dispatchEvent(new Event('visibilitychange'))
      assert.deepEqual(indicators(), [1, 'unread', true], 'switching away must not consume the reply')
      show('b1')
      assert.deepEqual(indicators(), [0, 'idle', undefined])
    } finally {
      unwatch()
      stop()
    }
  })
})

test('Issue #4569: focus and visibility resync the sidebar even without another store write', (t) => {
  const win = new EventTarget()
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window')
  Object.defineProperty(globalThis, 'window', { value: win, configurable: true })
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'window', previous)
    else delete globalThis.window
  })
  const doc = Object.assign(new EventTarget(), { hidden: false, hasFocus: () => false })
  withDocument(doc, () => {
    const { store, sessionStore, emit, stop } = setup()
    const { roster, ui, botCompletions } = store
    const { sessions, status } = sessionStore
    const unwatch = watchBotCompletions({ roster, ui, sessions, statuses: status, unread: botCompletions })
    try {
      emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'unfocused', seq: 1, turn: 0 } })
      assert.equal(botCompletions.getSnapshot().b1, true)
      doc.hasFocus = () => true
      win.dispatchEvent(new Event('focus'))
      assert.equal(botCompletions.getSnapshot().b1, undefined)
      doc.hidden = true
      emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'again', seq: 2, turn: 1 } })
      assert.equal(botCompletions.getSnapshot().b1, true)
      doc.hidden = false
      doc.dispatchEvent(new Event('visibilitychange'))
      assert.equal(botCompletions.getSnapshot().b1, undefined)
    } finally {
      unwatch()
      stop()
    }
  })
  assert.equal(getEventListeners(doc, 'visibilitychange').length, 0)
  assert.equal(getEventListeners(win, 'focus').length, 0)
})

test('#4569: showing a chat respects the same custom cover as its feed', (t) => {
  const { sessionStore, emit, stop } = setup({ isCovered: () => true })
  t.after(stop)
  emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'covered', seq: 1, turn: 0 } })
  const unread = () => sessionStore.status.getSnapshot().get('b1')?.completionUnread
  assert.equal(unread(), true)
  sessionStore.show('other')
  sessionStore.show('b1')
  assert.equal(unread(), true)
})

test('#4569: a cover re-arms a repeated destination when the host retains its target', (t) => {
  const { store, sessionStore, emit, stop } = setup()
  t.after(stop)
  const { roster, ui, botCompletions } = store
  const { sessions, status, show } = sessionStore
  t.after(watchBotCompletions({ roster, ui, sessions, statuses: status, unread: botCompletions }))
  ui.set(s => ({ ...s, inboxTarget: 'other' }))
  show('other')
  show('b1')
  ui.set(s => ({ ...s, settings: {} }))
  emit('message', { sessionId: 'b1', item: { kind: 'bot', text: 'covered', seq: 1, turn: 0 } })
  assert.equal(botCompletions.getSnapshot().b1, true)
  ui.set(s => ({ ...s, settings: null, inboxTarget: 'other' }))
  assert.equal(botCompletions.getSnapshot().b1, true)
})
