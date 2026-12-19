// #3893: a GLM Coding Plan route (zai / zai-coding-cn) serves its models under
// `/api/coding/paas/v4`, but the key is not entitled to the standard
// `/api/paas/v4/web_search` API. Planning it anyway spends the search budget on a
// 429, then the coding endpoints answer 404, and the search degrades to the keyless
// Bing scrape — while the plan's own same-origin Remote MCP search
// (`/api/mcp/web_search_prime/mcp`) is never tried.
//
// The assertions describe what a user sees: which endpoints the search actually
// calls, and whether the answer comes back from the plan's search or from a scrape.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createAutoSearchProvider, planNative, resolveConfig } from '../web-search.js'

const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const SSE = (frames) => new Response(frames, { status: 200, headers: { 'content-type': 'text/event-stream' } })
const jsonRpc = (id, result) => JSON.stringify({ jsonrpc: '2.0', id, result })

// The plan's search answers as a Remote MCP tool: `initialize` first, then a
// `tools/call` of `web_search_prime`. A server may also skip the handshake.
function mcpAnswer(body, { sse = false } = {}) {
  let request
  try { request = JSON.parse(body) } catch { request = undefined }
  if (request === undefined) return sse ? SSE('') : new Response('', { status: 400 })
  if (request.id === undefined) return new Response(null, { status: 202 })
  const id = request.id
  if (request.method === 'initialize') {
    const result = { protocolVersion: '2025-06-18', capabilities: { tools: {} }, serverInfo: { name: 'web_search_prime', version: '1.0.0' } }
    return sse ? SSE(`event: message\ndata: ${jsonRpc(id, result)}\n\n`) : json({ jsonrpc: '2.0', id, result })
  }
  if (request.method === 'tools/call') {
    const rows = [
      { title: 'GLM Coding Plan search result', link: 'https://bigmodel.example/plan-search', content: 'the plan search answered', publish_date: '2026-12-01' },
    ]
    const result = { content: [{ type: 'text', text: JSON.stringify(rows) }], isError: false }
    return sse ? SSE(`event: message\ndata: ${jsonRpc(id, result)}\n\n`) : json({ jsonrpc: '2.0', id, result })
  }
  const result = { content: [{ type: 'text', text: '[]' }] }
  return sse ? SSE(`event: message\ndata: ${jsonRpc(id, result)}\n\n`) : json({ jsonrpc: '2.0', id, result })
}

const BING_SCRAPE = {
  url: 'https://www.bing.com/search?q=glm',
  statusCode: 200,
  truncated: false,
  body: {
    kind: 'html',
    content: '<ol id="b_results"><li class="b_algo"><h2><a href="https://scrape.example/only">Scraped, unverified</a></h2></li></ol>',
  },
}

/**
 * A provider over the plan's real endpoints: the standard search API is not entitled to
 * this key (429), the coding endpoints do not serve search (404), and the plan's Remote
 * MCP search answers. The keyless scrape is standing by, and must never be reached.
 */
function harness({ route, keyEnv, key, mcpUrl, sse = false }) {
  const calls = { fetch: [], webFetch: [], keys: [] }
  const provider = createAutoSearchProvider({
    route: () => route,
    resolveKey: async ref => { calls.keys.push(ref); return ref === keyEnv ? key : undefined },
    resolveAccountToken: async () => undefined,
    fetch: async (url, init) => {
      calls.fetch.push({ url, init })
      const parsed = new URL(url)
      if (parsed.pathname === '/api/paas/v4/web_search') {
        return json({ error: { code: '1113', message: '余额不足或无可用资源包,请充值。' } }, 429)
      }
      if (parsed.pathname === '/api/coding/paas/v4/responses' || parsed.pathname === '/api/coding/paas/v4/v1/messages') {
        return json({ error: { message: 'not found' } }, 404)
      }
      if (`${parsed.origin}${parsed.pathname}` === mcpUrl) return mcpAnswer(init?.body, { sse })
      return json({ error: { message: `unexpected ${parsed.pathname}` } }, 500)
    },
    webFetch: async request => { calls.webFetch.push(request.url); return BING_SCRAPE },
  })
  return { provider, calls }
}

