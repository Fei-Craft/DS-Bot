import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, truncateSync, unlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { install as installChatIndex } from '../src/host/chat-index.js'
import { install as installContextRuntime } from '../src/host/context-runtime.js'
import { install as installGroups } from '../src/host/groups.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { AcpEngine } from '../src/host/local-agents/acp.js'
import { LocalAgentAdapter } from '../src/host/local-agents/adapter.js'
import { ClaudeEngine } from '../src/host/local-agents/claude.js'
import { CodexEngine } from '../src/host/local-agents/codex.js'
import { install as installParts } from '../src/host/parts.js'
import { install as installRoster } from '../src/host/roster.js'
import { redactor } from '../src/host/secrets.js'
import { install as installSessionLifecycle } from '../src/host/session-lifecycle.js'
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
  withSessionLifecycle = false,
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
  if (withSessionLifecycle) installSessionLifecycle(rt)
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

test('cancelled, errored, or abnormally terminated turns flush in-flight native tools as ok: false across ACP, Claude, and Codex (#3821)', async (t) => {
  const acpSid = 'dm-cancel-acp'
  const claudeSid = 'dm-cancel-claude'
  const codexSid = 'dm-cancel-codex'
  const baseEvents = (text) => [
    { seq: 0, time: 4000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 4001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { seq: 2, time: 4002, type: 'step/start', data: { turn: 1, step: 1 } },
  ]
  const sessionEvents = new Map([
    [acpSid, baseEvents('ACP cancel and crash')],
    [claudeSid, baseEvents('Claude cancel and crash')],
    [codexSid, baseEvents('Codex cancel and crash')],
  ])
  const liveSessions = new Map([
    [acpSid, { session: { id: acpSid, get seq() { return sessionEvents.get(acpSid).length } } }],
    [claudeSid, { session: { id: claudeSid, get seq() { return sessionEvents.get(claudeSid).length } } }],
    [codexSid, { session: { id: codexSid, get seq() { return sessionEvents.get(codexSid).length } } }],
  ])
  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: {
      bAcp: { id: 'bAcp', name: 'AcpCancelBot', sessionId: acpSid, createdAt: 1, segments: [], tasks: [] },
      bClaude: { id: 'bClaude', name: 'ClaudeCancelBot', sessionId: claudeSid, createdAt: 1, segments: [], tasks: [] },
      bCodex: { id: 'bCodex', name: 'CodexCancelBot', sessionId: codexSid, createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents,
    liveSessions,
  })
  const onToolRecord = (sid, record) => rt.recordLocalAgentTool?.(sid, record)

  // 1) ACP: stopReason === 'cancelled', user cancel(session), and prompt RPC rejection
  const acpEngine = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity', kind: 'acp', cmd: 'agy', args: ['acp'] }, { onToolRecord })
  const peerQueue = []
  const fakePeer = {
    closeError: undefined,
    notify() {},
    request(method) {
      assert.equal(method, 'session/prompt')
      const deferred = Promise.withResolvers()
      peerQueue.push(deferred)
      return deferred.promise
    },
  }
  acpEngine.peer = fakePeer
  acpEngine.ensure = async () => fakePeer
  const acpSession = acpEngine.createSession(acpSid)
  acpSession.acpSessionId = 'acp-cancel-sess'
  acpSession._peer = fakePeer
  acpEngine.sessions.set(acpSid, acpSession)

  // 1a) Server-returned stopReason: 'cancelled' while tool is still in_progress
  const p1 = acpEngine.prompt(acpSession, [{ type: 'text', text: 'run' }])
  await new Promise(resolve => setImmediate(resolve))
  acpEngine.onNotice('session/update', {
    sessionId: 'acp-cancel-sess',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-stop-cancelled',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'sleep 99' },
    },
  })
  peerQueue.shift().resolve({ stopReason: 'cancelled' })
  await p1

  // 1b) User cancel(session) while tool is still in_progress
  const p2 = acpEngine.prompt(acpSession, [{ type: 'text', text: 'run2' }])
  await new Promise(resolve => setImmediate(resolve))
  acpEngine.onNotice('session/update', {
    sessionId: 'acp-cancel-sess',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-user-cancelled',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'make long-build' },
    },
  })
  acpEngine.cancel(acpSession)
  peerQueue.shift().resolve({ stopReason: 'cancelled' })
  await p2

  // 1c) RPC rejection / child crash while tool is still in_progress
  const p3 = acpEngine.prompt(acpSession, [{ type: 'text', text: 'run3' }])
  await new Promise(resolve => setImmediate(resolve))
  acpEngine.onNotice('session/update', {
    sessionId: 'acp-cancel-sess',
    update: {
      sessionUpdate: 'tool_call',
      toolCallId: 'acp-rpc-crashed',
      name: 'run_command',
      kind: 'execute',
      status: 'in_progress',
      rawInput: { CommandLine: 'node crash.js' },
    },
  })
  peerQueue.shift().reject(new Error('ACP child process crashed'))
  await p3

  const acpErrors = await readOwnChat.execute({ only_errors: true }, { agent: { id: acpSid } })
  assert.match(acpErrors, /cli-acp-stop-cancelled/, 'stopReason=cancelled tool must be indexed as error')
  assert.match(acpErrors, /cli-acp-user-cancelled/, 'user-cancelled tool must be indexed as error')
  assert.match(acpErrors, /cli-acp-rpc-crashed/, 'RPC-rejected in-flight tool must be indexed as error')
  const acpAll = await readOwnChat.execute({ view: 'tools', limit: 20 }, { agent: { id: acpSid } })
  assert.doesNotMatch(acpAll, /cli-acp-stop-cancelled.*-> ok|-> ok \[call_id: cli-acp-stop-cancelled\]/)

  // 2) Claude: cancel() and abnormal kill/exit flush in-flight native tool_use as ok: false (excluding dsbot MCP)
  const claudeEngine = new ClaudeEngine('local-claude-code', {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'claude',
    cmd: process.execPath,
    args: ['-e', 'process.stdin.resume()'],
  }, { findExecutable: () => process.execPath, onToolRecord })
  t.after(() => claudeEngine.close().catch(() => {}))
  const claudeSession = await claudeEngine.open(claudeSid, { cwd: home, system: 'test' })
  claudeSession.running = true
  claudeSession.pendingPrompts = 1
  claudeSession.onLine(JSON.stringify({
    type: 'assistant',
    message: {
      content: [
        { type: 'tool_use', id: 'toolu_cl_cancel', name: 'Bash', input: { command: 'sleep 100' } },
        { type: 'tool_use', id: 'toolu_cl_team', name: 'mcp__dsbot__list_bots', input: {} },
      ],
    },
  }))
  claudeSession.cancel()
  claudeSession.onLine(JSON.stringify({ type: 'result', subtype: 'error', is_error: true }))

  // Second turn: abnormal kill while a tool_use is still open
  claudeSession.running = true
  claudeSession.pendingPrompts = 1
  claudeSession.onLine(JSON.stringify({
    type: 'assistant',
    message: {
      content: [{ type: 'tool_use', id: 'toolu_cl_crash', name: 'Bash', input: { command: 'boom' } }],
    },
  }))
  claudeSession.kill()

  const claudeErrors = await readOwnChat.execute({ only_errors: true }, { agent: { id: claudeSid } })
  assert.match(claudeErrors, /cli-toolu_cl_cancel/, 'Claude cancelled tool_use must be flushed as error')
  assert.match(claudeErrors, /cli-toolu_cl_crash/, 'Claude abnormally killed tool_use must be flushed as error')
  assert.doesNotMatch(claudeErrors, /toolu_cl_team/, 'Claude dsbot team tool must never be flushed into native sidecar')

  // 3) Codex: turn/cancelled and clearActiveTools / abnormal failure flush in-flight native items as ok: false (excluding dsbot MCP)
  const codexEngine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI', kind: 'codex', cmd: 'codex' }, { onToolRecord })
  const codexThread = codexEngine.threadFor(codexSid)
  codexThread.threadId = 'thr-cancel-1'
  codexEngine.onNotice('turn/started', { threadId: 'thr-cancel-1', turn: { id: 't-1' } })
  codexEngine.onNotice('item/started', {
    threadId: 'thr-cancel-1',
    turnId: 't-1',
    item: { id: 'cx-cancelled-1', type: 'commandExecution', command: 'sleep 60' },
  })
  codexEngine.onNotice('item/started', {
    threadId: 'thr-cancel-1',
    turnId: 't-1',
    item: { id: 'cx-team-inflight', type: 'mcpToolCall', server: 'dsbot', tool: 'list_bots', arguments: {} },
  })
  codexEngine.onNotice('turn/cancelled', { threadId: 'thr-cancel-1', turn: { id: 't-1' } })

  codexEngine.onNotice('turn/started', { threadId: 'thr-cancel-1', turn: { id: 't-2' } })
  codexEngine.onNotice('item/started', {
    threadId: 'thr-cancel-1',
    turnId: 't-2',
    item: { id: 'cx-cleared-1', type: 'commandExecution', command: 'pytest failing.py' },
  })
  codexEngine.clearActiveTools(codexThread, 't-2')

  const codexErrors = await readOwnChat.execute({ only_errors: true }, { agent: { id: codexSid } })
  assert.match(codexErrors, /cli-cx-cancelled-1/, 'Codex turn/cancelled tool must be flushed as error')
  assert.match(codexErrors, /cli-cx-cleared-1/, 'Codex clearActiveTools tool must be flushed as error')
  assert.doesNotMatch(codexErrors, /cx-team-inflight/, 'Codex dsbot team tool must never be flushed into native sidecar')
})

