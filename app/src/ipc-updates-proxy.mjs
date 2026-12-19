// App update and proxy configuration IPC channels.
import { writeProxyPrefs } from './proxy-prefs.mjs'

export function registerUpdatesProxyIpc({
  IPC,
  ipcMain,
  electronShell,
  assertWindow,
  getUpdates,
  getUpdateTools,
  updatePrefsFile,
  restartPrompt,
  downloadPrompt,
  currentProxyPrefs,
  proxyPrefsFile,
  setProxyPrefs,
  applyProxyToAllSessions,
}) {
  // The app's own update state, for the About row. `updates` exists once the engine's first
  // start created it; before that (and in runs without an updater) the state is null.
  ipcMain.handle(IPC.appUpdateState, (event) => {
    assertWindow(event)
    return getUpdates()?.state() ?? null
  })
  ipcMain.handle(IPC.appUpdateCheck, (event) => {
    assertWindow(event)
    getUpdates()?.check()
  })
  ipcMain.handle(IPC.appUpdateInstall, async (event) => {
    assertWindow(event)
    const updates = getUpdates()
    if (updates?.state().phase === 'downloaded') await updates.install()
  })
  ipcMain.handle(IPC.appUpdateOpen, (event) => {
    assertWindow(event)
    const state = getUpdates()?.state()
    if (state?.phase === 'available' && typeof state.page === 'string' && state.page.startsWith('https://')) {
      void electronShell.openExternal(state.page)
    }
  })
  ipcMain.handle(IPC.appUpdateDownload, (event) => {
    assertWindow(event)
    getUpdates()?.download?.()
  })
  ipcMain.handle(IPC.appUpdateAuto, (event, enabled) => {
    assertWindow(event)
    if (typeof enabled !== 'boolean') throw new Error('DS Bot: autoUpdate must be a boolean')
    const updates = getUpdates()
    if (updates === undefined) return null
    getUpdateTools().writeAutoUpdate(updatePrefsFile(), enabled)
    if (!enabled) {
      restartPrompt.clear()
      downloadPrompt.clear()
    }
    return updates.setAutoUpdate(enabled)
  })
  ipcMain.handle(IPC.appUpdateChannel, (event, channel) => {
    assertWindow(event)
    const { normalizeUpdateChannel, writeUpdateChannel } = getUpdateTools()
    const normalized = normalizeUpdateChannel(channel)
    if (normalized === null) throw new Error('DS Bot: update channel must be "stable" or "alpha"')
    const updates = getUpdates()
    if (updates === undefined) return null
    writeUpdateChannel(updatePrefsFile(), normalized)
    restartPrompt.clear()
    downloadPrompt.clear()
    return updates.setChannel(normalized)
  })
  ipcMain.handle(IPC.proxyGet, (event) => {
    assertWindow(event)
    return currentProxyPrefs()
  })
  ipcMain.handle(IPC.proxySet, async (event, next) => {
    assertWindow(event)
    const saved = writeProxyPrefs(proxyPrefsFile(), next)
    setProxyPrefs(saved)
    await applyProxyToAllSessions()
    return saved
  })
}
