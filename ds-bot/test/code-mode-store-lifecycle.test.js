import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { ScriptSessionStore } from '../src/host/code-mode/session-store.js'
import { manifestEntry } from '../src/host/storage-manifest.js'
import { fakeContext } from './fake-ctx.js'

const bot = (id, name) => ({ id, sessionId: id, name, role: name, model: 'deepseek/v4', instructions: '', createdAt: 1 })
const team = () => ({
  version: 1,
  mainBotIds: ['m1'],
  revision: 1,
  whaleStored: true,
  bots: { m1: bot('m1', 'Chief'), b2: bot('b2', 'Writer') },
  rooms: {
    r1: { id: 'r1', name: 'Launch', named: true, members: ['m1', 'b2'], admin: 'm1', mode: 'everyone', notice: '', sessions: { m1: 'g1', b2: 'g2' }, seq: 0, log: [] },
  },
  exchanges: [],
  exchangeTurns: {},
  questions: {},
})
const saved = value => JSON.stringify({ version: 1, entries: [{ key: 'k', json: JSON.stringify(value), desc: '', updatedAt: 1 }] })

function startHost(t, { files, lockHolder }) {
  const home = mkdtempSync(join(tmpdir(), 'ds-bot-script-stores-'))
  const dir = join(home, 'script-stores')
  mkdirSync(dir)
  for (const name of files) writeFileSync(join(dir, name), saved(name))
  writeFileSync(join(home, 'state.json'), JSON.stringify(team()))
  if (lockHolder) writeFileSync(join(home, 'state.lock'), JSON.stringify(lockHolder))
  const ctx = fakeContext()
  const rt = createRuntime(ctx, { home, memoryReview: false }, {
    ctx,
    plugin: { apply: () => ({ disposeSync() {}, dispose() {} }) },
    config: { mode: 'layered' },
  })
  t.after(async () => {
    await ctx.dispose()
    rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  return { rt, dir, list: () => readdirSync(dir).sort() }
}

test('stores of a Bot or group that is gone are removed after load, without ever being opened', async (t) => {
  const { rt, list } = startHost(t, {
    files: [
      'bot-m1.json', 'bot-b2.json', 'group-r1-b2.json',
      'bot-gone.json', 'group-gone-m1.json', 'group-r1-gone.json', 'task-t1.json', 'bot-m1.json.tmp.123.4',
      'notes.txt',
    ],
  })
  await rt.load()
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'group-r1-b2.json', 'notes.txt'])

  rt.state.rooms.r1.members = ['m1']
  await rt.save()
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'notes.txt'], 'b2 left the group')

  delete rt.state.rooms.r1
  await rt.save()
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'notes.txt'])

  delete rt.state.bots.b2
  await rt.save()
  assert.deepEqual(list(), ['bot-m1.json', 'notes.txt'])
})

test('a host that only reads the team removes nothing', async (t) => {
  const files = ['bot-gone.json', 'bot-m1.json']
  const { rt, list } = startHost(t, {
    files,
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() },
  })
  await rt.load()
  assert.notEqual(rt.readOnly(), undefined)
  assert.deepEqual(list(), files)
})

test('a host that takes the team over removes the stores of Bots the other host deleted', async (t) => {
  const { rt, list } = startHost(t, {
    files: ['bot-b2.json', 'bot-m1.json', 'group-r1-b2.json'],
    lockHolder: { pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() },
  })
  await rt.load()
  assert.equal(list().length, 3)

  // The other host deletes b2 and closes before it cleans up.
  const next = team()
  delete next.bots.b2
  next.rooms.r1.members = ['m1']
  next.revision = 2
  writeFileSync(join(rt.home, 'state.json'), JSON.stringify(next))
  rmSync(join(rt.home, 'state.lock'))
  await rt.refresh()
  assert.equal(rt.readOnly(), undefined)
  assert.deepEqual(list(), ['bot-m1.json'])
})

test('a host whose lock was taken over removes nothing, even before it notices', async (t) => {
  const { rt, list } = startHost(t, { files: ['bot-m1.json', 'bot-b2.json'] })
  await rt.load()
  const home = rt.home
  writeFileSync(join(home, 'state.lock'), JSON.stringify({ pid: process.ppid, host: hostname(), token: 'other-owner', since: Date.now() }))
  writeFileSync(join(home, 'script-stores', 'bot-new.json'), saved('new'))
  assert.equal(rt.readOnly(), undefined)
  assert.equal(rt.teamWriteLease(), undefined)

  delete rt.state.bots.b2
  await rt.save().catch(() => {})
  assert.deepEqual(list(), ['bot-b2.json', 'bot-m1.json', 'bot-new.json'])
})

test('a store follows the write lease, reloads what another host saved, and stays gone once destroyed', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'ds-bot-store-unit-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const filePath = join(dir, 'bot-m1.json')
  let writable = false
  const store = new ScriptSessionStore({ filePath, canPersist: () => writable })
  const put = value => {
    const tx = store.beginTransaction()
    tx.set('k', value)
    tx.commit()
  }

  put('read-only')
  assert.equal(existsSync(filePath), false)

  writeFileSync(filePath, saved('from the other host'))
  store.reload()
  assert.equal(store.get('k'), 'from the other host')

  writable = true
  put('mine')
  assert.match(readFileSync(filePath, 'utf8'), /mine/)

  rmSync(filePath)
  store.reload()
  assert.equal(store.get('k'), undefined, 'the other host removed the file')

  put('mine again')
  writeFileSync(filePath, '')
  store.reload()
  assert.equal(store.get('k'), undefined, 'the file holds nothing')

  put('mine again')
  store.destroy()
  assert.throws(() => put('late script'), /Nothing was saved/)
  assert.equal(store.get('k'), undefined)
  assert.equal(existsSync(filePath), false)
})

test('script-stores is fenced from Bots and moves with the data folder', () => {
  const entry = manifestEntry('script-stores')
  assert.equal(entry.hideFromBots, true)
  assert.equal(entry.privacyTier, 'host')
  assert.equal(entry.privacyShared, true)
  assert.equal(entry.moveWithData, true)
})
