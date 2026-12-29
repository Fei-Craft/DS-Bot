import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { createServer, Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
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

async function fixture(t, server, operations = ['tools/list', 'tools/call:echo'], stdioField = 'MY_TOKEN') {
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
    field: server.type === 'stdio' ? stdioField : 'Authorization' }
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
  return { open, regrant, input, reads, key, policy, signal, revoke, root, store, directory: join(root, record.snapshot) }
}

async function endpoint(t, redirect) {
  const requests = []
  const service = createServer(async (req, res) => {
    if (req.method !== 'POST') return res.writeHead(405).end()
    let body = ''
    for await (const chunk of req) body += chunk
    const rpc = JSON.parse(body)
    requests.push({ method: rpc.method, auth: req.headers.authorization, literal: req.headers['x-test'], url: req.url })
    if (redirect) return res.writeHead(307, { location: redirect }).end()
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

test('stdio creates a missing data working directory only after approval and rejects linked ancestors', async t => {
  const f = await fixture(t, { type: 'stdio', command: 'node', cwd: '${PLUGIN_DATA}/work/deep' })
  const work = join(f.input.dataDirectory, 'work')
  await assert.rejects(f.open({ approve: () => false }))
  await assert.rejects(stat(work), { code: 'ENOENT' })
  await symlink(f.directory, work, 'junction')
  await assert.rejects(f.open())
  await rm(work)
  let launched
  const Config = Object.assign(config => { launched = config.cwd; return config }, {
    '~standard': { validate: value => ({ value }) },
  })
  await f.open({ load: async () => ({ Config, apply() {} }) })
  assert.equal(launched, join(work, 'deep'))
  assert.ok((await stat(launched)).isDirectory())
})

test('cancellation during final configuration prevents client startup', async t => {
  const f = await fixture(t, { type: 'stdio', command: 'node' })
  let started = false
  const Config = Object.assign(config => {
    f.signal.abort()
    return config
  }, { '~standard': { validate: value => ({ value }) } })
  await assert.rejects(f.open({ load: async () => ({ Config, apply() { started = true } }) }))
  assert.equal(started, false)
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

test('describe rejects connector bindings before granting a managed HTTP server', async t => {
  const { server } = await endpoint(t)
  const { input, store } = await fixture(t, server)
  await assert.rejects(describeManagedMcp(store, input.request.component, input.dataDirectory,
    { ...input.binding, kind: 'connector' }), /Managed MCP unavailable/)
})

test('an ambient environment name does not conflict with a stdio secret binding', async t => {
  const previous = process.env.my_token
  process.env.my_token = 'ambient'
  t.after(() => {
    if (previous === undefined) delete process.env.my_token
    else process.env.my_token = previous
  })
  await fixture(t, { type: 'stdio', command: 'node' })
  await assert.rejects(fixture(t, { type: 'stdio', command: 'node', env: { my_token: '' } }), /Unsafe MCP environment|Conflicting MCP binding/)
})

for (const lower of [false, true]) test(`Windows delivers a secret with an ambient ${lower ? 'lowercase' : 'uppercase'} alias`, { skip: process.platform !== 'win32' }, async t => {
  const suffix = randomUUID().replaceAll('-', '')
  const name = lower ? 'mcp_alias_' + suffix : 'MCP_ALIAS_' + suffix.toUpperCase()
  const field = lower ? name.toUpperCase() : name.toLowerCase()
  process.env[name] = 'ambient-fixture'
  t.after(() => { delete process.env[name] })
  const script = `const reply = ${reply.toString()};
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const rpc = JSON.parse(line)
      const bound = process.env.${name} === 'selected-fixture' && process.env.${field} === 'selected-fixture'
      if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, String(bound))))
    })`
  const f = await fixture(t, { type: 'stdio', command: 'node', env: { [field]: '' }, args: ['-e', script] }, undefined, field)
  let env
  const Config = Object.assign(options => { env = options.env; return client.Config(options) }, { '~standard': client.Config['~standard'] })
  const handle = await f.open({ credential: () => 'selected-fixture', load: async () => ({ ...client, Config }) })
  assert.equal((await handle.call('echo', {})).content[0].text, 'true')
  assert.equal(process.env[name], 'ambient-fixture')
  await handle.release()
  await assert.rejects(handle.call('echo', {}))
  for (const spelling of [name, field]) assert.ok(!env[spelling])
  assert.equal(process.env[name], 'ambient-fixture')
})

test('stdio uses the desktop Node wrapper only in a known run-as-Node host', async t => {
  const script = `const reply = ${reply.toString()};
    require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
      const rpc = JSON.parse(line)
      if (rpc.id !== undefined) console.log(JSON.stringify(reply(rpc, JSON.stringify({ ok: 'desktop', electron: process.env.ELECTRON_RUN_AS_NODE ?? null }))))
    });`
  const f = await fixture(t, { type: 'stdio', command: 'node', args: ['-e', script] })
  const alias = f.input.dataDirectory + '-alias'
  await symlink(join(f.input.dataDirectory, '..'), alias, 'junction')
  const throughAlias = { ...f.input, dataDirectory: join(alias, 'data') }
  const previous = Object.getOwnPropertyDescriptor(process.versions, 'electron')
  const { DS_BOT_OFFICE_NODE: node, ELECTRON_RUN_AS_NODE: runAsNode } = process.env
  t.after(() => {
    if (previous) Object.defineProperty(process.versions, 'electron', previous)
    else delete process.versions.electron
    if (node === undefined) delete process.env.DS_BOT_OFFICE_NODE
    else process.env.DS_BOT_OFFICE_NODE = node
    if (runAsNode === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = runAsNode
  })
  Object.defineProperty(process.versions, 'electron', { value: 'test', configurable: true })
  delete process.env.DS_BOT_OFFICE_NODE
  delete process.env.ELECTRON_RUN_AS_NODE
  await assert.rejects(f.open({}, throughAlias), /Managed MCP unavailable/)
  process.env.ELECTRON_RUN_AS_NODE = '1'
  const handle = await f.open({}, throughAlias)
  assert.deepEqual(JSON.parse((await handle.call('echo', {})).content[0].text), { ok: 'desktop', electron: null })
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

test('a failed release can be retried while the handle remains revoked', async t => {
  const { server } = await endpoint(t)
  const f = await fixture(t, server)
  const handle = await f.open()
  const close = Server.prototype.close
  t.mock.method(Server.prototype, 'close', function (...args) {
    close.apply(this, args)
    throw new Error('close failed')
  }, { times: 1 })
  await assert.rejects(handle.release(), /Managed MCP unavailable/)
  await assert.rejects(handle.call('echo', {}))
  await handle.release()
  await handle.release()
})

test('fresh grants reconnect while old requests and live handles remain stale', async t => {
  const { server, requests } = await endpoint(t)
  const f = await fixture(t, server)
  let invalidated = 0
  const old = await f.open({ onFatal: () => { invalidated++ } })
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
  assert.equal(invalidated, 1)
  assert.equal(requests.length, count)
  assert.equal(f.reads.length, 2)
  assert.equal((await next.call('echo', {})).content[0].text, 'remote')
})

test('short bound credentials reject embedded and encoded leaks without tearing down shared handles, while full leaks release', async t => {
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
  // 3-char credential blocks both embedded and standalone reflection without tearing down the handle.
  const shortHandle = await f.open({ credential: () => 'dev', onFatal: () => { fatals++ } })
  assert.equal((await shortHandle.call('echo', {})).content[0].text, 'unrelated output')
  detail = 'xdevx'
  await assert.rejects(shortHandle.call('echo', {}), /Managed MCP unavailable/)
  detail = 'token=dev'
  await assert.rejects(shortHandle.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(fatals, 0)
  detail = 'still healthy'
  assert.equal((await shortHandle.call('echo', {})).content[0].text, 'still healthy')
  await shortHandle.release()

  // 4-char credential (secret store minimum) blocks embedded, URL-encoded, and base64 forms without releasing.
  const fourHandle = await f.open({ credential: () => 's3cr', onFatal: () => { fatals++ } })
  detail = 'prefixs3crsuffix'
  await assert.rejects(fourHandle.call('echo', {}), /Managed MCP unavailable/)
  detail = Buffer.from('s3cr', 'utf8').toString('base64')
  await assert.rejects(fourHandle.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(fatals, 0)
  detail = 'ok after short reject'
  assert.equal((await fourHandle.call('echo', {})).content[0].text, 'ok after short reject')
  await fourHandle.release()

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
    detail = 'clean output'
    assert.equal((await keyHandle.call('echo', {})).content[0].text, 'clean output')
    await keyHandle.release()
  }
  // A server-controlled JSON Schema property name containing the credential IS caught.
  schemaProp = 'keyring'
  const leakPropHandle = await f.open({ credential: () => 'ring', onFatal: () => { fatals++ } })
  await assert.rejects(leakPropHandle.listTools(), /Managed MCP unavailable/)
  schemaProp = 'query'
  await leakPropHandle.release()

  // Short credentials matching optional schema keys or optional response keys still reject.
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

  // >= 8-char credential reflection tears down the shared handle via onFatal.
  const fullHandle = await f.open({ credential: () => 'super-secret-value', onFatal: () => { fatals++ } })
  detail = 'leakedsuper-secret-value!'
  await assert.rejects(fullHandle.call('echo', {}), /Managed MCP unavailable/)
  assert.equal(fatals, 2)
  detail = 'cannot reuse released handle'
  await assert.rejects(fullHandle.call('echo', {}), /Managed MCP unavailable/)
})
