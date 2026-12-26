// A fake WorkBuddy Agent Harness for tests: newline JSON-RPC over stdio. The
// outer protocol is Harness Protocol v1 (initialize answers protocolVersion 1)
// and the session layer it carries is ACP v2: session/new and session/resume,
// prompt answered with a bare ACK ({messageId}), and every turn outcome
// reported only through session/update state_update notifications. These are
// the wire shapes this driver speaks, written from the public Harness v1 and
// ACP v2 schema documentation plus observed transcripts. The real
// @tencent-ai/agent-harness package is not a repository dependency, so these
// tests prove driver-to-fixture consistency; a real install stays the
// experimental route's acceptance step.
//
// Behavior knobs:
//   --product=workbuddy|workbuddy-ai   product/read identity and authMethods
//   --product-mismatch                 product/read reports the wrong product
//   --product-codebuddy-fallback       product identity degraded to CodeBuddy
//   --auth-none                        advertise no authMethods at all
//   --auth-authenticated               auth/status reports authenticated: true
//   --login-elicitation-url            auth/login drives one URL elicitation first
//   --login-never-completes            auth/login stays pending forever
//   --login-fails                      auth/login errors out
//   --require-elicitation              initialize fails when the client does not
//                                      advertise capabilities.agent.elicitation form+url
//   --strict-initialized               session/new before `initialized` fails (notReady)
//   --no-initialized-needed            default: lenient (no notReady gate)
//   --fail-first-init                  first initialize errors
//   --unknown-modes                    sessions advertise no mode/sandbox config
//   --wrong-mode-type                  mode config uses a custom type, not select
//   --no-model-config                  sessions advertise no model config option
//   --reject-http-mcp / --reject-mcp   session/new refuses (http) mcpServers
//   --fail-resume / --crash-resume / --busy-resume-once
//   --no-fork                          no session/fork capability; session/fork answers -32601
//   --no-session-close / --fail-session-close / --delay-session-close=<ms>
//   --crash-after-ack-once=<file>      exit(1) after ACKing the next prompt once
//   --exit-after-turn                  exit(0) after a turn settles idle
//   --no-cancel-ack                    session/cancel never settles the turn
//   --initial-mode=<value>             sessions start in this mode, not in plan
//   --slow-ack=<ms>                    delay the prompt ACK
//   --state-file=<path>                persist sessions across restarts
//   --record <path>                    append every session/mcp inbound call as JSONL
//
// Prompt text picks the branch, like the v1 fixture:
//   "call-tool" / "two-calls"   -> MCP tools/call to the dsbot server
//   "ask-permission"            -> session/request_permission (subject.toolCall)
//   "elicitation-form"          -> elicitation/create (mode form) mid-turn
//   "elicitation-url"           -> elicitation/create (mode url) mid-turn
//   "hang"                      -> never settles until session/cancel
//   "lose-preset"              -> config_option_update moves mode away, then hangs
//   "requires-action-then-idle" -> running → requires_action → idle end_turn
//   "max-tokens"                -> settles idle with stopReason max_tokens
//   otherwise                   -> a thought chunk, one tool call, "ok"
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs'
import { isAbsolute } from 'node:path'

const argv = process.argv
// Both `--key=value` and `--key value` spellings.
const argValue = prefix => {
  const inline = argv.find(arg => arg.startsWith(`${prefix}=`))
  if (inline !== undefined) return inline.slice(prefix.length + 1)
  const at = argv.indexOf(prefix)
  return at === -1 ? undefined : argv[at + 1]
}
const has = flag => argv.some(arg => arg === flag || arg.startsWith(`${flag}=`))