const CN_CODING = {
  provider: 'zai-coding-cn',
  model: 'glm-4.6',
  api: 'openai-completions',
  baseURL: 'https://open.bigmodel.cn/api/coding/paas/v4',
  apiKeyEnv: 'ZAI_CODING_CN_API_KEY',
}
const INTL_CODING = {
  provider: 'zai',
  model: 'glm-4.6',
  api: 'openai-completions',
  baseURL: 'https://api.z.ai/api/coding/paas/v4',
  apiKeyEnv: 'ZAI_API_KEY',
}

const planned = route => planNative(route).candidates.map(candidate => candidate.url)

test('#3893 a Coding Plan route plans the plan search, never the standard one', () => {
  for (const [route, origin] of [
    [CN_CODING, 'https://open.bigmodel.cn'],
    [INTL_CODING, 'https://api.z.ai'],
  ]) {
    const urls = planned(route)
    assert.doesNotMatch(urls.join(' '), /\/api\/paas\/v4\/web_search/,
      `${route.provider} must not plan the standard search API its plan key cannot use`)
    assert.ok(urls.includes(`${origin}/api/mcp/web_search_prime/mcp`),
      `${route.provider} must plan the plan's own Remote MCP search: ${urls.join(', ')}`)
  }

  // The standard, non-plan routes keep the declared search API and never the MCP search.
  for (const [baseURL, origin] of [
    ['https://open.bigmodel.cn/api/paas/v4', 'https://open.bigmodel.cn'],
    ['https://api.z.ai/api/paas/v4', 'https://api.z.ai'],
  ]) {
    const urls = planned({ provider: 'zhipu-standard', model: 'glm-4.6', api: 'openai-completions', baseURL })
    assert.ok(urls.includes(`${origin}/api/paas/v4/web_search`), `${baseURL} keeps its standard search API`)
    assert.ok(!urls.includes(`${origin}/api/mcp/web_search_prime/mcp`), `${baseURL} has no plan search`)
  }
})

test('#3893 the CN plan searches through its Remote MCP endpoint (JSON answers)', async () => {
  const mcpUrl = 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp'
  const { provider, calls } = harness({ route: CN_CODING, keyEnv: 'ZAI_CODING_CN_API_KEY', key: 'coding-plan-key', mcpUrl })

  const result = await provider.search({ query: 'glm coding plan', maxResults: 5 })
  const called = calls.fetch.map(call => call.url)

  assert.ok(!called.some(url => url.includes('/api/paas/v4/web_search')),
    `the search must not spend a call on the standard API: ${called.join(', ')}`)
  const mcp = calls.fetch.filter(call => call.url === mcpUrl)
  assert.ok(mcp.length > 0, `the plan's MCP search must be called: ${called.join(', ')}`)
  assert.match(mcp[0].init.headers.authorization ?? mcp[0].init.headers.Authorization ?? '', /^Bearer coding-plan-key$/,
    'the plan search is authenticated with the route key')

  assert.equal(calls.webFetch.length, 0, 'the keyless scrape must not run once the plan answered')
  assert.deepEqual(result.sources.map(source => source.url ?? source.link), ['https://bigmodel.example/plan-search'])
})

