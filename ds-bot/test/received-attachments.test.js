import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { HISTORY_PAGES_MAX } from '../src/host/constants.js'
import { receivedAttachmentAtPath } from '../src/host/received-attachments.js'
import { toolCallerBotId } from '../src/host/threads.js'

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

test('#3542 R2: native subagents read root bot uploads from root surface, current part history and earlierParts', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-subagent-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dshHome = join(base, 'dsh')
  const makeFile = (name) => {
    const p = join(dshHome, 'attachments', 'v1', name)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, name)
    return p
  }
  const surfPath = makeFile('surface.bin')
  const curPartPath = makeFile('current-part.bin')
  const earlierPath = makeFile('earlier-part.bin')
  const surfRef = { attachmentId: 'att-surf', name: 'surface.bin' }
  const curPartRef = { attachmentId: 'att-cur', name: 'current-part.bin' }
  const earlierRef = { attachmentId: 'att-earlier', name: 'earlier-part.bin' }
  const pathsByRef = new Map([[surfRef, surfPath], [curPartRef, curPartPath], [earlierRef, earlierPath]])
  const fileEvent = (ref, seq = 1) => ({ seq, type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } })

  const rootSession = {
    id: 'writer-chat',
    surface: { nodes: [1] },
    eventAt: seq => seq === 1 ? fileEvent(surfRef, 1) : undefined,
  }
  const childSession = {
    id: 'child-sess',
    header: { origin: 'subagent', parentSession: 'writer-chat' },
    surface: { nodes: [] },
    eventAt: () => undefined,
  }
  const grandchildSession = {
    id: 'grandchild-sess',
    header: { origin: 'subagent', parentSession: 'child-sess' },
    surface: { nodes: [] },
    eventAt: () => undefined,
  }
  const sessions = new Map([['writer-chat', rootSession], ['child-sess', childSession], ['grandchild-sess', grandchildSession]])
  const headers = {
    'writer-chat': { origin: 'main' },
    'child-sess': { origin: 'subagent', parentSession: 'writer-chat' },
    'grandchild-sess': { origin: 'subagent', parentSession: 'child-sess' },
  }
  const history = {
    'writer-chat': [fileEvent(curPartRef, 5), { seq: 4, type: 'assistant/message', data: { content: [] } }],
    'earlier-part-1': [fileEvent(earlierRef, 2)],
  }
  const pagesSeen = []
  const makeRt = (eventsFn) => ({
    dshHome,
    ctx: {
      get: name => name === 'attachments'
        ? { fileHostPath: ref => pathsByRef.get(ref) }
        : name === 'sessions' ? { get: id => sessions.get(id) } : undefined,
    },
    botOf: id => id === 'writer' ? { id: 'writer' } : undefined,
    selfOf: id => id === 'writer-chat' ? 'writer' : undefined,
    groupOwners: new Map(),
    partsOfThread: () => [
      { sessionId: 'earlier-part-1', throughSeq: 50 },
      { sessionId: 'writer-chat' },
    ],
    readSessionHeader: async id => headers[id],
    eventsBackwards: async function* (sid, _sig, _max, read) {
      pagesSeen.push(sid)
      read.pages = 1
      for (const ev of eventsFn(sid)) yield ev
      read.complete = true
    },
  })
  const resolveBot = async (rt, sid) => {
    const session = sessions.get(sid)
    return { agent: { id: sid, session }, botId: await toolCallerBotId(rt, { agent: { id: sid, session } }) }
  }

  // 1. Live root surface hit for child and grandchild (no history page needed for surface.bin).
  const rt1 = makeRt(() => [])
  for (const sid of ['child-sess', 'grandchild-sess']) {
    const { agent, botId } = await resolveBot(rt1, sid)
    assert.equal(botId, 'writer')
    assert.deepEqual(
      await receivedAttachmentAtPath(rt1, { agent }, realpathSync.native(surfPath), botId),
      { kind: 'file', ref: surfRef },
      `${sid} must read the attachment visible only on its root bot surface`,
    )
  }
  assert.deepEqual(pagesSeen, [], 'surface hits on root session must not trigger history pagination')

  // 2. Current part and earlierParts history hits for grandchild (surface compacted away).
  rootSession.surface.nodes = []
  rootSession.eventAt = () => undefined
  const rt2 = makeRt(sid => history[sid] ?? [])
  for (const [p, ref] of [[curPartPath, curPartRef], [earlierPath, earlierRef]]) {
    pagesSeen.length = 0
    const { agent, botId } = await resolveBot(rt2, 'grandchild-sess')
    assert.deepEqual(
      await receivedAttachmentAtPath(rt2, { agent }, realpathSync.native(p), botId),
      { kind: 'file', ref },
      'grandchild must find root current/earlier part uploads within shared history scan',
    )
    assert.deepEqual(pagesSeen.filter(sid => sid !== 'grandchild-sess').includes('writer-chat'), true)
  }
})

