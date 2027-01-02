// The Side App window's protocol with the team window. Only the actions the panel
// itself calls may cross, every request carries the number of the window it comes
// from so a late one is refused, and only plain data crosses the bridge.

export function isDetachedCloseTabKey(key) {
  return typeof key === 'string' && key !== '' && key !== 'details' && !key.startsWith('side:')
}

// The actions the panel and its workspace views call (ds-bot/src/client/browser-pane.js
// and app/ui/src/right-panel.js with everything they import). A test walks that module
// graph and fails when a name is here that nothing calls, or the other way round.
const forwarded = new Set(`
  activateSideApp addBackground agentModels answerApproval approveCapability askSide avatarLibrary
  browserActivate browserClearErrors browserCloseTab browserCommand browserEnsure browserExecute
  browserFocus browserGiveBack browserNavigate browserNewTab browserPick browserPreview browserShow
  browserStop browserTakeover cancelComeBack cancelSide captureInsertion closeMemory
  closeOverlay closePanel closeSettings closeSideAppTab closeSideChat closeSignIn
  closeWorker closeWorkspaceTab composeGoal computerAllowForeground
  computerAppAnswer computerHandback computerHoldAnswer computerPermission computerProviderRetry
  computerRevokeApp computerSetEnabled computerSetLevel computerShot computerStop
  computerSystemStatus computerTakeover computerTargetIcon connectorAdd connectorCancel connectorClient
  connectorConnect connectorDisconnect connectorImport connectorImportScan connectorRequestCancel
  connectorRetry connectorSet connectorSignInCode consumeTerminalNonce copyMarkdown createRoom
  deleteAvatar deleteBot deleteCapability deleteRoom dismissToast draftInsert duplicateBot efforts
  folderList folderMkdir folderPick folders importAvatars insertText inspectWorker mailAccountAdd
  mailAccountRemove mailRuleSet mailSendAnswer memoryAsk memoryForget memoryHistory memoryLayer
  memoryMove memoryPin memoryRestore memoryTidyUndo memoryView mentionWorkspaceFile newSideChat
  newTerminal noteCards noteHeldCard openBrowser openConnectors openExternalUrl openFile openFiles
  openGroupActivity openHarnessOnboarding openMemory openModels openSession openSettings
  openSideApp openSideChat openWorker persistDraft presets refreshModels revealFolder roomTodoCheck
  roomTodoClear roomTodoRemove runStats saveCapability scheduleCreate scheduleDelete
  scheduleEnable schedulePause scheduleRun scheduleTest schedules secretAllow secretCancel
  secretDecrypt secretDelete secretEncrypt secretRefreshExternal secretSet secretUnlock
  secretUpdate send sendWorker setBotCapability setChatBackground setChatSideAppLayout setDraft setFlags
  setMain setPanelView setPrefs setProviderKey setRightPanelTab setSideAppMode showDetails
  sideCall signIn startWorker stopMemberWork stopRoomWork stopWorker taskCancel taskNote telemetryClientError
  toggleApproval toggleGoal updateBot updateRoom workerPage
`.trim().split(/\s+/u))

// What the panel asks for but this window answers itself. A capability is the window's
// own; a toast belongs to the window that shows it; and a sign-in entry or the
// cookie-import bridge is a component or an object of functions, which cannot cross.
const local = new Set([
  'accountT', 'browserImport', 'canOpenFiles', 'canOpenRightStart', 'canOpenTerminal',
  'canSignIn', 'notice', 'openRightStart', 'reportError', 'signInEntry',
])

export const MAX_ACTION_ARGS = 16

/** Whether an action may run in the team window on the Side App window's behalf. */
export const isPanelAction = name => forwarded.has(name)

/** The actions the panel calls that this window answers itself. */
export const isLocalPanelAction = name => local.has(name)

/** The two lists, for the test that keeps them in step with the panel's own code. */
export const panelActionNames = () => ({ forwarded: [...forwarded], local: [...local] })

/**
 * Plain data for the bridge: functions and cycles are left out, while a value two
 * places share is kept in both, since the bridge copies rather than links.
 */
export function serializable(value, path = new Set()) {
  if (typeof value === 'function' || typeof value === 'symbol') return undefined
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return value.toISOString()
  if (path.has(value)) return undefined
  path.add(value)
  try {
    if (Array.isArray(value)) return value.map(item => serializable(item, path)).filter(item => item !== undefined)
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      const clean = serializable(item, path)
      if (clean !== undefined) out[key] = clean
    }
    return out
  } finally {
    path.delete(value)
  }
}

