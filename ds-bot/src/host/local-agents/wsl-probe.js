// Leaf WSL2 host-probing primitives: trusted wsl.exe lookup, output decoding,
// bounded execution, and running-WSL2 distribution enumeration.
// Kept strictly free of host/engines/folders imports so host modules never cycle.
import { spawn } from 'node:child_process'
import { lstatSync, readlinkSync } from 'node:fs'
import { win32 } from 'node:path'
import { isValidWslDistroName } from '../../shared/wsl-route.js'

export const WSL_LIST_TIMEOUT_MS = 2_000
export const WSL_LIST_MAX_BYTES = 256 * 1024
export const WSL_SCAN_TIMEOUT_MS = 5_000
export const WSL_SCAN_MAX_BYTES = 1024 * 1024
const WSL_POST_KILL_MS = 250

// Reserved infrastructure distributions that must never be exposed or probed.
const EXCLUDED_DISTRO_PREFIXES = [
  'docker-desktop',
  'rancher-desktop',
  'podman-machine-',
]

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F) return true
  }
  return false
}

export function isExcludedWslDistro(name) {
  if (typeof name !== 'string') return true
  const lower = name.toLowerCase()
  return EXCLUDED_DISTRO_PREFIXES.some(prefix => lower.startsWith(prefix))
}

export function sameWslDistro(a, b) {
  return typeof a === 'string' && typeof b === 'string' && a.toLowerCase() === b.toLowerCase()
}

function envLookupWin32(env, key) {
  if (!env || typeof env !== 'object') return ''
  const upper = key.toUpperCase()
  for (const candidate of Object.keys(env)) {
    if (candidate.toUpperCase() === upper && typeof env[candidate] === 'string') {
      const value = env[candidate].trim()
      if (value !== '') return value
    }
  }
  return ''
}

function isReparsePointSync(target) {
  try {
    readlinkSync(target)
    return true
  } catch {
    return false
  }
}

export function safeWindowsCwd(env = process.env) {
  const sysRoot = envLookupWin32(env, 'SystemRoot') || envLookupWin32(env, 'WINDIR') || 'C:\\Windows'
  if (win32.isAbsolute(sysRoot) && !hasControlChars(sysRoot)) return sysRoot
  return 'C:\\'
}

// Resolves wsl.exe from trusted Windows System32 (never arbitrary PATH hijacks).
export function resolveWslExecutable({
  platform = process.platform,
  env = process.env,
  lstat = lstatSync,
  checkReparse = isReparsePointSync,
} = {}) {
  if (platform !== 'win32') return undefined
  const sysRoot = envLookupWin32(env, 'SystemRoot') || envLookupWin32(env, 'WINDIR')
  if (!sysRoot || !win32.isAbsolute(sysRoot) || hasControlChars(sysRoot)) return undefined
  const normalizedRoot = sysRoot.replace(/[\\/]+$/u, '')
  const systemDir = win32.join(normalizedRoot, 'System32')
  const candidate = win32.join(systemDir, 'wsl.exe')
  try {
    const dirStat = lstat(systemDir)
    if (!dirStat?.isDirectory?.() || dirStat.isSymbolicLink?.() || checkReparse(systemDir)) return undefined
    const fileStat = lstat(candidate)
    if (!fileStat?.isFile?.() || fileStat.isSymbolicLink?.() || checkReparse(candidate)) return undefined
    return candidate
  } catch {
    return undefined
  }
}

// Minimal clean Windows environment for running wsl.exe itself: strips WSLENV,
// host API keys, DS Bot/DSH vars, NODE_OPTIONS, and injected Git config.
export function wslHostEnv(env = process.env, extra = {}) {
  const sysRoot = envLookupWin32(env, 'SystemRoot') || envLookupWin32(env, 'WINDIR') || 'C:\\Windows'
  const sysDrive = envLookupWin32(env, 'SystemDrive') || (win32.isAbsolute(sysRoot) ? sysRoot.slice(0, 2) : 'C:')
  const out = {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    SystemDrive: sysDrive,
    PATH: win32.join(sysRoot, 'System32'),
  }
  for (const key of ['ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA', 'APPDATA']) {
    const val = envLookupWin32(env, key)
    if (val !== '') out[key] = val
  }
  for (const [key, value] of Object.entries(extra)) {
    if (typeof value === 'string') out[key] = value
  }
  return out
}

