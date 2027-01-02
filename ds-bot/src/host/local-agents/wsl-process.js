// Native WSL2 execution wrapper, isolated setsid process-group lifecycle and
// cleanup, private 0700/0600 Linux temporary files, and WSL interop stdio MCP
// bridge configuration.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import {
  decodeWslOutput,
  execWslBuffer,
  listRunningWsl2Distributions,
  resolveWslExecutable,
  safeWindowsCwd,
  sameWslDistro,
  wslHostEnv,
  WSL_SCAN_MAX_BYTES,
} from './wsl-probe.js'
import { toGuestPath } from './wsl-paths.js'

const WSL_TERM_GRACE_DEFAULT_MS = 5_000
const WSL_CLEANUP_TIMEOUT_MS = 6_000
const WSL_TEMPFILE_TIMEOUT_MS = 4_000
const WSL_META_DIR_PATTERN = /^\/(?:(?!\.\.(?:\/|$)).)+\/dsb-wsl-[0-9a-f]{16,32}$/u
const isValidWslMetaDir = dir => typeof dir === 'string' && !dir.includes('\0') && WSL_META_DIR_PATTERN.test(dir)
export const WSL_TERMINATE_HOOK = Symbol.for('dsbot.localAgents.terminateChild')
export const WSL_WAIT_TEARDOWN_HOOK = Symbol.for('dsbot.localAgents.waitTeardown')
const SAFE_ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/
const BLOCKED_GUEST_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'WSLENV',
  'NODE_OPTIONS', 'LD_PRELOAD', 'LD_LIBRARY_PATH',
  'ACP_BACKEND', 'OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL',
  'CLAUDE_CODE_OAUTH_TOKEN', 'GEMINI_API_KEY', 'GOOGLE_API_KEY', 'XAI_API_KEY', 'ELECTRON_RUN_AS_NODE',
  'GROK_AUTH_PATH', 'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy',
])
const BLOCKED_GUEST_ENV_PREFIX = ['DS_BOT_', 'DSH_', 'ANTIGRAVITY_', 'AGY_', 'DEEPSEEK_', 'DYLD_', 'GIT_CONFIG_']

// WeakMap from spawned wsl.exe ChildProcess -> teardown metadata so
// discover.js#terminateChild() cleanly terminates the Linux process group.
const wslChildHandles = new WeakMap()

export function isWslManagedChild(child) {
  return child != null && wslChildHandles.has(child)
}

function isBlockedGuestEnvKey(key) {
  const upper = String(key ?? '').toUpperCase()
  return BLOCKED_GUEST_ENV.has(key)
    || BLOCKED_GUEST_ENV.has(upper)
    || BLOCKED_GUEST_ENV_PREFIX.some(prefix => upper.startsWith(prefix))
}

// Filters engine-level env overrides into safe Linux key=value assignments.
// Never forwards host secrets, Vault keys, proxies, or NODE_OPTIONS.
export function sanitizeWslGuestEnv(extraEnv = {}, { probe = false } = {}) {
  const pairs = []
  const seen = new Set()
  if (extraEnv && typeof extraEnv === 'object') {
    for (const [key, value] of Object.entries(extraEnv)) {
      if (typeof value !== 'string') continue
      if (!SAFE_ENV_KEY_RE.test(key) || isBlockedGuestEnvKey(key)) continue
      if (value.includes('\0')) continue
      if (seen.has(key)) continue
      seen.add(key)
      pairs.push(`${key}=${value}`)
    }
  }
  if (probe && !seen.has('MISE_OFFLINE')) {
    pairs.push('MISE_OFFLINE=1')
  }
  return pairs
}

