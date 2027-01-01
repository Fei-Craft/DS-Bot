// First-run import: when a non-abort copy fails and rollback itself fails, importStep clears the
// stuck copying card, displays the rollback error dialog, and transitions the start window to the
// failure page rather than silently returning with a frozen copying card.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { disk } from '../src/copy-tree.mjs'
import { app, paths, state } from './helpers/fake-electron.mjs'
import { hold, state as hostState } from './helpers/fake-host-process.mjs'
import { messageBoxes, startAct, startState, waitFor } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

const home = mkdtempSync(join(tmpdir(), 'ds-bot-first-run-rollback-fail-'))
process.env.HOME = home
process.env.USERPROFILE = home
process.env.DSH_HOME = join(home, 'dsh')
delete process.env.DS_BOT_HOME
delete process.env.DS_BOT_WORKSPACE

const write = (path, text) => { mkdirSync(dirname(path), { recursive: true }); writeFileSync(path, text) }
const dsh = process.env.DSH_HOME
write(join(dsh, 'bot', 'state.json'), JSON.stringify({ bots: { b1: { id: 'b1', name: 'Chief', sessionId: 's1' } }, rooms: {} }))
write(join(dsh, 'sessions', 'g', 's1', 'notes.txt'), 'one')
write(join(dsh, 'profiles', 'desktop', 'cordis.patch.yml'), '- id: agent-default-model\n  config:\n    model: m1\n')

await installHooks()

test('first-run importStep enters failure page and clears copying card when rollback fails', async (t) => {
  t.after(() => {
    t.mock.restoreAll()
    syncBuiltinESMExports()
  })
  mkdirSync(paths.userData, { recursive: true })
  writeFileSync(join(paths.userData, 'tray-close-acknowledged'), '')

  const realRename = disk.promises.rename
  t.mock.method(disk.promises, 'rename', async (src, dst) => {
    // Fail final bot swap after model patch has been written, then fail restoring model patch.
    if (typeof src === 'string' && src.includes('.import-') && dst === join(home, '.ds-bot', 'bot')) {
      throw Object.assign(new Error('simulated first-run bot rename EBUSY'), { code: 'EBUSY' })
    }
    return realRename(src, dst)
  })
  const realRm = disk.promises.rm
  t.mock.method(disk.promises, 'rm', async (path, ...rest) => {
    if (path === join(home, '.ds-bot', 'profiles', 'ds-bot', 'cordis.patch.yml')) {
      throw Object.assign(new Error('simulated model patch restore EPERM'), { code: 'EPERM' })
    }
    return realRm(path, ...rest)
  })

  hold()
  await import('../src/main.mjs')
  await waitFor(() => startState()?.card?.kind === 'import', 'offer the team on the import card')
  hostState.release()
  await waitFor(() => startState().done.includes('engine'), 'warm the engine up')

  await startAct('answer', 'copy')
  await waitFor(() => startState()?.view === 'failed', 'transition start window to failure page after rollback failure')
  assert.equal(startState().card, undefined, 'copying card must be cleared before showing failure page')
  assert.ok(messageBoxes().length >= 1, 'shows rollback error message box')
  assert.match(messageBoxes()[0].detail, /simulated model patch restore EPERM/u)

  app.quit()
  await waitFor(() => state.tray?.destroyed === true, 'end the app')
})
