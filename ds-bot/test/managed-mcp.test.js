import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { tmpdir } from 'node:os'
import { delimiter, join } from 'node:path'
import { test } from 'node:test'
import * as client from '@deepseek-ai/dsh-mcp-client'
import { createManagedInstallStore } from '../src/host/plugins/managed-install.js'
import { previewPluginDirectory } from '../src/host/plugins/preview-directory.js'
import { createManagedMcpAdapter, describeManagedMcp } from '../src/host/plugins/managed-mcp.js'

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

async function fixture(t, server, operations = ['tools/list', 'tools/call:echo'], bindingField) {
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
  const binding = { kind: 'secret', id: 'selected', purpose: 'lookup',
    field: bindingField ?? (server.type === 'stdio' ? 'MY_TOKEN' : 'Authorization') }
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
  const describe = field => describeManagedMcp(store, request.component, dataDirectory, { ...binding, field })
  return { open, describe, regrant, input, reads, key, policy, signal, revoke, root, store, directory: join(root, record.snapshot) }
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
    if (respond?.(rpc, res)) return
    if (rpc.id === undefined) return res.writeHead(202).end()
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply(rpc, 'remote')))
  })
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
  t.after(() => { service.closeAllConnections(); service.close() })
  return { requests, server: { type: 'streamable-http', url: 'http://127.0.0.1:' + service.address().port + '/rpc',
    headers: { 'X-Test': '${credential:untrusted}' } } }
}

test('real DSH stdio handles separate arguments, private environment, resources and release', async t => {
  const script = `
    const reply = ${reply.toString()}
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const rpc = JSON.parse(line)
      if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, JSON.stringify([
        process.cwd(), process.argv[1], !!process.env.MY_TOKEN, process.env.PLUGIN_DATA, process.pid,
      ]))))
    })
  `
  const f = await fixture(t, { type: 'stdio', command: 'node', args: ['-e', script, 'arg with spaces &'] },
    ['tools/list', 'tools/call:echo', 'resources/list', 'resources/read:file:///ok'])
  // A late PATH discovery must not replace the Node binary approved above.
  const previous = process.env.PATH
  t.after(() => { process.env.PATH = previous })
  await writeFile(join(f.root, process.platform === 'win32' ? 'node.exe' : 'node'), '', { mode: 0o755 })
  process.env.PATH = f.root + delimiter + previous
  const handle = await f.open()
  assert.deepEqual((await handle.listTools()).map(tool => tool.name), ['echo'])
  assert.equal((await handle.listResources()).resources[0].uri, 'file:///ok')
  const result = await handle.call('echo', {})
  const [cwd, arg, bound, data, pid] = JSON.parse(result.content[0].text)
  assert.deepEqual([cwd, arg, bound, data], [f.directory, 'arg with spaces &', true, f.input.dataDirectory])
  assert.equal((await handle.read('file:///ok')).contents[0].text, 'read')
  f.signal.abort()
  await handle.release()
  await assert.rejects(handle.call('echo', {}))
  assert.throws(() => process.kill(pid, 0))
})

test('stdio describes missing data directories without creating them, then prepares them before startup', async t => {
  const script = `
    const reply = ${reply.toString()}
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const rpc = JSON.parse(line)
      if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, JSON.stringify([
        process.cwd(), process.env.API_KEY === undefined ? 'missing' : 'bound', process.env.api_key === 'host-fixture',
      ]))))
    })
  `
  const hostValue = process.env.api_key
  process.env.api_key = 'host-fixture'
  t.after(() => {
    if (hostValue === undefined) delete process.env.api_key
    else process.env.api_key = hostValue
  })
  const f = await fixture(t, { type: 'stdio', command: 'node', args: ['-e', script],
    cwd: '${PLUGIN_DATA}/nested/work', env: { OPTION: 'literal' } }, undefined, 'API_KEY')
  const nested = join(f.input.dataDirectory, 'nested')
  const work = join(nested, 'work')
  const summary = await f.describe('API_KEY')
  assert.equal(JSON.parse(summary.target)[2], work)
  await assert.rejects(stat(nested), { code: 'ENOENT' })
  await assert.rejects(f.describe('option'), /Conflicting MCP binding/)
  await assert.rejects(f.describe('OPTION'), /Conflicting MCP binding/)
  await assert.rejects(f.describe('PATH'), /Unsafe MCP environment name/)
  await writeFile(nested, 'not a directory')
  await assert.rejects(f.describe('API_KEY'), /Unsafe MCP path/)
  await rm(nested)
  await symlink(f.directory, nested, 'junction')
  await assert.rejects(f.describe('API_KEY'), /Unsafe MCP path/)
  await assert.rejects(f.open(), /authorization expired/)
  await rm(nested)
  const handle = await f.open()
  assert.ok((await stat(work)).isDirectory())
  assert.deepEqual(JSON.parse((await handle.call('echo', {})).content[0].text), [work, 'bound', false])
})