// Decodes wsl.exe stdout/stderr buffers across UTF-16LE BOM, un-BOM'd interleaved
// NUL UTF-16LE, UTF-8 BOM, and plain UTF-8, normalizing CRLF and stray NULs.
export function decodeWslOutput(buffer) {
  if (typeof buffer === 'string') {
    return buffer.replace(/^\uFEFF/u, '').replaceAll('\0', '').replace(/\r\n?/g, '\n')
  }
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) return ''
  let text
  if (buffer.length >= 2 && buffer[0] === 0xFF && buffer[1] === 0xFE) {
    text = buffer.subarray(2).toString('utf16le')
  } else if (buffer.length >= 2 && buffer[0] === 0xFE && buffer[1] === 0xFF) {
    const swapped = Buffer.from(buffer.subarray(2))
    swapped.swap16()
    text = swapped.toString('utf16le')
  } else if (buffer.length >= 3 && buffer[0] === 0xEF && buffer[1] === 0xBB && buffer[2] === 0xBF) {
    text = buffer.subarray(3).toString('utf8')
  } else {
    // Detect un-BOM'd UTF-16LE/BE: valid UTF-8 text from wsl.exe never contains
    // NUL bytes, whereas UTF-16LE carries NUL high bytes on ASCII characters
    // (including short pure non-ASCII outputs ending in `\r\n`).
    const sampleLen = Math.min(buffer.length, 256)
    let oddNuls = 0
    let evenNuls = 0
    for (let i = 0; i < sampleLen; i += 1) {
      if (buffer[i] === 0) {
        if ((i & 1) === 1) oddNuls += 1
        else evenNuls += 1
      }
    }
    const evenLength = buffer.length >= 2 && buffer.length % 2 === 0
    // A CJK name can contain more low-byte NULs than ASCII separators.
    const ending = evenLength && buffer.length >= 4 ? buffer.readUInt32LE(buffer.length - 4) : 0
    const looksUtf16Be = ending === 0x0a000d00 || (ending !== 0x000a000d && evenLength && evenNuls > 0 && evenNuls > oddNuls * 2)
    const looksUtf16Le = ending === 0x000a000d || (!looksUtf16Be && evenLength && oddNuls > 0 && oddNuls >= evenNuls)
    if (looksUtf16Be) {
      const swapped = Buffer.from(buffer)
      swapped.swap16()
      text = swapped.toString('utf16le')
    } else {
      text = looksUtf16Le ? buffer.toString('utf16le') : buffer.toString('utf8')
    }
  }
  return text.replace(/^\uFEFF/u, '').replaceAll('\0', '').replace(/\r\n?/g, '\n')
}

