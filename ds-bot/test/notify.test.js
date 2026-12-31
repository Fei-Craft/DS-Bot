import assert from 'node:assert/strict'
import { test } from 'node:test'
import { NOTIFY_KEY, badgeOf, budgetNoticeText, emitBudgetAlert, noticeText, notificationRows, notifyKind, onBudgetAlert, readNotifyPrefs, writeNotifyPrefs } from '../src/client/notify.js'
import { loadClientBundle, makeStatefulReact } from './stateful-react.js'

// #1504: a window the user is not looking at says a Bot answered, or a card waits on
// them. What may leave the app is the conversation's name and one line, never the message.
const base = { enabled: true, muted: false, group: false, viewing: false, focused: false }

test('a reply notifies only when the conversation is not being watched', () => {
  const reply = { before: { completionUnread: false }, after: { completionUnread: true } }
  assert.equal(notifyKind({ ...base, ...reply }), 'reply')
  // Looking at it in a focused window is enough on its own.
  assert.equal(notifyKind({ ...base, ...reply, viewing: true, focused: true }), undefined)
  // Looking at it in a background window is not: the window may be behind another app.
  assert.equal(notifyKind({ ...base, ...reply, viewing: true }), 'reply')
  // Unread already set: a second status update says nothing new.
  assert.equal(notifyKind({ ...base, before: { completionUnread: true }, after: { completionUnread: true } }), undefined)
})

test('a card waiting on the user notifies in a group too, and once', () => {
  const question = { before: {}, after: { pendingInteraction: { id: 'q1' } } }
  assert.equal(notifyKind({ ...base, group: true, ...question }), 'question')
  // The same card still pending is not a second notification.
  assert.equal(notifyKind({ ...base, group: true, before: question.after, after: question.after }), undefined)
})

test('a group says nothing for an ordinary reply: that is @-mentions (#945), not this', () => {
  assert.equal(notifyKind({ ...base, group: true, before: {}, after: { completionUnread: true } }), undefined)
})

test('the switches and the mute win over the event', () => {
  const reply = { before: {}, after: { completionUnread: true } }
  assert.equal(notifyKind({ ...base, ...reply, enabled: false }), undefined)
  assert.equal(notifyKind({ ...base, ...reply, muted: true }), undefined)
})

test('what goes out is the name and one line', () => {
  assert.deepEqual(noticeText({ title: 'Writer', kind: 'reply' }), { title: 'Writer', body: 'A new reply is waiting' })
  assert.deepEqual(noticeText({ title: 'Ops', kind: 'question' }), { title: 'Ops', body: 'Waiting for you' })
  assert.equal(noticeText({ title: '   ', kind: 'reply' }).title, 'DS Bot')
  assert.equal(noticeText({ title: 'x'.repeat(200), kind: 'reply' }).title.length, 60)
})

test('the switches default to on with nothing muted, and survive bad storage', () => {
  assert.deepEqual(readNotifyPrefs(null), { enabled: true, muted: {} })
  assert.deepEqual(readNotifyPrefs('not json'), { enabled: true, muted: {} })
  assert.deepEqual(readNotifyPrefs('{"enabled":false,"muted":{"s-1":true,"s-2":false}}'), { enabled: false, muted: { 's-1': true } })
  const off = writeNotifyPrefs({ enabled: true, muted: {} }, { enabled: false })
  assert.deepEqual(off, { enabled: false, muted: {} })
  const muted = writeNotifyPrefs(off, { mute: { id: 's-9', on: true } })
  assert.deepEqual(muted, { enabled: false, muted: { 's-9': true } })
  assert.deepEqual(writeNotifyPrefs(muted, { mute: { id: 's-9', on: false } }), { enabled: false, muted: {} })
  assert.equal(NOTIFY_KEY, 'ds-bot:notify')
})

test('the badge counts conversations with something new', () => {
  assert.equal(badgeOf([]), 0)
  assert.equal(badgeOf([{ unread: true }, {}, { pending: true }, { unread: false }]), 2)
  assert.equal(badgeOf(undefined), 0)
})