// Resolves a user-private 0700 runtime directory inside WSL without touching stdout.
// Runs target command in a brand-new setsid session/process group, records
// (pgid, uid, starttime) into `<runDir>/meta`, preserves stdin/stdout/stderr
// verbatim, and cleans up `<runDir>` on exit.
export const WSL_LAUNCH_WRAPPER = `
set -u
run_id=$1
safe_path=$2
env_count=$3
shift 3
original_umask=$(umask)
umask 077

export PATH="$safe_path"
i=0
while [ "$i" -lt "$env_count" ]; do
  kv=$1
  shift
  k=\${kv%%=*}
  v=\${kv#*=}
  export "$k=$v"
  i=$((i + 1))
done

uid=$(id -u 2>/dev/null || printf '')
base_dir=""
if [ -n "\${HOME:-}" ] && [ -d "$HOME" ] && [ ! -L "$HOME" ]; then
  base_dir="$HOME/.cache/ds-bot-wsl"
else
  case "$uid" in
    ''|*[!0-9]*) printf 'ds-bot-wsl: unable to determine uid\\n' >&2; exit 126 ;;
  esac
  base_dir="/tmp/ds-bot-wsl-$uid"
fi
mkdir -p -m 700 "$base_dir" 2>/dev/null || { printf 'ds-bot-wsl: failed to create private runtime root\\n' >&2; exit 126; }
if [ ! -d "$base_dir" ] || [ -L "$base_dir" ] || [ ! -O "$base_dir" ]; then
  printf 'ds-bot-wsl: unsafe private runtime root\\n' >&2
  exit 126
fi
chmod 700 "$base_dir" 2>/dev/null || { printf 'ds-bot-wsl: failed to secure private runtime root\\n' >&2; exit 126; }
run_dir="$base_dir/$run_id"
mkdir -m 700 "$run_dir" 2>/dev/null || { printf 'ds-bot-wsl: failed to create private run dir\\n' >&2; exit 126; }
meta="$run_dir/meta"
# The private directory already protects metadata. Project files need the user's mask.
umask "$original_umask"

inner='
  meta=$1
  shift
  pid=$$
  uid=$(id -u 2>/dev/null || printf 0)
  read_st() {
    rs_raw=$(cat "/proc/$1/stat" 2>/dev/null) || return 0
    rs_rest=\${rs_raw##*) }
    set -- $rs_rest
    shift 19 2>/dev/null && printf "%s" "$1"
  }
  st=$(read_st "$pid")
  boot_id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || printf "")
  printf "%s\\n%s\\n%s\\n%s\\n" "$pid" "$uid" "$st" "$boot_id" > "$meta.tmp" && mv -f "$meta.tmp" "$meta" || exit 126
  exec "$@"
'

rc=127
if command -v setsid >/dev/null 2>&1 && setsid -w true 2>/dev/null; then
  setsid -w /bin/sh -c "$inner" _ "$meta" "$@"
  rc=$?
elif command -v python3 >/dev/null 2>&1; then
  python3 -c '
import os, subprocess, sys
meta = sys.argv[1]
cmd = sys.argv[2:]
def preexec():
  os.setsid()
  pid = os.getpid()
  uid = os.getuid()
  st = ""
  boot_id = ""
  try:
    raw = open(f"/proc/{pid}/stat", "r").read()
    rest = raw.rsplit(") ", 1)[1].split()
    st = rest[19]
  except Exception:
    pass
  try:
    boot_id = open("/proc/sys/kernel/random/boot_id", "r").read().strip()
  except Exception:
    pass
  with open(meta + ".tmp", "w") as f:
    f.write(f"{pid}\\n{uid}\\n{st}\\n{boot_id}\\n")
  os.replace(meta + ".tmp", meta)
try:
  p = subprocess.Popen(cmd, preexec_fn=preexec)
except OSError as exc:
  sys.stderr.write(f"ds-bot-wsl: {exc}\\n")
  sys.exit(126)
rc = p.wait()
sys.exit(rc if rc >= 0 else 128 - rc)
' "$meta" "$@"
  rc=$?
else
  printf 'ds-bot-wsl: setsid --wait (or python3) is required for process-group isolation\\n' >&2
  rc=127
fi
clean_run_dir=1
if [ -f "$meta" ] && [ ! -L "$meta" ]; then
  IFS= read -r w_pgid < "$meta" 2>/dev/null || w_pgid=""
  case "$w_pgid" in
    ''|*[!0-9]*) ;;
    *)
      if [ "$w_pgid" -gt 1 ] 2>/dev/null && kill -0 "-$w_pgid" 2>/dev/null; then
        clean_run_dir=0
      fi
      ;;
  esac
fi
if [ "$clean_run_dir" -eq 1 ]; then
  rm -rf -- "$run_dir" 2>/dev/null || true
fi
exit "$rc"
`.trim()

