// The Settings input, driven like a user does: type, Enter, look, Enter, undo.
import assert from 'node:assert/strict'
import { after, afterEach, test } from 'node:test'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { build } from 'esbuild'
import React, { act } from 'react'
import ReactDOM from 'react-dom'

const pluginDir = dirname(dirname(fileURLToPath(import.meta.url)))
const req = createRequire(import.meta.url)
const harnessReq = createRequire(join(process.env.DSH_HARNESS ?? join(pluginDir, 'dev', 'harness'), 'package.json'))
const { JSDOM } = harnessReq('jsdom')

const { outputFiles } = await build({
  stdin: {
    contents: `
      export { SettingsDialog, isFrontPage } from './src/client/settings-home.js'
      export { intentCatalog, intentSpecs, mergeParts, planRows, previewRows, saveChanges, settingControls } from './src/client/settings-intent-model.js'
      export { TOUR_SEEN_KEY } from './src/client/settings-tour.js'
      export { drawRimMap } from './src/client/ui/liquid.js'
    `,
    resolveDir: pluginDir,
  },
  bundle: true, format: 'cjs', platform: 'browser', write: false, logLevel: 'silent',
  external: ['react', 'react-dom', '@deepseek-ai/dsh-client-ui-primitives'],
})

const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'http://localhost/', pretendToBeVisual: true })
const { window } = dom
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { platform: 'MacIntel', userAgent: 'Mozilla/5.0 (Macintosh)' } })
Object.assign(globalThis, {
  window, document: window.document, localStorage: window.localStorage, getComputedStyle: window.getComputedStyle,
  ...Object.fromEntries(['HTMLElement', 'Element', 'Node', 'MutationObserver', 'KeyboardEvent', 'Event'].map(name => [name, window[name]])),
  ResizeObserver: class { observe() {} unobserve() {} disconnect() {} },
  requestAnimationFrame: run => setTimeout(() => run(performance.now()), 4), cancelAnimationFrame: clearTimeout,
  IS_REACT_ACT_ENVIRONMENT: true,
})
window.matchMedia = query => ({ matches: query.includes('reduced-motion'), addEventListener() {}, removeEventListener() {} })
globalThis.matchMedia = window.matchMedia
window.HTMLElement.prototype.scrollIntoView = () => {}
after(() => window.close())

const loaded = { exports: {} }
new Function('module', 'exports', 'require', outputFiles[0].text)(loaded, loaded.exports, id => (
  id === 'react' ? React : id === 'react-dom' ? ReactDOM : id === '@deepseek-ai/dsh-client-ui-primitives' ? { IconSettingsOutlineMedium: () => null } : req(id)))
const { SettingsDialog, TOUR_SEEN_KEY, drawRimMap, intentCatalog, intentSpecs, isFrontPage, mergeParts, planRows, previewRows, saveChanges, settingControls } = loaded.exports
window.localStorage.setItem(TOUR_SEEN_KEY, '1')
const { createRoot } = await import('react-dom/client')

const chief = { id: 'chief', name: 'Chief', role: 'Lead', model: 'deepseek/chat' }
const makeRoster = (patch = {}) => ({
  bots: [chief], rooms: [], byId: { chief }, roomsById: {}, mainBotId: 'chief', mainBotIds: ['chief'], defaultModel: 'deepseek/chat',
  models: [{ ref: 'deepseek/chat', name: 'Chat', providerName: 'DeepSeek' }, { ref: 'deepseek/pro', name: 'Pro', providerName: 'DeepSeek' }],
  prefs: { appearance: { mode: 'light', fontSize: 14 } }, ...patch,
})

// A failed case must not leave its window behind for the next one.
const cleanups = []
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup() })

