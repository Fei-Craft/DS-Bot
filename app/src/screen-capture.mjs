// Cross-platform region screen capture overlay using Electron desktopCapturer.
// Captures each active display into memory, opens a frameless transparent
// always-on-top BrowserWindow per display for crosshair drag-selection, crops
// the chosen region with nativeImage.crop(), and returns PNG bytes over IPC
// without touching the system clipboard.

export const MACOS_SCREEN_RECORDING_URL = 'x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture'

const DEFAULT_HIDE_DELAY_MS = 120
const DEFAULT_FULLSCREEN_EXIT_TIMEOUT_MS = 2500
const DEFAULT_INIT_TIMEOUT_MS = 5000
const DEFAULT_PREVIEW_JPEG_QUALITY = 90
const WAYLAND_CANCEL_RE = /cancel|dismiss|abort|denied|not\s*allowed|user/i
const DEFAULT_LABELS = {
  instruction: 'Drag to select a region · Esc to cancel',
  cancel: 'Cancel',
  confirm: 'Confirm',
}

/**
 * Detect Linux Wayland sessions where xdg-desktop-portal handles screen
 * capture authorization and compositors disallow client-driven x/y placement.
 */
export function isWaylandSession(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return false
  const sessionType = typeof env?.XDG_SESSION_TYPE === 'string' ? env.XDG_SESSION_TYPE.trim().toLowerCase() : ''
  if (sessionType === 'wayland') return true
  if (sessionType === 'x11') return false
  return Boolean(env?.WAYLAND_DISPLAY)
}

function previewDataUrlOf(thumbnail) {
  if (typeof thumbnail?.toJPEG === 'function') {
    try {
      const jpeg = thumbnail.toJPEG(DEFAULT_PREVIEW_JPEG_QUALITY)
      if (jpeg && jpeg.length > 0) {
        return `data:image/jpeg;base64,${Buffer.from(jpeg).toString('base64')}`
      }
    } catch {}
  }
  return typeof thumbnail?.toDataURL === 'function' ? thumbnail.toDataURL() : ''
}

/**
 * Compute clamped crop bounds in nativeImage pixel coordinates from a
 * display-local CSS/DIP selection rectangle.
 */
export function computeCropRect(selection, viewport, imageSize) {
  const rawImgW = Number(imageSize?.width)
  const rawImgH = Number(imageSize?.height)
  const imgW = Math.max(1, Math.round(Number.isFinite(rawImgW) && rawImgW > 0 ? rawImgW : 0))
  const imgH = Math.max(1, Math.round(Number.isFinite(rawImgH) && rawImgH > 0 ? rawImgH : 0))
  const rawVpW = Number(viewport?.width)
  const rawVpH = Number(viewport?.height)
  const vpW = Math.max(1, Number.isFinite(rawVpW) && rawVpW > 0 ? rawVpW : imgW)
  const vpH = Math.max(1, Number.isFinite(rawVpH) && rawVpH > 0 ? rawVpH : imgH)

  const rawX = Number(selection?.x)
  const rawY = Number(selection?.y)
  const rawW = Number(selection?.width)
  const rawH = Number(selection?.height)
  if (!Number.isFinite(rawX) || !Number.isFinite(rawY) || !Number.isFinite(rawW) || !Number.isFinite(rawH)) {
    return null
  }
  if (rawW < 1 || rawH < 1) return null

  const scaleX = imgW / vpW
  const scaleY = imgH / vpH

  const left = Math.max(0, Math.min(imgW - 1, Math.round(rawX * scaleX)))
  const top = Math.max(0, Math.min(imgH - 1, Math.round(rawY * scaleY)))
  const right = Math.max(left + 1, Math.min(imgW, Math.round((rawX + rawW) * scaleX)))
  const bottom = Math.max(top + 1, Math.min(imgH, Math.round((rawY + rawH) * scaleY)))
  return { x: left, y: top, width: right - left, height: bottom - top }
}

/**
 * Sanitize optional localized overlay labels passed from the renderer.
 */
export function sanitizeCaptureLabels(raw) {
  const src = raw && typeof raw === 'object' ? raw : {}
  const pick = (key, maxLen) => {
    const val = typeof src[key] === 'string' ? src[key].trim() : ''
    return val ? val.slice(0, maxLen) : DEFAULT_LABELS[key]
  }
  return {
    instruction: pick('instruction', 120),
    cancel: pick('cancel', 40),
    confirm: pick('confirm', 40),
  }
}

function normalizeDisplayInfo(display, index) {
  const bounds = display?.bounds ?? display?.workArea ?? { x: 0, y: 0, width: 1920, height: 1080 }
  const normBounds = {
    x: Math.round(Number(bounds.x) || 0),
    y: Math.round(Number(bounds.y) || 0),
    width: Math.max(1, Math.round(Number(bounds.width) || 1920)),
    height: Math.max(1, Math.round(Number(bounds.height) || 1080)),
  }
  const scaleFactor = Number(display?.scaleFactor) > 0 ? Number(display.scaleFactor) : 1
  return {
    index,
    displayId: String(display?.id ?? index),
    bounds: normBounds,
    scaleFactor,
    physicalSize: {
      width: Math.max(1, Math.round(normBounds.width * scaleFactor)),
      height: Math.max(1, Math.round(normBounds.height * scaleFactor)),
    },
  }
}

/**
 * Create the screen capture controller.
 */
