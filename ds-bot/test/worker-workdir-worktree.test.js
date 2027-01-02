import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createRuntime } from '../index.js'
import { SCHEMA_VERSION, openCoordinationDb } from '../src/host/coordination-db.js'
import { install as installLocalAgents } from '../src/host/local-agents/index.js'
import { install as installTools } from '../src/host/tools.js'
import { changeWorkerConfig, normalizeWorkerConfig } from '../src/host/worker-routing.js'
import { install as installWorkers } from '../src/host/worker-sessions.js'
import {
  MANAGED_BRANCH_RE,
  WORKTREE_MARKER_FILE,
  cleanupManagedWorktree,
  createManagedWorktree,
  defaultWorktreeRoot,
  findEnclosingGitRepoRoot,
  foldLockPath,
  inspectManagedWorktree,
  isWithinCanonical,
  lockKeyOf,
  pathsOverlap,
  resolveWorktreeRoot,
  sameCanonicalPath,
  sanitizeGitEnv,
  validateWorktreeRoot,
} from '../src/host/worker-worktree.js'
import { COMPUTER_ONLY_ENDPOINTS } from '../src/shared/remote-endpoints.js'
import { fakeContext } from './fake-ctx.js'

const REAL_TMP = () => realpathSync.native(mkdtempSync(join(tmpdir(), 'dsb-wt-test-')))
const DIR_LINK_TYPE = process.platform === 'win32' ? 'junction' : 'dir'

function cleanupDir(dir) {
  rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 })
}

function gitSync(cwd, ...args) {
  return execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], {
    cwd,
    encoding: 'utf8',
    windowsHide: true,
    env: sanitizeGitEnv(process.env),
  }).trim()
}

function initGitRepo(dir, { commit = true, subdirs = [] } = {}) {
  mkdirSync(dir, { recursive: true })
  gitSync(dir, 'init', '-b', 'main')
  gitSync(dir, 'config', 'user.name', 'Test User')
  gitSync(dir, 'config', 'user.email', 'test@example.com')
  for (const sub of subdirs) {
    mkdirSync(join(dir, sub), { recursive: true })
    writeFileSync(join(dir, sub, 'file.txt'), `hello from ${sub}\n`, 'utf8')
  }
  if (commit) {
    writeFileSync(join(dir, 'README.md'), '# test repo\n', 'utf8')
    gitSync(dir, 'add', '.')
    gitSync(dir, 'commit', '-m', 'initial commit')
  }
  return realpathSync.native(dir)
}

function makeSubdir(parent, name) {
  const dir = join(parent, name)
  mkdirSync(dir, { recursive: true })
  return realpathSync.native(dir)
}

function makeWorkerHarness(t, root, patch = {}) {
  const dshHome = patch.dshHome ?? makeSubdir(root, 'dsh')
  const home = patch.home ?? makeSubdir(dshHome, 'bot')
  const baseDir = patch.baseDir ?? makeSubdir(root, 'base')
  const db = openCoordinationDb({ home })
  const raw = new DatabaseSync(db.path)
  const ctx = fakeContext({
    services: {
      agents: patch.agents ?? new Map(),
    },
  })
  const bots = patch.bots ?? {
    b1: {
      id: 'b1',
      name: 'RouterBot',
      sessionId: 'dm-1',
      workMode: 'router',
      model: 'test/model',
      workerModel: 'test/worker',
      workDir: baseDir,
      extraDirs: patch.extraDirs ?? [],
      ...patch.bot,
    },
  }
  const rooms = patch.rooms ?? {}
  const archived = []
  ctx.workspaceRegistry = {
    archiveSession: async (sid, opts) => {
      archived.push({ sid, opts })
    },
  }
  const rt = {
    ctx,
    dshHome,
    home,
    config: patch.config ?? {},
    state: {
      bots,
      rooms,
      prefs: {
        workerConfig: patch.workerConfig ?? { defaultModel: 'test/worker', profiles: [] },
      },
      exchangeTurns: {},
    },
    coordDb: db,
    existingCoordDb: () => db,
    onAdopted() {},
    teamTools: [],
    chatOwners: new Map([['dm-1', 'b1'], ...(patch.chatOwners ?? [])]),
    taskOwners: new Map(),
    groupOwners: new Map(patch.groupOwners ?? []),
    workerOwners: new Map(),
    botOf: id => bots[id],
    selfOf: id => (id === 'dm-1' ? 'b1' : patch.groupOwners?.find(([sid]) => sid === id)?.[1]?.botId),
    chatOf: id => bots[id]?.sessionId,
    roomOf: id => rooms[id],
    workDirOf: ({ botId, roomId }) => {
      if (roomId && rooms[roomId]?.workDir !== undefined) return rooms[roomId].workDir
      return bots[botId]?.workDir
    },
    extraDirsOf: ({ botId, roomId }) => {
      if (roomId && rooms[roomId]?.workDir !== undefined) return rooms[roomId].extraDirs ?? []
      return [...(bots[botId]?.extraDirs ?? []), ...(roomId ? rooms[roomId]?.extraDirs ?? [] : [])]
    },
    teamFolder: () => baseDir,
    isFolder: async dir => {
      try {
        const st = await import('node:fs/promises').then(m => m.stat(dir))
        return st.isDirectory()
      } catch {
        return false
      }
    },
    real: async dir => {
      try {
        return realpathSync.native(dir)
      } catch {
        return dir
      }
    },
    guarded: async dir => {
      const target = lockKeyOf(dir)
      for (const protectedDir of [dshHome, home, ...(patch.guardedDirs ?? [])]) {
        if (pathsOverlap(target, lockKeyOf(protectedDir))) return true
      }
      return false
    },
    privateClash: async (dir, opts = {}) => {
      for (const [id, entry] of Object.entries(bots)) {
        if (entry.private !== true || id === opts.except) continue
        for (const p of [entry.workDir, ...(entry.extraDirs ?? [])].filter(Boolean)) {
          if (pathsOverlap(dir, p)) return entry
        }
      }
      return undefined
    },
    readOnly() {},
    readSessionEvidence: async () => ({ status: 'ok', events: [] }),
    resolveModel: async model => model,
    resolveEffort: async (_m, effort) => effort,
    createSession: async () => `ws-${Math.random().toString(36).slice(2, 10)}`,
    withSessionLease: async (_sid, fn) => fn(),
    resolveAgent: async sid => ({
      id: sid,
      session: { id: sid, snapshotEvents: () => [] },
      whenIdle: async () => {},
      followup() {},
      cancel() {},
    }),
    hideBotUnusedTools() {},
    refreshToolScopeForSession: async () => {},
    applyPermission: async () => {},
    selectSessionModel: async () => {},
    ensureCapabilities: async () => {},
    stopSessionJobs: async () => {},
    closeLocalAgentSession: async () => {},
    cancelApprovals() {},
    save: async () => {},
    redactSecrets: v => v,
    warn() {},
    isLocalAgentRef: ref => typeof ref === 'string' && ref.startsWith('local-'),
    localAgentReadOnlyTier: () => 'sandbox',
    ...patch.rtOverrides,
  }
  installWorkers(rt)
  t.after(async () => {
    await ctx.dispose()
    raw.close()
    db.close()
    if (patch.cleanupRoot !== false) cleanupDir(root)
  })
  const tool = name => rt.teamTools.find(entry => entry.name === name)
  const dmExec = (callId = 'c1', sessionId = 'dm-1') => ({
    agent: { id: sessionId, session: { id: sessionId, snapshotEvents: () => [] } },
    callId,
  })
  return { rt, db, raw, ctx, bots, rooms, baseDir, dshHome, home, archived, tool, dmExec }
}

