import assert from 'node:assert/strict'
import { test } from 'node:test'
import { install as installTimeContext } from '../src/host/time-context.js'
import {
  DEFERRED_CATALOG_SECTION,
  MCP_INVOKE_NAME,
  TOOL_SEARCH_NAME,
  buildDeferredCatalog,
  coerceArgumentsForSchema,
  formatCatalogDeltaNotice,
  install as installToolSearch,
  searchDeferredTools,
  shouldDeferMcpTools,
} from '../src/host/tool-search.js'
import { fakeContext } from './fake-ctx.js'

const makeMcpTool = (server, tool, { description = `${tool} on ${server}`, properties = {}, required = [] } = {}) => ({
  name: `mcp__${server}__${tool}`,
  description,
  parameters: {
    type: 'object',
    properties,
    ...(required.length > 0 ? { required } : {}),
  },
})

const coreTools = [
  { name: 'read', description: 'Read file', parameters: { type: 'object', properties: { path: { type: 'string' } } } },
  { name: 'bash', description: 'Run shell', parameters: { type: 'object', properties: { cmd: { type: 'string' } } } },
  { name: TOOL_SEARCH_NAME, description: 'Search deferred tools', parameters: { type: 'object', properties: {} } },
  { name: MCP_INVOKE_NAME, description: 'Invoke deferred tool', parameters: { type: 'object', properties: {} } },
]

test('shouldDeferMcpTools triggers past tool count cap or window-relative token budget', () => {
  const small = Array.from({ length: 10 }, (_, i) => makeMcpTool('gh', `tool_${i}`))
  assert.equal(shouldDeferMcpTools(small, { windowTokens: 200_000 }), false)

  const overCount = Array.from({ length: 65 }, (_, i) => makeMcpTool('gh', `tool_${i}`))
  assert.equal(shouldDeferMcpTools(overCount, { windowTokens: 1_000_000 }), true)

  const heavy = Array.from({ length: 12 }, (_, i) => makeMcpTool('big', `heavy_${i}`, {
    description: 'Detailed description '.repeat(250),
  }))
  assert.equal(shouldDeferMcpTools(heavy, { windowTokens: 128_000 }), true)
  assert.equal(shouldDeferMcpTools(heavy, { windowTokens: 128_000, config: false }), false)
})

