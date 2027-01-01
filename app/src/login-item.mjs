// Cross-platform launch-at-login manager for the desktop app: persists the user's
// preference atomically in userData/login-item-prefs.json, applies OS registration via
// Electron login-item APIs on Windows/macOS or an XDG autostart .desktop entry on Linux,
// and skips OS writes in unpackaged development runs.
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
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
      const result = { openAtLogin: parsed.openAtLogin === true }
      if (typeof parsed.lastExecPath === 'string' && parsed.lastExecPath.trim() !== '') {
        result.lastExecPath = parsed.lastExecPath
      }
      if (typeof parsed.ignoredExecPath === 'string' && parsed.ignoredExecPath.trim() !== '') {
        result.ignoredExecPath = parsed.ignoredExecPath
      }
      if (typeof parsed.pendingTarget === 'boolean') {
        result.pendingTarget = parsed.pendingTarget
        if (typeof parsed.pendingDesktopContent === 'string') {
          result.pendingDesktopContent = parsed.pendingDesktopContent
        }
        if (parsed.pendingDesktopUnreadable === true) {
          result.pendingDesktopUnreadable = true
        }
      }
      return result
    }
  } catch { /* missing or unreadable file defaults to false */ }
  return { openAtLogin: false }
}

/** Atomically persist `{ openAtLogin, lastExecPath?, ignoredExecPath?, pendingTarget?, pendingDesktopContent?, pendingDesktopUnreadable? }` under userData. */
export function writeLoginItemPrefs(
  file,
  openAtLogin,
  lastExecPath = null,
  { pendingTarget = null, pendingDesktopContent = null, pendingDesktopUnreadable = false, ignoredExecPath = null } = {},
) {
  const payload = { openAtLogin: openAtLogin === true }
  if (typeof lastExecPath === 'string' && lastExecPath.trim() !== '') {
    payload.lastExecPath = lastExecPath
  }
  if (typeof ignoredExecPath === 'string' && ignoredExecPath.trim() !== '') {
    payload.ignoredExecPath = ignoredExecPath
  }
  if (typeof pendingTarget === 'boolean') {
    payload.pendingTarget = pendingTarget
    if (typeof pendingDesktopContent === 'string') {
      payload.pendingDesktopContent = pendingDesktopContent
    }
    if (pendingDesktopUnreadable === true) {
      payload.pendingDesktopUnreadable = true
    }
  }
  writeFileAtomic(file, `${JSON.stringify(payload, null, 2)}\n`)
  return payload
}

/** Resolve the executable path to register with the OS autostart mechanism. */
export function resolveExecutablePath({ platform = process.platform, execPath = process.execPath, env = process.env } = {}) {
  if (platform === 'win32') {
    const portable = typeof env?.PORTABLE_EXECUTABLE_FILE === 'string' ? env.PORTABLE_EXECUTABLE_FILE : ''
    if (portable.trim() !== '') return portable
  }
  if (platform === 'linux') {
    const appImage = typeof env?.APPIMAGE === 'string' ? env.APPIMAGE : ''
    if (appImage.trim() !== '') return appImage
  }
  return execPath
}

function escapeDesktopString(value, { escapeEdgeSpaces = false } = {}) {
  let escaped = String(value ?? '')
    .replace(/\\/gu, '\\\\')
    .replace(/\n/gu, '\\n')
    .replace(/\r/gu, '\\r')
    .replace(/\t/gu, '\\t')
  if (escapeEdgeSpaces) {
    // Per FreeDesktop Desktop Entry spec, leading and trailing spaces in string values
    // are stripped by keyfile parsers unless escaped as \s.
    escaped = escaped
      .replace(/^ +/u, spaces => '\\s'.repeat(spaces.length))
      .replace(/ +$/u, spaces => '\\s'.repeat(spaces.length))
  }
  return escaped
}

