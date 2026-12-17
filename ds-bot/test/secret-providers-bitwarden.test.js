import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync, existsSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { isComputerOnlyEndpoint, isTeamEndpoint } from '../src/shared/remote-endpoints.js'
import { createBitwardenDriver, isBitwardenReference, parseBitwardenReference, validateBitwardenConfig } from '../src/host/secret-providers/bitwarden.js'
import { createProviderRegistry } from '../src/host/secret-providers/registry.js'
import { createSecretResolver } from '../src/host/secret-providers/resolver.js'
import { fakeContext } from './fake-ctx.js'

const fresh = () => `bwval-${Math.random().toString(36).slice(2)}-${Date.now()}`

function writeFakeCli(dir, kind) {
  const statePath = join(dir, `${kind}-state.json`)
  const logPath = join(dir, `${kind}-calls.jsonl`)
  const jsPath = join(dir, `fake-${kind}.mjs`)
  writeFileSync(statePath, JSON.stringify({
    status: 'unlocked',
    serverUrl: 'https://vault.example.com',
    sessionKey: 'fake-session-key',
    masterPassword: 'fake-master-pass',
    items: [],
    totp: {},
    hangMs: 0,
  }))
  writeFileSync(jsPath, `
import { appendFileSync, readFileSync } from 'node:fs'

const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, 'utf8'))
const args = process.argv.slice(2)
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, masterEnv: process.env.DS_BOT_BW_MASTER_PASSWORD === state.masterPassword }) + '\\n')
if (state.hangMs > 0) await new Promise(resolve => setTimeout(resolve, state.hangMs))

if (args.includes('--version')) { process.stdout.write('2026.1.0\\n'); process.exit(0) }
const cmd = args[0]
const isRbw = ${kind === 'rbw'}
const flag = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined }
const session = flag('--session') ?? process.env.BW_SESSION ?? ''
const unlocked = isRbw ? state.status === 'unlocked' : (state.status === 'unlocked' || (state.status === 'locked' && session === state.sessionKey))

if (cmd === 'status') {
  if (state.badStatus) { process.stdout.write('not json at all'); process.exit(0) }
  let status = state.status
  if (!isRbw) {
    if (state.status === 'unlocked' && session !== state.sessionKey) status = 'locked'
    if (state.status === 'locked' && session === state.sessionKey) status = 'unlocked'
  }
  process.stdout.write(JSON.stringify({ status, serverUrl: state.serverUrl }))
  process.exit(0)
}
if (cmd === 'list') {
  if (!unlocked) { process.stderr.write('locked'); process.exit(1) }
  process.stdout.write(JSON.stringify(state.items))
  process.exit(0)
}
if (cmd === 'get') {
  if (!unlocked) process.exit(1)
  const id = args[1] === 'totp' ? args[2] : args[1]
  const field = args[1] === 'totp' ? 'totp' : flag('--field')
  if (field !== 'totp') process.exit(1)
  const value = state.totp[id]
  if (value === undefined) process.exit(1)
  process.stdout.write(String(value)); process.exit(0)
}
if (cmd === 'unlock') {
  const name = flag('--passwordenv')
  const supplied = name ? process.env[name] : undefined
  if (supplied === state.masterPassword) { process.stdout.write(state.sessionKey); process.exit(0) }
  process.stderr.write('bad master'); process.exit(1)
}
process.stderr.write('unknown ' + args.join(' ')); process.exit(2)
`)
  const scriptPath = join(dir, process.platform === 'win32' ? `fake-${kind}.cmd` : `fake-${kind}`)
  if (process.platform === 'win32') writeFileSync(scriptPath, `@echo off\r\n"${process.execPath}" "${jsPath}" %*\r\n`)
  else writeFileSync(scriptPath, `#!/bin/sh\nexec "${process.execPath}" "${jsPath}" "$@"\n`)
  const calls = () => {
    if (!existsSync(logPath)) return []
    return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  }
  const setState = patch => {
    const cur = JSON.parse(readFileSync(statePath, 'utf8'))
    writeFileSync(statePath, JSON.stringify({ ...cur, ...patch }))
  }
  return { bin: process.execPath, binArgs: [jsPath], statePath, logPath, calls, setState }
}

