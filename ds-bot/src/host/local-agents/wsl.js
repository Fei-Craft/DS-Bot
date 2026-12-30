// WSL2 distribution discovery, single-shot native Linux CLI scanning, bounded
// caching, and version/sign-in probing for Windows hosts.
// Strict no-op on non-Windows platforms.
import { isValidWslDistroName, encodeWslRoute, formatWslEngineName } from '../../shared/wsl-route.js'
import { ENGINES, signedInFor, signInFor } from './engines.js'
import { classifySignIn, PROBE_FORCE_KILL_AFTER_MS } from './discover.js'
import {
  WSL_LIST_TIMEOUT_MS,
  WSL_LIST_MAX_BYTES,
  WSL_SCAN_TIMEOUT_MS,
  WSL_SCAN_MAX_BYTES,
  isExcludedWslDistro,
  sameWslDistro,
  safeWindowsCwd,
  resolveWslExecutable,
  wslHostEnv,
  decodeWslOutput,
  execWslBuffer,
  parseWslRunningQuiet,
  parseRunningWsl2Distributions,
  listRunningWsl2Distributions,
} from './wsl-probe.js'

export {
  WSL_LIST_TIMEOUT_MS,
  WSL_LIST_MAX_BYTES,
  WSL_SCAN_TIMEOUT_MS,
  WSL_SCAN_MAX_BYTES,
  isExcludedWslDistro,
  sameWslDistro,
  safeWindowsCwd,
  resolveWslExecutable,
  wslHostEnv,
  decodeWslOutput,
  execWslBuffer,
  parseWslRunningQuiet,
  parseRunningWsl2Distributions,
  listRunningWsl2Distributions,
}

export const WSL_SCAN_CONCURRENCY = 2
export const WSL_CACHE_TTL_MS = 30_000
export const WSL_FAILURE_CACHE_TTL_MS = 5_000

const WINDOWS_CANDIDATE_EXT_RE = /\.(?:exe|cmd|bat|com|ps1)$/iu
const WINDOWS_REALPATH_EXT_RE = /\.(?:cmd|bat|com|ps1)$/iu
const WINDOWS_MOUNT_PATH_RE = /^\/mnt\/[a-z](?:\/|$)/i
const SAFE_COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/

function hasControlChars(text) {
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i)
    if (code <= 0x1F || code === 0x7F) return true
  }
  return false
}

// Collects all deduplicated command aliases from ENGINES in priority order.
export function allBuiltinEngineCommands(engines = ENGINES) {
  const seen = new Set()
  const commands = []
  for (const spec of Object.values(engines)) {
    const list = Array.isArray(spec?.commands) && spec.commands.length > 0 ? spec.commands : [spec?.command]
    for (const cmd of list) {
      if (typeof cmd !== 'string' || !SAFE_COMMAND_RE.test(cmd) || seen.has(cmd)) continue
      seen.add(cmd)
      commands.push(cmd)
    }
  }
  return commands
}