export function createScreenCapture({
  BrowserWindow,
  desktopCapturer,
  screen,
  systemPreferences,
  nativeTheme,
  ipcMain,
  openExternal = async () => {},
  getMainWindow = () => null,
  isQuitting = () => false,
  shouldRestoreWindow = () => true,
  platform = process.platform,
  env = process.env,
  preload,
  hideDelayMs = DEFAULT_HIDE_DELAY_MS,
  fullScreenExitTimeoutMs = DEFAULT_FULLSCREEN_EXIT_TIMEOUT_MS,
  initTimeoutMs = DEFAULT_INIT_TIMEOUT_MS,
  sleep = null,
  now = () => Date.now(),
  log = console,
}) {
  let active = null
  let disposed = false
  let macOsScreenPrompted = false
  let pendingRestore = null
  let cancelDeferredFullScreenRestore = null
  const clearPendingRestore = (win) => {
    if (!win || pendingRestore?.mainWin === win) pendingRestore = null
  }
  const clearDeferredFullScreenRestore = () => {
    const fn = cancelDeferredFullScreenRestore
    cancelDeferredFullScreenRestore = null
    try { fn?.() } catch {}
  }

  const senderEntryOf = (event) => {
    if (!active || !event?.sender) return null
    return active.overlays.find((entry) => {
      if (!entry.win || entry.win.isDestroyed?.()) return false
      const wc = entry.win.webContents
      return Boolean(wc && event.sender === wc && event.senderFrame && event.senderFrame === wc.mainFrame)
    }) ?? null
  }

  // Register overlay IPC channels once for the lifetime of the controller,
  // authorizing every message strictly against the active overlay windows.
  const ipcListeners = []
  const onIpc = (channel, listener) => {
    if (typeof ipcMain?.on !== 'function') return
    ipcMain.on(channel, listener)
    ipcListeners.push([channel, listener])
  }

  onIpc('ds-bot:screen-capture:ready', (event) => {
    const entry = senderEntryOf(event)
    if (!entry || entry.initialized) return
    try {
      const imgSize = typeof entry.image?.getSize === 'function' ? entry.image.getSize() : null
      const imageWidth = Math.max(0, Math.round(Number(imgSize?.width) || 0))
      const imageHeight = Math.max(0, Math.round(Number(imgSize?.height) || 0))
      entry.win.webContents.send('ds-bot:screen-capture:init', {
        displayId: entry.displayId,
        width: entry.bounds.width,
        height: entry.bounds.height,
        ...(imageWidth > 0 && imageHeight > 0 ? { imageWidth, imageHeight } : {}),
        scaleFactor: entry.scaleFactor,
        dataUrl: entry.dataUrl,
        labels: active.labels,
        ...(active.theme ? { theme: active.theme } : {}),
        ...(initTimeoutMs > 0 ? { previewTimeoutMs: initTimeoutMs } : {}),
      })
      entry.initialized = true
    } catch (error) {
      log.warn?.(`DS Bot: screen capture overlay init failed: ${error instanceof Error ? error.message : String(error)}`)
      active?.finish({ ok: false, error: 'overlay-init-failed' })
    }
  })

  onIpc('ds-bot:screen-capture:preview-ready', (event) => {
    const entry = senderEntryOf(event)
    if (!entry || !active || !entry.initialized || entry.previewReady) return
    entry.previewReady = true
    active.showEntry?.(entry)
    active.clearInitTimerIfReady?.()
  })

  onIpc('ds-bot:screen-capture:error', (event, reason) => {
    if (!senderEntryOf(event)) return
    const code = typeof reason === 'string' && reason.trim() ? reason.trim().slice(0, 64) : 'overlay-preview-failed'
    log.warn?.(`DS Bot: screen capture overlay reported error: ${code}`)
    active?.finish({ ok: false, error: code })
  })

  onIpc('ds-bot:screen-capture:active-display', (event) => {
    const senderEntry = senderEntryOf(event)
    if (!senderEntry || !active) return
    for (const entry of active.overlays) {
      if (entry === senderEntry) continue
      try {
        if (!entry.win.isDestroyed?.()) entry.win.webContents.send('ds-bot:screen-capture:clear')
      } catch {}
    }
  })

  onIpc('ds-bot:screen-capture:cancel', (event) => {
    if (!senderEntryOf(event)) return
    active?.finish({ ok: false, canceled: true })
  })

  onIpc('ds-bot:screen-capture:confirm', (event, payload) => {
    const entry = senderEntryOf(event)
    if (!entry || !active || !entry.initialized || !entry.previewReady) return
    try {
      const imgSize = entry.image.getSize()
      const rawViewportWidth = Number(payload?.viewportWidth)
      const rawViewportHeight = Number(payload?.viewportHeight)
      const viewport = {
        width: Number.isFinite(rawViewportWidth) && rawViewportWidth > 0 ? rawViewportWidth : entry.bounds.width,
        height: Number.isFinite(rawViewportHeight) && rawViewportHeight > 0 ? rawViewportHeight : entry.bounds.height,
      }
      const cropRect = computeCropRect(payload, viewport, imgSize)
      if (!cropRect) {
        active.finish({ ok: false, canceled: true })
        return
      }
      const cropped = entry.image.crop(cropRect)
      if (!cropped || cropped.isEmpty?.()) {
        active.finish({ ok: false, error: 'crop-empty' })
        return
      }
      const pngBuffer = cropped.toPNG()
      if (!pngBuffer || pngBuffer.length === 0) {
        active.finish({ ok: false, error: 'encode-failed' })
        return
      }
      const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-').slice(0, 19)
      active.finish({
        ok: true,
        bytes: new Uint8Array(pngBuffer),
        mime: 'image/png',
        name: `screenshot-${stamp}.png`,
        width: cropRect.width,
        height: cropRect.height,
      })
    } catch (error) {
      log.warn?.(`DS Bot: screen capture crop failed: ${error instanceof Error ? error.message : String(error)}`)
      active?.finish({ ok: false, error: 'crop-failed' })
    }
  })

  const closeOverlays = (overlays) => {
    for (const entry of overlays) {
      try {
        if (!entry.win.isDestroyed?.()) entry.win.destroy?.()
      } catch {
        try { entry.win.close?.() } catch {}
      }
    }
  }

  const restoreMainWindow = (mainWin, wasHidden, wasFullScreen) => {
    if (isQuitting?.()) return
    if (!mainWin || mainWin.isDestroyed?.()) return
    if (!shouldRestoreWindow(mainWin)) return
    if (wasHidden) {
      try { mainWin.show?.() } catch {}
      try { mainWin.focus?.() } catch {}
    }
    if (wasFullScreen) {
      try { mainWin.setFullScreen?.(true) } catch {}
    }
  }

  const armDeferredFullScreenRestore = (mainWin) => {
    if (disposed || isQuitting?.() || !mainWin || mainWin.isDestroyed?.()) return false
    if (!shouldRestoreWindow(mainWin)) return false
    if (typeof mainWin.once !== 'function') return false
    clearDeferredFullScreenRestore()
    let lateTimer = null
    const onLateLeave = () => {
      clearDeferredFullScreenRestore()
      if (disposed || isQuitting?.() || active !== null || mainWin.isDestroyed?.()) return
      if (!shouldRestoreWindow(mainWin)) return
      try { mainWin.setFullScreen?.(true) } catch {}
    }
    cancelDeferredFullScreenRestore = () => {
      if (lateTimer !== null) {
        clearTimeout(lateTimer)
        lateTimer = null
      }
      try { mainWin.removeListener?.('leave-full-screen', onLateLeave) } catch {}
    }
    try {
      mainWin.once('leave-full-screen', onLateLeave)
      const graceMs = fullScreenExitTimeoutMs > 0 ? fullScreenExitTimeoutMs : DEFAULT_FULLSCREEN_EXIT_TIMEOUT_MS
      lateTimer = setTimeout(() => {
        lateTimer = null
        clearDeferredFullScreenRestore()
      }, graceMs)
      lateTimer.unref?.()
      return true
    } catch {
      clearDeferredFullScreenRestore()
      return false
    }
  }

  async function capture(options = {}) {
    if (disposed || isQuitting?.()) return { ok: false, canceled: true }
    if (active !== null) return { ok: false, busy: true }
    clearPendingRestore()
    clearDeferredFullScreenRestore()

    const labels = sanitizeCaptureLabels(options?.labels)
    const theme = typeof nativeTheme?.shouldUseDarkColors === 'boolean'
      ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light')
      : undefined
    const wayland = isWaylandSession(platform, env)
    const mainWin = getMainWindow?.() ?? null
    const wasVisible = Boolean(
      mainWin
      && !mainWin.isDestroyed?.()
      && mainWin.isVisible?.()
      && !mainWin.isMinimized?.(),
    )
    const wasFullScreen = Boolean(platform === 'darwin' && wasVisible && mainWin.isFullScreen?.())
    let didHideMain = false
    let requestedFullScreenExit = false
    let didExitFullScreen = false
    let cancelPendingHide = null
    let initTimer = null

    let resolveSession
    const sessionPromise = new Promise((resolve) => { resolveSession = resolve })
    let settled = false

    const raceWithSession = (promise) => new Promise((resolve, reject) => {
      if (settled) {
        resolve(undefined)
        return
      }
      let done = false
      const onSettle = () => {
        if (done) return
        done = true
        resolve(undefined)
      }
      sessionPromise.then(onSettle, onSettle)
      Promise.resolve(promise).then(
        (value) => {
          if (done) return
          done = true
          resolve(value)
        },
        (error) => {
          if (done) return
          done = true
          reject(error)
        },
      )
    })

    const waitHideDelay = (ms) => {
      if (typeof sleep === 'function') return raceWithSession(sleep(ms))
      return new Promise((resolve) => {
        if (settled) {
          resolve()
          return
        }
        let done = false
        let timer = null
        const complete = () => {
          if (done) return
          done = true
          if (timer !== null) {
            clearTimeout(timer)
            timer = null
          }
          if (cancelPendingHide === complete) cancelPendingHide = null
          resolve()
        }
        cancelPendingHide = complete
        timer = setTimeout(complete, ms)
      })
    }

    const clearInitTimer = () => {
      if (initTimer !== null) {
        clearTimeout(initTimer)
        initTimer = null
      }
    }

    const allOverlaysReady = () => session.overlays.length > 0
      && session.overlays.every(e => e.initialized && e.previewReady && e.shown)

    const clearInitTimerIfReady = () => {
      if (allOverlaysReady()) clearInitTimer()
    }

    const session = {
      labels,
      theme,
      overlays: [],
      focusDisplayId: null,
      clearInitTimer,
      clearInitTimerIfReady,
      showEntry(entry) {
        if (settled || !entry || entry.shown || !entry.readyToShow || !entry.previewReady) return
        if (entry.win.isDestroyed?.()) return
        entry.shown = true
        if (entry.displayId === session.focusDisplayId) {
          try { entry.win.show?.() } catch {}
          try { entry.win.focus?.() } catch {}
        } else {
          try { entry.win.showInactive ? entry.win.showInactive() : entry.win.show?.() } catch {}
        }
        clearInitTimerIfReady()
      },
      finish(result, { restore = true, deferRestore = false } = {}) {
        if (settled) return
        settled = true
        clearInitTimer()
        const cancelHide = cancelPendingHide
        cancelPendingHide = null
        try { cancelHide?.() } catch {}
        const closing = session.overlays
        session.overlays = []
        if (active === session) active = null
        closeOverlays(closing)
        if (restore) {
          restoreMainWindow(mainWin, didHideMain, didExitFullScreen)
          if (requestedFullScreenExit && !didExitFullScreen) {
            armDeferredFullScreenRestore(mainWin)
          }
        } else if (deferRestore && !disposed && !isQuitting?.() && mainWin && !mainWin.isDestroyed?.()) {
          const needHideRestore = didHideMain
          const needFullScreenRestore = didExitFullScreen || requestedFullScreenExit
          if (needHideRestore || needFullScreenRestore) {
            pendingRestore = {
              mainWin,
              wasHidden: needHideRestore,
              wasFullScreen: needFullScreenRestore,
            }
          }
        }
        resolveSession(result)
      },
    }
    const armInitTimer = () => {
      if (settled || initTimeoutMs <= 0 || initTimer !== null) return
      if (allOverlaysReady()) return
      initTimer = setTimeout(() => {
        initTimer = null
        if (!settled && active === session) {
          log.warn?.('DS Bot: screen capture overlay init handshake timed out')
          session.finish({ ok: false, error: 'overlay-init-timeout' })
        }
      }, initTimeoutMs)
    }
    active = session

    try {
      if (platform === 'darwin' && typeof systemPreferences?.getMediaAccessStatus === 'function') {
        const initialStatus = systemPreferences.getMediaAccessStatus('screen')
        if (initialStatus !== 'granted') {
          const alreadyPrompted = macOsScreenPrompted
          // On macOS, getMediaAccessStatus('screen') wraps CGPreflightScreenCaptureAccess()
          // and returns 'denied' even on fresh installs. Probe once via a 1x1
          // desktopCapturer.getSources() call so macOS registers DS Bot in TCC and presents
          // its native consent alert without immediately burying it behind System Settings;
          // on subsequent denied attempts, open System Settings directly.
          if (!alreadyPrompted) {
            try {
              await raceWithSession(desktopCapturer.getSources({
                types: ['screen'],
                thumbnailSize: { width: 1, height: 1 },
                fetchWindowIcons: false,
              }))
            } catch {}
            if (settled) return await sessionPromise
            macOsScreenPrompted = true
          }
          const afterProbeStatus = systemPreferences.getMediaAccessStatus('screen')
          if (afterProbeStatus !== 'granted') {
            if (alreadyPrompted) {
              try { await raceWithSession(openExternal(MACOS_SCREEN_RECORDING_URL)) } catch {}
              if (settled) return await sessionPromise
            }
            session.finish({ ok: false, error: 'permission-denied', status: afterProbeStatus, platform: 'darwin' })
            return await sessionPromise
          }
        }
      }

      if (wasVisible) {
        if (wasFullScreen) {
          // A macOS native fullscreen window leaves an empty black space when hidden
          // directly; leave fullscreen first and wait for `leave-full-screen` before hiding.
          const exitedFullScreen = await new Promise((resolve) => {
            let done = false
            let timer = null
            const complete = (exited) => {
              if (done) return
              done = true
              if (timer !== null) {
                clearTimeout(timer)
                timer = null
              }
              if (cancelPendingHide === cancel) cancelPendingHide = null
              try { mainWin.removeListener?.('leave-full-screen', onLeave) } catch {}
              resolve(exited)
            }
            const cancel = () => { complete(false) }
            const onLeave = () => { complete(true) }
            cancelPendingHide = cancel
            if (typeof mainWin.once === 'function') {
              try { mainWin.once('leave-full-screen', onLeave) } catch {}
              if (fullScreenExitTimeoutMs > 0) {
                timer = setTimeout(() => { complete(false) }, fullScreenExitTimeoutMs)
              }
              try {
                mainWin.setFullScreen?.(false)
                requestedFullScreenExit = true
              } catch {
                complete(false)
              }
            } else {
              let threw = false
              try {
                mainWin.setFullScreen?.(false)
                requestedFullScreenExit = true
              } catch {
                threw = true
              }
              complete(!threw && !mainWin.isFullScreen?.())
            }
          })
          if (settled) return await sessionPromise
          if (!exitedFullScreen || mainWin.isFullScreen?.()) {
            session.finish({ ok: false, error: 'fullscreen-exit-failed' })
            return await sessionPromise
          }
          didExitFullScreen = true
        }
        if (!mainWin.isDestroyed?.()) {
          try {
            mainWin.hide?.()
            didHideMain = true
          } catch {}
        }
        if (hideDelayMs > 0) await waitHideDelay(hideDelayMs)
      }

      if (settled) return await sessionPromise

      const displays = typeof screen?.getAllDisplays === 'function' ? screen.getAllDisplays() : []
      if (!Array.isArray(displays) || displays.length === 0) {
        session.finish({ ok: false, error: 'no-displays' })
        return await sessionPromise
      }

      const displayInfos = displays.map((d, i) => normalizeDisplayInfo(d, i))
      const cursorPoint = typeof screen?.getCursorScreenPoint === 'function' ? screen.getCursorScreenPoint() : null
      const activeDisplay = cursorPoint && typeof screen?.getDisplayNearestPoint === 'function'
        ? screen.getDisplayNearestPoint(cursorPoint)
        : (typeof screen?.getPrimaryDisplay === 'function' ? screen.getPrimaryDisplay() : displays[0])
      const activeDisplayInfo = displayInfos.find(d => d.displayId === String(activeDisplay?.id ?? '')) ?? displayInfos[0]

      const matched = []
      if (wayland) {
        // On Wayland, desktopCapturer.getSources() opens xdg-desktop-portal once and the
        // user may pick any connected monitor. Request the max physical bounding size across
        // all displays so larger monitors are not downscaled, then normalize to the chosen
        // display's native physical resolution if the returned thumbnail was stretched.
        let maxPhysW = activeDisplayInfo.physicalSize.width
        let maxPhysH = activeDisplayInfo.physicalSize.height
        for (const info of displayInfos) {
          maxPhysW = Math.max(maxPhysW, info.physicalSize.width)
          maxPhysH = Math.max(maxPhysH, info.physicalSize.height)
        }
        let sources
        try {
          sources = await raceWithSession(desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: { width: maxPhysW, height: maxPhysH },
            fetchWindowIcons: false,
          }))
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error)
          if (WAYLAND_CANCEL_RE.test(message)) {
            session.finish({ ok: false, canceled: true })
            return await sessionPromise
          }
          throw error
        }

        if (settled) return await sessionPromise

        if (!Array.isArray(sources) || sources.length === 0) {
          session.finish({ ok: false, canceled: true })
          return await sessionPromise
        }

        const source = sources.find(s => s?.thumbnail && !s.thumbnail.isEmpty?.())
        if (source) {
          const matchedById = source.display_id !== undefined && String(source.display_id) !== ''
            ? displayInfos.find(d => d.displayId === String(source.display_id))
            : null
          let inferredInfo = matchedById
          if (!inferredInfo && typeof source.thumbnail?.getSize === 'function') {
            const imgSize = source.thumbnail.getSize()
            if (imgSize?.width > 0 && imgSize?.height > 0) {
              const pickPreferred = matches => matches.find(d => d.displayId === activeDisplayInfo.displayId) ?? matches[0]
              const imgAspect = imgSize.width / imgSize.height
              const aspectMatches = displayInfos.filter(d => Math.abs((d.physicalSize.width / d.physicalSize.height) - imgAspect) < 0.02)
              const sameAspectUniformRes = aspectMatches.length > 0
                && aspectMatches.every(d => d.physicalSize.width === aspectMatches[0].physicalSize.width && d.physicalSize.height === aspectMatches[0].physicalSize.height)
              const exactMatches = displayInfos.filter(d => d.physicalSize.width === imgSize.width && d.physicalSize.height === imgSize.height)
              const atRequestCap = imgSize.width === maxPhysW || imgSize.height === maxPhysH
              const ambiguousCapCollision = atRequestCap && aspectMatches.length > 1 && !sameAspectUniformRes
              if (ambiguousCapCollision) {
                // Portal omitted display_id and returned a thumbnail at the requested maxPhys cap across
                // multiple same-aspect heterogeneous monitors. Keep inferredInfo null so we do not resize
                // the thumbnail to a guessed monitor; computeCropRect still crops proportionally against
                // image.getSize() and the overlay badge reports imageWidth x imageHeight directly.
                log.warn?.(`DS Bot: Wayland portal omitted display_id at cap ${imgSize.width}x${imgSize.height} across ${aspectMatches.length} same-aspect heterogeneous monitors; falling back to cursor display metadata with proportional cropping`)
              }
              if (exactMatches.length > 0 && !ambiguousCapCollision) {
                inferredInfo = pickPreferred(exactMatches)
              } else if (sameAspectUniformRes) {
                inferredInfo = pickPreferred(aspectMatches)
              }
            }
          }
          const matchedInfo = inferredInfo ?? activeDisplayInfo
          let image = source.thumbnail
          if (inferredInfo && typeof image.getSize === 'function' && typeof image.resize === 'function') {
            const imgSize = image.getSize()
            if (imgSize.width !== matchedInfo.physicalSize.width || imgSize.height !== matchedInfo.physicalSize.height) {
              try {
                const resized = image.resize({
                  width: matchedInfo.physicalSize.width,
                  height: matchedInfo.physicalSize.height,
                  quality: 'best',
                })
                if (resized && !resized.isEmpty?.()) image = resized
              } catch {}
            }
          }
          matched.push({
            displayId: matchedInfo.displayId,
            bounds: matchedInfo.bounds,
            scaleFactor: matchedInfo.scaleFactor,
            image,
            dataUrl: previewDataUrlOf(image),
          })
        }
      } else {
        // Group displays by native physical resolution so each screen's thumbnail is
        // requested at its exact physical pixel size without cross-display stretching.
        const resolutionGroups = new Map()
        for (const info of displayInfos) {
          const key = `${info.physicalSize.width}x${info.physicalSize.height}`
          const group = resolutionGroups.get(key)
          if (group) {
            group.items.push(info)
          } else {
            resolutionGroups.set(key, { physicalSize: info.physicalSize, items: [info] })
          }
        }

        const matchedByIndex = new Map()
        const usedSourceIds = new Set()
        const sourceKeyOf = (s) => (s?.id !== undefined && String(s.id) !== '' ? String(s.id) : null)
        const groupList = [...resolutionGroups.values()]
        let sawSingleEmptyIdSource = false
        let brokeEarlyAtIndex = -1
        const matchResolutionGroups = async (startIndex, { allowEarlyBreak = true } = {}) => {
          for (let i = startIndex; i < groupList.length; i += 1) {
            const group = groupList[i]
            const sources = await raceWithSession(desktopCapturer.getSources({
              types: ['screen'],
              thumbnailSize: group.physicalSize,
              fetchWindowIcons: false,
            }))

            if (settled) return

            if (!Array.isArray(sources) || sources.length === 0) {
              continue
            }

            if (
              displayInfos.length > 1
              && sources.length === 1
              && (sources[0]?.display_id === undefined || String(sources[0].display_id) === '')
              && sources[0]?.thumbnail
              && !sources[0].thumbnail.isEmpty?.()
            ) {
              sawSingleEmptyIdSource = true
              if (allowEarlyBreak && matchedByIndex.size === 0) {
                brokeEarlyAtIndex = i
                break
              }
            }

            const usedSources = new Set()
            const isSourceUsed = (s) => {
              if (usedSources.has(s)) return true
              const key = sourceKeyOf(s)
              return key !== null && usedSourceIds.has(key)
            }
            for (const info of group.items) {
              let source = sources.find(s => !isSourceUsed(s) && s?.display_id !== undefined && String(s.display_id) !== '' && String(s.display_id) === info.displayId)
              if (!source && sources.length === displayInfos.length) {
                const positional = sources[info.index]
                const positionalHasDisplayId = positional?.display_id !== undefined && String(positional.display_id) !== ''
                if (positional && !positionalHasDisplayId && !isSourceUsed(positional)) {
                  if (resolutionGroups.size > 1) {
                    log.warn?.(`DS Bot: screen capture falling back to positional source[${info.index}] without display_id across heterogeneous displays`)
                  }
                  source = positional
                }
              }
              if (!source?.thumbnail || source.thumbnail.isEmpty?.()) continue
              usedSources.add(source)
              const key = sourceKeyOf(source)
              if (key !== null) usedSourceIds.add(key)
              matchedByIndex.set(info.index, {
                displayId: info.displayId,
                bounds: info.bounds,
                scaleFactor: info.scaleFactor,
                image: source.thumbnail,
                dataUrl: previewDataUrlOf(source.thumbnail),
              })
            }
          }
        }

        await matchResolutionGroups(0)
        if (settled) return await sessionPromise

        // On Linux X11 (ScreenCapturerX11), desktopCapturer.getSources() returns a single
        // combined virtual-desktop source with empty display_id across all monitors.
        // Re-fetch at the union physical bounding size and crop each display's sub-rectangle.
        if (matchedByIndex.size === 0 && displayInfos.length > 1 && sawSingleEmptyIdSource) {
          let minX = Infinity
          let minY = Infinity
          let maxX = -Infinity
          let maxY = -Infinity
          let maxScale = 1
          for (const info of displayInfos) {
            minX = Math.min(minX, info.bounds.x)
            minY = Math.min(minY, info.bounds.y)
            maxX = Math.max(maxX, info.bounds.x + info.bounds.width)
            maxY = Math.max(maxY, info.bounds.y + info.bounds.height)
            maxScale = Math.max(maxScale, info.scaleFactor)
          }
          const virtualWidth = Math.max(1, maxX - minX)
          const virtualHeight = Math.max(1, maxY - minY)
          const combinedSources = await raceWithSession(desktopCapturer.getSources({
            types: ['screen'],
            thumbnailSize: {
              width: Math.max(1, Math.round(virtualWidth * maxScale)),
              height: Math.max(1, Math.round(virtualHeight * maxScale)),
            },
            fetchWindowIcons: false,
          }))

          if (settled) return await sessionPromise

          const combinedSource = Array.isArray(combinedSources)
            && combinedSources.length === 1
            && (combinedSources[0]?.display_id === undefined || String(combinedSources[0].display_id) === '')
            && combinedSources[0]?.thumbnail
            && !combinedSources[0].thumbnail.isEmpty?.()
            ? combinedSources[0]
            : null

          if (
            combinedSource
            && typeof combinedSource.thumbnail.crop === 'function'
            && typeof combinedSource.thumbnail.getSize === 'function'
          ) {
            const combinedImg = combinedSource.thumbnail
            const combinedSize = combinedImg.getSize()
            for (const info of displayInfos) {
              const subRect = computeCropRect(
                {
                  x: info.bounds.x - minX,
                  y: info.bounds.y - minY,
                  width: info.bounds.width,
                  height: info.bounds.height,
                },
                { width: virtualWidth, height: virtualHeight },
                combinedSize,
              )
              if (!subRect) continue
              const displayImage = combinedImg.crop(subRect)
              if (!displayImage || displayImage.isEmpty?.()) continue
              matchedByIndex.set(info.index, {
                displayId: info.displayId,
                bounds: info.bounds,
                scaleFactor: info.scaleFactor,
                image: displayImage,
                dataUrl: previewDataUrlOf(displayImage),
              })
            }
          } else if (brokeEarlyAtIndex >= 0) {
            await matchResolutionGroups(brokeEarlyAtIndex, { allowEarlyBreak: false })
            if (settled) return await sessionPromise
          }
        }

        for (const info of displayInfos) {
          const entry = matchedByIndex.get(info.index)
          if (entry) matched.push(entry)
        }
      }

      if (matched.length === 0) {
        if (!wayland && platform === 'darwin' && typeof systemPreferences?.getMediaAccessStatus === 'function') {
          const afterStatus = systemPreferences.getMediaAccessStatus('screen')
          if (afterStatus !== 'granted') {
            // Restore mainWin before opening System Settings so Settings stays in front,
            // while keeping the single-flight active lock held until openExternal settles.
            const hadHidden = didHideMain
            const hadExitedFullScreen = didExitFullScreen
            didHideMain = false
            didExitFullScreen = false
            requestedFullScreenExit = false
            restoreMainWindow(mainWin, hadHidden, hadExitedFullScreen)
            try { await raceWithSession(openExternal(MACOS_SCREEN_RECORDING_URL)) } catch {}
            if (settled) return await sessionPromise
            session.finish({ ok: false, error: 'permission-denied', status: afterStatus, platform: 'darwin' }, { restore: false })
            return await sessionPromise
          }
        }
        session.finish(wayland ? { ok: false, canceled: true } : { ok: false, error: 'no-sources' })
        return await sessionPromise
      }

      // On Wayland, compositors disallow client-side multi-monitor x/y positioning
      // and xdg-desktop-portal grants a single chosen screen; open a single fullscreen
      // overlay for the captured screen.
      const overlayTargets = wayland ? matched.slice(0, 1) : matched

      const focusDisplayId = !wayland && overlayTargets.some(t => t.displayId === activeDisplayInfo.displayId)
        ? activeDisplayInfo.displayId
        : overlayTargets[0].displayId
      session.focusDisplayId = focusDisplayId

      const pageUrl = `data:text/html;charset=utf-8,${encodeURIComponent(overlayHtml(labels, { theme }))}`

      for (const item of overlayTargets) {
        if (settled) break
        const win = new BrowserWindow({
          ...(wayland
            ? {
                width: item.bounds.width,
                height: item.bounds.height,
                fullscreen: true,
                fullscreenable: true,
              }
            : {
                x: item.bounds.x,
                y: item.bounds.y,
                width: item.bounds.width,
                height: item.bounds.height,
                fullscreenable: false,
                enableLargerThanScreen: true,
              }),
          frame: false,
          transparent: true,
          alwaysOnTop: true,
          focusable: true,
          resizable: wayland,
          movable: false,
          minimizable: false,
          maximizable: false,
          skipTaskbar: true,
          hasShadow: false,
          show: false,
          ...(platform === 'darwin' ? { type: 'panel' } : {}),
          webPreferences: {
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            preload,
          },
        })

        const entry = {
          ...item,
          win,
          initialized: false,
          readyToShow: false,
          previewReady: false,
          shown: false,
        }
        if (settled) {
          closeOverlays([entry])
          break
        }
        session.overlays.push(entry)

        // Re-assert exact display bounds after creation to avoid DPI placement drift
        // on Windows/Linux X11 multi-monitor layouts with negative coordinates.
        if (!wayland) {
          try { win.setBounds?.(item.bounds) } catch {}
        }
        try { win.setAlwaysOnTop?.(true, 'screen-saver') } catch {}
        try { win.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true }) } catch {}

        // Lock down overlay webContents against popups, top-level navigations/redirects, and reload shortcuts.
        try { win.webContents?.setWindowOpenHandler?.(() => ({ action: 'deny' })) } catch {}
        try { win.webContents?.on?.('will-navigate', (event) => { event?.preventDefault?.() }) } catch {}
        try { win.webContents?.on?.('will-redirect', (event) => { event?.preventDefault?.() }) } catch {}
        try {
          win.webContents?.on?.('before-input-event', (event, input) => {
            if (input?.type !== 'keyDown') return
            const key = typeof input.key === 'string' ? input.key.toLowerCase() : ''
            if (key === 'escape') {
              event?.preventDefault?.()
              if (!settled && active === session) session.finish({ ok: false, canceled: true })
              return
            }
            if (key === 'f5' || (key === 'r' && (input.meta || input.control))) {
              event?.preventDefault?.()
            }
          })
        } catch {}

        // If the overlay is reloaded (e.g. via macOS app menu Reload / Cmd+R),
        // allow the fresh page to re-request its frozen backdrop and metadata.
        try {
          win.webContents?.on?.('did-start-loading', () => {
            entry.initialized = false
            entry.previewReady = false
            armInitTimer()
          })
        } catch {}
        try {
          win.webContents?.on?.('did-start-navigation', (event, _url, _isInPlace, isMainFrame) => {
            if (event?.isMainFrame === false || isMainFrame === false) return
            entry.initialized = false
            entry.previewReady = false
            armInitTimer()
          })
        } catch {}

        // Clean up immediately if the overlay renderer crashes or preload fails to load.
        try {
          win.webContents?.on?.('render-process-gone', (_event, details) => {
            log.warn?.(`DS Bot: screen capture overlay render process gone (${details?.reason ?? 'unknown'})`)
            if (!settled && active === session) session.finish({ ok: false, error: 'overlay-crashed' })
          })
        } catch {}
        try {
          win.webContents?.on?.('preload-error', (_event, preloadPath, error) => {
            log.warn?.(`DS Bot: screen capture overlay preload error (${preloadPath ?? 'unknown'}): ${error instanceof Error ? error.message : String(error)}`)
            if (!settled && active === session) session.finish({ ok: false, error: 'overlay-preload-failed' })
          })
        } catch {}

        win.on?.('closed', () => {
          if (!settled && active === session) session.finish({ ok: false, canceled: true })
        })

        win.once?.('ready-to-show', () => {
          entry.readyToShow = true
          session.showEntry(entry)
        })

        if (settled) break

        Promise.resolve(win.loadURL(pageUrl)).catch((error) => {
          log.warn?.(`DS Bot: screen capture overlay did not load: ${error instanceof Error ? error.message : String(error)}`)
          if (!settled && active === session) session.finish({ ok: false, error: 'overlay-load-failed' })
        })
      }

      armInitTimer()

      return await sessionPromise
    } catch (error) {
      log.warn?.(`DS Bot: screen capture failed: ${error instanceof Error ? error.message : String(error)}`)
      session.finish({ ok: false, error: 'capture-failed' })
      return await sessionPromise
    }
  }

  return {
    capture,
    isActive: () => active !== null,
    cancelActive({ restore = true, deferRestore = false } = {}) {
      active?.finish({ ok: false, canceled: true }, { restore, deferRestore })
    },
    restorePending() {
      const pending = pendingRestore
      pendingRestore = null
      if (!pending || disposed || isQuitting?.() || active !== null) return false
      const { mainWin, wasHidden, wasFullScreen } = pending
      if (!mainWin || mainWin.isDestroyed?.()) return false
      if (!shouldRestoreWindow(mainWin)) return false
      const stillFullScreen = Boolean(wasFullScreen && mainWin.isFullScreen?.())
      const needsShow = Boolean(wasHidden && !mainWin.isVisible?.())
      const needsFullScreen = Boolean(wasFullScreen && !stillFullScreen)
      let restored = false
      if (needsShow || needsFullScreen) {
        restoreMainWindow(mainWin, needsShow, needsFullScreen)
        restored = true
      }
      if (stillFullScreen && armDeferredFullScreenRestore(mainWin)) {
        restored = true
      }
      return restored
    },
    clearPendingRestore,
    dispose() {
      disposed = true
      for (const [channel, listener] of ipcListeners.splice(0)) {
        try {
          if (typeof ipcMain?.removeListener === 'function') {
            ipcMain.removeListener(channel, listener)
          } else {
            ipcMain?.off?.(channel, listener)
          }
        } catch {}
      }
      clearPendingRestore()
      clearDeferredFullScreenRestore()
      active?.finish({ ok: false, canceled: true }, { restore: false })
    },
  }
}