test('#3893 the international plan searches through its Remote MCP endpoint (SSE answers)', async () => {
  const mcpUrl = 'https://api.z.ai/api/mcp/web_search_prime/mcp'
  const { provider, calls } = harness({ route: INTL_CODING, keyEnv: 'ZAI_API_KEY', key: 'intl-plan-key', mcpUrl, sse: true })

  const result = await provider.search({ query: 'glm coding plan', maxResults: 5 })
  const called = calls.fetch.map(call => call.url)

  assert.ok(!called.some(url => url.includes('/api/paas/v4/web_search')),
    `the search must not spend a call on the standard API: ${called.join(', ')}`)
  assert.ok(called.includes(mcpUrl), `the plan's MCP search must be called: ${called.join(', ')}`)
  assert.equal(calls.webFetch.length, 0, 'the keyless scrape must not run once the plan answered')
  assert.deepEqual(result.sources.map(source => source.url ?? source.link), ['https://bigmodel.example/plan-search'])
})

// ---------------------------------------------------------------------------
// Boundaries of the plan's Remote MCP search.
// ---------------------------------------------------------------------------

/** A plan server that records every request it gets and answers through `answer`. */
function mcpHarness({ route, keyEnv, key, answer, fallback = true }) {
  const calls = { fetch: [], webFetch: [] }
  const provider = createAutoSearchProvider({
    route: () => route,
    resolveKey: async ref => (ref === keyEnv ? key : undefined),
    resolveAccountToken: async () => undefined,
    fetch: async (url, init) => {
      const body = init?.body === undefined ? undefined : JSON.parse(init.body)
      calls.fetch.push({ url, init, headers: init?.headers ?? {}, body })
      return answer(body, calls.fetch.length)
    },
    webFetch: async request => { calls.webFetch.push(request.url); return BING_SCRAPE },
  }, { fallback })
  return { provider, calls }
}

const CN_MCP = 'https://open.bigmodel.cn/api/mcp/web_search_prime/mcp'
const initializeOk = (sessionId) => new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { protocolVersion: '2025-03-26', capabilities: { tools: {} } } }), {
  status: 200,
  headers: { 'content-type': 'application/json', ...(sessionId === undefined ? {} : { 'mcp-session-id': sessionId }) },
})
const toolCall = (result, { sse = false } = {}) => (sse
  ? SSE(`event: message\ndata: ${jsonRpc(2, result)}\n\n`)
  : json({ jsonrpc: '2.0', id: 2, result }))

test('#3893 the plan handshake carries mcp-session-id through the tool call', async () => {
  const { provider, calls } = mcpHarness({
    route: CN_CODING,
    keyEnv: 'ZAI_CODING_CN_API_KEY',
    key: 'plan-key',
    answer: (body) => {
      if (body.method === 'initialize') return initializeOk('sess-1')
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      return toolCall({ content: [{ type: 'text', text: JSON.stringify([{ title: 'T', link: 'https://t.example/' }]) }] })
    },
  })
  const result = await provider.search({ query: '搜'.repeat(90), maxResults: 4 })
  assert.equal(result.sources[0].url, 'https://t.example/')

  const [init, ack, call] = calls.fetch
  assert.equal(init.body.method, 'initialize')
  assert.equal(init.headers['mcp-session-id'], undefined, 'the first request states no session')
  assert.equal(ack.body.method, 'notifications/initialized')
  assert.equal(ack.headers['mcp-session-id'], 'sess-1', 'the notification carries the session')
  assert.equal(call.body.method, 'tools/call')
  assert.equal(call.headers['mcp-session-id'], 'sess-1', 'the tool call carries the session')
  assert.equal(call.headers.authorization, 'Bearer plan-key')
  assert.equal(call.body.params.name, 'webSearchPrime', 'the plan service registers the camel-case name')
  assert.equal(call.body.params.arguments.search_query, '搜'.repeat(70), 'the plan cuts queries to 70 characters')
  assert.equal(calls.webFetch.length, 0)
})