// Fixed read-only POSIX /bin/sh batch scanner run once per running WSL2 distro.
// - Never sources rc/profile files, aliases, shell functions, or project scripts.
// - Never executes discovered CLIs.
// - Builds a deterministic sanitized native Linux PATH covering nvm/fnm/volta/
//   cargo/bun/pnpm/npm-global/opencode/grok/devin/local/bin and system dirs.
// - Filters out Windows interop mounts (/mnt/<drive> and 9p/drvfs mounts from
//   /proc/mounts), symlinks into Windows mounts, PE executables ("MZ"), Windows
//   extensions, and shebang scripts pointing to Windows interpreters.
// - Continues scanning remaining PATH entries if an earlier match is Windows.
// - Outputs NUL-framed records: H<home>\0U<uid>\0P<safePath>\0F<cmd>\t<path>\t<real>\t<fp>\0...
export const WSL_BATCH_DISCOVERY_SCRIPT = `
set -u
HOME_DIR=\${HOME:-}
if [ -z "$HOME_DIR" ] || [ ! -d "$HOME_DIR" ]; then
  HOME_DIR=$(awk -F: -v u="$(id -un 2>/dev/null || true)" '$1==u {print $6; exit}' /etc/passwd 2>/dev/null || printf '')
fi
UID_VAL=$(id -u 2>/dev/null || printf '')

# Extract Windows/interop mount prefixes (9p / drvfs) from /proc/mounts.
WIN_MOUNTS=""
if [ -r /proc/mounts ]; then
  while IFS=' ' read -r _dev mp fstype _rest; do
    case "$fstype" in
      9p|drvfs)
        case "$mp" in
          /mnt/*)
            # Decode octal space escapes if any
            WIN_MOUNTS="$WIN_MOUNTS
$mp"
            ;;
        esac
        ;;
    esac
  done < /proc/mounts
fi

is_win_path() {
  iwp_p=$1
  case "$iwp_p" in
    /mnt/[a-zA-Z]|/mnt/[a-zA-Z]/*) return 0 ;;
  esac
  if [ -n "$WIN_MOUNTS" ]; then
    iwp_saved_ifs=$IFS
    IFS='
'
    for iwp_m in $WIN_MOUNTS; do
      [ -z "$iwp_m" ] && continue
      case "$iwp_p" in
        "$iwp_m"|"$iwp_m"/*) IFS=$iwp_saved_ifs; return 0 ;;
      esac
    done
    IFS=$iwp_saved_ifs
  fi
  return 1
}

resolve_real() {
  readlink -f -- "$1" 2>/dev/null || realpath -- "$1" 2>/dev/null || printf '%s' "$1"
}

is_pe_or_win_shebang() {
  pe_f=$1
  pe_hdr=$(dd if="$pe_f" bs=128 count=1 2>/dev/null | tr '\\000' ' ' 2>/dev/null || true)
  case "$pe_hdr" in
    MZ*) return 0 ;;
    '#!'*)
      pe_line=\${pe_hdr%%
*}
      pe_interp=\${pe_line#'#!'}
      pe_interp=\${pe_interp# }
      pe_interp=\${pe_interp%% *}
      case "$pe_interp" in
        *.exe|*.EXE|*.cmd|*.CMD|*.bat|*.BAT) return 0 ;;
        /*)
          if is_win_path "$pe_interp"; then return 0; fi
          ;;
      esac
      ;;
  esac
  return 1
}

# Deterministic sorted expansion for versioned toolchains (newest version first).
collect_sorted_bins() {
  csb_base=$1
  csb_suffix=$2
  [ -d "$csb_base" ] || return 0
  ls -1 "$csb_base" 2>/dev/null | (sort -rV 2>/dev/null || sort -r) | while IFS= read -r csb_d; do
    [ -z "$csb_d" ] && continue
    csb_cand="$csb_base/$csb_d/$csb_suffix"
    [ -d "$csb_cand" ] && printf '%s\\n' "$csb_cand"
  done
}

SAFE_PATH=""
add_dir() {
  ad_d=$1
  [ -z "$ad_d" ] && return 0
  case "$ad_d" in
    /*) ;;
    *) return 0 ;;
  esac
  ad_d=\${ad_d%/}
  [ -z "$ad_d" ] && ad_d="/"
  [ -d "$ad_d" ] || return 0
  is_win_path "$ad_d" && return 0
  ad_rd=$(resolve_real "$ad_d")
  case "$ad_rd" in
    /*) is_win_path "$ad_rd" && return 0 ;;
  esac
  case ":$SAFE_PATH:" in
    *":$ad_d:"*) return 0 ;;
  esac
  if [ -z "$SAFE_PATH" ]; then SAFE_PATH="$ad_d"; else SAFE_PATH="$SAFE_PATH:$ad_d"; fi
}

# 1. Existing native entries from PATH (already-activated dirs win first).
path_saved_ifs=$IFS
IFS=':'
for path_d in \${PATH:-}; do
  add_dir "$path_d"
done
IFS=$path_saved_ifs

# 2. Standard Linux user-level CLI and runtime directories.
if [ -n "$HOME_DIR" ]; then
  add_dir "$HOME_DIR/.local/bin"
  add_dir "$HOME_DIR/bin"
  add_dir "$HOME_DIR/.npm-global/bin"
  add_dir "$HOME_DIR/.local/share/pnpm"
  add_dir "$HOME_DIR/.volta/bin"
  add_dir "$HOME_DIR/.cargo/bin"
  add_dir "$HOME_DIR/.bun/bin"
  add_dir "$HOME_DIR/.opencode/bin"
  add_dir "$HOME_DIR/.grok/bin"
  add_dir "$HOME_DIR/.local/share/devin/cli/_versions/current/bin"
  # nvm default alias if resolvable, then all installed node versions descending.
  if [ -r "$HOME_DIR/.nvm/alias/default" ]; then
    nvm_def=$(cat "$HOME_DIR/.nvm/alias/default" 2>/dev/null | tr -d '\\r\\n')
    case "$nvm_def" in
      v[0-9]*) add_dir "$HOME_DIR/.nvm/versions/node/$nvm_def/bin" ;;
      [0-9]*) add_dir "$HOME_DIR/.nvm/versions/node/v$nvm_def/bin" ;;
    esac
  fi
  nvm_saved_ifs=$IFS
  IFS='
'
  for nd in $(collect_sorted_bins "$HOME_DIR/.nvm/versions/node" "bin"); do add_dir "$nd"; done
  for nd in $(collect_sorted_bins "$HOME_DIR/.local/share/fnm/node-versions" "installation/bin"); do add_dir "$nd"; done
  for nd in $(collect_sorted_bins "$HOME_DIR/.fnm/node-versions" "installation/bin"); do add_dir "$nd"; done
  IFS=$nvm_saved_ifs
fi

# 3. Standard Linux system directories.
add_dir "/usr/local/sbin"
add_dir "/usr/local/bin"
add_dir "/usr/sbin"
add_dir "/usr/bin"
add_dir "/sbin"
add_dir "/bin"

printf 'H%s\\0U%s\\0P%s\\0' "$HOME_DIR" "$UID_VAL" "$SAFE_PATH"

# 4. Scan requested commands across SAFE_PATH in order, skipping Windows false positives.
for cmd in "$@"; do
  scan_saved_ifs=$IFS
  IFS=':'
  for dir in $SAFE_PATH; do
    [ -z "$dir" ] && continue
    cand="$dir/$cmd"
    [ -f "$cand" ] && [ -x "$cand" ] || continue
    case "$cand" in
      *.exe|*.EXE|*.cmd|*.CMD|*.bat|*.BAT|*.com|*.COM|*.ps1|*.PS1) continue ;;
    esac
    is_win_path "$cand" && continue
    real=$(resolve_real "$cand")
    case "$real" in
      /*) ;;
      *) continue ;;
    esac
    # Native Linux npm packages (e.g. opencode-ai) may name a genuine Linux ELF
    # binary target '*.exe' behind a native symlink; reject Windows batch/script
    # extensions here and let is_pe_or_win_shebang reject actual MZ PE binaries.
    case "$real" in
      *.cmd|*.CMD|*.bat|*.BAT|*.com|*.COM|*.ps1|*.PS1) continue ;;
    esac
    is_win_path "$real" && continue
    [ -f "$real" ] && [ -x "$real" ] || continue
    if is_pe_or_win_shebang "$real"; then continue; fi
    fp=$(stat -c '%s:%Y:%Z:%d:%i' "$real" 2>/dev/null || stat -L -c '%s:%Y:%Z:%d:%i' "$real" 2>/dev/null || printf '')
    printf 'F%s\\t%s\\t%s\\t%s\\0' "$cmd" "$cand" "$real" "$fp"
    break
  done
  IFS=$scan_saved_ifs
done
`.trim()

