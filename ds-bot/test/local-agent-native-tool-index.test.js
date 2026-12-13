import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { install as installGroups } from '../src/host/groups.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installStore } from '../src/host/store.js'

function makeMockCtx() {
  const emitter = new EventEmitter()
  const services = new Map()
  const disposers = []
  return {
    logger: { info() {}, warn() {}, error() {}, debug() {} },
    on(event, fn) { emitter.on(event, fn); return () => emitter.off(event, fn) },
    emit(event, ...args) { emitter.emit(event, ...args) },
    effect(fn) {
      const stop = fn?.()
      if (typeof stop === 'function') disposers.push(stop)
    },
    async dispose() {
      for (const stop of disposers.splice(0).reverse()) await stop()
    },
    get(name) { return services.get(name) },
    set(name, value) { services.set(name, value) },
    systemPrompt: {
      section() { return () => {} },
    },
    llm: {
      async resolveModelInfo() { return { context: { contextWindow: 100_000 }, defaultMaxTokens: 4_000 } },
    },
    workspaceRegistry: {
      async archiveSession() {},
    },
  }
}

async function makeArchiveEnv(t, {
  bots,
  sessionEvents,
  liveSessions = new Map(),
  redactSecrets,
  readOnly = () => undefined,
  preSeedDb,
  blockSqlite = false,
} = {}) {
  const home = mkdtempSync(join(tmpdir(), 'dsb-native-tool-idx-'))
  const ctx = makeMockCtx()
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })

  if (typeof preSeedDb === 'function') preSeedDb(home)
  if (blockSqlite) {
    // Making `chat-index.sqlite` a directory forces SQLite open failure so chat-index
    // cleanly exercises its non-SQLite log-scan fallback path.
    mkdirSync(join(home, 'chat-index.sqlite'), { recursive: true })
  }

  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1,
    revision: 1,
    bots,
    rooms: {},
    exchanges: [],
    prefs: {},
  }))

  ctx.set('agents', liveSessions)
  ctx.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }

  const rt = {
    ctx,
    home,
    statePath: join(home, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
    readOnly,
    ...(typeof redactSecrets === 'function' ? { redactSecrets } : {}),
  }

  installStore(rt)
  if (typeof readOnly === 'function') rt.readOnly = readOnly
  installContextRuntime(rt)
  installChatIndex(rt)
  installParts(rt)
  installGroups(rt)
  await rt.load()

  const readOwnChat = rt.teamTools.find(tool => tool.name === 'read_own_chat')
  assert.ok(readOwnChat, 'read_own_chat tool must be registered')
  return { home, ctx, rt, readOwnChat }
}

function makeAdapterForDriver({ rt, home, spawnEngine, preset = 'full-access' }) {
  const records = new Map()
  return new LocalAgentAdapter({
    rt,
    home,
    customAgents: () => [],
    profiles: () => [],
    findExecutable: () => process.execPath,
    spawnEngine,
    record: id => records.get(id),
    saveRecord: (id, rec) => records.set(id, rec),
    patchRecord: (id, patch) => {
      const cur = records.get(id)
      if (cur) Object.assign(cur, patch)
    },
    presetFor: () => preset,
    cwdFor: async () => home,
    toolsFor: () => [],
    onTool: async () => ({ content: 'ok', isError: false }),
    isBotSession: () => true,
  })
}

async function drainStream(adapter, options) {
  let text = ''
  const events = []
  for await (const chunk of adapter.stream(options)) {
    events.push(chunk)
    if (chunk.type === 'text-delta') text += chunk.text
  }
  return { text, events }
}