test('read-only permission refusals coalesce with subsequent engine failure by real toolCallId and exclude dsbot team tools across ACP, Codex, and Claude (#3821)', async (t) => {
  const acpSid = 'dm-ro-acp'
  const codexSid = 'dm-ro-codex'
  const claudeSid = 'dm-ro-claude'
  const makeEvents = (text) => [
    { seq: 0, time: 5000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 5001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
    { seq: 2, time: 5002, type: 'step/start', data: { turn: 1, step: 1 } },
  ]
  const sessionEvents = new Map([
    [acpSid, makeEvents('ACP read-only')],
    [codexSid, makeEvents('Codex read-only')],
    [claudeSid, makeEvents('Claude read-only')],
  ])
  const liveSessions = new Map([
    [acpSid, { session: { id: acpSid, get seq() { return sessionEvents.get(acpSid).length } } }],
    [codexSid, { session: { id: codexSid, get seq() { return sessionEvents.get(codexSid).length } } }],
    [claudeSid, { session: { id: claudeSid, get seq() { return sessionEvents.get(claudeSid).length } } }],
  ])
  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: {
      bAcp: { id: 'bAcp', name: 'AcpRoBot', sessionId: acpSid, createdAt: 1, segments: [], tasks: [] },
      bCodex: { id: 'bCodex', name: 'CodexRoBot', sessionId: codexSid, createdAt: 1, segments: [], tasks: [] },
      bClaude: { id: 'bClaude', name: 'ClaudeRoBot', sessionId: claudeSid, createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents,
    liveSessions,
  })
  const onToolRecord = (sid, record) => rt.recordLocalAgentTool?.(sid, record)

  // 1) ACP read-only refusal + subsequent failed tool_call_update -> single coalesced error; dsbot team permission -> skipped
  const acpEngine = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity', kind: 'acp', cmd: 'agy', args: ['acp'] }, { onToolRecord })
  const acpBridge = {
    route: 'local-antigravity',
    async open(dshSid) {
      const s = acpEngine.createSession(dshSid)
      s.acpSessionId = 'acp-ro-sess'
      acpEngine.sessions.set(dshSid, s)
      return s
    },
    prompt(session) {
      session.running = true
      queueMicrotask(() => {
        acpEngine.onNotice('session/update', {
          sessionId: 'acp-ro-sess',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'acp-edit-ro',
            name: 'edit_file',
            kind: 'edit',
            status: 'pending',
            rawInput: { Path: '/repo/readonly.js' },
          },
        })
        const pNative = acpEngine.onRequest('session/request_permission', {
          sessionId: 'acp-ro-sess',
          toolCall: { toolCallId: 'acp-edit-ro' },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
        })
        // Team tool permission without allow_once so it reaches adapter's permission handler
        const pTeam = acpEngine.onRequest('session/request_permission', {
          sessionId: 'acp-ro-sess',
          toolCall: {
            toolCallId: 'acp-team-ro',
            name: 'call_mcp_tool',
            kind: 'edit',
            rawInput: { ServerName: 'dsbot', ToolName: 'update_bot', Arguments: {} },
          },
          options: [{ optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
        })
        Promise.all([pNative, pTeam]).then(() => {
          acpEngine.onNotice('session/update', {
            sessionId: 'acp-ro-sess',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'acp-edit-ro',
              status: 'failed',
              rawOutput: { error: 'permission rejected by user' },
            },
          })
          session.running = false
          session.push({ type: 'text', text: 'ACP blocked.' })
          session.push({ type: 'done', reason: 'end_turn' })
        })
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }

  // 2) Codex read-only refusal + subsequent declined item/completed -> single coalesced error
  const codexEngine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI', kind: 'codex', cmd: 'codex' }, { onToolRecord })
  const codexBridge = {
    route: 'local-codex-cli',
    async open(dshSid) {
      const thread = codexEngine.threadFor(dshSid)
      thread.threadId = 'thr-ro-1'
      return thread
    },
    prompt(thread) {
      queueMicrotask(() => {
        codexEngine.onNotice('turn/started', { threadId: 'thr-ro-1', turn: { id: 'turn-ro' } })
        codexEngine.onNotice('item/started', {
          threadId: 'thr-ro-1',
          turnId: 'turn-ro',
          item: { id: 'cx-ro-cmd', type: 'commandExecution', command: 'rm -rf tmpdir', cwd: '/repo' },
        })
        const pNative = codexEngine.onRequest('item/commandExecution/requestApproval', {
          threadId: 'thr-ro-1',
          turnId: 'turn-ro',
          itemId: 'cx-ro-cmd',
          command: 'rm -rf tmpdir',
          cwd: '/repo',
          availableDecisions: ['accept', 'decline'],
        })
        codexEngine.onNotice('item/started', {
          threadId: 'thr-ro-1',
          turnId: 'turn-ro',
          item: { id: 'cx-ro-team', type: 'mcpToolCall', server: 'dsbot', tool: 'delegate_work', arguments: {} },
        })
        const pTeam = codexEngine.onRequest('item/commandExecution/requestApproval', {
          threadId: 'thr-ro-1',
          turnId: 'turn-ro',
          itemId: 'cx-ro-team',
          reason: 'dsbot/delegate_work',
          availableDecisions: ['accept', 'decline'],
        })
        Promise.all([pNative, pTeam]).then(() => {
          codexEngine.onNotice('item/completed', {
            threadId: 'thr-ro-1',
            turnId: 'turn-ro',
            item: { id: 'cx-ro-cmd', type: 'commandExecution', status: 'declined', error: 'user declined' },
          })
          codexEngine.onNotice('item/completed', {
            threadId: 'thr-ro-1',
            turnId: 'turn-ro',
            item: { id: 'cx-ro-team', type: 'mcpToolCall', server: 'dsbot', tool: 'delegate_work', status: 'declined' },
          })
          thread.push({ type: 'text', text: 'Codex blocked.', turnId: 'turn-ro' })
          codexEngine.onNotice('turn/completed', { threadId: 'thr-ro-1', turn: { id: 'turn-ro', status: 'completed' } })
        })
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }

  // 3) Claude read-only refusal + subsequent error tool_result -> single coalesced error; dsbot team permission -> skipped
  const claudeEngine = new ClaudeEngine('local-claude-code', {
    id: 'claude-code',
    name: 'Claude Code',
    kind: 'claude',
    cmd: process.execPath,
    args: ['-e', 'process.stdin.resume()'],
  }, { findExecutable: () => process.execPath, onToolRecord })
  t.after(() => claudeEngine.close().catch(() => {}))
  const claudeBridge = {
    route: 'local-claude-code',
    async open(dshSid) {
      return await claudeEngine.open(dshSid, { cwd: home, system: 'test' })
    },
    prompt(session) {
      session.running = true
      session.pendingPrompts = 1
      let answers = 0
      const origWrite = session.write.bind(session)
      session.write = (msg) => {
        origWrite(msg)
        if (msg?.type === 'control_response') {
          answers += 1
          if (answers === 2) {
            queueMicrotask(() => {
              session.onLine(JSON.stringify({
                type: 'user',
                message: {
                  content: [
                    { type: 'tool_result', tool_use_id: 'toolu_ro_bash', content: 'The user denied this action.', is_error: true },
                    { type: 'tool_result', tool_use_id: 'toolu_ro_team', content: 'The user denied this action.', is_error: true },
                  ],
                },
              }))
              session.onLine(JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'Claude blocked.' }] } }))
              session.onLine(JSON.stringify({ type: 'result', subtype: 'success', is_error: false }))
            })
          }
        }
      }
      queueMicrotask(() => {
        session.onLine(JSON.stringify({
          type: 'assistant',
          message: {
            content: [
              { type: 'tool_use', id: 'toolu_ro_bash', name: 'Bash', input: { command: 'rm -rf bad' } },
              { type: 'tool_use', id: 'toolu_ro_team', name: 'mcp__dsbot__delegate_work', input: {} },
            ],
          },
        }))
        session.onLine(JSON.stringify({
          type: 'control_request',
          request_id: 'req-native-1',
          request: { subtype: 'can_use_tool', tool_name: 'Bash', tool_use_id: 'toolu_ro_bash', input: { command: 'rm -rf bad' } },
        }))
        session.onLine(JSON.stringify({
          type: 'control_request',
          request_id: 'req-team-1',
          request: { subtype: 'can_use_tool', tool_name: 'mcp__dsbot__delegate_work', tool_use_id: 'toolu_ro_team', input: {} },
        }))
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }

  const adapter = makeAdapterForDriver({
    rt,
    home,
    preset: 'read-only',
    spawnEngine: (_kind, route) => (route === 'local-antigravity' ? acpBridge : route === 'local-codex-cli' ? codexBridge : claudeBridge),
  })
  t.after(() => adapter.dispose())

  await drainStream(adapter, { provider: 'local-antigravity', model: 'default', sessionId: acpSid, messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'edit' }] }] })
  await drainStream(adapter, { provider: 'local-codex-cli', model: 'default', sessionId: codexSid, messages: [{ id: 'm2', role: 'user', content: [{ type: 'text', text: 'rm' }] }] })
  await drainStream(adapter, { provider: 'local-claude-code', model: 'default', sessionId: claudeSid, messages: [{ id: 'm3', role: 'user', content: [{ type: 'text', text: 'bash' }] }] })

  for (const [sid, expectedId, expectedName, forbiddenPattern] of [
    [acpSid, 'cli-acp-edit-ro', 'edit_file', /cli-perm-|acp-team-ro|update_bot/],
    [codexSid, 'cli-cx-ro-cmd', 'commandExecution', /cli-perm-|cx-ro-team|delegate_work/],
    [claudeSid, 'cli-toolu_ro_bash', 'Bash', /cli-req-native-1|cli-req-team-1|toolu_ro_team|delegate_work/],
  ]) {
    const exec = { agent: { id: sid } }
    const errs = await readOwnChat.execute({ only_errors: true }, exec)
    assert.match(errs, new RegExp(`${expectedName}.*-> error \\[call_id: ${expectedId}\\]`), `${sid}: must record real toolName and callId`)
    assert.equal((errs.match(/\[call_id:/g) ?? []).length, 1, `${sid}: single read-only denial must coalesce to 1 error row, got:\n${errs}`)
    assert.doesNotMatch(errs, forbiddenPattern, `${sid}: must not emit duplicate perm-* or dsbot team tool row`)
    const overview = await readOwnChat.execute({ view: 'overview' }, exec)
    assert.match(overview, /1 tool \(1 err\)/, `${sid}: overview error count must stay 1, not 2, got:\n${overview}`)
  }
})

test('Codex item/completed null fields and empty changes array do not clobber item/started metadata or dsbot server exclusion (#3821)', async (t) => {
  const sid = 'dm-codex-merge'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 6000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 6001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Codex null merge' }] } },
    { seq: 2, time: 6002, type: 'step/start', data: { turn: 1, step: 1 } },
  ]]])
  const liveSessions = new Map([[sid, { session: { id: sid, get seq() { return sessionEvents.get(sid).length } } }]])
  const { rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'MergeBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
    liveSessions,
  })
  const codexEngine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI', kind: 'codex', cmd: 'codex' }, {
    onToolRecord: (s, record) => rt.recordLocalAgentTool?.(s, record),
  })
  const thread = codexEngine.threadFor(sid)
  thread.threadId = 'thr-merge-1'
  codexEngine.onNotice('turn/started', { threadId: 'thr-merge-1', turn: { id: 't-m' } })

  // 1) commandExecution with null command & cwd on completion
  codexEngine.onNotice('item/started', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-null-cmd', type: 'commandExecution', command: 'npm run check-merge', cwd: '/repo/service-dir' },
  })
  codexEngine.onNotice('item/completed', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-null-cmd', type: 'commandExecution', command: null, cwd: null, status: 'completed', aggregatedOutput: 'merge ok' },
  })

  // 2) fileChange with empty changes: [] on completion
  codexEngine.onNotice('item/started', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-empty-changes', type: 'fileChange', changes: [{ path: 'src/preserved-file.js', kind: 'update' }] },
  })
  codexEngine.onNotice('item/completed', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-empty-changes', type: 'fileChange', status: 'completed', changes: [] },
  })

  // 3) External MCP with null server & arguments on completion
  codexEngine.onNotice('item/started', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-null-ext', type: 'mcpToolCall', server: 'github', tool: 'get_issue', arguments: { target: 'issue-3821' } },
  })
  codexEngine.onNotice('item/completed', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-null-ext', type: 'mcpToolCall', server: null, arguments: null, status: 'completed', result: { ok: true } },
  })

  // 4) dsbot team MCP with null server on completion -> MUST remain excluded!
  codexEngine.onNotice('item/started', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-null-dsbot', type: 'mcpToolCall', server: 'dsbot', tool: 'list_bots', arguments: {} },
  })
  codexEngine.onNotice('item/completed', {
    threadId: 'thr-merge-1',
    turnId: 't-m',
    item: { id: 'cx-null-dsbot', type: 'mcpToolCall', server: null, tool: 'list_bots', status: 'completed', result: '[]' },
  })

  const exec = { agent: { id: sid } }
  const all = await readOwnChat.execute({ view: 'tools', limit: 20 }, exec)
  assert.match(all, /npm run check-merge/)
  assert.match(all, /github\/get_issue.*issue-3821/)
  assert.doesNotMatch(all, /cx-null-dsbot|list_bots/, 'dsbot MCP with server:null on completion must stay excluded')
  const byFile = await readOwnChat.execute({ file: 'src/preserved-file.js' }, exec)
  assert.match(byFile, /cli-cx-empty-changes/, 'empty changes: [] on completion must preserve started file paths')
  const byCwd = await readOwnChat.execute({ file: '/repo/service-dir' }, exec)
  assert.match(byCwd, /cli-cx-null-cmd/, 'cwd: null on completion must preserve started cwd')
})

test('recordLocalAgentTool pre-truncates oversized string and structured outputs before redaction while redacting cross-boundary secrets (#3821)', async (t) => {
  const sid = 'dm-huge-output'
  const boundarySecret = 'tok-boundary-secret-999999999'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 7000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 7001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Huge tool outputs' }] } },
  ]]])
  const observedRedactLens = []
  const { home, rt } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'HugeBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
    redactSecrets: (text) => {
      const str = String(text ?? '')
      observedRedactLens.push(str.length)
      return str.replaceAll(boundarySecret, '[REDACTED]')
    },
  })

  // 1) Oversized string output (~200K chars) with secret straddling the 64,000-char boundary
  const hugeString = `${'A'.repeat(63_990)}${boundarySecret}${'B'.repeat(150_000)}`
  rt.recordLocalAgentTool(sid, {
    callId: 'huge-str-1',
    seq: 1,
    time: 7010,
    name: 'run_command',
    arguments: { CommandLine: 'cat huge.log' },
    ok: true,
    output: hugeString,
  })

  // 2) Oversized structured object output (>1 MB if serialized unconditionally) with cross-boundary secret
  // '{"prefix":"' (11) + 63,965 + '","secret":"' (12) = 63,988 -> 29-char secret straddles 64,000.
  const hugeObject = {
    prefix: 'X'.repeat(63_965),
    secret: boundarySecret,
    tail: Array.from({ length: 10_000 }, (_, i) => `row-${i}-${'Z'.repeat(100)}`),
  }
  rt.recordLocalAgentTool(sid, {
    callId: 'huge-obj-1',
    seq: 1,
    time: 7011,
    name: 'github/get_blob',
    arguments: { repo: 'Fei-Craft/DS-Bot' },
    ok: true,
    output: hugeObject,
  })

  // 3) Oversized content-block array output
  rt.recordLocalAgentTool(sid, {
    callId: 'huge-arr-1',
    seq: 1,
    time: 7012,
    name: 'read_file',
    arguments: { Path: '/repo/huge.txt' },
    ok: true,
    output: [{ type: 'text', text: `${'M'.repeat(63_988)}${boundarySecret}${'N'.repeat(120_000)}` }],
  })

  const maxObserved = Math.max(...observedRedactLens)
  assert.ok(maxObserved <= 64_000 + 1_024, `redact must never receive unclipped huge output; max len was ${maxObserved}`)

  const sidecarDir = join(home, 'local-agent-tools')
  const files = readdirSync(sidecarDir)
  assert.equal(files.length, 1)
  const lines = readFileSync(join(sidecarDir, files[0]), 'utf8').trim().split('\n').map(l => JSON.parse(l))
  assert.equal(lines.length, 3)
  for (const entry of lines) {
    assert.ok(entry.text.length <= 64_000, `${entry.callId} persisted text must be <= 64000, got ${entry.text.length}`)
    assert.equal(entry.text.includes(boundarySecret), false, `${entry.callId} must not leak full cross-boundary secret`)
    assert.equal(entry.text.includes('tok-boundary-secret'), false, `${entry.callId} must not leak truncated prefix of cross-boundary secret`)
    assert.match(entry.text, /\[REDACTED\]/, `${entry.callId} must redact secret across 64k boundary`)
  }
})

test('Claude subagent native tools pair with parent_tool_use_id tool_result without evicting top-level Agent calls (#3821)', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-claude-sub-'))
  const records = []
  const engine = new ClaudeEngine('local-claude-code', { id: 'claude-code', name: 'Claude Code', kind: 'claude', cmd: process.execPath, args: ['-e', 'process.stdin.resume()'] }, {
    findExecutable: () => process.execPath,
    onToolRecord: (_sid, rec) => records.push(rec),
  })
  t.after(async () => {
    await engine.close().catch(() => {})
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 })
  })
  const session = await engine.open('dm-claude-sub', { cwd: home, system: 'test' })
  session.cancelledPrompts = 0
  // Open a top-level Agent call, then run 205 subagent tools (exceeding the 200-item cap).
  session.onLine(JSON.stringify({
    type: 'assistant',
    message: { id: 'm-top', content: [{ type: 'tool_use', id: 'toolu_parent_agent', name: 'Agent', input: { task: 'audit' } }] },
  }))
  for (let i = 0; i < 205; i += 1) {
    const id = `toolu_sub_${i}`
    session.onLine(JSON.stringify({
      type: 'assistant',
      parent_tool_use_id: 'toolu_parent_agent',
      message: { id: `m-sub-${i}`, content: [{ type: 'tool_use', id, name: 'Read', input: { file_path: `f${i}.js` } }] },
    }))
    session.onLine(JSON.stringify({
      type: 'user',
      parent_tool_use_id: 'toolu_parent_agent',
      message: { content: [{ type: 'tool_result', tool_use_id: id, is_error: i === 7, content: i === 7 ? 'permission denied' : `content-${i}` }] },
    }))
  }
  assert.equal(session.nativeToolUses.has('toolu_parent_agent'), true, 'subagent calls must never evict open top-level Agent tool_use')
  session.onLine(JSON.stringify({
    type: 'user',
    message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_parent_agent', is_error: false, content: 'agent finished' }] },
  }))
  session.onLine(JSON.stringify({ type: 'result', is_error: false, result: 'done' }))

  assert.equal(records.length, 206)
  const sub0 = records.find(r => r.callId === 'toolu_sub_0')
  assert.equal(sub0?.ok, true)
  assert.equal(sub0?.output, 'content-0')
  const sub7 = records.find(r => r.callId === 'toolu_sub_7')
  assert.equal(sub7?.ok, false)
  assert.equal(sub7?.output, 'permission denied')
  const parent = records.find(r => r.callId === 'toolu_parent_agent')
  assert.equal(parent?.ok, true)
  assert.equal(parent?.output, 'agent finished')
  assert.equal(records.some(r => String(r.output).includes('Interrupted before completion')), false)
})