/**
 * Runs one action the Side App window asked for, in the team window that owns it.
 * @param {object} actions the team window's own actions
 * @param {{generation?: number, name?: string, args?: unknown[]}} request
 * @param {number|null} generation the number of the window that is open now
 */
export function runPanelAction(actions, request, generation) {
  const { name, args } = request ?? {}
  if (!Number.isSafeInteger(generation) || request?.generation !== generation) throw new Error('Stale Side App request')
  if (typeof name !== 'string' || !forwarded.has(name) || typeof actions?.[name] !== 'function') throw new Error('Unknown Side App action')
  if (!Array.isArray(args) || args.length > MAX_ACTION_ARGS) throw new Error('Too many Side App arguments')
  return actions[name](...args)
}

/**
 * The panel's actions in the Side App window: each one is the team window's action,
 * by name. Showing a Bot browser tab also asks the team window to open that tab
 * first. The native view and its proxy live there; this window only places the
 * view over its own rectangle once that open has finished.
 * @param {{act: Function, placeView: Function}} bridge
 * @param {string[]} names the action names the team window has
 * @param {{files: boolean, terminal: boolean}} capabilities
 * @param {(text: string, tone: string) => void} notify shows a toast in this window
 */
export function remoteActions(bridge, names, capabilities, notify, browserShow = createRemoteBrowserShow(bridge, notify)) {
  const call = (name, args) => {
    const result = bridge.act(name, args)
    // A handler that ignores the result still must not crash the window.
    result.catch(error => notify(error?.message ?? String(error), 'error'))
    return result
  }
  const actions = {}
  for (const name of names) {
    if (!forwarded.has(name)) continue
    actions[name] = (...args) => call(name, args)
  }
  actions.canOpenFiles = () => capabilities.files === true
  actions.canOpenRightStart = () => false
  actions.canOpenTerminal = () => capabilities.terminal === true
  actions.canSignIn = () => false
  actions.notice = (text, options) => notify(text, options?.tone ?? 'info')
  actions.reportError = error => notify(error?.message ?? String(error), 'error')
  // This window has no conversation and no dialog of its own, so closing "the overlay"
  // here closes the panel, whatever the team window has open beside it.
  actions.closeOverlay = () => call('closePanel', [])
  actions.browserShow = browserShow
  return actions
}

export function createRemoteBrowserShow(bridge, notify) {
  const reportError = error => notify(error?.message ?? String(error), 'error')
  // `opened` is the tab the team window has opened. A resize of that tab only moves
  // the view. A resize after a failed open tries the open again, or the page stays
  // blank. `pending` is the open still in flight, so a resize does not start a
  // second one; that open places the newest box when it finishes. The number keeps
  // an older open from clearing a newer one.
  let shown = null
  let box = null
  let opened = null
  let pending = 0
  let epoch = 0
  const place = (tabId, rect) => bridge.placeView(tabId, rect, Boolean(rect)).catch(reportError)
  return (tabId, rect) => {
    const target = typeof tabId === 'string' && tabId !== '' ? tabId : null
    const previous = shown
    shown = target
    box = target === null ? null : (rect ?? null)
    if (previous && previous !== target) void place(previous, null)
    if (target === null) {
      epoch += 1
      pending = 0
      opened = null
      return bridge.act('browserShow', [null, null]).catch(reportError)
    }
    if (previous === target && (opened === target || pending !== 0)) return place(target, box)
    const requested = target
    const token = ++epoch
    pending = token
    return bridge.act('browserShow', [requested, null]).then(() => {
      if (pending === token) pending = 0
      if (token !== epoch || shown !== requested) return undefined
      opened = requested
      return bridge.placeView(requested, box, Boolean(box))
    }).catch(error => {
      if (pending === token) pending = 0
      if (token !== epoch) return
      reportError(error)
    })
  }
}

/**
 * Takes the snapshots the team window sends, once this window knows its number.
 * A snapshot that arrives before the answer to `ready()` waits for it; one from
 * another window is dropped.
 * @returns {Promise<() => void>} stops listening
 */
export async function receivePanel(bridge, receive) {
  let generation = null
  const pending = []
  const off = bridge.onSnapshot((id, message) => {
    if (generation === null) pending.push({ id, message })
    else if (id === generation) receive(message)
  })
  try {
    const reply = await bridge.ready()
    if (!Number.isSafeInteger(reply?.generation)) throw new Error('Missing Side App window')
    generation = reply.generation
    for (const { id, message } of pending) {
      if (id === generation) receive(message)
    }
    pending.length = 0
    return off
  } catch (error) {
    off()
    throw error
  }
}
