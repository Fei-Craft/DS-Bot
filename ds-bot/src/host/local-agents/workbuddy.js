// WorkBuddy (CN) and WorkBuddy AI (international) integration through the
// official @tencent-ai/agent-harness npm package, never the desktop bundle's
// own resources. This module is the discovery side: where the desktops are
// installed, what product overlay each route launches with, which external
// harness package install serves the child, and which Node 22.x-24.x runtime
// the child may run on. Nothing here reads tokens, account files or the
// desktop's prompt assets; the overlay keeps only product identity fields the
// schema marks as client-facing.
import { createHash, randomBytes } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { isAbsolute, join, resolve } from 'node:path'
import { cleanEnv, PROBE_FORCE_KILL_AFTER_MS, runProbeCommand, withLoopbackNoProxy, withProbeEnv } from './discover.js'

export const WORKBUDDY_PACKAGE = '@tencent-ai/agent-harness'
export const WORKBUDDY_PACKAGE_PIN = '0.2.0-beta.16'
// Harness declares engines.node '>=22.15 <=24'; anything outside is refused,
// even when it is the only Node on PATH (the host may still supply its own).
export const NODE_MIN = { major: 22, minor: 15 }
export const NODE_MAX_MAJOR = 24

export const WORKBUDDY_PRODUCTS = {
  'workbuddy-desktop': {
    name: 'WorkBuddy',
    desktopFolder: 'WorkBuddy',
    applicationName: 'WorkBuddy',
    installHint: 'Install WorkBuddy 5.12.x or place an overlay with DSH_WORKBUDDY_CN_OVERLAY.',
  },
  'workbuddy-desktop-ai': {
    name: 'WorkBuddy AI',
    desktopFolder: 'WorkBuddyAI',
    applicationName: 'workbuddy-ai',
    installHint: 'Install WorkBuddy AI 5.12.x or place an overlay with DSH_WORKBUDDY_AI_OVERLAY.',
  },
}

// ---------------------------------------------------------------------------
// Runtime resolution. Priority: explicit spec override, DSH_WORKBUDDY_NODE,
// the host runtime itself when it is Electron/Node in the supported window,
// then nothing — a bare Node on PATH is never trusted because a future Node
// (25, 26) breaks the harness engines contract silently.
export function nodeVersionOutOfWindow(version) {
  if (version === undefined) return 'unknown'
  if (version.major > NODE_MAX_MAJOR) return 'newer'
  if (version.major < NODE_MIN.major) return 'older'
  if (version.major === NODE_MIN.major && version.minor < NODE_MIN.minor) return 'older'
  return undefined
}

export function parseNodeVersionLine(text) {
  const match = /v?(\d+)\.(\d+)\.(\d+)/.exec(String(text ?? ''))
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]) }
}

function hostRuntimeCandidate({ execPath = process.execPath, versions = process.versions } = {}) {
  const version = parseNodeVersionLine(versions?.node)
  if (version === undefined) return undefined
  if (nodeVersionOutOfWindow(version) !== undefined) return undefined
  const isElectron = versions?.electron !== undefined
  return {
    file: execPath,
    // Electron runs plain Node scripts only in this mode; a real node binary
    // ignores the variable, so it is safe for both.
    envPrefix: isElectron ? { ELECTRON_RUN_AS_NODE: '1' } : {},
    version,
    source: isElectron ? 'host-electron' : 'host-node',
  }
}

// Probes one executable's Node version without blocking the host's event loop —
// the scan runs on it, and a hung or GUI binary would otherwise freeze every
// Bot session for the whole timeout. Electron binaries need their plain Node
// mode to answer, and the probe environment is the same cleaned one the child
// gets, so no host secret is handed to an arbitrary executable.
async function defaultVersionOf(file, { signal } = {}) {
  try {
    const result = await runProbeCommand(file, ['--version'], {
      timeoutMs: 10_000,
      forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS,
      signal,
      env: withProbeEnv({ ...cleanEnv(), ELECTRON_RUN_AS_NODE: '1' }),
    })
    if (!result.ok) return undefined
    return parseNodeVersionLine(result.stdout)
  } catch {
    return undefined
  }
}