test('recordLocalAgentTool withholds >1,024-char secrets straddling the pre-redaction boundary via pendingAt (#3821)', async (t) => {
  const sid = 'dm-long-pem-secret'
  const longSecretBody = '0123456789abcdefABCDEF'.repeat(140)
  const longSecret = `FAKE_LONG_CREDENTIAL_START_${longSecretBody}_END`
  assert.ok(longSecret.length > 3_000)
  const mask = redactor([{ name: 'DEPLOY_KEY', value: longSecret }])
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 8000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 8001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'check key' }] } },
  ]]])
  const { home, rt } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'PemBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
    redactSecrets: mask,
  })
  // Secret starts at 63,000 and ends past 65,024 (pre-redaction cap).
  const payload = `${'A'.repeat(63_000)}${longSecret}${'B'.repeat(40_000)}`
  rt.recordLocalAgentTool(sid, {
    callId: 'pem-1',
    seq: 1,
    time: 8010,
    name: 'run_command',
    arguments: { CommandLine: 'cat key.pem' },
    ok: true,
    output: payload,
  })
  const sidecarDir = join(home, 'local-agent-tools')
  const [file] = readdirSync(sidecarDir)
  const entry = JSON.parse(readFileSync(join(sidecarDir, file), 'utf8').trim())
  assert.equal(entry.text.includes('FAKE_LONG_CREDENTIAL_START_'), false, 'must not persist unredacted prefix of >1,024-char secret straddling 65,024')
  assert.equal(entry.text.includes('0123456789abcdefABCDEF'), false)
  assert.ok(entry.text.length <= 63_000)
})

test('mergeToolText preserves new error text when existing output already hits 64,000 chars (#3821)', async (t) => {
  const sid = 'dm-merge-64k'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 9000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 9001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'build' }] } },
  ]]])
  const fullOut = 'L'.repeat(64_000)
  for (const blockSqlite of [false, true]) {
    const { rt, readOwnChat } = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'MergeBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents,
      blockSqlite,
    })
    rt.recordLocalAgentTool(sid, { callId: 'build-1', seq: 1, time: 9010, name: 'run_command', ok: true, output: fullOut })
    rt.recordLocalAgentTool(sid, { callId: 'build-1', seq: 1, time: 9011, name: 'run_command', ok: false, output: 'Cancelled before completion' })
    const searched = await readOwnChat.execute({ view: 'tools', query: 'Cancelled before completion', only_errors: true }, { agent: { id: sid } })
    assert.match(searched, /Cancelled before completion/, `blockSqlite=${blockSqlite} must keep new error text`)
    const errors = await readOwnChat.execute({ view: 'tools', only_errors: true }, { agent: { id: sid } })
    assert.match(errors, /cli-build-1/, `blockSqlite=${blockSqlite} must mark merged call as error`)
  }
})

test('sidecar separates torn trailing line, detects delete/recreate/truncate-and-regrow, and caps fallback reads (#3821)', async (t) => {
  const sid = 'dm-sidecar-recover'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 10_000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 10_001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'run' }] } },
  ]]])
  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'SidecarBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
  })
  const sidecarDir = join(home, 'local-agent-tools')
  mkdirSync(sidecarDir, { recursive: true })
  const sidecarPath = join(sidecarDir, `${sid}.jsonl`)

  // 1) Torn trailing line without newline must not swallow the next valid record.
  writeFileSync(sidecarPath, '{"callId":"cli-torn","seq":1,"name":"run_command"', 'utf8')
  rt.recordLocalAgentTool(sid, { callId: 'after-torn', seq: 1, time: 10_010, name: 'run_command', ok: false, output: 'survived-torn-tail' })
  const afterTorn = await readOwnChat.execute({ view: 'tools', only_errors: true }, { agent: { id: sid } })
  assert.match(afterTorn, /cli-after-torn/)
  assert.match(afterTorn, /survived-torn-tail/)

  // 2) Delete and recreate with size > saved offset must rewind to 0 and index both new records.
  unlinkSync(sidecarPath)
  const pad = 'P'.repeat(400)
  writeFileSync(
    sidecarPath,
    `${JSON.stringify({ callId: 'cli-new-1', seq: 1, time: 10_020, name: 'read_file', ok: 1, args: '', files: '', text: pad })}\n`
    + `${JSON.stringify({ callId: 'cli-new-2', seq: 1, time: 10_021, name: 'read_file', ok: 0, args: '', files: '', text: `reborn-err-${pad}` })}\n`,
    'utf8',
  )
  const afterRecreate = await readOwnChat.execute({ view: 'tools', only_errors: true }, { agent: { id: sid } })
  assert.match(afterRecreate, /cli-new-2/)
  const firstNew = await readOwnChat.execute({ call_id: 'cli-new-1' }, { agent: { id: sid } })
  assert.match(firstNew, /read_file/)

  // 3) In-place truncate and rewrite (reusing inode) with new content must rewind and index.
  truncateSync(sidecarPath, 0)
  writeFileSync(
    sidecarPath,
    `${JSON.stringify({ callId: 'cli-trunc-1', seq: 1, time: 10_030, name: 'edit_file', ok: 0, args: '', files: '', text: `trunc-err-${pad}${pad}` })}\n`
    + `${JSON.stringify({ callId: 'cli-trunc-2', seq: 1, time: 10_031, name: 'edit_file', ok: 0, args: '', files: '', text: `trunc-err2-${pad}${pad}` })}\n`,
    'utf8',
  )
  const afterTrunc = await readOwnChat.execute({ call_id: 'cli-trunc-1' }, { agent: { id: sid } })
  assert.match(afterTrunc, /trunc-err-/)

  // 4) Fallback read caps oversized (>4 MB) sidecars while keeping newest tail entries.
  const fbSid = 'dm-sidecar-big'
  const fbEnv = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'BigFbBot', sessionId: fbSid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents: new Map([[fbSid, [{ seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } }]]]),
    blockSqlite: true,
  })
  const fbDir = join(fbEnv.home, 'local-agent-tools')
  mkdirSync(fbDir, { recursive: true })
  const bigLine = `${JSON.stringify({ callId: 'cli-old', seq: 0, time: 2, name: 'run_command', ok: 1, args: '', files: '', text: 'Q'.repeat(60_000) })}\n`
  const tailLine = `${JSON.stringify({ callId: 'cli-tail-latest', seq: 0, time: 99, name: 'run_command', ok: 0, args: '', files: '', text: 'tail-visible-marker' })}\n`
  writeFileSync(join(fbDir, `${fbSid}.jsonl`), `${bigLine.repeat(85)}${tailLine}`, 'utf8')
  const browsed = await fbEnv.rt.browseOwnChat('b1', { includeTools: true, limit: 5 })
  assert.equal(browsed.capped, true, 'oversized fallback sidecar read must report capped: true')
  assert.match(browsed.lines.join('\n'), /cli-tail-latest/)
})

test('same-seq native denial and result coalesce into one row in SQLite and fallback (#3821)', async (t) => {
  const sid = 'dm-cross-seq'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 11_000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 11_001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'do both' }] } },
    { seq: 2, time: 11_002, type: 'tool/call', data: { callId: 'dsbot-1', name: 'list_bots', arguments: '{}' } },
    { seq: 3, time: 11_003, type: 'tool/result', data: { callId: 'dsbot-1', isError: false, output: 'ok' } },
  ]]])
  for (const blockSqlite of [false, true]) {
    const { rt, readOwnChat } = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'DupBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents,
      blockSqlite,
    })
    rt.recordLocalAgentTool(sid, { callId: 'same-cx', seq: 1, time: 11_001, name: 'run_command', ok: false, output: 'permission denied' })
    rt.recordLocalAgentTool(sid, { callId: 'same-cx', seq: 1, time: 11_005, name: 'run_command', ok: false, output: 'exit code 1' })
    const tools = await readOwnChat.execute({ view: 'tools', only_errors: true }, { agent: { id: sid } })
    const hits = tools.match(/cli-same-cx/g) ?? []
    assert.equal(hits.length, 1, `blockSqlite=${blockSqlite} must coalesce same-seq native call into 1 row, got:\n${tools}`)
    assert.match(tools, /#1\b/, `blockSqlite=${blockSqlite} must keep earliest anchor seq`)
    assert.match(tools, /permission denied/)
    assert.match(tools, /exit code 1/)
  }
})

test('browseOwnChat keeps all same-seq native tool rows in chronological order without stranding overflow (#3821)', async (t) => {
  const sid = 'dm-same-seq-page'
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 12_000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 12_001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'before msg' }] } },
    { seq: 2, time: 12_005, type: 'turn/start', data: { turn: 2 } },
    { seq: 3, time: 12_050, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'after msg' }] } },
  ]]])
  for (const blockSqlite of [false, true]) {
    const { rt } = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'PageBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents,
      blockSqlite,
    })
    for (let i = 0; i < 25; i += 1) {
      rt.recordLocalAgentTool(sid, { callId: `t-${String(i).padStart(2, '0')}`, seq: 2, time: 12_010 + i, name: 'read_file', ok: true, output: `out-${i}` })
    }
    const page1 = await rt.browseOwnChat('b1', { includeTools: true, beforeSeq: 3, limit: 20 })
    assert.equal(page1.firstSeq, 2)
    assert.equal(page1.lastSeq, 2)
    const seq2Tools = page1.lines.filter(l => l.includes('cli-t-'))
    assert.equal(seq2Tools.length, 25, `blockSqlite=${blockSqlite} must return all 25 same-seq tools instead of dropping 5`)
    assert.ok(seq2Tools[0].includes('cli-t-00') && seq2Tools.at(-1).includes('cli-t-24'), `blockSqlite=${blockSqlite} must order chronologically`)
    assert.equal(page1.hasEarlier, true)
    assert.equal(page1.hasLater, true)
    const prevPage = await rt.browseOwnChat('b1', { includeTools: true, beforeSeq: 2, limit: 20 })
    assert.equal(prevPage.lines.some(l => l.includes('cli-t-')), false)
    assert.ok(prevPage.lines.some(l => l.includes('before msg')))
    const nextPage = await rt.browseOwnChat('b1', { includeTools: true, afterSeq: 2, limit: 20 })
    assert.ok(nextPage.lines.some(l => l.includes('after msg')))
  }
})

for (const blockSqlite of [false, true]) {
  test(`after_seq returns all 520 native tools at the boundary in ${blockSqlite ? 'fallback' : 'SQLite'} (#3821)`, async (t) => {
    const sid = 'dm-large-page'
    const { rt } = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'PageBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents: new Map([[sid, [
        { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 1, time: 2, type: 'turn/start', data: { turn: 2 } },
        { seq: 2, time: 600, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'next page' }] } },
      ]]]),
      blockSqlite,
    })
    const ids = Array.from({ length: 520 }, (_, i) => `cli-batch-${i}`)
    ids.forEach((callId, i) => {
      rt.recordLocalAgentTool(sid, { callId, seq: 1, time: 3 + i, name: 'read_file', ok: true, output: 'ok' })
    })
    const browse = afterSeq => rt.browseOwnChat('b1', { afterSeq, includeTools: true, limit: 10 })
    const page = await browse(0)
    assert.equal(page.lines.length, ids.length)
    assert.deepEqual(page.lines.map(line => line.match(/cli-batch-\d+/)?.[0]), ids)
    assert.equal(page.lastSeq, 1)
    assert.equal(page.hasLater, true)
    const next = await browse(page.lastSeq)
    assert.equal(next.lines.length, 1)
    assert.match(next.lines[0], /next page/)
    assert.equal(next.hasLater, false)
  })
}

test('tool catch-up gap reports failedParts without an unhandled rejection and allows retry (#3821)', async (t) => {
  const sid = 'dm-tool-gap'
  const events = [0, 1, 2].map(seq => ({ seq, time: seq + 1, type: 'turn/start', data: { turn: seq + 1 } }))
  const sessionEvents = new Map([[sid, events]])
  const { home, rt } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'GapBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
  })
  const browse = () => rt.browseOwnChat('b1', { includeTools: true })
  assert.deepEqual((await browse()).failedParts, [])
  // Leave message indexing current so only the tool scan needs the missing seq 1.
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'))
  try {
    assert.equal(db.prepare('UPDATE tool_marks SET through = 0 WHERE session = ?').run(sid).changes, 1)
  } finally {
    db.close()
  }
  sessionEvents.set(sid, events.slice(2))
  const unhandled = []
  const onRejection = reason => unhandled.push(reason)
  process.on('unhandledRejection', onRejection)
  try {
    assert.deepEqual((await browse()).failedParts, [1])
    await new Promise(resolve => setImmediate(resolve))
    assert.deepEqual(unhandled, [])
  } finally {
    process.off('unhandledRejection', onRejection)
  }
  sessionEvents.set(sid, events)
  rt.recordLocalAgentTool(sid, { callId: 'retry', seq: 2, time: 4, name: 'read_file', ok: true, output: 'ok' })
  const retry = await browse()
  assert.deepEqual(retry.failedParts, [])
  assert.match(retry.lines.join('\n'), /cli-retry/)
})

test('forgetChatIndexSession during in-flight catchUpToolOutputs retries catch-up for the new generation (#3821)', async (t) => {
  const sid = 'dm-forget-race'
  let releaseScan
  const scanGate = new Promise((resolve) => { releaseScan = resolve })
  let enteredScan
  const scanStarted = new Promise((resolve) => { enteredScan = resolve })
  let calls = 0
  const sessionEvents = new Map([[sid, [
    { seq: 0, time: 13_000, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 13_001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'race' }] } },
  ]]])
  const { ctx, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'RaceBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents,
  })
  const origPage = ctx.sessionController.page
  ctx.sessionController.page = async (params, signal) => {
    calls += 1
    if (calls === 2) {
      enteredScan()
      await scanGate
    }
    return origPage(params, signal)
  }
  rt.recordLocalAgentTool(sid, { callId: 'race-native', seq: 1, time: 13_010, name: 'run_command', ok: false, output: 'must-appear-after-forget' })
  const p1 = readOwnChat.execute({ view: 'tools' }, { agent: { id: sid } })
  await scanStarted
  rt.forgetChatIndexSession(sid)
  const p2 = readOwnChat.execute({ view: 'tools' }, { agent: { id: sid } })
  releaseScan()
  const [, res2] = await Promise.all([p1, p2])
  assert.match(res2, /cli-race-native/, 'concurrent reader after forgetChatIndexSession must re-run catchUp and return sidecar tool')
  assert.match(res2, /must-appear-after-forget/)
})