function bwItems() {
  const secret = fresh()
  return {
    secret,
    items: [
      {
        id: '11111111-1111-4111-8111-111111111111',
        name: 'My Vault Item',
        notes: 'multi\nline note',
        login: {
          username: 'alice@example.com',
          'password': secret,
          totp: 'SEED_MUST_NOT_LEAK',
          uris: [{ uri: 'https://vault.example.com/login' }],
        },
        fields: [{ name: 'custom field', value: 'custom-value' }, { name: 'empty', value: '' }],
      },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Duplicate', login: { username: 'one' } },
      { id: '33333333-3333-4333-8333-333333333333', name: 'Duplicate', login: { username: 'two' } },
    ],
    totp: { '11111111-1111-4111-8111-111111111111': '123456' },
  }
}

test('Bitwarden references accept canonical names/UUIDs and reject unsafe or ambiguous spellings', () => {
  for (const good of [
    'bw://item/password',
    'bw://item/username',
    'bw://item/notes',
    'bw://item/uri',
    'bw://item/totp',
    'bw://item/field/custom%20field',
    'bw://My%20Vault%20Item/username',
    'bw://%E6%B5%8B%E8%AF%95%E6%9D%A1%E7%9B%AE/username',
    'bw://123e4567-e89b-12d3-a456-426614174000/username',
    'bw://My.Item_1/username',
  ]) assert.equal(isBitwardenReference(good), true, good)
  for (const bad of [
    '', 'bw://', 'bw://item', 'bw://item/', 'bw:///username',
    'op://vault/item/field', 'bw://../username', 'bw://item%2Fname/username',
    'bw://item%0A/username', 'bw://item%00/username', 'bw://item;rm/username',
    'bw://item%24whoami/username', 'bw://-item/username', 'bw://item%2520name/username',
    'bw://item/field/', 'bw://item/field/a/b', 'bw://item/username/extra',
    'bw://item/field/..', 'bw://' + 'a'.repeat(507) + '/username',
  ]) assert.equal(isBitwardenReference(bad), false, bad)
  assert.deepEqual(parseBitwardenReference('bw://My%20Item/field/Account%20ID'), { item: 'My Item', field: 'Account ID', custom: true })
})

test('Bitwarden config validation accepts only auto/bw/rbw and a normalized https server URL', () => {
  assert.deepEqual(validateBitwardenConfig(undefined), { backend: 'auto' })
  assert.deepEqual(validateBitwardenConfig({ backend: 'bw' }), { backend: 'bw' })
  assert.deepEqual(validateBitwardenConfig({ backend: 'rbw', serverUrl: 'https://Vault.Example.com:443/base/' }), { backend: 'rbw', serverUrl: 'https://vault.example.com/base' })
  assert.throws(() => validateBitwardenConfig({ backend: 'nope' }))
  for (const url of ['http://vault.example.com', 'https://user:pw@vault.example.com', 'https://vault.example.com/?q=1', 'https://vault.example.com/#f', 'not a url']) {
    assert.throws(() => validateBitwardenConfig({ serverUrl: url }), url)
  }
})

