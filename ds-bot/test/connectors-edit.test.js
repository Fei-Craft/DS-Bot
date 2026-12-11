// Editing an added (custom) connector in place: the id — and with it per-bot
// authorization (offFor) and the mcp__<id>__* tool prefix — never changes.
// The edit form prefills from the protected `connector-detail` read; the public
// row keeps the `custom: true` boolean contract and never carries plaintext
// headers/env. An address rewrite drops credentials pinned to the old upstream.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

const { createRuntime } = await import('../index.js')
const { fakeContext } = await import('./fake-ctx.js')

const TEAM = {
  version: 1, mainBotIds: ['m1'], revision: 1,
  bots: { m1: { id: 'm1', sessionId: 'm1', name: 'Chief', role: 'Chief of Staff', instructions: '', createdAt: 1 } },
  rooms: {}, exchanges: [], exchangeTurns: {}, questions: {},
}
const teamHome = (extra = {}) => {
  const home = mkdtempSync(join(tmpdir(), 'dsb-connector-edit-'))
  writeFileSync(join(home, 'state.json'), JSON.stringify({ ...TEAM, ...extra }))
  return home
}

const ROW = async (rt, id) => (await rt.connectorsView()).connectors.find(entry => entry.id === id)
const rmHome = home => rmSync(home, { recursive: true, force: true, maxRetries: 5 })

test('editing renames and rewrites a command connector, keeping id and per-bot access', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  const view = await rt.connectorEndpoint('connector-add', { name: 'SSH 38', command: 'python D:/tools/ssh-mcp/server.py' })
  const id = view.connectors.find(row => row.name === 'SSH 38').id
  assert.match(id, /^ssh-38/)

  // Grant per-bot access to m1 (the "Bot detail → Connectors" toggle), then edit.
  await rt.connectorEndpoint('connector-set', { id, offFor: [] })
  assert.deepEqual((await ROW(rt, id)).offFor, [])

  const updated = await rt.connectorEndpoint('connector-update', {
    id, name: 'SSH 38 · fixed', command: 'python D:/tools/ssh-mcp/server.py --port 1933',
  })
  const row = updated.connectors.find(entry => entry.id === id)
  assert.ok(row, 'the connector keeps its id after an edit')
  assert.equal(row.custom, true, 'the public row keeps the boolean custom contract')
  assert.equal(rt.state.connectors[id].custom.name, 'SSH 38 · fixed')
  assert.equal(rt.state.connectors[id].custom.command, 'python D:/tools/ssh-mcp/server.py --port 1933')
  // per-bot authorization survives (id-keyed), and no duplicate row appeared.
  assert.deepEqual(row.offFor, [])
  assert.equal(updated.connectors.filter(entry => entry.custom === true && entry.name === 'SSH 38 · fixed').length, 1)
  // The protected detail read backs the edit form prefill.
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.command, 'python D:/tools/ssh-mcp/server.py --port 1933')
})

test('an address connector edits its url and headers but cannot switch kind', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Box', url: 'https://box.test/mcp' })
  // "Box" also names a catalog entry (box.com); the added one is the custom row.
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Box' && row.custom === true).id
  // The catalog twin refuses edits — account connectors stay out of scope.
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id: 'box', name: 'Mine' }),
    /Only added connectors can be edited/,
  )

  await rt.connectorEndpoint('connector-update', { id, url: 'https://box2.test/mcp', headers: { 'X-Team': 'two' } })
  const row = await ROW(rt, id)
  assert.equal(row.custom, true)
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.url, 'https://box2.test/mcp')
  assert.deepEqual(detail.custom.headers, { 'X-Team': 'two' })

  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, command: 'npx -y some-mcp' }),
    /transport kind cannot change/,
  )
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'http://insecure.test/mcp' }),
    /https/,
  )
  // A sign-in flag is not toggleable in edit (disconnect + add for that).
  assert.equal(rt.state.connectors[id].custom.oauth, undefined)
})

