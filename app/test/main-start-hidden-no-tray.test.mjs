import assert from 'node:assert/strict'
import { test } from 'node:test'
import { app, state } from './helpers/fake-electron.mjs'
import { startAct, startApp, startWindows, waitFor, window } from './helpers/app-harness.mjs'
import { installHooks } from './helpers/register.mjs'

await installHooks()
Object.defineProperty(process, 'platform', { value: 'win32' })

test('a hidden login shortcut can still raise the app when the Windows tray failed', async () => {
  state.trayFails = true
  process.argv.push('--start-hidden')
  await startApp({ packaged: false })
  await waitFor(() => window() !== undefined, 'build the team window')
  assert.equal(state.tray, undefined)
  const start = startWindows()[0]
  await startAct('painted')
  assert.equal(start.isVisible(), true)
  const before = start.focused
  app.emit('second-instance', {}, ['DS Bot.exe', '--start-hidden'], process.cwd(), undefined)
  assert.equal(start.focused, before + 1)
  app.quit()
  await waitFor(() => state.quits > 0, 'end the app')
})