test('#3893 multi-line SSE frames, CRLF and double-encoded results are read', async () => {
  const rows = [{ title: 'S', link: 'https://s.example/', content: 'from sse' }]
  const doubled = JSON.stringify(JSON.stringify(rows))
  const { provider } = mcpHarness({
    route: INTL_CODING,
    keyEnv: 'ZAI_API_KEY',
    key: 'k',
    answer: (body) => {
      if (body.method === 'initialize') {
        return new Response('event: message\r\ndata: {"jsonrpc":"2.0","id":1,\r\ndata: "result":{"protocolVersion":"2025-03-26"}}\r\n\r\n', {
          status: 200, headers: { 'content-type': 'text/event-stream' },
        })
      }
      if (body.method !== 'tools/call') return new Response(null, { status: 202 })
      const frame = `event: message\r\ndata: {"jsonrpc":"2.0","id":2,\r\ndata: "result":{"content":[{"type":"text",\r\ndata: "text":${JSON.stringify(doubled)}}]}}\r\n\r\n`
      return new Response(frame, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const result = await provider.search({ query: 'sse', maxResults: 3 })
  assert.deepEqual(result.sources.map(source => source.url), ['https://s.example/'])
})

test('#3893 an empty plan answer is a search that ran, not a cooled-down API', async () => {
  let toolCalls = 0
  const { provider, calls } = mcpHarness({
    route: CN_CODING,
    keyEnv: 'ZAI_CODING_CN_API_KEY',
    key: 'k',
    // Without the scrape, an empty answer has to surface as its own failure.
    fallback: false,
    answer: (body) => {
      if (body.method === 'initialize') return initializeOk()
      if (body.method !== 'tools/call') return new Response(null, { status: 202 })
      toolCalls += 1
      return toolCall({ content: [{ type: 'text', text: '[]' }] })
    },
  })
  await assert.rejects(provider.search({ query: 'nothing' }), /unavailable|no results/i)
  assert.equal(toolCalls, 1)
  // The empty answer must not be remembered as an unsupported API: the next search asks again.
  await assert.rejects(provider.search({ query: 'nothing again' }), /unavailable|no results/i)
  assert.equal(toolCalls, 2, 'an empty result must not put the plan search on a cooldown')
  assert.equal(calls.webFetch.length, 0, 'an answered search never falls back to the scrape')
})

test('#3893 the plan search fails cleanly on refusals and protocol errors', async () => {
  const cases = [
    ['HTTP 401', () => json({ error: { message: 'invalid api key' } }, 401), /HTTP 401/],
    ['HTTP 403', () => json({ error: { message: 'forbidden' } }, 403), /HTTP 403/],
    ['HTTP 429', () => json({ error: { message: 'too many requests' } }, 429), /HTTP 429/],
    ['JSON-RPC error', () => json({ jsonrpc: '2.0', id: 2, error: { code: -32000, message: 'tool exploded' } }), /tool exploded/],
    ['isError', () => toolCall({ isError: true, content: [{ type: 'text', text: 'the tool refused this query' }] }), /refused this query/],
  ]
  for (const [label, refusal, pattern] of cases) {
    const { provider, calls } = mcpHarness({
      route: CN_CODING,
      keyEnv: 'ZAI_CODING_CN_API_KEY',
      key: 'k',
      fallback: false,
      answer: (body) => {
        if (body.method === 'initialize') return initializeOk()
        if (body.method !== 'tools/call') return new Response(null, { status: 202 })
        return refusal()
      },
    })
    await assert.rejects(provider.search({ query: 'q' }), pattern, `${label} must name the failure`)
    assert.equal(calls.webFetch.length, 0, `${label} must not reach the scrape without a scrape budget`)
    assert.ok(!calls.fetch.some(call => call.url.includes('/api/paas/v4/web_search')), `${label} must not use the standard API`)
  }
})

test('#3893 a plan route says nothing about other coding-shaped paths or plain http', () => {
  // `/api/coding-other` is not `/api/coding`: it keeps the standard search API.
  const other = planNative({ provider: 'r', model: 'm', api: 'openai-completions', baseURL: 'https://open.bigmodel.cn/api/coding-other/paas/v4' })
    .candidates.map(candidate => candidate.url)
  assert.ok(other.includes('https://open.bigmodel.cn/api/paas/v4/web_search'))
  assert.ok(!other.includes(CN_MCP))

  // A plain-http route plans no declared API, so the plan key never leaves in the clear.
  const plain = planNative({ provider: 'r', model: 'm', api: 'openai-completions', baseURL: 'http://open.bigmodel.cn/api/coding/paas/v4' })
    .candidates.map(candidate => candidate.url)
  assert.ok(!plain.includes(CN_MCP))
  assert.ok(!plain.includes('http://open.bigmodel.cn/api/paas/v4/web_search'))
})

test('#3893 the declared path scoping and transport are validated at load', () => {
  const bad = [
    [{ basePaths: [] }, /basePaths/],
    [{ basePaths: ['api/coding'] }, /basePaths/],
    [{ basePaths: ['//evil.example'] }, /basePaths/],
    [{ excludeBasePaths: ['/a//b'] }, /excludeBasePaths/],
    [{ transport: 'sse' }, /transport/],
    [{ transport: 'mcp' }, /tool/],
  ]
  for (const [extra, pattern] of bad) {
    assert.throws(() => resolveConfig({ searchApis: [{ id: 'x', hosts: ['open.bigmodel.cn'], path: '/api/x', body: {}, ...extra }] }), pattern)
  }
  // The valid shape loads and keeps the plan's own declaration.
  const config = resolveConfig({ searchApis: [{ id: 'x', hosts: ['open.bigmodel.cn'], basePaths: ['/api/coding'], excludeBasePaths: ['/api/coding/other'], path: '/api/x', transport: 'mcp', tool: 'y', body: {} }] })
  assert.equal(config.searchApis[0].transport, 'mcp')
})

// ---------------------------------------------------------------------------
// Tool-name discovery: the service may only know one of the two names.
// ---------------------------------------------------------------------------

const mcpCall = (url, name, text) => json({
  jsonrpc: '2.0',
  id: 2,
  result: { content: [{ type: 'text', text: text ?? JSON.stringify([{ title: name, link: `https://${name}.example/`, content: 'c' }]) }] },
})

test('#3893 a plan that only knows web_search_prime is discovered once and then cached', async () => {
  const calls = { fetch: [], webFetch: [] }
  const seen = { list: 0, names: [] }
  const provider = createAutoSearchProvider({
    route: () => CN_CODING,
    resolveKey: async () => 'plan-key',
    resolveAccountToken: async () => undefined,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      calls.fetch.push({ url, body })
      if (body.method === 'initialize') return initializeOk('sess-1')
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/call') {
        seen.names.push(body.params.name)
        // The service only registers the snake-case name.
        if (body.params.name !== 'web_search_prime') {
          return json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'unknown tool' } })
        }
        return mcpCall(url, 'hit')
      }
      if (body.method === 'tools/list') {
        seen.list += 1
        return json({ jsonrpc: '2.0', id: body.id, result: { tools: [{ name: 'web_search_prime' }] } })
      }
      return json({}, 500)
    },
    webFetch: async request => { calls.webFetch.push(request.url); return BING_SCRAPE },
  })
  const first = await provider.search({ query: 'first' })
  assert.deepEqual(first.sources.map(source => source.url), ['https://hit.example/'])
  assert.equal(seen.list, 1, 'tools/list is asked once')
  assert.deepEqual(seen.names, ['webSearchPrime', 'web_search_prime'])

  // The resolved name is remembered: the next search calls it directly.
  const second = await provider.search({ query: 'second' })
  assert.deepEqual(second.sources.map(source => source.url), ['https://hit.example/'])
  assert.equal(seen.list, 1, 'a later search does not list tools again')
  assert.deepEqual(seen.names.slice(2), ['web_search_prime'])
  assert.equal(calls.webFetch.length, 0)
})

