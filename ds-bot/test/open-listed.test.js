import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { test } from 'node:test'
import { OPENING_FAIL_MS, listedOpener } from '../src/client/open-listed.js'

const store = (ids = []) => {
  const listeners = new Set()
  const snapshot = { byId: {} }
  const notify = () => { for (const fn of listeners) fn() }
  const put = (id, main) => { snapshot.byId[id] = main ? { id, retainedBy: { mainView: 1 } } : { id } }
  for (const id of ids) put(id)
  return {
    getSnapshot: () => snapshot,
    subscribe: (fn) => { listeners.add(fn); return () => { listeners.delete(fn) } },
    set: (id) => { put(id); notify() },
    setMain: (id) => { for (const row of Object.values(snapshot.byId)) delete row.retainedBy; put(id, true); notify() },
    update: (patch) => { Object.assign(snapshot, patch); notify() },
  }
}

const mainViewOf = list => Object.values(list.getSnapshot().byId).find(row => (row?.retainedBy?.mainView ?? 0) > 0)?.id

// Every wait gets a timer the test runs itself, so a wait that would fire after ten
// seconds never holds the test process open.
const rig = (list, { gone, refresh } = {}) => {
  const opened = []
  const began = []
  const finished = []
  const failed = []
  const failReasons = []
  const timers = []
  let refreshes = 0
  const show = listedOpener({
    list, open: id => opened.push(id), refresh: () => { refreshes += 1; return refresh?.() }, current: () => mainViewOf(list),
    begin: id => began.push(id), done: id => finished.push(id), fail: (id, reason) => { failed.push(id); failReasons.push(reason) }, gone,
    schedule: (fn, ms) => { const timer = { fn, ms }; timers.push(timer); return timer },
    clear: () => {},
  })
  const lastTimer = () => timers.at(-1)
  return { show, opened, began, finished, failed, failReasons, refreshCount: () => refreshes, lastTimer }
}

test('a listed Session opens at once and no refresh is asked for', () => {
  const { show, opened, refreshCount } = rig(store(['a']))
  show('a')
  assert.deepEqual(opened, ['a'])
  assert.equal(refreshCount(), 0)
})

test('an unlisted Session opens when the list reaches it, only once', () => {
  const list = store()
  const { show, opened, refreshCount } = rig(list)
  show('a')
  assert.deepEqual(opened, [])
  assert.equal(refreshCount(), 1)
  list.set('a')
  assert.deepEqual(opened, ['a'])
  list.set('b')
  assert.deepEqual(opened, ['a'])
})

test('a newer navigation drops the wait for the old one', () => {
  const list = store(['b'])
  const { show, opened } = rig(list)
  show('a')
  show('b')
  assert.deepEqual(opened, ['b'])
  list.set('a')
  assert.deepEqual(opened, ['b'])
})

test('two waits in a row keep only the last one', () => {
  const list = store()
  const { show, opened } = rig(list)
  show('a')
  show('b')
  list.set('a')
  list.set('b')
  assert.deepEqual(opened, ['b'])
})

test('a navigation elsewhere drops the wait', () => {
  const list = store(['x'])
  list.setMain('x')
  const { show, opened } = rig(list)
  show('a')
  list.setMain('y')
  list.set('a')
  assert.deepEqual(opened, [])
})

test('native navigation cancels an Agent list wait before its selection is listed', () => {
  const navigation = new AbortController()
  const list = store()
  list.update({ phase: 'pending' })
  const { show, opened, finished, failed, lastTimer } = rig(list, { refresh: () => new Promise(() => {}) })
  show('agent-session', { waitForInitialList: true, navigation: navigation.signal, mayRestore: true })
  const deadline = lastTimer()
  navigation.abort()
  assert.deepEqual(finished, ['agent-session'])
  deadline.fn()
  list.set('agent-session')
  assert.deepEqual(opened, [])
  assert.deepEqual(failed, [])
})

test('R2 asking for the same Session rebinds navigation without restarting the wait', () => {
  const list = store()
  list.update({ phase: 'pending' })
  const { show, opened, began, finished, lastTimer } = rig(list)
  const first = new AbortController()
  const second = new AbortController()
  show('agent-session', { navigation: first.signal })
  const deadline = lastTimer()
  show('agent-session', { navigation: second.signal, mayRestore: true })
  assert.equal(lastTimer(), deadline)
  assert.deepEqual(began, ['agent-session'])
  assert.deepEqual(finished, [])
  assert.equal(getEventListeners(first.signal, 'abort').length, 0)
  assert.equal(getEventListeners(second.signal, 'abort').length, 1)
  first.abort()
  list.setMain('restored-session')
  list.set('agent-session')
  assert.deepEqual(opened, ['agent-session'])
  assert.equal(getEventListeners(second.signal, 'abort').length, 0)
})

test('R2 an aborted replacement navigation settles the same pending target', () => {
  const list = store()
  const { show, opened, finished } = rig(list)
  const first = new AbortController()
  show('agent-session', { navigation: first.signal })
  show('agent-session', { navigation: AbortSignal.abort() })
  assert.deepEqual(finished, ['agent-session'])
  assert.equal(getEventListeners(first.signal, 'abort').length, 0)
  list.set('agent-session')
  assert.deepEqual(opened, [])
})

