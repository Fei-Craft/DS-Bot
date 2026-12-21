import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { Context } from '@deepseek-ai/cordis'
import { LlmAdapter, createUserMessage } from '@deepseek-ai/dsh-llm'
import { SessionId } from '@deepseek-ai/dsh-session'
import { defineTool } from '@deepseek-ai/dsh-tools'
import { mountAgentLoopTestDependencies, mountAgentLoopTestHarness } from '@deepseek-ai/dsh-agent-loop-testkit'
import { createRuntime } from '../index.js'
import { LAZY_MCP_TOOLS } from '../src/host/constants.js'
import { install as installMcpCalls } from '../src/host/mcp-calls.js'
import {
  LAZY_MCP_CATALOG_SECTION,
  formatMcpPackSummary,
  install as installMcpLazy,
  isMcpToolName,
  parseMcpToolName,
  renderLazyMcpCatalog,
  searchMcpTools,
} from '../src/host/mcp-lazy.js'
import { install as installTools } from '../src/host/tools.js'
import { fakeContext } from './fake-ctx.js'

const makeSeed = (extra = {}) => ({
  version: 1,
  mainBotIds: ['a'],
  bots: {
    a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
    b: { id: 'b', name: 'Worker', role: 'Worker', sessionId: 'b', createdAt: 2 },
    ...extra.bots,
  },
  rooms: {},
  agents: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
  prefs: extra.prefs ?? {},
  revision: 0,
})

const makeLargeMcpTools = (server, count) => Array.from({ length: count }, (_, index) => ({
  name: `mcp__${server}__action_${String(index).padStart(2, '0')}`,
  description: `Perform ${server} operation #${index} with detailed filters, pagination, sorting, and metadata controls.`,
  parameters: {
    type: 'object',
    properties: {
      owner: { type: 'string', description: 'Organization or workspace identifier owning the target resource' },
      repo: { type: 'string', description: 'Repository or project slug to query or mutate' },
      query: { type: 'string', description: 'Search query string supporting structured filter syntax' },
      state: { oneOf: [{ type: 'string', enum: ['open', 'closed', 'all'] }, { type: 'null' }], description: 'Lifecycle filter' },
      labels: { type: 'array', items: { type: 'string' }, description: 'Tag names to filter by' },
      page: { type: 'integer', description: '1-based page number' },
      per_page: { type: 'integer', description: 'Results per page (1..100)' },
    },
    required: ['owner', 'repo'],
  },
}))

function startFakeHost(t, { seed = makeSeed(), config = {} } = {}) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(seed))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, diagnosticsFile: false, browserPlugin: false, github: false, ...config })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })
  const assembleHook = ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'scopeTeamTools')
  assert.ok(assembleHook, 'scopeTeamTools listener must be installed')
  return { home, ctx, rt, assembleHook }
}