// Verified process-group termination script:
// - Reads (pgid, uid, starttime) from private `<runDir>/meta`.
// - Verifies pgid > 1, uid === current uid, and either leader /proc/<pgid>/stat
//   matches exact starttime OR surviving group members have pgrp === pgid,
//   matching uid, and starttime >= recorded starttime.
// - Never kills unrelated processes or relies on pkill/process names.
export const WSL_TERMINATE_SCRIPT = `
set -u
run_id=$1
signal_name=$2
remove_dir=$3
case "$signal_name" in
  TERM|KILL) ;;
  *) printf 'GONE\\n'; exit 0 ;;
esac
uid=$(id -u 2>/dev/null || printf '')
base_dir=""
if [ -n "\${HOME:-}" ] && [ -d "$HOME/.cache/ds-bot-wsl" ] && [ ! -L "$HOME/.cache/ds-bot-wsl" ] && [ -O "$HOME/.cache/ds-bot-wsl" ] && [ -d "$HOME/.cache/ds-bot-wsl/$run_id" ] && [ ! -L "$HOME/.cache/ds-bot-wsl/$run_id" ] && [ -O "$HOME/.cache/ds-bot-wsl/$run_id" ]; then
  base_dir="$HOME/.cache/ds-bot-wsl"
elif [ -n "$uid" ] && [ -d "/tmp/ds-bot-wsl-$uid" ] && [ ! -L "/tmp/ds-bot-wsl-$uid" ] && [ -O "/tmp/ds-bot-wsl-$uid" ] && [ -d "/tmp/ds-bot-wsl-$uid/$run_id" ] && [ ! -L "/tmp/ds-bot-wsl-$uid/$run_id" ] && [ -O "/tmp/ds-bot-wsl-$uid/$run_id" ]; then
  base_dir="/tmp/ds-bot-wsl-$uid"
else
  printf 'GONE\\n'
  exit 0
fi
run_dir="$base_dir/$run_id"
meta="$run_dir/meta"
if [ ! -f "$meta" ] || [ -L "$meta" ] || [ ! -O "$meta" ]; then
  [ "$remove_dir" = "1" ] && rm -rf -- "$run_dir" 2>/dev/null || true
  printf 'GONE\\n'
  exit 0
fi
{
  IFS= read -r pgid || pgid=""
  IFS= read -r rec_uid || rec_uid=""
  IFS= read -r rec_st || rec_st=""
  IFS= read -r rec_boot_id || rec_boot_id=""
} < "$meta"

case "$pgid" in
  ''|*[!0-9]*) [ "$remove_dir" = "1" ] && rm -rf -- "$run_dir" 2>/dev/null || true; printf 'GONE\\n'; exit 0 ;;
esac
cur_boot_id=$(cat /proc/sys/kernel/random/boot_id 2>/dev/null || printf '')
if [ "$pgid" -le 1 ] || [ "$rec_uid" != "$uid" ] || { [ -n "$rec_boot_id" ] && [ -n "$cur_boot_id" ] && [ "$rec_boot_id" != "$cur_boot_id" ]; }; then
  [ "$remove_dir" = "1" ] && rm -rf -- "$run_dir" 2>/dev/null || true
  printf 'GONE\\n'
  exit 0
fi

read_proc_fields() {
  rpf_raw=$(cat "/proc/$1/stat" 2>/dev/null) || return 1
  rpf_rest=\${rpf_raw##*) }
  set -- $rpf_rest
  # After ") ", $3 is pgrp (field 5) and shift 19 lands on starttime (field 22).
  rpf_pgrp=$3
  shift 19 2>/dev/null || return 1
  printf '%s %s' "$rpf_pgrp" "$1"
}

read_proc_uid() {
  awk '/^Uid:/ {print $2; exit}' "/proc/$1/status" 2>/dev/null
}

verified=0
if [ -r "/proc/$pgid/stat" ]; then
  fields=$(read_proc_fields "$pgid" 2>/dev/null || true)
  l_st=\${fields#* }
  l_uid=$(read_proc_uid "$pgid")
  if [ "$l_uid" = "$uid" ] && { [ -z "$rec_st" ] || [ "$l_st" = "$rec_st" ]; }; then
    verified=1
  fi
fi

if [ "$verified" -eq 0 ]; then
  # Leader may have exited while grandchildren remain in the same PGID.
  for p in /proc/[0-9]*; do
    pid=\${p#/proc/}
    [ -r "$p/stat" ] || continue
    fields=$(read_proc_fields "$pid" 2>/dev/null || true)
    [ -z "$fields" ] && continue
    pgrp=\${fields%% *}
    pst=\${fields#* }
    [ "$pgrp" = "$pgid" ] || continue
    puid=$(read_proc_uid "$pid")
    [ "$puid" = "$uid" ] || continue
    if [ -z "$rec_st" ] || [ "$pst" -ge "$rec_st" ] 2>/dev/null; then
      verified=1
      break
    fi
  done
fi

if [ "$verified" -eq 1 ]; then
  kill "-$signal_name" "-$pgid" 2>/dev/null || true
  printf 'SIGNALED\\n'
else
  printf 'GONE\\n'
fi

if [ "$remove_dir" = "1" ]; then
  rm -rf -- "$run_dir" 2>/dev/null || true
fi
`.trim()

