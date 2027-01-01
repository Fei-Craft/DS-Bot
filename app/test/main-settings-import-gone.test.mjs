// Post-startup team import from Settings: when ImportFlow ends with outcome 'gone' via a
// non-abort path (e.g. card dismissed / unrecognized answer), the Host is already stopped and
// the main window is hidden, so the app must relaunch cleanly back into the untouched team.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startAct, startApp, startState, startWindows, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-gone-'))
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

test('Settings Locations import relaunches into the untouched team when ImportFlow returns gone without abort', async () => {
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
  // Answering with an unrecognized/empty value settles askCard without aborting copyAbort,
  // driving ImportFlow to return { outcome: 'gone' }.
  await startAct('answer', undefined)
  assert.equal(await importRun, true)

  assert.equal(state.relaunches.length, 1, 'relaunches cleanly back into the untouched team')
  assert.ok(state.quits >= 1, 'quits after scheduling relaunch')
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'bot', 'state.json'), 'utf8')).bots.current1.name, 'BlankTeamBot')
  assert.deepEqual(readdirSync(dataDir).filter(name => name.startsWith('bot-backup-')), [])
})
