// Editing an added (custom) connector in place: the id — and with it per-bot
// authorization (offFor) and the mcp__<id>__* tool prefix — never changes.
// The edit form prefills from the protected `connector-detail` read; the public
// row keeps the `custom: true` boolean contract and never carries plaintext
// headers/env. An address rewrite drops credentials pinned to the old upstream.
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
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
const waitUntil = async (predicate, label = 'condition') => {
  for (let step = 0; step < 5000; step += 1) {
    if (predicate()) return
    await new Promise(resolve => setImmediate(resolve))
  }
  throw new Error(`timed out waiting for ${label}`)
}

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
  await rt.connectorEndpoint('connector-set', { id, offFor: ['m1'] })
  assert.deepEqual((await ROW(rt, id)).offFor, ['m1'])

  const updated = await rt.connectorEndpoint('connector-update', {
    id, name: 'SSH 38 · fixed', command: 'python D:/tools/ssh-mcp/server.py --port 1933',
  })
  const row = updated.connectors.find(entry => entry.id === id)
  assert.ok(row, 'the connector keeps its id after an edit')
  assert.equal(row.custom, true, 'the public row keeps the boolean custom contract')
  assert.equal(rt.state.connectors[id].custom.name, 'SSH 38 · fixed')
  assert.equal(rt.state.connectors[id].custom.command, 'python D:/tools/ssh-mcp/server.py --port 1933')
  // per-bot authorization survives (id-keyed), and no duplicate row appeared.
  assert.deepEqual(row.offFor, ['m1'], 'non-default per-Bot authorization survives an edit')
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

  await rt.connectorEndpoint('connector-add', { name: 'Notion', url: 'https://notion-custom.test/mcp' })
  // "Notion" also names a catalog entry; the added one gets its own id and row.
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Notion' && row.custom === true).id
  // The catalog twin refuses edits — account connectors stay out of scope.
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id: 'notion', name: 'Mine' }),
    /Only added connectors can be edited/,
  )

  await rt.connectorEndpoint('connector-update', { id, url: 'https://notion-custom-2.test/mcp', headers: { 'X-Team': 'two' } })
  const row = await ROW(rt, id)
  assert.equal(row.custom, true)
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.url, 'https://notion-custom-2.test/mcp')
  assert.equal(detail.custom.headerCount, 1)
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-Team': 'two' })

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
  const headerSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_API_KEY`
  await rt.secretEndpoint('secret-set', { name: headerSecret, value: 'HDR-OLD', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    oauth: true, account: 'qa@old', tokenExpiresAt: Date.now() + 60_000,
    custom: { ...rt.state.connectors[id].custom, headers: { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` } },
  }
  await rt.save()

  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.url, 'https://server-b.test/mcp')
  // Old grant is gone: no token secret, no pinned oauth state fields, and no
  // saved headers (with their HEAD_* secrets) forwarded to the new address.
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase()}_TOKEN`), undefined, 'old access token must be dropped')
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase()}_REFRESH`), undefined, 'old refresh token must be dropped')
  assert.equal(detail.custom.headerCount, 0, 'saved headers of the old address are cleared')
  assert.deepEqual(rt.state.connectors[id].custom.headers, {}, 'saved headers of the old address are cleared')
  assert.equal(rt.secretValue(headerSecret), undefined, 'the old header secret must be dropped')
  const saved = rt.state.connectors[id]
  assert.equal(saved.oauth, undefined)
  assert.equal(saved.account, undefined)
  assert.equal(saved.tokenExpiresAt, undefined)
  // Defense in depth: even if a stale token secret survived (an older host or an
  // interrupted delete), a cleared oauth pin never attaches it to the new URL.
  await rt.secretEndpoint('secret-set', { name: `CONNECTOR_${id.toUpperCase()}_TOKEN`, value: 'AT-LEFTOVER', scope: [] })
  assert.equal(rt.connectorsInternals.upstreamOf(id), undefined, 'a cleared oauth pin never re-attaches a leftover token')
})

test('reconnecting a custom OAuth connector with a token after an address rewrite clears oauthCleared', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Reconnect', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Reconnect' && row.custom === true).id
  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  assert.equal(rt.state.connectors[id].oauthCleared, true)

  // A pasted static token is a complete sign-in for a custom OAuth connector: it
  // must clear the rewrite latch or hasCredential()/upstreamOf() stay stuck off.
  await rt.connectorEndpoint('connector-connect', { id, token: 'NEW-TOKEN' })
  assert.notEqual(rt.state.connectors[id].oauthCleared, true, 'the rewrite latch is cleared when a token is saved')
  assert.equal(rt.secretValue(`CONNECTOR_${id.toUpperCase()}_TOKEN`), 'NEW-TOKEN')
  assert.equal(rt.connectorsInternals.upstreamOf(id)?.headers?.Authorization, 'Bearer NEW-TOKEN', 'the saved token is attached to the new address')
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
  assert.deepEqual(detail.custom, { name: 'Keep', command: 'npx -y keep', args: [], headerCount: 0, envCount: 0 })
  assert.equal(Object.hasOwn(detail.custom, 'headers'), false, 'plaintext headers never leave the host')
  assert.equal(Object.hasOwn(detail.custom, 'env'), false, 'plaintext env never leaves the host')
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