function killWinLauncher(child, spawnCommand = spawn) {
  if (!child || child.exitCode != null || child.signalCode != null) return
  const pid = child.pid
  if (process.platform === 'win32' && Number.isSafeInteger(pid) && pid > 0) {
    try {
      const killer = spawnCommand('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true })
      killer?.once?.('error', () => { try { child.kill() } catch {} })
      killer?.unref?.()
      return
    } catch {}
  }
  try { child.kill('SIGKILL') } catch {}
}

async function checkWslDistroRunning(distribution, {
  isDistroRunning,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
} = {}) {
  if (typeof isDistroRunning === 'function') {
    return Boolean(await isDistroRunning(distribution).catch(() => false))
  }
  // Preserve test-injection seam: when a caller provides a custom mock execWsl
  // without an explicit isDistroRunning hook, do not invoke the real host wsl.exe.
  if (execWsl !== execWslBuffer) return true
  if (process.platform !== 'win32') return false
  const listed = await listRunningWsl2Distributions({ platform: process.platform, env, wslExe, execWsl }).catch(() => ({ ok: false, distributions: [] }))
  return Boolean(listed?.ok && listed.distributions.some(d => sameWslDistro(d.name, distribution)))
}

// Terminates a WSL-hosted agent's Linux process group cleanly:
// 1. Close stdin so cooperative CLIs exit cleanly.
// 2. Verify the target distro is still running (never wake a stopped/terminated distro).
// 3. Send verified SIGTERM to the isolated PGID.
// 4. After grace period, escalate to verified SIGKILL + cleanup + Windows launcher kill.
export function terminateWslChild(child, { forceKillAfterMs = WSL_TERM_GRACE_DEFAULT_MS, isDistroRunning } = {}) {
  const handle = wslChildHandles.get(child)
  if (!handle) return false
  if (handle.terminating) return true
  handle.terminating = true
  try {
    if (child.stdin && !child.stdin.destroyed && !child.stdin.writableEnded) child.stdin.end()
  } catch {}
  const { distribution, runId, wslExe, env, execWsl, spawnCommand } = handle
  const runningCheck = isDistroRunning ?? handle.isDistroRunning
  const graceMs = Math.max(0, forceKillAfterMs)
  const hostEnv = wslHostEnv(env)
  const cwd = safeWindowsCwd(env)

  const sendSignal = async (sigName, removeDir) => {
    const running = await checkWslDistroRunning(distribution, {
      isDistroRunning: runningCheck,
      env,
      wslExe,
      execWsl,
    })
    if (!running) {
      return { ok: false, skippedStopped: true, stdout: Buffer.from('GONE\n') }
    }
    return execWsl(
      wslExe,
      ['-d', distribution, '--exec', '/bin/sh', '-c', WSL_TERMINATE_SCRIPT, '--', runId, sigName, removeDir ? '1' : '0'],
      { timeoutMs: WSL_CLEANUP_TIMEOUT_MS, maxBytes: 8 * 1024, env: hostEnv, cwd },
    ).catch(() => ({ ok: false, stdout: Buffer.alloc(0) }))
  }

  const runTeardown = async () => {
    const termRes = await sendSignal('TERM', false)
    if (termRes.skippedStopped) {
      killWinLauncher(child, spawnCommand)
      return
    }
    const termOut = decodeWslOutput(termRes.stdout).trim()
    if (termOut === 'GONE' && (child.exitCode != null || child.signalCode != null)) {
      await sendSignal('KILL', true)
      return
    }
    if (graceMs > 0) {
      await new Promise((resolve) => {
        let done = false
        let timer
        const finish = () => {
          if (done) return
          done = true
          clearTimeout(timer)
          child.off?.('exit', finish)
          child.off?.('close', finish)
          resolve()
        }
        child.once?.('exit', finish)
        child.once?.('close', finish)
        timer = setTimeout(finish, graceMs)
        timer.unref?.()
        if (child.exitCode != null || child.signalCode != null) finish()
      })
    }
    // Always re-verify and SIGKILL any surviving grandchildren (e.g. SIGTERM-ignoring
    // descendants even after leader exited) and remove the private runDir.
    await sendSignal('KILL', true)
    killWinLauncher(child, spawnCommand)
  }

  handle.teardownPromise = runTeardown().catch(() => {
    killWinLauncher(child, spawnCommand)
  })
  return true
}

export function waitForWslTeardown(child) {
  return wslChildHandles.get(child)?.teardownPromise
}

export function spawnWslAgent({
  distribution,
  executable,
  args = [],
  guestCwd,
  safePath = '/usr/local/bin:/usr/bin:/bin',
  guestEnv = {},
  probe = false,
  stdio = ['pipe', 'pipe', 'pipe'],
  env = process.env,
  wslExe,
  spawnCommand = spawn,
  execWsl = execWslBuffer,
  isDistroRunning,
} = {}) {
  const exe = wslExe ?? resolveWslExecutable({ env })
  if (!exe) throw Object.assign(new Error('wsl.exe is unavailable'), { code: 'NO_ADAPTER' })
  if (typeof executable !== 'string' || !executable.startsWith('/')) {
    throw Object.assign(new Error(`Invalid WSL executable path: ${executable}`), { code: 'NO_ADAPTER' })
  }
  const runId = `dsb-wsl-${randomBytes(12).toString('hex')}`
  const sanitizedEnv = sanitizeWslGuestEnv(guestEnv, { probe })
  const wslArgs = ['-d', distribution]
  if (typeof guestCwd === 'string' && guestCwd.startsWith('/')) {
    wslArgs.push('--cd', guestCwd)
  }
  wslArgs.push(
    '--exec',
    '/bin/sh',
    '-c',
    WSL_LAUNCH_WRAPPER,
    '--',
    runId,
    safePath || '/usr/local/bin:/usr/bin:/bin',
    String(sanitizedEnv.length),
    ...sanitizedEnv,
    executable,
    ...args,
  )
  const child = spawnCommand(exe, wslArgs, {
    env: wslHostEnv(env),
    cwd: safeWindowsCwd(env),
    stdio,
    shell: false,
    windowsHide: true,
  })
  wslChildHandles.set(child, {
    distribution,
    runId,
    wslExe: exe,
    env,
    execWsl,
    spawnCommand,
    isDistroRunning,
    terminating: false,
    teardownPromise: undefined,
  })
  child[WSL_TERMINATE_HOOK] = opts => terminateWslChild(child, opts)
  child[WSL_WAIT_TEARDOWN_HOOK] = () => waitForWslTeardown(child)
  return child
}

// Short-lived probe command inside WSL with setsid process-group teardown on
// timeout, abort, or output overflow.
export function runWslProbe({
  distribution,
  executable,
  args = [],
  guestCwd,
  safePath = '/usr/local/bin:/usr/bin:/bin',
  guestEnv = {},
  timeoutMs = 10_000,
  forceKillAfterMs = 1_000,
  maxOutputBytes = WSL_SCAN_MAX_BYTES,
  signal,
  env = process.env,
  wslExe,
  spawnCommand = spawn,
  execWsl = execWslBuffer,
  isDistroRunning,
} = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ ok: false, timedOut: false, aborted: true, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error: new Error('probe aborted') })
  }
  if (timeoutMs <= 0) {
    return Promise.resolve({ ok: false, timedOut: true, aborted: false, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error: new Error('probe timed out') })
  }
  return new Promise((resolve) => {
    let child
    try {
      child = spawnWslAgent({
        distribution,
        executable,
        args,
        guestCwd,
        safePath,
        guestEnv,
        probe: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env,
        wslExe,
        spawnCommand,
        execWsl,
        isDistroRunning,
      })
    } catch (error) {
      resolve({ ok: false, timedOut: false, aborted: false, overflowed: false, stdout: '', stderr: '', code: null, signal: null, error })
      return
    }
    let settled = false
    let timedOut = false
    let aborted = false
    let overflowed = false
    let killing = false
    const outChunks = []
    const errChunks = []
    let outBytes = 0
    let errBytes = 0
    let timer
    let fallbackTimer

    const cleanup = () => {
      clearTimeout(timer)
      clearTimeout(fallbackTimer)
      signal?.removeEventListener('abort', onAbort)
    }

    const finish = ({ code = null, sig = null, spawnError } = {}) => {
      if (settled) return
      settled = true
      cleanup()
      const stdout = Buffer.concat(outChunks).toString('utf8')
      const stderr = Buffer.concat(errChunks).toString('utf8')
      const ok = spawnError === undefined && !timedOut && !aborted && !overflowed && code === 0 && sig === null
      const error = ok ? null : (spawnError ?? new Error(
        timedOut ? 'probe timed out'
          : aborted ? 'probe aborted'
            : overflowed ? 'probe output limit exceeded'
              : `probe exited${sig !== null ? ` on ${sig}` : code !== null ? ` with code ${code}` : ''}`,
      ))
      const done = { ok, timedOut, aborted, overflowed, stdout, stderr, code, signal: sig, error }
      const teardown = killing ? waitForWslTeardown(child) : undefined
      if (teardown !== undefined) {
        void Promise.resolve(teardown).catch(() => {}).finally(() => resolve(done))
      } else {
        resolve(done)
      }
    }

    const beginKill = () => {
      if (killing || settled) return
      killing = true
      clearTimeout(timer)
      terminateWslChild(child, { forceKillAfterMs })
      fallbackTimer = setTimeout(() => {
        try { child.stdout?.destroy?.() } catch {}
        try { child.stderr?.destroy?.() } catch {}
        finish({ code: child.exitCode, sig: child.signalCode ?? 'SIGKILL' })
      }, Math.max(500, forceKillAfterMs + 1_000))
      fallbackTimer.unref?.()
    }

    const onAbort = () => {
      aborted = true
      beginKill()
    }

    child.stdout?.on('data', (chunk) => {
      if (settled || killing) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (outBytes + buf.length > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      outBytes += buf.length
      outChunks.push(buf)
    })
    child.stderr?.on('data', (chunk) => {
      if (settled || killing) return
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      if (errBytes + buf.length > maxOutputBytes) {
        overflowed = true
        beginKill()
        return
      }
      errBytes += buf.length
      errChunks.push(buf)
    })
    child.once('error', spawnError => finish({ spawnError }))
    child.once('close', (code, sig) => finish({ code, sig }))

    timer = setTimeout(() => {
      timedOut = true
      beginKill()
    }, timeoutMs)
    timer.unref?.()
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

// Writes a sensitive temporary file (Claude system prompt or stdio MCP config)
// into a Linux user-private 0700 directory with 0600 permissions, delivering
// content strictly via stdin (never argv or command line).
const WSL_WRITE_PRIVATE_FILE_SCRIPT = `
set -u
prefix=$1
filename=$2
umask 077
uid=$(id -u 2>/dev/null || printf '')
if [ -n "\${HOME:-}" ] && [ -d "$HOME" ] && [ ! -L "$HOME" ]; then
  base_dir="$HOME/.cache/ds-bot-wsl"
else
  case "$uid" in
    ''|*[!0-9]*) exit 1 ;;
  esac
  base_dir="/tmp/ds-bot-wsl-$uid"
fi
mkdir -p -m 700 "$base_dir" 2>/dev/null || exit 1
if [ ! -d "$base_dir" ] || [ -L "$base_dir" ] || [ ! -O "$base_dir" ]; then
  exit 1
fi
chmod 700 "$base_dir" 2>/dev/null || exit 1
dir="$base_dir/$prefix"
mkdir -m 700 "$dir" 2>/dev/null || exit 1
file="$dir/$filename"
cat > "$file" || { rm -rf -- "$dir" 2>/dev/null || true; exit 1; }
chmod 600 "$file" 2>/dev/null || { rm -rf -- "$dir" 2>/dev/null || true; exit 1; }
printf '%s\\0%s\\0' "$dir" "$file"
`.trim()

const MAX_PENDING_PRIVATE_DIRS_PER_DISTRO = 64
const pendingPrivateDirs = new Map()

function queuePendingPrivateDir(distribution, dir) {
  const key = String(distribution ?? '').toLowerCase()
  if (!key) return
  let set = pendingPrivateDirs.get(key)
  if (!set) {
    set = new Set()
    pendingPrivateDirs.set(key, set)
  }
  set.add(dir)
  while (set.size > MAX_PENDING_PRIVATE_DIRS_PER_DISTRO) {
    set.delete(set.values().next().value)
  }
}

async function drainPendingPrivateDirs(distribution, { exe, env, execWsl, excludeDir } = {}) {
  const key = String(distribution ?? '').toLowerCase()
  const set = pendingPrivateDirs.get(key)
  if (!set || set.size === 0) return
  const targets = [...set].filter(d => d !== excludeDir && isValidWslMetaDir(d))
  if (targets.length === 0) return
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', '/bin/sh', '-c', 'for d in "$@"; do [ -d "$d" ] && [ ! -L "$d" ] && rm -rf -- "$d"; done', '--', ...targets],
    { timeoutMs: WSL_TEMPFILE_TIMEOUT_MS, maxBytes: 4 * 1024, env: wslHostEnv(env), cwd: safeWindowsCwd(env) },
  ).catch(() => ({ ok: false }))
  if (res?.ok) {
    for (const d of targets) set.delete(d)
    if (set.size === 0) pendingPrivateDirs.delete(key)
  }
}

export async function writeWslPrivateFile(distribution, {
  filename,
  content,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  signal,
} = {}) {
  const exe = wslExe ?? resolveWslExecutable({ env })
  if (!exe) throw new Error('wsl.exe is unavailable')
  if (typeof filename !== 'string' || !/^[A-Za-z0-9._-]{1,64}$/.test(filename)) {
    throw new Error(`Invalid WSL private filename: ${filename}`)
  }
  const prefix = `dsb-wsl-${randomBytes(12).toString('hex')}`
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', '/bin/sh', '-c', WSL_WRITE_PRIVATE_FILE_SCRIPT, '--', prefix, filename],
    {
      timeoutMs: WSL_TEMPFILE_TIMEOUT_MS,
      maxBytes: 16 * 1024,
      env: wslHostEnv(env),
      cwd: safeWindowsCwd(env),
      stdinData: Buffer.from(String(content ?? ''), 'utf8'),
      signal,
    },
  )
  if (!res.ok) {
    throw new Error(`Could not create private temporary file in WSL distribution "${distribution}"`)
  }
  const [dir = '', file = ''] = res.stdout.toString('utf8').split('\0')
  if (!dir.startsWith('/') || !file.startsWith(`${dir}/`)) {
    throw new Error(`Invalid private temporary file path returned by WSL distribution "${distribution}"`)
  }
  void drainPendingPrivateDirs(distribution, { exe, env, execWsl, excludeDir: dir })
  return { dir, file }
}

export async function removeWslPrivateDir(distribution, dir, {
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  isDistroRunning,
} = {}) {
  if (!isValidWslMetaDir(dir)) return
  const exe = wslExe ?? resolveWslExecutable({ env })
  if (!exe) {
    queuePendingPrivateDir(distribution, dir)
    return
  }
  const running = await checkWslDistroRunning(distribution, { isDistroRunning, env, wslExe: exe, execWsl })
  if (!running) {
    queuePendingPrivateDir(distribution, dir)
    return
  }
  const key = String(distribution ?? '').toLowerCase()
  const queued = pendingPrivateDirs.get(key)
  const targets = [dir, ...[...(queued ?? [])].filter(d => d !== dir && isValidWslMetaDir(d))]
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', '/bin/sh', '-c', 'for d in "$@"; do [ -d "$d" ] && [ ! -L "$d" ] && rm -rf -- "$d"; done', '--', ...targets],
    { timeoutMs: WSL_TEMPFILE_TIMEOUT_MS, maxBytes: 4 * 1024, env: wslHostEnv(env), cwd: safeWindowsCwd(env) },
  ).catch(() => ({ ok: false }))
  if (res?.ok) {
    if (queued) {
      for (const d of targets) queued.delete(d)
      if (queued.size === 0) pendingPrivateDirs.delete(key)
    }
  } else {
    queuePendingPrivateDir(distribution, dir)
  }
}

