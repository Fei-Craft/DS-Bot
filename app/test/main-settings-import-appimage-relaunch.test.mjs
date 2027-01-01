// Settings team import on Linux AppImage must relaunch via relaunchApp() using the persistent
// $APPIMAGE path rather than bare app.relaunch(), which targets process.execPath inside the
// ephemeral FUSE mount (/tmp/.mount_...) that unmounts on quit.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { paths, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startAct, startApp, startState, startWindows, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-appimage-'))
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

const origPlatform = process.platform
const origArgv = process.argv
const origAppImage = process.env.APPIMAGE
Object.defineProperty(process, 'platform', { value: 'linux', configurable: true })
process.env.APPIMAGE = '/opt/DS-Bot.AppImage'
process.argv = ['/tmp/.mount_DS-Bot123/ds-bot', '--ds-bot-flag', '--', 'extra']

test('Settings import relaunches through persistent $APPIMAGE with preserved args on Linux AppImage', async (t) => {
  t.after(() => {
    rmSync(home, { recursive: true, force: true })
    Object.defineProperty(process, 'platform', { value: origPlatform, configurable: true })
    process.argv = origArgv
    if (origAppImage === undefined) delete process.env.APPIMAGE
    else process.env.APPIMAGE = origAppImage
  })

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
  await startAct('answer', 'copy')
  await waitFor(() => state.relaunches.length === 1, 'relaunch after copying team')
  assert.equal(await importRun, true)

  assert.deepEqual(state.relaunches, [{
    execPath: '/opt/DS-Bot.AppImage',
    args: ['--ds-bot-flag', '--', 'extra'],
  }])
  const marker = JSON.parse(readFileSync(join(paths.userData, 'update-handoff.json'), 'utf8'))
  assert.equal(marker.reason, 'relaunch')
})