// Resolve the runtime a WorkBuddy harness child may run on, or the reason none
// qualifies. `spec.runtime` and DSH_WORKBUDDY_NODE name an executable the user
// chose; both must still land inside the engines window.
export async function resolveNodeRuntime({
  override,
  env = process.env,
  probe = () => hostRuntimeCandidate(),
  versionOf = defaultVersionOf,
  signal,
} = {}) {
  const configured = typeof override === 'string' && override.trim() !== '' ? override.trim()
    : typeof env?.DSH_WORKBUDDY_NODE === 'string' && env.DSH_WORKBUDDY_NODE.trim() !== '' ? env.DSH_WORKBUDDY_NODE.trim()
      : undefined
  if (configured !== undefined) {
    if (!isAbsolute(configured)) {
      return { error: `WorkBuddy Node runtime must be an absolute path, got ${configured}` }
    }
    const version = await versionOf?.(configured, { signal })
    if (version === undefined) {
      return { error: `WorkBuddy Node runtime at ${configured} did not report a version` }
    }
    const out = nodeVersionOutOfWindow(version)
    if (out !== undefined) {
      return { error: `WorkBuddy needs Node 22.15–24.x; the configured runtime is v${version.major}.${version.minor}.${version.patch} (${out}). Point DSH_WORKBUDDY_NODE at a Node 22 LTS install.` }
    }
    // A packaged Electron binary rarely carries the name `electron`, and a
    // real node ignores the variable, so the configured runtime always gets it:
    // without it a renamed Electron app would open a window instead of running
    // the child host.
    return {
      file: configured,
      envPrefix: { ELECTRON_RUN_AS_NODE: '1' },
      version,
      source: 'configured',
    }
  }
  const host = probe()
  if (host !== undefined) return host
  const hostVersion = parseNodeVersionLine(process.versions?.node)
  if (hostVersion !== undefined && nodeVersionOutOfWindow(hostVersion) !== undefined) {
    return { error: `WorkBuddy needs Node 22.15–24.x but this host runs v${hostVersion.major}.${hostVersion.minor}.${hostVersion.patch}. Install Node 22 LTS and point DSH_WORKBUDDY_NODE at it.` }
  }
  return { error: 'No Node 22.15–24.x runtime found for WorkBuddy. Install Node 22 LTS and point DSH_WORKBUDDY_NODE at it.' }
}

// ---------------------------------------------------------------------------
// External harness package discovery. The package is user-managed (never
// auto-installed): an install root containing node_modules/@tencent-ai/
// agent-harness, found through DSH_WORKBUDDY_HARNESS or the managed default.
export function findHarnessInstall({
  override,
  env = process.env,
  defaultRoot,
  exists = existsSync,
  readJson,
} = {}) {
  const roots = []
  const configured = typeof override === 'string' && override.trim() !== '' ? override.trim()
    : typeof env?.DSH_WORKBUDDY_HARNESS === 'string' && env.DSH_WORKBUDDY_HARNESS.trim() !== '' ? env.DSH_WORKBUDDY_HARNESS.trim()
      : undefined
  if (configured !== undefined) roots.push({ root: configured, source: 'configured' })
  if (typeof defaultRoot === 'string' && defaultRoot !== '') roots.push({ root: defaultRoot, source: 'managed' })
  const parse = readJson ?? ((file) => { try { return JSON.parse(readFileSync(file, 'utf8')) } catch { return undefined } })
  for (const candidate of roots) {
    // The root either is the package itself or an install prefix holding it.
    for (const packageRoot of [resolve(candidate.root), resolve(candidate.root, 'node_modules', '@tencent-ai', 'agent-harness')]) {
      const entry = join(packageRoot, 'lib', 'server', 'public.js')
      const transport = join(packageRoot, 'lib', 'transport', 'stdio.js')
      if (!exists(entry) || !exists(transport)) continue
      const manifest = parse(join(packageRoot, 'package.json'))
      const version = typeof manifest?.version === 'string' ? manifest.version : undefined
      return {
        packageRoot,
        version,
        // The pinned beta is the only version the drivers are calibrated
        // against; newer or older installs are reported, not refused — a beta
        // line moves fast and a strict pin would break users the day it does.
        pinned: version === WORKBUDDY_PACKAGE_PIN,
        source: candidate.source,
      }
    }
  }
  return undefined
}

