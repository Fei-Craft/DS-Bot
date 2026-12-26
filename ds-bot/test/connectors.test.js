import assert from 'node:assert/strict'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { apply, createRuntime } from '../index.js'
import { signIn } from '../src/host/connectors/index.js'
import { fakeContext } from './fake-ctx.js'

const fresh = () => `ghp_${randomBytes(16).toString('hex')}`
const answer = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body })

test('signIn asks GitHub who owns the token', async () => {
  const token = fresh()
  let seen
  const user = await signIn(token, { api: 'https://gh.test/', fetch: async (url, init) => { seen = { url, init }; return answer(200, { login: 'octo' }) } })
  assert.deepEqual(user, { login: 'octo' })
  assert.equal(seen.url, 'https://gh.test/user')
  assert.equal(seen.init.headers.Authorization, `Bearer ${token}`)
  await assert.rejects(signIn(token, { fetch: async () => answer(401, {}) }), /did not accept/)
  await assert.rejects(signIn(token, { fetch: async () => answer(500, {}) }), /GitHub answered 500/)
  await assert.rejects(signIn(token, { fetch: async () => { throw new Error(`boom ${token}`) } }), /^Error: Could not reach GitHub$/)
})

const TEAM = {
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {},
  exchanges: [],
  exchangeTurns: {},
  questions: {},
}

const teamHome = () => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-connectors-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify(TEAM))
  return home
}

// A loader that hands out a fake MCP client and records each mount.
function setup({ fail = false, github = { api: 'https://gh.test' } } = {}) {
  const home = teamHome()
  const mounts = []
  const plugin = { name: 'mcp-client', apply() {} }
  const loader = {
    import: async name => { assert.equal(name, '@deepseek-ai/dsh-mcp-client'); return { default: plugin } },
    unwrapExports: exports => exports.default,
  }
  const ctx = fakeContext({ services: { loader } })
  ctx.plugin = (given, config) => {
    assert.equal(given, plugin)
    const mount = { config, disposed: false }
    mounts.push(mount)
    return {
      await: async () => { if (fail) throw new Error(`refused ${config.headers.Authorization}`) },
      dispose: () => { mount.disposed = true },
    }
  }
  capture(ctx)
  const rt = createRuntime(ctx, { home, github })
  return { ctx, home, mounts, rt }
}

function capture(ctx) {
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (route) => { ctx.route = route; return register(route) }
}

// Calls the /api/bot route the way the client does.
async function call(ctx, endpoint, payload) {
  const response = await ctx.route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))
  return response.json()
}

test('approved DS Bot bug reports honor GitHub access and post only to the fixed repository', async (t) => {
  const { ctx, home, rt } = setup({ github: {} })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const token = fresh()
  let status = 201
  const writes = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (url === 'https://api.github.com/user') return answer(200, { login: 'octo' })
    writes.push({ url, init })
    return answer(status, { number: 42 })
  })
  const draft = { title: 'Reload fails', body: 'Steps to reproduce' }
  await rt.load()
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  await call(ctx, 'connector-connect', { id: 'github', token })
  const github = rt.state.connectors.github
  github.offFor = ['m1']
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  github.offFor = []
  github.readOnly = true
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  github.readOnly = false
  rt.connectorsInternals.statuses.set('github', { state: 'needs-sign-in' })
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  rt.connectorsInternals.statuses.delete('github')
  assert.equal(writes.length, 0)

  assert.equal(await rt.publishDsBotIssue('m1', draft), 'https://github.com/Fei-Craft/DS-Bot/issues/42')
  assert.equal(writes.length, 1)
  assert.equal(writes[0].url, 'https://api.github.com/repos/Fei-Craft/DS-Bot/issues')
  assert.equal(writes[0].init.method, 'POST')
  assert.equal(writes[0].init.redirect, 'error')
  assert.equal(writes[0].init.headers.Authorization, `Bearer ${token}`)
  assert.deepEqual(JSON.parse(writes[0].init.body), { ...draft, labels: ['bug'] })
  status = 403
  assert.equal(await rt.publishDsBotIssue('m1', draft), undefined)
  assert.equal(writes.length, 2)
  status = 503
  await assert.rejects(rt.publishDsBotIssue('m1', draft), /Could not confirm/)
  assert.equal(writes.length, 3)
})

test('bug reports never send GitHub connector credentials with an endpoint override', async (t) => {
  const fetch = t.mock.method(globalThis, 'fetch', async () => answer(200, { login: 'octo' }))
  for (const github of [
    { api: 'https://gh.test' },
    { endpoints: { accessToken: 'https://gh.test/token' } },
    { url: 'https://gh.test/mcp' },
  ]) {
    const { ctx, home, rt } = setup({ github })
    t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
    const connection = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
    assert.equal(connection.ok, true)
    const callsBeforePublish = fetch.mock.callCount()
    assert.equal(await rt.publishDsBotIssue('m1', { title: 'Reload fails', body: 'Steps to reproduce' }), undefined)
    assert.equal(fetch.mock.callCount(), callsBeforePublish)
  }
})