test('Bitwarden driver reads all built-in and custom fields in one list call, and never returns the TOTP seed', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-read-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = writeFakeCli(dir, 'bw')
  const { secret, items, totp } = bwItems()
  fake.setState({ items, totp })
  const driver = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: 'fake-session-key' } })
  assert.equal((await driver.status({ backend: 'bw' })).state, 'ready')

  const refs = [
    'bw://My%20Vault%20Item/password',
    'bw://My%20Vault%20Item/username',
    'bw://My%20Vault%20Item/notes',
    'bw://My%20Vault%20Item/uri',
    'bw://My%20Vault%20Item/field/custom%20field',
    'bw://11111111-1111-4111-8111-111111111111/totp',
  ]
  const out = await driver.readBatch({ backend: 'bw' }, refs)
  assert.equal(out.get(refs[0]).value, secret)
  assert.equal(out.get(refs[1]).value, 'alice@example.com')
  assert.equal(out.get(refs[2]).value, 'multi\nline note')
  assert.equal(out.get(refs[3]).value, 'https://vault.example.com/login')
  assert.equal(out.get(refs[4]).value, 'custom-value')
  assert.equal(out.get(refs[5]).value, '123456')
  for (const value of out.values()) assert.notEqual(JSON.stringify(value), 'SEED_MUST_NOT_LEAK')
  const listCalls = fake.calls().filter(call => call.args[0] === 'list')
  assert.equal(listCalls.length, 1, 'whole batch uses one list items call')
  assert.equal(listCalls[0].args.includes('--session'), false)
  assert.equal(fake.calls().some(call => call.args.includes('fake-session-key')), false, 'session key must never be in argv')
})

test('Bitwarden driver fails explicitly for missing, ambiguous and missing fields', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-errors-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = writeFakeCli(dir, 'bw')
  const { items, totp } = bwItems()
  fake.setState({ items, totp })
  const driver = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: 'fake-session-key' } })
  const out = await driver.readBatch({ backend: 'bw' }, [
    'bw://no%20such%20item/username',
    'bw://Duplicate/username',
    'bw://My%20Vault%20Item/field/missing',
  ])
  assert.equal(out.get('bw://no%20such%20item/username').error.code, 'BITWARDEN_ITEM_NOT_FOUND')
  assert.equal(out.get('bw://Duplicate/username').error.code, 'BITWARDEN_ITEM_AMBIGUOUS')
  assert.equal(out.get('bw://My%20Vault%20Item/field/missing').error.code, 'BITWARDEN_FIELD_MISSING')
})

test('Bitwarden driver maps the six states and never silently falls back from a chosen backend', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-state-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = writeFakeCli(dir, 'bw')
  const missing = join(dir, 'no-such-bw-binary')
  const locked = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: '' } })
  fake.setState({ status: 'locked' })
  assert.equal((await locked.status({ backend: 'bw' })).state, 'locked')
  fake.setState({ status: 'unauthenticated' })
  assert.equal((await locked.status({ backend: 'bw' })).state, 'unauthenticated')
  fake.setState({ status: 'unlocked' })
  assert.equal((await locked.status({ backend: 'bw' })).state, 'locked', 'an unlocked CLI without a session is still locked')
  const withSession = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: 'fake-session-key' } })
  assert.equal((await withSession.status({ backend: 'bw' })).state, 'ready')
  assert.equal((await withSession.status({ backend: 'bw', serverUrl: 'https://other.example.com' })).state, 'server-mismatch')
  const unmatched = createBitwardenDriver({ bwBin: missing })
  assert.equal((await unmatched.status({ backend: 'bw' })).state, 'unavailable')
  fake.setState({ badStatus: true })
  assert.equal((await withSession.status({ backend: 'bw' })).state, 'error')

  // auto picks bw first; a locked bw never causes an rbw attempt
  fake.setState({ status: 'locked', badStatus: false })
  const auto = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: '' } })
  const s1 = await auto.status({ backend: 'auto' })
  assert.equal(s1.backend, 'bw')
  assert.equal(s1.state, 'locked')
  assert.equal(fake.calls().filter(c => c.args[0] === '--version').length >= 1, true)
})