const waitUntil = async (pred, { timeoutMs = 5000, stepMs = 10, label = 'condition' } = {}) => {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (pred()) return
    await new Promise(resolve => setTimeout(resolve, stepMs))
  }
  assert.ok(pred(), `timed out after ${timeoutMs}ms waiting for ${label}`)
}

// --- 1. Per-task work_dir authorization boundary ---

test('per-task work_dir accepts authorized roots/subdirs/relative paths and rejects all boundary escapes', async (t) => {
  const root = REAL_TMP()

  const baseDir = makeSubdir(root, 'base')
  const baseSub = makeSubdir(baseDir, 'sub/deep')
  const extraDir = makeSubdir(root, 'extra')
  const extraSub = makeSubdir(extraDir, 'pkg')
  const outsideDir = makeSubdir(root, 'outside')
  const privateDir = makeSubdir(root, 'private-bot-dir')
  const roomDir = makeSubdir(root, 'room-dir')
  const roomSub = makeSubdir(roomDir, 'nested')
  const wtRoot = makeSubdir(root, 'managed-wts')
  const wtInside = makeSubdir(wtRoot, 'wt-fake')
  const regularFile = join(baseDir, 'note.txt')
  writeFileSync(regularFile, 'not a dir\n', 'utf8')
  const escapeLink = join(baseDir, 'escape-link')
  symlinkSync(outsideDir, escapeLink, DIR_LINK_TYPE)

  const h = makeWorkerHarness(t, root, {
    baseDir,
    extraDirs: [extraDir],
    workerConfig: { defaultModel: 'test/worker', profiles: [], worktreeRoot: wtRoot },
    bots: {
      b1: {
        id: 'b1', name: 'Router', sessionId: 'dm-1', workMode: 'router', model: 'test/model',
        workerModel: 'test/worker', workDir: baseDir, extraDirs: [extraDir],
      },
      priv: {
        id: 'priv', name: 'Secret', sessionId: 'dm-priv', workMode: 'router', model: 'test/model',
        workerModel: 'test/worker', private: true, workDir: privateDir, extraDirs: [],
      },
    },
    rooms: {
      r1: { id: 'r1', name: 'Group', members: ['b1'], workDir: roomDir, extraDirs: [] },
    },
    chatOwners: [['dm-priv', 'priv']],
    groupOwners: [['grp-1', { roomId: 'r1', botId: 'b1' }]],
    rtOverrides: {
      selfOf: id => (id === 'dm-1' ? 'b1' : id === 'dm-priv' ? 'priv' : id === 'grp-1' ? 'b1' : undefined),
    },
  })
  const start = h.tool('worker_start')

  // Authorized: omitted (default base), explicit base, subdir, relative, extraDir, extraSub
  const wDefault = JSON.parse(await start.execute({ title: 'def', goal: 'g' }, h.dmExec('w1')))
  const wBase = JSON.parse(await start.execute({ title: 'base', goal: 'g', work_dir: baseDir }, h.dmExec('w2')))
  const wSub = JSON.parse(await start.execute({ title: 'sub', goal: 'g', work_dir: baseSub }, h.dmExec('w3')))
  const wRel = JSON.parse(await start.execute({ title: 'rel', goal: 'g', work_dir: 'sub/deep' }, h.dmExec('w4')))
  const wExtra = JSON.parse(await start.execute({ title: 'extra', goal: 'g', work_dir: extraDir }, h.dmExec('w5')))
  const wExtraSub = JSON.parse(await start.execute({ title: 'esub', goal: 'g', work_dir: extraSub }, h.dmExec('w6')))
  assert.ok(sameCanonicalPath(h.db.workers.get(wDefault.id).workDir, baseDir))
  assert.ok(sameCanonicalPath(h.db.workers.get(wBase.id).workDir, baseDir))
  assert.ok(sameCanonicalPath(h.db.workers.get(wSub.id).workDir, baseSub))
  assert.ok(sameCanonicalPath(h.db.workers.get(wRel.id).workDir, baseSub))
  assert.ok(sameCanonicalPath(h.db.workers.get(wExtra.id).workDir, extraDir))
  assert.ok(sameCanonicalPath(h.db.workers.get(wExtraSub.id).workDir, extraSub))

  // Rejections on normal router Bot
  await assert.rejects(() => start.execute({ title: 'oob', goal: 'g', work_dir: outsideDir }, h.dmExec('r1')), /outside the authorized/)
  await assert.rejects(() => start.execute({ title: 'missing', goal: 'g', work_dir: join(baseDir, 'nope') }, h.dmExec('r2')), /does not exist/)
  await assert.rejects(() => start.execute({ title: 'file', goal: 'g', work_dir: regularFile }, h.dmExec('r3')), /not a directory/)
  await assert.rejects(() => start.execute({ title: 'link', goal: 'g', work_dir: escapeLink }, h.dmExec('r4')), /outside the authorized/)
  await assert.rejects(() => start.execute({ title: 'priv-clash', goal: 'g', work_dir: privateDir }, h.dmExec('r5')), /outside the authorized|private Bot/)
  await assert.rejects(() => start.execute({ title: 'wt-inside', goal: 'g', work_dir: wtInside }, h.dmExec('r6')), /outside the authorized|managed worktree root/)

  // Even if managed worktreeRoot or dshHome is explicitly inside extraDirs, hard security guards reject it
  h.bots.b1.extraDirs.push(h.dshHome, wtRoot, privateDir)
  await assert.rejects(() => start.execute({ title: 'guard-dsh', goal: 'g', work_dir: h.dshHome }, h.dmExec('r7')), /protected data folder/)
  await assert.rejects(() => start.execute({ title: 'guard-home', goal: 'g', work_dir: h.home }, h.dmExec('r8')), /protected data folder/)
  await assert.rejects(() => start.execute({ title: 'guard-priv', goal: 'g', work_dir: privateDir }, h.dmExec('r9')), /private Bot folder/)
  await assert.rejects(() => start.execute({ title: 'guard-wt', goal: 'g', work_dir: wtInside }, h.dmExec('r10')), /managed worktree root/)
  h.bots.b1.extraDirs = [extraDir]

  // Private Bot cannot escape its own workDir
  const wPrivOk = JSON.parse(await start.execute({ title: 'p-ok', goal: 'g', work_dir: privateDir }, h.dmExec('p1', 'dm-priv')))
  assert.ok(sameCanonicalPath(h.db.workers.get(wPrivOk.id).workDir, privateDir))
  await assert.rejects(() => start.execute({ title: 'p-esc', goal: 'g', work_dir: baseDir }, h.dmExec('p2', 'dm-priv')), /outside the authorized/)

  // Group room.workDir fence: nested subdir allowed, Bot baseDir/extraDir outside roomDir rejected
  const wRoomOk = JSON.parse(await start.execute({ title: 'g-ok', goal: 'g', work_dir: roomSub }, h.dmExec('g1', 'grp-1')))
  assert.ok(sameCanonicalPath(h.db.workers.get(wRoomOk.id).workDir, roomSub))
  await assert.rejects(() => start.execute({ title: 'g-esc', goal: 'g', work_dir: baseDir }, h.dmExec('g2', 'grp-1')), /outside the authorized/)
  await assert.rejects(() => start.execute({ title: 'g-esc2', goal: 'g', work_dir: extraDir }, h.dmExec('g3', 'grp-1')), /outside the authorized/)
})

