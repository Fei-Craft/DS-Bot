// Bidirectional Windows <-> WSL2 path normalization and security boundary checks.
//
// Host state, approvals, live.cwd, and the workspace panel always store canonical
// Windows-accessible paths (drive paths or canonical `\\wsl.localhost\<distro>\...`).
// Linux paths are produced strictly at the engine boundary.
import { realpath as fsRealpath, stat as fsStat } from 'node:fs/promises'
import { win32 } from 'node:path'
import { isValidWslDistroName } from '../../shared/wsl-route.js'
import {
  decodeWslOutput,
  execWslBuffer,
  isExcludedWslDistro,
  listRunningWsl2Distributions,
  resolveWslExecutable,
  safeWindowsCwd,
  sameWslDistro,
  wslHostEnv,
} from './wsl-probe.js'

const WSL_PATH_TIMEOUT_MS = 3_000
const WSL_PATH_MAX_BYTES = 64 * 1024
const WSL_UNC_LEXICAL_RE = /^[\\/]{2}(?:[?.][\\/]UNC[\\/])?(?:wsl\.localhost\.?|wsl\$)(?:[\\/]|$)/iu
const WSL_UNC_RE = /^[\\/]{2}(?:wsl\.localhost|wsl\$)[\\/]([^\\/]+)(?:[\\/](.*))?$/iu
const WIN_DEVICE_RE = /^[\\/]{2}[?.][\\/]/u
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/u
const WIN_DRIVE_REL_RE = /^[A-Za-z]:(?![\\/])/u
const REMOTE_UNC_RE = /^[\\/]{2}/u
const PSEUDO_LINUX_PREFIXES = ['/proc', '/sys', '/dev']

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F) return true
  }
  return false
}

export function isPosixAbsolutePath(value) {
  if (typeof value !== 'string' || value.length === 0) return false
  return value.startsWith('/') && !value.startsWith('//')
}

export function isWslHomeShortcut(value) {
  if (typeof value !== 'string') return false
  return value === '~' || value.startsWith('~/')
}

export function isPseudoLinuxPath(guestPath) {
  if (typeof guestPath !== 'string') return true
  const normalized = normalizePosixLexical(guestPath)
  return PSEUDO_LINUX_PREFIXES.some(prefix => normalized === prefix || normalized.startsWith(`${prefix}/`))
}

function normalizePosixLexical(guestPath) {
  const parts = String(guestPath).split('/')
  const stack = []
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') stack.pop()
    else stack.push(part)
  }
  return `/${stack.join('/')}`
}

// Pure lexical check for any WSL UNC path (`\\wsl.localhost\...`, `\\wsl$\...`,
// or forward-slash variants). Unlike `parseWslUncPath`, this stays true for
// excluded distros, malformed names, control chars, and `.`/`..` segments so
// callers always fail closed instead of falling back to Win32 filesystem APIs.
export function looksLikeWslUncPath(raw) {
  if (typeof raw !== 'string' || raw === '') return false
  return WSL_UNC_LEXICAL_RE.test(raw)
}

// Parses both `\\wsl.localhost\<distro>\...` and `\\wsl$\<distro>\...` (and forward-slash variants)
// into a canonical `\\wsl.localhost\<distro>\...` form while preserving Linux case sensitivity.
export function parseWslUncPath(raw) {
  if (typeof raw !== 'string' || raw === '' || hasControlChars(raw)) return null
  if (WIN_DEVICE_RE.test(raw)) return null
  const match = WSL_UNC_RE.exec(raw)
  if (match === null) return null
  const distribution = match[1]
  if (!isValidWslDistroName(distribution) || isExcludedWslDistro(distribution)) return null
  const rawRest = match[2] ?? ''
  const segments = rawRest.split(/[\\/]+/u).filter(Boolean)
  if (segments.some(seg => seg === '.' || seg === '..')) return null
  const guestPath = segments.length === 0 ? '/' : `/${segments.join('/')}`
  const canonicalUnc = segments.length === 0
    ? `\\\\wsl.localhost\\${distribution}`
    : `\\\\wsl.localhost\\${distribution}\\${segments.join('\\')}`
  return { distribution, guestPath, canonicalUnc }
}

