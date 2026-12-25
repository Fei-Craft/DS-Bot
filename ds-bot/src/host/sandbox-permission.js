// Shared Node `--permission` read-allowlist and capability probe for QuickJS WASM
// sandbox children (`browser/script-runner.js` and `code-mode/sandbox-host.js`).
import { spawnSync } from 'node:child_process'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..')
const QUICKJS_PACKAGES = [
  'quickjs-emscripten-core',
  '@jitl/quickjs-ng-wasmfile-release-sync',
  '@jitl/quickjs-ffi-types',
]
const MAX_RESOLVED_PACKAGES = 32
const ASAR_SEGMENT = `${sep}app.asar${sep}`
const ASAR_UNPACKED_SEGMENT = `${sep}app.asar.unpacked${sep}`

function enclosingNodeModules(filePath) {
  let cur = dirname(filePath)
  while (true) {
    if (basename(cur) === 'node_modules') return cur
    const parent = dirname(cur)
    if (parent === cur) return dirname(filePath)
    cur = parent
  }
}

function addReadableDir(dirs, dir) {
  if (!dir) return
  dirs.add(dir)
  // Packaged Electron builds unpack QuickJS WASM and worker modules beside app.asar,
  // where this module itself loads from app.asar.unpacked (#4688); the worker it spawns
  // then reads sibling modules through the asar layer, so each packaged spelling of an
  // allowed package dir grants its twin.
  if (dir.includes(ASAR_SEGMENT)) {
    dirs.add(dir.replace(ASAR_SEGMENT, ASAR_UNPACKED_SEGMENT))
  } else if (dir.includes(ASAR_UNPACKED_SEGMENT)) {
    dirs.add(dir.replace(ASAR_UNPACKED_SEGMENT, ASAR_SEGMENT))
  }
}

function isPackageManifest(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  if (typeof parsed.name === 'string' && parsed.name.trim() !== '') return true
  const hasDeps = field => field !== null && typeof field === 'object' && !Array.isArray(field) && Object.keys(field).length > 0
  return hasDeps(parsed.dependencies) || hasDeps(parsed.optionalDependencies)
}

export function findEnclosingPackageJson(filePath, { stopDirs } = {}) {
  let cur = dirname(filePath)
  let fallback
  while (true) {
    if (basename(cur) === 'node_modules') return fallback
    const candidate = join(cur, 'package.json')
    if (existsSync(candidate)) {
      try {
        const parsed = JSON.parse(readFileSync(candidate, 'utf8'))
        if (isPackageManifest(parsed)) return candidate
        if (fallback === undefined) fallback = candidate
      } catch {
        // Ignore malformed/unreadable stub package.json and continue walking upward.
      }
    }
    if (stopDirs?.has(cur)) return fallback
    const parent = dirname(cur)
    if (parent === cur) return fallback
    cur = parent
  }
}

function readPackageRuntimeDeps(pkgJsonPath) {
  if (!pkgJsonPath) return []
  try {
    const parsed = JSON.parse(readFileSync(pkgJsonPath, 'utf8'))
    const deps = new Set([
      ...Object.keys(parsed?.dependencies ?? {}),
      ...Object.keys(parsed?.optionalDependencies ?? {}),
    ])
    return [...deps].sort()
  } catch {
    return []
  }
}

function resolveDependencyFrom(specifier, fromFile) {
  try {
    return createRequire(fromFile).resolve(specifier)
  } catch {}
  // Fallback for ESM-only packages whose `exports` only define `"import"` (so CJS
  // `createRequire.resolve` throws ERR_PACKAGE_PATH_NOT_EXPORTED): walk ancestor
  // `node_modules/<specifier>/package.json` cleanly across POSIX and Windows.
  const segments = specifier.split('/')
  let cur = dirname(fromFile)
  while (true) {
    const candidate = join(cur, 'node_modules', ...segments, 'package.json')
    if (existsSync(candidate)) return candidate
    const parent = dirname(cur)
    if (parent === cur) return undefined
    cur = parent
  }
}

export function workerReadAllowArgs({ rootDir = DS_BOT_ROOT, packages = QUICKJS_PACKAGES } = {}) {
  const dirs = new Set()
  const resolvedRoot = resolve(rootDir)
  const rootStopDirs = new Set([resolvedRoot])
  addReadableDir(dirs, resolvedRoot)
  try {
    const realRoot = realpathSync(resolvedRoot)
    rootStopDirs.add(realRoot)
    addReadableDir(dirs, realRoot)
  } catch {}

  const useImportMetaResolve = resolvedRoot === DS_BOT_ROOT
  const rootAnchor = join(resolvedRoot, 'package.json')
  const visited = new Set()
  const queue = []

  const enqueueResolved = (resolvedPath) => {
    if (!resolvedPath || visited.size >= MAX_RESOLVED_PACKAGES) return
    addReadableDir(dirs, enclosingNodeModules(resolvedPath))
    let realPath = resolvedPath
    try {
      realPath = realpathSync(resolvedPath)
      addReadableDir(dirs, enclosingNodeModules(realPath))
    } catch {}
    if (visited.has(realPath) || visited.size >= MAX_RESOLVED_PACKAGES) return
    visited.add(realPath)
    queue.push({ resolvedPath, realPath })
  }

  for (const specifier of packages) {
    let resolved
    if (useImportMetaResolve) {
      try {
        resolved = fileURLToPath(import.meta.resolve(specifier))
      } catch {}
    }
    if (resolved === undefined) {
      resolved = resolveDependencyFrom(specifier, rootAnchor)
    }
    if (resolved !== undefined) enqueueResolved(resolved)
  }

  // Walk runtime dependencies of QuickJS packages from their resolved locations so
  // strict pnpm symlinked store layouts (where transitive deps like @jitl/quickjs-ffi-types
  // are NOT hoisted into ds-bot/node_modules) still grant read access to their realpath stores.
  while (queue.length > 0 && visited.size < MAX_RESOLVED_PACKAGES) {
    const { resolvedPath, realPath } = queue.shift()
    const realPkg = findEnclosingPackageJson(realPath, { stopDirs: rootStopDirs })
    const realDeps = readPackageRuntimeDeps(realPkg)
    const deps = realDeps.length > 0 || realPath === resolvedPath
      ? realDeps
      : readPackageRuntimeDeps(findEnclosingPackageJson(resolvedPath, { stopDirs: rootStopDirs }))
    for (const dep of deps) {
      if (visited.size >= MAX_RESOLVED_PACKAGES) break
      const depPath = resolveDependencyFrom(dep, realPath) ?? resolveDependencyFrom(dep, resolvedPath)
      if (depPath !== undefined) enqueueResolved(depPath)
    }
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
