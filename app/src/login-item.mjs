// Cross-platform launch-at-login manager for the desktop app: persists the user's
// preference atomically in userData/login-item-prefs.json, applies OS registration via
// Electron login-item APIs on Windows/macOS or an XDG autostart .desktop entry on Linux,
// and skips OS writes in unpackaged development runs.
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'

export const LOGIN_ITEM_PREFS_FILE = 'login-item-prefs.json'
export const LINUX_DESKTOP_FILE = 'dsbot.desktop'

const SUPPORTED_PLATFORMS = new Set(['win32', 'darwin', 'linux'])
// Characters that require double-quoting in a FreeDesktop Exec= value.
const DESKTOP_EXEC_NEEDS_QUOTE = /[\s"'\\><~|&;$*?#()`]/u

function writeFileAtomic(file, content) {
  mkdirSync(dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  try {
    writeFileSync(temporary, content)
    renameSync(temporary, file)
  } catch (error) {
    try { unlinkSync(temporary) } catch { /* ignore cleanup failure */ }
    throw error
  }
}

/** Read persisted launch-at-login preference; missing or corrupt files default to false. */
export function readLoginItemPrefs(file) {
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const lastExecPath = typeof parsed.lastExecPath === 'string' && parsed.lastExecPath.trim() !== ''
        ? parsed.lastExecPath
        : null
      return lastExecPath !== null
        ? { openAtLogin: parsed.openAtLogin === true, lastExecPath }
        : { openAtLogin: parsed.openAtLogin === true }
    }
  } catch { /* missing or unreadable file defaults to false */ }
  return { openAtLogin: false }
}