test('auto falls back to rbw only when bw is unavailable, and a chosen backend is not switched later', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-auto-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rbw = writeFakeCli(dir, 'rbw')
  rbw.setState({ status: 'unlocked' })
  const missing = join(dir, 'missing-bw')
  const auto = createBitwardenDriver({ bwBin: missing, rbwBin: rbw.bin, rbwBinArgs: rbw.binArgs, env: { BW_SESSION: '' } })
  const first = await auto.status({ backend: 'auto' })
  assert.equal(first.backend, 'rbw')
  assert.equal(first.state, 'ready')
  rbw.setState({ items: bwItems().items })
  const viaRbw = await auto.readBatch({ backend: 'auto' }, ['bw://My%20Vault%20Item/username'])
  assert.equal(viaRbw.get('bw://My%20Vault%20Item/username').value, 'alice@example.com')
  rbw.setState({ status: 'locked' })
  const second = await auto.status({ backend: 'auto' })
  assert.equal(second.backend, 'rbw')
  assert.equal(second.state, 'locked')
  const detached = await auto.lock({ backend: 'auto' })
  assert.equal(detached.state, 'locked')
  assert.equal(rbw.calls().some(c => c.args[0] === 'lock'), false, 'ds bot lock must never lock the external rbw daemon')

  const bw = writeFakeCli(dir, 'bw')
  bw.setState({ status: 'locked' })
  const before = rbw.calls().length
  const both = createBitwardenDriver({ bwBin: bw.bin, bwBinArgs: bw.binArgs, rbwBin: rbw.bin, rbwBinArgs: rbw.binArgs, env: { BW_SESSION: '' } })
  const chosen = await both.status({ backend: 'auto' })
  assert.equal(chosen.backend, 'bw')
  assert.equal(chosen.state, 'locked')
  assert.equal(rbw.calls().length, before, 'locked bw must not fall back to rbw')
})

test('Bitwarden unlock uses only the private env, keeps the session in memory, and lock clears it', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-unlock-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = writeFakeCli(dir, 'bw')
  fake.setState({ status: 'locked' })
  const driver = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: '' } })
  assert.equal((await driver.status({ backend: 'bw' })).state, 'locked')
  const unlocked = await driver.unlock({ backend: 'bw' }, 'fake-master-pass')
  assert.equal(unlocked.state, 'ready')
  const unlockCall = fake.calls().find(c => c.args[0] === 'unlock')
  assert.ok(unlockCall)
  assert.equal(unlockCall.masterEnv, true)
  assert.equal(unlockCall.args.includes('fake-master-pass'), false, 'master password must never be in argv')
  assert.equal(JSON.stringify(fake.calls()).includes('fake-master-pass'), false)
  assert.equal(fake.calls().some(call => call.args.includes('fake-session-key')), false, 'session key must never be in argv')
  const locked = await driver.lock({ backend: 'bw' })
  assert.equal(locked.state, 'locked')
  await assert.rejects(() => driver.unlock({ backend: 'bw' }, 'wrong'), err => err.code === 'BITWARDEN_UNLOCK_FAILED')
  driver.dispose()
  assert.equal((await driver.status({ backend: 'bw' })).state, 'unavailable')
})

test('Bitwarden unlock refuses a server mismatch before sending the master password', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-unlock-mismatch-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const fake = writeFakeCli(dir, 'bw')
  fake.setState({ status: 'locked', serverUrl: 'https://vault.example.com' })
  const driver = createBitwardenDriver({ bwBin: fake.bin, bwBinArgs: fake.binArgs, env: { BW_SESSION: '' } })
  const view = await driver.unlock({ backend: 'bw', serverUrl: 'https://other.example.com' }, 'fake-master-pass')
  assert.equal(view.state, 'server-mismatch')
  assert.equal(fake.calls().some(call => call.args[0] === 'unlock'), false, 'master must not be sent to a mismatched server')
  assert.equal(JSON.stringify(fake.calls()).includes('fake-master-pass'), false)
})