// --- 2. Prefix-overlap RW lock matrix ---

test('path folding and overlap semantics differ cleanly across win32, darwin, and linux', () => {
  // win32: case-insensitive, backslash normalized
  assert.equal(foldLockPath('C:\\Repo\\Sub\\', 'win32'), 'c:\\repo\\sub')
  assert.equal(pathsOverlap('C:\\Repo', 'c:\\repo\\sub', 'win32'), true)
  assert.equal(pathsOverlap('C:\\Repo', 'C:\\Repo-2', 'win32'), false)
  assert.equal(sameCanonicalPath('C:\\Repo\\', 'c:\\repo', 'win32'), true)

  // darwin: case-insensitive POSIX
  assert.equal(foldLockPath('/Volumes/Work/Repo/', 'darwin'), '/volumes/work/repo')
  assert.equal(pathsOverlap('/Volumes/Work/Repo', '/volumes/work/repo/pkg', 'darwin'), true)
  assert.equal(pathsOverlap('/Volumes/Work/Repo', '/Volumes/Work/Repo-2', 'darwin'), false)

  // linux: case-sensitive POSIX
  assert.equal(foldLockPath('/srv/Repo/', 'linux'), '/srv/Repo')
  assert.equal(pathsOverlap('/srv/Repo', '/srv/repo', 'linux'), false)
  assert.equal(pathsOverlap('/srv/Repo', '/srv/Repo/sub', 'linux'), true)
  assert.equal(pathsOverlap('/srv/Repo', '/srv/Repo-2', 'linux'), false)
  assert.equal(isWithinCanonical('/srv/Repo/a', '/srv/Repo', 'linux'), true)
  assert.equal(isWithinCanonical('/srv/Repo-2/a', '/srv/Repo', 'linux'), false)
})

test('journal claimReady enforces prefix-overlap RW locks, anti-starvation, waiting-write hold, and sibling/worktree concurrency', (t) => {
  const root = REAL_TMP()
  const db = openCoordinationDb({ home: root })
  t.after(() => {
    db.close()
    cleanupDir(root)
  })
  const repo = makeSubdir(root, 'repo')
  const repoSub = makeSubdir(repo, 'src')
  const sibling = makeSubdir(root, 'repo-2')
  const wt1 = makeSubdir(root, 'wt-1')
  const wt2 = makeSubdir(root, 'wt-2')
  const eligible = () => true

  // 1) Multiple readers on same & overlapping parent/child dirs run concurrently; sibling also runs.
  const r1 = db.workers.accept({ botId: 'b1', title: 'R1', input: ['g'], model: 'm', access: 'read', workDir: repo, lockKey: lockKeyOf(repo) }, 'k-r1').worker
  const r2 = db.workers.accept({ botId: 'b1', title: 'R2', input: ['g'], model: 'm', access: 'read', workDir: repoSub, lockKey: lockKeyOf(repoSub) }, 'k-r2').worker
  const rSib = db.workers.accept({ botId: 'b1', title: 'RSib', input: ['g'], model: 'm', access: 'write', workDir: sibling, lockKey: lockKeyOf(sibling) }, 'k-rsib').worker
  const claimed1 = db.workers.claimReady(new Map(), eligible)
  assert.deepEqual(new Set(claimed1.map(w => w.id)), new Set([r1.id, r2.id, rSib.id]))

  // 2) Active readers block overlapping writer; anti-starvation blocks a newer overlapping reader behind that queued writer.
  const wBlocked = db.workers.accept({ botId: 'b2', title: 'W1', input: ['g'], model: 'm', access: 'write', workDir: repo, lockKey: lockKeyOf(repo) }, 'k-w1').worker
  const rBehind = db.workers.accept({ botId: 'b2', title: 'RBehind', input: ['g'], model: 'm', access: 'read', workDir: repoSub, lockKey: lockKeyOf(repoSub) }, 'k-rb').worker
  // Isolated worktree workers have distinct lockKeys and must NOT be blocked by repo locks or each other.
  const wWt1 = db.workers.accept({ botId: 'b2', title: 'WT1', input: ['g'], model: 'm', access: 'write', workDir: wt1, lockKey: lockKeyOf(wt1) }, 'k-wt1').worker
  const wWt2 = db.workers.accept({ botId: 'b2', title: 'WT2', input: ['g'], model: 'm', access: 'write', workDir: wt2, lockKey: lockKeyOf(wt2) }, 'k-wt2').worker

  const claimed2 = db.workers.claimReady(new Map(), eligible)
  assert.deepEqual(new Set(claimed2.map(w => w.id)), new Set([wWt1.id, wWt2.id]))
  assert.equal(db.workers.get(wBlocked.id).status, 'queued')
  assert.equal(db.workers.get(rBehind.id).status, 'queued')

  // 3) Settle r1 & r2 -> queued writer wBlocked claims now; rBehind still waits behind wBlocked.
  db.workers.settle(db.workers.get(r1.id), { status: 'completed', summary: 'ok' }, () => {})
  db.workers.settle(db.workers.get(r2.id), { status: 'completed', summary: 'ok' }, () => {})
  const claimed3 = db.workers.claimReady(new Map(), eligible)
  assert.deepEqual(claimed3.map(w => w.id), [wBlocked.id])
  assert.equal(db.workers.get(rBehind.id).status, 'queued')

  // 4) Writer entering needs_input or blocked STILL holds write lock against overlapping writer/reader.
  for (const waitStatus of ['needs_input', 'blocked']) {
    const wCur = db.workers.get(wBlocked.id)
    db.workers.change(wCur, [wCur.status], { status: waitStatus })
    assert.deepEqual(db.workers.claimReady(new Map(), eligible), [], `write lock must remain held in ${waitStatus}`)
    const back = db.workers.get(wBlocked.id)
    db.workers.change(back, [waitStatus], { status: 'running' })
  }

  // 5) Launching entry object also holds write lock against overlapping candidates.
  const otherDir = makeSubdir(root, 'other')
  const rOther = db.workers.accept({ botId: 'b3', title: 'ROther', input: ['g'], model: 'm', access: 'read', workDir: otherDir, lockKey: lockKeyOf(otherDir) }, 'k-ro').worker
  const launching = new Map([['fake-run', { botId: 'b3', lockKey: lockKeyOf(otherDir), access: 'write' }]])
  assert.deepEqual(db.workers.claimReady(launching, eligible), [])
  assert.equal(db.workers.get(rOther.id).status, 'queued')

  // 6) Settling writer releases lock so rBehind claims.
  db.workers.settle(db.workers.get(wBlocked.id), { status: 'completed', summary: 'done' }, () => {})
  const claimed4 = db.workers.claimReady(new Map(), eligible)
  assert.deepEqual(new Set(claimed4.map(w => w.id)), new Set([rBehind.id, rOther.id]))
})