test('rewriting an address clears saved headers and their HEAD_* secrets; name-only edits keep them', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Headered', url: 'https://server-a.test/mcp' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Headered' && row.custom === true).id
  const headerSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_API_KEY`
  await rt.secretEndpoint('secret-set', { name: headerSecret, value: 'OLD-SECRET', scope: [] })
  // The shape connector-import writes: a secret ref stored in custom.headers.
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, headers: { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` } },
  }
  await rt.save()
  assert.deepEqual(rt.connectorsInternals.upstreamOf(id).headers, { 'X-Api-Key': 'OLD-SECRET' }, 'sanity: the old header is sent before the rewrite')

  // A rename is not an address rewrite: saved headers and their secret stay.
  await rt.connectorEndpoint('connector-update', { id, name: 'Headered · renamed' })
  let detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.headerCount, 1)
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` })
  assert.equal(rt.secretValue(headerSecret), 'OLD-SECRET')

  // The edit form saves only {name,url} (no headers): the old headers must not
  // leak to the new server, and the now-unreferenced HEAD_* secret is deleted.
  await rt.connectorEndpoint('connector-update', { id, name: 'Headered · renamed', url: 'https://server-b.test/mcp' })
  detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.url, 'https://server-b.test/mcp')
  assert.equal(detail.custom.headerCount, 0)
  assert.deepEqual(rt.state.connectors[id].custom.headers, {})
  assert.equal(rt.secretValue(headerSecret), undefined, 'orphaned HEAD_* secret is deleted')
  const upstream = rt.connectorsInternals.upstreamOf(id)
  assert.equal(upstream.url, 'https://server-b.test/mcp')
  assert.deepEqual(upstream.headers, {}, 'the new address is never sent the old headers')
})

test('an explicit headers map on an address rewrite replaces the old ones and keeps only still-referenced secrets', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Swap', url: 'https://server-a.test/mcp' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Swap' && row.custom === true).id
  const keepSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_KEEP`
  const oldSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_OLD`
  await rt.secretEndpoint('secret-set', { name: keepSecret, value: 'KEEP-SECRET', scope: [] })
  await rt.secretEndpoint('secret-set', { name: oldSecret, value: 'OLD-SECRET', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: {
      ...rt.state.connectors[id].custom,
      headers: { 'X-Keep': `$DSH_SECRET_${keepSecret}`, 'X-Old': `$DSH_SECRET_${oldSecret}` },
    },
  }
  await rt.save()

  await rt.connectorEndpoint('connector-update', {
    id,
    url: 'https://server-b.test/mcp',
    headers: { 'X-Keep': `$DSH_SECRET_${keepSecret}`, 'X-New': 'new-plain' },
  })
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.url, 'https://server-b.test/mcp')
  assert.equal(detail.custom.headerCount, 2)
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-Keep': `$DSH_SECRET_${keepSecret}`, 'X-New': 'new-plain' })
  assert.equal(rt.secretValue(oldSecret), undefined, 'only the removed header secret is deleted')
  assert.equal(rt.secretValue(keepSecret), 'KEEP-SECRET', 'a still-referenced header secret is kept')
  assert.deepEqual(rt.connectorsInternals.upstreamOf(id).headers, { 'X-Keep': 'KEEP-SECRET', 'X-New': 'new-plain' })
})

test('a connector removed while an update waits on the credential lock is never resurrected', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Doomed', url: 'https://doomed.test/mcp' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Doomed' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-OLD', scope: [] })

  // Hold the remove inside its credential lock (at the token deletion), then start
  // an update: it must queue behind the lock and see that the row is gone.
  const realEndpoint = rt.secretEndpoint
  const atDeletion = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let gated = false
  rt.secretEndpoint = async (action, body) => {
    if (!gated && action === 'secret-delete' && body?.name === tokenName) {
      gated = true
      atDeletion.resolve()
      await gate.promise
    }
    return realEndpoint(action, body)
  }
  t.after(() => { rt.secretEndpoint = realEndpoint })

  const removing = rt.connectorEndpoint('connector-remove', { id })
  await atDeletion.promise
  const removeTask = rt.connectorsInternals.connectorMutations.get(id)
  assert.ok(removeTask, 'the remove holds the per-connector mutation slot')
  const updating = rt.connectorEndpoint('connector-update', { id, url: 'https://resurrect.test/mcp' })
  let updateSettled = false
  updating.then(() => { updateSettled = true }, () => { updateSettled = true })
  // Deterministic: wait until the update is chained behind the remove's lock task.
  await waitUntil(() => rt.connectorsInternals.connectorMutations.get(id) !== removeTask, 'update chained behind the remove lock')
  assert.equal(updateSettled, false, 'the update is provably still pending while the remove holds the lock')
  gate.resolve()
  await removing
  await assert.rejects(() => updating, /No such connector/)
  assert.equal(rt.state.connectors[id], undefined, 'the update must not resurrect the removed row')
  assert.equal(rt.connectorsInternals.mounts.has(id), false, 'a removed connector is not remounted')
  assert.equal(rt.secretValue(tokenName), undefined)
})

test('two concurrent updates merge against the latest saved fields instead of overwriting each other', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Merge', url: 'https://merge-a.test/mcp' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Merge' && row.custom === true).id
  const oldSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_OLD`
  await rt.secretEndpoint('secret-set', { name: oldSecret, value: 'OLD-SECRET', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, headers: { 'X-Old': `$DSH_SECRET_${oldSecret}` } },
  }
  await rt.save()

  // Hold the first update inside its lock at the cleanup step (before it writes
  // any state), then start a second update: it must queue behind the lock and
  // merge against the first update's persisted headers, not the old snapshot.
  const realLoadSecrets = rt.loadSecrets.bind(rt)
  const atLoad = Promise.withResolvers()
  const gate = Promise.withResolvers()
  let loadCalls = 0
  rt.loadSecrets = async (...args) => {
    loadCalls += 1
    // Call 1 is connectorEndpoint's pre-load; call 2 is the lock's cleanup load.
    if (loadCalls === 2) {
      atLoad.resolve()
      await gate.promise
    }
    return realLoadSecrets(...args)
  }
  t.after(() => { rt.loadSecrets = realLoadSecrets })

  const first = rt.connectorEndpoint('connector-update', { id, headers: { 'X-New': 'new-plain' } })
  await atLoad.promise
  const firstTask = rt.connectorsInternals.connectorMutations.get(id)
  assert.ok(firstTask, 'the first update holds the per-connector mutation slot')
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-Old': `$DSH_SECRET_${oldSecret}` }, 'the first update is gated before mutating state')
  const second = rt.connectorEndpoint('connector-update', { id, name: 'Merge renamed' })
  let secondSettled = false
  second.then(() => { secondSettled = true }, () => { secondSettled = true })
  await waitUntil(() => rt.connectorsInternals.connectorMutations.get(id) !== firstTask, 'second update chained behind the first lock')
  assert.equal(secondSettled, false, 'the second update is provably still pending while the first holds the lock')
  gate.resolve()
  await Promise.all([first, second])
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-New': 'new-plain' }, 'headers from the first update survive the second')
  assert.equal(rt.state.connectors[id].custom.name, 'Merge renamed', 'name from the second update is applied')
  assert.equal(rt.secretValue(oldSecret), undefined, 'the replaced header secret is deleted')
})

