import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises'
import { createServer, Server } from 'node:http'
import { EventEmitter, once } from 'node:events'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import * as client from '@deepseek-ai/dsh-mcp-client'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'
import { createManagedMcpAdapter, describeManagedMcp } from '../src/host/plugins/managed-mcp.js'
import { createGateway } from '../src/host/connectors/gateway.js'
import { createManagedMcpStdio, matchesRelayNonce, terminateChildProcess } from '../src/host/plugins/managed-mcp-stdio.js'

function reply({ id, method, params }, detail) {
  const results = {
    initialize: { protocolVersion: params?.protocolVersion, capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'fixture', version: '1' } },
    'tools/list': { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] },
    'tools/call': { content: [{ type: 'text', text: detail }] },
    'resources/list': { resources: [{ uri: 'file:///ok', name: 'ok' }] },
    'resources/read': { contents: [{ uri: params?.uri, text: 'read' }] },
  }
  if (!results[method]) return { jsonrpc: '2.0', id, error: { code: -32601, message: 'Method not found' } }
  return { jsonrpc: '2.0', id, result: results[method] }
}

async function fixture(t, server, operations = ['tools/list', 'tools/call:echo']) {
  const home = await mkdtemp(join(await realpath(tmpdir()), 'managed-mcp-'))
  const dataDirectory = join(home, 'data')
  const path = join(home, 'source')
  const root = join(home, 'store')
  const signal = new AbortController()
  t.after(async () => {
    signal.abort()
    await rm(home, { recursive: true, force: true, maxRetries: 5 })
  })
  await mkdir(path)
  await mkdir(dataDirectory)
  const schema = 'https://agent-plugins.org/schemas/1.1.0/'
  await writeFile(join(path, 'plugin.json'), JSON.stringify({ $schema: schema + 'plugin.schema.json', name: 'kit' }))
  await writeFile(join(path, 'mcp.json'), JSON.stringify({ $schema: schema + 'mcp.schema.json', mcpServers: { demo: server } }))
  const store = createManagedInstallStore({ root, assertWritable() {} })
  const record = await store.install({ path, fingerprint: (await previewPluginDirectory(path)).fingerprint })
  const subject = { kind: 'bot', id: 'reader' }
  const binding = { kind: server.type === 'stdio' ? 'secret' : 'connector', id: 'selected', purpose: 'lookup',
    field: server.type === 'stdio' ? 'MY_TOKEN' : 'Authorization' }
  const summary = await describeManagedMcp(store, record.components[0].key, dataDirectory, binding)
  const request = { ...summary, subject, generation: record.generation + 1, operation: 'connect' }
  const current = await store.setGrants({ sourceId: record.sourceId, expectedGeneration: record.generation,
    grants: ['connect', ...operations].map(operation => ({ ...request, operation })) })
  const policy = { subject, enabled: true, terminated: false, isolated: true,
    session: { intent: 'execute', channel: 'local', privacy: 'allowed', group: 'inherit', memberAllowed: true,
      hardAllowed: true, readOnly: false, recipient: subject.id } }
  const key = randomUUID()
  const reads = []
  const input = { request, binding, dataDirectory }
  const open = async (options = {}, attempt = input) => {
    const connect = createManagedMcpAdapter({ store, facts: () => policy, load: async () => client,
      approve: async () => true, credential: ref => { reads.push(ref.id); return key }, ...options })
    const handle = await connect(attempt, signal.signal)
    t.after(handle.release)
    return handle
  }
  const revoke = () => store.setGrants({ sourceId: current.sourceId, expectedGeneration: current.generation, grants: [] })
  async function regrant(revoked) {
    const generation = revoked.generation + 1
    await store.setGrants({ sourceId: revoked.sourceId, expectedGeneration: revoked.generation,
      grants: current.grants.map(grant => ({ ...grant, generation })) })
    return { ...input, request: { ...request, generation } }
  }
  return { open, regrant, input, reads, key, policy, signal, revoke, root, directory: join(root, record.snapshot) }
}

async function endpoint(t, redirect, respond) {
  const requests = []
  const service = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    requests.push({ method: rpc.method, auth: req.headers.authorization, literal: req.headers['x-test'], url: req.url })
    if (redirect) return res.writeHead(307, { location: redirect }).end()
    if (respond) return respond(rpc, res)
    if (rpc.id === undefined) return res.writeHead(202).end()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply(rpc, 'remote')))
  })
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
  t.after(() => { service.closeAllConnections(); service.close() })
  return { service, requests, server: { type: 'streamable-http', url: 'http://127.0.0.1:' + service.address().port + '/rpc',
    headers: { 'X-Test': '${credential:untrusted}' } } }
}