test('schedule() wakes queued blocked write Worker when overlapping writer settles', async (t) => {
  const root = REAL_TMP()

  const launched = []
  const h = makeWorkerHarness(t, root, {
    rtOverrides: {
      createSession: async (title) => {
        const sid = `ws-${title}-${launched.length + 1}`
        launched.push(sid)
        return sid
      },
    },
  })
  const start = h.tool('worker_start')
  const w1 = JSON.parse(await start.execute({ title: 'First', goal: 'edit A', access: 'write' }, h.dmExec('s1')))
  const w2 = JSON.parse(await start.execute({ title: 'Second', goal: 'edit B', access: 'write' }, h.dmExec('s2')))

  await waitUntil(() => h.db.workers.get(w1.id)?.status === 'running', { label: 'w1 running' })
  assert.equal(h.db.workers.get(w2.id).status, 'queued')

  // Settle w1 through the real stopWorker() -> finish() -> schedule() path (no recoverWorkers() call).
  const stoppedW1 = await h.rt.stopWorker('b1', w1.id)
  assert.equal(stoppedW1.status, 'stopped')
  await waitUntil(() => h.db.workers.get(w2.id)?.status === 'running', { label: 'w2 woken by schedule()' })
})

// --- 3. working_directory blocked for ALL Workers ---

test('tools.js blocks working_directory for both read and write Workers before mutating host dirs', async (t) => {
  const root = REAL_TMP()
  t.after(() => cleanupDir(root))
  const baseDir = makeSubdir(root, 'base')
  const targetDir = makeSubdir(root, 'target')
  const ctx = fakeContext()
  t.after(() => ctx.dispose())

  let mutated = false
  const bot = { id: 'b1', name: 'B1', workDir: baseDir, extraDirs: [], permission: 'workspace-write' }
  const room = { id: 'r1', name: 'Ops', members: ['b1'], memberDirs: {} }
  const rt = {
    ctx,
    home: makeSubdir(root, 'home'),
    state: { bots: { b1: bot }, rooms: { r1: room }, prefs: {} },
    chatOwners: new Map([['dm', 'b1']]),
    groupOwners: new Map([['grp', { roomId: 'r1', botId: 'b1' }]]),
    workerOwners: new Map([
      ['w-ro', { id: 'worker:1', botId: 'b1', access: 'read', workDir: baseDir }],
      ['w-rw', { id: 'worker:2', botId: 'b1', access: 'write', workDir: baseDir }],
      ['w-room-rw', { id: 'worker:3', botId: 'b1', roomId: 'r1', access: 'write', workDir: baseDir }],
    ]),
    taskOwners: new Map(),
    pastOwners: new Map(),
    teamTools: [],
    botOf: id => (id === 'b1' ? bot : undefined),
    roomOf: id => (id === 'r1' ? room : undefined),
    selfOf: id => (id === 'dm' ? 'b1' : undefined),
    chatOf: () => 'dm',
    workDirOf: () => baseDir,
    extraDirsOf: () => [],
    teamFolder: () => baseDir,
    sessionFolder: () => baseDir,
    folderAt: async (_from, cd) => cd,
    isFolder: async () => true,
    real: async p => realpathSync.native(p),
    workFolder: async p => p,
    readOnly: () => undefined,
    load: async () => {},
    save: async () => { mutated = true },
    updateBot: async () => { mutated = true },
    checkPrivacyChange: async () => {},
    approveFolder: async () => {},
    onAdopted() {},
    warn() {},
  }
  installTools(rt)

  const handlers = ctx.listeners.get('tools/execute') ?? []
  const execTool = (sid, cd) => {
    const exec = {
      agent: { id: sid, session: { id: sid, header: { cwd: baseDir } } },
      name: 'working_directory',
      arguments: { cd },
    }
    const dispatch = i => (i < handlers.length ? handlers[i](exec, () => dispatch(i + 1)) : Promise.resolve({ isError: false }))
    return dispatch(0)
  }

  for (const sid of ['w-ro', 'w-rw', 'w-room-rw']) {
    await assert.rejects(
      () => execTool(sid, targetDir),
      /Workers cannot change the Bot working directory/,
      `tools.js must block working_directory for ${sid}`,
    )
  }
  assert.equal(mutated, false)
  assert.equal(bot.workDir, baseDir)
  assert.deepEqual(room.memberDirs, {})
})

// --- 4. Local CLI cwdFor & extraDirsFor ---

test('local-agents cwdFor enforces canonical/guarded/privateClash and extraDirsFor filters repoRoot overlap', async (t) => {
  const root = REAL_TMP()
  t.after(() => cleanupDir(root))

  const baseDir = makeSubdir(root, 'base')
  const repoDir = initGitRepo(join(root, 'repo'))
  const wtDir = makeSubdir(root, 'wt')
  const otherDir = makeSubdir(root, 'other')
  const dshDir = makeSubdir(root, 'dsh')
  const privDir = makeSubdir(root, 'priv')
  const symlinkDir = join(root, 'sym-to-other')
  symlinkSync(otherDir, symlinkDir, DIR_LINK_TYPE)

  let capturedAdapter
  const ctx = fakeContext()
  ctx.llm = {
    listProviders: () => [],
    registerAdapter: (_routes, adapter) => {
      capturedAdapter = adapter
      return { replace() {}, dispose() {} }
    },
  }
  const rt = {
    ctx,
    home: dshDir,
    config: {},
    state: {
      version: 1,
      revision: 1,
      bots: {},
      rooms: {},
      prefs: {},
      agents: {},
      localAgents: {
        custom: [{ id: 'fake', name: 'Fake', command: process.execPath, args: [] }],
        profiles: [],
        retiredProfiles: [],
        sessions: {},
      },
    },
    chatOwners: new Map(),
    groupOwners: new Map(),
    pastOwners: new Map(),
    workerOwners: new Map([
      ['w-ok', { botId: 'b1', workDir: wtDir, worktree: { repoRoot: repoDir, path: wtDir } }],
      ['w-sym', { botId: 'b1', workDir: symlinkDir }],
      ['w-guard', { botId: 'b1', workDir: dshDir }],
      ['w-priv', { botId: 'b1', workDir: privDir }],
    ]),
    extraDirsOfSession: () => [repoDir, join(repoDir, 'sub'), otherDir],
    isFolder: async dir => existsSync(dir),
    real: async dir => realpathSync.native(dir),
    guarded: async dir => pathsOverlap(dir, dshDir),
    privateClash: async dir => (pathsOverlap(dir, privDir) ? { id: 'p', name: 'Private' } : undefined),
    teamFolder: () => baseDir,
    botOf: () => undefined,
    roomOf: () => undefined,
    selfOf: () => undefined,
    chatOf: () => undefined,
    warn() {},
    teamTools: [],
  }
  installLocalAgents(rt, { probeVersion: async () => null, probeSignIn: async () => null })
  t.after(() => ctx.dispose())

  assert.ok(capturedAdapter, 'expected LocalAgentAdapter to register')
  const resolvedOk = await capturedAdapter.deps.cwdFor('w-ok', { id: 'w-ok' })
  assert.ok(sameCanonicalPath(resolvedOk, wtDir))

  // extraDirsFor must strip repoRoot and any subdir inside repoRoot, keeping unrelated extra dirs
  const filteredExtras = capturedAdapter.deps.extraDirsFor('w-ok')
  assert.deepEqual(filteredExtras, [otherDir])

  await assert.rejects(() => capturedAdapter.deps.cwdFor('w-sym', { id: 'w-sym' }), /Worker folder is unavailable/)
  await assert.rejects(() => capturedAdapter.deps.cwdFor('w-guard', { id: 'w-guard' }), /Worker folder is unavailable/)
  await assert.rejects(() => capturedAdapter.deps.cwdFor('w-priv', { id: 'w-priv' }), /Worker folder is unavailable/)
})