test('an address rewrite fails closed while the secrets vault is locked', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Locked', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Locked' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-OLD', scope: [] })
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: true, account: 'qa@old' }
  await rt.save()

  const realStatus = rt.secretStoreStatus
  rt.secretStoreStatus = () => ({ ...(realStatus?.() ?? {}), locked: true })
  t.after(() => { rt.secretStoreStatus = realStatus })
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' }),
    /locked/i,
  )
  assert.equal(rt.state.connectors[id].custom.url, 'https://server-a.test/mcp', 'the new address is not saved while the vault is locked')
  assert.equal(rt.state.connectors[id].oauth, true, 'the oauth pin stays until the rewrite can safely clear secrets')
  assert.equal(rt.secretValue(tokenName), 'AT-OLD')

  rt.secretStoreStatus = realStatus
  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  assert.equal(rt.state.connectors[id].custom.url, 'https://server-b.test/mcp')
  assert.equal(rt.secretValue(tokenName), undefined)
})

test('a failed secret deletion rejects the rewrite and restores already-deleted secrets', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Rollback', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Rollback' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  const refreshName = `CONNECTOR_${id.toUpperCase()}_REFRESH`
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-OLD', scope: [] })
  await rt.secretEndpoint('secret-set', { name: refreshName, value: 'RT-OLD', scope: [] })
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: true, account: 'qa@old' }
  await rt.save()

  const realEndpoint = rt.secretEndpoint
  let failed = false
  rt.secretEndpoint = async (action, body) => {
    if (!failed && action === 'secret-delete' && body?.name === refreshName) {
      failed = true
      throw new Error('disk busy')
    }
    return realEndpoint(action, body)
  }
  t.after(() => { rt.secretEndpoint = realEndpoint })
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' }),
    /disk busy/,
  )
  assert.equal(rt.state.connectors[id].custom.url, 'https://server-a.test/mcp', 'the old address stays when a delete fails')
  assert.equal(rt.state.connectors[id].oauth, true)
  assert.equal(rt.secretValue(tokenName), 'AT-OLD', 'the already-deleted token is restored')
  assert.equal(rt.secretValue(refreshName), 'RT-OLD')

  rt.secretEndpoint = realEndpoint
  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  assert.equal(rt.secretValue(tokenName), undefined)
  assert.equal(rt.secretValue(refreshName), undefined)
})

test('a failed state save rejects the rewrite and restores the row and deleted secrets', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'SaveFail', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'SaveFail' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  // Non-default scope and purpose must survive the rollback too (not reset to
  // an all-Bots empty-scope connector secret).
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-OLD', scope: ['m1'], purpose: 'Scoped token' })
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: true, account: 'qa@old' }
  await rt.save()

  const realSave = rt.save.bind(rt)
  let failed = false
  rt.save = async (...args) => {
    if (!failed && rt.state.connectors?.[id]?.custom?.url === 'https://server-b.test/mcp') {
      failed = true
      throw new Error('save failed')
    }
    return realSave(...args)
  }
  t.after(() => { rt.save = realSave })
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' }),
    /save failed/,
  )
  assert.equal(rt.state.connectors[id].custom.url, 'https://server-a.test/mcp', 'the memory row is restored after a failed save')
  assert.equal(rt.state.connectors[id].oauth, true)
  assert.equal(rt.secretValue(tokenName), 'AT-OLD', 'the deleted token is restored after a failed save')
  const restoredView = rt.secretsView().find(item => item.name === tokenName)
  assert.deepEqual(restoredView?.scope, ['m1'], 'the restored secret keeps its original Bot scope')
  assert.equal(restoredView?.purpose, 'Scoped token', 'the restored secret keeps its original purpose')

  rt.save = realSave
  await rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' })
  assert.equal(rt.state.connectors[id].custom.url, 'https://server-b.test/mcp')
  assert.equal(rt.secretValue(tokenName), undefined)
})

test('rewriting a custom URL connector never deletes a sibling whose id shares the HEAD_ text prefix', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  // `api` with a plaintext header named `token`; `api-head` stores its token as
  // CONNECTOR_API_HEAD_TOKEN, which the old envSecretOf('api', 'HEAD_token') guess
  // would have synthesized and deleted.
  await rt.connectorEndpoint('connector-add', { name: 'api', url: 'https://api.test/mcp', headers: { token: 'plain' } })
  await rt.connectorEndpoint('connector-add', { name: 'api-head', url: 'https://api-head.test/mcp', oauth: true })
  const view = await rt.connectorsView()
  const id = view.connectors.find(row => row.name === 'api' && row.custom === true).id
  const sibling = view.connectors.find(row => row.name === 'api-head' && row.custom === true).id
  assert.equal(id, 'api')
  assert.equal(sibling, 'api-head')
  const siblingToken = 'CONNECTOR_API_HEAD_TOKEN'
  await rt.secretEndpoint('secret-set', { name: siblingToken, value: 'SIBLING-TOKEN', scope: [] })
  rt.state.connectors[sibling] = { ...rt.state.connectors[sibling], oauth: true, account: 'qa@sibling' }
  await rt.save()

  await rt.connectorEndpoint('connector-update', { id, url: 'https://api-2.test/mcp' })
  assert.equal(rt.secretValue(siblingToken), 'SIBLING-TOKEN', 'the sibling connector credential is untouched')
  assert.deepEqual(rt.connectorsInternals.upstreamOf(sibling).headers, { Authorization: 'Bearer SIBLING-TOKEN' })
  assert.deepEqual(rt.state.connectors[id].custom.headers, {}, 'the edited connector still drops its own plaintext header on rewrite')
})