test('stdio relay rejects incomplete or mismatched nonces', () => {
  const expected = Buffer.from('fixture')
  assert.equal(matchesRelayNonce(expected.subarray(0, 3), expected), false)
  assert.equal(matchesRelayNonce(Buffer.from('invalid'), expected), false)
  assert.equal(matchesRelayNonce(Buffer.from(expected), expected), true)
})

test('real DSH stdio handles separate arguments, private environment, resources and release', async t => {
  const ambient = { ELECTRON_RUN_AS_NODE: '1', my_token: 'ambient' }
  for (const [key, value] of Object.entries(ambient)) {
    const previous = process.env[key]
    process.env[key] = value
    t.after(() => {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    })
  }
  const script = `
    const reply = ${reply.toString()}
    process.on('SIGTERM', () => {})
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const rpc = JSON.parse(line)
      if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, JSON.stringify([
        process.cwd(), process.argv[1], !!process.env.MY_TOKEN, process.env.PLUGIN_DATA, process.pid,
        !!process.env.ELECTRON_RUN_AS_NODE, Object.keys(process.env).includes('my_token'),
        !!process.env.DS_BOT_MCP_RELAY_NONCE,
      ]))))
    })
  `
  const f = await fixture(t, { type: 'stdio', command: 'node', args: ['-e', script, 'arg with spaces &'] },
    ['tools/list', 'tools/call:echo', 'resources/list', 'resources/read:file:///ok'])
  const handle = await f.open()
  assert.deepEqual((await handle.listTools()).map(tool => tool.name), ['echo'])
  assert.equal((await handle.listResources()).resources[0].uri, 'file:///ok')
  const result = await handle.call('echo', {})
  const [cwd, arg, bound, data, pid, electronMode, ambientAlias, relayNonce] = JSON.parse(result.content[0].text)
  assert.deepEqual([cwd, arg, bound, data], [f.directory, 'arg with spaces &', true, f.input.dataDirectory])
  assert.equal(electronMode, false)
  assert.equal(ambientAlias, false)
  assert.equal(relayNonce, false)
  assert.equal((await handle.read('file:///ok')).contents[0].text, 'read')
  f.signal.abort()
  await handle.release()
  await assert.rejects(handle.call('echo', {}))
  assert.throws(() => process.kill(pid, 0))
})

test('managed HTTP does not refresh on first request or session rebuild when upstream returns 401', async t => {
  let initializes = 0
  const { server, requests } = await endpoint(t, null, (rpc, res) => {
    if (rpc.method !== 'initialize') return res.writeHead(404).end()
    if (++initializes !== 2) return res.writeHead(401).end('unauthorized')
    res.writeHead(200, { 'content-type': 'application/json', 'mcp-session-id': 'fixture-session' })
      .end(JSON.stringify(reply(rpc)))
  })
  const f = await fixture(t, server)
  let gateway
  await f.open({ load: async () => ({
    name: 'managed-mcp-http-probe', Config: client.Config, apply(_, config) { gateway = config },
    connectionStatusOf: () => ({ current: () => ({ state: 'connected' }), onChange: () => () => {} }),
  }) })
  const send = (method, params, session) => fetch(gateway.url, {
    method: 'POST',
    headers: { ...gateway.headers, 'content-type': 'application/json', ...(session && { 'mcp-session-id': session }) },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  })
  const initialize = { protocolVersion: '2025-03-26' }
  const unauthorized = await send('initialize', initialize)
  assert.equal(unauthorized.status, 200)
  assert.deepEqual((await unauthorized.json()).error, {
    code: -32001, message: 'The managed plugin MCP server rejected the credentials.',
  })
  const connected = await send('initialize', initialize)
  await connected.json()
  const session = connected.headers.get('mcp-session-id')
  assert.equal(session, 'fixture-session')
  const expired = await send('tools/list', {}, session)
  assert.equal(expired.status, 404)
  await expired.text()
  const failedRebuild = await send('tools/list', {}, session)
  assert.equal(failedRebuild.status, 404)
  assert.deepEqual(await failedRebuild.json(), { error: 'connector session expired' })
  assert.deepEqual(requests.map(({ method }) => method), ['initialize', 'initialize', 'tools/list', 'initialize'])
  assert.deepEqual(f.reads, ['selected'])
})