export function isWslUncPath(raw) {
  return parseWslUncPath(raw) !== null
}

export function formatCanonicalWslUnc(distribution, guestPath) {
  if (!isValidWslDistroName(distribution)) return null
  if (typeof guestPath !== 'string' || !isPosixAbsolutePath(guestPath) || hasControlChars(guestPath)) return null
  const clean = normalizePosixLexical(guestPath)
  const trimmed = clean.replace(/^\/+/u, '')
  return trimmed === ''
    ? `\\\\wsl.localhost\\${distribution}`
    : `\\\\wsl.localhost\\${distribution}\\${trimmed.replace(/\//g, '\\')}`
}

const WSL_MNT_DRIVE_RE = /^\/mnt\/([a-zA-Z])(?:\/(.*))?$/u
const WSL_ROOT_DRIVE_RE = /^\/([a-zA-Z])(?:\/(.*))?$/u

// Per-distro mount registry updated by WslInventory scans so deny-guards like
// `withinProtected()` automatically map custom `[automount] root` paths even when
// callers pass only `(inner, outer)`.
const knownDistroMounts = new Map()

export function setWslDistroDriveMounts(distribution, driveMounts, winMounts) {
  if (typeof distribution !== 'string' || distribution === '') return
  const key = distribution.toLowerCase()
  const mounts = new Map()
  if (driveMounts instanceof Map) {
    for (const [letter, guestMount] of driveMounts.entries()) {
      if (typeof letter === 'string' && letter.length === 1 && typeof guestMount === 'string' && guestMount.startsWith('/')) {
        mounts.set(letter.toLowerCase(), normalizePosixLexical(guestMount))
      }
    }
  } else if (driveMounts && typeof driveMounts === 'object') {
    for (const [letter, guestMount] of Object.entries(driveMounts)) {
      if (typeof letter === 'string' && letter.length === 1 && typeof guestMount === 'string' && guestMount.startsWith('/')) {
        mounts.set(letter.toLowerCase(), normalizePosixLexical(guestMount))
      }
    }
  }
  const winMountList = Array.isArray(winMounts)
    ? winMounts.filter(m => typeof m === 'string' && m.startsWith('/')).map(m => normalizePosixLexical(m))
    : [...mounts.values()]
  knownDistroMounts.set(key, { driveMounts: mounts, winMounts: winMountList })
}

export function clearWslDistroDriveMounts(distribution) {
  if (distribution === undefined) knownDistroMounts.clear()
  else if (typeof distribution === 'string') knownDistroMounts.delete(distribution.toLowerCase())
}

function knownWinMountsFor(distribution) {
  if (typeof distribution !== 'string' || distribution === '') return []
  return knownDistroMounts.get(distribution.toLowerCase())?.winMounts ?? []
}