test('editing a connector protects a sibling OAuth connector refresh and client secrets', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'api', url: 'https://api.test/mcp' })
  await rt.connectorEndpoint('connector-add', { name: 'api-head', url: 'https://api-head.test/mcp', oauth: true })
  const view = await rt.connectorsView()
  const id = view.connectors.find(row => row.name === 'api' && row.custom === true).id
  const sibling = view.connectors.find(row => row.name === 'api-head' && row.custom === true).id
  assert.equal(id, 'api')
  assert.equal(sibling, 'api-head')
  // `api-head`'s OAuth refresh/client secrets share the CONNECTOR_API_ text
  // prefix with `api`'s imported header refs; removing those headers must keep them.
  const refreshName = 'CONNECTOR_API_HEAD_REFRESH'
  const clientName = 'CONNECTOR_API_HEAD_CLIENT_SECRET'
  await rt.secretEndpoint('secret-set', { name: refreshName, value: 'SIBLING-REFRESH', scope: [] })
  await rt.secretEndpoint('secret-set', { name: clientName, value: 'SIBLING-CLIENT', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, headers: { 'X-Refresh': `$DSH_SECRET_${refreshName}`, 'X-Client': `$DSH_SECRET_${clientName}` } },
  }
  rt.state.connectors[sibling] = { ...rt.state.connectors[sibling], oauth: true, account: 'qa@sibling' }
  await rt.save()

  await rt.connectorEndpoint('connector-update', { id, headers: { 'X-New': 'plain' } })
  assert.equal(rt.secretValue(refreshName), 'SIBLING-REFRESH', 'the sibling refresh token is untouched')
  assert.equal(rt.secretValue(clientName), 'SIBLING-CLIENT', 'the sibling client secret is untouched')
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-New': 'plain' })
})

test('rewriting an address keeps a sibling imported header key that shares the token name', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'api', url: 'https://api.test/mcp' })
  await rt.connectorEndpoint('connector-add', { name: 'api-head', url: 'https://api-head.test/mcp', oauth: true })
  const view = await rt.connectorsView()
  const id = view.connectors.find(row => row.name === 'api' && row.custom === true).id
  const sibling = view.connectors.find(row => row.name === 'api-head' && row.custom === true).id
  const shared = 'CONNECTOR_API_HEAD_TOKEN'
  await rt.secretEndpoint('secret-set', { name: shared, value: 'SIBLING-HEADER', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, headers: { 'X-Key': `$DSH_SECRET_${shared}` } },
  }
  rt.state.connectors[sibling] = { ...rt.state.connectors[sibling], oauth: true, account: 'qa@sibling' }
  await rt.save()
  await rt.connectorEndpoint('connector-update', { id: sibling, url: 'https://api-head-2.test/mcp' })
  assert.equal(rt.secretValue(shared), 'SIBLING-HEADER', 'the imported header key of the sibling connector survives the rewrite')
  assert.equal(rt.connectorsInternals.upstreamOf(id).headers['X-Key'], 'SIBLING-HEADER')
})

test('a custom OAuth resource that only differs by URL spelling still attaches its token', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Normalized OAuth', url: 'https://strict.test:443/mcp/', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Normalized OAuth' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-NORM', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    oauth: { resource: 'https://strict.test/mcp' },
    account: 'qa@norm',
  }
  await rt.save()
  assert.equal(rt.connectorsInternals.upstreamOf(id)?.headers?.Authorization, 'Bearer AT-NORM', 'normalized PRM resource matches the user-entered URL')
})

test('removing args secret references deletes the imported secret and a rename keeps the connection epoch', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'ArgsSecret', command: 'npx -y argssecret' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'ArgsSecret' && row.custom === true).id
  const secretName = `CONNECTOR_${id.toUpperCase()}_ARG_TOKEN`
  await rt.secretEndpoint('secret-set', { name: secretName, value: 'ARG-SECRET', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, args: ['--token', `$DSH_SECRET_${secretName}`] },
  }
  await rt.save()
  const epochBefore = rt.connectorsInternals.epochOf(id)
  await rt.connectorEndpoint('connector-update', { id, name: 'ArgsSecret renamed' })
  assert.equal(rt.connectorsInternals.epochOf(id), epochBefore, 'a pure rename must not bump the credential epoch')
  await rt.connectorEndpoint('connector-update', { id, args: [] })
  assert.equal(rt.secretValue(secretName), undefined, 'the secret referenced only by removed args is deleted')
})

test('replacing a command connector env deletes imported env secrets that are no longer referenced', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'EnvCmd', command: 'npx -y envcmd' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'EnvCmd' && row.custom === true).id
  const envSecret = `CONNECTOR_${id.toUpperCase()}_MY_TOKEN`
  await rt.secretEndpoint('secret-set', { name: envSecret, value: 'ENV-OLD', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, env: { MY_TOKEN: `$DSH_SECRET_${envSecret}` } },
  }
  await rt.save()

  await rt.connectorEndpoint('connector-update', { id, env: { NEW_FLAG: 'plain' } })
  assert.equal(rt.secretValue(envSecret), undefined, 'the removed env import secret is deleted')
  assert.deepEqual(rt.state.connectors[id].custom.env, { NEW_FLAG: 'plain' })
  const detail = await rt.connectorEndpoint('connector-detail', { id })
  assert.equal(detail.custom.envCount, 1)
  assert.equal(Object.hasOwn(detail.custom, 'env'), false, 'plaintext env never leaves the host')
})