/** Settings over a team that keeps what is saved, as the host would send it back. */
async function open({ plan = () => ({ items: [], note: '' }), roster = makeRoster(), refuse = () => undefined, page = 'overview' } = {}) {
  const asked = []
  const saved = []
  let closed = 0
  const host = window.document.createElement('div')
  window.document.body.append(host)
  const root = createRoot(host)
  let state = roster
  const actions = {
    openSettings() {}, closeSettings: () => { closed += 1 }, setSurface() {}, folders: async () => ({ team: '/work' }),
    planSettings: async (request, signal) => { asked.push(request); return plan(request, signal) },
    setPrefs: async (patch) => {
      const reason = refuse(patch)
      if (reason) throw new Error(reason)
      saved.push(patch)
      state = { ...state, prefs: mergeParts([state.prefs, patch]) }
      await act(async () => draw())
    },
  }
  const draw = () => root.render(React.createElement(SettingsDialog, { page, id: null, roster: state, actions }))
  await act(async () => draw())
  const $ = selector => window.document.querySelector(selector)
  const wait = ms => act(async () => { await new Promise(done => setTimeout(done, ms)) })
  const done = async () => { await act(async () => root.unmount()); host.remove() }
  cleanups.push(done)
  return {
    $, wait, asked, saved, closed: () => closed, close: done, prefs: () => state.prefs,
    phase: () => $('.bt-intent')?.dataset.phase,
    text: selector => [...window.document.querySelectorAll(selector)].map(node => node.textContent),
    type: value => act(async () => {
      Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call($('.bt-intent-input'), value)
      $('.bt-intent-input').dispatchEvent(new window.Event('input', { bubbles: true }))
    }),
    enter: () => act(async () => { $('.bt-intent-ask').dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })) }),
    escape: () => act(async () => { window.document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })) }),
    click: selector => act(async () => { $(selector).dispatchEvent(new window.MouseEvent('click', { bubbles: true })) }),
  }
}
const DARK_16 = () => ({ items: [{ id: 'color-mode', value: 'dark' }, { id: 'font-size', value: 16 }], note: '' })

test('one sentence becomes rows, one Enter saves them together, and Undo takes them back', async () => {
  const ui = await open({ plan: DARK_16 })
  assert.equal(ui.phase(), 'idle')
  assert.equal(ui.$('.bt-settings'), null, 'the pages are not laid out behind the input')
  await ui.type('dark, bigger text')
  await ui.enter()
  assert.equal(ui.phase(), 'plan')
  assert.equal(ui.text('.bt-intent-item').length, 2)
  assert.deepEqual(ui.saved, [], 'nothing is saved before the user agrees')
  await ui.enter()
  assert.deepEqual(ui.saved, [], 'the Enter that asked cannot agree as well')
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(ui.saved, [{ appearance: { mode: 'dark', fontSize: 16 } }])
  assert.equal(ui.phase(), 'done')
  await ui.click('.bt-intent-drop button')
  assert.deepEqual(ui.prefs().appearance, { mode: 'light', fontSize: 14 })
  assert.equal(ui.$('.bt-intent-drop button'), null)
})

test('the answer to a request is not replaced by the search that ran while typing', async () => {
  let answer
  const ui = await open({ plan: () => new Promise((done) => { answer = done }) })
  await ui.type('font size please')
  await ui.enter()
  assert.equal(ui.phase(), 'thinking')
  await ui.wait(250)
  assert.equal(ui.phase(), 'thinking')
  await act(async () => answer(DARK_16()))
  assert.equal(ui.phase(), 'plan')
})

test('typing finds controls without a model, and a control moved by hand saves at once', async () => {
  const ui = await open()
  await ui.type('show thinking')
  await ui.wait(220)
  assert.equal(ui.phase(), 'preview')
  await ui.click('.bt-intent-item [role=switch]')
  assert.deepEqual(ui.saved, [{ thinking: true }])
  assert.deepEqual(ui.asked, [])
})

test('a refused save stays with its reason; a refused undo is never called undone', async () => {
  let reason = 'Disk is full'
  const ui = await open({ plan: DARK_16, refuse: () => reason })
  await ui.type('dark')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.equal(ui.phase(), 'plan')
  assert.deepEqual(ui.text('.bt-intent-item [role=alert]'), ['Disk is full', 'Disk is full'])
  reason = undefined
  await ui.enter()
  assert.equal(ui.phase(), 'done')
  reason = 'Disk is full'
  await ui.click('.bt-intent-drop button')
  assert.equal(ui.phase(), 'plan')
  assert.equal(ui.text('.bt-intent-item [role=alert]').length, 2)
  assert.equal(ui.prefs().appearance.mode, 'dark')
})