test('ACP (local-antigravity) native CLI tools, errors, external MCP, streaming update dedup, and read-only denials are indexed without duplicating dsbot MCP calls', async (t) => {
  const sessionId = 'dm-agy-1'
  const dshEvents = [
    { seq: 0, time: 1000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 1001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Inspect parts.js, run tests, check github issues, and list bots' }] } },
    { seq: 2, time: 1002, type: 'step/start', data: { turn: 1, step: 1 } },
    // Existing DSH-bridged dsbot MCP call (`dsbot-mcp-1`) — must NOT be duplicated by native indexing.
    { seq: 3, time: 1003, type: 'tool/call', data: { callId: 'dsbot-mcp-1', name: 'list_bots', arguments: '{}' } },
    { seq: 4, time: 1004, type: 'tool/result', data: { message: { toolCallId: 'dsbot-mcp-1', ok: true, content: [{ type: 'text', text: '["Builder"]' }] } } },
  ]
  const sessionEvents = new Map([[sessionId, dshEvents]])
  const liveSessions = new Map([[sessionId, { session: { id: sessionId, get seq() { return dshEvents.length } } }]])

  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: {
      b1: { id: 'b1', name: 'AgyBot', sessionId, createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents,
    liveSessions,
  })

  // Drive a REAL AcpEngine (`onNotice` + `onToolRecord` hook) wired into a REAL LocalAgentAdapter.stream().
  let currentPreset = 'full-access'
  const onToolRecord = (sid, record) => rt.recordLocalAgentTool?.(sid, record)
  const acpEngine = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity', kind: 'acp', cmd: 'agy', args: ['acp'] }, { onToolRecord })
  const driverBridge = {
    route: 'local-antigravity',
    async open(dshSid) {
      const session = acpEngine.createSession(dshSid)
      session.acpSessionId = 'acp-sess-1'
      acpEngine.sessions.set(dshSid, session)
      return session
    },
    prompt(session) {
      session.running = true
      queueMicrotask(() => {
        // 1) Native read_file with multiple streaming updates (pending -> in_progress -> completed) -> must dedup to 1 row.
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'agy-read-1',
            name: 'read_file',
            kind: 'read',
            title: 'Read src/host/parts.js',
            status: 'pending',
            rawInput: { Path: '/repo/src/host/parts.js', StartLine: 1, EndLine: 20 },
            locations: [{ path: '/repo/src/host/parts.js' }],
          },
        })
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy-read-1',
            status: 'in_progress',
          },
        })
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy-read-1',
            status: 'completed',
            content: [{ type: 'content', content: { type: 'text', text: 'export function historyEntry(event) { /* parts content */ }' } }],
          },
        })

        // 2) Native run_command that exits non-zero (failed) -> must appear in only_errors & recall.
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'agy-cmd-fail',
            name: 'run_command',
            kind: 'execute',
            title: 'Run npm test',
            status: 'in_progress',
            rawInput: { CommandLine: 'npm test -- test/foo.test.js' },
          },
        })
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy-cmd-fail',
            status: 'failed',
            rawOutput: { exitCode: 1, stderr: 'AssertionError: native_cli_boom in foo.test.js' },
          },
        })

        // 3) External MCP call via call_mcp_tool (non-dsbot server `github`) -> must be indexed!
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'agy-ext-mcp',
            name: 'call_mcp_tool',
            kind: 'other',
            status: 'in_progress',
            rawInput: { ServerName: 'github', ToolName: 'list_issues', Arguments: { repo: 'Fei-Craft/DS-Bot' } },
          },
        })
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy-ext-mcp',
            status: 'completed',
            rawOutput: { issues: ['#3821'] },
          },
        })

        // 4) dsbot MCP call reported by ACP -> must be SKIPPED so dsbot-mcp-1 is never duplicated!
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'agy-dsbot-dup',
            name: 'call_mcp_tool',
            status: 'in_progress',
            rawInput: { ServerName: 'dsbot', ToolName: 'list_bots', Arguments: {} },
          },
        })
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'agy-dsbot-dup',
            status: 'completed',
            rawOutput: '["Builder"]',
          },
        })

        // 5) Permission denial in read-only mode (adapter auto-refuses and records error).
        currentPreset = 'read-only'
        session.push({
          type: 'permission',
          id: 'perm-ro-1',
          action: 'Edit /repo/src/host/readonly.js',
          detail: 'Edit file',
          changes: true,
          options: [{ optionId: 'reject', kind: 'reject_once' }],
          reply() {},
        })

        acpEngine.onNotice('session/update', {
          sessionId: 'acp-sess-1',
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Finished inspecting.' } },
        })
        session.running = false
        session.push({ type: 'done', reason: 'end_turn' })
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }

  const adapter = makeAdapterForDriver({
    rt,
    home,
    spawnEngine: () => driverBridge,
  })
  t.after(() => adapter.dispose())
  adapter.deps.presetFor = () => currentPreset

  const { text } = await drainStream(adapter, {
    provider: 'local-antigravity',
    model: 'default',
    sessionId,
    messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'Run checks' }] }],
  })
  assert.equal(text, 'Finished inspecting.')
  // Confirm DSH event log was NOT polluted with synthetic tool/call or tool/result events.
  assert.equal(dshEvents.length, 5)

  const exec = { agent: { id: sessionId } }

  // 1) view: "tools" includes native read_file, run_command, github/list_issues, permission denial, and single list_bots.
  const allTools = await readOwnChat.execute({ view: 'tools', limit: 20 }, exec)
  assert.match(allTools, /read_file.*-> ok \[call_id: cli-agy-read-1\]/)
  assert.match(allTools, /run_command.*-> error \[call_id: cli-agy-cmd-fail\]/)
  assert.match(allTools, /github\/list_issues.*-> ok \[call_id: cli-agy-ext-mcp\]/)
  assert.match(allTools, /Blocked in read-only mode.*readonly\.js/)
  // Exact count checks: streaming read_file updates deduped to 1, dsbot list_bots NOT duplicated!
  assert.equal((allTools.match(/cli-agy-read-1/g) ?? []).length, 1, 'streaming tool_call_update must dedup to 1 row')
  assert.equal((allTools.match(/\blist_bots\b/g) ?? []).length, 1, 'dsbot MCP list_bots must appear exactly once')
  assert.doesNotMatch(allTools, /agy-dsbot-dup/)

  // 2) only_errors: true surfaces native run_command failure & read-only permission denial, omits ok tools.
  const errorsOnly = await readOwnChat.execute({ only_errors: true }, exec)
  assert.match(errorsOnly, /run_command.*-> error \[call_id: cli-agy-cmd-fail\]/)
  assert.match(errorsOnly, /native_cli_boom/)
  assert.match(errorsOnly, /Blocked in read-only mode/)
  assert.doesNotMatch(errorsOnly, /cli-agy-read-1/)
  assert.doesNotMatch(errorsOnly, /dsbot-mcp-1/)

  // 3) tool filter finds native run_command and external MCP tool.
  const cmdOnly = await readOwnChat.execute({ tool: 'run_command' }, exec)
  assert.match(cmdOnly, /cli-agy-cmd-fail/)
  assert.doesNotMatch(cmdOnly, /cli-agy-read-1/)
  const extMcp = await readOwnChat.execute({ tool: 'list_issues' }, exec)
  assert.match(extMcp, /cli-agy-ext-mcp/)

  // 4) file filter finds native read_file on src/host/parts.js.
  const fileHits = await readOwnChat.execute({ file: 'src/host/parts.js' }, exec)
  assert.match(fileHits, /read_file.*\[call_id: cli-agy-read-1\]/)

  // 5) call_id recall returns full native tool output.
  const recalled = await readOwnChat.execute({ call_id: 'cli-agy-cmd-fail' }, exec)
  assert.match(recalled, /run_command \(cli-agy-cmd-fail, error\)/)
  assert.match(recalled, /AssertionError: native_cli_boom in foo\.test\.js/)

  // 6) browse with include_tools: true includes native CLI tools inline once Turn 1 closes and Turn 2 asks.
  dshEvents.push(
    { seq: 5, time: 1010, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Finished inspecting.' }] } } },
    { seq: 6, time: 1011, type: 'turn/end', data: { turn: 1 } },
    { seq: 7, time: 1020, type: 'turn/start', data: { turn: 2 } },
    { seq: 8, time: 1021, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Browse history' }] } },
  )
  const browsed = await readOwnChat.execute({ view: 'browse', include_tools: true, limit: 20 }, exec)
  assert.match(browsed, /Tool: read_file.*\[call_id: cli-agy-read-1\]/)
  assert.match(browsed, /Tool: run_command.*-> error \[call_id: cli-agy-cmd-fail\]/)
})

