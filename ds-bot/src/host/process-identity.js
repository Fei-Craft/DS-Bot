import { execFileSync } from 'node:child_process'
import { readFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { win32 } from 'node:path'

export function pidAlive(pid) {
  // POSIX treats 0 (current process group) and negative pids (process groups / all
  // signalable processes) as special targets where kill(pid, 0) always succeeds.
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    // EPERM: the process exists but belongs to someone else.
    return error?.code === 'EPERM'
  }
}

// The 22nd field of /proc/<pid>/stat, the process start time in clock ticks since boot:
// stable for the life of one process and different for any later process that reuses the
// pid. The command in parentheses may itself contain spaces and closing parentheses, so
// the fields after it count from the LAST ')'. Field 3 (fields[0]) is the kernel run
// state: an unreaped zombie ('Z') or dead ('X'/'x') process still succeeds kill(pid, 0)
// and keeps its original starttime, so it returns null (confirmed exited) rather than
// the start time or undefined.
export function procStatStart(stat, pid) {
  if (typeof stat !== 'string' || !stat.startsWith(`${pid} (`)) return undefined
  const close = stat.lastIndexOf(')')
  if (close === -1) return undefined
  const fields = stat.slice(close + 1).trim().split(/\s+/)
  const state = fields[0]
  const start = fields[19]
  if (start === undefined || !/^\d+$/.test(start)) return undefined
  if (state === 'Z' || state === 'X' || state === 'x') return null
  return start
}

// `ps -o state=,lstart=` prints one line: the BSD run-state flags followed by the
// process start time. A dead or foreign pid makes ps print nothing and exit nonzero; an
// unreaped zombie still succeeds kill(pid, 0) and prints its original start time under a
// state starting with 'Z', which returns null (confirmed exited) so takeover is not
// blocked until the parent reaps it.
export function psLstart(output) {
  if (typeof output !== 'string') return undefined
  const trimmed = output.trim()
  if (trimmed === '') return undefined
  const match = /^(\S+)\s+(.+)$/.exec(trimmed)
  if (match === null) return undefined
  const [, state, start] = match
  if (state[0] === 'Z') return null
  return start
}

const SYNCHRONIZE = 0x00100000
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
const WIN32_ERROR_ACCESS_DENIED = 5
const WIN32_ERROR_INVALID_PARAMETER = 87
const WAIT_OBJECT_0 = 0
const WAIT_TIMEOUT = 0x00000102
const STILL_ACTIVE = 259
export const WIN_NATIVE_UNAVAILABLE = Symbol('win-native-unavailable')

const fileTimeToBigInt = pair => (BigInt(pair[1] >>> 0) << 32n) | BigInt(pair[0] >>> 0)