// --- 5. Optional Git worktree isolation & atomic batch ---

test('worktree=auto isolates repo/subdir, marks gitdir cleanly, flags sourceDirty, and fails closed on non-Git/empty repos', async (t) => {
  const root = REAL_TMP()

  const repo = initGitRepo(join(root, 'repo'), { commit: true, subdirs: ['packages/app'] })
  const emptyRepo = initGitRepo(join(root, 'empty-repo'), { commit: false })
  const nonGit = makeSubdir(root, 'non-git')
  const wtRoot = makeSubdir(root, 'wts')

  // sanitizeGitEnv strips injected git vars and sets safe defaults
  const sanitized = sanitizeGitEnv({
    PATH: process.env.PATH,
    GIT_DIR: '/evil',
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: 'core.sshCommand',
    GIT_CONFIG_VALUE_0: 'evil',
    GIT_TERMINAL_PROMPT: '1',
  })
  assert.equal('GIT_DIR' in sanitized, false)
  assert.equal('GIT_CONFIG_COUNT' in sanitized, false)
  assert.equal(sanitized.GIT_TERMINAL_PROMPT, '0')
  assert.equal(sanitized.GIT_OPTIONAL_LOCKS, '0')

  // Dirty source repo before creating worktree
  writeFileSync(join(repo, 'README.md'), '# dirty edit\n', 'utf8')

  const h = makeWorkerHarness(t, root, {
    baseDir: repo,
    extraDirs: [join(repo, 'packages/app'), emptyRepo, nonGit],
    workerConfig: { defaultModel: 'test/worker', profiles: [], worktreeRoot: wtRoot },
  })
  const start = h.tool('worker_start')
  const inspect = h.tool('worker_inspect')

  // read + worktree='auto' rejected
  await assert.rejects(
    () => start.execute({ title: 'bad-ro', goal: 'g', access: 'read', worktree: 'auto' }, h.dmExec('e1')),
    /not supported with access='read'/,
  )
  // worktree_root + worktree='none' rejected
  await assert.rejects(
    () => start.execute({ title: 'bad-root', goal: 'g', worktree: 'none', worktree_root: wtRoot }, h.dmExec('e2')),
    /only be used with worktree='auto'/,
  )
  // Non-Git fails closed with WORKSPACE_NOT_GIT
  await assert.rejects(
    () => start.execute({ title: 'no-git', goal: 'g', work_dir: nonGit, worktree: 'auto' }, h.dmExec('e3')),
    err => err.code === 'WORKSPACE_NOT_GIT',
  )
  // 0-commit repo fails closed with WORKSPACE_NO_COMMITS
  await assert.rejects(
    () => start.execute({ title: 'empty', goal: 'g', work_dir: emptyRepo, worktree: 'auto' }, h.dmExec('e4')),
    err => err.code === 'WORKSPACE_NO_COMMITS',
  )
  assert.equal(h.raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 0)

  // Subdir worktree succeeds, preserves subdir, writes marker in gitdir (clean porcelain), flags sourceDirty
  const subSource = join(repo, 'packages/app')
  const started = JSON.parse(await start.execute({
    title: 'Subdir WT',
    goal: 'edit app',
    work_dir: subSource,
    worktree: 'auto',
  }, h.dmExec('ok-sub')))

  const stored = h.db.workers.get(started.id)
  assert.ok(stored.worktree)
  assert.match(stored.worktree.branch, MANAGED_BRANCH_RE)
  assert.equal(stored.worktree.sourceDirty, true)
  assert.equal(stored.worktree.status, 'active')
  assert.ok(sameCanonicalPath(stored.baseWorkDir, subSource))
  assert.ok(sameCanonicalPath(stored.workDir, join(stored.worktree.path, 'packages/app')))
  assert.ok(sameCanonicalPath(stored.lockKey, stored.worktree.path))
  assert.ok(stored.worktree.markerPath.endsWith(WORKTREE_MARKER_FILE))
  assert.ok(stored.original.input.some(line => /Uncommitted changes in the source repository/.test(line)))
  assert.equal(gitSync(stored.worktree.path, 'status', '--porcelain'), '')

  // Exposed via worker_inspect and publicWorkersOf
  const inspected = JSON.parse(await inspect.execute({ worker_id: started.id }, h.dmExec('insp')))
  assert.equal(inspected.worktree.branch, stored.worktree.branch)
  assert.equal(inspected.worktree.sourceDirty, true)
  assert.ok(h.rt.publicWorkersOf('b1').find(w => w.id === started.id)?.worktree)

  // startUserWorker keeps synchronous return for default mode and supports async worktree='auto'
  const syncRow = h.rt.startUserWorker('b1', { goal: 'sync default' }, 'suw-sync')
  assert.equal(typeof syncRow.then, 'undefined', 'default startUserWorker must stay synchronous')
  assert.equal(syncRow.worktree, undefined)
  const asyncRow = await h.rt.startUserWorker('b1', { goal: 'async wt', work_dir: repo, worktree: 'auto' }, 'suw-wt')
  assert.ok(asyncRow.worktree?.branch?.match(MANAGED_BRANCH_RE))
  h.db.workers.settle(h.db.workers.get(asyncRow.id), { status: 'completed', summary: 'done' }, () => {})
  await h.rt.cleanupWorkerWorktree(asyncRow.id)

  // Clean up created worktree after retiring/settling
  h.db.workers.settle(h.db.workers.get(started.id), { status: 'completed', summary: 'done' }, () => {})
  await h.rt.cleanupWorkerWorktree(started.id)
})

