// Post-startup team import from Settings -> General -> Locations: status IPC reports the
// detected DeepSeek Harness team, canceling the in-window confirmation leaves the Host and
// existing team untouched, and confirming stops the Host, runs ImportFlow on the start window,
// backs up the prior bot folder, copies the DSH team, and relaunches cleanly.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { answerCard, handOff, startAct, startApp, startState, startWindows, waitFor, window, windowCards } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-settings-import-home-'))
const dsh = join(home, 'dsh')
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = dsh
delete process.env.DS_BOT_HOME
delete process.env.DS_BOT_WORKSPACE

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
write(join(dsh, 'bot', 'state.json'), JSON.stringify({
  bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1' }, b2: { id: 'b2', name: 'Writer', sessionId: 's2' } },
  rooms: { r1: { id: 'r1', name: 'Editorial' } },
}))
write(join(dsh, 'sessions', 'g', 's1', 'notes.txt'), 'one')
write(join(dsh, 'sessions', 'g', 's2', 'notes.txt'), 'two')
write(join(dsh, 'bot', 'workspace', 'draft.md'), 'work')

await installHooks()

test('Settings Locations import status, confirmation cancel, and full backup + ImportFlow + relaunch lifecycle', async () => {
  const { home: dataDir, workspace } = await startApp()
  write(join(dataDir, 'bot', 'state.json'), JSON.stringify({
    bots: { current1: { id: 'current1', name: 'BlankTeamBot' } },
    rooms: {},
  }))
  hostState.release()
  await waitFor(() => window() != null, 'create team window')

  const win = window()
  win.webContents.mainFrame.url = win.url
  const event = { sender: win.webContents, senderFrame: win.webContents.mainFrame }

  // 0. Reject import while the start window is still open before hand-off completes.
  assert.equal(await state.ipc.get('ds-bot:import-team')(event, workspace), false)
  assert.equal(windowCards(win).length, 0)

  await handOff()

  // 1. Read-only import status reports the detected DSH team, but ignores a symlink alias or nested DSH_HOME inside dataDir.
  const dataAlias = join(home, 'dsh-alias-to-data')
  symlinkSync(dataDir, dataAlias, process.platform === 'win32' ? 'junction' : 'dir')
  process.env.DSH_HOME = dataAlias
  try {
    assert.deepEqual(await state.ipc.get('ds-bot:import-status')(event), { available: false, fixed: false })
    assert.equal(await state.ipc.get('ds-bot:import-team')(event, workspace), false)
  } finally {
    process.env.DSH_HOME = dsh
    rmSync(dataAlias, { recursive: true, force: true })
  }

  const nestedDsh = join(dataDir, 'bot', 'nested-dsh')
  write(join(nestedDsh, 'bot', 'state.json'), JSON.stringify({ bots: { n1: { id: 'n1', name: 'Nested' } }, rooms: {} }))
  process.env.DSH_HOME = nestedDsh
  try {
    assert.deepEqual(await state.ipc.get('ds-bot:import-status')(event), { available: false, fixed: false })
    assert.equal(await state.ipc.get('ds-bot:import-team')(event, workspace), false)
  } finally {
    process.env.DSH_HOME = dsh
    rmSync(nestedDsh, { recursive: true, force: true })
  }

  // 1b. importStatus aligns with resolveImportWorkspace when places.workspace is rejected
  // (e.g. an ancestor of Electron userData or a non-allowlisted subfolder of dataDir).
  const userDataParent = dirname(state.paths.userData)
  state.ipc.get('ds-bot:team-workspace')(event, userDataParent)
  assert.deepEqual(await state.ipc.get('ds-bot:import-status')(event), { available: false, fixed: false, reason: 'workspace' })
  assert.equal(await state.ipc.get('ds-bot:import-team')(event), false)

  state.ipc.get('ds-bot:team-workspace')(event, join(dataDir, 'sessions'))
  assert.deepEqual(await state.ipc.get('ds-bot:import-status')(event), { available: false, fixed: false, reason: 'workspace' })
  assert.equal(await state.ipc.get('ds-bot:import-team')(event), false)

  state.ipc.get('ds-bot:team-workspace')(event, join(dataDir, 'bot', 'workspace'))
  assert.deepEqual(await state.ipc.get('ds-bot:import-status')(event), { available: false, fixed: false, reason: 'workspace' })
  assert.equal(await state.ipc.get('ds-bot:import-team')(event), false)

  state.ipc.get('ds-bot:team-workspace')(event, workspace)
  const status = await state.ipc.get('ds-bot:import-status')(event)
  assert.deepEqual(status, { available: true, from: dsh, bots: 2, rooms: 1, fixed: false })

  // 2. Canceling the in-window confirmation leaves the existing team and Host untouched.
  const cancelledRun = state.ipc.get('ds-bot:import-team')(event, workspace)
  await waitFor(() => windowCards(win).length === 1, 'show confirmation card')
  const confirmCard = windowCards(win).at(-1)
  assert.equal(confirmCard.buttons.length, 2)
  assert.equal(confirmCard.cancel, 1)
  answerCard(1, win)
  assert.equal(await cancelledRun, false)
  assert.equal(state.relaunches.length, 0)
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'bot', 'state.json'), 'utf8')).bots.current1.name, 'BlankTeamBot')

  // 3. Confirming ignores renderer-supplied workspace (e.g. ~/.dsh/sessions), stops the Host,
  // opens the start window, runs ImportFlow, waits on target dataDir state.lock, backs up bot/,
  // copies to places.workspace, and relaunches.
  const targetLock = join(dataDir, 'bot', 'state.lock')
  write(targetLock, JSON.stringify({ pid: process.pid, at: Date.now() }))
  const hostileWorkspace = join(dsh, 'sessions')
  const importRun = state.ipc.get('ds-bot:import-team')(event, hostileWorkspace)
  await waitFor(() => windowCards(win).length === 2, 'show second confirmation card')
  answerCard(0, win)

  await waitFor(() => startWindows().length >= 2 && startState()?.card?.kind === 'import', 'open start window with import card')
  assert.equal(win.visible, false, 'main window hidden during import')
  assert.equal(startState().done.includes('data'), true, 'data phase marked done so import card does not wait on arc 0')
  assert.equal(startState().card.bots, 2)
  assert.equal(startState().card.groups, 1)

  // Pick is disabled during Settings import and must not trigger a restart or leave the import card.
  await startAct('pick')
  assert.equal(startState().card.kind, 'import')
  assert.equal(state.relaunches.length, 0)

  await startAct('answer', 'copy')
  await waitFor(() => startState()?.card?.kind === 'inUse', 'show inUse card while target dataDir is locked')
  rmSync(targetLock, { force: true })

  await waitFor(() => state.relaunches.length === 1, 'relaunch after copying team')
  assert.equal(await importRun, true)

  // Verify the imported team is active, hostile IPC workspace was never written, and prior bot folder was backed up.
  const newState = JSON.parse(readFileSync(join(dataDir, 'bot', 'state.json'), 'utf8'))
  assert.equal(newState.bots.b1.name, 'Chief')
  assert.equal(newState.bots.b2.name, 'Writer')
  assert.ok(existsSync(join(dataDir, 'bot', 'imported.json')), 'imported.json written')
  assert.ok(existsSync(join(workspace, 'draft.md')), 'workspace files copied to main places.workspace')
  assert.equal(existsSync(join(hostileWorkspace, 'draft.md')), false, 'renderer-supplied workspace inside DSH_HOME untouched')

  const backups = readdirSync(dataDir).filter(name => name.startsWith('bot-backup-'))
  assert.equal(backups.length, 1, 'previous bot folder archived')
  const backedUpState = JSON.parse(readFileSync(join(dataDir, backups[0], 'state.json'), 'utf8'))
  assert.equal(backedUpState.bots.current1.name, 'BlankTeamBot')
})