test('R2 synchronous navigation replacement keeps the existing list wait', () => {
  const list = store()
  const { show, opened, began, finished, refreshCount } = rig(list)
  const first = new AbortController()
  const second = new AbortController()
  show('agent-session', { navigation: first.signal })
  show('agent-session', () => {
    first.abort()
    return { navigation: second.signal }
  })
  assert.equal(first.signal.aborted, true)
  assert.deepEqual(began, ['agent-session'])
  assert.deepEqual(finished, [])
  assert.equal(refreshCount(), 1)
  list.set('agent-session')
  assert.deepEqual(opened, ['agent-session'])
})

for (const reason of ['missing', 'timeout']) {
  test(`R2 a ${reason} list failure removes its abort listener`, () => {
    const navigation = new AbortController()
    const { show, lastTimer, failReasons } = rig(store(), { gone: () => reason === 'missing' })
    show('agent-session', { navigation: navigation.signal })
    if (reason === 'timeout') lastTimer().fn()
    assert.deepEqual(failReasons, [reason])
    assert.equal(getEventListeners(navigation.signal, 'abort').length, 0)
  })
}

test('a wait is reported from the moment the Session is missing', () => {
  const list = store(['bot-1'])
  const { show, opened, began, finished } = rig(list)
  show('bot-2')
  assert.deepEqual(began, ['bot-2'])
  assert.deepEqual(finished, [])
  assert.deepEqual(opened, [])
  list.set('bot-2')
  assert.deepEqual(opened, ['bot-2'])
  assert.deepEqual(finished, ['bot-2'])
})

test('a listed Session opens without reporting a wait', () => {
  const { show, began, finished } = rig(store(['bot-1']))
  show('bot-1')
  assert.deepEqual(began, [])
  assert.deepEqual(finished, [])
})

test('a newer navigation ends the wait it took over', () => {
  const list = store(['bot-1'])
  const { show, began, finished } = rig(list)
  show('bot-2')
  show('bot-1')
  assert.deepEqual(began, ['bot-2'])
  assert.deepEqual(finished, ['bot-2'])
})

test('a Session that never arrives ends as a failure instead of covering forever (#1929)', () => {
  const list = store()
  const { show, opened, failed, failReasons, finished, lastTimer } = rig(list)
  show('bot-2')
  assert.equal(OPENING_FAIL_MS, 10_000)
  assert.equal(lastTimer().ms, OPENING_FAIL_MS)
  lastTimer().fn()
  assert.deepEqual(failed, ['bot-2'])
  assert.deepEqual(failReasons, ['timeout'])
  // The failure keeps the caller's card up; the wait is not also reported as done.
  assert.deepEqual(finished, [])
  assert.deepEqual(opened, [])
})

test('the initial Session list starts the normal deadline on a list error and allows retry', async () => {
  const list = store()
  list.update({ phase: 'pending', state: 'loading' })
  const { show, failed, opened, lastTimer, refreshCount } = rig(list, { refresh: () => new Promise(() => {}) })
  show('agent-session', { waitForInitialList: true })
  await Promise.resolve()
  list.update({ state: 'error' })
  assert.equal(lastTimer()?.ms, OPENING_FAIL_MS)
  lastTimer().fn()
  assert.deepEqual(failed, ['agent-session'])

  show('agent-session', { waitForInitialList: true })
  assert.equal(refreshCount(), 2)
  list.update({ phase: 'ready', state: 'idle' })
  list.set('agent-session')
  assert.deepEqual(opened, ['agent-session'])
})

test('the initial Session list has a longer but finite deadline when refresh hangs', () => {
  const list = store()
  list.update({ phase: 'pending' })
  const { show, failed, lastTimer } = rig(list, { refresh: () => new Promise(() => {}) })
  show('agent-session', { waitForInitialList: true })
  assert.ok(lastTimer()?.ms > OPENING_FAIL_MS && lastTimer().ms <= 60_000)
  lastTimer().fn()
  assert.deepEqual(failed, ['agent-session'])
})

test('the initial Session list starts the normal deadline when refresh settles without a baseline', async () => {
  const list = store()
  list.update({ phase: 'pending' })
  for (const refresh of [async () => {}, async () => { throw new Error('disconnected') }]) {
    const { show, failed, lastTimer } = rig(list, { refresh })
    show('agent-session', { waitForInitialList: true })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(lastTimer()?.ms, OPENING_FAIL_MS)
    lastTimer().fn()
    assert.deepEqual(failed, ['agent-session'])
  }
})

test('a Session that arrives before the deadline opens, and a late timer cannot fail it', () => {
  const list = store()
  const { show, opened, failed, lastTimer } = rig(list)
  show('bot-2')
  const timer = lastTimer()
  list.set('bot-2')
  timer.fn()
  assert.deepEqual(opened, ['bot-2'])
  assert.deepEqual(failed, [])
})