test('Streamable HTTP injects only selected account, leaves templates literal, denies ungranted resource', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  const handle = await f.open()
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  await assert.rejects(handle.read('file:///private'))
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  assert.equal(requests.some(r => r.method === 'resources/read'), false)
  assert.ok(requests.every(r => r.auth === f.key && r.literal === '${credential:untrusted}' && r.url === '/rpc'))
  assert.deepEqual(f.reads, ['selected'])
  assert.equal((await readFile(join(f.root, 'index.json'), 'utf8')).includes(f.key), false)
})

test('approval, target, account, purpose, subject and isolation changes deny before credential or connection', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  await assert.rejects(f.open({ approve: () => false }))
  for (const [obj, field, replacement] of [[f.input.request, 'target', server.url + '/new'], [f.input.binding, 'id', 'other'],
    [f.input.binding, 'purpose', 'send'], [f.policy, 'subject', { kind: 'bot', id: 'other' }], [f.policy, 'isolated', false]]) {
    const old = obj[field]
    obj[field] = replacement
    await assert.rejects(f.open())
    obj[field] = old
  }
  assert.equal(f.reads.length, 0)
  await assert.rejects(f.open({ credential: async () => { await f.revoke(); return f.key } }))
  assert.equal(requests.length, 0)
})

test('redirects never forward credentials to another origin', async t => {
  const sink = await endpoint(t)
  const source = await endpoint(t, sink.server.url)
  const f = await fixture(t, source.server)
  await assert.rejects(f.open(), /Managed MCP/)
  assert.ok(source.requests.length > 0)
  assert.equal(sink.requests.length, 0)
})

test('late approval cannot run a tool after the managed generation changes', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  const handle = await f.open({ approve: async scope => {
    if (scope.operation === 'tools/call:echo') await f.revoke()
    return true
  } })
  await assert.rejects(handle.call('echo', {}))
  await assert.rejects(handle.listTools())
  assert.equal(requests.some(r => r.method === 'tools/call'), false)
})

test('managed HTTP keeps the handle after a declined approval or an upstream operation error', async t => {
  let calls = 0
  const { server } = await endpoint(t, null, (rpc, res) => {
    if (rpc.id === undefined) return res.writeHead(202).end()
    const result = rpc.method === 'tools/call' && ++calls === 1
      ? { jsonrpc: '2.0', id: rpc.id, error: { code: -32603, message: 'fixture error' } }
      : reply(rpc, 'remote')
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(result))
  })
  const f = await fixture(t, server)
  let allowCall = false
  let disconnect, connectionSignal
  const handle = await f.open({
    approve(scope, _, signal) {
      connectionSignal = signal
      return scope.operation !== 'tools/call:echo' || allowCall
    },
    load: async () => ({
      ...client,
      connectionStatusOf: () => ({
        current: () => ({ state: 'connected' }),
        onChange(listener) {
          disconnect = () => listener({ state: 'disconnected' })
          return () => { disconnect = undefined }
        },
      }),
    }),
  })
  await assert.rejects(handle.call('echo', {}))
  assert.equal(calls, 0)
  allowCall = true
  await assert.rejects(handle.call('echo', {}), { message: 'Managed MCP unavailable or authorization expired' })
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  disconnect()
  assert.equal(connectionSignal.aborted, true)
  await handle.release()
  assert.equal(disconnect, undefined)
})

for (const transport of ['stdio', 'streamable-http']) {
  test(transport + ' hides and denies tool calls in read-only sessions without closing the handle', async t => {
    const remote = await endpoint(t)
    const local = { type: 'stdio', command: 'node', args: ['-e', `
      const reply = ${reply.toString()}
      require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
        const rpc = JSON.parse(line)
        if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, 'local')))
      })
    `] }
    const f = await fixture(t, transport === 'stdio' ? local : remote.server)
    const approvals = []
    f.policy.session.readOnly = true
    const handle = await f.open({ approve(scope) {
      approvals.push(scope.operation)
      return true
    } })
    assert.deepEqual(await handle.listTools(), [])
    await assert.rejects(handle.call('echo', {}))
    assert.ok(!approvals.includes('tools/call:echo'))
    assert.ok(!remote.requests.some(request => request.method === 'tools/call'))
    f.policy.session.readOnly = false
    assert.deepEqual((await handle.listTools()).map(tool => tool.name), ['echo'])
    assert.equal((await handle.call('echo', {})).content[0].text, transport === 'stdio' ? 'local' : 'remote')
  })
}

