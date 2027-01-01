// Bot browser guest lease and WebContentsView IPC channels.

export function registerBrowserViewsIpc({
  IPC,
  ipcMain,
  assertWindow,
  getBrowserGuests,
  getBotViews,
}) {
  // ds-bot's Bot browsers: one webview per lease, in the storage of the Bot's key.
  ipcMain.handle(IPC.browserAcquire, (event, key) => {
    assertWindow(event)
    return getBrowserGuests().acquire(event.sender, key)
  })
  ipcMain.handle(IPC.browserRelease, (event, lease) => {
    assertWindow(event)
    return getBrowserGuests().release(event.sender, lease)
  })
  ipcMain.handle(IPC.browserForget, (event, key) => {
    assertWindow(event)
    const botId = typeof key === 'string' && key.startsWith('bot:') ? key.slice(4) : ''
    return Promise.resolve(botId === '' ? undefined : getBotViews().forget(botId)).then(() => getBrowserGuests().forget(event.sender, key))
  })
  ipcMain.handle(IPC.browserViewCreate, (event, botId, tabId, url) => {
    assertWindow(event)
    return getBotViews().create(String(botId), { tabId: String(tabId), ...(typeof url === 'string' && url !== '' ? { url } : {}) }).tabId
  })
  ipcMain.handle(IPC.browserViewSync, (event, botId) => {
    assertWindow(event)
    return getBotViews().sync(String(botId))
  })
  ipcMain.handle(IPC.browserViewPlace, (event, tabId, rect, visible) => {
    assertWindow(event)
    return getBotViews().place(String(tabId), rect, visible === true)
  })
  ipcMain.handle(IPC.browserViewNavigate, (event, botId, tabId, url) => {
    assertWindow(event)
    return getBotViews().operate(String(botId), 'navigate', { tabId: String(tabId), url })
  })
  ipcMain.handle(IPC.browserViewCommand, (event, botId, tabId, command) => {
    assertWindow(event)
    return getBotViews().operate(String(botId), 'command', { tabId: String(tabId), command })
  })
  ipcMain.handle(IPC.browserViewFocus, (event, botId, tabId) => {
    assertWindow(event)
    return getBotViews().operate(String(botId), 'focus', { tabId: String(tabId) })
  })
  ipcMain.handle(IPC.browserViewRead, (event, botId, tabId, script) => {
    assertWindow(event)
    return getBotViews().operate(String(botId), 'read', { tabId: String(tabId), script })
  })
  ipcMain.handle(IPC.browserViewPreview, (event, botId, tabId, options) => {
    assertWindow(event)
    return getBotViews().operate(String(botId), 'preview', { tabId: String(tabId), options })
  })
  ipcMain.handle(IPC.browserViewClose, (event, botId, tabId) => {
    assertWindow(event)
    return getBotViews().operate(String(botId), 'close', { tabId: String(tabId) })
  })
  ipcMain.handle(IPC.browserViewHold, (event, botId, held) => {
    assertWindow(event)
    return getBotViews().hold(String(botId), held === true)
  })
}