function isValidLinuxAbsPath(p, { allowExe = false } = {}) {
  if (typeof p !== 'string' || !p.startsWith('/') || p.startsWith('//')) return false
  if (p.length > 4096 || hasControlChars(p)) return false
  if (WINDOWS_MOUNT_PATH_RE.test(p)) return false
  const extRe = allowExe ? WINDOWS_REALPATH_EXT_RE : WINDOWS_CANDIDATE_EXT_RE
  if (extRe.test(p)) return false
  return true
}

export function parseWslScanOutput(buffer, allowedCommands) {
  const raw = Buffer.isBuffer(buffer) ? buffer.toString('utf8') : String(buffer ?? '')
  const records = raw.split('\0')
  let home = ''
  let uid = ''
  let safePath = ''
  const allowed = new Set(allowedCommands)
  const foundByCommand = new Map()
  for (const record of records) {
    if (record === '') continue
    const tag = record[0]
    const body = record.slice(1)
    if (tag === 'H') {
      if (body.startsWith('/') && !hasControlChars(body) && body.length <= 1024) home = body
    } else if (tag === 'U') {
      if (/^\d{1,12}$/.test(body)) uid = body
    } else if (tag === 'P') {
      if (!hasControlChars(body) && body.length <= 32768) {
        safePath = body.split(':')
          .filter(dir => dir.startsWith('/') && !dir.startsWith('//') && !WINDOWS_MOUNT_PATH_RE.test(dir))
          .join(':')
      }
    } else if (tag === 'F') {
      const parts = body.split('\t')
      if (parts.length < 3) continue
      const [cmd, path, realPath, fingerprint = ''] = parts
      if (!allowed.has(cmd)) continue
      if (foundByCommand.has(cmd)) continue
      if (!isValidLinuxAbsPath(path) || !isValidLinuxAbsPath(realPath, { allowExe: true })) continue
      if (hasControlChars(fingerprint) || fingerprint.length > 256) continue
      foundByCommand.set(cmd, {
        command: cmd,
        path,
        realPath,
        fingerprint: `${realPath}\u0000${fingerprint}`,
      })
    }
  }
  return { home, uid, safePath, foundByCommand }
}

