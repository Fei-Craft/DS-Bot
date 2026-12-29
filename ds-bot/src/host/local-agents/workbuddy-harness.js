// The WorkBuddy harness engine driver: one Node child process per route
// running the official @tencent-ai/agent-harness library in-process
// (workbuddy-child-host.mjs), multiplexing ACP v2 sessions over one stdio
// JSON-RPC wire. Calibrated against the 5.12.3 stage-A transcripts and the
// pinned beta's bundled ACP v2 schema:
//
// - initialize is Harness Protocol v1 (protocolVersion: 1) carrying a fixed
//   ACP v2 agent core; `initialized {}` completes the ready barrier.
// - session/prompt is an acceptance ACK only ({messageId}); the turn's outcome
//   is the terminal state_update idle notification carrying stopReason — the
//   driver waits for it before resolving, which is the turn lifecycle the
//   adapter already expects of kind 'acp'.
// - usage in terminal updates is a cumulative session snapshot, not a delta;
//   frames must never be summed across a turn.
// - mode/sandbox are session config options (category mode/sandbox, type
//   select); when the agent does not advertise them as selects the driver
//   guesses nothing, and a preset that cannot be applied blocks the turn
//   instead of silently running wider.
// - elicitation/create has no user UI in this adapter surface yet, so it is
//   answered with action cancel — explicit, never silently accepted.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanEnv, spawnAgent, terminateChild, PROBE_FORCE_KILL_AFTER_MS } from './discover.js'
import { EventQueue, JsonRpcPeer, wireProcess } from './jsonrpc.js'
import { MODES } from './engines.js'
import { stdioBridgePath } from './mcp-bridge.js'
import { workbuddyChildEnv, resolveHarnessSetup } from './workbuddy.js'

const modeRefused = (name, preset) => Object.assign(new Error(`${name} did not switch to a ${preset} mode, so the turn did not start. Pick a permission preset for this Session.`), { code: 'LOCAL_AGENT_MODE' })
const MCP_SERVER = 'dsbot'
const IDLE_CLOSE_MS = 10 * 60_000
const CLOSE_TIMEOUT_MS = 15_000
const OPEN_TIMEOUT_MS = 60_000
const RESUME_TIMEOUT_MS = 30_000
const CANCEL_ACK_TIMEOUT_MS = 10_000
const DEFAULT_FORCE_KILL_AFTER_MS = 5_000
const POST_KILL_CLOSE_MS = 250
const AUTH_ERROR = /auth|login|signin|401|403/i
const TIMEOUT_ERROR = /timed out|timeout/i
const CHANGE_KINDS = new Set(['edit', 'execute', 'delete', 'move', 'create'])
const extractedHosts = new Map()

// Standalone Node (e.g. DSH_WORKBUDDY_NODE) cannot read scripts inside
// Electron's app.asar archive: extract the single-file child host once per
// process into a private 0700 temp directory, matching stdioBridgePath().
function extractChildHostPath(source) {
  if (!/\.asar[\\/]/u.test(source)) return source
  const cached = extractedHosts.get(source)
  if (cached !== undefined && existsSync(cached)) return cached
  const dir = mkdtempSync(join(tmpdir(), 'dsb-wb-host-'))
  try { chmodSync(dir, 0o700) } catch {}
  const target = join(dir, 'workbuddy-child-host.mjs')
  writeFileSync(target, readFileSync(source), { flag: 'wx', mode: 0o600 })
  extractedHosts.set(source, target)
  process.once('exit', () => { try { rmSync(dir, { recursive: true, force: true }) } catch {} })
  return target
}

function closeChild(child, { forceKillAfterMs } = {}) {
  if (child === undefined || child === null) return undefined
  if (child.exitCode != null || child.signalCode != null) return undefined
  terminateChild(child, forceKillAfterMs === undefined ? undefined : { forceKillAfterMs })
  if (child.exitCode != null || child.signalCode != null) return undefined
  if (typeof child.once !== 'function' || !Number.isSafeInteger(child.pid) || child.pid <= 0) return undefined
  const killAfterMs = forceKillAfterMs === undefined ? DEFAULT_FORCE_KILL_AFTER_MS : Math.max(0, forceKillAfterMs)
  const maxWaitMs = killAfterMs + POST_KILL_CLOSE_MS
  return new Promise((resolveExit) => {
    let settled = false
    let timer
    const finish = () => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      child.off?.('exit', finish)
      child.off?.('close', finish)
      child.off?.('error', finish)
      resolveExit()
    }
    child.once('exit', finish)
    child.once('close', finish)
    child.once('error', finish)
    timer = setTimeout(finish, maxWaitMs)
    timer.unref?.()
    if (child.exitCode != null || child.signalCode != null) finish()
  })
}

function positiveInt(value) {
  return Number.isSafeInteger(value) && value > 0 ? value : undefined
}

// A usage payload as the adapter expects it. v2 terminal usage is a cumulative
// snapshot of the session, so only the turn's own final frame is ever emitted;
// nothing sums it with other frames.
export const usageOf = (usage, calls) => {
  if (typeof usage?.inputTokens !== 'number' && typeof usage?.outputTokens !== 'number') return undefined
  const read = usage.cachedReadTokens ?? 0
  const write = usage.cachedWriteTokens ?? 0
  const input = usage.inputTokens ?? 0
  const output = usage.outputTokens ?? 0
  const separate = typeof usage.totalTokens === 'number' && read + write > 0 && usage.totalTokens >= input + read + write + output
  const resolvedCalls = positiveInt(calls) ?? positiveInt(usage.calls)
  return {
    inputTokens: !separate && read + write <= input ? input - read - write : input,
    outputTokens: output,
    ...(read > 0 ? { cacheReadTokens: read } : {}),
    ...(write > 0 ? { cacheWriteTokens: write } : {}),
    ...(usage.thoughtTokens ? { reasoningTokens: usage.thoughtTokens } : {}),
    ...(resolvedCalls !== undefined && resolvedCalls > 1 ? { calls: resolvedCalls } : {}),
  }
}

const textOf = (content) => {
  if (typeof content?.text === 'string') return content.text
  if (Array.isArray(content)) return content.map(block => (typeof block?.text === 'string' ? block.text : '')).join('')
  return ''
}

const inputOf = call => {
  const input = call?.rawInput ?? call?.input
  return input !== null && typeof input === 'object' ? input : {}
}

const nonEmptyStrings = (...values) => values
  .filter(value => typeof value === 'string' && value.trim() !== '')
  .map(value => value.trim())

const uniqueNonEmpty = (...values) => {
  const unique = [...new Set(nonEmptyStrings(...values))]
  return unique.length === 0 ? undefined : unique.length === 1 ? unique[0] : null
}

const callMcpServerNames = (call, input, args) => nonEmptyStrings(
  input.ServerName,
  input.serverName,
  input.mcpServer,
  input.providerIdentifier,
  args.ServerName,
  args.serverName,
  args.mcpServer,
  args.providerIdentifier,
  call?._meta?.mcpServer,
  call?._meta?.serverName,
)

const metaServerNames = call => nonEmptyStrings(call?._meta?.mcpServer, call?._meta?.serverName)

const configOptionKey = entry => entry?.category ?? entry?.configId ?? entry?.id

function currentModelOf(options) {
  if (!Array.isArray(options)) return undefined
  const value = options.find(entry => configOptionKey(entry) === 'model')?.currentValue
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
}

function mergeConfigOptions(previous, incoming) {
  if (!Array.isArray(incoming) || incoming.length === 0) return Array.isArray(previous) ? previous : []
  const isComplete = incoming.some(entry => configOptionKey(entry) === 'model')
    && incoming.some(entry => configOptionKey(entry) === 'mode')
  if (isComplete || !Array.isArray(previous) || previous.length === 0) return incoming
  const replacements = new Map()
  const anonymous = []
  for (const entry of incoming) {
    const key = configOptionKey(entry)
    if (key === undefined) anonymous.push(entry)
    else replacements.set(key, entry)
  }
  const prevModel = currentModelOf(previous)
  const incomingModel = currentModelOf(incoming)
  // `thought_level` belongs to the active model: a model switch whose config
  // update omits `thought_level` drops the previous model's thinking levels.
  const dropPriorThought = incomingModel !== undefined
    && prevModel !== undefined
    && incomingModel !== prevModel
    && !replacements.has('thought_level')
  const seen = new Set()
  const merged = []
  for (const entry of previous) {
    const key = configOptionKey(entry)
    if (dropPriorThought && key === 'thought_level') continue
    if (key !== undefined && replacements.has(key)) {
      if (!seen.has(key)) {
        seen.add(key)
        merged.push(replacements.get(key))
      }
    } else {
      merged.push(entry)
    }
  }
  for (const [key, entry] of replacements) {
    if (!seen.has(key)) merged.push(entry)
  }
  return anonymous.length > 0 ? [...merged, ...anonymous] : merged
}

// v2 tool calls carry a programmatic `name`; v1 CLIs often only titled them.
// Align strictly with AcpEngine's ownToolCall: reject state-changing kinds,
// require `name`/`toolName` to agree when both are present, and require every
// present server identity field to match `dsbot` (never allowing conflicting
// server names to auto-approve non-dsbot tool calls).
const ownToolCall = (call) => {
  if (CHANGE_KINDS.has(call?.kind)) return false
  const resolvedName = uniqueNonEmpty(call?.name, call?.toolName)
  if (resolvedName === null) return false
  const name = resolvedName ?? ''
  const input = inputOf(call)
  const args = call?.args !== null && typeof call?.args === 'object' ? call.args : {}
  if (name === 'call_mcp_tool' || name === 'use_mcp_tool') {
    const serverNames = callMcpServerNames(call, input, args)
    return serverNames.length > 0 && serverNames.every(value => value === MCP_SERVER)
  }
  const metaServers = metaServerNames(call)
  if (metaServers.some(value => value !== MCP_SERVER)) return false
  if (callMcpServerNames(call, input, args).some(value => value !== MCP_SERVER)) return false
  return metaServers.includes(MCP_SERVER)
    || name.startsWith(`mcp__${MCP_SERVER}__`)
    || name.startsWith(`mcp_${MCP_SERVER}_`)
    || name.startsWith(`${MCP_SERVER}__`)
    || name.startsWith(`${MCP_SERVER}:`)
    || name.startsWith(`${MCP_SERVER}/`)
    || name.startsWith(`${MCP_SERVER} `)
}