test('#3542 R2: cross-bot or unowned parent chains, cycles and over-deep chains never expose root uploads', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'dsb-attachment-crossbot-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const dshHome = join(base, 'dsh')
  const hostPath = join(dshHome, 'attachments', 'v1', 'secret.bin')
  mkdirSync(dirname(hostPath), { recursive: true })
  writeFileSync(hostPath, 'secret')
  const realPath = realpathSync.native(hostPath)
  const ref = { attachmentId: 'secret-att', name: 'secret.bin' }
  const ownerRoot = {
    id: 'writer-chat',
    surface: { nodes: [1] },
    eventAt: () => ({ type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }),
  }
  const otherRoot = {
    id: 'other-chat',
    surface: { nodes: [1] },
    eventAt: ownerRoot.eventAt,
  }
  const historyCalls = []
  const baseRt = {
    dshHome,
    ctx: { get: name => name === 'attachments' ? { fileHostPath: () => hostPath } : undefined },
    botOf: id => id === 'writer' || id === 'other' ? { id } : undefined,
    selfOf: id => id === 'writer-chat' ? 'writer' : id === 'other-chat' ? 'other' : undefined,
    groupOwners: new Map(),
    partsOfThread: () => [],
    async* eventsBackwards(sid) { historyCalls.push(sid); yield fileEvent(); },
    readSessionHeader: async id => undefined,
  }
  function fileEvent() {
    return { seq: 1, type: 'user/message', data: { content: [{ type: 'file', attachment: ref }] } }
  }
  const runFor = (session, botId = 'writer', rtExtra = {}) => receivedAttachmentAtPath(
    { ...baseRt, ...rtExtra },
    { agent: { id: session.id, session } },
    realPath,
    botId,
  )

  // Root belongs to another bot -> even if caller botId mismatches root ownership, refuse.
  const crossBotChild = { id: 'c-cross', header: { parentSession: 'other-chat' }, surface: { nodes: [] }, eventAt: () => undefined }
  assert.equal(await runFor(crossBotChild, 'writer'), undefined)
  // Chain crosses another bot's intermediate session before reaching writer-chat -> refuse.
  const crossIntermediate = { id: 'c-mid', header: { parentSession: 'other-chat' }, surface: { nodes: [] }, eventAt: () => undefined }
  const headersCross = { 'other-chat': { parentSession: 'writer-chat' } }
  assert.equal(await runFor(crossIntermediate, 'writer', { readSessionHeader: async id => headersCross[id] }), undefined)

  // Unowned chain ending at a root not owned by botId -> undefined.
  const orphanChild = { id: 'c-orphan', header: { parentSession: 'lost-parent' }, surface: { nodes: [] }, eventAt: () => undefined }
  assert.equal(await runFor(orphanChild, 'writer', { readSessionHeader: async () => ({}) }), undefined)

  // Cycle (2-cycle and self-cycle) must terminate promptly and return undefined.
  const cycA = { id: 'cyc-a', header: { parentSession: 'cyc-b' }, surface: { nodes: [] }, eventAt: () => undefined }
  const cycB = { id: 'cyc-b', header: { parentSession: 'cyc-a' }, surface: { nodes: [] }, eventAt: () => undefined }
  const cycRt = { readSessionHeader: async id => id === 'cyc-a' ? cycA.header : id === 'cyc-b' ? cycB.header : {} }
  assert.equal(await runFor(cycA, 'writer', cycRt), undefined)
  const selfLoop = { id: 'self-loop', header: { parentSession: 'self-loop' }, surface: { nodes: [] }, eventAt: () => undefined }
  assert.equal(await runFor(selfLoop, 'writer', { readSessionHeader: async id => id === selfLoop.id ? selfLoop.header : {} }), undefined)

  // Depth cap: 40 unowned intermediate parents before writer-chat must not be walked all the way.
  const headersDeep = {}
  for (let i = 0; i < 40; i += 1) headersDeep[`deep-${i}`] = { parentSession: i === 39 ? 'writer-chat' : `deep-${i + 1}` }
  const deepChild = { id: 'c-deep', header: { parentSession: 'deep-0' }, surface: { nodes: [] }, eventAt: () => undefined }
  assert.equal(await runFor(deepChild, 'writer', { readSessionHeader: async id => headersDeep[id] }), undefined)
  assert.deepEqual(historyCalls, [], 'rejected child chains must never trigger root history pagination')
})