test('initial unread and pending snapshots do not replay notifications', () => {
  assert.equal(notifyKind({ ...base, after: { completionUnread: true } }), undefined)
  assert.equal(notifyKind({ ...base, after: { pendingInteraction: 'existing-card' } }), undefined)
})

// What waits, as the host's inbox lists it (src/host/inbox.js; test/inbox.test.js).
const item = (kind, ref, place) => ({ id: `${kind}:${ref}`, kind, group: kind === 'learning' ? 'suggest' : 'decide', ref, at: 1, ...place })
const inboxOf = (...items) => ({ count: items.length, counts: {}, items })

test('what waits uses stable conversation ids after part switches; a group\'s cards are the group\'s', () => {
  const roster = {
    bots: [{ id: 'bot', sessionId: 'part-2', name: 'Bot' }], rooms: [{ id: 'room', sessionId: 'room-2', name: 'Group' }],
    inbox: inboxOf(item('question', 'q1', { botId: 'bot', sessionId: 'part-2' }), item('approval', 'a1', { botId: 'bot', roomId: 'room' })),
  }
  const statuses = new Map([['part-2', { completionUnread: true }], ['part-1', { completionUnread: true }], ['room-2', {}]])
  const rows = notificationRows({ roster, statuses })
  assert.deepEqual(rows.map(row => [row.id, row.sessionId, row.pending, row.status.pendingInteraction]), [
    ['bot', 'part-2', true, 'question:q1'],
    ['room', 'room-2', true, 'approval:a1'],
  ])
  const prefs = readNotifyPrefs('{"muted":{"bot":true}}')
  assert.equal(notifyKind({ ...base, before: {}, after: rows[0].status, muted: prefs.muted[rows[0].id] }), undefined)
  assert.equal(notifyKind({ ...base, before: {}, after: rows[1].status, group: true }), 'question')
  assert.equal(badgeOf(rows), 2)
})

test('every kind the inbox lists makes a row wait, and a new item there notifies once', () => {
  const roster = { bots: [{ id: 'ops', name: 'Ops' }], rooms: [{ id: 'desk', name: 'Desk' }] }
  const rowsWith = (...items) => notificationRows({ roster: { ...roster, inbox: inboxOf(...items) }, statuses: new Map() })
  assert.deepEqual(rowsWith(), [])
  for (const kind of ['approval', 'question', 'view', 'secret', 'connector', 'mail', 'computer', 'handoff', 'blocked', 'learning']) {
    const [row] = rowsWith(item(kind, 'r1', { botId: 'ops' }))
    assert.deepEqual([row.id, row.pending], ['ops', true], kind)
  }
  for (const kind of ['question', 'goal', 'room-paused']) {
    const rows = rowsWith(item(kind, 'r1', { botId: 'ops', roomId: 'desk' }))
    assert.deepEqual(rows.map(row => [row.id, row.pending]), [['desk', true]], kind)
  }
  // An item answered and another asked keeps the row waiting, and says so again.
  const first = rowsWith(item('approval', 'a1', { botId: 'ops' }))[0].status
  const second = rowsWith(item('approval', 'a2', { botId: 'ops' }))[0].status
  assert.equal(notifyKind({ ...base, before: first, after: second }), 'question')
  assert.equal(notifyKind({ ...base, before: second, after: second }), undefined)
  // A card the shell holds itself still counts.
  const held = notificationRows({ roster, statuses: new Map([['ops', { pendingInteraction: { id: 'i1' } }]]) })
  assert.equal(held[0].status.pendingInteraction, 'interaction:i1')
})

