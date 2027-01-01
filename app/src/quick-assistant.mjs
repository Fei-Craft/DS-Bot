// Floating Quick Assistant window and OS-wide global shortcut manager.
// Keeps the floating BrowserWindow isolated from the main window's tray-close lifecycle:
// dismissing or closing it hides it without triggering the tray notice or quitting DS Bot.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'

export const DEFAULT_QUICK_ASSISTANT_SIZE = Object.freeze({ width: 640, height: 460 })
export const MIN_QUICK_ASSISTANT_SIZE = Object.freeze({ width: 480, height: 360 })

export const DEFAULT_QUICK_ASSISTANT_BINDING = Object.freeze({
  code: 'Space',
  mod: false,
  ctrl: false,
  alt: true,
  shift: true,
})

const FUNCTION_CODE = /^F(?:[1-9]|1[0-2])$/
const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight', 'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight', 'MetaLeft', 'MetaRight', 'OSLeft', 'OSRight', 'CapsLock',
])
// Keep `RESERVED_MOD_CODES`, `RESERVED_MAC_MOD_CODES`, and `validateGlobalBinding` in sync with
// `ds-bot/src/client/shortcuts-model.js` (`validateBinding`) and
// `ds-bot/src/client/global-shortcuts-model.js` (`validateGlobalBinding`).
// Maintained separately to respect the `app/src/` -> `ds-bot/src/client/` package boundary.
const RESERVED_MOD_CODES = new Set([
  'KeyC', 'KeyV', 'KeyX', 'KeyA', 'KeyZ', 'KeyQ', 'KeyW', 'KeyH',
  'Digit0', 'Numpad0', 'NumpadAdd', 'NumpadSubtract',
])
const RESERVED_MAC_MOD_CODES = new Set(['KeyM', 'KeyR', 'Minus', 'Equal'])
const MOUSE_CODES = new Set(['MouseBack', 'MouseForward'])
// Keep `ELECTRON_CODE_MAP` and `bindingToAccelerator` in sync with
// `ds-bot/src/client/global-shortcuts-model.js` (`bindingToElectronAccelerator`).
// Maintained separately to respect the `app/src/` -> `ds-bot/src/client/` package boundary.
const ELECTRON_CODE_MAP = {
  Backquote: '`',
  Minus: '-',
  Equal: '=',
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Semicolon: ';',
  Quote: "'",
  Comma: ',',
  Period: '.',
  Slash: '/',
  Space: 'Space',
  Tab: 'Tab',
  Backspace: 'Backspace',
  Delete: 'Delete',
  Escape: 'Escape',
  Insert: 'Insert',
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right',
  Home: 'Home',
  End: 'End',
  PageUp: 'PageUp',
  PageDown: 'PageDown',
  NumpadAdd: 'numadd',
  NumpadSubtract: 'numsub',
  NumpadMultiply: 'nummult',
  NumpadDivide: 'numdiv',
  NumpadDecimal: 'numdec',
}

export function isWaylandSession(platform = process.platform, env = process.env) {
  if (platform !== 'linux') return false
  const sessionType = String(env?.XDG_SESSION_TYPE ?? '').trim().toLowerCase()
  if (sessionType !== '') return sessionType === 'wayland'
  return Boolean(env?.WAYLAND_DISPLAY)
}

export function normalizeGlobalBinding(raw) {
  if (raw === null) return null
  if (!raw || typeof raw !== 'object' || typeof raw.code !== 'string' || raw.code === '') return undefined
  if (MODIFIER_CODES.has(raw.code)) return undefined
  return {
    code: raw.code.slice(0, 32),
    mod: raw.mod === true,
    ctrl: raw.ctrl === true,
    alt: raw.alt === true,
    shift: raw.shift === true,
  }
}

