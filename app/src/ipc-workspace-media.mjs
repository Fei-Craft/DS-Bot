// Workspace actions ("Open in app", FileTree drag-out) and clipboard / media export (copy text, copy / save image) IPC channels.
import { realpathSync } from 'node:fs'
import { writeFile } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { clearDetectedAppsCache, detectInstalledAppsCached, openInExternalApp, OpenInAppStore, withinRoot } from './open-in-app.mjs'

const MAX_IMAGE_IPC_BYTES = 16 * 1024 * 1024

function normalizeWorkspaceTargetRequest(target, dirPath) {
  if (target !== null && typeof target === 'object') {
    return {
      sessionId: typeof target.sessionId === 'string' ? target.sessionId : '',
      botId: typeof target.botId === 'string' ? target.botId : '',
      path: typeof target.path === 'string' ? target.path : '',
      dirPath: typeof target.dirPath === 'string' ? target.dirPath : (typeof dirPath === 'string' ? dirPath : ''),
      expectedRoot: typeof target.expectedRoot === 'string' ? target.expectedRoot : '',
    }
  }
  return {
    sessionId: '',
    botId: '',
    path: typeof target === 'string' ? target : '',
    dirPath: typeof dirPath === 'string' ? dirPath : '',
    expectedRoot: '',
  }
}

function decodeImageBase64(raw) {
  if (typeof raw !== 'string' || raw === '') return null
  const maxLen = Math.ceil(MAX_IMAGE_IPC_BYTES / 3) * 4 + 4
  if (raw.length > maxLen) return null
  const buf = Buffer.from(raw, 'base64')
  if (buf.length === 0 || buf.length > MAX_IMAGE_IPC_BYTES) return null
  return buf
}