function describeCall(call) {
  const title = typeof call?.title === 'string' && call.title.trim() !== '' ? call.title.trim() : undefined
  if (title !== undefined) return title
  const input = inputOf(call)
  const command = typeof input.command === 'string' ? input.command : typeof input.cmd === 'string' ? input.cmd : undefined
  if (command !== undefined) return command
  const name = typeof call?.name === 'string' && call.name !== '' ? call.name : undefined
  return name ?? 'tool call'
}

function detailText(call, action) {
  const input = inputOf(call)
  try {
    const serialized = JSON.stringify(input)
    if (serialized !== '{}' && serialized !== undefined && !serialized.includes(action)) return serialized
  } catch {}
  return undefined
}

// Merges upsert patches of one tool call: omitted fields stay, null clears,
// concrete values replace — the v2 upsert semantics.
function mergeCall(known, update) {
  const base = known === undefined ? {} : { ...known }
  for (const [key, value] of Object.entries(update)) {
    if (key === 'sessionUpdate') continue
    if (value === null) delete base[key]
    else base[key] = value
  }
  return base
}

function configEntryOf(options, category) {
  for (const entry of options ?? []) {
    if (entry === null || typeof entry !== 'object') continue
    const entryCategory = entry.category ?? undefined
    const id = String(entry.configId ?? entry.id ?? '')
    if (entryCategory === category || (entryCategory === undefined && id === category)) return entry
  }
  return undefined
}

// The select values of one config category, flattened out of the grouped or
// ungrouped options shape. A non-select type yields nothing: a custom payload
// the client cannot interpret must never be guessed at.
function selectValuesOf(entry) {
  if (entry?.type !== 'select') return []
  const out = []
  for (const item of entry.options ?? []) {
    if (item === null || typeof item !== 'object') continue
    if (Array.isArray(item.options)) {
      for (const inner of item.options) {
        if (typeof inner?.value === 'string') out.push({ value: inner.value, name: inner.name ?? inner.value })
      }
    } else if (typeof item.value === 'string') {
      out.push({ value: item.value, name: item.name ?? item.value })
    }
  }
  return out
}

function selectValuesFlattened(entry) {
  return selectValuesOf(entry).map(option => option.value)
}

function serversFor(mcp, mode, bridgePath) {
  if (mcp === undefined || mode === 'none') return []
  if (mode === 'stdio') {
    return [{
      type: 'stdio',
      name: MCP_SERVER,
      command: process.execPath,
      args: [bridgePath],
      env: [
        { name: 'ELECTRON_RUN_AS_NODE', value: '1' },
        { name: 'DSBOT_MCP_URL', value: mcp.url },
        { name: 'DSBOT_MCP_TOKEN', value: mcp.token },
      ],
    }]
  }
  return [{ type: 'http', name: MCP_SERVER, url: mcp.url, headers: [{ name: 'Authorization', value: `Bearer ${mcp.token}` }] }]
}

function acpPrompt(blocks) {
  const out = []
  for (const block of blocks) {
    if (block.type === 'image') {
      out.push({ type: 'image', mimeType: block.mimeType ?? block.mediaType ?? 'image/png', data: block.data })
    } else if ((block.text ?? '') !== '') {
      out.push({ type: 'text', text: block.text })
    }
  }
  return out.length > 0 ? out : [{ type: 'text', text: '' }]
}

export class WorkbuddyHarnessEngine {
  constructor(route, engine, deps = {}) {
    this.route = route
    this.engine = engine
    this.deps = deps
    this.name = engine?.name ?? route
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    this.epoch = 0
    this.sessions = new Map()
    this.activeProbes = 0
    // `acpSessionId -> peer` for session/close requests whose confirmation never
    // arrived while that child stayed alive: a late close could still detach the
    // id on this peer, so resumeSession must not reuse it there.
    this.unconfirmedCloses = new Map()
    // `acpSessionId -> { peer, promise }` for wire-level session/close RPCs still
    // awaiting confirmation independently of any caller timeout, so late replies
    // clear `unconfirmedCloses` and concurrent close/forget calls deduplicate.
    this.inFlightCloses = new Map()
    this.catalog = deps.catalog ?? { listed: { modes: [], configOptions: [], models: [] }, writeEpoch: 0, invalidateEpoch: 0 }
    this.listed = this.catalog.listed
    this.commands = new Map()
    this.caps = {}
    this.lastStderrText = ''
    this.idleTimer = undefined
    this.defaultEfforts = deps.defaultEfforts ?? new Map()
    this.sessionEfforts = deps.sessionEfforts ?? new Map()
    this.cancelAckTimeoutMs = deps.cancelAckTimeoutMs ?? CANCEL_ACK_TIMEOUT_MS
    this.closeTimeoutMs = deps.closeTimeoutMs ?? CLOSE_TIMEOUT_MS
    // Injection points for tests: spawn a fake harness instead of resolving the
    // production setup. `spawnChild(file, args, options)` must return a child.
    this.spawnChild = deps.spawnChild ?? spawnAgent
    this.resolveSetup = deps.resolveSetup ?? resolveHarnessSetup
    this.childHostPath = deps.childHostPath ?? fileURLToPath(new URL('./workbuddy-child-host.mjs', import.meta.url))
  }

  knownCommands() {
    if (this.commands.size > 0) return [...this.commands.values()].at(-1)
    return this.catalog.commands
  }

  spawnIsolatedWorker() {
    const catalogClone = {
      ...this.catalog,
      listed: {
        modes: [...(this.catalog.listed?.modes ?? [])],
        configOptions: [...(this.catalog.listed?.configOptions ?? [])],
        models: [...(this.catalog.listed?.models ?? [])],
      },
      commands: this.catalog.commands ? [...this.catalog.commands] : undefined,
    }
    const worker = new WorkbuddyHarnessEngine(this.route, this.engine, {
      ...this.deps,
      idleCloseMs: 0,
      catalog: catalogClone,
    })
    const known = this.knownCommands()
    if (known !== undefined) worker.commands.set('__inherited__', [...known])
    return worker
  }

  toolRunning(session) {
    return (session?.toolCalls?.size ?? 0) > 0
  }

  hasPendingCancel(session) {
    return session?.promptTurn?.cancelled === true
  }

  // -------------------------------------------------------------------------
  // Child lifecycle. One child per engine; it multiplexes every session of
  // this route. The runtime, package, overlay and config dir are all resolved
  // lazily so route registration never starts a process.
  async ensureSetup() {
    if (this.deps.setup !== undefined) return this.deps.setup
    const spec = this.engine
    const home = this.deps.home
    const managedDir = typeof home === 'string' && home !== '' ? resolve(home, 'local-agents') : undefined
    const configDir = spec.configDir ?? (managedDir === undefined ? undefined : join(managedDir, 'workbuddy-profiles', spec.id))
    const setup = await this.resolveSetup(spec.productId, {
      managedDir,
      configDir,
      runtimeOverride: spec.runtime,
      packageOverride: spec.harnessPackage,
    })
    if (setup.error !== undefined) {
      throw Object.assign(new Error(`${spec.name}: ${setup.error}`), { code: 'LOCAL_AGENT_SETUP' })
    }
    return setup
  }

  async ensure() {
    if (this.starting !== undefined) return this.starting
    if (this.peer !== undefined && this.peer.closeError === undefined) return this.peer
    const starting = this.startPeer(this.epoch)
    this.starting = starting
    try {
      return await starting
    } finally {
      if (this.starting === starting) this.starting = undefined
    }
  }

