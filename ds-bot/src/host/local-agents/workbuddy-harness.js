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
import { writeFileSync } from 'node:fs'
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
const AUTH_ERROR = /auth|login|signin|401|403/i
const TIMEOUT_ERROR = /timed out|timeout/i
const CHANGE_KINDS = new Set(['edit', 'execute', 'delete', 'move', 'create'])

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

// v2 tool calls carry a programmatic `name`; v1 CLIs often only titled them.
// A team tool call through DS Bot's loopback server is detected the same way
// either transport marks it.
const ownToolCall = (call) => {
  const input = inputOf(call)
  const args = call?.args !== null && typeof call?.args === 'object' ? call.args : {}
  const name = String(call?.name ?? call?.toolName ?? '')
  return input.providerIdentifier === MCP_SERVER
    || input.serverName === MCP_SERVER
    || input.mcpServer === MCP_SERVER
    || call?._meta?.mcpServer === MCP_SERVER
    || call?._meta?.serverName === MCP_SERVER
    || name.startsWith(`mcp__${MCP_SERVER}__`)
    || name.startsWith(`mcp_${MCP_SERVER}_`)
    || name.startsWith(`${MCP_SERVER}__`)
    || name.startsWith(`${MCP_SERVER}:`)
    || name.startsWith(`${MCP_SERVER}/`)
    || name.startsWith(`${MCP_SERVER} `)
    || (name === 'call_mcp_tool' && (input.ServerName === MCP_SERVER || args.ServerName === MCP_SERVER))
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
    this.sessions = new Map()
    this.catalog = { listed: { modes: [], configOptions: [], models: [] }, writeEpoch: 0, invalidateEpoch: 0 }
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
    this.starting = this.startPeer()
    try {
      return await this.starting
    } finally {
      this.starting = undefined
    }
  }

  async startPeer() {
    const setup = await this.ensureSetup()
    const childHost = resolve(this.childHostPath)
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
    const peer = new JsonRpcPeer((message) => {
      child.stdin.write(`${JSON.stringify(message)}\n`)
    })
    wireProcess(child, peer)
    peer.requestHandler = (method, params) => this.onRequest(method, params, peer)
    peer.notificationHandler = (method, params) => this.onNotice(method, params, peer)
    const closed = new Promise((resolveExit) => {
      child.once('exit', (code, signal) => resolveExit({ code, signal }))
      child.once('error', error => resolveExit({ error }))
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
      return await this.initializePeer(peer, setup)
    } catch (error) {
      if (this.peer === peer) {
        this.peer = undefined
        this.child = undefined
        terminateChild(child, { forceKillAfterMs: PROBE_FORCE_KILL_AFTER_MS })
      }
      peer.close(error)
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
    this.caps.image = initialize?.capabilities?.agent?.session?.prompt?.image !== undefined
    this.caps.mcp = initialize?.capabilities?.agent?.session?.mcp ?? {}
    this.caps.mcpMode = this.caps.mcp.http !== undefined ? 'http' : this.caps.mcp.stdio !== undefined ? 'stdio' : 'none'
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
    const queue = new EventQueue()
    const session = {
      dshSessionId,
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
    this.sessions.set(dshSessionId, session)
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
      // A cancelled turn's trailing frames are dropped, except the terminal
      // idle that confirms the cancel: the waiting prompt still needs it.
      const update = params?.update ?? {}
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
        const terminal = update.status === 'completed' || update.status === 'failed'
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
          session.configOptions = update.configOptions
          this.rememberConfig(update.configOptions)
          // A session that leaves a required mode mid-turn has the turn
          // stopped, not run on wider than the Session allows.
          if (session.running && session.promptTurn?.cancelled !== true && !this.modeHeld(session)) {
            this.cancel(session)
            session.push({ type: 'error', error: modeRefused(this.name, session.requiredPreset?.()) })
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
      if (turn !== undefined) {
        if (!turn.cancelled) {
          const usage = usageOf(update.usage)
          const stopReason = update.stopReason ?? 'end_turn'
          const attachment = update._meta?.['codebuddy.ai/sessionAttachment']
          if (attachment?.state === 'detached') {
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

  async setConfigOption(session, configId, value, { signal } = {}) {
    const peer = await this.ensure()
    signal?.throwIfAborted()
    const reply = await peer.request('session/set_config_option', {
      sessionId: session.acpSessionId,
      configId,
      type: 'id',
      value,
    }, { timeout: 30_000, signal })
    if (Array.isArray(reply?.configOptions)) {
      session.configOptions = reply.configOptions
      this.rememberConfig(reply.configOptions)
    }
    return reply
  }

  // Applies the preset before a turn goes out, with v1's strictness contract:
  // the ordinary preset is best-effort (a CLI that lists no usable mode still
  // runs, and its own permission prompts bridge to approvals); only a required
  // read-only preset fails the turn when the agent does not take the mode —
  // its own mode may allow more than the Session does.
  async holdMode(session, signal) {
    const required = session.requiredPreset?.()
    const preset = required ?? session.preset
    if (preset === undefined) return
    const target = this.modeTarget(session, preset)
    if (target === undefined) {
      if (required !== undefined) throw modeRefused(this.name, required)
      return
    }
    const current = this.currentModeValue(session)
    if (current?.configId === target.configId && current?.value === target.value) return
    await this.setConfigOption(session, target.configId, target.value, { signal }).catch((error) => {
      if (required !== undefined) throw error
    })
    const applied = configEntryOf(session.configOptions ?? [], target.category)
    const nowValue = typeof applied?.currentValue === 'string' ? applied.currentValue : undefined
    if (nowValue !== target.value) {
      if (required !== undefined) throw modeRefused(this.name, required)
    }
  }

  modeHeld(session) {
    const required = session.requiredPreset?.()
    if (required === undefined) return true
    const target = this.modeTarget(session, required)
    const current = this.currentModeValue(session)
    return target !== undefined && current?.configId === target.configId && current?.value === target.value
  }

  supportsImages(session) {
    if (session !== undefined && session.capsImage !== undefined) return session.capsImage
    return this.caps.image === true
  }

  // -------------------------------------------------------------------------
  // open/prompt: the adapter-facing lifecycle.
  async open(dshSessionId, openArgs) {
    const { cwd, mcp, resumeId, resumeOnly = false, preset, model, signal, onAttach } = openArgs
    signal?.throwIfAborted()
    const peer = await this.ensure()
    signal?.throwIfAborted()
    const session = this.sessionFor(dshSessionId)
    session._peer = peer
    session.preset = preset
    session.requiredPreset = openArgs.requiredPreset
    session.capsImage = this.caps.image
    let mcpAttached = false
    let reply
    let loaded = false
    const mcpModes = this.mcpModes(mcp)
    try {
      if (resumeId !== undefined) {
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
      this.sessions.delete(dshSessionId)
      throw error
    }
    if (session.acpSessionId === undefined || session.acpSessionId === null) {
      session.dead = true
      this.sessions.delete(dshSessionId)
      throw Object.assign(new Error(`${this.name} did not return a session id`), { code: 'LOCAL_AGENT_PROTOCOL' })
    }
    session.mcpAttached = mcpAttached
    if (mcp !== undefined) {
      if (mcpAttached) onAttach?.({ peer, worker: this, cliSessionId: session.acpSessionId, mcp, generation: 1 })
      else onAttach?.(undefined)
    }
    session.cwd = cwd
    session.resumed = loaded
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
        }
      }
      this.scheduleIdleClose()
      return session
    } catch (error) {
      await this.closeSession(session, { forget: true }).catch(() => {})
      onAttach?.(undefined, { unloaded: true })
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

  async newSession(peer, { cwd, mcp, mcpModes, signal }) {
    let lastError
    for (let i = 0; i < mcpModes.length; i++) {
      const mode = mcpModes[i]
      try {
        const params = { cwd, mcpServers: this.mcpServers(mcp, mode) }
        const reply = await peer.request('session/new', params, { timeout: OPEN_TIMEOUT_MS, signal })
        if (mcp !== undefined) this.caps.mcpMode = mode
        return { reply, mcpAttached: mcp !== undefined && mode !== 'none' }
      } catch (error) {
        lastError = error
        const text = String(error?.message ?? error)
        if (peer.closeError !== undefined || error?.code === 'LOCAL_AGENT_EXIT' || mcp === undefined || AUTH_ERROR.test(text) || TIMEOUT_ERROR.test(text) || i === mcpModes.length - 1) throw error
      }
    }
    throw lastError
  }

  async resumeSession(peer, { cwd, mcp, resumeId, resumeOnly, mcpModes, signal }) {
    let index = 0
    let busyRetries = 0
    while (index < mcpModes.length) {
      const mode = mcpModes[index]
      try {
        // replayFrom omitted: the harness restores the session state server
        // side, and the adapter replays nothing into a resumed session.
        const reply = await peer.request('session/resume', {
          sessionId: resumeId,
          cwd,
          mcpServers: this.mcpServers(mcp, mode),
        }, { timeout: RESUME_TIMEOUT_MS, signal })
        if (mcp !== undefined) this.caps.mcpMode = mode
        return { reply, loaded: true, mcpAttached: mcp !== undefined && mode !== 'none' }
      } catch (error) {
        // A previous process may still be releasing this saved session
        // (-32015 in the transcripts): retry the same bridge a few times.
        if (error?.code === -32015) {
          if (busyRetries >= 5) throw error
          await delay(150 * 2 ** busyRetries)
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
      session.dead = true
      turn.controller?.abort(new Error('cancel acknowledgement timed out'))
      throw Object.assign(new Error('cancel acknowledgement timed out'), { code: 'LOCAL_AGENT_EXIT' })
    }
    signal?.throwIfAborted()
  }

  // v2 prompt lifecycle: session/prompt returns an acceptance ACK carrying the
  // message id — never the outcome. The driver waits for the terminal
  // state_update idle (or a fatal error) before resolving, which keeps the
  // turn semantics the adapter expects of kind 'acp': prompt resolves when the
  // whole turn ends, and events arrive in between through session.push().
  async prompt(session, blocks, { signal, effort, onProgress, onDispatch } = {}) {
    const checkActive = () => {
      signal?.throwIfAborted()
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
    if (!this.modeHeld(session)) throw modeRefused(this.name, session.requiredPreset?.())
    if (peer.closeError !== undefined) throw peer.closeError
    signal?.throwIfAborted()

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
    let ack
    try {
      // The turn's own controller, not the caller's signal: an aborted caller
      // marks the turn cancelled and lets the wire finish it, so the terminal
      // idle still settles this prompt and the next one keeps its barrier.
      ack = await peer.request('session/prompt', {
        sessionId: session.acpSessionId,
        prompt: acpPrompt(blocks),
      }, { signal: turn.controller.signal, timeout: 0, onReply: () => { turn.replied = true }, onSent: onDispatch })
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
    return turn.messageId
  }

  canSteer(session) {
    return session?.running === true
  }

  // Steering mid-turn goes out as a second prompt frame in the harness's own
  // steer mode, which must name the running execution it steers through
  // expectedRequestId — the ACK's codebuddy.ai/requestId (lib/protocol/
  // prompt.d.ts). Without a live execution identity the metadata is invalid
  // and the agent would reject it, so the honest answer is "cannot steer".
  async steer(session, input) {
    if (session?.acpSessionId === undefined) return false
    const peer = this.peer
    if (peer === undefined || peer.closeError !== undefined) return false
    const expectedRequestId = session.promptTurn?.messageId
    if (typeof expectedRequestId !== 'string' || expectedRequestId === '') return false
    const blocks = typeof input === 'string' ? [{ type: 'text', text: input }] : input
    try {
      await peer.request('session/prompt', {
        sessionId: session.acpSessionId,
        prompt: acpPrompt(blocks),
        _meta: { 'codebuddy.ai/prompt': { mode: 'steer', expectedRequestId } },
      }, { timeout: 30_000 })
      return true
    } catch {
      return false
    }
  }

  cancel(session) {
    if (session?.promptTurn !== undefined) session.promptTurn.cancelled = true
    // An approval still waiting in the queue belongs to the cancelled turn: it
    // gets an explicit cancel, never a late answer into a turn that is gone.
    for (const event of session?.drainQueue?.() ?? []) {
      if (event?.type === 'permission') event.reply?.(null)
    }
    if (session?.acpSessionId !== undefined && this.peer !== undefined && this.peer.closeError === undefined) {
      this.peer.notify('session/cancel', { sessionId: session.acpSessionId })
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

  forget(dshSessionId, { expectedSession } = {}) {
    const key = String(dshSessionId)
    const session = this.sessions.get(key)
    if (session !== undefined && (expectedSession === undefined || expectedSession === session)) {
      this.sessions.delete(key)
      this.rearmIdleClose()
    }
  }

  // Closes the session on the agent side; the agent's durable record stays.
  async closeSession(session, { forget = false } = {}) {
    if (session === undefined) return true
    session.dead = true
    this.endTurn(session)
    const peer = this.peer
    if (peer === undefined || peer.closeError !== undefined || session.acpSessionId === undefined) {
      if (forget) this.forget(session.dshSessionId, { expectedSession: session })
      this.rearmIdleClose()
      return true
    }
    try {
      await peer.request('session/close', { sessionId: session.acpSessionId }, { timeout: this.closeTimeoutMs })
    } catch {
      // A wedged close still ends this attachment locally; the agent keeps its
      // durable session and a later resume decides what became of it.
    }
    if (forget) this.forget(session.dshSessionId, { expectedSession: session })
    this.rearmIdleClose()
    return true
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

  compact(session, { signal } = {}) {
    const listed = this.commands.get(session.acpSessionId) ?? this.catalog.commands ?? []
    if (!listed.includes('compact')) return false
    this.prompt(session, [{ type: 'text', text: '/compact' }], { signal }).catch(() => {})
    return true
  }

  // -------------------------------------------------------------------------
  // Models: the catalog surface as far as the offline contract knows it — the
  // config option of category model, enriched per session. A fresh probe
  // creates a throwaway session on the live peer, reads its config, closes it.
  discoveredModels(session) {
    const entry = configEntryOf(session?.configOptions ?? [], 'model')
    if (entry?.type !== 'select') return []
    const out = []
    for (const option of selectValuesOf(entry)) {
      out.push({ id: option.value, name: option.name })
    }
    return out
  }

  async listModels({ cwd }) {
    const peer = await this.ensure()
    // A throwaway session lists the model catalog without touching any real
    // conversation: new, read config, close. When the agent refuses session
    // creation unauthenticated, the error is the honest answer.
    const probeReply = await peer.request('session/new', { cwd: cwd ?? resolve('.'), mcpServers: [] }, { timeout: OPEN_TIMEOUT_MS })
    const probeSession = probeReply?.sessionId
    const configOptions = Array.isArray(probeReply?.configOptions) ? probeReply.configOptions : []
    this.rememberConfig(configOptions)
    const modelEntry = configEntryOf(configOptions, 'model')
    const models = []
    if (modelEntry?.type === 'select') {
      for (const option of selectValuesOf(modelEntry)) {
        models.push({ id: option.value, name: option.name })
      }
    }
    if (probeSession !== undefined) {
      await peer.request('session/close', { sessionId: probeSession }, { timeout: 10_000 }).catch(() => {})
    }
    const thoughtEntry = configEntryOf(configOptions, 'thought_level')
    if (thoughtEntry?.type === 'select' && typeof thoughtEntry.currentValue === 'string' && !this.defaultEfforts.has('')) {
      this.defaultEfforts.set('', thoughtEntry.currentValue)
    }
    return models
  }

  // -------------------------------------------------------------------------
  // Idle lifecycle: the child exits when nothing used it for a while. The
  // agent keeps its durable sessions; a later open resumes them.
  scheduleIdleClose() {
    if (this.deps.idleCloseMs === 0) return
    clearTimeout(this.idleTimer)
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined
      // A session that outlived the window keeps the child: its end re-arms
      // this timer, so an idle child never stays behind for want of one.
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
    if (peer !== undefined) {
      peer.close(Object.assign(new Error(`${this.name} closed`), { code: 'LOCAL_AGENT_EXIT' }))
    }
    if (child !== undefined) {
      try { child.stdin?.end() } catch {}
      terminateChild(child, { forceKillAfterMs: forceKillAfterMs ?? 5_000 })
    }
  }
}

const delay = ms => new Promise(resolvePromise => setTimeout(resolvePromise, ms))
