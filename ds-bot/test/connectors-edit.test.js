// Editing an added (custom) connector in place: the id — and with it per-bot
// authorization (offFor) and the mcp__<id>__* tool prefix — never changes.
// Catalog connectors with accounts and the transport kind are off limits.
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

test('editing renames and rewrites a command connector, keeping id and per-bot access', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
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
  assert.equal(row.custom.name, 'SSH 38 · fixed')
  assert.equal(row.custom.command, 'python D:/tools/ssh-mcp/server.py --port 1933')
  assert.equal(rt.state.connectors[id].custom.name, 'SSH 38 · fixed')
  // per-bot authorization survives (id-keyed), and no duplicate row appeared.
  assert.deepEqual(row.offFor, [])
  assert.equal(updated.connectors.filter(entry => entry.custom?.name === 'SSH 38 · fixed').length, 1)
})

test('an address connector edits its url and headers but cannot switch kind', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Box', url: 'https://box.test/mcp' })
  // "Box" also names a catalog entry (box.com); the added one is the custom row.
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Box' && row.custom).id
  // The catalog twin refuses edits — account connectors stay out of scope.
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id: 'box', name: 'Mine' }),
    /Only added connectors can be edited/,
  )

  await rt.connectorEndpoint('connector-update', { id, url: 'https://box2.test/mcp', headers: { 'X-Team': 'two' } })
  const row = await ROW(rt, id)
  assert.equal(row.custom.url, 'https://box2.test/mcp')
  assert.deepEqual(row.custom.headers, { 'X-Team': 'two' })

  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, command: 'npx -y some-mcp' }),
    /cannot|kind|address/i,
  )
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'http://insecure.test/mcp' }),
    /https/,
  )
  // A sign-in flag is not toggleable in edit (disconnect + add for that).
  assert.equal(rt.state.connectors[id].custom.oauth, undefined)
})

test('catalog connectors with accounts refuse edits; empty names are refused', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmSync(home, { recursive: true, force: true }) })
  await rt.load()

  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id: 'notion', name: 'Mine' }),
    /Only added connectors can be edited/,
  )
  await rt.connectorEndpoint('connector-add', { name: 'Keep', command: 'npx -y keep' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Keep').id
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, name: '  ' }),
    /Name the connector/,
  )
  // The prefill shape the client edit form reads back.
  const row = await ROW(rt, id)
  assert.deepEqual(row.custom, { name: 'Keep', command: 'npx -y keep', args: [], env: {} })
})