test('a substituted executable target or modified package cannot start a process', async t => {
  const f = await fixture(t, { type: 'stdio', command: 'node', args: ['-e', 'process.exit(1)'] })
  const target = f.input.request.target
  f.input.request.target = JSON.stringify(['other-program'])
  await assert.rejects(f.open())
  f.input.request.target = target
  await writeFile(join(f.directory, 'mcp.json'), '{}')
  await assert.rejects(f.open())
  assert.equal(f.reads.length, 0)
})

test('failed credential retrieval neither connects nor includes provider diagnostics', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  await assert.rejects(f.open({ credential() { throw new Error(f.key) } }), error =>
    !error.stack.includes(f.key) && !error.cause)
  assert.equal(requests.length, 0)
})

for (const transport of ['stdio', 'streamable-http']) {
  test(transport + ' requires both discovery grant and approval before startup', async t => {
    const { server, requests } = await endpoint(t)
    const local = { type: 'stdio', command: 'node', args: ['-e',
      "require('node:fs').writeFileSync(process.env.PLUGIN_DATA + '/started', 'yes')"] }
    for (const granted of [false, true]) {
      const f = await fixture(t, transport === 'stdio' ? local : server, granted ? ['tools/list'] : [])
      const approvals = []
      await assert.rejects(f.open({ approve(scope) {
        approvals.push(scope.operation)
        return scope.operation === 'connect'
      } }))
      assert.equal(requests.length, 0)
      await assert.rejects(readFile(join(f.input.dataDirectory, 'started')), { code: 'ENOENT' })
      assert.equal(f.reads.length, 0)
      if (granted) assert.deepEqual(approvals, ['connect', 'tools/list'])
    }
  })
}

test('fresh grants reconnect while old requests and live handles remain stale', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  const old = await f.open()
  const fresh = await f.regrant(await f.revoke())
  const approvals = []
  const next = await f.open({ approve(scope) {
    approvals.push(scope.operation)
    return true
  } }, fresh)
  assert.deepEqual(approvals, ['connect', 'tools/list'])
  assert.ok(requests.some(r => r.method === 'tools/list'))
  const count = requests.length
  await assert.rejects(f.open())
  await assert.rejects(old.call('echo', {}))
  assert.equal(requests.length, count)
  assert.equal(f.reads.length, 2)
  assert.equal((await next.call('echo', {})).content[0].text, 'remote')
})

test('non-local grants and sharing fail before probing managed storage', async () => {
  let probes = 0
  for (const policy of [{ intent: 'grant' }, { intent: 'execute', privacy: 'share' }]) {
    const open = createManagedMcpAdapter({
      store: { resolveComponent() { probes++ } },
      facts: () => ({ session: { channel: 'api', ...policy } }),
    })
    await assert.rejects(open({ request: { operation: 'connect' } }, new AbortController().signal))
  }
  assert.equal(probes, 0)
})

test('real stdio child exit releases the authenticated relay without status notifications', async t => {
  const script = `
    const reply = ${reply.toString()}
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const rpc = JSON.parse(line)
      if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, String(process.pid))))
    })
  `
  const f = await fixture(t, { type: 'stdio', command: 'node', args: ['-e', script] })
  let port, lifetime
  const handle = await f.open({
    approve(_, __, signal) { lifetime = signal; return true },
    load: async () => ({ ...client, connectionStatusOf: undefined, McpClientHost: undefined, apply(ctx, options) {
      port = Number(options.args.at(-1))
      return client.apply(ctx, options)
    } }),
  })
  const pid = Number((await handle.call('echo', {})).content[0].text)
  const stopped = once(lifetime, 'abort', { signal: AbortSignal.timeout(5000) })
  process.kill(pid, 'SIGKILL')
  await stopped
  assert.equal(f.signal.signal.aborted, false)
  await assert.rejects(handle.listTools())
  await handle.release()
  const socket = connect(port, '127.0.0.1')
  t.after(() => socket.destroy())
  await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' })
})

test('HTTP without a disconnect observer fails before binding or opening the gateway', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  await assert.rejects(f.open({ load: async () => ({ ...client, connectionStatusOf: undefined, McpClientHost: undefined }) }))
  assert.equal(f.reads.length, 0)
  assert.equal(requests.length, 0)
})

async function assertPortClosed(port) {
  const socket = connect(port, '127.0.0.1')
  try {
    await assert.rejects(once(socket, 'connect'), { code: 'ECONNREFUSED' })
  } finally {
    socket.destroy()
  }
}