test('a key never reaches the model', async () => {
  const ui = await open({ roster: makeRoster({ secretsAvailable: true }) })
  await ui.type(`use sk-${'a1'.repeat(16)} from now on`)
  await ui.enter()
  assert.deepEqual(ui.asked, [])
  assert.equal(ui.phase(), 'plan')
  assert.match(ui.text('.bt-intent-note')[0], /looks like a key/)
})

test('without a model the input still finds settings by name', async () => {
  const ui = await open({ roster: makeRoster({ models: [] }) })
  await ui.type('font size please')
  await ui.enter()
  assert.deepEqual(ui.asked, [])
  assert.equal(ui.phase(), 'plan')
  assert.ok(ui.text('.bt-intent-item').length > 0)
})

test('a failed request falls back to what the words name, with the reason', async () => {
  const ui = await open({ plan: () => { throw new Error('Out of quota') } })
  await ui.type('font size please')
  await ui.enter()
  assert.deepEqual(ui.text('.bt-intent-note'), ['Out of quota'])
  assert.ok(ui.text('.bt-intent-item').length > 0)
})

test('Escape goes back one step at a time and stops a request under way', async () => {
  let signal
  const ui = await open({ plan: (_, given) => { signal = given; return new Promise(() => {}) } })
  await ui.type('dark')
  await ui.enter()
  await ui.escape()
  assert.equal(signal.aborted, true)
  assert.equal(ui.phase(), 'idle')
  assert.equal(ui.$('.bt-intent-input').value, 'dark', 'the words stay for another try')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.closed(), 1)
})

test('one place to go opens its page; every page is one click away', async () => {
  const plan = ({ settings }) => ({ items: [{ id: settings.find(spec => spec.kind === 'open' && /secrets|usage|models/i.test(spec.name)).id }], note: '' })
  const ui = await open({ plan })
  await ui.type('where are my models')
  await ui.enter()
  assert.ok(ui.$('.bt-settings'))
  await ui.close()
  const all = await open()
  await all.click('.bt-intent-go')
  assert.ok(all.$('.bt-settings'))
  await all.close()
  const direct = await open({ page: 'models' })
  assert.equal(direct.$('.bt-intent').dataset.entry, 'pages', 'a direct route opens on its page')
  assert.ok(direct.$('.bt-settings') && direct.$('.bt-intent-input'), 'under the same input')
  assert.deepEqual([['overview', null], [undefined, undefined], ['guide', null], ['models', null], ['overview', 'x']].map(args => isFrontPage(...args)), [true, true, true, false, false])
})

test('typing over a page covers it with what was found, and Escape gives the page back before it closes', async () => {
  const ui = await open({ page: 'appearance' })
  await ui.type('show thinking')
  await ui.wait(220)
  assert.ok(ui.$('.bt-intent-cover .bt-intent-item'))
  assert.ok(ui.$('.bt-settings-main'), 'the page stays underneath')
  await ui.escape()
  assert.equal(ui.$('.bt-intent-cover'), null)
  assert.equal(ui.$('.bt-intent-input').value, '')
  assert.equal(ui.closed(), 0)
  await ui.escape()
  assert.equal(ui.closed(), 1)
})

test('themes are picked by how they look, right in the list', async () => {
  const ui = await open()
  await ui.type('theme')
  await ui.wait(220)
  assert.ok(ui.text('.bt-intent-item .bt-look-theme').length > 1)
  await ui.click('.bt-intent-item .bt-look-theme:not([data-on])')
  assert.equal(typeof ui.saved[0]?.theme, 'string')
})

test('a proxy address shows that it also switches the proxy to it, and Undo takes both back', async (t) => {
  let proxy = { mode: 'system', url: 'http://old.test:8080', bypass: 'localhost' }
  globalThis.dsBotApp = { dataLocation: async () => ({ path: '/data' }), proxy: { get: async () => ({ ...proxy }), set: async (next) => { proxy = { ...next }; return next } } }
  t.after(() => { delete globalThis.dsBotApp })
  const ui = await open({ page: 'general', plan: () => ({ items: [{ id: 'network-proxy-address', value: 'http://new.test:7890' }], note: '' }) })
  const pageMode = () => ui.$('.bt-set-network [aria-pressed=true]')?.textContent
  assert.equal(pageMode(), 'System')
  await ui.type('use new.test:7890')
  await ui.enter()
  assert.equal(ui.text('.bt-intent-item').length, 2)
  assert.match(ui.text('.bt-intent-apply')[0], /2/)
  // Changed somewhere else meanwhile: neither saving nor undoing takes it back.
  proxy.bypass = 'localhost, .lan'
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(proxy, { mode: 'custom', url: 'http://new.test:7890', bypass: 'localhost, .lan' })
  await ui.wait(20)
  assert.equal(pageMode(), 'Custom', 'the page below reads the saved value')
  await ui.click('.bt-intent-said button')
  assert.deepEqual(proxy, { mode: 'system', url: 'http://old.test:8080', bypass: 'localhost, .lan' })
})