export async function scanWslDistribution(distribution, {
  commands = allBuiltinEngineCommands(),
  engines = ENGINES,
  platform = process.platform,
  env = process.env,
  wslExe,
  execWsl = execWslBuffer,
  timeoutMs = WSL_SCAN_TIMEOUT_MS,
  maxBytes = WSL_SCAN_MAX_BYTES,
  signal,
} = {}) {
  if (platform !== 'win32' || !isValidWslDistroName(distribution) || isExcludedWslDistro(distribution)) {
    return { ok: false, distribution, entries: [], home: '', uid: '', safePath: '' }
  }
  const exe = wslExe ?? resolveWslExecutable({ platform, env })
  if (!exe) return { ok: false, distribution, entries: [], home: '', uid: '', safePath: '' }
  const safeCommands = commands.filter(cmd => typeof cmd === 'string' && SAFE_COMMAND_RE.test(cmd))
  if (safeCommands.length === 0) return { ok: true, distribution, entries: [], home: '', uid: '', safePath: '' }
  const res = await execWsl(
    exe,
    ['-d', distribution, '--exec', '/bin/sh', '-c', WSL_BATCH_DISCOVERY_SCRIPT, '--', ...safeCommands],
    { timeoutMs, maxBytes, env: wslHostEnv(env), cwd: safeWindowsCwd(env), signal },
  )
  if (!res.ok) {
    return { ok: false, aborted: res.aborted === true, distribution, entries: [], home: '', uid: '', safePath: '' }
  }
  const parsed = parseWslScanOutput(res.stdout, safeCommands)
  const entries = []
  for (const [engineRoute, spec] of Object.entries(engines)) {
    const aliases = Array.isArray(spec?.commands) && spec.commands.length > 0 ? spec.commands : [spec?.command]
    let hit
    for (const alias of aliases) {
      const candidate = parsed.foundByCommand.get(alias)
      if (candidate !== undefined) {
        hit = candidate
        break
      }
    }
    if (hit === undefined) continue
    const route = encodeWslRoute(distribution, spec.id)
    if (route === null) continue
    const wslSpec = {
      ...spec,
      name: formatWslEngineName(spec.name, distribution),
      wsl: { distribution, engineRoute, provider: route },
    }
    entries.push({
      route,
      engineRoute,
      engineId: spec.id,
      distribution,
      name: wslSpec.name,
      command: hit.command,
      path: hit.path,
      realPath: hit.realPath,
      fingerprint: hit.fingerprint,
      home: parsed.home,
      uid: parsed.uid,
      safePath: parsed.safePath,
      signIn: signInFor(wslSpec, hit.path, { platform: 'linux' }),
    })
  }
  return {
    ok: true,
    distribution,
    home: parsed.home,
    uid: parsed.uid,
    safePath: parsed.safePath,
    entries,
  }
}

async function runBounded(items, concurrency, worker) {
  const results = Array.from({ length: items.length })
  let next = 0
  const lanes = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    for (;;) {
      const index = next
      next += 1
      if (index >= items.length) return
      results[index] = await worker(items[index], index)
    }
  })
  await Promise.all(lanes)
  return results
}

