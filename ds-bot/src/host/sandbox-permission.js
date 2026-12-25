// Shared Node `--permission` read-allowlist and capability probe for QuickJS WASM
// sandbox children (`browser/script-runner.js` and `code-mode/sandbox-host.js`).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const SELF_PATH = fileURLToPath(import.meta.url)
const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..')
export const QUICKJS_PACKAGES = [
  'quickjs-emscripten-core',
  '@jitl/quickjs-ng-wasmfile-release-sync',
  '@jitl/quickjs-ffi-types',
]

function parentDir(filePath) {
  if (typeof filePath !== 'string' || filePath.length <= 1 || /^[A-Za-z]:[\\/]?$/.test(filePath)) {
    return filePath
  }
  const trimmed = filePath.replace(/[\\/]+$/, '')
  const lastSlash = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (lastSlash === -1) return dirname(filePath)
  if (lastSlash === 0) return trimmed.slice(0, 1)
  if (lastSlash === 2 && /^[A-Za-z]:/.test(trimmed)) return trimmed.slice(0, 3)
  return trimmed.slice(0, lastSlash)
}

function joinChild(dir, name) {
  if (dir.endsWith('/') || dir.endsWith('\\')) return `${dir}${name}`
  const pathSep = dir.includes('\\') && !dir.includes('/') ? '\\' : sep
  return `${dir}${pathSep}${name}`
}

function toUnpackedAsarCandidate(filePath) {
  if (typeof filePath !== 'string' || filePath.length === 0) return null
  // Replace the innermost `/app.asar/` or `\app.asar\` segment so both POSIX and
  // Windows paths resolve consistently (including cross-platform tests).
  let lastMatch = null
  for (const match of filePath.matchAll(/([\\/])app\.asar(?=[\\/])/g)) {
    lastMatch = match
  }
  if (!lastMatch) return null
  const index = lastMatch.index
  const prefixSep = lastMatch[1]
  return `${filePath.slice(0, index)}${prefixSep}app.asar.unpacked${filePath.slice(index + prefixSep.length + 'app.asar'.length)}`
}

export function unpackedAsarPath(filePath, { exists = existsSync } = {}) {
  const candidate = toUnpackedAsarCandidate(filePath)
  if (!candidate) return filePath
  try {
    return exists(candidate) ? candidate : filePath
  } catch {
    return filePath
  }
}

function enclosingNodeModules(filePath) {
  const dir = parentDir(filePath)
  let lastMatch = null
  for (const match of dir.matchAll(/[\\/]node_modules(?=$|[\\/])/g)) {
    lastMatch = match
  }
  if (lastMatch) return dir.slice(0, lastMatch.index + lastMatch[0].length)
  return dir
}

function findEnclosingPackageJson(filePath, stopDir, exists) {
  let cur = parentDir(filePath)
  while (cur) {
    const pkgPath = joinChild(cur, 'package.json')
    try {
      if (exists(pkgPath)) return pkgPath
    } catch {}
    if (cur === stopDir) return null
    const next = parentDir(cur)
    if (next === cur) return null
    cur = next
  }
  return null
}

function defaultResolveSpecifier(specifier, parentPath) {
  const parentUrl = pathToFileURL(parentPath).href
  try {
    return fileURLToPath(import.meta.resolve(specifier, parentUrl))
  } catch {
    return createRequire(parentPath).resolve(specifier)
  }
}

function addReadableDir(dirs, dir, realpath = realpathSync) {
  if (!dir) return
  dirs.add(dir)
  // Packaged Electron builds unpack QuickJS WASM and worker modules beside app.asar.
  const unpacked = toUnpackedAsarCandidate(dir)
  if (unpacked) {
    dirs.add(unpacked)
    try {
      const realUnpacked = realpath(unpacked)
      if (realUnpacked) dirs.add(realUnpacked)
    } catch {}
  }
}

export function workerReadAllowArgs({
  rootDir = DS_BOT_ROOT,
  packages = QUICKJS_PACKAGES,
  resolveSpecifier = defaultResolveSpecifier,
  realpath = realpathSync,
  exists = existsSync,
  readFile = readFileSync,
} = {}) {
  const dirs = new Set()
  addReadableDir(dirs, rootDir, realpath)
  try {
    addReadableDir(dirs, realpath(rootDir), realpath)
  } catch {}

  const queue = packages.map(specifier => ({ specifier, parentPath: SELF_PATH }))
  const seenLookups = new Set()
  const seenPkgDirs = new Set()

  while (queue.length > 0) {
    const { specifier, parentPath } = queue.shift()
    const lookupKey = `${parentPath}\0${specifier}`
    if (seenLookups.has(lookupKey)) continue
    seenLookups.add(lookupKey)

    let resolved
    try {
      resolved = resolveSpecifier(specifier, parentPath)
    } catch {
      continue
    }
    if (typeof resolved !== 'string' || resolved.length === 0) continue

    const nmDir = enclosingNodeModules(resolved)
    addReadableDir(dirs, nmDir, realpath)

    let realResolved = resolved
    try {
      realResolved = realpath(resolved)
      addReadableDir(dirs, enclosingNodeModules(realResolved), realpath)
    } catch {}

    const pkgPath = findEnclosingPackageJson(resolved, nmDir, exists)
    if (!pkgPath) continue
    let pkgKey = parentDir(pkgPath)
    try {
      pkgKey = realpath(pkgKey)
    } catch {}
    if (seenPkgDirs.has(pkgKey)) continue
    seenPkgDirs.add(pkgKey)

    try {
      const pkg = JSON.parse(readFile(pkgPath, 'utf8'))
      const depNames = [
        ...Object.keys(pkg?.dependencies ?? {}),
        ...Object.keys(pkg?.optionalDependencies ?? {}),
      ]
      for (const dep of depNames) {
        queue.push({ specifier: dep, parentPath: resolved })
        if (realResolved !== resolved) {
          queue.push({ specifier: dep, parentPath: realResolved })
        }
      }
    } catch {}
  }

  return [...dirs].map(dir => `--allow-fs-read=${dir}`)
}

let cachedPermissionSupport = null

export function probePermissionFlag(env = {}) {
  if (cachedPermissionSupport !== null) return cachedPermissionSupport
  try {
    const res = spawnSync(
      process.execPath,
      ['--permission', ...workerReadAllowArgs(), '-e', ''],
      {
        env,
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      },
    )
    cachedPermissionSupport = res.status === 0 && !res.error
  } catch {
    cachedPermissionSupport = false
  }
  return cachedPermissionSupport
}
