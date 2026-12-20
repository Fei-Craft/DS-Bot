// Shared Node --permission allowlist/probe and QuickJS memory-usage helpers used
// by both browser_exec (browser/script-runner.js, browser/script-child.js) and
// code-mode (code-mode/sandbox-host.js, code-mode/sandbox-worker.mjs).
import { spawnSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { dirname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const DS_BOT_ROOT = resolve(import.meta.dirname, '..', '..')
const QUICKJS_SPECIFIERS = ['quickjs-emscripten-core', '@jitl/quickjs-ng-wasmfile-release-sync']
const ASAR_ARCHIVE_RE = /^(.*[/\\][^/\\]+\.asar)(?:[/\\]|$)/i

export const MEM_CHECK_INTERVAL_MS = 10
const MEM_USED_RE = /^memory used\s+\d+\s+(\d+)/m

export function readMemoryUsedBytes(qjsRuntime) {
  try {
    const dump = qjsRuntime.dumpMemoryUsage()
    const match = MEM_USED_RE.exec(dump)
    return match ? Number(match[1]) : 0
  } catch {
    return 0
  }
}

export function enclosingNodeModules(filePath) {
  const dir = dirname(filePath)
  const marker = `${sep}node_modules`
  const idx = dir.lastIndexOf(marker)
  if (idx !== -1) return dir.slice(0, idx + marker.length)
  return dir
}

function addWithAsarPaths(dirs, targetPath) {
  dirs.add(targetPath)
  const match = ASAR_ARCHIVE_RE.exec(targetPath)
  if (match) {
    const archivePath = match[1]
    dirs.add(archivePath)
    dirs.add(`${archivePath}.unpacked`)
  }
}

export function workerReadAllowArgs() {
  const dirs = new Set()
  addWithAsarPaths(dirs, DS_BOT_ROOT)
  try {
    addWithAsarPaths(dirs, realpathSync(DS_BOT_ROOT))
  } catch {}
  for (const specifier of QUICKJS_SPECIFIERS) {
    try {
      const resolved = fileURLToPath(import.meta.resolve(specifier))
      addWithAsarPaths(dirs, enclosingNodeModules(resolved))
      addWithAsarPaths(dirs, enclosingNodeModules(realpathSync(resolved)))
    } catch {}
  }
  return [...dirs].map(dir => `--allow-fs-read=${dir}`)
}

function defaultProbeEnv() {
  const env = {}
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR']) {
    if (process.env[key]) env[key] = process.env[key]
  }
  if (process.versions.electron) env.ELECTRON_RUN_AS_NODE = '1'
  return env
}

let cachedPermissionSupport = null

export function probePermissionFlag(env) {
  if (cachedPermissionSupport !== null) return cachedPermissionSupport
  try {
    let probeArgs
    try {
      const coreUrl = import.meta.resolve('quickjs-emscripten-core')
      const variantUrl = import.meta.resolve('@jitl/quickjs-ng-wasmfile-release-sync')
      const probeScript = [
        `const [{ newQuickJSWASMModuleFromVariant }, { default: variant }] = await Promise.all([import(${JSON.stringify(coreUrl)}), import(${JSON.stringify(variantUrl)})])`,
        'await newQuickJSWASMModuleFromVariant(variant)',
      ].join('; ')
      probeArgs = ['--permission', ...workerReadAllowArgs(), '--input-type=module', '-e', probeScript]
    } catch {
      probeArgs = ['--permission', ...workerReadAllowArgs(), '-e', '']
    }
    const res = spawnSync(
      process.execPath,
      probeArgs,
      {
        env: env ?? defaultProbeEnv(),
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