test('Codex and Claude native CLI tool calls and errors are indexed while dsbot MCP calls are excluded', async (t) => {
  const codexSid = 'dm-codex-1'
  const claudeSid = 'dm-claude-1'
  const codexEvents = [
    { seq: 0, time: 2000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 2001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Codex task' }] } },
    { seq: 2, time: 2002, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 2003, type: 'tool/call', data: { callId: 'dsbot-mcp-c1', name: 'delegate_work', arguments: '{}' } },
    { seq: 4, time: 2004, type: 'tool/result', data: { message: { toolCallId: 'dsbot-mcp-c1', ok: true, content: [{ type: 'text', text: 'delegated' }] } } },
  ]
  const claudeEvents = [
    { seq: 0, time: 3000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 3001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Claude task' }] } },
    { seq: 2, time: 3002, type: 'step/start', data: { turn: 1, step: 1 } },
    { seq: 3, time: 3003, type: 'tool/call', data: { callId: 'dsbot-mcp-cl1', name: 'list_bots', arguments: '{}' } },
    { seq: 4, time: 3004, type: 'tool/result', data: { message: { toolCallId: 'dsbot-mcp-cl1', ok: true, content: [{ type: 'text', text: '["ClaudeBot"]' }] } } },
  ]
  const sessionEvents = new Map([[codexSid, codexEvents], [claudeSid, claudeEvents]])
  const liveSessions = new Map([
    [codexSid, { session: { id: codexSid, get seq() { return codexEvents.length } } }],
    [claudeSid, { session: { id: claudeSid, get seq() { return claudeEvents.length } } }],
  ])

  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: {
      bCodex: { id: 'bCodex', name: 'CodexBot', sessionId: codexSid, createdAt: 1, segments: [], tasks: [] },
      bClaude: { id: 'bClaude', name: 'ClaudeBot', sessionId: claudeSid, createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents,
    liveSessions,
  })

  // 1) Drive REAL CodexEngine.onNotice (`onToolRecord` hook) through LocalAgentAdapter.
  const onToolRecord = (sid, record) => rt.recordLocalAgentTool?.(sid, record)
  const codexEngine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI', kind: 'codex', cmd: 'codex' }, { onToolRecord })
  const codexBridge = {
    route: 'local-codex-cli',
    async open(dshSid) {
      const thread = codexEngine.threadFor(dshSid)
      thread.threadId = 'thr-1'
      return thread
    },
    prompt() {
      queueMicrotask(() => {
        codexEngine.onNotice('turn/started', { threadId: 'thr-1', turn: { id: 'turn-1' } })
        // Native commandExecution failing with exitCode 2
        codexEngine.onNotice('item/started', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-cmd-1', type: 'commandExecution', command: ['/bin/bash', '-lc', 'pytest tests/api.py'], cwd: '/repo' },
        })
        codexEngine.onNotice('item/completed', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-cmd-1', type: 'commandExecution', command: ['/bin/bash', '-lc', 'pytest tests/api.py'], status: 'failed', exitCode: 2, aggregatedOutput: 'FAILED tests/api.py::test_auth' },
        })
        // Native fileChange editing src/codex-target.js
        codexEngine.onNotice('item/started', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-edit-1', type: 'fileChange', changes: [{ path: 'src/codex-target.js', kind: 'update' }] },
        })
        codexEngine.onNotice('item/completed', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-edit-1', type: 'fileChange', status: 'completed', changes: [{ path: 'src/codex-target.js', kind: 'update' }] },
        })
        // External MCP call (github) -> indexed; dsbot MCP call -> skipped!
        codexEngine.onNotice('item/started', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-mcp-ext', type: 'mcpToolCall', server: 'github', tool: 'get_pr', arguments: { pr: 42 } },
        })
        codexEngine.onNotice('item/completed', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-mcp-ext', type: 'mcpToolCall', server: 'github', tool: 'get_pr', status: 'completed', result: { title: 'Fix PR 42' } },
        })
        codexEngine.onNotice('item/started', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-mcp-dsbot', type: 'mcpToolCall', server: 'dsbot', tool: 'delegate_work', arguments: {} },
        })
        codexEngine.onNotice('item/completed', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-mcp-dsbot', type: 'mcpToolCall', server: 'dsbot', tool: 'delegate_work', status: 'completed', result: 'delegated' },
        })
        codexEngine.onNotice('item/completed', {
          threadId: 'thr-1',
          turnId: 'turn-1',
          item: { id: 'cx-msg-1', type: 'agentMessage', text: 'Codex done.' },
        })
        codexEngine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 'turn-1', status: 'completed' } })
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }

  // 2) Drive REAL ClaudeEngine (ClaudeSession.onLine) through LocalAgentAdapter.
  const claudeEngine = new ClaudeEngine('local-claude-code', { id: 'claude-code', name: 'Claude Code', kind: 'claude', cmd: 'claude' })
  const claudeBridge = {
    route: 'local-claude-code',
    async open(dshSid) {
      // Create a real ClaudeSession instance via ClaudeEngine's internal map by invoking a lightweight fake start.
      const origOpen = claudeEngine.open.bind(claudeEngine)
      assert.equal(typeof origOpen, 'function')
      // Reuse ClaudeSession class by constructing through a real engine session with stubbed child.
      let createdSession
      const fakeSpawn = new ClaudeEngine('local-claude-code', { id: 'claude-code', name: 'Claude Code', kind: 'claude', cmd: 'claude' }, { onToolRecord })
      // Trigger ClaudeSession creation via prototype access on a live session without spawning a real binary:
      // we spawn a trivial node one-liner that waits on stdin, then feed real stream-json lines via session.onLine().
      fakeSpawn.findExecutable = () => process.execPath
      fakeSpawn.engine = { id: 'claude-code', name: 'Claude Code', kind: 'claude', cmd: process.execPath, args: ['-e', 'process.stdin.resume()'] }
      createdSession = await fakeSpawn.open(dshSid, { cwd: home, system: 'test' })
      t.after(() => fakeSpawn.close().catch(() => {}))
      return createdSession
    },
    prompt(session) {
      session.running = true
      session.pendingPrompts = 1
      queueMicrotask(() => {
        session.onLine(JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_read_1', name: 'Read', input: { file_path: '/repo/src/claude-target.js' } },
              { type: 'tool_use', id: 'toolu_bash_err', name: 'Bash', input: { command: 'npm run broken' } },
              { type: 'tool_use', id: 'toolu_dsbot_dup', name: 'mcp__dsbot__list_bots', input: {} },
            ],
          },
        }))
        session.onLine(JSON.stringify({
          type: 'user',
          message: {
            content: [
              { type: 'tool_result', tool_use_id: 'toolu_read_1', content: 'console.log("claude file ok")', is_error: false },
              { type: 'tool_result', tool_use_id: 'toolu_bash_err', content: [{ type: 'text', text: 'ERR! missing script: broken' }], is_error: true },
              { type: 'tool_result', tool_use_id: 'toolu_dsbot_dup', content: '["ClaudeBot"]', is_error: false },
            ],
          },
        }))
        session.onLine(JSON.stringify({
          type: 'assistant',
          message: { content: [{ type: 'text', text: 'Claude done.' }] },
        }))
        session.onLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }))
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }

  const adapter = makeAdapterForDriver({
    rt,
    home,
    spawnEngine: (_kind, route) => (route === 'local-codex-cli' ? codexBridge : claudeBridge),
  })
  t.after(() => adapter.dispose())

  const codexRes = await drainStream(adapter, {
    provider: 'local-codex-cli',
    model: 'default',
    sessionId: codexSid,
    messages: [{ id: 'm-cx', role: 'user', content: [{ type: 'text', text: 'Codex task' }] }],
  })
  assert.equal(codexRes.text, 'Codex done.')

  const claudeRes = await drainStream(adapter, {
    provider: 'local-claude-code',
    model: 'default',
    sessionId: claudeSid,
    messages: [{ id: 'm-cl', role: 'user', content: [{ type: 'text', text: 'Claude task' }] }],
  })
  assert.equal(claudeRes.text, 'Claude done.')

  // Verify Codex read_own_chat indexing
  const codexExec = { agent: { id: codexSid } }
  const codexTools = await readOwnChat.execute({ view: 'tools', limit: 20 }, codexExec)
  assert.match(codexTools, /commandExecution.*-> error \[call_id: cli-cx-cmd-1\]/)
  assert.match(codexTools, /fileChange.*-> ok \[call_id: cli-cx-edit-1\]/)
  assert.match(codexTools, /github\/get_pr.*-> ok \[call_id: cli-cx-mcp-ext\]/)
  assert.equal((codexTools.match(/\bdelegate_work\b/g) ?? []).length, 1, 'Codex dsbot delegate_work must not duplicate')
  assert.doesNotMatch(codexTools, /cx-mcp-dsbot/)

  const codexErr = await readOwnChat.execute({ only_errors: true }, codexExec)
  assert.match(codexErr, /FAILED tests\/api\.py::test_auth/)
  const codexFile = await readOwnChat.execute({ file: 'src/codex-target.js' }, codexExec)
  assert.match(codexFile, /cli-cx-edit-1/)
  const codexRecall = await readOwnChat.execute({ call_id: 'cli-cx-cmd-1' }, codexExec)
  assert.match(codexRecall, /FAILED tests\/api\.py::test_auth/)

  // Verify Claude read_own_chat indexing
  const claudeExec = { agent: { id: claudeSid } }
  const claudeTools = await readOwnChat.execute({ view: 'tools', limit: 20 }, claudeExec)
  assert.match(claudeTools, /Read.*-> ok \[call_id: cli-toolu_read_1\]/)
  assert.match(claudeTools, /Bash.*-> error \[call_id: cli-toolu_bash_err\]/)
  assert.equal((claudeTools.match(/\blist_bots\b/g) ?? []).length, 1, 'Claude dsbot list_bots must not duplicate')
  assert.doesNotMatch(claudeTools, /toolu_dsbot_dup/)

  const claudeErr = await readOwnChat.execute({ only_errors: true }, claudeExec)
  assert.match(claudeErr, /missing script: broken/)
  const claudeFile = await readOwnChat.execute({ file: 'src/claude-target.js' }, claudeExec)
  assert.match(claudeFile, /cli-toolu_read_1/)
  const claudeRecall = await readOwnChat.execute({ call_id: 'cli-toolu_bash_err' }, claudeExec)
  assert.match(claudeRecall, /ERR! missing script: broken/)
})