// ---- 2026-12-31 review round (PR #3631) ----

// Issue 1: a PRM resource may be only the origin (or a path prefix) of the
// user-entered MCP endpoint URL (the Slack flow fixture does exactly this).
// Keeping the catalogue connector's actual id is still recognized as the same
// upstream, while a rewrite (even on the same origin) still drops the grant.
test('a custom OAuth PRM resource that is the origin or a prefix of the endpoint attaches its token', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  await rt.connectorEndpoint('connector-add', { name: 'Slack shape', url: 'https://mcp.slack.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Slack shape' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-ORIGIN', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    oauth: { resource: 'https://mcp.slack.test', authorizationServerUrl: 'https://mcp.slack.test' },
    account: 'qa@slack',
  }
  await rt.save()
  assert.equal(rt.connectorsInternals.upstreamOf(id)?.headers?.Authorization, 'Bearer AT-ORIGIN', 'an origin-only PRM resource attaches to the /mcp endpoint')
  assert.notEqual((await ROW(rt, id)).state, 'off', 'the row is connected, not off')

  // A prefix resource (with a trailing slash variation) is also the same upstream.
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: { resource: 'https://mcp.slack.test/mcp/' } }
  await rt.save()
  assert.equal(rt.connectorsInternals.upstreamOf(id)?.headers?.Authorization, 'Bearer AT-ORIGIN', 'a trailing-slash prefix resource matches')

  // A different origin is not the same upstream, even with the same path.
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: { resource: 'https://mcp.slack.test.evil.test/mcp' } }
  await rt.save()
  assert.equal(rt.connectorsInternals.upstreamOf(id), undefined, 'a different origin is rejected')
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: { resource: 'https://mcp.slack.test' } }
  await rt.save()

  // An explicit same-origin path rewrite still clears the pin; a stale token
  // must never be attached to the new endpoint.
  await rt.connectorEndpoint('connector-update', { id, url: 'https://mcp.slack.test/mcp-v2' })
  assert.equal(rt.state.connectors[id].oauthCleared, true, 'a same-origin path rewrite still sets oauthCleared')
  assert.equal(rt.secretValue(tokenName), undefined, 'the old token is deleted by the rewrite')
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-LEFTOVER', scope: [] })
  assert.equal(rt.connectorsInternals.upstreamOf(id), undefined, 'oauthCleared blocks a leftover token after the rewrite')
})

// Issue 1 (old row rename): a retired Slack catalogue row migrated to a custom
// connector with an origin-only PRM resource must keep working, including
// after a rename.
test('a migrated retired Slack row with an origin PRM resource stays connected through a rename', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.secretEndpoint('secret-set', { name: 'CONNECTOR_SLACK_TOKEN', value: 'AT-SLACK', scope: [] })
  rt.state.connectors = {
    ...(rt.state.connectors ?? {}),
    slack: { connectedAt: 1, account: 'qa@slack', oauth: { resource: 'https://mcp.slack.com' } },
  }
  await rt.save()
  await rt.connectorsInternals.sync()
  assert.equal(rt.state.connectors.slack?.custom?.url, 'https://mcp.slack.com/mcp', 'the retired row migrated to a custom connector')
  assert.equal(rt.connectorsInternals.upstreamOf('slack')?.headers?.Authorization, 'Bearer AT-SLACK', 'the migrated Slack row attaches its token')
  assert.notEqual((await ROW(rt, 'slack')).state, 'off', 'the migrated row is not reported off')
  await rt.connectorEndpoint('connector-update', { id: 'slack', name: 'Slack renamed' })
  assert.equal(rt.state.connectors.slack.custom.name, 'Slack renamed')
  assert.equal(rt.connectorsInternals.upstreamOf('slack')?.headers?.Authorization, 'Bearer AT-SLACK', 'a rename keeps the migrated token attached')
})

// Issue 2: an imported address may carry surrounding whitespace. Import trims
// it, and a rename on a legacy untrimmed row (client sending no url, or the
// caller echoing the trimmed same URL) is not an address rewrite: headers and
// their secrets survive.
test('an imported whitespace URL is trimmed and a rename does not clear headers or secrets', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Spaced', url: 'https://spaced.test/mcp' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Spaced' && row.custom === true).id
  const headerSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_API_KEY`
  await rt.secretEndpoint('secret-set', { name: headerSecret, value: 'HDR-KEEP', scope: [] })
  // The shape a legacy import could leave behind: an untrimmed URL plus a
  // secret-ref header.
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: {
      ...rt.state.connectors[id].custom,
      url: '  https://spaced.test/mcp  ',
      headers: { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` },
    },
  }
  await rt.save()
  // Rename only (client omits the unchanged url): no rewrite, headers and key stay.
  await rt.connectorEndpoint('connector-update', { id, name: 'Spaced renamed' })
  assert.equal(rt.state.connectors[id].custom.url, '  https://spaced.test/mcp  ')
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` })
  assert.equal(rt.secretValue(headerSecret), 'HDR-KEEP', 'the header secret survives a rename of an untrimmed legacy URL')
  assert.notEqual(rt.state.connectors[id].oauthCleared, true)
  // A caller echoing the trimmed same URL is also not a rewrite.
  await rt.connectorEndpoint('connector-update', { id, name: 'Spaced renamed again', url: 'https://spaced.test/mcp' })
  assert.equal(rt.state.connectors[id].custom.url, 'https://spaced.test/mcp')
  assert.deepEqual(rt.state.connectors[id].custom.headers, { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` })
  assert.equal(rt.secretValue(headerSecret), 'HDR-KEEP', 'the header secret survives echoing the trimmed URL')
  assert.equal(rt.connectorsInternals.upstreamOf(id).headers['X-Api-Key'], 'HDR-KEEP')
})