test('budgetNoticeText formats USD and token daily budget alerts and emitBudgetAlert delivers them', () => {
  const usdNotice = budgetNoticeText({ day: '2026-04-18', unit: 'usd', used: 8.4, limit: 10, pct: 84 })
  assert.equal(usdNotice.title, 'Daily budget alert')
  assert.match(usdNotice.body, /84%/)
  assert.match(usdNotice.body, /\$8\.40/)
  assert.match(usdNotice.body, /\$10\.00/)

  const tokNotice = budgetNoticeText({ day: '2026-04-18', unit: 'tokens', used: 850_000, limit: 1_000_000, pct: 85 })
  assert.equal(tokNotice.title, 'Daily budget alert')
  assert.match(tokNotice.body, /85%/)

  const received = []
  const off = onBudgetAlert(alert => received.push(alert))
  emitBudgetAlert({ day: '2026-04-18', unit: 'usd', used: 8.4, limit: 10, pct: 84 })
  off()
  emitBudgetAlert({ day: '2026-04-18', unit: 'usd', used: 9.0, limit: 10, pct: 90 })
  assert.equal(received.length, 1)
  assert.equal(received[0].pct, 84)
})

test('NotificationWatcher respects runtime notification toggle changes for budget alerts', async (t) => {
  const code = await loadClientBundle("export { NotificationWatcher, changeNotify } from './src/client/notification-watcher.js'; export { emitBudgetAlert } from './src/client/notify.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const prevDoc = globalThis.document
  globalThis.document = { hasFocus: () => true, visibilityState: 'visible' }
  t.after(() => {
    harness.unmount()
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
  })
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  const { NotificationWatcher, changeNotify, emitBudgetAlert: emitAlert } = mod.exports

  const notices = []
  const hook = value => select => select(value)
  const props = {
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useRoster: hook({ ready: true, bots: [], rooms: [], byId: {}, roomsById: {} }),
    actions: { notice: (text, opts) => notices.push({ text, opts }), openSettings: () => {} },
  }

  // Start with notifications disabled: mounted listener ignores budget alerts.
  changeNotify({ enabled: false })
  const draw = () => harness.render(harness.React.createElement(NotificationWatcher, props))
  draw()
  emitAlert({ day: '2026-06-01', unit: 'usd', used: 8.5, limit: 10, pct: 85 })
  assert.equal(notices.length, 0)

  // Enable notifications at runtime without remounting: subsequent alert is delivered.
  changeNotify({ enabled: true })
  draw()
  emitAlert({ day: '2026-06-01', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 1000 })
  assert.equal(notices.length, 1)
  assert.match(notices[0].text, /Daily budget alert/)

  // Duplicate same-revision alert is deduplicated, but a new budget-reset revision (`at: 2000`) re-alerts.
  emitAlert({ day: '2026-06-01', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 1000 })
  assert.equal(notices.length, 1)
  emitAlert({ day: '2026-06-01', level: 'warn', unit: 'usd', used: 4.5, limit: 5, pct: 90, at: 2000 })
  assert.equal(notices.length, 2)

  // Disable notifications at runtime without remounting: next day's alert is suppressed.
  changeNotify({ enabled: false })
  draw()
  emitAlert({ day: '2026-06-02', unit: 'usd', used: 9.0, limit: 10, pct: 90, at: 3000 })
  assert.equal(notices.length, 2)
})

test('NotificationWatcher deduplicates daily budget alerts across tabs via storage events and live localStorage', async (t) => {
  const code = await loadClientBundle("export { NotificationWatcher, changeNotify } from './src/client/notification-watcher.js'; export { emitBudgetAlert } from './src/client/notify.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevStorage = globalThis.localStorage
  const store = new Map()
  const storageListeners = []
  globalThis.document = { hasFocus: () => true, visibilityState: 'visible' }
  globalThis.window = {
    addEventListener: (type, fn) => { if (type === 'storage') storageListeners.push(fn) },
    removeEventListener: () => {},
  }
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: (key) => { store.delete(key) },
    clear: () => { store.clear() },
  }
  t.after(() => {
    harness.unmount()
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  })
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  const { NotificationWatcher, emitBudgetAlert: emitAlert } = mod.exports

  const notices = []
  const hook = value => select => select(value)
  const props = {
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useRoster: hook({ ready: true, bots: [], rooms: [], byId: {}, roomsById: {} }),
    actions: { notice: (text, opts) => notices.push({ text, opts }), openSettings: () => {} },
  }

  harness.render(harness.React.createElement(NotificationWatcher, props))

  // Simulate another tab writing BUDGET_SEEN_KEY and firing a storage event.
  const seenKey = '2026-06-03:warn:1000'
  store.set('ds-bot:budget-alert-seen', seenKey)
  for (const fn of storageListeners) fn({ key: 'ds-bot:budget-alert-seen', newValue: seenKey })
  emitAlert({ day: '2026-06-03', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 1000 })
  assert.equal(notices.length, 0)

  // Simulate another tab writing BUDGET_SEEN_KEY before the storage event even arrives.
  store.set('ds-bot:budget-alert-seen', '2026-06-03:exceeded:2000')
  emitAlert({ day: '2026-06-03', level: 'exceeded', unit: 'usd', used: 10.5, limit: 10, pct: 105, at: 2000 })
  assert.equal(notices.length, 0)

  // Simulate storage clear (event.key === null): subsequent alert should fire normally.
  store.clear()
  for (const fn of storageListeners) fn({ key: null, newValue: null })
  emitAlert({ day: '2026-06-04', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 3000 })
  assert.equal(notices.length, 1)
  assert.equal(store.get('ds-bot:budget-alert-seen'), '2026-06-04:warn:3000')
})

test('NotificationWatcher falls back to in-app notice and prevents IPC loops when desktop bridge notify returns false or rejects', async (t) => {
  const code = await loadClientBundle("export { NotificationWatcher } from './src/client/notification-watcher.js'; export { emitBudgetAlert } from './src/client/notify.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevStorage = globalThis.localStorage
  const store = new Map()
  const notifyResults = [
    () => Promise.resolve(false),
    () => Promise.reject(new Error('permission denied')),
    () => Promise.resolve(false),
  ]
  const notifyCalls = []
  globalThis.document = { hasFocus: () => true, visibilityState: 'visible' }
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dsBotApp: {
      notify: (payload) => {
        notifyCalls.push(payload)
        const next = notifyResults.shift()
        return next ? next() : Promise.resolve(false)
      },
    },
  }
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: (key) => { store.delete(key) },
    clear: () => { store.clear() },
  }
  t.after(() => {
    harness.unmount()
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  })
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  const { NotificationWatcher, emitBudgetAlert: emitAlert } = mod.exports

  const notices = []
  const hook = value => select => select(value)
  let currentRoster = { ready: true, bots: [], rooms: [], byId: {}, roomsById: {} }
  let currentActions = { notice: (text, opts) => notices.push({ text, opts }), openSettings: () => {} }
  const draw = () => harness.render(harness.React.createElement(NotificationWatcher, {
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useRoster: select => select(currentRoster),
    actions: currentActions,
  }))

  draw()
  const alert1 = { day: '2026-06-05', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 5000 }

  // First attempt resolves false (OS denied): falls back to in-app notice and marks seen so roster polls do not loop IPC.
  currentRoster = { ...currentRoster, budgetAlert: { ...alert1 } }
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notifyCalls.length, 1)
  assert.equal(notices.length, 1)
  assert.equal(store.get('ds-bot:budget-alert-seen'), '2026-06-05:warn:5000')

  // Subsequent roster refresh with a new budgetAlert object reference must NOT retry shell.notify.
  currentRoster = { ...currentRoster, budgetAlert: { ...alert1 } }
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notifyCalls.length, 1)
  assert.equal(notices.length, 1)

  // Rejected shell.notify on a new alert also falls back to in-app notice and marks seen.
  const alert2 = { day: '2026-06-05', level: 'exceeded', unit: 'usd', used: 10.5, limit: 10, pct: 105, at: 6000 }
  emitAlert(alert2)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notifyCalls.length, 2)
  assert.equal(notices.length, 2)
  assert.equal(store.get('ds-bot:budget-alert-seen'), '2026-06-05:exceeded:6000')

  // Even when actions.notice is unavailable, failed OS delivery marks seen in memory so it does not loop IPC.
  currentActions = { openSettings: () => {} }
  const alert3 = { day: '2026-06-06', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 7000 }
  currentRoster = { ...currentRoster, budgetAlert: { ...alert3 } }
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notifyCalls.length, 3)
  currentRoster = { ...currentRoster, budgetAlert: { ...alert3 } }
  draw()
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(notifyCalls.length, 3, 'failed OS delivery without actions.notice must not loop IPC on roster refresh')
})