export function validateGlobalBinding(binding, platform = process.platform) {
  if (!binding || typeof binding.code !== 'string' || !binding.code || MODIFIER_CODES.has(binding.code)) {
    return { ok: false, reason: 'modifier-only' }
  }
  if (MOUSE_CODES.has(binding.code)) {
    return { ok: false, reason: 'keyboard-only' }
  }
  const mac = platform === 'darwin'
  const meta = mac ? binding.mod === true : false
  const ctrl = mac ? binding.ctrl === true : (binding.mod === true || binding.ctrl === true)
  const alt = binding.alt === true
  const shift = binding.shift === true
  const hasPrimary = meta || ctrl
  const hasAnyMod = hasPrimary || alt || shift
  if (binding.code === 'Escape' && !hasAnyMod) {
    return { ok: false, reason: 'reserved' }
  }
  if (binding.code === 'Enter' || binding.code === 'NumpadEnter') {
    return { ok: false, reason: 'reserved' }
  }
  if (!mac && ctrl && alt && !FUNCTION_CODE.test(binding.code)) {
    return { ok: false, reason: 'reserved' }
  }
  const onlyShift = shift && !hasPrimary && !alt
  if ((!hasAnyMod || onlyShift) && !FUNCTION_CODE.test(binding.code)) {
    return { ok: false, reason: 'need-modifier' }
  }
  if (hasPrimary && !alt && !shift) {
    if (RESERVED_MOD_CODES.has(binding.code) && (!mac || (meta && !ctrl))) {
      return { ok: false, reason: 'reserved' }
    }
    if (mac && meta && !ctrl && RESERVED_MAC_MOD_CODES.has(binding.code)) {
      return { ok: false, reason: 'reserved' }
    }
  }
  if (!bindingToAccelerator(binding, platform)) {
    return { ok: false, reason: 'invalid' }
  }
  return { ok: true }
}

export function bindingToAccelerator(binding, platform = process.platform) {
  if (!binding || typeof binding.code !== 'string' || !binding.code) return null
  if (MODIFIER_CODES.has(binding.code)) return null
  let key = null
  if (binding.code.startsWith('Key') && binding.code.length === 4) {
    key = binding.code.slice(3).toUpperCase()
  } else if (binding.code.startsWith('Digit') && binding.code.length === 6) {
    key = binding.code.slice(5)
  } else if (FUNCTION_CODE.test(binding.code)) {
    key = binding.code
  } else if (/^Numpad[0-9]$/.test(binding.code)) {
    key = `num${binding.code.slice(6)}`
  } else if (Object.hasOwn(ELECTRON_CODE_MAP, binding.code)) {
    key = ELECTRON_CODE_MAP[binding.code]
  }
  if (!key) return null
  const mac = platform === 'darwin'
  const meta = mac ? binding.mod === true : false
  const ctrl = mac ? binding.ctrl === true : (binding.mod === true || binding.ctrl === true)
  const parts = []
  if (ctrl) parts.push('Control')
  if (binding.alt === true) parts.push('Alt')
  if (binding.shift === true) parts.push('Shift')
  if (meta) parts.push('Command')
  parts.push(key)
  return parts.join('+')
}

export function computeQuickAssistantBounds(workArea, size = DEFAULT_QUICK_ASSISTANT_SIZE) {
  const areaX = Number.isFinite(workArea?.x) ? workArea.x : 0
  const areaY = Number.isFinite(workArea?.y) ? workArea.y : 0
  const areaWidth = Number.isFinite(workArea?.width) && workArea.width > 0 ? workArea.width : 1280
  const areaHeight = Number.isFinite(workArea?.height) && workArea.height > 0 ? workArea.height : 800
  const desiredWidth = Number.isFinite(size?.width) && size.width > 0 ? size.width : DEFAULT_QUICK_ASSISTANT_SIZE.width
  const desiredHeight = Number.isFinite(size?.height) && size.height > 0 ? size.height : DEFAULT_QUICK_ASSISTANT_SIZE.height
  const maxWidth = areaWidth > 24 ? Math.min(areaWidth, Math.max(320, areaWidth - 24)) : areaWidth
  const maxHeight = areaHeight > 24 ? Math.min(areaHeight, Math.max(300, areaHeight - 24)) : areaHeight
  const width = Math.max(1, Math.min(Math.round(desiredWidth), Math.floor(maxWidth)))
  const height = Math.max(1, Math.min(Math.round(desiredHeight), Math.floor(maxHeight)))
  const x = Math.max(areaX, Math.min(areaX + areaWidth - width, areaX + Math.round((areaWidth - width) / 2)))
  const y = Math.max(areaY, Math.min(areaY + areaHeight - height, areaY + Math.round((areaHeight - height) / 2)))
  return { x, y, width, height }
}