// Issue 3: headers/env are maps; submitting the same pairs in a different key
// order is not a transport change and must not remount (or bump the epoch).
test('reordering headers or env keys does not remount or bump the credential epoch', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Ordered', url: 'https://ordered.test/mcp', headers: { 'X-A': '1', 'X-B': '2' } })
  const urlId = (await rt.connectorsView()).connectors.find(row => row.name === 'Ordered' && row.custom === true).id
  const beforeUrl = rt.connectorsInternals.mounts.get(urlId)?.fp
  const epochUrl = rt.connectorsInternals.epochOf(urlId)
  await rt.connectorEndpoint('connector-update', { id: urlId, headers: { 'X-B': '2', 'X-A': '1' } })
  assert.equal(rt.connectorsInternals.mounts.get(urlId)?.fp, beforeUrl, 'a pure reordered header save did not remount')
  assert.equal(rt.connectorsInternals.epochOf(urlId), epochUrl, 'a pure reordered header save did not bump the epoch')
  await rt.connectorEndpoint('connector-update', { id: urlId, name: 'Ordered renamed', headers: { 'X-B': '2', 'X-A': '1' } })
  assert.equal(rt.connectorsInternals.mounts.get(urlId)?.fp, beforeUrl, 'reordered headers plus a rename did not remount')
  assert.equal(rt.connectorsInternals.epochOf(urlId), epochUrl, 'reordered headers plus a rename did not bump the epoch')
  assert.equal(rt.state.connectors[urlId].custom.name, 'Ordered renamed')
  assert.deepEqual(rt.state.connectors[urlId].custom.headers, { 'X-B': '2', 'X-A': '1' })

  await rt.connectorEndpoint('connector-add', { name: 'OrderedEnv', command: 'npx -y ordered', env: { FIRST: '1', SECOND: '2' } })
  const envId = (await rt.connectorsView()).connectors.find(row => row.name === 'OrderedEnv' && row.custom === true).id
  const beforeEnv = rt.connectorsInternals.mounts.get(envId)?.fp
  const epochEnv = rt.connectorsInternals.epochOf(envId)
  await rt.connectorEndpoint('connector-update', { id: envId, name: 'OrderedEnv renamed', env: { SECOND: '2', FIRST: '1' } })
  assert.equal(rt.connectorsInternals.mounts.get(envId)?.fp, beforeEnv, 'reordered env plus a rename did not remount')
  assert.equal(rt.connectorsInternals.epochOf(envId), epochEnv, 'reordered env plus a rename did not bump the epoch')
  assert.equal(rt.state.connectors[envId].custom.name, 'OrderedEnv renamed')
})

// Issue 4: when the save fails and the secret rollback also fails (e.g. the
// vault relocked), the restored row must not look connected — mark it
// needs-sign-in / credentialsTainted and persist that, and reconnect clears it.
test('a failed save whose secret rollback fails marks the connector for sign-in and persists the taint', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'TaintFail', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'TaintFail' && row.custom === true).id
  const tokenName = `CONNECTOR_${id.toUpperCase()}_TOKEN`
  await rt.secretEndpoint('secret-set', { name: tokenName, value: 'AT-OLD', scope: [] })
  rt.state.connectors[id] = { ...rt.state.connectors[id], oauth: true, account: 'qa@old' }
  await rt.save()

  const realSave = rt.save.bind(rt)
  let saveFailed = false
  rt.save = async (...args) => {
    if (!saveFailed && rt.state.connectors?.[id]?.custom?.url === 'https://server-b.test/mcp') {
      saveFailed = true
      throw new Error('save failed')
    }
    return realSave(...args)
  }
  const realEndpoint = rt.secretEndpoint
  let restoreRefused = false
  rt.secretEndpoint = async (action, body) => {
    if (!restoreRefused && action === 'secret-set' && body?.name === tokenName && body?.value === 'AT-OLD') {
      restoreRefused = true
      throw new Error('vault locked again')
    }
    return realEndpoint(action, body)
  }
  t.after(() => { rt.save = realSave; rt.secretEndpoint = realEndpoint })
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' }),
    /save failed/,
  )
  assert.equal(restoreRefused, true, 'the rollback secret restore was refused')
  const saved = rt.state.connectors[id]
  assert.equal(saved.custom.url, 'https://server-a.test/mcp', 'the old address is kept')
  assert.equal(saved.credentialsTainted, true, 'rollback failure marks credentials tainted in memory')
  assert.equal(saved.oauthCleared, true, 'the old connected-looking oauth pin is cleared')
  assert.equal(saved.account, undefined)
  assert.equal(rt.connectorsInternals.upstreamOf(id), undefined, 'the failed rollback is never shown as connected')
  assert.equal((await ROW(rt, id)).state, 'needs-sign-in', 'the row asks for a fresh sign-in')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.connectors[id].credentialsTainted, true, 'the taint is persisted on disk')
  assert.equal(disk.connectors[id].oauthCleared, true, 'the cleared oauth state is persisted on disk')
  assert.equal(await rt.connectorsInternals.refreshConnector(id), false, 'refresh refuses a tainted grant')
  // A new pasted token is a complete sign-in and clears the taint.
  rt.save = realSave
  rt.secretEndpoint = realEndpoint
  await rt.connectorEndpoint('connector-connect', { id, token: 'AT-NEW' })
  assert.notEqual(rt.state.connectors[id].credentialsTainted, true, 'a new token clears credentialsTainted')
  assert.equal(rt.connectorsInternals.upstreamOf(id)?.headers?.Authorization, 'Bearer AT-NEW')
})