test('#3893 without tools/list the plan falls back to the declared alias', async () => {
  const seen = { list: 0, names: [] }
  const provider = createAutoSearchProvider({
    route: () => CN_CODING,
    resolveKey: async () => 'plan-key',
    resolveAccountToken: async () => undefined,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      if (body.method === 'initialize') return initializeOk()
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/call') {
        seen.names.push(body.params.name)
        if (body.params.name !== 'web_search_prime') return json({ jsonrpc: '2.0', id: body.id, error: { code: -32602, message: 'unknown tool' } })
        return mcpCall(url, 'alias')
      }
      if (body.method === 'tools/list') { seen.list += 1; return json({ error: { message: 'not supported' } }, 404) }
      return json({}, 500)
    },
    webFetch: async () => BING_SCRAPE,
  })
  const result = await provider.search({ query: 'alias' })
  assert.deepEqual(result.sources.map(source => source.url), ['https://alias.example/'])
  assert.equal(seen.list, 1)
  assert.deepEqual(seen.names, ['webSearchPrime', 'web_search_prime'])
})

test('#3893 a huge multi-line plan error is folded to one bounded line', async () => {
  const noisy = `line one\nline two\u0085line three ${'x'.repeat(4000)}`
  const provider = createAutoSearchProvider({
    route: () => CN_CODING,
    resolveKey: async () => 'plan-key',
    resolveAccountToken: async () => undefined,
    fetch: async (url, init) => {
      const body = JSON.parse(init.body)
      if (body.method === 'initialize') return initializeOk()
      if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
      if (body.method === 'tools/call') return json({ jsonrpc: '2.0', id: body.id, error: { code: -32000, message: noisy } })
      return json({}, 404)
    },
    webFetch: async () => BING_SCRAPE,
  }, { fallback: false })
  await assert.rejects(provider.search({ query: 'noisy' }), error => {
    // The user-facing error is a paragraph; the *reason* it carries must be one bounded line.
    const line = String(error?.message ?? '').split('\n').find(part => part.startsWith('Native search:')) ?? ''
    assert.doesNotMatch(line, /\u0085/, 'the reason has no NEL break')
    const reason = /the \w+ tool failed: ([^;]*)/.exec(line)?.[1] ?? ''
    assert.match(reason, /^line one line two line three x+…$/, 'the folded tool reason')
    assert.ok(reason.length <= 200, `the tool reason is clipped to 200 characters (${reason.length})`)
    return true
  })
})

