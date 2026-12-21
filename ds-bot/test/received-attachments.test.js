import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { HISTORY_PAGES_MAX } from '../src/host/constants.js'
import { receivedAttachmentAtPath } from '../src/host/received-attachments.js'

test('#3542 R2: received attachment paths work with an alias above the data directory', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-alias-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storage = join(base, 'storage')
  const alias = join(base, 'alias')
  mkdirSync(storage)
  symlinkSync(storage, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const dshHome = join(alias, 'dsh')
  const hostPath = join(dshHome, 'attachments', 'v1', 'upload')
  mkdirSync(dirname(hostPath), { recursive: true })
  writeFileSync(hostPath, 'attachment fixture')
  const ref = { attachmentId: 'fixture', name: 'report.txt' }
  const owner = { id: 'writer' }
  const session = {
    id: 'writer-chat',
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }),
  }
  const rt = {
    dshHome,
    ctx: { get: name => name === 'attachments' ? { fileHostPath: item => item === ref ? hostPath : undefined } : undefined },
    botOf: id => id === owner.id ? owner : undefined,
    selfOf: id => id === session.id ? owner.id : undefined,
    partsOfThread: () => [],
    async* eventsBackwards() {},
  }
  const exec = { agent: { id: session.id, session } }
  const physicalPath = realpathSync.native(hostPath)
  const received = path => receivedAttachmentAtPath(rt, exec, path, owner.id)
  assert.deepEqual(await Promise.all([received(hostPath), received(physicalPath)]), [
    { kind: 'file', ref }, { kind: 'file', ref },
  ], 'the service path and its physical spelling identify the same received file')

  const link = join(dirname(hostPath), 'upload-link')
  try {
    symlinkSync(physicalPath, link, 'file')
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error
    t.diagnostic('Creating file links requires privileges unavailable on this Windows host.')
    return
  }
  assert.equal(await received(link), undefined, 'the leaf must be a regular file')
})

test('#3542 R3: surface nodes are scanned newest-first and prefix-filtered before extra realpath checks', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-order-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const storage = join(base, 'storage')
  const alias = join(base, 'alias')
  mkdirSync(storage)
  symlinkSync(storage, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const dshHome = join(alias, 'dsh')
  const olderPath = join(dshHome, 'attachments', 'v1', 'older.txt')
  const newerPath = join(dshHome, 'attachments', 'v1', 'newer.txt')
  mkdirSync(dirname(olderPath), { recursive: true })
  writeFileSync(olderPath, 'old')
  writeFileSync(newerPath, 'new')
  const olderRef = { attachmentId: 'old', name: 'older.txt' }
  const newerRef = { attachmentId: 'new', name: 'newer.txt' }
  const owner = { id: 'writer' }
  const visited = []
  const events = new Map([
    [1, { type: 'user/message', data: { content: [{ type: 'file', attachment: olderRef }] } }],
    [2, { type: 'user/message', data: { content: [{ type: 'file', attachment: newerRef }] } }],
  ])
  const session = {
    id: 'writer-chat',
    surface: { nodes: [1, 2] },
    eventAt: seq => {
      visited.push(seq)
      return events.get(seq)
    },
  }
  const rt = {
    dshHome,
    ctx: {
      get: name => name === 'attachments'
        ? { fileHostPath: item => item === olderRef ? olderPath : item === newerRef ? newerPath : undefined }
        : undefined,
    },
    botOf: id => id === owner.id ? owner : undefined,
    selfOf: id => id === session.id ? owner.id : undefined,
    partsOfThread: () => [],
    async* eventsBackwards() {},
  }
  const exec = { agent: { id: session.id, session } }
  const newestHit = await receivedAttachmentAtPath(rt, exec, realpathSync.native(newerPath), owner.id)
  assert.deepEqual(newestHit, { kind: 'file', ref: newerRef })
  assert.deepEqual(visited, [2], 'the newest surface node should match first without scanning older nodes')

  visited.length = 0
  const olderHit = await receivedAttachmentAtPath(rt, exec, realpathSync.native(olderPath), owner.id)
  assert.deepEqual(olderHit, { kind: 'file', ref: olderRef })
  assert.deepEqual(visited, [2, 1], 'scanning newest-first still resolves earlier surface uploads')
})

