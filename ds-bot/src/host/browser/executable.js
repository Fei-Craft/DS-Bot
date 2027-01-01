// Locate a local Chromium-compatible browser executable for standalone Bot Browser
// launches (when no Electron desktop CDP relay is available, or when the user chooses
// an external real Chrome/Edge browser). Pure fs discovery — zero playwright-core runtime import.
import { existsSync, readdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { posix, win32 } from 'node:path'

const NO_BROWSER_REASON = 'No local Chromium-compatible browser was found. Install Chrome, Edge, or Chromium, or use the DS Bot desktop app.'

function systemChromiumCandidates(platform = process.platform, env = process.env, home = homedir()) {
  if (platform === 'darwin') {
    const apps = ['/Applications', home ? posix.join(home, 'Applications') : ''].filter(Boolean)
    const rels = [
      'Google Chrome.app/Contents/MacOS/Google Chrome',
      'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      'Brave Browser.app/Contents/MacOS/Brave Browser',
      'Chromium.app/Contents/MacOS/Chromium',
      'Google Chrome Beta.app/Contents/MacOS/Google Chrome Beta',
      'Google Chrome Canary.app/Contents/MacOS/Google Chrome Canary',
      'Google Chrome Dev.app/Contents/MacOS/Google Chrome Dev',
    ]
    const out = []
    for (const root of apps) {
      for (const rel of rels) out.push(posix.join(root, rel))
    }
    return out
  }
  if (platform === 'win32') {
    const roots = [
      env.PROGRAMFILES ?? env.ProgramFiles,
      env['PROGRAMFILES(X86)'] ?? env['ProgramFiles(x86)'],
      env.LOCALAPPDATA ?? env.LocalAppData,
    ].filter(Boolean)
    const rels = [
      'Google\\Chrome\\Application\\chrome.exe',
      'Microsoft\\Edge\\Application\\msedge.exe',
      'BraveSoftware\\Brave-Browser\\Application\\brave.exe',
      'Chromium\\Application\\chrome.exe',
      'Google\\Chrome Beta\\Application\\chrome.exe',
      'Google\\Chrome SxS\\Application\\chrome.exe',
    ]
    const out = []
    for (const root of roots) {
      for (const rel of rels) out.push(win32.join(root, rel))
    }
    return out
  }
  return [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/brave-browser',
    '/opt/google/chrome/chrome',
    '/snap/bin/chromium',
    '/usr/local/bin/chromium',
  ]
}

export function findSystemChromiumExecutable({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync } = {}) {
  for (const candidate of systemChromiumCandidates(platform, env, home)) {
    if (exists(candidate)) return candidate
  }
  return null
}

function playwrightCacheRoots(platform = process.platform, env = process.env, home = homedir()) {
  const roots = []
  if (typeof env.PLAYWRIGHT_BROWSERS_PATH === 'string' && env.PLAYWRIGHT_BROWSERS_PATH.trim() && env.PLAYWRIGHT_BROWSERS_PATH !== '0') {
    roots.push(env.PLAYWRIGHT_BROWSERS_PATH.trim())
  }
  if (platform === 'darwin' && home) {
    roots.push(posix.join(home, 'Library', 'Caches', 'ms-playwright'))
  } else if (platform === 'win32') {
    const local = env.LOCALAPPDATA ?? env.LocalAppData ?? (home ? win32.join(home, 'AppData', 'Local') : '')
    if (local) roots.push(win32.join(local, 'ms-playwright'))
  } else if (home) {
    roots.push(posix.join(home, '.cache', 'ms-playwright'))
  }
  return roots
}

function headlessShellBinariesIn(shellDir, platform = process.platform) {
  const joinPath = platform === 'win32' ? win32.join : posix.join
  if (platform === 'darwin') {
    return [
      joinPath(shellDir, 'chrome-headless-shell-mac-arm64', 'chrome-headless-shell'),
      joinPath(shellDir, 'chrome-headless-shell-mac-x64', 'chrome-headless-shell'),
      joinPath(shellDir, 'chrome-mac', 'headless_shell'),
    ]
  }
  if (platform === 'win32') {
    return [
      joinPath(shellDir, 'chrome-headless-shell-win64', 'chrome-headless-shell.exe'),
      joinPath(shellDir, 'chrome-win', 'headless_shell.exe'),
    ]
  }
  return [
    joinPath(shellDir, 'chrome-headless-shell-linux64', 'chrome-headless-shell'),
    joinPath(shellDir, 'chrome-headless-shell-linux-arm64', 'chrome-headless-shell'),
    joinPath(shellDir, 'chrome-linux', 'headless_shell'),
  ]
}

function fullChromiumBinariesIn(chromiumDir, platform = process.platform) {
  const joinPath = platform === 'win32' ? win32.join : posix.join
  if (platform === 'darwin') {
    return [
      joinPath(chromiumDir, 'chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      joinPath(chromiumDir, 'chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'),
      joinPath(chromiumDir, 'chrome-mac', 'Chromium.app', 'Contents', 'MacOS', 'Chromium'),
    ]
  }
  if (platform === 'win32') {
    return [
      joinPath(chromiumDir, 'chrome-win64', 'chrome.exe'),
      joinPath(chromiumDir, 'chrome-win', 'chrome.exe'),
    ]
  }
  return [
    joinPath(chromiumDir, 'chrome-linux64', 'chrome'),
    joinPath(chromiumDir, 'chrome-linux', 'chrome'),
  ]
}

function scanCachedChromium({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync, readdir = readdirSync } = {}) {
  const joinPath = platform === 'win32' ? win32.join : posix.join
  const full = []
  const shells = []
  for (const root of playwrightCacheRoots(platform, env, home)) {
    let entries
    try { entries = readdir(root) } catch { continue }
    const revDesc = (prefix) => entries
      .filter(name => name.startsWith(prefix))
      .sort((a, b) => Number.parseInt(b.slice(prefix.length), 10) - Number.parseInt(a.slice(prefix.length), 10))
    for (const dirName of revDesc('chromium-')) {
      for (const bin of fullChromiumBinariesIn(joinPath(root, dirName), platform)) {
        if (exists(bin)) full.push(bin)
      }
    }
    for (const dirName of revDesc('chromium_headless_shell-')) {
      for (const bin of headlessShellBinariesIn(joinPath(root, dirName), platform)) {
        if (exists(bin)) shells.push(bin)
      }
    }
  }
  return { full, shells }
}

export function playwrightHeadlessShellPath(playwrightExecutablePath, { platform = process.platform, exists = existsSync } = {}) {
  if (typeof playwrightExecutablePath !== 'string' || !playwrightExecutablePath) return null
  const match = playwrightExecutablePath.match(/^(.+[/\\])chromium-(\d+)[/\\]/)
  if (!match) return null
  const shellDir = `${match[1]}chromium_headless_shell-${match[2]}`
  for (const candidate of headlessShellBinariesIn(shellDir, platform)) {
    if (exists(candidate)) return candidate
  }
  return null
}

// `npx playwright-core install --only-shell chromium` installs `chromium_headless_shell-<rev>`
// next to `chromium-<rev>` without creating the full `chromium-<rev>` binary.
export function playwrightHeadlessShellExists(playwrightExecutablePath, { platform = process.platform, exists = existsSync } = {}) {
  return playwrightHeadlessShellPath(playwrightExecutablePath, { platform, exists }) !== null
}

// Pure filesystem lookup of any cached Playwright Chromium binary (no runtime require of playwright-core).
export function defaultPlaywrightExecutablePath({ platform = process.platform, env = process.env, home = homedir(), exists = existsSync } = {}) {
  const { full, shells } = scanCachedChromium({ platform, env, home, exists })
  if (full.length > 0) return full[0]
  if (shells.length > 0) {
    // Return a sibling chromium-<rev> placeholder only for callers that inspect shell existence via regex,
    // or directly return the shell path so native spawn works.
    return shells[0]
  }
  return null
}

export function isHeadlessShellExecutable(filePath) {
  if (typeof filePath !== 'string' || !filePath) return false
  return /(?:^|[/\\])(?:chromium_headless_shell-\d+[/\\]|chrome-headless-shell(?:\.exe)?$|headless_shell(?:\.exe)?$)/i.test(filePath)
}

export function resolveBrowserLaunchCandidates({
  executablePath,
  headless = true,
  preferSystemBrowser = false,
  playwrightExecutablePath,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
} = {}) {
  if (typeof executablePath === 'string' && executablePath.trim() !== '') {
    if (exists(executablePath)) {
      const effectiveHeadless = isHeadlessShellExecutable(executablePath) ? true : headless
      return { ok: true, candidates: [{ executablePath, headless: effectiveHeadless, source: 'config' }] }
    }
    return { ok: false, reason: `Configured browserExecutablePath does not exist: ${executablePath}` }
  }

  const hasExplicitPw = typeof playwrightExecutablePath === 'string' && playwrightExecutablePath !== ''
  const explicitPwIsShell = hasExplicitPw && isHeadlessShellExecutable(playwrightExecutablePath)
  const hasFullPlaywright = hasExplicitPw && !explicitPwIsShell && exists(playwrightExecutablePath)
  const explicitShellPath = hasExplicitPw
    ? (explicitPwIsShell
        ? (exists(playwrightExecutablePath) ? playwrightExecutablePath : null)
        : playwrightHeadlessShellPath(playwrightExecutablePath, { platform, exists }))
    : null
  const scanned = hasExplicitPw || playwrightExecutablePath === null
    ? { full: [], shells: [] }
    : scanCachedChromium({ platform, env, home, exists })

  const systemExes = systemChromiumCandidates(platform, env, home).filter(candidate => exists(candidate))
  const candidates = []
  const seenPaths = new Set()
  const addCandidate = (entry) => {
    const key = `${entry.headless ? 'h' : 'v'}:${entry.executablePath ?? ''}:${entry.source}`
    if (seenPaths.has(key)) return
    if (entry.executablePath && candidates.some(c => c.executablePath === entry.executablePath && c.headless === entry.headless)) return
    seenPaths.add(key)
    candidates.push(entry)
  }

  const addSystem = (isHeadless) => {
    for (const systemExe of systemExes) {
      addCandidate({ executablePath: systemExe, headless: isHeadless, source: 'system' })
    }
  }
  const addCachedFull = (isHeadless) => {
    if (hasFullPlaywright) {
      addCandidate({ executablePath: playwrightExecutablePath, headless: isHeadless, source: isHeadless ? 'playwright-full' : 'playwright' })
    }
    for (const bin of scanned.full) {
      addCandidate({ executablePath: bin, headless: isHeadless, source: isHeadless ? 'playwright-full' : 'playwright' })
    }
  }
  const addCachedShell = () => {
    if (explicitShellPath) {
      if (explicitPwIsShell) {
        addCandidate({ executablePath: explicitShellPath, headless: true, source: 'playwright-headless-shell' })
      } else {
        // Preserve Playwright's `executablePath: undefined` contract when callers explicitly
        // pass a `chromium-<rev>` placeholder path (e.g. app/test/helpers/test-browser.mjs),
        // while keeping the discovered shell binary as optional metadata.
        addCandidate({ executablePath: undefined, resolvedPath: explicitShellPath, headless: true, source: 'playwright' })
      }
    }
    for (const bin of scanned.shells) {
      addCandidate({ executablePath: bin, headless: true, source: 'playwright-headless-shell' })
    }
  }

  if (preferSystemBrowser) {
    addSystem(headless)
    addCachedFull(headless)
    if (headless) addCachedShell()
    return candidates.length > 0 ? { ok: true, candidates } : { ok: false, reason: NO_BROWSER_REASON }
  }

  if (headless) {
    addCachedShell()
    addCachedFull(true)
    addSystem(true)
    return candidates.length > 0 ? { ok: true, candidates } : { ok: false, reason: NO_BROWSER_REASON }
  }

  addSystem(false)
  addCachedFull(false)
  addCachedShell()
  return candidates.length > 0 ? { ok: true, candidates } : { ok: false, reason: NO_BROWSER_REASON }
}

export function resolveBrowserLaunch(options = {}) {
  const res = resolveBrowserLaunchCandidates(options)
  if (!res.ok) return res
  const first = res.candidates[0]
  // Preserve legacy contract when callers pass an explicit `playwrightExecutablePath`
  // and only the sibling Playwright headless shell exists on disk.
  const hasExplicitPw = typeof options?.playwrightExecutablePath === 'string' && options.playwrightExecutablePath !== ''
  if (hasExplicitPw && first.source === 'playwright' && first.headless === true) {
    const explicitShell = playwrightHeadlessShellPath(options.playwrightExecutablePath, {
      platform: options.platform ?? process.platform,
      exists: options.exists ?? existsSync,
    })
    if (explicitShell && (first.executablePath === undefined || first.executablePath === explicitShell)) {
      return {
        ok: true,
        executablePath: undefined,
        headless: true,
        source: options.headless === false ? 'playwright-headless-shell' : 'playwright',
      }
    }
  }
  return { ok: true, ...first }
}

export function checkLocalBrowserAvailable({
  executablePath,
  headless = true,
  preferSystemBrowser = false,
  platform = process.platform,
  env = process.env,
  home = homedir(),
  exists = existsSync,
  getPlaywrightExecutablePath = () => defaultPlaywrightExecutablePath({ platform, env, home, exists }),
} = {}) {
  if (typeof executablePath === 'string' && executablePath.trim() !== '') {
    return resolveBrowserLaunch({ executablePath, headless, preferSystemBrowser, playwrightExecutablePath: null, platform, env, home, exists })
  }
  const systemExe = findSystemChromiumExecutable({ platform, env, home, exists })
  if (systemExe) {
    return { ok: true, executablePath: systemExe, headless, source: 'system' }
  }
  return resolveBrowserLaunch({
    executablePath,
    headless,
    preferSystemBrowser,
    playwrightExecutablePath: getPlaywrightExecutablePath(),
    platform,
    env,
    home,
    exists,
  })
}
