// Non-abort rollback failure during Settings import:
// When copyThroughStage fails with a regular IO error (signal.aborted === false) AND rollback
// also fails, ImportFlow must return { outcome: 'gone', rollbackError } without showing the
// importFailed card ("original team is unchanged"), and runImportFromSettings must show an
// error dialog containing restoreErrors/backupPaths/journalPath and quit WITHOUT relaunching
// into a damaged/partially replaced data directory.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { disk } from '../src/copy-tree.mjs'
import { state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startAct, startApp, startState, startWindows, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-rollback-failed-'))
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

test('Settings import shows rollback details and skips relaunch when non-abort rollback fails', async (t) => {
  let targetBotPath
  const realRename = disk.promises.rename
  // Install rename spy before startApp() imports main.mjs -> import.mjs.
  t.mock.method(disk.promises, 'rename', async (src, dst) => {
    if (targetBotPath !== undefined && typeof src === 'string' && src.includes('.import-') && dst === targetBotPath) {
      throw Object.assign(new Error('simulated swap EBUSY'), { code: 'EBUSY' })
    }
    if (targetBotPath !== undefined && typeof src === 'string' && src.includes('bot-backup-') && dst === targetBotPath) {
      throw Object.assign(new Error('simulated restore EPERM'), { code: 'EPERM' })
    }
    return realRename(src, dst)
  })
  t.after(() => {
    t.mock.restoreAll()
    rmSync(home, { recursive: true, force: true })
  })

  const { home: dataDir } = await startApp()
  targetBotPath = join(dataDir, 'bot')
  write(join(dataDir, 'bot', 'state.json'), JSON.stringify({
    bots: { current1: { id: 'current1', name: 'ExistingBot' } },
    rooms: {},
  }))

  hostState.release()
  await waitFor(() => window() != null, 'create team window')
  await handOff()

  const win = window()
  win.webContents.mainFrame.url = win.url
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }

  const importRun = state.ipc.get('ds-bot:import-team')(event)
  await waitFor(() => windowCards(win).length === 1, 'show confirmation card')
  answerCard(0, win)

  // Wait for ImportFlow's import card on the start window and confirm copy.
  await waitFor(() => startWindows().length >= 2 && startState()?.card?.kind === 'import', 'show import card')
  const startWin = startWindows().at(-1)
  await startAct('answer', 'copy')

  await waitFor(() => state.quits >= 1, 'quit after rollback failure')
  assert.equal(await importRun, true)

  const sentCards = startWin.webContents.sent
    .filter(msg => msg.channel === 'start:state')
    .map(msg => msg.args[0]?.card)
  assert.equal(sentCards.some(card => card?.kind === 'importFailed'), false, 'must not show importFailed card on rollback failure')
  assert.equal(state.relaunches.length, 0, 'must not silently relaunch after rollback failure')
  assert.equal(state.dialogs.length, 1, 'error dialog shown for rollback failure')
  const [box] = state.dialogs
  assert.equal(box.type, 'error')
  assert.match(box.detail, /simulated restore EPERM/, 'dialog detail includes restore error')
  assert.match(box.detail, /Backup:.*bot-backup-/, 'dialog detail includes backup path')
  assert.match(box.detail, /Journal:.*\.import-journal-/, 'dialog detail includes journal path')
})