test('aborting pending HTTP listen settles startup once and leaves no gateway', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  const original = Server.prototype.emit
  let port, closes = 0
  // Hold the listening notification after the OS has bound a real port.
  const hook = t.mock.method(Server.prototype, 'emit', function (event, ...args) {
    if (event === 'listening') {
      port = this.address().port
      this.on('close', () => { closes++ })
      f.signal.abort()
      return true
    }
    return original.call(this, event, ...args)
  })
  const timeout = AbortSignal.timeout(3000)
  try {
    await assert.rejects(Promise.race([f.open(), once(timeout, 'abort')]), /Managed MCP unavailable/)
  } finally {
    hook.mock.restore()
  }
  assert.equal(closes, 1)
  assert.equal(f.reads.length, 0)
  assert.equal(requests.length, 0)
  await assertPortClosed(port)
})

test('upstream transport loss retires a connected HTTP gateway and its binding', async t => {
  const { server, service } = await endpoint(t)
  const f = await fixture(t, server)
  let lifetime, port, stops = 0
  const handle = await f.open({
    approve(_, __, signal) {
      if (!lifetime) signal.addEventListener('abort', () => { stops++ })
      lifetime = signal
      return true
    },
    load: async () => ({ ...client, apply(ctx, config) {
      port = Number(new URL(config.url).port)
      return client.apply(ctx, config)
    }, connectionStatusOf: () => ({ current: () => ({ state: 'connected' }), onChange: () => () => {} }) }),
  })
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  const closed = once(service, 'close')
  service.close()
  service.closeAllConnections()
  await closed
  await assert.rejects(handle.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(lifetime.aborted, true)
  await assertPortClosed(port)
  await assert.rejects(handle.listTools())
  assert.equal(handle.release(), handle.release())
  await handle.release()
  assert.equal(stops, 1)
  assert.equal(f.reads.length, 1)
})

test('a truncated upstream HTTP response releases the managed connection', async t => {
  const { server } = await endpoint(t, null, (rpc, res) => {
    if (rpc.id === undefined) return res.writeHead(202).end()
    if (rpc.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1024' })
      res.write('{', () => res.destroy())
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply(rpc)))
  })
  const f = await fixture(t, server)
  let lifetime
  const handle = await f.open({ approve(_, __, signal) { lifetime = signal; return true } })
  await assert.rejects(handle.call('echo', {}))
  assert.equal(lifetime.aborted, true)
  await assert.rejects(handle.listTools())
  await handle.release()
})

for (const reason of ['bind error', 'abort']) {
  test('retry gateway after ' + reason, async t => {
    const gateway = createGateway({})
    t.after(() => gateway.close())
    const controller = new AbortController()
    const original = Server.prototype.listen
    let firstPort
    const hook = t.mock.method(Server.prototype, 'listen', function (...args) {
      if (reason === 'bind error') {
        queueMicrotask(() => this.emit('error', new Error('bind failed')))
        return this
      }
      this.once('listening', () => {
        firstPort = this.address().port
        controller.abort()
      })
      return original.apply(this, args)
    })
    await assert.rejects(gateway.listen(controller.signal))
    hook.mock.restore()
    if (firstPort) await assertPortClosed(firstPort)
    await gateway.listen()
    assert.ok(gateway.port > 0)
    const response = await fetch(gateway.urlFor('probe'))
    assert.equal(response.status, 404)
    await response.text()
  })
}

test('optional GET SSE loss preserves POST on the same managed session', async t => {
  const { service, server } = await endpoint(t)
  const post = service.listeners('request')[0]
  service.removeListener('request', post)
  service.on('request', (req, res) => {
    if (req.method !== 'GET') return post(req, res)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': connected\n\n', () => setImmediate(() => res.destroy()))
  })
  const f = await fixture(t, server)
  let gateway
  const handle = await f.open({ load: async () => ({
    ...client,
    McpClientHost: class extends client.McpClientHost {
      mount(config) {
        gateway = config
        return super.mount(config)
      }
    },
  }) })
  await assert.rejects(async () => {
    const response = await fetch(gateway.url, { headers: { ...gateway.headers, accept: 'text/event-stream' } })
    await response.text()
  })
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  assert.equal(f.reads.length, 1)
})

test('cancellation during fiber startup never installs a late observer', async t => {
  const { server } = await endpoint(t)
  const f = await fixture(t, server)
  let listeners = 0
  await assert.rejects(f.open({ load: async () => ({
    name: 'managed-cancel-start', Config: client.Config,
    async apply() { f.signal.abort() },
    connectionStatusOf: () => ({ current: () => ({ state: 'connected' }), onChange() {
      listeners++
      return () => { listeners-- }
    } }),
  }) }))
  assert.equal(listeners, 0)
})

