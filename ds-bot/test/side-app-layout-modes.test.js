import assert from 'node:assert/strict'
import { test } from 'node:test'
import { openHost, team } from './inbox-team.js'
import { persistPrefs, readSavedPrefs } from '../src/client/team-core/store.js'
import { isSideAppLayout, resolveSideAppLayout, validSideAppLayout } from '../src/shared/side-app-layout.js'

// The Side App layout contract's edges around the happy path covered in
// appearance.test.js: a partial call must not wipe an override, a read-only window
// may not change it, a paired device may, and two subjects never share an override.

const memoryStorage = () => {
  const kept = new Map()
  return { getItem: key => (kept.has(key) ? kept.get(key) : null), setItem: (key, value) => kept.set(key, String(value)) }
}

test('an override call without a layout is refused, not read as a clear', async (t) => {
  const { call } = openHost(t, team())
  const before = (await call('state')).value.prefs
  assert.equal((await call('set-chat-side-app-layout', { botId: 'writer', layout: 'workbench' })).value, 'workbench')
  const saved = (await call('state')).value.bots.find(bot => bot.id === 'writer').sideAppLayout
  assert.equal(saved, 'workbench')

  // A request that names a subject but no layout at all is a broken request: the
  // stored override has to stay, the way an invalid value leaves it alone.
  for (const body of [{ botId: 'writer' }, { roomId: 'desk' }, { botId: 'writer', sideAppLayout: undefined }]) {
    const answer = await call('set-chat-side-app-layout', body)
    assert.equal(answer.ok, false, JSON.stringify(body))
    assert.equal(answer.error.code, 'bot/invalid', JSON.stringify(body))
  }
  assert.equal((await call('state')).value.bots.find(bot => bot.id === 'writer').sideAppLayout, 'workbench')
  assert.deepEqual((await call('state')).value.prefs, before)

  // The explicit clear still works, and only the subject it names loses its layout.
  assert.equal((await call('set-chat-side-app-layout', { botId: 'writer', layout: null })).value, null)
  assert.equal((await call('state')).value.bots.find(bot => bot.id === 'writer').sideAppLayout, undefined)
})

test('a read-only window refuses both the team default and a chat override', async (t) => {
  const { call, rt } = openHost(t, team())
  await call('set-prefs', { sideAppLayout: 'drawer' })
  await call('set-chat-side-app-layout', { botId: 'writer', layout: 'workbench' })
  const prefs = (await call('state')).value.prefs
  const bot = (await call('state')).value.bots.find(entry => entry.id === 'writer').sideAppLayout

  rt.readOnly = () => 'This window is read-only.'
  for (const [endpoint, body] of [
    ['set-prefs', { sideAppLayout: 'fullscreen' }],
    ['set-chat-side-app-layout', { botId: 'writer', layout: 'fullscreen' }],
    ['set-chat-side-app-layout', { botId: 'writer', layout: null }],
  ]) {
    const answer = await call(endpoint, body)
    assert.equal(answer.ok, false, endpoint)
    assert.equal(answer.error.code, 'bot/read-only', endpoint)
  }
  rt.readOnly = () => undefined
  const after = (await call('state')).value
  assert.deepEqual(after.prefs, prefs)
  assert.equal(after.bots.find(entry => entry.id === 'writer').sideAppLayout, bot)
})

test('a paired device may choose the layout, like the chat background beside it', async (t) => {
  const { rt } = openHost(t, team())
  const remote = (endpoint, payload) => rt.channelCall(endpoint, payload, undefined, true)
  assert.equal((await remote('set-prefs', { sideAppLayout: 'workbench' })).ok, true)
  assert.equal((await remote('set-chat-side-app-layout', { botId: 'writer', layout: 'drawer' })).ok, true)
  assert.equal((await remote('set-chat-side-app-layout', { roomId: 'desk', layout: 'fullscreen' })).ok, true)
  // The same boundary an unknown subject meets on this computer.
  assert.equal((await remote('set-chat-side-app-layout', { botId: 'nobody', layout: 'drawer' })).error.code, 'bot/not-found')
})