export function registerWorkspaceMediaIpc({
  IPC,
  app,
  clipboard,
  ipcMain,
  nativeImage,
  iconFile,
  fromWindow,
  assertWindow,
  askPicker,
  knownFolder,
  getMainWindow,
  getHost,
  tx,
}) {
  const openInAppStore = new OpenInAppStore(join(app.getPath('userData'), 'open-in-app-defaults.json'))
  let nextWorkspaceResolveId = 0

  const assertNotUserData = (candidate, { isDirectory = true } = {}) => {
    if (typeof candidate !== 'string' || !candidate) return
    const rawUserData = app.getPath('userData')
    if (!rawUserData) return
    let realUserData
    try { realUserData = realpathSync(resolve(rawUserData)) } catch { realUserData = resolve(rawUserData) }
    if (withinRoot(candidate, realUserData)) {
      throw new Error('Path is inside protected data')
    }
    if (isDirectory && withinRoot(realUserData, candidate)) {
      throw new Error('Path is inside protected data')
    }
  }

  // Delegate workspace containment and realpath resolution exclusively to the Host over the
  // private parent-child Node IPC pipe so renderer-reported `places.workspace` is never trusted.
  const resolveHostWorkspaceTarget = (payload, { allowAncestorDir = false } = {}) => new Promise((resolveReq, rejectReq) => {
    const activeHost = getHost()
    if (!activeHost) {
      rejectReq(new Error('Host is not ready'))
      return
    }
    const id = `ws-resolve-${Date.now()}-${++nextWorkspaceResolveId}`
    let settled = false
    const cleanup = () => {
      clearTimeout(timer)
      off?.()
    }
    const off = activeHost.onMessage((message) => {
      if (settled || message?.type !== 'ds-bot:workspace-resolve-target-response' || message.id !== id) return
      settled = true
      cleanup()
      if (message.error) {
        rejectReq(Object.assign(new Error(String(message.error.message || 'Path is outside the active workspace')), { code: message.error.code }))
        return
      }
      const res = message.result
      if (!res || typeof res.target !== 'string' || !isAbsolute(res.target) || typeof res.dir !== 'string' || !isAbsolute(res.dir)) {
        rejectReq(new Error('Path is outside the active workspace'))
        return
      }
      try {
        // Ancestor-enclosing check applies only to directory targets that will actually be opened/dragged:
        // when the workspace is `$HOME` (an ancestor of `userData`), files outside `userData` remain allowed.
        assertNotUserData(res.target, { isDirectory: !allowAncestorDir && res.isDirectory !== false })
        assertNotUserData(res.dir, { isDirectory: false })
      } catch (err) {
        rejectReq(err)
        return
      }
      resolveReq(res)
    })
    const timer = setTimeout(() => {
      if (settled) return
      settled = true
      cleanup()
      rejectReq(new Error('Timed out resolving workspace target'))
    }, 5_000)
    timer.unref?.()
    try {
      activeHost.send({ type: 'ds-bot:workspace-resolve-target', id, ...payload })
    } catch (err) {
      if (!settled) {
        settled = true
        cleanup()
        rejectReq(err)
      }
    }
  })

  ipcMain.handle(IPC.openInAppList, async (event, target) => {
    assertWindow(event)
    const detected = detectInstalledAppsCached()
    const req = normalizeWorkspaceTargetRequest(target)
    let safeDir = null
    if (req.sessionId || req.path) {
      try {
        const resolved = await resolveHostWorkspaceTarget(req, { allowAncestorDir: true })
        safeDir = resolved.dir
      } catch {
        safeDir = null
      }
    }
    const defaultId = safeDir ? openInAppStore.getDefault(safeDir) : null
    const validDefault = detected.some(entry => entry.id === defaultId) ? defaultId : (detected[0]?.id ?? null)
    return {
      apps: detected.map(({ id, name, category }) => ({ id, name, category })),
      defaultId: validDefault,
    }
  })

  ipcMain.handle(IPC.openInAppOpen, async (event, appId, target, dirPath) => {
    assertWindow(event)
    const req = normalizeWorkspaceTargetRequest(target, dirPath)
    if (typeof appId !== 'string' || !appId || (!req.path && !req.sessionId)) {
      throw new Error('Invalid app or target path')
    }
    const resolved = await resolveHostWorkspaceTarget(req)
    let detected = detectInstalledAppsCached()
    let chosen = detected.find(entry => entry.id === appId)
    if (!chosen) {
      detected = detectInstalledAppsCached({ force: true })
      chosen = detected.find(entry => entry.id === appId)
    }
    if (!chosen) throw new Error(`App is not installed: ${appId}`)
    try {
      await openInExternalApp(chosen, resolved.target, { isDirectory: resolved.isDirectory })
    } catch (error) {
      clearDetectedAppsCache()
      throw error
    }
    if (resolved.dir) openInAppStore.setDefault(resolved.dir, chosen.id)
    return { ok: true, defaultId: chosen.id }
  })

  ipcMain.on(IPC.startDrag, (event, target) => {
    if (!fromWindow(event)) return
    const req = normalizeWorkspaceTargetRequest(target)
    if (!req.path && !req.sessionId) return
    void resolveHostWorkspaceTarget(req).then((resolved) => {
      if (event.sender.isDestroyed()) return
      const icon = nativeImage.createFromPath(iconFile).resize({ width: 24, height: 24 })
      event.sender.startDrag({ file: resolved.target, icon })
    }).catch(() => {})
  })

  ipcMain.handle(IPC.copyText, async (event, text) => {
    assertWindow(event)
    if (typeof text !== 'string' || text.length === 0 || text.length > 65536) return { ok: false, error: 'invalid-text' }
    if (typeof clipboard.writeText === 'function') {
      clipboard.writeText(text)
      return { ok: true }
    }
    return { ok: false, error: 'unsupported-clipboard' }
  })

  ipcMain.handle(IPC.copyImage, async (event, base64) => {
    assertWindow(event)
    const buf = decodeImageBase64(base64)
    if (!buf) return { ok: false, error: 'invalid-image' }
    const img = nativeImage.createFromBuffer(buf)
    if (img.isEmpty()) return { ok: false, error: 'unsupported-image' }
    if (typeof clipboard.writeImage === 'function') {
      clipboard.writeImage(img)
      return { ok: true }
    }
    return { ok: false, error: 'unsupported-clipboard' }
  })

  ipcMain.handle(IPC.saveImage, async (event, base64, name) => {
    assertWindow(event)
    const buf = decodeImageBase64(base64)
    if (!buf) return { ok: false, error: 'invalid-image' }
    const safeName = basename(String(name || 'image.png')).replace(/[\x00-\x1f\x7f]/g, '').trim() || 'image.png'
    const picked = await askPicker(getMainWindow(), { mode: 'save', title: tx('dialog.saveAs'), start: knownFolder('downloads'), name: safeName })
    if (picked === undefined) return { ok: false, canceled: true }
    await writeFile(picked, buf)
    return { ok: true, path: picked }
  })
}
