import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'

const PRELOAD_SOURCE = readFileSync(new URL('../src/side-app-preload.cjs', import.meta.url), 'utf8')
const ORIGIN = 'http://127.0.0.1:43117'

function mount({ argv = [`--ds-bot-side-app=${ORIGIN}`], location = { origin: ORIGIN, pathname: '/side-app.html' }, answers = {} } = {}) {
  const ipcRenderer = new EventEmitter()
  const invoked = []
  ipcRenderer.invoke = async (channel, value) => { invoked.push([channel, value]); return answers[channel] ?? { channel, value } }
  const exposed = {}
  runInNewContext(PRELOAD_SOURCE, {
    process: { argv: ['electron', ...argv] },
    require(name) {
      if (name === 'electron') return { contextBridge: { exposeInMainWorld: (name_, api) => { exposed[name_] = api } }, ipcRenderer }
      throw new Error(`unexpected require ${name}`)
    },
    location,
  })
  return { api: exposed.dsBotSideApp, ipcRenderer, invoked }
}

test('the Side App page gets a bridge of its own and no other window does', () => {
  assert.equal(typeof mount().api, 'object')
  // The team window's own arguments and every other page stay without it.
  assert.equal(mount({ argv: [`--ds-bot-origin=${ORIGIN}`] }).api, undefined)
  assert.equal(mount({ location: { origin: ORIGIN, pathname: '/' } }).api, undefined)
  assert.equal(mount({ location: { origin: 'https://example.com', pathname: '/side-app.html' } }).api, undefined)
  assert.equal(mount({ argv: [] }).api, undefined)
})

test('the bridge offers ready, snapshots, one action and close, and nothing else', () => {
  const { api } = mount()
  assert.deepEqual(Object.keys(api).sort(), ['act', 'close', 'onSnapshot', 'ready'])
})

test('ready and close are one request each to the main process', async () => {
  const { api, invoked } = mount()
  await api.ready()
  await api.close()
  assert.deepEqual(invoked.map(([channel]) => channel), ['ds-bot:side-app-ready', 'ds-bot:side-app-close'])
})

test('an action goes to the main process by name and arguments', async () => {
  const { api, invoked } = mount()
  // The preload runs in its own context, so its objects are compared field by field.
  await api.act('draftInsert', ['session-1', 'text'])
  assert.equal(invoked.at(-1)[0], 'ds-bot:side-app-action')
  assert.equal(invoked.at(-1)[1].name, 'draftInsert')
  assert.deepEqual([...invoked.at(-1)[1].args], ['session-1', 'text'])
  // No arguments is still an action, with an empty list.
  await api.act('closePanel')
  assert.equal(invoked.at(-1)[1].name, 'closePanel')
  assert.deepEqual([...invoked.at(-1)[1].args], [])
})

test('every request after ready carries the number of the window it runs in', async () => {
  const { api, invoked } = mount({ answers: { 'ds-bot:side-app-ready': { generation: 7 } } })
  // Before the main process answered, the page has no window number to show.
  await api.act('closePanel')
  assert.equal(invoked.at(-1)[1].generation, null)
  await api.ready()
  await api.act('draftInsert', ['session-1', 'text'])
  assert.equal(invoked.at(-1)[1].generation, 7)
  await api.close()
  assert.equal(invoked.at(-1)[1].generation, 7)
})

test('an action name or argument list outside the bridge is refused before it is sent', async () => {
  const { api, invoked } = mount()
  for (const name of ['', 'draft insert', '__proto__', 'a'.repeat(65), 42, null, undefined, {}]) {
    await assert.rejects(() => api.act(name, []), /Unknown action/)
  }
  await assert.rejects(() => api.act('draftInsert', new Array(17).fill(0)), /Too many arguments/)
  await assert.rejects(() => api.act('draftInsert', 'text'), /Too many arguments/)
  assert.deepEqual(invoked, [], 'nothing reached the main process')
})

test('snapshots carry the window number, and a message without one is dropped', () => {
  const { api, ipcRenderer } = mount()
  const seen = []
  const off = api.onSnapshot((generation, payload) => seen.push([generation, payload]))
  ipcRenderer.emit('ds-bot:side-app-snapshot', {}, { generation: 3, payload: { pane: { id: 'b1' } } })
  ipcRenderer.emit('ds-bot:side-app-snapshot', {}, null)
  ipcRenderer.emit('ds-bot:side-app-snapshot', {}, { payload: {} })
  ipcRenderer.emit('ds-bot:side-app-snapshot', {}, { generation: 'x', payload: {} })
  assert.deepEqual(seen, [[3, { pane: { id: 'b1' } }]])
  off()
  ipcRenderer.emit('ds-bot:side-app-snapshot', {}, { generation: 4, payload: {} })
  assert.equal(seen.length, 1, 'a listener that unsubscribed hears nothing more')
  // A snapshot listener that is not a function is refused without throwing.
  assert.equal(typeof api.onSnapshot('nope'), 'function')
})