test('rbw raw flat item fields work and a numeric totp code is used directly', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-rbw-flat-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const rbw = writeFakeCli(dir, 'rbw')
  rbw.setState({
    status: 'unlocked',
    items: [
      {
        id: 'rbw-flat-1',
        name: 'Flat Item',
        username: 'bob',
        'password': 'flat-secret',
        notes: 'flat notes',
        uris: ['https://vault.example.com/flat'],
        totp: 'SEED_MUST_NOT_LEAK',
        fields: [{ name: 'custom field', value: 'flat-custom' }],
      },
      {
        id: 'rbw-flat-code',
        name: 'Code Item',
        username: 'carol',
        'password': 'code-secret',
        uris: [{ uri: 'https://vault.example.com/code' }],
        totp: '654321',
        fields: [],
      },
    ],
    totp: { 'rbw-flat-1': '999999' },
  })
  const driver = createBitwardenDriver({ rbwBin: rbw.bin, rbwBinArgs: rbw.binArgs, env: { BW_SESSION: '' } })
  const refs = [
    'bw://Flat%20Item/password',
    'bw://Flat%20Item/username',
    'bw://Flat%20Item/notes',
    'bw://Flat%20Item/uri',
    'bw://Flat%20Item/field/custom%20field',
    'bw://Flat%20Item/totp',
    'bw://Code%20Item/totp',
  ]
  const out = await driver.readBatch({ backend: 'rbw' }, refs)
  assert.equal(out.get(refs[0]).value, 'flat-secret')
  assert.equal(out.get(refs[1]).value, 'bob')
  assert.equal(out.get(refs[2]).value, 'flat notes')
  assert.equal(out.get(refs[3]).value, 'https://vault.example.com/flat')
  assert.equal(out.get(refs[4]).value, 'flat-custom')
  assert.equal(out.get(refs[5]).value, '999999')
  assert.equal(out.get(refs[6]).value, '654321')
  assert.equal(JSON.stringify([...out.values()]).includes('SEED_MUST_NOT_LEAK'), false)
})

test('SecretResolver never caches transient TOTP references and aborts in-flight batches on invalidate', async () => {
  let calls = 0
  let sawAbort = false
  const driver = {
    kind: 'mock', label: 'Mock', isReference: r => r.startsWith('mock://'), validateConfig: () => ({}),
    isTransientReference: r => r.endsWith('/totp'),
    readBatch: (cfg, refs, signal) => {
      calls += 1
      if (refs.some(r => r.includes('slow'))) {
        return new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () => { sawAbort = true; reject(Object.assign(new Error('aborted'), { code: 'ABORT_ERR' })) }, { once: true })
        })
      }
      return Promise.resolve(new Map(refs.map(r => [r, `v${calls}-${r}`])))
    },
  }
  const resolver = createSecretResolver({ registry: createProviderRegistry([driver]) })
  const normal = { providerId: 'mock', config: {}, reference: 'mock://item/username' }
  const totp = { providerId: 'mock', config: {}, reference: 'mock://item/totp' }
  const a = await resolver.resolve([normal, totp])
  const b = await resolver.resolve([normal, totp])
  assert.equal(a.get(totp.reference).value, 'v1-mock://item/totp')
  assert.equal(b.get(totp.reference).value, 'v2-mock://item/totp', 'transient value must not be cached')
  assert.equal(resolver.getCached('mock', {}, totp.reference), undefined)
  assert.equal(resolver.getCached('mock', {}, normal.reference).value !== undefined, true)

  const slow = { providerId: 'mock', config: {}, reference: 'mock://slow/token' }
  const p = resolver.resolve([slow])
  await new Promise(resolve => setImmediate(resolve))
  resolver.invalidate('mock')
  const after = await p
  assert.equal(after.get(slow.reference).ok, false)
  assert.equal(sawAbort, true)
})