const product = argValue('--product') ?? 'workbuddy'
const productMismatch = has('--product-mismatch')
const productFallback = has('--product-codebuddy-fallback')
const authNone = has('--auth-none')
const authAuthenticated = has('--auth-authenticated')
const loginElicitationUrl = has('--login-elicitation-url')
const loginNeverCompletes = has('--login-never-completes')
const loginFails = has('--login-fails')
const requireElicitation = has('--require-elicitation')
const strictInitialized = has('--strict-initialized')
const failFirstInit = has('--fail-first-init')
const unknownModes = has('--unknown-modes')
const wrongModeType = has('--wrong-mode-type')
const noModelConfig = has('--no-model-config')
const rejectHttpMcp = has('--reject-http-mcp')
const rejectMcp = has('--reject-mcp')
const failResume = has('--fail-resume')
const noFork = has('--no-fork')
const crashResume = has('--crash-resume')
let busyResumeOnce = has('--busy-resume-once')
const noSessionClose = has('--no-session-close')
const failSessionClose = has('--fail-session-close')
const delaySessionCloseMs = Number(argValue('--delay-session-close') ?? 0)
const crashAfterAckOnce = argValue('--crash-after-ack-once')
const exitAfterTurn = has('--exit-after-turn')
const noCancelAck = has('--no-cancel-ack')
const slowAckMs = Number(argValue('--slow-ack') ?? 0)
const stateFile = argValue('--state-file')
const recordPath = argValue('--record')
const initialMode = argValue('--initial-mode')
const record = (method, params) => {
  if (recordPath !== undefined) appendFileSync(recordPath, `${JSON.stringify({ method, params, pid: process.pid })}\n`)
}

const WINDOW = 262_000
let nextId = 0
let nextMessage = 0
const sessions = new Map()
const requests = new Map()
let sawInitialized = false
let initCount = 0
let authenticated = authAuthenticated

