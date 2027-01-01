// Post-startup team import from Settings: if OS session shutdown arrives before copying finishes,
// runImportFromSettings must not schedule relaunchSelf() after the copy completes.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { powerMonitor, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startAct, startApp, startState, startWindows, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-shutdown-'))
const dsh = join(home, 'dsh')
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = dsh
delete process.env.DS_BOT_HOME
delete process.env.DS_BOT_WORKSPACE

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
write(join(dsh, 'bot', 'state.json'), JSON.stringify({
  bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1' } },
  rooms: {},
}))
write(join(dsh, 'sessions', 'g', 's1', 'notes.txt'), 'one')

await installHooks()

test('Settings Locations import skips relaunch when session is ending on copied outcome', async () => {
  const { home: dataDir, workspace } = await startApp()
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

  const importRun = state.ipc.get('ds-bot:import-team')(event, workspace)
  await waitFor(() => windowCards(win).length === 1, 'show confirmation card')
  answerCard(0, win)

  await waitFor(() => startWindows().length >= 2 && startState()?.card?.kind === 'import', 'open start window with import card')
  // OS session shutdown sets shell.isSessionEnding() without aborting copyAbort,
  // so flow.run() finishes with outcome 'copied' and must exit without relaunching.
  if (process.platform === 'win32') win.emit('session-end')
  else powerMonitor.emit('shutdown')
  await startAct('answer', 'copy')
  assert.equal(await importRun, true)

  assert.equal(state.relaunches.length, 0, 'does not relaunch while OS session is ending')
  assert.ok(state.quits >= 1, 'quits cleanly after copy completes')
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'bot', 'state.json'), 'utf8')).bots.b1.name, 'Chief')
  assert.equal(readdirSync(dataDir).filter(name => name.startsWith('bot-backup-')).length, 1)
})