test('#3542 Margo-1: symlinked subdirectory inside attachments root matches both canonical and link spellings', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-subdir-link-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dshHome = join(base, 'dsh')
  const canonicalDir = join(dshHome, 'attachments', 'store', 'v1')
  const linkDir = join(dshHome, 'attachments', 'v1')
  const outsideFile = join(base, 'outside.txt')
  mkdirSync(canonicalDir, { recursive: true })
  writeFileSync(outsideFile, 'outside')
  symlinkSync(canonicalDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir')

  const canonicalPath = join(canonicalDir, 'upload.txt')
  const symlinkedPath = join(linkDir, 'upload.txt')
  const otherPath = join(canonicalDir, 'other.txt')
  writeFileSync(canonicalPath, 'received')
  writeFileSync(otherPath, 'unreceived')

  const ref = { attachmentId: 'subdir-file', name: 'upload.txt' }
  const owner = { id: 'writer' }
  const session = {
    id: 'writer-chat',
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }),
  }
  const makeRt = reportedHostPath => ({
    dshHome,
    ctx: { get: name => name === 'attachments' ? { fileHostPath: item => item === ref ? reportedHostPath : undefined } : undefined },
    botOf: id => id === owner.id ? owner : undefined,
    selfOf: id => id === session.id ? owner.id : undefined,
    partsOfThread: () => [],
    async* eventsBackwards() {},
  })
  const exec = { agent: { id: session.id, session } }

  // Service reports symlink spelling; caller reads either canonical or symlink path.
  const viaLinkService = path => receivedAttachmentAtPath(makeRt(symlinkedPath), exec, path, owner.id)
  assert.deepEqual(await viaLinkService(canonicalPath), { kind: 'file', ref })
  assert.deepEqual(await viaLinkService(symlinkedPath), { kind: 'file', ref })
  assert.equal(await viaLinkService(otherPath), undefined)

  // Service reports canonical spelling; caller reads symlink spelling.
  const viaCanonicalService = path => receivedAttachmentAtPath(makeRt(canonicalPath), exec, path, owner.id)
  assert.deepEqual(await viaCanonicalService(symlinkedPath), { kind: 'file', ref })
  assert.deepEqual(await viaCanonicalService(canonicalPath), { kind: 'file', ref })

  // Service path outside attachments root must never authorize even when pointing at a real file.
  assert.equal(await receivedAttachmentAtPath(makeRt(outsideFile), exec, outsideFile, owner.id), undefined)

  // Leaf symlink stays rejected.
  const leafLink = join(canonicalDir, 'leaf-link.txt')
  try {
    symlinkSync(canonicalPath, leafLink, 'file')
  } catch (error) {
    if (process.platform !== 'win32' || !['EPERM', 'EACCES'].includes(error.code)) throw error
    t.diagnostic('Creating file links requires privileges unavailable on this Windows host.')
    return
  }
  assert.equal(await viaLinkService(leafLink), undefined, 'leaf symlink must be rejected')
})

test('#3542 Margo-2: multi-part history scan shares a bounded total page budget and finds earlier hits inside budget', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-budget-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dshHome = join(base, 'dsh')
  const filePath = join(dshHome, 'attachments', 'v1', 'earlier.txt')
  const missPath = join(dshHome, 'attachments', 'v1', 'missing.txt')
  mkdirSync(dirname(filePath), { recursive: true })
  writeFileSync(filePath, 'earlier')
  writeFileSync(missPath, 'missing')
  const ref = { attachmentId: 'earlier-att', name: 'earlier.txt' }
  const owner = { id: 'writer' }
  const session = {
    id: 'part-4',
    surface: { nodes: [] },
    eventAt: () => undefined,
  }
  const parts = [
    { sessionId: 'part-1', throughSeq: 100 },
    { sessionId: 'part-2', throughSeq: 200 },
    { sessionId: 'part-3', throughSeq: 300 },
    { sessionId: 'part-4' },
  ]
  const exec = { agent: { id: session.id, session } }

  // Case A: unmatched path across 4 large parts stops once shared HISTORY_PAGES_MAX budget is spent.
  const missCalls = []
  const warnings = []
  let missPagesFetched = 0
  const missRt = {
    dshHome,
    ctx: { get: name => name === 'attachments' ? { fileHostPath: () => filePath } : undefined },
    botOf: id => id === owner.id ? owner : undefined,
    selfOf: id => id === session.id ? owner.id : undefined,
    partsOfThread: () => parts,
    warn: (...args) => warnings.push(args),
    async* eventsBackwards(sid, _signal, maxPages, read) {
      missCalls.push({ sid, maxPages })
      read.complete = false
      read.capped = false
      read.pages = 0
      const available = 25
      for (let p = 0; p < available; p += 1) {
        if (p >= maxPages) {
          read.capped = true
          return
        }
        read.pages = p + 1
        missPagesFetched += 1
        yield { seq: p, type: 'assistant/message', data: { content: [] } }
      }
      read.complete = true
    },
  }
  assert.equal(await receivedAttachmentAtPath(missRt, exec, missPath, owner.id), undefined)
  assert.equal(missPagesFetched, HISTORY_PAGES_MAX)
  assert.deepEqual(missCalls, [
    { sid: 'part-4', maxPages: HISTORY_PAGES_MAX },
    { sid: 'part-3', maxPages: HISTORY_PAGES_MAX - 25 },
  ], 'later parts beyond the shared page budget must not be scanned')
  assert.equal(warnings.length, 1)

  // Case B: earlier part upload within the shared budget still resolves accurately.
  const hitCalls = []
  const hitRt = {
    ...missRt,
    warn: (...args) => warnings.push(args),
    async* eventsBackwards(sid, _signal, maxPages, read) {
      hitCalls.push({ sid, maxPages })
      read.complete = false
      read.capped = false
      read.pages = 0
      const available = sid === 'part-4' ? 15 : 10
      for (let p = 0; p < available; p += 1) {
        if (p >= maxPages) {
          read.capped = true
          return
        }
        read.pages = p + 1
        if (sid === 'part-3' && p === 9) {
          yield { seq: 10, type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }
        } else {
          yield { seq: p, type: 'assistant/message', data: { content: [] } }
        }
      }
      read.complete = true
    },
  }
  warnings.length = 0
  assert.deepEqual(await receivedAttachmentAtPath(hitRt, exec, filePath, owner.id), { kind: 'file', ref })
  assert.deepEqual(hitCalls, [
    { sid: 'part-4', maxPages: HISTORY_PAGES_MAX },
    { sid: 'part-3', maxPages: HISTORY_PAGES_MAX - 15 },
  ])
  assert.equal(warnings.length, 0)
})