test('connecting saves the token, kept out of every Bot shell, and mounts GitHub MCP; disconnecting undoes both', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const token = fresh()

  const before = await call(ctx, 'state', {})
  assert.equal(before.value.connectors.connectors.find(r => r.id === 'github').state, 'off')

  const connected = await call(ctx, 'connector-connect', { id: 'github', token: ` ${token} ` })
  assert.equal(connected.ok, true, JSON.stringify(connected))
  const gh = connected.value.connectors.find(r => r.id === 'github'); assert.equal(gh.state, 'ready'); assert.equal(gh.account, 'octo')
  assert.equal(mounts.length, 1)
  // The mount points at the local gateway; the token never reaches its config.
  assert.equal(mounts[0].config.transport, 'streamable-http')
  assert.equal(mounts[0].config.serverName, 'github')
  assert.match(mounts[0].config.url, /^http:\/\/127\.0\.0\.1:\d+\/c\/github$/)
  assert.ok(!JSON.stringify(mounts[0].config).includes(token))
  assert.match(mounts[0].config.headers.Authorization, /^Bearer /)
  assert.ok(!mounts[0].config.headers.Authorization.includes(token))
  const state = await call(ctx, 'state', {})
  assert.deepEqual(state.value.secrets.map(secret => [secret.name, secret.scope]), [['GITHUB_TOKEN', []]])
  assert.ok(!JSON.stringify(state).includes(token))
  assert.ok(!readFileSync(join(home, 'state.json'), 'utf8').includes(token))

  const off = await call(ctx, 'connector-disconnect', { id: 'github' })
  assert.equal(off.value.connectors.find(r => r.id === 'github').state, 'off')
  assert.equal(mounts[0].disposed, true)
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
})

test('a token GitHub refuses is not saved', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(401, {})
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const result = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  assert.equal(result.ok, false)
  assert.match(result.error.message, /did not accept/)
  assert.equal(mounts.length, 0)
  assert.deepEqual((await call(ctx, 'state', {})).value.secrets, [])
})

test('a failed MCP connection shows the error without the token, and Try again mounts again', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, mounts } = setup({ fail: true })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const token = fresh()
  const result = await call(ctx, 'connector-connect', { id: 'github', token })
  const github = result.value.connectors.find(r => r.id === 'github')
  assert.equal(github.state, 'error')
  assert.ok(!github.error.includes(token), github.error)
  // The mount authenticates to the gateway with a nonce, so no secret is in the error.
  assert.match(github.error, /refused/)
  await call(ctx, 'connector-retry', { id: 'github' })
  assert.equal(mounts.length, 2)
})

test('deleting GITHUB_TOKEN on the Secrets page unmounts GitHub', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  globalThis.fetch = async () => answer(200, { login: 'octo' })
  const { ctx, home, mounts } = setup()
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  await call(ctx, 'secret-delete', { name: 'GITHUB_TOKEN' })
  const state = await call(ctx, 'state', {})
  assert.equal(mounts[0].disposed, true)
  assert.equal(state.value.connectors.connectors.find(r => r.id === 'github').state, 'off')
})

test('github: false hides only the GitHub connector', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  capture(ctx)
  apply(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const rows = (await call(ctx, 'state', {})).value.connectors.connectors
  assert.equal(rows.find(row => row.id === 'github'), undefined)
  assert.ok(rows.length > 0)
})

test('a GitHub address without https refuses to send the token', async (t) => {
  const realFetch = globalThis.fetch
  t.after(() => { globalThis.fetch = realFetch })
  let asked = false
  globalThis.fetch = async () => { asked = true; return answer(200, { login: 'octo' }) }
  const { ctx, home, mounts } = setup({ github: { url: 'http://mcp.test/', api: 'https://gh.test' } })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }) })
  const refused = await call(ctx, 'connector-connect', { id: 'github', token: fresh() })
  assert.equal(refused.ok, false)
  assert.match(refused.error.message, /https/)
  assert.equal(asked, false)
  assert.equal(mounts.length, 0)
})

test('connectors startup load failure warns without unhandledRejection and registers teardown drain', async (t) => {
  const { install: installConnectors } = await import('../src/host/connectors/index.js')
  const leaks = []
  const onRejection = (error) => { leaks.push(error) }
  process.on('unhandledRejection', onRejection)
  t.after(() => process.off('unhandledRejection', onRejection))

  const home = teamHome()
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  const warnings = []
  const drains = []
  const ctx = fakeContext()
  const rt = {
    ctx,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: {}, connectorRequests: {} },
    load: async () => { throw new Error('disk load failed') },
    loadSecrets: async () => {},
    secretValue: () => undefined,
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: (...args) => warnings.push(args.join(' ')),
    teamTools: [],
    registerShutdownDrain: (fn) => {
      drains.push(fn)
      return () => {
        const idx = drains.indexOf(fn)
        if (idx !== -1) drains.splice(idx, 1)
      }
    },
  }
  installConnectors(rt)
  await new Promise(resolve => setTimeout(resolve, 30))

  assert.deepEqual(leaks, [], 'startup load failure must not leak unhandledRejection')
  assert.ok(warnings.some(line => line.includes('connectors startup failed') && line.includes('disk load failed')), JSON.stringify(warnings))
  assert.equal(drains.length, 1, 'connectors registers its shutdown drain with store')

  await ctx.dispose()
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(drains.length, 0, 'connectors unregisters its shutdown drain after teardown settles')
})

