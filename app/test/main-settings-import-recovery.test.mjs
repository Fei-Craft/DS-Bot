// Uncaught error recovery in runImportFromSettings:
// If the copying IIFE throws outside ImportFlow's #copyLoop catch (for example, teamInUse's
// statSync throws EPERM during #startCheck() on flow.run() entry), runImportFromSettings catches
// it, relaunches cleanly into the untouched team, and calls app.quit() rather than leaving the
// app stuck with a hidden about:blank window and stopped Host.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { disk } from '../src/copy-tree.mjs'
import { state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startApp, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-recovery-'))
const dsh = join(home, 'dsh')
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = dsh
delete process.env.DS_BOT_HOME
delete process.env.DS_BOT_WORKSPACE

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
write(join(dsh, 'bot', 'state.json'), JSON.stringify({
  bots: { b1: { id: 'b1', name: 'Chief' } },
  rooms: {},
}))

await installHooks()

test('Settings import recovers with relaunch and quit when copying throws an uncaught error', async (t) => {
  const sourceLock = join(dsh, 'bot', 'state.lock')
  let throwOnSourceLock = false
  const realStatSync = disk.statSync
  // Install the spy before startApp() imports main.mjs -> import.mjs so destructured statSync captures it.
  t.mock.method(disk, 'statSync', (path, ...rest) => {
    if (throwOnSourceLock && path === sourceLock) {
      throw Object.assign(new Error('simulated lock EPERM'), { code: 'EPERM' })
    }
    return realStatSync(path, ...rest)
  })
  t.after(() => {
    t.mock.restoreAll()
    rmSync(home, { recursive: true, force: true })
  })

  const { home: dataDir } = await startApp()
  write(join(dataDir, 'bot', 'state.json'), JSON.stringify({
    bots: { current1: { id: 'current1', name: 'BlankTeamBot' } },
    rooms: {},
  }))

  hostState.release()
  await waitFor(() => window() != null, 'create team window')
  await handOff()

  const win = window()
  win.webContents.mainFrame.url = win.url
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }

  throwOnSourceLock = true
  const importRun = state.ipc.get('ds-bot:import-team')(event)
  await waitFor(() => windowCards(win).length === 1, 'show confirmation card')
  answerCard(0, win)

  await waitFor(() => state.relaunches.length === 1, 'relaunch cleanly after uncaught copying error')
  assert.equal(await importRun, true)
  assert.ok(state.quits >= 1, 'app.quit called after recovery')
})