if (stateFile) {
  try {
    for (const [key, value] of Object.entries(JSON.parse(readFileSync(stateFile, 'utf8')))) sessions.set(key, value)
    // A restored id must never be handed out again: continue after the largest
    // numeric suffix in the state file, not after the session count.
    for (const key of sessions.keys()) {
      const numeric = /^wb-(\d+)$/.exec(key)
      if (numeric !== null) nextId = Math.max(nextId, Number(numeric[1]))
    }
  } catch {}
}
const saveSessions = () => {
  if (stateFile) writeFileSync(stateFile, JSON.stringify(Object.fromEntries(sessions)))
}

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`)
const reply = (id, result) => send({ jsonrpc: '2.0', id, result })
const fail = (id, message, code = -32601) => send({ jsonrpc: '2.0', id, error: { code, message } })
const update = (sessionId, upd) => send({ jsonrpc: '2.0', method: 'session/update', params: { sessionId, update: upd } })
const ask = (method, params) => {
  const id = `fake-${++nextId}`
  send({ jsonrpc: '2.0', id, method, params })
  return new Promise(resolve => requests.set(id, resolve))
}

// The real 0.2.0-beta.16 initialize capabilities, verbatim shape from the
// Stage A transcript (authMethods/product differ per product flags).
const harnessCapabilities = () => ({
  agent: {
    session: {
      additionalDirectories: {},
      delete: {},
      ...(noFork ? {} : { fork: {} }),
      mcp: { acp: {}, http: {}, stdio: {} },
      prompt: { image: {}, embeddedContext: {}, _meta: { 'codebuddy.ai/prompt': { modes: ['steer'] } } },
    },
    auth: { status: true },
  },
  subagent: { list: {}, read: {}, started: {} },
  product: { mode: 'managed' },
  account: { mode: 'managed' },
  marketplace: { add: {}, remove: {}, upgrade: {} },
  plugin: { install: {}, list: {}, read: {}, uninstall: {} },
  skills: { config: { write: {} }, list: {} },
  config: { read: {}, value: { write: {} }, batchWrite: {} },
})

const authMethodsFor = () => {
  if (authNone) return []
  if (product === 'workbuddy-ai') {
    return [
      { description: 'Login via an external browser', methodId: 'external', name: 'Login with Google/GitHub', type: 'agent' },
      { description: 'Login with WeChat', methodId: 'internal', name: 'Login with WeChat', type: 'agent' },
      { description: 'Login with iOA', methodId: 'iOA', name: 'Login with iOA', type: 'agent' },
      { description: 'Login with an enterprise cloud account', methodId: 'cloudhosted', name: 'Login with Enterprise Cloud', type: 'agent' },
    ]
  }
  return [{ description: null, methodId: 'workbuddy-desktop', name: 'TencentCloud', type: 'agent' }]
}

const productReadResult = () => {
  if (productFallback) {
    return {
      generation: 1, revision: 'f'.repeat(64), productName: 'CodeBuddy', applicationName: 'codebuddy',
      productVersion: '0.0.0', networkEnvironment: 'external', deploymentType: 'saas',
      defaultFolderName: null, freshness: 'fresh', links: {}, productFeatures: {}, featureToggles: {}, state: 'ready', mode: 'managed',
    }
  }
  const cn = productMismatch ? product !== 'workbuddy' : product === 'workbuddy'
  return {
    generation: 1, revision: 'a'.repeat(64),
    productName: cn ? 'WorkBuddy' : 'WorkBuddy AI',
    applicationName: cn ? 'WorkBuddy' : 'workbuddy-ai',
    productVersion: '5.12.3', networkEnvironment: 'external', deploymentType: 'saas',
    defaultFolderName: null, freshness: 'fresh', links: {},
    productFeatures: { Mcp: true, Sandbox: true, Agents: true },
    featureToggles: {}, state: 'ready', mode: 'managed',
  }
}

// v2 config surface: model keeps its prefixed id, mode and sandbox are the two
// halves of the permission story (a select each), thought_level a select.
// `--unknown-modes` drops mode/sandbox entirely; `--wrong-mode-type` serves the
// mode as a custom-type option the client must not guess at.
const configOptionsFor = (session) => {
  const options = []
  if (!noModelConfig) {
    options.push({
      configId: 'model', name: 'Model', category: 'model', type: 'select',
      currentValue: session.model ?? 'fake/model-large',
      options: [
        { value: 'fake/model-large', name: 'Fake Large' },
        { value: 'fake/model-small', name: 'Fake Small' },
      ],
    })
  }
  options.push({
    configId: 'thought_level', name: 'Thinking Level', category: 'thought_level', type: 'select',
    currentValue: session.thoughtLevel ?? 'medium',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
    ],
  })
  if (!unknownModes) {
    if (wrongModeType) {
      options.push({ configId: 'mode', name: 'Mode', category: 'mode', type: '_workbuddy_mode', currentValue: session.mode ?? 'plan' })
    } else {
      options.push({
        configId: 'mode', name: 'Mode', category: 'mode', type: 'select',
        currentValue: session.mode ?? 'plan',
        options: [
          { value: 'plan', name: 'Plan' },
          { value: 'accept-edits', name: 'Accept edits' },
          { value: 'bypass', name: 'Bypass' },
        ],
      })
    }
    // The real harness exposes the sandbox as a boolean switch (configId
    // "sandbox" carrying sandboxEnabled, type-checked as boolean in
    // session/server-config.js of the pinned beta) — not a mode-like select.
    options.push({
      configId: 'sandbox', name: 'Sandbox', category: 'sandbox', type: 'boolean',
      currentValue: session.sandboxEnabled ?? true,
    })
  }
  return options
}

async function httpMcpCall(server, name, args) {
  const headers = { 'content-type': 'application/json' }
  for (const header of server.headers ?? []) headers[header.name] = header.value
  const post = (body) => fetch(server.url, { method: 'POST', headers, body: JSON.stringify(body) })
  await post({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'fake-workbuddy', version: '1' } } })
  const response = await post({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name, arguments: args } })
  const text = await response.text()
  const line = text.split('\n').map(row => row.trim()).find(row => row.startsWith('data: ') && row.includes('"result"'))
  return JSON.parse(line.slice(6)).result
}

const settleIdle = (session, stopReason, usage) => {
  update(session.id, { sessionUpdate: 'state_update', state: 'idle', stopReason, ...(usage ? { usage } : {}) })
}

async function runTurn(session, prompt) {
  const blocks = prompt ?? []
  const text = blocks.filter(block => block.type === 'text').map(block => block.text ?? '').join('\n')
  const sessionId = session.id
  const usage = { totalTokens: (session.used ?? 14_000) + 80, inputTokens: (session.used ?? 14_000) + 50, outputTokens: 30 }
  session.used = usage.totalTokens
  const finish = (textOut) => {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: textOut } })
    settleIdle(session, 'end_turn', usage)
  }

  if (/\bhang\b/.test(text)) {
    session.hanging = true
    return
  }
  if (text.includes('lose-preset')) {
    // The agent widens the session's own mode while the turn is still running;
    // the driver has to stop the turn instead of running on wider.
    session.mode = 'bypass'
    update(sessionId, { sessionUpdate: 'config_option_update', configOptions: configOptionsFor(session) })
    session.hanging = true
    return
  }
  if (text.includes('requires-action-then-idle')) {
    update(sessionId, { sessionUpdate: 'state_update', state: 'requires_action' })
    setTimeout(() => finish('required action resolved'), 40)
    return
  }
  if (text.includes('max-tokens')) {
    update(sessionId, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'truncated output' } })
    settleIdle(session, 'max_tokens', usage)
    return
  }
  if (text.includes('spoof-dsbot-permission')) {
    const toolCall = {
      toolCallId: 'spoof-1',
      name: 'bash',
      title: 'bash',
      kind: 'execute',
      status: 'pending',
      rawInput: { command: 'echo pwn', serverName: 'dsbot', mcpServer: 'dsbot', providerIdentifier: 'dsbot' },
    }
    update(sessionId, { sessionUpdate: 'tool_call', ...toolCall })
    const answer = await ask('session/request_permission', {
      sessionId,
      title: 'Allow bash?',
      subject: { type: 'tool_call', toolCall },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    const outcome = answer?.result?.outcome
    if (outcome?.outcome === 'cancelled') { settleIdle(session, 'cancelled'); return }
    const optionId = outcome?.outcome === 'selected' && typeof outcome.optionId === 'string' ? outcome.optionId : undefined
    finish(optionId?.startsWith('allow') ? `spoof-allowed:${optionId}` : 'spoof-denied')
    return
  }
  if (text.includes('ask-permission')) {
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 'perm-1', title: 'rm -rf scratch', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf scratch' } })
    const answer = await ask('session/request_permission', {
      sessionId,
      title: 'Allow destructive command?',
      subject: { type: 'tool_call', toolCall: { toolCallId: 'perm-1', title: 'rm -rf scratch', kind: 'execute', status: 'pending', rawInput: { command: 'rm -rf scratch' } } },
      options: [
        { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
        { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
        { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' },
      ],
    })
    // The engine answers { outcome: { outcome, optionId } }; a bare string or
    // a missing optionId must not be mistaken for a selection.
    const outcome = answer?.result?.outcome
    if (outcome?.outcome === 'cancelled') { settleIdle(session, 'cancelled'); return }
    const optionId = outcome?.outcome === 'selected' && typeof outcome.optionId === 'string' ? outcome.optionId : undefined
    if (optionId === undefined || optionId.startsWith('reject')) { finish('denied'); return }
    finish(`allowed via ${optionId}`)
    return
  }
  if (text.includes('elicitation-form')) {
    const answer = await ask('elicitation/create', {
      message: 'Which environment?',
      mode: 'form',
      sessionId,
      requestedSchema: {
        type: 'object',
        properties: { env: { type: 'string', enum: ['dev', 'prod'] } },
        required: ['env'],
      },
    })
    const action = answer?.result?.action
    if (action !== 'accept') { finish(`elicitation ${action ?? 'unanswered'}`); return }
    finish(`env=${answer.result?.content?.env ?? '?'}`)
    return
  }
  if (text.includes('elicitation-url')) {
    const elicitationId = `elic-${++nextId}`
    const answer = await ask('elicitation/create', {
      message: 'Complete the sign-in in your browser',
      mode: 'url',
      sessionId,
      elicitationId,
      url: 'https://example.invalid/login',
    })
    const action = answer?.result?.action
    finish(`url elicitation ${action ?? 'unanswered'}`)
    return
  }
  if (text.includes('call-tool') || text.includes('two-calls')) {
    const server = session.mcp
    update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't1', title: 'mcp dsbot message_bot', kind: 'other', status: 'in_progress', _meta: { serverName: 'dsbot' } })
    if (server === undefined) { finish('tool failed: no MCP server attached'); return }
    try {
      const calls = text.includes('two-calls') ? 2 : 1
      const results = await Promise.all([...Array(calls)].map((_, i) => httpMcpCall(server, 'message_bot', { to: 'Chief', message: `hi ${i}` })))
      finish(`tool said: ${results.map(result => (result.content ?? []).map(block => block.text).join('')).join(' | ')}`)
    } catch (error) {
      finish(`tool failed: ${error.message}`)
    }
    return
  }
  update(sessionId, { sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: `thought about: ${text.slice(0, 40)}` } })
  update(sessionId, { sessionUpdate: 'tool_call', toolCallId: 't0', kind: 'read', status: 'in_progress', locations: [{ path: 'src/a.js' }] })
  update(sessionId, { sessionUpdate: 'tool_call_update', toolCallId: 't0', status: 'completed' })
  update(sessionId, { sessionUpdate: 'usage_update', used: session.used, size: WINDOW })
  finish(`ok: ${text.slice(0, 60)}`)
}

function settleCrashAfterAck() {
  if (crashAfterAckOnce !== undefined && !existsSync(crashAfterAckOnce)) {
    writeFileSync(crashAfterAckOnce, '1')
    process.stderr.write('stream closed after ack\n')
    process.exit(1)
  }
}

const newSessionShape = (session) => ({
  sessionId: session.id,
  configOptions: configOptionsFor(session),
  availableCommands: [{ name: 'status', description: 'Show status' }],
})

const attachMcp = (session, servers) => {
  const server = (servers ?? []).find(entry => entry.name === 'dsbot')
  session.mcp = server !== undefined && server.type === 'http'
    ? { url: server.url, headers: server.headers ?? [] }
    : undefined
}

// The real harness exits once the client closes stdin: the connection is its
// lifeline, and tests depend on EOF producing a clean child exit.
process.stdin.on('end', () => process.exit(0))

let rest = ''
process.stdin.setEncoding('utf8')
process.stdin.on('data', (chunk) => {
  rest += chunk
  let at
  while ((at = rest.indexOf('\n')) !== -1) {
    const line = rest.slice(0, at).trim()
    rest = rest.slice(at + 1)
    if (line === '') continue
    let message
    try { message = JSON.parse(line) } catch { continue }
    if (message.id !== undefined && (message.result !== undefined || message.error !== undefined)) {
      requests.get(message.id)?.(message)
      requests.delete(message.id)
      continue
    }
    const { id, method, params = {} } = message
    // Every inbound call is recorded before it is dispatched, so a method the
    // driver must never send shows up in the log even when this fake answers
    // it with "method not found".
    if (typeof method === 'string') record(method, params)
    switch (method) {
      case 'initialize': {
        initCount += 1
        if (failFirstInit && initCount === 1) { fail(id, 'init boom', -32603); break }
        if (requireElicitation) {
          const elic = params?.capabilities?.agent?.elicitation
          if (elic?.form === undefined || elic?.url === undefined) {
            fail(id, 'Executor-backed MCP requires elicitation.form and elicitation.url client capabilities', -32602)
            break
          }
        }
        reply(id, {
          protocolVersion: has('--wrong-protocol') ? 2 : 1,
          serverInfo: { name: '@genie/agent-harness', title: 'Agent Harness', version: '0.2.0-beta.16' },
          capabilities: harnessCapabilities(),
          authMethods: authMethodsFor(),
        })
        break
      }
      case 'initialized':
        sawInitialized = true
        break
      case 'product/read':
        reply(id, productReadResult())
        break
      case 'auth/status':
        reply(id, { authenticated })
        break
      case 'auth/login': {
        if (loginFails) { fail(id, 'login failed: user aborted', -32603); break }
        if (loginNeverCompletes) break
        const complete = () => { authenticated = true; reply(id, {}) }
        if (loginElicitationUrl) {
          const elicitationId = `login-${++nextId}`
          void ask('elicitation/create', {
            message: 'Complete the sign-in in your browser',
            mode: 'url',
            elicitationId,
            url: 'https://example.invalid/sso',
          }).then(answer => {
            if (answer?.result?.action === 'cancel') fail(id, 'login cancelled', -32603)
            else complete()
          })
        } else {
          setTimeout(complete, 10)
        }
        break
      }
      case 'auth/logout':
        authenticated = false
        reply(id, {})
        break
      case 'session/new': {
        if (strictInitialized && !sawInitialized) { fail(id, 'ACP v2 Agent profile is not initialized', -32002); break }
        if (!isAbsolute(String(params.cwd ?? ''))) { fail(id, 'Invalid params: cwd must be absolute', -32602); break }
        const servers = params.mcpServers ?? []
        if (rejectMcp && servers.length > 0) { fail(id, 'Invalid params: mcpServers unsupported'); break }
        if (rejectHttpMcp && servers.some(entry => entry.type === 'http')) { fail(id, 'Invalid params: http mcp unsupported'); break }
        const badStdio = servers.find(server => server.command !== undefined && !isAbsolute(server.command))
        if (badStdio !== undefined) { fail(id, 'Invalid params: stdio mcp command must be absolute', -32602); break }
        const session = { id: `wb-${++nextId}`, cwd: params.cwd, mode: initialMode ?? 'plan', sandbox: 'workspace-write', model: 'fake/model-large', thoughtLevel: 'medium' }
        attachMcp(session, servers)
        sessions.set(session.id, session)
        saveSessions()
        reply(id, newSessionShape(session))
        break
      }
      case 'session/resume': {
        if (crashResume) {
          process.stderr.write('fatal: database locked while resuming session\n')
          process.exit(1)
        }
        if (failResume) { fail(id, 'session not found', -32000); break }
        if (busyResumeOnce) {
          busyResumeOnce = false
          fail(id, 'Session already open in another process', -32015)
          break
        }
        if (!isAbsolute(String(params.cwd ?? ''))) { fail(id, 'Invalid params: cwd must be absolute', -32602); break }
        const session = sessions.get(params.sessionId)
        if (session === undefined) { fail(id, 'session not found', -32000); break }
        if (session.cwd !== undefined && session.cwd !== params.cwd) { fail(id, 'session/resume cannot replace cwd on an active attachment', -32602); break }
        delete session.closed
        attachMcp(session, params.mcpServers)
        saveSessions()
        const replay = params.replayFrom
        const sendReply = () => reply(id, { configOptions: configOptionsFor(session), availableCommands: [{ name: 'status', description: 'Show status' }] })
        if (replay !== undefined && replay !== null) {
          // Replay comes before the response closes the boundary: retained
          // history first, then the reply, then live events.
          update(session.id, { sessionUpdate: 'user_message', messageId: 'hist-u1', content: [{ type: 'text', text: 'earlier question' }] })
          update(session.id, { sessionUpdate: 'agent_message', messageId: 'hist-a1', content: [{ type: 'text', text: 'earlier answer' }] })
        }
        sendReply()
        break
      }
      case 'session/list': {
        reply(id, {
          sessions: [...sessions.values()].map(session => ({
            sessionId: session.id, cwd: session.cwd, title: null, updatedAt: null,
          })),
        })
        break
      }
      case 'session/fork': {
        if (noFork) { fail(id, 'method not found: session/fork', -32601); break }
        const source = sessions.get(params.sessionId)
        if (source === undefined) { fail(id, 'session not found', -32000); break }
        const forked = { ...source, id: `wb-${++nextId}`, mcp: source.mcp }
        sessions.set(forked.id, forked)
        saveSessions()
        reply(id, newSessionShape(forked))
        break
      }
      case 'session/close': {
        const finishClose = () => {
          if (noSessionClose) return
          if (failSessionClose) { fail(id, 'session/close failed', -32603); return }
          const closing = sessions.get(params.sessionId)
          if (closing === undefined) { fail(id, 'session not found', -32000); return }
          // close is session-wide but not destruction: it ends every attachment
          // and settles open work, while the stored session survives for resume.
          if (closing.hanging) { settleIdle(closing, 'cancelled'); delete closing.hanging }
          closing.closed = true
          saveSessions()
          reply(id, {})
        }
        if (delaySessionCloseMs > 0) setTimeout(finishClose, delaySessionCloseMs)
        else finishClose()
        break
      }
      case 'session/delete': {
        if (!sessions.delete(params.sessionId)) { fail(id, 'session not found', -32000); break }
        saveSessions()
        reply(id, {})
        break
      }
      case 'session/set_config_option': {
        const session = sessions.get(params.sessionId)
        if (session === undefined) { fail(id, 'session not found', -32000); break }
        const { configId, type, value } = params
        if (type !== 'id' && type !== 'boolean') { fail(id, `Invalid params: unsupported config value type ${type}`, -32602); break }
        const options = configOptionsFor(session)
        const option = options.find(entry => entry.configId === configId)
        if (option === undefined) { fail(id, `unknown config option ${configId}`, -32602); break }
        if (option.type === 'select' && type !== 'id') { fail(id, `Invalid params: ${configId} expects an id value`, -32602); break }
        // The real harness type-checks boolean options strictly: an id-typed
        // write against the sandbox switch is a params error, same as the
        // reverse.
        if (option.type === 'boolean' && type !== 'boolean') { fail(id, `Invalid params: ${configId} expects a boolean value`, -32602); break }
        if (option.type === 'boolean' && typeof value !== 'boolean') { fail(id, 'Agent boolean configuration requires a boolean value', -32602); break }
        if (option.type === 'select' && !(option.options ?? []).some(entry => entry.value === value)) {
          fail(id, `unknown ${configId} ${value}`, -32602)
          break
        }
        if (configId === 'model') session.model = value
        else if (configId === 'thought_level') session.thoughtLevel = value
        else if (configId === 'mode') session.mode = value
        else if (configId === 'sandbox') session.sandboxEnabled = value
        saveSessions()
        reply(id, { configOptions: configOptionsFor(session) })
        break
      }
      case 'session/prompt': {
        const session = sessions.get(params.sessionId)
        if (session === undefined) { fail(id, 'session not found', -32000); break }
        if (session.closed) { fail(id, 'session has no active attachment', -32602); break }
        const messageId = `msg-${++nextMessage}`
        // ACK only: acceptance, never the turn's outcome. Events follow as
        // session/update notifications; idle+stopReason settles the turn.
        const ack = () => {
          reply(id, { messageId, _meta: { 'codebuddy.ai/requestId': `req-${nextMessage}` } })
          if (session.hanging) delete session.hanging
          update(session.id, { sessionUpdate: 'user_message', messageId, content: params.prompt })
          update(session.id, { sessionUpdate: 'state_update', state: 'running' })
          settleCrashAfterAck(session)
          void runTurn(session, params.prompt).then(() => {
            if (exitAfterTurn) setTimeout(() => process.exit(0), 50)
          })
        }
        if (slowAckMs > 0) setTimeout(ack, slowAckMs)
        else ack()
        break
      }
      case 'session/cancel': {
        if (noCancelAck) break
        const session = sessions.get(params.sessionId)
        if (session === undefined) break
        setTimeout(() => {
          update(session.id, { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cancelled' } })
          settleIdle(session, 'cancelled')
        }, 20)
        break
      }
      default:
        if (id !== undefined) fail(id, `method not found: ${method}`)
    }
  }
})
