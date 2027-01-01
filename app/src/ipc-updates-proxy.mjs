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
    if (updates?.state().phase !== 'downloaded') return false
    return await updates.install()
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
    if (updates.isInstallingRollback?.()) return updates.state()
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
    if (updates.isInstallingRollback?.()) return updates.state()
    writeUpdateChannel(updatePrefsFile(), normalized)
    restartPrompt.clear()
    downloadPrompt.clear()
    return updates.setChannel(normalized)
  })
  ipcMain.handle(IPC.appUpdateVersions, async (event, options) => {
    assertWindow(event)
    const updates = getUpdates()
    if (typeof updates?.listVersions !== 'function') {
      return { supported: false, canInstall: false, versions: [] }
    }
    return await updates.listVersions({ fresh: options?.fresh === true })
  })
  ipcMain.handle(IPC.appUpdateRollback, async (event, version) => {
    assertWindow(event)
    if (typeof version !== 'string' || version.trim() === '') {
      throw new Error('DS Bot: rollback version must be a non-empty string')
    }
    const updates = getUpdates()
    if (updates === undefined) return null
    if (typeof updates.rollback === 'function') {
      const state = updates.rollback(version)
      restartPrompt.clear()
      downloadPrompt.clear()
      return state
    }
    if (typeof updates.openVersion === 'function') {
      const result = await updates.openVersion(version)
      restartPrompt.clear()
      downloadPrompt.clear()
      return result
    }
    throw new Error('DS Bot: version rollback is not available for this install')
  })
  ipcMain.handle(IPC.appUpdateCancelRollback, (event) => {
    assertWindow(event)
    return getUpdates()?.cancelRollback?.() ?? null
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