/** Quote and escape an executable path for a Linux XDG .desktop Exec= line. */
export function formatDesktopExec(execPath) {
  // Per FreeDesktop Desktop Entry spec, literal '%' in Exec= must be escaped as '%%'.
  const value = String(execPath ?? '').replace(/%/gu, '%%')
  if (!DESKTOP_EXEC_NEEDS_QUOTE.test(value)) return value
  // 1. Exec-level quoting escapes \, ", $, and ` with a leading backslash.
  // 2. Desktop Entry string-value escaping doubles every backslash and escapes control
  //    characters (\n, \r, \t) so the keyfile parser preserves the Exec-level escapes.
  const execEscaped = value.replace(/([\\"$`])/gu, '\\$1')
  return `"${escapeDesktopString(execEscaped)}"`
}

/** Build the XDG autostart .desktop entry contents for DS Bot on Linux. */
export function buildLinuxDesktopEntry(execPath) {
  return [
    '[Desktop Entry]',
    'Type=Application',
    'Name=DS Bot',
    'Comment=Start DS Bot automatically when you sign in',
    `TryExec=${escapeDesktopString(execPath, { escapeEdgeSpaces: true })}`,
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
  const xdgConfigHome = typeof env?.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME : ''
  // Per XDG Base Directory spec, relative XDG_CONFIG_HOME values must be ignored.
  const configDir = xdgConfigHome.trim() !== '' && isAbsolute(xdgConfigHome) ? xdgConfigHome : join(homeDir, '.config')
  return join(configDir, 'autostart', LINUX_DESKTOP_FILE)
}

/** Parse key-value pairs strictly within the [Desktop Entry] group (case-sensitive keys). */
function parseLinuxDesktopEntry(content) {
  const fields = Object.create(null)
  let inDesktopEntry = false
  for (const rawLine of content.split(/\r?\n/u)) {
    const trimmed = rawLine.trim()
    if (trimmed === '' || trimmed.startsWith('#')) continue
    if (trimmed.startsWith('[') && trimmed.endsWith(']')) {
      if (inDesktopEntry) break
      inDesktopEntry = trimmed === '[Desktop Entry]'
      continue
    }
    if (!inDesktopEntry) continue
    const eq = rawLine.indexOf('=')
    if (eq === -1) continue
    const key = rawLine.slice(0, eq).trim()
    const value = rawLine.slice(eq + 1).trim()
    if (key !== '') fields[key] = value
  }
  return fields
}

function unescapeDesktopString(raw) {
  let out = ''
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[++i]
      if (next === 's') out += ' '
      else if (next === 'n') out += '\n'
      else if (next === 't') out += '\t'
      else if (next === 'r') out += '\r'
      else if (next === '\\') out += '\\'
      else out += `\\${next}`
    } else {
      out += ch
    }
  }
  return out
}

/**
 * Extract the executable path (argv[0]) from a Linux XDG .desktop Exec= value,
 * applying FreeDesktop keyfile string unescaping, Exec quoting, and '%%' unescaping.
 */
export function parseDesktopExecArgv0(rawExec) {
  if (typeof rawExec !== 'string') return null
  const unescaped = unescapeDesktopString(rawExec)
  let i = 0
  while (i < unescaped.length && (unescaped[i] === ' ' || unescaped[i] === '\t')) i++
  if (i >= unescaped.length) return null

  if (unescaped[i] === '"') {
    i++
    let token = ''
    while (i < unescaped.length) {
      const ch = unescaped[i]
      if (ch === '"') {
        i++
        if (i < unescaped.length && unescaped[i] !== ' ' && unescaped[i] !== '\t') return null
        return token === '' ? null : token.replace(/%%/gu, '%')
      }
      if (ch === '\\') {
        if (i + 1 >= unescaped.length) return null
        const next = unescaped[++i]
        token += next === '"' || next === '`' || next === '$' || next === '\\' ? next : `\\${next}`
      } else {
        token += ch
      }
      i++
    }
    return null
  }

  let token = ''
  while (i < unescaped.length && unescaped[i] !== ' ' && unescaped[i] !== '\t') {
    token += unescaped[i++]
  }
  return token === '' ? null : token.replace(/%%/gu, '%')
}

function hasLinuxDesktopDisableFlag(fields) {
  return fields.Hidden === 'true' || fields['X-GNOME-Autostart-enabled'] === 'false'
}

function readLinuxDesktopEntryState(file, expectedExecPath = null) {
  let content
  try {
    content = readFileSync(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return { status: 'missing' }
    return { status: 'unreadable' }
  }
  const fields = parseLinuxDesktopEntry(content)
  if (hasLinuxDesktopDisableFlag(fields)) return { status: 'disabled' }
  const argv0 = parseDesktopExecArgv0(fields.Exec)
  if (argv0 === null) return { status: 'disabled' }
  if (typeof expectedExecPath === 'string' && expectedExecPath !== '') {
    if (argv0 !== expectedExecPath) {
      return { status: 'enabled-stale', execPath: argv0 }
    }
  }
  return { status: 'enabled-current', execPath: argv0 }
}

function readLinuxDesktopFileSnapshot(file) {
  try {
    return { exists: true, content: readFileSync(file, 'utf8') }
  } catch (error) {
    if (error?.code === 'ENOENT') return { exists: false, content: null }
    return { exists: null, content: null }
  }
}

function linuxDesktopSnapshotMatches(a, b) {
  if (a.exists === null || b.exists === null) return false
  if (a.exists !== b.exists) return false
  return a.exists ? a.content === b.content : true
}

function linuxSnapshotRollbackTarget(snapshot, fallback) {
  if (snapshot.exists === true) {
    const fields = parseLinuxDesktopEntry(snapshot.content)
    return !hasLinuxDesktopDisableFlag(fields) && parseDesktopExecArgv0(fields.Exec) !== null
  }
  if (snapshot.exists === false) return false
  return fallback === true
}

function restoreLinuxDesktopFileSnapshot(file, snapshot) {
  if (snapshot.exists === true) {
    writeFileAtomic(file, snapshot.content)
    return true
  }
  if (snapshot.exists === false) {
    try {
      unlinkSync(file)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
    return true
  }
  // When the pre-existing file was unreadable (exists === null), avoid blindly
  // overwriting or unlinking an unknown file; leave pendingTarget on disk instead.
  return false
}

function isWindowsLoginItemEnabled(settings) {
  if (!settings?.openAtLogin) return false
  if (typeof settings.executableWillLaunchAtLogin === 'boolean') {
    return settings.executableWillLaunchAtLogin
  }
  return true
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
  const isIsolatedShellData = () => typeof env?.DS_BOT_SHELL_DATA === 'string' && env.DS_BOT_SHELL_DATA.trim() !== ''

  const unsupportedState = () => {
    if (!supportedPlatform) return { enabled: false, supported: false, reason: 'unsupported' }
    if (!app?.isPackaged) return { enabled: false, supported: false, reason: 'unpackaged' }
    if (isIsolatedShellData()) return { enabled: false, supported: false, reason: 'isolated' }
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
      const entry = readLinuxDesktopEntryState(linuxAutostartFile({ env, homeDir }), targetPath)
      return { enabled: entry.status === 'enabled-current', supported: true, reason: null }
    }
    if (platform === 'win32') {
      const targetPath = resolveExecutablePath({ platform, execPath, env })
      const settings = app.getLoginItemSettings({ path: targetPath })
      return { enabled: isWindowsLoginItemEnabled(settings), supported: true, reason: null }
    }
    const settings = app.getLoginItemSettings()
    const status = typeof settings?.status === 'string' ? settings.status : null
    return {
      enabled: Boolean(settings?.openAtLogin),
      supported: true,
      reason: status === 'requires-approval' ? 'requires-approval' : null,
    }
  }

  const set = (enabled) => {
    if (typeof enabled !== 'boolean') {
      throw new Error('DS Bot: loginItem enabled must be a boolean')
    }
    const blocked = unsupportedState()
    if (blocked !== null) return blocked
    const prefsPath = resolvePrefsFile()
    let previousPrefs = readLoginItemPrefs(prefsPath)
    if (typeof previousPrefs.pendingTarget === 'boolean') {
      // Complete any unfinished rollback from an earlier interrupted set() before
      // overwriting the WAL; if recovery still fails (e.g. unwritable autostart dir),
      // fail fast so the prior WAL record remains intact on disk.
      reconcile()
      previousPrefs = readLoginItemPrefs(prefsPath)
    }
    const currentExecPath = resolveExecutablePath({ platform, execPath, env })
    const targetPath = enabled ? currentExecPath : null

    const desktopFile = platform === 'linux' ? linuxAutostartFile({ env, homeDir }) : null
    const previousLinuxSnapshot = platform === 'linux' ? readLinuxDesktopFileSnapshot(desktopFile) : null
    const previous = get()
    const rollbackTarget = platform === 'linux'
      ? linuxSnapshotRollbackTarget(previousLinuxSnapshot, previousPrefs.openAtLogin)
      : previous.enabled
    const previousLinuxExecPath = platform === 'linux' && previousLinuxSnapshot?.exists === true
      ? parseDesktopExecArgv0(parseLinuxDesktopEntry(previousLinuxSnapshot.content).Exec)
      : null
    const rollbackLastExecPath = rollbackTarget
      ? (previousLinuxExecPath ?? previousPrefs.lastExecPath ?? currentExecPath)
      : null

    // Pre-write pendingTarget (WAL) before mutating OS state so an unwritable prefs disk
    // fails before touching the OS, and an interruption between applyOs() and the final
    // prefs commit still lets the next reconcile() restore the previous target (and on
    // Linux, any pre-existing .desktop file contents such as Hidden=true).
    const pendingDesktopContent = platform === 'linux' && previousLinuxSnapshot?.exists === true
      ? previousLinuxSnapshot.content
      : null
    const pendingDesktopUnreadable = platform === 'linux' && previousLinuxSnapshot?.exists === null
    writeLoginItemPrefs(prefsPath, rollbackTarget, rollbackLastExecPath, {
      pendingTarget: rollbackTarget,
      pendingDesktopContent,
      pendingDesktopUnreadable,
    })

    let verified = { enabled, supported: true, reason: null }
    try {
      applyOs(enabled)
      if (platform === 'win32' || platform === 'darwin') {
        const live = get()
        const pendingApproval = platform === 'darwin' && enabled && live.reason === 'requires-approval'
        if (live.enabled !== enabled && !pendingApproval) {
          throw new Error('DS Bot: OS did not apply login item change')
        }
        verified = live
      }
      writeLoginItemPrefs(prefsPath, enabled, targetPath)
    } catch (error) {
      let osMatchesPrevious = false
      if (platform === 'linux') {
        if (previousLinuxSnapshot.exists !== null) {
          try {
            osMatchesPrevious = linuxDesktopSnapshotMatches(readLinuxDesktopFileSnapshot(desktopFile), previousLinuxSnapshot)
          } catch { /* treat unreadable state as needing rollback */ }
          if (!osMatchesPrevious) {
            try {
              if (restoreLinuxDesktopFileSnapshot(desktopFile, previousLinuxSnapshot)) {
                osMatchesPrevious = linuxDesktopSnapshotMatches(readLinuxDesktopFileSnapshot(desktopFile), previousLinuxSnapshot)
              }
            } catch { /* rollback failed; pre-written pendingTarget stays on disk */ }
          }
        }
      } else {
        try {
          osMatchesPrevious = get().enabled === previous.enabled
        } catch { /* treat unreadable state as needing rollback */ }
        if (!osMatchesPrevious) {
          try {
            applyOs(previous.enabled)
            osMatchesPrevious = get().enabled === previous.enabled
          } catch { /* rollback failed; pre-written pendingTarget stays on disk */ }
        }
      }
      if (osMatchesPrevious) {
        // OS is back to its previous state; restore previousPrefs (preserving any
        // pre-existing unfinished WAL fields if present).
        try {
          writeLoginItemPrefs(prefsPath, previousPrefs.openAtLogin, previousPrefs.lastExecPath ?? null, {
            pendingTarget: typeof previousPrefs.pendingTarget === 'boolean' ? previousPrefs.pendingTarget : null,
            pendingDesktopContent: typeof previousPrefs.pendingDesktopContent === 'string' ? previousPrefs.pendingDesktopContent : null,
            pendingDesktopUnreadable: previousPrefs.pendingDesktopUnreadable === true,
            ignoredExecPath: previousPrefs.ignoredExecPath ?? null,
          })
        } catch { /* best-effort when prefs disk is unwritable */ }
      }
      throw error
    }
    return verified
  }

  const reconcile = () => {
    const blocked = unsupportedState()
    if (blocked !== null) return blocked
    const prefsPath = resolvePrefsFile()
    const saved = readLoginItemPrefs(prefsPath)
    const currentExecPath = resolveExecutablePath({ platform, execPath, env })

    // Finish any interrupted rollback recorded by a failed set() before normal reconciliation.
    if (typeof saved.pendingTarget === 'boolean') {
      const target = saved.pendingTarget
      const restoredDesktop = platform === 'linux' && typeof saved.pendingDesktopContent === 'string'
      if (restoredDesktop) {
        writeFileAtomic(linuxAutostartFile({ env, homeDir }), saved.pendingDesktopContent)
        const restoredExecPath = target
          ? (parseDesktopExecArgv0(parseLinuxDesktopEntry(saved.pendingDesktopContent).Exec) ?? saved.lastExecPath ?? currentExecPath)
          : null
        writeLoginItemPrefs(prefsPath, target, restoredExecPath)
        return get()
      } else if (platform === 'linux') {
        const entry = readLinuxDesktopEntryState(linuxAutostartFile({ env, homeDir }), currentExecPath)
        if (saved.pendingDesktopUnreadable === true || entry.status === 'unreadable') {
          // Never blindly overwrite or unlink a Linux .desktop file whose pre-mutation
          // snapshot was unreadable (or that is currently unreadable on disk).
          if (entry.status === 'unreadable') {
            writeLoginItemPrefs(prefsPath, false, null, {
              pendingTarget: false,
              pendingDesktopUnreadable: true,
              ignoredExecPath: saved.ignoredExecPath ?? null,
            })
            return { enabled: false, supported: true, reason: null }
          }
          if (entry.status === 'enabled-stale') {
            writeLoginItemPrefs(prefsPath, false, null, { ignoredExecPath: entry.execPath ?? null })
            return { enabled: false, supported: true, reason: null }
          }
          const enabled = entry.status === 'enabled-current'
          writeLoginItemPrefs(prefsPath, enabled, enabled ? currentExecPath : null)
          return { enabled, supported: true, reason: null }
        }
        applyOs(target)
      } else {
        applyOs(target)
        const live = get()
        const pendingApproval = platform === 'darwin' && target && live.reason === 'requires-approval'
        if (live.enabled !== target && !pendingApproval) {
          throw new Error('DS Bot: OS did not apply login item change')
        }
        writeLoginItemPrefs(prefsPath, target, target ? currentExecPath : null)
        return live
      }
      const nextExecPath = target ? currentExecPath : null
      writeLoginItemPrefs(prefsPath, target, nextExecPath)
      return { enabled: target, supported: true, reason: null }
    }

    // If prefs say disabled but the user re-enabled launch at login in OS settings,
    // update OS registration to currentExecPath if needed and sync prefs back to enabled.
    if (!saved.openAtLogin) {
      if (platform === 'linux') {
        const entry = readLinuxDesktopEntryState(linuxAutostartFile({ env, homeDir }), currentExecPath)
        if (entry.status === 'enabled-stale') {
          // If we already backed off from an externally altered entry, stay idempotent
          // even if the user later updates their custom wrapper path or upgrades the app.
          if (typeof saved.ignoredExecPath === 'string') {
            if (typeof entry.execPath === 'string' && entry.execPath !== saved.ignoredExecPath) {
              writeLoginItemPrefs(prefsPath, false, null, { ignoredExecPath: entry.execPath })
            }
            return { enabled: false, supported: true, reason: null }
          }
          applyOs(true)
          writeLoginItemPrefs(prefsPath, true, currentExecPath)
          return { enabled: true, supported: true, reason: null }
        }
        if (entry.status === 'enabled-current') {
          writeLoginItemPrefs(prefsPath, true, currentExecPath)
          return { enabled: true, supported: true, reason: null }
        }
        if (typeof saved.ignoredExecPath === 'string' && (entry.status === 'missing' || entry.status === 'disabled')) {
          writeLoginItemPrefs(prefsPath, false)
        }
        return { enabled: false, supported: true, reason: null }
      }
      const current = get()
      if (current.enabled) {
        applyOs(true)
        writeLoginItemPrefs(prefsPath, true, currentExecPath)
        return { enabled: true, supported: true, reason: null }
      }
      return current
    }

    const hasRecordedPath = typeof saved.lastExecPath === 'string'
    const pathChanged = hasRecordedPath && saved.lastExecPath !== currentExecPath

    if (platform === 'linux') {
      const entry = readLinuxDesktopEntryState(linuxAutostartFile({ env, homeDir }), currentExecPath)
      // Respect explicit external disable markers unconditionally, and never overwrite
      // an unreadable pre-existing desktop entry (even across executable path changes).
      if (entry.status === 'disabled' || entry.status === 'unreadable') {
        writeLoginItemPrefs(prefsPath, false)
        return { enabled: false, supported: true, reason: null }
      }
      // If we previously registered a desktop entry and it is now missing, the user
      // deleted it externally to disable autostart — respect that even across path changes.
      if (hasRecordedPath && entry.status === 'missing') {
        writeLoginItemPrefs(prefsPath, false)
        return { enabled: false, supported: true, reason: null }
      }
      // When the executable path has not changed, align with Windows/macOS: treat
      // externally altered entries as disabled instead of overwriting them, and record
      // the external Exec= path so subsequent reconcile() runs stay idempotent even
      // across future executable path upgrades.
      if (hasRecordedPath && !pathChanged && entry.status !== 'enabled-current') {
        writeLoginItemPrefs(prefsPath, false, null, { ignoredExecPath: entry.execPath ?? null })
        return { enabled: false, supported: true, reason: null }
      }
      if (entry.status !== 'enabled-current') {
        applyOs(true)
      }
      if (!hasRecordedPath || pathChanged) {
        writeLoginItemPrefs(prefsPath, true, currentExecPath)
      }
      return { enabled: true, supported: true, reason: null }
    }

    // On Windows and macOS, respect external OS-level disabling when the executable path
    // has not changed; on Windows, also check the previous path before migrating across
    // relocation so an external disable followed by install-directory change is respected.
    const current = get()
    if (platform === 'darwin' && current.reason === 'requires-approval') {
      if (!hasRecordedPath || pathChanged) {
        writeLoginItemPrefs(prefsPath, true, currentExecPath)
      }
      return current
    }
    if (!current.enabled && hasRecordedPath && !pathChanged) {
      writeLoginItemPrefs(prefsPath, false)
      return { enabled: false, supported: true, reason: null }
    }
    if (platform === 'win32' && !current.enabled && pathChanged) {
      const previousSettings = app.getLoginItemSettings({ path: saved.lastExecPath })
      if (!isWindowsLoginItemEnabled(previousSettings)) {
        writeLoginItemPrefs(prefsPath, false)
        return { enabled: false, supported: true, reason: null }
      }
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