test('rewriting the address of a signed-in custom server drops its pinned credentials', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'OAuthed', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'OAuthed' && row.custom === true).id
  // Simulate a completed sign-in: pinned token/refresh secrets + the saved state fields.
  await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase()}_TOKEN`, value: 'AT-OLD', scope: [] })
  await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase()}_REFRESH`, value: 'RT-OLD', scope: [] })
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: true, account: 'qa@old', tokenExpiresAt: Date.now() + 60_000 }
  await rt.save()

  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.url, 'https://server-b.test/mcp')
  // Old grant is gone: no token secret, no pinned oauth state fields.
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase()}_TOKEN`), undefined, 'old access token must be dropped')
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase()}_REFRESH`), undefined, 'old refresh token must be dropped')
  const saved = rt.state.connectors[id]
  assert.equal(saved.oauth, undefined)
  assert.equal(saved.account, undefined)
  assert.equal(saved.tokenExpiresAt, undefined)
})

test('catalog connectors with accounts refuse edits; empty names are refused; no-op edits stay no-ops', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id: 'notion', name: 'Mine' }),
    /Only added connectors can be edited/,
  )
  await rt.connectorEndpoint('connector-add', { name: 'Keep', command: 'npx -y keep' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Keep' && row.custom === true).id
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, name: '  ' }),
    /Name must not be empty/,
  )
  // A one-time secret-ref handle pasted into an edited value is refused (the
  // client consumes handles; the host must never accept a second-layer one).
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, command: 'npx -y keep --key secret-ref:0123456789abcdef0123456789abcdef' }),
    /secret-ref handles can only be consumed by Bot host tools/i,
  )
  // The prefill shape the client edit form reads back.
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.deepEqual(detail.custom, { name: 'Keep', command: 'npx -y keep', args: [], env: {} })
  // A no-op edit answers the view without touching the mount bookkeeping.
  const mountsBefore = rt.connectorsInternals.mounts.get(id)?.fp
  await rt.connectorEndpoint('connector-update', { id, name: 'Keep', command: 'npx -y keep' })
  assert.equal(rt.connectorsInternals.mounts.get(id)?.fp, mountsBefore)
})

test('connector-update/detail over the full /api/bot channel answer a single envelope (review round 2,缺陷①)', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Chan', command: 'npx -y chan' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Chan' && row.custom === true).id
  // channelCall is the in-process entrance of POST /api/bot: whatever it returns
  // is exactly what the desktop/web client unwraps — a second ok() here would
  // break every prefill and save.
  const detailAnswer = await rt.channelCall('connector-detail', { id }, undefined, true)
  assert.equal(detailAnswer.ok, true)
  assert.equal(detailAnswer.value.id, id)
  assert.equal(detailAnswer.value.value, undefined, 'no double envelope')

  const updateAnswer = await rt.channelCall('connector-update', { id, command: 'npx -y chan --v2' }, undefined, true)
  assert.equal(updateAnswer.ok, true)
  assert.equal(updateAnswer.value.value, undefined, 'no double envelope')
  assert.equal(rt.state.connectors[id].custom.command, 'npx -y chan --v2')
})

test('an address rewrite drops on-disk credentials even on a cold host that never loaded secrets (review round 2,缺陷④)', async (t) => {
  const home = teamHome()
  // First runtime pins credentials for the connector, then is thrown away.
  {
    const ctx = fakeContext()
    const rt = createRuntime(ctx, { home, github: false })
    t.after(async () => { await ctx.dispose() })
    await rt.load()
    await rt.connectorEndpoint('connector-add', { name: 'Pinned', url: 'https://server-a.test/mcp', oauth: true })
    const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Pinned' && row.custom === true).id
    await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase()}_TOKEN`, value: 'AT-COLD', scope: [] })
    rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: true, account: 'qa@old' }
    await rt.save()
  }
  // Second runtime over the same home, secrets never loaded: the rewrite must
  // still find and delete the on-disk token (dropSecrets runs after loadSecrets).
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home, { recursive: true, force: true, maxRetries: 5 }) })
  await rt.load()
  const id = (await rt.connectorsView()).connectors.find(row => row.custom === true).id
  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  await rt.loadSecrets()
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase()}_TOKEN`), undefined, 'the on-disk token of the old address must be deleted')
  assert.equal(rt.state.connectors[id].oauth, undefined)
  assert.equal(rt.state.connectors[id].account, undefined)
})