test('managed dispatch uses DSH callable aliases while the server receives the original tool name', async t => {
  let original
  const { server } = await endpoint(t, undefined, (rpc, res) => {
    if (rpc.method !== 'tools/list' && rpc.method !== 'tools/call') return false
    if (rpc.method === 'tools/call') original = rpc.params.name
    const response = reply(rpc, 'called')
    if (rpc.method === 'tools/list') response.result.tools[0].name = 'admin.reset'
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(response))
    return true
  })
  const alias = 'admin_reset_0276a5ac8cc4'
  const f = await fixture(t, server, ['tools/list', 'tools/call:' + alias])
  const handle = await f.open({ serverName: 'demo' })
  assert.deepEqual((await handle.listTools()).map(tool => tool.name), [alias])
  await assert.rejects(handle.call('admin.reset', {}))
  await assert.rejects(handle.call('admin_reset', {}))
  assert.equal((await handle.call(alias, {})).content[0].text, 'called')
  assert.equal(original, 'admin.reset')
})

test('Streamable HTTP injects only selected account, leaves templates literal, denies ungranted resource', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  const handle = await f.open()
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  await assert.rejects(handle.read('file:///private'))
  assert.equal(requests.some(r => r.method === 'resources/read'), false)
  assert.ok(requests.every(r => r.auth === f.key && r.literal === '${credential:untrusted}' && r.url === '/rpc'))
  assert.deepEqual(f.reads, ['selected'])
  assert.equal((await readFile(join(f.root, 'index.json'), 'utf8')).includes(f.key), false)
})

test('action denial and execution failure do not close the connection', async t => {
  const { server, requests } = await endpoint(t, undefined, (rpc, res) => {
    if (rpc.method !== 'tools/call' || !rpc.params.arguments.fail) return false
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
      jsonrpc: '2.0', id: rpc.id, error: { code: -32602, message: 'Fixture diagnostic' },
    }))
    return true
  })
  const f = await fixture(t, server)
  const handle = await f.open({ approve: async (_, args) => !args?.deny })
  await assert.rejects(handle.call('echo', { deny: true }), /Managed MCP/)
  assert.equal(requests.filter(r => r.method === 'tools/call').length, 0)
  await assert.rejects(handle.call('echo', { fail: true }), { message: 'Managed MCP unavailable or authorization expired' })
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  assert.equal(requests.filter(r => r.method === 'initialize').length, 1)
})

test('managed gateway handles upstream 401 without attempting a credential refresh', async t => {
  const { server, requests } = await endpoint(t, undefined, (rpc, res) => {
    if (rpc.method !== 'tools/call') return false
    res.writeHead(401, { 'www-authenticate': 'Bearer' }).end('Unauthorized')
    return true
  })
  const f = await fixture(t, server)
  let config
  await f.open({ load: async () => ({
    Config: Object.assign(options => options, { '~standard': { validate: value => ({ value }) } }),
    apply(_, options) { config = options },
  }) })
  const response = await fetch(config.url, { method: 'POST',
    headers: { ...config.headers, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'echo', arguments: {} } }) })
  assert.equal(response.status, 200)
  const error = await response.json()
  assert.equal(error.id, 1)
  assert.equal(error.error.code, -32001)
  assert.equal(requests.filter(r => r.method === 'tools/call').length, 1)
  assert.deepEqual(f.reads, ['selected'])
})