test('connectors shutdown during in-flight startup load or reconcile never leaks a live HTTP gateway listener', async (t) => {
  const { install: installConnectors } = await import('../src/host/connectors/index.js')
  const home = teamHome()
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5 }))

  // 1) Dispose while startup rt.load() is still pending, then let rt.load() resolve:
  //    sync()/reconcile()/gateway() must NOT bind a gateway or mount after stop.
  const loadGate = Promise.withResolvers()
  const mounts1 = []
  const plugin = { name: 'mcp-client', apply() {} }
  const loader1 = {
    import: async () => ({ default: plugin }),
    unwrapExports: exports => exports.default,
  }
  const ctx1 = fakeContext({ services: { loader: loader1 } })
  ctx1.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    mounts1.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt1 = {
    ctx: ctx1,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: () => loadGate.promise,
    loadSecrets: async () => {},
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: () => {},
    teamTools: [],
  }
  installConnectors(rt1)
  await ctx1.dispose()
  loadGate.resolve()
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(rt1.connectorsInternals.gateways.gw, null, 'stopped connectors must not create/bind a gateway when delayed rt.load resolves')
  assert.equal(mounts1.length, 0, 'stopped connectors must not mount MCP plugins after dispose')
  await rt1.connectorsInternals.sync(true)
  assert.equal(rt1.connectorsInternals.gateways.gw, null, 'post-shutdown sync() must remain a no-op')

  // 2) Dispose while reconcile() is mid-flight (inside resolveExternalForBot, right before mountOne -> gateway()):
  //    stopConnectors() must await queue unwind and leave zero bound gateways or live mounts.
  const secretGate = Promise.withResolvers()
  const enteredResolve = Promise.withResolvers()
  const mounts2 = []
  const ctx2 = fakeContext({ services: { loader: loader1 } })
  ctx2.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    mounts2.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt2 = {
    ctx: ctx2,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: async () => {},
    loadSecrets: async () => {},
    resolveExternalForBot: async () => {
      enteredResolve.resolve()
      await secretGate.promise
    },
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: () => {},
    teamTools: [],
  }
  installConnectors(rt2)
  await enteredResolve.promise
  const disposing = ctx2.dispose()
  secretGate.resolve()
  await disposing
  assert.equal(rt2.connectorsInternals.gateways.gw, null, 'no HTTP gateway remains bound after shutdown during mid-flight reconcile')
  assert.equal(rt2.connectorsInternals.mounts.size, 0, 'no mounts remain after shutdown during mid-flight reconcile')
  assert.equal(mounts2.filter(m => !m.disposed).length, 0, 'every started mount is disposed')

  // 3) Dispose right after gateway().listen() bound a real loopback HTTP port while loadMcpPlugin()
  //    is still awaiting: verify the real TCP socket is closed and refuses connections after dispose.
  const importGate = Promise.withResolvers()
  const enteredImport = Promise.withResolvers()
  const mounts3 = []
  const loader3 = {
    import: async () => {
      enteredImport.resolve()
      await importGate.promise
      return { default: plugin }
    },
    unwrapExports: exports => exports.default,
  }
  const ctx3 = fakeContext({ services: { loader: loader3 } })
  ctx3.plugin = (_given, config) => {
    const mount = { config, disposed: false }
    mounts3.push(mount)
    return { await: async () => {}, dispose: () => { mount.disposed = true } }
  }
  const rt3 = {
    ctx: ctx3,
    config: {},
    home,
    state: { bots: {}, rooms: {}, connectors: { github: { account: 'octo', connectedAt: 1 } }, connectorRequests: {} },
    load: async () => {},
    loadSecrets: async () => {},
    secretValue: name => (name === 'GITHUB_TOKEN' ? fresh() : undefined),
    redactSecrets: value => value,
    readOnly: () => undefined,
    warn: () => {},
    teamTools: [],
  }
  installConnectors(rt3)
  await enteredImport.promise
  assert.ok(rt3.connectorsInternals.gateways.gw, 'gateway bound before loadMcpPlugin settled')
  const boundUrl = rt3.connectorsInternals.gateways.gw.urlFor('github')
  const disposing3 = ctx3.dispose()
  importGate.resolve()
  await disposing3
  assert.equal(rt3.connectorsInternals.gateways.gw, null, 'gateway reference cleared after dispose')
  assert.equal(mounts3.length, 0, 'late loadMcpPlugin resolution after stop does not mount plugin')
  await assert.rejects(fetch(boundUrl), 'bound gateway HTTP listener must be closed and refuse connections')
})