test('native CLI tools survive SQLite delete-and-rebuild, work in non-SQLite log-scan fallback, respect throughSeq bounds, and stay compatible with legacy logs', async (t) => {
  const sidCurrent = 'dm-persist-2'
  const sidLegacy = 'dm-legacy-1'
  const sessionEvents = new Map([
    [sidLegacy, [
      { seq: 0, time: 100, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 101, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Legacy part with no sidecar file' }] } },
      { seq: 2, time: 102, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Legacy answer' }] } } },
    ]],
    [sidCurrent, [
      { seq: 0, time: 200, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 201, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Run checks' }] } },
      { seq: 2, time: 202, type: 'step/start', data: { turn: 1, step: 1 } },
      { seq: 3, time: 203, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'Turn 1 done' }] } } },
      { seq: 4, time: 204, type: 'turn/end', data: { turn: 1 } },
      { seq: 5, time: 300, type: 'turn/start', data: { turn: 2 } },
      { seq: 6, time: 301, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Second turn' }] } },
    ]],
  ])

  const bots = {
    b1: {
      id: 'b1',
      name: 'PersistBot',
      sessionId: sidCurrent,
      createdAt: 1,
      segments: [{ sessionId: sidLegacy, endedAt: 150 }],
      tasks: [{
        id: 't-fork',
        title: 'Forked task',
        status: 'done',
        startedAt: 205,
        endedAt: 250,
        sessionId: 'task-fork-live',
        segments: [{ sessionId: sidCurrent, throughSeq: 4 }],
      }],
    },
  }
  sessionEvents.set('task-fork-live', [])

  // Boot 1: record native tools at seq 2 (before fork boundary 4) and seq 6 (after fork boundary 4).
  const env1 = await makeArchiveEnv(t, { bots, sessionEvents })
  assert.equal(typeof env1.rt.recordLocalAgentTool, 'function', 'rt.recordLocalAgentTool must be exported')
  env1.rt.recordLocalAgentTool(sidCurrent, {
    callId: 'persist-ok-1',
    seq: 2,
    time: 202,
    name: 'read_file',
    arguments: { Path: '/repo/src/before-fork.js' },
    ok: true,
    output: 'BEFORE_FORK_PAYLOAD',
  })
  env1.rt.recordLocalAgentTool(sidCurrent, {
    callId: 'persist-err-2',
    seq: 6,
    time: 302,
    name: 'run_command',
    arguments: { CommandLine: 'node broken.js' },
    ok: false,
    output: 'AFTER_FORK_CRASH_ERROR',
  })

  const exec = { agent: { id: sidCurrent } }
  const beforeRebuild = await env1.readOwnChat.execute({ view: 'tools' }, exec)
  assert.match(beforeRebuild, /cli-persist-ok-1/)
  assert.match(beforeRebuild, /cli-persist-err-2/)

  // Verify forked task (`throughSeq: 4`) sees seq=2 tool and EXCLUDES seq=6 tool!
  const forkTools = await env1.readOwnChat.execute({ view: 'tools', task: 't-fork' }, exec)
  assert.match(forkTools, /cli-persist-ok-1/)
  assert.doesNotMatch(forkTools, /cli-persist-err-2/)

  // Close Boot 1 and DELETE chat-index.sqlite completely to prove full rebuild from persisted sidecar!
  const persistedHome = env1.home
  await env1.ctx.dispose()
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(join(persistedHome, `chat-index.sqlite${suffix}`), { force: true })
  }
  assert.equal(existsSync(join(persistedHome, 'chat-index.sqlite')), false)

  // Boot 2 (cold SQLite rebuild on same home directory)
  const ctx2 = makeMockCtx()
  t.after(() => ctx2.dispose())
  ctx2.sessionController = {
    async page({ address, throughSeq, beforeSeq }) {
      const all = sessionEvents.get(address.sessionId) ?? []
      const filtered = all.filter(ev => (throughSeq === undefined || ev.seq <= throughSeq) && (beforeSeq === undefined || ev.seq < beforeSeq))
      return { records: filtered.map(event => ({ event })), hasMore: false, cursor: filtered.at(-1)?.seq }
    },
  }
  const rt2 = {
    ctx: ctx2,
    home: persistedHome,
    statePath: join(persistedHome, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
  }
  installStore(rt2)
  installContextRuntime(rt2)
  installChatIndex(rt2)
  installParts(rt2)
  installGroups(rt2)
  await rt2.load()
  const readOwnChat2 = rt2.teamTools.find(tool => tool.name === 'read_own_chat')

  const rebuiltErrors = await readOwnChat2.execute({ only_errors: true }, exec)
  assert.match(rebuiltErrors, /AFTER_FORK_CRASH_ERROR/)
  assert.match(rebuiltErrors, /cli-persist-err-2/)
  const rebuiltFile = await readOwnChat2.execute({ file: 'src/before-fork.js' }, exec)
  assert.match(rebuiltFile, /cli-persist-ok-1/)
  const rebuiltRecall = await readOwnChat2.execute({ call_id: 'cli-persist-ok-1' }, exec)
  assert.match(rebuiltRecall, /BEFORE_FORK_PAYLOAD/)
  // Legacy part with no sidecar works cleanly in overview.
  const overview = await readOwnChat2.execute({ view: 'overview' }, exec)
  assert.match(overview, /part 1/)
  assert.match(overview, /part 2.*2 tools \(1 err\)/)

  // FTS5 integrity check on rebuilt DB.
  const dbCheck = new DatabaseSync(join(persistedHome, 'chat-index.sqlite'))
  try {
    dbCheck.exec("INSERT INTO tool_lines(tool_lines) VALUES('integrity-check')")
  } finally {
    dbCheck.close()
  }
  await ctx2.dispose()

  // Boot 3 (non-SQLite log-scan fallback): force SQLite open failure by replacing chat-index.sqlite with a directory.
  for (const suffix of ['', '-wal', '-shm']) {
    rmSync(join(persistedHome, `chat-index.sqlite${suffix}`), { force: true })
  }
  mkdirSync(join(persistedHome, 'chat-index.sqlite'), { recursive: true })

  const ctx3 = makeMockCtx()
  t.after(() => ctx3.dispose())
  ctx3.sessionController = ctx2.sessionController
  const rt3 = {
    ctx: ctx3,
    home: persistedHome,
    statePath: join(persistedHome, 'state.json'),
    config: {},
    teamTools: [],
    roomProgress: new Map(),
    ledger: { importer() {}, append() {}, tail() { return [] }, read() { return [] }, after() { return [] }, records() { return [] }, lastSeq() { return 0 } },
    warn() {},
  }
  installStore(rt3)
  installContextRuntime(rt3)
  installChatIndex(rt3)
  installParts(rt3)
  installGroups(rt3)
  await rt3.load()
  const readOwnChat3 = rt3.teamTools.find(tool => tool.name === 'read_own_chat')

  const fallbackErrors = await readOwnChat3.execute({ only_errors: true }, exec)
  assert.match(fallbackErrors, /cli-persist-err-2/)
  assert.match(fallbackErrors, /AFTER_FORK_CRASH_ERROR/)
  const fallbackFile = await readOwnChat3.execute({ file: 'src/before-fork.js' }, exec)
  assert.match(fallbackFile, /cli-persist-ok-1/)
  const fallbackRecall = await readOwnChat3.execute({ call_id: 'cli-persist-ok-1' }, exec)
  assert.match(fallbackRecall, /BEFORE_FORK_PAYLOAD/)
  const fallbackBrowse = await readOwnChat3.execute({ view: 'browse', include_tools: true, limit: 20 }, exec)
  assert.match(fallbackBrowse, /Tool: run_command.*\[call_id: cli-persist-err-2\]/)
  const fallbackFork = await readOwnChat3.execute({ view: 'tools', task: 't-fork' }, exec)
  assert.match(fallbackFork, /cli-persist-ok-1/)
  assert.doesNotMatch(fallbackFork, /cli-persist-err-2/)
})