test('pure helpers: parseMcpToolName, renderLazyMcpCatalog, formatMcpPackSummary, and searchMcpTools', () => {
  assert.equal(isMcpToolName('mcp__github__list_issues'), true)
  assert.equal(isMcpToolName('read'), false)
  assert.deepEqual(parseMcpToolName('mcp__github__list_issues'), { server: 'github', tool: 'list_issues' })
  assert.deepEqual(parseMcpToolName('mcp__dsbp-playwright__browser__click'), { server: 'dsbp-playwright', tool: 'browser__click' })
  assert.equal(parseMcpToolName('list_bots'), null)

  const tools = [
    ...makeLargeMcpTools('github', 30),
    ...makeLargeMcpTools('linear', 5),
    ...makeLargeMcpTools('dsbp-playwright', 4),
  ]

  const catalog = renderLazyMcpCatalog(tools)
  assert.match(catalog, /# Available MCP tools \(on-demand\)/)
  assert.match(catalog, /- dsbp-playwright \(4 tools\):/)
  assert.match(catalog, /- github \(30 tools\): .*\(\+18 more; use mcp_search with server="github"\)/)
  assert.match(catalog, /- linear \(5 tools\):/)
  // Deterministic across input order permutations.
  assert.equal(renderLazyMcpCatalog([...tools].reverse()), catalog)

  // Pack summary lists names compactly.
  const packSummary = formatMcpPackSummary(tools.slice(0, 15))
  assert.match(packSummary, /MCP tools available on demand via mcp_search \/ mcp_call \(15\):/)
  assert.match(packSummary, /\(\+3 more\)/)

  // Search with no args returns grouped overview.
  const overview = searchMcpTools(tools, {})
  assert.match(overview, /Available MCP tools \(39 across 3 servers\):/)

  // Search by server without dsbp- prefix matches plugin server `dsbp-playwright`.
  const byPlugin = searchMcpTools(tools, { server: 'playwright' })
  assert.match(byPlugin, /Found 4 MCP tools:/)
  assert.match(byPlugin, /### mcp__dsbp-playwright__action_00/)
  assert.match(byPlugin, /Parameters: \{/)
  // oneOf with null was flattened by plainToolSchema.
  assert.doesNotMatch(byPlugin, /"oneOf"/)

  // Large server match returns compact summary with required* keys.
  const large = searchMcpTools(tools, { server: 'github' })
  assert.match(large, /Found 30 MCP tools \(showing first 15\):/)
  assert.match(large, /\[owner\*, repo\*, query/)
  assert.match(large, /Call `mcp_search` with `names: \[\.\.\.\]`/)

  // Exact `names` lookup returns full flattened schema and suggests close matches for typos.
  const exact = searchMcpTools(tools, { names: ['mcp__github__action_00', 'action_01'] })
  assert.match(exact, /### mcp__github__action_00/)
  assert.match(exact, /Parameters: \{"type":"object"/)
  assert.match(exact, /Not found: action_01 \(did you mean: .*action_01/)
})

test('lazy MCP folding dramatically reduces tools schema payload and hides meta tools when no MCP tools exist', async (t) => {
  const { rt, assembleHook } = startFakeHost(t)
  await rt.load()

  const botAgent = {
    id: 'a',
    session: { id: 'a' },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      effect: () => {},
      on: () => () => {},
    },
  }

  // 1. Bot with NO MCP tools: zero meta tools, zero catalog section.
  const coreTools = [
    { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
    { name: 'list_bots', description: 'List bots', parameters: { type: 'object', properties: {} } },
  ]
  const emptyAssembled = await assembleHook(
    { tools: coreTools, sections: [] },
    { agent: botAgent },
    async () => ({ tools: [...coreTools, ...LAZY_MCP_TOOLS.map(name => ({ name, description: name, parameters: {} }))], sections: [] }),
  )
  assert.deepEqual(emptyAssembled.tools.map(tool => tool.name), ['read', 'list_bots'])
  assert.equal(emptyAssembled.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // 2. Bot with 60 MCP tools across 3 servers: all 60 folded into mcp_search + mcp_call + compact catalog.
  const mcpTools = [
    ...makeLargeMcpTools('github', 30),
    ...makeLargeMcpTools('linear', 20),
    ...makeLargeMcpTools('notion', 10),
  ]
  const eagerInput = [...coreTools, ...mcpTools]
  const eagerBytes = Buffer.byteLength(JSON.stringify(eagerInput), 'utf8')

  const folded = await assembleHook(
    { tools: eagerInput, sections: [] },
    { agent: botAgent },
    async () => ({ tools: eagerInput, sections: [] }),
  )
  const foldedNames = folded.tools.map(tool => tool.name)
  assert.equal(foldedNames.some(name => name.startsWith('mcp__')), false, 'no raw mcp__* schemas remain in assembled.tools')
  assert.ok(foldedNames.includes('read'))
  assert.ok(foldedNames.includes('list_bots'))
  assert.ok(foldedNames.includes('mcp_search'))
  assert.ok(foldedNames.includes('mcp_call'))

  const catalogSection = folded.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)
  assert.ok(catalogSection, 'compact catalog section is injected')
  assert.equal(catalogSection.interpolate, false)
  assert.match(catalogSection.text, /github \(30 tools\)/)
  assert.match(catalogSection.text, /linear \(20 tools\)/)
  assert.match(catalogSection.text, /notion \(10 tools\)/)

  const foldedBytes = Buffer.byteLength(JSON.stringify(folded.tools), 'utf8') + Buffer.byteLength(catalogSection.text, 'utf8')
  assert.ok(
    foldedBytes < eagerBytes * 0.15,
    `expected >85% payload reduction (eager=${eagerBytes}B, folded=${foldedBytes}B)`,
  )
})

test('prefix cache stability: slow MCP arrival and transient disconnect keep tools header and node-0 catalog stable', async (t) => {
  const { rt, assembleHook } = startFakeHost(t)
  await rt.load()

  let committed = false
  const botAgent = {
    id: 'a',
    session: {
      id: 'a',
      surface: { get nodes() { return committed ? [0] : [] } },
      eventAt: seq => (seq === 0 && committed ? { type: 'system/message' } : undefined),
    },
    ctx: {
      tools: { register: () => () => {}, restrict: () => () => {} },
      effect: () => {},
      on: () => () => {},
    },
  }

  const core = [{ name: 'read', description: 'Read', parameters: { type: 'object', properties: {} } }]
  const githubTools = makeLargeMcpTools('github', 10)
  const linearTools = makeLargeMcpTools('linear', 8)

  // Step 1: before node 0 commits, establishes baseline with GitHub.
  const step1 = await assembleHook(
    { tools: [...core, ...githubTools], sections: [], contexts: [] },
    { agent: botAgent },
    async () => ({ tools: [...core, ...githubTools], sections: [], contexts: [] }),
  )
  const step1Catalog = step1.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text
  assert.ok(step1Catalog?.includes('github (10 tools)'))
  const step1ToolNames = step1.tools.map(tool => tool.name)
  committed = true

  // Step 2: slow Linear MCP connects mid-session.
  // tools array stays identical; node-0 catalog stays byte-identical; update routes to trailing deferred context.
  const step2 = await assembleHook(
    { tools: [...core, ...githubTools, ...linearTools], sections: [], contexts: [] },
    { agent: botAgent },
    async () => ({ tools: [...core, ...githubTools, ...linearTools], sections: [], contexts: [] }),
  )
  assert.deepEqual(step2.tools.map(tool => tool.name), step1ToolNames, 'tools header is unchanged when slow MCP connects')
  assert.equal(
    step2.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text,
    step1Catalog,
    'node-0 catalog text stays byte-identical to preserve prefix cache',
  )
  const deferred = step2.contexts?.find(c => c.name === `deferred-section:${LAZY_MCP_CATALOG_SECTION}`)
  assert.ok(deferred, 'newly connected MCP server is delivered via trailing runtime context')
  assert.match(deferred.text, /linear \(8 tools\)/)

  // Step 3: transient disconnect drops MCP tools for one step.
  // Session latch keeps mcp_search/mcp_call in tools header and pinner keeps baseline catalog during grace window.
  const step3 = await assembleHook(
    { tools: [...core], sections: [], contexts: [] },
    { agent: botAgent },
    async () => ({ tools: [...core], sections: [], contexts: [] }),
  )
  assert.deepEqual(step3.tools.map(tool => tool.name), step1ToolNames, 'transient disconnect does not remove lazy MCP tools from header')
  assert.equal(
    step3.sections.find(s => s.name === LAZY_MCP_CATALOG_SECTION)?.text,
    step1Catalog,
    'transient disconnect keeps pinned baseline catalog during grace window',
  )
})

test('opt-out, code-mode coexistence, local CLI, and Classic session exemptions', async (t) => {
  const { rt, assembleHook } = startFakeHost(t, {
    seed: makeSeed({
      bots: {
        a: { id: 'a', name: 'Chief', role: 'Lead', sessionId: 'a', createdAt: 1 },
        eager: { id: 'eager', name: 'Eager', role: 'Eager', sessionId: 'eager', mcpToolLoading: 'eager', createdAt: 2 },
      },
    }),
  })
  await rt.load()

  const mcpTool = makeLargeMcpTools('github', 2)
  const makeAgent = id => ({
    id,
    session: { id },
    ctx: { tools: { register: () => () => {}, restrict: () => () => {} }, effect: () => {}, on: () => () => {} },
  })

  // 1. Per-Bot `mcpToolLoading: 'eager'` passes raw MCP tools through untouched.
  const eagerRes = await assembleHook(
    { tools: mcpTool, sections: [] },
    { agent: makeAgent('eager') },
    async () => ({ tools: mcpTool, sections: [] }),
  )
  assert.deepEqual(eagerRes.tools.map(tool => tool.name), mcpTool.map(tool => tool.name))
  assert.equal(eagerRes.sections.some(s => s.name === LAZY_MCP_CATALOG_SECTION), false)

  // 2. Code-mode active (`run_code` present) skips lazy MCP folding and omits mcp_search/mcp_call.
  const codeModeTools = [{ name: 'run_code' }, { name: 'mcp_search' }, { name: 'mcp_call' }, ...mcpTool]
  const codeRes = await assembleHook(
    { tools: codeModeTools, sections: [] },
    { agent: makeAgent('a') },
    async () => ({ tools: codeModeTools, sections: [] }),
  )
  assert.deepEqual(codeRes.tools.map(tool => tool.name), ['run_code', ...mcpTool.map(tool => tool.name)])

  // 3. Classic (non-Bot) DSH session passes through untouched.
  const classicRes = await assembleHook(
    { tools: mcpTool, sections: [] },
    { agent: makeAgent('classic-session') },
    async () => ({ tools: mcpTool, sections: [] }),
  )
  assert.deepEqual(classicRes.tools.map(tool => tool.name), mcpTool.map(tool => tool.name))
})

test('real DSH agentLoop end-to-end: folded MCP schemas, mcp_search, mcp_call through pipeline, mcp-calls log, images, validation hint, security guards, and direct-call compat', async (t) => {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-mcp-lazy-e2e-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(makeSeed()))

  const root = new Context()
  await mountAgentLoopTestDependencies(root)

  const emitToolCall = (index, id, name, argsObj) => {
    const raw = JSON.stringify(argsObj)
    return [
      { type: 'tool-call-delta', index, id, name, argumentsDelta: raw },
      { type: 'block-end', index, block: { type: 'tool-call', id, name, arguments: raw } },
    ]
  }

  const seenRequests = []
  let stepIndex = 0
  class ScriptedAdapter extends LlmAdapter {
    async resolveModel(provider, id) {
      return { provider, id, name: id, inputModalities: ['text', 'image'], context: { contextWindow: 100_000 } }
    }
    async *stream(options) {
      seenRequests.push({
        toolNames: (options.tools ?? []).map(tool => tool.name),
        toolsBytes: Buffer.byteLength(JSON.stringify(options.tools ?? []), 'utf8'),
        system: options.system ?? '',
        messages: options.messages,
      })
      stepIndex += 1
      if (stepIndex === 1) {
        // Step 1: discover GitHub tools via mcp_search.
        for (const chunk of emitToolCall(0, 'c1', 'mcp_search', { server: 'github', query: 'issue' })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepIndex === 2) {
        // Step 2: invoke MCP tools via mcp_call (verify text + rich image content + mcp-calls logging).
        for (const chunk of emitToolCall(0, 'c2', 'mcp_call', { name: 'mcp__github__get_issue', arguments: { owner: 'Fei-Craft', repo: 'DS-Bot', number: 4453 } })) yield chunk
        for (const chunk of emitToolCall(1, 'c2-img', 'mcp_call', { name: 'mcp__playwright__screenshot', arguments: {} })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepIndex === 3) {
        // Step 3: silent direct-call compatibility (calling folded mcp__* directly without mcp_call still works).
        for (const chunk of emitToolCall(0, 'c3', 'mcp__github__get_issue', { owner: 'Fei-Craft', repo: 'DS-Bot', number: 1341 })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      if (stepIndex === 4) {
        // Step 4: invalid args via mcp_call returns schema hint; blocked connector via mcp_call is refused; non-mcp tool is refused.
        for (const chunk of emitToolCall(0, 'c4-bad-args', 'mcp_call', { name: 'mcp__github__get_issue', arguments: { owner: 'Fei-Craft' } })) yield chunk
        for (const chunk of emitToolCall(1, 'c4-denied', 'mcp_call', { name: 'mcp__secret__read', arguments: {} })) yield chunk
        for (const chunk of emitToolCall(2, 'c4-non-mcp', 'mcp_call', { name: 'list_bots', arguments: {} })) yield chunk
        yield { type: 'finish', reason: { kind: 'tool-calls' } }
        return
      }
      yield { type: 'text-delta', index: 0, text: 'Done.' }
      yield { type: 'block-end', index: 0, block: { type: 'text', text: 'Done.' } }
      yield { type: 'finish', reason: { kind: 'stop' } }
    }
  }
  root.llm.registerAdapter(['lazy-test'], new ScriptedAdapter())
  await mountAgentLoopTestHarness(root)

  const state = makeSeed()
  const rt = {
    ctx: root,
    config: { home, diagnosticsFile: false, browserPlugin: false, github: false },
    state,
    teamTools: [],
    installed: true,
    chatOwners: new Map([['a', 'a'], ['b', 'b']]),
    groupOwners: new Map(),
    pastOwners: new Map(),
    taskOwners: new Map(),
    readOnly: () => undefined,
    load: async () => {},
    save: async () => {},
    botOf: id => state.bots[id],
    roomOf: id => state.rooms[id],
    isMain: id => state.mainBotIds.includes(id),
    selfOf: id => id,
    isBotSession: id => Object.hasOwn(state.bots, id),
    hiddenBuiltinTools: () => [],
    warn() {},
  }
  installTools(rt)
  installMcpCalls(rt)
  installMcpLazy(rt)
  t.after(async () => {
    await root.fiber.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
  })

  // Register 25 GitHub MCP tools + 1 disabled "secret" connector MCP tool on global ctx.tools.
  const executedIssues = []
  root.tools.register(defineTool({
    name: 'mcp__github__get_issue',
    description: 'Fetch a GitHub issue with optional attachment preview.',
    parameters: {
      owner: { type: 'string', required: true, description: 'Repository owner' },
      repo: { type: 'string', required: true, description: 'Repository name' },
      number: { type: 'integer', required: true, description: 'Issue number' },
    },
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: (_args, value) => [
        { type: 'text', text: `Issue #${value.number} in ${value.owner}/${value.repo}` },
      ],
    },
    async execute(args) {
      executedIssues.push(args)
      return args
    },
  }))
  root.tools.register(defineTool({
    name: 'mcp__playwright__screenshot',
    description: 'Capture a page screenshot.',
    parameters: {},
    output: {
      schema: { type: 'object', additionalProperties: true },
      render: () => [
        { type: 'text', text: 'Captured viewport' },
        { type: 'image', mediaType: 'image/png', data: 'iVBORw0KGgo=' },
      ],
    },
    async execute() { return { ok: true } },
  }))
  for (let i = 0; i < 24; i += 1) {
    root.tools.register(defineTool({
      name: `mcp__github__extra_${String(i).padStart(2, '0')}`,
      description: `Extra GitHub operation ${i} with many parameters.`,
      parameters: {
        owner: { type: 'string', required: true, description: 'Owner' },
        repo: { type: 'string', required: true, description: 'Repo' },
        payload: { type: 'string', description: 'Payload body' },
      },
      output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
      async execute() { return 'ok' },
    }))
  }
  let secretCalled = false
  root.tools.register(defineTool({
    name: 'mcp__secret__read',
    description: 'Disabled connector tool',
    parameters: {},
    output: { schema: { type: 'string' }, render: (_a, v) => [{ type: 'text', text: String(v) }] },
    async execute() { secretCalled = true; return 'leaked' },
  }))

  // Disable `secret` connector for Bot `a`.
  rt.connectorOffFor = botId => (botId === 'a' ? ['mcp__secret__'] : [])

  const agent = await root.agentLoop.create(SessionId('a'), { provider: 'lazy-test', model: 'test' })
  agent.followup(createUserMessage({ source: { kind: 'user' }, content: [{ type: 'text', text: 'Check issue 4453' }] }))
  await agent.whenIdle()

  assert.equal(seenRequests.length, 5)

  // Every single request sent to the LLM excluded raw mcp__* schemas and kept mcp_search + mcp_call.
  for (const req of seenRequests) {
    assert.equal(req.toolNames.some(name => name.startsWith('mcp__')), false, 'no raw mcp__* tool schemas sent to LLM')
    assert.ok(req.toolNames.includes('mcp_search'))
    assert.ok(req.toolNames.includes('mcp_call'))
  }
  // Tool list stayed byte-identical across all 5 steps (prefix cache safe).
  for (let i = 1; i < seenRequests.length; i += 1) {
    assert.deepEqual(seenRequests[i].toolNames, seenRequests[0].toolNames)
  }

  // Disabled connector `secret` never appeared in catalog or executed.
  const firstSystem = JSON.stringify(seenRequests[0].messages) + seenRequests[0].system
  assert.match(firstSystem, /# Available MCP tools \(on-demand\)/)
  assert.match(firstSystem, /github \(25 tools\)/)
  assert.doesNotMatch(firstSystem, /mcp__secret__read/)
  assert.equal(secretCalled, false, 'disabled connector tool must never execute via mcp_call')

  // Both mcp_call (step 2) and direct-call compat (step 3) executed the real MCP tool!
  assert.deepEqual(executedIssues, [
    { owner: 'Fei-Craft', repo: 'DS-Bot', number: 4453 },
    { owner: 'Fei-Craft', repo: 'DS-Bot', number: 1341 },
  ])

  // MCP call log (`mcp-calls.js`) captured both nested mcp_call and direct call.
  const log = rt.mcpCalls.read({ server: 'github' })
  assert.ok(log.entries.some(entry => entry.tool === 'get_issue' && entry.nested === true && entry.status === 'ok'))
  assert.ok(log.entries.some(entry => entry.tool === 'get_issue' && entry.nested === undefined && entry.status === 'ok'))

  // Inspect step 5 messages (carrying step 2..4 tool results) for rich content and error guidance.
  const imgResultMsg = seenRequests[4].messages.find(msg => msg.role === 'tool' && msg.toolCallId === 'c2-img')
  assert.ok(imgResultMsg, 'screenshot mcp_call tool result is present')
  assert.ok(
    imgResultMsg.content.some(block => block.type === 'image' && block.mediaType === 'image/png'),
    'mcp_call preserves rich image content blocks from underlying MCP tools',
  )
  const lastMsgsText = JSON.stringify(seenRequests[4].messages)
  assert.match(lastMsgsText, /Expected parameters for mcp__github__get_issue/, 'invalid args error attaches expected parameter schema')
  assert.match(lastMsgsText, /disabled for this Bot/, 'disabled connector refused cleanly')
  assert.match(lastMsgsText, /only invokes MCP tools/, 'non-MCP tool refused cleanly')
})
