import assert from 'node:assert/strict'
import fs from 'node:fs'
import fsp from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { fakeContext } from './fake-ctx.js'

async function fixture(t) {
  const home = fs.mkdtempSync(join(tmpdir(), 'ds-card-revision-'))
  const path = join(home, 'state.json')
  fs.writeFileSync(path, JSON.stringify({
    version: 1, mainBotIds: ['writer'],
    bots: { writer: { id: 'writer', sessionId: 'writer', name: 'Writer', role: 'Write', createdAt: 1 } },
    rooms: {}, agents: {}, exchanges: [], exchangeTurns: {}, prefs: {}, revision: 0,
  }))
  const followups = []
  const ctx = fakeContext()
  Object.assign(ctx, {
    sessionController: { resolveAgent: async id => ({ agent: { session: { id }, followup: message => followups.push(message) } }) },
    sessions: { flush: async () => {} },
  })
  t.after(async () => {
    await ctx.dispose()
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 })
  })
  const rt = createRuntime(ctx, { home })
  await rt.load()
  const tool = rt.teamTools.find(entry => entry.name === 'ask_user')
  const ask = (callId, args) => tool.execute(args, { agent: { id: 'writer' }, callId, concludeTurn() {} })
  await ask('original', { question: 'Choose', options: [{ label: 'One' }, { label: 'Two' }] })
  const original = rt.state.questions.writer
  const db = rt.coordDb
  const waits = () => db.listWaits({ workId: original.workId, status: 'open' }).filter(wait => wait.kind === 'user_question')
  const targets = () => waits().map(wait => wait.targetId)
  assert.deepEqual(targets(), [`question:${original.id}`])
  const revise = withdraw => ask('review', {
    revises: original.id, question: 'Choose again', detail: 'Only One is available.',
    options: withdraw ? [] : [{ label: 'One' }],
  })
  const notifications = []
  rt.onCardClosed(event => notifications.push(event))
  const assertRestored = async () => {
    assert.equal(rt.state.questions.writer, original)
    assert.equal(rt.state.questionBacklog.writer, undefined)
    assert.equal(rt.state.closedCards.writer?.original, undefined)
    const disk = JSON.parse(fs.readFileSync(path, 'utf8'))
    assert.equal(disk.questions.writer.id, original.id)
    assert.equal(disk.questionBacklog?.writer, undefined)
    assert.equal(disk.closedCards?.writer?.original, undefined)
    assert.deepEqual(targets(), [`question:${original.id}`])
    assert.equal(notifications.length, 0)
    await rt.answerQuestion('writer', original.id, { selected: ['Two'] })
    assert.deepEqual(targets(), [])
    assert.equal(followups.length, 1)
  }
  return { rt, db, path, home, original, targets, revise, assertRestored, notifications }
}

for (const withdraw of [false, true]) {
  const mode = withdraw ? 'withdraw' : 'replace'
  test(`card revision: ${mode} rolls back a failed wait cancellation`, async t => {
    const { db, revise, assertRestored } = await fixture(t)
    const resolve = db.resolveWait
    db.resolveWait = () => { throw new Error('injected SQLite failure') }
    try {
      await assert.rejects(revise(withdraw), /injected SQLite failure/)
    } finally {
      db.resolveWait = resolve
    }
    await assertRestored()
  })

  test(`card revision: ${mode} survives an actual filesystem write error`, async t => {
    const { home, path, revise, assertRestored } = await fixture(t)
    const write = fsp.writeFile
    // Exercise the real store and fs.writeFile, directing just this staged
    // write to an existing directory instead of mocking rt.save.
    fsp.writeFile = (file, ...args) => write(String(file).startsWith(`${path}.`) ? home : file, ...args)
    syncBuiltinESMExports()
    try {
      await assert.rejects(revise(withdraw), error => ['EISDIR', 'EACCES', 'EPERM'].includes(error.code))
    } finally {
      fsp.writeFile = write
      syncBuiltinESMExports()
    }
    await assertRestored()
  })

  test(`card revision: ${mode} publishes one consistent state and closes only its own wait`, async t => {
    const { rt, path, original, targets, revise, notifications } = await fixture(t)
    await revise(withdraw)
    const next = rt.state.questions.writer
    assert.notEqual(next?.id, original.id)
    assert.deepEqual(targets(), withdraw ? [] : [`question:${next.id}`])
    const disk = JSON.parse(fs.readFileSync(path, 'utf8'))
    assert.equal(disk.questions.writer?.id, next?.id)
    assert.equal(disk.closedCards.writer.original.kind, withdraw ? 'withdrawn' : 'revised')
    assert.equal(notifications.length, 1)
  })
}