// Runs wsl.exe with raw Buffer capture, strict timeout, output cap, and abort support.
export function execWslBuffer(wslExe, args, {
  timeoutMs = WSL_LIST_TIMEOUT_MS,
  maxBytes = WSL_LIST_MAX_BYTES,
  env,
  cwd,
  stdinData,
  signal,
  spawnCommand = spawn,
} = {}) {
  if (!wslExe) {
    return Promise.resolve({ ok: false, timedOut: false, aborted: false, overflowed: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, error: new Error('wsl.exe is unavailable') })
  }
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, timedOut: false, aborted: true, overflowed: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, error: new Error('WSL command aborted') })
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ ok: false, timedOut: true, aborted: false, overflowed: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, error: new Error('WSL command timed out') })
  }
  return new Promise((resolve) => {
    let child
    try {
      child = spawnCommand(wslExe, args, {
        env: env ?? wslHostEnv(),
        cwd: cwd ?? safeWindowsCwd(),
        stdio: [stdinData !== undefined ? 'pipe' : 'ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      })
    } catch (error) {
      resolve({ ok: false, timedOut: false, aborted: false, overflowed: false, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), code: null, error })
      return
    }
    const stdoutChunks = []
    const stderrChunks = []
    let stdoutBytes = 0
    let stderrBytes = 0
    let settled = false
    let timedOut = false
    let aborted = false
    let overflowed = false
    let killing = false
    let timeoutTimer
    let postKillTimer

    const cleanup = () => {
      clearTimeout(timeoutTimer)
      clearTimeout(postKillTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = ({ code = null, sig = null, spawnError } = {}) => {
      if (settled) return
      settled = true
      cleanup()
      const stdout = Buffer.concat(stdoutChunks)
      const stderr = Buffer.concat(stderrChunks)
      const ok = spawnError === undefined && !timedOut && !aborted && !overflowed && code === 0 && sig === null
      const error = ok ? null : (spawnError ?? new Error(
        timedOut ? 'WSL command timed out'
          : aborted ? 'WSL command aborted'
            : overflowed ? 'WSL output limit exceeded'
              : `WSL command exited${sig !== null ? ` on ${sig}` : code !== null ? ` with code ${code}` : ''}`,
      ))
      resolve({ ok, timedOut, aborted, overflowed, stdout, stderr, code, signal: sig, error })
    }

    const killWinChild = () => {
      if (killing || settled) return
      killing = true
      clearTimeout(timeoutTimer)
      try { child.stdin?.destroy?.() } catch {}
      try {
        if (process.platform === 'win32' && Number.isSafeInteger(child.pid) && child.pid > 0) {
          const killer = spawnCommand('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
          killer?.once?.('error', () => { try { child.kill() } catch {} })
          killer?.unref?.()
        } else {
          child.kill('SIGKILL')
        }
      } catch {
        try { child.kill() } catch {}
      }
      postKillTimer = setTimeout(() => {
        try { child.stdout?.destroy?.() } catch {}
        try { child.stderr?.destroy?.() } catch {}
        finish({ code: child.exitCode, sig: child.signalCode ?? 'SIGKILL' })
      }, WSL_POST_KILL_MS)
      postKillTimer.unref?.()
    }

    const onAbort = () => {
      aborted = true
      killWinChild()
    }

    child.stdout?.on('data', (chunk) => {
      if (settled || killing) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stdoutBytes + buf.length > maxBytes) {
        overflowed = true
        killWinChild()
        return
      }
      stdoutBytes += buf.length
      stdoutChunks.push(buf)
    })
    child.stderr?.on('data', (chunk) => {
      if (settled || killing) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (stderrBytes + buf.length > maxBytes) {
        overflowed = true
        killWinChild()
        return
      }
      stderrBytes += buf.length
      stderrChunks.push(buf)
    })

    if (stdinData !== undefined && child.stdin) {
      child.stdin.on('error', () => {})
      try {
        child.stdin.end(stdinData)
      } catch {}
    }

    child.once('error', spawnError => finish({ spawnError }))
    child.once('close', (code, sig) => finish({ code, sig }))

    timeoutTimer = setTimeout(() => {
      timedOut = true
      killWinChild()
    }, timeoutMs)
    timeoutTimer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

export function parseWslRunningQuiet(raw) {
  const text = decodeWslOutput(raw)
  const names = []
  const seen = new Set()
  for (const rawLine of text.split('\n')) {
    const line = rawLine.trim()
    if (line === '') continue
    if (!isValidWslDistroName(line)) continue
    if (seen.has(line)) continue
    seen.add(line)
    names.push(line)
  }
  return names
}

// Cross-checks --list --verbose rows against exact running distribution names
// from --list --running --quiet, verifying the trailing WSL version column is 2.
// Works across localized headers and state strings without matching "Running".
export function parseRunningWsl2Distributions(verboseRaw, runningQuietRaw) {
  const runningNames = parseWslRunningQuiet(runningQuietRaw)
  if (runningNames.length === 0) return []
  const verboseText = decodeWslOutput(verboseRaw)
  const rows = verboseText.split('\n')
    .map(line => line.replace(/^\s*\*?\s*/u, '').replace(/\s+$/u, ''))
    .filter(Boolean)
  if (rows.length === 0) return []

  const results = []
  const seen = new Set()
  for (const name of runningNames) {
    if (isExcludedWslDistro(name)) continue
    const matches = []
    for (const row of rows) {
      if (!row.startsWith(name)) continue
      const tail = row.slice(name.length)
      const colMatch = /^(?:\s{2,}|\t+)\S+(?:\s+\S+)*?(?:\s{2,}|\t+)(\d+)$/u.exec(tail)
      if (colMatch !== null) {
        matches.push(Number(colMatch[1]))
        continue
      }
      const looseMatch = /^\s+\S+\s+(\d+)$/u.exec(tail)
      if (looseMatch !== null) {
        matches.push(Number(looseMatch[1]))
      }
    }
    if (matches.length !== 1) continue
    if (matches[0] !== 2) continue
    if (seen.has(name)) continue
    seen.add(name)
    results.push({ name, version: 2, running: true })
  }
  return results
}

export async function listRunningWsl2Distributions({
  platform = process.platform,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  timeoutMs = WSL_LIST_TIMEOUT_MS,
  maxBytes = WSL_LIST_MAX_BYTES,
  signal,
} = {}) {
  if (platform !== 'win32') return { ok: true, available: false, distributions: [] }
  const exe = wslExe ?? resolveWslExecutable({ platform, env })
  if (!exe) return { ok: true, available: false, distributions: [] }
  const hostEnv = wslHostEnv(env)
  const cwd = safeWindowsCwd(env)
  const [verboseRes, runningRes] = await Promise.all([
    execWsl(exe, ['--list', '--verbose'], { timeoutMs, maxBytes, env: hostEnv, cwd, signal }),
    execWsl(exe, ['--list', '--running', '--quiet'], { timeoutMs, maxBytes, env: hostEnv, cwd, signal }),
  ])
  if (signal?.aborted || verboseRes.aborted || runningRes.aborted) {
    return { ok: false, aborted: true, available: true, distributions: [] }
  }
  if (!verboseRes.ok || !runningRes.ok) {
    return { ok: false, available: true, distributions: [] }
  }
  const distributions = parseRunningWsl2Distributions(verboseRes.stdout, runningRes.stdout)
  return { ok: true, available: true, distributions }
}