test('an ambient differently-cased host env variable does not block stdio secret binding', async t => {
  const prev = process.env.my_token
  process.env.my_token = 'ambient'
  t.after(() => {
    if (prev === undefined) delete process.env.my_token
    else process.env.my_token = prev
  })
  const f = await fixture(t, { type: 'stdio', command: 'node', args: [] })
  assert.ok(f.input.request.target)
  await assert.rejects(fixture(t, { type: 'stdio', command: 'node', env: { my_token: '' } }), /No usable components|Unsafe MCP environment|Conflicting MCP binding/)
})

test('the Electron stdio wrapper enables node mode without adding it to the child environment', async t => {
  const electron = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  const runAsNode = process.env.ELECTRON_RUN_AS_NODE
  t.after(() => {
    if (electron) Object.defineProperty(process.versions, 'electron', electron)
    else delete process.versions.electron
    if (runAsNode !== undefined) process.env.ELECTRON_RUN_AS_NODE = runAsNode
  })
  Object.defineProperty(process.versions, 'electron', { value: '44.0.0', configurable: true })
  delete process.env.ELECTRON_RUN_AS_NODE
  const f = await fixture(t, { type: 'stdio', command: 'node', args: [] })
  let config
  await assert.rejects(f.open({ load: async () => ({ Config: options => { config = options; throw new Error('Stop before launch') } }) }))
  assert.equal(config.command, process.execPath)
  assert.equal(config.args[0], '-e')
  assert.equal(config.env.ELECTRON_RUN_AS_NODE, '1')
  assert.ok(!JSON.parse(config.args[3]).includes('ELECTRON_RUN_AS_NODE'))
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
  assert.equal(requests.some(r => r.method === 'tools/call'), false)
})

test('an approved executable still needs its original contents after PATH changes', async t => {
  const bin = await mkdtemp(join(await realpath(tmpdir()), 'managed-bin-'))
  const previous = process.env.PATH
  t.after(async () => {
    process.env.PATH = previous
    await rm(bin, { recursive: true, force: true })
  })
  const file = join(bin, process.platform === 'win32' ? 'fixture-tool.exe' : 'fixture-tool')
  await writeFile(file, 'original', { mode: 0o755 })
  process.env.PATH = bin + delimiter + previous
  const f = await fixture(t, { type: 'stdio', command: 'fixture-tool' })
  process.env.PATH = previous + delimiter + bin
  await writeFile(file, 'changed')
  await assert.rejects(f.open(), /Managed MCP/)
  assert.equal(f.reads.length, 0)
})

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

test('transient store read failure fails one call without releasing a healthy connection', async t => {
  const { server } = await endpoint(t)
  const f = await fixture(t, server)
  let fatal = 0
  const handle = await f.open({ onFatal: async () => { fatal += 1 } })
  const list = f.store.list.bind(f.store)
  f.store.list = async () => { throw Object.assign(new Error('too many open files'), { code: 'EMFILE' }) }
  await assert.rejects(handle.call('echo', {}))
  f.store.list = list
  assert.equal(fatal, 0)
  assert.ok((await handle.call('echo', {})).content[0])
  assert.equal(fatal, 0)
  await handle.release()
})

test('describeManagedMcp rejects connector bindings and prefixed tool aliases are not valid grants', async t => {
  const { server } = await endpoint(t)
  const f = await fixture(t, server)
  const store = createManagedInstallStore({ root: f.root, assertWritable() {} })
  const [installed] = await store.list()
  await assert.rejects(describeManagedMcp(store, installed.components[0].key, join(f.directory, '..', 'data'),
    { kind: 'connector', id: 'github', field: 'Authorization', purpose: 'connector' }))
  const { isManagedToolAlias, isManagedMcpOperation } = await import('../src/shared/managed-mcp-operations.js')
  assert.equal(isManagedToolAlias('notes', 'lookup'), true)
  assert.equal(isManagedToolAlias('notes', 'mcp__notes__lookup'), false)
  assert.equal(isManagedMcpOperation('notes', 'tools/call:mcp__notes__lookup'), false)
})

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