function wslGuestToWinDrivePath(guestPath, { distribution, driveMounts, allowRootDrive = false } = {}) {
  const normalized = normalizePosixLexical(guestPath)
  const sources = []
  if (driveMounts instanceof Map) sources.push(driveMounts)
  else if (driveMounts && typeof driveMounts === 'object') sources.push(new Map(Object.entries(driveMounts)))
  if (typeof distribution === 'string' && distribution !== '') {
    const registered = knownDistroMounts.get(distribution.toLowerCase())?.driveMounts
    if (registered !== undefined) sources.push(registered)
  }
  let best = null
  for (const map of sources) {
    for (const [letter, rawMount] of map.entries()) {
      if (typeof letter !== 'string' || letter.length !== 1 || typeof rawMount !== 'string' || !rawMount.startsWith('/')) continue
      const mount = normalizePosixLexical(rawMount)
      if (normalized === mount || normalized.startsWith(`${mount}/`)) {
        if (best === null || mount.length > best.mount.length) {
          best = { mount, drive: letter.toUpperCase(), rest: normalized === mount ? '' : normalized.slice(mount.length + 1) }
        }
      }
    }
  }
  if (best !== null) {
    return best.rest === '' ? `${best.drive}:\\` : `${best.drive}:\\${best.rest.replace(/\//g, '\\')}`
  }
  const match = WSL_MNT_DRIVE_RE.exec(normalized)
  if (match !== null) {
    const drive = match[1].toUpperCase()
    const rest = match[2] ?? ''
    return rest === '' ? `${drive}:\\` : `${drive}:\\${rest.replace(/\//g, '\\')}`
  }
  if (allowRootDrive) {
    const rootMatch = WSL_ROOT_DRIVE_RE.exec(normalized)
    if (rootMatch !== null) {
      const drive = rootMatch[1].toUpperCase()
      const rest = rootMatch[2] ?? ''
      return rest === '' ? `${drive}:\\` : `${drive}:\\${rest.replace(/\//g, '\\')}`
    }
  }
  return null
}

function withinWin32DrivePath(inner, outer) {
  const norm = (value) => {
    const cleaned = win32.normalize(value).toLowerCase()
    return cleaned.length > 3 ? cleaned.replace(/\\+$/u, '') : cleaned
  }
  const a = norm(inner)
  const b = norm(outer)
  return a === b || a.startsWith(b.endsWith('\\') ? b : `${b}\\`)
}

function isDisallowedWslRootOrMountParent(guestPath, winMounts = []) {
  const normalized = normalizePosixLexical(guestPath)
  if (normalized === '/' || normalized === '/mnt') return true
  if (Array.isArray(winMounts)) {
    for (const rawMount of winMounts) {
      if (typeof rawMount !== 'string' || !rawMount.startsWith('/')) continue
      const mount = normalizePosixLexical(rawMount)
      if (mount !== normalized && mount.startsWith(`${normalized}/`)) return true
    }
  }
  return false
}

// Case-sensitive containment for WSL UNC Linux subpaths (distro prefix case-insensitive,
// Linux subpath strictly case-sensitive); cross-checks WSL UNC `/`, `/mnt`, and
// `/mnt/<drive>/...` against Windows drive paths so `guarded()` / `isProtectedData()`
// fail closed across the host/WSL mount boundary.
export function withinCanonicalPath(inner, outer, platform = process.platform, { protectData = false, driveMounts } = {}) {
  if (typeof inner !== 'string' || typeof outer !== 'string' || inner === '' || outer === '') return false
  const innerLooksWsl = looksLikeWslUncPath(inner)
  const outerLooksWsl = looksLikeWslUncPath(outer)
  if (innerLooksWsl || outerLooksWsl) {
    const innerWsl = innerLooksWsl ? parseWslUncPath(inner) : null
    const outerWsl = outerLooksWsl ? parseWslUncPath(outer) : null
    // Non-canonical / excluded / device-prefixed WSL UNC spellings must fail closed
    // under deny checks (`protectData: true`), while never establishing an allow grant.
    if ((innerLooksWsl && innerWsl === null) || (outerLooksWsl && outerWsl === null)) return Boolean(protectData)
    if (innerWsl !== null && outerWsl !== null) {
      if (innerWsl.distribution.toLowerCase() === outerWsl.distribution.toLowerCase()) {
        const a = innerWsl.guestPath
        const b = outerWsl.guestPath
        if (b === '/') return true
        if (a === b || a.startsWith(`${b}/`)) return true
        if (!protectData || platform !== 'win32') return false
      } else if (!protectData || platform !== 'win32') {
        return false
      }
      const innerDrive = wslGuestToWinDrivePath(innerWsl.guestPath, {
        distribution: innerWsl.distribution,
        driveMounts,
        allowRootDrive: true,
      })
      const outerDrive = wslGuestToWinDrivePath(outerWsl.guestPath, {
        distribution: outerWsl.distribution,
        driveMounts,
        allowRootDrive: true,
      })
      if (innerDrive !== null && outerDrive !== null) return withinWin32DrivePath(innerDrive, outerDrive)
      if (innerDrive !== null && isDisallowedWslRootOrMountParent(outerWsl.guestPath, knownWinMountsFor(outerWsl.distribution))) {
        return true
      }
      return false
    }
    // Mount aliases may deny access, but never establish an access grant.
    if (protectData && platform === 'win32') {
      if (outerWsl !== null && WIN_DRIVE_ABS_RE.test(inner)) {
        if (isDisallowedWslRootOrMountParent(outerWsl.guestPath, knownWinMountsFor(outerWsl.distribution))) return true
        const outerDrive = wslGuestToWinDrivePath(outerWsl.guestPath, {
          distribution: outerWsl.distribution,
          driveMounts,
          allowRootDrive: true,
        })
        if (outerDrive !== null) return withinWin32DrivePath(inner, outerDrive)
      }
      if (innerWsl !== null && WIN_DRIVE_ABS_RE.test(outer)) {
        const innerDrive = wslGuestToWinDrivePath(innerWsl.guestPath, {
          distribution: innerWsl.distribution,
          driveMounts,
          allowRootDrive: true,
        })
        if (innerDrive !== null) return withinWin32DrivePath(innerDrive, outer)
      }
    }
    return false
  }
  const sep = platform === 'win32' ? '\\' : '/'
  const fold = value => (platform === 'win32' ? value.toLowerCase() : value)
  const a = fold(inner)
  const b = fold(outer)
  return a === b || a.startsWith(b.endsWith(sep) ? b : b + sep)
}