test('secret-provider endpoints are computer-only, unlock is local-window-only, and lock invalidates cached values', async (t) => {
  for (const ep of ['secret-provider-status', 'secret-provider-unlock', 'secret-provider-lock']) {
    assert.equal(isComputerOnlyEndpoint(ep), true)
    assert.equal(isTeamEndpoint(ep), false)
  }
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-host-'))
  let ctx
  t.after(async () => { await ctx?.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const { secret, items, totp } = bwItems()
  const fake = writeFakeCli(dir, 'bw')
  fake.setState({ status: 'locked', items, totp })
  const home = join(dir, 'home')
  const fs = await import('node:fs')
  fs.mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['m1'], revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Main', instructions: '', createdAt: 1 } },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {},
  }))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [{ name: 'BW_TOKEN', kind: 'external', providerId: 'bitwarden', reference: 'bw://My%20Vault%20Item/password', scope: 'all', createdAt: 1, updatedAt: 1 }],
  }))
  ctx = fakeContext()
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup: () => {} } }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, secretProviders: { bitwarden: { bwBin: fake.bin, bwBinArgs: fake.binArgs } } })
  const call = async (endpoint, payload, url = 'http://localhost/api/bot') => (await route.fetch(new Request(url, { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()

  const st0 = await call('secret-provider-status', {})
  assert.equal(st0.ok, true)
  assert.equal(st0.value.state, 'locked')
  assert.equal(st0.value.providerId, 'bitwarden')
  assert.equal(JSON.stringify(st0).includes('serverUrl'), true)
  assert.equal(JSON.stringify(st0).includes('alice@example.com'), false)

  // a non-loopback request cannot unlock and no master reaches the driver
  const bad = await call('secret-provider-unlock', { masterPassword: 'fake-master-pass' }, 'http://evil.example/api/bot')
  assert.equal(bad.ok, false)
  assert.equal(bad.error.code, 'bot/refused')
  const remote = await rt.channelCall('secret-provider-unlock', { masterPassword: 'fake-master-pass' }, undefined, true)
  assert.equal(remote.ok, false)
  assert.equal(remote.error.code, 'bot/refused')
  await assert.rejects(() => rt.secrets.secretProviderUnlock({ masterPassword: 'fake-master-pass' }), err => err.code === 'bot/refused')
  await assert.rejects(() => rt.secretEndpoint('secret-provider-unlock', { masterPassword: 'fake-master-pass' }), err => err.code === 'bot/refused')

  const unlocked = await call('secret-provider-unlock', { masterPassword: 'fake-master-pass' })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))
  assert.equal(unlocked.value.state, 'ready')
  const before = rt.secrets.externalRefreshVersion('bitwarden').join(':')

  await rt.resolveExternalForBot('m1')
  assert.equal(rt.secretValue('BW_TOKEN'), secret)
  const locked = await call('secret-provider-lock', {})
  assert.equal(locked.ok, true)
  assert.equal(locked.value.state, 'locked')
  assert.equal(rt.secretValue('BW_TOKEN'), undefined)
  assert.equal(rt.redactSecrets(secret), '[secret:BW_TOKEN]')
  assert.notEqual(rt.secrets.externalRefreshVersion('bitwarden').join(':'), before)

  assert.equal((await call('set-prefs', { secretProviders: { bitwarden: { backend: 'nope' } } })).error.code, 'bot/invalid')
  assert.equal((await call('set-prefs', { secretProviders: { bitwarden: { backend: 'bw', serverUrl: 'https://vault.example.com/' } } })).ok, true)
  assert.deepEqual(rt.state.prefs.secretProviders.bitwarden, { backend: 'bw', serverUrl: 'https://vault.example.com' })
})