export const WSL_MCP_WSLENV = 'DSBOT_MCP_URL/w:DSBOT_MCP_TOKEN/w:ELECTRON_RUN_AS_NODE/w:NO_PROXY/w:no_proxy/w'
const WSL_MCP_NO_PROXY = '127.0.0.1,localhost,::1,[::1]'

// Builds the WSL interop stdio MCP server descriptor shared by Claude, Codex, and ACP:
// Linux CLI -> WSL interop -> Windows Node/Electron (`wslpath -u(process.execPath)`)
//           -> Windows path `stdioBridgePath()` -> Windows 127.0.0.1 LoopbackMcp.
// Works identically under NAT and mirrored WSL2 networking without opening any port.
export async function buildWslMcpStdioDescriptor(distribution, mcp, {
  extraArgs = [],
  execPath = process.execPath,
  bridgePath,
  mapToGuest = toGuestPath,
  signal,
} = {}) {
  if (!mcp) return undefined
  if (!bridgePath) throw new Error('MCP stdio bridge path is unavailable')
  let guestExecPath
  try {
    guestExecPath = await mapToGuest(execPath, distribution, { signal })
  } catch (error) {
    throw Object.assign(
      new Error(`WSL interop MCP bridge could not map host runtime into "${distribution}": ${error?.message ?? error}`),
      { code: 'LOCAL_AGENT_ERROR' },
    )
  }
  const env = {
    ELECTRON_RUN_AS_NODE: '1',
    DSBOT_MCP_URL: mcp.url,
    DSBOT_MCP_TOKEN: mcp.token,
    NO_PROXY: WSL_MCP_NO_PROXY,
    no_proxy: WSL_MCP_NO_PROXY,
    WSLENV: WSL_MCP_WSLENV,
  }
  return {
    command: guestExecPath,
    args: [bridgePath, ...extraArgs],
    env,
    envArray: Object.entries(env).map(([name, value]) => ({ name, value })),
  }
}