function readSavedBindings(storageFile) {
  if (typeof storageFile !== 'string' || storageFile === '') return {}
  try {
    const parsed = JSON.parse(readFileSync(storageFile, 'utf8'))
    if (!parsed || typeof parsed !== 'object' || !parsed.items || typeof parsed.items !== 'object') return {}
    const out = {}
    if (Object.prototype.hasOwnProperty.call(parsed.items, 'quick-assistant')) {
      const normalized = normalizeGlobalBinding(parsed.items['quick-assistant'])
      if (normalized !== undefined) out['quick-assistant'] = normalized
    }
    return out
  } catch {
    return {}
  }
}

function writeSavedBindings(storageFile, bindings, log) {
  if (typeof storageFile !== 'string' || storageFile === '') return
  try {
    mkdirSync(dirname(storageFile), { recursive: true })
    writeFileSync(storageFile, JSON.stringify({ items: bindings }, null, 2))
  } catch (error) {
    log?.warn?.(`DS Bot: could not save global shortcuts: ${error instanceof Error ? error.message : String(error)}`)
  }
}

/**
 * Manages OS-wide Electron `globalShortcut` registrations with persistence,
 * live updates, OS conflict reporting, Wayland detection, and clean `will-quit` teardown.
 */
export function createGlobalShortcutManager({
  globalShortcut,
  platform = process.platform,
  env = process.env,
  storageFile = '',
  onTrigger = () => {},
  onChanged = () => {},
  log = console,
} = {}) {
  const wayland = isWaylandSession(platform, env)
  const saved = readSavedBindings(storageFile)
  const initialBinding = Object.prototype.hasOwnProperty.call(saved, 'quick-assistant')
    ? saved['quick-assistant']
    : { ...DEFAULT_QUICK_ASSISTANT_BINDING }

  let disposed = false
  let anyRegistered = false
  let suspended = false
  let suspendedWasRegistered = false
  let entry = {
    id: 'quick-assistant',
    binding: initialBinding,
    accelerator: initialBinding ? bindingToAccelerator(initialBinding, platform) : null,
    registered: false,
    error: null,
  }

  const snapshot = () => ({
    wayland,
    suspended,
    items: {
      'quick-assistant': {
        id: entry.id,
        binding: entry.binding ? { ...entry.binding } : null,
        accelerator: entry.accelerator,
        registered: entry.registered,
        error: entry.error,
      },
    },
  })

  const persist = () => {
    writeSavedBindings(storageFile, { 'quick-assistant': entry.binding }, log)
  }

  const tryRegister = (accelerator, id) => {
    if (!accelerator || !globalShortcut || typeof globalShortcut.register !== 'function') return false
    try {
      const ok = globalShortcut.register(accelerator, () => {
        if (!disposed) onTrigger(id)
      }) === true
      if (ok) anyRegistered = true
      return ok
    } catch (error) {
      log.warn(`DS Bot: failed to register global shortcut ${accelerator}: ${error instanceof Error ? error.message : String(error)}`)
      return false
    }
  }

  // Electron's globalShortcut.register() returns only a boolean without a platform error code.
  // On Linux Wayland, before any shortcut succeeds in this session, a false return is ambiguous
  // between compositor restriction and an OS shortcut conflict, so we report 'restricted'
  // (surfaced inline as "already used by another app or restricted on Wayland") and switch to
  // 'os-conflict' once any registration succeeds in the session.
  const failureReason = () => (wayland && !anyRegistered ? 'restricted' : 'os-conflict')

  const tryUnregister = (accelerator) => {
    if (!accelerator || !globalShortcut || typeof globalShortcut.unregister !== 'function') return
    try { globalShortcut.unregister(accelerator) } catch { /* ignore */ }
  }

  const emitChange = () => {
    try { onChanged(snapshot()) } catch { /* ignore */ }
  }

  const install = () => {
    if (disposed) return snapshot()
    if (!entry.binding) {
      entry = { ...entry, accelerator: null, registered: false, error: null }
      emitChange()
      return snapshot()
    }
    const validation = validateGlobalBinding(entry.binding, platform)
    const accelerator = validation.ok ? bindingToAccelerator(entry.binding, platform) : null
    if (!accelerator) {
      entry = { ...entry, accelerator: null, registered: false, error: 'invalid' }
      emitChange()
      return snapshot()
    }
    const ok = tryRegister(accelerator, entry.id)
    entry = {
      ...entry,
      accelerator,
      registered: ok,
      error: ok ? null : failureReason(),
    }
    if (!ok) {
      log.warn(`DS Bot: global shortcut ${accelerator} could not be registered (already in use or restricted)`)
    }
    emitChange()
    return snapshot()
  }

  const setSuspended = (next) => {
    const want = next === true
    if (disposed || want === suspended) return snapshot()
    suspended = want
    if (suspended) {
      suspendedWasRegistered = Boolean(entry.registered && entry.accelerator)
      if (suspendedWasRegistered) tryUnregister(entry.accelerator)
      return snapshot()
    }
    const shouldRestore = suspendedWasRegistered
    suspendedWasRegistered = false
    if (shouldRestore && entry.binding && entry.accelerator) {
      const ok = tryRegister(entry.accelerator, entry.id)
      if (!ok) {
        entry = { ...entry, registered: false, error: failureReason() }
        emitChange()
      }
    }
    return snapshot()
  }

  const set = (id, rawBinding) => {
    if (disposed) return { ok: false, reason: 'disposed', state: snapshot() }
    if (id !== 'quick-assistant') return { ok: false, reason: 'unknown', state: snapshot() }
    const nextBinding = normalizeGlobalBinding(rawBinding)
    if (nextBinding === undefined) return { ok: false, reason: 'invalid', state: snapshot() }
    if (nextBinding !== null && !validateGlobalBinding(nextBinding, platform).ok) {
      return { ok: false, reason: 'invalid', state: snapshot() }
    }

    const wasSuspended = suspended
    suspended = false
    suspendedWasRegistered = false
    const prevEntry = { ...entry }
    if (!wasSuspended && prevEntry.registered && prevEntry.accelerator) {
      tryUnregister(prevEntry.accelerator)
    }

    if (nextBinding === null) {
      entry = { id, binding: null, accelerator: null, registered: false, error: null }
      persist()
      const state = snapshot()
      emitChange()
      return { ok: true, state }
    }

    const nextAccelerator = bindingToAccelerator(nextBinding, platform)
    if (!nextAccelerator) {
      if (prevEntry.registered && prevEntry.accelerator) {
        const restored = tryRegister(prevEntry.accelerator, id)
        if (!restored) {
          entry = { ...prevEntry, registered: false, error: failureReason() }
          emitChange()
        }
      }
      return { ok: false, reason: 'invalid', state: snapshot() }
    }

    const ok = tryRegister(nextAccelerator, id)
    if (!ok) {
      // Restore the previous working binding so the user does not lose an active hotkey on conflict.
      let restored = false
      if (prevEntry.registered && prevEntry.accelerator) {
        restored = tryRegister(prevEntry.accelerator, id)
      }
      entry = {
        ...prevEntry,
        registered: restored,
        error: restored ? null : (prevEntry.registered && prevEntry.accelerator ? failureReason() : prevEntry.error),
      }
      const state = snapshot()
      emitChange()
      return { ok: false, reason: failureReason(), accelerator: nextAccelerator, state }
    }

    entry = {
      id,
      binding: nextBinding,
      accelerator: nextAccelerator,
      registered: true,
      error: null,
    }
    persist()
    const state = snapshot()
    emitChange()
    return { ok: true, state }
  }

  const reset = (id) => {
    if (disposed) return { ok: false, reason: 'disposed', state: snapshot() }
    if (id !== 'quick-assistant') return { ok: false, reason: 'unknown', state: snapshot() }
    return set(id, { ...DEFAULT_QUICK_ASSISTANT_BINDING })
  }

  const dispose = () => {
    if (disposed) return
    disposed = true
    suspended = false
    suspendedWasRegistered = false
    try {
      if (entry.registered && entry.accelerator) tryUnregister(entry.accelerator)
    } catch (error) {
      log.warn(`DS Bot: failed to unregister global shortcuts: ${error instanceof Error ? error.message : String(error)}`)
    }
    entry = { ...entry, registered: false }
  }

  return {
    install,
    set,
    reset,
    setSuspended,
    getState: snapshot,
    getAccelerator: (id = 'quick-assistant') => (id === 'quick-assistant' && entry.registered ? entry.accelerator : undefined),
    dispose,
  }
}