test('Bitwarden TOTP is delivered through a short-lived cache, expires, and stays redacted', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'dsb-bw-totp-'))
  let ctx
  t.after(async () => { await ctx?.dispose(); rmSync(dir, { recursive: true, force: true }) })
  const { secret, items, totp } = bwItems()
  const fake = writeFakeCli(dir, 'bw')
  fake.setState({ status: 'locked', items, totp })
  const home = join(dir, 'home')
  const fs = await import('node:fs')
  fs.mkdirSync(home, { recursive: true })
  writeFileSync(join(home, 'state.json'), JSON.stringify({
    version: 1, mainBotIds: ['m1'], revision: 1,
    bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Main', instructions: '', createdAt: 1 } },
    rooms: {}, exchanges: [], exchangeTurns: {}, questions: {}, prefs: {},
  }))
  writeFileSync(join(home, 'secrets.json'), JSON.stringify({
    version: 1,
    secrets: [
      { name: 'BW_PASS', kind: 'external', providerId: 'bitwarden', reference: 'bw://My%20Vault%20Item/password', scope: 'all', createdAt: 1, updatedAt: 1 },
      { name: 'BW_TOTP', kind: 'external', providerId: 'bitwarden', reference: 'bw://My%20Vault%20Item/totp', scope: 'all', createdAt: 1, updatedAt: 1 },
    ],
  }))
  ctx = fakeContext()
  ctx.sessionController = { resolveAgent: async () => ({ agent: { session: {}, followup: () => {} } }) }
  ctx.sessions = { flush: async () => {} }
  ctx.workspaceRegistry = { archiveSession: async () => {} }
  ctx.llm.stream = () => (async function* () {})()
  let route
  ctx.connection.fetch.register = (options) => { route = options; return () => {} }
  const rt = createRuntime(ctx, { home, github: false, diagnosticsFile: false, secretProviders: { bitwarden: { bwBin: fake.bin, bwBinArgs: fake.binArgs } } })
  const call = async (endpoint, payload) => (await route.fetch(new Request('http://localhost/api/bot', { method: 'POST', body: JSON.stringify({ endpoint, payload }) }))).json()
  await call('state', {})
  const unlocked = await call('secret-provider-unlock', { masterPassword: 'fake-master-pass' })
  assert.equal(unlocked.ok, true, JSON.stringify(unlocked.error))

  const first = await rt.resolveExternalForBot('m1')
  assert.deepEqual(first, { resolved: 2, failed: 0, errors: {} })
  assert.equal(rt.secretValue('BW_PASS'), secret)
  assert.equal(rt.secretValue('BW_TOTP'), '123456')
  assert.equal(rt.secretsView().find(entry => entry.name === 'BW_TOTP').externalStatus, 'ready')
  const env = rt.secretEnvForSession('m1')
  assert.equal(env.DSH_SECRET_BW_PASS, secret)
  assert.equal(env.DSH_SECRET_BW_TOTP, '123456')

  const callsAfterResolve = fake.calls().length
  const second = await rt.resolveExternalForBot('m1')
  assert.deepEqual(second, { resolved: 2, failed: 0, errors: {} })
  assert.equal(fake.calls().length, callsAfterResolve, 'valid TOTP window must not spawn the CLI again')
  await rt.prepareSecretEnvForSession('m1')
  assert.equal(fake.calls().length, callsAfterResolve, 'preparing a session within the window must not spawn the CLI')

  const realNow = Date.now
  try {
    Date.now = () => realNow() + 31_000
    assert.equal(rt.secretValue('BW_TOTP'), undefined)
    assert.equal(rt.secretsView().find(entry => entry.name === 'BW_TOTP').externalStatus, 'pending')
    assert.equal(rt.redactSecrets('123456'), '[secret:BW_TOTP]')
    assert.deepEqual(rt.secretEnvForSession('m1'), { DSH_SECRET_BW_PASS: secret })
  } finally {
    Date.now = realNow
  }

  fake.setState({ totp: { ...totp, '11111111-1111-4111-8111-111111111111': '654321' } })
  const third = await rt.resolveExternalForBot('m1')
  assert.deepEqual(third, { resolved: 2, failed: 0, errors: {} })
  assert.equal(rt.secretValue('BW_TOTP'), '654321')
  fake.setState({ hangMs: 300 })
  const lockPromise = rt.secrets.secretProviderLock({})
  assert.equal(rt.secretValue('BW_TOTP'), undefined, 'lock clears the transient cache before the CLI returns')
  assert.equal(rt.redactSecrets('654321'), '[secret:BW_TOTP]')
  const locked = await lockPromise
  assert.equal(locked.state, 'locked')
  assert.equal(rt.secretValue('BW_TOTP'), undefined)
  assert.equal(rt.redactSecrets('654321'), '[secret:BW_TOTP]')
})