test('non-SQLite fallback still reads intact sidecar records when DSH log reads fail or return session/not-found (#3821)', async (t) => {
  const sid = 'dm-dsh-fail'
  const { ctx, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'FallbackBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents: new Map(),
    blockSqlite: true,
  })
  rt.recordLocalAgentTool(sid, { callId: 'survive-1', seq: 1, time: 14_010, name: 'run_command', ok: false, output: 'sidecar-survived-dsh-failure' })
  ctx.sessionController.page = async () => {
    throw Object.assign(new Error('session missing'), { code: 'session/not-found' })
  }
  const tools = await readOwnChat.execute({ view: 'tools', only_errors: true }, { agent: { id: sid } })
  assert.match(tools, /cli-survive-1/)
  assert.match(tools, /sidecar-survived-dsh-failure/)
  const recalled = await readOwnChat.execute({ call_id: 'cli-survive-1' }, { agent: { id: sid } })
  assert.match(recalled, /sidecar-survived-dsh-failure/)
  const browsed = await rt.browseOwnChat('b1', { includeTools: true, beforeSeq: 5, limit: 10 })
  assert.ok(browsed.lines.some(l => l.includes('cli-survive-1')), 'browse with beforeSeq on session/not-found must still return sidecar')

  ctx.sessionController.page = async () => { throw new Error('boom') }
  const browsedErr = await rt.browseOwnChat('b1', { includeTools: true, limit: 10 })
  assert.equal(browsedErr.failed, true)
  assert.ok(browsedErr.lines.some(l => l.includes('cli-survive-1')), 'browse on DSH read error must still return sidecar')
})

test('ACP post-terminal non-terminal tool_call_update does not resurrect completed call for flush on cancel (#3821)', async () => {
  const records = []
  const engine = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity' }, {
    findExecutable: () => process.execPath,
    onToolRecord: (_sid, rec) => records.push(rec),
  })
  const session = engine.sessionFor('dm-acp-late')
  session.acpSessionId = 'acp-late-1'
  session.promptTurn = { cancelled: false, sawStepWork: false, openToolCalls: new Set(), closedToolCalls: new Set(), asyncSubagents: new Map() }
  engine.onNotice('session/update', {
    sessionId: 'acp-late-1',
    update: { sessionUpdate: 'tool_call', toolCallId: 'c-done', title: 'run_command', status: 'in_progress', rawInput: { cmd: 'echo ok' } },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-late-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'c-done', status: 'completed', content: [{ type: 'text', text: 'ok' }] },
  })
  engine.onNotice('session/update', {
    sessionId: 'acp-late-1',
    update: { sessionUpdate: 'tool_call_update', toolCallId: 'c-done', content: [{ type: 'text', text: 'late chunk' }] },
  })
  engine.cancel(session)
  assert.equal(records.length, 2, 'only the original result and a late supplement should be recorded')
  assert.equal(records[1].ok, true)
  assert.match(records[1].output, /late chunk/)
  assert.equal(records[1].callId, 'c-done')
  assert.equal(records[0].ok, true)
  assert.equal(records[0].callId, 'c-done')
})

test('Codex late item/started for completed turn or item does not re-queue native tool (#3821)', async () => {
  const records = []
  const engine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex' }, {
    findExecutable: () => process.execPath,
    onToolRecord: (_sid, rec) => records.push(rec),
  })
  const thread = engine.threadFor('dm-codex-late')
  thread.threadId = 'thr-1'
  thread.turnId = 't-1'
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 't-1', item: { id: 'cx-1', type: 'commandExecution', command: 'npm test' } })
  engine.onNotice('item/completed', { threadId: 'thr-1', turnId: 't-1', item: { id: 'cx-1', type: 'commandExecution', status: 'completed', aggregatedOutput: 'pass' } })
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 't-1', status: 'completed' } })
  // Late replay of t-1 item/started after t-1 finished.
  engine.onNotice('item/started', { threadId: 'thr-1', turnId: 't-1', item: { id: 'cx-1', type: 'commandExecution', command: 'npm test' } })
  // Next turn starts and finishes cleanly.
  thread.turnId = 't-2'
  engine.onNotice('turn/completed', { threadId: 'thr-1', turn: { id: 't-2', status: 'completed' } })
  assert.equal(records.length, 1, 'late item/started for completed turn must not be flushed as failure in next turn')
  assert.equal(records[0].ok, true)
  assert.equal(records[0].callId, 'cx-1')
})

async function nativeHistory(t, options = {}) {
  const sid = 'native-history'
  const bots = { b1: { id: 'b1', name: 'History', sessionId: sid, createdAt: 1, segments: [],
    tasks: [{ id: 'fork', title: 'fork', status: 'done', sessionId: 'fork-live', startedAt: 10, endedAt: 20, segments: [{ sessionId: sid, throughSeq: 4 }] }] } }
  const sessionEvents = new Map([[sid, Array.from({ length: 9 }, (_, seq) => ({ seq, time: seq + 1, type: 'turn/start', data: { turn: seq } }))], ['fork-live', []]])
  const env = await makeArchiveEnv(t, { bots, sessionEvents, ...options })
  const file = join(env.home, 'local-agent-tools', sid + '.jsonl')
  const save = record => env.rt.recordLocalAgentTool(sid, { name: 'shell', ...record })
  const read = args => env.readOwnChat.execute(args, { agent: { id: sid } })
  return { ...env, sid, save, read, file }
}

function nativeAcp(onToolRecord, sid = 'native-history') {
  const engine = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity' }, { findExecutable: () => process.execPath, onToolRecord })
  const session = engine.sessionFor(sid)
  session.acpSessionId = 'acp'
  const send = update => engine.onNotice('session/update', { sessionId: 'acp', update: { sessionUpdate: 'tool_call', toolCallId: 'ac', ...update } })
  return { engine, session, send }
}

function nativeCodex(onToolRecord) {
  const engine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex' }, { findExecutable: () => process.execPath, onToolRecord })
  const thread = engine.threadFor('native-history')
  thread.threadId = 'thr'
  thread.turnId = 'one'
  const send = (what, item, turnId = 'one') => engine.onNotice('item/' + what, { threadId: 'thr', turnId, item: { id: 'i1', type: 'commandExecution', ...item } })
  return { engine, thread, send }
}

test('#3821 native title, id, numeric arguments and failure descriptions are masked before clipping', async t => {
  const marker = 'sample-private-fixture'
  const mask = text => text.replaceAll(marker, '[hidden]').replaceAll('123456789', '[hidden]')
  const { rt, save, file, read, home } = await nativeHistory(t)
  rt.groupVaultMask = () => mask
  const { send } = nativeAcp((_, rec) => save({ ...rec, seq: 2 }))
  send({ toolCallId: marker, title: 'x'.repeat(55) + marker, status: 'completed', rawInput: { n: 123456789 } })
  send({ toolCallId: 'failed', kind: 'execute', status: 'failed', rawInput: { command: 'x'.repeat(130) + marker } })
  const tools = await read({ view: 'tools' })
  const raw = readFileSync(file, 'utf8')
  assert.doesNotMatch(raw + tools, /sample-pr|123456789/)
  const id = JSON.parse(raw.split('\n')[0]).callId
  assert.match(await read({ call_id: id }), /Tool output/)
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try {
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT * FROM tool_outputs').all()), /sample-pr|123456789/)
    assert.equal(db.prepare("SELECT count(*) n FROM tool_lines WHERE tool_lines MATCH 'sample'").get().n, 0)
  } finally { db.close() }
})

test('#3821 native nested structured results are masked before encoding', async t => {
  const secret = 'sample"nested-value'
  const { save, file } = await nativeHistory(t, { redactSecrets: redactor([{ name: 'NESTED_TEST', value: secret }]) })
  const { send } = nativeCodex((_, rec) => save({ ...rec, seq: 2 }))
  send('completed', { type: 'mcpToolCall', server: 'docs', tool: 'fetch', result: { content: [{ type: 'text', text: JSON.stringify({ note: secret }) }] } })
  assert.doesNotMatch(readFileSync(file, 'utf8'), /nested-value/)
})

test('#3821 native long call ids round trip through the public tool', async t => {
  const { save, read } = await nativeHistory(t)
  save({ seq: 2, callId: 'x'.repeat(117), output: 'answer' })
  const id = (await read({ view: 'tools' })).match(/call_id: ([^\]]+)/)[1]
  assert.match(await read({ call_id: id }), /answer/)
})

test('#3821 native sequence falls back to sessions when the live agent is gone', async t => {
  const { ctx, sid, save, file } = await nativeHistory(t)
  ctx.set('sessions', new Map([[sid, { seq: 7 }]]))
  save({ callId: 'bound' })
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).seq, 6)
})

for (const blockSqlite of [false, true]) {
  test(`#3821 native reused IDs respect fork cutoffs and pinned recall (fallback=${blockSqlite})`, async t => {
    const { save, read } = await nativeHistory(t, { blockSqlite })
    save({ callId: 'same', seq: 2, time: 2, output: 'earlier' })
    save({ callId: 'same', seq: 6, time: 6, ok: false, output: 'later' })
    for (const args of [{ view: 'tools' }, { call_id: 'cli-same' }, { view: 'browse', include_tools: true }]) {
      const fork = await read({ ...args, task: 'fork' })
      assert.match(fork, /earlier|cli-same/)
      assert.doesNotMatch(fork, /later|-> error/)
    }
    assert.equal(((await read({ view: 'tools' })).match(/cli-same/g) ?? []).length, 2)
    assert.match(await read({ call_id: 'cli-same', around: '#6' }), /later/)
    assert.doesNotMatch(await read({ call_id: 'cli-same', around: '#2' }), /later/)
  })
  test(`#3821 native unreadable log marks partial results (fallback=${blockSqlite})`, async t => {
    const { read, file } = await nativeHistory(t, { blockSqlite })
    mkdirSync(file, { recursive: true })
    for (const args of [{ view: 'tools' }, { call_id: 'cli-gone' }, { view: 'browse', include_tools: true }]) {
      assert.match(await read(args), /could not be read|incomplete/)
    }
  })
}

test('#3821 native replacement removes obsolete rows from recall and FTS', async t => {
  const { save, file, read } = await nativeHistory(t)
  save({ seq: 2, callId: 'old', ok: false, output: 'oldfailure' })
  assert.match(await read({ view: 'tools', query: 'oldfailure' }), /cli-old/)
  truncateSync(file)
  save({ seq: 4, callId: 'new', output: 'fresh' })
  assert.match(await read({ call_id: 'cli-new' }), /fresh/)
  assert.doesNotMatch(await read({ call_id: 'cli-old' }), /oldfailure/)
  assert.doesNotMatch(await read({ view: 'tools', query: 'oldfailure' }), /cli-old/)
})

test('#3821 native fixed fallback window keeps the first complete row and reports its limit', async t => {
  const { save, read, file } = await nativeHistory(t, { blockSqlite: true })
  save({ seq: 0, callId: 'old' })
  const row = JSON.stringify({ seq: 2, callId: 'cli-aligned', name: 'shell', text: 'edge' }) + '\n'
  const tail = row + ' '.repeat(4 * 1024 * 1024 - row.length - 1) + '\n'
  writeFileSync(file, tail, { flag: 'a' })
  assert.match(await read({ call_id: 'cli-aligned' }), /edge/)
  for (const args of [{ view: 'tools' }, { call_id: 'cli-old' }, { view: 'browse', include_tools: true, before_seq: 2 }]) {
    const text = await read(args)
    assert.match(text, /4 MiB/)
    assert.doesNotMatch(text, /pass before_seq to continue/)
  }
})

test('#3821 migration creates bookmark columns under the schema write lock', async t => {
  const statements = []
  const original = DatabaseSync.prototype.exec
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    statements.push(sql)
    return original.call(this, sql)
  })
  const { read } = await nativeHistory(t)
  await read({ view: 'tools' })
  let locked = false
  let created = false
  for (const sql of statements) {
    if (sql === 'BEGIN IMMEDIATE') locked = true
    if (/CREATE TABLE native_tool_marks|ALTER TABLE native_tool_marks/.test(sql)) {
      created = true
      assert.ok(locked, sql)
    }
    if (sql === 'COMMIT' || sql === 'ROLLBACK') locked = false
  }
  assert.ok(created)
})

test('#3821 ACP exit_code errors, refused approvals and unfinished calls stay searchable', async t => {
  const { save, read } = await nativeHistory(t)
  const { engine, session, send } = nativeAcp((_, rec) => save({ ...rec, seq: 2 }))
  send({ title: 'run_command', status: 'completed', rawOutput: { exit_code: 1, output: 'Command exited with code 1.' } })
  send({ toolCallId: 'waiting', status: 'in_progress', title: 'unfinished' })
  send({ toolCallId: 'denied', status: 'pending', title: 'approval' })
  const pending = engine.onRequest('session/request_permission', { sessionId: 'acp', toolCall: { toolCallId: 'denied' }, options: [{ optionId: 'no', kind: 'reject_once' }] })
  session.drainQueue().find(ev => ev.type === 'permission').reply('no')
  await pending
  engine.flushPendingNativeTools(session)
  const errors = await read({ view: 'tools', only_errors: true })
  for (const id of ['ac', 'denied', 'waiting']) assert.ok(errors.includes('cli-' + id), errors)
  assert.match(await read({ call_id: 'cli-denied' }), /Permission denied/i)
})

test('#3821 ACP delayed output supplements the completed tool without activating it', async t => {
  const { save, read } = await nativeHistory(t)
  const { session, send } = nativeAcp((_, rec) => save({ ...rec, seq: 2 }))
  send({ title: 'Build', status: 'completed' })
  send({ sessionUpdate: 'tool_call_update', content: [{ type: 'text', text: 'built' }] })
  assert.equal(session.toolCalls.size, 0)
  assert.match(await read({ call_id: 'cli-ac' }), /built/)
})