/**
 * Manages the dedicated floating Quick Assistant BrowserWindow.
 * Loads `${origin}/?view=quick-assistant` using the same preload and sandboxed session
 * as the main window, positions on the cursor's active display, auto-hides on blur when
 * unpinned, and cleanly destroys itself on quit.
 */
export function createQuickAssistant({
  BrowserWindow,
  screen,
  app,
  nativeTheme,
  platform = process.platform,
  origin,
  preload,
  windowIcon,
  ready = () => true,
  isQuitting = () => false,
  getSystemLanguage = () => '',
  isMainVisible = () => false,
  openMain = () => {},
  openExternal = () => {},
  sendToFrame = (contents, channel, ...args) => {
    if (contents && !contents.isDestroyed?.()) contents.send?.(channel, ...args)
  },
  log = console,
}) {
  let win = null
  let pinned = false
  let contentProtected = false
  let themeOverride = null // 'dark' | 'light' | null (follow nativeTheme)
  let destroying = false
  let blurGuardUntil = 0
  let offNativeTheme = null

  const backgroundColorForTheme = () => {
    const dark = themeOverride === 'dark'
      ? true
      : themeOverride === 'light'
        ? false
        : Boolean(nativeTheme?.shouldUseDarkColors)
    return dark ? '#18181b' : '#ffffff'
  }

  const applyWindowBackground = (target) => {
    if (!target || target.isDestroyed?.()) return
    try { target.setBackgroundColor?.(backgroundColorForTheme()) } catch { /* ignore */ }
  }

  const hasOtherVisibleWindow = () => {
    try {
      const all = typeof BrowserWindow?.getAllWindows === 'function' ? BrowserWindow.getAllWindows() : []
      return all.some(w => w && w !== win && !w.isDestroyed?.() && w.isVisible?.())
    } catch {
      return false
    }
  }

  const currentOrigin = () => (typeof origin === 'function' ? origin() : origin)
  const targetUrl = () => {
    const base = currentOrigin()
    return base ? `${base}/?view=quick-assistant` : ''
  }
  const isSameOriginUrl = (url) => {
    const base = currentOrigin()
    return typeof url === 'string' && typeof base === 'string' && base !== '' && url.startsWith(`${base}/`)
  }
  const openExternalSafe = (url) => {
    if (typeof url === 'string' && /^https?:\/\//iu.test(url)) {
      try { void openExternal(url) } catch { /* ignore */ }
    }
  }

  const getCursorDisplayWorkArea = () => {
    try {
      const point = screen?.getCursorScreenPoint?.()
      const display = (point && screen?.getDisplayNearestPoint?.(point)) || screen?.getPrimaryDisplay?.()
      return display?.workArea ?? { x: 0, y: 0, width: 1280, height: 800 }
    } catch {
      return { x: 0, y: 0, width: 1280, height: 800 }
    }
  }

  const placeOnCursorDisplay = (target) => {
    if (!target || target.isDestroyed?.()) return
    const currentBounds = typeof target.getBounds === 'function' ? target.getBounds() : DEFAULT_QUICK_ASSISTANT_SIZE
    const bounds = computeQuickAssistantBounds(getCursorDisplayWorkArea(), {
      width: currentBounds?.width || DEFAULT_QUICK_ASSISTANT_SIZE.width,
      height: currentBounds?.height || DEFAULT_QUICK_ASSISTANT_SIZE.height,
    })
    const minWidth = Math.min(MIN_QUICK_ASSISTANT_SIZE.width, bounds.width)
    const minHeight = Math.min(MIN_QUICK_ASSISTANT_SIZE.height, bounds.height)
    try { target.setMinimumSize?.(minWidth, minHeight) } catch { /* ignore */ }
    try { target.setBounds?.(bounds) } catch { /* ignore */ }
  }

  const notifyState = (visible) => {
    if (!win || win.isDestroyed?.()) return
    const payload = typeof visible === 'boolean' ? { pinned, visible } : { pinned }
    sendToFrame(win.webContents, 'ds-bot:quick-assistant-state', payload)
  }

  const discardBrokenWindow = (target) => {
    if (!target || win !== target) return
    win = null
    offNativeTheme?.()
    offNativeTheme = null
    if (target.isDestroyed?.()) return
    try {
      if (typeof target.destroy === 'function') target.destroy()
      else target.close?.()
    } catch { /* ignore */ }
  }

  const ensureWindow = () => {
    if (win && !win.isDestroyed?.()) return win
    const baseOrigin = currentOrigin()
    const url = targetUrl()
    if (!baseOrigin || !url) return null

    const bounds = computeQuickAssistantBounds(getCursorDisplayWorkArea(), DEFAULT_QUICK_ASSISTANT_SIZE)
    const minWidth = Math.min(MIN_QUICK_ASSISTANT_SIZE.width, bounds.width)
    const minHeight = Math.min(MIN_QUICK_ASSISTANT_SIZE.height, bounds.height)
    const created = new BrowserWindow({
      ...bounds,
      minWidth,
      minHeight,
      title: 'DS Bot Quick Assistant',
      icon: windowIcon,
      frame: false,
      alwaysOnTop: true,
      skipTaskbar: true,
      resizable: true,
      movable: true,
      fullscreenable: false,
      maximizable: false,
      minimizable: false,
      hasShadow: true,
      show: false,
      backgroundColor: backgroundColorForTheme(),
      webPreferences: {
        preload,
        contextIsolation: true,
        sandbox: true,
        additionalArguments: [`--ds-bot-origin=${baseOrigin}`, '--ds-bot-quick-assistant=1'],
      },
    })

    if (platform === 'darwin') {
      try { created.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true }) } catch { /* ignore */ }
      try { created.setAlwaysOnTop?.(true, 'floating') } catch { /* ignore */ }
    } else {
      try { created.setAlwaysOnTop?.(true, 'floating') } catch {
        try { created.setAlwaysOnTop?.(true) } catch { /* ignore */ }
      }
    }

    // Explicitly confine Quick Assistant webContents to the Host origin and route
    // external http(s) links to the OS browser instead of opening Electron windows.
    created.webContents?.setWindowOpenHandler?.((details) => {
      openExternalSafe(details?.url)
      return { action: 'deny' }
    })
    created.webContents?.on?.('will-navigate', (event, navUrl) => {
      if (isSameOriginUrl(navUrl)) return
      event?.preventDefault?.()
      openExternalSafe(navUrl)
    })
    created.webContents?.on?.('will-redirect', (details, legacyUrl) => {
      const navUrl = typeof details?.url === 'string' ? details.url : legacyUrl
      if (details?.isMainFrame === false) {
        details?.preventDefault?.()
        return
      }
      if (isSameOriginUrl(navUrl)) return
      details?.preventDefault?.()
      openExternalSafe(navUrl)
    })
    created.webContents?.on?.('will-frame-navigate', (details) => {
      if (details?.isMainFrame === true) return
      details?.preventDefault?.()
    })

    // Closing the floating window hides it; it never triggers the tray close notice or quits DS Bot.
    // Allow close to proceed when destroying or when the app is quitting / OS session is ending
    // so quit, relaunch, and OS shutdown/logout are never blocked.
    created.on('close', (event) => {
      if (destroying || isQuitting()) return
      event?.preventDefault?.()
      hide()
    })

    created.on('blur', () => {
      if (destroying || isQuitting() || pinned) return
      if (Date.now() < blurGuardUntil) return
      hide()
    })

    created.webContents?.on?.('render-process-gone', (_event, details) => {
      if (details?.reason === 'clean-exit') return
      log.warn(`DS Bot: Quick Assistant renderer gone (reason=${details?.reason ?? 'unknown'})`)
      discardBrokenWindow(created)
    })

    created.webContents?.on?.('did-fail-load', (_event, errorCode, errorDescription, _validatedURL, isMainFrame) => {
      if (isMainFrame === false || errorCode === -3) return
      log.warn(`DS Bot: Quick Assistant failed to load (${errorCode}): ${errorDescription ?? 'unknown'}`)
      discardBrokenWindow(created)
    })

    if (contentProtected) {
      try { created.setContentProtection?.(true) } catch { /* ignore */ }
    }

    if (typeof nativeTheme?.on === 'function') {
      const onNativeThemeUpdated = () => {
        if (themeOverride === null) applyWindowBackground(win)
      }
      nativeTheme.on('updated', onNativeThemeUpdated)
      offNativeTheme = () => {
        try { nativeTheme.removeListener?.('updated', onNativeThemeUpdated) } catch { /* ignore */ }
      }
    }

    created.on('closed', () => {
      if (win === created) {
        win = null
        offNativeTheme?.()
        offNativeTheme = null
      }
    })

    win = created
    Promise.resolve(created.loadURL?.(url)).catch((error) => {
      log.warn(`DS Bot: Quick Assistant failed to load: ${error instanceof Error ? error.message : String(error)}`)
      discardBrokenWindow(created)
    })
    return created
  }

  const show = () => {
    if (destroying || isQuitting() || !ready()) return false
    const target = ensureWindow()
    if (!target || target.isDestroyed?.()) return false
    placeOnCursorDisplay(target)
    if (platform === 'darwin') {
      try { target.setVisibleOnAllWorkspaces?.(true, { visibleOnFullScreen: true, skipTransformProcessType: true }) } catch { /* ignore */ }
      try { target.setAlwaysOnTop?.(true, 'floating') } catch { /* ignore */ }
    }
    const lang = typeof getSystemLanguage === 'function' ? getSystemLanguage() : ''
    if (typeof lang === 'string' && lang) {
      sendToFrame(target.webContents, 'ds-bot:system-language', lang)
    }
    sendToFrame(target.webContents, 'ds-bot:quick-assistant-shown', { pinned })
    blurGuardUntil = Date.now() + 180
    target.show?.()
    target.focus?.()
    return true
  }

  const hide = (options) => {
    const skipAppHide = options?.skipAppHide === true
    if (!win || win.isDestroyed?.()) return false
    if (typeof win.isVisible === 'function' && !win.isVisible()) return false
    win.hide?.()
    notifyState(false)
    // On macOS, only hide the app to return OS focus to the previous app when neither the
    // main window nor any other auxiliary window (e.g. screenshot/indicator overlay) is visible.
    if (!skipAppHide && platform === 'darwin' && !isMainVisible() && !hasOtherVisibleWindow()) {
      try { app?.hide?.() } catch { /* ignore */ }
    }
    return true
  }

  const toggle = () => {
    if (win && !win.isDestroyed?.() && win.isVisible?.()) {
      return hide()
    }
    return show()
  }

  const setPinned = (next) => {
    pinned = Boolean(next)
    if (win && !win.isDestroyed?.()) {
      try { win.setAlwaysOnTop?.(true, 'floating') } catch {
        try { win.setAlwaysOnTop?.(true) } catch { /* ignore */ }
      }
    }
    notifyState()
    return { pinned }
  }

  const setContentProtection = (enabled) => {
    contentProtected = Boolean(enabled)
    if (win && !win.isDestroyed?.()) {
      try { win.setContentProtection?.(contentProtected) } catch { /* ignore */ }
    }
    return { contentProtected }
  }

  const setTheme = (mode) => {
    themeOverride = mode === 'dark' || mode === 'light' ? mode : null
    applyWindowBackground(win)
    return { theme: themeOverride }
  }

  const openInMain = (sessionId) => {
    hide({ skipAppHide: true })
    openMain(typeof sessionId === 'string' && sessionId.trim() !== '' ? sessionId.trim() : undefined)
  }

  const destroy = () => {
    destroying = true
    offNativeTheme?.()
    offNativeTheme = null
    const target = win
    win = null
    if (!target || target.isDestroyed?.()) return
    try {
      if (typeof target.destroy === 'function') target.destroy()
      else target.close?.()
    } catch (error) {
      log.warn(`DS Bot: Quick Assistant did not destroy cleanly: ${error instanceof Error ? error.message : String(error)}`)
    }
  }

  return {
    show,
    hide,
    toggle,
    setPinned,
    setContentProtection,
    setTheme,
    openInMain,
    destroy,
    getState: () => ({ pinned, contentProtected }),
    isPinned: () => pinned,
    isVisible: () => Boolean(win && !win.isDestroyed?.() && win.isVisible?.()),
    window: () => win,
  }
}