  async startPeer(epoch = this.epoch) {
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    const setup = await this.ensureSetup()
    if (epoch !== this.epoch) {
      throw Object.assign(new Error(`${this.name} closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    const childHost = extractChildHostPath(resolve(this.childHostPath))
    const args = [
      childHost,
      setup.install.packageRoot,
      setup.overlay.path ?? '-',
      setup.configDir,
    ]
    // A configured overlay stays a path; a derived-in-memory overlay is written
    // to the managed dir by ensureOverlay whenever managedDir is present. When
    // there is no managed dir the overlay object goes to a temp file inside the
    // config dir — the child reads a file either way.
    if (setup.overlay.path === undefined) {
      const inline = resolve(setup.configDir, 'product-overlay.json')
      writeFileSync(inline, `${JSON.stringify(setup.overlay.overlay, null, 2)}\n`)
      args[2] = inline
    }
    const baseEnv = cleanEnv()
    const env = workbuddyChildEnv(baseEnv, {
      configDir: setup.configDir,
      tempDir: setup.tempDir,
      runtimeEnv: setup.runtime.envPrefix ?? {},
      hostVersion: this.deps.hostVersion ?? process.env.DSH_VERSION,
    })
    const child = this.spawnChild(setup.runtime.file, args, {
      env,
      cwd: setup.configDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    })
    this.child = child
    this.lastStderrText = ''
    child.stderr?.setEncoding?.('utf8')
    child.stderr?.on('data', (chunk) => {
      this.lastStderrText = (this.lastStderrText + String(chunk)).slice(-8000)
      this.deps.onStderr?.(String(chunk))
    })
    const peer = new JsonRpcPeer((message, onWritten) => {
      if (child.stdin.destroyed || child.stdin.writableEnded || !child.stdin.writable) {
        if (onWritten !== undefined) throw Object.assign(new Error(`${this.name} stdin is closed`), { code: 'LOCAL_AGENT_EXIT' })
        return
      }
      child.stdin.write(`${JSON.stringify(message)}\n`, (err) => {
        onWritten?.(err ? Object.assign(new Error(`${this.name} write failed: ${err.message}`), { code: 'LOCAL_AGENT_EXIT', cause: err }) : undefined)
      })
    })
    wireProcess(child, peer)
    peer.requestHandler = (method, params) => this.onRequest(method, params, peer)
    peer.notificationHandler = (method, params) => this.onNotice(method, params, peer)
    const closed = new Promise((resolveExit) => {
      let settled = false
      let exitInfo
      let drainTimer
      const finish = (info) => {
        if (settled) return
        settled = true
        clearTimeout(drainTimer)
        resolveExit(info)
      }
      child.once('error', error => finish({ error }))
      child.once('exit', (code, signal) => {
        exitInfo = { code, signal }
        drainTimer = setTimeout(() => finish(exitInfo), POST_KILL_CLOSE_MS)
        drainTimer.unref?.()
      })
      child.once('close', (code, signal) => {
        finish(exitInfo ?? { code, signal })
      })
    })
    peer.exitPromise = closed
    closed.then(({ code, signal, error: spawnError }) => {
      const error = Object.assign(
        new Error(spawnError === undefined
          ? `${this.name} exited${code != null ? ` with code ${code}` : ''}${signal ? ` (${signal})` : ''}`
          : `${this.name} could not start: ${spawnError.message}`),
        { code: 'LOCAL_AGENT_EXIT' },
      )
      peer.close(error)
      if (this.peer === peer) {
        clearTimeout(this.idleTimer)
        this.idleTimer = undefined
        this.peer = undefined
        this.child = undefined
        for (const session of this.sessions.values()) {
          session.dead = true
          session.push({ type: 'error', error })
        }
      }
    })
    this.peer = peer

    try {
      const readyPeer = await this.initializePeer(peer, setup)
      if (epoch !== this.epoch) {
        throw Object.assign(new Error(`${this.name} closed`), { code: 'LOCAL_AGENT_EXIT' })
      }
      return readyPeer
    } catch (error) {
      if (this.peer === peer) {
        this.peer = undefined
        this.child = undefined
      }
      peer.close(error)
      terminateChild(child, { forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS })
      throw error
    }
  }

  async initializePeer(peer, setup) {
    // Handshake: Harness Protocol v1 initialize, then the initialized barrier,
    // then a product identity cross-check against the overlay the child booted
    // with. A mismatched product means the desktop install or the overlay is
    // not what this route claims to be, and failing closed is the only honest
    // answer.
    const initialize = await peer.request('initialize', {
      protocolVersion: 1,
      clientInfo: { name: 'ds-bot', title: 'DS Bot', version: this.deps.hostVersion ?? '1.0.0' },
      capabilities: {
        agent: {
          elicitation: { form: {}, url: {} },
        },
      },
    }, { timeout: OPEN_TIMEOUT_MS })
    if (initialize?.protocolVersion !== 1) {
      throw Object.assign(new Error(`${this.name} answered initialize with protocolVersion ${JSON.stringify(initialize?.protocolVersion)}; the WorkBuddy harness must speak Harness Protocol v1`), { code: 'LOCAL_AGENT_PROTOCOL' })
    }
    const imgCap = initialize?.capabilities?.agent?.session?.prompt?.image
    this.caps.image = imgCap !== undefined && imgCap !== null && imgCap !== false
    this.caps.deleteSession = initialize?.capabilities?.agent?.session?.delete != null
    const forkCap = initialize?.capabilities?.agent?.session?.fork
    this.caps.forkSession = forkCap !== undefined && forkCap !== null && forkCap !== false
    this.forkSupported = this.caps.forkSession
    this.caps.mcp = initialize?.capabilities?.agent?.session?.mcp ?? {}
    const hasHttp = this.caps.mcp.http != null && this.caps.mcp.http !== false
    const hasStdio = this.caps.mcp.stdio != null && this.caps.mcp.stdio !== false
    this.caps.mcpMode = hasHttp ? 'http' : hasStdio ? 'stdio' : 'none'
    this.authMethods = Array.isArray(initialize?.authMethods) ? initialize.authMethods : []
    peer.notify('initialized', {})
    const product = await peer.request('product/read', {}, { timeout: 30_000 }).catch(() => undefined)
    if (product !== undefined && product?.state === 'ready') {
      const expected = setup.overlay.overlay ?? {}
      const actual = product.applicationName ?? product.productName
      const wanted = expected.applicationName ?? expected.productName
      if (wanted !== undefined && actual !== undefined && String(actual).toLowerCase() !== String(wanted).toLowerCase()) {
        throw Object.assign(new Error(`${this.name} boots as ${actual}, not ${wanted}: the product overlay does not match this route`), { code: 'LOCAL_AGENT_PROTOCOL' })
      }
    }
    return peer
  }

  lastStderr() {
    return this.lastStderrText
  }

  // -------------------------------------------------------------------------
  // Session registry shared by notices and reverse requests.
  sessionFor(dshSessionId) {
    const key = String(dshSessionId)
    const queue = new EventQueue()
    const session = {
      dshSessionId: key,
      acpSessionId: undefined,
      dead: false,
      modes: [],
      configOptions: [],
      toolCalls: new Map(),
      reportedToolCalls: new Set(),
      failedToolCalls: new Set(),
      running: false,
      push: event => queue.push(event),
      next: () => queue.next(),
      drainQueue: () => queue.drain(),
    }
    this.sessions.set(key, session)
    return session
  }

  findSession(acpSessionId, peer) {
    return [...this.sessions.values()].find(entry => entry.acpSessionId === acpSessionId && (peer === undefined || entry._peer === undefined || entry._peer === peer))
  }

  // -------------------------------------------------------------------------
  // Agent -> client notifications. Everything the wire reports about a session
  // is normalized into the adapter's event vocabulary here.
  onNotice(method, params, peer = this.peer) {
    if (params?.update?.sessionUpdate === 'available_commands_update') {
      const names = (params.update.availableCommands ?? []).map(command => command?.name).filter(Boolean)
      this.commands.set(params.sessionId, names)
      this.catalog.commands = names
    }
    const session = this.findSession(params?.sessionId, peer)
    if (session === undefined) return
    if (session.promptTurn?.cancelled && method === 'session/update') {
      // A cancelled turn's trailing output frames are dropped, except:
      // - terminal idle (needed to settle the waiting prompt),
      // - config_option_update (must keep mode/sandbox cache synced so the next
      //   turn's fail-closed holdMode() never trusts stale config),
      // - terminal tool_call_update (must clear session.toolCalls so
      //   toolRunning() never wedges).
      const update = params?.update ?? {}
      if (update.sessionUpdate === 'config_option_update') {
        if (Array.isArray(update.configOptions)) {
          session.configOptions = mergeConfigOptions(session.configOptions, update.configOptions)
          this.rememberConfig(update.configOptions)
        }
        return
      }
      if (update.sessionUpdate === 'tool_call_update') {
        const id = update.toolCallId
        if (id !== undefined && (update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled')) {
          session.toolCalls.delete(id)
        }
        return
      }
      if (update.sessionUpdate !== 'state_update' || update.state !== 'idle') return
    }
    if (method !== 'session/update') return
    const update = params?.update ?? {}
    if (session.running && typeof update.sessionUpdate === 'string') session.promptTurn?.onProgress?.()
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        session.push({ type: 'text', text: textOf(update.content) })
        break
      case 'agent_thought_chunk':
        session.push({ type: 'thought', text: textOf(update.content) })
        break
      // Complete-message upserts repeat already-streamed chunks; the adapter
      // renders deltas, so only sessions that never streamed need these. v2
      // marks replay distinctly through the message identity; live turns in
      // this driver always stream chunks, so upserts are folded into nothing.
      case 'agent_message':
      case 'user_message':
      case 'user_message_chunk':
        break
      case 'tool_call':
      case 'tool_call_update': {
        const id = update.toolCallId
        const known = id === undefined ? undefined : session.toolCalls.get(id)
        const call = mergeCall(known, update)
        const terminal = update.status === 'completed' || update.status === 'failed' || update.status === 'cancelled'
        if (id !== undefined) {
          if (terminal) {
            session.toolCalls.delete(id)
            if (update.status === 'failed') session.failedToolCalls.add(id)
          } else {
            session.toolCalls.set(id, call)
          }
        }
        if (update.sessionUpdate === 'tool_call') {
          const action = describeCall(call)
          session.push({ type: 'activity', text: `▸ ${action}`, team: ownToolCall(call) })
        } else if (terminal && update.status === 'failed') {
          session.push({ type: 'activity', text: `✕ ${describeCall(call)}`, team: ownToolCall(call) })
        }
        break
      }
      case 'plan': {
        const entries = (update.entries ?? []).map(entry => `☐ ${entry?.content ?? entry?.title ?? ''}`).filter(line => line !== '☐ ')
        if (entries.length > 0) session.push({ type: 'thought', text: `\n${entries.join('\n')}\n` })
        break
      }
      case 'usage_update':
        session.push({ type: 'context', used: update.used, ...(typeof update.size === 'number' ? { size: update.size } : {}) })
        break
      case 'state_update':
        this.onStateUpdate(session, update)
        break
      case 'config_option_update': {
        if (Array.isArray(update.configOptions)) {
          session.configOptions = mergeConfigOptions(session.configOptions, update.configOptions)
          this.rememberConfig(update.configOptions)
          // A session that leaves its configured permission preset mid-turn
          // has the turn stopped, not run on wider than the Session allows.
          if (session.running && session.promptTurn?.cancelled !== true && !this.modeHeld(session)) {
            this.cancel(session)
            session.push({ type: 'error', error: modeRefused(this.name, session.requiredPreset?.() ?? session.preset) })
          }
        }
        break
      }
      case 'compaction_update':
        session.push({ type: 'compaction', status: update.status === 'completed' ? 'completed' : update.status === 'started' || update.status === 'in_progress' ? 'started' : 'failed' })
        break
      default:
        break
    }
  }

  // The terminal idle of a foreground turn settles the prompt promise the
  // adapter is awaiting. stopReason 'cancelled' stays a normal end here — the
  // abort path in the adapter finishes the stream itself.
  onStateUpdate(session, update) {
    const turn = session.promptTurn
    if (update.state === 'idle') {
      session.toolCalls.clear()
      const attachment = update._meta?.['codebuddy.ai/sessionAttachment']
      const detached = attachment?.state === 'detached'
      // Detach notices can arrive while idle or after a cancel, not only on a
      // live uncancelled turn; always retire the local session entry so no
      // zombie attachment lingers on the shared child.
      if (detached) {
        session.dead = true
        if (this.sessions.get(String(session.dshSessionId)) === session) {
          this.sessions.delete(String(session.dshSessionId))
        }
        this.rearmIdleClose()
      }
      if (turn !== undefined) {
        if (!turn.cancelled) {
          const rawCalls = positiveInt(update.usage?.calls) ?? positiveInt(update.usage?.requests)
          const snapshot = usageOf(update.usage, rawCalls)
          let usage
          if (snapshot !== undefined) {
            if (session.usageBaselineUnknown === true) {
              // A resumed conversation's first terminal frame counts every
              // turn since it was saved, none of which this process saw: adopt
              // it as the baseline rather than report a one-turn spike.
              session.usageBaselineUnknown = false
              session.usageBaseline = snapshot
              if (rawCalls !== undefined) session.usageBaselineCalls = rawCalls
            } else {
              usage = this.usageDelta(session, snapshot, rawCalls)
            }
          }
          const stopReason = update.stopReason ?? 'end_turn'
          if (detached) {
            session.push({
              type: 'error',
              error: Object.assign(new Error(`the WorkBuddy session detached (${attachment.reason ?? 'unknown reason'}); sign-in state may have changed`), { code: 'LOCAL_AGENT_SESSION_LOST' }),
            })
          } else {
            session.push({ type: 'done', reason: stopReason, ...(usage ? { usage } : {}) })
          }
        }
        turn.settle?.()
        if (session.promptTurn === turn) {
          session.promptTurn = undefined
          session.running = false
        }
      }
      return
    }
    if (update.state === 'requires_action' && session.running) session.promptTurn?.onProgress?.()
  }

  // -------------------------------------------------------------------------
  // Agent -> client requests: permission prompts bridge to the approval tool;
  // elicitations are answered with an explicit cancel because this adapter
  // surface has no user form yet — accepting nothing is the fail-closed shape.
  onRequest(method, params, peer = this.peer) {
    if (method === 'elicitation/create') {
      this.deps.onElicitation?.(params)
      return Promise.resolve({ action: 'cancel' })
    }
    if (method !== 'session/request_permission') {
      return Promise.reject({ code: -32601, message: `method not found: ${method}` })
    }
    const session = this.findSession(params?.sessionId, peer)
    if (session === undefined) return Promise.reject({ code: -32603, message: 'unknown session' })
    if (session.promptTurn?.cancelled === true) return Promise.resolve({ outcome: { outcome: 'cancelled' } })
    if (session.running && !session.promptTurn?.cancelled) session.promptTurn?.onProgress?.()
    const options = (params?.options ?? []).map(option => ({ optionId: option.optionId, name: option.name, kind: option.kind }))
    const subject = params?.subject
    let call
    if (subject?.type === 'tool_call' && subject.toolCall !== undefined) {
      const id = subject.toolCall.toolCallId
      const known = id === undefined ? undefined : session.toolCalls.get(id)
      call = mergeCall(known, subject.toolCall)
    } else if (subject?.type === 'command' && typeof subject.command === 'string') {
      call = { title: subject.command, kind: 'execute', rawInput: { command: subject.command, cwd: subject.cwd } }
    } else {
      // A subject shape the schema marks as custom, or no subject at all: the
      // approval card still carries the request's own title, and nothing of it
      // is guessed into a tool call.
      call = { title: typeof params?.title === 'string' ? params.title : 'permission request', kind: 'other', rawInput: {} }
    }
    const once = ownToolCall(call) ? options.find(option => option.kind === 'allow_once') : undefined
    if (once !== undefined) return Promise.resolve({ outcome: { outcome: 'selected', optionId: once.optionId } })
    const action = describeCall(call)
    const evidence = JSON.stringify({ title: params?.title, description: params?.description ?? undefined, call })
    return new Promise((resolvePromise) => {
      const id = `perm-${Math.random().toString(36).slice(2)}`
      const reply = (optionId) => {
        if (optionId === null) resolvePromise({ outcome: { outcome: 'cancelled' } })
        else {
          if (options.some(option => option.optionId === optionId && option.kind?.startsWith('allow'))
            && !['read', 'search', 'think'].includes(call.kind)) session.cwd = undefined
          resolvePromise({ outcome: { outcome: 'selected', optionId } })
        }
      }
      session.push({
        type: 'permission', id, reply, cwd: session.cwd,
        action,
        detail: detailText(call, action),
        evidence,
        options,
        changes: CHANGE_KINDS.has(call.kind),
      })
    })
  }

  // -------------------------------------------------------------------------
  // Session config: mode/sandbox/thought_level/model through the v2 config
  // options surface.
  rememberConfig(configOptions) {
    if (!Array.isArray(configOptions)) return
    for (const entry of configOptions) {
      const category = entry?.category
      if (category === 'mode' || category === 'sandbox') {
        const existing = this.listed.configOptions.filter(item => (item?.category) !== category)
        this.listed.configOptions = [...existing, entry]
      } else if (!this.listed.configOptions.some(item => (item?.configId ?? item?.id) === (entry?.configId ?? entry?.id))) {
        this.listed.configOptions = [...this.listed.configOptions, entry]
      }
    }
    const modes = selectValuesOf(configEntryOf(configOptions, 'mode'))
    if (modes.length > 0) this.listed.modes = modes.map(option => ({ id: option.value, name: option.name }))
  }

  // Whether the session's mode config can hold the preset at all. Only the
  // mode category counts: the sandbox select is a separate axis whose values
  // happen to share names with modes, and guessing that a sandbox value
  // satisfies a permission preset is exactly the accidental coupling the
  // fail-closed contract rules out. When the mode surface is missing or not a
  // readable select, the preset cannot be confirmed — full stop.
  modeTarget(session, preset) {
    const wanted = MODES[preset]?.acp ?? []
    if (wanted.length === 0) return undefined
    const entry = configEntryOf(session.configOptions ?? [], 'mode')
    const values = selectValuesFlattened(entry)
    if (values.length === 0) return undefined
    const hit = wanted.find(id => values.includes(id))
    if (hit === undefined) return undefined
    return { category: 'mode', configId: String(entry.configId ?? entry.id ?? 'mode'), value: hit, entry }
  }

  currentModeValue(session) {
    const entry = configEntryOf(session.configOptions ?? [], 'mode')
    if (entry?.type === 'select' && typeof entry.currentValue === 'string') return { category: 'mode', configId: String(entry.configId ?? entry.id ?? 'mode'), value: entry.currentValue }
    return undefined
  }

  // Terminal usage frames are cumulative session snapshots, while the adapter
  // aggregates each turn's `done.usage` additively. Subtract the session's
  // previous cumulative baseline so later turns report only their own delta;
  // if a snapshot resets below baseline (e.g. after compaction), treat the
  // fresh snapshot as the new baseline.
  usageDelta(session, snapshot, rawCalls) {
    const prev = session.usageBaseline
    const prevCalls = session.usageBaselineCalls
    session.usageBaseline = snapshot
    if (rawCalls !== undefined) session.usageBaselineCalls = rawCalls
    if (prev === undefined) return snapshot
    const deltaField = (key) => {
      const cur = snapshot[key] ?? 0
      const old = prev[key] ?? 0
      return cur >= old ? cur - old : cur
    }
    const inputTokens = deltaField('inputTokens')
    const outputTokens = deltaField('outputTokens')
    const cacheReadTokens = deltaField('cacheReadTokens')
    const cacheWriteTokens = deltaField('cacheWriteTokens')
    const reasoningTokens = deltaField('reasoningTokens')
    const calls = rawCalls !== undefined
      ? (prevCalls !== undefined && rawCalls >= prevCalls ? rawCalls - prevCalls : rawCalls)
      : undefined
    return {
      inputTokens,
      outputTokens,
      ...(cacheReadTokens > 0 ? { cacheReadTokens } : {}),
      ...(cacheWriteTokens > 0 ? { cacheWriteTokens } : {}),
      ...(reasoningTokens > 0 ? { reasoningTokens } : {}),
      ...(calls !== undefined && calls > 1 ? { calls } : {}),
    }
  }

  async setConfigOption(session, configId, value, { signal, type } = {}) {
    signal?.throwIfAborted()
    const peer = session?._peer ?? this.peer
    if (session?.dead === true || peer === undefined || peer.closeError !== undefined || peer !== this.peer) {
      throw Object.assign(new Error(`${this.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    const reply = await peer.request('session/set_config_option', {
      sessionId: session.acpSessionId,
      configId,
      type: type ?? (typeof value === 'boolean' ? 'boolean' : 'id'),
      value,
    }, { timeout: 30_000, signal })
    if (Array.isArray(reply?.configOptions)) {
      session.configOptions = mergeConfigOptions(session.configOptions, reply.configOptions)
      this.rememberConfig(reply.configOptions)
    }
    return reply
  }

  sandboxTarget(session, preset) {
    const entry = configEntryOf(session.configOptions ?? [], 'sandbox')
    if (entry === undefined) return undefined
    // If the harness advertises a sandbox axis with an unrecognized non-boolean
    // shape, fail closed instead of silently skipping sandbox enforcement.
    if (entry.type !== 'boolean') return { unsupported: true, entry }
    const wanted = preset !== 'danger-full-access'
    return { category: 'sandbox', configId: String(entry.configId ?? entry.id ?? 'sandbox'), value: wanted, entry }
  }

  // Applies the explicit permission preset before a turn goes out, failing
  // closed whenever the agent cannot confirm the requested mode or boolean
  // sandbox boundary so a turn never silently runs in a wider mode (e.g. bypass).
  async holdMode(session, signal) {
    const preset = session.requiredPreset?.() ?? session.preset
    if (preset === undefined) return
    const target = this.modeTarget(session, preset)
    if (target === undefined) throw modeRefused(this.name, preset)
    const current = this.currentModeValue(session)
    if (current?.configId !== target.configId || current?.value !== target.value) {
      await this.setConfigOption(session, target.configId, target.value, { signal })
      const applied = configEntryOf(session.configOptions ?? [], target.category)
      const nowValue = typeof applied?.currentValue === 'string' ? applied.currentValue : undefined
      if (nowValue !== target.value) throw modeRefused(this.name, preset)
    }
    const sandbox = this.sandboxTarget(session, preset)
    if (sandbox?.unsupported === true) throw modeRefused(this.name, preset)
    if (sandbox !== undefined && sandbox.entry.currentValue !== sandbox.value) {
      await this.setConfigOption(session, sandbox.configId, sandbox.value, { signal, type: 'boolean' })
      const afterSandbox = configEntryOf(session.configOptions ?? [], 'sandbox')
      if (afterSandbox?.type !== 'boolean' || afterSandbox.currentValue !== sandbox.value) throw modeRefused(this.name, preset)
    }
  }

  modeHeld(session) {
    const preset = session.requiredPreset?.() ?? session.preset
    if (preset === undefined) return true
    const target = this.modeTarget(session, preset)
    const current = this.currentModeValue(session)
    if (target === undefined || current?.configId !== target.configId || current?.value !== target.value) return false
    const sandbox = this.sandboxTarget(session, preset)
    if (sandbox?.unsupported === true) return false
    if (sandbox !== undefined && sandbox.entry.currentValue !== sandbox.value) return false
    return true
  }

  supportsImages(session) {
    if (session !== undefined && session.capsImage !== undefined) return session.capsImage
    return this.caps.image !== false
  }

  // -------------------------------------------------------------------------
  // open/prompt: the adapter-facing lifecycle.
  async open(dshSessionId, openArgs) {
    const { cwd, mcp, resumeId, forkSession = false, resumeOnly = false, preset, model, signal, onAttach } = openArgs
    signal?.throwIfAborted()
    const peer = await this.ensure()
    if (signal?.aborted) {
      this.rearmIdleClose()
      signal.throwIfAborted()
    }
    const session = this.sessionFor(dshSessionId)
    session._peer = peer
    session.preset = preset
    session.requiredPreset = openArgs.requiredPreset
    session.capsImage = this.caps.image
    let mcpAttached = false
    let reply
    let loaded = false
    let forked = false
    const mcpModes = this.mcpModes(mcp)
    try {
      if (resumeId !== undefined && forkSession) {
        // A fork branches into an independent durable session. It must never
        // resume the source id, which would attach both branches to one remote
        // conversation.
        const forkResult = await this.forkConversation(peer, { cwd, mcp, resumeId, mcpModes, signal })
        if (forkResult.supported) {
          reply = forkResult.reply
          forked = true
          mcpAttached = forkResult.mcpAttached
          session.acpSessionId = reply?.sessionId
        } else {
          if (this.caps.forkSession === false || forkResult.error?.code === -32601) this.forkSupported = false
          const fresh = await this.newSession(peer, { cwd, mcp, mcpModes, signal })
          reply = fresh.reply
          mcpAttached = fresh.mcpAttached
          session.acpSessionId = reply?.sessionId
        }
      } else if (resumeId !== undefined) {
        const result = await this.resumeSession(peer, { cwd, mcp, resumeId, resumeOnly, mcpModes, signal })
        reply = result.reply
        loaded = result.loaded
        mcpAttached = result.mcpAttached
        // A real resume keeps the saved id; a fallback after a lost session
        // returns the fresh session's id from session/new.
        session.acpSessionId = loaded ? resumeId : reply?.sessionId
      } else {
        const result = await this.newSession(peer, { cwd, mcp, mcpModes, signal })
        reply = result.reply
        mcpAttached = result.mcpAttached
        session.acpSessionId = reply?.sessionId
      }
    } catch (error) {
      session.dead = true
      if (this.sessions.get(String(dshSessionId)) === session) this.sessions.delete(String(dshSessionId))
      this.rearmIdleClose()
      throw error
    }
    if (session.acpSessionId === undefined || session.acpSessionId === null) {
      session.dead = true
      if (this.sessions.get(String(dshSessionId)) === session) this.sessions.delete(String(dshSessionId))
      this.rearmIdleClose()
      throw Object.assign(new Error(`${this.name} did not return a session id`), { code: 'LOCAL_AGENT_PROTOCOL' })
    }
    session.mcpAttached = mcpAttached
    if (mcp !== undefined) {
      if (mcpAttached) onAttach?.({ peer, worker: this, cliSessionId: session.acpSessionId, mcp, generation: 1 })
      else onAttach?.(undefined)
    }
    session.cwd = cwd
    session.resumed = loaded
    session.forked = forked
    // Turns ran before this process held the conversation; its cumulative usage
    // is not a turn of ours until a later frame shows a delta. A fork inherits
    // the source conversation's history and likewise starts from a baseline.
    session.usageBaselineUnknown = loaded || forked
    if (Array.isArray(reply?.configOptions)) {
      session.configOptions = reply.configOptions
      this.rememberConfig(reply.configOptions)
    }
    // Whether the permission surface can be read at all is decided once per
    // session: a mode or sandbox select with readable values counts, anything
    // else means presets cannot be confirmed on it.
    session.modesAdvertised = ['mode', 'sandbox'].some(category => {
      const entry = configEntryOf(session.configOptions ?? [], category)
      return entry?.type === 'select' && selectValuesFlattened(entry).length > 0
    })
    session.modes = this.listed.modes
    if (Array.isArray(reply?.availableCommands)) {
      const names = reply.availableCommands.map(command => command?.name).filter(Boolean)
      this.commands.set(session.acpSessionId, names)
      this.catalog.commands = names
    }
    const modelEntry = configEntryOf(session.configOptions ?? [], 'model')
    if (modelEntry?.type === 'select' && typeof modelEntry.currentValue === 'string') {
      session.liveModel = modelEntry.currentValue
    }
    const thoughtEntry = configEntryOf(session.configOptions ?? [], 'thought_level')
    if (thoughtEntry?.type === 'select' && typeof thoughtEntry.currentValue === 'string') {
      session.defaultEffort = thoughtEntry.currentValue
    }
    // Everything after the attachment goes through one cleanup: a failure here
    // must leave neither a remote session behind nor an attachment the adapter
    // still believes in.
    try {
      // The preset applies at open time, like v1: a required mode the agent does
      // not take fails before any turn, because the session's own mode may
      // allow more than the Session does. The mode stays held afterwards, and
      // prompt() re-checks it.
      signal?.throwIfAborted()
      await this.holdMode(session, signal)
      // A pinned model the agent does not take fails the turn the same way:
      // answering on another model is not the model the user picked, and a
      // model the agent does not list at all is never silently replaced by the
      // one it happens to run on.
      if (typeof model === 'string' && model !== '' && model !== 'default') {
        const values = modelEntry?.type === 'select' ? selectValuesFlattened(modelEntry) : []
        if (!values.includes(model)) {
          throw Object.assign(new Error(`${this.name} does not serve the model ${model}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
        }
        if (modelEntry.currentValue !== model) {
          const configId = String(modelEntry.configId ?? modelEntry.id ?? 'model')
          try {
            await this.setConfigOption(session, configId, model, { signal })
          } catch (error) {
            if (signal?.aborted || peer.closeError !== undefined) throw error
            throw Object.assign(new Error(`${this.name} did not switch to the model ${model}: ${error?.message ?? error}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
          }
          const after = configEntryOf(session.configOptions ?? [], 'model')
          session.liveModel = typeof after?.currentValue === 'string' ? after.currentValue : session.liveModel
          if (session.liveModel !== model) {
            throw Object.assign(new Error(`${this.name} did not switch to the model ${model}. Pick another model in the Bot's settings.`), { code: 'LOCAL_AGENT_MODEL' })
          }
          const afterThought = configEntryOf(session.configOptions ?? [], 'thought_level')
          session.defaultEffort = afterThought?.type === 'select' && typeof afterThought.currentValue === 'string'
            ? afterThought.currentValue
            : undefined
        }
      }
      this.scheduleIdleClose()
      return session
    } catch (error) {
      const unloaded = await this.closeSession(session, { forget: true }).catch(() => false)
      if (unloaded === true) onAttach?.(undefined, { unloaded: true })
      throw error
    }
  }

  mcpModes(mcp) {
    if (mcp === undefined || this.caps.mcpMode === 'none') return ['none']
    if (this.caps.mcpMode === 'stdio') return ['stdio', 'none']
    return ['http', 'stdio', 'none']
  }

  mcpServers(mcp, mode) {
    return serversFor(mcp, mode, this.deps.stdioBridgePath?.() ?? stdioBridgePath())
  }

  // Send session/new, session/resume, or session/fork with `timeout: 0` and
  // WITHOUT passing caller AbortSignal into peer.request(): timing out or
  // aborting the wire RPC directly drops late replies in JsonRpcPeer and leaks
  // an open remote attachment on the shared child. Instead, race caller abort
  // and local timeout against the wire RPC and close any late attachment in the
  // background.
  async requestOpenRpc(peer, method, params, { timeout, signal, attachedSessionId, forkSourceId } = {}) {
    signal?.throwIfAborted()
    const hasTimeout = typeof timeout === 'number' && Number.isFinite(timeout) && timeout > 0
    const rpcPromise = peer.request(method, params, { timeout: 0 })
    if (signal === undefined && !hasTimeout) return await rpcPromise
    let onAbort
    let timer
    let leftInFlight = false
    const racers = [rpcPromise]
    if (signal !== undefined) {
      racers.push(new Promise((_, reject) => {
        onAbort = () => {
          leftInFlight = true
          reject(signal.reason ?? Object.assign(new Error('aborted'), { name: 'AbortError' }))
        }
        signal.addEventListener('abort', onAbort, { once: true })
      }))
    }
    if (hasTimeout) {
      racers.push(new Promise((_, reject) => {
        timer = setTimeout(() => {
          leftInFlight = true
          reject(new Error(`${method} timed out`))
        }, timeout)
      }))
    }
    try {
      return await Promise.race(racers)
    } catch (error) {
      if (leftInFlight && peer.closeError === undefined) {
        const provisionalResume = attachedSessionId !== undefined && this.unconfirmedCloses.get(attachedSessionId) !== peer
        if (provisionalResume && this.peer === peer) this.unconfirmedCloses.set(attachedSessionId, peer)
        void rpcPromise.then(
          (reply) => {
            if (peer.closeError !== undefined) {
              if (provisionalResume && this.unconfirmedCloses.get(attachedSessionId) === peer) {
                this.unconfirmedCloses.delete(attachedSessionId)
              }
              return
            }
            const leakedId = reply?.sessionId ?? attachedSessionId
            if (typeof leakedId === 'string' && leakedId !== '' && leakedId !== forkSourceId) {
              void this.requestRemoteClose(peer, leakedId).catch(() => {})
            } else if (provisionalResume && this.unconfirmedCloses.get(attachedSessionId) === peer) {
              this.unconfirmedCloses.delete(attachedSessionId)
            }
          },
          () => {
            if (provisionalResume && this.unconfirmedCloses.get(attachedSessionId) === peer) {
              this.unconfirmedCloses.delete(attachedSessionId)
            }
          },
        )
      }
      throw error
    } finally {
      if (timer !== undefined) clearTimeout(timer)
      if (onAbort !== undefined) signal?.removeEventListener('abort', onAbort)
    }
  }

  // Send one deduplicated session/close RPC per (peer, acpSessionId) with
  // timeout: 0 so JsonRpcPeer preserves pending state for slow confirmations.
  // Callers wait only up to timeoutMs; if that expires while the peer is live,
  // the id is recorded in unconfirmedCloses until the underlying RPC confirms
  // (at which point unconfirmedCloses is automatically cleared) or the peer dies.
  async requestRemoteClose(peer, acpSessionId, { session, timeoutMs = this.closeTimeoutMs } = {}) {
    if (acpSessionId === undefined || peer === undefined || peer.closeError !== undefined) {
      if (session !== undefined) session.remoteClosed = true
      if (acpSessionId !== undefined && this.unconfirmedCloses.get(acpSessionId) === peer) {
        this.unconfirmedCloses.delete(acpSessionId)
      }
      return true
    }
    let inflight = this.inFlightCloses.get(acpSessionId)
    if (inflight === undefined || inflight.peer !== peer) {
      const entry = { peer, sessions: new Set(), promise: undefined }
      if (session !== undefined) entry.sessions.add(session)
      entry.promise = peer.request('session/close', { sessionId: acpSessionId }, { timeout: 0 }).then(
        () => {
          for (const target of entry.sessions) target.remoteClosed = true
          if (this.unconfirmedCloses.get(acpSessionId) === peer) this.unconfirmedCloses.delete(acpSessionId)
          return { ok: true }
        },
        (error) => {
          const gone = peer.closeError !== undefined || this.peer !== peer
          if (gone) {
            for (const target of entry.sessions) target.remoteClosed = true
            if (this.unconfirmedCloses.get(acpSessionId) === peer) this.unconfirmedCloses.delete(acpSessionId)
          } else {
            this.unconfirmedCloses.set(acpSessionId, peer)
          }
          return { ok: gone, error }
        },
      ).finally(() => {
        if (this.inFlightCloses.get(acpSessionId) === entry) this.inFlightCloses.delete(acpSessionId)
      })
      inflight = entry
      this.inFlightCloses.set(acpSessionId, inflight)
    } else if (session !== undefined) {
      inflight.sessions.add(session)
    }
    let timer
    let timedOut = false
    try {
      const result = await Promise.race([
        inflight.promise,
        new Promise((resolveTimeout) => {
          timer = setTimeout(() => {
            timedOut = true
            resolveTimeout({ ok: false, timedOut: true })
          }, timeoutMs)
          timer.unref?.()
        }),
      ])
      if (timedOut) {
        const gone = peer.closeError !== undefined || this.peer !== peer
        if (gone) {
          if (session !== undefined) session.remoteClosed = true
          if (this.unconfirmedCloses.get(acpSessionId) === peer) this.unconfirmedCloses.delete(acpSessionId)
          return true
        }
        this.unconfirmedCloses.set(acpSessionId, peer)
        return false
      }
      return result.ok === true
    } finally {
      clearTimeout(timer)
    }
  }

  async newSession(peer, { cwd, mcp, mcpModes, signal }) {
    let lastError
    for (let i = 0; i < mcpModes.length; i++) {
      signal?.throwIfAborted()
      const mode = mcpModes[i]
      try {
        const params = { cwd, mcpServers: this.mcpServers(mcp, mode) }
        const reply = await this.requestOpenRpc(peer, 'session/new', params, { timeout: OPEN_TIMEOUT_MS, signal })
        if (mcp !== undefined && mode !== 'none') this.caps.mcpMode = mode
        return { reply, mcpAttached: mcp !== undefined && mode !== 'none' }
      } catch (error) {
        if (signal?.aborted) throw error
        lastError = error
        const text = String(error?.message ?? error)
        if (peer.closeError !== undefined || error?.code === 'LOCAL_AGENT_EXIT' || mcp === undefined || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text) || i === mcpModes.length - 1) throw error
      }
    }
    throw lastError
  }

  async forkConversation(peer, { cwd, mcp, resumeId, mcpModes, signal }) {
    if (this.caps.forkSession === false) return { supported: false }
    for (let i = 0; i < mcpModes.length; i++) {
      signal?.throwIfAborted()
      const mode = mcpModes[i]
      try {
        const reply = await this.requestOpenRpc(peer, 'session/fork', {
          sessionId: resumeId,
          cwd,
          mcpServers: this.mcpServers(mcp, mode),
        }, { timeout: RESUME_TIMEOUT_MS, signal, forkSourceId: resumeId })
        // The forked branch must live under its own session id; an answer that
        // hands back the source id is a protocol error and must not silently
        // attach the source or discard context.
        if (reply?.sessionId === undefined || reply?.sessionId === null || reply.sessionId === resumeId) {
          throw Object.assign(new Error(`${this.name} fork did not return a distinct session id`), { code: 'LOCAL_AGENT_PROTOCOL' })
        }
        if (mcp !== undefined && mode !== 'none') this.caps.mcpMode = mode
        return { supported: true, reply, mcpAttached: mcp !== undefined && mode !== 'none' }
      } catch (error) {
        if (signal?.aborted) throw error
        if (error?.code === -32601) return { supported: false, error }
        const text = String(error?.message ?? error)
        if (peer.closeError !== undefined || error?.code === 'LOCAL_AGENT_EXIT' || error?.code === 'LOCAL_AGENT_PROTOCOL' || mcp === undefined || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text) || i === mcpModes.length - 1) {
          throw error
        }
      }
    }
    return { supported: false }
  }

  async resumeSession(peer, { cwd, mcp, resumeId, resumeOnly, mcpModes, signal }) {
    if (this.unconfirmedCloses.get(resumeId) === peer && peer.closeError === undefined) {
      // An earlier close of this attachment on the same live child never
      // confirmed. Open a fresh branch instead of resuming into a still-held or
      // late-closed remote session; the adapter replays history on resumed=false.
      if (resumeOnly) throw Object.assign(new Error('the saved local agent session could not be resumed'), { code: 'LOCAL_AGENT_SESSION_LOST' })
      const fresh = await this.newSession(peer, { cwd, mcp, mcpModes: this.mcpModes(mcp), signal })
      return { reply: fresh.reply, loaded: false, mcpAttached: fresh.mcpAttached }
    }
    let index = 0
    let busyRetries = 0
    while (index < mcpModes.length) {
      signal?.throwIfAborted()
      const mode = mcpModes[index]
      try {
        // replayFrom omitted: the harness restores the session state server
        // side, and the adapter replays nothing into a resumed session.
        const reply = await this.requestOpenRpc(peer, 'session/resume', {
          sessionId: resumeId,
          cwd,
          mcpServers: this.mcpServers(mcp, mode),
        }, { timeout: RESUME_TIMEOUT_MS, signal, attachedSessionId: resumeId })
        if (mcp !== undefined && mode !== 'none') this.caps.mcpMode = mode
        return { reply, loaded: true, mcpAttached: mcp !== undefined && mode !== 'none' }
      } catch (error) {
        if (signal?.aborted) throw error
        // A previous process may still be releasing this saved session
        // (-32015 in the transcripts): retry the same bridge a few times.
        if (error?.code === -32015) {
          if (busyRetries >= 5) throw error
          await delay(150 * 2 ** busyRetries, signal)
          busyRetries++
          if (peer.closeError !== undefined) throw peer.closeError
          continue
        }
        const text = String(error?.message ?? error)
        if (peer.closeError !== undefined || error?.code === 'LOCAL_AGENT_EXIT' || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text)) throw error
        if (++index === mcpModes.length) {
          if (resumeOnly) throw Object.assign(new Error('the saved local agent session could not be resumed'), { code: 'LOCAL_AGENT_SESSION_LOST' })
          const fresh = await this.newSession(peer, { cwd, mcp, mcpModes: this.mcpModes(mcp), signal })
          return { reply: fresh.reply, loaded: false, mcpAttached: fresh.mcpAttached }
        }
      }
    }
    throw Object.assign(new Error(`${this.name} could not resume the session`), { code: 'LOCAL_AGENT_SESSION_LOST' })
  }

  // A cancelled turn still owns the session until its terminal idle arrives,
  // so the next prompt waits for it. Noticing that never came isolates the
  // session: late frames or approvals of the wedged turn could otherwise leak
  // into the new one, and this driver has no second worker to move to.
  async waitForPrompt(session, signal) {
    signal?.throwIfAborted()
    const turn = session.promptTurn
    if (turn === undefined) return
    let timer
    let onAbort
    let timedOut = false
    try {
      await Promise.race([
        turn.settled ?? Promise.resolve(),
        new Promise((resolvePromise, reject) => {
          onAbort = () => reject(signal.reason ?? new Error('aborted'))
          signal?.addEventListener('abort', onAbort, { once: true })
          if (turn.cancelled) timer = setTimeout(() => {
            timedOut = true
            resolvePromise()
          }, this.cancelAckTimeoutMs)
        }),
      ])
    } finally {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    if (timedOut) {
      const timeoutError = Object.assign(new Error('cancel acknowledgement timed out'), { code: 'LOCAL_AGENT_EXIT' })
      // The turn is already condemned: mark it before any await, so a late
      // terminal frame cannot make the wedged prompt look like it finished.
      turn.error = timeoutError
      turn.controller?.abort(timeoutError)
      // The registry entry goes away here, so a sibling session keeping the same
      // child alive is the last chance to detach the wedged turn remotely: a
      // later forget() finds no entry and would skip session/close.
      const peer = session._peer ?? this.peer
      if (session.acpSessionId !== undefined && !session.remoteClosed) {
        // Await the bounded close: a resume that starts right after this
        // failure must not overtake the detach on a shared child, which would
        // attach the new conversation to a still-held session.
        await this.requestRemoteClose(peer, session.acpSessionId, { session })
      }
      session.dead = true
      if (this.sessions.get(String(session.dshSessionId)) === session) {
        this.sessions.delete(String(session.dshSessionId))
      }
      session.push({ type: 'error', error: timeoutError })
      turn.settle?.()
      this.rearmIdleClose()
      throw timeoutError
    }
    signal?.throwIfAborted()
  }

  // v2 prompt lifecycle: session/prompt returns an acceptance ACK carrying the
  // message id — never the outcome. The driver waits for the terminal
  // state_update idle (or a fatal error) before resolving, which keeps the
  // turn semantics the adapter expects of kind 'acp': prompt resolves when the
  // whole turn ends, and events arrive in between through session.push().
  async prompt(session, blocks, { signal, effort, onProgress, onBeforeSend, onDispatch, beforeDispatch } = {}) {
    const checkActive = () => {
      signal?.throwIfAborted()
      beforeDispatch?.()
      if (session?.dead === true) throw Object.assign(new Error(`${this.name} session closed`), { code: 'LOCAL_AGENT_EXIT' })
    }
    await this.waitForPrompt(session, signal)
    checkActive()
    const peer = await this.ensure()
    checkActive()
    // Thought level is an ordinary config option; applying it before the
    // prompt keeps the whole turn on one level.
    const thoughtEntry = configEntryOf(session.configOptions ?? [], 'thought_level')
    if (thoughtEntry?.type === 'select') {
      const target = effort ?? session.defaultEffort
      const current = session.effort ?? session.defaultEffort
      if (target !== undefined && target !== current && selectValuesFlattened(thoughtEntry).includes(target)) {
        const configId = String(thoughtEntry.configId ?? thoughtEntry.id ?? 'thought_level')
        const applied = await this.setConfigOption(session, configId, target, { signal }).then(() => true, () => false)
        if (applied) {
          session.effort = effort !== undefined && effort !== session.defaultEffort ? effort : undefined
          this.setSessionEffort(session.acpSessionId, session.effort)
          session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: session.effort })
        }
      } else if (effort === undefined && session.effort !== undefined) {
        session.effort = undefined
        this.setSessionEffort(session.acpSessionId, undefined)
        session.push({ type: 'effort', defaultEffort: session.defaultEffort, effort: undefined })
      }
    }
    await this.holdMode(session, signal)
    checkActive()
    // Only the throw: the adapter turns a rejected prompt into the turn's one
    // error event, and a second copy in the queue would surface on the next turn.
    if (!this.modeHeld(session)) throw modeRefused(this.name, session.requiredPreset?.() ?? session.preset)
    if (peer.closeError !== undefined) throw peer.closeError
    signal?.throwIfAborted()
    beforeDispatch?.(true)

    let settle
    const turn = session.promptTurn = {
      cancelled: false,
      controller: new AbortController(),
      onProgress,
      settled: new Promise((resolvePromise) => { settle = resolvePromise }),
    }
    turn.settle = settle
    const onAbort = () => { turn.cancelled = true }
    signal?.addEventListener('abort', onAbort, { once: true })
    session.running = true
    // The adapter's hasWireAttempt compares this counter to the value it
    // snapshotted at send: a prompt that reached the wire must not be rolled
    // back as unsent.
    session.promptSeq = (session.promptSeq ?? 0) + 1
    let ack
    try {
      // The turn's own controller, not the caller's signal: an aborted caller
      // marks the turn cancelled and lets the wire finish it, so the terminal
      // idle still settles this prompt and the next one keeps its barrier.
      ack = await peer.request('session/prompt', {
        sessionId: session.acpSessionId,
        prompt: acpPrompt(blocks),
      }, { signal: turn.controller.signal, timeout: 0, onBeforeSend, onReply: () => { turn.replied = true }, onSent: onDispatch })
    } catch (error) {
      // Rejected before insertion (invalid input, hook drop) or the wire died.
      // Either way no terminal idle will follow for this prompt.
      session.running = false
      if (session.promptTurn === turn) session.promptTurn = undefined
      signal?.removeEventListener('abort', onAbort)
      settle()
      throw error
    }
    // The execution identity a steer targets is the ACK's requestId, not the
    // user-message id (lib/protocol/prompt.d.ts: AGENT_HARNESS_REQUEST_ID_META_KEY).
    turn.messageId = ack?._meta?.['codebuddy.ai/requestId'] ?? ack?.messageId
    // Now wait for the terminal idle. It arrives through onStateUpdate; the
    // settled promise resolves there. Crashes resolve through the peer close,
    // which pushes an error event into every session; a cancel resolves through
    // the turn's own terminal idle, never by the caller giving up on it.
    const exited = peer.exitPromise?.then(() => 'exited')
    try {
      await Promise.race([
        turn.settled.then(() => 'settled'),
        ...(exited !== undefined ? [exited] : []),
      ])
    } finally {
      signal?.removeEventListener('abort', onAbort)
      if (session.promptTurn === turn) {
        session.promptTurn = undefined
        session.running = false
      }
      settle()
    }
    if (turn.error !== undefined) throw turn.error
    return turn.messageId
  }

  canSteer(session) {
    const peer = session?._peer ?? this.peer
    // The adapter treats kind='acp' like AcpEngine and reads canSteer as turn
    // liveness, never to send a steer frame. Whether steer() can address a turn
    // requires the ACK requestId and is enforced inside steer() itself.
    return session?.running === true && peer !== undefined && peer.closeError === undefined
  }

  // Steering mid-turn goes out as a second prompt frame in the harness's own
  // steer mode, which must name the running execution it steers through
  // expectedRequestId — the ACK's codebuddy.ai/requestId (lib/protocol/
  // prompt.d.ts). Reject whenever steer cannot land so the adapter enters its
  // steer-failure recovery instead of treating the user input as delivered.
  async steer(session, input, { signal, beforeDispatch } = {}) {
    signal?.throwIfAborted()
    beforeDispatch?.()
    if (session?.acpSessionId === undefined) {
      throw Object.assign(new Error(`${this.name} session is not open`), { code: 'LOCAL_AGENT_EXIT' })
    }
    const peer = session._peer ?? this.peer
    if (peer === undefined || peer.closeError !== undefined) {
      throw peer?.closeError ?? Object.assign(new Error(`${this.name} exited`), { code: 'LOCAL_AGENT_EXIT' })
    }
    const expectedRequestId = session.promptTurn?.messageId
    if (typeof expectedRequestId !== 'string' || expectedRequestId === '') {
      throw new Error('the turn this input steers has no live request id')
    }
    const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    signal?.throwIfAborted()
    beforeDispatch?.(true)
    await peer.request('session/prompt', {
      sessionId: session.acpSessionId,
      prompt: acpPrompt(blocks),
      _meta: { 'codebuddy.ai/prompt': { mode: 'steer', expectedRequestId } },
    }, { signal, timeout: 30_000 })
  }

  cancel(session) {
    if (session?.promptTurn !== undefined) session.promptTurn.cancelled = true
    // An approval still waiting in the queue belongs to the cancelled turn: it
    // gets an explicit cancel, never a late answer into a turn that is gone.
    for (const event of session?.drainQueue?.() ?? []) {
      if (event?.type === 'permission') event.reply?.(null)
    }
    const peer = session?._peer ?? this.peer
    if (session?.acpSessionId !== undefined && peer !== undefined && peer === this.peer && peer.closeError === undefined) {
      peer.notify('session/cancel', { sessionId: session.acpSessionId })
    }
  }

  abortSession(session) {
    if (session !== undefined) {
      session.dead = true
      this.cancel(session)
      session.push({ type: 'error', error: Object.assign(new Error(`${this.name} session closed`), { code: 'LOCAL_AGENT_EXIT' }) })
      this.endTurn(session)
      this.rearmIdleClose()
    }
  }

  forget(dshSessionId, { expectedSession, skipRemoteClose = false } = {}) {
    const key = String(dshSessionId)
    const session = this.sessions.get(key)
    if (session !== undefined && (expectedSession === undefined || expectedSession === session)) {
      this.sessions.delete(key)
      session.dead = true
      this.endTurn(session)
      this.rearmIdleClose()
      // Idle teardown on a shared child closes the adapter's MCP bridge
      // without calling closeSession(); close the remote attachment here so
      // the child does not hold a stale attachment whose MCP endpoint is gone,
      // while preserving the durable conversation for resume. Only mark
      // remoteClosed once confirmed (or peer dead) and never duplicate an
      // already-unconfirmed or in-flight close on the same live peer.
      const peer = session._peer ?? this.peer
      if (!skipRemoteClose && !session.remoteClosed && session.acpSessionId !== undefined) {
        if (peer === undefined || peer.closeError !== undefined) {
          session.remoteClosed = true
        } else if (this.unconfirmedCloses.get(session.acpSessionId) === peer) {
          // A prior close already timed out or failed on this live peer; attach
          // this session so any late confirmation updates remoteClosed without
          // blocking closeLive() on an unbounded in-flight wire promise.
          const inflight = this.inFlightCloses.get(session.acpSessionId)
          if (inflight?.peer === peer) inflight.sessions.add(session)
        } else {
          return this.requestRemoteClose(peer, session.acpSessionId, { session }).then(() => {})
        }
      }
    }
    return undefined
  }

  // Closes the session on the agent side; the agent's durable record stays.
  async closeSession(session, { forget = false } = {}) {
    if (session === undefined) return true
    session.dead = true
    this.endTurn(session)
    const peer = session._peer ?? this.peer
    if (peer === undefined || peer.closeError !== undefined || session.acpSessionId === undefined) {
      session.remoteClosed = true
      if (forget) this.forget(session.dshSessionId, { expectedSession: session, skipRemoteClose: true })
      this.rearmIdleClose()
      return true
    }
    // The adapter reads this boolean as evidence that the remote attachment is
    // really gone, so a close it could not confirm must not read as unloaded:
    // remoteClosed is set only after the harness acknowledged it, and a peer
    // that left or was replaced counts as gone.
    let unloaded = true
    if (!session.remoteClosed) {
      unloaded = await this.requestRemoteClose(peer, session.acpSessionId, { session })
    }
    if (forget) this.forget(session.dshSessionId, { expectedSession: session, skipRemoteClose: true })
    this.rearmIdleClose()
    return unloaded
  }

  async closeRetainedSession() {
    // This driver never detaches a session from the adapter while keeping its
    // MCP alive: the child multiplexes sessions in one process, so retention
    // buys nothing. The adapter's retained-MCP paths are for per-session
    // process engines.
    return true
  }

  setSessionEffort(acpSessionId, effort) {
    if (acpSessionId === undefined) return
    if (effort === undefined) this.sessionEfforts.delete(acpSessionId)
    else this.sessionEfforts.set(acpSessionId, effort)
  }

  compact(session, { signal, onBeforeSend, onDispatch, beforeDispatch } = {}) {
    const listed = this.commands.get(session.acpSessionId) ?? this.catalog.commands ?? []
    if (!listed.includes('compact')) return false
    this.prompt(session, [{ type: 'text', text: '/compact' }], { signal, onBeforeSend, onDispatch, beforeDispatch }).catch((error) => {
      if (!signal?.aborted) session.push({ type: 'error', error })
    })
    return true
  }

  // -------------------------------------------------------------------------
  // Models: the catalog surface as far as the offline contract knows it — the
  // config option of category model, enriched with thought_level reasoning
  // metadata for the active model. A fresh probe creates a throwaway session
  // on the live peer, reads its config, and deletes it when supported.
  modelsFromConfig(configOptions) {
    const entry = configEntryOf(configOptions ?? [], 'model')
    if (entry?.type !== 'select') return []
    const thoughtEntry = configEntryOf(configOptions ?? [], 'thought_level')
    const efforts = thoughtEntry?.type === 'select'
      ? selectValuesOf(thoughtEntry).map(option => ({ id: option.value, name: option.name }))
      : []
    const defaultEffort = thoughtEntry?.type === 'select' && typeof thoughtEntry.currentValue === 'string'
      ? thoughtEntry.currentValue
      : undefined
    const activeModel = typeof entry.currentValue === 'string' ? entry.currentValue : undefined
    const reasoning = efforts.length > 0
      ? { efforts, ...(defaultEffort !== undefined ? { defaultEffort } : {}) }
      : undefined
    const out = []
    for (const option of selectValuesOf(entry)) {
      out.push({
        id: option.value,
        name: option.name,
        ...(reasoning !== undefined && option.value === activeModel ? { reasoning } : {}),
      })
    }
    return out
  }

  discoveredModels(session) {
    return this.modelsFromConfig(session?.configOptions)
  }

  async listModels({ cwd }) {
    this.activeProbes += 1
    try {
      const peer = await this.ensure()
      // A throwaway session lists the model catalog without touching any real
      // conversation: new, read config, delete (or close if delete is absent).
      // When the agent refuses session creation unauthenticated, the error is
      // the honest answer.
      const probeReply = await peer.request('session/new', { cwd: cwd ?? resolve('.'), mcpServers: [] }, { timeout: OPEN_TIMEOUT_MS })
      const probeSession = probeReply?.sessionId
      try {
        const configOptions = Array.isArray(probeReply?.configOptions) ? probeReply.configOptions : []
        this.rememberConfig(configOptions)
        const models = this.modelsFromConfig(configOptions)
        const thoughtEntry = configEntryOf(configOptions, 'thought_level')
        if (thoughtEntry?.type === 'select' && typeof thoughtEntry.currentValue === 'string' && !this.defaultEfforts.has('')) {
          this.defaultEfforts.set('', thoughtEntry.currentValue)
        }
        return models
      } finally {
        if (probeSession !== undefined && peer.closeError === undefined) {
          if (this.caps.deleteSession) {
            await peer.request('session/delete', { sessionId: probeSession }, { timeout: 10_000 })
              .catch(() => peer.request('session/close', { sessionId: probeSession }, { timeout: 10_000 }).catch(() => {}))
          } else {
            await peer.request('session/close', { sessionId: probeSession }, { timeout: 10_000 }).catch(() => {})
          }
        }
      }
    } finally {
      this.activeProbes -= 1
      this.rearmIdleClose()
    }
  }

  // -------------------------------------------------------------------------
  // Idle lifecycle: the child exits when nothing used it for a while. The
  // agent keeps its durable sessions; a later open resumes them.
  scheduleIdleClose() {
    if (this.deps.idleCloseMs === 0 || this.activeProbes > 0 || this.starting !== undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      // Never tear down a newly starting child, an active probe, an already-gone
      // child, or a child with live sessions.
      if (this.starting !== undefined || this.activeProbes > 0) return
      if (this.child === undefined && this.peer === undefined) return
      if ([...this.sessions.values()].some(session => !session.dead)) return
      void this.close({ forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS }).catch(() => {})
    }, this.deps.idleCloseMs ?? IDLE_CLOSE_MS)
    this.idleTimer.unref?.()
  }