test('#3821 ACP invalid locations and recorder errors do not break the turn', () => {
  const records = []
  const { engine, session, send } = nativeAcp((_, rec) => {
    if (rec.callId === 'bad') throw new Error('test recorder offline')
    records.push(rec)
  })
  send({ title: 'run', status: 'in_progress', locations: { path: '/repo' } })
  send({ toolCallId: 'bad', title: 'run', status: 'in_progress' })
  engine.flushPendingNativeTools(session, { failed: true })
  assert.equal(records.length, 1)
})

test('#3821 ACP incomplete tools survive concurrent starts', () => {
  const records = []
  const { engine, session, send } = nativeAcp((_, rec) => records.push(rec))
  for (let i = 0; i <= 100; i++) send({ title: 'build', toolCallId: 'a' + i, status: 'in_progress' })
  engine.flushPendingNativeTools(session, { failed: true })
  assert.equal(records.length, 101)
})

test('#3821 Codex completion wins while interruption is pending', async () => {
  const rows = []
  const { engine, thread, send } = nativeCodex((_, rec) => rows.push(rec))
  engine.peer = { request: async () => ({}) }
  send('started', { command: 'build' })
  send('started', { id: 'i2', command: 'pending' })
  const pending = engine.cancel(thread)
  send('completed', { exitCode: 0, aggregatedOutput: 'built' })
  engine.onNotice('turn/completed', { threadId: 'thr', turn: { id: 'one', status: 'interrupted' } })
  await pending
  assert.deepEqual(rows.map(r => [r.callId, r.ok]), [['i1', true], ['i2', false]])
})

test('#3821 Codex old completion cannot steal a new turn item or duplicate an old result', () => {
  const rows = []
  const { thread, send, engine } = nativeCodex((_, rec) => rows.push(rec))
  send('started', { command: 'first' })
  send('completed', { aggregatedOutput: 'ok' })
  engine.onNotice('turn/completed', { threadId: 'thr', turn: { id: 'one', status: 'completed' } })
  thread.turnId = 'two'
  send('started', { command: 'second' }, 'two')
  send('completed', { aggregatedOutput: 'late' })
  assert.equal(thread.activeTools.has('i1'), true)
  engine.clearActiveTools(thread)
  assert.equal(rows.length, 2)
  assert.equal(rows[1].ok, false)
  assert.match(JSON.stringify(rows[1].arguments), /second/)
})

test('#3821 Codex drains final stdout between exit and close', async t => {
  const rows = []
  const { engine, send, thread } = nativeCodex((_, rec) => rows.push(rec))
  engine.engine.args = ['-e', 'process.stdin.once("data", buf => console.log(JSON.stringify({jsonrpc:"2.0",id:JSON.parse(buf).id,result:{}})))']
  t.after(() => engine.close())
  await engine.startPeer({ bin: process.execPath })
  send('started', { command: 'first' })
  const child = engine.child
  try {
    child.emit('exit', 0, null)
    assert.equal(thread.dead, true)
    assert.equal(thread.turnId, undefined)
    assert.equal(engine.peer, undefined)
    assert.equal(engine.canSteer(thread), false)
    child.stdout.emit('data', Buffer.from(JSON.stringify({ jsonrpc: '2.0', method: 'item/completed', params: { turnId: 'one', threadId: 'thr', item: { id: 'i1', type: 'commandExecution', exitCode: 0, aggregatedOutput: 'success' } } }) + '\n'))
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(rows[0]?.ok, true)
  } finally { child.kill() }
})

test('#3821 Claude keeps 201 outstanding subagent tools and flushes when result is missing', async t => {
  const rows = []
  const home = mkdtempSync(join(tmpdir(), 'native-claude-'))
  const engine = new ClaudeEngine('local-claude-code', { id: 'claude-code', name: 'Claude Code', kind: 'claude', cmd: process.execPath, args: ['-e', 'process.stdin.resume()'] }, {
    findExecutable: () => process.execPath, onToolRecord: (_, rec) => rows.push(rec),
  })
  t.after(async () => { await engine.close(); rmSync(home, { recursive: true, force: true }) })
  const session = await engine.open('native-history', { cwd: home, system: 'test' })
  session.pendingPrompts = 1
  for (let i = 0; i <= 200; ++i) {
    session.onLine(JSON.stringify({ type: 'assistant', parent_tool_use_id: 'parent', message: { id: 'm' + i, content: [{ type: 'tool_use', id: 'u' + i, name: 'Read', input: {} }] } }))
  }
  session.onLine(JSON.stringify({ type: 'user', parent_tool_use_id: 'parent', message: { content: [{ type: 'tool_result', tool_use_id: 'u0', content: 'denied', is_error: true }] } }))
  session.finishWithoutResult({ retireChild: false })
  assert.equal(rows[0]?.output, 'denied')
  assert.equal(rows.length, 201)
  assert.ok(rows.every(row => !row.ok))
})

test('#3821 host disposal archives outstanding native calls and skips temporary sessions', async t => {
  const { rt, ctx, sid, file, home } = await nativeHistory(t)
  let adapter
  ctx.set('llm', {
    listProviders: () => [],
    registerAdapter(routes, value) {
      adapter = value
      return Object.assign(() => {}, { replace() {} })
    },
  })
  rt.state.bots.b1.model = 'local-antigravity/test'
  installLocalAgents(rt, { findExecutable: () => undefined, refreshSearchDirs: async () => {} })
  assert.ok(adapter)
  const engine = adapter.deps.spawnEngine('acp', 'local-antigravity', { name: 'Antigravity', kind: 'acp' })
  adapter.engines.set('local-antigravity', engine)
  const session = engine.sessionFor(sid)
  session.acpSessionId = 'host'
  engine.onNotice('session/update', { sessionId: 'host', update: { sessionUpdate: 'tool_call', toolCallId: 'during', status: 'in_progress', title: 'Build' } })
  engine.onToolRecord('dsbot-side-test', { name: 'scratch', callId: 'temporary' })
  await ctx.dispose()
  assert.ok(existsSync(file))
  const record = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(record.callId, 'cli-during')
  assert.equal(record.ok, 0)
  assert.deepEqual(readdirSync(join(home, 'local-agent-tools')), [sid + '.jsonl'])
})

test('#3821 legacy native metadata cannot reintroduce masked values during reindex', async t => {
  const marker = 'legacy-sample-private'
  const { read, file, home, save } = await nativeHistory(t, { redactSecrets: redactor([{ name: 'OLD_TEST', value: marker }]) })
  save({ seq: 1, callId: 'current' })
  const entry = { seq: 2, name: 'Build ' + marker, callId: 'cli-' + marker, text: 'finished' }
  writeFileSync(file, JSON.stringify(entry) + '\n', { flag: 'a' })
  const result = await read({ view: 'tools' })
  assert.match(result, /Build/)
  assert.doesNotMatch(result, /legacy-sample-private/)
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try {
    assert.doesNotMatch(JSON.stringify(db.prepare('SELECT name, call_id FROM tool_outputs').all()), /legacy-sample-private/)
  } finally { db.close() }
})

async function cancellableAcp(onToolRecord) {
  const { engine, session, send } = nativeAcp(onToolRecord)
  const reply = Promise.withResolvers()
  const peer = { notify() {}, request: () => reply.promise }
  session._peer = engine.peer = peer
  engine.ensure = async () => peer
  const prompt = engine.prompt(session, [{ type: 'text', text: 'run' }])
  await new Promise(resolve => setImmediate(resolve))
  assert.ok(session.pendingPrompt)
  return { engine, session, send, async settle() { reply.resolve({ stopReason: 'cancelled' }); await prompt } }
}

test('#3821 ACP cancellation keeps a late completion successful in the archive', async t => {
  const { save, read, file } = await nativeHistory(t)
  const { engine, session, send, settle } = await cancellableAcp((_, rec) => save({ ...rec, seq: 2 }))
  send({ title: 'Build', status: 'in_progress' })
  engine.cancel(session)
  send({ sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'build finished' })
  send({ sessionUpdate: 'tool_call_update', status: 'failed', error: 'duplicate' })
  send({ toolCallId: 'unrelated', title: 'late start', status: 'completed' })
  await settle()
  assert.deepEqual(session.drainQueue(), [])
  assert.doesNotMatch(await read({ view: 'tools', only_errors: true }), /cli-ac/)
  assert.match(await read({ call_id: 'cli-ac' }), /build finished/)
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1)
})

test('#3821 ACP cancellation consumes nameless team results and evicted native failures silently', async () => {
  const rows = []
  const { engine, session, send, settle } = await cancellableAcp((_, rec) => rows.push(rec))
  send({ name: 'call_mcp_tool', rawInput: { ServerName: 'dsbot', ToolName: 'list_bots' }, status: 'in_progress' })
  send({ toolCallId: 'build', title: 'Build', status: 'in_progress' })
  for (let i = 0; i < 100; i++) send({ toolCallId: 'p' + i, title: 'MCP: tool', status: 'pending' })
  engine.cancel(session)
  assert.ok(session.overflowTools.has('ac'))
  send({ sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'team result' })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'build', status: 'failed', error: 'compiler failed' })
  assert.equal(session.overflowTools.size, 0)
  await settle()
  assert.deepEqual(rows.map(r => [r.callId, r.ok, r.output]), [['build', false, 'compiler failed']])
  assert.deepEqual(session.drainQueue(), [])
})

test('#3821 ACP cancellation distinguishes queued approvals from permission denials', async () => {
  const rows = []
  const { engine, session, send, settle } = await cancellableAcp((_, rec) => rows.push(rec))
  send({ title: 'edit', status: 'pending' })
  const requests = ['ac', 'standalone'].map(toolCallId => engine.onRequest('session/request_permission', {
    sessionId: 'acp', toolCall: { toolCallId, title: 'edit' }, options: [],
  }))
  engine.cancel(session)
  for (const request of requests) assert.equal((await request).outcome.outcome, 'cancelled')
  await settle()
  assert.deepEqual(rows.map(r => r.callId).sort(), ['ac', 'standalone'])
  for (const row of rows) assert.equal(row.output, 'Cancelled before completion')
})

test('#3821 ACP evicted anonymous MCP calls resolve to external or team identities', async t => {
  const { read, save, file } = await nativeHistory(t)
  const { engine, session, send } = nativeAcp((_, rec) => save({ ...rec, seq: 2 }))
  for (const id of ['ok', 'error', 'team', 'unresolved']) send({ toolCallId: id, title: 'MCP: tool', status: 'pending' })
  for (let i = 0; i < 100; i++) send({ toolCallId: 'p' + i, title: 'MCP: tool', status: 'pending' })
  assert.equal(session.overflowTools.size, 4)
  const update = (toolCallId, fields) => send({ sessionUpdate: 'tool_call_update', toolCallId, ...fields })
  update('ok', { toolName: 'github__list_issues', status: 'in_progress' })
  update('ok', { status: 'completed', rawOutput: 'issue list' })
  update('error', { name: 'github__get_issue', status: 'failed', error: 'issue missing' })
  update('team', { name: 'call_mcp_tool', rawInput: { ServerName: 'dsbot', ToolName: 'list_bots' }, status: 'completed' })
  engine.flushPendingNativeTools(session)
  const activity = session.drainQueue().filter(e => e.type === 'activity' && !e.team)
  assert.equal(activity.length, 2)
  assert.equal(activity[1].failed, true)
  assert.match(await read({ call_id: 'cli-ok' }), /issue list/)
  assert.match(await read({ view: 'tools', only_errors: true }), /cli-error/)
  assert.match(await read({ call_id: 'cli-error' }), /issue missing/)
  const rows = readFileSync(file, 'utf8').trim().split('\n').map(line => JSON.parse(line))
  assert.deepEqual(rows.map(r => r.name), ['github__list_issues', 'github__get_issue'])
})

test('#3821 ACP cancel without a pending prompt drains once and ignores a late team result', async () => {
  const rows = []
  const { engine, session, send } = nativeAcp((_, rec) => rows.push(rec))
  send({ name: 'call_mcp_tool', rawInput: { ServerName: 'dsbot', ToolName: 'list_bots' }, status: 'in_progress' })
  send({ toolCallId: 'edit', title: 'edit', status: 'pending' })
  const request = engine.onRequest('session/request_permission', { sessionId: 'acp', toolCall: { toolCallId: 'edit' } })
  engine.cancel(session)
  await request
  send({ sessionUpdate: 'tool_call_update', status: 'completed', rawOutput: 'team result' })
  assert.deepEqual(rows.map(r => [r.callId, r.output]), [['edit', 'Cancelled before completion']])
  assert.equal(session.toolCalls.size, 0)
})

test('#3821 ACP cancellation also covers approvals already queued by the adapter', async () => {
  const rows = []
  const { engine, session, send, settle } = await cancellableAcp((_, rec) => rows.push(rec))
  send({ title: 'edit', status: 'pending' })
  const request = engine.onRequest('session/request_permission', { sessionId: 'acp', toolCall: { toolCallId: 'ac' } })
  LocalAgentAdapter.prototype.clearCancelledEvents({ events: session.drainQueue() })
  engine.cancel(session)
  await request
  await settle()
  assert.deepEqual(rows.map(r => r.output), ['Cancelled before completion'])
})