// Read-only Linux file/sqlite sign-in probe executed inside WSL2. Never returns
// secrets; prints ONLY "true", "false", or "null".
const WSL_FILE_SIGNIN_SCRIPT = `
set -u
HOME_DIR=\${HOME:-}
kind=$1
shift
check_file_nonempty() {
  [ -f "$1" ] && [ -s "$1" ]
}
case "$kind" in
  simple_file)
    f="$HOME_DIR/$1"
    if check_file_nonempty "$f"; then printf 'true'; else printf 'null'; fi
    ;;
  codebuddy)
    f="$HOME_DIR/.local/share/$1"
    lo="$f.logged-out"
    if [ -e "$lo" ]; then printf 'null'; exit 0; fi
    if [ -f "$f" ] && [ -s "$f" ] && grep -q '"accessToken"' "$f" 2>/dev/null && grep -q '"account"' "$f" 2>/dev/null; then
      printf 'true'
    else
      printf 'null'
    fi
    ;;
  json_groups)
    f=$1
    if [ ! -f "$f" ] || [ ! -s "$f" ]; then printf 'null'; exit 0; fi
    shift
    if command -v node >/dev/null 2>&1; then
      node -e '
        const fs = require("fs");
        try {
          const data = JSON.parse(fs.readFileSync(process.argv[1], "utf8").replace(/^\\uFEFF/, ""));
          const groups = JSON.parse(process.argv[2]);
          const get = (obj, path) => path.reduce((a, k) => (a && typeof a === "object" ? a[k] : undefined), obj);
          const ok = groups.some(g => g.every(p => { const v = get(data, p); return typeof v === "string" && v.trim() !== ""; }));
          process.stdout.write(ok ? "true" : "null");
        } catch { process.stdout.write("null"); }
      ' "$f" "$1" 2>/dev/null || printf 'null'
    else
      printf 'null'
    fi
    ;;
  toml_keys)
    f=$1
    key=$2
    if [ -f "$f" ] && grep -Eq "^[[:space:]]*$key[[:space:]]*=[[:space:]]*\\"[^\\"]+\\"" "$f" 2>/dev/null; then
      printf 'true'
    else
      printf 'null'
    fi
    ;;
  opencode)
    data_dir="\${XDG_DATA_HOME:-$HOME_DIR/.local/share}/opencode"
    auth_json="$data_dir/auth.json"
    if command -v sqlite3 >/dev/null 2>&1; then
      found_db=0
      found_cred_table=0
      for db in "$data_dir"/opencode.db "$data_dir"/opencode-*.db; do
        [ -f "$db" ] || continue
        found_db=1
        tbl=$(sqlite3 -readonly "$db" "SELECT name FROM sqlite_master WHERE type='table' AND name='credential';" 2>/dev/null || printf 'ERR')
        if [ "$tbl" = "ERR" ]; then printf 'null'; exit 0; fi
        if [ "$tbl" = "credential" ]; then
          found_cred_table=1
          cnt=$(sqlite3 -readonly "$db" "SELECT COUNT(*) FROM credential;" 2>/dev/null || printf 'ERR')
          if [ "$cnt" = "ERR" ]; then printf 'null'; exit 0; fi
          if [ "$cnt" -gt 0 ] 2>/dev/null; then printf 'true'; exit 0; fi
        fi
      done
      if [ "$found_cred_table" -eq 1 ]; then printf 'null'; exit 0; fi
    fi
    if [ -f "$auth_json" ] && [ -s "$auth_json" ] && grep -Eq '"[^"]+"[[:space:]]*:[[:space:]]*\\{' "$auth_json" 2>/dev/null; then
      printf 'true'
    else
      printf 'null'
    fi
    ;;
  kimi)
    f1="$HOME_DIR/.kimi-code/credentials/kimi-code.json"
    f2="$HOME_DIR/.kimi/credentials/kimi-code.json"
    target=""
    if [ -d "$HOME_DIR/.kimi-code" ]; then target="$f1"; else target="$f2"; fi
    if [ -f "$target" ] && grep -Eq '"(refresh_token|access_token)"[[:space:]]*:[[:space:]]*"[^"]+"' "$target" 2>/dev/null; then
      printf 'true'
    else
      printf 'null'
    fi
    ;;
  grok)
    f="$HOME_DIR/.grok/auth.json"
    if [ -f "$f" ] && grep -Eq '"auth_mode"[[:space:]]*:[[:space:]]*"oidc"' "$f" 2>/dev/null; then
      printf 'true'
    else
      printf 'null'
    fi
    ;;
  *)
    printf 'null'
    ;;
esac
`.trim()