// Direct Win32 kernel32.dll probe via koffi: reads the same 100ns UTC FILETIME
// creation timestamp as `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()` in
// sub-millisecond time without cold-starting PowerShell's CLR (#2857).
// Liveness is checked via WaitForSingleObject(handle, 0) (or GetExitCodeProcess when
// SYNCHRONIZE is denied) — never via GetProcessTimes' lpExitTime, which Microsoft's
// Win32 contract leaves undefined for live processes.
export function createWinProcessTimeProbe(koffi) {
  const kernel32 = koffi.load('kernel32.dll')
  const openProcess = kernel32.func('void * __stdcall OpenProcess(uint32 dwDesiredAccess, int32 bInheritHandle, uint32 dwProcessId)')
  const waitForSingleObject = kernel32.func('uint32 __stdcall WaitForSingleObject(void * hHandle, uint32 dwMilliseconds)')
  const getExitCodeProcess = kernel32.func('int32 __stdcall GetExitCodeProcess(void * hProcess, _Out_ uint32 * lpExitCode)')
  const getProcessTimes = kernel32.func('int32 __stdcall GetProcessTimes(void * hProcess, _Out_ uint32 * lpCreationTime, _Out_ uint32 * lpExitTime, _Out_ uint32 * lpKernelTime, _Out_ uint32 * lpUserTime)')
  const closeHandle = kernel32.func('int32 __stdcall CloseHandle(void * hObject)')
  const getLastError = kernel32.func('uint32 __stdcall GetLastError()')
  return (pid) => {
    let canWait = true
    let handle = openProcess(SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
    if (!handle) {
      const err = getLastError()
      if (err === WIN32_ERROR_INVALID_PARAMETER) return null
      if (err !== WIN32_ERROR_ACCESS_DENIED) return undefined
      canWait = false
      handle = openProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
      if (!handle) {
        const retryErr = getLastError()
        if (retryErr === WIN32_ERROR_INVALID_PARAMETER || retryErr === WIN32_ERROR_ACCESS_DENIED) return null
        return undefined
      }
    }
    try {
      if (canWait) {
        const wait = waitForSingleObject(handle, 0)
        if (wait === WAIT_OBJECT_0) return null
        if (wait !== WAIT_TIMEOUT) return undefined
      } else {
        const exitCode = new Uint32Array(1)
        if (!getExitCodeProcess(handle, exitCode)) {
          return getLastError() === WIN32_ERROR_ACCESS_DENIED ? null : undefined
        }
        if (exitCode[0] !== STILL_ACTIVE) return null
      }
      const creation = new Uint32Array(2)
      const exit = new Uint32Array(2)
      const kernel = new Uint32Array(2)
      const user = new Uint32Array(2)
      if (!getProcessTimes(handle, creation, exit, kernel, user)) {
        return getLastError() === WIN32_ERROR_ACCESS_DENIED ? null : undefined
      }
      const created = fileTimeToBigInt(creation)
      return created > 0n ? created.toString() : undefined
    } finally {
      closeHandle(handle)
    }
  }
}

let winNativeProbe
function nativeWinFileTime(pid) {
  if (process.platform !== 'win32') return WIN_NATIVE_UNAVAILABLE
  if (winNativeProbe === undefined) {
    try {
      winNativeProbe = createWinProcessTimeProbe(createRequire(import.meta.url)('koffi'))
    } catch {
      winNativeProbe = null
    }
  }
  if (winNativeProbe === null) return WIN_NATIVE_UNAVAILABLE
  try {
    return winNativeProbe(pid)
  } catch {
    return WIN_NATIVE_UNAVAILABLE
  }
}

// `(Get-Process -Id <pid>).StartTime.ToFileTimeUtc()` is the kernel start time in 100ns
// ticks since 1601 UTC: timezone- and locale-free, stable for the life of one process.
// Used only as a fallback when the native Win32 probe (koffi/kernel32) is unavailable.
// Checking HasExited and ObjectNotFound catches exited processes (even while an open
// handle keeps the pid alive); Win32 Access Denied (code 5) catches pid reuse by a
// higher-privilege or SYSTEM service (e.g. svchost.exe) so it never deadlocks the lock,
// while timeouts or missing shells still return undefined (fail-closed). The absolute
// powershell.exe under SystemRoot goes first, a bare one is the fallback for a machine
// whose SystemRoot a minimal image or sandbox does not carry — and only a missing shell
// (ENOENT) earns that fallback: a probe the shell answered, a timeout (ETIMEDOUT, a
// killed probe) or any other failure means the identity cannot be known, never that the
// process exited, so it stays undefined and the bare shell is not pointlessly retried.
const POWERSHELL_PROBE_MS = 20_000
function powershellFileTime(pid, execFile = execFileSync) {
  const command = `try { $p = Get-Process -Id ${pid} -ErrorAction Stop; if ($p.HasExited) { 'EXITED' } else { $p.StartTime.ToFileTimeUtc() } } catch { $e = $_.Exception; while ($null -ne $e -and $null -ne $e.InnerException) { $e = $e.InnerException }; if ($_.CategoryInfo.Category -eq 'ObjectNotFound') { 'EXITED' } elseif (($e -is [System.ComponentModel.Win32Exception] -and $e.NativeErrorCode -eq 5) -or $e -is [System.UnauthorizedAccessException]) { 'DENIED' } else { throw } }`
  const options = { encoding: 'utf8', timeout: POWERSHELL_PROBE_MS, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }
  const shell = process.env.SystemRoot
    ? win32.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
    : 'powershell.exe'
  const candidates = shell === 'powershell.exe' ? [shell] : [shell, 'powershell.exe']
  for (const candidate of candidates) {
    try {
      const trimmed = execFile(candidate, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', command], options).trim()
      if (trimmed === 'EXITED' || trimmed === 'DENIED') return null
      return /^\d+$/.test(trimmed) ? trimmed : undefined
    } catch (error) {
      if (error?.code !== 'ENOENT' || candidate === 'powershell.exe') return undefined
    }
  }
  return undefined
}

// The kernel identity of `pid` on this machine: a non-empty string for a live process,
// null when the kernel confirms the process has exited (an unreaped zombie, a missing
// `/proc/<pid>/stat` while `/proc/self/stat` is readable on Linux/Android, or a foreign
// higher-privilege service on Windows), or undefined where identity cannot be checked
// (an unsupported platform, a timed-out probe, restricted `/proc/<pid>/stat` permissions
// such as EACCES/EPERM, or no /proc). Linux normally reads one pure-memory file;
// macOS forks ps once per claim and per rare stale-lock probe — never on a fresh
// heartbeat path; Windows reads kernel32 GetProcessTimes directly via koffi when
// available and falls back to PowerShell otherwise. The pid must be a positive integer:
// it ends up in a file path and a shell command line. The `execFile` and `winNative`
// seams exist for tests; callers pass nothing.
export function processStartDefault(platform, pid, { execFile, winNative } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fffffff) return undefined
  try {
    if (platform === 'linux' || platform === 'android') {
      let stat
      try {
        stat = readFileSync(`/proc/${pid}/stat`, 'utf8')
      } catch (error) {
        // Permission denials (EACCES/EPERM, e.g. Linux hidepid=1 or LSM) mean the process
        // may still be alive under another UID/context, so stay conservative (undefined).
        // Only a missing procfs entry (ENOENT/ESRCH) while /proc/self/stat is readable
        // confirms the PID is absent (such as proot/Termux stale-PID false positives).
        if (error?.code !== 'ENOENT' && error?.code !== 'ESRCH') return undefined
        readFileSync('/proc/self/stat', 'utf8')
        return null
      }
      return procStatStart(stat, pid)
    }
    if (platform === 'darwin') {
      const output = (execFile ?? execFileSync)('ps', ['-o', 'state=,lstart=', '-p', String(pid)], {
        // ps itself starts in milliseconds, but on a runner crawling under load even that
        // can stall past a heartbeat-sized timeout — and this fork never runs hot.
        encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'],
        // LC_ALL pins the date format, but not the timezone: a machine that changes its
        // timezone (or lives through a DST jump) would print a different string for the
        // very same process, and the probe would misread a live holder as a reused pid.
        env: { ...process.env, LC_ALL: 'C', TZ: 'UTC0' },
      })
      return psLstart(output)
    }
    if (platform === 'win32') {
      if (winNative !== undefined || execFile === undefined) {
        const native = (winNative ?? nativeWinFileTime)(pid)
        if (native !== WIN_NATIVE_UNAVAILABLE) return typeof native === 'string' ? `win:${native}` : native
      }
      const start = powershellFileTime(pid, execFile ?? execFileSync)
      return typeof start === 'string' ? `win:${start}` : start
    }
  } catch {}
  return undefined
}