test('the Enter that asked cannot agree, however slow the plan is to draw', async () => {
  const now = Date.now
  const ui = await open({ plan: () => { Date.now = () => now() + 5_000; return DARK_16() } })
  try {
    await ui.type('dark, bigger text')
    await ui.enter()
    assert.equal(ui.phase(), 'plan')
    await ui.enter()
    assert.deepEqual(ui.saved, [])
  } finally { Date.now = now }
})

test('a row whose setting is gone leaves the list, not the window', async () => {
  const ui = await open({ roster: makeRoster({ prefs: { layout: 'flat', appearance: {} } }), plan: () => ({ items: [{ id: 'layout' }, { id: 'text-width' }], note: '' }) })
  await ui.type('message layout and its width')
  await ui.enter()
  assert.equal(ui.text('.bt-intent-item').length, 2)
  await ui.click('.bt-intent-item button:not([aria-pressed=true])')
  assert.equal(ui.prefs().layout, 'bubble')
  assert.equal(ui.text('.bt-intent-item').length, 1)
})

test('a letter typed anywhere goes to the input, but not from a field, an open menu or a shortcut', async () => {
  const ui = await open()
  await ui.click('.bt-intent-go')
  const input = ui.$('.bt-intent-input')
  assert.equal(window.document.activeElement, input, 'the button that opened the pages hands the keyboard back')
  const key = (target, init) => act(async () => { target.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'a', bubbles: true, cancelable: true, ...init })) })
  const away = () => act(async () => { input.blur() })
  await away()
  await key(window.document.body)
  assert.equal(window.document.activeElement, input)
  for (const init of [{ metaKey: true }, { ctrlKey: true }, { key: ' ' }, { key: 'Tab' }]) {
    await away()
    await key(window.document.body, init)
    assert.notEqual(window.document.activeElement, input, JSON.stringify(init))
  }
  const item = ui.$('.bt-settings-item')
  item.setAttribute('aria-haspopup', 'menu')
  item.setAttribute('aria-expanded', 'true')
  await key(item)
  assert.notEqual(window.document.activeElement, input, 'an open menu keeps its own letters')
})

test('the arrows walk from the input down the rows and back', async () => {
  const ui = await open({ page: 'appearance' })
  const key = name => act(async () => { window.document.activeElement.dispatchEvent(new window.KeyboardEvent('keydown', { key: name, bubbles: true, cancelable: true })) })
  ui.$('.bt-intent-input').focus()
  await ui.type('providers')
  await ui.wait(220)
  await key('ArrowDown')
  assert.ok(window.document.activeElement.closest('.bt-intent-item'))
  await key('ArrowUp')
  assert.equal(window.document.activeElement, ui.$('.bt-intent-input'))
})

test('a theme color changes a copy of a built-in theme, and the old color back drops the copy', async () => {
  const saved = []
  const actions = { setPrefs: async (patch) => { saved.push(patch) } }
  const control = settingControls({ roster: makeRoster({ prefs: {} }), actions }).get('colors-sidebar')
  await saveChanges([{ control, value: '#112233' }])
  const copy = saved[0].theme
  assert.match(copy, /^my-/)
  assert.equal(saved[0].themes[copy].light.sidebar, '#112233')
  await saveChanges([{ control, value: control.value }])
  assert.deepEqual(saved[1], { theme: 'deepseek', themes: { [copy]: null } })
})