test('NotificationWatcher tracks in-flight keys in a Set and refuses to overwrite exceeded with delayed warn', async (t) => {
  const code = await loadClientBundle("export { NotificationWatcher } from './src/client/notification-watcher.js'; export { emitBudgetAlert } from './src/client/notify.js'")
  const harness = makeStatefulReact()
  const mod = { exports: {} }
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  const prevStorage = globalThis.localStorage
  const store = new Map([[NOTIFY_KEY, JSON.stringify({ enabled: true, mode: 'all' })]])
  const pending = []
  globalThis.document = { hasFocus: () => true, visibilityState: 'visible' }
  globalThis.window = {
    addEventListener: () => {},
    removeEventListener: () => {},
    dsBotApp: {
      notify: (payload) => new Promise((resolve) => { pending.push({ payload, resolve }) }),
    },
  }
  globalThis.localStorage = {
    getItem: key => (store.has(key) ? store.get(key) : null),
    setItem: (key, val) => { store.set(key, String(val)) },
    removeItem: (key) => { store.delete(key) },
    clear: () => { store.clear() },
  }
  t.after(() => {
    harness.unmount()
    if (prevDoc === undefined) delete globalThis.document
    else globalThis.document = prevDoc
    if (prevWin === undefined) delete globalThis.window
    else globalThis.window = prevWin
    if (prevStorage === undefined) delete globalThis.localStorage
    else globalThis.localStorage = prevStorage
  })
  new Function('module', 'exports', 'require', code)(mod, mod.exports, () => harness.React)
  const { NotificationWatcher, emitBudgetAlert: emitAlert } = mod.exports

  const hook = value => select => select(value)
  harness.render(harness.React.createElement(NotificationWatcher, {
    useSessions: hook({ byId: {} }),
    useSessionStatus: hook(new Map()),
    useRoster: hook({ ready: true, bots: [], rooms: [], byId: {}, roomsById: {} }),
    actions: { notice: () => {}, openSettings: () => {} },
  }))

  const warnAlert = { day: '2026-12-30', level: 'warn', unit: 'usd', used: 8.5, limit: 10, pct: 85, at: 100 }
  const exceededAlert = { day: '2026-12-30', level: 'exceeded', unit: 'usd', used: 10.5, limit: 10, pct: 105, at: 101 }

  // 1. Warn starts in flight.
  emitAlert(warnAlert)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(pending.length, 1)

  // 2. Exceeded arrives while warn is still pending; duplicate warn while both are in flight is deduplicated.
  emitAlert(exceededAlert)
  emitAlert(warnAlert)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(pending.length, 2, 'duplicate in-flight warn must be suppressed even after exceeded starts')

  // 3. Exceeded resolves first and writes exceeded to localStorage.
  pending[1].resolve(true)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(store.get('ds-bot:budget-alert-seen'), '2026-12-30:exceeded:101')

  // 4. Delayed warn resolves later — must NOT overwrite exceeded in localStorage.
  pending[0].resolve(true)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(store.get('ds-bot:budget-alert-seen'), '2026-12-30:exceeded:101', 'delayed warn must not clobber exceeded')

  // 5. Subsequent warn on the same day remains suppressed.
  emitAlert(warnAlert)
  await new Promise(resolve => setTimeout(resolve, 0))
  assert.equal(pending.length, 2, 'warn must remain suppressed after exceeded was recorded')
})