function rejectUnsafeInput(raw) {
  if (typeof raw !== 'string' || raw.trim() === '') throw new Error('Folder path is required')
  if (hasControlChars(raw)) throw new Error('Folder path must not contain control characters')
  if (WIN_DEVICE_RE.test(raw)) throw new Error(`Device paths are not supported: ${raw}`)
  if (WIN_DRIVE_REL_RE.test(raw)) throw new Error(`Give the full path of the folder, not ${raw}`)
  if (looksLikeWslUncPath(raw)) {
    if (parseWslUncPath(raw) === null) throw new Error(`Invalid WSL folder path: ${raw}`)
    return
  }
  if (REMOTE_UNC_RE.test(raw)) {
    throw new Error(`Remote network paths are not supported: ${raw}`)
  }
}

async function ensureRunningDistro(distribution, {
  isDistroRunning,
  platform = process.platform,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  signal,
} = {}) {
  if (platform !== 'win32') {
    throw new Error(`WSL distribution "${distribution}" is only available on Windows`)
  }
  if (!isValidWslDistroName(distribution) || isExcludedWslDistro(distribution)) {
    throw new Error(`Invalid WSL distribution: ${distribution}`)
  }
  let running
  if (typeof isDistroRunning === 'function') {
    running = await isDistroRunning(distribution, { signal })
  } else {
    const listed = await listRunningWsl2Distributions({ platform, env, wslExe, execWsl, signal })
    running = listed.ok && listed.distributions.some(d => sameWslDistro(d.name, distribution))
  }
  if (!running) {
    throw new Error(`WSL distribution "${distribution}" is not running. Start it in WSL first.`)
  }
}

