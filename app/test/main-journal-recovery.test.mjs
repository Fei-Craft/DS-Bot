// Startup recovery: if a previous replace import was interrupted and left behind
// `.import-journal-*.json` + `bot-backup-*`, startup restores the original team before starting
// the Host.
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { state as hostState } from './helpers/fake-host-process.mjs'
import { handOff, startApp, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-startup-journal-recovery-'))
process.env.HOME = home
process.env.USERPROFILE = home
delete process.env.DSH_HOME
delete process.env.DS_BOT_HOME
delete process.env.DS_BOT_WORKSPACE

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }

await installHooks()

test('startup recovers interrupted import journal before booting the Host', async () => {
  const dataDir = join(home, 'data')
  const workspace = join(home, 'workspace')
  const backupBot = join(dataDir, 'bot-backup-2026-01-01')
  const journalPath = join(dataDir, '.import-journal-bot-backup-2026-01-01.json')
  write(join(backupBot, 'state.json'), JSON.stringify({ bots: { orig1: { id: 'orig1', name: 'RestoredTeam' } }, rooms: {} }))
  write(journalPath, JSON.stringify({
    status: 'in-progress',
    backupPath: backupBot,
    botBackedUp: true,
    botSwapped: false,
    sessions: [],
    keys: [],
  }))

  await startApp({ saved: { dataDir, workspace } })
  hostState.release()
  await waitFor(() => window() != null, 'create team window after journal recovery')
  await handOff()

  assert.equal(existsSync(journalPath), false, 'journal cleaned up after startup recovery')
  assert.equal(existsSync(backupBot), false, 'bot backup moved back into bot/')
  assert.equal(JSON.parse(readFileSync(join(dataDir, 'bot', 'state.json'), 'utf8')).bots.orig1.name, 'RestoredTeam')

  app.quit()
  await waitFor(() => state.tray?.destroyed === true, 'end the app')
})