test('calling close() during an in-flight listen() allows an immediate follow-up listen() to bind cleanly', async t => {
  const gateway = createGateway({})
  t.after(() => gateway.close())
  const first = gateway.listen().then(() => null, error => error)
  const closing = gateway.close()
  await gateway.listen()
  assert.ok(gateway.port > 0)
  const response = await fetch(gateway.urlFor('probe'))
  assert.equal(response.status, 404)
  await response.text()
  await closing
  const firstError = await first
  assert.ok(firstError instanceof Error)
})

test('terminateChildProcess lets Windows taskkill finish before SIGKILL fallback and cleans POSIX exited child groups once', async () => {
  // 1. Windows: taskkill succeeds (exit 0) -> must NOT synchronously SIGKILL the parent.
  const winKills1 = []
  let spawnedArgs = null
  const killer1 = new EventEmitter()
  const winProc1 = { pid: 4242, exitCode: null, signalCode: null, kill(sig) { winKills1.push(sig) } }
  const done1 = terminateChildProcess(winProc1, {
    platform: 'win32',
    spawnImpl(cmd, args) {
      spawnedArgs = [cmd, args]
      return killer1
    },
    fallbackTimeoutMs: 200,
  })
  assert.deepEqual(spawnedArgs, ['taskkill', ['/PID', '4242', '/T', '/F']])
  assert.deepEqual(winKills1, [], 'parent must not be SIGKILLed synchronously before taskkill runs')
  killer1.emit('exit', 0)
  await done1
  assert.deepEqual(winKills1, [])

  // 2. Windows: taskkill errors -> falls back to proc.kill('SIGKILL').
  const winKills2 = []
  const killer2 = new EventEmitter()
  const winProc2 = { pid: 4243, exitCode: null, signalCode: null, kill(sig) { winKills2.push(sig) } }
  const done2 = terminateChildProcess(winProc2, {
    platform: 'win32',
    spawnImpl: () => killer2,
    fallbackTimeoutMs: 200,
  })
  killer2.emit('error', new Error('ENOENT'))
  await done2
  assert.deepEqual(winKills2, ['SIGKILL'])

  // 3. Windows: taskkill times out -> falls back to proc.kill('SIGKILL').
  const winKills3 = []
  const killer3 = new EventEmitter()
  const winProc3 = { pid: 4244, exitCode: null, signalCode: null, kill(sig) { winKills3.push(sig) } }
  await terminateChildProcess(winProc3, {
    platform: 'win32',
    spawnImpl: () => killer3,
    fallbackTimeoutMs: 20,
  })
  assert.deepEqual(winKills3, ['SIGKILL'])

  // 4. POSIX: exited direct child still signals detached process group (-pid) exactly once.
  const posixSignals = []
  const posixProc = { pid: 9001, exitCode: 1, signalCode: null, kill() { throw new Error('direct kill not expected') } }
  await terminateChildProcess(posixProc, { platform: 'linux', kill(pid, sig) { posixSignals.push([pid, sig]) } })
  await terminateChildProcess(posixProc, { platform: 'linux', kill(pid, sig) { posixSignals.push([pid, sig]) } })
  assert.deepEqual(posixSignals, [[-9001, 'SIGKILL']])
})

test('managed stdio relay disconnects slow-drip unauthenticated peers at the absolute handshake deadline', async t => {
  const stdio = createManagedMcpStdio({
    command: process.execPath, args: ['-e', ''], cwd: process.cwd(), env: {}, declared: [],
  }, null, { handshakeTimeoutMs: 90 })
  t.after(() => stdio.close())
  const launched = await stdio.launcher()
  const port = Number(launched.args.at(-1))
  const socket = connect(port, '127.0.0.1')
  t.after(() => socket.destroy())
  await once(socket, 'connect')
  const closed = once(socket, 'close')
  // Trickle 1 byte every 25ms (well below the 90ms idle window); total deadline must still sever it.
  const drip = setInterval(() => { if (!socket.destroyed) socket.write('a') }, 25)
  t.after(() => clearInterval(drip))
  const started = Date.now()
  await closed
  clearInterval(drip)
  assert.ok(Date.now() - started < 1000, 'absolute handshake deadline must sever trickling unauthenticated sockets')
})