test('card revision: a SQLite commit failure after rename restores the old file', async t => {
  const { db, path, original, revise, assertRestored } = await fixture(t)
  const transaction = db.transaction
  db.transaction = run => transaction(() => {
    const value = run()
    if (JSON.parse(fs.readFileSync(path, 'utf8')).questions.writer?.id !== original.id) {
      throw new Error('injected commit failure after rename')
    }
    return value
  })
  try {
    await assert.rejects(revise(false), /injected commit failure after rename/)
  } finally {
    db.transaction = transaction
  }
  await assertRestored()
})

test('card revision: a failed replacement wait leaves the exact original actionable', async t => {
  const { db, revise, assertRestored } = await fixture(t)
  const add = db.addWait
  db.addWait = () => { throw new Error('injected wait creation failure') }
  try {
    await assert.rejects(revise(false), /injected wait creation failure/)
  } finally {
    db.addWait = add
  }
  await assertRestored()
})

test('card revision: a failed final rename rolls back both SQLite writes', async t => {
  const { path, revise, assertRestored } = await fixture(t)
  const rename = fs.renameSync
  fs.renameSync = (src, dest) => {
    if (dest === path) throw Object.assign(new Error('injected rename failure'), { code: 'EIO' })
    return rename(src, dest)
  }
  syncBuiltinESMExports()
  try {
    await assert.rejects(revise(false), /injected rename failure/)
  } finally {
    fs.renameSync = rename
    syncBuiltinESMExports()
  }
  await assertRestored()
})

test('card revision: an answer during the staged write wins without publishing a replacement', async t => {
  const { rt, path, original, targets, revise, notifications } = await fixture(t)
  const entered = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const write = fsp.writeFile
  fsp.writeFile = async (file, ...args) => {
    if (String(file).startsWith(`${path}.`)) {
      entered.resolve()
      await resume.promise
    }
    return write(file, ...args)
  }
  syncBuiltinESMExports()
  let answer
  const editing = assert.rejects(revise(false), error => error.code === 'bot/stale')
  try {
    await entered.promise
    assert.equal(rt.state.questions.writer, original)
    assert.deepEqual(targets(), [`question:${original.id}`])
    answer = rt.answerQuestion('writer', original.id, { selected: ['Two'] })
  } finally {
    fsp.writeFile = write
    syncBuiltinESMExports()
    resume.resolve()
  }
  await Promise.all([editing, answer])
  assert.deepEqual(targets(), [])
  assert.equal(rt.state.questions.writer, undefined)
  assert.equal(JSON.parse(fs.readFileSync(path, 'utf8')).questions.writer, undefined)
  assert.equal(notifications.length, 0)
})

test('card revision: withdrawing the last wait wakes a queued message, replacing it does not', async t => {
  for (const withdraw of [false, true]) {
    const { rt, db, original, revise } = await fixture(t)
    const kicked = []
    rt.kickScheduler = ({ workId }) => { kicked.push(workId) }
    db.receiveMessage({ workId: original.workId, kind: 'request', bodyPreview: 'pending', wake: false })
    await revise(withdraw)
    assert.deepEqual(kicked, withdraw ? [original.workId] : [])
  }
})
