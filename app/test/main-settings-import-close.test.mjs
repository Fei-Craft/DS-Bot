// Post-startup team import from Settings: closing the start window after confirming import
// cancels the import without mutating the existing team and relaunches back into it.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startApp, startState, startWindows, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-close-'))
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

test('Settings Locations import relaunches into the untouched team when the user closes the start window', async () => {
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

  // Workspace updated via a non-desktop browser client syncs back from Host over private IPC.
  const updatedWorkspace = join(home, 'browser-updated-workspace')
  mkdirSync(updatedWorkspace, { recursive: true })
  hostState.emitFromHost({ type: 'ds-bot:team-workspace-changed', path: updatedWorkspace })
  assert.equal(JSON.parse(readFileSync(join(paths.userData, 'locations.json'), 'utf8')).workspace, updatedWorkspace)

  // If writing locations.json fails (e.g. read-only userData / EISDIR), the IPC listener must not throw.
  const locationsPath = join(paths.userData, 'locations.json')
  const savedLocationsText = readFileSync(locationsPath, 'utf8')
  const failingWorkspace = join(home, 'browser-updated-workspace-readonly')
  mkdirSync(failingWorkspace, { recursive: true })
  const origUserData = paths.userData
  paths.userData = join(locationsPath, 'not-a-dir')
  try {
    assert.doesNotThrow(() => {
      hostState.emitFromHost({ type: 'ds-bot:team-workspace-changed', path: failingWorkspace })
    })
  } finally {
    paths.userData = origUserData
  }
  assert.equal(readFileSync(locationsPath, 'utf8'), savedLocationsText)
  hostState.emitFromHost({ type: 'ds-bot:team-workspace-changed', path: updatedWorkspace })

  const importRun = state.ipc.get('ds-bot:import-team')(event, workspace)
  await waitFor(() => windowCards(win).length === 1, 'show confirmation card')
  answerCard(0, win)

  await waitFor(() => startWindows().length >= 2 && startState()?.card?.kind === 'import', 'open start window with import card')
  // Closing the start window emits 'closed' -> onClose, canceling Settings import and relaunching
  // back into the untouched team. While settingsImporting is still active, a second-instance
  // probe must not reveal the hidden about:blank main window.
  startWindows().at(-1).destroy()
  app.emit('second-instance', {}, [], '', {})
  assert.equal(win.isVisible(), false, 'must not expose hidden about:blank mainWindow during settingsImporting')
  assert.equal(await importRun, true)

  assert.equal(state.relaunches.length, 1, 'relaunches cleanly back into the untouched team')
  assert.ok(state.quits >= 1, 'quits after scheduling relaunch')
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'bot', 'state.json'), 'utf8')).bots.current1.name, 'BlankTeamBot')
  assert.deepEqual(readdirSync(dataDir).filter(name => name.startsWith('bot-backup-')), [])
})