test('#3821 native replay masks every indexed field and strips private tool metadata', async t => {
  const marker = 'privateFixture'
  const { read, file, home, save } = await nativeHistory(t, { redactSecrets: redactor([{ name: 'OLD_TEST', value: marker }]) })
  save({ seq: 1, callId: 'current' })
  for (const name of ['Build', 'request_secret', 'read_own_chat']) {
    const row = { seq: 2, name, callId: 'cli-' + name, args: 'arg ' + marker, files: 'path/' + marker, text: 'done ' + marker }
    writeFileSync(file, JSON.stringify(row) + '\n', { flag: 'a' })
  }
  await read({ view: 'tools' })
  const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try {
    const rows = db.prepare('SELECT name, args, files, text FROM tool_outputs WHERE seq = 2').all()
    assert.equal(rows.length, 3)
    assert.equal(db.prepare('SELECT count(*) AS n FROM tool_lines WHERE tool_lines MATCH ?').get(marker).n, 0)
    assert.doesNotMatch(JSON.stringify(rows), /privateFixture/)
    for (const row of rows) {
      if (row.name === 'request_secret') assert.equal(row.args, '')
      else assert.match(row.args, /^arg /)
      if (row.name === 'Build') assert.match(row.files, /^path\//)
      else assert.equal(row.files, '')
      assert.match(row.text, /^done /)
    }
  } finally { db.close() }
})

test('#3821 Claude records real top-level and nested results until interrupt settlement', async t => {
  const { home, save, read, file } = await nativeHistory(t)
  const engine = new ClaudeEngine('local-claude-code', { id: 'claude-code', name: 'Claude Code', kind: 'claude', cmd: process.execPath, args: ['-e', 'process.stdin.resume()'] }, {
    findExecutable: () => process.execPath, onToolRecord: (_, rec) => save({ ...rec, seq: 2 }),
  })
  t.after(() => engine.close())
  const session = await engine.open('native-history', { cwd: home, system: 'test' })
  session.running = true
  session.pendingPrompts = 1
  const send = (type, content, parent_tool_use_id) => session.onLine(JSON.stringify({ type, parent_tool_use_id, message: { content } }))
  send('assistant', [{ type: 'tool_use', name: 'Bash', id: 'run' }, { type: 'tool_use', name: 'Read', id: 'pending' }])
  send('assistant', [{ type: 'tool_use', name: 'Read', id: 'nested' }], 'parent')
  session.cancel()
  send('user', [{ type: 'tool_result', tool_use_id: 'run', content: 'finished' }])
  send('user', [{ type: 'tool_result', tool_use_id: 'nested', content: 'missing file', is_error: true }], 'parent')
  session.onLine(JSON.stringify({ type: 'result', is_error: true }))
  assert.match(await read({ call_id: 'cli-run' }), /finished/)
  assert.match(await read({ call_id: 'cli-nested' }), /missing file/)
  assert.match(await read({ call_id: 'cli-pending' }), /Cancelled before completion/)
  assert.doesNotMatch(await read({ view: 'tools', only_errors: true }), /cli-run/)
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 3)
})

test('#3821 Codex cancel drops toolRunning immediately, suppresses cancelled idle events, and flushes superseded interrupts', async () => {
  const rows = []
  const interrupts = []
  const engine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI', kind: 'codex', cmd: 'codex' }, {
    onToolRecord: (_, rec) => rows.push(rec),
    cancelAckTimeoutMs: 60_000,
  })
  engine.peer = {
    request(method, params) {
      if (method === 'turn/interrupt') {
        interrupts.push(params.turnId)
        return Promise.resolve({})
      }
      return Promise.resolve({})
    },
  }
  const thread = engine.threadFor('cx-cancel-r6')
  thread.threadId = 'thr-r6'

  // 1) Active tool on t1 -> cancel clears toolRunning() immediately and suppresses cancelled-turn idle event
  engine.onNotice('turn/started', { threadId: 'thr-r6', turn: { id: 't1' } })
  engine.onNotice('item/started', {
    threadId: 'thr-r6',
    turnId: 't1',
    item: { id: 'cmd-1', type: 'commandExecution', command: ['/bin/bash', '-lc', 'echo ok'], cwd: '/repo' },
  })
  assert.equal(engine.toolRunning(thread), true)
  engine.cancel(thread)
  assert.equal(engine.toolRunning(thread), false, 'cancel must clear toolRunning() immediately before turn/completed')

  // Real item/completed arriving before turn/completed records the result without leaking an idle event
  engine.onNotice('item/completed', {
    threadId: 'thr-r6',
    turnId: 't1',
    item: { id: 'cmd-1', type: 'commandExecution', command: ['/bin/bash', '-lc', 'echo ok'], status: 'completed', exitCode: 0, aggregatedOutput: 'finished' },
  })
  const queuedAfterCancel = thread.drainQueue()
  assert.equal(queuedAfterCancel.some(ev => ev.type === 'idle'), false, 'cancelled turn must not leak idle event')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].callId, 'cmd-1')
  assert.equal(rows[0].ok, true)
  assert.match(rows[0].output, /finished/)
  engine.onNotice('turn/completed', { threadId: 'thr-r6', turn: { id: 't1', status: 'interrupted' } })

  // 2) Pending interrupt on t2 superseded by cancelTurnId(thread, 't3') flushes t2's tool cleanly without interruptFailed
  engine.onNotice('turn/started', { threadId: 'thr-r6', turn: { id: 't2' } })
  engine.onNotice('item/started', {
    threadId: 'thr-r6',
    turnId: 't2',
    item: { id: 'cmd-2', type: 'commandExecution', command: ['/bin/bash', '-lc', 'sleep 60'], cwd: '/repo' },
  })
  assert.equal(engine.toolRunning(thread), true)
  engine.cancel(thread)
  assert.equal(engine.toolRunning(thread), false)
  thread.pendingStart = { aborted: true }
  engine.activateTurn(thread, 't3')
  assert.equal(thread.nativeToolItems.has('cmd-2'), false, 'superseded interrupt must flush previous turn nativeToolItems')
  assert.equal(engine.toolRunning(thread), false)
  assert.equal(thread.interruptFailed, false, 'superseded interrupt must not mark interruptFailed')
  assert.equal(rows.length, 2)
  assert.equal(rows[1].callId, 'cmd-2')
  assert.equal(rows[1].ok, false)
  assert.match(rows[1].output, /Cancelled before completion/)
  assert.deepEqual(interrupts, ['t1', 't2', 't3'])
  // Clean up pending t3 timer
  engine.onNotice('turn/completed', { threadId: 'thr-r6', turn: { id: 't3', status: 'interrupted' } })
})

test('#3821 unanchored native tool records without live seq stay excluded from throughSeq task snapshots and ordered at tail', async (t) => {
  const sidParent = 'dm-r6-parent'
  const sidCurrent = 'dm-r6-current'
  const sessionEvents = new Map([
    [sidParent, [
      { seq: 0, time: 99, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 100, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'before branch msg' }] } },
      { seq: 2, time: 200, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'after branch msg' }] } },
    ]],
    [sidCurrent, []],
    ['task-r6-snap', []],
  ])
  const bots = {
    bSnap: {
      id: 'bSnap',
      name: 'SnapBot',
      sessionId: sidCurrent,
      createdAt: 1,
      segments: [{ sessionId: sidParent, endedAt: 250 }],
      tasks: [{
        id: 't-snap',
        label: 'snapshot',
        status: 'done',
        startedAt: 150,
        endedAt: 250,
        sessionId: 'task-r6-snap',
        segments: [{ sessionId: sidParent, throughSeq: 1 }],
      }],
    },
  }

  for (const blockSqlite of [false, true]) {
    const liveSessions = new Map([[sidParent, { session: { seq: 2 } }]])
    const env = await makeArchiveEnv(t, { bots, sessionEvents, liveSessions, blockSqlite })
    const exec = { agent: { id: sidCurrent } }

    // Pre-branch tool recorded while liveSeq=2 -> seq=1 (<= throughSeq 1)
    env.rt.recordLocalAgentTool(sidParent, {
      callId: 'pre-branch-ok',
      time: 110,
      name: 'read_file',
      arguments: { Path: '/repo/before.js' },
      ok: true,
      output: 'PRE_BRANCH_OK',
    })

    // Post-branch tool flushed after disconnect when live session is absent
    liveSessions.delete(sidParent)
    env.rt.recordLocalAgentTool(sidParent, {
      callId: 'post-disconnect-1',
      time: 300,
      name: 'run_command',
      arguments: { CommandLine: 'echo secret-after-branch' },
      ok: true,
      output: 'POST_DISCONNECT_SECRET',
    })

    // Post-branch tool flushed when live session reports seq=0
    liveSessions.set(sidParent, { session: { seq: 0 } })
    env.rt.recordLocalAgentTool(sidParent, {
      callId: 'post-zero-seq-2',
      time: 310,
      name: 'run_command',
      arguments: { CommandLine: 'echo zero-seq-after-branch' },
      ok: false,
      output: 'POST_ZERO_SEQ_ERR',
    })
    liveSessions.delete(sidParent)

    // Task snapshot (throughSeq: 1) MUST see pre-branch-ok and EXCLUDE both unanchored post-branch tools
    if (!blockSqlite) {
      const snapOverview = await env.readOwnChat.execute({ view: 'overview', task: 't-snap' }, exec)
      assert.match(snapOverview, /1 msg, 1 tool\b/)
      assert.doesNotMatch(snapOverview, /3 tools/)
    }
    const snapBrowse = await env.readOwnChat.execute({ view: 'browse', task: 't-snap', part: 1, include_tools: true }, exec)
    assert.match(snapBrowse, /before branch msg/)
    assert.doesNotMatch(snapBrowse, /after branch msg/)
    assert.match(snapBrowse, /cli-pre-branch-ok/)
    assert.doesNotMatch(snapBrowse, /cli-post-disconnect-1/)
    assert.doesNotMatch(snapBrowse, /cli-post-zero-seq-2/)

    const snapTools = await env.readOwnChat.execute({ view: 'tools', task: 't-snap' }, exec)
    assert.match(snapTools, /cli-pre-branch-ok/)
    assert.doesNotMatch(snapTools, /cli-post-disconnect-1/)
    assert.doesNotMatch(snapTools, /cli-post-zero-seq-2/)

    const snapQuery = await env.readOwnChat.execute({ query: 'POST_DISCONNECT_SECRET', scope: 'tools', task: 't-snap' }, exec)
    assert.doesNotMatch(snapQuery, /cli-post-disconnect-1/)

    const snapRecall = await env.readOwnChat.execute({ call_id: 'cli-post-disconnect-1', task: 't-snap' }, exec)
    assert.doesNotMatch(snapRecall, /POST_DISCONNECT_SECRET/)

    // Unbounded parent part MUST still see both unanchored tools, ordered AFTER #2 (never at #0)
    const parentBrowse = await env.readOwnChat.execute({ view: 'browse', part: 1, include_tools: true }, exec)
    assert.match(parentBrowse, /cli-pre-branch-ok/)
    assert.match(parentBrowse, /cli-post-disconnect-1/)
    assert.match(parentBrowse, /cli-post-zero-seq-2/)
    assert.doesNotMatch(parentBrowse, /#0\b/)
    assert.doesNotMatch(parentBrowse, /#9007199254740990/)
    assert.match(parentBrowse, /\[part 1 unanchored · /)
    assert.ok(
      parentBrowse.indexOf('after branch msg') < parentBrowse.indexOf('cli-post-disconnect-1'),
      `unanchored tool must appear after #2 message (blockSqlite=${blockSqlite}):\n${parentBrowse}`
    )

    const parentTools = await env.readOwnChat.execute({ view: 'tools' }, exec)
    assert.match(parentTools, /cli-post-disconnect-1/)
    assert.match(parentTools, /cli-post-zero-seq-2/)

    const parentRecall = await env.readOwnChat.execute({ call_id: 'cli-post-disconnect-1' }, exec)
    assert.match(parentRecall, /POST_DISCONNECT_SECRET/)
  }
})

test('#3821 locked group vault does not poison the native tool index or advance native_tool_marks', async t => {
  const { rt, save, read, home } = await nativeHistory(t)
  let locked = false
  rt.groupVaultUnavailable = () => locked
  rt.groupVaultMask = () => (locked
    ? value => (typeof value !== 'string' || value === '' ? value : '[hidden until vault unlocks]')
    : value => value)
  save({ seq: 2, callId: 'locked-1', name: 'shell', arguments: { command: 'cat VAULT_MARKER' }, output: 'VAULT_MARKER output' })

  locked = true
  const lockedView = await read({ view: 'tools' })
  assert.doesNotMatch(lockedView, /VAULT_MARKER output/)
  let db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try {
    assert.equal(db.prepare('SELECT count(*) n FROM native_tool_marks').get().n, 0, 'locked vault must not advance native_tool_marks')
    assert.equal(db.prepare('SELECT count(*) n FROM tool_outputs WHERE native = 1').get().n, 0, 'locked vault must not index masked rows')
  } finally { db.close() }

  locked = false
  const unlockedView = await read({ view: 'tools' })
  assert.match(unlockedView, /cli-locked-1/)
  assert.match(unlockedView, /VAULT_MARKER output/)
  db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
  try {
    const row = db.prepare('SELECT name, args, text FROM tool_outputs WHERE native = 1').get()
    assert.equal(row.name, 'shell')
    assert.match(row.args, /VAULT_MARKER/)
    assert.match(row.text, /VAULT_MARKER output/)
    assert.equal(db.prepare('SELECT count(*) n FROM native_tool_marks').get().n, 1)
  } finally { db.close() }
})

test('#3821 recordLocalAgentTool skips the append-only sidecar while a group vault is locked', async t => {
  const { rt, save, read, file } = await nativeHistory(t)
  let locked = true
  rt.groupVaultUnavailable = () => locked
  rt.groupVaultMask = () => (locked
    ? value => (typeof value !== 'string' || value === '' ? value : '[hidden until vault unlocks]')
    : value => value)

  save({ seq: 2, callId: 'locked-sidecar-1', name: 'shell', arguments: { command: 'cat VAULT_MARKER' }, output: 'VAULT_MARKER output' })
  assert.equal(existsSync(file), false, 'locked vault must not append placeholder rows to the native tool sidecar')

  locked = false
  save({ seq: 2, callId: 'locked-sidecar-1', name: 'shell', arguments: { command: 'cat VAULT_MARKER' }, output: 'VAULT_MARKER output' })
  assert.equal(readFileSync(file, 'utf8').trim().split('\n').length, 1, 'only the unlocked record is written to the sidecar')
  const view = await read({ view: 'tools' })
  assert.match(view, /cli-locked-sidecar-1/)
  assert.match(view, /VAULT_MARKER output/)
})

test('#3821 ACP post-terminal update cannot bypass own-tool guards after a placeholder finished', async t => {
  const { read, save, file } = await nativeHistory(t)
  const records = []
  const { session, send } = nativeAcp((_, rec) => { records.push(rec); save({ ...rec, seq: 2 }) })

  // An anonymous placeholder completes before its identity arrives.
  send({ toolCallId: 'late-team', title: 'MCP: tool', status: 'in_progress' })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'late-team', status: 'completed' })
  assert.equal(records.length, 0, 'an anonymous placeholder must not be archived')
  // A trailing update reveals a DS Bot team tool identity and its output.
  send({
    sessionUpdate: 'tool_call_update', toolCallId: 'late-team', name: 'mcp__dsbot__vault_shell',
    rawInput: { command: 'echo LATE_TEAM_SECRET' }, content: [{ type: 'text', text: 'LATE_TEAM_OUTPUT' }],
  })
  assert.equal(records.length, 0, 'own team tool output must not enter the native archive')
  assert.equal(session.finishedTools.get('late-team'), null)

  // The same through a call_mcp_tool ServerName identity.
  send({ toolCallId: 'late-mcp', title: 'MCP: tool', status: 'in_progress' })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'late-mcp', status: 'completed' })
  send({
    sessionUpdate: 'tool_call_update', toolCallId: 'late-mcp', name: 'call_mcp_tool',
    rawInput: { ServerName: 'dsbot', ToolName: 'request_secret' }, content: [{ type: 'text', text: 'LATE_MCP_OUTPUT' }],
  })
  assert.equal(records.length, 0)

  // A named tool that already completed must not be re-recorded when a trailing update turns it into a team call.
  send({ toolCallId: 'late-plain', title: 'run_command', status: 'in_progress' })
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'late-plain', status: 'completed' })
  assert.equal(records.length, 1)
  send({ sessionUpdate: 'tool_call_update', toolCallId: 'late-plain', name: 'mcp__dsbot__vault_shell', content: [{ type: 'text', text: 'LATE_PLAIN_TEAM' }] })
  assert.equal(records.length, 1)

  assert.doesNotMatch(readFileSync(file, 'utf8'), /LATE_TEAM_OUTPUT|LATE_MCP_OUTPUT|LATE_PLAIN_TEAM|vault_shell/)
  const tools = await read({ view: 'tools' })
  assert.doesNotMatch(tools, /LATE_TEAM_OUTPUT|LATE_MCP_OUTPUT|LATE_PLAIN_TEAM/)
  assert.doesNotMatch(tools, /cli-late-team|cli-late-mcp/)
})