// Runs `wslpath -u -- <hostPath>` inside a verified running WSL2 distro.
export async function toGuestPath(hostPath, distribution, {
  platform = process.platform,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  isDistroRunning,
  signal,
} = {}) {
  rejectUnsafeInput(hostPath)
  await ensureRunningDistro(distribution, { isDistroRunning, platform, env, wslExe, execWsl, signal })
  const unc = parseWslUncPath(hostPath)
  if (unc !== null) {
    if (!sameWslDistro(unc.distribution, distribution)) {
      throw new Error(`Folder ${hostPath} belongs to WSL distribution "${unc.distribution}", not "${distribution}"`)
    }
    if (isPseudoLinuxPath(unc.guestPath)) {
      throw new Error(`Pseudo-filesystem path is not allowed: ${unc.guestPath}`)
    }
    return unc.guestPath
  }
  if (!WIN_DRIVE_ABS_RE.test(hostPath)) {
    throw new Error(`Unsupported Windows path for WSL distribution "${distribution}": ${hostPath}`)
  }
  const exe = wslExe ?? resolveWslExecutable({ platform, env })
  if (!exe) throw new Error('wsl.exe is unavailable')
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', 'wslpath', '-u', '--', hostPath],
    { timeoutMs: WSL_PATH_TIMEOUT_MS, maxBytes: WSL_PATH_MAX_BYTES, env: wslHostEnv(env), cwd: safeWindowsCwd(env), signal },
  )
  if (!res.ok) {
    throw new Error(`Could not map Windows path ${hostPath} into WSL distribution "${distribution}"`)
  }
  const guest = decodeWslOutput(res.stdout).trim()
  if (!isPosixAbsolutePath(guest) || hasControlChars(guest) || isPseudoLinuxPath(guest)) {
    throw new Error(`Unsafe WSL path mapping for ${hostPath}`)
  }
  return guest
}

// Maps a Linux path reported by a WSL CLI back to a canonical Windows path.
// Returns undefined if the path cannot be safely mapped (caller must fail closed).
export async function toHostPath(guestPath, distribution, {
  platform = process.platform,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  isDistroRunning,
  signal,
} = {}) {
  if (typeof guestPath !== 'string' || !isPosixAbsolutePath(guestPath) || hasControlChars(guestPath)) return undefined
  if (isPseudoLinuxPath(guestPath)) return undefined
  try {
    await ensureRunningDistro(distribution, { isDistroRunning, platform, env, wslExe, execWsl, signal })
  } catch {
    return undefined
  }
  const exe = wslExe ?? resolveWslExecutable({ platform, env })
  if (!exe) return undefined
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', 'wslpath', '-w', '--', guestPath],
    { timeoutMs: WSL_PATH_TIMEOUT_MS, maxBytes: WSL_PATH_MAX_BYTES, env: wslHostEnv(env), cwd: safeWindowsCwd(env), signal },
  )
  if (!res.ok) return undefined
  const rawWin = decodeWslOutput(res.stdout).trim()
  if (!rawWin || hasControlChars(rawWin) || WIN_DEVICE_RE.test(rawWin)) return undefined
  const unc = parseWslUncPath(rawWin)
  if (unc !== null) {
    if (!sameWslDistro(unc.distribution, distribution)) return undefined
    return formatCanonicalWslUnc(distribution, unc.guestPath)
  }
  if (WIN_DRIVE_ABS_RE.test(rawWin)) {
    return win32.normalize(rawWin)
  }
  return undefined
}