// ---------------------------------------------------------------------------
// Desktop install discovery and the redacted product overlay. The overlay is
// derived data: written into the managed data dir with the source checksum, so
// a desktop update regenerates it instead of silently launching stale product
// identity.
function desktopInstallRoots({ env = process.env, platform = process.platform } = {}) {
  if (platform !== 'win32') return []
  const local = env.LOCALAPPDATA
  return typeof local === 'string' && local !== '' ? [join(local, 'Programs')] : []
}

export function findDesktopInstall(folder, {
  env = process.env,
  platform = process.platform,
  roots,
  readdir = (dir) => { try { return readdirSync(dir) } catch { return [] } },
  exists = existsSync,
} = {}) {
  for (const base of roots ?? desktopInstallRoots({ env, platform })) {
    const install = join(base, folder)
    const versionsDir = join(install, 'versions')
    if (!exists(versionsDir)) continue
    // Highest semver-ish version directory wins; the desktop keeps one folder
    // per installed version and older ones can linger.
    const versions = readdir(versionsDir)
      .filter(name => /^\d+\.\d+\.\d+/.test(name))
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    for (const version of versions) {
      const productJson = join(versionsDir, version, 'resources', 'app.asar.unpacked', 'cli', 'product.json')
      if (exists(productJson)) return { install, version, productJson }
    }
  }
  return undefined
}

// The overlay is the client-facing product identity only. Every field copied
// here is one the schema sends to the agent as its own product config; nothing
// else of the desktop product.json (prompts, endpoints beyond the base, model
// tables) crosses.
const OVERLAY_KEYS = [
  'schemaVersion', 'kind', 'productName', 'applicationName', 'productVersion',
  'networkEnvironment', 'deploymentType', 'endpoint', 'authentication',
  'productFeatures', 'featureToggles',
]

export function overlayFromProduct(product) {
  const overlay = {}
  for (const key of OVERLAY_KEYS) {
    if (product?.[key] !== undefined) overlay[key] = product[key]
  }
  overlay.schemaVersion = 1
  overlay.kind = 'overlay'
  return overlay
}

export function validateOverlay(overlay, applicationName) {
  if (overlay === null || typeof overlay !== 'object' || Array.isArray(overlay)) return 'not an object'
  if (overlay.schemaVersion !== 1) return 'schemaVersion must be 1'
  if (overlay.kind !== 'overlay') return 'kind must be "overlay"'
  if (typeof overlay.productName !== 'string' || overlay.productName === '') return 'productName missing'
  if (typeof overlay.applicationName !== 'string' || overlay.applicationName === '') return 'applicationName missing'
  if (applicationName !== undefined && overlay.applicationName.toLowerCase() !== applicationName.toLowerCase()) return `applicationName must be "${applicationName}"`
  if (typeof overlay.productVersion !== 'string' || overlay.productVersion === '') return 'productVersion missing'
  if (typeof overlay.networkEnvironment !== 'string') return 'networkEnvironment missing'
  if (typeof overlay.deploymentType !== 'string') return 'deploymentType missing'
  return undefined
}

function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