/** Atomically persist `{ openAtLogin, lastExecPath? }` under userData. */
export function writeLoginItemPrefs(file, openAtLogin, lastExecPath = null) {
  const payload = { openAtLogin: openAtLogin === true }
  if (typeof lastExecPath === 'string' && lastExecPath.trim() !== '') {
    payload.lastExecPath = lastExecPath
  }
  writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/** Resolve the executable path to register with the OS autostart mechanism. */
export function resolveExecutablePath({ platform = process.platform, execPath = process.execPath, env = process.env } = {}) {
  if (platform === 'win32') {
    const portable = typeof env?.PORTABLE_EXECUTABLE_FILE === 'string' ? env.PORTABLE_EXECUTABLE_FILE.trim() : ''
    if (portable !== '') return portable
  }
  if (platform === 'linux') {
    const appImage = typeof env?.APPIMAGE === 'string' ? env.APPIMAGE.trim() : ''
    if (appImage !== '') return appImage
  }
  return execPath
}

/** Quote and escape an executable path for a Linux XDG .desktop Exec= line. */
export function formatDesktopExec(execPath) {
  // Per FreeDesktop Desktop Entry spec, literal '%' in Exec= must be escaped as '%%'.
  const value = String(execPath ?? '').replace(/%/gu, '%%')
  if (!DESKTOP_EXEC_NEEDS_QUOTE.test(value)) return value
  // 1. Exec-level quoting escapes \, ", $, and ` with a leading backslash.
  // 2. Desktop Entry string-value escaping doubles every backslash so the keyfile
  //    parser preserves the Exec-level escapes (e.g. literal '\' -> '\\\\', '$' -> '\\$').
  const execEscaped = value.replace(/([\\"$`])/gu, '\\$1')
  const keyfileEscaped = execEscaped.replace(/\\/gu, '\\\\')
  return `"${keyfileEscaped}"`
}

/** Build the XDG autostart .desktop entry contents for DS Bot on Linux. */
export function buildLinuxDesktopEntry(execPath) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=DS Bot',
    'Comment=Start DS Bot automatically when you sign in',
    `Exec=${formatDesktopExec(execPath)}`,
    'Icon=dsbot',
    'Terminal=false',
    'StartupNotify=false',
    'X-GNOME-Autostart-enabled=true',
    '',
  ].join('\n')
}

/** Resolve the Linux XDG autostart .desktop file path. */
export function linuxAutostartFile({ env = process.env, homeDir = homedir() } = {}) {
  const xdgConfigHome = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : ''
  // Per XDG Base Directory spec, relative XDG_CONFIG_HOME values must be ignored.
  const configDir = xdgConfigHome !== '' && isAbsolute(xdgConfigHome) ? xdgConfigHome : join(homeDir, '.config')
  return join(configDir, 'autostart', LINUX_DESKTOP_FILE)
}

function hasLinuxDesktopDisableFlag(content) {
  return /^\s*Hidden\s*=\s*true\s*$/imu.test(content)
    || /^\s*X-GNOME-Autostart-enabled\s*=\s*false\s*$/imu.test(content)
}

function parseLinuxDesktopExec(content) {
  const match = /^\s*Exec\s*=\s*(.+?)\s*$/imu.exec(content)
  return match ? match[1] : null
}

function isLinuxDesktopEntryEnabled(file, expectedExecPath = null) {
  if (!existsSync(file)) return false
  try {
    const content = readFileSync(file, 'utf8')
    if (hasLinuxDesktopDisableFlag(content)) return false
    if (typeof expectedExecPath === 'string' && expectedExecPath !== '') {
      if (parseLinuxDesktopExec(content) !== formatDesktopExec(expectedExecPath)) return false
    }
    return true
  } catch {
    return false
  }
}

function isLinuxDesktopEntryDisabled(file) {
  if (!existsSync(file)) return false
  try {
    return hasLinuxDesktopDisableFlag(readFileSync(file, 'utf8'))
  } catch {
    return false
  }
}

/**
 * Create a cross-platform login-item manager bound to an Electron `app` instance and
 * preference file path (or getter returning the path).
 */
export function createLoginItemManager({
  app,
  prefsFile,
  platform = process.platform,
  execPath = process.execPath,
  env = process.env,
  homeDir = homedir(),
}) {
  const resolvePrefsFile = () => (typeof prefsFile === 'function' ? prefsFile() : prefsFile)
  const supportedPlatform = SUPPORTED_PLATFORMS.has(platform)

  const unsupportedState = () => {
    if (!supportedPlatform) return { enabled: false, supported: false, reason: 'unsupported' }
    if (!app?.isPackaged) return { enabled: false, supported: false, reason: 'unpackaged' }
    return null
  }

  const applyOs = (enabled) => {
    if (platform === 'win32') {
      const targetPath = resolveExecutablePath({ platform, execPath, env })
      app.setLoginItemSettings({ openAtLogin: enabled, path: targetPath })
      return
    }
    if (platform === 'darwin') {
      app.setLoginItemSettings({ openAtLogin: enabled })
      return
    }
    if (platform === 'linux') {
      const desktopFile = linuxAutostartFile({ env, homeDir })
      if (enabled) {
        const targetPath = resolveExecutablePath({ platform, execPath, env })
        writeFileAtomic(desktopFile, buildLinuxDesktopEntry(targetPath))
      } else {
        try {
          unlinkSync(desktopFile)
        } catch (error) {
          if (error?.code !== 'ENOENT') throw error
        }
      }
    }
  }

  const get = () => {
    const blocked = unsupportedState()
    if (blocked !== null) return blocked
    if (platform === 'linux') {
      const targetPath = resolveExecutablePath({ platform, execPath, env })
      return { enabled: isLinuxDesktopEntryEnabled(linuxAutostartFile({ env, homeDir }), targetPath), supported: true, reason: null }
    }
    if (platform === 'win32') {
      const targetPath = resolveExecutablePath({ platform, execPath, env })
      const settings = app.getLoginItemSettings({ path: targetPath })
      return { enabled: Boolean(settings?.openAtLogin), supported: true, reason: null }
    }
    const settings = app.getLoginItemSettings()
    return { enabled: Boolean(settings?.openAtLogin), supported: true, reason: null }
  }

  const set = (enabled) => {
    if (typeof enabled !== 'boolean') {
      throw new Error('DS Bot: loginItem enabled must be a boolean')
    }
    const blocked = unsupportedState()
    if (blocked !== null) return blocked
    const previous = get()
    applyOs(enabled)
    const targetPath = enabled ? resolveExecutablePath({ platform, execPath, env }) : null
    try {
      writeLoginItemPrefs(resolvePrefsFile(), enabled, targetPath)
    } catch (error) {
      if (previous.enabled !== enabled) {
        try { applyOs(previous.enabled) } catch { /* best-effort rollback */ }
      }
      throw error
    }
    return { enabled, supported: true, reason: null }
  }

  const reconcile = () => {
    const blocked = unsupportedState()
    if (blocked !== null) return blocked
    const prefsPath = resolvePrefsFile()
    const saved = readLoginItemPrefs(prefsPath)
    const currentExecPath = resolveExecutablePath({ platform, execPath, env })

    // If prefs say disabled but the user re-enabled launch at login in OS settings,
    // sync prefs back to enabled + currentExecPath so future upgrades still reconcile.
    if (!saved.openAtLogin) {
      const current = get()
      if (current.enabled) {
        writeLoginItemPrefs(prefsPath, true, currentExecPath)
      }
      return current
    }

    const hasRecordedPath = typeof saved.lastExecPath === 'string'
    const pathChanged = hasRecordedPath && saved.lastExecPath !== currentExecPath

    if (platform === 'linux') {
      const desktopFile = linuxAutostartFile({ env, homeDir })
      // Respect explicit external disable markers or external deletion of dsbot.desktop
      // when the executable path has not changed (consistent with Windows/macOS).
      if (isLinuxDesktopEntryDisabled(desktopFile) || (!existsSync(desktopFile) && hasRecordedPath && !pathChanged)) {
        writeLoginItemPrefs(prefsPath, false)
        return { enabled: false, supported: true, reason: null }
      }
      const current = get()
      if (!current.enabled || pathChanged) {
        applyOs(true)
      }
      if (!hasRecordedPath || pathChanged) {
        writeLoginItemPrefs(prefsPath, true, currentExecPath)
      }
      return { enabled: true, supported: true, reason: null }
    }

    // On Windows and macOS, respect external OS-level disabling when the executable path
    // has not changed; only re-register on first write or after an upgrade/relocation.
    const current = get()
    if (!current.enabled && hasRecordedPath && !pathChanged) {
      writeLoginItemPrefs(prefsPath, false)
      return { enabled: false, supported: true, reason: null }
    }
    if (!current.enabled || pathChanged) {
      applyOs(true)
    }
    if (!hasRecordedPath || pathChanged) {
      writeLoginItemPrefs(prefsPath, true, currentExecPath)
    }
    return { enabled: true, supported: true, reason: null }
  }

  return { get, set, reconcile }
}