// Resolves a Linux path inside the target distro (expanding ~, verifying realpath
// points to an existing directory, and returning both Linux realpath and wslpath -w).
export const WSL_RESOLVE_DIR_SCRIPT = `
set -u
target=$1
HOME_DIR=\${HOME:-}
if [ -z "$HOME_DIR" ] || [ ! -d "$HOME_DIR" ]; then
  HOME_DIR=$(awk -F: -v u="$(id -un 2>/dev/null || true)" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || printf '')
fi
if [ "$target" = "~" ]; then
  if [ -z "$HOME_DIR" ]; then printf 'ERR:missing\\n'; exit 1; fi
  target=$HOME_DIR
else
  case "$target" in
    '~/'*)
      if [ -z "$HOME_DIR" ]; then printf 'ERR:missing\\n'; exit 1; fi
      rest=\${target#'~/'}
      target="$HOME_DIR/$rest"
      ;;
  esac
fi
case "$target" in
  /*) ;;
  *) printf 'ERR:not-abs\\n'; exit 1 ;;
esac
real=$(realpath -e -- "$target" 2>/dev/null || readlink -f -- "$target" 2>/dev/null || printf '')
if [ -z "$real" ] || [ ! -d "$real" ]; then
  if [ -e "$target" ] && [ ! -d "$target" ]; then
    printf 'ERR:not-dir\\n'
  else
    printf 'ERR:missing\\n'
  fi
  exit 1
fi
win=$(wslpath -w -- "$real" 2>/dev/null || printf '')
if [ -z "$win" ]; then
  printf 'ERR:map-failed\\n'
  exit 1
fi
# Inventory can predate this distro's launch or a change of automount root.
mounts=$(awk '$3 == "9p" || $3 == "drvfs" {print $2}' /proc/mounts) || exit 1
printf '%s\\0%s\\0%s' "$real" "$win" "$mounts"
`.trim()

// Normalizes a user/API/tool directory input for a WSL context (or explicit WSL UNC).
// Guarantees:
// - Never interprets POSIX `/...` outside a WSL context.
// - Never touches stopped distributions.
// - Rejects cross-distro UNC, device paths, remote SMB UNC, pseudo-filesystems.
// - Resolves Linux symlinks / `/mnt/<drive>/...` / custom mounts to real host drive
//   paths with bidirectional consistency verification so Windows `guarded()` checks
//   cannot be bypassed through UNC aliases.
export async function normalizeWslDirInput(rawInput, {
  distribution,
  platform = process.platform,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  isDistroRunning,
  winMounts,
  hostRealpath = fsRealpath,
  hostStat = fsStat,
  signal,
} = {}) {
  rejectUnsafeInput(rawInput)
  const trimmed = rawInput.trim()
  if (trimmed !== rawInput) rejectUnsafeInput(trimmed)
  const unc = parseWslUncPath(trimmed)
  const posixInput = isPosixAbsolutePath(trimmed) || isWslHomeShortcut(trimmed)

  if (unc !== null) {
    if (distribution && !sameWslDistro(unc.distribution, distribution)) {
      throw new Error(`Folder ${trimmed} belongs to WSL distribution "${unc.distribution}", not "${distribution}"`)
    }
    const targetDistro = distribution ?? unc.distribution
    return await resolveLinuxDirInDistro(unc.guestPath, targetDistro, trimmed, {
      platform, env, wslExe, execWsl, isDistroRunning, winMounts, hostRealpath, hostStat, signal,
    })
  }

  if (posixInput) {
    if (!distribution) {
      throw new Error(`Give a full Windows folder path, not ${trimmed}`)
    }
    return await resolveLinuxDirInDistro(trimmed, distribution, trimmed, {
      platform, env, wslExe, execWsl, isDistroRunning, winMounts, hostRealpath, hostStat, signal,
    })
  }

  if (!WIN_DRIVE_ABS_RE.test(trimmed)) {
    throw new Error(`Give the full path of the folder, not ${trimmed}`)
  }

  // Windows drive path used by a WSL Bot: verify existence on host + mappability to distro.
  let hostReal
  try {
    hostReal = await hostRealpath(trimmed)
  } catch {
    throw new Error(`There is no folder at ${trimmed}`)
  }
  if (looksLikeWslUncPath(hostReal)) {
    if (!parseWslUncPath(hostReal)) throw new Error(`Invalid WSL folder path: ${hostReal}`)
    return normalizeWslDirInput(hostReal, {
      distribution, platform, env, wslExe, execWsl, isDistroRunning, winMounts, hostRealpath, hostStat, signal,
    })
  }
  const st = await hostStat(hostReal).catch(() => null)
  if (!st?.isDirectory?.()) throw new Error(`${trimmed} is a file, not a folder`)
  if (distribution) {
    await toGuestPath(hostReal, distribution, { platform, env, wslExe, execWsl, isDistroRunning, signal })
  }
  return hostReal
}