// Build or reuse the redacted overlay a route launches with. A user-supplied
// overlay (DSH_WORKBUDDY_*_OVERLAY) is validated and used as-is; the derived
// overlay is regenerated whenever the desktop's product.json changed.
export function ensureOverlay(productId, {
  env = process.env,
  managedDir,
  install,
  probeOnly = false,
  exists = existsSync,
  readFile = (file) => readFileSync(file, 'utf8'),
  writeFile = (file, text) => writeFileSync(file, text),
  rename = (from, to) => renameSync(from, to),
  mkdir = (dir) => mkdirSync(dir, { recursive: true }),
} = {}) {
  const spec = WORKBUDDY_PRODUCTS[productId]
  const envKey = productId === 'workbuddy-desktop' ? 'DSH_WORKBUDDY_CN_OVERLAY' : 'DSH_WORKBUDDY_AI_OVERLAY'
  const supplied = env?.[envKey]
  if (typeof supplied === 'string' && supplied.trim() !== '') {
    const file = supplied.trim()
    if (!isAbsolute(file)) return { error: `${envKey} must be an absolute path` }
    let overlay
    try { overlay = JSON.parse(readFile(file)) } catch (error) { return { error: `${envKey} is not readable JSON: ${error?.message ?? error}` } }
    const invalid = validateOverlay(overlay, spec.applicationName)
    if (invalid !== undefined) return { error: `${envKey} overlay invalid: ${invalid}` }
    return { path: file, overlay, source: 'configured' }
  }
  if (install === undefined) return { error: `${spec.name} desktop not found. ${spec.installHint}` }
  let product
  let sourceText
  try {
    sourceText = readFile(install.productJson)
    product = JSON.parse(sourceText)
  } catch (error) {
    return { error: `${spec.name} product.json unreadable: ${error?.message ?? error}` }
  }
  const overlay = overlayFromProduct(product)
  const invalid = validateOverlay(overlay, spec.applicationName)
  if (invalid !== undefined) return { error: `${spec.name} product.json does not yield a valid overlay: ${invalid}` }
  if (managedDir === undefined || probeOnly) return { overlay, source: 'derived', version: install.version }
  // The managed copy carries the source checksum in its name so a desktop
  // update writes a fresh file instead of editing one another process reads.
  const digest = sha256(sourceText).slice(0, 16)
  const targetDir = join(managedDir, 'workbuddy')
  const path = join(targetDir, `${productId}-${install.version}-${digest}.overlay.json`)
  if (exists(path)) {
    try {
      const cached = JSON.parse(readFile(path))
      if (validateOverlay(cached, spec.applicationName) === undefined) {
        return { path, overlay: cached, source: 'managed', version: install.version }
      }
    } catch { /* corrupt or truncated cached overlay — rewrite atomically below */ }
  }
  try {
    mkdir(targetDir)
    const tempPath = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`
    try {
      writeFile(tempPath, `${JSON.stringify(overlay, null, 2)}\n`)
      rename(tempPath, path)
    } catch (writeError) {
      try { rmSync(tempPath, { force: true }) } catch {}
      throw writeError
    }
    // Stale overlays of the same product only confuse forensics; removing them
    // is safe because a live child already mapped its own copy into memory. The
    // version follows the product id, so matching it keeps one product's id
    // from being a prefix of another's (workbuddy-desktop vs workbuddy-desktop-ai).
    const sameProduct = new RegExp(`^${productId.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d`)
    const targetName = `${productId}-${install.version}-${digest}.overlay.json`
    for (const stale of readdirSync(targetDir)) {
      if (sameProduct.test(stale) && stale.endsWith('.overlay.json') && stale !== targetName) {
        try { rmSync(join(targetDir, stale), { force: true }) } catch {}
      }
    }
  } catch (error) {
    return { error: `could not write the managed overlay: ${error?.message ?? error}` }
  }
  return { path, overlay, source: 'managed', version: install.version }
}

// Everything the engine needs to spawn one harness child: runtime, external
// package, overlay, config dir. Returns { error } describing the first missing
// piece in user terms — discovery never throws on a missing install.
export async function resolveHarnessSetup(productId, {
  env = process.env,
  managedDir,
  configDir,
  runtimeOverride,
  packageOverride,
  versionOf,
  probe,
  probeOnly = false,
  roots,
  exists,
  signal,
} = {}) {
  const install = findHarnessInstall({
    override: packageOverride,
    env,
    defaultRoot: managedDir === undefined ? undefined : join(managedDir, 'workbuddy-harness'),
    exists,
  })
  if (install === undefined) {
    return {
      error: `the official ${WORKBUDDY_PACKAGE} package is not installed. Install it once with: npm install --prefix <folder> ${WORKBUDDY_PACKAGE}@${WORKBUDDY_PACKAGE_PIN} and point DSH_WORKBUDDY_HARNESS at that folder.`,
      stage: 'package',
    }
  }
  const desktop = findDesktopInstall(WORKBUDDY_PRODUCTS[productId].desktopFolder, { env, roots, exists })
  const overlay = ensureOverlay(productId, { env, managedDir, install: desktop, probeOnly, exists })
  if (overlay.error !== undefined) return { error: overlay.error, stage: 'overlay' }
  // The runtime probe spawns a process, so it runs only once the package and
  // the overlay resolve: a route nobody configured never pays for it.
  const runtime = await resolveNodeRuntime({ override: runtimeOverride, env, probe, versionOf, signal })
  if (runtime.error !== undefined) return { error: runtime.error, stage: 'runtime' }
  // A probe answers servability without a live profile: the config dir is
  // only required when a child is actually launched.
  if (!probeOnly && (configDir === undefined || !isAbsolute(configDir))) return { error: 'no absolute isolated config dir configured', stage: 'config' }
  const tempDir = join(configDir ?? join(managedDir ?? tmpdir(), 'workbuddy-probe'), 'tmp')
  if (!probeOnly) {
    try { mkdirSync(tempDir, { recursive: true }) } catch (error) {
      return { error: `could not create the isolated config directory: ${error?.message ?? error}`, stage: 'config' }
    }
  }
  return { runtime, install, overlay, configDir, tempDir }
}

// Read-only resolvability for the route scan: everything resolveHarnessSetup
// checks, without writing the managed overlay or any directory. Returns the
// harness package version for display, or undefined when the route is not
// servable here.
export async function probeHarnessRoute(productId, { env = process.env, managedDir, versionOf, probe, roots, exists, signal } = {}) {
  const setup = await resolveHarnessSetup(productId, { env, managedDir, versionOf, probe, probeOnly: true, roots, exists, signal })
  if (setup.error !== undefined) return undefined
  return {
    version: setup.install.version ?? 'unknown',
    pinned: setup.install.pinned === true,
    productVersion: setup.overlay.overlay?.productVersion,
    source: setup.install.source,
  }
}


// Environment hygiene for the child, on top of the shared cleanEnv(). Product
// overrides, credentials and sandbox-center variables must never cross into a
// profile they do not belong to; the config dir and the writable temp dir are
// the only product-scoped variables the child gets.
const CHILD_DROP_EXACT = new Set([
  'CODEBUDDY_API_KEY', 'CODEBUDDY_AUTH_TOKEN', 'CODEBUDDY_PROJECT_CONFIG_DIR',
  'CODEBUDDY_CONFIG_DIR',
  'ACC_PRODUCT_CONFIG', 'ACC_PRODUCT_CONFIG_V2', 'ACC_PRODUCT_CONFIG_V3', 'ACC_PRODUCT_CONFIG_PATH',
  'CODEBUDDY_REMOTE_CONFIG_DISABLED', 'SANDBOX_CENTER_IPC_ADDRESS', 'CODEBUDDY_SANDBOX_CENTER_START_MODE',
  'WORKBUDDY_ENABLE_LINUX_SANDBOX_CLI', 'CODEBUDDY_SESSION_SKILL_DIRS', 'CODEBUDDY_API_KEY_DISABLED',
  'CODEBUDDY_INCLUDE_TOPIC_MESSAGE', 'CODEBUDDY_CODE_DISABLE_FILE_CHECKPOINTING', 'ENABLE_LINUX_SANDBOX_CLI',
  'AGENT_HARNESS_PATH_PREFIX', 'ELECTRON_RUN_AS_NODE',
])

export function workbuddyChildEnv(baseEnv, { configDir, tempDir, runtimeEnv = {}, hostVersion } = {}) {
  const env = {}
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    const upper = key.toUpperCase()
    if (CHILD_DROP_EXACT.has(upper)) continue
    if (upper === 'TEMP' || upper === 'TMP' || upper === 'TMPDIR') continue
    env[key] = value
  }
  for (const [key, value] of Object.entries(runtimeEnv)) env[key] = value
  // CODEBUDDY_CONFIG_DIR deliberately does not cross into the child: the
  // harness env validation refuses it, and the child host already hands the
  // isolated config dir to createHarness as its argv. If any leaked from the
  // host's own environment, the drop list above already stripped it.
  env.CODEBUDDY_DISABLE_FILE_LOGS = '1'
  env.CODEBUDDY_DISABLE_SHELL_SNAPSHOT = '1'
  // The harness runtime creates mkdtemp folders at startup; the default TEMP of
  // a service account is not always writable, so the child's scratch space
  // lives inside its own profile.
  env.TEMP = tempDir ?? join(configDir ?? tmpdir(), 'tmp')
  env.TMP = env.TEMP
  // macOS and Linux read TMPDIR first; without it the harness's own mkdtemp
  // falls back to the system temp dir instead of the isolated profile.
  env.TMPDIR = env.TEMP
  // A host behind HTTP(S)_PROXY routes even 127.0.0.1 through the proxy unless
  // loopback is excluded, which would make the dsbot MCP server unreachable
  // from the child and its stdio bridge (#3347).
  const scoped = withLoopbackNoProxy(env)
  // cleanEnv() drops every DSH_ variable, so the version the child reports as
  // its host has to be handed over explicitly.
  if (typeof hostVersion === 'string' && hostVersion !== '') scoped.DSH_VERSION = hostVersion
  return scoped
}