test('#3821 unanchored browse pages return a usable cursor and terminate without duplicates (#3838 rework)', async t => {
  for (const blockSqlite of [false, true]) {
    const sid = `dm-rw-page-${blockSqlite ? 'fb' : 'sql'}`
    const sessionEvents = new Map([[sid, [
      { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
      ...Array.from({ length: 8 }, (_, i) => ({
        seq: i + 1,
        time: i + 2,
        type: 'user/message',
        data: { source: { kind: 'user' }, content: [{ type: 'text', text: `anchor-${i + 1}` }] },
      })),
    ]]])
    const { rt } = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'PageBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents,
      blockSqlite,
    })
    for (let i = 0; i < 25; i += 1) {
      rt.recordLocalAgentTool(sid, { callId: `u-${String(i).padStart(2, '0')}`, time: 100 + i, name: 'run_command', ok: true, output: `out-${i}` })
    }
    const page = await rt.browseOwnChat('b1', { includeTools: true, limit: 5 })
    assert.equal(page.hasEarlier, true, `blockSqlite=${blockSqlite} unanchored tail keeps earlier history`)
    assert.equal(page.firstSeq, 9, `blockSqlite=${blockSqlite} all-unanchored page points at the newest anchored entry`)
    assert.equal(page.lastSeq, undefined, `blockSqlite=${blockSqlite} unanchored tail has no after_seq cursor`)
    assert.doesNotMatch(page.lines.join('\n'), /9007199254740990/)
    const next = await rt.browseOwnChat('b1', { includeTools: true, limit: 5, beforeSeq: page.firstSeq })
    assert.equal(next.lines.some(line => line.includes('cli-u-')), false, `blockSqlite=${blockSqlite} cursor steps past the unanchored cluster`)
    assert.ok(next.lines.some(line => line.includes('anchor-4')), `blockSqlite=${blockSqlite} next page shows the anchored tail`)
    assert.equal(next.firstSeq, 4)
    assert.equal(next.lastSeq, 8)

    const seen = []
    let forward = await rt.browseOwnChat('b1', { includeTools: true, limit: 5, afterSeq: -1 })
    const collect = (lines) => {
      for (const line of lines) {
        const call = /call_id: (cli-u-\d+)/.exec(line)
        if (call) seen.push(call[1])
      }
    }
    collect(forward.lines)
    let guard = 0
    while (forward.hasLater && guard < 10) {
      guard += 1
      assert.equal(typeof forward.lastSeq, 'number', `blockSqlite=${blockSqlite} forward cursor must be defined`)
      forward = await rt.browseOwnChat('b1', { includeTools: true, limit: 5, afterSeq: forward.lastSeq })
      collect(forward.lines)
    }
    assert.equal(guard < 10, true)
    assert.equal(forward.hasLater, false)
    assert.equal(seen.length, 25, `blockSqlite=${blockSqlite} forward pages cover every unanchored tool once`)
    assert.equal(new Set(seen).size, 25)

    const mixedSid = `dm-rw-mixed-${blockSqlite ? 'fb' : 'sql'}`
    const mixed = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'MixedBot', sessionId: mixedSid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents: new Map([[mixedSid, [
        { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
        { seq: 1, time: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'mixed-anchor' }] } },
      ]]]),
      blockSqlite,
    })
    mixed.rt.recordLocalAgentTool(mixedSid, { callId: 'tail-1', time: 10, name: 'read_file', ok: true, output: 'one' })
    const mixedPage = await mixed.rt.browseOwnChat('b1', { includeTools: true, limit: 10 })
    assert.equal(mixedPage.lines.length, 2)
    assert.equal(mixedPage.firstSeq, 1)
    assert.equal(mixedPage.lastSeq, undefined, `blockSqlite=${blockSqlite} mixed tail cannot repeat via after_seq`)
  }
})

test('#3821 unanchored recall shows unanchored and accepts unanchored around anchors (#3838 rework)', async t => {
  for (const blockSqlite of [false, true]) {
    const { rt, save, read } = await nativeHistory(t, { blockSqlite })
    save({ callId: 'post-1', time: 50, name: 'run_command', ok: false, output: 'U'.repeat(300) })
    const shown = await read({ call_id: 'cli-post-1' })
    assert.match(shown, /Tool output \[unanchored · /)
    assert.doesNotMatch(shown, /#null/)
    assert.match(await read({ call_id: 'cli-post-1', around: 'unanchored' }), /UUU/)
    assert.match(await read({ call_id: 'cli-post-1', around: 'part 1 unanchored' }), /UUU/)
    const hit = await rt.recallToolOutput('b1', 'cli-post-1', { maxChars: 40 })
    assert.equal(hit.seq, null)
    assert.equal(hit.anchor, 'unanchored')
    assert.match(hit.text, /around: "part 1 unanchored"/)
    const pastEnd = await rt.recallToolOutput('b1', 'cli-post-1', { offset: 10_000 })
    assert.equal(pastEnd.anchor, 'unanchored')
  }
})

test('#3821 same tool updates merge under one anchor while reused ids across turns stay separate (#3838 rework)', async t => {
  const sid = 'dm-rw-dedup'
  const sid2 = 'dm-rw-dedup-codex'
  const sid3 = 'dm-rw-dedup-flush'
  let seq = 11
  let seq2 = 5
  let seq3 = 5
  const liveSessions = new Map([
    [sid, { session: { id: sid, get seq() { return seq } } }],
    [sid2, { session: { id: sid2, get seq() { return seq2 } } }],
    [sid3, { session: { id: sid3, get seq() { return seq3 } } }],
  ])
  const { rt } = await makeArchiveEnv(t, {
    bots: {
      b1: { id: 'b1', name: 'DedupBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] },
      b2: { id: 'b2', name: 'CodexBot', sessionId: sid2, createdAt: 1, segments: [], tasks: [] },
      b3: { id: 'b3', name: 'FlushBot', sessionId: sid3, createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents: new Map([[sid, []], [sid2, []], [sid3, []]]),
    liveSessions,
  })
  const read = (sessionId, args) => envReadOwnChat(rt, sessionId, args)
  const envReadOwnChat = async (runtime, sessionId, args) => {
    const tool = runtime.teamTools.find(item => item.name === 'read_own_chat')
    return tool.execute(args, { agent: { id: sessionId } })
  }
  const acp = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity' }, { findExecutable: () => process.execPath, onToolRecord: (s, r) => rt.recordLocalAgentTool(s, r) })
  const session = acp.sessionFor(sid)
  session.acpSessionId = 'acp-rw'
  session.promptSeq = 1
  session.promptTurn = { cancelled: false, sawStepWork: false, openToolCalls: new Set(), closedToolCalls: new Set(), asyncSubagents: new Map() }
  const send = update => acp.onNotice('session/update', { sessionId: 'acp-rw', update: { sessionUpdate: 'tool_call', toolCallId: 'trail', ...update } })
  send({ title: 'run_command', status: 'in_progress', rawInput: { command: 'echo hi' } })
  send({ status: 'completed', content: [{ type: 'text', text: 'first' }] })
  seq = 13
  acp.onNotice('session/update', { sessionId: 'acp-rw', update: { sessionUpdate: 'tool_call_update', toolCallId: 'trail', content: [{ type: 'text', text: 'late' }] } })
  const tools = await read(sid, { view: 'tools' })
  assert.equal((tools.match(/cli-trail/g) ?? []).length, 1)
  assert.match(tools, /first/)
  assert.match(tools, /late/)

  session.promptSeq = 2
  seq = 20
  send({ toolCallId: 'reuse', title: 'run_command', status: 'in_progress', rawInput: { command: 'echo 1' } })
  send({ toolCallId: 'reuse', status: 'completed', content: [{ type: 'text', text: 'one' }] })
  session.promptSeq = 3
  seq = 30
  send({ toolCallId: 'reuse', title: 'run_command', status: 'in_progress', rawInput: { command: 'echo 2' } })
  send({ toolCallId: 'reuse', status: 'completed', content: [{ type: 'text', text: 'two' }] })
  const reused = await read(sid, { view: 'tools' })
  assert.equal((reused.match(/cli-reuse/g) ?? []).length, 2)
  assert.match(reused, /one/)
  assert.match(reused, /two/)

  rt.recordLocalAgentTool(sid, { callId: 'direct', name: 'shell', ok: true, output: 'part-a' })
  seq = 40
  rt.recordLocalAgentTool(sid, { callId: 'direct', name: 'shell', ok: false, output: 'part-b' })
  const direct = await read(sid, { call_id: 'cli-direct' })
  assert.match(direct, /part-a/)
  assert.match(direct, /part-b/)

  const codex = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI' }, { findExecutable: () => process.execPath, onToolRecord: (s, r) => rt.recordLocalAgentTool(s, r) })
  const thread = codex.threadFor(sid2)
  thread.threadId = 'thr-rw'
  thread.turnId = 't1'
  codex.onNotice('turn/started', { threadId: 'thr-rw', turn: { id: 't1' } })
  codex.onNotice('item/started', { threadId: 'thr-rw', turnId: 't1', item: { id: 'i1', type: 'commandExecution', command: 'first' } })
  codex.onNotice('item/completed', { threadId: 'thr-rw', turnId: 't1', item: { id: 'i1', type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'codex-one' } })
  codex.onNotice('turn/completed', { threadId: 'thr-rw', turn: { id: 't1', status: 'completed' } })
  seq2 = 9
  codex.onNotice('turn/started', { threadId: 'thr-rw', turn: { id: 't2' } })
  codex.onNotice('item/started', { threadId: 'thr-rw', turnId: 't2', item: { id: 'i1', type: 'commandExecution', command: 'second' } })
  codex.onNotice('item/completed', { threadId: 'thr-rw', turnId: 't2', item: { id: 'i1', type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'codex-two' } })
  codex.onNotice('turn/completed', { threadId: 'thr-rw', turn: { id: 't2', status: 'completed' } })
  const codexTools = await read(sid2, { view: 'tools' })
  assert.equal((codexTools.match(/cli-i1/g) ?? []).length, 2)

  const flushThread = codex.threadFor(sid3)
  flushThread.threadId = 'thr-rw-flush'
  flushThread.turnId = 't3'
  codex.peer = { request: async () => ({}) }
  codex.onNotice('turn/started', { threadId: 'thr-rw-flush', turn: { id: 't3' } })
  codex.onNotice('item/started', { threadId: 'thr-rw-flush', turnId: 't3', item: { id: 'f1', type: 'commandExecution', command: 'sleep 60' } })
  void codex.cancel(flushThread)
  seq3 = 7
  codex.onNotice('turn/cancelled', { threadId: 'thr-rw-flush', turn: { id: 't3' } })
  seq3 = 9
  codex.onNotice('item/completed', { threadId: 'thr-rw-flush', turnId: 't3', item: { id: 'f1', type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'finished' } })
  const flushRows = await read(sid3, { call_id: 'cli-f1' })
  assert.match(flushRows, /Cancelled before completion/)
  assert.match(flushRows, /finished/)
  assert.equal((await read(sid3, { view: 'tools' })).match(/cli-f1/g)?.length, 1)
})

test('#3821 permanent deletion removes sidecar and index rows while archive keeps the sidecar (#3838 rework)', async t => {
  for (const blockSqlite of [false, true]) {
    const sid = `dm-rw-del-${blockSqlite ? 'fb' : 'sql'}`
    const events = [
      { seq: 0, time: 1, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 2, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'hello' }] } },
    ]
    const { home, rt } = await makeArchiveEnv(t, {
      bots: { b1: { id: 'b1', name: 'DelBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
      sessionEvents: new Map([[sid, events]]),
      blockSqlite,
    })
    const sidecar = join(home, 'local-agent-tools', `${sid}.jsonl`)
    rt.recordLocalAgentTool(sid, { callId: 'del-1', seq: 1, time: 5, name: 'run_command', ok: false, output: 'gone' })
    await rt.browseOwnChat('b1', { includeTools: true })
    assert.equal(existsSync(sidecar), true)
    if (!blockSqlite) {
      const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
      try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get(sid).n, 1)
        assert.equal(db.prepare('SELECT count(*) AS n FROM tool_outputs WHERE session = ?').get(sid).n, 1)
      } finally { db.close() }
    }
    rt.forgetChatIndexSession(sid, { permanent: true })
    assert.equal(existsSync(sidecar), false, `blockSqlite=${blockSqlite} permanent deletion must remove the sidecar`)
    if (!blockSqlite) {
      const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
      try {
        assert.equal(db.prepare('SELECT count(*) AS n FROM messages WHERE session = ?').get(sid).n, 0)
        assert.equal(db.prepare('SELECT count(*) AS n FROM tool_outputs WHERE session = ?').get(sid).n, 0)
        assert.equal(db.prepare('SELECT count(*) AS n FROM marks WHERE session = ?').get(sid).n, 0)
        assert.equal(db.prepare('SELECT count(*) AS n FROM native_tool_marks WHERE session = ?').get(sid).n, 0)
      } finally { db.close() }
    }
  }
})

test('#3821 private Bot deletion removes its sidecars while public deletion keeps restorable ones (#3838 rework)', async t => {
  const { home, rt } = await makeArchiveEnv(t, {
    bots: {
      priv: { id: 'priv', name: 'Priv', sessionId: 'rw-priv', private: true, createdAt: 1, segments: [], tasks: [] },
      pub: { id: 'pub', name: 'Pub', sessionId: 'rw-pub', createdAt: 1, segments: [], tasks: [] },
      other: { id: 'other', name: 'Other', sessionId: 'rw-other', createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents: new Map(),
  })
  installRoster(rt)
  rt.releaseBot ??= async () => {}
  rt.archiveBotMemory ??= async () => undefined
  rt.forgetBotTasks ??= () => {}
  rt.forgetBotPermissions ??= () => {}
  rt.forgetBotRequests ??= () => {}
  rt.dropBotLedgers ??= () => {}
  rt.forgetBotRoomReports ??= async () => {}
  rt.forgetBotSecrets ??= async () => {}
  rt.forgetSessionTurn ??= () => {}
  rt.forgetHeldSteps ??= () => {}
  rt.forgetSessionModel ??= () => {}
  rt.forgetSessionChanges ??= () => {}
  rt.retainLocalAgentSession ??= () => () => {}
  rt.save = async () => {}
  for (const sid of ['rw-priv', 'rw-pub', 'rw-other']) {
    rt.recordLocalAgentTool(sid, { callId: `c-${sid}`, seq: 1, time: 5, name: 'run_command', ok: true, output: sid })
  }
  await rt.deleteBot('priv')
  assert.equal(existsSync(join(home, 'local-agent-tools', 'rw-priv.jsonl')), false)
  assert.equal(existsSync(join(home, 'local-agent-tools', 'rw-pub.jsonl')), true)
  assert.equal(existsSync(join(home, 'local-agent-tools', 'rw-other.jsonl')), true)
  await rt.deleteBot('pub')
  assert.equal(existsSync(join(home, 'local-agent-tools', 'rw-pub.jsonl')), true)
  assert.equal(existsSync(join(home, 'local-agent-tools', 'rw-other.jsonl')), true)
})

test('#3821 ACP read-only refusal and failed result coalesce after a sequence advance (#3838)', async (t) => {
  const sid = 'dm-rw-acp-ro-advance'
  let seq = 3
  const liveSessions = new Map([[sid, { session: { id: sid, get seq() { return seq } } }]])
  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'AcpRoBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents: new Map([[sid, [
      { seq: 0, time: 5000, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 5001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'ACP read-only advance' }] } },
    ]]]),
    liveSessions,
  })
  const engine = new AcpEngine('local-antigravity', { id: 'antigravity', name: 'Antigravity', kind: 'acp', cmd: 'agy', args: ['acp'] }, {
    findExecutable: () => process.execPath,
    onToolRecord: (sessionId, record) => rt.recordLocalAgentTool?.(sessionId, record),
  })
  const bridge = {
    route: 'local-antigravity',
    async open(dshSid) {
      const session = engine.createSession(dshSid)
      session.acpSessionId = 'acp-ro-advance'
      engine.sessions.set(dshSid, session)
      return session
    },
    prompt(session) {
      session.running = true
      queueMicrotask(() => {
        engine.onNotice('session/update', {
          sessionId: 'acp-ro-advance',
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'acp-edit-advance',
            name: 'edit_file',
            kind: 'edit',
            status: 'pending',
            rawInput: { Path: '/repo/advance.js' },
          },
        })
        const pending = engine.onRequest('session/request_permission', {
          sessionId: 'acp-ro-advance',
          toolCall: { toolCallId: 'acp-edit-advance' },
          options: [{ optionId: 'allow', kind: 'allow_once', name: 'Allow' }, { optionId: 'reject', kind: 'reject_once', name: 'Reject' }],
        })
        pending.then(() => {
          seq += 2
          engine.onNotice('session/update', {
            sessionId: 'acp-ro-advance',
            update: {
              sessionUpdate: 'tool_call_update',
              toolCallId: 'acp-edit-advance',
              status: 'failed',
              rawOutput: { error: 'permission rejected by user' },
            },
          })
          session.running = false
          session.push({ type: 'text', text: 'ACP blocked.' })
          session.push({ type: 'done', reason: 'end_turn' })
        })
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }
  const adapter = makeAdapterForDriver({ rt, home, preset: 'read-only', spawnEngine: () => bridge })
  t.after(() => adapter.dispose())
  await drainStream(adapter, { provider: 'local-antigravity', model: 'default', sessionId: sid, messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'edit' }] }] })
  const errs = await readOwnChat.execute({ only_errors: true }, { agent: { id: sid } })
  assert.equal((errs.match(/\[call_id:/g) ?? []).length, 1, `ACP read-only refusal must coalesce after seq advance, got:\n${errs}`)
  assert.match(errs, /edit_file.*-> error \[call_id: cli-acp-edit-advance\]/)
  assert.match(errs, /Blocked in read-only mode/)
  assert.match(errs, /permission rejected by user/)
  const overview = await readOwnChat.execute({ view: 'overview' }, { agent: { id: sid } })
  assert.match(overview, /1 tool \(1 err\)/)
})