// Issue 5: an unresolved external (1Password) $DSH_SECRET_* reference has no
// resolved value but still exists as a secretsView entry. A rewrite/removal
// must delete it anyway; a failed save restores it from the saved reference.
test('address rewrites delete unresolved external references and rollback restores them by reference', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()

  // Header reference on a URL connector: rewrite drops headers and the external secret.
  await rt.connectorEndpoint('connector-add', { name: 'ExtHeader', url: 'https://server-a.test/mcp' })
  const urlId = (await rt.connectorsView()).connectors.find(row => row.name === 'ExtHeader' && row.custom === true).id
  const headerSecret = `CONNECTOR_${urlId.toUpperCase()}_HEAD_X_EXT`
  await rt.secretEndpoint('secret-set', { name: headerSecret, reference: 'op://Vault/Item/field', scope: [] })
  assert.equal(rt.secretValue(headerSecret), undefined, 'the external reference is unresolved (no cached value)')
  assert.equal(rt.secretsView().find(item => item.name === headerSecret)?.kind, 'external')
  rt.state.connectors[urlId] = {
    ...rt.state.connectors[urlId],
    custom: { ...rt.state.connectors[urlId].custom, headers: { 'X-Ext': `$DSH_SECRET_${headerSecret}` } },
  }
  await rt.save()
  await rt.connectorEndpoint('connector-update', { id: urlId, url: 'https://server-b.test/mcp' })
  assert.equal(rt.secretsView().some(item => item.name === headerSecret), false, 'the unresolved external header secret was deleted on rewrite')

  // Args reference on a command connector: removing args deletes the external secret too.
  await rt.connectorEndpoint('connector-add', { name: 'ExtArgs', command: 'npx -y extargs' })
  const argsId = (await rt.connectorsView()).connectors.find(row => row.name === 'ExtArgs' && row.custom === true).id
  const argSecret = `CONNECTOR_${argsId.toUpperCase()}_ARG_TOKEN`
  await rt.secretEndpoint('secret-set', { name: argSecret, reference: 'op://Vault/Item/arg', scope: [] })
  assert.equal(rt.secretValue(argSecret), undefined)
  rt.state.connectors[argsId] = {
    ...rt.state.connectors[argsId],
    custom: { ...rt.state.connectors[argsId].custom, args: ['--token', `$DSH_SECRET_${argSecret}`] },
  }
  await rt.save()
  await rt.connectorEndpoint('connector-update', { id: argsId, args: [] })
  assert.equal(rt.secretsView().some(item => item.name === argSecret), false, 'the unresolved external args secret was deleted when args were removed')

  // Env reference on a command connector: a failed save restores the external
  // secret from its reference (no value ever resolved).
  await rt.connectorEndpoint('connector-add', { name: 'ExtEnv', command: 'npx -y extenv' })
  const envId = (await rt.connectorsView()).connectors.find(row => row.name === 'ExtEnv' && row.custom === true).id
  const envSecret = `CONNECTOR_${envId.toUpperCase()}_MY_TOKEN`
  await rt.secretEndpoint('secret-set', { name: envSecret, reference: 'op://Vault/Item/env', scope: ['m1'], purpose: 'External env' })
  assert.equal(rt.secretValue(envSecret), undefined)
  rt.state.connectors[envId] = {
    ...rt.state.connectors[envId],
    custom: { ...rt.state.connectors[envId].custom, env: { MY_TOKEN: `$DSH_SECRET_${envSecret}` } },
  }
  await rt.save()
  const realSave = rt.save.bind(rt)
  let failed = false
  rt.save = async (...args) => {
    if (!failed && rt.state.connectors?.[envId]?.custom?.env?.MY_TOKEN === undefined) {
      failed = true
      throw new Error('save failed')
    }
    return realSave(...args)
  }
  t.after(() => { rt.save = realSave })
  await assert.rejects(() => rt.connectorEndpoint('connector-update', { id: envId, env: {} }), /save failed/)
  const restored = rt.secretsView().find(item => item.name === envSecret)
  assert.ok(restored, 'the deleted external secret was restored on rollback')
  assert.equal(restored.kind, 'external', 'it is restored as an external reference, not plaintext')
  assert.equal(restored.reference, 'op://Vault/Item/env')
  assert.equal(restored.scope === 'all' ? 'all' : restored.scope.includes('m1'), true, 'the original scope survives the rollback')
})

// ---- 2027-01-01 review round ----

test('connector-update inside the commit barrier ends a committing pending attempt without deadlocking', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'Busy', url: 'https://server-a.test/mcp', oauth: true })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'Busy' && row.custom === true).id
  // A sign-in attempt is at its commit point (committing:true) while this update
  // runs inside its own updateCredentials{barrier:true}. endPending(id) with no
  // expected attempt would await credentialCommits.get(id) — its OWN barrier.
  rt.connectorsInternals.pendings.set(id, { kind: 'browser', committing: true })
  const updated = await Promise.race([
    rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' }),
    new Promise((_, reject) => setTimeout(() => reject(new Error('connector-update deadlocked on its own commit barrier')), 3000)),
  ])
  assert.equal(rt.connectorsInternals.pendings.has(id), false, 'the committing pending attempt was ended')
  assert.equal(updated.connectors.find(row => row.id === id).custom, true)
  assert.equal(rt.state.connectors[id].custom.url, 'https://server-b.test/mcp')
})