test('buildDeferredCatalog groups by server and collapses large servers cleanly under budget without partial lists', () => {
  const tools = [
    ...Array.from({ length: 3 }, (_, i) => makeMcpTool('alpha', `op_${i}`)),
    ...Array.from({ length: 60 }, (_, i) => makeMcpTool('giant', `very_long_endpoint_name_${String(i).padStart(2, '0')}`)),
  ]
  const catalog = buildDeferredCatalog(tools, { tokenBudget: 160 })
  assert.match(catalog, /# Deferred MCP tools/)
  assert.match(catalog, /- alpha \(3\): op_0, op_1, op_2/)
  assert.match(catalog, /- giant: 60 tools \(use tool_search with server="giant"\)/)
  assert.doesNotMatch(catalog, /very_long_endpoint_name_00/)
})

test('searchDeferredTools ranks exact hits, camelCase/snake_case, server filters, pagination, and CJK queries', () => {
  const tools = [
    makeMcpTool('github', 'listPullRequests', {
      description: 'List open pull requests for a repository',
      properties: { owner: { type: 'string', description: 'Repository owner' }, state: { type: 'string' } },
    }),
    makeMcpTool('github', 'create_issue', {
      description: 'Create a new issue on GitHub',
      properties: { title: { type: 'string' } },
    }),
    makeMcpTool('feishu', 'send_message', {
      description: '发送飞书消息到群聊或个人',
      properties: { receive_id: { type: 'string', description: '接收者 ID' } },
    }),
    makeMcpTool('slack', 'post_message', {
      description: 'Post a message to a Slack channel',
      properties: { channel: { type: 'string' } },
    }),
  ]

  const exact = searchDeferredTools(tools, { query: 'mcp__github__create_issue' })
  assert.equal(exact.total, 1)
  assert.equal(exact.matches[0].name, 'mcp__github__create_issue')

  const camel = searchDeferredTools(tools, { query: 'pull request repository' })
  assert.equal(camel.matches[0].name, 'mcp__github__listPullRequests')

  const cjk = searchDeferredTools(tools, { query: '飞书消息' })
  assert.equal(cjk.matches[0].name, 'mcp__feishu__send_message')

  const byServer = searchDeferredTools(tools, { server: 'github', limit: 1, offset: 1 })
  assert.equal(byServer.total, 2)
  assert.equal(byServer.matches.length, 1)
  assert.equal(byServer.matches[0].name, 'mcp__github__listPullRequests')
})

test('coerceArgumentsForSchema performs lossless round-trip repair and refuses unsafe precision loss', () => {
  const schema = {
    type: 'object',
    $defs: {
      tagList: { type: 'array', items: { type: 'string' } },
    },
    properties: {
      page: { type: 'integer' },
      ratio: { type: 'number' },
      dryRun: { type: 'boolean' },
      tags: { $ref: '#/$defs/tagList' },
      ids: { type: 'array', items: { type: 'integer' } },
      nested: { type: 'object', properties: { enabled: { type: 'boolean' } } },
      snowflake: { type: 'integer' },
      maybeNull: { anyOf: [{ type: 'integer' }, { type: 'null' }] },
    },
  }

  const repaired = coerceArgumentsForSchema({
    page: '3',
    ratio: '0.75',
    dryRun: 'true',
    tags: { items: ['alpha', 'beta'] },
    ids: '["1", "2"]',
    nested: '{"enabled":"false"}',
    snowflake: '12345678901234567890',
    maybeNull: 'null',
  }, schema)

  assert.equal(repaired.page, 3)
  assert.equal(repaired.ratio, 0.75)
  assert.equal(repaired.dryRun, true)
  assert.deepEqual(repaired.tags, ['alpha', 'beta'])
  assert.deepEqual(repaired.ids, [1, 2])
  assert.deepEqual(repaired.nested, { enabled: false })
  // Unsafe >53-bit integer string stays untouched rather than losing precision.
  assert.equal(repaired.snowflake, '12345678901234567890')
  assert.equal(repaired.maybeNull, null)
})

test('tool-search freezes prefix across compaction window, emits trailing notices, invokes through coercion, and resets on compaction', async () => {
  const ctx = fakeContext()
  let epoch = 0
  let activeCodeMode = 'off'
  const executed = []
  const executables = new Map()
  const streamCalls = []

  ctx.tools = {
    executable: name => executables.get(name),
  }
  ctx.llm = {
    stream: options => {
      streamCalls.push(options)
      return 'rewritten'
    },
  }

  const rt = {
    ctx,
    config: { toolSearch: { maxInlineTools: 3, maxInlineTokens: 27_500 } },
    teamTools: [],
    isBotSession: id => id === 'bot-a' || id === 'bot-small',
    codeModeFor: () => activeCodeMode,
    contextRuntime: {
      epochOf: () => epoch,
      isLocal: () => false,
      resolveWindow: async () => ({ window: 200_000 }),
    },
  }

  installToolSearch(rt)

  const assemble = ctx.listeners.get('system-prompt/assemble').find(fn => fn.name === 'deferMcpTools')
  const stream = ctx.listeners.get('llm/stream').find(fn => fn.name === 'filterDeferredMcpTools')
  const onEvent = ctx.listeners.get('session/event').find(fn => fn.name === 'resetToolSearchOnCompaction')
  assert.ok(assemble && stream && onEvent && typeof rt.consumeToolSearchNotice === 'function')

  const toolSearch = rt.teamTools.find(t => t.name === TOOL_SEARCH_NAME)
  const mcpInvoke = rt.teamTools.find(t => t.name === MCP_INVOKE_NAME)
  assert.ok(toolSearch && mcpInvoke)

  // 1. Small MCP pool (<= 3): stays inline, discovery tools stay hidden.
  const smallMcp = [makeMcpTool('gh', 'get_pr')]
  const smallAssembled = await assemble({}, { agent: { id: 'bot-small', session: { id: 'bot-small' } } }, async () => ({
    tools: [...coreTools, ...smallMcp],
    sections: [{ name: 'feature-packs', text: '# Feature packs' }, { name: 'bot-memory', text: '# Memory' }],
  }))
  assert.deepEqual(smallAssembled.tools.map(t => t.name), ['read', 'bash', 'mcp__gh__get_pr'])
  assert.equal(smallAssembled.sections.some(s => s.name === DEFERRED_CATALOG_SECTION), false)
  assert.equal(rt.isToolSearchActive('bot-small'), false)

  // 2. Large MCP pool (> 3): auto-deferred, catalog inserted between feature-packs and bot-memory.
  const initialMcp = [
    makeMcpTool('gh', 'get_pr', { properties: { pr: { type: 'integer' } } }),
    makeMcpTool('gh', 'list_prs'),
    makeMcpTool('jira', 'get_issue'),
    makeMcpTool('jira', 'create_issue'),
  ]
  executables.set('mcp__gh__get_pr', {
    execute: async (args) => {
      executed.push({ name: 'mcp__gh__get_pr', args })
      return `PR #${args.pr}`
    },
  })

  const agentA = { id: 'bot-a', session: { id: 'bot-a' } }
  const turn1 = await assemble({}, { agent: agentA }, async () => ({
    tools: [...coreTools, ...initialMcp],
    sections: [{ name: 'feature-packs', text: '# Feature packs' }, { name: 'bot-memory', text: '# Memory' }],
  }))
  assert.equal(rt.isToolSearchActive('bot-a'), true)
  assert.deepEqual(turn1.tools.map(t => t.name), ['read', 'bash', TOOL_SEARCH_NAME, MCP_INVOKE_NAME])
  assert.deepEqual(turn1.sections.map(s => s.name), ['feature-packs', DEFERRED_CATALOG_SECTION, 'bot-memory'])
  const frozenCatalog = turn1.sections.find(s => s.name === DEFERRED_CATALOG_SECTION).text
  assert.match(frozenCatalog, /- gh \(2\): get_pr, list_prs/)
  assert.match(frozenCatalog, /- jira \(2\): create_issue, get_issue/)

  // llm/stream backstop strips deferred MCP tools while keeping discovery tools.
  stream({ sessionId: 'bot-a', tools: [...coreTools, ...initialMcp] }, () => 'next')
  assert.deepEqual(streamCalls.at(-1).tools.map(t => t.name), ['read', 'bash', TOOL_SEARCH_NAME, MCP_INVOKE_NAME])

  // Search + invoke with stringified integer coercion.
  const found = await toolSearch.execute({ query: 'get_pr' }, { agent: agentA })
  assert.match(found, /## mcp__gh__get_pr/)
  const invoked = await mcpInvoke.execute({ name: 'mcp__gh__get_pr', arguments: { pr: '42' } }, { agent: agentA, callId: 'c1' })
  assert.deepEqual(invoked.blocks, [{ type: 'text', text: 'PR #42' }])
  assert.deepEqual(executed, [{ name: 'mcp__gh__get_pr', args: { pr: 42 } }])

  // Non-MCP tool invocation is rejected.
  await assert.rejects(mcpInvoke.execute({ name: 'bash', arguments: { cmd: 'ls' } }, { agent: agentA }), /not an MCP tool/)

  // 3. Mid-window MCP server change: catalog stays byte-identical; delta arrives via consumeToolSearchNotice.
  const changedMcp = [
    ...initialMcp.slice(0, 3),
    makeMcpTool('notion', 'search_pages', { description: 'Search Notion docs' }),
  ]
  const turn2 = await assemble({}, { agent: agentA }, async () => ({
    tools: [...coreTools, ...changedMcp],
    sections: [{ name: 'feature-packs', text: '# Feature packs' }, { name: 'bot-memory', text: '# Memory' }],
  }))
  assert.equal(turn2.sections.find(s => s.name === DEFERRED_CATALOG_SECTION).text, frozenCatalog, 'catalog must stay byte-identical mid-window')

  const noticeText = rt.consumeToolSearchNotice('bot-a')
  assert.match(noticeText, /Added.*mcp__notion__search_pages/)
  assert.match(noticeText, /Removed.*mcp__jira__create_issue/)

  // Removed tool returns explicit unavailable error; new tool is searchable immediately.
  await assert.rejects(mcpInvoke.execute({ name: 'mcp__jira__create_issue', arguments: {} }, { agent: agentA }), /not currently available/)
  const foundNew = await toolSearch.execute({ query: 'notion' }, { agent: agentA })
  assert.match(foundNew, /mcp__notion__search_pages/)

  // Second check without further changes returns undefined.
  assert.equal(rt.consumeToolSearchNotice('bot-a'), undefined)

  // 4. Compaction / epoch advance unfreezes and rebuilds catalog with the latest tools.
  epoch = 1
  onEvent({ id: 'bot-a' }, { type: 'compaction/summary' })
  const turn3 = await assemble({}, { agent: agentA }, async () => ({
    tools: [...coreTools, ...changedMcp],
    sections: [{ name: 'feature-packs', text: '# Feature packs' }, { name: 'bot-memory', text: '# Memory' }],
  }))
  const refreshedCatalog = turn3.sections.find(s => s.name === DEFERRED_CATALOG_SECTION).text
  assert.match(refreshedCatalog, /- notion \(1\): search_pages/)
  assert.doesNotMatch(refreshedCatalog, /create_issue/)

  // 5. Active codeMode bypasses deferral and strips discovery tools cleanly.
  activeCodeMode = 'hybrid'
  const codeModeTurn = await assemble({}, { agent: agentA }, async () => ({
    tools: [...coreTools, ...changedMcp],
    sections: [{ name: 'feature-packs', text: '# Feature packs' }],
  }))
  assert.equal(codeModeTurn.tools.some(t => t.name === TOOL_SEARCH_NAME || t.name === MCP_INVOKE_NAME), false)
  assert.equal(codeModeTurn.sections.some(s => s.name === DEFERRED_CATALOG_SECTION), false)
})

test('formatCatalogDeltaNotice returns null when unchanged', () => {
  const prev = new Set(['mcp__a__x'])
  assert.equal(formatCatalogDeltaNotice(prev, [makeMcpTool('a', 'x')]), null)
})

test('time-context pre-step appends trailing feature-pack and tool-search delta notices once', async () => {
  const ctx = fakeContext()
  let packDelta = '[Feature packs updated]\n- Added: alpha'
  let toolDelta = '[MCP tool availability updated]\n- Added: mcp__notion__search'
  const rt = {
    ctx,
    config: { timeRefreshIntervalMs: 600_000 },
    load: async () => {},
    isBotSession: id => id === 'bot-a',
    eventsBackwards: async function* () {},
    consumeFeaturePackDelta: (id) => {
      if (id !== 'bot-a' || !packDelta) return undefined
      const out = packDelta
      packDelta = undefined
      return out
    },
    consumeToolSearchNotice: (id) => {
      if (id !== 'bot-a' || !toolDelta) return undefined
      const out = toolDelta
      toolDelta = undefined
      return out
    },
  }
  installTimeContext(rt)
  const preStep = ctx.listeners.get('agent/pre-step')[0]
  assert.ok(preStep)

  const signal = new AbortController().signal
  const existing = { role: 'user', content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } }
  const first = await preStep(
    { agent: { id: 'bot-a', session: {} }, signal },
    async () => ({ kind: 'continue', messages: [existing] }),
  )
  assert.equal(first.messages[0], existing, 'trailing notices must append strictly after existing prefix messages')
  const texts = first.messages.slice(1).map(m => m.content[0].text)
  assert.ok(texts.some(t => t.includes('[Feature packs updated]')))
  assert.ok(texts.some(t => t.includes('[MCP tool availability updated]')))

  const second = await preStep(
    { agent: { id: 'bot-a', session: {} }, signal },
    async () => ({ kind: 'continue', messages: [existing] }),
  )
  assert.equal(second.messages.length, 1, 'consumed notices must not repeat on the next step')
})