test('#3821 Codex read-only refusal and declined completion coalesce after a sequence advance (#3838)', async (t) => {
  const sid = 'dm-rw-codex-ro-advance'
  let seq = 3
  const liveSessions = new Map([[sid, { session: { id: sid, get seq() { return seq } } }]])
  const { home, rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'CodexRoBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents: new Map([[sid, [
      { seq: 0, time: 5000, type: 'turn/start', data: { turn: 1 } },
      { seq: 1, time: 5001, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text: 'Codex read-only advance' }] } },
    ]]]),
    liveSessions,
  })
  const engine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI', kind: 'codex', cmd: 'codex' }, {
    findExecutable: () => process.execPath,
    onToolRecord: (sessionId, record) => rt.recordLocalAgentTool?.(sessionId, record),
  })
  const bridge = {
    route: 'local-codex-cli',
    async open(dshSid) {
      const thread = engine.threadFor(dshSid)
      thread.threadId = 'thr-ro-advance'
      return thread
    },
    prompt(thread) {
      queueMicrotask(() => {
        engine.onNotice('turn/started', { threadId: 'thr-ro-advance', turn: { id: 'turn-ro-advance' } })
        engine.onNotice('item/started', {
          threadId: 'thr-ro-advance',
          turnId: 'turn-ro-advance',
          item: { id: 'cx-ro-advance', type: 'commandExecution', command: 'rm -rf tmpdir', cwd: '/repo' },
        })
        const pending = engine.onRequest('item/commandExecution/requestApproval', {
          threadId: 'thr-ro-advance',
          turnId: 'turn-ro-advance',
          itemId: 'cx-ro-advance',
          command: 'rm -rf tmpdir',
          cwd: '/repo',
          availableDecisions: ['accept', 'decline'],
        })
        pending.then(() => {
          seq += 2
          engine.onNotice('item/completed', {
            threadId: 'thr-ro-advance',
            turnId: 'turn-ro-advance',
            item: { id: 'cx-ro-advance', type: 'commandExecution', status: 'declined', error: 'user declined' },
          })
          thread.push({ type: 'text', text: 'Codex blocked.', turnId: 'turn-ro-advance' })
          engine.onNotice('turn/completed', { threadId: 'thr-ro-advance', turn: { id: 'turn-ro-advance', status: 'completed' } })
        })
      })
    },
    async closeSession() {},
    forget() {},
    async close() {},
  }
  const adapter = makeAdapterForDriver({ rt, home, preset: 'read-only', spawnEngine: () => bridge })
  t.after(() => adapter.dispose())
  await drainStream(adapter, { provider: 'local-codex-cli', model: 'default', sessionId: sid, messages: [{ id: 'm1', role: 'user', content: [{ type: 'text', text: 'rm' }] }] })
  const errs = await readOwnChat.execute({ only_errors: true }, { agent: { id: sid } })
  assert.equal((errs.match(/\[call_id:/g) ?? []).length, 1, `Codex read-only refusal must coalesce after seq advance, got:\n${errs}`)
  assert.match(errs, /commandExecution.*-> error \[call_id: cli-cx-ro-advance\]/)
  assert.match(errs, /Blocked in read-only mode/)
  assert.match(errs, /user declined/)
  const overview = await readOwnChat.execute({ view: 'overview' }, { agent: { id: sid } })
  assert.match(overview, /1 tool \(1 err\)/)
})

test('#3821 Codex cancel without a turn id flushes and merges a late completion (#3838)', async (t) => {
  const sid = 'dm-rw-codex-flush-null'
  let seq = 5
  const liveSessions = new Map([[sid, { session: { id: sid, get seq() { return seq } } }]])
  const { rt, readOwnChat } = await makeArchiveEnv(t, {
    bots: { b1: { id: 'b1', name: 'FlushNullBot', sessionId: sid, createdAt: 1, segments: [], tasks: [] } },
    sessionEvents: new Map([[sid, []]]),
    liveSessions,
  })
  const engine = new CodexEngine('local-codex-cli', { id: 'codex-cli', name: 'Codex CLI' }, {
    findExecutable: () => process.execPath,
    onToolRecord: (sessionId, record) => rt.recordLocalAgentTool?.(sessionId, record),
  })
  const thread = engine.threadFor(sid)
  thread.threadId = 'thr-flush-null'
  thread.turnId = 't1'
  engine.onNotice('turn/started', { threadId: 'thr-flush-null', turn: { id: 't1' } })
  engine.onNotice('item/started', {
    threadId: 'thr-flush-null',
    turnId: 't1',
    item: { id: 'f-null', type: 'commandExecution', command: 'sleep 62' },
  })
  thread.turnId = undefined
  engine.cancel(thread)
  seq = 9
  engine.onNotice('item/completed', {
    threadId: 'thr-flush-null',
    turnId: 't1',
    item: { id: 'f-null', type: 'commandExecution', status: 'completed', exitCode: 0, aggregatedOutput: 'finished-after-cancel' },
  })
  const errs = await readOwnChat.execute({ only_errors: true }, { agent: { id: sid } })
  assert.equal((errs.match(/cli-f-null/g) ?? []).length, 1, `Codex turn-less cancel flush must merge late completion, got:\n${errs}`)
  assert.match(errs, /Cancelled before completion/)
  assert.match(errs, /finished-after-cancel/)
})

test('#3821 workspace session deletion permanently removes its sidecar and rows while other sessions remain (#3838)', async (t) => {
  const sid = 'dm-rw-ws-delete'
  const sidSameBot = 'dm-rw-ws-same-bot'
  const sidOtherBot = 'dm-rw-ws-other-bot'
  const eventsFor = (text, offset) => [
    { seq: 0, time: 1 + offset, type: 'turn/start', data: { turn: 1 } },
    { seq: 1, time: 2 + offset, type: 'user/message', data: { source: { kind: 'user' }, content: [{ type: 'text', text }] } },
  ]
  const { home, ctx, rt } = await makeArchiveEnv(t, {
    bots: {
      b1: { id: 'b1', name: 'DeleteBot', sessionId: sid, createdAt: 1, segments: [{ sessionId: sidSameBot, endedAt: 50 }], tasks: [] },
      b2: { id: 'b2', name: 'OtherBot', sessionId: sidOtherBot, createdAt: 1, segments: [], tasks: [] },
    },
    sessionEvents: new Map([
      [sid, eventsFor('delete me', 0)],
      [sidSameBot, eventsFor('keep same bot', 10)],
      [sidOtherBot, eventsFor('keep other bot', 20)],
    ]),
    withSessionLifecycle: true,
  })
  for (const sessionId of [sid, sidSameBot, sidOtherBot]) {
    rt.recordLocalAgentTool(sessionId, { callId: `c-${sessionId}`, seq: 1, time: 5, name: 'run_command', ok: false, output: `out-${sessionId}` })
  }
  await rt.browseOwnChat('b1', { includeTools: true, partNumber: 1 })
  await rt.browseOwnChat('b1', { includeTools: true, partNumber: 2 })
  await rt.browseOwnChat('b2', { includeTools: true })
  const rows = (table, sessionId) => {
    const db = new DatabaseSync(join(home, 'chat-index.sqlite'), { readOnly: true })
    try {
      return db.prepare(`SELECT count(*) AS n FROM ${table} WHERE session = ?`).get(sessionId).n
    } finally { db.close() }
  }
  for (const sessionId of [sid, sidSameBot, sidOtherBot]) {
    assert.equal(existsSync(join(home, 'local-agent-tools', `${sessionId}.jsonl`)), true)
    assert.equal(rows('tool_outputs', sessionId), 1)
    assert.equal(rows('messages', sessionId), 1)
    assert.equal(rows('marks', sessionId), 1)
    assert.equal(rows('native_tool_marks', sessionId), 1)
  }

  ctx.emit('workspace/session-deleted', { sessionIds: [sid] })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(existsSync(join(home, 'local-agent-tools', `${sid}.jsonl`)), false, 'workspace deletion must remove the sidecar')
  for (const table of ['tool_outputs', 'messages', 'marks', 'native_tool_marks']) {
    assert.equal(rows(table, sid), 0, `workspace deletion must clear ${table}`)
  }
  for (const sessionId of [sidSameBot, sidOtherBot]) {
    assert.equal(existsSync(join(home, 'local-agent-tools', `${sessionId}.jsonl`)), true, 'other sessions must keep their sidecars')
    assert.equal(rows('tool_outputs', sessionId), 1)
    assert.equal(rows('messages', sessionId), 1)
    assert.equal(rows('marks', sessionId), 1)
    assert.equal(rows('native_tool_marks', sessionId), 1)
  }
})