test('worker_batch validates all tasks atomically before creating any worktrees or rows', async (t) => {
  const root = REAL_TMP()

  const repo = initGitRepo(join(root, 'repo'))
  const nonGit = makeSubdir(root, 'non-git')
  const wtRoot = makeSubdir(root, 'wts')

  const h = makeWorkerHarness(t, root, {
    baseDir: repo,
    extraDirs: [nonGit],
    workerConfig: { defaultModel: 'test/worker', profiles: [], worktreeRoot: wtRoot },
  })
  const batch = h.tool('worker_batch')

  await assert.rejects(
    () => batch.execute({
      tasks: [
        { title: 'Valid WT', goal: 'g1', work_dir: repo, worktree: 'auto' },
        { title: 'Bad non-Git', goal: 'g2', work_dir: nonGit, worktree: 'auto' },
      ],
    }, h.dmExec('batch-fail')),
    err => err.code === 'WORKSPACE_NOT_GIT',
  )
  assert.equal(h.raw.prepare('SELECT COUNT(*) AS n FROM worker_sessions').get().n, 0)
  assert.equal(gitSync(repo, 'worktree', 'list', '--porcelain').split(/\r?\n/).filter(l => l.startsWith('worktree ')).length, 1)

  // Valid batch with 2 parallel isolated worktrees creates distinct paths/branches and runs both concurrently
  const res = JSON.parse(await batch.execute({
    tasks: [
      { title: 'WT A', goal: 'gA', worktree: 'auto' },
      { title: 'WT B', goal: 'gB', worktree: 'auto' },
    ],
  }, h.dmExec('batch-ok')))
  assert.equal(res.length, 2)
  assert.notEqual(res[0].worktree.path, res[1].worktree.path)
  assert.notEqual(res[0].worktree.branch, res[1].worktree.branch)

  await waitUntil(
    () => h.db.workers.get(res[0].worker_id)?.status === 'running'
      && h.db.workers.get(res[1].worker_id)?.status === 'running',
    { label: 'both worktree workers running concurrently' },
  )

  // Cleanup
  for (const row of res) {
    h.db.workers.settle(h.db.workers.get(row.worker_id), { status: 'completed', summary: 'ok' }, () => {})
    await h.rt.cleanupWorkerWorktree(row.worker_id)
  }
})

// --- 6. 4-tier worktreeRoot precedence, user config wiring, and security rejections ---

test('resolveWorktreeRoot enforces 4-tier precedence and hard security rejections', async (t) => {
  const root = REAL_TMP()
  t.after(() => cleanupDir(root))

  const dshHome = makeSubdir(root, 'dsh')
  const home = makeSubdir(dshHome, 'bot')
  const teamRoot = makeSubdir(root, 'team-wt')
  const botRoot = makeSubdir(root, 'bot-wt')
  const taskRoot = makeSubdir(root, 'task-wt')
  const unauthRoot = makeSubdir(root, 'unauth-wt')
  const gitRepo = initGitRepo(join(root, 'some-repo'))
  const insideRepo = makeSubdir(gitRepo, 'nested-wt')
  const privDir = makeSubdir(root, 'priv')
  const symRoot = join(root, 'sym-wt')
  symlinkSync(taskRoot, symRoot, DIR_LINK_TYPE)

  const rt = {
    dshHome,
    home,
    guarded: async dir => pathsOverlap(dir, dshHome),
    privateClash: async dir => (pathsOverlap(dir, privDir) ? { id: 'p', name: 'Private' } : undefined),
  }

  // Tier 4: default (<dirname(dshHome)>/ds-bot-worktrees)
  const t4 = await resolveWorktreeRoot(rt, { bot: { id: 'b1' }, workerConfig: {} })
  assert.equal(t4.source, 'default')
  assert.ok(sameCanonicalPath(t4.root, join(dirname(dshHome), 'ds-bot-worktrees')))
  assert.ok(sameCanonicalPath(await defaultWorktreeRoot(rt), t4.root))

  // Tier 3: team workerConfig.worktreeRoot
  const t3 = await resolveWorktreeRoot(rt, { bot: { id: 'b1' }, workerConfig: { worktreeRoot: teamRoot } })
  assert.equal(t3.source, 'team')
  assert.ok(sameCanonicalPath(t3.root, teamRoot))

  // Tier 2: bot.worktreeRoot overrides team
  const t2 = await resolveWorktreeRoot(rt, { bot: { id: 'b1', worktreeRoot: botRoot }, workerConfig: { worktreeRoot: teamRoot } })
  assert.equal(t2.source, 'bot')
  assert.ok(sameCanonicalPath(t2.root, botRoot))

  // Tier 1: task explicit worktree_root overrides bot & team (when authorized)
  const t1 = await resolveWorktreeRoot(rt, {
    explicitRoot: taskRoot,
    bot: { id: 'b1', worktreeRoot: botRoot },
    workerConfig: { worktreeRoot: teamRoot },
    allowedDirs: [taskRoot],
  })
  assert.equal(t1.source, 'task')
  assert.ok(sameCanonicalPath(t1.root, taskRoot))

  // Security rejections for BOTH user config (fromAgent: false) and Agent (fromAgent: true)
  assert.ok(sameCanonicalPath(await findEnclosingGitRepoRoot(insideRepo), gitRepo))
  for (const fromAgent of [false, true]) {
    await assert.rejects(
      () => validateWorktreeRoot(rt, dshHome, { fromAgent, allowedDirs: [dshHome] }),
      err => err.code === 'WORKTREE_ROOT_FORBIDDEN',
    )
    await assert.rejects(
      () => validateWorktreeRoot(rt, join(home, 'wt'), { fromAgent, allowedDirs: [home] }),
      err => err.code === 'WORKTREE_ROOT_FORBIDDEN',
    )
    await assert.rejects(
      () => validateWorktreeRoot(rt, privDir, { fromAgent, allowedDirs: [privDir] }),
      err => err.code === 'WORKTREE_ROOT_FORBIDDEN',
    )
    await assert.rejects(
      () => validateWorktreeRoot(rt, insideRepo, { fromAgent, allowedDirs: [gitRepo] }),
      err => err.code === 'WORKTREE_ROOT_IN_GIT_REPO',
    )
    await assert.rejects(
      () => validateWorktreeRoot(rt, symRoot, { fromAgent, allowedDirs: [root] }),
      err => err.code === 'WORKTREE_ROOT_SYMLINK',
    )
  }
  // Agent-only containment check
  await assert.rejects(
    () => validateWorktreeRoot(rt, unauthRoot, { fromAgent: true, configuredRoots: [teamRoot, botRoot], allowedDirs: [taskRoot] }),
    err => err.code === 'WORKTREE_ROOT_OUT_OF_SCOPE',
  )
})

