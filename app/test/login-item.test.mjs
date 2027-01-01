// Unit tests for cross-platform launch-at-login management (Windows, macOS, Linux).
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildLinuxDesktopEntry,
  createLoginItemManager,
  formatDesktopExec,
  LINUX_DESKTOP_FILE,
  linuxAutostartFile,
  LOGIN_ITEM_PREFS_FILE,
  parseDesktopExecArgv0,
  readLoginItemPrefs,
  resolveExecutablePath,
  writeLoginItemPrefs,
} from '../src/login-item.mjs'

function makeTempDir(prefix = 'ds-bot-login-item-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

function makeFakeApp({ packaged = true, initialOpenAtLogin = false, setError = null } = {}) {
  const calls = []
  let openAtLogin = initialOpenAtLogin
  return {
    calls,
    get isPackaged() { return packaged },
    setPackaged(value) { packaged = value },
    setExternalState(value) { openAtLogin = value },
    getLoginItemSettings(options) {
      calls.push({ method: 'get', options })
      return { openAtLogin }
    },
    setLoginItemSettings(settings) {
      calls.push({ method: 'set', settings })
      if (setError !== null) throw setError
      openAtLogin = settings.openAtLogin === true
    },
  }
}

test('readLoginItemPrefs and writeLoginItemPrefs persist atomically and default to false', () => {
  const dir = makeTempDir()
  try {
    const file = join(dir, LOGIN_ITEM_PREFS_FILE)
    assert.deepEqual(readLoginItemPrefs(file), { openAtLogin: false })

    writeLoginItemPrefs(file, true)
    assert.deepEqual(readLoginItemPrefs(file), { openAtLogin: true })
    assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { openAtLogin: true })

    writeLoginItemPrefs(file, true, '/Applications/DS Bot.app/Contents/MacOS/DS Bot')
    assert.deepEqual(readLoginItemPrefs(file), {
      openAtLogin: true,
      lastExecPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
    })

    writeLoginItemPrefs(file, false)
    assert.deepEqual(readLoginItemPrefs(file), { openAtLogin: false })

    // Corrupt JSON falls back safely to false.
    writeFileSync(file, '{not-json')
    assert.deepEqual(readLoginItemPrefs(file), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Windows packaged app uses process.execPath and PORTABLE_EXECUTABLE_FILE when present', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const fakeApp = makeFakeApp({ packaged: true })
    const standard = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })

    assert.deepEqual(standard.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(standard.set(true), { enabled: true, supported: true, reason: null })
    assert.deepEqual(fakeApp.calls.filter(c => c.method === 'set').at(-1), {
      method: 'set',
      settings: { openAtLogin: true, path: 'C:\\Program Files\\DS Bot\\DS Bot.exe' },
    })
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: true,
      lastExecPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
    })

    // Reconcile when still enabled at the same path does not make a redundant set call.
    const callsBeforeNoop = fakeApp.calls.length
    assert.deepEqual(standard.reconcile(), { enabled: true, supported: true, reason: null })
    assert.equal(fakeApp.calls.slice(callsBeforeNoop).some(c => c.method === 'set'), false)

    // External OS change (e.g. Windows Startup apps) is reflected live on get() and respected by reconcile().
    fakeApp.setExternalState(false)
    assert.deepEqual(standard.get(), { enabled: false, supported: true, reason: null })
    const callsBeforeDisabledReconcile = fakeApp.calls.length
    assert.deepEqual(standard.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(fakeApp.calls.slice(callsBeforeDisabledReconcile).some(c => c.method === 'set'), false)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // External OS re-enable syncs prefs back to enabled + currentExecPath so future upgrades reconcile.
    fakeApp.setExternalState(true)
    assert.deepEqual(standard.reconcile(), { enabled: true, supported: true, reason: null })
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: true,
      lastExecPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
    })

    // Portable executable path takes precedence on Windows and re-registers when path changes
    // while the previous path is still enabled in Windows.
    const registeredPaths = new Set(['C:\\Program Files\\DS Bot\\DS Bot.exe'])
    const portableCalls = []
    const portableApp = {
      isPackaged: true,
      calls: portableCalls,
      getLoginItemSettings(options) {
        portableCalls.push({ method: 'get', options })
        return { openAtLogin: registeredPaths.has(options?.path) }
      },
      setLoginItemSettings(settings) {
        portableCalls.push({ method: 'set', settings })
        if (settings.openAtLogin) registeredPaths.add(settings.path)
        else registeredPaths.delete(settings.path)
      },
    }
    const portable = createLoginItemManager({
      app: portableApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\Users\\test\\AppData\\Local\\Temp\\nsx123\\DS Bot.exe',
      env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Portable\\DS Bot.exe' },
    })
    assert.deepEqual(portable.reconcile(), { enabled: true, supported: true, reason: null })
    assert.deepEqual(portableApp.calls.at(-1), {
      method: 'set',
      settings: { openAtLogin: true, path: 'D:\\Portable\\DS Bot.exe' },
    })
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: true,
      lastExecPath: 'D:\\Portable\\DS Bot.exe',
    })
    assert.equal(
      resolveExecutablePath({
        platform: 'win32',
        execPath: 'C:\\Temp\\DS Bot.exe',
        env: { PORTABLE_EXECUTABLE_FILE: 'D:\\Portable\\DS Bot.exe' },
      }),
      'D:\\Portable\\DS Bot.exe',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('macOS packaged app calls setLoginItemSettings/getLoginItemSettings and reflects live OS state', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const fakeApp = makeFakeApp({ packaged: true })
    const manager = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'darwin',
      execPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
      env: {},
    })

    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(manager.set(true), { enabled: true, supported: true, reason: null })
    assert.deepEqual(fakeApp.calls.filter(c => c.method === 'set').at(-1), {
      method: 'set',
      settings: { openAtLogin: true },
    })
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: true,
      lastExecPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
    })

    // External toggle off in macOS System Settings is read live and respected by reconcile().
    fakeApp.setExternalState(false)
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    const callsBeforeReconcile = fakeApp.calls.length
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(fakeApp.calls.slice(callsBeforeReconcile).some(c => c.method === 'set'), false)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // Re-enable, then simulate app relocation -> reconcile() re-registers and updates lastExecPath.
    assert.deepEqual(manager.set(true), { enabled: true, supported: true, reason: null })
    const movedApp = makeFakeApp({ packaged: true, initialOpenAtLogin: false })
    const moved = createLoginItemManager({
      app: movedApp,
      prefsFile,
      platform: 'darwin',
      execPath: '/Applications/DS Bot 2.app/Contents/MacOS/DS Bot',
      env: {},
    })
    assert.deepEqual(moved.reconcile(), { enabled: true, supported: true, reason: null })
    assert.deepEqual(movedApp.calls.at(-1), {
      method: 'set',
      settings: { openAtLogin: true },
    })
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: true,
      lastExecPath: '/Applications/DS Bot 2.app/Contents/MacOS/DS Bot',
    })

    assert.deepEqual(manager.set(false), { enabled: false, supported: true, reason: null })
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux writes and removes XDG autostart dsbot.desktop with APPIMAGE, quoting, fallback, and ENOENT safety', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-config')
    const fakeApp = makeFakeApp({ packaged: true })
    const manager = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_dsbot/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: '/home/user/My Apps/DS Bot.AppImage' },
      homeDir: join(dir, 'home'),
    })

    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    assert.equal(existsSync(desktopPath), false)
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })

    // Disabling when file does not exist ignores ENOENT cleanly.
    assert.deepEqual(manager.set(false), { enabled: false, supported: true, reason: null })

    // Enabling writes quoted Exec= for paths with spaces.
    assert.deepEqual(manager.set(true), { enabled: true, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), true)
    const content = readFileSync(desktopPath, 'utf8')
    assert.match(content, /^\[Desktop Entry\]$/mu)
    assert.match(content, /^Exec="\/home\/user\/My Apps\/DS Bot\.AppImage"$/mu)
    assert.match(content, /^Icon=dsbot$/mu)
    assert.deepEqual(manager.get(), { enabled: true, supported: true, reason: null })

    // External Hidden=true in .desktop file reports disabled on live get() and is respected by reconcile().
    writeFileSync(desktopPath, `${content}Hidden=true\n`)
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.match(readFileSync(desktopPath, 'utf8'), /^Hidden=true$/mu)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // External X-GNOME-Autostart-enabled=false is also respected by reconcile().
    writeLoginItemPrefs(prefsFile, true, '/home/user/My Apps/DS Bot.AppImage')
    writeFileSync(desktopPath, content.replace('X-GNOME-Autostart-enabled=true', 'X-GNOME-Autostart-enabled=false'))
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.match(readFileSync(desktopPath, 'utf8'), /^X-GNOME-Autostart-enabled=false$/mu)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // Explicit set(true) re-enables and overwrites an externally disabled entry.
    assert.deepEqual(manager.set(true), { enabled: true, supported: true, reason: null })
    assert.deepEqual(manager.get(), { enabled: true, supported: true, reason: null })

    // Startup reconcile updates an enabled .desktop entry when the executable path changes (e.g. AppImage upgrade).
    const upgraded = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_dsbot_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: '/home/user/My Apps/DS Bot v2.AppImage' },
      homeDir: join(dir, 'home'),
    })
    // Before reconcile updates dsbot.desktop, get() reports disabled because Exec= points to the old path.
    assert.deepEqual(upgraded.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(upgraded.reconcile(), { enabled: true, supported: true, reason: null })
    assert.match(readFileSync(desktopPath, 'utf8'), /^Exec="\/home\/user\/My Apps\/DS Bot v2\.AppImage"$/mu)
    assert.deepEqual(upgraded.get(), { enabled: true, supported: true, reason: null })

    // External deletion of dsbot.desktop (e.g. KDE/GNOME autostart manager removal) is respected by reconcile().
    rmSync(desktopPath)
    assert.deepEqual(upgraded.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), false)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // Re-enable before testing set(false).
    assert.deepEqual(manager.set(true), { enabled: true, supported: true, reason: null })

    // Disabling removes the .desktop file.
    assert.deepEqual(manager.set(false), { enabled: false, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), false)

    // Missing or relative XDG_CONFIG_HOME falls back to ~/.config/autostart/dsbot.desktop.
    const fallbackHome = join(dir, 'fallback-home')
    assert.equal(
      linuxAutostartFile({ env: {}, homeDir: fallbackHome }),
      join(fallbackHome, '.config', 'autostart', LINUX_DESKTOP_FILE),
    )
    assert.equal(
      linuxAutostartFile({ env: { XDG_CONFIG_HOME: 'relative/config' }, homeDir: fallbackHome }),
      join(fallbackHome, '.config', 'autostart', LINUX_DESKTOP_FILE),
    )
    assert.equal(
      linuxAutostartFile({ env: { XDG_CONFIG_HOME: './xdg' }, homeDir: fallbackHome }),
      join(fallbackHome, '.config', 'autostart', LINUX_DESKTOP_FILE),
    )

    // formatDesktopExec leaves simple paths unquoted and applies FreeDesktop Exec + keyfile escaping.
    assert.equal(formatDesktopExec('/usr/bin/dsbot'), '/usr/bin/dsbot')
    assert.equal(formatDesktopExec('/opt/100%/dsbot'), '/opt/100%%/dsbot')
    assert.equal(formatDesktopExec('/opt/DS Bot 100%/dsbot'), '"/opt/DS Bot 100%%/dsbot"')
    assert.equal(formatDesktopExec('/opt/DS Bot/dsbot'), '"/opt/DS Bot/dsbot"')
    assert.equal(formatDesktopExec('/opt/a$b/dsbot'), '"/opt/a\\\\$b/dsbot"')
    assert.equal(formatDesktopExec('/opt/a"b/dsbot'), '"/opt/a\\\\"b/dsbot"')
    assert.equal(formatDesktopExec('/opt/a`b/dsbot'), '"/opt/a\\\\`b/dsbot"')
    assert.equal(formatDesktopExec('/opt/a\\b/dsbot'), '"/opt/a\\\\\\\\b/dsbot"')
    assert.equal(formatDesktopExec('/opt/a\\\\b/DS Bot.AppImage'), '"/opt/a\\\\\\\\\\\\\\\\b/DS Bot.AppImage"')
    assert.match(buildLinuxDesktopEntry('/usr/bin/dsbot'), /^Exec=\/usr\/bin\/dsbot$/mu)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('unpackaged apps skip OS writes and report reason unpackaged', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(prefsFile, true)
    const xdgHome = join(dir, 'xdg-unpackaged')
    const fakeApp = makeFakeApp({ packaged: false })

    const winManager = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\dev\\electron.exe',
      env: {},
    })
    assert.deepEqual(winManager.get(), { enabled: false, supported: false, reason: 'unpackaged' })
    assert.deepEqual(winManager.set(true), { enabled: false, supported: false, reason: 'unpackaged' })
    assert.deepEqual(winManager.reconcile(), { enabled: false, supported: false, reason: 'unpackaged' })
    assert.equal(fakeApp.calls.length, 0)

    const linuxManager = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'linux',
      execPath: '/usr/bin/electron',
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: dir,
    })
    assert.deepEqual(linuxManager.set(true), { enabled: false, supported: false, reason: 'unpackaged' })
    assert.equal(existsSync(join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('OS registration failure throws without overwriting persisted prefs and rejects non-booleans', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    mkdirSync(dir, { recursive: true })
    writeLoginItemPrefs(prefsFile, false)
    const fakeApp = makeFakeApp({ packaged: true, setError: new Error('registry access denied') })
    const manager = createLoginItemManager({
      app: fakeApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })

    assert.throws(() => manager.set(true), /registry access denied/)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
    assert.throws(() => manager.set('yes'), /must be a boolean/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('set() pre-writes pendingTarget before applyOs() and rolls back OS registration when commit prefs write fails', () => {
  const dir = makeTempDir()
  try {
    // Case A: When prefsFile is unwritable from the start (e.g. an existing directory),
    // the WAL pre-write throws before applyOs() is ever called, leaving OS state untouched.
    const badPrefsPath = join(dir, 'prefs-is-a-directory')
    mkdirSync(badPrefsPath, { recursive: true })
    const untouchedApp = makeFakeApp({ packaged: true, initialOpenAtLogin: false })
    const unwritableManager = createLoginItemManager({
      app: untouchedApp,
      prefsFile: badPrefsPath,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })

    assert.throws(() => unwritableManager.set(true))
    assert.deepEqual(unwritableManager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(untouchedApp.calls.filter(c => c.method === 'set'), [])

    // Case B: When WAL pre-write succeeds (persisting pendingTarget BEFORE applyOs runs)
    // and the final commit write fails, OS registration is rolled back to previous state.
    const goodPrefsPath = join(dir, LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(goodPrefsPath, false)
    let pendingSeenDuringApply = null
    const commitFailApp = {
      isPackaged: true,
      osEnabled: false,
      calls: [],
      getLoginItemSettings() {
        return { openAtLogin: this.osEnabled }
      },
      setLoginItemSettings(settings) {
        this.calls.push(Boolean(settings.openAtLogin))
        if (settings.openAtLogin === true) {
          // Verify pendingTarget was already pre-written before applyOs() completed.
          pendingSeenDuringApply = readLoginItemPrefs(goodPrefsPath).pendingTarget
          this.osEnabled = true
          // Simulate prefs path becoming unwritable before the final commit write.
          rmSync(goodPrefsPath, { force: true })
          mkdirSync(goodPrefsPath, { recursive: true })
        } else {
          this.osEnabled = false
        }
      },
    }
    const commitFailManager = createLoginItemManager({
      app: commitFailApp,
      prefsFile: goodPrefsPath,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })

    assert.throws(() => commitFailManager.set(true))
    assert.equal(pendingSeenDuringApply, false, 'pendingTarget must be pre-written before applyOs()')
    assert.deepEqual(commitFailManager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(commitFailApp.calls, [true, false])
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('set() rolls back partial OS mutation and records pendingTarget when rollback also fails', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(prefsFile, false)

    // Case 1: applyOs(true) mutates OS to true then throws, and rollback succeeds.
    let osEnabled = false
    let failFirstSet = true
    const partialApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: osEnabled }),
      setLoginItemSettings: (settings) => {
        osEnabled = Boolean(settings.openAtLogin)
        if (failFirstSet && settings.openAtLogin === true) {
          failFirstSet = false
          throw new Error('partial OS failure')
        }
      },
    }
    const partialManager = createLoginItemManager({
      app: partialApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })
    assert.throws(() => partialManager.set(true), /partial OS failure/)
    assert.equal(osEnabled, false)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // Case 2: applyOs(true) mutates OS to true then throws, AND rollback applyOs(false) also throws.
    // pendingTarget: false is persisted so next reconcile() restores OS to false instead of adopting true.
    let stuckOs = false
    let blockAllSets = true
    const stuckApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: stuckOs }),
      setLoginItemSettings: (settings) => {
        if (blockAllSets) {
          if (settings.openAtLogin === true) stuckOs = true
          throw new Error('OS write and rollback failed')
        }
        stuckOs = Boolean(settings.openAtLogin)
      },
    }
    const stuckManager = createLoginItemManager({
      app: stuckApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })
    assert.throws(() => stuckManager.set(true), /OS write and rollback failed/)
    assert.equal(stuckOs, true)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, pendingTarget: false })

    // Next startup reconcile completes the interrupted rollback and clears pendingTarget.
    blockAllSets = false
    assert.deepEqual(stuckManager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(stuckOs, false)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // Case 3: Symmetric set(false) failure where OS turned off and rollback to true failed.
    assert.deepEqual(stuckManager.set(true), { enabled: true, supported: true, reason: null })
    let failDisableAndRollback = true
    const symApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: stuckOs }),
      setLoginItemSettings: (settings) => {
        if (failDisableAndRollback) {
          if (settings.openAtLogin === false) stuckOs = false
          throw new Error('disable rollback failed')
        }
        stuckOs = Boolean(settings.openAtLogin)
      },
    }
    const symManager = createLoginItemManager({
      app: symApp,
      prefsFile,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })
    assert.throws(() => symManager.set(false), /disable rollback failed/)
    assert.equal(stuckOs, false)
    assert.equal(readLoginItemPrefs(prefsFile).pendingTarget, true)
    failDisableAndRollback = false
    assert.deepEqual(symManager.reconcile(), { enabled: true, supported: true, reason: null })
    assert.equal(stuckOs, true)
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: true,
      lastExecPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('reconcile() updates OS path when external re-enable and executable relocation both occur', () => {
  const dir = makeTempDir()
  try {
    // Linux: prefs=false, external dsbot.desktop enabled for v1, app relocated to v2.
    const linuxPrefs = join(dir, 'linux-prefs.json')
    const xdgHome = join(dir, 'xdg-relocated')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    writeLoginItemPrefs(linuxPrefs, false)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, buildLinuxDesktopEntry('/opt/dsbot-v1.AppImage'))

    const linuxRelocated = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile: linuxPrefs,
      platform: 'linux',
      execPath: '/tmp/.mount_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: '/opt/dsbot-v2.AppImage' },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(linuxRelocated.reconcile(), { enabled: true, supported: true, reason: null })
    assert.match(readFileSync(desktopPath, 'utf8'), /^Exec=\/opt\/dsbot-v2\.AppImage$/mu)
    assert.deepEqual(readLoginItemPrefs(linuxPrefs), {
      openAtLogin: true,
      lastExecPath: '/opt/dsbot-v2.AppImage',
    })

    // macOS: prefs=false, OS externally re-enabled before relocation -> reconcile re-applies OS registration.
    const macPrefs = join(dir, 'mac-prefs.json')
    writeLoginItemPrefs(macPrefs, false)
    const macApp = makeFakeApp({ packaged: true, initialOpenAtLogin: true })
    const macRelocated = createLoginItemManager({
      app: macApp,
      prefsFile: macPrefs,
      platform: 'darwin',
      execPath: '/Applications/DS Bot v2.app/Contents/MacOS/DS Bot',
      env: {},
    })
    assert.deepEqual(macRelocated.reconcile(), { enabled: true, supported: true, reason: null })
    assert.equal(macApp.calls.some(c => c.method === 'set' && c.settings.openAtLogin === true), true)
    assert.deepEqual(readLoginItemPrefs(macPrefs), {
      openAtLogin: true,
      lastExecPath: '/Applications/DS Bot v2.app/Contents/MacOS/DS Bot',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux reconcile() does not overwrite externally altered desktop entry when path is unchanged', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-altered')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const execPath = '/opt/dsbot'
    writeLoginItemPrefs(prefsFile, true, execPath)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const customEntry = buildLinuxDesktopEntry('/opt/other-wrapper')
    writeFileSync(desktopPath, customEntry)

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath,
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), customEntry)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, ignoredExecPath: '/opt/other-wrapper' })

    // A second reconcile() with the same execPath must stay idempotent and not overwrite customEntry.
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), customEntry)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, ignoredExecPath: '/opt/other-wrapper' })

    // Upgrading to a new AppImage/executable path after backoff must still respect the custom entry
    // and not overwrite it or re-enable autostart.
    const upgraded = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: '/opt/DS-Bot-0.5.1.AppImage' },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), customEntry)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, ignoredExecPath: '/opt/other-wrapper' })

    // Updating the custom wrapper to a different external path must also stay backed off without overwriting.
    const updatedCustomEntry = '[Desktop Entry]\nType=Application\nExec=/opt/other-wrapper-v2\n'
    writeFileSync(desktopPath, updatedCustomEntry)
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), updatedCustomEntry)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, ignoredExecPath: '/opt/other-wrapper-v2' })

    // Deleting the custom .desktop entry clears ignoredExecPath on the next reconcile().
    rmSync(desktopPath)
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux .desktop formatting escapes control chars, emits TryExec, preserves raw env paths, and parses [Desktop Entry] case-sensitively', () => {
  const dir = makeTempDir()
  try {
    // Control characters in Exec= are escaped in the Desktop Entry string layer so they never split lines.
    assert.equal(formatDesktopExec('/opt/a\nb\rc\td/dsbot'), '"/opt/a\\nb\\rc\\td/dsbot"')
    const entry = buildLinuxDesktopEntry('/opt/My Apps/DS Bot\\v1\n/dsbot')
    assert.match(entry, /^TryExec=\/opt\/My Apps\/DS Bot\\\\v1\\n\/dsbot$/mu)
    assert.match(entry, /^Exec="\/opt\/My Apps\/DS Bot\\\\\\\\v1\\n\/dsbot"$/mu)

    // Non-whitespace-only env vars preserve leading/trailing spaces without .trim() corruption.
    assert.equal(
      resolveExecutablePath({ platform: 'linux', execPath: '/usr/bin/dsbot', env: { APPIMAGE: '/opt/dsbot ' } }),
      '/opt/dsbot ',
    )
    assert.equal(
      resolveExecutablePath({ platform: 'win32', execPath: 'C:\\dsbot.exe', env: { PORTABLE_EXECUTABLE_FILE: 'C:\\DS Bot\\dsbot.exe ' } }),
      'C:\\DS Bot\\dsbot.exe ',
    )
    assert.equal(
      linuxAutostartFile({ env: { XDG_CONFIG_HOME: '/tmp/xdg-space ' }, homeDir: dir }),
      join('/tmp/xdg-space ', 'autostart', LINUX_DESKTOP_FILE),
    )

    // Only keys inside [Desktop Entry] with exact case affect disable/Exec detection.
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-group')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const execPath = '/opt/dsbot'
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, [
      buildLinuxDesktopEntry(execPath).trimEnd(),
      'hidden=true',
      '',
      '[Desktop Action Extra]',
      'Hidden=true',
      'X-GNOME-Autostart-enabled=false',
      'Exec=/opt/other',
      '',
    ].join('\n'))
    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath,
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(manager.get(), { enabled: true, supported: true, reason: null })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseDesktopExecArgv0 unescapes FreeDesktop Exec= values and preserves user-added arguments', () => {
  const dir = makeTempDir()
  try {
    // Round-trip every special-character case produced by formatDesktopExec().
    const roundTripPaths = [
      '/usr/bin/dsbot',
      '/opt/100%/dsbot',
      '/opt/DS Bot 100%/dsbot',
      '/opt/a$b/dsbot',
      '/opt/a"b/dsbot',
      '/opt/a`b/dsbot',
      '/opt/a\\b/dsbot',
      '/opt/a\\\\b/DS Bot.AppImage',
      '/opt/a\nb\rc\td/dsbot',
      '/opt/dsbot ',
    ]
    for (const path of roundTripPaths) {
      assert.equal(parseDesktopExecArgv0(formatDesktopExec(path)), path)
    }

    // Equivalent quoting, keyfile \s escapes, and trailing arguments all resolve to argv[0].
    assert.equal(parseDesktopExecArgv0('"/opt/dsbot"'), '/opt/dsbot')
    assert.equal(parseDesktopExecArgv0('/opt/dsbot --minimized %U'), '/opt/dsbot')
    assert.equal(parseDesktopExecArgv0('"/opt/DS\\sBot/dsbot" --minimized'), '/opt/DS Bot/dsbot')

    // Missing, empty, or malformed Exec= values return null.
    assert.equal(parseDesktopExecArgv0(undefined), null)
    assert.equal(parseDesktopExecArgv0(''), null)
    assert.equal(parseDesktopExecArgv0('   '), null)
    assert.equal(parseDesktopExecArgv0('"/opt/unterminated'), null)
    assert.equal(parseDesktopExecArgv0('"/opt/dsbot"extra'), null)

    // User-edited dsbot.desktop with equivalent quoting and extra args is recognized as enabled-current
    // and not overwritten by reconcile().
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-argv0')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const execPath = '/opt/dsbot'
    writeLoginItemPrefs(prefsFile, true, execPath)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const customArgsEntry = [
      '[Desktop Entry]',
      'Type=Application',
      'Name=DS Bot',
      'Exec="/opt/dsbot" --minimized %U',
      'X-GNOME-Autostart-enabled=true',
      '',
    ].join('\n')
    writeFileSync(desktopPath, customArgsEntry)

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath,
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(manager.get(), { enabled: true, supported: true, reason: null })
    assert.deepEqual(manager.reconcile(), { enabled: true, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), customArgsEntry)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux set() failure after executable path migration restores the original v1 .desktop entry', () => {
  const dir = makeTempDir()
  try {
    const xdgHome = join(dir, 'xdg-migrate-rollback')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const v1Exec = '/opt/dsbot-v1.AppImage'
    const v2Exec = '/opt/dsbot-v2.AppImage'
    const v1Entry = buildLinuxDesktopEntry(v1Exec)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, v1Entry)

    // Subcase 1: Unwritable prefs fails during WAL pre-write before touching v1 .desktop.
    const badPrefs = join(dir, 'prefs-is-dir')
    mkdirSync(badPrefs, { recursive: true })
    const unwritableLinux = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile: badPrefs,
      platform: 'linux',
      execPath: '/tmp/.mount_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: v2Exec },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(unwritableLinux.get(), { enabled: false, supported: true, reason: null })
    assert.throws(() => unwritableLinux.set(false))
    assert.equal(readFileSync(desktopPath, 'utf8'), v1Entry, 'set(false) with unwritable prefs must not delete v1 .desktop')
    assert.throws(() => unwritableLinux.set(true))
    assert.equal(readFileSync(desktopPath, 'utf8'), v1Entry, 'set(true) with unwritable prefs must not overwrite v1 .desktop')

    // Subcase 2: Commit prefs write fails AFTER applyOs(false) deleted v1 .desktop -> rollback restores exact v1 .desktop.
    for (const targetEnabled of [false, true]) {
      writeFileSync(desktopPath, v1Entry)
      const prefsFile = join(dir, `prefs-commit-fail-${targetEnabled}.json`)
      writeLoginItemPrefs(prefsFile, true, v1Exec)
      let xdgReads = 0
      const envWithCommitFault = {
        APPIMAGE: v2Exec,
        get XDG_CONFIG_HOME() {
          xdgReads++
          // Read 1: initial snapshot, Read 2: get(), Read 3: applyOs() after WAL pre-write.
          if (xdgReads === 3) {
            rmSync(prefsFile, { force: true })
            mkdirSync(prefsFile, { recursive: true })
          }
          return xdgHome
        },
      }
      const manager = createLoginItemManager({
        app: makeFakeApp({ packaged: true }),
        prefsFile,
        platform: 'linux',
        execPath: '/tmp/.mount_v2/dsbot',
        env: envWithCommitFault,
        homeDir: join(dir, 'home'),
      })
      assert.throws(() => manager.set(targetEnabled))
      assert.equal(
        readFileSync(desktopPath, 'utf8'),
        v1Entry,
        `set(${targetEnabled}) commit failure must restore original v1 .desktop entry intact`,
      )
    }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('isolated DS_BOT_SHELL_DATA runtime does not overwrite another installation enabled-stale Linux autostart entry', () => {
  const dir = makeTempDir()
  try {
    const xdgHome = join(dir, 'xdg-isolated')
    const isolatedData = join(dir, 'isolated-shell-data')
    const prefsFile = join(isolatedData, LOGIN_ITEM_PREFS_FILE)
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const realEntry = buildLinuxDesktopEntry('/opt/dsbot-main.AppImage')
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, realEntry)

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_isolated/dsbot',
      env: {
        XDG_CONFIG_HOME: xdgHome,
        APPIMAGE: '/tmp/isolated-dsbot.AppImage',
        DS_BOT_SHELL_DATA: isolatedData,
      },
      homeDir: join(dir, 'home'),
    })

    assert.deepEqual(manager.get(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(readFileSync(desktopPath, 'utf8'), realEntry, 'real dsbot.desktop must remain untouched')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Windows and macOS set() verify live OS state and handle macOS requires-approval without rolling back', () => {
  const dir = makeTempDir()
  try {
    // Windows silent OS rejection (e.g. Group Policy): setLoginItemSettings returns void, getLoginItemSettings stays false.
    const winPrefs = join(dir, 'win-prefs.json')
    writeLoginItemPrefs(winPrefs, false)
    const silentRejectWinApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: false }),
      setLoginItemSettings: () => {},
    }
    const winManager = createLoginItemManager({
      app: silentRejectWinApp,
      prefsFile: winPrefs,
      platform: 'win32',
      execPath: 'C:\\Program Files\\DS Bot\\DS Bot.exe',
      env: {},
    })
    assert.throws(() => winManager.set(true), /did not apply login item change/)
    assert.deepEqual(readLoginItemPrefs(winPrefs), { openAtLogin: false })

    // macOS silent OS rejection (status: 'not-registered', openAtLogin: false).
    const macRejectPrefs = join(dir, 'mac-reject-prefs.json')
    writeLoginItemPrefs(macRejectPrefs, false)
    const silentRejectMacApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: false, status: 'not-registered' }),
      setLoginItemSettings: () => {},
    }
    const macRejectManager = createLoginItemManager({
      app: silentRejectMacApp,
      prefsFile: macRejectPrefs,
      platform: 'darwin',
      execPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
      env: {},
    })
    assert.throws(() => macRejectManager.set(true), /did not apply login item change/)
    assert.deepEqual(readLoginItemPrefs(macRejectPrefs), { openAtLogin: false })

    // macOS SMAppService pending approval (status: 'requires-approval', openAtLogin: false):
    // set(true) preserves pending approval without throwing or rolling back, and reconcile() respects it.
    const macApprovalPrefs = join(dir, 'mac-approval-prefs.json')
    let macStatus = 'not-registered'
    const macSetCalls = []
    const macApprovalApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: false, status: macStatus }),
      setLoginItemSettings: (settings) => {
        macSetCalls.push(settings)
        if (settings.openAtLogin === true) macStatus = 'requires-approval'
        else macStatus = 'not-registered'
      },
    }
    const macApprovalManager = createLoginItemManager({
      app: macApprovalApp,
      prefsFile: macApprovalPrefs,
      platform: 'darwin',
      execPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
      env: {},
    })
    assert.deepEqual(macApprovalManager.set(true), {
      enabled: false,
      supported: true,
      reason: 'requires-approval',
    })
    assert.deepEqual(readLoginItemPrefs(macApprovalPrefs), {
      openAtLogin: true,
      lastExecPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
    })
    const callsBeforeReconcile = macSetCalls.length
    assert.deepEqual(macApprovalManager.reconcile(), {
      enabled: false,
      supported: true,
      reason: 'requires-approval',
    })
    assert.equal(macSetCalls.length, callsBeforeReconcile, 'reconcile() does not spam setLoginItemSettings while awaiting approval')
    assert.equal(readLoginItemPrefs(macApprovalPrefs).openAtLogin, true, 'reconcile() preserves pending approval prefs')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('malformed Linux .desktop file without Exec= is treated as disabled and never auto-enabled by reconcile()', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-malformed')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    writeLoginItemPrefs(prefsFile, false)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const stubContent = '[Desktop Entry]\nType=Application\nName=DS Bot\n'
    writeFileSync(desktopPath, stubContent)

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), stubContent, 'stub .desktop without Exec= must not be overwritten')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux reconcile() respects a user-deleted .desktop file even after an executable path change', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-deleted-upgrade')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    // User previously enabled autostart on v1, then deleted dsbot.desktop externally, then upgraded to v2.
    writeLoginItemPrefs(prefsFile, true, '/opt/dsbot-v1.AppImage')
    assert.equal(existsSync(desktopPath), false)

    const upgraded = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: '/opt/dsbot-v2.AppImage' },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), false, 'reconcile() must not re-create a user-deleted .desktop file after upgrade')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux rollback does not overwrite or unlink an unreadable pre-existing .desktop file', () => {
  if (process.platform === 'win32') return
  const dir = makeTempDir()
  const xdgHome = join(dir, 'xdg-unreadable-rollback')
  const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
  try {
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const secretContent = '[Desktop Entry]\nName=Custom\nExec=/opt/custom\n'
    writeFileSync(desktopPath, secretContent)
    chmodSync(desktopPath, 0o000)

    // Skip assertion if running with root privileges that bypass chmod 000.
    let unreadable = false
    try { readFileSync(desktopPath, 'utf8') } catch { unreadable = true }
    if (!unreadable) return

    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(prefsFile, false)
    // Force applyOs(true) to fail after WAL pre-write (linuxAutostartFile reads XDG_CONFIG_HOME twice per call).
    let xdgReads = 0
    const envWithFault = {
      get XDG_CONFIG_HOME() {
        xdgReads++
        // Calls 1-2: initial snapshot (unreadable -> exists: null) + get(); Call 3 (read 5): applyOs().
        if (xdgReads === 5) {
          throw new Error('simulated applyOs failure')
        }
        return xdgHome
      },
    }
    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: envWithFault,
      homeDir: join(dir, 'home'),
    })
    assert.throws(() => manager.set(true), /simulated applyOs failure/)
    assert.equal(existsSync(desktopPath), true, 'unreadable pre-existing .desktop file must not be unlinked during rollback')
    chmodSync(desktopPath, 0o644)
    assert.equal(readFileSync(desktopPath, 'utf8'), secretContent, 'unreadable pre-existing .desktop file must not be overwritten')
    assert.equal(readLoginItemPrefs(prefsFile).pendingTarget, false, 'pendingTarget stays recorded for startup/manual recovery')
  } finally {
    try { chmodSync(desktopPath, 0o644) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux reconcile() does not overwrite an unreadable pre-existing .desktop file after an executable path change', () => {
  if (process.platform === 'win32') return
  const dir = makeTempDir()
  const xdgHome = join(dir, 'xdg-unreadable-reconcile')
  const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
  try {
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const customContent = '[Desktop Entry]\nName=Custom\nExec=/opt/custom\n'
    writeFileSync(desktopPath, customContent)
    chmodSync(desktopPath, 0o000)

    // Skip assertion if running with root privileges that bypass chmod 000.
    let unreadable = false
    try { readFileSync(desktopPath, 'utf8') } catch { unreadable = true }
    if (!unreadable) return

    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(prefsFile, true, '/opt/dsbot-v1.AppImage')

    const upgraded = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: '/opt/dsbot-v2.AppImage' },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
    chmodSync(desktopPath, 0o644)
    assert.equal(readFileSync(desktopPath, 'utf8'), customContent, 'unreadable .desktop file must not be overwritten on path change')
  } finally {
    try { chmodSync(desktopPath, 0o644) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('interrupted Linux set(true) over a pre-existing Hidden=true .desktop file restores it during WAL recovery', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-wal-hidden')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const hiddenContent = '[Desktop Entry]\nType=Application\nName=DS Bot\nExec=/opt/dsbot\nHidden=true\nX-Custom-Marker=keep\n'
    writeFileSync(desktopPath, hiddenContent)
    writeLoginItemPrefs(prefsFile, false)

    // Simulate a crash right after applyOs(true) overwrote dsbot.desktop and before final prefs commit:
    // WAL pre-write persists pendingTarget: false and pendingDesktopContent: hiddenContent.
    writeLoginItemPrefs(prefsFile, false, null, {
      pendingTarget: false,
      pendingDesktopContent: hiddenContent,
    })
    writeFileSync(desktopPath, buildLinuxDesktopEntry('/opt/dsbot'))

    const recovered = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(recovered.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), true, 'pre-existing Hidden=true .desktop file must be preserved after WAL recovery')
    assert.equal(readFileSync(desktopPath, 'utf8'), hiddenContent, 'WAL recovery restores exact pre-existing .desktop contents')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux WAL recovery restoring v1 pendingDesktopContent on v2 preserves saved.lastExecPath for subsequent upgrade reconciliation', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-wal-upgrade')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const v1Exec = '/opt/dsbot-v1.AppImage'
    const v2Exec = '/opt/dsbot-v2.AppImage'
    const v1DesktopContent = buildLinuxDesktopEntry(v1Exec)

    // Simulate a crash during set(false) on v2 right after unlinking dsbot.desktop and before final prefs commit:
    // WAL pre-write recorded pendingTarget: true, lastExecPath: v1Exec, and pendingDesktopContent pointing to v1.
    writeLoginItemPrefs(prefsFile, true, v1Exec, {
      pendingTarget: true,
      pendingDesktopContent: v1DesktopContent,
    })
    assert.equal(existsSync(desktopPath), false)

    const upgraded = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/tmp/.mount_v2/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: v2Exec },
      homeDir: join(dir, 'home'),
    })

    // First reconcile() finishes WAL recovery: restores v1 desktop content, preserves v1 lastExecPath,
    // and returns live get() state (enabled: false on v2 since the restored file points to v1).
    assert.deepEqual(upgraded.reconcile(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(upgraded.get(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), v1DesktopContent)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: true, lastExecPath: v1Exec })

    // Next reconcile() on v2 sees pathChanged === true (v1 -> v2) and migrates the entry instead of disabling it.
    assert.deepEqual(upgraded.reconcile(), { enabled: true, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), buildLinuxDesktopEntry(v2Exec))
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: true, lastExecPath: v2Exec })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux WAL recovery does not overwrite or unlink an unreadable pre-existing .desktop file', () => {
  if (process.platform === 'win32') return
  const dir = makeTempDir()
  const xdgHome = join(dir, 'xdg-wal-unreadable')
  const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
  try {
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const secretContent = '[Desktop Entry]\nName=Custom\nExec=/opt/custom\n'
    writeFileSync(desktopPath, secretContent)
    chmodSync(desktopPath, 0o000)

    // Skip assertion if running with root privileges that bypass chmod 000.
    let unreadable = false
    try { readFileSync(desktopPath, 'utf8') } catch { unreadable = true }
    if (!unreadable) return

    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(prefsFile, false)
    let xdgReads = 0
    const envWithFault = {
      get XDG_CONFIG_HOME() {
        xdgReads++
        // Calls 1-2: initial snapshot (unreadable -> exists: null) + get(); Call 3 (read 5): applyOs().
        if (xdgReads === 5) {
          throw new Error('simulated applyOs failure')
        }
        return xdgHome
      },
    }
    const failing = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: envWithFault,
      homeDir: join(dir, 'home'),
    })
    assert.throws(() => failing.set(true), /simulated applyOs failure/)
    const walPrefs = readLoginItemPrefs(prefsFile)
    assert.equal(walPrefs.pendingTarget, false)
    assert.equal(walPrefs.pendingDesktopUnreadable, true)

    // Case 1: reconcile() runs while the .desktop file is still unreadable.
    const recovery = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(recovery.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), true, 'reconcile() WAL recovery must not unlink unreadable .desktop file')
    assert.deepEqual(readLoginItemPrefs(prefsFile), {
      openAtLogin: false,
      pendingTarget: false,
      pendingDesktopUnreadable: true,
    })

    // Case 2: once the user restores read permissions, WAL recovery clears pendingTarget and records
    // ignoredExecPath so neither this nor any subsequent reconcile() overwrites the custom .desktop file.
    chmodSync(desktopPath, 0o644)
    assert.deepEqual(recovery.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(existsSync(desktopPath), true, 'reconcile() must not unlink file after permissions are restored')
    assert.equal(readFileSync(desktopPath, 'utf8'), secretContent, 'reconcile() must preserve original .desktop contents')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, ignoredExecPath: '/opt/custom' })

    // Case 3: a subsequent reconcile() after WAL recovery remains backed off instead of entering enabled-stale overwrite.
    assert.deepEqual(recovery.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), secretContent, 'subsequent reconcile() must not overwrite custom .desktop file')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, ignoredExecPath: '/opt/custom' })
  } finally {
    try { chmodSync(desktopPath, 0o644) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Windows reconcile() respects external disable even after install-path relocation', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const oldPath = 'C:\\Old\\DS Bot.exe'
    const newPath = 'D:\\New\\DS Bot.exe'
    const registeredPaths = new Set([oldPath])
    const calls = []
    const winApp = {
      isPackaged: true,
      getLoginItemSettings(options) {
        calls.push({ method: 'get', options })
        return { openAtLogin: registeredPaths.has(options?.path) }
      },
      setLoginItemSettings(settings) {
        calls.push({ method: 'set', settings })
        if (settings.openAtLogin) registeredPaths.add(settings.path)
        else registeredPaths.delete(settings.path)
      },
    }

    writeLoginItemPrefs(prefsFile, true, oldPath)
    // User disables/deletes the startup entry externally while the app is closed.
    registeredPaths.clear()

    const relocated = createLoginItemManager({
      app: winApp,
      prefsFile,
      platform: 'win32',
      execPath: newPath,
      env: {},
    })
    assert.deepEqual(relocated.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(calls.some(c => c.method === 'set'), false, 'must not re-register after external disable')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DS_BOT_SHELL_DATA isolation remains intact across repeated launches and path changes', () => {
  const dir = makeTempDir()
  try {
    // Linux: launch A matches real system .desktop (enabled-current), then launch B uses a different path.
    const xdgHome = join(dir, 'xdg-iso-two-launch')
    const isolatedLinuxData = join(dir, 'isolated-linux')
    const linuxPrefs = join(isolatedLinuxData, LOGIN_ITEM_PREFS_FILE)
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const pathA = '/opt/dsbot-a.AppImage'
    const pathB = '/opt/dsbot-b.AppImage'
    const originalDesktop = buildLinuxDesktopEntry(pathA)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, originalDesktop)

    const linuxA = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile: linuxPrefs,
      platform: 'linux',
      execPath: '/tmp/.mount_a/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: pathA, DS_BOT_SHELL_DATA: isolatedLinuxData },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(linuxA.get(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(linuxA.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(readLoginItemPrefs(linuxPrefs), { openAtLogin: false })

    const linuxB = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile: linuxPrefs,
      platform: 'linux',
      execPath: '/tmp/.mount_b/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome, APPIMAGE: pathB, DS_BOT_SHELL_DATA: isolatedLinuxData },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(linuxB.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(readFileSync(desktopPath, 'utf8'), originalDesktop, 'second isolated launch must not overwrite real .desktop')

    // Even if isolated prefs already had openAtLogin: true for pathA, launch B must not overwrite OS .desktop.
    writeLoginItemPrefs(linuxPrefs, true, pathA)
    assert.deepEqual(linuxB.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(readFileSync(desktopPath, 'utf8'), originalDesktop, 'isolated saved openAtLogin must not overwrite real .desktop')

    // Windows: isolated instance must neither write openAtLogin: true on first launch nor call setLoginItemSettings on path switch.
    const isolatedWinData = join(dir, 'isolated-win')
    const winPrefs = join(isolatedWinData, LOGIN_ITEM_PREFS_FILE)
    const winApp = makeFakeApp({ packaged: true, initialOpenAtLogin: true })
    const winA = createLoginItemManager({
      app: winApp,
      prefsFile: winPrefs,
      platform: 'win32',
      execPath: 'C:\\Real\\DS Bot.exe',
      env: { DS_BOT_SHELL_DATA: isolatedWinData },
    })
    assert.deepEqual(winA.get(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(winA.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(readLoginItemPrefs(winPrefs), { openAtLogin: false })
    assert.equal(winApp.calls.some(c => c.method === 'set'), false)

    writeLoginItemPrefs(winPrefs, true, 'C:\\Real\\DS Bot.exe')
    const winB = createLoginItemManager({
      app: winApp,
      prefsFile: winPrefs,
      platform: 'win32',
      execPath: 'D:\\Isolated\\DS Bot.exe',
      env: { DS_BOT_SHELL_DATA: isolatedWinData },
    })
    assert.deepEqual(winB.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(winApp.calls.some(c => c.method === 'set'), false, 'isolated Windows path switch must not call setLoginItemSettings')

    // Isolated Windows path switch when externally disabled must not mutate isolated prefs either.
    const disabledWinApp = makeFakeApp({ packaged: true, initialOpenAtLogin: false })
    const winC = createLoginItemManager({
      app: disabledWinApp,
      prefsFile: winPrefs,
      platform: 'win32',
      execPath: 'D:\\Isolated\\DS Bot.exe',
      env: { DS_BOT_SHELL_DATA: isolatedWinData },
    })
    assert.deepEqual(winC.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(disabledWinApp.calls.some(c => c.method === 'set'), false)
    assert.deepEqual(
      readLoginItemPrefs(winPrefs),
      { openAtLogin: true, lastExecPath: 'C:\\Real\\DS Bot.exe' },
      'isolated Windows external-disable relocation must not mutate isolated prefs',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Linux set() WAL records Exec= path from pre-existing stale .desktop so recovery stays consistent with get()', () => {
  const dir = makeTempDir()
  try {
    const xdgHome = join(dir, 'xdg-wal-stale-exec')
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const oldExec = '/old/dsbot'
    const newExec = '/new/dsbot'
    const oldDesktop = buildLinuxDesktopEntry(oldExec)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, oldDesktop)
    // Prefs are missing / openAtLogin: false (no lastExecPath recorded).
    writeLoginItemPrefs(prefsFile, false)

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: newExec,
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    // Spy on WAL pre-write before applyOs(true) overwrites dsbot.desktop to confirm it captures oldExec.
    let walDuringApply = null
    const envSpy = {
      get XDG_CONFIG_HOME() {
        if (walDuringApply === null && existsSync(prefsFile)) {
          const parsed = readLoginItemPrefs(prefsFile)
          if (typeof parsed.pendingTarget === 'boolean') walDuringApply = parsed
        }
        return xdgHome
      },
    }
    const spyManager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: newExec,
      env: envSpy,
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(spyManager.set(true), { enabled: true, supported: true, reason: null })
    assert.equal(walDuringApply?.pendingTarget, true)
    assert.equal(walDuringApply?.lastExecPath, oldExec, 'WAL rollbackLastExecPath must use Exec= from existing .desktop')
    assert.equal(walDuringApply?.pendingDesktopContent, oldDesktop)

    // Simulate crash recovery with that WAL on disk: reconcile() restores oldDesktop, persists oldExec,
    // returns enabled: false matching get(), and next reconcile() migrates to newExec instead of disabling.
    writeLoginItemPrefs(prefsFile, true, newExec, {
      pendingTarget: true,
      pendingDesktopContent: oldDesktop,
    })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), oldDesktop)
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: true, lastExecPath: oldExec })

    assert.deepEqual(manager.reconcile(), { enabled: true, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), buildLinuxDesktopEntry(newExec))
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: true, lastExecPath: newExec })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('set() preserves an existing unfinished pendingTarget WAL when autostart recovery still fails', () => {
  const dir = makeTempDir()
  try {
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-wal-preserve')
    const hiddenContent = '[Desktop Entry]\nType=Application\nName=DS Bot\nExec=/opt/dsbot\nHidden=true\n'
    writeLoginItemPrefs(prefsFile, false, null, {
      pendingTarget: false,
      pendingDesktopContent: hiddenContent,
    })

    // Make the autostart target path unwriteable by placing a directory at dsbot.desktop.
    const autostartDir = join(xdgHome, 'autostart')
    mkdirSync(join(autostartDir, LINUX_DESKTOP_FILE), { recursive: true })

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })

    assert.throws(() => manager.set(true))
    assert.deepEqual(
      readLoginItemPrefs(prefsFile),
      { openAtLogin: false, pendingTarget: false, pendingDesktopContent: hiddenContent },
      'failed set() must not erase prior unfinished pendingTarget / pendingDesktopContent WAL',
    )
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('parseDesktopExecArgv0 rejects empty quoted Exec="" and buildLinuxDesktopEntry escapes TryExec edge spaces', () => {
  const dir = makeTempDir()
  try {
    assert.equal(parseDesktopExecArgv0('""'), null)
    assert.equal(parseDesktopExecArgv0('"" --minimized'), null)

    const edgeSpaceEntry = buildLinuxDesktopEntry(' /opt/dsbot ')
    assert.match(edgeSpaceEntry, /^TryExec=\\s\/opt\/dsbot\\s$/mu)

    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const xdgHome = join(dir, 'xdg-empty-quoted')
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    const emptyQuotedDesktop = '[Desktop Entry]\nType=Application\nName=DS Bot\nExec=""\n'
    writeFileSync(desktopPath, emptyQuotedDesktop)
    writeLoginItemPrefs(prefsFile, false)

    const manager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot',
      env: { XDG_CONFIG_HOME: xdgHome },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(manager.get(), { enabled: false, supported: true, reason: null })
    assert.deepEqual(manager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(readFileSync(desktopPath, 'utf8'), emptyQuotedDesktop, 'Exec="" must not be promoted to enabled-stale')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('DS_BOT_SHELL_DATA blocks set() and reconcile() WAL recovery from touching shared OS autostart', () => {
  const dir = makeTempDir()
  try {
    const xdgHome = join(dir, 'xdg-iso-wal')
    const isolatedData = join(dir, 'isolated-wal-data')
    const prefsFile = join(isolatedData, LOGIN_ITEM_PREFS_FILE)
    const desktopPath = join(xdgHome, 'autostart', LINUX_DESKTOP_FILE)
    const realEntry = buildLinuxDesktopEntry('/opt/dsbot-main.AppImage')
    mkdirSync(join(xdgHome, 'autostart'), { recursive: true })
    writeFileSync(desktopPath, realEntry)
    writeLoginItemPrefs(prefsFile, false, null, { pendingTarget: false })

    const linuxManager = createLoginItemManager({
      app: makeFakeApp({ packaged: true }),
      prefsFile,
      platform: 'linux',
      execPath: '/opt/dsbot-isolated',
      env: { XDG_CONFIG_HOME: xdgHome, DS_BOT_SHELL_DATA: isolatedData },
      homeDir: join(dir, 'home'),
    })
    assert.deepEqual(linuxManager.get(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(linuxManager.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(readFileSync(desktopPath, 'utf8'), realEntry, 'isolated WAL recovery must not delete shared .desktop')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false, pendingTarget: false })

    assert.deepEqual(linuxManager.set(true), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(linuxManager.set(false), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(readFileSync(desktopPath, 'utf8'), realEntry, 'isolated set() must not overwrite or delete shared .desktop')

    const winPrefs = join(dir, 'isolated-win-wal', LOGIN_ITEM_PREFS_FILE)
    writeLoginItemPrefs(winPrefs, false, null, { pendingTarget: false })
    const winApp = makeFakeApp({ packaged: true, initialOpenAtLogin: true })
    const winManager = createLoginItemManager({
      app: winApp,
      prefsFile: winPrefs,
      platform: 'win32',
      execPath: 'D:\\Isolated\\DS Bot.exe',
      env: { DS_BOT_SHELL_DATA: join(dir, 'isolated-win-wal') },
    })
    assert.deepEqual(winManager.get(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(winManager.reconcile(), { enabled: false, supported: false, reason: 'isolated' })
    assert.deepEqual(winManager.set(false), { enabled: false, supported: false, reason: 'isolated' })
    assert.equal(winApp.calls.some(c => c.method === 'set'), false, 'isolated Windows instance must never call setLoginItemSettings')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('Windows get() and relocation check respect executableWillLaunchAtLogin and WAL recovery verifies live get()', () => {
  const dir = makeTempDir()
  try {
    // Windows Task Manager disabled via StartupApproved\Run: openAtLogin=true but executableWillLaunchAtLogin=false.
    const oldPath = 'C:\\Apps\\DS Bot v1\\DS Bot.exe'
    const newPath = 'C:\\Apps\\DS Bot v2\\DS Bot.exe'
    const prefsFile = join(dir, LOGIN_ITEM_PREFS_FILE)
    const calls = []
    const winApp = {
      isPackaged: true,
      getLoginItemSettings(options) {
        calls.push({ method: 'get', options })
        if (options?.path === oldPath) {
          return { openAtLogin: true, executableWillLaunchAtLogin: false }
        }
        return { openAtLogin: false, executableWillLaunchAtLogin: false }
      },
      setLoginItemSettings(settings) {
        calls.push({ method: 'set', settings })
      },
    }
    const oldManager = createLoginItemManager({ app: winApp, prefsFile, platform: 'win32', execPath: oldPath, env: {} })
    assert.deepEqual(oldManager.get(), { enabled: false, supported: true, reason: null })

    writeLoginItemPrefs(prefsFile, true, oldPath)
    const newManager = createLoginItemManager({ app: winApp, prefsFile, platform: 'win32', execPath: newPath, env: {} })
    assert.deepEqual(newManager.reconcile(), { enabled: false, supported: true, reason: null })
    assert.equal(calls.some(c => c.method === 'set'), false, 'must not re-register when previous path has executableWillLaunchAtLogin: false')
    assert.deepEqual(readLoginItemPrefs(prefsFile), { openAtLogin: false })

    // Windows WAL recovery throws and preserves pendingTarget when OS silently rejects applyOs(target).
    const silentPrefs = join(dir, 'win-wal-silent.json')
    writeLoginItemPrefs(silentPrefs, true, newPath, { pendingTarget: true })
    const silentWinApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: false, executableWillLaunchAtLogin: false }),
      setLoginItemSettings: () => {},
    }
    const silentWinManager = createLoginItemManager({
      app: silentWinApp,
      prefsFile: silentPrefs,
      platform: 'win32',
      execPath: newPath,
      env: {},
    })
    assert.throws(() => silentWinManager.reconcile(), /OS did not apply login item change/)
    assert.deepEqual(readLoginItemPrefs(silentPrefs), { openAtLogin: true, lastExecPath: newPath, pendingTarget: true })

    // macOS WAL recovery verifies live get() and returns requires-approval when SMAppService is pending approval.
    const macPrefs = join(dir, 'mac-wal-approval.json')
    writeLoginItemPrefs(macPrefs, true, '/Applications/DS Bot.app/Contents/MacOS/DS Bot', { pendingTarget: true })
    const macApp = {
      isPackaged: true,
      getLoginItemSettings: () => ({ openAtLogin: false, status: 'requires-approval' }),
      setLoginItemSettings: () => {},
    }
    const macManager = createLoginItemManager({
      app: macApp,
      prefsFile: macPrefs,
      platform: 'darwin',
      execPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
      env: {},
    })
    assert.deepEqual(macManager.reconcile(), { enabled: false, supported: true, reason: 'requires-approval' })
    assert.deepEqual(readLoginItemPrefs(macPrefs), {
      openAtLogin: true,
      lastExecPath: '/Applications/DS Bot.app/Contents/MacOS/DS Bot',
    })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})