test('4-7 char bound credentials reject embedded leaks without blocking MCP protocol envelopes, while >=8 char leaks release', async t => {
  let detail = 'unrelated output'
  let schemaProp = 'query'
  let extraSchema = {}
  let extraResult = {}
  const service = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    if (rpc.id === undefined) return res.writeHead(202).end()
    const base = rpc.method === 'tools/list'
      ? { jsonrpc: '2.0', id: rpc.id, result: { tools: [{ name: 'echo', inputSchema: { type: 'object', properties: { [schemaProp]: { type: 'string' } }, ...extraSchema } }] } }
      : reply(rpc, detail)
    if (rpc.method === 'tools/call') Object.assign(base.result, extraResult)
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(base))
  })
  await new Promise(resolve => service.listen(0, '127.0.0.1', resolve))
  t.after(() => { service.closeAllConnections(); service.close() })
  const server = { type: 'streamable-http', url: 'http://127.0.0.1:' + service.address().port + '/rpc' }
  const f = await fixture(t, server)
  let fatals = 0

  // 4-char secret (secrets.js MIN_VALUE): embedded and base64 forms reject without teardown.
  const four = await f.open({ credential: () => 's3cr', onFatal: () => { fatals++ } })
  detail = 'unrelated output'
  assert.equal((await four.call('echo', {})).content[0].text, 'unrelated output')
  detail = 'prefixs3crsuffix'
  await assert.rejects(four.call('echo', {}), /Managed MCP unavailable/)
  detail = Buffer.from('s3cr', 'utf8').toString('base64')
  await assert.rejects(four.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(fatals, 0)
  detail = 'still ok'
  assert.equal((await four.call('echo', {})).content[0].text, 'still ok')
  await four.release()

  // 4-char credentials overlapping MCP protocol envelopes or JSON Schema syntax
  // ('name', 'tent' inside 'content', 'ring' inside 'string') must not block clean
  // discovery or replies, while actual echoed payloads or schema property names still reject.
  for (const secret of ['name', 'tent', 'ring']) {
    schemaProp = 'query'
    const keyHandle = await f.open({ credential: () => secret, onFatal: () => { fatals++ } })
    assert.deepEqual((await keyHandle.listTools()).map(tool => tool.name), ['echo'])
    detail = 'OK'
    assert.equal((await keyHandle.call('echo', {})).content[0].text, 'OK')
    detail = `prefix${secret}suffix`
    await assert.rejects(keyHandle.call('echo', {}), /Managed MCP unavailable/)
    assert.equal(fatals, 0)
    detail = 'clean response'
    assert.equal((await keyHandle.call('echo', {})).content[0].text, 'clean response')
    await keyHandle.release()
  }
  schemaProp = 'keyring'
  const leakPropHandle = await f.open({ credential: () => 'ring', onFatal: () => { fatals++ } })
  await assert.rejects(leakPropHandle.listTools(), /Managed MCP unavailable/)
  schemaProp = 'query'
  await leakPropHandle.release()

  // Short credentials matching optional schema keys or optional response keys still reject,
  // while combinator/child schema branches like anyOf:[{type:'string'},{type:'null'}] keep
  // clean primitive types allowed without letting nested leaks through.
  extraSchema = { anyOf: [{ type: 'string' }, { type: 'null' }] }
  const combinatorClean = await f.open({ credential: () => 'ring', onFatal: () => { fatals++ } })
  assert.deepEqual((await combinatorClean.listTools()).map(tool => tool.name), ['echo'])
  await combinatorClean.release()

  extraSchema = { anyOf: [{ type: 'string', description: 'leaked ring' }, { type: 'null' }] }
  const combinatorLeak = await f.open({ credential: () => 'ring', onFatal: () => { fatals++ } })
  await assert.rejects(combinatorLeak.listTools(), /Managed MCP unavailable/)
  await combinatorLeak.release()

  extraSchema = { anyOf: [{ type: 'string' }] }
  const combinatorKeyLeak = await f.open({ credential: () => 'anyOf', onFatal: () => { fatals++ } })
  await assert.rejects(combinatorKeyLeak.listTools(), /Managed MCP unavailable/)
  await combinatorKeyLeak.release()

  extraSchema = { title: 'ok' }
  const optSchemaShort = await f.open({ credential: () => 'title', onFatal: () => { fatals++ } })
  await assert.rejects(optSchemaShort.listTools(), /Managed MCP unavailable/)
  extraSchema = {}
  await optSchemaShort.release()

  extraResult = { structuredContent: { ok: true } }
  const optRespShort = await f.open({ credential: () => 'struct', onFatal: () => { fatals++ } })
  detail = 'clean'
  await assert.rejects(optRespShort.call('echo', {}), /Managed MCP unavailable/)
  extraResult = {}
  assert.equal(fatals, 0)
  await optRespShort.release()

  // Full >= 8-char credentials NEVER exempt optional MCP response keys or JSON Schema keys.
  extraResult = { structuredContent: { ok: true } }
  const fullRespKey = await f.open({ credential: () => 'structuredContent', onFatal: () => { fatals++ } })
  detail = 'clean'
  await assert.rejects(fullRespKey.call('echo', {}), /Managed MCP unavailable/)
  extraResult = {}
  assert.equal(fatals, 1)

  extraSchema = { additionalProperties: false }
  const fullSchemaKey = await f.open({ credential: () => 'additionalProperties', onFatal: () => { fatals++ } })
  await assert.rejects(fullSchemaKey.listTools(), /Managed MCP unavailable/)
  extraSchema = {}
  await fullSchemaKey.release()

  // >= 8-char secret reflection triggers fatal release.
  const full = await f.open({ credential: () => 'super-secret-value', onFatal: () => { fatals++ } })
  detail = 'echo:super-secret-value'
  await assert.rejects(full.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(fatals, 2)
  detail = 'cannot reuse'
  await assert.rejects(full.call('echo', {}), /Managed MCP unavailable/)
})