test('#3893 a valid empty plan answer is not read as an unsupported tool', async () => {
  for (const content of [[], [{ type: 'text', text: '' }], [{ type: 'text', text: 'No matching results found.' }]]) {
    let toolCalls = 0
    const tail = []
    const provider = createAutoSearchProvider({
      route: () => CN_CODING,
      resolveKey: async () => 'plan-key',
      resolveAccountToken: async () => undefined,
      fetch: async (url, init) => {
        const body = JSON.parse(init.body)
        tail.push(new URL(url).pathname)
        if (body.method === 'initialize') return initializeOk()
        if (body.method === 'notifications/initialized') return new Response(null, { status: 202 })
        if (body.method === 'tools/call') {
          toolCalls += 1
          return json({ jsonrpc: '2.0', id: body.id, result: { content } })
        }
        return json({}, 404)
      },
      webFetch: async () => BING_SCRAPE,
    }, { fallback: false })
    await assert.rejects(provider.search({ query: 'nothing' }), /unavailable|no results/i)
    assert.equal(toolCalls, 1)
    assert.ok(!tail.some(path => path.endsWith('/responses') || path.endsWith('/v1/messages')), 'no fallback probes after a valid empty answer')
    // Not cooled down: the next query asks the tool again.
    await assert.rejects(provider.search({ query: 'nothing again' }), /unavailable|no results/i)
    assert.equal(toolCalls, 2)
  }
})