test('a failed rollback on a non-OAuth connector reports a reconfiguration error, not needs-sign-in', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'KeyTaint', url: 'https://server-a.test/mcp' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'KeyTaint' && row.custom === true).id
  const headerSecret = `CONNECTOR_${id.toUpperCase()}_HEAD_X_API_KEY`
  await rt.secretEndpoint('secret-set', { name: headerSecret, value: 'HDR-OLD', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, headers: { 'X-Api-Key': `$DSH_SECRET_${headerSecret}` } },
  }
  await rt.save()
  const realSave = rt.save.bind(rt)
  let saveFailed = false
  rt.save = async (...args) => {
    if (!saveFailed && rt.state.connectors?.[id]?.custom?.url === 'https://server-b.test/mcp') {
      saveFailed = true
      throw new Error('save failed')
    }
    return realSave(...args)
  }
  const realEndpoint = rt.secretEndpoint
  let restoreRefused = false
  rt.secretEndpoint = async (action, body) => {
    if (!restoreRefused && action === 'secret-set' && body?.name === headerSecret && body?.value === 'HDR-OLD') {
      restoreRefused = true
      throw new Error('vault locked again')
    }
    return realEndpoint(action, body)
  }
  t.after(() => { rt.save = realSave; rt.secretEndpoint = realEndpoint })
  await assert.rejects(
    () => rt.connectorEndpoint('connector-update', { id, url: 'https://server-b.test/mcp' }),
    /save failed/,
  )
  assert.equal(restoreRefused, true)
  const saved = rt.state.connectors[id]
  assert.equal(saved.custom.url, 'https://server-a.test/mcp', 'the old address is kept')
  assert.equal(saved.credentialsTainted, true, 'the failed rollback still marks the row tainted')
  assert.notEqual(saved.oauthCleared, true, 'a non-OAuth connector must not get the oauthCleared latch')
  assert.equal(saved.account, undefined)
  const row = await ROW(rt, id)
  assert.equal(row.state, 'error', 'non-OAuth rollback failure is an error, not needs-sign-in')
  assert.equal(row.error, 'The saved credentials could not be restored. Re-enter them or add the connector again.')
  assert.equal(row.signInFailed, undefined, 'not presented as a failed sign-in')
  const disk = JSON.parse(readFileSync(join(home, 'state.json'), 'utf8'))
  assert.equal(disk.connectors[id].credentialsTainted, true, 'the taint is persisted on disk')
  assert.notEqual(disk.connectors[id].oauthCleared, true, 'no oauthCleared latch is persisted for a key connector')
})

test('connector cleanup keeps secrets still referenced by a saved MCP capability', async (t) => {
  const home = teamHome()
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, github: false })
  t.after(async () => { await ctx.dispose(); rmHome(home) })
  await rt.load()
  await rt.connectorEndpoint('connector-add', { name: 'CapRef', command: 'npx -y capref' })
  const id = (await rt.connectorsView()).connectors.find(row => row.name === 'CapRef' && row.custom === true).id
  const argRef = `CONNECTOR_${id.toUpperCase()}_ARG_CAP`
  const envRef = `CONNECTOR_${id.toUpperCase()}_CAP_TOKEN`
  await rt.secretEndpoint('secret-set', { name: argRef, value: 'ARG-CAP', scope: [] })
  await rt.secretEndpoint('secret-set', { name: envRef, value: 'ENV-CAP', scope: [] })
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: {
      ...rt.state.connectors[id].custom,
      args: ['--token', `$DSH_SECRET_${argRef}`],
      env: { CAP: `$DSH_SECRET_${envRef}` },
    },
  }
  rt.state.capabilities = {
    ...(rt.state.capabilities ?? {}),
    items: {
      ...(rt.state.capabilities?.items ?? {}),
      'cap-keep': {
        kind: 'mcp', transport: 'stdio', command: 'npx',
        args: ['--token', `$DSH_SECRET_${argRef}`],
        env: { CAP: `$DSH_SECRET_${envRef}` },
        approved: true,
      },
    },
  }
  await rt.save()

  // Removing both references from the connector must not delete the secrets while
  // the saved capability still reads them.
  await rt.connectorEndpoint('connector-update', { id, args: [], env: {} })
  assert.deepEqual(rt.state.connectors[id].custom.args, [])
  assert.deepEqual(rt.state.connectors[id].custom.env, {})
  assert.ok(rt.secretsView().find(item => item.name === argRef), 'capability args secret must survive connector cleanup')
  assert.ok(rt.secretsView().find(item => item.name === envRef), 'capability env secret must survive connector cleanup')

  // Once the capability no longer references them, the same cleanup deletes both.
  rt.state.capabilities.items['cap-keep'] = { kind: 'mcp', transport: 'stdio', command: 'npx', args: [], env: {}, approved: true }
  rt.state.connectors[id] = {
    ...rt.state.connectors[id],
    custom: { ...rt.state.connectors[id].custom, args: ['--token', `$DSH_SECRET_${argRef}`], env: { CAP: `$DSH_SECRET_${envRef}` } },
  }
  await rt.save()
  await rt.connectorEndpoint('connector-update', { id, args: [], env: {} })
  assert.equal(rt.secretsView().find(item => item.name === argRef), undefined, 'unreferenced args secret is deleted')
  assert.equal(rt.secretsView().find(item => item.name === envRef), undefined, 'unreferenced env secret is deleted')
})

test('connector-detail and connector-update are computer-only (never reachable from a paired phone)', async () => {
  const { TEAM_ENDPOINTS, COMPUTER_ONLY_ENDPOINTS, isComputerOnlyEndpoint, isTeamEndpoint } = await import('../src/shared/remote-endpoints.js')
  for (const endpoint of ['connector-detail', 'connector-update']) {
    assert.equal(isTeamEndpoint(endpoint), false, `${endpoint} must not be a team endpoint`)
    assert.equal(TEAM_ENDPOINTS.has(endpoint), false, `${endpoint} must be removed from TEAM_ENDPOINTS`)
    assert.equal(isComputerOnlyEndpoint(endpoint), true, `${endpoint} must classify as computer-only`)
    assert.equal(COMPUTER_ONLY_ENDPOINTS.has(endpoint), true, `${endpoint} must be in COMPUTER_ONLY_ENDPOINTS`)
  }
})