test('native CLI tool records redact secrets before touching disk or SQLite and respect read-only hosts', async (t) => {
  const sid = 'dm-secret-1'
  const secretToken = 'tok-private-bearer-987654321'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 100, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 101, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Check env' }] } },
  ]]])

  let readOnlyState = 'locked by another host'
  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'SecBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
    readOnly: () => readOnlyState,
    redactSecrets: text => String(text ?? '').replaceAll(secretToken, '[REDACTED]'),
  })

  // 1) Read-only host must NOT write sidecar files to disk.
  assert.equal(typeof rt.recordLocalAgentTool, 'function', 'rt.recordLocalAgentTool must be exported')
  rt.recordLocalAgentTool(sid, {
    callId: 'ro-skip-1',
    seq: 1,
    name: 'run_command',
    arguments: { CommandLine: 'echo ro' },
    ok: true,
    output: 'ro',
  })
  const sidecarDir = join(home, 'local-agent-tools')
  assert.equal(existsSync(sidecarDir), false, 'read-only host must never create or write native tool logs')

  // 2) Writable host redacts secrets BEFORE writing sidecar JSONL and SQLite.
  readOnlyState = undefined
  rt.recordLocalAgentTool(sid, {
    callId: 'sec-cmd-1',
    seq: 1,
    time: 105,
    name: 'run_command',
    arguments: { CommandLine: `curl -H "Authorization: ${secretToken}" https://example.com` },
    ok: false,
    output: `HTTP 401 unauthorized for token=${secretToken}`,
  })

  assert.equal(existsSync(sidecarDir), true)
  const files = readdirSync(sidecarDir)
  assert.ok(files.length > 0, 'native tool sidecar log should be written')
  const rawSidecar = readFileSync(join(sidecarDir, files[0]), 'utf8')
  assert.equal(rawSidecar.includes(secretToken), false, 'sidecar file on disk must never contain plaintext secret')
  assert.match(rawSidecar, /\[REDACTED\]/)

  const exec = { agent: { id: sid } }
  const out = await readOwnChat.execute({ only_errors: true }, exec)
  assert.equal(out.includes(secretToken), false, 'read_own_chat output must never leak plaintext secret')
  assert.match(out, /\[REDACTED\]/)
  const recalled = await readOwnChat.execute({ call_id: 'cli-sec-cmd-1' }, exec)
  assert.equal(recalled.includes(secretToken), false, 'call_id recall must never leak plaintext secret')
  assert.match(recalled, /\[REDACTED\]/)

  // Verify SQLite table contains zero plaintext secret as well.
  const dbCheck = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    const rows = dbCheck.prepare('SELECT args, files, text FROM tool_outputs WHERE session = ?').all(sid)
    assert.ok(rows.length >= 1)
    assert.equal(JSON.stringify(rows).includes(secretToken), false, 'SQLite must never store plaintext secret')
  } finally {
    dbCheck.close()
  }
})