async function resolveLinuxDirInDistro(guestInput, distribution, displayInput, {
  platform,
  env,
  wslExe,
  execWsl,
  isDistroRunning,
  winMounts,
  hostRealpath,
  hostStat,
  signal,
}) {
  await ensureRunningDistro(distribution, { isDistroRunning, platform, env, wslExe, execWsl, signal })
  const exe = wslExe ?? resolveWslExecutable({ platform, env })
  if (!exe) throw new Error('wsl.exe is unavailable')
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', '/bin/sh', '-c', WSL_RESOLVE_DIR_SCRIPT, '--', guestInput],
    { timeoutMs: WSL_PATH_TIMEOUT_MS, maxBytes: WSL_PATH_MAX_BYTES, env: wslHostEnv(env), cwd: safeWindowsCwd(env), signal },
  )
  const out = Buffer.isBuffer(res.stdout) ? res.stdout.toString('utf8') : String(res.stdout ?? '')
  if (!res.ok) {
    if (out.includes('ERR:not-dir')) throw new Error(`${displayInput} is a file, not a folder`)
    if (out.includes('ERR:missing')) throw new Error(`There is no folder at ${displayInput}`)
    throw new Error(`Could not resolve folder ${displayInput} in WSL distribution "${distribution}"`)
  }
  const [realGuest = '', rawWin = '', mounts = ''] = out.split('\0')
  const liveMounts = mounts.split('\n').map(path => path.replace(/\\([0-7]{3})/gu, (_, octal) => String.fromCharCode(parseInt(octal, 8))))
  if (!isPosixAbsolutePath(realGuest) || hasControlChars(realGuest)) {
    throw new Error(`Could not resolve folder ${displayInput} in WSL distribution "${distribution}"`)
  }
  if (isPseudoLinuxPath(realGuest)) {
    throw new Error(`Pseudo-filesystem folder is not allowed: ${realGuest}`)
  }
  if (isDisallowedWslRootOrMountParent(realGuest, liveMounts) || isDisallowedWslRootOrMountParent(realGuest, winMounts)) {
    throw new Error(`WSL root or mount container folder is not allowed: ${realGuest}`)
  }
  const cleanWin = rawWin.trim()
  if (!cleanWin || hasControlChars(cleanWin) || WIN_DEVICE_RE.test(cleanWin)) {
    throw new Error(`Could not map folder ${displayInput} from WSL distribution "${distribution}"`)
  }
  // If Linux realpath resolves to a Windows drive (e.g. /mnt/h/... or symlink into /mnt/c/...),
  // canonicalize to the real Windows drive path and verify bidirectional consistency.
  if (WIN_DRIVE_ABS_RE.test(cleanWin)) {
    let hostReal
    try {
      hostReal = await hostRealpath(cleanWin)
    } catch {
      throw new Error(`There is no folder at ${displayInput}`)
    }
    const st = await hostStat(hostReal).catch(() => null)
    if (!st?.isDirectory?.()) throw new Error(`${displayInput} is a file, not a folder`)
    const roundTrip = await toGuestPath(hostReal, distribution, {
      platform, env, wslExe: exe, execWsl, isDistroRunning: async () => true, signal,
    })
    if (!WIN_DRIVE_ABS_RE.test(hostReal) || normalizePosixLexical(roundTrip).toLowerCase() !== realGuest.toLowerCase()) {
      throw new Error(`Folder ${displayInput} has an inconsistent mount mapping in WSL distribution "${distribution}"`)
    }
    return hostReal
  }
  const mappedUnc = parseWslUncPath(cleanWin)
  if (mappedUnc === null || !sameWslDistro(mappedUnc.distribution, distribution)) {
    throw new Error(`Folder ${displayInput} resolves outside WSL distribution "${distribution}"`)
  }
  return formatCanonicalWslUnc(distribution, realGuest)
}
