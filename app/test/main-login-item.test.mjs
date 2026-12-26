// Launch-at-login preferences reconcile on startup in bootPrimaryInstance, persist in
// userData/login-item-prefs.json, update live over IPC, and enforce assertWindow access checks.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()

const xdgConfigHome = join(paths.root, 'xdg-config')
if (process.platform === 'linux') {
  assert.equal(process.env.XDG_CONFIG_HOME, xdgConfigHome, 'fake-electron isolates Linux XDG_CONFIG_HOME under paths.root')
}

const winEvent = (win) => {
  win.webContents.mainFrame.url = win.url
  return { sender: win.webContents, senderFrame: win.webContents.mainFrame }
}

test('saved login-item preference reconciles on startup, updates live over IPC, and rejects unauthorized callers', async () => {
  mkdirSync(paths.userData, { recursive: true })
  writeFileSync(join(paths.userData, 'login-item-prefs.json'), JSON.stringify({ openAtLogin: true }))

  await startApp()
  await waitFor(() => window() !== undefined, 'open the window')
  await waitFor(() => state.tray !== undefined, 'build the tray')
  const win = window()
  hostState.release()
  await handOff()

  const desktopFile = join(xdgConfigHome, 'autostart', 'dsbot.desktop')
  if (process.platform === 'linux') {
    assert.equal(existsSync(desktopFile), true, 'startup reconcile created Linux XDG autostart entry')
    const entry = readFileSync(desktopFile, 'utf8')
    assert.match(entry, /^Exec=/mu)
  } else {
    assert.ok(
      state.loginItemCalls.some(call => call.method === 'set' && call.settings?.openAtLogin === true),
      'startup reconcile applied setLoginItemSettings({ openAtLogin: true })',
    )
  }

  // IPC get reports live enabled state.
  const initial = await state.ipc.get('ds-bot:login-item-get')(winEvent(win))
  assert.deepEqual(initial, { enabled: true, supported: true, reason: null })

  // IPC set(false) disables OS autostart and updates login-item-prefs.json.
  const disabled = await state.ipc.get('ds-bot:login-item-set')(winEvent(win), false)
  assert.deepEqual(disabled, { enabled: false, supported: true, reason: null })
  assert.deepEqual(JSON.parse(readFileSync(join(paths.userData, 'login-item-prefs.json'), 'utf8')), { openAtLogin: false })
  if (process.platform === 'linux') {
    assert.equal(existsSync(desktopFile), false, 'Linux XDG autostart entry removed on disable')
  } else {
    assert.equal(state.loginItemSettings.openAtLogin, false)
  }

  // IPC set(true) re-enables OS autostart and persists true with lastExecPath.
  const enabled = await state.ipc.get('ds-bot:login-item-set')(winEvent(win), true)
  assert.deepEqual(enabled, { enabled: true, supported: true, reason: null })
  const savedAfterEnable = JSON.parse(readFileSync(join(paths.userData, 'login-item-prefs.json'), 'utf8'))
  assert.equal(savedAfterEnable.openAtLogin, true)
  assert.equal(typeof savedAfterEnable.lastExecPath, 'string')
  assert.ok(savedAfterEnable.lastExecPath.length > 0)
  if (process.platform === 'linux') {
    assert.equal(existsSync(desktopFile), true, 'Linux XDG autostart entry re-created on enable')
  } else {
    assert.equal(state.loginItemSettings.openAtLogin, true)
  }

  // Non-boolean input is rejected.
  assert.throws(
    () => state.ipc.get('ds-bot:login-item-set')(winEvent(win), 'true'),
    /must be a boolean/,
  )

  // Unauthorized / non-window IPC callers are rejected by assertWindow.
  const rogueEvent = { sender: {}, senderFrame: { url: 'https://evil.example', parent: null } }
  assert.throws(() => state.ipc.get('ds-bot:login-item-get')(rogueEvent))
  assert.throws(() => state.ipc.get('ds-bot:login-item-set')(rogueEvent, false))

  // Unpackaged mode reports unsupported without throwing.
  state.packaged = false
  assert.deepEqual(
    await state.ipc.get('ds-bot:login-item-get')(winEvent(win)),
    { enabled: false, supported: false, reason: 'unpackaged' },
  )
  state.packaged = true
})

test('the app ends cleanly', async () => {
  app.quit()
  await waitFor(() => state.tray.destroyed === true, 'take the tray away')
})