function cleanVersionLine(stdout, stderr) {
  // eslint-disable-next-line no-control-regex
  const clean = text => String(text ?? '').replace(/\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
  const lines = `${clean(stdout)}\n${clean(stderr)}`
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(Boolean)
  return lines.find(line => /\d+\.\d+/.test(line) && !/^(?:error|warn(?:ing)?):/iu.test(line))
    ?? lines.find(line => !/^(?:error|warn(?:ing)?):/iu.test(line))
    ?? lines[0]
}

// Manages WSL2 discovery cache, in-flight deduplication, generational force
// refresh, fresh running-distro verification, and shutdown cancellation.
export class WslInventory {
  constructor({
    platform = process.platform,
    env = process.env,
    now = Date.now,
    cacheTtlMs = WSL_CACHE_TTL_MS,
    failureCacheTtlMs = WSL_FAILURE_CACHE_TTL_MS,
    concurrency = WSL_SCAN_CONCURRENCY,
    engines = ENGINES,
    wslExe,
    execWsl = execWslBuffer,
    listDistros,
    scanDistro,
  } = {}) {
    this.platform = platform
    this.env = env
    this.now = now
    this.cacheTtlMs = cacheTtlMs
    this.failureCacheTtlMs = failureCacheTtlMs
    this.concurrency = concurrency
    this.engines = engines
    this.wslExe = wslExe
    this.execWsl = execWsl
    this.listDistros = listDistros
    this.scanDistro = scanDistro
    this.generation = 0
    this.disposed = false
    this.activeControllers = new Set()
    this.inflight = undefined
    this.inflightGen = 0
    this.cache = {
      at: 0,
      ok: false,
      available: false,
      runningDistributions: [],
      byRoute: new Map(),
      distros: new Map(),
    }
  }

  resolveExe() {
    if (this.platform !== 'win32') return undefined
    if (this.wslExe !== undefined) return this.wslExe
    return resolveWslExecutable({ platform: this.platform, env: this.env })
  }

  trackAbort(signal) {
    const controller = new AbortController()
    const onParentAbort = () => controller.abort(signal.reason)
    if (signal?.aborted) controller.abort(signal.reason)
    else signal?.addEventListener('abort', onParentAbort, { once: true })
    this.activeControllers.add(controller)
    const release = () => {
      this.activeControllers.delete(controller)
      signal?.removeEventListener('abort', onParentAbort)
    }
    return { controller, release }
  }

  dispose() {
    this.disposed = true
    this.generation += 1
    for (const controller of this.activeControllers) {
      try { controller.abort(new Error('WSL inventory disposed')) } catch {}
    }
    this.activeControllers.clear()
    this.inflight = undefined
  }

  snapshot() {
    return {
      ok: this.cache.ok,
      available: this.cache.available,
      runningDistributions: [...this.cache.runningDistributions],
      byRoute: new Map(this.cache.byRoute),
      distros: new Map(this.cache.distros),
    }
  }

  getEntry(route) {
    return this.cache.byRoute.get(route)
  }

  getDistroInfo(distribution) {
    return this.cache.distros.get(distribution)
  }

  isRouteInstalled(route) {
    return this.cache.byRoute.has(route)
  }

  // Fresh check against `wsl.exe --list --running --quiet` + `--list --verbose`.
  // Never trusts the 30s display cache when deciding whether a distro may be touched.
  async listRunningFresh({ signal } = {}) {
    if (this.platform !== 'win32' || this.disposed) {
      return { ok: true, available: false, distributions: [] }
    }
    const { controller, release } = this.trackAbort(signal)
    try {
      if (typeof this.listDistros === 'function') {
        return await this.listDistros({ signal: controller.signal, platform: this.platform, env: this.env })
      }
      return await listRunningWsl2Distributions({
        platform: this.platform,
        env: this.env,
        wslExe: this.resolveExe(),
        execWsl: this.execWsl,
        signal: controller.signal,
      })
    } finally {
      release()
    }
  }

  async isDistributionRunningFresh(distribution, { signal } = {}) {
    if (this.platform !== 'win32' || this.disposed) return false
    if (!isValidWslDistroName(distribution) || isExcludedWslDistro(distribution)) return false
    const listed = await this.listRunningFresh({ signal }).catch(() => ({ ok: false, distributions: [] }))
    if (!listed?.ok) return false
    return listed.distributions.some(d => sameWslDistro(d.name, distribution))
  }

  async scan({ force = false, signal } = {}) {
    if (this.platform !== 'win32' || this.disposed) {
      return { ok: true, available: false, runningDistributions: [], byRoute: new Map(), distros: new Map() }
    }
    const age = this.now() - this.cache.at
    const ttl = this.cache.ok ? this.cacheTtlMs : this.failureCacheTtlMs
    if (!force && this.cache.at > 0 && age < ttl) {
      return this.snapshot()
    }
    if (!force && this.inflight !== undefined) {
      return this.inflight
    }
    const gen = ++this.generation
    const { controller, release } = this.trackAbort(signal)
    const run = (async () => {
      try {
        const listed = await this.listRunningFresh({ signal: controller.signal })
        if (this.disposed || controller.signal.aborted) return this.snapshot()
        if (!listed.available) {
          if (gen === this.generation) {
            this.cache = { at: this.now(), ok: true, available: false, runningDistributions: [], byRoute: new Map(), distros: new Map() }
          }
          return this.snapshot()
        }
        if (!listed.ok) {
          if (gen === this.generation) {
            this.cache = {
              ...this.cache,
              at: this.now(),
              ok: false,
              available: true,
            }
          }
          return this.snapshot()
        }
        const commands = allBuiltinEngineCommands(this.engines)
        const exe = this.resolveExe()
        const scanResults = await runBounded(listed.distributions, this.concurrency, async (distro) => {
          if (this.disposed || controller.signal.aborted) return { ok: false, distribution: distro.name, entries: [] }
          if (typeof this.scanDistro === 'function') {
            return await this.scanDistro(distro.name, { commands, engines: this.engines, signal: controller.signal })
          }
          return await scanWslDistribution(distro.name, {
            commands,
            engines: this.engines,
            platform: this.platform,
            env: this.env,
            wslExe: exe,
            execWsl: this.execWsl,
            signal: controller.signal,
          })
        })
        if (this.disposed || controller.signal.aborted) return this.snapshot()
        // Never allow an older generation to overwrite a newer forced refresh.
        if (gen !== this.generation) return this.snapshot()
        const byRoute = new Map()
        const distros = new Map()
        let allOk = true
        for (const result of scanResults) {
          if (!result?.ok) {
            allOk = false
            continue
          }
          distros.set(result.distribution, {
            name: result.distribution,
            home: result.home ?? '',
            uid: result.uid ?? '',
            safePath: result.safePath ?? '',
          })
          for (const entry of result.entries ?? []) {
            byRoute.set(entry.route, entry)
          }
        }
        this.cache = {
          at: this.now(),
          ok: allOk,
          available: true,
          runningDistributions: listed.distributions.map(d => d.name),
          byRoute,
          distros,
        }
        return this.snapshot()
      } catch {
        if (!this.disposed && gen === this.generation) {
          this.cache = { ...this.cache, at: this.now(), ok: false }
        }
        return this.snapshot()
      } finally {
        release()
        if (this.inflight === run) this.inflight = undefined
      }
    })()
    this.inflight = run
    this.inflightGen = gen
    return run
  }

  // Ensures a specific WSL route is freshly verified before launching or probing.
  async ensureLaunch(spec, { forceRefresh = false, signal } = {}) {
    const distro = spec?.wsl?.distribution
    const route = spec?.wsl?.provider
    if (this.platform !== 'win32' || !distro || !route) {
      throw Object.assign(new Error(`${spec?.name ?? 'WSL agent'} is only available on Windows with WSL2`), { code: 'NO_ADAPTER' })
    }
    const running = await this.isDistributionRunningFresh(distro, { signal })
    if (!running) {
      throw Object.assign(
        new Error(`WSL distribution "${distro}" is not running. Start "${distro}" in WSL and refresh Local agents.`),
        { code: 'LOCAL_AGENT_MISSING' },
      )
    }
    let entry = this.cache.byRoute.get(route)
    if (entry === undefined || forceRefresh || this.cache.at === 0) {
      await this.scan({ force: forceRefresh || entry === undefined, signal })
      entry = this.cache.byRoute.get(route)
    }
    if (entry === undefined) {
      throw Object.assign(
        new Error(`${spec.name} is not installed in WSL distribution "${distro}". Install "${spec.command}" inside "${distro}" and refresh Local agents.`),
        { code: 'NO_ADAPTER' },
      )
    }
    return entry
  }

  async probeVersion(entry, spec, { signal, timeoutMs = 10_000 } = {}) {
    if (this.platform !== 'win32' || this.disposed || !entry?.distribution || !entry?.path) {
      return { ok: false, version: undefined }
    }
    const running = await this.isDistributionRunningFresh(entry.distribution, { signal })
    if (!running) return { ok: false, version: undefined }
    const exe = this.resolveExe()
    if (!exe) return { ok: false, version: undefined }
    const versionArgs = spec?.version ?? ['--version']
    const script = 'export PATH="$1"; export MISE_OFFLINE="${MISE_OFFLINE:-1}"; shift; exec "$@"'
    const res = await this.execWsl(
      exe,
      ['-d', entry.distribution, '--exec', '/bin/sh', '-c', script, '--', entry.safePath || '/usr/local/bin:/usr/bin:/bin', entry.path, ...versionArgs],
      { timeoutMs, maxBytes: WSL_SCAN_MAX_BYTES, env: wslHostEnv(this.env), cwd: safeWindowsCwd(this.env), signal },
    )
    if (!res.ok || res.timedOut || res.aborted || res.overflowed) return { ok: false, version: undefined }
    const version = cleanVersionLine(res.stdout.toString('utf8'), res.stderr.toString('utf8'))
    return { ok: true, version }
  }

  async probeSignIn(entry, spec, { version, signal, timeoutMs = 6_000 } = {}) {
    if (this.platform !== 'win32' || this.disposed || !entry?.distribution || !entry?.path) return null
    const running = await this.isDistributionRunningFresh(entry.distribution, { signal })
    if (!running) return null
    const exe = this.resolveExe()
    if (!exe) return null
    const check = signedInFor(spec, entry.path, { platform: 'linux', version })
    if (check === undefined) return null
    const deadline = this.now() + timeoutMs
    for (let current = check; current !== undefined; current = current.fallback) {
      if (signal?.aborted) return null
      if (current.macKeychain !== undefined || current.winCred !== undefined) continue
      const remaining = Math.max(0, deadline - this.now())
      if (remaining <= 0) return null
      const result = await this._probeSignInOne(exe, entry, current, { signal, timeoutMs: remaining })
      if (signal?.aborted) return null
      if (result !== null) return result
    }
    return null
  }

  async _probeSignInOne(exe, entry, check, { signal, timeoutMs }) {
    const safePath = entry.safePath || '/usr/local/bin:/usr/bin:/bin'
    const runFileProbe = async (args) => {
      const res = await this.execWsl(
        exe,
        ['-d', entry.distribution, '--exec', '/bin/sh', '-c', `export PATH="$1"; shift; ${WSL_FILE_SIGNIN_SCRIPT}`, '--', safePath, ...args],
        { timeoutMs, maxBytes: 16 * 1024, env: wslHostEnv(this.env), cwd: safeWindowsCwd(this.env), signal },
      )
      if (!res.ok) return null
      const out = res.stdout.toString('utf8').trim()
      return out === 'true' ? true : out === 'false' ? false : null
    }
    if (check.openCodeAuth === true) return runFileProbe(['opencode'])
    if (check.kimiAuth === true) return runFileProbe(['kimi'])
    if (check.grokAuth === true) return runFileProbe(['grok'])
    if (check.appDataFile !== undefined) {
      return runFileProbe(['codebuddy', check.appDataFile.path.join('/')])
    }
    if (check.file !== undefined) {
      return runFileProbe(['simple_file', check.file.join('/')])
    }
    if (check.platformFile !== undefined) {
      const linuxSpec = check.platformFile.linux ?? check.platformFile.default
      if (!linuxSpec || !Array.isArray(linuxSpec.path)) return null
      const base = Array.isArray(linuxSpec.base) ? linuxSpec.base : []
      const rel = [...base, ...linuxSpec.path].join('/')
      const linuxPath = `${entry.home || ''}/${rel}`
      if (!linuxPath.startsWith('/')) return null
      if (Array.isArray(check.platformFile.tomlStrings) && check.platformFile.tomlStrings.length > 0) {
        return runFileProbe(['toml_keys', linuxPath, check.platformFile.tomlStrings[0]])
      }
      if (Array.isArray(check.platformFile.stringGroups)) {
        return runFileProbe(['json_groups', linuxPath, JSON.stringify(check.platformFile.stringGroups)])
      }
      return runFileProbe(['simple_file', rel])
    }
    if (Array.isArray(check.args)) {
      const script = 'export PATH="$1"; export MISE_OFFLINE="${MISE_OFFLINE:-1}"; shift; exec "$@"'
      const res = await this.execWsl(
        exe,
        ['-d', entry.distribution, '--exec', '/bin/sh', '-c', script, '--', safePath, entry.path, ...check.args],
        { timeoutMs, maxBytes: WSL_SCAN_MAX_BYTES, env: wslHostEnv(this.env), cwd: safeWindowsCwd(this.env), signal },
      )
      if (res.timedOut || res.aborted || res.overflowed) return null
      return classifySignIn(res.ok ? null : res.error, res.stdout.toString('utf8'), res.stderr.toString('utf8'), check)
    }
    return null
  }
}

export { PROBE_FORCE_KILL_AFTER_MS }
