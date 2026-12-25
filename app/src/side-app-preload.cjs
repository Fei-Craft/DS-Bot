// The Side App window's whole bridge. The window shows one page of the app's own origin
// and may do three things: say it is ready, hand the main window an action to run, and
// ask to close. It never reaches the app's desktop bridge, the file system or the
// network on its own; the main process checks the sender of every message.
const { contextBridge, ipcRenderer } = require('electron')

const argument = name => process.argv.find(value => value.startsWith(`--${name}=`))?.slice(name.length + 3)
const host = argument('ds-bot-side-app')
const PAGE = '/side-app.html'
const MAX_ARGS = 16
const NAME = /^[a-zA-Z][a-zA-Z0-9]{0,63}$/u

const isMessage = value => value !== null && typeof value === 'object' && Number.isSafeInteger(value.generation)
const isRect = value => value === null || (value !== null && typeof value === 'object'
  && ['left', 'top', 'width', 'height'].every(key => Number.isFinite(value[key])))

if (host !== undefined && location.origin === host && location.pathname === PAGE) {
  const listeners = new Set()
  // The number of the window the main process opened for this page; every later
  // request carries it, so a message from a window that is gone is refused.
  let generation = null
  ipcRenderer.on('ds-bot:side-app-snapshot', (_event, message) => {
    if (!isMessage(message)) return
    for (const listener of [...listeners]) listener(message.generation, message.payload)
  })
  contextBridge.exposeInMainWorld('dsBotSideApp', {
    /** The page has mounted; the answer is the number of the window that was opened. */
    ready: async () => {
      const answer = await ipcRenderer.invoke('ds-bot:side-app-ready')
      if (Number.isSafeInteger(answer?.generation)) generation = answer.generation
      return answer
    },
    /** Every panel snapshot the main window sends: its window number and the state. */
    onSnapshot: listener => {
      if (typeof listener !== 'function') return () => {}
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    /** Asks the main window to run one of its actions; the answer is its result. */
    act: (name, args = []) => {
      if (typeof name !== 'string' || !NAME.test(name)) return Promise.reject(new Error('Unknown action'))
      if (!Array.isArray(args) || args.length > MAX_ARGS) return Promise.reject(new Error('Too many arguments'))
      return ipcRenderer.invoke('ds-bot:side-app-action', { generation, name, args })
    },
    /** Asks for the window to close; the main window decides what the panel does next. */
    close: () => ipcRenderer.invoke('ds-bot:side-app-close', { generation }),
    /**
     * Says where a Bot browser tab's native view goes in this window, or `null` to hide
     * it. The main process moves the view here; the page never touches it itself.
     */
    placeView: (tabId, rect, visible) => {
      if (typeof tabId !== 'string' || tabId === '' || !isRect(rect)) return Promise.resolve(false)
      return ipcRenderer.invoke('ds-bot:browser-view-place', tabId, rect, visible === true).then(placed => placed === true)
    },
  })
}
