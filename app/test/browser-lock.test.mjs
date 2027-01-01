import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

test('preload exposes browser.setLocked(botId, locked) over ds-bot:browser-lock', async () => {
  const preloadSrc = readFileSync(new URL('../src/preload.cjs', import.meta.url), 'utf8')
  const ipc = new EventEmitter()
  const invoked = []
  ipc.invoke = async (...args) => { invoked.push(args); return true }
  ipc.send = () => {}
  let exposed
  const fakeElectron = {
    contextBridge: { exposeInMainWorld: (name, api) => { if (name === 'dsBotApp') exposed = api } },
    ipcRenderer: ipc,
  }
  const realRequire = createRequire(import.meta.url)
  const fakeRequire = id => (id === 'electron' ? fakeElectron : realRequire(id))
  const prevArgv = process.argv
  const prevLocation = globalThis.location
  const prevDoc = globalThis.document
  const prevWin = globalThis.window
  process.argv = [...prevArgv, '--ds-bot-origin=http://127.0.0.1:43117']
  globalThis.location = { origin: 'http://127.0.0.1:43117', href: 'http://127.0.0.1:43117/' }
  globalThis.document = { readyState: 'loading', addEventListener: () => {} }
  globalThis.window = { addEventListener: () => {} }
  try {
    new Function('require', 'process', preloadSrc)(fakeRequire, process)
  } finally {
    process.argv = prevArgv
    globalThis.location = prevLocation
    globalThis.document = prevDoc
    globalThis.window = prevWin
  }

  assert.equal(typeof exposed?.browser?.setLocked, 'function')
  await exposed.browser.setLocked('session-bot-1', true)
  await exposed.browser.setLocked('session-bot-1', false)
  await exposed.browser.setLocked('session-bot-1', undefined)
  assert.deepEqual(invoked, [
    ['ds-bot:browser-lock', 'session-bot-1', true],
    ['ds-bot:browser-lock', 'session-bot-1', false],
    ['ds-bot:browser-lock', 'session-bot-1', false],
  ])
})

test('main.mjs registers ds-bot:browser-lock guarded by assertWindow and routes to botViews.setLocked', async (t) => {
  t.after(() => { app.quit() })
  await startApp({ acknowledged: false })
  await waitFor(() => window() !== undefined, 'open the team window')
  hostState.release()
  await handOff()

  const handler = state.ipc.get('ds-bot:browser-lock')
  assert.equal(typeof handler, 'function')
  const win = window()
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }
  assert.equal(handler(event, 'session-7e90ddf9-38a7-4c6c-b37a-1c445f771234', true), true)
  assert.equal(handler(event, 'session-7e90ddf9-38a7-4c6c-b37a-1c445f771234', false), true)
  assert.throws(() => handler({ sender: {}, senderFrame: { url: 'https://evil.example/' } }, 'x', true), /rejected IPC from an unknown page/u)
})

test('main.mjs clears stale locks on renderer gone, main-frame navigation, and host teardown without clobbering locks on IPC.ready', () => {
  const src = readFileSync(new URL('../src/main.mjs', import.meta.url), 'utf8')
  const gone = src.match(/contents\.on\('render-process-gone',[\s\S]*?\n  \}\)/)?.[0] ?? ''
  assert.match(gone, /botViews\?\.resetLocks\?\.\(\)/)
  const nav = src.match(/contents\.on\('did-start-navigation',[\s\S]*?\n  \}\)/)?.[0] ?? ''
  assert.match(nav, /botViews\?\.resetLocks\?\.\(\)/)
  // P1 #1 regression guard: IPC.ready from another renderer must not unconditionally wipe live locks.
  const ready = src.match(/ipcMain\.on\(IPC\.ready,[\s\S]*?\n  \}\)/)?.[0] ?? ''
  assert.doesNotMatch(ready, /botViews\?\.resetLocks\?\.\(\)/)
})
