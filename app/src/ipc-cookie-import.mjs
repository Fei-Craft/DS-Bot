// Cookie import IPC channels: file, pasted payload, or installed browser profile harvesting
// staged into a pending set before explicit user confirmation applies it to a Bot's partition.
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'

// A cookie export larger than this is not a cookie export.
const IMPORT_FILE_MAX = 32 * 1024 * 1024

export function registerCookieImportIpc({
  IPC,
  BrowserWindow,
  ipcMain,
  session,
  electronShell,
  assertWindow,
  askPicker,
  knownFolder,
  getMainWindow,
  getCookieImports,
  getImportTools,
  tx,
}) {
  const cachedImportSources = new Map()
  const activeLiveImports = new Map()
  let liveImportSeq = 0

  const refreshImportSources = async () => {
    const { listSources } = getImportTools()
    const list = await listSources()
    cachedImportSources.clear()
    for (const s of list) cachedImportSources.set(s.id, s)
    return list
  }

  const resolveImportSource = async (sourceId) => {
    const id = String(sourceId ?? '')
    const cached = cachedImportSources.get(id)
    if (cached) return cached
    const list = await refreshImportSources()
    return list.find((item) => item.id === id) ?? null
  }

  ipcMain.handle(IPC.browserImportSources, async (event) => {
    assertWindow(event)
    return (await refreshImportSources()).map((s) => ({
      id: s.id,
      kind: s.kind,
      engine: s.engine,
      name: s.name,
      label: s.label,
      profileName: s.profileName,
      email: s.email ?? null,
      hasCookies: s.hasCookies,
      cookieCount: typeof s.cookieCount === 'number' ? s.cookieCount : null,
      needsPermission: s.needsPermission === true,
      inspectUrl: s.inspectUrl ?? null,
      liveDebugReady: s.liveDebugReady === true,
      hasExe: Boolean(s.exe),
    }))
  })

  ipcMain.handle(IPC.browserImportProbe, async (event, sourceId) => {
    assertWindow(event)
    const { probeSource, safariContainerLibrary } = getImportTools()
    const id = String(sourceId ?? '')
    let source = await resolveImportSource(id)
    if (!source && id === 'safari:permission' && process.platform === 'darwin') {
      source = { engine: 'safari', userDataDir: safariContainerLibrary(), needsPermission: true }
    }
    if (!source) return { liveDebugReady: false, permissionGranted: false }
    // Keep probe read-only: do not overwrite cachedImportSources here.
    return probeSource(source)
  })

  ipcMain.handle(IPC.browserImportPick, async (event) => {
    assertWindow(event)
    const { parseCookieFile } = getImportTools()
    // Any file: a cookie export can have any name, and the parser says what it is.
    const picked = await askPicker(getMainWindow(), { mode: 'file', title: tx('dialog.pickCookies'), start: knownFolder('downloads') })
    if (picked === undefined) return { canceled: true }
    const buffer = await readFile(picked)
    if (buffer.length > IMPORT_FILE_MAX) return { error: 'too-large' }
    const parsed = parseCookieFile(buffer)
    if (!parsed.ok) return { error: parsed.error ?? 'unreadable', format: parsed.format }
    return getCookieImports().store(parsed, { kind: 'file', label: basename(picked) })
  })

  ipcMain.handle(IPC.browserImportPaste, async (event, text, defaultUrl) => {
    assertWindow(event)
    const { parseCookieFile } = getImportTools()
    const raw = typeof text === 'string' ? text : ''
    if (Buffer.byteLength(raw, 'utf8') > IMPORT_FILE_MAX) return { error: 'too-large' }
    const parsed = parseCookieFile(raw, { defaultUrl: typeof defaultUrl === 'string' ? defaultUrl : undefined })
    if (!parsed.ok) return { error: parsed.error ?? 'unreadable', format: parsed.format }
    const label = parsed.format === 'curl' ? 'cURL' : parsed.format === 'header-string' ? 'Cookie header' : 'Pasted cookies'
    return getCookieImports().store(parsed, { kind: 'paste', label })
  })

  ipcMain.handle(IPC.browserImportLaunch, async (event, sourceId) => {
    assertWindow(event)
    const { launchBrowserForDebug } = getImportTools()
    const source = await resolveImportSource(sourceId)
    if (!source) return { launched: false }
    return { launched: launchBrowserForDebug(source) }
  })

  ipcMain.handle(IPC.browserImportOpenPermission, async (event) => {
    assertWindow(event)
    const { SAFARI_FULL_DISK_ACCESS_URL } = getImportTools()
    if (process.platform !== 'darwin') return { opened: false }
    try {
      await electronShell.openExternal(SAFARI_FULL_DISK_ACCESS_URL)
      return { opened: true }
    } catch {
      return { opened: false }
    }
  })

  ipcMain.handle(IPC.browserImportLive, async (event, sourceId, close, requestId) => {
    assertWindow(event)
    const { importFromBrowser } = getImportTools()
    const cookieImports = getCookieImports()
    // Abort any older in-flight live import so Keychain / browser Allow prompts never stack.
    for (const [prevKey, prevCtrl] of activeLiveImports) {
      activeLiveImports.delete(prevKey)
      prevCtrl.abort()
    }
    const reqKey = typeof requestId === 'string' && requestId ? requestId : `live:${++liveImportSeq}`
    const controller = new AbortController()
    activeLiveImports.set(reqKey, controller)
    try {
      const id = String(sourceId ?? '')
      let source = await resolveImportSource(id)
      if (controller.signal.aborted) return { canceled: true }
      // The pre-permission placeholder has its own dedicated id ('safari:permission') distinct
      // from real Safari profiles ('safari:Default', 'safari:<UUID>'), so retrying it always
      // re-enumerates Safari profiles cleanly and can never accidentally bypass profile choice.
      if (id === 'safari:permission') {
        const fresh = await refreshImportSources()
        if (controller.signal.aborted) return { canceled: true }
        const safariSources = fresh.filter((item) => item.engine === 'safari')
        if (safariSources.length === 1) {
          source = safariSources[0]
        } else if (safariSources.length > 1) {
          return { needsProfileChoice: true }
        } else {
          return {
            ...cookieImports.store({ format: 'live', entries: 0, cookies: [], origins: [], skipped: [], warnings: [], info: {} }, { kind: 'safari', label: 'Safari', id: 'safari:Default' }),
            restarted: false,
            method: 'safari-binarycookies',
          }
        }
      }
      if (!source) throw new Error('DS Bot: an unknown browser profile')
      let outcome
      try {
        outcome = await importFromBrowser(source, { close: close === true, signal: controller.signal })
      } catch (error) {
        if (error?.code === 'import-cancelled' || controller.signal.aborted) return { canceled: true }
        if (['app-bound', 'browser-locked', 'keychain-denied', 'devtools-denied', 'devtools-timeout', 'devtools-wrong-profile', 'safari-corrupt'].includes(error?.code)) {
          return { error: error.code }
        }
        throw error
      }
      if (controller.signal.aborted) return { canceled: true }
      if (outcome.needsFullDiskAccess) {
        return {
          needsFullDiskAccess: true,
          sourceId: source.id,
          browserName: outcome.browserName ?? source.name,
          label: source.label,
          kind: source.kind,
        }
      }
      if (outcome.needsRemoteDebugging) {
        return {
          needsRemoteDebugging: true,
          sourceId: source.id,
          inspectUrl: outcome.inspectUrl,
          browserName: outcome.browserName ?? source.name,
          label: source.label,
          kind: source.kind,
          running: outcome.running === true,
          hasExe: Boolean(source.exe),
          lockedCount: outcome.lockedCount ?? 0,
        }
      }
      if (outcome.running) return { running: true, label: source.label, kind: source.kind }
      const result = {
        format: 'live',
        entries: outcome.result.cookies.length + outcome.result.skipped.length,
        cookies: outcome.result.cookies,
        origins: outcome.result.origins ?? [],
        skipped: outcome.result.skipped,
        warnings: [],
        info: {},
      }
      return {
        ...cookieImports.store(result, { kind: source.kind, label: source.label, id: source.id }),
        restarted: outcome.restarted,
        method: outcome.method,
      }
    } finally {
      if (activeLiveImports.get(reqKey) === controller) activeLiveImports.delete(reqKey)
    }
  })

  ipcMain.handle(IPC.browserImportApply, async (event, keyOrKeys, id, options) => {
    assertWindow(event)
    const { applyImportToTargets, partitionOf, applyCookies, seedOriginsInPartition } = getImportTools()
    return applyImportToTargets({
      keyOrKeys,
      id,
      options,
      store: getCookieImports(),
      applyOne: async (key, pending, { sites, persistSession }) => {
        const partition = partitionOf(key)
        const storage = session.fromPartition(partition)
        const report = await applyCookies(storage, pending.cookies, { sites, persistSession })
        const storageReport = (pending.origins ?? []).length > 0
          ? await seedOriginsInPartition(BrowserWindow, partition, pending.origins, { sites })
          : { originsStored: 0, entriesStored: 0, failedOrigins: [] }
        return { ...report, ...storageReport }
      },
    })
  })

  ipcMain.handle(IPC.browserImportCancel, (event, id) => {
    assertWindow(event)
    const cookieImports = getCookieImports()
    if (typeof id === 'string' && id) {
      cookieImports.drop(id)
      const controller = activeLiveImports.get(id)
      if (controller) {
        activeLiveImports.delete(id)
        controller.abort()
      }
    } else {
      for (const [reqKey, controller] of activeLiveImports) {
        activeLiveImports.delete(reqKey)
        controller.abort()
      }
    }
  })
}