test('two chats keep their own layouts when one is changed or cleared', async (t) => {
  const { call } = openHost(t, team())
  assert.equal((await call('set-chat-side-app-layout', { botId: 'writer', layout: 'workbench' })).value, 'workbench')
  assert.equal((await call('set-chat-side-app-layout', { roomId: 'desk', layout: 'drawer' })).value, 'drawer')
  assert.equal((await call('set-chat-side-app-layout', { botId: 'coder', layout: 'fullscreen' })).value, 'fullscreen')
  assert.equal((await call('set-chat-side-app-layout', { botId: 'writer', layout: null })).value, null)
  const view = (await call('state')).value
  const layoutOf = id => view.bots.find(bot => bot.id === id)?.sideAppLayout
  assert.equal(layoutOf('writer'), undefined)
  assert.equal(layoutOf('coder'), 'fullscreen')
  assert.equal(view.rooms.find(room => room.id === 'desk').sideAppLayout, 'drawer')
})

test('the team default reaches the cold-start cache only as one of the five', () => {
  const storage = memoryStorage()
  persistPrefs({ sideAppLayout: 'workbench', theme: 'dusk' }, storage)
  assert.equal(readSavedPrefs(storage).sideAppLayout, 'workbench')
  assert.equal(readSavedPrefs(storage).theme, 'dusk')
  // Clearing it drops the key, so a cold start never reads a stale mode.
  persistPrefs({ theme: 'dusk' }, storage)
  assert.equal(readSavedPrefs(storage).sideAppLayout, undefined)
  // A value another version wrote is neither cached nor trusted on read.
  persistPrefs({ sideAppLayout: 'floating' }, storage)
  assert.equal(readSavedPrefs(storage).sideAppLayout, 'floating')
  assert.equal(resolveSideAppLayout(undefined, readSavedPrefs(storage).sideAppLayout), 'sidebar')
})

test('the shared contract names a mode only when it is one, and never throws', () => {
  for (const value of ['sidebar', 'drawer', 'workbench', 'fullscreen', 'window']) assert.equal(isSideAppLayout(value), true)
  for (const value of ['floating', 'Sidebar', '', ' sidebar', 0, 1, true, null, undefined, {}, [], () => {}]) {
    assert.equal(isSideAppLayout(value), false, String(value))
    assert.equal(validSideAppLayout(value), undefined, String(value))
  }
  assert.equal(resolveSideAppLayout('drawer', 'workbench'), 'drawer')
  assert.equal(resolveSideAppLayout(undefined, 'workbench'), 'workbench')
  assert.equal(resolveSideAppLayout(null, null), 'sidebar')
  assert.equal(resolveSideAppLayout('floating', 'workbench'), 'workbench')
  assert.equal(resolveSideAppLayout('floating', 'popup'), 'sidebar')
})

test('a covering panel takes the room it has, between its own minimum and its cap', async () => {
  const { coverRangeOf } = await import('../src/client/side-apps.js')
  // Details: 320–520. A roomy window keeps the cap; a narrow one never drops below 320.
  assert.deepEqual(coverRangeOf('details', 900), [320, 520])
  assert.deepEqual(coverRangeOf('details', 300), [320, 320])
  // Browser and Workspace have no cap, so the room is the cap.
  assert.deepEqual(coverRangeOf('browser', 1200), [360, 1200])
  assert.deepEqual(coverRangeOf('browser', 100), [360, 360])
  // A capped App under a narrow room falls back to its minimum, never inverted.
  assert.deepEqual(coverRangeOf('reader', 200), [360, 360])
  assert.deepEqual(coverRangeOf('reader', 500), [360, 500])
  // An unknown App is read as the details panel it falls back to.
  assert.deepEqual(coverRangeOf('nonsense', 900), [320, 520])
})