test('user config wiring: normalizeWorkerConfig, changeWorkerConfig, channel set-prefs/cleanup endpoint, and roster bot.worktreeRoot', async (t) => {
  // Unit checks for worker-routing.js
  assert.equal(normalizeWorkerConfig({ worktreeRoot: '  /tmp/wts  ' }).worktreeRoot, '/tmp/wts')
  assert.equal('worktreeRoot' in changeWorkerConfig({ worktreeRoot: '/tmp/wts' }, { worktreeRoot: '' }), false)
  assert.equal('worktreeRoot' in changeWorkerConfig({ worktreeRoot: '/tmp/wts' }, { worktreeRoot: null }), false)
  assert.throws(() => normalizeWorkerConfig({ worktreeRoot: 123 }), /Invalid Worker routing/)
  assert.ok(COMPUTER_ONLY_ENDPOINTS.has('worker-worktree-cleanup'))

  // Full runtime check for channel.js set-prefs and roster.js createBot/updateBot
  const root = REAL_TMP()
  const dsh = makeSubdir(root, 'dsh')
  const home = makeSubdir(dsh, 'bot')
  const validWtRoot = makeSubdir(root, 'valid-wts')
  const botWtRoot = makeSubdir(root, 'bot-wts')
  const gitRepo = initGitRepo(join(root, 'repo-guard'))
  const prevHome = process.env.DSH_HOME
  process.env.DSH_HOME = dsh

  const team = {
    version: 1,
    mainBotIds: ['a'],
    bots: { a: { id: 'a', name: 'Main', role: 'Lead', sessionId: 's-main', createdAt: 1 } },
    rooms: {},
    agents: {},
    exchanges: [],
    exchangeTurns: {},
    questions: {},
    prefs: {},
    revision: 0,
  }
  writeFileSync(join(home, 'state.json'), JSON.stringify(team))
  const ctx = fakeContext()
  const workspaces = new Map()
  let n = 0
  let route
  const register = ctx.connection.fetch.register
  ctx.connection.fetch.register = (options) => {
    route = options
    return register(options)
  }
  Object.assign(ctx, {
    llm: { listProviders: () => [], listModels: async () => [], resolveModelInfo: async () => ({}) },
    workspaceRegistry: {
      get: id => workspaces.get(id),
      list: () => [...workspaces.values()],
      resolveByPath: async p => [...workspaces.values()].find(w => w.path === p),
      create: async p => {
        const ws = { id: `w${++n}`, path: p }
        workspaces.set(ws.id, ws)
        return ws
      },
      archiveSession: async () => {},
    },
    sessionController: {
      create: async () => ({ sessionId: `s-${++n}` }),
      resolveAgent: async sessionId => ({
        agent: {
          session: { id: sessionId },
          inbox: { nextStep: [], nextTurn: [] },
          followup() {},
          inject() {},
        },
      }),
      selectModel: async () => {},
    },
    sessionTitle: { rename: async () => {} },
    sessions: { flush: async () => {} },
  })
  const rt = createRuntime(ctx, { home })
  t.after(async () => {
    await ctx.dispose()
    if (prevHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = prevHome
    cleanupDir(root)
  })
  await rt.load()

  const call = async (endpoint, payload) => {
    const response = await route.fetch(new Request('http://localhost/api/bot', {
      method: 'POST',
      body: JSON.stringify({ endpoint, payload }),
    }))
    return response.json()
  }

  // channel set-prefs validates & saves canonical worktreeRoot, rejects bad paths, clears with null
  const okPrefs = await call('set-prefs', { workerChange: { worktreeRoot: validWtRoot } })
  assert.equal(okPrefs.ok, true)
  assert.ok(sameCanonicalPath(rt.state.prefs.workerConfig.worktreeRoot, validWtRoot))

  const badDsh = await call('set-prefs', { workerChange: { worktreeRoot: dsh } })
  assert.equal(badDsh.ok, false)
  const badGit = await call('set-prefs', { workerChange: { worktreeRoot: gitRepo } })
  assert.equal(badGit.ok, false)

  const cleared = await call('set-prefs', { workerChange: { worktreeRoot: null } })
  assert.equal(cleared.ok, true)
  assert.equal(rt.state.prefs.workerConfig?.worktreeRoot, undefined)

  // roster createBot & updateBot validate bot.worktreeRoot and block Agent actor mutation
  const created = await rt.createBot({ name: 'WorkerOwner', worktreeRoot: botWtRoot })
  assert.ok(sameCanonicalPath(rt.botOf(created.id).worktreeRoot, botWtRoot))
  await assert.rejects(() => rt.createBot({ name: 'BadBot', worktreeRoot: gitRepo }), /Git repository/)
  await assert.rejects(
    () => rt.updateBot(created.id, { worktreeRoot: validWtRoot }, 'a'),
    /Only the user can configure Worker execution/,
  )
  await rt.updateBot(created.id, { worktreeRoot: validWtRoot })
  assert.ok(sameCanonicalPath(rt.botOf(created.id).worktreeRoot, validWtRoot))
  await rt.updateBot(created.id, { worktreeRoot: null })
  assert.equal(rt.botOf(created.id).worktreeRoot, undefined)

  // worker-worktree-cleanup route validates workerId and rejects missing worktree
  const emptyCleanup = await call('worker-worktree-cleanup', { workerId: '' })
  assert.equal(emptyCleanup.ok, false)
  const missingCleanup = await call('worker-worktree-cleanup', { workerId: 'worker:none' })
  assert.equal(missingCleanup.ok, false)
})

// --- 7. Termination vs cleanup decoupling & retire() retention ---

test('termination never deletes dirty/unmerged worktrees; retire() preserves metadata; cleanup enforces safety checks', async (t) => {
  assert.equal(SCHEMA_VERSION, 4, 'PR 2 must not bump coordination DB SCHEMA_VERSION')
  const root = REAL_TMP()

  const repo = initGitRepo(join(root, 'repo'))
  const wtRoot = makeSubdir(root, 'wts')
  const h = makeWorkerHarness(t, root, {
    baseDir: repo,
    workerConfig: { defaultModel: 'test/worker', profiles: [], worktreeRoot: wtRoot },
  })
  const start = h.tool('worker_start')

  // Helper to create an isolated worktree Worker directly settled into a given terminal status
  const makeSettledWt = async (title, key, mutate, terminalStatus = 'completed') => {
    const started = JSON.parse(await start.execute({ title, goal: 'edit', worktree: 'auto' }, h.dmExec(key)))
    const w = h.db.workers.get(started.id)
    if (mutate) mutate(w.worktree)
    if (terminalStatus === 'stopped' || terminalStatus === 'failed' || terminalStatus === 'completed') {
      h.db.workers.settle(w, { status: terminalStatus, summary: terminalStatus }, () => {})
    }
    return h.db.workers.get(started.id)
  }

  // Dirty worktree stays on disk with status='retained' across complete/fail/stop
  const dirtyW = await makeSettledWt('Dirty', 'd1', wt => {
    writeFileSync(join(wt.path, 'dirty.txt'), 'uncommitted\n', 'utf8')
  }, 'failed')
  assert.equal(dirtyW.worktree.status, 'retained')
  assert.equal(existsSync(dirtyW.worktree.path), true)
  await assert.rejects(() => h.rt.cleanupWorkerWorktree(dirtyW.id), err => err.code === 'WORKTREE_DIRTY')
  assert.equal(existsSync(dirtyW.worktree.path), true)

  // Unmerged commit stays on disk with status='retained' and refuses non-force cleanup
  const unmergedW = await makeSettledWt('Unmerged', 'u1', wt => {
    writeFileSync(join(wt.path, 'feature.txt'), 'new commit\n', 'utf8')
    gitSync(wt.path, 'add', 'feature.txt')
    gitSync(wt.path, 'commit', '-m', 'work in progress')
  }, 'stopped')
  assert.equal(unmergedW.worktree.status, 'retained')
  assert.equal(existsSync(unmergedW.worktree.path), true)
  await assert.rejects(() => h.rt.cleanupWorkerWorktree(unmergedW.id), err => err.code === 'WORKTREE_UNMERGED')
  assert.equal(existsSync(unmergedW.worktree.path), true)

  // Active/waiting worker refuses cleanup
  const activeStarted = JSON.parse(await start.execute({ title: 'Active', goal: 'g', worktree: 'auto' }, h.dmExec('a1')))
  await assert.rejects(() => h.rt.cleanupWorkerWorktree(activeStarted.id), /active or waiting/)
  const waitingW = h.db.workers.get(activeStarted.id)
  h.db.workers.change(waitingW, [waitingW.status], { status: 'needs_input' })
  await assert.rejects(() => h.rt.cleanupWorkerWorktree(activeStarted.id), /active or waiting/)
  h.db.workers.change(h.db.workers.get(activeStarted.id), ['needs_input'], { status: 'running' })
  h.db.workers.settle(h.db.workers.get(activeStarted.id), { status: 'completed', summary: 'done' }, () => {})

  // Unmarked user directory refuses cleanup EVEN with force: true
  const unmanagedDir = makeSubdir(wtRoot, 'user-folder')
  await assert.rejects(
    () => cleanupManagedWorktree({ path: unmanagedDir, root: wtRoot, repoRoot: repo, branch: 'ds-bot/worker/b1/fake' }, { force: true }),
    err => err.code === 'WORKTREE_UNMANAGED',
  )
  assert.equal(existsSync(unmanagedDir), true)

  // Clean merged worktree succeeds without force (removes dir + managed branch + marks 'cleaned')
  const cleanInfo = await inspectManagedWorktree(h.db.workers.get(activeStarted.id).worktree)
  assert.equal(cleanInfo.managed, true)
  assert.equal(cleanInfo.dirty, false)
  assert.equal(cleanInfo.aheadCount, 0)
  const cleanRes = await h.rt.cleanupWorkerWorktree(activeStarted.id)
  assert.equal(cleanRes.cleaned, true)
  assert.equal(existsSync(cleanRes.removedPath), false)
  assert.equal(h.db.workers.get(activeStarted.id).worktree.status, 'cleaned')

  // Dirty and unmerged succeed with force: true
  await h.rt.cleanupWorkerWorktree(dirtyW.id, { force: true })
  assert.equal(existsSync(dirtyW.worktree.path), false)
  assert.equal(h.db.workers.get(dirtyW.id).worktree.status, 'cleaned')

  await h.rt.cleanupWorkerWorktree(unmergedW.id, { force: true })
  assert.equal(existsSync(unmergedW.worktree.path), false)
  assert.equal(h.db.workers.get(unmergedW.id).worktree.status, 'cleaned')

  // retire() + archiveRetired preserves worktree, baseWorkDir, lockKey metadata for uncleaned worktrees
  const directWt = await createManagedWorktree({ sourceDir: repo, worktreeRoot: wtRoot, botId: 'b1', workerId: 'worker:retire-keep' })
  const retRow = h.db.workers.accept({
    id: 'worker:retire-keep',
    botId: 'b1',
    title: 'RetireKeep',
    input: ['g'],
    model: 'test/worker',
    access: 'write',
    workDir: directWt.workDir,
    baseWorkDir: repo,
    lockKey: lockKeyOf(directWt.path),
    worktree: directWt,
  }, 'ret-1').worker
  await h.rt.retireWorkers('b1')
  const afterRetire = h.db.workers.get(retRow.id)
  assert.ok(afterRetire, 'retired row with uncleaned worktree must NOT be forgotten by archiveRetired')
  assert.equal(afterRetire.status, 'retired')
  assert.equal(afterRetire.worktree.status, 'retained')
  assert.ok(sameCanonicalPath(afterRetire.baseWorkDir, repo))
  assert.ok(sameCanonicalPath(afterRetire.lockKey, directWt.path))
  assert.equal(existsSync(directWt.path), true)

  // Clean up retired worktree cleanly
  await h.rt.cleanupWorkerWorktree(retRow.id)
  assert.equal(existsSync(directWt.path), false)
  assert.equal(hostname().length > 0, true)
})

test('PR2 Margo fixes: bare repo rejection, idempotent replay avoids extra git worktree, and reset-past-base cleanup succeeds', async t => {
  const root = REAL_TMP()

  // 1. Bare repository must be rejected by findEnclosingGitRepoRoot / validateWorktreeRoot
  const bareRepo = join(root, 'bare.git')
  mkdirSync(bareRepo, { recursive: true })
  execFileSync('git', ['init', '--bare'], { cwd: bareRepo })
  const nestedInBare = join(bareRepo, 'nested-wt')
  const detectedBare = await findEnclosingGitRepoRoot(nestedInBare)
  assert.ok(detectedBare && sameCanonicalPath(detectedBare, bareRepo))
  const h = makeWorkerHarness(t, root, {
    dshHome: makeSubdir(root, 'dsh-1'),
    baseDir: root,
    extraDirs: [bareRepo],
    cleanupRoot: false,
  })
  await assert.rejects(
    () => validateWorktreeRoot(h.rt, nestedInBare, { botId: 'b1', fromAgent: false }),
    err => err?.code === 'WORKTREE_ROOT_IN_GIT_REPO',
  )

  // 2. Idempotent replay of worker_start with worktree:'auto' short-circuits before preflight/git
  const repo = join(root, 'repo')
  const wtRoot = join(root, 'custom-wt')
  mkdirSync(wtRoot, { recursive: true })
  initGitRepo(repo)
  const h2 = makeWorkerHarness(t, root, {
    dshHome: makeSubdir(root, 'dsh-2'),
    baseDir: repo,
    extraDirs: [wtRoot],
    bot: { worktreeRoot: wtRoot },
    cleanupRoot: true,
  })
  const first = JSON.parse(await h2.tool('worker_start').execute({
    title: 'IdemWt', goal: 'run once', worktree: 'auto',
  }, h2.dmExec('call-idem-wt')))
  assert.ok(first.worktree?.path)
  const beforeEntries = readdirSync(wtRoot)
  // Even if source work_dir argument points elsewhere on retry, same callId returns recorded worker without creating another worktree
  const replay = JSON.parse(await h2.tool('worker_start').execute({
    title: 'IdemWt', goal: 'run once', work_dir: join(root, 'missing-dir'), worktree: 'auto',
  }, h2.dmExec('call-idem-wt')))
  assert.equal(replay.worker_id, first.worker_id)
  assert.deepEqual(readdirSync(wtRoot), beforeEntries)

  // 3. Clean aheadCount===0 worktree cleans up & deletes branch even after main repo resets past baseRevision
  writeFileSync(join(repo, 'c2.txt'), 'c2\n')
  gitSync(repo, 'add', 'c2.txt')
  gitSync(repo, 'commit', '-m', 'c2')
  const wtReset = await createManagedWorktree({ sourceDir: repo, worktreeRoot: wtRoot, botId: 'b1', workerId: 'worker:reset-clean' })
  const resetRow = h2.db.workers.accept({
    id: 'worker:reset-clean',
    botId: 'b1',
    title: 'ResetClean',
    input: ['g'],
    model: 'test/worker',
    access: 'write',
    workDir: wtReset.workDir,
    baseWorkDir: repo,
    lockKey: lockKeyOf(wtReset.path),
    worktree: { ...wtReset, status: 'retained' },
  }, 'reset-1').worker
  h2.db.workers.change(resetRow, ['queued'], { status: 'completed' })
  gitSync(repo, 'reset', '--hard', 'HEAD~1')

  const cleaned = await h2.rt.cleanupWorkerWorktree(resetRow.id)
  assert.equal(cleaned.cleaned, true)
  assert.equal(cleaned.deletedBranch, wtReset.branch)
  assert.equal(existsSync(wtReset.path), false)
  assert.equal(h2.db.workers.get(resetRow.id).worktree.status, 'cleaned')
})
