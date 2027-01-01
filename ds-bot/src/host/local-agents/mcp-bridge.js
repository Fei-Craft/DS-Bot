import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buildWslMcpStdioDescriptor } from './wsl-process.js'

const BUNDLED_MCP_STDIO = join(dirname(fileURLToPath(import.meta.url)), 'mcp-stdio.js')
const extractedBridges = new Map()

// Minimal non-sensitive Windows system variables required by Node/Electron
// networking (WinSock / mswsock.dll / DNS / crypto) and runtime temp/shell
// helpers when an ACP/MCP client launches mcp-stdio.js with a replacement
// environment instead of inheriting the parent process environment (#4931).
// Deliberately omits PATH, user-profile paths, proxies, and host secrets.
export const WINDOWS_STDIO_BASE_ENV_KEYS = Object.freeze([
  'SystemRoot',
  'WINDIR',
  'SystemDrive',
  'ComSpec',
  'PATHEXT',
  'TEMP',
  'TMP',
])

function readCaseInsensitiveNonEmpty(env, canonicalName) {
  if (env === undefined || env === null || typeof env !== 'object') return undefined
  if (Object.hasOwn(env, canonicalName)) {
    const exact = env[canonicalName]
    if (typeof exact === 'string' && exact.trim() !== '') return exact
  }
  const target = canonicalName.toUpperCase()
  for (const [key, value] of Object.entries(env)) {
    if (key.toUpperCase() === target && typeof value === 'string' && value.trim() !== '') {
      return value
    }
  }
  return undefined
}

// Returns the minimal Windows base env entries to prepend to stdio MCP bridge
// specs. Empty on non-Windows platforms; never fabricates hardcoded drive paths
// and never forwards unrelated parent variables or secrets.
export function windowsStdioBaseEnv(options = {}) {
  const { platform = process.platform, env = process.env } = options ?? {}
  if (platform !== 'win32') return []
  const entries = []
  for (const name of WINDOWS_STDIO_BASE_ENV_KEYS) {
    const value = readCaseInsensitiveNonEmpty(env, name)
    if (value !== undefined) entries.push({ name, value })
  }
  return entries
}

// Electron's ASAR reader does not span external CLI processes spawned by Node:
// extract the bridge once per process into a private 0700 temp directory.
export function stdioBridgePath(source = BUNDLED_MCP_STDIO) {
  if (!/\.asar[\\/]/u.test(source)) return source
  const cached = extractedBridges.get(source)
  if (cached !== undefined && existsSync(cached)) return cached
  const dir = mkdtempSync(join(tmpdir(), 'dsb-mcp-'))
  try { chmodSync(dir, 0o700) } catch {}
  const target = join(dir, 'mcp-stdio.mjs')
  writeFileSync(target, readFileSync(source), { flag: 'wx', mode: 0o600 })
  extractedBridges.set(source, target)
  process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return target
}

// Unified WSL2 interop stdio MCP server descriptor shared by Claude, Codex, and ACP.
export function wslStdioMcpServerSpec(distribution, mcp, options = {}) {
  return buildWslMcpStdioDescriptor(distribution, mcp, {
    ...options,
    bridgePath: options.bridgePath ?? stdioBridgePath(),
  })
}