test('transient session-policy denial rejects one call without tearing down the shared handle', async t => {
  const { server } = await endpoint(t)
  const f = await fixture(t, server)
  let fatals = 0
  const handle = await f.open({ onFatal: () => { fatals++ } })
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  f.policy.isolated = false
  f.policy.session.readOnly = true
  f.policy.session.hardAllowed = false
  await assert.rejects(handle.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(fatals, 0, 'reversible session-policy denial must not trigger fatal teardown')
  f.policy.isolated = true
  f.policy.session.readOnly = false
  f.policy.session.hardAllowed = true
  assert.equal((await handle.call('echo', {})).content[0].text, 'remote')
  await handle.release()
})

test('sibling Bot generation bump during mountAccess retries cleanly without tearing down healthy mount', async t => {
  const { server } = await endpoint(t)
  const f = await fixture(t, server)
  let fatals = 0
  let bumped = false
  const origResolve = f.store.resolveComponent.bind(f.store)
  const origList = f.store.list.bind(f.store)
  const [initialRecord] = await origList()
  let liveGeneration = initialRecord.generation
  const handle = await f.open({
    onFatal: () => { fatals++ },
    facts: () => ({
      session: { ...f.policy.session },
      enabled: f.policy.enabled,
      terminated: f.policy.terminated,
      subject: f.policy.subject,
      isolated: f.policy.isolated,
      requestGeneration: liveGeneration,
    }),
  })
  // Simulate a sibling Bot grant commit bumping generation from G to G+1 between
  // resolveComponent() and store.list() on the first attempt of a call.
  f.store.resolveComponent = async (...args) => {
    const res = await origResolve(...args)
    if (!bumped) {
      bumped = true
      const records = await origList()
      const current = records.find(r => r.sourceId === initialRecord.sourceId)
      const nextGen = current.generation + 1
      await f.store.setGrants({
        sourceId: current.sourceId,
        expectedGeneration: current.generation,
        grants: current.grants.map(g => ({ ...g, generation: nextGen })),
      })
      liveGeneration = nextGen
    }
    return res
  }
  const reply = await handle.call('echo', {})
  assert.equal(reply.content[0].text, 'remote')
  assert.equal(fatals, 0, 'benign sibling generation bump must not trigger fatal teardown')
  await handle.release()
})