test('a Session the roster already knows is gone fails at once, without a refresh', () => {
  const list = store()
  const { show, began, failed, failReasons, refreshCount } = rig(list, { gone: target => target === 'bot-2' })
  show('bot-2')
  assert.deepEqual(began, ['bot-2'])
  assert.deepEqual(failed, ['bot-2'])
  assert.deepEqual(failReasons, ['missing'])
  assert.equal(refreshCount(), 0)
})

test('a newer navigation lifts the failure card', () => {
  const list = store(['bot-1'])
  const { show, opened, failed, finished, lastTimer } = rig(list)
  show('bot-2')
  lastTimer().fn()
  assert.deepEqual(failed, ['bot-2'])
  show('bot-1')
  assert.deepEqual(finished, ['bot-2'])
  assert.deepEqual(opened, ['bot-1'])
})

test('external shell navigation lifts a failed card and unsubscribes', () => {
  const list = store(['bot-1'])
  list.setMain('bot-1')
  const { show, opened, failed, finished, lastTimer } = rig(list, { gone: target => target === 'bot-gone' })

  // Timeout failure: unrelated list updates keep the card, external mainView change lifts it.
  show('bot-2')
  lastTimer().fn()
  assert.deepEqual(failed, ['bot-2'])
  assert.deepEqual(finished, [])
  list.set('bot-3')
  assert.deepEqual(finished, [])
  list.setMain('bot-3')
  assert.deepEqual(finished, ['bot-2'])
  assert.deepEqual(opened, [])
  // Once dismissed, a late arrival must neither open nor call done again.
  list.set('bot-2')
  assert.deepEqual(opened, [])
  assert.deepEqual(finished, ['bot-2'])

  // Immediate gone failure also keeps observing external mainView navigation.
  show('bot-gone')
  assert.deepEqual(failed, ['bot-2', 'bot-gone'])
  list.setMain('bot-1')
  assert.deepEqual(finished, ['bot-2', 'bot-gone'])
  list.set('bot-gone')
  assert.deepEqual(opened, [])
  assert.deepEqual(finished, ['bot-2', 'bot-gone'])
})

test('a Session that arrives late after failure lifts the card and opens once', () => {
  const list = store(['bot-1'])
  list.setMain('bot-1')
  const { show, opened, failed, finished, lastTimer } = rig(list)
  show('bot-2')
  lastTimer().fn()
  assert.deepEqual(failed, ['bot-2'])
  assert.deepEqual(finished, [])
  list.set('bot-2')
  assert.deepEqual(finished, ['bot-2'])
  assert.deepEqual(opened, ['bot-2'])
  list.set('bot-3')
  assert.deepEqual(finished, ['bot-2'])
  assert.deepEqual(opened, ['bot-2'])
})

test('re-requesting a failed target starts a fresh retry instead of staying locked', () => {
  const list = store(['bot-1'])
  list.setMain('bot-1')
  const { show, opened, began, failed, finished, refreshCount, lastTimer } = rig(list)
  show('bot-2')
  assert.equal(refreshCount(), 1)
  lastTimer().fn()
  assert.deepEqual(failed, ['bot-2'])
  // Clicking the same Bot again retries the wait and asks for a fresh list.
  show('bot-2')
  assert.deepEqual(finished, ['bot-2'])
  assert.deepEqual(began, ['bot-2', 'bot-2'])
  assert.equal(refreshCount(), 2)
  list.set('bot-2')
  assert.deepEqual(opened, ['bot-2'])
  assert.deepEqual(finished, ['bot-2', 'bot-2'])
})

test('repeating the same unlisted target keeps the wait steady without flashing', () => {
  const list = store(['bot-1'])
  list.setMain('bot-1')
  const { show, opened, began, finished, refreshCount } = rig(list)
  show('bot-2')
  show('bot-2')
  show('bot-2')
  assert.deepEqual(began, ['bot-2'])
  assert.deepEqual(finished, [])
  assert.equal(refreshCount(), 1)
  list.set('bot-2')
  assert.deepEqual(opened, ['bot-2'])
  assert.deepEqual(finished, ['bot-2'])
})

test('requesting the already-active session does not reopen it', () => {
  const list = store(['bot-1'])
  list.setMain('bot-1')
  const { show, opened, began, refreshCount } = rig(list)
  show('bot-1')
  assert.deepEqual(opened, [])
  assert.deepEqual(began, [])
  assert.equal(refreshCount(), 0)
})

test('clearing the old main view while waiting for a fresh part keeps the wait alive', () => {
  const list = store(['part-1'])
  list.setMain('part-1')
  const { show, opened, began, finished } = rig(list)
  show('part-2')
  assert.deepEqual(began, ['part-2'])
  assert.deepEqual(finished, [])
  // Archiving part-1 clears mainView before part-2 arrives in the list.
  delete list.getSnapshot().byId['part-1']
  list.set('unrelated')
  assert.deepEqual(finished, [])
  assert.deepEqual(opened, [])
  list.set('part-2')
  assert.deepEqual(opened, ['part-2'])
  assert.deepEqual(finished, ['part-2'])
})
