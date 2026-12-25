// Shared Node `--permission` read-allowlist and capability probe for QuickJS WASM
// sandbox children (`browser/script-runner.js` and `code-mode/sandbox-host.js`).
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..')
const QUICKJS_PACKAGES = ['quickjs-emscripten-core', '@jitl/quickjs-ng-wasmfile-release-sync']
const ASAR_SEGMENT = `${sep}app.asar${sep}`
const ASAR_UNPACKED_SEGMENT = `${sep}app.asar.unpacked${sep}`

function enclosingNodeModules(filePath) {
  const dir = dirname(filePath)
  const marker = `${sep}node_modules`
  const idx = dir.lastIndexOf(marker)
  if (idx !== -1) return dir.slice(0, idx + marker.length)
  return dir
}

function addReadableDir(dirs, dir) {
  if (!dir) return
  dirs.add(dir)
  // Packaged Electron builds unpack QuickJS WASM and worker modules beside app.asar.
  if (dir.includes(ASAR_SEGMENT)) {
    dirs.add(dir.replace(ASAR_SEGMENT, ASAR_UNPACKED_SEGMENT))
  }
}

export function workerReadAllowArgs() {
  const dirs = new Set()
  addReadableDir(dirs, DS_BOT_ROOT)
  try {
    addReadableDir(dirs, realpathSync(DS_BOT_ROOT))
  } catch {}
  for (const specifier of QUICKJS_PACKAGES) {
    try {
      const resolved = fileURLToPath(import.meta.resolve(specifier))
      addReadableDir(dirs, enclosingNodeModules(resolved))
      addReadableDir(dirs, enclosingNodeModules(realpathSync(resolved)))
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