  // The last live session ended while the child still runs: the window open()
  // armed has passed, so a new one starts here.
  rearmIdleClose() {
    if (this.child === undefined && this.peer === undefined) return
    if ([...this.sessions.values()].some(session => !session.dead)) return
    this.scheduleIdleClose()
  }

  // Releases whatever a session's turn still waits on: the prompt ACK and the
  // terminal idle barrier.
  endTurn(session) {
    const turn = session?.promptTurn
    if (turn === undefined) return
    turn.controller?.abort(new Error(`${this.name} session closed`))
    turn.settle?.()
  }

  // Stops the child and its peer. The driver itself stays usable: the adapter
  // keeps one engine per route and closes it whenever the last live session or
  // a model probe goes away, so the next open() has to be able to start a
  // fresh child. A route that is really gone leaves the adapter's engine cache
  // through closeRoute/dispose, which is where reuse stops.
  async close({ forceKillAfterMs } = {}) {
    this.epoch++
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
    const child = this.child
    const peer = this.peer
    this.child = undefined
    this.peer = undefined
    this.starting = undefined
    for (const session of this.sessions.values()) {
      session.dead = true
      this.endTurn(session)
    }
    this.sessions.clear()
    this.unconfirmedCloses.clear()
    this.inFlightCloses.clear()
    if (peer !== undefined) {
      peer.close(Object.assign(new Error(`${this.name} closed`), { code: 'LOCAL_AGENT_EXIT' }))
    }
    if (child !== undefined) {
      try { child.stdin?.end() } catch {}
      await closeChild(child, { forceKillAfterMs: forceKillAfterMs ?? DEFAULT_FORCE_KILL_AFTER_MS })
    }
  }
}

const delay = (ms, signal) => new Promise((resolvePromise, rejectPromise) => {
  if (signal?.aborted) { rejectPromise(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' })); return }
  const timer = setTimeout(() => {
    signal?.removeEventListener('abort', onAbort)
    resolvePromise()
  }, ms)
  const onAbort = () => {
    clearTimeout(timer)
    rejectPromise(signal.reason ?? Object.assign(new Error('Aborted'), { name: 'AbortError' }))
  }
  signal?.addEventListener('abort', onAbort, { once: true })
})