/**
 * Generates the self-contained HTML for the frameless region capture overlay,
 * matching the approved Stitch design (381b19eb57e246ce934efa2dc5f915b9).
 */
export function overlayHtml(rawLabels = {}, { theme } = {}) {
  const labels = sanitizeCaptureLabels(rawLabels)
  const themeAttr = theme === 'dark' || theme === 'light' ? ` data-theme="${theme}"` : ''
  return `<!DOCTYPE html>
<html lang="en"${themeAttr}>
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'unsafe-inline';" />
  <title>Screen Capture</title>
  <style>
    :root {
      --bt-accent: #4d6bfe;
      --bt-accent-hover: #3b57eb;
      --bt-card: #ffffff;
      --bt-ink: #141414;
      --bt-ink-2: rgba(20, 20, 20, 0.68);
      --bt-line-2: rgba(20, 20, 20, 0.15);
      --bt-hover: rgba(119, 119, 119, 0.12);
      --sc-bar-shadow: 0 10px 28px rgba(15, 23, 42, 0.22), 0 2px 6px rgba(15, 23, 42, 0.08);
      --sc-handle-fill: #ffffff;
    }
    @media (prefers-color-scheme: dark) {
      :root:not([data-theme="light"]) {
        --bt-accent: #4d6bfe;
        --bt-accent-hover: #5f7aff;
        --bt-card: #1f1f1f;
        --bt-ink: #f2f2f2;
        --bt-ink-2: rgba(242, 242, 242, 0.72);
        --bt-line-2: rgba(255, 255, 255, 0.15);
        --bt-hover: rgba(160, 160, 160, 0.16);
        --sc-bar-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.32);
        --sc-handle-fill: #1f1f1f;
      }
    }
    :root[data-theme="dark"] {
      --bt-accent: #4d6bfe;
      --bt-accent-hover: #5f7aff;
      --bt-card: #1f1f1f;
      --bt-ink: #f2f2f2;
      --bt-ink-2: rgba(242, 242, 242, 0.72);
      --bt-line-2: rgba(255, 255, 255, 0.15);
      --bt-hover: rgba(160, 160, 160, 0.16);
      --sc-bar-shadow: 0 12px 32px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.32);
      --sc-handle-fill: #1f1f1f;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: transparent;
      user-select: none;
      -webkit-user-select: none;
      font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .stage {
      position: fixed;
      inset: 0;
      cursor: crosshair;
      overflow: hidden;
    }
    .backdrop {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      object-fit: fill;
      pointer-events: none;
      display: block;
    }
    .dim-veil {
      position: absolute;
      inset: 0;
      background: rgba(10, 15, 28, 0.58);
      pointer-events: none;
    }
    .guide-h, .guide-v {
      position: absolute;
      pointer-events: none;
      display: none;
    }
    .guide-h {
      left: 0;
      right: 0;
      height: 1px;
      border-top: 1px dashed rgba(255, 255, 255, 0.22);
    }
    .guide-v {
      top: 0;
      bottom: 0;
      width: 1px;
      border-left: 1px dashed rgba(255, 255, 255, 0.22);
    }
    .instruction-pill {
      position: absolute;
      top: 20px;
      left: 50%;
      transform: translateX(-50%);
      background: rgba(15, 23, 42, 0.78);
      backdrop-filter: blur(10px);
      -webkit-backdrop-filter: blur(10px);
      border: 1px solid rgba(255, 255, 255, 0.14);
      color: #f8fafc;
      font-size: 13px;
      font-weight: 500;
      padding: 7px 16px;
      border-radius: 9999px;
      letter-spacing: 0.01em;
      box-shadow: 0 8px 20px rgba(0, 0, 0, 0.22);
      white-space: nowrap;
      pointer-events: none;
    }
    .selection-frame {
      position: absolute;
      border: 1.5px solid var(--bt-accent);
      box-shadow: 0 0 0 1px rgba(255, 255, 255, 0.25);
      display: none;
      cursor: move;
    }
    .handle {
      position: absolute;
      width: 10px;
      height: 10px;
      background: var(--sc-handle-fill);
      border: 2px solid var(--bt-accent);
      border-radius: 50%;
      box-shadow: 0 1px 3px rgba(0, 0, 0, 0.25);
    }
    .handle::after {
      content: '';
      position: absolute;
      top: 50%;
      left: 50%;
      width: 28px;
      height: 28px;
      transform: translate(-50%, -50%);
    }
    .handle-tl { top: -5px; left: -5px; cursor: nwse-resize; }
    .handle-tr { top: -5px; right: -5px; cursor: nesw-resize; }
    .handle-bl { bottom: -5px; left: -5px; cursor: nesw-resize; }
    .handle-br { bottom: -5px; right: -5px; cursor: nwse-resize; }
    .dimension-badge {
      position: absolute;
      display: none;
      background: rgba(15, 23, 42, 0.9);
      color: #f8fafc;
      font-size: 12px;
      font-weight: 600;
      font-variant-numeric: tabular-nums;
      padding: 4px 10px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.12);
      box-shadow: 0 4px 12px rgba(0, 0, 0, 0.2);
      letter-spacing: 0.02em;
      pointer-events: none;
      white-space: nowrap;
    }
    .action-bar {
      position: absolute;
      display: none;
      background: var(--bt-card);
      border: 1px solid var(--bt-line-2);
      border-radius: 9999px;
      padding: 5px;
      align-items: center;
      gap: 6px;
      box-shadow: var(--sc-bar-shadow);
    }
    .action-bar.visible { display: flex; }
    .btn {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      height: 32px;
      padding: 0 14px;
      border-radius: 9999px;
      font-size: 13px;
      font-weight: 500;
      border: none;
      cursor: pointer;
      font-family: inherit;
    }
    .btn-cancel {
      background: transparent;
      color: var(--bt-ink-2);
    }
    .btn-cancel:hover { background: var(--bt-hover); color: var(--bt-ink); }
    .btn-confirm {
      background: var(--bt-accent);
      color: #ffffff;
    }
    .btn-confirm:hover { background: var(--bt-accent-hover); }
  </style>
</head>
<body>
  <div class="stage" id="stage">
    <img class="backdrop" id="backdrop" alt="" draggable="false" />
    <div class="dim-veil" id="veil"></div>
    <div class="guide-h" id="guideTop"></div>
    <div class="guide-h" id="guideBottom"></div>
    <div class="guide-v" id="guideLeft"></div>
    <div class="guide-v" id="guideRight"></div>
    <div class="instruction-pill" id="instruction">${escapeHtml(labels.instruction)}</div>
    <div class="selection-frame" id="frame">
      <div class="handle handle-tl" data-handle="tl"></div>
      <div class="handle handle-tr" data-handle="tr"></div>
      <div class="handle handle-bl" data-handle="bl"></div>
      <div class="handle handle-br" data-handle="br"></div>
    </div>
    <div class="dimension-badge" id="badge">0 × 0</div>
    <div class="action-bar" id="actionBar">
      <button class="btn btn-cancel" id="btnCancel" type="button">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <line x1="18" y1="6" x2="6" y2="18"></line>
          <line x1="6" y1="6" x2="18" y2="18"></line>
        </svg>
        <span id="labelCancel">${escapeHtml(labels.cancel)}</span>
      </button>
      <button class="btn btn-confirm" id="btnConfirm" type="button">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <polyline points="20 6 9 17 4 12"></polyline>
        </svg>
        <span id="labelConfirm">${escapeHtml(labels.confirm)}</span>
      </button>
    </div>
  </div>
  <script>
    (() => {
      const api = window.screenCaptureOverlay;
      const stage = document.getElementById('stage');
      const backdrop = document.getElementById('backdrop');
      const veil = document.getElementById('veil');
      const guideTop = document.getElementById('guideTop');
      const guideBottom = document.getElementById('guideBottom');
      const guideLeft = document.getElementById('guideLeft');
      const guideRight = document.getElementById('guideRight');
      const instruction = document.getElementById('instruction');
      const frame = document.getElementById('frame');
      const badge = document.getElementById('badge');
      const actionBar = document.getElementById('actionBar');
      const btnCancel = document.getElementById('btnCancel');
      const btnConfirm = document.getElementById('btnConfirm');
      const labelCancel = document.getElementById('labelCancel');
      const labelConfirm = document.getElementById('labelConfirm');

      let selection = null;
      let dragMode = null;
      let startX = 0;
      let startY = 0;
      let originRect = null;
      let scaleFactor = window.devicePixelRatio || 1;
      let imageWidth = 0;
      let imageHeight = 0;
      let previewReady = !api;

      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const vw = () => window.innerWidth || document.documentElement.clientWidth || 1;
      const vh = () => window.innerHeight || document.documentElement.clientHeight || 1;

      function normalizeRect(x1, y1, x2, y2) {
        const left = clamp(Math.min(x1, x2), 0, vw());
        const top = clamp(Math.min(y1, y2), 0, vh());
        const right = clamp(Math.max(x1, x2), 0, vw());
        const bottom = clamp(Math.max(y1, y2), 0, vh());
        return { x: left, y: top, width: right - left, height: bottom - top };
      }

      function hideSelectionVisuals() {
        veil.style.clipPath = 'none';
        frame.style.display = 'none';
        badge.style.display = 'none';
        actionBar.classList.remove('visible');
        guideTop.style.display = 'none';
        guideBottom.style.display = 'none';
        guideLeft.style.display = 'none';
        guideRight.style.display = 'none';
      }

      function clearSelection() {
        selection = null;
        dragMode = null;
        originRect = null;
        hideSelectionVisuals();
      }

      function renderSelection(showActions) {
        if (!selection || selection.width < 2 || selection.height < 2) {
          if (dragMode) {
            hideSelectionVisuals();
          } else {
            clearSelection();
          }
          return;
        }
        const { x, y, width, height } = selection;
        const right = x + width;
        const bottom = y + height;

        veil.style.clipPath =
          'polygon(0% 0%, 100% 0%, 100% 100%, 0% 100%, ' +
          '0% ' + y + 'px, ' + x + 'px ' + y + 'px, ' +
          x + 'px ' + bottom + 'px, ' + right + 'px ' + bottom + 'px, ' +
          right + 'px ' + y + 'px, 0% ' + y + 'px)';

        guideTop.style.top = y + 'px';
        guideTop.style.display = 'block';
        guideBottom.style.top = bottom + 'px';
        guideBottom.style.display = 'block';
        guideLeft.style.left = x + 'px';
        guideLeft.style.display = 'block';
        guideRight.style.left = right + 'px';
        guideRight.style.display = 'block';

        frame.style.left = x + 'px';
        frame.style.top = y + 'px';
        frame.style.width = width + 'px';
        frame.style.height = height + 'px';
        frame.style.display = 'block';

        const imgW = imageWidth > 0 ? imageWidth : (backdrop.naturalWidth > 0 ? backdrop.naturalWidth : 0);
        const imgH = imageHeight > 0 ? imageHeight : (backdrop.naturalHeight > 0 ? backdrop.naturalHeight : 0);
        const vpW = vw();
        const vpH = vh();
        const scaleX = imgW > 0 ? imgW / vpW : scaleFactor;
        const scaleY = imgH > 0 ? imgH / vpH : scaleFactor;
        let pxW;
        let pxH;
        if (imgW > 0 && imgH > 0) {
          const left = Math.max(0, Math.min(imgW - 1, Math.round(x * scaleX)));
          const top = Math.max(0, Math.min(imgH - 1, Math.round(y * scaleY)));
          const right = Math.max(left + 1, Math.min(imgW, Math.round((x + width) * scaleX)));
          const bottom = Math.max(top + 1, Math.min(imgH, Math.round((y + height) * scaleY)));
          pxW = right - left;
          pxH = bottom - top;
        } else {
          const left = Math.round(x * scaleX);
          const top = Math.round(y * scaleY);
          const right = Math.round((x + width) * scaleX);
          const bottom = Math.round((y + height) * scaleY);
          pxW = Math.max(1, right - left);
          pxH = Math.max(1, bottom - top);
        }
        badge.textContent = pxW + ' \\u00d7 ' + pxH;
        badge.style.display = 'block';
        const badgeTop = y >= 36 ? y - 34 : y + 8;
        const badgeLeft = clamp(x, 8, Math.max(8, vw() - (badge.offsetWidth || 92) - 8));
        badge.style.left = badgeLeft + 'px';
        badge.style.top = badgeTop + 'px';

        if (showActions) {
          actionBar.classList.add('visible');
          const barW = actionBar.offsetWidth || 200;
          const barH = actionBar.offsetHeight || 42;
          const barLeft = clamp(right - barW, 8, Math.max(8, vw() - barW - 8));
          let barTop = bottom + 12;
          if (barTop + barH > vh() - 8) {
            barTop = y >= barH + 12 ? y - barH - 12 : Math.max(8, bottom - barH - 12);
          }
          actionBar.style.left = barLeft + 'px';
          actionBar.style.top = barTop + 'px';
        } else {
          actionBar.classList.remove('visible');
        }
      }

      function confirmCapture() {
        if (!previewReady || !selection || selection.width < 2 || selection.height < 2) return;
        api?.confirm({
          x: selection.x,
          y: selection.y,
          width: selection.width,
          height: selection.height,
          viewportWidth: vw(),
          viewportHeight: vh(),
        });
      }

      function cancelCapture() {
        api?.cancel();
      }

      stage.addEventListener('mousedown', (event) => {
        if (event.button === 2) {
          event.preventDefault();
          cancelCapture();
          return;
        }
        if (event.button !== 0) return;
        if (event.target.closest('#actionBar')) return;
        if (!previewReady) return;
        api?.focusDisplay();

        const handle = event.target.closest('[data-handle]')?.dataset?.handle;
        startX = event.clientX;
        startY = event.clientY;
        if (handle && selection) {
          dragMode = 'resize:' + handle;
          originRect = { ...selection };
          actionBar.classList.remove('visible');
        } else if (event.target === frame && selection) {
          dragMode = 'move';
          originRect = { ...selection };
          actionBar.classList.remove('visible');
        } else {
          dragMode = 'create';
          selection = { x: startX, y: startY, width: 0, height: 0 };
          actionBar.classList.remove('visible');
        }
      });

      window.addEventListener('mousemove', (event) => {
        if (!dragMode) {
          if (!selection) {
            guideTop.style.top = event.clientY + 'px';
            guideTop.style.display = 'block';
            guideLeft.style.left = event.clientX + 'px';
            guideLeft.style.display = 'block';
            guideBottom.style.display = 'none';
            guideRight.style.display = 'none';
          }
          return;
        }

        const cx = clamp(event.clientX, 0, vw());
        const cy = clamp(event.clientY, 0, vh());

        if (dragMode === 'create') {
          selection = normalizeRect(startX, startY, cx, cy);
          renderSelection(false);
        } else if (dragMode === 'move' && originRect) {
          const dx = cx - startX;
          const dy = cy - startY;
          selection = {
            x: clamp(originRect.x + dx, 0, vw() - originRect.width),
            y: clamp(originRect.y + dy, 0, vh() - originRect.height),
            width: originRect.width,
            height: originRect.height,
          };
          renderSelection(false);
        } else if (dragMode.startsWith('resize:') && originRect) {
          const corner = dragMode.slice(7);
          const x1 = corner.includes('l') ? cx : originRect.x;
          const y1 = corner.includes('t') ? cy : originRect.y;
          const x2 = corner.includes('r') ? cx : originRect.x + originRect.width;
          const y2 = corner.includes('b') ? cy : originRect.y + originRect.height;
          selection = normalizeRect(x1, y1, x2, y2);
          renderSelection(false);
        }
      });

      function finishDrag() {
        if (!dragMode) return;
        dragMode = null;
        originRect = null;
        if (selection && selection.width >= 4 && selection.height >= 4) {
          renderSelection(true);
        } else {
          clearSelection();
        }
      }

      window.addEventListener('mouseup', finishDrag);
      window.addEventListener('blur', finishDrag);

      frame.addEventListener('dblclick', (event) => {
        event.preventDefault();
        confirmCapture();
      });

      window.addEventListener('contextmenu', (event) => {
        event.preventDefault();
        cancelCapture();
      });

      window.addEventListener('keydown', (event) => {
        if (event.key === 'Escape') {
          event.preventDefault();
          cancelCapture();
        } else if (
          event.key === 'Enter'
          && !event.target?.closest?.('#actionBar')
          && !event.target?.closest?.('button')
          && selection && selection.width >= 4 && selection.height >= 4
        ) {
          event.preventDefault();
          confirmCapture();
        }
      });

      btnCancel.addEventListener('click', (event) => {
        event.stopPropagation();
        cancelCapture();
      });

      btnConfirm.addEventListener('click', (event) => {
        event.stopPropagation();
        confirmCapture();
      });

      if (api) {
        let previewTimer = null;
        const clearPreviewTimer = () => {
          if (previewTimer !== null) {
            clearTimeout(previewTimer);
            previewTimer = null;
          }
        };
        api.onInit((payload) => {
          clearPreviewTimer();
          previewReady = false;
          clearSelection();
          if (payload?.theme === 'dark' || payload?.theme === 'light') {
            document.documentElement.dataset.theme = payload.theme;
          }
          if (typeof payload?.scaleFactor === 'number' && payload.scaleFactor > 0) scaleFactor = payload.scaleFactor;
          if (typeof payload?.imageWidth === 'number' && payload.imageWidth > 0) imageWidth = Math.round(payload.imageWidth);
          if (typeof payload?.imageHeight === 'number' && payload.imageHeight > 0) imageHeight = Math.round(payload.imageHeight);
          if (payload?.labels?.instruction) instruction.textContent = payload.labels.instruction;
          if (payload?.labels?.cancel) labelCancel.textContent = payload.labels.cancel;
          if (payload?.labels?.confirm) labelConfirm.textContent = payload.labels.confirm;

          if (!payload?.dataUrl) {
            api.reportError?.('overlay-preview-missing');
            return;
          }

          const previewTimeoutMs = typeof payload?.previewTimeoutMs === 'number' && payload.previewTimeoutMs > 0
            ? payload.previewTimeoutMs
            : 5000;
          const expectedSrc = payload.dataUrl;
          let settledLoad = false;
          let loadStarted = false;
          const markReady = () => {
            if (settledLoad || backdrop.src !== expectedSrc) return;
            settledLoad = true;
            clearPreviewTimer();
            previewReady = true;
            api.previewReady?.();
          };
          const markFailed = (reason) => {
            if (settledLoad || backdrop.src !== expectedSrc) return;
            settledLoad = true;
            clearPreviewTimer();
            previewReady = false;
            api.reportError?.(typeof reason === 'string' && reason ? reason : 'overlay-preview-failed');
          };
          previewTimer = setTimeout(() => {
            markFailed('overlay-preview-timeout');
          }, previewTimeoutMs);
          backdrop.onload = () => {
            if (loadStarted || settledLoad || backdrop.src !== expectedSrc) return;
            loadStarted = true;
            if (typeof backdrop.decode === 'function') {
              Promise.resolve(backdrop.decode()).then(markReady, () => { markFailed('overlay-preview-failed'); });
            } else {
              markReady();
            }
          };
          backdrop.onerror = () => { markFailed('overlay-preview-failed'); };
          backdrop.src = expectedSrc;
          if (backdrop.complete && backdrop.naturalWidth > 0) {
            backdrop.onload();
          }
        });
        api.onClear(() => { clearSelection(); });
        api.ready();
      }
    })();
  </script>
</body>
</html>`
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}