test('what lives outside the team settings has its control only where it can be saved', () => {
  const roster = makeRoster()
  const ids = device => [...settingControls({ roster, actions: { setOwnAppAutoUpdate() {}, setOwnAppUpdateChannel() {} }, device }).keys()]
  const outside = ['network', 'notifications', 'auto-update', 'update-channel', 'privacy-usage', 'privacy-errors']
  assert.deepEqual(outside.filter(id => ids({}).includes(id)), [])
  const device = { proxy: { value: { mode: 'system', url: '', bypass: '' } }, notify: { on: false }, updates: { autoUpdate: true, channel: 'alpha' }, telemetry: { value: { noticeAccepted: false, usage: true } } }
  assert.deepEqual(outside.filter(id => !ids(device).includes(id)), [])
  assert.equal(ids({ telemetry: { value: { envDisabled: true } } }).includes('privacy-usage'), false)
})

test('turning one kind of report on before the notice was answered leaves the other off', async () => {
  const sent = []
  const telemetry = { value: { noticeAccepted: false, usage: true, errors: true }, save: async (patch) => { sent.push(patch) } }
  const control = settingControls({ roster: makeRoster(), actions: {}, device: { telemetry } }).get('privacy-errors')
  assert.equal(control.value, false, 'nothing is sent before the answer, so nothing reads as on')
  await saveChanges([{ control, value: true }])
  assert.deepEqual(sent, [{ usage: false, errors: true, noticeAccepted: true }])
})

test('values name their setting too: a mode, a theme, several at once', () => {
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true }
  const ids = text => previewRows(text, context, intentCatalog(context)).map(row => row.id)
  assert.equal(ids('dark')[0], 'color-mode')
  assert.ok(ids('compact').includes('density'))
  assert.equal(ids('moonlight')[0], 'theme-picker')
  assert.deepEqual(planRows([{ id: 'nothing-like-it', value: 1 }], intentCatalog(context)), [])
})

test('a read-only window shows the plan but saves nothing', async () => {
  const ui = await open({ plan: DARK_16, roster: makeRoster({ readOnly: true }) })
  await ui.type('dark')
  await ui.enter()
  await ui.wait(400)
  await ui.enter()
  assert.deepEqual(ui.saved, [])
  assert.equal(ui.$('.bt-intent-apply').disabled, true)
})

test('the model reads every setting once, with its value, but never a password in one', () => {
  const proxy = { value: { mode: 'custom', url: 'http://me:hunter2secret@proxy.test:8080', bypass: '' }, save() {} }
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true, device: { proxy } }
  const specs = intentSpecs(intentCatalog(context))
  assert.equal(new Set(specs.map(spec => spec.id)).size, specs.length)
  assert.equal(specs.find(spec => spec.id === 'font-size').value, 14)
  assert.equal('value' in specs.find(spec => spec.id === 'network-proxy-address'), false)
  assert.doesNotMatch(JSON.stringify(specs), /hunter2/)
  assert.ok(specs.some(spec => spec.kind === 'open'))
})

test('every clause of a long sentence gets its own row', () => {
  const context = { roster: makeRoster(), actions: {}, extra: [], hasSurface: true, pageAvailable: () => true }
  const ids = previewRows('font size, show thinking', context, intentCatalog(context)).map(row => row.id)
  assert.deepEqual(ids, ['font-size', 'show-thinking'])
})

test('one refused batch leaves the others saved', async () => {
  const control = (id, key, save) => ({ id, part: value => ({ [id]: value }), batch: { key, save } })
  const seen = []
  const good = async (parts) => { seen.push(parts) }
  const { saved, failed } = await saveChanges([
    { control: control('a', 'prefs', good), value: 1 }, { control: control('c', 'bot', async () => { throw new Error('no') }), value: 3 }, { control: control('b', 'prefs', good), value: 2 },
  ])
  assert.deepEqual(seen, [[{ a: 1 }, { b: 2 }]])
  assert.deepEqual([saved.map(({ control: { id } }) => id), failed.map(({ control: { id }, message }) => [id, message])], [['a', 'b'], [['c', 'no']]])
})

test('the rim map bends only the edge, toward the middle', () => {
  const { width, height, data } = drawRimMap(200, 80, 30)
  const at = (x, y) => Array.from(data.subarray((y * width + x) * 4, (y * width + x) * 4 + 2))
  assert.deepEqual([width, height], [100, 40])
  assert.deepEqual(at(50, 20), [128, 128])
  assert.ok(at(0, 20)[0] > 128 && at(99, 20)[0] < 128)
  assert.ok(at(50, 0)[1] > 128 && at(50, 39)[1] < 128)
})
